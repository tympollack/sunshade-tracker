'use client';

import { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { WorkItem, ProjectSettings, AuditLogEntry, SprintDefinition } from '@/types/tracker';
import { ConfirmDeleteModal } from '@/components/ConfirmDeleteModal';
import { AssociatedItemsTab } from '@/components/modal/tabs/AssociatedItemsTab';
import { ActivityLogTab } from '@/components/modal/tabs/ActivityLogTab';
import { ItemDetailsTab } from '@/components/modal/tabs/ItemDetailsTab';
import { WorkItemModalHeader } from '@/components/modal/WorkItemModalHeader';
import { WorkItemModalFooter } from '@/components/modal/WorkItemModalFooter';
import { useWorkItemForm } from '@/hooks/useWorkItemForm';
import { QuickAddPayload } from '@/components/QuickAddModal';
import { extractGitHubMetadata } from '@/lib/github-metadata';
import { useModalScrollLock } from '@/hooks/useModalScrollLock';
import { WorkItemComments } from '@/components/WorkItemComments';
import { getCommentCount } from '@/app/actions/commentActions';
import { MintAttestationBanner } from '@/components/work-items/MintAttestationBanner';
import { VotarySentimentCard } from '@/components/votary/VotarySentimentCard';
import { resolveVotaryLinkage } from '@/lib/services/votaryService';
import {
  IngestConflictBanner,
  getIngestConflicts,
  isApplicableIngestConflictField,
} from '@/components/work-items/IngestConflictBanner';
import { getWorkMetricConfig, type IngestConflictEntry } from '@/types/tracker';
import type { AssistantTriggerContext } from '@/lib/assistant/types';
import { isItemCompletedInSettings } from '@/lib/sprint-utils';

export interface ProjectInfo {
  id: string;
  slug: string;
  name: string;
  settings?: ProjectSettings;
}

export interface WorkItemModalProps {
  item: WorkItem | null;
  isOpen: boolean;
  onClose: () => void;
  onSave: (
    id: string,
    updates: Partial<WorkItem> & { override_guard?: boolean; override_capacity?: boolean }
  ) => Promise<void> | void;
  onDelete: (id: string) => Promise<boolean | void> | boolean | void;
  projectSettings: ProjectSettings;
  allItems: WorkItem[];
  currentUser?: { full_name?: string; email?: string };
  workspaceMembers?: { full_name: string; email?: string }[];
  tenantSlug?: string;
  isReadOnly?: boolean;
  isWorkspaceAdmin?: boolean;
  isHydrated?: boolean;
  isAllProjects?: boolean;
  projects?: ProjectInfo[];
  onSelectItem?: (item: WorkItem) => void;
  onCreateChildItem?: (payload: QuickAddPayload) => Promise<WorkItem | void>;
  onRefresh?: () => Promise<void> | void;
  initialTab?: 'details' | 'associated' | 'children' | 'comments' | 'activity';
  availableSprintDefs?: SprintDefinition[];
  hideCompletedSprints?: boolean;
  onToggleHideCompletedSprints?: () => void;
  onMintRetried?: (updatedItem: WorkItem) => void;
  onAssistWithGemini?: (ctx: AssistantTriggerContext) => void;
}

export function WorkItemModal(props: WorkItemModalProps) {
  const {
    item,
    isOpen,
    onClose,
    onDelete,
    allItems = [],
    workspaceMembers = [],
    tenantSlug,
    isReadOnly = false,
    isWorkspaceAdmin = false,
    isHydrated = true,
    isAllProjects = false,
    projects = [],
    onSelectItem,
    onCreateChildItem,
    onRefresh,
    initialTab = 'details',
    availableSprintDefs = [],
    hideCompletedSprints,
    onToggleHideCompletedSprints,
  } = props;

  const [activeTab, setActiveTab] = useState<'details' | 'associated' | 'children' | 'comments' | 'activity'>(initialTab);
  const [showConfirmDelete, setShowConfirmDelete] = useState(false);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [isLoadingLogs, setIsLoadingLogs] = useState(false);
  const [commentsCount, setCommentsCount] = useState(0);
  const lastFetchedItemIdRef = useRef<string | null>(null);
  const commentCountReqVersionRef = useRef(0);

  // Background scroll lock and outside-hover isolation (TRK-18)
  useModalScrollLock(Boolean(isOpen && item));

  const form = useWorkItemForm({
    item,
    isOpen,
    projectSettings: props.projectSettings,
    allItems,
    currentUser: props.currentUser,
    workspaceMembers,
    tenantSlug,
    isReadOnly,
    isHydrated,
    isAllProjects,
    projects,
    onSave: props.onSave,
    onClose,
    availableSprintDefs,
  });

  const fetchAuditLogs = async (itemId: string) => {
    lastFetchedItemIdRef.current = itemId;
    setIsLoadingLogs(true);
    try {
      const res = await fetch(`/api/v1/audit-logs?item_id=${itemId}`, {
        headers: tenantSlug ? { 'x-tenant-slug': tenantSlug } : {},
      });
      if (res.ok) {
        const data = await res.json();
        if (lastFetchedItemIdRef.current === itemId) {
          setAuditLogs(data.audit_logs || []);
        }
      }
    } catch {
      // Graceful ignore
    } finally {
      if (lastFetchedItemIdRef.current === itemId) {
        setIsLoadingLogs(false);
      }
    }
  };

  const fetchCommentCount = async (itemId: string) => {
    const version = ++commentCountReqVersionRef.current;
    try {
      const res = await getCommentCount(itemId);
      if (res.success && typeof res.count === 'number') {
        if (lastFetchedItemIdRef.current === itemId && commentCountReqVersionRef.current === version) {
          setCommentsCount(res.count);
        }
      }
    } catch {
      // Graceful ignore
    }
  };

  useEffect(() => {
    if (item?.id) {
      setActiveTab(initialTab);
      commentCountReqVersionRef.current++;
      setCommentsCount(0);
      fetchAuditLogs(item.id);
      fetchCommentCount(item.id);
    } else {
      commentCountReqVersionRef.current++;
      setAuditLogs([]);
      setCommentsCount(0);
    }
  }, [item?.id, initialTab]);

  // Handle ESC and Cmd+Enter shortcuts
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (!isOpen || showConfirmDelete || e.defaultPrevented) return;
      if (e.key === 'Escape') {
        onClose();
      } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        form.handleSave();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, showConfirmDelete, form.handleSave, onClose]);

  if (!isOpen || !item) return null;

  const childItems = allItems.filter((it) => it.parent_id === item.id);
  const isAssociatedTab = activeTab === 'associated' || activeTab === 'children';
  const projectGithubRepo = form.effectiveProjectSettings?.github_repo || form.effectiveProjectSettings?.github_repository;
  const { prUrl, commitHash, repo, owner } = extractGitHubMetadata(form.metadata, projectGithubRepo);

  const handleDelete = async () => {
    try {
      const deleted = await onDelete(item.id);
      if (deleted !== false) {
        onClose();
      }
    } finally {
      setShowConfirmDelete(false);
    }
  };

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-in fade-in duration-200"
      onWheel={(e) => {
        if (e.target === e.currentTarget) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      data-testid="work-item-modal-backdrop"
    >
      <div
        data-modal-content="true"
        className="w-full max-w-2xl bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl flex flex-col max-h-[85dvh] overflow-hidden"
      >
        <WorkItemModalHeader
          item={item}
          itemType={form.itemType}
          levelColor={form.levelColor}
          isLocked={form.isLocked}
          isReadOnly={isReadOnly}
          activeTab={activeTab}
          onTabChange={setActiveTab}
          childCount={childItems.length}
          auditLogsCount={auditLogs.length}
          commentsCount={commentsCount}
          metadata={form.metadata}
          tenantSlug={tenantSlug}
          projectSettings={form.effectiveProjectSettings}
          onClose={onClose}
          onRequestDelete={() => setShowConfirmDelete(true)}
          onRefreshAuditLogs={fetchAuditLogs}
          onAssistWithGemini={props.onAssistWithGemini}
        />

        <div className="p-6 space-y-5 overflow-y-auto overscroll-contain custom-scrollbar flex-1 min-h-0">
          {isAssociatedTab ? (
            <AssociatedItemsTab
              item={item}
              allItems={allItems}
              projectSettings={form.effectiveProjectSettings}
              workspaceMembers={workspaceMembers}
              isReadOnly={isReadOnly}
              tenantSlug={tenantSlug}
              onSelectItem={onSelectItem}
              onCreateChildItem={onCreateChildItem}
              onRefresh={onRefresh}
            />
          ) : activeTab === 'activity' ? (
            <ActivityLogTab
              itemId={item.id}
              auditLogs={auditLogs}
              isLoadingLogs={isLoadingLogs}
              effectiveProjectSettings={form.effectiveProjectSettings}
              onRefreshLogs={fetchAuditLogs}
            />
          ) : activeTab === 'comments' ? (
            <WorkItemComments
              itemId={item.id}
              currentUser={props.currentUser}
              isReadOnly={isReadOnly || form.isLocked}
              onCommentCountChange={(count) => {
                commentCountReqVersionRef.current++;
                if (lastFetchedItemIdRef.current === item.id) {
                  setCommentsCount(count);
                }
              }}
            />
          ) : (
            <div className="space-y-4">
              <IngestConflictBanner
                metadata={form.metadata}
                metricFieldKey={getWorkMetricConfig(form.effectiveProjectSettings).field_key}
                isReadOnly={isReadOnly || form.isLocked}
                onKeepCurrent={(conflict: IngestConflictEntry) => {
                  const remaining = getIngestConflicts(form.metadata).filter(
                    (c) => c.field !== conflict.field
                  );
                  if (remaining.length > 0) {
                    form.handleUpdateMetaField('ingest_conflicts', JSON.stringify(remaining));
                  } else {
                    form.handleRemoveMetaField('ingest_conflicts');
                  }
                }}
                onApplyIncoming={(conflict: IngestConflictEntry) => {
                  const metricKey = getWorkMetricConfig(form.effectiveProjectSettings).field_key;
                  if (!isApplicableIngestConflictField(conflict.field, metricKey)) {
                    return `Refusing to apply untrusted or protected field "${conflict.field}".`;
                  }
                  if (conflict.field === 'status') {
                    const nextStatus = String(conflict.incoming_value ?? '');
                    if (!nextStatus) return 'Incoming status value is empty and cannot be applied.';
                    form.setStatus(nextStatus);
                  } else if (conflict.field === 'assignee') {
                    form.setAssignee(
                      conflict.incoming_value === null || conflict.incoming_value === undefined
                        ? ''
                        : String(conflict.incoming_value)
                    );
                  } else if (conflict.field === 'parent_ref_id') {
                    if (conflict.incoming_value === null || conflict.incoming_value === undefined) {
                      form.setParentId('');
                    } else if (
                      typeof conflict.incoming_parent_id === 'string' &&
                      conflict.incoming_parent_id.trim()
                    ) {
                      form.setParentId(conflict.incoming_parent_id.trim());
                    } else {
                      const refKey = String(conflict.incoming_value).trim();
                      const match = allItems.find(
                        (candidate) =>
                          candidate.project_id === item.project_id &&
                          candidate.external_ref_id === refKey
                      );
                      if (!match) {
                        return `Cannot apply parent '${refKey}': parent item not found in project.`;
                      }
                      form.setParentId(match.id);
                    }
                  } else if (conflict.field.startsWith('metadata.')) {
                    const metaKey = conflict.field.slice('metadata.'.length);
                    if (metaKey) {
                      form.handleUpdateMetaField(
                        metaKey,
                        conflict.incoming_value === null || conflict.incoming_value === undefined
                          ? ''
                          : typeof conflict.incoming_value === 'object'
                          ? JSON.stringify(conflict.incoming_value)
                          : String(conflict.incoming_value)
                      );
                    }
                  }
                  const remaining = getIngestConflicts(form.metadata).filter(
                    (c) => c.field !== conflict.field
                  );
                  if (remaining.length > 0) {
                    form.handleUpdateMetaField('ingest_conflicts', JSON.stringify(remaining));
                  } else {
                    form.handleRemoveMetaField('ingest_conflicts');
                  }
                }}
                testId="modal-ingest-conflict-banner"
              />
              <MintAttestationBanner
                item={item}
                metadata={form.metadata}
                tenantSlug={tenantSlug}
                isReadOnly={isReadOnly || form.isLocked}
                isCompleted={isItemCompletedInSettings(form.status, form.effectiveProjectSettings)}
                onMintRetried={(updatedItem) => {
                  if (updatedItem?.metadata) {
                    if (updatedItem.metadata.mint_status !== undefined) {
                      form.handleUpdateMetaField('mint_status', updatedItem.metadata.mint_status);
                    }
                    if (updatedItem.metadata.mint_authorized !== undefined) {
                      form.handleUpdateMetaField('mint_authorized', updatedItem.metadata.mint_authorized);
                    }
                    if (updatedItem.metadata.mint_authorized_at !== undefined) {
                      form.handleUpdateMetaField('mint_authorized_at', updatedItem.metadata.mint_authorized_at);
                    }
                    if (updatedItem.metadata.mint_attempted_at !== undefined) {
                      form.handleUpdateMetaField(
                        'mint_attempted_at',
                        updatedItem.metadata.mint_attempted_at
                      );
                    }
                    if (!updatedItem.metadata.mint_error) {
                      form.handleRemoveMetaField('mint_error');
                    } else {
                      form.handleUpdateMetaField('mint_error', updatedItem.metadata.mint_error);
                    }
                  }
                  props.onMintRetried?.(updatedItem);
                }}
              />
              {(() => {
                const linkage = resolveVotaryLinkage(form.metadata);
                if (!linkage.pollId && !linkage.patchworkPortId) return null;
                return (
                  <VotarySentimentCard
                    tenantSlug={tenantSlug}
                    itemId={item.id}
                    pollId={linkage.pollId}
                    patchworkPortId={linkage.patchworkPortId}
                  />
                );
              })()}
              <ItemDetailsTab
                item={item}
              title={form.title}
              onTitleChange={form.setTitle}
              description={form.description}
              onDescriptionChange={form.setDescription}
              status={form.status}
              onStatusChange={form.setStatus}
              itemType={form.itemType}
              onItemTypeChange={form.setItemType}
              parentId={form.parentId}
              onParentIdChange={form.setParentId}
              assignee={form.assignee}
              onAssigneeChange={form.setAssignee}
              externalRef={form.externalRef}
              onExternalRefChange={form.setExternalRef}
              selectedProjectId={form.selectedProjectId}
              onSelectedProjectIdChange={form.setSelectedProjectId}
              projects={projects}
              effectiveProjectSettings={form.effectiveProjectSettings}
              allowedParentTypes={form.allowedParentTypes}
              eligibleParents={form.eligibleParents}
              isLoadingParents={form.isLoadingParents}
              myDisplayName={form.myDisplayName}
              canonicalUserHandle={form.canonicalUserHandle}
              memberNames={form.memberNames}
              isAllProjects={isAllProjects}
              metadata={form.metadata}
              metaDrafts={form.metaDrafts}
              metaErrors={form.metaErrors}
              onUpdateMetaField={form.handleUpdateMetaField}
              onRemoveMetaField={form.handleRemoveMetaField}
              showAddMeta={form.showAddMeta}
              onToggleAddMeta={() => form.setShowAddMeta(!form.showAddMeta)}
              newMetaKey={form.newMetaKey}
              onNewMetaKeyChange={form.setNewMetaKey}
              newMetaVal={form.newMetaVal}
              onNewMetaValChange={form.setNewMetaVal}
              onAddMetaField={form.handleAddMetaField}
              isLocked={form.isLocked}
              isReadOnly={isReadOnly}
              isWorkspaceAdmin={isWorkspaceAdmin}
              saveError={form.saveError}
              saveErrorDetails={form.saveErrorDetails}
              onDismissSaveError={form.dismissSaveError}
              onOverrideGuard={form.handleRetryWithGuardOverride}
              isOverridingGuard={form.isSaving}
              modalPrUrl={prUrl}
              modalCommitHash={commitHash}
              modalRepo={repo}
              modalOwner={owner}
              availableSprintDefs={availableSprintDefs}
              hideCompletedSprints={hideCompletedSprints}
              onToggleHideCompletedSprints={onToggleHideCompletedSprints}
            />
            </div>
          )}
        </div>

        <WorkItemModalFooter
          item={item}
          activeTab={activeTab}
          isSaving={form.isSaving}
          isLocked={form.isLocked}
          canSave={Boolean(form.title.trim())}
          onClose={onClose}
          onSave={form.handleSave}
          onSwitchToDetails={() => setActiveTab('details')}
        />
      </div>

      {item && (
        <ConfirmDeleteModal
          isOpen={showConfirmDelete}
          itemTitle={item.title}
          itemRef={item.external_ref_id}
          onClose={() => setShowConfirmDelete(false)}
          onConfirm={handleDelete}
        />
      )}
    </div>,
    document.body
  );
}
