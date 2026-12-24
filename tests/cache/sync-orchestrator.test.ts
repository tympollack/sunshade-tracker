import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  PORTFOLIO_CURSOR_SCOPE,
  closeWorkItemStore,
  getCachedWorkItems,
  getSyncCursor,
} from '@/lib/cache/workItemStore';
import {
  hydrateFromStore,
  optimisticDeleteWorkItem,
  optimisticRollbackWorkItems,
  optimisticUpsertWorkItem,
  resetInFlightDeltaSyncs,
  runDeltaSync,
} from '@/lib/cache/syncOrchestrator';
import {
  clearProjectCache,
  getProjectCache,
  preloadPortfolioItems,
  resetPortfolioPreloadState,
} from '@/context/ProjectDataContext';
import { createFakeIndexedDB } from './fakeIndexedDb';
import type { WorkItem } from '@/types/tracker';

function makeItem(overrides: Partial<WorkItem> & { id: string }): WorkItem {
  return {
    tenant_id: 'ten-1',
    project_id: 'proj-a',
    parent_id: null,
    item_type: 'task',
    status: 'in_progress',
    title: `Item ${overrides.id}`,
    order_index: 1000,
    metadata: {},
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('TASK-TRK-SPRINT-CLIENT-SYNC-ORCHESTRATOR', () => {
  let fakeIdb: ReturnType<typeof createFakeIndexedDB>;
  const origIndexedDB = (globalThis as any).indexedDB;
  const origIDBKeyRange = (globalThis as any).IDBKeyRange;
  const origFetch = globalThis.fetch;

  beforeEach(async () => {
    resetInFlightDeltaSyncs();
    resetPortfolioPreloadState();
    clearProjectCache();
    await closeWorkItemStore();
    fakeIdb = createFakeIndexedDB();
    (globalThis as any).indexedDB = fakeIdb.factory;
    (globalThis as any).IDBKeyRange = fakeIdb.keyRange;
  });

  afterEach(async () => {
    resetInFlightDeltaSyncs();
    resetPortfolioPreloadState();
    clearProjectCache();
    await closeWorkItemStore();
    (globalThis as any).indexedDB = origIndexedDB;
    (globalThis as any).IDBKeyRange = origIDBKeyRange;
    globalThis.fetch = origFetch;
  });

  it('performs full cold start sync, hydrates from IndexedDB, and applies delta with tombstones & evictions', async () => {
    const initialCursor = '2026-12-23T18:00:00.111111+00:00';
    const nextCursor = '2026-12-23T19:00:00.999999+00:00';

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            makeItem({ id: 'w1', title: 'Initial 1' }),
            makeItem({ id: 'w2', title: 'Will Delete' }),
            makeItem({ id: 'w3', title: 'Will Evict' }),
          ],
          latest_at: initialCursor,
          cold_count: 2,
          is_delta: false,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            makeItem({ id: 'w1', title: 'Mutated 1' }),
            makeItem({ id: 'w4', project_id: 'proj-b', title: 'New 4' }),
          ],
          tombstone_ids: ['w2'],
          evicted_ids: ['w3'],
          deleted_ids: ['w2', 'w3'],
          cursor: nextCursor,
          latest_at: nextCursor,
          is_delta: true,
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 304,
      });

    // 1. Cold start full load
    const first = await runDeltaSync({
      tenantSlug: 'sunshade',
      isAllProjects: true,
      fetcher: mockFetch as any,
    });
    expect(first.status).toBe('replaced');
    expect(first.latestAt).toBe(initialCursor);

    // 2. Hydrate from durable IndexedDB
    const hydrated = await hydrateFromStore({ tenantSlug: 'sunshade', isAllProjects: true });
    expect(hydrated.hasCache).toBe(true);
    expect(hydrated.cursor?.latest_at).toBe(initialCursor);
    expect(hydrated.items).toHaveLength(3);

    // 3. Delta sync using stored cursor
    const delta = await runDeltaSync({
      tenantSlug: 'sunshade',
      isAllProjects: true,
      fetcher: mockFetch as any,
    });
    expect(delta.status).toBe('updated');
    expect(delta.tombstoneIds).toEqual(['w2']);
    expect(delta.evictedIds).toEqual(['w3']);
    expect(mockFetch).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining(`updated_since=${encodeURIComponent(initialCursor)}`),
      expect.objectContaining({
        headers: expect.objectContaining({
          'If-Modified-Since': initialCursor,
          'x-tenant-slug': 'sunshade',
        }),
      })
    );

    const afterDelta = await getCachedWorkItems('sunshade');
    expect(afterDelta.map((i) => i.id).sort()).toEqual(['w1', 'w4']);
    expect(afterDelta.find((i) => i.id === 'w1')?.title).toBe('Mutated 1');
    expect((await getSyncCursor('sunshade', PORTFOLIO_CURSOR_SCOPE))?.latest_at).toBe(nextCursor);

    // 4. 304 Not Modified leaves store intact
    const notMod = await runDeltaSync({
      tenantSlug: 'sunshade',
      isAllProjects: true,
      fetcher: mockFetch as any,
    });
    expect(notMod.status).toBe('not_modified');
    expect(await getCachedWorkItems('sunshade')).toHaveLength(2);
  });

  it('deduplicates concurrent in-flight delta syncs for the same tenant and scope', async () => {
    let resolveFetch!: (val: any) => void;
    let notifyCalled!: () => void;
    const fetchCalled = new Promise<void>((r) => {
      notifyCalled = r;
    });
    const mockFetch = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
          notifyCalled();
        })
    );

    const p1 = runDeltaSync({
      tenantSlug: 'sunshade',
      isAllProjects: true,
      fetcher: mockFetch as any,
    });
    const p2 = runDeltaSync({
      tenantSlug: 'sunshade',
      isAllProjects: true,
      fetcher: mockFetch as any,
    });

    await fetchCalled;
    resolveFetch({
      ok: true,
      status: 200,
      json: async () => ({
        items: [makeItem({ id: 'dedup-1' })],
        latest_at: '2026-12-23T19:30:00.000Z',
        is_delta: false,
      }),
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(r1.status).toBe('replaced');
    expect(r2.status).toBe('replaced');
  });

  it('supports optimistic upsert, delete, and rollback without advancing sync cursor', async () => {
    const serverCursor = '2026-12-23T18:00:00.000Z';
    const original = makeItem({ id: 'opt-1', title: 'Server Title' });

    await runDeltaSync({
      tenantSlug: 'sunshade',
      isAllProjects: true,
      fetcher: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          items: [original],
          latest_at: serverCursor,
          is_delta: false,
        }),
      }) as any,
    });

    // Optimistic local edit
    await optimisticUpsertWorkItem('sunshade', { ...original, title: 'Optimistic Title' });
    expect((await getCachedWorkItems('sunshade'))[0].title).toBe('Optimistic Title');
    expect((await getSyncCursor('sunshade', PORTFOLIO_CURSOR_SCOPE))?.latest_at).toBe(serverCursor);

    // Optimistic rollback
    await optimisticRollbackWorkItems('sunshade', [original]);
    expect((await getCachedWorkItems('sunshade'))[0].title).toBe('Server Title');
    expect((await getSyncCursor('sunshade', PORTFOLIO_CURSOR_SCOPE))?.latest_at).toBe(serverCursor);

    // Optimistic delete
    await optimisticDeleteWorkItem('sunshade', 'opt-1');
    expect(await getCachedWorkItems('sunshade')).toEqual([]);
    expect((await getSyncCursor('sunshade', PORTFOLIO_CURSOR_SCOPE))?.latest_at).toBe(serverCursor);
  });

  it('preloadPortfolioItems hydrates from IndexedDB and uses delta sync on warm reload', async () => {
    const origWindow = (globalThis as any).window;
    (globalThis as any).window = origWindow || {};
    try {
      const cursor = '2026-12-23T18:00:00.000Z';
      const nextCursor = '2026-12-23T18:05:00.000Z';

      // Seed IndexedDB via initial sync
      await runDeltaSync({
        tenantSlug: 'sunshade',
        isAllProjects: true,
        fetcher: vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({
            items: [makeItem({ id: 'warm-1', project_id: 'proj-alpha', title: 'Cached Card' })],
            latest_at: cursor,
            is_delta: false,
          }),
        }) as any,
      });

      const deltaFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          items: [makeItem({ id: 'warm-1', project_id: 'proj-alpha', title: 'Delta Card' })],
          deleted_ids: [],
          tombstone_ids: [],
          evicted_ids: [],
          latest_at: nextCursor,
          is_delta: true,
        }),
      });
      globalThis.fetch = deltaFetch as any;

      await preloadPortfolioItems('sunshade');

      // Verified delta URL was requested instead of full portfolio reload
      expect(deltaFetch).toHaveBeenCalledWith(
        expect.stringContaining(`updated_since=${encodeURIComponent(cursor)}`),
        expect.anything()
      );
      expect(getProjectCache('proj-alpha', 'sunshade')?.items[0].title).toBe('Delta Card');
      expect((await getSyncCursor('sunshade', PORTFOLIO_CURSOR_SCOPE))?.latest_at).toBe(nextCursor);
    } finally {
      if (origWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = origWindow;
      }
    }
  });

  it('hydrates ID-scoped project snapshot on a fresh tab knowing only the route slug', async () => {
    const projectCursor = '2026-12-23T18:45:00.000Z';

    await runDeltaSync({
      tenantSlug: 'sunshade',
      projectId: 'proj-alpha-uuid',
      projectSlug: 'alpha',
      fetcher: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          project: { id: 'proj-alpha-uuid', slug: 'alpha', name: 'Alpha' },
          items: [makeItem({ id: 'alpha-1', project_id: 'proj-alpha-uuid', title: 'Warm Alpha' })],
          latest_at: projectCursor,
          is_delta: false,
        }),
      }) as any,
    });

    // Simulate a fresh tab reopening the route with no in-memory/sessionStorage cache
    await closeWorkItemStore();

    const hydrated = await hydrateFromStore({
      tenantSlug: 'sunshade',
      projectSlug: 'alpha',
    });
    expect(hydrated.hasCache).toBe(true);
    expect(hydrated.cursor?.project_id).toBe('proj-alpha-uuid');
    expect(hydrated.cursor?.latest_at).toBe(projectCursor);
    expect(hydrated.items.map((i) => i.id)).toEqual(['alpha-1']);
  });
});
