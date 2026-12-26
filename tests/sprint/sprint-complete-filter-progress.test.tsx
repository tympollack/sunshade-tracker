import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SprintViewContainer } from '@/components/views/SprintViewContainer';
import { ProjectSettings, WorkItem } from '@/types/tracker';

const sampleSettings: ProjectSettings = {
  schema_version: '1.0',
  hierarchy: [
    { type: 'story', label: 'Story', level: 1, allowed_parents: [] },
    { type: 'task', label: 'Task', level: 2, allowed_parents: ['story'] },
  ],
  statuses: [
    { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1, is_completed: false },
    { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2, is_completed: false },
    { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
  ],
  custom_fields: [],
  sprint_settings: {
    sprints: [{ id: 's-q4', name: 'Sprint 2026-Q4', status: 'active', is_current: true }],
  },
};

const sprintItemsData: WorkItem[] = [
  {
    id: 'item-c1',
    tenant_id: 't1',
    project_id: 'p1',
    title: 'Completed Task 1',
    item_type: 'task',
    status: 'complete',
    order_index: 1000,
    sprint_id: 's-q4',
    metadata: { sprint: 'Sprint 2026-Q4', story_points: 3 },
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  },
  {
    id: 'item-c2',
    tenant_id: 't1',
    project_id: 'p1',
    title: 'Completed Task 2',
    item_type: 'task',
    status: 'Complete',
    order_index: 2000,
    sprint_id: 's-q4',
    metadata: { sprint: 'Sprint 2026-Q4', story_points: 2 },
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  },
  {
    id: 'item-a1',
    tenant_id: 't1',
    project_id: 'p1',
    title: 'In Progress Task',
    item_type: 'task',
    status: 'in_progress',
    order_index: 3000,
    sprint_id: 's-q4',
    metadata: { sprint: 'Sprint 2026-Q4', story_points: 5 },
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  },
  {
    id: 'item-n1',
    tenant_id: 't1',
    project_id: 'p1',
    title: 'Not Started Task',
    item_type: 'task',
    status: 'not_started',
    order_index: 4000,
    sprint_id: 's-q4',
    metadata: { sprint: 'Sprint 2026-Q4', story_points: 1 },
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  },
];

describe('BUG-TRK-SPRINT-COMPLETE-FILTER-PROGRESS', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps Goal: Progress at true sprint completion (50%) when Complete status is filtered out', () => {
    const filterOutComplete = (list: WorkItem[]) =>
      list.filter((it) => (it.status || '').toLowerCase().trim() !== 'complete');

    render(
      <SprintViewContainer
        items={sprintItemsData}
        projectSettings={sampleSettings}
        isReadOnly={false}
        pointMode="granular"
        handlePointModeChange={vi.fn()}
        sprintViewMode="flat"
        setSprintViewMode={vi.fn()}
        handleToggleCollapseAllSprints={vi.fn()}
        collapsedSprints={new Set()}
        toggleSprintCollapse={vi.fn()}
        handleToggleHideCompletedSprints={vi.fn()}
        hideCompletedSprints={false}
        hiddenCompletedSprintsCount={0}
        statusFilterOptions={[]}
        effectiveSprintStatuses={['not_started', 'in_progress']}
        setSprintSelectedStatuses={vi.fn()}
        levelFilterOptions={[]}
        effectiveSprintLevels={['story', 'task']}
        setSprintSelectedLevels={vi.fn()}
        sprintSortBy="order_index"
        setSprintSortBy={vi.fn()}
        setIsManageSprintsOpen={vi.fn()}
        visibleSprints={['Sprint 2026-Q4']}
        availableSprints={['Sprint 2026-Q4']}
        availableSprintDefs={sampleSettings.sprint_settings?.sprints || []}
        allSprintDefs={sampleSettings.sprint_settings?.sprints || []}
        filterSprintItems={filterOutComplete}
        sprintComparator={() => 0}
        selectedItemIds={new Set()}
        handleToggleSelectItem={vi.fn()}
        handleSelectAllInPool={vi.fn()}
        activeSprintPopover={null}
        setActiveSprintPopover={vi.fn()}
        setEditingItem={vi.fn()}
        getItemHierarchy={() => sampleSettings.hierarchy}
        getItemStatuses={() => sampleSettings.statuses}
        deviations={[]}
        setFocusedDeviationId={vi.fn()}
        setIsReconciliationModalOpen={vi.fn()}
        isAllProjects={true}
        allProjects={[{ id: 'p1', slug: 'alpha', name: 'Alpha', settings: sampleSettings }]}
        handleUpdateStatus={vi.fn()}
        handleUpdateItemSprint={vi.fn()}
      />
    );

    // Filtered rows hide BOTH 'complete' and 'Complete'
    expect(screen.queryByText('Completed Task 1')).not.toBeInTheDocument();
    expect(screen.queryByText('Completed Task 2')).not.toBeInTheDocument();
    expect(screen.getByText('In Progress Task')).toBeInTheDocument();
    expect(screen.getByText('Not Started Task')).toBeInTheDocument();

    // Goal: Progress still accurately reflects the sprint (2 of 4 = 50%), NOT 0%
    const progressEl = screen.getByTestId('header-progress');
    expect(progressEl).toHaveTextContent('50%');

    // Hover breakdown reflects full sprint status counts (Complete: 2 (50%))
    fireEvent.mouseEnter(screen.getByTestId('sprint-progress-container'));
    const breakdown = screen.getByTestId('sprint-progress-breakdown');
    expect(breakdown).toHaveTextContent('50% Complete');
    expect(breakdown).toHaveTextContent('Complete');
  });

  it('uses per-project completion settings in portfolio mode so one project override cannot zero out another project', () => {
    const projectA = {
      id: 'p-a',
      slug: 'alpha',
      name: 'Alpha',
      settings: {
        ...sampleSettings,
        statuses: [{ id: 'shipped_custom', label: 'Shipped', color: '#22c55e', order: 1, is_completed: true }],
      },
    };
    const projectB = {
      id: 'p-b',
      slug: 'beta',
      name: 'Beta',
      settings: {
        ...sampleSettings,
        statuses: [{ id: 'shipped_custom', label: 'Shipped', color: '#38bdf8', order: 1, is_completed: false }],
      },
    };
    const mergedSettings: ProjectSettings = {
      ...sampleSettings,
      statuses: [{ id: 'shipped_custom', label: 'Shipped', color: '#22c55e', order: 1, is_completed: false }],
    };

    const items: WorkItem[] = [
      { ...sprintItemsData[0], id: 'a1', project_id: 'p-a', status: 'shipped_custom' },
      { ...sprintItemsData[2], id: 'b1', project_id: 'p-b', status: 'shipped_custom' },
    ];

    render(
      <SprintViewContainer
        items={items}
        projectSettings={mergedSettings}
        isReadOnly={false}
        pointMode="granular"
        handlePointModeChange={vi.fn()}
        sprintViewMode="flat"
        setSprintViewMode={vi.fn()}
        handleToggleCollapseAllSprints={vi.fn()}
        collapsedSprints={new Set()}
        toggleSprintCollapse={vi.fn()}
        handleToggleHideCompletedSprints={vi.fn()}
        hideCompletedSprints={false}
        hiddenCompletedSprintsCount={0}
        statusFilterOptions={[]}
        effectiveSprintStatuses={['shipped_custom']}
        setSprintSelectedStatuses={vi.fn()}
        levelFilterOptions={[]}
        effectiveSprintLevels={['story', 'task']}
        setSprintSelectedLevels={vi.fn()}
        sprintSortBy="order_index"
        setSprintSortBy={vi.fn()}
        setIsManageSprintsOpen={vi.fn()}
        visibleSprints={['Sprint 2026-Q4']}
        availableSprints={['Sprint 2026-Q4']}
        availableSprintDefs={sampleSettings.sprint_settings?.sprints || []}
        allSprintDefs={sampleSettings.sprint_settings?.sprints || []}
        filterSprintItems={(list) => list}
        sprintComparator={() => 0}
        selectedItemIds={new Set()}
        handleToggleSelectItem={vi.fn()}
        handleSelectAllInPool={vi.fn()}
        activeSprintPopover={null}
        setActiveSprintPopover={vi.fn()}
        setEditingItem={vi.fn()}
        getItemHierarchy={() => sampleSettings.hierarchy}
        getItemStatuses={() => mergedSettings.statuses}
        deviations={[]}
        setFocusedDeviationId={vi.fn()}
        setIsReconciliationModalOpen={vi.fn()}
        isAllProjects={true}
        allProjects={[projectA, projectB]}
        handleUpdateStatus={vi.fn()}
        handleUpdateItemSprint={vi.fn()}
      />
    );

    // 1 of 2 items is completed according to its owning project schema -> 50%
    expect(screen.getByTestId('header-progress')).toHaveTextContent('50%');
  });
});
