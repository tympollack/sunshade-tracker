import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { fetchAllRows, dedupeRowsById } from '@/lib/services/postgrest-pagination';
import { GET } from '@/app/api/v1/items/route';

vi.mock('@/lib/auth-guard', () => ({
  authenticate: vi.fn(async () => ({
    context: {
      user: { id: 'usr-1', email: 'test@sunshade.systems' },
      tenant: { id: 'ten-1', slug: 'sunshade', name: 'SunShade Systems' },
      role: 'admin',
    },
  })),
}));

const orderCalls: Array<[string, any]> = [];

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn((table: string) => {
      if (table === 'projects') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          is: vi.fn(() => qb),
          order: vi.fn(() => qb),
          limit: vi.fn(() => qb),
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
          single: vi.fn().mockResolvedValue({
            data: {
              id: 'proj-1',
              slug: 'alpha',
              name: 'Alpha',
              tenant_id: 'ten-1',
              updated_at: '2026-12-23T00:00:00.000Z',
              settings: { statuses: [{ id: 'not_started', label: 'Not Started', order: 1 }] },
            },
            error: null,
          }),
          then: vi.fn((resolve) => resolve({ data: [], error: null })),
        };
        return qb;
      }
      if (table === 'sprints') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          or: vi.fn(() => qb),
          then: vi.fn((resolve) => resolve({ data: [], error: null })),
        };
        return qb;
      }
      if (table === 'work_items') {
        let isTouch = false;
        let isDelta = false;
        const qb: any = {
          select: vi.fn((fields: string) => {
            if (fields === 'updated_at') isTouch = true;
            return qb;
          }),
          eq: vi.fn(() => qb),
          gt: vi.fn(() => {
            isDelta = true;
            return qb;
          }),
          is: vi.fn(() => qb),
          order: vi.fn((col: string, opts?: any) => {
            if (!isTouch) orderCalls.push([col, opts]);
            return qb;
          }),
          limit: vi.fn(() => qb),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { updated_at: '2026-12-23T01:00:00.000Z' },
            error: null,
          }),
          range: vi.fn(async (from: number, to: number) => {
            if (from === 0) {
              const chunk = Array.from({ length: 1000 }, (_, i) => ({
                id: `item-${i}`,
                tenant_id: 'ten-1',
                project_id: 'proj-1',
                title: `Item ${i}`,
                status: 'not_started',
                order_index: 1000,
                updated_at: '2026-12-23T00:30:00.000Z',
                deleted_at: null,
                metadata: {},
              }));
              return { data: chunk, error: null };
            }
            // Simulate overlapping row across chunk boundary ('item-998', 'item-999')
            return {
              data: [
                {
                  id: 'item-998',
                  tenant_id: 'ten-1',
                  project_id: 'proj-1',
                  title: 'Item 998',
                  status: 'not_started',
                  order_index: 1000,
                  updated_at: '2026-12-23T00:30:00.000Z',
                  deleted_at: null,
                  metadata: {},
                },
                {
                  id: 'item-999',
                  tenant_id: 'ten-1',
                  project_id: 'proj-1',
                  title: 'Item 999',
                  status: 'not_started',
                  order_index: 1000,
                  updated_at: '2026-12-23T00:30:00.000Z',
                  deleted_at: null,
                  metadata: {},
                },
                {
                  id: 'item-1000',
                  tenant_id: 'ten-1',
                  project_id: 'proj-1',
                  title: 'Item 1000',
                  status: 'not_started',
                  order_index: 1000,
                  updated_at: '2026-12-23T00:30:00.000Z',
                  deleted_at: null,
                  metadata: {},
                },
              ],
              error: null,
            };
          }),
          then: vi.fn((resolve) =>
            resolve({
              data: isDelta ? [] : [],
              error: null,
            })
          ),
        };
        return qb;
      }
      return {} as any;
    }),
  },
}));

describe('BUG-TRK-ITEMS-PAGINATION-TIEBREAKER', () => {
  beforeEach(() => {
    orderCalls.length = 0;
  });

  it('dedupeRowsById removes duplicate IDs while preserving first-seen order and rows without id', () => {
    const input = [
      { id: 'a', v: 1 },
      { id: 'b', v: 2 },
      { id: 'a', v: 99 },
      { v: 'no-id-1' },
      { v: 'no-id-2' },
    ];
    expect(dedupeRowsById(input)).toEqual([
      { id: 'a', v: 1 },
      { id: 'b', v: 2 },
      { v: 'no-id-1' },
      { v: 'no-id-2' },
    ]);
  });

  it('fetchAllRows deduplicates overlapping rows across 1000-row chunks and advances by raw length', async () => {
    const ranges: Array<[number, number]> = [];
    const qb = {
      range: vi.fn(async (from: number, to: number) => {
        ranges.push([from, to]);
        if (from === 0) {
          return {
            data: Array.from({ length: 1000 }, (_, i) => ({ id: `r-${i}` })),
            error: null,
          };
        }
        return {
          data: [{ id: 'r-999' }, { id: 'r-1000' }],
          error: null,
        };
      }),
    };

    const { data, error } = await fetchAllRows(qb);
    expect(error).toBeNull();
    expect(ranges).toEqual([
      [0, 999],
      [1000, 1999],
    ]);
    expect(data).toHaveLength(1001);
    expect(new Set(data.map((r) => r.id)).size).toBe(1001);
  });

  it('adds deterministic id tiebreaker and deduplicates portfolio GET /api/v1/items', async () => {
    const req = new NextRequest('http://localhost:3000/api/v1/items?all_projects=true');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const json = await res.json();

    expect(orderCalls).toEqual([
      ['order_index', { ascending: true }],
      ['id', { ascending: true }],
    ]);
    expect(json.items).toHaveLength(1001);
    expect(json.count).toBe(1001);
    expect(new Set(json.items.map((i: any) => i.id)).size).toBe(1001);
  });

  it('adds deterministic id tiebreaker on portfolio delta GET /api/v1/items', async () => {
    const req = new NextRequest(
      'http://localhost:3000/api/v1/items?all_projects=true&updated_since=2026-12-23T00:00:00.000Z'
    );
    const res = await GET(req);
    expect(res.status).toBe(200);
    const json = await res.json();

    // Delta sync orders by (updated_at ASC, id ASC) to align with idx_tracker_items_tenant_delta_sync.
    expect(orderCalls).toEqual([
      ['updated_at', { ascending: true }],
      ['id', { ascending: true }],
    ]);
    expect(new Set(json.items.map((i: any) => i.id)).size).toBe(json.items.length);
  });

  it('adds deterministic id tiebreaker and deduplicates single-project GET /api/v1/items', async () => {
    const req = new NextRequest('http://localhost:3000/api/v1/items?project_slug=alpha');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const json = await res.json();

    expect(orderCalls).toEqual([
      ['order_index', { ascending: true }],
      ['id', { ascending: true }],
    ]);
    expect(json.items).toHaveLength(1001);
    expect(new Set(json.items.map((i: any) => i.id)).size).toBe(1001);
  });
});
