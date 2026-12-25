import { describe, it, expect, vi, beforeEach } from 'vitest';

let mockWorkItems: any[] = [];
let mockProjects: any[] = [];

function makeQuery(rows: any[]) {
  let filtered = [...rows];
  let pendingUpdate: any = null;
  const q: any = {
    select: () => q,
    eq: (col: string, val: any) => {
      filtered = filtered.filter((r) => r[col] === val);
      return q;
    },
    in: (col: string, vals: any[]) => {
      filtered = filtered.filter((r) => vals.includes(r[col]));
      return q;
    },
    is: (col: string, val: any) => {
      filtered = filtered.filter((r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val));
      return q;
    },
    update: (payload: any) => {
      pendingUpdate = payload;
      return q;
    },
    maybeSingle: async () => ({ data: filtered[0] ?? null, error: null }),
    single: async () => ({ data: filtered[0] ?? null, error: null }),
    then: (resolve: any, reject: any) => {
      if (pendingUpdate) {
        filtered.forEach((r) => Object.assign(r, pendingUpdate));
      }
      return Promise.resolve({ data: filtered, error: null }).then(resolve, reject);
    },
  };
  return q;
}

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table === 'work_items') return makeQuery(mockWorkItems);
      if (table === 'projects') return makeQuery(mockProjects);
      return makeQuery([]);
    },
  },
}));

import { evaluateTransitionGuardsWithPrerequisites } from '@/lib/automation/crossProjectGuard';
import { evaluateTransitionGuards } from '@/lib/automation/guardEvaluator';
import { handleBulkUpdateItems } from '@/lib/bulk-items';
import type { ProjectSettings } from '@/types/tracker';

const appSettings: ProjectSettings = {
  schema_version: '1.0',
  hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
  statuses: [
    { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
    { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
    { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
  ],
  custom_fields: [],
  transition_guards: [
    {
      id: 'guard-prereq-db',
      name: 'Database Migration Prerequisite',
      target_status: 'in_progress',
      conditions: [
        {
          field: 'metadata.depends_on_ref',
          operator: '$prerequisite_complete',
          message: 'Prerequisite migration {value} must be complete in sunshade-db-platform first.',
        },
      ],
    },
  ],
};

describe('cross-project $prerequisite_complete transition guards', () => {
  beforeEach(() => {
    mockProjects = [
      {
        id: 'proj-db',
        tenant_id: 'tenant-1',
        slug: 'sunshade-db-platform',
        settings: {
          statuses: [
            { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
            { id: 'in_review', label: 'In Review', color: '#f59e0b', order: 2 },
            { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
          ],
        },
        deleted_at: null,
      },
      {
        id: 'proj-db-foreign',
        tenant_id: 'tenant-2',
        slug: 'sunshade-db-platform',
        settings: {
          statuses: [{ id: 'complete', label: 'Complete', color: '#22c55e', order: 1, is_completed: true }],
        },
        deleted_at: null,
      },
    ];
    mockWorkItems = [
      {
        id: 'mig-incomplete',
        tenant_id: 'tenant-1',
        project_id: 'proj-db',
        external_ref_id: 'MIG-101',
        status: 'in_review',
        deleted_at: null,
      },
      {
        id: 'mig-complete',
        tenant_id: 'tenant-1',
        project_id: 'proj-db',
        external_ref_id: 'MIG-102',
        status: 'complete',
        deleted_at: null,
      },
      {
        id: 'mig-foreign-complete',
        tenant_id: 'tenant-2',
        project_id: 'proj-db-foreign',
        external_ref_id: 'MIG-999',
        status: 'complete',
        deleted_at: null,
      },
    ];
  });

  it('rejects transition when prerequisite migration is still in_review', async () => {
    const res = await evaluateTransitionGuardsWithPrerequisites({
      tenantId: 'tenant-1',
      item: { status: 'not_started', metadata: { depends_on_ref: 'MIG-101' } },
      newStatus: 'in_progress',
      projectSettings: appSettings,
    });

    expect(res.allowed).toBe(false);
    expect(res.violations).toEqual([
      'Prerequisite migration MIG-101 must be complete in sunshade-db-platform first.',
    ]);
  });

  it('allows transition when prerequisite migration is complete', async () => {
    const res = await evaluateTransitionGuardsWithPrerequisites({
      tenantId: 'tenant-1',
      item: { status: 'not_started', metadata: { depends_on_ref: 'MIG-102' } },
      newStatus: 'in_progress',
      projectSettings: appSettings,
    });

    expect(res.allowed).toBe(true);
    expect(res.violations).toEqual([]);
  });

  it('does not allow a completed item from another tenant to satisfy the prerequisite', async () => {
    const res = await evaluateTransitionGuardsWithPrerequisites({
      tenantId: 'tenant-1',
      item: { status: 'not_started', metadata: { depends_on_ref: 'MIG-999' } },
      newStatus: 'in_progress',
      projectSettings: appSettings,
    });

    expect(res.allowed).toBe(false);
    expect(res.violations[0]).toContain('MIG-999');
  });

  it('passes when depends_on_ref is empty and defers cleanly in synchronous client call', async () => {
    const emptyRes = await evaluateTransitionGuardsWithPrerequisites({
      tenantId: 'tenant-1',
      item: { status: 'not_started', metadata: {} },
      newStatus: 'in_progress',
      projectSettings: appSettings,
    });
    expect(emptyRes.allowed).toBe(true);

    const syncRes = evaluateTransitionGuards(
      { status: 'not_started', metadata: { depends_on_ref: 'MIG-101' } },
      'in_progress',
      appSettings
    );
    expect(syncRes.allowed).toBe(true);
  });

  it('never satisfies a qualified prerequisite from a different project sharing the same bare ref', async () => {
    mockProjects.push({
      id: 'proj-infra',
      tenant_id: 'tenant-1',
      slug: 'infra',
      settings: {
        statuses: [{ id: 'complete', label: 'Complete', color: '#22c55e', order: 1, is_completed: true }],
      },
      deleted_at: null,
    });
    mockWorkItems.push({
      id: 'infra-mig-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-infra',
      external_ref_id: 'MIG-SHARED',
      status: 'complete',
      deleted_at: null,
    });

    // db:MIG-SHARED does not exist even though infra:MIG-SHARED is complete
    const res = await evaluateTransitionGuardsWithPrerequisites({
      tenantId: 'tenant-1',
      item: { status: 'not_started', metadata: { depends_on_ref: ['sunshade-db-platform:MIG-SHARED', 'infra:MIG-SHARED'] } },
      newStatus: 'in_progress',
      projectSettings: appSettings,
    });
    expect(res.allowed).toBe(false);
    expect(res.violations[0]).toContain('sunshade-db-platform:MIG-SHARED');
    expect(res.violations[0]).not.toContain('infra:MIG-SHARED');
  });

  it('rejects ambiguous unqualified bare prerequisite references present in multiple projects', async () => {
    mockProjects.push({
      id: 'proj-other',
      tenant_id: 'tenant-1',
      slug: 'other-proj',
      settings: {
        statuses: [{ id: 'complete', label: 'Complete', color: '#22c55e', order: 1, is_completed: true }],
      },
      deleted_at: null,
    });
    mockWorkItems.push({
      id: 'other-mig-102',
      tenant_id: 'tenant-1',
      project_id: 'proj-other',
      external_ref_id: 'MIG-102',
      status: 'complete',
      deleted_at: null,
    });

    const res = await evaluateTransitionGuardsWithPrerequisites({
      tenantId: 'tenant-1',
      item: { status: 'not_started', metadata: { depends_on_ref: 'MIG-102' } },
      newStatus: 'in_progress',
      projectSettings: appSettings,
    });
    expect(res.allowed).toBe(false);
    expect(res.violations[0]).toContain('MIG-102');
  });

  it('respects project settings is_completed=false even when status id is "complete"', async () => {
    mockProjects.push({
      id: 'proj-nonterminal',
      tenant_id: 'tenant-1',
      slug: 'custom-nonterminal',
      settings: {
        statuses: [
          { id: 'complete', label: 'Complete (needs QA)', color: '#f59e0b', order: 1, is_completed: false },
          { id: 'verified', label: 'Verified', color: '#22c55e', order: 2, is_completed: true },
        ],
      },
      deleted_at: null,
    });
    mockWorkItems.push({
      id: 'nt-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-nonterminal',
      external_ref_id: 'NT-1',
      status: 'complete',
      deleted_at: null,
    });

    const res = await evaluateTransitionGuardsWithPrerequisites({
      tenantId: 'tenant-1',
      item: { status: 'not_started', metadata: { depends_on_ref: 'custom-nonterminal:NT-1' } },
      newStatus: 'in_progress',
      projectSettings: appSettings,
    });
    expect(res.allowed).toBe(false);
    expect(res.violations[0]).toContain('custom-nonterminal:NT-1');
  });

  it('enforces $prerequisite_complete in handleBulkUpdateItems for shared and per-item update formats', async () => {
    mockProjects.push({
      id: 'proj-app',
      tenant_id: 'tenant-1',
      slug: 'app-proj',
      settings: appSettings,
      deleted_at: null,
    });
    mockWorkItems.push({
      id: 'app-task-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-app',
      external_ref_id: 'TASK-APP-1',
      item_type: 'task',
      status: 'not_started',
      title: 'Blocked task',
      metadata: { depends_on_ref: 'MIG-101' },
      deleted_at: null,
    });

    // Shared-update format
    const sharedRes = await handleBulkUpdateItems('tenant-1', {
      ids: ['app-task-1'],
      updates: { status: 'in_progress' },
    });
    expect(sharedRes.success).toBe(false);
    expect(sharedRes.status).toBe(422);
    expect(sharedRes.code).toBe('GUARD_REJECTED');
    expect(sharedRes.error).toContain('MIG-101');

    // Per-item-update format
    const perItemRes = await handleBulkUpdateItems('tenant-1', {
      items: [{ id: 'app-task-1', status: 'in_progress' }],
    });
    expect(perItemRes.success).toBe(false);
    expect(perItemRes.status).toBe(422);
    expect(perItemRes.code).toBe('GUARD_REJECTED');
    expect(perItemRes.error).toContain('MIG-101');
  });
});
