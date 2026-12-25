import { describe, it, expect, vi, beforeEach } from 'vitest';

let mockProjects: any[] = [];
let mockInsertedItems: any[] = [];

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: (table: string) => {
      const filters: Array<[string, any]> = [];
      let isNullCols: string[] = [];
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
        insert: (record: any) => {
          const inserted = { id: `created-${mockInsertedItems.length + 1}`, ...record };
          mockInsertedItems.push(inserted);
          return {
            select: () => ({
              single: async () => ({ data: inserted, error: null }),
            }),
          };
        },
        maybeSingle: async () => {
          if (table === 'projects') {
            const matched = mockProjects.find((p) => {
              const matchesEq = filters.every(([c, v]) => p[c] === v);
              const matchesNull = isNullCols.every((c) => p[c] === null || p[c] === undefined);
              return matchesEq && matchesNull;
            });
            return { data: matched ?? null, error: null };
          }
          return { data: null, error: null };
        },
        then: (resolve: any, reject: any) =>
          Promise.resolve({ data: [], error: null }).then(resolve, reject),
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
});
