import {
  getWorkMetricConfig,
  type IngestConflictEntry,
  type IngestDiscrepancy,
  type IngestItemPayload,
  type IngestMergeStrategy,
  type ProjectSettings,
} from '@/types/tracker';

/**
 * Status IDs always classified as initial/unstarted when protecting live
 * workflow progress from stale ingest regressions.
 */
export const INITIAL_STATUS_IDS = new Set([
  'not_started',
  'backlog',
  'planned',
  'pitch_backlog',
]);

export function isPlainObject(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function cloneValue(value: unknown): any {
  if (Array.isArray(value)) {
    return value.map(cloneValue);
  }
  if (isPlainObject(value)) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(k)) continue;
      out[k] = cloneValue(v);
    }
    return out;
  }
  return value;
}

/**
 * Deep-merges incoming metadata into existing metadata JSONB without losing
 * omitted keys in existing nested objects. Arrays and primitives in `incoming`
 * replace `existing` when explicitly provided; `undefined` values are skipped.
 */
export function deepMergeMetadata(
  existing: Record<string, any> | null | undefined,
  incoming: Record<string, any> | null | undefined
): Record<string, any> {
  const result = isPlainObject(existing) ? cloneValue(existing) : {};
  if (!isPlainObject(incoming)) {
    return result;
  }

  for (const [key, value] of Object.entries(incoming)) {
    if (UNSAFE_KEYS.has(key) || value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = deepMergeMetadata(result[key], value);
    } else {
      result[key] = cloneValue(value);
    }
  }

  return result;
}

function stableStringify(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export function metadataValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    typeof a === 'number' &&
    typeof b === 'number' &&
    Number.isNaN(a) &&
    Number.isNaN(b)
  ) {
    return true;
  }
  if (
    (typeof a === 'number' || (typeof a === 'string' && a.trim() !== '')) &&
    (typeof b === 'number' || (typeof b === 'string' && b.trim() !== ''))
  ) {
    const numA = Number(a);
    const numB = Number(b);
    if (Number.isFinite(numA) && Number.isFinite(numB)) {
      return numA === numB;
    }
  }
  return stableStringify(a) === stableStringify(b);
}

/**
 * Resolves the project's initial (first-column) status ID.
 */
export function getProjectInitialStatus(settings?: ProjectSettings | Record<string, any> | null): string {
  const statuses = Array.isArray(settings?.statuses) ? settings.statuses : [];
  if (statuses.length === 0) return 'not_started';

  let best = statuses[0];
  for (let i = 1; i < statuses.length; i++) {
    const candidate = statuses[i];
    if (!candidate?.id) continue;
    const bestOrder = typeof best?.order === 'number' ? best.order : Number.POSITIVE_INFINITY;
    const candOrder = typeof candidate.order === 'number' ? candidate.order : Number.POSITIVE_INFINITY;
    if (candOrder < bestOrder) {
      best = candidate;
    }
  }
  return typeof best?.id === 'string' && best.id.trim()
    ? best.id.trim().toLowerCase()
    : 'not_started';
}

/**
 * Returns true if the given status is considered an initial/backlog status
 * (as opposed to active, review, or completed workflow progress).
 * Explicit project `lifecycle_category` and `is_completed` always take precedence
 * over built-in IDs and first-column position.
 */
export function isInitialStatus(
  status: string | null | undefined,
  settings?: ProjectSettings | Record<string, any> | null
): boolean {
  if (!status || typeof status !== 'string') return true;
  const normalized = status.trim().toLowerCase();
  if (!normalized) return true;

  const statuses = Array.isArray(settings?.statuses) ? settings.statuses : [];
  const matched = statuses.find(
    (s: any) => s && typeof s.id === 'string' && s.id.trim().toLowerCase() === normalized
  );
  if (matched) {
    if (typeof matched.lifecycle_category === 'string' && matched.lifecycle_category.trim()) {
      return matched.lifecycle_category.trim().toLowerCase() === 'unstarted';
    }
    if (matched.is_completed === true) {
      return false;
    }
  }

  if (INITIAL_STATUS_IDS.has(normalized)) return true;

  const projectInitial = getProjectInitialStatus(settings);
  if (normalized === projectInitial) return true;

  return false;
}

/**
 * Merges newly detected ingest discrepancies into an existing item's
 * `metadata.ingest_conflicts` array, deduplicating by `field` and clearing any
 * fields explicitly resolved (matching live value or overridden) by the current import.
 */
export function mergeIngestConflicts(
  existingConflicts: unknown,
  newDiscrepancies: IngestDiscrepancy[],
  detectedAt: string,
  resolvedFields: Iterable<string> = []
): IngestConflictEntry[] {
  const existing = Array.isArray(existingConflicts)
    ? existingConflicts.filter((c): c is IngestConflictEntry => isPlainObject(c) && typeof c.field === 'string')
    : [];

  const byField = new Map<string, IngestConflictEntry>();
  for (const entry of existing) {
    byField.set(entry.field, entry);
  }

  for (const field of resolvedFields) {
    byField.delete(field);
  }

  for (const disc of newDiscrepancies) {
    if (disc.resolution !== 'preserved_existing') continue;
    byField.set(disc.field, {
      ...disc,
      detected_at: detectedAt,
    });
  }

  return Array.from(byField.values());
}

/**
 * Returns the estimate metadata keys protected on active/completed items.
 * When the configured work metric is `story_points`, includes legacy aliases
 * `points` and `estimate` so imports cannot replace or shadow them.
 */
export function getProtectedEstimateKeys(
  settings?: ProjectSettings | Record<string, any> | null
): string[] {
  const metricKey = getWorkMetricConfig(settings as ProjectSettings | null).field_key || 'story_points';
  return metricKey === 'story_points'
    ? ['story_points', 'points', 'estimate']
    : [metricKey];
}

export interface ResolveIngestItemParams {
  item: IngestItemPayload;
  prior: Record<string, any> | null;
  mergeStrategy: IngestMergeStrategy;
  resolvedExternalRefId: string | null;
  resolvedIncomingParentId: string | null;
  existingParentRef?: string | null;
  tenantId: string;
  projectId: string;
  settings?: ProjectSettings | Record<string, any> | null;
  defaultType: string;
  defaultStatus: string;
  currentOrder: number;
  overrideSprint?: string | null;
  overrideAssignee?: string | null;
  isSprintClosed?: (sprintVal?: string | null) => boolean;
  nowIso?: string;
}

export interface ResolvedIngestItemResult {
  itemPayload: Record<string, any>;
  discrepancies: IngestDiscrepancy[];
  hasChanges: boolean;
  isCreate: boolean;
  isRestore: boolean;
}

/**
 * Computes the target `tracker.work_items` payload and discrepancy list for a
 * single ingested item under `'preserve_existing'` (default) or `'overwrite'`.
 */
export function resolveIngestItemPayload(
  params: ResolveIngestItemParams
): ResolvedIngestItemResult {
  const {
    item,
    prior,
    mergeStrategy,
    resolvedExternalRefId,
    resolvedIncomingParentId,
    existingParentRef = null,
    tenantId,
    projectId,
    settings,
    defaultType,
    defaultStatus,
    currentOrder,
    overrideSprint,
    overrideAssignee,
    isSprintClosed = () => false,
    nowIso = new Date().toISOString(),
  } = params;

  const isCreate = !prior;
  const isRestore = Boolean(prior && prior.deleted_at !== null && prior.deleted_at !== undefined);
  const isActiveExisting = Boolean(prior && !isRestore);
  const discrepancies: IngestDiscrepancy[] = [];
  const resolvedFields = new Set<string>();

  const applyAssigneeOverride = (fallback: string | null): string | null => {
    if (overrideAssignee === undefined) return fallback;
    if (overrideAssignee === '__unassigned__' || overrideAssignee === null || overrideAssignee === '') {
      return null;
    }
    return overrideAssignee;
  };

  const applySprintOverrideAndGuard = (meta: Record<string, any>): Record<string, any> => {
    const out = { ...meta };
    if (overrideSprint !== undefined) {
      if (overrideSprint === '__none__' || overrideSprint === null) {
        delete out.sprint;
        delete out.sprint_id;
      } else if (overrideSprint) {
        out.sprint = overrideSprint;
      }
    }
    if (typeof out.sprint === 'string' && isSprintClosed(out.sprint)) {
      delete out.sprint;
    }
    return out;
  };

  // Create or explicit overwrite mode: full replacement semantics
  if (isCreate || mergeStrategy === 'overwrite') {
    const rawIncomingMeta = isPlainObject(item.metadata) ? cloneValue(item.metadata) : {};
    // Caller-supplied ingest_conflicts are never trusted; only server conflict detection writes them.
    delete rawIncomingMeta.ingest_conflicts;
    const effectiveMetadata = applySprintOverrideAndGuard(rawIncomingMeta);
    const hasParentRef =
      typeof item.parent_ref_id === 'string' && item.parent_ref_id.trim().length > 0;

    const itemPayload: Record<string, any> = {
      tenant_id: tenantId,
      project_id: projectId,
      parent_id: hasParentRef ? resolvedIncomingParentId : null,
      external_ref_id: resolvedExternalRefId || null,
      item_type: item.item_type || defaultType,
      status: item.status || defaultStatus,
      title: item.title,
      description: item.description ?? null,
      assignee: applyAssigneeOverride(item.assignee || null),
      order_index: item.order_index ?? currentOrder,
      metadata: effectiveMetadata,
      updated_at: nowIso,
    };

    const hasChanges =
      isCreate ||
      isRestore ||
      prior.title !== itemPayload.title ||
      (prior.description ?? null) !== (itemPayload.description ?? null) ||
      prior.item_type !== itemPayload.item_type ||
      prior.status !== itemPayload.status ||
      (prior.assignee ?? null) !== (itemPayload.assignee ?? null) ||
      (prior.parent_id ?? null) !== (itemPayload.parent_id ?? null) ||
      (item.order_index !== undefined && prior.order_index !== itemPayload.order_index) ||
      stableStringify(prior.metadata || {}) !== stableStringify(itemPayload.metadata || {});

    if (!hasChanges && prior?.updated_at) {
      itemPayload.updated_at = prior.updated_at;
    }

    return {
      itemPayload,
      discrepancies,
      hasChanges,
      isCreate,
      isRestore,
    };
  }

  // Non-destructive patch & deep-merge mode (`preserve_existing`)
  const priorMeta = isPlainObject(prior.metadata) ? prior.metadata : {};
  const incomingMeta = isPlainObject(item.metadata) ? cloneValue(item.metadata) : {};

  // Never allow callers to forge or overwrite server-managed ingest_conflicts
  delete incomingMeta.ingest_conflicts;

  // Strip closed sprint from incoming metadata before merge so it never clobbers a valid existing sprint
  // (while preserving any closed sprint already stored on priorMeta!).
  if (typeof incomingMeta.sprint === 'string' && isSprintClosed(incomingMeta.sprint)) {
    delete incomingMeta.sprint;
  }

  // 1. Status with stale regression protection
  let nextStatus: string = prior.status || defaultStatus;
  if (item.status !== undefined && item.status !== null && String(item.status).trim() !== '') {
    const incomingStatus = String(item.status).trim();
    if (
      isActiveExisting &&
      !isInitialStatus(prior.status, settings) &&
      isInitialStatus(incomingStatus, settings) &&
      prior.status !== incomingStatus
    ) {
      nextStatus = prior.status;
      discrepancies.push({
        external_ref_id: resolvedExternalRefId,
        field: 'status',
        existing_value: prior.status,
        incoming_value: incomingStatus,
        resolution: 'preserved_existing',
        reason: 'STALE_STATUS_REGRESSION',
      });
    } else {
      nextStatus = incomingStatus;
      resolvedFields.add('status');
    }
  }

  // 2. Assignee with override protection (explicit request-level override_assignee still wins)
  let nextAssignee: string | null = prior.assignee ?? null;
  if (overrideAssignee !== undefined) {
    nextAssignee = applyAssigneeOverride(prior.assignee ?? null);
    resolvedFields.add('assignee');
  } else if (item.assignee !== undefined) {
    const normalizedIncoming =
      item.assignee === null || String(item.assignee).trim() === ''
        ? null
        : String(item.assignee).trim();
    if (
      isActiveExisting &&
      prior.assignee &&
      normalizedIncoming !== null &&
      prior.assignee !== normalizedIncoming
    ) {
      nextAssignee = prior.assignee;
      discrepancies.push({
        external_ref_id: resolvedExternalRefId,
        field: 'assignee',
        existing_value: prior.assignee,
        incoming_value: normalizedIncoming,
        resolution: 'preserved_existing',
        reason: 'ASSIGNEE_OVERRIDE_BLOCKED',
      });
    } else if (normalizedIncoming !== null) {
      nextAssignee = normalizedIncoming;
      resolvedFields.add('assignee');
    } else {
      if (isActiveExisting && prior.assignee) {
        nextAssignee = prior.assignee;
        discrepancies.push({
          external_ref_id: resolvedExternalRefId,
          field: 'assignee',
          existing_value: prior.assignee,
          incoming_value: null,
          resolution: 'preserved_existing',
          reason: 'ASSIGNEE_OVERRIDE_BLOCKED',
        });
      } else {
        nextAssignee = null;
        resolvedFields.add('assignee');
      }
    }
  }

  // 3. Parent relationship preservation and reparenting detection
  let nextParentId: string | null = prior.parent_id ?? null;
  const rawParentRef = item.parent_ref_id;
  const hasExplicitParentRef = typeof rawParentRef === 'string' && rawParentRef.trim().length > 0;
  const hasExplicitNullParent = rawParentRef === null;

  if (hasExplicitNullParent) {
    if (isActiveExisting && prior.parent_id) {
      nextParentId = prior.parent_id;
      discrepancies.push({
        external_ref_id: resolvedExternalRefId,
        field: 'parent_ref_id',
        existing_value: existingParentRef || prior.parent_id,
        incoming_value: null,
        incoming_parent_id: null,
        resolution: 'preserved_existing',
        reason: 'PARENT_REPARENT_BLOCKED',
      });
    } else {
      nextParentId = null;
      resolvedFields.add('parent_ref_id');
    }
  } else if (hasExplicitParentRef) {
    const trimmedParentRef = rawParentRef.trim();
    if (isActiveExisting && prior.parent_id) {
      const sameParent =
        (resolvedIncomingParentId !== null && resolvedIncomingParentId === prior.parent_id) ||
        (existingParentRef !== null && existingParentRef === trimmedParentRef);
      if (!sameParent) {
        nextParentId = prior.parent_id;
        discrepancies.push({
          external_ref_id: resolvedExternalRefId,
          field: 'parent_ref_id',
          existing_value: existingParentRef || prior.parent_id,
          incoming_value: trimmedParentRef,
          incoming_parent_id: resolvedIncomingParentId ?? null,
          resolution: 'preserved_existing',
          reason: 'PARENT_REPARENT_BLOCKED',
        });
      } else {
        resolvedFields.add('parent_ref_id');
      }
    } else if (resolvedIncomingParentId) {
      nextParentId = resolvedIncomingParentId;
      resolvedFields.add('parent_ref_id');
    }
  }

  // 4. Story points / work metric change detection on already-started/completed items
  //    (protects canonical `story_points` AND legacy aliases `points` / `estimate` from shadowing).
  const estimateKeys = getProtectedEstimateKeys(settings);
  const existingEstimateValue = estimateKeys
    .map((key) => priorMeta[key])
    .find((val) => val !== undefined && val !== null);

  if (isActiveExisting && !isInitialStatus(prior.status, settings) && existingEstimateValue !== undefined) {
    for (const key of estimateKeys) {
      if (
        Object.prototype.hasOwnProperty.call(incomingMeta, key) &&
        incomingMeta[key] !== undefined
      ) {
        const incomingVal = incomingMeta[key];
        const fieldName = `metadata.${key}`;
        if (!metadataValuesEqual(existingEstimateValue, incomingVal)) {
          discrepancies.push({
            external_ref_id: resolvedExternalRefId,
            field: fieldName,
            existing_value: existingEstimateValue,
            incoming_value: incomingVal,
            resolution: 'preserved_existing',
            reason: 'STORY_POINTS_CHANGE_ON_ACTIVE_ITEM',
          });
          // Preserve existing estimate and prevent alias shadowing during deep-merge
          delete incomingMeta[key];
        } else {
          resolvedFields.add(fieldName);
        }
      }
    }
  } else {
    for (const key of estimateKeys) {
      if (
        Object.prototype.hasOwnProperty.call(incomingMeta, key) &&
        incomingMeta[key] !== undefined
      ) {
        resolvedFields.add(`metadata.${key}`);
      }
    }
  }

  // 5. Deep-merge metadata and apply explicit sprint override if specified
  //    (never strip an existing closed sprint preserved from `priorMeta`!)
  let effectiveMetadata = deepMergeMetadata(priorMeta, incomingMeta);
  if (overrideSprint !== undefined) {
    if (overrideSprint === '__none__' || overrideSprint === null) {
      delete effectiveMetadata.sprint;
      delete effectiveMetadata.sprint_id;
    } else if (overrideSprint && !isSprintClosed(overrideSprint)) {
      effectiveMetadata.sprint = overrideSprint;
    }
  }

  // Merge new discrepancies and clear any fields explicitly resolved by this import
  if (discrepancies.length > 0 || (Array.isArray(priorMeta.ingest_conflicts) && resolvedFields.size > 0)) {
    const mergedConflicts = mergeIngestConflicts(
      priorMeta.ingest_conflicts,
      discrepancies,
      nowIso,
      resolvedFields
    );
    if (mergedConflicts.length > 0) {
      effectiveMetadata = {
        ...effectiveMetadata,
        ingest_conflicts: mergedConflicts,
      };
    } else {
      const cleaned = { ...effectiveMetadata };
      delete cleaned.ingest_conflicts;
      effectiveMetadata = cleaned;
    }
  }

  const nextTitle = item.title !== undefined ? item.title : prior.title;
  const nextDescription =
    item.description !== undefined ? item.description : (prior.description ?? null);
  const nextItemType =
    item.item_type !== undefined && item.item_type
      ? item.item_type
      : (prior.item_type || defaultType);
  const nextOrderIndex =
    item.order_index !== undefined ? item.order_index : (prior.order_index ?? currentOrder);

  const hasMetadataChanged =
    stableStringify(priorMeta) !== stableStringify(effectiveMetadata);

  const hasChanges =
    isRestore ||
    prior.title !== nextTitle ||
    (prior.description ?? null) !== (nextDescription ?? null) ||
    prior.item_type !== nextItemType ||
    prior.status !== nextStatus ||
    (prior.assignee ?? null) !== (nextAssignee ?? null) ||
    (prior.parent_id ?? null) !== (nextParentId ?? null) ||
    prior.order_index !== nextOrderIndex ||
    hasMetadataChanged;

  const itemPayload: Record<string, any> = {
    tenant_id: tenantId,
    project_id: projectId,
    parent_id: nextParentId,
    external_ref_id: resolvedExternalRefId || prior.external_ref_id || null,
    item_type: nextItemType,
    status: nextStatus,
    title: nextTitle,
    description: nextDescription,
    assignee: nextAssignee,
    order_index: nextOrderIndex,
    metadata: effectiveMetadata,
    updated_at: hasChanges ? nowIso : (prior.updated_at || nowIso),
  };

  return {
    itemPayload,
    discrepancies,
    hasChanges,
    isCreate,
    isRestore,
  };
}
