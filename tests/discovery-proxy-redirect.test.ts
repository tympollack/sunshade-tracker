import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockRedirect = vi.fn((url: string) => {
  const err = new Error(`NEXT_REDIRECT:${url}`) as Error & { digest?: string };
  err.digest = `NEXT_REDIRECT;replace;${url};307;`;
  throw err;
});

vi.mock('next/navigation', () => ({
  redirect: (url: string) => mockRedirect(url),
}));

const dbState = {
  tenant: null as Record<string, unknown> | null,
  project: null as Record<string, unknown> | null,
  member: null as Record<string, unknown> | null,
};

vi.mock('@/lib/supabase-server', () => ({
  createServerClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: null }, error: null }),
    },
  }),
  createServiceClient: () => ({
    from: (table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({ data: dbState.tenant, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                order: () => ({
                  limit: () => ({
                    maybeSingle: async () => ({ data: dbState.project, error: null }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'tenant_members') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: dbState.member, error: null }),
              }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    },
  }),
}));

vi.mock('@digitalcanopy/supabase/server', () => ({
  createServerClient: () => ({
    auth: {
      getUser: async () => ({ data: { user: null }, error: null }),
    },
  }),
  createServiceClient: () => ({
    from: (table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({ data: dbState.tenant, error: null }),
              }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    },
  }),
}));

vi.mock('@/lib/auth-claims', () => ({
  getSessionUser: async () => ({ user: null, error: null }),
}));

import DiscoveryPage from '@/app/discovery/page';
import { proxy } from '@/proxy';

const origUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const origAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const origService = process.env.SUPABASE_SERVICE_ROLE_KEY;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://placeholder.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'placeholder-anon';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'placeholder-service';
  dbState.tenant = {
    id: 'tenant-disc',
    slug: 'discovery',
    tier: 'demo',
    owner_id: 'owner-1',
    metadata: { is_public: true },
  };
  dbState.project = { slug: 'roadmap' };
  dbState.member = null;
});

afterEach(() => {
  if (origUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  else process.env.NEXT_PUBLIC_SUPABASE_URL = origUrl;
  if (origAnon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = origAnon;
  if (origService === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  else process.env.SUPABASE_SERVICE_ROLE_KEY = origService;
});

describe('public legacy discovery workspace redirect chain', () => {
  it('redirects guests from /discovery to /discovery/roadmap and proxy allows it while protecting settings', async () => {
    await expect(DiscoveryPage()).rejects.toThrow('NEXT_REDIRECT:/discovery/roadmap');

    const projectRes = await proxy(new NextRequest('http://localhost/discovery/roadmap'));
    expect(projectRes.headers.get('location')).toBeNull();

    const portfolioRes = await proxy(new NextRequest('http://localhost/discovery/portfolio'));
    expect(portfolioRes.headers.get('location')).toBeNull();

    const settingsRes = await proxy(new NextRequest('http://localhost/discovery/settings'));
    expect(settingsRes.headers.get('location')).toContain('/login?next=%2Fdiscovery%2Fsettings');
  });

  it('keeps private legacy discovery workspace routes protected', async () => {
    dbState.tenant = {
      id: 'tenant-disc',
      slug: 'discovery',
      tier: 'pro',
      owner_id: 'owner-1',
      metadata: { is_public: false },
    };

    const projectRes = await proxy(new NextRequest('http://localhost/discovery/roadmap'));
    expect(projectRes.headers.get('location')).toContain('/login?next=%2Fdiscovery%2Froadmap');
  });
});
