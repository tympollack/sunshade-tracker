import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { GET as getItems } from '@/app/api/v1/items/route';
import { SprintRelationalService } from '@/lib/services/sprintRelationalService';
import { supabaseAdmin } from '@/lib/db';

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

describe('BUG-TRK-SLOW-SPRINTS-AND-304-ENDPOINT', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('short-circuits portfolio HTTP 304 without querying full project settings, sprints, or work items', async () => {
    const projectSelects: string[] = [];
    const workItemSelects: string[] = [];
    let sprintsQueried = false;

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        const qb: any = {
          select: vi.fn((cols: string) => {
            projectSelects.push(cols);
            return qb;
          }),
          eq: vi.fn(() => qb),
          is: vi.fn(() => qb),
          order: vi.fn(() => qb),
          limit: vi.fn(() => qb),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { updated_at: '2026-12-23T12:00:00.000Z' },
            error: null,
          }),
        };
        return qb;
      }
      if (table === 'work_items') {
        const qb: any = {
          select: vi.fn((cols: string) => {
            workItemSelects.push(cols);
            return qb;
          }),
          eq: vi.fn(() => qb),
          order: vi.fn(() => qb),
          limit: vi.fn(() => qb),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { updated_at: '2026-12-23T12:00:00.000Z' },
            error: null,
          }),
        };
        return qb;
      }
      if (table === 'sprints') {
        sprintsQueried = true;
        return { select: vi.fn() };
      }
      return {};
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items?all_projects=true', {
      headers: { 'if-modified-since': '2026-12-23T12:00:00.000Z' },
    });

    const res = await getItems(req);
    expect(res.status).toBe(304);
    expect(sprintsQueried).toBe(false);
    expect(projectSelects).toEqual(['updated_at']);
    expect(workItemSelects).toEqual(['updated_at']);
  });

  it('short-circuits single-project HTTP 304 without querying sprints or full work items', async () => {
    const workItemSelects: string[] = [];
    let sprintsQueried = false;

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          is: vi.fn(() => qb),
          single: vi.fn().mockResolvedValue({
            data: {
              id: 'p1',
              slug: 'alpha',
              name: 'Alpha',
              updated_at: '2026-12-23T12:00:00.000Z',
              settings: { statuses: [] },
            },
            error: null,
          }),
        };
        return qb;
      }
      if (table === 'work_items') {
        const qb: any = {
          select: vi.fn((cols: string) => {
            workItemSelects.push(cols);
            return qb;
          }),
          eq: vi.fn(() => qb),
          order: vi.fn(() => qb),
          limit: vi.fn(() => qb),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { updated_at: '2026-12-23T12:00:00.000Z' },
            error: null,
          }),
        };
        return qb;
      }
      if (table === 'sprints') {
        sprintsQueried = true;
        return { select: vi.fn() };
      }
      return {};
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items?project_slug=alpha', {
      headers: { 'if-modified-since': '2026-12-23T12:00:00.000Z' },
    });

    const res = await getItems(req);
    expect(res.status).toBe(304);
    expect(sprintsQueried).toBe(false);
    expect(workItemSelects).toEqual(['updated_at']);
  });

  it('batches missing completed sprint summary queries instead of running N+1 sequential queries', async () => {
    let workItemsQueries = 0;
    let projectsQueries = 0;
    const persistedUpdates: Array<{ id: string; summary: any }> = [];

    const completedSprints = [
      { id: 's1', tenant_id: 'ten-1', project_id: 'p1', name: 'Sprint Q1', status: 'completed', metadata: {} },
      { id: 's2', tenant_id: 'ten-1', project_id: 'p1', name: 'Sprint Q2', status: 'completed', metadata: {} },
      { id: 's3', tenant_id: 'ten-1', project_id: 'p2', name: 'Sprint Q3', status: 'completed', metadata: {} },
    ];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'sprints') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              order: vi.fn().mockResolvedValue({ data: completedSprints, error: null }),
            })),
          })),
          update: vi.fn((payload: any) => ({
            eq: vi.fn(() => ({
              eq: vi.fn((_col: string, id: string) => {
                persistedUpdates.push({ id, summary: payload.metadata.summary });
                return Promise.resolve({ error: null });
              }),
            })),
          })),
        };
      }
      if (table === 'work_items') {
        workItemsQueries += 1;
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          is: vi.fn(() => qb),
          in: vi.fn(() => qb),
          order: vi.fn(() => qb),
          then: vi.fn((resolve) =>
            resolve({
              data: [
                { id: 'w1', project_id: 'p1', sprint_id: 's1', status: 'complete', metadata: { story_points: 5 } },
                { id: 'w2', project_id: 'p1', sprint_id: 's2', status: 'complete', metadata: { story_points: 3 } },
                { id: 'w3', project_id: 'p1', sprint_id: 's2', status: 'in_progress', metadata: { story_points: 2 } },
                { id: 'w4', project_id: 'p2', sprint_id: null, status: 'shipped_custom', metadata: { sprint: 'Sprint Q3', story_points: 8 } },
              ],
              error: null,
            })
          ),
        };
        return qb;
      }
      if (table === 'projects') {
        projectsQueries += 1;
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          in: vi.fn(() => qb),
          then: vi.fn((resolve) =>
            resolve({
              data: [
                { id: 'p1', settings: { statuses: [{ id: 'complete', is_completed: true }] } },
                { id: 'p2', settings: { statuses: [{ id: 'shipped_custom', is_completed: true }] } },
              ],
              error: null,
            })
          ),
        };
        return qb;
      }
      return {};
    });

    const res = await SprintRelationalService.listSprints('ten-1', { allowBackfill: true });
    expect(res.error).toBeNull();
    // Single batched query each instead of 3 sequential queries each
    expect(workItemsQueries).toBe(1);
    expect(projectsQueries).toBe(1);
    expect(res.data?.find((s) => s.id === 's1')?.metadata.summary).toMatchObject({
      total_tasks: 1,
      completed_tasks: 1,
      committed_points: 5,
      completed_points: 5,
    });
    expect(res.data?.find((s) => s.id === 's2')?.metadata.summary).toMatchObject({
      total_tasks: 2,
      completed_tasks: 1,
      committed_points: 5,
      completed_points: 3,
    });
    expect(res.data?.find((s) => s.id === 's3')?.metadata.summary).toMatchObject({
      total_tasks: 1,
      completed_tasks: 1,
      committed_points: 8,
      completed_points: 8,
    });
    expect(persistedUpdates).toHaveLength(3);
  });
});
