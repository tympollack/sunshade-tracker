import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';

vi.mock('@/lib/audit-log', () => ({
  recordBulkAuditLogs: vi.fn(async () => {}),
}));

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: () => ({
      select: () => ({
        is: () => Promise.resolve({ data: [], error: null }),
      }),
    }),
  },
}));

import {
  dispatchReleaseNotes,
  interpolateFilePath,
} from '@/lib/services/releaseNotesDispatcher';
import { POST as cronPost } from '@/app/api/cron/release-notes/route';
import type { FormattedReleaseDigest, ReleaseScopeHarvest } from '@/types/release-notes';

const sampleHarvest: ReleaseScopeHarvest = {
  window: { start: '2026-12-18T00:00:00Z', end: '2026-12-25T00:00:00Z' },
  project: { id: 'p-1', name: 'Tracker', slug: 'sunshade-tracker', github_repo: 'org/repo' },
  config: {
    enabled: true,
    cadence: 'weekly',
    tracked_statuses: ['complete'],
    categories: ['New Capabilities'],
    tone: 'peplink_plain',
    destinations: [],
  },
  items: [],
  totalItems: 2,
};

const sampleDigest: FormattedReleaseDigest = {
  markdown: "# What's New — Tracker\n",
  html: "<h1>What's New — Tracker</h1>",
  categories: {},
  itemsCount: 2,
  releaseDate: '2026-12-25',
  tone: 'peplink_plain',
  toneCheck: { valid: true, issues: [] },
  usedAi: false,
};

describe('releaseNotesDispatcher & cron route', () => {
  const origToken = process.env.GITHUB_TOKEN;
  const origCronSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.GITHUB_TOKEN = 'ghp_test_token';
    process.env.CRON_SECRET = 'cron-secret-123';
  });

  afterEach(() => {
    if (origToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = origToken;
    if (origCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = origCronSecret;
  });

  it('interpolates {{date_slug}} and rejects path traversal', () => {
    expect(interpolateFilePath('docs/whats-new/{{date_slug}}.md', '2026-12-25T00:00:00Z')).toBe(
      'docs/whats-new/2026-12-25.md'
    );
    expect(() => interpolateFilePath('../../etc/passwd', '2026-12-25')).toThrow();
  });

  it('updates existing GitHub file via Contents API using existing SHA', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ sha: 'oldsha123' }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ commit: { sha: 'newcommit456' } }), { status: 200 })
      );

    const results = await dispatchReleaseNotes({
      tenantId: 't-1',
      projectId: 'p-1',
      projectSettings: {
        schema_version: '1.0',
        hierarchy: [],
        statuses: [],
        custom_fields: [],
        github_repo: 'tympollack/sunshade-tracker',
      },
      harvest: sampleHarvest,
      digest: sampleDigest,
      destinations: [{ type: 'github_commit', file_path: 'docs/whats-new/{{date_slug}}.md' }],
    });

    expect(results[0].status).toBe('dispatched');
    expect(results[0].commitSha).toBe('newcommit456');
    const putCall = fetchSpy.mock.calls[1];
    expect(putCall[1]?.method).toBe('PUT');
    expect(JSON.parse(String(putCall[1]?.body)).sha).toBe('oldsha123');
  });

  it('blocks private webhook URLs and signs valid webhooks with HMAC SHA-256', async () => {
    const blockedRes = await dispatchReleaseNotes({
      tenantId: 't-1',
      projectId: 'p-1',
      projectSettings: null,
      harvest: sampleHarvest,
      digest: sampleDigest,
      destinations: [{ type: 'webhook', url: 'http://127.0.0.1:8080/hook' }],
    });
    expect(blockedRes[0].status).toBe('failed');

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));

    const secret = 'wh-secret';
    const okRes = await dispatchReleaseNotes({
      tenantId: 't-1',
      projectId: 'p-1',
      projectSettings: null,
      harvest: sampleHarvest,
      digest: sampleDigest,
      destinations: [{ type: 'webhook', url: 'https://example.com/release-hook', secret }],
    });

    expect(okRes[0].status).toBe('dispatched');
    const [, init] = fetchSpy.mock.calls[0];
    const body = String(init?.body || '');
    const expectedSig = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    expect((init?.headers as Record<string, string>)['X-Tracker-Signature']).toBe(expectedSig);
    expect(init?.redirect).toBe('manual');
  });

  it('rejects unauthorized requests to /api/cron/release-notes with 401', async () => {
    const req = new NextRequest('http://localhost:3000/api/cron/release-notes', {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-secret' },
    });
    const res = await cronPost(req);
    expect(res.status).toBe(401);
  });
});
