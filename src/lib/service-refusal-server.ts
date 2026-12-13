import { attestAndMintEfficiencyYield } from '@/lib/services/efficiencyMintBridge';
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
}): Promise<CompletionSideEffectsResult> {
  const { supabaseClient, tenantId, priorItem, updatedItem, projectSettings } = params;

  const wasCompleted = priorItem
    ? isItemCompletedInSettings(priorItem.status, projectSettings as ProjectSettings)
    : false;
  const isNowCompleted = isItemCompletedInSettings(updatedItem?.status, projectSettings as ProjectSettings);

  if (wasCompleted || !isNowCompleted) {
    return { item: updatedItem, warnings: [] };
  }

  const warnings: MutationWarning[] = [];

  try {
    const mintResult: any = await attestAndMintEfficiencyYield(
      supabaseClient,
      {
        ...updatedItem,
        project_ledger_mode: (projectSettings as any)?.ledger_mode,
      },
      { tenantId, projectSettings: (projectSettings as Record<string, any>) || null }
    );

    const status = String(mintResult?.status || '');
    if (status === 'refused' || status === 'deferred' || status === 'failed') {
      const classified = classifyMintFailure(mintResult);
      const mintFields = {
        mint_status: classified.mintStatus,
        mint_error: classified.mintError,
        mint_attempted_at: new Date().toISOString(),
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
          mint_status: classified.mintStatus,
          mint_error: classified.mintError,
        },
      });
      return { item: patchedItem, warnings };
    }

    return { item: updatedItem, warnings };
  } catch (err: any) {
    const classified = classifyMintFailure(err);
    const mintFields = {
      mint_status: classified.mintStatus,
      mint_error: classified.mintError,
      mint_attempted_at: new Date().toISOString(),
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
        mint_status: classified.mintStatus,
        mint_error: classified.mintError,
      },
    });
    return { item: patchedItem, warnings };
  }
}

async function fetchLatestItemRowForMintMerge(
  trackerClient: any,
  tenantId: string,
  itemId: string
): Promise<{ metadata?: Record<string, any>; updated_at?: string } | null> {
  try {
    const table = trackerClient?.from?.('work_items');
    if (!table || typeof table.select !== 'function') return null;
    let q: any = table.select('id, metadata, updated_at');
    if (typeof q?.eq === 'function') q = q.eq('id', itemId);
    if (typeof q?.eq === 'function') q = q.eq('tenant_id', tenantId);
    const res =
      typeof q?.maybeSingle === 'function'
        ? await q.maybeSingle()
        : typeof q?.single === 'function'
        ? await q.single()
        : await q;
    if (res?.data && typeof res.data === 'object') {
      return res.data;
    }
  } catch {
    // Fall back to captured item metadata in legacy mocks
  }
  return null;
}

async function persistMintMetadataBestEffort(
  supabaseClient: any,
  tenantId: string,
  updatedItem: any,
  mintFields: { mint_status: string; mint_error: string; mint_attempted_at: string }
): Promise<any> {
  const trackerClient =
    supabaseClient && typeof supabaseClient.schema === 'function'
      ? supabaseClient.schema('tracker') || supabaseClient
      : supabaseClient;

  let mergedMetadata: Record<string, any> = {
    ...(updatedItem.metadata || {}),
    ...mintFields,
  };

  try {
    const table = trackerClient?.from?.('work_items');
    if (table && typeof table.update === 'function') {
      const MAX_ATTEMPTS = 2;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const fresh = await fetchLatestItemRowForMintMerge(trackerClient, tenantId, updatedItem.id);
        const baseMeta =
          fresh?.metadata && typeof fresh.metadata === 'object'
            ? fresh.metadata
            : updatedItem.metadata && typeof updatedItem.metadata === 'object'
            ? updatedItem.metadata
            : {};
        mergedMetadata = {
          ...baseMeta,
          ...mintFields,
        };

        let q: any = table.update({
          metadata: mergedMetadata,
          updated_at: new Date().toISOString(),
        });
        if (typeof q?.eq === 'function') q = q.eq('id', updatedItem.id);
        if (typeof q?.eq === 'function') q = q.eq('tenant_id', tenantId);
        if (fresh?.updated_at && typeof q?.eq === 'function') {
          q = q.eq('updated_at', fresh.updated_at);
        }
        if (typeof q?.select === 'function') {
          q = q.select('*');
        }
        const res =
          typeof q?.maybeSingle === 'function'
            ? await q.maybeSingle()
            : typeof q?.single === 'function'
            ? await q.single()
            : await q;

        const row = Array.isArray(res?.data) ? res.data[0] : res?.data;
        if (row && typeof row === 'object') {
          return {
            ...updatedItem,
            ...row,
            metadata:
              row.metadata && typeof row.metadata === 'object'
                ? { ...row.metadata, ...mintFields }
                : mergedMetadata,
          };
        }

        // If optimistic updated_at guard missed because another edit landed concurrently, retry once
        if (fresh?.updated_at && !res?.error && attempt === 0) {
          continue;
        }
        break;
      }
    }
  } catch {
    // Non-blocking: operational completion remains persisted even if metadata annotation fails
  }

  return {
    ...updatedItem,
    metadata: mergedMetadata,
  };
}
