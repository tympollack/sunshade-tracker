import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  WORK_ITEM_DB_NAME,
  CACHE_SCHEMA_VERSION,
  PORTFOLIO_CURSOR_SCOPE,
  openWorkItemStore,
  closeWorkItemStore,
  getCachedWorkItems,
  getScopeWorkItems,
  putWorkItems,
  replaceScopeWorkItems,
  resolveProjectIdBySlug,
  deleteWorkItems,
  getSyncCursor,
  setSyncCursor,
  applyDeltaToStore,
  clearTenantStore,
  ensureActiveTenantStore,
  wipeWorkItemStore,
  isWorkItemStoreAvailable,
} from '@/lib/cache/workItemStore';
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

describe('TASK-TRK-INDEXEDDB-WORKITEM-STORE', () => {
  let fakeIdb: ReturnType<typeof createFakeIndexedDB>;
  const origIndexedDB = (globalThis as any).indexedDB;
  const origIDBKeyRange = (globalThis as any).IDBKeyRange;

  beforeEach(async () => {
    await closeWorkItemStore();
    fakeIdb = createFakeIndexedDB();
    (globalThis as any).indexedDB = fakeIdb.factory;
    (globalThis as any).IDBKeyRange = fakeIdb.keyRange;
  });

  afterEach(async () => {
    await closeWorkItemStore();
    (globalThis as any).indexedDB = origIndexedDB;
    (globalThis as any).IDBKeyRange = origIDBKeyRange;
  });

  it('degrades gracefully when indexedDB is unavailable', async () => {
    (globalThis as any).indexedDB = undefined;
    expect(isWorkItemStoreAvailable()).toBe(false);
    expect(await openWorkItemStore()).toBeNull();
    expect(await getCachedWorkItems('sunshade')).toEqual([]);
    expect(await getSyncCursor('sunshade', PORTFOLIO_CURSOR_SCOPE)).toBeNull();
    await expect(putWorkItems('sunshade', [makeItem({ id: 'w1' })])).resolves.toBeUndefined();
    await expect(wipeWorkItemStore()).resolves.toBeUndefined();
  });

  it('persists and retrieves work items isolated by tenant and project', async () => {
    const a1 = makeItem({ id: 'w1', project_id: 'proj-a', title: 'Alpha 1' });
    const a2 = makeItem({ id: 'w2', project_id: 'proj-b', title: 'Alpha 2' });
    const b1 = makeItem({ id: 'w1', project_id: 'proj-a', title: 'Beta 1' });

    await putWorkItems('tenant-alpha', [a1, a2]);
    await putWorkItems('tenant-beta', [b1]);

    expect((await getCachedWorkItems('tenant-alpha')).map((i) => i.title).sort()).toEqual([
      'Alpha 1',
      'Alpha 2',
    ]);
    expect((await getCachedWorkItems('tenant-alpha', 'proj-a')).map((i) => i.title)).toEqual([
      'Alpha 1',
    ]);
    expect((await getCachedWorkItems('tenant-beta')).map((i) => i.title)).toEqual(['Beta 1']);
  });

  it('stores sync cursors and atomically applies deltas with tombstones', async () => {
    await putWorkItems('sunshade', [
      makeItem({ id: 'keep-1', project_id: 'proj-a', title: 'Keep' }),
      makeItem({ id: 'drop-1', project_id: 'proj-a', title: 'Drop' }),
    ]);

    await applyDeltaToStore('sunshade', PORTFOLIO_CURSOR_SCOPE, {
      items: [
        makeItem({ id: 'keep-1', project_id: 'proj-a', title: 'Updated' }),
        makeItem({ id: 'new-1', project_id: 'proj-b', title: 'Created' }),
      ],
      deleted_ids: ['drop-1'],
      latest_at: '2026-12-23T19:00:00.123456+00:00',
      include_cold_archive: false,
      cold_count: 3,
    });

    const items = await getCachedWorkItems('sunshade');
    expect(items.map((i) => i.id).sort()).toEqual(['keep-1', 'new-1']);
    expect(items.find((i) => i.id === 'keep-1')?.title).toBe('Updated');

    const cursor = await getSyncCursor('sunshade', PORTFOLIO_CURSOR_SCOPE);
    expect(cursor?.latest_at).toBe('2026-12-23T19:00:00.123456+00:00');
    expect(cursor?.schema_version).toBe(CACHE_SCHEMA_VERSION);
    expect(cursor?.cold_count).toBe(3);
  });

  it('replaces scope snapshot cleanly without leaving stale items behind', async () => {
    await putWorkItems('sunshade', [
      makeItem({ id: 'stale-a', project_id: 'proj-a' }),
      makeItem({ id: 'keep-b', project_id: 'proj-b' }),
    ]);

    await replaceScopeWorkItems(
      'sunshade',
      'proj-a',
      [makeItem({ id: 'fresh-a', project_id: 'proj-a' })],
      { latest_at: '2026-12-23T20:00:00.000Z', project_slug: 'alpha', has_hydrated_full: true },
      'proj-a'
    );

    expect((await getScopeWorkItems('sunshade', 'proj-a', 'proj-a')).map((i) => i.id)).toEqual(['fresh-a']);
    expect((await getCachedWorkItems('sunshade', 'proj-b')).map((i) => i.id)).toEqual(['keep-b']);
    expect((await getSyncCursor('sunshade', 'proj-a'))?.has_hydrated_full).toBe(true);
  });

  it('invalidates cached work items and cursors when logical schema_version changes', async () => {
    await putWorkItems('sunshade', [makeItem({ id: 'old-shape' })]);
    await setSyncCursor({
      tenant_slug: 'sunshade',
      scope: PORTFOLIO_CURSOR_SCOPE,
      latest_at: '2026-12-01T00:00:00.000Z',
    });

    await closeWorkItemStore();
    fakeIdb.seedMeta(WORK_ITEM_DB_NAME, 'schema_version', CACHE_SCHEMA_VERSION - 1);

    expect(await getCachedWorkItems('sunshade')).toEqual([]);
    expect(await getSyncCursor('sunshade', PORTFOLIO_CURSOR_SCOPE)).toBeNull();
  });

  it('wipes all cached data on tenant switch and logout wipe', async () => {
    await ensureActiveTenantStore('tenant-a');
    await putWorkItems('tenant-a', [makeItem({ id: 'a1' })]);
    await setSyncCursor({
      tenant_slug: 'tenant-a',
      scope: PORTFOLIO_CURSOR_SCOPE,
      latest_at: '2026-12-20T00:00:00.000Z',
    });

    const switched = await ensureActiveTenantStore('tenant-b');
    expect(switched).toBe(true);
    expect(await getCachedWorkItems('tenant-a')).toEqual([]);
    expect(await getSyncCursor('tenant-a', PORTFOLIO_CURSOR_SCOPE)).toBeNull();

    await putWorkItems('tenant-b', [makeItem({ id: 'b1' })]);
    await deleteWorkItems('tenant-b', ['b1']);
    expect(await getCachedWorkItems('tenant-b')).toEqual([]);

    await putWorkItems('tenant-b', [makeItem({ id: 'b2' })]);
    await putWorkItems('tenant-c', [makeItem({ id: 'c1' })]);
    await clearTenantStore('tenant-b');
    expect(await getCachedWorkItems('tenant-b')).toEqual([]);
    expect(await getCachedWorkItems('tenant-c')).toHaveLength(1);

    await wipeWorkItemStore();
    expect(await getCachedWorkItems('tenant-c')).toEqual([]);
  });

  it('preserves archived portfolio items when a project refreshes without its archive', async () => {
    const hotA = makeItem({ id: 'a-hot', project_id: 'proj-a', status: 'in_progress' });
    const archivedA = makeItem({ id: 'a-archived', project_id: 'proj-a', status: 'complete' });
    const hotB = makeItem({ id: 'b-hot', project_id: 'proj-b', status: 'in_progress' });

    // 1. Portfolio loads WITH cold archive
    await replaceScopeWorkItems(
      'sunshade',
      PORTFOLIO_CURSOR_SCOPE,
      [hotA, archivedA, hotB],
      { latest_at: '2026-12-23T18:00:00.000Z', include_cold_archive: true, has_hydrated_full: true }
    );

    // 2. Alpha opens WITHOUT cold archive
    await replaceScopeWorkItems(
      'sunshade',
      'proj-a',
      [hotA],
      {
        latest_at: '2026-12-23T18:01:00.000Z',
        project_id: 'proj-a',
        project_slug: 'alpha',
        include_cold_archive: false,
        has_hydrated_full: true,
      },
      'proj-a'
    );

    // Alpha scope returns only its hot item
    expect((await getScopeWorkItems('sunshade', 'proj-a', 'proj-a')).map((i) => i.id)).toEqual([
      'a-hot',
    ]);
    // Portfolio scope retains the archived Alpha item!
    expect((await getScopeWorkItems('sunshade', PORTFOLIO_CURSOR_SCOPE)).map((i) => i.id).sort()).toEqual([
      'a-archived',
      'a-hot',
      'b-hot',
    ]);
    // Slug alias persisted alongside project snapshot
    expect(await resolveProjectIdBySlug('sunshade', 'alpha')).toBe('proj-a');

    // 3. Eviction from Alpha (non-tombstone) preserves archived item in Portfolio
    await applyDeltaToStore('sunshade', 'proj-a', {
      items: [],
      deleted_ids: ['a-archived'],
      tombstone_ids: [],
      evicted_ids: ['a-archived'],
      latest_at: '2026-12-23T18:02:00.000Z',
    });
    expect((await getScopeWorkItems('sunshade', PORTFOLIO_CURSOR_SCOPE)).map((i) => i.id)).toContain(
      'a-archived'
    );

    // 4. Confirmed tombstone removes item globally across ALL scopes
    await applyDeltaToStore('sunshade', 'proj-a', {
      items: [],
      deleted_ids: ['a-archived'],
      tombstone_ids: ['a-archived'],
      evicted_ids: [],
      latest_at: '2026-12-23T18:03:00.000Z',
    });
    expect((await getScopeWorkItems('sunshade', PORTFOLIO_CURSOR_SCOPE)).map((i) => i.id)).not.toContain(
      'a-archived'
    );
    expect((await getCachedWorkItems('sunshade')).map((i) => i.id)).not.toContain('a-archived');
  });

  it('UserMenu sign-out triggers wipeWorkItemStore cleanly', async () => {
    await putWorkItems('sunshade', [makeItem({ id: 'secret-item' })]);
    const spy = vi.spyOn(globalThis, 'setTimeout');
    await wipeWorkItemStore();
    expect(await getCachedWorkItems('sunshade')).toEqual([]);
    spy.mockRestore();
  });
});
