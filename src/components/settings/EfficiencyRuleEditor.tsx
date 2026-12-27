'use client';

import React, { useMemo, useState } from 'react';
import {
  Plus,
  Trash2,
  Save,
  RotateCcw,
  Calculator,
  Check,
  AlertCircle,
  Loader2,
  Layers,
} from 'lucide-react';
import {
  calculateStatementMetrics,
  mergeEfficiencyConfigs,
  type EfficiencyCategoryRule,
  type EfficiencyStatementConfig,
} from '@/lib/services/valueLedgerService';

export interface EfficiencyRuleEditorProps {
  scope: 'workspace' | 'project';
  initialConfig: EfficiencyStatementConfig;
  workspaceDefaults?: EfficiencyStatementConfig;
  availableStatuses?: Array<{ id: string; label: string }>;
  availableItemTypes?: Array<{ type: string; label: string }>;
  previewItems?: Array<Record<string, any>>;
  readOnly?: boolean;
  onSave: (config: EfficiencyStatementConfig) => Promise<{ success: boolean; error?: string | null }>;
}

const DEFAULT_PREVIEW_SAMPLE_ITEMS: Array<Record<string, any>> = [];

function createEmptyCategory(index: number): EfficiencyCategoryRule {
  return {
    id: `cat-${Date.now()}-${index}`,
    label: '',
    description: '',
    hours_per_item: 1.0,
    hourly_rate_override: null,
    formula: null,
    match: {
      item_types: [],
      statuses: [],
      metadata_tags: {},
    },
  };
}

export function EfficiencyRuleEditor({
  scope,
  initialConfig,
  workspaceDefaults,
  availableStatuses = [],
  availableItemTypes = [],
  previewItems = DEFAULT_PREVIEW_SAMPLE_ITEMS,
  readOnly = false,
  onSave,
}: EfficiencyRuleEditorProps) {
  const [config, setConfig] = useState<EfficiencyStatementConfig>(() => ({
    ...initialConfig,
    inherit_workspace_defaults:
      scope === 'project' ? initialConfig.inherit_workspace_defaults !== false : false,
    categories: (initialConfig.categories || []).map((c) => ({
      ...c,
      match: {
        item_types: [...(c.match?.item_types || [])],
        statuses: [...(c.match?.statuses || [])],
        metadata_tags: { ...(c.match?.metadata_tags || {}) },
      },
    })),
  }));
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewCountInput, setPreviewCountInput] = useState<number>(1);
  const [tagDrafts, setTagDrafts] = useState<Record<string, { key: string; value: string }>>({});
  const [statusDrafts, setStatusDrafts] = useState<Record<string, string>>({});
  const [itemTypeDrafts, setItemTypeDrafts] = useState<Record<string, string>>({});

  const effectivePreviewConfig = useMemo(() => {
    if (scope === 'project' && config.inherit_workspace_defaults && workspaceDefaults) {
      return mergeEfficiencyConfigs(workspaceDefaults, config);
    }
    return mergeEfficiencyConfigs(null, config);
  }, [scope, config, workspaceDefaults]);

  const effectivePreviewItems = useMemo(() => {
    if (previewItems.length > 0) return previewItems;
    const copies = Math.max(0, Math.min(100, Math.floor(previewCountInput || 0)));
    if (copies === 0) return [];
    const generated: Array<Record<string, any>> = [];
    for (const cat of effectivePreviewConfig.categories) {
      for (let i = 0; i < copies; i++) {
        generated.push({
          item_type: cat.match?.item_types?.[0] || 'task',
          status: cat.match?.statuses?.[0] || 'complete',
          metadata: {
            [effectivePreviewConfig.work_unit_field]: 1,
            ...(cat.match?.metadata_tags || {}),
          },
        });
      }
    }
    return generated;
  }, [previewItems, previewCountInput, effectivePreviewConfig]);

  const liveMetrics = useMemo(
    () => calculateStatementMetrics(effectivePreviewItems, effectivePreviewConfig),
    [effectivePreviewItems, effectivePreviewConfig]
  );

  const updateField = <K extends keyof EfficiencyStatementConfig>(
    key: K,
    value: EfficiencyStatementConfig[K]
  ) => {
    if (readOnly) return;
    setConfig((prev) => ({ ...prev, [key]: value }));
    setSavedNotice(false);
    setError(null);
  };

  const updateCategory = (idx: number, patch: Partial<EfficiencyCategoryRule>) => {
    if (readOnly) return;
    setConfig((prev) => ({
      ...prev,
      categories: prev.categories.map((cat, i) => (i === idx ? { ...cat, ...patch } : cat)),
    }));
    setSavedNotice(false);
    setError(null);
  };

  const toggleMatchToken = (
    idx: number,
    field: 'item_types' | 'statuses',
    token: string
  ) => {
    if (readOnly) return;
    const current = config.categories[idx]?.match?.[field] || [];
    const next = current.includes(token)
      ? current.filter((t) => t !== token)
      : [...current, token];
    updateCategory(idx, {
      match: {
        ...(config.categories[idx]?.match || {}),
        [field]: next,
      },
    });
  };

  const addMetadataTag = (catId: string, idx: number) => {
    if (readOnly) return;
    const draft = tagDrafts[catId];
    if (!draft?.key?.trim() || !draft?.value?.trim()) return;
    const existing = config.categories[idx]?.match?.metadata_tags || {};
    updateCategory(idx, {
      match: {
        ...(config.categories[idx]?.match || {}),
        metadata_tags: {
          ...existing,
          [draft.key.trim()]: draft.value.trim(),
        },
      },
    });
    setTagDrafts((prev) => ({ ...prev, [catId]: { key: '', value: '' } }));
  };

  const removeMetadataTag = (idx: number, tagKey: string) => {
    if (readOnly) return;
    const existing = { ...(config.categories[idx]?.match?.metadata_tags || {}) };
    delete existing[tagKey];
    updateCategory(idx, {
      match: {
        ...(config.categories[idx]?.match || {}),
        metadata_tags: existing,
      },
    });
  };

  const handleAddCategory = () => {
    if (readOnly) return;
    setConfig((prev) => ({
      ...prev,
      categories: [...prev.categories, createEmptyCategory(prev.categories.length + 1)],
    }));
    setSavedNotice(false);
  };

  const handleRemoveCategory = (idx: number) => {
    if (readOnly) return;
    setConfig((prev) => ({
      ...prev,
      categories: prev.categories.filter((_, i) => i !== idx),
    }));
    setSavedNotice(false);
  };

  const handleReset = () => {
    setConfig({
      ...initialConfig,
      categories: (initialConfig.categories || []).map((c) => ({ ...c })),
    });
    setError(null);
    setSavedNotice(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly || saving) return;

    const invalidCat = config.categories.find((c) => !c.label.trim());
    if (invalidCat) {
      setError('Every category rule requires a label.');
      return;
    }

    if (!Number.isFinite(config.baseline_hourly_rate) || config.baseline_hourly_rate <= 0) {
      setError('Baseline hourly rate must be greater than 0.');
      return;
    }

    setSaving(true);
    setError(null);
    setSavedNotice(false);
    try {
      const res = await onSave(config);
      if (!res.success) {
        setError(res.error || 'Failed to save efficiency configuration.');
      } else {
        setSavedNotice(true);
        setTimeout(() => setSavedNotice(false), 3000);
      }
    } catch (err: any) {
      setError(err?.message || 'Unexpected error saving efficiency configuration.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-6" data-testid="efficiency-rule-editor">
      {error && (
        <div
          role="alert"
          data-testid="efficiency-editor-error"
          className="p-3.5 rounded-xl bg-red-950/70 border border-red-700/60 text-xs text-red-200 flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {savedNotice && (
        <div
          role="status"
          data-testid="efficiency-editor-saved"
          className="p-3.5 rounded-xl bg-emerald-950/60 border border-emerald-500/40 text-xs text-emerald-200 flex items-center gap-2"
        >
          <Check className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>Efficiency configuration saved.</span>
        </div>
      )}

      {/* Inheritance Toggle (Project Scope) */}
      {scope === 'project' && (
        <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 flex items-center justify-between gap-4">
          <div className="space-y-0.5">
            <label
              htmlFor="inherit-workspace-defaults-toggle"
              className="text-sm font-semibold text-white cursor-pointer"
            >
              Inherit Workspace Baseline Defaults
            </label>
            <p className="text-xs text-slate-400">
              Deep-merge project overrides on top of workspace defaults. Disable to configure an isolated formula set.
            </p>
          </div>
          <button
            id="inherit-workspace-defaults-toggle"
            type="button"
            role="switch"
            aria-checked={config.inherit_workspace_defaults !== false}
            disabled={readOnly}
            data-testid="inherit-workspace-defaults-toggle"
            onClick={() => updateField('inherit_workspace_defaults', !config.inherit_workspace_defaults)}
            className={`w-11 h-6 shrink-0 flex items-center rounded-full p-1 transition-colors disabled:opacity-50 ${
              config.inherit_workspace_defaults !== false ? 'bg-emerald-500' : 'bg-slate-700'
            }`}
          >
            <span
              className={`bg-white w-4 h-4 rounded-full shadow transform transition-transform ${
                config.inherit_workspace_defaults !== false ? 'translate-x-5' : 'translate-x-0'
              }`}
            />
          </button>
        </div>
      )}

      {/* Baseline Parameters */}
      <div className="p-5 rounded-xl bg-slate-900/60 border border-slate-800 space-y-4">
        <div className="flex items-center gap-2 border-b border-slate-800 pb-3">
          <Layers className="w-4 h-4 text-emerald-400" />
          <h3 className="text-sm font-bold uppercase tracking-wider text-slate-200">
            Baseline Valuation Parameters
          </h3>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <label className="space-y-1.5 text-xs">
            <span className="font-medium text-slate-400">Baseline Hourly Rate ({config.currency_symbol}/hr)</span>
            <input
              type="number"
              min="1"
              step="0.5"
              value={config.baseline_hourly_rate}
              disabled={readOnly}
              data-testid="baseline-hourly-rate-input"
              onChange={(e) => updateField('baseline_hourly_rate', Number(e.target.value))}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono focus:outline-none focus:border-emerald-500 disabled:opacity-50"
            />
          </label>

          <label className="space-y-1.5 text-xs">
            <span className="font-medium text-slate-400">Currency Symbol</span>
            <input
              type="text"
              maxLength={8}
              value={config.currency_symbol}
              disabled={readOnly}
              data-testid="currency-symbol-input"
              onChange={(e) => updateField('currency_symbol', e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono focus:outline-none focus:border-emerald-500 disabled:opacity-50"
              placeholder="$"
            />
          </label>

          <label className="space-y-1.5 text-xs">
            <span className="font-medium text-slate-400">Work Unit Field</span>
            <input
              type="text"
              value={config.work_unit_field}
              disabled={readOnly}
              data-testid="work-unit-field-input"
              onChange={(e) => updateField('work_unit_field', e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-emerald-300 font-mono focus:outline-none focus:border-emerald-500 disabled:opacity-50"
              placeholder="story_points"
            />
          </label>

          <label className="space-y-1.5 text-xs">
            <span className="font-medium text-slate-400">Platform Fee ({config.currency_symbol})</span>
            <input
              type="number"
              min="0"
              step="0.01"
              value={config.platform_subscription_fee}
              disabled={readOnly}
              data-testid="platform-fee-input"
              onChange={(e) => updateField('platform_subscription_fee', Number(e.target.value))}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono focus:outline-none focus:border-emerald-500 disabled:opacity-50"
            />
          </label>
        </div>
      </div>

      {/* Dynamic Category Repeater */}
      <div className="p-5 rounded-xl bg-slate-900/60 border border-slate-800 space-y-4">
        <div className="flex items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div>
            <h3 className="text-sm font-bold uppercase tracking-wider text-slate-200">
              Efficiency Categories
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Define match predicates and hours saved per matched work item.
            </p>
          </div>
          {!readOnly && (
            <button
              type="button"
              onClick={handleAddCategory}
              data-testid="add-category-btn"
              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-slate-950 text-xs font-bold flex items-center gap-1.5 transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Category</span>
            </button>
          )}
        </div>

        {config.categories.length === 0 ? (
          <div className="p-8 rounded-xl border border-dashed border-slate-800 text-center space-y-2">
            <p className="text-xs font-medium text-slate-300">No custom categories configured.</p>
            <p className="text-[11px] text-slate-500">
              Add a category rule to classify matched items and calculate efficiency yield dynamically.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {config.categories.map((cat, idx) => {
              const draftTag = tagDrafts[cat.id] || { key: '', value: '' };
              const previewCat = liveMetrics.categories[idx];
              return (
                <div
                  key={cat.id}
                  data-testid={`efficiency-category-row-${idx}`}
                  className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-4"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3 flex-1">
                      <label className="space-y-1 text-xs md:col-span-2">
                        <span className="text-slate-400 font-medium">Category Label</span>
                        <input
                          type="text"
                          value={cat.label}
                          disabled={readOnly}
                          data-testid={`category-label-${idx}`}
                          onChange={(e) => updateCategory(idx, { label: e.target.value })}
                          placeholder="e.g. Forced Ad Removals"
                          className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white focus:outline-none focus:border-emerald-500"
                        />
                      </label>
                      <label className="space-y-1 text-xs">
                        <span className="text-slate-400 font-medium">Hours / Item</span>
                        <input
                          type="number"
                          min="0"
                          step="0.05"
                          value={cat.hours_per_item}
                          disabled={readOnly}
                          data-testid={`category-hours-${idx}`}
                          onChange={(e) =>
                            updateCategory(idx, { hours_per_item: Number(e.target.value) })
                          }
                          className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-emerald-300 font-mono focus:outline-none focus:border-emerald-500"
                        />
                      </label>
                    </div>
                    {!readOnly && (
                      <button
                        type="button"
                        onClick={() => handleRemoveCategory(idx)}
                        data-testid={`remove-category-${idx}`}
                        className="mt-5 p-2 rounded-lg text-slate-500 hover:text-red-400 hover:bg-slate-900 transition-colors"
                        title="Remove category"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <label className="space-y-1 text-xs">
                      <span className="text-slate-400 font-medium">
                        Hourly Rate Override (optional, {config.currency_symbol}/hr)
                      </span>
                      <input
                        type="number"
                        min="0"
                        step="0.5"
                        value={cat.hourly_rate_override ?? ''}
                        disabled={readOnly}
                        onChange={(e) =>
                          updateCategory(idx, {
                            hourly_rate_override:
                              e.target.value.trim() === '' ? null : Number(e.target.value),
                          })
                        }
                        placeholder={`Inherits ${config.currency_symbol}${config.baseline_hourly_rate}/hr`}
                        className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white font-mono focus:outline-none focus:border-emerald-500"
                      />
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-slate-400 font-medium">
                        Formula Override (optional, e.g. <code>item_count * hours_per_item</code>)
                      </span>
                      <input
                        type="text"
                        value={cat.formula ?? ''}
                        disabled={readOnly}
                        onChange={(e) =>
                          updateCategory(idx, {
                            formula: e.target.value.trim() ? e.target.value : null,
                          })
                        }
                        placeholder="item_count * hours_per_item"
                        className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-sky-300 font-mono focus:outline-none focus:border-emerald-500"
                      />
                    </label>
                  </div>

                  {/* Match Criteria Builder */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-slate-800/80">
                    <div className="space-y-1.5">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                        Match Statuses
                      </span>
                      {availableStatuses.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5">
                          {availableStatuses.map((s) => {
                            const selected = (cat.match?.statuses || []).includes(s.id);
                            return (
                              <button
                                key={s.id}
                                type="button"
                                disabled={readOnly}
                                onClick={() => toggleMatchToken(idx, 'statuses', s.id)}
                                className={`px-2 py-1 rounded text-[11px] font-mono border transition-colors ${
                                  selected
                                    ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-slate-700'
                                }`}
                              >
                                {s.label}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <input
                          type="text"
                          value={
                            Object.prototype.hasOwnProperty.call(statusDrafts, cat.id)
                              ? statusDrafts[cat.id]
                              : (cat.match?.statuses || []).join(', ')
                          }
                          disabled={readOnly}
                          data-testid={`category-statuses-input-${idx}`}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setStatusDrafts((prev) => ({ ...prev, [cat.id]: raw }));
                            updateCategory(idx, {
                              match: {
                                ...(cat.match || {}),
                                statuses: raw
                                  .split(',')
                                  .map((s) => s.trim())
                                  .filter(Boolean),
                              },
                            });
                          }}
                          placeholder="e.g. complete, resolved"
                          className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-emerald-500"
                        />
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                        Match Item Types
                      </span>
                      {availableItemTypes.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5">
                          {availableItemTypes.map((h) => {
                            const selected = (cat.match?.item_types || []).includes(h.type);
                            return (
                              <button
                                key={h.type}
                                type="button"
                                disabled={readOnly}
                                onClick={() => toggleMatchToken(idx, 'item_types', h.type)}
                                className={`px-2 py-1 rounded text-[11px] font-mono border transition-colors ${
                                  selected
                                    ? 'bg-sky-500/20 border-sky-500/50 text-sky-300'
                                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-slate-700'
                                }`}
                              >
                                {h.label}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <input
                          type="text"
                          value={
                            Object.prototype.hasOwnProperty.call(itemTypeDrafts, cat.id)
                              ? itemTypeDrafts[cat.id]
                              : (cat.match?.item_types || []).join(', ')
                          }
                          disabled={readOnly}
                          data-testid={`category-item-types-input-${idx}`}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setItemTypeDrafts((prev) => ({ ...prev, [cat.id]: raw }));
                            updateCategory(idx, {
                              match: {
                                ...(cat.match || {}),
                                item_types: raw
                                  .split(',')
                                  .map((t) => t.trim())
                                  .filter(Boolean),
                              },
                            });
                          }}
                          placeholder="e.g. story, task, bug"
                          className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-emerald-500"
                        />
                      )}
                    </div>
                  </div>

                  {/* Metadata Tag Predicates */}
                  <div className="space-y-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                      Metadata Tag Filters
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {Object.entries(cat.match?.metadata_tags || {}).map(([k, v]) => (
                        <span
                          key={k}
                          className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-[11px] font-mono text-slate-200"
                        >
                          <span>
                            {k}={String(v)}
                          </span>
                          {!readOnly && (
                            <button
                              type="button"
                              onClick={() => removeMetadataTag(idx, k)}
                              className="text-slate-500 hover:text-red-400"
                              aria-label={`Remove tag ${k}`}
                            >
                              ×
                            </button>
                          )}
                        </span>
                      ))}
                    </div>
                    {!readOnly && (
                      <div className="flex flex-wrap gap-2">
                        <input
                          type="text"
                          placeholder="key"
                          value={draftTag.key}
                          onChange={(e) =>
                            setTagDrafts((prev) => ({
                              ...prev,
                              [cat.id]: { ...draftTag, key: e.target.value },
                            }))
                          }
                          className="w-32 px-2.5 py-1 rounded bg-slate-900 border border-slate-800 text-xs font-mono text-white"
                        />
                        <input
                          type="text"
                          placeholder="value"
                          value={draftTag.value}
                          onChange={(e) =>
                            setTagDrafts((prev) => ({
                              ...prev,
                              [cat.id]: { ...draftTag, value: e.target.value },
                            }))
                          }
                          className="w-36 px-2.5 py-1 rounded bg-slate-900 border border-slate-800 text-xs font-mono text-white"
                        />
                        <button
                          type="button"
                          onClick={() => addMetadataTag(cat.id, idx)}
                          className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-xs text-slate-200"
                        >
                          Add Tag
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Per-category live preview chip */}
                  {previewCat && (
                    <div
                      data-testid={`category-preview-${idx}`}
                      className="text-[11px] font-mono text-emerald-300 bg-emerald-950/30 border border-emerald-900/50 rounded-lg px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                    >
                      <span>
                        Preview ({previewCat.matched_count} matched item{previewCat.matched_count === 1 ? '' : 's'})
                      </span>
                      <span>
                        {previewCat.hours_reclaimed.toFixed(2)} hrs · {config.currency_symbol}
                        {previewCat.realized_value.toLocaleString('en-US', {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2,
                        })}
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Live Preview Summary */}
      <div
        data-testid="efficiency-live-preview"
        className="p-5 rounded-xl bg-gradient-to-r from-slate-900 via-slate-900/80 to-emerald-950/30 border border-emerald-500/30 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Calculator className="w-4 h-4 text-emerald-400" />
            <h3 className="text-sm font-bold uppercase tracking-wider text-white">
              Live Calculation Preview
            </h3>
          </div>
          {previewItems.length === 0 && config.categories.length > 0 && (
            <label className="flex items-center gap-2 text-xs text-slate-400">
              <span>Simulate items per category:</span>
              <input
                type="number"
                min="0"
                max="100"
                value={previewCountInput}
                onChange={(e) => setPreviewCountInput(Number(e.target.value))}
                data-testid="preview-item-count-input"
                className="w-16 px-2 py-1 rounded bg-slate-950 border border-slate-700 font-mono text-white text-center"
              />
            </label>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="p-3.5 rounded-lg bg-slate-950/80 border border-slate-800 space-y-1">
            <span className="text-[11px] text-slate-400 uppercase tracking-wider">Hours Reclaimed</span>
            <p className="text-xl font-bold font-mono text-emerald-400" data-testid="preview-total-hours">
              {liveMetrics.total_hours_reclaimed.toFixed(2)} hrs
            </p>
          </div>
          <div className="p-3.5 rounded-lg bg-slate-950/80 border border-slate-800 space-y-1">
            <span className="text-[11px] text-slate-400 uppercase tracking-wider">Gross Value</span>
            <p className="text-xl font-bold font-mono text-amber-300" data-testid="preview-gross-value">
              {liveMetrics.currency_symbol}
              {liveMetrics.gross_realized_value.toLocaleString('en-US', {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              })}
            </p>
          </div>
          <div className="p-3.5 rounded-lg bg-slate-950/80 border border-slate-800 space-y-1">
            <span className="text-[11px] text-slate-400 uppercase tracking-wider">Net Savings</span>
            <p className="text-xl font-bold font-mono text-white" data-testid="preview-net-savings">
              {liveMetrics.currency_symbol}
              {liveMetrics.net_realized_savings.toLocaleString('en-US', {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              })}
            </p>
          </div>
        </div>
      </div>

      {/* Footer Actions */}
      {!readOnly && (
        <div className="flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={handleReset}
            disabled={saving}
            className="px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-xs font-medium text-slate-300 flex items-center gap-1.5 transition-colors disabled:opacity-50"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset</span>
          </button>
          <button
            type="submit"
            disabled={saving}
            data-testid="save-efficiency-config-btn"
            className="px-5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-slate-950 text-xs font-bold flex items-center gap-1.5 transition-colors disabled:opacity-50"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            <span>{saving ? 'Saving...' : 'Save Configuration'}</span>
          </button>
        </div>
      )}
    </form>
  );
}
