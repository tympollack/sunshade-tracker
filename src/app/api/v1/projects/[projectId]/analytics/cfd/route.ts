import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { authenticate } from '@/lib/auth-guard';
import {
  generateCfdSeries,
  resolveSprintMembershipMode,
} from '@/lib/analytics/flow-diagnostics';
import { fetchAllRows } from '@/lib/services/postgrest-pagination';
import { resolveProjectSprint } from '@/lib/services/sprintResolutionServer';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CFD_DAYS = 120;

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ projectId: string }> }
) {
  try {
    // 1. Authenticate caller
    const auth = await authenticate(req);
    if (auth.errorResponse) return auth.errorResponse;
    const authCtx = auth.context;

    const { projectId } = await params;
    if (!projectId || typeof projectId !== 'string') {
      return NextResponse.json({ error: 'Project identifier is required' }, { status: 400 });
    }

    // 2. Validate project ownership and permissions safely without SQL/PostgREST injection
    const isUuid = UUID_REGEX.test(projectId.trim());
    let projectQuery = supabaseAdmin
      .from('projects')
      .select('id, name, slug, tenant_id, settings')
      .eq('tenant_id', authCtx.tenant.id)
      .is('deleted_at', null);

    if (isUuid) {
      projectQuery = projectQuery.eq('id', projectId.trim());
    } else {
      projectQuery = projectQuery.eq('slug', projectId.trim());
    }

    const { data: project, error: projErr } = await projectQuery.maybeSingle();

    if (projErr) {
      return NextResponse.json(
        { error: `Database error validating project: ${projErr.message}` },
        { status: 500 }
      );
    }

    if (!project) {
      return NextResponse.json(
        { error: `Project '${projectId}' not found in workspace '${authCtx.tenant.slug}'` },
        { status: 404 }
      );
    }

    // 3. Resolve and validate bounded date range and optional sprint context
    const { searchParams } = new URL(req.url);
    const sprintParam = (
      searchParams.get('sprint_id') ||
      searchParams.get('sprint_name') ||
      searchParams.get('sprint') ||
      ''
    ).trim();
    const rawScope = (searchParams.get('scope') || '').trim().toLowerCase();
    const effectiveScope: 'sprint' | 'project' =
      sprintParam && rawScope !== 'project' ? 'sprint' : 'project';

    const rawStartDateParam = (searchParams.get('startDate') || '').trim();
    const rawEndDateParam = (searchParams.get('endDate') || '').trim();
    const capToTodayParam = ['true', '1', 'yes'].includes(
      (searchParams.get('cap_to_today') || searchParams.get('bounded') || '').trim().toLowerCase()
    );

    const now = new Date();
    const todayISO = now.toISOString().split('T')[0];
    const defaultStart = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    // 4. Resolve legacy settings IDs and sprint bounds before validating date window
    const sprintIdentifiers = new Set<string>();
    let resolvedSprintId: string | null = sprintParam || null;
    let resolvedSprintStart: string | null = null;
    let resolvedSprintEnd: string | null = null;
    if (sprintParam) {
      const resolution = await resolveProjectSprint({
        service: supabaseAdmin,
        tenantId: authCtx.tenant.id,
        projectId: project.id,
        projectSettings: project.settings,
        sprintIdOrName: sprintParam,
      });
      for (const identifier of resolution.identifiers) {
        sprintIdentifiers.add(identifier);
      }
      resolvedSprintId = resolution.resolvedSprintId || resolvedSprintId;
      const rawSpStart =
        resolution.relationalSprint?.started_at ||
        resolution.relationalSprint?.start_date ||
        resolution.settingsSprint?.start_date ||
        resolution.settingsSprint?.startDate ||
        null;
      const rawSpEnd =
        resolution.relationalSprint?.ends_at ||
        resolution.relationalSprint?.end_date ||
        resolution.settingsSprint?.end_date ||
        resolution.settingsSprint?.endDate ||
        null;
      resolvedSprintStart = typeof rawSpStart === 'string' && rawSpStart.trim() ? rawSpStart.trim().slice(0, 10) : null;
      resolvedSprintEnd = typeof rawSpEnd === 'string' && rawSpEnd.trim() ? rawSpEnd.trim().slice(0, 10) : null;
    }

    const boundedSprintEnd =
      resolvedSprintEnd && resolvedSprintEnd < todayISO ? resolvedSprintEnd : todayISO;
    let endDate = rawEndDateParam || (sprintParam ? boundedSprintEnd : todayISO);
    if (capToTodayParam && endDate > todayISO) {
      endDate = todayISO;
    }

    let startDate = rawStartDateParam || (sprintParam && resolvedSprintStart ? resolvedSprintStart : defaultStart);
    const isUpcomingSprintEmptyWindow =
      Boolean(sprintParam) &&
      startDate > endDate &&
      (!rawStartDateParam || capToTodayParam);

    if (isUpcomingSprintEmptyWindow) {
      return NextResponse.json({
        project_id: project.id,
        project_slug: project.slug,
        sprint_id: resolvedSprintId,
        scope: effectiveScope,
        start_date: startDate,
        end_date: endDate,
        series: [],
        sprint_series: [],
        project_series: [],
        sprint_membership_mode: null,
      });
    }

    const startMs = new Date(`${startDate}T00:00:00.000Z`).getTime();
    let endMs = new Date(`${endDate}T23:59:59.999Z`).getTime();

    if (isNaN(startMs) || isNaN(endMs) || startMs > endMs) {
      return NextResponse.json(
        { error: 'Invalid startDate or endDate query parameter format' },
        { status: 400 }
      );
    }

    // Clamp inferred sprint-to-date start when a sprint spans more than MAX_CFD_DAYS
    if (!rawStartDateParam && Math.ceil((endMs - startMs) / (1000 * 60 * 60 * 24)) > MAX_CFD_DAYS) {
      startDate = new Date(endMs - (MAX_CFD_DAYS - 1) * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    }

    const boundedStartMs = new Date(`${startDate}T00:00:00.000Z`).getTime();
    endMs = new Date(`${endDate}T23:59:59.999Z`).getTime();
    const requestedDays = Math.ceil((endMs - boundedStartMs) / (1000 * 60 * 60 * 24));
    if (requestedDays > MAX_CFD_DAYS) {
      return NextResponse.json(
        {
          error: `Requested date range (${requestedDays} days) exceeds maximum allowed window of ${MAX_CFD_DAYS} days`,
        },
        { status: 400 }
      );
    }

    // 5. Fetch all project items with stable pagination (PostgREST caps individual reads at 1000 rows)
    let itemsQuery: any = supabaseAdmin
      .from('work_items')
      .select('id, title, status, item_type, sprint_id, parent_id, metadata, created_at, updated_at')
      .eq('project_id', project.id);

    if (typeof itemsQuery?.is === 'function') {
      itemsQuery = itemsQuery.is('deleted_at', null);
    }
    if (typeof itemsQuery?.order === 'function') {
      itemsQuery = itemsQuery.order('id', { ascending: true });
    }

    const { data: items, error: itemsErr } = await fetchAllRows(itemsQuery);

    if (itemsErr) {
      return NextResponse.json(
        { error: `Failed to fetch project work items: ${itemsErr.message}` },
        { status: 500 }
      );
    }

    let events: any[] = [];
    try {
      let eventsQuery: any = supabaseAdmin
        .from('sprint_events')
        .select('*')
        .eq('project_id', project.id);

      if (typeof eventsQuery?.order === 'function') {
        eventsQuery = eventsQuery.order('occurred_at', { ascending: true });
        if (typeof eventsQuery?.order === 'function') {
          eventsQuery = eventsQuery.order('id', { ascending: true });
        }
      }

      const { data: evData, error: evErr } = await fetchAllRows(eventsQuery);

      if (evErr) {
        return NextResponse.json(
          { error: `Failed to fetch project events: ${evErr.message}` },
          { status: 500 }
        );
      }
      if (evData) {
        events = evData;
      }
    } catch {
      // sprint_events table fallback for legacy mock/local environments without the table
    }

    // 5. Generate daily CFD series. Sprint scope reconstructs membership per day from
    // recorded scope events instead of applying today's assignment backwards through history.
    const projectSeries = generateCfdSeries(items || [], events, startDate, endDate, project.settings);
    const sprintMembershipMode = sprintParam
      ? resolveSprintMembershipMode(items || [], events, sprintIdentifiers)
      : null;
    const sprintSeries = sprintParam
      ? generateCfdSeries(items || [], events, startDate, endDate, project.settings, {
          sprintMembership: {
            identifiers: sprintIdentifiers,
            primarySprintId: resolvedSprintId,
          },
        })
      : projectSeries;

    return NextResponse.json({
      project_id: project.id,
      project_slug: project.slug,
      sprint_id: resolvedSprintId,
      scope: effectiveScope,
      start_date: startDate,
      end_date: endDate,
      series: effectiveScope === 'sprint' ? sprintSeries : projectSeries,
      ...(sprintParam
        ? {
            sprint_series: sprintSeries,
            project_series: projectSeries,
            sprint_membership_mode: sprintMembershipMode,
          }
        : {}),
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || 'Internal error calculating CFD telemetry' },
      { status: 500 }
    );
  }
}
