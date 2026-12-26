'use client';

import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  AlertTriangle,
  ShieldAlert,
  Loader2,
  Archive,
  FilePlus2,
  PencilLine,
  CopyCheck,
} from 'lucide-react';
import { cn } from '@digitalcanopy/ui/web';
import type {
  AssistantApplyProjectResult,
  AssistantApplyResponse,
  ProposedActionBatch,
  ProposedArchiveItem,
  ProposedIngestItem,
  ProposedPatchItem,
} from '@/lib/assistant/types';

export interface ProposalDiffCardProps {
  proposal: ProposedActionBatch;
  availableProjects: Array<{ slug: string; name: string }>;
  tenantSlug?: string;
  isReadOnly?: boolean;
  isWorkspaceAdmin?: boolean;
  onApplied?: (response: AssistantApplyResponse) => Promise<void> | void;
  className?: string;
}

type SelectableKind = 'ingest' | 'patch' | 'archive';

interface ActionRow {
  key: string;
  kind: SelectableKind;
  index: number;
  project_slug: string;
  title: string;
  refId?: string;
  subtitle?: string;
  data: ProposedIngestItem | ProposedPatchItem | ProposedArchiveItem;
}

export function ProposalDiffCard({
  proposal,
  availableProjects,
  tenantSlug,
  isReadOnly = false,
  isWorkspaceAdmin = false,
  onApplied,
  className,
}: ProposalDiffCardProps) {
  // Track inline target project overrides for newly drafted ingest items
  const [projectOverrides, setProjectOverrides] = useState<Record<string, string>>({});

  const allRows = useMemo<ActionRow[]>(() => {
    const rows: ActionRow[] = [];
    (proposal.ingest_items ?? []).forEach((item, index) => {
      const key = `ingest:${index}`;
      rows.push({
        key,
        kind: 'ingest',
        index,
        project_slug: projectOverrides[key] ?? item.project_slug,
        title: item.title,
        refId: item.external_ref_id,
        subtitle: item.item_type || item.status ? [item.item_type, item.status].filter(Boolean).join(' · ') : undefined,
        data: {
          ...item,
          project_slug: projectOverrides[key] ?? item.project_slug,
        },
      });
    });

    (proposal.patch_items ?? []).forEach((item, index) => {
      const key = `patch:${index}`;
      const changedKeys = Object.keys(item.updates ?? {});
      rows.push({
        key,
        kind: 'patch',
        index,
        project_slug: item.project_slug,
        title: item.title || item.external_ref_id || item.id || 'Update item',
        refId: item.external_ref_id || item.id,
        subtitle: changedKeys.length > 0 ? `Update: ${changedKeys.join(', ')}` : item.reason,
        data: item,
      });
    });

    (proposal.archive_items ?? []).forEach((item, index) => {
      const key = `archive:${index}`;
      rows.push({
        key,
        kind: 'archive',
        index,
        project_slug: item.project_slug,
        title: item.title || item.external_ref_id || item.id || 'Archive item',
        refId: item.external_ref_id || item.id,
        subtitle: item.reason,
        data: item,
      });
    });

    return rows;
  }, [proposal, projectOverrides]);

  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(
    () =>
      new Set([
        ...(proposal.ingest_items ?? []).map((_, i) => `ingest:${i}`),
        ...(proposal.patch_items ?? []).map((_, i) => `patch:${i}`),
        ...(proposal.archive_items ?? []).map((_, i) => `archive:${i}`),
      ])
  );
  const [isApplying, setIsApplying] = useState(false);
  const [applyResponse, setApplyResponse] = useState<AssistantApplyResponse | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);

  const groupedByProject = useMemo(() => {
    const map = new Map<string, ActionRow[]>();
    for (const row of allRows) {
      const slug = row.project_slug || 'unassigned';
      const list = map.get(slug) ?? [];
      list.push(row);
      map.set(slug, list);
    }
    return Array.from(map.entries());
  }, [allRows]);

  const projectOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of availableProjects) {
      map.set(p.slug, p.name || p.slug);
    }
    for (const row of allRows) {
      if (row.project_slug && !map.has(row.project_slug)) {
        map.set(row.project_slug, row.project_slug);
      }
    }
    return Array.from(map.entries()).map(([slug, name]) => ({ slug, name }));
  }, [availableProjects, allRows]);

  const selectedCount = useMemo(
    () => allRows.filter((row) => selectedKeys.has(row.key)).length,
    [allRows, selectedKeys]
  );

  const toggleRow = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleReroute = (key: string, nextSlug: string) => {
    setProjectOverrides((prev) => ({
      ...prev,
      [key]: nextSlug,
    }));
  };

  const executeApply = async (overrideGuard = false) => {
    if (isReadOnly || selectedCount === 0) return;
    setIsApplying(true);
    setApplyError(null);

    const ingest_items: ProposedIngestItem[] = [];
    const patch_items: ProposedPatchItem[] = [];
    const archive_items: ProposedArchiveItem[] = [];

    for (const row of allRows) {
      if (!selectedKeys.has(row.key)) continue;
      if (row.kind === 'ingest') {
        ingest_items.push(row.data as ProposedIngestItem);
      } else if (row.kind === 'patch') {
        patch_items.push(row.data as ProposedPatchItem);
      } else if (row.kind === 'archive') {
        archive_items.push(row.data as ProposedArchiveItem);
      }
    }

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (tenantSlug) headers['x-tenant-slug'] = tenantSlug;

      const res = await fetch('/api/v1/assistant/apply', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          proposal_id: proposal.proposal_id,
          mode: proposal.mode,
          override_guard: overrideGuard || undefined,
          ingest_items,
          patch_items,
          archive_items,
        }),
      });

      const json = (await res.json().catch(() => null)) as AssistantApplyResponse | { error?: string } | null;
      if (json && 'results' in json && Array.isArray(json.results)) {
        setApplyResponse(json as AssistantApplyResponse);
        if (json.summary?.created > 0 || json.summary?.updated > 0 || json.summary?.archived > 0) {
          await onApplied?.(json as AssistantApplyResponse);
        }
      } else {
        setApplyError((json && 'error' in json && json.error) || `Failed to apply proposal (${res.status}).`);
      }
    } catch (err: any) {
      setApplyError(err?.message || 'Network error while applying proposal.');
    } finally {
      setIsApplying(false);
    }
  };

  const hasOverridableRefusal = useMemo(
    () =>
      Boolean(
        applyResponse?.results?.some((r) => r.refusals?.some((ref) => ref.overridable))
      ),
    [applyResponse]
  );

  return (
    <div
      data-testid="proposal-diff-card"
      className={cn(
        'rounded-xl border border-slate-700 bg-slate-900/95 p-3 space-y-3 text-slate-100 shadow-lg',
        className
      )}
    >
      <div className="space-y-1">
        <div className="flex items-start justify-between gap-2">
          <p className="text-xs font-semibold text-slate-100 leading-snug">
            {proposal.summary}
          </p>
          {proposal.mode && (
            <span className="shrink-0 rounded-full border border-emerald-500/40 bg-emerald-950/60 px-2 py-0.5 text-[10px] font-mono font-semibold text-emerald-300 uppercase">
              {proposal.mode.replace('_', ' ')}
            </span>
          )}
        </div>
        {proposal.rationale && (
          <p className="text-[11px] text-slate-300 leading-relaxed">{proposal.rationale}</p>
        )}
      </div>

      {/* Duplicate Audit Pairs */}
      {proposal.duplicate_pairs && proposal.duplicate_pairs.length > 0 && (
        <div className="space-y-1.5" data-testid="proposal-duplicate-pairs">
          <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-amber-300">
            <CopyCheck className="w-3.5 h-3.5" />
            <span>Potential Duplicates ({proposal.duplicate_pairs.length})</span>
          </div>
          {proposal.duplicate_pairs.map((pair, idx) => (
            <div
              key={`${pair.primary.project_slug}:${pair.primary.external_ref_id}-${idx}`}
              className="rounded-lg border border-amber-500/30 bg-amber-950/30 p-2 text-[11px] space-y-1"
            >
              <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                <span className="px-1.5 py-0.5 rounded bg-slate-950 text-emerald-300 border border-slate-700">
                  {pair.primary.project_slug}: {pair.primary.external_ref_id}
                </span>
                <span className="text-slate-400">↔</span>
                <span className="px-1.5 py-0.5 rounded bg-slate-950 text-amber-300 border border-slate-700">
                  {pair.duplicate.project_slug}: {pair.duplicate.external_ref_id}
                </span>
              </div>
              <p className="text-slate-200">{pair.reason}</p>
            </div>
          ))}
        </div>
      )}

      {/* Actions grouped by target project_slug */}
      {groupedByProject.length > 0 && (
        <div className="space-y-2.5">
          {groupedByProject.map(([slug, rows]) => (
            <div
              key={slug}
              data-testid={`proposal-group-${slug}`}
              className="rounded-lg border border-slate-800 bg-slate-950/70 p-2 space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/40 bg-sky-950/60 px-2 py-0.5 text-[10px] font-mono font-semibold text-sky-200">
                  {slug}
                </span>
                <span className="text-[10px] font-mono text-slate-400">
                  {rows.length} {rows.length === 1 ? 'action' : 'actions'}
                </span>
              </div>

              <div className="space-y-1.5">
                {rows.map((row) => {
                  const checked = selectedKeys.has(row.key);
                  const Icon =
                    row.kind === 'ingest'
                      ? FilePlus2
                      : row.kind === 'patch'
                      ? PencilLine
                      : Archive;
                  const kindBadgeClass =
                    row.kind === 'ingest'
                      ? 'border-emerald-500/40 bg-emerald-950/60 text-emerald-300'
                      : row.kind === 'patch'
                      ? 'border-sky-500/40 bg-sky-950/60 text-sky-300'
                      : 'border-rose-500/40 bg-rose-950/60 text-rose-300';

                  return (
                    <div
                      key={row.key}
                      data-testid={`proposal-row-${row.key}`}
                      className="rounded-md border border-slate-800 bg-slate-900/80 p-2 space-y-1.5"
                    >
                      <label className="flex items-start gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleRow(row.key)}
                          disabled={isReadOnly || isApplying}
                          data-testid={`proposal-checkbox-${row.key}`}
                          className="mt-0.5 h-3.5 w-3.5 rounded border-slate-600 bg-slate-950 text-emerald-500 focus:ring-emerald-500/30 shrink-0"
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={cn(
                                'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-mono border shrink-0',
                                kindBadgeClass
                              )}
                            >
                              <Icon className="w-2.5 h-2.5" />
                              {row.kind}
                            </span>
                            {row.refId && (
                              <span className="text-[10px] font-mono text-slate-300 truncate">
                                {row.refId}
                              </span>
                            )}
                          </div>
                          <p className="text-xs font-medium text-slate-100 break-words">
                            {row.title}
                          </p>
                          {row.subtitle && (
                            <p className="text-[11px] text-slate-300 break-words">
                              {row.subtitle}
                            </p>
                          )}
                        </div>
                      </label>

                      {row.kind === 'ingest' && projectOptions.length > 0 && (
                        <div className="pl-5 flex items-center gap-2">
                          <label
                            htmlFor={`reroute-${row.key}`}
                            className="text-[10px] text-slate-400 shrink-0"
                          >
                            Target:
                          </label>
                          <select
                            id={`reroute-${row.key}`}
                            data-testid={`proposal-reroute-${row.key}`}
                            value={row.project_slug}
                            disabled={isReadOnly || isApplying}
                            onChange={(e) => handleReroute(row.key, e.target.value)}
                            className="min-w-0 flex-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] font-mono text-emerald-300 focus:border-emerald-500 focus:outline-none cursor-pointer"
                          >
                            {projectOptions.map((opt) => (
                              <option key={opt.slug} value={opt.slug}>
                                {opt.slug} ({opt.name})
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Apply error */}
      {applyError && (
        <div
          role="alert"
          className="rounded-lg border border-rose-500/40 bg-rose-950/60 p-2 text-[11px] text-rose-200 flex items-start gap-1.5"
        >
          <ShieldAlert className="w-3.5 h-3.5 text-rose-300 shrink-0 mt-0.5" />
          <span>{applyError}</span>
        </div>
      )}

      {/* Per-project apply results */}
      {applyResponse && (
        <div className="space-y-1.5" data-testid="proposal-apply-results">
          {applyResponse.results.map((res: AssistantApplyProjectResult) => (
            <div
              key={res.project_slug}
              className={cn(
                'rounded-lg border p-2 text-[11px] space-y-1',
                res.ok
                  ? 'border-emerald-500/40 bg-emerald-950/40 text-emerald-200'
                  : 'border-rose-500/40 bg-rose-950/50 text-rose-200'
              )}
            >
              <div className="flex items-center justify-between gap-2 font-mono text-[10px] font-semibold">
                <span className="flex items-center gap-1">
                  {res.ok ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-300" />
                  ) : (
                    <AlertTriangle className="w-3.5 h-3.5 text-rose-300" />
                  )}
                  {res.project_slug}
                </span>
                <span>
                  +{res.created} / ~{res.updated} / -{res.archived}
                </span>
              </div>

              {res.warnings.map((w, i) => (
                <p key={i} className="text-amber-200 text-[10px]">
                  ⚠ {w.message}
                </p>
              ))}
              {res.refusals.map((ref, i) => (
                <p key={i} className="text-rose-200 text-[10px]">
                  [{ref.code}] {ref.error}
                  {ref.overridable ? ' (overridable)' : ''}
                </p>
              ))}
              {res.errors.map((err, i) => (
                <p key={i} className="text-rose-200 text-[10px]">
                  {err}
                </p>
              ))}
            </div>
          ))}
        </div>
      )}

      {/* Action footer */}
      {allRows.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            disabled={isReadOnly || isApplying || selectedCount === 0}
            onClick={() => void executeApply(false)}
            data-testid="proposal-apply-btn"
            className="flex-1 min-h-[36px] inline-flex items-center justify-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-400 px-3 py-1.5 text-xs font-semibold text-white transition-colors cursor-pointer disabled:cursor-not-allowed"
          >
            {isApplying ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Applying...</span>
              </>
            ) : (
              <span>Apply Selected ({selectedCount})</span>
            )}
          </button>

          {hasOverridableRefusal && isWorkspaceAdmin && !isReadOnly && (
            <button
              type="button"
              disabled={isApplying || selectedCount === 0}
              onClick={() => void executeApply(true)}
              data-testid="proposal-override-apply-btn"
              className="min-h-[36px] inline-flex items-center justify-center gap-1.5 rounded-lg border border-amber-500/50 bg-amber-950/60 hover:bg-amber-900/70 px-3 py-1.5 text-xs font-semibold text-amber-200 transition-colors cursor-pointer"
            >
              <ShieldAlert className="w-3.5 h-3.5" />
              <span>Override &amp; Apply</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
