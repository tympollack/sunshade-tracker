import { supabaseAdmin } from '@/lib/db';
import type { ProjectSettings, WorkItem } from '@/types/tracker';

export const MAX_CROSS_PROJECT_DEPTH = 3;

export interface EmitCrossProjectEventParams {
  tenantId: string;
  sourceProjectId: string;
  targetProjectSlug: string;
  event: string;
  payload?: Record<string, any>;
  contextItem?: Record<string, any>;
  actorId?: string | null;
  actorName?: string | null;
  depth?: number;
  interpolateFn?: (template: string, context: Record<string, any>) => string;
  executeAutomationsFn?: (options: any) => Promise<any>;
}

export interface EmitCrossProjectEventResult {
  dispatched: boolean;
  targetProjectId?: string;
  targetProjectSlug?: string;
  skippedReason?: string;
  error?: string;
  executedRuleIds: string[];
  createdItems: WorkItem[];
  updatedItems: WorkItem[];
}

function defaultInterpolate(templateString: string, contextItem: Record<string, any>): string {
  if (!templateString) return '';
  if (!contextItem) return templateString;
  return templateString.replace(/{{\s*([\w().]+)\s*}}/g, (_match, rawPath: string) => {
    const path = rawPath.trim();
    if (path === 'NOW()' || path === 'NOW') return new Date().toISOString();
    if (path === 'TODAY()' || path === 'TODAY') return new Date().toISOString().split('T')[0];

    let lookup = path;
    if (lookup.startsWith('item.')) lookup = lookup.slice(5);

    const parts = lookup.split('.');
    let current: any = contextItem;
    for (const part of parts) {
      if (current === null || current === undefined || typeof current !== 'object') {
        current = undefined;
        break;
      }
      current = current[part];
    }

    if (current === undefined && contextItem.metadata && !lookup.startsWith('metadata.')) {
      current = contextItem.metadata[lookup];
    }
    if (current === undefined || current === null) return '';
    return String(current).trim();
  });
}

function deepInterpolateValue(
  value: any,
  contextItem: Record<string, any>,
  interpolateFn: (template: string, context: Record<string, any>) => string
): any {
  if (typeof value === 'string') {
    return interpolateFn(value, contextItem);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => deepInterpolateValue(entry, contextItem, interpolateFn));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deepInterpolateValue(v, contextItem, interpolateFn);
    }
    return out;
  }
  return value;
}

/**
 * Broadcasts an automation event from a source project to another project strictly
 * within the identical tenant_id boundary, preventing cross-tenant leakage and infinite loops.
 */
export async function emitCrossProjectEvent(
  params: EmitCrossProjectEventParams
): Promise<EmitCrossProjectEventResult> {
  const {
    tenantId,
    sourceProjectId,
    targetProjectSlug,
    event,
    payload = {},
    contextItem = {},
    actorId,
    actorName,
    depth = 0,
    interpolateFn = defaultInterpolate,
    executeAutomationsFn,
  } = params;

  const emptyResult: EmitCrossProjectEventResult = {
    dispatched: false,
    executedRuleIds: [],
    createdItems: [],
    updatedItems: [],
  };

  if (!tenantId || !sourceProjectId || !targetProjectSlug || !event) {
    return {
      ...emptyResult,
      error: 'Missing required cross-project event parameters (tenantId, sourceProjectId, targetProjectSlug, event).',
    };
  }

  if (depth >= MAX_CROSS_PROJECT_DEPTH) {
    return {
      ...emptyResult,
      skippedReason: 'MAX_DEPTH_EXCEEDED',
      error: `Cross-project automation recursion depth limit (${MAX_CROSS_PROJECT_DEPTH}) exceeded.`,
    };
  }

  // 1. Verify source project belongs to the calling tenant_id
  let sourceQuery: any = supabaseAdmin
    .from('projects')
    .select('id, tenant_id, slug, name')
    .eq('id', sourceProjectId)
    .eq('tenant_id', tenantId);
  if (typeof sourceQuery.is === 'function') {
    sourceQuery = sourceQuery.is('deleted_at', null);
  }
  const { data: sourceProject, error: sourceErr } = await sourceQuery.maybeSingle();
  if (sourceErr) {
    return { ...emptyResult, error: `Failed to verify source project: ${sourceErr.message}` };
  }
  if (!sourceProject || sourceProject.tenant_id !== tenantId) {
    return {
      ...emptyResult,
      skippedReason: 'SOURCE_TENANT_MISMATCH',
      error: 'Source project does not belong to the specified tenant.',
    };
  }

  // 2. Resolve target project strictly within the identical tenant_id
  let targetQuery: any = supabaseAdmin
    .from('projects')
    .select('id, tenant_id, slug, name, settings')
    .eq('tenant_id', tenantId)
    .eq('slug', targetProjectSlug);
  if (typeof targetQuery.is === 'function') {
    targetQuery = targetQuery.is('deleted_at', null);
  }
  const { data: targetProject, error: targetErr } = await targetQuery.maybeSingle();
  if (targetErr) {
    return { ...emptyResult, error: `Failed to resolve target project: ${targetErr.message}` };
  }
  if (!targetProject || targetProject.tenant_id !== tenantId) {
    return {
      ...emptyResult,
      skippedReason: 'TARGET_NOT_FOUND_IN_TENANT',
      error: `Target project "${targetProjectSlug}" was not found within tenant scope.`,
    };
  }

  // 3. Interpolate payload tokens against the emitting item context
  const interpolatedPayload = deepInterpolateValue(payload, contextItem, interpolateFn);
  const safePayload =
    interpolatedPayload && typeof interpolatedPayload === 'object' ? interpolatedPayload : {};
  const enrichedPayload = {
    ...safePayload,
    _cross_project_source: {
      project_id: sourceProject.id,
      project_slug: sourceProject.slug,
      item_ref: contextItem?.external_ref_id || null,
      item_id: contextItem?.id || null,
      depth: depth + 1,
    },
  };

  // 3b. If payload identifies a destination item, load its persisted row scoped to tenant & target project
  // so downstream actions (e.g. patch_metadata) merge into stored metadata rather than erasing fields.
  const targetItems: WorkItem[] = [];
  const targetItemId =
    typeof safePayload.target_item_id === 'string' && safePayload.target_item_id.trim()
      ? safePayload.target_item_id.trim()
      : typeof safePayload.item_id === 'string' && safePayload.item_id.trim()
      ? safePayload.item_id.trim()
      : typeof safePayload.id === 'string' && safePayload.id.trim()
      ? safePayload.id.trim()
      : '';
  const targetRefId =
    typeof safePayload.target_ref_id === 'string' && safePayload.target_ref_id.trim()
      ? safePayload.target_ref_id.trim()
      : typeof safePayload.external_ref_id === 'string' && safePayload.external_ref_id.trim()
      ? safePayload.external_ref_id.trim()
      : '';

  if ((targetItemId || targetRefId) && supabaseAdmin && typeof supabaseAdmin.from === 'function') {
    let destQuery: any = supabaseAdmin
      .from('work_items')
      .select('*')
      .eq('tenant_id', tenantId)
      .eq('project_id', targetProject.id);
    if (targetItemId) {
      destQuery = destQuery.eq('id', targetItemId);
    } else {
      destQuery = destQuery.eq('external_ref_id', targetRefId);
    }
    if (typeof destQuery.is === 'function') {
      destQuery = destQuery.is('deleted_at', null);
    }
    const { data: destItem, error: destErr } = await destQuery.maybeSingle();
    if (destErr) {
      return {
        ...emptyResult,
        error: `Failed to load destination item in target project: ${destErr.message}`,
      };
    }
    if (destItem) {
      targetItems.push(destItem as WorkItem);
    }
  }

  // 4. Evaluate target project's automations listening for the emitted event
  const runner =
    executeAutomationsFn ||
    (await import('@/lib/automation-engine')).executeProjectAutomations;

  const executionResult = await runner({
    tenantId,
    projectId: targetProject.id,
    settings: (targetProject.settings || {}) as ProjectSettings,
    items: targetItems,
    eventType: event,
    eventPayload: enrichedPayload,
    actorId: actorId || null,
    actorName: actorName || `Cross-Project Bus: ${sourceProject.slug}`,
    crossProjectDepth: depth + 1,
  });

  return {
    dispatched: true,
    targetProjectId: targetProject.id,
    targetProjectSlug: targetProject.slug,
    executedRuleIds: executionResult?.executedRuleIds || [],
    createdItems: executionResult?.createdItems || [],
    updatedItems: executionResult?.updatedItems || [],
  };
}
