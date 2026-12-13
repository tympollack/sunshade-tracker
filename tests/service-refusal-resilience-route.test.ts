import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { PATCH as itemsPATCH, PUT as itemsPUT } from '@/app/api/v1/items/route';
import { PATCH as bulkPATCH } from '@/app/api/v1/items/bulk/route';
import * as authGuard from '@/lib/auth-guard';
import { supabaseAdmin } from '@/lib/db';
import { recordAuditLog } from '@/lib/audit-log';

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
      ...overrides,
    };
  }

  function setupMocks(existingItem: any, options?: { projectSettings?: any; rpcImpl?: any }) {
    let persistedRow = { ...existingItem };
    const capturedUpdates: any[] = [];
    const proj = options?.projectSettings
      ? { id: 'proj-1', settings: options.projectSettings }
      : projectRow;

    if (options?.rpcImpl) {
      vi.mocked((supabaseAdmin as any).rpc).mockImplementation(options.rpcImpl);
    } else {
      (supabaseAdmin as any).rpc = undefined;
    }

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'work_items') {
        return {
          select: vi.fn(() => {
            const chain: any = {
              eq: vi.fn(() => chain),
              in: vi.fn(() => chain),
              is: vi.fn(() => chain),
              single: vi.fn().mockResolvedValue({ data: existingItem, error: null }),
              maybeSingle: vi.fn().mockResolvedValue({ data: existingItem, error: null }),
              then: (resolve: any) => resolve({ data: [existingItem], error: null }),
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

      return {
        select: vi.fn(() => ({
          eq: vi.fn().mockResolvedValue({ data: [], error: null }),
        })),
      } as any;
    });

    return { capturedUpdates, getPersistedRow: () => persistedRow };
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

  it('persists operational complete status and returns structured warnings when downstream minting refuses or fails', async () => {
    const item = makeExistingItem({
      metadata: { pr_url: 'https://github.com/org/repo/pull/42' },
    });

    // Case 1: Weekly mint ceiling / refusal error from RPC
    const { capturedUpdates } = setupMocks(item, {
      rpcImpl: vi.fn().mockResolvedValue({
        data: null,
        error: { message: 'Weekly mint ceiling reached for tenant' },
      }),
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

    const resRefused = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'item-1', status: 'complete' }),
      })
    );

    expect(resRefused.status).toBe(200);
    const jsonRefused = await resRefused.json();
    expect(jsonRefused.success).toBe(true);
    expect(jsonRefused.item.status).toBe('complete');
    expect(jsonRefused.item.metadata.mint_status).toBe('refused');
    expect(jsonRefused.item.metadata.mint_error).toContain('Weekly mint ceiling reached');
    expect(jsonRefused.warnings).toEqual([
      expect.objectContaining({
        code: 'MINT_REFUSED',
        mint_status: 'refused',
      }),
    ]);
    // Persisted status: complete first, then metadata annotation
    expect(capturedUpdates[0].status).toBe('complete');
    expect(capturedUpdates[1].metadata.mint_status).toBe('refused');

    // Case 2: Downstream Hub 503 / timeout -> deferred warning, operational complete preserved in bulk route too
    setupMocks(item, {
      rpcImpl: vi.fn().mockRejectedValue(new Error('Hub gateway 503 timeout')),
    });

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
    expect(bulkJson.items[0].metadata.mint_status).toBe('deferred');
    expect(bulkJson.warnings).toEqual([
      expect.objectContaining({
        code: 'MINT_DEFERRED',
        mint_status: 'deferred',
      }),
    ]);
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
});
