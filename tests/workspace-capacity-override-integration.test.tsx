import React, { useRef, useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { CompactAssigneeCell } from '@/components/common/CompactRowCells';
import { WorkItemInspectorDrawer } from '@/components/drawer/WorkItemInspectorDrawer';
import { MutationErrorToast, MutationWarningToast } from '@/components/board/MutationErrorFeedback';
import type { MutationWarning } from '@/lib/item-mutation-error';
import {
  executeWorkspaceAssigneeMutation,
  executeWorkspaceFieldMutation,
  useWorkspaceCapacityRetry,
} from '@/lib/workspace-mutation-retry';
import { ProjectSettings, WorkItem } from '@/types/tracker';

function WorkspaceCapacityHarness({
  initialItems,
  apiFetch,
  isWorkspaceAdmin = true,
  exposeRetryControls,
}: {
  initialItems: WorkItem[];
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  isWorkspaceAdmin?: boolean;
  exposeRetryControls?: (controls: {
    getItems: () => WorkItem[];
    setItemsDirect: React.Dispatch<React.SetStateAction<WorkItem[]>>;
    executeCapacityRetry: () => Promise<void>;
  }) => void;
}) {
  const [items, _setItems] = useState<WorkItem[]>(initialItems);
  const itemsRef = useRef<WorkItem[]>(items);
  itemsRef.current = items;

  const setItems: React.Dispatch<React.SetStateAction<WorkItem[]>> = (action) => {
    _setItems((prev) => {
      const next = typeof action === 'function' ? action(prev) : action;
      itemsRef.current = next;
      return next;
    });
  };

  const [mutationWarningToast, setMutationWarningToast] = useState<MutationWarning[] | null>(null);

  const {
    mutationErrorToast,
    setMutationErrorToast,
    pendingCapacityRetry,
    setPendingCapacityRetry,
    isRetryingMutation,
    invalidateCapacityRetryForItem,
    clearMutationError,
    executeCapacityRetry,
  } = useWorkspaceCapacityRetry({ items, itemsRef });

  if (exposeRetryControls) {
    exposeRetryControls({
      getItems: () => itemsRef.current,
      setItemsDirect: setItems,
      executeCapacityRetry,
    });
  }

  const projectSettings: ProjectSettings = {
    schema_version: '1.0',
    hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
    statuses: [
      { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
      { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
      { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
    ],
    custom_fields: [],
  };

  const handleTreeUpdateAssignee = (
    itemId: string,
    newAssignee: string | null,
    options?: { override_guard?: boolean; override_capacity?: boolean }
  ) =>
    executeWorkspaceAssigneeMutation({
      itemId,
      newAssignee,
      options,
      items: itemsRef.current,
      setItems,
      apiFetch,
      isWorkspaceAdmin,
      isImmutableItem: () => false,
      onImmutable: () => {},
      setMutationErrorToast,
      setPendingCapacityRetry,
      onWarnings: (warnings) => setMutationWarningToast(warnings),
      tenantSlug: 'pym-energy',
      currentProjectId: 'p-1',
    });

  const handleUpdateField = (
    id: string,
    updates: Partial<WorkItem> & {
      metadata?: Record<string, any>;
      override_guard?: boolean;
      override_capacity?: boolean;
    }
  ) =>
    executeWorkspaceFieldMutation({
      id,
      updates,
      items: itemsRef.current,
      setItems,
      apiFetch,
      getItemProjectSettings: () => projectSettings,
      defaultStatuses: projectSettings.statuses,
      triggerGuardRejection: () => {},
      invalidateCapacityRetryForItem,
      onWarnings: (warnings) => setMutationWarningToast(warnings),
      fetchData: () => {},
      tenantSlug: 'pym-energy',
      currentProjectId: 'p-1',
    });

  const currentItem = items[0];

  return (
    <div>
      <div data-testid="live-assignee">{currentItem.assignee || 'Unassigned'}</div>
      <div data-testid="live-status">{currentItem.status}</div>
      <CompactAssigneeCell
        itemId={currentItem.id}
        assignee={currentItem.assignee}
        members={[
          { id: 'dana', name: 'Dana' },
          { id: 'casey', name: 'Casey' },
        ]}
        onUpdateAssignee={handleTreeUpdateAssignee}
      />
      <WorkItemInspectorDrawer
        item={currentItem}
        isOpen={true}
        onClose={() => {}}
        onUpdateItem={handleUpdateField}
        availableStatuses={projectSettings.statuses}
        availableAssignees={['Dana', 'Casey']}
        isWorkspaceAdmin={isWorkspaceAdmin}
        tenantSlug="pym-energy"
      />
      {mutationErrorToast && (
        <MutationErrorToast
          error={mutationErrorToast}
          onDismiss={clearMutationError}
          canOverrideGuard={isWorkspaceAdmin && Boolean(pendingCapacityRetry)}
          isOverridingGuard={isRetryingMutation}
          onOverrideGuard={executeCapacityRetry}
        />
      )}
      {mutationWarningToast && mutationWarningToast.length > 0 && (
        <MutationWarningToast
          warnings={mutationWarningToast}
          onDismiss={() => setMutationWarningToast(null)}
        />
      )}
    </div>
  );
}

describe('PR #192: Workspace capacity override invalidation', () => {
  const baseItem: WorkItem = {
    id: 'task-1',
    tenant_id: 't-1',
    project_id: 'p-1',
    external_ref_id: 'TASK-1',
    item_type: 'task',
    status: 'not_started',
    title: 'Workspace Override Task',
    description: 'Hydrated description',
    assignee: null,
    order_index: 1000,
    metadata: {},
    created_at: '2026-12-08T00:00:00Z',
    updated_at: '2026-12-08T00:00:00Z',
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

  it('invalidates tree-row capacity override toast when inspector saves a different assignee', async () => {
    const apiFetch = vi
      .fn()
      // 1. Tree row assigns Dana -> 409 ACTIVE_LEASE_HELD (overridable)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'Dana cannot claim while lease is held',
            code: 'ACTIVE_LEASE_HELD',
            overridable: true,
            details: {
              lease_holder: 'casey',
            },
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        )
      )
      // 2. Inspector assigns Casey -> 200 OK
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            item: { ...baseItem, assignee: 'Casey', updated_at: '2026-12-08T00:05:00Z' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    render(<WorkspaceCapacityHarness initialItems={[baseItem]} apiFetch={apiFetch} />);

    // Open tree row assignee popover and select Dana
    await act(async () => {
      fireEvent.click(screen.getByTestId('assignee-avatar-btn-task-1'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('assignee-option-dana'));
    });

    // Toast displays capacity error and Assign Anyway button; assignee reverted to Unassigned
    expect(screen.getByTestId('live-assignee')).toHaveTextContent('Unassigned');
    expect(screen.getByTestId('toast-capacity-override-btn')).toBeInTheDocument();

    // Assign Casey via the Inspector Drawer
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Assignee'), {
        target: { value: 'Casey' },
      });
    });

    // Casey is saved and stale Assign Anyway toast is gone
    expect(screen.getByTestId('live-assignee')).toHaveTextContent('Casey');
    expect(screen.queryByTestId('toast-capacity-override-btn')).toBeNull();
    expect(screen.queryByTestId('mutation-error-toast')).toBeNull();
    expect(apiFetch).toHaveBeenCalledTimes(2);
  });

  it('guards against executing a stale retry if live item state already changed before retry runs', async () => {
    const apiFetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: 'Cooldown active',
          code: 'COOLDOWN_ACTIVE',
          overridable: true,
        }),
        { status: 429, headers: { 'Content-Type': 'application/json' } }
      )
    );

    let controls!: {
      getItems: () => WorkItem[];
      setItemsDirect: React.Dispatch<React.SetStateAction<WorkItem[]>>;
      executeCapacityRetry: () => Promise<void>;
    };

    render(
      <WorkspaceCapacityHarness
        initialItems={[baseItem]}
        apiFetch={apiFetch}
        exposeRetryControls={(c) => {
          controls = c;
        }}
      />
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('assignee-avatar-btn-task-1'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('assignee-option-dana'));
    });

    expect(screen.getByTestId('toast-capacity-override-btn')).toBeInTheDocument();

    // Mutate live state to Casey and invoke executeCapacityRetry before re-render effect settles
    await act(async () => {
      controls.setItemsDirect((prev) =>
        prev.map((it) => (it.id === 'task-1' ? { ...it, assignee: 'Casey' } : it))
      );
      await controls.executeCapacityRetry();
    });

    // Should NOT have issued an override PATCH for Dana
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(controls.getItems()[0].assignee).toBe('Casey');
  });

  it('retries with override_guard: true when live item snapshot is unchanged and admin clicks Override & Apply', async () => {
    const apiFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'Cooldown active before reassignment',
            code: 'COOLDOWN_ACTIVE',
            overridable: true,
          }),
          { status: 429, headers: { 'Content-Type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            item: { ...baseItem, assignee: 'Dana', updated_at: '2026-12-08T00:05:00Z' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    render(<WorkspaceCapacityHarness initialItems={[baseItem]} apiFetch={apiFetch} />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('assignee-avatar-btn-task-1'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('assignee-option-dana'));
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('toast-capacity-override-btn'));
    });

    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(apiFetch.mock.calls[1][1]!.body as string)).toEqual({
      id: 'task-1',
      assignee: 'Dana',
      override_guard: true,
    });
    expect(screen.getByTestId('live-assignee')).toHaveTextContent('Dana');
    expect(screen.queryByTestId('mutation-error-toast')).toBeNull();
  });

  it('keeps completed status and renders amber MutationWarningToast when completion returns 200 with warnings', async () => {
    const apiFetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          item: {
            ...baseItem,
            status: 'complete',
            metadata: { mint_status: 'deferred', mint_error: 'Hub 503' },
            updated_at: '2026-12-08T00:05:00Z',
          },
          warnings: [
            {
              code: 'MINT_DEFERRED',
              message: 'Item marked complete, but token minting/attestation was deferred: Hub 503',
              mint_status: 'deferred',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    render(<WorkspaceCapacityHarness initialItems={[baseItem]} apiFetch={apiFetch} />);

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Status'), {
        target: { value: 'complete' },
      });
    });

    expect(screen.getByTestId('live-status')).toHaveTextContent('complete');
    const warningToast = screen.getByTestId('mutation-warning-toast');
    expect(warningToast).toHaveTextContent('MINT_DEFERRED');
    expect(warningToast).toHaveTextContent('token minting/attestation was deferred');
    expect(screen.queryByTestId('mutation-error-toast')).toBeNull();
  });
});
