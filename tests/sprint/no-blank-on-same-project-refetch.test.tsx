import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ProjectWorkspaceView } from '@/components/views/ProjectWorkspaceView';
import { clearProjectCache } from '@/context/ProjectDataContext';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => '/sunshade/all',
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

const sampleProjectSettings = {
  schema_version: 1,
  statuses: [
    { id: 'planned', label: 'Planned', color: '#64748b', order: 1000 },
    { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 1500 },
    { id: 'complete', label: 'Complete', color: '#10b981', order: 2000, is_completed: true },
  ],
  hierarchy: [
    { level: 1, type: 'story', label: 'Story', color: '#0ea5e9', allowed_parents: [] },
  ],
  sprint_settings: {
    sprints: [
      { id: 's-active', name: 'Sprint 2026-Q4', status: 'active' as const },
    ],
  },
};

const sampleItem = {
  id: 'item-1',
  tenant_id: 't1',
  project_id: 'p1',
  external_ref_id: 'TRK-1',
  title: 'Keep Sprint Table Mounted Story',
  description: null,
  item_type: 'story',
  status: 'planned',
  parent_id: null,
  order_index: 1000,
  sprint_id: 's-active',
  metadata: { sprint: 'Sprint 2026-Q4', sprint_id: 's-active', story_points: 3 },
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
};

describe('Sprint Planning smooth same-project refetch', () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalFetch = globalThis.fetch;
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    localStorage.clear();
    clearProjectCache();

    globalThis.ResizeObserver = class MockResizeObserver {
      observe() {}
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
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
    globalThis.fetch = originalFetch;
    window.matchMedia = originalMatchMedia;
    clearProjectCache();
    vi.restoreAllMocks();
  });

  it('does not blank the Sprint Planning table with a loading skeleton on same-project refetch in All Projects mode', async () => {
    let holdRefetch = false;
    let refetchStarted = false;
    let resolveRefetchItems: ((res: Response) => void) | null = null;

    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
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
      if (url.includes('/api/v1/projects')) {
        return new Response(
          JSON.stringify({
            projects: [{ id: 'p1', slug: 'tracker', name: 'Tracker', settings: sampleProjectSettings }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/v1/sprints')) {
        return new Response(
          JSON.stringify({ sprints: sampleProjectSettings.sprint_settings.sprints }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/v1/notifications')) {
        return new Response(JSON.stringify({ unreadCount: 0, notifications: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/v1/items') && init?.method === 'PATCH') {
        return new Response(
          JSON.stringify({ item: { ...sampleItem, status: 'in_progress' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/v1/items')) {
        if (holdRefetch && !refetchStarted) {
          refetchStarted = true;
          return new Promise<Response>((resolve) => {
            resolveRefetchItems = resolve;
          });
        }
        return new Response(
          JSON.stringify({
            items: [sampleItem],
            latest_at: '2026-12-01T00:00:00Z',
            cold_count: 0,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    render(
      <ProjectWorkspaceView
        tenantSlug="sunshade"
        projectSlug="all"
        searchParams={{ tab: 'sprint' }}
      />
    );

    // Wait for initial load to render the item row
    expect(await screen.findByText('Keep Sprint Table Mounted Story')).toBeInTheDocument();
    expect(screen.queryByTestId('sprint-loading-skeleton')).not.toBeInTheDocument();

    // Trigger a manual refresh (same code path mutations call via fetchData)
    holdRefetch = true;
    const refreshBtn = screen.getByTitle('Refresh');
    fireEvent.click(refreshBtn);

    // While the refetch is still in flight, the table MUST stay visible without skeleton blanking
    await waitFor(() => {
      expect(refetchStarted).toBe(true);
    });
    expect(screen.queryByTestId('sprint-loading-skeleton')).not.toBeInTheDocument();
    expect(screen.getByText('Keep Sprint Table Mounted Story')).toBeInTheDocument();

    // Resolve the in-flight refetch cleanly
    resolveRefetchItems!(
      new Response(
        JSON.stringify({
          items: [{ ...sampleItem, title: 'Updated Sprint Table Story' }],
          latest_at: '2026-12-01T00:01:00Z',
          cold_count: 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    expect(await screen.findByText('Updated Sprint Table Story')).toBeInTheDocument();
    expect(screen.queryByTestId('sprint-loading-skeleton')).not.toBeInTheDocument();
  });
});
