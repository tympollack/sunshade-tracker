import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import fs from 'fs';
import path from 'path';
import { LeftHandNavTree } from '@/components/navigation/LeftHandNavTree';
import { WorkItemModal } from '@/components/WorkItemModal';
import { ManageSprintsModal } from '@/components/ManageSprintsModal';
import { SprintPlanningView } from '@/components/sprint/SprintPlanningView';
import { ProjectSettings, SprintDefinition, WorkItem } from '@/types/tracker';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
}));

describe('FEAT-TRK-HIDE-COMPLETED-SPRINTS-GLOBAL: Hide Completed Sprints by Default Across Canvas, LHN & Modal', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  const sprints: SprintDefinition[] = [
    { id: 'sp-q1', name: 'Sprint 2026-Q1', status: 'completed', start_date: '2026-01-01', end_date: '2026-03-31' },
    { id: 'sp-q2', name: 'Sprint 2026-Q2', status: 'completed', start_date: '2026-04-01', end_date: '2026-06-30' },
    { id: 'sp-q3', name: 'Sprint 2026-Q3', status: 'active', is_current: true, start_date: '2026-07-01', end_date: '2026-09-30' },
    { id: 'sp-q4', name: 'Sprint 2026-Q4', status: 'planned', start_date: '2026-10-01', end_date: '2026-12-31' },
  ];

  const projects = [{ id: 'proj-1', slug: 'tracker', name: 'SunShade Tracker' }];

  const items: WorkItem[] = [
    {
      id: 'it-1',
      tenant_id: 't-1',
      project_id: 'proj-1',
      item_type: 'story',
      status: 'complete',
      title: 'Old Completed Item',
      order_index: 1000,
      metadata: { sprint: 'Sprint 2026-Q1', story_points: 3 },
      created_at: '',
      updated_at: '',
    },
    {
      id: 'it-2',
      tenant_id: 't-1',
      project_id: 'proj-1',
      item_type: 'story',
      status: 'in_progress',
      title: 'Current Active Item',
      order_index: 2000,
      metadata: { sprint: 'Sprint 2026-Q3', story_points: 5 },
      created_at: '',
      updated_at: '',
    },
  ];

  const settings: ProjectSettings = {
    schema_version: '1.0',
    hierarchy: [{ type: 'story', label: 'Story', level: 1, allowed_parents: [] }],
    statuses: [
      { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
      { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
      { id: 'complete', label: 'Complete', color: '#22c55e', order: 3 },
    ],
    custom_fields: [],
    sprint_settings: {
      sprints,
    },
  };

  it('hides completed sprints by default in LeftHandNavTree and reveals them via toggle', () => {
    render(
      <LeftHandNavTree
        items={items}
        projects={projects}
        sprints={sprints}
        tenantSlug="pym-energy"
        currentProjectSlug="tracker"
      />
    );

    expect(screen.queryByText('Sprint 2026-Q1')).not.toBeInTheDocument();
    expect(screen.queryByText('Sprint 2026-Q2')).not.toBeInTheDocument();
    expect(screen.getByText('Sprint 2026-Q3')).toBeInTheDocument();
    expect(screen.getByText('Sprint 2026-Q4')).toBeInTheDocument();

    const toggleBtn = screen.getByTestId('lhn-hide-completed-toggle');
    expect(toggleBtn).toHaveTextContent('Hidden (2)');

    fireEvent.click(toggleBtn);
    expect(screen.getByText('Sprint 2026-Q1')).toBeInTheDocument();
    expect(screen.getByText('Sprint 2026-Q2')).toBeInTheDocument();
    const completedPills = screen.getAllByText('Completed');
    expect(completedPills.length).toBeGreaterThanOrEqual(2);
    expect(completedPills[0].className).toContain('text-purple-300');
  });

  it('hides completed sprints by default in WorkItemModal sprint dropdown while keeping current item sprint', () => {
    const itemInQ4: WorkItem = {
      ...items[1],
      metadata: { sprint: 'Sprint 2026-Q4' },
    };

    render(
      <WorkItemModal
        item={itemInQ4}
        isOpen={true}
        onClose={vi.fn()}
        onSave={vi.fn()}
        onDelete={vi.fn()}
        projectSettings={settings}
        allItems={items}
        availableSprintDefs={sprints}
      />
    );

    const select = screen.getByTestId('item-sprint-select') as HTMLSelectElement;
    const optionValues = () => Array.from(select.options).map((o) => o.value);

    expect(optionValues()).not.toContain('Sprint 2026-Q1');
    expect(optionValues()).not.toContain('Sprint 2026-Q2');
    expect(optionValues()).toContain('Sprint 2026-Q3');
    expect(optionValues()).toContain('Sprint 2026-Q4');

    const toggleBtn = screen.getByTestId('modal-toggle-completed-sprints');
    expect(toggleBtn).toHaveTextContent('Show 2 completed');

    fireEvent.click(toggleBtn);
    expect(optionValues()).toContain('Sprint 2026-Q1');
    expect(optionValues()).toContain('Sprint 2026-Q2');
  });

  it('retains a completed sprint option in WorkItemModal when editing an item already assigned to that completed sprint', () => {
    render(
      <WorkItemModal
        item={items[0]} // assigned to completed Sprint 2026-Q1
        isOpen={true}
        onClose={vi.fn()}
        onSave={vi.fn()}
        onDelete={vi.fn()}
        projectSettings={settings}
        allItems={items}
        availableSprintDefs={sprints}
      />
    );

    const select = screen.getByTestId('item-sprint-select') as HTMLSelectElement;
    const optionValues = Array.from(select.options).map((o) => o.value);

    expect(optionValues).toContain('Sprint 2026-Q1'); // preserved because item is in it
    expect(optionValues).not.toContain('Sprint 2026-Q2'); // other completed sprint remains hidden
    expect(select.value).toBe('Sprint 2026-Q1');
  });

  it('hides completed sprints by default in ManageSprintsModal with toggle to reveal', () => {
    render(
      <ManageSprintsModal
        isOpen={true}
        onClose={vi.fn()}
        sprints={sprints}
        onSaveSprints={vi.fn()}
        items={items}
      />
    );

    expect(screen.queryByText('Sprint 2026-Q1')).not.toBeInTheDocument();
    expect(screen.queryByText('Sprint 2026-Q2')).not.toBeInTheDocument();
    expect(screen.getByText('Sprint 2026-Q3')).toBeInTheDocument();
    expect(screen.getByText('Sprint 2026-Q4')).toBeInTheDocument();

    const toggleBtn = screen.getByTestId('manage-sprints-hide-completed-toggle');
    expect(toggleBtn).toHaveTextContent('2 completed hidden');

    fireEvent.click(toggleBtn);
    expect(screen.getByText('Sprint 2026-Q1')).toBeInTheDocument();
    expect(screen.getByText('Sprint 2026-Q2')).toBeInTheDocument();
  });

  it('hides completed sprints by default in SprintPlanningView canvas fallback', () => {
    render(
      <SprintPlanningView
        items={items}
        pointMode="granular"
        onPointModeChange={vi.fn()}
        projectSettings={settings}
      />
    );

    expect(screen.queryByTestId('sprint-swimlane-Sprint 2026-Q1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sprint-swimlane-Sprint 2026-Q2')).not.toBeInTheDocument();
    expect(screen.getByTestId('sprint-swimlane-Sprint 2026-Q3')).toBeInTheDocument();
    expect(screen.getByTestId('sprint-swimlane-Sprint 2026-Q4')).toBeInTheDocument();
  });

  it('defaults hideCompletedSprints to true in ProjectWorkspaceView and wires it to LHN, Modals & BulkActionsToolbar', () => {
    const filePath = path.resolve(process.cwd(), 'src/components/views/ProjectWorkspaceView.tsx');
    const source = fs.readFileSync(filePath, 'utf-8');

    expect(source).toContain('setHideCompletedSprints(stored !== null ? stored === \'true\' : true);');
    expect(source).toContain('hideCompletedSprints={hideCompletedSprints}');
    expect(source).toContain('onToggleHideCompletedSprints={handleToggleHideCompletedSprints}');
    expect(source).toContain('availableSprints={visibleSprints}');
  });
});
