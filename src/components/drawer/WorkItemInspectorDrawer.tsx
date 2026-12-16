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
} from 'lucide-react';
import {
  WorkItem,
  StatusDefinition,
  ProjectSettings,
  CustomMetadataFieldDefinition,
  CustomFieldType,
  normalizeCustomField,
} from '@/types/tracker';
import { CopyableRefId } from '@/components/CopyableRefId';
import { normalizeAssignee } from '@/lib/assignee-utils';
import { TransitionGuardWarningBanner } from '@/components/board/TransitionGuardFeedback';
import { InlineMutationErrorBanner } from '@/components/board/MutationErrorFeedback';
import { TransitionChecklist } from '@/components/work-items/TransitionChecklist';
import { MintAttestationBanner } from '@/components/work-items/MintAttestationBanner';
import { isItemCompletedInSettings } from '@/lib/sprint-utils';
import { ParsedItemMutationError, toItemMutationError } from '@/lib/item-mutation-error';
import { useWorkspaceShellRhn, EXPANDED_RHN_THRESHOLD } from '@/components/layout/WorkspaceShell';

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
  ) => Promise<void> | void;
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
}: WorkItemInspectorDrawerProps) {
  const shellRhn = useWorkspaceShellRhn();
  const drawerRootRef = useRef<HTMLDivElement | null>(null);
  const [internalIsExpanded, setInternalIsExpanded] = useState(false);
  const [measuredWidth, setMeasuredWidth] = useState<number>(0);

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
      : internalIsExpanded || measuredWidth >= EXPANDED_RHN_THRESHOLD;

  const handleToggleExpand = () => {
    if (controlledOnToggleExpand) {
      controlledOnToggleExpand();
    } else if (shellRhn) {
      shellRhn.toggleRightExpand();
    } else {
      setInternalIsExpanded((prev) => !prev);
    }
  };
  const [copiedLink, setCopiedLink] = useState(false);
  const [title, setTitle] = useState(item?.title || '');
  const [description, setDescription] = useState(item?.description || '');
  const [status, setStatus] = useState(item?.status || '');
  const [assignee, setAssignee] = useState(normalizeAssignee(item?.assignee) || '');
  const [points, setPoints] = useState<number | ''>(
    item?.metadata?.story_points ?? item?.metadata?.points ?? ''
  );
  const [sprint, setSprint] = useState(item?.metadata?.sprint || '');
  const [parentId, setParentId] = useState(item?.parent_id || '');
  const [isSaving, setIsSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<ParsedItemMutationError | null>(null);

  const [addedCustomFieldKeys, setAddedCustomFieldKeys] = useState<string[]>([]);

  useEffect(() => {
    setAddedCustomFieldKeys([]);
  }, [item?.id]);

  const resolvedFields = useMemo(() => {
    const configuredFields = resolveCustomMetadataFields(projectSettings, customMetadataFields);
    const configuredKeys = new Set(configuredFields.map((f) => f.key.toLowerCase()));

    const customProperties = Object.entries(item?.metadata || {}).filter(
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
  }, [projectSettings, customMetadataFields, item?.metadata, addedCustomFieldKeys]);
  const hasExplicitPointsField = useMemo(
    () => resolvedFields.some((f) => f.key === 'story_points' || f.key === 'points'),
    [resolvedFields]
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
    if (item) {
      const isSameItem = currentDrawerItemIdRef.current === item.id;
      const prevConfirmed = lastConfirmedItemRef.current;
      currentDrawerItemIdRef.current = item.id;
      if (!isSameItem || pendingSavesRef.current === 0) {
        lastConfirmedItemRef.current = item;
      }

      setStatus(item.status || '');
      setAssignee(normalizeAssignee(item.assignee) || '');
      const pts = item.metadata?.story_points ?? item.metadata?.points;
      setPoints(pts !== undefined && pts !== null ? Number(pts) : '');
      setSprint(item.metadata?.sprint || '');
      setParentId(item.parent_id || '');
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
        setTitle(item.title || '');
        setDescription(item.description || '');
        const meta = item.metadata ? { ...item.metadata } : {};
        setLocalMeta(meta);
        latestMetadataRef.current = meta;
      } else {
        // Same item updated inline (e.g. delta refresh, mint retry, status, points or title changed):
        // Preserve unsaved local title/description drafts and hydrated hidden metadata like agent_prompt
        const isTitleDirty = Boolean(prevConfirmed && title !== (prevConfirmed.title || ''));
        if (!isTitleDirty) {
          setTitle(item.title || '');
        }

        const baselineDesc =
          prevConfirmed?.description ?? hydratedDrawerDetailsRef.current?.description ?? '';
        const isDescDirty = Boolean(prevConfirmed && description !== baselineDesc);
        if (!isDescDirty) {
          if (item.description !== undefined && item.description !== null) {
            setDescription(item.description);
          } else if (hydratedDrawerDetailsRef.current?.description) {
            setDescription(hydratedDrawerDetailsRef.current.description);
          }
        }

        const incomingMeta = item.metadata ? { ...item.metadata } : {};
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
  }, [item]);

  // On-demand full detail hydration from GET /api/v1/items/[id] (TASK-TRK-THIN-ITEM-PROJECTION)
  useEffect(() => {
    if (!item?.id || !isOpen) return;

    let isCancelled = false;
    const endpoint = `/api/v1/items/${encodeURIComponent(item.id)}`;

    fetch(endpoint, {
      headers: tenantSlug ? { 'x-tenant-slug': tenantSlug } : {},
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (isCancelled || !data?.item) return;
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
        }

        hydratedDrawerDetailsRef.current = {
          id: fullItem.id,
          description: fullItem.description || '',
          metadata: fullItem.metadata || {},
        };
      })
      .catch(() => {});

    return () => {
      isCancelled = true;
    };
  }, [item?.id, isOpen, tenantSlug]);

  if (!isOpen || !item) {
    return null;
  }

  const handleCopyLink = async () => {
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('item', item.external_ref_id || item.id);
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
    if (isReadOnly || !onUpdateItem || !item) return;

    const saveItemId = targetItemIdOverride || item.id;
    if (targetItemIdOverride && item.id !== targetItemIdOverride) return;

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
        const confirmed = lastConfirmedItemRef.current || item;
        setTitle(confirmed.title || '');
        setDescription(confirmed.description || '');
        setStatus(confirmed.status || '');
        setAssignee(normalizeAssignee(confirmed.assignee) || '');
        const pts = confirmed.metadata?.story_points ?? confirmed.metadata?.points;
        setPoints(pts !== undefined && pts !== null ? Number(pts) : '');
        setSprint(confirmed.metadata?.sprint || '');
        setParentId(confirmed.parent_id || '');
        const prevMeta = confirmed.metadata ? { ...confirmed.metadata } : {};
        setLocalMeta(prevMeta);
        latestMetadataRef.current = prevMeta;
      }
    };

    const recordSaveSuccess = () => {
      if (currentDrawerItemIdRef.current === saveItemId) {
        const base = lastConfirmedItemRef.current || item;
        lastConfirmedItemRef.current = {
          ...base,
          ...payload,
          ...(payload.metadata
            ? {
                metadata: {
                  ...(base.metadata || {}),
                  ...payload.metadata,
                },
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
    if (isReadOnly || !onUpdateItem || !item || !failed || failed.itemId !== item.id || isSaving) {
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
    const originalPoints = item.metadata?.story_points ?? item.metadata?.points;
    if (
      num ===
      (originalPoints !== undefined && originalPoints !== null ? Number(originalPoints) : null)
    ) {
      return;
    }
    const updatedMetadata = {
      ...(item.metadata || {}),
      ...localMeta,
      ...latestMetadataRef.current,
      story_points: num,
      points: num,
    };
    setLocalMeta(updatedMetadata);
    handleFieldChange({ metadata: updatedMetadata });
  };

  const handleCustomFieldChange = (key: string, value: any) => {
    setLocalMeta((prev) => ({ ...prev, [key]: value }));
  };

  const handleCustomFieldCommit = (key: string, value: any) => {
    const original = item?.metadata?.[key];
    // Guard against overwriting structured arrays or objects with plain strings
    if (Array.isArray(original) || (typeof original === 'object' && original !== null)) {
      return;
    }
    // Prevent unneeded writes when value is unchanged
    if (value === (original ?? null) || (value === '' && (original === null || original === undefined))) {
      return;
    }
    const nextMeta = {
      ...(item?.metadata || {}),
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
      ...(item.metadata || {}),
      ...localMeta,
      ...latestMetadataRef.current,
      sprint: newSprint || null,
    };
    if (!newSprint || newSprint !== item.metadata?.sprint) {
      delete updatedMetadata.sprint_id;
    }
    if (!newSprint) {
      delete updatedMetadata.sprint;
    }
    setLocalMeta(updatedMetadata);
    latestMetadataRef.current = { ...updatedMetadata };

    if (hydratedDrawerDetailsRef.current && hydratedDrawerDetailsRef.current.id === item.id) {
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
    if (description !== item.description) {
      handleFieldChange({ description });
    }
  };

  const handleTitleBlur = () => {
    if (title !== item.title && title.trim()) {
      handleFieldChange({ title: title.trim() });
    }
  };

  return (
    <div
      ref={drawerRootRef}
      data-testid="work-item-inspector-drawer"
      data-expanded={effectiveExpanded ? 'true' : 'false'}
      className="flex flex-col h-full w-full bg-slate-900/95 text-slate-100 divide-y divide-slate-800"
    >
      {/* ── Header: Ref, Link, Expand, Full Page, Close ── */}
      <div className="flex items-center justify-between p-3.5 bg-slate-950/60 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <CopyableRefId
            id={item.external_ref_id || item.id}
            displayId={item.external_ref_id || item.id.slice(0, 8)}
            className="text-xs font-mono font-semibold text-emerald-400"
          />
          <span className="text-xs px-2 py-0.5 rounded uppercase tracking-wider bg-slate-800 text-slate-300 font-mono text-[10px]">
            {item.item_type}
          </span>
        </div>

        <div className="flex items-center gap-1">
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
              onClick={() => onExpandFull(item)}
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

      {/* ── Main Body: Scrollable properties & triage ── */}
      <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-4 space-y-4">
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

        <MintAttestationBanner
          item={item}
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

        {/* Transition Guard Blank Field Warnings */}
        <TransitionGuardWarningBanner
          item={{
            ...item,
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

        {/* Dynamic Transition Verification Checklist */}
        <TransitionChecklist
          item={{
            ...item,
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

        {/* Title Input */}
        <div>
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={handleTitleBlur}
            disabled={isReadOnly}
            aria-label="Work Item Title"
            placeholder="Work item title..."
            className="w-full bg-transparent font-semibold text-base text-slate-100 hover:bg-slate-800/40 focus:bg-slate-800/60 focus:outline-hidden px-2 py-1 -ml-2 rounded border border-transparent focus:border-slate-700 transition-all"
          />
        </div>

        {/* Property Triage Grid */}
        <div className="bg-slate-950/40 rounded-lg border border-slate-800/80 p-3 space-y-2.5 text-xs">
          {/* Status Picker */}
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-slate-400">
              <Layers className="w-3.5 h-3.5" />
              <span>Status</span>
            </span>
            <select
              value={status}
              onChange={(e) => handleStatusChange(e.target.value)}
              disabled={isReadOnly}
              aria-label="Status"
              className="bg-slate-800 border border-slate-700 text-slate-200 rounded px-2 py-1 text-xs focus:outline-hidden focus:border-emerald-500"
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
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-slate-400">
              <User className="w-3.5 h-3.5" />
              <span>Assignee</span>
            </span>
            <select
              value={normalizeAssignee(assignee) || ''}
              onChange={(e) => handleAssigneeChange(e.target.value)}
              disabled={isReadOnly}
              aria-label="Assignee"
              className="bg-slate-800 border border-slate-700 text-slate-200 rounded px-2 py-1 text-xs focus:outline-hidden focus:border-emerald-500"
            >
              <option value="">Unassigned</option>
              {availableAssignees.map((a) => (
                <option key={a} value={normalizeAssignee(a) || a}>
                  {a}
                </option>
              ))}
            </select>
          </div>

          {/* Story Points (rendered whenever not defined as a separate custom schema property) */}
          {!hasExplicitPointsField && (
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-slate-400">
                <Hash className="w-3.5 h-3.5" />
                <span>Story Points</span>
              </span>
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
                aria-label="Story Points"
                placeholder="0"
                className="w-16 text-right bg-slate-800 border border-slate-700 text-slate-200 rounded px-2 py-1 text-xs focus:outline-hidden focus:border-emerald-500 font-mono"
              />
            </div>
          )}

          {/* Sprint Select */}
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-slate-400">
              <Calendar className="w-3.5 h-3.5" />
              <span>Sprint</span>
            </span>
            <select
              value={sprint}
              onChange={(e) => handleSprintChange(e.target.value)}
              disabled={isReadOnly}
              aria-label="Sprint"
              className="bg-slate-800 border border-slate-700 text-slate-200 rounded px-2 py-1 text-xs focus:outline-hidden focus:border-emerald-500 max-w-[200px] truncate"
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
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-slate-400">
              <GitBranch className="w-3.5 h-3.5" />
              <span>Parent Item</span>
            </span>
            <select
              value={parentId}
              onChange={(e) => handleParentChange(e.target.value)}
              disabled={isReadOnly}
              aria-label="Parent Item"
              className="bg-slate-800 border border-slate-700 text-slate-200 rounded px-2 py-1 text-xs focus:outline-hidden focus:border-emerald-500 max-w-[200px] truncate"
            >
              <option value="">None (Root Item)</option>
              {allItems
                .filter((i) => i.id !== item.id)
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

                // Number field & variance calculation
                if (field.type === 'number') {
                  const targetKey = findTargetFieldKey(field, resolvedFields, localMeta);
                  let variance: FieldVariance | null = null;
                  if (targetKey) {
                    const targetVal = localMeta[targetKey] ?? item.metadata?.[targetKey];
                    const actualVal = val ?? item.metadata?.[field.key];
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
                            const original = item.metadata?.[field.key];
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

                // Boolean field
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

                // Enum field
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
                        className="bg-slate-800 border border-slate-700 text-slate-200 rounded px-2 py-1 text-xs focus:outline-hidden focus:border-emerald-500 max-w-[180px] truncate"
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

                // Date field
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
                          // If original value had a time component (e.g. ISO timestamp), preserve it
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

                // String field (default)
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
                        const original = item.metadata?.[field.key];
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

        {/* Description Markdown Editor */}
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-slate-400 flex items-center justify-between">
            <span>Description</span>
            {isSaving && (
              <span className="text-[10px] text-amber-400 animate-pulse">
                Saving...
              </span>
            )}
          </label>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            onBlur={handleDescriptionBlur}
            disabled={isReadOnly}
            aria-label="Description"
            rows={8}
            placeholder="Add detailed markdown description..."
            className="w-full bg-slate-950/60 border border-slate-800 rounded-lg p-3 text-xs text-slate-200 focus:outline-hidden focus:border-slate-700 font-sans leading-relaxed custom-scrollbar resize-y"
          />
        </div>

        {/* Agent Prompt Spec Viewer/Editor */}
        {Boolean(localMeta.agent_prompt) && (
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
        )}
      </div>
    </div>
  );
}
