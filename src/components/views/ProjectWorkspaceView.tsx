'use client';

import { createItemComparator, isValidSortValue, SPRINT_SORT_STORAGE_KEY } from '@/lib/utils/sortUtils';
import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AlertCircle, XCircle } from 'lucide-react';

import { WorkItem, WorkItemNode, ProjectSettings, StatusDefinition, HierarchyLevel, SprintDefinition, getWorkMetricConfig } from '@/types/tracker';
import { buildTree, isDescendantOf, getDescendantIds, isEffectivelyUnparented } from '@/lib/tree';
import { calculateOrderIndex, validateHierarchyNesting, DEFAULT_ORDER_STEP } from '@/lib/fractional-index';
import { getHierarchyLevelColor, getDefaultLevelHex } from '@/lib/hierarchy-colors';
import { ProjectHeader } from '@/components/board/ProjectHeader';
import { FirstRunBanner } from '@/components/onboarding/FirstRunBanner';
import { BoardViewContainer } from '@/components/views/BoardViewContainer';
import { TreeViewContainer } from '@/components/views/TreeViewContainer';
import { SprintViewContainer } from '@/components/views/SprintViewContainer';
import { SparkViewContainer } from '@/components/views/SparkViewContainer';
import { SchemaViewContainer } from '@/components/views/SchemaViewContainer';
import { LiveFlightDeckView } from '@/components/live/LiveFlightDeckView';
import { ProjectModals } from '@/components/board/ProjectModals';
import { QuickAddPayload } from '@/components/QuickAddModal';
import { BulkActionsToolbar } from '@/components/BulkActionsToolbar';
import { MobileBottomNav } from '@/components/MobileBottomNav';
import { AssistantDrawer } from '@/components/assistant/AssistantDrawer';
import {
  getEnabledAssistantModels,
  isProjectAssistantEnabled,
  isTenantAssistantEnabled,
  type AssistantTriggerContext,
  type AssistantUserPreferences,
} from '@/lib/assistant/types';
import { SprintGuardrailModal } from '@/components/sprints/SprintGuardrailModal';
import { SprintDiffModal, TimelineSnapshotPoint } from '@/components/sprints';
import { BulkDeleteConfirmModal } from '@/components/BulkDeleteConfirmModal';
import { useTabUrlSync } from '@/components/rev_trk_02';
import { detectSchemaDeviations, SchemaDeviation } from '@/lib/schema-deviation';
import {
  collectAvailableSprintNames,
  collectProjectEditableSprintDefs,
  findProjectScopedDbSprint,
  isDbSprintInProjectScope,
  isItemImmutableDueToCompletedSprint,
  calculateSprintLeafPoints,
  getItemWorkMetric,
} from '@/lib/sprint-utils';
import {
  validateSprintIntakePure,
  SprintGuardrailError,
  isSprintActive,
  isUnstartedStatus,
} from '@/lib/services/sprintGuardrailService';
import { mergeProjectSettings, getItemProjectSettings as getEffectiveItemProjectSettings } from '@/lib/portfolio-merge';
import { bulkReassignProjects } from '@/app/actions/trackerActions';
import { saveModalItem } from '@/lib/save-modal-item';
import { parseResilientJson } from '@/lib/jsonSanitizer';
import { useTabSync } from '@/hooks/useTabSync';
import { resolveWorkspaceHydrationState } from '@/hooks/useWorkspaceHydration';
import { broadcastItemMutation } from '@/lib/sync-channel';
import { normalizeAssignee } from '@/lib/assignee-utils';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';
import { normalizeProjectSettings, DEFAULT_PROJECT_SETTINGS } from '@/hooks/useProjectSettings';
import { ProjectViewErrorBoundary } from '@/components/schema/ProjectViewErrorBoundary';
import { LeftHandNavTree } from '@/components/navigation/LeftHandNavTree';
import { getPrimaryViewShortcut } from '@/components/Navigation';
import type { PivotMode, TreeFilterScope } from '@/hooks/usePivotTree';
import { WorkItemInspectorDrawer } from '@/components/drawer/WorkItemInspectorDrawer';
import { SprintInspectorDrawer } from '@/components/drawer/SprintInspectorDrawer';
import { MobileItemBottomSheet } from '@/components/drawer/MobileItemBottomSheet';
import { useWorkItemSelection } from '@/hooks/useWorkItemSelection';
import {
  createSprintAction,
  updateSprintAction,
  deleteSprintAction,
} from '@/app/actions/sprintActions';
import { dedupeItemsById, mergeColdArchive, reconcileDelta } from '@/hooks/useProjectItems';
import {
  getProjectCache,
  setProjectCache,
  clearProjectCache,
  hydratePortfolioProjectCaches,
  isTenantSessionAuthorized,
  markTenantSessionAuthorized,
  preloadPortfolioItems,
  revokeTenantSessionAuthorized,
  syncOptimisticMutationToCache,
} from '@/context/ProjectDataContext';
import {
  applyDeltaToStore,
  clearTenantStore,
  isWorkItemStoreAvailable,
  replaceScopeWorkItems,
} from '@/lib/cache/workItemStore';
import { hydrateFromStore, resolveSyncScope } from '@/lib/cache/syncOrchestrator';
import { resolveTargetSprint, UUID_REGEX } from '@/lib/sprint-resolver';
import {
  expandMutableSprintMoveItems,
  validateSprintMoveIntake,
} from '@/lib/sprint-move-plan';
import { validateTransitionGuards, formatGuardRejectionMessage } from '@/lib/automation/guardEvaluator';
import { GuardRejectionToast } from '@/components/board/TransitionGuardFeedback';
import { MutationErrorToast, MutationWarningToast } from '@/components/board/MutationErrorFeedback';
import {
  MutationWarning,
  parseItemMutationError,
  parseMutationWarnings,
  toItemMutationError,
} from '@/lib/item-mutation-error';
import {
  captureCapacityRetrySnapshot,
  executeWorkspaceAssigneeMutation,
  executeWorkspaceCascadeChildStatusUpdate,
  executeWorkspaceFieldMutation,
  executeWorkspaceStatusChange,
  useWorkspaceCapacityRetry,
} from '@/lib/workspace-mutation-retry';
import { useAutoCollapsedTreeNodes, useAutoCollapsedSprints } from '@/hooks/useAutoCollapseState';
import {
  TREE_COLLAPSE_STORAGE_PREFIX,
  SPRINT_COLLAPSE_STORAGE_PREFIX,
  buildCollapseStorageKey,
  buildLegacyCollapseStorageKey,
  computeToggledSelection,
  getDefaultCollapsedSprintNames,
} from '@/lib/tree-collapse';

interface ProjectWorkspaceViewProps {
  tenantSlug: string;
  projectSlug: string;
  searchParams?: { [key: string]: string | string[] | undefined };
}

interface TenantInfo {
  id: string;
  slug: string;
  name: string;
  tier: string;
  api_key_preview: string | null;
  role?: string;
  settings?: Record<string, any>;
  metadata?: Record<string, any>;
}

interface ProjectInfo {
  id: string;
  slug: string;
  name: string;
  settings?: ProjectSettings;
}

export function ProjectWorkspaceView(props: ProjectWorkspaceViewProps) {
  const router = useRouter();
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);
  const [isAssistantOpen, setIsAssistantOpen] = useState(false);
  const [assistantTriggerContext, setAssistantTriggerContext] = useState<AssistantTriggerContext | null>(null);
  const [isGlobalAssistantEnabled, setIsGlobalAssistantEnabled] = useState(true);
  const [userAssistantPrefs, setUserAssistantPrefs] = useState<AssistantUserPreferences>({});
  const [lhnPivotMode, setLhnPivotMode] = useState<PivotMode>('sprint');
  const [lhnActiveScope, setLhnActiveScope] = useState<TreeFilterScope>({});
  const { tenantSlug, projectSlug, searchParams = {} } = props;

  const isAssistantEnabledRef = useRef(true);
  const openAssistantWithContext = useCallback((ctx: AssistantTriggerContext) => {
    if (!isAssistantEnabledRef.current) return;
    setAssistantTriggerContext(ctx);
    setIsAssistantOpen(true);
  }, []);

  // Global Cmd/Ctrl + J shortcut for Gemini Assistant drawer
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
        if (!isAssistantEnabledRef.current) return;
        e.preventDefault();
        setIsAssistantOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Auto-close the mobile LHN drawer and reset scope on route / project change
  useEffect(() => {
    setIsMobileNavOpen(false);
    setLhnActiveScope({});
  }, [tenantSlug, projectSlug]);
  const requestedSprint = typeof searchParams?.sprint === 'string' ? searchParams.sprint : null;
  const { activeTab, handleTabChange, setActiveTab } = useTabUrlSync({
    initialTab: typeof searchParams?.tab === 'string' ? searchParams.tab : null,
  });

  const initialCache = isTenantSessionAuthorized(tenantSlug)
    ? getProjectCache(projectSlug, tenantSlug)
    : undefined;

  const syncFilterToUrl = useCallback((key: string, value: string | string[] | null) => {
    if (typeof window === 'undefined') return;
    try {
      const url = new URL(window.location.href);
      if (!value || (Array.isArray(value) && value.length === 0) || value === 'all') {
        url.searchParams.delete(key);
      } else if (Array.isArray(value)) {
        url.searchParams.set(key, value.join(','));
      } else {
        url.searchParams.set(key, value);
      }
      const nextUrl = url.pathname + (url.search ? url.search : '') + url.hash;
      window.history.replaceState(window.history.state, '', nextUrl);
    } catch {
      // Non-fatal shallow sync
    }
  }, []);

  const [selectedSprint, _setSelectedSprint] = useState<string>(() => requestedSprint || 'all');
  const setSelectedSprint = useCallback((action: string | ((prev: string) => string)) => {
    _setSelectedSprint((prev) => {
      const next = typeof action === 'function' ? action(prev) : action;
      syncFilterToUrl('sprint', next);
      return next;
    });
  }, [syncFilterToUrl]);
  const [deleteConfirmItem, setDeleteConfirmItem] = useState<WorkItem | null>(null);
  const [items, _setItems] = useState<WorkItem[]>(() => initialCache?.items || []);
  const itemsRef = useRef<WorkItem[]>(items);
  itemsRef.current = items;
  const [coldCount, setColdCount] = useState<number>(0);
  const [coldBacklogCount, setColdBacklogCount] = useState<number>(0);
  const [isLoadingColdArchive, setIsLoadingColdArchive] = useState(false);
  const lastSyncedAtRef = useRef<string | null>(initialCache?.latestAt || null);
  const isPollingDeltaRef = useRef(false);
  const hasLoadedColdArchiveRef = useRef(false);
  const autoColdArchiveAttemptKeyRef = useRef<string | null>(null);
  const projectSettingsRef = useRef<ProjectSettings>(initialCache?.settings || DEFAULT_PROJECT_SETTINGS);

  const setItems: React.Dispatch<React.SetStateAction<WorkItem[]>> = useCallback(
    (action) => {
      _setItems((prev) => {
        const next = typeof action === 'function' ? action(prev) : action;
        itemsRef.current = next;
        if (projectSlug && projectSlug !== 'all') {
          const cur = getProjectCache(projectSlug, tenantSlug);
          setProjectCache(
            projectSlug,
            {
              items: next,
              settings: projectSettingsRef.current || cur?.settings || DEFAULT_PROJECT_SETTINGS,
              latestAt: lastSyncedAtRef.current || new Date().toISOString(),
              tenantSlug,
              isPartial: cur?.isPartial ?? false,
              hasSchema: cur?.hasSchema ?? false,
            },
            undefined,
            tenantSlug
          );
        }
        return next;
      });
    },
    [projectSlug, tenantSlug]
  );

  const requestedItem = typeof searchParams?.item === 'string' ? searchParams.item : null;
  const {
    selectedItem: selectedDrawerItem,
    selectItem: selectDrawerItem,
    isOpen: isDrawerOpen,
    close: closeDrawer,
  } = useWorkItemSelection({
    items,
    initialItemRef: requestedItem,
    tenantSlug,
  });

  const inspectorItemsRef = useRef<Map<string, WorkItem>>(new Map());
  const handleHydratedAssociatedItems = useCallback((hydrated: WorkItem[]) => {
    for (const it of hydrated) {
      if (it?.id) {
        inspectorItemsRef.current.set(it.id, it);
      }
    }
  }, []);

  const [selectedSprintForEdit, setSelectedSprintForEdit] = useState<Partial<SprintDefinition> | null>(null);
  const [treeSelectedProjectId, setTreeSelectedProjectId] = useState<string | null>(null);

  useEffect(() => {
    setTreeSelectedProjectId(null);
  }, [projectSlug]);

  // Sprint Timeline Scrubber (Time Machine Mode) & Diff Modal state
  const [timelineSnapshots, setTimelineSnapshots] = useState<TimelineSnapshotPoint[]>([]);
  const [activeTimelineSnapshot, setActiveTimelineSnapshot] = useState<TimelineSnapshotPoint | null>(null);
  const [isDiffModalOpen, setIsDiffModalOpen] = useState(false);
  const [diffBaseId, setDiffBaseId] = useState<string>('baseline');
  const [diffTargetId, setDiffTargetId] = useState<string>('live');

  const [isDesktopOrTablet, setIsDesktopOrTablet] = useState(true);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mediaQuery = window.matchMedia('(min-width: 768px)');
    setIsDesktopOrTablet(mediaQuery.matches);
    const handler = (e: MediaQueryListEvent) => setIsDesktopOrTablet(e.matches);
    mediaQuery.addEventListener('change', handler);
    return () => mediaQuery.removeEventListener('change', handler);
  }, []);

  const [isLhnCollapsed, setIsLhnCollapsed] = useState(false);
  const [isKioskMode, setIsKioskMode] = useState(false);

  const exitKioskMode = useCallback(() => {
    setIsKioskMode(false);
    if (typeof document !== 'undefined') {
      try {
        if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
          document.exitFullscreen().catch(() => {});
        }
      } catch {}
    }
  }, []);

  const handleToggleKioskMode = useCallback(() => {
    setIsKioskMode((prev) => {
      const next = !prev;
      if (typeof document !== 'undefined') {
        try {
          if (next) {
            if (!document.fullscreenElement && typeof document.documentElement.requestFullscreen === 'function') {
              document.documentElement.requestFullscreen().catch(() => {});
            }
          } else {
            if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
              document.exitFullscreen().catch(() => {});
            }
          }
        } catch {}
      }
      return next;
    });
  }, []);

  // Exit kiosk mode and fullscreen whenever navigating away from Live Deck
  useEffect(() => {
    if (isKioskMode && activeTab !== 'live') {
      exitKioskMode();
    }
  }, [isKioskMode, activeTab, exitKioskMode]);

  // Tree View Filtering & Sorting States
  const [treeSelectedStatuses, setTreeSelectedStatuses] = useState<string[] | null>(null);
  const [treeSelectedLevels, setTreeSelectedLevels] = useState<string[] | null>(null);
  const [treeSelectedAssignees, setTreeSelectedAssignees] = useState<string[] | null>(null);
  const [treeSortBy, setTreeSortBy] = useState<string>('order_index');

  // Sprint Planning View Filtering & Sorting States
  const [sprintSelectedStatuses, setSprintSelectedStatuses] = useState<string[] | null>(null);
  const [sprintSelectedLevels, setSprintSelectedLevels] = useState<string[] | null>(null);
  const [sprintSortBy, setSprintSortBy] = useState<string>('order_index');
  const [activeSprintPopover, setActiveSprintPopover] = useState<string | null>(null);

  const [treeDraggedItemId, setTreeDraggedItemId] = useState<string | null>(null);
  const [isTreeRootOver, setIsTreeRootOver] = useState(false);

  // Sprint View Mode: 'flat' or 'tree'
  const [sprintViewMode, setSprintViewMode] = useState<'flat' | 'tree'>('flat');

  // Multi-Selection State for Bulk Actions
  const [selectedItemIds, setSelectedItemIds] = useState<Set<string>>(new Set());
  const [bulkToolbarHeight, setBulkToolbarHeight] = useState<number>(0);
  const lastSelectedIdRef = useRef<string | null>(null);

  const [hideCompletedSprints, setHideCompletedSprints] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      const urlParam = new URLSearchParams(window.location.search).get('hideCompleted');
      if (urlParam === 'true' || urlParam === '1') return true;
      if (urlParam === 'false' || urlParam === '0') return false;
      try {
        const stored = localStorage.getItem(`tracker_hide_completed_sprints_${projectSlug}`);
        if (stored !== null) return stored === 'true';
      } catch {}
    }
    return true;
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const urlParam = new URLSearchParams(window.location.search).get('hideCompleted');
    if (urlParam === 'true' || urlParam === '1') {
      setHideCompletedSprints(true);
      return;
    }
    if (urlParam === 'false' || urlParam === '0') {
      setHideCompletedSprints(false);
      return;
    }
    try {
      const stored = localStorage.getItem(`tracker_hide_completed_sprints_${projectSlug}`);
      setHideCompletedSprints(stored !== null ? stored === 'true' : true);
    } catch {
      setHideCompletedSprints(true);
    }
  }, [projectSlug]);

  const handleToggleHideCompletedSprints = () => {
    setHideCompletedSprints((prev) => {
      const next = !prev;
      if (typeof window !== 'undefined') {
        try {
          localStorage.setItem(`tracker_hide_completed_sprints_${projectSlug}`, String(next));
        } catch {}
        const url = new URL(window.location.href);
        if (!next) {
          url.searchParams.set('hideCompleted', 'false');
        } else {
          url.searchParams.delete('hideCompleted');
        }
        const nextUrl = url.pathname + (url.search ? url.search : '') + url.hash;
        window.history.replaceState(window.history.state, '', nextUrl);
      }
      return next;
    });
  };

  // Point Mode: 'macro' vs 'granular'
  const [pointMode, setPointMode] = useState<'granular' | 'macro'>(() => {
    if (typeof window !== 'undefined') {
      const urlParam = new URLSearchParams(window.location.search).get('pointMode');
      if (urlParam === 'macro' || urlParam === 'granular') return urlParam;
      try {
        const stored =
          localStorage.getItem('tracker_point_mode') ||
          localStorage.getItem(`tracker_point_mode_${projectSlug}`);
        if (stored === 'macro' || stored === 'granular') return stored;
      } catch {}
    }
    return 'granular';
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const urlParam = new URLSearchParams(window.location.search).get('pointMode');
    if (urlParam === 'macro' || urlParam === 'granular') {
      setPointMode(urlParam);
      return;
    }
    try {
      const stored =
        localStorage.getItem(`tracker_point_mode_${projectSlug}`) ||
        localStorage.getItem('tracker_point_mode');
      if (stored === 'macro' || stored === 'granular') {
        setPointMode(stored);
      }
    } catch {}
  }, [projectSlug]);

  const handlePointModeChange = (newMode: 'macro' | 'granular') => {
    setPointMode(newMode);
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem('tracker_point_mode', newMode);
        localStorage.setItem(`tracker_point_mode_${projectSlug}`, newMode);
      } catch {}
      const url = new URL(window.location.href);
      if (newMode === 'macro') {
        url.searchParams.set('pointMode', 'macro');
      } else {
        url.searchParams.delete('pointMode');
      }
      const nextUrl = url.pathname + (url.search ? url.search : '') + url.hash;
      window.history.replaceState(window.history.state, '', nextUrl);
    }
  };

  // Clear selection and pending bulk actions on tab change or project switch
  useEffect(() => {
    setSelectedItemIds(new Set());
    lastSelectedIdRef.current = null;
    setIsBulkDeleteModalOpen(false);
    setItemsToBulkDelete([]);
  }, [activeTab, projectSlug]);

  const [isBulkApplying, setIsBulkApplying] = useState(false);
  const [bulkToast, setBulkToast] = useState<string | null>(null);
  const [guardToast, setGuardToast] = useState<{ message: string; errors?: string[] } | null>(null);
  const [mutationWarningToast, setMutationWarningToast] = useState<MutationWarning[] | null>(null);
  const [isRetryingMint, setIsRetryingMint] = useState(false);

  const updateMintWarningsForItem = useCallback(
    (
      prev: MutationWarning[] | null,
      targetWorkItemId: string,
      replacementWarnings: MutationWarning[]
    ): MutationWarning[] | null => {
      const remaining = (prev || []).filter(
        (w) => w.details?.work_item_id !== targetWorkItemId
      );
      const next = [...remaining, ...replacementWarnings];
      return next.length > 0 ? next : null;
    },
    []
  );

  const handleMintRetried = useCallback((updatedItem: WorkItem) => {
    if (!updatedItem?.id) return;
    // Update board/drawer items list without replacing editingItem so active modal drafts are preserved.
    setItems((prev) =>
      prev.map((it) => {
        if (it.id !== updatedItem.id) return it;
        const nextMeta: Record<string, any> = {
          ...(it.metadata || {}),
          ...(updatedItem.metadata || {}),
        };
        if (!updatedItem.metadata?.mint_error) {
          delete nextMeta.mint_error;
        }
        return { ...it, ...updatedItem, metadata: nextMeta };
      })
    );
  }, []);

  const handleRetryMint = useCallback(
    async (workItemId: string) => {
      if (!workItemId || isRetryingMint) return;
      setIsRetryingMint(true);
      try {
        const res = await fetch(`/api/v1/items/${encodeURIComponent(workItemId)}/retry-mint`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(tenantSlug ? { 'x-tenant-slug': tenantSlug } : {}),
          },
        });
        const data = await res.json().catch(() => null);
        if (data?.item) {
          handleMintRetried(data.item as WorkItem);
        }
        if (res.ok && data?.success !== false) {
          setMutationWarningToast((prev) => updateMintWarningsForItem(prev, workItemId, []));
          if (data?.status === 'skipped') {
            setBulkToast(
              (typeof data?.reason === 'string' && data.reason.trim()) ||
                'Mint attestation skipped: work item is not eligible for minting.'
            );
          } else {
            setBulkToast('Mint attestation confirmed via Bounty Engine.');
          }
          setTimeout(() => setBulkToast(null), 3000);
        } else {
          const warnings = parseMutationWarnings(data);
          const nextItemWarnings: MutationWarning[] =
            warnings.length > 0
              ? warnings
              : [
                  {
                    code: (data?.code as any) || 'MINT_FAILED',
                    message:
                      (typeof data?.error === 'string' && data.error) ||
                      `Mint retry failed (HTTP ${res.status})`,
                    mint_status: 'failed',
                    details: { work_item_id: workItemId },
                  },
                ];
          setMutationWarningToast((prev) =>
            updateMintWarningsForItem(prev, workItemId, nextItemWarnings)
          );
        }
      } catch (err: any) {
        setMutationWarningToast((prev) =>
          updateMintWarningsForItem(prev, workItemId, [
            {
              code: 'MINT_DEFERRED',
              message: err?.message || 'Network error while retrying mint attestation.',
              mint_status: 'deferred',
              details: { work_item_id: workItemId },
            },
          ])
        );
      } finally {
        setIsRetryingMint(false);
      }
    },
    [handleMintRetried, isRetryingMint, tenantSlug, updateMintWarningsForItem]
  );
  const {
    mutationErrorToast,
    setMutationErrorToast,
    pendingCapacityRetry,
    setPendingCapacityRetry,
    isRetryingMutation,
    invalidateCapacityRetryForItem,
    clearMutationError,
    executeCapacityRetry,
  } = useWorkspaceCapacityRetry({ items, itemsRef });
  const [guardRejectedItemIds, setGuardRejectedItemIds] = useState<Set<string>>(new Set());
  const [isBulkDeleteModalOpen, setIsBulkDeleteModalOpen] = useState(false);
  const [itemsToBulkDelete, setItemsToBulkDelete] = useState<WorkItem[]>([]);
  const [projectSettings, _setProjectSettings] = useState<ProjectSettings>(() => initialCache?.settings || DEFAULT_PROJECT_SETTINGS);
  const setProjectSettings: React.Dispatch<React.SetStateAction<ProjectSettings>> = useCallback(
    (action) => {
      _setProjectSettings((prev) => {
        const next = typeof action === 'function' ? action(prev) : action;
        projectSettingsRef.current = next;
        if (projectSlug && projectSlug !== 'all') {
          const cur = getProjectCache(projectSlug, tenantSlug);
          if (cur) {
            setProjectCache(
              projectSlug,
              {
                ...cur,
                settings: next,
                tenantSlug,
              },
              undefined,
              tenantSlug
            );
          }
        }
        return next;
      });
    },
    [projectSlug, tenantSlug]
  );
  const [isSavingSchema, setIsSavingSchema] = useState(false);

  const [tenantInfo, setTenantInfo] = useState<TenantInfo | null>(null);
  const [allProjects, setAllProjects] = useState<ProjectInfo[]>([]);
  const allProjectsRef = useRef<ProjectInfo[]>(allProjects);
  useEffect(() => {
    allProjectsRef.current = allProjects;
  }, [allProjects]);

  const isOverviewSlug = projectSlug === 'all' || projectSlug === 'portfolio';
  const hasMatchingProject = useMemo(
    () => allProjects.some((p) => p.slug === projectSlug),
    [allProjects, projectSlug]
  );
  const isAllProjects = isOverviewSlug && !hasMatchingProject;
  const enabledAssistantModels = useMemo(
    () => getEnabledAssistantModels(tenantInfo?.settings),
    [tenantInfo?.settings]
  );
  const isAssistantEnabled = useMemo(() => {
    if (!isGlobalAssistantEnabled) return false;
    if (!isTenantAssistantEnabled(tenantInfo?.settings)) return false;
    if (isAllProjects) {
      return allProjects.length === 0 || allProjects.some((p) => isProjectAssistantEnabled(p.settings));
    }
    return isProjectAssistantEnabled(projectSettings);
  }, [isGlobalAssistantEnabled, tenantInfo?.settings, isAllProjects, allProjects, projectSettings]);
  isAssistantEnabledRef.current = isAssistantEnabled;
  const currentProjectId = useMemo(
    () => allProjects.find((p) => p.slug === projectSlug)?.id,
    [allProjects, projectSlug]
  );
  // Persist sprint sort preference (user-initiated changes only)
  const handleSetSprintSortBy = useCallback((val: string) => {
    setSprintSortBy(val);
    if (typeof window === 'undefined') return;
    try {
      localStorage.setItem(SPRINT_SORT_STORAGE_KEY, val);
    } catch {}
  }, []);

  // Restore the persisted preference on mount and whenever the portfolio view becomes active again,
  // since the single-project fallback below only resets live state (never the stored preference).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const stored = localStorage.getItem(SPRINT_SORT_STORAGE_KEY);
      if (!isValidSortValue(stored)) return;
      if (!isAllProjects && (stored === 'project_asc' || stored === 'project_desc')) return;
      setSprintSortBy(stored);
    } catch {}
  }, [isAllProjects]);

  // Project sorting only applies in the multi-project workspace; fall back to manual order otherwise
  useEffect(() => {
    if (isAllProjects || allProjects.length === 0) return;
    if (sprintSortBy === 'project_asc' || sprintSortBy === 'project_desc') setSprintSortBy('order_index');
    if (treeSortBy === 'project_asc' || treeSortBy === 'project_desc') setTreeSortBy('order_index');
  }, [isAllProjects, allProjects, sprintSortBy, treeSortBy]);
  const treeSortComparator = useMemo(() => createItemComparator(treeSortBy, allProjects), [treeSortBy, allProjects]);
  const sprintComparator = useMemo(() => createItemComparator(sprintSortBy, allProjects), [sprintSortBy, allProjects]);

  const [allWorkspaces, setAllWorkspaces] = useState<any[]>([]);
  const [loading, setLoading] = useState<boolean>(() => !initialCache || isOverviewSlug);
  const [sessionLoadedTenant, setSessionLoadedTenant] = useState<string | null>(null);
  const [schemaLoadedKey, setSchemaLoadedKey] = useState<string | null>(() =>
    !isOverviewSlug && initialCache && !initialCache.isPartial && initialCache.hasSchema
      ? `${tenantSlug}:${projectSlug}`
      : null
  );
  const [itemsLoadedKey, setItemsLoadedKey] = useState<string | null>(() =>
    !isOverviewSlug && initialCache ? `${tenantSlug}:${projectSlug}` : null
  );
  const itemsLoadedKeyRef = useRef<string | null>(itemsLoadedKey);
  itemsLoadedKeyRef.current = itemsLoadedKey;
  const fetchSeqRef = useRef(0);

  // Purge client project cache if active session tenant changes to prevent cross-account leaks
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const activeTenant = window.sessionStorage.getItem('sunshade_active_tenant');
      if (tenantSlug) {
        if (activeTenant && activeTenant !== tenantSlug) {
          clearProjectCache();
        }
        window.sessionStorage.setItem('sunshade_active_tenant', tenantSlug);
      }
    } catch {
      // Ignore sessionStorage access errors
    }
  }, [tenantSlug]);

  // Synchronize state immediately if projectSlug changes to a cached project within an authorized session
  useEffect(() => {
    const isAuthorized = isTenantSessionAuthorized(tenantSlug);
    const cached =
      !isOverviewSlug && isAuthorized ? getProjectCache(projectSlug, tenantSlug) : undefined;
    if (cached) {
      _setItems(cached.items);
      _setProjectSettings(cached.settings);
      projectSettingsRef.current = cached.settings;
      lastSyncedAtRef.current = cached.latestAt;
      setLoading(false);
      const cachedKey = `${tenantSlug}:${projectSlug}`;
      itemsLoadedKeyRef.current = cachedKey;
      setItemsLoadedKey(cachedKey);
      if (!cached.isPartial && cached.hasSchema) {
        setSchemaLoadedKey(cachedKey);
      } else {
        setSchemaLoadedKey(null);
      }
    } else {
      setLoading(true);
      itemsLoadedKeyRef.current = null;
      setItemsLoadedKey(null);
      setSchemaLoadedKey(null);

      // Durable SWR fallback: hydrate from IndexedDB only once membership is authorized in this tab
      if (!isOverviewSlug && isAuthorized && tenantSlug && isWorkItemStoreAvailable()) {
        let cancelled = false;
        const cachedKey = `${tenantSlug}:${projectSlug}`;
        void hydrateFromStore({
          tenantSlug,
          projectSlug: isAllProjects ? undefined : projectSlug,
          projectId: isAllProjects ? undefined : currentProjectId,
          isAllProjects,
        }).then((hydrated) => {
          if (cancelled || itemsLoadedKeyRef.current === cachedKey) return;
          if (!isTenantSessionAuthorized(tenantSlug)) return;
          if (hydrated.hasCache && hydrated.cursor && hydrated.items.length > 0) {
            _setItems(dedupeItemsById(hydrated.items));
            itemsRef.current = dedupeItemsById(hydrated.items);
            lastSyncedAtRef.current = hydrated.cursor.latest_at;
            setLoading(false);
            itemsLoadedKeyRef.current = cachedKey;
            setItemsLoadedKey(cachedKey);
          }
        });
        return () => {
          cancelled = true;
        };
      }
    }
  }, [projectSlug, tenantSlug, isOverviewSlug, isAllProjects, currentProjectId]);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  // Spark Ingestion state
  const [sparkPayload, setSparkPayload] = useState<string>(
    JSON.stringify(
      {
        project_slug: projectSlug,
        items: [
          {
            external_ref_id: 'SPEC-HUB-11',
            title: 'Deploy Sovereign Event Bus to PatchWork',
            description: 'Auto-generate maintenance tasks from citizen reports.',
            item_type: 'story',
            status: 'in_progress',
            assignee: 'tympollack',
            metadata: { complexity: 3, priority: 'High', origin_agent: 'Gemini Spark' },
          },
          {
            external_ref_id: 'TASK-HUB-11-A',
            parent_ref_id: 'SPEC-HUB-11',
            title: 'Implement POST /api/events Webhook Route',
            item_type: 'task',
            status: 'planned',
            metadata: { complexity: 1 },
          },
        ],
      },
      null,
      2
    )
  );
  const [ingestResponse, setIngestResponse] = useState<any>(null);
  const [isIngesting, setIsIngesting] = useState(false);

  // Spark Ingestion Overrides
  const [sparkOverrideProject, setSparkOverrideProject] = useState<string>('');
  const [sparkOverrideSprint, setSparkOverrideSprint] = useState<string>('');
  const [sparkOverrideAssignee, setSparkOverrideAssignee] = useState<string>('');

  // Quick Add modal state
  const [isQuickAddOpen, setIsQuickAddOpen] = useState(false);
  const [quickAddInitialStatus, setQuickAddInitialStatus] = useState<string | undefined>(undefined);
  const [quickAddInitialSprint, setQuickAddInitialSprint] = useState<string | undefined>(undefined);
  const [quickAddParentItem, setQuickAddParentItem] = useState<WorkItem | null>(null);
  const [selectedSchemaProjectSlug, setSelectedSchemaProjectSlug] = useState('');

  // User & Workspace Members
  const [currentUser, setCurrentUser] = useState<{ id?: string; email?: string; full_name?: string } | null>(null);
  const [workspaceMembers, setWorkspaceMembers] = useState<{ user_id: string; full_name: string; email?: string }[]>([]);

  const myDisplayName = useMemo(() => {
    const handle = currentUser?.full_name || (currentUser?.email ? currentUser.email.split('@')[0] : '');
    const canonical = normalizeAssignee(handle);
    return canonical ? `${canonical} (You)` : 'You';
  }, [currentUser]);

  // Project Archive state
  const [isArchiveModalOpen, setIsArchiveModalOpen] = useState(false);
  const [isArchiving, setIsArchiving] = useState(false);

  // Explicit workspace hydration readiness gate (BUG-TRK-PREHYDRATION-LOCK-DEVIATION-BANNER)
  const {
    isLoadingSession,
    isLoadingSchema,
    isLoadingItems,
    isHydrated,
    isReadOnly,
    canEvaluateDeviations,
  } = resolveWorkspaceHydrationState({
    tenantSlug,
    projectSlug,
    isAllProjects,
    sessionLoadedTenant,
    schemaLoadedKey,
    itemsLoadedKey,
    initialCache,
    currentUser,
    tenantRole: tenantInfo?.role,
    fetchError,
  });

  const isWorkspaceAdmin =
    tenantInfo?.role === 'owner' || tenantInfo?.role === 'admin';

  const handleArchiveCurrentProject = async () => {
    const proj = allProjects.find((p) => p.slug === projectSlug);
    if (!proj || isAllProjects || isArchiving) return;
    setIsArchiving(true);
    try {
      const res = await apiFetch('/api/v1/projects', {
        method: 'DELETE',
        body: JSON.stringify({ id: proj.id }),
      });
      if (res.ok) {
        setIsArchiveModalOpen(false);
        router.push(`/${tenantSlug}/portfolio`);
      } else {
        const err = await res.json();
        alert(err.error || 'Failed to archive project.');
      }
    } catch (err: any) {
      alert(err.message || 'Error communicating with server.');
    } finally {
      setIsArchiving(false);
    }
  };

  // Board View Controls
  const [boardHeight, setBoardHeight] = useState<'compact' | 'standard' | 'full'>('standard');
  const [boardOrientation, setBoardOrientation] = useState<'columns' | 'stack'>(() => {
    if (typeof window !== 'undefined') {
      try {
        const saved = localStorage.getItem('sunshade_board_orientation');
        if (saved === 'columns' || saved === 'stack') return saved;
      } catch {}
    }
    return 'columns';
  });

  const handleOrientationChange = (mode: 'columns' | 'stack') => {
    setBoardOrientation(mode);
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem('sunshade_board_orientation', mode);
      } catch {}
    }
  };

  const [collapsedSideways, setCollapsedSideways] = useState<Set<string>>(new Set());
  const [collapsedUp, setCollapsedUp] = useState<Set<string>>(new Set());
  const boardScrollRef = useRef<HTMLDivElement | null>(null);

  // Cascade & Confirmation Modal States
  const [cascadeCompletionState, setCascadeCompletionState] = useState<{
    parentItem: WorkItem;
    unfinishedChildren: WorkItem[];
    targetStatus: string;
    targetStatusLabel: string;
    prevOrder?: number;
    nextOrder?: number;
  } | null>(null);

  const [cascadePromptState, setCascadePromptState] = useState<{
    type: 'advance_children_to_in_progress' | 'advance_parent_to_complete';
    targetItem: WorkItem;
    relatedItems: WorkItem[];
    targetStatus: string;
    prevOrder?: number;
    nextOrder?: number;
  } | null>(null);

  // Filter States
  const [selectedStatuses, _setSelectedStatuses] = useState<string[] | null>(() => {
    if (typeof searchParams?.status === 'string' && searchParams.status) {
      return searchParams.status.split(',').map((s) => s.trim()).filter(Boolean);
    }
    return null;
  });
  const setSelectedStatuses = useCallback(
    (action: string[] | null | ((prev: string[] | null) => string[] | null)) => {
      _setSelectedStatuses((prev) => {
        const next = typeof action === 'function' ? action(prev) : action;
        syncFilterToUrl('status', next);
        return next;
      });
    },
    [syncFilterToUrl]
  );

  const [selectedLevels, _setSelectedLevels] = useState<string[] | null>(() => {
    if (typeof searchParams?.level === 'string' && searchParams.level) {
      return searchParams.level.split(',').map((l) => l.trim()).filter(Boolean);
    }
    return null;
  });
  const setSelectedLevels = useCallback(
    (action: string[] | null | ((prev: string[] | null) => string[] | null)) => {
      _setSelectedLevels((prev) => {
        const next = typeof action === 'function' ? action(prev) : action;
        syncFilterToUrl('level', next);
        return next;
      });
    },
    [syncFilterToUrl]
  );

  const effectiveSelectedStatuses = useMemo(() => {
    if (selectedStatuses !== null) return selectedStatuses;
    return (projectSettings?.statuses || []).map((s) => s.id);
  }, [selectedStatuses, projectSettings?.statuses]);

  const effectiveSelectedLevels = useMemo(() => {
    if (selectedLevels !== null) return selectedLevels;
    return (projectSettings?.hierarchy || []).map((h) => h.type);
  }, [selectedLevels, projectSettings?.hierarchy]);

  // Tree and Sprint Planning Multi-Select Effective Filters
  const effectiveTreeStatuses = useMemo(() => {
    if (treeSelectedStatuses !== null) return treeSelectedStatuses;
    return (projectSettings?.statuses || []).map((s) => s.id);
  }, [treeSelectedStatuses, projectSettings?.statuses]);

  const effectiveTreeLevels = useMemo(() => {
    if (treeSelectedLevels !== null) return treeSelectedLevels;
    return (projectSettings?.hierarchy || []).map((h) => h.type);
  }, [treeSelectedLevels, projectSettings?.hierarchy]);

  const effectiveSprintStatuses = useMemo(() => {
    if (sprintSelectedStatuses !== null) return sprintSelectedStatuses;
    return (projectSettings?.statuses || []).map((s) => s.id);
  }, [sprintSelectedStatuses, projectSettings?.statuses]);

  const effectiveSprintLevels = useMemo(() => {
    if (sprintSelectedLevels !== null) return sprintSelectedLevels;
    return (projectSettings?.hierarchy || []).map((h) => h.type);
  }, [sprintSelectedLevels, projectSettings?.hierarchy]);

  // Tree items filtered by selectedSprint, status, level, and assignee
  const treeFilteredItems = useMemo(() => {
    let res = items;
    if (selectedSprint !== 'all') {
      if (selectedSprint === '__none__') {
        res = res.filter((it) => !it.metadata?.sprint);
      } else {
        res = res.filter((it) => it.metadata?.sprint === selectedSprint);
      }
    }
    if (treeSelectedStatuses !== null) {
      res = res.filter((it) => effectiveTreeStatuses.includes(it.status));
    }
    if (treeSelectedLevels !== null) {
      res = res.filter((it) => effectiveTreeLevels.includes(it.item_type));
    }
    if (treeSelectedAssignees !== null) {
      res = res.filter((it) => {
        const norm = normalizeAssignee(it.assignee);
        if (!norm) return treeSelectedAssignees.includes('__unassigned__');
        return treeSelectedAssignees.includes(norm);
      });
    }
    return res;
  }, [items, selectedSprint, treeSelectedStatuses, effectiveTreeStatuses, treeSelectedLevels, effectiveTreeLevels, treeSelectedAssignees]);

  const getItemProjectSettings = useCallback((item: { project_id?: string | null } | null | undefined): ProjectSettings => {
    return getEffectiveItemProjectSettings(item, allProjects, projectSettings, isAllProjects);
  }, [isAllProjects, allProjects, projectSettings]);

  const treeItems = useMemo(
    () => buildTree(treeFilteredItems, null, 0, new Set(), treeSortComparator, getItemProjectSettings),
    [treeFilteredItems, treeSortComparator, getItemProjectSettings]
  );
  const allTreeItems = useMemo(
    () => buildTree(items, null, 0, new Set(), undefined, getItemProjectSettings),
    [items, getItemProjectSettings]
  );

  const filterSprintItems = useCallback(
    (itemsList: WorkItem[]) => {
      let res = itemsList;
      if (sprintSelectedStatuses !== null) {
        const normalizedStatuses = new Set(
          effectiveSprintStatuses.map((s) => (s || '').toLowerCase().trim())
        );
        res = res.filter((it) =>
          normalizedStatuses.has((it.status || '').toLowerCase().trim())
        );
      }
      if (sprintSelectedLevels !== null) {
        const normalizedLevels = new Set(
          effectiveSprintLevels.map((l) => (l || '').toLowerCase().trim())
        );
        res = res.filter((it) =>
          normalizedLevels.has((it.item_type || '').toLowerCase().trim())
        );
      }
      return [...res].sort(sprintComparator);
    },
    [sprintSelectedStatuses, effectiveSprintStatuses, sprintSelectedLevels, effectiveSprintLevels, sprintComparator]
  );

  // Detect schema deviations only once both schema and items have hydrated for the active project
  const deviations = useMemo(() => {
    if (!canEvaluateDeviations) return [];
    return detectSchemaDeviations(items, projectSettings, allProjects, isAllProjects);
  }, [canEvaluateDeviations, items, projectSettings, allProjects, isAllProjects]);

  const [isReconciliationModalOpen, setIsReconciliationModalOpen] = useState(false);
  const [dismissedBoardDeviationBanner, setDismissedBoardDeviationBanner] = useState(false);
  const [focusedDeviationId, setFocusedDeviationId] = useState<string | null>(null);
  const [lastIngestedItemIds, setLastIngestedItemIds] = useState<string[] | null>(null);

  // Identify items hidden from Kanban board columns
  const hiddenBoardItems = useMemo(() => {
    const unmappedItemIds = new Set(
      deviations
        .filter((d) => d.deviationType === 'unmapped_level' || d.deviationType === 'unmapped_status')
        .map((d) => d.itemId)
    );
    return items.filter((it) => unmappedItemIds.has(it.id));
  }, [items, deviations]);

  const ingestedAffectedItemCount = useMemo(() => {
    if (!lastIngestedItemIds || lastIngestedItemIds.length === 0) return 0;
    const ingestedIdSet = new Set(lastIngestedItemIds);
    const affectedItemIds = new Set(
      deviations.filter((d) => ingestedIdSet.has(d.itemId)).map((d) => d.itemId)
    );
    return affectedItemIds.size;
  }, [lastIngestedItemIds, deviations]);

  // Relational sprints loaded from tracker.sprints database table
  const [dbSprints, setDbSprints] = useState<SprintDefinition[]>([]);

  // Derive all available sprints from database table (tracker.sprints), project settings, and work item metadata.
  // Includes empty (0-item) and 'unplanned' lifecycle sprints so they remain selectable move destinations.
  const availableSprints = useMemo(() => {
    return collectAvailableSprintNames({
      dbSprints,
      settingsSprints: projectSettings.sprint_settings?.sprints || [],
      items,
      isAllProjects,
      currentProjectId,
    });
  }, [items, projectSettings.sprint_settings, dbSprints, isAllProjects, currentProjectId]);

  const availableSprintDefs = useMemo<SprintDefinition[]>(() => {
    const map = new Map<string, SprintDefinition>();

    // Relational sprints from tracker.sprints table (project-specific takes precedence over workspace-wide)
    const sortedDbSprints = [...(dbSprints || [])].sort((a, b) => {
      const aProj = a.project_id ? 1 : 0;
      const bProj = b.project_id ? 1 : 0;
      return aProj - bProj;
    });
    sortedDbSprints.forEach((s) => {
      if (!isAllProjects && currentProjectId && s.project_id && s.project_id !== currentProjectId) {
        return;
      }
      if (s.name) map.set(s.name, s);
    });

    // Sprints from project settings (merged/overlay)
    (projectSettings.sprint_settings?.sprints || []).forEach((s) => {
      if (s.name) {
        const existing = map.get(s.name);
        const mergedMetadata = {
          ...(existing?.metadata || {}),
          ...(s.metadata || {}),
          ...(existing?.metadata?.summary ? { summary: existing.metadata.summary } : {}),
        };
        const existingInCurrentScope =
          Boolean(existing?.id) &&
          (isAllProjects || !currentProjectId || existing?.project_id === currentProjectId);
        const settingsHasOwnValidId =
          Boolean(s.id) &&
          UUID_REGEX.test(s.id) &&
          (isAllProjects ||
            !currentProjectId ||
            !dbSprints.some((dbS) => dbS.id === s.id && !isDbSprintInProjectScope(dbS, currentProjectId)));
        const preservedId =
          existingInCurrentScope && existing?.id && UUID_REGEX.test(existing.id)
            ? existing.id
            : settingsHasOwnValidId
            ? s.id
            : existingInCurrentScope
            ? existing?.id || s.id
            : s.id && !dbSprints.some((dbS) => dbS.id === s.id && !isDbSprintInProjectScope(dbS, currentProjectId))
            ? s.id
            : s.name;
        map.set(
          s.name,
          existing
            ? {
                ...existing,
                ...s,
                id: preservedId,
                project_id: existingInCurrentScope ? existing.project_id : s.project_id || currentProjectId || undefined,
                start_date: s.start_date !== undefined ? s.start_date : existing.start_date,
                end_date: s.end_date !== undefined ? s.end_date : existing.end_date,
                started_at: s.started_at !== undefined ? s.started_at : existing.started_at,
                ends_at: s.ends_at !== undefined ? s.ends_at : existing.ends_at,
                metadata: mergedMetadata,
              }
            : s
        );
      }
    });

    // Sprints from work items
    items.forEach((it) => {
      const sName = it.metadata?.sprint;
      if (sName && !map.has(sName)) {
        map.set(sName, {
          id: sName,
          name: sName,
          status: 'planned',
        });
      }
    });

    return Array.from(map.values());
  }, [dbSprints, projectSettings.sprint_settings?.sprints, items, isAllProjects, currentProjectId]);

  // Project-owned editable sprint list (excludes workspace-wide templates from single-project management)
  const editableSprintDefs = useMemo<SprintDefinition[]>(() => {
    return collectProjectEditableSprintDefs({
      dbSprints,
      settingsSprints: projectSettings.sprint_settings?.sprints || [],
      items,
      isAllProjects,
      currentProjectId,
    });
  }, [dbSprints, projectSettings.sprint_settings?.sprints, items, isAllProjects, currentProjectId]);

  // Preserve project-scoped sprint definitions before name deduplication so All Projects
  // only hides or auto-collapses shared sprint lanes when all represented projects' sprints are completed.
  const rawSprintDefsForCollapse = useMemo<SprintDefinition[]>(() => {
    const defs: SprintDefinition[] = [];
    (dbSprints || []).forEach((s) => {
      if (!isAllProjects && currentProjectId && s.project_id && s.project_id !== currentProjectId) {
        return;
      }
      defs.push(s);
    });
    if (isAllProjects) {
      allProjects.forEach((proj) => {
        (proj.settings?.sprint_settings?.sprints || []).forEach((s) => {
          defs.push({ ...s, project_id: s.project_id || proj.id });
        });
      });
    } else {
      (projectSettings.sprint_settings?.sprints || []).forEach((s) => {
        defs.push({ ...s, project_id: s.project_id || currentProjectId });
      });
    }
    return defs;
  }, [dbSprints, isAllProjects, currentProjectId, allProjects, projectSettings.sprint_settings?.sprints]);

  const completedSprintNameSet = useMemo(
    () =>
      getDefaultCollapsedSprintNames(availableSprints, rawSprintDefsForCollapse, {
        isAllProjects,
        items,
      }),
    [availableSprints, rawSprintDefsForCollapse, isAllProjects, items]
  );

  const hiddenCompletedSprintsCount = useMemo(() => {
    return availableSprints.filter((sprintName) => completedSprintNameSet.has(sprintName)).length;
  }, [availableSprints, completedSprintNameSet]);

  const visibleSprints = useMemo(() => {
    if (!hideCompletedSprints) return availableSprints;
    return availableSprints.filter((sprintName) => !completedSprintNameSet.has(sprintName));
  }, [availableSprints, hideCompletedSprints, completedSprintNameSet]);

  const filterDropdownSprints = useMemo(() => {
    if (!hideCompletedSprints) return availableSprints;
    return availableSprints.filter(
      (sprintName) => !completedSprintNameSet.has(sprintName) || sprintName === selectedSprint
    );
  }, [availableSprints, hideCompletedSprints, completedSprintNameSet, selectedSprint]);

  const drawerSelectableSprints = useMemo(() => {
    if (!hideCompletedSprints) return availableSprints;
    const currentItemSprint = selectedDrawerItem?.metadata?.sprint;
    return availableSprints.filter(
      (sprintName) => !completedSprintNameSet.has(sprintName) || sprintName === currentItemSprint
    );
  }, [availableSprints, hideCompletedSprints, completedSprintNameSet, selectedDrawerItem?.metadata?.sprint]);

  const isConfiguredWorkspaceSprint = useCallback(
    (sprintName: string | null | undefined): boolean => {
      if (!sprintName || sprintName === '__none__') return false;
      if (dbSprints.some((s) => s.name === sprintName || s.id === sprintName)) return true;
      if ((projectSettings.sprint_settings?.sprints || []).some((s) => s.name === sprintName || s.id === sprintName)) {
        return true;
      }
      return allProjects.some((p) =>
        (p.settings?.sprint_settings?.sprints || []).some((s) => s.name === sprintName || s.id === sprintName)
      );
    },
    [dbSprints, projectSettings.sprint_settings?.sprints, allProjects]
  );

  const isExistingLegacySprintInProject = useCallback(
    (sprintName: string, targetProjectId: string | null | undefined): boolean => {
      if (!sprintName || !targetProjectId) return false;
      const trimmed = sprintName.trim();
      if (!trimmed) return false;
      return items.some(
        (it) =>
          it.project_id === targetProjectId &&
          typeof it.metadata?.sprint === 'string' &&
          it.metadata.sprint.trim() === trimmed
      );
    },
    [items]
  );

  const getProjectDisplayName = useCallback(
    (projId: string | null): string => {
      if (!projId) return 'Unknown project';
      const found = allProjects.find((p) => p.id === projId || p.slug === projId);
      return found?.name || found?.slug || projId;
    },
    [allProjects]
  );

  // Unified sprint resolution helper: delegates to pure resolveTargetSprint from @/lib/sprint-resolver.
  // Scopes sprint definitions and UUIDs strictly to the target project, avoiding cross-project UUID borrowing.
  const resolveTargetSprintCallback = useCallback(
    (targetSprintName: string | null | undefined, targetProjectId?: string | null) => {
      return resolveTargetSprint({
        targetSprintName,
        targetProjectId,
        dbSprints,
        projectSettings,
        allProjects,
        isAllProjects,
        currentProjectId,
      });
    },
    [dbSprints, projectSettings, allProjects, isAllProjects, currentProjectId]
  );

  // Reset historical snapshot only when switching sprint or project context
  useEffect(() => {
    setActiveTimelineSnapshot(null);
  }, [selectedSprint, projectSlug]);

  // Fetch timeline snapshots when a specific sprint is filtered on the board
  useEffect(() => {
    if (!selectedSprint || selectedSprint === 'all' || !projectSlug) {
      setTimelineSnapshots([]);
      return;
    }

    // Resolve sprint name to relational UUID if available
    const matchedDef = (availableSprintDefs || []).find(
      (s) => s.name === selectedSprint || s.id === selectedSprint
    );
    const sprintParam = matchedDef?.id && UUID_REGEX.test(matchedDef.id) ? matchedDef.id : selectedSprint;

    let isMounted = true;
    fetch(
      `/api/v1/projects/${encodeURIComponent(projectSlug)}/analytics/snapshots?sprint_id=${encodeURIComponent(
        sprintParam
      )}&snapshot_type=all`,
      {
        headers: tenantSlug ? { 'x-tenant-slug': tenantSlug } : undefined,
      }
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!isMounted) return;
        if (d?.snapshots && Array.isArray(d.snapshots)) {
          setTimelineSnapshots(d.snapshots);
        } else {
          setTimelineSnapshots([]);
        }
      })
      .catch(() => {
        if (isMounted) setTimelineSnapshots([]);
      });

    return () => {
      isMounted = false;
    };
  }, [selectedSprint, projectSlug, tenantSlug, availableSprintDefs]);

  // Compute effective items displayed on the board (historical when scrubbing)
  const effectiveBoardItems = useMemo(() => {
    if (!activeTimelineSnapshot) return items;
    if (Array.isArray(activeTimelineSnapshot.assignee_breakdown?.items)) {
      return activeTimelineSnapshot.assignee_breakdown.items.map((it: any) => ({
        ...it,
        tenant_id: tenantSlug,
        project_id: projectSlug,
        order_index: it.order_index ?? 0,
        created_at: it.created_at ?? activeTimelineSnapshot.captured_at,
        updated_at: it.updated_at ?? activeTimelineSnapshot.captured_at,
      }));
    }
    if (Array.isArray(activeTimelineSnapshot.items)) {
      return activeTimelineSnapshot.items.map((it: any) => ({
        ...it,
        tenant_id: tenantSlug,
        project_id: projectSlug,
        order_index: it.order_index ?? 0,
        created_at: it.created_at ?? activeTimelineSnapshot.captured_at,
        updated_at: it.updated_at ?? activeTimelineSnapshot.captured_at,
      }));
    }
    const capturedTime = activeTimelineSnapshot.captured_at ? new Date(activeTimelineSnapshot.captured_at).getTime() : Infinity;
    if (Array.isArray(activeTimelineSnapshot.committed_item_ids) && activeTimelineSnapshot.committed_item_ids.length > 0) {
      const allowed = new Set(activeTimelineSnapshot.committed_item_ids);
      return items.filter((it) => {
        if (!allowed.has(it.id)) return false;
        if (it.created_at && new Date(it.created_at).getTime() > capturedTime) return false;
        return true;
      });
    }
    return items.filter((it) => {
      if (it.created_at && new Date(it.created_at).getTime() > capturedTime) return false;
      return true;
    });
  }, [items, activeTimelineSnapshot, tenantSlug, projectSlug]);

  const [loadedProjectSlug, setLoadedProjectSlug] = useState<string | null>(null);
  const lastSprintInitializedProjectRef = useRef<string | null>(null);

  useEffect(() => {
    if (loadedProjectSlug !== projectSlug) return;
    if (lastSprintInitializedProjectRef.current === projectSlug) return;
    if (requestedSprint && (requestedSprint === 'all' || requestedSprint === '__none__' || availableSprints.includes(requestedSprint))) {
      setSelectedSprint(requestedSprint);
      lastSprintInitializedProjectRef.current = projectSlug;
      return;
    }
    if (projectSettings.sprint_settings?.default_sprint) {
      const def = projectSettings.sprint_settings.default_sprint;
      if (def === 'all') {
        setSelectedSprint('all');
        lastSprintInitializedProjectRef.current = projectSlug;
      } else if (def === 'current') {
        const curr = projectSettings.sprint_settings.sprints?.find((s: any) => s.is_current)?.name;
        if (curr) {
          setSelectedSprint(curr);
          lastSprintInitializedProjectRef.current = projectSlug;
        } else if (availableSprints.length > 0) {
          setSelectedSprint(availableSprints[0]);
          lastSprintInitializedProjectRef.current = projectSlug;
        }
      } else if (availableSprints.includes(def)) {
        setSelectedSprint(def);
        lastSprintInitializedProjectRef.current = projectSlug;
      }
    }
  }, [projectSlug, loadedProjectSlug, projectSettings.sprint_settings, availableSprints, requestedSprint]);

  const isFirstMountRef = useRef(true);

  useEffect(() => {
    if (isFirstMountRef.current) {
      isFirstMountRef.current = false;
      return;
    }
    setSelectedStatuses(null);
    setSelectedLevels(null);
    setTreeSelectedStatuses(null);
    setTreeSelectedLevels(null);
    setSprintSelectedStatuses(null);
    setSprintSelectedLevels(null);
    setSelectedSprint('all');
    setLoadedProjectSlug(null);
    setDismissedBoardDeviationBanner(false);
    lastSprintInitializedProjectRef.current = null;
    hasLoadedColdArchiveRef.current = false;
    autoColdArchiveAttemptKeyRef.current = null;
    setColdCount(0);
    setColdBacklogCount(0);
    lastSyncedAtRef.current = null;
  }, [projectSlug]);

  // Drag & Drop
  const [draggedItemId, setDraggedItemId] = useState<string | null>(null);
  const [dragOverTarget, setDragOverTarget] = useState<{ colId: string; index: number } | null>(null);

  // Edit Modal
  const [editingItem, setEditingItem] = useState<WorkItem | null>(null);

  const modalProjectSettings = useMemo(() => {
    if (!editingItem) return projectSettings;
    const proj = allProjects.find(
      (p) => p.id === editingItem.project_id || p.slug === editingItem.project_id
    );
    if (proj && proj.settings) {
      return {
        ...proj.settings,
        hierarchy: (proj.settings.hierarchy || []).map((h: any) => ({
          ...h,
          color: h.color || getDefaultLevelHex(h.level),
        })),
      };
    }
    return projectSettings;
  }, [editingItem, allProjects, projectSettings]);

  const getItemHierarchy = useCallback((item: WorkItem): HierarchyLevel[] => {
    return getItemProjectSettings(item).hierarchy || projectSettings.hierarchy;
  }, [getItemProjectSettings, projectSettings.hierarchy]);

  const getItemStatuses = useCallback((item: WorkItem): StatusDefinition[] => {
    return getItemProjectSettings(item).statuses || projectSettings.statuses;
  }, [getItemProjectSettings, projectSettings.statuses]);

  const {
    collapsedIds: collapsedTreeNodes,
    toggleNode: handleToggleCollapseTreeNode,
    expandNode: expandTreeNode,
    expandAll: handleExpandAllTreeNodes,
    collapseAll: collapseAllTreeNodes,
  } = useAutoCollapsedTreeNodes(
    buildCollapseStorageKey(TREE_COLLAPSE_STORAGE_PREFIX, tenantSlug, projectSlug),
    treeItems,
    getItemStatuses,
    {
      legacyStorageKey: buildLegacyCollapseStorageKey(TREE_COLLAPSE_STORAGE_PREFIX, projectSlug),
      projectSlug,
    }
  );

  const handleCollapseAllTreeNodes = useCallback(() => {
    collapseAllTreeNodes(treeItems);
  }, [collapseAllTreeNodes, treeItems]);

  const {
    collapsedSprints,
    toggleSprint: toggleSprintCollapse,
    toggleAllSprints,
  } = useAutoCollapsedSprints(
    buildCollapseStorageKey(SPRINT_COLLAPSE_STORAGE_PREFIX, tenantSlug, projectSlug),
    availableSprints,
    rawSprintDefsForCollapse,
    {
      isAllProjects,
      items,
      legacyStorageKey: buildLegacyCollapseStorageKey(SPRINT_COLLAPSE_STORAGE_PREFIX, projectSlug),
      projectSlug,
    }
  );

  const handleToggleCollapseAllSprints = useCallback(() => {
    toggleAllSprints([...visibleSprints, '__backlog__']);
  }, [toggleAllSprints, visibleSprints]);

  const activeSchemaSettings = useMemo(() => {
    if (isAllProjects) {
      const p = allProjects.find(
        (proj) => proj.slug === (selectedSchemaProjectSlug || allProjects[0]?.slug)
      );
      if (p && p.settings) {
        return {
          ...p.settings,
          hierarchy: (p.settings.hierarchy || []).map((h: any) => ({
            ...h,
            color: h.color || getDefaultLevelHex(h.level),
          })),
        };
      }
    }
    return projectSettings;
  }, [isAllProjects, allProjects, selectedSchemaProjectSlug, projectSettings]);

  const apiFetch = useCallback(
    (path: string, options?: RequestInit) =>
      fetch(path, {
        ...options,
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'x-tenant-slug': tenantSlug,
          ...(options?.headers || {}),
        },
      }),
    [tenantSlug]
  );

  const fetchTenantInfo = useCallback(async () => {
    try {
      const res = await apiFetch('/api/v1/tenants/me');
      if (res.ok) {
        const data = await res.json();
        setCurrentUser(data.user || null);
        if (typeof data.assistant_feature_enabled === 'boolean') {
          setIsGlobalAssistantEnabled(data.assistant_feature_enabled);
        }
        if (data.user?.assistant_preferences) {
          setUserAssistantPrefs(data.user.assistant_preferences);
        }
        setAllWorkspaces(data.workspaces || []);
        const currentWs = (data.workspaces || []).find((w: any) => w.slug === tenantSlug);
        const ws = currentWs || data.primary_workspace;
        if (ws) {
          setTenantInfo({
            id: ws.id,
            slug: ws.slug,
            name: ws.name,
            tier: ws.tier,
            api_key_preview: ws.api_key_preview,
            role: ws.role,
            settings: ws.settings || {},
            metadata: ws.metadata || {},
          });
          setAllProjects(ws.projects || []);
          if (ws.members) {
            setWorkspaceMembers(ws.members);
          }
        }
      } else {
        setCurrentUser(null);
      }
      setSessionLoadedTenant(tenantSlug);
    } catch {
      // Keep session loading state guarded on transient network error
    }
  }, [apiFetch, tenantSlug]);

  const fetchData = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    const activeKey = `${tenantSlug}:${projectSlug}`;
    const cached = !isOverviewSlug ? getProjectCache(projectSlug, tenantSlug) : undefined;
    // Keep the already-loaded table mounted during same-project refetches (including All Projects mode)
    const alreadyLoadedSameProject = itemsLoadedKeyRef.current === activeKey;
    if (!alreadyLoadedSameProject && (!cached || isAllProjects)) {
      setLoading(true);
    }
    setIsRefreshing(true);
    setFetchError(null);
    try {
      let targetProjectId: string | undefined = undefined;

      const requestedCold = hasLoadedColdArchiveRef.current;
      const coldQuery = requestedCold ? '&include_cold_archive=true&include_archived=true' : '';
      const itemsUrl = isAllProjects
        ? `/api/v1/items?all_projects=true&tenant_slug=${tenantSlug}${coldQuery}`
        : `/api/v1/items?project_slug=${projectSlug}&tenant_slug=${tenantSlug}${coldQuery}`;

      const sprintsUrl = isAllProjects
        ? `/api/v1/sprints?tenant_slug=${tenantSlug}`
        : `/api/v1/sprints?project_slug=${projectSlug}&tenant_slug=${tenantSlug}&include_workspace=true`;

      const settingsPromise = !isAllProjects
        ? apiFetch(`/api/v1/projects/${projectSlug}/settings`)
        : Promise.resolve(null);

      // Single Promise.all batch for tenant membership, projects list, project settings, initial items, and relational sprints
      const [tenantRes, projectsRes, detailRes, itemsRes, sprintsRes] = await Promise.all([
        apiFetch('/api/v1/tenants/me'),
        apiFetch(`/api/v1/projects?tenant_slug=${tenantSlug}`),
        settingsPromise,
        apiFetch(itemsUrl),
        apiFetch(sprintsUrl),
      ]);

      if (fetchSeqRef.current !== seq) return;

      // 1. Process Tenant Info
      if (tenantRes.ok) {
        const tData = await tenantRes.json();
        setCurrentUser(tData.user || null);
        if (typeof tData.assistant_feature_enabled === 'boolean') {
          setIsGlobalAssistantEnabled(tData.assistant_feature_enabled);
        }
        if (tData.user?.assistant_preferences) {
          setUserAssistantPrefs(tData.user.assistant_preferences);
        }
        setAllWorkspaces(tData.workspaces || []);
        const currentWs = (tData.workspaces || []).find((w: any) => w.slug === tenantSlug);
        const ws = currentWs || tData.primary_workspace;
        if (ws) {
          setTenantInfo({
            id: ws.id,
            slug: ws.slug,
            name: ws.name,
            tier: ws.tier,
            api_key_preview: ws.api_key_preview,
            role: ws.role,
            settings: ws.settings || {},
            metadata: ws.metadata || {},
          });
          if (Array.isArray(ws.projects) && ws.projects.length > 0) {
            setAllProjects(ws.projects);
          }
          if (ws.members) {
            setWorkspaceMembers(ws.members);
          }
        }
      } else {
        setCurrentUser(null);
      }
      setSessionLoadedTenant(tenantSlug);

      // 2. Process Projects List & Schema Settings
      let sProjects: ProjectInfo[] = [];
      if (projectsRes.ok) {
        const sData = await projectsRes.json();
        if (Array.isArray(sData.projects)) {
          sProjects = sData.projects;
          setAllProjects(sData.projects);
        }
      }

      const matchedProj = sProjects.find((p: ProjectInfo) => p.slug === projectSlug);
      if (matchedProj) {
        targetProjectId = matchedProj.id;
      } else if (!isAllProjects && !targetProjectId) {
        targetProjectId = allProjectsRef.current.find((p) => p.slug === projectSlug)?.id;
      }

      let schemaResolved = false;
      if (isAllProjects) {
        if (projectsRes.ok) {
          if (sProjects.length > 0) {
            setSelectedSchemaProjectSlug((prev) => prev || sProjects[0].slug);
            const portfolioSettings = mergeProjectSettings(sProjects);
            setProjectSettings(normalizeProjectSettings(portfolioSettings));
          }
          setLoadedProjectSlug(projectSlug);
          setSchemaLoadedKey(activeKey);
          schemaResolved = true;
        }
      } else {
        let loadedSettings: ProjectSettings | null = null;
        if (detailRes && detailRes.ok) {
          const detail = await detailRes.json();
          if (detail.settings) {
            loadedSettings = detail.settings;
          }
        }
        if (!loadedSettings && matchedProj?.settings) {
          loadedSettings = matchedProj.settings;
        }
        if (loadedSettings) {
          const normalized = normalizeProjectSettings(loadedSettings);
          const enrichedHierarchy = (normalized.hierarchy || []).map((h: any) => ({
            ...h,
            color: h.color || getDefaultLevelHex(h.level),
          }));
          const enrichedSettings: ProjectSettings = {
            ...normalized,
            hierarchy: enrichedHierarchy,
          };
          setProjectSettings(enrichedSettings);
          if (enrichedSettings.statuses?.length) {
            setSelectedStatuses((prev) => {
              if (prev === null) return null;
              const validIds = new Set(enrichedSettings.statuses.map((s: any) => s.id));
              return prev.filter((id) => validIds.has(id));
            });
          }
          if (enrichedSettings.hierarchy?.length) {
            setSelectedLevels((prev) => {
              if (prev === null) return null;
              const validTypes = new Set(enrichedSettings.hierarchy.map((h: any) => h.type));
              return prev.filter((t) => validTypes.has(t));
            });
          }
        }
        if (loadedSettings || (detailRes && detailRes.ok) || projectsRes.ok) {
          setLoadedProjectSlug(projectSlug);
          setSchemaLoadedKey(activeKey);
          schemaResolved = true;
        }
      }

      // 3. Process Work Items
      if (itemsRes.ok) {
        markTenantSessionAuthorized(tenantSlug);
        const iData = await itemsRes.json();
        const nextItems = dedupeItemsById(iData.items || []);
        const preserveColdFromRace = !requestedCold && hasLoadedColdArchiveRef.current;
        if (preserveColdFromRace) {
          setItems((prev) => mergeColdArchive(prev, nextItems));
        } else {
          setItems(nextItems);
        }
        itemsLoadedKeyRef.current = activeKey;
        setItemsLoadedKey(activeKey);
        const nextCursor = iData.cursor || iData.latest_at;
        if (nextCursor) {
          lastSyncedAtRef.current = nextCursor;
        }
        if (tenantSlug && isWorkItemStoreAvailable() && !preserveColdFromRace) {
          const scope = resolveSyncScope({
            projectId: isAllProjects ? undefined : targetProjectId,
            projectSlug: isAllProjects ? undefined : projectSlug,
            isAllProjects,
          });
          void replaceScopeWorkItems(
            tenantSlug,
            scope,
            nextItems,
            {
              latest_at: nextCursor || new Date().toISOString(),
              project_id: isAllProjects ? undefined : targetProjectId || iData.project?.id,
              project_slug: isAllProjects ? undefined : projectSlug || iData.project?.slug,
              include_cold_archive: requestedCold,
              cold_count: typeof iData.cold_count === 'number' ? iData.cold_count : undefined,
              cold_backlog_count:
                typeof iData.cold_backlog_count === 'number' ? iData.cold_backlog_count : undefined,
              has_hydrated_full: true,
            },
            isAllProjects ? undefined : targetProjectId || iData.project?.id
          );
        }
        if (isAllProjects && !preserveColdFromRace) {
          hydratePortfolioProjectCaches(
            nextItems,
            iData.latest_at || new Date().toISOString(),
            tenantSlug,
            !requestedCold
          );
        } else if (projectSlug && projectSlug !== 'all' && !preserveColdFromRace) {
          setProjectCache(
            projectSlug,
            {
              items: nextItems,
              settings: projectSettingsRef.current || DEFAULT_PROJECT_SETTINGS,
              latestAt: iData.latest_at || new Date().toISOString(),
              tenantSlug,
              isPartial: false,
              hasSchema: schemaResolved,
            },
            targetProjectId,
            tenantSlug
          );
        }
        if (preserveColdFromRace) {
          setColdCount(0);
          setColdBacklogCount(0);
        } else {
          if (typeof iData.cold_count === 'number') {
            setColdCount(iData.cold_count);
          }
          if (typeof iData.cold_backlog_count === 'number') {
            setColdBacklogCount(iData.cold_backlog_count);
          }
        }
      } else if (itemsRes.status === 401 || itemsRes.status === 403) {
        revokeTenantSessionAuthorized(tenantSlug);
        clearProjectCache();
        if (tenantSlug && isWorkItemStoreAvailable()) {
          void clearTenantStore(tenantSlug);
        }
        _setItems([]);
        itemsRef.current = [];
        itemsLoadedKeyRef.current = null;
        setItemsLoadedKey(null);
        setSchemaLoadedKey(null);
        setFetchError(
          itemsRes.status === 401
            ? 'Session expired. Please sign in again.'
            : 'Unauthorized: You no longer have access to this workspace.'
        );
      } else {
        const err = await itemsRes.json().catch(() => ({}));
        setFetchError(err.error || `Failed to load items (${itemsRes.status})`);
      }

      // 4. Process Relational Sprints
      if (sprintsRes && sprintsRes.ok) {
        try {
          const sData = await sprintsRes.json();
          if (Array.isArray(sData.sprints)) {
            const mappedDbSprints: SprintDefinition[] = sData.sprints.map((s: any) => ({
              id: s.id,
              project_id: s.project_id,
              name: s.name,
              status: s.status || (s.is_active ? 'active' : 'planned'),
              goal: s.goal || null,
              start_date: s.start_date || (s.started_at ? String(s.started_at).slice(0, 10) : null),
              end_date: s.end_date || (s.ends_at ? String(s.ends_at).slice(0, 10) : null),
              is_current: Boolean(s.is_active || s.status === 'active'),
              committed_points: s.committed_points || 0,
              metadata: s.metadata || undefined,
            }));
            setDbSprints(mappedDbSprints);
          }
        } catch {
          // Silently tolerate in environments where relational endpoint is unmocked
        }
      }
    } catch (err: any) {
      setFetchError(err.message || 'Network error. Check your connection.');
    } finally {
      setLoading(false);
      setIsRefreshing(false);
    }
  }, [apiFetch, tenantSlug, projectSlug, isAllProjects, isOverviewSlug]);

  const loadColdArchive = useCallback(async () => {
    if (isLoadingColdArchive) return;
    setIsLoadingColdArchive(true);
    autoColdArchiveAttemptKeyRef.current = `${tenantSlug}:${projectSlug}`;
    try {
      const url = isAllProjects
        ? `/api/v1/items?all_projects=true&tenant_slug=${tenantSlug}&include_cold_archive=true&include_archived=true`
        : `/api/v1/items?project_slug=${projectSlug}&tenant_slug=${tenantSlug}&include_cold_archive=true&include_archived=true`;
      const res = await apiFetch(url);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.items)) {
          setItems((prev) => {
            const merged = mergeColdArchive(prev, data.items);
            if (tenantSlug && isWorkItemStoreAvailable()) {
              const targetId = currentProjectId || allProjectsRef.current.find((p) => p.slug === projectSlug)?.id;
              const scope = resolveSyncScope({
                projectId: isAllProjects ? undefined : targetId,
                projectSlug: isAllProjects ? undefined : projectSlug,
                isAllProjects,
              });
              void replaceScopeWorkItems(
                tenantSlug,
                scope,
                merged,
                {
                  latest_at: data.cursor || data.latest_at || lastSyncedAtRef.current || new Date().toISOString(),
                  project_id: isAllProjects ? undefined : targetId || data.project?.id,
                  project_slug: isAllProjects ? undefined : projectSlug || data.project?.slug,
                  include_cold_archive: true,
                  cold_count: 0,
                  cold_backlog_count: 0,
                  has_hydrated_full: true,
                },
                isAllProjects ? undefined : targetId || data.project?.id
              );
            }
            return merged;
          });
          setColdCount(0);
          setColdBacklogCount(0);
          hasLoadedColdArchiveRef.current = true;
        }
        if (data.cursor || data.latest_at) {
          lastSyncedAtRef.current = data.cursor || data.latest_at;
        }
      }
    } catch (err) {
      // Preserve coldCount so the manual load button remains available for retry.
      console.error('Failed to load cold archive:', err);
    } finally {
      setIsLoadingColdArchive(false);
    }
  }, [apiFetch, isAllProjects, projectSlug, tenantSlug, isLoadingColdArchive]);

  const handleLazyLoadSprint = useCallback(
    async (sprintIdentifier: string) => {
      try {
        let sprintTarget = sprintIdentifier;
        if (isAllProjects) {
          const targetDef = availableSprintDefs.find(
            (s) => s.id === sprintIdentifier || s.name === sprintIdentifier
          );
          if (targetDef?.name) {
            sprintTarget = targetDef.name;
          }
        }

        const url = isAllProjects
          ? `/api/v1/items?all_projects=true&tenant_slug=${tenantSlug}&sprint_id=${encodeURIComponent(sprintTarget)}&include_cold_archive=true&include_archived=true`
          : `/api/v1/items?project_slug=${projectSlug}&tenant_slug=${tenantSlug}&sprint_id=${encodeURIComponent(sprintTarget)}&include_cold_archive=true&include_archived=true`;
        const res = await apiFetch(url);
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.items)) {
            setItems((prev) => mergeColdArchive(prev, data.items));
          }
        }
      } catch (err) {
        console.error('Failed to lazy load sprint items:', err);
      }
    },
    [apiFetch, isAllProjects, projectSlug, tenantSlug, availableSprintDefs]
  );

  // Automatically hydrate cold-archived historical items when viewing completed sprints in Sprint Planning
  useEffect(() => {
    const activeKey = `${tenantSlug}:${projectSlug}`;
    if (
      activeTab === 'sprint' &&
      !hideCompletedSprints &&
      coldCount > 0 &&
      !hasLoadedColdArchiveRef.current &&
      autoColdArchiveAttemptKeyRef.current !== activeKey &&
      !isLoadingColdArchive &&
      itemsLoadedKey === activeKey
    ) {
      loadColdArchive();
    }
  }, [
    activeTab,
    hideCompletedSprints,
    coldCount,
    isLoadingColdArchive,
    itemsLoadedKey,
    tenantSlug,
    projectSlug,
    loadColdArchive,
  ]);

  const pollDelta = useCallback(async () => {
    if (!lastSyncedAtRef.current || isPollingDeltaRef.current) return;
    isPollingDeltaRef.current = true;

    try {
      const syncedAt = lastSyncedAtRef.current;
      const targetId = currentProjectId || allProjectsRef.current.find((p) => p.slug === projectSlug)?.id;
      const coldQuery = hasLoadedColdArchiveRef.current ? '&include_cold_archive=true&include_archived=true' : '';
      const url = isAllProjects
        ? `/api/v1/items?all_projects=true&tenant_slug=${tenantSlug}&updated_since=${encodeURIComponent(syncedAt)}${coldQuery}`
        : targetId
        ? `/api/v1/items?project_id=${targetId}&tenant_slug=${tenantSlug}&updated_since=${encodeURIComponent(syncedAt)}${coldQuery}`
        : `/api/v1/items?project_slug=${projectSlug}&tenant_slug=${tenantSlug}&updated_since=${encodeURIComponent(syncedAt)}${coldQuery}`;

      const res = await fetch(url, {
        credentials: 'include',
        headers: {
          'If-Modified-Since': syncedAt,
          'x-tenant-slug': tenantSlug,
        },
      });

      if (res.status === 304) {
        return;
      }

      if (res.ok) {
        const data = await res.json();
        if (data.is_delta) {
          const deltaItems = data.items || [];
          const deletedIds = Array.from(
            new Set([
              ...(data.deleted_ids || []),
              ...(data.tombstone_ids || []),
              ...(data.evicted_ids || []),
            ])
          );
          const nextCursor = data.cursor || data.latest_at;
          if (tenantSlug && isWorkItemStoreAvailable()) {
            const scope = resolveSyncScope({
              projectId: isAllProjects ? undefined : targetId,
              projectSlug: isAllProjects ? undefined : projectSlug,
              isAllProjects,
            });
            void applyDeltaToStore(tenantSlug, scope, {
              items: deltaItems,
              deleted_ids: deletedIds,
              tombstone_ids: Array.isArray(data.tombstone_ids) ? data.tombstone_ids : undefined,
              evicted_ids: Array.isArray(data.evicted_ids) ? data.evicted_ids : undefined,
              latest_at: nextCursor || syncedAt,
              project_id: isAllProjects ? undefined : targetId || data.project?.id,
              project_slug: isAllProjects ? undefined : projectSlug || data.project?.slug,
              include_cold_archive: hasLoadedColdArchiveRef.current,
            });
          }
          setItems((prev) => reconcileDelta(prev, deltaItems, deletedIds));
          if (nextCursor) {
            lastSyncedAtRef.current = nextCursor;
          }
        }
      }
    } catch {
      // Background poll silently ignores transient network errors
    } finally {
      isPollingDeltaRef.current = false;
    }
  }, [currentProjectId, isAllProjects, projectSlug, tenantSlug]);

  useEffect(() => {
    const interval = setInterval(pollDelta, 120000);

    const onFocus = () => {
      pollDelta();
    };
    window.addEventListener('focus', onFocus);

    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [pollDelta]);

  useTabSync({
    items, setItems, editingItem, setEditingItem, fetchData,
    tenantSlug, projectSlug, currentProjectId, isAllProjects,
    initialSearchParamItem: null,
    syncItemUrl: false,
    loading,
  });

  const handleSaveSchema = async (newSettings: ProjectSettings, targetSlugParam?: string) => {
    if (isReadOnly) {
      throw new Error('You have read-only access and cannot modify schema settings.');
    }
    const targetSlug =
      targetSlugParam ||
      (isAllProjects ? (selectedSchemaProjectSlug || allProjects[0]?.slug) : projectSlug);
    if (!targetSlug || targetSlug === 'all') {
      throw new Error('No target project specified for schema save.');
    }
    setIsSavingSchema(true);
    try {
      const res = await apiFetch(`/api/v1/projects/${targetSlug}/settings`, {
        method: 'PUT',
        body: JSON.stringify({ settings: newSettings }),
      });
      if (res.ok) {
        setAllProjects((prev) =>
          prev.map((p) => (p.slug === targetSlug ? { ...p, settings: newSettings } : p))
        );
        if (!isAllProjects) {
          setProjectSettings(normalizeProjectSettings(newSettings));
        } else {
          fetchData();
        }
      } else {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || 'Failed to update schema');
      }
    } finally {
      setIsSavingSchema(false);
    }
  };

  const handleResetSchemaToDefault = useCallback(async () => {
    setProjectSettings(DEFAULT_PROJECT_SETTINGS);
    try {
      await handleSaveSchema(DEFAULT_PROJECT_SETTINGS);
    } catch (err) {
      console.error('Failed to persist reset default schema:', err);
    }
  }, [handleSaveSchema]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  useEffect(() => {
    // In portfolio overview mode, fetchData() already loads all_projects=true items
    // and hydrates per-project caches, so skip firing a duplicate concurrent preload.
    if (isOverviewSlug) return;
    preloadPortfolioItems(tenantSlug);
  }, [tenantSlug, isOverviewSlug]);

  const isCompleteStatus = useCallback((statusId: string) => {
    const norm = (statusId || '').toLowerCase().trim();
    return ['complete', 'done', 'closed', 'resolved'].includes(norm);
  }, []);

  const isNotStartedStatus = useCallback((statusId: string) => {
    const norm = (statusId || '').toLowerCase().trim();
    return ['not_started', 'unplanned', 'backlog', 'todo'].includes(norm);
  }, []);

  const isInProgressStatus = useCallback((statusId: string) => {
    const norm = (statusId || '').toLowerCase().trim();
    return ['in_progress', 'started', 'doing', 'in_review', 'active'].includes(norm);
  }, []);

  const handleBoardWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    if (e.shiftKey) return;

    const target = e.target as HTMLElement;
    const columnScroll = target.closest('.board-column-scroll') as HTMLElement | null;

    if (columnScroll) {
      const isScrollable = columnScroll.scrollHeight > columnScroll.clientHeight;
      if (isScrollable) {
        const isAtTop = columnScroll.scrollTop <= 0 && e.deltaY < 0;
        const isAtBottom =
          columnScroll.scrollTop + columnScroll.clientHeight >= columnScroll.scrollHeight - 1 &&
          e.deltaY > 0;

        if (!isAtTop && !isAtBottom) {
          return;
        }
      }
    }

    if (boardScrollRef.current && typeof window !== 'undefined' && window.innerWidth >= 768) {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        boardScrollRef.current.scrollLeft += e.deltaY;
      }
    }
  }, []);

  const triggerGuardRejection = useCallback(
    (
      itemId: string,
      targetStatus: string,
      errors: string[] | string | undefined | null,
      customStatuses?: Array<{ id: string; label?: string }> | null
    ) => {
      const msg = formatGuardRejectionMessage(
        targetStatus,
        errors,
        customStatuses || projectSettings.statuses
      );
      setGuardToast({
        message: msg,
        errors: Array.isArray(errors) ? errors : undefined,
      });
      setGuardRejectedItemIds((prev) => {
        const next = new Set(prev);
        next.add(itemId);
        return next;
      });
      setTimeout(() => {
        setGuardRejectedItemIds((prev) => {
          const next = new Set(prev);
          next.delete(itemId);
          return next;
        });
      }, 3000);
    },
    [projectSettings.statuses]
  );

  const executeStatusChange = useCallback(
    async (
      itemId: string,
      newStatus: string,
      prevOrder?: number,
      nextOrder?: number,
      options?: {
        override_guard?: boolean;
        override_capacity?: boolean;
        onSuccess?: () => Promise<void> | void;
      }
    ): Promise<boolean> =>
      executeWorkspaceStatusChange({
        itemId,
        newStatus,
        prevOrder,
        nextOrder,
        options,
        items,
        itemsRef,
        setItems,
        apiFetch,
        isWorkspaceAdmin,
        getItemProjectSettings,
        defaultStatuses: projectSettings.statuses,
        triggerGuardRejection,
        setMutationErrorToast,
        setPendingCapacityRetry,
        setMutationWarningToast,
        invalidateCapacityRetryForItem,
        setGuardRejectedItemIds,
        onItemCompletedWithParent: (completedItem, statusValue, currentItems) => {
          if (isCompleteStatus(statusValue) && completedItem.parent_id) {
            const parentItem = currentItems.find((p) => p.id === completedItem.parent_id);
            if (parentItem && !isCompleteStatus(parentItem.status)) {
              const siblingChildren = currentItems.filter(
                (c) => c.parent_id === parentItem.id && c.id !== completedItem.id
              );
              const allSiblingsComplete =
                siblingChildren.length === 0 ||
                siblingChildren.every((c) => isCompleteStatus(c.status));

              if (allSiblingsComplete) {
                setCascadePromptState({
                  type: 'advance_parent_to_complete',
                  targetItem: parentItem,
                  relatedItems: [completedItem, ...siblingChildren],
                  targetStatus: statusValue,
                });
              }
            }
          }
        },
      }),
    [
      items,
      apiFetch,
      isCompleteStatus,
      getItemProjectSettings,
      projectSettings.statuses,
      triggerGuardRejection,
      isWorkspaceAdmin,
      invalidateCapacityRetryForItem,
      setMutationErrorToast,
      setPendingCapacityRetry,
    ]
  );

  const initiateStatusChange = useCallback(
    (
      itemId: string,
      targetStatus: string,
      prevOrder?: number,
      nextOrder?: number
    ) => {
      const item = items.find((i) => i.id === itemId);
      if (!item || item.status === targetStatus) return;

      if (isItemImmutableDueToCompletedSprint(item, projectSettings, availableSprintDefs)) {
        setBulkToast('Completed items in closed sprints are immutable.');
        setTimeout(() => setBulkToast(null), 3000);
        return;
      }

      if (isCompleteStatus(targetStatus)) {
        const unfinishedChildren = items.filter(
          (c) => c.parent_id === item.id && !isCompleteStatus(c.status)
        );
        if (unfinishedChildren.length > 0) {
          const targetDef = projectSettings.statuses.find((s) => s.id === targetStatus);
          setCascadeCompletionState({
            parentItem: item,
            unfinishedChildren,
            targetStatus,
            targetStatusLabel: targetDef?.label || targetStatus,
            prevOrder,
            nextOrder,
          });
          return;
        }
      }

      if (isNotStartedStatus(item.status) && isInProgressStatus(targetStatus)) {
        const unstartedChildren = items.filter(
          (c) => c.parent_id === item.id && isNotStartedStatus(c.status)
        );
        if (unstartedChildren.length > 0) {
          setCascadePromptState({
            type: 'advance_children_to_in_progress',
            targetItem: item,
            relatedItems: unstartedChildren,
            targetStatus,
            prevOrder,
            nextOrder,
          });
          return;
        }
      }

      executeStatusChange(itemId, targetStatus, prevOrder, nextOrder);
    },
    [items, isCompleteStatus, isNotStartedStatus, isInProgressStatus, projectSettings, executeStatusChange, availableSprintDefs]
  );

  const handleUpdateStatus = async (itemId: string, newStatus: string) => {
    initiateStatusChange(itemId, newStatus);
  };

  const [guardrailBarrierData, setGuardrailBarrierData] = useState<{
    incomingItem: WorkItem;
    sprintName: string;
    requiredEjectionPoints: number;
    availableUnstartedItems: WorkItem[];
    allSprintItems?: WorkItem[];
    committedPoints?: number;
    enteringItems?: WorkItem[];
  } | null>(null);

  const handleConfirmGuardrailSwap = async (ejectedItemIds: string[]) => {
    if (!guardrailBarrierData) return;
    const { incomingItem, sprintName } = guardrailBarrierData;
    setGuardrailBarrierData(null);

    try {
      const { atomicSprintSwapAction } = await import('@/app/actions/trackerActions');
      const res = await atomicSprintSwapAction({
        tenantSlug,
        sprintName,
        incomingItemId: incomingItem.id,
        ejectedItemIds,
      });
      if (res.success) {
        fetchData();
        broadcastItemMutation({ type: 'ITEMS_REFRESH' });
      } else {
        setBulkToast(res.error || 'Failed to execute swap');
        setTimeout(() => setBulkToast(null), 3500);
      }
    } catch {
      fetchData();
    }
  };

  const handleUpdateItemSprint = async (itemId: string, newSprint: string | null): Promise<boolean> => {
    const item = items.find((it) => it.id === itemId);
    if (!item) return false;

    const itemProjectSettings = getItemProjectSettings(item);
    if (isItemImmutableDueToCompletedSprint(item, itemProjectSettings, rawSprintDefsForCollapse)) {
      setBulkToast('Completed items in closed sprints are immutable.');
      setTimeout(() => setBulkToast(null), 3000);
      return false;
    }

    const mutableItems = expandMutableSprintMoveItems(
      [item],
      items,
      getItemProjectSettings,
      rawSprintDefsForCollapse
    );
    const mutableIdSet = new Set(mutableItems.map((it) => it.id));

    const isMovingToBacklog = !newSprint || newSprint === '__none__';
    const targetSprintName = isMovingToBacklog ? null : newSprint;

    if (targetSprintName) {
      const targetProjectIdsForMove = new Set(mutableItems.map((it) => it.project_id).filter(Boolean));
      const singleProjectIdForMove =
        targetProjectIdsForMove.size === 1 ? Array.from(targetProjectIdsForMove)[0] : null;
      const isLegacySameProject =
        Boolean(singleProjectIdForMove) &&
        !isConfiguredWorkspaceSprint(targetSprintName) &&
        isExistingLegacySprintInProject(targetSprintName, singleProjectIdForMove);
      const validation = validateSprintMoveIntake({
        itemsToMove: mutableItems,
        allItems: items,
        targetSprintName,
        resolveTargetSprint: resolveTargetSprintCallback,
        getProjectSettings: getItemProjectSettings,
        requireTargetSprint:
          (isAllProjects && !isLegacySameProject) ||
          targetProjectIdsForMove.size > 1 ||
          isConfiguredWorkspaceSprint(targetSprintName),
        getProjectName: getProjectDisplayName,
      });

      if (!validation.ok) {
        if (validation.overflow) {
          setGuardrailBarrierData(validation.overflow);
        } else {
          setBulkToast(validation.error || 'Item rejected by sprint guardrail policy.');
          setTimeout(() => setBulkToast(null), 4000);
        }
        return false;
      }
    }

    const { targetSprintDef, targetSprintId, isTargetActive } = resolveTargetSprintCallback(
      targetSprintName,
      item.project_id
    );

    const newMetadata = { ...(item.metadata || {}) };
    if (targetSprintName) {
      newMetadata.sprint = targetSprintDef?.name || targetSprintName;
      if (targetSprintId) {
        newMetadata.sprint_id = targetSprintId;
      } else {
        delete newMetadata.sprint_id;
      }
      if (isTargetActive) {
        newMetadata.added_mid_sprint = true;
        newMetadata.governance_bypass = true;
      } else {
        delete newMetadata.added_mid_sprint;
        delete newMetadata.governance_bypass;
      }
    } else {
      delete newMetadata.sprint;
      delete newMetadata.sprint_id;
      delete newMetadata.added_mid_sprint;
      delete newMetadata.governance_bypass;
    }

    try {
      const res = await apiFetch('/api/v1/items', {
        method: 'PATCH',
        body: JSON.stringify({
          id: itemId,
          sprint_id: targetSprintName ? targetSprintId : null,
          governance_bypass: isTargetActive ? true : undefined,
          metadata: newMetadata,
        }),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        setBulkToast(errJson.error || 'Failed to update sprint');
        setTimeout(() => setBulkToast(null), 4000);
        return false;
      }

      const patchData = await res.json().catch(() => ({}));
      const updatedServerItem = patchData?.item;
      const cascadedServerItems: WorkItem[] | null = Array.isArray(patchData?.cascaded_items)
        ? patchData.cascaded_items
        : null;
      const cascadedItemMap = cascadedServerItems
        ? new Map<string, WorkItem>(cascadedServerItems.map((it) => [it.id, it]))
        : null;

      setItems((prev) =>
        prev.map((it) => {
          if (it.id === itemId && updatedServerItem) {
            return {
              ...it,
              ...updatedServerItem,
              metadata: updatedServerItem.metadata || {},
            };
          }
          if (cascadedItemMap) {
            const serverDescendant = cascadedItemMap.get(it.id);
            if (!serverDescendant) return it;
            return {
              ...it,
              ...serverDescendant,
              metadata: serverDescendant.metadata || {},
            };
          }
          if (mutableIdSet.has(it.id)) {
            const descendantResolved = resolveTargetSprintCallback(targetSprintName, it.project_id);
            const nextMeta = { ...(it.metadata || {}) };
            if (targetSprintName) {
              nextMeta.sprint = descendantResolved.targetSprintDef?.name || targetSprintName;
              if (descendantResolved.targetSprintId) {
                nextMeta.sprint_id = descendantResolved.targetSprintId;
              } else {
                delete nextMeta.sprint_id;
              }
              if (descendantResolved.isTargetActive) {
                nextMeta.added_mid_sprint = true;
                nextMeta.governance_bypass = true;
              } else {
                delete nextMeta.added_mid_sprint;
                delete nextMeta.governance_bypass;
              }
            } else {
              delete nextMeta.sprint;
              delete nextMeta.sprint_id;
              delete nextMeta.added_mid_sprint;
              delete nextMeta.governance_bypass;
            }
            return {
              ...it,
              sprint_id: targetSprintName ? descendantResolved.targetSprintId : null,
              metadata: nextMeta,
            };
          }
          return it;
        })
      );
      return true;
    } catch (err: any) {
      setBulkToast(err?.message || 'Network error updating sprint');
      setTimeout(() => setBulkToast(null), 4000);
      return false;
    }
  };

  const handleUpdateType = async (itemId: string, newType: string) => {
    const item = items.find((it) => it.id === itemId);
    if (!item) return;

    if (isItemImmutableDueToCompletedSprint(item, projectSettings, availableSprintDefs)) {
      setBulkToast('Completed items in closed sprints are immutable.');
      setTimeout(() => setBulkToast(null), 3000);
      return;
    }

    const itemHierarchy = getItemHierarchy(item);
    const newHierarchyConfig = itemHierarchy.find((h) => h.type === newType);
    const allowedParents = newHierarchyConfig?.allowed_parents || [];
    let newParentId = item.parent_id;

    if (item.parent_id) {
      const parentItem = items.find((it) => it.id === item.parent_id);
      if (parentItem && !allowedParents.includes(parentItem.item_type)) {
        newParentId = null;
      }
    }

    const previousType = item.item_type;
    const previousParentId = item.parent_id;

    setItems((prev) =>
      prev.map((it) =>
        it.id === itemId ? { ...it, item_type: newType, parent_id: newParentId } : it
      )
    );
    try {
      const res = await apiFetch('/api/v1/items', {
        method: 'PATCH',
        body: JSON.stringify({ id: itemId, item_type: newType, parent_id: newParentId }),
      });
      if (!res.ok) {
        const parsedErr = await parseItemMutationError(res, 'Failed to update item type');
        setItems((prev) =>
          prev.map((it) =>
            it.id === itemId ? { ...it, item_type: previousType, parent_id: previousParentId } : it
          )
        );
        setMutationErrorToast(parsedErr);
      } else {
        invalidateCapacityRetryForItem(itemId);
      }
    } catch (err) {
      setItems((prev) =>
        prev.map((it) =>
          it.id === itemId ? { ...it, item_type: previousType, parent_id: previousParentId } : it
        )
      );
      setMutationErrorToast(toItemMutationError(err, 'Network error updating item type'));
    }
  };

  const handleTreeUpdateAssignee = async (
    itemId: string,
    newAssignee: string | null,
    options?: { override_guard?: boolean; override_capacity?: boolean }
  ) => {
    await executeWorkspaceAssigneeMutation({
      itemId,
      newAssignee,
      options,
      items: itemsRef.current,
      setItems,
      apiFetch,
      isWorkspaceAdmin,
      isImmutableItem: (it) =>
        isItemImmutableDueToCompletedSprint(it, getItemProjectSettings(it), availableSprintDefs),
      onImmutable: () => {
        setBulkToast('Completed items in closed sprints are immutable.');
        setTimeout(() => setBulkToast(null), 3000);
      },
      setMutationErrorToast,
      setPendingCapacityRetry,
      onWarnings: (warnings) => setMutationWarningToast(warnings),
      tenantSlug,
      currentProjectId,
    });
  };

  const handleTreeCreateChild = async (parentId: string, title: string, itemType: string) => {
    const parent = items.find((it) => it.id === parentId);
    if (!parent) return;

    const parentProjectSettings = getItemProjectSettings(parent);
    const siblings = items.filter((it) => it.parent_id === parentId);
    const maxOrder = siblings.reduce((max, it) => Math.max(max, it.order_index ?? 0), 0);
    const nextOrder = maxOrder + DEFAULT_ORDER_STEP;

    const sprintToAssign =
      parent.metadata?.sprint ||
      (selectedSprint !== 'all' && selectedSprint !== '__none__' ? selectedSprint : undefined);

    const defaultStatus =
      (parentProjectSettings.statuses && parentProjectSettings.statuses[0]?.id) || 'not_started';

    const payload: Partial<WorkItem> & { project_id: string; prev_order?: number } = {
      project_id: parent.project_id,
      parent_id: parentId,
      title,
      item_type: itemType,
      status: defaultStatus,
      order_index: nextOrder,
      prev_order: maxOrder > 0 ? maxOrder : undefined,
      metadata: sprintToAssign ? { sprint: sprintToAssign } : {},
    };

    const res = await apiFetch('/api/v1/items', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `Failed to create child item (${res.status})`);
    }
    const created = await res.json();
    if (created.item) {
      setItems((prev) => [...prev, created.item]);
      expandTreeNode(parentId, true);
    } else {
      fetchData();
    }
  };

  const handleTreeReparent = async (
    draggedId: string,
    targetId: string | null,
    position: 'inside' | 'before' | 'after'
  ) => {
    const draggedItem = items.find((it) => it.id === draggedId);
    if (!draggedItem) return;

    const draggedProjectSettings = getItemProjectSettings(draggedItem);

    if (isItemImmutableDueToCompletedSprint(draggedItem, draggedProjectSettings, availableSprintDefs)) {
      setBulkToast('Completed items in closed sprints are immutable.');
      setTimeout(() => setBulkToast(null), 3000);
      return;
    }

    if (!targetId) {
      const rootSiblings = items
        .filter((it) => !it.parent_id && it.id !== draggedId)
        .sort((a, b) => a.order_index - b.order_index);

      const prevRoot = rootSiblings.length > 0 ? rootSiblings[rootSiblings.length - 1] : null;
      const newOrderIndex = prevRoot
        ? calculateOrderIndex(prevRoot.order_index, null)
        : DEFAULT_ORDER_STEP;

      setItems((prev) =>
        prev.map((it) =>
          it.id === draggedId ? { ...it, parent_id: null, order_index: newOrderIndex } : it
        )
      );

      try {
        const res = await apiFetch('/api/v1/items', {
          method: 'PATCH',
          body: JSON.stringify({
            id: draggedId,
            parent_id: null,
            order_index: newOrderIndex,
            prev_order: prevRoot?.order_index,
          }),
        });
        if (!res.ok) {
          const parsedErr = await parseItemMutationError(res, 'Failed to move item');
          setMutationErrorToast(parsedErr);
          fetchData();
        }
      } catch (err) {
        setMutationErrorToast(toItemMutationError(err, 'Network error moving item'));
        fetchData();
      }
      return;
    }

    if (draggedId === targetId) return;
    const targetItem = items.find((it) => it.id === targetId);
    if (!targetItem) return;

    if (draggedItem.project_id !== targetItem.project_id) {
      setBulkToast('Cannot move items between different projects in the hierarchy tree.');
      setTimeout(() => setBulkToast(null), 4000);
      return;
    }

    if (isDescendantOf(allTreeItems, draggedId, targetId)) {
      setBulkToast('Cannot move an item into its own descendant.');
      setTimeout(() => setBulkToast(null), 3000);
      return;
    }

    if (position === 'inside') {
      const validation = validateHierarchyNesting(
        targetItem.item_type,
        draggedItem.item_type,
        draggedProjectSettings.hierarchy
      );
      if (!validation.valid) {
        setBulkToast(validation.message || 'Invalid hierarchy nesting');
        setTimeout(() => setBulkToast(null), 4000);
        return;
      }

      const existingChildren = items
        .filter((it) => it.parent_id === targetId && it.id !== draggedId)
        .sort((a, b) => a.order_index - b.order_index);

      const prevChild = existingChildren.length > 0 ? existingChildren[existingChildren.length - 1] : null;
      const newOrderIndex = prevChild
        ? calculateOrderIndex(prevChild.order_index, null)
        : DEFAULT_ORDER_STEP;

      setItems((prev) =>
        prev.map((it) =>
          it.id === draggedId ? { ...it, parent_id: targetId, order_index: newOrderIndex } : it
        )
      );

      expandTreeNode(targetId);

      try {
        const res = await apiFetch('/api/v1/items', {
          method: 'PATCH',
          body: JSON.stringify({
            id: draggedId,
            parent_id: targetId,
            order_index: newOrderIndex,
            prev_order: prevChild?.order_index,
          }),
        });
        if (!res.ok) {
          const parsedErr = await parseItemMutationError(res, 'Failed to reparent item');
          setMutationErrorToast(parsedErr);
          fetchData();
        }
      } catch (err) {
        setMutationErrorToast(toItemMutationError(err, 'Network error reparenting item'));
        fetchData();
      }
    } else {
      const newParentId = targetItem.parent_id;

      if (newParentId) {
        const parentItem = items.find((it) => it.id === newParentId);
        if (parentItem) {
          const validation = validateHierarchyNesting(
            parentItem.item_type,
            draggedItem.item_type,
            draggedProjectSettings.hierarchy
          );
          if (!validation.valid) {
            setBulkToast(validation.message || 'Invalid hierarchy nesting');
            setTimeout(() => setBulkToast(null), 4000);
            return;
          }
        }
      }

      const siblings = items
        .filter((it) => it.parent_id === newParentId && it.id !== draggedId)
        .sort((a, b) => a.order_index - b.order_index);

      const targetIdx = siblings.findIndex((s) => s.id === targetId);
      let newOrderIndex: number;
      let prevOrder: number | undefined;
      let nextOrder: number | undefined;

      if (position === 'before') {
        const prevSibling = targetIdx > 0 ? siblings[targetIdx - 1] : null;
        prevOrder = prevSibling?.order_index;
        nextOrder = targetItem.order_index;
        newOrderIndex = calculateOrderIndex(prevOrder, nextOrder);
      } else {
        const nextSibling = targetIdx < siblings.length - 1 ? siblings[targetIdx + 1] : null;
        prevOrder = targetItem.order_index;
        nextOrder = nextSibling?.order_index;
        newOrderIndex = calculateOrderIndex(prevOrder, nextOrder);
      }

      setItems((prev) =>
        prev.map((it) =>
          it.id === draggedId ? { ...it, parent_id: newParentId, order_index: newOrderIndex } : it
        )
      );

      try {
        const res = await apiFetch('/api/v1/items', {
          method: 'PATCH',
          body: JSON.stringify({
            id: draggedId,
            parent_id: newParentId,
            order_index: newOrderIndex,
            prev_order: prevOrder,
            next_order: nextOrder,
          }),
        });
        if (!res.ok) {
          const parsedErr = await parseItemMutationError(res, 'Failed to reorder item');
          setMutationErrorToast(parsedErr);
          fetchData();
        }
      } catch (err) {
        setMutationErrorToast(toItemMutationError(err, 'Network error reordering item'));
        fetchData();
      }
    }
  };

  const handleSaveModalItem = async (
    itemId: string,
    updates: Partial<WorkItem> & { override_guard?: boolean; override_capacity?: boolean }
  ) => {
    await saveModalItem({
      itemId,
      updates,
      items,
      editingItem,
      allProjects,
      projectSlug,
      tenantSlug,
      currentProjectId,
      setItems,
      setEditingItem,
      setBulkToast,
      onWarnings: (warnings) => setMutationWarningToast(warnings),
      fetchData,
      apiFetch,
    });
    invalidateCapacityRetryForItem(itemId);
  };

  const handleDeleteItem = async (itemId: string): Promise<boolean> => {
    const item = items.find((it) => it.id === itemId);
    if (item && isItemImmutableDueToCompletedSprint(item, projectSettings, availableSprintDefs)) {
      setBulkToast('Cannot delete locked items in closed sprints.');
      setTimeout(() => setBulkToast(null), 3000);
      return false;
    }
    setItems((prev) => prev.filter((it) => it.id !== itemId));
    try {
      const res = await apiFetch('/api/v1/items', {
        method: 'DELETE',
        body: JSON.stringify({ id: itemId }),
      });
      if (!res.ok) {
        const parsedErr = await parseItemMutationError(res, 'Failed to delete item');
        setMutationErrorToast(parsedErr);
        fetchData();
        broadcastItemMutation({ type: 'ITEMS_REFRESH', tenantSlug, projectId: currentProjectId, projectSlug });
        return false;
      }
      invalidateCapacityRetryForItem(itemId);
      broadcastItemMutation({ type: 'ITEM_DELETED', itemId, tenantSlug, projectId: currentProjectId });
      return true;
    } catch (err) {
      setMutationErrorToast(toItemMutationError(err, 'Network error deleting item'));
      fetchData();
      broadcastItemMutation({ type: 'ITEMS_REFRESH', tenantSlug, projectId: currentProjectId, projectSlug });
      return false;
    }
  };

  const handleSaveSprints = async (
    sprints: SprintDefinition[],
    options?: { alreadySyncedSprintIds?: Set<string> }
  ) => {
    if (isReadOnly) return;
    const currentProj = allProjects.find((p) => p.slug === projectSlug);
    const scopedProjectId = !isAllProjects ? (currentProj?.id ?? currentProjectId) : undefined;

    // Strip out-of-scope relational IDs (e.g. workspace-wide templates) so project writes never mutate shared sprints
    const sanitizedSprints = sprints.map((s) => {
      const outOfScopeMatch = s.id
        ? dbSprints.find((dbS) => dbS.id === s.id && !isDbSprintInProjectScope(dbS, scopedProjectId))
        : undefined;
      if (outOfScopeMatch) {
        return {
          ...s,
          id: s.name,
          project_id: scopedProjectId,
        };
      }
      return s;
    });

    const newSettings: ProjectSettings = normalizeProjectSettings({
      ...projectSettings,
      sprint_settings: {
        ...projectSettings.sprint_settings,
        sprints: sanitizedSprints,
      },
    });
    setProjectSettings(newSettings);
    try {
      const res = await apiFetch(`/api/v1/projects/${projectSlug}/settings`, {
        method: 'PUT',
        body: JSON.stringify({ settings: newSettings }),
      });
      if (!res.ok) {
        fetchData();
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || `Failed to save sprint settings (${res.status})`);
      } else {
        // Synchronize with tracker.sprints table strictly within target project scope
        const alreadySynced = options?.alreadySyncedSprintIds;
        const toDelete = dbSprints.filter(
          (dbS) =>
            isDbSprintInProjectScope(dbS, scopedProjectId) &&
            !alreadySynced?.has(dbS.id) &&
            !sanitizedSprints.some((s) => s.id === dbS.id || s.name === dbS.name)
        );
        for (const sDel of toDelete) {
          const delRes = await deleteSprintAction(tenantSlug, sDel.id);
          if (!delRes.success && delRes.error && !delRes.error.toLowerCase().includes('not found')) {
            throw new Error(delRes.error || `Failed to delete sprint ${sDel.name}`);
          }
        }

        // 2. Synchronize active and modified sprints
        for (const s of sanitizedSprints) {
          if (s.id && alreadySynced?.has(s.id)) {
            continue;
          }
          const resolvedStartedAt =
            s.start_date !== undefined ? (s.start_date || null) : (s.started_at || null);
          const resolvedEndsAt =
            s.end_date !== undefined ? (s.end_date || null) : (s.ends_at || null);

          const targetProjectId = scopedProjectId ?? s.project_id;
          const existingInDb = findProjectScopedDbSprint(dbSprints, s, targetProjectId);
          if (existingInDb) {
            const updateRes = await updateSprintAction(tenantSlug, existingInDb.id, {
              name: s.name,
              goal: s.goal !== undefined ? (s.goal || null) : undefined,
              status: s.status,
              is_active: s.status === 'active',
              started_at: resolvedStartedAt,
              ends_at: resolvedEndsAt,
              committed_points: s.committed_points,
            });
            if (!updateRes.success) {
              throw new Error(updateRes.error || `Failed to update sprint ${s.name}`);
            }
          } else {
            const createRes = await createSprintAction(tenantSlug, {
              name: s.name,
              goal: s.goal || null,
              project_id: scopedProjectId,
              status: s.status,
              is_active: s.status === 'active',
              started_at: resolvedStartedAt,
              ends_at: resolvedEndsAt,
              committed_points: s.committed_points,
            });
            if (!createRes.success) {
              throw new Error(createRes.error || `Failed to create sprint ${s.name}`);
            }
          }
        }

        setBulkToast('Sprint configurations saved.');
        setTimeout(() => setBulkToast(null), 3000);
        fetchData();
      }
    } catch (err) {
      console.error('Error saving sprint settings:', err);
      fetchData();
      throw err;
    }
  };

  const handleUpdateField = async (
    id: string,
    updates: Partial<WorkItem> & {
      metadata?: Record<string, any>;
      override_guard?: boolean;
      override_capacity?: boolean;
    }
  ): Promise<WorkItem | void> => {
    const fallbackItem =
      inspectorItemsRef.current.get(id) ||
      (selectedDrawerItem?.id === id ? selectedDrawerItem : undefined);
    const updatedItem = await executeWorkspaceFieldMutation({
      id,
      updates,
      items: itemsRef.current,
      fallbackItem,
      setItems,
      apiFetch,
      getItemProjectSettings,
      defaultStatuses: projectSettings.statuses,
      triggerGuardRejection,
      invalidateCapacityRetryForItem,
      onWarnings: (warnings) => setMutationWarningToast(warnings),
      fetchData,
      tenantSlug,
      currentProjectId,
    });
    if (updatedItem) {
      inspectorItemsRef.current.set(id, updatedItem);
      if (selectedDrawerItem?.id === id && !itemsRef.current.some((it) => it.id === id)) {
        selectDrawerItem(updatedItem);
      }
    }
    return updatedItem;
  };

  const handleSaveSprintLifecycle = async (sprintData: Partial<SprintDefinition>) => {
    try {
      if (!sprintData.name) return;
      const currentProj = allProjects.find((p) => p.slug === projectSlug);
      const scopedProjectId = !isAllProjects ? (currentProj?.id ?? currentProjectId) : undefined;
      const isNew = !sprintData.id || sprintData.id === 'new';

      if (!isNew && scopedProjectId) {
        const matchedDb = dbSprints.find((dbS) => dbS.id === sprintData.id);
        if (
          (matchedDb && !isDbSprintInProjectScope(matchedDb, scopedProjectId)) ||
          sprintData.project_id === null
        ) {
          throw new Error(
            'Workspace-wide sprint templates cannot be edited from a single project.'
          );
        }
      }

      let resolvedSprintId = sprintData.id;
      const existingScopedDb = !isNew
        ? findProjectScopedDbSprint(
            dbSprints,
            { id: sprintData.id || '', name: sprintData.name },
            scopedProjectId
          )
        : undefined;

      if (existingScopedDb) {
        const updateRes = await updateSprintAction(tenantSlug, existingScopedDb.id, {
          name: sprintData.name,
          goal: sprintData.goal,
          status: sprintData.status,
          is_active: sprintData.is_active,
          started_at: sprintData.started_at,
          ends_at: sprintData.ends_at,
          committed_points: sprintData.committed_points,
        });
        if (!updateRes.success) {
          throw new Error(updateRes.error || 'Failed to update sprint');
        }
        resolvedSprintId = existingScopedDb.id;
      } else if (!isNew && sprintData.id && UUID_REGEX.test(sprintData.id)) {
        const updateRes = await updateSprintAction(tenantSlug, sprintData.id, {
          name: sprintData.name,
          goal: sprintData.goal,
          status: sprintData.status,
          is_active: sprintData.is_active,
          started_at: sprintData.started_at,
          ends_at: sprintData.ends_at,
          committed_points: sprintData.committed_points,
        });

        // If sprint not found in relational table (legacy settings sprint), create it
        if (!updateRes.success) {
          if (updateRes.error?.toLowerCase().includes('not found') || updateRes.error?.includes('PGRST116')) {
            const createRes = await createSprintAction(tenantSlug, {
              name: sprintData.name,
              goal: sprintData.goal,
              project_id: scopedProjectId,
              status: sprintData.status,
              is_active: sprintData.is_active,
              started_at: sprintData.started_at,
              ends_at: sprintData.ends_at,
              committed_points: sprintData.committed_points,
            });
            if (createRes.success && createRes.data) {
              resolvedSprintId = createRes.data.id;
            } else {
              throw new Error(createRes.error || 'Failed to create sprint in relational storage');
            }
          } else {
            throw new Error(updateRes.error || 'Failed to update sprint');
          }
        }
      } else {
        // New sprint or confirmed settings-only sprint with non-UUID identifier: create directly
        const createRes = await createSprintAction(tenantSlug, {
          name: sprintData.name,
          goal: sprintData.goal,
          project_id: scopedProjectId,
          status: sprintData.status,
          is_active: sprintData.is_active,
          started_at: sprintData.started_at,
          ends_at: sprintData.ends_at,
          committed_points: sprintData.committed_points,
        });
        if (!createRes.success || !createRes.data) {
          throw new Error(createRes.error || 'Failed to create sprint in relational storage');
        }
        resolvedSprintId = createRes.data.id;
      }

      const existing = [...(projectSettings.sprint_settings?.sprints || [])];
      const idx = existing.findIndex((s) => s.id === sprintData.id || s.name === sprintData.name);
      const oldSprint = idx >= 0 ? existing[idx] : null;

      // If renaming currently selected sprint on canvas, update selectedSprint so canvas isn't emptied
      if (oldSprint && oldSprint.name && sprintData.name && oldSprint.name !== sprintData.name) {
        if (selectedSprint === oldSprint.name) {
          setSelectedSprint(sprintData.name);
        }
      }

      const updatedSprintDef: SprintDefinition = {
        id: resolvedSprintId && resolvedSprintId !== 'new' ? resolvedSprintId : sprintData.name,
        name: sprintData.name,
        status: sprintData.status || 'planned',
        goal: sprintData.goal,
        started_at: sprintData.started_at,
        ends_at: sprintData.ends_at,
        start_date: sprintData.start_date || (sprintData.started_at ? String(sprintData.started_at).slice(0, 10) : undefined),
        end_date: sprintData.end_date || (sprintData.ends_at ? String(sprintData.ends_at).slice(0, 10) : undefined),
        committed_points: sprintData.committed_points,
      } as SprintDefinition;

      if (idx >= 0) {
        existing[idx] = { ...existing[idx], ...updatedSprintDef };
      } else {
        existing.push(updatedSprintDef);
      }

      const syncedIds =
        resolvedSprintId && resolvedSprintId !== 'new'
          ? new Set([resolvedSprintId])
          : undefined;
      await handleSaveSprints(existing, syncedIds ? { alreadySyncedSprintIds: syncedIds } : undefined);
      await fetchData();
    } catch (err: any) {
      console.error('Failed to save sprint:', err);
      throw err;
    }
  };

  const handleDeleteSprintLifecycle = async (sprintId: string) => {
    try {
      const currentProj = allProjects.find((p) => p.slug === projectSlug);
      const scopedProjectId = !isAllProjects ? (currentProj?.id ?? currentProjectId) : undefined;
      if (scopedProjectId) {
        const matchedDb = dbSprints.find((dbS) => dbS.id === sprintId || dbS.name === sprintId);
        if (matchedDb && !isDbSprintInProjectScope(matchedDb, scopedProjectId)) {
          throw new Error(
            'Workspace-wide sprint templates cannot be deleted from a single project.'
          );
        }
      }

      const targetSprint =
        (projectSettings.sprint_settings?.sprints || []).find(
          (s) => s.id === sprintId || s.name === sprintId
        ) || (dbSprints || []).find((s) => s.id === sprintId || s.name === sprintId);
      const sprintName = targetSprint?.name || sprintId;

      // 1. Relational sprint deletion (tolerate 'not found' for legacy sprints)
      const deleteRes = await deleteSprintAction(tenantSlug, sprintId).catch((e) => ({
        success: false,
        error: e.message || String(e),
      }));
      if (!deleteRes.success && deleteRes.error && !deleteRes.error.toLowerCase().includes('not found')) {
        throw new Error(deleteRes.error || 'Failed to delete relational sprint');
      }

      // 2. Disassociate any items still assigned to this sprint (handles legacy settings sprints)
      const assignedItems = items.filter(
        (it) => it.metadata?.sprint === sprintName || it.metadata?.sprint === sprintId
      );
      if (assignedItems.length > 0) {
        await Promise.all(
          assignedItems.map(async (it) => {
            const nextMeta = {
              ...(it.metadata || {}),
              sprint: null,
              sprint_id: null,
            };
            const res = await apiFetch('/api/v1/items', {
              method: 'PATCH',
              body: JSON.stringify({
                id: it.id,
                metadata: nextMeta,
              }),
            });
            if (!res.ok) {
              const err = await res.json().catch(() => ({}));
              throw new Error(err.error || `Failed to disassociate work item ${it.id} (${res.status})`);
            }
          })
        );
      }

      // 3. Remove sprint from legacy settings definition
      const existing = (projectSettings.sprint_settings?.sprints || []).filter((s) => {
        const matches = s.id === sprintId || s.name === sprintId;
        if (matches && (selectedSprint === s.name || selectedSprint === sprintId)) {
          setSelectedSprint('all');
        }
        return !matches;
      });
      await handleSaveSprints(existing);
      await fetchData();
    } catch (err: any) {
      console.error('Failed to delete sprint:', err);
      throw err;
    }
  };

  const handleToggleSelectItem = useCallback(
    (
      itemId: string,
      e?: React.MouseEvent | React.ChangeEvent,
      listContext?: WorkItem[],
      cascade = false
    ) => {
      const isShiftKey = Boolean((e as React.MouseEvent)?.shiftKey);
      const pool = listContext || items;

      setSelectedItemIds((prev) => {
        const result = computeToggledSelection({
          prev,
          itemId,
          lastSelectedId: lastSelectedIdRef.current,
          isShiftKey,
          pool,
          allItems: items,
          cascade,
        });
        lastSelectedIdRef.current = result.nextLastSelectedId;
        return result.next;
      });
    },
    [items]
  );

  const handleSelectAllInPool = useCallback((poolItems: WorkItem[]) => {
    setSelectedItemIds((prev) => {
      const next = new Set(prev);
      const allSelected = poolItems.length > 0 && poolItems.every((it) => next.has(it.id));
      if (allSelected) {
        poolItems.forEach((it) => next.delete(it.id));
      } else {
        poolItems.forEach((it) => next.add(it.id));
      }
      return next;
    });
  }, []);

  const handleDeselectAll = useCallback(() => {
    setSelectedItemIds(new Set());
    lastSelectedIdRef.current = null;
  }, []);

  const handleBulkMoveSprint = async (targetSprint: string | null) => {
    const selectedList = items.filter((it) => selectedItemIds.has(it.id));
    const mutableSelected = selectedList.filter(
      (it) => !isItemImmutableDueToCompletedSprint(it, getItemProjectSettings(it), rawSprintDefsForCollapse)
    );
    if (mutableSelected.length === 0) {
      if (selectedList.length > 0) {
        setBulkToast('Completed items in completed sprints are locked and cannot be moved.');
        setTimeout(() => setBulkToast(null), 3500);
      }
      return;
    }
    if (mutableSelected.length < selectedList.length) {
      setBulkToast(
        `Moving ${mutableSelected.length} items. Skipped ${selectedList.length - mutableSelected.length} locked items.`
      );
      setTimeout(() => setBulkToast(null), 3500);
    }

    // Reuse single-item preflight + SprintGuardrailModal swap + server descendant cascade when 1 item is selected
    if (mutableSelected.length === 1) {
      setIsBulkApplying(true);
      try {
        const moved = await handleUpdateItemSprint(mutableSelected[0].id, targetSprint);
        if (moved) {
          setSelectedItemIds(new Set());
          lastSelectedIdRef.current = null;
          setBulkToast(
            targetSprint && targetSprint !== '__none__'
              ? `Moved "${mutableSelected[0].title}" to ${targetSprint}`
              : `Moved "${mutableSelected[0].title}" to Backlog`
          );
          setTimeout(() => setBulkToast(null), 2500);
          broadcastItemMutation({ type: 'ITEMS_REFRESH' });
        }
      } finally {
        setIsBulkApplying(false);
      }
      return;
    }

    // Expand multi-select with mutable descendants so parent moves in flat view never strand child tasks
    const mutableItems = expandMutableSprintMoveItems(
      mutableSelected,
      items,
      getItemProjectSettings,
      rawSprintDefsForCollapse
    );

    const isMovingToBacklog = !targetSprint || targetSprint === '__none__';
    const targetSprintName = isMovingToBacklog ? null : targetSprint;
    const targetProjectIds = new Set(mutableItems.map((it) => it.project_id).filter(Boolean));

    if (targetSprintName) {
      const singleProjectIdForMove =
        targetProjectIds.size === 1 ? Array.from(targetProjectIds)[0] : null;
      const isLegacySameProject =
        Boolean(singleProjectIdForMove) &&
        !isConfiguredWorkspaceSprint(targetSprintName) &&
        isExistingLegacySprintInProject(targetSprintName, singleProjectIdForMove);
      const validation = validateSprintMoveIntake({
        itemsToMove: mutableItems,
        allItems: items,
        targetSprintName,
        resolveTargetSprint: resolveTargetSprintCallback,
        getProjectSettings: getItemProjectSettings,
        requireTargetSprint:
          (isAllProjects && !isLegacySameProject) ||
          targetProjectIds.size > 1 ||
          isConfiguredWorkspaceSprint(targetSprintName),
        getProjectName: getProjectDisplayName,
      });
      if (!validation.ok) {
        if (validation.overflow) {
          setBulkToast(
            `Sprint capacity exceeded for "${targetSprintName}": free ${validation.overflow.requiredEjectionPoints} pts or move a single item to swap.`
          );
        } else {
          setBulkToast(validation.error || 'Items rejected by sprint guardrail policy.');
        }
        setTimeout(() => setBulkToast(null), 4500);
        return;
      }
    }

    const isSingleProject = targetProjectIds.size === 1;
    const singleProjectId = isSingleProject ? Array.from(targetProjectIds)[0] : null;

    // Resolve target sprint definition using unified helper scoped to project
    const { targetSprintDef, targetSprintId, isTargetActive } = resolveTargetSprintCallback(
      targetSprintName,
      singleProjectId
    );

    const effectiveIsTargetActive = isSingleProject
      ? isTargetActive
      : Array.from(targetProjectIds).some((pId) => resolveTargetSprintCallback(targetSprintName, pId).isTargetActive);

    const mutableIds = mutableItems.map((it) => it.id);
    const idSet = new Set(mutableIds);

    // Eliminate optimistic state rollback:
    // Do NOT mutate items optimistically prior to mutation confirmation.
    // Instead, indicate bulk operation is in progress via isBulkApplying.
    setIsBulkApplying(true);
    try {
      let bulkPayload: any;

      if (!isSingleProject) {
        // Heterogeneous bulk move (Modality B): each item gets its project-resolved sprint_id and metadata
        bulkPayload = {
          items: mutableItems.map((it) => {
            const itemResolved = resolveTargetSprintCallback(targetSprintName, it.project_id);
            const newMeta = { ...(it.metadata || {}) };
            if (targetSprintName) {
              newMeta.sprint = itemResolved.targetSprintDef?.name || targetSprintName;
              if (itemResolved.targetSprintId) {
                newMeta.sprint_id = itemResolved.targetSprintId;
              } else {
                delete newMeta.sprint_id;
              }
              if (itemResolved.isTargetActive) {
                newMeta.added_mid_sprint = true;
                newMeta.governance_bypass = true;
              } else {
                delete newMeta.added_mid_sprint;
                delete newMeta.governance_bypass;
              }
            } else {
              delete newMeta.sprint;
              delete newMeta.sprint_id;
              delete newMeta.added_mid_sprint;
              delete newMeta.governance_bypass;
            }
            return {
              id: it.id,
              sprint_id: targetSprintName ? itemResolved.targetSprintId : null,
              governance_bypass: itemResolved.isTargetActive ? true : undefined,
              metadata: newMeta,
            };
          }),
          governance_bypass: effectiveIsTargetActive ? true : undefined,
        };
      } else {
        // Uniform bulk move (Modality A) for single project
        const payloadUpdates: Record<string, any> = {
          metadata: {
            sprint: targetSprintName,
          },
        };

        if (isMovingToBacklog) {
          payloadUpdates.sprint_id = null;
          payloadUpdates.metadata.sprint_id = null;
        } else {
          payloadUpdates.sprint_id = targetSprintId;
          if (targetSprintId) {
            payloadUpdates.metadata.sprint_id = targetSprintId;
          } else {
            payloadUpdates.metadata.sprint_id = null;
          }
        }

        if (effectiveIsTargetActive) {
          payloadUpdates.governance_bypass = true;
          payloadUpdates.metadata.governance_bypass = true;
          payloadUpdates.metadata.added_mid_sprint = true;
        }

        bulkPayload = {
          ids: mutableIds,
          governance_bypass: effectiveIsTargetActive ? true : undefined,
          updates: payloadUpdates,
        };
      }

      const res = await apiFetch('/api/v1/items/bulk-update', {
        method: 'POST',
        body: JSON.stringify(bulkPayload),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setBulkToast(`Failed to move sprint: ${err.error || 'Server rejected update'}`);
        setTimeout(() => setBulkToast(null), 4000);
        return;
      }

      const data = await res.json().catch(() => ({}));
      if (data?.success === false || (typeof data?.updated_count === 'number' && data.updated_count === 0)) {
        setBulkToast(`Failed to move sprint: ${data?.error || 'No items were updated.'}`);
        setTimeout(() => setBulkToast(null), 4000);
        return;
      }
      const returnedItems: WorkItem[] = Array.isArray(data?.items) ? data.items : [];
      const returnedItemMap = new Map<string, WorkItem>(returnedItems.map((it: WorkItem) => [it.id, it]));

      // Mutation succeeded: apply updated sprint state now
      setItems((prev) =>
        prev.map((it) => {
          if (!idSet.has(it.id)) return it;

          const serverUpdated = returnedItemMap.get(it.id);
          if (serverUpdated) {
            return {
              ...it,
              ...serverUpdated,
              metadata: serverUpdated.metadata || {},
            };
          }

          // Fallback per-item sprint resolution if server did not return items
          const itemResolved = resolveTargetSprintCallback(targetSprintName, it.project_id);
          const newMeta = { ...(it.metadata || {}) };
          if (targetSprintName) {
            newMeta.sprint = itemResolved.targetSprintDef?.name || targetSprintName;
            if (itemResolved.targetSprintId) {
              newMeta.sprint_id = itemResolved.targetSprintId;
            } else {
              delete newMeta.sprint_id;
            }
            if (itemResolved.isTargetActive) {
              newMeta.added_mid_sprint = true;
              newMeta.governance_bypass = true;
            } else {
              delete newMeta.added_mid_sprint;
              delete newMeta.governance_bypass;
            }
          } else {
            delete newMeta.sprint;
            delete newMeta.sprint_id;
            delete newMeta.added_mid_sprint;
            delete newMeta.governance_bypass;
          }
          return {
            ...it,
            sprint_id: targetSprintName ? itemResolved.targetSprintId : null,
            metadata: newMeta,
          };
        })
      );

      setBulkToast(
        `Moved ${mutableIds.length} items to ${targetSprintDef?.name || targetSprintName || 'Backlog'}.`
      );
      setTimeout(() => setBulkToast(null), 3000);
      setSelectedItemIds(new Set());
    } catch (err: any) {
      setBulkToast(`Network error moving items: ${err?.message || 'Failed to communicate with server'}`);
      setTimeout(() => setBulkToast(null), 4000);
    } finally {
      setIsBulkApplying(false);
    }
  };

  const handleBulkChangeProject = async (targetProjectId: string) => {
    const selectedList = items.filter((it) => selectedItemIds.has(it.id));
    if (selectedList.length === 0 || !targetProjectId) return;

    const lockedItems = selectedList.filter((it) =>
      isItemImmutableDueToCompletedSprint(it, projectSettings, availableSprintDefs)
    );
    if (lockedItems.length > 0) {
      setBulkToast(
        `Cannot change project: ${lockedItems.length} item(s) are locked in completed sprints.`
      );
      setTimeout(() => setBulkToast(null), 4000);
      return;
    }

    const targetProj = allProjects.find(
      (p) => p.id === targetProjectId || p.slug === targetProjectId
    );
    const targetProjectName = targetProj ? targetProj.name : 'new project';

    setIsBulkApplying(true);
    try {
      const selectedIds = selectedList.map((it) => it.id);
      const res = await bulkReassignProjects(selectedIds, targetProjectId, tenantSlug);

      if (!res.success) {
        setBulkToast(`Failed to change project: ${res.error || 'Server rejected migration'}`);
        setTimeout(() => setBulkToast(null), 4000);
      } else {
        // Optimistically remove migrated items and their descendants from local state
        const { getDescendantIds } = await import('@/lib/tree');
        const allDescendantIds = new Set<string>();
        for (const id of selectedIds) {
          getDescendantIds(items, id).forEach((d) => allDescendantIds.add(d));
        }
        const removeSet = new Set([...selectedIds, ...allDescendantIds]);
        setItems((prev) => prev.filter((it) => !removeSet.has(it.id)));

        const movedCount = res.updatedCount || selectedIds.length;
        setBulkToast(`Moved ${movedCount} items to ${targetProjectName}.`);
        setTimeout(() => setBulkToast(null), 3000);
        setSelectedItemIds(new Set());
        fetchData();

        const selectedProjectIds = Array.from(
          new Set(
            items
              .filter((it) => selectedItemIds.has(it.id) && it.project_id)
              .map((it) => it.project_id)
          )
        );
        if (currentProjectId && !selectedProjectIds.includes(currentProjectId)) {
          selectedProjectIds.push(currentProjectId);
        }

        broadcastItemMutation({
          type: 'ITEMS_REFRESH',
          tenantSlug,
          projectId: targetProjectId,
          sourceProjectId: currentProjectId || selectedProjectIds[0],
          sourceProjectIds: selectedProjectIds,
        });
      }
    } catch (err: any) {
      setBulkToast(`Error changing project: ${err?.message || 'Failed to communicate with server'}`);
      setTimeout(() => setBulkToast(null), 4000);
    } finally {
      setIsBulkApplying(false);
    }
  };

  const handleBulkSetStatus = async (
    targetStatus: string,
    options?: { override_guard?: boolean }
  ) => {
    const selectedList = itemsRef.current.filter((it) => selectedItemIds.has(it.id));
    const mutableItems = selectedList.filter(
      (it) => !isItemImmutableDueToCompletedSprint(it, projectSettings, availableSprintDefs)
    );
    if (mutableItems.length === 0) {
      if (selectedList.length > 0) {
        setBulkToast('Completed items in completed sprints are locked and cannot be changed.');
        setTimeout(() => setBulkToast(null), 3500);
      }
      return;
    }

    const mutableIds = mutableItems.map((it) => it.id);
    const idSet = new Set(mutableIds);
    const previousStatuses = new Map(mutableItems.map((it) => [it.id, it.status]));
    const expectedSnapshots = Object.fromEntries(
      mutableItems.map((it) => [it.id, captureCapacityRetrySnapshot(it)])
    );

    setMutationErrorToast(null);
    setPendingCapacityRetry(null);
    setMutationWarningToast(null);
    setItems((prev) =>
      prev.map((it) => (idSet.has(it.id) ? { ...it, status: targetStatus } : it))
    );

    setIsBulkApplying(true);
    try {
      const res = await apiFetch('/api/v1/items/bulk', {
        method: 'PATCH',
        body: JSON.stringify({
          ids: mutableIds,
          updates: { status: targetStatus },
          ...(options?.override_guard ? { override_guard: true } : {}),
        }),
      });
      if (!res.ok) {
        const parsedErr = await parseItemMutationError(res, 'Failed to update status');
        setItems((prev) =>
          prev.map((it) =>
            previousStatuses.has(it.id) ? { ...it, status: previousStatuses.get(it.id)! } : it
          )
        );
        if (parsedErr.code === 'GUARD_REJECTED' && !(parsedErr.overridable === true && isWorkspaceAdmin)) {
          const msg = formatGuardRejectionMessage(
            targetStatus,
            parsedErr.errors || parsedErr.error,
            projectSettings.statuses
          );
          setGuardToast({
            message: msg,
            errors: Array.isArray(parsedErr.errors) ? parsedErr.errors : undefined,
          });
          setGuardRejectedItemIds(new Set(mutableIds));
          setTimeout(() => {
            setGuardRejectedItemIds(new Set());
          }, 3000);
        } else {
          setMutationErrorToast(parsedErr);
          if (parsedErr.overridable === true && isWorkspaceAdmin) {
            setPendingCapacityRetry({
              itemId: mutableIds[0],
              itemIds: mutableIds,
              kind: 'bulk_status',
              expectedSnapshot: expectedSnapshots[mutableIds[0]],
              expectedSnapshots,
              retry: () => handleBulkSetStatus(targetStatus, { override_guard: true }),
            });
          }
        }
      } else {
        const data = await res.json().catch(() => null);
        if (Array.isArray(data?.items)) {
          const byId = new Map(data.items.map((it: WorkItem) => [it.id, it]));
          setItems((prev) => prev.map((it) => (byId.has(it.id) ? { ...it, ...byId.get(it.id)! } : it)));
        }
        const warnings = parseMutationWarnings(data);
        if (warnings.length > 0) {
          setMutationWarningToast(warnings);
        }
        mutableIds.forEach(invalidateCapacityRetryForItem);
        setBulkToast(`Updated status for ${mutableIds.length} items.`);
        setTimeout(() => setBulkToast(null), 3000);
        setSelectedItemIds(new Set());
      }
    } catch (err: any) {
      setItems((prev) =>
        prev.map((it) =>
          previousStatuses.has(it.id) ? { ...it, status: previousStatuses.get(it.id)! } : it
        )
      );
      setMutationErrorToast(toItemMutationError(err, 'Network error updating status'));
    } finally {
      setIsBulkApplying(false);
    }
  };

  const handleBulkAssign = async (
    assignee: string | null,
    options?: { override_guard?: boolean }
  ) => {
    const selectedList = itemsRef.current.filter((it) => selectedItemIds.has(it.id));
    const mutableItems = selectedList.filter(
      (it) => !isItemImmutableDueToCompletedSprint(it, projectSettings, availableSprintDefs)
    );
    if (mutableItems.length === 0) {
      if (selectedList.length > 0) {
        setBulkToast('Completed items in completed sprints are locked.');
        setTimeout(() => setBulkToast(null), 3500);
      }
      return;
    }

    const mutableIds = mutableItems.map((it) => it.id);
    const idSet = new Set(mutableIds);
    const previousAssignees = new Map(mutableItems.map((it) => [it.id, it.assignee ?? null]));
    const expectedSnapshots = Object.fromEntries(
      mutableItems.map((it) => [it.id, captureCapacityRetrySnapshot(it)])
    );

    setMutationErrorToast(null);
    setPendingCapacityRetry(null);
    setMutationWarningToast(null);
    setItems((prev) =>
      prev.map((it) => (idSet.has(it.id) ? { ...it, assignee: assignee || null } : it))
    );

    setIsBulkApplying(true);
    try {
      const res = await apiFetch('/api/v1/items/bulk', {
        method: 'PATCH',
        body: JSON.stringify({
          ids: mutableIds,
          updates: { assignee: assignee || null },
          ...(options?.override_guard ? { override_guard: true } : {}),
        }),
      });
      if (!res.ok) {
        const parsedErr = await parseItemMutationError(res, 'Failed to assign items');
        setItems((prev) =>
          prev.map((it) =>
            previousAssignees.has(it.id) ? { ...it, assignee: previousAssignees.get(it.id)! } : it
          )
        );
        setMutationErrorToast(parsedErr);
        if (parsedErr.overridable === true && isWorkspaceAdmin) {
          setPendingCapacityRetry({
            itemId: mutableIds[0],
            itemIds: mutableIds,
            kind: 'bulk_assign',
            expectedSnapshot: expectedSnapshots[mutableIds[0]],
            expectedSnapshots,
            retry: () => handleBulkAssign(assignee, { override_guard: true }),
          });
        }
      } else {
        const data = await res.json().catch(() => null);
        if (Array.isArray(data?.items)) {
          const byId = new Map(data.items.map((it: WorkItem) => [it.id, it]));
          setItems((prev) => prev.map((it) => (byId.has(it.id) ? { ...it, ...byId.get(it.id)! } : it)));
        }
        const warnings = parseMutationWarnings(data);
        if (warnings.length > 0) {
          setMutationWarningToast(warnings);
        }
        mutableIds.forEach(invalidateCapacityRetryForItem);
        setBulkToast(`Assigned ${mutableIds.length} items to ${assignee || 'Unassigned'}.`);
        setTimeout(() => setBulkToast(null), 3000);
        setSelectedItemIds(new Set());
      }
    } catch (err: any) {
      setItems((prev) =>
        prev.map((it) =>
          previousAssignees.has(it.id) ? { ...it, assignee: previousAssignees.get(it.id)! } : it
        )
      );
      setMutationErrorToast(toItemMutationError(err, 'Network error assigning items'));
    } finally {
      setIsBulkApplying(false);
    }
  };

  const handleBulkAdjustPoints = async (points: number | null) => {
    const selectedList = items.filter((it) => selectedItemIds.has(it.id));
    const mutableItems = selectedList.filter(
      (it) => !isItemImmutableDueToCompletedSprint(it, projectSettings, availableSprintDefs)
    );
    if (mutableItems.length === 0) {
      if (selectedList.length > 0) {
        setBulkToast('Completed items in completed sprints are locked.');
        setTimeout(() => setBulkToast(null), 3500);
      }
      return;
    }

    const mutableIds = mutableItems.map((it) => it.id);
    const idSet = new Set(mutableIds);

    setItems((prev) =>
      prev.map((it) => {
        if (!idSet.has(it.id)) return it;
        const newMeta = { ...(it.metadata || {}) };
        if (points !== null) {
          newMeta.story_points = points;
        } else {
          delete newMeta.story_points;
          delete newMeta.points;
        }
        return { ...it, metadata: newMeta };
      })
    );

    setIsBulkApplying(true);
    try {
      const res = await apiFetch('/api/v1/items/bulk', {
        method: 'PATCH',
        body: JSON.stringify({
          ids: mutableIds,
          updates: {
            metadata: { story_points: points },
          },
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setBulkToast(`Failed to update points: ${err.error || 'Server rejected update'}`);
        setTimeout(() => setBulkToast(null), 4000);
        fetchData();
      } else {
        setBulkToast(`Updated story points for ${mutableIds.length} items.`);
        setTimeout(() => setBulkToast(null), 3000);
        setSelectedItemIds(new Set());
      }
    } catch (err: any) {
      setBulkToast(`Network error: ${err?.message || 'Failed to communicate with server'}`);
      setTimeout(() => setBulkToast(null), 4000);
      fetchData();
    } finally {
      setIsBulkApplying(false);
    }
  };

  const handleBulkDelete = () => {
    const selectedList = items.filter((it) => selectedItemIds.has(it.id));
    const mutableItems = selectedList.filter(
      (it) => !isItemImmutableDueToCompletedSprint(it, projectSettings, availableSprintDefs)
    );
    if (mutableItems.length === 0) {
      if (selectedList.length > 0) {
        setBulkToast('Cannot delete locked items in completed sprints.');
        setTimeout(() => setBulkToast(null), 3500);
      }
      return;
    }

    setItemsToBulkDelete(mutableItems);
    setIsBulkDeleteModalOpen(true);
  };

  const handleConfirmBulkDelete = async () => {
    const currentProj = allProjects.find((p) => p.slug === projectSlug);
    const validItems = itemsToBulkDelete.filter(
      (it) => !currentProj?.id || it.project_id === currentProj.id
    );
    const mutableIds = validItems.map((it) => it.id);
    if (mutableIds.length === 0) {
      setIsBulkDeleteModalOpen(false);
      setItemsToBulkDelete([]);
      return;
    }
    const idSet = new Set(mutableIds);

    setItems((prev) => prev.filter((it) => !idSet.has(it.id)));
    setIsBulkApplying(true);
    try {
      const res = await apiFetch('/api/v1/items/bulk', {
        method: 'DELETE',
        body: JSON.stringify({
          ids: mutableIds,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setBulkToast(`Failed to delete items: ${err.error || 'Server rejected update'}`);
        setTimeout(() => setBulkToast(null), 4000);
        fetchData();
      } else {
        setBulkToast(`Deleted ${mutableIds.length} items.`);
        setTimeout(() => setBulkToast(null), 3000);
        setSelectedItemIds(new Set());
        setIsBulkDeleteModalOpen(false);
        setItemsToBulkDelete([]);
      }
    } catch (err: any) {
      setBulkToast(`Network error: ${err?.message || 'Failed to communicate with server'}`);
      setTimeout(() => setBulkToast(null), 4000);
      fetchData();
    } finally {
      setIsBulkApplying(false);
    }
  };

  // Drag and Drop Handlers
  const handleDragStart = (e: React.DragEvent, item: WorkItem) => {
    if (isReadOnly || isItemImmutableDueToCompletedSprint(item, projectSettings, availableSprintDefs)) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.setData('text/plain', item.id);
    e.dataTransfer.effectAllowed = 'move';
    setDraggedItemId(item.id);
  };

  const handleDragOverCard = (e: React.DragEvent, colId: string, index: number) => {
    if (isReadOnly) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    setDragOverTarget({ colId, index });
  };

  const handleDragEnd = () => {
    setDraggedItemId(null);
    setDragOverTarget(null);
  };

  const handleDrop = async (e: React.DragEvent, targetColId: string, dropIndex?: number) => {
    e.preventDefault();
    if (isReadOnly) return;
    const itemId = e.dataTransfer.getData('text/plain') || draggedItemId;
    if (!itemId) return;

    const item = items.find((i) => i.id === itemId);
    if (!item) return;

    if (isItemImmutableDueToCompletedSprint(item, projectSettings, availableSprintDefs)) {
      setDraggedItemId(null);
      setDragOverTarget(null);
      return;
    }

    const allColItems = items
      .filter((it) => it.status === targetColId && it.id !== itemId)
      .sort((a, b) => a.order_index - b.order_index);

    const visibleColItems = items
      .filter((it) => {
        if (it.status !== targetColId) return false;
        if (!effectiveSelectedLevels.includes(it.item_type)) return false;
        if (selectedSprint !== 'all') {
          if (selectedSprint === '__none__') {
            return !it.metadata?.sprint;
          }
          return it.metadata?.sprint === selectedSprint;
        }
        return true;
      })
      .sort((a, b) => a.order_index - b.order_index);

    let prevItem: WorkItem | null = null;
    let nextItem: WorkItem | null = null;

    if (
      typeof dropIndex === 'number' &&
      dropIndex >= 0 &&
      dropIndex < visibleColItems.length
    ) {
      const targetCard = visibleColItems[dropIndex];
      const targetPos = allColItems.findIndex((it) => it.id === targetCard.id);
      if (targetPos >= 0) {
        prevItem = targetPos > 0 ? allColItems[targetPos - 1] : null;
        nextItem = allColItems[targetPos];
      } else {
        prevItem = allColItems.length > 0 ? allColItems[allColItems.length - 1] : null;
        nextItem = null;
      }
    } else {
      prevItem = allColItems.length > 0 ? allColItems[allColItems.length - 1] : null;
      nextItem = null;
    }

    setDraggedItemId(null);
    setDragOverTarget(null);

    initiateStatusChange(itemId, targetColId, prevItem?.order_index, nextItem?.order_index);
  };

  const handleDropOnColEnd = (e: React.DragEvent, colId: string) => {
    handleDrop(e, colId, undefined);
  };

  // Column Collapse Toggles
  const toggleCollapseSideways = (colId: string) => {
    setCollapsedSideways((prev) => {
      const next = new Set(prev);
      if (next.has(colId)) next.delete(colId);
      else next.add(colId);
      return next;
    });
  };

  const toggleCollapseUp = (colId: string) => {
    setCollapsedUp((prev) => {
      const next = new Set(prev);
      if (next.has(colId)) next.delete(colId);
      else next.add(colId);
      return next;
    });
  };

  const collapseAllColumns = () => {
    if (boardOrientation === 'stack') {
      setCollapsedUp(new Set(projectSettings.statuses.map((s) => s.id)));
    } else {
      setCollapsedSideways(new Set(projectSettings.statuses.map((s) => s.id)));
    }
  };

  const expandAllColumns = () => {
    if (boardOrientation === 'stack') {
      setCollapsedUp(new Set());
    } else {
      setCollapsedSideways(new Set());
    }
  };

  // Filter Options and Lookups
  const statusFilterOptions = useMemo(() => {
    return projectSettings.statuses.map((s) => {
      const normalizedId = (s.id || '').toLowerCase().trim();
      return {
        id: s.id,
        label: s.label,
        color: s.color,
        count: items.filter((it) => (it.status || '').toLowerCase().trim() === normalizedId).length,
      };
    });
  }, [projectSettings.statuses, items]);

  const levelFilterOptions = useMemo(() => {
    return projectSettings.hierarchy.map((h) => {
      const normalizedType = (h.type || '').toLowerCase().trim();
      return {
        id: h.type,
        label: h.label,
        color: getHierarchyLevelColor(h.type, projectSettings.hierarchy).hex,
        count: items.filter((it) => (it.item_type || '').toLowerCase().trim() === normalizedType).length,
      };
    });
  }, [projectSettings.hierarchy, items]);

  const assigneeFilterOptions = useMemo(() => {
    const unassignedCount = items.filter((it) => !it.assignee).length;
    const canonicalAssignees = Array.from(
      new Set(
        [
          ...items.map((it) => normalizeAssignee(it.assignee)),
          ...workspaceMembers.map((m) => normalizeAssignee(m.full_name)),
        ].filter(Boolean) as string[]
      )
    );

    return [
      { id: '__unassigned__', label: 'Unassigned', count: unassignedCount },
      ...canonicalAssignees.sort().map((name) => ({
        id: name,
        label: name,
        count: items.filter((it) => normalizeAssignee(it.assignee) === name).length,
      })),
    ];
  }, [workspaceMembers, items]);

  const effectiveTreeAssignees = useMemo(() => {
    if (treeSelectedAssignees !== null) return treeSelectedAssignees;
    return assigneeFilterOptions.map((o) => o.id);
  }, [treeSelectedAssignees, assigneeFilterOptions]);

  const knownStatusIds = useMemo(
    () => new Set(projectSettings.statuses.map((s) => s.id)),
    [projectSettings.statuses]
  );

  const unmappedItems = useMemo(
    () =>
      items
        .filter((it) => {
          if (knownStatusIds.has(it.status)) return false;
          if (!effectiveSelectedLevels.includes(it.item_type)) return false;
          if (selectedSprint !== 'all') {
            if (selectedSprint === '__none__') {
              return !it.metadata?.sprint;
            }
            return it.metadata?.sprint === selectedSprint;
          }
          return true;
        })
        .sort((a, b) => a.order_index - b.order_index),
    [items, knownStatusIds, effectiveSelectedLevels, selectedSprint]
  );

  const handleCreateItem = async (payload: QuickAddPayload) => {
    if (isReadOnly) return;
    try {
      const res = await apiFetch('/api/v1/items', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.item) {
          setItems((prev) => [...prev, data.item]);
          broadcastItemMutation({ type: 'ITEM_CREATED', item: data.item, tenantSlug, projectId: data.item?.project_id || currentProjectId });
          return data.item;
        }
      } else {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Failed to create work item');
      }
    } catch (err) {
      console.error('Error creating item:', err);
      throw err;
    }
  };

  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [isManageSprintsOpen, setIsManageSprintsOpen] = useState(false);

  // Global Keyboard Shortcuts for Quick Add
  useEffect(() => {
    if (isReadOnly) return;

    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key !== 'c' && e.key !== 'n' && e.key !== 'C' && e.key !== 'N') return;

      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl) {
        const tag = activeEl.tagName?.toUpperCase();
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || activeEl.isContentEditable) {
          return;
        }
      }

      if (
        isQuickAddOpen ||
        isSearchOpen ||
        editingItem ||
        isManageSprintsOpen ||
        isReconciliationModalOpen ||
        isArchiveModalOpen ||
        !!deleteConfirmItem ||
        !!cascadePromptState ||
        !!cascadeCompletionState
      ) {
        return;
      }

      e.preventDefault();
      setIsQuickAddOpen(true);
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [
    isReadOnly,
    isQuickAddOpen,
    isSearchOpen,
    editingItem,
    isManageSprintsOpen,
    isReconciliationModalOpen,
    isArchiveModalOpen,
    deleteConfirmItem,
    cascadePromptState,
    cascadeCompletionState,
  ]);

  useEffect(() => {
    const handleSearchKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        setIsSearchOpen((prev) => !prev);
        return;
      }

      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const activeEl = document.activeElement as HTMLElement | null;
        if (activeEl) {
          const tag = activeEl.tagName?.toUpperCase();
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || activeEl.isContentEditable) {
            return;
          }
        }
        e.preventDefault();
        setIsSearchOpen(true);
      }
    };

    window.addEventListener('keydown', handleSearchKeyDown);
    return () => window.removeEventListener('keydown', handleSearchKeyDown);
  }, []);

  // Global Keyboard Shortcuts for Primary Screen Switcher ('1'..'4')
  useEffect(() => {
    const handleViewShortcutKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const targetTab = getPrimaryViewShortcut(e.key);
      if (!targetTab) return;

      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl) {
        const tag = activeEl.tagName?.toUpperCase();
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || activeEl.isContentEditable) {
          return;
        }
      }

      if (
        isQuickAddOpen ||
        isSearchOpen ||
        editingItem ||
        isManageSprintsOpen ||
        isReconciliationModalOpen ||
        isArchiveModalOpen ||
        !!deleteConfirmItem ||
        !!cascadePromptState ||
        !!cascadeCompletionState ||
        isBulkDeleteModalOpen ||
        isDiffModalOpen ||
        !!guardrailBarrierData
      ) {
        return;
      }

      if (
        typeof document !== 'undefined' &&
        (document.querySelector('[role="dialog"][aria-modal="true"], [aria-modal="true"]') ||
          activeEl?.closest('[role="dialog"], [aria-modal="true"]'))
      ) {
        return;
      }

      e.preventDefault();
      if (isKioskMode && targetTab !== 'live') {
        exitKioskMode();
      }
      handleTabChange(targetTab);
    };

    window.addEventListener('keydown', handleViewShortcutKeyDown);
    return () => window.removeEventListener('keydown', handleViewShortcutKeyDown);
  }, [
    handleTabChange,
    isKioskMode,
    exitKioskMode,
    isQuickAddOpen,
    isSearchOpen,
    editingItem,
    isManageSprintsOpen,
    isReconciliationModalOpen,
    isArchiveModalOpen,
    deleteConfirmItem,
    cascadePromptState,
    cascadeCompletionState,
    isBulkDeleteModalOpen,
    isDiffModalOpen,
    guardrailBarrierData,
  ]);

  const handleRunSparkIngest = async (preParsedPayload?: any) => {
    if (isReadOnly) return;
    setIsIngesting(true);
    setIngestResponse(null);
    setLastIngestedItemIds(null);
    try {
      let parsed = preParsedPayload;
      if (!parsed) {
        const parseResult = parseResilientJson(sparkPayload);
        if (!parseResult.success) {
          throw new Error(parseResult.error || 'Failed to parse JSON payload');
        }
        parsed = parseResult.data;
      }
      // Multi-project batch payloads carry their own project_slug per batch; the single-project
      // property overrides do not apply to them.
      const isBatchPayload = Array.isArray(parsed?.batches);
      if (!isBatchPayload) {
        if (sparkOverrideProject) {
          parsed.override_project_slug = sparkOverrideProject;
        }
        if (sparkOverrideSprint) {
          parsed.override_sprint = sparkOverrideSprint;
        }
        if (sparkOverrideAssignee) {
          parsed.override_assignee = sparkOverrideAssignee;
        }
      }
      const res = await apiFetch('/api/v1/items/ingest', {
        method: 'POST',
        body: JSON.stringify(parsed),
      });
      const data = await res.json();
      setIngestResponse(data);
      if (Array.isArray(data.results)) {
        // Multi-project batch response (200 / 207 / 400): failed batches may still report items
        // saved before the failure, so track and refresh for every saved item.
        const savedItems = data.results.flatMap((r: any) => (Array.isArray(r?.items) ? r.items : []));
        setLastIngestedItemIds(savedItems.map((it: any) => it.id).filter(Boolean));
        if (savedItems.length > 0 || data.results.some((r: any) => r?.ok)) fetchData();
      } else if (data.success) {
        if (Array.isArray(data.items)) {
          setLastIngestedItemIds(data.items.map((it: any) => it.id).filter(Boolean));
        } else {
          setLastIngestedItemIds([]);
        }
        fetchData();
      } else if (Array.isArray(data.items) && data.items.length > 0) {
        // Partial failure: items saved before the error are still tracked and shown
        setLastIngestedItemIds(data.items.map((it: any) => it.id).filter(Boolean));
        fetchData();
      } else {
        setLastIngestedItemIds(null);
      }
    } catch (err: any) {
      setIngestResponse({ error: err.message || 'Failed to parse/send payload' });
      setLastIngestedItemIds(null);
    } finally {
      setIsIngesting(false);
    }
  };

  const getStatusColor = (statusId: string) => {
    const s = projectSettings.statuses.find((st: StatusDefinition) => st.id === statusId);
    return s?.color || '#94a3b8';
  };

  // Inline Quick Add state on Board
  const [quickAddColId, setQuickAddColId] = useState<string | null>(null);
  const [quickAddTitle, setQuickAddTitle] = useState('');
  const [isCreatingQuickItem, setIsCreatingQuickItem] = useState(false);

  const handleCreateQuickInlineItem = async (colId: string) => {
    if (!quickAddTitle.trim() || isCreatingQuickItem || isReadOnly) return;
    setIsCreatingQuickItem(true);
    try {
      const targetProj = allProjects.find((p) => p.slug === projectSlug);
      const projId = targetProj ? targetProj.id : projectSlug;

      const lowestLevel = projectSettings.hierarchy.reduce((max, h) => (h.level > max.level ? h : max), projectSettings.hierarchy[0]);
      const itemType = lowestLevel?.type || 'task';

      const colItems = items.filter((it) => it.status === colId).sort((a, b) => a.order_index - b.order_index);
      const lastItem = colItems[colItems.length - 1];
      const newOrder = calculateOrderIndex(lastItem?.order_index, null);

      const metadata: Record<string, any> = {};
      if (selectedSprint !== 'all' && selectedSprint !== '__none__') {
        metadata.sprint = selectedSprint;
      }

      await handleCreateItem({
        title: quickAddTitle.trim(),
        item_type: itemType,
        status: colId,
        assignee: null,
        project_id: projId,
        metadata: {
          ...metadata,
          order_index: newOrder,
        },
      });

      setQuickAddTitle('');
      setQuickAddColId(null);
    } finally {
      setIsCreatingQuickItem(false);
    }
  };

  // Cascade handlers
  const executeCascadeChildStatusUpdate = (
    unfinishedChildren: WorkItem[],
    targetStatus: string,
    options?: { override_guard?: boolean; parentCompleted?: boolean }
  ) =>
    executeWorkspaceCascadeChildStatusUpdate({
      unfinishedChildren,
      targetStatus,
      options,
      setItems,
      apiFetch,
      isWorkspaceAdmin,
      getItemProjectSettings,
      defaultStatuses: projectSettings.statuses,
      setGuardToast,
      setGuardRejectedItemIds,
      setMutationErrorToast,
      setPendingCapacityRetry,
      setMutationWarningToast,
      invalidateCapacityRetryForItem,
      setBulkToast,
    }).then(() => undefined);

  const handleExecuteCascadeCompletion = async () => {
    if (!cascadeCompletionState) return;
    const { parentItem, unfinishedChildren, targetStatus, prevOrder, nextOrder } = cascadeCompletionState;

    setCascadeCompletionState(null);
    await executeStatusChange(parentItem.id, targetStatus, prevOrder, nextOrder, {
      onSuccess: () =>
        executeCascadeChildStatusUpdate(unfinishedChildren, targetStatus, {
          parentCompleted: true,
        }),
    });
  };

  const handleExecuteKeepParentOnly = async () => {
    if (!cascadeCompletionState) return;
    const { parentItem, targetStatus, prevOrder, nextOrder } = cascadeCompletionState;
    setCascadeCompletionState(null);
    executeStatusChange(parentItem.id, targetStatus, prevOrder, nextOrder);
  };

  const handleExecuteCascadePrompt = async () => {
    if (!cascadePromptState) return;
    const { type, targetItem, relatedItems, targetStatus, prevOrder, nextOrder } = cascadePromptState;
    setCascadePromptState(null);

    if (type === 'advance_children_to_in_progress') {
      executeStatusChange(targetItem.id, targetStatus, prevOrder, nextOrder);
      const childIds = relatedItems.map((c) => c.id);
      const childIdSet = new Set(childIds);

      setItems((prev) =>
        prev.map((it) => (childIdSet.has(it.id) ? { ...it, status: targetStatus } : it))
      );

      try {
        const res = await apiFetch('/api/v1/items/bulk', {
          method: 'PATCH',
          body: JSON.stringify({
            ids: childIds,
            updates: { status: targetStatus },
          }),
        });
        if (!res.ok) {
          throw new Error('Bulk cascade prompt update rejected');
        }
      } catch {
        fetchData();
      }
    } else if (type === 'advance_parent_to_complete') {
      executeStatusChange(targetItem.id, targetStatus);
    }
  };

  const handleExecuteKeepParentOnlyPrompt = async () => {
    if (!cascadePromptState) return;
    const { type, targetItem, targetStatus, prevOrder, nextOrder } = cascadePromptState;
    setCascadePromptState(null);

    if (type === 'advance_children_to_in_progress') {
      executeStatusChange(targetItem.id, targetStatus, prevOrder, nextOrder);
    }
  };

  // Schema reconciliation handler
  const handleApplyReconciliation = async (dev: SchemaDeviation, fix: any) => {
    if (isReadOnly) return;
    try {
      const res = await apiFetch('/api/v1/items/reconcile', {
        method: 'POST',
        body: JSON.stringify({ deviation: dev, fix }),
      });
      if (res.ok) {
        fetchData();
      }
    } catch (err) {
      console.error('Error reconciling deviation:', err);
    }
  };

  const handleBatchReconcile = async (fixes: any[]) => {
    if (isReadOnly) return;
    try {
      const res = await apiFetch('/api/v1/items/reconcile/batch', {
        method: 'POST',
        body: JSON.stringify({ fixes }),
      });
      if (res.ok) {
        fetchData();
      }
    } catch (err) {
      console.error('Error batch reconciling:', err);
    }
  };

  // Child and rollup calculations
  const childCountMap = useMemo(() => {
    const map = new Map<string, number>();
    items.forEach((it) => {
      if (it.parent_id) {
        map.set(it.parent_id, (map.get(it.parent_id) || 0) + 1);
      }
    });
    return map;
  }, [items]);

  const pointsRollupMap = useMemo(() => {
    const map = new Map<string, number>();
    const getSubtree = (id: string): number => {
      const children = items.filter((it) => it.parent_id === id);
      if (children.length === 0) {
        const item = items.find((it) => it.id === id);
        return item ? getItemWorkMetric(item, getItemProjectSettings(item)) : 0;
      }
      let sum = 0;
      for (const c of children) {
        sum += getSubtree(c.id);
      }
      return sum;
    };

    items.forEach((it) => {
      if ((childCountMap.get(it.id) || 0) > 0) {
        map.set(it.id, getSubtree(it.id));
      }
    });
    return map;
  }, [items, childCountMap, getItemProjectSettings]);

  // Board columns data
  const displayedStatuses = useMemo(() => {
    return projectSettings.statuses.filter((s) => effectiveSelectedStatuses.includes(s.id));
  }, [projectSettings.statuses, effectiveSelectedStatuses]);

  const columnsItemsMap = useMemo(() => {
    const map: Record<string, WorkItem[]> = {};
    displayedStatuses.forEach((s) => {
      map[s.id] = items
        .filter((it) => {
          if (it.status !== s.id) return false;
          if (!effectiveSelectedLevels.includes(it.item_type)) return false;
          if (treeSelectedProjectId && it.project_id !== treeSelectedProjectId) {
            return false;
          }
          if (selectedSprint !== 'all') {
            if (selectedSprint === '__none__') {
              return !it.metadata?.sprint;
            }
            return it.metadata?.sprint === selectedSprint;
          }
          return true;
        })
        .sort((a, b) => a.order_index - b.order_index);
    });
    return map;
  }, [displayedStatuses, items, effectiveSelectedLevels, selectedSprint, treeSelectedProjectId]);

  const columnCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    Object.keys(columnsItemsMap).forEach((colId) => {
      counts[colId] = columnsItemsMap[colId].length;
    });
    return counts;
  }, [columnsItemsMap]);

  if (!loading && fetchError && !isAllProjects) {
    const isNotFound = fetchError.toLowerCase().includes('not found');

    return (
      <div className="min-h-screen flex items-center justify-center bg-[#090d16]">
        <div className="max-w-md text-center space-y-4 p-8">
          <XCircle className="w-12 h-12 text-red-400 mx-auto" />
          <h2 className="text-xl font-bold text-white">
            {isNotFound ? 'Project Not Found' : 'Failed to Load'}
          </h2>
          <p className="text-sm text-slate-400">
            {isNotFound
              ? `Project "${projectSlug}" does not exist in workspace "@${tenantSlug}".`
              : fetchError}
          </p>
          <div className="flex items-center justify-center space-x-3">
            {isNotFound ? (
              <Link
                href={`/${tenantSlug}`}
                className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-medium transition-colors"
              >
                Go to Workspace
              </Link>
            ) : (
              <button
                onClick={fetchData}
                className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-white text-sm font-medium transition-colors"
              >
                Try Again
              </button>
            )}
            <Link
              href={`/login?next=${encodeURIComponent(`/${tenantSlug}/${projectSlug}`)}`}
              className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm font-medium transition-colors"
            >
              Sign In
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const draggedItem = draggedItemId ? items.find((i) => i.id === draggedItemId) || null : null;
  const isBulkSelectionBarActive = !isReadOnly && activeTab === 'sprint' && selectedItemIds.size > 0;
  const bulkBarBottomOffsetPx = isDesktopOrTablet ? 24 : 72;
  const bulkBarEffectiveHeightPx = Math.max(bulkToolbarHeight, isDesktopOrTablet ? 64 : 112);
  const selectionBarClearancePx = isBulkSelectionBarActive
    ? bulkBarEffectiveHeightPx + bulkBarBottomOffsetPx + 24
    : 0;

  return (
    <div className="h-full w-full flex flex-col overflow-hidden bg-[#090d16] text-slate-100">
      <WorkspaceShell
        isKioskMode={isKioskMode && activeTab === 'live'}
        isLeftCollapsed={isLhnCollapsed}
        onToggleLeftCollapse={() => setIsLhnCollapsed((prev) => !prev)}
        isMobileLeftOpen={isMobileNavOpen}
        onToggleMobileLeft={() => setIsMobileNavOpen((prev) => !prev)}
        isRightOpen={Boolean((isDesktopOrTablet && selectedDrawerItem) || selectedSprintForEdit)}
        onCloseRight={() => {
          closeDrawer();
          setSelectedSprintForEdit(null);
        }}
        header={
          <ProjectHeader
            tenantSlug={tenantSlug}
            projectSlug={projectSlug}
            allWorkspaces={allWorkspaces}
            allProjects={allProjects}
            isReadOnly={isReadOnly}
            activeTab={activeTab}
            onTabChange={handleTabChange}
            onOpenSearch={() => setIsSearchOpen(true)}
            onOpenQuickAdd={() => setIsQuickAddOpen(true)}
            deviations={deviations}
            onOpenReconciliation={() => {
              setFocusedDeviationId(null);
              setIsReconciliationModalOpen(true);
            }}
            isRefreshing={isRefreshing}
            onRefresh={() => {
              fetchTenantInfo();
              fetchData();
            }}
            items={items}
            onSelectItem={(item) => selectDrawerItem(item)}
            loading={loading}
            isLoadingSession={isLoadingSession}
            isLoadingSchema={isLoadingSchema}
            isLoadingItems={isLoadingItems}
            isHydrated={isHydrated}
            currentUser={currentUser}
            tenantInfo={tenantInfo}
            onArchiveProject={() => setIsArchiveModalOpen(true)}
            onToggleMobileNav={() => setIsMobileNavOpen((prev) => !prev)}
            isAssistantOpen={isAssistantOpen && isAssistantEnabled}
            onToggleAssistant={
              isAssistantEnabled ? () => setIsAssistantOpen((prev) => !prev) : undefined
            }
          />
        }
        leftPane={
          <LeftHandNavTree
            items={items}
            projects={allProjects}
            sprints={rawSprintDefsForCollapse}
            tenantSlug={tenantSlug}
            allWorkspaces={allWorkspaces}
            currentProjectSlug={projectSlug}
            onArchiveProject={() => {
              setIsMobileNavOpen(false);
              setIsArchiveModalOpen(true);
            }}
            isReadOnly={isReadOnly}
            isCollapsed={isLhnCollapsed}
            onToggleCollapse={() => setIsLhnCollapsed((prev) => !prev)}
            projectSettings={projectSettings}
            pivotMode={lhnPivotMode}
            onPivotModeChange={setLhnPivotMode}
            activeScope={lhnActiveScope}
            onActiveScopeChange={setLhnActiveScope}
            hideCompletedSprints={hideCompletedSprints}
            onToggleHideCompletedSprints={handleToggleHideCompletedSprints}
            onScopeFilter={(scope) => {
              setIsMobileNavOpen(false);
              if (scope.sprintName !== undefined) {
                if (!scope.sprintName) {
                  setSelectedSprint('all');
                } else if (scope.sprintName === 'No Sprint') {
                  setSelectedSprint('__none__');
                } else {
                  setSelectedSprint(scope.sprintName);
                }
              } else {
                setSelectedSprint('all');
              }
              if (scope.projectId !== undefined) {
                setTreeSelectedProjectId(scope.projectId || null);
              } else {
                setTreeSelectedProjectId(null);
              }
              if (scope.itemId) {
                const found = items.find((i) => i.id === scope.itemId);
                if (found) selectDrawerItem(found);
              }
            }}
            onSelectItem={(item) => {
              setIsMobileNavOpen(false);
              selectDrawerItem(item);
            }}
            onSelectSprint={(sprintName) => {
              setIsMobileNavOpen(false);
              if (
                !sprintName ||
                sprintName === 'No Sprint' ||
                sprintName === 'unassigned' ||
                sprintName === 'sprint:unassigned' ||
                sprintName === '__none__'
              ) {
                return;
              }
              const def = availableSprintDefs.find((s) => s.name === sprintName) || {
                id: sprintName,
                name: sprintName,
                status: 'planned',
              };
              selectDrawerItem(null);
              setSelectedSprintForEdit(def);
            }}
            onNewSprint={() => {
              setIsMobileNavOpen(false);
              selectDrawerItem(null);
              setSelectedSprintForEdit({
                id: 'new',
                name: '',
                status: 'planned',
              });
            }}
          />
        }
        centerPane={
          <div className="flex-1 flex flex-col w-full h-full min-h-0 min-w-0">
            {/* ── Error banner ── */}
            {fetchError && !loading && (
              <div className="px-6 py-2 bg-red-950/60 border-b border-red-800/40 flex items-center space-x-2 text-sm text-red-300 shrink-0">
                <AlertCircle className="w-4 h-4 flex-shrink-0" />
                <span>{fetchError}</span>
                <button
                  onClick={() => setFetchError(null)}
                  className="ml-auto text-red-400 hover:text-red-300"
                >
                  ✕
                </button>
              </div>
            )}

            <div
              className={
                isKioskMode && activeTab === 'live'
                  ? 'flex-1 p-0 max-w-none h-[100dvh] w-full max-w-full overflow-x-hidden'
                  : activeTab === 'board'
                  ? 'flex-1 p-2 sm:p-3 md:p-4 main-mobile-clearance max-w-[1700px] mx-auto w-full max-w-full min-w-0 overflow-x-clip'
                  : 'flex-1 p-3 sm:p-4 md:p-6 main-mobile-clearance max-w-[1700px] mx-auto w-full max-w-full min-w-0 overflow-x-clip'
              }
            >
              <ProjectViewErrorBoundary onResetToDefault={handleResetSchemaToDefault}>
                {!isAllProjects &&
                  !isKioskMode &&
                  !loading &&
                  !isLoadingItems &&
                  !isLoadingSchema &&
                  !isReadOnly &&
                  activeTab !== 'live' && (
                    <FirstRunBanner
                      tenantSlug={tenantSlug}
                      projectSlug={projectSlug}
                      workItemCount={items.length}
                      onboardingStatus={projectSettings?.onboarding_status}
                      discoveryEpicRef={
                        typeof projectSettings?.discovery_epic_ref === 'string'
                          ? projectSettings.discovery_epic_ref
                          : null
                      }
                      onOpenSchema={() => handleTabChange('schema')}
                      onSelectEpic={
                        (() => {
                          const epicRef =
                            typeof projectSettings?.discovery_epic_ref === 'string'
                              ? projectSettings.discovery_epic_ref
                              : null;
                          const matchedEpic = epicRef
                            ? items.find((it) => it.external_ref_id === epicRef)
                            : undefined;
                          return matchedEpic ? () => selectDrawerItem(matchedEpic) : undefined;
                        })()
                      }
                    />
                  )}
                {activeTab === 'live' && (
                  <LiveFlightDeckView
                    tenantSlug={tenantSlug}
                    items={items}
                    projects={allProjects}
                    liveDashboardSettings={
                      tenantInfo?.settings?.live_dashboard_settings ||
                      tenantInfo?.metadata?.live_dashboard_settings ||
                      null
                    }
                    efficiencyDashboardSettings={
                      tenantInfo?.settings?.efficiency_dashboard_settings ||
                      tenantInfo?.metadata?.efficiency_dashboard_settings ||
                      null
                    }
                    userDashboardPreferences={
                      (currentUser as any)?.efficiency_dashboard_preferences_map?.[tenantSlug] ??
                      (currentUser as any)?.efficiency_dashboard_preferences ??
                      null
                    }
                    profileLoaded={Boolean(currentUser?.id)}
                    canSaveWorkspaceDefault={!isReadOnly}
                    syncToProfile={Boolean(currentUser?.id)}
                    initialPivot={typeof searchParams?.pivot === 'string' ? searchParams.pivot : null}
                    selectedItemRef={
                      selectedDrawerItem
                        ? selectedDrawerItem.external_ref_id || selectedDrawerItem.id
                        : null
                    }
                    onSelectItem={(item) => selectDrawerItem(item)}
                    isKioskMode={isKioskMode}
                    onToggleKioskMode={handleToggleKioskMode}
                  />
                )}

                {activeTab === 'board' && (
                <BoardViewContainer
                  hiddenBoardItems={hiddenBoardItems}
                  dismissedBoardDeviationBanner={dismissedBoardDeviationBanner}
                  setDismissedBoardDeviationBanner={setDismissedBoardDeviationBanner}
                  onOpenReconciliation={() => {
                    setFocusedDeviationId(null);
                    setIsReconciliationModalOpen(true);
                  }}
                  isReadOnly={isReadOnly}
                  loading={loading}
                  isLoadingSession={isLoadingSession}
                  isLoadingSchema={isLoadingSchema}
                  isLoadingItems={isLoadingItems}
                  isHydrated={isHydrated}
                  tenantSlug={tenantSlug}
                  projectSlug={projectSlug}
                  statusFilterOptions={statusFilterOptions}
                  effectiveSelectedStatuses={effectiveSelectedStatuses}
                  setSelectedStatuses={setSelectedStatuses}
                  levelFilterOptions={levelFilterOptions}
                  effectiveSelectedLevels={effectiveSelectedLevels}
                  setSelectedLevels={setSelectedLevels}
                  selectedSprint={selectedSprint}
                  setSelectedSprint={setSelectedSprint}
                  availableSprints={filterDropdownSprints}
                  availableSprintDefs={availableSprintDefs}
                  items={effectiveBoardItems}
                  timelineSnapshots={timelineSnapshots}
                  activeTimelineSnapshot={activeTimelineSnapshot}
                  onSelectTimelineSnapshot={setActiveTimelineSnapshot}
                  onOpenDiffModal={(base, target) => {
                    setDiffBaseId(base);
                    setDiffTargetId(target);
                    setIsDiffModalOpen(true);
                  }}
                  projectSettings={projectSettings}
                  getItemProjectSettings={getItemProjectSettings}
                  pointMode={pointMode}
                  handlePointModeChange={handlePointModeChange}
                  boardHeightMode={boardHeight}
                  setBoardHeightMode={setBoardHeight}
                  boardOrientation={boardOrientation}
                  onOrientationChange={handleOrientationChange}
                  collapsedColumnsUp={collapsedUp}
                  toggleCollapseUp={toggleCollapseUp}
                  collapsedColumnsSideways={collapsedSideways}
                  toggleCollapseSideways={toggleCollapseSideways}
                  collapseAllColumns={collapseAllColumns}
                  expandAllColumns={expandAllColumns}
                  boardScrollRef={boardScrollRef}
                  handleBoardWheel={handleBoardWheel}
                  displayedStatuses={displayedStatuses}
                  columnCounts={columnCounts}
                  columnsItemsMap={columnsItemsMap}
                  quickAddColId={quickAddColId}
                  setQuickAddColId={setQuickAddColId}
                  quickAddTitle={quickAddTitle}
                  setQuickAddTitle={setQuickAddTitle}
                  isCreatingQuickItem={isCreatingQuickItem}
                  handleCreateQuickInlineItem={handleCreateQuickInlineItem}
                  draggedItemId={draggedItemId}
                  dragOverTarget={dragOverTarget}
                  childCountMap={childCountMap}
                  pointsRollupMap={pointsRollupMap}
                  getItemHierarchy={getItemHierarchy}
                  allProjects={allProjects}
                  isAllProjects={isAllProjects}
                  setEditingItem={selectDrawerItem}
                  setDeleteConfirmItem={setDeleteConfirmItem}
                  handleUpdateStatus={handleUpdateStatus}
                  handleUpdateType={handleUpdateType}
                  getItemStatuses={getItemStatuses}
                  handleDragStart={handleDragStart}
                  handleDragEnd={handleDragEnd}
                  handleDragOverCard={handleDragOverCard}
                  handleDrop={handleDrop}
                  handleDropOnColEnd={handleDropOnColEnd}
                  unmappedItems={unmappedItems}
                  draggedItem={draggedItem}
                  coldCount={coldCount}
                  isLoadingColdArchive={isLoadingColdArchive}
                  onLoadColdArchive={loadColdArchive}
                  guardRejectedItemIds={guardRejectedItemIds}
                />
              )}

              {activeTab === 'tree' && (
                <TreeViewContainer
                  handleExpandAllTreeNodes={handleExpandAllTreeNodes}
                  handleCollapseAllTreeNodes={handleCollapseAllTreeNodes}
                  selectedSprint={selectedSprint}
                  setSelectedSprint={setSelectedSprint}
                  availableSprints={filterDropdownSprints}
                  availableSprintDefs={availableSprintDefs}
                  statusFilterOptions={statusFilterOptions}
                  effectiveTreeStatuses={effectiveTreeStatuses}
                  setTreeSelectedStatuses={setTreeSelectedStatuses}
                  levelFilterOptions={levelFilterOptions}
                  effectiveTreeLevels={effectiveTreeLevels}
                  setTreeSelectedLevels={setTreeSelectedLevels}
                  assigneeFilterOptions={assigneeFilterOptions}
                  effectiveTreeAssignees={effectiveTreeAssignees}
                  setTreeSelectedAssignees={setTreeSelectedAssignees}
                  treeSortBy={treeSortBy}
                  isAllProjects={isAllProjects}
                  setTreeSortBy={setTreeSortBy}
                  pointMode={pointMode}
                  handlePointModeChange={handlePointModeChange}
                  treeFilteredItems={treeFilteredItems}
                  projectSettings={projectSettings}
                  isReadOnly={isReadOnly}
                  loading={loading}
                  isLoadingSession={isLoadingSession}
                  isLoadingSchema={isLoadingSchema}
                  isLoadingItems={isLoadingItems}
                  isHydrated={isHydrated}
                  items={items}
                  treeItems={treeItems}
                  isTreeRootOver={isTreeRootOver}
                  setIsTreeRootOver={setIsTreeRootOver}
                  treeDraggedItemId={treeDraggedItemId}
                  setTreeDraggedItemId={setTreeDraggedItemId}
                  handleTreeReparent={handleTreeReparent}
                  getStatusColor={getStatusColor}
                  deviations={deviations}
                  onOpenReconciliation={(dev) => {
                    setFocusedDeviationId(dev?.id || null);
                    setIsReconciliationModalOpen(true);
                  }}
                  getItemStatuses={getItemStatuses}
                  getItemHierarchy={getItemHierarchy}
                  workspaceMembers={workspaceMembers}
                  getItemProjectSettings={getItemProjectSettings}
                  collapsedTreeNodes={collapsedTreeNodes}
                  handleToggleCollapseTreeNode={handleToggleCollapseTreeNode}
                  handleUpdateStatus={handleUpdateStatus}
                  handleTreeUpdateAssignee={handleTreeUpdateAssignee}
                  handleTreeCreateChild={handleTreeCreateChild}
                  setEditingItem={selectDrawerItem}
                  tenantSlug={tenantSlug}
                  projectSlug={projectSlug}
                  allProjects={allProjects}
                />
              )}

              {activeTab === 'sprint' && (
                <SprintViewContainer
                  items={items}
                  projectSettings={projectSettings}
                  isReadOnly={isReadOnly}
                  loading={loading}
                  isLoadingSession={isLoadingSession}
                  isLoadingSchema={isLoadingSchema}
                  isLoadingItems={isLoadingItems}
                  isHydrated={isHydrated}
                  pointMode={pointMode}
                  handlePointModeChange={handlePointModeChange}
                  sprintViewMode={sprintViewMode}
                  setSprintViewMode={setSprintViewMode}
                  handleToggleCollapseAllSprints={handleToggleCollapseAllSprints}
                  collapsedSprints={collapsedSprints}
                  toggleSprintCollapse={toggleSprintCollapse}
                  handleToggleHideCompletedSprints={handleToggleHideCompletedSprints}
                  hideCompletedSprints={hideCompletedSprints}
                  hiddenCompletedSprintsCount={hiddenCompletedSprintsCount}
                  statusFilterOptions={statusFilterOptions}
                  effectiveSprintStatuses={effectiveSprintStatuses}
                  setSprintSelectedStatuses={setSprintSelectedStatuses}
                  levelFilterOptions={levelFilterOptions}
                  effectiveSprintLevels={effectiveSprintLevels}
                  setSprintSelectedLevels={setSprintSelectedLevels}
                  sprintSortBy={sprintSortBy}
                  setSprintSortBy={handleSetSprintSortBy}
                  setIsManageSprintsOpen={setIsManageSprintsOpen}
                  visibleSprints={visibleSprints}
                  availableSprints={availableSprints}
                  availableSprintDefs={availableSprintDefs}
                  allSprintDefs={rawSprintDefsForCollapse}
                  filterSprintItems={filterSprintItems}
                  sprintComparator={sprintComparator}
                  selectedItemIds={selectedItemIds}
                  handleToggleSelectItem={handleToggleSelectItem}
                  handleSelectAllInPool={handleSelectAllInPool}
                  activeSprintPopover={activeSprintPopover}
                  setActiveSprintPopover={setActiveSprintPopover}
                  setEditingItem={selectDrawerItem}
                  getItemHierarchy={getItemHierarchy}
                  getItemStatuses={getItemStatuses}
                  deviations={deviations}
                  setFocusedDeviationId={setFocusedDeviationId}
                  setIsReconciliationModalOpen={setIsReconciliationModalOpen}
                  isAllProjects={isAllProjects}
                  allProjects={allProjects}
                  handleUpdateStatus={handleUpdateStatus}
                  handleUpdateAssignee={handleTreeUpdateAssignee}
                  handleUpdateItemSprint={handleUpdateItemSprint}
                  members={workspaceMembers.map((m) => ({ id: m.user_id, name: m.full_name }))}
                  onLazyLoadSprint={handleLazyLoadSprint}
                  coldCount={coldCount}
                  coldBacklogCount={coldBacklogCount}
                  isLoadingColdArchive={isLoadingColdArchive}
                  onLoadColdArchive={loadColdArchive}
                  tenantSlug={tenantSlug}
                  projectSlug={projectSlug}
                  onPlanWithGemini={isAssistantEnabled ? openAssistantWithContext : undefined}
                />
              )}

              {activeTab === 'spark' && (
                <SparkViewContainer
                  isReadOnly={isReadOnly}
                  tenantSlug={tenantSlug}
                  apiFetch={apiFetch}
                  sparkOverrideProject={sparkOverrideProject}
                  setSparkOverrideProject={setSparkOverrideProject}
                  sparkOverrideSprint={sparkOverrideSprint}
                  setSparkOverrideSprint={setSparkOverrideSprint}
                  sparkOverrideAssignee={sparkOverrideAssignee}
                  setSparkOverrideAssignee={setSparkOverrideAssignee}
                  allProjects={allProjects}
                  projectSlug={projectSlug}
                  availableSprints={availableSprints}
                  projectSettings={projectSettings}
                  workspaceMembers={workspaceMembers}
                  items={items}
                  sparkPayload={sparkPayload}
                  setSparkPayload={setSparkPayload}
                  isIngesting={isIngesting}
                  handleRunSparkIngest={handleRunSparkIngest}
                  ingestResponse={ingestResponse}
                  setIngestResponse={setIngestResponse}
                  ingestedAffectedItemCount={ingestedAffectedItemCount}
                  onOpenReconciliation={() => {
                    setFocusedDeviationId(null);
                    setIsReconciliationModalOpen(true);
                  }}
                  onRefresh={fetchData}
                />
              )}

              {activeTab === 'schema' && (
                <SchemaViewContainer
                  isReadOnly={isReadOnly}
                  isLoadingSession={isLoadingSession}
                  isAllProjects={isAllProjects}
                  allProjects={allProjects}
                  selectedSchemaProjectSlug={selectedSchemaProjectSlug}
                  setSelectedSchemaProjectSlug={setSelectedSchemaProjectSlug}
                  activeSchemaSettings={activeSchemaSettings}
                  handleSaveSchema={handleSaveSchema}
                  isSavingSchema={isSavingSchema}
                  setIsArchiveModalOpen={setIsArchiveModalOpen}
                  projectSlug={projectSlug}
                  tenantSlug={tenantSlug}
                  activeItems={
                    isAllProjects
                      ? items.filter((it) => {
                          const activeProj = allProjects.find(
                            (p) => p.slug === (selectedSchemaProjectSlug || allProjects[0]?.slug)
                          );
                          return activeProj ? it.project_id === activeProj.id : true;
                        })
                      : items
                  }
                />
              )}
              </ProjectViewErrorBoundary>
              {isBulkSelectionBarActive && (
                <div
                  data-testid="selection-bar-scroll-clearance"
                  aria-hidden="true"
                  className="shrink-0 w-full pointer-events-none transition-[height] duration-150"
                  style={{ height: `${selectionBarClearancePx}px` }}
                />
              )}
            </div>
          </div>
        }
        rightPane={
          isDesktopOrTablet && selectedDrawerItem ? (
            <WorkItemInspectorDrawer
              item={selectedDrawerItem}
              isOpen={true}
              onClose={closeDrawer}
              onUpdateItem={handleUpdateField}
              onExpandFull={(item) => {
                closeDrawer();
                setEditingItem(item);
              }}
              availableStatuses={getItemProjectSettings(selectedDrawerItem)?.statuses || projectSettings.statuses || []}
              availableSprints={drawerSelectableSprints}
              availableAssignees={workspaceMembers.map((m) => m.full_name || m.user_id)}
              allItems={items}
              isReadOnly={isReadOnly}
              isWorkspaceAdmin={isWorkspaceAdmin}
              tenantSlug={tenantSlug}
              projectSlug={projectSlug}
              projectSettings={getItemProjectSettings(selectedDrawerItem)}
              onMintRetried={handleMintRetried}
              onSelectItem={(target) => selectDrawerItem(target)}
              onCreateChildTask={async (payload) => await handleCreateItem(payload)}
              onRefresh={fetchData}
              onHydratedAssociatedItems={handleHydratedAssociatedItems}
              currentUser={currentUser}
            />
          ) : selectedSprintForEdit ? (
            <SprintInspectorDrawer
              sprint={selectedSprintForEdit}
              isOpen={true}
              onClose={() => setSelectedSprintForEdit(null)}
              onSave={handleSaveSprintLifecycle}
              onDelete={handleDeleteSprintLifecycle}
              isReadOnly={isReadOnly}
              tenantSlug={tenantSlug}
            />
          ) : null
        }
      />

      {/* Mobile Drawer Bottom Sheet (< 768px) */}
      {!isDesktopOrTablet && selectedDrawerItem && (
        <MobileItemBottomSheet
          item={selectedDrawerItem}
          isOpen={true}
          onClose={closeDrawer}
          onUpdateItem={handleUpdateField}
          onExpandFull={(item) => {
            closeDrawer();
            setEditingItem(item);
          }}
          availableStatuses={getItemProjectSettings(selectedDrawerItem)?.statuses || projectSettings.statuses || []}
          availableSprints={drawerSelectableSprints}
          availableAssignees={workspaceMembers.map((m) => m.full_name || m.user_id)}
          allItems={items}
          isReadOnly={isReadOnly}
          isWorkspaceAdmin={isWorkspaceAdmin}
          tenantSlug={tenantSlug}
          projectSlug={projectSlug}
          projectSettings={getItemProjectSettings(selectedDrawerItem)}
          onMintRetried={handleMintRetried}
          onSelectItem={(target) => selectDrawerItem(target)}
          onCreateChildTask={async (payload) => await handleCreateItem(payload)}
          onRefresh={fetchData}
          onHydratedAssociatedItems={handleHydratedAssociatedItems}
          currentUser={currentUser}
        />
      )}

      {/* Project Modals Orchestrator */}
      <ProjectModals
        isReadOnly={isReadOnly}
        isWorkspaceAdmin={isWorkspaceAdmin}
        isHydrated={isHydrated}
        tenantSlug={tenantSlug}
        projectSlug={projectSlug}
        items={items}
        allProjects={allProjects}
        projectSettings={projectSettings}
        modalProjectSettings={modalProjectSettings}
        currentUser={currentUser}
        workspaceMembers={workspaceMembers}
        editingItem={editingItem}
        setEditingItem={setEditingItem}
        handleSaveModalItem={handleSaveModalItem}
        handleDeleteItem={handleDeleteItem}
        handleModalCreateChildItem={async (payload) => {
          return await handleCreateItem(payload);
        }}
        fetchData={fetchData}
        isQuickAddOpen={isQuickAddOpen}
        setIsQuickAddOpen={setIsQuickAddOpen}
        quickAddInitialStatus={quickAddInitialStatus}
        setQuickAddInitialStatus={setQuickAddInitialStatus}
        quickAddInitialSprint={quickAddInitialSprint}
        setQuickAddInitialSprint={setQuickAddInitialSprint}
        quickAddParentItem={quickAddParentItem}
        setQuickAddParentItem={setQuickAddParentItem}
        handleCreateItem={async (payload) => {
          await handleCreateItem(payload);
        }}
        deleteConfirmItem={deleteConfirmItem}
        setDeleteConfirmItem={setDeleteConfirmItem}
        showCascadeCompletionModal={!!cascadeCompletionState}
        setShowCascadeCompletionModal={(open) => !open && setCascadeCompletionState(null)}
        cascadeStatusTarget={
          cascadeCompletionState
            ? { item: cascadeCompletionState.parentItem, newStatus: cascadeCompletionState.targetStatus }
            : null
        }
        setCascadeStatusTarget={() => {}}
        cascadeStatusChildren={cascadeCompletionState?.unfinishedChildren || []}
        setCascadeStatusChildren={() => {}}
        handleExecuteCascadeCompletion={handleExecuteCascadeCompletion}
        handleExecuteKeepParentOnly={handleExecuteKeepParentOnly}
        showCascadePromptModal={!!cascadePromptState}
        setShowCascadePromptModal={(open) => !open && setCascadePromptState(null)}
        cascadePromptTarget={
          cascadePromptState
            ? { item: cascadePromptState.targetItem, newStatus: cascadePromptState.targetStatus }
            : null
        }
        setCascadePromptTarget={() => {}}
        cascadePromptChildren={cascadePromptState?.relatedItems || []}
        setCascadePromptChildren={() => {}}
        handleExecuteCascadePrompt={handleExecuteCascadePrompt}
        handleExecuteKeepParentOnlyPrompt={handleExecuteKeepParentOnlyPrompt}
        isArchiveModalOpen={isArchiveModalOpen}
        setIsArchiveModalOpen={setIsArchiveModalOpen}
        currentProject={allProjects.find((p) => p.slug === projectSlug)}
        handleArchiveProject={handleArchiveCurrentProject}
        isArchiving={isArchiving}
        isReconciliationModalOpen={isReconciliationModalOpen}
        setIsReconciliationModalOpen={setIsReconciliationModalOpen}
        deviations={deviations}
        focusedDeviationId={focusedDeviationId}
        setFocusedDeviationId={setFocusedDeviationId}
        isAllProjects={isAllProjects}
        selectedSchemaProjectSlug={selectedSchemaProjectSlug}
        myDisplayName={myDisplayName}
        getHierarchyForProject={(slug) => {
          const p = allProjects.find((x) => x.slug === slug);
          return p?.settings?.hierarchy || projectSettings.hierarchy;
        }}
        getStatusesForProject={(slug) => {
          const p = allProjects.find((x) => x.slug === slug);
          return p?.settings?.statuses || projectSettings.statuses;
        }}
        handleApplyReconciliation={handleApplyReconciliation}
        handleBatchReconcile={handleBatchReconcile}
        isManageSprintsOpen={isManageSprintsOpen}
        setIsManageSprintsOpen={setIsManageSprintsOpen}
        handleSaveSprints={handleSaveSprints}
        availableSprintDefs={availableSprintDefs}
        editableSprintDefs={editableSprintDefs}
        hideCompletedSprints={hideCompletedSprints}
        onToggleHideCompletedSprints={handleToggleHideCompletedSprints}
        isSearchOpen={isSearchOpen}
        setIsSearchOpen={setIsSearchOpen}
        onMintRetried={handleMintRetried}
        onAssistWithGemini={
          isAssistantEnabled &&
          (!editingItem ||
            (() => {
              const itemProj = allProjects.find((p) => p.id === editingItem.project_id);
              return itemProj ? isProjectAssistantEnabled(itemProj.settings) : true;
            })())
            ? (ctx) => {
                const resolvedSlug =
                  ctx.scope === 'project' && editingItem
                    ? allProjects.find((p) => p.id === editingItem.project_id)?.slug ?? projectSlug
                    : ctx.projectSlug;
                openAssistantWithContext({
                  ...ctx,
                  ...(resolvedSlug && resolvedSlug !== 'all' && resolvedSlug !== 'portfolio'
                    ? { projectSlug: resolvedSlug }
                    : {}),
                });
              }
            : undefined
        }
      />

      {guardrailBarrierData && (
        <SprintGuardrailModal
          isOpen={true}
          onClose={() => setGuardrailBarrierData(null)}
          onConfirmSwap={handleConfirmGuardrailSwap}
          incomingItem={guardrailBarrierData.incomingItem}
          sprintName={guardrailBarrierData.sprintName}
          requiredEjectionPoints={guardrailBarrierData.requiredEjectionPoints}
          availableUnstartedItems={guardrailBarrierData.availableUnstartedItems}
          allSprintItems={guardrailBarrierData.allSprintItems}
          committedPoints={guardrailBarrierData.committedPoints}
          enteringItems={guardrailBarrierData.enteringItems}
          metricKey={getWorkMetricConfig(projectSettings).field_key}
          unit={getWorkMetricConfig(projectSettings).unit_label || 'pts'}
        />
      )}

      <BulkDeleteConfirmModal
        isOpen={isBulkDeleteModalOpen}
        onClose={() => {
          if (!isBulkApplying) {
            setIsBulkDeleteModalOpen(false);
            setItemsToBulkDelete([]);
          }
        }}
        onConfirm={handleConfirmBulkDelete}
        items={itemsToBulkDelete}
        isDeleting={isBulkApplying}
      />

      {/* Scope Delta Diff Modal for Sprint Board & Timeline Scrubber */}
      {isDiffModalOpen && (
        <SprintDiffModal
          isOpen={true}
          onClose={() => setIsDiffModalOpen(false)}
          sprintId={selectedSprint !== 'all' ? selectedSprint : 'current'}
          sprintName={selectedSprint !== 'all' ? selectedSprint : 'Sprint Backlog'}
          projectId={currentProjectId || projectSlug}
          tenantSlug={tenantSlug}
          snapshots={timelineSnapshots}
          initialBaseId={diffBaseId}
          initialTargetId={diffTargetId}
        />
      )}

      {/* Floating Multi-Item Bulk Actions Toolbar */}
      {isBulkSelectionBarActive && (
        <BulkActionsToolbar
          selectedCount={selectedItemIds.size}
          availableSprints={visibleSprints}
          statuses={projectSettings.statuses || []}
          projects={allProjects}
          currentProjectId={allProjects.find((p) => p.slug === projectSlug)?.id}
          onMoveToSprint={handleBulkMoveSprint}
          onSetStatus={handleBulkSetStatus}
          onAssignMember={handleBulkAssign}
          onAdjustPoints={handleBulkAdjustPoints}
          onChangeProject={handleBulkChangeProject}
          onDeleteSelected={handleBulkDelete}
          onClearSelection={handleDeselectAll}
          isApplying={isBulkApplying}
          onHeightChange={setBulkToolbarHeight}
        />
      )}

      {/* Floating Bulk Toast Notification */}
      {bulkToast && (
        <div
          role="status"
          aria-live="polite"
          style={
            isBulkSelectionBarActive
              ? { bottom: `${bulkBarEffectiveHeightPx + bulkBarBottomOffsetPx + 12}px` }
              : undefined
          }
          className="fixed bottom-20 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-lg bg-slate-900 text-slate-100 border border-slate-700 shadow-xl text-xs flex items-center space-x-2 animate-in fade-in slide-in-from-bottom-2 duration-200"
        >
          <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
          <span>{bulkToast}</span>
        </div>
      )}

      {/* High-Contrast Transition Guard Rejection Toast Notification */}
      {guardToast && (
        <GuardRejectionToast
          message={guardToast.message}
          errors={guardToast.errors}
          onDismiss={() => setGuardToast(null)}
        />
      )}

      {/* Persistent Error Toast for Item Mutations & Service Refusals */}
      {mutationErrorToast && (
        <MutationErrorToast
          error={mutationErrorToast}
          onDismiss={clearMutationError}
          canOverrideGuard={isWorkspaceAdmin && Boolean(pendingCapacityRetry)}
          isOverridingGuard={isRetryingMutation}
          onOverrideGuard={executeCapacityRetry}
        />
      )}

      {/* Non-Blocking Amber Warning Toast for Economic/Minting Side Effects */}
      {mutationWarningToast && mutationWarningToast.length > 0 && (
        <MutationWarningToast
          warnings={mutationWarningToast}
          onDismiss={() => setMutationWarningToast(null)}
          onRetryMint={isReadOnly ? undefined : handleRetryMint}
          isRetryingMint={isRetryingMint}
        />
      )}

      {/* Mobile Bottom Navigation */}
      {!(isKioskMode && activeTab === 'live') && (
        <MobileBottomNav
          activeTab={activeTab}
          onTabChange={handleTabChange}
          pointMode={pointMode}
          onPointModeChange={handlePointModeChange}
          tenantSlug={tenantSlug}
          projectSlug={projectSlug}
          analyticsHref={`/${tenantSlug}/${projectSlug}/analytics`}
        />
      )}

      {/* Dual-Scope Gemini Project Assistant Drawer */}
      <AssistantDrawer
        isOpen={isAssistantOpen && isAssistantEnabled}
        onClose={() => setIsAssistantOpen(false)}
        tenantSlug={tenantSlug}
        activeProjectSlug={projectSlug}
        availableProjects={allProjects}
        isReadOnly={isReadOnly}
        isWorkspaceAdmin={isWorkspaceAdmin}
        enabledModels={enabledAssistantModels}
        defaultModel={userAssistantPrefs.model ?? tenantInfo?.settings?.assistant?.default_model}
        defaultThinkingLevel={userAssistantPrefs.thinking_level}
        triggerContext={assistantTriggerContext}
        onConsumeTrigger={() => setAssistantTriggerContext(null)}
        onProposalApplied={async () => {
          await fetchData();
        }}
      />
    </div>
  );
}
