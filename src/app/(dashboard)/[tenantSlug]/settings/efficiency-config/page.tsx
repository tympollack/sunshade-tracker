'use client';

import { use, useEffect, useState, useCallback, Suspense } from 'react';
import Link from 'next/link';
import { useSearchParams, useRouter } from 'next/navigation';
import { ArrowLeft, Sliders, Loader2, AlertCircle } from 'lucide-react';
import { SunShadeLogo } from '@/components/SunShadeLogo';
import { EfficiencyRuleEditor } from '@/components/settings/EfficiencyRuleEditor';
import type { EfficiencyStatementConfigResult } from '@/app/actions/settingsActions';
import type { EfficiencyStatementConfig } from '@/lib/services/valueLedgerService';

function EfficiencyConfigPageInner({ tenantSlug }: { tenantSlug: string }) {
  const searchParams = useSearchParams();
  const router = useRouter();
  const selectedProject = searchParams?.get('project') || '';

  const [state, setState] = useState<EfficiencyStatementConfigResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const params = new URLSearchParams({ tenant_slug: tenantSlug });
      if (selectedProject) params.set('project_slug', selectedProject);
      const res = await fetch(`/api/v1/tenants/efficiency-config?${params.toString()}`, {
        headers: { 'x-tenant-slug': tenantSlug },
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        setLoadError(json?.error || `Failed to load efficiency configuration (${res.status}).`);
        setState(null);
      } else {
        setState({
          success: true,
          config: json.config,
          workspaceDefaults: json.workspaceDefaults,
          rawOverride: json.rawOverride ?? null,
          projectStatuses: json.projectStatuses || [],
          projectHierarchy: json.projectHierarchy || [],
          projects: json.projects || [],
          canEdit: Boolean(json.canEdit),
          error: null,
        });
      }
    } catch (err: any) {
      setLoadError(err?.message || 'Failed to load efficiency configuration.');
      setState(null);
    } finally {
      setLoading(false);
    }
  }, [tenantSlug, selectedProject]);

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  const handleScopeChange = (nextProjectSlug: string) => {
    const target = nextProjectSlug
      ? `/${tenantSlug}/settings/efficiency-config?project=${encodeURIComponent(nextProjectSlug)}`
      : `/${tenantSlug}/settings/efficiency-config`;
    router.push(target);
  };

  const handleSave = async (config: EfficiencyStatementConfig) => {
    const res = await fetch('/api/v1/tenants/efficiency-config', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-tenant-slug': tenantSlug,
      },
      body: JSON.stringify({
        project_slug: selectedProject || undefined,
        config,
      }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      return {
        success: false,
        error: json?.error || `Failed to save efficiency configuration (${res.status}).`,
      };
    }
    await loadConfig();
    return { success: true, error: null };
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#090d16] text-slate-100">
      <header className="border-b border-slate-800/80 bg-slate-950/80 backdrop-blur-md px-4 sm:px-6 py-3 flex items-center justify-between sticky top-0 z-40">
        <div className="flex items-center space-x-2 min-w-0">
          <SunShadeLogo variant="horizontal" size="xs" href="/" hideTextOnMobile />
          <span className="text-slate-700">/</span>
          <Link
            href={`/${tenantSlug}/settings`}
            className="text-xs font-medium text-slate-400 hover:text-slate-200 transition-colors"
          >
            Settings
          </Link>
          <span className="text-slate-700">/</span>
          <span className="text-xs font-semibold text-emerald-400 truncate">
            Efficiency Formulas
          </span>
        </div>

        <Link
          href={`/${tenantSlug}/settings/efficiency`}
          className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs font-medium text-slate-300 hover:text-white transition-colors"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>View Statement</span>
        </Link>
      </header>

      <main className="flex-1 p-6 max-w-5xl mx-auto w-full space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-2xl font-bold text-white flex items-center gap-2">
              <Sliders className="w-6 h-6 text-emerald-400" />
              Efficiency Statement Rules
            </h1>
            <p className="text-xs sm:text-sm text-slate-400">
              Configure cascading valuation rates, unit fields, and category match rules for workspace defaults or individual projects.
            </p>
          </div>

          {state?.projects && state.projects.length > 0 && (
            <label className="flex items-center gap-2 text-xs shrink-0">
              <span className="text-slate-400 font-medium">Scope:</span>
              <select
                value={selectedProject}
                onChange={(e) => handleScopeChange(e.target.value)}
                data-testid="efficiency-scope-select"
                className="px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white text-xs focus:outline-none focus:border-emerald-500"
              >
                <option value="">Workspace Defaults (@{tenantSlug})</option>
                {state.projects.map((p) => (
                  <option key={p.id} value={p.slug}>
                    Project: {p.name} ({p.slug})
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        {loading ? (
          <div className="p-12 rounded-xl bg-slate-900/60 border border-slate-800 flex items-center justify-center gap-2 text-xs text-slate-400">
            <Loader2 className="w-4 h-4 animate-spin text-emerald-400" />
            <span>Loading efficiency configuration…</span>
          </div>
        ) : loadError && !state?.success ? (
          <div className="p-6 rounded-xl bg-red-950/50 border border-red-800/60 text-xs text-red-200 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{loadError}</span>
          </div>
        ) : state ? (
          <EfficiencyRuleEditor
            key={`${tenantSlug}:${selectedProject}`}
            scope={selectedProject ? 'project' : 'workspace'}
            initialConfig={state.config}
            workspaceDefaults={state.workspaceDefaults}
            availableStatuses={state.projectStatuses}
            availableItemTypes={state.projectHierarchy}
            readOnly={!state.canEdit}
            onSave={handleSave}
          />
        ) : null}
      </main>
    </div>
  );
}

export default function EfficiencyConfigPage(props: {
  params: Promise<{ tenantSlug: string }>;
}) {
  const { tenantSlug } = use(props.params);
  return (
    <Suspense
      fallback={
        <div className="min-h-screen flex items-center justify-center bg-[#090d16] text-slate-400 text-xs">
          Loading efficiency configuration…
        </div>
      }
    >
      <EfficiencyConfigPageInner tenantSlug={tenantSlug} />
    </Suspense>
  );
}
