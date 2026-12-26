'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Calendar,
  Clock,
  DollarSign,
  Download,
  FileSpreadsheet,
  FileCode,
  Printer,
  TrendingUp,
  AlertCircle,
  Loader2,
  Check,
  RefreshCw,
} from 'lucide-react';
import {
  EfficiencyMetricsPayload,
  formatEfficiencyStatementCSV,
  formatEfficiencyStatementJSON,
} from '@/lib/services/valueLedgerService';
import {
  StatementDateStepper,
  StatementTimeframe,
} from './StatementDateStepper';
import type { LiveDashboardSettings } from '@/types/tracker';
import { ProjectFocusAccordion } from './ProjectFocusAccordion';
import { VelocitySettingsPopover } from './VelocitySettingsPopover';
import { EstimationCalibrationPayload } from '@/lib/services/estimationCalibrationService';
import {
  getPeriodRange,
  getWeekRange,
  getMonthRange,
  getQuarterRange,
  getYearRange,
} from '@/lib/utils/dateRanges';
import { formatStatementCacheTimestamp } from '@/lib/cache/efficiencyStatementStore';
import { useEfficiencyStatement } from '@/hooks/useEfficiencyStatement';
import type { EfficiencyDashboardSchema } from '@/types/efficiency-dashboard';
import { useEfficiencyDashboardConfig } from '@/hooks/useEfficiencyDashboardConfig';
import {
  CustomizeDashboardButton,
  CustomizeDashboardDrawer,
} from '@/components/efficiency/CustomizeDashboardDrawer';

export type { StatementTimeframe };

function toUtcBoundaryIso(dateStr: string, boundary: 'start' | 'end'): string {
  const trimmed = (dateStr || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T${boundary === 'start' ? '00:00:00.000Z' : '23:59:59.999Z'}`;
  }
  const parsed = new Date(trimmed);
  if (!isNaN(parsed.getTime())) {
    return parsed.toISOString();
  }
  return trimmed;
}

export interface StatementGeneratorProps {
  tenantSlug: string;
  initialData?: EfficiencyMetricsPayload | null;
  onDataChange?: (data: EfficiencyMetricsPayload) => void;
  workspaceSchema?: Partial<EfficiencyDashboardSchema> | null;
  liveDashboardSettings?: Partial<LiveDashboardSettings> | null;
  userOverrides?: Partial<EfficiencyDashboardSchema> | null;
  isConfigReady?: boolean;
  profileLoaded?: boolean;
  canSaveWorkspaceDefault?: boolean;
  syncToProfile?: boolean;
  className?: string;
}

export function StatementGenerator({
  tenantSlug,
  initialData,
  onDataChange,
  workspaceSchema,
  liveDashboardSettings,
  userOverrides,
  isConfigReady = true,
  profileLoaded = false,
  canSaveWorkspaceDefault = false,
  syncToProfile = false,
  className = '',
}: StatementGeneratorProps) {
  const dashboardConfig = useEfficiencyDashboardConfig({
    tenantSlug,
    surface: 'statements',
    workspaceSchema,
    liveDashboardSettings,
    initialUserOverrides: userOverrides,
    profileLoaded,
    syncToProfile,
  });

  const configuredDefaultTimeframe =
    dashboardConfig.resolved.default_views.statements.defaultTimeframe;
  const expandProjectAccordions =
    dashboardConfig.resolved.default_views.statements.expandProjectAccordions;

  const [timeframe, setTimeframe] = useState<StatementTimeframe>(configuredDefaultTimeframe);
  const [isCustomizerOpen, setIsCustomizerOpen] = useState(false);

  // Date range inputs (YYYY-MM-DD for standard HTML date input)
  const initialMonth = getMonthRange();
  const [customStartDate, setCustomStartDate] = useState(initialMonth.startDate);
  const [customEndDate, setCustomEndDate] = useState(initialMonth.endDate);
  const [dateValidationError, setDateValidationError] = useState<string | null>(null);

  const [calibrationData, setCalibrationData] = useState<EstimationCalibrationPayload | null>(null);
  const [simulatedRatio, setSimulatedRatio] = useState<number | null>(null);
  const [copiedNotification, setCopiedNotification] = useState<string | null>(null);

  const statementCache = useEfficiencyStatement({
    tenantSlug,
    endpoint: '/api/v1/statements',
    onDataChange,
  });
  const data = statementCache.data ?? initialData ?? null;
  const loading = statementCache.loading;
  const isRevalidating = statementCache.isRevalidating;
  const isFromCache = statementCache.isFromCache;
  const fetchedAt = statementCache.fetchedAt;
  const error = statementCache.error;

  const velocityProjects = React.useMemo(() => {
    return (
      calibrationData?.projects.map((p) => ({
        id: p.projectId,
        name: p.projectName,
        slug: p.projectSlug,
        currentRatio: p.configuredRatio,
        isCustom: p.isCustomRatio,
      })) || []
    );
  }, [calibrationData?.projects]);

  const statementReqIdRef = useRef(0);
  const calibrationReqIdRef = useRef(0);
  const simulatedRatioRef = useRef(simulatedRatio);
  const timeframeRef = useRef<StatementTimeframe>(timeframe);
  const dateRangeRef = useRef<{ start: string; end: string }>({
    start: customStartDate,
    end: customEndDate,
  });
  const hasUserNavigatedRef = useRef(false);
  const isInitialMountDoneRef = useRef(false);
  const prevTenantSlugRef = useRef(tenantSlug);
  useEffect(() => {
    simulatedRatioRef.current = simulatedRatio;
  }, [simulatedRatio]);

  // Pure preset calculation that does not depend on dynamic component state
  const getPresetDates = useCallback((tf: StatementTimeframe): { start: string; end: string } => {
    if (tf === 'week') {
      const range = getWeekRange();
      return { start: range.startDate, end: range.endDate };
    }
    if (tf === 'month') {
      const range = getMonthRange();
      return { start: range.startDate, end: range.endDate };
    }
    if (tf === 'quarter') {
      const range = getQuarterRange();
      return { start: range.startDate, end: range.endDate };
    }
    if (tf === 'year') {
      const range = getYearRange();
      return { start: range.startDate, end: range.endDate };
    }
    return { start: '', end: '' };
  }, []);

  const applyTimeframeAndDates = useCallback(
    (tf: StatementTimeframe, start: string, end: string) => {
      timeframeRef.current = tf;
      dateRangeRef.current = { start, end };
      setTimeframe(tf);
      setCustomStartDate(start);
      setCustomEndDate(end);
    },
    []
  );

  // Synchronize URL query params shallowly without full unmount
  const updateUrl = useCallback((tf: StatementTimeframe, start: string, end: string) => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    params.set('timeframe', tf);
    params.set('start', start);
    params.set('end', end);
    const newUrl = `${window.location.pathname}?${params.toString()}`;
    window.history.pushState(null, '', newUrl);
  }, []);

  // Fetch telemetry calibration data with request sequence guarding
  const fetchCalibration = useCallback(
    async (startDateStr: string, endDateStr: string, simRatio?: number | null) => {
      const reqId = ++calibrationReqIdRef.current;
      try {
        const params = new URLSearchParams({
          tenant_slug: tenantSlug,
          start_date: toUtcBoundaryIso(startDateStr, 'start'),
          end_date: toUtcBoundaryIso(endDateStr, 'end'),
        });
        const activeRatio = simRatio !== undefined ? simRatio : simulatedRatioRef.current;
        if (typeof activeRatio === 'number' && activeRatio > 0) {
          params.set('simulate_ratio', String(activeRatio));
        }
        const res = await fetch(`/api/v1/statements/calibration?${params.toString()}`, {
          headers: { 'x-tenant-slug': tenantSlug },
        });
        if (reqId !== calibrationReqIdRef.current) return;

        if (res.ok) {
          const calPayload: EstimationCalibrationPayload = await res.json();
          if (reqId === calibrationReqIdRef.current) {
            setCalibrationData(calPayload);
          }
        }
      } catch {
        // Fallback
      }
    },
    [tenantSlug]
  );

  // Fetch statement data for the active timeframe and dates using two-tier client cache
  const fetchStatement = useCallback(
    async (
      tf: StatementTimeframe,
      startDateStr: string,
      endDateStr: string,
      opts?: { forceRefresh?: boolean }
    ) => {
      if (tf === 'custom' && startDateStr > endDateStr) {
        setDateValidationError('Start date cannot be after end date.');
        return;
      }
      setDateValidationError(null);
      const reqId = ++statementReqIdRef.current;

      const payload = await statementCache.loadStatement(tf, startDateStr, endDateStr, {
        forceRefresh: opts?.forceRefresh,
      });

      if (reqId !== statementReqIdRef.current) return;

      if (payload) {
        // Fetch telemetric estimation calibration alongside statement
        fetchCalibration(startDateStr, endDateStr);
      }
    },
    [statementCache.loadStatement, fetchCalibration]
  );

  // Initialize from URL search parameters once config is ready, or sync to configured default preset
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!isConfigReady) return;

    if (prevTenantSlugRef.current !== tenantSlug) {
      isInitialMountDoneRef.current = false;
      hasUserNavigatedRef.current = false;
      prevTenantSlugRef.current = tenantSlug;
    }

    const params = new URLSearchParams(window.location.search);
    const tfParam = params.get('timeframe') as StatementTimeframe | null;
    const startParam = params.get('start');
    const endParam = params.get('end');
    const hasValidUrlTimeframe = Boolean(
      tfParam && ['week', 'month', 'quarter', 'year', 'custom'].includes(tfParam)
    );

    if (isInitialMountDoneRef.current) {
      if (
        !hasUserNavigatedRef.current &&
        !hasValidUrlTimeframe &&
        timeframeRef.current !== configuredDefaultTimeframe
      ) {
        const { start, end } = getPresetDates(configuredDefaultTimeframe);
        applyTimeframeAndDates(configuredDefaultTimeframe, start, end);
        fetchStatement(configuredDefaultTimeframe, start, end);
      }
      return;
    }

    isInitialMountDoneRef.current = true;
    prevTenantSlugRef.current = tenantSlug;

    if (hasValidUrlTimeframe && tfParam) {
      if (startParam && endParam) {
        applyTimeframeAndDates(tfParam, startParam, endParam);
        if (!initialData) {
          fetchStatement(tfParam, startParam, endParam);
        } else {
          fetchCalibration(startParam, endParam);
        }
        return;
      }
      if (tfParam !== 'custom') {
        const { start, end } = getPresetDates(tfParam);
        applyTimeframeAndDates(tfParam, start, end);
        if (!initialData) {
          fetchStatement(tfParam, start, end);
        } else {
          fetchCalibration(start, end);
        }
        return;
      }
      applyTimeframeAndDates('custom', dateRangeRef.current.start, dateRangeRef.current.end);
      if (!initialData) {
        fetchStatement('custom', dateRangeRef.current.start, dateRangeRef.current.end);
      } else {
        fetchCalibration(dateRangeRef.current.start, dateRangeRef.current.end);
      }
      return;
    }

    const { start, end } = getPresetDates(configuredDefaultTimeframe);
    applyTimeframeAndDates(configuredDefaultTimeframe, start, end);
    if (!initialData) {
      fetchStatement(configuredDefaultTimeframe, start, end);
    } else {
      fetchCalibration(start, end);
    }
  }, [
    tenantSlug,
    isConfigReady,
    fetchStatement,
    fetchCalibration,
    getPresetDates,
    applyTimeframeAndDates,
    initialData,
    configuredDefaultTimeframe,
  ]);

  // Listen to popstate for browser navigation (forward/back) and keep active pill + range synced
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      const params = new URLSearchParams(window.location.search);
      const tfParam = params.get('timeframe') as StatementTimeframe | null;
      const startParam = params.get('start');
      const endParam = params.get('end');

      let targetTf: StatementTimeframe;
      let targetStart: string;
      let targetEnd: string;

      if (tfParam && ['week', 'month', 'quarter', 'year', 'custom'].includes(tfParam)) {
        targetTf = tfParam;
        if (startParam && endParam) {
          targetStart = startParam;
          targetEnd = endParam;
        } else if (tfParam !== 'custom') {
          const preset = getPresetDates(tfParam);
          targetStart = preset.start;
          targetEnd = preset.end;
        } else {
          targetStart = dateRangeRef.current.start;
          targetEnd = dateRangeRef.current.end;
        }
      } else {
        targetTf = configuredDefaultTimeframe;
        const preset = getPresetDates(configuredDefaultTimeframe);
        targetStart = preset.start;
        targetEnd = preset.end;
      }

      if (
        targetTf !== timeframeRef.current ||
        targetStart !== dateRangeRef.current.start ||
        targetEnd !== dateRangeRef.current.end
      ) {
        applyTimeframeAndDates(targetTf, targetStart, targetEnd);
        fetchStatement(targetTf, targetStart, targetEnd);
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [fetchStatement, getPresetDates, applyTimeframeAndDates, configuredDefaultTimeframe]);

  const handleTimeframeChange = (tf: StatementTimeframe) => {
    hasUserNavigatedRef.current = true;
    if (tf !== 'custom') {
      const { start, end } = getPresetDates(tf);
      applyTimeframeAndDates(tf, start, end);
      updateUrl(tf, start, end);
      fetchStatement(tf, start, end);
    } else {
      const { start, end } = dateRangeRef.current;
      applyTimeframeAndDates('custom', start, end);
      updateUrl('custom', start, end);
      fetchStatement('custom', start, end);
    }
  };

  const handleRangeChange = (start: string, end: string) => {
    hasUserNavigatedRef.current = true;
    const activeTf = timeframeRef.current;
    applyTimeframeAndDates(activeTf, start, end);
    fetchStatement(activeTf, start, end);
    updateUrl(activeTf, start, end);
  };

  const handleCustomDateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    hasUserNavigatedRef.current = true;
    if (customStartDate > customEndDate) {
      setDateValidationError('Start date cannot be after end date.');
      return;
    }
    applyTimeframeAndDates('custom', customStartDate, customEndDate);
    fetchStatement('custom', customStartDate, customEndDate);
    updateUrl('custom', customStartDate, customEndDate);
  };

  // Export handlers
  const handlePrint = () => {
    if (typeof window !== 'undefined') window.print();
  };

  const handleDownloadCSV = () => {
    if (!data) return;
    const csv = formatEfficiencyStatementCSV(data);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `statement-${tenantSlug}-${timeframe}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopyJSON = async () => {
    if (!data) return;
    const jsonStr = formatEfficiencyStatementJSON(data);
    await navigator.clipboard.writeText(jsonStr);
    setCopiedNotification('Statement JSON copied to clipboard!');
    setTimeout(() => setCopiedNotification(null), 3000);
  };

  return (
    <div className={`space-y-6 ${className}`} data-testid="statement-generator">
      {/* Timeframe Range Selector Controls */}
      <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4 p-4 rounded-xl bg-slate-900/60 border border-slate-800/80 shadow-sm print:hidden">
        <StatementDateStepper
          timeframe={timeframe}
          startDate={customStartDate}
          endDate={customEndDate}
          periodLabel={data?.dateRange.periodLabel}
          onTimeframeChange={handleTimeframeChange}
          onRangeChange={handleRangeChange}
        />

        {/* Action buttons (Velocity Settings, Print, CSV, JSON) */}
        <div className="flex flex-wrap items-center gap-2 shrink-0 self-end md:self-auto">
          <VelocitySettingsPopover
            tenantSlug={tenantSlug}
            defaultRatio={calibrationData?.defaultVelocityRatio ?? 2.0}
            projects={velocityProjects}
            onRatioSimulate={(simRatio) => {
              setSimulatedRatio(simRatio);
              fetchCalibration(customStartDate, customEndDate, simRatio);
            }}
            onSettingsSaved={() => {
              setSimulatedRatio(null);
              fetchCalibration(customStartDate, customEndDate, null);
            }}
          />

          <button
            type="button"
            onClick={handlePrint}
            data-testid="print-statement-btn"
            className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 hover:text-white text-xs font-medium transition-colors cursor-pointer"
            title="Print or Save PDF"
          >
            <Printer className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Print / PDF</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadCSV}
            data-testid="download-csv-btn"
            className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 hover:text-white text-xs font-medium transition-colors cursor-pointer"
            title="Download RFC-4180 CSV"
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-400" />
            <span className="hidden sm:inline">CSV</span>
          </button>
          <button
            type="button"
            onClick={handleCopyJSON}
            data-testid="copy-json-btn"
            className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 hover:text-white text-xs font-medium transition-colors cursor-pointer"
            title="Copy Statement JSON"
          >
            <FileCode className="w-3.5 h-3.5 text-sky-400" />
            <span className="hidden sm:inline">JSON</span>
          </button>
          <button
            type="button"
            onClick={() => fetchStatement(timeframe, customStartDate, customEndDate, { forceRefresh: true })}
            disabled={loading || isRevalidating}
            data-testid="refresh-statement-btn"
            className="flex items-center justify-center space-x-1.5 min-h-[32px] min-w-[32px] px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 hover:text-white text-xs font-medium transition-colors cursor-pointer disabled:opacity-50"
            title="Force refresh statement from database"
            aria-label="Refresh statement"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRevalidating ? 'animate-spin text-emerald-400' : 'text-emerald-400'}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>
          <CustomizeDashboardButton
            onClick={() => setIsCustomizerOpen(true)}
            isCustomized={dashboardConfig.isSurfaceCustomized}
            label="Customize"
          />
        </div>
      </div>

      {/* Custom Date Pickers (Shown when timeframe === 'custom') */}
      {timeframe === 'custom' && (
        <form
          onSubmit={handleCustomDateSubmit}
          data-testid="custom-date-range-form"
          className="p-4 rounded-xl bg-slate-900/40 border border-slate-800 flex flex-wrap items-center gap-4 text-xs print:hidden"
        >
          <div className="flex items-center space-x-2">
            <span className="text-slate-400 font-medium">Start Date:</span>
            <input
              type="date"
              value={customStartDate}
              onChange={(e) => setCustomStartDate(e.target.value)}
              data-testid="custom-start-date"
              className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1 text-slate-100 focus:outline-none focus:border-emerald-500"
              required
            />
          </div>

          <div className="flex items-center space-x-2">
            <span className="text-slate-400 font-medium">End Date:</span>
            <input
              type="date"
              value={customEndDate}
              onChange={(e) => setCustomEndDate(e.target.value)}
              data-testid="custom-end-date"
              className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1 text-slate-100 focus:outline-none focus:border-emerald-500"
              required
            />
          </div>

          <button
            type="submit"
            data-testid="apply-custom-range-btn"
            className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold transition-colors cursor-pointer"
          >
            Apply Range
          </button>

          {dateValidationError && (
            <span className="text-rose-400 text-xs flex items-center gap-1" data-testid="date-validation-error">
              <AlertCircle className="w-3.5 h-3.5" />
              {dateValidationError}
            </span>
          )}
        </form>
      )}

      {/* Copied notification toast */}
      {copiedNotification && (
        <div className="p-2.5 rounded-lg bg-emerald-500/20 border border-emerald-500/30 text-emerald-300 text-xs flex items-center space-x-2 animate-in fade-in">
          <Check className="w-4 h-4 text-emerald-400" />
          <span>{copiedNotification}</span>
        </div>
      )}

      {/* Freshness badge */}
      {!loading && data && fetchedAt && (
        <div className="flex items-center justify-end gap-2 text-[11px] font-mono text-slate-400 print:hidden">
          <span
            data-testid="statement-cache-badge"
            className="px-2 py-0.5 rounded-full bg-slate-900 border border-slate-800/80 text-slate-400"
          >
            {isFromCache ? 'Cached' : 'Live'} · Updated {formatStatementCacheTimestamp(fetchedAt)}
            {isRevalidating ? ' · Syncing…' : ''}
          </span>
        </div>
      )}

      {/* Loading state */}
      {(loading || (!isConfigReady && !data)) && (
        <div className="py-12 flex items-center justify-center space-x-2 text-slate-400" data-testid="statement-loading">
          <Loader2 className="w-5 h-5 animate-spin text-emerald-400" />
          <span className="text-sm">Calculating dynamic statement metrics...</span>
        </div>
      )}

      {/* Error state */}
      {error && !loading && (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-sm flex items-center space-x-3" data-testid="statement-error">
          <AlertCircle className="w-5 h-5 text-rose-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Statement Presentation */}
      {!loading && !error && data && (
        <div className="space-y-6" data-testid="statement-content">
          {(() => {
            const visibleKpis = dashboardConfig.getWidgets('kpi', { visibleOnly: true });
            const visibleModules = dashboardConfig.getWidgets('module', { visibleOnly: true });

            const renderKpi = (widgetId: string) => {
              if (widgetId === 'stmt_kpi_hours_reclaimed') {
                return (
                  <div key={widgetId} className="p-4 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-1">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                      Hours Reclaimed
                    </span>
                    <div className="text-2xl font-black text-emerald-400 font-mono" data-testid="kpi-hours-reclaimed">
                      {data.kpis.totalHoursReclaimed.toFixed(1)} hrs
                    </div>
                    <p className="text-[10px] text-slate-500">Administrative drag eliminated</p>
                  </div>
                );
              }
              if (widgetId === 'stmt_kpi_realized_value') {
                return (
                  <div key={widgetId} className="p-4 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-1">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                      Realized Value
                    </span>
                    <div className="text-2xl font-black text-emerald-400 font-mono" data-testid="kpi-realized-value">
                      ${data.kpis.grossRealizedValue.toLocaleString('en-US', { minimumFractionDigits: 2 })}
                    </div>
                    <p className="text-[10px] text-slate-500">Based on ${data.kpis.hourlyRate}/hr rate</p>
                  </div>
                );
              }
              if (widgetId === 'stmt_kpi_completed_items') {
                return (
                  <div key={widgetId} className="p-4 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-1">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                      Completed Items
                    </span>
                    <div className="text-2xl font-black text-white font-mono" data-testid="kpi-completed-items">
                      {data.kpis.completedItemsCount}
                    </div>
                    <p className="text-[10px] text-slate-500">Shipped within timeframe</p>
                  </div>
                );
              }
              if (widgetId === 'stmt_kpi_active_projects') {
                return (
                  <div key={widgetId} className="p-4 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-1">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                      Active Projects
                    </span>
                    <div className="text-2xl font-black text-white font-mono" data-testid="kpi-active-projects">
                      {data.kpis.activeProjectsCount}
                    </div>
                    <p className="text-[10px] text-slate-500">Projects with activity</p>
                  </div>
                );
              }
              return null;
            };

            if (visibleModules.length === 0) {
              return (
                <div
                  data-testid="statements-empty-modules"
                  className="p-8 rounded-2xl bg-slate-900/50 border border-dashed border-slate-800 text-center space-y-3"
                >
                  <p className="text-sm font-semibold text-slate-300">
                    All statement dashboard modules are currently hidden.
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
              if (mod.id === 'stmt_mod_summary_kpis') {
                return (
                  <div
                    key={mod.id}
                    data-testid="statement-module-summary-kpis"
                    className="p-6 rounded-2xl bg-gradient-to-br from-slate-900 via-slate-900 to-slate-950 border border-slate-800/80 shadow-xl space-y-4"
                  >
                    <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 border-b border-slate-800/80 pb-4">
                      <div>
                        <h3 className="text-xl font-bold text-white tracking-tight" data-testid="statement-period-label">
                          {data.dateRange.periodLabel}
                        </h3>
                        <p className="text-xs text-slate-400 mt-0.5">
                          Workspace: <span className="text-slate-200 font-semibold">{data.tenant.name}</span> ({data.tenant.tier} Tier)
                        </p>
                      </div>
                      <div className="text-right text-xs text-slate-400 font-mono" data-testid="statement-date-range">
                        <span>
                          {new Date(data.dateRange.startDate).toLocaleDateString('en-US', {
                            month: 'short',
                            day: 'numeric',
                            year: 'numeric',
                            timeZone: 'UTC',
                          })}
                          {' – '}
                          {new Date(data.dateRange.endDate).toLocaleDateString('en-US', {
                            month: 'short',
                            day: 'numeric',
                            year: 'numeric',
                            timeZone: 'UTC',
                          })}
                        </span>
                      </div>
                    </div>

                    {visibleKpis.length > 0 && (
                      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                        {visibleKpis.map((kpi) => renderKpi(kpi.id))}
                      </div>
                    )}
                  </div>
                );
              }

              if (mod.id === 'stmt_mod_project_calibration') {
                if (!calibrationData?.projects || calibrationData.projects.length === 0) {
                  return null;
                }
                return (
                  <ProjectFocusAccordion
                    key={mod.id}
                    projects={calibrationData.projects}
                    tenantSlug={tenantSlug}
                    targetVelocityRatio={calibrationData.defaultVelocityRatio}
                    defaultExpanded={expandProjectAccordions}
                  />
                );
              }

              if (mod.id === 'stmt_mod_itemized_breakdown') {
                return (
                  <div
                    key={mod.id}
                    data-testid="statement-module-itemized-breakdown"
                    className="p-6 rounded-2xl bg-slate-900/40 border border-slate-800/80 space-y-4"
                  >
                    <h4 className="text-sm font-semibold uppercase tracking-wider text-slate-300">
                      Itemized Yield Breakdown
                    </h4>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="border-b border-slate-800 text-slate-400 text-[11px] uppercase tracking-wider">
                            <th className="pb-2">Friction Point</th>
                            <th className="pb-2">Metric Tracked</th>
                            <th className="pb-2 text-right">Hours Reclaimed</th>
                            <th className="pb-2 text-right">Realized Value</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-800/50">
                          {data.itemizedYields.map((yieldItem) => (
                            <tr key={yieldItem.id} className="hover:bg-slate-800/30">
                              <td className="py-3 pr-4">
                                <span className="font-semibold text-slate-100 block">{yieldItem.frictionPoint}</span>
                                <span className="text-[11px] text-slate-400 block mt-0.5">{yieldItem.description}</span>
                              </td>
                              <td className="py-3 pr-4 text-slate-300 font-mono">{yieldItem.metric}</td>
                              <td className="py-3 pr-4 text-right text-emerald-400 font-mono font-medium">
                                {yieldItem.hoursReclaimed.toFixed(2)} hrs
                              </td>
                              <td className="py-3 text-right text-emerald-400 font-mono font-bold">
                                ${yieldItem.realizedValue.toLocaleString('en-US', { minimumFractionDigits: 2 })}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                );
              }

              return null;
            });
          })()}
        </div>
      )}

      <CustomizeDashboardDrawer
        isOpen={isCustomizerOpen}
        onClose={() => setIsCustomizerOpen(false)}
        activeSurface="statements"
        config={dashboardConfig}
        canSaveWorkspaceDefault={canSaveWorkspaceDefault}
        onDefaultViewApplied={(event) => {
          if (event.surface === 'statements' && event.updates.defaultTimeframe) {
            handleTimeframeChange(event.updates.defaultTimeframe);
          }
        }}
      />
    </div>
  );
}
