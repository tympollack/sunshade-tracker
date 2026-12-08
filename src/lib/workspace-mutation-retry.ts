'use client';

import { useState, useEffect, useCallback } from 'react';
import type React from 'react';
import { ProjectSettings, StatusDefinition, WorkItem } from '@/types/tracker';
import {
  ItemMutationError,
  ParsedItemMutationError,
  parseItemMutationError,
  toItemMutationError,
} from '@/lib/item-mutation-error';
import { validateTransitionGuards } from '@/lib/automation/guardEvaluator';
import { broadcastItemMutation } from '@/lib/sync-channel';

export interface CapacityRetryItemSnapshot {
  assignee: string | null;
  status: string;
  updated_at?: string | null;
}

export interface PendingCapacityRetry {
  itemId: string;
  kind: 'assignee' | 'status';
  expectedSnapshot: CapacityRetryItemSnapshot;
  retry: () => Promise<void>;
}

export function captureCapacityRetrySnapshot(
  item: Pick<WorkItem, 'assignee' | 'status' | 'updated_at'>
): CapacityRetryItemSnapshot {
  return {
    assignee: item.assignee ?? null,
    status: item.status,
    updated_at: item.updated_at ?? null,
  };
}

export function isPendingCapacityRetryValid(
  pending: PendingCapacityRetry | null,
  liveItems: WorkItem[]
): boolean {
  if (!pending) return false;
  const liveItem = liveItems.find((it) => it.id === pending.itemId);
  if (!liveItem) return false;

  if ((liveItem.assignee ?? null) !== pending.expectedSnapshot.assignee) {
    return false;
  }
  if (liveItem.status !== pending.expectedSnapshot.status) {
    return false;
  }
  if (
    pending.expectedSnapshot.updated_at &&
    liveItem.updated_at &&
    liveItem.updated_at !== pending.expectedSnapshot.updated_at
  ) {
    return false;
  }
  return true;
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
      if (prev && prev.itemId === itemId) {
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

export async function executeWorkspaceAssigneeMutation(params: {
  itemId: string;
  newAssignee: string | null;
  options?: { override_capacity?: boolean };
  items: WorkItem[];
  setItems: React.Dispatch<React.SetStateAction<WorkItem[]>>;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  isWorkspaceAdmin: boolean;
  isImmutableItem: (item: WorkItem) => boolean;
  onImmutable: () => void;
  setMutationErrorToast: (err: ParsedItemMutationError | null) => void;
  setPendingCapacityRetry: React.Dispatch<React.SetStateAction<PendingCapacityRetry | null>>;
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
        ...(options?.override_capacity ? { override_capacity: true } : {}),
      }),
    });
    if (!res.ok) {
      const parsedErr = await parseItemMutationError(res, 'Failed to update assignee');
      setItems((prev) =>
        prev.map((it) => (it.id === itemId ? { ...it, assignee: previousAssignee } : it))
      );
      setMutationErrorToast(parsedErr);
      if (parsedErr.code === 'WEEKLY_CAPACITY_EXCEEDED' && isWorkspaceAdmin) {
        setPendingCapacityRetry({
          itemId,
          kind: 'assignee',
          expectedSnapshot,
          retry: () =>
            executeWorkspaceAssigneeMutation({
              ...params,
              items: [{ ...item, assignee: previousAssignee }],
              options: { override_capacity: true },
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
  updates: Partial<WorkItem> & { metadata?: Record<string, any>; override_capacity?: boolean };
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
    fetchData,
    tenantSlug,
    currentProjectId,
  } = params;

  const originalItem = items.find((it) => it.id === id);
  if (!originalItem) return;

  const { override_capacity: _overrideCap, ...cleanUpdates } = updates;

  if (cleanUpdates.status && cleanUpdates.status !== originalItem.status) {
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
      return;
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
        return;
      }
      throw new ItemMutationError(parsedErr);
    }

    const data = await res.json().catch(() => null);
    if (data?.item) {
      setItems((prev) =>
        prev.map((it) => (it.id === id ? { ...it, ...data.item } : it))
      );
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
