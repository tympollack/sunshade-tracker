import { NextRequest, NextResponse } from 'next/server';
import { authenticate } from '@/lib/auth-guard';
import { supabaseAdmin } from '@/lib/db';
import { getCompletedReleaseScope } from '@/lib/services/releaseNotesService';
import { generateReleaseNotesDigest } from '@/lib/services/releaseNotesFormatter';
import type { ReleaseNotesConfig } from '@/types/release-notes';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/v1/projects/[projectId]/release-notes/preview
 *
 * Dry-run harvest and digest formatter for the Schema UI 'Preview Digest' drawer.
 * Performs ZERO GitHub commits and ZERO webhook dispatches.
 */
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ projectId: string }> }
) {
  const auth = await authenticate(req);
  if (auth.errorResponse) return auth.errorResponse;
  const authCtx = auth.context;

  const { projectId } = await context.params;
  if (!projectId) {
    return NextResponse.json({ error: 'Project ID is required' }, { status: 400 });
  }

  let body: { config?: Partial<ReleaseNotesConfig>; days?: number } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const days = Math.min(90, Math.max(1, Number(body?.days) || 7));
  const now = new Date();
  const windowStart = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
  const windowEnd = now.toISOString();

  // Support both UUID projectId and project slug within caller tenant
  let resolvedProjectId = projectId;
  if (!UUID_REGEX.test(projectId)) {
    let projQuery: any = supabaseAdmin
      .from('projects')
      .select('id')
      .eq('tenant_id', authCtx.tenant.id)
      .eq('slug', projectId);
    if (typeof projQuery.is === 'function') {
      projQuery = projQuery.is('deleted_at', null);
    }
    const { data: proj, error: projErr } = await projQuery.maybeSingle();
    if (projErr) {
      return NextResponse.json({ error: projErr.message }, { status: 500 });
    }
    if (!proj) {
      return NextResponse.json({ error: 'Project not found' }, { status: 404 });
    }
    resolvedProjectId = proj.id;
  }

  try {
    const harvest = await getCompletedReleaseScope(
      authCtx.tenant.id,
      resolvedProjectId,
      windowStart,
      windowEnd,
      body?.config
    );
    const digest = await generateReleaseNotesDigest(harvest);
    return NextResponse.json({ success: true, harvest, digest });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Failed to generate release notes preview' },
      { status: 500 }
    );
  }
}
