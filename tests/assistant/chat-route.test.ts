import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mockAuthenticate = vi.fn();
const mockFrom = vi.fn();
const mockSchema = vi.fn();
const mockGenerateContentStream = vi.fn();

vi.mock('@/lib/auth-guard', () => ({
  authenticate: (...args: any[]) => mockAuthenticate(...args),
}));

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: (...args: any[]) => mockFrom(...args),
    schema: (...args: any[]) => mockSchema(...args),
  },
}));

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  return {
    ...actual,
    GoogleGenAI: vi.fn().mockImplementation(function (this: any) {
      this.models = {
        generateContentStream: (...args: any[]) => mockGenerateContentStream(...args),
      };
    }),
  };
});

import { POST } from '@/app/api/v1/assistant/chat/route';
import { executeAssistantTool } from '@/lib/assistant/toolExecutor';
import { estimateAssistantCostUsd } from '@/lib/assistant/usageLogger';

function createQueryChain(resolvedData: any, error: any = null) {
  const chain: any = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    in: vi.fn(() => chain),
    is: vi.fn(() => chain),
    or: vi.fn(() => chain),
    gte: vi.fn(() => chain),
    order: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    insert: vi.fn(async () => ({ error: null })),
    maybeSingle: vi.fn(async () => ({ data: Array.isArray(resolvedData) ? resolvedData[0] ?? null : resolvedData, error })),
    then: (resolve: any, reject: any) => Promise.resolve({ data: resolvedData, error }).then(resolve, reject),
  };
  return chain;
}

const SAMPLE_PROJECTS = [
  {
    id: 'proj-cozy',
    tenant_id: 'tenant-1',
    app_id: 'app-cozy',
    slug: 'cozy',
    name: 'Cozy',
    settings: {
      schema_version: '1.0',
      hierarchy: [{ type: 'task', label: 'Task', level: 0, allowed_parents: ['none'] }],
      statuses: [
        { id: 'queued', label: 'Queued', color: '#94a3b8', order: 1 },
        { id: 'shipped', label: 'Shipped', color: '#34d399', order: 2, is_completed: true },
      ],
      custom_fields: [],
      work_unit_field: 'story_points',
    },
  },
  {
    id: 'proj-val',
    tenant_id: 'tenant-1',
    app_id: 'app-val',
    slug: 'valerie',
    name: 'Valerie',
    settings: {
      schema_version: '1.0',
      hierarchy: [{ type: 'task', label: 'Task', level: 0, allowed_parents: ['none'] }],
      statuses: [{ id: 'open', label: 'Open', color: '#94a3b8', order: 1 }],
      custom_fields: [],
      work_unit_field: 'hours',
    },
  },
];

const SAMPLE_ITEMS = [
  {
    id: 'item-1',
    tenant_id: 'tenant-1',
    project_id: 'proj-cozy',
    external_ref_id: 'COZY-1',
    item_type: 'task',
    status: 'queued',
    title: 'Add empty state',
    assignee: 'alice',
    order_index: 100,
    metadata: { story_points: 2, sprint: 'Sprint 10', agent_prompt: 'HUGE PROMPT BODY' },
  },
  {
    id: 'item-2',
    tenant_id: 'tenant-1',
    project_id: 'proj-val',
    external_ref_id: 'VAL-1',
    item_type: 'task',
    status: 'open',
    title: 'Fix telemetry alert',
    assignee: 'bob',
    order_index: 200,
    metadata: { hours: 4, sprint: 'Sprint 10', agent_prompt: 'ANOTHER HUGE PROMPT' },
  },
];

const SAMPLE_SPRINTS = [
  {
    id: 'spr-1',
    project_id: 'proj-cozy',
    name: 'Sprint 9',
    status: 'completed',
    is_active: false,
    ends_at: '2026-12-01T00:00:00Z',
    metadata: { summary: { completed_points: 12 } },
  },
  {
    id: 'spr-2',
    project_id: 'proj-cozy',
    name: 'Sprint 10',
    status: 'active',
    is_active: true,
    ends_at: '2026-12-31T00:00:00Z',
    metadata: {},
  },
];

describe('assistant chat route & toolExecutor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.GEMINI_API_KEY = 'test-server-key';
    mockAuthenticate.mockResolvedValue({
      context: {
        tenant: { id: 'tenant-1', slug: 'sunshade', name: 'SunShade', tier: 'pro', settings: {}, metadata: {} },
        userId: 'user-1',
        role: 'owner',
      },
      errorResponse: null,
    });
    const insertedUsage: any[] = [];
    mockFrom.mockImplementation((table: string) => {
      if (table === 'projects') return createQueryChain(SAMPLE_PROJECTS);
      if (table === 'work_items') return createQueryChain(SAMPLE_ITEMS);
      if (table === 'sprints') return createQueryChain(SAMPLE_SPRINTS);
      if (table === 'ai_usage_logs') {
        const c = createQueryChain([]);
        c.insert = vi.fn(async (row: any) => {
          insertedUsage.push(row);
          return { error: null };
        });
        return c;
      }
      return createQueryChain([]);
    });
    mockSchema.mockImplementation(() => ({ from: mockFrom }));
  });

  it('strips metadata.agent_prompt in query_work_items and keeps it in get_item_detail', async () => {
    const queryRes = await executeAssistantTool(
      'query_work_items',
      { project_slug: 'portfolio', limit: 20 },
      { tenantId: 'tenant-1', activeProjectSlug: 'portfolio' }
    );
    expect(queryRes.ok).toBe(true);
    const items = (queryRes.data as any).items;
    expect(items).toHaveLength(2);
    expect(items[0].metadata.agent_prompt).toBeUndefined();
    expect(items[0].metadata.story_points).toBe(2);

    const detailRes = await executeAssistantTool(
      'get_item_detail',
      { id: 'COZY-1' },
      { tenantId: 'tenant-1', activeProjectSlug: 'portfolio' }
    );
    expect(detailRes.ok).toBe(true);
    expect((detailRes.data as any).item.metadata.agent_prompt).toBe('HUGE PROMPT BODY');
  });

  it('aggregates portfolio velocity and open points across projects', async () => {
    const res = await executeAssistantTool(
      'get_velocity_and_health',
      { project_slug: 'portfolio' },
      { tenantId: 'tenant-1', activeProjectSlug: 'portfolio' }
    );
    expect(res.ok).toBe(true);
    const data = res.data as any;
    expect(data.scope).toBe('portfolio');
    expect(data.total_open_items).toBe(2);
    expect(data.total_open_points).toBe(6);
    expect(data.projects.cozy.trailing_velocity).toBe(12);
    expect(data.projects.valerie.open_points).toBe(4);
  });

  it('returns 403 when project_slug does not belong to authenticated tenant', async () => {
    const req = new NextRequest('http://localhost/api/v1/assistant/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project_slug: 'unauthorized-proj',
        mode: 'groom',
        messages: [{ role: 'user', content: 'Audit backlog' }],
      }),
    });
    const res = await POST(req);
    expect(res.status).toBe(403);
  });

  it('streams SSE tool calls, validated proposal event, delta text, and usage without DB mutations', async () => {
    const proposalPayload = {
      mode: 'groom',
      summary: 'Archive redundant task in cozy',
      archive_items: [{ project_slug: 'cozy', external_ref_id: 'COZY-1', reason: 'Duplicate' }],
    };

    let callIdx = 0;
    mockGenerateContentStream.mockImplementation(async () => {
      callIdx += 1;
      if (callIdx === 1) {
        return (async function* () {
          yield {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        id: 'call-1',
                        name: 'propose_tracker_actions',
                        args: proposalPayload,
                      },
                    },
                  ],
                },
              },
            ],
            usageMetadata: {
              promptTokenCount: 500,
              cachedContentTokenCount: 200,
              candidatesTokenCount: 100,
            },
          };
        })();
      }
      return (async function* () {
        yield {
          candidates: [{ content: { parts: [{ text: 'Prepared 1 proposal for review.' }] } }],
          usageMetadata: {
            promptTokenCount: 600,
            cachedContentTokenCount: 400,
            candidatesTokenCount: 50,
          },
        };
      })();
    });

    const req = new NextRequest('http://localhost/api/v1/assistant/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project_slug: 'portfolio',
        mode: 'groom',
        model_tier: 'fast',
        thinking_level: 'low',
        messages: [{ role: 'user', content: 'Find duplicates' }],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const text = await res.text();
    expect(text).toContain('event: meta');
    expect(text).toContain('event: tool_call');
    expect(text).toContain('event: proposal');
    expect(text).toContain('Archive redundant task in cozy');
    expect(text).toContain('event: delta');
    expect(text).toContain('Prepared 1 proposal for review.');
    expect(text).toContain('event: usage');
    expect(text).toContain('event: done');
    expect(estimateAssistantCostUsd({ model: 'gemini-3.5-flash-lite', inputTokens: 1100, cachedTokens: 600, outputTokens: 150 })).toBeGreaterThan(0);
  });
});
