import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { EmailClient } from '@digitalcanopy/email';
import {
  sendMintOutcomeNotifications,
  type MintOutcomeClient,
} from '@/lib/services/mintOutcomeNotifications';

/**
 * Structural test doubles for the narrow Supabase surface the module consumes.
 * Chains resolve immediately with fixture rows regardless of filters — the
 * module's own classification, resolution, and composition logic is what
 * these tests exercise.
 */

interface FixtureOutboxRow {
  work_item_id: string;
  status: string;
  attempts: number;
  next_retry_at: string | null;
}

interface FixtureItem {
  id: string;
  title: string;
  external_ref_id?: string | null;
  assignee?: string | null;
  project_id?: string;
  tenant_id?: string;
}

interface FixtureLedgerRow {
  amount: number;
  user_id?: string;
  metadata: { work_item_id: string };
}

function buildSupabaseMock(options: {
  outboxRows: FixtureOutboxRow[];
  items: FixtureItem[];
  ledgerRows?: FixtureLedgerRow[];
}): MintOutcomeClient {
  const trackerTables = {
    mint_attestation_outbox: options.outboxRows,
    work_items: options.items,
    projects: [{ id: 'proj-1', slug: 'sunshade' }],
    tenants: [{ id: 'tenant-1', slug: 'sunshade-systems' }],
  };
  const publicTables = {
    hub_tokens_ledger: options.ledgerRows || [],
  };

  return {
    schema: (schema: 'tracker' | 'public') => ({
      from: (table: string) => ({
        select: () => ({
          in: () => {
            const rows =
              schema === 'tracker'
                ? trackerTables[table as keyof typeof trackerTables] || []
                : publicTables[table as keyof typeof publicTables] || [];
            const result = { data: rows, error: null };
            return {
              then: (resolve: (v: typeof result) => unknown) => Promise.resolve(result).then(resolve),
            };
          },
        }),
      }),
    }),
    from: () => ({
      select: () => ({
        eq: () => Promise.resolve({ data: [], error: null }),
      }),
    }),
  } as unknown as MintOutcomeClient;
}

function buildEmailClient() {
  return {
    sendTransactional: vi.fn().mockResolvedValue({ id: 'email-1' }),
  };
}

/**
 * Resolver-factory stub mirroring getTenantMemberRecipients: maps identity
 * strings (uuid or display name) to member records carrying email.
 */
function buildResolverFactory(mapping: Record<string, string>) {
  return async () => ({
    loadComplete: true,
    resolve: (identity: string | null | undefined) => {
      if (!identity) return null;
      const email = mapping[identity];
      if (!email) return null;
      return { id: `resolved-${identity}`, email };
    },
  });
}

const ALICE_FACTORY = buildResolverFactory({
  u1: 'alice@example.com',
  tympollack: 'alice@example.com',
});

describe('sendMintOutcomeNotifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function depsFor(emailClient: ReturnType<typeof buildEmailClient>, factory = ALICE_FACTORY) {
    return {
      emailClient: emailClient as unknown as EmailClient,
      resolverFactory: factory,
    };
  }

  it('sends a success email with amount and no recovery badge for a clean first-pass mint', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [{ work_item_id: 'w1', status: 'attested', attempts: 1, next_retry_at: null }],
      items: [
        {
          id: 'w1',
          title: 'Fix the warp drive',
          external_ref_id: 'BUG-1',
          assignee: 'tympollack',
          project_id: 'proj-1',
          tenant_id: 'tenant-1',
        },
      ],
      ledgerRows: [{ amount: 3000, user_id: 'resolved-tympollack', metadata: { work_item_id: 'w1' } }],
    });
    const emailClient = buildEmailClient();

    const summary = await sendMintOutcomeNotifications(
      supabase,
      [{ work_item_id: 'w1', status: 'attested' }],
      depsFor(emailClient)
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

  it('drops items with null display assignee even when other fields are present', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [{ work_item_id: 'w1', status: 'attested', attempts: 1, next_retry_at: null }],
      items: [
        {
          id: 'w1',
          title: 'Unassigned pool mint',
          assignee: null,
          project_id: 'proj-1',
          tenant_id: 'tenant-1',
        },
      ],
      ledgerRows: [{ amount: 1000, user_id: 'resolved-tympollack', metadata: { work_item_id: 'w1' } }],
    });
    const emailClient = buildEmailClient();

    await sendMintOutcomeNotifications(supabase, [{ work_item_id: 'w1', status: 'attested' }], depsFor(emailClient));

    expect(emailClient.sendTransactional).not.toHaveBeenCalled();
  });

  it('flags recovered mints in success emails when attempts exceed one', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [{ work_item_id: 'w1', status: 'attested', attempts: 3, next_retry_at: null }],
      items: [
        { id: 'w1', title: 'Stubborn mint', assignee: 'tympollack', project_id: 'proj-1', tenant_id: 'tenant-1' },
      ],
      ledgerRows: [{ amount: 1500, user_id: 'resolved-tympollack', metadata: { work_item_id: 'w1' } }],
    });
    const emailClient = buildEmailClient();

    await sendMintOutcomeNotifications(supabase, [{ work_item_id: 'w1', status: 'attested' }], depsFor(emailClient));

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
        { id: 'w1', title: 'First', assignee: 'tympollack', project_id: 'proj-1', tenant_id: 'tenant-1' },
        { id: 'w2', title: 'Second', assignee: 'tympollack', project_id: 'proj-1', tenant_id: 'tenant-1' },
      ],
      ledgerRows: [
        { amount: 1000, user_id: 'resolved-tympollack', metadata: { work_item_id: 'w1' } },
        { amount: 2000, user_id: 'resolved-tympollack', metadata: { work_item_id: 'w2' } },
      ],
    });
    const emailClient = buildEmailClient();

    await sendMintOutcomeNotifications(
      supabase,
      [
        { work_item_id: 'w1', status: 'attested' },
        { work_item_id: 'w2', status: 'attested' },
      ],
      depsFor(emailClient)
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
      outboxRows: [
        { work_item_id: 'w1', status: 'failed', attempts: 1, next_retry_at: '2027-01-01T01:00:00Z' },
      ],
      items: [
        { id: 'w1', title: 'Struggling mint', assignee: 'tympollack', project_id: 'proj-1', tenant_id: 'tenant-1' },
      ],
    });
    const emailClient = buildEmailClient();

    await sendMintOutcomeNotifications(supabase, [{ work_item_id: 'w1', status: 'failed' }], depsFor(emailClient));

    expect(emailClient.sendTransactional).toHaveBeenCalledTimes(1);
    const call = emailClient.sendTransactional.mock.calls[0][0];
    expect(call.subject).toContain('Mint queued');
    expect(call.html).toContain('automatic retries continue');
    expect(call.html).toContain('nothing you need to do');
  });

  it('stays silent for mid-retry failures', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [
        { work_item_id: 'w1', status: 'failed', attempts: 4, next_retry_at: '2027-01-01T01:00:00Z' },
      ],
      items: [{ id: 'w1', title: 'Mid-retry', assignee: 'tympollack', tenant_id: 'tenant-1' }],
    });
    const emailClient = buildEmailClient();

    const summary = await sendMintOutcomeNotifications(
      supabase,
      [{ work_item_id: 'w1', status: 'failed' }],
      depsFor(emailClient)
    );

    expect(emailClient.sendTransactional).not.toHaveBeenCalled();
    expect(summary.candidates).toBe(0);
  });

  it('stays silent for terminal rows', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [{ work_item_id: 'w1', status: 'failed', attempts: 12, next_retry_at: null }],
      items: [{ id: 'w1', title: 'Terminal', assignee: 'tympollack', tenant_id: 'tenant-1' }],
    });
    const emailClient = buildEmailClient();

    await sendMintOutcomeNotifications(supabase, [{ work_item_id: 'w1', status: 'failed' }], depsFor(emailClient));

    expect(emailClient.sendTransactional).not.toHaveBeenCalled();
  });

  it('never quotes ecosystem-pool ledger rows as personal credit', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [{ work_item_id: 'w1', status: 'attested', attempts: 1, next_retry_at: null }],
      items: [
        {
          id: 'w1',
          title: 'Upkeep-only mint',
          assignee: 'tympollack',
          project_id: 'proj-1',
          tenant_id: 'tenant-1',
        },
      ],
      // the only ledger rows for this item belong to the ecosystem pool wallet
      ledgerRows: [{ amount: 2000, user_id: 'ecosystem-pool-wallet', metadata: { work_item_id: 'w1' } }],
    });
    const emailClient = buildEmailClient();

    await sendMintOutcomeNotifications(supabase, [{ work_item_id: 'w1', status: 'attested' }], depsFor(emailClient));

    const call = emailClient.sendTransactional.mock.calls[0][0];
    expect(call.subject).not.toContain('2,000 SHT');
    expect(call.subject).toContain('Upkeep-only mint');
    expect(call.html).not.toContain('credited to your wallet');
  });

  it('respects the recipient email opt-out preference', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [{ work_item_id: 'w1', status: 'attested', attempts: 1, next_retry_at: null }],
      items: [{ id: 'w1', title: 'Opted out mint', assignee: 'tympollack', tenant_id: 'tenant-1' }],
    });
    const emailClient = buildEmailClient();
    const optOutFactory = async () => ({
      loadComplete: true,
      resolve: () => ({
        id: 'u-optout',
        email: 'optout@example.com',
        notification_preferences: {
          notify_in_app: true,
          notify_email: false,
          notify_on_assignment: true,
          notify_on_status_change: true,
        },
      }),
    });

    await sendMintOutcomeNotifications(supabase, [{ work_item_id: 'w1', status: 'attested' }], {
      emailClient: emailClient as unknown as EmailClient,
      resolverFactory: optOutFactory,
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
        { id: 'w1', title: 'Pool mint', assignee: null, tenant_id: 'tenant-1' },
        { id: 'w2', title: 'Ghost mint', assignee: 'nobody-real', tenant_id: 'tenant-1' },
      ],
    });
    const emailClient = buildEmailClient();

    await sendMintOutcomeNotifications(
      supabase,
      [
        { work_item_id: 'w1', status: 'attested' },
        { work_item_id: 'w2', status: 'attested' },
      ],
      depsFor(emailClient)
    );

    expect(emailClient.sendTransactional).not.toHaveBeenCalled();
  });

  it('no-ops when email is not configured', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [{ work_item_id: 'w1', status: 'attested', attempts: 1, next_retry_at: null }],
      items: [{ id: 'w1', title: 'x', assignee: 'tympollack', tenant_id: 'tenant-1' }],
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
    const broken = {
      schema: () => {
        throw new Error('db on fire');
      },
      from: () => ({
        select: () => ({ eq: () => Promise.reject(new Error('db on fire')) }),
      }),
    } as unknown as MintOutcomeClient;
    const emailClient = buildEmailClient();

    const summary = await sendMintOutcomeNotifications(
      broken,
      [{ work_item_id: 'w1', status: 'attested' }],
      depsFor(emailClient)
    );

    expect(summary.sent).toBe(0);
  });

  it('escapes HTML in item titles', async () => {
    const supabase = buildSupabaseMock({
      outboxRows: [{ work_item_id: 'w1', status: 'attested', attempts: 1, next_retry_at: null }],
      items: [
        {
          id: 'w1',
          title: '<script>alert(1)</script>',
          assignee: 'tympollack',
          project_id: 'proj-1',
          tenant_id: 'tenant-1',
        },
      ],
    });
    const emailClient = buildEmailClient();

    await sendMintOutcomeNotifications(supabase, [{ work_item_id: 'w1', status: 'attested' }], depsFor(emailClient));

    const call = emailClient.sendTransactional.mock.calls[0][0];
    expect(call.html).not.toContain('<script>');
    expect(call.html).toContain('&lt;script&gt;');
  });
});
