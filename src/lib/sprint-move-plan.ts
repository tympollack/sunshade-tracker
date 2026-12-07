import {
  ProjectSettings,
  SprintDefinition,
  WorkItem,
  getWorkMetricConfig,
} from '@/types/tracker';
import { getDescendantIds } from '@/lib/tree';
import {
  calculateSprintLeafPoints,
  isItemImmutableDueToCompletedSprint,
} from '@/lib/sprint-utils';
import {
  SprintGuardrailError,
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
}

export interface SprintMoveValidationResult {
  ok: boolean;
  error?: string;
  overflow?: SprintMoveOverflowDetails;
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
      addIfMutable(byId.get(dId));
    }
  }

  return result;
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
}): SprintMoveValidationResult {
  const {
    itemsToMove,
    allItems,
    targetSprintName,
    resolveTargetSprint,
    getProjectSettings,
    now,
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

  for (const [projKey, groupItems] of groups.entries()) {
    const projectId = projKey === '__default__' ? null : projKey;
    const { targetSprintDef } = resolveTargetSprint(targetSprintName, projectId);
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

    // 1. Evaluate per-item intake guardrails (emergency priority & late-runway limits)
    // against each entering item individually using its own priority, type, and estimate.
    for (const item of groupItems) {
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

    // 2. Evaluate sprint-wide zero-sum commitment capacity on the deduplicated union
    // of existing sprint items and proposed moves so parent estimates are never double-counted.
    const emergencyItems: WorkItem[] = [];
    const nonEmergencyItems: WorkItem[] = [];
    for (const item of groupItems) {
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
        const inTargetSprint =
          it.metadata?.sprint === targetSprintName ||
          (targetSprintDef.id && it.metadata?.sprint_id === targetSprintDef.id);
        if (inTargetSprint) {
          baselineMap.set(it.id, it);
        }
      }
      for (const it of emergencyItems) {
        baselineMap.set(it.id, it);
      }

      const resultingMap = new Map<string, WorkItem>(baselineMap);
      for (const it of nonEmergencyItems) {
        resultingMap.set(it.id, it);
      }

      const baselinePoints = calculateSprintLeafPoints(
        Array.from(baselineMap.values()),
        effectiveSettings
      );
      const resultingPoints = calculateSprintLeafPoints(
        Array.from(resultingMap.values()),
        effectiveSettings
      );

      if (resultingPoints > committedPoints && resultingPoints > baselinePoints) {
        const netAddedPoints = resultingPoints - baselinePoints;
        const requiredEjectionPoints = Math.max(
          1,
          Math.min(netAddedPoints, resultingPoints - committedPoints)
        );
        const remainingCapacity = Math.max(0, committedPoints - baselinePoints);
        const primaryItem = nonEmergencyItems[0];
        const incomingLeafPoints = calculateSprintLeafPoints(nonEmergencyItems, effectiveSettings);

        return {
          ok: false,
          error: `Sprint capacity exceeded by ${requiredEjectionPoints} points (Committed: ${committedPoints}, Current: ${baselinePoints}, Resulting: ${resultingPoints}, Remaining: ${remainingCapacity}). Required ejection: at least ${requiredEjectionPoints} unstarted points.`,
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
            requiredEjectionPoints,
            availableUnstartedItems: Array.from(baselineMap.values()).filter(
              (it) =>
                !movingIds.has(it.id) &&
                isUnstartedStatus(it.status, resolvedRules.unstarted_statuses)
            ),
          },
        };
      }
    }
  }

  return { ok: true };
}
