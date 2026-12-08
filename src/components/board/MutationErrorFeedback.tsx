'use client';

import React from 'react';
import { AlertCircle, ShieldAlert, X } from 'lucide-react';
import type { ParsedItemMutationError } from '@/lib/item-mutation-error';

export interface MutationErrorToastProps {
  error: ParsedItemMutationError | null;
  onDismiss: () => void;
  canOverrideCapacity?: boolean;
  onOverrideCapacity?: () => void | Promise<void>;
  isOverridingCapacity?: boolean;
}

/**
 * Persistent, high-contrast error toast for `/api/v1/items` mutations
 * (e.g., `WEEKLY_CAPACITY_EXCEEDED`, validation rejections, network failures).
 */
export function MutationErrorToast({
  error,
  onDismiss,
  canOverrideCapacity = false,
  onOverrideCapacity,
  isOverridingCapacity = false,
}: MutationErrorToastProps) {
  if (!error) return null;

  const isCapacityError = error.code === 'WEEKLY_CAPACITY_EXCEEDED';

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

        {isCapacityError && canOverrideCapacity && onOverrideCapacity && (
          <div className="pt-1">
            <button
              type="button"
              onClick={onOverrideCapacity}
              disabled={isOverridingCapacity}
              data-testid="toast-capacity-override-btn"
              className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/60 text-amber-200 font-semibold text-[11px] transition-colors cursor-pointer disabled:opacity-50"
            >
              {isOverridingCapacity ? 'Assigning with Override...' : 'Assign Anyway (Admin Override)'}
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

export interface InlineMutationErrorBannerProps {
  message: string | null;
  errorDetails?: ParsedItemMutationError | null;
  onDismiss?: () => void;
  canOverrideCapacity?: boolean;
  onOverrideCapacity?: () => void | Promise<void>;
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
  canOverrideCapacity = false,
  onOverrideCapacity,
  isOverridingCapacity = false,
  testId = 'mutation-error-banner',
  overrideTestId = 'banner-capacity-override-btn',
}: InlineMutationErrorBannerProps) {
  const displayMessage = message || errorDetails?.error;
  if (!displayMessage) return null;

  const isCapacityError = errorDetails?.code === 'WEEKLY_CAPACITY_EXCEEDED';

  return (
    <div
      role="alert"
      data-testid={testId}
      className="p-3 bg-red-950/70 border border-red-800/60 rounded-xl text-red-200 text-xs flex items-start space-x-2.5 animate-in fade-in"
    >
      <AlertCircle className="w-4 h-4 shrink-0 text-red-400 mt-0.5" />
      <div className="flex-1 min-w-0 space-y-1.5">
        <p className="leading-snug break-words">{displayMessage}</p>
        {errorDetails?.formattedCapacitySummary && (
          <p
            data-testid="capacity-breakdown-text"
            className="text-[11px] font-mono text-red-200/90 bg-red-900/40 border border-red-700/50 rounded-lg px-2 py-1 break-words"
          >
            {errorDetails.formattedCapacitySummary}
          </p>
        )}
        {isCapacityError && canOverrideCapacity && onOverrideCapacity && (
          <div className="pt-0.5">
            <button
              type="button"
              onClick={onOverrideCapacity}
              disabled={isOverridingCapacity}
              data-testid={overrideTestId}
              className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/60 text-amber-200 font-semibold text-[11px] transition-colors cursor-pointer disabled:opacity-50"
            >
              {isOverridingCapacity ? 'Assigning with Override...' : 'Assign Anyway (Admin Override)'}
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
