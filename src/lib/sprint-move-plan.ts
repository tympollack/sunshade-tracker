import {
  ProjectSettings,
  SprintDefinition,
  WorkItem,
  getWorkMetricConfig,
} from '@/types/tracker';
import { getDescendantIds } from '@/lib/tree';
import {
  calculateSprintLeafPoints,
  isItemCompletedInSettings,
  isItemImmutableDueToCompletedSprint,
} from '@/lib/sprint-utils';
import {
  SprintGuardrailError,
  evaluateProjectedSprintCapacity,
  isEmergencyPriority,
  isSprintActive,
  isUnstartedStatus,
  validateSprintIntakePure,
} from '@/lib/services/sprintGuardrailService';
import { resolveMetricRules } from '@/lib/services/sprintAnalyticsService';

export interface ResolvedSprintTarget {
  targetSprintDef?: SprintDefinition | null;
  targetSprintId: string | null;
  isTargetActive: boolean;
}

export interface SprintMoveOverflowDetails {
  incomingItem: WorkItem;
  sprintName: string;
  requiredEjectionPoints: number;
  availableUnstartedItems: WorkItem[];
  allSprintItems?: WorkItem[];
  committedPoints?: number;
  enteringItems?: WorkItem[];
}

export interface MissingTargetSprintProject {
  projectId: string | null;
  projectName: string;
}

export interface SprintMoveValidationResult {
  ok: boolean;
  error?: string;
  overflow?: SprintMoveOverflowDetails;
  missingTargetProjects?: MissingTargetSprintProject[];
}

/**
 * Expands a list of selected mutable items with all non-immutable descendants
 * so moving a parent in flat view never strands child tasks in the previous sprint.
 */
export function expandMutableSprintMoveItems(
  selectedMutableItems: WorkItem[],
  allItems: WorkItem[],
  getProjectSettings: (item: WorkItem) => ProjectSettings,
  sprintDefs?: SprintDefinition[]
): WorkItem[] {
  const byId = new Map<string, WorkItem>();
  for (const it of allItems) {
    byId.set(it.id, it);
  }

  const result: WorkItem[] = [];
  const seen = new Set<string>();

  const addIfMutable = (it: WorkItem | undefined) => {
    if (!it || seen.has(it.id)) return;
    if (isItemImmutableDueToCompletedSprint(it, getProjectSettings(it), sprintDefs)) {
      return;
    }
    seen.add(it.id);
    result.push(it);
  };

  for (const item of selectedMutableItems) {
    addIfMutable(item);
    const descendantIds = getDescendantIds(allItems, item.id);
    for (const dId of descendantIds) {
      const desc = byId.get(dId);
      if (!desc || seen.has(desc.id)) continue;
      // Skip terminal-status descendants during blanket parent sprint cascade moves
      if (isItemCompletedInSettings(desc.status, getProjectSettings(desc))) continue;
      addIfMutable(desc);
    }
  }

  return result;
}

/**
 * Checks whether an item already belongs to the resolved target sprint.
 * Relational `sprint_id` takes precedence over `metadata.sprint_id`, followed by
 * legacy `metadata.sprint` name/id matching when no conflicting ID is present.
 */
export function isItemAssignedToTargetSprint(
  item: Pick<WorkItem, 'sprint_id' | 'metadata'>,
  targetSprintName: string | null | undefined,
  targetSprintDef?: Partial<SprintDefinition> | null,
  targetSprintId?: string | null
): boolean {
  if (!item) return false;
  const resolvedId = targetSprintId || targetSprintDef?.id || null;
  const resolvedName = targetSprintDef?.name || targetSprintName || null;

  const relId = item.sprint_id ? String(item.sprint_id).trim() : '';
  if (relId) {
    return Boolean(resolvedId && relId === resolvedId);
  }

  const metaId = item.metadata?.sprint_id ? String(item.metadata.sprint_id).trim() : '';
  if (metaId) {
    return Boolean(resolvedId && metaId === resolvedId);
  }

  const metaSprint = item.metadata?.sprint ? String(item.metadata.sprint).trim() : '';
  if (!metaSprint) return false;

  return Boolean(
    (resolvedName && metaSprint === resolvedName) ||
      (targetSprintName && metaSprint === targetSprintName) ||
      (resolvedId && metaSprint === resolvedId)
  );
}

/**
 * Validates active-sprint capacity and intake guardrails before executing
 * single-item or multi-item sprint moves via the toolbar.
 */
export function validateSprintMoveIntake(params: {
  itemsToMove: WorkItem[];
  allItems: WorkItem[];
  targetSprintName: string | null;
  resolveTargetSprint: (
    targetSprintName: string | null | undefined,
    targetProjectId?: string | null
  ) => ResolvedSprintTarget;
  getProjectSettings: (item: { project_id?: string | null }) => ProjectSettings;
  now?: Date | string | number;
  requireTargetSprint?: boolean;
  getProjectName?: (projectId: string | null) => string;
}): SprintMoveValidationResult {
  const {
    itemsToMove,
    allItems,
    targetSprintName,
    resolveTargetSprint,
    getProjectSettings,
    now,
    requireTargetSprint = false,
    getProjectName,
  } = params;

  if (!targetSprintName || targetSprintName === '__none__' || itemsToMove.length === 0) {
    return { ok: true };
  }

  const groups = new Map<string, WorkItem[]>();
  for (const item of itemsToMove) {
    const key = item.project_id || '__default__';
    const arr = groups.get(key) || [];
    arr.push(item);
    groups.set(key, arr);
  }

  const mustExistInAllTargetProjects = requireTargetSprint || groups.size > 1;
  if (mustExistInAllTargetProjects) {
    const missingTargetProjects: MissingTargetSprintProject[] = [];
    for (const [projKey] of groups.entries()) {
      const projectId = projKey === '__default__' ? null : projKey;
      const { targetSprintDef } = resolveTargetSprint(targetSprintName, projectId);
      if (!targetSprintDef) {
        missingTargetProjects.push({
          projectId,
          projectName: getProjectName ? getProjectName(projectId) : projectId || 'Unknown project',
        });
      }
    }
    if (missingTargetProjects.length > 0) {
      const projectLabels = missingTargetProjects.map((p) => p.projectName).join(', ');
      return {
        ok: false,
        error: `Cannot move items to "${targetSprintName}": target sprint is missing in ${projectLabels}. Create or inherit it in those project(s) first.`,
        missingTargetProjects,
      };
    }
  }

  for (const [projKey, groupItems] of groups.entries()) {
    const projectId = projKey === '__default__' ? null : projKey;
    const { targetSprintDef, targetSprintId } = resolveTargetSprint(targetSprintName, projectId);
    if (!targetSprintDef || !isSprintActive(targetSprintDef)) {
      continue;
    }

    const effectiveSettings = getProjectSettings({ project_id: projectId });
    const metricConfig = getWorkMetricConfig(effectiveSettings);
    const metricRules =
      effectiveSettings?.sprint_metrics ||
      effectiveSettings?.metric_rules ||
      effectiveSettings?.sprint_settings?.metric_rules ||
      effectiveSettings?.sprint_settings?.sprint_metrics ||
      effectiveSettings?.sprint_settings?.metrics;
    const resolvedRules = resolveMetricRules(
      metricRules ||
        targetSprintDef?.metadata?.metric_rules ||
        targetSprintDef?.metadata?.sprint_metrics ||
        targetSprintDef?.metadata
    );

    // Filter out items already assigned to the target sprint so existing sprint members
    // are not re-evaluated against late-runway intake caps.
    const incomingItems = groupItems.filter(
      (item) =>
        !isItemAssignedToTargetSprint(item, targetSprintName, targetSprintDef, targetSprintId)
    );
    if (incomingItems.length === 0) {
      continue;
    }

    // 1. Evaluate per-item intake guardrails (emergency priority & late-runway limits)
    // against each genuine incoming item individually using its own priority, type, and estimate.
    for (const item of incomingItems) {
      try {
        validateSprintIntakePure({
          sprint: targetSprintDef,
          currentSprintItems: [],
          incomingItem: item,
          rules: { ...resolvedRules, enforce_zero_sum: false },
          options: {
            metricKey: metricConfig.field_key,
            now,
          },
        });
      } catch (err: any) {
        if (err instanceof SprintGuardrailError || err?.code) {
          return {
            ok: false,
            error: err.message || 'Item rejected by sprint guardrail policy.',
          };
        }
        throw err;
      }
    }

    // 2. Evaluate sprint-wide zero-sum commitment capacity via the shared projection helper
    // on the deduplicated union of existing sprint items and genuine incoming moves.
    const emergencyItems: WorkItem[] = [];
    const nonEmergencyItems: WorkItem[] = [];
    for (const item of incomingItems) {
      if (isEmergencyPriority(item, resolvedRules)) {
        emergencyItems.push(item);
      } else {
        nonEmergencyItems.push(item);
      }
    }

    if (nonEmergencyItems.length === 0) {
      continue;
    }

    const committedPoints =
      targetSprintDef.committed_points ??
      (targetSprintDef as any).metadata?.committed_points;

    if (
      resolvedRules.enforce_zero_sum &&
      committedPoints !== undefined &&
      committedPoints !== null
    ) {
      const movingIds = new Set(groupItems.map((it) => it.id));
      const baselineMap = new Map<string, WorkItem>();
      for (const it of allItems) {
        if (projectId && it.project_id !== projectId) continue;
        if (isItemAssignedToTargetSprint(it, targetSprintName, targetSprintDef, targetSprintId)) {
          baselineMap.set(it.id, it);
        }
      }
      for (const it of emergencyItems) {
        baselineMap.set(it.id, it);
      }

      const baselineItems = Array.from(baselineMap.values());
      const projection = evaluateProjectedSprintCapacity({
        currentSprintItems: baselineItems,
        incomingItems: nonEmergencyItems,
        ejectedItems: [],
        committedPoints,
        metricKeyOrSettings: effectiveSettings,
      });

      if (projection.isOverflow) {
        const primaryItem = nonEmergencyItems[0];
        const incomingLeafPoints = calculateSprintLeafPoints(nonEmergencyItems, effectiveSettings);

        return {
          ok: false,
          error: `Sprint capacity exceeded by ${projection.requiredEjectionPoints} points (Committed: ${committedPoints}, Current: ${projection.baselinePoints}, Resulting: ${projection.projectedPoints}, Remaining: ${projection.remainingCapacity}). Required ejection: at least ${projection.requiredEjectionPoints} unstarted points.`,
          overflow: {
            incomingItem: {
              ...primaryItem,
              metadata: {
                ...(primaryItem.metadata || {}),
                story_points: incomingLeafPoints,
                [metricConfig.field_key]: incomingLeafPoints,
              },
            },
            sprintName: targetSprintName,
            requiredEjectionPoints: projection.requiredEjectionPoints,
            availableUnstartedItems: baselineItems.filter(
              (it) =>
                !movingIds.has(it.id) &&
                isUnstartedStatus(it.status, resolvedRules.unstarted_statuses)
            ),
            allSprintItems: baselineItems,
            committedPoints: Number(committedPoints),
            enteringItems: nonEmergencyItems,
          },
        };
      }
    }
  }

  return { ok: true };
}
