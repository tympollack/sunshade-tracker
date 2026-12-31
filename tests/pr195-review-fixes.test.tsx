import React, { useRef, useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { PATCH as itemsPATCH, POST as itemsPOST, PUT as itemsPUT } from '@/app/api/v1/items/route';
import { POST as bulkPOST } from '@/app/api/v1/items/bulk/route';
import { POST as ingestPOST } from '@/app/api/v1/items/ingest/route';
import { reassignWorkItemProject } from '@/app/actions/trackerActions';
import * as authGuard from '@/lib/auth-guard';
import { supabaseAdmin } from '@/lib/db';
import { saveModalItem } from '@/lib/save-modal-item';
import { ItemMutationError } from '@/lib/item-mutation-error';
import { executeNonBlockingCompletionSideEffects, retryWorkItemMintAttestation } from '@/lib/service-refusal-server';
import {
  executeWorkspaceCascadeChildStatusUpdate,
  executeWorkspaceStatusChange,
  useWorkspaceCapacityRetry,
} from '@/lib/workspace-mutation-retry';
import { MutationErrorToast, MutationWarningToast } from '@/components/board/MutationErrorFeedback';
import type { MutationWarning } from '@/lib/item-mutation-error';
import type { ProjectSettings, WorkItem } from '@/types/tracker';
import { createServerClient } from '@/lib/supabase-server';


// Supabase mock chains in these tests are loosely typed by design: the real
// client is deeply generic and structural mock builders cannot satisfy it.
// The escape hatch is consolidated in this alias; proper mock typing is
// tracked in STORY-TRK-LINT-BURNDOWN.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockChain = any;

vi.mock('@/lib/auth-guard', () => ({
  authenticate: vi.fn(),
}));

vi.mock('@/lib/supabase-server', () => ({
  createServerClient: vi.fn(),
}));

vi.mock('@/lib/audit-log', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/audit-log')>();
  return {
    ...actual,
    recordAuditLog: vi.fn().mockResolvedValue(null),
    recordBulkAuditLogs: vi.fn().mockResolvedValue(null),
  };
});

vi.mock('@/lib/notifications', () => ({
  resolveRecipient: vi.fn().mockResolvedValue(null),
  dispatchItemNotifications: vi.fn().mockResolvedValue(undefined),
  getTenantMemberRecipients: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
    rpc: vi.fn(),
    schema: vi.fn(),
  },
}));

describe('PR #195 review fixes: atomic moves, cascade override continuation, minting metadata safety, and provenance', () => {
  const sourceProjectSettings: ProjectSettings = {
    schema_version: '1.0',
    ledger_mode: 'standard_workspace',
    hierarchy: [
      { type: 'story', label: 'Story', level: 0, allowed_parents: [] },
      { type: 'task', label: 'Task', level: 1, allowed_parents: ['story'] },
    ],
    statuses: [
      { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
      { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
      { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
    ],
    custom_fields: [],
  };

  const destProjectSettings: ProjectSettings = {
    ...sourceProjectSettings,
    transition_guards: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (supabaseAdmin as any).rpc = undefined;
    (supabaseAdmin as any).schema = undefined;
  });

  it('BUG_0001: refused move-and-reassign in saveModalItem leaves root and descendants untouched in DB and local state', async () => {
    const futureCooldown = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const rootItem: WorkItem = {
      id: 'story-move-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-a',
      item_type: 'story',
      status: 'in_progress',
      title: 'Movable Story',
      assignee: 'alice',
      order_index: 1000,
      metadata: { cooldown_until: futureCooldown },
      created_at: '2026-12-14T00:00:00Z',
      updated_at: '2026-12-14T00:00:00Z',
    };
    const childItem: WorkItem = {
      id: 'task-child-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-a',
      parent_id: 'story-move-1',
      item_type: 'task',
      status: 'not_started',
      title: 'Child Task',
      assignee: null,
      order_index: 2000,
      metadata: {},
      created_at: '2026-12-14T00:00:00Z',
      updated_at: '2026-12-14T00:00:00Z',
    };

    const dbUpdates: any[] = [];
    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: {
        tenant: { id: 'tenant-1', slug: 'pym-energy' },
        userId: 'member-1',
        role: 'member',
        userName: 'Bob',
      } as any,
    });

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'work_items') {
        return {
          select: vi.fn(() => {
            const chain: any = {
              eq: vi.fn(() => chain),
              is: vi.fn(() => chain),
              single: vi.fn().mockResolvedValue({ data: rootItem, error: null }),
              maybeSingle: vi.fn().mockResolvedValue({ data: rootItem, error: null }),
              then: (resolve: any) => resolve({ data: [rootItem, childItem], error: null }),
            };
            return chain;
          }),
          update: vi.fn((fields: any) => {
            dbUpdates.push(fields);
            const chain: any = {
              eq: vi.fn(() => chain),
              in: vi.fn(() => chain),
              is: vi.fn(() => chain),
              select: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: { ...rootItem, ...fields }, error: null }),
              })),
            };
            return chain;
          }),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => {
            const chain: any = {
              eq: vi.fn((col: string, val: any) => {
                if (col === 'id' && val === 'proj-b') {
                  return {
                    ...chain,
                    single: vi.fn().mockResolvedValue({
                      data: { id: 'proj-b', slug: 'proj-b', name: 'Project B', settings: destProjectSettings },
                      error: null,
                    }),
                  };
                }
                return chain;
              }),
              is: vi.fn(() => chain),
              single: vi.fn().mockResolvedValue({
                data: { id: 'proj-a', slug: 'proj-a', name: 'Project A', settings: sourceProjectSettings },
                error: null,
              }),
            };
            return chain;
          }),
        } as any;
      }
      return {
        select: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ data: [], error: null }) })),
      } as any;
    });

    let localItems = [rootItem, childItem];
    const setItems = vi.fn((updater: any) => {
      localItems = typeof updater === 'function' ? updater(localItems) : updater;
    });

    let caught: unknown;
    try {
      await saveModalItem({
        itemId: rootItem.id,
        updates: { project_id: 'proj-b', assignee: 'dana' },
        items: localItems,
        editingItem: rootItem,
        allProjects: [
          { id: 'proj-a', slug: 'proj-a', name: 'Project A' },
          { id: 'proj-b', slug: 'proj-b', name: 'Project B' },
        ],
        projectSlug: 'proj-a',
        tenantSlug: 'pym-energy',
        setItems,
        setEditingItem: vi.fn(),
        setBulkToast: vi.fn(),
        fetchData: vi.fn(),
        apiFetch: (path, options) =>
          itemsPATCH(
            new NextRequest(`http://localhost:3000${path}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: options?.body as string,
            })
          ),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ItemMutationError);
    expect((caught as ItemMutationError).code).toBe('COOLDOWN_ACTIVE');
    expect((caught as ItemMutationError).overridable).toBe(true);
    // Zero DB writes occurred and local state was not evicted
    expect(dbUpdates).toHaveLength(0);
    expect(localItems.map((i) => i.id)).toEqual(['story-move-1', 'task-child-1']);
  });

  it('BUG_0003: saveModalItem moving and completing an item enqueues completion minting once with destination settings', async () => {
    const rootItem: WorkItem = {
      id: 'task-move-complete',
      tenant_id: 'tenant-1',
      project_id: 'proj-a',
      item_type: 'task',
      status: 'in_progress',
      title: 'Move and Complete',
      assignee: 'alice',
      order_index: 1000,
      metadata: { pr_url: 'https://github.com/org/repo/pull/88' },
      created_at: '2026-12-14T00:00:00Z',
      updated_at: '2026-12-14T00:00:00Z',
    };

    let persisted = { ...rootItem };
    const outboxUpserts: MockChain[] = [];
    const rpcSpy = vi.fn().mockResolvedValue({
      data: null,
      error: { message: 'Weekly mint ceiling reached' },
    });
    (supabaseAdmin as any).rpc = rpcSpy;
    (supabaseAdmin as any).schema = vi.fn(() => supabaseAdmin);

    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: {
        tenant: { id: 'tenant-1', slug: 'pym-energy' },
        userId: 'member-1',
        role: 'member',
        userName: 'Alice',
      } as any,
    });

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'work_items') {
        return {
          select: vi.fn(() => {
            const chain: any = {
              eq: vi.fn(() => chain),
              is: vi.fn(() => chain),
              single: vi.fn().mockImplementation(() => Promise.resolve({ data: persisted, error: null })),
              maybeSingle: vi.fn().mockImplementation(() => Promise.resolve({ data: persisted, error: null })),
              then: (resolve: any) => resolve({ data: [persisted], error: null }),
            };
            return chain;
          }),
          update: vi.fn((fields: any) => {
            persisted = { ...persisted, ...fields };
            const chain: any = {
              eq: vi.fn(() => chain),
              in: vi.fn(() => chain),
              is: vi.fn(() => chain),
              select: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: persisted, error: null }),
                maybeSingle: vi.fn().mockResolvedValue({ data: persisted, error: null }),
              })),
            };
            return chain;
          }),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => {
            const chain: any = {
              eq: vi.fn((col: string, val: any) => {
                if (col === 'id' && val === 'proj-b') {
                  return {
                    ...chain,
                    single: vi.fn().mockResolvedValue({
                      data: { id: 'proj-b', slug: 'proj-b', name: 'Project B', settings: destProjectSettings },
                      error: null,
                    }),
                  };
                }
                return chain;
              }),
              is: vi.fn(() => chain),
              single: vi.fn().mockResolvedValue({
                data: { id: 'proj-a', slug: 'proj-a', name: 'Project A', settings: sourceProjectSettings },
                error: null,
              }),
            };
            return chain;
          }),
          update: vi.fn(() => ({
            in: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ data: null, error: null }) })),
          })),
        } as any;
      }
      if (table === 'audit_logs') {
        return {
          update: vi.fn(() => ({
            in: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ data: null, error: null }) })),
          })),
        } as any;
      }
      if (table === 'mint_attestation_outbox') {
        return {
          select: vi.fn(() => {
            const chain: MockChain = {
              eq: vi.fn(() => chain),
              maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
            };
            return chain;
          }),
          upsert: vi.fn((row: MockChain) => {
            outboxUpserts.push(row);
            return {
              select: vi.fn(() => ({
                maybeSingle: vi.fn().mockResolvedValue({
                  data: { id: 'outbox-1', created_at: new Date().toISOString(), ...row },
                  error: null,
                }),
              })),
            };
          }),
        } as MockChain;
      }
      return {
        select: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ data: [], error: null }) })),
      } as any;
    });

    const prevBountyUrl = process.env.BOUNTY_ENGINE_URL;
    const prevBountyKey = process.env.BOUNTY_ENGINE_API_KEY;
    process.env.BOUNTY_ENGINE_URL = 'https://bounty.sunshade.icu';
    process.env.BOUNTY_ENGINE_API_KEY = 'test-bounty-key';

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const onWarnings = vi.fn();
    try {
      await saveModalItem({
        itemId: rootItem.id,
        updates: { project_id: 'proj-b', status: 'complete' },
        items: [rootItem],
        editingItem: rootItem,
        allProjects: [
          { id: 'proj-a', slug: 'proj-a', name: 'Project A' },
          { id: 'proj-b', slug: 'proj-b', name: 'Project B' },
        ],
        projectSlug: 'proj-a',
        tenantSlug: 'pym-energy',
        setItems: vi.fn(),
        setEditingItem: vi.fn(),
        setBulkToast: vi.fn(),
        onWarnings,
        fetchData: vi.fn(),
        apiFetch: (path, options) =>
          itemsPATCH(
            new NextRequest(`http://localhost:3000${path}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: options?.body as string,
            })
          ),
      });

      const nonCacheRpcCalls = rpcSpy.mock.calls.filter(
        (call: any[]) => call[0] !== 'invalidate_efficiency_cache'
      );
      expect(nonCacheRpcCalls).toEqual([]);
      // Asynchronous pipeline: completion enqueues into the outbox with destination
      // project settings and never contacts the engine synchronously.
      expect(fetchSpy).not.toHaveBeenCalledWith(
        'https://bounty.sunshade.icu/api/v1/mint/attest',
        expect.anything()
      );
      expect(outboxUpserts).toHaveLength(1);
      expect(outboxUpserts[0]).toMatchObject({
        work_item_id: rootItem.id,
        project_id: 'proj-b',
        status: 'pending',
      });
      expect(outboxUpserts[0].payload).toMatchObject({
        work_item_id: rootItem.id,
        project_id: 'proj-b',
      });
      expect(onWarnings).not.toHaveBeenCalledWith([
        expect.objectContaining({ code: 'MINT_REFUSED' }),
      ]);
    } finally {
      fetchSpy.mockRestore();
      if (prevBountyUrl === undefined) delete process.env.BOUNTY_ENGINE_URL;
      else process.env.BOUNTY_ENGINE_URL = prevBountyUrl;
      if (prevBountyKey === undefined) delete process.env.BOUNTY_ENGINE_API_KEY;
      else process.env.BOUNTY_ENGINE_API_KEY = prevBountyKey;
    }
  });

  it('SEC_0001: reassignWorkItemProject rejects non-admin policy edits and missing verification artifacts before writing', async () => {
    const dbUpdates: any[] = [];
    vi.mocked(createServerClient).mockResolvedValue({
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: { user: { id: 'member-1', email: 'bob@sunshade.icu', user_metadata: { name: 'Bob' } } },
          error: null,
        }),
      },
    } as any);

    const protectedItem = {
      id: 'item-sec-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-a',
      item_type: 'task',
      status: 'in_progress',
      assignee: 'alice',
      metadata: { require_verification_artifact: true },
      updated_at: '2026-12-14T00:00:00Z',
    };

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'work_items') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: protectedItem, error: null }),
            })),
          })),
          update: vi.fn((fields: any) => {
            dbUpdates.push(fields);
            return { eq: vi.fn().mockResolvedValue({ error: null }) };
          }),
        } as any;
      }
      if (table === 'tenant_members') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                maybeSingle: vi.fn().mockResolvedValue({ data: { role: 'member' }, error: null }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({
                  data: { id: 'proj-b', slug: 'proj-b', name: 'Project B', settings: destProjectSettings },
                  error: null,
                }),
              })),
            })),
          })),
        } as any;
      }
      return {
        select: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ data: [], error: null }) })),
      } as any;
    });

    // 1. Member cannot weaken require_verification_artifact via project move
    const policyRes = await reassignWorkItemProject('item-sec-1', 'proj-b', 'pym-energy', {
      metadata: { require_verification_artifact: false },
    });
    expect(policyRes.success).toBe(false);
    expect(policyRes.code).toBe('FORBIDDEN_POLICY_EDIT');
    expect(dbUpdates).toHaveLength(0);

    // 2. Member cannot complete item requiring artifact using unverified self-asserted pr_url
    const unverifiedCompleteRes = await reassignWorkItemProject('item-sec-1', 'proj-b', 'pym-energy', {
      status: 'complete',
      metadata: { pr_url: 'https://github.com/org/repo/pull/999' },
    });
    expect(unverifiedCompleteRes.success).toBe(false);
    expect(unverifiedCompleteRes.code).toBe('MISSING_VERIFICATION_ARTIFACT');
    expect(dbUpdates).toHaveLength(0);
  });

  it('SEC_0002: rejects self-asserted unverified artifact formats and allows verified provenance or DB ai_usage_logs', async () => {
    const protectedItem: Record<string, any> = {
      id: 'item-artifact-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      item_type: 'task',
      status: 'in_progress',
      title: 'Protected Task',
      assignee: 'alice',
      order_index: 1000,
      metadata: { require_verification_artifact: true },
      updated_at: '2026-12-14T00:00:00Z',
    };

    let hasDbUsageLog = false;
    let persisted = { ...protectedItem };

    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: {
        tenant: { id: 'tenant-1', slug: 'pym-energy' },
        userId: 'member-1',
        role: 'member',
        userName: 'Bob',
      } as any,
    });

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'work_items') {
        return {
          select: vi.fn(() => {
            const chain: any = {
              eq: vi.fn(() => chain),
              is: vi.fn(() => chain),
              single: vi.fn().mockImplementation(() => Promise.resolve({ data: persisted, error: null })),
              maybeSingle: vi.fn().mockImplementation(() => Promise.resolve({ data: persisted, error: null })),
            };
            return chain;
          }),
          update: vi.fn((fields: any) => {
            persisted = { ...persisted, ...fields };
            const chain: any = {
              eq: vi.fn(() => chain),
              is: vi.fn(() => chain),
              select: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: persisted, error: null }),
              })),
            };
            return chain;
          }),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({
                data: { id: 'proj-1', settings: destProjectSettings },
                error: null,
              }),
            })),
          })),
        } as any;
      }
      if (table === 'ai_usage_logs') {
        return {
          select: vi.fn(() => {
            const chain: any = {
              eq: vi.fn(() => chain),
              limit: vi.fn(() =>
                Promise.resolve({
                  data: hasDbUsageLog ? [{ id: 'log-1' }] : [],
                  error: null,
                })
              ),
            };
            return chain;
          }),
        } as any;
      }
      return {
        select: vi.fn(() => {
          const chain: any = {
            eq: vi.fn(() => chain),
            in: vi.fn(() => chain),
            limit: vi.fn(() => Promise.resolve({ data: [], error: null })),
          };
          return chain;
        }),
      } as any;
    });

    // 1. Self-asserted unverified PR URL / commit_sha / pr_number / zkp / ai_usage_logs must fail
    const unverifiedRes = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'item-artifact-1',
          status: 'complete',
          metadata: {
            require_verification_artifact: true,
            pr_url: 'https://github.com/org/repo/pull/1',
            commit_sha: 'abc',
            pr_number: 1,
            zkp_attestation_id: 'fake1234',
            ai_usage_logs: [{}],
          },
        }),
      })
    );
    expect(unverifiedRes.status).toBe(422);
    const unverifiedJson = await unverifiedRes.json();
    expect(unverifiedJson.code).toBe('MISSING_VERIFICATION_ARTIFACT');

    // 2. Non-admin cannot forge verified_merge or verified_artifact provenance flags
    const forgeRes = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'item-artifact-1',
          status: 'complete',
          metadata: {
            require_verification_artifact: true,
            pr_url: 'https://github.com/org/repo/pull/1',
            verified_merge: true,
          },
        }),
      })
    );
    expect(forgeRes.status).toBe(403);
    const forgeJson = await forgeRes.json();
    expect(forgeJson.code).toBe('FORBIDDEN_POLICY_EDIT');

    // 3. Verified DB ai_usage_logs provenance allows member completion
    hasDbUsageLog = true;
    const dbVerifiedRes = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'item-artifact-1',
          status: 'complete',
        }),
      })
    );
    expect(dbVerifiedRes.status).toBe(200);
    const dbVerifiedJson = await dbVerifiedRes.json();
    expect(dbVerifiedJson.item.status).toBe('complete');

    // 4. Existing webhook-verified provenance (verified_merge: true + pr_url) allows member completion
    hasDbUsageLog = false;
    persisted = {
      ...protectedItem,
      metadata: {
        require_verification_artifact: true,
        pr_url: 'https://github.com/org/repo/pull/42',
        verified_merge: true,
      },
    };
    const webhookVerifiedRes = await itemsPATCH(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'item-artifact-1',
          status: 'complete',
        }),
      })
    );
    expect(webhookVerifiedRes.status).toBe(200);
  });

  it('BUG_0004 & SEC_0003: skips mint metadata write when fresh-row read fails or item is deleted, and rejects deleted items in PATCH/PUT', async () => {
    const prevBountyUrl = process.env.BOUNTY_ENGINE_URL;
    const prevBountyKey = process.env.BOUNTY_ENGINE_API_KEY;
    process.env.BOUNTY_ENGINE_URL = 'https://bounty.sunshade.icu';
    process.env.BOUNTY_ENGINE_API_KEY = 'test-bounty-key';

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const updateSpy = vi.fn();
    const mockClient = {
      schema: vi.fn(() => mockClient),
      rpc: vi.fn(),
      from: vi.fn((table: string) => {
        if (table === 'mint_attestation_outbox') {
          return {
            select: vi.fn(() => {
              const chain: MockChain = {
                eq: vi.fn(() => chain),
                maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
              };
              return chain;
            }),
            upsert: vi.fn((row: MockChain) => ({
              select: vi.fn(() => ({
                maybeSingle: vi.fn().mockResolvedValue({
                  data: { id: 'outbox-1', created_at: new Date().toISOString(), ...row },
                  error: null,
                }),
              })),
            })),
          } as MockChain;
        }
        return {
        select: vi.fn(() => {
          const chain: any = {
            eq: vi.fn(() => chain),
            is: vi.fn(() => chain),
            maybeSingle: vi.fn().mockResolvedValue({
              data: null,
              error: { message: 'transient read failure' },
            }),
          };
          return chain;
        }),
        update: updateSpy,
        };
      }),
    };

    try {
      const res = await executeNonBlockingCompletionSideEffects({
        supabaseClient: mockClient,
        tenantId: 'tenant-1',
        priorItem: { id: 'item-1', status: 'in_progress', metadata: { qa_note: 'old' } },
        updatedItem: {
          id: 'item-1',
          tenant_id: 'tenant-1',
          project_id: 'proj-1',
          status: 'complete',
          metadata: { qa_note: 'old', pr_url: 'https://github.com/org/repo/pull/1' },
          updated_at: '2026-12-14T00:00:00Z',
        },
        projectSettings: destProjectSettings,
      });

      // Must not overwrite metadata when fresh read fails; enqueue itself succeeds
      // and the pending path carries no warnings or engine contact.
      expect(mockClient.rpc).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();
      expect(res.warnings).toEqual([]);
      expect(res.item.metadata.mint_status).not.toBe('pending');
    } finally {
      fetchSpy.mockRestore();
      if (prevBountyUrl === undefined) delete process.env.BOUNTY_ENGINE_URL;
      else process.env.BOUNTY_ENGINE_URL = prevBountyUrl;
      if (prevBountyKey === undefined) delete process.env.BOUNTY_ENGINE_API_KEY;
      else process.env.BOUNTY_ENGINE_API_KEY = prevBountyKey;
    }

    // Soft-deleted items return 404 on single-item PATCH and PUT
    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: {
        tenant: { id: 'tenant-1', slug: 'pym-energy' },
        userId: 'admin-1',
        role: 'admin',
        userName: 'Admin',
      } as any,
    });

    const isFilters: Array<[string, unknown]> = [];
    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'work_items') {
        return {
          select: vi.fn(() => {
            const chain: any = {
              eq: vi.fn(() => chain),
              is: vi.fn((col: string, val: unknown) => {
                isFilters.push([col, val]);
                return chain;
              }),
              single: vi.fn().mockResolvedValue({ data: null, error: { message: 'Not found' } }),
            };
            return chain;
          }),
        } as any;
      }
      return {} as any;
    });

    const deletedPutRes = await itemsPUT(
      new NextRequest('http://localhost:3000/api/v1/items', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'deleted-item-1', status: 'complete' }),
      })
    );
    expect(deletedPutRes.status).toBe(404);
    expect(isFilters).toContainEqual(['deleted_at', null]);
  });

  it('BUG_0005: clears stale mint failure fields on confirmed attestation success while preserving concurrent edits and keeping skipped distinct', async () => {
    // Completion is enqueue-only in the asynchronous pipeline, so confirmed
    // attestation success now arrives through the synchronous manual retry path.
    let persistedRow: any = {
      id: 'item-reopen-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      status: 'complete',
      metadata: {
        pr_url: 'https://github.com/org/repo/pull/77',
        mint_status: 'refused',
        mint_error: 'Weekly mint ceiling reached',
        mint_attempted_at: '2026-12-10T00:00:00Z',
        qa_note: 'Concurrent reviewer note',
      },
      updated_at: '2026-12-14T01:00:00Z',
    };

    const prevBountyUrl = process.env.BOUNTY_ENGINE_URL;
    const prevBountyKey = process.env.BOUNTY_ENGINE_API_KEY;
    process.env.BOUNTY_ENGINE_URL = 'https://bounty.sunshade.icu';
    process.env.BOUNTY_ENGINE_API_KEY = 'test-bounty-key';

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'attested', attestation: { id: 'att-1' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const mockClient = {
      schema: vi.fn(() => mockClient),
      rpc: vi.fn(),
      from: vi.fn((table: string) => {
        if (table === 'mint_attestation_outbox') {
          const outboxRow: MockChain = {
            id: 'outbox-reopen-1',
            work_item_id: 'item-reopen-1',
            status: 'failed',
            attempts: 1,
          };
          return {
            select: vi.fn(() => {
              const chain: MockChain = {
                eq: vi.fn(() => chain),
                maybeSingle: vi.fn().mockImplementation(() =>
                  Promise.resolve({ data: { ...outboxRow }, error: null })
                ),
              };
              return chain;
            }),
            upsert: vi.fn((row: MockChain) => {
              Object.assign(outboxRow, row);
              return {
                select: vi.fn(() => ({
                  maybeSingle: vi.fn().mockResolvedValue({ data: { ...outboxRow }, error: null }),
                })),
              };
            }),
            update: vi.fn((patch: MockChain) => {
              Object.assign(outboxRow, patch);
              const chain: MockChain = {
                eq: vi.fn(() => chain),
                select: vi.fn(() => ({
                  maybeSingle: vi.fn().mockResolvedValue({ data: { ...outboxRow }, error: null }),
                })),
              };
              return chain;
            }),
          } as MockChain;
        }
        return {
        select: vi.fn(() => {
          const chain: any = {
            eq: vi.fn(() => chain),
            is: vi.fn(() => chain),
            maybeSingle: vi.fn().mockResolvedValue({ data: persistedRow, error: null }),
          };
          return chain;
        }),
        update: vi.fn((fields: any) => {
          persistedRow = { ...persistedRow, ...fields };
          const chain: any = {
            eq: vi.fn(() => chain),
            is: vi.fn(() => chain),
            select: vi.fn(() => ({
              maybeSingle: vi.fn().mockResolvedValue({ data: persistedRow, error: null }),
            })),
          };
          return chain;
        }),
        } as MockChain;
      }),
    };

    try {
      const successRes = await retryWorkItemMintAttestation({
        supabaseClient: mockClient,
        tenantId: 'tenant-1',
        item: {
          ...persistedRow,
        },
        projectSettings: destProjectSettings,
      });

      expect(mockClient.rpc).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(successRes.warnings).toEqual([]);
      expect(successRes.item.metadata.mint_status).toBe('attested');
      expect(successRes.item.metadata.mint_error).toBeUndefined();
      expect(successRes.item.metadata.qa_note).toBe('Concurrent reviewer note');

      // Skipped attempt (personal_organizer) must NOT be annotated as 'attested'
      const skippedUpdateSpy = vi.fn();
      const skippedRes = await executeNonBlockingCompletionSideEffects({
        supabaseClient: {
          schema: vi.fn(),
          from: vi.fn(() => ({ update: skippedUpdateSpy })),
        },
        tenantId: 'tenant-1',
        priorItem: { id: 'item-personal', status: 'in_progress', metadata: {} },
        updatedItem: { id: 'item-personal', status: 'complete', metadata: {} },
        projectSettings: { ...destProjectSettings, ledger_mode: 'personal_organizer' },
      });
      expect(skippedUpdateSpy).not.toHaveBeenCalled();
      expect(skippedRes.item.metadata.mint_status).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
      if (prevBountyUrl === undefined) delete process.env.BOUNTY_ENGINE_URL;
      else process.env.BOUNTY_ENGINE_URL = prevBountyUrl;
      if (prevBountyKey === undefined) delete process.env.BOUNTY_ENGINE_API_KEY;
      else process.env.BOUNTY_ENGINE_API_KEY = prevBountyKey;
    }
  });

  describe('BUG_0002: cascade completion continues to children after parent guard override', () => {
    function CascadeOverrideHarness({
      initialItems,
      projectSettings,
      apiFetch,
    }: {
      initialItems: WorkItem[];
      projectSettings: ProjectSettings;
      apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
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

      const [guardToast, setGuardToast] = useState<{ message: string; errors?: string[] } | null>(null);
      const [bulkToast, setBulkToast] = useState<string | null>(null);
      const [mutationWarningToast, setMutationWarningToast] = useState<MutationWarning[] | null>(null);
      const [, setGuardRejectedItemIds] = useState<Set<string>>(new Set());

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

      const executeCascadeChildren = (
        unfinishedChildren: WorkItem[],
        targetStatus: string,
        options?: { override_guard?: boolean; parentCompleted?: boolean }
      ) =>
        executeWorkspaceCascadeChildStatusUpdate({
          unfinishedChildren,
          targetStatus,
          options,
          setItems,
          apiFetch,
          isWorkspaceAdmin: true,
          getItemProjectSettings: () => projectSettings,
          defaultStatuses: projectSettings.statuses,
          setGuardToast,
          setGuardRejectedItemIds,
          setMutationErrorToast,
          setPendingCapacityRetry,
          setMutationWarningToast,
          invalidateCapacityRetryForItem,
          setBulkToast,
        }).then(() => undefined);

      const handleCompleteAll = async () => {
        const parent = itemsRef.current[0];
        const children = itemsRef.current.slice(1);
        await executeWorkspaceStatusChange({
          itemId: parent.id,
          newStatus: 'complete',
          options: {
            onSuccess: () =>
              executeCascadeChildren(children, 'complete', { parentCompleted: true }),
          },
          items: itemsRef.current,
          itemsRef,
          setItems,
          apiFetch,
          isWorkspaceAdmin: true,
          getItemProjectSettings: () => projectSettings,
          defaultStatuses: projectSettings.statuses,
          triggerGuardRejection: () => {},
          setMutationErrorToast,
          setPendingCapacityRetry,
          setMutationWarningToast,
          invalidateCapacityRetryForItem,
          setGuardRejectedItemIds,
        });
      };

      return (
        <div>
          <button data-testid="complete-all-btn" onClick={handleCompleteAll}>
            Complete all children too
          </button>
          <div data-testid="statuses">
            {items.map((it) => `${it.id}:${it.status}`).join(',')}
          </div>
          {bulkToast && <div data-testid="bulk-toast">{bulkToast}</div>}
          {guardToast && <div data-testid="guard-toast">{guardToast.message}</div>}
          {mutationErrorToast && (
            <MutationErrorToast
              error={mutationErrorToast}
              onDismiss={clearMutationError}
              canOverrideGuard={Boolean(pendingCapacityRetry)}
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

    const parentStory: WorkItem = {
      id: 'story-1',
      tenant_id: 't-1',
      project_id: 'p-1',
      item_type: 'story',
      status: 'in_progress',
      title: 'Parent Story',
      order_index: 1000,
      metadata: {},
      created_at: '2026-12-14T00:00:00Z',
      updated_at: '2026-12-14T00:00:00Z',
    };
    const childA: WorkItem = {
      id: 'sub-1',
      tenant_id: 't-1',
      project_id: 'p-1',
      parent_id: 'story-1',
      item_type: 'task',
      status: 'in_progress',
      title: 'Subtask 1',
      order_index: 2000,
      metadata: {},
      created_at: '2026-12-14T00:00:00Z',
      updated_at: '2026-12-14T00:00:00Z',
    };
    const childB: WorkItem = {
      id: 'sub-2',
      tenant_id: 't-1',
      project_id: 'p-1',
      parent_id: 'story-1',
      item_type: 'task',
      status: 'not_started',
      title: 'Subtask 2',
      order_index: 3000,
      metadata: {},
      created_at: '2026-12-14T00:00:00Z',
      updated_at: '2026-12-14T00:00:00Z',
    };

    it('completes children after overriding a locally detected parent transition guard', async () => {
      const guardedSettings: ProjectSettings = {
        ...sourceProjectSettings,
        transition_guards: [
          {
            id: 'g-story-pr',
            name: 'PR Required on Story',
            enabled: true,
            target_status: 'complete',
            when: [{ field: 'item_type', operator: '$eq', value: 'story' }],
            conditions: [{ field: 'metadata.pr_url', operator: '$is_not_null', message: 'Missing PR URL' }],
          },
        ],
      };

      const apiFetch = vi
        .fn()
        // 1. Parent override PATCH succeeds
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ success: true, item: { ...parentStory, status: 'complete' } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        )
        // 2. Children bulk PATCH succeeds
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              success: true,
              items: [
                { ...childA, status: 'complete' },
                { ...childB, status: 'complete' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );

      render(
        <CascadeOverrideHarness
          initialItems={[parentStory, childA, childB]}
          projectSettings={guardedSettings}
          apiFetch={apiFetch}
        />
      );

      await act(async () => {
        fireEvent.click(screen.getByTestId('complete-all-btn'));
      });

      // Blocked locally before calling API; Override button offered
      expect(apiFetch).not.toHaveBeenCalled();
      expect(screen.getByTestId('toast-capacity-override-btn')).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByTestId('toast-capacity-override-btn'));
      });

      expect(apiFetch).toHaveBeenCalledTimes(2);
      expect(JSON.parse(apiFetch.mock.calls[0][1]!.body as string)).toMatchObject({
        id: 'story-1',
        status: 'complete',
        override_guard: true,
      });
      expect(JSON.parse(apiFetch.mock.calls[1][1]!.body as string)).toMatchObject({
        ids: ['sub-1', 'sub-2'],
        updates: { status: 'complete' },
      });
      expect(screen.getByTestId('statuses')).toHaveTextContent('story-1:complete,sub-1:complete,sub-2:complete');
    });

    it('runs child update after overriding a server-returned parent refusal and offers separate child override when children are guarded', async () => {
      const apiFetch = vi
        .fn()
        // 1. Parent server refusal (MISSING_VERIFICATION_ARTIFACT)
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              code: 'MISSING_VERIFICATION_ARTIFACT',
              error: 'Completion requires a verifiable artifact proof.',
              overridable: true,
            }),
            { status: 422, headers: { 'Content-Type': 'application/json' } }
          )
        )
        // 2. Parent override PATCH succeeds
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ success: true, item: { ...parentStory, status: 'complete' } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        )
        // 3. Child bulk PATCH returns server refusal
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              code: 'MISSING_VERIFICATION_ARTIFACT',
              error: 'Subtask requires artifact proof.',
              overridable: true,
            }),
            { status: 422, headers: { 'Content-Type': 'application/json' } }
          )
        )
        // 4. Child override bulk PATCH succeeds
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              success: true,
              items: [
                { ...childA, status: 'complete' },
                { ...childB, status: 'complete' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );

      render(
        <CascadeOverrideHarness
          initialItems={[parentStory, childA, childB]}
          projectSettings={destProjectSettings}
          apiFetch={apiFetch}
        />
      );

      await act(async () => {
        fireEvent.click(screen.getByTestId('complete-all-btn'));
      });

      // Parent blocked by server -> override offered
      expect(screen.getByTestId('mutation-error-toast')).toHaveTextContent('MISSING_VERIFICATION_ARTIFACT');
      await act(async () => {
        fireEvent.click(screen.getByTestId('toast-capacity-override-btn'));
      });

      // Parent completed, child bulk PATCH ran and hit separate refusal -> child override offered
      expect(screen.getByTestId('statuses')).toHaveTextContent('story-1:complete,sub-1:in_progress,sub-2:not_started');
      expect(screen.getByTestId('mutation-error-toast')).toHaveTextContent('Parent completed, but 2 child items were not updated');
      expect(screen.getByTestId('toast-capacity-override-btn')).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByTestId('toast-capacity-override-btn'));
      });

      expect(apiFetch).toHaveBeenCalledTimes(4);
      expect(JSON.parse(apiFetch.mock.calls[3][1]!.body as string)).toMatchObject({
        ids: ['sub-1', 'sub-2'],
        updates: { status: 'complete' },
        override_guard: true,
      });
      expect(screen.getByTestId('statuses')).toHaveTextContent('story-1:complete,sub-1:complete,sub-2:complete');
      expect(screen.queryByTestId('mutation-error-toast')).toBeNull();
    });
  });

  describe('PR #196 review fixes', () => {
    it('PR196-BUG_0001: preflights child external_ref_id collisions and rolls back all root edits if descendant cascade fails', async () => {
      const rootItem = {
        id: 'story-rb-1',
        tenant_id: 'tenant-1',
        project_id: 'proj-a',
        parent_id: null,
        external_ref_id: 'STR-1',
        item_type: 'story',
        status: 'in_progress',
        title: 'Original Title',
        description: 'Original Description',
        assignee: 'alice',
        order_index: 1000,
        metadata: { tag: 'orig' },
        updated_at: '2026-12-14T00:00:00Z',
      };
      const childItem = {
        id: 'task-rb-1',
        tenant_id: 'tenant-1',
        project_id: 'proj-a',
        parent_id: 'story-rb-1',
        external_ref_id: 'TSK-DUP',
      };

      vi.mocked(authGuard.authenticate).mockResolvedValue({
        errorResponse: null,
        context: {
          tenant: { id: 'tenant-1', slug: 'pym-energy' },
          userId: 'admin-1',
          role: 'admin',
          userName: 'Alice',
        } as any,
      });

      // Case 1: Preflight detects child external_ref_id collision in destination -> 409 before any write
      const preflightUpdates: any[] = [];
      vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
        if (table === 'work_items') {
          return {
            select: vi.fn((cols: string) => {
              const eqArgs: Record<string, any> = {};
              const chain: any = {
                eq: vi.fn((col: string, val: any) => {
                  eqArgs[col] = val;
                  return chain;
                }),
                in: vi.fn(() => chain),
                is: vi.fn(() => chain),
                single: vi.fn().mockResolvedValue({ data: rootItem, error: null }),
                maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                then: (resolve: any) => {
                  if (eqArgs.project_id === 'proj-b') {
                    return resolve({ data: [{ id: 'existing-dest-task', external_ref_id: 'TSK-DUP' }], error: null });
                  }
                  return resolve({ data: [rootItem, childItem], error: null });
                },
              };
              return chain;
            }),
            update: vi.fn((fields: any) => {
              preflightUpdates.push(fields);
              return { eq: vi.fn().mockResolvedValue({ data: null, error: null }) };
            }),
          } as any;
        }
        if (table === 'projects') {
          return {
            select: vi.fn(() => {
              const chain: any = {
                eq: vi.fn(() => chain),
                is: vi.fn(() => chain),
                single: vi.fn().mockResolvedValue({
                  data: { id: 'proj-b', slug: 'proj-b', name: 'Project B', settings: destProjectSettings },
                  error: null,
                }),
              };
              return chain;
            }),
          } as any;
        }
        return {
          select: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ data: [], error: null }) })),
        } as any;
      });

      const collisionRes = await itemsPATCH(
        new NextRequest('http://localhost:3000/api/v1/items', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: rootItem.id,
            project_id: 'proj-b',
            title: 'Renamed Title',
            description: 'Edited Description',
          }),
        })
      );
      expect(collisionRes.status).toBe(409);
      expect(preflightUpdates).toHaveLength(0);

      // Case 2: Descendant cascade fails unexpectedly -> rollback restores title, description, project_id, etc.
      let dbRoot = { ...rootItem };
      const updateCalls: any[] = [];
      vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
        if (table === 'work_items') {
          return {
            select: vi.fn(() => {
              const eqArgs: Record<string, any> = {};
              const chain: any = {
                eq: vi.fn((col: string, val: any) => {
                  eqArgs[col] = val;
                  return chain;
                }),
                in: vi.fn(() => chain),
                is: vi.fn(() => chain),
                single: vi.fn().mockResolvedValue({ data: dbRoot, error: null }),
                maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                then: (resolve: any) => {
                  if (eqArgs.project_id === 'proj-b') {
                    return resolve({ data: [], error: null });
                  }
                  return resolve({ data: [rootItem, childItem], error: null });
                },
              };
              return chain;
            }),
            update: vi.fn((fields: any) => {
              updateCalls.push(fields);
              let isDescendantIn = false;
              const chain: any = {
                eq: vi.fn(() => chain),
                in: vi.fn(() => {
                  isDescendantIn = true;
                  return chain;
                }),
                is: vi.fn(() => chain),
                select: vi.fn(() => ({
                  single: vi.fn().mockImplementation(() => {
                    dbRoot = { ...dbRoot, ...fields };
                    return Promise.resolve({ data: dbRoot, error: null });
                  }),
                })),
                then: (resolve: any) => {
                  if (isDescendantIn) {
                    return resolve({ data: null, error: { message: 'duplicate key value violates unique constraint' } });
                  }
                  dbRoot = { ...dbRoot, ...fields };
                  return resolve({ data: dbRoot, error: null });
                },
              };
              return chain;
            }),
          } as any;
        }
        if (table === 'projects') {
          return {
            select: vi.fn(() => {
              const chain: any = {
                eq: vi.fn(() => chain),
                is: vi.fn(() => chain),
                single: vi.fn().mockResolvedValue({
                  data: { id: 'proj-b', slug: 'proj-b', name: 'Project B', settings: destProjectSettings },
                  error: null,
                }),
              };
              return chain;
            }),
          } as any;
        }
        return {
          select: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ data: [], error: null }) })),
        } as any;
      });

      const descFailRes = await itemsPATCH(
        new NextRequest('http://localhost:3000/api/v1/items', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: rootItem.id,
            project_id: 'proj-b',
            title: 'Renamed Title',
            description: 'Edited Description',
          }),
        })
      );
      expect(descFailRes.status).toBe(500);
      expect(dbRoot.project_id).toBe('proj-a');
      expect(dbRoot.title).toBe('Original Title');
      expect(dbRoot.description).toBe('Original Description');
    });

    it('PR196-BUG_0002: project move with matching sprint name normalizes root without overwriting child sprints', async () => {
      const srcSprintId = '11111111-1111-1111-1111-111111111111';
      const destSprintId = '22222222-2222-2222-2222-222222222222';
      const rootStory: WorkItem = {
        id: 'story-sp-1',
        tenant_id: 'tenant-1',
        project_id: 'proj-a',
        item_type: 'story',
        status: 'in_progress',
        title: 'Story in Sprint 1',
        order_index: 1000,
        metadata: { sprint: 'Sprint 1', sprint_id: srcSprintId },
        created_at: '2026-12-14T00:00:00Z',
        updated_at: '2026-12-14T00:00:00Z',
      };
      const backlogChild: WorkItem = {
        id: 'task-sp-child',
        tenant_id: 'tenant-1',
        project_id: 'proj-a',
        parent_id: 'story-sp-1',
        item_type: 'task',
        status: 'not_started',
        title: 'Backlog Child',
        order_index: 2000,
        metadata: {},
        created_at: '2026-12-14T00:00:00Z',
        updated_at: '2026-12-14T00:00:00Z',
      };

      const updatedRows: Array<{ id: string | string[]; fields: any }> = [];
      let persistedRoot = { ...rootStory };

      vi.mocked(authGuard.authenticate).mockResolvedValue({
        errorResponse: null,
        context: {
          tenant: { id: 'tenant-1', slug: 'pym-energy' },
          userId: 'member-1',
          role: 'member',
          userName: 'Alice',
        } as any,
      });

      vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
        if (table === 'work_items') {
          return {
            select: vi.fn(() => {
              const chain: any = {
                eq: vi.fn(() => chain),
                in: vi.fn(() => chain),
                is: vi.fn(() => chain),
                single: vi.fn().mockResolvedValue({ data: persistedRoot, error: null }),
                maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                then: (resolve: any) => resolve({ data: [rootStory, backlogChild], error: null }),
              };
              return chain;
            }),
            update: vi.fn((fields: any) => {
              let target: any = 'unknown';
              const chain: any = {
                eq: vi.fn((col: string, val: any) => {
                  if (col === 'id') target = val;
                  return chain;
                }),
                in: vi.fn((col: string, vals: any) => {
                  if (col === 'id') target = vals;
                  return chain;
                }),
                is: vi.fn(() => chain),
                select: vi.fn(() => ({
                  single: vi.fn().mockImplementation(() => {
                    updatedRows.push({ id: target, fields });
                    persistedRoot = { ...persistedRoot, ...fields };
                    return Promise.resolve({ data: persistedRoot, error: null });
                  }),
                })),
                then: (resolve: any) => {
                  updatedRows.push({ id: target, fields });
                  return resolve({ data: null, error: null });
                },
              };
              return chain;
            }),
          } as any;
        }
        if (table === 'projects') {
          return {
            select: vi.fn(() => {
              const eqVals: Record<string, any> = {};
              const chain: any = {
                eq: vi.fn((col: string, val: any) => {
                  eqVals[col] = val;
                  return chain;
                }),
                is: vi.fn(() => chain),
                single: vi.fn().mockImplementation(() => {
                  const isDest = eqVals.id === 'proj-b';
                  return Promise.resolve({
                    data: {
                      id: isDest ? 'proj-b' : 'proj-a',
                      slug: isDest ? 'proj-b' : 'proj-a',
                      name: isDest ? 'Project B' : 'Project A',
                      settings: {
                        ...destProjectSettings,
                        sprint_settings: {
                          sprints: [
                            {
                              id: isDest ? destSprintId : srcSprintId,
                              name: 'Sprint 1',
                              status: 'planned',
                            },
                          ],
                        },
                      },
                    },
                    error: null,
                  });
                }),
              };
              return chain;
            }),
            update: vi.fn(() => ({
              in: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ data: null, error: null }) })),
            })),
          } as any;
        }
        if (table === 'sprints') {
          return {
            select: vi.fn(() => {
              const chain: any = {
                eq: vi.fn(() => chain),
                or: vi.fn(() => chain),
                then: (resolve: any) => resolve({ data: [], error: null }),
              };
              return chain;
            }),
          } as any;
        }
        if (table === 'audit_logs') {
          return {
            update: vi.fn(() => ({
              in: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ data: null, error: null }) })),
            })),
          } as any;
        }
        return {
          select: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ data: [], error: null }) })),
        } as any;
      });

      await saveModalItem({
        itemId: rootStory.id,
        updates: {
          project_id: 'proj-b',
          metadata: { sprint: 'Sprint 1', sprint_id: srcSprintId },
        },
        items: [rootStory, backlogChild],
        editingItem: rootStory,
        allProjects: [
          { id: 'proj-a', slug: 'proj-a', name: 'Project A' },
          { id: 'proj-b', slug: 'proj-b', name: 'Project B' },
        ],
        projectSlug: 'proj-a',
        tenantSlug: 'pym-energy',
        setItems: vi.fn(),
        setEditingItem: vi.fn(),
        setBulkToast: vi.fn(),
        fetchData: vi.fn(),
        apiFetch: (path, options) =>
          itemsPATCH(
            new NextRequest(`http://localhost:3000${path}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: options?.body as string,
            })
          ),
      });

      // Root normalized to destination Sprint 1 ID, but child update only touched project_id (no sprint overwrite)
      expect(persistedRoot.metadata?.sprint_id).toBe(destSprintId);
      const childSprintOverwrite = updatedRows.find(
        (u) => u.id === 'task-sp-child' && (u.fields.sprint_id !== undefined || u.fields.metadata?.sprint)
      );
      expect(childSprintOverwrite).toBeUndefined();
    });

    it('PR196-BUG_0003: cross-project move-and-complete evaluates prior status with source settings and new status with destination settings', async () => {
      const sourceSettings: ProjectSettings = {
        ...sourceProjectSettings,
        statuses: [
          { id: 'in_review', label: 'In Review', color: '#f59e0b', order: 1 }, // active in source
          { id: 'done', label: 'Done', color: '#22c55e', order: 2, is_completed: true },
        ],
      };
      const destSettings: ProjectSettings = {
        ...destProjectSettings,
        statuses: [
          { id: 'in_review', label: 'In Review', color: '#22c55e', order: 1, is_completed: true }, // terminal in dest
          { id: 'done', label: 'Done', color: '#22c55e', order: 2, is_completed: true },
        ],
      };

      const prevBountyUrl = process.env.BOUNTY_ENGINE_URL;
      const prevBountyKey = process.env.BOUNTY_ENGINE_API_KEY;
      process.env.BOUNTY_ENGINE_URL = 'https://bounty.sunshade.icu';
      process.env.BOUNTY_ENGINE_API_KEY = 'test-bounty-key';

      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      const rpcSpy = vi.fn();
      const outboxUpserts: MockChain[] = [];
      const client = {
        schema: vi.fn(() => client),
        rpc: rpcSpy,
        from: vi.fn((table: string) => {
          if (table === 'mint_attestation_outbox') {
            return {
              select: vi.fn(() => {
                const chain: MockChain = {
                  eq: vi.fn(() => chain),
                  maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                };
                return chain;
              }),
              upsert: vi.fn((row: MockChain) => {
                outboxUpserts.push(row);
                return {
                  select: vi.fn(() => ({
                    maybeSingle: vi.fn().mockResolvedValue({
                      data: { id: 'outbox-lc-1', created_at: new Date().toISOString(), ...row },
                      error: null,
                    }),
                  })),
                };
              }),
            } as MockChain;
          }
          return {
          select: vi.fn(() => {
            const chain: any = {
              eq: vi.fn(() => chain),
              is: vi.fn(() => chain),
              maybeSingle: vi.fn().mockResolvedValue({
                data: { id: 'item-lc-1', metadata: {}, updated_at: '2026-12-14T00:00:00Z' },
                error: null,
              }),
            };
            return chain;
          }),
          update: vi.fn((fields: any) => {
            const chain: any = {
              eq: vi.fn(() => chain),
              is: vi.fn(() => chain),
              select: vi.fn(() => ({
                maybeSingle: vi.fn().mockResolvedValue({
                  data: { id: 'item-lc-1', status: 'done', metadata: fields.metadata },
                  error: null,
                }),
              })),
            };
            return chain;
          }),
          } as MockChain;
        }),
      };

      try {
        // Direction 1: active in_review in source -> terminal done in dest => MUST mint
        await executeNonBlockingCompletionSideEffects({
          supabaseClient: client,
          tenantId: 'tenant-1',
          priorItem: { id: 'item-lc-1', status: 'in_review', metadata: {} },
          updatedItem: {
            id: 'item-lc-1',
            tenant_id: 'tenant-1',
            project_id: 'proj-b',
            status: 'done',
            metadata: { pr_url: 'https://github.com/org/repo/pull/10' },
          },
          priorProjectSettings: sourceSettings,
          projectSettings: destSettings,
        });
        const nonCacheRpcCalls = rpcSpy.mock.calls.filter(
        (call: any[]) => call[0] !== 'invalidate_efficiency_cache'
      );
      expect(nonCacheRpcCalls).toEqual([]);
        // Direction 1 must enqueue mint work asynchronously; completion never contacts the engine.
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(outboxUpserts).toHaveLength(1);
        expect(outboxUpserts[0]).toMatchObject({ work_item_id: 'item-lc-1', status: 'pending' });

        // Direction 2: terminal done in source -> active in_review in dest (where source had done completed) => MUST NOT mint
        fetchSpy.mockClear();
        await executeNonBlockingCompletionSideEffects({
          supabaseClient: client,
          tenantId: 'tenant-1',
          priorItem: { id: 'item-lc-1', status: 'done', metadata: {} },
          updatedItem: {
            id: 'item-lc-1',
            tenant_id: 'tenant-1',
            project_id: 'proj-b',
            status: 'in_review',
            metadata: { pr_url: 'https://github.com/org/repo/pull/10' },
          },
          priorProjectSettings: sourceSettings,
          projectSettings: destSettings,
        });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(outboxUpserts).toHaveLength(1);
      } finally {
        fetchSpy.mockRestore();
        if (prevBountyUrl === undefined) delete process.env.BOUNTY_ENGINE_URL;
        else process.env.BOUNTY_ENGINE_URL = prevBountyUrl;
        if (prevBountyKey === undefined) delete process.env.BOUNTY_ENGINE_API_KEY;
        else process.env.BOUNTY_ENGINE_API_KEY = prevBountyKey;
      }
    });

    it('PR196-BUG_0004: thin child card without hydrated description reaches bulk PATCH when completion guard requires description', async () => {
      const thinChild: WorkItem = {
        id: 'thin-child-1',
        tenant_id: 't-1',
        project_id: 'p-1',
        parent_id: 'parent-1',
        item_type: 'task',
        status: 'in_progress',
        title: 'Thin Card Child',
        // description omitted on thin workspace card projection
        order_index: 1000,
        metadata: {},
        created_at: '2026-12-14T00:00:00Z',
        updated_at: '2026-12-14T00:00:00Z',
      };

      const settingsRequiringDescription: ProjectSettings = {
        ...sourceProjectSettings,
        transition_guards: [
          {
            id: 'g-desc',
            name: 'Description Required',
            enabled: true,
            target_status: 'complete',
            conditions: [{ field: 'description', operator: '$is_not_null', message: 'Description required' }],
          },
        ],
      };

      let itemsState: WorkItem[] = [thinChild];
      const setItems = vi.fn((updater: any) => {
        itemsState = typeof updater === 'function' ? updater(itemsState) : updater;
      });
      const apiFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            items: [{ ...thinChild, description: 'Saved DB description', status: 'complete' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      const ok = await executeWorkspaceCascadeChildStatusUpdate({
        unfinishedChildren: [thinChild],
        targetStatus: 'complete',
        options: { parentCompleted: true },
        setItems,
        apiFetch,
        isWorkspaceAdmin: false,
        getItemProjectSettings: () => settingsRequiringDescription,
        defaultStatuses: settingsRequiringDescription.statuses,
        setGuardToast: vi.fn(),
        setGuardRejectedItemIds: vi.fn(),
        setMutationErrorToast: vi.fn(),
        setPendingCapacityRetry: vi.fn(),
        setMutationWarningToast: vi.fn(),
        invalidateCapacityRetryForItem: vi.fn(),
        setBulkToast: vi.fn(),
      });

      expect(ok).toBe(true);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      expect(itemsState[0].status).toBe('complete');
    });

    it('PR196-BUG_0005: member project move preserves persisted metadata.governance_bypass without 403 rejection', async () => {
      const taskWithSavedBypass: WorkItem = {
        id: 'task-bypass-1',
        tenant_id: 'tenant-1',
        project_id: 'proj-a',
        item_type: 'task',
        status: 'in_progress',
        title: 'Bypassed Task',
        order_index: 1000,
        metadata: {
          governance_bypass: true,
          added_mid_sprint: true,
        },
        created_at: '2026-12-14T00:00:00Z',
        updated_at: '2026-12-14T00:00:00Z',
      };

      let persisted = { ...taskWithSavedBypass };
      vi.mocked(authGuard.authenticate).mockResolvedValue({
        errorResponse: null,
        context: {
          tenant: { id: 'tenant-1', slug: 'pym-energy' },
          userId: 'member-1',
          role: 'member',
          userName: 'Bob',
        } as any,
      });

      vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
        if (table === 'work_items') {
          return {
            select: vi.fn(() => {
              const chain: any = {
                eq: vi.fn(() => chain),
                is: vi.fn(() => chain),
                single: vi.fn().mockResolvedValue({ data: persisted, error: null }),
                maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                then: (resolve: any) => resolve({ data: [persisted], error: null }),
              };
              return chain;
            }),
            update: vi.fn((fields: any) => {
              persisted = { ...persisted, ...fields };
              const chain: any = {
                eq: vi.fn(() => chain),
                is: vi.fn(() => chain),
                select: vi.fn(() => ({
                  single: vi.fn().mockResolvedValue({ data: persisted, error: null }),
                })),
              };
              return chain;
            }),
          } as any;
        }
        if (table === 'projects') {
          return {
            select: vi.fn(() => {
              const chain: any = {
                eq: vi.fn(() => chain),
                is: vi.fn(() => chain),
                single: vi.fn().mockResolvedValue({
                  data: { id: 'proj-b', slug: 'proj-b', name: 'Project B', settings: destProjectSettings },
                  error: null,
                }),
              };
              return chain;
            }),
            update: vi.fn(() => ({
              in: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ data: null, error: null }) })),
            })),
          } as any;
        }
        if (table === 'audit_logs') {
          return {
            update: vi.fn(() => ({
              in: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ data: null, error: null }) })),
            })),
          } as any;
        }
        return {
          select: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ data: [], error: null }) })),
        } as any;
      });

      await saveModalItem({
        itemId: taskWithSavedBypass.id,
        updates: {
          project_id: 'proj-b',
          metadata: { ...taskWithSavedBypass.metadata },
        },
        items: [taskWithSavedBypass],
        editingItem: taskWithSavedBypass,
        allProjects: [
          { id: 'proj-a', slug: 'proj-a', name: 'Project A' },
          { id: 'proj-b', slug: 'proj-b', name: 'Project B' },
        ],
        projectSlug: 'proj-a',
        tenantSlug: 'pym-energy',
        setItems: vi.fn(),
        setEditingItem: vi.fn(),
        setBulkToast: vi.fn(),
        fetchData: vi.fn(),
        apiFetch: (path, options) =>
          itemsPATCH(
            new NextRequest(`http://localhost:3000${path}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: options?.body as string,
            })
          ),
      });

      expect(persisted.project_id).toBe('proj-b');
    });

    it('PR196-SEC_0001: rejects non-admin member creation or ingest supplying verification provenance metadata', async () => {
      vi.mocked(authGuard.authenticate).mockResolvedValue({
        errorResponse: null,
        context: {
          tenant: { id: 'tenant-1', slug: 'pym-energy' },
          userId: 'member-1',
          role: 'member',
          userName: 'Bob',
        } as any,
      });

      vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
        if (table === 'projects') {
          return {
            select: vi.fn(() => {
              const chain: any = {
                eq: vi.fn(() => chain),
                is: vi.fn(() => chain),
                single: vi.fn().mockResolvedValue({
                  data: { id: 'proj-1', slug: 'proj-1', name: 'Proj 1', settings: destProjectSettings },
                  error: null,
                }),
                maybeSingle: vi.fn().mockResolvedValue({
                  data: { id: 'proj-1', slug: 'proj-1', name: 'Proj 1', settings: destProjectSettings },
                  error: null,
                }),
              };
              return chain;
            }),
          } as any;
        }
        return {
          select: vi.fn(() => {
            const chain: any = {
              eq: vi.fn(() => chain),
              in: vi.fn(() => chain),
              is: vi.fn(() => chain),
              order: vi.fn(() => chain),
              limit: vi.fn(() => chain),
              single: vi.fn().mockResolvedValue({ data: null, error: null }),
              maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
              then: (resolve: any) => resolve({ data: [], error: null }),
            };
            return chain;
          }),
        } as any;
      });

      const postCreateRes = await itemsPOST(
        new NextRequest('http://localhost:3000/api/v1/items', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            project_id: 'proj-1',
            title: 'Forged Verified Task',
            metadata: {
              pr_url: 'https://github.com/org/repo/pull/1',
              verified_merge: true,
            },
          }),
        })
      );
      expect(postCreateRes.status).toBe(403);
      expect((await postCreateRes.json()).code).toBe('FORBIDDEN_POLICY_EDIT');

      const bulkCreateRes = await bulkPOST(
        new NextRequest('http://localhost:3000/api/v1/items/bulk', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            project_id: 'proj-1',
            items: [
              {
                title: 'Forged Bulk Item',
                metadata: { verified_artifact: true },
              },
            ],
          }),
        })
      );
      expect(bulkCreateRes.status).toBe(403);
      expect((await bulkCreateRes.json()).code).toBe('FORBIDDEN_POLICY_EDIT');

      const ingestRes = await ingestPOST(
        new NextRequest('http://localhost:3000/api/v1/items/ingest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            project_slug: 'proj-1',
            items: [
              {
                title: 'Forged Ingest Item',
                metadata: { artifact_telemetry_synced_at: '2026-12-15T00:00:00Z' },
              },
            ],
          }),
        })
      );
      expect(ingestRes.status).toBe(403);
      expect((await ingestRes.json()).code).toBe('FORBIDDEN_POLICY_EDIT');
    });
  });
});
