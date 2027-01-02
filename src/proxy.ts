import { NextResponse, type NextRequest } from 'next/server';
import {
  applySetCookiesToHeaders,
  createServerClient as createCanopyServerClient,
  createServiceClient as createCanopyServiceClient,
} from '@digitalcanopy/supabase/server';
import { isLocalDevelopment } from '@/lib/env';

/**
 * Next.js Proxy — runs on every request before rendering.
 *
 * Responsibilities:
 * 1. Refresh the Supabase session (keeps cookies alive on each request).
 * 2. Redirect unauthenticated users away from dashboard routes to /login.
 * 3. Redirect authenticated users away from /login and /onboarding (if already done).
 */
export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Build response we'll potentially mutate with refreshed cookies
  let supabaseResponse = NextResponse.next({ request });

  const host = request.headers.get('x-forwarded-host') || request.headers.get('host') || '';
  const isSunShadeDomain = host === 'sunshade.icu' || host.endsWith('.sunshade.icu');
  const isLocal = isLocalDevelopment(host);
  const isSecure = process.env.NODE_ENV === 'production' && !isLocal;

  const cookieOptions = {
    path: '/',
    sameSite: 'lax' as const,
    secure: isSecure,
    ...(isSunShadeDomain ? { domain: '.sunshade.icu' } : {}),
  };

  // Create an SSR Supabase client via @digitalcanopy/supabase/server so
  // orphaned auth-token chunks are expired across both host-only and SSO scopes.
  const supabase = createCanopyServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      host,
      isSunShadeDomain,
      isSecure,
      cookieOptions,
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          supabaseResponse = NextResponse.next({ request });
          applySetCookiesToHeaders(supabaseResponse.headers, cookiesToSet);
        },
      },
    }
  );

  // ─── Verify session ────────────────────────────────────────────────────────
  // Verify session claims locally via getClaims() to eliminate outbound /auth/v1/user network round-trips
  let user: any = null;
  if (typeof supabase.auth.getClaims === 'function') {
    const { data: claimsData } = await supabase.auth.getClaims();
    if (claimsData?.claims?.sub) {
      user = {
        id: claimsData.claims.sub,
        email: claimsData.claims.email,
        user_metadata: (claimsData.claims.user_metadata || {}) as Record<string, any>,
        ...claimsData.claims,
      };
    }
  } else if (typeof supabase.auth.getUser === 'function') {
    const { data } = await supabase.auth.getUser();
    user = data?.user || null;
  }

  // ─── Public routes — always allow through ───────────────────────────────
  // Handle /@tenantSlug alias by redirecting to /tenantSlug
  if (pathname.startsWith('/@')) {
    const cleanPath = pathname.replace(/^\/@/, '/');
    const redirectUrl = new URL(cleanPath, request.url);
    redirectUrl.search = request.nextUrl.search;
    return NextResponse.redirect(redirectUrl);
  }

  // Public demo workspace guest access (e.g. /sunshade/portfolio, /sunshade/all, /sunshade/[project])
  // Excludes administrative workspace settings which require auth
  let isDemoGuestRoute =
    (pathname === '/sunshade' || pathname.startsWith('/sunshade/')) &&
    !pathname.startsWith('/sunshade/settings');

  const pathParts = pathname.split('/').filter(Boolean);
  const potentialSlug = pathParts[0]?.replace(/^@/, '');

  if (
    !isDemoGuestRoute &&
    potentialSlug &&
    !['login', 'auth', 'api', '_next', 'favicon', 'onboarding', 'docs'].includes(potentialSlug) &&
    pathname !== '/discovery' &&
    !pathname.includes('/settings') &&
    process.env.SUPABASE_SERVICE_ROLE_KEY &&
    process.env.NEXT_PUBLIC_SUPABASE_URL
  ) {
    try {
      const admin = createCanopyServiceClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL,
        process.env.SUPABASE_SERVICE_ROLE_KEY,
        { db: { schema: 'tracker' } }
      );
      const { data: tenant } = await admin
        .from('tenants')
        .select('slug, tier, metadata')
        .eq('slug', potentialSlug)
        .is('deleted_at', null)
        .maybeSingle();

      if (
        tenant &&
        (tenant.slug === 'sunshade' ||
          tenant.tier === 'demo' ||
          Boolean(tenant.metadata?.is_public))
      ) {
        isDemoGuestRoute = true;
      }
    } catch {
      // Continue to protected check
    }
  }

  // Allow unauthenticated access strictly to the public bounties board route: /:tenantSlug/bounties
  const isBountiesRoute = /^\/[^/]+\/bounties\/?$/.test(pathname);
  // Allow unauthenticated access strictly to token-less public transparency routes:
  // /public/:tenantSlug/:projectSlug and /public/:tenantSlug/efficiency
  const isPublicTransparencyRoute = /^\/public\/[^/]+\/[^/]+\/?$/.test(pathname);

  const isPublicRoute =
    pathname === '/' ||
    pathname === '/docs' ||
    pathname === '/discovery' ||
    pathname.startsWith('/docs/') ||
    isDemoGuestRoute ||
    isBountiesRoute ||
    isPublicTransparencyRoute ||
    pathname.startsWith('/login') ||
    pathname.startsWith('/auth/') ||
    pathname.startsWith('/api/') || // All API routes handle their own auth (dual: session or API key)
    pathname.startsWith('/_next') ||
    pathname.startsWith('/favicon');

  // ─── Onboarding route ───────────────────────────────────────────────────
  const isOnboardingRoute = pathname.startsWith('/onboarding');

  if (isPublicRoute) {
    // If already authenticated and trying to reach /login, redirect to intended page or allow LoginPage to resolve workspace
    if (user && pathname.startsWith('/login')) {
      const nextParam = request.nextUrl.searchParams.get('next');
      if (nextParam && nextParam !== '/login' && nextParam !== '/onboarding') {
        return NextResponse.redirect(new URL(nextParam, request.url));
      }
      // Pass through to LoginPage server component so resolvePostAuthDestination can redirect to their workspace
      return supabaseResponse;
    }
    // For API routes and public guest views, always pass through (route handlers do auth themselves)
    return supabaseResponse;
  }

  // ─── Protected UI routes require a session ──────────────────────────────
  if (!user) {
    // Preserve the intended destination for post-login redirect
    const loginUrl = new URL('/login', request.url);
    loginUrl.searchParams.set('next', pathname);
    return NextResponse.redirect(loginUrl);
  }

  // User is authenticated — allow through
  return supabaseResponse;
}

export const config = {
  matcher: [
    /*
     * Match all request paths EXCEPT static files and images.
     * Matches: /, /login, /onboarding, /[tenantSlug]/..., /api/...
     * Does NOT match: /_next/static, /_next/image, /favicon.ico, /apple-icon.png
     */
    '/((?!_next/static|_next/image|favicon\\.ico|apple-icon\\.png|icon\\.png|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
