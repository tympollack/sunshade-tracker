import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  compareSprints,
  sortSprintNames,
  getSprintStatusBadge,
  getEffectiveSprintStatus,
  mergeAndSortSprintDefinitions,
} from '@/lib/sprint-utils';
import { SprintDefinition, ProjectSettings, WorkItem } from '@/types/tracker';
import { SprintViewContainer } from '@/components/views/SprintViewContainer';
import { SprintHeader } from '@/components/sprint/SprintHeader';
import { ManageSprintsModal } from '@/components/ManageSprintsModal';
import { SprintInspectorDrawer } from '@/components/drawer/SprintInspectorDrawer';
import { LeftHandNavTree } from '@/components/navigation/LeftHandNavTree';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
}));

describe('BUG-TRK-SPRINT-UI-CONSISTENCY: Standardized Status Pills, Layout Alignment & Chronological Sorting', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  const sampleSettings: ProjectSettings = {
    schema_version: '1.0',
    hierarchy: [{ type: 'story', label: 'Story', level: 1, allowed_parents: [] }],
    statuses: [
      { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
      { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
      { id: 'complete', label: 'Complete', color: '#22c55e', order: 3 },
    ],
    custom_fields: [],
  };

  const sprintsWithRelationalTimestamps: SprintDefinition[] = [
    {
      id: 'sp-unplanned',
      name: 'Future Icebox',
      status: 'unplanned',
      started_at: '2027-02-01T00:00:00Z',
    },
    {
      id: 'sp-planned-late',
      name: 'Sprint 2027-Q1',
      status: 'planned',
      started_at: '2027-01-01T00:00:00Z',
      ends_at: '2027-03-31T00:00:00Z',
    },
    {
      id: 'sp-active',
      name: 'Sprint 2026-Q4',
      status: 'active',
      is_active: true,
      started_at: '2026-10-01T00:00:00Z',
      ends_at: '2026-12-31T00:00:00Z',
    },
    {
      id: 'sp-completed-late',
      name: 'Sprint 2026-Q3',
      status: 'completed',
      started_at: '2026-07-01T00:00:00Z',
      ends_at: '2026-09-30T00:00:00Z',
    },
    {
      id: 'sp-completed-early',
      name: 'Sprint 2026-Q2',
      status: 'completed',
      started_at: '2026-04-01T00:00:00Z',
      ends_at: '2026-06-30T00:00:00Z',
    },
  ];

  it('sorts sprints chronologically using started_at / ends_at relational timestamps and canonical status weights', () => {
    const names = sprintsWithRelationalTimestamps.map((s) => s.name);
    const sorted = sortSprintNames(names, sprintsWithRelationalTimestamps);

    expect(sorted).toEqual([
      'Sprint 2026-Q2', // completed, Apr 2026
      'Sprint 2026-Q3', // completed, Jul 2026
      'Sprint 2026-Q4', // active, Oct 2026
      'Sprint 2027-Q1', // planned, Jan 2027
      'Future Icebox',  // unplanned, Feb 2027
    ]);
  });

  it('orders same-status sprints chronologically even when names sort inversely alphabetically', () => {
    const defs: SprintDefinition[] = [
      { id: '1', name: 'Alpha Late', status: 'planned', started_at: '2027-03-01T00:00:00Z' },
      { id: '2', name: 'Zeta Early', status: 'planned', started_at: '2027-01-01T00:00:00Z' },
    ];
    expect(compareSprints(defs[0], defs[1])).toBeGreaterThan(0);
    expect(sortSprintNames(['Alpha Late', 'Zeta Early'], defs)).toEqual([
      'Zeta Early',
      'Alpha Late',
    ]);
  });

  it('merges relational and settings sprint definitions preserving timestamps and chronological order', () => {
    const settingsSprints: SprintDefinition[] = [
      { id: 's-q4', name: 'Sprint 2026-Q4', status: 'active' },
    ];
    const merged = mergeAndSortSprintDefinitions(
      settingsSprints,
      sprintsWithRelationalTimestamps
    );
    expect(merged.map((s) => s.name)).toEqual([
      'Sprint 2026-Q2',
      'Sprint 2026-Q3',
      'Sprint 2026-Q4',
      'Sprint 2027-Q1',
      'Future Icebox',
    ]);
  });

  it('resolves consistent status pill styling and labels for all 4 canonical statuses', () => {
    expect(getEffectiveSprintStatus({ status: undefined, is_active: true })).toBe('active');
    expect(getSprintStatusBadge('active')).toMatchObject({
      label: 'Active Sprint',
      shortLabel: 'Active',
      dotColor: 'bg-emerald-400',
    });
    expect(getSprintStatusBadge('completed')).toMatchObject({
      label: 'Completed Sprint',
      shortLabel: 'Completed',
      dotColor: 'bg-purple-400',
    });
    expect(getSprintStatusBadge('planned')).toMatchObject({
      label: 'Planned',
      shortLabel: 'Planned',
      dotColor: 'bg-blue-400',
    });
    expect(getSprintStatusBadge('unplanned')).toMatchObject({
      label: 'Unplanned',
      shortLabel: 'Unplanned',
      dotColor: 'bg-slate-400',
    });
  });

  it('renders standardized status pills and relational dates in SprintViewContainer matching SprintHeader', () => {
    render(
      <>
        <SprintViewContainer
          items={[]}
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
          effectiveSprintStatuses={[]}
          setSprintSelectedStatuses={vi.fn()}
          levelFilterOptions={[]}
          effectiveSprintLevels={[]}
          setSprintSelectedLevels={vi.fn()}
          sprintSortBy="order_index"
          setSprintSortBy={vi.fn()}
          setIsManageSprintsOpen={vi.fn()}
          visibleSprints={['Sprint 2026-Q4', 'Sprint 2026-Q3', 'Future Icebox']}
          availableSprints={['Sprint 2026-Q4', 'Sprint 2026-Q3', 'Future Icebox']}
          availableSprintDefs={sprintsWithRelationalTimestamps}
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
        <SprintHeader
          sprintName="Header Sprint"
          items={[]}
          sprintDef={{
            id: 'h1',
            name: 'Header Sprint',
            status: 'active',
            started_at: '2026-10-01T00:00:00Z',
            ends_at: '2026-12-31T00:00:00Z',
          }}
        />
      </>
    );

    expect(screen.getByTestId('sprint-status-badge-Sprint 2026-Q4')).toHaveTextContent('Active Sprint');
    expect(screen.getByTestId('sprint-status-badge-Sprint 2026-Q3')).toHaveTextContent('Completed Sprint');
    expect(screen.getByTestId('sprint-status-badge-Future Icebox')).toHaveTextContent('Unplanned');

    // Both SprintViewContainer and SprintHeader use whitespace-nowrap shrink-0 rounded-full
    const q4Badge = screen.getByTestId('sprint-status-badge-Sprint 2026-Q4');
    expect(q4Badge.className).toContain('rounded-full');
    expect(q4Badge.className).toContain('whitespace-nowrap');
    expect(q4Badge.className).toContain('shrink-0');
  });

  it('keeps uniform card padding (no first:pt-0 clipping) and renders dates in ManageSprintsModal', () => {
    render(
      <ManageSprintsModal
        isOpen={true}
        onClose={vi.fn()}
        sprints={sprintsWithRelationalTimestamps}
        onSaveSprints={vi.fn()}
        items={[]}
      />
    );

    const firstCardTitle = screen.getByText('Sprint 2026-Q4');
    const cardContainer = firstCardTitle.closest('.rounded-xl');
    expect(cardContainer).not.toBeNull();
    expect(cardContainer?.className).not.toContain('first:pt-0');
    expect(cardContainer?.className).toContain('p-3.5');
  });

  it('renders standardized status pill and unplanned option in SprintInspectorDrawer', () => {
    render(
      <SprintInspectorDrawer
        sprint={{ id: 's-1', name: 'Sprint Icebox', status: 'unplanned' }}
        isOpen={true}
        onClose={vi.fn()}
        onSave={vi.fn()}
        tenantSlug="pym-energy"
      />
    );

    expect(screen.getByRole('option', { name: 'Unplanned' })).toBeInTheDocument();
    const headerPill = screen.getByText('Unplanned', { selector: 'span' });
    expect(headerPill.className).toContain('rounded-full');
    expect(headerPill.className).toContain('bg-slate-500/20');
  });

  it('sorts LHN sprint nodes chronologically with purple completed and slate unplanned pills', () => {
    const items: WorkItem[] = [];
    render(
      <LeftHandNavTree
        items={items}
        projects={[{ id: 'p-1', slug: 'tracker', name: 'Tracker' }]}
        sprints={sprintsWithRelationalTimestamps}
        tenantSlug="pym-energy"
        currentProjectSlug="tracker"
      />
    );

    const treeItems = screen.getAllByRole('treeitem');
    const titles = treeItems.map((el) => el.textContent || '');
    // Verify chronological order in LHN (Active -> Planned -> Unplanned when completed hidden, or all sorted if shown)
    const activeIdx = titles.findIndex((t) => t.includes('Sprint 2026-Q4'));
    const plannedIdx = titles.findIndex((t) => t.includes('Sprint 2027-Q1'));
    const unplannedIdx = titles.findIndex((t) => t.includes('Future Icebox'));
    expect(activeIdx).toBeGreaterThanOrEqual(0);
    expect(plannedIdx).toBeGreaterThan(activeIdx);
    expect(unplannedIdx).toBeGreaterThan(plannedIdx);

    const unplannedPill = screen.getByText('Unplanned');
    expect(unplannedPill.className).toContain('rounded-full');
    expect(unplannedPill.className).toContain('bg-slate-500/20');
  });
});
