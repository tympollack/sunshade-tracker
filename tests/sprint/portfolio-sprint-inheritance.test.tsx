import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SprintRelationalService } from '@/lib/services/sprintRelationalService';
import {
  listPortfolioSprintsAction,
  inheritPortfolioSprintsAction,
} from '@/app/actions/sprintActions';
import { ManageSprintsModal } from '@/components/ManageSprintsModal';
import { supabaseAdmin } from '@/lib/db';
import { createServerClient } from '@/lib/supabase-server';
import { SprintDefinition } from '@/types/tracker';

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
  },
}));

vi.mock('@/lib/supabase-server', () => ({
  createServerClient: vi.fn(),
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
  });
});
