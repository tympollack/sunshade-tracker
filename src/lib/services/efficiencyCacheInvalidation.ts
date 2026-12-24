import { supabaseAdmin } from '@/lib/db';
import { isItemCompletedInSettings } from '@/lib/sprint-utils';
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
    ? isItemCompletedInSettings(priorItem.status, priorSettings as ProjectSettings)
    : false;
  const nextCompleted = nextItem
    ? isItemCompletedInSettings(nextItem.status, nextSettings as ProjectSettings)
    : false;

  if (isDelete) {
    // Only deleting/restoring a completed item changes realized yield totals
    return priorCompleted || nextCompleted || !priorItem;
  }

  // Created directly in a completed status
  if (!priorItem && nextItem) {
    return nextCompleted;
  }

  if (!priorItem && !nextItem) return false;

  // Completion / reopen transition
  if (priorCompleted !== nextCompleted) return true;

  // Neither side is completed — no impact on efficiency rollups
  if (!priorCompleted && !nextCompleted) return false;

  // Project move between projects (may differ in ledger_mode or terminal statuses)
  if (priorItem?.project_id !== nextItem?.project_id) return true;

  const prevMeta = priorItem?.metadata || {};
  const nextMeta = nextItem?.metadata || {};

  // story_points change
  if (stableMetaValue(prevMeta.story_points) !== stableMetaValue(nextMeta.story_points)) {
    return true;
  }

  // Explicit completion / stage timestamp change
  if (
    stableMetaValue(prevMeta.completed_at) !== stableMetaValue(nextMeta.completed_at) ||
    stableMetaValue(prevMeta.stage_entered_at) !== stableMetaValue(nextMeta.stage_entered_at)
  ) {
    return true;
  }

  // Artifact proof metadata change (affects verified vs unverified bucket)
  for (const key of ARTIFACT_PROOF_KEYS) {
    if (stableMetaValue(prevMeta[key]) !== stableMetaValue(nextMeta[key])) {
      return true;
    }
  }

  // Soft-delete / restore transition
  if ((priorItem?.deleted_at ?? null) !== (nextItem?.deleted_at ?? null)) {
    return true;
  }

  return false;
}

/**
 * Collects unique UTC `YYYY-MM-DD` bucket dates affected by an item mutation
 * across both prior and updated states.
 */
export function collectAffectedEfficiencyDates(params: {
  priorItem?: any | null;
  nextItem?: any | null;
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

  // Include current UTC day when transitioning today without an explicit past completed_at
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

/**
 * Invokes `tracker.invalidate_efficiency_cache` to mark dirty rollup dates
 * and drop only overlapping period snapshots. Fails soft if the RPC is not
 * yet deployed in an environment.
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
 * Non-blocking fire-and-forget invalidation scheduled on a microtask so write
 * endpoints (including drag-and-drop and bulk updates) return immediately.
 */
export function scheduleEfficiencyCacheInvalidation(params: {
  supabaseClient?: any;
  tenantId: string;
  dates: string[];
}): void {
  if (!params.tenantId || !params.dates?.length) return;
  const run = () => {
    invalidateEfficiencyDates(params).catch(() => {
      // Never propagate background cache invalidation errors
    });
  };
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(run);
  } else {
    Promise.resolve().then(run);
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

    // Fetch any older dirty dates for this tenant
    try {
      let dirtyQuery: any = client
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

    // Build contiguous recent window + coalesced older dirty date ranges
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
