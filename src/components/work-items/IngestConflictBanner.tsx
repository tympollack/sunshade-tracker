'use client';

import React, { useState } from 'react';
import { AlertTriangle, Check, ArrowRight } from 'lucide-react';
import type { IngestConflictEntry } from '@/types/tracker';
import { isProtectedPolicyMetadataKey } from '@/lib/service-refusal';

const ALLOWED_STATIC_CONFLICT_FIELDS = new Set([
  'status',
  'assignee',
  'parent_ref_id',
  'metadata.story_points',
  'metadata.points',
  'metadata.estimate',
]);

/**
 * Returns true only for allowlisted conflict fields that may be safely applied
 * from `metadata.ingest_conflicts`. Protected verification/lock policy keys and
 * arbitrary metadata keys are always rejected to prevent privilege escalation.
 */
export function isApplicableIngestConflictField(
  field: string,
  metricFieldKey?: string
): boolean {
  if (!field || typeof field !== 'string') return false;
  if (field.startsWith('metadata.')) {
    const metaKey = field.slice('metadata.'.length);
    if (!metaKey || metaKey === 'ingest_conflicts' || isProtectedPolicyMetadataKey(metaKey)) {
      return false;
    }
    if (metricFieldKey && metaKey === metricFieldKey) {
      return true;
    }
  }
  return ALLOWED_STATIC_CONFLICT_FIELDS.has(field);
}

export function getIngestConflicts(metadata?: Record<string, any> | null): IngestConflictEntry[] {
  const raw = metadata?.ingest_conflicts;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is IngestConflictEntry =>
      Boolean(entry) && typeof entry === 'object' && typeof entry.field === 'string' && entry.field.trim().length > 0
  );
}

const FIELD_LABELS: Record<string, string> = {
  status: 'Status',
  assignee: 'Assignee',
  parent_ref_id: 'Parent',
  'metadata.story_points': 'Story Points',
};

function formatConflictFieldLabel(field: string): string {
  if (FIELD_LABELS[field]) return FIELD_LABELS[field];
  const stripped = field.replace(/^metadata\./, '');
  return stripped
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function formatConflictValue(value: unknown): string {
  if (value === undefined) return 'unset';
  if (value === null || value === '') return 'none';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

export interface IngestConflictChipProps {
  count?: number;
  compact?: boolean;
  onClick?: (e: React.MouseEvent) => void;
  testId?: string;
  className?: string;
}

export function IngestConflictChip({
  count = 1,
  compact = false,
  onClick,
  testId = 'ingest-conflict-chip',
  className = '',
}: IngestConflictChipProps) {
  if (count <= 0) return null;
  const label = count > 1 ? `Ingest Conflict (${count})` : 'Ingest Conflict';
  const baseClasses =
    'inline-flex items-center gap-1 rounded border font-medium bg-amber-500/15 text-amber-300 border-amber-500/40 shrink-0 whitespace-nowrap';

  if (onClick) {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onClick(e);
        }}
        data-testid={testId}
        title={`${label} — click to review`}
        className={`${baseClasses} hover:bg-amber-500/25 transition-colors cursor-pointer ${
          compact ? 'px-1 py-0.5 text-[10px]' : 'px-1.5 py-0.5 text-[10px]'
        } ${className}`}
      >
        <AlertTriangle className="w-3 h-3 text-amber-400 shrink-0" />
        {compact ? <span className="sr-only">{label}</span> : <span>{label}</span>}
      </button>
    );
  }

  return (
    <span
      data-testid={testId}
      title={`${label}: incoming ingest payload differed from live item`}
      className={`${baseClasses} ${
        compact ? 'w-5 h-5 justify-center' : 'px-1.5 py-0.5 text-[10px]'
      } ${className}`}
    >
      <AlertTriangle className="w-3 h-3 text-amber-400 shrink-0" />
      {compact ? <span className="sr-only">{label}</span> : <span>{label}</span>}
    </span>
  );
}

export interface IngestConflictBannerProps {
  metadata?: Record<string, any> | null;
  metricFieldKey?: string;
  isReadOnly?: boolean;
  onKeepCurrent?: (conflict: IngestConflictEntry) => Promise<void> | void;
  onApplyIncoming?: (conflict: IngestConflictEntry) => Promise<string | void> | string | void;
  testId?: string;
}

export function IngestConflictBanner({
  metadata,
  metricFieldKey,
  isReadOnly = false,
  onKeepCurrent,
  onApplyIncoming,
  testId = 'ingest-conflict-banner',
}: IngestConflictBannerProps) {
  const conflicts = getIngestConflicts(metadata);
  const [busyField, setBusyField] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  if (conflicts.length === 0) return null;

  const handleKeep = async (conflict: IngestConflictEntry) => {
    if (isReadOnly || !onKeepCurrent || busyField) return;
    setBusyField(conflict.field);
    setActionError(null);
    try {
      await onKeepCurrent(conflict);
    } catch (err: any) {
      setActionError(err?.message || 'Failed to clear ingest conflict.');
    } finally {
      setBusyField(null);
    }
  };

  const handleApply = async (conflict: IngestConflictEntry) => {
    if (isReadOnly || !onApplyIncoming || busyField) return;
    setBusyField(conflict.field);
    setActionError(null);
    try {
      const maybeError = await onApplyIncoming(conflict);
      if (typeof maybeError === 'string' && maybeError.trim()) {
        setActionError(maybeError);
      }
    } catch (err: any) {
      setActionError(err?.message || 'Failed to apply incoming value.');
    } finally {
      setBusyField(null);
    }
  };

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid={testId}
      className="p-3 rounded-xl border border-amber-500/45 bg-amber-950/50 text-amber-100 text-xs space-y-2.5"
    >
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          <span className="font-semibold text-amber-100">
            Ingest Conflict ({conflicts.length})
          </span>
        </div>
        <span className="text-[10px] font-mono text-amber-300/80">
          Live values preserved
        </span>
      </div>

      {actionError && (
        <p
          data-testid="ingest-conflict-error"
          className="text-[11px] text-rose-200 bg-rose-950/60 border border-rose-500/40 rounded px-2 py-1"
        >
          {actionError}
        </p>
      )}

      <div className="space-y-2">
        {conflicts.map((conflict) => {
          const isBusy = busyField === conflict.field;
          const fieldLabel = formatConflictFieldLabel(conflict.field);
          const canApplyField = isApplicableIngestConflictField(conflict.field, metricFieldKey);
          return (
            <div
              key={conflict.field}
              data-testid={`ingest-conflict-entry-${conflict.field}`}
              className="rounded-lg border border-amber-500/30 bg-slate-950/60 p-2.5 space-y-2"
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="font-semibold text-slate-100">{fieldLabel}</span>
                {conflict.reason && (
                  <span className="px-1.5 py-0.5 rounded border border-amber-500/40 bg-amber-900/60 text-amber-200 font-mono text-[10px]">
                    {conflict.reason}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px]">
                <div className="rounded bg-slate-900/80 border border-slate-800 px-2 py-1 min-w-0">
                  <div className="text-[10px] uppercase tracking-wider text-slate-400">
                    Current value
                  </div>
                  <div
                    data-testid={`ingest-conflict-current-${conflict.field}`}
                    className="font-mono text-slate-100 break-words"
                  >
                    {formatConflictValue(conflict.existing_value)}
                  </div>
                </div>
                <div className="rounded bg-amber-950/40 border border-amber-500/25 px-2 py-1 min-w-0">
                  <div className="text-[10px] uppercase tracking-wider text-amber-300/80">
                    Incoming payload value
                  </div>
                  <div
                    data-testid={`ingest-conflict-incoming-${conflict.field}`}
                    className="font-mono text-amber-200 break-words"
                  >
                    {formatConflictValue(conflict.incoming_value)}
                  </div>
                </div>
              </div>

              {!isReadOnly && (onKeepCurrent || onApplyIncoming) && (
                <div className="flex items-center justify-end gap-2 pt-0.5 flex-wrap">
                  {onKeepCurrent && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleKeep(conflict)}
                      data-testid={`ingest-conflict-keep-${conflict.field}`}
                      className="inline-flex items-center gap-1 min-h-[28px] px-2.5 py-1 rounded-md bg-slate-800 hover:bg-slate-700 border border-slate-600/70 text-slate-100 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <Check className="w-3 h-3" />
                      <span>Keep Current</span>
                    </button>
                  )}
                  {onApplyIncoming && canApplyField && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleApply(conflict)}
                      data-testid={`ingest-conflict-apply-${conflict.field}`}
                      className="inline-flex items-center gap-1 min-h-[28px] px-2.5 py-1 rounded-md bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/50 text-amber-100 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <ArrowRight className="w-3 h-3" />
                      <span>Apply Incoming</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
