import type { ProjectSettings, TransitionGuard, TransitionGuardCondition } from '@/types/tracker';
import { matchesCondition, resolveFieldValue, isBlankValue } from './predicateEvaluator';

export interface TransitionGuardValidationResult {
  allowed: boolean;
  violations: string[];
  errors: string[];
}

export interface UnmetGuardRequirement {
  guardId: string;
  guardName?: string;
  targetStatus: string;
  targetStatusLabel: string;
  field: string;
  fieldKey: string;
  operator: string;
  message: string;
}

/**
 * Unwraps projectSettings in case a caller passes `{ settings: ProjectSettings }` or `TransitionGuard[]`.
 */
function normalizeSettingsInput(
  projectSettings?: ProjectSettings | { settings?: ProjectSettings } | TransitionGuard[] | null
): { settings: Partial<ProjectSettings>; guards: TransitionGuard[] } {
  if (!projectSettings) {
    return { settings: {}, guards: [] };
  }
  if (Array.isArray(projectSettings)) {
    return { settings: { transition_guards: projectSettings }, guards: projectSettings };
  }
  if (
    typeof projectSettings === 'object' &&
    'settings' in projectSettings &&
    projectSettings.settings &&
    typeof projectSettings.settings === 'object' &&
    !('transition_guards' in projectSettings)
  ) {
    const unwrapped = projectSettings.settings as Partial<ProjectSettings>;
    return {
      settings: unwrapped,
      guards: Array.isArray(unwrapped.transition_guards) ? unwrapped.transition_guards : [],
    };
  }
  const settingsObj = projectSettings as Partial<ProjectSettings>;
  return {
    settings: settingsObj,
    guards: Array.isArray(settingsObj.transition_guards) ? settingsObj.transition_guards : [],
  };
}

/**
 * Resolves mustache tokens in `target_status` (e.g., `{{settings.workflow.review_status}}`)
 * against the project's settings object.
 */
export function resolveGuardTargetStatus(
  targetStatus: string,
  projectSettings?: ProjectSettings | Record<string, any> | null
): string {
  if (!targetStatus || typeof targetStatus !== 'string') return '';
  const trimmed = targetStatus.trim();
  if (!trimmed.includes('{{')) return trimmed;

  const { settings } = normalizeSettingsInput(projectSettings as any);

  return trimmed.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, rawPath: string) => {
    let path = rawPath.trim();
    if (path.startsWith('settings.')) {
      path = path.slice('settings.'.length);
    }

    const parts = path.split('.');
    let current: any = settings;
    for (const part of parts) {
      if (current === null || current === undefined || typeof current !== 'object') {
        current = undefined;
        break;
      }
      current = current[part];
    }

    if (current !== undefined && current !== null && String(current).trim() !== '') {
      return String(current).trim();
    }

    // Fallback for common workflow status tokens when not explicitly nested under settings.workflow
    const lastSegment = parts[parts.length - 1];
    if (lastSegment && settings && typeof settings === 'object' && lastSegment in settings) {
      const topVal = (settings as any)[lastSegment];
      if (typeof topVal === 'string' && topVal.trim() !== '') {
        return topVal.trim();
      }
    }

    if (path === 'workflow.review_status') {
      const statuses = Array.isArray(settings?.statuses) ? settings.statuses : [];
      const reviewStatus = statuses.find((s: any) =>
        ['in_review', 'review', 'code_review', 'peer_review'].includes(String(s?.id || '').toLowerCase())
      );
      if (reviewStatus?.id) return reviewStatus.id;
      return 'in_review';
    }

    return '';
  });
}

/**
 * Merges an item with optional updates / metadata patches for guard evaluation.
 */
export function mergeItemStateForGuard(
  item: Record<string, any> | null | undefined,
  newStatus: string,
  patchOrMetadata?: Record<string, any> | null
): Record<string, any> {
  const baseItem = item && typeof item === 'object' ? item : {};
  const baseMetadata =
    baseItem.metadata && typeof baseItem.metadata === 'object' ? baseItem.metadata : {};

  if (!patchOrMetadata || typeof patchOrMetadata !== 'object') {
    return {
      ...baseItem,
      status: newStatus,
      metadata: { ...baseMetadata },
    };
  }

  const hasExplicitMetadataField =
    'metadata' in patchOrMetadata &&
    patchOrMetadata.metadata !== undefined &&
    typeof patchOrMetadata.metadata === 'object' &&
    patchOrMetadata.metadata !== null;

  const mergedMetadata = hasExplicitMetadataField
    ? { ...baseMetadata, ...patchOrMetadata.metadata }
    : { ...baseMetadata, ...patchOrMetadata };

  return {
    ...baseItem,
    ...(hasExplicitMetadataField ? patchOrMetadata : {}),
    status: newStatus,
    metadata: mergedMetadata,
  };
}

/**
 * Evaluates whether an item satisfies a guard's optional `when` filter conditions.
 * Returns true if the guard has no `when` conditions or if the conditions match the item.
 */
export function evaluateGuardWhenClause(
  guard: TransitionGuard,
  item: Record<string, any>
): boolean {
  if (!guard.when || !Array.isArray(guard.when) || guard.when.length === 0) {
    return true;
  }

  let conditionsPassed = true;
  for (let cIdx = 0; cIdx < guard.when.length; cIdx++) {
    const cond = guard.when[cIdx];
    const passed = matchesCondition(item, cond);
    if (cIdx === 0) {
      conditionsPassed = passed;
    } else if (cond.logic === 'OR') {
      conditionsPassed = conditionsPassed || passed;
    } else {
      conditionsPassed = conditionsPassed && passed;
    }
  }
  return conditionsPassed;
}

/**
 * Checks whether an active guard applies to a given work item based on its `when` applicability filter.
 */
export function isGuardApplicable(
  guard: TransitionGuard,
  item: Record<string, any> | null | undefined
): boolean {
  if (!guard || guard.enabled === false) return false;
  if (!item || typeof item !== 'object') return false;
  return evaluateGuardWhenClause(guard, item);
}

export interface PrerequisiteStatusEntry {
  status: string;
  isCompleted: boolean;
  projectSlug?: string;
  ambiguous?: boolean;
}

export interface EvaluateTransitionGuardsOptions {
  /**
   * Optional pre-fetched map of prerequisite external_ref_id (UPPERCASE or `projectSlug:REF`)
   * to completion status, supplied by server-side callers for `$prerequisite_complete`.
   */
  prerequisiteStatuses?: Record<string, PrerequisiteStatusEntry>;
}

/**
 * Parses a prerequisite reference field value (string, comma-separated list, or string array)
 * into clean deduplicated reference tokens.
 */
export function parsePrerequisiteRefs(rawValue: any): string[] {
  if (rawValue === null || rawValue === undefined) return [];
  const rawList = Array.isArray(rawValue)
    ? rawValue
    : typeof rawValue === 'string'
    ? rawValue.split(',')
    : [rawValue];

  const seen = new Set<string>();
  const refs: string[] = [];
  for (const entry of rawList) {
    const trimmed = String(entry ?? '').trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    refs.push(trimmed);
  }
  return refs;
}

function isPrerequisiteCompleteOperator(operator?: string): boolean {
  const op = String(operator || '').trim().toLowerCase();
  return op === '$prerequisite_complete' || op === 'prerequisite_complete';
}

function formatPrerequisiteMessage(
  template: string | undefined,
  incompleteRefs: string[],
  field: string
): string {
  const joined = incompleteRefs.join(', ');
  if (template && template.trim().length > 0) {
    return template
      .trim()
      .replace(/\{\{\s*value\s*\}\}/gi, joined)
      .replace(/\{\s*value\s*\}/gi, joined);
  }
  return `Prerequisite ${joined} (${field}) must be complete first.`;
}

/**
 * Evaluates all active TransitionGuards configured for `newStatus` against `item`.
 * Supports arbitrary metadata predicates, nested dot notation, `when` applicability filters,
 * and optional pre-resolved `$prerequisite_complete` checks.
 * Returns `{ allowed: true, violations: [], errors: [] }` when all conditions pass, or
 * `{ allowed: false, violations: string[], errors: string[] }` when one or more conditions fail.
 */
export function evaluateTransitionGuards(
  item: Record<string, any> | null | undefined,
  newStatus: string,
  projectSettings?: ProjectSettings | { settings?: ProjectSettings } | TransitionGuard[] | null,
  patchOrMetadata?: Record<string, any> | null,
  options?: EvaluateTransitionGuardsOptions
): TransitionGuardValidationResult {
  if (!newStatus || typeof newStatus !== 'string') {
    return { allowed: true, violations: [], errors: [] };
  }

  const { settings, guards } = normalizeSettingsInput(projectSettings);
  if (!guards || guards.length === 0) {
    return { allowed: true, violations: [], errors: [] };
  }

  const normalizedTarget = newStatus.trim();
  const candidateItem = mergeItemStateForGuard(item, normalizedTarget, patchOrMetadata);
  const violations: string[] = [];

  for (const guard of guards) {
    if (!guard || typeof guard !== 'object') continue;
    if (guard.enabled === false) continue;

    const resolvedTarget = resolveGuardTargetStatus(guard.target_status, settings);
    if (!resolvedTarget || resolvedTarget !== normalizedTarget) {
      continue;
    }

    // Dynamic 'when' applicability check: skip if item is exempt
    if (!evaluateGuardWhenClause(guard, candidateItem)) {
      continue;
    }

    const conditions: TransitionGuardCondition[] = Array.isArray(guard.conditions)
      ? guard.conditions
      : [];

    for (const condition of conditions) {
      if (!condition || typeof condition !== 'object' || !condition.field) continue;

      if (isPrerequisiteCompleteOperator(condition.operator)) {
        const refs = parsePrerequisiteRefs(resolveFieldValue(candidateItem, condition.field));
        if (refs.length === 0) continue;

        // Synchronous client-side callers omit prerequisiteStatuses; defer network assertion to server.
        if (!options?.prerequisiteStatuses) continue;

        const prereqMap = options.prerequisiteStatuses;
        const conditionQualifier =
          typeof (condition as any).target_project_slug === 'string' &&
          (condition as any).target_project_slug.trim().length > 0
            ? (condition as any).target_project_slug.trim()
            : typeof condition.value === 'string' && condition.value.trim().length > 0
            ? condition.value.trim()
            : undefined;
        const incomplete: string[] = [];
        for (const ref of refs) {
          const colonIdx = ref.indexOf(':');
          let entry: PrerequisiteStatusEntry | undefined;
          if (colonIdx > 0) {
            const explicitSlug = ref.slice(0, colonIdx).trim().toUpperCase();
            const bare = ref.slice(colonIdx + 1).trim().toUpperCase();
            // Never fall back to a bare key when an explicit project qualifier is present
            entry = prereqMap[`${explicitSlug}:${bare}`];
          } else if (conditionQualifier) {
            // Never fall back to a bare key when a condition-level project qualifier is present
            entry = prereqMap[`${conditionQualifier.toUpperCase()}:${ref.toUpperCase()}`];
          } else {
            const bareEntry = prereqMap[ref.toUpperCase()] || prereqMap[ref];
            entry = bareEntry && !bareEntry.ambiguous ? bareEntry : undefined;
          }
          if (!entry || !entry.isCompleted) {
            incomplete.push(ref);
          }
        }

        if (incomplete.length > 0) {
          const message = formatPrerequisiteMessage(condition.message, incomplete, condition.field);
          if (!violations.includes(message)) {
            violations.push(message);
          }
        }
        continue;
      }

      const passed = matchesCondition(candidateItem, condition);
      if (!passed) {
        const message =
          condition.message && String(condition.message).trim().length > 0
            ? String(condition.message).trim()
            : `Missing or invalid required field: ${condition.field}`;
        if (!violations.includes(message)) {
          violations.push(message);
        }
      }
    }
  }

  return {
    allowed: violations.length === 0,
    violations,
    errors: violations,
  };
}

/**
 * Backwards-compatible alias for evaluateTransitionGuards.
 */
export const validateTransitionGuards = evaluateTransitionGuards;

/**
 * Returns unmet transition guard requirements for an item across all active guards
 * (or filtered to a specific targetStatus). Used by detail modals and drawers to render
 * proactive warning indicators when required transition fields are blank.
 */
export function getUnmetTransitionGuards(
  item: Record<string, any> | null | undefined,
  projectSettings?: ProjectSettings | { settings?: ProjectSettings } | null,
  targetStatusFilter?: string
): UnmetGuardRequirement[] {
  const { settings, guards } = normalizeSettingsInput(projectSettings);
  if (!guards || guards.length === 0 || !item) return [];

  const statuses = Array.isArray(settings.statuses) ? settings.statuses : [];
  const unmet: UnmetGuardRequirement[] = [];

  for (const guard of guards) {
    if (!guard || typeof guard !== 'object' || guard.enabled === false) continue;

    const resolvedTarget = resolveGuardTargetStatus(guard.target_status, settings);
    if (!resolvedTarget) continue;
    if (targetStatusFilter && resolvedTarget !== targetStatusFilter) continue;

    const candidateItem = mergeItemStateForGuard(item, resolvedTarget);
    if (!evaluateGuardWhenClause(guard, candidateItem)) {
      continue; // Item is exempt from this guard based on `when` filter
    }

    const statusDef = statuses.find((s: any) => s?.id === resolvedTarget);
    const targetStatusLabel = statusDef?.label || resolvedTarget;

    const conditions = Array.isArray(guard.conditions) ? guard.conditions : [];
    for (const condition of conditions) {
      if (!condition || typeof condition !== 'object' || !condition.field) continue;
      if (!matchesCondition(candidateItem, condition)) {
        const fieldKey = condition.field
          .trim()
          .replace(/^item\./, '')
          .replace(/^metadata\./, '');
        unmet.push({
          guardId: guard.id || `guard-${resolvedTarget}`,
          guardName: guard.name,
          targetStatus: resolvedTarget,
          targetStatusLabel,
          field: condition.field,
          fieldKey,
          operator: condition.operator,
          message:
            condition.message && String(condition.message).trim().length > 0
              ? String(condition.message).trim()
              : `${fieldKey} is required for ${targetStatusLabel}`,
        });
      }
    }
  }

  return unmet;
}

/**
 * Formats a human-readable transition guard rejection message for toast notifications.
 * Example: "Cannot move to In Review: Missing Pull Request URL"
 */
export function formatGuardRejectionMessage(
  targetStatus: string,
  errors: string[] | string | undefined | null,
  statuses?: Array<{ id: string; label?: string }> | null
): string {
  const matchedStatus = Array.isArray(statuses)
    ? statuses.find((s) => s?.id === targetStatus)
    : undefined;
  const statusLabel =
    matchedStatus?.label ||
    (targetStatus || '')
      .replace(/_/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase()) ||
    'target status';

  const reasonStr = Array.isArray(errors)
    ? errors.filter(Boolean).join(', ')
    : typeof errors === 'string' && errors.trim().length > 0
    ? errors.trim()
    : 'Missing required transition fields';

  if (reasonStr.toLowerCase().startsWith('cannot move to')) {
    return reasonStr;
  }

  return `Cannot move to ${statusLabel}: ${reasonStr}`;
}

export { matchesCondition, resolveFieldValue, isBlankValue };
