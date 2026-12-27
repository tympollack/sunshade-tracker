import { describe, it, expect, vi, beforeEach } from 'vitest';

let mockProjects: any[] = [];
let mockWorkItems: any[] = [];
let mockInsertedItems: any[] = [];
let mockInsertedComments: any[] = [];
let mockUpdatedItems: Array<{ id?: string; payload: any }> = [];

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: (table: string) => {
      const filters: Array<[string, any]> = [];
      const isNullCols: string[] = [];
      let pendingUpdate: any = null;
      const builder: any = {
        select: () => builder,
        eq: (col: string, val: any) => {
          filters.push([col, val]);
          return builder;
        },
        is: (col: string, val: any) => {
          if (val === null) isNullCols.push(col);
          return builder;
        },
        update: (payload: any) => {
          pendingUpdate = payload;
          return builder;
        },
        insert: (record: any) => {
          if (table === 'work_item_comments') {
            mockInsertedComments.push(record);
            return Promise.resolve({ data: record, error: null });
          }
          const inserted = { id: `created-${mockInsertedItems.length + 1}`, ...record };
          mockInsertedItems.push(inserted);
          return {
            select: () => ({
              single: async () => ({ data: inserted, error: null }),
            }),
          };
        },
        maybeSingle: async () => {
          const sourceRows =
            table === 'projects' ? mockProjects : table === 'work_items' ? mockWorkItems : [];
          const matched = sourceRows.find((r) => {
            const matchesEq = filters.every(([c, v]) => r[c] === v);
            const matchesNull = isNullCols.every((c) => r[c] === null || r[c] === undefined);
            return matchesEq && matchesNull;
          });
          return { data: matched ?? null, error: null };
        },
        then: (resolve: any, reject: any) => {
          if (pendingUpdate && table === 'work_items') {
            const idFilter = filters.find(([c]) => c === 'id')?.[1];
            mockUpdatedItems.push({ id: idFilter, payload: pendingUpdate });
            const row = mockWorkItems.find((r) => filters.every(([c, v]) => r[c] === v));
            if (row) Object.assign(row, pendingUpdate);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve, reject);
        },
      };
      return builder;
    },
  },
}));

import { emitCrossProjectEvent, MAX_CROSS_PROJECT_DEPTH } from '@/lib/automation/crossProjectBus';
import { executeProjectAutomations } from '@/lib/automation-engine';

describe('crossProjectBus & emit_cross_project_event', () => {
  beforeEach(() => {
    mockInsertedItems = [];
    mockInsertedComments = [];
    mockUpdatedItems = [];
    mockWorkItems = [];
    mockProjects = [
      {
        id: 'proj-db',
        tenant_id: 'tenant-1',
        slug: 'sunshade-db-platform',
        name: 'DB Platform',
        deleted_at: null,
        settings: {
          schema_version: '1.0',
          hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
          statuses: [
            { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
            { id: 'complete', label: 'Complete', color: '#22c55e', order: 2, is_completed: true },
          ],
          custom_fields: [],
          automations: [
            {
              id: 'rule-emit-migration',
              name: 'Notify Hub on migration completion',
              enabled: true,
              trigger: { event: 'status_transition', status: 'complete' },
              actions: [
                {
                  type: 'emit_cross_project_event',
                  target_project_slug: 'sunshade-hub',
                  event: 'dependency_migrated',
                  payload: { migration_ref: '{{item.external_ref_id}}' },
                },
              ],
            },
          ],
        },
      },
      {
        id: 'proj-hub',
        tenant_id: 'tenant-1',
        slug: 'sunshade-hub',
        name: 'SunShade Hub',
        deleted_at: null,
        settings: {
          schema_version: '1.0',
          hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
          statuses: [{ id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 }],
          custom_fields: [],
          automations: [
            {
              id: 'rule-spawn-verify',
              name: 'Spawn verification task on dependency_migrated',
              enabled: true,
              trigger: { event: 'dependency_migrated' },
              actions: [
                {
                  type: 'create_item',
                  item_type: 'task',
                  title: 'Verify migration {{migration_ref}} in Hub',
                  status: 'not_started',
                  metadata: { source_migration: '{{migration_ref}}' },
                },
              ],
            },
          ],
        },
      },
      {
        id: 'proj-foreign',
        tenant_id: 'tenant-2',
        slug: 'foreign-hub',
        name: 'Foreign Hub',
        deleted_at: null,
        settings: {
          schema_version: '1.0',
          hierarchy: [],
          statuses: [],
          custom_fields: [],
          automations: [],
        },
      },
    ];
  });

  it('spawns a verification task in sunshade-hub when a migration completes in sunshade-db-platform', async () => {
    const migrationItem: any = {
      id: 'item-mig-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-db',
      external_ref_id: 'MIG-2027-01',
      item_type: 'task',
      status: 'complete',
      title: 'Add automation recipes table',
      order_index: 1000,
      metadata: {},
    };

    const res = await executeProjectAutomations({
      tenantId: 'tenant-1',
      projectId: 'proj-db',
      settings: mockProjects[0].settings,
      items: [migrationItem],
      itemMutationSnapshots: [
        { item: migrationItem, prior: { ...migrationItem, status: 'in_progress', deleted_at: null } },
      ],
      eventType: 'status_transition',
    });

    expect(res?.executedRuleIds).toContain('rule-emit-migration');
    expect(mockInsertedItems).toHaveLength(1);
    expect(mockInsertedItems[0].project_id).toBe('proj-hub');
    expect(mockInsertedItems[0].tenant_id).toBe('tenant-1');
    expect(mockInsertedItems[0].title).toBe('Verify migration MIG-2027-01 in Hub');
    expect(mockInsertedItems[0].metadata.source_migration).toBe('MIG-2027-01');
  });

  it('rejects cross-tenant target projects', async () => {
    const busRes = await emitCrossProjectEvent({
      tenantId: 'tenant-1',
      sourceProjectId: 'proj-db',
      targetProjectSlug: 'foreign-hub',
      event: 'dependency_migrated',
      payload: { migration_ref: 'MIG-1' },
    });

    expect(busRes.dispatched).toBe(false);
    expect(busRes.skippedReason).toBe('TARGET_NOT_FOUND_IN_TENANT');
    expect(mockInsertedItems).toHaveLength(0);
  });

  it('stops recursion once MAX_CROSS_PROJECT_DEPTH is reached', async () => {
    const busRes = await emitCrossProjectEvent({
      tenantId: 'tenant-1',
      sourceProjectId: 'proj-db',
      targetProjectSlug: 'sunshade-hub',
      event: 'dependency_migrated',
      depth: MAX_CROSS_PROJECT_DEPTH,
    });

    expect(busRes.dispatched).toBe(false);
    expect(busRes.skippedReason).toBe('MAX_DEPTH_EXCEEDED');
  });

  it('merges routed patch_metadata into existing destination metadata instead of wiping fields', async () => {
    mockProjects.push({
      id: 'proj-patch',
      tenant_id: 'tenant-1',
      slug: 'target-patch',
      name: 'Target Patch',
      deleted_at: null,
      settings: {
        schema_version: '1.0',
        hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
        statuses: [{ id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 }],
        custom_fields: [],
        automations: [
          {
            id: 'rule-patch-dest',
            name: 'Flag migration ready',
            enabled: true,
            trigger: { event: 'dependency_migrated' },
            actions: [
              {
                type: 'patch_metadata',
                metadata: { migration_ready: true },
              },
            ],
          },
        ],
      },
    });
    mockWorkItems.push({
      id: 'dest-item-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-patch',
      external_ref_id: 'TASK-HUB-42',
      item_type: 'task',
      status: 'not_started',
      title: 'Destination task',
      metadata: { story_points: 5, tags: ['core'] },
      deleted_at: null,
    });

    const busRes = await emitCrossProjectEvent({
      tenantId: 'tenant-1',
      sourceProjectId: 'proj-db',
      targetProjectSlug: 'target-patch',
      event: 'dependency_migrated',
      payload: { target_item_id: 'dest-item-1' },
    });

    expect(busRes.dispatched).toBe(true);
    expect(mockUpdatedItems).toHaveLength(1);
    expect(mockUpdatedItems[0].payload.metadata).toEqual({
      story_points: 5,
      tags: ['core'],
      migration_ready: true,
    });
  });

  it('reads persisted metadata before patch_metadata when executeProjectAutomations receives a synthetic payload with id', async () => {
    mockWorkItems.push({
      id: 'synth-item-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-hub',
      external_ref_id: 'TASK-SYNTH-1',
      status: 'not_started',
      metadata: { estimate: 3, owner: 'alice' },
      deleted_at: null,
    });

    await executeProjectAutomations({
      tenantId: 'tenant-1',
      projectId: 'proj-hub',
      settings: {
        schema_version: '1.0',
        hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
        statuses: [{ id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 }],
        custom_fields: [],
        automations: [
          {
            id: 'rule-synth-patch',
            name: 'Patch synthetic item',
            enabled: true,
            trigger: { event: 'dependency_migrated' },
            actions: [{ type: 'patch_metadata', metadata: { synced: true } }],
          },
        ],
      },
      items: [],
      eventType: 'dependency_migrated',
      eventPayload: { id: 'synth-item-1' },
    });

    expect(mockUpdatedItems).toHaveLength(1);
    expect(mockUpdatedItems[0].payload.metadata).toEqual({
      estimate: 3,
      owner: 'alice',
      synced: true,
    });
  });

  it('prevents routed add_comment from posting to an item outside workspace/project scope', async () => {
    mockProjects.push({
      id: 'proj-comment-target',
      tenant_id: 'tenant-1',
      slug: 'target-comment',
      name: 'Target Comment',
      deleted_at: null,
      settings: {
        schema_version: '1.0',
        hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
        statuses: [{ id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 }],
        custom_fields: [],
        automations: [
          {
            id: 'rule-comment-dest',
            name: 'Comment on routed item',
            enabled: true,
            trigger: { event: 'dependency_migrated' },
            actions: [
              {
                type: 'add_comment',
                content: 'Cross-project update',
              },
            ],
          },
        ],
      },
    });
    mockWorkItems.push({
      id: 'foreign-item-999',
      tenant_id: 'tenant-2',
      project_id: 'proj-foreign',
      external_ref_id: 'EXT-999',
      item_type: 'task',
      status: 'not_started',
      title: 'Foreign workspace item',
      metadata: {},
      deleted_at: null,
    });

    const busRes = await emitCrossProjectEvent({
      tenantId: 'tenant-1',
      sourceProjectId: 'proj-db',
      targetProjectSlug: 'target-comment',
      event: 'dependency_migrated',
      payload: { id: 'foreign-item-999' },
    });

    expect(busRes.dispatched).toBe(true);
    expect(mockInsertedComments).toHaveLength(0);
  });
});
