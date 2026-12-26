import { describe, it, expect } from 'vitest';
import { recommendZeroSumSwaps } from '@/lib/governance/swapRecommender';
import type { WorkItem } from '@/types/tracker';

function makeItem(
  id: string,
  ref: string,
  points: number,
  overrides: Partial<WorkItem> = {}
): WorkItem {
  return {
    id,
    tenant_id: 't-1',
    project_id: 'p-1',
    external_ref_id: ref,
    item_type: 'task',
    status: 'not_started',
    title: ref,
    order_index: 1000,
    metadata: { story_points: points, ...(overrides.metadata || {}) },
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

describe('recommendZeroSumSwaps', () => {
  it('prefers an exact 5pt match over a 6pt bundle and formats prompt message', () => {
    const items = [
      makeItem('a', 'TASK-XYZ', 5, { metadata: { story_points: 5, priority: 'Low' } }),
      makeItem('b', 'TASK-ABC', 3, { metadata: { story_points: 3, priority: 'Low' } }),
      makeItem('c', 'TASK-DEF', 3, { metadata: { story_points: 3, priority: 'Low' } }),
    ];

    const res = recommendZeroSumSwaps({
      requiredEjectionPoints: 5,
      incomingPoints: 5,
      sprintItems: items,
    });

    expect(res.recommendations[0].itemIds).toEqual(['a']);
    expect(res.recommendations[0].wastePoints).toBe(0);
    expect(res.recommendations[0].summaryLabel).toBe('TASK-XYZ (5pts)');
    expect(res.promptMessage).toContain('To add this 5pt task, eject [TASK-XYZ (5pts)]');
  });

  it('finds optimal 3pt + 2pt combo when no exact 5pt singleton exists', () => {
    const items = [
      makeItem('a', 'TASK-ABC', 3, { metadata: { story_points: 3, priority: 'Low' } }),
      makeItem('b', 'TASK-DEF', 2, { metadata: { story_points: 2, priority: 'Low' } }),
      makeItem('c', 'TASK-BIG', 8, { metadata: { story_points: 8, priority: 'Medium' } }),
    ];

    const res = recommendZeroSumSwaps({
      requiredEjectionPoints: 5,
      incomingPoints: 5,
      sprintItems: items,
    });

    expect(res.recommendations[0].itemIds.sort()).toEqual(['a', 'b']);
    expect(res.recommendations[0].totalPoints).toBe(5);
    expect(res.recommendations[0].wastePoints).toBe(0);
    expect(res.recommendations[0].summaryLabel).toBe('TASK-ABC (3pts) + TASK-DEF (2pts)');
  });

  it('excludes items whose parent has an in-progress sibling and items blocking active work', () => {
    const items = [
      makeItem('sib-unstarted', 'TASK-SIB-1', 5, { parent_id: 'story-active' }),
      makeItem('sib-active', 'TASK-SIB-2', 3, { parent_id: 'story-active', status: 'in_progress' }),
      makeItem('blocker', 'TASK-BLOCKER', 5),
      makeItem('dependent', 'TASK-DEP', 2, {
        status: 'in_progress',
        metadata: { story_points: 2, depends_on_ref: 'TASK-BLOCKER' },
      }),
      makeItem('safe', 'TASK-SAFE', 5, { metadata: { story_points: 5, priority: 'Low' } }),
    ];

    const res = recommendZeroSumSwaps({
      requiredEjectionPoints: 5,
      sprintItems: items,
      allProjectItems: items,
    });

    expect(res.excludedReasons['sib-unstarted']).toBe('parent_has_in_progress_sibling');
    expect(res.excludedReasons['blocker']).toBe('blocks_active_sprint_item');
    expect(res.recommendations).toHaveLength(1);
    expect(res.recommendations[0].itemIds).toEqual(['safe']);
  });

  it('ranks lower priority candidates ahead of high priority candidates on equal point waste', () => {
    const items = [
      makeItem('high', 'TASK-HIGH', 5, { metadata: { story_points: 5, priority: 'High' } }),
      makeItem('low', 'TASK-LOW', 5, { metadata: { story_points: 5, priority: 'Low' } }),
    ];

    const res = recommendZeroSumSwaps({
      requiredEjectionPoints: 5,
      sprintItems: items,
    });

    expect(res.recommendations[0].itemIds).toEqual(['low']);
    expect(res.recommendations[1].itemIds).toEqual(['high']);
  });

  it('excludes unstarted parent items that have an in-progress descendant', () => {
    const items = [
      makeItem('parent-story', 'STORY-1', 5, { item_type: 'story', status: 'not_started' }),
      makeItem('active-child', 'TASK-CHILD', 5, { parent_id: 'parent-story', status: 'in_progress' }),
      makeItem('safe-task', 'TASK-SAFE', 5, { status: 'not_started', metadata: { story_points: 5, priority: 'Low' } }),
    ];

    const res = recommendZeroSumSwaps({
      requiredEjectionPoints: 5,
      sprintItems: items,
      allProjectItems: items,
    });

    expect(res.excludedReasons['parent-story']).toBe('has_in_progress_descendant');
    expect(res.recommendations.map((r) => r.itemIds)).toEqual([['safe-task']]);
  });

  it('rejects ejecting a parent sole leaf child when the remaining parent estimate breaks zero-sum capacity', () => {
    const story = makeItem('story-parent', 'STORY-P', 3, { item_type: 'story', status: 'not_started' });
    const soleChild = makeItem('child-only', 'TASK-ONLY', 5, {
      parent_id: 'story-parent',
      status: 'not_started',
      metadata: { story_points: 5, priority: 'Low' },
    });
    const standalone = makeItem('standalone-5', 'TASK-SOLO', 5, {
      status: 'not_started',
      metadata: { story_points: 5, priority: 'Medium' },
    });
    const incoming = makeItem('incoming-5', 'TASK-IN', 5, { status: 'not_started' });

    const allSprintItems = [story, soleChild, standalone];
    const res = recommendZeroSumSwaps({
      requiredEjectionPoints: 5,
      incomingPoints: 5,
      sprintItems: [soleChild, standalone],
      allProjectItems: allSprintItems,
      committedPoints: 10,
      enteringItems: [incoming],
    });

    // Ejecting only soleChild leaves parent (3) + standalone (5) + incoming (5) = 13 > 10
    expect(res.recommendations[0].itemIds).toEqual(['standalone-5']);
    expect(res.recommendations[0].totalPoints).toBe(5);
  });
});
