// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, renderHook, waitFor } from '@testing-library/react';
import { useSprintTelemetry } from '@/hooks/useSprintTelemetry';
import { NextRequest } from 'next/server';
import { GET as getCfdHandler } from '@/app/api/v1/projects/[projectId]/analytics/cfd/route';
import { CumulativeFlowChart, clampSeriesToHorizon } from '@/components/analytics/CumulativeFlowChart';
import { CfdDataPoint, generateCfdSeries } from '@/lib/analytics/flow-diagnostics';
import { supabaseAdmin } from '@/lib/db';
import * as authGuard from '@/lib/auth-guard';

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
  },
}));

describe('TASK-TRK-CFD-SPRINT-STATUS-BREAKDOWN: Sprint-Scoped CFD vs Multi-Sprint Scope Toggle', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('scopes complete, not_started, and unplanned series strictly to the selected sprint while returning project_series', async () => {
    vi.spyOn(authGuard, 'authenticate').mockResolvedValue({
      errorResponse: null as any,
      context: {
        tenant: { id: 't1', slug: 'demo-tenant' } as any,
        userId: 'u1',
        role: 'member',
      },
    });

    const sprintQ4Id = '11111111-1111-4111-8111-111111111111';
    const sprintQ3Id = '22222222-2222-4222-8222-222222222222';

    const mockItems = [
      // In Sprint Q4: 1 complete, 1 not_started, 1 unplanned
      {
        id: 'q4-done',
        title: 'Q4 Done',
        status: 'complete',
        sprint_id: sprintQ4Id,
        created_at: '2026-10-01T00:00:00.000Z',
        metadata: { sprint: 'Sprint Q4' },
      },
      {
        id: 'q4-todo',
        title: 'Q4 Todo',
        status: 'not_started',
        sprint_id: sprintQ4Id,
        created_at: '2026-10-01T00:00:00.000Z',
        metadata: { sprint: 'Sprint Q4' },
      },
      {
        id: 'q4-unplanned',
        title: 'Q4 Unplanned',
        status: 'unplanned',
        sprint_id: sprintQ4Id,
        created_at: '2026-10-01T00:00:00.000Z',
        metadata: { sprint: 'Sprint Q4', is_unplanned: true },
      },
      // In Sprint Q3 (stale metadata says Q4, relational sprint_id says Q3) -> excluded from Q4
      {
        id: 'q3-done',
        title: 'Q3 Done',
        status: 'complete',
        sprint_id: sprintQ3Id,
        created_at: '2026-09-15T00:00:00.000Z',
        metadata: { sprint: 'Sprint Q4' },
      },
      // Project backlog items not assigned to Q4
      {
        id: 'backlog-1',
        title: 'Backlog 1',
        status: 'not_started',
        sprint_id: null,
        created_at: '2026-09-01T00:00:00.000Z',
        metadata: {},
      },
      {
        id: 'backlog-unplanned',
        title: 'Backlog Unplanned',
        status: 'unplanned',
        sprint_id: null,
        created_at: '2026-09-01T00:00:00.000Z',
        metadata: { is_unplanned: true },
      },
    ];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          is: vi.fn().mockImplementation(() => b),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'proj-1', name: 'Tracker', slug: 'tracker', tenant_id: 't1', settings: {} },
            error: null,
          }),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'sprints') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          or: vi.fn().mockImplementation(() => b),
          then: (resolve: any) =>
            Promise.resolve({ data: [{ id: sprintQ4Id, name: 'Sprint Q4' }], error: null }).then(resolve),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'work_items') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              is: vi.fn().mockResolvedValue({ data: mockItems, error: null }),
            }),
          }),
        };
      }
      if (table === 'sprint_events') {
        const eb: any = {
          eq: vi.fn().mockImplementation(() => eb),
          gte: vi.fn().mockImplementation(() => eb),
          order: vi.fn().mockResolvedValue({ data: [], error: null }),
        };
        return { select: vi.fn().mockReturnValue(eb) };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    const req = new NextRequest(
      `http://localhost:3000/api/v1/projects/proj-1/analytics/cfd?startDate=2026-10-01&endDate=2026-10-02&sprint_id=${sprintQ4Id}`
    );
    const res = await getCfdHandler(req, { params: Promise.resolve({ projectId: 'proj-1' }) });
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.scope).toBe('sprint');
    expect(body.sprint_id).toBe(sprintQ4Id);
    // Sprint Q4 series strictly counts 1 complete, 1 not_started, 1 unplanned
    expect(body.series[0]).toMatchObject({
      complete: 1,
      not_started: 1,
      unplanned: 1,
    });
    // Project-wide series preserves multi-sprint totals (2 complete, 2 not_started, 2 unplanned)
    expect(body.project_series[0]).toMatchObject({
      complete: 2,
      not_started: 2,
      unplanned: 2,
    });

    // Explicit ?scope=project returns multi-sprint project_series as primary series
    const projReq = new NextRequest(
      `http://localhost:3000/api/v1/projects/proj-1/analytics/cfd?startDate=2026-10-01&endDate=2026-10-02&sprint_id=${sprintQ4Id}&scope=project`
    );
    const projRes = await getCfdHandler(projReq, { params: Promise.resolve({ projectId: 'proj-1' }) });
    const projBody = await projRes.json();
    expect(projBody.scope).toBe('project');
    expect(projBody.series[0]).toMatchObject({
      complete: 2,
      not_started: 2,
      unplanned: 2,
    });
  });

  it('defaults to This Sprint in CumulativeFlowChart and switches to All Sprints when toggled', () => {
    const sprintSeries: CfdDataPoint[] = [
      { date: '2026-10-01', complete: 2, in_review: 1, in_progress: 3, not_started: 4, unplanned: 1 },
      { date: '2026-10-02', complete: 3, in_review: 1, in_progress: 2, not_started: 4, unplanned: 1 },
    ];
    const projectSeries: CfdDataPoint[] = [
      { date: '2026-10-01', complete: 25, in_review: 2, in_progress: 5, not_started: 40, unplanned: 6 },
      { date: '2026-10-02', complete: 26, in_review: 2, in_progress: 4, not_started: 40, unplanned: 6 },
    ];

    const { container } = render(
      <CumulativeFlowChart
        data={sprintSeries}
        projectData={projectSeries}
        sprintName="Sprint Q4"
        today="2026-10-10"
      />
    );

    expect(screen.getByTestId('cfd-context-scope-toggle')).toBeInTheDocument();
    expect(screen.getByTestId('cfd-scope-subtitle')).toHaveTextContent(
      'Scoped to selected sprint'
    );

    // Hover column 0 -> sprint total = 2+1+3+4+1 = 11 items
    const col0 = container.querySelector('rect[data-testid="cfd-hover-column-0"]');
    fireEvent.mouseEnter(col0!);
    expect(screen.getByTestId('cfd-tooltip-total')).toHaveTextContent('Total: 11 items');

    // Toggle to All Sprints (Project)
    fireEvent.click(screen.getByTestId('cfd-context-project'));
    expect(screen.getByTestId('cfd-scope-subtitle')).toHaveTextContent(
      'Project-wide multi-sprint totals'
    );

    const col0After = container.querySelector('rect[data-testid="cfd-hover-column-0"]');
    fireEvent.mouseEnter(col0After!);
    // Project total = 25+2+5+40+6 = 78 items
    expect(screen.getByTestId('cfd-tooltip-total')).toHaveTextContent('Total: 78 items');
  });

  it('resolves legacy settings sprint IDs to canonical relational sprint assignments', async () => {
    vi.spyOn(authGuard, 'authenticate').mockResolvedValue({
      errorResponse: null as any,
      context: {
        tenant: { id: 't1', slug: 'demo-tenant' } as any,
        userId: 'u1',
        role: 'member',
      },
    });

    const sprintQ4Id = '11111111-1111-4111-8111-111111111111';
    const mockItems = [
      {
        id: 'relational-q4-item',
        title: 'Assigned through canonical sprint',
        status: 'complete',
        sprint_id: sprintQ4Id,
        created_at: '2026-10-01T00:00:00.000Z',
        metadata: { sprint: 'Sprint Q4' },
      },
    ];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          is: vi.fn().mockImplementation(() => b),
          maybeSingle: vi.fn().mockResolvedValue({
            data: {
              id: 'proj-1',
              name: 'Tracker',
              slug: 'tracker',
              tenant_id: 't1',
              settings: {
                sprint_settings: {
                  sprints: [{ id: 'sprint-q4', name: 'Sprint Q4', status: 'active' }],
                },
              },
            },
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
          or: vi.fn().mockImplementation(() => b),
          then: (resolve: any) => {
            const matchesCanonicalLookup =
              filters.get('name') === 'Sprint Q4' || filters.get('id') === sprintQ4Id;
            return Promise.resolve({
              data: matchesCanonicalLookup
                ? [{ id: sprintQ4Id, name: 'Sprint Q4', project_id: 'proj-1' }]
                : [],
              error: null,
            }).then(resolve);
          },
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'work_items') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              is: vi.fn().mockResolvedValue({ data: mockItems, error: null }),
            }),
          }),
        };
      }
      if (table === 'sprint_events') {
        const eb: any = {
          eq: vi.fn().mockImplementation(() => eb),
          order: vi.fn().mockResolvedValue({ data: [], error: null }),
        };
        return { select: vi.fn().mockReturnValue(eb) };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    const req = new NextRequest(
      'http://localhost:3000/api/v1/projects/proj-1/analytics/cfd?startDate=2026-10-01&endDate=2026-10-01&sprint_id=sprint-q4'
    );
    const res = await getCfdHandler(req, { params: Promise.resolve({ projectId: 'proj-1' }) });
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.sprint_id).toBe(sprintQ4Id);
    expect(body.series[0]).toMatchObject({ complete: 1 });
  });

  it('reconstructs sprint membership by day from recorded scope events', () => {
    const sprintQ4Id = '11111111-1111-4111-8111-111111111111';
    const identifiers = new Set([sprintQ4Id, 'Sprint Q4']);
    const movedIn = {
      id: 'moved-in',
      status: 'not_started',
      sprint_id: sprintQ4Id,
      created_at: '2026-10-01T00:00:00.000Z',
      metadata: { sprint: 'Sprint Q4' },
    };
    const movedOut = {
      id: 'moved-out',
      status: 'not_started',
      sprint_id: null,
      created_at: '2026-10-01T00:00:00.000Z',
      metadata: {},
    };
    const events = [
      {
        work_item_id: 'moved-in',
        event_type: 'scope_added',
        sprint_id: sprintQ4Id,
        occurred_at: '2026-10-04T10:00:00.000Z',
      },
      {
        work_item_id: 'moved-out',
        event_type: 'scope_added',
        sprint_id: sprintQ4Id,
        occurred_at: '2026-10-02T10:00:00.000Z',
      },
      {
        work_item_id: 'moved-out',
        event_type: 'scope_removed',
        sprint_id: sprintQ4Id,
        occurred_at: '2026-10-05T10:00:00.000Z',
      },
    ];

    const series = generateCfdSeries(
      [movedIn, movedOut],
      events,
      '2026-10-01',
      '2026-10-06',
      {},
      { sprintMembership: { identifiers, primarySprintId: sprintQ4Id } }
    );

    expect(series.map((d) => d.not_started)).toEqual([0, 1, 1, 2, 1, 1]);
  });

  it('paginates project work item reads beyond the first PostgREST page', async () => {
    vi.spyOn(authGuard, 'authenticate').mockResolvedValue({
      errorResponse: null as any,
      context: {
        tenant: { id: 't1', slug: 'demo-tenant' } as any,
        userId: 'u1',
        role: 'member',
      },
    });

    const mockItems = Array.from({ length: 1001 }, (_, idx) => ({
      id: `item-${idx}`,
      title: `Item ${idx}`,
      status: 'complete',
      sprint_id: null,
      created_at: '2026-10-01T00:00:00.000Z',
      metadata: {},
    }));

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          is: vi.fn().mockImplementation(() => b),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'proj-1', name: 'Tracker', slug: 'tracker', tenant_id: 't1', settings: {} },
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
            Promise.resolve({ data: mockItems.slice(from, to + 1), error: null })
          ),
        };
        return { select: vi.fn().mockReturnValue(wb) };
      }
      if (table === 'sprint_events') {
        const eb: any = {
          eq: vi.fn().mockImplementation(() => eb),
          order: vi.fn().mockResolvedValue({ data: [], error: null }),
        };
        return { select: vi.fn().mockReturnValue(eb) };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    const req = new NextRequest(
      'http://localhost:3000/api/v1/projects/proj-1/analytics/cfd?startDate=2026-10-01&endDate=2026-10-01'
    );
    const res = await getCfdHandler(req, { params: Promise.resolve({ projectId: 'proj-1' }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.series[0].complete).toBe(1001);
  });

  it('uses the latest elapsed project dates for All Sprints rolling windows', () => {
    const projectSeries: CfdDataPoint[] = Array.from({ length: 25 }, (_, idx) => ({
      date: `2026-10-${String(idx + 1).padStart(2, '0')}`,
      complete: 1,
      in_review: 0,
      in_progress: 0,
      not_started: 0,
      unplanned: 0,
    }));

    expect(
      clampSeriesToHorizon(projectSeries, '14D', {
        sprintEndDate: '2026-10-10',
        today: '2026-10-25',
        capAtSprintEnd: false,
      }).at(-1)?.date
    ).toBe('2026-10-25');

    const { container } = render(
      <CumulativeFlowChart
        data={projectSeries}
        projectData={projectSeries}
        initialTimeWindow="14D"
        sprintEndDate="2026-10-10"
        today="2026-10-25"
      />
    );

    expect(container.querySelectorAll('rect[data-testid^="cfd-hover-column-"]').length).toBe(10);
    fireEvent.click(screen.getByTestId('cfd-context-project'));
    expect(container.querySelectorAll('rect[data-testid^="cfd-hover-column-"]').length).toBe(14);
    expect(container.querySelector('rect[data-testid="cfd-hover-column-13"]')).not.toBeNull();
  });

  it('TASK-TRK-CFD-SPRINT-TO-DATE-BOUNDED-SERIES: defaults API range to [sprintStart, min(sprintEnd, today)] and supports cap_to_today with sprint attribution', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-10T12:00:00.000Z'));

    vi.spyOn(authGuard, 'authenticate').mockResolvedValue({
      errorResponse: null as any,
      context: {
        tenant: { id: 't1', slug: 'demo-tenant' } as any,
        userId: 'u1',
        role: 'member',
      },
    });

    const sprintQ4Id = '11111111-1111-4111-8111-111111111111';
    const otherSprintId = '22222222-2222-4222-8222-222222222222';
    const mockItems = [
      {
        id: 'q4-item',
        title: 'Q4 Task',
        status: 'in_progress',
        sprint_id: sprintQ4Id,
        created_at: '2026-10-01T00:00:00.000Z',
        metadata: { sprint: 'Sprint Q4' },
      },
      {
        id: 'other-item',
        title: 'Other Sprint Task',
        status: 'complete',
        sprint_id: otherSprintId,
        created_at: '2026-10-01T00:00:00.000Z',
        metadata: { sprint: 'Sprint Q3' },
      },
    ];

    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          is: vi.fn().mockImplementation(() => b),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'proj-1', name: 'Tracker', slug: 'tracker', tenant_id: 't1', settings: {} },
            error: null,
          }),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'sprints') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          or: vi.fn().mockImplementation(() => b),
          then: (resolve: any) =>
            Promise.resolve({
              data: [
                {
                  id: sprintQ4Id,
                  name: 'Sprint Q4',
                  project_id: 'proj-1',
                  started_at: '2026-10-05T00:00:00.000Z',
                  ends_at: '2026-10-30T23:59:59.000Z',
                },
              ],
              error: null,
            }).then(resolve),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'work_items') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              is: vi.fn().mockResolvedValue({ data: mockItems, error: null }),
            }),
          }),
        };
      }
      if (table === 'sprint_events') {
        const eb: any = {
          eq: vi.fn().mockImplementation(() => eb),
          order: vi.fn().mockResolvedValue({ data: [], error: null }),
        };
        return { select: vi.fn().mockReturnValue(eb) };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    // 1. Omitted startDate/endDate resolves to sprint start (Oct 05) capped at today (Oct 10)
    const defaultReq = new NextRequest(
      `http://localhost:3000/api/v1/projects/proj-1/analytics/cfd?sprint_id=${sprintQ4Id}`
    );
    const defaultRes = await getCfdHandler(defaultReq, { params: Promise.resolve({ projectId: 'proj-1' }) });
    expect(defaultRes.status).toBe(200);
    const defaultBody = await defaultRes.json();

    expect(defaultBody.start_date).toBe('2026-10-05');
    expect(defaultBody.end_date).toBe('2026-10-10');
    expect(defaultBody.series).toHaveLength(6);
    expect(defaultBody.series[0]).toMatchObject({ date: '2026-10-05', in_progress: 1, complete: 0 });
    expect(defaultBody.series.at(-1)).toMatchObject({ date: '2026-10-10', in_progress: 1, complete: 0 });

    // 2. Explicit future endDate with ?cap_to_today=true caps at today (Oct 10) without 400 error on >120d sprint span
    const cappedReq = new NextRequest(
      `http://localhost:3000/api/v1/projects/proj-1/analytics/cfd?startDate=2026-09-01&endDate=2027-02-01&cap_to_today=true&sprint_id=${sprintQ4Id}`
    );
    const cappedRes = await getCfdHandler(cappedReq, { params: Promise.resolve({ projectId: 'proj-1' }) });
    expect(cappedRes.status).toBe(200);
    const cappedBody = await cappedRes.json();
    expect(cappedBody.end_date).toBe('2026-10-10');
    expect(cappedBody.series.at(-1)?.date).toBe('2026-10-10');
    expect(cappedBody.series.at(-1)).toMatchObject({ in_progress: 1, complete: 0 });
  });

  it('TASK-TRK-CFD-SPRINT-TO-DATE-BOUNDED-SERIES: bounds Sprint to Date to [sprintStartDate, min(sprintEndDate, today)] and handles ISO timestamps', () => {
    const mixedSeries: CfdDataPoint[] = [
      { date: '2026-09-29T00:00:00.000Z', complete: 1, in_review: 0, in_progress: 0, not_started: 0, unplanned: 0 },
      { date: '2026-10-01T00:00:00.000Z', complete: 2, in_review: 0, in_progress: 1, not_started: 2, unplanned: 0 },
      { date: '2026-10-05T12:00:00.000Z', complete: 3, in_review: 1, in_progress: 1, not_started: 0, unplanned: 0 },
      { date: '2026-10-12T00:00:00.000Z', complete: 3, in_review: 1, in_progress: 1, not_started: 0, unplanned: 0 },
    ];

    const bounded = clampSeriesToHorizon(mixedSeries, 'Sprint to Date', {
      sprintStartDate: '2026-10-01',
      sprintEndDate: '2026-10-20',
      today: '2026-10-05',
    });

    expect(bounded.map((d) => d.date.slice(0, 10))).toEqual(['2026-10-01', '2026-10-05']);

    // Restoring Sprint to Date after a promoted sub-window calls onApplyWindowToPage with full sprint bounds
    const onApplyWindowToPage = vi.fn();
    const subWindowSeries: CfdDataPoint[] = [
      { date: '2026-10-04', complete: 2, in_review: 1, in_progress: 1, not_started: 1, unplanned: 0 },
      { date: '2026-10-06', complete: 3, in_review: 1, in_progress: 1, not_started: 0, unplanned: 0 },
    ];

    render(
      <CumulativeFlowChart
        data={subWindowSeries}
        initialTimeWindow="14D"
        sprintStartDate="2026-10-01"
        sprintEndDate="2026-10-20"
        today="2026-10-10"
        onApplyWindowToPage={onApplyWindowToPage}
      />
    );

    fireEvent.click(screen.getByTestId('cfd-window-sprint-to-date'));
    expect(onApplyWindowToPage).toHaveBeenCalledWith('2026-10-01', '2026-10-20');
  });

  it('PR-183 Comment 1: does not reset page dates when clicking Sprint to Date under All Sprints', () => {
    const onApplyWindowToPage = vi.fn();
    const sprintSeries: CfdDataPoint[] = [
      { date: '2026-11-01', complete: 1, in_review: 0, in_progress: 1, not_started: 0, unplanned: 0 },
      { date: '2026-11-10', complete: 2, in_review: 0, in_progress: 0, not_started: 0, unplanned: 0 },
    ];
    const projectSeries: CfdDataPoint[] = [
      { date: '2026-11-01', complete: 5, in_review: 1, in_progress: 2, not_started: 3, unplanned: 0 },
      { date: '2026-11-14', complete: 7, in_review: 1, in_progress: 1, not_started: 2, unplanned: 0 },
    ];

    render(
      <CumulativeFlowChart
        data={sprintSeries}
        projectData={projectSeries}
        initialContextScope="project"
        initialTimeWindow="14D"
        sprintStartDate="2026-10-01"
        sprintEndDate="2026-10-31"
        today="2026-11-14"
        onApplyWindowToPage={onApplyWindowToPage}
      />
    );

    fireEvent.click(screen.getByTestId('cfd-window-sprint-to-date'));
    expect(onApplyWindowToPage).not.toHaveBeenCalled();
  });

  it('PR-183 Comment 2: treats non-overlapping custom ranges and not-yet-started sprints as empty while keeping scope controls available', async () => {
    // 1. Non-overlapping custom page range (Nov 1-7) with sprint starting Nov 15
    const nov1To7: CfdDataPoint[] = [
      { date: '2026-11-01', complete: 2, in_review: 1, in_progress: 1, not_started: 3, unplanned: 0 },
      { date: '2026-11-07', complete: 3, in_review: 1, in_progress: 1, not_started: 2, unplanned: 0 },
    ];

    expect(
      clampSeriesToHorizon(nov1To7, 'Sprint to Date', {
        sprintStartDate: '2026-11-15',
        sprintEndDate: '2026-11-30',
        today: '2026-11-10',
      })
    ).toEqual([]);

    expect(
      clampSeriesToHorizon(nov1To7, 'Full Sprint', {
        sprintStartDate: '2026-11-15',
        sprintEndDate: '2026-11-30',
        today: '2026-11-10',
      })
    ).toEqual([]);

    // 2. Upcoming sprint (Nov 15-30) when today is Nov 10 -> Sprint to Date is empty (no future leak), Full Sprint shows Nov 15-30
    const upcomingData: CfdDataPoint[] = [
      { date: '2026-11-15', complete: 0, in_review: 0, in_progress: 0, not_started: 4, unplanned: 0 },
      { date: '2026-11-30', complete: 0, in_review: 0, in_progress: 0, not_started: 4, unplanned: 0 },
    ];

    expect(
      clampSeriesToHorizon(upcomingData, 'Sprint to Date', {
        sprintStartDate: '2026-11-15',
        sprintEndDate: '2026-11-30',
        today: '2026-11-10',
      })
    ).toEqual([]);

    expect(
      clampSeriesToHorizon(upcomingData, 'Full Sprint', {
        sprintStartDate: '2026-11-15',
        sprintEndDate: '2026-11-30',
        today: '2026-11-10',
      })
    ).toHaveLength(2);

    // Chart renders empty state WITH header scope controls so user can toggle to All Sprints
    render(
      <CumulativeFlowChart
        data={nov1To7}
        projectData={nov1To7}
        sprintStartDate="2026-11-15"
        sprintEndDate="2026-11-30"
        today="2026-11-10"
      />
    );

    expect(screen.getByTestId('cfd-empty-state')).toBeInTheDocument();
    expect(screen.getByTestId('cfd-context-project')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('cfd-context-project'));
    expect(screen.queryByTestId('cfd-empty-state')).toBeNull();

    // 3. API default request for an upcoming sprint returns empty sprint series instead of pre-sprint point
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-10T12:00:00.000Z'));
    vi.spyOn(authGuard, 'authenticate').mockResolvedValue({
      errorResponse: null as any,
      context: {
        tenant: { id: 't1', slug: 'demo-tenant' } as any,
        userId: 'u1',
        role: 'member',
      },
    });
    const upcomingSprintId = '33333333-3333-4333-8333-333333333333';
    (supabaseAdmin.from as any).mockImplementation((table: string) => {
      if (table === 'projects') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          is: vi.fn().mockImplementation(() => b),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'proj-1', name: 'Tracker', slug: 'tracker', tenant_id: 't1', settings: {} },
            error: null,
          }),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      if (table === 'sprints') {
        const b: any = {
          eq: vi.fn().mockImplementation(() => b),
          or: vi.fn().mockImplementation(() => b),
          then: (resolve: any) =>
            Promise.resolve({
              data: [
                {
                  id: upcomingSprintId,
                  name: 'Upcoming Sprint',
                  project_id: 'proj-1',
                  started_at: '2026-11-15T00:00:00.000Z',
                  ends_at: '2026-11-30T23:59:59.000Z',
                },
              ],
              error: null,
            }).then(resolve),
        };
        return { select: vi.fn().mockReturnValue(b) };
      }
      return { select: vi.fn().mockReturnValue({ data: [], error: null }) };
    });

    const upcomingReq = new NextRequest(
      `http://localhost:3000/api/v1/projects/proj-1/analytics/cfd?sprint_id=${upcomingSprintId}`
    );
    const upcomingRes = await getCfdHandler(upcomingReq, { params: Promise.resolve({ projectId: 'proj-1' }) });
    expect(upcomingRes.status).toBe(200);
    const upcomingBody = await upcomingRes.json();
    expect(upcomingBody.series).toEqual([]);
    expect(upcomingBody.sprint_series).toEqual([]);
  });

  it('PR-183 Comment 3: chunks CFD requests exceeding 120 days so Full Sprint retains the complete sprint runway', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const urlStr = String(input);
      requestedUrls.push(urlStr);
      if (urlStr.includes('/analytics/cfd')) {
        const u = new URL(urlStr, 'http://localhost:3000');
        const start = u.searchParams.get('startDate')!;
        const end = u.searchParams.get('endDate')!;
        return Promise.resolve({
          ok: true,
          json: async () => ({
            series: [
              { date: start, complete: 1, in_review: 0, in_progress: 1, not_started: 1, unplanned: 0 },
              { date: end, complete: 2, in_review: 0, in_progress: 0, not_started: 1, unplanned: 0 },
            ],
            project_series: [
              { date: start, complete: 5, in_review: 0, in_progress: 1, not_started: 1, unplanned: 0 },
              { date: end, complete: 6, in_review: 0, in_progress: 0, not_started: 1, unplanned: 0 },
            ],
            sprint_membership_mode: 'current_membership',
          }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({}),
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() =>
      useSprintTelemetry({
        tenantSlug: 'demo-tenant',
        projectSlug: 'tracker',
        selectedSprintId: 'sprint-long',
        startDate: '2026-10-01',
        endDate: '2027-02-15',
      })
    );

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    const cfdUrls = requestedUrls.filter((u) => u.includes('/analytics/cfd'));
    expect(cfdUrls).toHaveLength(2);
    expect(cfdUrls[0]).toContain('startDate=2026-10-01&endDate=2027-01-28');
    expect(cfdUrls[1]).toContain('startDate=2027-01-29&endDate=2027-02-15');
    expect(result.current.cfdData[0].date).toBe('2026-10-01');
    expect(result.current.cfdData.at(-1)?.date).toBe('2027-02-15');
    expect(result.current.cfdProjectData.at(-1)?.date).toBe('2027-02-15');
    expect(result.current.cfdMembershipMode).toBe('current_membership');
  });

  it('PR-184 Comment 6: does not fall back to future dates in All Sprints rolling windows (14D/30D) for upcoming sprints', () => {
    const upcomingProjectSeries: CfdDataPoint[] = [
      { date: '2026-12-14', complete: 0, in_review: 0, in_progress: 0, not_started: 4, unplanned: 0 },
      { date: '2026-12-21', complete: 0, in_review: 0, in_progress: 0, not_started: 4, unplanned: 0 },
      { date: '2026-12-28', complete: 0, in_review: 0, in_progress: 0, not_started: 4, unplanned: 0 },
    ];

    expect(
      clampSeriesToHorizon(upcomingProjectSeries, '14D', {
        sprintStartDate: null,
        sprintEndDate: '2026-12-28',
        today: '2026-12-07',
        capAtSprintEnd: false,
      })
    ).toEqual([]);

    expect(
      clampSeriesToHorizon(upcomingProjectSeries, '30D', {
        sprintStartDate: null,
        sprintEndDate: '2026-12-28',
        today: '2026-12-07',
        capAtSprintEnd: false,
      })
    ).toEqual([]);

    const { container } = render(
      <CumulativeFlowChart
        data={upcomingProjectSeries}
        projectData={upcomingProjectSeries}
        initialContextScope="project"
        initialTimeWindow="14D"
        sprintStartDate="2026-12-14"
        sprintEndDate="2026-12-28"
        today="2026-12-07"
      />
    );

    expect(screen.getByTestId('cfd-empty-state')).toBeInTheDocument();
    expect(container.querySelectorAll('rect[data-testid^="cfd-hover-column-"]')).toHaveLength(0);
  });
});
