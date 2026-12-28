'use client';

import React from 'react';
import {
  Calendar,
  List,
  FolderTree,
  Maximize2,
  Minimize2,
  EyeOff,
  Eye,
  Settings2,
  ChevronDown,
  ChevronRight,
  CheckSquare,
  Square,
  Clock,
  Sparkles,
} from 'lucide-react';
import { WorkItem, WorkItemNode, ProjectSettings, StatusDefinition, HierarchyLevel, SprintDefinition, getWorkMetricConfig } from '@/types/tracker';
import type { AssistantTriggerContext } from '@/lib/assistant/types';
import { FilterMultiSelect, FilterOption } from '@/components/FilterMultiSelect';
import { PointModeSwitcher } from '@/components/PointModeSwitcher';
import { RowColumnsPicker } from '@/components/common/RowColumnsPicker';
import { RowColumnHeader } from '@/components/common/RowColumnHeader';
import { useRowColumns } from '@/hooks/useRowColumns';
import { useAutoCollapsedTreeNodes } from '@/hooks/useAutoCollapseState';
import {
  SPRINT_TREE_COLLAPSE_STORAGE_PREFIX,
  buildCollapseStorageKey,
  flattenVisibleTreeNodes,
} from '@/lib/tree-collapse';
import { SprintProgressBar } from '@/components/sprint/SprintProgressBar';
import { ProjectGroupDivider } from '@/components/sprint/ProjectGroupDivider';
import { isProjectSort } from '@/lib/utils/sortUtils';
import { SprintItemRow } from '@/components/SprintItemRow';
import { buildTree, getDescendantIds } from '@/lib/tree';
import { SchemaDeviation } from '@/lib/schema-deviation';
import {
  formatSprintDateRange,
  getSprintStatusBadge,
  getEffectiveSprintStatus,
  getSprintDateRangeValues,
  isItemImmutableDueToCompletedSprint,
  calculateSprintLeafPoints,
  calculateSprintMacroPoints,
  getCompletedStatusSet,
  isItemCompleted,
  isItemCompletedInSettings,
  getItemWorkMetric,
  doesItemBelongToSprintLane,
} from '@/lib/sprint-utils';
import { getItemProjectSettings } from '@/lib/portfolio-merge';

export interface SprintViewContainerProps {
  items: WorkItem[];
  projectSettings: ProjectSettings;
  isReadOnly: boolean;
  loading?: boolean;
  isLoadingSession?: boolean;
  isLoadingSchema?: boolean;
  isLoadingItems?: boolean;
  isHydrated?: boolean;
  pointMode: 'macro' | 'granular';
  handlePointModeChange: (mode: 'macro' | 'granular') => void;
  sprintViewMode: 'flat' | 'tree';
  setSprintViewMode: (mode: 'flat' | 'tree') => void;
  handleToggleCollapseAllSprints: () => void;
  collapsedSprints: Set<string>;
  toggleSprintCollapse: (sprint: string) => void;
  handleToggleHideCompletedSprints: () => void;
  hideCompletedSprints: boolean;
  hiddenCompletedSprintsCount: number;
  statusFilterOptions: FilterOption[];
  effectiveSprintStatuses: string[];
  setSprintSelectedStatuses: (val: string[] | null) => void;
  levelFilterOptions: FilterOption[];
  effectiveSprintLevels: string[];
  setSprintSelectedLevels: (val: string[] | null) => void;
  sprintSortBy: string;
  setSprintSortBy: (val: string) => void;
  setIsManageSprintsOpen: (open: boolean) => void;
  visibleSprints: string[];
  availableSprints: string[];
  filterSprintItems: (items: WorkItem[]) => WorkItem[];
  sprintComparator: (a: WorkItem, b: WorkItem) => number;
  selectedItemIds: Set<string>;
  handleToggleSelectItem: (id: string, e: React.MouseEvent, pool?: WorkItem[], isTreeRow?: boolean) => void;
  handleSelectAllInPool: (pool: WorkItem[]) => void;
  activeSprintPopover: string | null;
  setActiveSprintPopover: (sprint: string | null) => void;
  setEditingItem: (item: WorkItem) => void;
  getItemHierarchy: (item: WorkItem) => HierarchyLevel[];
  getItemStatuses: (item: WorkItem) => StatusDefinition[];
  deviations: SchemaDeviation[];
  setFocusedDeviationId: (id: string | null) => void;
  setIsReconciliationModalOpen: (open: boolean) => void;
  isAllProjects: boolean;
  allProjects: { id: string; slug: string; name: string; settings?: ProjectSettings }[];
  handleUpdateStatus: (itemId: string, newStatus: string) => Promise<void> | void;
  handleUpdateAssignee?: (itemId: string, newAssignee: string | null) => Promise<void> | void;
  handleUpdateItemSprint: (itemId: string, sprintName: string | null) => Promise<boolean | void> | void;
  members?: Array<{ id: string; name: string }>;
  availableSprintDefs?: SprintDefinition[];
  allSprintDefs?: SprintDefinition[];
  onLazyLoadSprint?: (sprintIdentifier: string) => Promise<void>;
  coldCount?: number;
  coldBacklogCount?: number;
  isLoadingColdArchive?: boolean;
  onLoadColdArchive?: () => Promise<void> | void;
  tenantSlug?: string;
  projectSlug?: string;
  onPlanWithGemini?: (ctx: AssistantTriggerContext) => void;
}

const UUID_SPRINT_ID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRelationalSprintDef(def: SprintDefinition): boolean {
  return Boolean(def.id && def.id !== def.name && UUID_SPRINT_ID_REGEX.test(def.id));
}

function dedupeSummarizedSprintDefs(
  defs: SprintDefinition[],
  isAllProjects = false
): SprintDefinition[] {
  const summarized = defs.filter((d) => Boolean(d.metadata?.summary));
  const projectScopedIds = new Set(
    summarized
      .filter((d) => Boolean(d.project_id) && Boolean(d.id) && d.id !== d.name)
      .map((d) => d.id as string)
  );
  const projectScopedNames = new Set(
    summarized.filter((d) => Boolean(d.project_id)).map((d) => d.name)
  );
  const byCanonicalKey = new Map<string, SprintDefinition>();
  for (const d of summarized) {
    // Drop unscoped copies (e.g. merged portfolio settings / availableSprintDefs)
    // when a project-scoped definition for the same ID or legacy name is present.
    if (isAllProjects && !d.project_id) {
      if (d.id && d.id !== d.name && projectScopedIds.has(d.id)) {
        continue;
      }
      if (!isRelationalSprintDef(d) && projectScopedNames.has(d.name)) {
        continue;
      }
    }
    // Reconcile legacy (settings) and relational (UUID) definitions of the same
    // project sprint by project + name; distinct project sprints stay separate.
    const key = isAllProjects
      ? `scope:${d.project_id || 'workspace'}:${d.name}`
      : `name:${d.name}`;
    const existing = byCanonicalKey.get(key);
    if (
      !existing ||
      (isRelationalSprintDef(d) && !isRelationalSprintDef(existing)) ||
      (isRelationalSprintDef(d) === isRelationalSprintDef(existing) &&
        !existing.project_id &&
        d.project_id)
    ) {
      byCanonicalKey.set(key, d);
    }
  }
  return Array.from(byCanonicalKey.values());
}

export function SprintViewContainer(props: SprintViewContainerProps) {
  const {
    items,
    projectSettings,
    isReadOnly,
    loading = false,
    isLoadingSession = false,
    isLoadingSchema = false,
    isLoadingItems = false,
    pointMode,
    handlePointModeChange,
    sprintViewMode,
    setSprintViewMode,
    handleToggleCollapseAllSprints,
    collapsedSprints,
    toggleSprintCollapse,
    handleToggleHideCompletedSprints,
    hideCompletedSprints,
    hiddenCompletedSprintsCount,
    statusFilterOptions,
    effectiveSprintStatuses,
    setSprintSelectedStatuses,
    levelFilterOptions,
    effectiveSprintLevels,
    setSprintSelectedLevels,
    sprintSortBy,
    setSprintSortBy,
    setIsManageSprintsOpen,
    visibleSprints,
    availableSprints,
    availableSprintDefs = [],
    allSprintDefs = [],
    filterSprintItems,
    sprintComparator,
    selectedItemIds,
    handleToggleSelectItem,
    handleSelectAllInPool,
    activeSprintPopover,
    setActiveSprintPopover,
    setEditingItem,
    getItemHierarchy,
    getItemStatuses,
    deviations,
    setFocusedDeviationId,
    setIsReconciliationModalOpen,
    isAllProjects,
    allProjects,
    handleUpdateStatus,
    handleUpdateAssignee,
    handleUpdateItemSprint,
    members = [],
    onLazyLoadSprint,
    coldCount = 0,
    coldBacklogCount = 0,
    isLoadingColdArchive = false,
    onLoadColdArchive,
    tenantSlug = 'default',
    projectSlug = 'default',
    onPlanWithGemini,
  } = props;

  const rowColumns = useRowColumns(projectSettings, 'table', projectSlug, items, tenantSlug);

  const sprintAllTreeRoots = React.useMemo(
    () => (sprintViewMode === 'tree' ? buildTree(items, null, 0, new Set(), sprintComparator) : []),
    [items, sprintViewMode, sprintComparator]
  );

  const {
    collapsedIds: collapsedSprintTreeNodes,
    toggleNode: toggleSprintTreeNode,
  } = useAutoCollapsedTreeNodes(
    buildCollapseStorageKey(SPRINT_TREE_COLLAPSE_STORAGE_PREFIX, tenantSlug, projectSlug),
    sprintAllTreeRoots,
    getItemStatuses
  );

  const [loadingSprints, setLoadingSprints] = React.useState<Set<string>>(new Set());
  const [lazyLoadedSprints, setLazyLoadedSprints] = React.useState<Set<string>>(new Set());
  const [headerHeights, setHeaderHeights] = React.useState<Map<string, number>>(() => new Map());
  const [dividerHeights, setDividerHeights] = React.useState<Map<string, number>>(() => new Map());
  const headerObserversRef = React.useRef<Map<string, ResizeObserver>>(new Map());
  const headerRefCallbacksRef = React.useRef<Map<string, (el: HTMLDivElement | null) => void>>(new Map());
  const dividerObserversRef = React.useRef<Map<string, ResizeObserver>>(new Map());
  const dividerRefCallbacksRef = React.useRef<Map<string, (el: HTMLDivElement | null) => void>>(new Map());

  React.useEffect(() => {
    return () => {
      headerObserversRef.current.forEach((obs) => obs.disconnect());
      headerObserversRef.current.clear();
      dividerObserversRef.current.forEach((obs) => obs.disconnect());
      dividerObserversRef.current.clear();
    };
  }, []);

  const getHeaderRefCallback = React.useCallback((key: string) => {
    let cb = headerRefCallbacksRef.current.get(key);
    if (!cb) {
      cb = (el: HTMLDivElement | null) => {
        const prevObs = headerObserversRef.current.get(key);
        if (prevObs) {
          prevObs.disconnect();
          headerObserversRef.current.delete(key);
        }
        if (!el) return;

        const updateHeight = () => {
          const h = Math.ceil(el.offsetHeight || el.getBoundingClientRect().height || 0);
          if (h > 0) {
            setHeaderHeights((prev) => {
              if (prev.get(key) === h) return prev;
              const next = new Map(prev);
              next.set(key, h);
              return next;
            });
          }
        };
        updateHeight();

        if (typeof ResizeObserver !== 'undefined') {
          const obs = new ResizeObserver(updateHeight);
          obs.observe(el);
          headerObserversRef.current.set(key, obs);
        }
      };
      headerRefCallbacksRef.current.set(key, cb);
    }
    return cb;
  }, []);

  const getDividerRefCallback = React.useCallback((key: string) => {
    let cb = dividerRefCallbacksRef.current.get(key);
    if (!cb) {
      cb = (el: HTMLDivElement | null) => {
        const prevObs = dividerObserversRef.current.get(key);
        if (prevObs) {
          prevObs.disconnect();
          dividerObserversRef.current.delete(key);
        }
        if (!el) return;

        const updateHeight = () => {
          const h = Math.ceil(el.offsetHeight || el.getBoundingClientRect().height || 0);
          if (h > 0) {
            setDividerHeights((prev) => {
              if (prev.get(key) === h) return prev;
              const next = new Map(prev);
              next.set(key, h);
              return next;
            });
          }
        };
        updateHeight();

        if (typeof ResizeObserver !== 'undefined') {
          const obs = new ResizeObserver(updateHeight);
          obs.observe(el);
          dividerObserversRef.current.set(key, obs);
        }
      };
      dividerRefCallbacksRef.current.set(key, cb);
    }
    return cb;
  }, []);

  const getHeaderStickyTopPx = (laneKey: string): number => {
    const measured = headerHeights.get(laneKey);
    if (measured && measured > 0) return measured;
    return laneKey === 'lane:backlog' ? 62 : 98;
  };

  const handleLazyLoadSprint = async (sprintIdentifier: string, sprintLaneName?: string) => {
    if (!onLazyLoadSprint || loadingSprints.has(sprintIdentifier)) return;
    setLoadingSprints((prev) => new Set(prev).add(sprintIdentifier));
    try {
      await onLazyLoadSprint(sprintIdentifier);
      if (sprintLaneName) {
        setLazyLoadedSprints((prev) => new Set(prev).add(sprintLaneName));
      }
    } finally {
      setLoadingSprints((prev) => {
        const next = new Set(prev);
        next.delete(sprintIdentifier);
        return next;
      });
    }
  };

  const handleToggleSprintCollapse = (name: string) => {
    const isCurrentlyCollapsed = collapsedSprints.has(name);
    toggleSprintCollapse(name);
    if (isCurrentlyCollapsed && onLazyLoadSprint) {
      const matchingDefs = allKnownSprintDefs.filter((s) => s.name === name || s.id === name);
      const def =
        matchingDefs.find((s) => getEffectiveSprintStatus(s) === 'completed') ||
        matchingDefs[0];
      const hasCompletedStatus = matchingDefs.some((s) => getEffectiveSprintStatus(s) === 'completed');
      if (hasCompletedStatus) {
        const loadedCount = items.filter((it) =>
          doesItemBelongToSprintLane({
            item: it,
            sprintName: name,
            matchingDefs,
            allKnownSprintIds,
          })
        ).length;
        const defsWithSummary = dedupeSummarizedSprintDefs(matchingDefs, isAllProjects);
        const totalTasks =
          defsWithSummary.length > 0
            ? defsWithSummary.reduce((sum, d) => sum + (d.metadata?.summary?.total_tasks || 0), 0)
            : undefined;
        const hasSummaryUnloaded = totalTasks !== undefined && loadedCount < totalTasks;
        const hasColdPotentiallyUnloaded = coldCount > 0 && !lazyLoadedSprints.has(name);
        if (hasSummaryUnloaded || loadedCount === 0 || hasColdPotentiallyUnloaded) {
          handleLazyLoadSprint(isAllProjects ? name : (def?.id || name), name);
        }
      }
    }
  };

  const allKnownSprintDefs = React.useMemo(() => {
    const currentProjectId = !isAllProjects
      ? allProjects.find((p) => p.slug === projectSlug)?.id
      : undefined;
    const combined: SprintDefinition[] = [
      ...allSprintDefs,
      ...availableSprintDefs,
    ];
    if (isAllProjects) {
      if (allProjects.length > 0) {
        for (const proj of allProjects) {
          for (const s of proj.settings?.sprint_settings?.sprints || []) {
            combined.push({ ...s, project_id: s.project_id || proj.id });
          }
        }
      } else {
        combined.push(...(projectSettings.sprint_settings?.sprints || []));
      }
    } else {
      for (const s of projectSettings.sprint_settings?.sprints || []) {
        combined.push(currentProjectId ? { ...s, project_id: s.project_id || currentProjectId } : s);
      }
    }
    return combined;
  }, [allSprintDefs, availableSprintDefs, projectSettings.sprint_settings?.sprints, isAllProjects, allProjects, projectSlug]);

  const allKnownSprintIds = React.useMemo(() => {
    const ids = new Set<string>();
    for (const def of allKnownSprintDefs) {
      if (def?.id) ids.add(def.id);
    }
    return ids;
  }, [allKnownSprintDefs]);

  const workMetric = getWorkMetricConfig(projectSettings);

  const completionSet = getCompletedStatusSet(projectSettings?.statuses);

  const showProjectGroups = isAllProjects && isProjectSort(sprintSortBy);

  const renderSprintTreeBranch = (
    node: WorkItemNode,
    poolItems: WorkItem[],
    currentSprintName: string,
    laneKey: string,
    depth = 0
  ): React.ReactNode => {
    const childCount = (node.children || []).length;
    const getSubtreePoints = (n: WorkItemNode): number => {
      const children = n.children || [];
      if (children.length === 0) {
        return getItemWorkMetric(n, projectSettings);
      }
      let sum = 0;
      for (const c of children) {
        sum += getSubtreePoints(c);
      }
      return sum;
    };
    const rollupPoints = childCount > 0 ? getSubtreePoints(node) : 0;
    const canEvalHydrated = !loading && !isLoadingSchema && !isLoadingItems;
    const isImmutable =
      (!isLoadingSession && isReadOnly) ||
      (canEvalHydrated &&
        isItemImmutableDueToCompletedSprint(node, projectSettings, availableSprintDefs));
    const descendantIds = getDescendantIds(items, node.id);
    const selectedDescendantsCount = descendantIds.filter((id) => selectedItemIds.has(id)).length;
    const isNodeSelected = selectedItemIds.has(node.id);
    const isNodeIndeterminate = !isNodeSelected && selectedDescendantsCount > 0;
    const isNodeCollapsed = collapsedSprintTreeNodes.has(node.id);
    const isStickyRootEpic = depth === 0 && childCount > 0 && !isNodeCollapsed;
    const stickyHeaderClass = isStickyRootEpic
      ? 'md:sticky md:z-10 md:bg-slate-900/95 md:backdrop-blur-md border-b border-slate-800/80'
      : undefined;
    const dividerKey = `${laneKey}::proj:${node.project_id || 'none'}`;
    const groupDividerHeight = showProjectGroups ? (dividerHeights.get(dividerKey) ?? 30) : 0;
    const epicStickyTopPx = getHeaderStickyTopPx(laneKey) + groupDividerHeight;

    const branchContent = (
      <>
        <SprintItemRow
          item={node}
          depth={depth}
          isSelected={isNodeSelected}
          isIndeterminate={isNodeIndeterminate}
          onToggleSelect={(id, e) => handleToggleSelectItem(id, e, poolItems, true)}
          isImmutable={isImmutable}
          onEditItem={setEditingItem}
          getItemHierarchy={getItemHierarchy}
          getItemStatuses={getItemStatuses}
          deviations={canEvalHydrated ? deviations : []}
          onOpenReconciliation={(dev) => {
            setFocusedDeviationId(dev?.id || null);
            setIsReconciliationModalOpen(true);
          }}
          isAllProjects={isAllProjects}
          allProjects={allProjects}
          projectSettings={projectSettings}
          onUpdateStatus={handleUpdateStatus}
          onUpdateAssignee={handleUpdateAssignee}
          onUpdateSprint={(id, sp) => handleUpdateItemSprint(id, sp)}
          members={members}
          availableSprints={availableSprints}
          currentSprintName={currentSprintName}
          isTreeMode={true}
          childCount={childCount}
          rollupPoints={rollupPoints}
          pointMode={pointMode}
          visibleColumns={rowColumns.effectiveColumns}
          isCollapsed={isNodeCollapsed}
          onToggleCollapse={toggleSprintTreeNode}
          stickyHeaderClass={stickyHeaderClass}
          stickyStyle={isStickyRootEpic ? { top: `${epicStickyTopPx}px` } : undefined}
        />
        {!isNodeCollapsed &&
          (node.children || []).map((child) =>
            renderSprintTreeBranch(child, poolItems, currentSprintName, laneKey, depth + 1)
          )}
      </>
    );

    if (depth === 0) {
      return (
        <div
          key={node.id}
          className="divide-y divide-slate-800/50"
          data-testid={`sprint-tree-branch-${node.id}`}
        >
          {branchContent}
        </div>
      );
    }

    return <React.Fragment key={node.id}>{branchContent}</React.Fragment>;
  };

  // Renders a project boundary divider when the project changes between adjacent rows
  const renderProjectDivider = (
    current: WorkItem,
    previous: WorkItem | undefined,
    pool: WorkItem[],
    scopeLabel = 'in sprint',
    laneKey = 'lane:backlog'
  ): React.ReactNode => {
    if (!showProjectGroups) return null;
    if (previous && previous.project_id === current.project_id) return null;
    const projectItems = pool.filter((it) => it.project_id === current.project_id);
    const project = allProjects.find((p) => p.id === current.project_id);
    // Use the project's own work metric (merged portfolio settings drop it when projects disagree)
    const settings = project?.settings ?? projectSettings;
    const points =
      pointMode === 'macro'
        ? calculateSprintMacroPoints(projectItems, settings)
        : calculateSprintLeafPoints(projectItems, settings);
    const dividerKey = `${laneKey}::proj:${current.project_id || 'none'}`;
    return (
      <ProjectGroupDivider
        projectId={current.project_id}
        projectName={project?.name || ''}
        points={points}
        unitLabel={getWorkMetricConfig(settings).unit_label || 'pts'}
        scopeLabel={scopeLabel}
        topOffsetPx={getHeaderStickyTopPx(laneKey)}
        innerRef={getDividerRefCallback(dividerKey)}
      />
    );
  };

  return (
    <div className="space-y-6">
      {/* Header & Overview */}
      <div className="p-6 rounded-xl bg-slate-900/40 border border-slate-800/80 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center space-x-2">
            <Calendar className="w-5 h-5 text-emerald-400" />
            <h3 className="text-lg font-semibold text-white">Sprint &amp; Story Planning</h3>
          </div>
          <p className="text-xs text-slate-400 mt-1">
            Manage sprint allocations, story points, and sprint backlogs across your projects. Configured in project settings.
          </p>
        </div>

        <div className="flex items-center flex-wrap gap-3">
          {/* Flat vs Hierarchy Mode Toggle */}
          <div className="flex items-center bg-slate-950 border border-slate-800 rounded-lg p-0.5">
            <button
              type="button"
              onClick={() => setSprintViewMode('flat')}
              className={`flex items-center space-x-1 px-2.5 py-1 rounded text-xs font-medium transition-colors ${
                sprintViewMode === 'flat'
                  ? 'bg-slate-800 text-white shadow-xs'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
              data-testid="sprint-view-mode-flat"
            >
              <List className="w-3.5 h-3.5" />
              <span>Flat</span>
            </button>
            <button
              type="button"
              onClick={() => setSprintViewMode('tree')}
              className={`flex items-center space-x-1 px-2.5 py-1 rounded text-xs font-medium transition-colors ${
                sprintViewMode === 'tree'
                  ? 'bg-slate-800 text-white shadow-xs'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
              data-testid="sprint-view-mode-tree"
            >
              <FolderTree className="w-3.5 h-3.5" />
              <span>Hierarchy</span>
            </button>
          </div>

          {/* Expand / Collapse All Toggle */}
          <button
            type="button"
            onClick={handleToggleCollapseAllSprints}
            className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 hover:border-slate-700 text-xs text-slate-300 hover:text-white transition-colors flex items-center space-x-1.5 cursor-pointer"
            data-testid="sprint-toggle-all-collapse"
          >
            {visibleSprints.every((s) => collapsedSprints.has(s)) && collapsedSprints.has('__backlog__') ? (
              <>
                <Maximize2 className="w-3.5 h-3.5" />
                <span>Expand All</span>
              </>
            ) : (
              <>
                <Minimize2 className="w-3.5 h-3.5" />
                <span>Collapse All</span>
              </>
            )}
          </button>

          {/* Hide Completed Sprints Toggle */}
          <button
            type="button"
            onClick={handleToggleHideCompletedSprints}
            className={`px-3 py-1.5 rounded-lg border text-xs font-medium transition-colors flex items-center space-x-1.5 cursor-pointer ${
              hideCompletedSprints
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/20'
                : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
            }`}
            data-testid="sprint-hide-completed-toggle"
            title={hideCompletedSprints ? 'Show completed sprints' : 'Hide completed sprints'}
          >
            {hideCompletedSprints ? (
              <EyeOff className="w-3.5 h-3.5" />
            ) : (
              <Eye className="w-3.5 h-3.5" />
            )}
            <span>Hide Completed Sprints</span>
            {hideCompletedSprints && hiddenCompletedSprintsCount > 0 && (
              <span
                className="text-[10px] text-emerald-400 font-mono ml-0.5"
                data-testid="sprint-hidden-completed-count"
              >
                ({hiddenCompletedSprintsCount} completed sprint{hiddenCompletedSprintsCount === 1 ? '' : 's'} hidden)
              </span>
            )}
          </button>

          <FilterMultiSelect
            label="Status"
            options={statusFilterOptions}
            selectedIds={effectiveSprintStatuses}
            onChange={setSprintSelectedStatuses}
          />
          <FilterMultiSelect
            label="Level"
            options={levelFilterOptions}
            selectedIds={effectiveSprintLevels}
            onChange={setSprintSelectedLevels}
          />
          <div className="flex items-center space-x-1.5">
            <span className="text-xs text-slate-400">Sort:</span>
            <select
              value={sprintSortBy}
              onChange={(e) => setSprintSortBy(e.target.value)}
              className="text-xs bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1 text-slate-200 focus:outline-none focus:border-emerald-500 cursor-pointer"
              data-testid="sprint-sort-by"
            >
              <option value="order_index">Manual (Order)</option>
              <option value="points_desc">Points (High to Low)</option>
              <option value="points_asc">Points (Low to High)</option>
              <option value="title_asc">Title (A to Z)</option>
              <option value="title_desc">Title (Z to A)</option>
              {isAllProjects && (
                <>
                  <option value="project_asc">Project (A to Z)</option>
                  <option value="project_desc">Project (Z to A)</option>
                </>
              )}
            </select>
          </div>
          {((effectiveSprintStatuses.length < projectSettings.statuses.length) ||
            (effectiveSprintLevels.length < projectSettings.hierarchy.length) ||
            sprintSortBy !== 'order_index') && (
            <button
              type="button"
              onClick={() => {
                setSprintSelectedStatuses(null);
                setSprintSelectedLevels(null);
                setSprintSortBy('order_index');
              }}
              className="text-xs text-emerald-400 hover:text-emerald-300 font-medium px-2 py-1 rounded hover:bg-slate-800 transition-colors cursor-pointer"
              data-testid="sprint-reset-filters-btn"
            >
              Reset
            </button>
          )}

          {/* Plan with Gemini Trigger */}
          {onPlanWithGemini && (
            <button
              type="button"
              onClick={() => {
                const activeIds = availableSprintDefs
                  .filter((s) => s.status === 'active' || s.is_active || s.status === 'planned')
                  .map((s) => s.id || s.name)
                  .filter(Boolean);
                const scope = isAllProjects ? 'portfolio' : 'project';
                onPlanWithGemini({
                  scope,
                  mode: 'plan',
                  sprintIds: activeIds,
                  prompt:
                    scope === 'portfolio'
                      ? `Plan upcoming cycles across the portfolio (${activeIds.length > 0 ? activeIds.join(', ') : 'active/planned sprints'}). Compare open points and trailing velocity per project.`
                      : `Plan upcoming sprint capacity for ${projectSlug || 'this project'} (${activeIds.length > 0 ? activeIds.join(', ') : 'active/planned sprints'}) using trailing velocity and open backlog.`,
                });
              }}
              className="px-3 py-1.5 rounded-lg bg-emerald-950/60 hover:bg-emerald-900/70 border border-emerald-500/40 text-xs text-emerald-300 hover:text-emerald-200 transition-colors flex items-center space-x-1.5 font-medium cursor-pointer"
              data-testid="sprint-plan-gemini-btn"
              title="Plan with Gemini"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Plan with Gemini</span>
            </button>
          )}

          {/* Configure Sprints / + New Sprint Button */}
          {!isLoadingSession && !isReadOnly && (
            <button
              type="button"
              onClick={() => setIsManageSprintsOpen(true)}
              className="px-3 py-1.5 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-xs text-emerald-300 hover:text-emerald-200 transition-colors flex items-center space-x-1.5 font-medium cursor-pointer"
              data-testid="open-manage-sprints-btn"
              title="Configure Sprints / + New Sprint"
            >
              <Settings2 className="w-3.5 h-3.5" />
              <span>Configure Sprints / + New Sprint</span>
            </button>
          )}

          <div className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300 flex items-center space-x-2">
            <span className="text-slate-500">Total Items:</span>
            <span className="font-mono font-bold text-white">{items.length}</span>
          </div>
          <div className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300 flex items-center space-x-2">
            <span className="text-slate-500">Planned Sprints:</span>
            <span className="font-mono font-bold text-emerald-400">
              {visibleSprints.length}
            </span>
          </div>
          <PointModeSwitcher mode={pointMode} onChange={handlePointModeChange} />
          <RowColumnsPicker
            view="table"
            availableColumns={rowColumns.availableColumns}
            effectiveColumns={rowColumns.effectiveColumns}
            activeKeys={rowColumns.activeKeys}
            isCustomized={rowColumns.isCustomized}
            onToggleColumn={rowColumns.toggleColumn}
            onMoveColumn={rowColumns.moveColumn}
            onResetToSchema={rowColumns.resetToSchema}
          />
        </div>
      </div>

      {/* Sprint Groups */}
      {loading || isLoadingItems ? (
        <div className="space-y-4" data-testid="sprint-loading-skeleton">
          {Array.from({ length: 2 }).map((_, laneIdx) => (
            <div
              key={laneIdx}
              className="rounded-xl bg-slate-900/40 border border-slate-800/80 overflow-hidden"
            >
              <div className="p-4 border-b border-slate-800/80 flex items-center justify-between">
                <div className="h-5 w-44 rounded bg-slate-800/80 animate-pulse" />
                <div className="h-4 w-28 rounded bg-slate-800/60 animate-pulse" />
              </div>
              <div className="divide-y divide-slate-800/50 p-3 space-y-2.5">
                {Array.from({ length: 3 }).map((__, rowIdx) => (
                  <div
                    key={rowIdx}
                    className="h-10 rounded-lg bg-slate-950/80 border border-slate-800/70 animate-pulse"
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : (
      <div className="space-y-6">
        {!hideCompletedSprints && coldCount > 0 && onLoadColdArchive && (
          <div
            data-testid="sprint-cold-archive-banner"
            className="px-4 py-2.5 rounded-xl bg-slate-900/70 border border-slate-800/90 flex flex-wrap items-center justify-between gap-2 text-xs"
          >
            <span className="text-slate-400">
              {coldCount} historical completed {coldCount === 1 ? 'item is' : 'items are'} cold-archived for initial load speed.
            </span>
            <button
              type="button"
              onClick={() => onLoadColdArchive()}
              disabled={isLoadingColdArchive}
              data-testid="sprint-load-cold-archive-btn"
              className="px-3 py-1.5 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-emerald-300 font-medium transition-colors cursor-pointer disabled:opacity-50"
            >
              {isLoadingColdArchive
                ? 'Loading archived sprint items...'
                : `Load All Archived Items (${coldCount})`}
            </button>
          </div>
        )}
        {visibleSprints.length === 0 && availableSprints.length > 0 && (
          <div
            className="p-8 text-center rounded-xl border border-dashed border-slate-800 bg-slate-900/30 text-slate-400 text-sm"
            data-testid="all-sprints-hidden-banner"
          >
            All completed sprints are hidden ({hiddenCompletedSprintsCount} hidden).
          </div>
        )}
        {(visibleSprints.length === 0 ? (availableSprints.length === 0 ? ['Sprint 1'] : []) : visibleSprints).map((sprintName) => {
          const matchingDefs = allKnownSprintDefs.filter(
            (s) => s.name === sprintName || s.id === sprintName
          );
          // For shared portfolio lanes, prefer an active or non-completed definition for lane badge/status display
          const sprintDef =
            matchingDefs.find((s) => getEffectiveSprintStatus(s) === 'active') ||
            matchingDefs.find((s) => getEffectiveSprintStatus(s) !== 'completed') ||
            matchingDefs[0];
          const rawSprintItems = items.filter((it) =>
            doesItemBelongToSprintLane({
              item: it,
              sprintName,
              matchingDefs,
              allKnownSprintIds,
            })
          );
          const sprintItems = filterSprintItems(rawSprintItems);
          const isCompletedSprint =
            matchingDefs.length > 0 &&
            matchingDefs.every((d) => getEffectiveSprintStatus(d) === 'completed');
          const hasAnyCompletedDef = matchingDefs.some(
            (d) => getEffectiveSprintStatus(d) === 'completed'
          );
          const defsWithSummary = dedupeSummarizedSprintDefs(matchingDefs, isAllProjects);
          const summary =
            defsWithSummary.length === 0
              ? undefined
              : defsWithSummary.length === 1
              ? defsWithSummary[0].metadata!.summary!
              : defsWithSummary.reduce(
                  (acc, d) => {
                    const s = d.metadata!.summary!;
                    return {
                      total_tasks: acc.total_tasks + (s.total_tasks || 0),
                      completed_tasks: acc.completed_tasks + (s.completed_tasks || 0),
                      committed_points: acc.committed_points + (s.committed_points || 0),
                      committed_macro_points:
                        acc.committed_macro_points +
                        (s.committed_macro_points ?? s.committed_points ?? 0),
                      completed_points: acc.completed_points + (s.completed_points || 0),
                      velocity: acc.velocity + (s.velocity || 0),
                      closed_at: acc.closed_at || s.closed_at,
                    };
                  },
                  {
                    total_tasks: 0,
                    completed_tasks: 0,
                    committed_points: 0,
                    committed_macro_points: 0,
                    completed_points: 0,
                    velocity: 0,
                    closed_at: '',
                  }
                );
          const hasUnloadedTasks = Boolean(
            hasAnyCompletedDef &&
              ((summary && summary.total_tasks > rawSprintItems.length) ||
                (coldCount > 0 && !lazyLoadedSprints.has(sprintName)))
          );
          const isUsingFrozenSummary =
            Boolean(summary) &&
            (rawSprintItems.length === 0 ||
              (isCompletedSprint && (summary?.total_tasks || 0) > rawSprintItems.length));
          const lazyLoadTargetId = isAllProjects ? sprintName : (sprintDef?.id || sprintName);

          const leafPoints = calculateSprintLeafPoints(sprintItems, projectSettings);
          const macroPoints = calculateSprintMacroPoints(sprintItems, projectSettings);
          const calculatedPoints = pointMode === 'macro' ? macroPoints : leafPoints;
          const totalPoints = isUsingFrozenSummary && summary
            ? (pointMode === 'macro' ? (summary.committed_macro_points ?? summary.committed_points) : summary.committed_points) || 0
            : calculatedPoints;
          const displayItemsCount = isUsingFrozenSummary && summary
            ? (summary.total_tasks || 0)
            : sprintItems.length;

          // Sprint Goal Progress reflects the entire sprint scope (rawSprintItems),
          // not the filtered view subset, so unchecking Complete hides rows without
          // falsely resetting Goal: Progress to 0%.
          const completedItems = rawSprintItems.filter((it) =>
            isAllProjects
              ? isItemCompletedInSettings(
                  it.status,
                  getItemProjectSettings(it, allProjects, projectSettings, true)
                )
              : isItemCompleted(it.status, completionSet)
          );
          const progressPct = isUsingFrozenSummary && summary
            ? (summary.total_tasks > 0 ? Math.round((summary.completed_tasks / summary.total_tasks) * 100) : 100)
            : rawSprintItems.length > 0
            ? Math.round((completedItems.length / rawSprintItems.length) * 100)
            : isCompletedSprint
            ? 100
            : 0;
          const isCurrent = sprintDef?.is_current ?? (availableSprints[0] === sprintName);
          const isCollapsed = collapsedSprints.has(sprintName);
          const allSprintSelected =
            sprintItems.length > 0 && sprintItems.every((it) => selectedItemIds.has(it.id));
          const someSprintSelected =
            !allSprintSelected && sprintItems.some((it) => selectedItemIds.has(it.id));

          const sprintLaneKey = `sprint:${sprintName}`;

          return (
            <div
              key={sprintName}
              className={`rounded-xl bg-slate-900/40 border border-slate-800/80 shadow-sm relative hover:z-20 has-[[data-testid=sprint-progress-breakdown]]:!z-30 ${
                activeSprintPopover === sprintName ? '!z-30' : 'z-10'
              } ${isCollapsed ? 'rounded-xl' : ''}`}
              data-testid={`sprint-swimlane-${sprintName}`}
            >
              {/* Sprint Header */}
              <div
                ref={getHeaderRefCallback(sprintLaneKey)}
                data-testid={`sprint-swimlane-header-${sprintName}`}
                className={`p-4 bg-slate-950/95 backdrop-blur-md border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3 has-[[data-testid=sprint-progress-breakdown]]:!z-30 ${
                  activeSprintPopover === sprintName ? '!z-30' : 'z-20'
                } ${isCollapsed ? 'relative rounded-xl border-b-0' : 'sticky top-0 rounded-t-xl'}`}
              >
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={() => handleToggleSprintCollapse(sprintName)}
                    className="p-1 rounded text-slate-400 hover:text-white hover:bg-slate-800/50 transition-colors cursor-pointer shrink-0"
                    data-testid={`collapse-toggle-${sprintName}`}
                    aria-label={isCollapsed ? `Expand ${sprintName}` : `Collapse ${sprintName}`}
                  >
                    {isCollapsed ? (
                      <ChevronRight className="w-4 h-4" />
                    ) : (
                      <ChevronDown className="w-4 h-4" />
                    )}
                  </button>

                  {!isReadOnly && (
                    <button
                      type="button"
                      onClick={() => handleSelectAllInPool(sprintItems)}
                      className="p-1 text-slate-500 hover:text-white transition-colors cursor-pointer shrink-0"
                      title={allSprintSelected ? 'Deselect all in sprint' : 'Select all in sprint'}
                      aria-label={
                        allSprintSelected
                          ? `Deselect all in ${sprintName}`
                          : `Select all in ${sprintName}`
                      }
                      data-testid={`select-all-${sprintName}`}
                    >
                      {allSprintSelected ? (
                        <CheckSquare className="w-4 h-4 text-emerald-400" />
                      ) : someSprintSelected ? (
                        <div className="w-4 h-4 rounded border border-emerald-500/50 bg-emerald-950 flex items-center justify-center">
                          <span className="w-2 h-0.5 bg-emerald-400" />
                        </div>
                      ) : (
                        <Square className="w-4 h-4 text-slate-600 hover:text-slate-400" />
                      )}
                    </button>
                  )}

                  {(() => {
                    const canonicalStatus = sprintDef
                      ? getEffectiveSprintStatus(sprintDef)
                      : isCurrent
                      ? 'active'
                      : 'planned';
                    const badge = getSprintStatusBadge(canonicalStatus);
                    const { startDate, endDate } = getSprintDateRangeValues(sprintDef);
                    return (
                      <>
                        <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${badge.dotColor}`} />

                        <h4 className="text-base font-semibold text-white truncate min-w-0 max-w-full">
                          <span>{sprintName}</span>
                        </h4>

                        <span
                          data-testid={`sprint-status-badge-${sprintName}`}
                          className={`text-[10px] px-2 py-0.5 rounded-full font-medium border whitespace-nowrap shrink-0 ${badge.bg} ${badge.text} ${badge.border}`}
                        >
                          {badge.label}
                        </span>

                        {(startDate || endDate) && (
                          <span className="text-xs text-slate-400 flex items-center space-x-1 font-mono whitespace-nowrap shrink-0">
                            <Clock className="w-3 h-3 text-slate-500 shrink-0" />
                            <span>{formatSprintDateRange(startDate, endDate)}</span>
                          </span>
                        )}
                      </>
                    );
                  })()}

                  <span
                    className="text-xs px-2.5 py-0.5 rounded-full bg-slate-900 border border-slate-800 text-slate-300 font-mono font-medium flex items-center space-x-1 whitespace-nowrap shrink-0"
                    data-testid={`sprint-points-${sprintName}`}
                  >
                    <span>
                      {displayItemsCount} {displayItemsCount === 1 ? 'item' : 'items'}
                      {totalPoints > 0 ? ` · ${totalPoints} ${workMetric.unit_label || 'pts'} ${pointMode === 'macro' ? 'roadmap capacity' : 'true burn'}` : ''}
                    </span>
                    {isUsingFrozenSummary && (
                      <span className="text-[10px] text-purple-400 font-sans ml-1" data-testid={`sprint-frozen-badge-${sprintName}`}>
                        (Frozen)
                      </span>
                    )}
                  </span>
                </div>

                <div className="flex items-center shrink-0">
                  {(() => {
                    const segs = isUsingFrozenSummary && summary
                      ? [
                          {
                            id: 'completed',
                            label: 'Completed',
                            color: '#a855f7',
                            count: summary.completed_tasks,
                            pct: progressPct,
                          },
                        ]
                      : projectSettings.statuses
                          .map((st) => {
                            const normalizedStatusId = st.id.toLowerCase().trim();
                            const count = rawSprintItems.filter(
                              (it) => (it.status || '').toLowerCase().trim() === normalizedStatusId
                            ).length;
                            const pct =
                              rawSprintItems.length > 0
                                ? Math.round((count / rawSprintItems.length) * 100)
                                : 0;
                            return { id: st.id, label: st.label, color: st.color, count, pct };
                          })
                          .filter((s) => s.count > 0);

                    return (
                      <SprintProgressBar
                        progressPct={progressPct}
                        segments={segs}
                        isCompletedSprint={isCompletedSprint}
                        goal={sprintDef?.goal || undefined}
                        onOpenChange={(isOpen) =>
                          setActiveSprintPopover(isOpen ? sprintName : null)
                        }
                        completedStatusIds={completionSet}
                      />
                    );
                  })()}
                </div>
              </div>

              {!isCollapsed && (
                <div className="overflow-x-auto md:overflow-x-clip custom-scrollbar" data-testid={`sprint-body-scroll-${sprintName}`}>
                <div className="divide-y divide-slate-800/50 w-full min-w-0">
                  {sprintItems.length > 0 && (
                    <RowColumnHeader
                      columns={rowColumns.effectiveColumns}
                      actionsWidthClass="w-7"
                      gapClass="gap-2.5"
                      leftIndentPaddingClass="pl-10"
                      testId={`sprint-column-header-${sprintName}`}
                      className="sprint-column-header"
                    />
                  )}
                  {sprintItems.length === 0 ? (
                    (isUsingFrozenSummary || (hasAnyCompletedDef && coldCount > 0 && !lazyLoadedSprints.has(sprintName))) ? (
                      <div
                        className="p-6 text-center text-xs text-slate-400 flex flex-col items-center justify-center space-y-2.5"
                        data-testid={`sprint-lazy-card-${sprintName}`}
                      >
                        <span className="text-slate-400">
                          Historical sprint items are cold-partitioned for page responsiveness.
                        </span>
                        {onLazyLoadSprint && (
                          <button
                            type="button"
                            onClick={() => handleLazyLoadSprint(lazyLoadTargetId, sprintName)}
                            disabled={loadingSprints.has(lazyLoadTargetId)}
                            className="px-3 py-1.5 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-emerald-300 font-medium text-xs transition-colors cursor-pointer disabled:opacity-50 flex items-center space-x-1.5"
                            data-testid={`lazy-load-btn-${sprintName}`}
                          >
                            {loadingSprints.has(lazyLoadTargetId) ? (
                              <span>Loading items...</span>
                            ) : summary?.total_tasks ? (
                              <span>Load {summary.total_tasks} Work Items</span>
                            ) : (
                              <span>Load Archived Sprint Items</span>
                            )}
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="p-6 text-center text-xs text-slate-500 italic">
                        No stories or tasks in {sprintName}. Allocate backlog items below.
                      </div>
                    )
                  ) : sprintViewMode === 'tree' ? (
                    (() => {
                      const sprintTreeRoots = buildTree(
                        sprintItems,
                        null,
                        0,
                        new Set(),
                        sprintComparator
                      );
                      const visibleSprintPool = flattenVisibleTreeNodes(
                        sprintTreeRoots,
                        collapsedSprintTreeNodes
                      );
                      return sprintTreeRoots.map((node, idx, arr) => (
                        <React.Fragment key={node.id}>
                          {renderProjectDivider(node, arr[idx - 1], sprintItems, 'in sprint', sprintLaneKey)}
                          {renderSprintTreeBranch(node, visibleSprintPool, sprintName, sprintLaneKey)}
                        </React.Fragment>
                      ));
                    })()
                  ) : (
                    sprintItems.map((item, itemIdx) => {
                      const isImmutable =
                        (!isLoadingSession && isReadOnly) ||
                        (!loading &&
                          !isLoadingSchema &&
                          !isLoadingItems &&
                          isItemImmutableDueToCompletedSprint(item, projectSettings, availableSprintDefs));
                      return (
                        <React.Fragment key={item.id}>
                        {renderProjectDivider(item, sprintItems[itemIdx - 1], sprintItems, 'in sprint', sprintLaneKey)}
                        <SprintItemRow
                          item={item}
                          isSelected={selectedItemIds.has(item.id)}
                          onToggleSelect={(id, e) =>
                            handleToggleSelectItem(id, e, sprintItems)
                          }
                          isImmutable={isImmutable}
                          onEditItem={setEditingItem}
                          getItemHierarchy={getItemHierarchy}
                          getItemStatuses={getItemStatuses}
                          deviations={!loading && !isLoadingSchema && !isLoadingItems ? deviations : []}
                          onOpenReconciliation={(dev) => {
                            setFocusedDeviationId(dev?.id || null);
                            setIsReconciliationModalOpen(true);
                          }}
                          isAllProjects={isAllProjects}
                          allProjects={allProjects}
                          projectSettings={projectSettings}
                          onUpdateStatus={handleUpdateStatus}
                          onUpdateAssignee={handleUpdateAssignee}
                          onUpdateSprint={handleUpdateItemSprint}
                          members={members}
                          availableSprints={availableSprints}
                          currentSprintName={sprintName}
                          isTreeMode={false}
                          visibleColumns={rowColumns.effectiveColumns}
                        />
                        </React.Fragment>
                      );
                    })
                  )}
                  {hasUnloadedTasks && sprintItems.length > 0 && onLazyLoadSprint && (
                    <div
                      className="p-3.5 bg-slate-900/60 border-t border-slate-800/80 text-center text-xs text-slate-400 flex flex-wrap items-center justify-between gap-2 px-6"
                      data-testid={`sprint-partial-lazy-banner-${sprintName}`}
                    >
                      <span className="text-slate-400">
                        {summary && summary.total_tasks > rawSprintItems.length
                          ? `Showing ${sprintItems.length} active work items (${summary.total_tasks - rawSprintItems.length} completed items archived).`
                          : `Showing ${sprintItems.length} loaded items (completed items may be cold-archived).`}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleLazyLoadSprint(lazyLoadTargetId, sprintName)}
                        disabled={loadingSprints.has(lazyLoadTargetId)}
                        className="px-2.5 py-1 rounded bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-emerald-300 font-medium text-xs transition-colors cursor-pointer disabled:opacity-50 flex items-center space-x-1.5"
                        data-testid={`lazy-load-btn-${sprintName}`}
                      >
                        {loadingSprints.has(lazyLoadTargetId) ? (
                          <span>Loading items...</span>
                        ) : summary && summary.total_tasks > rawSprintItems.length ? (
                          <span>Load {summary.total_tasks - rawSprintItems.length} Archived Items</span>
                        ) : (
                          <span>Load Archived Items</span>
                        )}
                      </button>
                    </div>
                  )}
                </div>
                </div>
              )}
            </div>
          );
        })}

        {/* Unplanned Backlog Swimlane */}
        {(() => {
          const rawBacklogItems = items.filter(
            (it) =>
              !it.sprint_id &&
              (!it.metadata?.sprint ||
                String(it.metadata.sprint).trim().toLowerCase() === 'unplanned' ||
                String(it.metadata.sprint).trim() === '')
          );
          const backlogItems = filterSprintItems(rawBacklogItems);
          const backlogLeafPoints = calculateSprintLeafPoints(backlogItems, projectSettings);
          const backlogMacroPoints = calculateSprintMacroPoints(backlogItems, projectSettings);
          const effectiveBacklogPoints = pointMode === 'macro' ? backlogMacroPoints : backlogLeafPoints;
          const backlogPoints = effectiveBacklogPoints;
          const isBacklogCollapsed = collapsedSprints.has('__backlog__');
          const allBacklogSelected =
            backlogItems.length > 0 &&
            backlogItems.every((it) => selectedItemIds.has(it.id));
          const someBacklogSelected =
            !allBacklogSelected && backlogItems.some((it) => selectedItemIds.has(it.id));

          return (
            <div
              className="rounded-xl bg-slate-900/40 border border-slate-800/80 shadow-sm relative"
              data-testid="backlog-swimlane"
            >
              <div
                ref={getHeaderRefCallback('lane:backlog')}
                data-testid="backlog-swimlane-header"
                className={`p-4 bg-slate-950/95 backdrop-blur-md border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3 ${
                  isBacklogCollapsed ? 'rounded-xl border-b-0' : 'sticky top-0 z-20 rounded-t-xl'
                }`}
              >
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={() => toggleSprintCollapse('__backlog__')}
                    className="p-1 rounded text-slate-400 hover:text-white hover:bg-slate-800/50 transition-colors cursor-pointer shrink-0"
                    data-testid="collapse-toggle-backlog"
                    aria-label={isBacklogCollapsed ? 'Expand Backlog' : 'Collapse Backlog'}
                  >
                    {isBacklogCollapsed ? (
                      <ChevronRight className="w-4 h-4" />
                    ) : (
                      <ChevronDown className="w-4 h-4" />
                    )}
                  </button>

                  {!isReadOnly && (
                    <button
                      type="button"
                      onClick={() => handleSelectAllInPool(backlogItems)}
                      className="p-1 text-slate-500 hover:text-white transition-colors cursor-pointer shrink-0"
                      title={allBacklogSelected ? 'Deselect all in backlog' : 'Select all in backlog'}
                      aria-label={allBacklogSelected ? 'Deselect all in backlog' : 'Select all in backlog'}
                      data-testid="select-all-backlog"
                    >
                      {allBacklogSelected ? (
                        <CheckSquare className="w-4 h-4 text-emerald-400" />
                      ) : someBacklogSelected ? (
                        <div className="w-4 h-4 rounded border border-emerald-500/50 bg-emerald-950 flex items-center justify-center">
                          <span className="w-2 h-0.5 bg-emerald-400" />
                        </div>
                      ) : (
                        <Square className="w-4 h-4 text-slate-600 hover:text-slate-400" />
                      )}
                    </button>
                  )}

                  <span className="w-2.5 h-2.5 rounded-full bg-slate-500 shrink-0" />
                  <h4 className="text-base font-semibold text-white truncate min-w-0">
                    Unplanned Backlog
                  </h4>
                  <span
                    className="text-xs px-2.5 py-0.5 rounded-full bg-slate-900 border border-slate-800 text-slate-300 font-mono font-medium whitespace-nowrap shrink-0"
                    data-testid="backlog-points"
                  >
                    {backlogItems.length} {backlogItems.length === 1 ? 'item' : 'items'}
                    {backlogPoints > 0
                      ? ` · ${backlogPoints} ${workMetric.unit_label || 'pts'} ${pointMode === 'macro' ? 'roadmap capacity' : 'true burn'}`
                      : ''}
                  </span>
                </div>
              </div>

              {!isBacklogCollapsed && (
                <div className="overflow-x-auto md:overflow-x-clip custom-scrollbar" data-testid="backlog-body-scroll">
                <div className="divide-y divide-slate-800/50 w-full min-w-0">
                  {backlogItems.length > 0 && (
                    <RowColumnHeader
                      columns={rowColumns.effectiveColumns}
                      actionsWidthClass="w-7"
                      gapClass="gap-2.5"
                      leftIndentPaddingClass="pl-10"
                      testId="sprint-column-header-backlog"
                      className="sprint-column-header"
                    />
                  )}
                  {backlogItems.length === 0 ? (
                    <div className="p-6 text-center text-xs text-slate-500 italic">
                      Backlog is empty! All items are assigned to active sprints.
                    </div>
                  ) : sprintViewMode === 'tree' ? (
                    (() => {
                      const backlogTreeRoots = buildTree(
                        backlogItems,
                        null,
                        0,
                        new Set(),
                        sprintComparator
                      );
                      const visibleBacklogPool = flattenVisibleTreeNodes(
                        backlogTreeRoots,
                        collapsedSprintTreeNodes
                      );
                      return backlogTreeRoots.map((node, idx, arr) => (
                        <React.Fragment key={node.id}>
                          {renderProjectDivider(node, arr[idx - 1], backlogItems, 'in backlog', 'lane:backlog')}
                          {renderSprintTreeBranch(node, visibleBacklogPool, '__none__', 'lane:backlog')}
                        </React.Fragment>
                      ));
                    })()
                  ) : (
                    backlogItems.map((item, itemIdx) => {
                      const isImmutable =
                        (!isLoadingSession && isReadOnly) ||
                        (!loading &&
                          !isLoadingSchema &&
                          !isLoadingItems &&
                          isItemImmutableDueToCompletedSprint(item, projectSettings, availableSprintDefs));
                      return (
                        <React.Fragment key={item.id}>
                        {renderProjectDivider(item, backlogItems[itemIdx - 1], backlogItems, 'in backlog', 'lane:backlog')}
                        <SprintItemRow
                          item={item}
                          isSelected={selectedItemIds.has(item.id)}
                          onToggleSelect={(id, e) =>
                            handleToggleSelectItem(id, e, backlogItems)
                          }
                          isImmutable={isImmutable}
                          onEditItem={setEditingItem}
                          getItemHierarchy={getItemHierarchy}
                          getItemStatuses={getItemStatuses}
                          deviations={!loading && !isLoadingSchema && !isLoadingItems ? deviations : []}
                          onOpenReconciliation={(dev) => {
                            setFocusedDeviationId(dev?.id || null);
                            setIsReconciliationModalOpen(true);
                          }}
                          isAllProjects={isAllProjects}
                          allProjects={allProjects}
                          projectSettings={projectSettings}
                          onUpdateStatus={handleUpdateStatus}
                          onUpdateAssignee={handleUpdateAssignee}
                          onUpdateSprint={handleUpdateItemSprint}
                          members={members}
                          availableSprints={availableSprints}
                          currentSprintName="__none__"
                          isTreeMode={false}
                          visibleColumns={rowColumns.effectiveColumns}
                        />
                        </React.Fragment>
                      );
                    })
                  )}
                  {hideCompletedSprints && coldBacklogCount > 0 && onLoadColdArchive && (
                    <div
                      className="p-3.5 bg-slate-900/60 border-t border-slate-800/80 text-center text-xs text-slate-400 flex flex-wrap items-center justify-between gap-2 px-6"
                      data-testid="backlog-cold-archive-banner"
                    >
                      <span className="text-slate-400">
                        {coldBacklogCount} completed backlog {coldBacklogCount === 1 ? 'item is' : 'items are'} cold-archived for initial load speed.
                      </span>
                      <button
                        type="button"
                        onClick={() => onLoadColdArchive()}
                        disabled={isLoadingColdArchive}
                        data-testid="backlog-load-cold-archive-btn"
                        className="px-2.5 py-1 rounded bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-emerald-300 font-medium text-xs transition-colors cursor-pointer disabled:opacity-50"
                      >
                        {isLoadingColdArchive
                          ? 'Loading archived backlog items...'
                          : `Load Archived Backlog Items (${coldBacklogCount})`}
                      </button>
                    </div>
                  )}
                </div>
                </div>
              )}
            </div>
          );
        })()}
      </div>
      )}
    </div>
  );
}
