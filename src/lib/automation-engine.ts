import { createHmac } from 'node:crypto';
import net from 'node:net';
import { supabaseAdmin } from '@/lib/db';
import { computeChangedFields, recordBulkAuditLogs } from '@/lib/audit-log';
import { isUuid, isMissingSprintIdColumnError } from '@/lib/bulk-items';
import { matchesCondition } from '@/lib/automation/predicateEvaluator';
import { evaluateTransitionGuards } from '@/lib/automation/guardEvaluator';
import { executeNonBlockingCompletionSideEffects } from '@/lib/service-refusal-server';
import {
  DEFAULT_GITHUB_AUTOMATIONS,
  resolveWorkflowStatus,
} from '@/lib/seeds/defaultAutomations';

const MAX_TRANSITION_DEPTH = 2;
import {
  formatCiBugRefId,
  sanitizeLogSecrets,
  synthesizeCiAgentPrompt,
} from '@/lib/ci/failureReporter';
import type {
  AutomationAction,
  AutomationRule,
  AutomationTrigger,
  DispatchWebhookAction,
  ProjectSettings,
  ProjectTemplateItem,
  WorkItem,
} from '@/types/tracker';

/**
 * Checks if a given work item matches the criteria defined in an automation trigger.
 * Matches top-level fields (e.g. item_type, status) and nested metadata paths.
 */
export function matchesTrigger(
  trigger: AutomationTrigger | null | undefined,
  item: any,
  eventType: string = 'item_created'
): boolean {
  if (!trigger || !item) return false;

  // 1. Verify event if explicitly specified
  const expectedEvent = trigger.event || trigger.type;
  if (expectedEvent && expectedEvent !== eventType) {
    // If a status transition occurred, rules targeting general item updates should also match
    if (!(expectedEvent === 'item_updated' && eventType === 'status_transition')) {
      return false;
    }
  }

  // 2. Reserved keys that should not be evaluated as field predicates
  const reservedKeys = new Set(['id', 'event', 'type', 'name', 'description', 'enabled', 'actions', 'action', 'conditions']);

  for (const [key, expectedValue] of Object.entries(trigger)) {
    if (reservedKeys.has(key)) continue;
    if (expectedValue === undefined || expectedValue === null) continue;

    if (key === 'metadata' && typeof expectedValue === 'object') {
      const itemMeta = item.metadata || {};
      for (const [metaKey, metaVal] of Object.entries(expectedValue)) {
        if (itemMeta[metaKey] !== metaVal) {
          return false;
        }
      }
      continue;
    }

    if (key.startsWith('metadata.')) {
      const metaKey = key.slice('metadata.'.length);
      const actualVal = item.metadata?.[metaKey];
      if (String(actualVal) !== String(expectedValue)) {
        return false;
      }
      continue;
    }

    // Top-level field check (item_type, status, assignee, etc.)
    const actualTopVal = item[key];
    if (actualTopVal !== undefined) {
      if (String(actualTopVal) !== String(expectedValue)) {
        return false;
      }
    } else if (item.metadata?.[key] !== undefined) {
      // Fallback: check metadata if property absent on top-level
      if (String(item.metadata[key]) !== String(expectedValue)) {
        return false;
      }
    } else {
      return false;
    }
  }

  return true;
}

/**
 * Traverses an object using a dot-separated path.
 */
function getByDotPath(obj: Record<string, any> | null | undefined, path: string): any {
  if (!obj || typeof obj !== 'object' || !path) return undefined;
  const parts = path.split('.');
  let current: any = obj;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

/**
 * Replaces {{key}}, {{item.key}}, {{metadata.key}}, {{settings.key}}, and {{NOW()}}/{{TODAY}}
 * placeholders in a template string with values from the context item.
 */
export function interpolate(templateString: string, contextItem: Record<string, any>): string {
  if (!templateString) return '';
  if (!contextItem) return templateString;

  return templateString.replace(/{{\s*([\w().]+)\s*}}/g, (_match, rawPath: string) => {
    const path = rawPath.trim();
    if (path === 'NOW()' || path === 'NOW') {
      return new Date().toISOString();
    }
    if (path === 'TODAY()' || path === 'TODAY') {
      return new Date().toISOString().split('T')[0];
    }

    let lookupPath = path;
    if (lookupPath.startsWith('item.')) {
      lookupPath = lookupPath.slice(5);
    }

    let resolved: any;

    if (lookupPath.startsWith('metadata.')) {
      const metaKey = lookupPath.slice('metadata.'.length);
      resolved = getByDotPath(contextItem.metadata, metaKey);
    } else if (lookupPath.startsWith('settings.')) {
      const settingsKey = lookupPath.slice('settings.'.length);
      resolved = getByDotPath(contextItem.settings, settingsKey);
      if (
        (resolved === undefined || resolved === null || String(resolved).trim() === '') &&
        (settingsKey === 'workflow.staging_status' ||
          settingsKey === 'workflow.review_status' ||
          settingsKey === 'workflow.blocked_status')
      ) {
        const wfKey = settingsKey.slice('workflow.'.length) as
          | 'staging_status'
          | 'review_status'
          | 'blocked_status';
        resolved = resolveWorkflowStatus(contextItem.settings, wfKey);
      }
    } else if (lookupPath.includes('.')) {
      resolved = getByDotPath(contextItem, lookupPath);
      if (resolved === undefined && contextItem.metadata) {
        resolved = getByDotPath(contextItem.metadata, lookupPath);
      }
    } else {
      resolved = contextItem[lookupPath];
      if (resolved === undefined && contextItem.metadata) {
        resolved = contextItem.metadata[lookupPath];
      }
    }

    if (resolved === undefined || resolved === null) {
      return '';
    }

    // Sanitize string output
    return String(resolved).trim();
  });
}

import { isAllowedChildType, resolveDefaultChildType } from '@/lib/automation/hierarchyRules';
export { isAllowedChildType, resolveDefaultChildType };

export interface ExpandTemplateOptions {
  tenantId: string;
  projectId: string;
  template: ProjectTemplateItem[];
  parentItem: WorkItem | any;
  settings?: ProjectSettings;
  actorId?: string | null;
  actorName?: string | null;
}

/**
 * Resolves the default status compliant with project settings statuses.
 */
function resolveDefaultChildStatus(settings?: ProjectSettings): string {
  if (settings?.statuses && settings.statuses.length > 0) {
    return settings.statuses[0].id;
  }
  return 'not_started';
}

/**
 * Expands a child task template into database records, linking each child
 * to parentItem.id and generating deterministic external_ref_ids.
 */
export function buildTemplateRecords(options: ExpandTemplateOptions): any[] {
  const { tenantId, projectId, template, parentItem, settings } = options;
  const parentRef = parentItem.external_ref_id || parentItem.id || 'ITEM';
  const baseOrder = typeof parentItem.order_index === 'number' ? parentItem.order_index : 1000.0;

  const defaultType = resolveDefaultChildType(parentItem, settings);
  const defaultStatus = resolveDefaultChildStatus(settings);

  const projectSprints: any[] = settings?.sprint_settings?.sprints || [];
  const seenRefs = new Set<string>();
  const records: any[] = [];

  for (let index = 0; index < template.length; index++) {
    const tmplItem = template[index];
    const targetType = tmplItem.item_type || defaultType;

    // Hierarchy validation: skip if target child type is disallowed under parent
    if (!targetType || !isAllowedChildType(parentItem?.item_type, targetType, settings)) {
      continue;
    }

    let childRefId: string | null = null;
    if (tmplItem.external_ref_id) {
      const interpolatedSuffix = interpolate(tmplItem.external_ref_id, parentItem);
      const suffix = interpolatedSuffix.startsWith('-') ? interpolatedSuffix : `-${interpolatedSuffix}`;
      childRefId = `${parentRef}${suffix}`;
    } else {
      childRefId = `${parentRef}-SUB-${index + 1}`;
    }

    // Ensure uniqueness within batch to avoid PostgreSQL upsert conflict collisions
    if (seenRefs.has(childRefId)) {
      childRefId = `${childRefId}-${index + 1}`;
    }
    seenRefs.add(childRefId);

    const title = interpolate(tmplItem.title, parentItem);
    const description = tmplItem.description ? interpolate(tmplItem.description, parentItem) : null;

    const childMetadata: Record<string, any> = { ...(tmplItem.metadata || {}) };
    for (const [k, v] of Object.entries(childMetadata)) {
      if (typeof v === 'string') {
        childMetadata[k] = interpolate(v, parentItem);
      }
    }

    // Sprint assignment: if child template provides ANY sprint information, override completely.
    // Otherwise, inherit from parent.
    const tmplHasSprint =
      tmplItem.sprint_id !== undefined ||
      (tmplItem.metadata &&
        (tmplItem.metadata.sprint !== undefined || tmplItem.metadata.sprint_id !== undefined));

    let resolvedRelationalSprintId: string | null = null;

    if (tmplHasSprint) {
      // Child template explicitly overrides sprint assignment
      const rawSprintName = tmplItem.metadata?.sprint;
      const rawSprintId = tmplItem.sprint_id ?? tmplItem.metadata?.sprint_id;

      if (rawSprintName) {
        const matched = projectSprints.find((s) => s.name === rawSprintName || s.id === rawSprintName);
        childMetadata.sprint = matched?.name || rawSprintName;
        if (matched?.id && isUuid(matched.id)) {
          childMetadata.sprint_id = matched.id;
          resolvedRelationalSprintId = matched.id;
        } else if (rawSprintId && isUuid(rawSprintId)) {
          childMetadata.sprint_id = rawSprintId;
          resolvedRelationalSprintId = rawSprintId;
        } else if (rawSprintId) {
          childMetadata.sprint_id = rawSprintId;
          resolvedRelationalSprintId = null;
        } else {
          delete childMetadata.sprint_id;
        }
      } else if (rawSprintId) {
        const matched = projectSprints.find((s) => s.id === rawSprintId || s.name === rawSprintId);
        if (matched) {
          childMetadata.sprint = matched.name || null;
          if (matched.id && isUuid(matched.id)) {
            childMetadata.sprint_id = matched.id;
            resolvedRelationalSprintId = matched.id;
          } else if (isUuid(rawSprintId)) {
            childMetadata.sprint_id = rawSprintId;
            resolvedRelationalSprintId = rawSprintId;
          } else {
            childMetadata.sprint_id = rawSprintId;
            resolvedRelationalSprintId = null;
          }
        } else {
          delete childMetadata.sprint;
          if (isUuid(rawSprintId)) {
            childMetadata.sprint_id = rawSprintId;
            resolvedRelationalSprintId = rawSprintId;
          } else {
            childMetadata.sprint_id = rawSprintId;
            resolvedRelationalSprintId = null;
          }
        }
      } else {
        // Explicit null / cleared sprint
        delete childMetadata.sprint;
        delete childMetadata.sprint_id;
      }
    } else {
      // Inherit parent's sprint assignment
      const rawParentSprint = parentItem.metadata?.sprint;
      const rawParentSprintId = parentItem.sprint_id || parentItem.metadata?.sprint_id;

      if (rawParentSprint) {
        const matched = projectSprints.find((s) => s.name === rawParentSprint || s.id === rawParentSprint);
        childMetadata.sprint = matched?.name || rawParentSprint;
        if (matched?.id && isUuid(matched.id)) {
          childMetadata.sprint_id = matched.id;
          resolvedRelationalSprintId = matched.id;
        } else if (rawParentSprintId && isUuid(rawParentSprintId)) {
          childMetadata.sprint_id = rawParentSprintId;
          resolvedRelationalSprintId = rawParentSprintId;
        } else if (rawParentSprintId) {
          // Legacy sprint identifier kept in metadata only
          childMetadata.sprint_id = rawParentSprintId;
          resolvedRelationalSprintId = null;
        }
      } else if (rawParentSprintId) {
        const matched = projectSprints.find((s) => s.id === rawParentSprintId || s.name === rawParentSprintId);
        if (matched) {
          childMetadata.sprint = matched.name;
          if (matched.id && isUuid(matched.id)) {
            childMetadata.sprint_id = matched.id;
            resolvedRelationalSprintId = matched.id;
          } else if (isUuid(rawParentSprintId)) {
            childMetadata.sprint_id = rawParentSprintId;
            resolvedRelationalSprintId = rawParentSprintId;
          } else {
            childMetadata.sprint_id = rawParentSprintId;
            resolvedRelationalSprintId = null;
          }
        } else if (isUuid(rawParentSprintId)) {
          childMetadata.sprint_id = rawParentSprintId;
          resolvedRelationalSprintId = rawParentSprintId;
        } else {
          childMetadata.sprint_id = rawParentSprintId;
          resolvedRelationalSprintId = null;
        }
      }
    }

    records.push({
      tenant_id: tenantId,
      project_id: projectId,
      parent_id: parentItem.id,
      external_ref_id: childRefId,
      item_type: targetType,
      status: tmplItem.status || defaultStatus,
      title,
      description,
      assignee: tmplItem.assignee ?? null,
      order_index: tmplItem.order_index ?? baseOrder + (index + 1) * 100.0,
      sprint_id: resolvedRelationalSprintId,
      metadata: childMetadata,
      deleted_at: null,
      updated_at: new Date().toISOString(),
    });
  }

  return records;
}

/**
 * Expands and persists child template tasks into tracker.work_items,
 * maintaining full audit trail history and preserving existing child edits.
 */
export async function expandTemplate(options: ExpandTemplateOptions): Promise<WorkItem[]> {
  const records = buildTemplateRecords(options);
  if (records.length === 0) return [];

  // 1. Fetch prior child records to determine audit create vs update vs restore
  const extRefIds = records.map((r) => r.external_ref_id).filter(Boolean) as string[];
  const priorChildMap = new Map<string, any>();

  if (extRefIds.length > 0) {
    try {
      const { data: priors } = await supabaseAdmin
        .from('work_items')
        .select('*')
        .eq('project_id', options.projectId)
        .in('external_ref_id', extRefIds);

      (priors || []).forEach((p: any) => {
        if (p?.external_ref_id) {
          priorChildMap.set(p.external_ref_id, p);
        }
      });
    } catch {
      // Non-blocking query failure
    }
  }

  // Preserve user edits on existing children: only persist missing children or restore soft-deleted
  const recordsToUpsert = records.filter((rec) => {
    if (!rec.external_ref_id) return true;
    const prior = priorChildMap.get(rec.external_ref_id);
    if (!prior) return true; // Newly created child
    if (prior.deleted_at !== null) return true; // Restoring soft-deleted child
    return false; // Active existing child; do not overwrite user modifications
  });

  if (recordsToUpsert.length === 0) {
    return Array.from(priorChildMap.values());
  }

  // 2. Upsert child records
  let { data, error } = await supabaseAdmin
    .from('work_items')
    .upsert(recordsToUpsert, { onConflict: 'project_id, external_ref_id' })
    .select();

  if (error && isMissingSprintIdColumnError(error)) {
    // Relational sprint_id column missing from PostgREST schema cache: retry without sprint_id column
    const fallbackRecords = recordsToUpsert.map((rec) => {
      const copy = { ...rec };
      delete copy.sprint_id;
      return copy;
    });
    const retry = await supabaseAdmin
      .from('work_items')
      .upsert(fallbackRecords, { onConflict: 'project_id, external_ref_id' })
      .select();
    data = retry.data;
    error = retry.error;
  }

  if (error) {
    throw error;
  }

  const upsertedItems = (data || []) as WorkItem[];

  // 3. Record audit logs for modified/inserted child items
  const auditEntries: any[] = [];
  for (const item of upsertedItems) {
    if (!item.external_ref_id) continue;
    const prior = priorChildMap.get(item.external_ref_id);

    let action: 'create' | 'update' | 'restore' = 'create';
    let changed_fields: Record<string, any> = {};

    if (!prior) {
      action = 'create';
      changed_fields = { created: { before: null, after: item } };
    } else if (prior.deleted_at !== null) {
      action = 'restore';
      changed_fields = {
        deleted_at: { before: prior.deleted_at, after: null },
        ...computeChangedFields(prior, item),
      };
    } else {
      action = 'update';
      changed_fields = computeChangedFields(prior, item);
    }

    auditEntries.push({
      tenant_id: options.tenantId,
      project_id: options.projectId,
      item_id: item.id,
      actor_id: options.actorId || null,
      actor_name: options.actorName || 'Ingest Pipeline: Automation',
      action,
      changed_fields,
    });
  }

  if (auditEntries.length > 0) {
    await recordBulkAuditLogs(auditEntries).catch(() => {});
  }

  return upsertedItems;
}

/**
 * Validates that webhook URLs do not target loopback or private networks (SSRF prevention).
 */
export function isAllowedWebhookUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }

    if (process.env.ALLOW_LOCAL_WEBHOOKS === 'true') {
      return true;
    }

    let host = parsed.hostname.toLowerCase();
    // Strip enclosing IPv6 brackets if present
    if (host.startsWith('[') && host.endsWith(']')) {
      host = host.slice(1, -1);
    }

    // Block local and internal hostnames
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.lan') ||
      host.endsWith('.localdomain') ||
      host.endsWith('.home.arpa') ||
      host.endsWith('.corp') ||
      host.endsWith('.intranet') ||
      host.endsWith('.private') ||
      host === 'instance-data' ||
      host === 'metadata.google.internal' ||
      host === 'metadata'
    ) {
      return false;
    }

    // Validate IPv4 addresses
    if (net.isIPv4(host)) {
      const [a, b, c] = host.split('.').map((p) => parseInt(p, 10));
      if (
        a === 0 || // 0.0.0.0/8
        a === 10 || // 10.0.0.0/8
        a === 127 || // 127.0.0.0/8 (loopback)
        (a === 169 && b === 254) || // 169.254.0.0/16 (link-local, cloud metadata)
        (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
        (a === 192 && b === 168) || // 192.168.0.0/16
        (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (CGNAT)
        (a === 192 && b === 0 && c === 2) || // TEST-NET-1
        (a === 198 && (b === 18 || b === 19)) || // Benchmark
        (a === 198 && b === 51 && c === 100) || // TEST-NET-2
        (a === 203 && b === 0 && c === 113) || // TEST-NET-3
        a >= 224 // Multicast & Reserved
      ) {
        return false;
      }
      return true;
    }

    // Validate IPv6 addresses
    if (net.isIPv6(host)) {
      if (
        host === '::1' ||
        host === '::' ||
        host.startsWith('::ffff:') ||
        host.startsWith('fe8') ||
        host.startsWith('fe9') ||
        host.startsWith('fea') ||
        host.startsWith('feb') ||
        host.startsWith('fc') ||
        host.startsWith('fd')
      ) {
        return false;
      }
      return true;
    }

    // Disallow single-label hostnames without any domain dot (e.g. http://intranet, http://redis, http://db)
    if (!host.includes('.')) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * Sanitizes work item payload before transmitting to external webhook targets.
 */
export function sanitizeItemForWebhook(item: any): Record<string, any> {
  if (!item || typeof item !== 'object') return {};
  return {
    id: item.id,
    external_ref_id: item.external_ref_id,
    item_type: item.item_type,
    status: item.status,
    title: item.title,
    description: item.description,
    assignee: item.assignee,
    parent_id: item.parent_id,
    order_index: item.order_index,
    metadata: item.metadata,
    created_at: item.created_at,
    updated_at: item.updated_at,
  };
}

/**
 * Dispatches an HTTP webhook with standard 5000ms timeout, redirect: 'manual' (preventing SSRF redirection),
 * and optional HMAC signature.
 */
export async function dispatchWebhook(
  action: DispatchWebhookAction,
  payload: any,
  secret?: string
): Promise<Response> {
  const webhookUrl = action.url || (action as any).target;
  if (!webhookUrl) {
    throw new Error('Missing webhook URL in dispatch_webhook action');
  }

  if (!isAllowedWebhookUrl(webhookUrl)) {
    throw new Error(`Webhook URL cannot target private/loopback addresses: ${webhookUrl}`);
  }

  const rawPayload = JSON.stringify(payload);
  const effectiveSecret = secret || action.secret || process.env.TRACKER_WEBHOOK_SECRET;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'SunShade-Tracker-Automation/1.0',
  };

  if (effectiveSecret) {
    const signature = createHmac('sha256', effectiveSecret).update(rawPayload).digest('hex');
    headers['X-Tracker-Signature'] = `sha256=${signature}`;
    headers['X-Hub-Signature-256'] = `sha256=${signature}`;
  }

  return await fetch(webhookUrl, {
    method: 'POST',
    headers,
    body: rawPayload,
    redirect: 'manual', // Prevent SSRF redirection to internal/private services
    signal: AbortSignal.timeout(5000),
  });
}

export interface ExecuteAutomationsOptions {
  tenantId: string;
  projectId: string;
  settings?: ProjectSettings | null;
  items?: WorkItem[];
  itemMutationSnapshots?: Array<{ item: any; prior: any }>;
  actorId?: string | null;
  actorName?: string | null;
  eventType?: string;
  eventPayload?: Record<string, any>;
  event?: string;
  source?: string;
  event_type?: string;
  payload?: Record<string, any>;
  crossProjectDepth?: number;
  transitionDepth?: number;
}

export interface ExecuteAutomationsResult {
  executedRuleIds: string[];
  updatedItems: WorkItem[];
  createdItems: WorkItem[];
}

/**
 * Auto-provisions a Critical bug task card in tracker.work_items for CI test/build failures,
 * with failing stack traces and error logs pre-populated in agent_prompt.
 */
export async function provisionCiFailureBugItem(options: {
  tenantId: string;
  projectId: string;
  settings?: ProjectSettings | null;
  payload: Record<string, any>;
}): Promise<WorkItem | null> {
  const { tenantId, projectId, settings, payload } = options;

  const commitSha = sanitizeLogSecrets(String(payload.commit_sha || '')).slice(0, 64);
  const branch = sanitizeLogSecrets(String(payload.branch || 'main')).slice(0, 128);
  const failedStep = sanitizeLogSecrets(String(payload.failed_step || payload.job || 'Build Step')).slice(0, 200);
  const runId = sanitizeLogSecrets(String(payload.run_id || '')).slice(0, 64);
  const actor = sanitizeLogSecrets(String(payload.actor || 'CI Runner')).slice(0, 128);

  const rawErrorLog = String(payload.error_log || payload.error || '');
  const truncatedErrorLog = rawErrorLog.slice(0, 32000);
  const sanitizedTrace = sanitizeLogSecrets(truncatedErrorLog);

  const shortSha = commitSha ? commitSha.slice(0, 8) : 'unknown';
  const externalRefId = payload.external_ref_id || formatCiBugRefId(commitSha, failedStep);

  const title = `CI Failure: ${failedStep} on ${branch}${commitSha ? ` (${shortSha})` : ''}`;
  const trimmedStack = sanitizedTrace.split('\n').slice(0, 30).join('\n');

  const description = `### Automated CI Failure Report\n> **Step:** \`${failedStep}\`\n> **Branch:** \`${branch}\`\n> **Commit:** \`${commitSha}\`\n> **Run ID:** \`${runId}\`\n> **Actor:** ${actor}\n\n\`\`\`\n${trimmedStack || 'No stack trace captured.'}\n\`\`\``;

  const agentPrompt = synthesizeCiAgentPrompt({
    commitSha: commitSha || 'HEAD',
    jobName: failedStep,
    errorMessage: sanitizedTrace.slice(0, 300),
  }) + (sanitizedTrace ? `\n\n### FAILING TRACE / ERROR LOG\n\`\`\`\n${sanitizedTrace.slice(0, 3000)}\n\`\`\`` : '');

  // Determine item_type from hierarchy
  const hierarchy = settings?.hierarchy || [];
  const bugType = hierarchy.find((h) => h.type === 'bug' || h.type === 'defect')?.type || hierarchy[0]?.type || 'task';

  // Determine default status
  const statuses = settings?.statuses || [];
  const defaultStatus = statuses[0]?.id || 'not_started';

  // Check if item with externalRefId already exists
  let existingItem: any = null;
  if (supabaseAdmin && typeof supabaseAdmin.from === 'function') {
    try {
      const wiTable = supabaseAdmin.from('work_items');
      if (wiTable && typeof wiTable.select === 'function') {
        const { data: found } = await wiTable
          .select('*')
          .eq('project_id', projectId)
          .eq('external_ref_id', externalRefId)
          .maybeSingle();
        existingItem = found;
      }
    } catch {
      existingItem = null;
    }
  }

  const record: any = {
    tenant_id: tenantId,
    project_id: projectId,
    external_ref_id: externalRefId,
    item_type: bugType,
    status: defaultStatus,
    title,
    description,
    order_index: 0,
    metadata: {
      priority: 'Critical',
      severity: 'High',
      agent_prompt: agentPrompt,
      error_log: sanitizedTrace.slice(0, 16000),
      failed_step: failedStep,
      branch,
      commit_sha: commitSha,
      run_id: runId,
      actor,
      source: 'ci_runner',
      auto_generated: true,
      created_by: 'ci_runner',
    },
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  if (existingItem) {
    if (supabaseAdmin && typeof supabaseAdmin.from === 'function') {
      const existingHistory = Array.isArray(existingItem.metadata?.run_history)
        ? existingItem.metadata.run_history
        : existingItem.metadata?.run_id
        ? [
            {
              run_id: existingItem.metadata.run_id,
              commit_sha: existingItem.metadata.commit_sha,
              failed_step: existingItem.metadata.failed_step,
              error_log: existingItem.metadata.error_log ? String(existingItem.metadata.error_log).slice(0, 5000) : '',
              timestamp: existingItem.updated_at || existingItem.created_at,
            },
          ]
        : [];

      const updatedHistory = [
        ...existingHistory,
        {
          run_id: runId,
          commit_sha: commitSha,
          failed_step: failedStep,
          error_log: sanitizedTrace.slice(0, 5000),
          timestamp: new Date().toISOString(),
        },
      ].slice(-10);

      const updatedDescription = `${existingItem.description || ''}\n\n---\n#### Additional CI Run Failure (Run #${runId || 'N/A'})\n> **Step:** \`${failedStep}\` | **Actor:** ${actor} | **Timestamp:** ${new Date().toISOString()}\n\`\`\`\n${trimmedStack || 'No stack trace captured.'}\n\`\`\``;

      const wiTable = supabaseAdmin.from('work_items');
      if (wiTable && typeof wiTable.update === 'function') {
        const { data: updated, error: updateErr } = await wiTable
          .update({
            description: updatedDescription,
            metadata: {
              ...(existingItem.metadata || {}),
              ...record.metadata,
              run_history: updatedHistory,
            },
            updated_at: new Date().toISOString(),
          })
          .eq('id', existingItem.id)
          .select()
          .single();

        if (updateErr) {
          console.error('[ci-provision] Failed to update existing CI failure card:', updateErr);
          return null;
        }
        return updated || null;
      }
      return null;
    }
    return null;
  }

  if (supabaseAdmin && typeof supabaseAdmin.from === 'function') {
    try {
      const wiTable = supabaseAdmin.from('work_items');
      if (wiTable && typeof wiTable.insert === 'function') {
        let { data: inserted, error: insertErr } = await wiTable
          .insert(record)
          .select()
          .single();

        if (insertErr && isMissingSprintIdColumnError(insertErr)) {
          const fallback: Record<string, any> = { ...record };
          delete fallback.sprint_id;
          const retry = await wiTable.insert(fallback).select().single();
          inserted = retry.data;
          insertErr = retry.error;
        }

        if (insertErr) {
          console.error('[ci-provision] Failed to insert CI failure card:', insertErr);
          return null;
        }

        return inserted || null;
      }
      return null;
    } catch (err) {
      console.error('[ci-provision] Exception inserting CI failure card:', err);
      return null;
    }
  }

  return null;
}

/**
 * Evaluates active project automations against newly ingested items or event payloads,
 * executing templates, webhooks, metadata patches, or defect creations accordingly.
 */
export async function executeProjectAutomations(
  options: ExecuteAutomationsOptions
): Promise<ExecuteAutomationsResult | void> {
  const {
    tenantId,
    projectId,
    settings,
    items = [],
    itemMutationSnapshots,
    actorId,
    actorName,
    eventType: explicitEventType,
    eventPayload,
    transitionDepth = 0,
  } = options;
  const result: ExecuteAutomationsResult = {
    executedRuleIds: [],
    updatedItems: [],
    createdItems: [],
  };

  const effectivePayload = options.eventPayload || options.payload || {};
  const effectiveEventType = options.eventType || options.event || options.event_type || 'item_created';
  const effectiveSource = options.source || effectivePayload.source;

  const isCiFailure =
    (effectiveSource === 'ci_runner' || effectivePayload.source === 'ci_runner') &&
    (effectiveEventType === 'webhook_received' || options.event_type === 'build_failed' || effectivePayload.event_type === 'build_failed');

  if (!settings?.automations || !Array.isArray(settings.automations) || settings.automations.length === 0) {
    if (isCiFailure && result.createdItems.length === 0) {
      const spawned = await provisionCiFailureBugItem({
        tenantId,
        projectId,
        settings,
        payload: effectivePayload,
      });
      if (spawned) {
        result.createdItems.push(spawned);
      }
    }
    return result;
  }

  // If items array is empty but an eventPayload is supplied, treat eventPayload as a context item
  const isSyntheticPayloadItem = items.length === 0;
  const targetItems: any[] = items.length > 0 ? items : (effectivePayload ? [effectivePayload] : []);
  if (targetItems.length === 0) {
    if (isCiFailure && result.createdItems.length === 0) {
      const spawned = await provisionCiFailureBugItem({
        tenantId,
        projectId,
        settings,
        payload: effectivePayload,
      });
      if (spawned) {
        result.createdItems.push(spawned);
      }
    }
    return result;
  }

  const pendingWebhooks: Promise<any>[] = [];

  for (let i = 0; i < targetItems.length; i++) {
    const item = targetItems[i];
    const snap = itemMutationSnapshots?.[i];

    let eventType: string = effectiveEventType;
    if (!options.eventType && !options.event && snap) {
      if (!snap.prior) {
        eventType = 'item_created';
      } else if (snap.prior.deleted_at !== null) {
        eventType = 'item_restored';
      } else if (snap.prior.status !== item.status) {
        eventType = 'status_transition';
      } else {
        eventType = 'item_updated';
      }
    }

    const contextItem = {
      source: effectiveSource,
      event_type: options.event_type || effectivePayload.event_type || eventType,
      previous_status: snap?.prior?.status,
      prior_status: snap?.prior?.status,
      ...(effectivePayload || {}),
      ...item,
      settings,
      metadata: {
        ...(effectivePayload?.metadata || {}),
        ...(item?.metadata || {}),
      },
    };

    for (const rule of settings.automations) {
      if (rule.enabled === false) continue;
      if (!matchesTrigger(rule.trigger, contextItem, eventType)) continue;

      // Evaluate rule condition filters if specified
      if (Array.isArray(rule.conditions) && rule.conditions.length > 0) {
        let conditionsPassed = true;
        for (let cIdx = 0; cIdx < rule.conditions.length; cIdx++) {
          const cond = rule.conditions[cIdx];
          const passed = matchesCondition(contextItem, cond);
          if (cIdx === 0) {
            conditionsPassed = passed;
          } else if (cond.logic === 'OR') {
            conditionsPassed = conditionsPassed || passed;
          } else {
            conditionsPassed = conditionsPassed && passed;
          }
        }
        if (!conditionsPassed) continue;
      }

      if (rule.id) {
        result.executedRuleIds.push(rule.id);
      }

      const actionsList: AutomationAction[] = Array.isArray(rule.actions)
        ? rule.actions
        : rule.action
        ? [rule.action]
        : [];

      for (const action of actionsList) {
        try {
          const actionType = action.type;
          const isTemplateAction =
            actionType === 'expand_children_template' ||
            actionType === 'apply_template' ||
            actionType === 'template' ||
            actionType === 'execute_template';

          if (isTemplateAction) {
            const templateId = (action as any).template_id || (action as any).target || (action as any).template;
            let templateItems: ProjectTemplateItem[] | undefined;

            if (settings.templates) {
              if (Array.isArray(settings.templates)) {
                const found = settings.templates.find(
                  (t: any) => t.id === templateId || t.name === templateId
                );
                templateItems = found?.items || found?.actions;
              } else if (typeof settings.templates === 'object') {
                templateItems = settings.templates[templateId];
              }
            }

            if (templateItems && Array.isArray(templateItems) && templateItems.length > 0) {
              const children = await expandTemplate({
                tenantId,
                projectId,
                template: templateItems,
                parentItem: item,
                settings,
                actorId,
                actorName,
              });
              result.createdItems.push(...children);
            }
          } else if (actionType === 'patch_metadata' || actionType === 'patch_item') {
            const metaSource = (action as any).metadata || (action as any).fields || {};
            const patchedFields: Record<string, any> = {};

            for (const [k, v] of Object.entries(metaSource)) {
              patchedFields[k] = typeof v === 'string' ? interpolate(v, contextItem) : v;
            }

            if (eventPayload?.deployment_url && patchedFields.deployment_url === undefined) {
              patchedFields.deployment_url = eventPayload.deployment_url;
            }
            if (eventPayload?.deployment_status && patchedFields.deployment_status === undefined) {
              patchedFields.deployment_status = eventPayload.deployment_status;
            }

            let baseMetadata: Record<string, any> = { ...(item.metadata || {}) };
            if (
              isSyntheticPayloadItem &&
              item.id &&
              supabaseAdmin &&
              typeof supabaseAdmin.from === 'function'
            ) {
              let existingQuery: any = supabaseAdmin
                .from('work_items')
                .select('metadata')
                .eq('id', item.id);
              if (tenantId && typeof existingQuery?.eq === 'function') {
                existingQuery = existingQuery.eq('tenant_id', tenantId);
              }
              if (projectId && typeof existingQuery?.eq === 'function') {
                existingQuery = existingQuery.eq('project_id', projectId);
              }
              if (typeof existingQuery?.is === 'function') {
                existingQuery = existingQuery.is('deleted_at', null);
              }
              if (typeof existingQuery?.maybeSingle === 'function') {
                const { data: existingRow, error: existingErr } = await existingQuery.maybeSingle();
                if (existingErr) {
                  console.error(
                    '[tracker:automation] Failed to read persisted metadata before patch:',
                    rule.name || rule.id,
                    existingErr
                  );
                  continue;
                }
                if (existingRow && typeof existingRow.metadata === 'object' && existingRow.metadata !== null) {
                  baseMetadata = { ...existingRow.metadata };
                } else {
                  baseMetadata = {};
                }
              }
            }

            const nextMetadata = { ...baseMetadata, ...patchedFields };
            if (typeof patchedFields.approval_badge === 'string' && patchedFields.approval_badge.trim()) {
              const badge = patchedFields.approval_badge.trim();
              const existingBadges = Array.isArray(item.metadata?.approval_badges)
                ? [...item.metadata.approval_badges]
                : [];
              if (!existingBadges.includes(badge)) {
                existingBadges.push(badge);
              }
              nextMetadata.approval_badges = existingBadges;
            }
            item.metadata = nextMetadata;
            contextItem.metadata = nextMetadata;

            if (item.id && supabaseAdmin && typeof supabaseAdmin.from === 'function') {
              let updateBuilder: any = supabaseAdmin
                .from('work_items')
                .update({
                  metadata: nextMetadata,
                  updated_at: new Date().toISOString(),
                });

              if (typeof updateBuilder?.eq === 'function') {
                updateBuilder = updateBuilder.eq('id', item.id);
              }
              if (tenantId && typeof updateBuilder?.eq === 'function') {
                updateBuilder = updateBuilder.eq('tenant_id', tenantId);
              }
              if (projectId && typeof updateBuilder?.eq === 'function') {
                updateBuilder = updateBuilder.eq('project_id', projectId);
              }

              await updateBuilder;
            }

            if (!result.updatedItems.some((u) => u.id === item.id)) {
              result.updatedItems.push(item);
            }
          } else if (actionType === 'create_item' || actionType === 'create_bug' || actionType === 'create_defect') {
            const targetType = (action as any).item_type || 'bug';
            const targetStatus = (action as any).status || resolveDefaultChildStatus(settings);
            const targetPriority = (action as any).priority || eventPayload?.priority || 'Critical';
            const title = interpolate((action as any).title || eventPayload?.title || 'Automated Defect Card', contextItem);
            const description = interpolate((action as any).description || eventPayload?.description || '', contextItem);

            const itemMetadata: Record<string, any> = {
              ...(eventPayload?.metadata || {}),
              ...((action as any).metadata || {}),
              priority: targetPriority,
            };

            for (const [k, v] of Object.entries(itemMetadata)) {
              if (typeof v === 'string') {
                itemMetadata[k] = interpolate(v, contextItem);
              }
            }

            const externalRefId = (action as any).external_ref_id
              ? interpolate((action as any).external_ref_id, contextItem).trim()
              : eventPayload?.external_ref_id || null;

            // Deduplicate recurring alerts/items by (project_id, external_ref_id, deleted_at IS NULL)
            let existingItem: any = null;
            if (externalRefId && supabaseAdmin && typeof supabaseAdmin.from === 'function') {
              try {
                let findQuery: any = supabaseAdmin
                  .from('work_items')
                  .select('*')
                  .eq('project_id', projectId)
                  .eq('external_ref_id', externalRefId);
                if (tenantId && typeof findQuery?.eq === 'function') {
                  findQuery = findQuery.eq('tenant_id', tenantId);
                }
                if (typeof findQuery?.is === 'function') {
                  findQuery = findQuery.is('deleted_at', null);
                }
                if (typeof findQuery?.maybeSingle === 'function') {
                  const { data: found, error: findErr } = await findQuery.maybeSingle();
                  if (!findErr && found) {
                    existingItem = found;
                  }
                }
              } catch {
                existingItem = null;
              }
            }

            if (existingItem) {
              const nowIso = new Date().toISOString();
              const nextMeta = {
                ...(existingItem.metadata || {}),
                ...itemMetadata,
                occurrence_count: Number(existingItem.metadata?.occurrence_count || 1) + 1,
                last_seen_at: nowIso,
              };
              const nextDesc = description || existingItem.description;
              let updateBuilder: any = supabaseAdmin
                .from('work_items')
                .update({
                  description: nextDesc,
                  metadata: nextMeta,
                  updated_at: nowIso,
                });
              if (typeof updateBuilder?.eq === 'function') {
                updateBuilder = updateBuilder.eq('id', existingItem.id);
              }
              if (tenantId && typeof updateBuilder?.eq === 'function') {
                updateBuilder = updateBuilder.eq('tenant_id', tenantId);
              }
              if (typeof updateBuilder?.select === 'function') {
                const { data: updatedRow, error: upErr } = await updateBuilder.select().single();
                if (upErr) {
                  console.error(
                    '[tracker:automation] Failed to update existing item in rule:',
                    rule.name || rule.id,
                    upErr
                  );
                } else {
                  result.updatedItems.push(
                    (updatedRow || { ...existingItem, description: nextDesc, metadata: nextMeta }) as WorkItem
                  );
                }
              } else {
                await updateBuilder;
                result.updatedItems.push({
                  ...existingItem,
                  description: nextDesc,
                  metadata: nextMeta,
                } as WorkItem);
              }
              continue;
            }

            const newItemRecord = {
              tenant_id: tenantId,
              project_id: projectId,
              parent_id: (action as any).parent_id || eventPayload?.parent_id || null,
              external_ref_id: externalRefId,
              item_type: targetType,
              status: targetStatus,
              title,
              description,
              order_index: (action as any).order_index ?? 1000.0,
              sprint_id: eventPayload?.sprint_id || null,
              metadata: itemMetadata,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            };

            let inserted: any = null;
            if (supabaseAdmin && typeof supabaseAdmin.from === 'function') {
              let { data: insertedData, error: insertErr } = await supabaseAdmin
                .from('work_items')
                .insert(newItemRecord)
                .select()
                .single();

              if (insertErr && isMissingSprintIdColumnError(insertErr)) {
                const fallback: Record<string, any> = { ...newItemRecord };
                delete fallback.sprint_id;
                const retry = await supabaseAdmin.from('work_items').insert(fallback).select().single();
                insertedData = retry.data;
                insertErr = retry.error;
              }

              if (insertErr) {
                console.error(`[tracker:automation] Failed to create item in rule "${rule.name || rule.id}":`, insertErr);
              } else if (insertedData) {
                inserted = insertedData;
              }
            } else {
              inserted = newItemRecord;
            }

            if (inserted) {
              result.createdItems.push(inserted as WorkItem);
            }
          } else if (actionType === 'dispatch_webhook') {
            const webhookAction = action as DispatchWebhookAction;
            let parentContext: any = null;

            if (webhookAction.include_parent_context && item.parent_id) {
              try {
                const { data: parentData } = await supabaseAdmin
                  .from('work_items')
                  .select('*')
                  .eq('id', item.parent_id)
                  .single();
                parentContext = parentData ? sanitizeItemForWebhook(parentData) : null;
              } catch {
                // Ignore failure to fetch parent context
              }
            }

            const payload = {
              event: rule.trigger.event || eventType,
              item: sanitizeItemForWebhook(item),
              parent: parentContext,
              timestamp: new Date().toISOString(),
            };

            pendingWebhooks.push(
              dispatchWebhook(webhookAction, payload, webhookAction.secret).catch((actionErr) => {
                console.error(`[tracker:automation] Webhook dispatch error in rule "${rule.name || rule.id}":`, actionErr);
              })
            );
          } else if (actionType === 'calculate_calendar_slot' || actionType === 'calculate_cadence') {
            const cadenceDays = Math.max(1, Number((action as any).cadence_days) || 7);
            const targetWeekday = (action as any).weekday || 'Monday';
            const targetUtcTime = (action as any).utc_time || '14:00';
            const collisionStatuses = Array.isArray((action as any).collision_statuses)
              ? (action as any).collision_statuses
              : ['in_progress', 'in_review'];

            // Compute concrete next scheduled calendar slot date
            const weekdayMap: Record<string, number> = {
              sunday: 0,
              monday: 1,
              tuesday: 2,
              wednesday: 3,
              thursday: 4,
              friday: 5,
              saturday: 6,
            };
            const targetDayNum = weekdayMap[targetWeekday.toLowerCase()] ?? 1;

            const now = new Date();
            const [hours, minutes] = targetUtcTime.split(':').map((s: string) => parseInt(s, 10) || 0);

            // Fetch existing scheduled slots in the project first (excluding soft-deleted rows)
            let existingSlots: any[] = [];
            if (projectId && supabaseAdmin && typeof supabaseAdmin.from === 'function') {
              try {
                let slotQuery: any = supabaseAdmin
                  .from('work_items')
                  .select('id, metadata, status, deleted_at')
                  .eq('project_id', projectId);
                if (typeof slotQuery?.is === 'function') {
                  slotQuery = slotQuery.is('deleted_at', null);
                }
                if (item.id && typeof slotQuery?.neq === 'function') {
                  slotQuery = slotQuery.neq('id', item.id);
                }

                const { data } = await slotQuery;
                existingSlots = (data || []).filter((s: any) => !s.deleted_at);
              } catch {
                existingSlots = [];
              }
            }

            // Associate scheduled items with this specific cadence/rule (Comment #4)
            const matchingRuleSlots = existingSlots.filter((s: any) => {
              const meta = s.metadata || {};
              if (rule.id && meta.cadence_rule_id) {
                return meta.cadence_rule_id === rule.id;
              }
              if (meta.scheduled_weekday) {
                return String(meta.scheduled_weekday).toLowerCase() === targetWeekday.toLowerCase();
              }
              return true;
            });

            // Find latest scheduled slot date strictly among this rule's previous occurrences
            const existingScheduledDates = matchingRuleSlots
              .map((s: any) => s.metadata?.scheduled_slot_date)
              .filter(Boolean)
              .map((d: string) => new Date(d).getTime())
              .filter((ts: number) => !isNaN(ts))
              .sort((a: number, b: number) => b - a);

            const latestScheduledMs = existingScheduledDates.length > 0 ? existingScheduledDates[0] : null;

            // Helper to advance date by minimum days and strictly restore targetWeekday (Comment #3)
            const advanceAndAlignWeekday = (date: Date, minDays: number) => {
              date.setUTCDate(date.getUTCDate() + minDays);
              const dayDiff = (targetDayNum - date.getUTCDay() + 7) % 7;
              if (dayDiff > 0) {
                date.setUTCDate(date.getUTCDate() + dayDiff);
              }
            };

            let candidateDate: Date;
            if (latestScheduledMs !== null) {
              const baseDate = new Date(latestScheduledMs);
              baseDate.setUTCHours(hours, minutes, 0, 0);
              advanceAndAlignWeekday(baseDate, cadenceDays);
              candidateDate = baseDate;
            } else {
              candidateDate = new Date(Date.UTC(
                now.getUTCFullYear(),
                now.getUTCMonth(),
                now.getUTCDate(),
                hours,
                minutes,
                0,
                0
              ));
              let daysToAdd = (targetDayNum - candidateDate.getUTCDay() + 7) % 7;
              if (daysToAdd === 0 && candidateDate.getTime() <= now.getTime()) {
                daysToAdd = 7;
              }
              candidateDate.setUTCDate(candidateDate.getUTCDate() + daysToAdd);
            }

            // Advance candidateDate if overdue while strictly preserving targetWeekday
            while (candidateDate.getTime() <= now.getTime()) {
              advanceAndAlignWeekday(candidateDate, Math.max(cadenceDays, 7));
            }

            // Resolve collisions against tasks with collisionStatuses while strictly preserving targetWeekday
            let maxAttempts = 52;
            while (
              maxAttempts > 0 &&
              existingSlots.some(
                (s: any) =>
                  collisionStatuses.includes(s.status) &&
                  s.metadata?.scheduled_slot_date === candidateDate.toISOString()
              )
            ) {
              advanceAndAlignWeekday(candidateDate, cadenceDays);
              maxAttempts--;
            }

            const scheduledSlotDate = candidateDate.toISOString();
            const hasCollision = existingSlots.some(
              (s: any) =>
                collisionStatuses.includes(s.status) &&
                s.metadata?.scheduled_slot_date === scheduledSlotDate
            );

            const patchedFields: Record<string, any> = {
              cadence_rule_id: rule.id || null,
              cadence_days: cadenceDays,
              scheduled_weekday: targetWeekday,
              scheduled_utc_time: targetUtcTime,
              scheduled_slot_date: scheduledSlotDate,
              collision_statuses: collisionStatuses,
              has_collision: hasCollision,
              calculated_at: new Date().toISOString(),
            };

            const rawOutputField =
              typeof (action as any).output_field === 'string'
                ? interpolate((action as any).output_field, contextItem).trim()
                : '';
            if (rawOutputField && rawOutputField !== 'scheduled_slot_date') {
              patchedFields[rawOutputField] = scheduledSlotDate;
            }

            let baseMetadata: Record<string, any> = { ...(item.metadata || {}) };
            if (
              isSyntheticPayloadItem &&
              item.id &&
              supabaseAdmin &&
              typeof supabaseAdmin.from === 'function'
            ) {
              let existingQuery: any = supabaseAdmin
                .from('work_items')
                .select('metadata')
                .eq('id', item.id);
              if (tenantId && typeof existingQuery?.eq === 'function') {
                existingQuery = existingQuery.eq('tenant_id', tenantId);
              }
              if (projectId && typeof existingQuery?.eq === 'function') {
                existingQuery = existingQuery.eq('project_id', projectId);
              }
              if (typeof existingQuery?.is === 'function') {
                existingQuery = existingQuery.is('deleted_at', null);
              }
              if (typeof existingQuery?.maybeSingle === 'function') {
                const { data: existingRow, error: existingErr } = await existingQuery.maybeSingle();
                if (existingErr) {
                  console.error(
                    '[tracker:automation] Failed to read persisted metadata before patch:',
                    rule.name || rule.id,
                    existingErr
                  );
                  continue;
                }
                if (existingRow && typeof existingRow.metadata === 'object' && existingRow.metadata !== null) {
                  baseMetadata = { ...existingRow.metadata };
                } else {
                  baseMetadata = {};
                }
              }
            }

            const nextMetadata = { ...baseMetadata, ...patchedFields };
            item.metadata = nextMetadata;
            contextItem.metadata = nextMetadata;

            if (item.id && supabaseAdmin && typeof supabaseAdmin.from === 'function') {
              let updateBuilder: any = supabaseAdmin
                .from('work_items')
                .update({
                  metadata: nextMetadata,
                  updated_at: new Date().toISOString(),
                });

              if (typeof updateBuilder?.eq === 'function') {
                updateBuilder = updateBuilder.eq('id', item.id);
              }
              if (tenantId && typeof updateBuilder?.eq === 'function') {
                updateBuilder = updateBuilder.eq('tenant_id', tenantId);
              }
              if (projectId && typeof updateBuilder?.eq === 'function') {
                updateBuilder = updateBuilder.eq('project_id', projectId);
              }

              await updateBuilder;
            }

            if (!result.updatedItems.some((u) => u.id === item.id)) {
              result.updatedItems.push(item);
            }
          } else if (actionType === 'emit_cross_project_event') {
            const targetProjectSlug = String((action as any).target_project_slug || '').trim();
            const emittedEvent = String((action as any).event || '').trim();
            if (!targetProjectSlug || !emittedEvent) continue;

            const { emitCrossProjectEvent } = await import('@/lib/automation/crossProjectBus');
            const busResult = await emitCrossProjectEvent({
              tenantId,
              sourceProjectId: projectId,
              targetProjectSlug,
              event: emittedEvent,
              payload: (action as any).payload || {},
              contextItem,
              actorId,
              actorName,
              depth: options.crossProjectDepth ?? 0,
              interpolateFn: interpolate,
              executeAutomationsFn: executeProjectAutomations,
            });

            if (busResult.dispatched) {
              result.createdItems.push(...busResult.createdItems);
              for (const u of busResult.updatedItems) {
                if (!result.updatedItems.some((ex) => ex.id === u.id)) {
                  result.updatedItems.push(u);
                }
              }
            } else if (busResult.error) {
              console.warn(
                `[tracker:automation] Cross-project event skipped in rule "${rule.name || rule.id}": ${busResult.error}`
              );
            }
          } else if (actionType === 'transition_status') {
            const rawTarget = String((action as any).status || '').trim();
            const interpolatedStatus = interpolate(rawTarget, contextItem).trim();
            let nextStatus: string | null = interpolatedStatus || null;
            const configuredStatuses = Array.isArray(settings?.statuses) ? settings.statuses : [];

            if (!nextStatus) {
              if (rawTarget.includes('staging_status')) {
                nextStatus = resolveWorkflowStatus(settings, 'staging_status');
              } else if (rawTarget.includes('review_status')) {
                nextStatus = resolveWorkflowStatus(settings, 'review_status');
              } else if (rawTarget.includes('blocked_status')) {
                nextStatus = resolveWorkflowStatus(settings, 'blocked_status');
              }
            }

            if (configuredStatuses.length > 0 && nextStatus) {
              const exists = configuredStatuses.some((s) => s?.id === nextStatus);
              if (!exists) {
                if (rawTarget.includes('staging_status')) {
                  nextStatus = resolveWorkflowStatus(settings, 'staging_status');
                } else if (rawTarget.includes('review_status')) {
                  nextStatus = resolveWorkflowStatus(settings, 'review_status');
                } else if (rawTarget.includes('blocked_status')) {
                  nextStatus = resolveWorkflowStatus(settings, 'blocked_status');
                } else {
                  nextStatus = null;
                }
              }
            }
            if (
              !nextStatus ||
              (configuredStatuses.length > 0 && !configuredStatuses.some((s) => s?.id === nextStatus))
            ) {
              console.warn(
                '[tracker:automation] Skipping transition_status because resolved status is not configured in project settings:',
                rule.name || rule.id,
                interpolatedStatus || rawTarget
              );
              continue;
            }

            const priorStatus = item.status;
            if (nextStatus !== priorStatus) {
              const guardResult = evaluateTransitionGuards(item, nextStatus, settings);
              if (!guardResult.allowed) {
                console.warn(
                  '[tracker:automation] Skipping transition_status blocked by project transition guard:',
                  rule.name || rule.id,
                  guardResult.violations.join('; ')
                );
                continue;
              }

              const priorSnapshot = {
                ...item,
                metadata: { ...(item.metadata || {}) },
              };

              if (item.id && supabaseAdmin && typeof supabaseAdmin.from === 'function') {
                let updateBuilder: any = supabaseAdmin
                  .from('work_items')
                  .update({
                    status: nextStatus,
                    updated_at: new Date().toISOString(),
                  });

                if (typeof updateBuilder?.eq === 'function') {
                  updateBuilder = updateBuilder.eq('id', item.id);
                }
                if (tenantId && typeof updateBuilder?.eq === 'function') {
                  updateBuilder = updateBuilder.eq('tenant_id', tenantId);
                }
                if (projectId && typeof updateBuilder?.eq === 'function') {
                  updateBuilder = updateBuilder.eq('project_id', projectId);
                }

                const { error: statusErr } = await updateBuilder;
                if (statusErr) {
                  console.error(
                    '[tracker:automation] Failed to transition status in rule:',
                    rule.name || rule.id,
                    statusErr
                  );
                  continue;
                }
              }

              item.status = nextStatus;
              contextItem.status = nextStatus;
              if (item.id) {
                await recordBulkAuditLogs([
                  {
                    tenant_id: tenantId,
                    project_id: projectId,
                    item_id: item.id,
                    actor_id: actorId || null,
                    actor_name: actorName || 'GitHub Automation',
                    action: 'update',
                    changed_fields: {
                      status: { before: priorStatus, after: nextStatus },
                    },
                  },
                ]).catch(() => {});
              }

              const sideEffects = await executeNonBlockingCompletionSideEffects({
                supabaseClient: supabaseAdmin,
                tenantId,
                priorItem: priorSnapshot,
                updatedItem: item,
                projectSettings: settings,
              });
              if (sideEffects?.item?.metadata && sideEffects.item.metadata !== item.metadata) {
                item.metadata = sideEffects.item.metadata;
                contextItem.metadata = sideEffects.item.metadata;
              }

              if (!result.updatedItems.some((u) => u.id === item.id)) {
                result.updatedItems.push(item);
              }

              if (transitionDepth < MAX_TRANSITION_DEPTH && settings?.automations?.length) {
                const followUp = await executeProjectAutomations({
                  tenantId,
                  projectId,
                  settings,
                  items: [item],
                  itemMutationSnapshots: [{ item, prior: priorSnapshot }],
                  eventType: 'status_transition',
                  actorId,
                  actorName,
                  transitionDepth: transitionDepth + 1,
                });
                if (followUp) {
                  for (const ruleId of followUp.executedRuleIds || []) {
                    if (!result.executedRuleIds.includes(ruleId)) {
                      result.executedRuleIds.push(ruleId);
                    }
                  }
                  for (const u of followUp.updatedItems || []) {
                    if (!result.updatedItems.some((existing) => existing.id === u.id)) {
                      result.updatedItems.push(u);
                    }
                  }
                  result.createdItems.push(...(followUp.createdItems || []));
                }
              }
            }
          } else if (actionType === 'add_comment') {
            const rawContent = String((action as any).content || '').trim();
            const content = interpolate(rawContent, contextItem).trim();
            if (!content || !item.id) continue;

            if (
              (item.tenant_id && tenantId && item.tenant_id !== tenantId) ||
              (item.project_id && projectId && item.project_id !== projectId)
            ) {
              console.warn(
                '[tracker:automation] Skipping add_comment for out-of-scope item:',
                rule.name || rule.id,
                item.id
              );
              continue;
            }

            if (supabaseAdmin && typeof supabaseAdmin.from === 'function') {
              // When the item originates from a synthetic event payload (e.g. a routed cross-project
              // event that matched no destination row), verify it belongs to this tenant and project
              // before inserting a comment.
              if (isSyntheticPayloadItem) {
                let targetQuery: any = supabaseAdmin
                  .from('work_items')
                  .select('id')
                  .eq('id', item.id);
                if (tenantId && typeof targetQuery?.eq === 'function') {
                  targetQuery = targetQuery.eq('tenant_id', tenantId);
                }
                if (projectId && typeof targetQuery?.eq === 'function') {
                  targetQuery = targetQuery.eq('project_id', projectId);
                }
                if (typeof targetQuery?.is === 'function') {
                  targetQuery = targetQuery.is('deleted_at', null);
                }
                if (typeof targetQuery?.maybeSingle !== 'function') {
                  continue;
                }
                const { data: targetRow, error: targetErr } = await targetQuery.maybeSingle();
                if (targetErr || !targetRow) {
                  console.warn(
                    '[tracker:automation] Skipping add_comment because target item was not found in workspace/project scope:',
                    rule.name || rule.id,
                    item.id
                  );
                  continue;
                }
              }

              const { error: commentErr } = await supabaseAdmin
                .from('work_item_comments')
                .insert({
                  item_id: item.id,
                  author_id: actorId || null,
                  author_name: actorName || 'GitHub Automation',
                  content,
                });
              if (commentErr) {
                console.error(
                  '[tracker:automation] Failed to insert comment in rule:',
                  rule.name || rule.id,
                  commentErr
                );
              }
            }
          }
        } catch (actionErr) {
          console.error('[tracker:automation] Error executing action in rule:', rule.name || rule.id, actionErr);
        }
      }
    }
  }

  // Await concurrent webhook deliveries so batches do not accumulate sequential 5s timeouts
  if (pendingWebhooks.length > 0) {
    await Promise.allSettled(pendingWebhooks);
  }

  // Auto-provision CI failure bug card if not already created by a matching project automation rule
  const hasCiBugItem = result.createdItems.some(
    (item) => item?.metadata?.source === 'ci_runner' || item?.metadata?.auto_generated
  );
  if (isCiFailure && !hasCiBugItem) {
    const spawned = await provisionCiFailureBugItem({
      tenantId,
      projectId,
      settings,
      payload: effectivePayload,
    });
    if (spawned) {
      result.createdItems.push(spawned);
    }
  }

  return result;
}

export interface TriggerAutomationEventOptions {
  tenantId: string;
  projectId: string;
  settings?: ProjectSettings | null;
  event: string;
  payload?: Record<string, any>;
  matchedItems?: WorkItem[];
  actorId?: string | null;
  actorName?: string | null;
  skipDefaultObservabilityTriage?: boolean;
  skipDefaultGithubAutomations?: boolean;
}

export interface TriggerAutomationEventResult {
  success: boolean;
  event: string;
  matchedItems: WorkItem[];
  updatedItems: WorkItem[];
  createdItems: WorkItem[];
  executedRules: string[];
}

/**
 * Triggers a custom automation event (e.g. deployment_completed, observability_alert)
 * against project automations. If no custom rule consumes the event, default platform rules
 * execute (patching deployment preview URLs or auto-spawning defect cards under triage epic).
 */
export async function triggerAutomationEvent(
  options: TriggerAutomationEventOptions
): Promise<TriggerAutomationEventResult> {
  const { tenantId, projectId, event, payload = {}, matchedItems = [], actorId, actorName } = options;

  let effectiveSettings: ProjectSettings = options.settings as ProjectSettings;
  if (!effectiveSettings && supabaseAdmin && typeof supabaseAdmin.from === 'function') {
    try {
      const { data: proj } = await supabaseAdmin
        .from('projects')
        .select('id, settings')
        .eq('id', projectId)
        .maybeSingle();
      effectiveSettings = (proj?.settings || {}) as ProjectSettings;
    } catch {
      effectiveSettings = {} as ProjectSettings;
    }
  }
  if (!effectiveSettings) {
    effectiveSettings = {} as ProjectSettings;
  }

  // Apply declarative default GitHub PR reconciliation rules when no custom rule handles github_pr_updated
  const hasCustomGithubRule =
    Array.isArray(effectiveSettings.automations) &&
    effectiveSettings.automations.some(
      (r) =>
        r &&
        r.enabled !== false &&
        (r.trigger?.event === 'github_pr_updated' || r.trigger?.type === 'github_pr_updated')
    );

  const settingsForExecution: ProjectSettings =
    event === 'github_pr_updated' &&
    !options.skipDefaultGithubAutomations &&
    !hasCustomGithubRule &&
    effectiveSettings.workflow?.disable_default_github_automations !== true
      ? {
          ...effectiveSettings,
          automations: [
            ...(Array.isArray(effectiveSettings.automations) ? effectiveSettings.automations : []),
            ...DEFAULT_GITHUB_AUTOMATIONS,
          ],
        }
      : effectiveSettings;

  const result = await executeProjectAutomations({
    tenantId,
    projectId,
    settings: settingsForExecution,
    items: matchedItems,
    eventType: event,
    eventPayload: payload,
    actorId,
    actorName,
  });

  const updatedItems = [...(result?.updatedItems || [])];
  const createdItems = [...(result?.createdItems || [])];

  // 1. Platform automation rule for deployment_completed:
  // Ensures metadata.deployment_url, deployment_status, deployment_environment, and deployed_at are set on all matched items
  if (event === 'deployment_completed' && matchedItems.length > 0) {
    const deploymentUrl = payload.deployment_url || payload.url;
    const deploymentStatus = payload.deployment_status || payload.status || 'succeeded';
    const environment = payload.environment || payload.target || 'preview';

    for (const item of matchedItems) {
      const nextMeta = {
        ...(item.metadata || {}),
        deployment_url: deploymentUrl || item.metadata?.deployment_url,
        deployment_status: deploymentStatus || item.metadata?.deployment_status || 'succeeded',
        deployment_environment: environment || item.metadata?.deployment_environment || 'preview',
        deployed_at: payload.deployed_at || new Date().toISOString(),
      };
      item.metadata = nextMeta;

      if (item.id && supabaseAdmin && typeof supabaseAdmin.from === 'function') {
        await supabaseAdmin
          .from('work_items')
          .update({
            metadata: nextMeta,
            updated_at: new Date().toISOString(),
          })
          .eq('id', item.id);
      }

      if (!updatedItems.some((u) => u.id === item.id)) {
        updatedItems.push(item);
      }
    }
  }

  // 2. Default platform automation rule for observability_alert:
  // If no custom rule created a defect item and caller did not already attribute a regression defect,
  // auto-spawns an incident bug card under the triage epic
  if (
    event === 'observability_alert' &&
    createdItems.length === 0 &&
    !options.skipDefaultObservabilityTriage
  ) {
    const source = payload.source || 'observability';
    const errorSignature = payload.error_signature || payload.incident_id || payload.id || 'ANOMALY';
    const externalRefId = payload.external_ref_id || `BUG-${String(source).toUpperCase().replace(/[^A-Z0-9]/g, '')}-${String(errorSignature).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24)}`;

    let triageEpicId: string | null = payload.parent_id || null;
    let activeSprintId: string | null = payload.sprint_id || null;
    let activeSprintName: string | null = payload.sprint_name || null;

    // Resolve active sprint if not passed
    if (!activeSprintId && supabaseAdmin && typeof supabaseAdmin.from === 'function') {
      try {
        let sprintQuery: any = supabaseAdmin
          .from('sprints')
          .select('id, name, status, is_active')
          .eq('project_id', projectId);

        if (typeof sprintQuery.is === 'function') {
          sprintQuery = sprintQuery.is('deleted_at', null);
        }

        const { data: dbSprints } = await sprintQuery;
        const activeDb = (dbSprints || []).find((s: any) => s.is_active === true || String(s.status).toLowerCase() === 'active');
        if (activeDb) {
          activeSprintId = activeDb.id;
          activeSprintName = activeDb.name;
        }
      } catch {
        // Fallback to project settings sprint_settings
      }

      if (!activeSprintId && effectiveSettings.sprint_settings?.sprints) {
        const activeDef = effectiveSettings.sprint_settings.sprints.find((s: any) => s.is_current === true || String(s.status).toLowerCase() === 'active');
        if (activeDef) {
          activeSprintId = activeDef.id || null;
          activeSprintName = activeDef.name || null;
        }
      }
    }

    // Defend against Issue #6 (ANALYSIS_0001): Only assign relational sprint_id if valid UUID
    const relationalSprintId = activeSprintId && isUuid(activeSprintId) ? activeSprintId : null;

    // Resolve triage epic if not passed
    if (!triageEpicId && supabaseAdmin && typeof supabaseAdmin.from === 'function') {
      try {
        const { data: epics } = await supabaseAdmin
          .from('work_items')
          .select('id, external_ref_id, title')
          .eq('project_id', projectId)
          .eq('item_type', 'epic');

        const foundEpic = (epics || []).find((e: any) =>
          String(e.external_ref_id || '').toUpperCase().includes('TRIAGE') ||
          String(e.title || '').toLowerCase().includes('triage')
        );

        if (foundEpic) {
          triageEpicId = foundEpic.id;
        } else {
          // Auto-create triage epic
          const { data: newEpic } = await supabaseAdmin
            .from('work_items')
            .insert({
              tenant_id: tenantId,
              project_id: projectId,
              external_ref_id: 'EPIC-TRIAGE',
              item_type: 'epic',
              status: 'in_progress',
              title: 'Production Incident Triage',
              description: 'Epic grouping incoming production incidents and observability anomalies.',
              order_index: 0,
              metadata: { priority: 'Critical' },
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            })
            .select()
            .single();

          if (newEpic) {
            triageEpicId = newEpic.id;
          }
        }
      } catch {
        // Continue with null triageEpicId if lookup fails
      }
    }

    // Check if an item with externalRefId already exists
    let existingItem: any = null;
    if (supabaseAdmin && typeof supabaseAdmin.from === 'function') {
      try {
        const { data: found } = await supabaseAdmin
          .from('work_items')
          .select('*')
          .eq('project_id', projectId)
          .eq('external_ref_id', externalRefId)
          .maybeSingle();
        existingItem = found;
      } catch {
        existingItem = null;
      }
    }

    if (existingItem) {
      const occurrenceCount = (existingItem.metadata?.occurrence_count || 1) + 1;
      const updatedMeta = {
        ...(existingItem.metadata || {}),
        ...(payload.metadata || {}),
        occurrence_count: occurrenceCount,
        last_seen_at: new Date().toISOString(),
      };

      // Defend against Issue #10 (ANALYSIS_0005): Update incident description with latest logs & stack trace
      const updatedDesc = payload.description || existingItem.description;

      if (supabaseAdmin && typeof supabaseAdmin.from === 'function') {
        const { data: updated } = await supabaseAdmin
          .from('work_items')
          .update({
            description: updatedDesc,
            metadata: updatedMeta,
            updated_at: new Date().toISOString(),
          })
          .eq('id', existingItem.id)
          .select()
          .single();
        updatedItems.push(updated || { ...existingItem, description: updatedDesc, metadata: updatedMeta });
      } else {
        existingItem.description = updatedDesc;
        existingItem.metadata = updatedMeta;
        updatedItems.push(existingItem);
      }
    } else {
      const bugPayload = {
        tenant_id: tenantId,
        project_id: projectId,
        parent_id: triageEpicId,
        external_ref_id: externalRefId,
        item_type: 'bug',
        status: 'not_started',
        title: payload.title || `Production Incident: ${payload.service || 'System'} anomaly`,
        description: payload.description || 'Observability alert reported.',
        order_index: 1000.0,
        sprint_id: relationalSprintId,
        metadata: {
          ...(payload.metadata || {}),
          priority: 'Critical',
          severity: 'Critical',
          observability_source: source,
          service_name: payload.service || payload.service_name || 'unknown',
          error_signature: errorSignature,
          sprint: activeSprintName || undefined,
          sprint_id: activeSprintId || undefined,
          reported_at: payload.reported_at || new Date().toISOString(),
          occurrence_count: 1,
        },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

      let insertedBug: any = null;
      if (supabaseAdmin && typeof supabaseAdmin.from === 'function') {
        let { data: inserted, error: insertErr } = await supabaseAdmin
          .from('work_items')
          .insert(bugPayload)
          .select()
          .single();

        if (insertErr && isMissingSprintIdColumnError(insertErr)) {
          const fallback: Record<string, any> = { ...bugPayload };
          delete fallback.sprint_id;
          const retry = await supabaseAdmin.from('work_items').insert(fallback).select().single();
          inserted = retry.data;
          insertErr = retry.error;
        }

        if (insertErr) {
          console.error('[tracker:automation] Failed to insert incident bug:', insertErr);
        } else if (inserted) {
          insertedBug = inserted;
        }
      } else {
        insertedBug = bugPayload;
      }

      if (insertedBug) {
        createdItems.push(insertedBug as WorkItem);
      }
    }
  }

  return {
    success: true,
    event,
    matchedItems,
    updatedItems,
    createdItems,
    executedRules: result?.executedRuleIds || [],
  };
}
