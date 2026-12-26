import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  deepMergeMetadata,
  isInitialStatus,
  getProjectInitialStatus,
  resolveIngestItemPayload,
  mergeIngestConflicts,
} from '@/lib/ingest-merge';
import { POST as ingestHandler } from '@/app/api/v1/items/ingest/route';
import { supabaseAdmin } from '@/lib/db';

vi.mock('@/lib/db', () => ({ supabaseAdmin: { from: vi.fn() } }));
vi.mock('@/lib/notifications', () => ({
  dispatchItemNotifications: vi.fn().mockResolvedValue(undefined),
  getTenantMemberRecipients: vi.fn().mockResolvedValue({ resolve: vi.fn() }),
}));

const projectSettings = {
  schema_version: '1.0',
  hierarchy: [
    { type: 'epic', label: 'Epic', level: 1, allowed_parents: [] },
    { type: 'story', label: 'Story', level: 2, allowed_parents: ['epic'] },
    { type: 'task', label: 'Task', level: 3, allowed_parents: ['story', 'epic'] },
  ],
  statuses: [
    { id: 'backlog', label: 'Backlog', color: '#94a3b8', order: 1, lifecycle_category: 'unstarted' },
    { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2, lifecycle_category: 'execution' },
    { id: 'in_review', label: 'In Review', color: '#f59e0b', order: 3, lifecycle_category: 'verification' },
    { id: 'complete', label: 'Complete', color: '#22c55e', order: 4, lifecycle_category: 'terminal', is_completed: true },
  ],
};

describe('ingest-merge helper (TASK-TRK-INGEST-PATCH-MERGE)', () => {
  it('deep-merges nested metadata JSONB while preserving omitted keys', () => {
    const existing = {
      story_points: 5,
      origin_agent: 'Gemini',
      custom: { keep_me: true, nested: { a: 1, b: 2 } },
      tags: ['alpha', 'beta'],
    };
    const incoming = {
      priority: 'High',
      custom: { added: 'yes', nested: { b: 99 } },
      tags: ['gamma'],
      omitted: undefined,
    };

    const merged = deepMergeMetadata(existing, incoming);
    expect(merged).toEqual({
      story_points: 5,
      origin_agent: 'Gemini',
      priority: 'High',
      custom: { keep_me: true, added: 'yes', nested: { a: 1, b: 99 } },
      tags: ['gamma'],
    });
    // Does not mutate source objects
    expect(existing.custom.nested.b).toBe(2);
  });

  it('ignores prototype pollution keys in deepMergeMetadata', () => {
    const incoming = JSON.parse('{"__proto__":{"polluted":true},"safe":1}');
    const merged = deepMergeMetadata({}, incoming);
    expect(merged.safe).toBe(1);
    expect(({} as any).polluted).toBeUndefined();
  });

  it('classifies initial vs non-initial statuses from defaults and project settings', () => {
    expect(getProjectInitialStatus(projectSettings)).toBe('backlog');
    expect(isInitialStatus('not_started', projectSettings)).toBe(true);
    expect(isInitialStatus('backlog', projectSettings)).toBe(true);
    expect(isInitialStatus('planned', projectSettings)).toBe(true);
    expect(isInitialStatus('pitch_backlog', projectSettings)).toBe(true);
    expect(isInitialStatus('in_progress', projectSettings)).toBe(false);
    expect(isInitialStatus('in_review', projectSettings)).toBe(false);
    expect(isInitialStatus('complete', projectSettings)).toBe(false);
    expect(isInitialStatus('published', projectSettings)).toBe(false);

    // Custom first status from settings
    const customSettings = {
      statuses: [
        { id: 'triage', order: 1 },
        { id: 'building', order: 2 },
      ],
    };
    expect(getProjectInitialStatus(customSettings)).toBe('triage');
    expect(isInitialStatus('triage', customSettings)).toBe(true);
    expect(isInitialStatus('building', customSettings)).toBe(false);
  });

  it('preserves non-initial status, assignee, parent_id, story_points, and omitted metadata under preserve_existing', () => {
    const prior = {
      id: 'item-1',
      tenant_id: 't-1',
      project_id: 'p-1',
      parent_id: 'parent-uuid-old',
      external_ref_id: 'STORY-1',
      item_type: 'story',
      status: 'in_review',
      title: 'Existing Story',
      description: 'Original description',
      assignee: 'alice',
      order_index: 2500,
      deleted_at: null,
      updated_at: '2026-10-01T12:00:00.000Z',
      metadata: {
        story_points: 5,
        pr_url: 'https://github.com/org/repo/pull/42',
        nested: { live_flag: true },
      },
    };

    const result = resolveIngestItemPayload({
      item: {
        external_ref_id: 'STORY-1',
        title: 'Existing Story',
        status: 'not_started',
        assignee: 'bob',
        parent_ref_id: 'EPIC-NEW',
        metadata: {
          story_points: 8,
          priority: 'High',
          nested: { source: 'reingest' },
        },
      },
      prior,
      mergeStrategy: 'preserve_existing',
      resolvedExternalRefId: 'STORY-1',
      resolvedIncomingParentId: 'parent-uuid-new',
      existingParentRef: 'EPIC-OLD',
      tenantId: 't-1',
      projectId: 'p-1',
      settings: projectSettings,
      defaultType: 'task',
      defaultStatus: 'backlog',
      currentOrder: 5000,
      nowIso: '2026-10-02T12:00:00.000Z',
    });

    expect(result.itemPayload.status).toBe('in_review');
    expect(result.itemPayload.assignee).toBe('alice');
    expect(result.itemPayload.parent_id).toBe('parent-uuid-old');
    expect(result.itemPayload.description).toBe('Original description');
    expect(result.itemPayload.order_index).toBe(2500);
    expect(result.itemPayload.metadata.story_points).toBe(5);
    expect(result.itemPayload.metadata.pr_url).toBe('https://github.com/org/repo/pull/42');
    expect(result.itemPayload.metadata.priority).toBe('High');
    expect(result.itemPayload.metadata.nested).toEqual({ live_flag: true, source: 'reingest' });

    expect(result.discrepancies.map((d) => d.reason).sort()).toEqual([
      'ASSIGNEE_OVERRIDE_BLOCKED',
      'PARENT_REPARENT_BLOCKED',
      'STALE_STATUS_REGRESSION',
      'STORY_POINTS_CHANGE_ON_ACTIVE_ITEM',
    ]);
    expect(result.itemPayload.metadata.ingest_conflicts).toHaveLength(4);
  });

  it('replaces fields and metadata wholesale when merge_strategy is overwrite', () => {
    const prior = {
      id: 'item-1',
      tenant_id: 't-1',
      project_id: 'p-1',
      parent_id: 'parent-uuid-old',
      external_ref_id: 'STORY-1',
      item_type: 'story',
      status: 'complete',
      title: 'Old Title',
      description: 'Old description',
      assignee: 'alice',
      order_index: 2500,
      deleted_at: null,
      updated_at: '2026-10-01T12:00:00.000Z',
      metadata: {
        story_points: 5,
        keep_only_in_preserve: true,
        ingest_conflicts: [{ field: 'status', reason: 'STALE_STATUS_REGRESSION' }],
      },
    };

    const result = resolveIngestItemPayload({
      item: {
        external_ref_id: 'STORY-1',
        title: 'Reset Title',
        status: 'not_started',
        metadata: { fresh_key: 'reset' },
      },
      prior,
      mergeStrategy: 'overwrite',
      resolvedExternalRefId: 'STORY-1',
      resolvedIncomingParentId: null,
      tenantId: 't-1',
      projectId: 'p-1',
      settings: projectSettings,
      defaultType: 'task',
      defaultStatus: 'backlog',
      currentOrder: 5000,
      nowIso: '2026-10-02T12:00:00.000Z',
    });

    expect(result.itemPayload.title).toBe('Reset Title');
    expect(result.itemPayload.status).toBe('not_started');
    expect(result.itemPayload.description).toBeNull();
    expect(result.itemPayload.assignee).toBeNull();
    expect(result.itemPayload.parent_id).toBeNull();
    expect(result.itemPayload.metadata).toEqual({ fresh_key: 'reset' });
    expect(result.discrepancies).toEqual([]);
  });

  it('preserves updated_at and reports hasChanges=false when re-ingest is a no-op', () => {
    const prior = {
      id: 'item-1',
      tenant_id: 't-1',
      project_id: 'p-1',
      parent_id: 'parent-uuid-1',
      external_ref_id: 'STORY-1',
      item_type: 'story',
      status: 'in_progress',
      title: 'Stable Story',
      description: 'Stable desc',
      assignee: 'alice',
      order_index: 1500,
      deleted_at: null,
      updated_at: '2026-10-01T00:00:00.000Z',
      metadata: { story_points: 3, custom: { a: 1 } },
    };

    const result = resolveIngestItemPayload({
      item: {
        external_ref_id: 'STORY-1',
        title: 'Stable Story',
        parent_ref_id: 'EPIC-1',
      },
      prior,
      mergeStrategy: 'preserve_existing',
      resolvedExternalRefId: 'STORY-1',
      resolvedIncomingParentId: 'parent-uuid-1',
      existingParentRef: 'EPIC-1',
      tenantId: 't-1',
      projectId: 'p-1',
      settings: projectSettings,
      defaultType: 'task',
      defaultStatus: 'backlog',
      currentOrder: 5000,
      nowIso: '2026-10-02T12:00:00.000Z',
    });

    expect(result.hasChanges).toBe(false);
    expect(result.discrepancies).toEqual([]);
    expect(result.itemPayload.updated_at).toBe('2026-10-01T00:00:00.000Z');
  });

  it('deduplicates conflicts by field when merging into metadata.ingest_conflicts', () => {
    const existing = [
      {
        external_ref_id: 'S-1',
        field: 'status',
        existing_value: 'in_review',
        incoming_value: 'not_started',
        resolution: 'preserved_existing',
        reason: 'STALE_STATUS_REGRESSION',
        detected_at: '2026-10-01T00:00:00.000Z',
      },
      {
        external_ref_id: 'S-1',
        field: 'assignee',
        existing_value: 'alice',
        incoming_value: 'bob',
        resolution: 'preserved_existing',
        reason: 'ASSIGNEE_OVERRIDE_BLOCKED',
        detected_at: '2026-10-01T00:00:00.000Z',
      },
    ];
    const merged = mergeIngestConflicts(
      existing,
      [
        {
          external_ref_id: 'S-1',
          field: 'status',
          existing_value: 'complete',
          incoming_value: 'backlog',
          resolution: 'preserved_existing',
          reason: 'STALE_STATUS_REGRESSION',
        },
      ],
      '2026-10-02T00:00:00.000Z'
    );

    expect(merged).toHaveLength(2);
    expect(merged.find((c) => c.field === 'status')?.existing_value).toBe('complete');
    expect(merged.find((c) => c.field === 'assignee')?.existing_value).toBe('alice');
  });

  it('PR-247 BUG_0001: preserves existing closed sprint history when incoming omits sprint', () => {
    const settingsWithClosedSprint = {
      ...projectSettings,
      sprint_settings: {
        sprints: [{ id: 's-1', name: 'Sprint 2026-Q1', status: 'completed' }],
      },
    };
    const isClosed = (s?: string | null) => s === 'Sprint 2026-Q1';
    const prior = {
      id: 'item-closed-sprint',
      tenant_id: 't-1',
      project_id: 'p-1',
      parent_id: null,
      external_ref_id: 'STORY-CLOSED',
      item_type: 'story',
      status: 'complete',
      title: 'Archived Sprint Story',
      description: 'Done in Q1',
      assignee: 'alice',
      order_index: 1000,
      deleted_at: null,
      updated_at: '2026-04-01T00:00:00.000Z',
      metadata: { sprint: 'Sprint 2026-Q1', story_points: 3 },
    };

    const result = resolveIngestItemPayload({
      item: {
        external_ref_id: 'STORY-CLOSED',
        title: 'Archived Sprint Story',
        description: 'Updated notes',
      },
      prior,
      mergeStrategy: 'preserve_existing',
      resolvedExternalRefId: 'STORY-CLOSED',
      resolvedIncomingParentId: null,
      tenantId: 't-1',
      projectId: 'p-1',
      settings: settingsWithClosedSprint,
      defaultType: 'task',
      defaultStatus: 'backlog',
      currentOrder: 5000,
      isSprintClosed: isClosed,
    });

    expect(result.itemPayload.metadata.sprint).toBe('Sprint 2026-Q1');
  });

  it('PR-247 BUG_0003: respects explicit execution lifecycle_category even on first column or built-in IDs', () => {
    const customActiveSettings = {
      statuses: [
        { id: 'coding', label: 'Coding', order: 1, lifecycle_category: 'execution' },
        { id: 'backlog', label: 'Backlog', order: 2, lifecycle_category: 'execution' },
        { id: 'done', label: 'Done', order: 3, lifecycle_category: 'terminal', is_completed: true },
      ],
    };
    expect(isInitialStatus('coding', customActiveSettings)).toBe(false);
    expect(isInitialStatus('backlog', customActiveSettings)).toBe(false);

    const prior = {
      id: 'item-coding',
      tenant_id: 't-1',
      project_id: 'p-1',
      parent_id: null,
      external_ref_id: 'STORY-CODING',
      item_type: 'story',
      status: 'coding',
      title: 'In Flight',
      description: null,
      assignee: 'alice',
      order_index: 1000,
      deleted_at: null,
      updated_at: '2026-10-01T00:00:00.000Z',
      metadata: { story_points: 5 },
    };

    const result = resolveIngestItemPayload({
      item: {
        external_ref_id: 'STORY-CODING',
        title: 'In Flight',
        metadata: { story_points: 8 },
      },
      prior,
      mergeStrategy: 'preserve_existing',
      resolvedExternalRefId: 'STORY-CODING',
      resolvedIncomingParentId: null,
      tenantId: 't-1',
      projectId: 'p-1',
      settings: customActiveSettings,
      defaultType: 'task',
      defaultStatus: 'coding',
      currentOrder: 2000,
    });

    expect(result.itemPayload.metadata.story_points).toBe(5);
    expect(result.discrepancies).toHaveLength(1);
    expect(result.discrepancies[0].reason).toBe('STORY_POINTS_CHANGE_ON_ACTIVE_ITEM');
  });

  it('PR-247 BUG_0004: protects legacy points/estimate aliases from shadowing on active items', () => {
    const prior = {
      id: 'item-legacy-pts',
      tenant_id: 't-1',
      project_id: 'p-1',
      parent_id: null,
      external_ref_id: 'STORY-LEGACY',
      item_type: 'story',
      status: 'in_progress',
      title: 'Legacy Estimate',
      description: null,
      assignee: 'alice',
      order_index: 1000,
      deleted_at: null,
      updated_at: '2026-10-01T00:00:00.000Z',
      metadata: { points: 5 },
    };

    const result = resolveIngestItemPayload({
      item: {
        external_ref_id: 'STORY-LEGACY',
        title: 'Legacy Estimate',
        metadata: { story_points: 8, estimate: 13 },
      },
      prior,
      mergeStrategy: 'preserve_existing',
      resolvedExternalRefId: 'STORY-LEGACY',
      resolvedIncomingParentId: null,
      tenantId: 't-1',
      projectId: 'p-1',
      settings: projectSettings,
      defaultType: 'task',
      defaultStatus: 'backlog',
      currentOrder: 2000,
    });

    expect(result.itemPayload.metadata.points).toBe(5);
    expect(result.itemPayload.metadata.story_points).toBeUndefined();
    expect(result.itemPayload.metadata.estimate).toBeUndefined();
    expect(result.discrepancies.map((d) => d.field).sort()).toEqual([
      'metadata.estimate',
      'metadata.story_points',
    ]);
  });

  it('PR-247 BUG_0008: clears obsolete conflict when a later import explicitly agrees with the live value', () => {
    const prior = {
      id: 'item-reconciled',
      tenant_id: 't-1',
      project_id: 'p-1',
      parent_id: null,
      external_ref_id: 'STORY-REC',
      item_type: 'story',
      status: 'in_review',
      title: 'Reconciled Story',
      description: null,
      assignee: 'alice',
      order_index: 1000,
      deleted_at: null,
      updated_at: '2026-10-01T00:00:00.000Z',
      metadata: {
        ingest_conflicts: [
          {
            external_ref_id: 'STORY-REC',
            field: 'assignee',
            existing_value: 'alice',
            incoming_value: 'bob',
            resolution: 'preserved_existing',
            reason: 'ASSIGNEE_OVERRIDE_BLOCKED',
          },
        ],
      },
    };

    const result = resolveIngestItemPayload({
      item: {
        external_ref_id: 'STORY-REC',
        title: 'Reconciled Story',
        assignee: 'alice',
      },
      prior,
      mergeStrategy: 'preserve_existing',
      resolvedExternalRefId: 'STORY-REC',
      resolvedIncomingParentId: null,
      tenantId: 't-1',
      projectId: 'p-1',
      settings: projectSettings,
      defaultType: 'task',
      defaultStatus: 'backlog',
      currentOrder: 2000,
    });

    expect(result.discrepancies).toEqual([]);
    expect(result.itemPayload.metadata.ingest_conflicts).toBeUndefined();
    expect(result.hasChanges).toBe(true);
  });

  it('PR-247 SEC_0001: strips caller-supplied metadata.ingest_conflicts during ingest', () => {
    const result = resolveIngestItemPayload({
      item: {
        external_ref_id: 'STORY-SPOOF',
        title: 'Spoof Attempt',
        metadata: {
          ingest_conflicts: [
            {
              external_ref_id: 'STORY-SPOOF',
              field: 'metadata.verified_merge',
              existing_value: false,
              incoming_value: true,
              resolution: 'preserved_existing',
              reason: 'STORY_POINTS_CHANGE_ON_ACTIVE_ITEM',
            },
          ],
        },
      },
      prior: null,
      mergeStrategy: 'preserve_existing',
      resolvedExternalRefId: 'STORY-SPOOF',
      resolvedIncomingParentId: null,
      tenantId: 't-1',
      projectId: 'p-1',
      settings: projectSettings,
      defaultType: 'task',
      defaultStatus: 'backlog',
      currentOrder: 1000,
    });

    expect(result.itemPayload.metadata.ingest_conflicts).toBeUndefined();
  });
});

describe('POST /api/v1/items/ingest merge_strategy integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function setupMock(priorRow: any, onUpsert?: (payload: any) => void) {
    const mockTenant = { id: 'tenant-1', slug: 'sunshade' };
    const mockProject = {
      id: 'proj-1',
      tenant_id: mockTenant.id,
      slug: 'portfolio',
      settings: projectSettings,
    };

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                is: vi.fn(() => ({
                  single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
                })),
                single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        return {
          select: vi.fn((cols?: string) => {
            if (cols === 'order_index') {
              return {
                eq: vi.fn(() => ({
                  is: vi.fn(() => ({
                    order: vi.fn(() => ({
                      limit: vi.fn(() => ({
                        single: vi.fn().mockResolvedValue({ data: { order_index: 1000 }, error: null }),
                      })),
                    })),
                  })),
                })),
              };
            }
            return {
              eq: vi.fn(() => ({
                in: vi.fn().mockResolvedValue({ data: priorRow ? [priorRow] : [], error: null }),
              })),
            };
          }),
          upsert: vi.fn((payload: any) => {
            onUpsert?.(payload);
            return {
              select: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({
                  data: { id: priorRow?.id || 'new-id', ...payload },
                  error: null,
                }),
              })),
            };
          }),
        } as any;
      }
      if (table === 'audit_logs') {
        return {
          insert: vi.fn(() => ({
            select: vi.fn().mockResolvedValue({ data: [], error: null }),
          })),
        } as any;
      }
      return {} as any;
    });
  }

  it('rejects invalid merge_strategy with HTTP 400', async () => {
    setupMock(null);
    const req = new NextRequest('http://localhost:3000/api/v1/items/ingest', {
      method: 'POST',
      headers: { Authorization: 'Bearer tk_live_test' },
      body: JSON.stringify({
        project_slug: 'portfolio',
        merge_strategy: 'clobber_all',
        items: [{ title: 'Item' }],
      }),
    });
    const res = await ingestHandler(req);
    expect(res.status).toBe(400);
  });

  it('defaults to preserve_existing and preserves omitted metadata and complete status', async () => {
    const prior = {
      id: 'item-complete',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      external_ref_id: 'STORY-COMPLETE',
      item_type: 'story',
      status: 'complete',
      title: 'Finished Story',
      description: 'Keep this description',
      assignee: 'tympollack',
      order_index: 1000,
      parent_id: null,
      deleted_at: null,
      updated_at: '2026-10-01T00:00:00.000Z',
      metadata: {
        story_points: 5,
        pr_url: 'https://github.com/org/repo/pull/99',
        custom_nested: { preserved: true },
      },
    };
    let captured: any = null;
    setupMock(prior, (p) => {
      captured = p;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items/ingest', {
      method: 'POST',
      headers: { Authorization: 'Bearer tk_live_test' },
      body: JSON.stringify({
        project_slug: 'portfolio',
        items: [
          {
            external_ref_id: 'STORY-COMPLETE',
            title: 'Finished Story',
            status: 'not_started',
            metadata: { custom_nested: { added: 1 } },
          },
        ],
      }),
    });

    const res = await ingestHandler(req);
    expect(res.status).toBe(200);
    expect(captured.status).toBe('complete');
    expect(captured.description).toBe('Keep this description');
    expect(captured.assignee).toBe('tympollack');
    expect(captured.metadata.pr_url).toBe('https://github.com/org/repo/pull/99');
    expect(captured.metadata.custom_nested).toEqual({ preserved: true, added: 1 });
    expect(captured.metadata.ingest_conflicts).toHaveLength(1);
    expect(captured.metadata.ingest_conflicts[0].reason).toBe('STALE_STATUS_REGRESSION');
  });

  it('skips upsert completely when re-ingesting identical item under preserve_existing', async () => {
    const prior = {
      id: 'item-noop',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      external_ref_id: 'STORY-NOOP',
      item_type: 'story',
      status: 'in_progress',
      title: 'Already Active',
      description: 'Keep me',
      assignee: 'alice',
      order_index: 1000,
      parent_id: null,
      deleted_at: null,
      updated_at: '2026-10-01T00:00:00.000Z',
      metadata: { story_points: 3 },
    };
    const upsertSpy = vi.fn();
    setupMock(prior, upsertSpy);

    const req = new NextRequest('http://localhost:3000/api/v1/items/ingest', {
      method: 'POST',
      headers: { Authorization: 'Bearer tk_live_test' },
      body: JSON.stringify({
        project_slug: 'portfolio',
        items: [{ external_ref_id: 'STORY-NOOP', title: 'Already Active' }],
      }),
    });

    const res = await ingestHandler(req);
    expect(res.status).toBe(200);
    expect(upsertSpy).not.toHaveBeenCalled();
    const json = await res.json();
    expect(json.items[0].updated_at).toBe('2026-10-01T00:00:00.000Z');
  });

  it('replaces status and metadata when merge_strategy is explicitly overwrite', async () => {
    const prior = {
      id: 'item-reset',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      external_ref_id: 'STORY-RESET',
      item_type: 'story',
      status: 'in_review',
      title: 'Old Title',
      description: 'Old Desc',
      assignee: 'alice',
      order_index: 1000,
      parent_id: null,
      deleted_at: null,
      updated_at: '2026-10-01T00:00:00.000Z',
      metadata: { old_key: 'gone' },
    };
    let captured: any = null;
    setupMock(prior, (p) => {
      captured = p;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items/ingest', {
      method: 'POST',
      headers: { Authorization: 'Bearer tk_live_test' },
      body: JSON.stringify({
        project_slug: 'portfolio',
        merge_strategy: 'overwrite',
        items: [
          {
            external_ref_id: 'STORY-RESET',
            title: 'Reset Title',
            status: 'not_started',
            metadata: { new_key: 'fresh' },
          },
        ],
      }),
    });

    const res = await ingestHandler(req);
    expect(res.status).toBe(200);
    expect(captured.status).toBe('not_started');
    expect(captured.description).toBeNull();
    expect(captured.assignee).toBeNull();
    expect(captured.metadata).toEqual({ new_key: 'fresh' });
  });
});
