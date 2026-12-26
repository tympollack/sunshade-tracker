'use client';

import type { WorkItem } from '@/types/tracker';
import {
  PORTFOLIO_CURSOR_SCOPE,
  SyncCursorRecord,
  applyDeltaToStore,
  deleteWorkItems,
  ensureActiveTenantStore,
  getCachedWorkItems,
  getScopeWorkItems,
  getSyncCursor,
  putWorkItems,
  replaceScopeWorkItems,
  resolveProjectIdBySlug,
} from './workItemStore';

/**
 * Stale-while-revalidate (SWR) delta sync orchestrator backed by IndexedDB.
 *
 * - Hydrates cached items + sync cursor immediately on mount/reload.
 * - Deduplicates concurrent delta requests per `(tenantSlug, scope)` key.
 * - Applies server deltas (upserts, tombstones, status/type/move evictions)
 *   atomically alongside cursor updates.
 * - Supports optimistic local writes/deletes WITHOUT advancing the server
 *   `sync_cursors.latest_at` watermark so the next delta poll always receives
 *   authoritative server state.
 */

export interface SyncTarget {
  tenantSlug: string;
  projectId?: string;
  projectSlug?: string;
  isAllProjects?: boolean;
  includeColdArchive?: boolean;
}

export interface HydratedStoreResult {
  items: WorkItem[];
  cursor: SyncCursorRecord | null;
  hasCache: boolean;
}

export type DeltaSyncResult =
  | {
      status: 'not_modified';
      items: null;
      deletedIds: string[];
      tombstoneIds: string[];
      evictedIds: string[];
      latestAt: string | null;
    }
  | {
      status: 'updated';
      items: WorkItem[];
      deletedIds: string[];
      tombstoneIds: string[];
      evictedIds: string[];
      latestAt: string;
      coldCount?: number;
      coldBacklogCount?: number;
    }
  | {
      status: 'replaced';
      items: WorkItem[];
      deletedIds: string[];
      tombstoneIds: string[];
      evictedIds: string[];
      latestAt: string;
      coldCount?: number;
      coldBacklogCount?: number;
    }
  | {
      status: 'skipped' | 'error';
      items: null;
      deletedIds: string[];
      tombstoneIds: string[];
      evictedIds: string[];
      latestAt: string | null;
      error?: string;
    };

export interface RunDeltaSyncOptions extends SyncTarget {
  updatedSince?: string | null;
  fetcher?: typeof fetch;
}

const inFlightDeltaSyncs = new Map<string, Promise<DeltaSyncResult>>();

export function resetInFlightDeltaSyncs(): void {
  inFlightDeltaSyncs.clear();
}

export function resolveSyncScope(target: Pick<SyncTarget, 'projectId' | 'projectSlug' | 'isAllProjects'>): string {
  if (target.isAllProjects) return PORTFOLIO_CURSOR_SCOPE;
  if (target.projectId) return target.projectId;
  if (target.projectSlug) return `slug:${target.projectSlug}`;
  return PORTFOLIO_CURSOR_SCOPE;
}

function makeInFlightKey(tenantSlug: string, scope: string, includeColdArchive?: boolean): string {
  return `${tenantSlug}::${scope}::${includeColdArchive ? 'cold' : 'hot'}`;
}

export function buildItemsSyncUrl(
  target: SyncTarget,
  updatedSince?: string | null
): string {
  const params = new URLSearchParams();
  if (target.tenantSlug) params.set('tenant_slug', target.tenantSlug);
  if (target.isAllProjects) {
    params.set('all_projects', 'true');
  } else if (target.projectId) {
    params.set('project_id', target.projectId);
  } else if (target.projectSlug) {
    params.set('project_slug', target.projectSlug);
  }
  if (target.includeColdArchive) {
    params.set('include_cold_archive', 'true');
  }
  if (updatedSince) {
    params.set('updated_since', updatedSince);
  }
  return `/api/v1/items?${params.toString()}`;
}

/**
 * Hydrates cached work items and the matching sync cursor from IndexedDB.
 * Automatically wipes the durable cache if the active tenant changed.
 */
export async function hydrateFromStore(target: SyncTarget): Promise<HydratedStoreResult> {
  if (!target.tenantSlug) {
    return { items: [], cursor: null, hasCache: false };
  }

  const tenantSwitched = await ensureActiveTenantStore(target.tenantSlug);
  if (tenantSwitched) {
    return { items: [], cursor: null, hasCache: false };
  }

  let resolvedProjectId = target.isAllProjects ? undefined : target.projectId;
  if (!target.isAllProjects && !resolvedProjectId && target.projectSlug) {
    resolvedProjectId = (await resolveProjectIdBySlug(target.tenantSlug, target.projectSlug)) ?? undefined;
  }

  const scope = resolveSyncScope({
    projectId: resolvedProjectId,
    projectSlug: target.projectSlug,
    isAllProjects: target.isAllProjects,
  });
  let cursor = await getSyncCursor(target.tenantSlug, scope);

  // Fallback to slug-scoped cursor or tenant-wide portfolio cursor when project-specific cursor is absent
  let readScope = scope;
  const projectFilterId = target.isAllProjects ? undefined : resolvedProjectId;
  if (!cursor && !target.isAllProjects && target.projectSlug && resolvedProjectId) {
    const slugScope = `slug:${target.projectSlug}`;
    const slugCursor = await getSyncCursor(target.tenantSlug, slugScope);
    if (slugCursor) {
      cursor = slugCursor;
      readScope = slugScope;
    }
  }
  if (!cursor && !target.isAllProjects && projectFilterId) {
    const portfolioCursor = await getSyncCursor(target.tenantSlug, PORTFOLIO_CURSOR_SCOPE);
    if (portfolioCursor) {
      cursor = portfolioCursor;
      readScope = PORTFOLIO_CURSOR_SCOPE;
    }
  }

  if (!cursor) {
    return { items: [], cursor: null, hasCache: false };
  }

  const scopeItems = await getScopeWorkItems(target.tenantSlug, readScope, projectFilterId);
  const items =
    readScope === PORTFOLIO_CURSOR_SCOPE && projectFilterId
      ? scopeItems.filter((it) => it.project_id === projectFilterId)
      : scopeItems;
  return {
    items,
    cursor,
    hasCache: items.length > 0 || Boolean(cursor.latest_at),
  };
}

/**
 * Runs a deduplicated delta sync (or full refresh when no cursor exists) against
 * `GET /api/v1/items` and persists the result atomically into IndexedDB.
 */
export async function runDeltaSync(options: RunDeltaSyncOptions): Promise<DeltaSyncResult> {
  const { tenantSlug, includeColdArchive = false, fetcher = fetch } = options;
  if (!tenantSlug) {
    return {
      status: 'skipped',
      items: null,
      deletedIds: [],
      tombstoneIds: [],
      evictedIds: [],
      latestAt: null,
    };
  }

  const scope = resolveSyncScope(options);
  const flightKey = makeInFlightKey(tenantSlug, scope, includeColdArchive);
  const existing = inFlightDeltaSyncs.get(flightKey);
  if (existing) {
    return existing;
  }

  const promise = (async (): Promise<DeltaSyncResult> => {
    try {
      const storedCursor =
        options.updatedSince !== undefined
          ? null
          : await getSyncCursor(tenantSlug, scope);
      const effectiveSince =
        options.updatedSince !== undefined ? options.updatedSince : storedCursor?.latest_at ?? null;

      const url = buildItemsSyncUrl(options, effectiveSince);
      const headers: Record<string, string> = {
        'x-tenant-slug': tenantSlug,
      };
      if (effectiveSince) {
        headers['If-Modified-Since'] = effectiveSince;
      }

      const res = await fetcher(url, {
        credentials: 'include',
        headers,
      });

      if (res.status === 304) {
        return {
          status: 'not_modified',
          items: null,
          deletedIds: [],
          tombstoneIds: [],
          evictedIds: [],
          latestAt: effectiveSince,
        };
      }

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        return {
          status: 'error',
          items: null,
          deletedIds: [],
          tombstoneIds: [],
          evictedIds: [],
          latestAt: effectiveSince,
          error: body?.error || `Sync failed (${res.status})`,
        };
      }

      const data = await res.json();
      const responseItems = Array.isArray(data.items) ? (data.items as WorkItem[]) : [];
      const tombstoneIds = Array.isArray(data.tombstone_ids) ? (data.tombstone_ids as string[]) : [];
      const evictedIds = Array.isArray(data.evicted_ids) ? (data.evicted_ids as string[]) : [];
      const deletedIds = Array.from(
        new Set([
          ...(Array.isArray(data.deleted_ids) ? (data.deleted_ids as string[]) : []),
          ...tombstoneIds,
          ...evictedIds,
        ])
      );
      const latestAt =
        typeof data.cursor === 'string' && data.cursor
          ? data.cursor
          : typeof data.latest_at === 'string' && data.latest_at
          ? data.latest_at
          : effectiveSince || new Date().toISOString();

      const resolvedProjectId = options.isAllProjects
        ? undefined
        : options.projectId || data.project?.id;
      const resolvedProjectSlug = options.isAllProjects
        ? undefined
        : options.projectSlug || data.project?.slug;

      if (data.is_delta) {
        await applyDeltaToStore(tenantSlug, scope, {
          items: responseItems,
          deleted_ids: deletedIds,
          tombstone_ids: data.tombstone_ids !== undefined ? tombstoneIds : undefined,
          evicted_ids: data.evicted_ids !== undefined ? evictedIds : undefined,
          latest_at: latestAt,
          project_id: resolvedProjectId,
          project_slug: resolvedProjectSlug,
          include_cold_archive: includeColdArchive,
        });
        return {
          status: 'updated',
          items: responseItems,
          deletedIds,
          tombstoneIds,
          evictedIds,
          latestAt,
          coldCount: typeof data.cold_count === 'number' ? data.cold_count : undefined,
          coldBacklogCount:
            typeof data.cold_backlog_count === 'number' ? data.cold_backlog_count : undefined,
        };
      }

      await replaceScopeWorkItems(
        tenantSlug,
        scope,
        responseItems,
        {
          latest_at: latestAt,
          project_id: resolvedProjectId,
          project_slug: resolvedProjectSlug,
          include_cold_archive: includeColdArchive,
          cold_count: typeof data.cold_count === 'number' ? data.cold_count : undefined,
          cold_backlog_count:
            typeof data.cold_backlog_count === 'number' ? data.cold_backlog_count : undefined,
          has_hydrated_full: true,
        },
        resolvedProjectId
      );

      return {
        status: 'replaced',
        items: responseItems,
        deletedIds: [],
        tombstoneIds: [],
        evictedIds: [],
        latestAt,
        coldCount: typeof data.cold_count === 'number' ? data.cold_count : undefined,
        coldBacklogCount:
          typeof data.cold_backlog_count === 'number' ? data.cold_backlog_count : undefined,
      };
    } catch (err: any) {
      return {
        status: 'error',
        items: null,
        deletedIds: [],
        tombstoneIds: [],
        evictedIds: [],
        latestAt: options.updatedSince ?? null,
        error: err?.message || 'Network error during delta sync',
      };
    } finally {
      inFlightDeltaSyncs.delete(flightKey);
    }
  })();

  inFlightDeltaSyncs.set(flightKey, promise);
  return promise;
}

/**
 * Optimistically writes a created or edited work item to IndexedDB without
 * advancing the server sync cursor so the next delta poll remains authoritative.
 */
export async function optimisticUpsertWorkItem(
  tenantSlug: string | undefined,
  item: WorkItem
): Promise<void> {
  if (!tenantSlug || !item?.id) return;
  await putWorkItems(tenantSlug, [item]);
}

/**
 * Optimistically removes a deleted work item from IndexedDB without advancing
 * the server sync cursor.
 */
export async function optimisticDeleteWorkItem(
  tenantSlug: string | undefined,
  itemId: string
): Promise<void> {
  if (!tenantSlug || !itemId) return;
  await deleteWorkItems(tenantSlug, [itemId]);
}

/**
 * Restores a previous item snapshot in IndexedDB after a failed optimistic mutation.
 */
export async function optimisticRollbackWorkItems(
  tenantSlug: string | undefined,
  snapshot: WorkItem[]
): Promise<void> {
  if (!tenantSlug || !Array.isArray(snapshot) || snapshot.length === 0) return;
  await putWorkItems(tenantSlug, snapshot);
}
