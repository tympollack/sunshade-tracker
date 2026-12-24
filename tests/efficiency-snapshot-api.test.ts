import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import { NextRequest } from 'next/server';
import { GET as getEfficiencyRoute } from '@/app/api/v1/tenants/efficiency/route';
import { GET as getStatementsRoute } from '@/app/api/v1/statements/route';
import {
  getTenantEfficiencyMetricsWithCache,
  computeEfficiencyConfigVersion,
  buildEfficiencyEtag,
} from '@/lib/services/valueLedgerServer';
import {
  resolveProjectCompletionStatuses,
  matchesIfNoneMatch,
  isEfficiencyPeriodClosed,
  buildEfficiencyCacheControl,
  deriveEfficiencyPeriodKey,
  inspectFullUtcDayRange,
} from '@/lib/services/valueLedgerService';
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

describe('Efficiency Snapshot API, Rollup Aggregation & ETag 304', () => {
  const FIXED_NOW = new Date('2026-12-23T15:00:00.000Z');
  const CLOSED_START = '2026-10-01T00:00:00.000Z';
  const CLOSED_END = '2026-10-31T23:59:59.999Z';
  const OPEN_START = '2026-12-01T00:00:00.000Z';
  const OPEN_END = '2026-12-31T23:59:59.999Z';

  const mockTenant = {
    id: 'tenant-100',
    name: 'SunShade Ops',
    slug: 'sunshade-ops',
    tier: 'Enterprise',
    created_at: '2026-01-01T00:00:00.000Z',
    settings: {},
    metadata: {},
  };

  const mockProject = {
    id: 'proj-100',
    slug: 'core-tracker',
    name: 'Core Tracker',
    ledger_mode: 'standard_workspace',
    settings: {
      statuses: [
        { id: 'todo', label: 'To Do', lifecycle_category: 'unstarted' },
        { id: 'complete', label: 'Complete', lifecycle_category: 'terminal' },
      ],
    },
  };

  beforeAll(() => {
    vi.useFakeTimers();
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.setSystemTime(FIXED_NOW);
    (authenticate as any).mockResolvedValue({
      context: {
        tenant: { id: mockTenant.id, slug: mockTenant.slug },
        userId: 'user-1',
        role: 'owner',
      },
      errorResponse: null,
    });
  });

  it('derives period keys, closed status, Cache-Control, and matches weak/list If-None-Match headers', () => {
    expect(deriveEfficiencyPeriodKey('month', CLOSED_START, CLOSED_END)).toBe('2026-10');
    expect(deriveEfficiencyPeriodKey('month', '2026-10-20T00:00:00.000Z', CLOSED_END)).toBe(
      '2026-10:2026-10-20T00:00:00.000Z..2026-10-31T23:59:59.999Z'
    );
    expect(deriveEfficiencyPeriodKey('quarter', CLOSED_START, '2026-12-31T23:59:59.999Z')).toBe('2026-Q4');
    expect(deriveEfficiencyPeriodKey('year', '2026-01-01T00:00:00.000Z', '2026-12-31T23:59:59.999Z')).toBe('2026');

    expect(inspectFullUtcDayRange(CLOSED_START, CLOSED_END)).toEqual({
      isFullUtcDays: true,
      startDay: '2026-10-01',
      endDay: '2026-10-31',
      expectedDays: 31,
    });
    expect(
      inspectFullUtcDayRange('2026-10-15T08:00:00.000Z', '2026-10-15T12:00:00.000Z').isFullUtcDays
    ).toBe(false);

    expect(isEfficiencyPeriodClosed(CLOSED_END, FIXED_NOW)).toBe(true);
    expect(isEfficiencyPeriodClosed(OPEN_END, FIXED_NOW)).toBe(false);

    expect(buildEfficiencyCacheControl(true)).toBe(
      'private, max-age=3600, stale-while-revalidate=86400'
    );
    expect(buildEfficiencyCacheControl(false)).toBe(
      'private, max-age=60, stale-while-revalidate=300'
    );

    expect(matchesIfNoneMatch('"eff-abc"', '"eff-abc"')).toBe(true);
    expect(matchesIfNoneMatch('W/"eff-abc"', '"eff-abc"')).toBe(true);
    expect(matchesIfNoneMatch('"other", "eff-abc"', '"eff-abc"')).toBe(true);
    expect(matchesIfNoneMatch('*', '"eff-abc"')).toBe(true);
    expect(matchesIfNoneMatch('"eff-xyz"', '"eff-abc"')).toBe(false);
    expect(matchesIfNoneMatch(null, '"eff-abc"')).toBe(false);
  });

  it('serves cached snapshot verbatim on cache hit without touching work_items or audit_logs', async () => {
    const watermark = '2026-10-30T18:00:00.000Z';
    const completionMap = new Map([
      [mockProject.id, resolveProjectCompletionStatuses(mockProject.settings)],
    ]);
    const configVersion = computeEfficiencyConfigVersion({
      tenantName: mockTenant.name,
      tenantTier: mockTenant.tier,
      projects: [mockProject],
      projectCompletionMap: completionMap,
    });

    const cachedPayload = {
      tenant: { slug: mockTenant.slug, name: mockTenant.name, tier: mockTenant.tier },
      dateRange: {
        periodLabel: 'Oct 2026 Statement',
        startDate: CLOSED_START,
        endDate: CLOSED_END,
      },
      kpis: {
        completedItemsCount: 42,
        activeProjectsCount: 1,
        totalItemsCount: 100,
        totalHoursReclaimed: 12.5,
        hourlyRate: 125,
        velocityFactor: '+18%',
        grossRealizedValue: 1562.5,
        platformSubscriptionFee: 0,
        netRealizedSavings: 1562.5,
      },
      itemizedYields: [],
      ecosystemNote: 'note',
      generatedAt: '2026-11-01T00:00:00.000Z',
    };

    const touchedTables: string[] = [];
    (supabaseAdmin.rpc as any).mockResolvedValue({ data: watermark, error: null });
    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      touchedTables.push(table);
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
                order: async () => ({ data: [mockProject], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'efficiency_dirty_dates') {
        return {
          select: () => ({
            eq: () => ({
              gte: () => ({
                lte: () => ({
                  limit: async () => ({ data: [], error: null }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'efficiency_statement_snapshots') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        source_max_updated_at: '2026-10-30T18:00:00+00:00',
                        payload: cachedPayload,
                        is_closed: true,
                        computed_at: '2026-11-01T00:00:00.000Z',
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected query to table ${table}`);
    });

    const req = new NextRequest(
      `http://localhost:3000/api/v1/tenants/efficiency?period=month&start_date=${CLOSED_START}&end_date=${CLOSED_END}`
    );
    const res = await getEfficiencyRoute(req);

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Efficiency-Cache')).toBe('snapshot');
    expect(res.headers.get('Cache-Control')).toBe(
      'private, max-age=3600, stale-while-revalidate=86400'
    );
    expect(res.headers.get('ETag')).toBe(
      buildEfficiencyEtag({
        tenantId: mockTenant.id,
        periodType: 'month',
        periodKey: '2026-10',
        startDate: CLOSED_START,
        endDate: CLOSED_END,
        sourceMaxUpdatedAt: watermark,
        configVersion,
      })
    );

    const json = await res.json();
    expect(json.kpis.completedItemsCount).toBe(42);
    expect(json.cache.hit).toBe(true);
    expect(json.cache.source).toBe('snapshot');
    expect(touchedTables).not.toContain('work_items');
    expect(touchedTables).not.toContain('audit_logs');
  });

  it('returns HTTP 304 Not Modified immediately when If-None-Match matches ETag', async () => {
    const watermark = '2026-12-20T12:00:00.000Z';
    const completionMap = new Map([
      [mockProject.id, resolveProjectCompletionStatuses(mockProject.settings)],
    ]);
    const configVersion = computeEfficiencyConfigVersion({
      tenantName: mockTenant.name,
      tenantTier: mockTenant.tier,
      projects: [mockProject],
      projectCompletionMap: completionMap,
    });
    const expectedEtag = buildEfficiencyEtag({
      tenantId: mockTenant.id,
      periodType: 'month',
      periodKey: '2026-12',
      startDate: OPEN_START,
      endDate: OPEN_END,
      sourceMaxUpdatedAt: watermark,
      configVersion,
    });

    const touchedTables: string[] = [];
    (supabaseAdmin.rpc as any).mockResolvedValue({ data: watermark, error: null });
    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      touchedTables.push(table);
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
                order: async () => ({ data: [mockProject], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'efficiency_dirty_dates') {
        return {
          select: () => ({
            eq: () => ({
              gte: () => ({
                lte: () => ({
                  limit: async () => ({ data: [], error: null }),
                }),
              }),
            }),
          }),
        };
      }
      throw new Error(`Should not query ${table} on 304 short-circuit`);
    });

    const req = new NextRequest(
      `http://localhost:3000/api/v1/tenants/efficiency?period=month&start_date=${OPEN_START}&end_date=${OPEN_END}`,
      { headers: { 'If-None-Match': expectedEtag } }
    );
    const res = await getEfficiencyRoute(req);

    expect(res.status).toBe(304);
    expect(res.headers.get('ETag')).toBe(expectedEtag);
    expect(res.headers.get('Cache-Control')).toBe(
      'private, max-age=60, stale-while-revalidate=300'
    );
    expect(res.headers.get('X-Efficiency-Cache')).toBe('not_modified');
    expect(touchedTables).not.toContain('efficiency_statement_snapshots');
    expect(touchedTables).not.toContain('work_items');
  });

  it('bypasses snapshot and 304 when force_refresh=true and persists rebuilt snapshot', async () => {
    const upsertSpy = vi.fn().mockResolvedValue({ error: null });
    (supabaseAdmin.rpc as any).mockResolvedValue({ data: '2026-10-30T18:00:00.000Z', error: null });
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
                order: async () => ({ data: [mockProject], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'efficiency_dirty_dates') {
        return {
          select: () => ({
            eq: () => ({
              gte: () => ({
                lte: () => ({
                  limit: async () => ({ data: [], error: null }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'efficiency_statement_snapshots') {
        return {
          upsert: upsertSpy,
          select: () => {
            throw new Error('Must not read snapshot when force_refresh=true');
          },
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                order: async () => ({
                  data: [
                    {
                      id: 'item-1',
                      project_id: mockProject.id,
                      status: 'complete',
                      created_at: '2026-10-15T10:00:00.000Z',
                      updated_at: '2026-10-30T18:00:00.000Z',
                      metadata: { commit_hash: 'abc1234' },
                    },
                  ],
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({
            in: () => ({ order: async () => ({ data: [], error: null }) }),
          }),
        }),
      };
    });

    const req = new NextRequest(
      `http://localhost:3000/api/v1/tenants/efficiency?period=month&start_date=${CLOSED_START}&end_date=${CLOSED_END}&force_refresh=true`,
      { headers: { 'If-None-Match': '*' } }
    );
    const res = await getEfficiencyRoute(req);

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Efficiency-Cache')).toBe('live');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const json = await res.json();
    expect(json.kpis.completedItemsCount).toBe(1);
    expect(json.cache.hit).toBe(false);
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    expect(upsertSpy.mock.calls[0][0].period_key).toBe('2026-10');
    expect(upsertSpy.mock.calls[0][0].is_closed).toBe(true);
  });

  it('aggregates >1,000 items from clean paginated efficiency_daily_rollups without truncation', async () => {
    const upsertSpy = vi.fn().mockResolvedValue({ error: null });
    // 1,200 daily rollup rows across the year (forces 2 PostgREST pages)
    const rollupRows = Array.from({ length: 1200 }, (_, i) => ({
      project_id: mockProject.id,
      bucket_date: `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
      status: 'complete',
      item_type: 'task',
      completed_count: 1,
      verified_count: 1,
      personal_excluded_count: 0,
      unverified_excluded_count: 0,
      story_points_sum: 2,
      hours_reclaimed: 0.25,
      source_max_updated_at: '2026-12-20T00:00:00.000Z',
      is_dirty: false,
    }));

    (supabaseAdmin.rpc as any).mockResolvedValue({ data: '2026-12-20T00:00:00.000Z', error: null });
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
                order: async () => ({ data: [mockProject], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'efficiency_dirty_dates') {
        return {
          select: () => ({
            eq: () => ({
              gte: () => ({
                lte: () => ({
                  limit: async () => ({ data: [], error: null }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'efficiency_statement_snapshots') {
        return {
          upsert: upsertSpy,
          select: () => ({
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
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
              gte: () => ({
                lte: async () => ({ count: 365, error: null }),
              }),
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
                    order: () => ({
                      range: async (from: number, to: number) => ({
                        data: rollupRows.slice(from, to + 1),
                        error: null,
                      }),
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
          select: (cols: string, opts?: any) => {
            if (opts?.head) {
              return {
                eq: () => ({
                  is: async () => ({ count: 1450, error: null }),
                }),
              };
            }
            // Allow scoped activity-month lookup (created_at/updated_at in window), still reject full scans
            if (cols === 'id, project_id, created_at, updated_at') {
              return {
                eq: () => ({
                  is: () => ({
                    or: () => ({
                      order: async () => ({ data: [], error: null }),
                    }),
                  }),
                }),
              };
            }
            throw new Error('Should not scan full work_items rows when rollups are clean');
          },
        };
      }
      return { select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) };
    });

    const result = await getTenantEfficiencyMetricsWithCache(mockTenant.slug, {
      period: 'year',
      startDate: '2026-01-01T00:00:00.000Z',
      endDate: '2026-12-31T23:59:59.999Z',
    });

    expect(result.cacheSource).toBe('rollup');
    expect(result.payload?.kpis.completedItemsCount).toBe(1200);
    expect(result.payload?.kpis.breakdown?.verifiedArtifactCount).toBe(1200);
    expect(result.payload?.kpis.totalItemsCount).toBe(1450);
    // 12 months * 2.0 = 24.0 hierarchy + 1200 * 0.05 = 60.0 triage + 1200 * 0.20 = 240.0 autonomous = 324.0
    expect(result.payload?.kpis.totalHoursReclaimed).toBe(324);
    expect(upsertSpy).toHaveBeenCalledTimes(1);
  });

  it('invalidates config_version hash when hourly_rate or terminal statuses change', () => {
    const baseMap = new Map([
      [mockProject.id, resolveProjectCompletionStatuses(mockProject.settings)],
    ]);
    const v1 = computeEfficiencyConfigVersion({
      hourlyRate: 125,
      velocityFactor: '+18%',
      projects: [mockProject],
      projectCompletionMap: baseMap,
    });
    const v2 = computeEfficiencyConfigVersion({
      hourlyRate: 175,
      velocityFactor: '+18%',
      projects: [mockProject],
      projectCompletionMap: baseMap,
    });
    const altMap = new Map([[mockProject.id, new Set(['shipped'])]]);
    const v3 = computeEfficiencyConfigVersion({
      hourlyRate: 125,
      velocityFactor: '+18%',
      projects: [mockProject],
      projectCompletionMap: altMap,
    });

    expect(v1).not.toBe(v2);
    expect(v1).not.toBe(v3);
  });

  it('also emits ETag, Cache-Control, and 304 on /api/v1/statements', async () => {
    const watermark = '2026-10-30T18:00:00.000Z';
    const completionMap = new Map([
      [mockProject.id, resolveProjectCompletionStatuses(mockProject.settings)],
    ]);
    const configVersion = computeEfficiencyConfigVersion({
      tenantName: mockTenant.name,
      tenantTier: mockTenant.tier,
      projects: [mockProject],
      projectCompletionMap: completionMap,
    });
    const expectedEtag = buildEfficiencyEtag({
      tenantId: mockTenant.id,
      periodType: 'month',
      periodKey: '2026-10',
      startDate: CLOSED_START,
      endDate: CLOSED_END,
      sourceMaxUpdatedAt: watermark,
      configVersion,
    });

    (supabaseAdmin.rpc as any).mockResolvedValue({ data: watermark, error: null });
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
                order: async () => ({ data: [mockProject], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'efficiency_dirty_dates') {
        return {
          select: () => ({
            eq: () => ({
              gte: () => ({
                lte: () => ({
                  limit: async () => ({ data: [], error: null }),
                }),
              }),
            }),
          }),
        };
      }
      return { select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) };
    });

    const req = new NextRequest(
      `http://localhost:3000/api/v1/statements?period=month&start_date=2026-10-01&end_date=2026-10-31`,
      { headers: { 'If-None-Match': expectedEtag } }
    );
    const res = await getStatementsRoute(req);

    expect(res.status).toBe(304);
    expect(res.headers.get('ETag')).toBe(expectedEtag);
    expect(res.headers.get('Cache-Control')).toBe(
      'private, max-age=3600, stale-while-revalidate=86400'
    );
  });

  it('falls back cleanly to live computation when watermark RPC returns an error', async () => {
    (supabaseAdmin.rpc as any).mockResolvedValue({
      data: null,
      error: { message: 'function tracker.get_efficiency_source_watermark does not exist' },
    });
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
                order: async () => ({ data: [mockProject], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                order: async () => ({
                  data: [
                    {
                      id: 'i-live',
                      project_id: mockProject.id,
                      status: 'complete',
                      created_at: '2026-10-12T10:00:00.000Z',
                      updated_at: '2026-10-12T10:00:00.000Z',
                    },
                  ],
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({ in: () => ({ order: async () => ({ data: [], error: null }) }) }),
        }),
      };
    });

    const result = await getTenantEfficiencyMetricsWithCache(mockTenant.slug, {
      period: 'month',
      startDate: CLOSED_START,
      endDate: CLOSED_END,
    });
    expect(result.cacheSource).toBe('live');
    expect(result.payload?.kpis.completedItemsCount).toBe(1);
  });

  it('falls back to live computation when rollup coverage is incomplete or range has intra-day cutoffs', async () => {
    (supabaseAdmin.rpc as any).mockResolvedValue({ data: '2026-12-22T12:00:00.000Z', error: null });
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
              is: () => ({ order: async () => ({ data: [mockProject], error: null }) }),
            }),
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
              gte: () => ({
                lte: async () => ({ count: 7, error: null }), // only 7 of 31 days covered!
              }),
            }),
          }),
        };
      }
      if (table === 'efficiency_daily_rollups') {
        throw new Error('Must not read partial daily rollups when coverage is incomplete');
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                order: async () => ({
                  data: [
                    {
                      id: 'dec-4',
                      project_id: mockProject.id,
                      status: 'complete',
                      created_at: '2026-12-04T10:00:00.000Z',
                      updated_at: '2026-12-04T10:00:00.000Z',
                    },
                    {
                      id: 'dec-22',
                      project_id: mockProject.id,
                      status: 'complete',
                      created_at: '2026-12-22T10:00:00.000Z',
                      updated_at: '2026-12-22T10:00:00.000Z',
                    },
                  ],
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      return {
        select: () => ({ eq: () => ({ in: () => ({ order: async () => ({ data: [], error: null }) }) }) }),
      };
    });

    const partialMonthResult = await getTenantEfficiencyMetricsWithCache(mockTenant.slug, {
      period: 'month',
      startDate: OPEN_START,
      endDate: OPEN_END,
    });
    expect(partialMonthResult.cacheSource).toBe('live');
    expect(partialMonthResult.payload?.kpis.completedItemsCount).toBe(2);

    const intraDayResult = await getTenantEfficiencyMetricsWithCache(mockTenant.slug, {
      period: 'custom',
      startDate: '2026-12-04T08:00:00.000Z',
      endDate: '2026-12-04T12:00:00.000Z',
    });
    expect(intraDayResult.cacheSource).toBe('live');
    expect(intraDayResult.payload?.kpis.completedItemsCount).toBe(1);
  });

  it('rejects snapshot rows whose stored start_date or end_date do not match requested bounds', async () => {
    (supabaseAdmin.rpc as any).mockResolvedValue({ data: '2026-10-25T12:00:00.000Z', error: null });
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
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        start_date: CLOSED_START, // full Oct 1..31 stored
                        end_date: CLOSED_END,
                        source_max_updated_at: '2026-10-25T12:00:00.000Z',
                        payload: { kpis: { completedItemsCount: 999 } },
                        is_closed: true,
                      },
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
          select: () => ({
            eq: () => ({
              is: () => ({
                order: async () => ({
                  data: [
                    {
                      id: 'oct-3',
                      project_id: mockProject.id,
                      status: 'complete',
                      created_at: '2026-10-03T10:00:00.000Z',
                      updated_at: '2026-10-03T10:00:00.000Z',
                    },
                    {
                      id: 'oct-25',
                      project_id: mockProject.id,
                      status: 'complete',
                      created_at: '2026-10-25T12:00:00.000Z',
                      updated_at: '2026-10-25T12:00:00.000Z',
                    },
                  ],
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      return {
        select: () => ({ eq: () => ({ in: () => ({ order: async () => ({ data: [], error: null }) }) }) }),
      };
    });

    const res = await getTenantEfficiencyMetricsWithCache(mockTenant.slug, {
      period: 'month',
      startDate: '2026-10-20T00:00:00.000Z',
      endDate: CLOSED_END,
    });
    expect(res.cacheSource).toBe('live');
    expect(res.payload?.kpis.completedItemsCount).toBe(1);
  });
});
