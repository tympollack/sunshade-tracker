import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';

vi.mock('@/lib/audit-log', () => ({
  recordBulkAuditLogs: vi.fn(async () => {}),
}));

const mockDnsLookup = vi.fn(async (hostname: string, _opts?: any) => {
  if (hostname.includes('rebind') || hostname.includes('private')) {
    return [{ address: '10.0.0.5', family: 4 }];
  }
  if (hostname.includes('mapped')) {
    return [{ address: '::ffff:127.0.0.1', family: 6 }];
  }
  return [{ address: '93.184.216.34', family: 4 }];
});

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: (hostname: string, opts?: any) => mockDnsLookup(hostname, opts),
  },
  lookup: (hostname: string, opts?: any) => mockDnsLookup(hostname, opts),
}));

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: () => ({
      select: () => ({
        is: () => ({
          order: () => Promise.resolve({ data: [], error: null }),
        }),
      }),
    }),
  },
}));

import {
  assertSafeWebhookUrl,
  dispatchReleaseNotes,
  interpolateFilePath,
} from '@/lib/services/releaseNotesDispatcher';
import { evaluateReleaseScheduleDue } from '@/lib/services/releaseNotesSchedule';
import { GET as cronGet, POST as cronPost } from '@/app/api/cron/release-notes/route';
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
      tenantMetadata: {
        allowed_github_repos: ['tympollack/*'],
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
      webhookSecret: secret,
      harvest: sampleHarvest,
      digest: sampleDigest,
      destinations: [{ type: 'webhook', url: 'https://example.com/release-hook' }],
    });

    expect(okRes[0].status).toBe('dispatched');
    const [, init] = fetchSpy.mock.calls[0];
    const body = String(init?.body || '');
    const expectedSig = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    expect((init?.headers as Record<string, string>)['X-Tracker-Signature']).toBe(expectedSig);
    expect(init?.redirect).toBe('manual');
  });

  it('blocks unauthorized GitHub repos when using shared GITHUB_TOKEN', async () => {
    const res = await dispatchReleaseNotes({
      tenantId: 't-1',
      projectId: 'p-1',
      projectSettings: {
        schema_version: '1.0',
        hierarchy: [],
        statuses: [],
        custom_fields: [],
        github_repo: 'victim-org/private-repo',
      },
      tenantMetadata: {
        allowed_github_repos: ['tympollack/*'],
      },
      harvest: sampleHarvest,
      digest: sampleDigest,
      destinations: [{ type: 'github_commit', file_path: 'docs/notes.md' }],
    });

    expect(res[0].status).toBe('failed');
    expect(res[0].error).toContain('not authorized');
  });

  it('blocks DNS-resolved private and IPv4-mapped loopback webhook targets', async () => {
    expect(await assertSafeWebhookUrl('https://internal.rebind.example/hook')).toBe(false);
    expect(await assertSafeWebhookUrl('https://mapped.example/hook')).toBe(false);
    expect(await assertSafeWebhookUrl('https://example.com/hook')).toBe(true);
  });

  it('refuses unsigned release webhooks in production even when ALLOW_UNSIGNED_WEBHOOKS is true', async () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origAllow = process.env.ALLOW_UNSIGNED_WEBHOOKS;
    const origSecret = process.env.TRACKER_WEBHOOK_SECRET;
    try {
      (process.env as any).NODE_ENV = 'production';
      process.env.ALLOW_UNSIGNED_WEBHOOKS = 'true';
      delete process.env.TRACKER_WEBHOOK_SECRET;

      const res = await dispatchReleaseNotes({
        tenantId: 't-1',
        projectId: 'p-1',
        projectSettings: null,
        harvest: sampleHarvest,
        digest: sampleDigest,
        destinations: [{ type: 'webhook', url: 'https://example.com/hook' }],
      });

      expect(res[0].status).toBe('failed');
      expect(res[0].error).toContain('Unsigned release webhooks are disabled');
    } finally {
      (process.env as any).NODE_ENV = origNodeEnv;
      if (origAllow === undefined) delete process.env.ALLOW_UNSIGNED_WEBHOOKS;
      else process.env.ALLOW_UNSIGNED_WEBHOOKS = origAllow;
      if (origSecret === undefined) delete process.env.TRACKER_WEBHOOK_SECRET;
      else process.env.TRACKER_WEBHOOK_SECRET = origSecret;
    }
  });

  it('requires tenant allowlist scope even when deployment RELEASE_NOTES_ALLOWED_REPOS is set', async () => {
    const origEnvRepos = process.env.RELEASE_NOTES_ALLOWED_REPOS;
    try {
      process.env.RELEASE_NOTES_ALLOWED_REPOS = 'other-org/shared-docs';
      const denied = await dispatchReleaseNotes({
        tenantId: 't-1',
        projectId: 'p-1',
        projectSettings: {
          schema_version: '1.0',
          hierarchy: [],
          statuses: [],
          custom_fields: [],
          github_repo: 'other-org/shared-docs',
        },
        tenantMetadata: {},
        harvest: sampleHarvest,
        digest: sampleDigest,
        destinations: [{ type: 'github_commit', file_path: 'docs/notes.md' }],
      });

      expect(denied[0].status).toBe('failed');
      expect(denied[0].error).toContain('not authorized');

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('{}', { status: 404 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ commit: { sha: 'abc123' } }), { status: 201 })
        );

      const allowed = await dispatchReleaseNotes({
        tenantId: 't-1',
        projectId: 'p-1',
        projectSettings: {
          schema_version: '1.0',
          hierarchy: [],
          statuses: [],
          custom_fields: [],
          github_repo: 'other-org/shared-docs',
        },
        tenantMetadata: {
          allowed_github_repos: ['other-org/*'],
        },
        harvest: sampleHarvest,
        digest: sampleDigest,
        destinations: [{ type: 'github_commit', file_path: 'docs/notes.md' }],
      });

      expect(allowed[0].status).toBe('dispatched');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      if (origEnvRepos === undefined) delete process.env.RELEASE_NOTES_ALLOWED_REPOS;
      else process.env.RELEASE_NOTES_ALLOWED_REPOS = origEnvRepos;
    }
  });

  it('enforces CRON_SECRET on both GET and POST handlers of /api/cron/release-notes', async () => {
    const badPost = new NextRequest('http://localhost:3000/api/cron/release-notes', {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-secret' },
    });
    expect((await cronPost(badPost)).status).toBe(401);

    const badGet = new NextRequest('http://localhost:3000/api/cron/release-notes', {
      method: 'GET',
      headers: { authorization: 'Bearer wrong-secret' },
    });
    expect((await cronGet(badGet)).status).toBe(401);

    const okGet = new NextRequest('http://localhost:3000/api/cron/release-notes', {
      method: 'GET',
      headers: { authorization: 'Bearer cron-secret-123' },
    });
    expect((await cronGet(okGet)).status).toBe(200);
  });

  it('evaluates daily, weekly, and sprint_close release schedules with idempotency', () => {
    const fridayAt18 = new Date('2026-12-25T18:00:00Z'); // Friday
    const thursdayAt18 = new Date('2026-12-24T18:00:00Z');

    const weeklyConfig = {
      enabled: true,
      cadence: 'weekly' as const,
      weekday: 'Friday',
      utc_time: '17:00',
      tracked_statuses: ['complete'],
      categories: ['New Capabilities'],
      tone: 'peplink_plain' as const,
      destinations: [],
    };
    expect(evaluateReleaseScheduleDue(weeklyConfig, thursdayAt18).due).toBe(false);
    expect(evaluateReleaseScheduleDue(weeklyConfig, fridayAt18).due).toBe(true);
    expect(
      evaluateReleaseScheduleDue(
        { ...weeklyConfig, last_dispatched_period: 'weekly:2026-12-25' },
        fridayAt18
      ).due
    ).toBe(false);
    expect(
      evaluateReleaseScheduleDue(
        { ...weeklyConfig, last_dispatched_period: 'weekly:2026-12-25' },
        fridayAt18,
        [],
        true
      ).due
    ).toBe(true);

    const sprintConfig = {
      ...weeklyConfig,
      cadence: 'sprint_close' as const,
    };
    const closedSprint = {
      id: 'sprint-42',
      status: 'completed',
      started_at: '2026-12-10T00:00:00Z',
      completed_at: '2026-12-24T20:00:00Z',
    };
    const dueSprint = evaluateReleaseScheduleDue(sprintConfig, fridayAt18, [closedSprint]);
    expect(dueSprint.due).toBe(true);
    expect(dueSprint.periodKey).toBe('sprint:sprint-42');
    expect(
      evaluateReleaseScheduleDue(
        { ...sprintConfig, last_dispatched_period: 'sprint:sprint-42' },
        fridayAt18,
        [closedSprint]
      ).due
    ).toBe(false);

    // Evening weekly digest (Friday 18:00 UTC) must catch up on Saturday 17:00 UTC cron tick
    const eveningConfig = { ...weeklyConfig, utc_time: '18:00' };
    const fridayAt17 = new Date('2026-12-25T17:00:00Z');
    const saturdayAt17 = new Date('2026-12-26T17:00:00Z');
    expect(evaluateReleaseScheduleDue(eveningConfig, fridayAt17).due).toBe(false);
    expect(evaluateReleaseScheduleDue(eveningConfig, fridayAt17).reason).toBe('before_scheduled_time');
    const catchUp = evaluateReleaseScheduleDue(eveningConfig, saturdayAt17);
    expect(catchUp.due).toBe(true);
    expect(catchUp.periodKey).toBe('weekly:2026-12-25');
    expect(catchUp.windowEnd).toBe('2026-12-25T18:00:00.000Z');
    expect(catchUp.windowStart).toBe('2026-12-18T18:00:00.000Z');
    expect(
      evaluateReleaseScheduleDue(
        { ...eveningConfig, last_dispatched_period: 'weekly:2026-12-25' },
        saturdayAt17
      ).due
    ).toBe(false);
  });
});
