import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { PATCH as itemsPATCH, PUT as itemsPUT } from '@/app/api/v1/items/route';
import { PATCH as itemByIdPATCH, PUT as itemByIdPUT } from '@/app/api/v1/items/[id]/route';
import { PATCH as bulkPATCH } from '@/app/api/v1/items/bulk/route';
import * as authGuard from '@/lib/auth-guard';
import { supabaseAdmin } from '@/lib/db';
import { recordAuditLog } from '@/lib/audit-log';


// Supabase mock chains in these tests are loosely typed by design: the real
// client is deeply generic and structural mock builders cannot satisfy it.
// The escape hatch is consolidated in this alias; proper mock typing is
// tracked in STORY-TRK-LINT-BURNDOWN.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockChain = any;

vi.mock('@/lib/auth-guard', () => ({
  authenticate: vi.fn(),
}));

vi.mock('@/lib/audit-log', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/audit-log')>();
  return {
    ...actual,
    recordAuditLog: vi.fn().mockResolvedValue(null),
    recordBulkAuditLogs: vi.fn().mockResolvedValue(null),
  };
});

vi.mock('@/lib/notifications', () => ({
  resolveRecipient: vi.fn().mockResolvedValue(null),
  dispatchItemNotifications: vi.fn().mockResolvedValue(undefined),
  getTenantMemberRecipients: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
    rpc: vi.fn(),
    schema: vi.fn(),
  },
}));

describe('TASK-TRK-DECOUPLE-COMPLETION-AND-STANDARDIZE-REFUSALS', () => {
  const projectRow = {
    id: 'proj-1',
    settings: {
      ledger_mode: 'standard_workspace',
      hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
      statuses: [
        { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
        { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
      ],
      transition_guards: [
        {
          id: 'guard-complete-pr',
          name: 'PR Required',
          enabled: true,
          target_status: 'complete',
          conditions: [
            { field: 'metadata.pr_url', operator: '$is_not_null', message: 'Missing Pull Request URL' },
          ],
        },
      ],
    },
  };

  function makeExistingItem(overrides: Record<string, any> = {}) {
    return {
      id: 'item-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      item_type: 'task',
      status: 'in_progress',
      title: 'Resilient Task',
      assignee: 'alice',
      order_index: 1000,
      metadata: {},
      updated_at: '2026-12-13T00:00:00Z',
      ...overrides,
    };
  }

  function setupMocks(existingItem: any, options?: { projectSettings?: any; rpcImpl?: any }) {
    let persistedRow = { ...existingItem };
    const capturedUpdates: any[] = [];
    const outboxUpserts: MockChain[] = [];
    const proj = options?.projectSettings
      ? { id: 'proj-1', settings: options.projectSettings }
      : projectRow;

    if (options?.rpcImpl) {
      (supabaseAdmin as any).rpc = vi.fn(options.rpcImpl);
      (supabaseAdmin as any).schema = vi.fn(() => supabaseAdmin);
    } else {
      (supabaseAdmin as any).rpc = undefined;
      (supabaseAdmin as any).schema = undefined;
    }

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'work_items') {
        return {
          select: vi.fn(() => {
            const chain: any = {
              eq: vi.fn(() => chain),
              in: vi.fn(() => chain),
              is: vi.fn(() => chain),
              single: vi.fn().mockImplementation(() => Promise.resolve({ data: persistedRow, error: null })),
              maybeSingle: vi.fn().mockImplementation(() => Promise.resolve({ data: persistedRow, error: null })),
              then: (resolve: any) => resolve({ data: [persistedRow], error: null }),
            };
            return chain;
          }),
          update: vi.fn((fields: any) => {
            capturedUpdates.push(fields);
            persistedRow = { ...persistedRow, ...fields };
            const chain: any = {
              eq: vi.fn(() => chain),
              in: vi.fn(() => chain),
              is: vi.fn(() => chain),
              select: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: persistedRow, error: null }),
                then: (resolve: any) => resolve({ data: [persistedRow], error: null }),
              })),
              then: (resolve: any) => resolve({ data: persistedRow, error: null }),
            };
            return chain;
          }),
        } as any;
      }

      if (table === 'projects') {
        return {
          select: vi.fn(() => {
            const chain: any = {
              eq: vi.fn(() => chain),
              is: vi.fn(() => chain),
              single: vi.fn().mockResolvedValue({ data: proj, error: null }),
              maybeSingle: vi.fn().mockResolvedValue({ data: proj, error: null }),
            };
            return chain;
          }),
        } as any;
      }

      if (table === 'mint_attestation_outbox') {
        return {
          select: vi.fn(() => {
            const chain: MockChain = {
              eq: vi.fn(() => chain),
              in: vi.fn(() => chain),
              lte: vi.fn(() => chain),
              order: vi.fn(() => chain),
              limit: vi.fn().mockResolvedValue({ data: [], error: null }),
              maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
              then: (resolve: MockChain) => resolve({ data: [], error: null }),
            };
            return chain;
          }),
          upsert: vi.fn((row: MockChain) => {
            outboxUpserts.push(row);
            return {
              select: vi.fn(() => ({
                maybeSingle: vi.fn().mockResolvedValue({
                  data: { id: 'outbox-1', created_at: new Date().toISOString(), ...row },
                  error: null,
                }),
              })),
            };
          }),
          update: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                select: vi.fn(() => ({
                  maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                })),
              })),
              select: vi.fn(() => ({
                maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
              })),
            })),
          })),
        } as MockChain;
      }

      return {
        select: vi.fn(() => ({
          eq: vi.fn().mockResolvedValue({ data: [], error: null }),
        })),
      } as any;
    });

    return { capturedUpdates, getPersistedRow: () => persistedRow, outboxUpserts };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    (supabaseAdmin as any).rpc = vi.fn();
  });

  it('returns standardized refusal envelope for ACTIVE_LEASE_HELD and honors override_guard for admins', async () => {
    const futureLease = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const item = makeExistingItem({
      assignee: 'runner-a',
      metadata: {
        lease_holder: 'runner-a',
        lease_expires_at: futureLease,
      },
    });
    setupMocks(item);

    // Non-admin member cannot pass override_guard
    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: {
        tenant: { id: 'tenant-1', slug: 'pym-energy' },
        userId: 'member-1',
        role: 'member',
        userName: 'Bob',
      } as any,
    });

    const deniedOverrideRes = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'item-1', assignee: 'bob', override_guard: true }),
      })
    );
    expect(deniedOverrideRes.status).toBe(403);
    const deniedJson = await deniedOverrideRes.json();
    expect(deniedJson).toMatchObject({
      code: 'FORBIDDEN_OVERRIDE',
      overridable: false,
    });

    // Without override -> standardized 409 ACTIVE_LEASE_HELD
    const blockedRes = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'item-1', assignee: 'bob' }),
      })
    );
    expect(blockedRes.status).toBe(409);
    const blockedJson = await blockedRes.json();
    expect(blockedJson).toMatchObject({
      code: 'ACTIVE_LEASE_HELD',
      overridable: true,
      details: expect.objectContaining({
        lease_holder: 'runner-a',
        requested_assignee: 'bob',
      }),
    });
    expect(typeof blockedJson.error).toBe('string');

    // Admin with override_guard: true -> 200 and logged in metadata & audit log
    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: {
        tenant: { id: 'tenant-1', slug: 'pym-energy' },
        userId: 'admin-1',
        role: 'admin',
        userName: 'AliceAdmin',
      } as any,
    });

    const overrideRes = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'item-1', assignee: 'bob', override_guard: true }),
      })
    );
    expect(overrideRes.status).toBe(200);
    const overrideJson = await overrideRes.json();
    expect(overrideJson.item.assignee).toBe('bob');
    expect(overrideJson.item.metadata.last_guard_override).toMatchObject({
      overridden_by: 'AliceAdmin',
      override_parameter: 'override_guard',
      overridden_guards: ['ACTIVE_LEASE_HELD'],
    });
    expect(recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        changed_fields: expect.objectContaining({
          guard_override: expect.objectContaining({
            after: expect.objectContaining({
              overridden_by: 'AliceAdmin',
              override_parameter: 'override_guard',
            }),
          }),
        }),
      })
    );
  });

  it('returns standardized refusal envelope for COOLDOWN_ACTIVE and SPRINT_LOCKED', async () => {
    const futureCooldown = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    setupMocks(
      makeExistingItem({
        metadata: { cooldown_until: futureCooldown },
      })
    );
    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: {
        tenant: { id: 'tenant-1', slug: 'pym-energy' },
        userId: 'member-1',
        role: 'member',
        userName: 'Bob',
      } as any,
    });

    const cooldownRes = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'item-1', assignee: 'bob' }),
      })
    );
    expect(cooldownRes.status).toBe(429);
    const cooldownJson = await cooldownRes.json();
    expect(cooldownJson).toMatchObject({
      code: 'COOLDOWN_ACTIVE',
      overridable: true,
      details: expect.objectContaining({ cooldown_until: futureCooldown }),
    });

    // Closed sprint lock -> non-overridable SPRINT_LOCKED
    setupMocks(
      makeExistingItem({
        status: 'complete',
        metadata: { sprint: 'Sprint 2026-Q3' },
      }),
      {
        projectSettings: {
          ...projectRow.settings,
          sprint_settings: {
            sprints: [{ id: 's-old', name: 'Sprint 2026-Q3', status: 'completed' }],
          },
        },
      }
    );

    const lockedRes = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'item-1', assignee: 'bob' }),
      })
    );
    expect(lockedRes.status).toBe(403);
    const lockedJson = await lockedRes.json();
    expect(lockedJson).toMatchObject({
      code: 'SPRINT_LOCKED',
      overridable: false,
      details: expect.objectContaining({ sprint: 'Sprint 2026-Q3' }),
    });
  });

  it('returns overridable GUARD_REJECTED and MISSING_VERIFICATION_ARTIFACT on completion and honors override_guard / legacy override_capacity', async () => {
    setupMocks(makeExistingItem({ metadata: { require_verification_artifact: true } }));

    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: {
        tenant: { id: 'tenant-1', slug: 'pym-energy' },
        userId: 'admin-1',
        role: 'owner',
        userName: 'Tymz',
      } as any,
    });

    const guardRes = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'item-1', status: 'complete' }),
      })
    );
    expect(guardRes.status).toBe(422);
    const guardJson = await guardRes.json();
    expect(guardJson).toMatchObject({
      code: 'GUARD_REJECTED',
      overridable: true,
      details: {
        target_status: 'complete',
        violations: ['Missing Pull Request URL'],
      },
    });

    // When transition guard passes (or no transition guard) but artifact is missing -> MISSING_VERIFICATION_ARTIFACT
    setupMocks(makeExistingItem({ metadata: { require_verification_artifact: true } }), {
      projectSettings: {
        ...projectRow.settings,
        transition_guards: [],
      },
    });
    const artifactRes = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'item-1', status: 'complete' }),
      })
    );
    expect(artifactRes.status).toBe(422);
    const artifactJson = await artifactRes.json();
    expect(artifactJson).toMatchObject({
      code: 'MISSING_VERIFICATION_ARTIFACT',
      overridable: true,
    });

    // Legacy override_capacity: true still works for admins to override completion guards
    setupMocks(makeExistingItem({ metadata: { require_verification_artifact: true } }));
    const overrideRes = await itemsPUT(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'item-1', status: 'complete', override_capacity: true }),
      })
    );
    expect(overrideRes.status).toBe(200);
    const overrideJson = await overrideRes.json();
    expect(overrideJson.item.status).toBe('complete');
    expect(overrideJson.item.metadata.last_guard_override.overridden_guards).toEqual([
      'GUARD_REJECTED',
      'MISSING_VERIFICATION_ARTIFACT',
    ]);
  });

  it('enqueues mint attestation on completion without contacting the engine and preserves operational complete status', async () => {
    const item = makeExistingItem({
      metadata: { pr_url: 'https://github.com/org/repo/pull/42' },
    });

    const prevBountyUrl = process.env.BOUNTY_ENGINE_URL;
    const prevBountyKey = process.env.BOUNTY_ENGINE_API_KEY;
    process.env.BOUNTY_ENGINE_URL = 'https://bounty.sunshade.icu';
    process.env.BOUNTY_ENGINE_API_KEY = 'test-bounty-key';

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      // Case 1: single-item completion enqueues into the outbox and stamps mint_status pending
      const { capturedUpdates, outboxUpserts } = setupMocks(item);

      vi.mocked(authGuard.authenticate).mockResolvedValue({
        errorResponse: null,
        context: {
          tenant: { id: 'tenant-1', slug: 'pym-energy' },
          userId: 'member-1',
          role: 'member',
          userName: 'Bob',
        } as any,
      });

      const resCompleted = await itemsPATCH(
        new NextRequest('http://localhost:3000/api/v1/items', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: 'item-1', status: 'complete' }),
        })
      );

      expect(resCompleted.status).toBe(200);
      const jsonCompleted = await resCompleted.json();
      expect(jsonCompleted.success).toBe(true);
      expect(jsonCompleted.item.status).toBe('complete');
      expect(jsonCompleted.item.metadata.mint_status).toBe('pending');
      expect(jsonCompleted.item.metadata.mint_queued_at).toBeTruthy();
      expect(jsonCompleted.item.metadata.mint_error).toBeUndefined();
      // Asynchronous pipeline: completion never contacts the engine and produces no warnings
      expect(jsonCompleted.warnings ?? []).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalledWith(
        'https://bounty.sunshade.icu/api/v1/mint/attest',
        expect.anything()
      );
      // Outbox row upserted as due work for the scheduled drain
      expect(outboxUpserts).toHaveLength(1);
      expect(outboxUpserts[0]).toMatchObject({
        work_item_id: 'item-1',
        status: 'pending',
      });
      // Persisted status: complete first, then metadata annotation
      expect(capturedUpdates[0].status).toBe('complete');
      expect(capturedUpdates[1].metadata.mint_status).toBe('pending');

      // Case 2: bulk completion follows the same enqueue-only contract
      const bulkMocks = setupMocks(item);

      const bulkRes = await bulkPATCH(
        new NextRequest('http://localhost:3000/api/v1/items/bulk', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ids: ['item-1'],
            updates: { status: 'complete' },
          }),
        })
      );
      expect(bulkRes.status).toBe(200);
      const bulkJson = await bulkRes.json();
      expect(bulkJson.success).toBe(true);
      expect(bulkJson.items[0].status).toBe('complete');
      expect(bulkJson.items[0].metadata.mint_status).toBe('pending');
      expect(bulkJson.warnings ?? []).toEqual([]);
      expect(bulkMocks.outboxUpserts.length).toBeGreaterThan(0);
    } finally {
      fetchSpy.mockRestore();
      if (prevBountyUrl === undefined) delete process.env.BOUNTY_ENGINE_URL;
      else process.env.BOUNTY_ENGINE_URL = prevBountyUrl;
      if (prevBountyKey === undefined) delete process.env.BOUNTY_ENGINE_API_KEY;
      else process.env.BOUNTY_ENGINE_API_KEY = prevBountyKey;
    }
  });

  it('rejects non-boolean override_guard with HTTP 400 standardized envelope', async () => {
    setupMocks(makeExistingItem());
    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: {
        tenant: { id: 'tenant-1', slug: 'pym-energy' },
        userId: 'admin-1',
        role: 'admin',
        userName: 'Alice',
      } as any,
    });

    const res = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'item-1', status: 'complete', override_guard: 'yes' }),
      })
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json).toMatchObject({
      code: 'INVALID_OVERRIDE_FLAG',
      overridable: false,
    });
    expect(json.error).toContain('"override_guard" must be a boolean');
  });

  it('enqueues completion minting without direct RPCs or engine contact, preserves concurrent metadata edits, and honors custom terminal statuses', async () => {
    const publicRpcSpy = vi.fn();
    const prevBountyUrl = process.env.BOUNTY_ENGINE_URL;
    const prevBountyKey = process.env.BOUNTY_ENGINE_API_KEY;
    process.env.BOUNTY_ENGINE_URL = 'https://bounty.sunshade.icu';
    process.env.BOUNTY_ENGINE_API_KEY = 'test-bounty-key';

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    let selectCount = 0;
    const item = makeExistingItem({
      metadata: { pr_url: 'https://github.com/org/repo/pull/55' },
    });
    let persistedRow = { ...item };

    (supabaseAdmin as any).rpc = vi.fn();
    (supabaseAdmin as any).schema = vi.fn((schemaName: string) => {
      if (schemaName === 'public') {
        return { rpc: publicRpcSpy };
      }
      return supabaseAdmin;
    });

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'work_items') {
        return {
          select: vi.fn(() => {
            selectCount++;
            // Simulate concurrent metadata edit landing while attestation request was in flight
            const rowToReturn =
              selectCount >= 2
                ? {
                    ...persistedRow,
                    metadata: {
                      ...persistedRow.metadata,
                      concurrent_review_note: 'Approved by QA during mint',
                    },
                    updated_at: '2026-12-13T00:00:01Z',
                  }
                : persistedRow;
            const chain: any = {
              eq: vi.fn(() => chain),
              in: vi.fn(() => chain),
              is: vi.fn(() => chain),
              single: vi.fn().mockResolvedValue({ data: rowToReturn, error: null }),
              maybeSingle: vi.fn().mockResolvedValue({ data: rowToReturn, error: null }),
              then: (resolve: any) => resolve({ data: [rowToReturn], error: null }),
            };
            return chain;
          }),
          update: vi.fn((fields: any) => {
            persistedRow = { ...persistedRow, ...fields };
            const chain: any = {
              eq: vi.fn(() => chain),
              in: vi.fn(() => chain),
              is: vi.fn(() => chain),
              select: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: persistedRow, error: null }),
                maybeSingle: vi.fn().mockResolvedValue({ data: persistedRow, error: null }),
              })),
            };
            return chain;
          }),
        } as any;
      }
      if (table === 'projects') {
        const customProj = {
          id: 'proj-1',
          settings: {
            ...projectRow.settings,
            statuses: [
              ...projectRow.settings.statuses,
              { id: 'deployed_live', label: 'Deployed Live', color: '#22c55e', order: 4, is_completed: true },
            ],
            transition_guards: [],
          },
        };
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: customProj, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'mint_attestation_outbox') {
        return {
          select: vi.fn(() => {
            const chain: MockChain = {
              eq: vi.fn(() => chain),
              maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
            };
            return chain;
          }),
          upsert: vi.fn((row: MockChain) => ({
            select: vi.fn(() => ({
              maybeSingle: vi.fn().mockResolvedValue({
                data: { id: 'outbox-1', created_at: new Date().toISOString(), ...row },
                error: null,
              }),
            })),
          })),
        } as MockChain;
      }
      return {
        select: vi.fn(() => ({
          eq: vi.fn().mockResolvedValue({ data: [], error: null }),
        })),
      } as any;
    });

    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: {
        tenant: { id: 'tenant-1', slug: 'pym-energy' },
        userId: 'member-1',
        role: 'member',
        userName: 'Bob',
      } as any,
    });

    try {
      const res = await itemsPATCH(
        new NextRequest('http://localhost:3000/api/v1/items', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: 'item-1', status: 'deployed_live' }),
        })
      );

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.item.status).toBe('deployed_live');
      expect(publicRpcSpy).not.toHaveBeenCalled();
      const nonCacheRpcCalls = ((supabaseAdmin as any).rpc as any).mock.calls.filter(
        (call: any[]) => call[0] !== 'invalidate_efficiency_cache'
      );
      expect(nonCacheRpcCalls).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalledWith(
        'https://bounty.sunshade.icu/api/v1/mint/attest',
        expect.anything()
      );
      expect(json.item.metadata.concurrent_review_note).toBe('Approved by QA during mint');
      expect(json.item.metadata.mint_status).toBe('pending');
      expect(json.item.metadata.mint_queued_at).toBeTruthy();
      expect(json.warnings ?? []).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
      if (prevBountyUrl === undefined) delete process.env.BOUNTY_ENGINE_URL;
      else process.env.BOUNTY_ENGINE_URL = prevBountyUrl;
      if (prevBountyKey === undefined) delete process.env.BOUNTY_ENGINE_API_KEY;
      else process.env.BOUNTY_ENGINE_API_KEY = prevBountyKey;
    }
  });

  it('rejects bulk payloads on single-item /api/v1/items/[id] PATCH and PUT', async () => {
    for (const method of ['PATCH', 'PUT'] as const) {
      const handler = method === 'PUT' ? itemByIdPUT : itemByIdPATCH;
      const res = await handler(
        new NextRequest('http://localhost:3000/api/v1/items/item-A', {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: ['item-B', 'item-C'], updates: { status: 'complete' } }),
        }),
        { params: Promise.resolve({ id: 'item-A' }) }
      );
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json).toMatchObject({
        code: 'INVALID_SINGLE_ITEM_PAYLOAD',
        overridable: false,
      });
    }
  });

  it('blocks non-admin members from modifying verification policy or lease/cooldown locks and ignores display name for lease release', async () => {
    const futureLease = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const item = makeExistingItem({
      assignee: 'RunnerDisplayName',
      metadata: {
        require_verification_artifact: true,
        active_lease: true,
        lease_holder: 'RunnerDisplayName',
        lease_holder_id: 'real-holder-uuid',
        lease_expires_at: futureLease,
      },
    });
    setupMocks(item);

    // Member spoofs display name to match lease_holder
    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: {
        tenant: { id: 'tenant-1', slug: 'pym-energy' },
        userId: 'attacker-uuid',
        role: 'member',
        userName: 'RunnerDisplayName',
      } as any,
    });

    // 1. Spoofed userName cannot release active lease
    const leaseRes = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'item-1', assignee: 'someone-else' }),
      })
    );
    expect(leaseRes.status).toBe(409);
    const leaseJson = await leaseRes.json();
    expect(leaseJson.code).toBe('ACTIVE_LEASE_HELD');

    // 2. Member cannot weaken active_lease in metadata without changing assignee
    const clearLeaseRes = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'item-1', metadata: { active_lease: false } }),
      })
    );
    expect(clearLeaseRes.status).toBe(403);
    const clearLeaseJson = await clearLeaseRes.json();
    expect(clearLeaseJson.code).toBe('FORBIDDEN_POLICY_EDIT');

    // 3. Member cannot disable require_verification_artifact in metadata
    const clearVerifyRes = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'item-1', metadata: { require_verification_artifact: false } }),
      })
    );
    expect(clearVerifyRes.status).toBe(403);
    const clearVerifyJson = await clearVerifyRes.json();
    expect(clearVerifyJson.code).toBe('FORBIDDEN_POLICY_EDIT');

    // 4. Bulk route also enforces protected policy metadata edits for non-admins
    const bulkPolicyRes = await bulkPATCH(
      new NextRequest('http://localhost:3000/api/v1/items/bulk', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: ['item-1'],
          updates: { metadata: { lease_expires_at: null } },
        }),
      })
    );
    expect(bulkPolicyRes.status).toBe(403);
    const bulkPolicyJson = await bulkPolicyRes.json();
    expect(bulkPolicyJson.code).toBe('FORBIDDEN_POLICY_EDIT');
  });
});
