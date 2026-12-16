import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { authenticate } from '@/lib/auth-guard';
import { recordAuditLog } from '@/lib/audit-log';
import { retryWorkItemMintAttestation } from '@/lib/service-refusal-server';
import { isItemCompletedInSettings } from '@/lib/sprint-utils';
import type { ProjectSettings } from '@/types/tracker';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUTHORIZED_MINT_STATUSES = new Set([
  'failed',
  'deferred',
  'refused',
  'pending',
  'attested',
]);

function isMissingOutboxTableError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '');
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    /relation .*mint_attestation_outbox.* does not exist|could not find the table/i.test(msg)
  );
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await authenticate(req);
  if (auth.errorResponse) return auth.errorResponse;
  const authCtx = auth.context;

  if (authCtx.role === 'viewer') {
    return NextResponse.json(
      { error: 'Workspace viewers have read-only access and cannot retry mint attestations.' },
      { status: 403 }
    );
  }

  const resolvedParams = await context.params;
  const itemId = resolvedParams?.id?.trim();

  if (!itemId) {
    return NextResponse.json({ error: 'Work item ID is required' }, { status: 400 });
  }

  let itemQuery: any = supabaseAdmin
    .from('work_items')
    .select('*')
    .eq('tenant_id', authCtx.tenant.id);

  if (UUID_REGEX.test(itemId)) {
    itemQuery = itemQuery.or(`id.eq.${itemId},external_ref_id.eq.${itemId}`);
  } else {
    itemQuery = itemQuery.eq('external_ref_id', itemId);
  }

  if (typeof itemQuery.is === 'function') {
    itemQuery = itemQuery.is('deleted_at', null);
  }

  const { data: item, error: itemErr } =
    typeof itemQuery.maybeSingle === 'function'
      ? await itemQuery.maybeSingle()
      : await itemQuery.single();

  if (itemErr) {
    return NextResponse.json(
      { error: `Failed to load work item: ${itemErr.message}` },
      { status: 500 }
    );
  }

  if (!item) {
    return NextResponse.json({ error: 'Work item not found' }, { status: 404 });
  }

  let projectSettings: ProjectSettings | null = null;
  if (item.project_id) {
    let projQuery: any = supabaseAdmin
      .from('projects')
      .select('id, settings')
      .eq('id', item.project_id)
      .eq('tenant_id', authCtx.tenant.id);

    if (typeof projQuery.is === 'function') {
      projQuery = projQuery.is('deleted_at', null);
    }

    const { data: proj, error: projErr } =
      typeof projQuery.maybeSingle === 'function'
        ? await projQuery.maybeSingle()
        : await projQuery.single();

    if (projErr) {
      return NextResponse.json(
        { error: `Failed to load project settings: ${projErr.message}` },
        { status: 500 }
      );
    }
    projectSettings = (proj?.settings as ProjectSettings) || null;
  }

  if (!isItemCompletedInSettings(item.status, projectSettings ?? undefined)) {
    return NextResponse.json(
      { error: 'Work item must be in a completed status to retry mint attestation.' },
      { status: 409 }
    );
  }

  // Verify the completion flow previously authorized a mint attempt for this work item
  // (prevents retrying items created directly as complete without passing completion checks).
  const rawMintStatus =
    typeof item.metadata?.mint_status === 'string'
      ? item.metadata.mint_status.trim().toLowerCase()
      : '';
  let outboxAuthorized = false;
  let outboxFallbackNeeded = false;

  const trackerClient =
    typeof (supabaseAdmin as any).schema === 'function'
      ? (supabaseAdmin as any).schema('tracker') || supabaseAdmin
      : supabaseAdmin;
  const outboxTable = trackerClient?.from?.('mint_attestation_outbox');

  if (outboxTable && typeof outboxTable.select === 'function') {
    let outboxQuery: any = outboxTable.select('id, status, work_item_id, tenant_id');
    if (typeof outboxQuery?.eq === 'function') {
      outboxQuery = outboxQuery.eq('work_item_id', item.id);
    }
    if (typeof outboxQuery?.eq === 'function') {
      outboxQuery = outboxQuery.eq('tenant_id', authCtx.tenant.id);
    }
    const outboxRes =
      typeof outboxQuery?.maybeSingle === 'function'
        ? await outboxQuery.maybeSingle()
        : typeof outboxQuery?.single === 'function'
        ? await outboxQuery.single()
        : await outboxQuery;

    if (outboxRes?.error) {
      if (isMissingOutboxTableError(outboxRes.error)) {
        // Compatibility fallback: when tracker.mint_attestation_outbox is not yet deployed,
        // verify server-protected mint_status metadata instead.
        outboxFallbackNeeded = true;
      } else {
        return NextResponse.json(
          { error: `Failed to verify mint attestation authorization: ${outboxRes.error.message}` },
          { status: 500 }
        );
      }
    } else {
      const outboxRow = Array.isArray(outboxRes?.data) ? outboxRes.data[0] : outboxRes?.data;
      outboxAuthorized = Boolean(outboxRow);
    }
  } else {
    // Compatibility fallback for minimal test clients without mint_attestation_outbox mock
    outboxFallbackNeeded = true;
  }

  const hasAuthorizedMintAttempt = outboxAuthorized || (outboxFallbackNeeded && AUTHORIZED_MINT_STATUSES.has(rawMintStatus));
  if (!hasAuthorizedMintAttempt) {
    return NextResponse.json(
      { error: 'Work item completion flow has not authorized a mint attestation attempt.' },
      { status: 409 }
    );
  }

  const result = await retryWorkItemMintAttestation({
    supabaseClient: supabaseAdmin,
    tenantId: authCtx.tenant.id,
    item,
    projectSettings,
  });

  await recordAuditLog({
    tenant_id: authCtx.tenant.id,
    project_id: item.project_id,
    item_id: item.id,
    actor_id: authCtx.userId || null,
    actor_name: authCtx.userName || (authCtx.userId ? 'User' : 'API Client'),
    action: 'update',
    changed_fields: {
      mint_retry: {
        before: {
          mint_status: item.metadata?.mint_status ?? null,
          mint_error: item.metadata?.mint_error ?? null,
        },
        after: {
          mint_status: result.item?.metadata?.mint_status ?? result.status,
          mint_error: result.item?.metadata?.mint_error ?? null,
        },
      },
    },
  }).catch(() => {});

  const httpStatus = result.success
    ? 200
    : result.status === 'refused'
    ? 422
    : 502;

  return NextResponse.json(
    {
      success: result.success,
      status: result.status,
      ...(result.code ? { code: result.code } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      item: result.item,
      ...(result.attestation ? { attestation: result.attestation } : {}),
      warnings: result.warnings,
    },
    { status: httpStatus }
  );
}
