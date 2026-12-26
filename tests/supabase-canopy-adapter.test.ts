import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockCreateBrowserClient = vi.fn((..._args: any[]) => ({ auth: {} }));
const mockCreateServerClient = vi.fn();
const mockCreateServiceClient = vi.fn((..._args: any[]) => ({ from: vi.fn() }));
const mockCookiesGetAll = vi.fn(() => []);
const mockCookiesSet = vi.fn();
const mockHeadersGet = vi.fn();

vi.mock('@digitalcanopy/supabase/browser', () => ({
  createBrowserClient: (...args: any[]) => mockCreateBrowserClient(...args),
}));

vi.mock('@digitalcanopy/supabase/server', async () => {
  const actual = await vi.importActual<typeof import('@digitalcanopy/supabase/server')>(
    '@digitalcanopy/supabase/server'
  );
  return {
    ...actual,
    createServerClient: (...args: any[]) => mockCreateServerClient(...args),
    createServiceClient: (...args: any[]) => mockCreateServiceClient(...args),
  };
});

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    getAll: mockCookiesGetAll,
    set: mockCookiesSet,
  })),
  headers: vi.fn(async () => ({
    get: mockHeadersGet,
  })),
}));

describe('@digitalcanopy/supabase adapter adoption', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = {
      ...originalEnv,
      NEXT_PUBLIC_SUPABASE_URL: 'https://placeholder.supabase.co',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'placeholder-anon-key',
      NODE_ENV: 'production',
    };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('delegates createBrowserClient to @digitalcanopy/supabase/browser', async () => {
    const { createBrowserClient } = await import('@/lib/supabase-browser');
    createBrowserClient();

    expect(mockCreateBrowserClient).toHaveBeenCalledTimes(1);
    const [url, key, opts] = mockCreateBrowserClient.mock.calls[0];
    expect(url).toBe('https://placeholder.supabase.co');
    expect(key).toBe('placeholder-anon-key');
    expect(opts.cookieOptions).toMatchObject({
      path: '/',
      sameSite: 'lax',
    });
  });

  it('delegates createServerClient and preserves host-only cookie deletion options', async () => {
    mockHeadersGet.mockImplementation((name: string) =>
      name === 'host' ? 'track-stag.sunshade.icu' : null
    );
    mockCreateServerClient.mockImplementation((_url: string, _key: string, opts: any) => {
      // Simulate @digitalcanopy/supabase/server emitting a host-only deletion followed by domain deletion
      opts.cookies.setAll([
        { name: 'sb-ref-auth-token.1', value: '', options: { path: '/', maxAge: 0, sameSite: 'lax', secure: true } },
        { name: 'sb-ref-auth-token.1', value: '', options: { path: '/', domain: '.sunshade.icu', maxAge: 0, sameSite: 'lax', secure: true } },
      ]);
      return { auth: {} };
    });

    const { createServerClient } = await import('@/lib/supabase-server');
    await createServerClient();

    expect(mockCreateServerClient).toHaveBeenCalledTimes(1);
    const [, , opts] = mockCreateServerClient.mock.calls[0];
    expect(opts.host).toBe('track-stag.sunshade.icu');
    expect(opts.isSunShadeDomain).toBe(true);
    expect(opts.isSecure).toBe(true);

    // Must not overwrite undefined domain on the host-only deletion entry
    expect(mockCookiesSet).toHaveBeenCalledTimes(2);
    expect(mockCookiesSet.mock.calls[0][2].domain).toBeUndefined();
    expect(mockCookiesSet.mock.calls[1][2].domain).toBe('.sunshade.icu');
  });

  it('emits both host-only and .sunshade.icu Set-Cookie deletions on logout redirect without calling cookieStore.set', async () => {
    mockHeadersGet.mockImplementation((name: string) =>
      name === 'host' ? 'track.sunshade.icu' : null
    );
    mockCreateServerClient.mockImplementation((_url: string, _key: string, opts: any) => ({
      auth: {
        signOut: async () => {
          await opts.cookies.setAll([
            { name: 'sb-ref-auth-token.1', value: '', options: { path: '/', maxAge: 0, sameSite: 'lax', secure: true } },
            { name: 'sb-ref-auth-token.1', value: '', options: { path: '/', domain: '.sunshade.icu', maxAge: 0, sameSite: 'lax', secure: true } },
          ]);
          return { error: null };
        },
      },
    }));

    const { GET } = await import('@/app/api/auth/logout/route');
    const res = await GET();

    // Must not route through Next.js cookieStore.set (which deduplicates by cookie name)
    expect(mockCookiesSet).not.toHaveBeenCalled();

    const setCookies = res.headers.getSetCookie();
    expect(setCookies).toHaveLength(2);
    expect(setCookies[0]).toContain('sb-ref-auth-token.1=');
    expect(setCookies[0]).not.toContain('Domain=');
    expect(setCookies[1]).toContain('sb-ref-auth-token.1=');
    expect(setCookies[1]).toContain('Domain=.sunshade.icu');
  });

  it('delegates createServiceClient to @digitalcanopy/supabase/server with tracker schema', async () => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'placeholder-service-key';
    const { createServiceClient } = await import('@/lib/supabase-server');
    createServiceClient();

    expect(mockCreateServiceClient).toHaveBeenCalledTimes(1);
    expect(mockCreateServiceClient).toHaveBeenCalledWith(
      'https://placeholder.supabase.co',
      'placeholder-service-key',
      { db: { schema: 'tracker' } }
    );
  });

  it('uses applySetCookiesToHeaders in middleware so duplicate cookie-name deletions survive', async () => {
    mockCreateServerClient.mockImplementation((_url: string, _key: string, opts: any) => {
      return {
        auth: {
          getClaims: async () => {
            await opts.cookies.setAll([
              { name: 'sb-ref-auth-token.1', value: '', options: { path: '/', maxAge: 0, sameSite: 'lax', secure: true } },
              { name: 'sb-ref-auth-token.1', value: '', options: { path: '/', domain: '.sunshade.icu', maxAge: 0, sameSite: 'lax', secure: true } },
            ]);
            return { data: null, error: null };
          },
        },
      };
    });

    const { middleware } = await import('@/middleware');
    const req = new NextRequest('https://track-stag.sunshade.icu/login', {
      headers: { host: 'track-stag.sunshade.icu' },
    });
    const res = await middleware(req);

    const setCookies = res.headers.getSetCookie();
    expect(setCookies).toHaveLength(2);
    expect(setCookies[0]).toContain('sb-ref-auth-token.1=');
    expect(setCookies[0]).not.toContain('Domain=');
    expect(setCookies[1]).toContain('sb-ref-auth-token.1=');
    expect(setCookies[1]).toContain('Domain=.sunshade.icu');
  });
});
