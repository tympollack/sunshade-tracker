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
      { tenantId }
    );

    const status = String(mintResult?.status || '');
    if (status === 'refused' || status === 'deferred' || status === 'failed') {
      const classified = classifyMintFailure(mintResult);
      const nextMeta = {
        ...(updatedItem.metadata || {}),
        mint_status: classified.mintStatus,
        mint_error: classified.mintError,
        mint_attempted_at: new Date().toISOString(),
      };
      const patchedItem = await persistMintMetadataBestEffort(
        supabaseClient,
        tenantId,
        updatedItem,
        nextMeta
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
    const nextMeta = {
      ...(updatedItem.metadata || {}),
      mint_status: classified.mintStatus,
      mint_error: classified.mintError,
      mint_attempted_at: new Date().toISOString(),
    };
    const patchedItem = await persistMintMetadataBestEffort(
      supabaseClient,
      tenantId,
      updatedItem,
      nextMeta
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

async function persistMintMetadataBestEffort(
  supabaseClient: any,
  tenantId: string,
  updatedItem: any,
  nextMeta: Record<string, any>
): Promise<any> {
  try {
    const table = supabaseClient?.from?.('work_items');
    if (table && typeof table.update === 'function') {
      let q: any = table.update({
        metadata: nextMeta,
        updated_at: new Date().toISOString(),
      });
      if (typeof q?.eq === 'function') {
        q = q.eq('id', updatedItem.id);
      }
      if (typeof q?.eq === 'function') {
        q = q.eq('tenant_id', tenantId);
      }
      await q;
    }
  } catch {
    // Non-blocking: operational completion remains persisted even if metadata annotation fails
  }
  return {
    ...updatedItem,
    metadata: nextMeta,
  };
}
