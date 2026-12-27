import { NextRequest, NextResponse } from 'next/server';
import { authenticate } from '@/lib/auth-guard';
import { supabaseAdmin } from '@/lib/db';
import {
  AssistantApplyRequestSchema,
  validateIngestItemTaxonomy,
} from '@/lib/assistant/schemas';
import {
  isGlobalAssistantEnabled,
  isProjectAssistantEnabled,
  isTenantAssistantEnabled,
  type AssistantApplyProjectResult,
  type AssistantApplyProjectWarning,
  type AssistantApplyRefusal,
  type AssistantApplyResponse,
  type ProposedArchiveItem,
  type ProposedIngestItem,
  type ProposedPatchItem,
} from '@/lib/assistant/types';
import { POST as ingestItemsPost } from '@/app/api/v1/items/ingest/route';
import { PATCH as patchItemsRoute, DELETE as deleteItemsRoute } from '@/app/api/v1/items/route';
import type { Project, ProjectSettings } from '@/types/tracker';

const RESERVED_PATCH_KEYS = new Set([
  'id',
  'ids',
  'items',
  'tenant_id',
  'project_id',
  'project_slug',
  'external_ref_id',
  'override_guard',
  'override_capacity',
  'admin_override',
  'governance_bypass',
  'merge_metadata',
]);

function buildForwardedHeaders(req: NextRequest): Headers {
  const headers = new Headers();
  headers.set('content-type', 'application/json');
  for (const name of ['authorization', 'x-api-key', 'cookie', 'x-tenant-slug']) {
    const val = req.headers.get(name);
    if (val) headers.set(name, val);
  }
  return headers;
}

async function resolveItemUuid(params: {
  tenantId: string;
  projectId: string;
  id?: string;
  externalRefId?: string;
}): Promise<{ id: string | null; error?: string }> {
  if (params.id) {
    let q: any = supabaseAdmin
      .from('work_items')
      .select('id')
      .eq('tenant_id', params.tenantId)
      .eq('project_id', params.projectId)
      .eq('id', params.id);
    if (typeof q.is === 'function') q = q.is('deleted_at', null);
    const { data, error } = typeof q.maybeSingle === 'function' ? await q.maybeSingle() : await q;
    if (error) return { id: null, error: error.message ?? String(error) };
    const row = Array.isArray(data) ? data[0] : data;
    return row?.id ? { id: String(row.id) } : { id: null, error: `Item "${params.id}" not found in target project.` };
  }

  if (params.externalRefId) {
    let q: any = supabaseAdmin
      .from('work_items')
      .select('id')
      .eq('tenant_id', params.tenantId)
      .eq('project_id', params.projectId)
      .eq('external_ref_id', params.externalRefId);
    if (typeof q.is === 'function') q = q.is('deleted_at', null);
    const { data, error } = typeof q.maybeSingle === 'function' ? await q.maybeSingle() : await q;
    if (error) return { id: null, error: error.message ?? String(error) };
    const row = Array.isArray(data) ? data[0] : data;
    return row?.id
      ? { id: String(row.id) }
      : { id: null, error: `Item "${params.externalRefId}" not found in target project.` };
  }

  return { id: null, error: 'Missing item id or external_ref_id' };
}

function extractRefusalEnvelope(
  json: any,
  fallbackError: string,
  actionKey?: string
): AssistantApplyRefusal | null {
  if (!json || typeof json !== 'object') return null;
  if (typeof json.code === 'string') {
    return {
      code: json.code,
      error: typeof json.error === 'string' ? json.error : fallbackError,
      overridable: Boolean(json.overridable),
      ...(actionKey ? { action_key: actionKey } : {}),
      ...(json.details ? { details: json.details } : {}),
      ...(Array.isArray(json.errors) ? { errors: json.errors } : {}),
      ...(Array.isArray(json.violations) ? { violations: json.violations } : {}),
    };
  }
  return null;
}

export async function POST(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth.errorResponse) return auth.errorResponse;
  const authCtx = auth.context;

  if (!isGlobalAssistantEnabled()) {
    return NextResponse.json(
      {
        error: 'Gemini Assistant is currently disabled by platform administrators.',
        code: 'ASSISTANT_DISABLED',
      },
      { status: 503 }
    );
  }

  if (!isTenantAssistantEnabled(authCtx.tenant.settings)) {
    return NextResponse.json(
      {
        error: 'Gemini Assistant is disabled for this workspace.',
        code: 'ASSISTANT_DISABLED',
      },
      { status: 403 }
    );
  }

  if (authCtx.role === 'viewer') {
    return NextResponse.json(
      { error: 'Workspace viewers have read-only access and cannot apply assistant proposals.' },
      { status: 403 }
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
  }

  const parsed = AssistantApplyRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: 'Invalid assistant apply payload',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
      { status: 400 }
    );
  }

  const { ingest_items, patch_items, archive_items, override_guard } = parsed.data;

  const groups = new Map<
    string,
    {
      ingest: ProposedIngestItem[];
      patch: ProposedPatchItem[];
      archive: ProposedArchiveItem[];
    }
  >();

  const ensureGroup = (slug: string) => {
    let g = groups.get(slug);
    if (!g) {
      g = { ingest: [], patch: [], archive: [] };
      groups.set(slug, g);
    }
    return g;
  };

  for (const item of ingest_items) ensureGroup(item.project_slug).ingest.push(item);
  for (const item of patch_items) ensureGroup(item.project_slug).patch.push(item);
  for (const item of archive_items) ensureGroup(item.project_slug).archive.push(item);

  const projectSlugs = Array.from(groups.keys());
  if (projectSlugs.length === 0) {
    return NextResponse.json({ error: 'At least one action must be selected to apply.' }, { status: 400 });
  }

  let projQuery: any = supabaseAdmin
    .from('projects')
    .select('id, tenant_id, slug, name, settings, deleted_at')
    .eq('tenant_id', authCtx.tenant.id);
  if (typeof projQuery.is === 'function') {
    projQuery = projQuery.is('deleted_at', null);
  }
  const { data: projectRows, error: projErr } = await projQuery;
  if (projErr) {
    return NextResponse.json(
      { error: `Failed to verify target projects: ${projErr.message ?? projErr}` },
      { status: 500 }
    );
  }

  const projectsBySlug = new Map<string, Project>();
  for (const p of (Array.isArray(projectRows) ? projectRows : []) as Project[]) {
    projectsBySlug.set(p.slug, p);
  }

  const unauthorizedSlugs = projectSlugs.filter((slug) => !projectsBySlug.has(slug));
  if (unauthorizedSlugs.length > 0) {
    return NextResponse.json(
      {
        error: `Unauthorized or unknown target project(s): ${unauthorizedSlugs.join(', ')}`,
        code: 'UNAUTHORIZED_PROJECT_SCOPE',
        overridable: false,
        details: { project_slugs: unauthorizedSlugs },
      },
      { status: 403 }
    );
  }

  const disabledSlugs = projectSlugs.filter(
    (slug) => !isProjectAssistantEnabled(projectsBySlug.get(slug)?.settings)
  );
  if (disabledSlugs.length > 0) {
    return NextResponse.json(
      {
        error: `Gemini Assistant is disabled for project(s): ${disabledSlugs.join(', ')}`,
        code: 'ASSISTANT_DISABLED',
        overridable: false,
        details: { project_slugs: disabledSlugs },
      },
      { status: 403 }
    );
  }

  const isCallerAdmin =
    authCtx.role === 'owner' ||
    authCtx.role === 'admin' ||
    (!authCtx.userId && authCtx.role === null);

  if (override_guard && !isCallerAdmin) {
    return NextResponse.json(
      {
        error: 'Forbidden: Only workspace admins and owners can override guards.',
        code: 'FORBIDDEN_OVERRIDE',
        overridable: false,
      },
      { status: 403 }
    );
  }

  const forwardedHeaders = buildForwardedHeaders(req);
  const origin = new URL(req.url).origin;
  const results: AssistantApplyProjectResult[] = [];
  let singleFailureStatus = 400;

  for (const [slug, group] of groups.entries()) {
    const project = projectsBySlug.get(slug)!;
    const projectSettings = (project.settings ?? {}) as ProjectSettings;
    const result: AssistantApplyProjectResult = {
      project_slug: slug,
      ok: true,
      created: 0,
      updated: 0,
      archived: 0,
      skipped_conflicts: 0,
      succeeded_action_keys: [],
      warnings: [],
      refusals: [],
      errors: [],
      items: [],
    };

    // 1. Validate & ingest items via existing /api/v1/items/ingest handler
    if (group.ingest.length > 0) {
      const compatibleIngest: ProposedIngestItem[] = [];
      for (const item of group.ingest) {
        const taxonomyCheck = validateIngestItemTaxonomy(item, projectSettings);
        if (!taxonomyCheck.valid) {
          result.ok = false;
          singleFailureStatus = 422;
          result.refusals.push({
            code: 'INCOMPATIBLE_PROJECT_SCHEMA',
            error: `Draft "${item.title}" is incompatible with "${slug}": ${taxonomyCheck.errors.join(' ')}`,
            overridable: false,
            ...(item.action_key ? { action_key: item.action_key } : {}),
            errors: taxonomyCheck.errors,
            details: {
              valid_statuses: taxonomyCheck.validStatuses,
              valid_types: taxonomyCheck.validTypes,
            },
          });
        } else {
          compatibleIngest.push(item);
        }
      }

      if (compatibleIngest.length > 0) {
        const normalizedIngest = compatibleIngest.map((item) => {
          const meta: Record<string, unknown> = {
            ...(item.metadata ?? {}),
            ...(item.sprint !== undefined ? { sprint: item.sprint } : {}),
            ...(item.severity !== undefined && item.metadata?.severity === undefined
              ? { severity: item.severity }
              : {}),
          };
          return {
            external_ref_id: item.external_ref_id,
            parent_ref_id: item.parent_ref_id,
            item_type: item.item_type,
            status: item.status,
            title: item.title,
            description: item.description,
            assignee: item.assignee,
            order_index: item.order_index,
            metadata: meta,
          };
        });

        const ingestReq = new NextRequest(`${origin}/api/v1/items/ingest`, {
          method: 'POST',
          headers: forwardedHeaders,
          body: JSON.stringify({
            project_slug: slug,
            items: normalizedIngest,
            override_capacity: Boolean(override_guard),
          }),
        });

        const ingestRes = await ingestItemsPost(ingestReq);
        const ingestJson: any = await ingestRes.json().catch(() => ({}));

        // Track any items committed even on partial failure responses
        const committedRefs = new Set<string>();
        if (Array.isArray(ingestJson?.items)) {
          for (const createdItem of ingestJson.items) {
            if (createdItem?.external_ref_id) {
              committedRefs.add(String(createdItem.external_ref_id));
            }
            result.items?.push({
              id: createdItem?.id,
              external_ref_id: createdItem?.external_ref_id,
              action: 'created',
            });
          }
        }

        if (!ingestRes.ok) {
          result.ok = false;
          singleFailureStatus = ingestRes.status;
          for (const item of compatibleIngest) {
            if (item.action_key && item.external_ref_id && committedRefs.has(item.external_ref_id)) {
              result.succeeded_action_keys?.push(item.action_key);
            }
          }
          const refusal = extractRefusalEnvelope(ingestJson, 'Ingest failed');
          if (refusal) {
            result.refusals.push(refusal);
          } else {
            result.errors.push(ingestJson?.error || `Ingest failed for "${slug}"`);
          }
        } else {
          result.created += Number(ingestJson?.summary?.created ?? ingestJson?.created ?? 0);
          result.updated += Number(ingestJson?.summary?.updated ?? ingestJson?.updated ?? 0);
          result.skipped_conflicts += Number(
            ingestJson?.summary?.skipped_conflicts ?? ingestJson?.skipped_conflicts ?? 0
          );
          for (const item of compatibleIngest) {
            if (item.action_key) {
              result.succeeded_action_keys?.push(item.action_key);
            }
          }
          if (Array.isArray(ingestJson?.warnings)) {
            result.warnings.push(...(ingestJson.warnings as AssistantApplyProjectWarning[]));
          }
        }
      }
    }

    // 2. Patch items via existing /api/v1/items PATCH handler with merge_metadata semantics
    for (const patch of group.patch) {
      const resolved = await resolveItemUuid({
        tenantId: authCtx.tenant.id,
        projectId: project.id,
        id: patch.id,
        externalRefId: patch.external_ref_id,
      });

      if (!resolved.id) {
        result.ok = false;
        result.errors.push(resolved.error || 'Item not found for patch');
        continue;
      }

      const rawUpdates = (patch.updates ?? {}) as Record<string, unknown>;
      const sanitizedUpdates: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawUpdates)) {
        if (RESERVED_PATCH_KEYS.has(k) || k === 'sprint' || k === 'metadata') continue;
        sanitizedUpdates[k] = v;
      }

      const patchSprint = rawUpdates.sprint;
      const patchMeta = rawUpdates.metadata;
      const normalizedMeta =
        patchSprint !== undefined || (patchMeta && typeof patchMeta === 'object' && !Array.isArray(patchMeta))
          ? {
              ...((patchMeta && typeof patchMeta === 'object' && !Array.isArray(patchMeta)
                ? patchMeta
                : {}) as Record<string, unknown>),
              ...(patchSprint !== undefined ? { sprint: patchSprint } : {}),
            }
          : undefined;

      // Always set verified target `id` and `merge_metadata` LAST so model fields cannot escape target
      const patchPayload: Record<string, unknown> = {
        ...sanitizedUpdates,
        ...(normalizedMeta !== undefined ? { metadata: normalizedMeta } : {}),
        id: resolved.id,
        merge_metadata: true,
        ...(override_guard ? { override_guard: true } : {}),
      };

      const patchReq = new NextRequest(`${origin}/api/v1/items`, {
        method: 'PATCH',
        headers: forwardedHeaders,
        body: JSON.stringify(patchPayload),
      });

      const patchRes = await patchItemsRoute(patchReq);
      const patchJson: any = await patchRes.json().catch(() => ({}));

      if (!patchRes.ok) {
        result.ok = false;
        singleFailureStatus = patchRes.status;
        const refusal = extractRefusalEnvelope(patchJson, 'Patch failed', patch.action_key);
        if (refusal) {
          result.refusals.push(refusal);
        } else {
          result.errors.push(
            patchJson?.error || `Failed to patch "${patch.external_ref_id || patch.id}"`
          );
        }
      } else {
        result.updated += 1;
        if (patch.action_key) {
          result.succeeded_action_keys?.push(patch.action_key);
        }
        if (Array.isArray(patchJson?.warnings)) {
          result.warnings.push(...(patchJson.warnings as AssistantApplyProjectWarning[]));
        }
        result.items?.push({
          id: resolved.id,
          external_ref_id: patch.external_ref_id,
          action: 'updated',
        });
      }
    }

    // 3. Archive items via existing /api/v1/items DELETE handler (soft-delete)
    for (const arch of group.archive) {
      const resolved = await resolveItemUuid({
        tenantId: authCtx.tenant.id,
        projectId: project.id,
        id: arch.id,
        externalRefId: arch.external_ref_id,
      });

      if (!resolved.id) {
        result.ok = false;
        result.errors.push(resolved.error || 'Item not found for archive');
        continue;
      }

      const delReq = new NextRequest(`${origin}/api/v1/items`, {
        method: 'DELETE',
        headers: forwardedHeaders,
        body: JSON.stringify({ id: resolved.id }),
      });

      const delRes = await deleteItemsRoute(delReq);
      const delJson: any = await delRes.json().catch(() => ({}));

      if (!delRes.ok) {
        result.ok = false;
        singleFailureStatus = delRes.status;
        const refusal = extractRefusalEnvelope(delJson, 'Archive failed', arch.action_key);
        if (refusal) {
          result.refusals.push(refusal);
        } else {
          result.errors.push(
            delJson?.error || `Failed to archive "${arch.external_ref_id || arch.id}"`
          );
        }
      } else {
        result.archived += 1;
        if (arch.action_key) {
          result.succeeded_action_keys?.push(arch.action_key);
        }
        result.items?.push({
          id: resolved.id,
          external_ref_id: arch.external_ref_id,
          action: 'archived',
        });
      }
    }

    results.push(result);
  }

  const succeeded = results.filter((r) => r.ok).length;
  const failed = results.length - succeeded;

  const response: AssistantApplyResponse = {
    ok: failed === 0,
    summary: {
      total_projects: results.length,
      succeeded_projects: succeeded,
      failed_projects: failed,
      created: results.reduce((s, r) => s + r.created, 0),
      updated: results.reduce((s, r) => s + r.updated, 0),
      archived: results.reduce((s, r) => s + r.archived, 0),
      skipped_conflicts: results.reduce((s, r) => s + r.skipped_conflicts, 0),
    },
    results,
  };

  const httpStatus = failed === 0 ? 200 : succeeded === 0 ? singleFailureStatus : 207;
  return NextResponse.json(response, { status: httpStatus });
}
