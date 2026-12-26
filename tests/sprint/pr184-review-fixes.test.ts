import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { PATCH as itemsPatchHandler } from '@/app/api/v1/items/route';
import { GET as getCfdHandler } from '@/app/api/v1/projects/[projectId]/analytics/cfd/route';
import { atomicSprintSwapAction } from '@/app/actions/trackerActions';
import { resolveProjectSprint } from '@/lib/services/sprintResolutionServer';
import { generateSequentialRefsForBatch } from '@/lib/ref-generator';
import { isItemImmutableDueToCompletedSprint } from '@/lib/sprint-utils';
import { expandMutableSprintMoveItems, validateSprintMoveIntake } from '@/lib/sprint-move-plan';
import { ProjectSettings, SprintDefinition, WorkItem } from '@/types/tracker';
import { supabaseAdmin } from '@/lib/db';
import * as authGuard from '@/lib/auth-guard';

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
  },
}));

vi.mock('@/lib/supabase-server', () => ({
  createServerClient: vi.fn().mockResolvedValue({
    auth: {
      getUser: vi.fn().mockResolvedValue({
        data: { user: { id: 'user-1', email: 'tester@example.com' } },
        error: null,
      }),
    },
  }),
}));

vi.mock('@/lib/audit-log', () => ({
  recordAuditLog: vi.fn().mockResolvedValue(undefined),
  recordBulkAuditLogs: vi.fn().mockResolvedValue(undefined),
  computeChangedFields: vi.fn().mockReturnValue({ metadata: { before: {}, after: {} } }),
}));

vi.mock('@/lib/notifications', () => ({
  dispatchItemNotifications: vi.fn().mockResolvedValue(undefined),
  resolveRecipient: vi.fn().mockResolvedValue(null),
  getTenantMemberRecipients: vi.fn().mockResolvedValue({ resolve: vi.fn() }),
}));

describe('PR #184 Review Fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('PR-184 Comment 1: generateSequentialRefsForBatch trims padded reserved refs before checking collisions', async () => {
    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'work_items') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockResolvedValue({ data: [], error: null }),
          }),
        };
      }
      return {};
    });

    const refs = await generateSequentialRefsForBatch('proj-1', 'TRK', 2, new Set([' TRK-01 ']));
    expect(refs).toEqual(['TRK-02', 'TRK-03']);
  });

  it('PR-184 Comment 2: PATCH /api/v1/items skips locked descendants in completed sprints and returns only changed cascaded_items', async () => {
    vi.spyOn(authGuard, 'authenticate').mockResolvedValue({
      errorResponse: null as any,
      context: {
        tenant: { id: 'tenant-1', slug: 'sunshade' } as any,
        userId: 'user-1',
        userName: 'Tester',
        role: 'admin',
      },
    });

    const parentStory = {
      id: 'story-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: null,
      title: 'Open Parent Story',
      item_type: 'story',
      status: 'in_progress',
      sprint_id: '11111111-1111-4111-8111-111111111111',
      metadata: {
        sprint: 'Sprint 2026-Q3',
        sprint_id: '11111111-1111-4111-8111-111111111111',
      },
    };
    const mutableChild = {
      id: 'task-open',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: 'story-1',
      title: 'Open Child Task',
      item_type: 'task',
      status: 'not_started',
      sprint_id: '11111111-1111-4111-8111-111111111111',
      metadata: {
        sprint: 'Sprint 2026-Q3',
        sprint_id: '11111111-1111-4111-8111-111111111111',
      },
    };
    const lockedChild = {
      id: 'task-locked',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: 'story-1',
      title: 'Completed Child Task',
      item_type: 'task',
      status: 'complete',
      sprint_id: '11111111-1111-4111-8111-111111111111',
      metadata: {
        sprint: 'Sprint 2026-Q3',
        sprint_id: '11111111-1111-4111-8111-111111111111',
      },
    };

    const projectSettings = {
      hierarchy: [
        { type: 'story', label: 'Story', level: 1, allowed_parents: [] },
        { type: 'task', label: 'Task', level: 2, allowed_parents: ['story'] },
      ],
      statuses: [
        { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
        { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
      ],
      sprint_settings: {
        sprints: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Sprint 2026-Q3',
            status: 'completed',
          },
        ],
      },
    };

    const updatedIds: string[] = [];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({
                data: { id: 'proj-1', settings: projectSettings },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn((col: string, val: string) => {
              if (col === 'id' && val === parentStory.id) {
                return {
                  eq: vi.fn().mockReturnValue({
                    single: vi.fn().mockResolvedValue({ data: parentStory, error: null }),
                  }),
                };
              }
              if (col === 'tenant_id') {
                return Promise.resolve({
                  data: [parentStory, mutableChild, lockedChild],
                  error: null,
                });
              }
              return { single: vi.fn().mockResolvedValue({ data: null, error: null }) };
            }),
          }),
          update: vi.fn((patch: any) => ({
            eq: vi.fn((_col: string, idVal: string) => {
              updatedIds.push(idVal);
              return {
                eq: vi.fn().mockReturnValue({
                  select: vi.fn().mockImplementation(() => {
                    const base = idVal === parentStory.id ? parentStory : mutableChild;
                    const updatedRow = { ...base, ...patch };
                    return {
                      single: vi.fn().mockResolvedValue({ data: updatedRow, error: null }),
                      then: (resolve: any) =>
                        Promise.resolve({ data: [updatedRow], error: null }).then(resolve),
                    };
                  }),
                }),
              };
            }),
          })),
        };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'PATCH',
      body: JSON.stringify({
        id: parentStory.id,
        sprint_id: null,
        metadata: {},
      }),
    });

    const res = await itemsPatchHandler(req);
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);

    expect(updatedIds).toEqual([parentStory.id, mutableChild.id]);
    expect(updatedIds).not.toContain(lockedChild.id);

    expect(body.item.id).toBe(parentStory.id);
    expect(body.item.metadata.sprint).toBeUndefined();
    expect(body.cascaded_items).toHaveLength(1);
    expect(body.cascaded_items[0].id).toBe(mutableChild.id);
    expect(body.cascaded_items[0].metadata.sprint).toBeUndefined();
  });

  it('PR-184 Comment 5: resolveProjectSprint and CFD isolate same-name project sprints from workspace sprints', async () => {
    const projectQ4Id = '11111111-1111-4111-8111-111111111111';
    const workspaceQ4Id = '22222222-2222-4222-8222-222222222222';
    const projectId = 'proj-1';
    const legacyId = 'sprint-q4';

    const mockProjects = [
      {
        id: projectId,
        name: 'Tracker',
        slug: 'tracker',
        tenant_id: 't1',
        settings: {
          sprint_settings: {
            sprints: [
              {
                id: legacyId,
                name: 'Q4',
                status: 'active',
                start_date: '2026-10-01',
                end_date: '2026-10-15',
              },
            ],
          },
        },
      },
    ];

    const mockSprints = [
      {
        id: workspaceQ4Id,
        project_id: null,
        tenant_id: 't1',
        name: 'Q4',
        started_at: '2026-10-01T00:00:00.000Z',
        ends_at: '2026-10-15T23:59:59.000Z',
      },
      {
        id: projectQ4Id,
        project_id: projectId,
        tenant_id: 't1',
        name: 'Q4',
        started_at: '2026-10-01T00:00:00.000Z',
        ends_at: '2026-10-15T23:59:59.000Z',
      },
    ];

    const mockService: any = {
      from: vi.fn((table: string) => {
        if (table === 'sprints') {
          const b: any = {
            eq: vi.fn().mockImplementation(() => b),
            or: vi.fn().mockImplementation(() => b),
            then: (resolve: any) =>
              Promise.resolve({ data: mockSprints, error: null }).then(resolve),
          };
          return { select: vi.fn().mockReturnValue(b) };
        }
        return {};
      }),
    };

    const resolution = await resolveProjectSprint({
      service: mockService,
      tenantId: 't1',
      sprintIdOrName: legacyId,
      projectId,
      projects: mockProjects,
    });

    expect(resolution.resolvedSprintId).toBe(projectQ4Id);
    expect(resolution.identifiers.has(projectQ4Id)).toBe(true);
    expect(resolution.identifiers.has(legacyId)).toBe(true);
    expect(resolution.identifiers.has('Q4')).toBe(true);
    expect(resolution.identifiers.has(workspaceQ4Id)).toBe(false);

    // Verify CFD endpoint does not attribute items or events from workspaceQ4Id into project Q4
    vi.spyOn(authGuard, 'authenticate').mockResolvedValue({
      errorResponse: null as any,
      context: {
        tenant: { id: 't1', slug: 'demo-tenant' } as any,
        userId: 'u1',
        role: 'member',
      },
    });

    const mockItems = [
      {
        id: 'item-proj-q4',
        title: 'Project Q4 Item',
        status: 'complete',
        sprint_id: projectQ4Id,
        created_at: '2026-10-01T00:00:00.000Z',
        metadata: { sprint: 'Q4', sprint_id: projectQ4Id },
      },
      {
        id: 'item-ws-q4',
        title: 'Workspace Q4 Item',
        status: 'complete',
        sprint_id: workspaceQ4Id,
        created_at: '2026-10-01T00:00:00.000Z',
        metadata: { sprint_id: workspaceQ4Id },
      },
    ];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          is: vi.fn().mockImplementation(() => b),
          maybeSingle: vi.fn().mockResolvedValue({ data: mockProjects[0], error: null }),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'sprints') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          or: vi.fn().mockImplementation(() => b),
          then: (resolve: any) => Promise.resolve({ data: mockSprints, error: null }).then(resolve),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'work_items') {
        const wb: any = {
          eq: vi.fn().mockImplementation(() => wb),
          is: vi.fn().mockImplementation(() => wb),
          order: vi.fn().mockResolvedValue({ data: mockItems, error: null }),
        };
        return { select: vi.fn().mockReturnValue(wb) };
      }
      if (table === 'sprint_events') {
        const eb: any = {
          eq: vi.fn().mockImplementation(() => eb),
          order: vi.fn().mockResolvedValue({ data: [], error: null }),
        };
        return { select: vi.fn().mockReturnValue(eb) };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    const req = new NextRequest(
      `http://localhost:3000/api/v1/projects/${projectId}/analytics/cfd?startDate=2026-10-01&endDate=2026-10-01&sprint_id=${legacyId}`
    );
    const res = await getCfdHandler(req, { params: Promise.resolve({ projectId }) });
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.sprint_id).toBe(projectQ4Id);
    expect(body.series[0].complete).toBe(1);
    expect(body.project_series[0].complete).toBe(2);
  });

  it('PR-185 Comment 1: PATCH /api/v1/items retries descendant read without sprint_id on legacy metadata-only schemas', async () => {
    vi.spyOn(authGuard, 'authenticate').mockResolvedValue({
      errorResponse: null as any,
      context: {
        tenant: { id: 'tenant-1', slug: 'sunshade' } as any,
        userId: 'user-1',
        userName: 'Tester',
        role: 'admin',
      },
    });

    const parentStory = {
      id: 'story-legacy-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: null,
      title: 'Legacy Story',
      item_type: 'story',
      status: 'in_progress',
      metadata: { sprint: 'Sprint 2026-Q3' },
    };
    const openChild = {
      id: 'task-legacy-open',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: 'story-legacy-1',
      title: 'Legacy Open Child',
      item_type: 'task',
      status: 'not_started',
      metadata: { sprint: 'Sprint 2026-Q3' },
    };

    const projectSettings = {
      hierarchy: [
        { type: 'story', label: 'Story', level: 1, allowed_parents: [] },
        { type: 'task', label: 'Task', level: 2, allowed_parents: ['story'] },
      ],
      statuses: [
        { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
        { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
      ],
      sprint_settings: {
        sprints: [{ id: 's-q3', name: 'Sprint 2026-Q3', status: 'completed' }],
      },
    };

    const selectCalls: string[] = [];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({
                data: { id: 'proj-1', settings: projectSettings },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: vi.fn((cols: string) => {
            selectCalls.push(cols);
            return {
              eq: vi.fn((col: string, val: string) => {
                if (col === 'id' && val === parentStory.id) {
                  return {
                    eq: vi.fn().mockReturnValue({
                      single: vi.fn().mockResolvedValue({ data: parentStory, error: null }),
                    }),
                  };
                }
                if (col === 'tenant_id') {
                  if (cols.includes('sprint_id')) {
                    return Promise.resolve({
                      data: null,
                      error: {
                        code: 'PGRST204',
                        message: "Could not find the 'sprint_id' column of 'work_items' in the schema cache",
                      },
                    });
                  }
                  return Promise.resolve({ data: [parentStory, openChild], error: null });
                }
                return { single: vi.fn().mockResolvedValue({ data: null, error: null }) };
              }),
            };
          }),
          update: vi.fn((patch: any) => {
            const hasSprintId = Object.prototype.hasOwnProperty.call(patch, 'sprint_id');
            return {
              eq: vi.fn((_col: string, idVal: string) => ({
                eq: vi.fn().mockReturnValue({
                  select: vi.fn().mockImplementation(() => {
                    if (hasSprintId) {
                      const errRes = {
                        data: null,
                        error: {
                          code: 'PGRST204',
                          message: "Could not find the 'sprint_id' column of 'work_items' in the schema cache",
                        },
                      };
                      return {
                        single: vi.fn().mockResolvedValue(errRes),
                        then: (resolve: any) => Promise.resolve(errRes).then(resolve),
                      };
                    }
                    const base = idVal === parentStory.id ? parentStory : openChild;
                    const updatedRow = { ...base, ...patch };
                    return {
                      single: vi.fn().mockResolvedValue({ data: updatedRow, error: null }),
                      then: (resolve: any) =>
                        Promise.resolve({ data: [updatedRow], error: null }).then(resolve),
                    };
                  }),
                }),
              })),
            };
          }),
        };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'PATCH',
      body: JSON.stringify({
        id: parentStory.id,
        metadata: {},
      }),
    });

    const res = await itemsPatchHandler(req);
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(selectCalls).toContain('id, parent_id, status, project_id, metadata');
    expect(body.cascaded_items).toHaveLength(1);
    expect(body.cascaded_items[0].id).toBe(openChild.id);
    expect(body.cascaded_items[0].metadata.sprint).toBeUndefined();
  });

  it('PR-185 Comment 2: planner and atomicSprintSwapAction share leaf-point projection for parent-child replacement swaps', async () => {
    const sprintDef: SprintDefinition = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Sprint Q4',
      status: 'active',
      is_active: true,
      committed_points: 10,
    };
    const settings: ProjectSettings = {
      schema_version: '1.0',
      hierarchy: [
        { type: 'story', label: 'Story', level: 1, allowed_parents: [] },
        { type: 'task', label: 'Task', level: 2, allowed_parents: ['story'] },
      ],
      statuses: [
        { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
        { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
      ],
      custom_fields: ['story_points', 'sprint'],
      sprint_metrics: {
        enforce_zero_sum: true,
        unstarted_statuses: ['not_started'],
      },
      sprint_settings: { sprints: [sprintDef] },
    };

    const parentInSprint: WorkItem = {
      id: 'parent-story',
      tenant_id: 't-1',
      project_id: 'proj-1',
      title: 'Parent Story',
      item_type: 'story',
      status: 'in_progress',
      order_index: 1000,
      metadata: { sprint: 'Sprint Q4', sprint_id: sprintDef.id, story_points: 8 },
      created_at: '2026-10-01T00:00:00Z',
      updated_at: '2026-10-01T00:00:00Z',
    };
    const unstartedTask: WorkItem = {
      id: 'unstarted-task',
      tenant_id: 't-1',
      project_id: 'proj-1',
      title: 'Unstarted 2-pt Task',
      item_type: 'task',
      status: 'not_started',
      order_index: 2000,
      metadata: { sprint: 'Sprint Q4', sprint_id: sprintDef.id, story_points: 2 },
      created_at: '2026-10-01T00:00:00Z',
      updated_at: '2026-10-01T00:00:00Z',
    };
    const backlogChild: WorkItem = {
      id: 'backlog-child',
      tenant_id: 't-1',
      project_id: 'proj-1',
      parent_id: 'parent-story',
      title: '10-pt Backlog Child',
      item_type: 'task',
      status: 'not_started',
      order_index: 3000,
      metadata: { story_points: 10 },
      created_at: '2026-10-01T00:00:00Z',
      updated_at: '2026-10-01T00:00:00Z',
    };

    // Planner calculates 12 leaf points (parent 8 replaced by child 10 + unstarted 2) -> requires ejecting 2 pts
    const planRes = validateSprintMoveIntake({
      itemsToMove: [backlogChild],
      allItems: [parentInSprint, unstartedTask, backlogChild],
      targetSprintName: 'Sprint Q4',
      resolveTargetSprint: () => ({
        targetSprintDef: sprintDef,
        targetSprintId: sprintDef.id,
        isTargetActive: true,
      }),
      getProjectSettings: () => settings,
    });
    expect(planRes.ok).toBe(false);
    expect(planRes.overflow?.requiredEjectionPoints).toBe(2);
    expect(planRes.overflow?.availableUnstartedItems.map((i) => i.id)).toEqual(['unstarted-task']);

    // Server atomicSprintSwapAction validates the exact same leaf-point swap and permits ejecting the 2-pt task
    const dbItems = [parentInSprint, unstartedTask, backlogChild];
    const updatedWrites: Array<{ id: string; metadata: any }> = [];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        const b: any = {
          select: vi.fn().mockImplementation(() => b),
          eq: vi.fn().mockImplementation(() => b),
          is: vi.fn().mockImplementation(() => b),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 't-1', slug: 'sunshade', name: 'SunShade' },
            error: null,
          }),
        };
        return b;
      }
      if (table === 'tenant_members') {
        const b: any = {
          select: vi.fn().mockImplementation(() => b),
          eq: vi.fn().mockImplementation(() => b),
          maybeSingle: vi.fn().mockResolvedValue({ data: { role: 'admin' }, error: null }),
        };
        return b;
      }
      if (table === 'sprints') {
        const b: any = {
          select: vi.fn().mockImplementation(() => b),
          eq: vi.fn().mockImplementation(() => b),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { ...sprintDef, project_id: 'proj-1' },
            error: null,
          }),
          then: (resolve: any) =>
            Promise.resolve({ data: [{ ...sprintDef, project_id: 'proj-1' }], error: null }).then(
              resolve
            ),
        };
        return b;
      }
      if (table === 'projects') {
        const b: any = {
          select: vi.fn().mockImplementation(() => b),
          eq: vi.fn().mockImplementation(() => b),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'proj-1', settings },
            error: null,
          }),
        };
        return b;
      }
      if (table === 'work_items') {
        let eqIdFilter: string | null = null;
        let inIdFilter: string[] | null = null;
        const b: any = {
          select: vi.fn().mockImplementation(() => b),
          eq: vi.fn((col: string, val: string) => {
            if (col === 'id') eqIdFilter = val;
            return b;
          }),
          in: vi.fn((_col: string, vals: string[]) => {
            inIdFilter = vals;
            return b;
          }),
          is: vi.fn().mockImplementation(() => b),
          single: vi.fn().mockImplementation(() => {
            const found = dbItems.find((it) => it.id === eqIdFilter) || null;
            return Promise.resolve({ data: found, error: null });
          }),
          then: (resolve: any) => {
            const rows = inIdFilter
              ? dbItems.filter((it) => inIdFilter!.includes(it.id))
              : dbItems;
            return Promise.resolve({ data: rows, error: null }).then(resolve);
          },
          update: vi.fn((patch: any) => ({
            eq: vi.fn((_col: string, idVal: string) => ({
              eq: vi.fn().mockImplementation(() => {
                updatedWrites.push({ id: idVal, metadata: patch.metadata });
                return Promise.resolve({ error: null });
              }),
            })),
          })),
        };
        return b;
      }
      if (table === 'audit_logs') {
        return { insert: vi.fn().mockResolvedValue({ error: null }) };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    const swapRes = await atomicSprintSwapAction({
      tenantSlug: 'sunshade',
      sprintName: 'Sprint Q4',
      incomingItemId: backlogChild.id,
      ejectedItemIds: [unstartedTask.id],
    });

    expect(swapRes).toEqual({ success: true });
    expect(updatedWrites.find((w) => w.id === backlogChild.id)?.metadata.sprint).toBe('Sprint Q4');
    expect(updatedWrites.find((w) => w.id === unstartedTask.id)?.metadata.sprint).toBeUndefined();
  });

  it('PR-185 Comment 4: resolves completed-sprint locks from relational sprint_id before namesake sprints', async () => {
    const projectQ4Id = '11111111-1111-4111-8111-111111111111';
    const workspaceQ4Id = '22222222-2222-4222-8222-222222222222';
    const sprintDefs: SprintDefinition[] = [
      { id: projectQ4Id, name: 'Q4', status: 'completed', project_id: 'proj-1' },
      { id: workspaceQ4Id, name: 'Q4', status: 'active', project_id: null },
    ];
    const settings: ProjectSettings = {
      schema_version: '1.0',
      hierarchy: [
        { type: 'story', label: 'Story', level: 1, allowed_parents: [] },
        { type: 'task', label: 'Task', level: 2, allowed_parents: ['story'] },
      ],
      statuses: [
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 1 },
        { id: 'complete', label: 'Complete', color: '#22c55e', order: 2, is_completed: true },
      ],
      custom_fields: [],
      sprint_settings: {
        sprints: [{ id: projectQ4Id, name: 'Q4', status: 'completed', project_id: 'proj-1' }],
      },
    };

    const parentStory: WorkItem = {
      id: 'story-open',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: null,
      title: 'Open Parent',
      item_type: 'story',
      status: 'in_progress',
      order_index: 1000,
      sprint_id: workspaceQ4Id,
      metadata: { sprint: 'Q4', sprint_id: workspaceQ4Id },
      created_at: '',
      updated_at: '',
    };
    const childInActiveWorkspaceQ4: WorkItem = {
      id: 'task-active-ws',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: 'story-open',
      title: 'Completed Task in Active Workspace Q4',
      item_type: 'task',
      status: 'complete',
      order_index: 2000,
      sprint_id: workspaceQ4Id,
      metadata: { sprint: 'Q4', sprint_id: workspaceQ4Id },
      created_at: '',
      updated_at: '',
    };
    const childInCompletedProjectQ4: WorkItem = {
      id: 'task-completed-proj',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: 'story-open',
      title: 'Completed Task in Completed Project Q4',
      item_type: 'task',
      status: 'complete',
      order_index: 3000,
      sprint_id: projectQ4Id,
      metadata: { sprint: 'Q4', sprint_id: projectQ4Id },
      created_at: '',
      updated_at: '',
    };

    expect(isItemImmutableDueToCompletedSprint(childInActiveWorkspaceQ4, settings, sprintDefs)).toBe(false);
    expect(isItemImmutableDueToCompletedSprint(childInCompletedProjectQ4, settings, sprintDefs)).toBe(true);
    // Direct selection honors the lock helper: active-sprint completed item is mutable, completed-sprint item is locked
    expect(
      expandMutableSprintMoveItems(
        [childInActiveWorkspaceQ4, childInCompletedProjectQ4],
        [parentStory, childInActiveWorkspaceQ4, childInCompletedProjectQ4],
        () => settings,
        sprintDefs
      ).map((it) => it.id)
    ).toEqual(['task-active-ws']);
    // Blanket parent cascade skips terminal descendants regardless of sprint status (BUG-TRK-CASCADE-MOVE-SKIP-TERMINAL-DESCENDANTS)
    expect(
      expandMutableSprintMoveItems(
        [parentStory],
        [parentStory, childInActiveWorkspaceQ4, childInCompletedProjectQ4],
        () => settings,
        sprintDefs
      ).map((it) => it.id)
    ).toEqual(['story-open']);

    // Server PATCH also distinguishes workspace active Q4 from project completed Q4
    vi.spyOn(authGuard, 'authenticate').mockResolvedValue({
      errorResponse: null as any,
      context: {
        tenant: { id: 'tenant-1', slug: 'sunshade' } as any,
        userId: 'user-1',
        userName: 'Tester',
        role: 'admin',
      },
    });
    const updatedIds: string[] = [];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({
                data: { id: 'proj-1', settings },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'sprints') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          or: vi.fn().mockImplementation(() => b),
          then: (resolve: any) => Promise.resolve({ data: sprintDefs, error: null }).then(resolve),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'work_items') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn((col: string, val: string) => {
              if (col === 'id' && val === parentStory.id) {
                return {
                  eq: vi.fn().mockReturnValue({
                    single: vi.fn().mockResolvedValue({ data: parentStory, error: null }),
                  }),
                };
              }
              if (col === 'tenant_id') {
                return Promise.resolve({
                  data: [parentStory, childInActiveWorkspaceQ4, childInCompletedProjectQ4],
                  error: null,
                });
              }
              return { single: vi.fn().mockResolvedValue({ data: null, error: null }) };
            }),
          }),
          update: vi.fn((patch: any) => ({
            eq: vi.fn((_col: string, idVal: string) => {
              updatedIds.push(idVal);
              return {
                eq: vi.fn().mockReturnValue({
                  select: vi.fn().mockImplementation(() => {
                    const base = [parentStory, childInActiveWorkspaceQ4, childInCompletedProjectQ4].find(
                      (it) => it.id === idVal
                    );
                    const updatedRow = { ...base, ...patch };
                    return {
                      single: vi.fn().mockResolvedValue({ data: updatedRow, error: null }),
                      then: (resolve: any) =>
                        Promise.resolve({ data: [updatedRow], error: null }).then(resolve),
                    };
                  }),
                }),
              };
            }),
          })),
        };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'PATCH',
      body: JSON.stringify({
        id: parentStory.id,
        sprint_id: null,
        metadata: {},
      }),
    });
    const res = await itemsPatchHandler(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(updatedIds).toEqual([parentStory.id]);
    expect(body.cascaded_items).toEqual([]);
  });

  it('PR-185 Comment 5: honors nonterminal overrides on done and custom terminal statuses across lock helper, planner, and server cascade', async () => {
    const sprintId = '11111111-1111-4111-8111-111111111111';
    const settings: ProjectSettings = {
      schema_version: '1.0',
      hierarchy: [
        { type: 'story', label: 'Story', level: 1, allowed_parents: [] },
        { type: 'task', label: 'Task', level: 2, allowed_parents: ['story'] },
      ],
      statuses: [
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 1, is_completed: false },
        {
          id: 'done',
          label: 'Done (Verification)',
          color: '#f59e0b',
          order: 2,
          lifecycle_category: 'verification',
          is_completed: false,
        },
        {
          id: 'shipped_prod',
          label: 'Shipped to Prod',
          color: '#22c55e',
          order: 3,
          lifecycle_category: 'terminal',
          is_completed: true,
        },
      ],
      custom_fields: [],
      sprint_settings: {
        sprints: [{ id: sprintId, name: 'Sprint Q3', status: 'completed' }],
      },
    };

    const openParent: WorkItem = {
      id: 'story-parent',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: null,
      title: 'Open Parent',
      item_type: 'story',
      status: 'in_progress',
      order_index: 1000,
      sprint_id: sprintId,
      metadata: { sprint: 'Sprint Q3', sprint_id: sprintId },
      created_at: '',
      updated_at: '',
    };
    const nonTerminalDoneChild: WorkItem = {
      id: 'task-done-nonterminal',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: 'story-parent',
      title: 'Verification Done Child',
      item_type: 'task',
      status: 'done',
      order_index: 2000,
      sprint_id: sprintId,
      metadata: { sprint: 'Sprint Q3', sprint_id: sprintId },
      created_at: '',
      updated_at: '',
    };
    const customTerminalChild: WorkItem = {
      id: 'task-custom-terminal',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: 'story-parent',
      title: 'Shipped Child',
      item_type: 'task',
      status: 'shipped_prod',
      order_index: 3000,
      sprint_id: sprintId,
      metadata: { sprint: 'Sprint Q3', sprint_id: sprintId },
      created_at: '',
      updated_at: '',
    };

    // Unfinished `done` child (is_completed: false) is mutable; custom `shipped_prod` child (is_completed: true) is locked
    expect(isItemImmutableDueToCompletedSprint(nonTerminalDoneChild, settings)).toBe(false);
    expect(isItemImmutableDueToCompletedSprint(customTerminalChild, settings)).toBe(true);
    expect(
      expandMutableSprintMoveItems(
        [openParent],
        [openParent, nonTerminalDoneChild, customTerminalChild],
        () => settings
      ).map((it) => it.id)
    ).toEqual(['story-parent', 'task-done-nonterminal']);

    // Server PATCH cascades to `done` (nonterminal) and locks `shipped_prod` (custom terminal)
    vi.spyOn(authGuard, 'authenticate').mockResolvedValue({
      errorResponse: null as any,
      context: {
        tenant: { id: 'tenant-1', slug: 'sunshade' } as any,
        userId: 'user-1',
        userName: 'Tester',
        role: 'admin',
      },
    });
    const updatedIds: string[] = [];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({
                data: { id: 'proj-1', settings },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn((col: string, val: string) => {
              if (col === 'id' && val === openParent.id) {
                return {
                  eq: vi.fn().mockReturnValue({
                    single: vi.fn().mockResolvedValue({ data: openParent, error: null }),
                  }),
                };
              }
              if (col === 'tenant_id') {
                return Promise.resolve({
                  data: [openParent, nonTerminalDoneChild, customTerminalChild],
                  error: null,
                });
              }
              return { single: vi.fn().mockResolvedValue({ data: null, error: null }) };
            }),
          }),
          update: vi.fn((patch: any) => ({
            eq: vi.fn((_col: string, idVal: string) => {
              updatedIds.push(idVal);
              return {
                eq: vi.fn().mockReturnValue({
                  select: vi.fn().mockImplementation(() => {
                    const base = [openParent, nonTerminalDoneChild, customTerminalChild].find(
                      (it) => it.id === idVal
                    );
                    const updatedRow = { ...base, ...patch };
                    return {
                      single: vi.fn().mockResolvedValue({ data: updatedRow, error: null }),
                      then: (resolve: any) =>
                        Promise.resolve({ data: [updatedRow], error: null }).then(resolve),
                    };
                  }),
                }),
              };
            }),
          })),
        };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'PATCH',
      body: JSON.stringify({
        id: openParent.id,
        sprint_id: null,
        metadata: {},
      }),
    });
    const res = await itemsPatchHandler(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(updatedIds).toEqual([openParent.id, nonTerminalDoneChild.id]);
    expect(body.cascaded_items.map((it: any) => it.id)).toEqual([nonTerminalDoneChild.id]);
  });

  it('BUG-TRK-CASCADE-MOVE-SKIP-TERMINAL-DESCENDANTS: PATCH /api/v1/items skips terminal descendants in active/planned sprints while cascading open descendants and grandchildren', async () => {
    const activeSprintId = '33333333-3333-4333-8333-333333333333';
    const plannedSprintId = '44444444-4444-4444-8444-444444444444';
    const settings: ProjectSettings = {
      schema_version: '1.0',
      hierarchy: [
        { type: 'epic', label: 'Epic', level: 1, allowed_parents: [] },
        { type: 'story', label: 'Story', level: 2, allowed_parents: ['epic'] },
        { type: 'task', label: 'Task', level: 3, allowed_parents: ['story', 'epic'] },
      ],
      statuses: [
        { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1, is_completed: false },
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2, is_completed: false },
        { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
      ],
      custom_fields: [],
      sprint_settings: {
        sprints: [
          { id: activeSprintId, name: 'Sprint 2026-Q4', status: 'active' },
          { id: plannedSprintId, name: 'Sprint 2027-Q1', status: 'planned' },
        ],
      },
    };

    const parentEpic: WorkItem = {
      id: 'epic-root',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: null,
      title: 'Root Epic',
      item_type: 'epic',
      status: 'in_progress',
      order_index: 1000,
      sprint_id: activeSprintId,
      metadata: { sprint: 'Sprint 2026-Q4', sprint_id: activeSprintId },
      created_at: '',
      updated_at: '',
    };
    const completedChildInActive: WorkItem = {
      id: 'story-done-active',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: 'epic-root',
      title: 'Completed Story in Active Sprint',
      item_type: 'story',
      status: 'complete',
      order_index: 2000,
      sprint_id: activeSprintId,
      metadata: { sprint: 'Sprint 2026-Q4', sprint_id: activeSprintId },
      created_at: '',
      updated_at: '',
    };
    const openGrandchild: WorkItem = {
      id: 'task-open-grandchild',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: 'story-done-active',
      title: 'Open Grandchild Task',
      item_type: 'task',
      status: 'not_started',
      order_index: 3000,
      sprint_id: activeSprintId,
      metadata: { sprint: 'Sprint 2026-Q4', sprint_id: activeSprintId },
      created_at: '',
      updated_at: '',
    };
    const openChild: WorkItem = {
      id: 'task-open-child',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: 'epic-root',
      title: 'Open Child Task',
      item_type: 'task',
      status: 'not_started',
      order_index: 4000,
      sprint_id: activeSprintId,
      metadata: { sprint: 'Sprint 2026-Q4', sprint_id: activeSprintId },
      created_at: '',
      updated_at: '',
    };

    const allRows = [parentEpic, completedChildInActive, openGrandchild, openChild];

    vi.spyOn(authGuard, 'authenticate').mockResolvedValue({
      errorResponse: null as any,
      context: {
        tenant: { id: 'tenant-1', slug: 'sunshade' } as any,
        userId: 'user-1',
        userName: 'Tester',
        role: 'admin',
      },
    });
    const updatedIds: string[] = [];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({ data: { id: 'tenant-1', slug: 'sunshade' }, error: null }),
              maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'tenant-1', slug: 'sunshade' }, error: null }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockImplementation(() => {
              const pObj = { id: 'proj-1', settings };
              return {
                single: vi.fn().mockResolvedValue({ data: pObj, error: null }),
                is: vi.fn().mockResolvedValue({ data: [pObj], error: null }),
              };
            }),
          }),
        };
      }
      if (table === 'sprints') {
        const sprintRows = settings.sprint_settings!.sprints!;
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          or: vi.fn().mockImplementation(() => b),
          maybeSingle: vi.fn().mockResolvedValue({ data: sprintRows[1], error: null }),
          single: vi.fn().mockResolvedValue({ data: sprintRows[1], error: null }),
          then: (resolve: any) => Promise.resolve({ data: sprintRows, error: null }).then(resolve),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'work_items') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn((col: string, val: string) => {
              if (col === 'id' && val === parentEpic.id) {
                return {
                  eq: vi.fn().mockReturnValue({
                    single: vi.fn().mockResolvedValue({ data: parentEpic, error: null }),
                  }),
                };
              }
              if (col === 'tenant_id') {
                return Promise.resolve({ data: allRows, error: null });
              }
              return { single: vi.fn().mockResolvedValue({ data: null, error: null }) };
            }),
          }),
          update: vi.fn((patch: any) => ({
            eq: vi.fn((_col: string, idVal: string) => {
              updatedIds.push(idVal);
              return {
                eq: vi.fn().mockReturnValue({
                  select: vi.fn().mockImplementation(() => {
                    const base = allRows.find((it) => it.id === idVal);
                    const updatedRow = { ...base, ...patch };
                    return {
                      single: vi.fn().mockResolvedValue({ data: updatedRow, error: null }),
                      then: (resolve: any) =>
                        Promise.resolve({ data: [updatedRow], error: null }).then(resolve),
                    };
                  }),
                }),
              };
            }),
          })),
        };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'PATCH',
      body: JSON.stringify({
        id: parentEpic.id,
        sprint_id: plannedSprintId,
        metadata: { sprint: 'Sprint 2027-Q1', sprint_id: plannedSprintId },
      }),
    });
    const res = await itemsPatchHandler(req);
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);

    expect(updatedIds).toContain(parentEpic.id);
    expect(updatedIds).toContain(openChild.id);
    expect(updatedIds).toContain(openGrandchild.id);
    expect(updatedIds).not.toContain(completedChildInActive.id);
    expect(body.cascaded_items.map((it: any) => it.id).sort()).toEqual([
      openChild.id,
      openGrandchild.id,
    ]);
  });

  it('PR-209 BUG_0001: PATCH /api/v1/items does not double-count grandchild points when a completed middle child stays behind', async () => {
    const targetActiveSprintId = '55555555-5555-4555-8555-555555555555';
    const settings: ProjectSettings = {
      schema_version: '1.0',
      hierarchy: [
        { type: 'epic', label: 'Epic', level: 1, allowed_parents: [] },
        { type: 'story', label: 'Story', level: 2, allowed_parents: ['epic'] },
        { type: 'task', label: 'Task', level: 3, allowed_parents: ['story', 'epic'] },
      ],
      statuses: [
        { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1, is_completed: false },
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2, is_completed: false },
        { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
      ],
      custom_fields: [],
      sprint_metrics: {
        enforce_zero_sum: true,
        unstarted_statuses: ['not_started'],
        completed_statuses: ['complete'],
      },
      sprint_settings: {
        sprints: [
          {
            id: targetActiveSprintId,
            name: 'Sprint Cap 5',
            status: 'active',
            committed_points: 5,
          },
        ],
      },
    };

    const zeroPointEpic: WorkItem = {
      id: 'epic-zero',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: null,
      title: 'Zero-point Epic',
      item_type: 'epic',
      status: 'in_progress',
      order_index: 1000,
      metadata: { story_points: 0 },
      created_at: '',
      updated_at: '',
    };
    const completedMiddleChild: WorkItem = {
      id: 'story-done-mid',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: 'epic-zero',
      title: 'Completed Middle Story',
      item_type: 'story',
      status: 'complete',
      order_index: 2000,
      metadata: { story_points: 2 },
      created_at: '',
      updated_at: '',
    };
    const openGrandchild3pt: WorkItem = {
      id: 'task-open-3pt',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      parent_id: 'story-done-mid',
      title: 'Open 3pt Grandchild',
      item_type: 'task',
      status: 'not_started',
      order_index: 3000,
      metadata: { story_points: 3 },
      created_at: '',
      updated_at: '',
    };
    const allRows = [zeroPointEpic, completedMiddleChild, openGrandchild3pt];

    vi.spyOn(authGuard, 'authenticate').mockResolvedValue({
      errorResponse: null as any,
      context: {
        tenant: { id: 'tenant-1', slug: 'sunshade' } as any,
        userId: 'user-1',
        userName: 'Tester',
        role: 'admin',
      },
    });
    const updatedIds: string[] = [];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({ data: { id: 'tenant-1', slug: 'sunshade' }, error: null }),
              maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'tenant-1', slug: 'sunshade' }, error: null }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockImplementation(() => {
              const pObj = { id: 'proj-1', settings };
              return {
                single: vi.fn().mockResolvedValue({ data: pObj, error: null }),
                is: vi.fn().mockResolvedValue({ data: [pObj], error: null }),
              };
            }),
          }),
        };
      }
      if (table === 'sprints') {
        const sprintRow = settings.sprint_settings!.sprints![0];
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          or: vi.fn().mockImplementation(() => b),
          maybeSingle: vi.fn().mockResolvedValue({ data: sprintRow, error: null }),
          single: vi.fn().mockResolvedValue({ data: sprintRow, error: null }),
          then: (resolve: any) => Promise.resolve({ data: [sprintRow], error: null }).then(resolve),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'work_items') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn((col: string, val: string) => {
              if (col === 'id' && val === zeroPointEpic.id) {
                return {
                  eq: vi.fn().mockReturnValue({
                    single: vi.fn().mockResolvedValue({ data: zeroPointEpic, error: null }),
                  }),
                };
              }
              if (col === 'tenant_id') {
                return {
                  is: vi.fn().mockResolvedValue({ data: allRows, error: null }),
                  then: (resolve: any) => Promise.resolve({ data: allRows, error: null }).then(resolve),
                };
              }
              return { single: vi.fn().mockResolvedValue({ data: null, error: null }) };
            }),
          }),
          update: vi.fn((patch: any) => ({
            eq: vi.fn((_col: string, idVal: string) => {
              updatedIds.push(idVal);
              return {
                eq: vi.fn().mockReturnValue({
                  select: vi.fn().mockImplementation(() => {
                    const base = allRows.find((it) => it.id === idVal);
                    const updatedRow = { ...base, ...patch };
                    return {
                      single: vi.fn().mockResolvedValue({ data: updatedRow, error: null }),
                      then: (resolve: any) =>
                        Promise.resolve({ data: [updatedRow], error: null }).then(resolve),
                    };
                  }),
                }),
              };
            }),
          })),
        };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    // Actual moving leaf points = 3, commitment = 5.
    // Previously double-counted as 3 (synthetic root) + 3 (grandchild) = 6 -> 409 SCOPE_OVERFLOW.
    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'PATCH',
      body: JSON.stringify({
        id: zeroPointEpic.id,
        sprint_id: targetActiveSprintId,
        metadata: {
          sprint: 'Sprint Cap 5',
          sprint_id: targetActiveSprintId,
          added_mid_sprint: true,
        },
      }),
    });
    const res = await itemsPatchHandler(req);
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(updatedIds).toEqual([zeroPointEpic.id, openGrandchild3pt.id]);
    expect(body.cascaded_items.map((it: any) => it.id)).toEqual([openGrandchild3pt.id]);
  });
});
