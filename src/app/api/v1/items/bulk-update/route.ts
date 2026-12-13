import { NextRequest, NextResponse } from 'next/server';
import { authenticate } from '@/lib/auth-guard';
import { handleBulkUpdateItems } from '@/lib/bulk-items';
import { buildServiceRefusal, resolveGuardOverrideParams } from '@/lib/service-refusal';

async function processBulkUpdate(req: NextRequest) {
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

    const effectivePayload =
      governanceBypass && typeof payload === 'object' && !Array.isArray(payload)
        ? {
            ...payload,
            governance_bypass: true,
            updates: payload.updates
              ? {
                  ...payload.updates,
                  governance_bypass: true,
                  metadata: {
                    ...(payload.updates.metadata || {}),
                    governance_bypass: true,
                    added_mid_sprint: true,
                  },
                }
              : payload.updates,
          }
        : payload;

    const res = await handleBulkUpdateItems(authCtx.tenant.id, effectivePayload, {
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

export async function POST(req: NextRequest) {
  return processBulkUpdate(req);
}

export async function PATCH(req: NextRequest) {
  return processBulkUpdate(req);
}

export async function PUT(req: NextRequest) {
  return processBulkUpdate(req);
}
