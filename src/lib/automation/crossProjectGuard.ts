import { supabaseAdmin } from '@/lib/db';
import { isItemCompletedInSettings } from '@/lib/sprint-utils';
import type { ProjectSettings, TransitionGuard, TransitionGuardCondition } from '@/types/tracker';
import {
  evaluateGuardWhenClause,
  evaluateTransitionGuards,
  mergeItemStateForGuard,
  parsePrerequisiteRefs,
  resolveFieldValue,
  resolveGuardTargetStatus,
  type PrerequisiteStatusEntry,
  type TransitionGuardValidationResult,
} from './guardEvaluator';

export interface EvaluateWithPrerequisitesParams {
  tenantId: string;
  item: Record<string, any> | null | undefined;
  newStatus: string;
  projectSettings?: ProjectSettings | { settings?: ProjectSettings } | TransitionGuard[] | null;
  patchOrMetadata?: Record<string, any> | null;
}

function isPrerequisiteOp(op?: string): boolean {
  const normalized = String(op || '').trim().toLowerCase();
  return normalized === '$prerequisite_complete' || normalized === 'prerequisite_complete';
}

/**
 * Unwraps settings/guards matching guardEvaluator conventions.
 */
function extractSettingsAndGuards(
  projectSettings?: ProjectSettings | { settings?: ProjectSettings } | TransitionGuard[] | null
): { settings: Partial<ProjectSettings>; guards: TransitionGuard[] } {
  if (!projectSettings) return { settings: {}, guards: [] };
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
  const obj = projectSettings as Partial<ProjectSettings>;
  return {
    settings: obj,
    guards: Array.isArray(obj.transition_guards) ? obj.transition_guards : [],
  };
}

/**
 * Server-side transition guard evaluator supporting `$prerequisite_complete`
 * cross-project dependency checks strictly scoped to the caller's tenant_id.
 */
export async function evaluateTransitionGuardsWithPrerequisites(
  params: EvaluateWithPrerequisitesParams
): Promise<TransitionGuardValidationResult> {
  const { tenantId, item, newStatus, projectSettings, patchOrMetadata } = params;
  const { settings, guards } = extractSettingsAndGuards(projectSettings);

  if (!newStatus || guards.length === 0 || !tenantId) {
    return evaluateTransitionGuards(item, newStatus, projectSettings, patchOrMetadata);
  }

  const normalizedTarget = newStatus.trim();
  const candidateItem = mergeItemStateForGuard(item, normalizedTarget, patchOrMetadata);

  // Collect all prerequisite references required by active matching guards
  const requestedBareRefs = new Set<string>();
  const refProjectHints = new Map<string, string>(); // bareRefUPPER -> optional target project slug

  for (const guard of guards) {
    if (!guard || guard.enabled === false) continue;
    const resolvedTarget = resolveGuardTargetStatus(guard.target_status, settings);
    if (!resolvedTarget || resolvedTarget !== normalizedTarget) continue;
    if (!evaluateGuardWhenClause(guard, candidateItem)) continue;

    const conditions: TransitionGuardCondition[] = Array.isArray(guard.conditions)
      ? guard.conditions
      : [];
    for (const cond of conditions) {
      if (!cond || !isPrerequisiteOp(cond.operator) || !cond.field) continue;
      const refs = parsePrerequisiteRefs(resolveFieldValue(candidateItem, cond.field));
      const hintSlug =
        typeof (cond as any).target_project_slug === 'string' &&
        (cond as any).target_project_slug.trim()
          ? (cond as any).target_project_slug.trim()
          : typeof cond.value === 'string' && cond.value.trim()
          ? cond.value.trim()
          : undefined;

      for (const rawRef of refs) {
        const colonIdx = rawRef.indexOf(':');
        if (colonIdx > 0) {
          const slug = rawRef.slice(0, colonIdx).trim();
          const bare = rawRef.slice(colonIdx + 1).trim();
          if (bare) {
            requestedBareRefs.add(bare);
            if (slug) refProjectHints.set(bare.toUpperCase(), slug);
          }
        } else {
          requestedBareRefs.add(rawRef);
          if (hintSlug) refProjectHints.set(rawRef.toUpperCase(), hintSlug);
        }
      }
    }
  }

  if (requestedBareRefs.size === 0) {
    return evaluateTransitionGuards(item, newStatus, projectSettings, patchOrMetadata);
  }

  // Query prerequisite items strictly within the same tenant_id
  const refList = Array.from(requestedBareRefs);
  const prerequisiteStatuses: Record<string, PrerequisiteStatusEntry> = {};

  if (supabaseAdmin && typeof supabaseAdmin.from === 'function') {
    let itemsQuery: any = supabaseAdmin
      .from('work_items')
      .select('id, tenant_id, project_id, external_ref_id, status, deleted_at')
      .eq('tenant_id', tenantId);

    if (typeof itemsQuery.in === 'function') {
      itemsQuery = itemsQuery.in('external_ref_id', refList);
    }
    if (typeof itemsQuery.is === 'function') {
      itemsQuery = itemsQuery.is('deleted_at', null);
    }

    const { data: prereqItems, error: prereqErr } = await itemsQuery;
    if (prereqErr) {
      return {
        allowed: false,
        violations: [`Failed to verify prerequisite items: ${prereqErr.message}`],
        errors: [`Failed to verify prerequisite items: ${prereqErr.message}`],
      };
    }

    const rows: any[] = Array.isArray(prereqItems) ? prereqItems : [];
    const projectIds = Array.from(new Set(rows.map((r) => r.project_id).filter(Boolean)));
    const projectById = new Map<string, any>();

    if (projectIds.length > 0) {
      let projQuery: any = supabaseAdmin
        .from('projects')
        .select('id, tenant_id, slug, settings')
        .eq('tenant_id', tenantId);
      if (typeof projQuery.in === 'function') {
        projQuery = projQuery.in('id', projectIds);
      }
      if (typeof projQuery.is === 'function') {
        projQuery = projQuery.is('deleted_at', null);
      }
      const { data: projRows, error: projErr } = await projQuery;
      if (projErr) {
        return {
          allowed: false,
          violations: [`Failed to load prerequisite project settings: ${projErr.message}`],
          errors: [`Failed to load prerequisite project settings: ${projErr.message}`],
        };
      }
      for (const p of projRows || []) {
        projectById.set(p.id, p);
      }
    }

    for (const row of rows) {
      if (!row?.external_ref_id) continue;
      if (row.tenant_id && row.tenant_id !== tenantId) continue;

      const bareUpper = String(row.external_ref_id).trim().toUpperCase();
      const proj = projectById.get(row.project_id);
      const slug = proj?.slug ? String(proj.slug) : undefined;
      const hintSlug = refProjectHints.get(bareUpper);

      const isCompleted =
        String(row.status || '').toLowerCase() === 'complete' ||
        isItemCompletedInSettings(row.status, proj?.settings);

      const entry: PrerequisiteStatusEntry = {
        status: String(row.status || ''),
        isCompleted,
        projectSlug: slug,
      };

      if (slug) {
        prerequisiteStatuses[`${slug.toUpperCase()}:${bareUpper}`] = entry;
      }

      // Only map the bare key if there is no conflicting project hint
      if (!hintSlug || (slug && slug.toLowerCase() === hintSlug.toLowerCase())) {
        prerequisiteStatuses[bareUpper] = entry;
      }
    }
  }

  return evaluateTransitionGuards(item, newStatus, projectSettings, patchOrMetadata, {
    prerequisiteStatuses,
  });
}
