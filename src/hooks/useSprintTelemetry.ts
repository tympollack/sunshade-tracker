'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import { KpiMetrics } from '@/components/analytics/KpiMetricCards';
import { BurndownDataPoint } from '@/components/analytics/BurndownChart';
import { ScopeChurnData } from '@/components/analytics/ScopeChurnWaterfall';
import type { CfdDataPoint, CfdSprintMembershipMode } from '@/lib/analytics/flow-diagnostics';
import { MonteCarloSimulationResult, runMonteCarloSimulation } from '@/lib/analytics/monte-carlo';
import { ProjectTelemetry, PortfolioFailedProject, alignFilteredHistoricalVelocities } from '@/lib/analytics/portfolio-aggregator';
import { calculateRollingVelocity, calculateSayDoRatio, calculateSprintVolatility } from '@/lib/analytics/velocity-forecaster';

export interface UseSprintTelemetryOptions {
  tenantSlug: string;
  projectSlug: string;
  selectedSprintId?: string;
  startDate: string;
  endDate: string;
  isSprintDiscoveryPending?: boolean;
}

export interface UseSprintTelemetryResult {
  isLoading: boolean;
  isRefreshing: boolean;
  isValidating: boolean;
  isCfdLoading: boolean;
  cfdError: string | null;
  kpiMetrics: KpiMetrics;
  projectsTelemetry: ProjectTelemetry[];
  failedProjects: PortfolioFailedProject[];
  burndownData: BurndownDataPoint[];
  churnData: ScopeChurnData;
  cfdData: CfdDataPoint[];
  cfdProjectData: CfdDataPoint[];
  cfdMembershipMode: CfdSprintMembershipMode | null;
  monteCarlo: MonteCarloSimulationResult | null;
  simulationVelocities: number[];
  forecastStartDate: string;
  refetch: () => Promise<void>;
}

export function useSprintTelemetry({
  tenantSlug,
  projectSlug,
  selectedSprintId = '',
  startDate,
  endDate,
  isSprintDiscoveryPending = false,
}: UseSprintTelemetryOptions): UseSprintTelemetryResult {
  const [telemetryLoaded, setTelemetryLoaded] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);

  // When project or tenant changes, reset loaded state to ensure skeleton shows
  useEffect(() => {
    setTelemetryLoaded(false);
  }, [tenantSlug, projectSlug]);

  const isLoading = isSprintDiscoveryPending || !telemetryLoaded;

  // Pure initial states with zero fake numbers
  const [kpiMetrics, setKpiMetrics] = useState<KpiMetrics>({
    rollingVelocity: 0,
    sayDoRatio: 0,
    scopeVolatility: 0,
    remainingPoints: 0,
  });
  const [projectsTelemetry, setProjectsTelemetry] = useState<ProjectTelemetry[]>([]);
  const [failedProjects, setFailedProjects] = useState<PortfolioFailedProject[]>([]);
  const [simulationVelocities, setSimulationVelocities] = useState<number[]>([]);
  const [burndownData, setBurndownData] = useState<BurndownDataPoint[]>([]);
  const [churnData, setChurnData] = useState<ScopeChurnData>({
    baselineCommitted: 0,
    addedPoints: 0,
    droppedPoints: 0,
    finalDelivered: 0,
  });
  const [cfdData, setCfdData] = useState<CfdDataPoint[]>([]);
  const [cfdProjectData, setCfdProjectData] = useState<CfdDataPoint[]>([]);
  const [cfdMembershipMode, setCfdMembershipMode] = useState<CfdSprintMembershipMode | null>(null);
  const [isCfdLoading, setIsCfdLoading] = useState(false);
  const [cfdError, setCfdError] = useState<string | null>(null);
  const [monteCarlo, setMonteCarlo] = useState<MonteCarloSimulationResult | null>(null);

  const forecastStartDate = useMemo(() => new Date().toISOString().split('T')[0], []);

  const fetchTelemetry = useCallback(async () => {
    if (isSprintDiscoveryPending) {
      return;
    }

    setIsRefreshing(true);
    try {
      // 1. Fetch Sprint Health & Metrics (propagating custom date bounds)
      const sprintQuery = selectedSprintId ? `&sprint_id=${encodeURIComponent(selectedSprintId)}` : '';
      const dateParams = `&startDate=${encodeURIComponent(startDate)}&endDate=${encodeURIComponent(endDate)}`;
      const sprintRes = await fetch(
        `/api/v1/sprints/analytics?tenant_slug=${encodeURIComponent(tenantSlug)}&project_slug=${encodeURIComponent(projectSlug)}${sprintQuery}${dateParams}`
      );

      let committedPts = 0;
      let deliveredPts = 0;
      let projectCompletedPts: number | undefined;
      let projectTotalPts: number | undefined;
      let remainingPts = 0;
      let addedPts = 0;
      let droppedPts = 0;
      let historicalVelocities: number[] = [];
      let reportedRollingVelocity: number | undefined;
      let reportedSayDo: number | undefined;
      let reportedVolatility: number | undefined;
      let isSubWindow = false;
      let windowStartDate: string | undefined;
      let windowEndDate: string | undefined;
      let periodStartingScope: number | undefined;
      let periodAddedPoints: number | undefined;
      let periodDroppedPoints: number | undefined;
      let periodDeliveredPoints: number | undefined;
      let periodVolatilityPct: number | undefined;
      let periodDailyVelocity: number | undefined;
      let baselineScopeVolatility: number | undefined;
      let baselineSayDoRatio: number | undefined;

      if (sprintRes.ok) {
        const sprintData = await sprintRes.json();
        committedPts = sprintData.committedPoints ?? sprintData.committed_points ?? 0;
        deliveredPts = sprintData.completedPoints ?? sprintData.completed_points ?? 0;
        const rawProjectCompleted =
          sprintData.projectCompletedPoints ?? sprintData.project_completed_points;
        if (typeof rawProjectCompleted === 'number') {
          projectCompletedPts = rawProjectCompleted;
        }
        const rawProjectTotal = sprintData.projectTotalPoints ?? sprintData.project_total_points;
        if (typeof rawProjectTotal === 'number') {
          projectTotalPts = rawProjectTotal;
        }
        remainingPts = sprintData.remainingPoints ?? sprintData.remaining_points ?? 0;
        addedPts = sprintData.pointsAddedMidSprint ?? sprintData.churn_added_points ?? 0;
        droppedPts = sprintData.churn_dropped_points ?? sprintData.pointsDroppedMidSprint ?? 0;

        if (typeof sprintData.rollingVelocity === 'number') {
          reportedRollingVelocity = sprintData.rollingVelocity;
        } else if (typeof sprintData.rolling_velocity === 'number') {
          reportedRollingVelocity = sprintData.rolling_velocity;
        }

        if (typeof sprintData.commitmentReliabilityPercent === 'number') {
          reportedSayDo = sprintData.commitmentReliabilityPercent;
        }

        if (typeof sprintData.scopeCreepPercent === 'number') {
          reportedVolatility = sprintData.scopeCreepPercent;
        }

        if (typeof sprintData.isSubWindow === 'boolean') {
          isSubWindow = sprintData.isSubWindow;
        }
        windowStartDate = sprintData.windowStartDate || startDate;
        windowEndDate = sprintData.windowEndDate || endDate;
        if (typeof (sprintData.periodStartingScope ?? sprintData.period_starting_scope) === 'number') {
          periodStartingScope = sprintData.periodStartingScope ?? sprintData.period_starting_scope;
        }
        if (typeof (sprintData.periodAddedPoints ?? sprintData.period_added_points) === 'number') {
          periodAddedPoints = sprintData.periodAddedPoints ?? sprintData.period_added_points;
        }
        if (typeof (sprintData.periodDroppedPoints ?? sprintData.period_dropped_points) === 'number') {
          periodDroppedPoints = sprintData.periodDroppedPoints ?? sprintData.period_dropped_points;
        }
        if (typeof (sprintData.periodDeliveredPoints ?? sprintData.period_delivered_points) === 'number') {
          periodDeliveredPoints = sprintData.periodDeliveredPoints ?? sprintData.period_delivered_points;
        }
        if (typeof (sprintData.periodVolatilityPct ?? sprintData.period_volatility_pct) === 'number') {
          periodVolatilityPct = sprintData.periodVolatilityPct ?? sprintData.period_volatility_pct;
        }
        if (typeof (sprintData.periodDailyVelocity ?? sprintData.period_daily_velocity) === 'number') {
          periodDailyVelocity = sprintData.periodDailyVelocity ?? sprintData.period_daily_velocity;
        }
        if (typeof sprintData.baselineScopeCreepPercent === 'number') {
          baselineScopeVolatility = sprintData.baselineScopeCreepPercent;
        }
        if (typeof sprintData.baselineCommitmentReliabilityPercent === 'number') {
          baselineSayDoRatio = sprintData.baselineCommitmentReliabilityPercent;
        }

        setProjectsTelemetry(Array.isArray(sprintData.projects_telemetry) ? sprintData.projects_telemetry : []);
        setFailedProjects(Array.isArray(sprintData.failedProjects) ? sprintData.failedProjects : []);

        const histList = sprintData.historicalSprints || sprintData.historical_sprints;
        if (Array.isArray(histList) && histList.length > 0) {
          historicalVelocities = histList.map(
            (h: any) => h.completed_points ?? h.completedPoints ?? 0
          );
        } else if (Array.isArray(sprintData.projects_telemetry) && sprintData.projects_telemetry.length > 0) {
          historicalVelocities = alignFilteredHistoricalVelocities(sprintData.projects_telemetry);
        }
      }

      // Compute pure metrics with fallback to utility engines
      const rollingVelocity =
        reportedRollingVelocity !== undefined
          ? reportedRollingVelocity
          : calculateRollingVelocity(historicalVelocities);
      const sayDo =
        reportedSayDo !== undefined
          ? reportedSayDo
          : calculateSayDoRatio(committedPts, deliveredPts);
      const volatility =
        reportedVolatility !== undefined
          ? reportedVolatility
          : calculateSprintVolatility(committedPts, addedPts, droppedPts);

      setKpiMetrics({
        rollingVelocity,
        sayDoRatio: sayDo,
        scopeVolatility: isSubWindow && typeof periodVolatilityPct === 'number' ? periodVolatilityPct : volatility,
        remainingPoints: remainingPts,
        committedPoints: committedPts,
        deliveredPoints: deliveredPts,
        ...(projectCompletedPts !== undefined ? { projectCompletedPoints: projectCompletedPts } : {}),
        ...(projectTotalPts !== undefined ? { projectTotalPoints: projectTotalPts } : {}),
        isSubWindow,
        windowStartDate,
        windowEndDate,
        periodStartingScope,
        periodAddedPoints,
        periodDroppedPoints,
        periodDeliveredPoints,
        periodVolatilityPct,
        periodDailyVelocity,
        baselineScopeVolatility: baselineScopeVolatility ?? volatility,
        baselineSayDoRatio: baselineSayDoRatio ?? sayDo,
      });

      setChurnData({
        baselineCommitted: isSubWindow && typeof periodStartingScope === 'number' ? periodStartingScope : committedPts,
        addedPoints: isSubWindow && typeof periodAddedPoints === 'number' ? periodAddedPoints : addedPts,
        droppedPoints: isSubWindow && typeof periodDroppedPoints === 'number' ? periodDroppedPoints : droppedPts,
        finalDelivered: isSubWindow && typeof periodDeliveredPoints === 'number' ? periodDeliveredPoints : deliveredPts,
        ...(projectCompletedPts !== undefined ? { projectCompletedPoints: projectCompletedPts } : {}),
      });

      // Snapshot and CFD endpoints are project-scoped; the virtual all/portfolio slug has no such data
      const isPortfolioView = projectSlug === 'all' || projectSlug === 'portfolio';

      // 2. Fetch Burndown Snapshots for selected sprint
      if (!isPortfolioView && selectedSprintId) {
        const snapRes = await fetch(
          `/api/v1/projects/${encodeURIComponent(projectSlug)}/analytics/snapshots?sprint_id=${encodeURIComponent(
            selectedSprintId
          )}&tenant_slug=${encodeURIComponent(tenantSlug)}${dateParams}`
        );
        if (snapRes.ok) {
          const snapJson = await snapRes.json();
          if (Array.isArray(snapJson.burndownData)) {
            setBurndownData(
              snapJson.burndownData.filter((b: any) => {
                if (!b.date) return true;
                return b.date >= startDate && b.date <= endDate;
              })
            );
          } else {
            setBurndownData([]);
          }
        } else {
          setBurndownData([]);
        }
      } else {
        setBurndownData([]);
      }

      // 3. Fetch CFD series (scoped to selected sprint by default, preserving project-wide series)
      setIsCfdLoading(true);
      setCfdError(null);
      try {
        const cfdSprintParam = selectedSprintId
          ? `&sprint_id=${encodeURIComponent(selectedSprintId)}`
          : '';
        // When a sprint window extends past 120 days into the future, cap the initial CFD fetch at today
        // so Sprint-to-Date renders cleanly without exceeding the server's 120-day window limit.
        const startMs = new Date(`${startDate}T00:00:00.000Z`).getTime();
        const endMs = new Date(`${endDate}T23:59:59.999Z`).getTime();
        const requestedDays =
          !isNaN(startMs) && !isNaN(endMs)
            ? Math.ceil((endMs - startMs) / (1000 * 60 * 60 * 24))
            : 0;
        const cfdEndDate =
          requestedDays > 120 && endDate > forecastStartDate && startDate <= forecastStartDate
            ? forecastStartDate
            : endDate;
        const cfdRes = isPortfolioView
          ? null
          : await fetch(
              `/api/v1/projects/${encodeURIComponent(projectSlug)}/analytics/cfd?startDate=${encodeURIComponent(startDate)}&endDate=${encodeURIComponent(cfdEndDate)}&tenant_slug=${encodeURIComponent(tenantSlug)}${cfdSprintParam}`
            );
        if (!cfdRes) {
          setCfdData([]);
          setCfdProjectData([]);
          setCfdMembershipMode(null);
        } else if (cfdRes.ok) {
          const cfdJson = await cfdRes.json();
          if (Array.isArray(cfdJson.series)) {
            setCfdData(cfdJson.series);
          } else {
            setCfdData([]);
          }
          if (Array.isArray(cfdJson.project_series)) {
            setCfdProjectData(cfdJson.project_series);
          } else {
            setCfdProjectData([]);
          }
          setCfdMembershipMode(
            cfdJson.sprint_membership_mode === 'event_reconstructed' ||
              cfdJson.sprint_membership_mode === 'current_membership'
              ? cfdJson.sprint_membership_mode
              : null
          );
        } else {
          const errData = await cfdRes.json().catch(() => ({}));
          setCfdError(errData.error || `Failed to fetch CFD telemetry (${cfdRes.status})`);
        }
      } catch (err: any) {
        setCfdError(err.message || 'Network error fetching CFD telemetry');
      } finally {
        setIsCfdLoading(false);
      }

      // 4. Run Monte Carlo simulation for milestone projection (zero fake data fallback)
      const simVelocities =
        historicalVelocities.length > 0
          ? historicalVelocities
          : rollingVelocity > 0
          ? [rollingVelocity]
          : [];
      setSimulationVelocities(simVelocities);

      const hasPositiveVelocity = simVelocities.some((v) => v > 0);

      if (remainingPts > 0 && hasPositiveVelocity) {
        const simulation = runMonteCarloSimulation({
          remainingStoryPoints: remainingPts,
          historicalVelocities: simVelocities,
          iterations: 1000,
          sprintLengthDays: 14,
          startDate: forecastStartDate,
        });
        setMonteCarlo(simulation);
      } else {
        setMonteCarlo(null);
      }
    } catch (err) {
      console.error('[Analytics] Error loading telemetry:', err);
    } finally {
      setTelemetryLoaded(true);
      setIsRefreshing(false);
    }
  }, [tenantSlug, projectSlug, selectedSprintId, startDate, endDate, forecastStartDate, isSprintDiscoveryPending]);

  useEffect(() => {
    if (!isSprintDiscoveryPending) {
      fetchTelemetry();
    }
  }, [fetchTelemetry, isSprintDiscoveryPending]);

  return {
    isLoading,
    isRefreshing,
    isValidating: isRefreshing,
    isCfdLoading,
    cfdError,
    kpiMetrics,
    projectsTelemetry,
    failedProjects,
    burndownData,
    churnData,
    cfdData,
    cfdProjectData,
    cfdMembershipMode,
    monteCarlo,
    simulationVelocities,
    forecastStartDate,
    refetch: fetchTelemetry,
  };
}

export default useSprintTelemetry;
