import { NextRequest, NextResponse, after } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { authenticate } from '@/lib/auth-guard';
import { calculateOrderIndex, validateHierarchyNesting } from '@/lib/fractional-index';
import { WorkItem, WorkItemWithChildren } from '@/types/tracker';
import { mergeProjectStatuses } from '@/lib/portfolio-merge';
import {
  handleBulkGetItems,
  handleBulkCreateItems,
  handleBulkUpdateItems,
  handleBulkDeleteItems,
  isMissingSprintIdColumnError,
  isUuid,
} from '@/lib/bulk-items';
import { recordAuditLog, recordBulkAuditLogs, computeChangedFields } from '@/lib/audit-log';
import { dispatchItemNotifications, resolveRecipient } from '@/lib/notifications';
import { deriveProjectPrefix, generateNextSequentialRef } from '@/lib/ref-generator';
import {
  isItemImmutableDueToCompletedSprint,
  getCompletedStatusSet,
  isItemCompleted,
  isItemCompletedInSettings,
  getEffectiveSprintStatus,
} from '@/lib/sprint-utils';
import { getDescendantIds } from '@/lib/tree';
import { evaluateTransitionGuardsWithPrerequisites } from '@/lib/automation/crossProjectGuard';
import {
  buildServiceRefusal,
  evaluateArtifactRequirementOnCompletion,
  evaluateReassignmentGuards,
  resolveGuardOverrideParams,
  validateProtectedPolicyMetadataEdits,
  validateProtectedPolicyMetadataOnCreate,
} from '@/lib/service-refusal';
import {
  executeNonBlockingCompletionSideEffects,
  hasVerifiedDbArtifactProvenance,
} from '@/lib/service-refusal-server';
import {
  collectAffectedEfficiencyDates,
  needsAuditCompletionDateLookup,
  scheduleEfficiencyCacheInvalidation,
  shouldInvalidateEfficiencyCache,
} from '@/lib/services/efficiencyCacheInvalidation';
import { fetchAllRows, fetchDeltaRows } from '@/lib/services/postgrest-pagination';

/**
 * Applies a deterministic `(order_index ASC, id ASC)` sort order for stable
 * offset pagination across ties. Safely tolerates unit test mocks whose `.order()`
 * returns a terminal promise instead of a chainable builder.
 */
function applyDeterministicItemOrder(queryBuilder: any): any {
  if (!queryBuilder || typeof queryBuilder.order !== 'function') {
    return queryBuilder;
  }
  const ordered = queryBuilder.order('order_index', { ascending: true });
  if (ordered && typeof ordered.order === 'function') {
    return ordered.order('id', { ascending: true });
  }
  return ordered;
}

function parseCsvFilterSet(raw: string | null): Set<string> | null {
  if (!raw) return null;
  const values = raw
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  return values.length > 0 ? new Set(values) : null;
}

/**
 * Picks the latest valid ISO timestamp while preserving the raw string
 * representation (avoiding JS Date.toISOString() microsecond truncation that
 * can cause Postgres `.gt('updated_at', cursor)` loops).
 */
function pickMaxRawTimestamp(
  candidates: Array<string | null | undefined>
): { raw: string | null; ms: number } {
  let maxRaw: string | null = null;
  let maxMs = 0;
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    const ms = new Date(raw).getTime();
    if (Number.isNaN(ms)) continue;
    if (ms > maxMs || (ms === maxMs && maxRaw === null)) {
      maxMs = ms;
      maxRaw = raw;
    }
  }
  return { raw: maxRaw, ms: maxMs };
}

/**
 * Classifies delta sync rows into surviving items, soft-delete tombstones, and
 * non-deleted filter/archive/project-move evictions.
 *
 * `deleted_ids` always contains the deduplicated union of `tombstone_ids` and
 * `evicted_ids` so existing clients keep evicting removed rows cleanly.
 */
function classifyDeltaRows(
  allRows: WorkItem[],
  options: {
    includeColdArchive: boolean;
    isCold: (item: WorkItem) => boolean;
    statusFilterSet: Set<string> | null;
    typeFilterSet: Set<string> | null;
    movedOutIds?: string[];
  }
): {
  items: WorkItem[];
  deleted_ids: string[];
  tombstone_ids: string[];
  evicted_ids: string[];
} {
  const items: WorkItem[] = [];
  const activeIds = new Set<string>();
  const tombstoneSet = new Set<string>();
  const evictedSet = new Set<string>();

  for (const row of allRows) {
    if (!row?.id) continue;
    if (row.deleted_at) {
      tombstoneSet.add(row.id);
      continue;
    }
    if (options.statusFilterSet && !options.statusFilterSet.has(row.status)) {
      evictedSet.add(row.id);
      continue;
    }
    if (options.typeFilterSet && !options.typeFilterSet.has(row.item_type)) {
      evictedSet.add(row.id);
      continue;
    }
    if (!options.includeColdArchive && options.isCold(row)) {
      evictedSet.add(row.id);
      continue;
    }
    items.push(row);
    activeIds.add(row.id);
  }

  for (const movedId of options.movedOutIds || []) {
    if (movedId && !activeIds.has(movedId) && !tombstoneSet.has(movedId)) {
      evictedSet.add(movedId);
    }
  }

  const tombstone_ids = Array.from(tombstoneSet);
  const evicted_ids = Array.from(evictedSet);
  const deletedSet = new Set<string>([...tombstone_ids, ...evicted_ids]);
  const deleted_ids = Array.from(deletedSet);

  return { items, deleted_ids, tombstone_ids, evicted_ids };
}

/**
 * Resolves a sprint target string (either UUID or name) to a Set of matching
 * identifiers across relational tracker.sprints and project settings.
 * In portfolio mode (`!projectId`), expands resolved sprint names across all
 * sibling projects so shared sprint names (e.g. "Sprint 2026-Q3") load all projects' items.
 */
async function resolveSprintIdentifiers(
  tenantId: string,
  targetSprint: string,
  projectId?: string,
  projectSettingsOrList?: any
): Promise<Set<string>> {
  const ids = new Set<string>([targetSprint]);
  const resolvedNames = new Set<string>();
  const settingsList: any[] = Array.isArray(projectSettingsOrList)
    ? projectSettingsOrList
    : projectSettingsOrList
    ? [projectSettingsOrList]
    : [];

  const isTargetUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetSprint);
  if (!isTargetUuid) {
    resolvedNames.add(targetSprint);
  }

  try {
    const sprintTable = supabaseAdmin.from('sprints');
    if (sprintTable && typeof sprintTable.select === 'function') {
      let query: any = sprintTable.select('id, name').eq('tenant_id', tenantId);
      if (projectId && typeof query.eq === 'function') {
        query = query.eq('project_id', projectId);
      }
      if (isTargetUuid && typeof query.or === 'function') {
        const escaped = targetSprint.replace(/"/g, '\\"');
        query = query.or(`id.eq.${targetSprint},name.eq."${escaped}"`);
      } else if (!isTargetUuid && typeof query.eq === 'function') {
        query = query.eq('name', targetSprint);
      }
      const res = await query;
      if (Array.isArray(res?.data)) {
        res.data.forEach((r: any) => {
          if (r.id) ids.add(String(r.id));
          if (r.name) {
            ids.add(String(r.name));
            resolvedNames.add(String(r.name));
          }
        });
      }

      // In portfolio mode, if the target was a single project's sprint UUID, resolve sibling projects' sprints sharing the same name
      if (!projectId && isTargetUuid && resolvedNames.size > 0) {
        for (const sName of Array.from(resolvedNames)) {
          let siblingQuery: any = sprintTable.select('id, name').eq('tenant_id', tenantId);
          if (typeof siblingQuery.eq === 'function') {
            siblingQuery = siblingQuery.eq('name', sName);
            const siblingRes = await siblingQuery;
            if (Array.isArray(siblingRes?.data)) {
              siblingRes.data.forEach((r: any) => {
                if (r.id) ids.add(String(r.id));
                if (r.name) ids.add(String(r.name));
              });
            }
          }
        }
      }
    }
  } catch {
    // Non-fatal, check project settings sprints
  }

  // Check project settings sprint definitions (first pass to discover matching names, second pass to expand across portfolio)
  for (const settings of settingsList) {
    const settingsSprints = settings?.sprint_settings?.sprints;
    if (!Array.isArray(settingsSprints)) continue;
    settingsSprints.forEach((s: any) => {
      if (s.id === targetSprint || s.name === targetSprint) {
        if (s.id) ids.add(String(s.id));
        if (s.name) {
          ids.add(String(s.name));
          resolvedNames.add(String(s.name));
        }
      }
    });
  }

  if (resolvedNames.size > 0) {
    for (const settings of settingsList) {
      const settingsSprints = settings?.sprint_settings?.sprints;
      if (!Array.isArray(settingsSprints)) continue;
      settingsSprints.forEach((s: any) => {
        if (
          (s.name && resolvedNames.has(String(s.name))) ||
          (s.id && ids.has(String(s.id)))
        ) {
          if (s.id) ids.add(String(s.id));
          if (s.name) ids.add(String(s.name));
        }
      });
    }
  }

  return ids;
}

function isItemInTargetSprint(it: WorkItem, targetSet: Set<string>): boolean {
  const sprintName = it.metadata?.sprint;
  const metaSprintId = it.metadata?.sprint_id;
  const topSprintId = it.sprint_id;
  return Boolean(
    (sprintName && targetSet.has(String(sprintName))) ||
    (metaSprintId && targetSet.has(String(metaSprintId))) ||
    (topSprintId && targetSet.has(String(topSprintId)))
  );
}

const isBacklogWorkItem = (it: WorkItem): boolean =>
  !it.sprint_id &&
  (!it.metadata?.sprint ||
    String(it.metadata.sprint).trim().toLowerCase() === 'unplanned' ||
    String(it.metadata.sprint).trim() === '');

interface SprintRetentionScope {
  projectRelationalById: Map<string, string>;
  projectRelationalByName: Map<string, string>;
  workspaceRelationalById: Map<string, string>;
  workspaceRelationalByName: Map<string, string>;
  settingsById: Map<string, string>;
  settingsByName: Map<string, string>;
  hasActiveSprint: boolean;
  earliestActiveStartMs: number | null;
}

function buildSprintRetentionScope(
  projectId: string | undefined,
  relationalRows: any[],
  settingsSprints: any[]
): SprintRetentionScope {
  const projectRelationalById = new Map<string, string>();
  const projectRelationalByName = new Map<string, string>();
  const workspaceRelationalById = new Map<string, string>();
  const workspaceRelationalByName = new Map<string, string>();
  const settingsById = new Map<string, string>();
  const settingsByName = new Map<string, string>();
  let hasActiveSprint = false;
  let earliestActiveStartMs: number | null = null;

  const trackActive = (s: any) => {
    hasActiveSprint = true;
    const rawDate = s.started_at || s.start_date || s.created_at;
    if (rawDate) {
      const sTime = new Date(rawDate).getTime();
      if (!isNaN(sTime) && (earliestActiveStartMs === null || sTime < earliestActiveStartMs)) {
        earliestActiveStartMs = sTime;
      }
    }
  };

  for (const s of relationalRows) {
    if (!s) continue;
    const effectiveStatus = getEffectiveSprintStatus(s);
    const idStr = s.id ? String(s.id) : '';
    const nameStr = s.name ? String(s.name) : '';
    const isWorkspace = !s.project_id;
    const matchesProject = Boolean(projectId && s.project_id === projectId);
    if (!isWorkspace && !matchesProject) continue;

    if (matchesProject) {
      if (idStr) projectRelationalById.set(idStr, effectiveStatus);
      if (nameStr) projectRelationalByName.set(nameStr, effectiveStatus);
    } else if (isWorkspace) {
      if (idStr) workspaceRelationalById.set(idStr, effectiveStatus);
      if (nameStr) workspaceRelationalByName.set(nameStr, effectiveStatus);
    }
    if (effectiveStatus === 'active') {
      trackActive(s);
    }
  }

  for (const s of settingsSprints) {
    if (!s) continue;
    const idStr = s.id ? String(s.id) : '';
    const nameStr = s.name ? String(s.name) : '';
    // Relational sprint rows are authoritative over potentially stale settings copies
    if (idStr && (projectRelationalById.has(idStr) || workspaceRelationalById.has(idStr))) {
      continue;
    }
    const effectiveStatus = getEffectiveSprintStatus(s);
    if (idStr) settingsById.set(idStr, effectiveStatus);
    if (nameStr) settingsByName.set(nameStr, effectiveStatus);
    if (
      effectiveStatus === 'active' &&
      !(nameStr && projectRelationalByName.get(nameStr) === 'completed')
    ) {
      trackActive(s);
    }
  }

  return {
    projectRelationalById,
    projectRelationalByName,
    workspaceRelationalById,
    workspaceRelationalByName,
    settingsById,
    settingsByName,
    hasActiveSprint,
    earliestActiveStartMs,
  };
}

function isSprintRetainedInScope(
  scope: SprintRetentionScope | undefined,
  sprintId?: string | null,
  sprintName?: string | null
): boolean {
  if (!scope) return false;
  // 1. Resolve by sprint ID first (project relational -> workspace relational -> settings fallback)
  if (sprintId) {
    const idStr = String(sprintId);
    if (scope.projectRelationalById.has(idStr)) {
      return scope.projectRelationalById.get(idStr) !== 'completed';
    }
    if (scope.workspaceRelationalById.has(idStr)) {
      return scope.workspaceRelationalById.get(idStr) !== 'completed';
    }
    if (scope.settingsById.has(idStr)) {
      return scope.settingsById.get(idStr) !== 'completed';
    }
  }
  // 2. Fallback to legacy metadata.sprint selector (may store either a sprint ID or a name).
  // Precedence: project relational -> project settings -> workspace relational (ID before name per scope).
  if (sprintName) {
    const sel = String(sprintName);
    if (scope.projectRelationalById.has(sel)) {
      return scope.projectRelationalById.get(sel) !== 'completed';
    }
    if (scope.projectRelationalByName.has(sel)) {
      return scope.projectRelationalByName.get(sel) !== 'completed';
    }
    if (scope.settingsById.has(sel)) {
      return scope.settingsById.get(sel) !== 'completed';
    }
    if (scope.settingsByName.has(sel)) {
      return scope.settingsByName.get(sel) !== 'completed';
    }
    if (scope.workspaceRelationalById.has(sel)) {
      return scope.workspaceRelationalById.get(sel) !== 'completed';
    }
    if (scope.workspaceRelationalByName.has(sel)) {
      return scope.workspaceRelationalByName.get(sel) !== 'completed';
    }
  }
  return false;
}

export async function GET(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth.errorResponse) return auth.errorResponse;
  const authCtx = auth.context;

  const { searchParams } = new URL(req.url);
  const itemIdParam = searchParams.get('id');
  const idsParam = searchParams.get('ids');
  const projectSlug = searchParams.get('project_slug');
  const projectIdParam = searchParams.get('project_id');
  const allProjectsParam = searchParams.get('all_projects') === 'true';
  const format = searchParams.get('format') || 'flat'; // 'flat' | 'tree' | 'board'
  const statusFilter = searchParams.get('status');
  const typeFilter = searchParams.get('item_type');
  const statusFilterSet = parseCsvFilterSet(statusFilter);
  const typeFilterSet = parseCsvFilterSet(typeFilter);
  const rawUpdatedSince = searchParams.get('updated_since');
  const updatedSince = rawUpdatedSince && rawUpdatedSince.trim() ? rawUpdatedSince.trim() : null;
  if (updatedSince && Number.isNaN(new Date(updatedSince).getTime())) {
    return NextResponse.json({ error: 'Invalid "updated_since" timestamp' }, { status: 400 });
  }
  const includeColdArchive =
    searchParams.get('include_cold_archive') === 'true' ||
    searchParams.get('include_archived') === 'true';
  const includeHeavy = searchParams.get('include_heavy') === 'true';
  const cardProjection = includeHeavy
    ? '*'
    : 'id, tenant_id, project_id, parent_id, sprint_id, external_ref_id, item_type, status, title, assignee, order_index, created_at, updated_at, deleted_at, metadata';

  const mapThinCard = (row: any): WorkItem => {
    if (includeHeavy) return row;
    const meta: Record<string, any> = { ...(row.metadata || {}) };
    delete meta.agent_prompt;

    const { description, ...rest } = row;
    return {
      ...rest,
      metadata: meta,
    } as WorkItem;
  };
  const sprintIdParam = searchParams.get('sprint_id');
  const sprintParam = searchParams.get('sprint');
  const targetSprint = sprintIdParam || sprintParam;
  const ifModifiedSince = req.headers.get('if-modified-since');

  // 1a. Bulk Items by IDs lookup
  if (idsParam) {
    const ids = idsParam.split(',').map((s) => s.trim()).filter(Boolean);
    const bulkRes = await handleBulkGetItems(authCtx.tenant.id, { ids });
    if (!bulkRes.success) {
      return NextResponse.json({ error: bulkRes.error }, { status: bulkRes.status || 400 });
    }
    return NextResponse.json({
      workspace: { id: authCtx.tenant.id, slug: authCtx.tenant.slug, name: authCtx.tenant.name },
      count: bulkRes.count,
      items: bulkRes.items,
    });
  }

  // 1b. Single Item by ID lookup
  if (itemIdParam) {
    let itemQuery: any = supabaseAdmin
      .from('work_items')
      .select('*')
      .eq('tenant_id', authCtx.tenant.id)
      .eq('id', itemIdParam);

    if (typeof itemQuery.is === 'function') {
      itemQuery = itemQuery.is('deleted_at', null);
    }

    const { data: item, error: itemErr } = await itemQuery.single();
    if (itemErr || !item) {
      return NextResponse.json({ error: 'Work item not found' }, { status: 404 });
    }
    return NextResponse.json({ item });
  }

  // 2. All projects / Workspace-wide portfolio querying
  let isPortfolio = allProjectsParam;
  if (!isPortfolio && (projectSlug === 'all' || projectSlug === 'portfolio')) {
    const checkSlug = projectSlug;
    let checkQuery: any = supabaseAdmin
      .from('projects')
      .select('id')
      .eq('tenant_id', authCtx.tenant.id)
      .eq('slug', checkSlug);

    if (typeof checkQuery.is === 'function') {
      checkQuery = checkQuery.is('deleted_at', null);
    }

    const { data: projectNamedSentinel } =
      typeof checkQuery.maybeSingle === 'function'
        ? await checkQuery.maybeSingle()
        : typeof checkQuery.single === 'function'
        ? await checkQuery.single().catch(() => ({ data: null }))
        : { data: null };

    if (!projectNamedSentinel) {
      isPortfolio = true;
    }
  }

  if (isPortfolio) {
    // Fast HTTP 304 Evaluation & Latest Touch query for portfolio
    let touchQuery: any = supabaseAdmin
      .from('work_items')
      .select('updated_at')
      .eq('tenant_id', authCtx.tenant.id);

    if (typeof touchQuery.order === 'function') {
      touchQuery = touchQuery.order('updated_at', { ascending: false });
    }
    if (typeof touchQuery.limit === 'function') {
      touchQuery = touchQuery.limit(1);
    }

    const execTouchQuery = async (q: any): Promise<any> => {
      if (typeof q.maybeSingle === 'function') {
        const res = await q.maybeSingle();
        // Compatibility fallback: tolerate touch query errors by falling through to the main query.
        if (res?.error) return null;
        return res?.data ?? null;
      }
      if (typeof q.single === 'function') {
        const res = await q.single().catch(() => ({ data: null }));
        if (res?.error) return null;
        return res?.data ?? null;
      }
      if (typeof q.then === 'function') {
        const res = await q.catch(() => ({ data: null }));
        if (res?.error) return null;
        return Array.isArray(res?.data) ? res.data[0] : res?.data ?? null;
      }
      return null;
    };

    // Check projects updated_at as well for schema/status changes (in parallel with work_items touch query)
    let projTouchQuery: any = supabaseAdmin
      .from('projects')
      .select('updated_at')
      .eq('tenant_id', authCtx.tenant.id);
    if (typeof projTouchQuery.order === 'function') projTouchQuery = projTouchQuery.order('updated_at', { ascending: false });
    if (typeof projTouchQuery.limit === 'function') projTouchQuery = projTouchQuery.limit(1);

    const [touchData, projTouchData] = await Promise.all([
      execTouchQuery(touchQuery),
      execTouchQuery(projTouchQuery),
    ]);

    const projRawUpdatedAt = typeof projTouchData?.updated_at === 'string' ? projTouchData.updated_at : null;
    const itemRawUpdatedAt = typeof touchData?.updated_at === 'string' ? touchData.updated_at : null;
    const projMs = projRawUpdatedAt ? new Date(projRawUpdatedAt).getTime() : 0;
    const itemMs = itemRawUpdatedAt ? new Date(itemRawUpdatedAt).getTime() : 0;
    const maxPortfolioTouchMs = Math.max(projMs, itemMs);
    const latestTouch = maxPortfolioTouchMs > 0 ? new Date(maxPortfolioTouchMs) : new Date();
    const latestPortfolioItemAt = itemRawUpdatedAt || new Date().toISOString();

    const responseHeaders: Record<string, string> = {
      'Last-Modified': latestTouch.toUTCString(),
      'Cache-Control': 'private, no-cache',
    };

    // Short-circuit HTTP 304 before querying full project settings, sprints, or work items
    const clientTimestamp = updatedSince || ifModifiedSince;
    if (clientTimestamp) {
      const clientTime = new Date(clientTimestamp).getTime();
      const compareTime = maxPortfolioTouchMs;
      if (!isNaN(clientTime) && compareTime <= clientTime && compareTime > 0) {
        return new Response(null, {
          status: 304,
          headers: responseHeaders,
        });
      }
    }

    // Build project completion sets and authoritative sprint retention scopes.
    // Relational sprint rows (including completed and workspace-wide rows) take precedence
    // over potentially stale project settings copies.
    const projectCompletionMap = new Map<string, Set<string>>();
    const settingsSprintsByProject = new Map<string, any[]>();
    const tenantProjectIds: string[] = [];
    const tenantProjectSettingsList: any[] = [];
    let relationalSprintRows: any[] = [];

    try {
      const projTable = supabaseAdmin.from('projects');
      if (projTable && typeof projTable.select === 'function') {
        let projsQuery: any = projTable.select('id, settings').eq('tenant_id', authCtx.tenant.id);
        if (typeof projsQuery.is === 'function') {
          projsQuery = projsQuery.is('deleted_at', null);
        }
        const { data: tenantProjects } = await projsQuery;
        if (Array.isArray(tenantProjects)) {
          tenantProjects.forEach((p: any) => {
            if (p.id) tenantProjectIds.push(p.id);
            if (p.settings) tenantProjectSettingsList.push(p.settings);
            projectCompletionMap.set(p.id, getCompletedStatusSet(p.settings?.statuses));
            const settingsSprints = p.settings?.sprint_settings?.sprints;
            if (Array.isArray(settingsSprints)) {
              settingsSprintsByProject.set(p.id, settingsSprints);
            }
          });
        }
      }
    } catch {
      // Non-fatal, fallback to default completed statuses
    }

    try {
      const sprintTable = supabaseAdmin.from('sprints');
      if (sprintTable && typeof sprintTable.select === 'function') {
        let sprintQuery: any = sprintTable
          .select('id, name, project_id, started_at, created_at, status, is_active')
          .eq('tenant_id', authCtx.tenant.id);

        if (typeof sprintQuery.or === 'function') {
          sprintQuery = sprintQuery.or(
            'status.eq.active,status.eq.planned,status.eq.unplanned,status.eq.completed,status.is.null,is_active.eq.true'
          );
        }

        const { data: allSprintRows } = await sprintQuery;
        if (allSprintRows && Array.isArray(allSprintRows)) {
          relationalSprintRows = allSprintRows;
        }
      }
    } catch {
      // Non-fatal, fallback to default cadence
    }

    const retentionScopesByProject = new Map<string, SprintRetentionScope>();
    const workspaceOnlyScope = buildSprintRetentionScope(undefined, relationalSprintRows, []);
    let hasActivePortfolioSprint = workspaceOnlyScope.hasActiveSprint;
    let earliestActiveSprintStartMs: number | null = workspaceOnlyScope.earliestActiveStartMs;

    for (const pid of tenantProjectIds) {
      const scope = buildSprintRetentionScope(
        pid,
        relationalSprintRows,
        settingsSprintsByProject.get(pid) || []
      );
      retentionScopesByProject.set(pid, scope);
      if (scope.hasActiveSprint) hasActivePortfolioSprint = true;
      if (
        scope.earliestActiveStartMs !== null &&
        (earliestActiveSprintStartMs === null || scope.earliestActiveStartMs < earliestActiveSprintStartMs)
      ) {
        earliestActiveSprintStartMs = scope.earliestActiveStartMs;
      }
    }

    const defaultNonSprintPortfolioCutoffMs = Date.now() - 14 * 24 * 60 * 60 * 1000;
    const DEFAULT_PORTFOLIO_CADENCE_MS = 90 * 24 * 60 * 60 * 1000;
    const portfolioCadenceCutoffMs = earliestActiveSprintStartMs !== null
      ? earliestActiveSprintStartMs
      : hasActivePortfolioSprint
      ? Date.now() - DEFAULT_PORTFOLIO_CADENCE_MS
      : defaultNonSprintPortfolioCutoffMs;

    const isPortfolioItemCold = (it: WorkItem): boolean => {
      const completionSet = it.project_id ? projectCompletionMap.get(it.project_id) : undefined;
      if (!isItemCompleted(it.status, completionSet)) return false;

      const sprintName = it.metadata?.sprint;
      const sprintId = it.sprint_id || it.metadata?.sprint_id;
      if (sprintName || sprintId) {
        const scope =
          (it.project_id && retentionScopesByProject.get(it.project_id)) || workspaceOnlyScope;
        return !isSprintRetainedInScope(scope, sprintId, sprintName);
      }

      const updatedMs = new Date(it.updated_at).getTime();
      return isNaN(updatedMs) || updatedMs < portfolioCadenceCutoffMs;
    };

    if (updatedSince) {
      const updatedSinceMs = new Date(updatedSince).getTime();
      const upperWatermark =
        itemRawUpdatedAt && itemMs >= updatedSinceMs ? itemRawUpdatedAt : null;

      // Do NOT filter deltaQuery by status or item_type in SQL: items transitioning
      // out of a filtered status/type must be returned so the client evicts them.
      // Page with keyset `(updated_at ASC, id ASC)` and a fixed upper watermark so
      // concurrent edits never cause offset pagination to skip unread rows.
      const {
        data: rawDeltaRows,
        error: deltaErr,
        completedCursor,
      } = await fetchDeltaRows<WorkItem>(
        () =>
          supabaseAdmin
            .from('work_items')
            .select(cardProjection)
            .eq('tenant_id', authCtx.tenant.id),
        { updatedSince, upperWatermark }
      );
      if (deltaErr) {
        return NextResponse.json({ error: deltaErr.message }, { status: 500 });
      }

      const allRows = ((rawDeltaRows || []) as any[]).map(mapThinCard);
      const { items, deleted_ids, tombstone_ids, evicted_ids } = classifyDeltaRows(allRows, {
        includeColdArchive,
        isCold: isPortfolioItemCold,
        statusFilterSet,
        typeFilterSet,
      });

      const maxCursor = pickMaxRawTimestamp([
        completedCursor,
        ...allRows.map((r) => r.updated_at),
      ]);
      const deltaCursor = maxCursor.raw || updatedSince || latestPortfolioItemAt;

      return NextResponse.json(
        {
          workspace: { id: authCtx.tenant.id, slug: authCtx.tenant.slug, name: authCtx.tenant.name },
          all_projects: true,
          items,
          deleted_ids,
          tombstone_ids,
          evicted_ids,
          latest_at: deltaCursor,
          cursor: deltaCursor,
          is_delta: true,
          count: items.length,
        },
        { headers: responseHeaders }
      );
    }

    let itemsQuery: any = supabaseAdmin
      .from('work_items')
      .select(cardProjection)
      .eq('tenant_id', authCtx.tenant.id);

    if (typeof itemsQuery.is === 'function') {
      itemsQuery = itemsQuery.is('deleted_at', null);
    }
    if (statusFilter) itemsQuery = itemsQuery.eq('status', statusFilter);
    if (typeFilter) itemsQuery = itemsQuery.eq('item_type', typeFilter);
    itemsQuery = applyDeterministicItemOrder(itemsQuery);

    const { data: rawItems, error: itemsErr } = await fetchAllRows<WorkItem>(itemsQuery);
    if (itemsErr) {
      return NextResponse.json({ error: itemsErr.message }, { status: 500 });
    }

    let allPortfolioItems = ((rawItems || []) as any[]).map(mapThinCard);

    // If a specific sprint is requested (e.g. for on-demand lazy loading in portfolio view), resolve and filter directly
    const isTargetingSprint = Boolean(targetSprint);
    let targetSprintSet = new Set<string>();
    if (isTargetingSprint) {
      targetSprintSet = await resolveSprintIdentifiers(
        authCtx.tenant.id,
        targetSprint!,
        undefined,
        tenantProjectSettingsList
      );
      allPortfolioItems = allPortfolioItems.filter((it) => isItemInTargetSprint(it, targetSprintSet));
    }

    let items = allPortfolioItems;
    let coldCount = 0;
    let coldBacklogCount = 0;
    if (!includeColdArchive && !isTargetingSprint) {
      const hotItems: WorkItem[] = [];
      for (const it of allPortfolioItems) {
        if (isPortfolioItemCold(it)) {
          coldCount += 1;
          if (isBacklogWorkItem(it)) {
            coldBacklogCount += 1;
          }
        } else {
          hotItems.push(it);
        }
      }
      items = hotItems;
    }

    if (format === 'tree') {
      const itemMap = new Map<string, WorkItemWithChildren>();
      const roots: WorkItemWithChildren[] = [];

      items.forEach((item) => {
        itemMap.set(item.id, { ...item, children: [] });
      });

      items.forEach((item) => {
        const node = itemMap.get(item.id)!;
        if (item.parent_id && itemMap.has(item.parent_id)) {
          itemMap.get(item.parent_id)!.children!.push(node);
        } else {
          roots.push(node);
        }
      });

      return NextResponse.json(
        {
          workspace: { id: authCtx.tenant.id, slug: authCtx.tenant.slug, name: authCtx.tenant.name },
          all_projects: true,
          format: 'tree',
          count: items.length,
          tree: roots,
          deleted_ids: [],
          latest_at: latestPortfolioItemAt,
          is_delta: false,
          cold_count: coldCount,
          cold_backlog_count: coldBacklogCount,
        },
        { headers: responseHeaders }
      );
    }

    if (format === 'board') {
      let projsQuery: any = supabaseAdmin
        .from('projects')
        .select('id, slug, name, settings')
        .eq('tenant_id', authCtx.tenant.id);

      if (typeof projsQuery.is === 'function') {
        projsQuery = projsQuery.is('deleted_at', null);
      }
      if (typeof projsQuery.order === 'function') {
        projsQuery = projsQuery.order('slug', { ascending: true });
      }

      const { data: projs } = await projsQuery;
      const sortedStatuses = mergeProjectStatuses(projs || []);

      const columns = sortedStatuses.map((st) => ({
        status: st,
        items: items.filter((i) => i.status === st.id),
      }));

      return NextResponse.json(
        {
          workspace: { id: authCtx.tenant.id, slug: authCtx.tenant.slug, name: authCtx.tenant.name },
          all_projects: true,
          format: 'board',
          columns,
          deleted_ids: [],
          latest_at: latestPortfolioItemAt,
          is_delta: false,
          cold_count: coldCount,
          cold_backlog_count: coldBacklogCount,
        },
        { headers: responseHeaders }
      );
    }

    return NextResponse.json(
      {
        workspace: { id: authCtx.tenant.id, slug: authCtx.tenant.slug, name: authCtx.tenant.name },
        all_projects: true,
        format: 'flat',
        count: items.length,
        items,
        deleted_ids: [],
        latest_at: latestPortfolioItemAt,
        is_delta: false,
        cold_count: coldCount,
        cold_backlog_count: coldBacklogCount,
      },
      { headers: responseHeaders }
    );
  }

  if (!projectSlug && !projectIdParam) {
    return NextResponse.json(
      { error: 'Specify "id", "project_slug", "project_id", or "all_projects=true" in query params' },
      { status: 400 }
    );
  }

  // Resolve project (active only — not soft-deleted)
  let projectQuery: any = supabaseAdmin
    .from('projects')
    .select('id, slug, name, settings, updated_at')
    .eq('tenant_id', authCtx.tenant.id);

  if (typeof projectQuery.is === 'function') {
    projectQuery = projectQuery.is('deleted_at', null);
  }

  if (projectIdParam) {
    projectQuery = projectQuery.eq('id', projectIdParam);
  } else if (projectSlug) {
    projectQuery = projectQuery.eq('slug', projectSlug);
  }

  const { data: project, error: projErr } = await projectQuery.single();

  if (projErr || !project) {
    return NextResponse.json({ error: 'Project not found' }, { status: 404 });
  }

  // Fast HTTP 304 Evaluation & Latest Touch query
  let touchQuery: any = supabaseAdmin
    .from('work_items')
    .select('updated_at')
    .eq('tenant_id', authCtx.tenant.id)
    .eq('project_id', project.id);

  if (typeof touchQuery.order === 'function') {
    touchQuery = touchQuery.order('updated_at', { ascending: false });
  }
  if (typeof touchQuery.limit === 'function') {
    touchQuery = touchQuery.limit(1);
  }

  let touchData: any = null;
  if (typeof touchQuery.maybeSingle === 'function') {
    const res = await touchQuery.maybeSingle();
    // Compatibility fallback: tolerate touch query errors by falling through to the main query.
    if (!res?.error) touchData = res?.data;
  } else if (typeof touchQuery.single === 'function') {
    const res = await touchQuery.single().catch(() => ({ data: null }));
    if (!res?.error) touchData = res?.data;
  } else if (typeof touchQuery.then === 'function') {
    const res = await touchQuery.catch(() => ({ data: null }));
    if (!res?.error) touchData = Array.isArray(res?.data) ? res.data[0] : res?.data;
  }

  const projectUpdatedAt = project.updated_at ? new Date(project.updated_at).getTime() : 0;
  const itemRawUpdatedAt = typeof touchData?.updated_at === 'string' ? touchData.updated_at : null;
  const itemUpdatedAt = itemRawUpdatedAt ? new Date(itemRawUpdatedAt).getTime() : 0;
  const maxTouchMs = Math.max(projectUpdatedAt, itemUpdatedAt);
  const latestTouch = maxTouchMs > 0 ? new Date(maxTouchMs) : new Date();
  const latestItemAt = itemRawUpdatedAt || new Date().toISOString();

  const responseHeaders: Record<string, string> = {
    'Last-Modified': latestTouch.toUTCString(),
    'Cache-Control': 'private, no-cache',
  };

  // Short-circuit HTTP 304 before querying sprints or full work items
  const clientTimestamp = updatedSince || ifModifiedSince;
  if (clientTimestamp) {
    const clientTime = new Date(clientTimestamp).getTime();
    const compareTime = maxTouchMs;
    if (!isNaN(clientTime) && compareTime <= clientTime && compareTime > 0) {
      return new Response(null, {
        status: 304,
        headers: responseHeaders,
      });
    }
  }

  // Sprint lifecycle-aware cold partitioning:
  // Active and future/planned/unplanned sprint tasks (including workspace-wide sprints) are never cold.
  // Relational sprint rows (including completed rows) take precedence over stale settings copies.
  let projectRelationalSprints: any[] = [];

  try {
    const sprintTable = supabaseAdmin.from('sprints');
    if (sprintTable && typeof sprintTable.select === 'function') {
      let sprintQuery: any = sprintTable
        .select('id, name, project_id, started_at, created_at, status, is_active')
        .eq('tenant_id', authCtx.tenant.id);

      if (typeof sprintQuery.or === 'function') {
        sprintQuery = sprintQuery.or(`project_id.eq.${project.id},project_id.is.null`);
      } else if (typeof sprintQuery.eq === 'function') {
        sprintQuery = sprintQuery.eq('project_id', project.id);
      }

      const { data: relationalSprints } = await sprintQuery;
      if (relationalSprints && Array.isArray(relationalSprints)) {
        projectRelationalSprints = relationalSprints;
      }
    }
  } catch {
    // Non-fatal, fallback to project settings
  }

  const projectRetentionScope = buildSprintRetentionScope(
    project.id,
    projectRelationalSprints,
    project?.settings?.sprint_settings?.sprints || []
  );

  // Default cadence: 90 days (quarterly sprint lifecycle) or configured sprint cadence
  const defaultNonSprintProjectCutoffMs = Date.now() - 14 * 24 * 60 * 60 * 1000;
  const projectCadenceDays = Number(project?.settings?.sprint_settings?.cadence_days) || 90;
  const projectCadenceCutoffMs = projectRetentionScope.earliestActiveStartMs !== null
    ? projectRetentionScope.earliestActiveStartMs
    : projectRetentionScope.hasActiveSprint
    ? Date.now() - projectCadenceDays * 24 * 60 * 60 * 1000
    : defaultNonSprintProjectCutoffMs;

  const projectCompletedStatuses = getCompletedStatusSet(project?.settings?.statuses);

  const isProjectItemCold = (it: WorkItem): boolean => {
    if (!isItemCompleted(it.status, projectCompletedStatuses)) return false;
    const sprintName = it.metadata?.sprint;
    const sprintId = it.sprint_id || it.metadata?.sprint_id;
    if (sprintName || sprintId) {
      return !isSprintRetainedInScope(projectRetentionScope, sprintId, sprintName);
    }
    const updatedMs = new Date(it.updated_at).getTime();
    return isNaN(updatedMs) || updatedMs < projectCadenceCutoffMs;
  };

  // Incremental Delta Logic
  if (updatedSince) {
    const updatedSinceMs = new Date(updatedSince).getTime();
    const upperWatermark =
      itemRawUpdatedAt && itemUpdatedAt >= updatedSinceMs ? itemRawUpdatedAt : null;

    // Do NOT filter deltaQuery by status or item_type in SQL: items transitioning
    // out of a filtered status/type must be returned so the client evicts them.
    // Page with keyset `(updated_at ASC, id ASC)` and a fixed upper watermark so
    // concurrent edits never cause offset pagination to skip unread rows.
    const {
      data: rawDeltaRows,
      error: deltaErr,
      completedCursor,
    } = await fetchDeltaRows<WorkItem>(
      () =>
        supabaseAdmin
          .from('work_items')
          .select(cardProjection)
          .eq('tenant_id', authCtx.tenant.id)
          .eq('project_id', project.id),
      { updatedSince, upperWatermark }
    );
    if (deltaErr) {
      return NextResponse.json({ error: deltaErr.message }, { status: 500 });
    }

    const allRows = ((rawDeltaRows || []) as any[]).map(mapThinCard);

    // Discover items moved out of this project since `updatedSince`.
    // Runs on every delta poll because single-item moves may not bump `projects.updated_at`.
    // Filter to moves out of this project and paginate past PostgREST's 1,000-row cap
    // so heavy audit activity never hides a moved card behind unrelated edits.
    const movedOutIds: string[] = [];
    const auditTable = supabaseAdmin.from('audit_logs');
    if (auditTable && typeof auditTable.select === 'function') {
      let auditQuery: any = auditTable
        .select('id, item_id, changed_fields, created_at')
        .eq('tenant_id', authCtx.tenant.id);
      if (typeof auditQuery.gt === 'function') {
        auditQuery = auditQuery.gt('created_at', updatedSince);
      }
      if (typeof auditQuery.eq === 'function') {
        auditQuery = auditQuery.eq('changed_fields->project_id->>before', project.id);
      }
      if (typeof auditQuery.order === 'function') {
        const ordered = auditQuery.order('created_at', { ascending: true });
        auditQuery =
          ordered && typeof ordered.order === 'function'
            ? ordered.order('id', { ascending: true })
            : ordered;
      }
      const auditRes = await fetchAllRows(auditQuery);
      if (auditRes?.error) {
        return NextResponse.json(
          { error: auditRes.error.message || 'Failed to read move audit logs' },
          { status: 500 }
        );
      }
      if (Array.isArray(auditRes?.data)) {
        for (const log of auditRes.data) {
          const beforeProj = log.changed_fields?.project_id?.before;
          if (beforeProj === project.id && log.item_id) {
            movedOutIds.push(log.item_id);
          }
        }
      }
    }

    const { items, deleted_ids, tombstone_ids, evicted_ids } = classifyDeltaRows(allRows, {
      includeColdArchive,
      isCold: isProjectItemCold,
      statusFilterSet,
      typeFilterSet,
      movedOutIds,
    });

    const maxCursor = pickMaxRawTimestamp([
      completedCursor,
      ...allRows.map((r) => r.updated_at),
    ]);
    const deltaCursor = maxCursor.raw || updatedSince || latestItemAt;

    return NextResponse.json(
      {
        project: { id: project.id, slug: project.slug, name: project.name },
        items,
        deleted_ids,
        tombstone_ids,
        evicted_ids,
        latest_at: deltaCursor,
        cursor: deltaCursor,
        is_delta: true,
        count: items.length,
      },
      { headers: responseHeaders }
    );
  }

  // Query active work items (exclude soft-deleted)
  let itemsQuery: any = supabaseAdmin
    .from('work_items')
    .select(cardProjection)
    .eq('tenant_id', authCtx.tenant.id)
    .eq('project_id', project.id);

  if (typeof itemsQuery.is === 'function') {
    itemsQuery = itemsQuery.is('deleted_at', null);
  }

  if (statusFilter) itemsQuery = itemsQuery.eq('status', statusFilter);
  if (typeFilter) itemsQuery = itemsQuery.eq('item_type', typeFilter);
  itemsQuery = applyDeterministicItemOrder(itemsQuery);

  const { data: rawItems, error: itemsErr } = await fetchAllRows<WorkItem>(itemsQuery);

  if (itemsErr) {
    return NextResponse.json({ error: itemsErr.message }, { status: 500 });
  }

  let allItems = ((rawItems || []) as any[]).map(mapThinCard);

  // If a specific sprint is requested (e.g. for on-demand lazy loading), filter directly
  const isTargetingSprint = Boolean(targetSprint);
  let targetSprintSet = new Set<string>();
  if (isTargetingSprint) {
    targetSprintSet = await resolveSprintIdentifiers(authCtx.tenant.id, targetSprint!, project.id, project.settings);
    allItems = allItems.filter((it) => isItemInTargetSprint(it, targetSprintSet));
  }

  let items = allItems;
  let coldCount = 0;
  let coldBacklogCount = 0;
  if (!includeColdArchive && !isTargetingSprint) {
    const hotItems: WorkItem[] = [];
    for (const it of allItems) {
      if (isProjectItemCold(it)) {
        coldCount += 1;
        if (isBacklogWorkItem(it)) {
          coldBacklogCount += 1;
        }
      } else {
        hotItems.push(it);
      }
    }
    items = hotItems;
  }

  if (format === 'tree') {
    // Build nested tree
    const itemMap = new Map<string, WorkItemWithChildren>();
    const roots: WorkItemWithChildren[] = [];

    items.forEach(item => {
      itemMap.set(item.id, { ...item, children: [] });
    });

    items.forEach(item => {
      const node = itemMap.get(item.id)!;
      if (item.parent_id && itemMap.has(item.parent_id)) {
        itemMap.get(item.parent_id)!.children!.push(node);
      } else {
        roots.push(node);
      }
    });

    return NextResponse.json(
      {
        project: { id: project.id, slug: project.slug, name: project.name },
        format: 'tree',
        count: items.length,
        tree: roots,
        deleted_ids: [],
        latest_at: latestItemAt,
        is_delta: false,
        cold_count: coldCount,
        cold_backlog_count: coldBacklogCount,
      },
      { headers: responseHeaders }
    );
  }

  if (format === 'board') {
    const statuses = project.settings?.statuses || [];
    const board = statuses.map((st: any) => ({
      status: st,
      items: items.filter(i => i.status === st.id),
    }));

    return NextResponse.json(
      {
        project: { id: project.id, slug: project.slug, name: project.name },
        format: 'board',
        columns: board,
        deleted_ids: [],
        latest_at: latestItemAt,
        is_delta: false,
        cold_count: coldCount,
        cold_backlog_count: coldBacklogCount,
      },
      { headers: responseHeaders }
    );
  }

  return NextResponse.json(
    {
      project: { id: project.id, slug: project.slug, name: project.name },
      format: 'flat',
      count: items.length,
      items,
      deleted_ids: [],
      latest_at: latestItemAt,
      is_delta: false,
      cold_count: coldCount,
      cold_backlog_count: coldBacklogCount,
    },
    { headers: responseHeaders }
  );
}

export async function POST(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth.errorResponse) return auth.errorResponse;
  const authCtx = auth.context;

  try {
    const body = await req.json();

    const isCallerAdminForCreate =
      authCtx.role === 'owner' ||
      authCtx.role === 'admin' ||
      (!authCtx.userId && authCtx.role === null);

    // Dual-compatibility: handle bulk create if array or payload with items array
    if (Array.isArray(body) || (Array.isArray(body.items) && body.items.length > 0)) {
      const payload = Array.isArray(body) ? { items: body } : body;
      const bulkRes = await handleBulkCreateItems(authCtx.tenant.id, payload, {
        tenantSlug: authCtx.tenant.slug,
        actorId: authCtx.userId || null,
        actorName: authCtx.userName || (authCtx.userId ? 'User' : 'API'),
        is_caller_admin: isCallerAdminForCreate,
      });
      if (!bulkRes.success) {
        if (bulkRes.code) {
          return NextResponse.json(
            buildServiceRefusal({
              code: bulkRes.code,
              error: bulkRes.error || 'Bulk create rejected',
              overridable: Boolean(bulkRes.overridable),
              ...(bulkRes.details ? { details: bulkRes.details } : {}),
            }),
            { status: bulkRes.status || 400 }
          );
        }
        return NextResponse.json({ error: bulkRes.error }, { status: bulkRes.status || 400 });
      }
      return NextResponse.json(
        { success: true, count: bulkRes.count, items: bulkRes.items },
        { status: 201 }
      );
    }

    const { project_id, project_slug, parent_id, external_ref_id, item_type, status, title, description, assignee, metadata, order_index, prev_order, next_order } = body;

    if (!title) {
      return NextResponse.json({ error: '"title" is required' }, { status: 400 });
    }

    if (metadata !== undefined) {
      if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
        return NextResponse.json({ error: '"metadata" must be an object' }, { status: 400 });
      }
      const policyCreateRefusal = validateProtectedPolicyMetadataOnCreate({
        incomingMetadata: metadata,
        isCallerAdmin: isCallerAdminForCreate,
      });
      if (policyCreateRefusal) {
        return NextResponse.json(policyCreateRefusal.payload, {
          status: policyCreateRefusal.status,
        });
      }
    }

    // Resolve project
    let projId = project_id;
    let projectSettings: any = null;
    let resolvedProject: any = null;

    if (!projId && project_slug) {
      const { data: p } = await supabaseAdmin
        .from('projects')
        .select('id, slug, name, settings')
        .eq('tenant_id', authCtx.tenant.id)
        .eq('slug', project_slug)
        .single();
      if (p) {
        resolvedProject = p;
        projId = p.id;
        projectSettings = p.settings;
      }
    } else if (projId) {
      const { data: p } = await supabaseAdmin
        .from('projects')
        .select('id, slug, name, settings')
        .eq('tenant_id', authCtx.tenant.id)
        .eq('id', projId)
        .single();
      if (p) {
        resolvedProject = p;
        projectSettings = p.settings;
      }
    }

    if (!projId) {
      return NextResponse.json({ error: 'Valid project_id or project_slug required' }, { status: 400 });
    }

    const defaultStatus = projectSettings?.statuses?.[0]?.id || 'not_started';
    const defaultType = projectSettings?.hierarchy?.[projectSettings.hierarchy.length - 1]?.type || 'task';
    const resolvedType = item_type || defaultType;
    const resolvedStatus = status || defaultStatus;

    // Validate against allowed_story_types if configured
    if (
      Array.isArray(projectSettings?.allowed_story_types) &&
      projectSettings.allowed_story_types.length > 0 &&
      !projectSettings.allowed_story_types.map((t: string) => t.toLowerCase().trim()).includes(resolvedType.toLowerCase().trim())
    ) {
      return NextResponse.json(
        {
          error: `Item type '${resolvedType}' is not allowed for creation. Allowed types: [${projectSettings.allowed_story_types.join(', ')}]`,
        },
        { status: 422 }
      );
    }

    // Validate hierarchy nesting if parent_id is given
    if (parent_id && projectSettings?.hierarchy) {
      const { data: parentItem } = await supabaseAdmin
        .from('work_items')
        .select('item_type')
        .eq('id', parent_id)
        .eq('project_id', projId)
        .single();

      if (parentItem) {
        const nestCheck = validateHierarchyNesting(parentItem.item_type, resolvedType, projectSettings.hierarchy);
        if (!nestCheck.valid) {
          return NextResponse.json({ error: nestCheck.message }, { status: 422 });
        }
      }
    }

    // Calculate order index
    let calculatedOrder = calculateOrderIndex(prev_order, next_order);
    if (typeof order_index === 'number' && !isNaN(order_index)) {
      calculatedOrder = order_index;
    } else if (!prev_order && !next_order) {
      const { data: lastItem } = await supabaseAdmin
        .from('work_items')
        .select('order_index')
        .eq('project_id', projId)
        .order('order_index', { ascending: false })
        .limit(1)
        .single();
      calculatedOrder = lastItem?.order_index ? lastItem.order_index + 1000.0 : 1000.0;
    }

    let resolvedExternalRefId = external_ref_id?.trim() || null;
    if (!resolvedExternalRefId) {
      const prefix = deriveProjectPrefix({
        slug: resolvedProject?.slug || project_slug,
        name: resolvedProject?.name,
        settings: projectSettings,
      });
      resolvedExternalRefId = await generateNextSequentialRef(projId, prefix);
    }

    const payload = {
      tenant_id: authCtx.tenant.id,
      project_id: projId,
      parent_id: parent_id || null,
      external_ref_id: resolvedExternalRefId,
      item_type: resolvedType,
      status: resolvedStatus,
      title,
      description: description || null,
      assignee: assignee || null,
      order_index: calculatedOrder,
      metadata: metadata || {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const { data: created, error } = await supabaseAdmin
      .from('work_items')
      .insert(payload)
      .select()
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    // Record audit log for item creation
    await recordAuditLog({
      tenant_id: authCtx.tenant.id,
      project_id: projId,
      item_id: created.id,
      actor_id: authCtx.userId || null,
      actor_name: authCtx.userName || (authCtx.userId ? 'User' : 'API Client'),
      action: 'create',
      changed_fields: {
        created: { before: null, after: created },
      },
    }).catch(() => {});

    // Dispatch notifications if assigned
    if (created.assignee) {
      resolveRecipient(authCtx.tenant.id, created.assignee)
        .then((recipientUser) => {
          if (recipientUser) {
            return dispatchItemNotifications({
              tenantId: authCtx.tenant.id,
              tenantSlug: authCtx.tenant.slug,
              projectId: projId,
              projectSlug: resolvedProject?.slug || project_slug,
              item: created,
              beforeItem: null,
              actorId: authCtx.userId || null,
              actorName: authCtx.userName || (authCtx.userId ? 'User' : 'API Client'),
              recipientUser,
            });
          }
        })
        .catch(() => {});
    }

    // Non-blocking efficiency statement cache invalidation if created directly as completed
    if (
      shouldInvalidateEfficiencyCache({
        priorItem: null,
        nextItem: created,
        nextSettings: resolvedProject?.settings,
      })
    ) {
      scheduleEfficiencyCacheInvalidation({
        supabaseClient: supabaseAdmin,
        tenantId: authCtx.tenant.id,
        dates: collectAffectedEfficiencyDates({ nextItem: created }),
      });
    }

    return NextResponse.json({ success: true, item: created }, { status: 201 });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth.errorResponse) return auth.errorResponse;
  const authCtx = auth.context;

  try {
    const body = await req.json();

    // Dual-compatibility: handle bulk update if body is an array, or has ids/items array
    if (
      Array.isArray(body) ||
      (Array.isArray(body.ids) && body.ids.length > 0) ||
      (Array.isArray(body.items) && body.items.length > 0)
    ) {
      const isCallerAdmin =
        authCtx.role === 'owner' ||
        authCtx.role === 'admin' ||
        (!authCtx.userId && authCtx.role === null);

      const overrideRes = resolveGuardOverrideParams(body, req.headers);
      if (!overrideRes.valid) {
        return NextResponse.json(
          buildServiceRefusal({
            code: 'INVALID_OVERRIDE_FLAG',
            error: overrideRes.validationError || 'Invalid override flag',
            overridable: false,
          }),
          { status: 400 }
        );
      }
      if (overrideRes.requestedOverride && !isCallerAdmin) {
        return NextResponse.json(
          buildServiceRefusal({
            code: 'FORBIDDEN_OVERRIDE',
            error: 'Forbidden: Only workspace admins and owners can override guards',
            overridable: false,
          }),
          { status: 403 }
        );
      }

      const hasItemGovernanceBypass =
        (Array.isArray(body.items) && body.items.some((it: any) => it?.governance_bypass || it?.metadata?.governance_bypass)) ||
        (Array.isArray(body) && body.some((it: any) => it?.governance_bypass || it?.metadata?.governance_bypass));

      const requestedBulkGovernanceBypass = Boolean(
        body?.governance_bypass ||
        body?.updates?.governance_bypass ||
        body?.updates?.metadata?.governance_bypass ||
        hasItemGovernanceBypass ||
        req.headers.get('x-governance-bypass') === 'true'
      );

      if (requestedBulkGovernanceBypass && !isCallerAdmin) {
        return NextResponse.json(
          buildServiceRefusal({
            code: 'FORBIDDEN_OVERRIDE',
            error: 'Forbidden: Sprint governance bypass requires admin role',
            overridable: false,
          }),
          { status: 403 }
        );
      }

      const bulkRes = await handleBulkUpdateItems(authCtx.tenant.id, body, {
        tenantSlug: authCtx.tenant.slug,
        actorId: authCtx.userId || null,
        actorName: authCtx.userName || (authCtx.userId ? 'User' : 'API'),
        is_caller_admin: isCallerAdmin,
        governance_bypass: isCallerAdmin && requestedBulkGovernanceBypass,
        override_guard: isCallerAdmin && overrideRes.requestedOverride,
        override_param: overrideRes.overrideParamUsed,
      });
      if (!bulkRes.success) {
        return NextResponse.json(
          buildServiceRefusal({
            code: bulkRes.code || 'BULK_UPDATE_REJECTED',
            error: bulkRes.error || 'Bulk update rejected',
            overridable: Boolean(bulkRes.overridable),
            ...(bulkRes.details ? { details: bulkRes.details } : {}),
            ...(bulkRes.errors ? { errors: bulkRes.errors } : {}),
          }),
          { status: bulkRes.status || 400 }
        );
      }
      return NextResponse.json({
        success: true,
        updated_count: bulkRes.updated_count,
        items: bulkRes.items,
        ...(bulkRes.warnings?.length ? { warnings: bulkRes.warnings } : {}),
      });
    }

    const {
      id,
      title,
      description,
      status,
      item_type,
      assignee,
      metadata,
      order_index,
      prev_order,
      next_order,
      parent_id,
      external_ref_id,
      project_id,
    } = body;

    if (!id) {
      return NextResponse.json({ error: '"id" is required' }, { status: 400 });
    }

    // Fetch existing item to check project and current state (excluding soft-deleted items)
    let existingQuery: any = supabaseAdmin
      .from('work_items')
      .select('*')
      .eq('id', id)
      .eq('tenant_id', authCtx.tenant.id);
    if (typeof existingQuery.is === 'function') {
      existingQuery = existingQuery.is('deleted_at', null);
    }
    const { data: existingItem, error: fetchErr } = await existingQuery.single();

    if (fetchErr || !existingItem || existingItem.deleted_at) {
      return NextResponse.json({ error: 'Work item not found' }, { status: 404 });
    }

    // Fetch project settings for schema and hierarchy validation
    const { data: project } = await supabaseAdmin
      .from('projects')
      .select('id, settings')
      .eq('id', existingItem.project_id)
      .single();

    const projectSettings = project?.settings;

    const effectiveMetadataInput = metadata !== undefined
      ? metadata
      : body.sprint_id !== undefined
      ? { sprint_id: body.sprint_id }
      : undefined;

    // Load relational sprints alongside settings sprints so completed-sprint lock resolution
    // distinguishes same-name sprints by relational ID even when settings.sprints is populated.
    let resolvedAvailableSprints: any[] = Array.isArray(projectSettings?.sprint_settings?.sprints)
      ? [...projectSettings.sprint_settings.sprints]
      : [];
    const loadTenantSprints = async (projId?: string | null) => {
      try {
        const sprintsTable = supabaseAdmin.from('sprints');
        if (typeof sprintsTable?.select !== 'function') return;
        let q: any = sprintsTable.select('*');
        if (typeof q?.eq === 'function') {
          q = q.eq('tenant_id', authCtx.tenant.id);
          if (projId) {
            if (typeof q?.or === 'function') {
              q = q.or(`project_id.eq.${projId},project_id.is.null`);
            } else {
              q = q.eq('project_id', projId);
            }
          }
        }
        const res = await q;
        if (Array.isArray(res?.data) && res.data.length > 0) {
          const seenIds = new Set(res.data.map((s: any) => s?.id).filter(Boolean));
          const settingsTail = resolvedAvailableSprints.filter(
            (s: any) => !s?.id || !seenIds.has(s.id)
          );
          resolvedAvailableSprints = [...res.data, ...settingsTail];
        }
      } catch {
        // Compatibility fallback for test mocks or environments without sprints table
      }
    };

    const existingHasSprintRef = Boolean(
      existingItem.sprint_id || existingItem.metadata?.sprint_id || existingItem.metadata?.sprint
    );
    if (existingHasSprintRef || effectiveMetadataInput !== undefined) {
      await loadTenantSprints(existingItem.project_id);
    }

    if (isItemImmutableDueToCompletedSprint(existingItem, projectSettings, resolvedAvailableSprints)) {
      return NextResponse.json(
        buildServiceRefusal({
          code: 'SPRINT_LOCKED',
          error: `Item "${existingItem.title || existingItem.id}" was completed in closed sprint "${existingItem.metadata?.sprint}" and is immutable.`,
          overridable: false,
          details: {
            item_id: existingItem.id,
            sprint: existingItem.metadata?.sprint ?? null,
          },
        }),
        { status: 403 }
      );
    }

    const updateFields: Record<string, any> = {
      updated_at: new Date().toISOString(),
    };

    let isProjectReassignment = false;
    let targetProjectId = existingItem.project_id;
    let effectiveProjectSettings = projectSettings;

    if (project_id !== undefined && project_id !== existingItem.project_id) {
      const { data: targetProj } = await supabaseAdmin
        .from('projects')
        .select('id, slug, name, settings')
        .eq('tenant_id', authCtx.tenant.id)
        .eq('id', project_id)
        .single();

      if (!targetProj) {
        return NextResponse.json({ error: `Destination project '${project_id}' not found` }, { status: 404 });
      }
      isProjectReassignment = true;
      targetProjectId = project_id;
      effectiveProjectSettings = targetProj.settings;
      updateFields.project_id = project_id;
      // In project reassignment, clear parent_id if moving across projects and no new parent specified
      if (parent_id === undefined && existingItem.parent_id) {
        updateFields.parent_id = null;
      }
    }

    if (title !== undefined) updateFields.title = title;
    if (description !== undefined) updateFields.description = description;
    if (assignee !== undefined) updateFields.assignee = assignee;

    const overrideRes = resolveGuardOverrideParams(body, req.headers);
    if (!overrideRes.valid) {
      return NextResponse.json(
        buildServiceRefusal({
          code: 'INVALID_OVERRIDE_FLAG',
          error: overrideRes.validationError || 'Invalid override flag',
          overridable: false,
        }),
        { status: 400 }
      );
    }

    const requestedGuardOverride = overrideRes.requestedOverride;

    const hasNewMetadataGovernanceBypass = Boolean(
      metadata &&
      typeof metadata === 'object' &&
      metadata.governance_bypass === true &&
      existingItem.metadata?.governance_bypass !== true
    );
    const requestedGovernanceBypass = Boolean(
      body?.governance_bypass === true ||
      hasNewMetadataGovernanceBypass ||
      req.headers.get('x-governance-bypass') === 'true'
    );

    const isCallerAdmin =
      authCtx.role === 'owner' ||
      authCtx.role === 'admin' ||
      (!authCtx.userId && authCtx.role === null);

    if (requestedGovernanceBypass && !isCallerAdmin) {
      return NextResponse.json(
        buildServiceRefusal({
          code: 'FORBIDDEN_OVERRIDE',
          error: 'Forbidden: Only workspace admins and owners can bypass sprint governance',
          overridable: false,
        }),
        { status: 403 }
      );
    }

    if (requestedGuardOverride && !isCallerAdmin) {
      return NextResponse.json(
        buildServiceRefusal({
          code: 'FORBIDDEN_OVERRIDE',
          error: 'Forbidden: Only workspace admins and owners can override guards',
          overridable: false,
        }),
        { status: 403 }
      );
    }

    const isGovernanceBypassed = isCallerAdmin && requestedGovernanceBypass;
    const isGuardOverridden = isCallerAdmin && requestedGuardOverride;
    const overriddenGuards: Array<{ code: string; reason: string; details?: Record<string, unknown> }> = [];

    if (assignee !== undefined && assignee !== existingItem.assignee) {
      const reassignmentRefusal = evaluateReassignmentGuards(existingItem, assignee, {
        actorId: authCtx.userId,
        actorName: authCtx.userName,
      });
      if (reassignmentRefusal) {
        if (isGuardOverridden && reassignmentRefusal.payload.overridable) {
          overriddenGuards.push({
            code: reassignmentRefusal.payload.code,
            reason: reassignmentRefusal.payload.error,
            details: reassignmentRefusal.payload.details,
          });
        } else {
          return NextResponse.json(reassignmentRefusal.payload, {
            status: reassignmentRefusal.status,
          });
        }
      }
    }
    let resolvedMetadata: any = undefined;

    if (effectiveMetadataInput !== undefined) {
      if (typeof effectiveMetadataInput !== 'object' || effectiveMetadataInput === null || Array.isArray(effectiveMetadataInput)) {
        return NextResponse.json({ error: '"metadata" must be an object' }, { status: 400 });
      }

      const isFullMetadataReplacement = metadata !== undefined && body.merge_metadata !== true;
      const policyEditRefusal = validateProtectedPolicyMetadataEdits({
        existingMetadata: existingItem.metadata,
        incomingMetadata: effectiveMetadataInput,
        fullReplacement: isFullMetadataReplacement,
        isCallerAdmin,
      });
      if (policyEditRefusal) {
        return NextResponse.json(policyEditRefusal.payload, {
          status: policyEditRefusal.status,
        });
      }

      if (isProjectReassignment) {
        resolvedAvailableSprints = Array.isArray(effectiveProjectSettings?.sprint_settings?.sprints)
          ? [...effectiveProjectSettings.sprint_settings.sprints]
          : [];
        await loadTenantSprints(targetProjectId);
      }

      const availableSprints = resolvedAvailableSprints;

      const { reconcileSprintMetadata, isMovingIntoActiveSprint } = await import('@/lib/bulk-items');
      resolvedMetadata = reconcileSprintMetadata(
        existingItem.metadata || {},
        effectiveMetadataInput,
        effectiveProjectSettings,
        {
          fullReplacement: isFullMetadataReplacement,
          availableSprints,
          governanceBypass: isGovernanceBypassed,
        }
      );

      // If caller passed direct sprint_id (or changed metadata.sprint_id UUID) that cannot be resolved to any sprint in target project/workspace
      if (body.sprint_id !== undefined && body.sprint_id !== null && !resolvedMetadata?.sprint) {
        return NextResponse.json(
          { error: `Sprint '${body.sprint_id}' not found in project or workspace` },
          { status: 404 }
        );
      }
      const explicitTargetSprintUuid =
        isUuid(body.sprint_id)
          ? body.sprint_id
          : isUuid(effectiveMetadataInput?.sprint_id) &&
              effectiveMetadataInput.sprint_id !== existingItem.metadata?.sprint_id &&
              effectiveMetadataInput.sprint_id !== existingItem.sprint_id
          ? effectiveMetadataInput.sprint_id
          : null;
      if (
        explicitTargetSprintUuid &&
        !availableSprints.some((s: any) => s && s.id === explicitTargetSprintUuid)
      ) {
        return NextResponse.json(
          { error: `Sprint '${explicitTargetSprintUuid}' not found in project or workspace` },
          { status: 404 }
        );
      }

      if (isGovernanceBypassed) {
        resolvedMetadata.governance_bypass = true;
        resolvedMetadata.added_mid_sprint = true;
        if (!resolvedMetadata.added_at) {
          resolvedMetadata.added_at = new Date().toISOString();
        }
      }

      // Guardrail 3: Immutable Estimates on active sprint items
      try {
        const itemSprint = existingItem.metadata?.sprint || existingItem.metadata?.sprint_id;
        if (itemSprint && !isGovernanceBypassed) {
          const sprints = availableSprints.length > 0 ? availableSprints : (effectiveProjectSettings?.sprint_settings?.sprints || []);
          const activeSprintDef = sprints.find(
            (s: any) =>
              (s.id === itemSprint || s.name === itemSprint) &&
              (s.status === 'active' || s.is_active || s.is_current)
          );
          if (activeSprintDef) {
            const { validateEstimateImmutability } = await import(
              '@/lib/services/sprintGuardrailService'
            );
            validateEstimateImmutability(
              existingItem,
              resolvedMetadata,
              activeSprintDef,
              effectiveProjectSettings?.sprint_metrics || effectiveProjectSettings?.metric_rules
            );
          }
        }

        // Active sprint intake guard: reject assigning estimated items to active sprint without mid-sprint flag
        const sprints = availableSprints.length > 0 ? availableSprints : (effectiveProjectSettings?.sprint_settings?.sprints || []);
        const { isIntake, activeSprint } = isMovingIntoActiveSprint(
          existingItem.metadata || {},
          resolvedMetadata,
          sprints
        );

        if (isIntake && activeSprint && !isGovernanceBypassed) {
          const hasPoints =
            (existingItem.metadata?.story_points !== undefined && existingItem.metadata?.story_points !== null && Number(existingItem.metadata.story_points) > 0) ||
            (existingItem.metadata?.points !== undefined && existingItem.metadata?.points !== null && Number(existingItem.metadata.points) > 0) ||
            (resolvedMetadata?.story_points !== undefined && resolvedMetadata?.story_points !== null && Number(resolvedMetadata.story_points) > 0);
          const isAddedMidSprint = Boolean(
            resolvedMetadata?.added_mid_sprint || existingItem.metadata?.added_mid_sprint
          );
          if (hasPoints && !isAddedMidSprint) {
            return NextResponse.json(
              buildServiceRefusal({
                code: 'ESTIMATE_LOCKED',
                error: `Cannot assign item "${existingItem.title || existingItem.id}" with estimated points to active sprint "${activeSprint.name}". Active sprint scope is locked.`,
                overridable: false,
                details: {
                  item_id: existingItem.id,
                  sprint: activeSprint.name,
                },
              }),
              { status: 409 }
            );
          }
        }
      } catch (err: any) {
        return NextResponse.json(
          buildServiceRefusal({
            code: err.code || 'ESTIMATE_LOCKED',
            error: err.message || 'Sprint estimate guardrail rejected update',
            overridable: false,
            details: err.details,
          }),
          { status: err.status || 409 }
        );
      }

      updateFields.metadata = resolvedMetadata;
    }

    // Validate item_type against effective project schema
    const effectiveType = item_type !== undefined ? item_type : existingItem.item_type;
    if (item_type !== undefined || isProjectReassignment) {
      if (effectiveProjectSettings?.hierarchy?.length) {
        const typeValid = effectiveProjectSettings.hierarchy.some((h: any) => h.type === effectiveType);
        if (!typeValid) {
          return NextResponse.json(
            {
              error: `Invalid item_type '${effectiveType}'. Allowed types in ${isProjectReassignment ? 'destination project' : 'project'}: [${effectiveProjectSettings.hierarchy
                .map((h: any) => h.type)
                .join(', ')}]`,
            },
            { status: 422 }
          );
        }
      }
      if (item_type !== undefined) {
        updateFields.item_type = item_type;
      }
    }

    // Validate status against effective project schema
    const effectiveStatus = status !== undefined ? status : existingItem.status;
    if (status !== undefined || isProjectReassignment) {
      if (effectiveProjectSettings?.statuses?.length) {
        const statusValid = effectiveProjectSettings.statuses.some((s: any) => s.id === effectiveStatus);
        if (!statusValid) {
          return NextResponse.json(
            {
              error: `Invalid status '${effectiveStatus}'. Allowed statuses in ${isProjectReassignment ? 'destination project' : 'project'}: [${effectiveProjectSettings.statuses
                .map((s: any) => s.id)
                .join(', ')}]`,
            },
            { status: 422 }
          );
        }
      }
      if (status !== undefined) {
        if (status !== existingItem.status) {
          const candidateMetadata =
            resolvedMetadata !== undefined
              ? resolvedMetadata
              : (existingItem.metadata || {});

          const guardResult = await evaluateTransitionGuardsWithPrerequisites({
            tenantId: authCtx.tenant.id,
            item: existingItem,
            newStatus: status,
            projectSettings: effectiveProjectSettings,
            patchOrMetadata: {
              ...updateFields,
              metadata: candidateMetadata,
            },
          });
          if (!guardResult.allowed) {
            if (isGuardOverridden) {
              overriddenGuards.push({
                code: 'GUARD_REJECTED',
                reason: guardResult.violations.join('; ') || 'Transition guard rejected status change',
                details: {
                  target_status: status,
                  violations: guardResult.violations,
                },
              });
            } else {
              return NextResponse.json(
                buildServiceRefusal({
                  code: 'GUARD_REJECTED',
                  error:
                    guardResult.violations.join('; ') ||
                    `Transition to "${status}" blocked by transition guard`,
                  overridable: true,
                  details: {
                    target_status: status,
                    violations: guardResult.violations,
                  },
                  violations: guardResult.violations,
                  errors: guardResult.violations,
                }),
                { status: 422 }
              );
            }
          }

          let artifactRefusal = evaluateArtifactRequirementOnCompletion(
            existingItem,
            { ...existingItem, ...updateFields, metadata: candidateMetadata },
            status,
            effectiveProjectSettings
          );
          if (artifactRefusal) {
            const hasDbProvenance = await hasVerifiedDbArtifactProvenance(
              supabaseAdmin,
              authCtx.tenant.id,
              id
            );
            if (hasDbProvenance) {
              artifactRefusal = evaluateArtifactRequirementOnCompletion(
                existingItem,
                { ...existingItem, ...updateFields, metadata: candidateMetadata },
                status,
                effectiveProjectSettings,
                { hasVerifiedDbProvenance: true }
              );
            }
          }
          if (artifactRefusal) {
            if (isGuardOverridden) {
              overriddenGuards.push({
                code: artifactRefusal.payload.code,
                reason: artifactRefusal.payload.error,
                details: artifactRefusal.payload.details,
              });
            } else {
              return NextResponse.json(artifactRefusal.payload, {
                status: artifactRefusal.status,
              });
            }
          }
        }
        updateFields.status = status;
      }
    }

    // Validate and persist external_ref_id
    if (external_ref_id !== undefined) {
      if (external_ref_id !== null && typeof external_ref_id === 'string' && external_ref_id.trim() !== '') {
        const trimmedRef = external_ref_id.trim();
        const { data: conflict } = await supabaseAdmin
          .from('work_items')
          .select('id')
          .eq('tenant_id', authCtx.tenant.id)
          .eq('project_id', targetProjectId)
          .eq('external_ref_id', trimmedRef)
          .neq('id', id)
          .maybeSingle();

        if (conflict) {
          return NextResponse.json(
            { error: `external_ref_id '${trimmedRef}' already exists in this project` },
            { status: 409 }
          );
        }
        updateFields.external_ref_id = trimmedRef;
      } else {
        updateFields.external_ref_id = null;
      }
    }

    // Validate parent_id and hierarchy nesting
    const effectiveParentId = parent_id !== undefined ? parent_id : existingItem.parent_id;

    if (effectiveParentId) {
      if (effectiveParentId === id) {
        return NextResponse.json({ error: 'Item cannot be its own parent' }, { status: 400 });
      }

      const { data: parentItem } = await supabaseAdmin
        .from('work_items')
        .select('id, item_type, project_id')
        .eq('id', effectiveParentId)
        .eq('tenant_id', authCtx.tenant.id)
        .single();

      if (!parentItem) {
        return NextResponse.json({ error: `Parent item '${effectiveParentId}' not found` }, { status: 404 });
      }

      if (parentItem.project_id !== targetProjectId) {
        if (isProjectReassignment) {
          // Gracefully detach parent if reassigning project across boundaries
          updateFields.parent_id = null;
        } else {
          return NextResponse.json({ error: 'Parent item must belong to the same project' }, { status: 400 });
        }
      } else if (effectiveProjectSettings?.hierarchy?.length) {
        const nestCheck = validateHierarchyNesting(parentItem.item_type, effectiveType, effectiveProjectSettings.hierarchy);
        if (!nestCheck.valid) {
          if (parent_id !== undefined) {
            return NextResponse.json({ error: nestCheck.message }, { status: 422 });
          }
          // If caller changed item_type without specifying parent_id, auto-clear incompatible parent
          updateFields.parent_id = null;
        } else if (parent_id !== undefined) {
          updateFields.parent_id = parent_id;
        }
      } else if (parent_id !== undefined) {
        updateFields.parent_id = parent_id;
      }
    } else if (parent_id !== undefined) {
      updateFields.parent_id = null;
    }

    if (typeof order_index === 'number' && !isNaN(order_index)) {
      updateFields.order_index = order_index;
    } else if (prev_order !== undefined || next_order !== undefined) {
      updateFields.order_index = calculateOrderIndex(prev_order, next_order);
    }

    // Dual-column sprint_id synchronization
    if (resolvedMetadata?.sprint_id !== undefined) {
      updateFields.sprint_id = isUuid(resolvedMetadata.sprint_id) ? resolvedMetadata.sprint_id : null;
    } else if (body.sprint_id !== undefined) {
      updateFields.sprint_id = isUuid(body.sprint_id) ? body.sprint_id : null;
    } else if (effectiveMetadataInput !== undefined && ('sprint' in effectiveMetadataInput || 'sprint_id' in effectiveMetadataInput)) {
      updateFields.sprint_id = null;
    }

    // Guardrail: Validate sprint intake if moving item to an active sprint
    if (
      !isGovernanceBypassed &&
      metadata !== undefined &&
      metadata?.sprint !== undefined &&
      metadata.sprint !== existingItem.metadata?.sprint &&
      metadata.sprint !== '__none__' &&
      metadata.sprint !== ''
    ) {
      const targetSprint = metadata.sprint;
      const { validateSprintIntake, SprintGuardrailError } = await import(
        '@/lib/services/sprintGuardrailServer'
      );

      try {
        // Pass the root item's own submitted estimate; validateSprintIntake computes
        // subtree leaf totals from the descendants that actually move.
        await validateSprintIntake(authCtx.tenant.slug, targetSprint, {
          ...existingItem,
          metadata: {
            ...existingItem.metadata,
            ...metadata,
          },
        });
      } catch (err: any) {
        if (err instanceof SprintGuardrailError) {
          return NextResponse.json(
            {
              ...buildServiceRefusal({
                code: err.code,
                error: err.message,
                overridable: false,
                details: err.details,
              }),
              required_ejection_points: err.required_ejection_points,
            },
            { status: err.status || 409 }
          );
        }
        return NextResponse.json(
          buildServiceRefusal({
            code: 'SPRINT_INTAKE_REJECTED',
            error: err.message || 'Sprint intake rejected',
            overridable: false,
          }),
          { status: 400 }
        );
      }
    }

    // Weekly assignment cap retired (STORY-TRK-SERVICE-REFUSAL-RESILIENCE):
    // general item assignment and in_progress transitions are no longer blocked by WEEKLY_CAPACITY_EXCEEDED.
    const guardOverrideAudit =
      isGuardOverridden && (overriddenGuards.length > 0 || requestedGuardOverride)
        ? {
            overridden_by: authCtx.userName || authCtx.userId || 'API Client',
            overridden_at: new Date().toISOString(),
            override_parameter: overrideRes.overrideParamUsed || 'override_guard',
            overridden_guards: overriddenGuards,
          }
        : null;

    if (guardOverrideAudit && overriddenGuards.length > 0) {
      const baseMetaForUpdate =
        updateFields.metadata !== undefined
          ? updateFields.metadata
          : (existingItem.metadata || {});
      const prevOverrides = Array.isArray(baseMetaForUpdate.guard_overrides)
        ? baseMetaForUpdate.guard_overrides
        : [];
      updateFields.metadata = {
        ...baseMetaForUpdate,
        last_guard_override: {
          overridden_by: guardOverrideAudit.overridden_by,
          overridden_at: guardOverrideAudit.overridden_at,
          override_parameter: guardOverrideAudit.override_parameter,
          overridden_guards: overriddenGuards.map((g) => g.code),
        },
        guard_overrides: [...prevOverrides, guardOverrideAudit],
      };
    }

    // Capture whether the caller explicitly requested a sprint change before destination sprint normalization
    const prevSprintName = existingItem.metadata?.sprint || null;
    const prevSprintId = existingItem.metadata?.sprint_id || null;
    const submittedSprintName =
      metadata !== undefined && metadata && typeof metadata === 'object'
        ? metadata.sprint && metadata.sprint !== '__none__'
          ? metadata.sprint
          : null
        : body.sprint_id !== undefined
        ? null
        : prevSprintName;
    const submittedSprintId =
      body.sprint_id !== undefined
        ? body.sprint_id && body.sprint_id !== '__none__'
          ? body.sprint_id
          : null
        : metadata !== undefined && metadata && typeof metadata === 'object'
        ? metadata.sprint_id && metadata.sprint_id !== '__none__'
          ? metadata.sprint_id
          : null
        : prevSprintId;
    const callerRequestedSprintChange =
      body.sprint_id !== undefined
        ? submittedSprintId !== prevSprintId
        : metadata !== undefined &&
          (submittedSprintName !== prevSprintName || submittedSprintId !== prevSprintId);

    // Preflight descendant project reassignment and reference collisions before writing root edits
    let preflightDescendantIds: string[] = [];
    const preflightSourceProjectById = new Map<string, string | null>();
    if (isProjectReassignment && project_id) {
      let tenantItemsQuery: any = supabaseAdmin
        .from('work_items')
        .select('id, project_id, parent_id, external_ref_id, deleted_at')
        .eq('tenant_id', authCtx.tenant.id);
      if (typeof tenantItemsQuery?.is === 'function') {
        tenantItemsQuery = tenantItemsQuery.is('deleted_at', null);
      }
      const { data: tenantItems } = await tenantItemsQuery;
      const activeTenantItems = (tenantItems || []).filter((it: any) => !it?.deleted_at);
      preflightDescendantIds = getDescendantIds(activeTenantItems, id);
      for (const it of activeTenantItems) {
        if (it?.id) {
          preflightSourceProjectById.set(it.id, it.project_id ?? null);
        }
      }

      if (preflightDescendantIds.length > 0) {
        const descendantIdSet = new Set(preflightDescendantIds);
        const descendantRefs = Array.from(
          new Set(
            activeTenantItems
              .filter(
                (it: any) =>
                  descendantIdSet.has(it.id) &&
                  typeof it.external_ref_id === 'string' &&
                  it.external_ref_id.trim() !== ''
              )
              .map((it: any) => it.external_ref_id.trim())
          )
        );
        if (descendantRefs.length > 0) {
          try {
            let destConflictQuery: any = supabaseAdmin
              .from('work_items')
              .select('id, external_ref_id')
              .eq('tenant_id', authCtx.tenant.id)
              .eq('project_id', project_id);
            if (typeof destConflictQuery?.in === 'function') {
              destConflictQuery = destConflictQuery.in('external_ref_id', descendantRefs);
              if (typeof destConflictQuery?.is === 'function') {
                destConflictQuery = destConflictQuery.is('deleted_at', null);
              }
              const { data: destConflicts } = await destConflictQuery;
              const externalConflict = (destConflicts || []).find(
                (c: any) => c?.id && c.id !== id && !descendantIdSet.has(c.id)
              );
              if (externalConflict) {
                return NextResponse.json(
                  {
                    error: `Child item external_ref_id '${externalConflict.external_ref_id}' already exists in the destination project`,
                  },
                  { status: 409 }
                );
              }
            }
          } catch {
            // Best-effort preflight in minimal mocks; descendant update error path below handles rollback
          }
        }
      }
    }

    let updateQuery: any = supabaseAdmin
      .from('work_items')
      .update(updateFields)
      .eq('id', id)
      .eq('tenant_id', authCtx.tenant.id);
    if (typeof updateQuery.is === 'function') {
      updateQuery = updateQuery.is('deleted_at', null);
    }
    let { data: updated, error } = await updateQuery.select().single();

    if (error && 'sprint_id' in updateFields && isMissingSprintIdColumnError(error)) {
      const fallbackFields = { ...updateFields };
      delete fallbackFields.sprint_id;
      let retryQuery: any = supabaseAdmin
        .from('work_items')
        .update(fallbackFields)
        .eq('id', id)
        .eq('tenant_id', authCtx.tenant.id);
      if (typeof retryQuery.is === 'function') {
        retryQuery = retryQuery.is('deleted_at', null);
      }
      const retryResult = await retryQuery.select().single();
      updated = retryResult.data;
      error = retryResult.error;
    }

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (!updated) {
      return NextResponse.json({ error: 'Work item not found' }, { status: 404 });
    }

    // Cascade project migration to all descendants before running completion side effects
    let movedAffectedCount: number | null = null;
    if (isProjectReassignment && project_id) {
      const descendantIds = preflightDescendantIds;
      if (descendantIds.length > 0) {
        let descUpdateQuery: any = supabaseAdmin
          .from('work_items')
          .update({
            project_id: project_id,
            updated_at: new Date().toISOString(),
          })
          .in('id', descendantIds)
          .eq('tenant_id', authCtx.tenant.id);
        if (typeof descUpdateQuery.is === 'function') {
          descUpdateQuery = descUpdateQuery.is('deleted_at', null);
        }
        const { error: descErr } = await descUpdateQuery;

        if (descErr) {
          // Restore every root column touched by updateFields so a rejected move leaves no partial edits
          const rollbackFields: Record<string, any> = {};
          for (const key of Object.keys(updateFields)) {
            rollbackFields[key] = existingItem[key] ?? null;
          }
          rollbackFields.updated_at = existingItem.updated_at || new Date().toISOString();

          let { error: rollbackErr } = await supabaseAdmin
            .from('work_items')
            .update(rollbackFields)
            .eq('id', id)
            .eq('tenant_id', authCtx.tenant.id);

          if (rollbackErr && 'sprint_id' in rollbackFields && isMissingSprintIdColumnError(rollbackErr)) {
            const fallbackRollback = { ...rollbackFields };
            delete fallbackRollback.sprint_id;
            const retryRollback = await supabaseAdmin
              .from('work_items')
              .update(fallbackRollback)
              .eq('id', id)
              .eq('tenant_id', authCtx.tenant.id);
            rollbackErr = retryRollback.error;
          }

          if (rollbackErr) {
            return NextResponse.json(
              {
                error: `Failed to cascade project reassignment to child items: ${descErr.message}. Rollback of root item also failed: ${rollbackErr.message}`,
              },
              { status: 500 }
            );
          }

          return NextResponse.json(
            {
              error: `Failed to cascade project reassignment to child items: ${descErr.message}. The reassignment was rolled back.`,
            },
            { status: 500 }
          );
        }
      }

      // Synchronize audit_logs project_id for migrated items
      const allAffectedIds = [id, ...(descendantIds || [])];
      movedAffectedCount = allAffectedIds.length;
      await supabaseAdmin
        .from('audit_logs')
        .update({ project_id: project_id })
        .in('item_id', allAffectedIds)
        .eq('tenant_id', authCtx.tenant.id);

      // Invalidate project HTTP freshness cache timestamps for source and destination projects
      await supabaseAdmin
        .from('projects')
        .update({ updated_at: new Date().toISOString() })
        .in('id', [existingItem.project_id, project_id])
        .eq('tenant_id', authCtx.tenant.id);
    }

    // Non-blocking downstream economic/minting attestation on completion:
    // Operational completion stays persisted even if minting/attestation fails or refuses.
    const completionSideEffects = await executeNonBlockingCompletionSideEffects({
      supabaseClient: supabaseAdmin,
      tenantId: authCtx.tenant.id,
      priorItem: existingItem,
      updatedItem: updated,
      projectSettings: effectiveProjectSettings,
      priorProjectSettings: projectSettings,
    });
    updated = completionSideEffects.item;
    const warnings = completionSideEffects.warnings;

    // Non-blocking efficiency statement cache invalidation on completion, reopen,
    // story_points, completed_at, artifact proof, or cross-project move (skips drag-and-drop)
    if (
      shouldInvalidateEfficiencyCache({
        priorItem: existingItem,
        nextItem: updated,
        priorSettings: projectSettings,
        nextSettings: effectiveProjectSettings,
      })
    ) {
      scheduleEfficiencyCacheInvalidation({
        supabaseClient: supabaseAdmin,
        tenantId: authCtx.tenant.id,
        dates: collectAffectedEfficiencyDates({ priorItem: existingItem, nextItem: updated }),
        auditLookupItems:
          existingItem?.id && needsAuditCompletionDateLookup(existingItem, updated)
            ? [{ itemId: existingItem.id, settings: projectSettings || effectiveProjectSettings }]
            : undefined,
      });
    }

    // Cascade sprint change to all mutable descendants only when the caller intentionally changed sprint
    const nextSprintName = updated.metadata?.sprint || null;
    const nextSprintId = updated.metadata?.sprint_id || null;
    const sprintChanged =
      callerRequestedSprintChange &&
      (prevSprintName !== nextSprintName || prevSprintId !== nextSprintId);

    const cascadedItems: any[] = [];

    if (sprintChanged) {
      let { data: tenantItems, error: fetchDescendantsErr } = await supabaseAdmin
        .from('work_items')
        .select('id, parent_id, status, project_id, sprint_id, metadata')
        .eq('tenant_id', authCtx.tenant.id);

      if (fetchDescendantsErr && isMissingSprintIdColumnError(fetchDescendantsErr)) {
        const retryDescendants = await supabaseAdmin
          .from('work_items')
          .select('id, parent_id, status, project_id, metadata')
          .eq('tenant_id', authCtx.tenant.id);
        tenantItems = retryDescendants.data as any;
        fetchDescendantsErr = retryDescendants.error;
      }

      if (fetchDescendantsErr) {
        console.error('Failed to query items for descendant cascade:', fetchDescendantsErr);
        return NextResponse.json(
          { error: `Failed to query descendant items: ${fetchDescendantsErr.message}` },
          { status: 500 }
        );
      }

      const descendantIds = getDescendantIds(tenantItems || [], id);
      if (descendantIds.length > 0) {
        const { reconcileSprintMetadata } = await import('@/lib/bulk-items');
        const settingsByProject = new Map<string, any>();
        if (existingItem.project_id) {
          settingsByProject.set(existingItem.project_id, projectSettings);
        }
        if (targetProjectId) {
          settingsByProject.set(targetProjectId, effectiveProjectSettings);
        }

        const rawDescendants = (tenantItems || []).filter((it: any) => descendantIds.includes(it.id));
        const descendantsToUpdate: any[] = [];
        for (const it of rawDescendants) {
          let descSettings = effectiveProjectSettings;
          if (it.project_id) {
            if (settingsByProject.has(it.project_id)) {
              descSettings = settingsByProject.get(it.project_id);
            } else {
              try {
                const { data: descProj } = await supabaseAdmin
                  .from('projects')
                  .select('id, settings')
                  .eq('id', it.project_id)
                  .single();
                descSettings = descProj?.settings || effectiveProjectSettings;
                settingsByProject.set(it.project_id, descSettings);
              } catch {
                descSettings = effectiveProjectSettings;
              }
            }
          }
          if (
            !isItemCompletedInSettings(it.status, descSettings) &&
            !isItemImmutableDueToCompletedSprint(it as any, descSettings, resolvedAvailableSprints)
          ) {
            descendantsToUpdate.push({ item: it, settings: descSettings });
          }
        }

        const descendantUpdates = await Promise.all(
          descendantsToUpdate.map(async ({ item: it, settings: descSettings }) => {
            const nextMeta = reconcileSprintMetadata(
              it.metadata || {},
              {
                sprint: nextSprintName,
                sprint_id: nextSprintId,
                governance_bypass: isGovernanceBypassed,
              },
              descSettings,
              {
                fullReplacement: false,
                availableSprints: resolvedAvailableSprints,
                governanceBypass: isGovernanceBypassed,
              }
            );
            const nextSprintUuid = isUuid(nextSprintId) ? nextSprintId : null;
            const nowIso = new Date().toISOString();

            let descQuery: any = supabaseAdmin
              .from('work_items')
              .update({
                sprint_id: nextSprintUuid,
                metadata: nextMeta,
                updated_at: nowIso,
              })
              .eq('id', it.id)
              .eq('tenant_id', authCtx.tenant.id);
            if (typeof descQuery?.select === 'function') {
              descQuery = descQuery.select();
            }
            let descRes = await descQuery;

            if (descRes?.error && isMissingSprintIdColumnError(descRes.error)) {
              let fallbackQuery: any = supabaseAdmin
                .from('work_items')
                .update({
                  metadata: nextMeta,
                  updated_at: nowIso,
                })
                .eq('id', it.id)
                .eq('tenant_id', authCtx.tenant.id);
              if (typeof fallbackQuery?.select === 'function') {
                fallbackQuery = fallbackQuery.select();
              }
              descRes = await fallbackQuery;
            }

            const returnedRow = Array.isArray(descRes?.data)
              ? descRes.data[0]
              : descRes?.data && typeof descRes.data === 'object'
              ? descRes.data
              : null;

            return {
              ...descRes,
              updatedRow: returnedRow || {
                ...it,
                sprint_id: nextSprintUuid,
                metadata: nextMeta,
                updated_at: nowIso,
              },
            };
          })
        );

        const failedUpdate = descendantUpdates.find((res) => res?.error);
        if (failedUpdate?.error) {
          console.error('Failed to cascade sprint update to descendant:', failedUpdate.error);
          return NextResponse.json(
            { error: `Failed to cascade sprint assignment to descendant items: ${failedUpdate.error.message}` },
            { status: 500 }
          );
        }

        for (const res of descendantUpdates) {
          if (res?.updatedRow) {
            cascadedItems.push(res.updatedRow);
          }
        }
      }
    }

    // Record audit diff if fields changed
    const diff = computeChangedFields(existingItem, updated);
    if (guardOverrideAudit) {
      diff.guard_override = {
        before: null,
        after: guardOverrideAudit,
      };
    }
    if (warnings.length > 0) {
      diff.mint_side_effect = {
        before: null,
        after: {
          mint_status: updated?.metadata?.mint_status,
          mint_error: updated?.metadata?.mint_error,
        },
      };
    }
    if (Object.keys(diff).length > 0) {
      await recordAuditLog({
        tenant_id: authCtx.tenant.id,
        project_id: updated.project_id || existingItem.project_id,
        item_id: id,
        actor_id: authCtx.userId || null,
        actor_name: authCtx.userName || (authCtx.userId ? 'User' : 'API Client'),
        action: 'update',
        changed_fields: diff,
      }).catch(() => {});

      if (isProjectReassignment && project_id && preflightDescendantIds.length > 0) {
        const descEntries = preflightDescendantIds.map((descId) => ({
          tenant_id: authCtx.tenant.id,
          project_id,
          item_id: descId,
          actor_id: authCtx.userId || null,
          actor_name: authCtx.userName || (authCtx.userId ? 'User' : 'API Client'),
          action: 'update' as const,
          changed_fields: {
            project_id: {
              before: preflightSourceProjectById.get(descId) ?? existingItem.project_id ?? null,
              after: project_id,
            },
          },
        }));
        await recordBulkAuditLogs(descEntries).catch(() => {});
      }

      const targetAssignee = updated.assignee || existingItem.assignee;
      if (targetAssignee) {
        resolveRecipient(authCtx.tenant.id, targetAssignee)
          .then((recipientUser) => {
            if (recipientUser) {
              return dispatchItemNotifications({
                tenantId: authCtx.tenant.id,
                tenantSlug: authCtx.tenant.slug,
                projectId: updated.project_id || existingItem.project_id,
                item: updated,
                beforeItem: existingItem,
                actorId: authCtx.userId || null,
                actorName: authCtx.userName || (authCtx.userId ? 'User' : 'API Client'),
                recipientUser,
              });
            }
          })
          .catch(() => {});
      }
    }

    // Evaluate declarative automations (status_transition / item_updated)
    const automations = effectiveProjectSettings?.automations;
    const hasActiveAutomations =
      Array.isArray(automations) && automations.some((r: any) => r && r.enabled !== false);

    if (hasActiveAutomations) {
      const isStatusTransition = existingItem.status !== updated.status;
      const eventType = isStatusTransition ? 'status_transition' : 'item_updated';

      const runAutomations = () =>
        import('@/lib/automation-engine')
          .then(({ executeProjectAutomations }) =>
            executeProjectAutomations({
              tenantId: authCtx.tenant.id,
              projectId: updated.project_id || existingItem.project_id,
              settings: effectiveProjectSettings,
              items: [updated],
              itemMutationSnapshots: [{ item: updated, prior: existingItem }],
              eventType,
              actorId: authCtx.userId || null,
              actorName: authCtx.userName || (authCtx.userId ? 'User' : 'API Client'),
            })
          )
          .catch((autoErr) => {
            console.error('[tracker:items:automations] Background execution error:', autoErr);
          });

      try {
        if (typeof after === 'function') {
          after(runAutomations);
        } else {
          queueMicrotask(runAutomations);
        }
      } catch {
        queueMicrotask(runAutomations);
      }
    }

    return NextResponse.json({
      success: true,
      item: updated,
      ...(movedAffectedCount !== null ? { updated_count: movedAffectedCount } : {}),
      ...(sprintChanged ? { cascaded_items: cascadedItems } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  return PATCH(req);
}

export async function DELETE(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth.errorResponse) return auth.errorResponse;
  const authCtx = auth.context;

  try {
    const body = await req.json();

    // Dual-compatibility: handle bulk delete if body is array or body.ids is array
    if (Array.isArray(body) || (Array.isArray(body.ids) && body.ids.length > 0)) {
      const payload = Array.isArray(body) ? { ids: body } : body;
      const bulkRes = await handleBulkDeleteItems(authCtx.tenant.id, payload);
      if (!bulkRes.success) {
        return NextResponse.json({ error: bulkRes.error }, { status: bulkRes.status || 400 });
      }
      return NextResponse.json({
        success: true,
        deleted_count: bulkRes.deleted_count,
        deleted_ids: bulkRes.deleted_ids,
      });
    }

    const { id } = body;

    if (!id) {
      return NextResponse.json({ error: '"id" is required' }, { status: 400 });
    }

    // Check immutability if item was completed in a closed sprint
    const { data: existingItem } = await supabaseAdmin
      .from('work_items')
      .select('id, project_id, title, status, metadata, created_at')
      .eq('id', id)
      .eq('tenant_id', authCtx.tenant.id)
      .single();

    let existingProjectSettings: any = null;
    if (existingItem) {
      const { data: proj } = await supabaseAdmin
        .from('projects')
        .select('id, settings')
        .eq('id', existingItem.project_id)
        .single();
      existingProjectSettings = proj?.settings || null;
      if (isItemImmutableDueToCompletedSprint(existingItem as any, proj?.settings)) {
        return NextResponse.json(
          { error: `Item "${existingItem.title || existingItem.id}" was completed in closed sprint "${existingItem.metadata?.sprint}" and is immutable.` },
          { status: 403 }
        );
      }
    }

    // Soft-delete: set deleted_at timestamp, do NOT destroy the row
    let deleteQuery: any = supabaseAdmin
      .from('work_items')
      .update({
        deleted_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('tenant_id', authCtx.tenant.id); // Enforce tenant isolation

    if (typeof deleteQuery.is === 'function') {
      deleteQuery = deleteQuery.is('deleted_at', null); // Only delete active items
    }

    const { data: softDeleted, error } = await deleteQuery
      .select('id, project_id, title, deleted_at')
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    if (!softDeleted) {
      return NextResponse.json(
        { error: 'Item not found or already deleted' },
        { status: 404 }
      );
    }

    // Record audit log for soft-delete
    await recordAuditLog({
      tenant_id: authCtx.tenant.id,
      project_id: softDeleted.project_id,
      item_id: id,
      actor_id: authCtx.userId || null,
      actor_name: authCtx.userName || (authCtx.userId ? 'User' : 'API Client'),
      action: 'delete',
      changed_fields: {
        deleted_at: { before: null, after: softDeleted.deleted_at },
      },
    }).catch(() => {});

    // Non-blocking efficiency cache invalidation on soft-delete
    if (
      shouldInvalidateEfficiencyCache({
        priorItem: existingItem,
        nextItem: { ...(existingItem || {}), deleted_at: softDeleted.deleted_at },
        priorSettings: existingProjectSettings,
        nextSettings: existingProjectSettings,
        isDelete: true,
      })
    ) {
      scheduleEfficiencyCacheInvalidation({
        supabaseClient: supabaseAdmin,
        tenantId: authCtx.tenant.id,
        dates: collectAffectedEfficiencyDates({
          priorItem: existingItem,
          nextItem: softDeleted,
        }),
        auditLookupItems:
          id && needsAuditCompletionDateLookup(existingItem, null)
            ? [{ itemId: id, settings: existingProjectSettings }]
            : undefined,
      });
    }

    return NextResponse.json({
      success: true,
      soft_deleted_id: id,
      deleted_at: softDeleted.deleted_at,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 });
  }
}

