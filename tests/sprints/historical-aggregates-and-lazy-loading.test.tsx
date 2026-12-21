import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { SprintViewContainer } from '@/components/views/SprintViewContainer';
import { SprintDefinition, ProjectSettings } from '@/types/tracker';

describe('Historical Sprint Aggregates & Lazy-Loading (TRK-24)', () => {
  const sampleSettings: ProjectSettings = {
    schema_version: '1.0',
    hierarchy: [
      { type: 'story', label: 'Story', level: 1, allowed_parents: [] },
      { type: 'task', label: 'Task', level: 2, allowed_parents: ['story'] },
    ],
    statuses: [
      { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
      { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
      { id: 'complete', label: 'Complete', color: '#22c55e', order: 3 },
    ],
    custom_fields: [],
  };

  const completedSprintWithFrozenSummary: SprintDefinition = {
    id: 'sprint-2026-q2',
    name: 'Sprint 2026-Q2',
    status: 'completed',
    is_active: false,
    committed_points: 35,
    metadata: {
      summary: {
        total_tasks: 12,
        completed_tasks: 10,
        committed_points: 35,
        completed_points: 30,
        velocity: 30,
        closed_at: '2026-06-30T23:59:59.000Z',
      },
    },
  };

  it('renders points, total items, progress, and (Frozen) badge directly from summary without child items in state', () => {
    render(
      <SprintViewContainer
        items={[]} // Zero items loaded in memory (cold-partitioned)
        projectSettings={sampleSettings}
        isReadOnly={false}
        pointMode="granular"
        handlePointModeChange={vi.fn()}
        sprintViewMode="flat"
        setSprintViewMode={vi.fn()}
        handleToggleCollapseAllSprints={vi.fn()}
        collapsedSprints={new Set(['Sprint 2026-Q2'])}
        toggleSprintCollapse={vi.fn()}
        handleToggleHideCompletedSprints={vi.fn()}
        hideCompletedSprints={false}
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
        visibleSprints={['Sprint 2026-Q2']}
        availableSprints={['Sprint 2026-Q2']}
        availableSprintDefs={[completedSprintWithFrozenSummary]}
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
    );

    // Verify summary values rendered
    const pointsEl = screen.getByTestId('sprint-points-Sprint 2026-Q2');
    expect(pointsEl.textContent).toContain('12 items');
    expect(pointsEl.textContent).toContain('35 pts');
    expect(pointsEl.textContent).toContain('(Frozen)');

    // Verify (Frozen) badge
    expect(screen.getByTestId('sprint-frozen-badge-Sprint 2026-Q2')).toBeDefined();
  });

  it('renders on-demand load card when expanded and triggers onLazyLoadSprint when button is clicked', async () => {
    const onLazyLoadSprint = vi.fn().mockResolvedValue(undefined);

    render(
      <SprintViewContainer
        items={[]}
        projectSettings={sampleSettings}
        isReadOnly={false}
        pointMode="granular"
        handlePointModeChange={vi.fn()}
        sprintViewMode="flat"
        setSprintViewMode={vi.fn()}
        handleToggleCollapseAllSprints={vi.fn()}
        collapsedSprints={new Set()} // Expanded!
        toggleSprintCollapse={vi.fn()}
        handleToggleHideCompletedSprints={vi.fn()}
        hideCompletedSprints={false}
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
        visibleSprints={['Sprint 2026-Q2']}
        availableSprints={['Sprint 2026-Q2']}
        availableSprintDefs={[completedSprintWithFrozenSummary]}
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
        onLazyLoadSprint={onLazyLoadSprint}
      />
    );

    expect(screen.getByTestId('sprint-lazy-card-Sprint 2026-Q2')).toBeDefined();
    const loadBtn = screen.getByTestId('lazy-load-btn-Sprint 2026-Q2');
    expect(loadBtn.textContent).toContain('Load 12 Work Items');

    await act(async () => {
      fireEvent.click(loadBtn);
    });
    expect(onLazyLoadSprint).toHaveBeenCalledWith('sprint-2026-q2');
  });

  it('automatically triggers onLazyLoadSprint when expanding a collapsed historical sprint with no items in state', async () => {
    const onLazyLoadSprint = vi.fn().mockResolvedValue(undefined);
    const toggleSprintCollapse = vi.fn();

    render(
      <SprintViewContainer
        items={[]}
        projectSettings={sampleSettings}
        isReadOnly={false}
        pointMode="granular"
        handlePointModeChange={vi.fn()}
        sprintViewMode="flat"
        setSprintViewMode={vi.fn()}
        handleToggleCollapseAllSprints={vi.fn()}
        collapsedSprints={new Set(['Sprint 2026-Q2'])} // Initially collapsed
        toggleSprintCollapse={toggleSprintCollapse}
        handleToggleHideCompletedSprints={vi.fn()}
        hideCompletedSprints={false}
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
        visibleSprints={['Sprint 2026-Q2']}
        availableSprints={['Sprint 2026-Q2']}
        availableSprintDefs={[completedSprintWithFrozenSummary]}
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
        onLazyLoadSprint={onLazyLoadSprint}
      />
    );

    const collapseToggle = screen.getByTestId('collapse-toggle-Sprint 2026-Q2');
    await act(async () => {
      fireEvent.click(collapseToggle);
    });

    expect(toggleSprintCollapse).toHaveBeenCalledWith('Sprint 2026-Q2');
    expect(onLazyLoadSprint).toHaveBeenCalledWith('sprint-2026-q2');
  });

  it('shows cold-archive controls and loads remaining items for partial historical sprints without metadata.summary in All Projects mode', async () => {
    const onLazyLoadSprint = vi.fn().mockResolvedValue(undefined);
    const onLoadColdArchive = vi.fn().mockResolvedValue(undefined);
    const toggleSprintCollapse = vi.fn();

    const q3PartialItem: any = {
      id: 'item-q3-1',
      tenant_id: 't-1',
      project_id: 'proj-a',
      sprint_id: 'q3-proj-a',
      item_type: 'task',
      status: 'in_progress',
      title: 'Incomplete Q3 item',
      order_index: 1000,
      created_at: '2026-08-01T00:00:00.000Z',
      updated_at: '2026-08-01T00:00:00.000Z',
      metadata: { sprint: 'Sprint 2026-Q3', sprint_id: 'q3-proj-a', story_points: 2 },
    };

    const q3Defs: SprintDefinition[] = [
      { id: 'q3-proj-a', project_id: 'proj-a', name: 'Sprint 2026-Q3', status: 'completed', is_active: false },
      { id: 'q3-proj-b', project_id: 'proj-b', name: 'Sprint 2026-Q3', status: 'completed', is_active: false },
    ];

    const { rerender } = render(
      <SprintViewContainer
        items={[q3PartialItem]}
        projectSettings={sampleSettings}
        isReadOnly={false}
        pointMode="granular"
        handlePointModeChange={vi.fn()}
        sprintViewMode="flat"
        setSprintViewMode={vi.fn()}
        handleToggleCollapseAllSprints={vi.fn()}
        collapsedSprints={new Set(['Sprint 2026-Q3'])}
        toggleSprintCollapse={toggleSprintCollapse}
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
        visibleSprints={['Sprint 2026-Q3']}
        availableSprints={['Sprint 2026-Q3']}
        availableSprintDefs={q3Defs}
        allSprintDefs={q3Defs}
        filterSprintItems={(list) => list}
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
        allProjects={[
          { id: 'proj-a', slug: 'proj-a', name: 'Proj A' },
          { id: 'proj-b', slug: 'proj-b', name: 'Proj B' },
        ]}
        handleUpdateStatus={vi.fn()}
        handleUpdateItemSprint={vi.fn()}
        onLazyLoadSprint={onLazyLoadSprint}
        coldCount={42}
        onLoadColdArchive={onLoadColdArchive}
      />
    );

    // Top cold-archive banner is visible and works in Sprint Planning
    const topLoadBtn = screen.getByTestId('sprint-load-cold-archive-btn');
    expect(topLoadBtn.textContent).toContain('Load All Archived Items (42)');
    await act(async () => {
      fireEvent.click(topLoadBtn);
    });
    expect(onLoadColdArchive).toHaveBeenCalledTimes(1);

    // Expanding partial Sprint 2026-Q3 triggers portfolio-wide lazy load by sprint name
    await act(async () => {
      fireEvent.click(screen.getByTestId('collapse-toggle-Sprint 2026-Q3'));
    });
    expect(onLazyLoadSprint).toHaveBeenCalledWith('Sprint 2026-Q3');

    // Fresh expanded sprint with partial items and coldCount > 0 renders per-sprint Load button
    rerender(
      <SprintViewContainer
        items={[q3PartialItem]}
        projectSettings={sampleSettings}
        isReadOnly={false}
        pointMode="granular"
        handlePointModeChange={vi.fn()}
        sprintViewMode="flat"
        setSprintViewMode={vi.fn()}
        handleToggleCollapseAllSprints={vi.fn()}
        collapsedSprints={new Set()}
        toggleSprintCollapse={toggleSprintCollapse}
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
        availableSprints={['Sprint 2026-Q4']}
        availableSprintDefs={[
          { id: 'q4-proj-a', project_id: 'proj-a', name: 'Sprint 2026-Q4', status: 'completed', is_active: false },
        ]}
        allSprintDefs={[
          { id: 'q4-proj-a', project_id: 'proj-a', name: 'Sprint 2026-Q4', status: 'completed', is_active: false },
        ]}
        filterSprintItems={() => [q3PartialItem]}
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
        allProjects={[
          { id: 'proj-a', slug: 'proj-a', name: 'Proj A' },
          { id: 'proj-b', slug: 'proj-b', name: 'Proj B' },
        ]}
        handleUpdateStatus={vi.fn()}
        handleUpdateItemSprint={vi.fn()}
        onLazyLoadSprint={onLazyLoadSprint}
        coldCount={42}
        onLoadColdArchive={onLoadColdArchive}
      />
    );

    expect(screen.getByTestId('sprint-partial-lazy-banner-Sprint 2026-Q4')).toBeDefined();
    const partialLoadBtn = screen.getByTestId('lazy-load-btn-Sprint 2026-Q4');
    await act(async () => {
      fireEvent.click(partialLoadBtn);
    });
    expect(onLazyLoadSprint).toHaveBeenCalledWith('Sprint 2026-Q4');
  });

  it('deduplicates identical sprint summaries passed through both allSprintDefs and availableSprintDefs', async () => {
    const onLazyLoadSprint = vi.fn().mockResolvedValue(undefined);
    const toggleSprintCollapse = vi.fn();

    const sprintItems = Array.from({ length: 12 }, (_, idx) => ({
      id: `item-q2-${idx}`,
      tenant_id: 't-1',
      project_id: 'proj-a',
      sprint_id: 'sprint-2026-q2',
      item_type: 'task',
      status: 'complete',
      title: `Task ${idx + 1}`,
      order_index: (idx + 1) * 1000,
      created_at: '2026-06-01T00:00:00.000Z',
      updated_at: '2026-06-30T00:00:00.000Z',
      metadata: { sprint: 'Sprint 2026-Q2', sprint_id: 'sprint-2026-q2', story_points: 3 },
    })) as any[];

    const q2Def: SprintDefinition = {
      ...completedSprintWithFrozenSummary,
      project_id: 'proj-a',
    };

    render(
      <SprintViewContainer
        items={sprintItems}
        projectSettings={sampleSettings}
        isReadOnly={false}
        pointMode="granular"
        handlePointModeChange={vi.fn()}
        sprintViewMode="flat"
        setSprintViewMode={vi.fn()}
        handleToggleCollapseAllSprints={vi.fn()}
        collapsedSprints={new Set()} // Expanded with all 12 items loaded
        toggleSprintCollapse={toggleSprintCollapse}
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
        visibleSprints={['Sprint 2026-Q2']}
        availableSprints={['Sprint 2026-Q2']}
        availableSprintDefs={[q2Def]}
        allSprintDefs={[q2Def]}
        filterSprintItems={(list) => list}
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
        allProjects={[{ id: 'proj-a', slug: 'proj-a', name: 'Proj A' }]}
        handleUpdateStatus={vi.fn()}
        handleUpdateItemSprint={vi.fn()}
        onLazyLoadSprint={onLazyLoadSprint}
        coldCount={0}
      />
    );

    // Must count 12 items (not 24) and hide the partial lazy-load prompt + (Frozen) badge
    const pointsEl = screen.getByTestId('sprint-points-Sprint 2026-Q2');
    expect(pointsEl.textContent).toContain('12 items');
    expect(pointsEl.textContent).not.toContain('24 items');
    expect(screen.queryByTestId('sprint-frozen-badge-Sprint 2026-Q2')).toBeNull();
    expect(screen.queryByTestId('sprint-partial-lazy-banner-Sprint 2026-Q2')).toBeNull();
    expect(screen.queryByTestId('lazy-load-btn-Sprint 2026-Q2')).toBeNull();
  });

  it('reconciles a legacy settings sprint and its backfilled relational UUID copy in the same project while keeping distinct project sprints separate', () => {
    const legacyQ3Def: SprintDefinition = {
      id: 'q3-legacy',
      project_id: 'proj-a',
      name: 'Sprint 2026-Q3',
      status: 'completed',
      is_active: false,
      committed_points: 36,
      metadata: {
        summary: {
          total_tasks: 12,
          completed_tasks: 12,
          committed_points: 36,
          completed_points: 36,
          velocity: 36,
          closed_at: '2026-09-30T23:59:59.000Z',
        },
      },
    };

    const relationalQ3DefProjA: SprintDefinition = {
      ...legacyQ3Def,
      id: '11111111-1111-4111-8111-111111111111',
    };

    const relationalQ3DefProjB: SprintDefinition = {
      id: '22222222-2222-4222-8222-222222222222',
      project_id: 'proj-b',
      name: 'Sprint 2026-Q3',
      status: 'completed',
      is_active: false,
      committed_points: 20,
      metadata: {
        summary: {
          total_tasks: 8,
          completed_tasks: 8,
          committed_points: 20,
          completed_points: 20,
          velocity: 20,
          closed_at: '2026-09-30T23:59:59.000Z',
        },
      },
    };

    const projAItems = Array.from({ length: 12 }, (_, idx) => ({
      id: `item-q3-a-${idx}`,
      tenant_id: 't-1',
      project_id: 'proj-a',
      sprint_id: relationalQ3DefProjA.id,
      item_type: 'task',
      status: 'complete',
      title: `Proj A Task ${idx + 1}`,
      order_index: (idx + 1) * 1000,
      created_at: '2026-08-01T00:00:00.000Z',
      updated_at: '2026-09-30T00:00:00.000Z',
      metadata: { sprint: 'Sprint 2026-Q3', sprint_id: relationalQ3DefProjA.id, story_points: 3 },
    })) as any[];

    const singleProjSettings: ProjectSettings = {
      ...sampleSettings,
      sprint_settings: {
        // Legacy JSONB entry often omits project_id
        sprints: [{ ...legacyQ3Def, project_id: undefined }],
      },
    };

    const { rerender } = render(
      <SprintViewContainer
        items={projAItems}
        projectSettings={singleProjSettings}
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
        visibleSprints={['Sprint 2026-Q3']}
        availableSprints={['Sprint 2026-Q3']}
        availableSprintDefs={[relationalQ3DefProjA]}
        allSprintDefs={[legacyQ3Def, relationalQ3DefProjA]}
        filterSprintItems={(list) => list}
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
        isAllProjects={false}
        allProjects={[{ id: 'proj-a', slug: 'proj-a', name: 'Proj A' }]}
        projectSlug="proj-a"
        handleUpdateStatus={vi.fn()}
        handleUpdateItemSprint={vi.fn()}
        onLazyLoadSprint={vi.fn()}
        coldCount={0}
      />
    );

    // Single-project: legacy + relational UUID reconcile to 12 items (not 24 or 36)
    const singlePointsEl = screen.getByTestId('sprint-points-Sprint 2026-Q3');
    expect(singlePointsEl.textContent).toContain('12 items');
    expect(singlePointsEl.textContent).not.toContain('24 items');
    expect(screen.queryByTestId('sprint-partial-lazy-banner-Sprint 2026-Q3')).toBeNull();
    expect(screen.queryByTestId('lazy-load-btn-Sprint 2026-Q3')).toBeNull();

    // Portfolio mode: Proj A (legacy + UUID = 12) + Proj B (UUID = 8) => 20 total items
    rerender(
      <SprintViewContainer
        items={projAItems}
        projectSettings={singleProjSettings}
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
        visibleSprints={['Sprint 2026-Q3']}
        availableSprints={['Sprint 2026-Q3']}
        availableSprintDefs={[relationalQ3DefProjA, relationalQ3DefProjB]}
        allSprintDefs={[legacyQ3Def, relationalQ3DefProjA, relationalQ3DefProjB]}
        filterSprintItems={(list) => list}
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
        allProjects={[
          { id: 'proj-a', slug: 'proj-a', name: 'Proj A', settings: { ...sampleSettings, sprint_settings: { sprints: [{ ...legacyQ3Def, project_id: undefined }] } } },
          { id: 'proj-b', slug: 'proj-b', name: 'Proj B' },
        ]}
        handleUpdateStatus={vi.fn()}
        handleUpdateItemSprint={vi.fn()}
        onLazyLoadSprint={vi.fn()}
        coldCount={0}
      />
    );

    const portfolioPointsEl = screen.getByTestId('sprint-points-Sprint 2026-Q3');
    expect(portfolioPointsEl.textContent).toContain('20 items');
    expect(portfolioPointsEl.textContent).not.toContain('32 items');
    expect(screen.getByTestId('lazy-load-btn-Sprint 2026-Q3').textContent).toContain('Load 8 Archived Items');
  });

  it('deduplicates a settings-only UUID sprint passed both unscoped and project-scoped in All Projects mode', () => {
    const uuidId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const unscopedSettingsUuidSprint: SprintDefinition = {
      id: uuidId,
      name: 'Sprint 2026-Q1',
      status: 'completed',
      is_active: false,
      committed_points: 24,
      metadata: {
        summary: {
          total_tasks: 12,
          completed_tasks: 12,
          committed_points: 24,
          completed_points: 24,
          velocity: 24,
          closed_at: '2026-03-31T23:59:59.000Z',
        },
      },
    };
    const scopedSettingsUuidSprint: SprintDefinition = {
      ...unscopedSettingsUuidSprint,
      project_id: 'proj-a',
    };

    const loadedItems = Array.from({ length: 12 }, (_, idx) => ({
      id: `item-q1-a-${idx}`,
      tenant_id: 't-1',
      project_id: 'proj-a',
      sprint_id: uuidId,
      item_type: 'task',
      status: 'complete',
      title: `Q1 Task ${idx + 1}`,
      order_index: (idx + 1) * 1000,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-03-31T00:00:00.000Z',
      metadata: { sprint: 'Sprint 2026-Q1', sprint_id: uuidId, story_points: 2 },
    })) as any[];

    render(
      <SprintViewContainer
        items={loadedItems}
        projectSettings={{
          ...sampleSettings,
          sprint_settings: { sprints: [unscopedSettingsUuidSprint] },
        }}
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
        visibleSprints={['Sprint 2026-Q1']}
        availableSprints={['Sprint 2026-Q1']}
        availableSprintDefs={[unscopedSettingsUuidSprint]}
        allSprintDefs={[scopedSettingsUuidSprint]}
        filterSprintItems={(list) => list}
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
        allProjects={[
          {
            id: 'proj-a',
            slug: 'proj-a',
            name: 'Proj A',
            settings: {
              ...sampleSettings,
              sprint_settings: { sprints: [unscopedSettingsUuidSprint] },
            },
          },
        ]}
        handleUpdateStatus={vi.fn()}
        handleUpdateItemSprint={vi.fn()}
        onLazyLoadSprint={vi.fn()}
        coldCount={0}
      />
    );

    const pointsEl = screen.getByTestId('sprint-points-Sprint 2026-Q1');
    expect(pointsEl.textContent).toContain('12 items');
    expect(pointsEl.textContent).not.toContain('24 items');
    expect(screen.queryByTestId('sprint-frozen-badge-Sprint 2026-Q1')).toBeNull();
    expect(screen.queryByTestId('sprint-partial-lazy-banner-Sprint 2026-Q1')).toBeNull();
    expect(screen.queryByTestId('lazy-load-btn-Sprint 2026-Q1')).toBeNull();
  });

  it('BUG-TRK-COLD-STORAGE-BANNER-HIDE-COMPLETED: suppresses cold-archive disclaimer banner when hideCompletedSprints is true', () => {
    const baseProps = {
      items: [],
      projectSettings: sampleSettings,
      isReadOnly: false,
      pointMode: 'granular' as const,
      handlePointModeChange: vi.fn(),
      sprintViewMode: 'flat' as const,
      setSprintViewMode: vi.fn(),
      handleToggleCollapseAllSprints: vi.fn(),
      collapsedSprints: new Set<string>(),
      toggleSprintCollapse: vi.fn(),
      handleToggleHideCompletedSprints: vi.fn(),
      hiddenCompletedSprintsCount: 1,
      statusFilterOptions: [],
      effectiveSprintStatuses: ['not_started', 'in_progress', 'complete'],
      setSprintSelectedStatuses: vi.fn(),
      levelFilterOptions: [],
      effectiveSprintLevels: ['story', 'task'],
      setSprintSelectedLevels: vi.fn(),
      sprintSortBy: 'order_index' as const,
      setSprintSortBy: vi.fn(),
      setIsManageSprintsOpen: vi.fn(),
      visibleSprints: ['Sprint 2026-Q4'],
      availableSprints: ['Sprint 2026-Q4', 'Sprint 2026-Q1'],
      availableSprintDefs: [],
      allSprintDefs: [],
      filterSprintItems: (list: any[]) => list,
      sprintComparator: () => 0,
      selectedItemIds: new Set<string>(),
      handleToggleSelectItem: vi.fn(),
      handleSelectAllInPool: vi.fn(),
      activeSprintPopover: null,
      setActiveSprintPopover: vi.fn(),
      setEditingItem: vi.fn(),
      getItemHierarchy: () => sampleSettings.hierarchy,
      getItemStatuses: () => sampleSettings.statuses,
      deviations: [],
      setFocusedDeviationId: vi.fn(),
      setIsReconciliationModalOpen: vi.fn(),
      isAllProjects: false,
      allProjects: [],
      handleUpdateStatus: vi.fn(),
      handleUpdateItemSprint: vi.fn(),
      coldCount: 12,
      onLoadColdArchive: vi.fn(),
    };

    const { rerender } = render(
      <SprintViewContainer {...baseProps} hideCompletedSprints={true} />
    );
    expect(screen.queryByTestId('sprint-cold-archive-banner')).toBeNull();
    expect(screen.queryByTestId('sprint-load-cold-archive-btn')).toBeNull();

    rerender(
      <SprintViewContainer {...baseProps} hideCompletedSprints={false} />
    );
    expect(screen.getByTestId('sprint-cold-archive-banner')).toBeInTheDocument();
    expect(screen.getByTestId('sprint-load-cold-archive-btn').textContent).toContain(
      'Load All Archived Items (12)'
    );
  });

  it('PR-209 BUG_0005: offers backlog-specific cold-archive load control when completed sprints are hidden and coldBacklogCount > 0', () => {
    const onLoadColdArchive = vi.fn();
    const baseProps = {
      items: [],
      projectSettings: sampleSettings,
      isReadOnly: false,
      pointMode: 'granular' as const,
      handlePointModeChange: vi.fn(),
      sprintViewMode: 'flat' as const,
      setSprintViewMode: vi.fn(),
      handleToggleCollapseAllSprints: vi.fn(),
      collapsedSprints: new Set<string>(),
      toggleSprintCollapse: vi.fn(),
      handleToggleHideCompletedSprints: vi.fn(),
      hiddenCompletedSprintsCount: 1,
      statusFilterOptions: [],
      effectiveSprintStatuses: ['not_started', 'in_progress', 'complete'],
      setSprintSelectedStatuses: vi.fn(),
      levelFilterOptions: [],
      effectiveSprintLevels: ['story', 'task'],
      setSprintSelectedLevels: vi.fn(),
      sprintSortBy: 'order_index' as const,
      setSprintSortBy: vi.fn(),
      setIsManageSprintsOpen: vi.fn(),
      visibleSprints: ['Sprint 2026-Q4'],
      availableSprints: ['Sprint 2026-Q4', 'Sprint 2026-Q1'],
      availableSprintDefs: [],
      allSprintDefs: [],
      filterSprintItems: (list: any[]) => list,
      sprintComparator: () => 0,
      selectedItemIds: new Set<string>(),
      handleToggleSelectItem: vi.fn(),
      handleSelectAllInPool: vi.fn(),
      activeSprintPopover: null,
      setActiveSprintPopover: vi.fn(),
      setEditingItem: vi.fn(),
      getItemHierarchy: () => sampleSettings.hierarchy,
      getItemStatuses: () => sampleSettings.statuses,
      deviations: [],
      setFocusedDeviationId: vi.fn(),
      setIsReconciliationModalOpen: vi.fn(),
      isAllProjects: false,
      allProjects: [],
      handleUpdateStatus: vi.fn(),
      handleUpdateItemSprint: vi.fn(),
      coldCount: 12,
      coldBacklogCount: 2,
      onLoadColdArchive,
    };

    const { rerender } = render(
      <SprintViewContainer {...baseProps} hideCompletedSprints={true} />
    );
    // Top historical sprint disclaimer stays hidden
    expect(screen.queryByTestId('sprint-cold-archive-banner')).toBeNull();
    // Backlog-specific control remains available and clickable
    const backlogBtn = screen.getByTestId('backlog-load-cold-archive-btn');
    expect(backlogBtn.textContent).toContain('Load Archived Backlog Items (2)');
    fireEvent.click(backlogBtn);
    expect(onLoadColdArchive).toHaveBeenCalledTimes(1);

    // When completed sprints are shown, only the top banner renders (no duplicate)
    rerender(<SprintViewContainer {...baseProps} hideCompletedSprints={false} />);
    expect(screen.getByTestId('sprint-cold-archive-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('backlog-cold-archive-banner')).toBeNull();
  });
});
