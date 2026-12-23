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

  it('batches missing completed sprint summary queries with CAS guards, parent_id/external_ref_id projection, and metadata precedence', async () => {
    let workItemsQueries = 0;
    let projectsQueries = 0;
    let workItemsSelectCols = '';
    const updateCalls: Array<{ eqFilters: Array<[string, any]>; isFilters: Array<[string, any]>; summary: any }> = [];

    const completedSprints = [
      { id: 's1', tenant_id: 'ten-1', project_id: 'p1', name: 'Sprint Q1', status: 'completed', metadata: {}, updated_at: '2026-12-01T00:00:00.000Z' },
      { id: 's2', tenant_id: 'ten-1', project_id: 'p1', name: 'Sprint Q2', status: 'completed', metadata: {}, updated_at: '2026-12-02T00:00:00.000Z' },
      { id: 's3', tenant_id: 'ten-1', project_id: 'p2', name: 'Sprint Q3', status: 'completed', metadata: {}, updated_at: '2026-12-03T00:00:00.000Z' },
    ];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'sprints') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              order: vi.fn().mockResolvedValue({ data: completedSprints, error: null }),
            })),
          })),
          update: vi.fn((payload: any) => {
            const entry = {
              eqFilters: [] as Array<[string, any]>,
              isFilters: [] as Array<[string, any]>,
              summary: payload.metadata.summary,
            };
            updateCalls.push(entry);
            const chain: any = {
              eq: vi.fn((col: string, val: any) => {
                entry.eqFilters.push([col, val]);
                return chain;
              }),
              is: vi.fn((col: string, val: any) => {
                entry.isFilters.push([col, val]);
                return chain;
              }),
              then: (resolve: any) => resolve({ error: null }),
            };
            return chain;
          }),
        };
      }
      if (table === 'work_items') {
        workItemsQueries += 1;
        const qb: any = {
          select: vi.fn((cols: string) => {
            workItemsSelectCols = cols;
            return qb;
          }),
          eq: vi.fn(() => qb),
          is: vi.fn(() => qb),
          in: vi.fn(() => qb),
          order: vi.fn(() => qb),
          then: vi.fn((resolve) =>
            resolve({
              data: [
                // Relational-only item in s1
                { id: 'w1', project_id: 'p1', sprint_id: 's1', status: 'complete', metadata: { story_points: 5 } },
                // Moved out of s1 via metadata (stale sprint_id='s1') -> must NOT count in s1, MUST count in s2
                { id: 'w-moved', project_id: 'p1', sprint_id: 's1', status: 'complete', metadata: { sprint: 'Sprint Q2', story_points: 4 } },
                // Explicitly cleared assignment (stale sprint_id='s1') -> must NOT count in s1
                { id: 'w-cleared', project_id: 'p1', sprint_id: 's1', status: 'complete', metadata: { sprint: null, story_points: 6 } },
                // Parent story referenced by external_ref_id + child task in s3 -> leaf points must be 3 (not 11)
                { id: 'w-parent', project_id: 'p2', parent_id: null, external_ref_id: 'STORY-1', sprint_id: null, status: 'shipped_custom', metadata: { sprint: 'Sprint Q3', story_points: 8 } },
                { id: 'w-child', project_id: 'p2', parent_id: 'STORY-1', external_ref_id: 'TASK-1', sprint_id: null, status: 'shipped_custom', metadata: { sprint: 'Sprint Q3', story_points: 3 } },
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
    expect(workItemsQueries).toBe(1);
    expect(projectsQueries).toBe(1);
    expect(workItemsSelectCols).toContain('parent_id');
    expect(workItemsSelectCols).toContain('external_ref_id');

    // s1 counts only w1 (w-moved and w-cleared excluded via metadata precedence)
    expect(res.data?.find((s) => s.id === 's1')?.metadata.summary).toMatchObject({
      total_tasks: 1,
      completed_tasks: 1,
      committed_points: 5,
      completed_points: 5,
    });
    // s2 receives w-moved
    expect(res.data?.find((s) => s.id === 's2')?.metadata.summary).toMatchObject({
      total_tasks: 1,
      completed_tasks: 1,
      committed_points: 4,
      completed_points: 4,
    });
    // s3 excludes parent story (8 pts) referenced by child's parent_id='STORY-1', counts only child (3 pts)
    expect(res.data?.find((s) => s.id === 's3')?.metadata.summary).toMatchObject({
      total_tasks: 2,
      completed_tasks: 2,
      committed_points: 3,
      completed_points: 3,
    });

    // Every backfill update uses CAS guards on status, updated_at, and missing metadata->summary
    expect(updateCalls).toHaveLength(3);
    for (const call of updateCalls) {
      expect(call.eqFilters).toContainEqual(['status', 'completed']);
      expect(call.eqFilters.some(([col]) => col === 'updated_at')).toBe(true);
      expect(call.isFilters).toContainEqual(['metadata->summary', null]);
    }
  });

  it('does not persist summaries when batch work_items read fails', async () => {
    const updateMock = vi.fn();

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'sprints') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              order: vi.fn().mockResolvedValue({
                data: [{ id: 's1', tenant_id: 'ten-1', project_id: 'p1', name: 'Sprint Q1', status: 'completed', metadata: {}, updated_at: '2026-12-01T00:00:00.000Z' }],
                error: null,
              }),
            })),
          })),
          update: updateMock,
        };
      }
      if (table === 'work_items') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          is: vi.fn(() => qb),
          order: vi.fn(() => qb),
          then: vi.fn((resolve) => resolve({ data: null, error: { message: 'boom' } })),
        };
        return qb;
      }
      if (table === 'projects') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          in: vi.fn(() => qb),
          then: vi.fn((resolve) => resolve({ data: [{ id: 'p1', settings: { statuses: [] } }], error: null })),
        };
        return qb;
      }
      return {};
    });

    const res = await SprintRelationalService.listSprints('ten-1', { allowBackfill: true });
    expect(res.error).toBeNull();
    expect(updateMock).not.toHaveBeenCalled();
    expect(res.data?.[0].metadata?.summary).toBeUndefined();
  });

  it('does not persist summary for a project-scoped sprint when its project settings read fails or is missing', async () => {
    const updateMock = vi.fn();

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'sprints') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              order: vi.fn().mockResolvedValue({
                data: [{ id: 's1', tenant_id: 'ten-1', project_id: 'p1', name: 'Sprint Q1', status: 'completed', metadata: {}, updated_at: '2026-12-01T00:00:00.000Z' }],
                error: null,
              }),
            })),
          })),
          update: updateMock,
        };
      }
      if (table === 'work_items') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          is: vi.fn(() => qb),
          order: vi.fn(() => qb),
          then: vi.fn((resolve) => resolve({ data: [{ id: 'w1', project_id: 'p1', sprint_id: 's1', status: 'shipped_custom', metadata: {} }], error: null })),
        };
        return qb;
      }
      if (table === 'projects') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          in: vi.fn(() => qb),
          then: vi.fn((resolve) => resolve({ data: null, error: { message: 'settings unavailable' } })),
        };
        return qb;
      }
      return {};
    });

    const res = await SprintRelationalService.listSprints('ten-1', { allowBackfill: true });
    expect(res.error).toBeNull();
    expect(updateMock).not.toHaveBeenCalled();
  });
});
