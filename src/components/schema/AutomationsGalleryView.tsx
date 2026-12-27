'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useModalScrollLock } from '@/hooks/useModalScrollLock';
import {
  Search,
  CalendarClock,
  GitPullRequest,
  BookOpen,
  ShieldAlert,
  Sparkles,
  Check,
  X,
  ArrowRight,
  Settings,
} from 'lucide-react';
import type { ProjectSettings } from '@/types/tracker';
import type { AutomationRecipe, RecipeCategory } from '@/types/automation-recipes';
import { DEFAULT_AUTOMATION_RECIPES } from '@/lib/seeds/automationRecipesCatalog';
import { listRecipesAction } from '@/app/actions/recipeActions';
import { RecipeInstallWizardModal } from './RecipeInstallWizardModal';

const CATEGORY_TABS: Array<{ id: 'all' | RecipeCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'editorial', label: 'Editorial' },
  { id: 'devops', label: 'DevOps & CI' },
  { id: 'governance', label: 'Governance' },
  { id: 'observability', label: 'Observability' },
];

function RecipeIcon({ name, className }: { name?: string; className?: string }) {
  switch (name) {
    case 'CalendarClock':
      return <CalendarClock className={className} />;
    case 'GitPullRequest':
      return <GitPullRequest className={className} />;
    case 'BookOpen':
      return <BookOpen className={className} />;
    case 'ShieldAlert':
      return <ShieldAlert className={className} />;
    default:
      return <Sparkles className={className} />;
  }
}

export interface AutomationsGalleryViewProps {
  settings: ProjectSettings;
  projectId?: string | null;
  tenantSlug?: string;
  readOnly?: boolean;
  onSettingsUpdated: (nextSettings: ProjectSettings, persisted?: boolean) => void;
  onConfigureExisting?: () => void;
}

export function AutomationsGalleryView({
  settings,
  projectId,
  tenantSlug,
  readOnly = false,
  onSettingsUpdated,
  onConfigureExisting,
}: AutomationsGalleryViewProps) {
  const [recipes, setRecipes] = useState<AutomationRecipe[]>(DEFAULT_AUTOMATION_RECIPES);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<'all' | RecipeCategory>('all');
  const [detailRecipe, setDetailRecipe] = useState<AutomationRecipe | null>(null);
  const [wizardRecipe, setWizardRecipe] = useState<AutomationRecipe | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  useModalScrollLock(Boolean(detailRecipe));

  useEffect(() => {
    if (!tenantSlug) return;
    let cancelled = false;
    listRecipesAction(tenantSlug)
      .then((res) => {
        if (!cancelled && res?.success && Array.isArray(res.recipes) && res.recipes.length > 0) {
          setRecipes(res.recipes);
        }
      })
      .catch(() => {
        // Keep built-in defaults on offline/test fallback
      });
    return () => {
      cancelled = true;
    };
  }, [tenantSlug]);

  const installedSlugs = useMemo(() => {
    const installed = new Set<string>();
    const automations = Array.isArray(settings.automations) ? settings.automations : [];
    for (const rule of automations) {
      if (typeof (rule as any)?.recipe_slug === 'string' && (rule as any).recipe_slug.trim()) {
        installed.add((rule as any).recipe_slug.trim());
        continue;
      }
      if (typeof rule?.id === 'string') {
        const match = rule.id.match(/^rule_installed_(.+)_\d+$/);
        if (match?.[1]) {
          installed.add(match[1]);
        }
      }
    }
    return installed;
  }, [settings.automations]);

  const filteredRecipes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return recipes.filter((r) => {
      if (selectedCategory !== 'all' && r.category !== selectedCategory) return false;
      if (!q) return true;
      return (
        r.name.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q) ||
        r.category.toLowerCase().includes(q)
      );
    });
  }, [recipes, searchQuery, selectedCategory]);

  const handleInstalled = (
    nextSettings: ProjectSettings,
    recipe: AutomationRecipe,
    _addedFields: string[],
    persisted?: boolean
  ) => {
    onSettingsUpdated(nextSettings, persisted);
    setToastMessage(
      persisted
        ? `Installed ${recipe.name} successfully!`
        : `Added ${recipe.name} to schema draft. Click Save Schema to apply.`
    );
    setDetailRecipe(null);
    setTimeout(() => setToastMessage(null), 4000);
  };

  return (
    <div data-testid="automations-gallery-view" className="space-y-5">
      {toastMessage && (
        <div
          role="status"
          data-testid="gallery-install-toast"
          className="p-3 rounded-xl bg-emerald-950/70 border border-emerald-500/40 text-xs text-emerald-200 flex items-center gap-2"
        >
          <Check className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Search & Category Filter Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-sm">
          <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search automation recipes..."
            data-testid="gallery-search-input"
            className="w-full pl-9 pr-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
          />
        </div>

        <div className="flex flex-wrap gap-1.5">
          {CATEGORY_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              data-testid={`gallery-category-${tab.id}`}
              onClick={() => setSelectedCategory(tab.id)}
              className={`px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors ${
                selectedCategory === tab.id
                  ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                  : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-white'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Plugin Cards Grid */}
      {filteredRecipes.length === 0 ? (
        <div className="p-8 rounded-xl border border-dashed border-slate-800 text-center text-xs text-slate-400">
          No automation recipes match your search filter.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filteredRecipes.map((recipe) => {
            const isInstalled = installedSlugs.has(recipe.slug);
            return (
              <div
                key={recipe.slug}
                data-testid={`recipe-card-${recipe.slug}`}
                className="p-4 rounded-xl bg-slate-900/50 backdrop-blur border border-slate-800 hover:border-emerald-500/40 transition-colors flex flex-col justify-between gap-4"
              >
                <div className="space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setDetailRecipe(recipe)}
                      className="flex items-center gap-2.5 text-left group min-w-0"
                    >
                      <div className="p-2 rounded-lg bg-slate-950 border border-slate-800 text-emerald-400 shrink-0">
                        <RecipeIcon name={recipe.icon} className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <h4 className="text-sm font-semibold text-white group-hover:text-emerald-300 transition-colors truncate">
                          {recipe.name}
                        </h4>
                        <div className="flex items-center gap-1.5 mt-0.5">
                          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-950 border border-slate-800 text-slate-400">
                            {recipe.author || 'SunShade Ecosystem'}
                          </span>
                          <span className="text-[10px] font-mono text-slate-500">
                            v{recipe.version}
                          </span>
                        </div>
                      </div>
                    </button>

                    {isInstalled && (
                      <span
                        data-testid={`recipe-installed-badge-${recipe.slug}`}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-semibold shrink-0"
                      >
                        <Check className="w-3 h-3" />
                        <span>Installed</span>
                      </span>
                    )}
                  </div>

                  <p className="text-xs text-slate-400 leading-relaxed">{recipe.description}</p>
                </div>

                <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-800/80">
                  <button
                    type="button"
                    onClick={() => setDetailRecipe(recipe)}
                    className="text-[11px] text-slate-400 hover:text-white inline-flex items-center gap-1"
                  >
                    <span>Details</span>
                    <ArrowRight className="w-3 h-3" />
                  </button>

                  {isInstalled ? (
                    <button
                      type="button"
                      onClick={() => onConfigureExisting?.()}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium inline-flex items-center gap-1.5"
                    >
                      <Settings className="w-3.5 h-3.5" />
                      <span>Configure</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={readOnly}
                      data-testid={`install-recipe-button-${recipe.slug}`}
                      onClick={() => setWizardRecipe(recipe)}
                      className="px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-semibold disabled:opacity-50"
                    >
                      Install Recipe
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Detail Slide-Over Drawer */}
      {detailRecipe && typeof document !== 'undefined' && createPortal(
        <div
          className="fixed inset-0 z-50 flex justify-end bg-slate-950/70 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label={detailRecipe.name}
          data-testid="recipe-detail-drawer"
        >
          <button
            type="button"
            aria-label="Close detail backdrop"
            onClick={() => setDetailRecipe(null)}
            className="flex-1 cursor-default"
          />
          <div
            data-modal-content="true"
            className="w-full max-w-md h-full bg-slate-950 border-l border-slate-800 shadow-2xl flex flex-col"
          >
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <RecipeIcon name={detailRecipe.icon} className="w-4 h-4 text-emerald-400" />
                <h3 className="text-sm font-bold text-white">{detailRecipe.name}</h3>
              </div>
              <button
                type="button"
                aria-label="Close recipe details"
                onClick={() => setDetailRecipe(null)}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 flex-1 overflow-y-auto overscroll-contain scrollbar-thin scrollbar-thumb-slate-700 scrollbar-thumb-hover-orange-500 scrollbar-track-transparent space-y-4 text-xs">
              <p className="text-slate-300 leading-relaxed">{detailRecipe.description}</p>

              <div className="space-y-2">
                <h4 className="font-bold uppercase tracking-wider text-slate-400 text-[10px]">
                  Parameters ({Array.isArray(detailRecipe.parameters) ? detailRecipe.parameters.length : 0})
                </h4>
                {(Array.isArray(detailRecipe.parameters) ? detailRecipe.parameters : []).map((p) => (
                  <div
                    key={p.key}
                    className="p-2.5 rounded-lg bg-slate-900 border border-slate-800"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-slate-200">{p.label}</span>
                      <span className="font-mono text-[10px] text-emerald-400">{p.type}</span>
                    </div>
                    {p.description && <p className="text-slate-400 mt-0.5">{p.description}</p>}
                  </div>
                ))}
              </div>

              {Array.isArray(detailRecipe.required_custom_fields) && detailRecipe.required_custom_fields.length > 0 && (
                <div className="space-y-1.5">
                  <h4 className="font-bold uppercase tracking-wider text-slate-400 text-[10px]">
                    Auto-Provisioned Custom Fields
                  </h4>
                  <div className="flex flex-wrap gap-1.5">
                    {detailRecipe.required_custom_fields.map((f) => (
                      <span
                        key={f}
                        className="px-2 py-0.5 rounded bg-slate-900 border border-slate-800 font-mono text-[11px] text-slate-300"
                      >
                        {f}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <div className="space-y-1.5">
                <h4 className="font-bold uppercase tracking-wider text-slate-400 text-[10px]">
                  Execution Flow Preview
                </h4>
                <div className="p-3 rounded-lg bg-slate-900 border border-slate-800 font-mono text-[11px] text-sky-300 space-y-1">
                  <div>When: {detailRecipe.rule_template?.trigger?.event || 'unknown'}</div>
                  {(Array.isArray(detailRecipe.rule_template?.actions) ? detailRecipe.rule_template.actions : []).map((a, idx) => (
                    <div key={idx} className="text-emerald-300">
                      → Action: {a.type}
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {!installedSlugs.has(detailRecipe.slug) && !readOnly && (
              <div className="p-4 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setWizardRecipe(detailRecipe)}
                  className="w-full py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-semibold"
                >
                  Install Recipe
                </button>
              </div>
            )}
          </div>
        </div>,
        document.body
      )}

      <RecipeInstallWizardModal
        isOpen={Boolean(wizardRecipe)}
        recipe={wizardRecipe}
        projectSettings={settings}
        tenantSlug={tenantSlug}
        projectId={projectId}
        onClose={() => setWizardRecipe(null)}
        onInstalled={handleInstalled}
      />
    </div>
  );
}
