import { supabaseAdmin } from '@/lib/db';
import { recordBulkAuditLogs } from '@/lib/audit-log';
import { isUuid, isMissingSprintIdColumnError } from '@/lib/bulk-items';
import { isAllowedChildType, resolveDefaultChildType } from '@/lib/automation-engine';
import { fetchAllRows } from '@/lib/services/postgrest-pagination';
import {
  buildIncidentDescription,
  type ExtractedObservabilityAlert,
} from '@/lib/webhooks/observability';
import type { ProjectSettings, WorkItem } from '@/types/tracker';

export interface AttributeIncidentOptions {
  tenantId: string;
  projectId?: string | null;
  projectSettings?: ProjectSettings | null;
  alert: ExtractedObservabilityAlert;
  rollbackWindowMinutes?: number;
}

export interface AttributeIncidentResult {
  attributed: boolean;
  releaseSha: string | null;
  deploymentId: string | null;
  matchedItems: WorkItem[];
  createdDefects: WorkItem[];
  flaggedSprintIds: string[];
}

const HEX_SHA_REGEX = /\b([0-9a-f]{7,40})\b/i;

/**
 * Extracts a normalized lowercase 7–40 hex commit SHA from raw SHA strings or release tags
 * (e.g. `sunshade-tracker@a1b2c3d4`, `v1.2.3+deadbeef1234`, or `deadbeef`).
 */
export function normalizeReleaseSha(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Prefer suffix after '@' or '+' (common Sentry/semver release formats)
  const sepParts = trimmed.split(/[@+]/);
  const candidate = sepParts.length > 1 ? sepParts[sepParts.length - 1] : trimmed;

  const candidateMatch = candidate.match(HEX_SHA_REGEX);
  if (candidateMatch) return candidateMatch[1].toLowerCase();

  const fullMatch = trimmed.match(HEX_SHA_REGEX);
  return fullMatch ? fullMatch[1].toLowerCase() : null;
}

function shaMatches(candidate?: string | null, targetSha?: string | null): boolean {
  if (!candidate || !targetSha) return false;
  const a = String(candidate).trim().toLowerCase();
  const b = String(targetSha).trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 7 && b.length >= 7) {
    return a.startsWith(b) || b.startsWith(a);
  }
  return false;
}

function itemMatchesIncident(
  item: Record<string, any>,
  releaseSha: string | null,
  deploymentId: string | null
): boolean {
  if (!item || typeof item !== 'object') return false;
  const meta = item.metadata || {};

  // Avoid attributing a regression back to another auto-generated regression bug
  if (meta.regression_commit_sha || String(item.external_ref_id || '').startsWith('REG-')) {
    return false;
  }

  if (deploymentId && meta.deployment_id) {
    if (String(meta.deployment_id).trim() === deploymentId.trim()) {
      return true;
    }
  }

  if (releaseSha) {
    if (shaMatches(meta.commit_hash, releaseSha) || shaMatches(meta.commitSha, releaseSha)) {
      return true;
    }
    if (Array.isArray(meta.commit_hashes)) {
      if (meta.commit_hashes.some((h: any) => shaMatches(String(h || ''), releaseSha))) {
        return true;
      }
    }
  }

  return false;
}

function resolveReopenStatus(settings?: ProjectSettings | null): string {
  const statuses = Array.isArray(settings?.statuses) ? settings.statuses : [];
  if (statuses.length === 0) return 'in_progress';

  const inProgress = statuses.find((s) => String(s?.id || '').toLowerCase() === 'in_progress');
  if (inProgress?.id) return inProgress.id;

  const blocked = statuses.find((s) => String(s?.id || '').toLowerCase() === 'blocked');
  if (blocked?.id) return blocked.id;

  const nonCompleted = statuses.find((s) => !s?.is_completed && s?.id);
  return nonCompleted?.id || 'in_progress';
}

function resolveRegressionPlacement(
  parentItem: Record<string, any>,
  settings?: ProjectSettings | null
): { parentId: string | null; itemType: string } {
  const safeSettings = settings ?? undefined;
  const hierarchy = Array.isArray(safeSettings?.hierarchy) ? safeSettings.hierarchy : [];

  if (hierarchy.length === 0) {
    return { parentId: parentItem.id || null, itemType: 'bug' };
  }

  const hasBugType = hierarchy.some((h) => h.type === 'bug');
  if (hasBugType && isAllowedChildType(parentItem.item_type, 'bug', safeSettings)) {
    return { parentId: parentItem.id || null, itemType: 'bug' };
  }

  const defaultChild = resolveDefaultChildType(parentItem, safeSettings);
  if (defaultChild && isAllowedChildType(parentItem.item_type, defaultChild, safeSettings)) {
    return { parentId: parentItem.id || null, itemType: defaultChild };
  }

  const rootAllowed =
    hierarchy.find(
      (h) =>
        h.type === 'bug' &&
        (!Array.isArray(h.allowed_parents) || h.allowed_parents.length === 0)
    ) ||
    hierarchy.find((h) => !Array.isArray(h.allowed_parents) || h.allowed_parents.length === 0) ||
    [...hierarchy].sort((a, b) => (a.level ?? 0) - (b.level ?? 0))[0];

  return {
    parentId: null,
    itemType: rootAllowed?.type || hierarchy[0].type,
  };
}

/**
 * Correlates inbound Sentry/Axiom/Better Stack production alerts against work items
 * by deployed commit SHA or deployment ID, reopens matched stories as unstable, flags
 * their active sprint, and spawns a linked `[P0 Regression]` child defect.
 */
export async function attributeIncidentToCommit(
  options: AttributeIncidentOptions
): Promise<AttributeIncidentResult> {
  const {
    tenantId,
    projectId,
    projectSettings,
    alert,
    rollbackWindowMinutes = 30,
  } = options;

  const releaseSha = normalizeReleaseSha(alert.releaseSha);
  const deploymentId = alert.deploymentId ? String(alert.deploymentId).trim() : null;

  const emptyResult: AttributeIncidentResult = {
    attributed: false,
    releaseSha,
    deploymentId,
    matchedItems: [],
    createdDefects: [],
    flaggedSprintIds: [],
  };

  if (!tenantId || (!releaseSha && !deploymentId)) {
    return emptyResult;
  }

  if (!supabaseAdmin || typeof supabaseAdmin.from !== 'function') {
    return emptyResult;
  }

  // 1. Load candidate active work items scoped to tenant (and optional project)
  let itemsQuery: any = supabaseAdmin
    .from('work_items')
    .select('*')
    .eq('tenant_id', tenantId);

  if (projectId) {
    itemsQuery = itemsQuery.eq('project_id', projectId);
  }
  if (typeof itemsQuery.is === 'function') {
    itemsQuery = itemsQuery.is('deleted_at', null);
  }
  if (typeof itemsQuery.order === 'function') {
    itemsQuery = itemsQuery.order('id', { ascending: true });
  }

  const { data: rows, error: fetchErr } = await fetchAllRows<any>(itemsQuery);
  if (fetchErr) {
    console.error('[incident-attribution] Failed to query work items:', fetchErr);
    return emptyResult;
  }

  const candidateItems: any[] = Array.isArray(rows) ? rows : [];
  const matches = candidateItems.filter((it) => itemMatchesIncident(it, releaseSha, deploymentId));
  if (matches.length === 0) {
    return emptyResult;
  }

  const nowIso = new Date().toISOString();
  const alertTimeMs = alert.timestamp ? new Date(alert.timestamp).getTime() : Date.now();
  const reopenStatus = resolveReopenStatus(projectSettings);
  const shortSha = (releaseSha || deploymentId || 'unknown').slice(0, 8);
  const cleanAlertId = String(alert.incidentId || alert.errorSignature || 'ALERT')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 20);
  const permalinkLine = alert.permalink ? `\n> **Alert Permalink:** ${alert.permalink}` : '';
  const baseDescription = `${buildIncidentDescription(alert)}${permalinkLine}`;

  const matchedItems: WorkItem[] = [];
  const createdDefects: WorkItem[] = [];
  const flaggedSprintIdSet = new Set<string>();
  const auditEntries: any[] = [];

  for (const item of matches) {
    const deployTsRaw = item.metadata?.deployed_at || item.metadata?.merged_at || item.updated_at;
    const deployTsMs = deployTsRaw ? new Date(deployTsRaw).getTime() : NaN;
    const withinRollbackWindow =
      !Number.isNaN(deployTsMs) &&
      !Number.isNaN(alertTimeMs) &&
      Math.abs(alertTimeMs - deployTsMs) <= rollbackWindowMinutes * 60 * 1000;

    const priorStatus = item.status;
    const nextMetadata = {
      ...(item.metadata || {}),
      incident_active: true,
      incident_detected_at: alert.timestamp || nowIso,
      incident_source: alert.source,
      incident_error_signature: alert.errorSignature,
      ...(alert.permalink ? { incident_alert_url: alert.permalink } : {}),
      rollback_recommended: withinRollbackWindow,
      unstable: true,
    };

    // 2. Reopen matched work item & mark incident_active
    const { data: updatedParent, error: updateErr } = await supabaseAdmin
      .from('work_items')
      .update({
        status: reopenStatus,
        metadata: nextMetadata,
        updated_at: nowIso,
      })
      .eq('id', item.id)
      .eq('tenant_id', tenantId)
      .select()
      .maybeSingle();

    if (updateErr) {
      console.error('[incident-attribution] Failed to reopen matched item:', updateErr);
      continue;
    }

    const effectiveParent = (updatedParent || {
      ...item,
      status: reopenStatus,
      metadata: nextMetadata,
    }) as WorkItem;
    matchedItems.push(effectiveParent);

    auditEntries.push({
      tenant_id: tenantId,
      project_id: item.project_id,
      item_id: item.id,
      actor_id: null,
      actor_name: `Incident Attribution: ${alert.source}`,
      action: 'update',
      changed_fields: {
        status: { before: priorStatus, after: reopenStatus },
        incident_active: { before: item.metadata?.incident_active ?? false, after: true },
      },
    });

    // 3. Flag associated relational sprint as unstable if present
    const sprintId = item.sprint_id || item.metadata?.sprint_id;
    if (sprintId && isUuid(String(sprintId)) && !flaggedSprintIdSet.has(String(sprintId))) {
      try {
        let sprintQuery: any = supabaseAdmin
          .from('sprints')
          .select('id, metadata')
          .eq('id', sprintId)
          .eq('tenant_id', tenantId);
        if (typeof sprintQuery.is === 'function') {
          sprintQuery = sprintQuery.is('deleted_at', null);
        }
        const { data: sprintRow, error: sprintFetchErr } = await sprintQuery.maybeSingle();
        if (!sprintFetchErr && sprintRow) {
          const { error: sprintUpdateErr } = await supabaseAdmin
            .from('sprints')
            .update({
              metadata: {
                ...(sprintRow.metadata || {}),
                unstable: true,
                unstable_reason: `Regression detected on commit ${shortSha}: ${alert.errorSignature}`,
                unstable_since: nowIso,
              },
            })
            .eq('id', sprintRow.id)
            .eq('tenant_id', tenantId);
          if (!sprintUpdateErr) {
            flaggedSprintIdSet.add(String(sprintId));
          }
        }
      } catch {
        // Non-blocking compatibility fallback when sprints table is unavailable
      }
    }

    // 4. Spawn (or update) linked [P0 Regression] defect task scoped per parent item ID
    const parentSuffix = String(item.id || 'item').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
    const defectRefId = `REG-${shortSha}-${parentSuffix}-${cleanAlertId}`.slice(0, 48);
    const defectTitle = `[P0 Regression] Incident detected on commit ${shortSha}`;
    const placement = resolveRegressionPlacement(item, projectSettings);
    const relationalSprintId = sprintId && isUuid(String(sprintId)) ? String(sprintId) : null;

    let existingDefect: any = null;
    try {
      let existingQuery: any = supabaseAdmin
        .from('work_items')
        .select('*')
        .eq('project_id', item.project_id)
        .eq('external_ref_id', defectRefId);
      if (typeof existingQuery.is === 'function') {
        existingQuery = existingQuery.is('deleted_at', null);
      }
      const { data: found, error: existingErr } = await existingQuery.maybeSingle();
      if (!existingErr && found) existingDefect = found;
    } catch {
      existingDefect = null;
    }

    if (existingDefect) {
      const updatedDefectMeta = {
        ...(existingDefect.metadata || {}),
        incident_active: true,
        occurrence_count: Number(existingDefect.metadata?.occurrence_count || 1) + 1,
        last_seen_at: nowIso,
        ...(alert.permalink ? { permalink: alert.permalink } : {}),
      };
      const { data: updatedDefect, error: defectUpErr } = await supabaseAdmin
        .from('work_items')
        .update({
          description: baseDescription,
          metadata: updatedDefectMeta,
          updated_at: nowIso,
        })
        .eq('id', existingDefect.id)
        .eq('tenant_id', tenantId)
        .select()
        .maybeSingle();

      if (!defectUpErr) {
        createdDefects.push(
          (updatedDefect || {
            ...existingDefect,
            description: baseDescription,
            metadata: updatedDefectMeta,
          }) as WorkItem
        );
      }
    } else {
      const defectRecord: Record<string, any> = {
        tenant_id: tenantId,
        project_id: item.project_id,
        parent_id: placement.parentId,
        external_ref_id: defectRefId,
        item_type: placement.itemType,
        status: reopenStatus,
        title: defectTitle,
        description: baseDescription,
        order_index: 0,
        sprint_id: relationalSprintId,
        metadata: {
          priority: 'P0',
          severity: 'Critical',
          incident_active: true,
          regression_commit_sha: releaseSha || undefined,
          deployment_id: deploymentId || undefined,
          attributed_item_id: item.id,
          attributed_parent_ref: item.external_ref_id || item.id,
          observability_source: alert.source,
          error_signature: alert.errorSignature,
          ...(alert.permalink ? { permalink: alert.permalink } : {}),
          ...(item.metadata?.sprint ? { sprint: item.metadata.sprint } : {}),
          ...(sprintId ? { sprint_id: sprintId } : {}),
          rollback_recommended: withinRollbackWindow,
          occurrence_count: 1,
        },
        created_at: nowIso,
        updated_at: nowIso,
      };

      let { data: inserted, error: insertErr } = await supabaseAdmin
        .from('work_items')
        .insert(defectRecord)
        .select()
        .single();

      if (insertErr && isMissingSprintIdColumnError(insertErr)) {
        const fallback = { ...defectRecord };
        delete fallback.sprint_id;
        const retry = await supabaseAdmin.from('work_items').insert(fallback).select().single();
        inserted = retry.data;
        insertErr = retry.error;
      }

      if (insertErr) {
        console.error('[incident-attribution] Failed to create P0 regression defect:', insertErr);
      } else if (inserted) {
        createdDefects.push(inserted as WorkItem);
      }
    }
  }

  if (auditEntries.length > 0) {
    await recordBulkAuditLogs(auditEntries).catch(() => {});
  }

  return {
    attributed: matchedItems.length > 0,
    releaseSha,
    deploymentId,
    matchedItems,
    createdDefects,
    flaggedSprintIds: Array.from(flaggedSprintIdSet),
  };
}
