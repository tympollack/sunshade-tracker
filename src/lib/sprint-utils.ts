import { SprintDefinition, WorkItem, WorkItemNode, ProjectSettings, getWorkMetricConfig } from '@/types/tracker';

export const DEFAULT_COMPLETED_STATUS_IDS = new Set([
  'done',
  'closed',
  'complete',
  'completed',
  'shipped',
  'approved',
  'published',
  'resolved',
  'syndicated',
  'archived',
  'released',
  'finished',
  'live',
]);

/**
 * Derives a comprehensive Set of completed status IDs based on default terminal
 * statuses and project schema definitions (FEAT-TRK-DYNAMIC-COMPLETION-STATUS).
 */
export function getCompletedStatusSet(
  statuses?: Array<{ id?: string; label?: string; is_completed?: boolean; lifecycle_category?: string }>
): Set<string> {
  const set = new Set(DEFAULT_COMPLETED_STATUS_IDS);
  if (Array.isArray(statuses) && statuses.length > 0) {
    for (const s of statuses) {
      const id = String(s.id || '').toLowerCase().trim();
      const label = String(s.label || '').toLowerCase().trim();
      const category = typeof s.lifecycle_category === 'string'
        ? s.lifecycle_category.toLowerCase().trim()
        : '';
      const isExplicitNonTerminal =
        s.is_completed === false ||
        (s.is_completed === undefined && Boolean(category) && category !== 'terminal');
      const isExplicitTerminal = s.is_completed === true || category === 'terminal';

      if (isExplicitNonTerminal) {
        if (id) set.delete(id);
        if (label) set.delete(label);
      } else if (isExplicitTerminal) {
        if (id) set.add(id);
        if (label) set.add(label);
      } else if (s.is_completed === undefined) {
        if (DEFAULT_COMPLETED_STATUS_IDS.has(id) || DEFAULT_COMPLETED_STATUS_IDS.has(label)) {
          if (id) set.add(id);
        }
      }
    }
  }
  return set;
}

/**
 * Resolves whether a work item status is terminal according to project settings.
 * Explicit `statuses` entries (`is_completed` or `lifecycle_category`) take precedence
 * over `completed_statuses` bucket lists and built-in defaults.
 */
export function isItemCompletedInSettings(
  status?: string | null,
  settings?: ProjectSettings
): boolean {
  if (!status) return false;
  const normalized = String(status).toLowerCase().trim();
  if (!normalized) return false;

  if (Array.isArray(settings?.statuses) && settings.statuses.length > 0) {
    const matched = settings.statuses.find(
      (s) => s && typeof s.id === 'string' && s.id.toLowerCase().trim() === normalized
    );
    if (matched) {
      if (matched.is_completed === false) return false;
      if (matched.is_completed === true) return true;
      if (typeof matched.lifecycle_category === 'string' && matched.lifecycle_category.trim()) {
        return matched.lifecycle_category.toLowerCase().trim() === 'terminal';
      }
    }
  }

  const completedBuckets = [
    ...(Array.isArray(settings?.completed_statuses) ? settings.completed_statuses : []),
    ...(Array.isArray(settings?.sprint_metrics?.completed_statuses)
      ? settings.sprint_metrics.completed_statuses
      : []),
  ];
  if (
    completedBuckets.some(
      (s) => typeof s === 'string' && s.toLowerCase().trim() === normalized
    )
  ) {
    return true;
  }

  return getCompletedStatusSet(settings?.statuses).has(normalized);
}

export function isItemCompleted(status?: string | null, completionSet?: Set<string>): boolean {
  if (!status) return false;
  const normalized = String(status).toLowerCase().trim();
  const set = completionSet || DEFAULT_COMPLETED_STATUS_IDS;
  return set.has(normalized);
}

const COMPLETED_STATUSES = DEFAULT_COMPLETED_STATUS_IDS;

/**
 * Canonical sprint status weights (FEAT-TRK-SPRINT-STATUS-SEQUENCE-UNPLANNED):
 * Completed (1) -> Active (2) -> Planned (3) -> Unplanned (4)
 */
export const SPRINT_STATUS_WEIGHTS: Record<string, number> = {
  completed: 1,
  active: 2,
  planned: 3,
  unplanned: 4,
};

export const SPRINT_STATUS_SEQUENCE = ['completed', 'active', 'planned', 'unplanned'] as const;

export function getEffectiveSprintStatus(
  sprint?: Partial<SprintDefinition> | null
): 'completed' | 'active' | 'planned' | 'unplanned' {
  if (!sprint) return 'planned';
  const normalized = String(sprint.status || '').toLowerCase().trim();
  if (normalized === 'completed' || normalized === 'active' || normalized === 'planned' || normalized === 'unplanned') {
    return normalized;
  }
  if (sprint.is_active || sprint.is_current) {
    return 'active';
  }
  return 'planned';
}

export function getSprintStatusWeight(status?: string | null): number {
  if (!status) return 3; // Default to planned
  const normalized = String(status).toLowerCase().trim();
  return SPRINT_STATUS_WEIGHTS[normalized] ?? 3;
}

export function getSprintDateRangeValues(sprint?: Partial<SprintDefinition> | null): {
  startDate: string | null;
  endDate: string | null;
} {
  if (!sprint) return { startDate: null, endDate: null };
  const startDate =
    sprint.start_date !== undefined ? (sprint.start_date || null) : (sprint.started_at || null);
  const endDate =
    sprint.end_date !== undefined ? (sprint.end_date || null) : (sprint.ends_at || null);
  return { startDate, endDate };
}

/**
 * Natural chronological comparison between two sprints.
 * 1. Primary sorting by canonical lifecycle status weight (Completed -> Active -> Planned -> Unplanned).
 * 2. Chronological order by start_date / started_at (and end_date / ends_at as transitive tiebreaker) if available.
 * 3. Sprints with start/end dates precede sprints without at each tier.
 * 4. Fall back to natural alphanumeric comparison on sprint names.
 */
export function compareSprints(
  a: string | SprintDefinition,
  b: string | SprintDefinition,
  sprintMap?: Map<string, SprintDefinition>
): number {
  const nameA = typeof a === 'string' ? a : a.name;
  const nameB = typeof b === 'string' ? b : b.name;

  const defA = typeof a === 'object' ? a : sprintMap?.get(nameA);
  const defB = typeof b === 'object' ? b : sprintMap?.get(nameB);

  // 1. Primary sort by canonical lifecycle status weight
  const hasStatusA = Boolean(defA?.status || defA?.is_active || defA?.is_current);
  const hasStatusB = Boolean(defB?.status || defB?.is_active || defB?.is_current);
  if (hasStatusA || hasStatusB) {
    const weightA = getSprintStatusWeight(defA ? getEffectiveSprintStatus(defA) : undefined);
    const weightB = getSprintStatusWeight(defB ? getEffectiveSprintStatus(defB) : undefined);
    if (weightA !== weightB) {
      return weightA - weightB;
    }
  }

  const datesA = getSprintDateRangeValues(defA);
  const datesB = getSprintDateRangeValues(defB);
  const startA = datesA.startDate ? new Date(datesA.startDate).getTime() : null;
  const startB = datesB.startDate ? new Date(datesB.startDate).getTime() : null;
  const validStartA = startA !== null && !isNaN(startA);
  const validStartB = startB !== null && !isNaN(startB);

  if (validStartA && validStartB) {
    if (startA !== startB) {
      return startA - startB;
    }
  } else if (validStartA) {
    return -1;
  } else if (validStartB) {
    return 1;
  }

  const endA = datesA.endDate ? new Date(datesA.endDate).getTime() : null;
  const endB = datesB.endDate ? new Date(datesB.endDate).getTime() : null;
  const validEndA = endA !== null && !isNaN(endA);
  const validEndB = endB !== null && !isNaN(endB);

  if (validEndA && validEndB) {
    if (endA !== endB) {
      return endA - endB;
    }
  } else if (validEndA) {
    return -1;
  } else if (validEndB) {
    return 1;
  }

  // Natural alphanumeric comparison
  return nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * Sorts an array of sprint names using definitions if available.
 */
export function sortSprintNames(
  sprintNames: string[],
  sprints?: SprintDefinition[]
): string[] {
  const map = new Map<string, SprintDefinition>();
  if (sprints) {
    for (const s of sprints) {
      if (!s?.name) continue;
      const existing = map.get(s.name);
      if (!existing) {
        map.set(s.name, s);
      } else {
        map.set(s.name, {
          ...existing,
          ...s,
          start_date: s.start_date !== undefined ? s.start_date : existing.start_date,
          end_date: s.end_date !== undefined ? s.end_date : existing.end_date,
          started_at: s.started_at !== undefined ? s.started_at : existing.started_at,
          ends_at: s.ends_at !== undefined ? s.ends_at : existing.ends_at,
          status: s.status || existing.status,
          is_active: s.is_active ?? existing.is_active,
          is_current: s.is_current ?? existing.is_current,
        });
      }
    }
  }

  return [...sprintNames].sort((a, b) => compareSprints(a, b, map));
}

/**
 * Merges relational sprint definitions with project-settings sprint definitions
 * (optionally scoped to a specific projectId) and sorts them chronologically.
 */
export function mergeAndSortSprintDefinitions(
  settingsSprints: SprintDefinition[] = [],
  relationalSprints: SprintDefinition[] = [],
  projectId?: string | null
): SprintDefinition[] {
  const map = new Map<string, SprintDefinition>();

  const addScoped = (s: SprintDefinition) => {
    if (!s?.name) return;
    if (projectId && s.project_id && s.project_id !== projectId) return;
    const existing = map.get(s.name);
    if (!existing) {
      map.set(s.name, s);
    } else {
      // Preserve project-scoped precedence over workspace-wide definitions when names collide
      if (projectId && existing.project_id === projectId && !s.project_id) {
        return;
      }
      map.set(s.name, {
        ...existing,
        ...s,
        start_date: s.start_date !== undefined ? s.start_date : existing.start_date,
        end_date: s.end_date !== undefined ? s.end_date : existing.end_date,
        started_at: s.started_at !== undefined ? s.started_at : existing.started_at,
        ends_at: s.ends_at !== undefined ? s.ends_at : existing.ends_at,
        status: s.status || existing.status,
        is_active: s.is_active ?? existing.is_active,
        is_current: s.is_current ?? existing.is_current,
        metadata: {
          ...(existing.metadata || {}),
          ...(s.metadata || {}),
        },
      });
    }
  };

  for (const s of settingsSprints) addScoped(s);
  for (const s of relationalSprints) addScoped(s);

  return Array.from(map.values()).sort((a, b) => compareSprints(a, b));
}

/**
 * Collects all selectable sprint names across relational `dbSprints`, project settings
 * `sprint_settings.sprints` (including empty 0-item, `unplanned` lifecycle, and real sprints named "Unplanned"),
 * and item metadata, sorted chronologically.
 */
export function collectAvailableSprintNames(params: {
  dbSprints?: SprintDefinition[];
  settingsSprints?: SprintDefinition[];
  items?: WorkItem[];
  isAllProjects?: boolean;
  currentProjectId?: string | null;
}): string[] {
  const {
    dbSprints = [],
    settingsSprints = [],
    items = [],
    isAllProjects = false,
    currentProjectId = null,
  } = params;

  const set = new Set<string>();

  const addConfiguredSprint = (s: SprintDefinition) => {
    const trimmed = typeof s?.name === 'string' ? s.name.trim() : '';
    if (!trimmed || trimmed === '__none__') {
      return;
    }
    set.add(trimmed);
  };

  for (const s of dbSprints) {
    if (!isAllProjects && currentProjectId && s.project_id && s.project_id !== currentProjectId) {
      continue;
    }
    addConfiguredSprint(s);
  }

  for (const s of settingsSprints) {
    addConfiguredSprint(s);
  }

  for (const it of items) {
    if (it.metadata?.sprint) {
      const s = String(it.metadata.sprint).trim();
      if (s && s.toLowerCase() !== 'unplanned' && s !== '__none__') {
        set.add(s);
      }
    }
  }

  const scopedDbSprints =
    !isAllProjects && currentProjectId
      ? dbSprints.filter((s) => !s.project_id || s.project_id === currentProjectId)
      : dbSprints;
  const mergedDefs = [...scopedDbSprints, ...settingsSprints];

  return sortSprintNames(Array.from(set), mergedDefs);
}

/**
 * Checks whether a relational sprint row belongs to the target project scope
 * (or workspace-wide scope when no project ID is targeted).
 */
export function isDbSprintInProjectScope(
  dbSprint: SprintDefinition,
  scopedProjectId?: string | null
): boolean {
  return scopedProjectId ? dbSprint.project_id === scopedProjectId : !dbSprint.project_id;
}

/**
 * Finds a relational sprint row strictly within the target project scope.
 * Prevents project-level edits from matching workspace-wide templates (`project_id == null`)
 * or sprints owned by other projects.
 */
export function findProjectScopedDbSprint(
  dbSprints: SprintDefinition[],
  candidate: Pick<SprintDefinition, 'id' | 'name'>,
  scopedProjectId?: string | null
): SprintDefinition | undefined {
  return dbSprints.find((dbS) => {
    if (!isDbSprintInProjectScope(dbS, scopedProjectId)) return false;
    if (candidate.id && dbS.id === candidate.id) return true;
    if (candidate.name && dbS.name === candidate.name) return true;
    return false;
  });
}

/**
 * Builds the project-owned editable sprint list for sprint management modals.
 * Keeps workspace-wide templates (`project_id == null`) out of single-project editable
 * catalogs while preserving project-scoped relational UUIDs and settings definitions.
 */
export function collectProjectEditableSprintDefs(params: {
  dbSprints?: SprintDefinition[];
  settingsSprints?: SprintDefinition[];
  items?: WorkItem[];
  isAllProjects?: boolean;
  currentProjectId?: string | null;
}): SprintDefinition[] {
  const {
    dbSprints = [],
    settingsSprints = [],
    items = [],
    isAllProjects = false,
    currentProjectId = null,
  } = params;

  const map = new Map<string, SprintDefinition>();
  const workspaceTemplateIds = new Set<string>();
  const workspaceTemplateNames = new Set<string>();

  for (const s of dbSprints) {
    if (!s.project_id) {
      if (s.id) workspaceTemplateIds.add(s.id);
      if (s.name) workspaceTemplateNames.add(s.name);
    }
  }

  for (const s of dbSprints) {
    if (!isAllProjects && currentProjectId) {
      if (s.project_id !== currentProjectId) continue;
    } else if (isAllProjects && s.project_id) {
      continue;
    }
    if (s.name) {
      map.set(s.name, s);
    }
  }

  for (const s of settingsSprints) {
    if (!s?.name) continue;
    const existing = map.get(s.name);
    const mergedMetadata = {
      ...(existing?.metadata || {}),
      ...(s.metadata || {}),
      ...(existing?.metadata?.summary ? { summary: existing.metadata.summary } : {}),
    };
    const settingsHasOwnValidId =
      Boolean(s.id) &&
      SPRINT_UUID_REGEX.test(s.id) &&
      (!currentProjectId || isAllProjects || !workspaceTemplateIds.has(s.id));
    const preservedId =
      existing?.id && SPRINT_UUID_REGEX.test(existing.id)
        ? existing.id
        : settingsHasOwnValidId
        ? s.id
        : existing?.id || (workspaceTemplateIds.has(s.id) ? s.name : s.id);

    map.set(
      s.name,
      existing
        ? {
            ...existing,
            ...s,
            id: preservedId,
            project_id: existing.project_id || s.project_id || currentProjectId || undefined,
            start_date: s.start_date !== undefined ? s.start_date : existing.start_date,
            end_date: s.end_date !== undefined ? s.end_date : existing.end_date,
            started_at: s.started_at !== undefined ? s.started_at : existing.started_at,
            ends_at: s.ends_at !== undefined ? s.ends_at : existing.ends_at,
            metadata: mergedMetadata,
          }
        : {
            ...s,
            id: preservedId,
            project_id: s.project_id || (!isAllProjects && currentProjectId ? currentProjectId : undefined),
          }
    );
  }

  for (const it of items) {
    const rawSprint = it.metadata?.sprint;
    const sName =
      rawSprint !== undefined && rawSprint !== null ? String(rawSprint).trim() : '';
    if (
      sName &&
      !map.has(sName) &&
      sName.toLowerCase() !== 'unplanned' &&
      sName !== '__none__' &&
      !(!isAllProjects && currentProjectId && workspaceTemplateNames.has(sName))
    ) {
      map.set(sName, {
        id: sName,
        name: sName,
        status: 'planned',
        ...(currentProjectId && !isAllProjects ? { project_id: currentProjectId } : {}),
      });
    }
  }

  return Array.from(map.values());
}

/**
 * Format date range for sprint display (e.g. "Sep 1 – Sep 14, 2026").
 */
export function formatSprintDateRange(
  startDate?: string | null,
  endDate?: string | null
): string | null {
  if (!startDate && !endDate) return null;

  const parseDate = (dStr: string) => {
    // Handle 'YYYY-MM-DD' without timezone shift
    const parts = dStr.split('-');
    if (parts.length === 3) {
      return new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
    }
    return new Date(dStr);
  };

  const optionsShort: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
  const optionsFull: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric' };

  if (startDate && endDate) {
    const dStart = parseDate(startDate);
    const dEnd = parseDate(endDate);

    if (isNaN(dStart.getTime()) || isNaN(dEnd.getTime())) {
      return `${startDate} – ${endDate}`;
    }

    if (dStart.getFullYear() === dEnd.getFullYear()) {
      return `${dStart.toLocaleDateString(undefined, optionsShort)} – ${dEnd.toLocaleDateString(undefined, optionsFull)}`;
    }
    return `${dStart.toLocaleDateString(undefined, optionsFull)} – ${dEnd.toLocaleDateString(undefined, optionsFull)}`;
  }

  if (startDate) {
    const d = parseDate(startDate);
    return isNaN(d.getTime()) ? startDate : `Starts ${d.toLocaleDateString(undefined, optionsFull)}`;
  }

  if (endDate) {
    const d = parseDate(endDate);
    return isNaN(d.getTime()) ? endDate : `Ends ${d.toLocaleDateString(undefined, optionsFull)}`;
  }

  return null;
}

/**
 * Visual badge styling for sprint status ('active' | 'completed' | 'planned' | 'unplanned').
 */
export function getSprintStatusBadge(status?: string | null): {
  label: string;
  shortLabel: string;
  bg: string;
  text: string;
  border: string;
  dotColor: string;
} {
  switch (status?.toLowerCase().trim()) {
    case 'active':
    case 'active sprint':
      return {
        label: 'Active Sprint',
        shortLabel: 'Active',
        bg: 'bg-emerald-500/20',
        text: 'text-emerald-300',
        border: 'border-emerald-500/30',
        dotColor: 'bg-emerald-400',
      };
    case 'completed':
    case 'completed sprint':
      return {
        label: 'Completed Sprint',
        shortLabel: 'Completed',
        bg: 'bg-purple-500/20',
        text: 'text-purple-300',
        border: 'border-purple-500/30',
        dotColor: 'bg-purple-400',
      };
    case 'unplanned':
      return {
        label: 'Unplanned',
        shortLabel: 'Unplanned',
        bg: 'bg-slate-500/20',
        text: 'text-slate-300',
        border: 'border-slate-500/30',
        dotColor: 'bg-slate-400',
      };
    case 'planned':
    default:
      return {
        label: 'Planned',
        shortLabel: 'Planned',
        bg: 'bg-blue-500/20',
        text: 'text-blue-300',
        border: 'border-blue-500/30',
        dotColor: 'bg-blue-400',
      };
  }
}

const SPRINT_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Checks whether a work item is immutable because it was completed as part of a completed sprint.
 * Resolves status completion from project settings and sprint identity from relational `sprint_id`
 * first, then scoped `metadata.sprint_id` and `metadata.sprint` fallbacks.
 */
export function isItemImmutableDueToCompletedSprint(
  item: WorkItem,
  settings?: ProjectSettings,
  sprintDefs?: SprintDefinition[]
): boolean {
  if (!item) return false;

  const relationalSprintId = item.sprint_id ? String(item.sprint_id).trim() : '';
  const metadataSprintId = item.metadata?.sprint_id ? String(item.metadata.sprint_id).trim() : '';
  const metadataSprintName = item.metadata?.sprint ? String(item.metadata.sprint).trim() : '';

  if (!relationalSprintId && !metadataSprintId && !metadataSprintName) {
    return false;
  }

  if (!isItemCompletedInSettings(item.status, settings)) {
    return false;
  }

  const relationalPool = Array.isArray(sprintDefs) ? sprintDefs : [];
  const settingsPool = Array.isArray(settings?.sprint_settings?.sprints)
    ? settings.sprint_settings.sprints
    : [];

  const findById = (id: string): SprintDefinition | undefined =>
    relationalPool.find((s) => s && s.id === id) ||
    settingsPool.find((s) => s && s.id === id);

  // 1. Relational sprint_id takes precedence over potentially ambiguous names
  if (relationalSprintId) {
    const matchedByRelId = findById(relationalSprintId);
    if (matchedByRelId) {
      return matchedByRelId.status === 'completed';
    }
    if (SPRINT_UUID_REGEX.test(relationalSprintId)) {
      return false;
    }
  }

  // 2. Scoped metadata.sprint_id fallback
  if (metadataSprintId) {
    const matchedByMetaId = findById(metadataSprintId);
    if (matchedByMetaId) {
      return matchedByMetaId.status === 'completed';
    }
    if (SPRINT_UUID_REGEX.test(metadataSprintId)) {
      return false;
    }
  }

  // 3. Scoped name / legacy ID fallback
  if (!metadataSprintName) {
    return false;
  }

  const findScopedByName = (pool: SprintDefinition[]): SprintDefinition | undefined => {
    const matchesSelector = (s: SprintDefinition) =>
      Boolean(s && (s.name === metadataSprintName || s.id === metadataSprintName));

    if (item.project_id) {
      return (
        pool.find((s) => matchesSelector(s) && s.project_id === item.project_id) ||
        pool.find((s) => matchesSelector(s) && !s.project_id)
      );
    }
    return pool.find(matchesSelector);
  };

  const sprintDef =
    findScopedByName(relationalPool) ||
    findScopedByName(settingsPool);

  return sprintDef?.status === 'completed';
}

/**
 * Checks whether a parent_id value effectively represents an unparented root item.
 */
function isUnparented(parentId: string | null | undefined): boolean {
  if (!parentId) return true;
  const trimmed = String(parentId).trim();
  return (
    !trimmed ||
    trimmed.toLowerCase() === 'null' ||
    trimmed.toLowerCase() === 'undefined' ||
    trimmed.toLowerCase() === 'none'
  );
}

/**
 * Decouples sprint story point totals from parent container cards by extracting
 * exclusively leaf execution work items (items that have no children within the sprint items).
 */
export function getSprintLeafItems(items: WorkItem[]): WorkItem[] {
  if (!items || items.length === 0) return [];

  // 1. Build an adjacency set of all parent_id references present among the given items
  const parentRefIds = new Set<string>();
  for (const item of items) {
    if (item.parent_id && !isUnparented(item.parent_id) && item.parent_id !== item.id) {
      parentRefIds.add(item.parent_id);
    }
  }

  // 2. An item is a leaf if its id (or external_ref_id) does not appear in the parent set
  return items.filter((item) => {
    if (parentRefIds.has(item.id)) return false;
    if (item.external_ref_id && parentRefIds.has(item.external_ref_id)) return false;
    return true;
  });
}

/**
 * Extracts numeric work metric value from a work item given a metric key or project settings.
 * Defaults to 'story_points' (and fallback to 'points' or 'estimate') if not configured.
 */
export function getItemWorkMetric(
  item?: WorkItem | WorkItemNode | null,
  metricKeyOrSettings?: string | ProjectSettings | null
): number {
  if (!item) return 0;
  let key: string;
  if (typeof metricKeyOrSettings === 'string') {
    key = metricKeyOrSettings;
  } else if (metricKeyOrSettings) {
    key = getWorkMetricConfig(metricKeyOrSettings).field_key;
  } else {
    key = 'story_points';
  }

  const rawVal =
    item.metadata?.[key] ??
    (key === 'story_points' ? (item.metadata?.points ?? item.metadata?.estimate) : undefined);

  const num = Number(rawVal);
  return isNaN(num) || num < 0 ? 0 : num;
}

/**
 * Calculates sprint point totals exclusively across leaf work items (items with 0 children in the sprint)
 * to eliminate parent-child double-counting.
 * Accepts optional metric key or project settings for dynamic work unit rollups.
 */
export function calculateSprintLeafPoints(
  items: WorkItem[],
  metricKeyOrSettings?: string | ProjectSettings | null
): number {
  const leafItems = getSprintLeafItems(items);
  return leafItems.reduce((acc, it) => {
    return acc + getItemWorkMetric(it, metricKeyOrSettings);
  }, 0);
}

/**
 * Extracts root-level items in the sprint (items that have no parent in the sprint scope).
 */
export function getSprintRootItems(items: WorkItem[]): WorkItem[] {
  if (!items || items.length === 0) return [];

  const itemIdSet = new Set<string>();
  for (const item of items) {
    itemIdSet.add(item.id);
    if (item.external_ref_id) {
      itemIdSet.add(item.external_ref_id);
    }
  }

  return items.filter((item) => {
    if (isUnparented(item.parent_id) || item.parent_id === item.id) {
      return true;
    }
    return !itemIdSet.has(item.parent_id!);
  });
}

/**
 * Calculates macro roadmap capacity by summing intrinsic estimates of root-level items in the sprint.
 * Accepts optional metric key or project settings for dynamic work unit rollups.
 */
export function calculateSprintMacroPoints(
  items: WorkItem[],
  metricKeyOrSettings?: string | ProjectSettings | null
): number {
  const rootItems = getSprintRootItems(items);
  return rootItems.reduce((acc, it) => {
    return acc + getItemWorkMetric(it, metricKeyOrSettings);
  }, 0);
}

const SPRINT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Determines whether a work item belongs to a target sprint using relational `sprint_id`
 * as the primary source of truth when present, falling back to `metadata.sprint` / `metadata.sprint_id`
 * for legacy/settings-only sprints while preventing stale metadata from leaking items moved to another sprint.
 */
export function itemBelongsToSprint(
  item: { sprint_id?: string | null; metadata?: Record<string, any> | null } | null | undefined,
  identifiers: Set<string> | string[],
  primarySprintId?: string | null
): boolean {
  if (!item) return false;
  const idSet = identifiers instanceof Set ? identifiers : new Set(identifiers.filter(Boolean));
  const relSprintId =
    typeof item.sprint_id === 'string' && item.sprint_id.trim() ? item.sprint_id.trim() : null;

  if (relSprintId) {
    if (idSet.has(relSprintId)) return true;
    if (primarySprintId && SPRINT_UUID_RE.test(primarySprintId)) {
      return relSprintId === primarySprintId;
    }
    return false;
  }

  const metaSprintId =
    typeof item.metadata?.sprint_id === 'string' && item.metadata.sprint_id.trim()
      ? item.metadata.sprint_id.trim()
      : null;
  const metaSprintName =
    typeof item.metadata?.sprint === 'string' && item.metadata.sprint.trim()
      ? item.metadata.sprint.trim()
      : null;

  return Boolean(
    (metaSprintId && idSet.has(metaSprintId)) || (metaSprintName && idSet.has(metaSprintName))
  );
}

/**
 * Determines whether a work item belongs to a sprint swimlane, supporting:
 * - Multi-project portfolio lanes where multiple project-scoped sprint definitions share a name.
 * - Synthesized lanes when a relational `sprint_id` (e.g. workspace-wide sprint) is absent from `allKnownSprintIds`.
 * - Real configured sprints named "Unplanned" without pulling in legacy unbound `{ metadata: { sprint: 'unplanned' } }` backlog items.
 */
export function doesItemBelongToSprintLane(params: {
  item: { sprint_id?: string | null; metadata?: Record<string, any> | null } | null | undefined;
  sprintName: string;
  matchingDefs: SprintDefinition[];
  allKnownSprintIds: Set<string>;
}): boolean {
  const { item, sprintName, matchingDefs, allKnownSprintIds } = params;
  if (!item) return false;

  const matchingIds = new Set<string>();
  let hasRealUuid = false;
  for (const d of matchingDefs) {
    if (d?.id) {
      matchingIds.add(d.id);
      if (SPRINT_UUID_RE.test(d.id)) {
        hasRealUuid = true;
      }
    }
  }

  const relSprintId =
    typeof item.sprint_id === 'string' && item.sprint_id.trim() ? item.sprint_id.trim() : null;

  if (relSprintId) {
    if (matchingIds.has(relSprintId)) return true;
    // If another known sprint owns this relational ID, do not match by stale metadata name
    if (allKnownSprintIds.has(relSprintId)) return false;
    // Synthesized lane fallback for unresolved relational IDs (e.g. workspace-wide sprint omitted from local catalog)
    if (!hasRealUuid && sprintName.toLowerCase() !== 'unplanned') {
      const metaName =
        typeof item.metadata?.sprint === 'string' ? item.metadata.sprint.trim() : '';
      const metaId =
        typeof item.metadata?.sprint_id === 'string' ? item.metadata.sprint_id.trim() : '';
      return metaName === sprintName || metaId === sprintName;
    }
    return false;
  }

  // Legacy/unlinked item without relational sprint_id
  if (sprintName.toLowerCase() === 'unplanned' && matchingDefs.length > 0) {
    const metaId =
      typeof item.metadata?.sprint_id === 'string' ? item.metadata.sprint_id.trim() : '';
    if (metaId && matchingIds.has(metaId)) return true;
    const metaName =
      typeof item.metadata?.sprint === 'string' ? item.metadata.sprint.trim() : '';
    return !hasRealUuid && metaName === sprintName && sprintName !== 'unplanned';
  }

  return itemBelongsToSprint(item, [sprintName, ...Array.from(matchingIds)]);
}
