import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
  attestAndMintEfficiencyYield,
  computeNextRetryAt,
  replayDueMintOutboxEntries,
} from '@/lib/services/efficiencyMintBridge';
import { executeNonBlockingCompletionSideEffects } from '@/lib/service-refusal-server';
import { POST as retryMintPOST } from '@/app/api/v1/items/[id]/retry-mint/route';
import { POST as cronRetryPOST } from '@/app/api/cron/mint-outbox-retry/route';
import { WorkItemInspectorDrawer } from '@/components/drawer/WorkItemInspectorDrawer';
import { MutationWarningToast } from '@/components/board/MutationErrorFeedback';
import * as authGuard from '@/lib/auth-guard';
import { supabaseAdmin } from '@/lib/db';
import type { WorkItemWithProjectMode } from '@/types/statements';
import type { WorkItem, ProjectSettings } from '@/types/tracker';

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
}) {
  const outbox = [...(initialState?.outbox || [])];
  const workItems = [...(initialState?.workItems || [])];
  const projects = [...(initialState?.projects || [])];

  const makeTable = (table: string) => {
    if (table === 'mint_attestation_outbox') {
      return {
        select: vi.fn(() => {
          const filters: Array<(row: any) => boolean> = [];
          const chain: any = {
            eq: vi.fn((col: string, val: any) => {
              filters.push((r) => r[col] === val);
              return chain;
            }),
            lte: vi.fn((col: string, val: any) => {
              filters.push((r) => Boolean(r[col]) && String(r[col]) <= String(val));
              return chain;
            }),
            order: vi.fn(() => chain),
            limit: vi.fn((n: number) => {
              const matched = outbox.filter((r) => filters.every((f) => f(r))).slice(0, n);
              return Promise.resolve({ data: matched, error: null });
            }),
            maybeSingle: vi.fn(() => {
              const matched = outbox.find((r) => filters.every((f) => f(r))) || null;
              return Promise.resolve({ data: matched, error: null });
            }),
            then: (resolve: any) =>
              resolve({ data: outbox.filter((r) => filters.every((f) => f(r))), error: null }),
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
      return {
        select: vi.fn(() => {
          const filters: Array<(row: any) => boolean> = [];
          const chain: any = {
            eq: vi.fn((col: string, val: any) => {
              filters.push((r) => r[col] === val);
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

    return {};
  };

  const client: any = {
    schema: vi.fn(() => client),
    from: vi.fn(makeTable),
    rpc: vi.fn(),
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

  it('persists outbox row on completion, marks failed on 503 while preserving complete status, and replays idempotently', async () => {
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

    // 1. First completion attempt fails with 503 -> outbox row persisted as failed, item stays complete
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Bounty Engine temporarily overloaded' }), {
          status: 503,
        })
      );

    const sideEffectRes = await executeNonBlockingCompletionSideEffects({
      supabaseClient: client,
      tenantId: 'tenant-1',
      priorItem: { ...item, status: 'in_progress' },
      updatedItem: item,
      projectSettings,
    });

    expect(sideEffectRes.item.status).toBe('complete');
    expect(sideEffectRes.item.metadata.mint_status).toBe('deferred');
    expect(sideEffectRes.warnings).toEqual([
      expect.objectContaining({
        code: 'MINT_DEFERRED',
        mint_status: 'deferred',
        details: expect.objectContaining({ work_item_id: 'item-outbox-1' }),
      }),
    ]);

    expect(outbox).toHaveLength(1);
    expect(outbox[0].work_item_id).toBe('item-outbox-1');
    expect(outbox[0].status).toBe('failed');
    expect(outbox[0].attempts).toBe(1);
    expect(outbox[0].last_error).toContain('HTTP 503');
    expect(outbox[0].next_retry_at).toBeTruthy();

    // 2. Make outbox entry due and replay via cron helper -> succeeds with Idempotency-Key and marks attested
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

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'attested', attestation: { id: 'att-cron' } }), {
        status: 200,
      })
    );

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
});
