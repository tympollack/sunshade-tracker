'use client';

import { useEffect, useState, useCallback, useRef } from 'react';
import Link from 'next/link';
import {
  ArrowLeft,
  FileSpreadsheet,
  FileCode,
  Printer,
  TrendingUp,
  Clock,
  DollarSign,
  ShieldCheck,
  Sparkles,
  RefreshCw,
  Check,
  AlertCircle,
  Calendar,
  Coins,
  Layers,
  Lock,
} from 'lucide-react';
import { SunShadeLogo } from '@/components/SunShadeLogo';
import { WorkspaceSwitcher } from '@/components/WorkspaceSwitcher';
import { UserMenu } from '@/components/UserMenu';
import {
  EfficiencyMetricsPayload,
  formatEfficiencyStatementCSV,
  formatEfficiencyStatementJSON,
} from '@/lib/services/valueLedgerService';
import type { LiveDashboardSettings } from '@/types/tracker';
import type { EfficiencyDashboardSchema } from '@/types/efficiency-dashboard';
import { useEfficiencyDashboardConfig } from '@/hooks/useEfficiencyDashboardConfig';
import {
  CustomizeDashboardButton,
  CustomizeDashboardDrawer,
} from './CustomizeDashboardDrawer';
import {
  buildEfficiencyCacheKey,
  clearTenantEfficiencyCache,
  formatStatementCacheTimestamp,
  getCachedStatement,
  getCachedStatementSync,
  isStatementRevalidationDue,
  putCachedStatement,
} from '@/lib/cache/efficiencyStatementStore';

export function EfficiencyStatementSkeleton({ tenantSlug }: { tenantSlug: string }) {
  return (
    <div className="min-h-screen flex flex-col bg-[#090d16] text-slate-100 animate-pulse">
      <header className="border-b border-slate-800/80 bg-slate-950/80 px-6 py-3 flex items-center justify-between sticky top-0 z-40">
        <div className="h-6 w-48 bg-slate-800/60 rounded" />
        <div className="h-6 w-32 bg-slate-800/60 rounded" />
      </header>
      <main className="flex-1 p-6 max-w-5xl mx-auto w-full space-y-6">
        <div className="h-8 w-64 bg-slate-800/60 rounded" />
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="h-28 bg-slate-900/60 border border-slate-800/80 rounded-xl" />
          ))}
        </div>
        <div className="h-64 bg-slate-900/60 border border-slate-800/80 rounded-xl" />
        <div className="h-32 bg-slate-900/60 border border-slate-800/80 rounded-xl" />
      </main>
    </div>
  );
}

export function EfficiencyStatementView({ tenantSlug }: { tenantSlug: string }) {
  const [data, setData] = useState<EfficiencyMetricsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [isRevalidating, setIsRevalidating] = useState(false);
  const [isFromCache, setIsFromCache] = useState(false);
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedNotification, setCopiedNotification] = useState<string | null>(null);
  const [allWorkspaces, setAllWorkspaces] = useState<any[]>([]);
  const [workspaceSchema, setWorkspaceSchema] = useState<Partial<EfficiencyDashboardSchema> | null>(null);
  const [liveDashboardSettings, setLiveDashboardSettings] = useState<Partial<LiveDashboardSettings> | null>(null);
  const [userOverrides, setUserOverrides] = useState<Partial<EfficiencyDashboardSchema> | null>(null);
  const [canSaveWorkspaceDefault, setCanSaveWorkspaceDefault] = useState(false);
  const [hasAuthenticatedUser, setHasAuthenticatedUser] = useState(false);
  const [isCustomizerOpen, setIsCustomizerOpen] = useState(false);
  const authorizedTenantRef = useRef<string | null>(null);

  const dashboardConfig = useEfficiencyDashboardConfig({
    tenantSlug,
    surface: 'efficiency',
    workspaceSchema,
    liveDashboardSettings,
    initialUserOverrides: userOverrides,
    profileLoaded: hasAuthenticatedUser,
    syncToProfile: hasAuthenticatedUser,
  });

  const activePeriod = dashboardConfig.resolved.default_views.efficiency.defaultPeriod;
  const compactMode = dashboardConfig.resolved.default_views.efficiency.compactMode;

  const fetchStatement = useCallback(
    async (opts?: { forceRefresh?: boolean }) => {
      const forceRefresh = Boolean(opts?.forceRefresh);
      const now = new Date();
      const utcStartIso = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0)
      ).toISOString();
      const utcEndIso = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59, 999)
      ).toISOString();
      const periodKeyType = activePeriod === 'all-time' ? 'all-time' : 'month';
      const cacheStart = activePeriod === 'all-time' ? 'all' : utcStartIso;
      const cacheEnd = activePeriod === 'all-time' ? 'all' : utcEndIso;
      const cacheKey = buildEfficiencyCacheKey({
        tenantSlug,
        periodType: periodKeyType,
        startDate: cacheStart,
        endDate: cacheEnd,
      });

      const isTenantAuthorized = authorizedTenantRef.current === tenantSlug;

      const cached = forceRefresh
        ? null
        : getCachedStatementSync(cacheKey) || (await getCachedStatement(cacheKey));

      if (cached && isTenantAuthorized) {
        setData(cached.payload);
        setFetchedAt(cached.fetchedAt);
        setIsFromCache(true);
        setLoading(false);
        setIsRevalidating(true);
      } else {
        setLoading(true);
      }
      setError(null);

      try {
        const params = new URLSearchParams({ tenant_slug: tenantSlug });
        if (activePeriod === 'all-time') {
          params.set('period', 'all-time');
        } else {
          params.set('period', 'month');
          params.set('start_date', utcStartIso);
          params.set('end_date', utcEndIso);
        }
        if (forceRefresh) {
          params.set('force_refresh', 'true');
        }
        const efficiencyUrl = `/api/v1/tenants/efficiency?${params.toString()}`;
        const effHeaders: Record<string, string> = { 'x-tenant-slug': tenantSlug };
        if (!forceRefresh && cached?.etag) {
          effHeaders['If-None-Match'] = cached.etag;
        }

        const shouldSkipEffFetch =
          Boolean(cached) &&
          isTenantAuthorized &&
          !forceRefresh &&
          Boolean(cached?.isClosed) &&
          !isStatementRevalidationDue(cached!);

        const [workspacesRes, efficiencyRes] = await Promise.all([
          fetch('/api/v1/tenants/me', {
            headers: { 'x-tenant-slug': tenantSlug },
          }).catch(() => null),
          shouldSkipEffFetch
            ? Promise.resolve(null)
            : fetch(efficiencyUrl, {
                headers: effHeaders,
                ...(forceRefresh ? { cache: 'no-store' as RequestCache } : {}),
              }),
        ]);

        if (workspacesRes && workspacesRes.ok) {
          const wsData = await workspacesRes.json().catch(() => ({}));
          const wsList = wsData.workspaces || [];
          setAllWorkspaces(wsList);
          const activeWs = wsList.find((w: any) => w.slug === tenantSlug);
          if (activeWs) {
            setWorkspaceSchema(
              activeWs.settings?.efficiency_dashboard_settings ||
                activeWs.metadata?.efficiency_dashboard_settings ||
                null
            );
            setLiveDashboardSettings(activeWs.settings?.live_dashboard_settings || null);
            setCanSaveWorkspaceDefault(
              Boolean(wsData.user && activeWs.role && activeWs.role !== 'viewer')
            );
          }
          if (wsData.user?.id) {
            setHasAuthenticatedUser(true);
            const scopedPrefs =
              wsData.user.efficiency_dashboard_preferences_map?.[tenantSlug] ??
              wsData.user.efficiency_dashboard_preferences ??
              null;
            setUserOverrides(scopedPrefs);
          }
        }

        if (!efficiencyRes) {
          return;
        }

        if (efficiencyRes.status === 401 || efficiencyRes.status === 403) {
          authorizedTenantRef.current = null;
          await clearTenantEfficiencyCache(tenantSlug);
          setData(null);
          setFetchedAt(null);
          setIsFromCache(false);
          const errJson = await efficiencyRes.json().catch(() => ({}));
          const authErr = new Error(
            errJson.error || `HTTP ${efficiencyRes.status}: Unauthorized access to workspace`
          ) as Error & { status?: number };
          authErr.status = efficiencyRes.status;
          throw authErr;
        }

        if (efficiencyRes.status === 304 && cached) {
          authorizedTenantRef.current = tenantSlug;
          const refreshed = { ...cached, fetchedAt: Date.now() };
          await putCachedStatement(refreshed);
          setData(refreshed.payload);
          setFetchedAt(refreshed.fetchedAt);
          return;
        }

        if (!efficiencyRes.ok) {
          const errJson = await efficiencyRes.json().catch(() => ({}));
          throw new Error(errJson.error || `HTTP ${efficiencyRes.status}: Failed to load statement`);
        }

        authorizedTenantRef.current = tenantSlug;
        const json: EfficiencyMetricsPayload = await efficiencyRes.json();
        const etag =
          efficiencyRes.headers?.get?.('etag') ||
          efficiencyRes.headers?.get?.('ETag') ||
          json.cache?.etag ||
          null;
        const nowMs = Date.now();
        await putCachedStatement({
          key: cacheKey,
          tenantSlug,
          periodType: periodKeyType,
          startDate: cacheStart,
          endDate: cacheEnd,
          configHash: 'default',
          payload: json,
          etag,
          fetchedAt: nowMs,
          isClosed: Boolean(json.cache?.isClosed),
        });
        setData(json);
        setFetchedAt(nowMs);
        setIsFromCache(false);
      } catch (err: any) {
        const status = (err as { status?: number })?.status;
        if (status === 401 || status === 403) {
          setError(err.message || 'Unauthorized access to workspace');
        } else if (!cached || !isTenantAuthorized) {
          setError(err.message || 'Error loading efficiency statement');
        }
      } finally {
        setLoading(false);
        setIsRevalidating(false);
      }
    },
    [tenantSlug, activePeriod]
  );

  useEffect(() => {
    fetchStatement();
  }, [fetchStatement]);

  const handleExportJSON = () => {
    if (!data) return;
    const jsonStr = formatEfficiencyStatementJSON(data);
    const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `efficiency-statement-${tenantSlug}-${new Date().toISOString().split('T')[0]}.json`;
    link.click();
    URL.revokeObjectURL(url);
    showNotice('JSON statement downloaded');
  };

  const handleExportCSV = () => {
    if (!data) return;
    const csvStr = formatEfficiencyStatementCSV(data);
    const blob = new Blob([csvStr], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `efficiency-statement-${tenantSlug}-${new Date().toISOString().split('T')[0]}.csv`;
    link.click();
    URL.revokeObjectURL(url);
    showNotice('CSV statement downloaded');
  };

  const handlePrint = () => {
    window.print();
  };

  const showNotice = (msg: string) => {
    setCopiedNotification(msg);
    setTimeout(() => setCopiedNotification(null), 2500);
  };

  if (loading && !data) {
    return <EfficiencyStatementSkeleton tenantSlug={tenantSlug} />;
  }

  if (error && !data) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#090d16] p-6 text-slate-100">
        <div className="max-w-md text-center space-y-4 p-8 rounded-2xl bg-slate-900 border border-slate-800">
          <AlertCircle className="w-12 h-12 text-red-400 mx-auto" />
          <h2 className="text-xl font-bold text-white">Statement Unavailable</h2>
          <p className="text-sm text-slate-400">{error}</p>
          <div className="flex items-center justify-center space-x-3 pt-2">
            <Link
              href={`/${tenantSlug}/settings`}
              className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-white text-xs font-medium transition-colors"
            >
              Back to Settings
            </Link>
            <button
              onClick={() => fetchStatement()}
              className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium transition-colors"
            >
              Retry
            </button>
          </div>
        </div>
      </div>
    );
  }

  const kpis = data?.kpis;
  const itemized = data?.itemizedYields || [];

  return (
    <div className="min-h-screen flex flex-col bg-[#090d16] text-slate-100 print:bg-white print:text-black">
      {/* App Header (Hidden in Print) */}
      <header className="border-b border-slate-800/80 bg-slate-950/80 backdrop-blur-md px-4 sm:px-6 py-3 flex items-center justify-between sticky top-0 z-40 print:hidden">
        <div className="flex items-center space-x-2 min-w-0 shrink">
          <SunShadeLogo variant="horizontal" size="xs" href="/" className="mr-0.5 sm:mr-1 shrink-0" hideTextOnMobile />
          <span className="text-slate-700 shrink-0">/</span>
          <WorkspaceSwitcher currentTenantSlug={tenantSlug} workspaces={allWorkspaces} />
          <span className="text-slate-700 shrink-0">/</span>
          <Link
            href={`/${tenantSlug}/settings`}
            className="text-xs font-medium text-slate-400 hover:text-slate-200 transition-colors"
          >
            Settings
          </Link>
          <span className="text-slate-700">/</span>
          <span className="text-xs font-semibold text-emerald-400">Efficiency</span>
        </div>

        <div className="flex items-center space-x-3">
          <Link
            href={`/${tenantSlug}/settings`}
            className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs font-medium text-slate-300 hover:text-white transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to Settings</span>
          </Link>

          {data?.tenant && (
            <UserMenu
              tenantName={data.tenant.name}
              tenantSlug={data.tenant.slug}
            />
          )}
        </div>
      </header>

      {/* Main Content Area */}
      <main className="flex-1 p-6 max-w-5xl mx-auto w-full space-y-6 print:p-0 print:max-w-none">
        {/* Toast notice */}
        {copiedNotification && (
          <div className="fixed bottom-6 right-6 z-50 px-4 py-2.5 rounded-xl bg-emerald-950 border border-emerald-500/50 text-emerald-300 text-xs font-medium flex items-center space-x-2 shadow-2xl animate-fade-in print:hidden">
            <Check className="w-4 h-4 text-emerald-400" />
            <span>{copiedNotification}</span>
          </div>
        )}

        {/* Statement Header Card */}
        <div className="p-6 rounded-2xl bg-gradient-to-r from-slate-900/90 via-slate-900/60 to-emerald-950/30 border border-slate-800/90 flex flex-col md:flex-row md:items-center md:justify-between gap-4 print:border-none print:bg-none print:p-0">
          <div>
            <div className="flex items-center space-x-2">
              <span className="px-2 py-0.5 rounded text-[11px] font-mono font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 uppercase tracking-wider">
                Audit Statement
              </span>
              <span className="text-xs font-mono text-slate-500">
                @{tenantSlug} · {data?.tenant.tier}
              </span>
            </div>
            <h1 className="text-2xl md:text-3xl font-bold text-white mt-1 flex items-center gap-2 print:text-black">
              <ShieldCheck className="w-7 h-7 text-emerald-400 print:hidden" />
              Operational Yield & Efficiency Statement
            </h1>
            <p className="text-xs md:text-sm text-slate-400 mt-1 print:text-slate-600">
              Derivation of administrative drag eliminated and net engineering value realized by self-administered tracking.
            </p>
          </div>

          {/* Action buttons (Hidden during Print) */}
          <div className="flex items-center space-x-2 flex-wrap gap-y-2 print:hidden">
            <button
              onClick={handlePrint}
              className="px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 hover:bg-slate-800 text-slate-300 text-xs font-medium flex items-center space-x-1.5 transition-colors"
              title="Print Statement"
            >
              <Printer className="w-3.5 h-3.5 text-slate-400" />
              <span>Print</span>
            </button>
            <button
              onClick={handleExportCSV}
              className="px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 hover:bg-slate-800 text-slate-300 text-xs font-medium flex items-center space-x-1.5 transition-colors"
              title="Export CSV"
            >
              <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-400" />
              <span>Export CSV</span>
            </button>
            <button
              onClick={handleExportJSON}
              className="px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 hover:bg-slate-800 text-slate-300 text-xs font-medium flex items-center space-x-1.5 transition-colors"
              title="Export JSON"
            >
              <FileCode className="w-3.5 h-3.5 text-indigo-400" />
              <span>Export JSON</span>
            </button>
            <Link
              href={`/${tenantSlug}/statements`}
              className="px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 hover:bg-slate-800 text-slate-300 text-xs font-medium flex items-center space-x-1.5 transition-colors"
              title="Open Dynamic Statement Generator"
            >
              <Calendar className="w-3.5 h-3.5 text-sky-400" />
              <span>Custom Range</span>
            </Link>
            <CustomizeDashboardButton
              onClick={() => setIsCustomizerOpen(true)}
              isCustomized={dashboardConfig.isSurfaceCustomized}
              label="Customize"
            />
            {fetchedAt && (
              <span
                data-testid="efficiency-cache-badge"
                className="px-2 py-1 rounded-lg bg-slate-950/60 border border-slate-800/80 text-[10px] font-mono text-slate-400"
              >
                {isFromCache ? 'Cached' : 'Live'} · Updated {formatStatementCacheTimestamp(fetchedAt)}
              </span>
            )}
            <button
              onClick={() => fetchStatement({ forceRefresh: true })}
              disabled={loading || isRevalidating}
              data-testid="refresh-efficiency-btn"
              className="min-h-[32px] min-w-[32px] p-1.5 flex items-center justify-center rounded-lg bg-slate-900 border border-slate-800 text-slate-400 hover:text-white transition-colors disabled:opacity-50"
              title="Force Refresh Statement"
              aria-label="Force refresh statement"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading || isRevalidating ? 'animate-spin text-emerald-400' : ''}`} />
            </button>
          </div>
        </div>

        {/* Declarative Schema-Driven Modules */}
        {(() => {
          const visibleKpis = dashboardConfig.getWidgets('kpi', { visibleOnly: true });
          const visibleModules = dashboardConfig.getWidgets('module', { visibleOnly: true });
          const cardPad = compactMode ? 'p-3.5' : 'p-5';

          const renderKpiCard = (widgetId: string) => {
            if (widgetId === 'eff_kpi_hours_reclaimed') {
              return (
                <div
                  key={widgetId}
                  data-testid="efficiency-kpi-hours-reclaimed"
                  className={`${cardPad} rounded-xl bg-slate-900/70 border border-slate-800/80 space-y-2 print:border-gray-300 print:bg-gray-50`}
                >
                  <div className="flex items-center justify-between text-slate-400">
                    <span className="text-xs font-medium uppercase tracking-wider">Hours Reclaimed</span>
                    <Clock className="w-4 h-4 text-emerald-400 print:text-black" />
                  </div>
                  <div className="text-2xl font-bold font-mono text-white print:text-black">
                    {kpis?.totalHoursReclaimed?.toFixed(1) ?? '0.0'}
                    <span className="text-xs text-slate-500 font-sans ml-1 font-normal">hrs</span>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Across {kpis?.completedItemsCount ?? 0} completed items & {kpis?.activeProjectsCount ?? 0} projects
                  </p>
                </div>
              );
            }
            if (widgetId === 'eff_kpi_velocity_factor') {
              return (
                <div
                  key={widgetId}
                  data-testid="efficiency-kpi-velocity-factor"
                  className={`${cardPad} rounded-xl bg-slate-900/70 border border-slate-800/80 space-y-2 print:border-gray-300 print:bg-gray-50`}
                >
                  <div className="flex items-center justify-between text-slate-400">
                    <span className="text-xs font-medium uppercase tracking-wider">Velocity Factor</span>
                    <TrendingUp className="w-4 h-4 text-indigo-400 print:text-black" />
                  </div>
                  <div className="text-2xl font-bold font-mono text-indigo-300 print:text-black">
                    {kpis?.velocityFactor ?? '+18%'}
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Derived cycle-time reduction vs manual workflows
                  </p>
                </div>
              );
            }
            if (widgetId === 'eff_kpi_gross_value') {
              return (
                <div
                  key={widgetId}
                  data-testid="efficiency-kpi-gross-value"
                  className={`${cardPad} rounded-xl bg-slate-900/70 border border-slate-800/80 space-y-2 print:border-gray-300 print:bg-gray-50`}
                >
                  <div className="flex items-center justify-between text-slate-400">
                    <span className="text-xs font-medium uppercase tracking-wider">Gross Realized Value</span>
                    <DollarSign className="w-4 h-4 text-amber-400 print:text-black" />
                  </div>
                  <div className="text-2xl font-bold font-mono text-amber-300 print:text-black">
                    ${kpis?.grossRealizedValue?.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) ?? '0.00'}
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Evaluated at ${kpis?.hourlyRate ?? 125}/hr market engineering baseline
                  </p>
                </div>
              );
            }
            if (widgetId === 'eff_kpi_platform_fee') {
              return (
                <div
                  key={widgetId}
                  data-testid="efficiency-kpi-platform-fee"
                  className={`${cardPad} rounded-xl bg-emerald-950/40 border border-emerald-500/40 space-y-2 print:border-emerald-700 print:bg-emerald-50`}
                >
                  <div className="flex items-center justify-between text-emerald-400">
                    <span className="text-xs font-bold uppercase tracking-wider">Platform Subscription</span>
                    <Sparkles className="w-4 h-4 text-emerald-400" />
                  </div>
                  <div className="text-2xl font-bold font-mono text-emerald-300 print:text-emerald-800">
                    $0.00
                  </div>
                  <p className="text-[11px] text-emerald-400/80">
                    Self-administered · 100% net realized yield
                  </p>
                </div>
              );
            }
            return null;
          };

          if (visibleModules.length === 0) {
            return (
              <div
                data-testid="efficiency-empty-modules"
                className="p-8 rounded-2xl bg-slate-900/60 border border-dashed border-slate-800 text-center space-y-3"
              >
                <p className="text-sm font-semibold text-slate-300">
                  All efficiency dashboard modules are currently hidden.
                </p>
                <button
                  type="button"
                  onClick={() => setIsCustomizerOpen(true)}
                  className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-slate-950 text-xs font-bold transition-colors cursor-pointer"
                >
                  Open Customize Dashboard
                </button>
              </div>
            );
          }

          return visibleModules.map((mod) => {
            if (mod.id === 'eff_mod_summary_kpis') {
              if (visibleKpis.length === 0) return null;
              return (
                <div
                  key={mod.id}
                  data-testid="efficiency-module-summary-kpis"
                  className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 print:grid-cols-4"
                >
                  {visibleKpis.map((kpi) => renderKpiCard(kpi.id))}
                </div>
              );
            }

            if (mod.id === 'eff_mod_token_yield') {
              return (
                <div
                  key={mod.id}
                  data-testid="efficiency-module-token-yield"
                  className={`${cardPad} rounded-xl bg-slate-900/80 border border-slate-800/80 space-y-4 print:border-gray-300 print:bg-gray-50`}
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-800/60 pb-3 print:border-gray-300">
                    <div className="flex items-center space-x-2">
                      <Coins className="w-4 h-4 text-amber-400 print:text-black" />
                      <span className="text-xs font-bold uppercase tracking-wider text-slate-200 print:text-black">
                        Sovereign Token Yield & Verification Filter
                      </span>
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono font-medium bg-amber-500/10 text-amber-300 border border-amber-500/30 print:hidden">
                        Projected Eligibility
                      </span>
                    </div>
                    <div className="flex items-center space-x-2 flex-wrap gap-y-1 print:hidden">
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 flex items-center gap-1">
                        <Check className="w-3 h-3" />
                        {kpis?.breakdown?.verifiedArtifactCount ?? 0} Artifact-Verified
                      </span>
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-medium bg-slate-800 text-slate-400 border border-slate-700/60">
                        {kpis?.breakdown?.unverifiedExcludedCount ?? 0} Unverified Commercial
                      </span>
                      {(kpis?.breakdown?.personalExcludedCount ?? 0) > 0 && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-medium bg-rose-500/10 text-rose-400 border border-rose-500/30 flex items-center gap-1">
                          <Lock className="w-3 h-3" />
                          {kpis?.breakdown?.personalExcludedCount} Personal / Chores Excluded
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {/* Stream A: Ecosystem Upkeep */}
                    <div className="p-4 rounded-lg bg-slate-950/60 border border-slate-800/60 flex items-start justify-between print:bg-white print:border-gray-200">
                      <div>
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5 print:text-slate-700">
                          <Layers className="w-3.5 h-3.5 text-indigo-400 print:text-black" />
                          Stream A: Ecosystem Upkeep Pool
                        </div>
                        <div className="text-lg font-bold font-mono text-white mt-1 print:text-black">
                          {((kpis?.completedItemsCount ?? 0) * 3000).toLocaleString()}
                          <span className="text-xs font-normal text-slate-400 font-sans ml-1.5">tokens</span>
                        </div>
                        <p className="text-[11px] text-slate-500 mt-0.5 print:text-slate-600">
                          Projected Escrow Allocation (3,000 tokens/item upkeep dividend for commercial triage)
                        </p>
                      </div>
                    </div>

                    {/* Stream B: Personal Execution Bounty */}
                    <div className="p-4 rounded-lg bg-slate-950/60 border border-slate-800/60 flex items-start justify-between print:bg-white print:border-gray-200">
                      <div>
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5 print:text-slate-700">
                          <Coins className="w-3.5 h-3.5 text-amber-400 print:text-black" />
                          Stream B: Personal Execution Bounties
                        </div>
                        <div className="text-lg font-bold font-mono text-amber-300 mt-1 print:text-black">
                          {((kpis?.breakdown?.verifiedArtifactCount ?? 0) * 12000).toLocaleString()}
                          <span className="text-xs font-normal text-slate-400 font-sans ml-1.5">tokens</span>
                        </div>
                        <p className="text-[11px] text-slate-500 mt-0.5 print:text-slate-600">
                          Projected Assignee Allocation (12,000 tokens baseline for verified artifacts, scaled by neglect multiplier)
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              );
            }

            if (mod.id === 'eff_mod_itemized_breakdown') {
              return (
                <div
                  key={mod.id}
                  data-testid="efficiency-module-itemized-breakdown"
                  className="rounded-xl bg-slate-900/60 border border-slate-800/80 overflow-hidden print:border-gray-300"
                >
                  <div className="px-6 py-4 border-b border-slate-800/80 flex items-center justify-between">
                    <h2 className="text-sm font-bold uppercase tracking-wider text-slate-300 print:text-black">
                      Itemized Yield Breakdown
                    </h2>
                    <span className="text-xs text-slate-500 font-mono">
                      {data?.dateRange.periodLabel}
                    </span>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-slate-800 bg-slate-950/60 text-slate-400 font-mono uppercase tracking-wider print:bg-gray-100 print:text-black">
                          <th className="py-3 px-6">Operational Friction Point</th>
                          <th className="py-3 px-6">Yield / Volume Metrics</th>
                          <th className="py-3 px-6 text-right">Hours Reclaimed</th>
                          <th className="py-3 px-6 text-right">Valuation Rate</th>
                          <th className="py-3 px-6 text-right">Realized Value</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/60 font-mono text-slate-300 print:text-black print:divide-gray-200">
                        {itemized.map((row) => (
                          <tr key={row.id} className="hover:bg-slate-800/30 transition-colors">
                            <td className="py-4 px-6 font-sans">
                              <div className="font-semibold text-white print:text-black">
                                {row.frictionPoint}
                              </div>
                              <div className="text-[11px] text-slate-400 mt-0.5 print:text-slate-600">
                                {row.description}
                              </div>
                            </td>
                            <td className="py-4 px-6 text-slate-400 font-sans">
                              <span className="px-2 py-0.5 rounded bg-slate-800/80 border border-slate-700/60 text-[11px] font-mono text-slate-300 print:border-gray-300 print:bg-gray-100 print:text-black">
                                {row.metric}
                              </span>
                            </td>
                            <td className="py-4 px-6 text-right text-emerald-400 font-semibold print:text-black">
                              {row.hoursReclaimed.toFixed(2)} hrs
                            </td>
                            <td className="py-4 px-6 text-right text-slate-400">
                              ${row.ratePerHour.toFixed(2)}/hr
                            </td>
                            <td className="py-4 px-6 text-right text-white font-bold print:text-black">
                              ${row.realizedValue.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr className="border-t-2 border-slate-800 bg-slate-950/80 font-mono text-xs font-bold text-white print:bg-gray-100 print:text-black">
                          <td colSpan={2} className="py-3.5 px-6 uppercase tracking-wider font-sans text-slate-400">
                            Gross Operational Yield
                          </td>
                          <td className="py-3.5 px-6 text-right text-emerald-400">
                            {kpis?.totalHoursReclaimed?.toFixed(2)} hrs
                          </td>
                          <td className="py-3.5 px-6 text-right text-slate-400">
                            Avg ${kpis?.hourlyRate}/hr
                          </td>
                          <td className="py-3.5 px-6 text-right text-emerald-300">
                            ${kpis?.grossRealizedValue?.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </div>
              );
            }

            if (mod.id === 'eff_mod_net_benefit') {
              return (
                <div
                  key={mod.id}
                  data-testid="efficiency-module-net-benefit"
                  className={`${compactMode ? 'p-4' : 'p-6'} rounded-2xl bg-slate-900/80 border border-slate-800 flex flex-col md:flex-row md:items-center md:justify-between gap-6 print:border-gray-300 print:bg-gray-50`}
                >
                  <div className="space-y-1 max-w-xl">
                    <div className="flex items-center space-x-2 text-xs font-bold uppercase tracking-wider text-emerald-400">
                      <ShieldCheck className="w-4 h-4" />
                      <span>Net Tenant Benefit Summary</span>
                    </div>
                    <p className="text-sm font-semibold text-white print:text-black">
                      Zero Platform Tax · Full Realized Productivity Dividend
                    </p>
                    <p className="text-xs text-slate-400 italic pt-1 print:text-slate-600">
                      &ldquo;{data?.ecosystemNote}&rdquo;
                    </p>
                  </div>

                  <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 text-right space-y-1 min-w-[240px] print:border-gray-300 print:bg-white">
                    <div className="flex justify-between text-xs text-slate-400">
                      <span>Gross Reclaimed Value:</span>
                      <span className="font-mono text-white print:text-black">
                        ${kpis?.grossRealizedValue?.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </span>
                    </div>
                    <div className="flex justify-between text-xs text-slate-400">
                      <span>SunShade Subscription Fee:</span>
                      <span className="font-mono text-emerald-400 font-bold">$0.00</span>
                    </div>
                    <div className="pt-2 border-t border-slate-800 flex justify-between text-sm font-bold">
                      <span className="text-white print:text-black">Net Realized Savings:</span>
                      <span className="font-mono text-emerald-400">
                        ${kpis?.netRealizedSavings?.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </span>
                    </div>
                  </div>
                </div>
              );
            }

            return null;
          });
        })()}
      </main>

      <CustomizeDashboardDrawer
        isOpen={isCustomizerOpen}
        onClose={() => setIsCustomizerOpen(false)}
        activeSurface="efficiency"
        config={dashboardConfig}
        canSaveWorkspaceDefault={canSaveWorkspaceDefault}
      />
    </div>
  );
}
