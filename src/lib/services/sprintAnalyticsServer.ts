import { supabaseAdmin } from '@/lib/db';
import {
  computeSprintAnalytics,
  SprintHealthReport,
  HistoricalSprint,
  COMPLETED_STATUSES,
  resolveMetricRules,
} from './sprintAnalyticsService';
import { SprintDefinition, WorkItem, MetricRules } from '@/types/tracker';
import { calculateSprintLeafPoints, itemBelongsToSprint } from '@/lib/sprint-utils';
import { aggregatePortfolioTelemetry, PortfolioReport } from '@/lib/analytics/portfolio-aggregator';
import { fetchAllRows } from './postgrest-pagination';
import { resolveProjectSprint } from './sprintResolutionServer';

/**
 * Server-only service querying Supabase to build enterprise sprint velocity and KPI telemetry.
 */
export async function getSprintHealthReport(
  tenantSlug: string,
  sprintIdOrName: string,
  projectIdOrSlug?: string | null,
  now?: Date | string | number,
  options?: {
    startDate?: string | null;
    endDate?: string | null;
  }
): Promise<SprintHealthReport> {
  const service = supabaseAdmin;

  // 1. Fetch tenant context
  let tenantQuery: any = service
    .from('tenants')
    .select('id, name, slug, tier')
    .eq('slug', tenantSlug);

  if (typeof tenantQuery.is === 'function') {
    tenantQuery = tenantQuery.is('deleted_at', null);
  }

  const { data: tenant, error: tenantErr } = await tenantQuery.maybeSingle();

  if (tenantErr || !tenant) {
    throw new Error(`Workspace "@${tenantSlug}" not found: ${tenantErr?.message || 'tenant null'}`);
  }

  // Query projects for sprint settings and fallback lookup
  let projQuery: any = service
    .from('projects')
    .select('id, name, slug, settings')
    .eq('tenant_id', tenant.id);

  if (typeof projQuery.is === 'function') {
    projQuery = projQuery.is('deleted_at', null);
  }

  const { data: projects, error: projectsErr } = await projQuery;
  if (projectsErr) {
    throw new Error(`Failed to load workspace projects: ${projectsErr.message || projectsErr}`);
  }
  const projectList: any[] = projects || [];

  // Match target project if specified
  const matchedTargetProject = projectIdOrSlug
    ? projectList.find((p: any) => p.id === projectIdOrSlug || p.slug === projectIdOrSlug)
    : null;

  // 2. Resolve target sprint. Legacy project-settings IDs are first mapped to their
  // sprint name, then reconciled with the canonical relational sprint row.
  let targetSprint: any = null;
  let targetProjectId: string | null = matchedTargetProject?.id || null;
  const sprintResolution = await resolveProjectSprint({
    service,
    tenantId: tenant.id,
    sprintIdOrName,
    projectId: targetProjectId,
    projects: projectList,
  });

  if (sprintResolution.relationalSprint) {
    targetSprint = sprintResolution.relationalSprint;
    targetProjectId = sprintResolution.projectId || targetProjectId;
  }

  if (!targetSprint) {
    const candidateProjects = matchedTargetProject ? [matchedTargetProject] : projectList;
    for (const p of candidateProjects) {
      const sprints: SprintDefinition[] = p.settings?.sprint_settings?.sprints || [];
      const found = sprints.find((s) => s.id === sprintIdOrName || s.name === sprintIdOrName);
      if (found) {
        targetSprint = {
          id: found.id,
          name: found.name,
          status: found.status,
          is_active: found.status === 'active' || found.is_current,
          started_at: (found as any).started_at || found.start_date,
          ends_at: (found as any).ends_at || found.end_date,
          committed_points: (found as any).committed_points,
          metadata: (found as any).metadata || {},
        };
        targetProjectId = p.id;
        break;
      }
    }
  }

  // If sprint is still not found, construct a fallback
  if (!targetSprint) {
    targetSprint = {
      id: sprintIdOrName,
      name: sprintIdOrName,
      status: 'active',
      is_active: true,
      committed_points: 0,
    };
  }

  // Resolve project settings to extract configurable metric rules
  const targetProject = targetProjectId
    ? projectList.find((p: any) => p.id === targetProjectId)
    : projectList[0];
  const metricRules = resolveMetricRules(targetProject?.settings || targetSprint?.metadata);
  const velocityWindow = metricRules.velocity_window || 3;

  // 3. Query closed historical sprints ordered by ends_at DESC LIMIT velocityWindow
  const historicalSprints: HistoricalSprint[] = [];
  const targetEndTime = targetSprint.ends_at ? new Date(targetSprint.ends_at).getTime() : Infinity;

  // Attempt tracker.sprints table query
  try {
    let closedQuery: any = service
      .from('sprints')
      .select('id, name, status, ends_at, committed_points, project_id')
      .eq('tenant_id', tenant.id)
      .in('status', ['completed', 'closed', 'finished'])
      .neq('id', targetSprint.id)
      .neq('name', targetSprint.name);

    if (targetSprint.ends_at) {
      closedQuery = closedQuery.lte('ends_at', targetSprint.ends_at);
    }

    if (targetProjectId) {
      closedQuery = closedQuery.eq('project_id', targetProjectId);
    }

    closedQuery = closedQuery
      .order('ends_at', { ascending: false })
      .limit(velocityWindow);

    const { data: dbClosed } = await closedQuery;
    if (dbClosed && dbClosed.length > 0) {
      for (const s of dbClosed) {
        historicalSprints.push({
          id: s.id,
          name: s.name,
          completed_points: (s as any).completed_points ? Number((s as any).completed_points) : 0,
          committed_points: Number(s.committed_points) || 0,
          ends_at: s.ends_at,
          project_id: s.project_id || null,
        });
      }
    }
  } catch {
    // Sprints table query fallback
  }

  // Supplement from project settings if fewer than velocityWindow found
  if (historicalSprints.length < velocityWindow) {
    const candidateSettingsSprints: (SprintDefinition & { project_id?: string })[] = [];
    const relevantProjects = targetProjectId
      ? projectList.filter((p: any) => p.id === targetProjectId)
      : projectList;

    for (const p of relevantProjects) {
      const sprints: SprintDefinition[] = p.settings?.sprint_settings?.sprints || [];
      for (const s of sprints) {
        const sEndTime = new Date((s as any).ends_at || s.end_date || 0).getTime();
        if (
          s.status === 'completed' &&
          s.id !== targetSprint.id &&
          s.name !== targetSprint.name &&
          sEndTime <= targetEndTime &&
          !historicalSprints.some((h) => h.id === s.id || h.name === s.name)
        ) {
          candidateSettingsSprints.push({ ...s, project_id: p.id });
        }
      }
    }

    // Sort by end_date DESC
    candidateSettingsSprints.sort((a, b) => {
      const tA = new Date((a as any).ends_at || a.end_date || 0).getTime();
      const tB = new Date((b as any).ends_at || b.end_date || 0).getTime();
      return tB - tA;
    });

    for (const s of candidateSettingsSprints) {
      if (historicalSprints.length >= velocityWindow) break;
      historicalSprints.push({
        id: s.id,
        name: s.name,
        completed_points: (s as any).completed_points ?? 0,
        committed_points: (s as any).committed_points ?? 0,
        ends_at: (s as any).ends_at || s.end_date,
        project_id: s.project_id || null,
      });
    }
  }

  // 4. Fetch work items to populate completed_points for historical sprints missing point aggregates
  let itemsQuery: any = service
    .from('work_items')
    .select('id, project_id, parent_id, sprint_id, status, title, item_type, metadata, created_at, updated_at')
    .eq('tenant_id', tenant.id);

  if (targetProjectId) {
    itemsQuery = itemsQuery.eq('project_id', targetProjectId);
  }

  if (typeof itemsQuery.is === 'function') {
    itemsQuery = itemsQuery.is('deleted_at', null);
  }
  if (typeof itemsQuery.order === 'function') {
    itemsQuery = itemsQuery.order('id', { ascending: true });
  }

  const { data: allItems, error: itemsErr } = await fetchAllRows<WorkItem>(itemsQuery);
  if (itemsErr) {
    throw new Error(`Failed to load sprint work items: ${itemsErr.message || itemsErr}`);
  }
  const itemList: WorkItem[] = allItems || [];
  const projectScopedItems = targetProjectId
    ? itemList.filter((it) => !it.project_id || it.project_id === targetProjectId)
    : itemList;

  // Compute completed points for historical sprints if completed_points was 0
  for (const h of historicalSprints) {
    if (h.completed_points === 0) {
      const histIds = new Set<string>([h.id, h.name].filter(Boolean));
      const sprintItems = itemList.filter(
        (it) =>
          (!targetProjectId || !it.project_id || it.project_id === targetProjectId) &&
          (!h.project_id || !it.project_id || it.project_id === h.project_id) &&
          itemBelongsToSprint(it, histIds, h.id)
      );
      const completedItems = sprintItems.filter((it) => {
        const st = String(it.status || '').toLowerCase().trim();
        return COMPLETED_STATUSES.has(st);
      });
      const sprintProj = projectList.find(
        (p: any) => p.id === (h as any).project_id || p.id === targetProjectId
      );
      h.completed_points = calculateSprintLeafPoints(completedItems, sprintProj?.settings);
    }
  }

  // 5. Filter items strictly to the target sprint (preventing multi-sprint / project-wide bleed)
  const targetSprintIdentifiers = new Set<string>(sprintResolution.identifiers);
  for (const identifier of [targetSprint.id, targetSprint.name, sprintIdOrName].filter(Boolean)) {
    targetSprintIdentifiers.add(identifier as string);
  }
  const targetSprintItems = itemList.filter(
    (it) =>
      (!targetProjectId || !it.project_id || it.project_id === targetProjectId) &&
      itemBelongsToSprint(it, targetSprintIdentifiers, targetSprint.id)
  );

  const targetProj = projectList.find(
    (p: any) => p.id === (targetSprint as any).project_id || p.id === targetProjectId
  );
  const targetMetricKey =
    targetProj?.settings?.work_metric_config?.field_key ||
    targetProj?.settings?.work_unit_field;

  // 5b. Optionally fetch sprint_events when custom window bounds are supplied
  let sprintEvents: any[] = [];
  if (options?.startDate && options?.endDate) {
    try {
      let evQuery: any = service
        .from('sprint_events')
        .select('*')
        .eq('tenant_id', tenant.id);

      if (targetSprint?.id && typeof evQuery?.eq === 'function') {
        evQuery = evQuery.eq('sprint_id', targetSprint.id);
      }

      const evRes = await evQuery;
      if (evRes?.data && Array.isArray(evRes.data)) {
        sprintEvents = evRes.data;
      }
    } catch {
      // sprint_events table may not exist in all environments or test mocks
    }
  }

  // 6. Run pure telemetry aggregation
  return computeSprintAnalytics({
    sprint: targetSprint,
    historicalSprints,
    items: targetSprintItems,
    projectScopeItems: targetProjectId ? projectScopedItems : undefined,
    events: sprintEvents,
    startDate: options?.startDate,
    endDate: options?.endDate,
    rules: metricRules,
    metricKey: targetMetricKey,
    now,
  });
}

export const PORTFOLIO_SLUGS = ['all', 'portfolio'];

export function isPortfolioSlug(slug?: string | null): boolean {
  return !!slug && PORTFOLIO_SLUGS.includes(slug.toLowerCase());
}

/**
 * Aggregates sprint health across every active project of a tenant (matching the sprint by name),
 * returning portfolio totals plus a per-project telemetry breakdown.
 */
export async function getPortfolioHealthReport(
  tenantSlug: string,
  sprintIdOrName: string,
  now?: Date | string | number
): Promise<
  PortfolioReport & {
    sprintId: string;
    sprintName: string;
    isPartial: boolean;
    failedProjects: Array<{ projectId: string; projectSlug: string; projectName: string; error: string }>;
  }
> {
  let tenantQuery: any = supabaseAdmin.from('tenants').select('id, slug').eq('slug', tenantSlug);
  if (typeof tenantQuery.is === 'function') tenantQuery = tenantQuery.is('deleted_at', null);
  const { data: tenant, error: tenantErr } = await tenantQuery.maybeSingle();
  if (tenantErr || !tenant) {
    throw new Error(`Workspace "@${tenantSlug}" not found: ${tenantErr?.message || 'tenant null'}`);
  }

  let projQuery: any = supabaseAdmin
    .from('projects')
    .select('id, name, slug, settings')
    .eq('tenant_id', tenant.id);
  if (typeof projQuery.is === 'function') projQuery = projQuery.is('deleted_at', null);
  const { data: projects, error: projectsErr } = await projQuery;
  if (projectsErr) throw new Error(`Failed to load portfolio projects: ${projectsErr.message}`);
  const projectList: any[] = projects || [];

  // Resolve a canonical sprint name so it can be matched across projects
  let sprintName = sprintIdOrName;
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sprintIdOrName);
  let resolved: string | null = null;
  if (isUuid) {
    try {
      const { data: row } = await supabaseAdmin
        .from('sprints')
        .select('name')
        .eq('tenant_id', tenant.id)
        .eq('id', sprintIdOrName)
        .maybeSingle();
      resolved = (row as any)?.name || null;
    } catch {
      // sprints table may be unavailable
    }
  }
  // Legacy (non-UUID) settings IDs and UUIDs missing from the sprints table resolve via project settings
  if (!resolved) {
    for (const p of projectList) {
      const found = (p.settings?.sprint_settings?.sprints || []).find(
        (s: SprintDefinition) => s.id === sprintIdOrName
      );
      if (found) {
        resolved = found.name;
        break;
      }
    }
  }
  if (resolved) sprintName = resolved;

  // Track which projects actually participate in this sprint
  const participatingProjectIds = new Set<string>();
  try {
    const sprintRowsQuery: any = supabaseAdmin
      .from('sprints')
      .select('project_id, name, id')
      .eq('tenant_id', tenant.id);
    const { data: dbSprints } = await sprintRowsQuery;
    if (dbSprints && Array.isArray(dbSprints)) {
      for (const s of dbSprints) {
        if (s.project_id && (s.name === sprintName || s.id === sprintIdOrName)) {
          participatingProjectIds.add(s.project_id);
        }
      }
    }
  } catch {
    // Sprints table query fallback
  }

  for (const p of projectList) {
    const hasInSettings = (p.settings?.sprint_settings?.sprints || []).some(
      (s: SprintDefinition) => s.name === sprintName || s.id === sprintIdOrName
    );
    if (hasInSettings) {
      participatingProjectIds.add(p.id);
    }
  }

  const failedProjects: Array<{ projectId: string; projectSlug: string; projectName: string; error: string }> = [];
  const entries = await Promise.all(
    projectList.map(async (p: any) => {
      try {
        const report = await getSprintHealthReport(tenantSlug, sprintName, p.id, now);
        const hasSprintActivity =
          (report.currentSprintPoints || 0) > 0 ||
          (report.completedPoints || 0) > 0 ||
          (report.committedPoints || 0) > 0 ||
          (report.pointsAddedMidSprint || 0) > 0;
        const participates = participatingProjectIds.has(p.id) || hasSprintActivity;
        if (!participates) {
          // Zero trailing velocity for non-participating projects so historical velocity does not inflate portfolio forecast
          report.rollingVelocity = 0;
          report.rollingVelocity3Sprint = 0;
          report.historicalSprints = [];
        }
        return { projectId: p.id, projectSlug: p.slug, projectName: p.name, report };
      } catch (err: any) {
        failedProjects.push({
          projectId: p.id,
          projectSlug: p.slug,
          projectName: p.name,
          error: err?.message || 'Failed to load project telemetry',
        });
        return null;
      }
    })
  );

  const valid = entries.filter((e): e is NonNullable<typeof e> => e !== null);
  const aggregated = aggregatePortfolioTelemetry(sprintName, valid as any);
  // Surface incomplete rollups explicitly instead of silently shrinking totals
  return {
    ...aggregated,
    sprintId: sprintIdOrName,
    sprintName,
    isPartial: failedProjects.length > 0,
    failedProjects,
  };
}