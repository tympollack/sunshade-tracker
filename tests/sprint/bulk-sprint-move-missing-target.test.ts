import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { validateSprintMoveIntake } from '@/lib/sprint-move-plan';
import { resolveTargetSprint } from '@/lib/sprint-resolver';
import { handleBulkUpdateItems } from '@/lib/bulk-items';
import { PATCH as itemsPATCH } from '@/app/api/v1/items/route';
import { supabaseAdmin } from '@/lib/db';
import { authenticate } from '@/lib/auth-guard';
import { ProjectSettings, SprintDefinition, WorkItem } from '@/types/tracker';

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
  },
}));

vi.mock('@/lib/auth-guard', () => ({
  authenticate: vi.fn(),
}));

vi.mock('@/lib/audit-log', () => ({
  recordAuditLog: vi.fn().mockResolvedValue(undefined),
  recordBulkAuditLogs: vi.fn().mockResolvedValue(undefined),
  computeChangedFields: vi.fn().mockReturnValue({}),
}));

vi.mock('@/lib/notifications', () => ({
  getTenantMemberRecipients: vi.fn().mockResolvedValue({ resolve: () => null }),
  dispatchItemNotifications: vi.fn().mockResolvedValue(undefined),
  resolveRecipient: vi.fn().mockResolvedValue(null),
}));

describe('BUG-TRK-BULK-SPRINT-MOVE-SILENT-FAIL: Cross-Project Bulk Sprint Move Target Validation', () => {
  const tenantId = '00000000-0000-0000-0000-000000000001';
  const projA = '11111111-1111-4111-8111-111111111111';
  const projB = '22222222-2222-4222-8222-222222222222';
  const sprintUuidA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sprintUuidB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  const settingsA: ProjectSettings = {
    schema_version: '1.0',
    hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
    statuses: [{ id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 }],
    custom_fields: [],
    sprint_settings: {
      sprints: [{ id: sprintUuidA, name: 'Sprint 2027-Q1', status: 'planned', project_id: projA }],
    },
  };

  const settingsBEmpty: ProjectSettings = {
    schema_version: '1.0',
    hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
    statuses: [{ id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 }],
    custom_fields: [],
    sprint_settings: { sprints: [] },
  };

  const settingsBWithSprint: ProjectSettings = {
    ...settingsBEmpty,
    sprint_settings: {
      sprints: [{ id: sprintUuidB, name: 'Sprint 2027-Q1', status: 'planned', project_id: projB }],
    },
  };

  function makeItem(overrides: Partial<WorkItem>): WorkItem {
    return {
      id: 'item-1',
      tenant_id: tenantId,
      project_id: projA,
      title: 'Work item',
      item_type: 'task',
      status: 'not_started',
      order_index: 1000,
      metadata: {},
      created_at: '2026-10-01T00:00:00Z',
      updated_at: '2026-10-01T00:00:00Z',
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('validateSprintMoveIntake (client pre-flight)', () => {
    it('blocks cross-project bulk move when target sprint is missing in one of the projects', () => {
      const allProjects = [
        { id: projA, slug: 'proj-a', name: 'Project Alpha', settings: settingsA },
        { id: projB, slug: 'proj-b', name: 'Project Beta', settings: settingsBEmpty },
      ];
      const dbSprints: SprintDefinition[] = [
        { id: sprintUuidA, name: 'Sprint 2027-Q1', status: 'planned', project_id: projA },
      ];

      const itemA = makeItem({ id: 'item-a', project_id: projA, title: 'Alpha Task' });
      const itemB = makeItem({ id: 'item-b', project_id: projB, title: 'Beta Task' });

      const result = validateSprintMoveIntake({
        itemsToMove: [itemA, itemB],
        allItems: [itemA, itemB],
        targetSprintName: 'Sprint 2027-Q1',
        resolveTargetSprint: (name, pId) =>
          resolveTargetSprint({
            targetSprintName: name,
            targetProjectId: pId,
            dbSprints,
            allProjects,
            isAllProjects: true,
          }),
        getProjectSettings: (it) => (it.project_id === projA ? settingsA : settingsBEmpty),
        requireTargetSprint: true,
        getProjectName: (pId) => allProjects.find((p) => p.id === pId)?.name || 'Unknown',
      });

      expect(result.ok).toBe(false);
      expect(result.missingTargetProjects).toEqual([
        { projectId: projB, projectName: 'Project Beta' },
      ]);
      expect(result.error).toContain('Sprint 2027-Q1');
      expect(result.error).toContain('Project Beta');
    });

    it('blocks portfolio move even when all selected items belong to one project that lacks the sprint', () => {
      const allProjects = [
        { id: projA, slug: 'proj-a', name: 'Project Alpha', settings: settingsA },
        { id: projB, slug: 'proj-b', name: 'Project Beta', settings: settingsBEmpty },
      ];
      const dbSprints: SprintDefinition[] = [
        { id: sprintUuidA, name: 'Sprint 2027-Q1', status: 'planned', project_id: projA },
      ];

      const itemB1 = makeItem({ id: 'item-b1', project_id: projB, title: 'Beta Task 1' });
      const itemB2 = makeItem({ id: 'item-b2', project_id: projB, title: 'Beta Task 2' });

      const result = validateSprintMoveIntake({
        itemsToMove: [itemB1, itemB2],
        allItems: [itemB1, itemB2],
        targetSprintName: 'Sprint 2027-Q1',
        resolveTargetSprint: (name, pId) =>
          resolveTargetSprint({
            targetSprintName: name,
            targetProjectId: pId,
            dbSprints,
            allProjects,
            isAllProjects: true,
          }),
        getProjectSettings: () => settingsBEmpty,
        requireTargetSprint: true,
        getProjectName: (pId) => allProjects.find((p) => p.id === pId)?.name || 'Unknown',
      });

      expect(result.ok).toBe(false);
      expect(result.missingTargetProjects).toHaveLength(1);
      expect(result.missingTargetProjects?.[0].projectId).toBe(projB);
    });

    it('allows cross-project bulk move when both projects define the target sprint', () => {
      const allProjects = [
        { id: projA, slug: 'proj-a', name: 'Project Alpha', settings: settingsA },
        { id: projB, slug: 'proj-b', name: 'Project Beta', settings: settingsBWithSprint },
      ];
      const dbSprints: SprintDefinition[] = [
        { id: sprintUuidA, name: 'Sprint 2027-Q1', status: 'planned', project_id: projA },
        { id: sprintUuidB, name: 'Sprint 2027-Q1', status: 'planned', project_id: projB },
      ];

      const itemA = makeItem({ id: 'item-a', project_id: projA });
      const itemB = makeItem({ id: 'item-b', project_id: projB });

      const result = validateSprintMoveIntake({
        itemsToMove: [itemA, itemB],
        allItems: [itemA, itemB],
        targetSprintName: 'Sprint 2027-Q1',
        resolveTargetSprint: (name, pId) =>
          resolveTargetSprint({
            targetSprintName: name,
            targetProjectId: pId,
            dbSprints,
            allProjects,
            isAllProjects: true,
          }),
        getProjectSettings: (it) => (it.project_id === projA ? settingsA : settingsBWithSprint),
        requireTargetSprint: true,
        getProjectName: (pId) => allProjects.find((p) => p.id === pId)?.name || 'Unknown',
      });

      expect(result.ok).toBe(true);
    });
  });

  describe('handleBulkUpdateItems (server validation)', () => {
    function setupMockDb(options: {
      items: any[];
      projectsById: Record<string, any>;
      sprints: any[];
      onUpdate?: (fields: any) => void;
    }) {
      const { items, projectsById, sprints, onUpdate } = options;
      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'projects') {
          let eqId: string | null = null;
          const chain: any = {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn((col: string, val: string) => {
              if (col === 'id') eqId = val;
              return chain;
            }),
            is: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockImplementation(async () => ({
              data: eqId ? projectsById[eqId] || null : null,
              error: null,
            })),
            then: (resolve: any) => resolve({ data: Object.values(projectsById), error: null }),
          };
          return chain;
        }
        if (table === 'sprints') {
          let orClause = '';
          let eqName = '';
          const chain: any = {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn((col: string, val: string) => {
              if (col === 'name') eqName = val;
              return chain;
            }),
            or: vi.fn((clause: string) => {
              orClause = clause;
              return chain;
            }),
            then: (resolve: any) => {
              let filtered = sprints;
              if (orClause) {
                const match = orClause.match(/project_id\.eq\.([^,]+)/);
                const targetProj = match?.[1];
                filtered = sprints.filter((s) => !s.project_id || s.project_id === targetProj);
              }
              if (eqName) {
                filtered = filtered.filter((s) => s.name === eqName);
              }
              return resolve({ data: filtered, error: null });
            },
          };
          return chain;
        }
        if (table === 'work_items') {
          let targetId = '';
          const chain: any = {
            select: vi.fn().mockReturnThis(),
            in: vi.fn().mockReturnThis(),
            eq: vi.fn((col: string, val: string) => {
              if (col === 'id') targetId = val;
              return chain;
            }),
            is: vi.fn().mockReturnThis(),
            update: vi.fn((fields: any) => {
              onUpdate?.(fields);
              const updateChain: any = {
                eq: vi.fn((col: string, val: string) => {
                  if (col === 'id') targetId = val;
                  return updateChain;
                }),
                select: vi.fn(() => ({
                  single: vi.fn().mockImplementation(async () => {
                    const base = items.find((i) => i.id === targetId) || items[0];
                    return { data: { ...base, ...fields }, error: null };
                  }),
                })),
              };
              return updateChain;
            }),
            then: (resolve: any) => resolve({ data: items, error: null }),
          };
          return chain;
        }
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          then: (resolve: any) => resolve({ data: [], error: null }),
        };
      });
    }

    it('rejects Modality A cross-project move when foreign sprint_id UUID does not belong to target project', async () => {
      const updateSpy = vi.fn();
      const itemA = makeItem({ id: 'item-a', project_id: projA, title: 'Item A' });
      const itemB = makeItem({ id: 'item-b', project_id: projB, title: 'Item B' });

      setupMockDb({
        items: [itemA, itemB],
        projectsById: {
          [projA]: { id: projA, settings: settingsA },
          [projB]: { id: projB, settings: settingsBEmpty },
        },
        sprints: [
          { id: sprintUuidA, name: 'Sprint 2027-Q1', status: 'planned', project_id: projA },
        ],
        onUpdate: updateSpy,
      });

      const res = await handleBulkUpdateItems(tenantId, {
        ids: ['item-a', 'item-b'],
        updates: {
          sprint_id: sprintUuidA,
          metadata: { sprint: 'Sprint 2027-Q1' },
        },
      });

      expect(res.success).toBe(false);
      expect(res.status).toBe(404);
      expect(res.code).toBe('SPRINT_NOT_FOUND');
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it('rejects Modality B cross-project move by sprint name when target sprint is missing in Project B', async () => {
      const updateSpy = vi.fn();
      const itemA = makeItem({ id: 'item-a', project_id: projA, title: 'Item A' });
      const itemB = makeItem({ id: 'item-b', project_id: projB, title: 'Item B' });

      setupMockDb({
        items: [itemA, itemB],
        projectsById: {
          [projA]: { id: projA, settings: settingsA },
          [projB]: { id: projB, settings: settingsBEmpty },
        },
        sprints: [
          { id: sprintUuidA, name: 'Sprint 2027-Q1', status: 'planned', project_id: projA },
        ],
        onUpdate: updateSpy,
      });

      const res = await handleBulkUpdateItems(tenantId, {
        items: [
          {
            id: 'item-a',
            sprint_id: sprintUuidA,
            metadata: { sprint: 'Sprint 2027-Q1', sprint_id: sprintUuidA },
          },
          {
            id: 'item-b',
            sprint_id: null,
            metadata: { sprint: 'Sprint 2027-Q1' },
          },
        ],
      });

      expect(res.success).toBe(false);
      expect(res.status).toBe(422);
      expect(res.code).toBe('SPRINT_NOT_FOUND_IN_PROJECT');
      expect(res.error).toContain('Sprint 2027-Q1');
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it('succeeds in Modality B cross-project move when both projects define the sprint', async () => {
      const updateSpy = vi.fn();
      const itemA = makeItem({ id: 'item-a', project_id: projA, title: 'Item A' });
      const itemB = makeItem({ id: 'item-b', project_id: projB, title: 'Item B' });

      setupMockDb({
        items: [itemA, itemB],
        projectsById: {
          [projA]: { id: projA, settings: settingsA },
          [projB]: { id: projB, settings: settingsBWithSprint },
        },
        sprints: [
          { id: sprintUuidA, name: 'Sprint 2027-Q1', status: 'planned', project_id: projA },
          { id: sprintUuidB, name: 'Sprint 2027-Q1', status: 'planned', project_id: projB },
        ],
        onUpdate: updateSpy,
      });

      const res = await handleBulkUpdateItems(tenantId, {
        items: [
          {
            id: 'item-a',
            sprint_id: sprintUuidA,
            metadata: { sprint: 'Sprint 2027-Q1', sprint_id: sprintUuidA },
          },
          {
            id: 'item-b',
            sprint_id: sprintUuidB,
            metadata: { sprint: 'Sprint 2027-Q1', sprint_id: sprintUuidB },
          },
        ],
      });

      expect(res.success).toBe(true);
      expect(res.updated_count).toBe(2);
      expect(updateSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('PATCH /api/v1/items (single-item foreign sprint_id guard)', () => {
    it('rejects a foreign sprint_id UUID even when metadata.sprint is also passed', async () => {
      vi.mocked(authenticate).mockResolvedValue({
        errorResponse: null,
        context: {
          tenant: { id: tenantId, slug: 'test-tenant' },
          userId: 'user-1',
          role: 'admin',
          userName: 'Tester',
        } as any,
      });

      const itemB = makeItem({ id: 'item-b', project_id: projB, title: 'Item B' });
      const updateSpy = vi.fn();

      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'work_items') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockReturnThis(),
            single: vi.fn().mockResolvedValue({ data: itemB, error: null }),
            update: updateSpy,
          };
        }
        if (table === 'projects') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            single: vi.fn().mockResolvedValue({
              data: { id: projB, settings: settingsBEmpty },
              error: null,
            }),
          };
        }
        if (table === 'sprints') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            or: vi.fn().mockResolvedValue({ data: [], error: null }),
          };
        }
        return {};
      });

      const req = new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'item-b',
          sprint_id: sprintUuidA,
          metadata: { sprint: 'Sprint 2027-Q1', sprint_id: sprintUuidA },
        }),
      });

      const res = await itemsPATCH(req);
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toContain(sprintUuidA);
      expect(updateSpy).not.toHaveBeenCalled();
    });
  });

  describe('BUG_0007: Same-project legacy item-only sprint allowance in All Projects view', () => {
    it('allows single-project moves to an unconfigured legacy sprint existing in that project while blocking cross-project legacy moves', () => {
      const itemA = makeItem({
        id: 'item-a',
        project_id: projA,
        metadata: { sprint: 'Legacy Sprint' },
      });
      const itemA2 = makeItem({
        id: 'item-a2',
        project_id: projA,
        metadata: {},
      });
      const itemB = makeItem({
        id: 'item-b',
        project_id: projB,
        metadata: {},
      });
      const allItems = [itemA, itemA2, itemB];

      // Moving itemA2 within projA to projA's legacy string 'Legacy Sprint' (not in settings/tracker.sprints)
      const isLegacySameProject = true;
      const singleProjValidation = validateSprintMoveIntake({
        itemsToMove: [itemA2],
        allItems,
        targetSprintName: 'Legacy Sprint',
        resolveTargetSprint: (name, projectId) =>
          resolveTargetSprint({
            targetSprintName: name,
            targetProjectId: projectId,
            dbSprints: [],
            projectSettings: settingsBEmpty,
            allProjects: [
              { id: projA, settings: settingsBEmpty },
              { id: projB, settings: settingsBEmpty },
            ],
            isAllProjects: true,
          }),
        getProjectSettings: () => settingsBEmpty,
        requireTargetSprint: !isLegacySameProject,
      });
      expect(singleProjValidation.ok).toBe(true);

      // Moving itemB to 'Legacy Sprint' (which only exists in projA, not projB) still enforces target existence
      const crossProjValidation = validateSprintMoveIntake({
        itemsToMove: [itemB],
        allItems,
        targetSprintName: 'Legacy Sprint',
        resolveTargetSprint: (name, projectId) =>
          resolveTargetSprint({
            targetSprintName: name,
            targetProjectId: projectId,
            dbSprints: [],
            projectSettings: settingsBEmpty,
            allProjects: [
              { id: projA, settings: settingsBEmpty },
              { id: projB, settings: settingsBEmpty },
            ],
            isAllProjects: true,
          }),
        getProjectSettings: () => settingsBEmpty,
        requireTargetSprint: true,
        getProjectName: (id) => (id === projB ? 'Project Beta' : String(id)),
      });
      expect(crossProjValidation.ok).toBe(false);
      expect(crossProjValidation.error).toContain('Project Beta');
    });
  });
});
