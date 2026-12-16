'use client';

import React, { useState, useMemo, useEffect } from 'react';
import {
  Layers,
  Plus,
  Check,
  X,
  ArrowUpRight,
  Loader2,
  AlertCircle,
  Link2,
} from 'lucide-react';
import {
  WorkItem,
  ProjectSettings,
  StatusDefinition,
  getWorkMetricConfig,
} from '@/types/tracker';
import { getHierarchyLevelColor } from '@/lib/hierarchy-colors';
import { isItemCompletedInSettings, getItemWorkMetric } from '@/lib/sprint-utils';
import { CopyableRefId } from '@/components/CopyableRefId';
import { QuickAddPayload } from '@/components/QuickAddModal';

const DEFAULT_FALLBACK_STATUSES: StatusDefinition[] = [
  { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
  { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
  { id: 'completed', label: 'Completed', color: '#22c55e', order: 3 },
];

/**
 * Resolves child item types eligible for creation under `parentType`,
 * enforcing explicit `allowed_parents` rules and `allowed_story_types` allowlists.
 */
export function getCreatableChildTypes(
  parentType: string,
  projectSettings?: ProjectSettings | null
): string[] {
  const hierarchy = projectSettings?.hierarchy;
  let candidates: string[];

  if (!hierarchy || hierarchy.length === 0) {
    if (parentType === 'epic') candidates = ['story'];
    else if (parentType === 'story') candidates = ['task'];
    else if (parentType === 'task') candidates = ['subtask'];
    else candidates = ['task', 'story', 'subtask'];
  } else {
    // Match backend validateHierarchyNesting: require explicit allowed_parents membership
    candidates = hierarchy
      .filter((h) => Array.isArray(h.allowed_parents) && h.allowed_parents.includes(parentType))
      .map((h) => h.type);
  }

  const allowlist = projectSettings?.allowed_story_types;
  if (Array.isArray(allowlist) && allowlist.length > 0) {
    const allowedSet = new Set(allowlist.map((t) => String(t).toLowerCase().trim()));
    return candidates.filter((t) => allowedSet.has(String(t).toLowerCase().trim()));
  }

  return candidates;
}

export interface AssociatedItemsSectionProps {
  item: WorkItem;
  allItems: WorkItem[];
  fetchedChildren?: WorkItem[];
  isLoadingChildren?: boolean;
  projectSettings?: ProjectSettings | null;
  availableStatuses?: StatusDefinition[];
  isReadOnly?: boolean;
  canCreateChild?: boolean;
  tenantSlug?: string;
  onInspectItem?: (item: WorkItem) => void;
  onUpdateChildStatus?: (childId: string, newStatus: string) => Promise<WorkItem | void> | void;
  onCreateChildTask?: (payload: QuickAddPayload) => Promise<WorkItem | void>;
  onRefresh?: () => Promise<void> | void;
  isExpanded?: boolean;
}

/**
 * Interactive Associated Tasks, Subtasks & Linked Items section for the RHN inspector.
 * Displays child rollups, inline status selectors, click-to-inspect navigation,
 * and an inline `+ Add Child Task` quick-create form.
 */
export function AssociatedItemsSection({
  item,
  allItems,
  fetchedChildren = [],
  isLoadingChildren = false,
  projectSettings,
  availableStatuses = [],
  isReadOnly = false,
  canCreateChild,
  tenantSlug,
  onInspectItem,
  onUpdateChildStatus,
  onCreateChildTask,
  onRefresh,
  isExpanded = false,
}: AssociatedItemsSectionProps) {
  const [localCreatedChildren, setLocalCreatedChildren] = useState<WorkItem[]>([]);

  const effectiveSettings = useMemo<ProjectSettings | undefined>(() => {
    if (projectSettings) return projectSettings;
    if (availableStatuses.length > 0) {
      return {
        schema_version: '1.0',
        hierarchy: [],
        statuses: availableStatuses,
        custom_fields: [],
      };
    }
    return undefined;
  }, [projectSettings, availableStatuses]);

  const hasExplicitStatuses =
    availableStatuses.length > 0 || Boolean(projectSettings?.statuses && projectSettings.statuses.length > 0);

  const statuses = useMemo(() => {
    if (availableStatuses.length > 0) return availableStatuses;
    if (projectSettings?.statuses && projectSettings.statuses.length > 0) {
      return projectSettings.statuses;
    }
    return DEFAULT_FALLBACK_STATUSES;
  }, [availableStatuses, projectSettings?.statuses]);

  const metricConfig = useMemo(
    () => getWorkMetricConfig(effectiveSettings),
    [effectiveSettings]
  );
  const metricUnit = metricConfig.unit_label || 'pts';

  const childItems = useMemo(() => {
    const byId = new Map<string, WorkItem>();
    for (const child of fetchedChildren) {
      if (child.parent_id === item.id) {
        byId.set(child.id, child);
      }
    }
    for (const child of localCreatedChildren) {
      if (child.parent_id === item.id) {
        byId.set(child.id, child);
      }
    }
    for (const it of allItems) {
      if (it.parent_id === item.id) {
        byId.set(it.id, it);
      }
    }
    return Array.from(byId.values()).sort((a, b) => (a.order_index ?? 0) - (b.order_index ?? 0));
  }, [allItems, fetchedChildren, localCreatedChildren, item.id]);

  // Resolve any explicitly linked items from metadata arrays (e.g. linked_items, related_items, blocks, blocked_by)
  const linkedItems = useMemo(() => {
    const meta = item.metadata || {};
    const candidateKeys = ['linked_items', 'related_items', 'blocks', 'blocked_by'];
    const refs = new Set<string>();
    for (const key of candidateKeys) {
      const val = meta[key];
      if (Array.isArray(val)) {
        for (const entry of val) {
          if (typeof entry === 'string' && entry.trim()) {
            refs.add(entry.trim().toLowerCase());
          }
        }
      }
    }
    if (refs.size === 0) return [];
    const childIds = new Set(childItems.map((c) => c.id));
    return allItems.filter(
      (it) =>
        it.id !== item.id &&
        it.id !== item.parent_id &&
        !childIds.has(it.id) &&
        (refs.has(it.id.toLowerCase()) ||
          (it.external_ref_id && refs.has(it.external_ref_id.toLowerCase())))
    );
  }, [allItems, childItems, item.id, item.metadata, item.parent_id]);

  const allowedChildTypes = useMemo(() => {
    return getCreatableChildTypes(item.item_type, projectSettings);
  }, [item.item_type, projectSettings]);

  const isCreationEnabled =
    !isReadOnly &&
    (canCreateChild ?? Boolean(onCreateChildTask || projectSettings)) &&
    allowedChildTypes.length > 0;

  const { totalTasks, completedTasks, pointsRollup, progressPct } = useMemo(() => {
    const total = childItems.length;
    const completed = childItems.filter((c) =>
      isItemCompletedInSettings(c.status, effectiveSettings)
    ).length;
    const rawPts = childItems.reduce(
      (sum, c) => sum + getItemWorkMetric(c, effectiveSettings),
      0
    );
    const roundedPts = Math.round(rawPts * 100) / 100;
    const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
    return {
      totalTasks: total,
      completedTasks: completed,
      pointsRollup: roundedPts,
      progressPct: pct,
    };
  }, [childItems, effectiveSettings]);

  const [isAdding, setIsAdding] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newType, setNewType] = useState(() => allowedChildTypes[0] || 'task');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [updatingChildId, setUpdatingChildId] = useState<string | null>(null);

  useEffect(() => {
    setIsAdding(false);
    setNewTitle('');
    setNewType(allowedChildTypes[0] || 'task');
    setActionError(null);
    setUpdatingChildId(null);
    setLocalCreatedChildren([]);
  }, [item.id, allowedChildTypes]);

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newTitle.trim();
    if (!trimmed || isReadOnly || isSubmitting || !isCreationEnabled) return;

    setIsSubmitting(true);
    setActionError(null);

    const payload: QuickAddPayload = {
      project_id: item.project_id,
      parent_id: item.id,
      title: trimmed,
      item_type: newType || allowedChildTypes[0] || 'task',
      status: statuses[0]?.id || 'not_started',
      assignee: null,
      external_ref_id: null,
      metadata: item.metadata?.sprint ? { sprint: item.metadata.sprint } : {},
    };

    try {
      if (onCreateChildTask) {
        await onCreateChildTask(payload);
      } else {
        const apiPayload: Record<string, any> = { ...payload };
        if (!hasExplicitStatuses) {
          delete apiPayload.status;
        }
        const res = await fetch('/api/v1/items', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            ...(tenantSlug ? { 'x-tenant-slug': tenantSlug } : {}),
          },
          body: JSON.stringify(apiPayload),
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || `Failed to create child task (${res.status})`);
        }
        const createdData = await res.json().catch(() => null);
        if (createdData?.item) {
          setLocalCreatedChildren((prev) => [...prev, createdData.item]);
        }
        if (onRefresh) {
          await onRefresh();
        }
      }

      setNewTitle('');
      setIsAdding(false);
    } catch (err: any) {
      setActionError(err?.message || 'Failed to create child task');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleChildStatusSelect = async (child: WorkItem, nextStatus: string) => {
    if (isReadOnly || !onUpdateChildStatus || child.status === nextStatus) return;
    setUpdatingChildId(child.id);
    setActionError(null);
    try {
      const updated = await onUpdateChildStatus(child.id, nextStatus);
      setLocalCreatedChildren((prev) =>
        prev.map((c) =>
          c.id === child.id
            ? { ...c, ...(updated && typeof updated === 'object' ? updated : { status: nextStatus }) }
            : c
        )
      );
    } catch (err: any) {
      setActionError(err?.message || `Failed to update ${child.external_ref_id || child.title}`);
    } finally {
      setUpdatingChildId(null);
    }
  };

  const renderAssociatedRow = (child: WorkItem, isLinked = false) => {
    const typeColor = getHierarchyLevelColor(child.item_type, projectSettings?.hierarchy);
    const rawPoints =
      child.metadata?.[metricConfig.field_key] ??
      (metricConfig.field_key === 'story_points'
        ? child.metadata?.points ?? child.metadata?.estimate
        : undefined);
    const hasPoints =
      rawPoints !== undefined && rawPoints !== null && rawPoints !== '' && !isNaN(Number(rawPoints));
    const isCompleted = isItemCompletedInSettings(child.status, effectiveSettings);
    const hasCurrentStatusInList = statuses.some((s) => s.id === child.status);

    return (
      <div
        key={child.id}
        data-testid={isLinked ? `associated-linked-row-${child.id}` : `associated-child-row-${child.id}`}
        className="group flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-950/60 border border-slate-800/80 hover:border-slate-700 hover:bg-slate-900/80 transition-colors"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span
            className={`text-[10px] uppercase font-mono font-semibold px-1.5 py-0.5 rounded border shrink-0 ${typeColor.badgeBg} ${typeColor.badgeText} ${typeColor.badgeBorder}`}
          >
            {child.item_type}
          </span>

          {child.external_ref_id ? (
            <CopyableRefId
              id={child.external_ref_id}
              className="text-[11px] font-mono shrink-0"
            />
          ) : (
            <span className="text-[11px] font-mono text-slate-500 shrink-0">
              {child.id.slice(0, 8)}
            </span>
          )}

          <button
            type="button"
            onClick={() => onInspectItem?.(child)}
            data-testid={`inspect-child-btn-${child.id}`}
            title={`Inspect ${child.external_ref_id || child.title}`}
            className={`text-left text-xs font-medium truncate transition-colors flex items-center gap-1 min-w-0 ${
              isCompleted
                ? 'text-slate-400 line-through decoration-slate-600 hover:text-slate-200'
                : 'text-slate-200 hover:text-emerald-300'
            } ${onInspectItem ? 'cursor-pointer' : 'cursor-default'}`}
          >
            <span className="truncate">{child.title}</span>
            {onInspectItem && (
              <ArrowUpRight className="w-3 h-3 shrink-0 opacity-0 group-hover:opacity-100 text-emerald-400 transition-opacity" />
            )}
          </button>
        </div>

        <div className="flex items-center gap-2 shrink-0 ml-auto">
          {hasPoints && (
            <span
              data-testid={`child-points-badge-${child.id}`}
              className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-950/50 border border-emerald-800/50 text-emerald-300"
            >
              {Number(rawPoints)} {metricUnit}
            </span>
          )}

          <select
            value={child.status}
            onChange={(e) => handleChildStatusSelect(child, e.target.value)}
            disabled={isReadOnly || !onUpdateChildStatus || updatingChildId === child.id}
            aria-label={`Status for ${child.external_ref_id || child.title}`}
            data-testid={`child-status-select-${child.id}`}
            className="bg-slate-900 border border-slate-700/80 text-slate-200 rounded px-1.5 py-1 text-[11px] focus:outline-hidden focus:border-emerald-500 disabled:opacity-60 max-w-[125px] truncate"
          >
            {statuses.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
            {child.status && !hasCurrentStatusInList && (
              <option value={child.status}>{child.status}</option>
            )}
          </select>
        </div>
      </div>
    );
  };

  return (
    <section
      data-testid="associated-items-section"
      className="space-y-3 pt-3 border-t border-slate-800/80"
    >
      {/* Header + Rollup Summary + Inline Add Toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Layers className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
            Associated Tasks
          </h3>
          <span
            data-testid="associated-tasks-rollup"
            className="text-[11px] font-mono text-slate-400 bg-slate-950/70 border border-slate-800 px-2 py-0.5 rounded-full truncate"
          >
            {completedTasks} / {totalTasks} tasks complete · {pointsRollup} {metricUnit} rollup
          </span>
        </div>

        {isCreationEnabled && !isAdding && (
          <button
            type="button"
            onClick={() => setIsAdding(true)}
            data-testid="add-child-task-toggle"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 transition-colors cursor-pointer shrink-0"
          >
            <Plus className="w-3 h-3" />
            <span>Add Child Task</span>
          </button>
        )}
      </div>

      {/* Rollup Progress Bar */}
      {totalTasks > 0 && (
        <div className="w-full h-1.5 rounded-full bg-slate-800/90 overflow-hidden">
          <div
            data-testid="associated-tasks-progress-bar"
            className="h-full bg-emerald-500 transition-all duration-300"
            style={{ width: `${progressPct}%` }}
          />
        </div>
      )}

      {/* Error Banner */}
      {actionError && (
        <div
          data-testid="associated-tasks-error"
          className="flex items-center justify-between gap-2 p-2 rounded-lg bg-rose-950/60 border border-rose-800/60 text-rose-300 text-xs"
        >
          <span className="flex items-center gap-1.5 min-w-0">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{actionError}</span>
          </span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-rose-400 hover:text-rose-200 p-0.5"
            aria-label="Dismiss error"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Inline Quick-Create Child Task Form */}
      {isAdding && (
        <form
          onSubmit={handleCreateSubmit}
          data-testid="inline-add-child-form"
          className="flex flex-wrap sm:flex-nowrap items-center gap-2 p-2.5 rounded-lg bg-slate-950/80 border border-emerald-500/40"
        >
          {allowedChildTypes.length > 1 && (
            <select
              value={newType}
              onChange={(e) => setNewType(e.target.value)}
              data-testid="inline-add-child-type"
              aria-label="Child task type"
              className="bg-slate-900 border border-slate-700 text-slate-200 rounded px-2 py-1.5 text-xs capitalize focus:outline-hidden focus:border-emerald-500"
            >
              {allowedChildTypes.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          )}
          <input
            type="text"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="New child task title..."
            aria-label="New child task title"
            data-testid="inline-add-child-input"
            autoFocus
            className="flex-1 min-w-[160px] bg-slate-900 border border-slate-700/80 rounded px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-hidden focus:border-emerald-500"
          />
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="submit"
              disabled={isSubmitting || !newTitle.trim()}
              data-testid="inline-add-child-submit"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white transition-colors cursor-pointer"
            >
              {isSubmitting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Check className="w-3.5 h-3.5" />
              )}
              <span>Add</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setIsAdding(false);
                setNewTitle('');
                setActionError(null);
              }}
              data-testid="inline-add-child-cancel"
              aria-label="Cancel adding child task"
              className="p-1.5 rounded text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </form>
      )}

      {/* Child Tasks List */}
      {isLoadingChildren && childItems.length === 0 ? (
        <div
          data-testid="associated-tasks-loading"
          className={`rounded-lg border border-dashed border-slate-800 bg-slate-950/30 text-center text-xs text-slate-400 flex items-center justify-center gap-2 ${
            isExpanded ? 'py-5 px-4' : 'py-3 px-3'
          }`}
        >
          <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400" />
          <span>Loading associated tasks...</span>
        </div>
      ) : childItems.length === 0 ? (
        <div
          data-testid="associated-tasks-empty"
          className={`rounded-lg border border-dashed border-slate-800 bg-slate-950/30 text-center text-xs text-slate-500 ${
            isExpanded ? 'py-5 px-4' : 'py-3 px-3'
          }`}
        >
          No child tasks linked yet.
        </div>
      ) : (
        <div className="space-y-1.5" data-testid="associated-tasks-list">
          {childItems.map((child) => renderAssociatedRow(child, false))}
        </div>
      )}

      {/* Optional Linked Items */}
      {linkedItems.length > 0 && (
        <div className="pt-2 space-y-1.5" data-testid="linked-items-subsection">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <Link2 className="w-3 h-3" />
            <span>Linked Items</span>
          </div>
          <div className="space-y-1.5">
            {linkedItems.map((linked) => renderAssociatedRow(linked, true))}
          </div>
        </div>
      )}
    </section>
  );
}
