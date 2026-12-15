'use client';

import { useState, useEffect, useCallback } from 'react';
import type React from 'react';
import { ProjectSettings, StatusDefinition, WorkItem } from '@/types/tracker';
import {
  ItemMutationError,
  MutationWarning,
  ParsedItemMutationError,
  parseItemMutationError,
  parseMutationWarnings,
  toItemMutationError,
} from '@/lib/item-mutation-error';
import { validateTransitionGuards, formatGuardRejectionMessage } from '@/lib/automation/guardEvaluator';
import { calculateOrderIndex } from '@/lib/fractional-index';
import { broadcastItemMutation } from '@/lib/sync-channel';

export interface CapacityRetryItemSnapshot {
  assignee: string | null;
  status: string;
  updated_at?: string | null;
}

export interface PendingCapacityRetry {
  itemId: string;
  itemIds?: string[];
  kind: 'assignee' | 'status' | 'bulk_assign' | 'bulk_status';
  expectedSnapshot: CapacityRetryItemSnapshot;
  expectedSnapshots?: Record<string, CapacityRetryItemSnapshot>;
  retry: () => Promise<void>;
}

export type PendingMutationRetry = PendingCapacityRetry;

export function captureCapacityRetrySnapshot(
  item: Pick<WorkItem, 'assignee' | 'status' | 'updated_at'>
): CapacityRetryItemSnapshot {
  return {
    assignee: item.assignee ?? null,
    status: item.status,
    updated_at: item.updated_at ?? null,
  };
}

function doesItemMatchSnapshot(
  liveItem: WorkItem | undefined,
  snapshot: CapacityRetryItemSnapshot
): boolean {
  if (!liveItem) return false;
  if ((liveItem.assignee ?? null) !== snapshot.assignee) return false;
  if (liveItem.status !== snapshot.status) return false;
  if (
    snapshot.updated_at &&
    liveItem.updated_at &&
    liveItem.updated_at !== snapshot.updated_at
  ) {
    return false;
  }
  return true;
}

export function isPendingCapacityRetryValid(
  pending: PendingCapacityRetry | null,
  liveItems: WorkItem[]
): boolean {
  if (!pending) return false;
  if (pending.expectedSnapshots && Object.keys(pending.expectedSnapshots).length > 0) {
    return Object.entries(pending.expectedSnapshots).every(([id, snap]) =>
      doesItemMatchSnapshot(
        liveItems.find((it) => it.id === id),
        snap
      )
    );
  }
  const liveItem = liveItems.find((it) => it.id === pending.itemId);
  return doesItemMatchSnapshot(liveItem, pending.expectedSnapshot);
}

export function useWorkspaceCapacityRetry(params: {
  items: WorkItem[];
  itemsRef: React.MutableRefObject<WorkItem[]>;
}) {
  const { items, itemsRef } = params;
  const [mutationErrorToast, setMutationErrorToast] =
    useState<ParsedItemMutationError | null>(null);
  const [pendingCapacityRetry, setPendingCapacityRetry] =
    useState<PendingCapacityRetry | null>(null);
  const [isRetryingMutation, setIsRetryingMutation] = useState(false);

  // Invalidate any stored retry/toast if the live item snapshot changes out from under it
  useEffect(() => {
    if (pendingCapacityRetry && !isPendingCapacityRetryValid(pendingCapacityRetry, items)) {
      setPendingCapacityRetry(null);
      setMutationErrorToast(null);
    }
  }, [items, pendingCapacityRetry]);

  const invalidateCapacityRetryForItem = useCallback((itemId: string) => {
    setPendingCapacityRetry((prev) => {
      if (
        prev &&
        (prev.itemId === itemId || (Array.isArray(prev.itemIds) && prev.itemIds.includes(itemId)))
      ) {
        setMutationErrorToast(null);
        return null;
      }
      return prev;
    });
  }, []);

  const clearMutationError = useCallback(() => {
    setMutationErrorToast(null);
    setPendingCapacityRetry(null);
  }, []);

  const executeCapacityRetry = useCallback(async () => {
    if (!pendingCapacityRetry || isRetryingMutation) return;
    if (!isPendingCapacityRetryValid(pendingCapacityRetry, itemsRef.current)) {
      setPendingCapacityRetry(null);
      setMutationErrorToast(null);
      return;
    }
    setIsRetryingMutation(true);
    try {
      await pendingCapacityRetry.retry();
    } finally {
      setIsRetryingMutation(false);
    }
  }, [pendingCapacityRetry, isRetryingMutation, itemsRef]);

  return {
    mutationErrorToast,
    setMutationErrorToast,
    pendingCapacityRetry,
    setPendingCapacityRetry,
    isRetryingMutation,
    invalidateCapacityRetryForItem,
    clearMutationError,
    executeCapacityRetry,
  };
}

export const useWorkspaceMutationRetry = useWorkspaceCapacityRetry;

export async function executeWorkspaceAssigneeMutation(params: {
  itemId: string;
  newAssignee: string | null;
  options?: { override_guard?: boolean; override_capacity?: boolean };
  items: WorkItem[];
  setItems: React.Dispatch<React.SetStateAction<WorkItem[]>>;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  isWorkspaceAdmin: boolean;
  isImmutableItem: (item: WorkItem) => boolean;
  onImmutable: () => void;
  setMutationErrorToast: (err: ParsedItemMutationError | null) => void;
  setPendingCapacityRetry: React.Dispatch<React.SetStateAction<PendingCapacityRetry | null>>;
  onWarnings?: (warnings: MutationWarning[]) => void;
  tenantSlug: string;
  currentProjectId?: string;
}): Promise<void> {
  const {
    itemId,
    newAssignee,
    options,
    items,
    setItems,
    apiFetch,
    isWorkspaceAdmin,
    isImmutableItem,
    onImmutable,
    setMutationErrorToast,
    setPendingCapacityRetry,
    onWarnings,
    tenantSlug,
    currentProjectId,
  } = params;

  const item = items.find((it) => it.id === itemId);
  if (!item) return;

  if (isImmutableItem(item)) {
    onImmutable();
    return;
  }

  const previousAssignee = item.assignee ?? null;
  const expectedSnapshot = captureCapacityRetrySnapshot(item);
  setMutationErrorToast(null);
  setPendingCapacityRetry(null);
  setItems((prev) =>
    prev.map((it) => (it.id === itemId ? { ...it, assignee: newAssignee } : it))
  );

  try {
    const res = await apiFetch('/api/v1/items', {
      method: 'PATCH',
      body: JSON.stringify({
        id: itemId,
        assignee: newAssignee,
        ...(options?.override_guard
          ? { override_guard: true }
          : options?.override_capacity
          ? { override_capacity: true }
          : {}),
      }),
    });
    if (!res.ok) {
      const parsedErr = await parseItemMutationError(res, 'Failed to update assignee');
      setItems((prev) =>
        prev.map((it) => (it.id === itemId ? { ...it, assignee: previousAssignee } : it))
      );
      setMutationErrorToast(parsedErr);
      if (parsedErr.overridable === true && isWorkspaceAdmin) {
        setPendingCapacityRetry({
          itemId,
          kind: 'assignee',
          expectedSnapshot,
          retry: () =>
            executeWorkspaceAssigneeMutation({
              ...params,
              items: [{ ...item, assignee: previousAssignee }],
              options: { override_guard: true },
            }),
        });
      }
    } else {
      const data = await res.json().catch(() => null);
      if (data?.item) {
        setItems((prev) =>
          prev.map((it) => (it.id === itemId ? { ...it, ...data.item } : it))
        );
      }
      const warnings = parseMutationWarnings(data);
      if (warnings.length > 0) {
        onWarnings?.(warnings);
      }
      broadcastItemMutation({
        type: 'ITEM_UPDATED',
        itemId,
        updates: { assignee: newAssignee },
        tenantSlug,
        projectId: currentProjectId || item.project_id,
      });
    }
  } catch (err) {
    setItems((prev) =>
      prev.map((it) => (it.id === itemId ? { ...it, assignee: previousAssignee } : it))
    );
    setMutationErrorToast(toItemMutationError(err, 'Network error updating assignee'));
    setPendingCapacityRetry(null);
  }
}

export async function executeWorkspaceFieldMutation(params: {
  id: string;
  updates: Partial<WorkItem> & {
    metadata?: Record<string, any>;
    override_guard?: boolean;
    override_capacity?: boolean;
  };
  items: WorkItem[];
  setItems: React.Dispatch<React.SetStateAction<WorkItem[]>>;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  getItemProjectSettings: (item: WorkItem) => ProjectSettings;
  defaultStatuses: StatusDefinition[];
  triggerGuardRejection: (
    itemId: string,
    targetStatus: string,
    errors: string[] | string | undefined | null,
    customStatuses?: Array<{ id: string; label?: string }> | null
  ) => void;
  invalidateCapacityRetryForItem: (itemId: string) => void;
  onWarnings?: (warnings: MutationWarning[]) => void;
  fetchData: () => Promise<void> | void;
  tenantSlug: string;
  currentProjectId?: string;
}): Promise<void> {
  const {
    id,
    updates,
    items,
    setItems,
    apiFetch,
    getItemProjectSettings,
    defaultStatuses,
    triggerGuardRejection,
    invalidateCapacityRetryForItem,
    onWarnings,
    fetchData,
    tenantSlug,
    currentProjectId,
  } = params;

  const originalItem = items.find((it) => it.id === id);
  if (!originalItem) return;

  const { override_guard: _overrideGuard, override_capacity: _overrideCap, ...cleanUpdates } = updates;
  const hasAdminOverride = Boolean(updates.override_guard || updates.override_capacity);

  if (!hasAdminOverride && cleanUpdates.status && cleanUpdates.status !== originalItem.status) {
    const effectiveSettings = getItemProjectSettings(originalItem);
    const hypotheticalItem = {
      ...originalItem,
      ...cleanUpdates,
      metadata: {
        ...(originalItem.metadata || {}),
        ...(cleanUpdates.metadata || {}),
      },
    };
    const guardResult = validateTransitionGuards(
      hypotheticalItem,
      cleanUpdates.status,
      effectiveSettings
    );
    if (!guardResult.allowed) {
      triggerGuardRejection(
        id,
        cleanUpdates.status,
        guardResult.errors,
        effectiveSettings?.statuses || defaultStatuses
      );
      throw new ItemMutationError({
        status: 422,
        code: 'GUARD_REJECTED',
        error: guardResult.errors.join('; ') || 'Transition guard rejected status change',
        overridable: true,
        errors: guardResult.errors,
        violations: guardResult.errors,
        details: {
          target_status: cleanUpdates.status,
          violations: guardResult.errors,
        },
      });
    }
  }

  setItems((prev) =>
    prev.map((it) => (it.id === id ? { ...it, ...cleanUpdates } : it))
  );

  const rollbackItemUpdates = (it: WorkItem): WorkItem => {
    if (!originalItem || it.id !== id) return it;
    const rolledBack = { ...it };
    for (const key of Object.keys(cleanUpdates) as (keyof WorkItem)[]) {
      if (key === 'metadata') {
        rolledBack.metadata = originalItem.metadata;
      } else {
        (rolledBack as any)[key] = originalItem[key];
      }
    }
    return rolledBack;
  };

  try {
    const res = await apiFetch('/api/v1/items', {
      method: 'PATCH',
      body: JSON.stringify({ id, ...updates }),
    });
    if (!res.ok) {
      const parsedErr = await parseItemMutationError(res, 'Failed to update item');
      setItems((prev) => prev.map(rollbackItemUpdates));
      if (parsedErr.code === 'GUARD_REJECTED') {
        const effectiveSettings = getItemProjectSettings(originalItem);
        const targetStatus = cleanUpdates.status || originalItem.status;
        triggerGuardRejection(
          id,
          targetStatus,
          parsedErr.errors || parsedErr.error,
          effectiveSettings?.statuses || defaultStatuses
        );
      }
      throw new ItemMutationError(parsedErr);
    }

    const data = await res.json().catch(() => null);
    if (data?.item) {
      setItems((prev) =>
        prev.map((it) => (it.id === id ? { ...it, ...data.item } : it))
      );
    }
    const warnings = parseMutationWarnings(data);
    if (warnings.length > 0) {
      onWarnings?.(warnings);
    }
    invalidateCapacityRetryForItem(id);

    broadcastItemMutation({
      type: 'ITEM_UPDATED',
      itemId: id,
      updates: cleanUpdates,
      tenantSlug,
      projectId: currentProjectId,
    });
  } catch (err: any) {
    if (!(err instanceof ItemMutationError)) {
      setItems((prev) => prev.map(rollbackItemUpdates));
      fetchData();
    }
    throw err;
  }
}

export async function executeWorkspaceStatusChange(params: {
  itemId: string;
  newStatus: string;
  prevOrder?: number;
  nextOrder?: number;
  options?: {
    override_guard?: boolean;
    override_capacity?: boolean;
    onSuccess?: () => Promise<void> | void;
  };
  items: WorkItem[];
  itemsRef?: React.MutableRefObject<WorkItem[]>;
  setItems: React.Dispatch<React.SetStateAction<WorkItem[]>>;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  isWorkspaceAdmin: boolean;
  getItemProjectSettings: (item: WorkItem) => ProjectSettings;
  defaultStatuses: StatusDefinition[];
  triggerGuardRejection: (
    itemId: string,
    targetStatus: string,
    errors: string[] | string | undefined | null,
    customStatuses?: Array<{ id: string; label?: string }> | null
  ) => void;
  setMutationErrorToast: (err: ParsedItemMutationError | null) => void;
  setPendingCapacityRetry: React.Dispatch<React.SetStateAction<PendingCapacityRetry | null>>;
  setMutationWarningToast: (warnings: MutationWarning[] | null) => void;
  invalidateCapacityRetryForItem: (itemId: string) => void;
  setGuardRejectedItemIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  onItemCompletedWithParent?: (item: WorkItem, newStatus: string, currentItems: WorkItem[]) => void;
}): Promise<boolean> {
  const {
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
    defaultStatuses,
    triggerGuardRejection,
    setMutationErrorToast,
    setPendingCapacityRetry,
    setMutationWarningToast,
    invalidateCapacityRetryForItem,
    setGuardRejectedItemIds,
    onItemCompletedWithParent,
  } = params;

  const liveItems = itemsRef?.current || items;
  const item = liveItems.find((i) => i.id === itemId);
  if (!item) return false;

  const effectiveSettings = getItemProjectSettings(item);
  const hasAdminOverride = Boolean(options?.override_guard || options?.override_capacity);
  if (!hasAdminOverride) {
    const guardResult = validateTransitionGuards(item, newStatus, effectiveSettings);
    if (!guardResult.allowed) {
      if (isWorkspaceAdmin) {
        const expectedSnapshot = captureCapacityRetrySnapshot(item);
        setMutationErrorToast({
          status: 422,
          code: 'GUARD_REJECTED',
          error: formatGuardRejectionMessage(
            newStatus,
            guardResult.errors,
            effectiveSettings?.statuses || defaultStatuses
          ),
          overridable: true,
          errors: guardResult.errors,
          violations: guardResult.errors,
          details: {
            target_status: newStatus,
            violations: guardResult.errors,
          },
        });
        setPendingCapacityRetry({
          itemId,
          kind: 'status',
          expectedSnapshot,
          retry: () =>
            executeWorkspaceStatusChange({
              ...params,
              items: itemsRef?.current || items,
              options: {
                override_guard: true,
                onSuccess: options?.onSuccess,
              },
            }).then(() => undefined),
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
      } else {
        triggerGuardRejection(
          itemId,
          newStatus,
          guardResult.errors,
          effectiveSettings?.statuses || defaultStatuses
        );
      }
      return false;
    }
  }

  let newOrder = item.order_index;
  if (prevOrder !== undefined || nextOrder !== undefined) {
    newOrder = calculateOrderIndex(prevOrder, nextOrder);
  }

  const expectedSnapshot = captureCapacityRetrySnapshot(item);
  setMutationErrorToast(null);
  setPendingCapacityRetry(null);
  setMutationWarningToast(null);
  setItems((prev) =>
    prev
      .map((it) =>
        it.id === itemId ? { ...it, status: newStatus, order_index: newOrder } : it
      )
      .sort((a, b) => a.order_index - b.order_index)
  );

  try {
    const res = await apiFetch('/api/v1/items', {
      method: 'PATCH',
      body: JSON.stringify({
        id: itemId,
        status: newStatus,
        prev_order: prevOrder,
        next_order: nextOrder,
        ...(options?.override_guard
          ? { override_guard: true }
          : options?.override_capacity
          ? { override_capacity: true }
          : {}),
      }),
    });
    if (!res.ok) {
      const parsedErr = await parseItemMutationError(res, 'Failed to update status');
      setItems((prev) =>
        prev
          .map((it) =>
            it.id === itemId
              ? { ...it, status: item.status, order_index: item.order_index }
              : it
          )
          .sort((a, b) => a.order_index - b.order_index)
      );

      if (parsedErr.code === 'GUARD_REJECTED' && !(parsedErr.overridable === true && isWorkspaceAdmin)) {
        triggerGuardRejection(
          itemId,
          newStatus,
          parsedErr.errors || parsedErr.error,
          effectiveSettings?.statuses || defaultStatuses
        );
      } else {
        setMutationErrorToast(parsedErr);
        if (parsedErr.overridable === true && isWorkspaceAdmin) {
          setPendingCapacityRetry({
            itemId,
            kind: 'status',
            expectedSnapshot,
            retry: () =>
              executeWorkspaceStatusChange({
                ...params,
                items: itemsRef?.current || items,
                options: {
                  override_guard: true,
                  onSuccess: options?.onSuccess,
                },
              }).then(() => undefined),
          });
        }
      }
      return false;
    }

    const data = await res.json().catch(() => null);
    if (data?.item) {
      setItems((prev) =>
        prev
          .map((it) => (it.id === itemId ? { ...it, ...data.item } : it))
          .sort((a, b) => a.order_index - b.order_index)
      );
    }
    const warnings = parseMutationWarnings(data);
    if (warnings.length > 0) {
      setMutationWarningToast(warnings);
    }
    invalidateCapacityRetryForItem(itemId);

    onItemCompletedWithParent?.(item, newStatus, itemsRef?.current || items);

    if (options?.onSuccess) {
      await options.onSuccess();
    }

    return true;
  } catch (err) {
    setItems((prev) =>
      prev
        .map((it) =>
          it.id === itemId
            ? { ...it, status: item.status, order_index: item.order_index }
            : it
        )
        .sort((a, b) => a.order_index - b.order_index)
    );
    setMutationErrorToast(toItemMutationError(err, 'Network error updating status'));
    return false;
  }
}

export async function executeWorkspaceCascadeChildStatusUpdate(params: {
  unfinishedChildren: WorkItem[];
  targetStatus: string;
  options?: { override_guard?: boolean; parentCompleted?: boolean };
  setItems: React.Dispatch<React.SetStateAction<WorkItem[]>>;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  isWorkspaceAdmin: boolean;
  getItemProjectSettings: (item: WorkItem) => ProjectSettings;
  defaultStatuses: StatusDefinition[];
  setGuardToast: (toast: { message: string; errors?: string[] } | null) => void;
  setGuardRejectedItemIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  setMutationErrorToast: (err: ParsedItemMutationError | null) => void;
  setPendingCapacityRetry: React.Dispatch<React.SetStateAction<PendingCapacityRetry | null>>;
  setMutationWarningToast: (warnings: MutationWarning[] | null) => void;
  invalidateCapacityRetryForItem: (itemId: string) => void;
  setBulkToast: (msg: string | null) => void;
}): Promise<boolean> {
  const {
    unfinishedChildren,
    targetStatus,
    options,
    setItems,
    apiFetch,
    isWorkspaceAdmin,
    getItemProjectSettings,
    defaultStatuses,
    setGuardToast,
    setGuardRejectedItemIds,
    setMutationErrorToast,
    setPendingCapacityRetry,
    setMutationWarningToast,
    invalidateCapacityRetryForItem,
    setBulkToast,
  } = params;

  if (unfinishedChildren.length === 0) return true;
  const childIds = unfinishedChildren.map((c) => c.id);
  const childIdSet = new Set(childIds);
  const previousStatuses = new Map(unfinishedChildren.map((c) => [c.id, c.status]));
  const expectedSnapshots = Object.fromEntries(
    unfinishedChildren.map((c) => [c.id, captureCapacityRetrySnapshot(c)])
  );

  // Evaluate local transition guards for child items before issuing bulk PATCH
  if (!options?.override_guard) {
    const failedChildIds: string[] = [];
    const childGuardErrors: string[] = [];
    for (const child of unfinishedChildren) {
      const childSettings = getItemProjectSettings(child);
      const guardResult = validateTransitionGuards(child, targetStatus, childSettings);
      if (!guardResult.allowed) {
        failedChildIds.push(child.id);
        for (const errMsg of guardResult.errors) {
          if (!childGuardErrors.includes(errMsg)) {
            childGuardErrors.push(errMsg);
          }
        }
      }
    }

    if (failedChildIds.length > 0) {
      const msg = formatGuardRejectionMessage(
        targetStatus,
        childGuardErrors,
        defaultStatuses
      );
      const highlightRejected = () => {
        setGuardRejectedItemIds(new Set(failedChildIds));
        setTimeout(() => {
          setGuardRejectedItemIds(new Set());
        }, 3000);
      };

      if (isWorkspaceAdmin) {
        setMutationErrorToast({
          status: 422,
          code: 'GUARD_REJECTED',
          error: options?.parentCompleted
            ? `Parent completed, but ${childIds.length} child item${childIds.length === 1 ? ' was' : 's were'} not updated: ${msg}`
            : msg,
          overridable: true,
          errors: childGuardErrors,
          violations: childGuardErrors,
          details: {
            target_status: targetStatus,
            violations: childGuardErrors,
          },
        });
        setPendingCapacityRetry({
          itemId: childIds[0],
          itemIds: childIds,
          kind: 'bulk_status',
          expectedSnapshot: expectedSnapshots[childIds[0]],
          expectedSnapshots,
          retry: () =>
            executeWorkspaceCascadeChildStatusUpdate({
              ...params,
              options: {
                override_guard: true,
                parentCompleted: options?.parentCompleted,
              },
            }).then(() => undefined),
        });
        highlightRejected();
      } else {
        setGuardToast({
          message: options?.parentCompleted
            ? `Parent completed, but child items were blocked: ${msg}`
            : msg,
          errors: childGuardErrors,
        });
        highlightRejected();
      }
      return false;
    }
  }

  setItems((prev) =>
    prev.map((it) => (childIdSet.has(it.id) ? { ...it, status: targetStatus } : it))
  );

  try {
    const res = await apiFetch('/api/v1/items/bulk', {
      method: 'PATCH',
      body: JSON.stringify({
        ids: childIds,
        updates: { status: targetStatus },
        ...(options?.override_guard ? { override_guard: true } : {}),
      }),
    });
    if (!res.ok) {
      const parsedErr = await parseItemMutationError(res, 'Failed to update child items');
      setItems((prev) =>
        prev.map((it) =>
          previousStatuses.has(it.id) ? { ...it, status: previousStatuses.get(it.id)! } : it
        )
      );
      const contextualError = options?.parentCompleted
        ? {
            ...parsedErr,
            error: `Parent completed, but ${childIds.length} child item${childIds.length === 1 ? ' was' : 's were'} not updated: ${parsedErr.error}`,
          }
        : parsedErr;

      if (contextualError.code === 'GUARD_REJECTED' && !(contextualError.overridable === true && isWorkspaceAdmin)) {
        const msg = formatGuardRejectionMessage(
          targetStatus,
          contextualError.errors || contextualError.error,
          defaultStatuses
        );
        setGuardToast({
          message: options?.parentCompleted
            ? `Parent completed, but child items were blocked: ${msg}`
            : msg,
          errors: Array.isArray(contextualError.errors) ? contextualError.errors : undefined,
        });
        setGuardRejectedItemIds(new Set(childIds));
        setTimeout(() => {
          setGuardRejectedItemIds(new Set());
        }, 3000);
      } else {
        setMutationErrorToast(contextualError);
        if (contextualError.overridable === true && isWorkspaceAdmin) {
          setPendingCapacityRetry({
            itemId: childIds[0],
            itemIds: childIds,
            kind: 'bulk_status',
            expectedSnapshot: expectedSnapshots[childIds[0]],
            expectedSnapshots,
            retry: () =>
              executeWorkspaceCascadeChildStatusUpdate({
                ...params,
                options: {
                  override_guard: true,
                  parentCompleted: options?.parentCompleted,
                },
              }).then(() => undefined),
          });
        }
      }
      return false;
    }

    const data = await res.json().catch(() => null);
    if (Array.isArray(data?.items)) {
      const byId = new Map(data.items.map((it: WorkItem) => [it.id, it]));
      setItems((prev) => prev.map((it) => (byId.has(it.id) ? { ...it, ...byId.get(it.id)! } : it)));
    }
    const warnings = parseMutationWarnings(data);
    if (warnings.length > 0) {
      setMutationWarningToast(warnings);
    }
    childIds.forEach(invalidateCapacityRetryForItem);
    setBulkToast(`Completed parent and cascaded to ${childIds.length} subtask${childIds.length === 1 ? '' : 's'}.`);
    setTimeout(() => setBulkToast(null), 3000);
    return true;
  } catch (err) {
    setItems((prev) =>
      prev.map((it) =>
        previousStatuses.has(it.id) ? { ...it, status: previousStatuses.get(it.id)! } : it
      )
    );
    setMutationErrorToast(toItemMutationError(err, 'Network error cascading status to child items'));
    return false;
  }
}
