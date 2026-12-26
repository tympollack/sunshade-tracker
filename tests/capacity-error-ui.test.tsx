import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { WorkItemModal } from '@/components/WorkItemModal';
import { WorkItemInspectorDrawer } from '@/components/drawer/WorkItemInspectorDrawer';
import { MutationErrorToast } from '@/components/board/MutationErrorFeedback';
import { ItemMutationError } from '@/lib/item-mutation-error';
import { ProjectSettings, WorkItem } from '@/types/tracker';

describe('BUG-TRK-SURFACE-ASSIGNMENT-CAPACITY-ERROR: UI capacity & mutation error surfacing', () => {
  const sampleSettings: ProjectSettings = {
    schema_version: '1.0',
    hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
    statuses: [
      { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
      { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
    ],
    custom_fields: [],
  };

  const baseItem: WorkItem = {
    id: 'item-cap-1',
    tenant_id: 't-1',
    project_id: 'p-1',
    external_ref_id: 'TASK-CAP-1',
    item_type: 'task',
    status: 'not_started',
    title: 'Capacity Test Task',
    description: 'Full description already hydrated',
    assignee: null,
    order_index: 1000,
    metadata: {},
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ item: baseItem, audit_logs: [] }),
      })
    );
  });

  it('WorkItemModal renders formatted WEEKLY_CAPACITY_EXCEEDED banner and stays open on failure', async () => {
    const capErr = new ItemMutationError({
      status: 422,
      code: 'WEEKLY_CAPACITY_EXCEEDED',
      error: 'Claiming this bounty exceeds your 20-hour weekly sovereign capacity.',
      details: {
        allowed: false,
        weeklyTokensCap: 1200000,
        weeklyHoursCap: 20,
        currentWeeklyTokens: 1140000,
        currentWeeklyHours: 19,
        candidateBountyTokens: 120000,
        candidateBountyHours: 2,
        projectedTokens: 1260000,
        projectedHours: 21,
      },
      formattedCapacitySummary:
        'Current weekly utilization: 1,140,000 / 1,200,000 tokens (19 / 20 hrs) • Item requires: +120,000 tokens (2 hrs) • Projected: 1,260,000 tokens (21 hrs)',
    });

    const onSave = vi.fn().mockRejectedValue(capErr);
    const onClose = vi.fn();

    await act(async () => {
      render(
        <WorkItemModal
          item={baseItem}
          isOpen={true}
          onClose={onClose}
          onSave={onSave}
          onDelete={vi.fn()}
          projectSettings={sampleSettings}
          allItems={[baseItem]}
          workspaceMembers={[{ full_name: 'tympollack' }]}
        />
      );
    });

    const assigneeSelect = screen.getByTestId('item-assignee-select');
    await act(async () => {
      fireEvent.change(assigneeSelect, { target: { value: 'tympollack' } });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Save Changes'));
    });

    expect(onClose).not.toHaveBeenCalled();
    const banner = screen.getByTestId('modal-save-error-banner');
    expect(banner).toHaveTextContent('Claiming this bounty exceeds your 20-hour weekly sovereign capacity.');
    expect(screen.getByTestId('capacity-breakdown-text')).toHaveTextContent(
      '1,140,000 / 1,200,000 tokens'
    );
  });

  it('WorkItemInspectorDrawer rolls back assignee AND keeps WEEKLY_CAPACITY_EXCEEDED banner visible across item prop re-renders', async () => {
    const capErr = new ItemMutationError({
      status: 422,
      code: 'WEEKLY_CAPACITY_EXCEEDED',
      error: 'Claiming this bounty exceeds weekly capacity.',
      details: {
        weeklyTokensCap: 1200000,
        weeklyHoursCap: 20,
        currentWeeklyTokens: 1200000,
        currentWeeklyHours: 20,
      },
      formattedCapacitySummary:
        'Current weekly utilization: 1,200,000 / 1,200,000 tokens (20 / 20 hrs)',
    });

    const onUpdateItem = vi.fn().mockRejectedValue(capErr);

    const { rerender } = render(
      <WorkItemInspectorDrawer
        item={baseItem}
        isOpen={true}
        onClose={vi.fn()}
        onUpdateItem={onUpdateItem}
        availableAssignees={['tympollack']}
        tenantSlug="pym-energy"
      />
    );

    const assigneeSelect = screen.getByLabelText('Assignee') as HTMLSelectElement;
    expect(assigneeSelect.value).toBe('');

    await act(async () => {
      fireEvent.change(assigneeSelect, { target: { value: 'tympollack' } });
    });

    // Simulate parent re-rendering the same item after optimistic rollback
    rerender(
      <WorkItemInspectorDrawer
        item={{ ...baseItem, assignee: null }}
        isOpen={true}
        onClose={vi.fn()}
        onUpdateItem={onUpdateItem}
        availableAssignees={['tympollack']}
        tenantSlug="pym-energy"
      />
    );

    expect((screen.getByLabelText('Assignee') as HTMLSelectElement).value).toBe('');
    const banner = screen.getByTestId('inspector-error-banner');
    expect(banner).toHaveTextContent('Claiming this bounty exceeds weekly capacity.');
    expect(screen.getByTestId('capacity-breakdown-text')).toHaveTextContent(
      '1,200,000 / 1,200,000 tokens'
    );
  });

  it('MutationErrorToast renders WEEKLY_CAPACITY_EXCEEDED details and dismisses cleanly', () => {
    const onDismiss = vi.fn();
    render(
      <MutationErrorToast
        error={{
          status: 422,
          code: 'WEEKLY_CAPACITY_EXCEEDED',
          error: 'Exceeds 20-hour weekly sovereign capacity',
          formattedCapacitySummary:
            'Current weekly utilization: 1,200,000 / 1,200,000 tokens (20 / 20 hrs)',
        }}
        onDismiss={onDismiss}
      />
    );

    const toast = screen.getByTestId('mutation-error-toast');
    expect(toast).toHaveTextContent('WEEKLY_CAPACITY_EXCEEDED');
    expect(toast).toHaveTextContent('Exceeds 20-hour weekly sovereign capacity');
    expect(screen.getByTestId('capacity-breakdown-text')).toHaveTextContent(
      '1,200,000 / 1,200,000 tokens'
    );

    fireEvent.click(screen.getByTestId('dismiss-mutation-error-toast-btn'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe('FEAT-TRK-ADMIN-CAPACITY-OVERRIDE: UI Admin Capacity Override Flow', () => {
  const sampleSettings: ProjectSettings = {
    schema_version: '1.0',
    hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
    statuses: [
      { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
      { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
    ],
    custom_fields: [],
  };

  const baseItem: WorkItem = {
    id: 'item-cap-2',
    tenant_id: 't-1',
    project_id: 'p-1',
    external_ref_id: 'TASK-CAP-2',
    item_type: 'task',
    status: 'not_started',
    title: 'Admin Override Task',
    description: 'Full description already hydrated',
    assignee: null,
    order_index: 1000,
    metadata: {},
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  };

  const capErr = new ItemMutationError({
    status: 422,
    code: 'ACTIVE_LEASE_HELD',
    error: 'Item is currently leased by another runner.',
    overridable: true,
    details: {
      lease_holder: 'runner-a',
      weeklyTokensCap: 1200000,
      weeklyHoursCap: 20,
      currentWeeklyTokens: 1200000,
      currentWeeklyHours: 20,
    },
    formattedCapacitySummary:
      'Current weekly utilization: 1,200,000 / 1,200,000 tokens (20 / 20 hrs)',
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ item: baseItem, audit_logs: [] }),
      })
    );
  });

  it('WorkItemModal renders "Override & Apply (Admin)" for admins and retries with override_guard: true', async () => {
    const onSave = vi
      .fn()
      .mockRejectedValueOnce(capErr)
      .mockResolvedValueOnce(undefined);
    const onClose = vi.fn();

    await act(async () => {
      render(
        <WorkItemModal
          item={baseItem}
          isOpen={true}
          onClose={onClose}
          onSave={onSave}
          onDelete={vi.fn()}
          projectSettings={sampleSettings}
          allItems={[baseItem]}
          workspaceMembers={[{ full_name: 'tympollack' }]}
          isWorkspaceAdmin={true}
        />
      );
    });

    await act(async () => {
      fireEvent.change(screen.getByTestId('item-assignee-select'), {
        target: { value: 'tympollack' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Save Changes'));
    });

    const overrideBtn = screen.getByTestId('modal-capacity-override-btn');
    expect(overrideBtn).toHaveTextContent('Override & Apply (Admin)');

    await act(async () => {
      fireEvent.click(overrideBtn);
    });

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenLastCalledWith(
      'item-cap-2',
      expect.objectContaining({
        assignee: 'tympollack',
        override_guard: true,
      })
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('WorkItemModal hides override button for non-admin users', async () => {
    const onSave = vi.fn().mockRejectedValue(capErr);

    await act(async () => {
      render(
        <WorkItemModal
          item={baseItem}
          isOpen={true}
          onClose={vi.fn()}
          onSave={onSave}
          onDelete={vi.fn()}
          projectSettings={sampleSettings}
          allItems={[baseItem]}
          workspaceMembers={[{ full_name: 'tympollack' }]}
          isWorkspaceAdmin={false}
        />
      );
    });

    await act(async () => {
      fireEvent.change(screen.getByTestId('item-assignee-select'), {
        target: { value: 'tympollack' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Save Changes'));
    });

    expect(screen.getByTestId('modal-save-error-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('modal-capacity-override-btn')).toBeNull();
  });

  it('WorkItemInspectorDrawer allows admin one-click override retry and hides button for non-admins', async () => {
    const onUpdateItem = vi
      .fn()
      .mockRejectedValueOnce(capErr)
      .mockResolvedValueOnce(undefined);

    const { rerender } = render(
      <WorkItemInspectorDrawer
        item={baseItem}
        isOpen={true}
        onClose={vi.fn()}
        onUpdateItem={onUpdateItem}
        availableAssignees={['tympollack']}
        isWorkspaceAdmin={true}
        tenantSlug="pym-energy"
      />
    );

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Assignee'), {
        target: { value: 'tympollack' },
      });
    });

    const overrideBtn = screen.getByTestId('inspector-capacity-override-btn');
    expect(overrideBtn).toHaveTextContent('Override & Apply (Admin)');

    await act(async () => {
      fireEvent.click(overrideBtn);
    });

    expect(onUpdateItem).toHaveBeenCalledTimes(2);
    expect(onUpdateItem).toHaveBeenLastCalledWith(
      'item-cap-2',
      expect.objectContaining({
        assignee: 'tympollack',
        override_guard: true,
      })
    );
    expect((screen.getByLabelText('Assignee') as HTMLSelectElement).value).toBe('tympollack');

    // Non-admin check
    const nonAdminUpdate = vi.fn().mockRejectedValueOnce(capErr);
    rerender(
      <WorkItemInspectorDrawer
        item={{ ...baseItem, id: 'item-cap-3' }}
        isOpen={true}
        onClose={vi.fn()}
        onUpdateItem={nonAdminUpdate}
        availableAssignees={['tympollack']}
        isWorkspaceAdmin={false}
        tenantSlug="pym-energy"
      />
    );

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Assignee'), {
        target: { value: 'tympollack' },
      });
    });

    expect(screen.getByTestId('inspector-error-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('inspector-capacity-override-btn')).toBeNull();
  });

  it('MutationErrorToast shows admin override action only when overridable and canOverrideGuard are true', () => {
    const onOverride = vi.fn();
    const { rerender } = render(
      <MutationErrorToast
        error={{
          status: 422,
          code: 'GUARD_REJECTED',
          error: 'Missing Pull Request URL',
          overridable: true,
        }}
        onDismiss={vi.fn()}
        canOverrideGuard={false}
        onOverrideGuard={onOverride}
      />
    );

    expect(screen.queryByTestId('toast-capacity-override-btn')).toBeNull();

    rerender(
      <MutationErrorToast
        error={{
          status: 422,
          code: 'GUARD_REJECTED',
          error: 'Missing Pull Request URL',
          overridable: true,
        }}
        onDismiss={vi.fn()}
        canOverrideGuard={true}
        onOverrideGuard={onOverride}
      />
    );

    const btn = screen.getByTestId('toast-capacity-override-btn');
    expect(btn).toHaveTextContent('Override & Apply (Admin)');
    fireEvent.click(btn);
    expect(onOverride).toHaveBeenCalledTimes(1);
  });

  it('WorkItemInspectorDrawer rolls back status on completion refusal and retries with override_guard: true', async () => {
    const statusSettings: ProjectSettings = {
      ...sampleSettings,
      statuses: [
        ...sampleSettings.statuses,
        { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
      ],
    };
    const guardErr = new ItemMutationError({
      status: 422,
      code: 'MISSING_VERIFICATION_ARTIFACT',
      error: 'Completion requires a verifiable artifact proof.',
      overridable: true,
    });
    const onUpdateItem = vi
      .fn()
      .mockRejectedValueOnce(guardErr)
      .mockResolvedValueOnce(undefined);

    render(
      <WorkItemInspectorDrawer
        item={baseItem}
        isOpen={true}
        onClose={vi.fn()}
        onUpdateItem={onUpdateItem}
        availableStatuses={statusSettings.statuses}
        projectSettings={statusSettings}
        isWorkspaceAdmin={true}
        tenantSlug="pym-energy"
      />
    );

    const statusSelect = screen.getByLabelText('Status') as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(statusSelect, { target: { value: 'complete' } });
    });

    // Optimistic status rolled back to not_started; banner + Override & Apply shown
    expect(statusSelect.value).toBe('not_started');
    expect(screen.getByTestId('inspector-error-banner')).toHaveTextContent(
      'Completion requires a verifiable artifact proof.'
    );
    const overrideBtn = screen.getByTestId('inspector-capacity-override-btn');
    expect(overrideBtn).toHaveTextContent('Override & Apply (Admin)');

    await act(async () => {
      fireEvent.click(overrideBtn);
    });

    expect(onUpdateItem).toHaveBeenLastCalledWith(
      'item-cap-2',
      expect.objectContaining({
        status: 'complete',
        override_guard: true,
      })
    );
    expect(statusSelect.value).toBe('complete');
  });

  it('WorkItemInspectorDrawer ignores late capacity rejection after switching to another item', async () => {
    let rejectFirstSave!: (err: unknown) => void;
    const firstSavePromise = new Promise<void>((_resolve, reject) => {
      rejectFirstSave = reject;
    });
    const onUpdateItem = vi.fn().mockReturnValueOnce(firstSavePromise);

    const taskA: WorkItem = { ...baseItem, id: 'task-A', external_ref_id: 'TASK-A', title: 'Task A' };
    const taskB: WorkItem = { ...baseItem, id: 'task-B', external_ref_id: 'TASK-B', title: 'Task B' };

    const { rerender } = render(
      <WorkItemInspectorDrawer
        item={taskA}
        isOpen={true}
        onClose={vi.fn()}
        onUpdateItem={onUpdateItem}
        availableAssignees={['tympollack']}
        isWorkspaceAdmin={true}
        tenantSlug="pym-energy"
      />
    );

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Assignee'), {
        target: { value: 'tympollack' },
      });
    });

    // Admin switches to Task B before Task A's save rejects
    await act(async () => {
      rerender(
        <WorkItemInspectorDrawer
          item={taskB}
          isOpen={true}
          onClose={vi.fn()}
          onUpdateItem={onUpdateItem}
          availableAssignees={['tympollack']}
          isWorkspaceAdmin={true}
          tenantSlug="pym-energy"
        />
      );
    });

    // Late rejection for Task A arrives
    await act(async () => {
      rejectFirstSave(capErr);
      await firstSavePromise.catch(() => {});
    });

    expect(screen.queryByTestId('inspector-error-banner')).toBeNull();
    expect(screen.queryByTestId('inspector-capacity-override-btn')).toBeNull();
    expect((screen.getByLabelText('Assignee') as HTMLSelectElement).value).toBe('');
  });

  it('WorkItemModal invalidates capacity override when assignee changes after rejection', async () => {
    const onSave = vi
      .fn()
      .mockRejectedValueOnce(capErr)
      .mockResolvedValueOnce(undefined);
    const onClose = vi.fn();

    await act(async () => {
      render(
        <WorkItemModal
          item={baseItem}
          isOpen={true}
          onClose={onClose}
          onSave={onSave}
          onDelete={vi.fn()}
          projectSettings={sampleSettings}
          allItems={[baseItem]}
          workspaceMembers={[{ full_name: 'tympollack' }, { full_name: 'casey' }]}
          isWorkspaceAdmin={true}
        />
      );
    });

    await act(async () => {
      fireEvent.change(screen.getByTestId('item-assignee-select'), {
        target: { value: 'tympollack' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Save Changes'));
    });

    expect(screen.getByTestId('modal-capacity-override-btn')).toBeInTheDocument();

    // Admin changes assignee to Casey -> stale override banner disappears
    await act(async () => {
      fireEvent.change(screen.getByTestId('item-assignee-select'), {
        target: { value: 'casey' },
      });
    });

    expect(screen.queryByTestId('modal-capacity-override-btn')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByText('Save Changes'));
    });

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[1][1]).toEqual(
      expect.objectContaining({ assignee: 'casey' })
    );
    expect(onSave.mock.calls[1][1].override_capacity).toBeUndefined();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('WorkItemModal invalidates capacity override when an unrelated field changes after rejection', async () => {
    const onSave = vi
      .fn()
      .mockRejectedValueOnce(capErr)
      .mockResolvedValueOnce(undefined);
    const onClose = vi.fn();

    await act(async () => {
      render(
        <WorkItemModal
          item={baseItem}
          isOpen={true}
          onClose={onClose}
          onSave={onSave}
          onDelete={vi.fn()}
          projectSettings={sampleSettings}
          allItems={[baseItem]}
          workspaceMembers={[{ full_name: 'tympollack' }]}
          isWorkspaceAdmin={true}
        />
      );
    });

    await act(async () => {
      fireEvent.change(screen.getByTestId('item-assignee-select'), {
        target: { value: 'tympollack' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Save Changes'));
    });

    expect(screen.getByTestId('modal-capacity-override-btn')).toBeInTheDocument();

    // Admin edits unrelated title field -> stale override invalidated
    await act(async () => {
      fireEvent.change(screen.getByDisplayValue('Admin Override Task'), {
        target: { value: 'Updated Title After Rejection' },
      });
    });

    expect(screen.queryByTestId('modal-capacity-override-btn')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByText('Save Changes'));
    });

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[1][1]).toEqual(
      expect.objectContaining({
        title: 'Updated Title After Rejection',
        assignee: 'tympollack',
      })
    );
    expect(onSave.mock.calls[1][1].override_capacity).toBeUndefined();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('WorkItemModal invalidates capacity override when editing a JSON metadata field to invalid JSON', async () => {
    const itemWithMeta: WorkItem = {
      ...baseItem,
      metadata: { config: { tier: 1 } },
    };
    const onSave = vi.fn().mockRejectedValueOnce(capErr);

    await act(async () => {
      render(
        <WorkItemModal
          item={itemWithMeta}
          isOpen={true}
          onClose={vi.fn()}
          onSave={onSave}
          onDelete={vi.fn()}
          projectSettings={sampleSettings}
          allItems={[itemWithMeta]}
          workspaceMembers={[{ full_name: 'tympollack' }]}
          isWorkspaceAdmin={true}
        />
      );
    });

    await act(async () => {
      fireEvent.change(screen.getByTestId('item-assignee-select'), {
        target: { value: 'tympollack' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Save Changes'));
    });

    expect(screen.getByTestId('modal-capacity-override-btn')).toBeInTheDocument();

    // Edit JSON metadata field to invalid JSON (parsed metadata stays { tier: 1 }, metaDrafts changes)
    const metaJsonInput = screen.getByDisplayValue(/"tier": 1/);
    await act(async () => {
      fireEvent.change(metaJsonInput, { target: { value: '{"tier":' } });
    });

    expect(screen.getByText(/Invalid JSON format/)).toBeInTheDocument();
    expect(screen.queryByTestId('modal-capacity-override-btn')).toBeNull();
  });
});
