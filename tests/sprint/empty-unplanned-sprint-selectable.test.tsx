import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { collectAvailableSprintNames } from '@/lib/sprint-utils';
import { getDefaultCollapsedSprintNames } from '@/lib/tree-collapse';
import { resolveTargetSprint } from '@/lib/sprint-resolver';
import { validateSprintMoveIntake } from '@/lib/sprint-move-plan';
import { BulkActionsToolbar } from '@/components/BulkActionsToolbar';
import { WorkItemModal } from '@/components/WorkItemModal';
import { WorkItemInspectorDrawer } from '@/components/drawer/WorkItemInspectorDrawer';
import { SprintViewContainer } from '@/components/views/SprintViewContainer';
import { LeftHandNavTree } from '@/components/navigation/LeftHandNavTree';
import { ProjectSettings, SprintDefinition, WorkItem } from '@/types/tracker';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
}));

describe('BUG-TRK-EMPTY-UNPLANNED-SPRINT-SELECTABLE: Allow Selecting Empty (0-Item) & Unplanned Sprints as Move Destinations', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  const dbSprints: SprintDefinition[] = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      project_id: 'proj-1',
      name: 'Sprint 2026-Q4',
      status: 'active',
      is_active: true,
      started_at: '2026-10-01T00:00:00Z',
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      project_id: 'proj-1',
      name: 'Sprint 2027-Q1 (Empty Planned)',
      status: 'planned',
      started_at: '2027-01-01T00:00:00Z',
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      project_id: 'proj-1',
      name: 'Icebox Q2 (Empty Unplanned)',
      status: 'unplanned',
      started_at: '2027-04-01T00:00:00Z',
    },
    {
      id: '44444444-4444-4444-8444-444444444444',
      project_id: 'proj-2',
      name: 'Other Project Unplanned',
      status: 'unplanned',
    },
  ];

  const settingsSprints: SprintDefinition[] = [
    {
      id: 'settings-unplanned-1',
      name: 'Settings Unplanned Sprint',
      status: 'unplanned',
    },
  ];

  const mockItems: WorkItem[] = [
    {
      id: 'item-1',
      tenant_id: 't-1',
      project_id: 'proj-1',
      title: 'Item in Q4',
      item_type: 'story',
      status: 'in_progress',
      order_index: 1000,
      metadata: { sprint: 'Sprint 2026-Q4', story_points: 5 },
      created_at: '',
      updated_at: '',
    },
    {
      id: 'item-backlog',
      tenant_id: 't-1',
      project_id: 'proj-1',
      title: 'Backlog Item',
      item_type: 'task',
      status: 'not_started',
      order_index: 2000,
      metadata: { sprint: 'unplanned' },
      created_at: '',
      updated_at: '',
    },
  ];

  const sampleSettings: ProjectSettings = {
    schema_version: '1.0',
    hierarchy: [{ type: 'story', label: 'Story', level: 1, allowed_parents: [] }],
    statuses: [
      { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
      { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
      { id: 'complete', label: 'Complete', color: '#22c55e', order: 3 },
    ],
    custom_fields: [],
    sprint_settings: {
      sprints: settingsSprints,
    },
  };

  it('collectAvailableSprintNames includes empty (0-item) planned & unplanned sprints while isolating other projects', () => {
    const names = collectAvailableSprintNames({
      dbSprints,
      settingsSprints,
      items: mockItems,
      isAllProjects: false,
      currentProjectId: 'proj-1',
    });

    expect(names).toContain('Sprint 2026-Q4');
    expect(names).toContain('Sprint 2027-Q1 (Empty Planned)');
    expect(names).toContain('Icebox Q2 (Empty Unplanned)');
    expect(names).toContain('Settings Unplanned Sprint');
    expect(names).not.toContain('Other Project Unplanned');
    expect(names).not.toContain('unplanned');

    // Completed set must NOT exclude unplanned or planned empty sprints
    const completedSet = getDefaultCollapsedSprintNames(names, [...dbSprints, ...settingsSprints], {
      isAllProjects: false,
      items: mockItems,
    });
    expect(completedSet.has('Icebox Q2 (Empty Unplanned)')).toBe(false);
    expect(completedSet.has('Sprint 2027-Q1 (Empty Planned)')).toBe(false);
    expect(completedSet.has('Settings Unplanned Sprint')).toBe(false);
  });

  it('allows selecting empty (0-item) and unplanned sprints in BulkActionsToolbar Move Sprint dropdown', () => {
    const onMoveToSprint = vi.fn();
    const available = collectAvailableSprintNames({
      dbSprints,
      settingsSprints,
      items: mockItems,
      isAllProjects: false,
      currentProjectId: 'proj-1',
    });

    render(
      <BulkActionsToolbar
        selectedCount={1}
        availableSprints={available}
        statuses={sampleSettings.statuses}
        onMoveToSprint={onMoveToSprint}
        onSetStatus={vi.fn()}
        onAssignMember={vi.fn()}
        onAdjustPoints={vi.fn()}
        onDeleteSelected={vi.fn()}
        onClearSelection={vi.fn()}
      />
    );

    const select = screen.getByTestId('bulk-move-sprint-select') as HTMLSelectElement;
    const optionValues = Array.from(select.options).map((o) => o.value);

    expect(optionValues).toContain('Sprint 2027-Q1 (Empty Planned)');
    expect(optionValues).toContain('Icebox Q2 (Empty Unplanned)');
    expect(optionValues).toContain('Settings Unplanned Sprint');

    fireEvent.change(select, { target: { value: 'Icebox Q2 (Empty Unplanned)' } });
    expect(onMoveToSprint).toHaveBeenCalledWith('Icebox Q2 (Empty Unplanned)');
  });

  it('renders empty and unplanned sprints in WorkItemModal and WorkItemInspectorDrawer sprint selectors', () => {
    const available = collectAvailableSprintNames({
      dbSprints,
      settingsSprints,
      items: mockItems,
      isAllProjects: false,
      currentProjectId: 'proj-1',
    });

    const { unmount } = render(
      <WorkItemModal
        item={mockItems[1]}
        isOpen={true}
        onClose={vi.fn()}
        onSave={vi.fn()}
        onDelete={vi.fn()}
        projectSettings={sampleSettings}
        allItems={mockItems}
        availableSprintDefs={dbSprints}
      />
    );

    const modalSelect = screen.getByTestId('item-sprint-select') as HTMLSelectElement;
    const modalOptions = Array.from(modalSelect.options).map((o) => o.value);
    expect(modalOptions).toContain('Sprint 2027-Q1 (Empty Planned)');
    expect(modalOptions).toContain('Icebox Q2 (Empty Unplanned)');
    expect(modalOptions).toContain('Settings Unplanned Sprint');
    unmount();

    const onUpdateItem = vi.fn().mockResolvedValue(undefined);
    render(
      <WorkItemInspectorDrawer
        item={mockItems[1]}
        isOpen={true}
        onClose={vi.fn()}
        onUpdateItem={onUpdateItem}
        availableStatuses={sampleSettings.statuses}
        availableSprints={available}
        allItems={mockItems}
        tenantSlug="pym-energy"
        projectSlug="tracker"
        projectSettings={sampleSettings}
      />
    );

    const drawerSelect = screen.getByLabelText('Sprint') as HTMLSelectElement;
    const drawerOptions = Array.from(drawerSelect.options).map((o) => o.value);
    expect(drawerOptions).toContain('Icebox Q2 (Empty Unplanned)');
    fireEvent.change(drawerSelect, { target: { value: 'Icebox Q2 (Empty Unplanned)' } });
    expect(onUpdateItem).toHaveBeenCalledWith(
      'item-backlog',
      expect.objectContaining({
        metadata: expect.objectContaining({ sprint: 'Icebox Q2 (Empty Unplanned)' }),
      })
    );
  });

  it('validates and resolves moves into empty unplanned sprints cleanly without guardrail rejection', () => {
    const resolved = resolveTargetSprint({
      targetSprintName: 'Icebox Q2 (Empty Unplanned)',
      targetProjectId: 'proj-1',
      dbSprints,
      projectSettings: sampleSettings,
      isAllProjects: false,
      currentProjectId: 'proj-1',
    });

    expect(resolved.targetSprintId).toBe('33333333-3333-4333-8333-333333333333');
    expect(resolved.isTargetActive).toBe(false);

    const validation = validateSprintMoveIntake({
      itemsToMove: [mockItems[1]],
      allItems: mockItems,
      targetSprintName: 'Icebox Q2 (Empty Unplanned)',
      resolveTargetSprint: (name, pId) =>
        resolveTargetSprint({
          targetSprintName: name,
          targetProjectId: pId,
          dbSprints,
          projectSettings: sampleSettings,
          isAllProjects: false,
          currentProjectId: 'proj-1',
        }),
      getProjectSettings: () => sampleSettings,
    });

    expect(validation.ok).toBe(true);
  });

  it('displays empty and unplanned sprints in SprintViewContainer and LeftHandNavTree, and assigns items moved by sprint_id', () => {
    const itemMovedById: WorkItem = {
      ...mockItems[1],
      sprint_id: '33333333-3333-4333-8333-333333333333',
      metadata: { sprint: 'Icebox Q2 (Empty Unplanned)' },
    };

    const available = collectAvailableSprintNames({
      dbSprints,
      settingsSprints,
      items: [mockItems[0], itemMovedById],
      isAllProjects: false,
      currentProjectId: 'proj-1',
    });

    render(
      <>
        <LeftHandNavTree
          items={[mockItems[0], itemMovedById]}
          projects={[{ id: 'proj-1', slug: 'tracker', name: 'Tracker' }]}
          sprints={dbSprints.filter((s) => s.project_id === 'proj-1')}
          tenantSlug="pym-energy"
          currentProjectSlug="tracker"
        />
        <SprintViewContainer
          items={[mockItems[0], itemMovedById]}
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
          hideCompletedSprints={true}
          hiddenCompletedSprintsCount={0}
          statusFilterOptions={[]}
          effectiveSprintStatuses={[]}
          setSprintSelectedStatuses={vi.fn()}
          levelFilterOptions={[]}
          effectiveSprintLevels={[]}
          setSprintSelectedLevels={vi.fn()}
          sprintSortBy="order_index"
          setSprintSortBy={vi.fn()}
          setIsManageSprintsOpen={vi.fn()}
          visibleSprints={available}
          availableSprints={available}
          availableSprintDefs={dbSprints}
          filterSprintItems={(list) => list}
          sprintComparator={() => 0}
          selectedItemIds={new Set()}
          handleToggleSelectItem={vi.fn()}
          handleSelectAllInPool={vi.fn()}
          activeSprintPopover={null}
          setActiveSprintPopover={vi.fn()}
          setEditingItem={vi.fn()}
          getItemHierarchy={() => []}
          getItemStatuses={() => []}
          deviations={[]}
          setFocusedDeviationId={vi.fn()}
          setIsReconciliationModalOpen={vi.fn()}
          isAllProjects={false}
          allProjects={[]}
          handleUpdateStatus={vi.fn()}
          handleUpdateItemSprint={vi.fn()}
        />
      </>
    );

    // Empty planned sprint swimlane is rendered
    expect(screen.getByTestId('sprint-swimlane-Sprint 2027-Q1 (Empty Planned)')).toBeInTheDocument();
    // Unplanned sprint swimlane is rendered with moved item
    const iceboxLane = screen.getByTestId('sprint-swimlane-Icebox Q2 (Empty Unplanned)');
    expect(iceboxLane).toBeInTheDocument();
    expect(iceboxLane.textContent).toContain('Backlog Item');
    // Unplanned backlog no longer holds the moved item
    const backlogLane = screen.getByTestId('backlog-swimlane');
    expect(backlogLane.textContent).not.toContain('Backlog Item');
  });
});
