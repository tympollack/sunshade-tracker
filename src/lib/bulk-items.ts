import { supabaseAdmin } from '@/lib/db';
import { WorkItem, ProjectSettings } from '@/types/tracker';
import { validateHierarchyNesting } from '@/lib/fractional-index';
import { recordBulkAuditLogs, computeChangedFields } from '@/lib/audit-log';
import { getTenantMemberRecipients, dispatchItemNotifications } from '@/lib/notifications';
import { deriveProjectPrefix, generateSequentialRefsForBatch } from '@/lib/ref-generator';
import { isItemImmutableDueToCompletedSprint } from '@/lib/sprint-utils';
import { validateEstimateImmutability } from '@/lib/services/sprintGuardrailService';
import { validateTransitionGuards } from '@/lib/automation/guardEvaluator';
import { evaluateTransitionGuardsWithPrerequisites } from '@/lib/automation/crossProjectGuard';
import {
  evaluateArtifactRequirementOnCompletion,
  evaluateReassignmentGuards,
  validateProtectedPolicyMetadataEdits,
  validateProtectedPolicyMetadataOnCreate,
  type MutationWarning,
} from '@/lib/service-refusal';
import {
  executeNonBlockingCompletionSideEffects,
  hasVerifiedDbArtifactProvenance,
} from '@/lib/service-refusal-server';
import {
  collectAffectedEfficiencyDates,
  needsAuditCompletionDateLookup,
  scheduleEfficiencyCacheInvalidation,
  shouldInvalidateEfficiencyCache,
} from '@/lib/services/efficiencyCacheInvalidation';


export const MAX_BULK_ITEMS = 100;
export const MAX_ID_LENGTH = 100;
export const MAX_TITLE_LENGTH = 500;
export const MAX_DESCRIPTION_LENGTH = 50_000;
export const MAX_REF_LENGTH = 100;
export const MAX_METADATA_BYTES = 50_000;

export function validateItemPayloadSizes(item: {
  id?: string | null;
  title?: string | null;
  description?: string | null;
  external_ref_id?: string | null;
  parent_id?: string | null;
  parent_ref_id?: string | null;
  metadata?: Record<string, any> | null;
}): string | null {
  if (item.id && (typeof item.id !== 'string' || item.id.length > MAX_ID_LENGTH)) {
    return `Item identifier exceeds maximum allowed length of ${MAX_ID_LENGTH} characters`;
  }
  if (item.title !== undefined && item.title !== null && (typeof item.title !== 'string' || item.title.length > MAX_TITLE_LENGTH)) {
    return `Item title exceeds maximum allowed length of ${MAX_TITLE_LENGTH} characters`;
  }
  if (item.description && (typeof item.description !== 'string' || item.description.length > MAX_DESCRIPTION_LENGTH)) {
    return `Item description exceeds maximum allowed length of ${MAX_DESCRIPTION_LENGTH} characters`;
  }
  if (item.external_ref_id && (typeof item.external_ref_id !== 'string' || item.external_ref_id.length > MAX_REF_LENGTH)) {
    return `External ref exceeds maximum allowed length of ${MAX_REF_LENGTH} characters`;
  }
  if (item.parent_id && (typeof item.parent_id !== 'string' || item.parent_id.length > MAX_ID_LENGTH)) {
    return `Parent ID exceeds maximum allowed length of ${MAX_ID_LENGTH} characters`;
  }
  if (item.parent_ref_id && (typeof item.parent_ref_id !== 'string' || item.parent_ref_id.length > MAX_REF_LENGTH)) {
    return `Parent ref exceeds maximum allowed length of ${MAX_REF_LENGTH} characters`;
  }
  if (item.metadata) {
    try {
      const bytes = new TextEncoder().encode(JSON.stringify(item.metadata)).length;
      if (bytes > MAX_METADATA_BYTES) {
        return `Item metadata size (${bytes} bytes) exceeds maximum allowed limit of ${MAX_METADATA_BYTES} bytes`;
      }
    } catch {
      return 'Invalid metadata JSON payload';
    }
  }
  return null;
}

/**
 * Detects whether a PostgREST error is caused by the relational sprint_id column
 * being absent from the PostgREST schema cache (e.g. pending DB migration or schema reload).
 */
export function isMissingSprintIdColumnError(err: any): boolean {
  if (!err) return false;
  const msg = typeof err === 'string' ? err : `${err.message || ''} ${err.details || ''} ${err.hint || ''}`;
  const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
  return (
    (/sprint_id/i.test(msg) && (/schema cache/i.test(msg) || /column.*does not exist/i.test(msg))) ||
    (code === 'PGRST204' && /sprint_id/i.test(msg)) ||
    (code === '42703' && /sprint_id/i.test(msg))
  );
}

export const isUuid = (val: any): boolean =>
  typeof val === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);

/**
 * Reconciles relational sprint_id and metadata.sprint to prevent payload mismatches
 * and stale sprint_id bindings when moving items between sprints or into backlog.
 */
export function reconcileSprintMetadata(
  existingMeta: Record<string, any> = {},
  incomingMeta: Record<string, any> = {},
  projectSettings?: ProjectSettings,
  options?: { fullReplacement?: boolean; availableSprints?: any[]; governanceBypass?: boolean }
): Record<string, any> {
  const isFullReplacement = Boolean(options?.fullReplacement);
  const merged: Record<string, any> = isFullReplacement
    ? { ...incomingMeta }
    : { ...existingMeta, ...incomingMeta };

  if (isFullReplacement) {
    // Preserve existing agent_prompt if incoming metadata didn't explicitly include it
    // (protects against thin-projection list callers overwriting hidden prompt during sprint moves or status updates)
    if (existingMeta.agent_prompt !== undefined && incomingMeta.agent_prompt === undefined) {
      merged.agent_prompt = existingMeta.agent_prompt;
    }
  }

  if (!isFullReplacement) {
    for (const [k, v] of Object.entries(incomingMeta)) {
      if (v === null) {
        delete merged[k];
      }
    }
  }

  // Handle governance bypass flag synchronization
  if (incomingMeta.governance_bypass === true || options?.governanceBypass === true) {
    merged.governance_bypass = true;
    merged.added_mid_sprint = true;
  }

  const sprintRequested = Object.prototype.hasOwnProperty.call(incomingMeta, 'sprint');
  const sprintIdRequested = Object.prototype.hasOwnProperty.call(incomingMeta, 'sprint_id');

  // If in full-replacement mode and incoming metadata does NOT specify sprint or sprint_id:
  // ensure any sprint/sprint_id are not present.
  if (isFullReplacement && !sprintRequested && !sprintIdRequested) {
    delete merged.sprint;
    delete merged.sprint_id;
    return merged;
  }

  // If neither sprint nor sprint_id was in incoming updates (in partial update mode), return merged as is
  if (!sprintRequested && !sprintIdRequested) {
    return merged;
  }

  const incomingSprint = incomingMeta.sprint;
  const incomingSprintId = incomingMeta.sprint_id;

  // 1. Moving to backlog / unassigned
  const isBacklogSprint =
    sprintRequested && (incomingSprint === null || incomingSprint === '__none__' || incomingSprint === '');
  const isBacklogSprintId =
    sprintIdRequested && (incomingSprintId === null || incomingSprintId === '' || incomingSprintId === '__none__');

  // Explicit non-empty sprint name takes precedence over sprint_id: null
  const hasExplicitSprint =
    sprintRequested && incomingSprint && incomingSprint !== '__none__' && incomingSprint !== '';

  if (!hasExplicitSprint && (isBacklogSprint || isBacklogSprintId)) {
    delete merged.sprint;
    delete merged.sprint_id;
    return merged;
  }

  // 2. Sprint assignment or change
  const sprints = [
    ...(options?.availableSprints || []),
    ...(projectSettings?.sprint_settings?.sprints || []),
  ];

  if (hasExplicitSprint) {
    // Lookup by incoming sprint name or id
    const matched = sprints.find(
      (s: any) => s.name === incomingSprint || s.id === incomingSprint
    );

    if (matched) {
      merged.sprint = matched.name || incomingSprint;
      if (matched.id && isUuid(matched.id)) {
        merged.sprint_id = matched.id;
      } else if (incomingSprintId && isUuid(incomingSprintId)) {
        merged.sprint_id = incomingSprintId;
      } else {
        delete merged.sprint_id;
      }
    } else {
      // Ad-hoc sprint not in projectSettings or availableSprints
      merged.sprint = incomingSprint;
      if (incomingSprintId && isUuid(incomingSprintId)) {
        merged.sprint_id = incomingSprintId;
      } else {
        delete merged.sprint_id;
      }
    }
  } else if (sprintIdRequested && incomingSprintId && incomingSprintId !== '__none__' && incomingSprintId !== '') {
    // Only sprint_id was passed
    const matched = sprints.find(
      (s: any) => s.id === incomingSprintId || s.name === incomingSprintId
    );

    if (matched) {
      merged.sprint = matched.name;
      if (matched.id && isUuid(matched.id)) {
        merged.sprint_id = matched.id;
      } else if (isUuid(incomingSprintId)) {
        merged.sprint_id = incomingSprintId;
      } else {
        delete merged.sprint_id;
      }
    } else if (isUuid(incomingSprintId)) {
      merged.sprint_id = incomingSprintId;
      delete merged.sprint;
    } else {
      delete merged.sprint_id;
      delete merged.sprint;
    }
  }

  return merged;
}

/**
 * Evaluates whether an item is transitioning into an active sprint from backlog or another sprint.
 * Distinguishes genuine sprint transitions from field normalization/backfills on items already in the sprint.
 */
export function isMovingIntoActiveSprint(
  existingMeta: Record<string, any> | undefined,
  targetMeta: Record<string, any> | undefined,
  sprints: any[] = []
): { isIntake: boolean; activeSprint?: any } {
  const targetName = targetMeta?.sprint;
  const targetId = targetMeta?.sprint_id;

  // If destination is backlog/unassigned, not moving into active sprint
  if (!targetName && !targetId) {
    return { isIntake: false };
  }
  if (targetName === '__none__' || targetName === '') {
    return { isIntake: false };
  }

  // Find destination sprint definition in settings
  const targetDef = sprints.find(
    (s: any) => (targetId && s.id === targetId) || (targetName && (s.name === targetName || s.id === targetName))
  );

  const isActive =
    targetDef && (targetDef.status === 'active' || targetDef.is_active || targetDef.is_current);

  if (!isActive) {
    return { isIntake: false };
  }

  // Destination IS an active sprint. Now check if the item was already in this sprint.
  const prevName = existingMeta?.sprint;
  const prevId = existingMeta?.sprint_id;

  const prevDef = sprints.find(
    (s: any) => (prevId && s.id === prevId) || (prevName && (s.name === prevName || s.id === prevName))
  );

  // If previous definition is the same active sprint definition, or names match, it was already in this sprint!
  const isAlreadyInSameSprint = Boolean(
    (prevDef && targetDef && prevDef.id === targetDef.id) ||
    (prevName && targetName && prevName === targetName) ||
    (prevId && targetId && prevId === targetId)
  );

  if (isAlreadyInSameSprint) {
    return { isIntake: false, activeSprint: targetDef };
  }

  // Item was in backlog or another sprint, now entering an active sprint
  return { isIntake: true, activeSprint: targetDef };
}

export interface BulkGetParams {
  ids?: string[];
  refs?: string[];
  projectSlug?: string;
  projectId?: string;
}

export interface BulkCreateItemInput {
  title: string;
  description?: string | null;
  item_type?: string;
  status?: string;
  assignee?: string | null;
  parent_id?: string | null;
  parent_ref_id?: string | null;
  external_ref_id?: string | null;
  metadata?: Record<string, any>;
  order_index?: number;
  project_id?: string;
  project_slug?: string;
}

export interface BulkCreatePayload {
  project_slug?: string;
  project_id?: string;
  items: BulkCreateItemInput[];
}

export interface BulkUpdateItemInput {
  id: string;
  title?: string;
  description?: string | null;
  status?: string;
  item_type?: string;
  assignee?: string | null;
  parent_id?: string | null;
  sprint_id?: string | null;
  external_ref_id?: string | null;
  metadata?: Record<string, any>;
  order_index?: number;
  governance_bypass?: boolean;
}

export interface BulkUpdatePayload {
  ids?: string[];
  updates?: {
    title?: string;
    description?: string | null;
    status?: string;
    item_type?: string;
    assignee?: string | null;
    parent_id?: string | null;
    sprint_id?: string | null;
    metadata?: Record<string, any>;
    order_index?: number;
    governance_bypass?: boolean;
  };
  items?: BulkUpdateItemInput[];
  governance_bypass?: boolean;
}

export interface BulkDeletePayload {
  ids: string[];
}

/**
 * Bulk retrieve items by IDs or external reference tags within tenant context
 */
export async function handleBulkGetItems(
  tenantId: string,
  params: BulkGetParams
): Promise<{ success: boolean; count: number; items: WorkItem[]; error?: string; status?: number }> {
  if (params.ids) {
    if (params.ids.length > MAX_BULK_ITEMS) {
      return {
        success: false,
        count: 0,
        items: [],
        error: `Bulk operations are limited to a maximum of ${MAX_BULK_ITEMS} items`,
        status: 400,
      };
    }
    for (const id of params.ids) {
      if (typeof id !== 'string' || id.length > MAX_ID_LENGTH) {
        return {
          success: false,
          count: 0,
          items: [],
          error: `Item identifier exceeds maximum allowed length of ${MAX_ID_LENGTH} characters`,
          status: 400,
        };
      }
    }
  }

  if (params.refs) {
    if (params.refs.length > MAX_BULK_ITEMS) {
      return {
        success: false,
        count: 0,
        items: [],
        error: `Bulk operations are limited to a maximum of ${MAX_BULK_ITEMS} items`,
        status: 400,
      };
    }
    for (const ref of params.refs) {
      if (typeof ref !== 'string' || ref.length > MAX_REF_LENGTH) {
        return {
          success: false,
          count: 0,
          items: [],
          error: `External ref exceeds maximum allowed length of ${MAX_REF_LENGTH} characters`,
          status: 400,
        };
      }
    }
  }

  let resolvedProjectId = params.projectId;
  if (!resolvedProjectId && params.projectSlug) {
    let projQuery: any = supabaseAdmin
      .from('projects')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('slug', params.projectSlug);
    if (typeof projQuery.is === 'function') {
      projQuery = projQuery.is('deleted_at', null);
    }
    const { data: proj, error: projErr } = await projQuery.maybeSingle();
    if (projErr) {
      return { success: false, count: 0, items: [], error: projErr.message, status: 500 };
    }
    if (!proj) {
      return {
        success: false,
        count: 0,
        items: [],
        error: `Project with slug '${params.projectSlug}' not found`,
        status: 404,
      };
    }
    resolvedProjectId = proj.id;
  } else if (resolvedProjectId) {
    let projQuery: any = supabaseAdmin
      .from('projects')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('id', resolvedProjectId);
    if (typeof projQuery.is === 'function') {
      projQuery = projQuery.is('deleted_at', null);
    }
    const { data: proj, error: projErr } = await projQuery.maybeSingle();
    if (projErr) {
      return { success: false, count: 0, items: [], error: projErr.message, status: 500 };
    }
    if (!proj) {
      return {
        success: false,
        count: 0,
        items: [],
        error: `Project with ID '${resolvedProjectId}' not found`,
        status: 404,
      };
    }
  }

  let query: any = supabaseAdmin
    .from('work_items')
    .select('*')
    .eq('tenant_id', tenantId);

  if (typeof query.is === 'function') {
    query = query.is('deleted_at', null);
  }

  if (params.ids && params.ids.length > 0) {
    query = query.in('id', params.ids);
    if (resolvedProjectId) {
      query = query.eq('project_id', resolvedProjectId);
    }
  } else if (params.refs && params.refs.length > 0) {
    query = query.in('external_ref_id', params.refs);
    if (resolvedProjectId) {
      query = query.eq('project_id', resolvedProjectId);
    }
  } else {
    return {
      success: false,
      count: 0,
      items: [],
      error: 'Either "ids" or "refs" parameter must be specified',
      status: 400,
    };
  }

  query = query.order('order_index', { ascending: true });

  const { data: items, error } = await query;
  if (error) {
    return { success: false, count: 0, items: [], error: error.message, status: 500 };
  }

  return {
    success: true,
    count: items?.length || 0,
    items: (items || []) as WorkItem[],
  };
}

/**
 * Bulk create work items in one batch within tenant context
 */
export async function handleBulkCreateItems(
  tenantId: string,
  payload: BulkCreatePayload,
  options?: {
    tenantSlug?: string;
    actorId?: string | null;
    actorName?: string | null;
    is_caller_admin?: boolean;
  }
): Promise<{
  success: boolean;
  count: number;
  items: WorkItem[];
  error?: string;
  code?: string;
  overridable?: boolean;
  details?: Record<string, unknown>;
  status?: number;
}> {
  if (!payload || !Array.isArray(payload.items) || payload.items.length === 0) {
    return {
      success: false,
      count: 0,
      items: [],
      error: 'Body must include a non-empty "items" array',
      status: 400,
    };
  }

  if (payload.items.length > MAX_BULK_ITEMS) {
    return {
      success: false,
      count: 0,
      items: [],
      error: `Bulk operations are limited to a maximum of ${MAX_BULK_ITEMS} items`,
      status: 400,
    };
  }

  // Cache project lookups
  const projectCache = new Map<string, { id: string; slug: string; settings: ProjectSettings }>();
  const projectIdToSlug = new Map<string, string>();

  async function resolveProject(projId?: string, projSlug?: string) {
    const key = projId ? `id:${projId}` : projSlug ? `slug:${projSlug}` : null;
    if (!key) return null;
    if (projectCache.has(key)) return projectCache.get(key)!;

    let query: any = supabaseAdmin
      .from('projects')
      .select('id, slug, settings')
      .eq('tenant_id', tenantId);

    if (projId) query = query.eq('id', projId);
    else if (projSlug) query = query.eq('slug', projSlug);

    if (typeof query.is === 'function') {
      query = query.is('deleted_at', null);
    }

    const { data: project } = await query.maybeSingle();
    if (project) {
      projectCache.set(key, project);
      projectCache.set(`id:${project.id}`, project);
      if (project.slug) projectCache.set(`slug:${project.slug}`, project);
      if (project.id && project.slug) projectIdToSlug.set(project.id, project.slug);
    }
    return project || null;
  }

  // Resolve default project if specified at root
  const defaultProject = await resolveProject(payload.project_id, payload.project_slug);
  if (defaultProject?.id && defaultProject?.slug) {
    projectIdToSlug.set(defaultProject.id, defaultProject.slug);
  }

  // Pre-calculate order indices per project
  const projectCurrentOrder = new Map<string, number>();

  async function getNextOrder(projectId: string): Promise<number> {
    if (projectCurrentOrder.has(projectId)) {
      const next = projectCurrentOrder.get(projectId)! + 1000.0;
      projectCurrentOrder.set(projectId, next);
      return next;
    }

    let lastItemQuery: any = supabaseAdmin
      .from('work_items')
      .select('order_index')
      .eq('project_id', projectId);

    if (typeof lastItemQuery.is === 'function') {
      lastItemQuery = lastItemQuery.is('deleted_at', null);
    }

    const { data: lastItem } = await lastItemQuery
      .order('order_index', { ascending: false })
      .limit(1)
      .maybeSingle();

    const startOrder = lastItem?.order_index ? lastItem.order_index + 1000.0 : 1000.0;
    projectCurrentOrder.set(projectId, startOrder);
    return startOrder;
  }

  // Pass 1: Pre-assign UUIDs to all items so same-batch forward and backward references can resolve
  const preassignedItems = payload.items.map((it) => ({
    ...it,
    id: (it as any).id || crypto.randomUUID(),
  }));

  const batchRefMap = new Map<string, (typeof preassignedItems)[0]>();
  const batchIdMap = new Map<string, (typeof preassignedItems)[0]>();

  for (const it of preassignedItems) {
    batchIdMap.set(it.id, it);
    if (it.external_ref_id && typeof it.external_ref_id === 'string' && it.external_ref_id.trim()) {
      batchRefMap.set(it.external_ref_id.trim(), it);
    }
  }

  const rowsToInsert: any[] = [];

  // Pass 2: Atomic validation of all items before inserting anything
  for (let i = 0; i < preassignedItems.length; i++) {
    const it = preassignedItems[i];
    const sizeErr = validateItemPayloadSizes(it);
    if (sizeErr) {
      return {
        success: false,
        count: 0,
        items: [],
        error: `Item at index ${i} invalid: ${sizeErr}`,
        status: 400,
      };
    }

    if (!it.title || typeof it.title !== 'string' || it.title.trim() === '') {
      return {
        success: false,
        count: 0,
        items: [],
        error: `Item at index ${i} is missing required field "title"`,
        status: 400,
      };
    }

    if (it.metadata !== undefined) {
      if (typeof it.metadata !== 'object' || it.metadata === null || Array.isArray(it.metadata)) {
        return {
          success: false,
          count: 0,
          items: [],
          error: `Item "${it.title}" metadata must be an object`,
          status: 400,
        };
      }
      const policyCreateRefusal = validateProtectedPolicyMetadataOnCreate({
        incomingMetadata: it.metadata,
        isCallerAdmin: Boolean(options?.is_caller_admin),
      });
      if (policyCreateRefusal) {
        return {
          success: false,
          count: 0,
          items: [],
          code: policyCreateRefusal.payload.code,
          overridable: policyCreateRefusal.payload.overridable,
          details: policyCreateRefusal.payload.details,
          error: policyCreateRefusal.payload.error,
          status: policyCreateRefusal.status,
        };
      }
    }

    const itemProject =
      (it.project_id || it.project_slug)
        ? await resolveProject(it.project_id, it.project_slug)
        : defaultProject;

    if (!itemProject) {
      return {
        success: false,
        count: 0,
        items: [],
        error: `Item at index ${i} does not have a valid project associated with it`,
        status: 400,
      };
    }

    // Reject self-parenting
    if (it.parent_id && it.parent_id === it.id) {
      return {
        success: false,
        count: 0,
        items: [],
        error: `Item "${it.title}" cannot be its own parent`,
        status: 400,
      };
    }
    if (it.parent_ref_id && it.external_ref_id && it.parent_ref_id.trim() === it.external_ref_id.trim()) {
      return {
        success: false,
        count: 0,
        items: [],
        error: `Item "${it.title}" cannot reference itself as parent`,
        status: 400,
      };
    }

    const settings = itemProject.settings || {};
    const defaultStatus = settings.statuses?.[0]?.id || 'not_started';
    const defaultType = settings.hierarchy?.[(settings.hierarchy?.length || 1) - 1]?.type || 'task';

    const resolvedStatus = it.status || defaultStatus;
    const resolvedType = it.item_type || defaultType;

    // Validate status if project defines statuses
    if (settings.statuses?.length && !settings.statuses.some((s: any) => s.id === resolvedStatus)) {
      return {
        success: false,
        count: 0,
        items: [],
        error: `Item "${it.title}" has invalid status '${resolvedStatus}'. Allowed: [${settings.statuses.map((s: any) => s.id).join(', ')}]`,
        status: 422,
      };
    }

    // Validate type if project defines hierarchy
    if (settings.hierarchy?.length && !settings.hierarchy.some((h: any) => h.type === resolvedType)) {
      return {
        success: false,
        count: 0,
        items: [],
        error: `Item "${it.title}" has invalid item_type '${resolvedType}'. Allowed: [${settings.hierarchy.map((h: any) => h.type).join(', ')}]`,
        status: 422,
      };
    }

    // Validate against allowed_story_types if configured
    if (
      Array.isArray(settings.allowed_story_types) &&
      settings.allowed_story_types.length > 0 &&
      !settings.allowed_story_types.map((t: string) => t.toLowerCase().trim()).includes(resolvedType.toLowerCase().trim())
    ) {
      return {
        success: false,
        count: 0,
        items: [],
        error: `Item "${it.title}" has item type '${resolvedType}' which is not allowed for creation. Allowed types: [${settings.allowed_story_types.join(', ')}]`,
        status: 422,
      };
    }

    // Resolve parent_id (by direct ID or parent_ref_id)
    let resolvedParentId: string | null = it.parent_id || null;
    let resolvedParentType: string | null = null;
    let resolvedParentProjectId: string | null = null;

    if (it.parent_ref_id) {
      const refKey = it.parent_ref_id.trim();
      if (batchRefMap.has(refKey)) {
        const parentBatchItem = batchRefMap.get(refKey)!;
        resolvedParentId = parentBatchItem.id;
        const parentProj = (parentBatchItem.project_id || parentBatchItem.project_slug)
          ? await resolveProject(parentBatchItem.project_id, parentBatchItem.project_slug)
          : defaultProject;
        const parentSettings = parentProj?.settings || {};
        const parentDefaultType = parentSettings.hierarchy?.[(parentSettings.hierarchy?.length || 1) - 1]?.type || 'task';
        resolvedParentType = parentBatchItem.item_type || parentDefaultType;
        resolvedParentProjectId = parentProj?.id || itemProject.id;
      } else {
        let parentQuery: any = supabaseAdmin
          .from('work_items')
          .select('id, item_type, project_id')
          .eq('tenant_id', tenantId)
          .eq('external_ref_id', refKey);

        if (typeof parentQuery.is === 'function') {
          parentQuery = parentQuery.is('deleted_at', null);
        }

        const { data: parentItem } = await parentQuery.maybeSingle();
        if (!parentItem) {
          return {
            success: false,
            count: 0,
            items: [],
            error: `Parent with reference '${refKey}' not found`,
            status: 404,
          };
        }
        resolvedParentId = parentItem.id;
        resolvedParentType = parentItem.item_type;
        resolvedParentProjectId = parentItem.project_id;
      }
    } else if (resolvedParentId) {
      if (batchIdMap.has(resolvedParentId)) {
        const parentBatchItem = batchIdMap.get(resolvedParentId)!;
        const parentProj = (parentBatchItem.project_id || parentBatchItem.project_slug)
          ? await resolveProject(parentBatchItem.project_id, parentBatchItem.project_slug)
          : defaultProject;
        const parentSettings = parentProj?.settings || {};
        const parentDefaultType = parentSettings.hierarchy?.[(parentSettings.hierarchy?.length || 1) - 1]?.type || 'task';
        resolvedParentType = parentBatchItem.item_type || parentDefaultType;
        resolvedParentProjectId = parentProj?.id || itemProject.id;
      } else {
        let parentQuery: any = supabaseAdmin
          .from('work_items')
          .select('id, item_type, project_id')
          .eq('tenant_id', tenantId)
          .eq('id', resolvedParentId);

        if (typeof parentQuery.is === 'function') {
          parentQuery = parentQuery.is('deleted_at', null);
        }

        const { data: parentItem } = await parentQuery.maybeSingle();
        if (!parentItem) {
          return {
            success: false,
            count: 0,
            items: [],
            error: `Parent item '${resolvedParentId}' not found`,
            status: 404,
          };
        }
        resolvedParentType = parentItem.item_type;
        resolvedParentProjectId = parentItem.project_id;
      }
    }

    // Validate parent relationship
    if (resolvedParentId) {
      if (resolvedParentProjectId && resolvedParentProjectId !== itemProject.id) {
        return {
          success: false,
          count: 0,
          items: [],
          error: 'Parent item must belong to the same project',
          status: 400,
        };
      }

      if (settings.hierarchy?.length && resolvedParentType) {
        const nestCheck = validateHierarchyNesting(resolvedParentType, resolvedType, settings.hierarchy);
        if (!nestCheck.valid) {
          return {
            success: false,
            count: 0,
            items: [],
            error: nestCheck.message,
            status: 422,
          };
        }
      }
    }

    const orderIdx = it.order_index ?? (await getNextOrder(itemProject.id));
    const now = new Date().toISOString();

    let resolvedExternalRefId = it.external_ref_id?.trim() || null;
    if (!resolvedExternalRefId) {
      const prefix = deriveProjectPrefix({ slug: itemProject.slug, settings });
      const [genRef] = await generateSequentialRefsForBatch(
        itemProject.id,
        prefix,
        1,
        new Set(rowsToInsert.map((r) => r.external_ref_id).filter(Boolean))
      );
      resolvedExternalRefId = genRef || null;
    }

    rowsToInsert.push({
      id: it.id,
      tenant_id: tenantId,
      project_id: itemProject.id,
      parent_id: resolvedParentId,
      external_ref_id: resolvedExternalRefId,
      item_type: resolvedType,
      status: resolvedStatus,
      title: it.title.trim(),
      description: it.description || null,
      assignee: it.assignee || null,
      order_index: orderIdx,
      metadata: it.metadata || {},
      created_at: now,
      updated_at: now,
    });
  }

  const { data: inserted, error: insertErr } = await supabaseAdmin
    .from('work_items')
    .insert(rowsToInsert)
    .select('*');

  if (insertErr) {
    return {
      success: false,
      count: 0,
      items: [],
      error: insertErr.message,
      status: 400,
    };
  }

  const items = (inserted || []) as WorkItem[];

  // Record audit logs for bulk created items
  if (items.length > 0) {
    await recordBulkAuditLogs(
      items.map((it) => ({
        tenant_id: tenantId,
        project_id: it.project_id,
        item_id: it.id,
        actor_id: options?.actorId || null,
        actor_name: options?.actorName || 'System',
        action: 'create',
        changed_fields: { created: { before: null, after: it } },
      }))
    ).catch(() => {});
  }

  // Dispatch notifications for assigned created items
  const assignedItems = items.filter((it) => it.assignee);
  if (assignedItems.length > 0) {
    try {
      let resolvedTenantSlug = options?.tenantSlug;
      if (!resolvedTenantSlug) {
        const { data: t } = await supabaseAdmin
          .from('tenants')
          .select('slug')
          .eq('id', tenantId)
          .maybeSingle();
        resolvedTenantSlug = t?.slug;
      }

      const resolver = await getTenantMemberRecipients(tenantId);
      const notificationPromises: Promise<any>[] = [];

      for (const it of assignedItems) {
        const recipient = resolver.resolve(it.assignee);
        if (recipient) {
          notificationPromises.push(
            dispatchItemNotifications({
              tenantId,
              tenantSlug: resolvedTenantSlug,
              projectId: it.project_id,
              projectSlug: projectIdToSlug.get(it.project_id),
              item: it,
              beforeItem: null,
              actorId: options?.actorId || null,
              actorName: options?.actorName || 'System',
              recipientUser: recipient,
            })
          );
        }
      }

      if (notificationPromises.length > 0) {
        await Promise.allSettled(notificationPromises);
      }
    } catch (notifErr) {
      console.warn('[tracker:bulk-items] Failed to dispatch create notifications:', notifErr);
    }
  }

  return {
    success: true,
    count: items.length,
    items,
  };
}

/**
 * Helper to dispatch item notifications for bulk mutations where status or assignee changed.
 */
async function dispatchBulkNotifications(
  tenantId: string,
  updatedItems: WorkItem[],
  beforeLookup: (id: string) => any,
  options?: { tenantSlug?: string; actorId?: string | null; actorName?: string | null }
): Promise<void> {
  const notificationCandidates = updatedItems.filter((updated) => {
    const before = beforeLookup(updated.id);
    if (!before) return false;
    const statusChanged = before.status !== undefined && before.status !== null && before.status !== updated.status;
    const assignmentChanged = updated.assignee !== undefined && updated.assignee !== null && updated.assignee !== before.assignee;
    return statusChanged || assignmentChanged;
  });

  if (notificationCandidates.length === 0) return;

  try {
    let resolvedTenantSlug = options?.tenantSlug;
    if (!resolvedTenantSlug) {
      const { data: t } = await supabaseAdmin
        .from('tenants')
        .select('slug')
        .eq('id', tenantId)
        .maybeSingle();
      resolvedTenantSlug = t?.slug;
    }

    // Resolve project slugs for unique projects among notification candidates
    const projectIds = Array.from(new Set(notificationCandidates.map((c) => c.project_id)));
    const projectSlugMap = new Map<string, string>();
    if (projectIds.length > 0) {
      let pQuery: any = supabaseAdmin
        .from('projects')
        .select('id, slug')
        .eq('tenant_id', tenantId);

      if (typeof pQuery?.in === 'function') {
        pQuery = pQuery.in('id', projectIds);
      }
      const { data: projs } = await pQuery;
      for (const p of projs || []) {
        if (p.id && p.slug) {
          projectSlugMap.set(p.id, p.slug);
        }
      }
    }

    const resolver = await getTenantMemberRecipients(tenantId);
    const notificationPromises: Promise<any>[] = [];

    for (const updated of notificationCandidates) {
      const before = beforeLookup(updated.id);
      const targetAssignee = updated.assignee || before?.assignee;
      const recipient = resolver.resolve(targetAssignee);
      if (recipient) {
        notificationPromises.push(
          dispatchItemNotifications({
            tenantId,
            tenantSlug: resolvedTenantSlug,
            projectId: updated.project_id,
            projectSlug: projectSlugMap.get(updated.project_id),
            item: updated,
            beforeItem: before,
            actorId: options?.actorId || null,
            actorName: options?.actorName || 'System',
            recipientUser: recipient,
          })
        );
      }
    }

    if (notificationPromises.length > 0) {
      await Promise.allSettled(notificationPromises);
    }
  } catch (err: any) {
    console.warn('[tracker:bulk-items] Failed to dispatch bulk notifications:', err?.message || err);
  }
}

/**
 * Bulk update work items (uniform or heterogeneous) within tenant context
 */
export async function handleBulkUpdateItems(
  tenantId: string,
  payload: BulkUpdatePayload,
  options?: {
    tenantSlug?: string;
    actorId?: string | null;
    actorName?: string | null;
    is_caller_admin?: boolean;
    governance_bypass?: boolean;
    override_guard?: boolean;
    override_param?: string | null;
  }
): Promise<{
  success: boolean;
  updated_count: number;
  items: WorkItem[];
  error?: string;
  code?: string;
  overridable?: boolean;
  details?: Record<string, unknown>;
  errors?: string[];
  warnings?: MutationWarning[];
  status?: number;
}> {
  const isCallerAdmin = options?.is_caller_admin !== undefined ? Boolean(options.is_caller_admin) : true;
  const isGuardOverridden = Boolean(options?.override_guard);
  const overriddenGuardsById = new Map<
    string,
    Array<{ code: string; reason: string; details?: Record<string, unknown> }>
  >();

  const recordOverriddenGuard = (
    itemId: string,
    entry: { code: string; reason: string; details?: Record<string, unknown> }
  ) => {
    const existing = overriddenGuardsById.get(itemId) || [];
    existing.push(entry);
    overriddenGuardsById.set(itemId, existing);
  };

  const applyGuardOverrideMetadata = (
    itemId: string,
    baseMeta: Record<string, any> | null | undefined,
    patchFields: Record<string, any>
  ) => {
    const guards = overriddenGuardsById.get(itemId);
    if (!guards || guards.length === 0) return;
    const prevMeta =
      patchFields.metadata !== undefined
        ? patchFields.metadata
        : (baseMeta && typeof baseMeta === 'object' ? baseMeta : {});
    const prevOverrides = Array.isArray(prevMeta.guard_overrides) ? prevMeta.guard_overrides : [];
    const auditRecord = {
      overridden_by: options?.actorName || options?.actorId || 'System',
      overridden_at: new Date().toISOString(),
      override_parameter: options?.override_param || 'override_guard',
      overridden_guards: guards,
    };
    patchFields.metadata = {
      ...prevMeta,
      last_guard_override: {
        overridden_by: auditRecord.overridden_by,
        overridden_at: auditRecord.overridden_at,
        override_parameter: auditRecord.override_parameter,
        overridden_guards: guards.map((g) => g.code),
      },
      guard_overrides: [...prevOverrides, auditRecord],
    };
  };

  async function finalizeUpdatedItems(
    updatedList: WorkItem[],
    getBefore: (id: string) => any
  ): Promise<{ items: WorkItem[]; warnings: MutationWarning[] }> {
    const allWarnings: MutationWarning[] = [];
    const sideEffectResults = await Promise.all(
      updatedList.map(async (updated) => {
        const before = getBefore(updated.id);
        const settings = updated.project_id ? await getProjectSettings(updated.project_id) : undefined;
        return await executeNonBlockingCompletionSideEffects({
          supabaseClient: supabaseAdmin,
          tenantId,
          priorItem: before,
          updatedItem: updated,
          projectSettings: settings,
        });
      })
    );

    const finalItems = sideEffectResults.map((res) => {
      if (res.warnings.length > 0) {
        allWarnings.push(...res.warnings);
      }
      return res.item as WorkItem;
    });

    const auditEntries = finalItems
      .map((updated) => {
        const before = getBefore(updated.id);
        const diff = computeChangedFields(before, updated);
        const guards = overriddenGuardsById.get(updated.id);
        if (isGuardOverridden && (guards?.length || options?.override_guard)) {
          diff.guard_override = {
            before: null,
            after: {
              overridden_by: options?.actorName || options?.actorId || 'System',
              overridden_at: new Date().toISOString(),
              override_parameter: options?.override_param || 'override_guard',
              overridden_guards: guards || [],
            },
          };
        }
        return {
          tenant_id: tenantId,
          project_id: updated.project_id,
          item_id: updated.id,
          actor_id: options?.actorId || null,
          actor_name: options?.actorName || 'System',
          action: 'update' as const,
          changed_fields: diff,
        };
      })
      .filter((entry) => Object.keys(entry.changed_fields).length > 0);

    if (auditEntries.length > 0) {
      await recordBulkAuditLogs(auditEntries).catch(() => {});
    }

    await dispatchBulkNotifications(tenantId, finalItems, getBefore, options);

    // Non-blocking batched efficiency cache invalidation across bulk updated items
    const invalidatedDates = new Set<string>();
    for (const updated of finalItems) {
      const before = getBefore(updated.id);
      const beforeSettings = before?.project_id ? projectSettingsCache.get(before.project_id) : undefined;
      const afterSettings = updated.project_id ? projectSettingsCache.get(updated.project_id) : undefined;
      if (
        shouldInvalidateEfficiencyCache({
          priorItem: before,
          nextItem: updated,
          priorSettings: beforeSettings,
          nextSettings: afterSettings,
        })
      ) {
        for (const d of collectAffectedEfficiencyDates({ priorItem: before, nextItem: updated })) {
          invalidatedDates.add(d);
        }
      }
    }
    if (invalidatedDates.size > 0) {
      const auditLookupItems = finalItems
        .filter((updated) => {
          const before = getBefore(updated.id);
          return (
            before?.id &&
            needsAuditCompletionDateLookup(before, updated) &&
            shouldInvalidateEfficiencyCache({
              priorItem: before,
              nextItem: updated,
              priorSettings: before?.project_id ? projectSettingsCache.get(before.project_id) : undefined,
              nextSettings: updated.project_id ? projectSettingsCache.get(updated.project_id) : undefined,
            })
          );
        })
        .map((updated) => ({
          itemId: updated.id,
          settings:
            projectSettingsCache.get(getBefore(updated.id)?.project_id || '') ||
            projectSettingsCache.get(updated.project_id || ''),
        }));
      scheduleEfficiencyCacheInvalidation({
        supabaseClient: supabaseAdmin,
        tenantId,
        dates: Array.from(invalidatedDates),
        auditLookupItems,
      });
    }

    return { items: finalItems, warnings: allWarnings };
  }
  // Shared project settings cache
  const projectSettingsCache = new Map<string, ProjectSettings>();
  async function getProjectSettings(projectId: string): Promise<ProjectSettings> {
    if (projectSettingsCache.has(projectId)) return projectSettingsCache.get(projectId)!;
    let projQuery: any = supabaseAdmin
      .from('projects')
      .select('id, settings')
      .eq('tenant_id', tenantId)
      .eq('id', projectId);
    if (typeof projQuery.is === 'function') {
      projQuery = projQuery.is('deleted_at', null);
    }
    const { data: proj } = await projQuery.maybeSingle();
    const settings = proj?.settings || {};
    projectSettingsCache.set(projectId, settings);
    return settings;
  }

  // Shared project relational sprints cache
  const projectSprintsCache = new Map<string, any[]>();
  async function getProjectSprints(projectId: string): Promise<any[]> {
    if (projectSprintsCache.has(projectId)) return projectSprintsCache.get(projectId)!;
    try {
      let sprintQuery: any = supabaseAdmin
        .from('sprints')
        .select('id, name, status, is_active, project_id')
        .eq('tenant_id', tenantId);

      if (projectId && typeof sprintQuery.or === 'function') {
        sprintQuery = sprintQuery.or(`project_id.eq.${projectId},project_id.is.null`);
      } else if (projectId && typeof sprintQuery.eq === 'function') {
        sprintQuery = sprintQuery.eq('project_id', projectId);
      }

      const { data: dbSprints } = await sprintQuery;
      const list = Array.isArray(dbSprints) ? dbSprints : [];
      projectSprintsCache.set(projectId, list);
      return list;
    } catch {
      projectSprintsCache.set(projectId, []);
      return [];
    }
  }

  // Checks whether a sprint name is defined in another project (or relational sprints table)
  // within this tenant, so cross-project moves fail explicitly when a target project lacks the sprint.
  const tenantOtherSprintNamesCache = new Map<string, boolean>();
  async function isSprintDefinedInOtherTenantProject(
    sprintName: string,
    targetProjectId: string,
    batchProjectIds: string[]
  ): Promise<boolean> {
    const cacheKey = `${targetProjectId}::${sprintName}`;
    if (tenantOtherSprintNamesCache.has(cacheKey)) {
      return tenantOtherSprintNamesCache.get(cacheKey)!;
    }

    // 1. Check all other projects represented in this bulk batch via existing cached helpers
    for (const otherProjId of batchProjectIds) {
      if (!otherProjId || otherProjId === targetProjectId) continue;
      const otherSettings = await getProjectSettings(otherProjId);
      const otherDbSprints = await getProjectSprints(otherProjId);
      const otherDefs = [
        ...otherDbSprints,
        ...(otherSettings?.sprint_settings?.sprints || []),
      ];
      if (otherDefs.some((s: any) => s && (s.name === sprintName || s.id === sprintName))) {
        tenantOtherSprintNamesCache.set(cacheKey, true);
        return true;
      }
    }

    // 2. Check relational sprints table across tenant
    try {
      const sprintsTable: any = supabaseAdmin.from('sprints');
      if (typeof sprintsTable?.select === 'function') {
        let q: any = sprintsTable.select('id, name, project_id');
        if (typeof q?.eq === 'function') {
          q = q.eq('tenant_id', tenantId);
          if (typeof q?.eq === 'function') {
            q = q.eq('name', sprintName);
          }
          const res = await q;
          if (
            Array.isArray(res?.data) &&
            res.data.some((s: any) => s && s.name === sprintName && s.project_id && s.project_id !== targetProjectId)
          ) {
            tenantOtherSprintNamesCache.set(cacheKey, true);
            return true;
          }
        }
      }
    } catch {
      // Safe fallback for minimal test doubles
    }

    // 3. Check other non-deleted projects in tenant settings
    try {
      const projectsTable: any = supabaseAdmin.from('projects');
      if (typeof projectsTable?.select === 'function') {
        let pq: any = projectsTable.select('id, settings').eq('tenant_id', tenantId);
        if (typeof pq?.is === 'function') {
          pq = pq.is('deleted_at', null);
        }
        const res = await pq;
        if (Array.isArray(res?.data)) {
          const foundInOther = res.data.some((p: any) => {
            if (!p || p.id === targetProjectId) return false;
            const list = p.settings?.sprint_settings?.sprints;
            return Array.isArray(list) && list.some((s: any) => s && (s.name === sprintName || s.id === sprintName));
          });
          if (foundInOther) {
            tenantOtherSprintNamesCache.set(cacheKey, true);
            return true;
          }
        }
      }
    } catch {
      // Safe fallback for minimal test doubles
    }

    tenantOtherSprintNamesCache.set(cacheKey, false);
    return false;
  }

  /**
   * Validates and reconciles sprint assignment fields for an item in a bulk update batch,
   * rejecting explicit foreign/missing UUIDs and cross-project moves where the target sprint
   * does not exist in the item's project.
   */
  async function applyAndValidateSprintFields(params: {
    existingItem: any;
    projectSettings: ProjectSettings;
    explicitSprintIdInput: string | null | undefined;
    effectiveMetadataInput: Record<string, any>;
    patchFields: Record<string, any>;
    isGovernanceBypassed: boolean;
    batchProjectIds: string[];
  }): Promise<{ ok: true } | { ok: false; failure: any }> {
    const {
      existingItem,
      projectSettings,
      explicitSprintIdInput,
      effectiveMetadataInput,
      patchFields,
      isGovernanceBypassed,
      batchProjectIds,
    } = params;

    const projectSprints = await getProjectSprints(existingItem.project_id);
    const sprints = [
      ...projectSprints,
      ...(projectSettings?.sprint_settings?.sprints || []),
    ];

    const explicitMetaSprintId = Object.prototype.hasOwnProperty.call(effectiveMetadataInput, 'sprint_id')
      ? effectiveMetadataInput.sprint_id
      : undefined;
    const isMetaSprintIdChanged =
      explicitMetaSprintId !== undefined &&
      explicitMetaSprintId !== existingItem.metadata?.sprint_id &&
      explicitMetaSprintId !== existingItem.sprint_id;

    const explicitUuidCandidates = [
      explicitSprintIdInput,
      isMetaSprintIdChanged ? explicitMetaSprintId : undefined,
    ].filter((val): val is string => isUuid(val));

    for (const candidateUuid of explicitUuidCandidates) {
      const matchedByUuid = sprints.find((s: any) => s && s.id === candidateUuid);
      if (!matchedByUuid) {
        return {
          ok: false,
          failure: {
            success: false,
            updated_count: 0,
            items: [],
            code: 'SPRINT_NOT_FOUND',
            overridable: false,
            details: { project_id: existingItem.project_id, sprint_id: candidateUuid },
            error: `Target sprint '${candidateUuid}' not found in project '${existingItem.project_id}' or workspace.`,
            status: 404,
          },
        };
      }
    }

    const mergedMetadata = reconcileSprintMetadata(
      existingItem.metadata,
      effectiveMetadataInput,
      projectSettings,
      {
        governanceBypass: isGovernanceBypassed,
        availableSprints: projectSprints,
      }
    );

    const requestedSprintName =
      typeof effectiveMetadataInput.sprint === 'string'
        ? effectiveMetadataInput.sprint.trim()
        : '';
    const isTargetingNamedSprint =
      Boolean(requestedSprintName) && requestedSprintName !== '__none__';

    const targetSprintName = mergedMetadata.sprint || mergedMetadata.sprint_id;
    const targetSprintDef = targetSprintName
      ? sprints.find(
          (s: any) => s.name === targetSprintName || s.id === targetSprintName
        )
      : null;

    if (isTargetingNamedSprint && !targetSprintDef) {
      const definedElsewhere = await isSprintDefinedInOtherTenantProject(
        requestedSprintName,
        existingItem.project_id,
        batchProjectIds
      );
      if (definedElsewhere) {
        return {
          ok: false,
          failure: {
            success: false,
            updated_count: 0,
            items: [],
            code: 'SPRINT_NOT_FOUND_IN_PROJECT',
            overridable: false,
            details: { project_id: existingItem.project_id, sprint: requestedSprintName },
            error: `Cannot move item "${existingItem.title || existingItem.id}" to "${requestedSprintName}": target sprint does not exist in project '${existingItem.project_id}'.`,
            status: 422,
          },
        };
      }
    }

    const { isIntake, activeSprint } = isMovingIntoActiveSprint(
      existingItem.metadata,
      mergedMetadata,
      sprints
    );

    const isTargetSprintActive = targetSprintDef
      ? Boolean(targetSprintDef.status === 'active' || targetSprintDef.is_active || targetSprintDef.is_current)
      : false;

    // Only mark added_mid_sprint when genuinely entering an active sprint
    if (isIntake && activeSprint) {
      if (isGovernanceBypassed) {
        mergedMetadata.governance_bypass = true;
        mergedMetadata.added_mid_sprint = true;
      }
    } else if (!mergedMetadata.sprint || mergedMetadata.sprint === '__none__' || !isTargetSprintActive) {
      // Cleared, moved to backlog, or moved to a non-active (planned/completed) sprint: purge intake marker
      delete mergedMetadata.added_mid_sprint;
      if (!isGovernanceBypassed) {
        delete mergedMetadata.governance_bypass;
      }
    } else if (!isGovernanceBypassed) {
      delete mergedMetadata.governance_bypass;
    }

    patchFields.metadata = mergedMetadata;

    // Synchronize relational sprint_id if present in metadata or moved to backlog
    if (mergedMetadata.sprint_id !== undefined) {
      patchFields.sprint_id = isUuid(mergedMetadata.sprint_id) ? mergedMetadata.sprint_id : null;
    } else if (explicitSprintIdInput !== undefined) {
      patchFields.sprint_id = isUuid(explicitSprintIdInput) ? explicitSprintIdInput : null;
    } else if ('sprint' in effectiveMetadataInput || 'sprint_id' in effectiveMetadataInput) {
      patchFields.sprint_id = null;
    }

    // Active sprint estimate immutability guard: check items already in an active sprint
    const itemSprint = existingItem.metadata?.sprint || existingItem.metadata?.sprint_id;
    if (itemSprint && !isGovernanceBypassed) {
      const activeSprintDef = sprints.find(
        (s: any) =>
          (s.id === itemSprint || s.name === itemSprint) &&
          (s.status === 'active' || s.is_active || s.is_current)
      );
      if (activeSprintDef) {
        try {
          validateEstimateImmutability(
            existingItem,
            mergedMetadata,
            activeSprintDef,
            projectSettings?.sprint_metrics || projectSettings?.metric_rules
          );
        } catch (err: any) {
          return {
            ok: false,
            failure: {
              success: false,
              updated_count: 0,
              items: [],
              error: err.message || `Estimates are locked while sprint "${activeSprintDef.name}" is active.`,
              status: err.status || 409,
            },
          };
        }
      }
    }

    // Active sprint immutability guard
    if (isIntake && activeSprint && !isGovernanceBypassed) {
      const hasPoints =
        (existingItem.metadata?.story_points !== undefined && existingItem.metadata?.story_points !== null && Number(existingItem.metadata.story_points) > 0) ||
        (existingItem.metadata?.points !== undefined && existingItem.metadata?.points !== null && Number(existingItem.metadata.points) > 0) ||
        (mergedMetadata?.story_points !== undefined && mergedMetadata?.story_points !== null && Number(mergedMetadata.story_points) > 0);
      const isAddedMidSprint = Boolean(
        mergedMetadata?.added_mid_sprint || existingItem.metadata?.added_mid_sprint
      );
      if (hasPoints && !isAddedMidSprint) {
        return {
          ok: false,
          failure: {
            success: false,
            updated_count: 0,
            items: [],
            error: `Cannot assign item "${existingItem.title || existingItem.id}" with estimated points to active sprint "${activeSprint.name}". Active sprint scope is locked.`,
            status: 409,
          },
        };
      }
    }

    return { ok: true };
  }

  // Modality A: Uniform update on `ids` with `updates` object
  if (Array.isArray(payload.ids) && payload.ids.length > 0 && payload.updates && typeof payload.updates === 'object') {
    const { ids, updates } = payload;

    if (ids.length > MAX_BULK_ITEMS) {
      return {
        success: false,
        updated_count: 0,
        items: [],
        error: `Bulk operations are limited to a maximum of ${MAX_BULK_ITEMS} items`,
        status: 400,
      };
    }

    for (const id of ids) {
      if (typeof id !== 'string' || id.length > MAX_ID_LENGTH) {
        return {
          success: false,
          updated_count: 0,
          items: [],
          error: `Item identifier exceeds maximum allowed length of ${MAX_ID_LENGTH} characters`,
          status: 400,
        };
      }
    }

    const updatesSizeErr = validateItemPayloadSizes(updates);
    if (updatesSizeErr) {
      return {
        success: false,
        updated_count: 0,
        items: [],
        error: `Bulk updates payload invalid: ${updatesSizeErr}`,
        status: 400,
      };
    }

    // Fetch existing active items
    let fetchQuery: any = supabaseAdmin
      .from('work_items')
      .select('*')
      .in('id', ids)
      .eq('tenant_id', tenantId);

    if (typeof fetchQuery.is === 'function') {
      fetchQuery = fetchQuery.is('deleted_at', null);
    }

    const { data: existingItems, error: fetchErr } = await fetchQuery;
    if (fetchErr) {
      return { success: false, updated_count: 0, items: [], error: fetchErr.message, status: 500 };
    }

    if (!existingItems || existingItems.length === 0) {
      return {
        success: false,
        updated_count: 0,
        items: [],
        error: 'No matching active items found for the provided IDs',
        status: 404,
      };
    }

    const now = new Date().toISOString();
    const plannedUpdates: Array<{ id: string; fields: Record<string, any> }> = [];
    const batchProjectIds: string[] = Array.from(
      new Set<string>(existingItems.map((e: any) => e.project_id).filter(Boolean))
    );

    // Pre-validate all items before any writes are made
    for (const item of existingItems) {
      const projectSettings = await getProjectSettings(item.project_id);

      if (isItemImmutableDueToCompletedSprint(item, projectSettings)) {
        return {
          success: false,
          updated_count: 0,
          items: [],
          code: 'SPRINT_LOCKED',
          overridable: false,
          details: { item_id: item.id, sprint: item.metadata?.sprint ?? null },
          error: `Item "${item.title || item.id}" was completed in closed sprint "${item.metadata?.sprint}" and is immutable.`,
          status: 403,
        };
      }

      const effectiveType = updates.item_type !== undefined ? updates.item_type : item.item_type;
      const effectiveStatus = updates.status !== undefined ? updates.status : item.status;
      const effectiveParentId = updates.parent_id !== undefined ? updates.parent_id : item.parent_id;

      // Validate status
      if (updates.status !== undefined && projectSettings?.statuses?.length) {
        if (!projectSettings.statuses.some((s: any) => s.id === effectiveStatus)) {
          return {
            success: false,
            updated_count: 0,
            items: [],
            error: `Item "${item.title || item.id}" has invalid status '${effectiveStatus}'. Allowed: [${projectSettings.statuses.map((s: any) => s.id).join(', ')}]`,
            status: 422,
          };
        }
      }

      // Validate item_type
      if (updates.item_type !== undefined && projectSettings?.hierarchy?.length) {
        if (!projectSettings.hierarchy.some((h: any) => h.type === effectiveType)) {
          return {
            success: false,
            updated_count: 0,
            items: [],
            error: `Item "${item.title || item.id}" has invalid item_type '${effectiveType}'. Allowed: [${projectSettings.hierarchy.map((h: any) => h.type).join(', ')}]`,
            status: 422,
          };
        }
      }

      let targetParentId = updates.parent_id !== undefined ? updates.parent_id : item.parent_id;

      // Validate parent hierarchy
      if (effectiveParentId) {
        if (effectiveParentId === item.id) {
          return {
            success: false,
            updated_count: 0,
            items: [],
            error: 'Item cannot be its own parent',
            status: 400,
          };
        }

        let parentItem = existingItems.find((e: any) => e.id === effectiveParentId);
        if (!parentItem) {
          let parentQuery: any = supabaseAdmin
            .from('work_items')
            .select('id, item_type, project_id')
            .eq('tenant_id', tenantId)
            .eq('id', effectiveParentId);
          if (typeof parentQuery.is === 'function') {
            parentQuery = parentQuery.is('deleted_at', null);
          }
          const { data: p } = await parentQuery.maybeSingle();
          parentItem = p;
        }

        if (!parentItem) {
          return {
            success: false,
            updated_count: 0,
            items: [],
            error: `Parent item '${effectiveParentId}' not found`,
            status: 404,
          };
        }

        if (parentItem.project_id !== item.project_id) {
          return {
            success: false,
            updated_count: 0,
            items: [],
            error: 'Parent item must belong to the same project',
            status: 400,
          };
        }

        if (projectSettings?.hierarchy?.length) {
          const nestCheck = validateHierarchyNesting(parentItem.item_type, effectiveType, projectSettings.hierarchy);
          if (!nestCheck.valid) {
            if (updates.parent_id !== undefined) {
              return {
                success: false,
                updated_count: 0,
                items: [],
                error: nestCheck.message,
                status: 422,
              };
            }
            // Auto-clear incompatible parent if type was changed without explicitly setting parent_id
            targetParentId = null;
          }
        }
      }

      const itemUpdate: Record<string, any> = {
        updated_at: now,
      };

      if (updates.title !== undefined) itemUpdate.title = updates.title;
      if (updates.description !== undefined) itemUpdate.description = updates.description;
      if (updates.status !== undefined) itemUpdate.status = updates.status;
      if (updates.item_type !== undefined) itemUpdate.item_type = updates.item_type;
      if (updates.assignee !== undefined) itemUpdate.assignee = updates.assignee;
      if (updates.parent_id !== undefined || targetParentId !== item.parent_id) {
        itemUpdate.parent_id = targetParentId;
      }
      if (updates.order_index !== undefined) itemUpdate.order_index = updates.order_index;
      if (updates.sprint_id !== undefined) itemUpdate.sprint_id = isUuid(updates.sprint_id) ? updates.sprint_id : null;

      const isGovernanceBypassed = options?.governance_bypass !== undefined
        ? Boolean(options.governance_bypass)
        : false;

      // Ensure direct sprint_id updates are reconciled with metadata and subjected to sprint guardrails
      const effectiveMetadataInput: Record<string, any> | undefined = updates.metadata !== undefined
        ? { ...updates.metadata }
        : updates.sprint_id !== undefined
        ? { sprint_id: updates.sprint_id }
        : undefined;

      if (updates.sprint_id !== undefined && effectiveMetadataInput && !('sprint_id' in effectiveMetadataInput)) {
        effectiveMetadataInput.sprint_id = updates.sprint_id;
      }

      if (effectiveMetadataInput !== undefined) {
        const policyEditRefusal = validateProtectedPolicyMetadataEdits({
          existingMetadata: item.metadata,
          incomingMetadata: effectiveMetadataInput,
          fullReplacement: false,
          isCallerAdmin,
        });
        if (policyEditRefusal) {
          return {
            success: false,
            updated_count: 0,
            items: [],
            code: policyEditRefusal.payload.code,
            overridable: policyEditRefusal.payload.overridable,
            details: policyEditRefusal.payload.details,
            error: policyEditRefusal.payload.error,
            status: policyEditRefusal.status,
          };
        }

        const sprintRes = await applyAndValidateSprintFields({
          existingItem: item,
          projectSettings,
          explicitSprintIdInput: updates.sprint_id,
          effectiveMetadataInput,
          patchFields: itemUpdate,
          isGovernanceBypassed,
          batchProjectIds,
        });
        if (!sprintRes.ok) {
          return sprintRes.failure;
        }
      }

      if (updates.assignee !== undefined && updates.assignee !== item.assignee) {
        const reassignRefusal = evaluateReassignmentGuards(item, updates.assignee, {
          actorId: options?.actorId,
          actorName: options?.actorName,
        });
        if (reassignRefusal) {
          if (isGuardOverridden && reassignRefusal.payload.overridable) {
            recordOverriddenGuard(item.id, {
              code: reassignRefusal.payload.code,
              reason: reassignRefusal.payload.error,
              details: reassignRefusal.payload.details,
            });
          } else {
            return {
              success: false,
              updated_count: 0,
              items: [],
              code: reassignRefusal.payload.code,
              overridable: reassignRefusal.payload.overridable,
              details: reassignRefusal.payload.details,
              error: reassignRefusal.payload.error,
              status: reassignRefusal.status,
            };
          }
        }
      }

      if (updates.status !== undefined && updates.status !== item.status) {
        const candidateMetadata = {
          ...(item.metadata || {}),
          ...(itemUpdate.metadata || {}),
          ...(updates.metadata && typeof updates.metadata === 'object' ? updates.metadata : {}),
        };
        const guardResult = await evaluateTransitionGuardsWithPrerequisites({
          tenantId,
          item,
          newStatus: updates.status,
          projectSettings,
          patchOrMetadata: {
            ...itemUpdate,
            metadata: candidateMetadata,
          },
        });
        if (!guardResult.allowed) {
          if (isGuardOverridden) {
            recordOverriddenGuard(item.id, {
              code: 'GUARD_REJECTED',
              reason: guardResult.errors.join('; '),
              details: { target_status: updates.status, violations: guardResult.errors },
            });
          } else {
            return {
              success: false,
              updated_count: 0,
              items: [],
              error: guardResult.errors.join('; '),
              code: 'GUARD_REJECTED',
              overridable: true,
              details: {
                target_status: updates.status,
                violations: guardResult.errors,
              },
              errors: guardResult.errors,
              status: 422,
            };
          }
        }

        let artifactRefusal = evaluateArtifactRequirementOnCompletion(
          item,
          { ...item, ...itemUpdate, metadata: candidateMetadata },
          updates.status,
          projectSettings
        );
        if (artifactRefusal) {
          const hasDbProvenance = await hasVerifiedDbArtifactProvenance(
            supabaseAdmin,
            tenantId,
            item.id
          );
          if (hasDbProvenance) {
            artifactRefusal = evaluateArtifactRequirementOnCompletion(
              item,
              { ...item, ...itemUpdate, metadata: candidateMetadata },
              updates.status,
              projectSettings,
              { hasVerifiedDbProvenance: true }
            );
          }
        }
        if (artifactRefusal) {
          if (isGuardOverridden) {
            recordOverriddenGuard(item.id, {
              code: artifactRefusal.payload.code,
              reason: artifactRefusal.payload.error,
              details: artifactRefusal.payload.details,
            });
          } else {
            return {
              success: false,
              updated_count: 0,
              items: [],
              code: artifactRefusal.payload.code,
              overridable: artifactRefusal.payload.overridable,
              details: artifactRefusal.payload.details,
              error: artifactRefusal.payload.error,
              status: artifactRefusal.status,
            };
          }
        }
      }

      applyGuardOverrideMetadata(item.id, item.metadata, itemUpdate);
      plannedUpdates.push({ id: item.id, fields: itemUpdate });
    }

    // Check if updates across all items are completely uniform without per-item differences
    const hasSprintOrMetadataUpdates = updates.metadata !== undefined || updates.sprint_id !== undefined;
    const isCompletelyUniform =
      !hasSprintOrMetadataUpdates &&
      plannedUpdates.every((p) => {
        const keys1 = Object.keys(p.fields).sort();
        const keys2 = Object.keys(plannedUpdates[0].fields).sort();
        return (
          JSON.stringify(keys1) === JSON.stringify(keys2) &&
          keys1.every((k) => k === 'updated_at' || p.fields[k] === plannedUpdates[0].fields[k])
        );
      });

    if (isCompletelyUniform && plannedUpdates.length > 0) {
      let updateQuery: any = supabaseAdmin
        .from('work_items')
        .update(plannedUpdates[0].fields)
        .in('id', ids)
        .eq('tenant_id', tenantId);

      if (typeof updateQuery.is === 'function') {
        updateQuery = updateQuery.is('deleted_at', null);
      }

      let { data: updatedRows, error: updErr } = await updateQuery.select('*');
      if (updErr && 'sprint_id' in plannedUpdates[0].fields && isMissingSprintIdColumnError(updErr)) {
        const fallbackFields = { ...plannedUpdates[0].fields };
        delete fallbackFields.sprint_id;
        let retryQuery: any = supabaseAdmin
          .from('work_items')
          .update(fallbackFields)
          .in('id', ids)
          .eq('tenant_id', tenantId);

        if (typeof retryQuery.is === 'function') {
          retryQuery = retryQuery.is('deleted_at', null);
        }

        const retryRes = await retryQuery.select('*');
        updatedRows = retryRes.data;
        updErr = retryRes.error;
      }
      if (updErr) {
        return { success: false, updated_count: 0, items: [], error: updErr.message, status: 400 };
      }
      const updatedList = (updatedRows || []) as WorkItem[];
      const finalized = await finalizeUpdatedItems(
        updatedList,
        (id) => existingItems.find((e: any) => e.id === id)
      );

      return {
        success: true,
        updated_count: finalized.items.length,
        items: finalized.items,
        ...(finalized.warnings.length > 0 ? { warnings: finalized.warnings } : {}),
      };
    }

    // Execute concurrently using Promise.all to avoid serial request loops
    const updatePromises = plannedUpdates.map(async ({ id, fields }) => {
      let res = await supabaseAdmin
        .from('work_items')
        .update(fields)
        .eq('id', id)
        .eq('tenant_id', tenantId)
        .select('*')
        .single();

      if (res.error && 'sprint_id' in fields && isMissingSprintIdColumnError(res.error)) {
        const fallbackFields = { ...fields };
        delete fallbackFields.sprint_id;
        res = await supabaseAdmin
          .from('work_items')
          .update(fallbackFields)
          .eq('id', id)
          .eq('tenant_id', tenantId)
          .select('*')
          .single();
      }

      return res;
    });

    const results = await Promise.all(updatePromises);
    const updatedItems: WorkItem[] = [];
    let failureError: any = null;

    for (const r of results) {
      if (r.error) {
        failureError = r.error;
        break;
      }
      if (r.data) updatedItems.push(r.data as WorkItem);
    }

    if (failureError) {
      // Roll back any partially committed updates
      if (updatedItems.length > 0) {
        await Promise.allSettled(
          updatedItems.map(async (item) => {
            const original = existingItems.find((e: any) => e.id === item.id);
            if (!original) return;
            const rollbackPayload: Record<string, any> = {
              title: original.title,
              description: original.description,
              status: original.status,
              item_type: original.item_type,
              assignee: original.assignee,
              parent_id: original.parent_id,
              external_ref_id: original.external_ref_id,
              order_index: original.order_index,
              metadata: original.metadata,
              updated_at: original.updated_at,
            };
            if (original.sprint_id !== undefined) {
              rollbackPayload.sprint_id = isUuid(original.sprint_id) ? original.sprint_id : null;
            }
            const rollRes = await supabaseAdmin
              .from('work_items')
              .update(rollbackPayload)
              .eq('id', item.id)
              .eq('tenant_id', tenantId);

            if (rollRes.error && 'sprint_id' in rollbackPayload && isMissingSprintIdColumnError(rollRes.error)) {
              delete rollbackPayload.sprint_id;
              await supabaseAdmin
                .from('work_items')
                .update(rollbackPayload)
                .eq('id', item.id)
                .eq('tenant_id', tenantId);
            }
          })
        );
      }

      return {
        success: false,
        updated_count: 0,
        items: [],
        error: `Bulk update failed: ${failureError.message}. Rolled back all partially applied changes.`,
        status: 400,
      };
    }

    const finalized = await finalizeUpdatedItems(
      updatedItems,
      (id) => existingItems.find((e: any) => e.id === id)
    );

    return {
      success: true,
      updated_count: finalized.items.length,
      items: finalized.items,
      ...(finalized.warnings.length > 0 ? { warnings: finalized.warnings } : {}),
    };
  }

  // Modality B: Heterogeneous update array
  const itemList = payload.items || (Array.isArray(payload) ? (payload as any) : null);
  if (Array.isArray(itemList) && itemList.length > 0) {
    if (itemList.length > MAX_BULK_ITEMS) {
      return {
        success: false,
        updated_count: 0,
        items: [],
        error: `Bulk operations are limited to a maximum of ${MAX_BULK_ITEMS} items`,
        status: 400,
      };
    }

    for (let i = 0; i < itemList.length; i++) {
      if (!itemList[i]?.id) {
        return {
          success: false,
          updated_count: 0,
          items: [],
          error: `Item at index ${i} is missing required "id"`,
          status: 400,
        };
      }
      const sizeErr = validateItemPayloadSizes(itemList[i]);
      if (sizeErr) {
        return {
          success: false,
          updated_count: 0,
          items: [],
          error: `Item at index ${i} invalid: ${sizeErr}`,
          status: 400,
        };
      }
    }

    const targetIds = itemList.map((it) => it.id);

    // Fetch existing active items
    let getBatchQuery: any = supabaseAdmin
      .from('work_items')
      .select('*')
      .in('id', targetIds)
      .eq('tenant_id', tenantId);

    if (typeof getBatchQuery.is === 'function') {
      getBatchQuery = getBatchQuery.is('deleted_at', null);
    }

    const { data: existingBatch, error: fetchErr } = await getBatchQuery;
    if (fetchErr) {
      return { success: false, updated_count: 0, items: [], error: fetchErr.message, status: 500 };
    }

    const existingMap = new Map<string, any>((existingBatch || []).map((e: any) => [e.id, e]));

    // Check for missing items
    for (const it of itemList) {
      if (!existingMap.has(it.id)) {
        return {
          success: false,
          updated_count: 0,
          items: [],
          error: `Item '${it.id}' not found`,
          status: 404,
        };
      }
    }

    // Build complete planned final state for all items in the batch
    const plannedFinalState = new Map<string, any>();
    for (const it of itemList) {
      const existing = existingMap.get(it.id)!;
      plannedFinalState.set(it.id, {
        ...existing,
        ...it,
        parent_id: it.parent_id !== undefined ? it.parent_id : existing.parent_id,
        item_type: it.item_type !== undefined ? it.item_type : existing.item_type,
        status: it.status !== undefined ? it.status : existing.status,
      });
    }

    // Hierarchy cycle detection across the planned batch state before any writes
    for (const [id] of plannedFinalState.entries()) {
      const visited = new Set<string>();
      let currId: string | null | undefined = id;
      while (currId) {
        if (visited.has(currId)) {
          return {
            success: false,
            updated_count: 0,
            items: [],
            error: `Hierarchy cycle detected involving item '${currId}'`,
            status: 400,
          };
        }
        visited.add(currId);
        const parentPlanned = plannedFinalState.get(currId);
        if (parentPlanned) {
          currId = parentPlanned.parent_id;
        } else {
          // Parent is outside the batch, stop cycle walk
          break;
        }
      }
    }

    const now = new Date().toISOString();
    const plannedUpdates: Array<{ id: string; fields: Record<string, any> }> = [];
    const batchProjectIds: string[] = Array.from(
      new Set<string>((existingBatch || []).map((e: any) => e.project_id).filter(Boolean))
    );

    // Pre-validate all items before any writes are made against planned final state
    for (const it of itemList) {
      const existing = existingMap.get(it.id)!;
      const planned = plannedFinalState.get(it.id)!;
      const projectSettings = await getProjectSettings(existing.project_id);

      const effectiveType = planned.item_type;
      const effectiveStatus = planned.status;
      const effectiveParentId = planned.parent_id;

      // Validate status
      if (it.status !== undefined && projectSettings?.statuses?.length) {
        if (!projectSettings.statuses.some((s: any) => s.id === effectiveStatus)) {
          return {
            success: false,
            updated_count: 0,
            items: [],
            error: `Item "${existing.title || existing.id}" has invalid status '${effectiveStatus}'. Allowed: [${projectSettings.statuses.map((s: any) => s.id).join(', ')}]`,
            status: 422,
          };
        }
      }

      // Validate item_type
      if (it.item_type !== undefined && projectSettings?.hierarchy?.length) {
        if (!projectSettings.hierarchy.some((h: any) => h.type === effectiveType)) {
          return {
            success: false,
            updated_count: 0,
            items: [],
            error: `Item "${existing.title || existing.id}" has invalid item_type '${effectiveType}'. Allowed: [${projectSettings.hierarchy.map((h: any) => h.type).join(', ')}]`,
            status: 422,
          };
        }
      }

      let targetParentId = effectiveParentId;

      // Validate parent hierarchy against planned final batch state
      if (effectiveParentId) {
        if (effectiveParentId === existing.id) {
          return {
            success: false,
            updated_count: 0,
            items: [],
            error: 'Item cannot be its own parent',
            status: 400,
          };
        }

        let parentItem = plannedFinalState.get(effectiveParentId) || existingMap.get(effectiveParentId);
        if (!parentItem) {
          let parentQuery: any = supabaseAdmin
            .from('work_items')
            .select('id, item_type, project_id')
            .eq('tenant_id', tenantId)
            .eq('id', effectiveParentId);
          if (typeof parentQuery.is === 'function') {
            parentQuery = parentQuery.is('deleted_at', null);
          }
          const { data: p } = await parentQuery.maybeSingle();
          parentItem = p;
        }

        if (!parentItem) {
          return {
            success: false,
            updated_count: 0,
            items: [],
            error: `Parent item '${effectiveParentId}' not found`,
            status: 404,
          };
        }

        if (parentItem.project_id !== existing.project_id) {
          return {
            success: false,
            updated_count: 0,
            items: [],
            error: 'Parent item must belong to the same project',
            status: 400,
          };
        }

        if (projectSettings?.hierarchy?.length) {
          const nestCheck = validateHierarchyNesting(parentItem.item_type, effectiveType, projectSettings.hierarchy);
          if (!nestCheck.valid) {
            if (it.parent_id !== undefined) {
              return {
                success: false,
                updated_count: 0,
                items: [],
                error: nestCheck.message,
                status: 422,
              };
            }
            targetParentId = null;
            plannedFinalState.get(it.id).parent_id = null;
          }
        }
      }

      const patchFields: Record<string, any> = {
        updated_at: now,
      };

      if (it.title !== undefined) patchFields.title = it.title;
      if (it.description !== undefined) patchFields.description = it.description;
      if (it.status !== undefined) patchFields.status = it.status;
      if (it.item_type !== undefined) patchFields.item_type = it.item_type;
      if (it.assignee !== undefined) patchFields.assignee = it.assignee;
      if (it.parent_id !== undefined || targetParentId !== existing.parent_id) {
        patchFields.parent_id = targetParentId;
      }
      if (it.external_ref_id !== undefined) patchFields.external_ref_id = it.external_ref_id;
      if (it.order_index !== undefined) patchFields.order_index = it.order_index;
      if (it.sprint_id !== undefined) patchFields.sprint_id = isUuid(it.sprint_id) ? it.sprint_id : null;

      const isGovernanceBypassed = options?.governance_bypass !== undefined
        ? Boolean(options.governance_bypass)
        : false;

      // Ensure direct sprint_id updates are reconciled with metadata and subjected to sprint guardrails
      const effectiveMetadataInput: Record<string, any> | undefined = it.metadata !== undefined
        ? { ...it.metadata }
        : it.sprint_id !== undefined
        ? { sprint_id: it.sprint_id }
        : undefined;

      if (it.sprint_id !== undefined && effectiveMetadataInput && !('sprint_id' in effectiveMetadataInput)) {
        effectiveMetadataInput.sprint_id = it.sprint_id;
      }

      if (effectiveMetadataInput !== undefined) {
        const policyEditRefusal = validateProtectedPolicyMetadataEdits({
          existingMetadata: existing.metadata,
          incomingMetadata: effectiveMetadataInput,
          fullReplacement: false,
          isCallerAdmin,
        });
        if (policyEditRefusal) {
          return {
            success: false,
            updated_count: 0,
            items: [],
            code: policyEditRefusal.payload.code,
            overridable: policyEditRefusal.payload.overridable,
            details: policyEditRefusal.payload.details,
            error: policyEditRefusal.payload.error,
            status: policyEditRefusal.status,
          };
        }

        const sprintRes = await applyAndValidateSprintFields({
          existingItem: existing,
          projectSettings,
          explicitSprintIdInput: it.sprint_id,
          effectiveMetadataInput,
          patchFields,
          isGovernanceBypassed,
          batchProjectIds,
        });
        if (!sprintRes.ok) {
          return sprintRes.failure;
        }
      }

      if (it.assignee !== undefined && it.assignee !== existing.assignee) {
        const reassignRefusal = evaluateReassignmentGuards(existing, it.assignee, {
          actorId: options?.actorId,
          actorName: options?.actorName,
        });
        if (reassignRefusal) {
          if (isGuardOverridden && reassignRefusal.payload.overridable) {
            recordOverriddenGuard(existing.id, {
              code: reassignRefusal.payload.code,
              reason: reassignRefusal.payload.error,
              details: reassignRefusal.payload.details,
            });
          } else {
            return {
              success: false,
              updated_count: 0,
              items: [],
              code: reassignRefusal.payload.code,
              overridable: reassignRefusal.payload.overridable,
              details: reassignRefusal.payload.details,
              error: reassignRefusal.payload.error,
              status: reassignRefusal.status,
            };
          }
        }
      }

      if (it.status !== undefined && it.status !== existing.status) {
        const candidateMetadata = {
          ...(existing.metadata || {}),
          ...(patchFields.metadata || {}),
          ...(it.metadata && typeof it.metadata === 'object' ? it.metadata : {}),
        };
        const guardResult = await evaluateTransitionGuardsWithPrerequisites({
          tenantId,
          item: existing,
          newStatus: it.status,
          projectSettings,
          patchOrMetadata: {
            ...patchFields,
            metadata: candidateMetadata,
          },
        });
        if (!guardResult.allowed) {
          if (isGuardOverridden) {
            recordOverriddenGuard(existing.id, {
              code: 'GUARD_REJECTED',
              reason: guardResult.errors.join('; '),
              details: { target_status: it.status, violations: guardResult.errors },
            });
          } else {
            return {
              success: false,
              updated_count: 0,
              items: [],
              error: guardResult.errors.join('; '),
              code: 'GUARD_REJECTED',
              overridable: true,
              details: {
                target_status: it.status,
                violations: guardResult.errors,
              },
              errors: guardResult.errors,
              status: 422,
            };
          }
        }

        let artifactRefusal = evaluateArtifactRequirementOnCompletion(
          existing,
          { ...existing, ...patchFields, metadata: candidateMetadata },
          it.status,
          projectSettings
        );
        if (artifactRefusal) {
          const hasDbProvenance = await hasVerifiedDbArtifactProvenance(
            supabaseAdmin,
            tenantId,
            existing.id
          );
          if (hasDbProvenance) {
            artifactRefusal = evaluateArtifactRequirementOnCompletion(
              existing,
              { ...existing, ...patchFields, metadata: candidateMetadata },
              it.status,
              projectSettings,
              { hasVerifiedDbProvenance: true }
            );
          }
        }
        if (artifactRefusal) {
          if (isGuardOverridden) {
            recordOverriddenGuard(existing.id, {
              code: artifactRefusal.payload.code,
              reason: artifactRefusal.payload.error,
              details: artifactRefusal.payload.details,
            });
          } else {
            return {
              success: false,
              updated_count: 0,
              items: [],
              code: artifactRefusal.payload.code,
              overridable: artifactRefusal.payload.overridable,
              details: artifactRefusal.payload.details,
              error: artifactRefusal.payload.error,
              status: artifactRefusal.status,
            };
          }
        }
      }

      applyGuardOverrideMetadata(existing.id, existing.metadata, patchFields);
      plannedUpdates.push({ id: it.id, fields: patchFields });
    }

    // Execute concurrently using Promise.all to avoid serial request loops
    const updatePromises = plannedUpdates.map(async ({ id, fields }) => {
      let res = await supabaseAdmin
        .from('work_items')
        .update(fields)
        .eq('id', id)
        .eq('tenant_id', tenantId)
        .select('*')
        .single();

      if (res.error && 'sprint_id' in fields && isMissingSprintIdColumnError(res.error)) {
        const fallbackFields = { ...fields };
        delete fallbackFields.sprint_id;
        res = await supabaseAdmin
          .from('work_items')
          .update(fallbackFields)
          .eq('id', id)
          .eq('tenant_id', tenantId)
          .select('*')
          .single();
      }

      return res;
    });

    const results = await Promise.all(updatePromises);
    const updatedItems: WorkItem[] = [];
    let failureError: any = null;

    for (const r of results) {
      if (r.error) {
        failureError = r.error;
        break;
      }
      if (r.data) updatedItems.push(r.data as WorkItem);
    }

    if (failureError) {
      // Roll back any partially committed updates
      if (updatedItems.length > 0) {
        await Promise.allSettled(
          updatedItems.map(async (item) => {
            const original = existingMap.get(item.id);
            if (!original) return;
            const rollbackPayload: Record<string, any> = {
              title: original.title,
              description: original.description,
              status: original.status,
              item_type: original.item_type,
              assignee: original.assignee,
              parent_id: original.parent_id,
              external_ref_id: original.external_ref_id,
              order_index: original.order_index,
              metadata: original.metadata,
              updated_at: original.updated_at,
            };
            if (original.sprint_id !== undefined) {
              rollbackPayload.sprint_id = isUuid(original.sprint_id) ? original.sprint_id : null;
            }
            const rollRes = await supabaseAdmin
              .from('work_items')
              .update(rollbackPayload)
              .eq('id', item.id)
              .eq('tenant_id', tenantId);

            if (rollRes.error && 'sprint_id' in rollbackPayload && isMissingSprintIdColumnError(rollRes.error)) {
              delete rollbackPayload.sprint_id;
              await supabaseAdmin
                .from('work_items')
                .update(rollbackPayload)
                .eq('id', item.id)
                .eq('tenant_id', tenantId);
            }
          })
        );
      }

      return {
        success: false,
        updated_count: 0,
        items: [],
        error: `Bulk update failed: ${failureError.message}. Rolled back all partially applied changes.`,
        status: 400,
      };
    }

    const finalized = await finalizeUpdatedItems(
      updatedItems,
      (id) => existingMap.get(id)
    );

    return {
      success: true,
      updated_count: finalized.items.length,
      items: finalized.items,
      ...(finalized.warnings.length > 0 ? { warnings: finalized.warnings } : {}),
    };
  }

  return {
    success: false,
    updated_count: 0,
    items: [],
    error: 'Payload must provide either { ids, updates } or { items: [...] }',
    status: 400,
  };
}

/**
 * Bulk soft-delete work items within tenant context
 */
export async function handleBulkDeleteItems(
  tenantId: string,
  payload: BulkDeletePayload
): Promise<{ success: boolean; deleted_count: number; deleted_ids: string[]; error?: string; status?: number }> {
  if (!payload || !Array.isArray(payload.ids) || payload.ids.length === 0) {
    return {
      success: false,
      deleted_count: 0,
      deleted_ids: [],
      error: 'Body must include a non-empty "ids" array of string UUIDs',
      status: 400,
    };
  }

  if (payload.ids.length > MAX_BULK_ITEMS) {
    return {
      success: false,
      deleted_count: 0,
      deleted_ids: [],
      error: `Bulk operations are limited to a maximum of ${MAX_BULK_ITEMS} items`,
      status: 400,
    };
  }

  for (const id of payload.ids) {
    if (typeof id !== 'string' || id.length > MAX_ID_LENGTH) {
      return {
        success: false,
        deleted_count: 0,
        deleted_ids: [],
        error: `Item identifier exceeds maximum allowed length of ${MAX_ID_LENGTH} characters`,
        status: 400,
      };
    }
  }

  // Prevent deleting items completed in closed sprints (keep settings in scope for invalidation)
  let deletedCandidates: any[] = [];
  const delProjSettingsCache = new Map<string, ProjectSettings>();
  const workItemsTable = supabaseAdmin.from('work_items');
  if (typeof workItemsTable?.select === 'function') {
    let checkQuery: any = workItemsTable
      .select('id, title, status, metadata, project_id, created_at')
      .in('id', payload.ids)
      .eq('tenant_id', tenantId);
    if (typeof checkQuery?.is === 'function') {
      checkQuery = checkQuery.is('deleted_at', null);
    }
    const { data: itemsToCheck } = (await checkQuery) || {};
    deletedCandidates = itemsToCheck || [];
    if (itemsToCheck && itemsToCheck.length > 0) {
      for (const it of itemsToCheck) {
        let ps = delProjSettingsCache.get(it.project_id);
        if (!ps) {
          const projTable = supabaseAdmin.from('projects');
          if (typeof projTable?.select === 'function') {
            let pQ: any = projTable
              .select('id, settings')
              .eq('tenant_id', tenantId)
              .eq('id', it.project_id);
            if (typeof pQ?.is === 'function') pQ = pQ.is('deleted_at', null);
            const { data: pData } = (await pQ?.maybeSingle?.()) || {};
            ps = pData?.settings || {};
            delProjSettingsCache.set(it.project_id, ps!);
          }
        }
        if (ps && isItemImmutableDueToCompletedSprint(it as any, ps)) {
          return {
            success: false,
            deleted_count: 0,
            deleted_ids: [],
            error: `Item "${it.title || it.id}" was completed in closed sprint "${it.metadata?.sprint}" and is immutable.`,
            status: 403,
          };
        }
      }
    }
  }

  const now = new Date().toISOString();
  let query: any = supabaseAdmin
    .from('work_items')
    .update({
      deleted_at: now,
      updated_at: now,
    })
    .in('id', payload.ids)
    .eq('tenant_id', tenantId);

  if (typeof query.is === 'function') {
    query = query.is('deleted_at', null);
  }

  const { data: deleted, error } = await query.select('id, project_id, deleted_at');
  if (error) {
    return {
      success: false,
      deleted_count: 0,
      deleted_ids: [],
      error: error.message,
      status: 500,
    };
  }

  const deletedRows = (deleted || []) as Array<{ id: string; project_id: string; deleted_at: string }>;
  if (deletedRows.length > 0) {
    recordBulkAuditLogs(
      deletedRows.map((d) => ({
        tenant_id: tenantId,
        project_id: d.project_id,
        item_id: d.id,
        action: 'delete' as const,
        changed_fields: { deleted_at: { before: null, after: d.deleted_at } },
      }))
    ).catch(() => {});

    // Non-blocking efficiency cache invalidation for soft-deleted items
    const delMap = new Map(deletedCandidates.map((it: any) => [it.id, it]));
    const delDates = new Set<string>();
    const delAuditItems: Array<{ itemId: string; settings?: ProjectSettings }> = [];
    for (const row of deletedRows) {
      const prior = delMap.get(row.id);
      const ps = prior?.project_id ? delProjSettingsCache.get(prior.project_id) : undefined;
      if (
        shouldInvalidateEfficiencyCache({
          priorItem: prior,
          nextItem: { ...(prior || {}), deleted_at: row.deleted_at },
          priorSettings: ps,
          nextSettings: ps,
          isDelete: true,
        })
      ) {
        for (const d of collectAffectedEfficiencyDates({ priorItem: prior, nextItem: row })) {
          delDates.add(d);
        }
        if (row.id && needsAuditCompletionDateLookup(prior, null)) {
          delAuditItems.push({ itemId: row.id, settings: ps });
        }
      }
    }
    if (delDates.size > 0 || delAuditItems.length > 0) {
      scheduleEfficiencyCacheInvalidation({
        supabaseClient: supabaseAdmin,
        tenantId,
        dates: Array.from(delDates),
        auditLookupItems: delAuditItems,
      });
    }
  }

  const deletedIds = deletedRows.map((d) => d.id);
  return {
    success: true,
    deleted_count: deletedIds.length,
    deleted_ids: deletedIds,
  };
}
