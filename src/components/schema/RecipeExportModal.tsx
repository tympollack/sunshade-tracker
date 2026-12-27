'use client';

import React, { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useModalScrollLock } from '@/hooks/useModalScrollLock';
import { X, Download, UploadCloud, CheckCircle2, AlertCircle, Loader2 } from 'lucide-react';
import type { AutomationRule } from '@/types/tracker';
import type { RecipeCategory } from '@/types/automation-recipes';
import {
  buildRecipeManifestFromRule,
  extractExportableParameters,
} from '@/lib/services/recipeExportService';
import { publishRecipeAction } from '@/app/actions/recipeActions';

export interface RecipeExportModalProps {
  isOpen: boolean;
  rule: AutomationRule | null;
  tenantSlug?: string;
  onClose: () => void;
}

export function RecipeExportModal({
  isOpen,
  rule,
  tenantSlug,
  onClose,
}: RecipeExportModalProps) {
  useModalScrollLock(Boolean(isOpen && rule));
  const candidates = useMemo(() => (rule ? extractExportableParameters(rule) : []), [rule]);

  const [name, setName] = useState('');
  const [category, setCategory] = useState<RecipeCategory>('general');
  const [description, setDescription] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [isPublishing, setIsPublishing] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(
    null
  );

  React.useEffect(() => {
    if (!rule || !isOpen) return;
    setName(rule.name || 'Custom Automation Recipe');
    setDescription(rule.description || '');
    setCategory('general');
    setSelectedIds(new Set(candidates.map((c) => c.id)));
    setStatusMsg(null);
  }, [rule, isOpen, candidates]);

  if (!isOpen || !rule) return null;

  const manifest = buildRecipeManifestFromRule({
    rule,
    name,
    category,
    description,
    selectedParameterIds: Array.from(selectedIds),
  });

  const toggleParam = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleDownloadJson = () => {
    const blob = new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${manifest.slug}.recipe.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    setStatusMsg({ kind: 'success', text: `Downloaded ${manifest.slug}.recipe.json` });
  };

  const handlePublish = async () => {
    if (!tenantSlug) {
      setStatusMsg({
        kind: 'error',
        text: 'Workspace slug unavailable. Download the JSON manifest instead.',
      });
      return;
    }
    setIsPublishing(true);
    setStatusMsg(null);
    try {
      const res = await publishRecipeAction({ tenantSlug, recipe: manifest });
      if (res.success) {
        setStatusMsg({
          kind: 'success',
          text: `Published "${manifest.name}" to your organization gallery.`,
        });
      } else {
        setStatusMsg({
          kind: 'error',
          text: res.error || 'Failed to publish recipe.',
        });
      }
    } catch (err: any) {
      setStatusMsg({ kind: 'error', text: err?.message || 'Failed to publish recipe.' });
    } finally {
      setIsPublishing(false);
    }
  };

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Export Automation as Recipe"
      data-testid="recipe-export-modal"
    >
      <div
        data-modal-content="true"
        className="w-full max-w-lg rounded-2xl bg-slate-950 border border-slate-800 shadow-2xl overflow-hidden flex flex-col max-h-[88dvh]"
      >
        <div className="px-5 py-4 border-b border-slate-800 bg-slate-900/60 flex items-center justify-between">
          <h3 className="text-sm font-bold text-white">Export Automation as Recipe</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close export modal"
            className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto overscroll-contain scrollbar-thin scrollbar-thumb-slate-700 scrollbar-thumb-hover-orange-500 scrollbar-track-transparent flex-1 text-xs">
          {statusMsg && (
            <div
              data-testid="recipe-export-status"
              className={`p-3 rounded-lg border flex items-start gap-2 ${
                statusMsg.kind === 'success'
                  ? 'bg-emerald-950/40 border-emerald-600/50 text-emerald-200'
                  : 'bg-red-950/40 border-red-700/60 text-red-200'
              }`}
            >
              {statusMsg.kind === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-400" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
              )}
              <span>{statusMsg.text}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor="export-recipe-name" className="text-[11px] font-medium text-slate-300">
                Recipe Name
              </label>
              <input
                id="export-recipe-name"
                data-testid="export-recipe-name-input"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-slate-200 focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="export-recipe-cat" className="text-[11px] font-medium text-slate-300">
                Category
              </label>
              <select
                id="export-recipe-cat"
                value={category}
                onChange={(e) => setCategory(e.target.value as RecipeCategory)}
                className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-slate-200 focus:outline-none focus:border-emerald-500"
              >
                <option value="general">General</option>
                <option value="editorial">Editorial</option>
                <option value="devops">DevOps &amp; CI</option>
                <option value="governance">Governance</option>
                <option value="observability">Observability</option>
              </select>
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="export-recipe-desc" className="text-[11px] font-medium text-slate-300">
              Description
            </label>
            <textarea
              id="export-recipe-desc"
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Explain what this automation recipe accomplishes..."
              className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-slate-200 focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div className="space-y-2">
            <span className="text-[11px] font-medium text-slate-300 block">
              Parameterize Hardcoded Values ({selectedIds.size} selected)
            </span>
            {candidates.length === 0 ? (
              <p className="text-slate-500 italic">No hardcoded values detected to parameterize.</p>
            ) : (
              <div className="space-y-1.5">
                {candidates.map((c) => (
                  <label
                    key={c.id}
                    className="flex items-center justify-between gap-2 p-2 rounded-lg bg-slate-900 border border-slate-800 cursor-pointer"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <input
                        type="checkbox"
                        checked={selectedIds.has(c.id)}
                        onChange={() => toggleParam(c.id)}
                        className="rounded border-slate-700 bg-slate-950 text-emerald-500"
                      />
                      <span className="text-slate-200 truncate">{c.label}</span>
                    </div>
                    <span className="font-mono text-[10px] text-emerald-300 shrink-0">
                      {String(c.currentValue)}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="px-5 py-3.5 border-t border-slate-800 bg-slate-900/40 flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            onClick={handleDownloadJson}
            data-testid="export-download-json-button"
            className="px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium inline-flex items-center gap-1.5"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download JSON Manifest</span>
          </button>
          <button
            type="button"
            disabled={isPublishing}
            onClick={handlePublish}
            data-testid="export-publish-gallery-button"
            className="px-3.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            {isPublishing ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <UploadCloud className="w-3.5 h-3.5" />
            )}
            <span>Publish to Organization Gallery</span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
