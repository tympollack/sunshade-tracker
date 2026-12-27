'use client';

import React, { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useModalScrollLock } from '@/hooks/useModalScrollLock';
import { X, Sparkles, CheckCircle2, AlertCircle, Loader2 } from 'lucide-react';
import { normalizeCustomField, type ProjectSettings } from '@/types/tracker';
import type { AutomationRecipe } from '@/types/automation-recipes';
import { compileRecipeIntoProjectSettings } from '@/lib/services/recipeCompiler';
import { installRecipeAction } from '@/app/actions/recipeActions';

const CREATE_NEW_FIELD_SENTINEL = '__create_new_field__';

export interface RecipeInstallWizardModalProps {
  isOpen: boolean;
  recipe: AutomationRecipe | null;
  projectSettings: ProjectSettings;
  tenantSlug?: string;
  projectId?: string | null;
  onClose: () => void;
  onInstalled: (
    nextSettings: ProjectSettings,
    recipe: AutomationRecipe,
    addedFields: string[],
    persisted?: boolean
  ) => void;
}

export function RecipeInstallWizardModal({
  isOpen,
  recipe,
  projectSettings,
  tenantSlug,
  projectId,
  onClose,
  onInstalled,
}: RecipeInstallWizardModalProps) {
  useModalScrollLock(Boolean(isOpen && recipe));
  const statuses = useMemo(
    () => (Array.isArray(projectSettings?.statuses) ? projectSettings.statuses : []),
    [projectSettings?.statuses]
  );

  const existingMetadataFields = useMemo(() => {
    const keys = new Set<string>();
    (projectSettings?.custom_fields || []).forEach((cf) => {
      const k = normalizeCustomField(cf).key;
      if (k) keys.add(k);
    });
    (projectSettings?.custom_metadata_fields || []).forEach((cf: any) => {
      const k = typeof cf === 'string' ? cf : cf?.key;
      if (k) keys.add(k);
    });
    return Array.from(keys);
  }, [projectSettings?.custom_fields, projectSettings?.custom_metadata_fields]);

  const [bindings, setBindings] = useState<Record<string, string>>(() => ({}));
  const [newFieldInputs, setNewFieldInputs] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Initialize default values whenever recipe changes
  React.useEffect(() => {
    if (!recipe || !isOpen) return;
    const initial: Record<string, string> = {};
    for (const param of recipe.parameters || []) {
      if (param.type === 'boolean') {
        initial[param.key] = param.default === true || String(param.default).toLowerCase() === 'true' ? 'true' : 'false';
      } else if (param.type === 'project_status') {
        const matched = statuses.find((s) => s.id === param.default);
        initial[param.key] = matched?.id || statuses[0]?.id || String(param.default || '');
      } else if (param.type === 'metadata_field') {
        const defaultKey = String(param.default || '');
        if (defaultKey && existingMetadataFields.includes(defaultKey)) {
          initial[param.key] = defaultKey;
        } else if (existingMetadataFields.length > 0 && !defaultKey) {
          initial[param.key] = existingMetadataFields[0];
        } else {
          initial[param.key] = defaultKey ? CREATE_NEW_FIELD_SENTINEL : existingMetadataFields[0] || CREATE_NEW_FIELD_SENTINEL;
          if (defaultKey) {
            setNewFieldInputs((prev) => ({ ...prev, [param.key]: defaultKey }));
          }
        }
      } else {
        initial[param.key] = param.default !== undefined ? String(param.default) : '';
      }
    }
    setBindings(initial);
    setError(null);
  }, [recipe, isOpen, statuses, existingMetadataFields]);

  if (!isOpen || !recipe) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const resolvedBindings: Record<string, any> = {};
    for (const param of recipe.parameters || []) {
      let val = bindings[param.key] ?? '';
      if (param.type === 'metadata_field' && val === CREATE_NEW_FIELD_SENTINEL) {
        val = (newFieldInputs[param.key] || '').trim();
      }
      if (param.required !== false && String(val).trim() === '') {
        setError(`Please provide a value for "${param.label}".`);
        return;
      }
      resolvedBindings[param.key] =
        param.type === 'number'
          ? Number(val)
          : param.type === 'boolean'
          ? val === 'true'
          : val;
    }

    setIsSubmitting(true);
    try {
      let nextSettings: ProjectSettings;
      let addedFields: string[] = [];
      let persisted = false;

      if (tenantSlug && projectId) {
        const res = await installRecipeAction({
          tenantSlug,
          projectId,
          recipeId: recipe.slug,
          bindings: resolvedBindings,
        });
        if (!res.success || !(res as any).settings) {
          setError(res.error || 'Failed to persist installed recipe.');
          return;
        }
        nextSettings = (res as any).settings;
        addedFields = res.addedCustomFields || [];
        persisted = true;
      } else {
        const compiled = compileRecipeIntoProjectSettings(recipe, resolvedBindings, projectSettings);
        nextSettings = compiled.nextSettings;
        addedFields = compiled.addedCustomFields;
      }

      onInstalled(nextSettings, recipe, addedFields, persisted);
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Failed to install recipe.');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={`Install ${recipe.name}`}
      data-testid="recipe-install-wizard-modal"
    >
      <form
        data-modal-content="true"
        onSubmit={handleSubmit}
        className="w-full max-w-lg rounded-2xl bg-slate-950 border border-slate-800 shadow-2xl overflow-hidden flex flex-col max-h-[88dvh]"
      >
        <div className="px-5 py-4 border-b border-slate-800 bg-slate-900/60 flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-emerald-400" />
              <h3 className="text-sm font-bold text-white">Install {recipe.name}</h3>
            </div>
            <p className="text-xs text-slate-400 mt-1">
              Map recipe parameters to your project schema statuses and metadata fields.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close install wizard"
            className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto overscroll-contain scrollbar-thin scrollbar-thumb-slate-700 scrollbar-thumb-hover-orange-500 scrollbar-track-transparent flex-1">
          {error && (
            <div
              role="alert"
              data-testid="recipe-wizard-error"
              className="p-3 rounded-lg bg-red-950/40 border border-red-700 text-xs text-red-200 flex items-center gap-2"
            >
              <AlertCircle className="w-4 h-4 shrink-0 text-red-400" />
              <span>{error}</span>
            </div>
          )}

          {(recipe.parameters || []).map((param) => (
            <div key={param.key} className="space-y-1.5">
              <label
                htmlFor={`recipe-param-${param.key}`}
                className="text-xs font-medium text-slate-200 flex items-center justify-between"
              >
                <span>
                  {param.label}
                  {param.required !== false && <span className="text-red-400 ml-0.5">*</span>}
                </span>
                <span className="text-[10px] font-mono text-slate-500">{param.type}</span>
              </label>

              {param.description && (
                <p className="text-[11px] text-slate-400">{param.description}</p>
              )}

              {param.type === 'project_status' ? (
                <select
                  id={`recipe-param-${param.key}`}
                  data-testid={`recipe-param-select-${param.key}`}
                  value={bindings[param.key] || ''}
                  onChange={(e) => setBindings((prev) => ({ ...prev, [param.key]: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                >
                  <option value="">Select status...</option>
                  {statuses.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label} ({s.id})
                    </option>
                  ))}
                </select>
              ) : param.type === 'metadata_field' ? (
                <div className="space-y-2">
                  <select
                    id={`recipe-param-${param.key}`}
                    data-testid={`recipe-param-select-${param.key}`}
                    value={bindings[param.key] || ''}
                    onChange={(e) => setBindings((prev) => ({ ...prev, [param.key]: e.target.value }))}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                  >
                    <option value="">Select field...</option>
                    {existingMetadataFields.map((fk) => (
                      <option key={fk} value={fk}>
                        {fk}
                      </option>
                    ))}
                    <option value={CREATE_NEW_FIELD_SENTINEL}>+ Create new field...</option>
                  </select>
                  {bindings[param.key] === CREATE_NEW_FIELD_SENTINEL && (
                    <input
                      type="text"
                      data-testid={`recipe-param-new-field-${param.key}`}
                      placeholder="e.g. scheduled_slot_date"
                      value={newFieldInputs[param.key] || ''}
                      onChange={(e) =>
                        setNewFieldInputs((prev) => ({ ...prev, [param.key]: e.target.value }))
                      }
                      className="w-full px-3 py-1.5 bg-slate-950 border border-emerald-500/50 rounded-lg text-xs font-mono text-emerald-300 focus:outline-none"
                    />
                  )}
                </div>
              ) : param.type === 'boolean' ? (
                <select
                  id={`recipe-param-${param.key}`}
                  data-testid={`recipe-param-select-${param.key}`}
                  value={bindings[param.key] === 'true' ? 'true' : 'false'}
                  onChange={(e) => setBindings((prev) => ({ ...prev, [param.key]: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                >
                  <option value="true">true</option>
                  <option value="false">false</option>
                </select>
              ) : (
                <input
                  id={`recipe-param-${param.key}`}
                  data-testid={`recipe-param-input-${param.key}`}
                  type={param.type === 'number' ? 'number' : 'text'}
                  placeholder={param.placeholder || ''}
                  value={bindings[param.key] ?? ''}
                  onChange={(e) => setBindings((prev) => ({ ...prev, [param.key]: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                />
              )}
            </div>
          ))}
        </div>

        <div className="px-5 py-3.5 border-t border-slate-800 bg-slate-900/40 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-lg text-xs text-slate-400 hover:text-white hover:bg-slate-800"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={isSubmitting}
            data-testid="recipe-wizard-submit-button"
            className="px-4 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
          >
            {isSubmitting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <CheckCircle2 className="w-3.5 h-3.5" />
            )}
            <span>Complete Installation</span>
          </button>
        </div>
      </form>
    </div>,
    document.body
  );
}
