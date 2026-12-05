import { describe, it, expect } from 'vitest';
import {
  expandMutableSprintMoveItems,
  validateSprintMoveIntake,
} from '@/lib/sprint-move-plan';
import { ProjectSettings, SprintDefinition, WorkItem } from '@/types/tracker';

const baseSettings: ProjectSettings = {
  schema_version: '1.0',
  hierarchy: [
    { type: 'story', label: 'Story', level: 1, allowed_parents: [] },
    { type: 'task', label: 'Task', level: 2, allowed_parents: ['story'] },
  ],
  statuses: [
    { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
    { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
    { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
  ],
  custom_fields: ['story_points', 'sprint'],
  sprint_metrics: {
    enforce_zero_sum: true,
    lock_estimates_in_active_sprint: false,
    unstarted_statuses: ['not_started'],
    in_progress_statuses: ['in_progress'],
    completed_statuses: ['complete'],
  },
  sprint_settings: {
    sprints: [
      {
        id: 'sprint-active',
        name: 'Sprint 2026-Q4',
        status: 'active',
        is_current: true,
        committed_points: 10,
      },
      {
        id: 'sprint-planned',
        name: 'Sprint 2027-Q1',
        status: 'planned',
        committed_points: 20,
      },
      {
        id: 'sprint-closed',
        name: 'Sprint 2026-Q3',
        status: 'completed',
      },
    ],
  },
};

function makeItem(overrides: Partial<WorkItem>): WorkItem {
  return {
    id: 'item-1',
    tenant_id: 't1',
    project_id: 'p1',
    title: 'Work item',
    item_type: 'task',
    status: 'not_started',
    order_index: 1000,
    metadata: {},
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-01T00:00:00Z',
    ...overrides,
  };
}

describe('PR #180 Review Fixes: Sprint Move Descendant Cascade & Capacity Validation', () => {
  it('expands a parent story selected in flat view to include its mutable child tasks without stranding them', () => {
    const parentStory = makeItem({
      id: 'story-1',
      item_type: 'story',
      title: 'Parent Story in Backlog',
      metadata: { story_points: 5 },
    });
    const childTask1 = makeItem({
      id: 'task-1',
      parent_id: 'story-1',
      item_type: 'task',
      title: 'Child Task 1',
      metadata: { story_points: 2 },
    });
    const childTask2 = makeItem({
      id: 'task-2',
      parent_id: 'story-1',
      item_type: 'task',
      title: 'Child Task 2',
      metadata: { story_points: 3 },
    });
    const lockedChild = makeItem({
      id: 'task-locked',
      parent_id: 'story-1',
      item_type: 'task',
      status: 'complete',
      title: 'Locked Child',
      metadata: { sprint: 'Sprint 2026-Q3', story_points: 1 },
    });
    const unrelatedItem = makeItem({
      id: 'task-unrelated',
      item_type: 'task',
      title: 'Unrelated Task',
    });

    const allItems = [parentStory, childTask1, childTask2, lockedChild, unrelatedItem];
    const expanded = expandMutableSprintMoveItems(
      [parentStory],
      allItems,
      () => baseSettings,
      baseSettings.sprint_settings?.sprints
    );

    expect(expanded.map((i) => i.id)).toEqual(['story-1', 'task-1', 'task-2']);
  });

  it('rejects active sprint intake with SCOPE_OVERFLOW and ejection details when active sprint is at capacity', () => {
    const existingActive1 = makeItem({
      id: 'active-1',
      status: 'in_progress',
      metadata: { sprint: 'Sprint 2026-Q4', story_points: 7 },
    });
    const existingActiveUnstarted = makeItem({
      id: 'active-2',
      status: 'not_started',
      metadata: { sprint: 'Sprint 2026-Q4', story_points: 3 },
    });
    const incomingTask = makeItem({
      id: 'backlog-1',
      status: 'not_started',
      metadata: { story_points: 3 },
    });

    const sprintDefs = baseSettings.sprint_settings?.sprints as SprintDefinition[];
    const res = validateSprintMoveIntake({
      itemsToMove: [incomingTask],
      allItems: [existingActive1, existingActiveUnstarted, incomingTask],
      targetSprintName: 'Sprint 2026-Q4',
      resolveTargetSprint: (name) => {
        const def = sprintDefs.find((s) => s.name === name);
        return {
          targetSprintDef: def,
          targetSprintId: def?.id || null,
          isTargetActive: def?.status === 'active',
        };
      },
      getProjectSettings: () => baseSettings,
    });

    expect(res.ok).toBe(false);
    expect(res.overflow).toBeDefined();
    expect(res.overflow?.requiredEjectionPoints).toBe(3);
    expect(res.overflow?.availableUnstartedItems.map((i) => i.id)).toEqual(['active-2']);
  });

  it('allows sprint move when active sprint has sufficient remaining capacity or target is planned/backlog', () => {
    const existingActive = makeItem({
      id: 'active-1',
      status: 'in_progress',
      metadata: { sprint: 'Sprint 2026-Q4', story_points: 5 },
    });
    const incomingTask = makeItem({
      id: 'backlog-1',
      status: 'not_started',
      metadata: { story_points: 3 },
    });

    const sprintDefs = baseSettings.sprint_settings?.sprints as SprintDefinition[];
    const resolve = (name: string | null | undefined) => {
      const def = sprintDefs.find((s) => s.name === name);
      return {
        targetSprintDef: def,
        targetSprintId: def?.id || null,
        isTargetActive: def?.status === 'active',
      };
    };

    const activeOk = validateSprintMoveIntake({
      itemsToMove: [incomingTask],
      allItems: [existingActive, incomingTask],
      targetSprintName: 'Sprint 2026-Q4',
      resolveTargetSprint: resolve,
      getProjectSettings: () => baseSettings,
    });
    expect(activeOk.ok).toBe(true);

    const plannedOk = validateSprintMoveIntake({
      itemsToMove: [incomingTask],
      allItems: [existingActive, incomingTask],
      targetSprintName: 'Sprint 2027-Q1',
      resolveTargetSprint: resolve,
      getProjectSettings: () => baseSettings,
    });
    expect(plannedOk.ok).toBe(true);
  });
});
