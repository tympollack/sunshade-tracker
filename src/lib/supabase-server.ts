/**
 * Server-only Supabase clients.
 * This file imports from 'next/headers' and MUST only be used in:
 *   - Server Components
 *   - Server Actions ('use server')
 *   - Route Handlers (app/api/*)
 *
 * For Client Components, import from '@/lib/supabase-browser' instead.
 */
import { createClient as createSupabaseClient } from '@supabase/supabase-js';
import {
  applySetCookiesToHeaders,
  createServerClient as createCanopyServerClient,
} from '@digitalcanopy/supabase/server';
import type { NormalizedCookieToSet } from '@digitalcanopy/supabase';
import { cookies, headers } from 'next/headers';
import { isLocalDevelopment } from '@/lib/env';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    if (process.env.NODE_ENV !== 'production') {
      throw new Error(`Missing required environment variable: ${name}`);
    }
    console.error(`[tracker] Missing env var: ${name}`);
    return '';
  }
  return value;
}

async function resolveServerCookieContext() {
  let host = '';
  let isSunShadeDomain = false;
  let isLocal = false;
  try {
    const headersList = await headers();
    host = headersList.get('x-forwarded-host') || headersList.get('host') || '';
    isSunShadeDomain = host === 'sunshade.icu' || host.endsWith('.sunshade.icu');
    isLocal = isLocalDevelopment(host);
  } catch {
    isLocal = isLocalDevelopment();
  }

  const isSecure = process.env.NODE_ENV === 'production' && !isLocal;

  return {
    host,
    isSunShadeDomain,
    isSecure,
    cookieOptions: {
      path: '/',
      sameSite: 'lax' as const,
      secure: isSecure,
      ...(isSunShadeDomain ? { domain: '.sunshade.icu' } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// SSR Server Client (Server Components, Actions, Route Handlers)
// Cookie-based auth via @digitalcanopy/supabase/server — respects RLS and
// handles orphaned auth-token chunk cleanup + cookie size telemetry.
// ---------------------------------------------------------------------------
export async function createServerClient() {
  const cookieStore = await cookies();
  const { host, isSunShadeDomain, isSecure, cookieOptions } = await resolveServerCookieContext();

  return createCanopyServerClient(
    requireEnv('NEXT_PUBLIC_SUPABASE_URL'),
    requireEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY'),
    {
      db: { schema: 'public' }, // auth is always public schema
      host,
      isSunShadeDomain,
      isSecure,
      cookieOptions,
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              // Options are already normalized by @digitalcanopy/supabase/server,
              // preserving host-only vs .sunshade.icu scopes on orphaned deletions.
              cookieStore.set(name, value, options)
            );
          } catch {
            // setAll can throw in read-only Server Component context — safe to ignore
          }
        },
      },
    }
  );
}

// ---------------------------------------------------------------------------
// Route Handler SSR Client
// Buffers cookie mutations instead of writing through Next.js cookieStore.set()
// (which deduplicates by cookie name and drops host-only deletions when a
// matching .sunshade.icu deletion is emitted for the same cookie name).
// Call `applyCookies(response)` on the returned Response/NextResponse.
// ---------------------------------------------------------------------------
export async function createRouteHandlerClient() {
  const cookieStore = await cookies();
  const { host, isSunShadeDomain, isSecure, cookieOptions } = await resolveServerCookieContext();
  const pendingCookies: NormalizedCookieToSet[] = [];
  const latestValues = new Map<string, string>();

  const supabase = createCanopyServerClient(
    requireEnv('NEXT_PUBLIC_SUPABASE_URL'),
    requireEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY'),
    {
      db: { schema: 'public' }, // auth is always public schema
      host,
      isSunShadeDomain,
      isSecure,
      cookieOptions,
      cookies: {
        getAll() {
          const base = cookieStore.getAll();
          if (latestValues.size === 0) return base;
          const merged = new Map<string, string>();
          for (const c of base) {
            merged.set(c.name, c.value);
          }
          for (const [name, value] of latestValues.entries()) {
            if (value === '') {
              merged.delete(name);
            } else {
              merged.set(name, value);
            }
          }
          return Array.from(merged.entries()).map(([name, value]) => ({ name, value }));
        },
        setAll(cookiesToSet) {
          for (const entry of cookiesToSet) {
            pendingCookies.push(entry);
            latestValues.set(entry.name, entry.value);
          }
        },
      },
    }
  );

  return {
    supabase,
    applyCookies<T extends Response>(response: T): T {
      applySetCookiesToHeaders(response.headers, pendingCookies);
      return response;
    },
  };
}

// ---------------------------------------------------------------------------
// Service Client (Route Handlers / server-only — bypasses RLS)
// Used for tenant provisioning and API-key-authenticated ingest.
// NEVER expose to browser.
// ---------------------------------------------------------------------------
export function createServiceClient() {
  return createSupabaseClient(
    requireEnv('NEXT_PUBLIC_SUPABASE_URL'),
    requireEnv('SUPABASE_SERVICE_ROLE_KEY'),
    {
      db: { schema: 'tracker' },
      auth: { persistSession: false, autoRefreshToken: false },
    }
  );
}
