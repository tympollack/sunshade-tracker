import { randomUUID } from 'node:crypto';
import { supabaseAdmin } from '@/lib/db';
import {
  getWorkMetricConfig,
  type Project,
  type ProjectSettings,
  type SprintDefinition,
  type WorkItem,
} from '@/types/tracker';
import {
  getItemWorkMetric,
  isItemCompletedInSettings,
} from '@/lib/sprint-utils';
import { ProposedActionBatchSchema } from './schemas';
import {
  isProjectAssistantEnabled,
  type PortfolioRegistryEntry,
  type ProposedActionBatch,
} from './types';

export interface AssistantToolContext {
  tenantId: string;
  activeProjectSlug: string;
  projectsBySlug?: Map<string, Project>;
}

export interface AssistantToolExecutionResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  proposal?: ProposedActionBatch;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_QUERY_LIMIT = 200;
const DEFAULT_QUERY_LIMIT = 50;

function stripAgentPrompt(metadata: Record<string, any> | null | undefined): Record<string, any> {
  if (!metadata || typeof metadata !== 'object') return {};
  const clone: Record<string, any> = {};
  for (const [k, v] of Object.entries(metadata)) {
    if (k === 'agent_prompt') continue;
    clone[k] = v;
  }
  return clone;
}

async function fetchActiveProjects(tenantId: string): Promise<Project[]> {
  let query: any = supabaseAdmin
    .from('projects')
    .select('id, tenant_id, app_id, name, slug, description, settings, order_index, created_at, updated_at, deleted_at')
    .eq('tenant_id', tenantId);

  if (typeof query.is === 'function') {
    query = query.is('deleted_at', null);
  }
  if (typeof query.order === 'function') {
    query = query.order('order_index', { ascending: true });
  }

  const { data, error } = await query;
  if (error) {
    throw new Error(`Failed to load workspace projects: ${error.message ?? error}`);
  }
  const all = Array.isArray(data) ? (data as Project[]) : [];
  // Exclude projects where the assistant is explicitly disabled
  return all.filter((p) => isProjectAssistantEnabled(p.settings));
}

async function fetchActiveSprintsForTenant(
  tenantId: string,
  projectId?: string
): Promise<SprintDefinition[]> {
  try {
    let query: any = supabaseAdmin
      .from('sprints')
      .select('id, project_id, name, goal, status, is_active, started_at, ends_at, committed_points, metadata, deleted_at')
      .eq('tenant_id', tenantId);

    if (projectId && typeof query.eq === 'function') {
      query = query.eq('project_id', projectId);
    }
    if (typeof query.is === 'function') {
      query = query.is('deleted_at', null);
    }

    const { data, error } = await query;
    if (error || !Array.isArray(data)) {
      return [];
    }

    return data.map((row: any) => ({
      id: String(row.id),
      project_id: row.project_id ?? null,
      name: String(row.name),
      goal: row.goal ?? null,
      status: row.status ?? 'planned',
      is_active: Boolean(row.is_active),
      started_at: row.started_at ?? null,
      ends_at: row.ends_at ?? null,
      start_date: row.started_at ?? null,
      end_date: row.ends_at ?? null,
      committed_points: Number(row.committed_points ?? 0),
      metadata: row.metadata ?? {},
    }));
  } catch {
    return [];
  }
}

export async function loadPortfolioRegistry(
  tenantId: string,
  preloadedProjects?: Project[]
): Promise<PortfolioRegistryEntry[]> {
  const projects = preloadedProjects ?? (await fetchActiveProjects(tenantId));
  if (projects.length === 0) return [];

  const sprints = await fetchActiveSprintsForTenant(tenantId);

  let itemsQuery: any = supabaseAdmin
    .from('work_items')
    .select('project_id, status')
    .eq('tenant_id', tenantId);

  if (typeof itemsQuery.is === 'function') {
    itemsQuery = itemsQuery.is('deleted_at', null);
  }

  const { data: itemRows, error: itemsErr } = await itemsQuery;
  const rows = !itemsErr && Array.isArray(itemRows) ? itemRows : [];

  return projects.map((project) => {
    const settings = (project.settings ?? {}) as ProjectSettings;
    const metricConfig = getWorkMetricConfig(settings);
    const projectSprints = sprints.filter(
      (s) => !s.project_id || s.project_id === project.id
    );
    const settingsSprints = Array.isArray(settings?.sprint_settings?.sprints)
      ? settings.sprint_settings!.sprints!
      : [];

    const mergedSprints = new Map<string, SprintDefinition>();
    for (const s of settingsSprints) {
      if (s?.name) mergedSprints.set(String(s.name).toLowerCase(), s);
    }
    for (const s of projectSprints) {
      mergedSprints.set(String(s.name).toLowerCase(), s);
    }

    const activeSprints: PortfolioRegistryEntry['active_sprints'] = [];
    const plannedSprints: PortfolioRegistryEntry['planned_sprints'] = [];
    for (const s of mergedSprints.values()) {
      if (s.status === 'active' || s.is_active) {
        activeSprints.push({ id: s.id, name: s.name, end_date: s.ends_at ?? s.end_date ?? null });
      } else if (s.status === 'planned') {
        plannedSprints.push({ id: s.id, name: s.name, start_date: s.started_at ?? s.start_date ?? null });
      }
    }

    const openItemCount = rows.filter(
      (row: any) =>
        row?.project_id === project.id &&
        !isItemCompletedInSettings(String(row?.status ?? ''), settings)
    ).length;

    return {
      slug: project.slug,
      name: project.name,
      statuses: (settings.statuses ?? []).map((s) => ({
        id: s.id,
        label: s.label,
        ...(s.is_completed !== undefined ? { is_completed: s.is_completed } : {}),
        ...(s.lifecycle_category ? { lifecycle_category: s.lifecycle_category } : {}),
      })),
      work_unit_field: metricConfig.field_key,
      active_sprints: activeSprints,
      planned_sprints: plannedSprints,
      open_item_count: openItemCount,
    };
  });
}

function getEffectiveItemSprintKey(item: any): string {
  if (typeof item?.metadata?.sprint === 'string' && item.metadata.sprint.trim()) {
    return item.metadata.sprint.trim();
  }
  if (typeof item?.sprint_id === 'string' && item.sprint_id.trim()) {
    return item.sprint_id.trim();
  }
  return 'unscheduled';
}

export async function executeAssistantTool(
  name: string,
  rawArgs: Record<string, unknown> | undefined,
  ctx: AssistantToolContext
): Promise<AssistantToolExecutionResult> {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};

  const getProjectsMap = async (): Promise<Map<string, Project>> => {
    if (ctx.projectsBySlug && ctx.projectsBySlug.size > 0) {
      return ctx.projectsBySlug;
    }
    const projects = await fetchActiveProjects(ctx.tenantId);
    const map = new Map<string, Project>();
    for (const p of projects) {
      map.set(p.slug, p);
    }
    return map;
  };

  try {
    switch (name) {
      case 'list_portfolio_projects': {
        const projectsMap = await getProjectsMap();
        const registry = await loadPortfolioRegistry(
          ctx.tenantId,
          Array.from(projectsMap.values())
        );
        return { ok: true, data: { projects: registry } };
      }

      case 'get_project_schema_and_sprints': {
        const targetSlug = String(args.project_slug ?? '').trim();
        if (!targetSlug) {
          return { ok: false, error: 'project_slug is required' };
        }
        const projectsMap = await getProjectsMap();
        const project = projectsMap.get(targetSlug);
        if (!project) {
          return { ok: false, error: `Project "${targetSlug}" not found in this workspace.` };
        }
        const sprints = await fetchActiveSprintsForTenant(ctx.tenantId, project.id);
        const settings = (project.settings ?? {}) as ProjectSettings;
        return {
          ok: true,
          data: {
            project_slug: project.slug,
            name: project.name,
            work_metric_config: getWorkMetricConfig(settings),
            hierarchy: settings.hierarchy ?? [],
            statuses: settings.statuses ?? [],
            custom_fields: settings.custom_fields ?? [],
            transition_guards: settings.transition_guards ?? [],
            governance: settings.governance ?? {
              metric_rules: settings.metric_rules ?? settings.sprint_metrics ?? null,
              sprint_settings: settings.sprint_settings ?? null,
              wip_limit: settings.wip_limit ?? null,
              default_sprint_cadence: settings.default_sprint_cadence ?? null,
            },
            sprints,
          },
        };
      }

      case 'query_work_items': {
        const projectsMap = await getProjectsMap();
        const projectById = new Map<string, Project>();
        for (const p of projectsMap.values()) {
          projectById.set(p.id, p);
        }

        const requestedSlug =
          typeof args.project_slug === 'string' ? args.project_slug.trim() : ctx.activeProjectSlug;
        const requestedSlugs = Array.isArray(args.project_slugs)
          ? args.project_slugs.map((s) => String(s).trim()).filter(Boolean)
          : [];

        let targetProjectIds: string[] | null = null;
        if (requestedSlugs.length > 0) {
          const matched: string[] = [];
          for (const slug of requestedSlugs) {
            const p = projectsMap.get(slug);
            if (p) matched.push(p.id);
          }
          if (matched.length === 0) {
            return { ok: true, data: { items: [], total: 0 } };
          }
          targetProjectIds = matched;
        } else if (requestedSlug && requestedSlug !== 'portfolio') {
          const p = projectsMap.get(requestedSlug);
          if (!p) {
            return { ok: false, error: `Project "${requestedSlug}" not found in this workspace.` };
          }
          targetProjectIds = [p.id];
        }

        const limitRaw = typeof args.limit === 'number' ? args.limit : DEFAULT_QUERY_LIMIT;
        const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, Math.floor(limitRaw)));

        let query: any = supabaseAdmin
          .from('work_items')
          .select(
            'id, project_id, parent_id, sprint_id, external_ref_id, item_type, status, title, assignee, order_index, updated_at, metadata'
          )
          .eq('tenant_id', ctx.tenantId);

        if (typeof query.is === 'function') {
          query = query.is('deleted_at', null);
        }
        if (targetProjectIds && targetProjectIds.length === 1 && typeof query.eq === 'function') {
          query = query.eq('project_id', targetProjectIds[0]);
        } else if (targetProjectIds && targetProjectIds.length > 1 && typeof query.in === 'function') {
          query = query.in('project_id', targetProjectIds);
        } else if (!targetProjectIds && projectsMap.size > 0 && typeof query.in === 'function') {
          // Scope portfolio queries strictly to assistant-enabled projects
          query = query.in(
            'project_id',
            Array.from(projectsMap.values()).map((p) => p.id)
          );
        }
        if (typeof args.status === 'string' && args.status.trim() && typeof query.eq === 'function') {
          query = query.eq('status', args.status.trim());
        }
        if (typeof query.order === 'function') {
          query = query.order('order_index', { ascending: true });
        }

        const { data, error } = await query;
        if (error) {
          return { ok: false, error: `Failed to query work items: ${error.message ?? error}` };
        }

        let rows: any[] = Array.isArray(data) ? data : [];

        // In-memory filter for sprint & search to handle metadata.sprint + external_ref_id cleanly
        if (typeof args.sprint === 'string' && args.sprint.trim()) {
          const sprintNeedle = args.sprint.trim().toLowerCase();
          rows = rows.filter((row) => {
            const metaSprint = String(row?.metadata?.sprint ?? '').toLowerCase();
            const sprintId = String(row?.sprint_id ?? '').toLowerCase();
            return metaSprint === sprintNeedle || sprintId === sprintNeedle;
          });
        }

        if (typeof args.search === 'string' && args.search.trim()) {
          const needle = args.search.trim().toLowerCase();
          rows = rows.filter((row) => {
            const title = String(row?.title ?? '').toLowerCase();
            const ref = String(row?.external_ref_id ?? '').toLowerCase();
            return title.includes(needle) || ref.includes(needle);
          });
        }

        const total = rows.length;
        const summaries = rows.slice(0, limit).map((row) => {
          const proj = projectById.get(row.project_id);
          return {
            id: row.id,
            project_slug: proj?.slug ?? null,
            parent_id: row.parent_id ?? null,
            sprint_id: row.sprint_id ?? null,
            sprint: row?.metadata?.sprint ?? null,
            external_ref_id: row.external_ref_id ?? null,
            item_type: row.item_type,
            status: row.status,
            title: row.title,
            assignee: row.assignee ?? null,
            updated_at: row.updated_at ?? null,
            metadata: stripAgentPrompt(row.metadata),
          };
        });

        return { ok: true, data: { items: summaries, total, returned: summaries.length } };
      }

      case 'get_item_detail': {
        const rawId = String(args.id ?? '').trim();
        if (!rawId) {
          return { ok: false, error: 'id is required' };
        }

        const projectsMap = await getProjectsMap();
        const projectById = new Map<string, Project>();
        for (const p of projectsMap.values()) {
          projectById.set(p.id, p);
        }

        let targetProjectId: string | null = null;
        if (typeof args.project_slug === 'string' && args.project_slug.trim()) {
          const p = projectsMap.get(args.project_slug.trim());
          if (!p) {
            return { ok: false, error: `Project "${args.project_slug}" not found in this workspace.` };
          }
          targetProjectId = p.id;
        }

        let query: any = supabaseAdmin
          .from('work_items')
          .select('*')
          .eq('tenant_id', ctx.tenantId);

        if (targetProjectId && typeof query.eq === 'function') {
          query = query.eq('project_id', targetProjectId);
        }
        if (UUID_REGEX.test(rawId) && typeof query.or === 'function') {
          const escaped = rawId.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
          query = query.or(`id.eq.${escaped},external_ref_id.eq.${escaped}`);
        } else if (typeof query.eq === 'function') {
          query = query.eq('external_ref_id', rawId);
        }
        if (typeof query.is === 'function') {
          query = query.is('deleted_at', null);
        }

        const res =
          typeof query.maybeSingle === 'function'
            ? await query.maybeSingle()
            : await query;
        const items = Array.isArray(res?.data) ? res.data : res?.data ? [res.data] : [];
        const item = items.find((row: any) => projectById.has(row.project_id)) ?? null;

        if (res?.error) {
          return { ok: false, error: `Failed to fetch item detail: ${res.error.message ?? res.error}` };
        }
        if (!item) {
          return { ok: false, error: `Work item "${rawId}" not found.` };
        }

        // Load direct children (lean summaries)
        let childRows: any[] = [];
        let childQuery: any = supabaseAdmin
          .from('work_items')
          .select('id, external_ref_id, item_type, status, title, assignee, metadata')
          .eq('tenant_id', ctx.tenantId)
          .eq('parent_id', item.id);
        if (typeof childQuery.is === 'function') {
          childQuery = childQuery.is('deleted_at', null);
        }
        const childRes = await childQuery;
        if (!childRes?.error && Array.isArray(childRes?.data)) {
          childRows = childRes.data.map((c: any) => ({
            ...c,
            metadata: stripAgentPrompt(c.metadata),
          }));
        }

        return {
          ok: true,
          data: {
            item: {
              ...item,
              project_slug: projectById.get(item.project_id)?.slug ?? null,
            },
            children: childRows,
          },
        };
      }

      case 'get_velocity_and_health': {
        const projectsMap = await getProjectsMap();
        const requestedSlug =
          typeof args.project_slug === 'string' && args.project_slug.trim()
            ? args.project_slug.trim()
            : ctx.activeProjectSlug;
        const isPortfolio = requestedSlug === 'portfolio';

        const targetProjects: Project[] = isPortfolio
          ? Array.from(projectsMap.values())
          : projectsMap.has(requestedSlug)
          ? [projectsMap.get(requestedSlug)!]
          : [];

        if (targetProjects.length === 0) {
          return { ok: false, error: `Project "${requestedSlug}" not found in this workspace.` };
        }

        const sprints = await fetchActiveSprintsForTenant(
          ctx.tenantId,
          isPortfolio ? undefined : targetProjects[0].id
        );

        let itemsQuery: any = supabaseAdmin
          .from('work_items')
          .select('id, project_id, status, sprint_id, item_type, metadata, updated_at')
          .eq('tenant_id', ctx.tenantId);
        if (typeof itemsQuery.is === 'function') {
          itemsQuery = itemsQuery.is('deleted_at', null);
        }
        if (!isPortfolio && typeof itemsQuery.eq === 'function') {
          itemsQuery = itemsQuery.eq('project_id', targetProjects[0].id);
        }

        const { data: itemRows, error: itemsErr } = await itemsQuery;
        if (itemsErr) {
          return { ok: false, error: `Failed to compute health metrics: ${itemsErr.message ?? itemsErr}` };
        }
        const rows: WorkItem[] = Array.isArray(itemRows) ? (itemRows as WorkItem[]) : [];

        const sprintFilter =
          typeof args.sprint === 'string' && args.sprint.trim()
            ? args.sprint.trim().toLowerCase()
            : null;

        const byProject: Record<string, any> = {};
        const openPointsByStatus: Record<string, number> = {};
        const openPointsBySprint: Record<string, number> = {};
        let totalOpenItems = 0;
        let totalOpenPoints = 0;

        for (const project of targetProjects) {
          const settings = (project.settings ?? {}) as ProjectSettings;
          const metricCfg = getWorkMetricConfig(settings);
          const projRows = rows.filter((r) => {
            if (r.project_id !== project.id) return false;
            if (!sprintFilter) return true;
            const metaSprint = String(r.metadata?.sprint ?? '').toLowerCase();
            const sprintId = String(r.sprint_id ?? '').toLowerCase();
            return metaSprint === sprintFilter || sprintId === sprintFilter;
          });

          const projStatusCounts: Record<string, number> = {};
          const projStatusPoints: Record<string, number> = {};
          const projSprintPoints: Record<string, number> = {};
          let projOpenItems = 0;
          let projOpenPoints = 0;

          for (const row of projRows) {
            const pts = getItemWorkMetric(row, metricCfg.field_key);
            const st = String(row.status || 'unknown');
            projStatusCounts[st] = (projStatusCounts[st] ?? 0) + 1;

            if (!isItemCompletedInSettings(st, settings)) {
              projOpenItems += 1;
              projOpenPoints += pts;
              totalOpenItems += 1;
              totalOpenPoints += pts;

              projStatusPoints[st] = (projStatusPoints[st] ?? 0) + pts;
              openPointsByStatus[st] = (openPointsByStatus[st] ?? 0) + pts;

              const spKey = getEffectiveItemSprintKey(row);
              projSprintPoints[spKey] = (projSprintPoints[spKey] ?? 0) + pts;
              openPointsBySprint[spKey] = (openPointsBySprint[spKey] ?? 0) + pts;
            }
          }

          // Trailing velocity from completed sprint summaries
          const projSprints = sprints.filter(
            (s) => !s.project_id || s.project_id === project.id
          );
          const completedVelocities = projSprints
            .filter((s) => s.status === 'completed' && s.metadata?.summary)
            .sort((a, b) =>
              String(b.ends_at ?? b.end_date ?? b.metadata?.summary?.closed_at ?? '').localeCompare(
                String(a.ends_at ?? a.end_date ?? a.metadata?.summary?.closed_at ?? '')
              )
            )
            .slice(0, 3)
            .map((s) =>
              Number(
                s.metadata?.summary?.completed_points ??
                  s.metadata?.summary?.velocity ??
                  0
              )
            );

          const trailingVelocity =
            completedVelocities.length > 0
              ? Number(
                  (
                    completedVelocities.reduce((sum, v) => sum + v, 0) /
                    completedVelocities.length
                  ).toFixed(2)
                )
              : null;

          byProject[project.slug] = {
            project_slug: project.slug,
            name: project.name,
            work_unit_field: metricCfg.field_key,
            unit_label: metricCfg.unit_label ?? 'pts',
            open_items: projOpenItems,
            open_points: projOpenPoints,
            status_counts: projStatusCounts,
            open_points_by_status: projStatusPoints,
            open_points_by_sprint: projSprintPoints,
            trailing_velocity: trailingVelocity,
            velocity_sample_sprints: completedVelocities.length,
          };
        }

        return {
          ok: true,
          data: {
            scope: isPortfolio ? 'portfolio' : 'project',
            total_open_items: totalOpenItems,
            total_open_points: totalOpenPoints,
            open_points_by_status: openPointsByStatus,
            open_points_by_sprint: openPointsBySprint,
            projects: byProject,
          },
        };
      }

      case 'propose_tracker_actions': {
        const parsed = ProposedActionBatchSchema.safeParse(args);
        if (!parsed.success) {
          return {
            ok: false,
            error: 'Proposal failed schema validation.',
            data: {
              validation_errors: parsed.error.issues.map((issue) => ({
                path: issue.path.join('.'),
                message: issue.message,
              })),
            },
          };
        }
        const proposal = {
          ...parsed.data,
          proposal_id:
            parsed.data.proposal_id || `prop-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        };
        return {
          ok: true,
          proposal,
          data: {
            accepted: true,
            proposal_id: proposal.proposal_id,
            summary: proposal.summary,
            counts: {
              ingest_items: proposal.ingest_items.length,
              patch_items: proposal.patch_items.length,
              archive_items: proposal.archive_items.length,
              duplicate_pairs: proposal.duplicate_pairs?.length ?? 0,
            },
            note: 'Proposal streamed to the user for explicit approval. No database writes were performed.',
          },
        };
      }

      default:
        return { ok: false, error: `Unknown tool: ${name}` };
    }
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Tool execution failed' };
  }
}
