'use client';

import type { WorkItem } from '@/types/tracker';

/**
 * Durable async IndexedDB cache for tracker work items and delta sync cursors.
 *
 * Design notes:
 * - All keys are explicitly tenant-scoped (`${tenantSlug}::${id}`) so entries
 *   never leak across workspace/account boundaries.
 * - Logical `CACHE_SCHEMA_VERSION` invalidation wipes `work_items` and
 *   `sync_cursors` whenever the stored card shape version changes, without
 *   forcing a destructive IDB version upgrade.
 * - Every operation fails soft when `indexedDB` is unavailable (SSR, private
 *   browsing, sandboxed iframes, quota errors) so the UI always stays usable.
 */

export const WORK_ITEM_DB_NAME = 'sunshade_tracker_cache';
export const WORK_ITEM_DB_VERSION = 1;
export const CACHE_SCHEMA_VERSION = 1;

export const STORE_WORK_ITEMS = 'work_items';
export const STORE_SYNC_CURSORS = 'sync_cursors';
export const STORE_META = 'meta';

export const PORTFOLIO_CURSOR_SCOPE = '__all__';

const META_KEY_SCHEMA_VERSION = 'schema_version';
const META_KEY_ACTIVE_TENANT = 'active_tenant';
const META_PREFIX_PROJECT_SLUG = 'project_slug_map::';

export function makeProjectSlugMetaKey(tenantSlug: string, projectSlug: string): string {
  return `${META_PREFIX_PROJECT_SLUG}${tenantSlug}::${projectSlug}`;
}

export interface StoredWorkItemRecord {
  pk: string; // `${tenant_slug}::${id}`
  id: string;
  tenant_slug: string;
  project_id: string;
  tenant_project_key: string; // `${tenant_slug}::${project_id}`
  item: WorkItem;
  cached_at_ms: number;
}

export interface SyncCursorRecord {
  cursor_key: string; // `${tenant_slug}::${scope}`
  tenant_slug: string;
  scope: string; // '__all__' | project_id
  project_id?: string;
  project_slug?: string;
  latest_at: string;
  schema_version: number;
  include_cold_archive?: boolean;
  cold_count?: number;
  cold_backlog_count?: number;
  has_hydrated_full?: boolean;
  /** Exact IDs belonging to this scope's snapshot so shared item bodies never clobber sibling scopes. */
  member_ids?: string[];
  updated_at_ms: number;
}

export interface ApplyDeltaPayload {
  items: WorkItem[];
  deleted_ids: string[];
  /** Confirmed soft-deletes (global deletion across all scopes). */
  tombstone_ids?: string[];
  /** Non-deleted filter/archive/project-move evictions (removed only from this scope). */
  evicted_ids?: string[];
  latest_at?: string;
  project_id?: string;
  project_slug?: string;
  include_cold_archive?: boolean;
  cold_count?: number;
  cold_backlog_count?: number;
  has_hydrated_full?: boolean;
}

interface MetaRecord {
  key: string;
  value: string | number;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
let generation = 0;

function getIndexedDBFactory(): IDBFactory | null {
  if (typeof globalThis === 'undefined') return null;
  try {
    const idb = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    return idb && typeof idb.open === 'function' ? idb : null;
  } catch {
    return null;
  }
}

export function isWorkItemStoreAvailable(): boolean {
  return getIndexedDBFactory() !== null;
}

export function makeWorkItemPk(tenantSlug: string, itemId: string): string {
  return `${tenantSlug}::${itemId}`;
}

export function makeTenantProjectKey(tenantSlug: string, projectId: string): string {
  return `${tenantSlug}::${projectId}`;
}

export function makeCursorKey(tenantSlug: string, scope: string): string {
  return `${tenantSlug}::${scope}`;
}

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

function ensureObjectStores(db: IDBDatabase, tx: IDBTransaction | null, isUpgrade: boolean): void {
  if (!db.objectStoreNames.contains(STORE_WORK_ITEMS)) {
    const store = db.createObjectStore(STORE_WORK_ITEMS, { keyPath: 'pk' });
    store.createIndex('by_tenant', 'tenant_slug', { unique: false });
    store.createIndex('by_tenant_project', 'tenant_project_key', { unique: false });
  } else if (isUpgrade && tx) {
    tx.objectStore(STORE_WORK_ITEMS).clear();
  }

  if (!db.objectStoreNames.contains(STORE_SYNC_CURSORS)) {
    const store = db.createObjectStore(STORE_SYNC_CURSORS, { keyPath: 'cursor_key' });
    store.createIndex('by_tenant', 'tenant_slug', { unique: false });
  } else if (isUpgrade && tx) {
    tx.objectStore(STORE_SYNC_CURSORS).clear();
  }

  if (!db.objectStoreNames.contains(STORE_META)) {
    db.createObjectStore(STORE_META, { keyPath: 'key' });
  }
}

async function verifySchemaVersion(db: IDBDatabase): Promise<void> {
  const readTx = db.transaction([STORE_META], 'readonly');
  const metaStore = readTx.objectStore(STORE_META);
  const existing = (await requestToPromise<MetaRecord | undefined>(
    metaStore.get(META_KEY_SCHEMA_VERSION)
  )) ?? null;
  await txDone(readTx);

  if (existing && Number(existing.value) === CACHE_SCHEMA_VERSION) {
    return;
  }

  // Version mismatch or fresh store: invalidate all cached items and cursors atomically.
  const writeTx = db.transaction([STORE_WORK_ITEMS, STORE_SYNC_CURSORS, STORE_META], 'readwrite');
  writeTx.objectStore(STORE_WORK_ITEMS).clear();
  writeTx.objectStore(STORE_SYNC_CURSORS).clear();
  writeTx.objectStore(STORE_META).put({
    key: META_KEY_SCHEMA_VERSION,
    value: CACHE_SCHEMA_VERSION,
  } satisfies MetaRecord);
  await txDone(writeTx);
}

/**
 * Opens (or reuses) the IndexedDB connection, running versioned invalidation
 * when `CACHE_SCHEMA_VERSION` or `WORK_ITEM_DB_VERSION` advances.
 */
export async function openWorkItemStore(): Promise<IDBDatabase | null> {
  const factory = getIndexedDBFactory();
  if (!factory) return null;

  if (dbPromise) return dbPromise;

  const openGen = generation;
  const promise = (async () => {
    try {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = factory.open(WORK_ITEM_DB_NAME, WORK_ITEM_DB_VERSION);

        req.onupgradeneeded = (event) => {
          const upgradeDb = req.result;
          const oldVersion = event.oldVersion || 0;
          ensureObjectStores(upgradeDb, req.transaction, oldVersion > 0 && oldVersion < WORK_ITEM_DB_VERSION);
        };

        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
        req.onblocked = () => reject(new Error('IndexedDB open blocked'));
      });

      if (openGen !== generation) {
        try {
          db.close();
        } catch {
          // Ignore close errors
        }
        return null;
      }

      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          // Ignore
        }
        if (openGen === generation) {
          dbPromise = null;
        }
      };

      await verifySchemaVersion(db);
      return db;
    } catch {
      if (openGen === generation) {
        dbPromise = null;
      }
      return null;
    }
  })();

  dbPromise = promise;
  return promise;
}

/**
 * Closes the cached database handle (primarily for logout/tests).
 */
export async function closeWorkItemStore(): Promise<void> {
  generation += 1;
  const pending = dbPromise;
  dbPromise = null;
  if (!pending) return;
  try {
    const db = await pending;
    db?.close();
  } catch {
    // Ignore
  }
}

/**
 * Reads cached work items for a tenant (optionally scoped to a single project_id).
 */
export async function getCachedWorkItems(
  tenantSlug: string,
  projectId?: string
): Promise<WorkItem[]> {
  if (!tenantSlug) return [];
  const db = await openWorkItemStore();
  if (!db) return [];

  try {
    const tx = db.transaction([STORE_WORK_ITEMS], 'readonly');
    const store = tx.objectStore(STORE_WORK_ITEMS);
    const records = projectId
      ? await requestToPromise<StoredWorkItemRecord[]>(
          store.index('by_tenant_project').getAll(makeTenantProjectKey(tenantSlug, projectId))
        )
      : await requestToPromise<StoredWorkItemRecord[]>(
          store.index('by_tenant').getAll(tenantSlug)
        );
    await txDone(tx);

    return (records || [])
      .filter((r) => r && r.tenant_slug === tenantSlug && r.item && (!projectId || r.project_id === projectId))
      .map((r) => r.item);
  } catch {
    return [];
  }
}

/**
 * Batch-upserts work items for a tenant in a single readwrite transaction.
 */
export async function putWorkItems(tenantSlug: string, items: WorkItem[]): Promise<void> {
  if (!tenantSlug || !Array.isArray(items) || items.length === 0) return;
  const db = await openWorkItemStore();
  if (!db) return;

  const nowMs = Date.now();
  try {
    const tx = db.transaction([STORE_WORK_ITEMS], 'readwrite');
    const store = tx.objectStore(STORE_WORK_ITEMS);
    for (const item of items) {
      if (!item?.id) continue;
      const projectId = item.project_id || '__none__';
      const record: StoredWorkItemRecord = {
        pk: makeWorkItemPk(tenantSlug, item.id),
        id: item.id,
        tenant_slug: tenantSlug,
        project_id: projectId,
        tenant_project_key: makeTenantProjectKey(tenantSlug, projectId),
        item,
        cached_at_ms: nowMs,
      };
      store.put(record);
    }
    await txDone(tx);
  } catch {
    // Non-fatal: in-memory state remains authoritative
  }
}

/**
 * Resolves a persisted tenant-scoped project slug to its project ID so warm
 * tabs with no sessionStorage entry can find the ID-scoped snapshot immediately.
 */
export async function resolveProjectIdBySlug(
  tenantSlug: string,
  projectSlug: string
): Promise<string | null> {
  if (!tenantSlug || !projectSlug) return null;
  const db = await openWorkItemStore();
  if (!db) return null;

  try {
    const tx = db.transaction([STORE_META], 'readonly');
    const record = await requestToPromise<MetaRecord | undefined>(
      tx.objectStore(STORE_META).get(makeProjectSlugMetaKey(tenantSlug, projectSlug))
    );
    await txDone(tx);
    return typeof record?.value === 'string' && record.value ? record.value : null;
  } catch {
    return null;
  }
}

/**
 * Reads cached work items belonging strictly to a scope's snapshot membership
 * (when `member_ids` is tracked on its cursor), falling back to index scan for
 * legacy cursors created without membership tracking.
 */
export async function getScopeWorkItems(
  tenantSlug: string,
  scope: string,
  fallbackProjectId?: string
): Promise<WorkItem[]> {
  if (!tenantSlug || !scope) return [];
  const db = await openWorkItemStore();
  if (!db) return [];

  try {
    const cursorTx = db.transaction([STORE_SYNC_CURSORS], 'readonly');
    const cursorDone = txDone(cursorTx);
    const cursor = await requestToPromise<SyncCursorRecord | undefined>(
      cursorTx.objectStore(STORE_SYNC_CURSORS).get(makeCursorKey(tenantSlug, scope))
    );
    await cursorDone;

    if (!cursor || cursor.tenant_slug !== tenantSlug || cursor.schema_version !== CACHE_SCHEMA_VERSION) {
      return [];
    }

    const itemTx = db.transaction([STORE_WORK_ITEMS], 'readonly');
    const itemDone = txDone(itemTx);
    const itemStore = itemTx.objectStore(STORE_WORK_ITEMS);

    if (Array.isArray(cursor.member_ids)) {
      const results = await Promise.all(
        cursor.member_ids.map((id) =>
          requestToPromise<StoredWorkItemRecord | undefined>(
            itemStore.get(makeWorkItemPk(tenantSlug, id))
          )
        )
      );
      await itemDone;
      return results
        .filter((r): r is StoredWorkItemRecord => Boolean(r && r.tenant_slug === tenantSlug && r.item))
        .map((r) => r.item);
    }

    const records = await requestToPromise<StoredWorkItemRecord[]>(
      fallbackProjectId
        ? itemStore.index('by_tenant_project').getAll(makeTenantProjectKey(tenantSlug, fallbackProjectId))
        : itemStore.index('by_tenant').getAll(tenantSlug)
    );
    await itemDone;
    return (records || [])
      .filter((r) => r && r.tenant_slug === tenantSlug && r.item && (!fallbackProjectId || r.project_id === fallbackProjectId))
      .map((r) => r.item);
  } catch {
    return [];
  }
}

/**
 * Replaces a scope's snapshot membership and cursor atomically while preserving
 * shared item bodies that are still referenced by any other scope cursor (e.g.
 * a portfolio snapshot with cold archive loaded).
 */
export async function replaceScopeWorkItems(
  tenantSlug: string,
  scope: string,
  items: WorkItem[],
  cursor: Omit<SyncCursorRecord, 'cursor_key' | 'tenant_slug' | 'scope' | 'schema_version' | 'updated_at_ms'>,
  projectId?: string
): Promise<void> {
  if (!tenantSlug || !scope) return;
  const db = await openWorkItemStore();
  if (!db) return;

  const nowMs = Date.now();
  const validItems = (items || []).filter((it) => Boolean(it?.id));
  const newMemberIds = Array.from(new Set(validItems.map((it) => it.id)));
  const resolvedProjectId = cursor.project_id ?? projectId;
  const existingCursorKey = makeCursorKey(tenantSlug, scope);

  try {
    // Perform cursor read + item/cursor/meta writes inside one transaction callback chain
    // so browsers never throw TransactionInactiveError across async microtasks.
    const tx = db.transaction([STORE_WORK_ITEMS, STORE_SYNC_CURSORS, STORE_META], 'readwrite');
    const done = txDone(tx);
    const itemStore = tx.objectStore(STORE_WORK_ITEMS);
    const cursorStore = tx.objectStore(STORE_SYNC_CURSORS);
    const metaStore = tx.objectStore(STORE_META);

    const cursorsReq = cursorStore.index('by_tenant').getAll(IDBKeyRange.only(tenantSlug));
    cursorsReq.onsuccess = () => {
      const tenantCursors = (cursorsReq.result || []) as SyncCursorRecord[];
      const existingCursor = tenantCursors.find((c) => c?.cursor_key === existingCursorKey);
      const prevMemberIds = Array.isArray(existingCursor?.member_ids)
        ? existingCursor.member_ids
        : [];

      for (const item of validItems) {
        const itemProjId = item.project_id || projectId || '__none__';
        itemStore.put({
          pk: makeWorkItemPk(tenantSlug, item.id),
          id: item.id,
          tenant_slug: tenantSlug,
          project_id: itemProjId,
          tenant_project_key: makeTenantProjectKey(tenantSlug, itemProjId),
          item,
          cached_at_ms: nowMs,
        } satisfies StoredWorkItemRecord);
      }

      cursorStore.put({
        ...cursor,
        cursor_key: existingCursorKey,
        tenant_slug: tenantSlug,
        scope,
        project_id: resolvedProjectId,
        member_ids: newMemberIds,
        schema_version: CACHE_SCHEMA_VERSION,
        updated_at_ms: nowMs,
      } satisfies SyncCursorRecord);

      if (resolvedProjectId && cursor.project_slug) {
        metaStore.put({
          key: makeProjectSlugMetaKey(tenantSlug, cursor.project_slug),
          value: resolvedProjectId,
        } satisfies MetaRecord);
      }

      // Only prune rows previously owned by THIS scope that no other scope still references.
      if (prevMemberIds.length > 0) {
        const referencedIds = new Set<string>(newMemberIds);
        for (const c of tenantCursors) {
          if (!c || c.cursor_key === existingCursorKey) continue;
          if (Array.isArray(c.member_ids)) {
            for (const id of c.member_ids) referencedIds.add(id);
          }
        }
        for (const oldId of prevMemberIds) {
          if (!referencedIds.has(oldId)) {
            itemStore.delete(makeWorkItemPk(tenantSlug, oldId));
          }
        }
      }
    };

    await done;
  } catch {
    // Non-fatal
  }
}

/**
 * Deletes tombstoned or evicted work item IDs for a tenant.
 */
export async function deleteWorkItems(tenantSlug: string, ids: string[]): Promise<void> {
  if (!tenantSlug || !Array.isArray(ids) || ids.length === 0) return;
  const db = await openWorkItemStore();
  if (!db) return;

  try {
    const tx = db.transaction([STORE_WORK_ITEMS], 'readwrite');
    const store = tx.objectStore(STORE_WORK_ITEMS);
    for (const id of ids) {
      if (!id) continue;
      store.delete(makeWorkItemPk(tenantSlug, id));
    }
    await txDone(tx);
  } catch {
    // Non-fatal
  }
}

/**
 * Retrieves the sync cursor for `(tenantSlug, scope)`. Returns null if missing
 * or created under an older schema version.
 */
export async function getSyncCursor(
  tenantSlug: string,
  scope: string
): Promise<SyncCursorRecord | null> {
  if (!tenantSlug || !scope) return null;
  const db = await openWorkItemStore();
  if (!db) return null;

  try {
    const tx = db.transaction([STORE_SYNC_CURSORS], 'readonly');
    const record = await requestToPromise<SyncCursorRecord | undefined>(
      tx.objectStore(STORE_SYNC_CURSORS).get(makeCursorKey(tenantSlug, scope))
    );
    await txDone(tx);

    if (!record || record.tenant_slug !== tenantSlug || record.schema_version !== CACHE_SCHEMA_VERSION) {
      return null;
    }
    return record;
  } catch {
    return null;
  }
}

/**
 * Stores or updates a sync cursor for `(tenantSlug, scope)`.
 */
export async function setSyncCursor(
  cursor: Omit<SyncCursorRecord, 'cursor_key' | 'schema_version' | 'updated_at_ms'>
): Promise<void> {
  if (!cursor.tenant_slug || !cursor.scope) return;
  const db = await openWorkItemStore();
  if (!db) return;

  try {
    const tx = db.transaction([STORE_SYNC_CURSORS, STORE_META], 'readwrite');
    tx.objectStore(STORE_SYNC_CURSORS).put({
      ...cursor,
      cursor_key: makeCursorKey(cursor.tenant_slug, cursor.scope),
      schema_version: CACHE_SCHEMA_VERSION,
      updated_at_ms: Date.now(),
    } satisfies SyncCursorRecord);
    if (cursor.project_id && cursor.project_slug) {
      tx.objectStore(STORE_META).put({
        key: makeProjectSlugMetaKey(cursor.tenant_slug, cursor.project_slug),
        value: cursor.project_id,
      } satisfies MetaRecord);
    }
    await txDone(tx);
  } catch {
    // Non-fatal
  }
}

/**
 * Applies an incremental delta payload atomically:
 * - Confirmed `tombstone_ids` delete globally from `work_items` and every scope's `member_ids`.
 * - Non-deleted `evicted_ids` remove membership ONLY from the active scope (preserving
 *   shared item bodies still referenced by other scopes such as the portfolio or destination project).
 */
export async function applyDeltaToStore(
  tenantSlug: string,
  scope: string,
  delta: ApplyDeltaPayload
): Promise<void> {
  if (!tenantSlug || !scope) return;
  const db = await openWorkItemStore();
  if (!db) return;

  const nowMs = Date.now();
  const hasExplicitBuckets =
    delta.tombstone_ids !== undefined || delta.evicted_ids !== undefined;
  const tombstoneSet = new Set<string>(
    (hasExplicitBuckets ? delta.tombstone_ids || [] : delta.deleted_ids || []).filter(Boolean)
  );
  const evictedSet = new Set<string>(
    [
      ...(delta.evicted_ids || []),
      ...(hasExplicitBuckets
        ? (delta.deleted_ids || []).filter((id) => id && !tombstoneSet.has(id))
        : []),
    ].filter(Boolean)
  );
  const removedFromScopeSet = new Set<string>([...tombstoneSet, ...evictedSet]);

  try {
    const tx = db.transaction([STORE_WORK_ITEMS, STORE_SYNC_CURSORS, STORE_META], 'readwrite');
    const done = txDone(tx);
    const itemStore = tx.objectStore(STORE_WORK_ITEMS);
    const cursorStore = tx.objectStore(STORE_SYNC_CURSORS);
    const metaStore = tx.objectStore(STORE_META);
    const activeCursorKey = makeCursorKey(tenantSlug, scope);

    // 1. Delete confirmed tombstones globally from work_items
    for (const id of tombstoneSet) {
      itemStore.delete(makeWorkItemPk(tenantSlug, id));
    }

    // 2. Upsert surviving delta items
    const upsertedIds: string[] = [];
    for (const item of delta.items || []) {
      if (!item?.id || removedFromScopeSet.has(item.id)) continue;
      const projectId = item.project_id || delta.project_id || '__none__';
      itemStore.put({
        pk: makeWorkItemPk(tenantSlug, item.id),
        id: item.id,
        tenant_slug: tenantSlug,
        project_id: projectId,
        tenant_project_key: makeTenantProjectKey(tenantSlug, projectId),
        item,
        cached_at_ms: nowMs,
      } satisfies StoredWorkItemRecord);
      upsertedIds.push(item.id);
    }

    const cursorsReq = cursorStore.index('by_tenant').getAll(IDBKeyRange.only(tenantSlug));
    cursorsReq.onsuccess = () => {
      const tenantCursors = (cursorsReq.result || []) as SyncCursorRecord[];
      const existing = tenantCursors.find((c) => c?.cursor_key === activeCursorKey);

      // 3. Remove confirmed tombstones from ALL sibling scopes' member_ids
      if (tombstoneSet.size > 0) {
        for (const c of tenantCursors) {
          if (!c || c.cursor_key === activeCursorKey || !Array.isArray(c.member_ids)) continue;
          const filtered = c.member_ids.filter((id) => !tombstoneSet.has(id));
          if (filtered.length !== c.member_ids.length) {
            cursorStore.put({
              ...c,
              member_ids: filtered,
              updated_at_ms: nowMs,
            });
          }
        }
      }

      // 4. Update active scope cursor & membership
      let nextActiveMemberIds: string[] | undefined = undefined;
      if (existing || delta.latest_at) {
        if (Array.isArray(existing?.member_ids)) {
          const nextSet = new Set(existing.member_ids.filter((id) => !removedFromScopeSet.has(id)));
          for (const id of upsertedIds) nextSet.add(id);
          nextActiveMemberIds = Array.from(nextSet);
        }

        const resolvedProjectId = delta.project_id ?? existing?.project_id;
        const resolvedProjectSlug = delta.project_slug ?? existing?.project_slug;

        if (delta.latest_at) {
          cursorStore.put({
            cursor_key: activeCursorKey,
            tenant_slug: tenantSlug,
            scope,
            project_id: resolvedProjectId,
            project_slug: resolvedProjectSlug,
            latest_at: delta.latest_at,
            schema_version: CACHE_SCHEMA_VERSION,
            include_cold_archive: delta.include_cold_archive ?? existing?.include_cold_archive,
            cold_count: delta.cold_count ?? existing?.cold_count,
            cold_backlog_count: delta.cold_backlog_count ?? existing?.cold_backlog_count,
            has_hydrated_full: delta.has_hydrated_full ?? existing?.has_hydrated_full,
            member_ids: nextActiveMemberIds,
            updated_at_ms: nowMs,
          } satisfies SyncCursorRecord);
        } else if (existing && nextActiveMemberIds) {
          cursorStore.put({
            ...existing,
            member_ids: nextActiveMemberIds,
            updated_at_ms: nowMs,
          });
        }

        if (resolvedProjectId && resolvedProjectSlug) {
          metaStore.put({
            key: makeProjectSlugMetaKey(tenantSlug, resolvedProjectSlug),
            value: resolvedProjectId,
          } satisfies MetaRecord);
        }
      }

      // 5. Prune scope-evicted IDs from shared work_items ONLY if no sibling scope references them
      if (evictedSet.size > 0) {
        const stillReferenced = new Set<string>(nextActiveMemberIds || upsertedIds);
        for (const c of tenantCursors) {
          if (!c || c.cursor_key === activeCursorKey) continue;
          if (Array.isArray(c.member_ids)) {
            for (const id of c.member_ids) {
              if (!tombstoneSet.has(id)) stillReferenced.add(id);
            }
          }
        }
        for (const id of evictedSet) {
          if (!stillReferenced.has(id)) {
            itemStore.delete(makeWorkItemPk(tenantSlug, id));
          }
        }
      }
    };

    await done;
  } catch {
    // Non-fatal
  }
}

/**
 * Removes all cached items, sync cursors, and slug aliases belonging to a single tenant.
 */
export async function clearTenantStore(tenantSlug: string): Promise<void> {
  if (!tenantSlug) return;
  const db = await openWorkItemStore();
  if (!db) return;

  try {
    const tx = db.transaction([STORE_WORK_ITEMS, STORE_SYNC_CURSORS, STORE_META], 'readwrite');
    const done = txDone(tx);
    const itemStore = tx.objectStore(STORE_WORK_ITEMS);
    const cursorStore = tx.objectStore(STORE_SYNC_CURSORS);
    const metaStore = tx.objectStore(STORE_META);

    const itemKeysReq = itemStore.index('by_tenant').getAllKeys(IDBKeyRange.only(tenantSlug));
    itemKeysReq.onsuccess = () => {
      for (const key of (itemKeysReq.result || []) as IDBValidKey[]) {
        itemStore.delete(key);
      }
    };

    const cursorKeysReq = cursorStore.index('by_tenant').getAllKeys(IDBKeyRange.only(tenantSlug));
    cursorKeysReq.onsuccess = () => {
      for (const key of (cursorKeysReq.result || []) as IDBValidKey[]) {
        cursorStore.delete(key);
      }
    };

    const prefix = `${META_PREFIX_PROJECT_SLUG}${tenantSlug}::`;
    const metaKeysReq = metaStore.getAllKeys();
    metaKeysReq.onsuccess = () => {
      for (const key of (metaKeysReq.result || []) as IDBValidKey[]) {
        if (typeof key === 'string' && key.startsWith(prefix)) {
          metaStore.delete(key);
        }
      }
    };

    await done;
  } catch {
    // Non-fatal
  }
}

/**
 * Checks whether the active tenant changed since the last session; if so, wipes
 * the previous tenant's cached data and updates `active_tenant`.
 */
export async function ensureActiveTenantStore(tenantSlug: string): Promise<boolean> {
  if (!tenantSlug) return false;
  const db = await openWorkItemStore();
  if (!db) return false;

  try {
    const readTx = db.transaction([STORE_META], 'readonly');
    const existing = await requestToPromise<MetaRecord | undefined>(
      readTx.objectStore(STORE_META).get(META_KEY_ACTIVE_TENANT)
    );
    await txDone(readTx);

    const prevTenant = typeof existing?.value === 'string' ? existing.value : null;
    if (prevTenant && prevTenant !== tenantSlug) {
      const writeTx = db.transaction([STORE_WORK_ITEMS, STORE_SYNC_CURSORS, STORE_META], 'readwrite');
      writeTx.objectStore(STORE_WORK_ITEMS).clear();
      writeTx.objectStore(STORE_SYNC_CURSORS).clear();
      writeTx.objectStore(STORE_META).clear();
      writeTx.objectStore(STORE_META).put({
        key: META_KEY_SCHEMA_VERSION,
        value: CACHE_SCHEMA_VERSION,
      } satisfies MetaRecord);
      writeTx.objectStore(STORE_META).put({
        key: META_KEY_ACTIVE_TENANT,
        value: tenantSlug,
      } satisfies MetaRecord);
      await txDone(writeTx);
      return true;
    }

    if (!prevTenant) {
      const writeTx = db.transaction([STORE_META], 'readwrite');
      writeTx.objectStore(STORE_META).put({
        key: META_KEY_ACTIVE_TENANT,
        value: tenantSlug,
      } satisfies MetaRecord);
      await txDone(writeTx);
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Fully wipes all IndexedDB work items, sync cursors, and active tenant metadata.
 * Used on logout and explicit cache resets. Clears stores instead of calling
 * `deleteDatabase` so concurrent open tabs are not blocked.
 */
export async function wipeWorkItemStore(): Promise<void> {
  const db = await openWorkItemStore();
  if (!db) return;

  try {
    const tx = db.transaction([STORE_WORK_ITEMS, STORE_SYNC_CURSORS, STORE_META], 'readwrite');
    tx.objectStore(STORE_WORK_ITEMS).clear();
    tx.objectStore(STORE_SYNC_CURSORS).clear();
    tx.objectStore(STORE_META).clear();
    tx.objectStore(STORE_META).put({
      key: META_KEY_SCHEMA_VERSION,
      value: CACHE_SCHEMA_VERSION,
    } satisfies MetaRecord);
    await txDone(tx);
  } catch {
    // Non-fatal
  }
}
