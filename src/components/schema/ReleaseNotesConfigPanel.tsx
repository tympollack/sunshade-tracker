'use client';

import React, { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useModalScrollLock } from '@/hooks/useModalScrollLock';
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Eye,
  X,
  Plus,
  Loader2,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';
import type { ProjectSettings, WorkItem } from '@/types/tracker';
import {
  DEFAULT_RELEASE_NOTES_CATEGORIES,
  type ReleaseNotesCadence,
  type ReleaseNotesConfig,
  type ReleaseNotesDestination,
  type ReleaseNotesTone,
} from '@/types/release-notes';
import {
  formatReleaseNotesMarkdown,
  validatePeplinkTone,
} from '@/lib/services/releaseNotesFormatter';

const WEEKDAYS = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
];

export interface ReleaseNotesConfigPanelProps {
  settings: ProjectSettings;
  onChange: (updatedSettings: ProjectSettings) => void;
  projectId?: string | null;
  tenantSlug?: string;
  activeItems?: WorkItem[];
  readOnly?: boolean;
}

export function ReleaseNotesConfigPanel({
  settings,
  onChange,
  projectId,
  tenantSlug,
  activeItems = [],
  readOnly = false,
}: ReleaseNotesConfigPanelProps) {
  const [destOpen, setDestOpen] = useState(true);
  const [newCategory, setNewCategory] = useState('');
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  const [previewMarkdown, setPreviewMarkdown] = useState('');
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewCount, setPreviewCount] = useState(0);

  useModalScrollLock(isPreviewOpen);

  const availableStatuses = useMemo(
    () => (Array.isArray(settings.statuses) ? settings.statuses : []),
    [settings.statuses]
  );

  const config: ReleaseNotesConfig = useMemo(() => {
    const raw = settings.release_notes_config;
    const defaultCompleted = availableStatuses
      .filter((s) => s.is_completed)
      .map((s) => s.id);
    return {
      enabled: Boolean(raw?.enabled),
      cadence:
        raw?.cadence === 'daily' || raw?.cadence === 'sprint_close'
          ? raw.cadence
          : 'weekly',
      weekday: raw?.weekday || 'Friday',
      utc_time: raw?.utc_time || '17:00',
      tracked_statuses:
        Array.isArray(raw?.tracked_statuses) && raw.tracked_statuses.length > 0
          ? raw.tracked_statuses
          : defaultCompleted,
      categories:
        Array.isArray(raw?.categories) && raw.categories.length > 0
          ? raw.categories
          : [...DEFAULT_RELEASE_NOTES_CATEGORIES],
      tone:
        raw?.tone === 'technical_spec' || raw?.tone === 'executive_value'
          ? raw.tone
          : 'peplink_plain',
      destinations: Array.isArray(raw?.destinations) ? raw.destinations : [],
      ...(typeof raw?.last_dispatched_period === 'string' && raw.last_dispatched_period.trim()
        ? { last_dispatched_period: raw.last_dispatched_period.trim() }
        : {}),
      ...(typeof raw?.last_dispatched_at === 'string' && raw.last_dispatched_at.trim()
        ? { last_dispatched_at: raw.last_dispatched_at.trim() }
        : {}),
      ...(typeof raw?.last_dispatched_window_end === 'string' &&
      raw.last_dispatched_window_end.trim()
        ? { last_dispatched_window_end: raw.last_dispatched_window_end.trim() }
        : {}),
    };
  }, [settings.release_notes_config, availableStatuses]);

  const githubDest = useMemo(() => {
    return config.destinations.find((d) => d.type === 'github_commit') as
      | Extract<ReleaseNotesDestination, { type: 'github_commit' }>
      | undefined;
  }, [config.destinations]);

  const webhookDest = useMemo(() => {
    return config.destinations.find((d) => d.type === 'webhook') as
      | Extract<ReleaseNotesDestination, { type: 'webhook' }>
      | undefined;
  }, [config.destinations]);

  const updateConfig = (patch: Partial<ReleaseNotesConfig>) => {
    if (readOnly) return;
    onChange({
      ...settings,
      release_notes_config: {
        ...(settings.release_notes_config || {}),
        ...config,
        ...patch,
      },
    });
  };

  const toggleStatus = (statusId: string) => {
    if (readOnly) return;
    const exists = config.tracked_statuses.includes(statusId);
    const nextStatuses = exists
      ? config.tracked_statuses.filter((s) => s !== statusId)
      : [...config.tracked_statuses, statusId];
    updateConfig({ tracked_statuses: nextStatuses });
  };

  const updateGithubPath = (filePath: string) => {
    const idx = config.destinations.findIndex((d) => d.type === 'github_commit');
    if (!filePath.trim()) {
      if (idx === -1) return;
      const next = config.destinations.filter((_, i) => i !== idx);
      updateConfig({ destinations: next });
      return;
    }
    if (idx === -1) {
      updateConfig({
        destinations: [...config.destinations, { type: 'github_commit' as const, file_path: filePath }],
      });
      return;
    }
    const next = config.destinations.map((d, i) =>
      i === idx && d.type === 'github_commit' ? { ...d, file_path: filePath } : d
    );
    updateConfig({ destinations: next });
  };

  const updateWebhookUrl = (url: string) => {
    const idx = config.destinations.findIndex((d) => d.type === 'webhook');
    if (!url.trim()) {
      if (idx === -1) return;
      const next = config.destinations.filter((_, i) => i !== idx);
      updateConfig({ destinations: next });
      return;
    }
    if (idx === -1) {
      updateConfig({
        destinations: [...config.destinations, { type: 'webhook' as const, url }],
      });
      return;
    }
    const next = config.destinations.map((d, i) =>
      i === idx && d.type === 'webhook' ? { ...d, url } : d
    );
    updateConfig({ destinations: next });
  };

  const addCategory = () => {
    const cleaned = newCategory.trim();
    if (!cleaned || config.categories.includes(cleaned)) return;
    updateConfig({ categories: [...config.categories, cleaned] });
    setNewCategory('');
  };

  const removeCategory = (cat: string) => {
    if (readOnly || config.categories.length <= 1) return;
    updateConfig({ categories: config.categories.filter((c) => c !== cat) });
  };

  const handlePreviewDigest = async () => {
    setIsPreviewOpen(true);
    setIsLoadingPreview(true);
    setPreviewError(null);

    try {
      if (projectId) {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (tenantSlug) headers['x-tenant-slug'] = tenantSlug;
        const res = await fetch(
          `/api/v1/projects/${encodeURIComponent(projectId)}/release-notes/preview`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ config, days: 7 }),
          }
        );
        if (res.ok) {
          const data = await res.json();
          if (data?.digest?.markdown) {
            setPreviewMarkdown(data.digest.markdown);
            setPreviewCount(Number(data.digest.itemsCount || 0));
            return;
          }
        }
      }

      // Local dry-run preview fallback from in-memory activeItems
      const now = new Date();
      const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      const trackedSet = new Set(config.tracked_statuses.map((s) => s.toLowerCase()));
      const matchingItems = activeItems.filter((it) => {
        if (!trackedSet.has(String(it.status || '').toLowerCase())) return false;
        if (it.metadata?.suppress_changelog === true) return false;
        const ts = it.metadata?.completed_at || it.metadata?.merged_at || it.updated_at;
        if (!ts) return true;
        return new Date(ts).getTime() >= weekAgo.getTime();
      });

      const formatted = formatReleaseNotesMarkdown({
        window: { start: weekAgo.toISOString(), end: now.toISOString() },
        project: { id: projectId || 'draft', name: 'Project Digest', slug: projectId || 'project' },
        config,
        items: matchingItems.map((it) => ({
          id: it.id,
          external_ref_id: it.external_ref_id,
          parent_id: it.parent_id,
          item_type: it.item_type,
          status: it.status,
          title: it.title,
          description: it.description,
          completed_at: it.metadata?.completed_at || it.updated_at,
          pr_url: it.metadata?.pr_url || null,
          docs_url: it.metadata?.docs_url || null,
          metadata: it.metadata || {},
          children: [],
        })),
        totalItems: matchingItems.length,
      });

      setPreviewMarkdown(formatted.markdown);
      setPreviewCount(matchingItems.length);
    } catch (err: any) {
      setPreviewError(err?.message || 'Failed to generate preview digest.');
    } finally {
      setIsLoadingPreview(false);
    }
  };

  const toneCheck = useMemo(() => validatePeplinkTone(previewMarkdown), [previewMarkdown]);

  return (
    <div
      data-testid="release-notes-config-panel"
      className="p-5 rounded-2xl bg-slate-950 border border-slate-800 space-y-4 shadow-sm"
    >
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-900 pb-3">
        <div>
          <div className="flex items-center space-x-2">
            <BookOpen className="w-4 h-4 text-sky-400" />
            <h3 className="text-sm font-bold uppercase tracking-wider text-slate-200">
              What&apos;s New &amp; Docs Sync
            </h3>
          </div>
          <p className="text-xs text-slate-400 mt-1">
            Automatically aggregate completed deliverables and publish concise release digests.
          </p>
        </div>

        <button
          type="button"
          onClick={handlePreviewDigest}
          data-testid="preview-release-digest-button"
          className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-sky-500/10 hover:bg-sky-500/20 border border-sky-500/30 text-sky-300 text-xs font-semibold transition-colors shrink-0"
        >
          <Eye className="w-3.5 h-3.5" />
          <span>Preview Digest</span>
        </button>
      </div>

      {/* Enable Toggle */}
      <label className="flex items-center justify-between gap-3 p-3 rounded-xl bg-slate-900/50 border border-slate-800 cursor-pointer">
        <span className="text-xs font-semibold text-slate-200">
          Automated Release Digests &amp; Docs Sync
        </span>
        <input
          type="checkbox"
          data-testid="release-notes-enabled-toggle"
          checked={config.enabled}
          disabled={readOnly}
          onChange={(e) => updateConfig({ enabled: e.target.checked })}
          className="rounded border-slate-700 bg-slate-950 text-sky-500 focus:ring-sky-500"
        />
      </label>

      {/* Cadence & Tone */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="space-y-1">
          <label htmlFor="rn-cadence-select" className="text-[11px] font-medium text-slate-400">
            Cadence
          </label>
          <select
            id="rn-cadence-select"
            data-testid="release-notes-cadence-select"
            value={config.cadence}
            disabled={readOnly}
            onChange={(e) => updateConfig({ cadence: e.target.value as ReleaseNotesCadence })}
            className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-sky-500"
          >
            <option value="daily">Daily</option>
            <option value="weekly">Weekly</option>
            <option value="sprint_close">At Sprint Close</option>
          </select>
        </div>

        <div className="space-y-1">
          <label htmlFor="rn-tone-select" className="text-[11px] font-medium text-slate-400">
            Tone &amp; Audience
          </label>
          <select
            id="rn-tone-select"
            data-testid="release-notes-tone-select"
            value={config.tone}
            disabled={readOnly}
            onChange={(e) => updateConfig({ tone: e.target.value as ReleaseNotesTone })}
            className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-sky-500"
          >
            <option value="peplink_plain">Peplink Plain Language</option>
            <option value="technical_spec">Technical Engineering Spec</option>
            <option value="executive_value">Executive Value</option>
          </select>
        </div>
      </div>

      {/* Weekly Schedule Picker */}
      {config.cadence === 'weekly' && (
        <div
          data-testid="release-notes-weekly-schedule"
          className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 rounded-xl bg-slate-900/40 border border-slate-800"
        >
          <div className="space-y-1">
            <label htmlFor="rn-weekday-select" className="text-[11px] font-medium text-slate-400">
              Weekday
            </label>
            <select
              id="rn-weekday-select"
              value={config.weekday || 'Friday'}
              disabled={readOnly}
              onChange={(e) => updateConfig({ weekday: e.target.value })}
              className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-sky-500"
            >
              {WEEKDAYS.map((day) => (
                <option key={day} value={day}>
                  {day}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label htmlFor="rn-utc-time" className="text-[11px] font-medium text-slate-400">
              UTC Time
            </label>
            <input
              id="rn-utc-time"
              type="time"
              value={config.utc_time || '17:00'}
              disabled={readOnly}
              onChange={(e) => updateConfig({ utc_time: e.target.value })}
              className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-sky-500"
            />
          </div>
          <p className="sm:col-span-2 text-[11px] text-slate-400">
            Automated checks run once daily at 17:00 UTC. Weekly times set after 17:00 UTC dispatch on the next daily run.
          </p>
        </div>
      )}

      {/* Dynamic Tracked Status Checkboxes */}
      <div className="space-y-2">
        <span className="text-[11px] font-medium text-slate-400 block">
          Tracked Statuses (populated from project schema)
        </span>
        <div className="flex flex-wrap gap-2">
          {availableStatuses.map((status) => {
            const checked = config.tracked_statuses.includes(status.id);
            return (
              <label
                key={status.id}
                data-testid={`rn-status-checkbox-${status.id}`}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs cursor-pointer ${
                  checked
                    ? 'bg-sky-500/15 border-sky-500/40 text-sky-200'
                    : 'bg-slate-900 border-slate-800 text-slate-400'
                }`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={readOnly}
                  onChange={() => toggleStatus(status.id)}
                  className="rounded border-slate-700 bg-slate-950 text-sky-500"
                />
                <span>{status.label}</span>
              </label>
            );
          })}
        </div>
      </div>

      {/* Category Labels */}
      <div className="space-y-2">
        <span className="text-[11px] font-medium text-slate-400 block">Category Labels</span>
        <div className="flex flex-wrap gap-1.5">
          {config.categories.map((cat) => (
            <span
              key={cat}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-slate-900 border border-slate-700 text-xs text-slate-200"
            >
              <span>{cat}</span>
              {!readOnly && config.categories.length > 1 && (
                <button
                  type="button"
                  aria-label={`Remove category ${cat}`}
                  onClick={() => removeCategory(cat)}
                  className="text-slate-500 hover:text-red-400"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </span>
          ))}
        </div>
        {!readOnly && (
          <div className="flex gap-2 max-w-xs">
            <input
              type="text"
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value)}
              placeholder="Add category..."
              className="flex-1 px-2.5 py-1 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-sky-500"
            />
            <button
              type="button"
              onClick={addCategory}
              className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 inline-flex items-center gap-1"
            >
              <Plus className="w-3 h-3" />
              <span>Add</span>
            </button>
          </div>
        )}
      </div>

      {/* Destination Accordion */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/30 overflow-hidden">
        <button
          type="button"
          onClick={() => setDestOpen((o) => !o)}
          className="w-full px-3.5 py-2.5 flex items-center justify-between text-xs font-semibold text-slate-200 hover:bg-slate-900/60"
        >
          <span>Dispatch Destinations (GitHub &amp; Webhook)</span>
          {destOpen ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </button>
        {destOpen && (
          <div className="p-3.5 border-t border-slate-800 space-y-3">
            <div className="space-y-1">
              <label htmlFor="rn-github-path" className="text-[11px] font-medium text-slate-400">
                Target GitHub Markdown File Path
              </label>
              <input
                id="rn-github-path"
                type="text"
                disabled={readOnly}
                value={githubDest?.file_path || ''}
                onChange={(e) => updateGithubPath(e.target.value)}
                placeholder="docs/whats-new/{{date_slug}}.md"
                className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-emerald-300 focus:outline-none focus:border-sky-500"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="rn-webhook-url" className="text-[11px] font-medium text-slate-400">
                Webhook Broadcast URL
              </label>
              <input
                id="rn-webhook-url"
                type="url"
                disabled={readOnly}
                value={webhookDest?.url || ''}
                onChange={(e) => updateWebhookUrl(e.target.value)}
                placeholder="https://hub.sunshade.icu/api/webhooks/release-notes"
                className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-sky-500"
              />
            </div>
          </div>
        )}
      </div>

      {/* Preview Slide-Out Drawer */}
      {isPreviewOpen && typeof document !== 'undefined' && createPortal(
        <div
          className="fixed inset-0 z-50 flex justify-end bg-slate-950/70 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label="Release Digest Preview"
          data-testid="release-notes-preview-drawer"
        >
          <button
            type="button"
            aria-label="Close preview backdrop"
            onClick={() => setIsPreviewOpen(false)}
            className="flex-1 cursor-default"
          />
          <div
            data-modal-content="true"
            className="w-full max-w-xl h-full bg-slate-950 border-l border-slate-800 shadow-2xl flex flex-col"
          >
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <h4 className="text-sm font-bold text-white">7-Day Digest Preview</h4>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-slate-900 border border-slate-700 text-slate-300">
                  {previewCount} item{previewCount === 1 ? '' : 's'}
                </span>
              </div>
              <button
                type="button"
                aria-label="Close preview drawer"
                onClick={() => setIsPreviewOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 flex-1 overflow-y-auto overscroll-contain scrollbar-thin scrollbar-thumb-slate-700 scrollbar-thumb-hover-orange-500 scrollbar-track-transparent space-y-3">
              {isLoadingPreview ? (
                <div className="flex items-center gap-2 text-xs text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Generating dry-run digest...</span>
                </div>
              ) : previewError ? (
                <div className="p-3 rounded-lg bg-red-950/30 border border-red-800 text-xs text-red-200 flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{previewError}</span>
                </div>
              ) : (
                <>
                  <div
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium border ${
                      toneCheck.valid
                        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                        : 'bg-amber-500/10 border-amber-500/30 text-amber-300'
                    }`}
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>
                      {toneCheck.valid
                        ? 'Peplink tone check passed'
                        : `${toneCheck.issues.length} tone note(s)`}
                    </span>
                  </div>
                  <pre
                    data-testid="release-notes-preview-markdown"
                    className="p-4 rounded-xl bg-slate-900 border border-slate-800 text-xs font-mono text-slate-200 whitespace-pre-wrap break-words"
                  >
                    {previewMarkdown}
                  </pre>
                </>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
