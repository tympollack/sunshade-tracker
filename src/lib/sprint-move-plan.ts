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
  isSprintActive,
  isUnstartedStatus,
  validateSprintIntakePure,
} from '@/lib/services/sprintGuardrailService';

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
}): SprintMoveValidationResult {
  const {
    itemsToMove,
    allItems,
    targetSprintName,
    resolveTargetSprint,
    getProjectSettings,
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

    const movingIds = new Set(groupItems.map((it) => it.id));
    const existingSprintItems = allItems.filter((it) => {
      if (projectId && it.project_id !== projectId) return false;
      if (movingIds.has(it.id)) return false;
      return (
        it.metadata?.sprint === targetSprintName ||
        (targetSprintDef.id && it.metadata?.sprint_id === targetSprintDef.id)
      );
    });

    const enteringPoints = calculateSprintLeafPoints(groupItems, effectiveSettings);
    const primaryItem = groupItems[0];
    const incomingItemForValidation: WorkItem = {
      ...primaryItem,
      metadata: {
        ...(primaryItem.metadata || {}),
        story_points: enteringPoints,
        [metricConfig.field_key]: enteringPoints,
      },
    };

    try {
      validateSprintIntakePure({
        sprint: targetSprintDef,
        currentSprintItems: existingSprintItems,
        incomingItem: incomingItemForValidation,
        rules: metricRules,
        options: {
          metricKey: metricConfig.field_key,
        },
      });
    } catch (err: any) {
      if (err instanceof SprintGuardrailError || err?.code) {
        if (err.code === 'SCOPE_OVERFLOW') {
          const currentActivePoints = calculateSprintLeafPoints(
            existingSprintItems,
            effectiveSettings
          );
          const committedPoints =
            targetSprintDef.committed_points ??
            (targetSprintDef as any).metadata?.committed_points ??
            0;
          const remainingCapacity = Math.max(0, committedPoints - currentActivePoints);
          const requiredEjectionPoints =
            err.required_ejection_points || Math.max(1, enteringPoints - remainingCapacity);

          return {
            ok: false,
            error: err.message || 'Active sprint capacity exceeded.',
            overflow: {
              incomingItem: primaryItem,
              sprintName: targetSprintName,
              requiredEjectionPoints,
              availableUnstartedItems: existingSprintItems.filter((it) =>
                isUnstartedStatus(it.status, metricRules?.unstarted_statuses)
              ),
            },
          };
        }

        return {
          ok: false,
          error: err.message || 'Item rejected by sprint guardrail policy.',
        };
      }
      throw err;
    }
  }

  return { ok: true };
}
