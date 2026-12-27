import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NextRequest } from 'next/server';
import { SprintRelationalService } from '@/lib/services/sprintRelationalService';
import {
  listPortfolioSprintsAction,
  inheritPortfolioSprintsAction,
} from '@/app/actions/sprintActions';
import { GET as sprintsGET } from '@/app/api/v1/sprints/route';
import { POST as inheritPOST } from '@/app/api/v1/sprints/inherit/route';
import { ManageSprintsModal } from '@/components/ManageSprintsModal';
import { supabaseAdmin } from '@/lib/db';
import { createServerClient } from '@/lib/supabase-server';
import { authenticate } from '@/lib/auth-guard';
import { SprintDefinition } from '@/types/tracker';

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
  },
}));

vi.mock('@/lib/supabase-server', () => ({
  createServerClient: vi.fn(),
}));

vi.mock('@/lib/auth-guard', () => ({
  authenticate: vi.fn(),
}));

describe('FEAT-TRK-PORTFOLIO-SPRINT-INHERITANCE: Portfolio Sprint Inheritance', () => {
  const tenantId = '00000000-0000-0000-0000-000000000001';
  const projA = '11111111-1111-4111-8111-111111111111';
  const projB = '22222222-2222-4222-8222-222222222222';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('SprintRelationalService.listPortfolioSprints', () => {
    it('returns distinct non-completed sprints across tenant excluding sprints already in target project', async () => {
      const dbSprints = [
        {
          id: 'sp-ws-1',
          tenant_id: tenantId,
          project_id: null,
          name: 'Sprint 2027-Q1',
          status: 'planned',
          is_active: false,
          started_at: '2027-01-01',
          ends_at: '2027-03-31',
          goal: 'Q1 Platform Rollout',
        },
        {
          id: 'sp-a-1',
          tenant_id: tenantId,
          project_id: projA,
          name: 'Sprint 2027-Q1',
          status: 'active',
          is_active: true,
          started_at: '2027-01-01',
          ends_at: '2027-03-31',
          goal: 'Q1 Alpha',
        },
        {
          id: 'sp-a-2',
          tenant_id: tenantId,
          project_id: projA,
          name: 'Sprint 2026-Q4',
          status: 'active',
          is_active: true,
          started_at: '2026-10-01',
          ends_at: '2026-12-31',
          goal: 'Q4 Ship',
        },
        {
          id: 'sp-a-done',
          tenant_id: tenantId,
          project_id: projA,
          name: 'Sprint 2026-Q3',
          status: 'completed',
          is_active: false,
          started_at: '2026-07-01',
          ends_at: '2026-09-30',
        },
        {
          id: 'sp-b-existing',
          tenant_id: tenantId,
          project_id: projB,
          name: 'Sprint 2026-Q4',
          status: 'active',
          is_active: true,
          started_at: '2026-10-01',
          ends_at: '2026-12-31',
        },
      ];

      const projects = [
        { id: projA, name: 'Project Alpha', slug: 'proj-a', settings: {} },
        { id: projB, name: 'Project Beta', slug: 'proj-b', settings: {} },
      ];

      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'sprints') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockResolvedValue({ data: dbSprints, error: null }),
          };
        }
        if (table === 'projects') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockResolvedValue({ data: projects, error: null }),
          };
        }
        return {};
      });

      const res = await SprintRelationalService.listPortfolioSprints(tenantId, {
        excludeProjectId: projB,
      });

      expect(res.error).toBeNull();
      expect(res.data).toHaveLength(1);
      expect(res.data?.[0]).toMatchObject({
        name: 'Sprint 2027-Q1',
        start_date: '2027-01-01',
        end_date: '2027-03-31',
        goal: 'Q1 Platform Rollout',
        is_workspace_template: true,
      });
      // Completed sprint and Sprint 2026-Q4 (already in projB) must be excluded
      expect(res.data?.some((s) => s.name === 'Sprint 2026-Q3')).toBe(false);
      expect(res.data?.some((s) => s.name === 'Sprint 2026-Q4')).toBe(false);
    });

    it('BUG_0006: excludes sprints belonging to archived/soft-deleted projects while retaining workspace templates', async () => {
      const archivedProj = '99999999-9999-4999-8999-999999999999';
      const dbSprints = [
        {
          id: 'sp-archived',
          tenant_id: tenantId,
          project_id: archivedProj,
          name: 'Sprint Archived Only',
          status: 'active',
          is_active: true,
          started_at: '2026-10-01',
          ends_at: '2026-10-14',
        },
        {
          id: 'sp-ws-tpl',
          tenant_id: tenantId,
          project_id: null,
          name: 'Workspace Q1 Template',
          status: 'planned',
          is_active: false,
          started_at: '2027-01-01',
          ends_at: '2027-01-14',
        },
      ];

      // Projects query filters deleted_at IS NULL, so archivedProj is absent
      const activeProjects = [{ id: projA, name: 'Project Alpha', slug: 'proj-a', settings: {} }];

      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'sprints') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockResolvedValue({ data: dbSprints, error: null }),
          };
        }
        if (table === 'projects') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockResolvedValue({ data: activeProjects, error: null }),
          };
        }
        return {};
      });

      const res = await SprintRelationalService.listPortfolioSprints(tenantId, {
        excludeProjectId: projB,
      });

      expect(res.error).toBeNull();
      expect(res.data?.some((s) => s.name === 'Sprint Archived Only')).toBe(false);
      expect(res.data?.some((s) => s.name === 'Workspace Q1 Template')).toBe(true);
    });

    it('BUG_0005: replaces stale dates/goal when a higher-scored workspace template arrives after a project sprint and normalizes invalid dates', async () => {
      const dbSprints = [
        {
          id: 'sp-proj-first',
          tenant_id: tenantId,
          project_id: projA,
          name: 'Portfolio Sync 1',
          status: 'active',
          is_active: true,
          started_at: '2026-09-01',
          ends_at: '2026-09-14',
          goal: 'Stale Project Goal',
        },
        {
          id: 'sp-ws-second',
          tenant_id: tenantId,
          project_id: null,
          name: 'Portfolio Sync 1',
          status: 'planned',
          is_active: false,
          started_at: '2026-10-01',
          ends_at: '2026-10-14',
          goal: 'Canonical Workspace Goal',
        },
        {
          id: 'sp-tbd',
          tenant_id: tenantId,
          project_id: projA,
          name: 'Sprint TBD Dates',
          status: 'planned',
          is_active: false,
          started_at: 'TBD',
          ends_at: '2027-02-30',
        },
      ];

      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'sprints') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockResolvedValue({ data: dbSprints, error: null }),
          };
        }
        if (table === 'projects') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockResolvedValue({
              data: [{ id: projA, name: 'Alpha', slug: 'proj-a', settings: {} }],
              error: null,
            }),
          };
        }
        return {};
      });

      const res = await SprintRelationalService.listPortfolioSprints(tenantId, {
        excludeProjectId: projB,
      });

      expect(res.error).toBeNull();
      const canonical = res.data?.find((c) => c.name === 'Portfolio Sync 1');
      expect(canonical).toMatchObject({
        id: 'sp-ws-second',
        status: 'planned',
        start_date: '2026-10-01',
        end_date: '2026-10-14',
        goal: 'Canonical Workspace Goal',
        is_workspace_template: true,
      });

      const invalidDated = res.data?.find((c) => c.name === 'Sprint TBD Dates');
      expect(invalidDated?.start_date).toBeNull();
      expect(invalidDated?.end_date).toBeNull();
    });
  });

  describe('SprintRelationalService.inheritSprintsToProject (idempotent upsert)', () => {
    it('inserts missing sprints and updates existing (project_id, name) sprints without duplicates', async () => {
      const existingRows = [
        {
          id: 'existing-b-q1',
          tenant_id: tenantId,
          project_id: projB,
          name: 'Sprint 2027-Q1',
          status: 'planned',
          is_active: false,
          started_at: '2027-01-01',
          ends_at: '2027-03-31',
          goal: 'Old goal',
          committed_points: 5,
        },
      ];

      const insertedRows: any[] = [];
      const updatedRows: any[] = [];
      let savedSettings: any = null;

      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'projects') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                id: projB,
                settings: {
                  sprint_settings: {
                    sprints: [
                      { id: 'existing-b-q1', name: 'Sprint 2027-Q1', status: 'planned' },
                    ],
                  },
                },
              },
              error: null,
            }),
            update: vi.fn((payload: any) => {
              savedSettings = payload.settings;
              return {
                eq: vi.fn().mockReturnThis(),
              };
            }),
          };
        }
        if (table === 'sprints') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockImplementation(function (this: any) {
              return this;
            }),
            then: (resolve: any) => resolve({ data: existingRows, error: null }),
            insert: vi.fn((payload: any) => {
              const row = { id: 'new-b-q2', ...payload };
              insertedRows.push(row);
              return {
                select: vi.fn().mockReturnValue({
                  single: vi.fn().mockResolvedValue({ data: row, error: null }),
                }),
              };
            }),
            update: vi.fn((payload: any) => {
              const row = { ...existingRows[0], ...payload };
              updatedRows.push(row);
              return {
                eq: vi.fn().mockReturnThis(),
                select: vi.fn().mockReturnValue({
                  single: vi.fn().mockResolvedValue({ data: row, error: null }),
                }),
              };
            }),
          };
        }
        return {};
      });

      const res = await SprintRelationalService.inheritSprintsToProject(tenantId, projB, [
        {
          name: 'Sprint 2027-Q1',
          start_date: '2027-01-01',
          end_date: '2027-03-31',
          status: 'active',
          goal: 'Updated Q1 Goal',
        },
        {
          name: 'Sprint 2027-Q2',
          start_date: '2027-04-01',
          end_date: '2027-06-30',
          status: 'planned',
          goal: 'Q2 Expansion',
        },
      ]);

      expect(res.error).toBeNull();
      expect(res.data).toHaveLength(2);
      // Existing Sprint 2027-Q1 updated in-place, NOT duplicated
      expect(updatedRows).toHaveLength(1);
      expect(updatedRows[0].goal).toBe('Updated Q1 Goal');
      expect(updatedRows[0].status).toBe('active');
      // Missing Sprint 2027-Q2 inserted once
      expect(insertedRows).toHaveLength(1);
      expect(insertedRows[0].name).toBe('Sprint 2027-Q2');
      expect(insertedRows[0].project_id).toBe(projB);
      // Settings mirror has exactly 2 sprints (no duplicate Sprint 2027-Q1)
      expect(savedSettings?.sprint_settings?.sprints).toHaveLength(2);
    });

    it('BUG_0004: validates inputs before writing and rolls back inserted sprints on mid-batch DB error', async () => {
      const insertSpy = vi.fn();
      const deleteEqSpy = vi.fn().mockResolvedValue({ error: null });
      let insertCall = 0;

      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'projects') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: { id: projB, settings: {}, updated_at: '2026-10-01T00:00:00Z' },
              error: null,
            }),
          };
        }
        if (table === 'sprints') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            then: (resolve: any) => resolve({ data: [], error: null }),
            insert: insertSpy.mockImplementation((payload: any) => {
              insertCall += 1;
              if (insertCall === 2) {
                return {
                  select: vi.fn().mockReturnValue({
                    single: vi.fn().mockResolvedValue({
                      data: null,
                      error: { message: 'Unique constraint failed on second sprint' },
                    }),
                  }),
                };
              }
              return {
                select: vi.fn().mockReturnValue({
                  single: vi.fn().mockResolvedValue({
                    data: { id: `ins-${insertCall}`, ...payload },
                    error: null,
                  }),
                }),
              };
            }),
            delete: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: deleteEqSpy,
              }),
            }),
          };
        }
        return {};
      });

      // Pre-validation failure must reject before any insert call
      const invalidRes = await SprintRelationalService.inheritSprintsToProject(tenantId, projB, [
        { name: 'Valid Sprint', start_date: '2027-01-01', end_date: '2027-01-14', status: 'planned' },
        { name: 'Broken Sprint', start_date: 'TBD', end_date: '2027-01-14', status: 'planned' },
      ]);
      expect(invalidRes.data).toBeNull();
      expect(invalidRes.error).toContain('Invalid sprint "Broken Sprint"');
      expect(insertSpy).not.toHaveBeenCalled();

      // Mid-batch insert failure must roll back the first inserted sprint row
      const rollbackRes = await SprintRelationalService.inheritSprintsToProject(tenantId, projB, [
        { name: 'Sprint One', start_date: '2027-01-01', end_date: '2027-01-14', status: 'planned' },
        { name: 'Sprint Two', start_date: '2027-01-15', end_date: '2027-01-28', status: 'planned' },
      ]);
      expect(rollbackRes.data).toBeNull();
      expect(rollbackRes.error).toContain('Unique constraint failed');
      expect(deleteEqSpy).toHaveBeenCalledWith('id', 'ins-1');
    });

    it('BUG_0003: re-reads fresh projects.settings with optimistic CAS retry to preserve concurrent schema edits', async () => {
      let projReadCount = 0;
      let updateAttempt = 0;
      let finalSavedSettings: any = null;

      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'projects') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockImplementation(async () => {
              projReadCount += 1;
              if (projReadCount === 1) {
                return {
                  data: {
                    id: projB,
                    settings: { transition_guards: { v: 1 }, sprint_settings: { sprints: [] } },
                    updated_at: '2026-10-01T00:00:00Z',
                  },
                  error: null,
                };
              }
              if (projReadCount === 2) {
                return {
                  data: {
                    id: projB,
                    settings: { transition_guards: { v: 1 }, sprint_settings: { sprints: [] } },
                    updated_at: '2026-10-01T00:00:00Z',
                  },
                  error: null,
                };
              }
              return {
                data: {
                  id: projB,
                  settings: {
                    transition_guards: { v: 2, concurrentKey: 'preserved' },
                    sprint_settings: { sprints: [] },
                  },
                  updated_at: '2026-10-01T00:00:05Z',
                },
                error: null,
              };
            }),
            update: vi.fn((payload: any) => {
              updateAttempt += 1;
              if (updateAttempt >= 2) {
                finalSavedSettings = payload.settings;
              }
              const chain: any = {
                eq: vi.fn(() => chain),
                select: vi.fn().mockResolvedValue({
                  data: updateAttempt === 1 ? [] : [{ id: projB }],
                  error: null,
                }),
              };
              return chain;
            }),
          };
        }
        if (table === 'sprints') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            then: (resolve: any) => resolve({ data: [], error: null }),
            insert: vi.fn((payload: any) => ({
              select: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({ data: { id: 'ins-cas', ...payload }, error: null }),
              }),
            })),
          };
        }
        return {};
      });

      const res = await SprintRelationalService.inheritSprintsToProject(tenantId, projB, [
        { name: 'Sprint 2027-Q1', start_date: '2027-01-01', end_date: '2027-01-14', status: 'planned' },
      ]);

      expect(res.error).toBeNull();
      expect(updateAttempt).toBe(2);
      expect(finalSavedSettings?.transition_guards).toEqual({ v: 2, concurrentKey: 'preserved' });
      expect(finalSavedSettings?.sprint_settings?.sprints).toHaveLength(1);
    });
  });

  describe('API Routes (/api/v1/sprints & /api/v1/sprints/inherit)', () => {
    it('SEC_0001: rejects viewer role on POST /api/v1/sprints/inherit with 403 and serves portfolio GET', async () => {
      vi.mocked(authenticate).mockResolvedValue({
        errorResponse: null,
        context: {
          tenant: { id: tenantId, slug: 'sunshade' },
          userId: 'viewer-1',
          role: 'viewer',
          userName: 'Viewer',
        } as any,
      });

      const viewerReq = new NextRequest('http://localhost:3000/api/v1/sprints/inherit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: projB, sprints: [{ name: 'Sprint 1' }] }),
      });
      const viewerRes = await inheritPOST(viewerReq);
      expect(viewerRes.status).toBe(403);

      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'sprints') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockResolvedValue({
              data: [
                {
                  id: 'sp-ws',
                  tenant_id: tenantId,
                  project_id: null,
                  name: 'Workspace Sprint 1',
                  status: 'planned',
                },
              ],
              error: null,
            }),
          };
        }
        if (table === 'projects') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockResolvedValue({ data: [], error: null }),
          };
        }
        return {};
      });

      const portfolioReq = new NextRequest(
        `http://localhost:3000/api/v1/sprints?scope=portfolio&exclude_project_id=${projB}`
      );
      const portfolioRes = await sprintsGET(portfolioReq);
      expect(portfolioRes.status).toBe(200);
      const payload = await portfolioRes.json();
      expect(payload.sprints).toHaveLength(1);
      expect(payload.sprints[0].name).toBe('Workspace Sprint 1');
    });
  });

  describe('Server Actions (listPortfolioSprintsAction / inheritPortfolioSprintsAction)', () => {
    it('rejects viewer role when attempting to inherit portfolio sprints', async () => {
      vi.mocked(createServerClient).mockResolvedValue({
        auth: {
          getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'viewer-1' } }, error: null }),
        },
      } as any);

      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'tenants') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: { id: tenantId, slug: 'sunshade', owner_id: 'owner-1' },
              error: null,
            }),
          };
        }
        if (table === 'tenant_members') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: { role: 'viewer' },
              error: null,
            }),
          };
        }
        return {};
      });

      const res = await inheritPortfolioSprintsAction('sunshade', projB, [
        { name: 'Sprint 2027-Q1', status: 'planned' },
      ]);
      expect(res.success).toBe(false);
      expect(res.error).toContain('Viewer role');
    });

    it('lists portfolio sprints for authenticated workspace members', async () => {
      vi.mocked(createServerClient).mockResolvedValue({
        auth: {
          getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'owner-1' } }, error: null }),
        },
      } as any);

      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'tenants') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: { id: tenantId, slug: 'sunshade', owner_id: 'owner-1' },
              error: null,
            }),
          };
        }
        if (table === 'sprints') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockResolvedValue({
              data: [
                {
                  id: 'sp-1',
                  tenant_id: tenantId,
                  project_id: projA,
                  name: 'Sprint 2027-Q1',
                  status: 'planned',
                  started_at: '2027-01-01',
                  ends_at: '2027-03-31',
                },
              ],
              error: null,
            }),
          };
        }
        if (table === 'projects') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockResolvedValue({
              data: [{ id: projA, name: 'Alpha', slug: 'alpha', settings: {} }],
              error: null,
            }),
          };
        }
        return {};
      });

      const res = await listPortfolioSprintsAction('sunshade', projB);
      expect(res.success).toBe(true);
      expect(res.data).toHaveLength(1);
      expect(res.data?.[0].name).toBe('Sprint 2027-Q1');
    });
  });

  describe('ManageSprintsModal Portfolio Inheritance UI', () => {
    const candidates = [
      {
        id: 'cand-1',
        name: 'Sprint 2027-Q1',
        start_date: '2027-01-01',
        end_date: '2027-03-31',
        status: 'planned' as const,
        goal: 'Q1 Sync Goal',
        project_id: null,
        source_projects: ['Workspace Template'],
        is_workspace_template: true,
      },
      {
        id: 'cand-2',
        name: 'Sprint 2027-Q2',
        start_date: '2027-04-01',
        end_date: '2027-06-30',
        status: 'planned' as const,
        goal: 'Q2 Sync Goal',
        project_id: projA,
        source_projects: ['Project Alpha'],
        is_workspace_template: false,
      },
    ];

    it('renders Import from Portfolio Sprints panel and supports single-click + Inherit', async () => {
      const onInherited = vi.fn();

      render(
        <ManageSprintsModal
          isOpen={true}
          onClose={vi.fn()}
          sprints={[]}
          onSaveSprints={vi.fn().mockResolvedValue(undefined)}
          projectId={projB}
          isAllProjects={false}
          portfolioSprints={candidates}
          onSprintsInherited={onInherited}
        />
      );

      const toggleBtn = screen.getByTestId('import-portfolio-sprints-btn');
      expect(toggleBtn.textContent).toContain('(2)');
      fireEvent.click(toggleBtn);

      expect(screen.getByTestId('portfolio-sprint-inheritance-panel')).toBeInTheDocument();
      expect(screen.getByText('Sprint 2027-Q1')).toBeInTheDocument();
      expect(screen.getByText('Sprint 2027-Q2')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('inherit-portfolio-sprint-Sprint 2027-Q1'));

      await waitFor(() => {
        expect(onInherited).toHaveBeenCalledTimes(1);
      });

      const inheritedArg = onInherited.mock.calls[0][0] as SprintDefinition[];
      expect(inheritedArg).toHaveLength(1);
      expect(inheritedArg[0]).toMatchObject({
        name: 'Sprint 2027-Q1',
        start_date: '2027-01-01',
        end_date: '2027-03-31',
        goal: 'Q1 Sync Goal',
        status: 'planned',
      });
      expect(screen.getByTestId('inherit-sprint-success-notice').textContent).toContain(
        'Inherited 1 sprint'
      );
    });

    it('supports multi-select checkboxes and Inherit Selected batch action', async () => {
      const onInherited = vi.fn();

      render(
        <ManageSprintsModal
          isOpen={true}
          onClose={vi.fn()}
          sprints={[]}
          onSaveSprints={vi.fn().mockResolvedValue(undefined)}
          projectId={projB}
          isAllProjects={false}
          portfolioSprints={candidates}
          onSprintsInherited={onInherited}
        />
      );

      fireEvent.click(screen.getByTestId('import-portfolio-sprints-btn'));
      fireEvent.click(screen.getByLabelText('Select portfolio sprint Sprint 2027-Q1'));
      fireEvent.click(screen.getByLabelText('Select portfolio sprint Sprint 2027-Q2'));

      const inheritSelectedBtn = screen.getByTestId('inherit-selected-sprints-btn');
      expect(inheritSelectedBtn.textContent).toContain('Inherit Selected (2)');
      fireEvent.click(inheritSelectedBtn);

      await waitFor(() => {
        expect(onInherited).toHaveBeenCalledTimes(1);
      });
      expect(onInherited.mock.calls[0][0]).toHaveLength(2);
    });

    it('hides Import from Portfolio Sprints when in All Projects portfolio view', () => {
      render(
        <ManageSprintsModal
          isOpen={true}
          onClose={vi.fn()}
          sprints={[]}
          onSaveSprints={vi.fn().mockResolvedValue(undefined)}
          projectId={null}
          isAllProjects={true}
          portfolioSprints={candidates}
        />
      );

      expect(screen.queryByTestId('import-portfolio-sprints-btn')).not.toBeInTheDocument();
    });

    it('BUG_0001: allows importing workspace templates and item-only sprint names when destinationSprintNames excludes them', async () => {
      const workspaceTemplate: SprintDefinition = {
        id: 'ws-tpl-1',
        project_id: null,
        name: 'Sprint 2027-Q1',
        status: 'planned',
        start_date: '2027-01-01',
        end_date: '2027-03-31',
      };
      const itemOnlySprint: SprintDefinition = {
        id: 'legacy-item-sprint',
        name: 'Sprint 2027-Q2',
        status: 'planned',
      };

      render(
        <ManageSprintsModal
          isOpen={true}
          onClose={vi.fn()}
          sprints={[workspaceTemplate, itemOnlySprint]}
          destinationSprintNames={[]}
          onSaveSprints={vi.fn().mockResolvedValue(undefined)}
          projectId={projB}
          isAllProjects={false}
          portfolioSprints={candidates}
        />
      );

      const toggleBtn = screen.getByTestId('import-portfolio-sprints-btn');
      expect(toggleBtn.textContent).toContain('(2)');
    });

    it('BUG_0002 & SEC_0001: uses API fetch routes and preserves unsaved local sprint edits when parent refreshes sprints after inheritance', async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/v1/sprints?scope=portfolio')) {
          return {
            ok: true,
            json: async () => ({ sprints: candidates }),
          } as Response;
        }
        if (url.includes('/api/v1/sprints/inherit')) {
          return {
            ok: true,
            json: async () => ({
              sprints: [
                {
                  id: 'inherited-q1',
                  project_id: projB,
                  name: 'Sprint 2027-Q1',
                  started_at: '2027-01-01',
                  ends_at: '2027-03-31',
                  goal: 'Q1 Sync Goal',
                  status: 'planned',
                  is_active: false,
                },
              ],
            }),
          } as Response;
        }
        return { ok: false, json: async () => ({}) } as Response;
      });
      vi.stubGlobal('fetch', fetchMock);

      const initialSprints: SprintDefinition[] = [];
      // eslint-disable-next-line prefer-const -- assigned once after capture by the onInherited closure; const requires initializer
      let rerenderFn!: (ui: React.ReactElement) => void;

      const onInherited = vi.fn(async (inherited: SprintDefinition[]) => {
        // Simulate parent fetchData() updating `sprints` with only DB state (without local unsaved draft)
        rerenderFn(
          <ManageSprintsModal
            isOpen={true}
            onClose={vi.fn()}
            sprints={inherited}
            destinationSprintNames={inherited.map((s) => s.name)}
            onSaveSprints={vi.fn().mockResolvedValue(undefined)}
            tenantSlug="sunshade"
            projectId={projB}
            isAllProjects={false}
            onSprintsInherited={onInherited}
          />
        );
      });

      const rendered = render(
        <ManageSprintsModal
          isOpen={true}
          onClose={vi.fn()}
          sprints={initialSprints}
          destinationSprintNames={[]}
          onSaveSprints={vi.fn().mockResolvedValue(undefined)}
          tenantSlug="sunshade"
          projectId={projB}
          isAllProjects={false}
          onSprintsInherited={onInherited}
        />
      );
      rerenderFn = rendered.rerender;

      // Add a local unsaved sprint draft first
      fireEvent.click(screen.getByTestId('create-new-sprint-btn'));
      fireEvent.change(screen.getByTestId('sprint-form-name-input'), {
        target: { value: 'Unsaved Draft Sprint' },
      });
      fireEvent.click(screen.getByTestId('save-sprint-form-btn'));
      expect(screen.getByText('Unsaved Draft Sprint')).toBeInTheDocument();

      // Open import panel populated via GET /api/v1/sprints?scope=portfolio and inherit Sprint 2027-Q1
      await waitFor(() => {
        expect(screen.getByTestId('import-portfolio-sprints-btn')).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId('import-portfolio-sprints-btn'));
      fireEvent.click(screen.getByTestId('inherit-portfolio-sprint-Sprint 2027-Q1'));

      await waitFor(() => {
        expect(onInherited).toHaveBeenCalledTimes(1);
      });

      // Both the inherited sprint AND the unsaved local draft must remain present
      expect(screen.getByText('Sprint 2027-Q1')).toBeInTheDocument();
      expect(screen.getByText('Unsaved Draft Sprint')).toBeInTheDocument();

      vi.unstubAllGlobals();
    });
  });
});
