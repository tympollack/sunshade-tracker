import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { authenticate } from '@/lib/auth-guard';
import { PATCH as patchItemsRoute, PUT as putItemsRoute } from '@/app/api/v1/items/route';
import { buildServiceRefusal } from '@/lib/service-refusal';

async function forwardSingleItemMutation(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
  method: 'PATCH' | 'PUT'
) {
  const resolvedParams = await context.params;
  const itemId = resolvedParams?.id;

  let body: any = {};
  try {
    body = await req.json();
  } catch {}

  if (
    Array.isArray(body) ||
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body.ids) ||
    Array.isArray(body.items) ||
    body.ids !== undefined ||
    body.items !== undefined
  ) {
    return NextResponse.json(
      buildServiceRefusal({
        code: 'INVALID_SINGLE_ITEM_PAYLOAD',
        error: 'Single-item endpoint does not accept bulk payloads ("ids", "items", or arrays).',
        overridable: false,
      }),
      { status: 400 }
    );
  }

  const normalizedBody = {
    ...body,
    ...(itemId ? { id: itemId } : {}),
  };

  const forwardReq = new NextRequest(req.url, {
    method,
    headers: req.headers,
    body: JSON.stringify(normalizedBody),
  });

  return method === 'PUT' ? putItemsRoute(forwardReq) : patchItemsRoute(forwardReq);
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await authenticate(req);
  if (auth.errorResponse) return auth.errorResponse;
  const authCtx = auth.context;

  const resolvedParams = await context.params;
  const itemId = resolvedParams?.id;

  if (!itemId) {
    return NextResponse.json({ error: 'Item ID is required' }, { status: 400 });
  }

  // Look up full work item by UUID or external_ref_id
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(itemId);
  let itemQuery: any = supabaseAdmin
    .from('work_items')
    .select('*')
    .eq('tenant_id', authCtx.tenant.id);

  if (isUuid) {
    itemQuery = itemQuery.or(`id.eq.${itemId},external_ref_id.eq.${itemId}`);
  } else {
    itemQuery = itemQuery.eq('external_ref_id', itemId);
  }

  if (typeof itemQuery.is === 'function') {
    itemQuery = itemQuery.is('deleted_at', null);
  }

  const { data: item, error: itemErr } = typeof itemQuery.maybeSingle === 'function'
    ? await itemQuery.maybeSingle()
    : typeof itemQuery.single === 'function'
    ? await itemQuery.single().catch(() => ({ data: null }))
    : { data: null };

  if (itemErr || !item) {
    return NextResponse.json({ error: 'Work item not found' }, { status: 404 });
  }

  const searchParams = req.nextUrl?.searchParams || new URL(req.url).searchParams;
  const includeAssociated = searchParams.get('include_associated') === 'true';

  if (!includeAssociated) {
    return NextResponse.json({
      item,
    });
  }

  const associatedProjection =
    'id, tenant_id, project_id, parent_id, sprint_id, external_ref_id, item_type, status, title, assignee, order_index, created_at, updated_at, deleted_at, metadata';

  let children: any[] = [];
  let childrenQuery: any = supabaseAdmin
    .from('work_items')
    .select(associatedProjection)
    .eq('tenant_id', authCtx.tenant.id)
    .eq('parent_id', item.id);

  if (typeof childrenQuery.is === 'function') {
    childrenQuery = childrenQuery.is('deleted_at', null);
  }
  if (typeof childrenQuery.order === 'function') {
    childrenQuery = childrenQuery.order('order_index', { ascending: true });
  }

  const { data: childRows, error: childErr } = await childrenQuery;
  if (!childErr && Array.isArray(childRows)) {
    children = childRows;
  }

  let parent: any = null;
  if (item.parent_id) {
    let parentQuery: any = supabaseAdmin
      .from('work_items')
      .select(associatedProjection)
      .eq('tenant_id', authCtx.tenant.id)
      .eq('id', item.parent_id);

    if (typeof parentQuery.is === 'function') {
      parentQuery = parentQuery.is('deleted_at', null);
    }

    const { data: parentRow, error: parentErr } =
      typeof parentQuery.maybeSingle === 'function'
        ? await parentQuery.maybeSingle()
        : typeof parentQuery.single === 'function'
        ? await parentQuery.single().catch(() => ({ data: null, error: null }))
        : { data: null, error: null };

    if (!parentErr && parentRow) {
      parent = parentRow;
    }
  }

  return NextResponse.json({
    item,
    children,
    parent,
  });
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return forwardSingleItemMutation(req, context, 'PATCH');
}

export async function PUT(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return forwardSingleItemMutation(req, context, 'PUT');
}
