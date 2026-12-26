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

let mockCronProjects: any[] = [];
let mockCronTenants: any[] = [];
let mockCronSprints: any[] = [];
let mockCronProjectUpdates: Array<{ id?: string; payload: any }> = [];

function makeCronQuery(rows: any[], table: string) {
  let filtered = [...rows];
  let pendingUpdate: any = null;
  const filters: Array<[string, any]> = [];
  const q: any = {
    select: () => q,
    eq: (col: string, val: any) => {
      filters.push([col, val]);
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
    gte: (col: string, val: any) => {
      filtered = filtered.filter((r) => new Date(r[col]).getTime() >= new Date(val).getTime());
      return q;
    },
    order: () => q,
    range: async (from: number, to: number) => ({
      data: filtered.slice(from, to + 1),
      error: null,
    }),
    update: (payload: any) => {
      pendingUpdate = payload;
      return q;
    },
    maybeSingle: async () => ({ data: filtered[0] ?? null, error: null }),
    then: (resolve: any, reject: any) => {
      if (pendingUpdate && table === 'projects') {
        const idFilter = filters.find(([c]) => c === 'id')?.[1];
        mockCronProjectUpdates.push({ id: idFilter, payload: pendingUpdate });
        const row = mockCronProjects.find((r) => filters.every(([c, v]) => r[c] === v));
        if (row) Object.assign(row, pendingUpdate);
        return Promise.resolve({ data: null, error: null }).then(resolve, reject);
      }
      return Promise.resolve({ data: filtered, error: null }).then(resolve, reject);
    },
  };
  return q;
}

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table === 'projects') return makeCronQuery(mockCronProjects, table);
      if (table === 'tenants') return makeCronQuery(mockCronTenants, table);
      if (table === 'sprints') return makeCronQuery(mockCronSprints, table);
      return makeCronQuery([], table);
    },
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
    mockCronProjects = [];
    mockCronTenants = [];
    mockCronSprints = [];
    mockCronProjectUpdates = [];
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

    // Early manual force run on Friday 12:00 UTC must not suppress Friday 17:00 UTC scheduled run
    const fridayAt12 = new Date('2026-12-25T12:00:00Z');
    const earlyForced = evaluateReleaseScheduleDue(weeklyConfig, fridayAt12, [], true);
    expect(earlyForced.due).toBe(true);
    expect(earlyForced.periodKey).toBe('weekly_forced:2026-12-25');
    expect(earlyForced.windowEnd).toBe('2026-12-25T12:00:00.000Z');
    const scheduledAfterForce = evaluateReleaseScheduleDue(
      { ...weeklyConfig, last_dispatched_period: earlyForced.periodKey },
      new Date('2026-12-25T17:00:00Z')
    );
    expect(scheduledAfterForce.due).toBe(true);
    expect(scheduledAfterForce.periodKey).toBe('weekly:2026-12-25');

    // Midweek forced run on Wednesday must harvest rolling 7 days ending at now (not previous Friday)
    const wednesdayAt15 = new Date('2026-12-30T15:00:00Z');
    const midweekForced = evaluateReleaseScheduleDue(weeklyConfig, wednesdayAt15, [], true);
    expect(midweekForced.due).toBe(true);
    expect(midweekForced.windowEnd).toBe('2026-12-30T15:00:00.000Z');
    expect(midweekForced.windowStart).toBe('2026-12-23T15:00:00.000Z');

    // Moving weekly utc_time later uses persisted last_dispatched_window_end to avoid gaps
    const shiftedConfig = {
      ...weeklyConfig,
      utc_time: '15:00',
      last_dispatched_period: 'weekly:2026-12-25',
      last_dispatched_window_end: '2026-12-25T12:00:00.000Z',
    };
    const nextFridayAt15 = new Date('2027-01-01T15:00:00Z');
    const shiftedEval = evaluateReleaseScheduleDue(shiftedConfig, nextFridayAt15);
    expect(shiftedEval.due).toBe(true);
    expect(shiftedEval.periodKey).toBe('weekly:2027-01-01');
    expect(shiftedEval.windowStart).toBe('2026-12-25T12:00:00.000Z');
    expect(shiftedEval.windowEnd).toBe('2027-01-01T15:00:00.000Z');
  });

  it('does not persist sprint_close dispatch marker when no destinations are configured, then persists once delivered', async () => {
    const origWebhookSecret = process.env.TRACKER_WEBHOOK_SECRET;
    process.env.TRACKER_WEBHOOK_SECRET = 'wh-cron-secret';
    try {
      mockCronTenants = [
        { id: 't-cron', slug: 'acme', metadata: {}, deleted_at: null },
      ];
      mockCronSprints = [
        {
          id: 'sprint-7',
          tenant_id: 't-cron',
          project_id: 'p-cron',
          status: 'completed',
          started_at: '2026-12-01T00:00:00Z',
          completed_at: '2026-12-20T12:00:00Z',
          deleted_at: null,
        },
      ];
      mockCronProjects = [
        {
          id: 'p-cron',
          tenant_id: 't-cron',
          name: 'Acme',
          slug: 'acme-app',
          deleted_at: null,
          settings: {
            schema_version: '1.0',
            hierarchy: [],
            statuses: [{ id: 'done', label: 'Done', color: '#22c55e', order: 1, is_completed: true }],
            custom_fields: [],
            release_notes_config: {
              enabled: true,
              cadence: 'sprint_close',
              tracked_statuses: ['done'],
              categories: ['New Capabilities'],
              tone: 'peplink_plain',
              destinations: [],
            },
          },
        },
      ];

      // First run: no destinations configured -> must NOT persist last_dispatched_period
      const firstRes = await cronPost(
        new NextRequest('http://localhost:3000/api/cron/release-notes', {
          method: 'POST',
          headers: { authorization: 'Bearer cron-secret-123' },
        })
      );
      expect(firstRes.status).toBe(200);
      expect(mockCronProjectUpdates).toHaveLength(0);
      expect(mockCronProjects[0].settings.release_notes_config.last_dispatched_period).toBeUndefined();

      // Admin adds webhook destination -> second run MUST still be eligible, deliver, and persist marker
      mockCronProjects[0].settings.release_notes_config.destinations = [
        { type: 'webhook', url: 'https://example.com/release-notes' },
      ];
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('ok', { status: 200 }));

      const secondRes = await cronPost(
        new NextRequest('http://localhost:3000/api/cron/release-notes', {
          method: 'POST',
          headers: { authorization: 'Bearer cron-secret-123' },
        })
      );
      expect(secondRes.status).toBe(200);
      const secondJson = await secondRes.json();
      expect(secondJson.projects_processed).toBe(1);
      expect(mockCronProjects[0].settings.release_notes_config.last_dispatched_period).toBe(
        'sprint:sprint-7'
      );

      // Third run: already dispatched -> must skip
      const thirdRes = await cronPost(
        new NextRequest('http://localhost:3000/api/cron/release-notes', {
          method: 'POST',
          headers: { authorization: 'Bearer cron-secret-123' },
        })
      );
      const thirdJson = await thirdRes.json();
      expect(thirdJson.projects_processed).toBe(0);
    } finally {
      if (origWebhookSecret === undefined) delete process.env.TRACKER_WEBHOOK_SECRET;
      else process.env.TRACKER_WEBHOOK_SECRET = origWebhookSecret;
    }
  });
});
