'use client';

import React from 'react';
import { WorkItem, ProjectSettings, SprintDefinition, HierarchyLevel, StatusDefinition } from '@/types/tracker';
import { WorkItemModal, ProjectInfo } from '@/components/WorkItemModal';
import { QuickAddModal, QuickAddPayload } from '@/components/QuickAddModal';
import { ConfirmDeleteModal } from '@/components/ConfirmDeleteModal';
import { CascadeCompletionModal } from '@/components/CascadeCompletionModal';
import { CascadePromptModal } from '@/components/CascadePromptModal';
import { ConfirmArchiveProjectModal } from '@/components/ConfirmArchiveProjectModal';
import { SchemaReconciliationModal } from '@/components/SchemaReconciliationModal';
import { ManageSprintsModal } from '@/components/ManageSprintsModal';
import { GlobalSearchModal } from '@/components/GlobalSearchModal';
import { SchemaDeviation } from '@/lib/schema-deviation';
import { useModalScrollLock } from '@/hooks/useModalScrollLock';
import type { AssistantTriggerContext } from '@/lib/assistant/types';

export interface ProjectModalsProps {
  isReadOnly: boolean;
  isWorkspaceAdmin?: boolean;
  isHydrated?: boolean;
  tenantSlug: string;
  projectSlug: string;
  items: WorkItem[];
  allProjects: ProjectInfo[];
  projectSettings: ProjectSettings;
  modalProjectSettings: ProjectSettings;
  currentUser: { email?: string; full_name?: string } | null;
  workspaceMembers: { user_id: string; full_name: string; email?: string }[];
  // Editing item
  editingItem: WorkItem | null;
  setEditingItem: (item: WorkItem | null) => void;
  handleSaveModalItem: (
    id: string,
    updates: Partial<WorkItem> & { override_guard?: boolean; override_capacity?: boolean }
  ) => Promise<void>;
  handleDeleteItem: (id: string) => Promise<boolean | void>;
  handleModalCreateChildItem: (payload: QuickAddPayload) => Promise<WorkItem | void>;
  fetchData: () => Promise<void>;
  // Quick Add
  isQuickAddOpen: boolean;
  setIsQuickAddOpen: (open: boolean) => void;
  quickAddInitialStatus?: string;
  setQuickAddInitialStatus: (status?: string) => void;
  quickAddInitialSprint?: string;
  setQuickAddInitialSprint: (sprint?: string) => void;
  quickAddParentItem: WorkItem | null;
  setQuickAddParentItem: (item: WorkItem | null) => void;
  handleCreateItem: (payload: QuickAddPayload) => Promise<void>;
  // Delete confirm
  deleteConfirmItem: WorkItem | null;
  setDeleteConfirmItem: (item: WorkItem | null) => void;
  // Cascade
  showCascadeCompletionModal: boolean;
  setShowCascadeCompletionModal: (open: boolean) => void;
  cascadeStatusTarget: { item: WorkItem; newStatus: string } | null;
  setCascadeStatusTarget: (target: { item: WorkItem; newStatus: string } | null) => void;
  cascadeStatusChildren: WorkItem[];
  setCascadeStatusChildren: (children: WorkItem[]) => void;
  handleExecuteCascadeCompletion: () => Promise<void>;
  handleExecuteKeepParentOnly: () => Promise<void>;
  showCascadePromptModal: boolean;
  setShowCascadePromptModal: (open: boolean) => void;
  cascadePromptTarget: { item: WorkItem; newStatus: string } | null;
  setCascadePromptTarget: (target: { item: WorkItem; newStatus: string } | null) => void;
  cascadePromptChildren: WorkItem[];
  setCascadePromptChildren: (children: WorkItem[]) => void;
  handleExecuteCascadePrompt: () => Promise<void>;
  handleExecuteKeepParentOnlyPrompt?: () => Promise<void>;
  cascadePromptType?: 'advance_children_to_in_progress' | 'advance_parent_to_complete';
  // Archive
  isArchiveModalOpen: boolean;
  setIsArchiveModalOpen: (open: boolean) => void;
  currentProject?: { name: string; slug: string };
  handleArchiveProject: () => Promise<void>;
  // Schema Reconciliation
  isReconciliationModalOpen: boolean;
  setIsReconciliationModalOpen: (open: boolean) => void;
  deviations: SchemaDeviation[];
  focusedDeviationId: string | null;
  setFocusedDeviationId: (id: string | null) => void;
  isAllProjects?: boolean;
  selectedSchemaProjectSlug?: string;
  onReconciled?: () => Promise<void> | void;
  handleApplyReconciliation?: (dev: SchemaDeviation, fix: any) => Promise<void>;
  handleBatchReconcile?: (fixes: any[]) => Promise<void>;
  // Manage Sprints
  isManageSprintsOpen: boolean;
  setIsManageSprintsOpen: (open: boolean) => void;
  handleSaveSprints: (sprints: SprintDefinition[]) => Promise<void>;
  availableSprintDefs?: SprintDefinition[];
  editableSprintDefs?: SprintDefinition[];
  hideCompletedSprints?: boolean;
  onToggleHideCompletedSprints?: () => void;
  // Global Search
  isSearchOpen: boolean;
  setIsSearchOpen: (open: boolean) => void;
  // Quick Add helpers
  myDisplayName?: string;
  getHierarchyForProject?: (projectSlug: string) => HierarchyLevel[];
  getStatusesForProject?: (projectSlug: string) => StatusDefinition[];
  // Archive in-flight state
  isArchiving?: boolean;
  onMintRetried?: (updatedItem: WorkItem) => void;
  onAssistWithGemini?: (ctx: AssistantTriggerContext) => void;
}

export function ProjectModals(props: ProjectModalsProps) {
  const {
    isReadOnly,
    isWorkspaceAdmin = false,
    isHydrated = true,
    tenantSlug,
    projectSlug,
    items,
    allProjects,
    projectSettings,
    modalProjectSettings,
    currentUser,
    workspaceMembers,
    editingItem,
    setEditingItem,
    handleSaveModalItem,
    handleDeleteItem,
    handleModalCreateChildItem,
    fetchData,
    isQuickAddOpen,
    setIsQuickAddOpen,
    quickAddInitialStatus,
    setQuickAddInitialStatus,
    quickAddInitialSprint,
    setQuickAddInitialSprint,
    quickAddParentItem,
    setQuickAddParentItem,
    handleCreateItem,
    deleteConfirmItem,
    setDeleteConfirmItem,
    showCascadeCompletionModal,
    setShowCascadeCompletionModal,
    cascadeStatusTarget,
    setCascadeStatusTarget,
    cascadeStatusChildren,
    setCascadeStatusChildren,
    handleExecuteCascadeCompletion,
    handleExecuteKeepParentOnly,
    showCascadePromptModal,
    setShowCascadePromptModal,
    cascadePromptTarget,
    setCascadePromptTarget,
    cascadePromptChildren,
    setCascadePromptChildren,
    handleExecuteCascadePrompt,
    handleExecuteKeepParentOnlyPrompt,
    cascadePromptType,
    isArchiveModalOpen,
    setIsArchiveModalOpen,
    currentProject,
    handleArchiveProject,
    isReconciliationModalOpen,
    setIsReconciliationModalOpen,
    deviations,
    focusedDeviationId,
    setFocusedDeviationId,
    isAllProjects = false,
    selectedSchemaProjectSlug,
    onReconciled,
    handleApplyReconciliation,
    handleBatchReconcile,
    isManageSprintsOpen,
    setIsManageSprintsOpen,
    handleSaveSprints,
    availableSprintDefs,
    editableSprintDefs,
    hideCompletedSprints,
    onToggleHideCompletedSprints,
    isSearchOpen,
    setIsSearchOpen,
    myDisplayName,
    getHierarchyForProject,
    getStatusesForProject,
    isArchiving = false,
    onMintRetried,
    onAssistWithGemini,
  } = props;

  const isAnyModalOpen = Boolean(
    editingItem ||
    isQuickAddOpen ||
    deleteConfirmItem ||
    showCascadeCompletionModal ||
    showCascadePromptModal ||
    isArchiveModalOpen ||
    isReconciliationModalOpen ||
    isManageSprintsOpen ||
    isSearchOpen
  );

  useModalScrollLock(isAnyModalOpen);

  return (
    <>
      {/* Work Item Detail / Edit Modal */}
      <WorkItemModal
        item={editingItem}
        isOpen={!!editingItem}
        onClose={() => setEditingItem(null)}
        onSave={handleSaveModalItem}
        onDelete={handleDeleteItem}
        projectSettings={modalProjectSettings}
        allItems={items}
        currentUser={currentUser ?? undefined}
        workspaceMembers={workspaceMembers}
        tenantSlug={tenantSlug}
        isReadOnly={isReadOnly}
        isWorkspaceAdmin={isWorkspaceAdmin}
        isHydrated={isHydrated}
        isAllProjects={isAllProjects}
        projects={allProjects}
        onSelectItem={(it) => setEditingItem(it)}
        onCreateChildItem={handleModalCreateChildItem}
        onRefresh={fetchData}
        availableSprintDefs={availableSprintDefs}
        hideCompletedSprints={hideCompletedSprints}
        onToggleHideCompletedSprints={onToggleHideCompletedSprints}
        onMintRetried={onMintRetried}
        onAssistWithGemini={onAssistWithGemini}
      />

      {!isReadOnly && (
        <QuickAddModal
          isOpen={isQuickAddOpen}
          onClose={() => setIsQuickAddOpen(false)}
          onSubmit={handleCreateItem}
          currentProjectSlug={projectSlug}
          isAllProjects={isAllProjects}
          allProjects={allProjects}
          hierarchy={projectSettings.hierarchy || []}
          statuses={projectSettings.statuses || []}
          workspaceMembers={workspaceMembers}
          myDisplayName={myDisplayName}
          getHierarchyForProject={getHierarchyForProject}
          getStatusesForProject={getStatusesForProject}
        />
      )}

      {/* Delete Item Confirmation Modal */}
      {deleteConfirmItem && (
        <ConfirmDeleteModal
          isOpen={!isReadOnly && !!deleteConfirmItem}
          itemTitle={deleteConfirmItem?.title || ''}
          itemRef={deleteConfirmItem?.external_ref_id}
          onClose={() => setDeleteConfirmItem(null)}
          onConfirm={async () => {
            const id = deleteConfirmItem.id;
            setDeleteConfirmItem(null);
            await handleDeleteItem(id);
          }}
        />
      )}

      {/* Cascade Completion Modal */}
      <CascadeCompletionModal
        isOpen={!isReadOnly && showCascadeCompletionModal && !!cascadeStatusTarget}
        parentItem={cascadeStatusTarget?.item || null}
        targetStatus={cascadeStatusTarget?.newStatus || ''}
        unfinishedChildren={cascadeStatusChildren}
        onCancel={() => {
          setShowCascadeCompletionModal(false);
          setCascadeStatusTarget(null);
          setCascadeStatusChildren([]);
        }}
        onCompleteAllChildren={handleExecuteCascadeCompletion}
        onCompleteParentAnyway={handleExecuteKeepParentOnly}
      />

      {/* Cascade Prompt Modal */}
      <CascadePromptModal
        isOpen={!isReadOnly && showCascadePromptModal && !!cascadePromptTarget}
        type={cascadePromptType || 'advance_children_to_in_progress'}
        targetItem={cascadePromptTarget?.item || null}
        relatedItems={cascadePromptChildren}
        onCancel={() => {
          setShowCascadePromptModal(false);
          setCascadePromptTarget(null);
          setCascadePromptChildren([]);
        }}
        onConfirm={handleExecuteCascadePrompt}
        onDecline={() => {
          if (handleExecuteKeepParentOnlyPrompt) {
            handleExecuteKeepParentOnlyPrompt();
          } else {
            setShowCascadePromptModal(false);
            setCascadePromptTarget(null);
            setCascadePromptChildren([]);
          }
        }}
      />

      {/* Confirm Archive Project Modal */}
      <ConfirmArchiveProjectModal
        isOpen={!isReadOnly && isArchiveModalOpen}
        projectName={currentProject?.name || projectSlug}
        projectSlug={projectSlug}
        onClose={() => setIsArchiveModalOpen(false)}
        onConfirm={handleArchiveProject}
        isArchiving={isArchiving}
      />

      {/* Schema Reconciliation Modal */}
      <SchemaReconciliationModal
        isOpen={!isReadOnly && isReconciliationModalOpen}
        onClose={() => {
          setIsReconciliationModalOpen(false);
          setFocusedDeviationId(null);
        }}
        deviations={deviations}
        projectSettings={projectSettings}
        projectIdOrSlug={isAllProjects ? selectedSchemaProjectSlug || allProjects[0]?.slug : projectSlug}
        tenantSlug={tenantSlug}
        allProjects={allProjects}
        isPortfolio={isAllProjects}
        focusDeviationId={focusedDeviationId}
        onReconciled={async () => {
          if (onReconciled) {
            await onReconciled();
          } else {
            await fetchData();
          }
        }}
      />

      {/* Standalone Sprint Definitions Modal */}
      {/* Standalone Sprint Definitions Modal */}
      {(() => {
        const currentProjObj = !isAllProjects
          ? allProjects.find((p) => p.slug === projectSlug)
          : undefined;
        const currentProjId = currentProjObj?.id || null;
        const destinationSprintNames =
          !isAllProjects && currentProjId
            ? Array.from(
                new Set(
                  [
                    ...(projectSettings.sprint_settings?.sprints || [])
                      .filter((s: any) => s && (s.project_id === undefined || s.project_id === currentProjId))
                      .map((s: any) => s?.name),
                    ...(currentProjObj?.settings?.sprint_settings?.sprints || [])
                      .filter((s: any) => s && (s.project_id === undefined || s.project_id === currentProjId))
                      .map((s: any) => s?.name),
                    ...(availableSprintDefs || [])
                      .filter(
                        (s: any) =>
                          s?.project_id === currentProjId &&
                          !String(s?.id || '').startsWith('legacy')
                      )
                      .map((s: any) => s?.name),
                  ]
                    .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
                    .map((n) => n.trim())
                )
              )
            : undefined;

        return (
          <ManageSprintsModal
            isOpen={!isReadOnly && isManageSprintsOpen}
            onClose={() => setIsManageSprintsOpen(false)}
            sprints={editableSprintDefs || availableSprintDefs || projectSettings.sprint_settings?.sprints || []}
            onSaveSprints={handleSaveSprints}
            items={items}
            hideCompletedSprints={hideCompletedSprints}
            onToggleHideCompletedSprints={onToggleHideCompletedSprints}
            tenantSlug={tenantSlug}
            projectId={currentProjId}
            isAllProjects={isAllProjects}
            destinationSprintNames={destinationSprintNames}
            onSprintsInherited={async () => {
              await fetchData();
            }}
            defaultSprintCadence={
              projectSettings.default_sprint_cadence ||
              projectSettings.sprint_settings?.default_sprint_cadence ||
              null
            }
          />
        );
      })()}

      {/* Global Search Pop-Open Modal */}
      <GlobalSearchModal
        isOpen={isSearchOpen}
        onClose={() => setIsSearchOpen(false)}
        items={items}
        onSelectItem={(item) => setEditingItem(item)}
        projectSettings={projectSettings}
      />
    </>
  );
}
