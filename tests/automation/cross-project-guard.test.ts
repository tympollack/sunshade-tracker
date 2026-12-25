import { describe, it, expect, vi, beforeEach } from 'vitest';

let mockWorkItems: any[] = [];
let mockProjects: any[] = [];

function makeQuery(rows: any[]) {
  let filtered = [...rows];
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
    then: (resolve: any, reject: any) =>
      Promise.resolve({ data: filtered, error: null }).then(resolve, reject),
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
});
