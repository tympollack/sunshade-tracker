/**
 * @fileoverview Batch Work Item Ingest Endpoint (`POST /api/v1/items/ingest`)
 *
 * Authenticates via Supabase session cookie or workspace API key:
 *   - `Authorization: Bearer <YOUR_TENANT_API_KEY>` (or `x-api-key: <YOUR_TENANT_API_KEY>`)
 *   - `Content-Type: application/json`
 *
 * Supports two mutually exclusive request modes:
 * 1. **Single-project mode** (`project_slug` + non-empty `items` array):
 *    ```json
 *    {
 *      "project_slug": "portfolio",
 *      "items": [
 *        {
 *          "external_ref_id": "SPEC-HUB-11",
 *          "title": "Deploy Sovereign Event Bus to PatchWork",
 *          "description": "Auto-generate maintenance tasks from citizen reports.",
 *          "item_type": "story",
 *          "status": "in_progress",
 *          "assignee": "tympollack",
 *          "metadata": { "complexity": 3, "priority": "High", "origin_agent": "Gemini Spark" }
 *        },
 *        {
 *          "external_ref_id": "TASK-HUB-11-A",
 *          "parent_ref_id": "SPEC-HUB-11",
 *          "title": "Implement POST /api/events Webhook Route",
 *          "item_type": "task",
 *          "status": "planned",
 *          "metadata": { "complexity": 1 }
 *        }
 *      ]
 *    }
 *    ```
 * 2. **Multi-project batch mode** (`batches`: up to 25 project batches, 500 items total).
 *
 * Behavior:
 * - Idempotently upserts items by `(project_id, external_ref_id)` and clears `deleted_at` on restore.
 * - Resolves `parent_ref_id` within the same batch first, then against existing active items.
 * - Validates optional `override_project_slug`, `override_sprint`, and `override_assignee` fields.
 * - Records audit logs, dispatches assignee notifications, and triggers project automations.
 */
import { NextRequest, NextResponse, after } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { authenticate } from '@/lib/auth-guard';
import {
  IngestDiscrepancy,
  IngestItemPayload,
  IngestMergeStrategy,
} from '@/types/tracker';
import {
  isPlainObject,
  resolveIngestItemPayload,
} from '@/lib/ingest-merge';
import { recordBulkAuditLogs, computeChangedFields } from '@/lib/audit-log';
import { getTenantMemberRecipients, dispatchItemNotifications } from '@/lib/notifications';
import { deriveProjectPrefix, generateSequentialRefsForBatch } from '@/lib/ref-generator';
import { executeProjectAutomations } from '@/lib/automation-engine';
import { recordArtifactTelemetry } from '@/lib/services/efficiencyMintBridge';
import { hasVerifiableArtifactProof, PR_URL_REGEX } from '@/lib/services/valueLedgerService';
import { validateProtectedPolicyMetadataEdits } from '@/lib/service-refusal';
import {
  collectAffectedEfficiencyDates,
  needsAuditCompletionDateLookup,
  scheduleEfficiencyCacheInvalidation,
  shouldInvalidateEfficiencyCache,
} from '@/lib/services/efficiencyCacheInvalidation';


const MAX_INGEST_BATCHES = 25;
const MAX_INGEST_BATCH_ITEMS = 500;
const INGEST_LOOKUP_CHUNK_SIZE = 200;
const VALID_MERGE_STRATEGIES = new Set<IngestMergeStrategy>(['preserve_existing', 'overwrite']);

interface DryRunProjectOverlay {
  priorByRef: Map<string, any>;
  refToId: Map<string, string>;
  nextOrder: number | null;
}

interface IngestStats {
  created: number;
  updated: number;
  skipped_conflicts: number;
}

export async function POST(req: NextRequest) {
  try {
    // 1. Authenticate — supports both session cookies (dashboard Spark tab)
    //    and Bearer API keys (headless pipeline clients like Gemini Spark agents)
    const auth = await authenticate(req);
    if (auth.errorResponse) return auth.errorResponse;

    const body = await req.json();
    if (!isPlainObject(body)) {
      return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
    }

    // 2. Envelope validation: single-project mode and multi-project `batches` mode are mutually exclusive
    const hasBatches = body.batches !== undefined;
    const hasSingle = body.project_slug !== undefined || body.items !== undefined;

    if (hasBatches && hasSingle) {
      return NextResponse.json(
        { error: 'Send either "batches" or top-level "project_slug"/"items", not both' },
        { status: 400 }
      );
    }
    if (!hasBatches && !hasSingle) {
      return NextResponse.json(
        { error: 'Body must include either "batches" or "project_slug" with "items"' },
        { status: 400 }
      );
    }
    for (const flag of ['override_capacity', 'override_schema'] as const) {
      if (body[flag] !== undefined && typeof body[flag] !== 'boolean') {
        return NextResponse.json({ error: `"${flag}" must be a boolean` }, { status: 400 });
      }
    }
    if (
      body.merge_strategy !== undefined &&
      !VALID_MERGE_STRATEGIES.has(body.merge_strategy as IngestMergeStrategy)
    ) {
      return NextResponse.json(
        { error: '"merge_strategy" must be "preserve_existing" or "overwrite"' },
        { status: 400 }
      );
    }

    const searchParams = req.nextUrl?.searchParams || new URL(req.url).searchParams;
    const dryRunParam = searchParams.get('dry_run');
    const isDryRun = dryRunParam === 'true' || dryRunParam === '1';

    if (!hasBatches) {
      // Backwards-compatible single-project mode with dry_run, summary, and discrepancies
      return await ingestIntoProject(auth.context, body, undefined, isDryRun);
    }

    // 3. Multi-project batch mode
    const batches = body.batches;
    if (!Array.isArray(batches) || batches.length === 0) {
      return NextResponse.json({ error: '"batches" must be a non-empty array' }, { status: 400 });
    }
    if (batches.length > MAX_INGEST_BATCHES) {
      return NextResponse.json(
        { error: `Too many batches: ${batches.length} submitted, maximum is ${MAX_INGEST_BATCHES} per request` },
        { status: 400 }
      );
    }
    const totalItems = batches.reduce(
      (sum: number, b: any) => sum + (isPlainObject(b) && Array.isArray(b.items) ? b.items.length : 0),
      0
    );
    if (totalItems > MAX_INGEST_BATCH_ITEMS) {
      return NextResponse.json(
        { error: `Too many items: ${totalItems} submitted across all batches, maximum is ${MAX_INGEST_BATCH_ITEMS} per request` },
        { status: 400 }
      );
    }

    const results: Array<{
      project_slug: string;
      ok: boolean;
      dry_run: boolean;
      created: number;
      updated: number;
      skipped_conflicts: number;
      discrepancies: IngestDiscrepancy[];
      items: any[];
      errors: Array<{ message: string; status?: number }>;
    }> = [];
    let failedItems = 0;
    const dryRunOverlays = isDryRun ? new Map<string, DryRunProjectOverlay>() : undefined;

    // Each batch is processed independently so one failure never aborts the others
    for (const batch of batches) {
      const slug = isPlainObject(batch) && typeof batch.project_slug === 'string' ? batch.project_slug : '';
      const itemCount = isPlainObject(batch) && Array.isArray(batch.items) ? batch.items.length : 0;
      const stats: IngestStats = { created: 0, updated: 0, skipped_conflicts: 0 };
      // `savedItems` are rows written before the batch failed; they are reported so the
      // caller can see them and avoid resubmitting (and duplicating) them.
      const fail = (message: string, status?: number, savedItems: any[] = []) => {
        failedItems += Math.max(itemCount - savedItems.length, 0);
        results.push({
          project_slug: slug,
          ok: false,
          dry_run: isDryRun,
          created: stats.created,
          updated: stats.updated,
          skipped_conflicts: stats.skipped_conflicts,
          discrepancies: [],
          items: savedItems,
          errors: [{ message, ...(status ? { status } : {}) }],
        });
      };

      if (!isPlainObject(batch)) {
        fail('Batch entry must be an object');
        continue;
      }
      if (!slug.trim()) {
        fail('Batch entry requires a non-empty "project_slug"');
        continue;
      }
      if (!Array.isArray(batch.items) || batch.items.length === 0) {
        fail('Batch entry requires a non-empty "items" array');
        continue;
      }
      const badFlag = (['override_capacity', 'override_schema'] as const).find(
        (f) => batch[f] !== undefined && typeof batch[f] !== 'boolean'
      );
      if (badFlag) {
        fail(`"${badFlag}" must be a boolean`);
        continue;
      }
      if (
        batch.merge_strategy !== undefined &&
        !VALID_MERGE_STRATEGIES.has(batch.merge_strategy as IngestMergeStrategy)
      ) {
        fail('"merge_strategy" must be "preserve_existing" or "overwrite"');
        continue;
      }

      // Per-batch flags take precedence over top-level defaults
      const overrideCapacity = batch.override_capacity ?? body.override_capacity ?? false;
      const overrideSchema = batch.override_schema ?? body.override_schema ?? false;
      const mergeStrategy: IngestMergeStrategy =
        (batch.merge_strategy ?? body.merge_strategy ?? 'preserve_existing') as IngestMergeStrategy;

      try {
        const res = await ingestIntoProject(
          auth.context,
          {
            project_slug: slug,
            items: batch.items,
            override_capacity: overrideCapacity,
            override_schema: overrideSchema,
            merge_strategy: mergeStrategy,
          },
          stats,
          isDryRun,
          dryRunOverlays
        );
        const json: any = await res.json().catch(() => ({}));
        if (res.ok) {
          results.push({
            project_slug: slug,
            ok: true,
            dry_run: isDryRun,
            created: stats.created,
            updated: stats.updated,
            skipped_conflicts: stats.skipped_conflicts,
            discrepancies: Array.isArray(json.discrepancies) ? json.discrepancies : [],
            items: Array.isArray(json.items) ? json.items : [],
            errors: [],
          });
        } else {
          fail(json.error || 'Batch ingestion failed', res.status, Array.isArray(json.items) ? json.items : []);
        }
      } catch (err: any) {
        fail(err?.message || 'Batch ingestion failed', 500);
      }
    }

    const succeeded = results.filter((r) => r.ok).length;
    const failed = results.length - succeeded;
    const status = failed === 0 ? 200 : succeeded === 0 ? 400 : 207;
    const allBatchDiscrepancies = results.flatMap((r) => r.discrepancies || []);

    return NextResponse.json(
      {
        ok: failed === 0,
        dry_run: isDryRun,
        summary: {
          total_batches: results.length,
          succeeded_batches: succeeded,
          failed_batches: failed,
          created: results.reduce((s, r) => s + r.created, 0),
          updated: results.reduce((s, r) => s + r.updated, 0),
          skipped_conflicts: results.reduce((s, r) => s + r.skipped_conflicts, 0),
          failed_items: failedItems,
        },
        discrepancies: allBatchDiscrepancies,
        results,
      },
      { status }
    );
  } catch (error: any) {
    return NextResponse.json({ error: error.message || 'Internal Server Error' }, { status: 500 });
  }
}

// Ingests one project's items. `override_capacity` / `override_schema` are accepted and
// forwarded; ingest currently enforces no WIP/sprint capacity or schema gate of its own,
// so they are no-ops until such validation exists.
async function ingestIntoProject(
  authContext: any,
  body: Record<string, any>,
  stats?: IngestStats,
  dryRun: boolean = false,
  dryRunOverlays?: Map<string, DryRunProjectOverlay>
): Promise<NextResponse> {
  try {
    const auth = { context: authContext };
    const { tenant } = auth.context;

    // Resolve Target Project (with optional TRK-08 overrides)
    const {
      project_slug,
      items,
      override_project_slug,
      override_sprint,
      override_assignee,
      merge_strategy,
    } = body as {
      project_slug: string;
      items: IngestItemPayload[];
      override_project_slug?: string;
      override_sprint?: string | null;
      override_assignee?: string | null;
      merge_strategy?: IngestMergeStrategy;
    };

    const mergeStrategy: IngestMergeStrategy =
      merge_strategy === 'overwrite' ? 'overwrite' : 'preserve_existing';

    // Validate override fields
    if (override_project_slug !== undefined && override_project_slug !== null) {
      if (typeof override_project_slug !== 'string') {
        return NextResponse.json(
          { error: '"override_project_slug" must be a string' },
          { status: 400 }
        );
      }
      const trimmedProj = override_project_slug.trim();
      if (trimmedProj.length === 0 || trimmedProj.length > 100 || !/^[a-z0-9-_]+$/i.test(trimmedProj)) {
        return NextResponse.json(
          { error: 'Invalid "override_project_slug". Must be 1-100 alphanumeric, hyphen, or underscore characters.' },
          { status: 400 }
        );
      }
    }

    if (override_sprint !== undefined && override_sprint !== null) {
      if (typeof override_sprint !== 'string') {
        return NextResponse.json(
          { error: '"override_sprint" must be a string or null' },
          { status: 400 }
        );
      }
      const trimmedSprint = override_sprint.trim();
      if (trimmedSprint !== '__none__') {
        if (trimmedSprint.length === 0 || trimmedSprint.length > 100 || /[\r\n\t<>]/.test(trimmedSprint)) {
          return NextResponse.json(
            { error: 'Invalid "override_sprint". Must be 1-100 characters without illegal control characters.' },
            { status: 400 }
          );
        }
      }
    }

    if (override_assignee !== undefined && override_assignee !== null) {
      if (typeof override_assignee !== 'string') {
        return NextResponse.json(
          { error: '"override_assignee" must be a string or null' },
          { status: 400 }
        );
      }
      const trimmedAssignee = override_assignee.trim();
      if (trimmedAssignee !== '__unassigned__' && trimmedAssignee !== '') {
        if (trimmedAssignee.length > 100 || /[\r\n\t<>]/.test(trimmedAssignee)) {
          return NextResponse.json(
            { error: 'Invalid "override_assignee". Must be 1-100 characters without illegal control characters.' },
            { status: 400 }
          );
        }
      }
    }

    const effectiveProjectSlug = override_project_slug || project_slug;

    if (!effectiveProjectSlug || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json(
        { error: 'Body must include "project_slug" and a non-empty "items" array' },
        { status: 400 }
      );
    }

    // Fetch Project Settings to validate types and statuses dynamically
    let projectQuery: any = supabaseAdmin
      .from('projects')
      .select('id, slug, name, settings')
      .eq('tenant_id', tenant.id)
      .eq('slug', effectiveProjectSlug);

    if (typeof projectQuery.is === 'function') {
      projectQuery = projectQuery.is('deleted_at', null); // only ingest into active projects
    }

    const { data: project, error: projErr } = await projectQuery.single();

    if (projErr || !project) {
      return NextResponse.json({ error: `Project '${effectiveProjectSlug}' not found` }, { status: 404 });
    }

    const settings = project.settings || {};

    // Helper to check if a sprint is closed/completed/locked
    const isSprintClosed = (sprintVal?: string | null): boolean => {
      if (typeof sprintVal !== 'string') return false;
      const trimmedSprint = sprintVal.trim();
      if (!trimmedSprint || trimmedSprint === '__none__' || trimmedSprint === 'unplanned') return false;
      const allSprints = [
        ...(Array.isArray(settings?.sprint_settings?.sprints) ? settings.sprint_settings.sprints : []),
        ...(Array.isArray(settings?.sprint_settings?.managed_sprints) ? settings.sprint_settings.managed_sprints : []),
      ];
      const match = allSprints.find(
        (s: any) =>
          (typeof s?.name === 'string' && s.name.toLowerCase() === trimmedSprint.toLowerCase()) ||
          s?.id === trimmedSprint
      );
      if (match) {
        const st = typeof match.status === 'string' ? match.status.toLowerCase() : '';
        return st === 'completed' || st === 'closed' || st === 'locked';
      }
      return false;
    };

    // Validate override_sprint against closed/completed/locked status and managed_sprints if configured
    if (override_sprint && override_sprint !== '__none__') {
      if (isSprintClosed(override_sprint)) {
        return NextResponse.json(
          { error: `Invalid "override_sprint" '${override_sprint}'. Completed or locked sprints cannot be selected during ingestion.` },
          { status: 422 }
        );
      }

      if (
        Array.isArray(settings?.sprint_settings?.managed_sprints) &&
        settings.sprint_settings.managed_sprints.length > 0
      ) {
        const match = settings.sprint_settings.managed_sprints.some(
          (s: any) =>
            s.name?.toLowerCase() === override_sprint.trim().toLowerCase() ||
            s.id === override_sprint.trim()
        );
        if (!match) {
          return NextResponse.json(
            { error: `Invalid "override_sprint" '${override_sprint}'. Must match an existing sprint in this project.` },
            { status: 422 }
          );
        }
      }
    }

    // Validate override_assignee against tenant members
    if (
      override_assignee &&
      override_assignee !== '__unassigned__' &&
      override_assignee.trim() !== ''
    ) {
      try {
        const resolver = await getTenantMemberRecipients(tenant.id);
        const recipient = resolver.resolve(override_assignee.trim());
        const membersTable: any = supabaseAdmin.from('tenant_members');
        if (membersTable && typeof membersTable.select === 'function') {
          const { count } = await membersTable
            .select('*', { count: 'exact', head: true })
            .eq('tenant_id', tenant.id);

          if (typeof count === 'number' && count > 0 && !recipient) {
            return NextResponse.json(
              { error: `Invalid "override_assignee" '${override_assignee}': member not found in workspace.` },
              { status: 422 }
            );
          }
        }
      } catch (err: any) {
        console.warn('[tracker:ingest] Error validating assignee against workspace members:', err);
      }
    }

    const defaultStatus = settings.statuses?.[0]?.id || 'not_started';
    const defaultType = settings.hierarchy?.[settings.hierarchy.length - 1]?.type || 'task';

    const projectOverlay =
      dryRun && dryRunOverlays
        ? dryRunOverlays.get(project.id) || {
            priorByRef: new Map<string, any>(),
            refToId: new Map<string, string>(),
            nextOrder: null,
          }
        : null;
    if (dryRun && dryRunOverlays && projectOverlay && !dryRunOverlays.has(project.id)) {
      dryRunOverlays.set(project.id, projectOverlay);
    }

    let currentOrder: number;
    if (projectOverlay && projectOverlay.nextOrder !== null) {
      currentOrder = projectOverlay.nextOrder;
    } else {
      // 3. Query existing maximum order_index to append sequentially
      let lastItemQuery: any = supabaseAdmin
        .from('work_items')
        .select('order_index')
        .eq('project_id', project.id);

      if (typeof lastItemQuery.is === 'function') {
        lastItemQuery = lastItemQuery.is('deleted_at', null);
      }

      const { data: lastItem } = await lastItemQuery
        .order('order_index', { ascending: false })
        .limit(1)
        .single();

      currentOrder = lastItem?.order_index ? lastItem.order_index + 1000.0 : 1000.0;
    }

    // 4. Batch Process Items
    const insertedItems: any[] = [];
    const itemMutationSnapshots: Array<{ item: any; prior: any }> = [];
    // Track batch external_ref_ids mapped to their resolved internal UUIDs for same-batch parent-child chaining
    const batchRefMap = new Map<string, string>(projectOverlay ? projectOverlay.refToId : undefined);

    // Retrieve prior states for existing external_ref_ids in bounded chunks.
    // Never silently ignore lookup errors or truncation—doing so would treat existing rows as creates
    // and cause destructive overwrites on upsert.
    const extRefIds = Array.from(
      new Set(
        (items || [])
          .map((it) => (typeof it.external_ref_id === 'string' ? it.external_ref_id.trim() : ''))
          .filter(Boolean)
      )
    );
    const priorItemsMap = new Map<string, any>();

    if (extRefIds.length > 0) {
      for (let i = 0; i < extRefIds.length; i += INGEST_LOOKUP_CHUNK_SIZE) {
        const chunk = extRefIds.slice(i, i + INGEST_LOOKUP_CHUNK_SIZE);
        let priorQuery: any = supabaseAdmin
          .from('work_items')
          .select('*')
          .eq('project_id', project.id);

        if (typeof priorQuery?.in === 'function') {
          priorQuery = priorQuery.in('external_ref_id', chunk);
          const { data: priorRows, error: priorErr } = await priorQuery;
          if (priorErr) {
            return NextResponse.json(
              { error: `Failed to load existing work items before ingest: ${priorErr.message || 'Database lookup failed'}` },
              { status: 500 }
            );
          }
          for (const row of priorRows || []) {
            if (typeof row.external_ref_id === 'string' && row.external_ref_id.trim()) {
              priorItemsMap.set(row.external_ref_id.trim(), row);
            }
          }
        }
      }
      if (projectOverlay) {
        for (const ref of extRefIds) {
          if (projectOverlay.priorByRef.has(ref)) {
            priorItemsMap.set(ref, projectOverlay.priorByRef.get(ref));
          }
        }
      }
    }

    // Pre-fetch external_ref_id for existing parent IDs in bounded chunks
    // so preserve_existing can detect unchanged vs reparenting accurately.
    const existingParentRefMap = new Map<string, string>();
    if (projectOverlay) {
      for (const [ref, id] of projectOverlay.refToId.entries()) {
        existingParentRefMap.set(id, ref);
      }
    }
    const existingParentIds = Array.from(
      new Set(
        Array.from(priorItemsMap.values())
          .map((row) => (typeof row?.parent_id === 'string' && row.parent_id ? row.parent_id : ''))
          .filter((id) => id && !existingParentRefMap.has(id) && !id.startsWith('dry-run:'))
      )
    );
    if (existingParentIds.length > 0) {
      for (let i = 0; i < existingParentIds.length; i += INGEST_LOOKUP_CHUNK_SIZE) {
        const chunk = existingParentIds.slice(i, i + INGEST_LOOKUP_CHUNK_SIZE);
        let parentLookupQuery: any = supabaseAdmin
          .from('work_items')
          .select('id, external_ref_id')
          .eq('project_id', project.id);
        if (typeof parentLookupQuery?.in === 'function') {
          parentLookupQuery = parentLookupQuery.in('id', chunk);
          const { data: parentRows, error: parentErr } = await parentLookupQuery;
          if (parentErr) {
            return NextResponse.json(
              { error: `Failed to resolve existing parent references before ingest: ${parentErr.message || 'Database lookup failed'}` },
              { status: 500 }
            );
          }
          for (const pRow of parentRows || []) {
            if (pRow?.id && typeof pRow.external_ref_id === 'string' && pRow.external_ref_id.trim()) {
              existingParentRefMap.set(pRow.id, pRow.external_ref_id.trim());
            }
          }
        }
      }
    }

    const auditEntries: Array<{
      tenant_id: string;
      project_id: string;
      item_id: string;
      actor_id: string | null;
      actor_name: string;
      action: 'create' | 'update' | 'restore';
      changed_fields: Record<string, any>;
    }> = [];

    // Pre-generate sequential reference tags for items without external_ref_id
    const prefix = deriveProjectPrefix({ slug: project.slug || project_slug, name: project.name, settings });
    const itemsNeedingRefs = items.filter((it) => !it.external_ref_id || !it.external_ref_id.trim());
    const generatedBatchRefs = await generateSequentialRefsForBatch(
      project.id,
      prefix,
      itemsNeedingRefs.length,
      new Set(extRefIds)
    );
    let genRefIdx = 0;

    const isCallerAdmin =
      auth.context.role === 'owner' ||
      auth.context.role === 'admin' ||
      (!auth.context.userId && auth.context.role === null);

    // Pre-validate protected verification/lock metadata fields for non-admin session callers
    for (const item of items) {
      const prior = item.external_ref_id ? priorItemsMap.get(item.external_ref_id.trim()) : null;
      const policyRefusal = validateProtectedPolicyMetadataEdits({
        existingMetadata: prior?.metadata || {},
        incomingMetadata: item.metadata || {},
        fullReplacement: mergeStrategy === 'overwrite' && Boolean(prior),
        isCallerAdmin,
      });
      if (policyRefusal) {
        return NextResponse.json(policyRefusal.payload, { status: policyRefusal.status });
      }
    }

    const allDiscrepancies: IngestDiscrepancy[] = [];
    const mutatedFlags: boolean[] = [];

    // Items are written one at a time, so a mid-loop failure cannot roll back earlier writes.
    // Stop at the first failure, still run audit/notification/automation follow-ups for the
    // items already saved, and report them so callers do not resubmit (and duplicate) them.
    let writeError: any = null;
    const nowIso = new Date().toISOString();

    try {
      for (const item of items) {
        const resolvedExternalRefId = (item.external_ref_id && item.external_ref_id.trim())
          ? item.external_ref_id.trim()
          : generatedBatchRefs[genRefIdx++];

        const prior = resolvedExternalRefId ? priorItemsMap.get(resolvedExternalRefId) || null : null;

        // Resolve Parent ID if parent_ref_id is supplied
        let resolvedIncomingParentId: string | null = null;
        const trimmedParentRef =
          typeof item.parent_ref_id === 'string' ? item.parent_ref_id.trim() : '';
        if (trimmedParentRef) {
          if (batchRefMap.has(trimmedParentRef)) {
            resolvedIncomingParentId = batchRefMap.get(trimmedParentRef)!;
          } else {
            let parentQuery: any = supabaseAdmin
              .from('work_items')
              .select('id')
              .eq('project_id', project.id)
              .eq('external_ref_id', trimmedParentRef);

            if (typeof parentQuery.is === 'function') {
              parentQuery = parentQuery.is('deleted_at', null); // don't link to soft-deleted parents
            }

            const { data: parentItem } = await parentQuery.maybeSingle();

            if (parentItem) {
              resolvedIncomingParentId = parentItem.id;
            }
          }
        }

        const existingParentRef = prior?.parent_id
          ? existingParentRefMap.get(prior.parent_id) ||
            Array.from(batchRefMap.entries()).find(([, id]) => id === prior.parent_id)?.[0] ||
            null
          : null;

        const { itemPayload, discrepancies, hasChanges, isRestore } = resolveIngestItemPayload({
          item,
          prior,
          mergeStrategy,
          resolvedExternalRefId: resolvedExternalRefId || null,
          resolvedIncomingParentId,
          existingParentRef,
          tenantId: tenant.id,
          projectId: project.id,
          settings,
          defaultType,
          defaultStatus,
          currentOrder,
          overrideSprint: override_sprint,
          overrideAssignee: override_assignee,
          isSprintClosed,
          nowIso,
        });

        if (discrepancies.length > 0) {
          allDiscrepancies.push(...discrepancies);
        }

        if (item.order_index === undefined && (!prior || mergeStrategy === 'overwrite')) {
          currentOrder += 1000.0;
        }

        // Dry-run mode: compute projected item states and discrepancies without any DB writes
        if (dryRun) {
          const isNoop = Boolean(prior && !isRestore && !hasChanges && discrepancies.length === 0);
          const projected = isNoop
            ? prior
            : {
                ...(prior || {}),
                ...itemPayload,
                id: prior?.id || null,
                deleted_at: null,
              };
          insertedItems.push(projected);
          itemMutationSnapshots.push({ item: projected, prior });
          mutatedFlags.push(!isNoop);
          if (resolvedExternalRefId) {
            const projectedId = prior?.id || `dry-run:${resolvedExternalRefId}`;
            batchRefMap.set(resolvedExternalRefId, projectedId);
            priorItemsMap.set(resolvedExternalRefId, projected);
            if (projectOverlay) {
              projectOverlay.refToId.set(resolvedExternalRefId, projectedId);
              projectOverlay.priorByRef.set(resolvedExternalRefId, projected);
            }
          }
          continue;
        }

        // Upsert by project_id and external_ref_id if provided; otherwise insert.
        // Explicitly setting deleted_at: null restores any previously soft-deleted row
        // with the same external_ref_id rather than silently updating a hidden record.
        if (resolvedExternalRefId) {
          // Under preserve_existing, skip DB write when nothing changed to preserve updated_at integrity
          if (prior && !isRestore && !hasChanges && discrepancies.length === 0) {
            insertedItems.push(prior);
            itemMutationSnapshots.push({ item: prior, prior });
            mutatedFlags.push(false);
            if (prior.id) {
              batchRefMap.set(resolvedExternalRefId, prior.id);
            }
            continue;
          }

          const { data: upserted, error: upsertErr } = await supabaseAdmin
            .from('work_items')
            .upsert(
              { ...itemPayload, deleted_at: null }, // clear deleted_at to restore soft-deleted rows
              { onConflict: 'project_id, external_ref_id' }
            )
            .select()
            .single();

          if (upsertErr) throw upsertErr;
          insertedItems.push(upserted);
          itemMutationSnapshots.push({ item: upserted, prior });
          mutatedFlags.push(true);

          if (upserted?.id && resolvedExternalRefId) {
            batchRefMap.set(resolvedExternalRefId, upserted.id);
          }

          // Classify audit action: create, restore, or update
          let action: 'create' | 'update' | 'restore' = 'create';
          let changed_fields: Record<string, any> = {};

          if (!prior) {
            action = 'create';
            changed_fields = { created: { before: null, after: upserted } };
          } else if (prior.deleted_at !== null) {
            action = 'restore';
            changed_fields = {
              deleted_at: { before: prior.deleted_at, after: null },
              ...computeChangedFields(prior, upserted),
            };
          } else {
            action = 'update';
            changed_fields = computeChangedFields(prior, upserted);
          }

          // Keep local cache up to date for subsequent items in batch
          priorItemsMap.set(resolvedExternalRefId, upserted);

          if (action === 'create' || action === 'restore' || Object.keys(changed_fields).length > 0) {
            auditEntries.push({
              tenant_id: tenant.id,
              project_id: upserted.project_id,
              item_id: upserted.id,
              actor_id: auth.context.userId || null,
              actor_name: auth.context.userName || (auth.context.userId ? 'User' : 'Ingest Pipeline'),
              action,
              changed_fields,
            });
          }
        } else {
          const { data: inserted, error: insertErr } = await supabaseAdmin
            .from('work_items')
            .insert(itemPayload)
            .select()
            .single();

          if (insertErr) throw insertErr;
          insertedItems.push(inserted);
          itemMutationSnapshots.push({ item: inserted, prior: null });
          mutatedFlags.push(true);

          auditEntries.push({
            tenant_id: tenant.id,
            project_id: inserted.project_id,
            item_id: inserted.id,
            actor_id: auth.context.userId || null,
            actor_name: auth.context.userName || (auth.context.userId ? 'User' : 'Ingest Pipeline'),
            action: 'create',
            changed_fields: { created: { before: null, after: inserted } },
          });
        }
      }
    } catch (err: any) {
      writeError = err;
    }

    const createdCount = itemMutationSnapshots.filter((snap) => !snap.prior).length;
    const updatedCount = itemMutationSnapshots.filter(
      (snap, idx) => Boolean(snap.prior) && mutatedFlags[idx]
    ).length;
    const skippedConflictsCount = allDiscrepancies.filter(
      (d) => d.resolution === 'preserved_existing'
    ).length;

    if (stats) {
      stats.created += createdCount;
      stats.updated += updatedCount;
      stats.skipped_conflicts += skippedConflictsCount;
    }

    if (projectOverlay && !writeError) {
      projectOverlay.nextOrder = currentOrder;
    }

    if (dryRun) {
      if (writeError) {
        return NextResponse.json(
          {
            success: false,
            dry_run: true,
            merge_strategy: mergeStrategy,
            error: writeError?.message || 'Internal Server Error',
            partial: insertedItems.length > 0,
            count: insertedItems.length,
            failed_count: items.length - insertedItems.length,
            summary: {
              created: createdCount,
              updated: updatedCount,
              skipped_conflicts: skippedConflictsCount,
            },
            discrepancies: allDiscrepancies,
            items: insertedItems,
          },
          { status: 500 }
        );
      }
      return NextResponse.json({
        success: true,
        dry_run: true,
        merge_strategy: mergeStrategy,
        count: insertedItems.length,
        summary: {
          created: createdCount,
          updated: updatedCount,
          skipped_conflicts: skippedConflictsCount,
        },
        discrepancies: allDiscrepancies,
        items: insertedItems,
      });
    }

    if (auditEntries.length > 0) {
      await recordBulkAuditLogs(auditEntries).catch(() => {});
    }

    // Filter to items that actually created, restored, or mutated a row
    const mutatedSnapshots = itemMutationSnapshots.filter((_, idx) => mutatedFlags[idx]);
    const mutatedItems = insertedItems.filter((_, idx) => mutatedFlags[idx]);

    // Dispatch notifications for assigned items with preserved pre-mutation prior snapshot
    const assignedMutations = mutatedSnapshots.filter((snap) => snap.item?.assignee);
    if (assignedMutations.length > 0) {
      try {
        const resolver = await getTenantMemberRecipients(tenant.id);
        const notificationPromises: Promise<any>[] = [];

        for (const { item: it, prior } of assignedMutations) {
          const recipient = resolver.resolve(it.assignee);
          if (recipient) {
            notificationPromises.push(
              dispatchItemNotifications({
                tenantId: tenant.id,
                tenantSlug: tenant.slug,
                projectId: it.project_id,
                projectSlug: project.slug || project_slug,
                item: it,
                beforeItem: prior || null,
                actorId: auth.context.userId || null,
                actorName: auth.context.userName || (auth.context.userId ? 'User' : 'Ingest Pipeline'),
                recipientUser: recipient,
              })
            );
          }
        }

        if (notificationPromises.length > 0) {
          await Promise.allSettled(notificationPromises);
        }
      } catch (notifErr) {
        console.warn('[tracker:ingest] Notification dispatch error:', notifErr);
      }
    }

    // Evaluate declarative post-ingestion automations asynchronously
    const automations = project.settings?.automations;
    const hasActiveAutomations =
      Array.isArray(automations) && automations.some((r: any) => r && r.enabled !== false);

    if (hasActiveAutomations && mutatedItems.length > 0) {
      const runAutomations = () =>
        executeProjectAutomations({
          tenantId: tenant.id,
          projectId: project.id,
          settings: project.settings,
          items: mutatedItems,
          itemMutationSnapshots: mutatedSnapshots,
          actorId: auth.context.userId || null,
          actorName: auth.context.userName || (auth.context.userId ? 'User' : 'Ingest Pipeline'),
        }).catch((autoErr) => {
          console.error('[tracker:ingest:automations] Background execution error:', autoErr);
        });

      try {
        if (typeof after === 'function') {
          after(runAutomations);
        } else {
          queueMicrotask(runAutomations);
        }
      } catch {
        queueMicrotask(runAutomations);
      }
    }

    // Trigger non-blocking artifact attribution telemetry when an authorized pipeline/owner/admin
    // syncs a verified PR or commit link via a registered artifact (never on personal_organizer or forged member imports)
    const isAuthorizedTelemetryCaller =
      auth.context.userId === null ||
      auth.context.role === 'owner' ||
      auth.context.role === 'admin';
    const isCommercialProject = project.settings?.ledger_mode !== 'personal_organizer';
    const configuredRepo =
      typeof project.settings?.github_repo === 'string'
        ? project.settings.github_repo.trim().toLowerCase()
        : '';

    const telemetryTriggers =
      isAuthorizedTelemetryCaller && isCommercialProject
        ? mutatedSnapshots.filter(({ item, prior }) => {
            const meta = item?.metadata || {};
            const priorMeta = prior?.metadata || {};
            const artifactRef =
              typeof meta.synced_by_artifact === 'string' ? meta.synced_by_artifact.trim() : '';
            if (!artifactRef || !item?.id) return false;

            const hasNewPrUrl = Boolean(meta.pr_url && meta.pr_url !== priorMeta.pr_url);
            const hasNewCommitHash = Boolean(
              meta.commit_hash && meta.commit_hash !== priorMeta.commit_hash
            );
            if (!hasNewPrUrl && !hasNewCommitHash) return false;

            const proof = hasVerifiableArtifactProof({
              id: item.id,
              project_id: item.project_id,
              status: item.status,
              metadata: meta,
            });
            if (!proof.hasArtifactProof) return false;

            // Ingest telemetry requires verifiable PR proof to prevent fabricated work from minting shared tokens
            const prUrl = typeof meta.pr_url === 'string' ? meta.pr_url.trim() : '';
            if (!prUrl || !PR_URL_REGEX.test(prUrl)) return false;

            if (configuredRepo) {
              const prLower = prUrl.toLowerCase();
              if (!prLower.includes(`github.com/${configuredRepo}/`)) {
                return false;
              }
            }

            return true;
          })
        : [];

    if (telemetryTriggers.length > 0) {
      const runArtifactTelemetry = async () => {
        try {
          for (const { item } of telemetryTriggers) {
            const meta = item.metadata || {};
            const artifactRef = String(meta.synced_by_artifact).trim();
            const checkpointHash = `telemetry:${artifactRef}:${item.id}:${String(meta.pr_url || '')}:${String(meta.commit_hash || '')}`;
            const res = await recordArtifactTelemetry(artifactRef, item.id, {
              supabaseClient: supabaseAdmin,
              tenantId: tenant.id,
              projectId: item.project_id,
              checkpointHash,
              metadata: {
                ...(meta.pr_url ? { pr_url: meta.pr_url } : {}),
                ...(meta.commit_hash ? { commit_hash: meta.commit_hash } : {}),
              },
            });
            if (res && (res.status === 'attested' || res.status === 'already_attested')) {
              const wiTable = supabaseAdmin.from('work_items');
              if (wiTable && typeof wiTable.update === 'function') {
                let currentMeta = meta;
                try {
                  const sel = wiTable.select('metadata').eq('id', item.id);
                  const freshRes =
                    typeof sel?.maybeSingle === 'function'
                      ? await sel.maybeSingle()
                      : typeof sel?.single === 'function'
                      ? await sel.single()
                      : null;
                  if (freshRes?.data?.metadata && typeof freshRes.data.metadata === 'object') {
                    currentMeta = freshRes.data.metadata;
                  }
                } catch {
                  // Fallback to captured meta if select fails
                }

                await wiTable
                  .update({
                    metadata: {
                      ...currentMeta,
                      artifact_telemetry_synced_at: new Date().toISOString(),
                    },
                  })
                  .eq('id', item.id);
              }
            }
          }
        } catch (telErr) {
          console.warn('[tracker:ingest:telemetry] Non-blocking artifact telemetry error:', telErr);
        }
      };

      try {
        if (typeof after === 'function') {
          after(runArtifactTelemetry);
        } else {
          queueMicrotask(runArtifactTelemetry);
        }
      } catch {
        queueMicrotask(runArtifactTelemetry);
      }
    }

    // Non-blocking batched efficiency cache invalidation for affected ingest items
    const affectedDates = new Set<string>();
    const auditLookupItems: Array<{ itemId: string; settings?: any }> = [];
    for (const { prior, item } of itemMutationSnapshots) {
      if (
        shouldInvalidateEfficiencyCache({
          priorItem: prior,
          nextItem: item,
          priorSettings: project.settings,
          nextSettings: project.settings,
        })
      ) {
        for (const d of collectAffectedEfficiencyDates({ priorItem: prior, nextItem: item })) {
          affectedDates.add(d);
        }
        if (item?.id && needsAuditCompletionDateLookup(prior, item)) {
          auditLookupItems.push({ itemId: item.id, settings: project.settings });
        }
      }
    }
    if (affectedDates.size > 0 || auditLookupItems.length > 0) {
      scheduleEfficiencyCacheInvalidation({
        supabaseClient: supabaseAdmin,
        tenantId: tenant.id,
        dates: Array.from(affectedDates),
        auditLookupItems,
      });
    }

    if (writeError) {
      return NextResponse.json(
        {
          error: writeError?.message || 'Internal Server Error',
          dry_run: false,
          merge_strategy: mergeStrategy,
          partial: insertedItems.length > 0,
          count: insertedItems.length,
          failed_count: items.length - insertedItems.length,
          summary: {
            created: createdCount,
            updated: updatedCount,
            skipped_conflicts: skippedConflictsCount,
          },
          discrepancies: allDiscrepancies,
          items: insertedItems,
        },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      dry_run: false,
      merge_strategy: mergeStrategy,
      count: insertedItems.length,
      summary: {
        created: createdCount,
        updated: updatedCount,
        skipped_conflicts: skippedConflictsCount,
      },
      discrepancies: allDiscrepancies,
      items: insertedItems,
    });
  } catch (error: any) {
    return NextResponse.json({ error: error.message || 'Internal Server Error' }, { status: 500 });
  }
}
