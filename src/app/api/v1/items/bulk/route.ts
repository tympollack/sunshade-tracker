import { NextRequest, NextResponse } from 'next/server';
import { authenticate } from '@/lib/auth-guard';
import {
  handleBulkGetItems,
  handleBulkCreateItems,
  handleBulkUpdateItems,
  handleBulkDeleteItems,
} from '@/lib/bulk-items';
import { buildServiceRefusal, resolveGuardOverrideParams } from '@/lib/service-refusal';

export async function GET(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth.errorResponse) return auth.errorResponse;
  const authCtx = auth.context;

  const { searchParams } = new URL(req.url);
  const rawIds = searchParams.get('ids');
  const rawRefs = searchParams.get('refs');
  const projectSlug = searchParams.get('project_slug') || undefined;
  const projectId = searchParams.get('project_id') || undefined;

  const ids = rawIds ? rawIds.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const refs = rawRefs ? rawRefs.split(',').map((s) => s.trim()).filter(Boolean) : undefined;

  const res = await handleBulkGetItems(authCtx.tenant.id, {
    ids,
    refs,
    projectSlug,
    projectId,
  });

  if (!res.success) {
    return NextResponse.json({ error: res.error }, { status: res.status || 400 });
  }

  return NextResponse.json({
    workspace: { id: authCtx.tenant.id, slug: authCtx.tenant.slug, name: authCtx.tenant.name },
    count: res.count,
    items: res.items,
  });
}

export async function POST(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth.errorResponse) return auth.errorResponse;
  const authCtx = auth.context;

  try {
    const body = await req.json();

    // Support action-based bulk operations on POST (e.g. action: 'update' or 'delete')
    if (body && typeof body === 'object' && !Array.isArray(body) && body.action) {
      if (body.action === 'update') {
        const payload = {
          ...body,
          ids: body.ids || body.item_ids,
        };
        const requestedGovernanceBypass = Boolean(
          payload?.governance_bypass ||
          payload?.updates?.governance_bypass ||
          payload?.updates?.metadata?.governance_bypass ||
          req.headers.get('x-governance-bypass') === 'true'
        );

        const isCallerAdmin =
          authCtx.role === 'owner' ||
          authCtx.role === 'admin' ||
          (!authCtx.userId && authCtx.role === null);

        const overrideRes = resolveGuardOverrideParams(payload, req.headers);
        if (!overrideRes.valid) {
          return NextResponse.json(
            buildServiceRefusal({
              code: 'INVALID_OVERRIDE_FLAG',
              error: overrideRes.validationError || 'Invalid override flag',
              overridable: false,
            }),
            { status: 400 }
          );
        }
        if (overrideRes.requestedOverride && !isCallerAdmin) {
          return NextResponse.json(
            buildServiceRefusal({
              code: 'FORBIDDEN_OVERRIDE',
              error: 'Forbidden: Only workspace admins and owners can override guards',
              overridable: false,
            }),
            { status: 403 }
          );
        }

        if (requestedGovernanceBypass && !isCallerAdmin) {
          return NextResponse.json(
            buildServiceRefusal({
              code: 'FORBIDDEN_OVERRIDE',
              error: 'Forbidden: Only workspace admins and owners can bypass sprint governance',
              overridable: false,
            }),
            { status: 403 }
          );
        }

        const governanceBypass = isCallerAdmin && requestedGovernanceBypass;
        const guardOverride = isCallerAdmin && overrideRes.requestedOverride;
        const res = await handleBulkUpdateItems(authCtx.tenant.id, payload, {
          tenantSlug: authCtx.tenant.slug,
          actorId: authCtx.userId || null,
          actorName: authCtx.userName || (authCtx.userId ? 'User' : 'Bulk API'),
          is_caller_admin: isCallerAdmin,
          governance_bypass: governanceBypass,
          ...(guardOverride ? { override_guard: true, override_param: overrideRes.overrideParamUsed } : {}),
        });
        if (!res.success) {
          return NextResponse.json(
            buildServiceRefusal({
              code: res.code || 'BULK_UPDATE_REJECTED',
              error: res.error || 'Bulk update rejected',
              overridable: Boolean(res.overridable),
              ...(res.details ? { details: res.details } : {}),
              ...(res.errors ? { errors: res.errors } : {}),
            }),
            { status: res.status || 400 }
          );
        }
        return NextResponse.json({
          success: true,
          updated_count: res.updated_count,
          items: res.items,
          ...(res.warnings?.length ? { warnings: res.warnings } : {}),
        });
      }

      if (body.action === 'delete') {
        const payload = {
          ids: body.ids || body.item_ids || [],
        };
        const res = await handleBulkDeleteItems(authCtx.tenant.id, payload);
        if (!res.success) {
          return NextResponse.json({ error: res.error }, { status: res.status || 400 });
        }
        return NextResponse.json({
          success: true,
          deleted_count: res.deleted_count,
          deleted_ids: res.deleted_ids,
        });
      }
    }

    const payload = Array.isArray(body) ? { items: body } : body;

    const isCallerAdminForCreate =
      authCtx.role === 'owner' ||
      authCtx.role === 'admin' ||
      (!authCtx.userId && authCtx.role === null);

    const res = await handleBulkCreateItems(authCtx.tenant.id, payload, {
      tenantSlug: authCtx.tenant.slug,
      actorId: authCtx.userId || null,
      actorName: authCtx.userName || (authCtx.userId ? 'User' : 'Bulk API'),
      is_caller_admin: isCallerAdminForCreate,
    });
    if (!res.success) {
      if (res.code) {
        return NextResponse.json(
          buildServiceRefusal({
            code: res.code,
            error: res.error || 'Bulk create rejected',
            overridable: Boolean(res.overridable),
            ...(res.details ? { details: res.details } : {}),
          }),
          { status: res.status || 400 }
        );
      }
      return NextResponse.json({ error: res.error }, { status: res.status || 400 });
    }

    return NextResponse.json(
      {
        success: true,
        count: res.count,
        items: res.items,
      },
      { status: 201 }
    );
  } catch (err: any) {
    const isSyntaxError = err instanceof SyntaxError || err.name === 'SyntaxError';
    return NextResponse.json(
      { error: isSyntaxError ? 'Invalid JSON body' : (err.message || 'Internal server error') },
      { status: isSyntaxError ? 400 : 500 }
    );
  }
}

export async function PATCH(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth.errorResponse) return auth.errorResponse;
  const authCtx = auth.context;

  try {
    const body = await req.json();
    const payload =
      body && typeof body === 'object' && !Array.isArray(body)
        ? { ...body, ids: body.ids || body.item_ids }
        : body;

    const hasItemBypass =
      Array.isArray(payload?.items) &&
      payload.items.some(
        (it: any) =>
          it?.governance_bypass ||
          it?.metadata?.governance_bypass
      );

    const requestedGovernanceBypass = Boolean(
      payload?.governance_bypass ||
      payload?.updates?.governance_bypass ||
      payload?.updates?.metadata?.governance_bypass ||
      payload?.metadata?.governance_bypass ||
      hasItemBypass ||
      req.headers.get('x-governance-bypass') === 'true'
    );

    const isCallerAdmin =
      authCtx.role === 'owner' ||
      authCtx.role === 'admin' ||
      (!authCtx.userId && authCtx.role === null);

    const overrideRes = resolveGuardOverrideParams(payload, req.headers);
    if (!overrideRes.valid) {
      return NextResponse.json(
        buildServiceRefusal({
          code: 'INVALID_OVERRIDE_FLAG',
          error: overrideRes.validationError || 'Invalid override flag',
          overridable: false,
        }),
        { status: 400 }
      );
    }
    if (overrideRes.requestedOverride && !isCallerAdmin) {
      return NextResponse.json(
        buildServiceRefusal({
          code: 'FORBIDDEN_OVERRIDE',
          error: 'Forbidden: Only workspace admins and owners can override guards',
          overridable: false,
        }),
        { status: 403 }
      );
    }

    if (requestedGovernanceBypass && !isCallerAdmin) {
      return NextResponse.json(
        buildServiceRefusal({
          code: 'FORBIDDEN_OVERRIDE',
          error: 'Forbidden: Only workspace admins and owners can bypass sprint governance',
          overridable: false,
        }),
        { status: 403 }
      );
    }

    const governanceBypass = isCallerAdmin && requestedGovernanceBypass;
    const guardOverride = isCallerAdmin && overrideRes.requestedOverride;

    const res = await handleBulkUpdateItems(authCtx.tenant.id, payload, {
      tenantSlug: authCtx.tenant.slug,
      actorId: authCtx.userId || null,
      actorName: authCtx.userName || (authCtx.userId ? 'User' : 'Bulk API'),
      is_caller_admin: isCallerAdmin,
      governance_bypass: governanceBypass,
      ...(guardOverride ? { override_guard: true, override_param: overrideRes.overrideParamUsed } : {}),
    });
    if (!res.success) {
      return NextResponse.json(
        buildServiceRefusal({
          code: res.code || 'BULK_UPDATE_REJECTED',
          error: res.error || 'Bulk update rejected',
          overridable: Boolean(res.overridable),
          ...(res.details ? { details: res.details } : {}),
          ...(res.errors ? { errors: res.errors } : {}),
        }),
        { status: res.status || 400 }
      );
    }

    return NextResponse.json({
      success: true,
      updated_count: res.updated_count,
      items: res.items,
      ...(res.warnings?.length ? { warnings: res.warnings } : {}),
    });
  } catch (err: any) {
    const isSyntaxError = err instanceof SyntaxError || err.name === 'SyntaxError';
    return NextResponse.json(
      { error: isSyntaxError ? 'Invalid JSON body' : (err.message || 'Internal server error') },
      { status: isSyntaxError ? 400 : 500 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth.errorResponse) return auth.errorResponse;
  const authCtx = auth.context;

  try {
    const body = await req.json();
    const payload = Array.isArray(body)
      ? { ids: body }
      : { ...body, ids: body?.ids || body?.item_ids || [] };

    const res = await handleBulkDeleteItems(authCtx.tenant.id, payload);
    if (!res.success) {
      return NextResponse.json({ error: res.error }, { status: res.status || 400 });
    }

    return NextResponse.json({
      success: true,
      deleted_count: res.deleted_count,
      deleted_ids: res.deleted_ids,
    });
  } catch (err: any) {
    const isSyntaxError = err instanceof SyntaxError || err.name === 'SyntaxError';
    return NextResponse.json(
      { error: isSyntaxError ? 'Invalid JSON body' : (err.message || 'Internal server error') },
      { status: isSyntaxError ? 400 : 500 }
    );
  }
}
