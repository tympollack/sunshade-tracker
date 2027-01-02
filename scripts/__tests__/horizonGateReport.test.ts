import { describe, expect, it } from 'vitest';
import {
  buildHorizonGateReport,
  computeTrailingVelocity,
  isHorizonSprint,
  isItemInCanonicalSprint,
  type HorizonSprint,
  type HorizonWorkItem,
} from '../horizon-gate-report';

const sprints: HorizonSprint[] = [
  {
    id: 'q4',
    name: 'Sprint 2026-Q4',
    status: 'completed',
    end_date: '2026-12-31',
    metadata: { sprint_type: 'horizon', summary: { velocity: 999, completed_points: 999 } },
  },
  {
    id: 's1',
    name: '2027-Q1-S1',
    status: 'completed',
    end_date: '2027-01-14',
    metadata: { sprint_type: 'execution', summary: { completed_points: 12 } },
  },
  {
    id: 's2',
    name: '2027-Q1-S2',
    status: 'completed',
    end_date: '2027-01-28',
    metadata: { sprint_type: 'execution', summary: { completed_points: 18 } },
  },
  {
    id: 's3',
    name: '2027-Q1-S3',
    status: 'completed',
    end_date: '2027-02-11',
    metadata: { sprint_type: 'execution', summary: { completed_points: 15 } },
  },
  {
    id: 's4',
    name: '2027-Q1-S4',
    status: 'completed',
    end_date: '2027-02-25',
    metadata: { sprint_type: 'execution', summary: { completed_points: 21 } },
  },
  {
    id: 'q1-pool',
    name: 'Sprint 2027-Q1',
    status: 'planned',
    metadata: { sprint_type: 'horizon' },
  },
];

const items: HorizonWorkItem[] = [
  {
    id: 'a',
    external_ref_id: 'TASK-CRIT-MGMT',
    status: 'not_started',
    title: 'Critical Mgmt Task',
    order_index: 100,
    metadata: { sprint: 'Sprint 2027-Q1', priority: 'Critical', wave: 'standing-20-percent', story_points: 6 },
  },
  {
    id: 'b',
    external_ref_id: 'TASK-HIGH-W1',
    status: 'not_started',
    title: 'High Wave 1 Task',
    order_index: 200,
    metadata: { sprint: 'Sprint 2027-Q1', priority: 'High', wave: 'wave-1', story_points: 8 },
  },
  {
    id: 'c',
    external_ref_id: 'TASK-HIGH-W2',
    status: 'not_started',
    title: 'High Wave 2 Task',
    order_index: 300,
    metadata: { sprint: 'Sprint 2027-Q1', priority: 'High', wave: 'wave-2', story_points: 5 },
  },
  {
    id: 'd',
    external_ref_id: 'TASK-MED-W2',
    status: 'not_started',
    title: 'Medium Wave 2 Task',
    order_index: 400,
    metadata: { sprint: 'Sprint 2027-Q1', priority: 'Medium', wave: 'wave-2', story_points: 4 },
  },
  {
    id: 'e',
    external_ref_id: 'TASK-ALREADY-IP',
    status: 'in_progress',
    title: 'Already In Progress',
    order_index: 50,
    metadata: { sprint: 'Sprint 2027-Q1', priority: 'Critical', wave: 'wave-1', story_points: 3 },
  },
];

describe('horizon-gate-report', () => {
  it('excludes horizon/quarterly pools from trailing velocity calculation', () => {
    expect(isHorizonSprint(sprints[0])).toBe(true);
    expect(isHorizonSprint({ id: 'h2', name: 'Sprint 2027-Q2' })).toBe(true);
    expect(isHorizonSprint(sprints[1])).toBe(false);

    const { trailingSprintsUsed, trailingVelocity } = computeTrailingVelocity(sprints, items, 3);
    expect(trailingSprintsUsed.map((s) => s.name)).toEqual(['2027-Q1-S4', '2027-Q1-S3', '2027-Q1-S2']);
    expect(trailingVelocity).toBe(18);
  });

  it('uses canonical metadata-over-relational sprint membership in pool selection and velocity fallback', () => {
    const movedOut: HorizonWorkItem = {
      id: 'stale-1',
      external_ref_id: 'TASK-MOVED-TO-S5',
      status: 'not_started',
      sprint_id: 'q1-pool',
      metadata: { sprint: '2027-Q1-S5', story_points: 5 },
    };
    const fallbackSprint: HorizonSprint = {
      id: 's5',
      name: '2027-Q1-S5',
      status: 'completed',
      end_date: '2027-03-11',
      metadata: { sprint_type: 'execution' },
    };
    const completedMoved: HorizonWorkItem = {
      id: 'done-1',
      external_ref_id: 'TASK-DONE-S5',
      status: 'complete',
      sprint_id: 's4', // stale relational ID
      metadata: { sprint: '2027-Q1-S5', story_points: 7 },
    };
    expect(isItemInCanonicalSprint(movedOut, { id: 'q1-pool', name: 'Sprint 2027-Q1' })).toBe(false);
    expect(isItemInCanonicalSprint(completedMoved, { id: 's4', name: '2027-Q1-S4' })).toBe(false);
    expect(isItemInCanonicalSprint(completedMoved, { id: 's5', name: '2027-Q1-S5' })).toBe(true);

    const vel = computeTrailingVelocity([fallbackSprint], [completedMoved], 1);
    expect(vel.trailingVelocity).toBe(7);

    const rep = buildHorizonGateReport(sprints, [movedOut], { sourceSprint: 'Sprint 2027-Q1' });
    expect(rep.recommended_final_sprint_pull).toEqual([]);
    expect(rep.recommended_q2_slide).toEqual([]);
  });

  it('keeps stories and open descendants together as atomic movable units using leaf points', () => {
    const groupedItems: HorizonWorkItem[] = [
      {
        id: 'story-1',
        external_ref_id: 'STORY-ATOM',
        status: 'not_started',
        order_index: 1,
        metadata: { sprint: 'Sprint 2027-Q1', priority: 'Critical', story_points: 8 },
      },
      {
        id: 'task-1',
        external_ref_id: 'TASK-ATOM-1',
        parent_id: 'story-1',
        status: 'not_started',
        order_index: 2,
        metadata: { sprint: 'Sprint 2027-Q1', priority: 'Low', story_points: 8 },
      },
    ];
    const singleSprint: HorizonSprint[] = [
      { id: 's1', name: '2027-Q1-S1', status: 'completed', metadata: { sprint_type: 'execution', summary: { completed_points: 8 } } },
      { id: 'q1', name: 'Sprint 2027-Q1', status: 'planned', metadata: { sprint_type: 'horizon' } },
    ];

    const rep = buildHorizonGateReport(singleSprint, groupedItems, {
      sourceSprint: 'Sprint 2027-Q1',
      targetSprint: 'Sprint 2027-Q2',
      windowSize: 1,
    });
    expect(rep.recommended_final_sprint_points).toBe(8);
    expect(rep.recommended_final_sprint_pull.map((i) => i.external_ref_id)).toEqual(['STORY-ATOM', 'TASK-ATOM-1']);
    expect(rep.recommended_q2_slide).toEqual([]);
  });

  it('deterministically partitions remaining not_started scope and emits a dry-run Q2 slide JSON patch', () => {
    const report = buildHorizonGateReport(sprints, items, {
      sourceSprint: 'Sprint 2027-Q1',
      targetSprint: 'Sprint 2027-Q2',
      windowSize: 3,
    });

    expect(report.trailing_velocity).toBe(18);
    expect(report.recommended_final_sprint_pull.map((i) => i.external_ref_id)).toEqual([
      'TASK-CRIT-MGMT',
      'TASK-HIGH-W1',
      'TASK-MED-W2',
    ]);
    expect(report.recommended_final_sprint_points).toBe(18);
    expect(report.recommended_q2_slide.map((i) => i.external_ref_id)).toEqual(['TASK-HIGH-W2']);
    expect(report.recommended_q2_slide_points).toBe(5);

    expect(report.q2_slide_patch).toEqual({
      target_sprint: 'Sprint 2027-Q2',
      dry_run: true,
      updates: [
        {
          id: 'c',
          external_ref_id: 'TASK-HIGH-W2',
          metadata: expect.objectContaining({
            sprint: 'Sprint 2027-Q2',
            slid_from_sprint: 'Sprint 2027-Q1',
          }),
        },
      ],
    });
    expect(report.markdown).toContain('Recommended Sprint 2027-Q2 Slide');
    expect(report.markdown).toContain('TASK-HIGH-W2');
  });
});
