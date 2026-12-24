import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  computeEfficiencyConfigVersion,
  getTenantEfficiencyMetricsWithCache,
} from '@/lib/services/valueLedgerServer';
import { resolveProjectCompletionStatuses } from '@/lib/services/valueLedgerService';
import { needsAuditCompletionDateLookup } from '@/lib/services/efficiencyCacheInvalidation';
import { SprintRelationalService } from '@/lib/services/sprintRelationalService';
import { GET as getItemsRoute } from '@/app/api/v1/items/route';
import {
  clearProjectCache,
  isTenantSessionAuthorized,
  markTenantSessionAuthorized,
  revokeTenantSessionAuthorized,
} from '@/context/ProjectDataContext';
import { supabaseAdmin } from '@/lib/db';
import { authenticate } from '@/lib/auth-guard';

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
    rpc: vi.fn(),
  },
}));

vi.mock('@/lib/auth-guard', () => ({
  authenticate: vi.fn(),
}));

describe('PR #224 Review Fixes Regression Suite', () => {
  const mockTenant = {
    id: 'tenant-224',
    name: 'North Ops',
    slug: 'north-ops',
    tier: 'Enterprise',
    created_at: '2026-01-01T00:00:00.000Z',
    settings: {},
    metadata: {},
  };

  const mockProject = {
    id: 'proj-alpha',
    slug: 'alpha',
    name: 'Alpha',
    ledger_mode: 'standard_workspace',
    settings: {
      statuses: [
        { id: 'todo', label: 'To Do', lifecycle_category: 'unstarted' },
        { id: 'complete', label: 'Complete', lifecycle_category: 'terminal' },
      ],
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    clearProjectCache();
    (authenticate as any).mockResolvedValue({
      context: {
        tenant: { id: mockTenant.id, slug: mockTenant.slug },
        userId: 'user-1',
        role: 'owner',
      },
      errorResponse: null,
    });
  });

  it('BUG_0001: rollup path counts non-completion activity months for qualifying projects', async () => {
    (supabaseAdmin.rpc as any).mockResolvedValue({ data: '2026-11-15T10:00:00.000Z', error: null });
    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({ maybeSingle: async () => ({ data: mockTenant, error: null }) }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({ is: () => ({ order: async () => ({ data: [mockProject], error: null }) }) }),
          }),
        };
      }
      if (table === 'efficiency_dirty_dates') {
        return {
          select: () => ({
            eq: () => ({
              gte: () => ({ lte: () => ({ limit: async () => ({ data: [], error: null }) }) }),
            }),
          }),
        };
      }
      if (table === 'efficiency_statement_snapshots') {
        return {
          upsert: async () => ({ error: null }),
          select: () => ({
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'efficiency_rollup_coverage') {
        return {
          select: () => ({
            eq: () => ({
              gte: () => ({ lte: async () => ({ count: 92, error: null }) }), // full Q4
            }),
          }),
        };
      }
      if (table === 'efficiency_daily_rollups') {
        return {
          select: () => ({
            eq: () => ({
              gte: () => ({
                lte: () => ({
                  order: () => ({
                    order: async () => ({
                      data: [
                        {
                          project_id: mockProject.id,
                          bucket_date: '2026-10-15',
                          status: 'complete',
                          item_type: 'task',
                          completed_count: 3,
                          verified_count: 3,
                          personal_excluded_count: 0,
                          unverified_excluded_count: 0,
                          story_points_sum: 9,
                          hours_reclaimed: 0.75,
                          source_max_updated_at: '2026-10-15T10:00:00.000Z',
                          is_dirty: false,
                        },
                      ],
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: (_cols: string, opts?: any) => {
            if (opts?.head) {
              return { eq: () => ({ is: async () => ({ count: 10, error: null }) }) };
            }
            return {
              eq: () => ({
                is: () => ({
                  or: () => ({
                    order: async () => ({
                      // November has ONLY unfinished created work (no completion bucket)
                      data: [
                        {
                          id: 'nov-wip',
                          project_id: mockProject.id,
                          created_at: '2026-11-15T10:00:00.000Z',
                          updated_at: '2026-11-15T10:00:00.000Z',
                        },
                      ],
                      error: null,
                    }),
                  }),
                }),
              }),
            };
          },
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const result = await getTenantEfficiencyMetricsWithCache(mockTenant.slug, {
      period: 'quarter',
      startDate: '2026-10-01T00:00:00.000Z',
      endDate: '2026-12-31T23:59:59.999Z',
    });

    expect(result.cacheSource).toBe('rollup');
    // Both Oct (completion bucket) and Nov (unfinished activity) count -> 2 proj-mo * 2.0 hrs = 4.0 hrs
    expect(result.payload?.itemizedYields[0].metric).toBe('1 active project (2 proj-mo)');
    expect(result.payload?.itemizedYields[0].hoursReclaimed).toBe(4.0);
  });

  it('BUG_0002: computeHistoricalSprintSummary throws when a paginated work_items page fails', async () => {
    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                eq: () => ({
                  range: async (from: number) => {
                    if (from === 0) {
                      return {
                        data: Array.from({ length: 1000 }, (_, i) => ({
                          id: `item-${i}`,
                          status: 'complete',
                          sprint_id: 'sprint-1',
                          project_id: 'proj-alpha',
                          metadata: {},
                        })),
                        error: null,
                      };
                    }
                    return {
                      data: null,
                      error: { message: 'page 2 timeout' },
                    };
                  },
                }),
              }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    await expect(
      SprintRelationalService.computeHistoricalSprintSummary(mockTenant.id, {
        id: 'sprint-1',
        name: 'Sprint 1',
        project_id: 'proj-alpha',
      })
    ).rejects.toThrow('page 2 timeout');
  });

  it('BUG_0004: project delta paginates move audit logs past 1,000 rows with filter and stable order', async () => {
    const auditLogs = Array.from({ length: 1205 }, (_, i) => ({
      id: `audit-${i}`,
      item_id: `moved-item-${i}`,
      created_at: '2026-12-20T00:00:00.000Z',
      changed_fields: {
        project_id: { before: mockProject.id, after: 'proj-beta' },
      },
    }));

    const auditRangeCalls: Array<[number, number]> = [];
    let filteredBeforeProject: string | null = null;
    const orderCalls: Array<[string, boolean]> = [];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        const pq: any = {
          eq: () => pq,
          is: () => pq,
          single: async () => ({
            data: {
              id: mockProject.id,
              slug: mockProject.slug,
              name: mockProject.name,
              settings: mockProject.settings,
              updated_at: '2026-12-20T12:00:00.000Z',
            },
            error: null,
          }),
        };
        return { select: () => pq };
      }
      if (table === 'work_items') {
        const makeQ = (): any => ({
          eq: () => makeQ(),
          gt: () => makeQ(),
          lte: () => makeQ(),
          is: () => makeQ(),
          or: () => makeQ(),
          order: () => makeQ(),
          limit: async () => ({
            data: [],
            error: null,
          }),
        });
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  limit: async () => ({
                    data: [{ updated_at: '2026-12-20T12:00:00.000Z' }],
                    error: null,
                  }),
                }),
                gt: () => makeQ(),
                lte: () => makeQ(),
                or: () => makeQ(),
              }),
            }),
          }),
        };
      }
      if (table === 'audit_logs') {
        const builder: any = {
          eq: (col: string, val: string) => {
            if (col === 'changed_fields->project_id->>before') {
              filteredBeforeProject = val;
            }
            return builder;
          },
          gt: () => builder,
          order: (col: string, opts?: { ascending?: boolean }) => {
            orderCalls.push([col, Boolean(opts?.ascending)]);
            return builder;
          },
          range: async (from: number, to: number) => {
            auditRangeCalls.push([from, to]);
            return { data: auditLogs.slice(from, to + 1), error: null };
          },
        };
        return { select: () => builder };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const req = new NextRequest(
      `http://localhost:3000/api/v1/items?tenant_slug=${mockTenant.slug}&project_slug=${mockProject.slug}&updated_since=2026-12-19T00:00:00.000Z`
    );
    const res = await getItemsRoute(req);
    expect(res.status).toBe(200);
    const json = await res.json();

    expect(filteredBeforeProject).toBe(mockProject.id);
    expect(orderCalls).toEqual([
      ['created_at', true],
      ['id', true],
    ]);
    expect(auditRangeCalls).toEqual([
      [0, 999],
      [1000, 1999],
    ]);
    expect(json.evicted_ids).toHaveLength(1205);
    expect(json.evicted_ids).toContain('moved-item-1204');
  });

  it('BUG_0005: needsAuditCompletionDateLookup triggers when adding or removing completed_at override', () => {
    // Adding completed_at (prior lacked it) -> true
    expect(
      needsAuditCompletionDateLookup(
        { id: '1', metadata: {} },
        { id: '1', metadata: { completed_at: '2026-03-10T00:00:00.000Z' } }
      )
    ).toBe(true);
    // Removing completed_at (next lacks it) -> true
    expect(
      needsAuditCompletionDateLookup(
        { id: '1', metadata: { completed_at: '2026-03-10T00:00:00.000Z' } },
        { id: '1', metadata: {} }
      )
    ).toBe(true);
    // Both have valid explicit completed_at -> false
    expect(
      needsAuditCompletionDateLookup(
        { id: '1', metadata: { completed_at: '2026-02-10T00:00:00.000Z' } },
        { id: '1', metadata: { completed_at: '2026-03-10T00:00:00.000Z' } }
      )
    ).toBe(false);
  });

  it('BUG_0006: unbounded all-time requests use stable periodKey and skip snapshot persistence', async () => {
    const upsertSpy = vi.fn().mockResolvedValue({ error: null });
    (supabaseAdmin.rpc as any).mockResolvedValue({ data: '2026-10-15T10:00:00.000Z', error: null });
    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({ maybeSingle: async () => ({ data: mockTenant, error: null }) }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({ is: () => ({ order: async () => ({ data: [mockProject], error: null }) }) }),
          }),
        };
      }
      if (table === 'efficiency_dirty_dates') {
        return {
          select: () => ({
            eq: () => ({
              gte: () => ({ lte: () => ({ limit: async () => ({ data: [], error: null }) }) }),
            }),
          }),
        };
      }
      if (table === 'efficiency_statement_snapshots') {
        return { upsert: upsertSpy, select: () => { throw new Error('Should not query snapshot'); } };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({ is: () => ({ order: async () => ({ data: [], error: null }) }) }),
          }),
        };
      }
      return { select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) };
    });

    const result = await getTenantEfficiencyMetricsWithCache(mockTenant.slug, {
      period: 'all-time',
    });
    expect(result.periodKey).toBe('all-time');
    expect(upsertSpy).not.toHaveBeenCalled();

    // Advancing the reporting window across days must change the ETag for unbounded all-time
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-22T12:00:00.000Z'));
      const monday = await getTenantEfficiencyMetricsWithCache(mockTenant.slug, {
        period: 'all-time',
      });
      vi.setSystemTime(new Date('2026-12-23T12:00:00.000Z'));
      const tuesday = await getTenantEfficiencyMetricsWithCache(mockTenant.slug, {
        period: 'all-time',
      });
      expect(monday.etag).not.toBe(tuesday.etag);
    } finally {
      vi.useRealTimers();
    }
  });

  it('PR-225 BUG_0001: rollup path zeroes activeProjectsCount when only personal projects completed items', async () => {
    (supabaseAdmin.rpc as any).mockResolvedValue({ data: '2026-10-15T10:00:00.000Z', error: null });
    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({ maybeSingle: async () => ({ data: mockTenant, error: null }) }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                order: async () => ({
                  data: [
                    mockProject,
                    { ...mockProject, id: 'proj-personal', slug: 'personal', ledger_mode: 'personal_organizer' },
                  ],
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'efficiency_dirty_dates') {
        return {
          select: () => ({
            eq: () => ({ gte: () => ({ lte: () => ({ limit: async () => ({ data: [], error: null }) }) }) }),
          }),
        };
      }
      if (table === 'efficiency_statement_snapshots') {
        return {
          upsert: async () => ({ error: null }),
          select: () => ({
            eq: () => ({
              eq: () => ({
                eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
              }),
            }),
          }),
        };
      }
      if (table === 'efficiency_rollup_coverage') {
        return {
          select: () => ({ eq: () => ({ gte: () => ({ lte: async () => ({ count: 31, error: null }) }) }) }),
        };
      }
      if (table === 'efficiency_daily_rollups') {
        return {
          select: () => ({
            eq: () => ({
              gte: () => ({
                lte: () => ({
                  order: () => ({
                    order: async () => ({
                      data: [
                        {
                          project_id: 'proj-personal',
                          bucket_date: '2026-10-10',
                          status: 'complete',
                          item_type: 'task',
                          completed_count: 0,
                          verified_count: 0,
                          personal_excluded_count: 2,
                          unverified_excluded_count: 0,
                          story_points_sum: 0,
                          hours_reclaimed: 0,
                          source_max_updated_at: '2026-10-10T10:00:00.000Z',
                          is_dirty: false,
                        },
                      ],
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: (_cols: string, opts?: any) => {
            if (opts?.head) return { eq: () => ({ is: async () => ({ count: 5, error: null }) }) };
            return {
              eq: () => ({
                is: () => ({
                  or: () => ({
                    order: async () => ({
                      // Commercial project has only unfinished WIP
                      data: [
                        {
                          id: 'comm-wip',
                          project_id: mockProject.id,
                          created_at: '2026-10-15T10:00:00.000Z',
                          updated_at: '2026-10-15T10:00:00.000Z',
                        },
                      ],
                      error: null,
                    }),
                  }),
                }),
              }),
            };
          },
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const result = await getTenantEfficiencyMetricsWithCache(mockTenant.slug, {
      period: 'month',
      startDate: '2026-10-01T00:00:00.000Z',
      endDate: '2026-10-31T23:59:59.999Z',
    });
    expect(result.cacheSource).toBe('rollup');
    expect(result.payload?.kpis.activeProjectsCount).toBe(0);
    expect(result.payload?.kpis.completedItemsCount).toBe(0);
    expect(result.payload?.kpis.breakdown?.personalExcludedCount).toBe(2);
  });

  it('BUG_0007: computeEfficiencyConfigVersion incorporates tenantName and tenantTier', () => {
    const completionMap = new Map([
      [mockProject.id, resolveProjectCompletionStatuses(mockProject.settings)],
    ]);
    const v1 = computeEfficiencyConfigVersion({
      tenantName: 'North Ops',
      tenantTier: 'Enterprise',
      projects: [mockProject],
      projectCompletionMap: completionMap,
    });
    const v2 = computeEfficiencyConfigVersion({
      tenantName: 'North Engineering',
      tenantTier: 'Enterprise',
      projects: [mockProject],
      projectCompletionMap: completionMap,
    });
    const v3 = computeEfficiencyConfigVersion({
      tenantName: 'North Ops',
      tenantTier: 'Community',
      projects: [mockProject],
      projectCompletionMap: completionMap,
    });

    expect(v1).not.toBe(v2);
    expect(v1).not.toBe(v3);
  });

  it('SEC_0001: session tenant authorization flags clear on revoke and clearProjectCache', () => {
    expect(isTenantSessionAuthorized('north-ops')).toBe(false);
    markTenantSessionAuthorized('north-ops');
    expect(isTenantSessionAuthorized('north-ops')).toBe(true);
    revokeTenantSessionAuthorized('north-ops');
    expect(isTenantSessionAuthorized('north-ops')).toBe(false);

    markTenantSessionAuthorized('north-ops');
    clearProjectCache();
    expect(isTenantSessionAuthorized('north-ops')).toBe(false);
  });
});
