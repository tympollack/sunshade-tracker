'use client';

import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info, RefreshCw } from 'lucide-react';
import type { WorkItem } from '@/types/tracker';

const MINT_FAILURE_STATUSES = new Set(['failed', 'deferred', 'refused', 'pending']);

const STATUS_BADGE_MAP: Record<string, string> = {
  failed: 'MINT_FAILED',
  deferred: 'MINT_DEFERRED',
  refused: 'MINT_REFUSED',
  pending: 'MINT_PENDING',
  attested: 'MINT_ATTESTED',
  skipped: 'MINT_SKIPPED',
};

export interface MintAttestationBannerProps {
  item: WorkItem;
  metadata?: Record<string, any>;
  tenantSlug?: string;
  isReadOnly?: boolean;
  isCompleted?: boolean;
  onRetryMint?: (
    item: WorkItem
  ) => Promise<{
    success: boolean;
    item?: WorkItem;
    error?: string;
    reason?: string;
    status?: string;
  } | void>;
  onMintRetried?: (updatedItem: WorkItem) => void;
}

export function MintAttestationBanner({
  item,
  metadata,
  tenantSlug,
  isReadOnly = false,
  isCompleted = true,
  onRetryMint,
  onMintRetried,
}: MintAttestationBannerProps) {
  const [isRetrying, setIsRetrying] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [retrySucceeded, setRetrySucceeded] = useState(false);
  const [skippedReason, setSkippedReason] = useState<string | null>(null);

  const effectiveMeta = metadata ?? item.metadata ?? {};
  const rawMintStatus =
    typeof effectiveMeta.mint_status === 'string'
      ? effectiveMeta.mint_status.trim().toLowerCase()
      : '';
  const mintError =
    typeof effectiveMeta.mint_error === 'string' && effectiveMeta.mint_error.trim()
      ? effectiveMeta.mint_error.trim()
      : null;
  const attemptedAt =
    typeof effectiveMeta.mint_attempted_at === 'string' && effectiveMeta.mint_attempted_at.trim()
      ? effectiveMeta.mint_attempted_at.trim()
      : null;

  useEffect(() => {
    setIsRetrying(false);
    setLocalError(null);
    setRetrySucceeded(false);
    setSkippedReason(null);
  }, [item.id]);

  useEffect(() => {
    if (MINT_FAILURE_STATUSES.has(rawMintStatus) || mintError) {
      setRetrySucceeded(false);
      setSkippedReason(null);
    }
  }, [rawMintStatus, mintError]);

  const hasFailureOrPending = MINT_FAILURE_STATUSES.has(rawMintStatus) || Boolean(mintError);
  if (!hasFailureOrPending && !retrySucceeded && !skippedReason) {
    return null;
  }

  const effectiveStatus = retrySucceeded
    ? 'attested'
    : skippedReason
    ? 'skipped'
    : rawMintStatus || (mintError ? 'failed' : 'pending');
  const badgeLabel = STATUS_BADGE_MAP[effectiveStatus] || 'MINT_FAILED';
  const isSuccessTone = effectiveStatus === 'attested';
  const isSkippedTone = effectiveStatus === 'skipped';
  const isAmberTone = effectiveStatus === 'deferred' || effectiveStatus === 'pending';

  const containerTone = isSuccessTone
    ? 'bg-emerald-950/70 border-emerald-500/50 text-emerald-100'
    : isSkippedTone
    ? 'bg-slate-900/90 border-slate-600/70 text-slate-200'
    : isAmberTone
    ? 'bg-amber-950/70 border-amber-500/50 text-amber-100'
    : 'bg-rose-950/70 border-rose-500/50 text-rose-100';

  const badgeTone = isSuccessTone
    ? 'bg-emerald-900/90 border-emerald-500/50 text-emerald-200'
    : isSkippedTone
    ? 'bg-slate-800 border-slate-500/50 text-slate-200'
    : isAmberTone
    ? 'bg-amber-900/90 border-amber-500/50 text-amber-200'
    : 'bg-rose-900/90 border-rose-500/50 text-rose-200';

  const displayError = localError || mintError;

  const handleRetryClick = async () => {
    if (isRetrying || isReadOnly || !isCompleted) return;
    setIsRetrying(true);
    setLocalError(null);
    setSkippedReason(null);

    try {
      if (onRetryMint) {
        const result = await onRetryMint(item);
        if (result && result.item) {
          onMintRetried?.(result.item);
        }
        if (result && result.success === false) {
          setRetrySucceeded(false);
          setLocalError(result.error || 'Mint attestation retry failed.');
        } else if (result && result.status === 'skipped') {
          setRetrySucceeded(false);
          setSkippedReason(
            result.reason || 'Mint attestation skipped: work item is not eligible for minting.'
          );
        } else {
          setRetrySucceeded(true);
        }
        return;
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (tenantSlug) {
        headers['x-tenant-slug'] = tenantSlug;
      }

      const res = await fetch(`/api/v1/items/${encodeURIComponent(item.id)}/retry-mint`, {
        method: 'POST',
        headers,
      });
      const data = await res.json().catch(() => null);

      if (data?.item) {
        onMintRetried?.(data.item);
      }

      if (!res.ok || data?.success === false) {
        setRetrySucceeded(false);
        setLocalError(
          (typeof data?.error === 'string' && data.error.trim()) ||
            `Retry failed (HTTP ${res.status})`
        );
        return;
      }

      if (data?.status === 'skipped') {
        setRetrySucceeded(false);
        setSkippedReason(
          (typeof data?.reason === 'string' && data.reason.trim()) ||
            'Mint attestation skipped: work item is not eligible for minting.'
        );
        return;
      }

      setRetrySucceeded(true);
    } catch (err: any) {
      setRetrySucceeded(false);
      setLocalError(err?.message || 'Network error while retrying mint attestation.');
    } finally {
      setIsRetrying(false);
    }
  };

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="mint-attestation-banner"
      className={`p-3 rounded-xl border text-xs flex items-start gap-2.5 ${containerTone}`}
    >
      {isSuccessTone ? (
        <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400 mt-0.5" />
      ) : isSkippedTone ? (
        <Info className="w-4 h-4 shrink-0 text-slate-300 mt-0.5" />
      ) : (
        <AlertTriangle
          className={`w-4 h-4 shrink-0 mt-0.5 ${
            isAmberTone ? 'text-amber-400' : 'text-rose-400'
          }`}
        />
      )}

      <div className="flex-1 min-w-0 space-y-1.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              data-testid="mint-attestation-status-badge"
              className={`px-1.5 py-0.5 rounded border font-mono text-[10px] font-semibold ${badgeTone}`}
            >
              {badgeLabel}
            </span>
            <span className="font-semibold leading-snug">
              {isSuccessTone
                ? 'Mint attestation confirmed via Bounty Engine.'
                : isSkippedTone
                ? 'Mint attestation skipped.'
                : 'Bounty mint attestation requires attention.'}
            </span>
          </div>

          {!isSuccessTone && !isSkippedTone && !isReadOnly && isCompleted && (
            <button
              type="button"
              onClick={handleRetryClick}
              disabled={isRetrying}
              data-testid="retry-mint-btn"
              className="inline-flex items-center gap-1.5 min-h-[32px] px-3 py-1.5 rounded-lg bg-slate-900/90 hover:bg-slate-800 border border-slate-600/80 text-slate-100 font-semibold text-[11px] transition-colors cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRetrying ? 'animate-spin' : ''}`} />
              <span>{isRetrying ? 'Retrying Mint...' : 'Retry Mint'}</span>
            </button>
          )}
        </div>

        {isSkippedTone && skippedReason && (
          <p data-testid="mint-attestation-skipped-reason" className="text-[11px] opacity-90 break-words">
            {skippedReason}
          </p>
        )}

        {!isSuccessTone && !isSkippedTone && displayError && (
          <p data-testid="mint-attestation-error" className="text-[11px] opacity-90 break-words">
            {displayError}
          </p>
        )}

        {attemptedAt && (
          <p className="text-[10px] font-mono opacity-75">
            Last attempt: {attemptedAt}
          </p>
        )}
      </div>
    </div>
  );
}
