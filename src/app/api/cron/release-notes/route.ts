import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import {
  getCompletedReleaseScope,
  resolveReleaseNotesConfig,
} from '@/lib/services/releaseNotesService';
import { generateReleaseNotesDigest } from '@/lib/services/releaseNotesFormatter';
import { dispatchReleaseNotes } from '@/lib/services/releaseNotesDispatcher';
import type { ProjectSettings } from '@/types/tracker';

/**
 * POST /api/cron/release-notes
 *
 * Scheduled release notes digest job protected by `CRON_SECRET`.
 * Iterates active projects with `settings.release_notes_config.enabled === true`,
 * harvests completed deliverables over the configured cadence window, formats digests,
 * and dispatches to configured GitHub paths and signed webhooks.
 */
export async function POST(req: NextRequest) {
  const authHeader = req.headers.get('authorization') || '';
  const cronSecret = process.env.CRON_SECRET;

  if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json(
      { error: 'Unauthorized: Invalid or missing bearer cron secret' },
      { status: 401 }
    );
  }

  let projectsQuery: any = supabaseAdmin
    .from('projects')
    .select('id, tenant_id, name, slug, settings');
  if (typeof projectsQuery.is === 'function') {
    projectsQuery = projectsQuery.is('deleted_at', null);
  }

  const { data: projects, error: projErr } = await projectsQuery;
  if (projErr) {
    return NextResponse.json(
      { error: `Failed to fetch projects: ${projErr.message}` },
      { status: 500 }
    );
  }

  const now = new Date();
  const summaries: any[] = [];

  for (const project of projects || []) {
    const settings = (project.settings || {}) as ProjectSettings;
    const config = resolveReleaseNotesConfig(settings);
    if (!config.enabled) continue;

    const windowDays = config.cadence === 'daily' ? 1 : config.cadence === 'sprint_close' ? 14 : 7;
    const windowStart = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000).toISOString();
    const windowEnd = now.toISOString();

    try {
      const harvest = await getCompletedReleaseScope(
        project.tenant_id,
        project.id,
        windowStart,
        windowEnd,
        config
      );
      const digest = await generateReleaseNotesDigest(harvest);
      const dispatchResults = await dispatchReleaseNotes({
        tenantId: project.tenant_id,
        projectId: project.id,
        projectSettings: settings,
        harvest,
        digest,
        destinations: config.destinations,
        actorName: 'Cron: Release Notes',
      });

      summaries.push({
        project_id: project.id,
        project_slug: project.slug,
        items_count: harvest.totalItems,
        release_date: digest.releaseDate,
        used_ai: digest.usedAi,
        dispatches: dispatchResults,
      });
    } catch (err: any) {
      summaries.push({
        project_id: project.id,
        project_slug: project.slug,
        error: err?.message || 'Failed to generate release digest',
      });
    }
  }

  return NextResponse.json({
    success: summaries.every((s) => !s.error),
    timestamp: now.toISOString(),
    projects_processed: summaries.length,
    summaries,
  });
}
