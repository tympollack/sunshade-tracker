import { attestAndMintEfficiencyYield, enqueueMintAttestation } from '@/lib/services/efficiencyMintBridge';
import { isItemCompletedInSettings } from '@/lib/sprint-utils';
import { classifyMintFailure, type MutationWarning } from '@/lib/service-refusal';
import type { ProjectSettings } from '@/types/tracker';

export interface CompletionSideEffectsResult {
  item: any;
  warnings: MutationWarning[];
}

/**
 * Executes downstream economic/minting attestation side effects after an item
 * transitions into a completed status. Never rolls back or blocks the operational
 * `complete` transition; any refusal or outage is captured in item metadata and
 * surfaced via `warnings`.
 */
export async function executeNonBlockingCompletionSideEffects(params: {
  supabaseClient: any;
  tenantId: string;
  priorItem: any;
  updatedItem: any;
  projectSettings?: ProjectSettings | Record<string, any> | null;
  priorProjectSettings?: ProjectSettings | Record<string, any> | null;
}): Promise<CompletionSideEffectsResult> {
  const {
    supabaseClient,
    tenantId,
    priorItem,
    updatedItem,
    projectSettings,
    priorProjectSettings,
  } = params;

  const priorEffectiveSettings = (priorProjectSettings ?? projectSettings) as ProjectSettings;
  const wasCompleted = priorItem
    ? isItemCompletedInSettings(priorItem.status, priorEffectiveSettings)
    : false;
  const isNowCompleted = isItemCompletedInSettings(updatedItem?.status, projectSettings as ProjectSettings);

  if (wasCompleted || !isNowCompleted) {
    return { item: updatedItem, warnings: [] };
  }

  const warnings: MutationWarning[] = [];

  try {
    // Asynchronous pipeline: completion enqueues into tracker.mint_attestation_outbox
    // and returns immediately. The scheduled drain (cron replay) contacts the engine;
    // execution-time re-validation there and in the engine RPC stays authoritative.
    const mintResult = await enqueueMintAttestation(
      supabaseClient,
      {
        ...updatedItem,
        tenant_id: updatedItem.tenant_id ?? tenantId,
        project_ledger_mode: (projectSettings as any)?.ledger_mode,
      },
      { tenantId, projectSettings: (projectSettings as Record<string, any>) || null }
    );

    const nowIso = new Date().toISOString();
    const status = String(mintResult?.status || '');

    if (status === 'pending') {
      const patchedItem = await persistMintMetadataBestEffort(
        supabaseClient,
        tenantId,
        updatedItem,
        {
          mint_authorized: true,
          mint_authorized_at: nowIso,
          mint_status: 'pending',
          mint_queued_at: nowIso,
        },
        ['mint_error']
      );
      return { item: patchedItem, warnings };
    }

    if (status === 'refused' || status === 'deferred' || status === 'failed') {
      const classified = classifyMintFailure(mintResult);
      const mintFields = {
        mint_authorized: true,
        mint_authorized_at: nowIso,
        mint_status: classified.mintStatus,
        mint_error: classified.mintError,
        mint_attempted_at: nowIso,
      };
      const patchedItem = await persistMintMetadataBestEffort(
        supabaseClient,
        tenantId,
        updatedItem,
        mintFields
      );
      warnings.push({
        code: classified.warningCode,
        message: `Item marked complete, but token minting/attestation was ${classified.mintStatus}: ${classified.mintError}`,
        mint_status: classified.mintStatus,
        details: {
          work_item_id: updatedItem.id,
          mint_status: classified.mintStatus,
          mint_error: classified.mintError,
        },
      });
      return { item: patchedItem, warnings };
    }

    if (status && status !== 'skipped') {
      const patchedItem = await persistMintMetadataBestEffort(
        supabaseClient,
        tenantId,
        updatedItem,
        {
          mint_authorized: true,
          mint_authorized_at: nowIso,
          mint_status: 'attested',
          mint_attempted_at: nowIso,
        },
        ['mint_error']
      );
      return { item: patchedItem, warnings };
    }

    return { item: updatedItem, warnings };
  } catch (err: any) {
    const nowIso = new Date().toISOString();
    const classified = classifyMintFailure(err);
    const mintFields = {
      mint_authorized: true,
      mint_authorized_at: nowIso,
      mint_status: classified.mintStatus,
      mint_error: classified.mintError,
      mint_attempted_at: nowIso,
    };
    const patchedItem = await persistMintMetadataBestEffort(
      supabaseClient,
      tenantId,
      updatedItem,
      mintFields
    );
    warnings.push({
      code: classified.warningCode,
      message: `Item marked complete, but token minting/attestation ${classified.mintStatus}: ${classified.mintError}`,
      mint_status: classified.mintStatus,
      details: {
        work_item_id: updatedItem.id,
        mint_status: classified.mintStatus,
        mint_error: classified.mintError,
      },
    });
    return { item: patchedItem, warnings };
  }
}

export interface RetryMintAttestationResult {
  success: boolean;
  status: string;
  code?: 'MINT_DEFERRED' | 'MINT_REFUSED' | 'MINT_FAILED';
  error?: string;
  reason?: string;
  item: any;
  attestation?: any;
  warnings: MutationWarning[];
}

/**
 * Manually retries Bounty Engine attestation for a previously completed work item
 * (e.g. an item previously marked with `MINT_FAILED` / `MINT_DEFERRED` / `MINT_REFUSED`),
 * updating `work_items.metadata` and `tracker.mint_attestation_outbox` idempotently.
 */
export async function retryWorkItemMintAttestation(params: {
  supabaseClient: any;
  tenantId: string;
  item: any;
  projectSettings?: ProjectSettings | Record<string, any> | null;
  bountyEngineUrl?: string;
  serviceToken?: string;
  fetchFn?: typeof fetch;
}): Promise<RetryMintAttestationResult> {
  const { supabaseClient, tenantId, item, projectSettings, bountyEngineUrl, serviceToken, fetchFn } =
    params;

  if (!isItemCompletedInSettings(item?.status, projectSettings as ProjectSettings)) {
    return {
      success: false,
      status: 'not_completed',
      error: 'Work item must be in a completed status to retry mint attestation.',
      item,
      warnings: [],
    };
  }

  try {
    // Manual retry re-arms the automatic retry budget: a human intervening
    // restarts the attempts counter, so rows that hit the terminal cap can
    // resurrect instead of re-terminalizing on their next failure.
    try {
      const trackerClient =
        typeof supabaseClient?.schema === 'function'
          ? supabaseClient.schema('tracker') || supabaseClient
          : supabaseClient;
      const outboxTable: any = trackerClient?.from?.('mint_attestation_outbox');
      if (outboxTable && typeof outboxTable.update === 'function') {
        const nowIso = new Date().toISOString();
        let resetQuery: any = outboxTable.update({
          attempts: 0,
          next_retry_at: nowIso,
          updated_at: nowIso,
        });
        if (typeof resetQuery?.eq === 'function') {
          resetQuery = resetQuery.eq('work_item_id', item.id);
        }
        await resetQuery;
      }
    } catch {
      // A missing outbox row or reset failure must not block the retry.
    }

    const mintResult: any = await attestAndMintEfficiencyYield(
      supabaseClient,
      {
        ...item,
        tenant_id: item.tenant_id ?? tenantId,
        project_ledger_mode: (projectSettings as any)?.ledger_mode,
      },
      {
        tenantId,
        projectSettings: (projectSettings as Record<string, any>) || null,
        bountyEngineUrl,
        serviceToken,
        fetchFn,
      }
    );

    const status = String(mintResult?.status || '');
    if (status === 'refused' || status === 'deferred' || status === 'failed') {
      const classified = classifyMintFailure(mintResult);
      const patchedItem = await persistMintMetadataBestEffort(
        supabaseClient,
        tenantId,
        item,
        {
          mint_status: classified.mintStatus,
          mint_error: classified.mintError,
          mint_attempted_at: new Date().toISOString(),
        }
      );
      const warning: MutationWarning = {
        code: classified.warningCode,
        message: `Token minting/attestation ${classified.mintStatus}: ${classified.mintError}`,
        mint_status: classified.mintStatus,
        details: {
          work_item_id: item.id,
          mint_status: classified.mintStatus,
          mint_error: classified.mintError,
        },
      };
      return {
        success: false,
        status: classified.mintStatus,
        code: classified.warningCode,
        error: classified.mintError,
        item: patchedItem,
        warnings: [warning],
      };
    }

    if (status === 'skipped') {
      const hasStaleMintFailure = Boolean(item?.metadata?.mint_status || item?.metadata?.mint_error);
      const patchedItem = hasStaleMintFailure
        ? await persistMintMetadataBestEffort(
            supabaseClient,
            tenantId,
            item,
            {
              mint_status: 'skipped',
              mint_attempted_at: new Date().toISOString(),
            },
            ['mint_error']
          )
        : item;
      return {
        success: true,
        status: 'skipped',
        reason: mintResult?.reason || 'Work item is not eligible for token minting.',
        item: patchedItem,
        warnings: [],
      };
    }

    const patchedItem = await persistMintMetadataBestEffort(
      supabaseClient,
      tenantId,
      item,
      {
        mint_status: 'attested',
        mint_attempted_at: new Date().toISOString(),
      },
      ['mint_error']
    );
    return {
      success: true,
      status: status || 'attested',
      attestation: mintResult?.attestation,
      ...(mintResult?.reason ? { reason: mintResult.reason } : {}),
      item: patchedItem,
      warnings: [],
    };
  } catch (err: any) {
    const classified = classifyMintFailure(err);
    const patchedItem = await persistMintMetadataBestEffort(
      supabaseClient,
      tenantId,
      item,
      {
        mint_status: classified.mintStatus,
        mint_error: classified.mintError,
        mint_attempted_at: new Date().toISOString(),
      }
    );
    const warning: MutationWarning = {
      code: classified.warningCode,
      message: `Token minting/attestation ${classified.mintStatus}: ${classified.mintError}`,
      mint_status: classified.mintStatus,
      details: {
        work_item_id: item.id,
        mint_status: classified.mintStatus,
        mint_error: classified.mintError,
      },
    };
    return {
      success: false,
      status: classified.mintStatus,
      code: classified.warningCode,
      error: classified.mintError,
      item: patchedItem,
      warnings: [warning],
    };
  }
}

/**
 * Checks server-owned database tables (`tracker.ai_usage_logs` and `public.efficiency_mint_attestations`)
 * for verified artifact provenance tied to a work item.
 */
export async function hasVerifiedDbArtifactProvenance(
  supabaseClient: any,
  tenantId: string,
  itemId: string
): Promise<boolean> {
  if (!supabaseClient || !tenantId || !itemId) return false;

  try {
    const trackerClient =
      typeof supabaseClient.schema === 'function'
        ? supabaseClient.schema('tracker') || supabaseClient
        : supabaseClient;
    const logsTable = trackerClient?.from?.('ai_usage_logs');
    if (logsTable && typeof logsTable.select === 'function') {
      let q: any = logsTable.select('id');
      if (typeof q?.eq === 'function') q = q.eq('tenant_id', tenantId);
      if (typeof q?.eq === 'function') q = q.eq('work_item_id', itemId);
      if (typeof q?.limit === 'function') q = q.limit(1);
      const res = await q;
      if (!res?.error && Array.isArray(res?.data) && res.data.length > 0) {
        return true;
      }
    }
  } catch {
    // Best-effort check when table is unavailable in legacy mocks
  }

  try {
    const publicClient =
      typeof supabaseClient.schema === 'function'
        ? supabaseClient.schema('public') || supabaseClient
        : supabaseClient;
    const attTable = publicClient?.from?.('efficiency_mint_attestations');
    if (attTable && typeof attTable.select === 'function') {
      let q: any = attTable.select('id, status');
      if (typeof q?.eq === 'function') q = q.eq('tenant_id', tenantId);
      if (typeof q?.eq === 'function') q = q.eq('work_item_id', itemId);
      if (typeof q?.in === 'function') q = q.in('status', ['attested', 'minted']);
      if (typeof q?.limit === 'function') q = q.limit(1);
      const res = await q;
      if (!res?.error && Array.isArray(res?.data) && res.data.length > 0) {
        return true;
      }
    }
  } catch {
    // Best-effort check when table is unavailable in legacy mocks
  }

  return false;
}

async function fetchLatestItemRowForMintMerge(
  trackerClient: any,
  tenantId: string,
  itemId: string
): Promise<{ metadata?: Record<string, any>; updated_at?: string; deleted_at?: string | null } | null> {
  try {
    const table = trackerClient?.from?.('work_items');
    if (!table || typeof table.select !== 'function') return null;
    let q: any = table.select('id, metadata, updated_at, deleted_at');
    if (typeof q?.eq === 'function') q = q.eq('id', itemId);
    if (typeof q?.eq === 'function') q = q.eq('tenant_id', tenantId);
    if (typeof q?.is === 'function') q = q.is('deleted_at', null);
    const res =
      typeof q?.maybeSingle === 'function'
        ? await q.maybeSingle()
        : typeof q?.single === 'function'
        ? await q.single()
        : await q;
    if (res?.error) {
      return null;
    }
    if (res?.data && typeof res.data === 'object' && !res.data.deleted_at) {
      return res.data;
    }
  } catch {
    return null;
  }
  return null;
}

export async function persistMintMetadataBestEffort(
  supabaseClient: any,
  tenantId: string,
  updatedItem: any,
  mintFields: Record<string, any>,
  clearKeys: string[] = []
): Promise<any> {
  const trackerClient =
    supabaseClient && typeof supabaseClient.schema === 'function'
      ? supabaseClient.schema('tracker') || supabaseClient
      : supabaseClient;

  try {
    const table = trackerClient?.from?.('work_items');
    if (table && typeof table.update === 'function') {
      const MAX_ATTEMPTS = 2;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const fresh = await fetchLatestItemRowForMintMerge(trackerClient, tenantId, updatedItem.id);
        // Never overwrite metadata without a successful fresh read and a valid optimistic version predicate
        if (!fresh || !fresh.updated_at) {
          break;
        }

        const baseMeta: Record<string, any> =
          fresh.metadata && typeof fresh.metadata === 'object' ? { ...fresh.metadata } : {};
        for (const key of clearKeys) {
          delete baseMeta[key];
        }
        const mergedMetadata: Record<string, any> = {
          ...baseMeta,
          ...mintFields,
        };

        let q: any = table.update({
          metadata: mergedMetadata,
          updated_at: new Date().toISOString(),
        });
        if (typeof q?.eq === 'function') q = q.eq('id', updatedItem.id);
        if (typeof q?.eq === 'function') q = q.eq('tenant_id', tenantId);
        if (typeof q?.eq === 'function') q = q.eq('updated_at', fresh.updated_at);
        if (typeof q?.is === 'function') q = q.is('deleted_at', null);
        if (typeof q?.select === 'function') {
          q = q.select('*');
        }
        const res =
          typeof q?.maybeSingle === 'function'
            ? await q.maybeSingle()
            : typeof q?.single === 'function'
            ? await q.single()
            : await q;

        if (res?.error) {
          break;
        }

        const row = Array.isArray(res?.data) ? res.data[0] : res?.data;
        if (row && typeof row === 'object') {
          const rowMeta: Record<string, any> =
            row.metadata && typeof row.metadata === 'object' ? { ...row.metadata } : {};
          for (const key of clearKeys) {
            delete rowMeta[key];
          }
          return {
            ...updatedItem,
            ...row,
            metadata:
              row.metadata && typeof row.metadata === 'object'
                ? { ...rowMeta, ...mintFields }
                : mergedMetadata,
          };
        }

        // If optimistic updated_at guard missed because another edit landed concurrently, retry once
        if (attempt === 0) {
          continue;
        }
        break;
      }
    }
  } catch {
    // Non-blocking: operational completion remains persisted even if metadata annotation fails
  }

  return updatedItem;
}
