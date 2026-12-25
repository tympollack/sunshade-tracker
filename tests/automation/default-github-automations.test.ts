import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockUpdates: Array<{ table: string; payload: any; filters: Record<string, any> }> = [];
const mockInserts: Array<{ table: string; payload: any }> = [];

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: (table: string) => {
      const filters: Record<string, any> = {};
      const builder: any = {
        update: (payload: any) => {
          mockUpdates.push({ table, payload, filters });
          return builder;
        },
        insert: (payload: any) => {
          mockInserts.push({ table, payload });
          return Promise.resolve({ data: payload, error: null });
        },
        eq: (col: string, val: any) => {
          filters[col] = val;
          return builder;
        },
        select: () => builder,
        maybeSingle: async () => ({ data: null, error: null }),
        then: (resolve: any, reject: any) =>
          Promise.resolve({ data: null, error: null }).then(resolve, reject),
      };
      return builder;
    },
  },
}));

vi.mock('@/lib/audit-log', () => ({
  computeChangedFields: vi.fn(() => ({})),
  recordBulkAuditLogs: vi.fn(async () => {}),
}));

import { triggerAutomationEvent } from '@/lib/automation-engine';
import type { ProjectSettings, WorkItem } from '@/types/tracker';

const baseSettings: ProjectSettings = {
  schema_version: '1.0',
  hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
  statuses: [
    { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
    { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
    { id: 'in_review', label: 'In Review', color: '#f59e0b', order: 3, lifecycle_category: 'verification' },
    { id: 'staging', label: 'Staging', color: '#a855f7', order: 4, lifecycle_category: 'staging' },
    { id: 'blocked', label: 'Blocked', color: '#ef4444', order: 5 },
    { id: 'complete', label: 'Complete', color: '#22c55e', order: 6, is_completed: true },
  ],
  custom_fields: [],
  workflow: {
    staging_status: 'staging',
    review_status: 'in_review',
    blocked_status: 'blocked',
  },
};

function makeItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 'item-1',
    tenant_id: 'tenant-1',
    project_id: 'proj-1',
    external_ref_id: 'TASK-TRK-10',
    item_type: 'task',
    status: 'in_review',
    title: 'Wire GitHub lifecycle rules',
    order_index: 1000,
    metadata: {},
    created_at: '2026-12-25T10:00:00Z',
    updated_at: '2026-12-25T10:00:00Z',
    ...overrides,
  };
}

describe('DEFAULT_GITHUB_AUTOMATIONS via triggerAutomationEvent', () => {
  beforeEach(() => {
    mockUpdates.length = 0;
    mockInserts.length = 0;
  });

  it('Rule A: transitions merged PR to settings.workflow.staging_status and stamps merged_at', async () => {
    const item = makeItem();
    const res = await triggerAutomationEvent({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      settings: baseSettings,
      event: 'github_pr_updated',
      matchedItems: [item],
      payload: {
        pr: {
          number: 55,
          merged: true,
          raw_state: 'closed',
          state: 'merged',
          action: 'closed',
          commit_sha: 'abc123456',
          html_url: 'https://github.com/tympollack/sunshade-tracker/pull/55',
        },
      },
    });

    expect(res.executedRules).toContain('default-github-pr-merged');
    expect(item.status).toBe('staging');
    expect(item.metadata.merged_at).toBeTruthy();
    expect(item.metadata.commit_hash).toBe('abc123456');
    expect(item.metadata.pr_state).toBe('merged');
    expect(mockUpdates.some((u) => u.table === 'work_items' && u.payload.status === 'staging')).toBe(true);
  });

  it('Rule B: appends approval badge on APPROVED review event', async () => {
    const item = makeItem({ metadata: { approval_badges: ['Approved by alice'] } });
    const res = await triggerAutomationEvent({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      settings: baseSettings,
      event: 'github_pr_updated',
      matchedItems: [item],
      payload: {
        pr: {
          number: 56,
          merged: false,
          raw_state: 'open',
          state: 'open',
          action: 'submitted',
          review_state: 'APPROVED',
          reviewer: 'bob',
        },
      },
    });

    expect(res.executedRules).toContain('default-github-pr-approved');
    expect(item.metadata.pr_approved).toBe(true);
    expect(item.metadata.github_review_state).toBe('APPROVED');
    expect(item.metadata.approval_badge).toBe('Approved by bob');
    expect(item.metadata.approval_badges).toEqual(['Approved by alice', 'Approved by bob']);
  });

  it('Rule C: blocks item and adds comment when PR closes without merge', async () => {
    const item = makeItem();
    const res = await triggerAutomationEvent({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      settings: baseSettings,
      event: 'github_pr_updated',
      matchedItems: [item],
      payload: {
        pr: {
          number: 57,
          merged: false,
          raw_state: 'closed',
          state: 'closed',
          action: 'closed',
        },
      },
    });

    expect(res.executedRules).toContain('default-github-pr-closed-unmerged');
    expect(item.status).toBe('blocked');
    expect(
      mockInserts.some(
        (i) => i.table === 'work_item_comments' && i.payload.content === 'PR closed without merge'
      )
    ).toBe(true);
  });

  it('Rule D: transitions opened PR to review_status and populates pr_url', async () => {
    const item = makeItem({ status: 'in_progress' });
    const res = await triggerAutomationEvent({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      settings: baseSettings,
      event: 'github_pr_updated',
      matchedItems: [item],
      payload: {
        pr: {
          number: 58,
          merged: false,
          raw_state: 'open',
          state: 'open',
          action: 'opened',
          commit_sha: 'def987654',
          html_url: 'https://github.com/tympollack/sunshade-tracker/pull/58',
        },
      },
    });

    expect(res.executedRules).toContain('default-github-pr-opened');
    expect(item.status).toBe('in_review');
    expect(item.metadata.pr_url).toBe('https://github.com/tympollack/sunshade-tracker/pull/58');
    expect(item.metadata.commit_hash).toBe('def987654');
  });
});
