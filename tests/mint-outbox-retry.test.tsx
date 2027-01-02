import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
  attestAndMintEfficiencyYield,
  computeNextRetryAt,
  enqueueMintAttestation,
  replayDueMintOutboxEntries,
  resolveBountyEngineBaseUrl,
  sweepOrphanedPendingMints,
} from '@/lib/services/efficiencyMintBridge';
import {
  executeNonBlockingCompletionSideEffects,
  retryWorkItemMintAttestation,
} from '@/lib/service-refusal-server';
import { POST as retryMintPOST } from '@/app/api/v1/items/[id]/retry-mint/route';
import { POST as cronRetryPOST } from '@/app/api/cron/mint-outbox-retry/route';
import { WorkItemInspectorDrawer } from '@/components/drawer/WorkItemInspectorDrawer';
import { WorkItemModal } from '@/components/WorkItemModal';
import { MutationWarningToast } from '@/components/board/MutationErrorFeedback';
import * as authGuard from '@/lib/auth-guard';
import { supabaseAdmin } from '@/lib/db';
import type { WorkItemWithProjectMode } from '@/types/statements';
import type { WorkItem, ProjectSettings } from '@/types/tracker';


// Supabase mock chains in these tests are loosely typed by design: the real
// client is deeply generic and structural mock builders cannot satisfy it.
// The escape hatch is consolidated in this alias; proper mock typing is
// tracked in STORY-TRK-LINT-BURNDOWN.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockChain = any;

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

function makeInMemorySupabase(initialState?: {
  outbox?: any[];
  workItems?: any[];
  projects?: any[];
  tenantMembers?: Array<{ user_id: string; tenant_id: string }>;
  authUsers?: Record<string, { email?: string; fullName?: string }>;
}) {
  const outbox = [...(initialState?.outbox || [])];
  const workItems = [...(initialState?.workItems || [])];
  const projects = [...(initialState?.projects || [])];
  const tenantMembers = [...(initialState?.tenantMembers || [])];
  const authUsers = initialState?.authUsers || {};

  const makeTable = (table: string) => {
    if (table === 'mint_attestation_outbox') {
      return {
        select: vi.fn(() => {
          const filters: Array<(row: any) => boolean> = [];
          let orderCol: string | null = null;
          let orderAsc = true;
          const runFilter = () => {
            const matched = outbox.filter((r) => filters.every((f) => f(r)));
            if (orderCol) {
              const col = orderCol;
              matched.sort((a, b) => {
                const av = String(a[col] || '');
                const bv = String(b[col] || '');
                return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
              });
            }
            return matched;
          };
          const chain: any = {
            eq: vi.fn((col: string, val: any) => {
              filters.push((r) => r[col] === val);
              return chain;
            }),
            in: vi.fn((col: string, vals: any[]) => {
              filters.push((r) => vals.includes(r[col]));
              return chain;
            }),
            lte: vi.fn((col: string, val: any) => {
              filters.push((r) => Boolean(r[col]) && String(r[col]) <= String(val));
              return chain;
            }),
            order: vi.fn((col: string, opts?: { ascending?: boolean }) => {
              orderCol = col;
              orderAsc = opts?.ascending !== false;
              return chain;
            }),
            limit: vi.fn((n: number) => {
              const matched = runFilter().slice(0, n);
              return Promise.resolve({ data: matched, error: null });
            }),
            maybeSingle: vi.fn(() => {
              const matched = runFilter()[0] || null;
              return Promise.resolve({ data: matched, error: null });
            }),
            then: (resolve: any) => resolve({ data: runFilter(), error: null }),
          };
          return chain;
        }),
        upsert: vi.fn((row: any) => {
          const idx = outbox.findIndex((r) => r.work_item_id === row.work_item_id);
          const saved =
            idx >= 0
              ? { ...outbox[idx], ...row }
              : { id: `outbox-${outbox.length + 1}`, created_at: new Date().toISOString(), ...row };
          if (idx >= 0) outbox[idx] = saved;
          else outbox.push(saved);
          return {
            select: vi.fn(() => ({
              maybeSingle: vi.fn().mockResolvedValue({ data: saved, error: null }),
            })),
          };
        }),
        update: vi.fn((patch: any) => {
          const filters: Array<(row: any) => boolean> = [];
          const applyUpdate = () => {
            let updated: any = null;
            for (let i = 0; i < outbox.length; i++) {
              if (filters.every((f) => f(outbox[i]))) {
                outbox[i] = { ...outbox[i], ...patch };
                updated = outbox[i];
              }
            }
            return updated;
          };
          const chain: any = {
            eq: vi.fn((col: string, val: any) => {
              filters.push((r) => r[col] === val);
              return chain;
            }),
            select: vi.fn(() => ({
              maybeSingle: vi.fn(() => Promise.resolve({ data: applyUpdate(), error: null })),
            })),
            then: (resolve: any) => resolve({ data: applyUpdate(), error: null }),
          };
          return chain;
        }),
      };
    }

    if (table === 'work_items') {
      const resolveCol = (row: MockChain, col: string) => {
        const arrow = col.match(/^([A-Za-z0-9_]+)->>([A-Za-z0-9_]+)$/);
        if (arrow) return row?.[arrow[1]]?.[arrow[2]];
        return row?.[col];
      };
      return {
        select: vi.fn(() => {
          const filters: Array<(row: any) => boolean> = [];
          const chain: any = {
            eq: vi.fn((col: string, val: any) => {
              filters.push((r) => resolveCol(r, col) === val);
              return chain;
            }),
            or: vi.fn((expr: string) => {
              const parts = expr.split(',');
              filters.push((r) =>
                parts.some((p) => {
                  const [field, , val] = p.split('.');
                  return r[field] === val;
                })
              );
              return chain;
            }),
            is: vi.fn((col: string, val: any) => {
              filters.push((r) => (val === null ? r[col] == null : r[col] === val));
              return chain;
            }),
            maybeSingle: vi.fn(() => {
              const found = workItems.find((r) => filters.every((f) => f(r))) || null;
              return Promise.resolve({ data: found, error: null });
            }),
            single: vi.fn(() => {
              const found = workItems.find((r) => filters.every((f) => f(r))) || null;
              return Promise.resolve({ data: found, error: null });
            }),
            limit: vi.fn((n: number) => {
              const matched = workItems.filter((r) => filters.every((f) => f(r))).slice(0, n);
              return Promise.resolve({ data: matched, error: null });
            }),
            then: (resolve: MockChain) =>
              resolve({ data: workItems.filter((r) => filters.every((f) => f(r))), error: null }),
          };
          return chain;
        }),
        update: vi.fn((patch: any) => {
          const filters: Array<(row: any) => boolean> = [];
          const apply = () => {
            let updated: any = null;
            for (let i = 0; i < workItems.length; i++) {
              if (filters.every((f) => f(workItems[i]))) {
                workItems[i] = { ...workItems[i], ...patch };
                updated = workItems[i];
              }
            }
            return updated;
          };
          const chain: any = {
            eq: vi.fn((col: string, val: any) => {
              filters.push((r) => r[col] === val);
              return chain;
            }),
            is: vi.fn((col: string, val: any) => {
              filters.push((r) => (val === null ? r[col] == null : r[col] === val));
              return chain;
            }),
            select: vi.fn(() => ({
              maybeSingle: vi.fn(() => Promise.resolve({ data: apply(), error: null })),
              single: vi.fn(() => Promise.resolve({ data: apply(), error: null })),
            })),
          };
          return chain;
        }),
      };
    }

    if (table === 'projects') {
      return {
        select: vi.fn(() => {
          const filters: Array<(row: any) => boolean> = [];
          const chain: any = {
            eq: vi.fn((col: string, val: any) => {
              filters.push((r) => r[col] === val);
              return chain;
            }),
            is: vi.fn((col: string, val: any) => {
              filters.push((r) => (val === null ? r[col] == null : r[col] === val));
              return chain;
            }),
            maybeSingle: vi.fn(() => {
              const found = projects.find((r) => filters.every((f) => f(r))) || null;
              return Promise.resolve({ data: found, error: null });
            }),
            single: vi.fn(() => {
              const found = projects.find((r) => filters.every((f) => f(r))) || null;
              return Promise.resolve({ data: found, error: null });
            }),
          };
          return chain;
        }),
      };
    }

    if (table === 'tenant_members') {
      return {
        select: vi.fn(() => {
          const filters: Array<(row: MockChain) => boolean> = [];
          const chain: MockChain = {
            eq: vi.fn((col: string, val: MockChain) => {
              filters.push((r) => r[col] === val);
              return chain;
            }),
            then: (resolve: MockChain) =>
              resolve({ data: tenantMembers.filter((r) => filters.every((f) => f(r))), error: null }),
          };
          return chain;
        }),
      };
    }

    return {};
  };

  const client: any = {
    schema: vi.fn(() => client),
    from: vi.fn(makeTable),
    rpc: vi.fn(),
    auth: {
      admin: {
        getUserById: vi.fn(async (userId: string) => {
          const user = authUsers[userId];
          if (!user) return { data: { user: null }, error: { message: 'not found' } };
          return {
            data: {
              user: {
                id: userId,
                email: user.email,
                user_metadata: { full_name: user.fullName, name: user.fullName },
              },
            },
            error: null,
          };
        }),
      },
    },
  };

  return { client, outbox, workItems, projects };
}

describe('TASK-TRK-MINT-OUTBOX-RETRY-QUEUE: Durable Outbox & Retry Attestation', () => {
  const prevEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    vi.clearAllMocks();
    prevEnv.BOUNTY_ENGINE_URL = process.env.BOUNTY_ENGINE_URL;
    prevEnv.BOUNTY_ENGINE_API_KEY = process.env.BOUNTY_ENGINE_API_KEY;
    prevEnv.CRON_SECRET = process.env.CRON_SECRET;
    process.env.BOUNTY_ENGINE_URL = 'https://bounty.sunshade.icu';
    process.env.BOUNTY_ENGINE_API_KEY = 'bounty-svc-secret';
    process.env.CRON_SECRET = 'cron-test-secret';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('computes exponential backoff timestamps capped at 24 hours', () => {
    const base = new Date('2026-12-15T00:00:00.000Z');
    expect(computeNextRetryAt(1, base)).toBe('2026-12-15T00:01:00.000Z');
    expect(computeNextRetryAt(2, base)).toBe('2026-12-15T00:02:00.000Z');
    expect(computeNextRetryAt(3, base)).toBe('2026-12-15T00:04:00.000Z');
    expect(computeNextRetryAt(20, base)).toBe('2026-12-16T00:00:00.000Z');
  });

  it('enqueues outbox row on completion without contacting engine, drains failures with backoff, and replays idempotently', async () => {
    const item: WorkItemWithProjectMode = {
      id: 'item-outbox-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      item_type: 'task',
      status: 'complete',
      assignee: 'tympollack',
      project_ledger_mode: 'standard_workspace',
      metadata: {
        story_points: 3,
        complexity: 2,
        commit_sha: 'commit-12345678',
      },
      updated_at: '2026-12-15T00:00:00.000Z',
    };
    const projectSettings: ProjectSettings = {
      schema_version: '1.0',
      custom_fields: [],
      statuses: [{ id: 'complete', label: 'Complete', color: '#22c55e', order: 4, is_completed: true }],
      hierarchy: [{ type: 'task', label: 'Task', color: '#34d399', level: 1, allowed_parents: [] }],
    };

    const { client, outbox, workItems } = makeInMemorySupabase({
      workItems: [item],
      projects: [{ id: 'proj-1', settings: projectSettings }],
    });

    // 1. Completion enqueues asynchronously: no outbound HTTP, item stamped pending, row due immediately
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const sideEffectRes = await executeNonBlockingCompletionSideEffects({
      supabaseClient: client,
      tenantId: 'tenant-1',
      priorItem: { ...item, status: 'in_progress' },
      updatedItem: item,
      projectSettings,
    });

    expect(sideEffectRes.item.status).toBe('complete');
    expect(sideEffectRes.item.metadata.mint_status).toBe('pending');
    expect(sideEffectRes.item.metadata.mint_queued_at).toBeTruthy();
    expect(sideEffectRes.item.metadata.mint_error).toBeUndefined();
    expect(sideEffectRes.warnings).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();

    expect(outbox).toHaveLength(1);
    expect(outbox[0].work_item_id).toBe('item-outbox-1');
    expect(outbox[0].status).toBe('pending');
    expect(outbox[0].attempts).toBe(0);
    expect(outbox[0].next_retry_at).toBeTruthy();

    // 2. Drain attempt fails with 503 -> row marked failed with backoff, item stays complete
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Bounty Engine temporarily overloaded' }), {
        status: 503,
      })
    );

    const failedReplay = await replayDueMintOutboxEntries(client);
    expect(failedReplay.processed).toBe(1);
    expect(failedReplay.attested).toBe(0);
    expect(failedReplay.failed).toBe(1);
    expect(outbox[0].status).toBe('failed');
    expect(outbox[0].attempts).toBe(1);
    expect(outbox[0].last_error).toContain('HTTP 503');
    expect(workItems[0].status).toBe('complete');

    // 3. Make outbox entry due again and replay via cron helper -> succeeds and marks attested
    outbox[0].next_retry_at = new Date(Date.now() - 60_000).toISOString();
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'attested', attestation: { id: 'att-replayed' } }), {
        status: 200,
      })
    );

    const replaySummary = await replayDueMintOutboxEntries(client);
    expect(replaySummary.processed).toBe(1);
    expect(replaySummary.attested).toBe(1);
    expect(replaySummary.failed).toBe(0);
    expect(outbox[0].status).toBe('attested');
    expect(outbox[0].attempts).toBe(2);
    expect(outbox[0].last_error).toBeNull();
    expect(workItems[0].metadata.mint_status).toBe('attested');
    expect(workItems[0].metadata.mint_error).toBeUndefined();

    // 3. Subsequent attestation attempt on already-attested item short-circuits with 0 outbound HTTP calls
    fetchSpy.mockClear();
    const idempotentRes = await attestAndMintEfficiencyYield(client, workItems[0], {
      projectSettings,
    });
    expect(idempotentRes.status).toBe('already_attested');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('terminalizes rows that reach the attempts cap with next_retry_at null and no further retries', async () => {
    const item: WorkItemWithProjectMode = {
      id: 'item-cap-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      item_type: 'task',
      status: 'complete',
      assignee: 'tympollack',
      project_ledger_mode: 'standard_workspace',
      metadata: { story_points: 1, complexity: 1, commit_sha: 'commit-capped01', mint_status: 'failed', mint_error: 'HTTP 503' },
      updated_at: '2026-12-15T00:00:00.000Z',
    };

    const { client, outbox } = makeInMemorySupabase({
      workItems: [item],
      projects: [
        {
          id: 'proj-1',
          settings: {
            statuses: [{ id: 'complete', label: 'Complete', color: '#22c55e', order: 4, is_completed: true }],
          },
        },
      ],
      outbox: [
        {
          id: 'outbox-cap',
          work_item_id: 'item-cap-1',
          tenant_id: 'tenant-1',
          project_id: 'proj-1',
          payload: {
            work_item_id: 'item-cap-1',
            tenant_id: 'tenant-1',
            project_id: 'proj-1',
            artifact_type: 'commit_sha',
            artifact_ref: 'commit-capped01',
          },
          status: 'failed',
          attempts: 11,
          next_retry_at: new Date(Date.now() - 10_000).toISOString(),
          last_error: 'HTTP 503',
        },
      ],
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'still down' }), { status: 503 })
    );

    const replay = await replayDueMintOutboxEntries(client);
    expect(replay.processed).toBe(1);
    expect(replay.failed).toBe(1);

    // The twelfth failure is terminal: attempts stop consuming the automatic
    // retry budget and the row no longer becomes due.
    expect(outbox[0].attempts).toBe(12);
    expect(outbox[0].next_retry_at).toBeNull();
    expect(outbox[0].last_error).toContain('Terminal after 12 attempts');
    expect(outbox[0].status).toBe('failed');

    // A terminal row is never leased again even when nothing else is in flight.
    fetchSpy.mockClear();
    const secondReplay = await replayDueMintOutboxEntries(client);
    expect(secondReplay.processed).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('resolves the display assignee to recipient_user_id through the tenant roster', async () => {
    const item: WorkItemWithProjectMode = {
      id: 'item-resolution-1',
      // unique tenant id: the resolution cache is module-scoped, so this test
      // must not share a tenant key with tests that resolve against empty rosters
      tenant_id: 'tenant-resolution-pos',
      project_id: 'proj-1',
      item_type: 'task',
      status: 'complete',
      assignee: 'tympollack',
      project_ledger_mode: 'standard_workspace',
      metadata: {
        story_points: 3,
        complexity: 2,
        commit_sha: 'commit-12345678',
      },
      updated_at: '2026-12-15T00:00:00.000Z',
    };
    const projectSettings: ProjectSettings = {
      schema_version: '1.0',
      custom_fields: [],
      statuses: [{ id: 'complete', label: 'Complete', color: '#22c55e', order: 4, is_completed: true }],
      hierarchy: [{ type: 'task', label: 'Task', color: '#34d399', level: 1, allowed_parents: [] }],
    };

    const { client, outbox } = makeInMemorySupabase({
      workItems: [item],
      projects: [{ id: 'proj-1', settings: projectSettings }],
      tenantMembers: [{ user_id: 'u-tympollack', tenant_id: 'tenant-resolution-pos' }],
      authUsers: {
        'u-tympollack': { email: 'tympollack@example.com', fullName: 'Tym Pollack' },
      },
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'attested', attestation: { id: 'att-1' } }), { status: 200 })
    );

    const result = await attestAndMintEfficiencyYield(client, item, { projectSettings });

    expect(result.status).toBe('attested');
    expect(result.payload?.recipient_user_id).toBe('u-tympollack');
    expect(outbox[0]?.payload?.recipient_user_id).toBe('u-tympollack');
  });

  it('mints to the ecosystem pool when the assignee matches no tenant member', async () => {
    const item: WorkItemWithProjectMode = {
      id: 'item-resolution-neg',
      tenant_id: 'tenant-resolution-neg',
      project_id: 'proj-1',
      item_type: 'task',
      status: 'complete',
      assignee: 'unknown-person',
      project_ledger_mode: 'standard_workspace',
      metadata: {
        story_points: 3,
        complexity: 2,
        commit_sha: 'commit-12345678',
      },
      updated_at: '2026-12-15T00:00:00.000Z',
    };
    const projectSettings: ProjectSettings = {
      schema_version: '1.0',
      custom_fields: [],
      statuses: [{ id: 'complete', label: 'Complete', color: '#22c55e', order: 4, is_completed: true }],
      hierarchy: [{ type: 'task', label: 'Task', color: '#34d399', level: 1, allowed_parents: [] }],
    };

    const { client } = makeInMemorySupabase({
      workItems: [item],
      projects: [{ id: 'proj-1', settings: projectSettings }],
      tenantMembers: [{ user_id: 'u-tympollack', tenant_id: 'tenant-resolution-neg' }],
      authUsers: {
        'u-tympollack': { email: 'tympollack@example.com', fullName: 'Tym Pollack' },
      },
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'attested', attestation: { id: 'att-2' } }), { status: 200 })
    );

    const result = await attestAndMintEfficiencyYield(client, item, { projectSettings });

    // resolution failing must not fail the mint — the fallback is the ecosystem pool
    expect(result.status).toBe('attested');
    expect(result.payload?.recipient_user_id).toBeNull();
  });

  it('skips soft-deleted work items during outbox replay', async () => {
    const { client, outbox } = makeInMemorySupabase({
      outbox: [
        {
          id: 'outbox-del',
          work_item_id: 'item-deleted',
          tenant_id: 'tenant-1',
          project_id: 'proj-1',
          payload: { work_item_id: 'item-deleted', tenant_id: 'tenant-1', project_id: 'proj-1' },
          status: 'failed',
          attempts: 1,
          next_retry_at: new Date(Date.now() - 10_000).toISOString(),
        },
      ],
      workItems: [
        {
          id: 'item-deleted',
          tenant_id: 'tenant-1',
          project_id: 'proj-1',
          status: 'complete',
          deleted_at: '2026-12-15T01:00:00.000Z',
        },
      ],
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await replayDueMintOutboxEntries(client);
    expect(res.processed).toBe(1);
    expect(res.attested).toBe(0);
    expect(res.results).toEqual([{ work_item_id: 'item-deleted', status: 'skipped' }]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(outbox[0].status).toBe('failed');
  });

  it('POST /api/v1/items/[id]/retry-mint enforces auth/role/completion checks and replays failed items cleanly', async () => {
    // 1. Unauthenticated -> 401
    vi.mocked(authGuard.authenticate).mockResolvedValueOnce({
      context: null,
      errorResponse: new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }) as any,
    });
    const res401 = await retryMintPOST(
      new NextRequest('http://localhost:3000/api/v1/items/item-1/retry-mint', { method: 'POST' }),
      { params: Promise.resolve({ id: 'item-1' }) }
    );
    expect(res401.status).toBe(401);

    // 2. Viewer -> 403
    vi.mocked(authGuard.authenticate).mockResolvedValueOnce({
      errorResponse: null,
      context: { tenant: { id: 'tenant-1', slug: 'acme' }, userId: 'u-v', role: 'viewer' } as any,
    });
    const res403 = await retryMintPOST(
      new NextRequest('http://localhost:3000/api/v1/items/item-1/retry-mint', { method: 'POST' }),
      { params: Promise.resolve({ id: 'item-1' }) }
    );
    expect(res403.status).toBe(403);

    // 3. Missing item -> 404, non-completed item -> 409
    const projectSettings: ProjectSettings = {
      schema_version: '1.0',
      custom_fields: [],
      statuses: [
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2, is_completed: false },
        { id: 'complete', label: 'Complete', color: '#22c55e', order: 4, is_completed: true },
      ],
      hierarchy: [{ type: 'task', label: 'Task', color: '#34d399', level: 1, allowed_parents: [] }],
    };

    const openItemId = '11111111-1111-4111-8111-111111111111';
    const failedItemId = '22222222-2222-4222-8222-222222222222';

    const mem = makeInMemorySupabase({
      workItems: [
        {
          id: openItemId,
          external_ref_id: 'TASK-OPEN',
          tenant_id: 'tenant-1',
          project_id: 'proj-1',
          status: 'in_progress',
          metadata: {},
        },
        {
          id: failedItemId,
          external_ref_id: 'TASK-FAILED',
          tenant_id: 'tenant-1',
          project_id: 'proj-1',
          status: 'complete',
          metadata: {
            pr_url: 'https://github.com/org/repo/pull/88',
            mint_status: 'failed',
            mint_error: 'RPC MINT_FAILED',
          },
          updated_at: '2026-12-15T00:00:00.000Z',
        },
      ],
      projects: [{ id: 'proj-1', settings: projectSettings }],
      outbox: [
        {
          id: 'outbox-failed-1',
          work_item_id: failedItemId,
          tenant_id: 'tenant-1',
          project_id: 'proj-1',
          payload: {},
          status: 'failed',
          attempts: 1,
        },
      ],
    });

    (supabaseAdmin as any).schema = mem.client.schema;
    vi.mocked(supabaseAdmin.from).mockImplementation(mem.client.from);

    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: { tenant: { id: 'tenant-1', slug: 'acme' }, userId: 'u-1', role: 'member' } as any,
    });

    const res404 = await retryMintPOST(
      new NextRequest('http://localhost:3000/api/v1/items/missing-id/retry-mint', { method: 'POST' }),
      { params: Promise.resolve({ id: 'missing-id' }) }
    );
    expect(res404.status).toBe(404);

    const res409 = await retryMintPOST(
      new NextRequest(`http://localhost:3000/api/v1/items/${openItemId}/retry-mint`, { method: 'POST' }),
      { params: Promise.resolve({ id: openItemId }) }
    );
    expect(res409.status).toBe(409);

    // 4. Retry fails again -> 502 with structured warning, item remains complete
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Upstream 502 Bad Gateway' }), { status: 502 })
    );

    const res502 = await retryMintPOST(
      new NextRequest(`http://localhost:3000/api/v1/items/${failedItemId}/retry-mint`, {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: failedItemId }) }
    );
    expect(res502.status).toBe(502);
    const json502 = await res502.json();
    expect(json502.success).toBe(false);
    expect(json502.item.status).toBe('complete');
    expect(json502.warnings[0]).toMatchObject({
      code: 'MINT_DEFERRED',
      details: expect.objectContaining({ work_item_id: failedItemId }),
    });

    // 5. Retry succeeds via external_ref_id too -> 200, clears mint_error, sets mint_status: 'attested'
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'attested', attestation: { id: 'att-fixed' } }), {
        status: 200,
      })
    );

    const res200 = await retryMintPOST(
      new NextRequest('http://localhost:3000/api/v1/items/TASK-FAILED/retry-mint', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'TASK-FAILED' }) }
    );
    expect(res200.status).toBe(200);
    const json200 = await res200.json();
    expect(json200.success).toBe(true);
    expect(json200.status).toBe('attested');
    expect(json200.item.metadata.mint_status).toBe('attested');
    expect(json200.item.metadata.mint_error).toBeUndefined();
    expect(mem.outbox[0].status).toBe('attested');
  });

  it('POST /api/cron/mint-outbox-retry enforces CRON_SECRET and replays due failed rows', async () => {
    const res401 = await cronRetryPOST(
      new NextRequest('http://localhost:3000/api/cron/mint-outbox-retry', {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong-secret' },
      })
    );
    expect(res401.status).toBe(401);

    const mem = makeInMemorySupabase({
      outbox: [
        {
          id: 'outbox-cron-1',
          work_item_id: 'item-cron-1',
          tenant_id: 'tenant-1',
          project_id: 'proj-1',
          payload: {
            work_item_id: 'item-cron-1',
            tenant_id: 'tenant-1',
            project_id: 'proj-1',
            artifact_type: 'commit_sha',
            artifact_ref: 'commit-abcdef12',
          },
          status: 'failed',
          attempts: 1,
          next_retry_at: new Date(Date.now() - 5000).toISOString(),
        },
      ],
      workItems: [
        {
          id: 'item-cron-1',
          tenant_id: 'tenant-1',
          project_id: 'proj-1',
          status: 'complete',
          metadata: { commit_sha: 'commit-abcdef12', mint_status: 'failed', mint_error: 'Timeout' },
          updated_at: '2026-12-15T00:00:00.000Z',
        },
      ],
      projects: [
        {
          id: 'proj-1',
          settings: {
            statuses: [{ id: 'complete', label: 'Complete', color: '#22c55e', order: 4, is_completed: true }],
          },
        },
      ],
    });
    (supabaseAdmin as any).schema = mem.client.schema;
    vi.mocked(supabaseAdmin.from).mockImplementation(mem.client.from);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: MockChain) => {
      const u = String(url);
      if (u.endsWith('/api/v1/mint/health')) {
        return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
      }
      if (u.endsWith('/api/v1/mint/attest')) {
        return new Response(JSON.stringify({ status: 'attested', attestation: { id: 'att-cron' } }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    });

    const res200 = await cronRetryPOST(
      new NextRequest('http://localhost:3000/api/cron/mint-outbox-retry', {
        method: 'POST',
        headers: { Authorization: 'Bearer cron-test-secret' },
      })
    );
    expect(res200.status).toBe(200);
    const body = await res200.json();
    expect(body).toMatchObject({
      success: true,
      processed: 1,
      attested: 1,
      failed: 0,
    });
    expect(body.warmup).toMatchObject({ warmed: true });
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://bounty.sunshade.icu/api/v1/mint/health',
      expect.objectContaining({ redirect: 'manual' })
    );
  });

  it('sweepOrphanedPendingMints re-enqueues pending items missing outbox rows and skips covered ones', async () => {
    const orphanItem = {
      id: 'item-orphan-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      status: 'complete',
      metadata: { commit_sha: 'commit-aaaa1111', mint_status: 'pending' },
      updated_at: '2026-12-15T00:00:00.000Z',
    };
    const coveredItem = {
      id: 'item-covered-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      status: 'complete',
      metadata: { commit_sha: 'commit-bbbb2222', mint_status: 'pending' },
      updated_at: '2026-12-15T00:00:00.000Z',
    };
    const terminalItem = {
      id: 'item-terminal-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      status: 'complete',
      metadata: { commit_sha: 'commit-cccc3333', mint_status: 'skipped' },
      updated_at: '2026-12-15T00:00:00.000Z',
    };

    const { client, outbox } = makeInMemorySupabase({
      workItems: [orphanItem, coveredItem, terminalItem],
      outbox: [
        {
          id: 'outbox-covered',
          work_item_id: 'item-covered-1',
          tenant_id: 'tenant-1',
          project_id: 'proj-1',
          payload: {},
          status: 'pending',
          attempts: 0,
          next_retry_at: new Date().toISOString(),
        },
      ],
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const sweep = await sweepOrphanedPendingMints(client);

    // Only the orphaned pending item is re-enqueued; terminal states and covered rows untouched
    expect(sweep.scanned).toBe(2);
    expect(sweep.reenqueued).toBe(1);
    expect(sweep.results).toEqual([{ work_item_id: 'item-orphan-1', status: 'reenqueued' }]);
    expect(fetchSpy).not.toHaveBeenCalled();

    const orphanRow = outbox.find((r) => r.work_item_id === 'item-orphan-1');
    expect(orphanRow).toBeTruthy();
    expect(orphanRow.status).toBe('pending');
    expect(orphanRow.attempts).toBe(0);
    expect(new Date(orphanRow.next_retry_at).getTime()).toBeLessThanOrEqual(Date.now());

    // Pre-existing row for the covered item is untouched (no duplicate upsert side effects)
    const coveredRows = outbox.filter((r) => r.work_item_id === 'item-covered-1');
    expect(coveredRows).toHaveLength(1);
    expect(outbox.find((r) => r.work_item_id === 'item-terminal-1')).toBeUndefined();
  });

  it('enqueueMintAttestation upserts a due pending row without consuming attempts or contacting the engine', async () => {
    const item: WorkItemWithProjectMode = {
      id: 'item-enqueue-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      item_type: 'task',
      status: 'complete',
      assignee: 'tympollack',
      project_ledger_mode: 'standard_workspace',
      metadata: { story_points: 2, commit_sha: 'commit-dddd4444' },
      updated_at: '2026-12-15T00:00:00.000Z',
    };
    const { client, outbox } = makeInMemorySupabase({ workItems: [item] });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await enqueueMintAttestation(client, item);
    expect(res.status).toBe('pending');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ work_item_id: 'item-enqueue-1', status: 'pending', attempts: 0 });

    // Re-enqueue is idempotent-ish: same row key, still no attempts consumed
    const resAgain = await enqueueMintAttestation(client, item);
    expect(resAgain.status).toBe('pending');
    expect(outbox).toHaveLength(1);
    expect(outbox[0].attempts).toBe(0);
  });

  it('renders Retry Mint button in WorkItemInspectorDrawer for failed mints and hides it in read-only mode', async () => {
    const failedItem: WorkItem = {
      id: 'item-ui-1',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      external_ref_id: 'TASK-TRK-UI-1',
      item_type: 'task',
      status: 'complete',
      title: 'Fix mint retry UI',
      order_index: 1000,
      created_at: '2026-12-15T00:00:00.000Z',
      updated_at: '2026-12-15T00:00:00.000Z',
      metadata: {
        mint_status: 'failed',
        mint_error: 'MINT_FAILED: Bounty Engine unreachable',
        mint_attempted_at: '2026-12-15T00:05:00.000Z',
      },
    };

    const projectSettings: ProjectSettings = {
      schema_version: '1.0',
      custom_fields: [],
      statuses: [{ id: 'complete', label: 'Complete', color: '#22c55e', order: 4, is_completed: true }],
      hierarchy: [{ type: 'task', label: 'Task', color: '#34d399', level: 1, allowed_parents: [] }],
    };

    const onMintRetried = vi.fn();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/retry-mint') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            success: true,
            status: 'attested',
            item: {
              ...failedItem,
              metadata: {
                mint_status: 'attested',
                mint_attempted_at: '2026-12-15T00:10:00.000Z',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ item: failedItem }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const { rerender } = render(
      <WorkItemInspectorDrawer
        item={failedItem}
        isOpen={true}
        onClose={vi.fn()}
        tenantSlug="acme"
        projectSettings={projectSettings}
        onMintRetried={onMintRetried}
      />
    );

    expect(screen.getByTestId('mint-attestation-banner')).toBeTruthy();
    expect(screen.getByTestId('mint-attestation-status-badge').textContent).toBe('MINT_FAILED');
    expect(screen.getByTestId('mint-attestation-error').textContent).toContain('MINT_FAILED');

    const retryBtn = screen.getByTestId('retry-mint-btn');
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(screen.getByTestId('mint-attestation-status-badge').textContent).toBe('MINT_ATTESTED');
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/v1/items/item-ui-1/retry-mint',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'x-tenant-slug': 'acme' }),
      })
    );
    expect(onMintRetried).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'item-ui-1',
        metadata: expect.objectContaining({ mint_status: 'attested' }),
      })
    );

    // Read-only mode must hide the Retry Mint button
    rerender(
      <WorkItemInspectorDrawer
        item={failedItem}
        isOpen={true}
        onClose={vi.fn()}
        tenantSlug="acme"
        projectSettings={projectSettings}
        isReadOnly={true}
      />
    );
    expect(screen.queryByTestId('retry-mint-btn')).toBeNull();
  });

  it('renders Retry Mint action inside MutationWarningToast for failed mint warnings', () => {
    const onRetryMint = vi.fn();
    render(
      <MutationWarningToast
        warnings={[
          {
            code: 'MINT_FAILED',
            message: 'Item marked complete, but token minting failed',
            mint_status: 'failed',
            details: { work_item_id: 'item-toast-1' },
          },
        ]}
        onDismiss={vi.fn()}
        onRetryMint={onRetryMint}
      />
    );

    const toastBtn = screen.getByTestId('toast-retry-mint-btn');
    fireEvent.click(toastBtn);
    expect(onRetryMint).toHaveBeenCalledWith('item-toast-1');
  });

  it('PR198-SEC_0001: rejects non-local http: Bounty Engine URLs while allowing https: and localhost http:', () => {
    expect(() => resolveBountyEngineBaseUrl('http://bounty.sunshade.icu')).toThrow(
      'Refusing insecure http: Bounty Engine URL'
    );
    expect(resolveBountyEngineBaseUrl('https://bounty.sunshade.icu/')).toBe(
      'https://bounty.sunshade.icu'
    );
    expect(resolveBountyEngineBaseUrl('http://localhost:4100/')).toBe('http://localhost:4100');
    expect(resolveBountyEngineBaseUrl('http://127.0.0.1:4100')).toBe('http://127.0.0.1:4100');
  });

  it('PR198-BUG_0001 & BUG_0005: rejects empty/unreadable/unrecognized 2xx responses and enforces timeout across body reads', async () => {
    const projectSettings: ProjectSettings = {
      schema_version: '1.0',
      custom_fields: [],
      statuses: [{ id: 'complete', label: 'Complete', color: '#22c55e', order: 4, is_completed: true }],
      hierarchy: [{ type: 'task', label: 'Task', color: '#34d399', level: 1, allowed_parents: [] }],
    };

    const item: WorkItemWithProjectMode = {
      id: 'item-bad-2xx',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      status: 'complete',
      metadata: { commit_sha: 'commit-11223344' },
    };

    const { client, outbox } = makeInMemorySupabase({
      workItems: [item],
      projects: [{ id: 'proj-1', settings: projectSettings }],
    });

    // 1. HTML maintenance page returned with HTTP 200 -> must NOT be attested
    const htmlFetch = vi.fn().mockResolvedValue(
      new Response('<html>Maintenance</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    );
    await expect(
      attestAndMintEfficiencyYield(client, item, { projectSettings, fetchFn: htmlFetch as any })
    ).rejects.toThrow('empty or unreadable 2xx response');
    expect(outbox[0].status).toBe('failed');
    expect(outbox[0].next_retry_at).toBeTruthy();

    // 2. Unrecognized JSON 200 without status:'attested' or attestation -> must NOT be attested
    const weirdJsonFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 })
    );
    await expect(
      attestAndMintEfficiencyYield(client, item, { projectSettings, fetchFn: weirdJsonFetch as any })
    ).rejects.toThrow('unrecognized 2xx attestation response');
    expect(outbox[0].status).toBe('failed');

    // 3. Headers arrive immediately, body stalls past timeoutMs -> abort fires and records failure
    const stalledBodyFetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('Aborted body read'), { name: 'AbortError' }));
            });
          }),
      } as unknown as Response);
    });

    await expect(
      attestAndMintEfficiencyYield(client, item, {
        projectSettings,
        fetchFn: stalledBodyFetch as any,
        timeoutMs: 25,
      })
    ).rejects.toThrow('timed out after 25ms');
    expect(outbox[0].status).toBe('failed');
    expect(outbox[0].attempts).toBe(3);

    // 4. Subsequent confirmed 200 succeeds cleanly
    const okFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: 'attested', attestation: { id: 'att-ok' } }), {
        status: 200,
      })
    );
    const okRes = await attestAndMintEfficiencyYield(client, item, {
      projectSettings,
      fetchFn: okFetch as any,
    });
    expect(okRes.status).toBe('attested');
    expect(outbox[0].status).toBe('attested');
  });

  it('PR198-BUG_0002 & BUG_0003 & BUG_0004: reclaims expired pending leases, parks skipped rows so newer items advance, and fails closed on DB read errors', async () => {
    const projectSettings: ProjectSettings = {
      schema_version: '1.0',
      custom_fields: [],
      statuses: [
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2, is_completed: false },
        { id: 'complete', label: 'Complete', color: '#22c55e', order: 4, is_completed: true },
      ],
      hierarchy: [{ type: 'task', label: 'Task', color: '#34d399', level: 1, allowed_parents: [] }],
    };

    const { client, outbox } = makeInMemorySupabase({
      outbox: [
        // Oldest due row: item was reopened -> should be parked (next_retry_at: null)
        {
          id: 'outbox-reopened',
          work_item_id: 'item-reopened',
          tenant_id: 'tenant-1',
          project_id: 'proj-1',
          payload: { work_item_id: 'item-reopened', tenant_id: 'tenant-1', project_id: 'proj-1' },
          status: 'failed',
          attempts: 1,
          next_retry_at: '2026-12-15T00:00:00.000Z',
        },
        // Newer due row: interrupted pending attempt with expired lease -> should be reclaimed & attested
        {
          id: 'outbox-pending-expired',
          work_item_id: 'item-pending-expired',
          tenant_id: 'tenant-1',
          project_id: 'proj-1',
          payload: { work_item_id: 'item-pending-expired', tenant_id: 'tenant-1', project_id: 'proj-1' },
          status: 'pending',
          attempts: 1,
          next_retry_at: '2026-12-15T00:01:00.000Z',
        },
      ],
      workItems: [
        {
          id: 'item-reopened',
          tenant_id: 'tenant-1',
          project_id: 'proj-1',
          status: 'in_progress',
          metadata: { commit_sha: 'commit-aaa11111' },
        },
        {
          id: 'item-pending-expired',
          tenant_id: 'tenant-1',
          project_id: 'proj-1',
          status: 'complete',
          metadata: { commit_sha: 'commit-bbb22222' },
          updated_at: '2026-12-15T00:00:00.000Z',
        },
      ],
      projects: [{ id: 'proj-1', settings: projectSettings }],
    });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: 'attested', attestation: { id: 'att-reclaimed' } }), {
        status: 200,
      })
    );

    // Pass 1 with limit: 1 processes and parks the skipped row (moving it out of due queue)
    const pass1 = await replayDueMintOutboxEntries(client, {
      limit: 1,
      fetchFn: fetchMock as any,
    });
    expect(pass1.processed).toBe(1);
    expect(pass1.results).toEqual([{ work_item_id: 'item-reopened', status: 'skipped' }]);
    expect(outbox[0].next_retry_at).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Pass 2 with limit: 1 now advances to the expired pending row instead of getting stuck on item-reopened!
    const pass2 = await replayDueMintOutboxEntries(client, {
      limit: 1,
      fetchFn: fetchMock as any,
    });
    expect(pass2.processed).toBe(1);
    expect(pass2.attested).toBe(1);
    expect(outbox[1].status).toBe('attested');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Fail closed when work_items query errors (must NOT fabricate completion or call gateway)
    const errClient: any = {
      schema: vi.fn(() => errClient),
      from: vi.fn((table: string) => {
        if (table === 'mint_attestation_outbox') {
          return {
            select: vi.fn(() => {
              const c: any = {
                in: vi.fn(() => c),
                lte: vi.fn(() => c),
                order: vi.fn(() => c),
                limit: vi.fn().mockResolvedValue({
                  data: [
                    {
                      id: 'outbox-db-err',
                      work_item_id: 'item-db-err',
                      tenant_id: 'tenant-1',
                      project_id: 'proj-1',
                      payload: { work_item_id: 'item-db-err' },
                      status: 'failed',
                      attempts: 1,
                      next_retry_at: '2026-12-15T00:00:00.000Z',
                    },
                  ],
                  error: null,
                }),
              };
              return c;
            }),
            update: vi.fn(() => {
              const u: any = {
                eq: vi.fn(() => u),
                select: vi.fn(() => ({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: { id: 'outbox-db-err', work_item_id: 'item-db-err' },
                    error: null,
                  }),
                })),
              };
              return u;
            }),
          };
        }
        if (table === 'work_items') {
          return {
            select: vi.fn(() => ({
              eq: vi.fn(() => ({
                maybeSingle: vi.fn().mockResolvedValue({
                  data: null,
                  error: { message: 'connection reset by peer' },
                }),
              })),
            })),
          };
        }
        return {};
      }),
    };

    const failClosedFetch = vi.fn();
    const errRes = await replayDueMintOutboxEntries(errClient, {
      fetchFn: failClosedFetch as any,
    });
    expect(failClosedFetch).not.toHaveBeenCalled();
    expect(errRes.failed).toBe(1);
    expect(errRes.results[0]).toMatchObject({
      work_item_id: 'item-db-err',
      status: 'failed',
      error: expect.stringContaining('Failed to verify work item before replay'),
    });
  });

  it('PR198-BUG_0008: surfaces MINT_SKIPPED instead of confirmed mint when item moved to personal_organizer', async () => {
    const personalSettings: ProjectSettings = {
      schema_version: '1.0',
      custom_fields: [],
      ledger_mode: 'personal_organizer',
      statuses: [{ id: 'complete', label: 'Complete', color: '#22c55e', order: 4, is_completed: true }],
      hierarchy: [{ type: 'task', label: 'Task', color: '#34d399', level: 1, allowed_parents: [] }],
    };

    const staleItem: WorkItem = {
      id: 'item-personal-moved',
      tenant_id: 'tenant-1',
      project_id: 'proj-personal',
      item_type: 'task',
      status: 'complete',
      title: 'Moved Personal Task',
      order_index: 1000,
      created_at: '2026-12-15T00:00:00.000Z',
      updated_at: '2026-12-15T00:00:00.000Z',
      metadata: {
        mint_status: 'failed',
        mint_error: 'Previous gateway error',
      },
    };

    const mem = makeInMemorySupabase({
      workItems: [staleItem],
      projects: [{ id: 'proj-personal', settings: personalSettings }],
    });

    const serviceRes = await retryWorkItemMintAttestation({
      supabaseClient: mem.client,
      tenantId: 'tenant-1',
      item: staleItem,
      projectSettings: personalSettings,
    });

    expect(serviceRes.success).toBe(true);
    expect(serviceRes.status).toBe('skipped');
    expect(serviceRes.reason).toContain('Personal organizer items are strictly excluded');
    expect(serviceRes.item.metadata.mint_status).toBe('skipped');
    expect(serviceRes.item.metadata.mint_error).toBeUndefined();

    // UI banner must render MINT_SKIPPED + reason (NOT MINT_ATTESTED)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).endsWith('/retry-mint') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            success: true,
            status: 'skipped',
            reason: serviceRes.reason,
            item: serviceRes.item,
            warnings: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ item: staleItem }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    render(
      <WorkItemInspectorDrawer
        item={staleItem}
        isOpen={true}
        onClose={vi.fn()}
        tenantSlug="acme"
        projectSettings={personalSettings}
      />
    );

    fireEvent.click(screen.getByTestId('retry-mint-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('mint-attestation-status-badge').textContent).toBe('MINT_SKIPPED');
    });
    expect(screen.getByTestId('mint-attestation-skipped-reason').textContent).toContain(
      'Personal organizer items are strictly excluded'
    );
    expect(screen.queryByTestId('retry-mint-btn')).toBeNull();
  });

  it('PR198-BUG_0006: preserves unsaved title, description, and metadata drafts in WorkItemModal during Retry Mint', async () => {
    const projectSettings: ProjectSettings = {
      schema_version: '1.0',
      custom_fields: [{ key: 'notes', label: 'Notes', type: 'string' } as any],
      statuses: [{ id: 'complete', label: 'Complete', color: '#22c55e', order: 4, is_completed: true }],
      hierarchy: [{ type: 'task', label: 'Task', color: '#34d399', level: 1, allowed_parents: [] }],
    };

    const initialItem: WorkItem = {
      id: 'item-modal-draft',
      tenant_id: 'tenant-1',
      project_id: 'proj-1',
      external_ref_id: 'TASK-DRAFT-1',
      item_type: 'task',
      status: 'complete',
      title: 'Original Saved Title',
      description: 'Original Saved Description',
      order_index: 1000,
      created_at: '2026-12-15T00:00:00.000Z',
      updated_at: '2026-12-15T00:00:00.000Z',
      metadata: {
        notes: 'Original note',
        mint_status: 'failed',
        mint_error: 'Previous failure',
      },
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).endsWith('/retry-mint') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            success: true,
            status: 'attested',
            item: {
              ...initialItem,
              metadata: {
                notes: 'Original note',
                mint_status: 'attested',
                mint_attempted_at: '2026-12-15T00:10:00.000Z',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ item: initialItem }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    function ModalHarness() {
      const [items, setItems] = React.useState<WorkItem[]>([initialItem]);
      const [editingItem, setEditingItem] = React.useState<WorkItem | null>(initialItem);
      return (
        <div>
          <span data-testid="board-mint-status">{items[0].metadata?.mint_status}</span>
          <WorkItemModal
            item={editingItem}
            isOpen={true}
            onClose={() => setEditingItem(null)}
            onSave={vi.fn()}
            onDelete={vi.fn()}
            projectSettings={projectSettings}
            allItems={items}
            tenantSlug="acme"
            onMintRetried={(updated) => {
              // Matches ProjectWorkspaceView.handleMintRetried: update items without replacing editingItem
              setItems((prev) =>
                prev.map((it) => (it.id === updated.id ? { ...it, ...updated } : it))
              );
            }}
          />
        </div>
      );
    }

    render(<ModalHarness />);

    const titleInput = screen.getByDisplayValue('Original Saved Title') as HTMLInputElement;
    const descInput = screen.getByDisplayValue('Original Saved Description') as HTMLTextAreaElement;
    const notesInput = screen.getByDisplayValue('Original note') as HTMLInputElement;

    fireEvent.change(titleInput, { target: { value: 'Unsaved Edited Title' } });
    fireEvent.change(descInput, { target: { value: 'Unsaved Edited Description' } });
    fireEvent.change(notesInput, { target: { value: 'Unsaved Edited Note' } });

    fireEvent.click(screen.getByTestId('retry-mint-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('mint-attestation-status-badge').textContent).toBe('MINT_ATTESTED');
    });
    expect(screen.getByTestId('board-mint-status').textContent).toBe('attested');
    expect(titleInput.value).toBe('Unsaved Edited Title');
    expect(descInput.value).toBe('Unsaved Edited Description');
    expect(notesInput.value).toBe('Unsaved Edited Note');
  });

  it('PR198-BUG_0007: retrying one bulk mint warning preserves warnings and Retry Mint buttons for other items', () => {
    const warnings = [
      {
        code: 'MINT_FAILED' as const,
        message: 'Item 1 mint failed',
        mint_status: 'failed' as const,
        details: { work_item_id: 'item-bulk-1' },
      },
      {
        code: 'MINT_DEFERRED' as const,
        message: 'Item 2 mint deferred',
        mint_status: 'deferred' as const,
        details: { work_item_id: 'item-bulk-2' },
      },
    ];

    function ToastHarness() {
      const [list, setList] = React.useState<typeof warnings | null>(warnings);
      const handleRetry = (workItemId: string) => {
        setList((prev) => {
          const remaining = (prev || []).filter((w) => w.details?.work_item_id !== workItemId);
          return remaining.length > 0 ? remaining : null;
        });
      };
      return (
        <MutationWarningToast
          warnings={list}
          onDismiss={() => setList(null)}
          onRetryMint={handleRetry}
        />
      );
    }

    render(<ToastHarness />);
    const buttons = screen.getAllByTestId('toast-retry-mint-btn');
    expect(buttons).toHaveLength(2);

    fireEvent.click(buttons[0]);
    expect(screen.queryByText('Item 1 mint failed')).toBeNull();
    expect(screen.getByText('Item 2 mint deferred')).toBeTruthy();
    expect(screen.getAllByTestId('toast-retry-mint-btn')).toHaveLength(1);
  });
});
