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
  updated_at_ms: number;
}

export interface ApplyDeltaPayload {
  items: WorkItem[];
  deleted_ids: string[];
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
 * Replaces all cached work items for a tenant (or a single project_id) and updates
 * the corresponding sync cursor atomically in a single transaction.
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
  try {
    const tx = db.transaction([STORE_WORK_ITEMS, STORE_SYNC_CURSORS], 'readwrite');
    const itemStore = tx.objectStore(STORE_WORK_ITEMS);
    const cursorStore = tx.objectStore(STORE_SYNC_CURSORS);

    // Delete existing rows in scope before writing the fresh snapshot
    const keyRange = IDBKeyRange.only(
      projectId ? makeTenantProjectKey(tenantSlug, projectId) : tenantSlug
    );
    const index = itemStore.index(projectId ? 'by_tenant_project' : 'by_tenant');
    const existingKeys = await requestToPromise<IDBValidKey[]>(index.getAllKeys(keyRange));
    for (const key of existingKeys || []) {
      itemStore.delete(key);
    }

    for (const item of items) {
      if (!item?.id) continue;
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
      cursor_key: makeCursorKey(tenantSlug, scope),
      tenant_slug: tenantSlug,
      scope,
      project_id: cursor.project_id ?? projectId,
      schema_version: CACHE_SCHEMA_VERSION,
      updated_at_ms: nowMs,
    } satisfies SyncCursorRecord);

    await txDone(tx);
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
    const tx = db.transaction([STORE_SYNC_CURSORS], 'readwrite');
    tx.objectStore(STORE_SYNC_CURSORS).put({
      ...cursor,
      cursor_key: makeCursorKey(cursor.tenant_slug, cursor.scope),
      schema_version: CACHE_SCHEMA_VERSION,
      updated_at_ms: Date.now(),
    } satisfies SyncCursorRecord);
    await txDone(tx);
  } catch {
    // Non-fatal
  }
}

/**
 * Applies an incremental delta payload (upserts + tombstones/evictions + cursor advance)
 * inside a single atomic readwrite IndexedDB transaction.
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
  const deletedSet = new Set((delta.deleted_ids || []).filter(Boolean));

  try {
    const tx = db.transaction([STORE_WORK_ITEMS, STORE_SYNC_CURSORS], 'readwrite');
    const itemStore = tx.objectStore(STORE_WORK_ITEMS);
    const cursorStore = tx.objectStore(STORE_SYNC_CURSORS);

    for (const id of deletedSet) {
      itemStore.delete(makeWorkItemPk(tenantSlug, id));
    }

    for (const item of delta.items || []) {
      if (!item?.id || deletedSet.has(item.id)) continue;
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
    }

    if (delta.latest_at) {
      const existing = await requestToPromise<SyncCursorRecord | undefined>(
        cursorStore.get(makeCursorKey(tenantSlug, scope))
      );
      cursorStore.put({
        cursor_key: makeCursorKey(tenantSlug, scope),
        tenant_slug: tenantSlug,
        scope,
        project_id: delta.project_id ?? existing?.project_id,
        project_slug: delta.project_slug ?? existing?.project_slug,
        latest_at: delta.latest_at,
        schema_version: CACHE_SCHEMA_VERSION,
        include_cold_archive: delta.include_cold_archive ?? existing?.include_cold_archive,
        cold_count: delta.cold_count ?? existing?.cold_count,
        cold_backlog_count: delta.cold_backlog_count ?? existing?.cold_backlog_count,
        has_hydrated_full: delta.has_hydrated_full ?? existing?.has_hydrated_full,
        updated_at_ms: nowMs,
      } satisfies SyncCursorRecord);
    }

    await txDone(tx);
  } catch {
    // Non-fatal
  }
}

/**
 * Removes all cached items and sync cursors belonging to a single tenant.
 */
export async function clearTenantStore(tenantSlug: string): Promise<void> {
  if (!tenantSlug) return;
  const db = await openWorkItemStore();
  if (!db) return;

  try {
    const tx = db.transaction([STORE_WORK_ITEMS, STORE_SYNC_CURSORS], 'readwrite');
    const itemIndex = tx.objectStore(STORE_WORK_ITEMS).index('by_tenant');
    const cursorIndex = tx.objectStore(STORE_SYNC_CURSORS).index('by_tenant');

    const itemKeys = await requestToPromise<IDBValidKey[]>(itemIndex.getAllKeys(IDBKeyRange.only(tenantSlug)));
    for (const key of itemKeys || []) {
      tx.objectStore(STORE_WORK_ITEMS).delete(key);
    }

    const cursorKeys = await requestToPromise<IDBValidKey[]>(cursorIndex.getAllKeys(IDBKeyRange.only(tenantSlug)));
    for (const key of cursorKeys || []) {
      tx.objectStore(STORE_SYNC_CURSORS).delete(key);
    }

    await txDone(tx);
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
    tx.objectStore(STORE_META).delete(META_KEY_ACTIVE_TENANT);
    tx.objectStore(STORE_META).put({
      key: META_KEY_SCHEMA_VERSION,
      value: CACHE_SCHEMA_VERSION,
    } satisfies MetaRecord);
    await txDone(tx);
  } catch {
    // Non-fatal
  }
}
