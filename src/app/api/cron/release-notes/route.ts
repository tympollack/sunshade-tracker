import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { fetchAllRows } from '@/lib/services/postgrest-pagination';
import {
  getCompletedReleaseScope,
  resolveReleaseNotesConfig,
} from '@/lib/services/releaseNotesService';
import {
  evaluateReleaseScheduleDue,
  type SprintScheduleEntry,
} from '@/lib/services/releaseNotesSchedule';
import { generateReleaseNotesDigest } from '@/lib/services/releaseNotesFormatter';
import { dispatchReleaseNotes } from '@/lib/services/releaseNotesDispatcher';
import type { ProjectSettings } from '@/types/tracker';

async function loadTenantMetadata(tenantId: string): Promise<Record<string, any> | null> {
  if (!tenantId || !supabaseAdmin || typeof supabaseAdmin.from !== 'function') return null;
  try {
    let q: any = supabaseAdmin
      .from('tenants')
      .select('id, metadata')
      .eq('id', tenantId);
    if (typeof q.is === 'function') q = q.is('deleted_at', null);
    if (typeof q.maybeSingle !== 'function') return null;
    const { data, error } = await q.maybeSingle();
    if (error || !data) return null;
    return data.metadata && typeof data.metadata === 'object' ? data.metadata : null;
  } catch {
    return null;
  }
}

async function loadProjectSprints(
  tenantId: string,
  projectId: string,
  settings: ProjectSettings
): Promise<SprintScheduleEntry[]> {
  const fromSettings = Array.isArray(settings?.sprint_settings?.sprints)
    ? (settings.sprint_settings!.sprints as SprintScheduleEntry[])
    : [];

  if (!supabaseAdmin || typeof supabaseAdmin.from !== 'function') return fromSettings;

  try {
    let q: any = supabaseAdmin
      .from('sprints')
      .select('id, name, status, started_at, ends_at, completed_at')
      .eq('tenant_id', tenantId)
      .eq('project_id', projectId);
    if (typeof q.is === 'function') q = q.is('deleted_at', null);
    if (typeof q.order === 'function') q = q.order('id', { ascending: true });
    const { data, error } = await fetchAllRows<SprintScheduleEntry>(q);
    if (!error && data.length > 0) {
      return data;
    }
  } catch {
    // Fallback to settings.sprint_settings.sprints
  }
  return fromSettings;
}

async function handleReleaseNotesCron(req: NextRequest) {
  const authHeader = req.headers.get('authorization') || '';
  const cronSecret = process.env.CRON_SECRET;

  if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json(
      { error: 'Unauthorized: Invalid or missing bearer cron secret' },
      { status: 401 }
    );
  }

  const force = new URL(req.url).searchParams.get('force') === 'true';

  let projectsQuery: any = supabaseAdmin
    .from('projects')
    .select('id, tenant_id, name, slug, settings');
  if (typeof projectsQuery.is === 'function') {
    projectsQuery = projectsQuery.is('deleted_at', null);
  }
  if (typeof projectsQuery.order === 'function') {
    projectsQuery = projectsQuery.order('id', { ascending: true });
  }

  const { data: projects, error: projErr } = await fetchAllRows<any>(projectsQuery);
  if (projErr) {
    return NextResponse.json(
      { error: `Failed to fetch projects: ${projErr.message}` },
      { status: 500 }
    );
  }

  const now = new Date();
  const summaries: any[] = [];
  const tenantMetaCache = new Map<string, Record<string, any> | null>();

  for (const project of projects || []) {
    const settings = (project.settings || {}) as ProjectSettings;
    const config = resolveReleaseNotesConfig(settings);
    if (!config.enabled) continue;

    const sprints =
      config.cadence === 'sprint_close'
        ? await loadProjectSprints(project.tenant_id, project.id, settings)
        : [];
    const schedule = evaluateReleaseScheduleDue(config, now, sprints, force);
    if (!schedule.due || !schedule.windowStart || !schedule.windowEnd) {
      continue;
    }

    if (!tenantMetaCache.has(project.tenant_id)) {
      tenantMetaCache.set(project.tenant_id, await loadTenantMetadata(project.tenant_id));
    }
    const tenantMetadata = tenantMetaCache.get(project.tenant_id) ?? null;

    try {
      const harvest = await getCompletedReleaseScope(
        project.tenant_id,
        project.id,
        schedule.windowStart,
        schedule.windowEnd,
        config
      );
      const digest = await generateReleaseNotesDigest(harvest);
      const dispatchResults = await dispatchReleaseNotes({
        tenantId: project.tenant_id,
        projectId: project.id,
        projectSettings: settings,
        tenantMetadata,
        harvest,
        digest,
        destinations: config.destinations,
        actorName: 'Cron: Release Notes',
      });

      const hasFailure = dispatchResults.some((d) => d.status === 'failed');
      const hasSkipped = dispatchResults.some((d) => d.status === 'skipped');
      const hasDelivered = dispatchResults.some((d) => d.status === 'dispatched');
      const shouldPersistMarker = !force && !hasFailure && !hasSkipped && hasDelivered;

      let persistError: string | undefined;
      if (
        shouldPersistMarker &&
        schedule.periodKey &&
        supabaseAdmin &&
        typeof supabaseAdmin.from === 'function'
      ) {
        const updatedSettings: ProjectSettings = {
          ...settings,
          release_notes_config: {
            ...(settings.release_notes_config || config),
            last_dispatched_period: schedule.periodKey,
            last_dispatched_at: now.toISOString(),
            ...(config.cadence === 'weekly' && schedule.windowEnd
              ? { last_dispatched_window_end: schedule.windowEnd }
              : {}),
          },
        };
        const { error: updateErr } = await supabaseAdmin
          .from('projects')
          .update({
            settings: updatedSettings,
            updated_at: now.toISOString(),
          })
          .eq('id', project.id)
          .eq('tenant_id', project.tenant_id);
        if (updateErr) {
          persistError = updateErr.message;
        }
      }

      summaries.push({
        project_id: project.id,
        project_slug: project.slug,
        period_key: schedule.periodKey,
        items_count: harvest.totalItems,
        release_date: digest.releaseDate,
        used_ai: digest.usedAi,
        dispatches: dispatchResults,
        ...(persistError ? { error: `Failed to record dispatch period: ${persistError}` } : {}),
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

/**
 * GET /api/cron/release-notes (Vercel Cron entrypoint)
 */
export async function GET(req: NextRequest) {
  return handleReleaseNotesCron(req);
}

/**
 * POST /api/cron/release-notes (Manual / external scheduler entrypoint)
 */
export async function POST(req: NextRequest) {
  return handleReleaseNotesCron(req);
}
