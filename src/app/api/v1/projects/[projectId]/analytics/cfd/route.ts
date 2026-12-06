import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { authenticate } from '@/lib/auth-guard';
import { generateCfdSeries } from '@/lib/analytics/flow-diagnostics';
import { itemBelongsToSprint } from '@/lib/sprint-utils';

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

    const now = new Date();
    const defaultStart = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const defaultEnd = now.toISOString().split('T')[0];

    const startDate = searchParams.get('startDate') || defaultStart;
    const endDate = searchParams.get('endDate') || defaultEnd;

    const startMs = new Date(`${startDate}T00:00:00.000Z`).getTime();
    const endMs = new Date(`${endDate}T23:59:59.999Z`).getTime();

    if (isNaN(startMs) || isNaN(endMs) || startMs > endMs) {
      return NextResponse.json(
        { error: 'Invalid startDate or endDate query parameter format' },
        { status: 400 }
      );
    }

    const requestedDays = Math.ceil((endMs - startMs) / (1000 * 60 * 60 * 24));
    if (requestedDays > MAX_CFD_DAYS) {
      return NextResponse.json(
        {
          error: `Requested date range (${requestedDays} days) exceeds maximum allowed window of ${MAX_CFD_DAYS} days`,
        },
        { status: 400 }
      );
    }

    // 4. Fetch project items and scope events
    const { data: items, error: itemsErr } = await supabaseAdmin
      .from('work_items')
      .select('id, title, status, item_type, sprint_id, parent_id, metadata, created_at, updated_at')
      .eq('project_id', project.id)
      .is('deleted_at', null);

    if (itemsErr) {
      return NextResponse.json(
        { error: `Failed to fetch project work items: ${itemsErr.message}` },
        { status: 500 }
      );
    }

    // 4b. Resolve sprint identifiers (relational sprint + project settings) when sprint context is specified
    const sprintIdentifiers = new Set<string>();
    let resolvedSprintId: string | null = sprintParam || null;
    if (sprintParam) {
      sprintIdentifiers.add(sprintParam);
      try {
        let sprintLookup: any = supabaseAdmin
          .from('sprints')
          .select('id, name');
        if (typeof sprintLookup?.eq === 'function') {
          sprintLookup = sprintLookup.eq('tenant_id', authCtx.tenant.id);
          if (typeof sprintLookup?.or === 'function') {
            sprintLookup = sprintLookup.or(`project_id.eq.${project.id},project_id.is.null`);
          } else {
            sprintLookup = sprintLookup.eq('project_id', project.id);
          }
          if (UUID_REGEX.test(sprintParam)) {
            sprintLookup = sprintLookup.eq('id', sprintParam);
          } else {
            sprintLookup = sprintLookup.eq('name', sprintParam);
          }
          const { data: sprintRows } = await sprintLookup;
          if (Array.isArray(sprintRows) && sprintRows.length > 0) {
            for (const row of sprintRows) {
              if (row?.id) {
                sprintIdentifiers.add(row.id);
                if (resolvedSprintId === sprintParam || row.id === sprintParam) {
                  resolvedSprintId = row.id;
                }
              }
              if (row?.name) sprintIdentifiers.add(row.name);
            }
          }
        }
      } catch {
        // Fallback safely when sprints table is omitted in mock environments
      }

      const settingSprints = (project as any)?.settings?.sprint_settings?.sprints || [];
      if (Array.isArray(settingSprints)) {
        for (const s of settingSprints) {
          if (
            s &&
            (sprintIdentifiers.has(s.id) ||
              sprintIdentifiers.has(s.name) ||
              s.id === sprintParam ||
              s.name === sprintParam)
          ) {
            if (s.id) sprintIdentifiers.add(s.id);
            if (s.name) sprintIdentifiers.add(s.name);
          }
        }
      }
    }

    let events: any[] = [];
    try {
      const historyStart = new Date(startMs - MAX_CFD_DAYS * 24 * 60 * 60 * 1000).toISOString();

      const { data: evData, error: evErr } = await supabaseAdmin
        .from('sprint_events')
        .select('*')
        .eq('project_id', project.id)
        .gte('occurred_at', historyStart)
        .order('occurred_at', { ascending: true });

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
      // sprint_events table fallback
    }

    // 5. Generate daily CFD series (project-wide and strictly sprint-scoped when sprint_id provided)
    const projectSeries = generateCfdSeries(items || [], events, startDate, endDate, project.settings);
    const sprintScopedItems = sprintParam
      ? (items || []).filter((it: any) =>
          itemBelongsToSprint(it, sprintIdentifiers, resolvedSprintId)
        )
      : items || [];
    const sprintSeries = sprintParam
      ? generateCfdSeries(sprintScopedItems, events, startDate, endDate, project.settings)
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
