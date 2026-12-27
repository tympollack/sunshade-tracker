'use client';

import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  Calendar,
  X,
  Plus,
  Trash2,
  Edit2,
  CheckCircle2,
  PlayCircle,
  Clock,
  AlertCircle,
  Save,
  Eye,
  EyeOff,
  Download,
  Loader2,
} from 'lucide-react';
import { SprintCadencePreset, SprintDefinition, WorkItem } from '@/types/tracker';
import {
  SPRINT_CADENCE_OPTIONS,
  calculateSprintEndDate,
  getDefaultSprintStartDate,
  suggestNextSprintName,
} from '@/lib/utils/sprintDateUtils';
import type {
  PortfolioSprintCandidate,
  InheritSprintInput,
} from '@/lib/services/sprintRelationalService';
import {
  formatSprintDateRange,
  getSprintStatusBadge,
  getEffectiveSprintStatus,
  getSprintDateRangeValues,
  compareSprints,
  itemBelongsToSprint,
} from '@/lib/sprint-utils';

interface ManageSprintsModalProps {
  isOpen: boolean;
  onClose: () => void;
  sprints: SprintDefinition[];
  onSaveSprints: (updatedSprints: SprintDefinition[]) => Promise<void>;
  items?: WorkItem[];
  hideCompletedSprints?: boolean;
  onToggleHideCompletedSprints?: () => void;
  tenantSlug?: string;
  projectId?: string | null;
  isAllProjects?: boolean;
  portfolioSprints?: PortfolioSprintCandidate[];
  onSprintsInherited?: (inherited: SprintDefinition[]) => Promise<void> | void;
  defaultSprintCadence?: SprintCadencePreset | null;
  destinationSprintNames?: string[];
}

export const ManageSprintsModal: React.FC<ManageSprintsModalProps> = ({
  isOpen,
  onClose,
  sprints,
  onSaveSprints,
  items = [],
  hideCompletedSprints: controlledHideCompleted,
  onToggleHideCompletedSprints,
  tenantSlug,
  projectId,
  isAllProjects = false,
  portfolioSprints: externalPortfolioSprints,
  onSprintsInherited,
  defaultSprintCadence = null,
  destinationSprintNames,
}) => {
  const [localSprints, setLocalSprints] = useState<SprintDefinition[]>([]);
  const [isAdding, setIsAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inheritNotice, setInheritNotice] = useState<string | null>(null);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [isLoadingPortfolio, setIsLoadingPortfolio] = useState(false);
  const [isInheriting, setIsInheriting] = useState(false);
  const [portfolioCandidates, setPortfolioCandidates] = useState<PortfolioSprintCandidate[]>([]);
  const [selectedImportNames, setSelectedImportNames] = useState<Set<string>>(() => new Set());
  const [internalHideCompleted, setInternalHideCompleted] = useState(true);
  const [sessionKeepVisibleIds, setSessionKeepVisibleIds] = useState<Set<string>>(() => new Set());
  const [sessionAddedNames, setSessionAddedNames] = useState<Set<string>>(() => new Set());
  const [sessionRemovedNames, setSessionRemovedNames] = useState<Set<string>>(() => new Set());
  const wasOpenRef = useRef(false);
  const prevProjectIdRef = useRef<string | null | undefined>(projectId);
  const justCommittedRef = useRef(false);
  const lastSyncedSprintsRef = useRef<SprintDefinition[]>(sprints);
  const canInheritFromPortfolio = !isAllProjects && Boolean(projectId || externalPortfolioSprints);
  const effectiveHideCompleted = controlledHideCompleted ?? internalHideCompleted;
  const handleToggleHideCompleted = () => {
    if (onToggleHideCompletedSprints) {
      onToggleHideCompletedSprints();
    } else {
      setInternalHideCompleted((prev) => !prev);
    }
  };

  // Form state for add / edit
  const [formName, setFormName] = useState('');
  const [formStartDate, setFormStartDate] = useState('');
  const [formEndDate, setFormEndDate] = useState('');
  const [formCadence, setFormCadence] = useState<SprintCadencePreset>(
    defaultSprintCadence || '2_weeks'
  );
  const [formGoal, setFormGoal] = useState('');
  const [formStatus, setFormStatus] = useState<'completed' | 'active' | 'planned' | 'unplanned'>('planned');

  useEffect(() => {
    const justOpened = isOpen && !wasOpenRef.current;
    const projectChanged = isOpen && prevProjectIdRef.current !== projectId;
    const sprintsChanged = sprints !== lastSyncedSprintsRef.current;
    const shouldSyncAfterCommit = isOpen && justCommittedRef.current && sprintsChanged;

    wasOpenRef.current = isOpen;
    prevProjectIdRef.current = projectId;

    if (!isOpen) {
      justCommittedRef.current = false;
      return;
    }

    if (justOpened || projectChanged || shouldSyncAfterCommit) {
      lastSyncedSprintsRef.current = sprints;
      justCommittedRef.current = false;
      setLocalSprints([...sprints]);
      setIsAdding(false);
      setEditingId(null);
      setError(null);
      if (justOpened || projectChanged) {
        setSessionKeepVisibleIds(new Set());
        setSessionAddedNames(new Set());
        setSessionRemovedNames(new Set());
        setIsImportOpen(false);
        setSelectedImportNames(new Set());
        setInheritNotice(null);
        if (controlledHideCompleted === undefined) {
          setInternalHideCompleted(true);
        }
      }
    }
    // Intentionally omit controlledHideCompleted from deps so toggling visibility does not reset unsaved edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, sprints, projectId]);

  useEffect(() => {
    if (!isOpen || !canInheritFromPortfolio) return;
    if (externalPortfolioSprints) {
      setPortfolioCandidates(externalPortfolioSprints);
      return;
    }
    if (!tenantSlug || !projectId) return;

    let cancelled = false;
    setIsLoadingPortfolio(true);
    const params = new URLSearchParams({
      scope: 'portfolio',
      exclude_project_id: projectId,
    });
    fetch(`/api/v1/sprints?${params.toString()}`, {
      method: 'GET',
      headers: { 'x-tenant-slug': tenantSlug },
      credentials: 'include',
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return res.json();
      })
      .then((payload) => {
        if (cancelled || !payload) return;
        if (Array.isArray(payload.sprints)) {
          setPortfolioCandidates(payload.sprints);
        }
      })
      .catch(() => {
        // Non-fatal fallback
      })
      .finally(() => {
        if (!cancelled) setIsLoadingPortfolio(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, canInheritFromPortfolio, externalPortfolioSprints, tenantSlug, projectId]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isOpen) return;
      if (e.key === 'Escape') {
        if (isAdding || editingId) {
          setIsAdding(false);
          setEditingId(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isAdding, editingId, onClose]);

  if (!isOpen) return null;

  const resetForm = () => {
    setFormName('');
    setFormStartDate('');
    setFormEndDate('');
    setFormCadence(defaultSprintCadence || '2_weeks');
    setFormGoal('');
    setFormStatus('planned');
    setIsAdding(false);
    setEditingId(null);
  };

  const handleStartAdd = () => {
    const initialCadence: SprintCadencePreset = defaultSprintCadence || '2_weeks';
    const defaultStart = getDefaultSprintStartDate(localSprints, initialCadence);
    const defaultEnd =
      initialCadence === 'custom' ? '' : calculateSprintEndDate(defaultStart, initialCadence);
    const suggestedName = suggestNextSprintName(localSprints, defaultStart);

    setError(null);
    setEditingId(null);
    setFormCadence(initialCadence);
    setFormStartDate(defaultStart);
    setFormEndDate(defaultEnd);
    setFormName(suggestedName);
    setFormGoal('');
    setFormStatus('planned');
    setIsAdding(true);
  };

  const handleStartEdit = (sprint: SprintDefinition) => {
    setIsAdding(false);
    setEditingId(sprint.id);
    setFormName(sprint.name);
    const { startDate, endDate } = getSprintDateRangeValues(sprint);
    setFormStartDate(startDate ? String(startDate).slice(0, 10) : '');
    setFormEndDate(endDate ? String(endDate).slice(0, 10) : '');
    setFormCadence('custom');
    setFormGoal(sprint.goal || '');
    setFormStatus(sprint.status);
  };

  const handleSelectCadencePreset = (preset: SprintCadencePreset) => {
    setFormCadence(preset);
    if (preset === 'custom') return;

    const effectiveStart =
      formStartDate || getDefaultSprintStartDate(localSprints, preset);
    if (!formStartDate) {
      setFormStartDate(effectiveStart);
    }
    const nextEnd = calculateSprintEndDate(effectiveStart, preset);
    if (nextEnd) {
      setFormEndDate(nextEnd);
    }
  };

  const handleFormStartDateChange = (nextStart: string) => {
    setFormStartDate(nextStart);
    if (formCadence !== 'custom' && nextStart) {
      const nextEnd = calculateSprintEndDate(nextStart, formCadence);
      if (nextEnd) {
        setFormEndDate(nextEnd);
      }
    }
  };

  const handleFormEndDateChange = (nextEnd: string) => {
    setFormEndDate(nextEnd);
    setFormCadence('custom');
  };

  const handleSaveSprintForm = () => {
    const trimmedName = formName.trim();
    if (!trimmedName) {
      setError('Sprint name is required');
      return;
    }

    if (formStartDate && formEndDate && formStartDate > formEndDate) {
      setError('Start date cannot be after end date');
      return;
    }

    setError(null);
    justCommittedRef.current = false;

    if (editingId) {
      const previousSprint = localSprints.find((s) => s.id === editingId);
      const oldName = previousSprint?.name?.trim();
      setLocalSprints((prev) =>
        prev.map((s) => {
          if (s.id === editingId) {
            return {
              ...s,
              name: trimmedName,
              start_date: formStartDate || null,
              end_date: formEndDate || null,
              started_at: formStartDate || null,
              ends_at: formEndDate || null,
              goal: formGoal.trim() || null,
              status: formStatus,
              is_current: formStatus === 'active' ? true : s.is_current,
            };
          }
          if (formStatus === 'active') {
            return { ...s, is_current: false };
          }
          return s;
        })
      );
      if (oldName && oldName !== trimmedName) {
        setSessionRemovedNames((prev) => new Set(prev).add(oldName));
        setSessionAddedNames((prev) => {
          const next = new Set(prev);
          next.delete(oldName);
          next.add(trimmedName);
          return next;
        });
      }
    } else {
      const newSprint: SprintDefinition = {
        id: crypto.randomUUID ? crypto.randomUUID() : `sprint_${Date.now()}`,
        name: trimmedName,
        start_date: formStartDate || null,
        end_date: formEndDate || null,
        started_at: formStartDate || null,
        ends_at: formEndDate || null,
        goal: formGoal.trim() || null,
        status: formStatus,
        is_current: formStatus === 'active',
      };

      setLocalSprints((prev) => {
        const next = formStatus === 'active' ? prev.map((s) => ({ ...s, is_current: false })) : [...prev];
        return [...next, newSprint];
      });
      setSessionAddedNames((prev) => new Set(prev).add(trimmedName));
      setSessionRemovedNames((prev) => {
        if (!prev.has(trimmedName)) return prev;
        const next = new Set(prev);
        next.delete(trimmedName);
        return next;
      });
    }

    resetForm();
  };

  const handleSetActive = (sprintId: string) => {
    justCommittedRef.current = false;
    setLocalSprints((prev) =>
      prev.map((s) => ({
        ...s,
        status: s.id === sprintId ? 'active' : s.status === 'active' ? 'planned' : s.status,
        is_current: s.id === sprintId,
      }))
    );
  };

  const handleSetCompleted = (sprintId: string) => {
    justCommittedRef.current = false;
    setSessionKeepVisibleIds((prev) => new Set(prev).add(sprintId));
    setLocalSprints((prev) =>
      prev.map((s) => (s.id === sprintId ? { ...s, status: 'completed', is_current: false } : s))
    );
  };

  const handleDelete = (sprintId: string) => {
    const target = localSprints.find((s) => s.id === sprintId);
    if (!target) return;

    const assignedCount = items.filter((it) =>
      itemBelongsToSprint(it, [target.name, target.id], target.id)
    ).length;
    if (
      assignedCount > 0 &&
      !window.confirm(
        `Sprint "${target.name}" has ${assignedCount} assigned item(s). Deleting the sprint definition will leave those items in backlog. Continue?`
      )
    ) {
      return;
    }

    justCommittedRef.current = false;
    const removedName = target.name.trim();
    if (removedName) {
      setSessionRemovedNames((prev) => new Set(prev).add(removedName));
      setSessionAddedNames((prev) => {
        if (!prev.has(removedName)) return prev;
        const next = new Set(prev);
        next.delete(removedName);
        return next;
      });
    }
    setLocalSprints((prev) => prev.filter((s) => s.id !== sprintId));
  };

  const effectiveDestinationNames = (() => {
    if (destinationSprintNames !== undefined) {
      const next = new Set(
        destinationSprintNames.map((n) => (typeof n === 'string' ? n.trim() : '')).filter(Boolean)
      );
      for (const removed of sessionRemovedNames) next.delete(removed);
      for (const added of sessionAddedNames) next.add(added);
      return next;
    }
    return new Set(localSprints.map((s) => s.name.trim()).filter(Boolean));
  })();
  const availablePortfolioSprints = portfolioCandidates.filter(
    (ps) => ps?.name && !effectiveDestinationNames.has(ps.name.trim())
  );

  const handleToggleImportSelect = (sprintName: string) => {
    setSelectedImportNames((prev) => {
      const next = new Set(prev);
      if (next.has(sprintName)) {
        next.delete(sprintName);
      } else {
        next.add(sprintName);
      }
      return next;
    });
  };

  const handleInheritSprints = async (candidates: PortfolioSprintCandidate[]) => {
    if (candidates.length === 0 || isInheriting) return;
    setIsInheriting(true);
    setError(null);
    setInheritNotice(null);

    try {
      const inputs: InheritSprintInput[] = candidates.map((c) => ({
        name: c.name,
        start_date: c.start_date || null,
        end_date: c.end_date || null,
        started_at: c.start_date || null,
        ends_at: c.end_date || null,
        status: c.status || 'planned',
        goal: c.goal || null,
      }));

      justCommittedRef.current = false;
      let inheritedDefs: SprintDefinition[];
      if (tenantSlug && projectId) {
        const resp = await fetch('/api/v1/sprints/inherit', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-tenant-slug': tenantSlug,
          },
          credentials: 'include',
          body: JSON.stringify({
            project_id: projectId,
            sprints: inputs,
          }),
        });
        const payload = await resp.json().catch(() => ({}));
        if (!resp.ok || !Array.isArray(payload?.sprints)) {
          throw new Error(payload?.error || 'Failed to inherit portfolio sprints');
        }
        inheritedDefs = payload.sprints.map((rec: any) => ({
          id: rec.id,
          project_id: rec.project_id,
          name: rec.name,
          start_date: rec.started_at ? String(rec.started_at).slice(0, 10) : null,
          end_date: rec.ends_at ? String(rec.ends_at).slice(0, 10) : null,
          started_at: rec.started_at ? String(rec.started_at).slice(0, 10) : null,
          ends_at: rec.ends_at ? String(rec.ends_at).slice(0, 10) : null,
          goal: rec.goal || null,
          status: rec.status,
          is_current: rec.status === 'active',
          is_active: rec.is_active,
        }));
      } else {
        inheritedDefs = candidates.map((c) => ({
          id: crypto.randomUUID ? crypto.randomUUID() : `sprint_${Date.now()}_${c.name}`,
          project_id: projectId || undefined,
          name: c.name,
          start_date: c.start_date || null,
          end_date: c.end_date || null,
          started_at: c.start_date || null,
          ends_at: c.end_date || null,
          goal: c.goal || null,
          status: c.status || 'planned',
          is_current: c.status === 'active',
          is_active: c.status === 'active',
        }));
      }

      // Idempotently merge inherited sprints into localSprints on (project_id, name)
      setLocalSprints((prev) => {
        const next = [...prev];
        for (const def of inheritedDefs) {
          const existingIdx = next.findIndex(
            (s) => s.id === def.id || s.name.trim() === def.name.trim()
          );
          if (existingIdx >= 0) {
            next[existingIdx] = { ...next[existingIdx], ...def };
          } else {
            next.push(def);
          }
        }
        return next;
      });

      setSessionAddedNames((prev) => {
        const next = new Set(prev);
        for (const def of inheritedDefs) {
          if (def.name?.trim()) next.add(def.name.trim());
        }
        return next;
      });
      setSessionRemovedNames((prev) => {
        const next = new Set(prev);
        for (const def of inheritedDefs) {
          if (def.name?.trim()) next.delete(def.name.trim());
        }
        return next;
      });

      setSelectedImportNames((prev) => {
        const next = new Set(prev);
        for (const c of candidates) next.delete(c.name);
        return next;
      });

      setInheritNotice(
        `Inherited ${inheritedDefs.length} sprint${inheritedDefs.length === 1 ? '' : 's'} into project.`
      );
      await onSprintsInherited?.(inheritedDefs);
    } catch (err: any) {
      setError(err?.message || 'Failed to inherit portfolio sprints');
    } finally {
      setIsInheriting(false);
    }
  };

  const handleCommitAll = async () => {
    setIsSaving(true);
    setError(null);
    justCommittedRef.current = true;
    try {
      await onSaveSprints(localSprints);
      onClose();
    } catch (err: any) {
      justCommittedRef.current = false;
      setError(err.message || 'Failed to save sprints to project settings');
    } finally {
      setIsSaving(false);
    }
  };

  // Sort sprints for display
  const sortedLocalSprints = [...localSprints].sort((a, b) => compareSprints(a, b));
  const hiddenCompletedCount = sortedLocalSprints.filter(
    (s) =>
      getEffectiveSprintStatus(s) === 'completed' &&
      s.id !== editingId &&
      !sessionKeepVisibleIds.has(s.id)
  ).length;
  const displayedSprints = effectiveHideCompleted
    ? sortedLocalSprints.filter(
        (s) =>
          getEffectiveSprintStatus(s) !== 'completed' ||
          s.id === editingId ||
          sessionKeepVisibleIds.has(s.id)
      )
    : sortedLocalSprints;

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="manage-sprints-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm animate-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        data-modal-content="true"
        className="bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl max-w-2xl w-full overflow-hidden flex flex-col max-h-[85dvh]"
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-800 flex items-center justify-between bg-slate-950/60">
          <div className="flex items-center space-x-3">
            <div className="p-2 rounded-xl bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
              <Calendar className="w-5 h-5" />
            </div>
            <div>
              <h3 id="manage-sprints-title" className="text-base font-semibold text-white">
                Manage Sprints
              </h3>
              <p className="text-xs text-slate-400">
                Define sprint cycles, dates, goals, and active iterations
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
            title="Close"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content */}
        <div className="p-6 overflow-y-auto overscroll-contain space-y-6 flex-1 custom-scrollbar">
          {error && (
            <div className="p-3 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center space-x-2">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
              <span>{error}</span>
            </div>
          )}

          {inheritNotice && (
            <div
              role="status"
              data-testid="inherit-sprint-success-notice"
              className="p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs flex items-center justify-between gap-2"
            >
              <div className="flex items-center space-x-2">
                <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
                <span>{inheritNotice}</span>
              </div>
              <button
                type="button"
                onClick={() => setInheritNotice(null)}
                className="text-emerald-400 hover:text-white p-0.5"
                aria-label="Dismiss notice"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Add / Edit Form */}
          {(isAdding || editingId) && (
            <div className="p-4 rounded-xl bg-slate-950/80 border border-slate-700/80 space-y-4">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
                  {editingId ? 'Edit Sprint' : 'Create New Sprint'}
                </h4>
                <button
                  type="button"
                  onClick={resetForm}
                  className="text-xs text-slate-400 hover:text-slate-200"
                >
                  Cancel
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-300">
                    Sprint Name <span className="text-rose-400">*</span>
                  </label>
                  <input
                    type="text"
                    value={formName}
                    onChange={(e) => setFormName(e.target.value)}
                    placeholder="e.g. Sprint 2026-Q4"
                    data-testid="sprint-form-name-input"
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-300">Status</label>
                  <select
                    value={formStatus}
                    onChange={(e) => setFormStatus(e.target.value as any)}
                    data-testid="sprint-form-status-select"
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-emerald-500 cursor-pointer"
                  >
                    <option value="completed">Completed</option>
                    <option value="active">Active</option>
                    <option value="planned">Planned</option>
                    <option value="unplanned">Unplanned</option>
                  </select>
                </div>

                <div className="space-y-1 md:col-span-2">
                  <span className="block text-[11px] font-medium text-slate-300">
                    Duration Cadence
                  </span>
                  <div
                    role="group"
                    aria-label="Sprint duration cadence presets"
                    data-testid="sprint-cadence-presets"
                    className="flex flex-wrap items-center gap-1.5"
                  >
                    {SPRINT_CADENCE_OPTIONS.map((opt) => {
                      const isSelected = formCadence === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          aria-pressed={isSelected}
                          onClick={() => handleSelectCadencePreset(opt.value)}
                          data-testid={`sprint-cadence-preset-${opt.value}`}
                          className={`min-h-[32px] px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                            isSelected
                              ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                              : 'bg-slate-900 border-slate-700 text-slate-300 hover:text-white hover:border-slate-600'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-300">Start Date</label>
                  <input
                    type="date"
                    value={formStartDate}
                    onChange={(e) => handleFormStartDateChange(e.target.value)}
                    data-testid="sprint-form-start-date-input"
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-300">End Date</label>
                  <input
                    type="date"
                    value={formEndDate}
                    onChange={(e) => handleFormEndDateChange(e.target.value)}
                    data-testid="sprint-form-end-date-input"
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div className="space-y-1 md:col-span-2">
                  <label className="text-[11px] font-medium text-slate-300">Sprint Goal</label>
                  <textarea
                    rows={2}
                    value={formGoal}
                    onChange={(e) => setFormGoal(e.target.value)}
                    placeholder="Key delivery objective or sprint focus..."
                    data-testid="sprint-form-goal-input"
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500 resize-none"
                  />
                </div>
              </div>

              <div className="flex justify-end space-x-2 pt-2">
                <button
                  type="button"
                  onClick={resetForm}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSaveSprintForm}
                  data-testid="save-sprint-form-btn"
                  className="px-3.5 py-1.5 rounded-lg text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-500 transition-colors flex items-center space-x-1.5 shadow-sm"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{editingId ? 'Update Sprint' : 'Add Sprint'}</span>
                </button>
              </div>
            </div>
          )}

          {/* Sprints List Header & Add Button */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-slate-400">
                Configured Sprints ({localSprints.length})
              </span>
              {(hiddenCompletedCount > 0 ||
                (!effectiveHideCompleted &&
                  sortedLocalSprints.some((s) => getEffectiveSprintStatus(s) === 'completed'))) && (
                <button
                  type="button"
                  onClick={handleToggleHideCompleted}
                  data-testid="manage-sprints-hide-completed-toggle"
                  className={`px-2 py-0.5 rounded-md border text-[11px] font-medium transition-colors flex items-center gap-1 cursor-pointer ${
                    effectiveHideCompleted
                      ? 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                      : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                  }`}
                >
                  {effectiveHideCompleted ? (
                    <>
                      <EyeOff className="w-3 h-3" />
                      <span>{hiddenCompletedCount} completed hidden</span>
                    </>
                  ) : (
                    <>
                      <Eye className="w-3 h-3" />
                      <span>Showing completed</span>
                    </>
                  )}
                </button>
              )}
            </div>
            {!isAdding && !editingId && (
              <div className="flex flex-wrap items-center gap-2">
                {canInheritFromPortfolio && (
                  <button
                    type="button"
                    onClick={() => setIsImportOpen((prev) => !prev)}
                    data-testid="import-portfolio-sprints-btn"
                    className={`min-h-[32px] px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors flex items-center space-x-1.5 ${
                      isImportOpen
                        ? 'text-sky-300 bg-sky-500/20 border-sky-500/40'
                        : 'text-sky-400 bg-sky-500/10 hover:bg-sky-500/20 border-sky-500/30'
                    }`}
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>
                      Import from Portfolio Sprints
                      {availablePortfolioSprints.length > 0 ? ` (${availablePortfolioSprints.length})` : ''}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleStartAdd}
                  data-testid="create-new-sprint-btn"
                  className="min-h-[32px] px-3 py-1.5 rounded-lg text-xs font-medium text-emerald-400 bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 transition-colors flex items-center space-x-1.5"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>New Sprint</span>
                </button>
              </div>
            )}
          </div>

          {/* Import from Portfolio Sprints Panel */}
          {canInheritFromPortfolio && isImportOpen && !isAdding && !editingId && (
            <div
              data-testid="portfolio-sprint-inheritance-panel"
              className="p-4 rounded-xl bg-slate-950/80 border border-sky-500/30 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-sky-300">
                    Import from Portfolio Sprints
                  </h4>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    Instantiate non-completed workspace sprints into this project in one click.
                  </p>
                </div>
                {availablePortfolioSprints.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        if (selectedImportNames.size === availablePortfolioSprints.length) {
                          setSelectedImportNames(new Set());
                        } else {
                          setSelectedImportNames(new Set(availablePortfolioSprints.map((s) => s.name)));
                        }
                      }}
                      className="min-h-[32px] px-2.5 py-1 rounded-lg text-[11px] font-medium text-slate-300 hover:text-white bg-slate-900 border border-slate-700 transition-colors"
                    >
                      {selectedImportNames.size === availablePortfolioSprints.length
                        ? 'Deselect All'
                        : 'Select All'}
                    </button>
                    {selectedImportNames.size > 0 && (
                      <button
                        type="button"
                        disabled={isInheriting}
                        onClick={() =>
                          handleInheritSprints(
                            availablePortfolioSprints.filter((s) => selectedImportNames.has(s.name))
                          )
                        }
                        data-testid="inherit-selected-sprints-btn"
                        className="min-h-[32px] px-3 py-1 rounded-lg text-xs font-medium text-white bg-sky-600 hover:bg-sky-500 transition-colors flex items-center space-x-1.5 disabled:opacity-50"
                      >
                        {isInheriting ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                        <span>Inherit Selected ({selectedImportNames.size})</span>
                      </button>
                    )}
                  </div>
                )}
              </div>

              {isLoadingPortfolio ? (
                <div className="py-4 text-xs text-slate-400 flex items-center justify-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
                  <span>Loading workspace sprints...</span>
                </div>
              ) : availablePortfolioSprints.length === 0 ? (
                <div className="py-4 text-center text-xs text-slate-500 italic border border-dashed border-slate-800 rounded-lg">
                  All active and planned portfolio sprints already exist in this project.
                </div>
              ) : (
                <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                  {availablePortfolioSprints.map((ps) => {
                    const badge = getSprintStatusBadge(ps.status);
                    const dateRange = formatSprintDateRange(ps.start_date, ps.end_date);
                    const isChecked = selectedImportNames.has(ps.name);

                    return (
                      <div
                        key={ps.name}
                        className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-3 rounded-lg bg-slate-900/70 border border-slate-800 hover:border-slate-700 transition-colors"
                      >
                        <div className="flex items-start gap-2.5 min-w-0 flex-1">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => handleToggleImportSelect(ps.name)}
                            aria-label={`Select portfolio sprint ${ps.name}`}
                            className="mt-1 h-4 w-4 rounded border-slate-600 bg-slate-950 text-sky-500 focus:ring-sky-500 cursor-pointer shrink-0"
                          />
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-xs font-semibold text-white truncate">
                                {ps.name}
                              </span>
                              <span
                                className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium border ${badge.bg} ${badge.text} ${badge.border}`}
                              >
                                {badge.shortLabel}
                              </span>
                              <span className="text-[10px] font-mono text-slate-400 px-1.5 py-0.5 rounded bg-slate-950 border border-slate-800">
                                {ps.is_workspace_template
                                  ? 'Workspace'
                                  : ps.source_projects.slice(0, 2).join(', ') +
                                    (ps.source_projects.length > 2
                                      ? ` +${ps.source_projects.length - 2}`
                                      : '')}
                              </span>
                            </div>
                            {dateRange && (
                              <div className="text-[11px] text-slate-400 flex items-center gap-1">
                                <Clock className="w-3 h-3 text-slate-500 shrink-0" />
                                <span>{dateRange}</span>
                              </div>
                            )}
                            {ps.goal && (
                              <p className="text-[11px] text-slate-400 italic line-clamp-1">
                                "{ps.goal}"
                              </p>
                            )}
                          </div>
                        </div>

                        <button
                          type="button"
                          disabled={isInheriting}
                          onClick={() => handleInheritSprints([ps])}
                          data-testid={`inherit-portfolio-sprint-${ps.name}`}
                          className="min-h-[32px] px-2.5 py-1 rounded-lg text-xs font-medium text-sky-300 bg-sky-500/10 hover:bg-sky-500/20 border border-sky-500/30 transition-colors flex items-center space-x-1 shrink-0 self-end sm:self-center disabled:opacity-50"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Inherit</span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Sprints List */}
          {sortedLocalSprints.length === 0 ? (
            <div className="text-center py-8 text-xs text-slate-500 italic border border-dashed border-slate-800 rounded-xl">
              No sprints configured yet. Click "New Sprint" above to define your first iteration cycle.
            </div>
          ) : displayedSprints.length === 0 ? (
            <div
              data-testid="manage-sprints-all-hidden"
              className="text-center py-8 text-xs text-slate-400 border border-dashed border-slate-800 rounded-xl"
            >
              All {hiddenCompletedCount} completed sprint{hiddenCompletedCount === 1 ? '' : 's'} hidden. Click "{hiddenCompletedCount} completed hidden" above to view.
            </div>
          ) : (
            <div className="space-y-2.5">
              {displayedSprints.map((sprint) => {
                const effectiveStatus = getEffectiveSprintStatus(sprint);
                const badge = getSprintStatusBadge(effectiveStatus);
                const { startDate, endDate } = getSprintDateRangeValues(sprint);
                const dateRangeStr = formatSprintDateRange(startDate, endDate);
                const assignedCount = items.filter((it) =>
                  itemBelongsToSprint(it, [sprint.name, sprint.id], sprint.id)
                ).length;

                return (
                  <div
                    key={sprint.id}
                    className="flex flex-col md:flex-row md:items-center justify-between gap-3 p-3.5 rounded-xl bg-slate-950/40 border border-slate-800/80 hover:border-slate-700/80 transition-colors"
                  >
                    <div className="space-y-1.5 min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold text-sm text-white truncate max-w-full">
                          {sprint.name}
                        </span>
                        <span
                          className={`text-[10px] px-2 py-0.5 rounded-full font-medium border whitespace-nowrap shrink-0 ${badge.bg} ${badge.text} ${badge.border}`}
                        >
                          {badge.label}
                        </span>
                        {sprint.is_current && (
                          <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 whitespace-nowrap shrink-0">
                            Current Focus
                          </span>
                        )}
                        <span className="text-[10px] font-mono text-slate-400 px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 whitespace-nowrap shrink-0">
                          {assignedCount} {assignedCount === 1 ? 'item' : 'items'}
                        </span>
                      </div>

                      {dateRangeStr && (
                        <div className="flex items-center space-x-1.5 text-xs text-slate-400">
                          <Clock className="w-3 h-3 text-slate-500 shrink-0" />
                          <span>{dateRangeStr}</span>
                        </div>
                      )}

                      {sprint.goal && (
                        <p className="text-xs text-slate-400 italic line-clamp-2">
                          "{sprint.goal}"
                        </p>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0 self-end md:self-center whitespace-nowrap">
                      {sprint.status !== 'active' && (
                        <button
                          type="button"
                          onClick={() => handleSetActive(sprint.id)}
                          className="px-2 py-1 rounded text-xs font-medium text-emerald-400 hover:bg-emerald-500/10 border border-transparent hover:border-emerald-500/30 transition-colors"
                          title="Make Active Sprint"
                          aria-label={`Set ${sprint.name} Active`}
                        >
                          Set Active
                        </button>
                      )}
                      {sprint.status !== 'completed' && (
                        <button
                          type="button"
                          onClick={() => handleSetCompleted(sprint.id)}
                          className="px-2 py-1 rounded text-xs font-medium text-purple-400 hover:bg-purple-500/10 border border-transparent hover:border-purple-500/30 transition-colors"
                          title="Complete Sprint"
                          aria-label={`Complete ${sprint.name}`}
                        >
                          Complete
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleStartEdit(sprint)}
                        className="p-1.5 rounded text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
                        title="Edit Sprint"
                        aria-label={`Edit ${sprint.name}`}
                      >
                        <Edit2 className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDelete(sprint.id)}
                        className="p-1.5 rounded text-slate-400 hover:text-rose-400 hover:bg-slate-800 transition-colors"
                        title="Delete Sprint"
                        aria-label={`Delete ${sprint.name}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-slate-800 bg-slate-950/60 flex items-center justify-end space-x-2">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-medium text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleCommitAll}
            disabled={isSaving}
            data-testid="save-all-sprints-btn"
            className="px-4 py-2 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-500 rounded-lg transition-colors flex items-center space-x-1.5 shadow-sm disabled:opacity-50"
          >
            {isSaving ? (
              <span>Saving...</span>
            ) : (
              <>
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>Save Sprints</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
