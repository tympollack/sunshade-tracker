'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { WorkItem } from '@/types/tracker';
import {
  getProjectCache,
  setProjectCache,
  DEFAULT_PROJECT_SETTINGS,
} from '@/context/ProjectDataContext';
import {
  applyDeltaToStore,
  isWorkItemStoreAvailable,
  replaceScopeWorkItems,
} from '@/lib/cache/workItemStore';
import { hydrateFromStore, resolveSyncScope } from '@/lib/cache/syncOrchestrator';

export interface UseProjectItemsOptions {
  projectId?: string;
  projectSlug?: string;
  tenantSlug?: string;
  isAllProjects?: boolean;
  autoPoll?: boolean;
  pollIntervalMs?: number;
}

export interface UseProjectItemsResult {
  items: WorkItem[];
  setItems: React.Dispatch<React.SetStateAction<WorkItem[]>>;
  loading: boolean;
  isLoadingItems: boolean;
  isHydrated: boolean;
  isRefreshing: boolean;
  error: string | null;
  coldCount: number;
  lastSyncedAt: string | null;
  loadColdArchive: () => Promise<void>;
  pollDelta: () => Promise<void>;
  refetch: () => Promise<void>;
}

/**
 * Deduplicates work items by `id`, keeping the last occurrence for any duplicate ID
 * while preserving the position of its first appearance.
 */
export function dedupeItemsById(items: WorkItem[]): WorkItem[] {
  if (!Array.isArray(items) || items.length <= 1) return Array.isArray(items) ? items : [];
  const latestById = new Map<string, WorkItem>();
  for (const item of items) {
    if (!item?.id) continue;
    latestById.set(item.id, item);
  }
  const emitted = new Set<string>();
  const result: WorkItem[] = [];
  for (const item of items) {
    if (!item?.id) {
      result.push(item);
      continue;
    }
    if (emitted.has(item.id)) continue;
    emitted.add(item.id);
    result.push(latestById.get(item.id)!);
  }
  return result;
}

/**
 * Reconciles an incremental delta sync payload against existing state.
 * 1. Upserts mutated items (overwrites existing by ID, appends newly created).
 * 2. Evicts tombstoned records present in deletedIds.
 * 3. Guarantees unique IDs across surviving and newly appended items.
 */
export function reconcileDelta(
  currentItems: WorkItem[],
  deltaItems: WorkItem[],
  deletedIds: string[]
): WorkItem[] {
  const deletedSet = new Set(deletedIds);
  const dedupedCurrent = dedupeItemsById(currentItems);
  const dedupedDelta = dedupeItemsById(deltaItems);
  const deltaMap = new Map(dedupedDelta.map((item) => [item.id, item]));

  // Evict tombstoned IDs and update existing items
  const surviving = dedupedCurrent
    .filter((item) => !deletedSet.has(item.id))
    .map((item) => deltaMap.get(item.id) ?? item);

  // Append newly created items not previously in local state
  const existingIdSet = new Set(dedupedCurrent.map((i) => i.id));
  const newItems = dedupedDelta.filter(
    (item) => !existingIdSet.has(item.id) && !deletedSet.has(item.id)
  );

  return [...surviving, ...newItems];
}

/**
 * Merges cold archived completed items smoothly into state without thrashing
 * or introducing duplicate IDs.
 */
export function mergeColdArchive(
  currentItems: WorkItem[],
  coldItems: WorkItem[]
): WorkItem[] {
  const dedupedCurrent = dedupeItemsById(currentItems);
  const dedupedCold = dedupeItemsById(coldItems);
  const coldMap = new Map(dedupedCold.map((i) => [i.id, i]));
  const updated = dedupedCurrent.map((i) => coldMap.get(i.id) || i);
  const currentIdSet = new Set(dedupedCurrent.map((i) => i.id));
  const newlyAdded = dedupedCold.filter((i) => !currentIdSet.has(i.id));
  return [...updated, ...newlyAdded];
}

export function useProjectItems(options: UseProjectItemsOptions = {}): UseProjectItemsResult {
  const {
    projectId,
    projectSlug,
    tenantSlug,
    isAllProjects = false,
    autoPoll = true,
    pollIntervalMs = 120000,
  } = options;

  const cacheKey = projectId || projectSlug || (isAllProjects ? 'all' : undefined);
  const cachedEntry = cacheKey ? getProjectCache(cacheKey, tenantSlug) : undefined;

  const [items, _setItems] = useState<WorkItem[]>(() => cachedEntry?.items || []);
  const [loading, setLoading] = useState<boolean>(() => !cachedEntry && Boolean(projectId || projectSlug || isAllProjects));
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [coldCount, setColdCount] = useState<number>(0);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(() => cachedEntry?.latestAt || null);

  const lastSyncedAtRef = useRef<string | null>(cachedEntry?.latestAt || null);
  const isFetchingRef = useRef(false);
  const hasLoadedColdArchiveRef = useRef(false);
  const prevCacheKeyRef = useRef<string | undefined>(cacheKey);

  // Synchronize state updates to the client project cache immediately
  const setItems: React.Dispatch<React.SetStateAction<WorkItem[]>> = useCallback(
    (action) => {
      _setItems((prev) => {
        const next = typeof action === 'function' ? action(prev) : action;
        if (cacheKey) {
          const cur = getProjectCache(cacheKey, tenantSlug);
          setProjectCache(
            cacheKey,
            {
              items: next,
              settings: cur?.settings || DEFAULT_PROJECT_SETTINGS,
              latestAt: lastSyncedAtRef.current || new Date().toISOString(),
              tenantSlug,
              isPartial: cur?.isPartial ?? false,
              hasSchema: cur?.hasSchema ?? false,
            },
            projectId && projectSlug ? (cacheKey === projectId ? projectSlug : projectId) : undefined,
            tenantSlug
          );
        }
        return next;
      });
    },
    [cacheKey, projectId, projectSlug]
  );

  const buildBaseUrl = useCallback(
    (includeCold = false, updatedSince?: string) => {
      const params = new URLSearchParams();
      if (tenantSlug) params.set('tenant_slug', tenantSlug);
      if (isAllProjects) {
        params.set('all_projects', 'true');
      } else if (projectId) {
        params.set('project_id', projectId);
      } else if (projectSlug) {
        params.set('project_slug', projectSlug);
      }

      if (includeCold) {
        params.set('include_cold_archive', 'true');
      }
      if (updatedSince) {
        params.set('updated_since', updatedSince);
      }

      return `/api/v1/items?${params.toString()}`;
    },
    [tenantSlug, isAllProjects, projectId, projectSlug]
  );

  const fetchInitial = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      else setIsRefreshing(true);
      setError(null);

      try {
        const requestedCold = hasLoadedColdArchiveRef.current;
        const url = buildBaseUrl(requestedCold);
        const headers: Record<string, string> = {};
        if (tenantSlug) headers['x-tenant-slug'] = tenantSlug;
        const res = await fetch(url, { credentials: 'include', headers });
        if (res.ok) {
          const data = await res.json();
          const fetchedItems = dedupeItemsById(data.items || []);
          const preserveColdFromRace = !requestedCold && hasLoadedColdArchiveRef.current;
          const latest = data.cursor || data.latest_at || new Date().toISOString();
          lastSyncedAtRef.current = latest;
          setLastSyncedAt(latest);

          if (tenantSlug && isWorkItemStoreAvailable() && !preserveColdFromRace) {
            const scope = resolveSyncScope({ projectId, projectSlug, isAllProjects });
            void replaceScopeWorkItems(
              tenantSlug,
              scope,
              fetchedItems,
              {
                latest_at: latest,
                project_id: isAllProjects ? undefined : projectId || data.project?.id,
                project_slug: isAllProjects ? undefined : projectSlug || data.project?.slug,
                include_cold_archive: requestedCold,
                cold_count: typeof data.cold_count === 'number' ? data.cold_count : undefined,
                cold_backlog_count:
                  typeof data.cold_backlog_count === 'number' ? data.cold_backlog_count : undefined,
                has_hydrated_full: true,
              },
              isAllProjects ? undefined : projectId || data.project?.id
            );
          }

          if (preserveColdFromRace) {
            _setItems((prev) => {
              const next = mergeColdArchive(prev, fetchedItems);
              if (cacheKey) {
                const cur = getProjectCache(cacheKey, tenantSlug);
                setProjectCache(
                  cacheKey,
                  {
                    items: next,
                    settings: cur?.settings || DEFAULT_PROJECT_SETTINGS,
                    latestAt: latest,
                    tenantSlug,
                    isPartial: false,
                    hasSchema: cur?.hasSchema ?? false,
                  },
                  projectId && projectSlug ? (cacheKey === projectId ? projectSlug : projectId) : undefined,
                  tenantSlug
                );
              }
              return next;
            });
            setColdCount(0);
          } else {
            _setItems(fetchedItems);

            if (cacheKey) {
              const cur = getProjectCache(cacheKey, tenantSlug);
              setProjectCache(
                cacheKey,
                {
                  items: fetchedItems,
                  settings: cur?.settings || DEFAULT_PROJECT_SETTINGS,
                  latestAt: latest,
                  tenantSlug,
                  isPartial: false,
                  hasSchema: cur?.hasSchema ?? false,
                },
                projectId && projectSlug ? (cacheKey === projectId ? projectSlug : projectId) : undefined,
                tenantSlug
              );
            }

            if (typeof data.cold_count === 'number') {
              setColdCount(data.cold_count);
            }
          }
        } else {
          const err = await res.json().catch(() => ({}));
          setError(err.error || `Failed to fetch items (${res.status})`);
        }
      } catch (err: any) {
        setError(err.message || 'Network error fetching items');
      } finally {
        setLoading(false);
        setIsRefreshing(false);
      }
    },
    [buildBaseUrl, cacheKey, projectId, projectSlug, tenantSlug]
  );

  const loadColdArchive = useCallback(async () => {
    try {
      const url = buildBaseUrl(true);
      const headers: Record<string, string> = {};
      if (tenantSlug) headers['x-tenant-slug'] = tenantSlug;
      const res = await fetch(url, { credentials: 'include', headers });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.items)) {
          setItems((prev) => mergeColdArchive(prev, data.items));
          hasLoadedColdArchiveRef.current = true;
          setColdCount(0);
        }
        if (data.latest_at) {
          lastSyncedAtRef.current = data.latest_at;
          setLastSyncedAt(data.latest_at);
        }
      }
    } catch {
      // Gracefully ignore load errors
    }
  }, [buildBaseUrl, setItems, tenantSlug]);

  const pollDelta = useCallback(async () => {
    if (!lastSyncedAtRef.current || isFetchingRef.current) return;
    isFetchingRef.current = true;

    try {
      const syncedAt = lastSyncedAtRef.current;
      const url = buildBaseUrl(hasLoadedColdArchiveRef.current, syncedAt);

      const headers: Record<string, string> = {
        'If-Modified-Since': syncedAt,
      };
      if (tenantSlug) headers['x-tenant-slug'] = tenantSlug;

      const res = await fetch(url, {
        credentials: 'include',
        headers,
      });

      // HTTP 304 Not Modified: zero state updates
      if (res.status === 304) {
        return;
      }

      if (res.ok) {
        const data = await res.json();
        if (data.is_delta) {
          const deltaItems = data.items || [];
          const deletedIds = Array.from(
            new Set([
              ...(data.deleted_ids || []),
              ...(data.tombstone_ids || []),
              ...(data.evicted_ids || []),
            ])
          );
          const nextLatestAt = data.cursor || data.latest_at || lastSyncedAtRef.current || new Date().toISOString();

          if (tenantSlug && isWorkItemStoreAvailable()) {
            const scope = resolveSyncScope({ projectId, projectSlug, isAllProjects });
            void applyDeltaToStore(tenantSlug, scope, {
              items: deltaItems,
              deleted_ids: deletedIds,
              tombstone_ids: Array.isArray(data.tombstone_ids) ? data.tombstone_ids : undefined,
              evicted_ids: Array.isArray(data.evicted_ids) ? data.evicted_ids : undefined,
              latest_at: nextLatestAt,
              project_id: isAllProjects ? undefined : projectId || data.project?.id,
              project_slug: isAllProjects ? undefined : projectSlug || data.project?.slug,
              include_cold_archive: hasLoadedColdArchiveRef.current,
            });
          }

          _setItems((prev) => {
            const next = reconcileDelta(prev, deltaItems, deletedIds);
            if (cacheKey) {
              const cur = getProjectCache(cacheKey, tenantSlug);
              setProjectCache(
                cacheKey,
                {
                  items: next,
                  settings: cur?.settings || DEFAULT_PROJECT_SETTINGS,
                  latestAt: nextLatestAt,
                  tenantSlug,
                  isPartial: false,
                  hasSchema: cur?.hasSchema ?? false,
                },
                projectId && projectSlug ? (cacheKey === projectId ? projectSlug : projectId) : undefined,
                tenantSlug
              );
            }
            return next;
          });

          if (data.cursor || data.latest_at) {
            lastSyncedAtRef.current = nextLatestAt;
            setLastSyncedAt(nextLatestAt);
          }
        }
      }
    } catch {
      // Background poll silently ignores transient errors
    } finally {
      isFetchingRef.current = false;
    }
  }, [buildBaseUrl, cacheKey, projectId, projectSlug, tenantSlug]);

  // Initial load / project switch
  useEffect(() => {
    if (!cacheKey) return;

    if (prevCacheKeyRef.current !== cacheKey) {
      prevCacheKeyRef.current = cacheKey;
      hasLoadedColdArchiveRef.current = false;
      setColdCount(0);
    }

    const entry = getProjectCache(cacheKey, tenantSlug);
    if (entry) {
      // Hydrate state immediately from cache with zero skeleton flash
      _setItems(entry.items);
      setLoading(false);

      if (entry.isPartial) {
        // Preloaded entries only carry active items: fetch complete items in background
        fetchInitial(true);
      } else {
        lastSyncedAtRef.current = entry.latestAt;
        setLastSyncedAt(entry.latestAt);
        // Non-blocking background delta fetch
        pollDelta();
      }
    } else if (tenantSlug && isWorkItemStoreAvailable()) {
      let cancelled = false;
      void hydrateFromStore({ tenantSlug, projectId, projectSlug, isAllProjects }).then((hydrated) => {
        if (cancelled) return;
        if (hydrated.hasCache && hydrated.cursor) {
          _setItems(hydrated.items);
          setLoading(false);
          lastSyncedAtRef.current = hydrated.cursor.latest_at;
          setLastSyncedAt(hydrated.cursor.latest_at);
          if (typeof hydrated.cursor.cold_count === 'number') {
            setColdCount(hydrated.cursor.cold_count);
          }
          if (hydrated.cursor.include_cold_archive) {
            hasLoadedColdArchiveRef.current = true;
          }
          pollDelta();
        } else {
          fetchInitial();
        }
      });
      return () => {
        cancelled = true;
      };
    } else {
      fetchInitial();
    }
  }, [cacheKey, fetchInitial, pollDelta, tenantSlug, projectId, projectSlug, isAllProjects]);

  // 2-minute delta polling loop and window focus re-activation
  useEffect(() => {
    if (!autoPoll) return;

    const interval = setInterval(pollDelta, pollIntervalMs);

    const onFocus = () => {
      pollDelta();
    };
    window.addEventListener('focus', onFocus);

    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [autoPoll, pollIntervalMs, pollDelta]);

  return {
    items,
    setItems,
    loading,
    isLoadingItems: loading,
    isHydrated: !loading,
    isRefreshing,
    error,
    coldCount,
    lastSyncedAt,
    loadColdArchive,
    pollDelta,
    refetch: () => fetchInitial(true),
  };
}
