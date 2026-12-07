const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ProjectSprintResolution {
  input: string;
  identifiers: Set<string>;
  resolvedSprintId: string | null;
  resolvedSprintName: string | null;
  projectId: string | null;
  relationalSprint: any | null;
  relationalSprints: any[];
  settingsSprint: any | null;
  lookupError: any | null;
}

function normalizeRowsResult(res: any): { rows: any[]; error: any | null } {
  if (!res) return { rows: [], error: null };
  if (Array.isArray(res)) return { rows: res, error: null };
  if (res.error) return { rows: [], error: res.error };
  if (Array.isArray(res.data)) return { rows: res.data, error: null };
  if (res.data && typeof res.data === 'object') return { rows: [res.data], error: null };
  return { rows: [], error: null };
}

/**
 * Executes a PostgREST query across real Supabase builders and the lightweight
 * test doubles used by route/service tests. Real builders are thenable and return
 * row arrays; some legacy mocks only implement maybeSingle().
 */
async function executeRowsQuery(query: any): Promise<{ rows: any[]; error: any | null }> {
  try {
    if (query && typeof query.then === 'function') {
      return normalizeRowsResult(await query);
    }
    if (query && typeof query.maybeSingle === 'function') {
      return normalizeRowsResult(await query.maybeSingle());
    }
    return normalizeRowsResult(await query);
  } catch (error) {
    return { rows: [], error };
  }
}

function getSettingsSprints(project: any): any[] {
  const sprints = project?.settings?.sprint_settings?.sprints;
  return Array.isArray(sprints) ? sprints : [];
}

/**
 * Resolves a sprint selector that may be a relational UUID, a sprint name, or a
 * legacy project-settings ID. Legacy IDs are first mapped to their sprint name,
 * then matched back to the canonical relational sprint so work items assigned
 * through tracker.sprints are not omitted.
 *
 * The sprints table is treated as a compatibility fallback in older test/local
 * environments: lookup errors are returned to the caller but do not prevent
 * settings-only resolution.
 */
export async function resolveProjectSprint(params: {
  service: any;
  tenantId: string;
  sprintIdOrName: string;
  projectId?: string | null;
  projectSettings?: any;
  projects?: Array<{ id?: string; settings?: any }>;
}): Promise<ProjectSprintResolution> {
  const input = String(params.sprintIdOrName || '').trim();
  const identifiers = new Set<string>();
  if (input) identifiers.add(input);

  const baseResolution: ProjectSprintResolution = {
    input,
    identifiers,
    resolvedSprintId: input || null,
    resolvedSprintName: input || null,
    projectId: params.projectId || null,
    relationalSprint: null,
    relationalSprints: [],
    settingsSprint: null,
    lookupError: null,
  };

  if (!input) return baseResolution;

  const availableProjects =
    Array.isArray(params.projects) && params.projects.length > 0
      ? params.projects
      : [{ id: params.projectId || undefined, settings: params.projectSettings }];
  const candidateProjects = params.projectId
    ? availableProjects.filter((p) => !p?.id || p.id === params.projectId)
    : availableProjects;

  let directSettingsMatch: any = null;
  let settingsProjectId: string | null = null;
  for (const project of candidateProjects) {
    const found = getSettingsSprints(project).find(
      (s: any) => s && (s.id === input || s.name === input)
    );
    if (found) {
      directSettingsMatch = found;
      settingsProjectId = project?.id || null;
      break;
    }
  }

  const effectiveProjectId = params.projectId || settingsProjectId || null;
  const canonicalLookupName = directSettingsMatch?.name || input;
  const attempts: Array<{ field: 'id' | 'name'; value: string }> = [];

  if (UUID_REGEX.test(input)) {
    attempts.push({ field: 'id', value: input });
    if (directSettingsMatch?.name) {
      attempts.push({ field: 'name', value: canonicalLookupName });
    }
  } else {
    attempts.push({ field: 'name', value: canonicalLookupName });
  }

  const relationalRows: any[] = [];
  const seenRowKeys = new Set<string>();
  let lookupError: any = null;

  for (const attempt of attempts) {
    try {
      let query: any = params.service.from('sprints').select('*');
      if (typeof query?.eq === 'function') {
        query = query.eq('tenant_id', params.tenantId);
        if (effectiveProjectId) {
          if (typeof query?.or === 'function') {
            query = query.or(`project_id.eq.${effectiveProjectId},project_id.is.null`);
          } else {
            query = query.eq('project_id', effectiveProjectId);
          }
        }
        query = query.eq(attempt.field, attempt.value);
      }

      const { rows, error } = await executeRowsQuery(query);
      if (error) {
        lookupError = lookupError || error;
        continue;
      }

      for (const row of rows) {
        const key = row?.id || `${row?.project_id || ''}:${row?.name || ''}`;
        if (!seenRowKeys.has(key)) {
          seenRowKeys.add(key);
          relationalRows.push(row);
        }
      }
      if (rows.length > 0) break;
    } catch (error) {
      lookupError = lookupError || error;
    }
  }

  const exactProjectRows = effectiveProjectId
    ? relationalRows.filter((row) => row?.project_id === effectiveProjectId)
    : [];
  const globalRows = relationalRows.filter((row) => !row?.project_id);
  const rowPool = exactProjectRows.length > 0 ? exactProjectRows : globalRows.length > 0 ? globalRows : relationalRows;
  const canonicalRow =
    rowPool.find((row) => UUID_REGEX.test(input) && row?.id === input) || rowPool[0] || null;

  identifiers.add(input);
  const relationalNames = new Set<string>();
  const relationalIds = new Set<string>();
  if (canonicalRow?.id) {
    identifiers.add(canonicalRow.id);
    relationalIds.add(canonicalRow.id);
  }
  if (canonicalRow?.name) {
    identifiers.add(canonicalRow.name);
    relationalNames.add(canonicalRow.name);
  }

  const scopedProjectId = canonicalRow?.project_id || effectiveProjectId;
  const relevantProjects = scopedProjectId
    ? candidateProjects.filter((p) => !p?.id || p.id === scopedProjectId)
    : candidateProjects;

  let mergedSettingsMatch = directSettingsMatch;
  for (const project of relevantProjects) {
    for (const settingsSprint of getSettingsSprints(project)) {
      if (!settingsSprint) continue;
      const matchesInput = settingsSprint.id === input || settingsSprint.name === input;
      const matchesRelational =
        (settingsSprint.id && relationalIds.has(settingsSprint.id)) ||
        (settingsSprint.name && relationalNames.has(settingsSprint.name));
      if (matchesInput || matchesRelational) {
        if (!mergedSettingsMatch) mergedSettingsMatch = settingsSprint;
        if (settingsSprint.id) identifiers.add(settingsSprint.id);
        if (settingsSprint.name) identifiers.add(settingsSprint.name);
      }
    }
  }

  return {
    input,
    identifiers,
    resolvedSprintId: canonicalRow?.id || input,
    resolvedSprintName: canonicalRow?.name || mergedSettingsMatch?.name || input,
    projectId: canonicalRow?.project_id || effectiveProjectId,
    relationalSprint: canonicalRow,
    relationalSprints: relationalRows,
    settingsSprint: mergedSettingsMatch,
    lookupError,
  };
}
