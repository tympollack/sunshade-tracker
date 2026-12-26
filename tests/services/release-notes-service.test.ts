import { describe, it, expect, vi, beforeEach } from 'vitest';

let mockProjects: any[] = [];
let mockWorkItems: any[] = [];
let mockAuditLogs: any[] = [];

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
    gte: (col: string, val: any) => {
      filtered = filtered.filter((r) => new Date(r[col]).getTime() >= new Date(val).getTime());
      return q;
    },
    order: (col: string, opts?: { ascending?: boolean }) => {
      const asc = opts?.ascending !== false;
      filtered = [...filtered].sort((a, b) => {
        const av = String(a[col] ?? '');
        const bv = String(b[col] ?? '');
        return asc ? av.localeCompare(bv) : bv.localeCompare(av);
      });
      return q;
    },
    range: async (from: number, to: number) => ({
      data: filtered.slice(from, to + 1),
      error: null,
    }),
    maybeSingle: async () => ({ data: filtered[0] ?? null, error: null }),
    then: (resolve: any, reject: any) =>
      Promise.resolve({ data: filtered, error: null }).then(resolve, reject),
  };
  return q;
}

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table === 'projects') return makeQuery(mockProjects);
      if (table === 'work_items') return makeQuery(mockWorkItems);
      if (table === 'audit_logs') return makeQuery(mockAuditLogs);
      return makeQuery([]);
    },
  },
}));

import {
  getCompletedReleaseScope,
  resolveReleaseNotesConfig,
} from '@/lib/services/releaseNotesService';
import { evaluateReleaseScheduleDue } from '@/lib/services/releaseNotesSchedule';

describe('getCompletedReleaseScope', () => {
  beforeEach(() => {
    mockAuditLogs = [];
    mockProjects = [
      {
        id: 'proj-1',
        tenant_id: 'tenant-1',
        name: 'Editorial Portal',
        slug: 'editorial',
        deleted_at: null,
        settings: {
          schema_version: '1.0',
          hierarchy: [],
          statuses: [
            { id: 'draft', label: 'Draft', color: '#94a3b8', order: 1 },
            { id: 'published', label: 'Published', color: '#22c55e', order: 2, is_completed: true },
          ],
          custom_fields: [],
          release_notes_config: {
            enabled: true,
            cadence: 'weekly',
            tracked_statuses: ['published'],
            categories: ['New Capabilities', 'Refinements', 'Bug Fixes'],
            tone: 'peplink_plain',
            destinations: [],
          },
        },
      },
    ];
    mockWorkItems = [
      {
        id: 'story-1',
        tenant_id: 'tenant-1',
        project_id: 'proj-1',
        parent_id: null,
        external_ref_id: 'STORY-1',
        item_type: 'article',
        status: 'draft',
        title: 'Release Cadence Automation',
        updated_at: '2026-12-24T12:00:00Z',
        metadata: {},
        deleted_at: null,
      },
      {
        id: 'task-child',
        tenant_id: 'tenant-1',
        project_id: 'proj-1',
        parent_id: 'story-1',
        external_ref_id: 'TASK-1',
        item_type: 'deliverable',
        status: 'published',
        title: 'Added weekly schedule picker',
        updated_at: '2026-12-24T12:00:00Z',
        metadata: { completed_at: '2026-12-24T12:00:00Z' },
        deleted_at: null,
      },
      {
        id: 'task-suppressed',
        tenant_id: 'tenant-1',
        project_id: 'proj-1',
        parent_id: null,
        external_ref_id: 'TASK-INTERNAL',
        item_type: 'chore',
        status: 'published',
        title: 'Internal cleanup',
        updated_at: '2026-12-24T12:00:00Z',
        metadata: { suppress_changelog: true },
        deleted_at: null,
      },
      {
        id: 'task-deleted',
        tenant_id: 'tenant-1',
        project_id: 'proj-1',
        parent_id: null,
        external_ref_id: 'TASK-DEL',
        item_type: 'chore',
        status: 'published',
        title: 'Deleted item',
        updated_at: '2026-12-24T12:00:00Z',
        metadata: {},
        deleted_at: '2026-12-24T13:00:00Z',
      },
      {
        id: 'task-outside',
        tenant_id: 'tenant-1',
        project_id: 'proj-1',
        parent_id: null,
        external_ref_id: 'TASK-OLD',
        item_type: 'deliverable',
        status: 'published',
        title: 'Old item',
        updated_at: '2026-11-01T12:00:00Z',
        metadata: {},
        deleted_at: null,
      },
    ];
  });

  it('uses configured tracked_statuses, excludes suppressed/deleted/out-of-window items, and rolls children under parent', async () => {
    const harvest = await getCompletedReleaseScope(
      'tenant-1',
      'proj-1',
      '2026-12-18T00:00:00Z',
      '2026-12-25T23:59:59Z'
    );

    expect(harvest.totalItems).toBe(1);
    expect(harvest.items).toHaveLength(1);
    expect(harvest.items[0].id).toBe('story-1');
    expect(harvest.items[0].children).toHaveLength(1);
    expect(harvest.items[0].children[0].id).toBe('task-child');
  });

  it('uses audit_logs status transition timestamp so editing an old completion does not republish it', async () => {
    mockWorkItems = [
      {
        id: 'old-edited',
        tenant_id: 'tenant-1',
        project_id: 'proj-1',
        parent_id: null,
        external_ref_id: 'TASK-OLD-EDIT',
        item_type: 'deliverable',
        status: 'published',
        title: 'Fixed typo in title today',
        updated_at: '2026-12-24T12:00:00Z',
        metadata: {},
        deleted_at: null,
      },
    ];
    mockAuditLogs = [
      {
        id: 'log-1',
        tenant_id: 'tenant-1',
        item_id: 'old-edited',
        created_at: '2026-11-01T10:00:00Z',
        changed_fields: { status: { before: 'draft', after: 'published' } },
      },
    ];

    const harvest = await getCompletedReleaseScope(
      'tenant-1',
      'proj-1',
      '2026-12-18T00:00:00Z',
      '2026-12-25T23:59:59Z'
    );
    expect(harvest.totalItems).toBe(0);
  });

  it('paginates work_items past 1,000 rows in getCompletedReleaseScope', async () => {
    mockWorkItems = [];
    for (let i = 0; i < 1105; i++) {
      mockWorkItems.push({
        id: `item-${String(i).padStart(4, '0')}`,
        tenant_id: 'tenant-1',
        project_id: 'proj-1',
        parent_id: null,
        external_ref_id: `TASK-${i}`,
        item_type: 'deliverable',
        status: 'published',
        title: `Completed item ${i}`,
        updated_at: '2026-12-24T12:00:00Z',
        metadata: {
          completed_at: i === 1050 ? '2026-12-24T12:00:00Z' : '2026-11-01T12:00:00Z',
        },
        deleted_at: null,
      });
    }

    const harvest = await getCompletedReleaseScope(
      'tenant-1',
      'proj-1',
      '2026-12-18T00:00:00Z',
      '2026-12-25T23:59:59Z'
    );
    expect(harvest.totalItems).toBe(1);
    expect(harvest.items[0].id).toBe('item-1050');
  });

  it('preserves last_dispatched_period and last_dispatched_at so sprint_close digests do not resend daily', () => {
    const settings = {
      ...mockProjects[0].settings,
      release_notes_config: {
        ...mockProjects[0].settings.release_notes_config,
        cadence: 'sprint_close' as const,
        last_dispatched_period: 'sprint:sprint-1',
        last_dispatched_at: '2026-12-21T17:00:00Z',
        last_dispatched_window_end: '2026-12-21T12:00:00.000Z',
      },
    };
    const resolved = resolveReleaseNotesConfig(settings);
    expect(resolved.last_dispatched_period).toBe('sprint:sprint-1');
    expect(resolved.last_dispatched_at).toBe('2026-12-21T17:00:00Z');
    expect(resolved.last_dispatched_window_end).toBe('2026-12-21T12:00:00.000Z');

    const evalNextDay = evaluateReleaseScheduleDue(
      resolved,
      new Date('2026-12-22T17:00:00Z'),
      [
        {
          id: 'sprint-1',
          status: 'completed',
          completed_at: '2026-12-21T12:00:00Z',
        },
      ]
    );
    expect(evalNextDay.due).toBe(false);
    expect(evalNextDay.reason).toBe('already_dispatched');
  });
});
