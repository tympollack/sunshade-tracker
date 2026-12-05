import React, { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SprintViewContainer } from '@/components/views/SprintViewContainer';
import { SprintItemRow } from '@/components/SprintItemRow';
import { BulkActionsToolbar } from '@/components/BulkActionsToolbar';
import { DEFAULT_TABLE_COLUMN_KEYS } from '@/lib/row-columns';
import { ProjectSettings, WorkItem, HierarchyLevel, StatusDefinition } from '@/types/tracker';

const mockHierarchy: HierarchyLevel[] = [
  { type: 'story', label: 'Story', level: 1, color: '#38bdf8', allowed_parents: [] },
  { type: 'task', label: 'Task', level: 2, color: '#34d399', allowed_parents: ['story'] },
];

const mockStatuses: StatusDefinition[] = [
  { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
  { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
  { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
];

const mockSettings: ProjectSettings = {
  schema_version: '1.0',
  hierarchy: mockHierarchy,
  statuses: mockStatuses,
  custom_fields: ['story_points', 'sprint'],
};

const sprintItems: WorkItem[] = [
  {
    id: 'sp-item-1',
    tenant_id: 't1',
    project_id: 'p1',
    external_ref_id: 'TASK-SP-1',
    title: 'First sprint item',
    item_type: 'task',
    status: 'in_progress',
    order_index: 1000,
    metadata: { sprint: 'Sprint 2026-Q4', story_points: 3 },
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-01T00:00:00Z',
  },
  {
    id: 'sp-item-2',
    tenant_id: 't1',
    project_id: 'p1',
    external_ref_id: 'TASK-SP-2',
    title: 'Backlog item',
    item_type: 'task',
    status: 'not_started',
    order_index: 2000,
    metadata: { story_points: 2 },
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-01T00:00:00Z',
  },
];

describe('FEAT-TRK-REMOVE-PER-ROW-SPRINT-SELECTOR: Minimal Sprint Rows & Bulk Selection', () => {
  it('omits sprint from DEFAULT_TABLE_COLUMN_KEYS and never renders per-row sprint dropdowns in SprintViewContainer', () => {
    expect(DEFAULT_TABLE_COLUMN_KEYS).not.toContain('sprint');

    render(
      <SprintViewContainer
        items={sprintItems}
        projectSettings={mockSettings}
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
        effectiveSprintStatuses={['not_started', 'in_progress', 'complete']}
        setSprintSelectedStatuses={vi.fn()}
        levelFilterOptions={[]}
        effectiveSprintLevels={['story', 'task']}
        setSprintSelectedLevels={vi.fn()}
        sprintSortBy="order_index"
        setSprintSortBy={vi.fn()}
        setIsManageSprintsOpen={vi.fn()}
        visibleSprints={['Sprint 2026-Q4']}
        availableSprints={['Sprint 2026-Q4', 'Sprint 2027-Q1']}
        filterSprintItems={(list) => list}
        sprintComparator={(a, b) => a.order_index - b.order_index}
        selectedItemIds={new Set()}
        handleToggleSelectItem={vi.fn()}
        handleSelectAllInPool={vi.fn()}
        activeSprintPopover={null}
        setActiveSprintPopover={vi.fn()}
        setEditingItem={vi.fn()}
        getItemHierarchy={() => mockHierarchy}
        getItemStatuses={() => mockStatuses}
        deviations={[]}
        setFocusedDeviationId={vi.fn()}
        setIsReconciliationModalOpen={vi.fn()}
        isAllProjects={false}
        allProjects={[]}
        handleUpdateStatus={vi.fn()}
        handleUpdateAssignee={vi.fn()}
        handleUpdateItemSprint={vi.fn()}
        projectSlug="sunshade-tracker"
      />
    );

    expect(screen.queryByTestId('sprint-reassign-select-sp-item-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sprint-reassign-select-sp-item-2')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /move to another sprint/i })).not.toBeInTheDocument();
  });

  it('never renders an inline sprint <select> even if sprint column is explicitly configured', () => {
    render(
      <SprintItemRow
        item={sprintItems[0]}
        isSelected={false}
        onToggleSelect={vi.fn()}
        isImmutable={false}
        onEditItem={vi.fn()}
        getItemHierarchy={() => mockHierarchy}
        getItemStatuses={() => mockStatuses}
        availableSprints={['Sprint 2026-Q4', 'Sprint 2027-Q1']}
        currentSprintName="Sprint 2026-Q4"
        onUpdateSprint={vi.fn()}
        visibleColumns={[
          { key: 'sprint', label: 'Sprint', source: 'static', width: 'md', placement: 'right' },
        ]}
      />
    );

    expect(screen.queryByTestId('sprint-reassign-select-sp-item-1')).not.toBeInTheDocument();
    const cell = screen.getByTestId('row-cell-sprint-sp-item-1');
    expect(cell).toHaveTextContent('Sprint 2026-Q4');
    expect(cell.querySelector('select')).toBeNull();
  });

  it('preserves row checkboxes and multi-select bulk sprint reassignment workflow', () => {
    const onMoveToSprint = vi.fn();

    const Harness = () => {
      const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
      const toggleSelect = (id: string) => {
        setSelectedIds((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      };

      return (
        <>
          <SprintItemRow
            item={sprintItems[0]}
            isSelected={selectedIds.has('sp-item-1')}
            onToggleSelect={toggleSelect}
            isImmutable={false}
            onEditItem={vi.fn()}
            getItemHierarchy={() => mockHierarchy}
            getItemStatuses={() => mockStatuses}
            projectSettings={mockSettings}
          />
          {selectedIds.size > 0 && (
            <BulkActionsToolbar
              selectedCount={selectedIds.size}
              availableSprints={['Sprint 2026-Q4', 'Sprint 2027-Q1']}
              statuses={mockStatuses}
              onMoveToSprint={onMoveToSprint}
              onSetStatus={vi.fn()}
              onAssignMember={vi.fn()}
              onAdjustPoints={vi.fn()}
              onDeleteSelected={vi.fn()}
              onClearSelection={() => setSelectedIds(new Set())}
            />
          )}
        </>
      );
    };

    render(<Harness />);

    fireEvent.click(screen.getByTestId('sprint-item-checkbox-sp-item-1'));
    const bulkSelect = screen.getByTestId('bulk-move-sprint-select');
    fireEvent.change(bulkSelect, { target: { value: 'Sprint 2027-Q1' } });
    expect(onMoveToSprint).toHaveBeenCalledWith('Sprint 2027-Q1');
  });
});
