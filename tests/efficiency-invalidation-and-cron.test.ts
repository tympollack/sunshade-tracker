import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  coalesceDateRanges,
  collectAffectedEfficiencyDates,
  invalidateEfficiencyDates,
  refreshRecentAndDirtyRollups,
  resolveAuditCompletionDates,
  shouldInvalidateEfficiencyCache,
} from '@/lib/services/efficiencyCacheInvalidation';
import { POST as refreshRollupsPost } from '@/app/api/internal/efficiency/refresh-rollups/route';
import { supabaseAdmin } from '@/lib/db';

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
    rpc: vi.fn(),
  },
}));

describe('Efficiency Cache Invalidation & Rollup Refresh Cron', () => {
  const originalCronSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = 'test-super-secret-cron-token';
  });

  afterEach(() => {
    process.env.CRON_SECRET = originalCronSecret;
  });

  it('invalidates only on meaningful efficiency changes and skips drag-and-drop reorders', () => {
    const projectSettings = {
      statuses: [
        { id: 'todo', label: 'To Do', lifecycle_category: 'unstarted' },
        { id: 'done', label: 'Done', lifecycle_category: 'terminal' },
      ],
    };

    // Pure drag-and-drop reorder on active item -> false
    expect(
      shouldInvalidateEfficiencyCache({
        priorItem: { id: '1', project_id: 'p1', status: 'todo', order_index: 100, metadata: {} },
        nextItem: { id: '1', project_id: 'p1', status: 'todo', order_index: 200, metadata: {} },
        priorSettings: projectSettings,
        nextSettings: projectSettings,
      })
    ).toBe(false);

    // Title/description edit on completed item -> false
    expect(
      shouldInvalidateEfficiencyCache({
        priorItem: { id: '1', project_id: 'p1', status: 'done', title: 'Old', metadata: { story_points: 3 } },
        nextItem: { id: '1', project_id: 'p1', status: 'done', title: 'New', metadata: { story_points: 3 } },
        priorSettings: projectSettings,
        nextSettings: projectSettings,
      })
    ).toBe(false);

    // Completion transition -> true
    expect(
      shouldInvalidateEfficiencyCache({
        priorItem: { id: '1', project_id: 'p1', status: 'todo', metadata: {} },
        nextItem: { id: '1', project_id: 'p1', status: 'done', metadata: {} },
        priorSettings: projectSettings,
        nextSettings: projectSettings,
      })
    ).toBe(true);

    // Reopen transition -> true
    expect(
      shouldInvalidateEfficiencyCache({
        priorItem: { id: '1', project_id: 'p1', status: 'done', metadata: {} },
        nextItem: { id: '1', project_id: 'p1', status: 'todo', metadata: {} },
        priorSettings: projectSettings,
        nextSettings: projectSettings,
      })
    ).toBe(true);

    // story_points edit on completed item -> true
    expect(
      shouldInvalidateEfficiencyCache({
        priorItem: { id: '1', project_id: 'p1', status: 'done', metadata: { story_points: 3 } },
        nextItem: { id: '1', project_id: 'p1', status: 'done', metadata: { story_points: 5 } },
        priorSettings: projectSettings,
        nextSettings: projectSettings,
      })
    ).toBe(true);

    // completed_at edit -> true
    expect(
      shouldInvalidateEfficiencyCache({
        priorItem: { id: '1', project_id: 'p1', status: 'done', metadata: { completed_at: '2026-10-10T00:00:00Z' } },
        nextItem: { id: '1', project_id: 'p1', status: 'done', metadata: { completed_at: '2026-11-10T00:00:00Z' } },
        priorSettings: projectSettings,
        nextSettings: projectSettings,
      })
    ).toBe(true);

    // Artifact proof added on completed item -> true
    expect(
      shouldInvalidateEfficiencyCache({
        priorItem: { id: '1', project_id: 'p1', status: 'done', metadata: {} },
        nextItem: { id: '1', project_id: 'p1', status: 'done', metadata: { commit_hash: 'deadbeef' } },
        priorSettings: projectSettings,
        nextSettings: projectSettings,
      })
    ).toBe(true);

    // Soft-delete of completed item -> true; soft-delete of todo item -> false
    expect(
      shouldInvalidateEfficiencyCache({
        priorItem: { id: '1', project_id: 'p1', status: 'done', metadata: {} },
        priorSettings: projectSettings,
        isDelete: true,
      })
    ).toBe(true);
    expect(
      shouldInvalidateEfficiencyCache({
        priorItem: { id: '2', project_id: 'p1', status: 'todo', metadata: {} },
        priorSettings: projectSettings,
        isDelete: true,
      })
    ).toBe(false);
  });

  it('collects both old and new dates when an item completed_at moves across months', () => {
    const dates = collectAffectedEfficiencyDates({
      priorItem: {
        created_at: '2026-09-01T12:00:00.000Z',
        metadata: { completed_at: '2026-10-15T12:00:00.000Z' },
      },
      nextItem: {
        created_at: '2026-09-01T12:00:00.000Z',
        metadata: { completed_at: '2026-11-02T12:00:00.000Z' },
      },
      now: new Date('2026-12-23T12:00:00.000Z'),
    });

    expect(dates).toEqual(['2026-09-01', '2026-10-15', '2026-11-02']);
  });

  it('coalesces contiguous dates into minimal ranges', () => {
    expect(
      coalesceDateRanges(['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-02', '2026-11-15'])
    ).toEqual([
      { start: '2026-10-01', end: '2026-10-03' },
      { start: '2026-11-15', end: '2026-11-15' },
    ]);
  });

  it('calls invalidate_efficiency_cache RPC and fails soft when RPC errors', async () => {
    (supabaseAdmin.rpc as any).mockResolvedValueOnce({
      data: { dirty_dates: 2, snapshots_deleted: 3 },
      error: null,
    });
    const okRes = await invalidateEfficiencyDates({
      supabaseClient: supabaseAdmin,
      tenantId: 't-1',
      dates: ['2026-10-15', '2026-10-16', '2026-10-15'],
    });
    expect(okRes).toEqual({ ok: true, dirtyDates: 2, snapshotsDeleted: 3 });
    expect(supabaseAdmin.rpc).toHaveBeenCalledWith('invalidate_efficiency_cache', {
      p_tenant_id: 't-1',
      p_dates: ['2026-10-15', '2026-10-16'],
    });

    (supabaseAdmin.rpc as any).mockResolvedValueOnce({
      data: null,
      error: { message: 'function does not exist' },
    });
    const errRes = await invalidateEfficiencyDates({
      supabaseClient: supabaseAdmin,
      tenantId: 't-1',
      dates: ['2026-10-15'],
    });
    expect(errRes.ok).toBe(false);
  });

  it('refreshes last 7 days plus coalesced older dirty dates via POST /api/internal/efficiency/refresh-rollups', async () => {
    // Reject missing or wrong secret
    const unauthReq = new NextRequest('http://localhost:3000/api/internal/efficiency/refresh-rollups', {
      method: 'POST',
    });
    expect((await refreshRollupsPost(unauthReq)).status).toBe(401);

    const wrongReq = new NextRequest('http://localhost:3000/api/internal/efficiency/refresh-rollups', {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-secret' },
    });
    expect((await refreshRollupsPost(wrongReq)).status).toBe(401);

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            is: async () => ({ data: [{ id: 'tenant-a' }], error: null }),
          }),
        };
      }
      if (table === 'efficiency_dirty_dates') {
        return {
          select: () => ({
            eq: async () => ({
              data: [
                { bucket_date: '2026-10-05' },
                { bucket_date: '2026-10-06' },
                { bucket_date: '2026-11-20' },
              ],
              error: null,
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    (supabaseAdmin.rpc as any).mockResolvedValue({ data: 12, error: null });

    const summary = await refreshRecentAndDirtyRollups({
      supabaseClient: supabaseAdmin,
      lookbackDays: 7,
      now: new Date('2026-12-23T15:00:00.000Z'),
    });

    expect(summary.tenantsProcessed).toBe(1);
    expect(summary.rangesRefreshed).toBe(3);
    expect(summary.rowsWritten).toBe(36);
    expect((supabaseAdmin.rpc as any).mock.calls).toEqual([
      ['refresh_efficiency_daily_rollups', { p_tenant_id: 'tenant-a', p_start: '2026-12-17', p_end: '2026-12-23' }],
      ['refresh_efficiency_daily_rollups', { p_tenant_id: 'tenant-a', p_start: '2026-10-05', p_end: '2026-10-06' }],
      ['refresh_efficiency_daily_rollups', { p_tenant_id: 'tenant-a', p_start: '2026-11-20', p_end: '2026-11-20' }],
    ]);

    const okReq = new NextRequest('http://localhost:3000/api/internal/efficiency/refresh-rollups', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-super-secret-cron-token' },
    });
    const res = await refreshRollupsPost(okReq);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.tenants_processed).toBe(1);
  });

  it('resolves historical audit-trail completion dates for custom terminal statuses on reopen or delete', async () => {
    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'audit_logs') {
        return {
          select: () => ({
            eq: () => ({
              in: () => ({
                order: async () => ({
                  data: [
                    {
                      item_id: 'item-hist',
                      changed_fields: { status: { before: 'in_dev', after: 'deployed_live' } },
                      created_at: '2026-10-14T16:30:00.000Z',
                    },
                    {
                      item_id: 'item-hist',
                      changed_fields: { status: { before: 'deployed_live', after: 'in_dev' } },
                      created_at: '2026-12-20T09:00:00.000Z',
                    },
                  ],
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const auditDates = await resolveAuditCompletionDates({
      supabaseClient: supabaseAdmin,
      tenantId: 't-1',
      items: [
        {
          itemId: 'item-hist',
          settings: {
            statuses: [
              { id: 'in_dev', label: 'In Dev', lifecycle_category: 'active' },
              { id: 'deployed_live', label: 'Deployed', lifecycle_category: 'terminal' },
            ],
          },
        },
      ],
    });
    expect(auditDates).toEqual(['2026-10-14']);
  });
});
