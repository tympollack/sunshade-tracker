'use client';

import React from 'react';
import { AlertCircle, AlertTriangle, ShieldAlert, X } from 'lucide-react';
import type { MutationWarning, ParsedItemMutationError } from '@/lib/item-mutation-error';

export interface MutationErrorToastProps {
  error: ParsedItemMutationError | null;
  onDismiss: () => void;
  canOverrideGuard?: boolean;
  onOverrideGuard?: () => void | Promise<void>;
  isOverridingGuard?: boolean;
  /** @deprecated Use canOverrideGuard */
  canOverrideCapacity?: boolean;
  /** @deprecated Use onOverrideGuard */
  onOverrideCapacity?: () => void | Promise<void>;
  /** @deprecated Use isOverridingGuard */
  isOverridingCapacity?: boolean;
}

/**
 * Persistent, high-contrast error toast for `/api/v1/items` mutations
 * (e.g., reassignment/completion guard refusals, validation rejections, network failures).
 */
export function MutationErrorToast({
  error,
  onDismiss,
  canOverrideGuard,
  onOverrideGuard,
  isOverridingGuard,
  canOverrideCapacity = false,
  onOverrideCapacity,
  isOverridingCapacity = false,
}: MutationErrorToastProps) {
  if (!error) return null;

  const isOverridable = error.overridable === true;
  const allowOverride = Boolean(canOverrideGuard ?? canOverrideCapacity);
  const handleOverride = onOverrideGuard ?? onOverrideCapacity;
  const isOverriding = Boolean(isOverridingGuard ?? isOverridingCapacity);

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-testid="mutation-error-toast"
      className="fixed bottom-20 left-1/2 -translate-x-1/2 z-[60] max-w-xl w-[calc(100%-2rem)] sm:w-auto px-4 py-3 rounded-xl bg-rose-950 text-rose-50 border-2 border-rose-500 shadow-2xl shadow-rose-950/80 text-xs flex items-start space-x-3 animate-in fade-in slide-in-from-bottom-2 duration-200"
    >
      <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
      <div className="flex-1 min-w-0 space-y-1.5">
        <div className="flex items-center gap-2 flex-wrap">
          {error.code && (
            <span className="px-1.5 py-0.5 rounded bg-rose-900/90 border border-rose-500/50 font-mono text-[10px] font-semibold text-rose-200">
              {error.code}
            </span>
          )}
          <p className="font-semibold text-rose-100 leading-snug break-words">{error.error}</p>
        </div>

        {error.formattedCapacitySummary && (
          <p
            data-testid="capacity-breakdown-text"
            className="text-[11px] font-mono text-rose-200/95 bg-rose-900/40 border border-rose-500/30 rounded-lg px-2.5 py-1.5 break-words"
          >
            {error.formattedCapacitySummary}
          </p>
        )}

        {Array.isArray(error.errors) && error.errors.length > 1 && (
          <ul className="space-y-0.5 list-disc list-inside text-[11px] text-rose-200/90">
            {error.errors.map((errMsg, idx) => (
              <li key={idx}>{errMsg}</li>
            ))}
          </ul>
        )}

        {isOverridable && allowOverride && handleOverride && (
          <div className="pt-1">
            <button
              type="button"
              onClick={handleOverride}
              disabled={isOverriding}
              data-testid="toast-capacity-override-btn"
              className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/60 text-amber-200 font-semibold text-[11px] transition-colors cursor-pointer disabled:opacity-50"
            >
              {isOverriding ? 'Applying with Override...' : 'Override & Apply (Admin)'}
            </button>
          </div>
        )}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss error notification"
        data-testid="dismiss-mutation-error-toast-btn"
        className="text-rose-300 hover:text-white p-0.5 rounded transition-colors shrink-0 cursor-pointer"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

export interface MutationWarningToastProps {
  warnings: MutationWarning[] | null;
  onDismiss: () => void;
  onRetryMint?: (workItemId: string) => void | Promise<void>;
  isRetryingMint?: boolean;
}

const RETRYABLE_MINT_WARNING_CODES = new Set(['MINT_FAILED', 'MINT_DEFERRED', 'MINT_REFUSED']);

/**
 * Non-blocking amber warning toast rendered when a 200 mutation succeeds
 * operationally (e.g., marked complete) but includes downstream side-effect warnings.
 */
export function MutationWarningToast({
  warnings,
  onDismiss,
  onRetryMint,
  isRetryingMint = false,
}: MutationWarningToastProps) {
  if (!warnings || warnings.length === 0) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="mutation-warning-toast"
      className="fixed bottom-20 left-1/2 -translate-x-1/2 z-[59] max-w-xl w-[calc(100%-2rem)] sm:w-auto px-4 py-3 rounded-xl bg-amber-950 text-amber-50 border-2 border-amber-500 shadow-2xl shadow-amber-950/80 text-xs flex items-start space-x-3 animate-in fade-in slide-in-from-bottom-2 duration-200"
    >
      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
      <div className="flex-1 min-w-0 space-y-1.5">
        {warnings.map((w, idx) => {
          const retryWorkItemId =
            w.code &&
            RETRYABLE_MINT_WARNING_CODES.has(w.code) &&
            typeof w.details?.work_item_id === 'string' &&
            w.details.work_item_id.trim()
              ? w.details.work_item_id.trim()
              : null;

          return (
            <div key={`${w.code}-${idx}`} className="space-y-1.5">
              <div className="flex items-start gap-2 flex-wrap">
                {w.code && (
                  <span className="px-1.5 py-0.5 rounded bg-amber-900/90 border border-amber-500/50 font-mono text-[10px] font-semibold text-amber-200 shrink-0">
                    {w.code}
                  </span>
                )}
                <p className="font-semibold text-amber-100 leading-snug break-words">{w.message}</p>
              </div>
              {retryWorkItemId && onRetryMint && (
                <div>
                  <button
                    type="button"
                    onClick={() => onRetryMint(retryWorkItemId)}
                    disabled={isRetryingMint}
                    data-testid="toast-retry-mint-btn"
                    className="inline-flex items-center min-h-[32px] px-3 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/60 text-amber-100 font-semibold text-[11px] transition-colors cursor-pointer disabled:opacity-50"
                  >
                    {isRetryingMint ? 'Retrying Mint...' : 'Retry Mint'}
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss warning notification"
        data-testid="dismiss-mutation-warning-toast-btn"
        className="text-amber-300 hover:text-white p-0.5 rounded transition-colors shrink-0 cursor-pointer"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

export interface InlineMutationErrorBannerProps {
  message: string | null;
  errorDetails?: ParsedItemMutationError | null;
  onDismiss?: () => void;
  canOverrideGuard?: boolean;
  onOverrideGuard?: () => void | Promise<void>;
  isOverridingGuard?: boolean;
  /** @deprecated Use canOverrideGuard */
  canOverrideCapacity?: boolean;
  /** @deprecated Use onOverrideGuard */
  onOverrideCapacity?: () => void | Promise<void>;
  /** @deprecated Use isOverridingGuard */
  isOverridingCapacity?: boolean;
  testId?: string;
  overrideTestId?: string;
}

/**
 * Inline alert banner for Work Item Modal and Inspector Drawer mutation failures.
 */
export function InlineMutationErrorBanner({
  message,
  errorDetails,
  onDismiss,
  canOverrideGuard,
  onOverrideGuard,
  isOverridingGuard,
  canOverrideCapacity = false,
  onOverrideCapacity,
  isOverridingCapacity = false,
  testId = 'mutation-error-banner',
  overrideTestId = 'banner-capacity-override-btn',
}: InlineMutationErrorBannerProps) {
  const displayMessage = message || errorDetails?.error;
  if (!displayMessage) return null;

  const isOverridable = errorDetails?.overridable === true;
  const allowOverride = Boolean(canOverrideGuard ?? canOverrideCapacity);
  const handleOverride = onOverrideGuard ?? onOverrideCapacity;
  const isOverriding = Boolean(isOverridingGuard ?? isOverridingCapacity);

  return (
    <div
      role="alert"
      data-testid={testId}
      className="p-3 bg-red-950/70 border border-red-800/60 rounded-xl text-red-200 text-xs flex items-start space-x-2.5 animate-in fade-in"
    >
      <AlertCircle className="w-4 h-4 shrink-0 text-red-400 mt-0.5" />
      <div className="flex-1 min-w-0 space-y-1.5">
        <div className="flex items-center gap-2 flex-wrap">
          {errorDetails?.code && (
            <span className="px-1.5 py-0.5 rounded bg-red-900/80 border border-red-700/60 font-mono text-[10px] font-semibold text-red-200">
              {errorDetails.code}
            </span>
          )}
          <p className="leading-snug break-words">{displayMessage}</p>
        </div>
        {errorDetails?.formattedCapacitySummary && (
          <p
            data-testid="capacity-breakdown-text"
            className="text-[11px] font-mono text-red-200/90 bg-red-900/40 border border-red-700/50 rounded-lg px-2 py-1 break-words"
          >
            {errorDetails.formattedCapacitySummary}
          </p>
        )}
        {Array.isArray(errorDetails?.errors) && errorDetails.errors.length > 1 && (
          <ul className="space-y-0.5 list-disc list-inside text-[11px] text-red-200/90">
            {errorDetails.errors.map((errMsg, idx) => (
              <li key={idx}>{errMsg}</li>
            ))}
          </ul>
        )}
        {isOverridable && allowOverride && handleOverride && (
          <div className="pt-0.5">
            <button
              type="button"
              onClick={handleOverride}
              disabled={isOverriding}
              data-testid={overrideTestId}
              className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/60 text-amber-200 font-semibold text-[11px] transition-colors cursor-pointer disabled:opacity-50"
            >
              {isOverriding ? 'Applying with Override...' : 'Override & Apply (Admin)'}
            </button>
          </div>
        )}
      </div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss error"
          className="text-red-400 hover:text-red-200 p-0.5 rounded transition-colors shrink-0 cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
}
