import { describe, it, expect, vi, beforeEach } from 'vitest';

let mockWorkItems: any[] = [];
let mockSprints: any[] = [];
const updatedWorkItems: any[] = [];
const insertedWorkItems: any[] = [];
const updatedSprints: any[] = [];

function createChain(rows: any[], table: string) {
  const filters: Array<[string, any]> = [];
  const isNullCols: string[] = [];
  let mode: 'select' | 'update' | 'insert' = 'select';
  let payload: any = null;
  const rangeBounds: [number, number] | null = null;
  const resolveRows = () => {
    const filtered = rows.filter(
      (r) =>
        filters.every(([c, v]) => r[c] === v) &&
        isNullCols.every((c) => r[c] === null || r[c] === undefined)
    );
    return rangeBounds ? filtered.slice(rangeBounds[0], rangeBounds[1] + 1) : filtered;
  };

  const q: any = {
    select: () => q,
    update: (p: any) => {
      mode = 'update';
      payload = p;
      return q;
    },
    insert: (p: any) => {
      mode = 'insert';
      payload = p;
      return q;
    },
    eq: (col: string, val: any) => {
      filters.push([col, val]);
      return q;
    },
    is: (col: string, val: any) => {
      if (val === null) isNullCols.push(col);
      return q;
    },
    order: (col: string, opts?: { ascending?: boolean }) => {
      const asc = opts?.ascending !== false;
      rows = [...rows].sort((a, b) => {
        const av = String(a[col] ?? '');
        const bv = String(b[col] ?? '');
        return asc ? av.localeCompare(bv) : bv.localeCompare(av);
      });
      return q;
    },
    range: async (from: number, to: number) => {
      const filtered = rows.filter(
        (r) =>
          filters.every(([c, v]) => r[c] === v) &&
          isNullCols.every((c) => r[c] === null || r[c] === undefined)
      );
      return { data: filtered.slice(from, to + 1), error: null };
    },
    maybeSingle: async () => {
      if (mode === 'update') {
        const match = rows.find((r) => filters.every(([c, v]) => r[c] === v));
        if (!match) return { data: null, error: null };
        const updated = { ...match, ...payload };
        if (table === 'work_items') {
          updatedWorkItems.push(updated);
          Object.assign(match, payload);
        }
        if (table === 'sprints') updatedSprints.push(updated);
        return { data: updated, error: null };
      }
      const match = resolveRows()[0];
      return { data: match ?? null, error: null };
    },
    single: async () => {
      if (mode === 'insert') {
        const created = { id: `def-${insertedWorkItems.length + 1}`, ...payload };
        insertedWorkItems.push(created);
        if (table === 'work_items') mockWorkItems.push(created);
        return { data: created, error: null };
      }
      const match = rows.find((r) => filters.every(([c, v]) => r[c] === v));
      return { data: match ?? null, error: null };
    },
    then: (resolve: any, reject: any) => {
      if (mode === 'update') {
        const match = rows.find((r) => filters.every(([c, v]) => r[c] === v));
        if (match) {
          const updated = { ...match, ...payload };
          if (table === 'sprints') updatedSprints.push(updated);
          if (table === 'work_items') updatedWorkItems.push(updated);
        }
        return Promise.resolve({ data: null, error: null }).then(resolve, reject);
      }
      return Promise.resolve({ data: resolveRows(), error: null }).then(resolve, reject);
    },
  };
  return q;
}

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table === 'work_items') return createChain(mockWorkItems, table);
      if (table === 'sprints') return createChain(mockSprints, table);
      return createChain([], table);
    },
  },
}));

vi.mock('@/lib/audit-log', () => ({
  recordBulkAuditLogs: vi.fn(async () => {}),
}));

import { attributeIncidentToCommit, normalizeReleaseSha } from '@/lib/observability/incidentAttribution';
import { extractObservabilityAlert } from '@/lib/webhooks/observability';

describe('incidentAttribution & release SHA correlation', () => {
  beforeEach(() => {
    updatedWorkItems.length = 0;
    insertedWorkItems.length = 0;
    updatedSprints.length = 0;
    mockSprints = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        tenant_id: 'tenant-1',
        name: 'Sprint 2027-Q1',
        metadata: {},
        deleted_at: null,
      },
    ];
    mockWorkItems = [
      {
        id: 'story-1',
        tenant_id: 'tenant-1',
        project_id: 'proj-1',
        external_ref_id: 'STORY-TRK-99',
        item_type: 'story',
        status: 'complete',
        title: 'Ship new API endpoint',
        sprint_id: '11111111-1111-4111-8111-111111111111',
        metadata: {
          commit_hash: 'abc12345deadbeef',
          deployed_at: '2026-12-25T16:50:00Z',
          deployment_id: 'dpl_999',
        },
        deleted_at: null,
      },
    ];
  });

  it('normalizes release SHAs from Sentry/semver tags', () => {
    expect(normalizeReleaseSha('sunshade-tracker@abc12345deadbeef')).toBe('abc12345deadbeef');
    expect(normalizeReleaseSha('v1.2.3+deadbeef')).toBe('deadbeef');
    expect(normalizeReleaseSha('ABC1234')).toBe('abc1234');
    expect(normalizeReleaseSha('no-sha-here')).toBeNull();
  });

  it('reopens matched story, flags sprint unstable, and creates linked P0 regression defect from Sentry alert', async () => {
    const alert = extractObservabilityAlert({
      action: 'triggered',
      data: {
        issue: {
          id: 'SENTRY-42',
          title: 'TypeError: Cannot read properties of undefined',
          permalink: 'https://sentry.io/issues/42',
          culprit: 'api/v1/items',
          level: 'error',
        },
        event: {
          release: 'sunshade-tracker@abc12345deadbeef',
          timestamp: Math.floor(new Date('2026-12-25T17:00:00Z').getTime() / 1000),
          exception: {
            values: [
              {
                type: 'TypeError',
                value: 'undefined is not an object',
                stacktrace: { frames: [{ function: 'handler', filename: 'route.ts', lineno: 42 }] },
              },
            ],
          },
        },
      },
    });

    const res = await attributeIncidentToCommit({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      projectSettings: {
        schema_version: '1.0',
        hierarchy: [
          { type: 'story', label: 'Story', level: 1, allowed_parents: [] },
          { type: 'bug', label: 'Bug', level: 2, allowed_parents: ['story'] },
        ],
        statuses: [
          { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 1 },
          { id: 'complete', label: 'Complete', color: '#22c55e', order: 2, is_completed: true },
        ],
        custom_fields: [],
      },
      alert,
    });

    expect(res.attributed).toBe(true);
    expect(res.matchedItems).toHaveLength(1);
    expect(res.matchedItems[0].status).toBe('in_progress');
    expect(res.matchedItems[0].metadata.incident_active).toBe(true);
    expect(res.matchedItems[0].metadata.rollback_recommended).toBe(true);
    expect(res.flaggedSprintIds).toEqual(['11111111-1111-4111-8111-111111111111']);
    expect(updatedSprints[0].metadata.unstable).toBe(true);
    expect(insertedWorkItems).toHaveLength(1);
    expect(insertedWorkItems[0].parent_id).toBe('story-1');
    expect(insertedWorkItems[0].title).toBe('[P0 Regression] Incident detected on commit abc12345');
    expect(insertedWorkItems[0].metadata.priority).toBe('P0');
    expect(insertedWorkItems[0].description).toContain('https://sentry.io/issues/42');
  });

  it('correlates Axiom alerts via deployment_id', async () => {
    const alert = extractObservabilityAlert({
      source: 'axiom',
      service: 'tracker-api',
      name: '500 Spike',
      deployment_id: 'dpl_999',
      permalink: 'https://app.axiom.co/query/123',
      timestamp: '2026-12-25T17:10:00Z',
    });

    const res = await attributeIncidentToCommit({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      alert,
    });

    expect(res.attributed).toBe(true);
    expect(insertedWorkItems[0].metadata.deployment_id).toBe('dpl_999');
  });

  it('returns attributed: false when no commit SHA or deployment ID matches', async () => {
    const alert = extractObservabilityAlert({
      source: 'axiom',
      service: 'tracker-api',
      name: 'Unrelated Spike',
      commit_sha: '000000000000',
    });

    const res = await attributeIncidentToCommit({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      alert,
    });

    expect(res.attributed).toBe(false);
    expect(insertedWorkItems).toHaveLength(0);
  });

  it('creates one distinct regression defect per matched parent and increments each once on repeat delivery', async () => {
    mockWorkItems.push({
      id: 'story-2',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      external_ref_id: 'STORY-TRK-100',
      item_type: 'story',
      status: 'complete',
      title: 'Second story in same release',
      metadata: { commit_hash: 'abc12345deadbeef' },
      deleted_at: null,
    });

    const alert = extractObservabilityAlert({
      source: 'sentry',
      incident_id: 'SENTRY-MULTI',
      title: 'Crash on checkout',
      commit_sha: 'abc12345deadbeef',
    });

    const first = await attributeIncidentToCommit({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      alert,
    });
    expect(first.matchedItems).toHaveLength(2);
    expect(insertedWorkItems).toHaveLength(2);
    expect(insertedWorkItems.map((d) => d.parent_id)).toEqual(['story-1', 'story-2']);
    expect(insertedWorkItems[0].external_ref_id).not.toBe(insertedWorkItems[1].external_ref_id);

    // Repeat delivery should update both defects to occurrence_count = 2 without inserting duplicates
    const second = await attributeIncidentToCommit({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      alert,
    });
    expect(insertedWorkItems).toHaveLength(2);
    expect(second.createdDefects).toHaveLength(2);
    expect(second.createdDefects.every((d) => d.metadata.occurrence_count === 2)).toBe(true);
  });

  it('paginates work_items past 1,000 rows to attribute late-page items', async () => {
    mockWorkItems = [];
    for (let i = 0; i < 1205; i++) {
      mockWorkItems.push({
        id: `item-${String(i).padStart(4, '0')}`,
        tenant_id: 'tenant-1',
        project_id: 'proj-1',
        external_ref_id: `STORY-${i}`,
        item_type: 'story',
        status: 'complete',
        title: `Story ${i}`,
        metadata: i === 1150 ? { commit_hash: 'fedcba987654' } : {},
        deleted_at: null,
      });
    }

    const alert = extractObservabilityAlert({
      source: 'axiom',
      incident_id: 'AXIOM-LATE',
      title: 'Late page alert',
      commit_sha: 'fedcba987654',
    });

    const res = await attributeIncidentToCommit({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      alert,
    });
    expect(res.attributed).toBe(true);
    expect(res.matchedItems.map((m) => m.external_ref_id)).toEqual(['STORY-1150']);
  });

  it('places regression defect at root with valid hierarchy type when matched item is a leaf subtask', async () => {
    mockWorkItems = [
      {
        id: 'sub-1',
        tenant_id: 'tenant-1',
        project_id: 'proj-1',
        external_ref_id: 'SUB-1',
        item_type: 'subtask',
        status: 'complete',
        title: 'Leaf subtask',
        metadata: { commit_hash: '123456789abc' },
        deleted_at: null,
      },
    ];
    const softwareHierarchy = {
      schema_version: '1.0',
      hierarchy: [
        { type: 'epic', label: 'Epic', level: 0, allowed_parents: [] },
        { type: 'story', label: 'Story', level: 1, allowed_parents: ['epic'] },
        { type: 'subtask', label: 'Subtask', level: 2, allowed_parents: ['story'] },
      ],
      statuses: [
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 1 },
        { id: 'complete', label: 'Complete', color: '#22c55e', order: 2, is_completed: true },
      ],
      custom_fields: [],
    };

    const alert = extractObservabilityAlert({
      source: 'sentry',
      incident_id: 'LEAF-1',
      title: 'Leaf regression',
      commit_sha: '123456789abc',
    });

    const res = await attributeIncidentToCommit({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      projectSettings: softwareHierarchy,
      alert,
    });

    expect(res.attributed).toBe(true);
    expect(insertedWorkItems).toHaveLength(1);
    expect(insertedWorkItems[0].parent_id).toBeNull();
    expect(insertedWorkItems[0].item_type).toBe('epic');
    expect(insertedWorkItems[0].metadata.attributed_item_id).toBe('sub-1');
    expect(insertedWorkItems[0].metadata.attributed_parent_ref).toBe('SUB-1');
  });
});
