import { NextRequest, NextResponse } from 'next/server';
import { authenticate } from '@/lib/auth-guard';
import { supabaseAdmin } from '@/lib/db';
import { SprintRelationalService, CreateSprintInput, validateSprintInput } from '@/lib/services/sprintRelationalService';

/**
 * GET /api/v1/sprints
 * List all configured relational sprints for the caller's workspace.
 */
export async function GET(req: NextRequest) {
  try {
    const auth = await authenticate(req);
    if (auth.errorResponse) return auth.errorResponse;

    const { tenant } = auth.context;
    const { searchParams } = new URL(req.url);

    let projectId = searchParams.get('project_id') || undefined;
    const projectSlug = searchParams.get('project_slug') || undefined;

    if (!projectId && projectSlug) {
      try {
        const { data: proj } = await supabaseAdmin
          .from('projects')
          .select('id')
          .eq('tenant_id', tenant.id)
          .eq('slug', projectSlug)
          .is('deleted_at', null)
          .maybeSingle();
        if (proj) projectId = proj.id;
      } catch {}
    }

    const scope = searchParams.get('scope');
    if (scope === 'portfolio') {
      const excludeProjectId = searchParams.get('exclude_project_id') || projectId || undefined;
      const { data, error } = await SprintRelationalService.listPortfolioSprints(tenant.id, {
        excludeProjectId,
      });

      if (error) {
        return NextResponse.json({ error }, { status: 400 });
      }

      return NextResponse.json({ sprints: data });
    }

    const status = searchParams.get('status') || undefined;
    const isActiveParam = searchParams.get('is_active');
    const isActive = isActiveParam !== null ? isActiveParam === 'true' : undefined;
    const includeWorkspace = searchParams.get('include_workspace') === 'true';

    const { data, error } = await SprintRelationalService.listSprints(tenant.id, {
      projectId,
      status,
      isActive,
      includeWorkspace,
      allowBackfill: auth.context.role !== 'viewer',
    });

    if (error) {
      return NextResponse.json({ error }, { status: 400 });
    }

    return NextResponse.json({ sprints: data });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/v1/sprints
 * Create a new sprint in tracker.sprints.
 */
export async function POST(req: NextRequest) {
  try {
    const auth = await authenticate(req);
    if (auth.errorResponse) return auth.errorResponse;

    if (auth.context.role === 'viewer') {
      return NextResponse.json(
        { error: 'Forbidden: Viewer role cannot modify sprints' },
        { status: 403 }
      );
    }

    const { tenant } = auth.context;
    const body: CreateSprintInput = await req.json();

    const validationError = validateSprintInput(body, false);
    if (validationError) {
      return NextResponse.json({ error: validationError }, { status: 400 });
    }

    if (!body.name || !body.name.trim()) {
      return NextResponse.json(
        { error: 'Field "name" is required for sprint creation' },
        { status: 400 }
      );
    }

    const { data, error } = await SprintRelationalService.createSprint(tenant.id, body);

    if (error) {
      return NextResponse.json({ error }, { status: 400 });
    }

    return NextResponse.json({ sprint: data }, { status: 201 });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || 'Internal server error' },
      { status: 500 }
    );
  }
}
