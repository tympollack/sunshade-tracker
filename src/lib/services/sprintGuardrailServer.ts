import { supabaseAdmin } from '@/lib/db';
import { WorkItem, SprintDefinition } from '@/types/tracker';
import {
  getItemWorkMetric,
  isItemCompletedInSettings,
  isItemImmutableDueToCompletedSprint,
} from '@/lib/sprint-utils';
import {
  SprintScopeData,
  IntakeValidationOptions,
  IntakeValidationResult,
  validateSprintIntakePure,
  SprintGuardrailError,
} from './sprintGuardrailService';

export { SprintGuardrailError };
export type { SprintScopeData, IntakeValidationOptions, IntakeValidationResult };

/**
 * Server-side entry point for validateSprintIntake. Queries Supabase for tenant,
 * sprint definition, and current sprint work items, then evaluates sprint invariants.
 */
export async function validateSprintIntake(
  tenantSlug: string,
  sprintIdOrName: string,
  incomingItem: Partial<WorkItem> | any,
  options?: IntakeValidationOptions
): Promise<IntakeValidationResult> {
  const service = supabaseAdmin;

  // 1. Fetch tenant
  let tenantQuery: any = service
    .from('tenants')
    .select('id, slug, name')
    .eq('slug', tenantSlug);

  if (typeof tenantQuery.is === 'function') {
    tenantQuery = tenantQuery.is('deleted_at', null);
  }

  const { data: tenant, error: tenantErr } = await tenantQuery.maybeSingle();
  if (tenantErr || !tenant) {
    throw new Error(`Workspace "@${tenantSlug}" not found: ${tenantErr?.message || 'tenant null'}`);
  }

  // 2. Fetch sprint from tracker.sprints or tracker.projects.settings
  let sprintData: Partial<SprintScopeData> | null = null;

  // Attempt tracker.sprints table first
  try {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sprintIdOrName);
    let sprintQuery: any = service
      .from('sprints')
      .select('*')
      .eq('tenant_id', tenant.id);

    if (isUuid) {
      sprintQuery = sprintQuery.eq('id', sprintIdOrName);
    } else {
      sprintQuery = sprintQuery.eq('name', sprintIdOrName);
    }

    const { data: dbSprint } = await sprintQuery.maybeSingle();

    if (dbSprint) {
      sprintData = {
        ...dbSprint,
        is_active: dbSprint.is_active ?? (dbSprint.status === 'active' || dbSprint.status === 'in_progress'),
      };
    }
  } catch {
    // tracker.sprints table may not exist yet in tests or legacy environments
  }

  // Fallback to project settings sprint_settings
  if (!sprintData) {
    let projQuery: any = service
      .from('projects')
      .select('id, name, slug, settings')
      .eq('tenant_id', tenant.id);

    if (typeof projQuery.is === 'function') {
      projQuery = projQuery.is('deleted_at', null);
    }

    const { data: projects } = await projQuery;
    for (const p of projects || []) {
      const sprints: SprintDefinition[] = p.settings?.sprint_settings?.sprints || [];
      const matched = sprints.find((s) => s.name === sprintIdOrName || s.id === sprintIdOrName);
      if (matched) {
        sprintData = {
          ...matched,
          project_id: p.id,
          is_active: matched.is_current || matched.status === 'active',
          started_at: (matched as any).started_at || matched.start_date,
          ends_at: (matched as any).ends_at || matched.end_date,
          committed_points: (matched as any).committed_points,
        };
        break;
      }
    }
  }

  // If sprint could not be found, default to non-active sprint object
  if (!sprintData) {
    sprintData = {
      id: sprintIdOrName,
      name: sprintIdOrName,
      status: 'planned',
      is_active: false,
    };
  }

  // 3. Fetch current work items in the sprint
  let itemsQuery: any = service
    .from('work_items')
    .select('*')
    .eq('tenant_id', tenant.id);

  if (sprintData?.project_id) {
    itemsQuery = itemsQuery.eq('project_id', sprintData.project_id);
  }

  if (typeof itemsQuery.is === 'function') {
    itemsQuery = itemsQuery.is('deleted_at', null);
  }

  const { data: allItems } = await itemsQuery;
  const currentSprintItems = (allItems || []).filter(
    (it: any) =>
      (!sprintData?.project_id || !it.project_id || it.project_id === sprintData.project_id) &&
      (it.metadata?.sprint === sprintData?.name ||
        it.metadata?.sprint_id === sprintData?.id ||
        it.metadata?.sprint === sprintIdOrName)
  );

  // 4. Resolve project settings to pass configured metric rules
  let projectSettings: any = null;
  if (sprintData?.project_id) {
    try {
      const { data: proj } = await service
        .from('projects')
        .select('settings')
        .eq('id', sprintData.project_id)
        .maybeSingle();
      projectSettings = proj?.settings;
    } catch {
      // Non-critical fallback
    }
  }

  const effectiveRules =
    projectSettings?.sprint_metrics ||
    projectSettings?.metric_rules ||
    projectSettings?.sprint_settings?.metric_rules ||
    projectSettings?.sprint_settings?.metrics ||
    options?.rules;

  const metricKey =
    projectSettings?.work_metric_config?.field_key ||
    projectSettings?.work_unit_field ||
    options?.metricKey;

  // 5. Calculate entering subtree and ejected descendants so leaf-point projection matches planner & atomic swaps
  let validatedIncomingItem = incomingItem;
  let enteringItemsForProjection: WorkItem[] | undefined;
  let effectiveEjectedItems: WorkItem[] | undefined;

  if (incomingItem?.id) {
    const isItemInTargetSprint = (it: any) => {
      if (!it) return false;
      const sprintIdentifier = sprintData?.id || sprintData?.name;
      const itSprint = it.sprint_id || it.metadata?.sprint_id || it.metadata?.sprint || it.sprint;
      if (sprintIdentifier && (itSprint === sprintData?.id || itSprint === sprintData?.name)) {
        return true;
      }
      return (currentSprintItems || []).some(
        (cs: any) =>
          cs.id === it.id ||
          Boolean(it.external_ref_id && cs.external_ref_id === it.external_ref_id)
      );
    };

    const collectSubtreeDescendants = (root: any): any[] => {
      const collectedIds = new Set<string>();
      const collected: any[] = [];

      const collect = (parent: any) => {
        const parentId = parent.id;
        const parentExt = parent.external_ref_id;

        for (const it of allItems || []) {
          if (!it.id || collectedIds.has(it.id)) continue;
          if (
            it.id === root.id ||
            Boolean(root.external_ref_id && it.external_ref_id === root.external_ref_id)
          ) {
            continue;
          }

          const matchesParent =
            (parentId && it.parent_id === parentId) ||
            Boolean(parentExt && it.parent_id === parentExt);

          if (matchesParent) {
            collectedIds.add(it.id);
            collected.push(it);
            collect(it);
          }
        }
      };

      collect(root);
      return collected;
    };

    const allDescendants = collectSubtreeDescendants(incomingItem);
    const sprintDefsForLock = sprintData ? [sprintData as SprintDefinition] : undefined;

    if (allDescendants.length > 0) {
      // Exclude descendants already in the target sprint, in terminal status, or locked in completed sprints
      const enteringDescendants = allDescendants.filter(
        (d) =>
          !isItemInTargetSprint(d) &&
          !isItemCompletedInSettings(d.status, projectSettings) &&
          !isItemImmutableDueToCompletedSprint(d, projectSettings, sprintDefsForLock)
      );

      enteringItemsForProjection = [incomingItem as WorkItem, ...enteringDescendants];

      // Determine entering leaf points across the union of already-assigned sprint items
      // and entering items so a direct child already in the target sprint keeps its parent
      // from being counted as a leaf (even when an entering grandchild is also moving).
      // Keep original unmutated estimates on enteringItemsForProjection for capacity projection.
      const resultParentIds = new Set<string>();
      for (const it of [...(currentSprintItems || []), ...enteringItemsForProjection]) {
        const pid = it?.parent_id ? String(it.parent_id).trim() : '';
        if (
          pid &&
          pid.toLowerCase() !== 'null' &&
          pid.toLowerCase() !== 'undefined' &&
          pid !== it.id
        ) {
          resultParentIds.add(pid);
        }
      }

      const enteringLeafPoints = enteringItemsForProjection
        .filter((it) => {
          if (it.id && resultParentIds.has(String(it.id))) return false;
          if (it.external_ref_id && resultParentIds.has(String(it.external_ref_id))) return false;
          return true;
        })
        .reduce(
          (sum, it) => sum + getItemWorkMetric(it, metricKey || projectSettings),
          0
        );

      const effectiveKey = metricKey || 'story_points';
      validatedIncomingItem = {
        ...incomingItem,
        metadata: {
          ...(incomingItem.metadata || {}),
          story_points: enteringLeafPoints,
          [effectiveKey]: enteringLeafPoints,
        },
      };
    } else {
      enteringItemsForProjection = [incomingItem as WorkItem];
    }

    // Expand requested ejections to include their mutable in-sprint descendants (matching atomicSprintSwapAction)
    const requestedEjections: WorkItem[] = [];
    if (options?.ejectedItems && options.ejectedItems.length > 0) {
      requestedEjections.push(...options.ejectedItems);
    } else if (options?.ejectedItemIds && options.ejectedItemIds.length > 0) {
      const idSet = new Set(options.ejectedItemIds);
      for (const it of currentSprintItems || []) {
        if (idSet.has(it.id) || (it.external_ref_id && idSet.has(it.external_ref_id))) {
          requestedEjections.push(it);
        }
      }
    }

    if (requestedEjections.length > 0) {
      const ejectedMap = new Map<string, WorkItem>();
      for (const ej of requestedEjections) {
        if (ej?.id) ejectedMap.set(ej.id, ej);
        for (const desc of collectSubtreeDescendants(ej)) {
          if (
            desc?.id &&
            isItemInTargetSprint(desc) &&
            !isItemCompletedInSettings(desc.status, projectSettings) &&
            !isItemImmutableDueToCompletedSprint(desc, projectSettings, sprintDefsForLock)
          ) {
            ejectedMap.set(desc.id, desc);
          }
        }
      }
      effectiveEjectedItems = Array.from(ejectedMap.values());
    }
  }

  return validateSprintIntakePure({
    sprint: sprintData,
    currentSprintItems,
    incomingItem: validatedIncomingItem,
    options: {
      ...options,
      metricKey,
      enteringItems: enteringItemsForProjection,
      effectiveEjectedItems,
    },
    rules: effectiveRules,
  });
}
