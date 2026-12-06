// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { itemBelongsToSprint } from '@/lib/sprint-utils';
import { computeSprintAnalytics } from '@/lib/services/sprintAnalyticsService';
import { getSprintHealthReport } from '@/lib/services/sprintAnalyticsServer';
import { ScopeChurnWaterfall } from '@/components/analytics/ScopeChurnWaterfall';
import { CommitmentCard } from '@/components/analytics/CommitmentCard';
import { supabaseAdmin } from '@/lib/db';

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
  },
}));

describe('TASK-TRK-SPRINT-DELIVERED-SCOPE-BOUNDARY: Sprint Delivered vs Multi-Sprint Totals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses relational sprint_id over stale metadata.sprint labels so moved items do not bleed into sprint delivered points', () => {
    const q4Id = '11111111-1111-4111-8111-111111111111';
    const q3Id = '22222222-2222-4222-8222-222222222222';
    const q4Identifiers = new Set([q4Id, 'Sprint 2026-Q4']);

    expect(
      itemBelongsToSprint(
        { sprint_id: q3Id, metadata: { sprint: 'Sprint 2026-Q4' } },
        q4Identifiers,
        q4Id
      )
    ).toBe(false);

    expect(
      itemBelongsToSprint(
        { sprint_id: q4Id, metadata: { sprint: 'Old Sprint' } },
        q4Identifiers,
        q4Id
      )
    ).toBe(true);

    expect(
      itemBelongsToSprint(
        { sprint_id: null, metadata: { sprint: 'Sprint 2026-Q4' } },
        q4Identifiers,
        q4Id
      )
    ).toBe(true);
  });

  it('separates sprint-delivered leaf points from project-wide multi-sprint totals in getSprintHealthReport', async () => {
    const q4Id = '11111111-1111-4111-8111-111111111111';
    const q3Id = '22222222-2222-4222-8222-222222222222';

    const mockWorkItems = [
      // Parent story in Q4 (8 pts) with 1 completed leaf task (5 pts) -> leaf points = 5, not 13
      {
        id: 'story-q4',
        project_id: 'proj-1',
        parent_id: null,
        sprint_id: q4Id,
        status: 'complete',
        title: 'Q4 Story',
        item_type: 'story',
        metadata: { sprint: 'Sprint 2026-Q4', story_points: 8 },
        created_at: '2026-10-01T00:00:00.000Z',
        updated_at: '2026-10-05T00:00:00.000Z',
      },
      {
        id: 'task-q4-1',
        project_id: 'proj-1',
        parent_id: 'story-q4',
        sprint_id: q4Id,
        status: 'complete',
        title: 'Q4 Leaf Task',
        item_type: 'task',
        metadata: { sprint: 'Sprint 2026-Q4', story_points: 5 },
        created_at: '2026-10-01T00:00:00.000Z',
        updated_at: '2026-10-05T00:00:00.000Z',
      },
      // Reassigned to Q3 relationally despite stale metadata.sprint
      {
        id: 'task-moved-q3',
        project_id: 'proj-1',
        parent_id: null,
        sprint_id: q3Id,
        status: 'complete',
        title: 'Reassigned to Q3',
        item_type: 'task',
        metadata: { sprint: 'Sprint 2026-Q4', story_points: 13 },
        created_at: '2026-09-10T00:00:00.000Z',
        updated_at: '2026-09-20T00:00:00.000Z',
      },
      // Completed backlog item with no sprint
      {
        id: 'task-backlog-done',
        project_id: 'proj-1',
        parent_id: null,
        sprint_id: null,
        status: 'complete',
        title: 'Unassigned Done',
        item_type: 'task',
        metadata: { story_points: 7 },
        created_at: '2026-08-01T00:00:00.000Z',
        updated_at: '2026-08-10T00:00:00.000Z',
      },
    ];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          is: vi.fn().mockImplementation(() => b),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 't-1', name: 'SunShade', slug: 'sunshade', tier: 'pro' },
            error: null,
          }),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'projects') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          is: vi.fn().mockResolvedValue({
            data: [{ id: 'proj-1', name: 'Tracker', slug: 'sunshade-tracker', settings: {} }],
            error: null,
          }),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'sprints') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          in: vi.fn().mockImplementation(() => b),
          neq: vi.fn().mockImplementation(() => b),
          lte: vi.fn().mockImplementation(() => b),
          order: vi.fn().mockImplementation(() => b),
          limit: vi.fn().mockResolvedValue({ data: [], error: null }),
          maybeSingle: vi.fn().mockResolvedValue({
            data: {
              id: q4Id,
              name: 'Sprint 2026-Q4',
              status: 'active',
              is_active: true,
              project_id: 'proj-1',
              committed_points: 10,
            },
            error: null,
          }),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'work_items') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          is: vi.fn().mockResolvedValue({ data: mockWorkItems, error: null }),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    const report = await getSprintHealthReport('sunshade', q4Id, 'proj-1');
    // Sprint Q4 delivered = 5 pts (only leaf task-q4-1)
    expect(report.completedPoints).toBe(5);
    expect(report.sprintDeliveredPoints).toBe(5);
    // Project-wide / multi-sprint completed total = 5 + 13 + 7 = 25 pts (excluding container story-q4)
    expect(report.projectCompletedPoints).toBe(25);
    expect(report.projectTotalPoints).toBe(25);
  });

  it('keeps ScopeChurnWaterfall Delivered bar sprint-scoped while surfacing distinct Project Total badge', () => {
    render(
      <ScopeChurnWaterfall
        data={{
          baselineCommitted: 10,
          addedPoints: 0,
          droppedPoints: 0,
          finalDelivered: 5,
          projectCompletedPoints: 25,
        }}
      />
    );

    expect(screen.getByText('5 pts')).toBeInTheDocument();
    expect(screen.getByTestId('waterfall-project-delivered-total')).toHaveTextContent(
      'Project Total: 25 pts'
    );
  });

  it('displays explicit sprint vs project multi-sprint attribution in CommitmentCard', () => {
    render(
      <CommitmentCard
        committedPoints={10}
        deliveredPoints={5}
        projectCompletedPoints={25}
      />
    );

    expect(screen.getByTestId('commitment-say-do-value')).toHaveTextContent('50%');
    expect(screen.getByTestId('commitment-scope-breakdown')).toHaveTextContent(
      'Sprint delivered: 5 pts · Project total (all sprints): 25 pts'
    );
  });

  it('computes sprintDeliveredPoints and optional projectCompletedPoints cleanly in pure computeSprintAnalytics', () => {
    const r = computeSprintAnalytics({
      sprint: { id: 'sp-1', name: 'Sprint 1', status: 'active', committed_points: 10 },
      items: [
        { id: 'i1', status: 'complete', created_at: '2026-10-01T00:00:00Z', metadata: { story_points: 4 } },
      ],
      projectScopeItems: [
        { id: 'i1', status: 'complete', created_at: '2026-10-01T00:00:00Z', metadata: { story_points: 4 } },
        { id: 'i2', status: 'done', created_at: '2026-09-01T00:00:00Z', metadata: { story_points: 12 } },
      ],
    });

    expect(r.completedPoints).toBe(4);
    expect(r.sprintDeliveredPoints).toBe(4);
    expect(r.projectCompletedPoints).toBe(16);
    expect(r.projectTotalPoints).toBe(16);
  });

  it('resolves legacy settings sprint IDs to canonical relational assignments in health reports', async () => {
    const q4Id = '11111111-1111-4111-8111-111111111111';

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          is: vi.fn().mockImplementation(() => b),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 't-1', name: 'SunShade', slug: 'sunshade', tier: 'pro' },
            error: null,
          }),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'projects') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          is: vi.fn().mockResolvedValue({
            data: [
              {
                id: 'proj-1',
                name: 'Tracker',
                slug: 'sunshade-tracker',
                settings: {
                  sprint_settings: {
                    sprints: [{ id: 'sprint-q4', name: 'Sprint 2026-Q4', status: 'active' }],
                  },
                },
              },
            ],
            error: null,
          }),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'sprints') {
        const filters = new Map<string, any>();
        const b: any = {
          eq: vi.fn().mockImplementation((field: string, value: any) => {
            filters.set(field, value);
            return b;
          }),
          in: vi.fn().mockImplementation(() => b),
          neq: vi.fn().mockImplementation(() => b),
          lte: vi.fn().mockImplementation(() => b),
          order: vi.fn().mockImplementation(() => b),
          limit: vi.fn().mockResolvedValue({ data: [], error: null }),
          maybeSingle: vi.fn().mockImplementation(() => {
            const matchesCanonicalLookup =
              filters.get('name') === 'Sprint 2026-Q4' || filters.get('id') === q4Id;
            return Promise.resolve({
              data: matchesCanonicalLookup
                ? {
                    id: q4Id,
                    name: 'Sprint 2026-Q4',
                    status: 'active',
                    is_active: true,
                    project_id: 'proj-1',
                    committed_points: 10,
                  }
                : null,
              error: null,
            });
          }),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'work_items') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          is: vi.fn().mockResolvedValue({
            data: [
              {
                id: 'task-q4-1',
                project_id: 'proj-1',
                parent_id: null,
                sprint_id: q4Id,
                status: 'complete',
                title: 'Canonical Q4 task',
                item_type: 'task',
                metadata: { sprint: 'Sprint 2026-Q4', story_points: 5 },
                created_at: '2026-10-01T00:00:00.000Z',
                updated_at: '2026-10-05T00:00:00.000Z',
              },
            ],
            error: null,
          }),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    const report = await getSprintHealthReport('sunshade', 'sprint-q4', 'proj-1');
    expect(report.sprintId).toBe(q4Id);
    expect(report.completedPoints).toBe(5);
    expect(report.projectCompletedPoints).toBe(5);
  });

  it('paginates sprint health work item reads beyond the first PostgREST page', async () => {
    const q4Id = '11111111-1111-4111-8111-111111111111';
    const mockWorkItems = Array.from({ length: 1001 }, (_, idx) => ({
      id: `task-${idx}`,
      project_id: 'proj-1',
      parent_id: null,
      sprint_id: q4Id,
      status: 'complete',
      title: `Task ${idx}`,
      item_type: 'task',
      metadata: { sprint: 'Sprint 2026-Q4', story_points: 1 },
      created_at: '2026-10-01T00:00:00.000Z',
      updated_at: '2026-10-05T00:00:00.000Z',
    }));

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'tenants') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          is: vi.fn().mockImplementation(() => b),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 't-1', name: 'SunShade', slug: 'sunshade', tier: 'pro' },
            error: null,
          }),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'projects') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          is: vi.fn().mockResolvedValue({
            data: [{ id: 'proj-1', name: 'Tracker', slug: 'sunshade-tracker', settings: {} }],
            error: null,
          }),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'sprints') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          in: vi.fn().mockImplementation(() => b),
          neq: vi.fn().mockImplementation(() => b),
          lte: vi.fn().mockImplementation(() => b),
          order: vi.fn().mockImplementation(() => b),
          limit: vi.fn().mockResolvedValue({ data: [], error: null }),
          maybeSingle: vi.fn().mockResolvedValue({
            data: {
              id: q4Id,
              name: 'Sprint 2026-Q4',
              status: 'active',
              is_active: true,
              project_id: 'proj-1',
              committed_points: 2000,
            },
            error: null,
          }),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'work_items') {
        const wb: any = {
          eq: vi.fn().mockImplementation(() => wb),
          is: vi.fn().mockImplementation(() => wb),
          order: vi.fn().mockImplementation(() => wb),
          range: vi.fn().mockImplementation((from: number, to: number) =>
            Promise.resolve({ data: mockWorkItems.slice(from, to + 1), error: null })
          ),
        };
        return { select: vi.fn().mockReturnValue(wb) };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    const report = await getSprintHealthReport('sunshade', q4Id, 'proj-1');
    expect(report.completedPoints).toBe(1001);
    expect(report.projectCompletedPoints).toBe(1001);
    expect(report.projectTotalPoints).toBe(1001);
  });
});
