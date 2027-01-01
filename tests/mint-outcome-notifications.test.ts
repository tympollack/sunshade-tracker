import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { EmailClient } from '@digitalcanopy/email';
import { sendMintOutcomeNotifications } from '@/lib/services/mintOutcomeNotifications';

// Supabase mock chains in these tests are loosely typed by design: the real
// client is deeply generic and structural mock builders cannot satisfy it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockChain = any;

interface FixtureItem {
  id: string;
  title: string;
  external_ref_id?: string | null;
  assignee_id?: string | null;
  project_id?: string;
  tenant_id?: string;
}

interface FixtureOutboxRow {
  work_item_id: string;
  status: string;
  attempts: number;
  next_retry_at: string | null;
}

interface FixtureLedgerRow {
  amount: number;
  metadata: { work_item_id: string };
}

function buildSupabaseMock(options: {
  outboxRows: FixtureOutboxRow[];
  items: FixtureItem[];
  ledgerRows?: FixtureLedgerRow[];
  userEmails?: Record<string, string>;
}) {
  const tableData: Record<string, unknown[]> = {
    mint_attestation_outbox: options.outboxRows,
    work_items: options.items,
    hub_tokens_ledger: options.ledgerRows || [],
    projects: [{ id: 'proj-1', slug: 'sunshade' }],
    tenants: [{ id: 'tenant-1', slug: 'sunshade-systems' }],
  };

  const makeChain = (table: string): MockChain => {
    const chain: MockChain = {
      select: vi.fn().mockReturnThis(),
      in: vi.fn().mockImplementation(() => Promise.resolve({ data: tableData[table] || [], error: null })),
    };
    return chain;
  };

  const client: MockChain = {
    schema: vi.fn().mockImplementation(() => ({
      from: vi.fn().mockImplementation((table: string) => makeChain(table)),
    })),
    auth: {
      admin: {
        getUserById: vi.fn().mockImplementation(async (userId: string) => {
          const email = options.userEmails?.[userId];
          if (!email) return { data: { user: null }, error: { message: 'not found' } };
          return { data: { user: { id: userId, email } }, error: null };
        }),
      },
    },
  };
  return client;
}

function buildEmailClient() {
  return {
    sendTransactional: vi.fn().mockResolvedValue({ id: 'email-1' }),
  };
}

describe('sendMintOutcomeNotifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends a success email with amount and no recovery badge for a clean first-pass mint', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [{ work_item_id: 'w1', status: 'attested', attempts: 1, next_retry_at: null }],
      items: [{ id: 'w1', title: 'Fix the warp drive', external_ref_id: 'BUG-1', assignee_id: 'u1', project_id: 'proj-1', tenant_id: 'tenant-1' }],
      ledgerRows: [{ amount: 3000, metadata: { work_item_id: 'w1' } }],
      userEmails: { u1: 'alice@example.com' },
    });
    const emailClient = buildEmailClient();

    const summary = await sendMintOutcomeNotifications(
      supabase,
      [{ work_item_id: 'w1', status: 'attested' }],
      { emailClient: emailClient as unknown as EmailClient }
    );

    expect(summary.sent).toBe(1);
    const call = emailClient.sendTransactional.mock.calls[0][0];
    expect(call.to).toBe('alice@example.com');
    expect(call.subject).toContain('Fix the warp drive');
    expect(call.subject).toContain('3,000 SHT');
    expect(call.html).not.toContain('recovered after retry');
    expect(call.html).toContain('sunshade-systems/sunshade');
    expect(call.idempotencyKey).toMatch(/^mint-notify-/);
  });

  it('flags recovered mints in success emails when attempts exceed one', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [{ work_item_id: 'w1', status: 'attested', attempts: 3, next_retry_at: null }],
      items: [{ id: 'w1', title: 'Stubborn mint', assignee_id: 'u1', project_id: 'proj-1', tenant_id: 'tenant-1' }],
      ledgerRows: [{ amount: 1500, metadata: { work_item_id: 'w1' } }],
      userEmails: { u1: 'alice@example.com' },
    });
    const emailClient = buildEmailClient();

    await sendMintOutcomeNotifications(supabase, [{ work_item_id: 'w1', status: 'attested' }], {
      emailClient: emailClient as unknown as EmailClient,
    });

    const call = emailClient.sendTransactional.mock.calls[0][0];
    expect(call.html).toContain('recovered after retry');
    expect(call.html).toContain('cleared');
  });

  it('rolls multiple successes for one recipient into a single email', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [
        { work_item_id: 'w1', status: 'attested', attempts: 1, next_retry_at: null },
        { work_item_id: 'w2', status: 'attested', attempts: 1, next_retry_at: null },
      ],
      items: [
        { id: 'w1', title: 'First', assignee_id: 'u1', project_id: 'proj-1', tenant_id: 'tenant-1' },
        { id: 'w2', title: 'Second', assignee_id: 'u1', project_id: 'proj-1', tenant_id: 'tenant-1' },
      ],
      ledgerRows: [
        { amount: 1000, metadata: { work_item_id: 'w1' } },
        { amount: 2000, metadata: { work_item_id: 'w2' } },
      ],
      userEmails: { u1: 'alice@example.com' },
    });
    const emailClient = buildEmailClient();

    await sendMintOutcomeNotifications(
      supabase,
      [
        { work_item_id: 'w1', status: 'attested' },
        { work_item_id: 'w2', status: 'attested' },
      ],
      { emailClient: emailClient as unknown as EmailClient }
    );

    expect(emailClient.sendTransactional).toHaveBeenCalledTimes(1);
    const call = emailClient.sendTransactional.mock.calls[0][0];
    expect(call.subject).toContain('2 mints complete');
    expect(call.subject).toContain('3,000 SHT');
    expect(call.html).toContain('First');
    expect(call.html).toContain('Second');
  });

  it('sends the queued-but-delayed email exactly on first failure', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [{ work_item_id: 'w1', status: 'failed', attempts: 1, next_retry_at: '2027-01-01T01:00:00Z' }],
      items: [{ id: 'w1', title: 'Struggling mint', assignee_id: 'u1', project_id: 'proj-1', tenant_id: 'tenant-1' }],
      userEmails: { u1: 'alice@example.com' },
    });
    const emailClient = buildEmailClient();

    await sendMintOutcomeNotifications(supabase, [{ work_item_id: 'w1', status: 'failed' }], {
      emailClient: emailClient as unknown as EmailClient,
    });

    expect(emailClient.sendTransactional).toHaveBeenCalledTimes(1);
    const call = emailClient.sendTransactional.mock.calls[0][0];
    expect(call.subject).toContain('Mint queued');
    expect(call.html).toContain('automatic retries continue');
    expect(call.html).toContain('nothing you need to do');
  });

  it('stays silent for mid-retry failures', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [{ work_item_id: 'w1', status: 'failed', attempts: 4, next_retry_at: '2027-01-01T01:00:00Z' }],
      items: [{ id: 'w1', title: 'Mid-retry', assignee_id: 'u1' }],
      userEmails: { u1: 'alice@example.com' },
    });
    const emailClient = buildEmailClient();

    const summary = await sendMintOutcomeNotifications(
      supabase,
      [{ work_item_id: 'w1', status: 'failed' }],
      { emailClient: emailClient as unknown as EmailClient }
    );

    expect(emailClient.sendTransactional).not.toHaveBeenCalled();
    expect(summary.candidates).toBe(0);
  });

  it('stays silent for terminal rows', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [{ work_item_id: 'w1', status: 'failed', attempts: 12, next_retry_at: null }],
      items: [{ id: 'w1', title: 'Terminal', assignee_id: 'u1' }],
      userEmails: { u1: 'alice@example.com' },
    });
    const emailClient = buildEmailClient();

    await sendMintOutcomeNotifications(supabase, [{ work_item_id: 'w1', status: 'failed' }], {
      emailClient: emailClient as unknown as EmailClient,
    });

    expect(emailClient.sendTransactional).not.toHaveBeenCalled();
  });

  it('drops outcomes with no assignee and unresolvable recipients', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [
        { work_item_id: 'w1', status: 'attested', attempts: 1, next_retry_at: null },
        { work_item_id: 'w2', status: 'attested', attempts: 1, next_retry_at: null },
      ],
      items: [
        { id: 'w1', title: 'Pool mint', assignee_id: null },
        { id: 'w2', title: 'Ghost mint', assignee_id: 'u-missing' },
      ],
      userEmails: {},
    });
    const emailClient = buildEmailClient();

    await sendMintOutcomeNotifications(
      supabase,
      [
        { work_item_id: 'w1', status: 'attested' },
        { work_item_id: 'w2', status: 'attested' },
      ],
      { emailClient: emailClient as unknown as EmailClient }
    );

    expect(emailClient.sendTransactional).not.toHaveBeenCalled();
  });

  it('no-ops when email is not configured', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [{ work_item_id: 'w1', status: 'attested', attempts: 1, next_retry_at: null }],
      items: [{ id: 'w1', title: 'x', assignee_id: 'u1' }],
      userEmails: { u1: 'alice@example.com' },
    });

    const summary = await sendMintOutcomeNotifications(
      supabase,
      [{ work_item_id: 'w1', status: 'attested' }],
      { emailClient: null }
    );

    expect(summary.skippedReason).toBe('email_not_configured');
    expect(summary.sent).toBe(0);
  });

  it('never throws when the underlying queries explode', async () => {
    const broken: MockChain = {
      schema: () => ({
        from: () => ({
          select: () => ({ in: () => Promise.reject(new Error('db on fire')) }),
        }),
      }),
      auth: { admin: {} },
    };
    const emailClient = buildEmailClient();

    const summary = await sendMintOutcomeNotifications(
      broken,
      [{ work_item_id: 'w1', status: 'attested' }],
      { emailClient: emailClient as unknown as EmailClient }
    );

    expect(summary.sent).toBe(0);
  });

  it('escapes HTML in item titles', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [{ work_item_id: 'w1', status: 'attested', attempts: 1, next_retry_at: null }],
      items: [{ id: 'w1', title: '<script>alert(1)</script>', assignee_id: 'u1', project_id: 'proj-1', tenant_id: 'tenant-1' }],
      userEmails: { u1: 'alice@example.com' },
    });
    const emailClient = buildEmailClient();

    await sendMintOutcomeNotifications(supabase, [{ work_item_id: 'w1', status: 'attested' }], {
      emailClient: emailClient as unknown as EmailClient,
    });

    const call = emailClient.sendTransactional.mock.calls[0][0];
    expect(call.html).not.toContain('<script>');
    expect(call.html).toContain('&lt;script&gt;');
  });
});
