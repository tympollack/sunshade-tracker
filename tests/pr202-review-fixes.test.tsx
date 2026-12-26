import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import {
  collectProjectEditableSprintDefs,
  findProjectScopedDbSprint,
  isDbSprintInProjectScope,
} from '@/lib/sprint-utils';
import { SprintRelationalService } from '@/lib/services/sprintRelationalService';
import { GET as getSprintsRoute } from '@/app/api/v1/sprints/route';
import { executeNonBlockingCompletionSideEffects } from '@/lib/service-refusal-server';
import { executeWorkspaceFieldMutation } from '@/lib/workspace-mutation-retry';
import { WorkItemInspectorDrawer } from '@/components/drawer/WorkItemInspectorDrawer';
import { POST as retryMintPOST } from '@/app/api/v1/items/[id]/retry-mint/route';
import {
  validateProtectedPolicyMetadataEdits,
  validateProtectedPolicyMetadataOnCreate,
} from '@/lib/service-refusal';
import * as authGuard from '@/lib/auth-guard';
import { supabaseAdmin } from '@/lib/db';
import type { ProjectSettings, SprintDefinition, WorkItem } from '@/types/tracker';

vi.mock('@/lib/auth-guard', () => ({
  authenticate: vi.fn(),
}));

vi.mock('@/lib/audit-log', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/audit-log')>();
  return {
    ...actual,
    recordAuditLog: vi.fn().mockResolvedValue(null),
  };
});

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
    schema: vi.fn(),
    rpc: vi.fn(),
  },
}));

vi.mock('@/app/actions/commentActions', () => ({
  getItemComments: vi.fn().mockResolvedValue({ success: true, data: [] }),
  addComment: vi.fn().mockResolvedValue({ success: true, data: null }),
  deleteComment: vi.fn().mockResolvedValue({ success: true }),
  getCommentCount: vi.fn().mockResolvedValue({ success: true, count: 0 }),
}));

describe('PR #202 Devin Review Fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('BUG_0001: Project sprint edits stay scoped away from workspace templates', () => {
    it('excludes workspace templates from project editable list and avoids borrowing template UUIDs', () => {
      const wsTemplate: SprintDefinition = {
        id: '11111111-1111-4111-8111-111111111111',
        project_id: null,
        name: 'Sprint 8',
        status: 'planned',
      };
      const projASprint: SprintDefinition = {
        id: '22222222-2222-4222-8222-222222222222',
        project_id: 'proj-a',
        name: 'Sprint 9',
        status: 'active',
      };
      const projBSprint: SprintDefinition = {
        id: '33333333-3333-4333-8333-333333333333',
        project_id: 'proj-b',
        name: 'Sprint 8',
        status: 'planned',
      };

      const editable = collectProjectEditableSprintDefs({
        dbSprints: [wsTemplate, projASprint, projBSprint],
        settingsSprints: [
          {
            id: 'local-sprint-8',
            name: 'Sprint 8',
            status: 'planned',
          },
        ],
        items: [
          {
            id: 'item-ws',
            tenant_id: 't-1',
            project_id: 'proj-a',
            title: 'Item in workspace template',
            item_type: 'task',
            status: 'not_started',
            order_index: 1000,
            metadata: { sprint: 'Workspace Only' },
            created_at: '',
            updated_at: '',
          },
        ],
        isAllProjects: false,
        currentProjectId: 'proj-a',
      });

      // Project-owned Sprint 9 and Project A's settings Sprint 8 are present,
      // and Sprint 8 keeps its local settings ID (never the workspace template UUID).
      const sprint8 = editable.find((s) => s.name === 'Sprint 8');
      expect(sprint8).toBeDefined();
      expect(sprint8?.id).toBe('local-sprint-8');
      expect(sprint8?.id).not.toBe(wsTemplate.id);
      expect(editable.some((s) => s.id === wsTemplate.id)).toBe(false);
      expect(editable.some((s) => s.id === projBSprint.id)).toBe(false);
      expect(editable.some((s) => s.id === projASprint.id)).toBe(true);

      // Even if a legacy settings entry accidentally stored the workspace template UUID,
      // findProjectScopedDbSprint & collectProjectEditableSprintDefs refuse to match the workspace template.
      const dbSprints = [wsTemplate, projASprint, projBSprint];
      expect(isDbSprintInProjectScope(wsTemplate, 'proj-a')).toBe(false);
      expect(isDbSprintInProjectScope(projASprint, 'proj-a')).toBe(true);
      expect(
        findProjectScopedDbSprint(
          dbSprints,
          { id: wsTemplate.id, name: 'Sprint 8 Renamed' },
          'proj-a'
        )
      ).toBeUndefined();
      expect(
        findProjectScopedDbSprint(
          dbSprints,
          { id: projASprint.id, name: 'Sprint 9 Renamed' },
          'proj-a'
        )?.id
      ).toBe(projASprint.id);
    });

    it('keeps items bound to a project-owned same-named sprint untouched when a workspace-wide sprint is renamed', async () => {
      const wsSprintId = 'aaaa1111-1111-4111-8111-111111111111';
      const projBSprintId = 'bbbb2222-2222-4222-8222-222222222222';
      const currentSprint = {
        id: wsSprintId,
        tenant_id: 'tenant-1',
        project_id: null,
        name: 'Sprint 8',
        status: 'planned',
        is_active: false,
      };

      const updatedWorkItemIds: string[] = [];

      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'sprints') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({ data: currentSprint, error: null }),
                }),
              }),
            }),
            update: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  select: vi.fn().mockReturnValue({
                    single: vi.fn().mockResolvedValue({
                      data: { ...currentSprint, name: 'Sprint 8 Global' },
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'work_items') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                is: vi.fn().mockResolvedValue({
                  data: [
                    {
                      id: 'item-ws-bound',
                      project_id: 'proj-a',
                      sprint_id: wsSprintId,
                      metadata: { sprint: 'Sprint 8' },
                    },
                    {
                      id: 'item-proj-b-own',
                      project_id: 'proj-b',
                      sprint_id: projBSprintId,
                      metadata: { sprint: 'Sprint 8' },
                    },
                  ],
                  error: null,
                }),
              }),
            }),
            update: vi.fn().mockReturnValue({
              eq: vi.fn((col: string, val: string) => {
                if (col === 'id') updatedWorkItemIds.push(val);
                return Promise.resolve({ error: null });
              }),
            }),
          };
        }
        return {};
      });

      const res = await SprintRelationalService.updateSprint('tenant-1', wsSprintId, {
        name: 'Sprint 8 Global',
      });

      expect(res.error).toBeNull();
      expect(updatedWorkItemIds).toEqual(['item-ws-bound']);
      expect(updatedWorkItemIds).not.toContain('item-proj-b-own');
    });
  });

  describe('BUG_0002: Workspace templates do not block legacy project sprint backfill', () => {
    it('backfills project settings sprints even when includeWorkspace returns a workspace template', async () => {
      const workspaceTemplate = {
        id: 'ws-template-1',
        tenant_id: 'tenant-1',
        project_id: null,
        name: 'Sprint 6 (Workspace)',
        status: 'planned',
        is_active: false,
      };
      const insertedRows: any[] = [];
      let sprintsSelectCount = 0;

      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'sprints') {
          return {
            select: vi.fn((fields: string) => {
              if (fields === 'id') {
                // Project existence check -> zero project-owned rows
                return {
                  eq: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                      limit: vi.fn().mockResolvedValue({ data: [], error: null }),
                    }),
                  }),
                };
              }
              sprintsSelectCount++;
              const rowsToReturn =
                sprintsSelectCount === 1
                  ? [workspaceTemplate]
                  : [workspaceTemplate, ...insertedRows];
              return {
                eq: vi.fn().mockReturnValue({
                  or: vi.fn().mockReturnValue({
                    order: vi.fn().mockResolvedValue({
                      data: rowsToReturn,
                      error: null,
                    }),
                  }),
                }),
              };
            }),
            upsert: vi.fn((rows: any[]) => {
              insertedRows.push(...rows);
              return Promise.resolve({ data: rows, error: null });
            }),
          };
        }

        if (table === 'projects') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: {
                      settings: {
                        sprint_settings: {
                          sprints: [
                            {
                              id: 'settings-sprint-5',
                              name: 'Sprint 5 (Legacy)',
                              status: 'active',
                              is_active: true,
                            },
                          ],
                        },
                      },
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }

        return {};
      });

      const res = await SprintRelationalService.listSprints('tenant-1', {
        projectId: 'proj-a',
        includeWorkspace: true,
      });

      expect(res.error).toBeNull();
      expect(insertedRows).toHaveLength(1);
      expect(insertedRows[0]).toMatchObject({
        tenant_id: 'tenant-1',
        project_id: 'proj-a',
        name: 'Sprint 5 (Legacy)',
      });
      expect(res.data?.map((s) => s.name)).toEqual([
        'Sprint 6 (Workspace)',
        'Sprint 5 (Legacy)',
      ]);
    });
  });

  describe('BUG_0003: Fetched child status edits persist and surface rejections', () => {
    const sampleSettings: ProjectSettings = {
      schema_version: '1.0',
      hierarchy: [
        { type: 'story', label: 'Story', level: 1, allowed_parents: [] },
        { type: 'task', label: 'Task', level: 2, allowed_parents: ['story'] },
      ],
      statuses: [
        { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
        { id: 'completed', label: 'Completed', color: '#22c55e', order: 3, is_completed: true },
      ],
      custom_fields: [],
    };

    const parentStory: WorkItem = {
      id: 'story-active-1',
      tenant_id: 't-1',
      project_id: 'p-1',
      external_ref_id: 'STORY-1',
      item_type: 'story',
      status: 'in_progress',
      title: 'Active Story',
      order_index: 1000,
      metadata: {},
      created_at: '',
      updated_at: '',
    };

    const coldChild: WorkItem = {
      id: 'cold-child-1',
      tenant_id: 't-1',
      project_id: 'p-1',
      parent_id: 'story-active-1',
      external_ref_id: 'TASK-COLD-1',
      item_type: 'task',
      status: 'completed',
      title: 'Cold Completed Child',
      order_index: 1100,
      metadata: { story_points: 3 },
      created_at: '',
      updated_at: '',
    };

    it('executeWorkspaceFieldMutation accepts fallbackItem when item is absent from workspace list', async () => {
      const apiFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            item: { ...coldChild, status: 'in_progress' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      const updated = await executeWorkspaceFieldMutation({
        id: coldChild.id,
        updates: { status: 'in_progress' },
        items: [parentStory],
        fallbackItem: coldChild,
        setItems: vi.fn(),
        apiFetch,
        getItemProjectSettings: () => sampleSettings,
        defaultStatuses: sampleSettings.statuses,
        triggerGuardRejection: vi.fn(),
        invalidateCapacityRetryForItem: vi.fn(),
        fetchData: vi.fn(),
        tenantSlug: 'acme',
        currentProjectId: 'p-1',
      });

      expect(apiFetch).toHaveBeenCalledWith(
        '/api/v1/items',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ id: coldChild.id, status: 'in_progress' }),
        })
      );
      expect(updated?.status).toBe('in_progress');
    });

    it('routes inspector-only child status edits through PATCH /api/v1/items, updates row on success, and shows error on rejection', async () => {
      let currentChildStatus = 'completed';
      let rejectNextPatch = false;

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        const urlStr = String(url);
        if (urlStr.includes('/api/v1/items/story-active-1')) {
          return new Response(
            JSON.stringify({
              item: parentStory,
              children: [{ ...coldChild, status: currentChildStatus }],
              parent: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (urlStr === '/api/v1/items' && init?.method === 'PATCH') {
          if (rejectNextPatch) {
            return new Response(
              JSON.stringify({
                error: 'Closed sprint item is immutable',
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            );
          }
          const body = JSON.parse(String(init.body));
          currentChildStatus = body.status;
          return new Response(
            JSON.stringify({
              item: { ...coldChild, status: currentChildStatus },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });

      await act(async () => {
        render(
          <WorkItemInspectorDrawer
            item={parentStory}
            isOpen={true}
            isExpanded={true}
            onClose={vi.fn()}
            onUpdateItem={vi.fn()}
            projectSettings={sampleSettings}
            availableStatuses={sampleSettings.statuses}
            allItems={[parentStory]}
            tenantSlug="acme"
          />
        );
      });

      const select = (await screen.findByTestId(
        'child-status-select-cold-child-1'
      )) as HTMLSelectElement;
      expect(select.value).toBe('completed');

      // 1. Successful update persists and updates the associated child row
      await act(async () => {
        fireEvent.change(select, { target: { value: 'in_progress' } });
      });

      await waitFor(() => {
        expect(select.value).toBe('in_progress');
      });

      // 2. Rejection surfaces inline error banner and keeps previous status
      rejectNextPatch = true;
      await act(async () => {
        fireEvent.change(select, { target: { value: 'not_started' } });
      });

      await waitFor(() => {
        expect(screen.getByTestId('associated-tasks-error')).toHaveTextContent(
          'Closed sprint item is immutable'
        );
      });
      expect(select.value).toBe('in_progress');
    });
  });

  describe('SEC_0001: Mint retry verifies completion flow authorization', () => {
    const projectSettings: ProjectSettings = {
      schema_version: '1.0',
      custom_fields: [],
      statuses: [
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2, is_completed: false },
        { id: 'complete', label: 'Complete', color: '#22c55e', order: 4, is_completed: true },
      ],
      hierarchy: [{ type: 'task', label: 'Task', color: '#34d399', level: 1, allowed_parents: [] }],
    };

    it('rejects non-admin attempts to forge mint_status metadata on item create or edit', () => {
      const createRefusal = validateProtectedPolicyMetadataOnCreate({
        incomingMetadata: { mint_status: 'failed', pr_url: 'https://github.com/org/repo/pull/1' },
        isCallerAdmin: false,
      });
      expect(createRefusal?.status).toBe(403);
      expect(createRefusal?.payload.code).toBe('FORBIDDEN_POLICY_EDIT');

      const editRefusal = validateProtectedPolicyMetadataEdits({
        existingMetadata: {},
        incomingMetadata: { mint_status: 'failed' },
        fullReplacement: false,
        isCallerAdmin: false,
      });
      expect(editRefusal?.status).toBe(403);
      expect(editRefusal?.payload.code).toBe('FORBIDDEN_POLICY_EDIT');
    });

    it('rejects POST /api/v1/items/[id]/retry-mint with 409 for items created as complete without outbox authorization', async () => {
      vi.mocked(authGuard.authenticate).mockResolvedValue({
        errorResponse: null,
        context: { tenant: { id: 'tenant-1', slug: 'acme' }, userId: 'member-1', role: 'member' } as any,
      });

      const createdCompleteItemId = '99999999-9999-4999-8999-999999999999';
      const clientMock: any = {
        schema: vi.fn(() => clientMock),
        from: vi.fn((table: string) => {
          if (table === 'work_items') {
            return {
              select: vi.fn(() => ({
                eq: vi.fn(() => ({
                  or: vi.fn(() => ({
                    is: vi.fn(() => ({
                      maybeSingle: vi.fn().mockResolvedValue({
                        data: {
                          id: createdCompleteItemId,
                          tenant_id: 'tenant-1',
                          project_id: 'proj-1',
                          status: 'complete',
                          metadata: {
                            pr_url: 'https://github.com/org/repo/pull/77',
                          },
                        },
                        error: null,
                      }),
                    })),
                  })),
                })),
              })),
            };
          }
          if (table === 'projects') {
            return {
              select: vi.fn(() => ({
                eq: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    is: vi.fn(() => ({
                      maybeSingle: vi.fn().mockResolvedValue({
                        data: { id: 'proj-1', settings: projectSettings },
                        error: null,
                      }),
                    })),
                  })),
                })),
              })),
            };
          }
          if (table === 'mint_attestation_outbox') {
            return {
              select: vi.fn(() => ({
                eq: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    maybeSingle: vi.fn().mockResolvedValue({
                      data: null,
                      error: null,
                    }),
                  })),
                })),
              })),
            };
          }
          return {};
        }),
      };

      (supabaseAdmin as any).schema = clientMock.schema;
      vi.mocked(supabaseAdmin.from).mockImplementation(clientMock.from);

      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      const res = await retryMintPOST(
        new NextRequest(
          `http://localhost:3000/api/v1/items/${createdCompleteItemId}/retry-mint`,
          { method: 'POST' }
        ),
        { params: Promise.resolve({ id: createdCompleteItemId }) }
      );

      expect(res.status).toBe(409);
      const json = await res.json();
      expect(json.error).toContain('completion flow');
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('PR #203 Devin Review Fixes', () => {
    it('PR203-BUG_0001: handles numeric sprint metadata in collectProjectEditableSprintDefs without crashing', () => {
      const editable = collectProjectEditableSprintDefs({
        dbSprints: [],
        settingsSprints: [],
        items: [
          {
            id: 'item-num-sprint',
            tenant_id: 't-1',
            project_id: 'proj-a',
            title: 'Numeric sprint item',
            item_type: 'task',
            status: 'not_started',
            order_index: 1000,
            metadata: { sprint: 8 as any },
            created_at: '',
            updated_at: '',
          },
        ],
        isAllProjects: false,
        currentProjectId: 'proj-a',
      });

      expect(editable.some((s) => s.name === '8')).toBe(true);
    });

    it('PR203-BUG_0002: persists mint_authorized when outbox insert fails during completion, allows retry to recreate outbox row, and rejects historical mint_status alone', async () => {
      const prevUrl = process.env.BOUNTY_ENGINE_URL;
      const prevKey = process.env.BOUNTY_ENGINE_API_KEY;
      process.env.BOUNTY_ENGINE_URL = 'https://bounty.sunshade.icu';
      process.env.BOUNTY_ENGINE_API_KEY = 'bounty-svc-secret';

      try {
        // 1. Client-supplied mint_authorized on create is rejected even for admins
        const adminCreateRefusal = validateProtectedPolicyMetadataOnCreate({
          incomingMetadata: { mint_authorized: true },
          isCallerAdmin: true,
        });
        expect(adminCreateRefusal?.status).toBe(403);

        // 2. Completion persists mint_authorized: true even if outbox upsert fails before gateway call
        const itemId = '88888888-8888-4888-8888-888888888888';
        const workItems: any[] = [
          {
            id: itemId,
            tenant_id: 'tenant-1',
            project_id: 'proj-1',
            status: 'complete',
            metadata: { commit_sha: 'commit-deadbeef' },
            updated_at: '2026-12-15T00:00:00.000Z',
          },
        ];
        const projectSettings: ProjectSettings = {
          schema_version: '1.0',
          custom_fields: [],
          statuses: [{ id: 'complete', label: 'Complete', color: '#22c55e', order: 4, is_completed: true }],
          hierarchy: [{ type: 'task', label: 'Task', color: '#34d399', level: 1, allowed_parents: [] }],
        };

        let outboxAvailable = false;
        const outboxRows: any[] = [];
        const dbMock: any = {
          schema: vi.fn(() => dbMock),
          from: vi.fn((table: string) => {
            if (table === 'mint_attestation_outbox') {
              return {
                select: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    eq: vi.fn(() => ({
                      maybeSingle: vi.fn().mockResolvedValue({
                        data: outboxRows[0] || null,
                        error: null,
                      }),
                    })),
                    maybeSingle: vi.fn().mockResolvedValue({
                      data: outboxRows[0] || null,
                      error: null,
                    }),
                  })),
                })),
                upsert: vi.fn((row: any) => {
                  if (!outboxAvailable) {
                    return {
                      select: vi.fn(() => ({
                        maybeSingle: vi.fn().mockResolvedValue({
                          data: null,
                          error: { message: 'temporary outbox write outage' },
                        }),
                      })),
                    };
                  }
                  const saved = { id: 'outbox-recreated', ...row };
                  outboxRows[0] = saved;
                  return {
                    select: vi.fn(() => ({
                      maybeSingle: vi.fn().mockResolvedValue({ data: saved, error: null }),
                    })),
                  };
                }),
                update: vi.fn((patch: any) => ({
                  eq: vi.fn(() => ({
                    select: vi.fn(() => ({
                      maybeSingle: vi.fn().mockImplementation(async () => {
                        if (outboxRows[0]) outboxRows[0] = { ...outboxRows[0], ...patch };
                        return { data: outboxRows[0] || null, error: null };
                      }),
                    })),
                  })),
                })),
              };
            }
            if (table === 'work_items') {
              return {
                select: vi.fn(() => {
                  const filters: Array<(r: any) => boolean> = [];
                  const chain: any = {
                    eq: vi.fn((c: string, v: any) => {
                      filters.push((r) => r[c] === v);
                      return chain;
                    }),
                    or: vi.fn(() => chain),
                    is: vi.fn(() => chain),
                    maybeSingle: vi.fn().mockImplementation(async () => ({
                      data: workItems.find((r) => filters.every((f) => f(r))) || null,
                      error: null,
                    })),
                  };
                  return chain;
                }),
                update: vi.fn((patch: any) => ({
                  eq: vi.fn(() => ({
                    eq: vi.fn(() => ({
                      eq: vi.fn(() => ({
                        is: vi.fn(() => ({
                          select: vi.fn(() => ({
                            maybeSingle: vi.fn().mockImplementation(async () => {
                              workItems[0] = { ...workItems[0], ...patch };
                              return { data: workItems[0], error: null };
                            }),
                          })),
                        })),
                      })),
                    })),
                  })),
                })),
              };
            }
            if (table === 'projects') {
              return {
                select: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    eq: vi.fn(() => ({
                      is: vi.fn(() => ({
                        maybeSingle: vi.fn().mockResolvedValue({
                          data: { id: 'proj-1', settings: projectSettings },
                          error: null,
                        }),
                      })),
                    })),
                  })),
                })),
              };
            }
            return {};
          }),
        };

        const sideEffectRes = await executeNonBlockingCompletionSideEffects({
          supabaseClient: dbMock,
          tenantId: 'tenant-1',
          priorItem: { ...workItems[0], status: 'in_progress' },
          updatedItem: workItems[0],
          projectSettings,
        });
        expect(sideEffectRes.item.metadata.mint_status).toBe('failed');
        expect(sideEffectRes.item.metadata.mint_authorized).toBe(true);
        expect(outboxRows).toHaveLength(0);

        // 3. Outbox recovers -> retry-mint succeeds using mint_authorized and recreates outbox row
        outboxAvailable = true;
        (supabaseAdmin as any).schema = dbMock.schema;
        vi.mocked(supabaseAdmin.from).mockImplementation(dbMock.from);
        vi.mocked(authGuard.authenticate).mockResolvedValue({
          errorResponse: null,
          context: { tenant: { id: 'tenant-1', slug: 'acme' }, userId: 'member-1', role: 'member' } as any,
        });

        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
          new Response(JSON.stringify({ status: 'attested', attestation: { id: 'att-recovered' } }), {
            status: 200,
          })
        );

        const retryRes = await retryMintPOST(
          new NextRequest(`http://localhost:3000/api/v1/items/${itemId}/retry-mint`, { method: 'POST' }),
          { params: Promise.resolve({ id: itemId }) }
        );
        expect(retryRes.status).toBe(200);
        expect(outboxRows).toHaveLength(1);
        expect(outboxRows[0].status).toBe('attested');

        // 4. Historical mint_status alone (without outbox row and without mint_authorized) is rejected with 409
        outboxRows.length = 0;
        workItems[0].metadata = { commit_sha: 'commit-deadbeef', mint_status: 'failed' };
        const forgedRes = await retryMintPOST(
          new NextRequest(`http://localhost:3000/api/v1/items/${itemId}/retry-mint`, { method: 'POST' }),
          { params: Promise.resolve({ id: itemId }) }
        );
        expect(forgedRes.status).toBe(409);
      } finally {
        if (prevUrl === undefined) delete process.env.BOUNTY_ENGINE_URL;
        else process.env.BOUNTY_ENGINE_URL = prevUrl;
        if (prevKey === undefined) delete process.env.BOUNTY_ENGINE_API_KEY;
        else process.env.BOUNTY_ENGINE_API_KEY = prevKey;
      }
    });

    it('PR203-SEC_0001: viewer GET /api/v1/sprints does not trigger relational sprint backfill inserts', async () => {
      vi.mocked(authGuard.authenticate).mockResolvedValue({
        errorResponse: null,
        context: { tenant: { id: 'tenant-1', slug: 'acme' }, userId: 'viewer-1', role: 'viewer' } as any,
      });

      const mockUpsert = vi.fn();
      const mockInsert = vi.fn();
      const workspaceTemplate = {
        id: 'ws-template-viewer',
        tenant_id: 'tenant-1',
        project_id: null,
        name: 'Workspace Sprint',
        status: 'planned',
      };

      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'sprints') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                or: vi.fn().mockReturnValue({
                  order: vi.fn().mockResolvedValue({
                    data: [workspaceTemplate],
                    error: null,
                  }),
                }),
              }),
            }),
            upsert: mockUpsert,
            insert: mockInsert,
          };
        }
        return {};
      });

      const res = await getSprintsRoute(
        new NextRequest(
          'http://localhost:3000/api/v1/sprints?project_id=proj-a&include_workspace=true'
        )
      );

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.sprints).toHaveLength(1);
      expect(mockUpsert).not.toHaveBeenCalled();
      expect(mockInsert).not.toHaveBeenCalled();
    });
  });
});
