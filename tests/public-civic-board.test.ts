import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  buildPublicBoardItems,
  isProjectPublic,
  resolvePublicLifecycleStage,
  sanitizePublicWorkItem,
} from '@/lib/services/publicBoardService';

const { notFoundMock, fromMock } = vi.hoisted(() => ({
  notFoundMock: vi.fn(() => {
    const err = new Error('NEXT_NOT_FOUND');
    (err as Error & { digest: string }).digest = 'NEXT_HTTP_ERROR_FALLBACK;404';
    throw err;
  }),
  fromMock: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  notFound: notFoundMock,
}));

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: fromMock,
  },
}));

import PublicProjectBoardPage from '@/app/(public)/public/[tenantSlug]/[projectSlug]/page';

function makeQueryChain(result: { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {};
  chain.select = vi.fn(() => chain);
  chain.eq = vi.fn(() => chain);
  chain.is = vi.fn(() => chain);
  chain.order = vi.fn(async () => result);
  chain.maybeSingle = vi.fn(async () => result);
  return chain;
}

describe('publicBoardService & PublicProjectBoardPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('strictly verifies project is_public flag', () => {
    expect(isProjectPublic(null)).toBe(false);
    expect(isProjectPublic({})).toBe(false);
    expect(isProjectPublic({ is_public: false })).toBe(false);
    expect(isProjectPublic({ is_public: 'false' })).toBe(false);
    expect(isProjectPublic({ is_public: true })).toBe(true);
    expect(isProjectPublic({ is_public: 'true' })).toBe(true);
  });

  it('maps statuses to execution, verification, and staging and hides private/backlog rows', () => {
    expect(resolvePublicLifecycleStage({ id: '1', status: 'in_progress' })).toBe('execution');
    expect(resolvePublicLifecycleStage({ id: '2', status: 'in_review' })).toBe('verification');
    expect(resolvePublicLifecycleStage({ id: '3', status: 'complete' })).toBe('staging');
    expect(resolvePublicLifecycleStage({ id: '4', status: 'not_started' })).toBeNull();
    expect(
      resolvePublicLifecycleStage({ id: '5', status: 'in_progress', metadata: { visibility: 'private' } })
    ).toBeNull();
    expect(
      resolvePublicLifecycleStage({ id: '6', status: 'backlog', metadata: { public_stage: 'verification' } })
    ).toBe('verification');
    expect(
      resolvePublicLifecycleStage(
        { id: '7', status: 'accepted' },
        { statuses: [{ id: 'accepted', is_completed: true }] }
      )
    ).toBe('staging');
  });

  it('scrubs secrets, emails, IP addresses, and strips internal metadata fields', () => {
    const projected = sanitizePublicWorkItem({
      id: 'item-1',
      external_ref_id: 'CIV-101',
      title: 'Fix signage near 10.20.30.40',
      description: 'Contact ops@example.com with api_key=supersecret123 and tk_live_abcdef1234567890',
      item_type: 'task',
      status: 'in_progress',
      order_index: 100,
      updated_at: '2027-01-02T00:00:00.000Z',
      metadata: {
        priority: 'High',
        agent_prompt: 'INTERNAL SYSTEM PROMPT',
        internal_comments: ['secret dev note'],
        runtime_logs: ['trace'],
      },
    });

    expect(projected).not.toBeNull();
    expect(projected!.title).not.toContain('10.20.30.40');
    expect(projected!.description).not.toContain('ops@example.com');
    expect(projected!.description).not.toContain('supersecret123');
    expect(projected!.description).not.toContain('tk_live_abcdef1234567890');
    expect(Object.keys(projected!)).not.toContain('metadata');
    expect(Object.keys(projected!)).not.toContain('agent_prompt');
  });

  it('returns 404 (notFound) when a project is private', async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return makeQueryChain({ data: { id: 't1', slug: 'civic', name: 'Civic' }, error: null });
      }
      if (table === 'projects') {
        return makeQueryChain({
          data: { id: 'p1', slug: 'internal', name: 'Internal', settings: { is_public: false } },
          error: null,
        });
      }
      return makeQueryChain({ data: [], error: null });
    });

    await expect(
      PublicProjectBoardPage({
        params: Promise.resolve({ tenantSlug: 'civic', projectSlug: 'internal' }),
      })
    ).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFoundMock).toHaveBeenCalledTimes(1);
  });

  it('renders board data without redirecting when project is public', async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return makeQueryChain({ data: { id: 't1', slug: 'civic', name: 'Civic' }, error: null });
      }
      if (table === 'projects') {
        return makeQueryChain({
          data: { id: 'p1', slug: 'roadmap', name: 'Public Roadmap', description: 'Open ledger', settings: { is_public: true } },
          error: null,
        });
      }
      return makeQueryChain({
        data: [
          { id: 'w1', title: 'Public Task', status: 'in_progress', item_type: 'task', order_index: 10 },
          { id: 'w2', title: 'Hidden Backlog', status: 'not_started', item_type: 'task', order_index: 20 },
        ],
        error: null,
      });
    });

    const el = await PublicProjectBoardPage({
      params: Promise.resolve({ tenantSlug: 'civic', projectSlug: 'roadmap' }),
    });
    expect(el).toBeTruthy();
    expect(notFoundMock).not.toHaveBeenCalled();

    const built = buildPublicBoardItems([
      { id: 'w1', title: 'Public Task', status: 'in_progress', order_index: 10 },
      { id: 'w2', title: 'Hidden Backlog', status: 'not_started', order_index: 20 },
    ]);
    expect(built).toHaveLength(1);
    expect(built[0].stage).toBe('execution');
  });
});
