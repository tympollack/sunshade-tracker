import { supabaseAdmin } from '@/lib/db';
import { fetchAllRows } from '@/lib/services/postgrest-pagination';
import type { ProjectSettings } from '@/types/tracker';
import {
  DEFAULT_RELEASE_NOTES_CATEGORIES,
  type HarvestedWorkItem,
  type ReleaseNotesConfig,
  type ReleaseScopeHarvest,
} from '@/types/release-notes';

/**
 * Resolves effective release notes configuration strictly from project settings.
 * Zero hardcoded status enums: falls back only to statuses flagged `is_completed: true`.
 */
export function resolveReleaseNotesConfig(
  settings: ProjectSettings | null | undefined,
  override?: Partial<ReleaseNotesConfig>
): ReleaseNotesConfig {
  const raw: Partial<ReleaseNotesConfig> = {
    ...(settings?.release_notes_config || {}),
    ...(override || {}),
  };

  const schemaCompletedStatuses = Array.isArray(settings?.statuses)
    ? settings.statuses.filter((s) => s?.is_completed === true && s?.id).map((s) => s.id)
    : [];

  const trackedStatuses =
    Array.isArray(raw.tracked_statuses) && raw.tracked_statuses.length > 0
      ? raw.tracked_statuses.filter((s) => typeof s === 'string' && s.trim().length > 0)
      : schemaCompletedStatuses;

  const categories =
    Array.isArray(raw.categories) && raw.categories.length > 0
      ? raw.categories.filter((c) => typeof c === 'string' && c.trim().length > 0)
      : [...DEFAULT_RELEASE_NOTES_CATEGORIES];

  return {
    enabled: Boolean(raw.enabled),
    cadence:
      raw.cadence === 'daily' || raw.cadence === 'sprint_close' ? raw.cadence : 'weekly',
    weekday: raw.weekday || 'Friday',
    utc_time: raw.utc_time || '17:00',
    tracked_statuses: trackedStatuses,
    categories,
    tone:
      raw.tone === 'technical_spec' || raw.tone === 'executive_value'
        ? raw.tone
        : 'peplink_plain',
    destinations: Array.isArray(raw.destinations) ? raw.destinations : [],
    ...(typeof raw.last_dispatched_period === 'string' && raw.last_dispatched_period.trim()
      ? { last_dispatched_period: raw.last_dispatched_period.trim() }
      : {}),
    ...(typeof raw.last_dispatched_at === 'string' && raw.last_dispatched_at.trim()
      ? { last_dispatched_at: raw.last_dispatched_at.trim() }
      : {}),
    ...(typeof raw.last_dispatched_window_end === 'string' && raw.last_dispatched_window_end.trim()
      ? { last_dispatched_window_end: raw.last_dispatched_window_end.trim() }
      : {}),
  };
}

function toHarvestedItem(
  row: Record<string, any>,
  fallbackTs: string,
  auditCompletionMap?: Map<string, string>
): HarvestedWorkItem {
  const meta = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  const auditTs = row.id ? auditCompletionMap?.get(String(row.id)) : undefined;
  const completedAt = meta.completed_at || meta.merged_at || auditTs || row.updated_at || fallbackTs;
  return {
    id: String(row.id),
    external_ref_id: row.external_ref_id || null,
    parent_id: row.parent_id || null,
    item_type: String(row.item_type || ''),
    status: String(row.status || ''),
    title: String(row.title || 'Untitled'),
    description: row.description || null,
    completed_at: String(completedAt),
    pr_url: meta.pr_url || null,
    docs_url: meta.docs_url || null,
    category: meta.changelog_category || meta.release_category || null,
    metadata: meta,
    children: [],
  };
}

function isSuppressedItem(row: Record<string, any>): boolean {
  const meta = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  return meta.suppress_changelog === true || meta.internal_only === true;
}

/**
 * Pure aggregator that filters items by dynamic tracked statuses and temporal window,
 * removes suppressed internal items, and rolls completed children under parent blocks.
 */
export function buildReleaseScopeFromItems(params: {
  items: Array<Record<string, any>>;
  parentLookup?: Map<string, Record<string, any>>;
  auditCompletionMap?: Map<string, string>;
  project: { id: string; name: string; slug: string; github_repo?: string | null };
  config: ReleaseNotesConfig;
  windowStart: string;
  windowEnd: string;
}): ReleaseScopeHarvest {
  const {
    items,
    parentLookup = new Map(),
    auditCompletionMap,
    project,
    config,
    windowStart,
    windowEnd,
  } = params;
  const startMs = new Date(windowStart).getTime();
  const endMs = new Date(windowEnd).getTime();
  const trackedSet = new Set(config.tracked_statuses.map((s) => s.trim().toLowerCase()));

  if (trackedSet.size === 0) {
    return {
      window: { start: windowStart, end: windowEnd },
      project,
      config,
      items: [],
      totalItems: 0,
    };
  }

  const qualifying = items.filter((row) => {
    if (!row || row.deleted_at) return false;
    if (isSuppressedItem(row)) return false;
    const statusNorm = String(row.status || '').trim().toLowerCase();
    if (!trackedSet.has(statusNorm)) return false;

    const meta = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
    const auditTs = row.id ? auditCompletionMap?.get(String(row.id)) : undefined;
    const effectiveTs = meta.completed_at || meta.merged_at || auditTs || row.updated_at;
    if (!effectiveTs) return false;
    const tsMs = new Date(effectiveTs).getTime();
    if (Number.isNaN(tsMs)) return false;
    return tsMs >= startMs && tsMs <= endMs;
  });

  const harvestedById = new Map<string, HarvestedWorkItem>();
  for (const row of qualifying) {
    harvestedById.set(String(row.id), toHarvestedItem(row, windowEnd, auditCompletionMap));
  }

  const rootItems: HarvestedWorkItem[] = [];
  const syntheticParents = new Map<string, HarvestedWorkItem>();

  for (const item of harvestedById.values()) {
    if (!item.parent_id) {
      rootItems.push(item);
      continue;
    }

    const existingParent = harvestedById.get(item.parent_id);
    if (existingParent) {
      existingParent.children.push(item);
      continue;
    }

    const lookupParent = parentLookup.get(item.parent_id);
    if (lookupParent && !isSuppressedItem(lookupParent)) {
      let group = syntheticParents.get(item.parent_id);
      if (!group) {
        group = toHarvestedItem(lookupParent, windowEnd);
        syntheticParents.set(item.parent_id, group);
        rootItems.push(group);
      }
      group.children.push(item);
    } else {
      rootItems.push(item);
    }
  }

  return {
    window: { start: windowStart, end: windowEnd },
    project,
    config,
    items: rootItems,
    totalItems: qualifying.length,
  };
}

/**
 * Queries completed work items within [windowStart, windowEnd] strictly driven by
 * `project.settings.release_notes_config` (no hardcoded status enums or item types).
 */
export async function getCompletedReleaseScope(
  tenantId: string,
  projectId: string,
  windowStart: string | Date,
  windowEnd: string | Date,
  configOverride?: Partial<ReleaseNotesConfig>
): Promise<ReleaseScopeHarvest> {
  const startIso = new Date(windowStart).toISOString();
  const endIso = new Date(windowEnd).toISOString();

  let projQuery: any = supabaseAdmin
    .from('projects')
    .select('id, tenant_id, name, slug, settings')
    .eq('id', projectId)
    .eq('tenant_id', tenantId);
  if (typeof projQuery.is === 'function') {
    projQuery = projQuery.is('deleted_at', null);
  }
  const { data: project, error: projErr } = await projQuery.maybeSingle();
  if (projErr) {
    throw new Error(`Failed to load project for release notes: ${projErr.message}`);
  }
  if (!project) {
    throw new Error(`Project "${projectId}" not found in tenant scope.`);
  }

  const settings = (project.settings || {}) as ProjectSettings;
  const config = resolveReleaseNotesConfig(settings, configOverride);
  const projectSummary = {
    id: project.id,
    name: project.name,
    slug: project.slug,
    github_repo: settings.github_repo || null,
  };

  if (config.tracked_statuses.length === 0) {
    return {
      window: { start: startIso, end: endIso },
      project: projectSummary,
      config,
      items: [],
      totalItems: 0,
    };
  }

  let itemsQuery: any = supabaseAdmin
    .from('work_items')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('project_id', projectId);

  if (typeof itemsQuery.is === 'function') {
    itemsQuery = itemsQuery.is('deleted_at', null);
  }
  if (typeof itemsQuery.in === 'function') {
    itemsQuery = itemsQuery.in('status', config.tracked_statuses);
  }
  if (typeof itemsQuery.gte === 'function') {
    itemsQuery = itemsQuery.gte('updated_at', startIso);
  }
  if (typeof itemsQuery.order === 'function') {
    itemsQuery = itemsQuery.order('id', { ascending: true });
  }

  const { data: rows, error: itemsErr } = await fetchAllRows<Record<string, any>>(itemsQuery);
  if (itemsErr) {
    throw new Error(`Failed to query release scope items: ${itemsErr.message}`);
  }

  const rawItems: Array<Record<string, any>> = Array.isArray(rows) ? rows : [];
  const trackedSet = new Set(config.tracked_statuses.map((s) => s.trim().toLowerCase()));

  // Resolve latest qualifying status-transition timestamps from audit_logs for items
  // missing explicit completed_at / merged_at metadata so routine edits do not republish old items.
  const auditCompletionMap = new Map<string, string>();
  const idsNeedingAudit = rawItems
    .filter((r) => {
      if (!r?.id || r.deleted_at) return false;
      const meta = r.metadata && typeof r.metadata === 'object' ? r.metadata : {};
      return !meta.completed_at && !meta.merged_at;
    })
    .map((r) => String(r.id));

  const CHUNK_SIZE = 200;
  if (idsNeedingAudit.length > 0 && supabaseAdmin && typeof supabaseAdmin.from === 'function') {
    for (let i = 0; i < idsNeedingAudit.length; i += CHUNK_SIZE) {
      const chunk = idsNeedingAudit.slice(i, i + CHUNK_SIZE);
      try {
        let logQuery: any = supabaseAdmin
          .from('audit_logs')
          .select('item_id, changed_fields, created_at')
          .eq('tenant_id', tenantId);
        if (typeof logQuery?.in !== 'function') break;
        logQuery = logQuery.in('item_id', chunk);
        if (typeof logQuery?.order === 'function') {
          logQuery = logQuery.order('created_at', { ascending: false });
        }
        const { data: logs, error: logErr } = await fetchAllRows<any>(logQuery);
        if (logErr || !Array.isArray(logs)) continue;

        for (const log of logs) {
          const itemId = log?.item_id ? String(log.item_id) : '';
          if (!itemId || auditCompletionMap.has(itemId)) continue;
          const rawAfter =
            log?.changed_fields?.status?.after ??
            (typeof log?.changed_fields?.status === 'string'
              ? log.changed_fields.status
              : undefined);
          if (!rawAfter || !log?.created_at) continue;
          if (trackedSet.has(String(rawAfter).trim().toLowerCase())) {
            auditCompletionMap.set(itemId, String(log.created_at));
          }
        }
      } catch {
        // Non-fatal: fall back to updated_at when audit_logs table is unavailable
      }
    }
  }

  const presentIds = new Set(rawItems.map((r) => String(r.id)));
  const missingParentIds = Array.from(
    new Set(
      rawItems
        .map((r) => r.parent_id)
        .filter((pid): pid is string => Boolean(pid) && !presentIds.has(String(pid)))
    )
  );

  const parentLookup = new Map<string, Record<string, any>>();
  for (let i = 0; i < missingParentIds.length; i += CHUNK_SIZE) {
    const chunk = missingParentIds.slice(i, i + CHUNK_SIZE);
    let parentQuery: any = supabaseAdmin
      .from('work_items')
      .select('id, external_ref_id, parent_id, item_type, status, title, description, updated_at, metadata')
      .eq('tenant_id', tenantId)
      .eq('project_id', projectId);
    if (typeof parentQuery.in === 'function') {
      parentQuery = parentQuery.in('id', chunk);
    }
    if (typeof parentQuery.is === 'function') {
      parentQuery = parentQuery.is('deleted_at', null);
    }
    const { data: parents, error: parentErr } = await parentQuery;
    if (parentErr) {
      throw new Error(`Failed to load parent context for release notes: ${parentErr.message}`);
    }
    for (const p of parents || []) {
      parentLookup.set(String(p.id), p);
    }
  }

  return buildReleaseScopeFromItems({
    items: rawItems,
    parentLookup,
    auditCompletionMap,
    project: projectSummary,
    config,
    windowStart: startIso,
    windowEnd: endIso,
  });
}
