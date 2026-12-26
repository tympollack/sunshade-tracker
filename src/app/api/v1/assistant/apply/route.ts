import { NextRequest, NextResponse } from 'next/server';
import { authenticate } from '@/lib/auth-guard';
import { supabaseAdmin } from '@/lib/db';
import { AssistantApplyRequestSchema } from '@/lib/assistant/schemas';
import { POST as ingestItemsPost } from '@/app/api/v1/items/ingest/route';
import { PATCH as patchItemsRoute, DELETE as deleteItemsRoute } from '@/app/api/v1/items/route';
import type {
  AssistantApplyProjectResult,
  AssistantApplyProjectWarning,
  AssistantApplyRefusal,
  AssistantApplyResponse,
  ProposedArchiveItem,
  ProposedIngestItem,
  ProposedPatchItem,
} from '@/lib/assistant/types';
import type { Project } from '@/types/tracker';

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
    // Confirm item belongs to both tenant and target project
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

function extractRefusalEnvelope(json: any, fallbackError: string): AssistantApplyRefusal | null {
  if (!json || typeof json !== 'object') return null;
  if (typeof json.code === 'string') {
    return {
      code: json.code,
      error: typeof json.error === 'string' ? json.error : fallbackError,
      overridable: Boolean(json.overridable),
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

  // Group actions by explicit project_slug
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

  // Verify tenant ownership on every target project BEFORE executing any mutation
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

  // Guard override permission check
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
    const result: AssistantApplyProjectResult = {
      project_slug: slug,
      ok: true,
      created: 0,
      updated: 0,
      archived: 0,
      skipped_conflicts: 0,
      warnings: [],
      refusals: [],
      errors: [],
      items: [],
    };

    // 1. Ingest items via existing /api/v1/items/ingest handler
    if (group.ingest.length > 0) {
      const normalizedIngest = group.ingest.map((item) => {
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

      if (!ingestRes.ok) {
        result.ok = false;
        singleFailureStatus = ingestRes.status;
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
        if (Array.isArray(ingestJson?.warnings)) {
          result.warnings.push(...(ingestJson.warnings as AssistantApplyProjectWarning[]));
        }
        if (Array.isArray(ingestJson?.items)) {
          for (const createdItem of ingestJson.items) {
            result.items?.push({
              id: createdItem?.id,
              external_ref_id: createdItem?.external_ref_id,
              action: 'created',
            });
          }
        }
      }
    }

    // 2. Patch items via existing /api/v1/items PATCH handler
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

      const { sprint: patchSprint, metadata: patchMeta, ...restUpdates } = patch.updates as Record<
        string,
        unknown
      >;
      const normalizedMeta =
        patchSprint !== undefined || (patchMeta && typeof patchMeta === 'object')
          ? {
              ...((patchMeta && typeof patchMeta === 'object' ? patchMeta : {}) as Record<string, unknown>),
              ...(patchSprint !== undefined ? { sprint: patchSprint } : {}),
            }
          : undefined;

      const patchPayload: Record<string, unknown> = {
        id: resolved.id,
        ...restUpdates,
        ...(normalizedMeta !== undefined ? { metadata: normalizedMeta } : {}),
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
        const refusal = extractRefusalEnvelope(patchJson, 'Patch failed');
        if (refusal) {
          result.refusals.push(refusal);
        } else {
          result.errors.push(
            patchJson?.error || `Failed to patch "${patch.external_ref_id || patch.id}"`
          );
        }
      } else {
        result.updated += 1;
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
        const refusal = extractRefusalEnvelope(delJson, 'Archive failed');
        if (refusal) {
          result.refusals.push(refusal);
        } else {
          result.errors.push(
            delJson?.error || `Failed to archive "${arch.external_ref_id || arch.id}"`
          );
        }
      } else {
        result.archived += 1;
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
