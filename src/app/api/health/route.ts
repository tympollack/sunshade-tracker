import { createHealthRouteHandler } from '@digitalcanopy/health';

export async function GET(request: Request): Promise<Response> {
  const handler = createHealthRouteHandler({
    appId: 'sunshade-tracker',
    displayName: 'SunShade Tracker',
    supabase: {
      url: process.env.SUPABASE_URL?.trim() || process.env.NEXT_PUBLIC_SUPABASE_URL?.trim(),
      anonKey:
        process.env.SUPABASE_ANON_KEY?.trim() ||
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim(),
    },
  });

  return handler(request);
}
