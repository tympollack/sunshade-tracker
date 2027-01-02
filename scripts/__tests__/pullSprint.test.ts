import { describe, expect, it, vi } from 'vitest';
import {
  buildPullSprintPlan,
  executePullSprint,
  formatPullSprintSummary,
  type SprintRecord,
  type TrackerWorkItem,
} from '../tracker-cli';
import type { SunshadeCliApi } from '../../bin/sunshade-cli';

const sprints: SprintRecord[] = [
  { id: 'sprint-q1', name: 'Sprint 2027-Q1', status: 'planned' },
  { id: 'sprint-s1', name: '2027-Q1-S1', status: 'active' },
];

const items: TrackerWorkItem[] = [
  {
    id: 'story-exec-id',
    external_ref_id: 'STORY-EXEC-1',
    item_type: 'story',
    status: 'not_started',
    title: 'Execution Story',
    sprint_id: 'sprint-q1',
    metadata: { story_points: 10, sprint: 'Sprint 2027-Q1', wave: 'wave-1' },
  },
  {
    id: 'task-exec-1',
    external_ref_id: 'TASK-EXEC-1',
    parent_id: 'story-exec-id',
    item_type: 'task',
    status: 'not_started',
    title: 'Open Task 1',
    metadata: { story_points: 5, sprint: 'Sprint 2027-Q1' },
  },
  {
    id: 'task-exec-2',
    external_ref_id: 'TASK-EXEC-2',
    parent_id: 'story-exec-id',
    item_type: 'task',
    status: 'complete',
    title: 'Already Completed Task',
    metadata: { story_points: 3, sprint: 'Sprint 2027-Q1' },
  },
  {
    id: 'task-exec-3',
    external_ref_id: 'TASK-EXEC-3',
    parent_id: 'story-exec-id',
    item_type: 'task',
    status: 'in_progress',
    title: 'Open Task 2',
    metadata: { story_points: 3, sprint: 'Sprint 2027-Q1' },
  },
  {
    id: 'story-mgmt-id',
    external_ref_id: 'STORY-OPS-GUARDRAILS',
    item_type: 'story',
    status: 'not_started',
    title: 'Ops Reserve Story',
    metadata: { story_points: 2, sprint: 'Sprint 2027-Q1', wave: 'standing-20-percent' },
  },
  {
    id: 'task-mgmt-1',
    external_ref_id: 'TASK-OPS-SWEEP',
    parent_id: 'story-mgmt-id',
    item_type: 'task',
    status: 'not_started',
    title: 'Health Sweep',
    metadata: { story_points: 2, sprint: 'Sprint 2027-Q1' },
  },
];

describe('tracker-cli pull-sprint', () => {
  it('expands stories to non-complete child tasks and splits execution vs management leaf points', () => {
    const plan = buildPullSprintPlan(items, sprints, {
      from: 'Sprint 2027-Q1',
      to: '2027-Q1-S1',
      refs: ['STORY-EXEC-1', 'STORY-OPS-GUARDRAILS', 'STORY-MISSING'],
      capacity: 45,
    });

    expect(plan.targetSprintId).toBe('sprint-s1');
    expect(plan.itemsToMove.map((i) => i.external_ref_id)).toEqual([
      'STORY-EXEC-1',
      'TASK-EXEC-1',
      'TASK-EXEC-3',
      'STORY-OPS-GUARDRAILS',
      'TASK-OPS-SWEEP',
    ]);
    expect(plan.skippedCompleteItems.map((i) => i.external_ref_id)).toEqual(['TASK-EXEC-2']);
    expect(plan.missingRefs).toEqual(['STORY-MISSING']);
    expect(plan.executionPoints).toBe(8);
    expect(plan.managementPoints).toBe(2);
    expect(plan.totalLeafPoints).toBe(10);
    expect(plan.executionSharePct).toBe(80);
    expect(plan.managementSharePct).toBe(20);
    expect(plan.exceedsCapacity).toBe(false);
  });

  it('flags capacity overruns without throwing by default and formats warnings', () => {
    const plan = buildPullSprintPlan(items, sprints, {
      from: 'Sprint 2027-Q1',
      to: '2027-Q1-S1',
      refs: ['STORY-EXEC-1', 'STORY-OPS-GUARDRAILS'],
      capacity: 8,
    });

    expect(plan.exceedsCapacity).toBe(true);
    expect(plan.overByPoints).toBe(2);
    const summary = formatPullSprintSummary(plan, true);
    expect(summary).toContain('DRY RUN');
    expect(summary).toContain('WARNING: Pulled scope exceeds capacity by 2pt');
    expect(summary).toContain('80%');
    expect(summary).toContain('20%');
  });

  it('performs zero PATCH calls in --dry-run mode and rejects in --strict mode when over capacity', async () => {
    const request = vi.fn(async (endpoint: string) => {
      if (endpoint.startsWith('/api/v1/items?')) return { items };
      if (endpoint.startsWith('/api/v1/sprints?')) return { sprints };
      return { item: {} };
    });

    const mockApi = {
      config: { baseUrl: 'https://track-stag.sunshade.icu', apiKey: 'test', tenantSlug: 'pym-energy', projectSlug: 'sunshade-tracker' },
      request,
    } as unknown as SunshadeCliApi;

    const dryRes = await executePullSprint(mockApi, {
      from: 'Sprint 2027-Q1',
      to: '2027-Q1-S1',
      refs: ['STORY-EXEC-1'],
      capacity: 10,
      dryRun: true,
    });

    expect(dryRes.applied).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);

    await expect(
      executePullSprint(mockApi, {
        from: 'Sprint 2027-Q1',
        to: '2027-Q1-S1',
        refs: ['STORY-EXEC-1', 'STORY-OPS-GUARDRAILS'],
        capacity: 5,
        strict: true,
      })
    ).rejects.toThrow(/Capacity exceeded/);

    const applyRes = await executePullSprint(mockApi, {
      from: 'Sprint 2027-Q1',
      to: '2027-Q1-S1',
      refs: ['STORY-OPS-GUARDRAILS'],
      capacity: 10,
      dryRun: false,
    });
    expect(applyRes.applied).toBe(true);
    const patchCalls = request.mock.calls.filter((call) => {
      const opts = (call as unknown[])[1] as RequestInit | undefined;
      return opts?.method === 'PATCH';
    });
    expect(patchCalls).toHaveLength(2);
  });
});
