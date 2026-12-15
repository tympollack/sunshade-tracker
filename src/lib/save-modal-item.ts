import { WorkItem } from '@/types/tracker';
import type { reassignWorkItemProject } from '@/app/actions/trackerActions';
import { broadcastItemMutation } from '@/lib/sync-channel';
import {
  ItemMutationError,
  MutationWarning,
  parseItemMutationError,
  parseMutationWarnings,
} from '@/lib/item-mutation-error';

export interface ProjectSummary {
  id: string;
  slug: string;
  name: string;
}

export interface SaveModalItemParams {
  itemId: string;
  updates: Partial<WorkItem> & { override_guard?: boolean; override_capacity?: boolean };
  items: WorkItem[];
  editingItem: WorkItem | null;
  allProjects: ProjectSummary[];
  projectSlug: string;
  tenantSlug: string;
  currentProjectId?: string;
  setItems: React.Dispatch<React.SetStateAction<WorkItem[]>>;
  setEditingItem: React.Dispatch<React.SetStateAction<WorkItem | null>>;
  setBulkToast: (msg: string | null) => void;
  onWarnings?: (warnings: MutationWarning[]) => void;
  fetchData: () => Promise<void> | void;
  apiFetch?: (path: string, options?: RequestInit) => Promise<Response>;
  reassignProjectFn?: typeof reassignWorkItemProject;
  broadcastMutationFn?: typeof broadcastItemMutation;
}

export async function saveModalItem({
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
  onWarnings,
  fetchData,
  apiFetch = (path, options) =>
    fetch(path, {
      ...options,
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'x-tenant-slug': tenantSlug,
        ...(options?.headers || {}),
      },
    }),
  reassignProjectFn,
  broadcastMutationFn = broadcastItemMutation,
}: SaveModalItemParams): Promise<void> {
  const existingItem = items.find((it) => it.id === itemId) || editingItem;
  const currentProj = allProjects.find((p) => p.slug === projectSlug);
  const isMovingProject = Boolean(
    updates.project_id &&
    (existingItem
      ? existingItem.project_id !== updates.project_id
      : currentProj && updates.project_id !== currentProj.id)
  );

  if (isMovingProject && updates.project_id) {
    let updatedCount: number | undefined;

    if (reassignProjectFn) {
      const moveResult = await reassignProjectFn(itemId, updates.project_id, tenantSlug, {
        status: updates.status,
        item_type: updates.item_type,
        metadata: updates.metadata,
        assignee: updates.assignee,
        override_guard: updates.override_guard,
        override_capacity: updates.override_capacity,
      });
      if (!moveResult.success) {
        if (moveResult.code) {
          throw new ItemMutationError({
            status: moveResult.status || 422,
            code: moveResult.code,
            error: moveResult.error || 'Failed to reassign work item project',
            overridable: moveResult.overridable,
            details: moveResult.details,
            errors: moveResult.violations,
            violations: moveResult.violations,
          });
        }
        throw new Error(moveResult.error || 'Failed to reassign work item project');
      }
      updatedCount = moveResult.updatedCount;
      if (Array.isArray(moveResult.warnings) && moveResult.warnings.length > 0) {
        onWarnings?.(moveResult.warnings);
      }

      const { override_guard: _overrideGuard, override_capacity: _overrideCap, ...otherUpdates } = updates;
      delete otherUpdates.project_id;
      if (otherUpdates.status === updates.status) delete otherUpdates.status;
      if (otherUpdates.item_type === updates.item_type) delete otherUpdates.item_type;
      if (updates.metadata) delete otherUpdates.metadata;
      if (otherUpdates.assignee === updates.assignee) delete otherUpdates.assignee;
      if (Object.keys(otherUpdates).length > 0) {
        const res = await apiFetch('/api/v1/items', {
          method: 'PATCH',
          body: JSON.stringify({
            id: itemId,
            ...otherUpdates,
            ...(updates.override_guard
              ? { override_guard: true }
              : updates.override_capacity
              ? { override_capacity: true }
              : {}),
          }),
        });
        if (!res.ok) {
          const parsedErr = await parseItemMutationError(res, 'Failed to save changes');
          throw new ItemMutationError(parsedErr);
        }
        const movePatchData = await res.json().catch(() => null);
        const moveWarnings = parseMutationWarnings(movePatchData);
        if (moveWarnings.length > 0) {
          onWarnings?.(moveWarnings);
        }
      }
    } else {
      // Single atomic PATCH validates reassignment guards, policy metadata, transition/artifact guards,
      // destination schema, descendant cascade, and completion minting side effects before persisting.
      const res = await apiFetch('/api/v1/items', {
        method: 'PATCH',
        body: JSON.stringify({ id: itemId, ...updates }),
      });
      if (!res.ok) {
        const parsedErr = await parseItemMutationError(res, 'Failed to save changes');
        throw new ItemMutationError(parsedErr);
      }
      const movePatchData = await res.json().catch(() => null);
      if (typeof movePatchData?.updated_count === 'number') {
        updatedCount = movePatchData.updated_count;
      }
      const moveWarnings = parseMutationWarnings(movePatchData);
      if (moveWarnings.length > 0) {
        onWarnings?.(moveWarnings);
      }
    }

    const destProject = allProjects.find((p) => p.id === updates.project_id);
    const { getDescendantIds } = await import('@/lib/tree');
    const descendantIds = new Set(getDescendantIds(items, itemId));
    const childCount =
      typeof updatedCount === 'number' ? Math.max(0, updatedCount - 1) : descendantIds.size;
    setBulkToast(`Moved item and ${childCount} child task${childCount !== 1 ? 's' : ''} to ${destProject?.name || 'new project'}`);
    setTimeout(() => setBulkToast(null), 4000);

    // Optimistically remove migrated item and its descendants from local project state
    const removedIdSet = new Set([itemId, ...descendantIds]);
    setItems((prev) => prev.filter((it) => !removedIdSet.has(it.id)));

    fetchData();
    broadcastMutationFn({
      type: 'ITEMS_REFRESH',
      tenantSlug,
      projectId: updates.project_id,
      sourceProjectId: existingItem?.project_id,
    });
    return;
  }

  const res = await apiFetch('/api/v1/items', {
    method: 'PATCH',
    body: JSON.stringify({ id: itemId, ...updates }),
  });
  if (!res.ok) {
    const parsedErr = await parseItemMutationError(res, 'Failed to save changes');
    throw new ItemMutationError(parsedErr);
  }

  const data = await res.json().catch(() => ({}));
  const warnings = parseMutationWarnings(data);
  if (warnings.length > 0) {
    onWarnings?.(warnings);
  }
  const { override_guard: _overrideGuard, override_capacity: _overrideCap, ...cleanUpdates } = updates;
  const itemUpdates = { ...cleanUpdates, ...(data?.item || {}) };

  // Normal save (within same project)
  setItems((prev) =>
    prev
      .map((it) => (it.id === itemId ? { ...it, ...itemUpdates } : it))
      .sort((a, b) => a.order_index - b.order_index)
  );
  if (editingItem && editingItem.id === itemId) {
    setEditingItem((prev) => (prev ? { ...prev, ...itemUpdates } : null));
  }
  broadcastMutationFn({
    type: 'ITEM_UPDATED',
    itemId,
    updates: itemUpdates,
    tenantSlug,
    projectId: currentProjectId || updates.project_id || existingItem?.project_id || currentProj?.id,
  });

  if (updates.project_id || (updates.metadata && 'sprint' in updates.metadata)) {
    fetchData();
  }
}
