import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';

const mockTriggerAutomationEvent = vi.fn();

let mockTenants: any[] = [];
let mockProjects: any[] = [];
let mockWorkItems: any[] = [];

function createChainableQuery(rows: any[], tableName: string) {
  let filtered = [...rows];
  const q: any = {
    select: () => q,
    eq: (col: string, val: any) => {
      filtered = filtered.filter((r) => r[col] === val);
      return q;
    },
    is: (col: string, val: any) => {
      filtered = filtered.filter((r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val));
      return q;
    },
    maybeSingle: async () => ({ data: filtered[0] ?? null, error: null }),
    single: async () => ({ data: filtered[0] ?? null, error: null }),
    then: (resolve: any, reject: any) => Promise.resolve({ data: filtered, error: null }).then(resolve, reject),
  };
  return q;
}

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table === 'tenants') return createChainableQuery(mockTenants, table);
      if (table === 'projects') return createChainableQuery(mockProjects, table);
      if (table === 'work_items') return createChainableQuery(mockWorkItems, table);
      return createChainableQuery([], table);
    },
  },
}));

vi.mock('@/lib/automation-engine', () => ({
  triggerAutomationEvent: (...args: any[]) => mockTriggerAutomationEvent(...args),
}));

import { POST } from '@/app/api/v1/webhooks/github/route';

function sign(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function makeReq(payload: any, headers: Record<string, string> = {}) {
  const raw = JSON.stringify(payload);
  return new NextRequest('http://localhost:3000/api/v1/webhooks/github', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: raw,
  });
}

describe('POST /api/v1/webhooks/github', () => {
  const origGithubSecret = process.env.GITHUB_WEBHOOK_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.GITHUB_WEBHOOK_SECRET;
    mockTenants = [
      {
        id: 'tenant-1',
        slug: 'pym-energy',
        name: 'Pym Energy',
        tier: 'standard',
        metadata: { github_webhook_secret: 'tenant-secret-123' },
        deleted_at: null,
      },
      {
        id: 'tenant-2',
        slug: 'other-org',
        name: 'Other Org',
        tier: 'standard',
        metadata: {},
        deleted_at: null,
      },
    ];
    mockProjects = [
      {
        id: 'proj-1',
        tenant_id: 'tenant-1',
        slug: 'sunshade-tracker',
        name: 'SunShade Tracker',
        settings: { github_repo: 'tympollack/sunshade-tracker' },
        deleted_at: null,
      },
    ];
    mockWorkItems = [
      {
        id: 'item-url',
        tenant_id: 'tenant-1',
        project_id: 'proj-1',
        external_ref_id: 'TASK-TRK-URL',
        status: 'in_progress',
        title: 'Matched by PR URL',
        metadata: { pr_url: 'https://github.com/tympollack/sunshade-tracker/pull/42' },
        deleted_at: null,
      },
      {
        id: 'item-branch',
        tenant_id: 'tenant-1',
        project_id: 'proj-1',
        external_ref_id: 'TASK-TRK-123',
        status: 'in_progress',
        title: 'Matched by branch',
        metadata: {},
        deleted_at: null,
      },
    ];
    mockTriggerAutomationEvent.mockResolvedValue({
      success: true,
      event: 'github_pr_updated',
      executedRules: ['rule-1'],
      updatedItems: [],
      createdItems: [],
    });
  });

  afterEach(() => {
    if (origGithubSecret === undefined) delete process.env.GITHUB_WEBHOOK_SECRET;
    else process.env.GITHUB_WEBHOOK_SECRET = origGithubSecret;
  });

  it('returns 401 for missing or invalid HMAC signatures', async () => {
    const payload = {
      action: 'opened',
      repository: { full_name: 'tympollack/sunshade-tracker' },
      pull_request: { number: 1, title: 'Test', state: 'open', head: { ref: 'main', sha: 'abc' } },
    };

    const resMissing = await POST(
      makeReq(payload, { 'x-github-event': 'pull_request', 'x-tenant-slug': 'pym-energy' })
    );
    expect(resMissing.status).toBe(401);

    const resBad = await POST(
      makeReq(payload, {
        'x-github-event': 'pull_request',
        'x-tenant-slug': 'pym-energy',
        'x-hub-signature-256': 'sha256=deadbeef',
      })
    );
    expect(resBad.status).toBe(401);
    expect(mockTriggerAutomationEvent).not.toHaveBeenCalled();
  });

  it('enforces cross-tenant secret isolation (platform secret cannot authenticate arbitrary tenants)', async () => {
    process.env.GITHUB_WEBHOOK_SECRET = 'platform-secret';
    const payload = {
      action: 'opened',
      pull_request: { number: 2, title: 'X', state: 'open', head: { ref: 'main', sha: 'abc' } },
    };
    const raw = JSON.stringify(payload);
    const res = await POST(
      makeReq(payload, {
        'x-github-event': 'pull_request',
        'x-tenant-slug': 'other-org',
        'x-hub-signature-256': sign(raw, 'platform-secret'),
      })
    );
    expect(res.status).toBe(401);
  });

  it('verifies ping handshake with valid HMAC', async () => {
    const payload = { zen: 'Keep it logically awesome.' };
    const raw = JSON.stringify(payload);
    const res = await POST(
      makeReq(payload, {
        'x-github-event': 'ping',
        'x-tenant-slug': 'pym-energy',
        'x-hub-signature-256': sign(raw, 'tenant-secret-123'),
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.event).toBe('ping');
    expect(mockTriggerAutomationEvent).not.toHaveBeenCalled();
  });

  it('matches work items by explicit metadata.pr_url and triggers github_pr_updated', async () => {
    const payload = {
      action: 'closed',
      repository: { full_name: 'tympollack/sunshade-tracker' },
      pull_request: {
        number: 42,
        title: 'Ship webhook',
        html_url: 'https://github.com/tympollack/sunshade-tracker/pull/42',
        state: 'closed',
        merged: true,
        merged_at: '2026-12-25T16:00:00Z',
        merge_commit_sha: 'deadbeef1234',
        head: { ref: 'feat/unrelated', sha: '11112222' },
      },
    };
    const raw = JSON.stringify(payload);
    const res = await POST(
      makeReq(payload, {
        'x-github-event': 'pull_request',
        'x-tenant-slug': 'pym-energy',
        'x-hub-signature-256': sign(raw, 'tenant-secret-123'),
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.matched_count).toBe(1);
    expect(json.matched_refs).toEqual(['TASK-TRK-URL']);
    expect(mockTriggerAutomationEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        event: 'github_pr_updated',
        payload: expect.objectContaining({
          pr: expect.objectContaining({
            number: 42,
            state: 'merged',
            merged: true,
            commit_sha: 'deadbeef1234',
          }),
        }),
      })
    );
  });

  it('matches work items by branch name regex and handles pull_request_review approvals', async () => {
    const payload = {
      action: 'submitted',
      repository: { full_name: 'tympollack/sunshade-tracker' },
      review: { state: 'approved', user: { login: 'octocat' } },
      pull_request: {
        number: 99,
        title: 'Add feature',
        html_url: 'https://github.com/tympollack/sunshade-tracker/pull/99',
        state: 'open',
        merged: false,
        head: { ref: 'feat/TASK-TRK-123', sha: 'aabbccdd' },
      },
    };
    const raw = JSON.stringify(payload);
    const res = await POST(
      makeReq(payload, {
        'x-github-event': 'pull_request_review',
        'x-tenant-slug': 'pym-energy',
        'x-hub-signature-256': sign(raw, 'tenant-secret-123'),
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.matched_count).toBe(1);
    expect(json.matched_refs).toEqual(['TASK-TRK-123']);
    expect(mockTriggerAutomationEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          pr: expect.objectContaining({
            review_state: 'APPROVED',
            reviewer: 'octocat',
            state: 'open',
          }),
        }),
      })
    );
  });
});
