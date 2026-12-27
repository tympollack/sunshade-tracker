'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  X,
  ExternalLink,
  Copy,
  Check,
  Calendar,
  User,
  Hash,
  GitBranch,
  Layers,
  Save,
  Tag,
  Sliders,
  CheckSquare,
  Maximize2,
  Minimize2,
  ArrowLeft,
  ChevronRight,
  Clock,
  Eye,
  Edit3,
  MessageSquare,
  History,
  ListChecks,
} from 'lucide-react';
import {
  WorkItem,
  StatusDefinition,
  ProjectSettings,
  CustomMetadataFieldDefinition,
  CustomFieldType,
  AuditLogEntry,
  normalizeCustomField,
  getWorkMetricConfig,
} from '@/types/tracker';
import { CopyableRefId } from '@/components/CopyableRefId';
import { normalizeAssignee } from '@/lib/assignee-utils';
import { TransitionGuardWarningBanner } from '@/components/board/TransitionGuardFeedback';
import { InlineMutationErrorBanner } from '@/components/board/MutationErrorFeedback';
import { TransitionChecklist } from '@/components/work-items/TransitionChecklist';
import { MintAttestationBanner } from '@/components/work-items/MintAttestationBanner';
import { FollowEntityButton } from '@/components/notifications/FollowEntityButton';
import { VotarySentimentCard } from '@/components/votary/VotarySentimentCard';
import { resolveVotaryLinkage } from '@/lib/services/votaryService';
import {
  IngestConflictBanner,
  IngestConflictChip,
  getIngestConflicts,
  isApplicableIngestConflictField,
} from '@/components/work-items/IngestConflictBanner';
import type { IngestConflictEntry } from '@/types/tracker';
import { isItemCompletedInSettings } from '@/lib/sprint-utils';
import {
  ItemMutationError,
  ParsedItemMutationError,
  parseItemMutationError,
  toItemMutationError,
} from '@/lib/item-mutation-error';
import { useWorkspaceShellRhn, EXPANDED_RHN_THRESHOLD } from '@/components/layout/WorkspaceShell';
import { AssociatedItemsSection } from '@/components/drawer/AssociatedItemsSection';
import { WorkItemComments, MarkdownRenderer } from '@/components/WorkItemComments';
import { ActivityLogTab } from '@/components/modal/tabs/ActivityLogTab';
import { getHierarchyLevelColor } from '@/lib/hierarchy-colors';
import { QuickAddPayload } from '@/components/QuickAddModal';

export const RESERVED_METADATA_KEYS = new Set([
  'sprint',
  'status',
  'assignee',
  'story_points',
  'points',
  'parent_id',
  'project_id',
  'completed_at',
  'created_at',
  'updated_at',
  'closed_at',
  'deleted_at',
  'mint_status',
  'mint_error',
  'mint_attempted_at',
  'mint_authorized',
  'mint_authorized_at',
]);

export const CORE_ITEM_KEYS = new Set([
  'sprint',
  'status',
  'assignee',
  'parent_id',
  'project_id',
]);

export interface FieldVariance {
  delta: number;
  percentDiff: number | null;
  status: 'over' | 'under' | 'equal';
  targetKey: string;
  targetValue: number;
  actualValue: number;
}

export function formatFieldLabel(key: string): string {
  return key
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function coerceBoolean(val: any): boolean {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    return s === 'true' || s === '1' || s === 'yes';
  }
  if (typeof val === 'number') return val !== 0;
  return false;
}

export function inferFieldDefinitionFromKey(key: string): CustomMetadataFieldDefinition {
  const normalized = key.toLowerCase();
  let type: CustomFieldType = 'string';
  let options: string[] | undefined = undefined;

  if (
    normalized.endsWith('_date') ||
    normalized.startsWith('date_') ||
    normalized === 'date' ||
    normalized === 'due_date' ||
    normalized === 'target_date'
  ) {
    type = 'date';
  } else if (
    normalized.startsWith('is_') ||
    normalized.startsWith('has_') ||
    normalized.startsWith('should_')
  ) {
    type = 'boolean';
  } else if (
    normalized === 'priority' ||
    normalized === 'severity' ||
    normalized === 'risk' ||
    normalized === 'source_type'
  ) {
    type = 'enum';
    if (normalized === 'priority') {
      options = ['High', 'Medium', 'Low', 'Critical', 'P0', 'P1', 'P2', 'P3', 'P4'];
    } else if (normalized === 'severity') {
      options = ['critical', 'high', 'medium', 'low'];
    } else if (normalized === 'risk') {
      options = ['high', 'medium', 'low'];
    } else if (normalized === 'source_type') {
      options = ['github', 'linear', 'jira', 'manual'];
    }
  } else if (
    normalized === 'story_points' ||
    normalized === 'points' ||
    normalized === 'complexity' ||
    normalized.includes('hours') ||
    normalized.includes('cost') ||
    normalized.includes('budget') ||
    normalized.includes('points') ||
    normalized.includes('score') ||
    normalized.includes('amount') ||
    normalized.includes('variance')
  ) {
    type = 'number';
  }

  return {
    key,
    label: formatFieldLabel(key),
    type,
    options,
  };
}

export function resolveCustomMetadataFields(
  projectSettings?: ProjectSettings | null,
  customMetadataFieldsProp?: CustomMetadataFieldDefinition[]
): CustomMetadataFieldDefinition[] {
  let fields: CustomMetadataFieldDefinition[] = [];
  if (customMetadataFieldsProp && customMetadataFieldsProp.length > 0) {
    fields = customMetadataFieldsProp;
  } else if (projectSettings?.custom_metadata_fields && projectSettings.custom_metadata_fields.length > 0) {
    fields = projectSettings.custom_metadata_fields;
  } else if (projectSettings?.custom_fields && projectSettings.custom_fields.length > 0) {
    fields = projectSettings.custom_fields.map((fieldKey) => {
      const def = normalizeCustomField(fieldKey);
      if (def.type && def.type !== 'string') {
        return def as CustomMetadataFieldDefinition;
      }
      return inferFieldDefinitionFromKey(def.key);
    });
  }

  // Filter out top-level core keys so they never duplicate core item controls
  return fields
    .filter((field) => !CORE_ITEM_KEYS.has(field.key.toLowerCase()))
    .map((field) => {
      if (!field.type) {
      const inferred = inferFieldDefinitionFromKey(field.key);
      return {
        ...field,
        type: inferred.type,
        options: field.options || inferred.options,
      };
    }
    return field;
  });
}

export function calculateFieldVariance(
  actualValue: number | null | undefined,
  targetValue: number | null | undefined,
  targetKey: string
): FieldVariance | null {
  if (
    actualValue === null ||
    actualValue === undefined ||
    actualValue === ('' as any) ||
    isNaN(Number(actualValue)) ||
    targetValue === null ||
    targetValue === undefined ||
    targetValue === ('' as any) ||
    isNaN(Number(targetValue))
  ) {
    return null;
  }

  const actual = Number(actualValue);
  const target = Number(targetValue);
  const rawDelta = actual - target;

  let status: 'over' | 'under' | 'equal' = 'equal';
  if (rawDelta > 0.00001) status = 'over';
  else if (rawDelta < -0.00001) status = 'under';
  else status = 'equal';

  const delta = Math.round(rawDelta * 10000) / 10000;

  let percentDiff: number | null = null;
  if (target !== 0) {
    percentDiff = Math.round((rawDelta / target) * 100);
  }

  return {
    delta,
    percentDiff,
    status,
    targetKey,
    targetValue: target,
    actualValue: actual,
  };
}

export function findTargetFieldKey(
  field: CustomMetadataFieldDefinition,
  allFields: CustomMetadataFieldDefinition[],
  metadata: Record<string, any>
): string | null {
  if (field.target_field) {
    return field.target_field;
  }

  const reversePair = allFields.find((f) => f.actual_field === field.key);
  if (reversePair) {
    return reversePair.key;
  }

  const key = field.key.toLowerCase();
  if (key.startsWith('actual_') || key.startsWith('actual')) {
    const suffix = key.replace(/^actual_?/, '');

    if (suffix === 'cost' || suffix === 'spend') {
      const budgetKey =
        allFields.find((f) => f.key.toLowerCase() === 'budget')?.key ||
        (metadata['budget'] !== undefined ? 'budget' : null);
      if (budgetKey) return budgetKey;
    }

    if (suffix === 'points') {
      const ptsKey =
        allFields.find(
          (f) => f.key.toLowerCase() === 'story_points' || f.key.toLowerCase() === 'points'
        )?.key ||
        (metadata['story_points'] !== undefined
          ? 'story_points'
          : metadata['points'] !== undefined
          ? 'points'
          : null);
      if (ptsKey) return ptsKey;
    }

    const candidates = [
      `planned_${suffix}`,
      `target_${suffix}`,
      `budget_${suffix}`,
      `estimated_${suffix}`,
      `estimate_${suffix}`,
      suffix,
    ];

    for (const cand of candidates) {
      const matchInFields = allFields.find((f) => f.key.toLowerCase() === cand.toLowerCase());
      if (matchInFields) return matchInFields.key;
      if (metadata[cand] !== undefined) return cand;
    }
  }

  return null;
}

export function VarianceBadge({
  variance,
  actualKey,
}: {
  variance: FieldVariance;
  actualKey?: string;
}) {
  const { delta, percentDiff, status } = variance;
  const sign = delta > 0 ? '+' : '';
  const percentText =
    percentDiff !== null ? ` (${percentDiff > 0 ? '+' : ''}${percentDiff}%)` : '';
  const text = `${sign}${delta}${percentText}`;

  const colorStyles =
    status === 'over'
      ? 'bg-amber-950/70 border-amber-800/60 text-amber-300'
      : status === 'under'
      ? 'bg-emerald-950/70 border-emerald-800/60 text-emerald-300'
      : 'bg-slate-800 border-slate-700 text-slate-300';

  return (
    <span
      data-testid={actualKey ? `variance-badge-${actualKey}` : `variance-badge-${variance.targetKey}`}
      data-target-field={variance.targetKey}
      className={`text-[10px] font-mono px-1.5 py-0.5 rounded border font-medium shrink-0 inline-flex items-center ${colorStyles}`}
      title={`Variance vs ${variance.targetKey}: ${text}`}
    >
      {text}
    </span>
  );
}

function getFieldIcon(field: CustomMetadataFieldDefinition) {
  switch (field.type) {
    case 'number':
      return <Hash className="w-3.5 h-3.5" />;
    case 'date':
      return <Calendar className="w-3.5 h-3.5" />;
    case 'boolean':
      return <CheckSquare className="w-3.5 h-3.5" />;
    case 'enum':
      return <Sliders className="w-3.5 h-3.5" />;
    case 'string':
    default:
      return <Tag className="w-3.5 h-3.5" />;
  }
}

export interface WorkItemInspectorDrawerProps {
  item: WorkItem | null;
  isOpen: boolean;
  onClose: () => void;
  onUpdateItem?: (
    id: string,
    updates: Partial<WorkItem> & {
      metadata?: Record<string, any>;
      override_guard?: boolean;
      override_capacity?: boolean;
    }
  ) => Promise<WorkItem | void> | void;
  onHydratedAssociatedItems?: (items: WorkItem[]) => void;
  onExpandFull?: (item: WorkItem) => void;
  availableStatuses?: StatusDefinition[];
  availableSprints?: string[];
  availableAssignees?: string[];
  allItems?: WorkItem[];
  isReadOnly?: boolean;
  isWorkspaceAdmin?: boolean;
  tenantSlug: string;
  projectSlug?: string;
  projectSettings?: ProjectSettings | null;
  customMetadataFields?: CustomMetadataFieldDefinition[];
  onMintRetried?: (updatedItem: WorkItem) => void;
  isExpanded?: boolean;
  onToggleExpand?: () => void;
  onSelectItem?: (item: WorkItem) => void;
  onCreateChildTask?: (payload: QuickAddPayload) => Promise<WorkItem | void>;
  onRefresh?: () => Promise<void> | void;
  currentUser?: { full_name?: string; email?: string } | null;
}

export function WorkItemInspectorDrawer({
  item,
  isOpen,
  onClose,
  onUpdateItem,
  onExpandFull,
  availableStatuses = [],
  availableSprints = [],
  availableAssignees = [],
  allItems = [],
  isReadOnly = false,
  isWorkspaceAdmin = false,
  tenantSlug,
  projectSlug,
  projectSettings,
  customMetadataFields,
  onMintRetried,
  isExpanded: controlledIsExpanded,
  onToggleExpand: controlledOnToggleExpand,
  onSelectItem,
  onCreateChildTask,
  onRefresh,
  onHydratedAssociatedItems,
  currentUser,
}: WorkItemInspectorDrawerProps) {
  const shellRhn = useWorkspaceShellRhn();
  const drawerRootRef = useRef<HTMLDivElement | null>(null);
  const descTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [manualExpandOverride, setManualExpandOverride] = useState<boolean | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(0);

  // Navigation history stack for parent/child inline inspection
  const [historyStack, setHistoryStack] = useState<WorkItem[]>([]);
  const [internalSelectedItem, setInternalSelectedItem] = useState<WorkItem | null>(null);
  const isInternalNavTargetIdRef = useRef<string | null>(null);

  const [fetchedChildren, setFetchedChildren] = useState<WorkItem[]>([]);
  const [fetchedParent, setFetchedParent] = useState<WorkItem | null>(null);
  const [isLoadingChildren, setIsLoadingChildren] = useState(false);
  const [isHydratingDetails, setIsHydratingDetails] = useState(false);

  const activeItem = useMemo(() => {
    if (internalSelectedItem) {
      return allItems.find((it) => it.id === internalSelectedItem.id) || internalSelectedItem;
    }
    return item;
  }, [internalSelectedItem, item, allItems]);

  useEffect(() => {
    if (!isOpen) {
      setManualExpandOverride(null);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!item?.id) {
      setHistoryStack([]);
      setInternalSelectedItem(null);
      isInternalNavTargetIdRef.current = null;
      return;
    }
    if (isInternalNavTargetIdRef.current === item.id) {
      isInternalNavTargetIdRef.current = null;
      return;
    }
    setHistoryStack([]);
    setInternalSelectedItem(null);
  }, [item?.id]);

  useEffect(() => {
    if (!isOpen || typeof ResizeObserver === 'undefined') return;
    const node = drawerRootRef.current;
    if (!node) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect?.width > 0) {
          setMeasuredWidth(entry.contentRect.width);
        }
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [isOpen]);

  const effectiveExpanded =
    controlledIsExpanded !== undefined
      ? controlledIsExpanded
      : shellRhn
      ? shellRhn.isEffectiveRightExpanded || measuredWidth >= EXPANDED_RHN_THRESHOLD
      : manualExpandOverride !== null
      ? manualExpandOverride
      : measuredWidth >= EXPANDED_RHN_THRESHOLD;

  const handleToggleExpand = () => {
    if (controlledOnToggleExpand) {
      controlledOnToggleExpand();
    } else if (shellRhn) {
      shellRhn.toggleRightExpand();
    } else {
      setManualExpandOverride(!effectiveExpanded);
    }
  };

  const readWorkMetricValue = (
    metadata: Record<string, any> | undefined,
    fieldKey: string
  ): number | '' => {
    const raw =
      metadata?.[fieldKey] ??
      (fieldKey === 'story_points' ? metadata?.points ?? metadata?.estimate : undefined);
    if (raw === undefined || raw === null || raw === '') return '';
    const num = Number(raw);
    return isNaN(num) ? '' : num;
  };

  const [copiedLink, setCopiedLink] = useState(false);
  const [title, setTitle] = useState(activeItem?.title || '');
  const [description, setDescription] = useState(activeItem?.description || '');
  const [descMode, setDescMode] = useState<'write' | 'preview'>('write');
  const [status, setStatus] = useState(activeItem?.status || '');
  const [assignee, setAssignee] = useState(normalizeAssignee(activeItem?.assignee) || '');
  const metricConfig = useMemo(() => getWorkMetricConfig(projectSettings), [projectSettings]);
  const [points, setPoints] = useState<number | ''>(
    readWorkMetricValue(activeItem?.metadata, metricConfig.field_key)
  );
  const [sprint, setSprint] = useState(activeItem?.metadata?.sprint || '');
  const [parentId, setParentId] = useState(activeItem?.parent_id || '');
  const [isSaving, setIsSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<ParsedItemMutationError | null>(null);

  const [activityTab, setActivityTab] = useState<'comments' | 'activity'>('comments');
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [isLoadingLogs, setIsLoadingLogs] = useState(false);
  const [commentsCount, setCommentsCount] = useState<number>(0);

  const [addedCustomFieldKeys, setAddedCustomFieldKeys] = useState<string[]>([]);

  useEffect(() => {
    setAddedCustomFieldKeys([]);
    setDescMode('write');
    setCommentsCount(0);
  }, [activeItem?.id]);

  const resolvedFields = useMemo(() => {
    const configuredFields = resolveCustomMetadataFields(projectSettings, customMetadataFields);
    const configuredKeys = new Set(configuredFields.map((f) => f.key.toLowerCase()));

    const customProperties = Object.entries(activeItem?.metadata || {}).filter(
      ([key, val]) =>
        !RESERVED_METADATA_KEYS.has(key.toLowerCase()) &&
        !configuredKeys.has(key.toLowerCase()) &&
        // Only infer editor inputs for scalar primitive types to avoid corrupting structured arrays/objects
        (typeof val === 'string' ||
          typeof val === 'number' ||
          typeof val === 'boolean' ||
          val === null ||
          val === undefined)
    );

    const dynamicFields: CustomMetadataFieldDefinition[] = customProperties.map(([key]) =>
      inferFieldDefinitionFromKey(key)
    );

    const existingKeySet = new Set([
      ...configuredFields.map((f) => f.key.toLowerCase()),
      ...dynamicFields.map((f) => f.key.toLowerCase()),
    ]);

    const additionalFields: CustomMetadataFieldDefinition[] = addedCustomFieldKeys
      .filter((k) => !existingKeySet.has(k.toLowerCase()))
      .map((k) => inferFieldDefinitionFromKey(k));

    return [...configuredFields, ...dynamicFields, ...additionalFields];
  }, [projectSettings, customMetadataFields, activeItem?.metadata, addedCustomFieldKeys]);
  const hasExplicitPointsField = useMemo(
    () =>
      resolvedFields.some(
        (f) =>
          f.key === metricConfig.field_key ||
          (metricConfig.field_key === 'story_points' &&
            (f.key === 'story_points' || f.key === 'points'))
      ),
    [resolvedFields, metricConfig.field_key]
  );
  const [localMeta, setLocalMeta] = useState<Record<string, any>>({});
  const isSavingRef = useRef(false);
  const pendingSavesRef = useRef(0);
  const saveQueueRef = useRef<Promise<any>>(Promise.resolve());
  const latestMetadataRef = useRef<Record<string, any>>({});
  const lastConfirmedItemRef = useRef<WorkItem | null>(null);
  const currentDrawerItemIdRef = useRef<string | null>(null);
  const hydratedDrawerDetailsRef = useRef<{ id: string; description: string; metadata: Record<string, any> } | null>(null);
  const lastFailedPayloadRef = useRef<{
    itemId: string;
    payload: Partial<WorkItem> & {
      metadata?: Record<string, any>;
      override_guard?: boolean;
      override_capacity?: boolean;
    };
  } | null>(null);

  useEffect(() => {
    if (activeItem) {
      const isSameItem = currentDrawerItemIdRef.current === activeItem.id;
      const prevConfirmed = lastConfirmedItemRef.current;
      currentDrawerItemIdRef.current = activeItem.id;
      if (!isSameItem || pendingSavesRef.current === 0) {
        lastConfirmedItemRef.current = activeItem;
      }

      setStatus(activeItem.status || '');
      setAssignee(normalizeAssignee(activeItem.assignee) || '');
      setPoints(readWorkMetricValue(activeItem.metadata, metricConfig.field_key));
      setSprint(activeItem.metadata?.sprint || '');
      setParentId(activeItem.parent_id || '');
      if (!isSameItem) {
        pendingSavesRef.current = 0;
        setIsSaving(false);
        setErrorMessage(null);
        setErrorState(null);
        lastFailedPayloadRef.current = null;
      }

      if (!isSameItem) {
        // Switching to a different item: clear cached hydration details and reset fields from new item
        hydratedDrawerDetailsRef.current = null;
        setTitle(activeItem.title || '');
        setDescription(activeItem.description || '');
        const meta = activeItem.metadata ? { ...activeItem.metadata } : {};
        setLocalMeta(meta);
        latestMetadataRef.current = meta;
      } else {
        // Same item updated inline (e.g. delta refresh, mint retry, status, points or title changed):
        // Preserve unsaved local title/description drafts and hydrated hidden metadata like agent_prompt
        const isTitleDirty = Boolean(prevConfirmed && title !== (prevConfirmed.title || ''));
        if (!isTitleDirty) {
          setTitle(activeItem.title || '');
        }

        const baselineDesc =
          prevConfirmed?.description ?? hydratedDrawerDetailsRef.current?.description ?? '';
        const isDescDirty = Boolean(prevConfirmed && description !== baselineDesc);
        if (!isDescDirty) {
          if (activeItem.description !== undefined && activeItem.description !== null) {
            setDescription(activeItem.description);
          } else if (hydratedDrawerDetailsRef.current?.description) {
            setDescription(hydratedDrawerDetailsRef.current.description);
          }
        }

        const incomingMeta = activeItem.metadata ? { ...activeItem.metadata } : {};
        // Preserve heavy fields omitted by the thin projection (specifically agent_prompt)
        if (
          hydratedDrawerDetailsRef.current?.metadata?.agent_prompt !== undefined &&
          incomingMeta.agent_prompt === undefined
        ) {
          incomingMeta.agent_prompt = hydratedDrawerDetailsRef.current.metadata.agent_prompt;
        }

        setLocalMeta(incomingMeta);
        latestMetadataRef.current = incomingMeta;
      }
    }
  }, [activeItem, metricConfig.field_key]);

  // On-demand full detail & associated-items hydration from GET /api/v1/items/[id] (TASK-TRK-THIN-ITEM-PROJECTION)
  useEffect(() => {
    if (!activeItem?.id || !isOpen) {
      setIsHydratingDetails(false);
      setIsLoadingChildren(false);
      return;
    }

    let isCancelled = false;
    const needsDescHydration =
      activeItem.description === undefined || activeItem.description === null;
    if (needsDescHydration && hydratedDrawerDetailsRef.current?.id !== activeItem.id) {
      setIsHydratingDetails(true);
    } else {
      setIsHydratingDetails(false);
    }
    setFetchedChildren([]);
    setFetchedParent(null);
    setIsLoadingChildren(true);

    const endpoint = `/api/v1/items/${encodeURIComponent(activeItem.id)}?include_associated=true`;

    fetch(endpoint, {
      headers: tenantSlug ? { 'x-tenant-slug': tenantSlug } : {},
    })
      .then((res) => (res?.ok ? res.json() : null))
      .then((data) => {
        if (isCancelled) return;
        const hydratedBatch: WorkItem[] = [];
        if (Array.isArray(data?.children)) {
          setFetchedChildren(data.children);
          hydratedBatch.push(...data.children);
        }
        if (data?.parent) {
          setFetchedParent(data.parent);
          hydratedBatch.push(data.parent);
        }
        if (data?.item) {
          hydratedBatch.push(data.item);
        }
        if (hydratedBatch.length > 0) {
          onHydratedAssociatedItems?.(hydratedBatch);
        }
        if (!data?.item) return;
        const fullItem: WorkItem = data.item;

        if (fullItem.description !== undefined && fullItem.description !== null) {
          setDescription((prev) => (prev ? prev : fullItem.description || ''));
        }

        if (fullItem.metadata) {
          setLocalMeta((prev) => {
            const nextMeta = { ...fullItem.metadata, ...prev };
            latestMetadataRef.current = nextMeta;
            return nextMeta;
          });
          setPoints((prev) =>
            prev !== '' ? prev : readWorkMetricValue(fullItem.metadata, metricConfig.field_key)
          );
        }

        hydratedDrawerDetailsRef.current = {
          id: fullItem.id,
          description: fullItem.description || '',
          metadata: fullItem.metadata || {},
        };
      })
      .catch(() => {})
      .finally(() => {
        if (!isCancelled) {
          setIsHydratingDetails(false);
          setIsLoadingChildren(false);
        }
      });

    return () => {
      isCancelled = true;
    };
  }, [activeItem?.id, isOpen, tenantSlug, metricConfig.field_key]);

  const fetchAuditLogs = async (targetItemId: string) => {
    if (!targetItemId) return;
    setIsLoadingLogs(true);
    try {
      const res = await fetch(`/api/v1/audit-logs?item_id=${encodeURIComponent(targetItemId)}`, {
        headers: tenantSlug ? { 'x-tenant-slug': tenantSlug } : {},
      });
      if (res?.ok) {
        const data = await res.json();
        if (currentDrawerItemIdRef.current === targetItemId) {
          setAuditLogs(data.audit_logs || []);
        }
      }
    } catch {
      // Graceful ignore in offline or unit test mode
    } finally {
      if (currentDrawerItemIdRef.current === targetItemId) {
        setIsLoadingLogs(false);
      }
    }
  };

  useEffect(() => {
    if (!effectiveExpanded || !isOpen || !activeItem?.id) return;
    setAuditLogs([]);
    fetchAuditLogs(activeItem.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveExpanded, isOpen, activeItem?.id, tenantSlug]);

  const parentItem = useMemo(() => {
    if (!activeItem?.parent_id) return null;
    return (
      allItems.find((it) => it.id === activeItem.parent_id) ||
      (fetchedParent?.id === activeItem.parent_id ? fetchedParent : null)
    );
  }, [activeItem?.parent_id, allItems, fetchedParent]);

  const effectiveProjectSettingsObj = useMemo<ProjectSettings>(
    () =>
      projectSettings || {
        schema_version: '1.0',
        hierarchy: [],
        statuses: availableStatuses,
        custom_fields: [],
      },
    [projectSettings, availableStatuses]
  );

  if (!isOpen || !activeItem) {
    return null;
  }

  const handleInspectItem = (target: WorkItem) => {
    if (!activeItem || target.id === activeItem.id) return;
    setHistoryStack((prev) => [...prev, activeItem]);
    if (onSelectItem) {
      isInternalNavTargetIdRef.current = target.id;
      onSelectItem(target);
    } else {
      setInternalSelectedItem(target);
    }
  };

  const handleNavigateBack = () => {
    if (historyStack.length === 0) return;
    const prevItem = historyStack[historyStack.length - 1];
    const nextStack = historyStack.slice(0, -1);
    setHistoryStack(nextStack);
    const resolvedPrev = allItems.find((it) => it.id === prevItem.id) || prevItem;
    if (onSelectItem) {
      isInternalNavTargetIdRef.current = resolvedPrev.id;
      onSelectItem(resolvedPrev);
    } else {
      setInternalSelectedItem(nextStack.length === 0 && item?.id === resolvedPrev.id ? null : resolvedPrev);
    }
  };

  const handleCopyLink = async () => {
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('item', activeItem.external_ref_id || activeItem.id);
      await navigator.clipboard.writeText(url.toString());
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    } catch {}
  };

  const handleFieldChange = async (
    updates: Partial<WorkItem> & {
      metadata?: Record<string, any>;
      override_guard?: boolean;
      override_capacity?: boolean;
    },
    targetItemIdOverride?: string
  ) => {
    if (isReadOnly || !onUpdateItem || !activeItem) return;

    const saveItemId = targetItemIdOverride || activeItem.id;
    if (targetItemIdOverride && activeItem.id !== targetItemIdOverride) return;

    if (updates.metadata) {
      latestMetadataRef.current = {
        ...latestMetadataRef.current,
        ...updates.metadata,
      };
      if (updates.metadata.sprint === null) {
        delete latestMetadataRef.current.sprint;
        delete latestMetadataRef.current.sprint_id;
      }
    }

    const payload = {
      ...updates,
      ...(updates.metadata
        ? {
            metadata: {
              ...latestMetadataRef.current,
              ...updates.metadata,
            },
          }
        : {}),
    };

    setIsSaving(true);
    setErrorMessage(null);
    setErrorState(null);

    const rollback = () => {
      // Only reset local UI state if current item is still the one being rolled back and no subsequent saves are queued
      if (currentDrawerItemIdRef.current === saveItemId && pendingSavesRef.current <= 1) {
        const confirmed = lastConfirmedItemRef.current || activeItem;
        setTitle(confirmed.title || '');
        setDescription(confirmed.description || '');
        setStatus(confirmed.status || '');
        setAssignee(normalizeAssignee(confirmed.assignee) || '');
        setPoints(readWorkMetricValue(confirmed.metadata, metricConfig.field_key));
        setSprint(confirmed.metadata?.sprint || '');
        setParentId(confirmed.parent_id || '');
        const prevMeta = confirmed.metadata ? { ...confirmed.metadata } : {};
        setLocalMeta(prevMeta);
        latestMetadataRef.current = prevMeta;
      }
    };

    const recordSaveSuccess = () => {
      if (currentDrawerItemIdRef.current === saveItemId) {
        const base = lastConfirmedItemRef.current || activeItem;
        lastConfirmedItemRef.current = {
          ...base,
          ...payload,
          ...(payload.metadata
            ? {
                metadata: (() => {
                  const mergedMeta = {
                    ...(base.metadata || {}),
                    ...payload.metadata,
                  };
                  if (!Object.prototype.hasOwnProperty.call(payload.metadata, 'ingest_conflicts')) {
                    delete mergedMeta.ingest_conflicts;
                  }
                  return mergedMeta;
                })(),
              }
            : {}),
        };
      }

      if (hydratedDrawerDetailsRef.current && hydratedDrawerDetailsRef.current.id === saveItemId) {
        if (payload.metadata) {
          hydratedDrawerDetailsRef.current.metadata = {
            ...hydratedDrawerDetailsRef.current.metadata,
            ...payload.metadata,
          };
          if (payload.metadata.sprint === null) {
            delete hydratedDrawerDetailsRef.current.metadata.sprint;
            delete hydratedDrawerDetailsRef.current.metadata.sprint_id;
          }
          if (!Object.prototype.hasOwnProperty.call(payload.metadata, 'ingest_conflicts')) {
            delete hydratedDrawerDetailsRef.current.metadata.ingest_conflicts;
          }
        }
        if (payload.description !== undefined) {
          hydratedDrawerDetailsRef.current.description = payload.description || '';
        }
      }
    };

    const doSave = (): Promise<void> | void => {
      try {
        const result = onUpdateItem(saveItemId, payload);

        if (result && typeof (result as any).then === 'function') {
          return (result as Promise<any>)
            .then(() => {
              if (lastFailedPayloadRef.current?.itemId === saveItemId) {
                lastFailedPayloadRef.current = null;
              }
              recordSaveSuccess();
            })
            .catch((err: any) => {
              if (currentDrawerItemIdRef.current === saveItemId) {
                const parsed = toItemMutationError(err, 'Failed to update field');
                lastFailedPayloadRef.current = { itemId: saveItemId, payload };
                setErrorMessage(parsed.error);
                setErrorState(parsed);
              }
              rollback();
            })
            .finally(() => {
              if (currentDrawerItemIdRef.current === saveItemId) {
                pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1);
                if (pendingSavesRef.current === 0) {
                  setIsSaving(false);
                }
              }
            });
        } else {
          if (lastFailedPayloadRef.current?.itemId === saveItemId) {
            lastFailedPayloadRef.current = null;
          }
          recordSaveSuccess();
          if (currentDrawerItemIdRef.current === saveItemId) {
            pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1);
            if (pendingSavesRef.current === 0) {
              setIsSaving(false);
            }
          }
        }
      } catch (err: any) {
        if (currentDrawerItemIdRef.current === saveItemId) {
          const parsed = toItemMutationError(err, 'Failed to update field');
          lastFailedPayloadRef.current = { itemId: saveItemId, payload };
          setErrorMessage(parsed.error);
          setErrorState(parsed);
        }
        rollback();
        if (currentDrawerItemIdRef.current === saveItemId) {
          pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1);
          if (pendingSavesRef.current === 0) {
            setIsSaving(false);
          }
        }
      }
    };

    pendingSavesRef.current++;
    setIsSaving(true);
    setErrorMessage(null);
    setErrorState(null);

    let currentExecution: Promise<any>;
    if (pendingSavesRef.current === 1) {
      const maybePromise = doSave();
      if (maybePromise && typeof maybePromise.then === 'function') {
        currentExecution = maybePromise;
        saveQueueRef.current = currentExecution;
      } else {
        currentExecution = Promise.resolve();
        saveQueueRef.current = currentExecution;
      }
    } else {
      currentExecution = saveQueueRef.current.then(doSave, doSave);
      saveQueueRef.current = currentExecution;
    }

    await currentExecution;
  };

  const handleRetryWithGuardOverride = async () => {
    const failed = lastFailedPayloadRef.current;
    if (isReadOnly || !onUpdateItem || !activeItem || !failed || failed.itemId !== activeItem.id || isSaving) {
      return;
    }
    const retryPayload = {
      ...failed.payload,
      override_guard: true,
    };
    if ('assignee' in retryPayload) {
      setAssignee(normalizeAssignee(retryPayload.assignee) || '');
    }
    if (retryPayload.status) {
      setStatus(retryPayload.status);
    }
    await handleFieldChange(retryPayload, failed.itemId);
  };

  const handleStatusChange = (newStatus: string) => {
    setStatus(newStatus);
    handleFieldChange({ status: newStatus });
  };

  const handleAssigneeChange = (newAssignee: string) => {
    const canonical = normalizeAssignee(newAssignee) || '';
    setAssignee(canonical);
    handleFieldChange({ assignee: canonical || null });
  };

  const handlePointsBlur = () => {
    const num = points === '' ? null : Number(points);
    const originalPoints = readWorkMetricValue(activeItem.metadata, metricConfig.field_key);
    const originalNum = originalPoints === '' ? null : originalPoints;
    if (num === originalNum) {
      return;
    }
    const updatedMetadata: Record<string, any> = {
      ...(activeItem.metadata || {}),
      ...localMeta,
      ...latestMetadataRef.current,
      [metricConfig.field_key]: num,
    };
    if (metricConfig.field_key === 'story_points') {
      updatedMetadata.story_points = num;
      updatedMetadata.points = num;
    }
    setLocalMeta(updatedMetadata);
    handleFieldChange({ metadata: updatedMetadata });
  };

  const handleCustomFieldChange = (key: string, value: any) => {
    setLocalMeta((prev) => ({ ...prev, [key]: value }));
  };

  const handleCustomFieldCommit = (key: string, value: any) => {
    const original = activeItem?.metadata?.[key];
    // Guard against overwriting structured arrays or objects with plain strings
    if (Array.isArray(original) || (typeof original === 'object' && original !== null)) {
      return;
    }
    // Prevent unneeded writes when value is unchanged
    if (value === (original ?? null) || (value === '' && (original === null || original === undefined))) {
      return;
    }
    const nextMeta = {
      ...(activeItem?.metadata || {}),
      ...localMeta,
      ...latestMetadataRef.current,
      [key]: value,
    };
    if (key === 'story_points' || key === 'points') {
      nextMeta.story_points = value;
      nextMeta.points = value;
      setPoints(value !== null && value !== undefined && value !== '' ? Number(value) : '');
    }
    setLocalMeta(nextMeta);
    handleFieldChange({ metadata: nextMeta });
  };

  const handleSprintChange = (newSprint: string) => {
    setSprint(newSprint);
    const updatedMetadata: Record<string, any> = {
      ...(activeItem.metadata || {}),
      ...localMeta,
      ...latestMetadataRef.current,
      sprint: newSprint || null,
    };
    if (!newSprint || newSprint !== activeItem.metadata?.sprint) {
      delete updatedMetadata.sprint_id;
    }
    if (!newSprint) {
      delete updatedMetadata.sprint;
    }
    setLocalMeta(updatedMetadata);
    latestMetadataRef.current = { ...updatedMetadata };

    if (hydratedDrawerDetailsRef.current && hydratedDrawerDetailsRef.current.id === activeItem.id) {
      hydratedDrawerDetailsRef.current.metadata = {
        ...hydratedDrawerDetailsRef.current.metadata,
        ...updatedMetadata,
      };
      if (!newSprint) {
        delete hydratedDrawerDetailsRef.current.metadata.sprint;
        delete hydratedDrawerDetailsRef.current.metadata.sprint_id;
      }
    }

    handleFieldChange({
      sprint_id: newSprint ? undefined : null,
      metadata: { ...updatedMetadata, sprint: newSprint || null },
    });
  };

  const handleParentChange = (newParent: string) => {
    setParentId(newParent);
    handleFieldChange({ parent_id: newParent || null });
  };

  const handleDescriptionBlur = () => {
    if (description !== activeItem.description) {
      handleFieldChange({ description });
    }
  };

  const handleTitleBlur = () => {
    if (title !== activeItem.title && title.trim()) {
      handleFieldChange({ title: title.trim() });
    }
  };

  const handleInsertDescriptionSnippet = (snippet: string) => {
    if (isReadOnly || isHydratingDetails) return;
    setDescMode('write');
    const next = description
      ? `${description.replace(/\s+$/, '')}\n\n${snippet}`
      : snippet;
    setDescription(next);
    handleFieldChange({ description: next });
    setTimeout(() => {
      descTextareaRef.current?.focus();
    }, 0);
  };

  const handleUpdateChildStatus = async (childId: string, nextStatus: string): Promise<WorkItem | void> => {
    if (isReadOnly) return;
    const inWorkspaceList = allItems.some((it) => it.id === childId);
    let updatedItem: WorkItem | undefined;

    if (onUpdateItem && (inWorkspaceList || onHydratedAssociatedItems || !tenantSlug)) {
      const res = await onUpdateItem(childId, { status: nextStatus });
      if (res && typeof res === 'object') {
        updatedItem = res as WorkItem;
      }
    } else if (tenantSlug) {
      const res = await fetch('/api/v1/items', {
        method: 'PATCH',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'x-tenant-slug': tenantSlug,
        },
        body: JSON.stringify({ id: childId, status: nextStatus }),
      });
      if (!res.ok) {
        const parsedErr = await parseItemMutationError(res, 'Failed to update child item status');
        throw new ItemMutationError(parsedErr);
      }
      const data = await res.json().catch(() => null);
      if (data?.item && typeof data.item === 'object') {
        updatedItem = data.item as WorkItem;
      }
    } else {
      return;
    }

    setFetchedChildren((prev) =>
      prev.map((c) =>
        c.id === childId
          ? { ...c, ...(updatedItem || { status: nextStatus }) }
          : c
      )
    );
    if (updatedItem) {
      onHydratedAssociatedItems?.([updatedItem]);
    }
    return updatedItem;
  };

  const formatTimestamp = (iso?: string | null) => {
    if (!iso) return '—';
    try {
      return new Date(iso).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return String(iso);
    }
  };

  const pointsLabel = metricConfig.label || 'Story Points';
  const acceptanceCriteriaArray = Array.isArray(localMeta.acceptance_criteria)
    ? (localMeta.acceptance_criteria as string[])
    : null;

  const ingestConflicts = getIngestConflicts(localMeta);

  const buildMetadataWithoutConflict = (conflictField: string) => {
    const remaining = getIngestConflicts(latestMetadataRef.current).filter(
      (entry) => entry.field !== conflictField
    );
    const nextMeta = { ...latestMetadataRef.current };
    if (remaining.length > 0) {
      nextMeta.ingest_conflicts = remaining;
    } else {
      delete nextMeta.ingest_conflicts;
    }
    return nextMeta;
  };

  const handleKeepIngestConflict = async (conflict: IngestConflictEntry) => {
    if (isReadOnly) return;
    const nextMeta = buildMetadataWithoutConflict(conflict.field);
    latestMetadataRef.current = { ...nextMeta };
    setLocalMeta(nextMeta);
    await handleFieldChange({ metadata: nextMeta });
  };

  const handleApplyIngestConflict = async (
    conflict: IngestConflictEntry
  ): Promise<string | void> => {
    if (isReadOnly) return;
    if (!isApplicableIngestConflictField(conflict.field, metricConfig.field_key)) {
      return `Refusing to apply untrusted or protected field "${conflict.field}".`;
    }
    const nextMeta = buildMetadataWithoutConflict(conflict.field);
    const updates: Partial<WorkItem> & { metadata: Record<string, any> } = {
      metadata: nextMeta,
    };

    if (conflict.field === 'status') {
      const nextStatus = String(conflict.incoming_value ?? '');
      if (!nextStatus) {
        return 'Incoming status value is empty and cannot be applied.';
      }
      setStatus(nextStatus);
      updates.status = nextStatus;
    } else if (conflict.field === 'assignee') {
      const nextAssignee =
        conflict.incoming_value === null || conflict.incoming_value === undefined
          ? null
          : String(conflict.incoming_value);
      setAssignee(nextAssignee ? normalizeAssignee(nextAssignee) || nextAssignee : '');
      updates.assignee = nextAssignee;
    } else if (conflict.field === 'parent_ref_id') {
      let nextParentId: string | null = null;
      if (conflict.incoming_value !== null && conflict.incoming_value !== undefined) {
        if (typeof conflict.incoming_parent_id === 'string' && conflict.incoming_parent_id.trim()) {
          nextParentId = conflict.incoming_parent_id.trim();
        } else {
          const refKey = String(conflict.incoming_value).trim();
          const matchedParent = allItems.find(
            (candidate) =>
              candidate.project_id === activeItem.project_id &&
              candidate.external_ref_id === refKey
          );
          if (!matchedParent) {
            return `Cannot apply parent '${refKey}': parent item not found in project.`;
          }
          nextParentId = matchedParent.id;
        }
      }
      setParentId(nextParentId || '');
      updates.parent_id = nextParentId;
    } else if (conflict.field.startsWith('metadata.')) {
      const metaKey = conflict.field.slice('metadata.'.length);
      if (metaKey) {
        nextMeta[metaKey] = conflict.incoming_value;
        if (metaKey === metricConfig.field_key) {
          const numericVal =
            conflict.incoming_value === undefined ||
            conflict.incoming_value === null ||
            conflict.incoming_value === ''
              ? ''
              : Number(conflict.incoming_value);
          setPoints(numericVal === '' || !Number.isFinite(numericVal) ? '' : numericVal);
        }
      }
    }

    latestMetadataRef.current = { ...nextMeta };
    setLocalMeta(nextMeta);
    await handleFieldChange(updates);
  };

  const renderStatusBanners = () => (
    <>
      {(errorMessage || errorState) && (
        <InlineMutationErrorBanner
          message={errorMessage}
          errorDetails={errorState}
          onDismiss={() => {
            setErrorMessage(null);
            setErrorState(null);
            lastFailedPayloadRef.current = null;
          }}
          canOverrideGuard={isWorkspaceAdmin}
          onOverrideGuard={handleRetryWithGuardOverride}
          isOverridingGuard={isSaving}
          testId="inspector-error-banner"
          overrideTestId="inspector-capacity-override-btn"
        />
      )}

      <IngestConflictBanner
        metadata={localMeta}
        metricFieldKey={metricConfig.field_key}
        isReadOnly={isReadOnly}
        onKeepCurrent={handleKeepIngestConflict}
        onApplyIncoming={handleApplyIngestConflict}
        testId="inspector-ingest-conflict-banner"
      />

      <MintAttestationBanner
        item={activeItem}
        metadata={localMeta}
        tenantSlug={tenantSlug}
        isReadOnly={isReadOnly}
        isCompleted={isItemCompletedInSettings(
          status,
          projectSettings ||
            (availableStatuses.length > 0
              ? ({ statuses: availableStatuses } as ProjectSettings)
              : undefined)
        )}
        onMintRetried={(updatedItem) => {
          if (updatedItem?.metadata) {
            const nextMeta = { ...updatedItem.metadata };
            setLocalMeta(nextMeta);
            latestMetadataRef.current = nextMeta;
            if (
              hydratedDrawerDetailsRef.current &&
              hydratedDrawerDetailsRef.current.id === updatedItem.id
            ) {
              hydratedDrawerDetailsRef.current.metadata = nextMeta;
            }
          }
          if (currentDrawerItemIdRef.current === updatedItem.id) {
            lastConfirmedItemRef.current = updatedItem;
          }
          onMintRetried?.(updatedItem);
        }}
      />

      {(() => {
        const linkage = resolveVotaryLinkage(localMeta);
        if (!linkage.pollId && !linkage.patchworkPortId) return null;
        return (
          <VotarySentimentCard
            tenantSlug={tenantSlug}
            itemId={activeItem.id}
            pollId={linkage.pollId}
            patchworkPortId={linkage.patchworkPortId}
          />
        );
      })()}

      <TransitionGuardWarningBanner
        item={{
          ...activeItem,
          status,
          metadata: localMeta,
        }}
        projectSettings={projectSettings}
        selectedStatus={status}
        existingMetadataKeys={localMeta}
        onQuickAddField={(fieldKey) => {
          setLocalMeta((prev) => ({ ...prev, [fieldKey]: '' }));
          setAddedCustomFieldKeys((prev) => (prev.includes(fieldKey) ? prev : [...prev, fieldKey]));
        }}
        testId="drawer-transition-guard-warning"
      />

      <TransitionChecklist
        item={{
          ...activeItem,
          title,
          description,
          assignee,
          status,
          metadata: localMeta,
        }}
        projectSettings={projectSettings}
        targetStatus={status}
        onUpdateField={(fieldKey, value, fullPath) => {
          const rawPath = (fullPath || fieldKey).trim();
          const normalized = rawPath.replace(/^item\./, '');
          const isCore =
            rawPath.startsWith('item.') ||
            (!rawPath.startsWith('metadata.') &&
              ['title', 'description', 'assignee', 'status', 'item_type', 'type', 'external_ref_id', 'external_ref'].includes(normalized));

          if (isCore) {
            const strVal = value === null || value === undefined ? '' : String(value);
            if (normalized === 'title') {
              setTitle(strVal);
              handleFieldChange({ title: strVal });
            } else if (normalized === 'description') {
              setDescription(strVal);
              handleFieldChange({ description: strVal });
            } else if (normalized === 'assignee') {
              handleAssigneeChange(strVal);
            } else if (normalized === 'status') {
              handleStatusChange(strVal);
            } else {
              handleFieldChange({ [normalized]: strVal });
            }
          } else {
            const metaKey = normalized.replace(/^metadata\./, '');
            handleCustomFieldChange(metaKey, value);
            handleCustomFieldCommit(metaKey, value);
          }
        }}
        readOnly={isReadOnly}
      />
    </>
  );

  const renderParentBreadcrumb = () => {
    if (!parentItem && !activeItem.parent_id) return null;
    if (parentItem) {
      const parentColor = getHierarchyLevelColor(parentItem.item_type, projectSettings?.hierarchy);
      return (
        <div className="flex items-center gap-1.5 text-xs">
          <button
            type="button"
            onClick={() => handleInspectItem(parentItem)}
            data-testid="inspector-parent-breadcrumb"
            title={`Inspect parent: ${parentItem.title}`}
            className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-slate-950/70 border border-slate-800 hover:border-emerald-500/40 hover:bg-slate-900 text-slate-300 hover:text-emerald-300 transition-colors max-w-full min-w-0 cursor-pointer"
          >
            <GitBranch className="w-3 h-3 text-emerald-400 shrink-0" />
            <span
              className={`text-[10px] uppercase font-mono font-semibold px-1.5 py-0.2 rounded border shrink-0 ${parentColor.badgeBg} ${parentColor.badgeText} ${parentColor.badgeBorder}`}
            >
              {parentItem.item_type}
            </span>
            {parentItem.external_ref_id && (
              <span className="font-mono text-[11px] text-emerald-400 shrink-0">
                {parentItem.external_ref_id}
              </span>
            )}
            <span className="truncate">{parentItem.title}</span>
            <ChevronRight className="w-3 h-3 text-slate-500 shrink-0" />
          </button>
        </div>
      );
    }
    return (
      <div
        data-testid="inspector-parent-breadcrumb-ref"
        className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-slate-950/50 border border-slate-800/70 text-[11px] text-slate-400"
      >
        <GitBranch className="w-3 h-3 text-slate-500 shrink-0" />
        <span>Parent Ref:</span>
        <span className="font-mono text-slate-300">{activeItem.parent_id?.slice(0, 8)}</span>
      </div>
    );
  };

  const renderTitleEditor = () => (
    <div>
      <input
        type="text"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onBlur={handleTitleBlur}
        disabled={isReadOnly}
        aria-label="Work Item Title"
        placeholder="Work item title..."
        className={`w-full bg-transparent font-semibold text-slate-100 hover:bg-slate-800/40 focus:bg-slate-800/60 focus:outline-hidden px-2 py-1 -ml-2 rounded border border-transparent focus:border-slate-700 transition-all ${
          effectiveExpanded ? 'text-lg' : 'text-base'
        }`}
      />
    </div>
  );

  const renderDescriptionEditor = () => (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="text-xs font-medium text-slate-400 flex items-center gap-2">
          <span>{effectiveExpanded ? 'Description & Acceptance Criteria' : 'Description'}</span>
          {isSaving && (
            <span className="text-[10px] text-amber-400 animate-pulse">
              Saving...
            </span>
          )}
        </label>

        <div className="flex items-center gap-1.5">
          {!isReadOnly && (
            <button
              type="button"
              onClick={() => handleInsertDescriptionSnippet('## Acceptance Criteria\n- [ ] ')}
              disabled={isHydratingDetails}
              data-testid="insert-ac-btn"
              title={
                isHydratingDetails
                  ? 'Loading full item description...'
                  : 'Append Acceptance Criteria checklist'
              }
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-slate-400 hover:text-emerald-300 hover:bg-slate-800/80 border border-slate-800 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <ListChecks className="w-3 h-3" />
              <span>+ Acceptance Criteria</span>
            </button>
          )}
          <div className="inline-flex items-center rounded-md bg-slate-950 border border-slate-800 p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setDescMode('write')}
              data-testid="description-mode-write"
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded transition-colors cursor-pointer ${
                descMode === 'write'
                  ? 'bg-slate-800 text-slate-100 font-medium'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Edit3 className="w-3 h-3" />
              <span>Write</span>
            </button>
            <button
              type="button"
              onClick={() => setDescMode('preview')}
              data-testid="description-mode-preview"
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded transition-colors cursor-pointer ${
                descMode === 'preview'
                  ? 'bg-slate-800 text-slate-100 font-medium'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Eye className="w-3 h-3" />
              <span>Preview</span>
            </button>
          </div>
        </div>
      </div>

      {descMode === 'preview' ? (
        <div
          data-testid="description-markdown-preview"
          className="w-full min-h-[140px] bg-slate-950/60 border border-slate-800 rounded-lg p-3 text-xs text-slate-200 leading-relaxed"
        >
          {description.trim() ? (
            <MarkdownRenderer content={description} />
          ) : (
            <p className="text-slate-500 italic">No description added yet.</p>
          )}
        </div>
      ) : (
        <textarea
          ref={descTextareaRef}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          onBlur={handleDescriptionBlur}
          disabled={isReadOnly}
          aria-label="Description"
          rows={effectiveExpanded ? 10 : 8}
          placeholder="Add detailed markdown description & acceptance criteria..."
          className="w-full bg-slate-950/60 border border-slate-800 rounded-lg p-3 text-xs text-slate-200 focus:outline-hidden focus:border-slate-700 font-sans leading-relaxed custom-scrollbar resize-y"
        />
      )}

      {acceptanceCriteriaArray && acceptanceCriteriaArray.length > 0 && (
        <div
          data-testid="acceptance-criteria-list"
          className="rounded-lg border border-slate-800/80 bg-slate-950/40 p-3 space-y-1.5"
        >
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <ListChecks className="w-3.5 h-3.5 text-emerald-400" />
            <span>Acceptance Criteria ({acceptanceCriteriaArray.length})</span>
          </div>
          <ul className="space-y-1 text-xs text-slate-300">
            {acceptanceCriteriaArray.map((criterion, idx) => (
              <li key={idx} className="flex items-start gap-2">
                <span className="text-emerald-400 font-mono text-[11px] shrink-0">•</span>
                <span className="break-words">{String(criterion)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );

  const renderAgentPromptSpec = () =>
    Boolean(localMeta.agent_prompt) ? (
      <div className="space-y-1.5 pt-2 border-t border-slate-800/80">
        <div className="flex items-center justify-between">
          <label className="text-xs font-medium text-slate-400">
            Agent Prompt Specification
          </label>
          <span className="text-[10px] text-emerald-400 font-mono">SPEC</span>
        </div>
        <pre
          data-testid="item-agent-prompt"
          className="w-full bg-slate-950/80 border border-slate-800 rounded-lg p-3 text-xs text-slate-300 font-mono leading-relaxed overflow-x-auto max-h-60 overflow-y-auto whitespace-pre-wrap"
        >
          {typeof localMeta.agent_prompt === 'string'
            ? localMeta.agent_prompt
            : JSON.stringify(localMeta.agent_prompt, null, 2)}
        </pre>
      </div>
    ) : null;

  const renderPropertyTriageGrid = (showTimestamps = false) => (
    <div className="space-y-3">
      <div className="bg-slate-950/40 rounded-lg border border-slate-800/80 p-3 space-y-2.5 text-xs">
        {/* Status Picker */}
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-slate-400 shrink-0">
            <Layers className="w-3.5 h-3.5" />
            <span>Status</span>
          </span>
          <select
            value={status}
            onChange={(e) => handleStatusChange(e.target.value)}
            disabled={isReadOnly}
            aria-label="Status"
            className="bg-slate-800 border border-slate-700 text-slate-200 rounded px-2 py-1 text-xs focus:outline-hidden focus:border-emerald-500 max-w-[160px] truncate"
          >
            {availableStatuses.length > 0 ? (
              availableStatuses.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))
            ) : (
              <>
                <option value="not_started">Not Started</option>
                <option value="in_progress">In Progress</option>
                <option value="completed">Completed</option>
              </>
            )}
          </select>
        </div>

        {/* Assignee Select */}
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-slate-400 shrink-0">
            <User className="w-3.5 h-3.5" />
            <span>Assignee</span>
          </span>
          <select
            value={normalizeAssignee(assignee) || ''}
            onChange={(e) => handleAssigneeChange(e.target.value)}
            disabled={isReadOnly}
            aria-label="Assignee"
            className="bg-slate-800 border border-slate-700 text-slate-200 rounded px-2 py-1 text-xs focus:outline-hidden focus:border-emerald-500 max-w-[160px] truncate"
          >
            <option value="">Unassigned</option>
            {availableAssignees.map((a) => (
              <option key={a} value={normalizeAssignee(a) || a}>
                {a}
              </option>
            ))}
          </select>
        </div>

        {/* Work Unit Points (rendered whenever not defined as a separate custom schema property) */}
        {!hasExplicitPointsField && (
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-slate-400 shrink-0">
              <Hash className="w-3.5 h-3.5" />
              <span>{pointsLabel}</span>
            </span>
            <div className="flex items-center gap-1">
              <input
                type="number"
                min="0"
                step="1"
                value={points}
                onChange={(e) =>
                  setPoints(e.target.value === '' ? '' : Number(e.target.value))
                }
                onBlur={handlePointsBlur}
                disabled={isReadOnly}
                aria-label={pointsLabel}
                placeholder="0"
                className="w-16 text-right bg-slate-800 border border-slate-700 text-slate-200 rounded px-2 py-1 text-xs focus:outline-hidden focus:border-emerald-500 font-mono"
              />
              {metricConfig.unit_label && metricConfig.unit_label !== 'pts' && (
                <span className="text-[10px] text-slate-400 font-mono">
                  {metricConfig.unit_label}
                </span>
              )}
            </div>
          </div>
        )}

        {/* Sprint Select */}
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-slate-400 shrink-0">
            <Calendar className="w-3.5 h-3.5" />
            <span>Sprint</span>
          </span>
          <select
            value={sprint}
            onChange={(e) => handleSprintChange(e.target.value)}
            disabled={isReadOnly}
            aria-label="Sprint"
            className="bg-slate-800 border border-slate-700 text-slate-200 rounded px-2 py-1 text-xs focus:outline-hidden focus:border-emerald-500 max-w-[160px] truncate"
          >
            <option value="">No Sprint (Backlog)</option>
            {availableSprints.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
            {sprint && !availableSprints.includes(sprint) && (
              <option value={sprint}>{sprint}</option>
            )}
          </select>
        </div>

        {/* Parent Item Select */}
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-slate-400 shrink-0">
            <GitBranch className="w-3.5 h-3.5" />
            <span>Parent Item</span>
          </span>
          <select
            value={parentId}
            onChange={(e) => handleParentChange(e.target.value)}
            disabled={isReadOnly}
            aria-label="Parent Item"
            className="bg-slate-800 border border-slate-700 text-slate-200 rounded px-2 py-1 text-xs focus:outline-hidden focus:border-emerald-500 max-w-[160px] truncate"
          >
            <option value="">None (Root Item)</option>
            {allItems
              .filter((i) => i.id !== activeItem.id)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  [{p.external_ref_id || p.id.slice(0, 6)}] {p.title}
                </option>
              ))}
          </select>
        </div>

        {/* Dynamic Custom Fields from Project Schema Settings */}
        {resolvedFields.length > 0 && (
          <div className="pt-2.5 border-t border-slate-800/80 space-y-2.5" data-testid="dynamic-custom-fields-section">
            <div className="flex items-center justify-between text-[11px] font-medium text-slate-400">
              <span className="uppercase tracking-wider font-mono text-[10px]">Custom Properties</span>
              <span className="text-[10px] text-slate-500 font-mono">{resolvedFields.length}</span>
            </div>
            {resolvedFields.map((field) => {
              const fieldLabel = field.label || formatFieldLabel(field.key);
              const val = localMeta[field.key];

              if (field.type === 'number') {
                const targetKey = findTargetFieldKey(field, resolvedFields, localMeta);
                let variance: FieldVariance | null = null;
                if (targetKey) {
                  const targetVal = localMeta[targetKey] ?? activeItem.metadata?.[targetKey];
                  const actualVal = val ?? activeItem.metadata?.[field.key];
                  variance = calculateFieldVariance(actualVal, targetVal, targetKey);
                }

                return (
                  <div key={field.key} className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-slate-400 shrink-0">
                      {getFieldIcon(field)}
                      <span>{fieldLabel}</span>
                    </span>
                    <div className="flex items-center gap-1.5 justify-end">
                      {variance && <VarianceBadge variance={variance} actualKey={field.key} />}
                      <input
                        type="number"
                        step="any"
                        value={val !== undefined && val !== null ? val : ''}
                        onChange={(e) => handleCustomFieldChange(field.key, e.target.value)}
                        onBlur={() => {
                          const raw = localMeta[field.key];
                          const original = activeItem.metadata?.[field.key];
                          const num =
                            raw === '' || raw === undefined || raw === null ? null : Number(raw);
                          if (num === (original !== undefined && original !== null ? Number(original) : null)) {
                            return;
                          }
                          handleCustomFieldCommit(field.key, num);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            (e.target as HTMLInputElement).blur();
                          }
                        }}
                        disabled={isReadOnly}
                        aria-label={fieldLabel}
                        data-testid={`custom-field-${field.key}`}
                        placeholder={field.placeholder || '0'}
                        className="w-16 text-right bg-slate-800 border border-slate-700 text-slate-200 rounded px-2 py-1 text-xs focus:outline-hidden focus:border-emerald-500 font-mono"
                      />
                      {field.unit && (
                        <span className="text-[10px] text-slate-400 font-mono select-none">
                          {field.unit}
                        </span>
                      )}
                    </div>
                  </div>
                );
              }

              if (field.type === 'boolean') {
                const boolChecked = coerceBoolean(val);
                return (
                  <div key={field.key} className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-slate-400">
                      {getFieldIcon(field)}
                      <span>{fieldLabel}</span>
                    </span>
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={boolChecked}
                        onChange={(e) => {
                          handleCustomFieldChange(field.key, e.target.checked);
                          handleCustomFieldCommit(field.key, e.target.checked);
                        }}
                        disabled={isReadOnly}
                        aria-label={fieldLabel}
                        data-testid={`custom-field-${field.key}`}
                        className="rounded bg-slate-800 border-slate-700 text-emerald-500 focus:ring-emerald-500 focus:ring-offset-slate-900 h-4 w-4 cursor-pointer"
                      />
                      <span className="ml-2 text-xs text-slate-300 font-mono">
                        {boolChecked ? 'Yes' : 'No'}
                      </span>
                    </label>
                  </div>
                );
              }

              if (field.type === 'enum') {
                const options = field.options || [];
                return (
                  <div key={field.key} className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-slate-400">
                      {getFieldIcon(field)}
                      <span>{fieldLabel}</span>
                    </span>
                    <select
                      value={val !== undefined && val !== null ? String(val) : ''}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        handleCustomFieldChange(field.key, nextVal);
                        handleCustomFieldCommit(field.key, nextVal || null);
                      }}
                      disabled={isReadOnly}
                      aria-label={fieldLabel}
                      data-testid={`custom-field-${field.key}`}
                      className="bg-slate-800 border border-slate-700 text-slate-200 rounded px-2 py-1 text-xs focus:outline-hidden focus:border-emerald-500 max-w-[150px] truncate"
                    >
                      <option value="">Select...</option>
                      {options.map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                      {val && !options.includes(String(val)) && (
                        <option value={String(val)}>{String(val)}</option>
                      )}
                    </select>
                  </div>
                );
              }

              if (field.type === 'date') {
                const dateStr = typeof val === 'string' ? val.split('T')[0] : '';
                return (
                  <div key={field.key} className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-slate-400">
                      {getFieldIcon(field)}
                      <span>{fieldLabel}</span>
                    </span>
                    <input
                      type="date"
                      value={dateStr}
                      onChange={(e) => {
                        const dateOnly = e.target.value;
                        let nextVal: string | null = dateOnly || null;
                        if (nextVal && typeof val === 'string' && val.includes('T')) {
                          const timeComponent = val.split('T')[1];
                          nextVal = `${nextVal}T${timeComponent}`;
                        }
                        handleCustomFieldChange(field.key, nextVal);
                        handleCustomFieldCommit(field.key, nextVal);
                      }}
                      disabled={isReadOnly}
                      aria-label={fieldLabel}
                      data-testid={`custom-field-${field.key}`}
                      className="bg-slate-800 border border-slate-700 text-slate-200 rounded px-2 py-1 text-xs focus:outline-hidden focus:border-emerald-500 font-mono text-slate-200"
                    />
                  </div>
                );
              }

              return (
                <div key={field.key} className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-slate-400">
                    {getFieldIcon(field)}
                    <span>{fieldLabel}</span>
                  </span>
                  <input
                    type="text"
                    value={val !== undefined && val !== null ? String(val) : ''}
                    onChange={(e) => handleCustomFieldChange(field.key, e.target.value)}
                    onBlur={() => {
                      const raw = localMeta[field.key];
                      const original = activeItem.metadata?.[field.key];
                      if (Array.isArray(original) || (typeof original === 'object' && original !== null)) {
                        return;
                      }
                      let str: any =
                        raw === '' || raw === undefined || raw === null
                          ? null
                          : String(raw).trim();
                      if (typeof original === 'number' && str !== null && !isNaN(Number(str))) {
                        str = Number(str);
                      }
                      if (str === (original ?? null)) {
                        return;
                      }
                      handleCustomFieldCommit(field.key, str);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        (e.target as HTMLInputElement).blur();
                      }
                    }}
                    disabled={isReadOnly}
                    aria-label={fieldLabel}
                    data-testid={`custom-field-${field.key}`}
                    placeholder={field.placeholder || `Enter ${fieldLabel.toLowerCase()}...`}
                    className="w-32 text-right bg-slate-800 border border-slate-700 text-slate-200 rounded px-2 py-1 text-xs focus:outline-hidden focus:border-emerald-500 truncate"
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>

      {showTimestamps && (
        <div
          data-testid="inspector-timestamps"
          className="bg-slate-950/40 rounded-lg border border-slate-800/80 p-3 space-y-1.5 text-[11px]"
        >
          <div className="flex items-center gap-1.5 text-[10px] font-mono uppercase tracking-wider text-slate-400 mb-1">
            <Clock className="w-3 h-3" />
            <span>Timestamps</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-500">Created</span>
            <span className="font-mono text-slate-300">{formatTimestamp(activeItem.created_at)}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-500">Updated</span>
            <span className="font-mono text-slate-300">{formatTimestamp(activeItem.updated_at)}</span>
          </div>
          {(localMeta.completed_at || localMeta.closed_at) && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">Completed</span>
              <span className="font-mono text-emerald-400">
                {formatTimestamp(localMeta.completed_at || localMeta.closed_at)}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );

  const renderActivityAndComments = () => (
    <section
      data-testid="inspector-activity-comments-section"
      className="space-y-3 pt-3 border-t border-slate-800/80"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="inline-flex items-center rounded-lg bg-slate-950 border border-slate-800 p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setActivityTab('comments')}
            data-testid="inspector-tab-comments"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
              activityTab === 'comments'
                ? 'bg-slate-800 text-slate-100 font-medium'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <MessageSquare className="w-3.5 h-3.5 text-emerald-400" />
            <span>Comments</span>
            {commentsCount > 0 && (
              <span className="text-[10px] font-mono px-1.5 py-0.2 rounded-full bg-slate-700 text-slate-200">
                {commentsCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setActivityTab('activity')}
            data-testid="inspector-tab-activity"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
              activityTab === 'activity'
                ? 'bg-slate-800 text-slate-100 font-medium'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <History className="w-3.5 h-3.5 text-sky-400" />
            <span>Activity</span>
            {auditLogs.length > 0 && (
              <span className="text-[10px] font-mono px-1.5 py-0.2 rounded-full bg-slate-700 text-slate-200">
                {auditLogs.length}
              </span>
            )}
          </button>
        </div>
      </div>

      {activityTab === 'comments' ? (
        <WorkItemComments
          key={activeItem.id}
          itemId={activeItem.id}
          currentUser={currentUser || undefined}
          isReadOnly={isReadOnly}
          onCommentCountChange={setCommentsCount}
        />
      ) : (
        <ActivityLogTab
          itemId={activeItem.id}
          auditLogs={auditLogs}
          isLoadingLogs={isLoadingLogs}
          effectiveProjectSettings={effectiveProjectSettingsObj}
          onRefreshLogs={fetchAuditLogs}
        />
      )}
    </section>
  );

  return (
    <div
      ref={drawerRootRef}
      data-testid="work-item-inspector-drawer"
      data-expanded={effectiveExpanded ? 'true' : 'false'}
      className="flex flex-col h-full w-full bg-slate-900/95 text-slate-100 divide-y divide-slate-800"
    >
      {/* ── Header: Back, Ref, Link, Expand, Full Page, Close ── */}
      <div className="flex items-center justify-between p-3.5 bg-slate-950/60 shrink-0 gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {historyStack.length > 0 && (
            <button
              type="button"
              onClick={handleNavigateBack}
              data-testid="inspector-back-btn"
              aria-label="Back to previous item"
              title={`Back to ${historyStack[historyStack.length - 1].external_ref_id || historyStack[historyStack.length - 1].title}`}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700/80 transition-colors shrink-0 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back</span>
            </button>
          )}
          <CopyableRefId
            id={activeItem.external_ref_id || activeItem.id}
            displayId={activeItem.external_ref_id || activeItem.id.slice(0, 8)}
            className="text-xs font-mono font-semibold text-emerald-400 shrink-0"
          />
          <span className="text-xs px-2 py-0.5 rounded uppercase tracking-wider bg-slate-800 text-slate-300 font-mono text-[10px] shrink-0">
            {activeItem.item_type}
          </span>
          {ingestConflicts.length > 0 && (
            <IngestConflictChip
              count={ingestConflicts.length}
              testId="inspector-header-ingest-conflict-chip"
            />
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {tenantSlug && activeItem?.id && (
            <FollowEntityButton
              tenantSlug={tenantSlug}
              scope="ITEM"
              targetId={activeItem.id}
              disabled={isReadOnly}
            />
          )}

          {/* Copy Link */}
          <button
            type="button"
            onClick={handleCopyLink}
            aria-label="Copy Link"
            title="Copy deep link to item"
            className="p-1.5 rounded-md text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors"
          >
            {copiedLink ? (
              <Check className="w-4 h-4 text-emerald-400" />
            ) : (
              <Copy className="w-4 h-4" />
            )}
          </button>

          {/* One-Click Expand / Collapse Inspector Pane */}
          <button
            type="button"
            onClick={handleToggleExpand}
            data-testid="inspector-expand-toggle"
            aria-label={effectiveExpanded ? 'Collapse Inspector' : 'Expand Inspector'}
            aria-pressed={effectiveExpanded}
            title={effectiveExpanded ? 'Collapse inspector pane' : 'Expand inspector pane'}
            className={`hidden md:inline-flex items-center justify-center p-1.5 rounded-md transition-colors ${
              effectiveExpanded
                ? 'text-emerald-300 bg-emerald-500/15 hover:bg-emerald-500/25'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
            }`}
          >
            {effectiveExpanded ? (
              <Minimize2 className="w-4 h-4" />
            ) : (
              <Maximize2 className="w-4 h-4" />
            )}
          </button>

          {/* Full Page / Modal Expand */}
          {onExpandFull && (
            <button
              type="button"
              onClick={() => onExpandFull(activeItem)}
              aria-label="Full Page Expand"
              title="Open full item dialog"
              className="p-1.5 rounded-md text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors"
            >
              <ExternalLink className="w-4 h-4" />
            </button>
          )}

          {/* Close Button */}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Inspector"
            title="Close drawer (Esc)"
            className="p-1.5 rounded-md text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors ml-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* ── Main Body: Adaptive Two-Column Split (Expanded) or Single-Column Compact ── */}
      {effectiveExpanded ? (
        <div
          data-testid="inspector-split-layout"
          className="flex-1 min-h-0 flex flex-col md:flex-row divide-y md:divide-y-0 md:divide-x divide-slate-800 overflow-hidden"
        >
          {/* Left Main Column */}
          <div
            data-testid="inspector-main-column"
            className="flex-1 min-w-0 min-h-0 overflow-y-auto custom-scrollbar p-5 space-y-5"
          >
            {renderStatusBanners()}
            {renderParentBreadcrumb()}
            {renderTitleEditor()}
            {renderDescriptionEditor()}
            <AssociatedItemsSection
              item={activeItem}
              allItems={allItems}
              fetchedChildren={fetchedChildren}
              isLoadingChildren={isLoadingChildren}
              projectSettings={projectSettings}
              availableStatuses={availableStatuses}
              isReadOnly={isReadOnly}
              canCreateChild={Boolean(onCreateChildTask || projectSettings)}
              tenantSlug={tenantSlug}
              onInspectItem={handleInspectItem}
              onUpdateChildStatus={onUpdateItem ? handleUpdateChildStatus : undefined}
              onCreateChildTask={onCreateChildTask}
              onRefresh={onRefresh}
              isExpanded={true}
            />
            {renderAgentPromptSpec()}
            {renderActivityAndComments()}
          </div>

          {/* Right Metadata Sidebar */}
          <aside
            data-testid="inspector-metadata-sidebar"
            className="w-full md:w-[270px] lg:w-[290px] shrink-0 overflow-y-auto custom-scrollbar p-4 bg-slate-950/30"
          >
            {renderPropertyTriageGrid(true)}
          </aside>
        </div>
      ) : (
        <div
          data-testid="inspector-compact-layout"
          className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-4 space-y-4"
        >
          {renderStatusBanners()}
          {renderParentBreadcrumb()}
          {renderTitleEditor()}
          {renderPropertyTriageGrid(false)}
          {renderDescriptionEditor()}
          <AssociatedItemsSection
            item={activeItem}
            allItems={allItems}
            fetchedChildren={fetchedChildren}
            isLoadingChildren={isLoadingChildren}
            projectSettings={projectSettings}
            availableStatuses={availableStatuses}
            isReadOnly={isReadOnly}
            canCreateChild={Boolean(onCreateChildTask || projectSettings)}
            tenantSlug={tenantSlug}
            onInspectItem={handleInspectItem}
            onUpdateChildStatus={onUpdateItem ? handleUpdateChildStatus : undefined}
            onCreateChildTask={onCreateChildTask}
            onRefresh={onRefresh}
            isExpanded={false}
          />
          {renderAgentPromptSpec()}
        </div>
      )}
    </div>
  );
}
