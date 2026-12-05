import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, renderHook } from '@testing-library/react';
import { resolveWorkspaceHydrationState } from '@/hooks/useWorkspaceHydration';
import { ProjectHeader } from '@/components/board/ProjectHeader';
import { BoardViewContainer } from '@/components/views/BoardViewContainer';
import { SprintViewContainer } from '@/components/views/SprintViewContainer';
import { SchemaViewContainer } from '@/components/views/SchemaViewContainer';
import { useWorkItemForm } from '@/hooks/useWorkItemForm';
import {
  DEFAULT_PROJECT_SETTINGS,
  preloadPortfolioItems,
  getProjectCache,
  clearProjectCache,
  resetPortfolioPreloadState,
} from '@/context/ProjectDataContext';
import { WorkItem, ProjectSettings, SprintDefinition } from '@/types/tracker';

const customSettings: ProjectSettings = {
  schema_version: '1.0',
  hierarchy: [
    { type: 'story', label: 'Story', level: 1, color: '#38bdf8', allowed_parents: [] },
    { type: 'task', label: 'Task', level: 2, color: '#34d399', allowed_parents: ['story'] },
  ],
  statuses: [
    { id: 'unplanned', label: 'Unplanned', color: '#e6e27a', order: 1 },
    { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
    { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
  ],
  custom_fields: ['story_points', 'sprint'],
  sprint_settings: {
    sprints: [
      { id: 's-closed', name: 'Sprint 2026-Q3', status: 'completed' },
    ],
  },
};

const closedItem: WorkItem = {
  id: 'item-1',
  tenant_id: 't1',
  project_id: 'p1',
  external_ref_id: 'TASK-HYDRATE-1',
  item_type: 'task',
  status: 'complete',
  title: 'Completed item in closed sprint',
  order_index: 1000,
  metadata: { sprint: 'Sprint 2026-Q3', story_points: 3 },
  created_at: '2026-09-01T00:00:00Z',
  updated_at: '2026-09-30T00:00:00Z',
};

describe('BUG-TRK-PREHYDRATION-LOCK-DEVIATION-BANNER: Hydration Readiness Gate', () => {
  beforeEach(() => {
    clearProjectCache();
    resetPortfolioPreloadState();
    sessionStorage.clear();
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ items: [], unread_count: 0 }),
    } as any);
  });

  describe('resolveWorkspaceHydrationState', () => {
    it('keeps session, schema, items loading and suppresses read-only/deviations/locks on initial load (including /all)', () => {
      const single = resolveWorkspaceHydrationState({
        tenantSlug: 'pym-energy',
        projectSlug: 'sunshade-tracker',
        isAllProjects: false,
        sessionLoadedTenant: null,
        schemaLoadedKey: null,
        itemsLoadedKey: null,
        initialCache: undefined,
        currentUser: null,
        tenantRole: null,
      });
      expect(single).toEqual({
        isLoadingSession: true,
        isLoadingSchema: true,
        isLoadingItems: true,
        isHydrated: false,
        isReadOnly: false,
        canEvaluateDeviations: false,
        canEvaluateLocks: false,
      });

      const portfolio = resolveWorkspaceHydrationState({
        tenantSlug: 'pym-energy',
        projectSlug: 'all',
        isAllProjects: true,
        sessionLoadedTenant: null,
        schemaLoadedKey: null,
        itemsLoadedKey: null,
        initialCache: undefined,
        currentUser: null,
        tenantRole: null,
      });
      expect(portfolio.isLoadingSession).toBe(true);
      expect(portfolio.isLoadingSchema).toBe(true);
      expect(portfolio.isLoadingItems).toBe(true);
      expect(portfolio.isHydrated).toBe(false);
      expect(portfolio.isReadOnly).toBe(false);
      expect(portfolio.canEvaluateDeviations).toBe(false);
      expect(portfolio.canEvaluateLocks).toBe(false);
    });

    it('suppresses schema deviation and read-only checks when initialCache is partial/placeholder from preloadPortfolioItems', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          items: [{ ...closedItem, status: 'unplanned', project_id: 'proj-alpha' }],
          latest_at: '2026-12-01T00:00:00Z',
        }),
      } as any);

      await preloadPortfolioItems('pym-energy');
      const preloaded = getProjectCache('proj-alpha', 'pym-energy');
      expect(preloaded?.isPartial).toBe(true);
      expect(preloaded?.hasSchema).toBe(false);

      const state = resolveWorkspaceHydrationState({
        tenantSlug: 'pym-energy',
        projectSlug: 'proj-alpha',
        isAllProjects: false,
        sessionLoadedTenant: null,
        schemaLoadedKey: null,
        itemsLoadedKey: null,
        initialCache: preloaded,
        currentUser: null,
        tenantRole: null,
      });

      expect(state.isLoadingItems).toBe(false);
      expect(state.isLoadingSchema).toBe(true);
      expect(state.isLoadingSession).toBe(true);
      expect(state.isHydrated).toBe(false);
      expect(state.isReadOnly).toBe(false);
      expect(state.canEvaluateDeviations).toBe(false);
      expect(state.canEvaluateLocks).toBe(false);
    });

    it('resolves read-only guest and deviation evaluation accurately once all hydration flags settle', () => {
      const guestHydrated = resolveWorkspaceHydrationState({
        tenantSlug: 'sunshade',
        projectSlug: 'sunshade-tracker',
        isAllProjects: false,
        sessionLoadedTenant: 'sunshade',
        schemaLoadedKey: 'sunshade:sunshade-tracker',
        itemsLoadedKey: 'sunshade:sunshade-tracker',
        currentUser: null,
        tenantRole: null,
      });
      expect(guestHydrated).toEqual({
        isLoadingSession: false,
        isLoadingSchema: false,
        isLoadingItems: false,
        isHydrated: true,
        isReadOnly: true,
        canEvaluateDeviations: true,
        canEvaluateLocks: true,
      });

      const memberHydrated = resolveWorkspaceHydrationState({
        tenantSlug: 'pym-energy',
        projectSlug: 'sunshade-tracker',
        isAllProjects: false,
        sessionLoadedTenant: 'pym-energy',
        schemaLoadedKey: 'pym-energy:sunshade-tracker',
        itemsLoadedKey: 'pym-energy:sunshade-tracker',
        currentUser: { id: 'u1', email: 'tymz@sunshade.icu' },
        tenantRole: 'owner',
      });
      expect(memberHydrated.isHydrated).toBe(true);
      expect(memberHydrated.isReadOnly).toBe(false);
      expect(memberHydrated.canEvaluateDeviations).toBe(true);
    });
  });

  describe('Pre-hydration UI banner & lock suppression', () => {
    it('ProjectHeader renders session skeleton and suppresses Read-Only Demo, Add Item, and Deviations while hydrating', () => {
      const { rerender } = render(
        <ProjectHeader
          tenantSlug="pym-energy"
          projectSlug="sunshade-tracker"
          allWorkspaces={[]}
          allProjects={[]}
          isReadOnly={true}
          activeTab="board"
          onTabChange={vi.fn()}
          onOpenSearch={vi.fn()}
          onOpenQuickAdd={vi.fn()}
          deviations={[
            {
              id: 'dev-1',
              itemId: 'item-1',
              itemRef: 'TASK-1',
              itemTitle: 'Test',
              deviationType: 'unmapped_status',
              currentValue: 'unplanned',
              expectedValues: ['not_started'],
              message: 'Unmapped',
            },
          ]}
          onOpenReconciliation={vi.fn()}
          isRefreshing={false}
          onRefresh={vi.fn()}
          items={[closedItem]}
          onSelectItem={vi.fn()}
          loading={false}
          isLoadingSession={true}
          isLoadingSchema={true}
          isLoadingItems={true}
          currentUser={null}
          tenantInfo={null}
          onArchiveProject={vi.fn()}
        />
      );

      expect(screen.getByTestId('header-session-skeleton')).toBeInTheDocument();
      expect(screen.queryByTestId('header-demo-badge')).not.toBeInTheDocument();
      expect(screen.queryByTestId('header-deviations-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('header-add-item-btn')).not.toBeInTheDocument();

      rerender(
        <ProjectHeader
          tenantSlug="pym-energy"
          projectSlug="sunshade-tracker"
          allWorkspaces={[]}
          allProjects={[]}
          isReadOnly={true}
          activeTab="board"
          onTabChange={vi.fn()}
          onOpenSearch={vi.fn()}
          onOpenQuickAdd={vi.fn()}
          deviations={[]}
          onOpenReconciliation={vi.fn()}
          isRefreshing={false}
          onRefresh={vi.fn()}
          items={[closedItem]}
          onSelectItem={vi.fn()}
          loading={false}
          isLoadingSession={false}
          isLoadingSchema={false}
          isLoadingItems={false}
          currentUser={null}
          tenantInfo={null}
          onArchiveProject={vi.fn()}
        />
      );

      expect(screen.queryByTestId('header-session-skeleton')).not.toBeInTheDocument();
      expect(screen.getByTestId('header-demo-badge')).toBeInTheDocument();
    });

    it('BoardViewContainer suppresses schema deviation banner, guest read-only banner, and card lock badges until hydrated', () => {
      const commonProps = {
        hiddenBoardItems: [closedItem],
        dismissedBoardDeviationBanner: false,
        setDismissedBoardDeviationBanner: vi.fn(),
        onOpenReconciliation: vi.fn(),
        isReadOnly: true,
        loading: false,
        tenantSlug: 'pym-energy',
        projectSlug: 'sunshade-tracker',
        statusFilterOptions: [],
        effectiveSelectedStatuses: ['complete'],
        setSelectedStatuses: vi.fn(),
        levelFilterOptions: [],
        effectiveSelectedLevels: ['task'],
        setSelectedLevels: vi.fn(),
        selectedSprint: 'all',
        setSelectedSprint: vi.fn(),
        availableSprints: ['Sprint 2026-Q3'],
        availableSprintDefs: [{ id: 's-closed', name: 'Sprint 2026-Q3', status: 'completed' as const }],
        items: [closedItem],
        projectSettings: customSettings,
        pointMode: 'granular' as const,
        handlePointModeChange: vi.fn(),
        boardHeightMode: 'standard' as const,
        setBoardHeightMode: vi.fn(),
        collapsedColumnsUp: new Set<string>(),
        toggleCollapseUp: vi.fn(),
        collapsedColumnsSideways: new Set<string>(),
        toggleCollapseSideways: vi.fn(),
        collapseAllColumns: vi.fn(),
        expandAllColumns: vi.fn(),
        boardScrollRef: { current: null },
        handleBoardWheel: vi.fn(),
        displayedStatuses: customSettings.statuses,
        columnCounts: { complete: 1 },
        columnsItemsMap: { complete: [closedItem] },
        quickAddColId: null,
        setQuickAddColId: vi.fn(),
        quickAddTitle: '',
        setQuickAddTitle: vi.fn(),
        isCreatingQuickItem: false,
        handleCreateQuickInlineItem: vi.fn(),
        draggedItemId: null,
        dragOverTarget: null,
        childCountMap: new Map<string, number>(),
        pointsRollupMap: new Map<string, number>(),
        getItemHierarchy: () => customSettings.hierarchy,
        allProjects: [],
        isAllProjects: false,
        setEditingItem: vi.fn(),
        setDeleteConfirmItem: vi.fn(),
        handleUpdateStatus: vi.fn(),
        handleUpdateType: vi.fn(),
        getItemStatuses: () => customSettings.statuses,
        handleDragStart: vi.fn(),
        handleDragEnd: vi.fn(),
        handleDragOverCard: vi.fn(),
        handleDrop: vi.fn(),
        handleDropOnColEnd: vi.fn(),
        unmappedItems: [],
        draggedItem: null,
      };

      const { rerender } = render(
        <BoardViewContainer
          {...commonProps}
          isLoadingSession={true}
          isLoadingSchema={true}
          isLoadingItems={true}
        />
      );

      expect(screen.queryByTestId('board-deviation-banner')).not.toBeInTheDocument();
      expect(screen.queryByTestId('board-readonly-banner')).not.toBeInTheDocument();
      expect(screen.queryByText('Locked')).not.toBeInTheDocument();

      rerender(
        <BoardViewContainer
          {...commonProps}
          isLoadingSession={false}
          isLoadingSchema={false}
          isLoadingItems={false}
        />
      );

      expect(screen.getByTestId('board-deviation-banner')).toBeInTheDocument();
      expect(screen.getByTestId('board-readonly-banner')).toBeInTheDocument();
      expect(screen.getByText('Locked')).toBeInTheDocument();
    });

    it('SprintViewContainer renders loading skeleton while loading items and suppresses premature lock badges', () => {
      const baseProps = {
        items: [closedItem],
        projectSettings: customSettings,
        isReadOnly: false,
        pointMode: 'granular' as const,
        handlePointModeChange: vi.fn(),
        sprintViewMode: 'flat' as const,
        setSprintViewMode: vi.fn(),
        handleToggleCollapseAllSprints: vi.fn(),
        collapsedSprints: new Set<string>(),
        toggleSprintCollapse: vi.fn(),
        handleToggleHideCompletedSprints: vi.fn(),
        hideCompletedSprints: false,
        hiddenCompletedSprintsCount: 0,
        statusFilterOptions: [],
        effectiveSprintStatuses: ['complete'],
        setSprintSelectedStatuses: vi.fn(),
        levelFilterOptions: [],
        effectiveSprintLevels: ['task'],
        setSprintSelectedLevels: vi.fn(),
        sprintSortBy: 'order_index',
        setSprintSortBy: vi.fn(),
        setIsManageSprintsOpen: vi.fn(),
        visibleSprints: ['Sprint 2026-Q3'],
        availableSprints: ['Sprint 2026-Q3'],
        availableSprintDefs: [{ id: 's-closed', name: 'Sprint 2026-Q3', status: 'completed' as const }],
        filterSprintItems: (list: WorkItem[]) => list,
        sprintComparator: (a: WorkItem, b: WorkItem) => a.order_index - b.order_index,
        selectedItemIds: new Set<string>(),
        handleToggleSelectItem: vi.fn(),
        handleSelectAllInPool: vi.fn(),
        activeSprintPopover: null,
        setActiveSprintPopover: vi.fn(),
        setEditingItem: vi.fn(),
        getItemHierarchy: () => customSettings.hierarchy,
        getItemStatuses: () => customSettings.statuses,
        deviations: [],
        setFocusedDeviationId: vi.fn(),
        setIsReconciliationModalOpen: vi.fn(),
        isAllProjects: false,
        allProjects: [],
        handleUpdateStatus: vi.fn(),
        handleUpdateAssignee: vi.fn(),
        handleUpdateItemSprint: vi.fn(),
      };

      const { rerender } = render(
        <SprintViewContainer
          {...baseProps}
          loading={true}
          isLoadingSession={true}
          isLoadingSchema={true}
          isLoadingItems={true}
        />
      );

      expect(screen.getByTestId('sprint-loading-skeleton')).toBeInTheDocument();
      expect(screen.queryByTestId('immutable-lock-badge')).not.toBeInTheDocument();

      rerender(
        <SprintViewContainer
          {...baseProps}
          loading={false}
          isLoadingSession={false}
          isLoadingSchema={false}
          isLoadingItems={false}
        />
      );

      expect(screen.queryByTestId('sprint-loading-skeleton')).not.toBeInTheDocument();
      expect(screen.getByTestId('immutable-lock-badge')).toBeInTheDocument();
    });

    it('SchemaViewContainer and useWorkItemForm suppress read-only and lock states until hydrated', () => {
      const { rerender } = render(
        <SchemaViewContainer
          isReadOnly={true}
          isLoadingSession={true}
          isAllProjects={false}
          allProjects={[]}
          selectedSchemaProjectSlug={null}
          setSelectedSchemaProjectSlug={vi.fn()}
          activeSchemaSettings={DEFAULT_PROJECT_SETTINGS}
          handleSaveSchema={vi.fn()}
          isSavingSchema={false}
          setIsArchiveModalOpen={vi.fn()}
        />
      );

      expect(screen.queryByTestId('schema-readonly-banner')).not.toBeInTheDocument();

      rerender(
        <SchemaViewContainer
          isReadOnly={true}
          isLoadingSession={false}
          isAllProjects={false}
          allProjects={[]}
          selectedSchemaProjectSlug={null}
          setSelectedSchemaProjectSlug={vi.fn()}
          activeSchemaSettings={DEFAULT_PROJECT_SETTINGS}
          handleSaveSchema={vi.fn()}
          isSavingSchema={false}
          setIsArchiveModalOpen={vi.fn()}
        />
      );

      expect(screen.getByTestId('schema-readonly-banner')).toBeInTheDocument();

      const stableAllItems = [closedItem];
      const { result: unhydratedForm } = renderHook(() =>
        useWorkItemForm({
          item: closedItem,
          isOpen: true,
          projectSettings: customSettings,
          allItems: stableAllItems,
          isReadOnly: true,
          isHydrated: false,
          onSave: vi.fn(),
          onClose: vi.fn(),
        })
      );
      expect(unhydratedForm.current.isLocked).toBe(false);

      const { result: hydratedForm } = renderHook(() =>
        useWorkItemForm({
          item: closedItem,
          isOpen: true,
          projectSettings: customSettings,
          allItems: stableAllItems,
          isReadOnly: true,
          isHydrated: true,
          onSave: vi.fn(),
          onClose: vi.fn(),
        })
      );
      expect(hydratedForm.current.isLocked).toBe(true);
    });
  });
});
