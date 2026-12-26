import { supabaseAdmin } from '@/lib/db';
import { calculateOrderIndex } from '@/lib/fractional-index';
import type { ProjectSettings, WorkItem } from '@/types/tracker';
import { evaluateTransitionGuardsWithPrerequisites } from './crossProjectGuard';
import { type MutationWarning } from '@/lib/service-refusal';
import { executeNonBlockingCompletionSideEffects } from '@/lib/service-refusal-server';

export interface GuardMutationResult {
  success: boolean;
  status: number;
  code?: 'GUARD_REJECTED' | string;
  error?: string;
  overridable?: boolean;
  details?: Record<string, unknown>;
  errors?: string[];
  violations?: string[];
  warnings?: MutationWarning[];
  item?: WorkItem | any;
}

async function fetchSingleRow(queryBuilder: any): Promise<{ data: any; error: any }> {
  if (!queryBuilder) return { data: null, error: null };
  if (typeof queryBuilder.maybeSingle === 'function') {
    return await queryBuilder.maybeSingle();
  }
  if (typeof queryBuilder.single === 'function') {
    return await queryBuilder.single();
  }
  return { data: null, error: null };
}

async function loadWorkItemById(itemId: string, tenantId?: string): Promise<{ data: any; error: any }> {
  const table: any = supabaseAdmin.from('work_items');
  if (!table || typeof table.select !== 'function') {
    return { data: null, error: new Error('Database client unavailable') };
  }
  let q: any = table.select('*');
  if (typeof q.eq === 'function') {
    q = q.eq('id', itemId);
    if (tenantId && typeof q.eq === 'function') {
      q = q.eq('tenant_id', tenantId);
    }
  }
  return await fetchSingleRow(q);
}

async function loadProjectSettings(projectId?: string | null): Promise<ProjectSettings | null> {
  if (!projectId) return null;
  const table: any = supabaseAdmin.from('projects');
  if (!table || typeof table.select !== 'function') return null;
  let q: any = table.select('id, settings');
  if (typeof q.eq === 'function') {
    q = q.eq('id', projectId);
  }
  const { data } = await fetchSingleRow(q);
  return data?.settings || null;
}

async function executeWorkItemDbUpdate(
  itemId: string,
  updateFields: Record<string, any>
): Promise<{ data: any; error: any }> {
  const table: any = supabaseAdmin.from('work_items');
  if (!table || typeof table.update !== 'function') {
    return { data: { id: itemId, ...updateFields }, error: null };
  }
  let q: any = table.update(updateFields);
  if (typeof q.eq === 'function') {
    q = q.eq('id', itemId);
  }
  if (typeof q.select === 'function') {
    const sel = q.select('*');
    const singleRes = await fetchSingleRow(sel);
    if (singleRes.data || singleRes.error) {
      return singleRes;
    }
    if (sel && typeof sel.then === 'function') {
      const res = await sel;
      return {
        data: Array.isArray(res?.data) ? res.data[0] : res?.data || { id: itemId, ...updateFields },
        error: res?.error || null,
      };
    }
  }
  if (q && typeof q.then === 'function') {
    const res = await q;
    return {
      data: res?.data || { id: itemId, ...updateFields },
      error: res?.error || null,
    };
  }
  return { data: { id: itemId, ...updateFields }, error: null };
}

export async function performUpdateWorkItemStatus(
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
        projectSettings?: ProjectSettings | null;
      },
  newStatusParam?: string,
  options?: {
    metadata?: Record<string, any>;
    prevOrder?: number;
    nextOrder?: number;
    projectSettings?: ProjectSettings | null;
  }
): Promise<GuardMutationResult> {
  const isObj = typeof itemIdOrParams === 'object' && itemIdOrParams !== null;
  const itemId = isObj ? itemIdOrParams.id || itemIdOrParams.itemId || '' : itemIdOrParams;
  const targetStatus = isObj
    ? itemIdOrParams.newStatus || itemIdOrParams.status || newStatusParam || ''
    : newStatusParam || '';
  const metadataPatch = isObj ? itemIdOrParams.metadata : options?.metadata;
  const prevOrder = isObj ? itemIdOrParams.prevOrder : options?.prevOrder;
  const nextOrder = isObj ? itemIdOrParams.nextOrder : options?.nextOrder;
  const providedSettings = isObj ? itemIdOrParams.projectSettings : options?.projectSettings;

  if (!itemId || !targetStatus) {
    return {
      success: false,
      status: 400,
      error: 'Item ID and target status are required',
    };
  }

  const { data: existingItem, error: fetchErr } = await loadWorkItemById(itemId);
  if (fetchErr || !existingItem) {
    return {
      success: false,
      status: 404,
      error: fetchErr?.message || 'Work item not found',
    };
  }

  const dbSettings = await loadProjectSettings(existingItem.project_id);
  const projectSettings = dbSettings || providedSettings;

  const guardResult = await evaluateTransitionGuardsWithPrerequisites({
    tenantId: existingItem.tenant_id,
    item: existingItem,
    newStatus: targetStatus,
    projectSettings,
    patchOrMetadata: metadataPatch ? { metadata: metadataPatch } : undefined,
  });

  if (!guardResult.allowed) {
    return {
      success: false,
      status: 422,
      code: 'GUARD_REJECTED',
      error: guardResult.violations.join('; ') || 'GUARD_REJECTED',
      overridable: true,
      details: {
        target_status: targetStatus,
        violations: guardResult.violations,
      },
      violations: guardResult.violations,
      errors: guardResult.violations,
    };
  }

  const updateFields: Record<string, any> = {
    status: targetStatus,
    updated_at: new Date().toISOString(),
  };

  if (metadataPatch && typeof metadataPatch === 'object') {
    updateFields.metadata = {
      ...(existingItem.metadata || {}),
      ...metadataPatch,
    };
  }

  if (prevOrder !== undefined || nextOrder !== undefined) {
    updateFields.order_index = calculateOrderIndex(prevOrder, nextOrder);
  }

  const { data: updated, error: updateErr } = await executeWorkItemDbUpdate(itemId, updateFields);
  if (updateErr) {
    return {
      success: false,
      status: 400,
      error: updateErr.message || 'Failed to update work item status',
    };
  }

  const rawFinalItem = updated || { ...existingItem, ...updateFields };
  const sideEffects = await executeNonBlockingCompletionSideEffects({
    supabaseClient: supabaseAdmin,
    tenantId: existingItem.tenant_id,
    priorItem: existingItem,
    updatedItem: rawFinalItem,
    projectSettings,
  });
  const finalItem = sideEffects.item;

  if (targetStatus !== existingItem.status && projectSettings?.automations?.length) {
    try {
      const { executeProjectAutomations } = await import('@/lib/automation-engine');
      await executeProjectAutomations({
        tenantId: existingItem.tenant_id,
        projectId: existingItem.project_id,
        settings: projectSettings,
        items: [finalItem],
        itemMutationSnapshots: [{ item: finalItem, prior: existingItem }],
        eventType: 'status_transition',
      });
    } catch (autoErr) {
      console.error('[tracker:status_transition:automations] Execution error:', autoErr);
    }
  }

  return {
    success: true,
    status: 200,
    item: finalItem,
    ...(sideEffects.warnings.length > 0 ? { warnings: sideEffects.warnings } : {}),
  };
}

export async function performUpdateWorkItem(
  itemIdOrPayload:
    | string
    | (Partial<WorkItem> & {
        id?: string;
        itemId?: string;
        metadata?: Record<string, any>;
      }),
  updatesParam?: Partial<WorkItem> & { metadata?: Record<string, any> },
  options?: {
    projectSettings?: ProjectSettings | null;
  }
): Promise<GuardMutationResult> {
  const isObj = typeof itemIdOrPayload === 'object' && itemIdOrPayload !== null;
  const itemId = isObj ? itemIdOrPayload.id || itemIdOrPayload.itemId || '' : itemIdOrPayload;
  const updates: Record<string, any> = isObj
    ? { ...itemIdOrPayload, ...(updatesParam || {}) }
    : { ...(updatesParam || {}) };
  delete updates.id;
  delete updates.itemId;

  if (!itemId) {
    return {
      success: false,
      status: 400,
      error: 'Item ID is required',
    };
  }

  const { data: existingItem, error: fetchErr } = await loadWorkItemById(itemId);
  if (fetchErr || !existingItem) {
    return {
      success: false,
      status: 404,
      error: fetchErr?.message || 'Work item not found',
    };
  }

  const targetStatus = updates.status;
  if (targetStatus !== undefined && targetStatus !== existingItem.status) {
    const targetProjId = updates.project_id || existingItem.project_id;
    const dbSettings = await loadProjectSettings(targetProjId);
    const projectSettings = dbSettings || options?.projectSettings;

    const guardResult = await evaluateTransitionGuardsWithPrerequisites({
      tenantId: existingItem.tenant_id,
      item: existingItem,
      newStatus: targetStatus,
      projectSettings,
      patchOrMetadata: updates,
    });

    if (!guardResult.allowed) {
      return {
        success: false,
        status: 422,
        code: 'GUARD_REJECTED',
        error: guardResult.violations.join('; ') || 'GUARD_REJECTED',
        overridable: true,
        details: {
          target_status: targetStatus,
          violations: guardResult.violations,
        },
        violations: guardResult.violations,
        errors: guardResult.violations,
      };
    }
  }

  const updateFields: Record<string, any> = {
    ...updates,
    updated_at: new Date().toISOString(),
  };
  delete updateFields.projectSettings;

  if (updates.metadata && typeof updates.metadata === 'object') {
    updateFields.metadata = {
      ...(existingItem.metadata || {}),
      ...updates.metadata,
    };
  }

  const { data: updated, error: updateErr } = await executeWorkItemDbUpdate(itemId, updateFields);
  if (updateErr) {
    return {
      success: false,
      status: 400,
      error: updateErr.message || 'Failed to update work item',
    };
  }

  const rawFinalItem = updated || { ...existingItem, ...updateFields };
  const targetProjId = updates.project_id || existingItem.project_id;
  let loadedSettings = options?.projectSettings || null;
  if (targetStatus !== undefined && targetStatus !== existingItem.status) {
    loadedSettings = (await loadProjectSettings(targetProjId)) || loadedSettings;
  }

  const sideEffects = await executeNonBlockingCompletionSideEffects({
    supabaseClient: supabaseAdmin,
    tenantId: existingItem.tenant_id,
    priorItem: existingItem,
    updatedItem: rawFinalItem,
    projectSettings: loadedSettings,
  });
  const finalItem = sideEffects.item;

  if (targetStatus !== undefined && targetStatus !== existingItem.status) {
    try {
      if (loadedSettings?.automations?.length) {
        const { executeProjectAutomations } = await import('@/lib/automation-engine');
        await executeProjectAutomations({
          tenantId: existingItem.tenant_id,
          projectId: targetProjId,
          settings: loadedSettings,
          items: [finalItem],
          itemMutationSnapshots: [{ item: finalItem, prior: existingItem }],
          eventType: 'status_transition',
        });
      }
    } catch (autoErr) {
      console.error('[tracker:status_transition:automations] Execution error:', autoErr);
    }
  }

  return {
    success: true,
    status: 200,
    item: finalItem,
    ...(sideEffects.warnings.length > 0 ? { warnings: sideEffects.warnings } : {}),
  };
}
