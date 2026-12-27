'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useModalScrollLock } from '@/hooks/useModalScrollLock';
import {
  X,
  Play,
  CheckCircle2,
  MinusCircle,
  AlertCircle,
  ShieldCheck,
  ShieldAlert,
  FlaskConical,
  GitBranch,
  Webhook,
  MessageSquare,
} from 'lucide-react';
import type { ProjectSettings } from '@/types/tracker';
import {
  evaluateAutomationsDryRun,
  type DryRunSimulationResult,
} from '@/lib/automation/dryRunSimulator';

const SIMULATOR_EVENTS = [
  { value: 'status_transition', label: 'Status Transition (status_transition)' },
  { value: 'item_created', label: 'Item Created (item_created)' },
  { value: 'github_pr_updated', label: 'GitHub PR Updated (github_pr_updated)' },
  { value: 'deployment_completed', label: 'Deployment Completed (deployment_completed)' },
  { value: 'observability_alert', label: 'Observability Alert (observability_alert)' },
];

export interface AutomationSimulatorDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  schemaDraft: ProjectSettings;
}

export function AutomationSimulatorDrawer({
  isOpen,
  onClose,
  schemaDraft,
}: AutomationSimulatorDrawerProps) {
  const statuses = useMemo(
    () => (Array.isArray(schemaDraft?.statuses) ? schemaDraft.statuses : []),
    [schemaDraft?.statuses]
  );
  const hierarchy = useMemo(
    () => (Array.isArray(schemaDraft?.hierarchy) ? schemaDraft.hierarchy : []),
    [schemaDraft?.hierarchy]
  );

  const [eventType, setEventType] = useState<string>('status_transition');
  const [fromStatus, setFromStatus] = useState<string>(statuses[0]?.id || 'not_started');
  const [toStatus, setToStatus] = useState<string>(statuses[1]?.id || statuses[0]?.id || 'in_progress');
  const [itemType, setItemType] = useState<string>(hierarchy[0]?.type || 'task');
  const [mockRefId, setMockRefId] = useState<string>('MOCK-TRK-101');
  const [mockTitle, setMockTitle] = useState<string>('Sample work item for simulation');
  const [metadataJson, setMetadataJson] = useState<string>('{\n  "priority": "High"\n}');
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [result, setResult] = useState<DryRunSimulationResult | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    if (statuses.length > 0 && !statuses.some((s) => s.id === fromStatus)) {
      setFromStatus(statuses[0].id);
    }
    if (statuses.length > 0 && !statuses.some((s) => s.id === toStatus)) {
      setToStatus(statuses[Math.min(1, statuses.length - 1)].id);
    }
    if (hierarchy.length > 0 && !hierarchy.some((h) => h.type === itemType)) {
      setItemType(hierarchy[0].type);
    }
  }, [isOpen, statuses, hierarchy, fromStatus, toStatus, itemType]);

  const runSimulation = (rawJson: string = metadataJson) => {
    let parsedMetadata: Record<string, any> = {};
    try {
      const parsed = rawJson.trim() ? JSON.parse(rawJson) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setJsonError('Mock metadata must be a JSON object.');
        return;
      }
      parsedMetadata = parsed;
      setJsonError(null);
    } catch (err: any) {
      setJsonError(err?.message || 'Invalid JSON metadata.');
      return;
    }

    if (!schemaDraft || typeof schemaDraft !== 'object' || Array.isArray(schemaDraft)) {
      setResult(null);
      setJsonError('Schema draft must be a valid JSON object before simulating.');
      return;
    }

    try {
      const simResult = evaluateAutomationsDryRun(schemaDraft, {
        eventType,
        fromStatus,
        toStatus,
        itemType,
        externalRefId: mockRefId.trim() || 'MOCK-ITEM-1',
        title: mockTitle.trim() || 'Mock Work Item',
        metadata: parsedMetadata,
      });
      setResult(simResult);
    } catch (err: any) {
      setResult(null);
      setJsonError(err?.message || 'Unable to evaluate schema draft.');
    }
  };

  useEffect(() => {
    if (isOpen) {
      runSimulation();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  useModalScrollLock(isOpen);

  if (!isOpen || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/70 backdrop-blur-sm animate-in fade-in duration-150"
      role="dialog"
      aria-modal="true"
      aria-label="Test and Simulate Schema Automations"
      data-testid="automation-simulator-drawer"
    >
      <button
        type="button"
        aria-label="Close simulator backdrop"
        onClick={onClose}
        className="flex-1 cursor-default"
      />
      <div
        data-modal-content="true"
        className="w-full max-w-2xl h-full bg-slate-950 border-l border-slate-800 shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 bg-slate-900/70 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <FlaskConical className="w-4 h-4 text-emerald-400 shrink-0" />
              <h2 className="text-sm font-bold text-white">Test &amp; Simulate Schema</h2>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-300 border border-emerald-500/30">
                Dry-Run Sandbox · Zero DB Mutations
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-1">
              Evaluate unsaved transition guards and automation rules in memory before saving to production.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close simulator drawer"
            data-testid="simulator-close-button"
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto overscroll-contain scrollbar-thin scrollbar-thumb-slate-700 scrollbar-thumb-hover-orange-500 scrollbar-track-transparent p-5 space-y-5">
          {/* Controls */}
          <div className="p-4 rounded-xl bg-slate-900/50 border border-slate-800 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="sim-event-select" className="text-[11px] font-medium text-slate-300">
                  Trigger Event
                </label>
                <select
                  id="sim-event-select"
                  data-testid="simulator-event-select"
                  value={eventType}
                  onChange={(e) => setEventType(e.target.value)}
                  className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                >
                  {SIMULATOR_EVENTS.map((ev) => (
                    <option key={ev.value} value={ev.value}>
                      {ev.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label htmlFor="sim-type-select" className="text-[11px] font-medium text-slate-300">
                  Item Type
                </label>
                <select
                  id="sim-type-select"
                  data-testid="simulator-item-type-select"
                  value={itemType}
                  onChange={(e) => setItemType(e.target.value)}
                  className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                >
                  {hierarchy.map((h) => (
                    <option key={h.type} value={h.type}>
                      {h.label} ({h.type})
                    </option>
                  ))}
                  {hierarchy.length === 0 && <option value="task">Task (task)</option>}
                </select>
              </div>
            </div>

            {eventType === 'status_transition' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label htmlFor="sim-from-status" className="text-[11px] font-medium text-slate-300">
                    From Status
                  </label>
                  <select
                    id="sim-from-status"
                    data-testid="simulator-from-status-select"
                    value={fromStatus}
                    onChange={(e) => setFromStatus(e.target.value)}
                    className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                  >
                    {statuses.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label} ({s.id})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label htmlFor="sim-to-status" className="text-[11px] font-medium text-slate-300">
                    To Status
                  </label>
                  <select
                    id="sim-to-status"
                    data-testid="simulator-to-status-select"
                    value={toStatus}
                    onChange={(e) => setToStatus(e.target.value)}
                    className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                  >
                    {statuses.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label} ({s.id})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="sim-ref-id" className="text-[11px] font-medium text-slate-300">
                  Mock Ref ID
                </label>
                <input
                  id="sim-ref-id"
                  type="text"
                  value={mockRefId}
                  onChange={(e) => setMockRefId(e.target.value)}
                  className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-emerald-500"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="sim-title" className="text-[11px] font-medium text-slate-300">
                  Mock Title
                </label>
                <input
                  id="sim-title"
                  type="text"
                  value={mockTitle}
                  onChange={(e) => setMockTitle(e.target.value)}
                  className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor="sim-metadata-json" className="text-[11px] font-medium text-slate-300">
                Mock Item Metadata (JSON)
              </label>
              <textarea
                id="sim-metadata-json"
                data-testid="simulator-metadata-input"
                rows={4}
                spellCheck={false}
                value={metadataJson}
                onChange={(e) => {
                  setMetadataJson(e.target.value);
                  setJsonError(null);
                }}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-emerald-300 focus:outline-none focus:border-emerald-500"
              />
              {jsonError && (
                <p
                  data-testid="simulator-json-error"
                  className="text-[11px] text-red-400 flex items-center gap-1"
                >
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>{jsonError}</span>
                </p>
              )}
            </div>

            <button
              type="button"
              onClick={() => runSimulation()}
              data-testid="simulator-run-button"
              className="w-full sm:w-auto px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors"
            >
              <Play className="w-3.5 h-3.5" />
              <span>Run Simulation</span>
            </button>
          </div>

          {/* Results */}
          {result && (
            <div className="space-y-4" data-testid="simulator-results">
              {/* Transition Guardrail Breakdown */}
              <div className="p-4 rounded-xl bg-slate-900/40 border border-slate-800 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200 flex items-center gap-1.5">
                    {result.guardsAllowed ? (
                      <ShieldCheck className="w-4 h-4 text-emerald-400" />
                    ) : (
                      <ShieldAlert className="w-4 h-4 text-red-400" />
                    )}
                    <span>Guardrail Breakdown</span>
                  </h3>
                  <span
                    className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${
                      result.guardsAllowed
                        ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                        : 'bg-red-500/10 text-red-300 border-red-500/30'
                    }`}
                  >
                    {result.guardsAllowed ? 'Allowed' : 'Rejected'}
                  </span>
                </div>

                {result.guardChecks.length === 0 ? (
                  <p className="text-xs text-slate-500 italic">
                    No active transition guards apply to this event.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {result.guardChecks.map((gc) => (
                      <div
                        key={gc.guardId}
                        data-testid={`simulator-guard-${gc.guardId}`}
                        className={`p-2.5 rounded-lg border text-xs ${
                          gc.passed
                            ? 'bg-emerald-950/20 border-emerald-800/50 text-emerald-200'
                            : 'bg-red-950/30 border-red-700/60 text-red-200'
                        }`}
                      >
                        <div className="flex items-center gap-2 font-medium">
                          {gc.passed ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                          ) : (
                            <AlertCircle className="w-3.5 h-3.5 text-red-400 shrink-0" />
                          )}
                          <span>{gc.guardName}</span>
                          {!gc.applicable && (
                            <span className="text-[10px] font-mono text-slate-400">(exempt)</span>
                          )}
                        </div>
                        {gc.violations.length > 0 && (
                          <ul className="mt-1.5 pl-5 list-disc space-y-0.5 text-[11px] text-red-300">
                            {gc.violations.map((v, i) => (
                              <li key={i}>{v}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Rule Execution Tree */}
              <div className="p-4 rounded-xl bg-slate-900/40 border border-slate-800 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200">
                    Rule Execution Tree
                  </h3>
                  <div className="flex items-center gap-2 text-[10px] font-mono">
                    <span className="text-emerald-400">{result.matchedCount} matched</span>
                    <span className="text-slate-400">{result.skippedCount} skipped</span>
                  </div>
                </div>

                {result.ruleResults.length === 0 ? (
                  <p className="text-xs text-slate-500 italic">
                    No automation rules configured in this schema draft.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {result.ruleResults.map((rr) => (
                      <div
                        key={rr.ruleId}
                        data-testid={`simulator-rule-${rr.ruleId}`}
                        data-status={rr.status}
                        className={`p-3 rounded-lg border text-xs space-y-1.5 ${
                          rr.status === 'matched'
                            ? 'bg-emerald-950/20 border-emerald-700/50'
                            : 'bg-slate-950 border-slate-800/80'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            {rr.status === 'matched' ? (
                              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                            ) : (
                              <MinusCircle className="w-4 h-4 text-slate-500 shrink-0" />
                            )}
                            <span
                              className={`font-semibold truncate ${
                                rr.status === 'matched' ? 'text-white' : 'text-slate-400'
                              }`}
                            >
                              {rr.ruleName}
                            </span>
                          </div>
                          <span className="text-[10px] font-mono uppercase text-slate-400 shrink-0">
                            {rr.status}
                          </span>
                        </div>

                        {rr.skipReason && (
                          <p className="text-[11px] text-slate-500 pl-6">{rr.skipReason}</p>
                        )}

                        {rr.actionPreviews.length > 0 && (
                          <ul className="pl-6 space-y-1 text-[11px] text-emerald-200/90">
                            {rr.actionPreviews.map((ap, i) => (
                              <li key={i} className="font-mono break-words">
                                → {ap.summary}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Proposed Metadata Diff */}
              <div className="p-4 rounded-xl bg-slate-900/40 border border-slate-800 space-y-2.5">
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200">
                  Proposed Metadata Diff
                </h3>
                {result.proposedStatus !== result.initialStatus && (
                  <div className="p-2 rounded bg-amber-950/30 border border-amber-800/50 text-[11px] font-mono text-amber-200">
                    ~ status: {result.initialStatus} → {result.proposedStatus}
                  </div>
                )}
                {result.metadataDiff.length === 0 ? (
                  <p className="text-xs text-slate-500 italic">No metadata mutations proposed.</p>
                ) : (
                  <div
                    data-testid="simulator-metadata-diff"
                    className="space-y-1 font-mono text-[11px] bg-slate-950 p-3 rounded-lg border border-slate-800 overflow-x-auto"
                  >
                    {result.metadataDiff.map((entry) => (
                      <div
                        key={entry.key}
                        className={entry.kind === 'added' ? 'text-emerald-300' : 'text-amber-300'}
                      >
                        {entry.kind === 'added'
                          ? `+ ${entry.key}: ${String(entry.after)}`
                          : `~ ${entry.key}: ${String(entry.before)} → ${String(entry.after)}`}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Side-effect previews */}
              {(result.createdItemsPreview.length > 0 ||
                result.webhooksPreview.length > 0 ||
                result.commentsPreview.length > 0) && (
                <div className="p-4 rounded-xl bg-slate-900/40 border border-slate-800 space-y-2.5 text-xs">
                  <h3 className="font-bold uppercase tracking-wider text-slate-200">
                    Simulated Side Effects
                  </h3>
                  {result.createdItemsPreview.map((item, i) => (
                    <div key={i} className="flex items-start gap-2 text-slate-300">
                      <GitBranch className="w-3.5 h-3.5 text-sky-400 shrink-0 mt-0.5" />
                      <span>
                        Create <code className="text-sky-300">{item.item_type}</code>: {item.title}{' '}
                        {item.external_ref_id ? `(${item.external_ref_id})` : ''}
                      </span>
                    </div>
                  ))}
                  {result.webhooksPreview.map((wh, i) => (
                    <div key={i} className="flex items-start gap-2 text-slate-300">
                      <Webhook className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                      <span className="break-all">
                        Webhook POST {wh.url} <span className="text-slate-500">({wh.dryRunNote})</span>
                      </span>
                    </div>
                  ))}
                  {result.commentsPreview.map((cm, i) => (
                    <div key={i} className="flex items-start gap-2 text-slate-300">
                      <MessageSquare className="w-3.5 h-3.5 text-purple-400 shrink-0 mt-0.5" />
                      <span>Comment: {cm.content}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
