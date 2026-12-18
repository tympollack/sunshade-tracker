import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import { NextRequest } from 'next/server';
import { getTenantEfficiencyMetrics } from '@/lib/services/valueLedgerServer';
import { getEstimationCalibrationTelemetry } from '@/lib/services/estimationCalibrationService';
import { SCHEMA_TEMPLATES } from '@/lib/schema-templates';
import { GET as getEfficiencyRouteHandler } from '@/app/api/v1/tenants/efficiency/route';
import { supabaseAdmin } from '@/lib/db';
import { authenticate } from '@/lib/auth-guard';

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
  },
}));

vi.mock('@/lib/auth-guard', () => ({
  authenticate: vi.fn(),
}));

describe('Value Ledger Server Aggregator & API Route', () => {
  const mockTenant = {
    id: 'tenant-001',
    name: 'Pym Energy',
    slug: 'pym-energy',
    tier: 'Enterprise',
    created_at: '2026-01-01T00:00:00.000Z',
  };

  const mockProject1 = {
    id: 'proj-001',
    slug: 'grid-control',
    name: 'Grid Control',
    settings: {
      statuses: [
        { id: 'todo', label: 'To Do' },
        { id: 'in_dev', label: 'In Dev' },
        { id: 'done', label: 'Done' }, // custom terminal status 'done'
      ],
    },
  };

  const mockProject2 = {
    id: 'proj-002',
    slug: 'empty-project',
    name: 'Empty Project',
    settings: {
      statuses: [{ id: 'not_started', label: 'Not Started' }, { id: 'complete', label: 'Complete' }],
    },
  };

  beforeAll(() => {
    vi.useFakeTimers();
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  const FIXED_TEST_DATE = new Date('2026-10-15T12:00:00.000Z');
  const now = FIXED_TEST_DATE;
  const currentMonthItemDate = new Date(now.getFullYear(), now.getMonth(), 14, 12, 0, 0).toISOString();
  const oldMonthItemDate = new Date(now.getFullYear(), now.getMonth() - 2, 10, 12, 0, 0).toISOString();

  const mockItems = [
    {
      id: 'item-1',
      project_id: 'proj-001',
      status: 'done', // matches custom project completion status
      updated_at: currentMonthItemDate,
      created_at: currentMonthItemDate,
    },
    {
      id: 'item-2',
      project_id: 'proj-001',
      status: 'complete',
      updated_at: oldMonthItemDate, // completed in earlier month
      created_at: oldMonthItemDate,
    },
    {
      id: 'item-3',
      project_id: 'proj-001',
      status: 'in_dev',
      updated_at: currentMonthItemDate,
      created_at: currentMonthItemDate,
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.setSystemTime(FIXED_TEST_DATE);
  });

  it('aggregates metrics with custom project completion statuses and active projects correctly', async () => {
    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({ data: mockTenant, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: [mockProject1, mockProject2], error: null }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: mockItems, error: null }),
            }),
          }),
        };
      }
      return { select: () => ({ eq: () => ({ is: () => Promise.resolve({ data: [], error: null }) }) }) };
    });

    // In monthly mode (default), only item-1 completed in current month should count
    const monthlyResult = await getTenantEfficiencyMetrics('pym-energy', { period: 'monthly' });
    expect(monthlyResult.tenant.slug).toBe('pym-energy');
    expect(monthlyResult.kpis.completedItemsCount).toBe(1); // item-1 ('done' in current month)
    // Only proj-001 has items, proj-002 is empty so activeProjectsCount is 1
    expect(monthlyResult.kpis.activeProjectsCount).toBe(1);
    expect(monthlyResult.kpis.totalItemsCount).toBe(3);

    // In all-time mode, both item-1 ('done') and item-2 ('complete') should count
    const allTimeResult = await getTenantEfficiencyMetrics('pym-energy', { period: 'all-time' });
    expect(allTimeResult.kpis.completedItemsCount).toBe(2);
    expect(allTimeResult.kpis.activeProjectsCount).toBe(1);
  });

  it('propagates database errors instead of producing erroneous zero statements', async () => {
    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({ data: mockTenant, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: null, error: { message: 'Connection pool exhausted' } }),
            }),
          }),
        };
      }
      return { select: () => ({ eq: () => ({ is: () => Promise.resolve({ data: [], error: null }) }) }) };
    });

    await expect(getTenantEfficiencyMetrics('pym-energy')).rejects.toThrow(
      'Failed to load projects for workspace: Connection pool exhausted'
    );
  });

  it('API route enforces strict workspace boundary isolation and blocks cross-tenant access', async () => {
    (authenticate as any).mockResolvedValue({
      context: {
        tenant: { id: 'tenant-001', slug: 'pym-energy' },
        userId: 'user-1',
        role: 'owner', // even if owner of pym-energy, cannot view competitor-corp
      },
      errorResponse: null,
    });

    const req = new NextRequest('http://localhost:3000/api/v1/tenants/efficiency?tenant_slug=competitor-corp');
    const res = await getEfficiencyRouteHandler(req);

    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.error).toContain('Unauthorized');
  });

  it('API route returns CSV attachment when format=csv is requested', async () => {
    (authenticate as any).mockResolvedValue({
      context: {
        tenant: { id: 'tenant-001', slug: 'pym-energy' },
        userId: 'user-1',
        role: 'member',
      },
      errorResponse: null,
    });

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({ data: mockTenant, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: [mockProject1], error: null }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: [mockItems[0]], error: null }),
            }),
          }),
        };
      }
      return { select: () => ({ eq: () => ({ is: () => Promise.resolve({ data: [], error: null }) }) }) };
    });

    const req = new NextRequest('http://localhost:3000/api/v1/tenants/efficiency?format=csv');
    const res = await getEfficiencyRouteHandler(req);

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/csv');
    expect(res.headers.get('Content-Disposition')).toContain('efficiency-statement-pym-energy.csv');
    const text = await res.text();
    expect(text).toContain('Operational Yield & Efficiency Statement');
  });

  it('derives completion time from audit trail transition rather than general updated_at', async () => {
    // Item was created 3 months ago, marked done 2 months ago (in audit log), but updated today (e.g. title edited)
    const threeMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 3, 1).toISOString();
    const twoMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 2, 15).toISOString();
    const today = now.toISOString();

    const editedCompletedItem = {
      id: 'item-audit-test',
      project_id: 'proj-001',
      status: 'done',
      created_at: threeMonthsAgo,
      updated_at: today, // recently updated!
    };

    const mockAuditLog = {
      item_id: 'item-audit-test',
      changed_fields: {
        status: { before: 'in_dev', after: 'done' },
      },
      created_at: twoMonthsAgo, // actual completion timestamp
    };

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({ data: mockTenant, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: [mockProject1], error: null }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: [editedCompletedItem], error: null }),
            }),
          }),
        };
      }
      if (table === 'audit_logs') {
        return {
          select: () => ({
            eq: () => ({
              in: () => ({
                order: () => Promise.resolve({ data: [mockAuditLog], error: null }),
              }),
            }),
          }),
        };
      }
      return { select: () => ({ eq: () => ({ is: () => Promise.resolve({ data: [], error: null }) }) }) };
    });

    // In current month (default), this item should NOT be counted even though updated_at is today!
    const currentMonthResult = await getTenantEfficiencyMetrics('pym-energy', { period: 'monthly' });
    expect(currentMonthResult.kpis.completedItemsCount).toBe(0);

    // If querying the window for two months ago, it SHOULD be counted based on its audit log transition
    const twoMonthsStart = new Date(now.getFullYear(), now.getMonth() - 2, 1).toISOString();
    const twoMonthsEnd = new Date(now.getFullYear(), now.getMonth() - 2 + 1, 0, 23, 59, 59, 999).toISOString();
    const pastMonthResult = await getTenantEfficiencyMetrics('pym-energy', {
      startDate: twoMonthsStart,
      endDate: twoMonthsEnd,
    });
    expect(pastMonthResult.kpis.completedItemsCount).toBe(1);
  });

  it('enforces explicit startDate and endDate bounds even when period=all-time', async () => {
    const itemJan = {
      id: 'item-jan',
      project_id: 'proj-001',
      status: 'done',
      created_at: '2026-01-15T12:00:00.000Z',
      updated_at: '2026-01-15T12:00:00.000Z',
    };
    const itemMarch = {
      id: 'item-mar',
      project_id: 'proj-001',
      status: 'done',
      created_at: '2026-03-15T12:00:00.000Z',
      updated_at: '2026-03-15T12:00:00.000Z',
    };

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({ data: mockTenant, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: [mockProject1], error: null }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: [itemJan, itemMarch], error: null }),
            }),
          }),
        };
      }
      return { select: () => ({ eq: () => ({ in: () => ({ order: () => Promise.resolve({ data: [], error: null }) }) }) }) };
    });

    // Bound all-time to only February to April
    const boundedResult = await getTenantEfficiencyMetrics('pym-energy', {
      period: 'all-time',
      startDate: '2026-02-01T00:00:00.000Z',
      endDate: '2026-03-31T23:59:59.999Z',
    });

    // itemJan is excluded, only itemMarch is included
    expect(boundedResult.kpis.completedItemsCount).toBe(1);
    expect(boundedResult.dateRange.startDate).toBe('2026-02-01T00:00:00.000Z');
    expect(boundedResult.dateRange.endDate).toBe('2026-03-31T23:59:59.999Z');
  });

  it('scales annual efficiency metrics strictly by distinct project-months to avoid over-crediting brief activity', async () => {
    // Proj-001 active in Jan and Feb with >= 3 verified items (2 project-months)
    // Proj-002 active in Mar with >= 3 verified items (1 project-month)
    // Total project-months = 3 (6.0 hrs), NOT 2 projects * 12 mos = 24 project-months (48.0 hrs)
    const itemProj1Jan1 = {
      id: 'item-p1-jan-1',
      project_id: 'proj-001',
      status: 'done',
      created_at: '2026-01-10T10:00:00.000Z',
      updated_at: '2026-01-10T10:00:00.000Z',
      metadata: { commit_sha: 'commit-a1b2c3d4' },
    };
    const itemProj1Jan2 = {
      id: 'item-p1-jan-2',
      project_id: 'proj-001',
      status: 'done',
      created_at: '2026-01-15T10:00:00.000Z',
      updated_at: '2026-01-15T10:00:00.000Z',
      metadata: { commit_sha: 'commit-a2b2c3d4' },
    };
    const itemProj1Feb = {
      id: 'item-p1-feb',
      project_id: 'proj-001',
      status: 'done',
      created_at: '2026-02-14T10:00:00.000Z',
      updated_at: '2026-02-14T10:00:00.000Z',
      metadata: { commit_sha: 'commit-a3b2c3d4' },
    };
    const itemProj2Mar1 = {
      id: 'item-p2-mar-1',
      project_id: 'proj-002',
      status: 'complete',
      created_at: '2026-03-05T10:00:00.000Z',
      updated_at: '2026-03-05T10:00:00.000Z',
      metadata: { pr_url: 'https://github.com/org/repo/pull/1' },
    };
    const itemProj2Mar2 = {
      id: 'item-p2-mar-2',
      project_id: 'proj-002',
      status: 'complete',
      created_at: '2026-03-10T10:00:00.000Z',
      updated_at: '2026-03-10T10:00:00.000Z',
      metadata: { pr_url: 'https://github.com/org/repo/pull/2' },
    };
    const itemProj2Mar3 = {
      id: 'item-p2-mar-3',
      project_id: 'proj-002',
      status: 'complete',
      created_at: '2026-03-15T10:00:00.000Z',
      updated_at: '2026-03-15T10:00:00.000Z',
      metadata: { pr_url: 'https://github.com/org/repo/pull/3' },
    };

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({ data: mockTenant, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: [mockProject1, mockProject2], error: null }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({
                data: [itemProj1Jan1, itemProj1Jan2, itemProj1Feb, itemProj2Mar1, itemProj2Mar2, itemProj2Mar3],
                error: null
              }),
            }),
          }),
        };
      }
      return { select: () => ({ eq: () => ({ in: () => ({ order: () => Promise.resolve({ data: [], error: null }) }) }) }) };
    });

    const annualResult = await getTenantEfficiencyMetrics('pym-energy', {
      period: 'year',
      startDate: '2026-01-01T00:00:00.000Z',
      endDate: '2026-12-31T23:59:59.999Z',
    });

    expect(annualResult.kpis.activeProjectsCount).toBe(2);
    // 3 distinct project-months * 2.0 hrs = 6.0 hrs ($750.00)
    expect(annualResult.itemizedYields[0].hoursReclaimed).toBe(6.0);
    expect(annualResult.itemizedYields[0].realizedValue).toBe(750.0);
    expect(annualResult.itemizedYields[0].metric).toBe('2 active projects (3 proj-mo)');
  });

  it('paginates work_items and audit_logs beyond PostgREST 1,000-row cap and chunks audit queries', async () => {
    const inWindowIso = '2026-10-10T12:00:00.000Z';
    const priorMonthIso = '2026-08-05T12:00:00.000Z';

    // Generate 1,250 completed items created in August, transitioned to done in October via audit_logs
    const largeWorkItems = Array.from({ length: 1250 }, (_, idx) => ({
      id: `item-${idx}`,
      project_id: 'proj-001',
      status: 'done',
      created_at: priorMonthIso,
      updated_at: inWindowIso,
      metadata: { commit_sha: `a1b2c3d${String(idx).padStart(4, '0')}` },
    }));

    const largeAuditLogs = largeWorkItems.map((it) => ({
      item_id: it.id,
      changed_fields: { status: { before: 'in_dev', after: 'done' } },
      created_at: inWindowIso,
    }));

    const auditInChunkSizes: number[] = [];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({ data: mockTenant, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                order: () => ({
                  range: async (from: number, to: number) => ({
                    data: [mockProject1].slice(from, to + 1),
                    error: null,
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
                order: () => ({
                  range: async (from: number, to: number) => ({
                    data: largeWorkItems.slice(from, to + 1),
                    error: null,
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'audit_logs') {
        return {
          select: () => ({
            eq: () => ({
              in: (_col: string, ids: string[]) => {
                auditInChunkSizes.push(ids.length);
                const idSet = new Set(ids);
                const matching = largeAuditLogs.filter((l) => idSet.has(l.item_id));
                return {
                  order: () => ({
                    range: async (from: number, to: number) => ({
                      data: matching.slice(from, to + 1),
                      error: null,
                    }),
                  }),
                };
              },
            }),
          }),
        };
      }
      return { select: () => ({ eq: () => ({ is: () => Promise.resolve({ data: [], error: null }) }) }) };
    });

    const result = await getTenantEfficiencyMetrics('pym-energy', {
      period: 'monthly',
      startDate: '2026-10-01T00:00:00.000Z',
      endDate: '2026-10-31T23:59:59.999Z',
    });

    expect(result.kpis.totalItemsCount).toBe(1250);
    expect(result.kpis.completedItemsCount).toBe(1250);
    expect(result.kpis.breakdown?.verifiedArtifactCount).toBe(1250);
    // 1,250 IDs chunked into 200-ID batches (6x200 + 1x50)
    expect(auditInChunkSizes).toEqual([200, 200, 200, 200, 200, 200, 50]);
  });

  it('respects dynamic completion statuses (lifecycle_category, is_completed, completed_statuses) and excludes non-terminal final columns', async () => {
    const customProject = {
      id: 'proj-custom',
      slug: 'custom-flow',
      name: 'Custom Flow',
      settings: {
        completed_statuses: ['qa_passed'],
        statuses: [
          { id: 'backlog', label: 'Backlog', lifecycle_category: 'unstarted' },
          { id: 'deployed', label: 'Deployed', lifecycle_category: 'terminal' },
          { id: 'verified_prod', label: 'Verified Prod', is_completed: true },
          { id: 'cancelled', label: 'Cancelled', is_completed: false }, // final column, explicitly non-completed
        ],
      },
    };

    const items = [
      {
        id: 'i-deployed',
        project_id: 'proj-custom',
        status: 'deployed',
        created_at: '2026-10-10T10:00:00.000Z',
        updated_at: '2026-10-10T10:00:00.000Z',
      },
      {
        id: 'i-verified',
        project_id: 'proj-custom',
        status: 'verified_prod',
        created_at: '2026-09-01T10:00:00.000Z',
        updated_at: '2026-10-11T10:00:00.000Z',
        metadata: { stage_entered_at: '2026-10-11T10:00:00.000Z' },
      },
      {
        id: 'i-bucket',
        project_id: 'proj-custom',
        status: 'qa_passed',
        created_at: '2026-10-12T10:00:00.000Z',
        updated_at: '2026-10-12T10:00:00.000Z',
      },
      {
        id: 'i-cancelled',
        project_id: 'proj-custom',
        status: 'cancelled',
        created_at: '2026-10-13T10:00:00.000Z',
        updated_at: '2026-10-13T10:00:00.000Z',
      },
    ];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({ data: mockTenant, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: [customProject], error: null }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: items, error: null }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({
            in: () => ({
              order: () => Promise.resolve({ data: [], error: null }),
            }),
          }),
        }),
      };
    });

    const result = await getTenantEfficiencyMetrics('pym-energy', {
      startDate: '2026-10-01T00:00:00.000Z',
      endDate: '2026-10-31T23:59:59.999Z',
    });

    expect(result.kpis.totalItemsCount).toBe(4);
    // i-deployed, i-verified (via stage_entered_at), and i-bucket count; i-cancelled does NOT
    expect(result.kpis.completedItemsCount).toBe(3);
  });

  it('normalizes bare YYYY-MM-DD startDate and endDate to full UTC day boundaries', async () => {
    const endOfLastDayItem = {
      id: 'i-end-of-oct',
      project_id: 'proj-001',
      status: 'done',
      created_at: '2026-10-31T22:45:00.000Z',
      updated_at: '2026-10-31T22:45:00.000Z',
    };

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({ data: mockTenant, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: [mockProject1], error: null }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: [endOfLastDayItem], error: null }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({
            in: () => ({
              order: () => Promise.resolve({ data: [], error: null }),
            }),
          }),
        }),
      };
    });

    const result = await getTenantEfficiencyMetrics('pym-energy', {
      startDate: '2026-10-01',
      endDate: '2026-10-31',
    });

    expect(result.dateRange.startDate).toBe('2026-10-01T00:00:00.000Z');
    expect(result.dateRange.endDate).toBe('2026-10-31T23:59:59.999Z');
    expect(result.kpis.completedItemsCount).toBe(1);
  });

  it('excludes pre-publish "approved" deliverables in the Marketing template while counting "published" across both statement and calibration', async () => {
    const marketingTemplate = SCHEMA_TEMPLATES.find((t) => t.id === 'marketing')!;
    const marketingProject = {
      id: 'proj-mkt',
      slug: 'marketing-ops',
      name: 'Marketing Ops',
      settings: marketingTemplate.settings,
    };

    const items = [
      {
        id: 'mkt-approved',
        project_id: 'proj-mkt',
        parent_id: null,
        external_ref_id: 'MKT-1',
        item_type: 'deliverable',
        title: 'Scheduled blog post',
        status: 'approved',
        created_at: '2026-10-10T10:00:00.000Z',
        updated_at: '2026-10-10T10:00:00.000Z',
        metadata: { story_points: 5 },
      },
      {
        id: 'mkt-published',
        project_id: 'proj-mkt',
        parent_id: null,
        external_ref_id: 'MKT-2',
        item_type: 'deliverable',
        title: 'Published blog post',
        status: 'published',
        created_at: '2026-10-12T10:00:00.000Z',
        updated_at: '2026-10-12T10:00:00.000Z',
        metadata: { story_points: 3 },
      },
    ];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({ data: mockTenant, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: [marketingProject], error: null }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: items, error: null }),
            }),
          }),
        };
      }
      if (table === 'work_item_time_logs') {
        return {
          select: () => ({
            eq: () => ({
              in: () => Promise.resolve({ data: [], error: null }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({
            in: () => ({
              order: () => Promise.resolve({ data: [], error: null }),
            }),
          }),
        }),
      };
    });

    const statement = await getTenantEfficiencyMetrics('pym-energy', {
      startDate: '2026-10-01T00:00:00.000Z',
      endDate: '2026-10-31T23:59:59.999Z',
    });
    const calibration = await getEstimationCalibrationTelemetry('pym-energy', {
      startDate: '2026-10-01T00:00:00.000Z',
      endDate: '2026-10-31T23:59:59.999Z',
    });

    expect(statement.kpis.completedItemsCount).toBe(1);
    expect(calibration.totalItems).toBe(1);
    expect(calibration.projects[0].items.map((i) => i.externalRefId)).toEqual(['MKT-2']);
  });

  it('aligns statement summary and calibration on custom terminal statuses before a non-terminal final column', async () => {
    const customWorkflowProject = {
      id: 'proj-deploy',
      slug: 'deploy-flow',
      name: 'Deploy Flow',
      settings: {
        statuses: [
          { id: 'todo', label: 'To Do', lifecycle_category: 'unstarted' },
          { id: 'deployed', label: 'Deployed', lifecycle_category: 'terminal' },
          { id: 'follow_up', label: 'Follow-up', is_completed: false },
        ],
      },
    };

    const items = [
      {
        id: 'dep-1',
        project_id: 'proj-deploy',
        parent_id: null,
        external_ref_id: 'DEP-1',
        item_type: 'task',
        title: 'Deploy service',
        status: 'deployed',
        created_at: '2026-09-01T10:00:00.000Z',
        updated_at: '2026-10-15T10:00:00.000Z',
        metadata: { story_points: 5 },
      },
      {
        id: 'dep-2',
        project_id: 'proj-deploy',
        parent_id: null,
        external_ref_id: 'DEP-2',
        item_type: 'task',
        title: 'Follow up ticket',
        status: 'follow_up',
        created_at: '2026-10-15T10:00:00.000Z',
        updated_at: '2026-10-15T10:00:00.000Z',
        metadata: { story_points: 2 },
      },
    ];

    const auditLogs = [
      {
        item_id: 'dep-1',
        changed_fields: { status: { before: 'todo', after: 'deployed' } },
        created_at: '2026-10-15T10:00:00.000Z',
      },
      {
        item_id: 'dep-2',
        changed_fields: { status: { before: 'deployed', after: 'follow_up' } },
        created_at: '2026-10-15T12:00:00.000Z',
      },
    ];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({ data: mockTenant, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: [customWorkflowProject], error: null }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: items, error: null }),
            }),
          }),
        };
      }
      if (table === 'audit_logs') {
        return {
          select: () => ({
            eq: () => ({
              in: () => ({
                order: () => Promise.resolve({ data: auditLogs, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'work_item_time_logs') {
        return {
          select: () => ({
            eq: () => ({
              in: () => Promise.resolve({ data: [], error: null }),
            }),
          }),
        };
      }
      return { select: () => ({ eq: () => ({ is: () => Promise.resolve({ data: [], error: null }) }) }) };
    });

    const statement = await getTenantEfficiencyMetrics('pym-energy', {
      startDate: '2026-10-01T00:00:00.000Z',
      endDate: '2026-10-31T23:59:59.999Z',
    });
    const calibration = await getEstimationCalibrationTelemetry('pym-energy', {
      startDate: '2026-10-01T00:00:00.000Z',
      endDate: '2026-10-31T23:59:59.999Z',
    });

    expect(statement.kpis.completedItemsCount).toBe(1);
    expect(calibration.totalItems).toBe(1);
    expect(calibration.totalPoints).toBe(5);
    expect(calibration.projects[0].items.map((i) => i.externalRefId)).toEqual(['DEP-1']);
  });
});
