import { NextRequest, NextResponse } from 'next/server';
import { authenticate } from '@/lib/auth-guard';
import {
  SprintRelationalService,
  InheritSprintInput,
} from '@/lib/services/sprintRelationalService';

/**
 * POST /api/v1/sprints/inherit
 * Idempotently instantiates or syncs selected portfolio sprints into a project.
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
    let body: { project_id?: unknown; sprints?: unknown };
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }

    const projectId = typeof body?.project_id === 'string' ? body.project_id.trim() : '';
    if (!projectId) {
      return NextResponse.json(
        { error: 'Field "project_id" is required' },
        { status: 400 }
      );
    }

    if (!Array.isArray(body?.sprints) || body.sprints.length === 0) {
      return NextResponse.json(
        { error: 'Field "sprints" must be a non-empty array' },
        { status: 400 }
      );
    }

    const { data, error } = await SprintRelationalService.inheritSprintsToProject(
      tenant.id,
      projectId,
      body.sprints as InheritSprintInput[]
    );

    if (error) {
      return NextResponse.json({ error }, { status: 400 });
    }

    return NextResponse.json({ sprints: data });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Internal server error' },
      { status: 500 }
    );
  }
}
