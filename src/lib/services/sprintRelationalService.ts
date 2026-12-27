import { supabaseAdmin } from '@/lib/db';
import { SprintDefinition, HistoricalSprintSummary } from '@/types/tracker';
import { calculateSprintLeafPoints, getCompletedStatusSet, isItemCompleted } from '@/lib/sprint-utils';
import { fetchAllRows } from '@/lib/services/postgrest-pagination';

export interface CreateSprintInput {
  name: string;
  project_id?: string | null;
  goal?: string | null;
  status?: 'planned' | 'active' | 'completed' | 'unplanned';
  is_active?: boolean;
  started_at?: string | null;
  ends_at?: string | null;
  committed_points?: number;
  metadata?: Record<string, any>;
}

export interface UpdateSprintInput {
  name?: string;
  project_id?: string | null;
  goal?: string | null;
  status?: 'planned' | 'active' | 'completed' | 'unplanned';
  is_active?: boolean;
  started_at?: string | null;
  ends_at?: string | null;
  committed_points?: number;
  metadata?: Record<string, any>;
}

export interface RelationalSprintRecord {
  id: string;
  tenant_id: string;
  project_id: string | null;
  name: string;
  goal: string | null;
  status: 'planned' | 'active' | 'completed' | 'unplanned';
  is_active: boolean;
  started_at: string | null;
  ends_at: string | null;
  committed_points: number;
  metadata: Record<string, any>;
  created_at: string;
  updated_at: string;
}

export interface PortfolioSprintCandidate {
  id: string;
  name: string;
  start_date: string | null;
  end_date: string | null;
  status: 'planned' | 'active' | 'unplanned';
  goal: string | null;
  project_id: string | null;
  source_projects: string[];
  is_workspace_template: boolean;
}

export interface InheritSprintInput {
  name: string;
  start_date?: string | null;
  end_date?: string | null;
  started_at?: string | null;
  ends_at?: string | null;
  status?: 'planned' | 'active' | 'completed' | 'unplanned';
  goal?: string | null;
}

export const ALLOWED_SPRINT_STATUSES = new Set(['planned', 'active', 'completed', 'unplanned']);

export function validateSprintInput(
  input: CreateSprintInput | UpdateSprintInput,
  isPatch = false
): string | null {
  if (!isPatch || input.name !== undefined) {
    if (typeof input.name !== 'string' || !input.name.trim()) {
      return 'Field "name" must be a non-empty string';
    }
  }

  if (input.status !== undefined && input.status !== null) {
    if (!ALLOWED_SPRINT_STATUSES.has(input.status)) {
      return `Invalid status "${input.status}": must be one of planned, active, completed, unplanned`;
    }
  }

  if (input.committed_points !== undefined && input.committed_points !== null) {
    if (
      typeof input.committed_points !== 'number' ||
      isNaN(input.committed_points) ||
      input.committed_points < 0
    ) {
      return 'Field "committed_points" must be a non-negative number';
    }
  }

  if (input.is_active !== undefined && input.is_active !== null) {
    if (typeof input.is_active !== 'boolean') {
      return 'Field "is_active" must be a boolean';
    }
  }

  if (input.started_at !== undefined && input.started_at !== null) {
    if (typeof input.started_at !== 'string' || isNaN(Date.parse(input.started_at))) {
      return 'Field "started_at" must be a valid ISO date string';
    }
  }

  if (input.ends_at !== undefined && input.ends_at !== null) {
    if (typeof input.ends_at !== 'string' || isNaN(Date.parse(input.ends_at))) {
      return 'Field "ends_at" must be a valid ISO date string';
    }
  }

  if (input.project_id !== undefined && input.project_id !== null) {
    if (typeof input.project_id !== 'string') {
      return 'Field "project_id" must be a string or null';
    }
  }

  return null;
}

export class SprintRelationalService {
  /**
   * Computes a HistoricalSprintSummary from already-fetched work items and project settings.
   */
  private static buildHistoricalSummaryFromRows(
    sprint: {
      id: string;
      name: string;
      project_id?: string | null;
      committed_points?: number;
      ends_at?: string | null;
      updated_at?: string | null;
    },
    workItems: any[],
    projectSettings: any
  ): HistoricalSprintSummary {
    const matchingItems = workItems.filter((it: any) => {
      if (sprint.project_id && it.project_id && it.project_id !== sprint.project_id) {
        return false;
      }
      const meta = it.metadata;
      const metaSprint = meta?.sprint;
      const metaSprintId = meta?.sprint_id;
      // When metadata carries a sprint assignment, treat it as authoritative so items moved
      // via metadata-only writers (e.g. ingest) are not double-counted under a stale sprint_id.
      if (metaSprint || metaSprintId) {
        return metaSprint === sprint.name || metaSprintId === sprint.id;
      }
      // If metadata explicitly cleared sprint keys (moved to backlog), never match stale sprint_id.
      if (meta && ('sprint' in meta || 'sprint_id' in meta)) {
        return false;
      }
      // Fallback to relational sprint_id only when metadata omits sprint keys.
      return Boolean(it.sprint_id && it.sprint_id === sprint.id);
    });

    const completedStatusSet = getCompletedStatusSet(projectSettings?.statuses);
    const totalTasks = matchingItems.length;
    const completedItems = matchingItems.filter((it: any) =>
      isItemCompleted(it.status, completedStatusSet)
    );
    const completedTasks = completedItems.length;

    const committedPoints =
      sprint.committed_points && sprint.committed_points > 0
        ? sprint.committed_points
        : calculateSprintLeafPoints(matchingItems as any, projectSettings);

    const completedPoints = calculateSprintLeafPoints(completedItems as any, projectSettings);

    return {
      total_tasks: totalTasks,
      completed_tasks: completedTasks,
      committed_points: committedPoints,
      completed_points: completedPoints,
      velocity: completedPoints,
      closed_at: sprint.ends_at || sprint.updated_at || new Date().toISOString(),
    };
  }

  /**
   * Compute and freeze historical sprint summary into metadata.summary for completed sprints.
   */
  static async computeHistoricalSprintSummary(
    tenantId: string,
    sprint: {
      id: string;
      name: string;
      project_id?: string | null;
      committed_points?: number;
      ends_at?: string | null;
      updated_at?: string | null;
      metadata?: Record<string, any>;
    }
  ): Promise<HistoricalSprintSummary> {
    try {
      let itemsQuery: any = supabaseAdmin
        .from('work_items')
        .select('id, parent_id, external_ref_id, status, sprint_id, metadata, project_id')
        .eq('tenant_id', tenantId);

      if (typeof itemsQuery.is === 'function') {
        itemsQuery = itemsQuery.is('deleted_at', null);
      }
      if (sprint.project_id && typeof itemsQuery.eq === 'function') {
        itemsQuery = itemsQuery.eq('project_id', sprint.project_id);
      }

      const { data: sprintWorkItems, error: itemsErr } = await fetchAllRows(itemsQuery);
      if (itemsErr) {
        throw new Error(
          `Failed to load work items for historical sprint summary: ${itemsErr.message || String(itemsErr)}`
        );
      }

      let projectSettings: any = null;
      if (sprint.project_id) {
        try {
          const { data: proj } = await supabaseAdmin
            .from('projects')
            .select('settings')
            .eq('id', sprint.project_id)
            .eq('tenant_id', tenantId)
            .maybeSingle();
          projectSettings = proj?.settings;
        } catch {
          // Fallback to default schema if projects query fails
        }
      }

      return this.buildHistoricalSummaryFromRows(sprint, sprintWorkItems || [], projectSettings);
    } catch (err: any) {
      throw err instanceof Error
        ? err
        : new Error(`Failed to compute historical sprint summary: ${String(err)}`);
    }
  }

  /**
   * List sprints for a given tenant, with optional project and status filters.
   */
  static async listSprints(
    tenantId: string,
    options?: {
      projectId?: string;
      status?: string;
      isActive?: boolean;
      includeWorkspace?: boolean;
      allowBackfill?: boolean;
    }
  ): Promise<{ data: RelationalSprintRecord[] | null; error: string | null }> {
    try {
      let query = supabaseAdmin
        .from('sprints')
        .select('*')
        .eq('tenant_id', tenantId);

      if (options?.projectId) {
        if (options.includeWorkspace && typeof (query as any).or === 'function') {
          query = (query as any).or(`project_id.eq.${options.projectId},project_id.is.null`);
        } else {
          query = query.eq('project_id', options.projectId);
        }
      }
      if (options?.status) {
        query = query.eq('status', options.status);
      }
      if (options?.isActive !== undefined) {
        query = query.eq('is_active', options.isActive);
      }

      query = query.order('created_at', { ascending: false });

      const queryRes = await query;
      let data = queryRes.data;
      const error = queryRes.error;
      if (error) {
        return { data: null, error: error.message };
      }

      const hasProjectOwnedRows = Boolean(
        options?.projectId &&
          Array.isArray(data) &&
          (options.includeWorkspace
            ? data.some((row: any) => row.project_id === options.projectId)
            : data.length > 0)
      );

      if (options?.allowBackfill !== false && options?.projectId && !hasProjectOwnedRows) {
        // Backfill legacy JSON project settings sprints into tracker.sprints table ONLY if
        // the project has zero relational sprints in the database (prevents filtered reads from duplicating sprints)
        try {
          const { data: existingAny } = await supabaseAdmin
            .from('sprints')
            .select('id')
            .eq('tenant_id', tenantId)
            .eq('project_id', options.projectId)
            .limit(1);

          if (!existingAny || existingAny.length === 0) {
            const { data: proj } = await supabaseAdmin
              .from('projects')
              .select('settings')
              .eq('id', options.projectId)
              .eq('tenant_id', tenantId)
              .maybeSingle();

            const legacySprints = proj?.settings?.sprint_settings?.sprints;
            if (Array.isArray(legacySprints) && legacySprints.length > 0) {
              const toInsert = legacySprints.map((s: any) => ({
                ...(s.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s.id) ? { id: s.id } : {}),
                tenant_id: tenantId,
                project_id: options.projectId,
                name: s.name,
                goal: s.goal || null,
                status: s.status || (s.is_active ? 'active' : 'planned'),
                is_active: Boolean(s.is_active || s.status === 'active' || s.is_current),
                started_at: s.started_at || s.start_date || (s.is_active ? new Date().toISOString() : null),
                ends_at: s.ends_at || s.end_date || null,
                committed_points: Number(s.committed_points) || 0,
                metadata: s.metadata || {},
              }));

              const sprintTable = supabaseAdmin.from('sprints');
              if (typeof sprintTable.upsert === 'function') {
                await sprintTable.upsert(toInsert, { ignoreDuplicates: true });
              } else {
                await sprintTable.insert(toInsert);
              }

              // Re-run original query with caller's filter options
              let refetchQuery = supabaseAdmin
                .from('sprints')
                .select('*')
                .eq('tenant_id', tenantId);

              if (options?.projectId) {
                if (options.includeWorkspace && typeof (refetchQuery as any).or === 'function') {
                  refetchQuery = (refetchQuery as any).or(
                    `project_id.eq.${options.projectId},project_id.is.null`
                  );
                } else {
                  refetchQuery = refetchQuery.eq('project_id', options.projectId);
                }
              }
              if (options?.status) {
                refetchQuery = refetchQuery.eq('status', options.status);
              }
              if (options?.isActive !== undefined) {
                refetchQuery = refetchQuery.eq('is_active', options.isActive);
              }
              refetchQuery = refetchQuery.order('created_at', { ascending: false });

              const { data: refetchedData } = await refetchQuery;
              data = refetchedData || [];
            }
          }
        } catch {
          // Gracefully continue if backfill fails
        }
      }

      const sprintRecords = ((data || []) as RelationalSprintRecord[]);
      const missingSummaryRecords = sprintRecords.filter(
        (record) => record.status === 'completed' && !record.metadata?.summary
      );

      if (missingSummaryRecords.length > 0) {
        // Batch-fetch work items and project settings once instead of N+1 sequential queries
        const uniqueProjectIds = Array.from(
          new Set(
            missingSummaryRecords
              .map((r) => r.project_id)
              .filter((id): id is string => Boolean(id))
          )
        );
        const allScopedToProjects = missingSummaryRecords.every((r) => Boolean(r.project_id));

        const fetchBatchWorkItems = async (): Promise<{ data: any[]; ok: boolean }> => {
          try {
            let itemsQuery: any = supabaseAdmin
              .from('work_items')
              .select('id, parent_id, external_ref_id, status, sprint_id, metadata, project_id')
              .eq('tenant_id', tenantId);
            if (typeof itemsQuery.is === 'function') {
              itemsQuery = itemsQuery.is('deleted_at', null);
            }
            if (allScopedToProjects && uniqueProjectIds.length === 1 && typeof itemsQuery.eq === 'function') {
              itemsQuery = itemsQuery.eq('project_id', uniqueProjectIds[0]);
            } else if (allScopedToProjects && uniqueProjectIds.length > 1 && typeof itemsQuery.in === 'function') {
              itemsQuery = itemsQuery.in('project_id', uniqueProjectIds);
            }
            if (typeof itemsQuery.order === 'function') {
              itemsQuery = itemsQuery.order('id', { ascending: true });
            }
            const { data: rows, error: rowsErr } = await fetchAllRows(itemsQuery);
            if (rowsErr) return { data: [], ok: false };
            return { data: rows || [], ok: true };
          } catch {
            return { data: [], ok: false };
          }
        };

        const fetchBatchProjectSettings = async (): Promise<{ map: Map<string, any>; ok: boolean }> => {
          const settingsMap = new Map<string, any>();
          if (uniqueProjectIds.length === 0) return { map: settingsMap, ok: true };
          try {
            let projQuery: any = supabaseAdmin
              .from('projects')
              .select('id, settings')
              .eq('tenant_id', tenantId);
            if (typeof projQuery.in === 'function') {
              projQuery = projQuery.in('id', uniqueProjectIds);
            }
            const { data: projRows, error: projErr } = await projQuery;
            if (projErr || !Array.isArray(projRows)) {
              return { map: settingsMap, ok: false };
            }
            for (const p of projRows) {
              if (p?.id) settingsMap.set(p.id, p.settings);
            }
            return { map: settingsMap, ok: true };
          } catch {
            // Non-fatal for display; callers skip persisting summaries when ok is false
            return { map: settingsMap, ok: false };
          }
        };

        const [batchItemsResult, projectSettingsResult] = await Promise.all([
          fetchBatchWorkItems(),
          fetchBatchProjectSettings(),
        ]);

        const persistTasks: Promise<unknown>[] = [];
        if (batchItemsResult.ok) {
          for (const record of missingSummaryRecords) {
            const hasAuthoritativeSettings =
              !record.project_id ||
              (projectSettingsResult.ok && projectSettingsResult.map.has(record.project_id));
            const projectSettings = record.project_id
              ? projectSettingsResult.map.get(record.project_id)
              : null;
            const summary = this.buildHistoricalSummaryFromRows(
              record,
              batchItemsResult.data,
              projectSettings
            );
            const nextMetadata = { ...(record.metadata || {}), summary };
            record.metadata = nextMetadata;

            // Only persist summary when all required inputs were fetched cleanly and we have
            // an optimistic concurrency token (updated_at) so concurrent sprint edits are never clobbered.
            if (
              options?.allowBackfill !== false &&
              hasAuthoritativeSettings &&
              Boolean(record.updated_at)
            ) {
              try {
                const sprintTable = supabaseAdmin.from('sprints');
                if (sprintTable && typeof sprintTable.update === 'function') {
                  let updChain: any = sprintTable
                    .update({ metadata: nextMetadata })
                    .eq('tenant_id', tenantId)
                    .eq('id', record.id);
                  if (typeof updChain?.eq === 'function') {
                    updChain = updChain
                      .eq('status', 'completed')
                      .eq('updated_at', record.updated_at);
                  }
                  if (typeof updChain?.is === 'function') {
                    updChain = updChain.is('metadata->summary', null);
                  }
                  if (updChain && typeof updChain.then === 'function') {
                    // Compatibility fallback: summary persistence is an opportunistic read-through
                    // cache backfill; tolerating write errors keeps GET /api/v1/sprints succeeding.
                    persistTasks.push(
                      Promise.resolve(updChain)
                        .then((res: any) => {
                          if (res?.error) {
                            console.warn(`Failed to persist summary for sprint ${record.id}:`, res.error.message);
                          }
                        })
                        .catch(() => {
                          // Non-fatal in test doubles or transient DB errors
                        })
                    );
                  }
                }
              } catch {
                // Compatibility fallback for unit test doubles without update()
              }
            }
          }
        }
        if (persistTasks.length > 0) {
          await Promise.allSettled(persistTasks);
        }
      }

      return { data: sprintRecords, error: null };
    } catch (err: any) {
      return { data: null, error: err.message || 'Failed to list sprints' };
    }
  }

  /**
   * Get single sprint by ID for a tenant.
   */
  static async getSprintById(
    tenantId: string,
    sprintId: string
  ): Promise<{ data: RelationalSprintRecord | null; error: string | null }> {
    try {
      const { data, error } = await supabaseAdmin
        .from('sprints')
        .select('*')
        .eq('tenant_id', tenantId)
        .eq('id', sprintId)
        .maybeSingle();

      if (error) {
        return { data: null, error: error.message };
      }
      if (!data) {
        return { data: null, error: 'Sprint not found' };
      }

      const sprintRecord = data as RelationalSprintRecord;
      if (sprintRecord.status === 'completed' && !sprintRecord.metadata?.summary) {
        try {
          const summary = await this.computeHistoricalSprintSummary(tenantId, sprintRecord);
          sprintRecord.metadata = { ...(sprintRecord.metadata || {}), summary };
        } catch {
          // Non-fatal on read-only lookup: leave metadata.summary unset so callers
          // still enforce completed-sprint locks and future reads retry cleanly.
        }
      }

      return { data: sprintRecord, error: null };
    } catch (err: any) {
      return { data: null, error: err.message || 'Failed to get sprint' };
    }
  }

  /**
   * Create a new sprint in tracker.sprints, synchronizing committed points with work items.
   */
  static async createSprint(
    tenantId: string,
    input: CreateSprintInput
  ): Promise<{ data: RelationalSprintRecord | null; error: string | null }> {
    try {
      const validationError = validateSprintInput(input, false);
      if (validationError) {
        return { data: null, error: validationError };
      }

      if (!input.name || !input.name.trim()) {
        return { data: null, error: 'Sprint name is required' };
      }

      if (input.project_id) {
        const { data: proj, error: projErr } = await supabaseAdmin
          .from('projects')
          .select('id')
          .eq('id', input.project_id)
          .eq('tenant_id', tenantId)
          .maybeSingle();

        if (projErr || !proj) {
          return { data: null, error: 'Project does not exist or does not belong to this tenant' };
        }
      }

      const trimmedName = input.name.trim();

      // If active, deactivate other sprints for the project/tenant if desired
      const isActive = input.is_active ?? (input.status === 'active');
      const status = input.status ?? (isActive ? 'active' : 'planned');
      const startedAt = input.started_at ?? (isActive ? new Date().toISOString() : null);

      let committedPoints = input.committed_points ?? 0;
      if (committedPoints === 0) {
        // Compute current committed points from work items assigned to this sprint name
        let itemsQuery = supabaseAdmin
          .from('work_items')
          .select('metadata, project_id')
          .eq('tenant_id', tenantId)
          .is('deleted_at', null);

        if (input.project_id) {
          itemsQuery = itemsQuery.eq('project_id', input.project_id);
        }

        const { data: items } = await itemsQuery;

        if (items) {
          committedPoints = items
            .filter((i: any) => i.metadata?.sprint === trimmedName)
            .reduce((sum: number, i: any) => {
              const pts = Number(i.metadata?.story_points ?? i.metadata?.points ?? 0) || 0;
              return sum + pts;
            }, 0);
        }
      }

      const payload = {
        tenant_id: tenantId,
        project_id: input.project_id || null,
        name: trimmedName,
        goal: input.goal || null,
        status,
        is_active: isActive,
        started_at: startedAt,
        ends_at: input.ends_at || null,
        committed_points: committedPoints,
        metadata: input.metadata || {},
      };

      const { data, error } = await supabaseAdmin
        .from('sprints')
        .insert(payload)
        .select()
        .single();

      if (error) {
        return { data: null, error: error.message };
      }

      return { data: data as RelationalSprintRecord, error: null };
    } catch (err: any) {
      return { data: null, error: err.message || 'Failed to create sprint' };
    }
  }

  /**
   * Update an existing sprint, synchronizing renamed sprints with work item metadata.
   */
  static async updateSprint(
    tenantId: string,
    sprintId: string,
    updates: UpdateSprintInput
  ): Promise<{ data: RelationalSprintRecord | null; error: string | null }> {
    try {
      const validationError = validateSprintInput(updates, true);
      if (validationError) {
        return { data: null, error: validationError };
      }

      // 1. Fetch current sprint
      const { data: currentSprint, error: fetchErr } = await this.getSprintById(tenantId, sprintId);
      if (fetchErr || !currentSprint) {
        return { data: null, error: fetchErr || 'Sprint not found' };
      }

      // SEC: Protect completed sprint items - completed sprints cannot be renamed
      if (
        currentSprint.status === 'completed' &&
        updates.name !== undefined &&
        updates.name.trim() !== currentSprint.name
      ) {
        return {
          data: null,
          error: 'Cannot rename a completed sprint: items in completed sprints are locked and immutable',
        };
      }

      const updatePayload: Record<string, any> = {};

      if (updates.name !== undefined) {
        const trimmed = updates.name.trim();
        if (!trimmed) {
          return { data: null, error: 'Sprint name cannot be empty' };
        }
        updatePayload.name = trimmed;
      }

      if (updates.goal !== undefined) updatePayload.goal = updates.goal;
      if (updates.project_id !== undefined) {
        if (updates.project_id !== null) {
          const { data: proj, error: projErr } = await supabaseAdmin
            .from('projects')
            .select('id')
            .eq('id', updates.project_id)
            .eq('tenant_id', tenantId)
            .maybeSingle();

          if (projErr || !proj) {
            return { data: null, error: 'Project does not exist or does not belong to this tenant' };
          }
        }
        updatePayload.project_id = updates.project_id;
      }
      if (updates.started_at !== undefined) updatePayload.started_at = updates.started_at;
      if (updates.ends_at !== undefined) updatePayload.ends_at = updates.ends_at;
      if (updates.committed_points !== undefined) updatePayload.committed_points = updates.committed_points;
      if (updates.metadata !== undefined) updatePayload.metadata = updates.metadata;

      if (updates.status !== undefined) {
        updatePayload.status = updates.status;
        if (updates.status === 'active') {
          updatePayload.is_active = true;
          if (!currentSprint.started_at && !updates.started_at) {
            updatePayload.started_at = new Date().toISOString();
          }
        } else if (updates.status === 'completed' || updates.status === 'planned' || updates.status === 'unplanned') {
          if (updates.is_active === undefined) {
            updatePayload.is_active = false;
          }
          if (updates.status === 'completed') {
            if (!currentSprint.ends_at && !updates.ends_at) {
              updatePayload.ends_at = new Date().toISOString();
            }
            // Freeze historical sprint aggregates into metadata.summary
            const summary = await this.computeHistoricalSprintSummary(tenantId, {
              id: currentSprint.id,
              name: updates.name ? updates.name.trim() : currentSprint.name,
              project_id: currentSprint.project_id,
              committed_points: updates.committed_points !== undefined ? updates.committed_points : currentSprint.committed_points,
              ends_at: updatePayload.ends_at || currentSprint.ends_at,
              metadata: updates.metadata !== undefined ? updates.metadata : currentSprint.metadata,
            });
            const baseMeta = updates.metadata !== undefined ? updates.metadata : (currentSprint.metadata || {});
            updatePayload.metadata = {
              ...baseMeta,
              summary,
            };
          }
        }
      }

      if (updates.is_active !== undefined) {
        updatePayload.is_active = updates.is_active;
        if (updates.is_active && !updatePayload.status) {
          updatePayload.status = 'active';
        } else if (!updates.is_active && updatePayload.status === 'active') {
          updatePayload.status = 'planned';
        }
      }

      // 2. Synchronization: If sprint name changed OR project moved, update assigned work items
      const isRenaming = Boolean(updatePayload.name && updatePayload.name !== currentSprint.name);
      const isMovingProject = Boolean(
        updatePayload.project_id !== undefined &&
        updatePayload.project_id !== currentSprint.project_id
      );

      const rolledBackItems: Array<{ id: string; origPayload: Record<string, any> }> = [];

      if (isRenaming || isMovingProject) {
        const oldName = currentSprint.name;
        const newName = isRenaming ? (updatePayload.name as string) : currentSprint.name;

        // Query work items belonging to the source project where items currently live
        let itemsQuery = supabaseAdmin
          .from('work_items')
          .select('id, metadata, project_id, sprint_id')
          .eq('tenant_id', tenantId)
          .is('deleted_at', null);

        const sourceProjectId = currentSprint.project_id;
        if (sourceProjectId) {
          itemsQuery = itemsQuery.eq('project_id', sourceProjectId);
        }

        const { data: itemsToSync, error: itemsFetchErr } = await itemsQuery;
        if (itemsFetchErr) {
          console.error('Failed to fetch items for sprint sync:', itemsFetchErr);
          return { data: null, error: `Failed to fetch work items for sprint synchronization: ${itemsFetchErr.message}` };
        } else if (itemsToSync && itemsToSync.length > 0) {
          const matching = itemsToSync.filter((i: any) => {
            if (!sourceProjectId && i.sprint_id && i.sprint_id !== sprintId) {
              return false;
            }
            return (
              i.metadata?.sprint === oldName ||
              (isRenaming && i.metadata?.sprint === newName)
            );
          });

          for (const item of matching) {
            const origPayload: Record<string, any> = {
              metadata: item.metadata,
              project_id: item.project_id,
            };

            const itemUpdatePayload: Record<string, any> = {};
            if (isRenaming) {
              itemUpdatePayload.metadata = { ...(item.metadata || {}), sprint: newName };
            }
            if (isMovingProject) {
              itemUpdatePayload.project_id = updatePayload.project_id;
            }

            const { error: syncErr } = await supabaseAdmin
              .from('work_items')
              .update(itemUpdatePayload)
              .eq('id', item.id);

            if (syncErr) {
              console.error(`Failed to update item ${item.id} for sprint sync:`, syncErr);
              // Rollback previously updated items
              for (const rolled of rolledBackItems) {
                await supabaseAdmin
                  .from('work_items')
                  .update(rolled.origPayload)
                  .eq('id', rolled.id);
              }
              return { data: null, error: `Failed to update work item ${item.id} for sprint synchronization: ${syncErr.message}` };
            }

            rolledBackItems.push({ id: item.id, origPayload });
          }
        }
      }

      // 3. Perform sprint entity update
      const { data: updated, error: updateErr } = await supabaseAdmin
        .from('sprints')
        .update(updatePayload)
        .eq('tenant_id', tenantId)
        .eq('id', sprintId)
        .select()
        .single();

      if (updateErr) {
        // Rollback any items updated during sync
        for (const rolled of rolledBackItems) {
          await supabaseAdmin
            .from('work_items')
            .update(rolled.origPayload)
            .eq('id', rolled.id);
        }
        return { data: null, error: updateErr.message };
      }

      return { data: updated as RelationalSprintRecord, error: null };
    } catch (err: any) {
      return { data: null, error: err.message || 'Failed to update sprint' };
    }
  }

  /**
   * Delete a sprint entity and disassociate work items.
   */
  static async deleteSprint(
    tenantId: string,
    sprintId: string
  ): Promise<{ success: boolean; error: string | null }> {
    try {
      const { data: currentSprint, error: fetchErr } = await this.getSprintById(tenantId, sprintId);
      if (fetchErr || !currentSprint) {
        return { success: false, error: fetchErr || 'Sprint not found' };
      }

      // SEC: Protect completed sprint items - completed sprints cannot be deleted
      if (currentSprint.status === 'completed') {
        return {
          success: false,
          error: 'Cannot delete a completed sprint: items in completed sprints are locked and immutable',
        };
      }

      // 1. Disassociate items that were in this sprint BEFORE deleting the sprint
      const sprintName = currentSprint.name;
      let itemsQuery = supabaseAdmin
        .from('work_items')
        .select('id, metadata, project_id')
        .eq('tenant_id', tenantId)
        .is('deleted_at', null);

      if (currentSprint.project_id) {
        itemsQuery = itemsQuery.eq('project_id', currentSprint.project_id);
      }

      const { data: items, error: itemsFetchErr } = await itemsQuery;
      if (itemsFetchErr) {
        console.error('Failed to fetch items for sprint deletion sync:', itemsFetchErr);
        return { success: false, error: `Failed to fetch work items for sprint deletion: ${itemsFetchErr.message}` };
      }

      const matching = items ? items.filter((i: any) => i.metadata?.sprint === sprintName) : [];
      const rolledBackItems: Array<{ id: string; origMetadata: Record<string, any> }> = [];

      for (const item of matching) {
        const nextMeta = { ...(item.metadata || {}) };
        delete nextMeta.sprint;
        delete nextMeta.sprint_id;
        const { error: syncErr } = await supabaseAdmin
          .from('work_items')
          .update({ metadata: nextMeta })
          .eq('id', item.id);

        if (syncErr) {
          console.error(`Failed to disassociate sprint from item ${item.id}:`, syncErr);
          // Rollback any items that were detached before this failure
          for (const rolled of rolledBackItems) {
            await supabaseAdmin
              .from('work_items')
              .update({ metadata: rolled.origMetadata })
              .eq('id', rolled.id);
          }
          return { success: false, error: `Failed to disassociate sprint from item ${item.id}: ${syncErr.message}` };
        }

        rolledBackItems.push({ id: item.id, origMetadata: item.metadata });
      }

      // 2. Delete the sprint row from database
      const { error: deleteErr } = await supabaseAdmin
        .from('sprints')
        .delete()
        .eq('tenant_id', tenantId)
        .eq('id', sprintId);

      if (deleteErr) {
        // Rollback all detached items if sprint deletion fails
        for (const rolled of rolledBackItems) {
          await supabaseAdmin
            .from('work_items')
            .update({ metadata: rolled.origMetadata })
            .eq('id', rolled.id);
        }
        return { success: false, error: deleteErr.message };
      }

      return { success: true, error: null };
    } catch (err: any) {
      return { success: false, error: err.message || 'Failed to delete sprint' };
    }
  }

  /**
   * Lists distinct non-completed sprints across the tenant (both workspace-wide templates
   * with project_id IS NULL and project-scoped sprints), excluding sprints already present
   * in `options.excludeProjectId`.
   */
  static async listPortfolioSprints(
    tenantId: string,
    options?: { excludeProjectId?: string | null }
  ): Promise<{ data: PortfolioSprintCandidate[] | null; error: string | null }> {
    try {
      const { data: dbSprints, error: sprintsErr } = await supabaseAdmin
        .from('sprints')
        .select('*')
        .eq('tenant_id', tenantId)
        .order('created_at', { ascending: false });

      if (sprintsErr) {
        return { data: null, error: sprintsErr.message };
      }

      let projectsList: any[] = [];
      let projectsLoaded = false;
      let projQuery: any = supabaseAdmin
        .from('projects')
        .select('id, name, slug, settings, deleted_at')
        .eq('tenant_id', tenantId);
      if (typeof projQuery.is === 'function') {
        projQuery = projQuery.is('deleted_at', null);
      }
      const { data: projs, error: projErr } = await projQuery;
      if (projErr) {
        return { data: null, error: projErr.message };
      }
      if (Array.isArray(projs)) {
        projectsLoaded = true;
        projectsList = projs.filter((p: any) => p && !p.deleted_at);
      }

      const activeProjectIds = new Set<string>();
      const projectNameById = new Map<string, string>();
      const existingNamesInTarget = new Set<string>();
      for (const proj of projectsList) {
        if (!proj?.id) continue;
        activeProjectIds.add(proj.id);
        projectNameById.set(proj.id, proj.name || proj.slug || proj.id);
        if (options?.excludeProjectId && proj.id === options.excludeProjectId) {
          const settingsSprints = proj.settings?.sprint_settings?.sprints;
          if (Array.isArray(settingsSprints)) {
            for (const s of settingsSprints) {
              if (s?.name && typeof s.name === 'string') {
                existingNamesInTarget.add(s.name.trim());
              }
            }
          }
        }
      }

      const allRecords: any[] = Array.isArray(dbSprints) ? [...dbSprints] : [];
      if (options?.excludeProjectId) {
        for (const row of allRecords) {
          if (row?.project_id === options.excludeProjectId && typeof row?.name === 'string') {
            existingNamesInTarget.add(row.name.trim());
          }
        }
      }

      // Also include non-completed sprints defined only in project settings
      for (const proj of projectsList) {
        const settingsSprints = proj?.settings?.sprint_settings?.sprints;
        if (!Array.isArray(settingsSprints)) continue;
        for (const s of settingsSprints) {
          if (!s?.name || typeof s.name !== 'string') continue;
          allRecords.push({
            id: s.id || `settings:${proj.id}:${s.name.trim()}`,
            project_id: s.project_id !== undefined ? s.project_id : proj.id,
            name: s.name,
            goal: s.goal || null,
            status: s.status || (s.is_active || s.is_current ? 'active' : 'planned'),
            is_active: Boolean(s.is_active || s.status === 'active' || s.is_current),
            started_at: s.start_date || s.started_at || null,
            ends_at: s.end_date || s.ends_at || null,
          });
        }
      }

      const candidateMap = new Map<string, PortfolioSprintCandidate>();

      const normalizeDate = (val: any): string | null => {
        if (!val || typeof val !== 'string') return null;
        const trimmed = val.trim();
        if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return null;
        const dateOnly = trimmed.slice(0, 10);
        const [y, m, d] = dateOnly.split('-').map(Number);
        const dt = new Date(Date.UTC(y, m - 1, d));
        if (
          isNaN(dt.getTime()) ||
          dt.getUTCFullYear() !== y ||
          dt.getUTCMonth() !== m - 1 ||
          dt.getUTCDate() !== d
        ) {
          return null;
        }
        return dateOnly;
      };

      const scoreCandidate = (rec: any): number => {
        let score = 0;
        if (!rec.project_id) score += 100; // Prefer workspace-wide canonical template
        if (rec.status === 'active' || rec.is_active) score += 20;
        if (rec.started_at || rec.start_date) score += 5;
        if (rec.ends_at || rec.end_date) score += 5;
        if (rec.goal) score += 2;
        return score;
      };

      for (const rec of allRecords) {
        if (!rec?.name || typeof rec.name !== 'string') continue;
        if (rec.deleted_at) continue;
        if (rec.project_id && projectsLoaded && !activeProjectIds.has(rec.project_id)) {
          continue;
        }
        const trimmedName = rec.name.trim();
        if (!trimmedName) continue;

        const rawStatus = String(rec.status || '').toLowerCase().trim();
        if (rawStatus === 'completed') continue;
        if (existingNamesInTarget.has(trimmedName)) continue;

        const normalizedStatus: 'planned' | 'active' | 'unplanned' =
          rawStatus === 'active' || rec.is_active
            ? 'active'
            : rawStatus === 'unplanned'
            ? 'unplanned'
            : 'planned';

        const sourceLabel = rec.project_id
          ? projectNameById.get(rec.project_id) || rec.project_id
          : 'Workspace Template';

        const startDate = normalizeDate(rec.started_at || rec.start_date);
        const endDate = normalizeDate(rec.ends_at || rec.end_date);
        const goal = typeof rec.goal === 'string' && rec.goal.trim() ? rec.goal.trim() : null;

        const existing = candidateMap.get(trimmedName);
        if (!existing) {
          candidateMap.set(trimmedName, {
            id: String(rec.id || trimmedName),
            name: trimmedName,
            start_date: startDate,
            end_date: endDate,
            status: normalizedStatus,
            goal,
            project_id: rec.project_id || null,
            source_projects: [sourceLabel],
            is_workspace_template: !rec.project_id,
            _score: scoreCandidate(rec),
          } as any);
        } else {
          if (!existing.source_projects.includes(sourceLabel)) {
            existing.source_projects.push(sourceLabel);
          }
          if (!rec.project_id) {
            existing.is_workspace_template = true;
          }
          const incomingScore = scoreCandidate(rec);
          const prevScore = (existing as any)._score ?? 0;
          if (incomingScore > prevScore) {
            const prevStartDate = existing.start_date;
            const prevEndDate = existing.end_date;
            const prevGoal = existing.goal;
            existing.id = String(rec.id || existing.id);
            existing.status = normalizedStatus;
            existing.project_id = rec.project_id || null;
            existing.start_date = startDate ?? prevStartDate;
            existing.end_date = endDate ?? prevEndDate;
            existing.goal = goal ?? prevGoal;
            (existing as any)._score = incomingScore;
          } else {
            if (!existing.start_date && startDate) existing.start_date = startDate;
            if (!existing.end_date && endDate) existing.end_date = endDate;
            if (!existing.goal && goal) existing.goal = goal;
          }
        }
      }

      const candidates = Array.from(candidateMap.values()).map((c: any) => {
        const { _score, ...clean } = c;
        return clean as PortfolioSprintCandidate;
      });

      return { data: candidates, error: null };
    } catch (err: any) {
      return { data: null, error: err.message || 'Failed to list portfolio sprints' };
    }
  }

  /**
   * Idempotently instantiates or syncs portfolio sprints into a target project's
   * tracker.sprints rows (upserting on (project_id, name)) and mirrors them into
   * project.settings.sprint_settings.sprints.
   */
  static async inheritSprintsToProject(
    tenantId: string,
    projectId: string,
    sprintsToInherit: InheritSprintInput[]
  ): Promise<{ data: RelationalSprintRecord[] | null; error: string | null }> {
    try {
      if (!projectId) {
        return { data: null, error: 'Target project_id is required' };
      }
      if (!Array.isArray(sprintsToInherit) || sprintsToInherit.length === 0) {
        return { data: null, error: 'At least one sprint must be selected for inheritance' };
      }

      let projQuery: any = supabaseAdmin
        .from('projects')
        .select('id, settings')
        .eq('id', projectId)
        .eq('tenant_id', tenantId);
      if (typeof projQuery.is === 'function') {
        projQuery = projQuery.is('deleted_at', null);
      }
      const { data: proj, error: projErr } = await projQuery.maybeSingle();
      if (projErr || !proj) {
        return { data: null, error: 'Target project not found in this workspace' };
      }

      // Deduplicate & strictly pre-validate all incoming sprints before any write
      const uniqueInputs = new Map<
        string,
        {
          name: string;
          status: 'planned' | 'active' | 'completed' | 'unplanned';
          isActive: boolean;
          startedAt: string | null;
          endsAt: string | null;
          goal: string | null;
        }
      >();
      for (const s of sprintsToInherit) {
        const trimmedName = typeof s?.name === 'string' ? s.name.trim() : '';
        if (!trimmedName) continue;

        const rawStatus =
          s.status !== undefined && s.status !== null
            ? String(s.status).toLowerCase().trim()
            : 'planned';
        const rawStart = s.started_at ?? s.start_date ?? null;
        const rawEnd = s.ends_at ?? s.end_date ?? null;
        const startedAt =
          typeof rawStart === 'string' && rawStart.trim() === '' ? null : rawStart;
        const endsAt =
          typeof rawEnd === 'string' && rawEnd.trim() === '' ? null : rawEnd;
        const goal =
          s.goal !== undefined && s.goal !== null && String(s.goal).trim() !== ''
            ? String(s.goal).trim()
            : null;

        const validationErr = validateSprintInput(
          {
            name: trimmedName,
            project_id: projectId,
            status: rawStatus as any,
            started_at: startedAt,
            ends_at: endsAt,
            goal,
          },
          false
        );
        if (validationErr) {
          return { data: null, error: `Invalid sprint "${trimmedName}": ${validationErr}` };
        }
        if (startedAt && endsAt && Date.parse(startedAt) > Date.parse(endsAt)) {
          return {
            data: null,
            error: `Invalid sprint "${trimmedName}": start date cannot be after end date`,
          };
        }

        const status = rawStatus as 'planned' | 'active' | 'completed' | 'unplanned';
        uniqueInputs.set(trimmedName, {
          name: trimmedName,
          status,
          isActive: status === 'active',
          startedAt,
          endsAt,
          goal,
        });
      }
      if (uniqueInputs.size === 0) {
        return { data: null, error: 'Selected sprints must have valid names' };
      }

      // Fetch existing relational sprints for this project to guarantee idempotency on (project_id, name)
      const { data: existingProjectSprints, error: existingErr } = await supabaseAdmin
        .from('sprints')
        .select('*')
        .eq('tenant_id', tenantId)
        .eq('project_id', projectId);

      if (existingErr) {
        return { data: null, error: existingErr.message };
      }

      const existingByName = new Map<string, RelationalSprintRecord>();
      for (const row of existingProjectSprints || []) {
        if (row?.name) {
          existingByName.set(String(row.name).trim(), row as RelationalSprintRecord);
        }
      }

      const syncedRecords: RelationalSprintRecord[] = [];
      const rollbackOps: Array<
        | { kind: 'insert'; id: string }
        | { kind: 'update'; id: string; previous: RelationalSprintRecord }
      > = [];

      const rollbackWrites = async () => {
        for (let i = rollbackOps.length - 1; i >= 0; i -= 1) {
          const op = rollbackOps[i];
          try {
            if (op.kind === 'insert') {
              await supabaseAdmin
                .from('sprints')
                .delete()
                .eq('tenant_id', tenantId)
                .eq('id', op.id);
            } else {
              await supabaseAdmin
                .from('sprints')
                .update({
                  goal: op.previous.goal ?? null,
                  status: op.previous.status,
                  is_active: op.previous.is_active,
                  started_at: op.previous.started_at ?? null,
                  ends_at: op.previous.ends_at ?? null,
                })
                .eq('tenant_id', tenantId)
                .eq('id', op.id);
            }
          } catch {
            // Continue best-effort rollback across remaining operations
          }
        }
      };

      for (const [trimmedName, normalized] of uniqueInputs.entries()) {
        const { status, isActive, startedAt, endsAt, goal } = normalized;
        const existingRow = existingByName.get(trimmedName);
        if (existingRow) {
          const { data: updated, error: updErr } = await supabaseAdmin
            .from('sprints')
            .update({
              goal,
              status,
              is_active: isActive,
              started_at: startedAt,
              ends_at: endsAt,
            })
            .eq('tenant_id', tenantId)
            .eq('id', existingRow.id)
            .select()
            .single();

          if (updErr || !updated) {
            await rollbackWrites();
            return { data: null, error: updErr?.message || 'Failed to update inherited sprint' };
          }
          rollbackOps.push({ kind: 'update', id: existingRow.id, previous: existingRow });
          syncedRecords.push(updated as RelationalSprintRecord);
        } else {
          const { data: inserted, error: insErr } = await supabaseAdmin
            .from('sprints')
            .insert({
              tenant_id: tenantId,
              project_id: projectId,
              name: trimmedName,
              goal,
              status,
              is_active: isActive,
              started_at: startedAt,
              ends_at: endsAt,
              committed_points: 0,
              metadata: {},
            })
            .select()
            .single();

          if (insErr || !inserted) {
            await rollbackWrites();
            return { data: null, error: insErr?.message || 'Failed to insert inherited sprint' };
          }
          rollbackOps.push({ kind: 'insert', id: (inserted as RelationalSprintRecord).id });
          syncedRecords.push(inserted as RelationalSprintRecord);
        }
      }

      // Mirror inherited sprints into project.settings.sprint_settings.sprints using a fresh read + optimistic CAS
      const maxCasAttempts = 3;
      let settingsPersisted = false;
      for (let attempt = 0; attempt < maxCasAttempts; attempt += 1) {
        let latestQuery: any = supabaseAdmin
          .from('projects')
          .select('id, settings, updated_at')
          .eq('id', projectId)
          .eq('tenant_id', tenantId);
        if (typeof latestQuery.is === 'function') {
          latestQuery = latestQuery.is('deleted_at', null);
        }
        const { data: latestProj, error: latestErr } = await latestQuery.maybeSingle();
        if (latestErr || !latestProj) {
          await rollbackWrites();
          return {
            data: null,
            error: latestErr?.message || 'Target project not found while updating settings',
          };
        }

        const currentSettings =
          latestProj.settings && typeof latestProj.settings === 'object' ? latestProj.settings : {};
        const currentSprintSettings =
          currentSettings.sprint_settings && typeof currentSettings.sprint_settings === 'object'
            ? currentSettings.sprint_settings
            : {};
        const existingSettingsSprints: any[] = Array.isArray(currentSprintSettings.sprints)
          ? [...currentSprintSettings.sprints]
          : [];

        for (const rec of syncedRecords) {
          const startStr = rec.started_at ? String(rec.started_at).slice(0, 10) : null;
          const endStr = rec.ends_at ? String(rec.ends_at).slice(0, 10) : null;
          const defObj: SprintDefinition = {
            id: rec.id,
            project_id: projectId,
            name: rec.name,
            start_date: startStr,
            end_date: endStr,
            started_at: startStr,
            ends_at: endStr,
            goal: rec.goal || null,
            status: rec.status,
            is_current: rec.status === 'active',
            is_active: rec.is_active,
          };

          const matchIdx = existingSettingsSprints.findIndex(
            (s: any) => s && (s.id === rec.id || String(s.name || '').trim() === rec.name)
          );
          if (matchIdx >= 0) {
            existingSettingsSprints[matchIdx] = {
              ...existingSettingsSprints[matchIdx],
              ...defObj,
            };
          } else {
            existingSettingsSprints.push(defObj);
          }
        }

        const nextSettings = {
          ...currentSettings,
          sprint_settings: {
            ...currentSprintSettings,
            sprints: existingSettingsSprints,
          },
        };

        const updChain: any = supabaseAdmin
          .from('projects')
          .update({ settings: nextSettings, updated_at: new Date().toISOString() })
          .eq('id', projectId)
          .eq('tenant_id', tenantId);

        if (
          latestProj.updated_at &&
          typeof updChain.eq === 'function' &&
          typeof updChain.select === 'function'
        ) {
          const { data: casRows, error: casErr } = await updChain
            .eq('updated_at', latestProj.updated_at)
            .select('id');
          if (casErr) {
            await rollbackWrites();
            return { data: null, error: casErr.message };
          }
          if (Array.isArray(casRows) && casRows.length === 0) {
            continue;
          }
          settingsPersisted = true;
          break;
        } else {
          const updRes = await updChain;
          if (updRes?.error) {
            await rollbackWrites();
            return { data: null, error: updRes.error.message };
          }
          settingsPersisted = true;
          break;
        }
      }

      if (!settingsPersisted) {
        await rollbackWrites();
        return {
          data: null,
          error: 'Concurrent modification while saving project settings; please retry',
        };
      }

      return { data: syncedRecords, error: null };
    } catch (err: any) {
      return { data: null, error: err.message || 'Failed to inherit portfolio sprints' };
    }
  }
}
