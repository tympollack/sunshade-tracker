import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const mockAuthenticate = vi.fn();
const mockFrom = vi.fn();
const mockSchema = vi.fn();
const mockPatchRoute = vi.fn();
const mockIngestPost = vi.fn();
const mockDeleteRoute = vi.fn();

vi.mock('@/lib/auth-guard', () => ({
  authenticate: (...args: any[]) => mockAuthenticate(...args),
}));

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: (...args: any[]) => mockFrom(...args),
    schema: (...args: any[]) => mockSchema(...args),
  },
}));

vi.mock('@/lib/supabase-server', () => ({
  createServerClient: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: null } }) },
  })),
}));

vi.mock('@/app/api/v1/items/ingest/route', () => ({
  POST: (...args: any[]) => mockIngestPost(...args),
}));

vi.mock('@/app/api/v1/items/route', () => ({
  PATCH: (...args: any[]) => mockPatchRoute(...args),
  DELETE: (...args: any[]) => mockDeleteRoute(...args),
}));

import { POST as chatPost } from '@/app/api/v1/assistant/chat/route';
import { POST as applyPost } from '@/app/api/v1/assistant/apply/route';
import { reconcileSprintMetadata } from '@/lib/bulk-items';

function createQueryChain(resolvedData: any, error: any = null) {
  const chain: any = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    in: vi.fn(() => chain),
    is: vi.fn(() => chain),
    gte: vi.fn(() => chain),
    order: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    insert: vi.fn(() => chain),
    update: vi.fn(() => chain),
    maybeSingle: vi.fn(async () => ({
      data: Array.isArray(resolvedData) ? resolvedData[0] ?? null : resolvedData,
      error,
    })),
    then: (resolve: any, reject: any) =>
      Promise.resolve({ data: resolvedData, error }).then(resolve, reject),
  };
  return chain;
}

describe('PR #248 server-side review fixes', () => {
  const origEnabled = process.env.GEMINI_ASSISTANT_ENABLED;
  const origKey = process.env.GEMINI_API_KEY;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.GEMINI_ASSISTANT_ENABLED;
    process.env.GEMINI_API_KEY = 'test-key';
    mockAuthenticate.mockResolvedValue({
      context: {
        tenant: {
          id: 'tenant-1',
          slug: 'acme',
          name: 'Acme',
          tier: 'pro',
          settings: {
            assistant: {
              enabled: true,
              enabled_models: ['gemini-4-hydrogen'],
            },
          },
          metadata: {},
        },
        userId: 'user-1',
        role: 'admin',
      },
      errorResponse: null,
    });
    mockFrom.mockImplementation((table: string) => {
      if (table === 'projects') {
        return createQueryChain([
          {
            id: 'proj-enabled',
            tenant_id: 'tenant-1',
            slug: 'cozy',
            name: 'Cozy',
            settings: {
              schema_version: '1.0',
              statuses: [{ id: 'queued', label: 'Queued', color: '#fff', order: 1 }],
              hierarchy: [{ type: 'task', label: 'Task', level: 0, allowed_parents: ['none'] }],
              assistant: { enabled: true },
            },
          },
          {
            id: 'proj-disabled',
            tenant_id: 'tenant-1',
            slug: 'locked',
            name: 'Locked',
            settings: {
              schema_version: '1.0',
              statuses: [{ id: 'open', label: 'Open', color: '#fff', order: 1 }],
              hierarchy: [{ type: 'task', label: 'Task', level: 0, allowed_parents: ['none'] }],
              assistant: { enabled: false },
            },
          },
        ]);
      }
      if (table === 'work_items') {
        return createQueryChain({ id: 'verified-uuid-1' });
      }
      return createQueryChain([]);
    });
    mockSchema.mockImplementation(() => ({ from: mockFrom }));
  });

  afterEach(() => {
    if (origEnabled === undefined) delete process.env.GEMINI_ASSISTANT_ENABLED;
    else process.env.GEMINI_ASSISTANT_ENABLED = origEnabled;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
  });

  it('blocks /chat and /apply when global GEMINI_ASSISTANT_ENABLED=false', async () => {
    process.env.GEMINI_ASSISTANT_ENABLED = 'false';

    const chatRes = await chatPost(
      new NextRequest('http://localhost/api/v1/assistant/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          project_slug: 'cozy',
          mode: 'groom',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      })
    );
    expect(chatRes.status).toBe(503);
    expect((await chatRes.json()).code).toBe('ASSISTANT_DISABLED');

    const applyRes = await applyPost(
      new NextRequest('http://localhost/api/v1/assistant/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ingest_items: [{ project_slug: 'cozy', title: 'X' }] }),
      })
    );
    expect(applyRes.status).toBe(503);
  });

  it('blocks /chat when tenant assistant is disabled', async () => {
    mockAuthenticate.mockResolvedValueOnce({
      context: {
        tenant: {
          id: 'tenant-1',
          slug: 'acme',
          name: 'Acme',
          tier: 'pro',
          settings: { assistant: { enabled: false } },
          metadata: {},
        },
        userId: 'user-1',
        role: 'owner',
      },
      errorResponse: null,
    });

    const res = await chatPost(
      new NextRequest('http://localhost/api/v1/assistant/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          project_slug: 'cozy',
          mode: 'groom',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      })
    );
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('ASSISTANT_DISABLED');
  });

  it('blocks /chat and /apply for projects with assistant.enabled=false', async () => {
    const chatRes = await chatPost(
      new NextRequest('http://localhost/api/v1/assistant/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          project_slug: 'locked',
          mode: 'groom',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      })
    );
    expect(chatRes.status).toBe(403);
    expect((await chatRes.json()).code).toBe('ASSISTANT_DISABLED');

    const applyRes = await applyPost(
      new NextRequest('http://localhost/api/v1/assistant/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ingest_items: [{ project_slug: 'locked', title: 'X' }] }),
      })
    );
    expect(applyRes.status).toBe(403);
  });

  it('rejects /chat when caller requests a model disabled by workspace admin', async () => {
    const res = await chatPost(
      new NextRequest('http://localhost/api/v1/assistant/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          project_slug: 'cozy',
          mode: 'groom',
          model: 'gemini-4-neon',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      })
    );
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('MODEL_DISABLED');
  });

  it('prevents patch target escape and passes merge_metadata: true to PATCH handler', async () => {
    mockPatchRoute.mockResolvedValueOnce(NextResponse.json({ item: { id: 'verified-uuid-1' } }));

    const res = await applyPost(
      new NextRequest('http://localhost/api/v1/assistant/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          patch_items: [
            {
              action_key: 'prop:patch:0',
              project_slug: 'cozy',
              external_ref_id: 'COZY-1',
              updates: {
                id: 'attacker-other-uuid',
                tenant_id: 'other-tenant',
                project_id: 'other-proj',
                ids: ['bulk-1', 'bulk-2'],
                override_guard: true,
                metadata: { agent_prompt: 'Updated prompt' },
              },
            },
          ],
        }),
      })
    );

    expect(res.status).toBe(200);
    expect(mockPatchRoute).toHaveBeenCalledTimes(1);
    const sentReq = mockPatchRoute.mock.calls[0][0] as NextRequest;
    const sentBody = await sentReq.json();
    expect(sentBody.id).toBe('verified-uuid-1');
    expect(sentBody.merge_metadata).toBe(true);
    expect(sentBody.tenant_id).toBeUndefined();
    expect(sentBody.project_id).toBeUndefined();
    expect(sentBody.ids).toBeUndefined();
    expect(sentBody.override_guard).toBeUndefined();

    // Verify reconcileSprintMetadata preserves unrelated keys in merge mode (fullReplacement: false)
    const merged = reconcileSprintMetadata(
      { story_points: 5, priority: 'high', agent_prompt: 'Old' },
      sentBody.metadata,
      undefined,
      { fullReplacement: false }
    );
    expect(merged).toEqual({
      story_points: 5,
      priority: 'high',
      agent_prompt: 'Updated prompt',
    });
  });

  it('rejects incompatible rerouted ingest taxonomy before calling ingest handler', async () => {
    const res = await applyPost(
      new NextRequest('http://localhost/api/v1/assistant/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ingest_items: [
            {
              action_key: 'prop:ingest:0',
              project_slug: 'cozy',
              title: 'Rerouted draft',
              status: 'nonexistent_status',
              item_type: 'epic',
            },
          ],
        }),
      })
    );

    expect(res.status).toBe(422);
    const json = await res.json();
    expect(json.results[0].refusals[0].code).toBe('INCOMPATIBLE_PROJECT_SCHEMA');
    expect(mockIngestPost).not.toHaveBeenCalled();
  });
});
