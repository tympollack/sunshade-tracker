import { NextResponse } from 'next/server';
import { createRouteHandlerClient } from '@/lib/supabase-server';
import { getHubBaseUrl } from '@/lib/env';
import { headers } from 'next/headers';

/**
 * Sign out the current user.
 * Clears the Supabase session cookies (preserving both host-only and
 * `.sunshade.icu` deletions on the redirect response) and redirects to
 * the Hub logout page.
 */
export async function GET() {
  const { supabase, applyCookies } = await createRouteHandlerClient();
  await supabase.auth.signOut();

  const headersList = await headers();
  const host = headersList.get('x-forwarded-host') || headersList.get('host') || '';
  const hubBase = getHubBaseUrl(host);

  // Redirect to Hub's logout endpoint so the SSO session is also cleared
  return applyCookies(NextResponse.redirect(`${hubBase}/logout`));
}
