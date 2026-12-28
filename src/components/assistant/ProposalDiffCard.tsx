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
import { validateIngestItemTaxonomy } from '@/lib/assistant/schemas';
import type {
  AssistantApplyProjectResult,
  AssistantApplyResponse,
  ProposedActionBatch,
  ProposedArchiveItem,
  ProposedIngestItem,
  ProposedPatchItem,
} from '@/lib/assistant/types';
import type { ProjectSettings } from '@/types/tracker';

export interface ProposalDiffCardProps {
  proposal: ProposedActionBatch;
  availableProjects: Array<{ slug: string; name: string; settings?: ProjectSettings }>;
  tenantSlug?: string;
  isReadOnly?: boolean;
  isWorkspaceAdmin?: boolean;
  onApplied?: (response: AssistantApplyResponse) => Promise<void> | void;
  className?: string;
}

type SelectableKind = 'ingest' | 'patch' | 'archive';

interface ActionRow {
  key: string;
  actionKey: string;
  kind: SelectableKind;
  index: number;
  project_slug: string;
  title: string;
  refId?: string;
  subtitle?: string;
  taxonomyErrors?: string[];
  validStatuses?: string[];
  validTypes?: string[];
  data: ProposedIngestItem | ProposedPatchItem | ProposedArchiveItem;
}

const MAX_EXTERNAL_REF_LEN = 48;

function shortDeterministicHash(input: string): string {
  // FNV-1a 32-bit hash for collision-resistant fallback prefixes when long IDs are bounded
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0').toUpperCase();
}

function generateFallbackProposalId(): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return `prop-${rand}`;
}

export function buildFallbackExternalRefId(actionKey: string, index: number): string {
  const suffix = `-INGEST-${index}`;
  const stripped = actionKey.replace(new RegExp(`:ingest:${index}$`), '');
  const sanitizedPrefix = stripped
    .replace(/[^A-Za-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toUpperCase();
  const maxPrefixLen = Math.max(8, MAX_EXTERNAL_REF_LEN - 3 - suffix.length);
  const boundedPrefix =
    sanitizedPrefix.length <= maxPrefixLen
      ? sanitizedPrefix || 'BATCH'
      : `${sanitizedPrefix.slice(0, maxPrefixLen - 9)}-${shortDeterministicHash(stripped)}`;
  return `AI-${boundedPrefix}${suffix}`;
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
  const [fallbackProposalId] = useState<string>(() => generateFallbackProposalId());
  const proposalPrefix = proposal.proposal_id || fallbackProposalId;

  // Track inline target project & taxonomy overrides for newly drafted ingest items
  const [projectOverrides, setProjectOverrides] = useState<Record<string, string>>({});
  const [statusOverrides, setStatusOverrides] = useState<Record<string, string>>({});
  const [typeOverrides, setTypeOverrides] = useState<Record<string, string>>({});
  // Track already-committed action keys so retries / Override & Apply skip them
  const [appliedKeys, setAppliedKeys] = useState<Set<string>>(() => new Set());

  const projectSettingsBySlug = useMemo(() => {
    const map = new Map<string, ProjectSettings | undefined>();
    for (const p of availableProjects) {
      map.set(p.slug, p.settings);
    }
    return map;
  }, [availableProjects]);

  const allRows = useMemo<ActionRow[]>(() => {
    const rows: ActionRow[] = [];
    (proposal.ingest_items ?? []).forEach((item, index) => {
      const key = `ingest:${index}`;
      const actionKey = item.action_key || `${proposalPrefix}:${key}`;
      const targetSlug = projectOverrides[key] ?? item.project_slug;
      const effectiveStatus = statusOverrides[key] ?? item.status;
      const effectiveType = typeOverrides[key] ?? item.item_type;
      const targetSettings = projectSettingsBySlug.get(targetSlug);
      const taxonomy = targetSettings
        ? validateIngestItemTaxonomy(
            { title: item.title, status: effectiveStatus, item_type: effectiveType },
            targetSettings
          )
        : null;

      rows.push({
        key,
        actionKey,
        kind: 'ingest',
        index,
        project_slug: targetSlug,
        title: item.title,
        refId: item.external_ref_id,
        subtitle:
          effectiveType || effectiveStatus
            ? [effectiveType, effectiveStatus].filter(Boolean).join(' · ')
            : undefined,
        taxonomyErrors: taxonomy && !taxonomy.valid ? taxonomy.errors : undefined,
        validStatuses: taxonomy?.validStatuses,
        validTypes: taxonomy?.validTypes,
        data: {
          ...item,
          action_key: actionKey,
          project_slug: targetSlug,
          ...(effectiveStatus !== undefined ? { status: effectiveStatus } : {}),
          ...(effectiveType !== undefined ? { item_type: effectiveType } : {}),
          // Deterministic ref ID prevents duplicate creation when retrying without an explicit ref
          // while preserving proposal uniqueness and action index
          ...(item.external_ref_id
            ? { external_ref_id: item.external_ref_id }
            : { external_ref_id: buildFallbackExternalRefId(actionKey, index) }),
        },
      });
    });

    (proposal.patch_items ?? []).forEach((item, index) => {
      const key = `patch:${index}`;
      const actionKey = item.action_key || `${proposalPrefix}:${key}`;
      const changedKeys = Object.keys(item.updates ?? {});
      rows.push({
        key,
        actionKey,
        kind: 'patch',
        index,
        project_slug: item.project_slug,
        title: item.title || item.external_ref_id || item.id || 'Update item',
        refId: item.external_ref_id || item.id,
        subtitle: changedKeys.length > 0 ? `Update: ${changedKeys.join(', ')}` : item.reason,
        data: { ...item, action_key: actionKey },
      });
    });

    (proposal.archive_items ?? []).forEach((item, index) => {
      const key = `archive:${index}`;
      const actionKey = item.action_key || `${proposalPrefix}:${key}`;
      rows.push({
        key,
        actionKey,
        kind: 'archive',
        index,
        project_slug: item.project_slug,
        title: item.title || item.external_ref_id || item.id || 'Archive item',
        refId: item.external_ref_id || item.id,
        subtitle: item.reason,
        data: { ...item, action_key: actionKey },
      });
    });

    return rows;
  }, [proposal, proposalPrefix, projectOverrides, statusOverrides, typeOverrides, projectSettingsBySlug]);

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

  const actionableSelectedRows = useMemo(
    () => allRows.filter((row) => selectedKeys.has(row.key) && !appliedKeys.has(row.actionKey)),
    [allRows, selectedKeys, appliedKeys]
  );

  const selectedCount = actionableSelectedRows.length;
  const hasIncompatibleSelection = useMemo(
    () => actionableSelectedRows.some((row) => row.taxonomyErrors && row.taxonomyErrors.length > 0),
    [actionableSelectedRows]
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
    // Reset status/type overrides if they were chosen for a previous destination project
    setStatusOverrides((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setTypeOverrides((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const executeApply = async (overrideGuard = false) => {
    if (isReadOnly || selectedCount === 0 || hasIncompatibleSelection) return;
    setIsApplying(true);
    setApplyError(null);

    const ingest_items: ProposedIngestItem[] = [];
    const patch_items: ProposedPatchItem[] = [];
    const archive_items: ProposedArchiveItem[] = [];

    for (const row of actionableSelectedRows) {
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
          proposal_id: proposalPrefix,
          mode: proposal.mode,
          override_guard: overrideGuard || undefined,
          ingest_items,
          patch_items,
          archive_items,
        }),
      });

      const json = (await res.json().catch(() => null)) as
        | AssistantApplyResponse
        | { error?: string }
        | null;
      if (json && 'results' in json && Array.isArray(json.results)) {
        setApplyResponse(json as AssistantApplyResponse);

        // Lock and uncheck succeeded action keys so retries never duplicate committed items
        const newlyApplied: string[] = [];
        for (const r of json.results) {
          if (Array.isArray(r.succeeded_action_keys)) {
            newlyApplied.push(...r.succeeded_action_keys);
          } else if (r.ok) {
            for (const row of actionableSelectedRows) {
              if (row.project_slug === r.project_slug) {
                newlyApplied.push(row.actionKey);
              }
            }
          }
        }
        if (newlyApplied.length > 0) {
          const appliedSet = new Set(newlyApplied);
          setAppliedKeys((prev) => new Set([...prev, ...newlyApplied]));
          setSelectedKeys((prev) => {
            const next = new Set(prev);
            for (const row of allRows) {
              if (appliedSet.has(row.actionKey)) next.delete(row.key);
            }
            return next;
          });
        }

        if (json.summary?.created > 0 || json.summary?.updated > 0 || json.summary?.archived > 0) {
          await onApplied?.(json as AssistantApplyResponse);
        }
      } else {
        setApplyError(
          (json && 'error' in json && json.error) || `Failed to apply proposal (${res.status}).`
        );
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
                  const isApplied = appliedKeys.has(row.actionKey);
                  const checked = !isApplied && selectedKeys.has(row.key);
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
                      className={cn(
                        'rounded-md border p-2 space-y-1.5',
                        isApplied
                          ? 'border-emerald-500/30 bg-emerald-950/20 opacity-80'
                          : row.taxonomyErrors?.length
                          ? 'border-amber-500/50 bg-amber-950/20'
                          : 'border-slate-800 bg-slate-900/80'
                      )}
                    >
                      <label className="flex items-start gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleRow(row.key)}
                          disabled={isReadOnly || isApplying || isApplied}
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
                            {isApplied && (
                              <span
                                data-testid={`proposal-applied-badge-${row.key}`}
                                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-mono border border-emerald-500/40 bg-emerald-950/60 text-emerald-300"
                              >
                                <CheckCircle2 className="w-2.5 h-2.5" />
                                applied
                              </span>
                            )}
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

                      {row.kind === 'ingest' && !isApplied && projectOptions.length > 0 && (
                        <div className="pl-5 space-y-1.5">
                          <div className="flex items-center gap-2">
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

                          {row.taxonomyErrors && row.taxonomyErrors.length > 0 && (
                            <div
                              data-testid={`proposal-taxonomy-warning-${row.key}`}
                              className="rounded border border-amber-500/40 bg-amber-950/50 p-2 space-y-1.5 text-[10px] text-amber-200"
                            >
                              <p className="font-medium">
                                Incompatible with {row.project_slug}: select valid values before applying.
                              </p>
                              <div className="flex flex-wrap gap-2">
                                {row.validStatuses && row.validStatuses.length > 0 && (
                                  <select
                                    aria-label={`Select status for ${row.title}`}
                                    data-testid={`proposal-status-override-${row.key}`}
                                    value={statusOverrides[row.key] ?? (row.data as ProposedIngestItem).status ?? ''}
                                    onChange={(e) =>
                                      setStatusOverrides((prev) => ({ ...prev, [row.key]: e.target.value }))
                                    }
                                    className="rounded border border-amber-500/50 bg-slate-950 px-1.5 py-0.5 text-[10px] font-mono text-amber-200"
                                  >
                                    <option value="">Choose status...</option>
                                    {row.validStatuses.map((st) => (
                                      <option key={st} value={st}>
                                        {st}
                                      </option>
                                    ))}
                                  </select>
                                )}
                                {row.validTypes && row.validTypes.length > 0 && (
                                  <select
                                    aria-label={`Select type for ${row.title}`}
                                    data-testid={`proposal-type-override-${row.key}`}
                                    value={typeOverrides[row.key] ?? (row.data as ProposedIngestItem).item_type ?? ''}
                                    onChange={(e) =>
                                      setTypeOverrides((prev) => ({ ...prev, [row.key]: e.target.value }))
                                    }
                                    className="rounded border border-amber-500/50 bg-slate-950 px-1.5 py-0.5 text-[10px] font-mono text-amber-200"
                                  >
                                    <option value="">Choose type...</option>
                                    {row.validTypes.map((ty) => (
                                      <option key={ty} value={ty}>
                                        {ty}
                                      </option>
                                    ))}
                                  </select>
                                )}
                              </div>
                            </div>
                          )}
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
            disabled={isReadOnly || isApplying || selectedCount === 0 || hasIncompatibleSelection}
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
              disabled={isApplying || selectedCount === 0 || hasIncompatibleSelection}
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
