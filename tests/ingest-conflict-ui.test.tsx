import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  IngestConflictBanner,
  IngestConflictChip,
  getIngestConflicts,
  isApplicableIngestConflictField,
} from '@/components/work-items/IngestConflictBanner';
import { WorkItemInspectorDrawer } from '@/components/drawer/WorkItemInspectorDrawer';
import { KanbanCard } from '@/components/board/KanbanCard';
import { TreeNodeCard } from '@/components/tree/TreeNodeCard';
import type { WorkItem, WorkItemNode } from '@/types/tracker';

const conflictItem: WorkItem = {
  id: 'item-conflict-1',
  tenant_id: 't-1',
  project_id: 'p-1',
  external_ref_id: 'STORY-CONFLICT-1',
  item_type: 'story',
  status: 'in_review',
  title: 'Conflicting Story',
  description: 'Has live progress and ingest conflicts',
  order_index: 1000,
  assignee: 'alice',
  parent_id: 'epic-old',
  metadata: {
    story_points: 5,
    ingest_conflicts: [
      {
        external_ref_id: 'STORY-CONFLICT-1',
        field: 'status',
        existing_value: 'in_review',
        incoming_value: 'not_started',
        resolution: 'preserved_existing',
        reason: 'STALE_STATUS_REGRESSION',
      },
      {
        external_ref_id: 'STORY-CONFLICT-1',
        field: 'assignee',
        existing_value: 'alice',
        incoming_value: 'bob',
        resolution: 'preserved_existing',
        reason: 'ASSIGNEE_OVERRIDE_BLOCKED',
      },
    ],
  },
  created_at: '2026-10-01T00:00:00Z',
  updated_at: '2026-10-02T00:00:00Z',
};

describe('Ingest Conflict UI (TASK-TRK-INGEST-CONFLICT-BADGE-UI)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('extracts valid conflict entries safely', () => {
    expect(getIngestConflicts(null)).toEqual([]);
    expect(getIngestConflicts({ ingest_conflicts: [] })).toEqual([]);
    expect(getIngestConflicts({ ingest_conflicts: 'invalid' })).toEqual([]);
    expect(getIngestConflicts(conflictItem.metadata)).toHaveLength(2);
  });

  it('renders IngestConflictChip only when count > 0', () => {
    const { container, rerender } = render(<IngestConflictChip count={0} />);
    expect(container.firstChild).toBeNull();

    rerender(<IngestConflictChip count={1} />);
    expect(screen.getByTestId('ingest-conflict-chip')).toHaveTextContent('Ingest Conflict');

    rerender(<IngestConflictChip count={2} />);
    expect(screen.getByTestId('ingest-conflict-chip')).toHaveTextContent('Ingest Conflict (2)');
  });

  it('renders current vs incoming values and hides resolution buttons in read-only mode', () => {
    render(
      <IngestConflictBanner
        metadata={conflictItem.metadata}
        isReadOnly={true}
        onKeepCurrent={vi.fn()}
        onApplyIncoming={vi.fn()}
      />
    );

    expect(screen.getByTestId('ingest-conflict-current-status')).toHaveTextContent('in_review');
    expect(screen.getByTestId('ingest-conflict-incoming-status')).toHaveTextContent('not_started');
    expect(screen.getByTestId('ingest-conflict-current-assignee')).toHaveTextContent('alice');
    expect(screen.getByTestId('ingest-conflict-incoming-assignee')).toHaveTextContent('bob');
    expect(screen.queryByTestId('ingest-conflict-keep-status')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ingest-conflict-apply-status')).not.toBeInTheDocument();
  });

  it('displays header chip and resolves conflicts via Keep Current and Apply Incoming in WorkItemInspectorDrawer', async () => {
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    render(
      <WorkItemInspectorDrawer
        item={conflictItem}
        isOpen={true}
        onClose={vi.fn()}
        onUpdateItem={onUpdate}
        tenantSlug="sunshade"
      />
    );

    expect(screen.getByTestId('inspector-header-ingest-conflict-chip')).toHaveTextContent(
      'Ingest Conflict (2)'
    );
    expect(screen.getByTestId('inspector-ingest-conflict-banner')).toBeInTheDocument();

    // 1. Keep Current on status -> clears status conflict, preserves assignee conflict
    await act(async () => {
      fireEvent.click(screen.getByTestId('ingest-conflict-keep-status'));
    });
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const firstPayload = onUpdate.mock.calls[0][1];
    expect(firstPayload.status).toBeUndefined();
    expect(firstPayload.metadata.ingest_conflicts).toHaveLength(1);
    expect(firstPayload.metadata.ingest_conflicts[0].field).toBe('assignee');
    expect(screen.queryByTestId('ingest-conflict-entry-status')).not.toBeInTheDocument();
    expect(screen.getByTestId('ingest-conflict-entry-assignee')).toBeInTheDocument();

    // 2. Apply Incoming on assignee -> applies bob and removes ingest_conflicts completely
    await act(async () => {
      fireEvent.click(screen.getByTestId('ingest-conflict-apply-assignee'));
    });
    expect(onUpdate).toHaveBeenCalledTimes(2);
    const secondPayload = onUpdate.mock.calls[1][1];
    expect(secondPayload.assignee).toBe('bob');
    expect(secondPayload.metadata.ingest_conflicts).toBeUndefined();
    expect(screen.queryByTestId('inspector-ingest-conflict-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('inspector-header-ingest-conflict-chip')).not.toBeInTheDocument();
  });

  it('shows an error without clearing the conflict when applying an unresolved parent_ref_id', async () => {
    const onUpdate = vi.fn();
    const itemWithUnresolvedParent: WorkItem = {
      ...conflictItem,
      metadata: {
        ingest_conflicts: [
          {
            external_ref_id: 'STORY-CONFLICT-1',
            field: 'parent_ref_id',
            existing_value: 'EPIC-OLD',
            incoming_value: 'EPIC-MISSING',
            incoming_parent_id: null,
            resolution: 'preserved_existing',
            reason: 'PARENT_REPARENT_BLOCKED',
          },
        ],
      },
    };

    render(
      <WorkItemInspectorDrawer
        item={itemWithUnresolvedParent}
        allItems={[itemWithUnresolvedParent]}
        isOpen={true}
        onClose={vi.fn()}
        onUpdateItem={onUpdate}
        tenantSlug="sunshade"
      />
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('ingest-conflict-apply-parent_ref_id'));
    });

    expect(onUpdate).not.toHaveBeenCalled();
    expect(screen.getByTestId('ingest-conflict-error')).toHaveTextContent('EPIC-MISSING');
    expect(screen.getByTestId('ingest-conflict-entry-parent_ref_id')).toBeInTheDocument();
  });

  it('renders subtle conflict badge on KanbanCard without blocking drag-and-drop', () => {
    render(
      <KanbanCard
        item={conflictItem}
        itemHierarchy={[{ type: 'story', label: 'Story', level: 2, allowed_parents: [] }]}
        onDragStart={vi.fn()}
        onEditItem={vi.fn()}
      />
    );

    const card = screen.getByTestId(`kanban-card-${conflictItem.id}`);
    expect(card).toHaveAttribute('draggable', 'true');
    expect(screen.getByTestId(`card-ingest-conflict-badge-${conflictItem.id}`)).toBeInTheDocument();
  });

  it('renders clickable Ingest Conflict chip on TreeNodeCard', () => {
    const onEditItem = vi.fn();
    const treeNode: WorkItemNode = {
      ...conflictItem,
      depth: 0,
      children: [],
    };

    render(
      <TreeNodeCard
        item={treeNode}
        nodeIsImmutable={false}
        isBeingDragged={false}
        dropPosition={null}
        sanitizedTitle={treeNode.title}
        isDescExpanded={false}
        setIsDescExpanded={vi.fn()}
        validChildTypes={[]}
        isCreatingChild={false}
        setIsCreatingChild={vi.fn()}
        setChildError={vi.fn()}
        onDragOver={vi.fn()}
        onDragLeave={vi.fn()}
        onDrop={vi.fn()}
        onEditItem={onEditItem}
      />
    );

    const chip = screen.getByTestId(`tree-ingest-conflict-chip-${treeNode.id}`);
    expect(chip).toBeInTheDocument();
    fireEvent.click(chip);
    expect(onEditItem).toHaveBeenCalledWith(treeNode);
  });

  it('PR-247 SEC_0001: hides Apply Incoming for protected policy or arbitrary metadata fields', () => {
    expect(isApplicableIngestConflictField('status')).toBe(true);
    expect(isApplicableIngestConflictField('assignee')).toBe(true);
    expect(isApplicableIngestConflictField('parent_ref_id')).toBe(true);
    expect(isApplicableIngestConflictField('metadata.story_points')).toBe(true);
    expect(isApplicableIngestConflictField('metadata.points')).toBe(true);
    expect(isApplicableIngestConflictField('metadata.estimate')).toBe(true);
    expect(isApplicableIngestConflictField('metadata.ai_credits', 'ai_credits')).toBe(true);
    expect(isApplicableIngestConflictField('metadata.verified_merge')).toBe(false);
    expect(isApplicableIngestConflictField('metadata.mint_authorized')).toBe(false);
    expect(isApplicableIngestConflictField('metadata.active_lease')).toBe(false);
    expect(isApplicableIngestConflictField('metadata.arbitrary_injected')).toBe(false);

    render(
      <IngestConflictBanner
        metadata={{
          ingest_conflicts: [
            {
              external_ref_id: 'S-1',
              field: 'metadata.verified_merge',
              existing_value: false,
              incoming_value: true,
              resolution: 'preserved_existing',
              reason: 'STORY_POINTS_CHANGE_ON_ACTIVE_ITEM',
            },
          ],
        }}
        onKeepCurrent={vi.fn()}
        onApplyIncoming={vi.fn()}
      />
    );

    expect(screen.getByTestId('ingest-conflict-keep-metadata.verified_merge')).toBeInTheDocument();
    expect(screen.queryByTestId('ingest-conflict-apply-metadata.verified_merge')).not.toBeInTheDocument();
  });
});
