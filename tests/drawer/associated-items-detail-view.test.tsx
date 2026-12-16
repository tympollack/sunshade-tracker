import React from 'react';
import { render, screen, fireEvent, act, within, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WorkItemInspectorDrawer } from '@/components/drawer/WorkItemInspectorDrawer';
import { AssociatedItemsSection } from '@/components/drawer/AssociatedItemsSection';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';
import { WorkItem, ProjectSettings } from '@/types/tracker';

vi.mock('@/app/actions/commentActions', () => ({
  getItemComments: vi.fn().mockResolvedValue({ success: true, data: [] }),
  addComment: vi.fn().mockResolvedValue({ success: true, data: null }),
  deleteComment: vi.fn().mockResolvedValue({ success: true }),
  getCommentCount: vi.fn().mockResolvedValue({ success: true, count: 0 }),
}));

const sampleSettings: ProjectSettings = {
  schema_version: '1.0',
  hierarchy: [
    { type: 'epic', label: 'Epic', level: 1, allowed_parents: [] },
    { type: 'story', label: 'Story', level: 2, allowed_parents: ['epic'] },
    { type: 'task', label: 'Task', level: 3, allowed_parents: ['story'] },
    { type: 'subtask', label: 'Subtask', level: 4, allowed_parents: ['task'] },
  ],
  statuses: [
    { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
    { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
    { id: 'completed', label: 'Completed', color: '#22c55e', order: 3, is_completed: true },
  ],
  custom_fields: [],
  custom_metadata_fields: [
    { key: 'priority', label: 'Priority', type: 'enum', options: ['High', 'Medium', 'Low'] },
  ],
};

const epicItem: WorkItem = {
  id: 'epic-1',
  tenant_id: 't-1',
  project_id: 'p-1',
  parent_id: null,
  external_ref_id: 'EPIC-01',
  item_type: 'epic',
  status: 'in_progress',
  title: 'Platform Modernization',
  description: 'Top level initiative',
  order_index: 500,
  metadata: { sprint: 'Sprint 2026-Q4', priority: 'High' },
  created_at: '2026-10-01T10:00:00Z',
  updated_at: '2026-10-02T12:00:00Z',
};

const storyItem: WorkItem = {
  id: 'story-1',
  tenant_id: 't-1',
  project_id: 'p-1',
  parent_id: 'epic-1',
  external_ref_id: 'STORY-01',
  item_type: 'story',
  status: 'in_progress',
  title: 'Expandable RHN Inspector',
  description: 'Build **split layout** with `associated` tasks.',
  order_index: 1000,
  assignee: 'Tymz',
  metadata: {
    sprint: 'Sprint 2026-Q4',
    story_points: 8,
    priority: 'High',
    acceptance_criteria: ['Split view at >= 680px', 'Inline child task creation'],
    linked_items: ['task-linked-1'],
  },
  created_at: '2026-10-03T10:00:00Z',
  updated_at: '2026-10-04T15:30:00Z',
};

const childTask1: WorkItem = {
  id: 'task-1',
  tenant_id: 't-1',
  project_id: 'p-1',
  parent_id: 'story-1',
  external_ref_id: 'TASK-01',
  item_type: 'task',
  status: 'completed',
  title: 'Add Drag Resize Splitter',
  description: 'Drag handle on left edge',
  order_index: 1100,
  metadata: { sprint: 'Sprint 2026-Q4', story_points: 3 },
  created_at: '2026-10-03T11:00:00Z',
  updated_at: '2026-10-03T12:00:00Z',
};

const childTask2: WorkItem = {
  id: 'task-2',
  tenant_id: 't-1',
  project_id: 'p-1',
  parent_id: 'story-1',
  external_ref_id: 'TASK-02',
  item_type: 'task',
  status: 'in_progress',
  title: 'Render Associated Tasks View',
  description: 'Render child tasks inline',
  order_index: 1200,
  metadata: { sprint: 'Sprint 2026-Q4', story_points: 5 },
  created_at: '2026-10-03T11:30:00Z',
  updated_at: '2026-10-03T12:30:00Z',
};

const linkedTask: WorkItem = {
  id: 'task-linked-1',
  tenant_id: 't-1',
  project_id: 'p-1',
  parent_id: null,
  external_ref_id: 'TASK-LINK-99',
  item_type: 'task',
  status: 'not_started',
  title: 'Upstream Design Token Audit',
  order_index: 2000,
  metadata: { story_points: 2 },
  created_at: '2026-10-01T09:00:00Z',
  updated_at: '2026-10-01T09:00:00Z',
};

const allItems: WorkItem[] = [epicItem, storyItem, childTask1, childTask2, linkedTask];

describe('FEAT-TRK-RHN-ASSOCIATED-TASKS-DETAIL-VIEW', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  describe('AssociatedItemsSection Component', () => {
    it('renders child tasks, rollup summary, linked items, and supports inline status updates', async () => {
      const onInspect = vi.fn();
      const onUpdateChildStatus = vi.fn().mockResolvedValue(undefined);

      render(
        <AssociatedItemsSection
          item={storyItem}
          allItems={allItems}
          projectSettings={sampleSettings}
          availableStatuses={sampleSettings.statuses}
          onInspectItem={onInspect}
          onUpdateChildStatus={onUpdateChildStatus}
        />
      );

      // Rollup summary: 1 of 2 tasks complete, 3 + 5 = 8 pts rollup
      expect(screen.getByTestId('associated-tasks-rollup')).toHaveTextContent(
        '1 / 2 tasks complete · 8 pts rollup'
      );

      // Child task rows
      const row1 = screen.getByTestId('associated-child-row-task-1');
      const row2 = screen.getByTestId('associated-child-row-task-2');
      expect(within(row1).getByText('TASK-01')).toBeInTheDocument();
      expect(within(row1).getByText('Add Drag Resize Splitter')).toBeInTheDocument();
      expect(within(row1).getByTestId('child-points-badge-task-1')).toHaveTextContent('3 pts');

      expect(within(row2).getByText('TASK-02')).toBeInTheDocument();
      expect(within(row2).getByTestId('child-points-badge-task-2')).toHaveTextContent('5 pts');

      // Linked item subsection
      expect(screen.getByTestId('linked-items-subsection')).toBeInTheDocument();
      expect(screen.getByTestId('associated-linked-row-task-linked-1')).toBeInTheDocument();

      // Click child title to inspect
      fireEvent.click(screen.getByTestId('inspect-child-btn-task-2'));
      expect(onInspect).toHaveBeenCalledWith(childTask2);

      // Inline status selector change
      const statusSelect = screen.getByTestId('child-status-select-task-2');
      await act(async () => {
        fireEvent.change(statusSelect, { target: { value: 'completed' } });
      });
      expect(onUpdateChildStatus).toHaveBeenCalledWith('task-2', 'completed');
    });

    it('creates a new child task via inline + Add Child Task form', async () => {
      const onCreateChildTask = vi.fn().mockResolvedValue(undefined);

      render(
        <AssociatedItemsSection
          item={storyItem}
          allItems={allItems}
          projectSettings={sampleSettings}
          availableStatuses={sampleSettings.statuses}
          onCreateChildTask={onCreateChildTask}
        />
      );

      fireEvent.click(screen.getByTestId('add-child-task-toggle'));
      const input = screen.getByTestId('inline-add-child-input');
      fireEvent.change(input, { target: { value: 'Write E2E Verification' } });

      await act(async () => {
        fireEvent.submit(screen.getByTestId('inline-add-child-form'));
      });

      expect(onCreateChildTask).toHaveBeenCalledWith(
        expect.objectContaining({
          project_id: 'p-1',
          parent_id: 'story-1',
          title: 'Write E2E Verification',
          item_type: 'task',
          status: 'not_started',
          metadata: { sprint: 'Sprint 2026-Q4' },
        })
      );
    });
  });

  describe('Two-Column Expanded Layout & Navigation History in WorkItemInspectorDrawer', () => {
    it('renders two-column split layout when expanded with metadata sidebar, timestamps, markdown preview, and activity/comments', async () => {
      Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1440 });

      render(
        <WorkspaceShell
          centerPane={<div>Board</div>}
          isRightOpen={true}
          rightPane={
            <WorkItemInspectorDrawer
              item={storyItem}
              isOpen={true}
              onClose={vi.fn()}
              onUpdateItem={vi.fn()}
              projectSettings={sampleSettings}
              availableStatuses={sampleSettings.statuses}
              availableSprints={['Sprint 2026-Q4']}
              availableAssignees={['Tymz']}
              allItems={allItems}
              tenantSlug="pym-energy"
            />
          }
        />
      );

      const dockedRhn = screen.getByTestId('workspace-rhn-docked');
      const dockedScope = within(dockedRhn);

      // Initially compact layout
      expect(dockedScope.getByTestId('inspector-compact-layout')).toBeInTheDocument();
      expect(dockedScope.queryByTestId('inspector-split-layout')).not.toBeInTheDocument();

      // Click one-click expand
      await act(async () => {
        fireEvent.click(dockedScope.getByTestId('inspector-expand-toggle'));
      });

      // Now two-column split layout is active
      expect(dockedScope.getByTestId('inspector-split-layout')).toBeInTheDocument();
      const mainCol = dockedScope.getByTestId('inspector-main-column');
      const sidebar = dockedScope.getByTestId('inspector-metadata-sidebar');
      expect(mainCol).toBeInTheDocument();
      expect(sidebar).toBeInTheDocument();

      // Left main column contains parent breadcrumb, title, description/AC, associated tasks, activity/comments
      expect(within(mainCol).getByTestId('inspector-parent-breadcrumb')).toHaveTextContent('EPIC-01');
      expect(within(mainCol).getByLabelText('Work Item Title')).toHaveValue('Expandable RHN Inspector');
      expect(within(mainCol).getByTestId('acceptance-criteria-list')).toBeInTheDocument();
      expect(within(mainCol).getByTestId('associated-items-section')).toBeInTheDocument();
      expect(within(mainCol).getByTestId('inspector-activity-comments-section')).toBeInTheDocument();

      // Markdown Preview toggle works
      fireEvent.click(within(mainCol).getByTestId('description-mode-preview'));
      expect(within(mainCol).getByTestId('description-markdown-preview')).toBeInTheDocument();
      expect(within(mainCol).getByText('split layout')).toBeInTheDocument();
      fireEvent.click(within(mainCol).getByTestId('description-mode-write'));

      // Right metadata sidebar contains schema-driven fields and timestamps
      expect(within(sidebar).getByLabelText('Status')).toHaveValue('in_progress');
      expect(within(sidebar).getByLabelText('Priority')).toHaveValue('High');
      expect(within(sidebar).getByTestId('inspector-timestamps')).toBeInTheDocument();
      expect(within(sidebar).getByText('Created')).toBeInTheDocument();
      expect(within(sidebar).getByText('Updated')).toBeInTheDocument();

      // Activity / Comments tab switching works
      fireEvent.click(within(mainCol).getByTestId('inspector-tab-activity'));
      await waitFor(() => {
        expect(within(mainCol).getByTestId('activity-log-tab')).toBeInTheDocument();
      });
    });

    it('navigates between parent and child items with Back history stack', async () => {
      await act(async () => {
        render(
          <WorkItemInspectorDrawer
            item={storyItem}
            isOpen={true}
            isExpanded={true}
            onClose={vi.fn()}
            onUpdateItem={vi.fn()}
            projectSettings={sampleSettings}
            availableStatuses={sampleSettings.statuses}
            allItems={allItems}
            tenantSlug="pym-energy"
          />
        );
      });

      // Initially no Back button
      expect(screen.queryByTestId('inspector-back-btn')).not.toBeInTheDocument();
      expect(screen.getByLabelText('Work Item Title')).toHaveValue('Expandable RHN Inspector');

      // 1. Click child task TASK-02 -> transitions inspector to TASK-02 and shows Back button
      await act(async () => {
        fireEvent.click(screen.getByTestId('inspect-child-btn-task-2'));
      });
      expect(screen.getByTestId('inspector-back-btn')).toBeInTheDocument();
      expect(screen.getByLabelText('Work Item Title')).toHaveValue('Render Associated Tasks View');
      expect(screen.getByTestId('inspector-parent-breadcrumb')).toHaveTextContent('STORY-01');

      // 2. Click Back -> returns to STORY-01 and hides Back button
      await act(async () => {
        fireEvent.click(screen.getByTestId('inspector-back-btn'));
      });
      expect(screen.getByLabelText('Work Item Title')).toHaveValue('Expandable RHN Inspector');
      expect(screen.queryByTestId('inspector-back-btn')).not.toBeInTheDocument();

      // 3. Click parent breadcrumb EPIC-01 -> transitions to EPIC-01 with Back button
      await act(async () => {
        fireEvent.click(screen.getByTestId('inspector-parent-breadcrumb'));
      });
      expect(screen.getByTestId('inspector-back-btn')).toBeInTheDocument();
      expect(screen.getByLabelText('Work Item Title')).toHaveValue('Platform Modernization');

      // 4. Click Back -> returns to STORY-01
      await act(async () => {
        fireEvent.click(screen.getByTestId('inspector-back-btn'));
      });
      expect(screen.getByLabelText('Work Item Title')).toHaveValue('Expandable RHN Inspector');
    });
  });
});
