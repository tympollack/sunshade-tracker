import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';

const mockTriggerAutomationEvent = vi.fn();

let mockTenants: any[] = [];
let mockProjects: any[] = [];
let mockWorkItems: any[] = [];

function createChainableQuery(rows: any[], tableName: string) {
  let filtered = [...rows];
  const rangeBounds: [number, number] | null = null;
  const resolveRows = () => {
    if (rangeBounds) {
      return filtered.slice(rangeBounds[0], rangeBounds[1] + 1);
    }
    return filtered;
  };
  const q: any = {
    select: () => q,
    eq: (col: string, val: any) => {
      filtered = filtered.filter((r) => r[col] === val);
      return q;
    },
    in: (col: string, vals: any[]) => {
      filtered = filtered.filter((r) => vals.includes(r[col]));
      return q;
    },
    is: (col: string, val: any) => {
      filtered = filtered.filter((r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val));
      return q;
    },
    order: (col: string, opts?: { ascending?: boolean }) => {
      const asc = opts?.ascending !== false;
      filtered = [...filtered].sort((a, b) => {
        const av = String(a[col] ?? '');
        const bv = String(b[col] ?? '');
        return asc ? av.localeCompare(bv) : bv.localeCompare(av);
      });
      return q;
    },
    range: async (from: number, to: number) => ({
      data: filtered.slice(from, to + 1),
      error: null,
    }),
    maybeSingle: async () => ({ data: resolveRows()[0] ?? null, error: null }),
    single: async () => ({ data: resolveRows()[0] ?? null, error: null }),
    then: (resolve: any, reject: any) => Promise.resolve({ data: resolveRows(), error: null }).then(resolve, reject),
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

  it('ignores viewer-readable project.settings.github_webhook_secret', async () => {
    mockTenants = [
      {
        id: 'tenant-sec',
        slug: 'viewer-org',
        name: 'Viewer Org',
        tier: 'standard',
        metadata: {},
        deleted_at: null,
      },
    ];
    mockProjects = [
      {
        id: 'proj-sec',
        tenant_id: 'tenant-sec',
        slug: 'alpha',
        name: 'Alpha',
        settings: {
          github_repo: 'org/shared',
          github_webhook_secret: 'viewer-exposed-secret',
        },
        deleted_at: null,
      },
    ];
    const payload = {
      action: 'opened',
      repository: { full_name: 'org/shared' },
      pull_request: { number: 7, title: 'Leak test', state: 'open', head: { ref: 'feat/TASK-1', sha: '111' } },
    };
    const raw = JSON.stringify(payload);
    const res = await POST(
      makeReq(payload, {
        'x-github-event': 'pull_request',
        'x-tenant-slug': 'viewer-org',
        'x-hub-signature-256': sign(raw, 'viewer-exposed-secret'),
      })
    );
    expect(res.status).toBe(401);
    expect(mockTriggerAutomationEvent).not.toHaveBeenCalled();
  });

  it('authorizes only projects matching per-project webhook secrets in tenant.metadata', async () => {
    mockTenants = [
      {
        id: 'tenant-shared',
        slug: 'shared-org',
        name: 'Shared Org',
        tier: 'standard',
        metadata: {
          project_webhook_secrets: {
            'proj-a': 'secret-a',
            'proj-b': 'secret-b',
          },
        },
        deleted_at: null,
      },
    ];
    mockProjects = [
      {
        id: 'proj-a',
        tenant_id: 'tenant-shared',
        slug: 'proj-a',
        name: 'Project A',
        settings: { github_repo: 'org/monorepo' },
        deleted_at: null,
      },
      {
        id: 'proj-b',
        tenant_id: 'tenant-shared',
        slug: 'proj-b',
        name: 'Project B',
        settings: { github_repo: 'org/monorepo' },
        deleted_at: null,
      },
    ];
    mockWorkItems = [
      {
        id: 'item-a',
        tenant_id: 'tenant-shared',
        project_id: 'proj-a',
        external_ref_id: 'TASK-SHARED-1',
        status: 'in_progress',
        title: 'Item A',
        metadata: {},
        deleted_at: null,
      },
      {
        id: 'item-b',
        tenant_id: 'tenant-shared',
        project_id: 'proj-b',
        external_ref_id: 'TASK-SHARED-1',
        status: 'in_progress',
        title: 'Item B',
        metadata: {},
        deleted_at: null,
      },
    ];

    const payload = {
      action: 'opened',
      repository: { full_name: 'org/monorepo' },
      pull_request: {
        number: 12,
        title: 'Shared repo PR',
        html_url: 'https://github.com/org/monorepo/pull/12',
        state: 'open',
        merged: false,
        head: { ref: 'feat/TASK-SHARED-1', sha: 'deadbeef' },
      },
    };
    const raw = JSON.stringify(payload);
    const res = await POST(
      makeReq(payload, {
        'x-github-event': 'pull_request',
        'x-tenant-slug': 'shared-org',
        'x-hub-signature-256': sign(raw, 'secret-b'),
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.matched_count).toBe(1);
    expect(mockTriggerAutomationEvent).toHaveBeenCalledTimes(1);
    expect(mockTriggerAutomationEvent).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'proj-b' })
    );
  });

  it('prevents platform secret from authorizing projects with their own tenant-configured secret', async () => {
    process.env.GITHUB_WEBHOOK_SECRET = 'platform-fallback-secret';
    mockTenants = [
      {
        id: 'tenant-plat',
        slug: 'sunshade',
        name: 'SunShade',
        tier: 'demo',
        metadata: {
          project_webhook_secrets: {
            'proj-protected': 'protected-secret',
          },
        },
        deleted_at: null,
      },
    ];
    mockProjects = [
      {
        id: 'proj-protected',
        tenant_id: 'tenant-plat',
        slug: 'proj-protected',
        name: 'Protected Project',
        settings: { github_repo: 'org/monorepo' },
        deleted_at: null,
      },
      {
        id: 'proj-open',
        tenant_id: 'tenant-plat',
        slug: 'proj-open',
        name: 'Open Project',
        settings: { github_repo: 'org/monorepo' },
        deleted_at: null,
      },
    ];
    mockWorkItems = [
      {
        id: 'item-prot',
        tenant_id: 'tenant-plat',
        project_id: 'proj-protected',
        external_ref_id: 'TASK-SHARED-9',
        status: 'in_progress',
        title: 'Protected Item',
        metadata: {},
        deleted_at: null,
      },
      {
        id: 'item-open',
        tenant_id: 'tenant-plat',
        project_id: 'proj-open',
        external_ref_id: 'TASK-SHARED-9',
        status: 'in_progress',
        title: 'Open Item',
        metadata: {},
        deleted_at: null,
      },
    ];

    const payload = {
      action: 'opened',
      repository: { full_name: 'org/monorepo' },
      pull_request: {
        number: 55,
        title: 'Platform secret test',
        html_url: 'https://github.com/org/monorepo/pull/55',
        state: 'open',
        merged: false,
        head: { ref: 'feat/TASK-SHARED-9', sha: '123456' },
      },
    };
    const raw = JSON.stringify(payload);
    const res = await POST(
      makeReq(payload, {
        'x-github-event': 'pull_request',
        'x-tenant-slug': 'sunshade',
        'x-hub-signature-256': sign(raw, 'platform-fallback-secret'),
      })
    );
    expect(res.status).toBe(200);
    expect(mockTriggerAutomationEvent).toHaveBeenCalledTimes(1);
    expect(mockTriggerAutomationEvent).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'proj-open' })
    );

    // Targeting only the protected project with the platform secret must return 401
    mockTriggerAutomationEvent.mockClear();
    const resProtected = await POST(
      makeReq(payload, {
        'x-github-event': 'pull_request',
        'x-tenant-slug': 'sunshade',
        'x-project-slug': 'proj-protected',
        'x-hub-signature-256': sign(raw, 'platform-fallback-secret'),
      })
    );
    expect(resProtected.status).toBe(401);
    expect(mockTriggerAutomationEvent).not.toHaveBeenCalled();
  });

  it('paginates work_items past the 1,000-row PostgREST cap to match late items', async () => {
    mockWorkItems = [];
    for (let i = 0; i < 1205; i++) {
      mockWorkItems.push({
        id: `item-${String(i).padStart(4, '0')}`,
        tenant_id: 'tenant-1',
        project_id: 'proj-1',
        external_ref_id: i === 1150 ? 'TASK-LATE-999' : `TASK-NOISE-${i}`,
        status: 'in_progress',
        title: `Item ${i}`,
        metadata: {},
        deleted_at: null,
      });
    }

    const payload = {
      action: 'closed',
      repository: { full_name: 'tympollack/sunshade-tracker' },
      pull_request: {
        number: 250,
        title: 'Late page merge',
        html_url: 'https://github.com/tympollack/sunshade-tracker/pull/250',
        state: 'closed',
        merged: true,
        merge_commit_sha: 'cafebabe',
        head: { ref: 'feat/TASK-LATE-999', sha: 'cafebabe' },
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
    expect(json.matched_refs).toEqual(['TASK-LATE-999']);
  });
});
