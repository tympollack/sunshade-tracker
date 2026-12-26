'use server';

import { createServerClient } from '@/lib/supabase-server';
import { supabaseAdmin } from '@/lib/db';
import { getTenantEfficiencyMetrics } from '@/lib/services/valueLedgerServer';
import type { EfficiencyMetricsPayload } from '@/lib/services/valueLedgerService';
import { isItemImmutableDueToCompletedSprint } from '@/lib/sprint-utils';
import {
  evaluateArtifactRequirementOnCompletion,
  evaluateReassignmentGuards,
  resolveGuardOverrideParams,
  validateProtectedPolicyMetadataEdits,
  type MutationWarning,
} from '@/lib/service-refusal';
import {
  executeNonBlockingCompletionSideEffects,
  hasVerifiedDbArtifactProvenance,
} from '@/lib/service-refusal-server';

/**
 * Server action to fetch efficiency and value realization metrics for a tenant workspace.
 * Validates the caller's session and verifies authorized workspace membership.
 */
export async function getTenantEfficiencyMetricsAction(
  tenantSlug: string
): Promise<{ success: boolean; data?: EfficiencyMetricsPayload; error?: string }> {
  try {
    if (!tenantSlug || typeof tenantSlug !== 'string') {
      return { success: false, error: 'Tenant slug is required' };
    }

    // 1. Authenticate caller session
    const supabase = await createServerClient();
    const {
      data: { user },
      error: userErr,
    } = await supabase.auth.getUser();

    if (userErr || !user) {
      return { success: false, error: 'Unauthorized: Valid user session required' };
    }

    // 2. Validate membership in target tenant
    const service = supabaseAdmin;
    const { data: membership } = await service
      .from('tenant_members')
      .select('role, tenants!inner(id, slug, deleted_at)')
      .eq('user_id', user.id)
      .eq('tenants.slug', tenantSlug)
      .is('tenants.deleted_at', null)
      .maybeSingle();

    if (!membership) {
      // Fallback: check direct ownership
      const { data: owned } = await service
        .from('tenants')
        .select('id')
        .eq('owner_id', user.id)
        .eq('slug', tenantSlug)
        .is('deleted_at', null)
        .maybeSingle();

      if (!owned) {
        return {
          success: false,
          error: `Forbidden: You do not have access to workspace "${tenantSlug}".`,
        };
      }
    }

    // 3. Authorized — fetch metrics
    const data = await getTenantEfficiencyMetrics(tenantSlug);
    return { success: true, data };
  } catch (err: any) {
    return {
      success: false,
      error: err.message || 'Failed to fetch efficiency metrics',
    };
  }
}

/**
 * Server action to reassign a work item and all its recursive descendants to a new project.
 */
export async function reassignWorkItemProject(
  itemId: string,
  newProjectId: string,
  tenantSlug?: string,
  overrides?: {
    status?: string;
    item_type?: string;
    metadata?: Record<string, any>;
    assignee?: string | null;
    override_guard?: boolean;
    override_capacity?: boolean;
  }
): Promise<{
  success: boolean;
  updatedCount?: number;
  error?: string;
  code?: string;
  status?: number;
  overridable?: boolean;
  details?: Record<string, unknown>;
  violations?: string[];
  warnings?: MutationWarning[];
}> {
  try {
    if (!itemId || !newProjectId) {
      return { success: false, error: 'Item ID and new project ID are required' };
    }

    // 1. Authenticate caller session
    const supabase = await createServerClient();
    const {
      data: { user },
      error: userErr,
    } = await supabase.auth.getUser();

    if (userErr || !user) {
      return { success: false, error: 'Unauthorized: Valid user session required' };
    }

    const service = supabaseAdmin;

    // 2. Fetch the target item
    const { data: targetItem, error: itemErr } = await service
      .from('work_items')
      .select('*')
      .eq('id', itemId)
      .single();

    if (itemErr || !targetItem || targetItem.deleted_at) {
      return { success: false, error: 'Work item not found' };
    }

    const tenantId = targetItem.tenant_id;

    // 3. Validate user access to tenant
    const { data: membership } = await service
      .from('tenant_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('tenant_id', tenantId)
      .maybeSingle();

    let isCallerAdmin = false;

    if (!membership) {
      const { data: owned } = await service
        .from('tenants')
        .select('id')
        .eq('owner_id', user.id)
        .eq('id', tenantId)
        .is('deleted_at', null)
        .maybeSingle();

      if (!owned) {
        return { success: false, error: 'Forbidden: Access to workspace denied' };
      }
      isCallerAdmin = true;
    } else if (membership.role === 'viewer') {
      const { data: owned } = await service
        .from('tenants')
        .select('id')
        .eq('owner_id', user.id)
        .eq('id', tenantId)
        .is('deleted_at', null)
        .maybeSingle();

      if (!owned) {
        return {
          success: false,
          error: 'Forbidden: Workspace viewers have read-only access and cannot move items',
        };
      }
      isCallerAdmin = true;
    } else {
      isCallerAdmin = membership.role === 'owner' || membership.role === 'admin';
    }

    const userName =
      user.user_metadata?.full_name ??
      user.user_metadata?.name ??
      (user.email ? user.email.split('@')[0] : 'User');

    if (isItemImmutableDueToCompletedSprint(targetItem)) {
      return {
        success: false,
        status: 403,
        code: 'SPRINT_LOCKED',
        overridable: false,
        error: `Item "${targetItem.title || targetItem.id}" was completed in a closed sprint and is immutable.`,
      };
    }

    const overrideRes = resolveGuardOverrideParams(overrides || null);
    if (!overrideRes.valid) {
      return {
        success: false,
        status: 400,
        code: 'INVALID_OVERRIDE_FLAG',
        overridable: false,
        error: overrideRes.validationError || 'Invalid override flag',
      };
    }
    if (overrideRes.requestedOverride && !isCallerAdmin) {
      return {
        success: false,
        status: 403,
        code: 'FORBIDDEN_OVERRIDE',
        overridable: false,
        error: 'Forbidden: Only workspace admins and owners can override guards',
      };
    }
    const isGuardOverridden = isCallerAdmin && overrideRes.requestedOverride;
    const overriddenGuards: Array<{ code: string; reason: string; details?: Record<string, unknown> }> = [];

    if (overrides?.metadata !== undefined) {
      if (typeof overrides.metadata !== 'object' || overrides.metadata === null || Array.isArray(overrides.metadata)) {
        return { success: false, status: 400, error: '"metadata" must be an object' };
      }
      const policyRefusal = validateProtectedPolicyMetadataEdits({
        existingMetadata: targetItem.metadata,
        incomingMetadata: overrides.metadata,
        fullReplacement: false,
        isCallerAdmin,
      });
      if (policyRefusal) {
        return {
          success: false,
          status: policyRefusal.status,
          code: policyRefusal.payload.code,
          overridable: policyRefusal.payload.overridable,
          details: policyRefusal.payload.details,
          error: policyRefusal.payload.error,
        };
      }
    }

    if (overrides?.assignee !== undefined && overrides.assignee !== targetItem.assignee) {
      const reassignmentRefusal = evaluateReassignmentGuards(targetItem, overrides.assignee, {
        actorId: user.id,
        actorName: userName,
      });
      if (reassignmentRefusal) {
        if (isGuardOverridden && reassignmentRefusal.payload.overridable) {
          overriddenGuards.push({
            code: reassignmentRefusal.payload.code,
            reason: reassignmentRefusal.payload.error,
            details: reassignmentRefusal.payload.details,
          });
        } else {
          return {
            success: false,
            status: reassignmentRefusal.status,
            code: reassignmentRefusal.payload.code,
            overridable: reassignmentRefusal.payload.overridable,
            details: reassignmentRefusal.payload.details,
            error: reassignmentRefusal.payload.error,
          };
        }
      }
    }

    // 4. Verify destination project exists in tenant (and capture source project settings if moving)
    let sourceProjectSettings: Record<string, any> | null = null;
    if (targetItem.project_id && targetItem.project_id !== newProjectId) {
      try {
        const sourceProjQuery: any = service
          .from('projects')
          .select('id, settings')
          .eq('tenant_id', tenantId)
          .eq('id', targetItem.project_id);
        const sourceRes =
          typeof sourceProjQuery?.maybeSingle === 'function'
            ? await sourceProjQuery.maybeSingle()
            : typeof sourceProjQuery?.single === 'function'
            ? await sourceProjQuery.single()
            : null;
        if (sourceRes?.data?.id === targetItem.project_id) {
          sourceProjectSettings = sourceRes.data.settings || null;
        }
      } catch {
        // Non-fatal fallback in minimal mocks
      }
    }

    const { data: destProject, error: projErr } = await service
      .from('projects')
      .select('id, slug, name, settings')
      .eq('tenant_id', tenantId)
      .eq('id', newProjectId)
      .single();

    if (projErr || !destProject) {
      return { success: false, error: 'Destination project not found in this workspace' };
    }

    // Validate target item type and status against destination project schema (accounting for overrides)
    const effectiveType = overrides?.item_type || targetItem.item_type;
    const effectiveStatus = overrides?.status || targetItem.status;

    if (destProject.settings?.hierarchy?.length) {
      const allowedTypes = destProject.settings.hierarchy.map((h: any) => h.type);
      if (!allowedTypes.includes(effectiveType)) {
        return {
          success: false,
          error: `Item type '${effectiveType}' is not supported in destination project '${destProject.name}'. Allowed types: [${allowedTypes.join(', ')}]`,
        };
      }
    }

    if (destProject.settings?.statuses?.length) {
      const allowedStatuses = destProject.settings.statuses.map((s: any) => s.id);
      if (!allowedStatuses.includes(effectiveStatus)) {
        return {
          success: false,
          error: `Status '${effectiveStatus}' is not supported in destination project '${destProject.name}'. Allowed statuses: [${allowedStatuses.join(', ')}]`,
        };
      }
    }

    if (overrides?.status && overrides.status !== targetItem.status) {
      const { evaluateTransitionGuardsWithPrerequisites } = await import('@/lib/automation/crossProjectGuard');
      const candidateItem = {
        ...targetItem,
        status: overrides.status,
        item_type: overrides.item_type || targetItem.item_type,
        ...(overrides.assignee !== undefined ? { assignee: overrides.assignee } : {}),
        metadata: {
          ...(targetItem.metadata || {}),
          ...(overrides.metadata || {}),
        },
      };
      const guardRes = await evaluateTransitionGuardsWithPrerequisites({
        tenantId: targetItem.tenant_id,
        item: candidateItem,
        newStatus: overrides.status,
        projectSettings: destProject.settings,
      });
      if (!guardRes.allowed) {
        if (isGuardOverridden) {
          overriddenGuards.push({
            code: 'GUARD_REJECTED',
            reason: guardRes.violations.join('; ') || 'Transition guard rejected status change',
            details: { target_status: overrides.status, violations: guardRes.violations },
          });
        } else {
          return {
            success: false,
            status: 422,
            code: 'GUARD_REJECTED',
            overridable: true,
            details: { target_status: overrides.status, violations: guardRes.violations },
            error: guardRes.violations.join('; '),
            violations: guardRes.violations,
          };
        }
      }

      let artifactRefusal = evaluateArtifactRequirementOnCompletion(
        targetItem,
        candidateItem,
        overrides.status,
        destProject.settings
      );
      if (artifactRefusal) {
        const hasDbProvenance = await hasVerifiedDbArtifactProvenance(service, tenantId, itemId);
        if (hasDbProvenance) {
          artifactRefusal = evaluateArtifactRequirementOnCompletion(
            targetItem,
            candidateItem,
            overrides.status,
            destProject.settings,
            { hasVerifiedDbProvenance: true }
          );
        }
      }
      if (artifactRefusal) {
        if (isGuardOverridden && artifactRefusal.payload.overridable) {
          overriddenGuards.push({
            code: artifactRefusal.payload.code,
            reason: artifactRefusal.payload.error,
            details: artifactRefusal.payload.details,
          });
        } else {
          return {
            success: false,
            status: artifactRefusal.status,
            code: artifactRefusal.payload.code,
            overridable: artifactRefusal.payload.overridable,
            details: artifactRefusal.payload.details,
            error: artifactRefusal.payload.error,
          };
        }
      }
    }

    // 5. Recursively find all descendant item IDs
    const { data: tenantItems } = await service
      .from('work_items')
      .select('id, parent_id, project_id, external_ref_id')
      .eq('tenant_id', tenantId);

    const { getDescendantIds } = await import('@/lib/tree');
    const descendantIds = getDescendantIds(tenantItems || [], itemId);
    const allAffectedIds = [itemId, ...descendantIds];
    const sourceProjectById = new Map<string, string | null>();
    for (const row of tenantItems || []) {
      if (row?.id) {
        sourceProjectById.set(row.id, row.project_id ?? null);
      }
    }
    if (!sourceProjectById.has(itemId) && targetItem.project_id) {
      sourceProjectById.set(itemId, targetItem.project_id);
    }

    // Preflight descendant external_ref_id collisions in destination project before any DB write
    if (descendantIds.length > 0 && newProjectId !== targetItem.project_id) {
      const descendantIdSet = new Set(descendantIds);
      const descendantRefs = Array.from(
        new Set(
          (tenantItems || [])
            .filter(
              (it: any) =>
                descendantIdSet.has(it.id) &&
                typeof it.external_ref_id === 'string' &&
                it.external_ref_id.trim() !== ''
            )
            .map((it: any) => it.external_ref_id.trim())
        )
      );
      if (descendantRefs.length > 0) {
        try {
          let conflictQuery: any = service
            .from('work_items')
            .select('id, external_ref_id')
            .eq('tenant_id', tenantId)
            .eq('project_id', newProjectId);
          if (typeof conflictQuery?.in === 'function') {
            conflictQuery = conflictQuery.in('external_ref_id', descendantRefs);
            if (typeof conflictQuery?.is === 'function') {
              conflictQuery = conflictQuery.is('deleted_at', null);
            }
            const { data: conflicts } = await conflictQuery;
            const collision = (conflicts || []).find(
              (c: any) => c?.id && c.id !== itemId && !descendantIdSet.has(c.id)
            );
            if (collision) {
              return {
                success: false,
                status: 409,
                error: `Child item external_ref_id '${collision.external_ref_id}' already exists in destination project '${destProject.name}'.`,
              };
            }
          }
        } catch {
          // Best-effort preflight in minimal mocks
        }
      }
    }

    // 6. Check if target item's existing parent belongs to a different project than newProjectId
    let shouldDisconnectParent = false;
    const oldParentId = targetItem.parent_id;
    if (oldParentId) {
      const { data: parentItem } = await service
        .from('work_items')
        .select('id, project_id')
        .eq('id', oldParentId)
        .eq('tenant_id', tenantId)
        .maybeSingle();

      if (!parentItem || parentItem.project_id !== newProjectId) {
        shouldDisconnectParent = true;
      }
    }

    const nowIso = new Date().toISOString();
    const targetUpdateFields: Record<string, any> = {
      project_id: newProjectId,
      updated_at: nowIso,
    };
    if (overrides?.status) {
      targetUpdateFields.status = overrides.status;
    }
    if (overrides?.item_type) {
      targetUpdateFields.item_type = overrides.item_type;
    }
    if (overrides?.assignee !== undefined) {
      targetUpdateFields.assignee = overrides.assignee;
    }
    if (overrides?.metadata) {
      targetUpdateFields.metadata = {
        ...(targetItem.metadata || {}),
        ...overrides.metadata,
      };
    }
    if (isGuardOverridden && overriddenGuards.length > 0) {
      const guardOverrideAudit = {
        overridden_by: userName,
        overridden_at: nowIso,
        override_parameter: overrideRes.overrideParamUsed || 'override_guard',
        overridden_guards: overriddenGuards,
      };
      const baseMeta =
        targetUpdateFields.metadata !== undefined
          ? targetUpdateFields.metadata
          : (targetItem.metadata || {});
      const prevOverrides = Array.isArray(baseMeta.guard_overrides) ? baseMeta.guard_overrides : [];
      targetUpdateFields.metadata = {
        ...baseMeta,
        last_guard_override: {
          overridden_by: guardOverrideAudit.overridden_by,
          overridden_at: guardOverrideAudit.overridden_at,
          override_parameter: guardOverrideAudit.override_parameter,
          overridden_guards: overriddenGuards.map((g) => g.code),
        },
        guard_overrides: [...prevOverrides, guardOverrideAudit],
      };
    }
    if (shouldDisconnectParent) {
      targetUpdateFields.parent_id = null;
    }

    const { error: updateTargetErr } = await service
      .from('work_items')
      .update(targetUpdateFields)
      .eq('id', itemId);

    if (updateTargetErr) {
      return { success: false, error: updateTargetErr.message };
    }

    // Update descendants to new project_id
    if (descendantIds.length > 0) {
      const { error: updateDescErr } = await service
        .from('work_items')
        .update({
          project_id: newProjectId,
          updated_at: nowIso,
        })
        .in('id', descendantIds);

      if (updateDescErr) {
        // Roll back the target item reassignment to prevent partial migrations
        const { error: rollbackErr } = await service
          .from('work_items')
          .update({
            project_id: targetItem.project_id,
            parent_id: targetItem.parent_id,
            status: targetItem.status,
            item_type: targetItem.item_type,
            assignee: targetItem.assignee,
            metadata: targetItem.metadata,
            updated_at: targetItem.updated_at || new Date().toISOString(),
          })
          .eq('id', itemId);

        if (rollbackErr) {
          return {
            success: false,
            error: `Failed to update descendant items: ${updateDescErr.message}. Rollback of root item also failed: ${rollbackErr.message}`,
          };
        }

        return {
          success: false,
          error: `Failed to update descendant items: ${updateDescErr.message}. Reassignment was rolled back.`,
        };
      }
    }

    const updatedItemSnapshot = {
      ...targetItem,
      ...targetUpdateFields,
    };
    const completionSideEffects = await executeNonBlockingCompletionSideEffects({
      supabaseClient: service,
      tenantId,
      priorItem: targetItem,
      updatedItem: updatedItemSnapshot,
      projectSettings: destProject.settings,
      priorProjectSettings: sourceProjectSettings ?? destProject.settings,
    });

    // Synchronize audit logs project_id to match destination project
    const auditTable = service.from('audit_logs') as any;
    if (typeof auditTable?.update === 'function') {
      await auditTable
        .update({ project_id: newProjectId })
        .in('item_id', allAffectedIds)
        .eq('tenant_id', tenantId);
    }

    // Bump updated_at on both source project and destination project so HTTP 304 freshness cache
    // properly invalidates on subsequent client requests
    if (targetItem.project_id && targetItem.project_id !== newProjectId) {
      const projTable = service.from('projects') as any;
      if (typeof projTable?.update === 'function') {
        await projTable
          .update({ updated_at: nowIso })
          .in('id', [targetItem.project_id, newProjectId])
          .eq('tenant_id', tenantId);
      }
    }

    // 7. Audit log for migration
    const changedFields: Record<string, any> = {
      project_id: { before: targetItem.project_id, after: newProjectId },
    };
    if (overrides?.status && overrides.status !== targetItem.status) {
      changedFields.status = { before: targetItem.status, after: overrides.status };
    }
    if (overrides?.item_type && overrides.item_type !== targetItem.item_type) {
      changedFields.item_type = { before: targetItem.item_type, after: overrides.item_type };
    }
    if (overrides?.assignee !== undefined && overrides.assignee !== targetItem.assignee) {
      changedFields.assignee = { before: targetItem.assignee, after: overrides.assignee };
    }
    if (shouldDisconnectParent) {
      changedFields.parent_id = {
        before: oldParentId,
        after: null,
        note: 'Parent detached due to project migration',
      };
    }

    const { recordAuditLog, recordBulkAuditLogs } = await import('@/lib/audit-log');
    await recordAuditLog({
      tenant_id: tenantId,
      project_id: newProjectId,
      item_id: itemId,
      actor_id: user.id,
      actor_name: userName,
      action: 'update',
      changed_fields: changedFields,
    }).catch(() => {});

    if (descendantIds.length > 0) {
      const descEntries = descendantIds.map((descId) => ({
        tenant_id: tenantId,
        project_id: newProjectId,
        item_id: descId,
        actor_id: user.id,
        actor_name: userName,
        action: 'update' as const,
        changed_fields: {
          project_id: {
            before: sourceProjectById.get(descId) ?? targetItem.project_id ?? null,
            after: newProjectId,
          },
        },
      }));
      await recordBulkAuditLogs(descEntries).catch(() => {});
    }

    return {
      success: true,
      updatedCount: allAffectedIds.length,
      ...(completionSideEffects.warnings.length > 0
        ? { warnings: completionSideEffects.warnings }
        : {}),
    };
  } catch (err: any) {
    return {
      success: false,
      error: err.message || 'Failed to reassign work item project',
    };
  }
}

/**
 * Server action to reassign a batch of work items and all their recursive descendants to a new project.
 */
export async function bulkReassignProjects(
  itemIds: string[],
  newProjectId: string,
  tenantSlug?: string
): Promise<{ success: boolean; updatedCount?: number; error?: string; violations?: string[] }> {
  try {
    if (!itemIds || itemIds.length === 0 || !newProjectId) {
      return { success: false, error: 'Item IDs and new project ID are required' };
    }

    // 1. Authenticate caller session
    const supabase = await createServerClient();
    const {
      data: { user },
      error: userErr,
    } = await supabase.auth.getUser();

    if (userErr || !user) {
      return { success: false, error: 'Unauthorized: Valid user session required' };
    }

    const service = supabaseAdmin;

    // 2. Fetch the target items to identify tenant
    const { data: targetItems, error: itemsErr } = await service
      .from('work_items')
      .select('id, tenant_id, project_id, parent_id, item_type, status')
      .in('id', itemIds);

    if (itemsErr || !targetItems || targetItems.length === 0) {
      return { success: false, error: 'No valid work items found' };
    }

    const tenantId = targetItems[0].tenant_id;
    const hasMixedTenants = targetItems.some((it) => it.tenant_id !== tenantId);
    if (hasMixedTenants || targetItems.length !== itemIds.length) {
      return { success: false, error: 'All items must belong to the same authorized workspace' };
    }

    // 3. Validate user access to tenant
    const { data: membership } = await service
      .from('tenant_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('tenant_id', tenantId)
      .maybeSingle();

    if (!membership) {
      const { data: owned } = await service
        .from('tenants')
        .select('id')
        .eq('owner_id', user.id)
        .eq('id', tenantId)
        .is('deleted_at', null)
        .maybeSingle();

      if (!owned) {
        return { success: false, error: 'Forbidden: Access to workspace denied' };
      }
    } else if (membership.role === 'viewer') {
      const { data: owned } = await service
        .from('tenants')
        .select('id')
        .eq('owner_id', user.id)
        .eq('id', tenantId)
        .is('deleted_at', null)
        .maybeSingle();

      if (!owned) {
        return {
          success: false,
          error: 'Forbidden: Workspace viewers have read-only access and cannot move items',
        };
      }
    }

    // 4. Verify destination project exists in tenant
    const { data: destProject, error: projErr } = await service
      .from('projects')
      .select('id, slug, name, settings')
      .eq('tenant_id', tenantId)
      .eq('id', newProjectId)
      .single();

    if (projErr || !destProject) {
      return { success: false, error: 'Destination project not found in this workspace' };
    }

    // 5. Recursively find all descendant item IDs across all selected items
    const { data: tenantItems } = await service
      .from('work_items')
      .select('id, parent_id, project_id')
      .eq('tenant_id', tenantId);

    const { getDescendantIds } = await import('@/lib/tree');
    const allDescendantIds = new Set<string>();
    for (const id of itemIds) {
      const descendants = getDescendantIds(tenantItems || [], id);
      descendants.forEach((d) => allDescendantIds.add(d));
    }

    const allAffectedIds = Array.from(new Set([...itemIds, ...allDescendantIds]));
    const affectedIdSet = new Set(allAffectedIds);
    const bulkSourceProjectById = new Map<string, string | null>();
    for (const row of tenantItems || []) {
      if (row?.id) {
        bulkSourceProjectById.set(row.id, (row as any).project_id ?? null);
      }
    }
    for (const row of targetItems || []) {
      if (row?.id && row.project_id && !bulkSourceProjectById.get(row.id)) {
        bulkSourceProjectById.set(row.id, row.project_id);
      }
    }

    // Validate destination project schema compatibility (DEVIN-REVIEW)
    const destSettings = destProject.settings as any;
    if (destSettings?.hierarchy?.length || destSettings?.statuses?.length) {
      const { data: affectedDetails } = await service
        .from('work_items')
        .select('id, title, item_type, status')
        .in('id', allAffectedIds);

      const validTypes = destSettings?.hierarchy?.length
        ? new Set(destSettings.hierarchy.map((h: any) => String(h.type).toLowerCase()))
        : null;
      const validStatuses = destSettings?.statuses?.length
        ? new Set(destSettings.statuses.map((s: any) => String(s.id).toLowerCase()))
        : null;

      for (const it of affectedDetails || []) {
        if (validTypes && it.item_type && !validTypes.has(String(it.item_type).toLowerCase())) {
          return {
            success: false,
            error: `Cannot move items: item "${it.title || it.id}" has type "${it.item_type}" which is not supported in destination project.`,
          };
        }
        if (validStatuses && it.status && !validStatuses.has(String(it.status).toLowerCase())) {
          return {
            success: false,
            error: `Cannot move items: item "${it.title || it.id}" has status "${it.status}" which is not supported in destination project.`,
          };
        }
      }
    }

    // 6. Disconnect parent_id for any migrated item whose parent is NOT in allAffectedIds
    // and whose parent belongs to a different project
    const itemsWithParents = targetItems.filter((it) => it.parent_id && !affectedIdSet.has(it.parent_id));
    const parentIdsToDetach: string[] = [];
    if (itemsWithParents.length > 0) {
      const parentIdsToCheck = Array.from(new Set(itemsWithParents.map((it) => it.parent_id!)));
      const { data: parents } = await service
        .from('work_items')
        .select('id, project_id')
        .in('id', parentIdsToCheck);

      const parentProjectMap = new Map((parents || []).map((p) => [p.id, p.project_id]));
      for (const it of itemsWithParents) {
        if (it.parent_id && parentProjectMap.get(it.parent_id) !== newProjectId) {
          parentIdsToDetach.push(it.id);
        }
      }
    }

    const nowIso = new Date().toISOString();

    if (parentIdsToDetach.length > 0) {
      let detachQuery: any = service
        .from('work_items')
        .update({ parent_id: null, updated_at: nowIso })
        .in('id', parentIdsToDetach);

      if (typeof detachQuery?.eq === 'function') {
        detachQuery = detachQuery.eq('tenant_id', tenantId);
      }
      const { error: detachErr } = await detachQuery;

      if (detachErr) {
        return {
          success: false,
          error: `Failed to disconnect cross-project parents: ${detachErr.message}`,
        };
      }
    }

    // Update all affected items to new project_id
    let updateQuery: any = service
      .from('work_items')
      .update({
        project_id: newProjectId,
        updated_at: nowIso,
      })
      .in('id', allAffectedIds);

    if (typeof updateQuery?.eq === 'function') {
      updateQuery = updateQuery.eq('tenant_id', tenantId);
    }
    const { error: updateErr } = await updateQuery;

    if (updateErr) {
      return { success: false, error: updateErr.message };
    }

    // Synchronize audit logs project_id to match destination project so fk constraint is satisfied and audit history moves with item
    const auditTable = service.from('audit_logs') as any;
    if (typeof auditTable?.update === 'function') {
      await auditTable
        .update({ project_id: newProjectId })
        .in('item_id', allAffectedIds)
        .eq('tenant_id', tenantId);
    }

    // Bump updated_at on all source projects and destination project so HTTP 304 freshness cache
    // properly invalidates on subsequent client requests
    const sourceProjectIds = Array.from(
      new Set(targetItems.map((it) => it.project_id).filter((pid) => pid && pid !== newProjectId))
    );
    const affectedProjectIds = Array.from(new Set([...sourceProjectIds, newProjectId]));
    const projTable = service.from('projects') as any;
    if (typeof projTable?.update === 'function' && affectedProjectIds.length > 0) {
      await projTable
        .update({ updated_at: nowIso })
        .in('id', affectedProjectIds)
        .eq('tenant_id', tenantId);
    }

    // 7. Record bulk audit log
    const userName =
      user.user_metadata?.full_name ??
      user.user_metadata?.name ??
      (user.email ? user.email.split('@')[0] : 'User');

    const { recordBulkAuditLogs } = await import('@/lib/audit-log');
    const auditEntries = allAffectedIds.map((itemId) => ({
      tenant_id: tenantId,
      project_id: newProjectId,
      item_id: itemId,
      actor_id: user.id,
      actor_name: userName,
      action: 'update' as const,
      changed_fields: {
        project_id: {
          before: bulkSourceProjectById.get(itemId) ?? null,
          after: newProjectId,
        },
      },
    }));
    await recordBulkAuditLogs(auditEntries).catch(() => {});

    return { success: true, updatedCount: allAffectedIds.length };
  } catch (err: any) {
    return {
      success: false,
      error: err.message || 'Failed to reassign work items to new project',
    };
  }
}

/**
 * Server action to validate incoming work item against active sprint scope guardrails.
 */
export async function validateSprintIntakeAction(
  tenantSlug: string,
  sprintId: string,
  incomingItem: any,
  options?: import('@/lib/services/sprintGuardrailService').IntakeValidationOptions
): Promise<{
  success: boolean;
  result?: import('@/lib/services/sprintGuardrailService').IntakeValidationResult;
  error?: string;
  code?: string;
  required_ejection_points?: number;
}> {
  try {
    if (!tenantSlug || !sprintId || !incomingItem) {
      return { success: false, error: 'tenantSlug, sprintId, and incomingItem are required' };
    }

    // Authenticate session
    const supabase = await createServerClient();
    const {
      data: { user },
      error: userErr,
    } = await supabase.auth.getUser();

    if (userErr || !user) {
      return { success: false, error: 'Unauthorized: Valid user session required' };
    }

    const service = supabaseAdmin;

    // Verify workspace access
    const { data: tenant } = await service
      .from('tenants')
      .select('id')
      .eq('slug', tenantSlug)
      .is('deleted_at', null)
      .maybeSingle();

    if (!tenant) {
      return { success: false, error: `Workspace @${tenantSlug} not found` };
    }

    const { data: member } = await service
      .from('tenant_members')
      .select('role')
      .eq('tenant_id', tenant.id)
      .eq('user_id', user.id)
      .maybeSingle();

    if (!member) {
      const { data: owned } = await service
        .from('tenants')
        .select('id')
        .eq('id', tenant.id)
        .eq('owner_id', user.id)
        .maybeSingle();

      if (!owned) {
        return { success: false, error: 'Forbidden: Access to workspace denied' };
      }
    }

    // Strip any client-supplied rules to enforce server-side project governance
    const safeOptions = options ? { ...options } : undefined;
    if (safeOptions) {
      delete safeOptions.rules;
    }

    // Verify incoming work item against database to prevent forged priorities or zero-estimate bypasses
    let verifiedIncomingItem = incomingItem;
    if (incomingItem?.id) {
      const { data: dbItem } = await service
        .from('work_items')
        .select('*')
        .eq('id', incomingItem.id)
        .eq('tenant_id', tenant.id)
        .maybeSingle();

      if (dbItem) {
        verifiedIncomingItem = {
          ...dbItem,
          ...incomingItem,
          item_type: dbItem.item_type,
          priority: dbItem.metadata?.priority || dbItem.priority || incomingItem.priority,
          metadata: {
            ...(dbItem.metadata || {}),
            ...(incomingItem.metadata || {}),
          },
        };
      }
    }

    const { validateSprintIntake, SprintGuardrailError } = await import(
      '@/lib/services/sprintGuardrailServer'
    );

    try {
      const result = await validateSprintIntake(tenantSlug, sprintId, verifiedIncomingItem, safeOptions);
      return { success: true, result };
    } catch (err: any) {
      if (err instanceof SprintGuardrailError) {
        return {
          success: false,
          error: err.message,
          code: err.code,
          required_ejection_points: err.required_ejection_points,
        };
      }
      return { success: false, error: err.message || 'Intake validation failed' };
    }
  } catch (err: any) {
    return { success: false, error: err.message || 'Server action failed' };
  }
}

/**
 * Server action to execute an atomic sprint swap:
 * Assigns incomingItem (and any descendants) to sprint while ejecting specified unstarted items back to backlog.
 */
export async function atomicSprintSwapAction(params: {
  tenantSlug: string;
  sprintName: string;
  incomingItemId: string;
  ejectedItemIds: string[];
  options?: import('@/lib/services/sprintGuardrailService').IntakeValidationOptions;
}): Promise<{ success: boolean; error?: string; code?: string; required_ejection_points?: number }> {
  try {
    const { tenantSlug, sprintName, incomingItemId, ejectedItemIds, options } = params;

    if (!tenantSlug || !sprintName || !incomingItemId) {
      return { success: false, error: 'tenantSlug, sprintName, and incomingItemId are required' };
    }

    // 1. Authenticate caller
    const supabase = await createServerClient();
    const {
      data: { user },
      error: userErr,
    } = await supabase.auth.getUser();

    if (userErr || !user) {
      return { success: false, error: 'Unauthorized: Valid user session required' };
    }

    const service = supabaseAdmin;

    // Verify workspace membership and mutation permissions
    const { data: tenant } = await service
      .from('tenants')
      .select('id')
      .eq('slug', tenantSlug)
      .is('deleted_at', null)
      .maybeSingle();

    if (!tenant) {
      return { success: false, error: `Workspace @${tenantSlug} not found` };
    }

    const { data: member } = await service
      .from('tenant_members')
      .select('role')
      .eq('tenant_id', tenant.id)
      .eq('user_id', user.id)
      .maybeSingle();

    if (!member) {
      const { data: owned } = await service
        .from('tenants')
        .select('id')
        .eq('id', tenant.id)
        .eq('owner_id', user.id)
        .maybeSingle();

      if (!owned) {
        return { success: false, error: 'Forbidden: Access to workspace denied' };
      }
    } else if (member.role === 'viewer') {
      return { success: false, error: 'Forbidden: Read-only viewers cannot modify sprint assignments' };
    }

    // 2. Fetch incoming item scoped to tenant
    const { data: incomingItem, error: incErr } = await service
      .from('work_items')
      .select('*')
      .eq('id', incomingItemId)
      .eq('tenant_id', tenant.id)
      .single();

    if (incErr || !incomingItem) {
      return { success: false, error: 'Incoming work item not found in this workspace' };
    }

    // 3. Fetch ejected items scoped to tenant
    let ejectedItems: any[] = [];
    if (ejectedItemIds && ejectedItemIds.length > 0) {
      const { data: ejects, error: ejectErr } = await service
        .from('work_items')
        .select('*')
        .in('id', ejectedItemIds)
        .eq('tenant_id', tenant.id);

      if (ejectErr || !ejects || ejects.length !== ejectedItemIds.length) {
        return { success: false, error: 'One or more items specified for ejection were not found in this workspace' };
      }
      ejectedItems = ejects;
    }

    // 4. Gather project items, settings, and relational sprints for hierarchical descendant & lock resolution
    let projectItemsRes: { data: any[] | null; error: any } = await service
      .from('work_items')
      .select('id, parent_id, status, project_id, sprint_id, metadata, external_ref_id')
      .eq('project_id', incomingItem.project_id)
      .eq('tenant_id', tenant.id);

    if (projectItemsRes.error) {
      projectItemsRes = await service
        .from('work_items')
        .select('id, parent_id, status, project_id, metadata, external_ref_id')
        .eq('project_id', incomingItem.project_id)
        .eq('tenant_id', tenant.id);
    }

    const allProjectItems = projectItemsRes.data || [];

    let swapProjectSettings: any = undefined;
    try {
      const { data: projRow } = await service
        .from('projects')
        .select('settings')
        .eq('id', incomingItem.project_id)
        .maybeSingle();
      swapProjectSettings = projRow?.settings;
    } catch {
      // Non-critical fallback
    }

    let swapSprintDefs: any[] | undefined;
    try {
      const { data: dbSprints } = await service
        .from('sprints')
        .select('*')
        .eq('tenant_id', tenant.id);
      if (Array.isArray(dbSprints) && dbSprints.length > 0) {
        swapSprintDefs = dbSprints;
      }
    } catch {
      // Non-critical fallback for legacy environments
    }

    const { isItemCompletedInSettings, isItemImmutableDueToCompletedSprint } = await import('@/lib/sprint-utils');

    const getDescendantIds = (root: any): string[] => {
      const rootId = typeof root === 'string' ? root : root?.id;
      const rootItem = typeof root === 'string' ? allProjectItems.find((it: any) => it.id === root) : root;
      const rootExt = rootItem?.external_ref_id;

      const visited = new Set<string>();
      const result: string[] = [];

      const collect = (currId?: string, currExt?: string) => {
        for (const it of allProjectItems) {
          if (!it.id || visited.has(it.id)) continue;
          if (it.id === rootId || (rootExt && it.external_ref_id === rootExt)) continue;

          const matches =
            (currId && it.parent_id === currId) ||
            Boolean(currExt && it.parent_id === currExt);

          if (matches) {
            visited.add(it.id);
            if (
              !isItemCompletedInSettings(it.status, swapProjectSettings) &&
              !isItemImmutableDueToCompletedSprint(it as any, swapProjectSettings, swapSprintDefs)
            ) {
              result.push(it.id);
            }
            collect(it.id, it.external_ref_id);
          }
        }
      };

      collect(rootId, rootExt);
      return result;
    };

    const incomingDescendantIds = getDescendantIds(incomingItem);

    // Reject ejections whose expanded descendant set contains active (non-unstarted, non-completed) work
    if (ejectedItems.length > 0) {
      const { isUnstartedStatus } = await import('@/lib/services/sprintGuardrailService');
      const { resolveMetricRules } = await import('@/lib/services/sprintAnalyticsService');
      const effectiveMetricRules = resolveMetricRules(swapProjectSettings);
      const targetSprintLower = sprintName.trim().toLowerCase();

      for (const ej of ejectedItems) {
        const descIds = getDescendantIds(ej);
        for (const descId of descIds) {
          const desc = allProjectItems.find((it: any) => it.id === descId);
          if (!desc) continue;
          const descSprintName = String(desc.metadata?.sprint || '').trim().toLowerCase();
          const inTargetSprint =
            !descSprintName ||
            descSprintName === targetSprintLower ||
            desc.sprint_id === ej.sprint_id;
          if (
            inTargetSprint &&
            !isItemCompletedInSettings(desc.status, swapProjectSettings) &&
            !isUnstartedStatus(desc.status, effectiveMetricRules.unstarted_statuses)
          ) {
            return {
              success: false,
              error: `Cannot eject ${ej.external_ref_id || ej.id}: child item ${desc.external_ref_id || desc.id} is already in progress (${desc.status}).`,
              code: 'INVALID_EJECTION',
            };
          }
        }
      }
    }

    // 5. Validate through sprintGuardrailService
    // Prevent callers from passing options.rules to bypass server governance
    const safeOptions = options ? { ...options } : undefined;
    if (safeOptions) {
      delete safeOptions.rules;
    }

    const { validateSprintIntake, SprintGuardrailError } = await import(
      '@/lib/services/sprintGuardrailServer'
    );

    try {
      await validateSprintIntake(tenantSlug, sprintName, incomingItem, {
        ...safeOptions,
        ejectedItems,
        ejectedItemIds,
      });
    } catch (err: any) {
      if (err instanceof SprintGuardrailError) {
        return {
          success: false,
          error: err.message,
          code: err.code,
          required_ejection_points: err.required_ejection_points,
        };
      }
      return { success: false, error: err.message || 'Sprint intake rejected' };
    }

    const nowIso = new Date().toISOString();

    // 6. Database updates: assign incoming item and descendants to sprint
    const incomingMeta = {
      ...(incomingItem.metadata || {}),
      sprint: sprintName,
      added_mid_sprint: true,
    };
    const { error: assignErr } = await service
      .from('work_items')
      .update({ metadata: incomingMeta, updated_at: nowIso })
      .eq('id', incomingItemId)
      .eq('tenant_id', tenant.id);

    if (assignErr) {
      return { success: false, error: `Failed to assign item to sprint: ${assignErr.message}` };
    }

    const updatedDescendantIds: string[] = [];
    for (const descId of incomingDescendantIds) {
      const origChild = allProjectItems.find((it: any) => it.id === descId);
      const childMeta = { ...(origChild?.metadata || {}), sprint: sprintName, added_mid_sprint: true };
      const { error: descErr } = await service
        .from('work_items')
        .update({ metadata: childMeta, updated_at: nowIso })
        .eq('id', descId)
        .eq('tenant_id', tenant.id);

      if (descErr) {
        // Rollback root incoming item
        await service
          .from('work_items')
          .update({ metadata: incomingItem.metadata || {}, updated_at: nowIso })
          .eq('id', incomingItemId)
          .eq('tenant_id', tenant.id);

        // Rollback previously updated descendants
        for (const revDescId of updatedDescendantIds) {
          const orig = allProjectItems.find((it: any) => it.id === revDescId);
          if (orig) {
            await service
              .from('work_items')
              .update({ metadata: orig.metadata || {}, updated_at: nowIso })
              .eq('id', revDescId)
              .eq('tenant_id', tenant.id);
          }
        }
        return { success: false, error: `Failed to cascade sprint assignment to child item ${descId}: ${descErr.message}` };
      }
      updatedDescendantIds.push(descId);
    }

    // 7. Eject selected items AND their descendants back to backlog
    const updatedEjectedIds: string[] = [];
    if (ejectedItemIds && ejectedItemIds.length > 0) {
      // Expand all ejections to include any child tasks so hierarchy isn't split
      const allEjectTargetIds = new Set<string>();
      for (const ej of ejectedItems) {
        allEjectTargetIds.add(ej.id);
        const children = getDescendantIds(ej);
        for (const cid of children) {
          allEjectTargetIds.add(cid);
        }
      }

      for (const targetId of allEjectTargetIds) {
        const origTarget =
          ejectedItems.find((i) => i.id === targetId) ||
          allProjectItems.find((i: any) => i.id === targetId);

        const nextMeta = { ...(origTarget?.metadata || {}) };
        delete nextMeta.sprint;
        delete nextMeta.sprint_id;

        const { error: ejectUpdateErr } = await service
          .from('work_items')
          .update({ metadata: nextMeta, updated_at: nowIso })
          .eq('id', targetId)
          .eq('tenant_id', tenant.id);

        if (ejectUpdateErr) {
          // Rollback incoming item assignment
          await service
            .from('work_items')
            .update({ metadata: incomingItem.metadata || {}, updated_at: nowIso })
            .eq('id', incomingItemId)
            .eq('tenant_id', tenant.id);

          for (const descId of incomingDescendantIds) {
            const origChild = allProjectItems.find((it: any) => it.id === descId);
            await service
              .from('work_items')
              .update({ metadata: origChild?.metadata || {}, updated_at: nowIso })
              .eq('id', descId)
              .eq('tenant_id', tenant.id);
          }

          for (const revertedId of updatedEjectedIds) {
            const orig =
              ejectedItems.find((i) => i.id === revertedId) ||
              allProjectItems.find((i: any) => i.id === revertedId);
            if (orig) {
              await service
                .from('work_items')
                .update({ metadata: orig.metadata || {}, updated_at: nowIso })
                .eq('id', revertedId)
                .eq('tenant_id', tenant.id);
            }
          }

          return { success: false, error: `Failed to eject item ${targetId}: ${ejectUpdateErr.message}` };
        }
        updatedEjectedIds.push(targetId);
      }
    }

    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message || 'Atomic swap failed' };
  }
}

/**
 * Admin server action to move multiple work items into a sprint or backlog with governance bypass.
 * Ensures dual-column schema synchronization (sprint_id and metadata.sprint) and validates caller authorization.
 */
export async function adminBulkMoveSprintAction(params: {
  tenantSlug: string;
  itemIds: string[];
  sprintName?: string | null;
  sprintId?: string | null;
  governanceBypass?: boolean;
}): Promise<{
  success: boolean;
  updatedCount?: number;
  items?: any[];
  error?: string;
}> {
  try {
    const { tenantSlug, itemIds, sprintName, sprintId, governanceBypass = true } = params;
    if (!tenantSlug) return { success: false, error: 'Tenant slug is required' };
    if (!Array.isArray(itemIds) || itemIds.length === 0) {
      return { success: false, error: 'At least one item ID is required' };
    }

    // 1. Authenticate session
    const supabase = await createServerClient();
    const {
      data: { user },
      error: userErr,
    } = await supabase.auth.getUser();

    if (userErr || !user) {
      return { success: false, error: 'Unauthorized: Valid user session required' };
    }

    const service = supabaseAdmin;

    // 2. Validate membership and role in tenant
    const { data: tenant } = await service
      .from('tenants')
      .select('id, slug, owner_id')
      .eq('slug', tenantSlug)
      .is('deleted_at', null)
      .maybeSingle();

    if (!tenant) {
      return { success: false, error: `Tenant "${tenantSlug}" not found` };
    }

    const isOwner = tenant.owner_id === user.id;
    const { data: membership } = await service
      .from('tenant_members')
      .select('role')
      .eq('tenant_id', tenant.id)
      .eq('user_id', user.id)
      .maybeSingle();

    if (!isOwner && !membership) {
      return {
        success: false,
        error: `Forbidden: You do not have access to workspace "${tenantSlug}".`,
      };
    }

    const userRole = isOwner ? 'owner' : (membership?.role || null);
    if (governanceBypass && userRole !== 'owner' && userRole !== 'admin') {
      return {
        success: false,
        error: 'Forbidden: Only workspace admins and owners can perform administrative sprint moves with governance bypass.',
      };
    }

    // 3. Resolve sprint definition if moving to a sprint safely without .or() injection
    let resolvedSprintId: string | null = sprintId || null;
    let resolvedSprintName: string | null = sprintName || null;

    if (sprintName && sprintName !== '__none__' && sprintName.trim() !== '') {
      const trimmedName = sprintName.trim();
      let { data: sRow } = await service
        .from('sprints')
        .select('id, name, is_active, status')
        .eq('tenant_id', tenant.id)
        .eq('name', trimmedName)
        .is('deleted_at', null)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!sRow && uuidPattern.test(trimmedName)) {
        const { data: sById } = await service
          .from('sprints')
          .select('id, name, is_active, status')
          .eq('tenant_id', tenant.id)
          .eq('id', trimmedName)
          .is('deleted_at', null)
          .maybeSingle();
        sRow = sById;
      }

      if (sRow) {
        resolvedSprintId = sRow.id;
        resolvedSprintName = sRow.name;
      }
    } else if (sprintId) {
      const { data: sRow } = await service
        .from('sprints')
        .select('id, name')
        .eq('tenant_id', tenant.id)
        .eq('id', sprintId)
        .is('deleted_at', null)
        .maybeSingle();

      if (sRow) {
        resolvedSprintId = sRow.id;
        resolvedSprintName = sRow.name;
      }
    }

    // 4. Execute bulk update with governance bypass
    const { handleBulkUpdateItems } = await import('@/lib/bulk-items');
    const res = await handleBulkUpdateItems(
      tenant.id,
      {
        ids: itemIds,
        governance_bypass: governanceBypass,
        updates: {
          sprint_id: resolvedSprintId,
          metadata: {
            sprint: resolvedSprintName,
            sprint_id: resolvedSprintId,
            governance_bypass: governanceBypass,
            added_mid_sprint: Boolean(resolvedSprintName && governanceBypass),
          },
        },
      },
      {
        tenantSlug,
        actorId: user.id,
        actorName: user.email || 'Admin',
        governance_bypass: governanceBypass,
      }
    );

    if (!res.success) {
      return { success: false, error: res.error || 'Failed to bulk move sprint' };
    }

    return {
      success: true,
      updatedCount: res.updated_count,
      items: res.items,
    };
  } catch (err: any) {
    return { success: false, error: err.message || 'Server action error during bulk sprint move' };
  }
}

/**
 * Server action to update a work item's status while enforcing project transition guardrails.
 */
export async function updateWorkItemStatus(
  itemIdOrParams:
    | string
    | {
        id?: string;
        itemId?: string;
        status?: string;
        newStatus?: string;
        metadata?: Record<string, any>;
        prevOrder?: number;
        nextOrder?: number;
        projectSettings?: any;
      },
  newStatus?: string,
  options?: {
    metadata?: Record<string, any>;
    prevOrder?: number;
    nextOrder?: number;
    projectSettings?: any;
  }
) {
  try {
    const supabase = await createServerClient();
    const {
      data: { user },
      error: userErr,
    } = await supabase.auth.getUser();
    if (userErr || !user) {
      return { success: false, status: 401, error: 'Unauthorized: Valid user session required' };
    }

    const itemId =
      typeof itemIdOrParams === 'string'
        ? itemIdOrParams
        : itemIdOrParams.id || itemIdOrParams.itemId;
    if (itemId) {
      const { data: item } = await supabaseAdmin
        .from('work_items')
        .select('tenant_id')
        .eq('id', itemId)
        .maybeSingle();
      if (item?.tenant_id) {
        const { data: membership } = await supabaseAdmin
          .from('tenant_members')
          .select('role')
          .eq('tenant_id', item.tenant_id)
          .eq('user_id', user.id)
          .maybeSingle();
        const { data: owned } = await supabaseAdmin
          .from('tenants')
          .select('id')
          .eq('owner_id', user.id)
          .eq('id', item.tenant_id)
          .is('deleted_at', null)
          .maybeSingle();
        if (!membership && !owned) {
          return { success: false, status: 403, error: 'Forbidden: You do not have access to this workspace' };
        }
      }
    }
  } catch (authErr: any) {
    return {
      success: false,
      status: 401,
      error: authErr?.message || 'Unauthorized: Valid user session required',
    };
  }

  // Strip caller-supplied projectSettings to prevent guard bypass (Comment #8)
  const sanitizedParams =
    typeof itemIdOrParams === 'string'
      ? itemIdOrParams
      : {
          ...itemIdOrParams,
          projectSettings: undefined,
        };

  const sanitizedOptions = options
    ? {
        ...options,
        projectSettings: undefined,
      }
    : undefined;

  const { performUpdateWorkItemStatus } = await import('@/lib/automation/workItemGuardMutations');
  return performUpdateWorkItemStatus(sanitizedParams, newStatus, sanitizedOptions);
}

/**
 * Server action to update a work item while enforcing project transition guardrails on status changes.
 */
export async function updateWorkItem(
  itemIdOrPayload:
    | string
    | {
        id?: string;
        itemId?: string;
        status?: string;
        metadata?: Record<string, any>;
        [key: string]: any;
      },
  updates?: Record<string, any>,
  options?: {
    projectSettings?: any;
  }
) {
  try {
    const supabase = await createServerClient();
    const {
      data: { user },
      error: userErr,
    } = await supabase.auth.getUser();
    if (userErr || !user) {
      return { success: false, status: 401, error: 'Unauthorized: Valid user session required' };
    }

    const itemId =
      typeof itemIdOrPayload === 'string'
        ? itemIdOrPayload
        : itemIdOrPayload.id || itemIdOrPayload.itemId;
    if (itemId) {
      const { data: item } = await supabaseAdmin
        .from('work_items')
        .select('tenant_id')
        .eq('id', itemId)
        .maybeSingle();
      if (item?.tenant_id) {
        const { data: membership } = await supabaseAdmin
          .from('tenant_members')
          .select('role')
          .eq('tenant_id', item.tenant_id)
          .eq('user_id', user.id)
          .maybeSingle();
        const { data: owned } = await supabaseAdmin
          .from('tenants')
          .select('id')
          .eq('owner_id', user.id)
          .eq('id', item.tenant_id)
          .is('deleted_at', null)
          .maybeSingle();
        if (!membership && !owned) {
          return { success: false, status: 403, error: 'Forbidden: You do not have access to this workspace' };
        }
      }
    }
  } catch (authErr: any) {
    return {
      success: false,
      status: 401,
      error: authErr?.message || 'Unauthorized: Valid user session required',
    };
  }

  // Strip caller-supplied projectSettings to prevent guard bypass and unmapped column DB failures
  const sanitizedPayload =
    typeof itemIdOrPayload === 'string'
      ? itemIdOrPayload
      : { ...itemIdOrPayload };
  if (typeof sanitizedPayload === 'object' && sanitizedPayload !== null) {
    delete (sanitizedPayload as any).projectSettings;
  }

  const sanitizedUpdates = updates ? { ...updates } : undefined;
  if (sanitizedUpdates && 'projectSettings' in sanitizedUpdates) {
    delete (sanitizedUpdates as any).projectSettings;
  }

  const sanitizedOptions = options
    ? {
        ...options,
        projectSettings: undefined,
      }
    : undefined;

  const { performUpdateWorkItem } = await import('@/lib/automation/workItemGuardMutations');
  return performUpdateWorkItem(sanitizedPayload as any, sanitizedUpdates, sanitizedOptions);
}





