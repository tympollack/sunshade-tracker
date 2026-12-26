'use client';

import { useState, useEffect, useMemo, useRef } from 'react';
import { WorkItem, ProjectSettings, HierarchyLevel, SprintDefinition, CustomFieldDefinition, normalizeCustomFields } from '@/types/tracker';
import { isItemImmutableDueToCompletedSprint } from '@/lib/sprint-utils';
import { getHierarchyLevelColor } from '@/lib/hierarchy-colors';
import { normalizeAssignee } from '@/lib/assignee-utils';
import { ParsedItemMutationError, toItemMutationError } from '@/lib/item-mutation-error';

export interface UseWorkItemFormProps {
  item: WorkItem | null;
  isOpen: boolean;
  projectSettings: ProjectSettings;
  allItems: WorkItem[];
  currentUser?: { full_name?: string; email?: string };
  workspaceMembers?: { full_name: string; email?: string }[];
  tenantSlug?: string;
  isReadOnly?: boolean;
  isHydrated?: boolean;
  isAllProjects?: boolean;
  projects?: Array<{ id: string; slug: string; name: string; settings?: ProjectSettings }>;
  onSave: (
    id: string,
    updates: Partial<WorkItem> & { override_guard?: boolean; override_capacity?: boolean }
  ) => Promise<void> | void;
  onClose: () => void;
  availableSprintDefs?: SprintDefinition[];
}

export function useWorkItemForm({
  item,
  isOpen,
  projectSettings,
  allItems,
  currentUser,
  workspaceMembers = [],
  tenantSlug,
  isReadOnly = false,
  isHydrated = true,
  isAllProjects = false,
  projects = [],
  onSave,
  onClose,
  availableSprintDefs = [],
}: UseWorkItemFormProps) {
  const [title, setTitle] = useState(item?.title || '');
  const [description, setDescription] = useState(item?.description || '');
  const [status, setStatus] = useState(item?.status || projectSettings.statuses[0]?.id || 'backlog');
  const [itemType, setItemType] = useState(item?.item_type || projectSettings.hierarchy[0]?.type || 'task');
  const [parentId, setParentId] = useState(item?.parent_id || '');
  const [assignee, setAssignee] = useState(item?.assignee || '');
  const [externalRef, setExternalRef] = useState(item?.external_ref_id || '');
  const [selectedProjectId, setSelectedProjectId] = useState(item?.project_id || '');

  const [metadata, setMetadata] = useState<Record<string, any>>(item?.metadata ? { ...item.metadata } : {});
  const [metaDrafts, setMetaDrafts] = useState<Record<string, string>>({});
  const [metaErrors, setMetaErrors] = useState<Record<string, string | null>>({});
  const [newMetaKey, setNewMetaKey] = useState('');
  const [newMetaVal, setNewMetaVal] = useState('');
  const [showAddMeta, setShowAddMeta] = useState(false);

  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveErrorDetails, setSaveErrorDetails] = useState<ParsedItemMutationError | null>(null);
  const lastFailedUpdatesRef = useRef<
    (Partial<WorkItem> & { override_guard?: boolean; override_capacity?: boolean }) | null
  >(null);
  const lastFailedDraftFingerprintRef = useRef<string | null>(null);

  const currentDraftFingerprint = useMemo(
    () =>
      JSON.stringify({
        itemId: item?.id || null,
        title,
        description,
        status,
        itemType,
        parentId,
        assignee,
        externalRef,
        selectedProjectId,
        metadata,
        metaDrafts,
      }),
    [
      item?.id,
      title,
      description,
      status,
      itemType,
      parentId,
      assignee,
      externalRef,
      selectedProjectId,
      metadata,
      metaDrafts,
    ]
  );
  const currentDraftFingerprintRef = useRef(currentDraftFingerprint);
  currentDraftFingerprintRef.current = currentDraftFingerprint;

  useEffect(() => {
    if (
      lastFailedUpdatesRef.current &&
      lastFailedDraftFingerprintRef.current !== null &&
      currentDraftFingerprint !== lastFailedDraftFingerprintRef.current
    ) {
      lastFailedUpdatesRef.current = null;
      lastFailedDraftFingerprintRef.current = null;
      setSaveError(null);
      setSaveErrorDetails(null);
    }
  }, [currentDraftFingerprint]);

  // Dynamic project settings resolution
  const effectiveProjectSettings = useMemo(() => {
    if (!selectedProjectId) return projectSettings;
    const matched = projects.find((p) => p.id === selectedProjectId || p.slug === selectedProjectId);
    if (matched?.settings && matched.settings.hierarchy?.length && matched.settings.statuses?.length) {
      return matched.settings;
    }
    return projectSettings;
  }, [selectedProjectId, projects, projectSettings]);

  const fieldDefMap = useMemo(() => {
    const map = new Map<string, CustomFieldDefinition>();
    normalizeCustomFields(effectiveProjectSettings.custom_fields).forEach((f) => {
      if (f.key) map.set(f.key, f);
    });
    (effectiveProjectSettings.custom_metadata_fields || []).forEach((f) => {
      if (f.key && !map.has(f.key)) {
        map.set(f.key, {
          key: f.key,
          label: f.label,
          type: (f.type as any) || 'string',
          options: f.options,
          unit: f.unit,
          placeholder: f.placeholder,
          description: f.description,
        });
      }
    });
    return map;
  }, [effectiveProjectSettings]);

  // Keep itemType and status aligned with effectiveProjectSettings
  useEffect(() => {
    if (!effectiveProjectSettings) return;
    if (itemType && effectiveProjectSettings.hierarchy?.length) {
      const isTypeValid = effectiveProjectSettings.hierarchy.some((h) => h.type === itemType);
      if (!isTypeValid) {
        setItemType(effectiveProjectSettings.hierarchy[0]?.type || 'task');
      }
    }
    if (status && effectiveProjectSettings.statuses?.length) {
      const isStatusValid = effectiveProjectSettings.statuses.some((s) => s.id === status);
      if (!isStatusValid) {
        setStatus(effectiveProjectSettings.statuses[0]?.id || 'backlog');
      }
    }
  }, [selectedProjectId, effectiveProjectSettings]);

  const isSprintLocked =
    isHydrated && item
      ? isItemImmutableDueToCompletedSprint(item, effectiveProjectSettings, availableSprintDefs)
      : false;
  const isLocked = isHydrated ? (isSprintLocked || isReadOnly) : false;

  // Sync form state when item changes
  useEffect(() => {
    if (item) {
      setTitle(item.title || '');
      setDescription(item.description || '');
      setStatus(item.status || projectSettings.statuses[0]?.id || 'backlog');
      setItemType(item.item_type || projectSettings.hierarchy[0]?.type || 'task');
      setParentId(item.parent_id || '');
      setAssignee(item.assignee || '');
      setExternalRef(item.external_ref_id || '');
      setSelectedProjectId(item.project_id || '');
      const rawMeta = item.metadata ? { ...item.metadata } : {};
      normalizeCustomFields(projectSettings.custom_fields).forEach((f) => {
        if (f.default !== undefined && !(f.key in rawMeta)) {
          rawMeta[f.key] = f.default;
        }
      });
      setMetadata(rawMeta);
      const drafts: Record<string, string> = {};
      Object.entries(rawMeta).forEach(([k, v]) => {
        drafts[k] = typeof v === 'object' && v !== null ? JSON.stringify(v, null, 2) : String(v ?? '');
      });
      setMetaDrafts(drafts);
      setMetaErrors({});
      setShowAddMeta(false);
      setSaveError(null);
      setSaveErrorDetails(null);
      lastFailedUpdatesRef.current = null;
      lastFailedDraftFingerprintRef.current = null;
      isDescriptionTouchedRef.current = false;
      deletedMetaKeysRef.current.clear();
    }
  }, [item, projectSettings]);

  const isDescriptionTouchedRef = useRef(false);
  const deletedMetaKeysRef = useRef<Set<string>>(new Set());
  const hydratingPromiseRef = useRef<{ itemId: string; promise: Promise<WorkItem | null> } | null>(null);
  const hydratedItemRef = useRef<{ itemId: string; item: WorkItem } | null>(null);
  const [isHydratingDetail, setIsHydratingDetail] = useState(false);
  const [hydrationError, setHydrationError] = useState<string | null>(null);

  const handleSetDescription = (val: string | ((prev: string) => string)) => {
    isDescriptionTouchedRef.current = true;
    setDescription(val);
  };

  // On-demand full detail hydration from GET /api/v1/items/[id] (TASK-TRK-THIN-ITEM-PROJECTION)
  useEffect(() => {
    if (!item?.id || !isOpen) {
      hydratingPromiseRef.current = null;
      hydratedItemRef.current = null;
      setIsHydratingDetail(false);
      setHydrationError(null);
      return;
    }

    // Clear previous item's hydrated reference immediately if switching open items
    if (hydratedItemRef.current?.itemId !== item.id) {
      hydratedItemRef.current = null;
    }
    if (hydratingPromiseRef.current?.itemId !== item.id) {
      hydratingPromiseRef.current = null;
    }

    let isCancelled = false;
    setIsHydratingDetail(true);
    setHydrationError(null);
    const targetItemId = item.id;
    const endpoint = `/api/v1/items/${encodeURIComponent(targetItemId)}`;

    const promise = fetch(endpoint, {
      headers: tenantSlug ? { 'x-tenant-slug': tenantSlug } : {},
    })
      .then((res) => {
        if (!res.ok) throw new Error(`Failed to load item details (${res.status})`);
        return res.json();
      })
      .then((data) => {
        if (isCancelled || !data?.item) return null;
        const fullItem: WorkItem = data.item;
        hydratedItemRef.current = { itemId: targetItemId, item: fullItem };

        if (!isDescriptionTouchedRef.current && fullItem.description !== undefined && fullItem.description !== null) {
          setDescription(fullItem.description || '');
        }

        if (fullItem.metadata) {
          setMetadata((prev) => {
            const nextMeta = { ...fullItem.metadata, ...prev };
            for (const k of deletedMetaKeysRef.current) {
              delete nextMeta[k];
            }
            return nextMeta;
          });

          setMetaDrafts((prev) => {
            const drafts = { ...prev };
            Object.entries(fullItem.metadata).forEach(([k, v]) => {
              if (!deletedMetaKeysRef.current.has(k) && (!(k in drafts) || !drafts[k])) {
                drafts[k] = typeof v === 'object' && v !== null ? JSON.stringify(v, null, 2) : String(v ?? '');
              }
            });
            return drafts;
          });
        }
        return fullItem;
      })
      .catch((err) => {
        if (!isCancelled) {
          setHydrationError(err?.message || 'Failed to load full item details');
        }
        return null;
      })
      .finally(() => {
        if (!isCancelled) {
          setIsHydratingDetail(false);
        }
      });

    hydratingPromiseRef.current = { itemId: targetItemId, promise };

    return () => {
      isCancelled = true;
    };
  }, [item?.id, isOpen, tenantSlug]);

  const [projectCandidateItems, setProjectCandidateItems] = useState<WorkItem[]>([]);
  const [isLoadingParents, setIsLoadingParents] = useState(false);

  // Dynamic parent options when reassigning project
  useEffect(() => {
    if (!item) return;
    const targetProjId = selectedProjectId || item.project_id;
    if (!targetProjId) return;

    const knownMatching = allItems.filter((i) => i.project_id === targetProjId);
    if (parentId && targetProjId !== item.project_id) {
      const parentMatches = knownMatching.some((i) => i.id === parentId);
      if (!parentMatches) {
        setParentId('');
      }
    }

    if (targetProjId === item.project_id) {
      setProjectCandidateItems(allItems.filter((i) => i.project_id === item.project_id));
      setIsLoadingParents(false);
      return;
    }

    if (knownMatching.length > 0) {
      setProjectCandidateItems(knownMatching);
    }

    let isCancelled = false;
    setIsLoadingParents(true);
    fetch(`/api/v1/items?project_id=${targetProjId}`, {
      headers: tenantSlug ? { 'x-tenant-slug': tenantSlug } : {},
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!isCancelled && data?.items) {
          setProjectCandidateItems(data.items);
          if (parentId && !data.items.some((it: WorkItem) => it.id === parentId)) {
            setParentId('');
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!isCancelled) setIsLoadingParents(false);
      });

    return () => {
      isCancelled = true;
    };
  }, [selectedProjectId, item?.id, item?.project_id, allItems, tenantSlug]);

  const currentHierarchyConfig = effectiveProjectSettings.hierarchy.find((h) => h.type === itemType);
  const allowedParentTypes = currentHierarchyConfig?.allowed_parents || [];
  const targetProjId = selectedProjectId || item?.project_id;
  const parentPool =
    projectCandidateItems.length > 0
      ? projectCandidateItems
      : allItems.filter((other) => other.project_id === targetProjId);

  const eligibleParents = parentPool.filter(
    (other) =>
      other.id !== item?.id &&
      other.project_id === targetProjId &&
      allowedParentTypes.includes(other.item_type)
  );

  const canonicalUserHandle = currentUser?.full_name || (currentUser?.email ? currentUser.email.split('@')[0] : '');
  const myDisplayName = canonicalUserHandle ? `${canonicalUserHandle} (You)` : 'You';

  const memberNames = Array.from(
    new Set([
      ...workspaceMembers.map((m) => normalizeAssignee(m.full_name)).filter(Boolean),
      ...allItems.map((i) => normalizeAssignee(i.assignee)).filter(Boolean),
    ])
  ).filter((name): name is string => Boolean(name && name !== canonicalUserHandle));

  const levelColor = getHierarchyLevelColor(itemType, effectiveProjectSettings.hierarchy);

  const handleSave = async () => {
    if (isLocked) {
      setSaveError(`This item was completed in closed sprint "${item?.metadata?.sprint}" and is immutable.`);
      return;
    }
    if (!title.trim() || !item) return;

    if (isAllProjects && projects.length > 0) {
      if (!selectedProjectId || !projects.some((p) => p.id === selectedProjectId || p.slug === selectedProjectId)) {
        setSaveError('Please select a target project.');
        return;
      }
    }

    const hasErrors = Object.values(metaErrors).some(Boolean);
    if (hasErrors) {
      setSaveError('Please correct invalid metadata values before saving.');
      return;
    }

    const configuredFields = normalizeCustomFields(effectiveProjectSettings.custom_fields);
    for (const f of configuredFields) {
      if (f.required) {
        const val = metadata[f.key];
        if (val === undefined || val === null || val === '') {
          setSaveError(`${f.label || f.key} is required.`);
          return;
        }
      }
    }

    setIsSaving(true);
    setSaveError(null);
    setSaveErrorDetails(null);
    lastFailedUpdatesRef.current = null;
    lastFailedDraftFingerprintRef.current = null;
    try {
      // 1. Verify and await detail hydration for THIS specific item to prevent cross-item copy or destructive save
      let fullItem: WorkItem | null =
        hydratedItemRef.current?.itemId === item.id ? hydratedItemRef.current.item : null;

      if (!fullItem && hydratingPromiseRef.current?.itemId === item.id) {
        try {
          fullItem = await hydratingPromiseRef.current.promise;
        } catch {
          // Handled by safety guard below
        }
      }

      // If the provided item already contains a full description (i.e. not a thin projection where description is undefined),
      // treat the provided item as our baseline if remote hydration was not needed or unavailable.
      const isThinItem = Boolean(item.id && item.description === undefined);
      if (!fullItem && !isThinItem) {
        fullItem = item;
      }

      // 2. Reject save if hydration failed or error occurred on a thin item to prevent destructive overwrite
      if (isThinItem && (hydrationError || !fullItem)) {
        setIsSaving(false);
        setSaveError(
          hydrationError || 'Could not load complete item details. Please check your connection and retry.'
        );
        return;
      }

      // 3. Merge metadata preserving untouched hidden keys, but strictly honouring explicitly deleted keys
      const mergedMetadata = {
        ...(fullItem?.metadata || {}),
        ...metadata,
      };
      for (const removedKey of deletedMetaKeysRef.current) {
        if (removedKey === 'agent_prompt') {
          mergedMetadata[removedKey] = null;
        } else {
          delete mergedMetadata[removedKey];
        }
      }

      // 4. Resolve description: if touched and cleared, send null; if untouched and empty, keep fullItem description
      let finalDescription: string | null = null;
      if (isDescriptionTouchedRef.current) {
        finalDescription = description.trim() || null;
      } else {
        finalDescription = description.trim() || fullItem?.description || null;
      }

      const updates: Partial<WorkItem> & { override_guard?: boolean; override_capacity?: boolean } = {
        title: title.trim(),
        description: finalDescription,
        status,
        item_type: itemType,
        parent_id: parentId || null,
        assignee: normalizeAssignee(assignee),
        external_ref_id: externalRef.trim() || null,
        metadata: mergedMetadata,
      };
      if (selectedProjectId) {
        const matchedProj = projects.find((p) => p.id === selectedProjectId || p.slug === selectedProjectId);
        if (matchedProj) {
          updates.project_id = matchedProj.id;
        }
      }
      const failedDraftFingerprint = currentDraftFingerprintRef.current;
      lastFailedUpdatesRef.current = updates;
      lastFailedDraftFingerprintRef.current = failedDraftFingerprint;
      await onSave(item.id, updates);
      lastFailedUpdatesRef.current = null;
      lastFailedDraftFingerprintRef.current = null;
      onClose();
    } catch (err: any) {
      const parsed = toItemMutationError(err, 'Failed to save changes');
      setSaveError(parsed.error);
      setSaveErrorDetails(parsed);
    } finally {
      setIsSaving(false);
    }
  };

  const handleRetryWithGuardOverride = async () => {
    if (
      isLocked ||
      !item ||
      !lastFailedUpdatesRef.current ||
      lastFailedDraftFingerprintRef.current !== currentDraftFingerprintRef.current ||
      Object.values(metaErrors).some(Boolean) ||
      isSaving
    ) {
      return;
    }
    setIsSaving(true);
    setSaveError(null);
    setSaveErrorDetails(null);
    try {
      await onSave(item.id, {
        ...lastFailedUpdatesRef.current,
        override_guard: true,
      });
      lastFailedUpdatesRef.current = null;
      lastFailedDraftFingerprintRef.current = null;
      onClose();
    } catch (err: any) {
      const parsed = toItemMutationError(err, 'Failed to save changes');
      setSaveError(parsed.error);
      setSaveErrorDetails(parsed);
    } finally {
      setIsSaving(false);
    }
  };

  const shouldLockEstimates =
    projectSettings?.sprint_metrics?.lock_estimates_in_active_sprint ??
    projectSettings?.metric_rules?.lock_estimates_in_active_sprint ??
    projectSettings?.sprint_settings?.metric_rules?.lock_estimates_in_active_sprint ??
    true;

  const itemSprint = item?.metadata?.sprint || item?.metadata?.sprint_id;
  const sprints = projectSettings?.sprint_settings?.sprints || [];
  const activeSprintDef = sprints.find(
    (s: any) =>
      (s.id === itemSprint || s.name === itemSprint) &&
      (s.status === 'active' || s.is_active || s.is_current)
  );
  const isItemInActiveSprint = Boolean(activeSprintDef);

  const handleAddMetaField = () => {
    const key = newMetaKey.trim();
    if (!key) return;

    const lowerKey = key.toLowerCase();
    if (isHydrated && shouldLockEstimates && isItemInActiveSprint && (lowerKey === 'story_points' || lowerKey === 'points')) {
      setSaveError('Estimates locked: cannot add or modify story points while item is assigned to an active sprint.');
      return;
    }

    const def = fieldDefMap.get(key);
    let parsedVal: any = newMetaVal.trim();
    if (def?.type === 'number') {
      parsedVal = parsedVal === '' ? null : Number(parsedVal);
    } else if (def?.type === 'boolean') {
      parsedVal = parsedVal === 'true';
    } else if (parsedVal === 'true') parsedVal = true;
    else if (parsedVal === 'false') parsedVal = false;
    else if (parsedVal === 'null') parsedVal = null;
    else if (!isNaN(Number(parsedVal)) && parsedVal !== '') parsedVal = Number(parsedVal);
    else if (
      (parsedVal.startsWith('{') && parsedVal.endsWith('}')) ||
      (parsedVal.startsWith('[') && parsedVal.endsWith(']'))
    ) {
      try {
        parsedVal = JSON.parse(parsedVal);
      } catch {
        // preserve as string
      }
    }

    deletedMetaKeysRef.current.delete(key);
    setMetadata((prev) => ({ ...prev, [key]: parsedVal }));
    setMetaDrafts((prev) => ({
      ...prev,
      [key]:
        typeof parsedVal === 'object' && parsedVal !== null
          ? JSON.stringify(parsedVal, null, 2)
          : String(parsedVal ?? ''),
    }));
    setMetaErrors((prev) => ({ ...prev, [key]: null }));
    setNewMetaKey('');
    setNewMetaVal('');
    setShowAddMeta(false);
  };

  const handleUpdateMetaField = (key: string, rawText: string) => {
    deletedMetaKeysRef.current.delete(key);
    setMetaDrafts((prev) => ({ ...prev, [key]: rawText }));

    const def = fieldDefMap.get(key);
    const targetType = def?.type;
    const currentVal = metadata[key];
    const isOriginalObject = typeof currentVal === 'object' && currentVal !== null;
    const looksLikeJson = rawText.trim().startsWith('{') || rawText.trim().startsWith('[');

    if (targetType === 'number' || typeof currentVal === 'number') {
      const trimmed = rawText.trim();
      if (trimmed === '') {
        setMetadata((prev) => ({ ...prev, [key]: null }));
        setMetaErrors((prev) => ({ ...prev, [key]: null }));
      } else {
        const num = Number(trimmed);
        if (isNaN(num)) {
          setMetaErrors((prev) => ({ ...prev, [key]: 'Must be a valid number' }));
        } else {
          setMetadata((prev) => ({ ...prev, [key]: num }));
          setMetaErrors((prev) => ({ ...prev, [key]: null }));
        }
      }
      return;
    }

    if (targetType === 'boolean' || typeof currentVal === 'boolean') {
      const trimmed = rawText.trim();
      if (trimmed === '' || trimmed === 'null') {
        setMetadata((prev) => ({ ...prev, [key]: null }));
        setMetaErrors((prev) => ({ ...prev, [key]: null }));
      } else {
        setMetadata((prev) => ({ ...prev, [key]: trimmed === 'true' }));
        setMetaErrors((prev) => ({ ...prev, [key]: null }));
      }
      return;
    }

    if (targetType === 'date') {
      const trimmed = rawText.trim();
      setMetadata((prev) => ({ ...prev, [key]: trimmed || null }));
      setMetaErrors((prev) => ({ ...prev, [key]: null }));
      return;
    }

    if (targetType === 'enum') {
      const trimmed = rawText.trim();
      setMetadata((prev) => ({ ...prev, [key]: trimmed || null }));
      setMetaErrors((prev) => ({ ...prev, [key]: null }));
      return;
    }

    if (isOriginalObject || looksLikeJson) {
      try {
        const parsed = JSON.parse(rawText);
        setMetadata((prev) => ({ ...prev, [key]: parsed }));
        setMetaErrors((prev) => ({ ...prev, [key]: null }));
      } catch {
        setMetaErrors((prev) => ({ ...prev, [key]: 'Invalid JSON format' }));
      }
      return;
    }

    if (currentVal === null) {
      const trimmed = rawText.trim();
      if (trimmed === '') {
        setMetadata((prev) => ({ ...prev, [key]: null }));
        setMetaErrors((prev) => ({ ...prev, [key]: null }));
        return;
      }
      if (rawText === 'true' || rawText === 'false') {
        setMetadata((prev) => ({ ...prev, [key]: rawText === 'true' }));
        setMetaErrors((prev) => ({ ...prev, [key]: null }));
        return;
      }
      setMetadata((prev) => ({ ...prev, [key]: rawText }));
      setMetaErrors((prev) => ({ ...prev, [key]: null }));
      return;
    }

    // Default string
    setMetadata((prev) => ({ ...prev, [key]: rawText }));
    setMetaErrors((prev) => ({ ...prev, [key]: null }));
  };

  const handleRemoveMetaField = (key: string) => {
    deletedMetaKeysRef.current.add(key);
    setMetadata((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setMetaDrafts((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setMetaErrors((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  return {
    title,
    setTitle,
    description,
    setDescription: handleSetDescription,
    status,
    setStatus,
    itemType,
    setItemType,
    parentId,
    setParentId,
    assignee,
    setAssignee,
    externalRef,
    setExternalRef,
    selectedProjectId,
    setSelectedProjectId,
    metadata,
    metaDrafts,
    metaErrors,
    newMetaKey,
    setNewMetaKey,
    newMetaVal,
    setNewMetaVal,
    showAddMeta,
    setShowAddMeta,
    isSaving,
    saveError,
    setSaveError,
    saveErrorDetails,
    dismissSaveError: () => {
      setSaveError(null);
      setSaveErrorDetails(null);
      lastFailedUpdatesRef.current = null;
      lastFailedDraftFingerprintRef.current = null;
    },
    handleRetryWithGuardOverride,
    handleRetryWithCapacityOverride: handleRetryWithGuardOverride,
    effectiveProjectSettings,
    allowedParentTypes,
    eligibleParents,
    isLoadingParents,
    myDisplayName,
    canonicalUserHandle,
    memberNames,
    levelColor,
    isLocked,
    isSprintLocked,
    isHydratingDetail,
    hydrationError,
    handleSave,
    handleAddMetaField,
    handleUpdateMetaField,
    handleRemoveMetaField,
  };
}
