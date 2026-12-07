'use client';

import React, { Suspense } from 'react';
import { KpiMetricCards, KpiMetrics } from './KpiMetricCards';
import { BurndownChart, BurndownDataPoint } from './BurndownChart';
import { ScopeChurnWaterfall, ScopeChurnData } from './ScopeChurnWaterfall';
import { CumulativeFlowChart } from './CumulativeFlowChart';
import { MonteCarloSimulator } from './MonteCarloSimulator';
import type { CfdDataPoint, CfdSprintMembershipMode } from '@/lib/analytics/flow-diagnostics';
import { MonteCarloSimulationResult, runMonteCarloSimulation } from '@/lib/analytics/monte-carlo';
import { AnalyticsDashboardSkeleton } from './AnalyticsDashboardSkeleton';
import { PortfolioHealthMatrix } from './PortfolioHealthMatrix';
import { AnalyticsMetricFilters } from './AnalyticsMetricFilters';
import {
  PortfolioFailedProject,
  ProjectTelemetry,
  StabilityFilter,
  alignFilteredHistoricalVelocities,
  computePortfolioTotals,
  isStabilityFilter,
  matchesStabilityFilter,
} from '@/lib/analytics/portfolio-aggregator';

const STABILITY_FILTER_PARAM = 'stabilityFilter';

export interface SprintAnalyticsViewProps {
  isLoading?: boolean;
  isValidating?: boolean;
  isRefreshing?: boolean;
  isCfdLoading?: boolean;
  cfdError?: string | null;
  kpiMetrics?: KpiMetrics;
  burndownData?: BurndownDataPoint[];
  churnData?: ScopeChurnData;
  cfdData?: CfdDataPoint[];
  cfdProjectData?: CfdDataPoint[];
  cfdMembershipMode?: CfdSprintMembershipMode | null;
  monteCarlo?: MonteCarloSimulationResult | null;
  projectSlug: string;
  tenantSlug?: string;
  projectsTelemetry?: ProjectTelemetry[];
  failedProjects?: PortfolioFailedProject[];
  selectedSprintId: string;
  sprintName?: string;
  simulationVelocities?: number[];
  forecastStartDate: string;
  isCustomDateRange?: boolean;
  startDate?: string;
  endDate?: string;
  sprintStartDate?: string | null;
  sprintEndDate?: string | null;
  onApplyWindowToPage?: (startDate: string, endDate: string) => void;
  onChangeStartDate?: (date: string) => void;
  onChangeEndDate?: (date: string) => void;
}

function SprintAnalyticsViewContent({
  isValidating = false,
  isRefreshing = false,
  isCfdLoading = false,
  cfdError = null,
  kpiMetrics,
  burndownData = [],
  churnData,
  cfdData = [],
  cfdProjectData = [],
  cfdMembershipMode = null,
  monteCarlo = null,
  projectSlug,
  tenantSlug,
  projectsTelemetry = [],
  failedProjects = [],
  selectedSprintId,
  sprintName,
  simulationVelocities = [],
  forecastStartDate,
  isCustomDateRange = false,
  startDate,
  endDate,
  sprintStartDate = null,
  sprintEndDate = null,
  onApplyWindowToPage,
  onChangeStartDate,
  onChangeEndDate,
}: Omit<SprintAnalyticsViewProps, 'isLoading'>) {
  const isPortfolio = projectSlug === 'all' || projectSlug === 'portfolio';

  const [stabilityFilter, setStabilityFilterState] = React.useState<StabilityFilter>('all');
  const [promotedWindow, setPromotedWindow] = React.useState<{
    startDate: string;
    endDate: string;
  } | null>(null);

  // Clear local promoted window whenever the sprint or page dates change externally
  React.useEffect(() => {
    setPromotedWindow((prev) => {
      if (!prev) return null;
      if (startDate && endDate && (prev.startDate !== startDate || prev.endDate !== endDate)) {
        return null;
      }
      return prev;
    });
  }, [startDate, endDate]);

  React.useEffect(() => {
    setPromotedWindow(null);
  }, [selectedSprintId]);

  const handleApplyWindowToPage = React.useCallback(
    (nextStart: string, nextEnd: string) => {
      const spStart = sprintStartDate ? sprintStartDate.slice(0, 10) : '';
      const spEnd = sprintEndDate ? sprintEndDate.slice(0, 10) : '';
      const isFullSprintRestore = Boolean(spStart && spEnd && nextStart === spStart && nextEnd === spEnd);

      setPromotedWindow(isFullSprintRestore ? null : { startDate: nextStart, endDate: nextEnd });
      onChangeStartDate?.(nextStart);
      onChangeEndDate?.(nextEnd);
      onApplyWindowToPage?.(nextStart, nextEnd);

      if (typeof window !== 'undefined') {
        try {
          const url = new URL(window.location.href);
          if (isFullSprintRestore) {
            url.searchParams.delete('custom');
            url.searchParams.delete('startDate');
            url.searchParams.delete('endDate');
          } else {
            url.searchParams.set('custom', 'true');
            url.searchParams.set('startDate', nextStart);
            url.searchParams.set('endDate', nextEnd);
          }
          window.history.replaceState(null, '', url.toString());
        } catch {
          // ignore
        }
      }
    },
    [onApplyWindowToPage, onChangeStartDate, onChangeEndDate, sprintStartDate, sprintEndDate]
  );

  // Restore filter from the URL on mount
  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const v = new URL(window.location.href).searchParams.get(STABILITY_FILTER_PARAM);
      if (isStabilityFilter(v)) setStabilityFilterState(v);
    } catch {
      // ignore malformed URLs
    }
  }, []);

  // Shallow URL sync (no navigation)
  const setStabilityFilter = React.useCallback((next: StabilityFilter) => {
    setStabilityFilterState(next);
    if (typeof window === 'undefined') return;
    try {
      const url = new URL(window.location.href);
      if (next === 'all') url.searchParams.delete(STABILITY_FILTER_PARAM);
      else url.searchParams.set(STABILITY_FILTER_PARAM, next);
      window.history.replaceState(null, '', url.toString());
    } catch {
      // ignore
    }
  }, []);

  const filteredProjects = React.useMemo(
    () => projectsTelemetry.filter((p) => matchesStabilityFilter(p, stabilityFilter)),
    [projectsTelemetry, stabilityFilter]
  );

  // When a filter is active, roll KPIs up over the matching subset of projects only
  const isFiltered = isPortfolio && stabilityFilter !== 'all';
  const subsetTotals = React.useMemo(() => computePortfolioTotals(filteredProjects), [filteredProjects]);

  const baseMetrics: KpiMetrics = kpiMetrics ?? {
    rollingVelocity: 0,
    sayDoRatio: 0,
    scopeVolatility: 0,
    remainingPoints: 0,
  };
  const effectiveMetrics: KpiMetrics = isFiltered
    ? {
        ...baseMetrics,
        rollingVelocity: subsetTotals.rollingVelocity,
        sayDoRatio: subsetTotals.sayDoPct,
        scopeVolatility: subsetTotals.volatilityPct,
        remainingPoints: subsetTotals.remainingPts,
        committedPoints: subsetTotals.baselinePts,
        deliveredPoints: subsetTotals.deliveredPts,
      }
    : baseMetrics;

  const baseChurn: ScopeChurnData = churnData ?? {
    baselineCommitted: 0,
    addedPoints: 0,
    droppedPoints: 0,
    finalDelivered: 0,
  };
  const effectiveChurnData: ScopeChurnData = isFiltered
    ? {
        baselineCommitted: subsetTotals.baselinePts,
        addedPoints: subsetTotals.addedPts,
        droppedPoints: subsetTotals.droppedPts,
        finalDelivered: subsetTotals.deliveredPts,
      }
    : baseChurn;

  const effectiveSimVelocities = React.useMemo(() => {
    if (!isFiltered) return simulationVelocities;
    return alignFilteredHistoricalVelocities(filteredProjects);
  }, [isFiltered, simulationVelocities, filteredProjects]);

  const effectiveMonteCarlo = React.useMemo(() => {
    if (!isFiltered) return monteCarlo;
    const hasPositiveVelocity = effectiveSimVelocities.some((v) => v > 0);
    if (subsetTotals.remainingPts > 0 && hasPositiveVelocity) {
      return runMonteCarloSimulation({
        remainingStoryPoints: subsetTotals.remainingPts,
        historicalVelocities: effectiveSimVelocities,
        iterations: 1000,
        sprintLengthDays: 14,
        startDate: forecastStartDate,
      });
    }
    return null;
  }, [isFiltered, monteCarlo, subsetTotals.remainingPts, effectiveSimVelocities, forecastStartDate]);

  return (
    <div className="space-y-6" data-testid="sprint-analytics-view">
      {isPortfolio && (
        <AnalyticsMetricFilters value={stabilityFilter} onChange={setStabilityFilter} />
      )}

      {/* KPI Metric Cards */}
      <section aria-label="Sprint Key Performance Indicators">
        <KpiMetricCards
          metrics={
            promotedWindow
              ? {
                  ...effectiveMetrics,
                  isSubWindow: true,
                  windowStartDate: promotedWindow.startDate,
                  windowEndDate: promotedWindow.endDate,
                }
              : effectiveMetrics
          }
          isLoading={false}
        />
      </section>

      {isPortfolio && failedProjects.length > 0 && (
        <div
          role="alert"
          className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-300"
          data-testid="portfolio-partial-warning"
        >
          Incomplete data: totals exclude {failedProjects.length} project{failedProjects.length === 1 ? '' : 's'} that failed to load (
          {failedProjects.map((p) => p.projectName).join(', ')}).
        </div>
      )}

      {isPortfolio && tenantSlug && (
        <PortfolioHealthMatrix
          tenantSlug={tenantSlug}
          projects={filteredProjects}
          sprintId={selectedSprintId}
        />
      )}

      {/* Analytics Visualizations Grid */}
      <section className={`grid grid-cols-1 gap-6 ${isPortfolio ? '' : 'lg:grid-cols-2'}`}>
        {/* Burndown Slot (project-scoped snapshots; not available for portfolio rollups) */}
        {!isPortfolio && (
          <div className="w-full">
            <BurndownChart
              data={burndownData}
              isLoading={false}
              sprintStartDate={sprintStartDate}
              sprintEndDate={sprintEndDate}
              today={forecastStartDate}
              onApplyWindowToPage={handleApplyWindowToPage}
            />
          </div>
        )}

        {/* Scope Churn Waterfall Slot */}
        <div className="w-full">
          <ScopeChurnWaterfall data={effectiveChurnData} isLoading={false} />
        </div>
      </section>

      {/* Cumulative Flow Diagram Slot (project-scoped; hidden for portfolio rollups) */}
      {!isPortfolio && (
        <section className="w-full">
          <CumulativeFlowChart
            data={cfdData}
            projectData={cfdProjectData}
            sprintMembershipMode={cfdMembershipMode}
            sprintName={sprintName || selectedSprintId}
            isLoading={isCfdLoading && (!cfdData || cfdData.length === 0)}
            isValidating={isValidating || isRefreshing || isCfdLoading}
            error={cfdError}
            sprintStartDate={sprintStartDate}
            sprintEndDate={sprintEndDate}
            today={forecastStartDate}
            onApplyWindowToPage={handleApplyWindowToPage}
          />
        </section>
      )}

      {/* Monte Carlo Release Forecasting */}
      <MonteCarloSimulator
        simulation={effectiveMonteCarlo}
        isLoading={false}
        projectId={projectSlug}
        sprintId={selectedSprintId}
        remainingStoryPoints={effectiveMetrics.remainingPoints}
        historicalVelocities={effectiveSimVelocities}
        startDate={forecastStartDate}
        sprintLengthDays={14}
      />
    </div>
  );
}

export function SprintAnalyticsView({
  isLoading = false,
  isValidating = false,
  isRefreshing = false,
  isCfdLoading = false,
  cfdError = null,
  kpiMetrics,
  burndownData = [],
  churnData,
  cfdData = [],
  cfdProjectData = [],
  cfdMembershipMode = null,
  monteCarlo = null,
  projectSlug,
  tenantSlug,
  projectsTelemetry = [],
  failedProjects = [],
  selectedSprintId,
  sprintName,
  simulationVelocities = [],
  forecastStartDate,
  isCustomDateRange = false,
  startDate,
  endDate,
  sprintStartDate = null,
  sprintEndDate = null,
  onApplyWindowToPage,
  onChangeStartDate,
  onChangeEndDate,
}: SprintAnalyticsViewProps) {
  if (isLoading) {
    return <AnalyticsDashboardSkeleton />;
  }

  return (
    <Suspense fallback={<AnalyticsDashboardSkeleton />}>
      <SprintAnalyticsViewContent
        isValidating={isValidating}
        isRefreshing={isRefreshing}
        isCfdLoading={isCfdLoading}
        cfdError={cfdError}
        kpiMetrics={kpiMetrics}
        burndownData={burndownData}
        churnData={churnData}
        cfdData={cfdData}
        cfdProjectData={cfdProjectData}
        cfdMembershipMode={cfdMembershipMode}
        monteCarlo={monteCarlo}
        projectSlug={projectSlug}
        tenantSlug={tenantSlug}
        projectsTelemetry={projectsTelemetry}
        failedProjects={failedProjects}
        selectedSprintId={selectedSprintId}
        sprintName={sprintName}
        simulationVelocities={simulationVelocities}
        forecastStartDate={forecastStartDate}
        isCustomDateRange={isCustomDateRange}
        startDate={startDate}
        endDate={endDate}
        sprintStartDate={sprintStartDate}
        sprintEndDate={sprintEndDate}
        onApplyWindowToPage={onApplyWindowToPage}
        onChangeStartDate={onChangeStartDate}
        onChangeEndDate={onChangeEndDate}
      />
    </Suspense>
  );
}

export default SprintAnalyticsView;
