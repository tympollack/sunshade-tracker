import { describe, it, expect, afterEach } from 'vitest';
import { GET } from '@/app/api/health/route';

describe('GET /api/health (STORY-TRK-CANOPY-HEALTH)', () => {
  afterEach(() => {
    delete process.env.VERCEL_GIT_COMMIT_SHA;
    delete process.env.VERCEL_GIT_COMMIT_REF;
    delete process.env.VERCEL_ENV;
    delete process.env.SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  });

  it('returns canonical HealthCheckResponse with build SHA and @digitalcanopy/* deps', async () => {
    process.env.VERCEL_GIT_COMMIT_SHA = '1122334455667788';
    process.env.VERCEL_GIT_COMMIT_REF = 'staging';
    process.env.VERCEL_ENV = 'preview';
    delete process.env.SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;

    const req = new Request('https://track-stag.sunshade.icu/api/health', {
      headers: { host: 'track-stag.sunshade.icu' },
    });
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store, no-cache, must-revalidate');
    expect(body).toMatchObject({
      status: 'healthy',
      appId: 'sunshade-tracker',
      displayName: 'SunShade Tracker',
      build: {
        commitSha: '1122334455667788',
        shortSha: '1122334',
        branch: 'staging',
        environment: 'staging',
      },
    });
    expect(body.dependencies?.digitalCanopy?.['@digitalcanopy/health']).toBeDefined();
    expect(body.dependencies?.digitalCanopy?.['@digitalcanopy/ui']).toBeDefined();
  });
});
