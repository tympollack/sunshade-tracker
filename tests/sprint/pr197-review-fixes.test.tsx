import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
  compareSprints,
  collectAvailableSprintNames,
  getSprintDateRangeValues,
} from '@/lib/sprint-utils';
import { SprintRelationalService } from '@/lib/services/sprintRelationalService';
import { supabaseAdmin } from '@/lib/db';
import { SprintViewContainer } from '@/components/views/SprintViewContainer';
import { LeftHandNavTree } from '@/components/navigation/LeftHandNavTree';
import { ManageSprintsModal } from '@/components/ManageSprintsModal';
import { ProjectSettings, SprintDefinition, WorkItem } from '@/types/tracker';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
}));

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
  },
}));

describe('PR #197 Devin Review Fixes (BUG_0001 - BUG_0006)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  const baseSettings: ProjectSettings = {
    schema_version: '1.0',
    hierarchy: [{ type: 'story', label: 'Story', level: 1, allowed_parents: [] }],
    statuses: [
      { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
      { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
      { id: 'complete', label: 'Complete', color: '#22c55e', order: 3 },
    ],
    custom_fields: [],
  };

  it('BUG_0001: portfolio lanes and LHN retain items and visibility when two projects share a sprint name', () => {
    const alphaSprint: SprintDefinition = {
      id: 'aaaa1111-1111-4111-8111-111111111111',
      project_id: 'proj-alpha',
      name: 'Sprint 12',
      status: 'completed',
    };
    const betaSprint: SprintDefinition = {
      id: 'bbbb2222-2222-4222-8222-222222222222',
      project_id: 'proj-beta',
      name: 'Sprint 12',
      status: 'active',
      is_active: true,
    };

    const items: WorkItem[] = [
      {
        id: 'item-alpha',
        tenant_id: 't1',
        project_id: 'proj-alpha',
        sprint_id: alphaSprint.id,
        title: 'Alpha Sprint 12 Story',
        item_type: 'story',
        status: 'complete',
        order_index: 1000,
        metadata: { sprint: 'Sprint 12', sprint_id: alphaSprint.id },
        created_at: '',
        updated_at: '',
      },
      {
        id: 'item-beta',
        tenant_id: 't1',
        project_id: 'proj-beta',
        sprint_id: betaSprint.id,
        title: 'Beta Sprint 12 Story',
        item_type: 'story',
        status: 'in_progress',
        order_index: 2000,
        metadata: { sprint: 'Sprint 12', sprint_id: betaSprint.id },
        created_at: '',
        updated_at: '',
      },
    ];

    render(
      <>
        <LeftHandNavTree
          items={items}
          projects={[
            { id: 'proj-alpha', slug: 'alpha', name: 'Alpha' },
            { id: 'proj-beta', slug: 'beta', name: 'Beta' },
          ]}
          sprints={[alphaSprint, betaSprint]}
          tenantSlug="pym-energy"
          currentProjectSlug="all"
        />
        <SprintViewContainer
          items={items}
          projectSettings={baseSettings}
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
          visibleSprints={['Sprint 12']}
          availableSprints={['Sprint 12']}
          // Deduplicated display definition retains only completed Alpha def:
          availableSprintDefs={[alphaSprint]}
          // Full project-scoped definitions include both Alpha and Beta:
          allSprintDefs={[alphaSprint, betaSprint]}
          filterSprintItems={(list) => list}
          sprintComparator={() => 0}
          selectedItemIds={new Set()}
          handleToggleSelectItem={vi.fn()}
          handleSelectAllInPool={vi.fn()}
          activeSprintPopover={null}
          setActiveSprintPopover={vi.fn()}
          setEditingItem={vi.fn()}
          getItemHierarchy={() => baseSettings.hierarchy}
          getItemStatuses={() => baseSettings.statuses}
          deviations={[]}
          setFocusedDeviationId={vi.fn()}
          setIsReconciliationModalOpen={vi.fn()}
          isAllProjects={true}
          allProjects={[
            { id: 'proj-alpha', slug: 'alpha', name: 'Alpha', settings: baseSettings },
            { id: 'proj-beta', slug: 'beta', name: 'Beta', settings: baseSettings },
          ]}
          handleUpdateStatus={vi.fn()}
          handleUpdateItemSprint={vi.fn()}
        />
      </>
    );

    // LHN keeps Sprint 12 visible because Beta is active
    expect(screen.getAllByText('Sprint 12').length).toBeGreaterThanOrEqual(2);
    // SprintViewContainer displays Active Sprint badge and BOTH items
    expect(screen.getByTestId('sprint-status-badge-Sprint 12')).toHaveTextContent('Active Sprint');
    const lane = screen.getByTestId('sprint-swimlane-Sprint 12');
    expect(lane.textContent).toContain('Alpha Sprint 12 Story');
    expect(lane.textContent).toContain('Beta Sprint 12 Story');
  });

  it('BUG_0002: includes workspace-wide sprints in project listSprints and retains workspace sprint items on project canvas', async () => {
    const mockOrder = vi.fn().mockResolvedValue({ data: [], error: null });
    const mockOr = vi.fn().mockReturnValue({ order: mockOrder });
    const mockEqTenant = vi.fn().mockReturnValue({ or: mockOr });
    (supabaseAdmin.from as any).mockReturnValue({
      select: vi.fn().mockReturnValue({ eq: mockEqTenant }),
    });

    await SprintRelationalService.listSprints('tenant-1', {
      projectId: 'proj-1',
      includeWorkspace: true,
    });
    expect(mockOr).toHaveBeenCalledWith('project_id.eq.proj-1,project_id.is.null');

    const workspaceSprintUuid = 'cccc3333-3333-4333-8333-333333333333';
    const itemInWorkspaceSprint: WorkItem = {
      id: 'item-ws',
      tenant_id: 't1',
      project_id: 'proj-1',
      sprint_id: workspaceSprintUuid,
      title: 'Workspace Release Prep Story',
      item_type: 'story',
      status: 'in_progress',
      order_index: 1000,
      metadata: { sprint: 'Release Prep' },
      created_at: '',
      updated_at: '',
    };

    // Even when only a synthesized definition exists in availableSprintDefs, the item renders in its lane
    render(
      <SprintViewContainer
        items={[itemInWorkspaceSprint]}
        projectSettings={baseSettings}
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
        visibleSprints={['Release Prep']}
        availableSprints={['Release Prep']}
        availableSprintDefs={[{ id: 'Release Prep', name: 'Release Prep', status: 'planned' }]}
        filterSprintItems={(list) => list}
        sprintComparator={() => 0}
        selectedItemIds={new Set()}
        handleToggleSelectItem={vi.fn()}
        handleSelectAllInPool={vi.fn()}
        activeSprintPopover={null}
        setActiveSprintPopover={vi.fn()}
        setEditingItem={vi.fn()}
        getItemHierarchy={() => baseSettings.hierarchy}
        getItemStatuses={() => baseSettings.statuses}
        deviations={[]}
        setFocusedDeviationId={vi.fn()}
        setIsReconciliationModalOpen={vi.fn()}
        isAllProjects={false}
        allProjects={[]}
        handleUpdateStatus={vi.fn()}
        handleUpdateItemSprint={vi.fn()}
      />
    );

    const releaseLane = screen.getByTestId('sprint-swimlane-Release Prep');
    expect(releaseLane.textContent).toContain('Workspace Release Prep Story');
  });

  it('BUG_0003: renders a configured sprint literally named "Unplanned" separately from legacy backlog items', () => {
    const unplannedSprintDef: SprintDefinition = {
      id: 'dddd4444-4444-4444-8444-444444444444',
      project_id: 'proj-1',
      name: 'Unplanned',
      status: 'unplanned',
    };

    const assignedToRealUnplanned: WorkItem = {
      id: 'it-real-unplanned',
      tenant_id: 't1',
      project_id: 'proj-1',
      sprint_id: unplannedSprintDef.id,
      title: 'Assigned To Real Unplanned Sprint',
      item_type: 'story',
      status: 'not_started',
      order_index: 1000,
      metadata: { sprint: 'Unplanned', sprint_id: unplannedSprintDef.id },
      created_at: '',
      updated_at: '',
    };

    const legacyBacklogItem: WorkItem = {
      id: 'it-legacy-backlog',
      tenant_id: 't1',
      project_id: 'proj-1',
      sprint_id: null,
      title: 'Legacy Backlog Story',
      item_type: 'story',
      status: 'not_started',
      order_index: 2000,
      metadata: { sprint: 'unplanned' },
      created_at: '',
      updated_at: '',
    };

    const available = collectAvailableSprintNames({
      dbSprints: [unplannedSprintDef],
      settingsSprints: [],
      items: [assignedToRealUnplanned, legacyBacklogItem],
      isAllProjects: false,
      currentProjectId: 'proj-1',
    });
    expect(available).toContain('Unplanned');

    render(
      <SprintViewContainer
        items={[assignedToRealUnplanned, legacyBacklogItem]}
        projectSettings={baseSettings}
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
        availableSprintDefs={[unplannedSprintDef]}
        allSprintDefs={[unplannedSprintDef]}
        filterSprintItems={(list) => list}
        sprintComparator={() => 0}
        selectedItemIds={new Set()}
        handleToggleSelectItem={vi.fn()}
        handleSelectAllInPool={vi.fn()}
        activeSprintPopover={null}
        setActiveSprintPopover={vi.fn()}
        setEditingItem={vi.fn()}
        getItemHierarchy={() => baseSettings.hierarchy}
        getItemStatuses={() => baseSettings.statuses}
        deviations={[]}
        setFocusedDeviationId={vi.fn()}
        setIsReconciliationModalOpen={vi.fn()}
        isAllProjects={false}
        allProjects={[]}
        handleUpdateStatus={vi.fn()}
        handleUpdateItemSprint={vi.fn()}
      />
    );

    const realLane = screen.getByTestId('sprint-swimlane-Unplanned');
    expect(realLane.textContent).toContain('Assigned To Real Unplanned Sprint');
    expect(realLane.textContent).not.toContain('Legacy Backlog Story');

    const backlogLane = screen.getByTestId('backlog-swimlane');
    expect(backlogLane.textContent).toContain('Legacy Backlog Story');
    expect(backlogLane.textContent).not.toContain('Assigned To Real Unplanned Sprint');
  });

  it('BUG_0004: toggling completed-sprint visibility in ManageSprintsModal does not discard unsaved edits or close form', async () => {
    const initialSprints: SprintDefinition[] = [
      { id: 's-comp', name: 'Sprint Old', status: 'completed' },
      { id: 's-plan', name: 'Sprint Next', status: 'planned', goal: 'Initial Goal' },
    ];
    const onSaveSprints = vi.fn().mockResolvedValue(undefined);

    const Harness: React.FC = () => {
      const [hideCompleted, setHideCompleted] = React.useState(true);
      return (
        <ManageSprintsModal
          isOpen={true}
          onClose={vi.fn()}
          sprints={initialSprints}
          onSaveSprints={onSaveSprints}
          items={[]}
          hideCompletedSprints={hideCompleted}
          onToggleHideCompletedSprints={() => setHideCompleted((v) => !v)}
        />
      );
    };

    render(<Harness />);

    // Open edit form and stage a goal update, then commit to draft list
    fireEvent.click(screen.getByRole('button', { name: 'Edit Sprint Next' }));
    fireEvent.change(screen.getByTestId('sprint-form-goal-input'), {
      target: { value: 'Updated Draft Goal' },
    });
    fireEvent.click(screen.getByTestId('save-sprint-form-btn'));
    expect(screen.getByText('"Updated Draft Goal"')).toBeInTheDocument();

    // Open form again and toggle visibility while editing
    fireEvent.click(screen.getByRole('button', { name: 'Edit Sprint Next' }));
    fireEvent.click(screen.getByTestId('manage-sprints-hide-completed-toggle'));

    // Completed sprint appears, edit form stays open, and staged draft goal is preserved!
    expect(screen.getByText('Sprint Old')).toBeInTheDocument();
    expect(screen.getByTestId('sprint-form-goal-input')).toBeInTheDocument();
    expect(screen.getByText('"Updated Draft Goal"')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('save-sprint-form-btn'));
    fireEvent.click(screen.getByTestId('save-all-sprints-btn'));

    await waitFor(() => {
      expect(onSaveSprints).toHaveBeenCalledTimes(1);
    });
    const saved = onSaveSprints.mock.calls[0][0] as SprintDefinition[];
    expect(saved.find((s) => s.id === 's-plan')?.goal).toBe('Updated Draft Goal');
  });

  it('BUG_0005: clearing sprint dates in ManageSprintsModal clears both date and timestamp fields so cleared dates do not return', async () => {
    const sprintWithTimestamps: SprintDefinition = {
      id: 's-dates',
      name: 'Sprint Dated',
      status: 'planned',
      start_date: '2026-01-01',
      end_date: '2026-01-12',
      started_at: '2026-01-01T00:00:00.000Z',
      ends_at: '2026-01-12T00:00:00.000Z',
    };

    let savedSprints: SprintDefinition[] = [sprintWithTimestamps];
    const onSaveSprints = vi.fn().mockImplementation(async (next: SprintDefinition[]) => {
      savedSprints = next;
    });

    const { rerender } = render(
      <ManageSprintsModal
        isOpen={true}
        onClose={vi.fn()}
        sprints={savedSprints}
        onSaveSprints={onSaveSprints}
        items={[]}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Edit Sprint Dated' }));
    expect(screen.getByTestId('sprint-form-end-date-input')).toHaveValue('2026-01-12');

    // Clear End Date
    fireEvent.change(screen.getByTestId('sprint-form-end-date-input'), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByTestId('save-sprint-form-btn'));
    fireEvent.click(screen.getByTestId('save-all-sprints-btn'));

    await waitFor(() => {
      expect(onSaveSprints).toHaveBeenCalledTimes(1);
    });

    expect(savedSprints[0].end_date).toBeNull();
    expect(savedSprints[0].ends_at).toBeNull();
    expect(getSprintDateRangeValues(savedSprints[0]).endDate).toBeNull();

    // Reopen ManageSprintsModal with saved result and verify End Date stays cleared
    rerender(
      <ManageSprintsModal
        isOpen={true}
        onClose={vi.fn()}
        sprints={savedSprints}
        onSaveSprints={onSaveSprints}
        items={[]}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit Sprint Dated' }));
    expect(screen.getByTestId('sprint-form-end-date-input')).toHaveValue('');
  });

  it('BUG_0006: compareSprints maintains strict transitive ordering across all permutations when end dates are missing', () => {
    const alpha: SprintDefinition = {
      id: 'a',
      name: 'Alpha',
      status: 'planned',
      start_date: '2026-02-01',
      end_date: '2026-03-31',
    };
    const bravo: SprintDefinition = {
      id: 'b',
      name: 'Bravo',
      status: 'planned',
      start_date: '2026-02-01',
      end_date: null,
    };
    const charlie: SprintDefinition = {
      id: 'c',
      name: 'Charlie',
      status: 'planned',
      start_date: '2026-02-01',
      end_date: '2026-03-01',
    };

    const permutations = [
      [alpha, bravo, charlie],
      [alpha, charlie, bravo],
      [bravo, alpha, charlie],
      [bravo, charlie, alpha],
      [charlie, alpha, bravo],
      [charlie, bravo, alpha],
    ];

    for (const perm of permutations) {
      const sorted = [...perm].sort((x, y) => compareSprints(x, y));
      expect(sorted.map((s) => s.name)).toEqual(['Charlie', 'Alpha', 'Bravo']);
    }
  });
});
