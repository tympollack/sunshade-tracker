import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/v1/items/route';
import { supabaseAdmin } from '@/lib/db';
import { fetchDeltaRows } from '@/lib/services/postgrest-pagination';

vi.mock('@/lib/auth-guard', () => ({
  authenticate: vi.fn(async () => ({
    context: {
      user: { id: 'usr-1', email: 'test@sunshade.systems' },
      tenant: { id: 'ten-1', slug: 'sunshade', name: 'SunShade Systems' },
      role: 'admin',
    },
  })),
}));

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
  },
}));

describe('TASK-TRK-DELTA-API-TOMBSTONES-EVICTION', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects malformed updated_since timestamp with 400', async () => {
    const req = new NextRequest('http://localhost:3000/api/v1/items?all_projects=true&updated_since=not-a-date');
    const res = await GET(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('updated_since');
  });

  it('returns tenant-wide tombstones, status/type evictions, preserves microsecond cursor, and orders by (updated_at, id)', async () => {
    const eqCalls: Array<[string, any]> = [];
    const orderCalls: Array<[string, any]> = [];
    const microCursor = '2026-12-23T19:00:00.654321+00:00';

    const oldColdDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();

    const deltaRows = [
      {
        id: 'w-keep',
        tenant_id: 'ten-1',
        project_id: 'proj-a',
        title: 'Still In Progress',
        item_type: 'task',
        status: 'in_progress',
        order_index: 100,
        metadata: {},
        created_at: '2026-12-20T00:00:00.000Z',
        updated_at: '2026-12-23T19:00:00.100000+00:00',
        deleted_at: null,
      },
      {
        id: 'w-status-evict',
        tenant_id: 'ten-1',
        project_id: 'proj-b',
        title: 'Moved To Complete',
        item_type: 'task',
        status: 'complete',
        order_index: 200,
        metadata: {},
        created_at: '2026-12-20T00:00:00.000Z',
        updated_at: '2026-12-23T19:00:00.200000+00:00',
        deleted_at: null,
      },
      {
        id: 'w-type-evict',
        tenant_id: 'ten-1',
        project_id: 'proj-b',
        title: 'Converted To Story',
        item_type: 'story',
        status: 'in_progress',
        order_index: 300,
        metadata: {},
        created_at: '2026-12-20T00:00:00.000Z',
        updated_at: '2026-12-23T19:00:00.300000+00:00',
        deleted_at: null,
      },
      {
        id: 'w-tombstone',
        tenant_id: 'ten-1',
        project_id: 'proj-a',
        title: 'Soft Deleted',
        item_type: 'task',
        status: 'in_progress',
        order_index: 400,
        metadata: {},
        created_at: '2026-12-20T00:00:00.000Z',
        updated_at: microCursor,
        deleted_at: '2026-12-23T19:00:00.654321+00:00',
      },
      {
        id: 'w-cold-evict',
        tenant_id: 'ten-1',
        project_id: 'proj-a',
        title: 'Old Complete',
        item_type: 'task',
        status: 'complete',
        order_index: 500,
        metadata: {},
        created_at: oldColdDate,
        updated_at: oldColdDate,
        deleted_at: null,
      },
    ];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        const qb: any = {
          select: vi.fn((cols: string) => {
            qb._cols = cols;
            return qb;
          }),
          eq: vi.fn(() => qb),
          is: vi.fn(() => qb),
          order: vi.fn(() => qb),
          limit: vi.fn(() => qb),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { updated_at: '2026-12-23T18:00:00.000Z' },
            error: null,
          }),
          then: (resolve: any) =>
            resolve({
              data: [
                {
                  id: 'proj-a',
                  settings: { statuses: [{ id: 'complete', is_completed: true }] },
                },
                {
                  id: 'proj-b',
                  settings: { statuses: [{ id: 'complete', is_completed: true }] },
                },
              ],
              error: null,
            }),
        };
        return qb;
      }
      if (table === 'work_items') {
        let isTouch = false;
        const qb: any = {
          select: vi.fn((cols: string) => {
            isTouch = cols === 'updated_at';
            return qb;
          }),
          eq: vi.fn((col: string, val: any) => {
            if (!isTouch) eqCalls.push([col, val]);
            return qb;
          }),
          gt: vi.fn(() => qb),
          order: vi.fn((col: string, opts: any) => {
            if (!isTouch) orderCalls.push([col, opts]);
            return qb;
          }),
          limit: vi.fn(() => qb),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { updated_at: microCursor },
            error: null,
          }),
          then: (resolve: any) => resolve({ data: deltaRows, error: null }),
        };
        return qb;
      }
      if (table === 'sprints') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          or: vi.fn(() => qb),
          then: (resolve: any) => resolve({ data: [], error: null }),
        };
        return qb;
      }
      return {};
    });

    const req = new NextRequest(
      'http://localhost:3000/api/v1/items?all_projects=true&status=in_progress&item_type=task&updated_since=2026-12-23T18:00:00.000Z'
    );
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    // Never filter deltaQuery in SQL by status/item_type
    expect(eqCalls.find(([c]) => c === 'status')).toBeUndefined();
    expect(eqCalls.find(([c]) => c === 'item_type')).toBeUndefined();

    // Deterministic index-aligned delta ordering
    expect(orderCalls).toEqual([
      ['updated_at', { ascending: true }],
      ['id', { ascending: true }],
    ]);

    expect(body.is_delta).toBe(true);
    expect(body.items.map((i: any) => i.id)).toEqual(['w-keep']);
    expect(body.tombstone_ids).toEqual(['w-tombstone']);
    expect(body.evicted_ids.sort()).toEqual(['w-cold-evict', 'w-status-evict', 'w-type-evict']);
    expect(body.deleted_ids.sort()).toEqual([
      'w-cold-evict',
      'w-status-evict',
      'w-tombstone',
      'w-type-evict',
    ]);
    // Microsecond precision preserved!
    expect(body.latest_at).toBe(microCursor);
    expect(body.cursor).toBe(microCursor);
  });

  it('evicts items moved out of a project via audit_logs even when projects.updated_at did not advance', async () => {
    const deltaRows = [
      {
        id: 'w-returned',
        tenant_id: 'ten-1',
        project_id: 'proj-a',
        title: 'Moved Out And Back',
        item_type: 'task',
        status: 'in_progress',
        order_index: 100,
        metadata: {},
        created_at: '2026-12-20T00:00:00.000Z',
        updated_at: '2026-12-23T19:00:00.500Z',
        deleted_at: null,
      },
    ];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          is: vi.fn(() => qb),
          single: vi.fn().mockResolvedValue({
            data: {
              id: 'proj-a',
              slug: 'alpha',
              name: 'Alpha',
              updated_at: '2026-12-20T00:00:00.000Z', // Older than updated_since!
              settings: { statuses: [{ id: 'complete', is_completed: true }] },
            },
            error: null,
          }),
        };
        return qb;
      }
      if (table === 'work_items') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          gt: vi.fn(() => qb),
          order: vi.fn(() => qb),
          limit: vi.fn(() => qb),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { updated_at: '2026-12-23T19:00:00.500Z' },
            error: null,
          }),
          then: (resolve: any) => resolve({ data: deltaRows, error: null }),
        };
        return qb;
      }
      if (table === 'sprints') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          or: vi.fn(() => qb),
          then: (resolve: any) => resolve({ data: [], error: null }),
        };
        return qb;
      }
      if (table === 'audit_logs') {
        const qb: any = {
          select: vi.fn((cols: string) => {
            expect(cols).toContain('changed_fields');
            return qb;
          }),
          eq: vi.fn(() => qb),
          gt: vi.fn(() => qb),
          then: (resolve: any) =>
            resolve({
              data: [
                { item_id: 'w-moved-away', changed_fields: { project_id: { before: 'proj-a', after: 'proj-b' } } },
                { item_id: 'w-moved-away', changed_fields: { project_id: { before: 'proj-a', after: 'proj-b' } } }, // duplicate
                { item_id: 'w-returned', changed_fields: { project_id: { before: 'proj-a', after: 'proj-b' } } },
              ],
              error: null,
            }),
        };
        return qb;
      }
      return {};
    });

    const req = new NextRequest(
      'http://localhost:3000/api/v1/items?project_slug=alpha&updated_since=2026-12-23T18:00:00.000Z'
    );
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.items.map((i: any) => i.id)).toEqual(['w-returned']);
    expect(body.tombstone_ids).toEqual([]);
    expect(body.evicted_ids).toEqual(['w-moved-away']);
    expect(body.deleted_ids).toEqual(['w-moved-away']);
  });

  it('returns 500 when audit_logs query fails during project-scoped delta sync', async () => {
    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          is: vi.fn(() => qb),
          single: vi.fn().mockResolvedValue({
            data: {
              id: 'proj-a',
              slug: 'alpha',
              name: 'Alpha',
              updated_at: '2026-12-20T00:00:00.000Z',
              settings: { statuses: [{ id: 'complete', is_completed: true }] },
            },
            error: null,
          }),
        };
        return qb;
      }
      if (table === 'work_items') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          gt: vi.fn(() => qb),
          order: vi.fn(() => qb),
          limit: vi.fn(() => qb),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { updated_at: '2026-12-23T19:00:00.500Z' },
            error: null,
          }),
          then: (resolve: any) => resolve({ data: [], error: null }),
        };
        return qb;
      }
      if (table === 'sprints') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          or: vi.fn(() => qb),
          then: (resolve: any) => resolve({ data: [], error: null }),
        };
        return qb;
      }
      if (table === 'audit_logs') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          gt: vi.fn(() => qb),
          then: (resolve: any) =>
            resolve({ data: null, error: { message: 'audit_logs unavailable' } }),
        };
        return qb;
      }
      return {};
    });

    const req = new NextRequest(
      'http://localhost:3000/api/v1/items?project_slug=alpha&updated_since=2026-12-23T18:00:00.000Z'
    );
    const res = await GET(req);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toContain('audit_logs unavailable');
  });

  it('fetchDeltaRows uses strict (updated_at, id) keyset continuation with fixed upper watermark', async () => {
    const t0 = '2026-12-23T18:00:00.000Z';
    const watermark = '2026-12-23T18:05:00.000Z';
    const liveDataset = [
      { id: '00000000-0000-0000-0000-000000000001', updated_at: '2026-12-23T18:01:00.000Z' },
      { id: '00000000-0000-0000-0000-000000000002', updated_at: '2026-12-23T18:01:00.000Z' },
      { id: '00000000-0000-0000-0000-000000000003', updated_at: '2026-12-23T18:02:00.000Z' },
      // Concurrent write newer than watermark: must NOT be returned or advance cursor past watermark
      { id: '00000000-0000-0000-0000-000000000099', updated_at: '2026-12-23T18:09:00.000Z' },
    ];

    const orClauses: string[] = [];
    let callCount = 0;

    const makeBaseQuery = () => {
      let gtVal: string | null = null;
      let lteVal: string | null = null;
      let keysetCursor: { ts: string; id: string } | null = null;

      const qb: any = {
        gt: vi.fn((col: string, val: string) => {
          if (col === 'updated_at') gtVal = val;
          return qb;
        }),
        lte: vi.fn((col: string, val: string) => {
          if (col === 'updated_at') lteVal = val;
          return qb;
        }),
        or: vi.fn((expr: string) => {
          orClauses.push(expr);
          const m = expr.match(/updated_at\.gt\."([^"]+)",and\(updated_at\.eq\."[^"]+",id\.gt\."([^"]+)"\)/);
          if (m) keysetCursor = { ts: m[1], id: m[2] };
          return qb;
        }),
        order: vi.fn(() => qb),
        limit: vi.fn(async (n: number) => {
          callCount += 1;
          const filtered = liveDataset
            .filter((row) => {
              if (lteVal && row.updated_at > lteVal) return false;
              if (keysetCursor) {
                return (
                  row.updated_at > keysetCursor.ts ||
                  (row.updated_at === keysetCursor.ts && row.id > keysetCursor.id)
                );
              }
              return !gtVal || row.updated_at > gtVal;
            })
            .sort((a, b) =>
              a.updated_at === b.updated_at ? a.id.localeCompare(b.id) : a.updated_at.localeCompare(b.updated_at)
            )
            .slice(0, n);

          // Simulate mid-scan edit moving item #1 past the watermark after page 1 is read
          if (callCount === 1) {
            liveDataset[0].updated_at = '2026-12-23T18:10:00.000Z';
          }

          return { data: filtered, error: null };
        }),
      };
      return qb;
    };

    const res = await fetchDeltaRows(makeBaseQuery, {
      updatedSince: t0,
      upperWatermark: watermark,
      chunkSize: 2,
    });

    expect(res.error).toBeNull();
    expect(res.data.map((r) => r.id)).toEqual([
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000002',
      '00000000-0000-0000-0000-000000000003',
    ]);
    expect(orClauses).toHaveLength(1);
    expect(res.completedCursor).toBe(watermark);
  });
});
