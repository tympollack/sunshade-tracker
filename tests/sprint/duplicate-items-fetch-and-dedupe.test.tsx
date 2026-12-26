import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { dedupeItemsById, reconcileDelta, mergeColdArchive } from '@/hooks/useProjectItems';
import {
  clearProjectCache,
  getProjectCache,
  hydratePortfolioProjectCaches,
  preloadPortfolioItems,
  resetPortfolioPreloadState,
} from '@/context/ProjectDataContext';
import { ProjectWorkspaceView } from '@/components/views/ProjectWorkspaceView';
import { WorkItem } from '@/types/tracker';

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

const makeItem = (id: string, overrides: Partial<WorkItem> = {}): WorkItem => ({
  id,
  tenant_id: 't1',
  project_id: 'p1',
  title: `Title ${id}`,
  item_type: 'task',
  status: 'in_progress',
  order_index: 1000,
  metadata: {},
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  ...overrides,
});

describe('BUG-TRK-DUPLICATE-ITEMS-FETCH', () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalFetch = globalThis.fetch;
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    localStorage.clear();
    clearProjectCache();
    resetPortfolioPreloadState();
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
    resetPortfolioPreloadState();
    vi.restoreAllMocks();
  });

  it('dedupeItemsById keeps latest version at first-seen position', () => {
    const res = dedupeItemsById([
      makeItem('a', { title: 'old-a' }),
      makeItem('b', { title: 'b' }),
      makeItem('a', { title: 'new-a' }),
    ]);
    expect(res).toHaveLength(2);
    expect(res[0].id).toBe('a');
    expect(res[0].title).toBe('new-a');
    expect(res[1].id).toBe('b');
  });

  it('reconcileDelta removes duplicate IDs from both current and delta arrays', () => {
    const merged = reconcileDelta(
      [makeItem('a', { title: 'old-a' }), makeItem('a', { title: 'dup-a' }), makeItem('b')],
      [makeItem('a', { title: 'delta-a' }), makeItem('c'), makeItem('c', { title: 'delta-c' })],
      ['b']
    );
    expect(merged.map((i) => i.id)).toEqual(['a', 'c']);
    expect(merged[0].title).toBe('delta-a');
    expect(merged[1].title).toBe('delta-c');
  });

  it('mergeColdArchive removes duplicate IDs from both current and cold arrays', () => {
    const merged = mergeColdArchive(
      [makeItem('a'), makeItem('a', { title: 'dup-a' })],
      [makeItem('a', { title: 'cold-a' }), makeItem('b'), makeItem('b', { title: 'cold-b' })]
    );
    expect(merged.map((i) => i.id)).toEqual(['a', 'b']);
    expect(merged[0].title).toBe('cold-a');
    expect(merged[1].title).toBe('cold-b');
  });

  it('preloadPortfolioItems coalesces concurrent calls per tenant and drops dead status_filter param', async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn().mockImplementation(
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; })
    );
    globalThis.fetch = fetchMock;

    const p1 = preloadPortfolioItems('acme');
    const p2 = preloadPortfolioItems('acme');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const calledUrl = String(fetchMock.mock.calls[0][0]);
    expect(calledUrl).toContain('all_projects=true');
    expect(calledUrl).not.toContain('status_filter=');

    resolveFetch(
      new Response(JSON.stringify({ items: [makeItem('x', { project_id: 'p1' })], latest_at: '2026-12-23T00:00:00Z' }), {
        status: 200,
      })
    );
    await Promise.all([p1, p2]);
    expect(getProjectCache('p1', 'acme')?.items).toHaveLength(1);
  });

  it('hydratePortfolioProjectCaches suppresses redundant preloadPortfolioItems requests', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock;

    hydratePortfolioProjectCaches(
      [makeItem('i1', { project_id: 'p1' }), makeItem('i2', { project_id: 'p2', status: 'complete' })],
      '2026-12-23T00:00:00Z',
      'acme',
      true
    );

    await preloadPortfolioItems('acme');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getProjectCache('p1', 'acme')?.items).toHaveLength(1);
    expect(getProjectCache('p2', 'acme')).toBeUndefined();
  });

  it('issues only one GET /api/v1/items?all_projects=true call when mounting /all?tab=sprint', async () => {
    const itemsUrls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/v1/items?')) {
        itemsUrls.push(url);
        return new Response(
          JSON.stringify({
            items: [makeItem('i1', { project_id: 'p1', metadata: { sprint: 'Sprint 2026-Q4' } })],
            latest_at: '2026-12-23T00:00:00Z',
          }),
          { status: 200 }
        );
      }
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
                projects: [{ id: 'p1', slug: 'alpha', name: 'Alpha', settings: { statuses: [{ id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 1 }], hierarchy: [] } }],
              },
            ],
            members: [],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/v1/projects?')) {
        return new Response(
          JSON.stringify({
            projects: [{ id: 'p1', slug: 'alpha', name: 'Alpha', settings: { statuses: [{ id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 1 }], hierarchy: [] } }],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ sprints: [] }), { status: 200 });
    });

    render(
      <ProjectWorkspaceView
        tenantSlug="sunshade"
        projectSlug="all"
        searchParams={{ tab: 'sprint' }}
      />
    );

    await waitFor(() => {
      expect(itemsUrls.length).toBeGreaterThanOrEqual(1);
    });

    // Give effects a tick to ensure no second concurrent preload fires
    await new Promise((r) => setTimeout(r, 50));
    expect(itemsUrls).toHaveLength(1);
  });
});
