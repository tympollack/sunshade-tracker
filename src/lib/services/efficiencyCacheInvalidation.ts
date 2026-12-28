import { after } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { resolveProjectCompletionStatuses } from '@/lib/services/valueLedgerService';
import type { ProjectSettings } from '@/types/tracker';

const ARTIFACT_PROOF_KEYS = [
  'commit_sha',
  'commit_hash',
  'commit_hashes',
  'pr_url',
  'pr_urls',
  'pr_number',
  'zkp_attestation_id',
  'zkp_hash',
  'ai_usage_logs',
] as const;

function toUtcDateKey(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const parsed = new Date(trimmed);
  if (isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

function stableMetaValue(val: unknown): string {
  if (val === undefined) return '';
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function isStatusCompletedForProject(
  status: unknown,
  settings?: ProjectSettings | Record<string, any> | null
): boolean {
  const norm = String(status || '').toLowerCase().trim();
  if (!norm) return false;
  return resolveProjectCompletionStatuses(settings).has(norm);
}

/**
 * Determines whether a work item mutation can affect Efficiency Statement KPIs,
 * rollups, or cached snapshots. Deliberately returns `false` for pure board
 * reordering (`order_index`), title/description edits, or non-terminal tweaks
 * so drag-and-drop incurs zero cache invalidation overhead.
 */
export function shouldInvalidateEfficiencyCache(params: {
  priorItem?: any | null;
  nextItem?: any | null;
  priorSettings?: ProjectSettings | Record<string, any> | null;
  nextSettings?: ProjectSettings | Record<string, any> | null;
  isDelete?: boolean;
}): boolean {
  const { priorItem, nextItem, priorSettings, nextSettings, isDelete } = params;

  const priorCompleted = priorItem
    ? isStatusCompletedForProject(priorItem.status, priorSettings)
    : false;
  const nextCompleted = nextItem
    ? isStatusCompletedForProject(nextItem.status, nextSettings)
    : false;

  if (isDelete) {
    return priorCompleted || nextCompleted || !priorItem;
  }

  if (!priorItem && nextItem) {
    return nextCompleted;
  }

  if (!priorItem && !nextItem) return false;

  if (priorCompleted !== nextCompleted) return true;
  if (!priorCompleted && !nextCompleted) return false;

  if (priorItem?.project_id !== nextItem?.project_id) return true;

  const prevMeta = priorItem?.metadata || {};
  const nextMeta = nextItem?.metadata || {};

  if (stableMetaValue(prevMeta.story_points) !== stableMetaValue(nextMeta.story_points)) {
    return true;
  }

  if (
    stableMetaValue(prevMeta.completed_at) !== stableMetaValue(nextMeta.completed_at) ||
    stableMetaValue(prevMeta.stage_entered_at) !== stableMetaValue(nextMeta.stage_entered_at)
  ) {
    return true;
  }

  for (const key of ARTIFACT_PROOF_KEYS) {
    if (stableMetaValue(prevMeta[key]) !== stableMetaValue(nextMeta[key])) {
      return true;
    }
  }

  if ((priorItem?.deleted_at ?? null) !== (nextItem?.deleted_at ?? null)) {
    return true;
  }

  return false;
}

/**
 * Collects unique UTC `YYYY-MM-DD` bucket dates affected by an item mutation
 * across both prior and updated states (synchronously from item fields).
 */
export function collectAffectedEfficiencyDates(params: {
  priorItem?: any | null;
  nextItem?: any | null;
  auditDates?: string[];
  now?: Date;
}): string[] {
  const dates = new Set<string>();
  const add = (val: unknown) => {
    const d = toUtcDateKey(val);
    if (d) dates.add(d);
  };

  for (const item of [params.priorItem, params.nextItem]) {
    if (!item) continue;
    add(item.metadata?.completed_at);
    add(item.completed_at);
    add(item.metadata?.stage_entered_at);
    add(item.created_at);
    add(item.deleted_at);
  }

  for (const ad of params.auditDates || []) {
    add(ad);
  }

  const nowDate = toUtcDateKey((params.now || new Date()).toISOString());
  if (nowDate) {
    const hasExplicitCompleted =
      Boolean(params.priorItem?.metadata?.completed_at) ||
      Boolean(params.nextItem?.metadata?.completed_at);
    if (!hasExplicitCompleted || dates.size === 0) {
      dates.add(nowDate);
    }
  }

  return Array.from(dates).sort();
}

export function needsAuditCompletionDateLookup(
  priorItem?: any | null,
  nextItem?: any | null
): boolean {
  const hasPriorExplicit = Boolean(
    toUtcDateKey(priorItem?.metadata?.completed_at ?? priorItem?.completed_at)
  );
  const hasNextExplicit = Boolean(
    toUtcDateKey(nextItem?.metadata?.completed_at ?? nextItem?.completed_at)
  );
  if (priorItem && nextItem) {
    return !hasPriorExplicit || !hasNextExplicit;
  }
  if (priorItem) return !hasPriorExplicit;
  if (nextItem) return !hasNextExplicit;
  return false;
}

export interface AffectedItemRef {
  itemId: string;
  settings?: ProjectSettings | Record<string, any> | null;
}

/**
 * Looks up qualifying terminal status-transition dates from `tracker.audit_logs`
 * for items whose historical completion timestamp may come from the audit trail
 * rather than `metadata.completed_at`.
 */
export async function resolveAuditCompletionDates(params: {
  supabaseClient?: any;
  tenantId: string;
  items: AffectedItemRef[];
}): Promise<string[]> {
  const client = params.supabaseClient || supabaseAdmin;
  const uniqueIds = Array.from(
    new Set((params.items || []).map((i) => i.itemId).filter(Boolean))
  );
  if (!params.tenantId || uniqueIds.length === 0 || typeof client?.from !== 'function') {
    return [];
  }

  const allowedByItem = new Map<string, Set<string>>();
  for (const entry of params.items) {
    if (!entry.itemId) continue;
    allowedByItem.set(entry.itemId, resolveProjectCompletionStatuses(entry.settings));
  }

  const dates = new Set<string>();
  const CHUNK_SIZE = 200;

  try {
    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
      let q: any = client
        .from('audit_logs')
        .select('item_id, changed_fields, created_at')
        .eq('tenant_id', params.tenantId);
      if (typeof q?.in !== 'function') break;
      q = q.in('item_id', chunk);
      if (typeof q?.order === 'function') {
        q = q.order('created_at', { ascending: false });
      }
      const { data: logs, error } = await q;
      if (error || !Array.isArray(logs)) continue;

      for (const log of logs) {
        const rawAfter =
          log?.changed_fields?.status?.after ??
          (typeof log?.changed_fields?.status === 'string'
            ? log.changed_fields.status
            : undefined);
        if (!rawAfter || !log?.item_id || !log?.created_at) continue;
        const allowed = allowedByItem.get(log.item_id);
        if (!allowed) continue;
        if (allowed.has(String(rawAfter).toLowerCase().trim())) {
          const d = toUtcDateKey(log.created_at);
          if (d) dates.add(d);
        }
      }
    }
  } catch {
    // Non-fatal: metadata/created dates are still invalidated
  }

  return Array.from(dates).sort();
}

/**
 * Invokes `tracker.invalidate_efficiency_cache` to mark dirty rollup dates,
 * clear coverage rows, and drop only overlapping period snapshots. Fails soft
 * if the RPC is not yet deployed in an environment.
 */
export async function invalidateEfficiencyDates(params: {
  supabaseClient?: any;
  tenantId: string;
  dates: string[];
}): Promise<{ ok: boolean; dirtyDates: number; snapshotsDeleted: number; error?: string }> {
  const client = params.supabaseClient || supabaseAdmin;
  const uniqueDates = Array.from(
    new Set((params.dates || []).map((d) => toUtcDateKey(d)).filter((d): d is string => Boolean(d)))
  ).sort();

  if (!params.tenantId || uniqueDates.length === 0) {
    return { ok: true, dirtyDates: 0, snapshotsDeleted: 0 };
  }

  if (typeof client?.rpc !== 'function') {
    return { ok: true, dirtyDates: 0, snapshotsDeleted: 0 };
  }

  try {
    const { data, error } = await client.rpc('invalidate_efficiency_cache', {
      p_tenant_id: params.tenantId,
      p_dates: uniqueDates,
    });
    if (error) {
      return { ok: false, dirtyDates: 0, snapshotsDeleted: 0, error: error.message };
    }
    return {
      ok: true,
      dirtyDates: Number(data?.dirty_dates ?? uniqueDates.length),
      snapshotsDeleted: Number(data?.snapshots_deleted ?? 0),
    };
  } catch (err: any) {
    return {
      ok: false,
      dirtyDates: 0,
      snapshotsDeleted: 0,
      error: err?.message || 'Failed to invalidate efficiency cache',
    };
  }
}

/**
 * Non-blocking invalidation registered with Next.js `after()` so serverless
 * invocations stay alive until the invalidation write (including optional
 * audit-trail completion-date lookup) finishes without adding response latency.
 * Falls back to `queueMicrotask` outside request contexts (e.g. unit tests).
 */
export function scheduleEfficiencyCacheInvalidation(params: {
  supabaseClient?: any;
  tenantId: string;
  dates: string[];
  auditLookupItems?: AffectedItemRef[];
}): void {
  if (!params.tenantId || (!params.dates?.length && !params.auditLookupItems?.length)) return;

  const run = async () => {
    try {
      const mergedDates = new Set<string>(params.dates || []);
      if (params.auditLookupItems && params.auditLookupItems.length > 0) {
        const auditDates = await resolveAuditCompletionDates({
          supabaseClient: params.supabaseClient,
          tenantId: params.tenantId,
          items: params.auditLookupItems,
        });
        for (const d of auditDates) mergedDates.add(d);
      }
      await invalidateEfficiencyDates({
        supabaseClient: params.supabaseClient,
        tenantId: params.tenantId,
        dates: Array.from(mergedDates),
      });
    } catch {
      // Never propagate background cache invalidation errors
    }
  };

  try {
    if (typeof after === 'function') {
      after(run);
    } else if (typeof queueMicrotask === 'function') {
      queueMicrotask(() => {
        void run();
      });
    } else {
      void run();
    }
  } catch {
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(() => {
        void run();
      });
    } else {
      void run();
    }
  }
}

/**
 * Coalesces sorted `YYYY-MM-DD` date strings into contiguous `[start, end]`
 * ranges (merging dates separated by <= 1 day) to minimize RPC invocations.
 */
export function coalesceDateRanges(dates: string[]): Array<{ start: string; end: string }> {
  const unique = Array.from(
    new Set(dates.map((d) => toUtcDateKey(d)).filter((d): d is string => Boolean(d)))
  ).sort();
  if (unique.length === 0) return [];

  const ranges: Array<{ start: string; end: string }> = [];
  let currentStart = unique[0];
  let currentEnd = unique[0];

  for (let i = 1; i < unique.length; i++) {
    const next = unique[i];
    const endMs = new Date(`${currentEnd}T00:00:00.000Z`).getTime();
    const nextMs = new Date(`${next}T00:00:00.000Z`).getTime();
    const dayDiff = Math.round((nextMs - endMs) / (24 * 60 * 60 * 1000));

    if (dayDiff <= 1) {
      currentEnd = next;
    } else {
      ranges.push({ start: currentStart, end: currentEnd });
      currentStart = next;
      currentEnd = next;
    }
  }
  ranges.push({ start: currentStart, end: currentEnd });
  return ranges;
}

export interface RefreshRollupsSummary {
  tenantsProcessed: number;
  rangesRefreshed: number;
  rowsWritten: number;
  errors: Array<{ tenantId: string; range?: string; error: string }>;
}

/**
 * Idempotently refreshes recent (`lookbackDays`, default 7) and any marked
 * dirty dates in `tracker.efficiency_daily_rollups`.
 */
export async function refreshRecentAndDirtyRollups(params?: {
  supabaseClient?: any;
  tenantIds?: string[];
  lookbackDays?: number;
  now?: Date;
}): Promise<RefreshRollupsSummary> {
  const client = params?.supabaseClient || supabaseAdmin;
  const lookbackDays = Math.min(90, Math.max(1, Math.floor(params?.lookbackDays ?? 7)));
  const now = params?.now || new Date();

  const summary: RefreshRollupsSummary = {
    tenantsProcessed: 0,
    rangesRefreshed: 0,
    rowsWritten: 0,
    errors: [],
  };

  let tenantIds = params?.tenantIds?.filter(Boolean) || [];
  if (tenantIds.length === 0) {
    let tQuery: any = client.from('tenants').select('id');
    if (typeof tQuery.is === 'function') tQuery = tQuery.is('deleted_at', null);
    const { data: tenants, error: tErr } = await tQuery;
    if (tErr) {
      summary.errors.push({ tenantId: '*', error: tErr.message });
      return summary;
    }
    tenantIds = (tenants || []).map((t: any) => String(t.id)).filter(Boolean);
  }

  const endDate = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  );
  const startDate = new Date(endDate.getTime() - (lookbackDays - 1) * 24 * 60 * 60 * 1000);
  const recentStartStr = startDate.toISOString().slice(0, 10);
  const recentEndStr = endDate.toISOString().slice(0, 10);

  for (const tenantId of tenantIds) {
    summary.tenantsProcessed += 1;
    const datesToRefresh: string[] = [recentStartStr, recentEndStr];

    try {
      const dirtyQuery: any = client
        .from('efficiency_dirty_dates')
        .select('bucket_date')
        .eq('tenant_id', tenantId);
      const { data: dirtyRows, error: dirtyErr } = await dirtyQuery;
      if (!dirtyErr && Array.isArray(dirtyRows)) {
        for (const row of dirtyRows) {
          const d = toUtcDateKey(row?.bucket_date);
          if (d) datesToRefresh.push(d);
        }
      }
    } catch {
      // Continue refreshing recent window even if dirty-dates query fails
    }

    const olderDirtyDates = datesToRefresh.filter((d) => d < recentStartStr || d > recentEndStr);
    const ranges = [
      { start: recentStartStr, end: recentEndStr },
      ...coalesceDateRanges(olderDirtyDates),
    ];

    for (const range of ranges) {
      try {
        const { data: rowCount, error: rpcErr } = await client.rpc(
          'refresh_efficiency_daily_rollups',
          {
            p_tenant_id: tenantId,
            p_start: range.start,
            p_end: range.end,
          }
        );
        if (rpcErr) {
          summary.errors.push({
            tenantId,
            range: `${range.start}..${range.end}`,
            error: rpcErr.message,
          });
          continue;
        }
        summary.rangesRefreshed += 1;
        summary.rowsWritten += Number(rowCount || 0);
      } catch (err: any) {
        summary.errors.push({
          tenantId,
          range: `${range.start}..${range.end}`,
          error: err?.message || 'Rollup refresh RPC failed',
        });
      }
    }
  }

  return summary;
}
