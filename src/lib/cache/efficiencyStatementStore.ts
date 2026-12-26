'use client';

import type { EfficiencyMetricsPayload } from '@/lib/services/valueLedgerService';

/**
 * Two-tier client cache for Efficiency Statements (Month / Quarter / Year / Custom):
 * 1. Synchronous in-memory `Map` for 0ms timeframe toggles & `< Prev` / `Next >` stepping.
 * 2. Durable IndexedDB store (`sunshade_tracker_efficiency_cache`) surviving reloads.
 *
 * All keys are tenant-scoped and wiped completely on sign-out.
 * Operations fail soft when IndexedDB is unavailable (SSR, private mode, tests).
 */

export const EFFICIENCY_CACHE_DB_NAME = 'sunshade_tracker_efficiency_cache';
export const EFFICIENCY_CACHE_DB_VERSION = 1;
export const EFFICIENCY_STORE_NAME = 'statements';

export const OPEN_PERIOD_REVALIDATE_MS = 60_000; // 60 seconds
export const CLOSED_PERIOD_REVALIDATE_MS = 60 * 60_000; // 1 hour

export interface EfficiencyCacheKeyParams {
  tenantSlug: string;
  periodType: string;
  startDate: string;
  endDate: string;
  configHash?: string;
}

export interface CachedEfficiencyEntry {
  key: string;
  tenantSlug: string;
  periodType: string;
  startDate: string;
  endDate: string;
  configHash: string;
  payload: EfficiencyMetricsPayload;
  etag: string | null;
  fetchedAt: number;
  isClosed: boolean;
}

const memoryCache = new Map<string, CachedEfficiencyEntry>();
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

function normalizeKeyBound(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const parsed = new Date(trimmed);
  return isNaN(parsed.getTime()) ? trimmed : parsed.toISOString();
}

export function buildEfficiencyCacheKey(params: EfficiencyCacheKeyParams): string {
  const tenant = (params.tenantSlug || '').trim();
  const period = (params.periodType || 'month').toLowerCase().trim();
  const start = normalizeKeyBound(params.startDate);
  const end = normalizeKeyBound(params.endDate);
  const cfg = (params.configHash || 'default').trim();
  return `${tenant}:${period}:${start}:${end}:${cfg}`;
}

export function isStatementRevalidationDue(
  entry: Pick<CachedEfficiencyEntry, 'fetchedAt' | 'isClosed'>,
  nowMs: number = Date.now()
): boolean {
  const ageMs = Math.max(0, nowMs - entry.fetchedAt);
  if (entry.isClosed) {
    return ageMs >= CLOSED_PERIOD_REVALIDATE_MS;
  }
  return ageMs >= OPEN_PERIOD_REVALIDATE_MS;
}

export function formatStatementCacheTimestamp(fetchedAt: number | null | undefined): string {
  if (!fetchedAt || !Number.isFinite(fetchedAt)) return '';
  try {
    return new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(fetchedAt));
  } catch {
    return '';
  }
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

async function openEfficiencyDb(): Promise<IDBDatabase | null> {
  const factory = getIndexedDBFactory();
  if (!factory) return null;

  if (dbPromise) return dbPromise;

  const openGen = generation;
  const promise = (async () => {
    try {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = factory.open(EFFICIENCY_CACHE_DB_NAME, EFFICIENCY_CACHE_DB_VERSION);
        req.onupgradeneeded = () => {
          const upgradeDb = req.result;
          if (!upgradeDb.objectStoreNames.contains(EFFICIENCY_STORE_NAME)) {
            const store = upgradeDb.createObjectStore(EFFICIENCY_STORE_NAME, {
              keyPath: 'key',
            });
            store.createIndex('by_tenant', 'tenantSlug', { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('Failed to open efficiency cache DB'));
        req.onblocked = () => reject(new Error('Efficiency cache DB open blocked'));
      });

      if (openGen !== generation) {
        try {
          db.close();
        } catch {
          // ignore
        }
        return null;
      }

      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          // ignore
        }
        if (openGen === generation) dbPromise = null;
      };

      return db;
    } catch {
      if (openGen === generation) dbPromise = null;
      return null;
    }
  })();

  dbPromise = promise;
  return promise;
}

/**
 * Fast synchronous in-memory lookup (0ms render path).
 */
export function getCachedStatementSync(key: string): CachedEfficiencyEntry | null {
  if (!key) return null;
  return memoryCache.get(key) ?? null;
}

/**
 * Two-layer lookup: checks synchronous memory Map first, then hydrates from IndexedDB.
 */
export async function getCachedStatement(key: string): Promise<CachedEfficiencyEntry | null> {
  if (!key) return null;
  const mem = memoryCache.get(key);
  if (mem) return mem;

  const db = await openEfficiencyDb();
  if (!db) return null;

  try {
    const tx = db.transaction([EFFICIENCY_STORE_NAME], 'readonly');
    const record = await requestToPromise<CachedEfficiencyEntry | undefined>(
      tx.objectStore(EFFICIENCY_STORE_NAME).get(key)
    );
    await txDone(tx);

    if (record && record.key === key && record.payload) {
      memoryCache.set(key, record);
      return record;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Writes synchronously into the in-memory Map and persists asynchronously to IndexedDB.
 */
export async function putCachedStatement(entry: CachedEfficiencyEntry): Promise<void> {
  if (!entry?.key || !entry.payload) return;
  memoryCache.set(entry.key, entry);

  const db = await openEfficiencyDb();
  if (!db) return;

  try {
    const tx = db.transaction([EFFICIENCY_STORE_NAME], 'readwrite');
    tx.objectStore(EFFICIENCY_STORE_NAME).put(entry);
    await txDone(tx);
  } catch {
    // Non-fatal: in-memory cache still provides 0ms reads
  }
}

/**
 * Clears cached statements for a single tenant.
 */
export async function clearTenantEfficiencyCache(tenantSlug: string): Promise<void> {
  if (!tenantSlug) return;
  for (const [k, v] of memoryCache.entries()) {
    if (v.tenantSlug === tenantSlug) {
      memoryCache.delete(k);
    }
  }

  const db = await openEfficiencyDb();
  if (!db) return;

  try {
    const tx = db.transaction([EFFICIENCY_STORE_NAME], 'readwrite');
    const done = txDone(tx);
    const store = tx.objectStore(EFFICIENCY_STORE_NAME);
    const keysReq = store.index('by_tenant').getAllKeys(IDBKeyRange.only(tenantSlug));
    keysReq.onsuccess = () => {
      for (const k of (keysReq.result || []) as IDBValidKey[]) {
        store.delete(k);
      }
    };
    await done;
  } catch {
    // Non-fatal
  }
}

/**
 * Clears only the in-memory Map (useful for unit tests).
 */
export function clearEfficiencyStatementMemoryCache(): void {
  memoryCache.clear();
}

/**
 * Closes the IndexedDB connection (primarily for tests/logout).
 */
export async function closeEfficiencyStatementStore(): Promise<void> {
  generation += 1;
  const pending = dbPromise;
  dbPromise = null;
  if (!pending) return;
  try {
    const db = await pending;
    db?.close();
  } catch {
    // ignore
  }
}

/**
 * Wipes both in-memory Map and IndexedDB entries across all tenants.
 * Invoked on sign-out to guarantee strict tenant/session isolation.
 */
export async function wipeEfficiencyStatementCache(): Promise<void> {
  memoryCache.clear();
  const db = await openEfficiencyDb();
  if (!db) return;

  try {
    const tx = db.transaction([EFFICIENCY_STORE_NAME], 'readwrite');
    tx.objectStore(EFFICIENCY_STORE_NAME).clear();
    await txDone(tx);
  } catch {
    // Non-fatal
  }
}
