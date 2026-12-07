import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { PATCH as itemsPatchHandler } from '@/app/api/v1/items/route';
import { GET as getCfdHandler } from '@/app/api/v1/projects/[projectId]/analytics/cfd/route';
import { resolveProjectSprint } from '@/lib/services/sprintResolutionServer';
import { generateSequentialRefsForBatch } from '@/lib/ref-generator';
import { supabaseAdmin } from '@/lib/db';
import * as authGuard from '@/lib/auth-guard';

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
  },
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
});
