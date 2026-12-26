import { WorkItem, ProjectSettings, SprintDefinition, MetricRules } from '@/types/tracker';
import { calculateSprintLeafPoints } from '@/lib/sprint-utils';
import { resolveMetricRules, DEFAULT_METRIC_RULES } from './sprintAnalyticsService';

export interface SprintScopeData {
  id: string;
  name: string;
  status: 'planned' | 'active' | 'completed' | 'unplanned' | string;
  is_active?: boolean;
  started_at?: string | null;
  ends_at?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  committed_points?: number;
  metadata?: Record<string, any>;
  [key: string]: any;
}

export interface IntakeValidationOptions {
  ejectedItemIds?: string[];
  ejectedItems?: WorkItem[];
  enteringItems?: WorkItem[];
  effectiveEjectedItems?: WorkItem[];
  overrideP0?: boolean;
  isEmergency?: boolean;
  rules?: MetricRules;
  now?: Date | string | number;
  metricKey?: string;
}

export interface SprintCapacityProjection {
  baselinePoints: number;
  projectedPoints: number;
  afterSwapPoints: number;
  remainingCapacity: number;
  requiredEjectionPoints: number;
  isOverflow: boolean;
  isSwapSatisfied: boolean;
}

/**
 * Shared leaf-point capacity projection for both the move planner and server-side
 * atomic swap validation so parent-child leaf replacement is evaluated identically.
 */
export function evaluateProjectedSprintCapacity(params: {
  currentSprintItems: WorkItem[];
  incomingItems: WorkItem[];
  ejectedItems?: WorkItem[];
  committedPoints: number;
  metricKeyOrSettings?: string | ProjectSettings;
}): SprintCapacityProjection {
  const {
    currentSprintItems,
    incomingItems,
    ejectedItems = [],
    committedPoints,
    metricKeyOrSettings,
  } = params;

  const baselineMap = new Map<string, WorkItem>();
  for (const it of currentSprintItems) {
    if (it?.id) baselineMap.set(it.id, it);
  }

  const baselineList = Array.from(baselineMap.values());
  const baselinePoints = calculateSprintLeafPoints(baselineList, metricKeyOrSettings);

  const projectedMap = new Map<string, WorkItem>(baselineMap);
  for (const it of incomingItems) {
    if (it?.id) {
      projectedMap.set(it.id, it);
    }
  }
  const projectedList =
    incomingItems.some((it) => !it?.id)
      ? [...baselineList, ...incomingItems.filter((it) => !it?.id || !baselineMap.has(it.id))]
      : Array.from(projectedMap.values());
  const projectedPoints = calculateSprintLeafPoints(projectedList, metricKeyOrSettings);

  const ejectedIdSet = new Set(ejectedItems.map((it) => it?.id).filter(Boolean) as string[]);
  const afterSwapMap = new Map<string, WorkItem>();
  for (const it of baselineList) {
    if (!ejectedIdSet.has(it.id)) {
      afterSwapMap.set(it.id, it);
    }
  }
  for (const it of incomingItems) {
    if (it?.id) {
      afterSwapMap.set(it.id, it);
    }
  }
  const afterSwapList =
    incomingItems.some((it) => !it?.id)
      ? [
          ...baselineList.filter((it) => !ejectedIdSet.has(it.id)),
          ...incomingItems.filter((it) => !it?.id || !baselineMap.has(it.id)),
        ]
      : Array.from(afterSwapMap.values());
  const afterSwapPoints = calculateSprintLeafPoints(afterSwapList, metricKeyOrSettings);

  const remainingCapacity = Math.max(0, committedPoints - baselinePoints);
  const netAddedPoints = Math.max(0, projectedPoints - baselinePoints);
  const isOverflow = projectedPoints > committedPoints && projectedPoints > baselinePoints;
  const requiredEjectionPoints = isOverflow
    ? Math.max(1, Math.min(netAddedPoints, projectedPoints - committedPoints))
    : 0;
  const ejectedReduction = projectedPoints - afterSwapPoints;
  const isSwapSatisfied =
    !isOverflow ||
    afterSwapPoints <= committedPoints ||
    (baselinePoints > committedPoints && ejectedReduction >= requiredEjectionPoints);

  return {
    baselinePoints,
    projectedPoints,
    afterSwapPoints,
    remainingCapacity,
    requiredEjectionPoints,
    isOverflow,
    isSwapSatisfied,
  };
}

export interface IntakeValidationResult {
  valid: boolean;
  elapsed_ratio?: number;
  required_ejection_points: number;
  remaining_capacity?: number;
  current_active_points?: number;
  committed_points?: number;
  ejected_items?: WorkItem[];
  ejected_item_ids?: string[];
}

export class SprintGuardrailError extends Error {
  code: 'SCOPE_OVERFLOW' | 'LATE_RUNWAY_EXCEEDED' | 'ESTIMATE_LOCKED' | 'INVALID_EJECTION' | string;
  status: number;
  required_ejection_points?: number;
  details?: Record<string, any>;

  constructor(opts: {
    code: 'SCOPE_OVERFLOW' | 'LATE_RUNWAY_EXCEEDED' | 'ESTIMATE_LOCKED' | 'INVALID_EJECTION' | string;
    message: string;
    status?: number;
    required_ejection_points?: number;
    details?: Record<string, any>;
  }) {
    super(opts.message);
    this.name = 'SprintGuardrailError';
    this.code = opts.code;
    this.status = opts.status ?? (opts.code === 'INVALID_EJECTION' ? 400 : 409);
    this.required_ejection_points = opts.required_ejection_points;
    this.details = opts.details;
  }
}

/**
 * Standard unstarted / backlog status identifiers.
 */
export const UNSTARTED_STATUSES = new Set([
  'not_started',
  'todo',
  'unplanned',
  'backlog',
  'open',
  'planned',
  'pitch_backlog',
]);

/**
 * Check if a status represents an unstarted work item eligible for ejection.
 */
export function isUnstartedStatus(
  status?: string | null,
  customStatuses?: string[] | Set<string>
): boolean {
  if (!status) return true;
  const normalized = status.toLowerCase().trim();
  if (customStatuses) {
    if (customStatuses instanceof Set) {
      return customStatuses.has(normalized);
    }
    return customStatuses.some((s) => s.toLowerCase().trim() === normalized);
  }
  return UNSTARTED_STATUSES.has(normalized);
}

/**
 * Check whether a sprint is considered active.
 */
export function isSprintActive(sprint?: Partial<SprintScopeData> | null): boolean {
  if (!sprint) return false;
  if (sprint.is_active === true) return true;
  if (sprint.is_current === true) return true;
  const st = String(sprint.status || '').toLowerCase().trim();
  return st === 'active' || st === 'in_progress';
}

function parseSprintEndBoundaryMs(endsAt: string | number | Date): number {
  if (typeof endsAt === 'string') {
    const trimmed = endsAt.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const [y, m, d] = trimmed.split('-').map(Number);
      const check = new Date(Date.UTC(y, m - 1, d));
      if (
        isNaN(check.getTime()) ||
        check.getUTCFullYear() !== y ||
        check.getUTCMonth() !== m - 1 ||
        check.getUTCDate() !== d
      ) {
        return NaN;
      }
      // Date-only sprint end dates are inclusive calendar days ending at midnight the next UTC day.
      return Date.UTC(y, m - 1, d + 1);
    }
  }
  return new Date(endsAt).getTime();
}

/**
 * Calculates elapsed sprint ratio: (now - started_at) / (ends_at - started_at).
 * Returns a number between 0.0 and 1.0 (or greater if past ends_at).
 */
export function calculateElapsedRatio(
  startedAt?: string | number | Date | null,
  endsAt?: string | number | Date | null,
  nowTime?: string | number | Date | null
): number {
  if (!startedAt || !endsAt) return 0.0;

  const startMs = new Date(startedAt).getTime();
  const endMs = parseSprintEndBoundaryMs(endsAt);
  const nowMs = nowTime ? new Date(nowTime).getTime() : Date.now();

  if (isNaN(startMs) || isNaN(endMs) || isNaN(nowMs)) return 0.0;
  if (endMs <= startMs) return 1.0;

  const ratio = (nowMs - startMs) / (endMs - startMs);
  return Math.max(0.0, ratio);
}

/**
 * Extracts numeric work metric points from item metadata or root attributes.
 */
export function extractStoryPoints(
  item?: Partial<WorkItem> | any,
  metricKey?: string
): number {
  if (!item) return 0;
  const p = metricKey
    ? (item.metadata?.[metricKey] ?? item?.[metricKey] ?? (metricKey === 'story_points' ? (item.metadata?.points ?? item.metadata?.estimate) : undefined))
    : (item.metadata?.story_points ?? item.story_points ?? item.points ?? item.metadata?.points ?? item.metadata?.estimate);
  const num = Number(p);
  return isNaN(num) || num < 0 ? 0 : num;
}

/**
 * Checks if work item is a feature / story type subject to late runway sizing.
 */
export function isFeatureStory(
  item?: Partial<WorkItem> | any,
  customFeatureTypes?: string[]
): boolean {
  if (!item) return false;
  const type = String(item.item_type || item.type || item.metadata?.item_type || '').toLowerCase().trim();
  if (customFeatureTypes && customFeatureTypes.length > 0) {
    return customFeatureTypes.some((t) => t.toLowerCase().trim() === type);
  }
  return type === 'story' || type === 'feature';
}

/**
 * Checks whether an item carries a configured emergency override priority.
 */
export function isEmergencyPriority(
  item?: Partial<WorkItem> | any,
  rulesParam?: MetricRules
): boolean {
  if (!item) return false;
  const rules = resolveMetricRules(rulesParam);
  const itemPriority = String(item.metadata?.priority || item.priority || '')
    .toUpperCase()
    .trim();
  if (!itemPriority) return false;
  return (rules.emergency_priorities || []).some(
    (p: string) => p.toUpperCase().trim() === itemPriority
  );
}

/**
 * Pure validation engine for sprint intake. Isolated with 0 external database calls.
 */
export function validateSprintIntakePure(params: {
  sprint: Partial<SprintScopeData>;
  currentSprintItems: WorkItem[];
  incomingItem: Partial<WorkItem> | any;
  options?: IntakeValidationOptions;
  rules?: MetricRules;
}): IntakeValidationResult {
  const { sprint, currentSprintItems, incomingItem, options } = params;
  const rules = resolveMetricRules(
    params.rules ||
      options?.rules ||
      sprint?.metadata?.metric_rules ||
      sprint?.metadata?.sprint_metrics ||
      sprint?.metadata
  );

  const metricKey =
    options?.metricKey ||
    (params as any).metricKey ||
    sprint?.metadata?.work_metric_config?.field_key ||
    sprint?.metadata?.work_unit_field;

  // 1. Check Emergency Override flag (using configured emergency priorities)
  const isEmergency = isEmergencyPriority(incomingItem, rules);

  if (isEmergency) {
    return {
      valid: true,
      required_ejection_points: 0,
      ejected_items: options?.ejectedItems || [],
      ejected_item_ids: options?.ejectedItemIds || [],
    };
  }

  // If sprint is not active, guardrails do not block intake
  if (!isSprintActive(sprint)) {
    return {
      valid: true,
      required_ejection_points: 0,
      ejected_items: options?.ejectedItems || [],
      ejected_item_ids: options?.ejectedItemIds || [],
    };
  }

  // 2. Guardrail 2: Late-Sprint Runway Rules
  // Calculate elapsed sprint timeline: elapsed_ratio = (now() - started_at) / (ends_at - started_at)
  const startedAt = sprint.started_at || sprint.start_date;
  const endsAt = sprint.ends_at || sprint.end_date;
  let elapsedRatio = 0.0;

  if (startedAt && endsAt) {
    elapsedRatio = calculateElapsedRatio(startedAt, endsAt, options?.now);

    const runwayCutoff = rules.runway_cutoff !== undefined ? rules.runway_cutoff : rules.late_runway_threshold;
    const lateCap = rules.late_inflow_cap !== undefined ? rules.late_inflow_cap : rules.late_runway_max_points;
    const isLateInflowEnforced =
      runwayCutoff !== null &&
      lateCap !== null &&
      rules.enforce_late_inflow_caps !== false;

    // If late inflow enforcement is active and elapsed_ratio > runwayCutoff, enforce strict sizing:
    if (isLateInflowEnforced && runwayCutoff !== null && lateCap !== null && elapsedRatio > runwayCutoff) {
      const incomingPoints = extractStoryPoints(incomingItem, metricKey);
      const incomingType = String(incomingItem.item_type || incomingItem.type || incomingItem.metadata?.item_type || '').toLowerCase().trim();
      const isAllowedLateType = (rules.allowed_late_types || []).some((t) => t.toLowerCase().trim() === incomingType);
      const isFeature = isFeatureStory(incomingItem, rules.feature_story_types);

      if ((isFeature || !isAllowedLateType) && incomingPoints > lateCap) {
        const thresholdPercent = Math.round(runwayCutoff * 100);
        const remainingPercent = 100 - thresholdPercent;
        throw new SprintGuardrailError({
          code: 'LATE_RUNWAY_EXCEEDED',
          status: 409,
          message: `Late-sprint runway threshold exceeded (${(elapsedRatio * 100).toFixed(1)}% elapsed > ${thresholdPercent}%). New feature stories are capped at ${lateCap} story points during the final ${remainingPercent}% of the sprint. Only non-feature chores, test debt, or documentation tasks may exceed ${lateCap} points.`,
          details: {
            elapsed_ratio: elapsedRatio,
            threshold: runwayCutoff,
            max_points: lateCap,
            incoming_points: incomingPoints,
            item_type: incomingItem.item_type || incomingItem.type || 'story',
          },
        });
      }
    }
  }

  // 3. Guardrail 1: Strict Zero-Sum Swap API
  // Invariant: Total Active Points <= Sprint Commitment (if rules.enforce_zero_sum is true)
  const committedPoints = sprint.committed_points ?? sprint.metadata?.committed_points;

  if (rules.enforce_zero_sum && committedPoints !== undefined && committedPoints !== null) {
    const enteringItems: WorkItem[] =
      options?.enteringItems && options.enteringItems.length > 0
        ? options.enteringItems
        : [incomingItem as WorkItem];
    const enteringIdSet = new Set(enteringItems.map((it) => it?.id).filter(Boolean));
    const enteringExtSet = new Set(enteringItems.map((it) => it?.external_ref_id).filter(Boolean));

    // Current points in sprint (filtering out entering items if already present in currentSprintItems)
    const existingSprintItems = (currentSprintItems || []).filter((it) => {
      if (it.id && enteringIdSet.has(it.id)) return false;
      if (it.external_ref_id && enteringExtSet.has(it.external_ref_id)) {
        return false;
      }
      return true;
    });

    // Check if ejection candidates are provided for atomic ejection
    const candidateEjections: WorkItem[] = [];

    if (options?.ejectedItems && options.ejectedItems.length > 0) {
      candidateEjections.push(...options.ejectedItems);
    } else if (options?.ejectedItemIds && options.ejectedItemIds.length > 0) {
      const idSet = new Set(options.ejectedItemIds);
      for (const it of existingSprintItems) {
        if (idSet.has(it.id) || (it.external_ref_id && idSet.has(it.external_ref_id))) {
          candidateEjections.push(it);
        }
      }
    }

    // Always validate ejection candidates: must belong to the sprint and be in an unstarted status
    let totalEjectedPoints = 0;
    for (const ejected of candidateEjections) {
      const itemSprint = ejected.metadata?.sprint || (ejected as any).sprint;
      const itemSprintId = ejected.metadata?.sprint_id;
      const matchesSprint =
        (sprint.name && itemSprint === sprint.name) ||
        (sprint.id && (itemSprintId === sprint.id || itemSprint === sprint.id)) ||
        existingSprintItems.some((it) => it.id === ejected.id);

      if (!matchesSprint) {
        throw new SprintGuardrailError({
          code: 'INVALID_EJECTION',
          status: 400,
          message: `Cannot eject item '${ejected.title || ejected.id}': item does not belong to active sprint '${sprint.name || sprint.id}'.`,
          details: {
            invalid_item_id: ejected.id,
            sprint: sprint.name || sprint.id,
          },
        });
      }

      if (!isUnstartedStatus(ejected.status, rules.unstarted_statuses)) {
        throw new SprintGuardrailError({
          code: 'INVALID_EJECTION',
          status: 400,
          message: `Cannot eject item '${ejected.title || ejected.id}' (status: ${ejected.status}). Only unstarted items can be ejected back to the backlog.`,
          details: {
            invalid_item_id: ejected.id,
            status: ejected.status,
          },
        });
      }
      totalEjectedPoints += extractStoryPoints(ejected, metricKey);
    }

    const effectiveEjected =
      options?.effectiveEjectedItems && options.effectiveEjectedItems.length > 0
        ? options.effectiveEjectedItems
        : candidateEjections;

    const projection = evaluateProjectedSprintCapacity({
      currentSprintItems: existingSprintItems,
      incomingItems: enteringItems,
      ejectedItems: effectiveEjected,
      committedPoints,
      metricKeyOrSettings: metricKey,
    });

    const incomingPoints =
      options?.enteringItems && options.enteringItems.length > 0
        ? Math.max(0, projection.projectedPoints - projection.baselinePoints)
        : extractStoryPoints(incomingItem, metricKey);

    if (projection.isOverflow) {
      if (!projection.isSwapSatisfied) {
        throw new SprintGuardrailError({
          code: 'SCOPE_OVERFLOW',
          status: 409,
          required_ejection_points: projection.requiredEjectionPoints,
          message: `Sprint capacity exceeded by ${projection.requiredEjectionPoints} points (Committed: ${committedPoints}, Current: ${projection.baselinePoints}, Incoming: ${incomingPoints}, Remaining: ${projection.remainingCapacity}). Required ejection: at least ${projection.requiredEjectionPoints} unstarted points. Provided: ${totalEjectedPoints} points.`,
          details: {
            code: 'SCOPE_OVERFLOW',
            required_ejection_points: projection.requiredEjectionPoints,
            committed_points: committedPoints,
            current_active_points: projection.baselinePoints,
            remaining_capacity: projection.remainingCapacity,
            incoming_points: incomingPoints,
            projected_points: projection.projectedPoints,
            after_swap_points: projection.afterSwapPoints,
            ejected_points: totalEjectedPoints,
          },
        });
      }

      return {
        valid: true,
        elapsed_ratio: elapsedRatio,
        required_ejection_points: projection.requiredEjectionPoints,
        remaining_capacity: projection.remainingCapacity,
        current_active_points: projection.baselinePoints,
        committed_points: committedPoints,
        ejected_items: candidateEjections,
        ejected_item_ids: candidateEjections.map((it) => it.id),
      };
    }

    return {
      valid: true,
      elapsed_ratio: elapsedRatio,
      required_ejection_points: 0,
      remaining_capacity: projection.remainingCapacity,
      current_active_points: projection.baselinePoints,
      committed_points: committedPoints,
      ejected_items: candidateEjections,
      ejected_item_ids: candidateEjections.map((it) => it.id),
    };
  }

  return {
    valid: true,
    elapsed_ratio: elapsedRatio,
    required_ejection_points: 0,
  };
}

/**
 * Guardrail 3 (Immutable Estimates):
 * Validates that story_points are not changed while an item is in an active sprint.
 * Respects configured `lock_estimates_in_active_sprint` rule (default: true).
 */
export function validateEstimateImmutability(
  currentItem: Partial<WorkItem>,
  incomingMetadata: Record<string, any>,
  sprint?: Partial<SprintScopeData> | null,
  rulesParam?: MetricRules
): void {
  const rules = resolveMetricRules(
    rulesParam || sprint?.metadata?.metric_rules || sprint?.metadata?.sprint_metrics || sprint?.metadata
  );

  // If estimate locking is disabled via configured settings, permit update
  if (!rules.lock_estimates_in_active_sprint) return;

  const oldPoints = currentItem.metadata?.story_points ?? currentItem.metadata?.points;
  const newPoints = incomingMetadata?.story_points ?? incomingMetadata?.points;

  // If estimates did not change, always allow
  if (oldPoints === undefined && newPoints === undefined) return;
  if (String(oldPoints ?? '') === String(newPoints ?? '')) return;

  if (sprint && isSprintActive(sprint)) {
    throw new SprintGuardrailError({
      code: 'ESTIMATE_LOCKED',
      status: 409,
      message: 'Estimates locked while sprint is active: cannot modify story_points or points on active sprint items',
      details: {
        item_id: currentItem.id,
        before: oldPoints,
        after: newPoints,
        sprint: sprint.name,
      },
    });
  }
}

