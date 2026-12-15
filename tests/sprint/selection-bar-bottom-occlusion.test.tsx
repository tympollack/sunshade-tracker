import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { BulkActionsToolbar } from '@/components/BulkActionsToolbar';
import { ProjectWorkspaceView } from '@/components/views/ProjectWorkspaceView';
import { StatusDefinition, WorkItem } from '@/types/tracker';

const mockPush = vi.fn();
const mockReplace = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    prefetch: vi.fn(),
  }),
  usePathname: () => '/sunshade/tracker',
}));

vi.mock('@/lib/supabase-browser', () => ({
  createBrowserClient: () => ({
    auth: {
      getUser: vi.fn().mockResolvedValue({
        data: { user: { id: 'user-1', email: 'builder@sunshade.icu' } },
      }),
      getSession: vi.fn().mockResolvedValue({
        data: { session: { access_token: 'tok-1', user: { id: 'user-1', email: 'builder@sunshade.icu' } } },
      }),
    },
  }),
}));

const sampleItems: WorkItem[] = [
  {
    id: 'item-1',
    tenant_id: 't1',
    project_id: 'p1',
    external_ref_id: 'TRK-1',
    title: 'Bottom Backlog Item',
    description: null,
    item_type: 'task',
    status: 'planned',
    parent_id: null,
    assignee: 'Tymz',
    order_index: 1000,
    metadata: { story_points: 2 },
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  },
];

const sampleProjectSettings = {
  schema_version: 1,
  statuses: [
    { id: 'planned', label: 'Planned', color: '#64748b', order: 1000 },
    { id: 'in_progress', label: 'In Progress', color: '#0ea5e9', order: 2000 },
    { id: 'complete', label: 'Complete', color: '#10b981', order: 3000 },
  ],
  hierarchy: [
    { level: 1, type: 'story', label: 'Story', color: '#0ea5e9', allowed_parents: [] },
    { level: 2, type: 'task', label: 'Task', color: '#10b981', allowed_parents: ['story'] },
  ],
  sprint_settings: {
    sprints: [{ id: 's1', name: 'Sprint 2026-Q4', status: 'active' as const }],
  },
};

describe('BUG-TRK-SELECTION-BAR-BOTTOM-OCCLUSION: Bottom Scroll Clearance for Multi-Select Floating Bar', () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalFetch = globalThis.fetch;
  const originalMatchMedia = window.matchMedia;

  let resizeObservers: Array<{
    callback: ResizeObserverCallback;
    target: Element | null;
  }> = [];

  beforeEach(() => {
    resizeObservers = [];

    globalThis.ResizeObserver = class MockResizeObserver {
      private cb: ResizeObserverCallback;
      private target: Element | null = null;

      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }

      observe(target: Element) {
        this.target = target;
        resizeObservers.push({ callback: this.cb, target });
      }

      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('768px'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/v1/tenants/me')) {
        return new Response(
          JSON.stringify({
            user: { id: 'user-1', email: 'builder@sunshade.icu', full_name: 'Tymz' },
            workspaces: [
              {
                id: 't1',
                slug: 'sunshade',
                name: 'SunShade',
                tier: 'pro',
                role: 'owner',
                api_key_preview: null,
                projects: [{ id: 'p1', slug: 'tracker', name: 'Tracker', settings: sampleProjectSettings }],
              },
            ],
            members: [{ user_id: 'user-1', full_name: 'Tymz', email: 'builder@sunshade.icu', role: 'owner' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/settings')) {
        return new Response(
          JSON.stringify({
            settings: sampleProjectSettings,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/v1/projects')) {
        return new Response(
          JSON.stringify({
            projects: [{ id: 'p1', slug: 'tracker', name: 'Tracker', settings: sampleProjectSettings }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/v1/items')) {
        return new Response(
          JSON.stringify({
            items: sampleItems,
            latestAt: '2026-12-01T00:00:00Z',
            coldCount: 0,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/v1/notifications')) {
        return new Response(JSON.stringify({ unreadCount: 0, notifications: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/v1/sprints')) {
        return new Response(JSON.stringify({ sprints: sampleProjectSettings.sprint_settings.sprints }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
    globalThis.fetch = originalFetch;
    window.matchMedia = originalMatchMedia;
    vi.clearAllMocks();
  });

  const mockStatuses: StatusDefinition[] = [
    { id: 'planned', label: 'Planned', color: '#64748b', order: 1000 },
    { id: 'complete', label: 'Complete', color: '#10b981', order: 2000 },
  ];

  it('positions BulkActionsToolbar above MobileBottomNav on mobile and reports measured height changes', () => {
    const onHeightChange = vi.fn();

    const { rerender } = render(
      <BulkActionsToolbar
        selectedCount={2}
        availableSprints={['Sprint 2026-Q4']}
        statuses={mockStatuses}
        onMoveToSprint={vi.fn()}
        onSetStatus={vi.fn()}
        onAssignMember={vi.fn()}
        onAdjustPoints={vi.fn()}
        onDeleteSelected={vi.fn()}
        onClearSelection={vi.fn()}
        onHeightChange={onHeightChange}
      />
    );

    const toolbar = screen.getByTestId('bulk-actions-toolbar');
    expect(toolbar.className).toContain('bottom-[calc(4.5rem+env(safe-area-inset-bottom,0px))]');
    expect(toolbar.className).toContain('md:bottom-6');

    // Dismiss button meets 32x32 minimum mobile tap target
    const dismissBtn = screen.getByTestId('bulk-actions-dismiss');
    expect(dismissBtn.className).toContain('min-w-[32px]');
    expect(dismissBtn.className).toContain('min-h-[32px]');

    // Simulate ResizeObserver reporting a wrapped 118px bar height
    vi.spyOn(toolbar, 'getBoundingClientRect').mockReturnValue({
      height: 118,
      width: 360,
      top: 0,
      left: 0,
      right: 360,
      bottom: 118,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const obs = resizeObservers.find((o) => o.target === toolbar);
    expect(obs).toBeDefined();
    act(() => {
      obs!.callback([], {} as ResizeObserver);
    });
    expect(onHeightChange).toHaveBeenCalledWith(118);

    // When selection is cleared, height resets to 0
    rerender(
      <BulkActionsToolbar
        selectedCount={0}
        availableSprints={['Sprint 2026-Q4']}
        statuses={mockStatuses}
        onMoveToSprint={vi.fn()}
        onSetStatus={vi.fn()}
        onAssignMember={vi.fn()}
        onAdjustPoints={vi.fn()}
        onDeleteSelected={vi.fn()}
        onClearSelection={vi.fn()}
        onHeightChange={onHeightChange}
      />
    );
    expect(onHeightChange).toHaveBeenLastCalledWith(0);
  });

  it('reserves bottom scroll clearance in ProjectWorkspaceView when multi-select bar is active and removes it on clear', async () => {
    render(
      <ProjectWorkspaceView
        tenantSlug="sunshade"
        projectSlug="tracker"
        searchParams={{ tab: 'sprint' }}
      />
    );

    await screen.findByTestId('select-all-backlog');
    const selectBtn = await screen.findByLabelText('Select Bottom Backlog Item');
    expect(screen.queryByTestId('selection-bar-scroll-clearance')).not.toBeInTheDocument();

    fireEvent.click(selectBtn);

    const clearance = await screen.findByTestId('selection-bar-scroll-clearance');
    expect(clearance).toBeInTheDocument();
    // Default desktop fallback: 64 + 24 + 24 = 112px
    expect(clearance).toHaveStyle({ height: '112px' });

    // Simulate floating bar wrapping to 132px height -> clearance adapts to 132 + 24 + 24 = 180px
    const toolbar = screen.getByTestId('bulk-actions-toolbar');
    vi.spyOn(toolbar, 'getBoundingClientRect').mockReturnValue({
      height: 132,
      width: 600,
      top: 0,
      left: 0,
      right: 600,
      bottom: 132,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const obs = resizeObservers.find((o) => o.target === toolbar);
    expect(obs).toBeDefined();
    act(() => {
      obs!.callback([], {} as ResizeObserver);
    });

    await waitFor(() => {
      expect(screen.getByTestId('selection-bar-scroll-clearance')).toHaveStyle({ height: '180px' });
    });

    // Clearing selection removes both the floating bar and the bottom clearance spacer
    fireEvent.click(screen.getByTestId('bulk-actions-dismiss'));
    expect(screen.queryByTestId('bulk-actions-toolbar')).not.toBeInTheDocument();
    expect(screen.queryByTestId('selection-bar-scroll-clearance')).not.toBeInTheDocument();
  });
});
