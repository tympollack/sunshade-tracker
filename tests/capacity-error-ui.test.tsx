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
