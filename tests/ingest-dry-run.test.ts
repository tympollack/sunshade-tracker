import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { POST as ingestHandler } from '@/app/api/v1/items/ingest/route';
import { supabaseAdmin } from '@/lib/db';
import { dispatchItemNotifications } from '@/lib/notifications';
import * as automationEngine from '@/lib/automation-engine';

vi.mock('@/lib/db', () => ({ supabaseAdmin: { from: vi.fn() } }));
vi.mock('@/lib/notifications', () => ({
  dispatchItemNotifications: vi.fn().mockResolvedValue(undefined),
  getTenantMemberRecipients: vi.fn().mockResolvedValue({
    resolve: vi.fn((a: string) => ({ id: 'u-1', email: `${a}@example.com` })),
  }),
}));

const projectSettings = {
  schema_version: '1.0',
  hierarchy: [
    { type: 'epic', label: 'Epic', level: 1, allowed_parents: [] },
    { type: 'story', label: 'Story', level: 2, allowed_parents: ['epic'] },
    { type: 'task', label: 'Task', level: 3, allowed_parents: ['story', 'epic'] },
  ],
  statuses: [
    { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1, lifecycle_category: 'unstarted' },
    { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2, lifecycle_category: 'execution' },
    { id: 'in_review', label: 'In Review', color: '#f59e0b', order: 3, lifecycle_category: 'verification' },
    { id: 'complete', label: 'Complete', color: '#22c55e', order: 4, lifecycle_category: 'terminal', is_completed: true },
  ],
  automations: [
    {
      id: 'auto-1',
      enabled: true,
      trigger: { event: 'item_created' },
      actions: [{ type: 'dispatch_webhook', url: 'https://example.com/hook' }],
    },
  ],
};

function setupDbMock(options: {
  priorRows: any[];
  parentRefLookup?: Record<string, string>;
  parentIdToRef?: Record<string, string>;
  spies: {
    upsert: ReturnType<typeof vi.fn>;
    insert: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    auditInsert: ReturnType<typeof vi.fn>;
  };
}) {
  const mockTenant = { id: 'tenant-1', slug: 'sunshade' };
  const mockProject = {
    id: 'proj-1',
    tenant_id: mockTenant.id,
    slug: 'portfolio',
    settings: projectSettings,
  };

  vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
    if (table === 'tenants') {
      return {
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
          })),
        })),
      } as any;
    }
    if (table === 'projects') {
      return {
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            eq: vi.fn(() => ({
              is: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
              })),
              single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
            })),
          })),
        })),
      } as any;
    }
    if (table === 'work_items') {
      return {
        select: vi.fn((cols?: string) => {
          if (cols === 'order_index') {
            return {
              eq: vi.fn(() => ({
                is: vi.fn(() => ({
                  order: vi.fn(() => ({
                    limit: vi.fn(() => ({
                      single: vi.fn().mockResolvedValue({ data: { order_index: 2000 }, error: null }),
                    })),
                  })),
                })),
              })),
            };
          }
          if (cols === 'id, external_ref_id') {
            return {
              eq: vi.fn(() => ({
                in: vi.fn((_col: string, ids: string[]) => {
                  const rows = ids
                    .filter((id) => options.parentIdToRef?.[id])
                    .map((id) => ({ id, external_ref_id: options.parentIdToRef![id] }));
                  return Promise.resolve({ data: rows, error: null });
                }),
              })),
            };
          }
          if (cols === 'id') {
            return {
              eq: vi.fn(() => ({
                eq: vi.fn((_col: string, refVal: string) => ({
                  is: vi.fn(() => ({
                    maybeSingle: vi.fn().mockResolvedValue({
                      data: options.parentRefLookup?.[refVal]
                        ? { id: options.parentRefLookup[refVal] }
                        : null,
                      error: null,
                    }),
                  })),
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: options.parentRefLookup?.[refVal]
                      ? { id: options.parentRefLookup[refVal] }
                      : null,
                    error: null,
                  }),
                })),
              })),
            };
          }
          return {
            eq: vi.fn(() => ({
              in: vi.fn().mockResolvedValue({ data: options.priorRows, error: null }),
            })),
          };
        }),
        upsert: options.spies.upsert,
        insert: options.spies.insert,
        update: options.spies.update,
      } as any;
    }
    if (table === 'audit_logs') {
      return {
        insert: options.spies.auditInsert,
      } as any;
    }
    return {} as any;
  });
}

describe('POST /api/v1/items/ingest dry-run and discrepancy report (TASK-TRK-INGEST-CONFLICT-DIFF-REPORT)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('performs zero DB writes or side effects on ?dry_run=true and returns full discrepancy report', async () => {
    const autoSpy = vi.spyOn(automationEngine, 'executeProjectAutomations').mockResolvedValue(undefined);
    const spies = {
      upsert: vi.fn(),
      insert: vi.fn(),
      update: vi.fn(),
      auditInsert: vi.fn(),
    };

    const existingStory = {
      id: 'story-uuid-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: 'epic-old-uuid',
      external_ref_id: 'STORY-EX',
      item_type: 'story',
      status: 'in_review',
      title: 'Live Story',
      description: 'Live description',
      assignee: 'alice',
      order_index: 1000,
      deleted_at: null,
      updated_at: '2026-10-01T00:00:00.000Z',
      metadata: { story_points: 5, live_key: 'keep' },
    };

    setupDbMock({
      priorRows: [existingStory],
      parentRefLookup: { 'EPIC-NEW': 'epic-new-uuid' },
      parentIdToRef: { 'epic-old-uuid': 'EPIC-OLD' },
      spies,
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items/ingest?dry_run=true', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tk_live_test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        project_slug: 'portfolio',
        items: [
          {
            external_ref_id: 'STORY-NEW',
            title: 'Brand New Story',
            item_type: 'story',
            status: 'not_started',
            assignee: 'alice',
          },
          {
            external_ref_id: 'STORY-EX',
            title: 'Live Story',
            status: 'not_started',
            assignee: 'bob',
            parent_ref_id: 'EPIC-NEW',
            metadata: { story_points: 8, added_key: 'yes' },
          },
        ],
      }),
    });

    const res = await ingestHandler(req);
    expect(res.status).toBe(200);

    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.dry_run).toBe(true);
    expect(json.merge_strategy).toBe('preserve_existing');
    expect(json.summary).toEqual({
      created: 1,
      updated: 1,
      skipped_conflicts: 4,
    });
    expect(json.discrepancies).toEqual([
      {
        external_ref_id: 'STORY-EX',
        field: 'status',
        existing_value: 'in_review',
        incoming_value: 'not_started',
        resolution: 'preserved_existing',
        reason: 'STALE_STATUS_REGRESSION',
      },
      {
        external_ref_id: 'STORY-EX',
        field: 'assignee',
        existing_value: 'alice',
        incoming_value: 'bob',
        resolution: 'preserved_existing',
        reason: 'ASSIGNEE_OVERRIDE_BLOCKED',
      },
      {
        external_ref_id: 'STORY-EX',
        field: 'parent_ref_id',
        existing_value: 'EPIC-OLD',
        incoming_value: 'EPIC-NEW',
        incoming_parent_id: 'epic-new-uuid',
        resolution: 'preserved_existing',
        reason: 'PARENT_REPARENT_BLOCKED',
      },
      {
        external_ref_id: 'STORY-EX',
        field: 'metadata.story_points',
        existing_value: 5,
        incoming_value: 8,
        resolution: 'preserved_existing',
        reason: 'STORY_POINTS_CHANGE_ON_ACTIVE_ITEM',
      },
    ]);

    // Zero DB writes or side effects
    expect(spies.upsert).not.toHaveBeenCalled();
    expect(spies.insert).not.toHaveBeenCalled();
    expect(spies.update).not.toHaveBeenCalled();
    expect(spies.auditInsert).not.toHaveBeenCalled();
    expect(dispatchItemNotifications).not.toHaveBeenCalled();
    expect(autoSpy).not.toHaveBeenCalled();
  });

  it('returns summary and discrepancies on live ingest while preserving conflicting fields', async () => {
    const upsertedRows: any[] = [];
    const spies = {
      upsert: vi.fn((payload: any) => {
        const row = { id: 'story-uuid-1', ...payload };
        upsertedRows.push(row);
        return {
          select: vi.fn(() => ({
            single: vi.fn().mockResolvedValue({ data: row, error: null }),
          })),
        };
      }),
      insert: vi.fn(),
      update: vi.fn(),
      auditInsert: vi.fn(() => ({
        select: vi.fn().mockResolvedValue({ data: [], error: null }),
      })),
    };

    setupDbMock({
      priorRows: [
        {
          id: 'story-uuid-1',
          tenant_id: 'tenant-1',
          project_id: 'proj-1',
          parent_id: null,
          external_ref_id: 'STORY-LIVE',
          item_type: 'story',
          status: 'complete',
          title: 'Completed Story',
          description: 'Done',
          assignee: 'tympollack',
          order_index: 1000,
          deleted_at: null,
          updated_at: '2026-10-01T00:00:00.000Z',
          metadata: { story_points: 3, keep: true },
        },
      ],
      spies,
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items/ingest', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tk_live_test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        project_slug: 'portfolio',
        items: [
          {
            external_ref_id: 'STORY-LIVE',
            title: 'Completed Story',
            status: 'not_started',
            metadata: { story_points: 5, extra: 1 },
          },
        ],
      }),
    });

    const res = await ingestHandler(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.dry_run).toBe(false);
    expect(json.summary).toEqual({
      created: 0,
      updated: 1,
      skipped_conflicts: 2,
    });
    expect(json.discrepancies).toHaveLength(2);
    expect(upsertedRows[0].status).toBe('complete');
    expect(upsertedRows[0].metadata.story_points).toBe(3);
    expect(upsertedRows[0].metadata.keep).toBe(true);
    expect(upsertedRows[0].metadata.extra).toBe(1);
    expect(upsertedRows[0].metadata.ingest_conflicts).toHaveLength(2);
  });

  it('supports ?dry_run=true in multi-project batches mode with zero DB writes', async () => {
    const spies = {
      upsert: vi.fn(),
      insert: vi.fn(),
      update: vi.fn(),
      auditInsert: vi.fn(),
    };
    setupDbMock({ priorRows: [], spies });

    const req = new NextRequest('http://localhost:3000/api/v1/items/ingest?dry_run=true', {
      method: 'POST',
      headers: { Authorization: 'Bearer tk_live_test' },
      body: JSON.stringify({
        batches: [
          {
            project_slug: 'portfolio',
            items: [{ external_ref_id: 'B-1', title: 'Preview Batch Item' }],
          },
        ],
      }),
    });

    const res = await ingestHandler(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.dry_run).toBe(true);
    expect(json.summary).toMatchObject({
      total_batches: 1,
      succeeded_batches: 1,
      failed_batches: 0,
      created: 1,
      updated: 0,
      skipped_conflicts: 0,
    });
    expect(spies.upsert).not.toHaveBeenCalled();
    expect(spies.insert).not.toHaveBeenCalled();
  });

  it('PR-247 BUG_0002: fails with 500 instead of destructive upsert when prior-row lookup returns an error', async () => {
    const mockTenant = { id: 'tenant-1', slug: 'sunshade' };
    const mockProject = { id: 'proj-1', tenant_id: 'tenant-1', slug: 'portfolio', settings: projectSettings };
    const upsertSpy = vi.fn();

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                is: vi.fn(() => ({
                  single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
                })),
                single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        return {
          select: vi.fn((cols?: string) => {
            if (cols === 'order_index') {
              return {
                eq: vi.fn(() => ({
                  is: vi.fn(() => ({
                    order: vi.fn(() => ({
                      limit: vi.fn(() => ({
                        single: vi.fn().mockResolvedValue({ data: { order_index: 1000 }, error: null }),
                      })),
                    })),
                  })),
                })),
              };
            }
            return {
              eq: vi.fn(() => ({
                in: vi.fn().mockResolvedValue({ data: null, error: { message: 'lookup timeout' } }),
              })),
            };
          }),
          upsert: upsertSpy,
        } as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items/ingest', {
      method: 'POST',
      headers: { Authorization: 'Bearer tk_live_test' },
      body: JSON.stringify({
        project_slug: 'portfolio',
        items: [{ external_ref_id: 'STORY-1', title: 'Should Abort' }],
      }),
    });

    const res = await ingestHandler(req);
    expect(res.status).toBe(500);
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it('PR-247 BUG_0006: tracks dry-run projections across repeated batches for the same project', async () => {
    const spies = {
      upsert: vi.fn(),
      insert: vi.fn(),
      update: vi.fn(),
      auditInsert: vi.fn(),
    };
    setupDbMock({ priorRows: [], spies });

    const req = new NextRequest('http://localhost:3000/api/v1/items/ingest?dry_run=true', {
      method: 'POST',
      headers: { Authorization: 'Bearer tk_live_test' },
      body: JSON.stringify({
        batches: [
          {
            project_slug: 'portfolio',
            items: [{ external_ref_id: 'DUP-1', title: 'First Title' }],
          },
          {
            project_slug: 'portfolio',
            items: [{ external_ref_id: 'DUP-1', title: 'Updated Title' }],
          },
        ],
      }),
    });

    const res = await ingestHandler(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.summary).toMatchObject({
      created: 1,
      updated: 1,
      skipped_conflicts: 0,
    });
    expect(spies.upsert).not.toHaveBeenCalled();
    expect(spies.insert).not.toHaveBeenCalled();
  });

  it('PR-247 BUG_0007: advances order_index sequentially for overwrite updates omitting order_index', async () => {
    const upsertedOrders: number[] = [];
    const spies = {
      upsert: vi.fn((payload: any) => {
        upsertedOrders.push(payload.order_index);
        return {
          select: vi.fn(() => ({
            single: vi.fn().mockResolvedValue({ data: { id: payload.external_ref_id, ...payload }, error: null }),
          })),
        };
      }),
      insert: vi.fn(),
      update: vi.fn(),
      auditInsert: vi.fn(() => ({
        select: vi.fn().mockResolvedValue({ data: [], error: null }),
      })),
    };

    setupDbMock({
      priorRows: [
        { id: 'id-a', external_ref_id: 'TASK-A', title: 'Old A', order_index: 100, status: 'not_started', item_type: 'task', deleted_at: null, metadata: {} },
        { id: 'id-b', external_ref_id: 'TASK-B', title: 'Old B', order_index: 200, status: 'not_started', item_type: 'task', deleted_at: null, metadata: {} },
      ],
      spies,
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items/ingest', {
      method: 'POST',
      headers: { Authorization: 'Bearer tk_live_test' },
      body: JSON.stringify({
        project_slug: 'portfolio',
        merge_strategy: 'overwrite',
        items: [
          { external_ref_id: 'TASK-A', title: 'New A' },
          { external_ref_id: 'TASK-B', title: 'New B' },
        ],
      }),
    });

    const res = await ingestHandler(req);
    expect(res.status).toBe(200);
    expect(upsertedOrders[0]).not.toBe(upsertedOrders[1]);
    expect(upsertedOrders[1] - upsertedOrders[0]).toBe(1000);
  });

  it('PR-247 BUG_0005: returns dry-run 500 error instead of 200 when item projection throws', async () => {
    const mockTenant = { id: 'tenant-1', slug: 'sunshade' };
    const mockProject = {
      id: 'proj-1',
      tenant_id: 'tenant-1',
      slug: 'portfolio',
      settings: {
        ...projectSettings,
        sprint_settings: {
          sprints: [{ id: 's-1', name: 'Sprint 1', status: 'active' }],
        },
      },
    };
    const spies = {
      upsert: vi.fn(),
      insert: vi.fn(),
      update: vi.fn(),
      auditInsert: vi.fn(),
    };
    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return { select: vi.fn(() => ({ eq: vi.fn(() => ({ single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }) })) })) } as any;
      }
      if (table === 'projects') {
        return { select: vi.fn(() => ({ eq: vi.fn(() => ({ eq: vi.fn(() => ({ is: vi.fn(() => ({ single: vi.fn().mockResolvedValue({ data: mockProject, error: null }) })), single: vi.fn().mockResolvedValue({ data: mockProject, error: null }) })) })) })) } as any;
      }
      if (table === 'work_items') {
        return {
          select: vi.fn((cols?: string) => {
            if (cols === 'order_index') {
              return { eq: vi.fn(() => ({ is: vi.fn(() => ({ order: vi.fn(() => ({ limit: vi.fn(() => ({ single: vi.fn().mockResolvedValue({ data: null, error: null }) })) })) })) })) };
            }
            return { eq: vi.fn(() => ({ in: vi.fn().mockResolvedValue({ data: [], error: null }) })) };
          }),
          upsert: spies.upsert,
          insert: spies.insert,
        } as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items/ingest?dry_run=true', {
      method: 'POST',
      headers: { Authorization: 'Bearer tk_live_test' },
      body: JSON.stringify({
        project_slug: 'portfolio',
        items: [
          { external_ref_id: 'OK-1', title: 'Valid item', metadata: { sprint: 'Sprint 1' } },
          { external_ref_id: 'NUM-2', title: 'Numeric sprint item', metadata: { sprint: 42 } },
        ],
      }),
    });

    const res = await ingestHandler(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.count).toBe(2);
    expect(spies.upsert).not.toHaveBeenCalled();

    // Also verify a genuine mid-loop exception returns HTTP 500 instead of 200 during dry_run
    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return { select: vi.fn(() => ({ eq: vi.fn(() => ({ single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }) })) })) } as any;
      }
      if (table === 'projects') {
        return { select: vi.fn(() => ({ eq: vi.fn(() => ({ eq: vi.fn(() => ({ is: vi.fn(() => ({ single: vi.fn().mockResolvedValue({ data: mockProject, error: null }) })), single: vi.fn().mockResolvedValue({ data: mockProject, error: null }) })) })) })) } as any;
      }
      if (table === 'work_items') {
        return {
          select: vi.fn((cols?: string) => {
            if (cols === 'order_index') {
              return { eq: vi.fn(() => ({ is: vi.fn(() => ({ order: vi.fn(() => ({ limit: vi.fn(() => ({ single: vi.fn().mockResolvedValue({ data: null, error: null }) })) })) })) })) };
            }
            if (cols === 'id') {
              return { eq: vi.fn(() => ({ eq: vi.fn(() => ({ is: vi.fn(() => ({ maybeSingle: vi.fn().mockRejectedValue(new Error('parent lookup exploded')) })) })) })) };
            }
            return { eq: vi.fn(() => ({ in: vi.fn().mockResolvedValue({ data: [], error: null }) })) };
          }),
          upsert: spies.upsert,
          insert: spies.insert,
        } as any;
      }
      return {} as any;
    });

    const errReq = new NextRequest('http://localhost:3000/api/v1/items/ingest?dry_run=true', {
      method: 'POST',
      headers: { Authorization: 'Bearer tk_live_test' },
      body: JSON.stringify({
        project_slug: 'portfolio',
        items: [{ external_ref_id: 'BAD-1', title: 'Throws during parent lookup', parent_ref_id: 'EPIC-BOOM' }],
      }),
    });
    const errRes = await ingestHandler(errReq);
    expect(errRes.status).toBe(500);
    const errJson = await errRes.json();
    expect(errJson.success).toBe(false);
    expect(errJson.dry_run).toBe(true);
    expect(errJson.error).toContain('parent lookup exploded');
  });
});
