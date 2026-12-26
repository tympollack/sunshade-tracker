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
    expect(res.overflow?.allSprintItems?.map((i) => i.id)).toEqual(
      expect.arrayContaining(['active-1', 'active-2'])
    );
    expect(res.overflow?.committedPoints).toBe(10);
    expect(res.overflow?.enteringItems).toHaveLength(1);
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

  it('PR-184 Comment 3: evaluates late-runway caps and emergency priorities per item rather than combining points under the first item', () => {
    const lateRunwaySettings: ProjectSettings = {
      ...baseSettings,
      sprint_metrics: {
        ...baseSettings.sprint_metrics,
        enforce_zero_sum: true,
        runway_cutoff: 0.6,
        late_inflow_cap: 5,
        enforce_late_inflow_caps: true,
        allowed_late_types: ['task'],
        feature_story_types: ['story'],
        emergency_priorities: ['P0'],
      },
      sprint_settings: {
        sprints: [
          {
            id: 'sprint-late',
            name: 'Sprint Late',
            status: 'active',
            is_current: true,
            started_at: '2026-10-01T00:00:00Z',
            ends_at: '2026-10-11T00:00:00Z', // 80% elapsed at Oct 9
            committed_points: 20,
          },
        ],
      },
    };
    const sprintDefs = lateRunwaySettings.sprint_settings?.sprints as SprintDefinition[];
    const resolve = (name: string | null | undefined) => {
      const def = sprintDefs.find((s) => s.name === name);
      return {
        targetSprintDef: def,
        targetSprintId: def?.id || null,
        isTargetActive: def?.status === 'active',
      };
    };

    // Two 4-point stories each meet the 5-point late-runway cap and fit the 20-point commitment
    const storyA = makeItem({
      id: 'story-a',
      item_type: 'story',
      metadata: { story_points: 4 },
    });
    const storyB = makeItem({
      id: 'story-b',
      item_type: 'story',
      metadata: { story_points: 4 },
    });

    const twoStoriesRes = validateSprintMoveIntake({
      itemsToMove: [storyA, storyB],
      allItems: [storyA, storyB],
      targetSprintName: 'Sprint Late',
      resolveTargetSprint: resolve,
      getProjectSettings: () => lateRunwaySettings,
      now: '2026-10-09T00:00:00Z',
    });
    expect(twoStoriesRes.ok).toBe(true);

    // An allowed chore followed by an oversized 6-pt feature story must reject the 6-pt story
    const smallChore = makeItem({
      id: 'chore-1',
      item_type: 'task',
      metadata: { story_points: 2 },
    });
    const oversizedStory = makeItem({
      id: 'story-big',
      item_type: 'story',
      metadata: { story_points: 6 },
    });

    const mixedTypeRes = validateSprintMoveIntake({
      itemsToMove: [smallChore, oversizedStory],
      allItems: [smallChore, oversizedStory],
      targetSprintName: 'Sprint Late',
      resolveTargetSprint: resolve,
      getProjectSettings: () => lateRunwaySettings,
      now: '2026-10-09T00:00:00Z',
    });
    expect(mixedTypeRes.ok).toBe(false);
    expect(mixedTypeRes.error).toContain('Late-sprint runway threshold exceeded');

    // A P0 item followed by a normal item must still enforce commitment capacity for the normal item
    const existingUsed = makeItem({
      id: 'existing-1',
      status: 'in_progress',
      metadata: { sprint: 'Sprint Late', story_points: 18 },
    });
    const p0Story = makeItem({
      id: 'p0-story',
      item_type: 'story',
      metadata: { priority: 'P0', story_points: 3 },
    });
    const normalTask = makeItem({
      id: 'normal-task',
      item_type: 'task',
      metadata: { story_points: 2 },
    });

    const mixedPriorityRes = validateSprintMoveIntake({
      itemsToMove: [p0Story, normalTask],
      allItems: [existingUsed, p0Story, normalTask],
      targetSprintName: 'Sprint Late',
      resolveTargetSprint: resolve,
      getProjectSettings: () => lateRunwaySettings,
      now: '2026-10-09T00:00:00Z',
    });
    expect(mixedPriorityRes.ok).toBe(false);
    expect(mixedPriorityRes.overflow).toBeDefined();

    // Moving the P0 item alone still bypasses capacity and runway rules
    const p0OnlyRes = validateSprintMoveIntake({
      itemsToMove: [p0Story],
      allItems: [existingUsed, p0Story],
      targetSprintName: 'Sprint Late',
      resolveTargetSprint: resolve,
      getProjectSettings: () => lateRunwaySettings,
      now: '2026-10-09T00:00:00Z',
    });
    expect(p0OnlyRes.ok).toBe(true);
  });

  it('PR-184 Comment 4: deduplicates union of existing parent and incoming backlog children so parent estimates are not double-counted', () => {
    const sprintDefs = baseSettings.sprint_settings?.sprints as SprintDefinition[];
    const resolve = (name: string | null | undefined) => {
      const def = sprintDefs.find((s) => s.name === name);
      return {
        targetSprintDef: def,
        targetSprintId: def?.id || null,
        isTargetActive: def?.status === 'active',
      };
    };

    // Active sprint (committed: 10) already contains an 8-point parent story
    const parentInSprint = makeItem({
      id: 'parent-story',
      item_type: 'story',
      metadata: { sprint: 'Sprint 2026-Q4', story_points: 8 },
    });
    const child1 = makeItem({
      id: 'child-1',
      parent_id: 'parent-story',
      item_type: 'task',
      metadata: { story_points: 2 },
    });
    const child2 = makeItem({
      id: 'child-2',
      parent_id: 'parent-story',
      item_type: 'task',
      metadata: { story_points: 2 },
    });

    // Resulting leaf points = 2 + 2 = 4 <= 10 -> allowed!
    const fitRes = validateSprintMoveIntake({
      itemsToMove: [child1, child2],
      allItems: [parentInSprint, child1, child2],
      targetSprintName: 'Sprint 2026-Q4',
      resolveTargetSprint: resolve,
      getProjectSettings: () => baseSettings,
    });
    expect(fitRes.ok).toBe(true);

    // If children exceed committed 10 (6 + 6 = 12), overflow requires ejecting 2 pts (12 - 10)
    const bigChild1 = makeItem({ ...child1, metadata: { story_points: 6 } });
    const bigChild2 = makeItem({ ...child2, metadata: { story_points: 6 } });
    const overflowRes = validateSprintMoveIntake({
      itemsToMove: [bigChild1, bigChild2],
      allItems: [parentInSprint, bigChild1, bigChild2],
      targetSprintName: 'Sprint 2026-Q4',
      resolveTargetSprint: resolve,
      getProjectSettings: () => baseSettings,
    });
    expect(overflowRes.ok).toBe(false);
    expect(overflowRes.overflow?.requiredEjectionPoints).toBe(2);
  });

  it('PR-185 Comment 3: excludes items already assigned to the target sprint from late-runway intake caps during mixed selections', () => {
    const lateRunwaySettings: ProjectSettings = {
      ...baseSettings,
      sprint_metrics: {
        ...baseSettings.sprint_metrics,
        enforce_zero_sum: true,
        runway_cutoff: 0.6,
        late_inflow_cap: 5,
        enforce_late_inflow_caps: true,
        allowed_late_types: ['task'],
        feature_story_types: ['story'],
      },
      sprint_settings: {
        sprints: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Sprint Late',
            status: 'active',
            is_current: true,
            started_at: '2026-10-01T00:00:00Z',
            ends_at: '2026-10-11T00:00:00Z', // 80% elapsed at Oct 9
            committed_points: 20,
          },
        ],
      },
    };
    const sprintDefs = lateRunwaySettings.sprint_settings?.sprints as SprintDefinition[];
    const resolve = (name: string | null | undefined) => {
      const def = sprintDefs.find((s) => s.name === name);
      return {
        targetSprintDef: def,
        targetSprintId: def?.id || null,
        isTargetActive: def?.status === 'active',
      };
    };

    // Oversized 8-point story already assigned to Sprint Late + its eligible 2-point backlog child
    const existingStoryInSprint = makeItem({
      id: 'story-existing',
      item_type: 'story',
      sprint_id: '11111111-1111-4111-8111-111111111111',
      metadata: {
        sprint: 'Sprint Late',
        sprint_id: '11111111-1111-4111-8111-111111111111',
        story_points: 8,
      },
    });
    const backlogChildTask = makeItem({
      id: 'task-backlog-child',
      parent_id: 'story-existing',
      item_type: 'task',
      metadata: { story_points: 2 },
    });

    const mixedRes = validateSprintMoveIntake({
      itemsToMove: [existingStoryInSprint, backlogChildTask],
      allItems: [existingStoryInSprint, backlogChildTask],
      targetSprintName: 'Sprint Late',
      resolveTargetSprint: resolve,
      getProjectSettings: () => lateRunwaySettings,
      now: '2026-10-09T00:00:00Z',
    });
    expect(mixedRes.ok).toBe(true);

    // An oversized 8-point story in a different sprint (same name or other UUID) is still treated as incoming and rejected
    const foreignStory = makeItem({
      id: 'story-foreign',
      item_type: 'story',
      sprint_id: '22222222-2222-4222-8222-222222222222',
      metadata: {
        sprint: 'Sprint Late',
        sprint_id: '22222222-2222-4222-8222-222222222222',
        story_points: 8,
      },
    });
    const foreignRes = validateSprintMoveIntake({
      itemsToMove: [foreignStory, backlogChildTask],
      allItems: [foreignStory, backlogChildTask],
      targetSprintName: 'Sprint Late',
      resolveTargetSprint: resolve,
      getProjectSettings: () => lateRunwaySettings,
      now: '2026-10-09T00:00:00Z',
    });
    expect(foreignRes.ok).toBe(false);
    expect(foreignRes.error).toContain('Late-sprint runway threshold exceeded');
  });

  it('BUG-TRK-CASCADE-MOVE-SKIP-TERMINAL-DESCENDANTS: skips terminal-status descendants during blanket parent cascade while still traversing to open grandchildren and allowing direct selection', () => {
    const parentEpic = makeItem({
      id: 'epic-1',
      item_type: 'story',
      status: 'in_progress',
      metadata: { sprint: 'Sprint 2026-Q4', story_points: 5 },
    });
    const completedChildInActive = makeItem({
      id: 'task-done-active',
      parent_id: 'epic-1',
      item_type: 'task',
      status: 'complete',
      metadata: { sprint: 'Sprint 2026-Q4', story_points: 2 },
    });
    const completedMiddleStoryInPlanned = makeItem({
      id: 'story-done-planned',
      parent_id: 'epic-1',
      item_type: 'story',
      status: 'complete',
      metadata: { sprint: 'Sprint 2027-Q1', story_points: 3 },
    });
    const openGrandchild = makeItem({
      id: 'task-open-grandchild',
      parent_id: 'story-done-planned',
      item_type: 'task',
      status: 'not_started',
      metadata: { sprint: 'Sprint 2026-Q4', story_points: 1 },
    });

    const allItems = [
      parentEpic,
      completedChildInActive,
      completedMiddleStoryInPlanned,
      openGrandchild,
    ];

    // Blanket parent move skips terminal descendants even when not in a completed sprint,
    // while still recursing through the terminal middle story to reach openGrandchild.
    const expandedParent = expandMutableSprintMoveItems(
      [parentEpic],
      allItems,
      () => baseSettings,
      baseSettings.sprint_settings?.sprints
    );
    expect(expandedParent.map((i) => i.id)).toEqual(['epic-1', 'task-open-grandchild']);

    // Direct single selection of a terminal item in an active sprint remains allowed
    const expandedDirect = expandMutableSprintMoveItems(
      [completedChildInActive],
      allItems,
      () => baseSettings,
      baseSettings.sprint_settings?.sprints
    );
    expect(expandedDirect.map((i) => i.id)).toEqual(['task-done-active']);
  });
});
