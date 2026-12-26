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

const sampleProjectSettings = {
  schema_version: 1,
  statuses: [
    { id: 'planned', label: 'Planned', color: '#64748b', order: 1000 },
    { id: 'complete', label: 'Complete', color: '#10b981', order: 2000 },
  ],
  hierarchy: [
    { level: 1, type: 'story', label: 'Story', color: '#0ea5e9', allowed_parents: [] },
  ],
  sprint_settings: {
    sprints: [
      { id: 's-completed', name: 'Sprint 2026-Q1', status: 'completed' as const },
      { id: 's-active', name: 'Sprint 2026-Q4', status: 'active' as const },
    ],
  },
};

function createWorkspaceFetchMock(
  coldCount: number,
  onColdArchiveRequest: () => Promise<Response> | Response
) {
  return vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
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
      return new Response(JSON.stringify({ settings: sampleProjectSettings }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/api/v1/projects')) {
      return new Response(
        JSON.stringify({
          projects: [{ id: 'p1', slug: 'tracker', name: 'Tracker', settings: sampleProjectSettings }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('include_cold_archive=true')) {
      return onColdArchiveRequest();
    }
    if (url.includes('/api/v1/items')) {
      return new Response(
        JSON.stringify({
          items: [],
          latest_at: '2026-12-01T00:00:00Z',
          cold_count: coldCount,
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
}

describe('PR #206 Comment 1: Bounded Cold Archive Auto-Load & Manual Retry', () => {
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

  it('does not loop automatic cold-archive requests after HTTP failure, and preserves manual retry', async () => {
    let coldArchiveAttempts = 0;
    let shouldSucceedNext = false;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    globalThis.fetch = createWorkspaceFetchMock(7, async () => {
      coldArchiveAttempts += 1;
      if (!shouldSucceedNext) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 'cold-item-1',
              tenant_id: 't1',
              project_id: 'p1',
              external_ref_id: 'TRK-99',
              title: 'Archived Story',
              description: null,
              item_type: 'story',
              status: 'complete',
              parent_id: null,
              order_index: 1000,
              metadata: { sprint: 'Sprint 2026-Q1', story_points: 3 },
              created_at: '2026-01-01T00:00:00Z',
              updated_at: '2026-02-01T00:00:00Z',
            },
          ],
          latest_at: '2026-12-01T00:00:00Z',
          cold_count: 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    // Show completed sprints so the auto-hydration effect activates immediately on sprint tab
    localStorage.setItem('tracker_hide_completed_sprints_tracker', 'false');

    render(
      <ProjectWorkspaceView
        tenantSlug="sunshade"
        projectSlug="tracker"
        searchParams={{ tab: 'sprint' }}
      />
    );

    const retryBtn = await screen.findByTestId('sprint-load-cold-archive-btn');
    await waitFor(() => {
      expect(coldArchiveAttempts).toBe(1);
    });

    // Allow microtasks/effects to settle and confirm no continuous retry loop
    await new Promise((r) => setTimeout(r, 80));
    expect(coldArchiveAttempts).toBe(1);
    expect(retryBtn.textContent).toContain('Load All Archived Items (7)');

    // Manual retry succeeds and clears the cold-archive banner
    shouldSucceedNext = true;
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(coldArchiveAttempts).toBe(2);
    });
    await waitFor(() => {
      expect(screen.queryByTestId('sprint-load-cold-archive-btn')).not.toBeInTheDocument();
    });
    errorSpy.mockRestore();
  });

  it('does not loop automatic cold-archive requests when fetch rejects with a network error', async () => {
    let coldArchiveAttempts = 0;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    globalThis.fetch = createWorkspaceFetchMock(4, async () => {
      coldArchiveAttempts += 1;
      throw new TypeError('Failed to fetch');
    });

    localStorage.setItem('tracker_hide_completed_sprints_tracker', 'false');

    render(
      <ProjectWorkspaceView
        tenantSlug="sunshade"
        projectSlug="tracker"
        searchParams={{ tab: 'sprint' }}
      />
    );

    const retryBtn = await screen.findByTestId('sprint-load-cold-archive-btn');
    await waitFor(() => {
      expect(coldArchiveAttempts).toBe(1);
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(coldArchiveAttempts).toBe(1);
    expect(retryBtn.textContent).toContain('Load All Archived Items (4)');
    errorSpy.mockRestore();
  });
});
