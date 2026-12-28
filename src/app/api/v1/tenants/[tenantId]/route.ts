import { NextRequest, NextResponse } from 'next/server';
import { createServerClient, createServiceClient } from '@/lib/supabase-server';
import { ALLOWED_ASSISTANT_MODELS, sanitizeTenantSecrets } from '@/lib/assistant/types';

/**
 * PATCH /api/v1/tenants/[tenantId]
 *
 * Allows workspace owner or admin to update workspace settings (e.g. is_public toggle, name).
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ tenantId: string }> }
) {
  try {
    const { tenantId } = await params;

    const supabase = await createServerClient();
    const { data: { user }, error: userErr } = await supabase.auth.getUser();

    if (userErr || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const service = createServiceClient();

    // Verify current user is an owner or admin of this tenant
    const { data: membership } = await service
      .from('tenant_members')
      .select('role')
      .eq('tenant_id', tenantId)
      .eq('user_id', user.id)
      .maybeSingle();

    if (!membership || (membership.role !== 'owner' && membership.role !== 'admin')) {
      return NextResponse.json(
        { error: 'Forbidden: only workspace owners and admins can modify workspace settings' },
        { status: 403 }
      );
    }

    const body = await req.json();
    const {
      is_public,
      name,
      assistant_enabled,
      assistant_enabled_models,
      assistant_default_model,
    } = body;

    // Fetch current tenant
    const { data: currentTenant, error: fetchErr } = await service
      .from('tenants')
      .select('*')
      .eq('id', tenantId)
      .is('deleted_at', null)
      .single();

    if (fetchErr || !currentTenant) {
      return NextResponse.json({ error: 'Tenant not found' }, { status: 404 });
    }

    const now = new Date().toISOString();
    const updates: Record<string, any> = { updated_at: now };

    if (name && typeof name === 'string') {
      updates.name = name.trim();
    }

    if (typeof is_public === 'boolean') {
      updates.metadata = {
        ...(currentTenant.metadata || {}),
        is_public,
      };
    }

    if (
      assistant_enabled !== undefined ||
      assistant_enabled_models !== undefined ||
      assistant_default_model !== undefined
    ) {
      const allowedSet = new Set<string>(ALLOWED_ASSISTANT_MODELS);
      const currentSettings = (
        currentTenant.settings && typeof currentTenant.settings === 'object'
          ? currentTenant.settings
          : {}
      ) as Record<string, any>;
      const currentAssistant = (
        currentSettings.assistant && typeof currentSettings.assistant === 'object'
          ? currentSettings.assistant
          : {}
      ) as Record<string, any>;
      const nextAssistant: Record<string, any> = { ...currentAssistant };

      if (assistant_enabled !== undefined) {
        if (typeof assistant_enabled !== 'boolean') {
          return NextResponse.json(
            { error: 'assistant_enabled must be a boolean.' },
            { status: 400 }
          );
        }
        nextAssistant.enabled = assistant_enabled;
      }

      if (assistant_enabled_models !== undefined) {
        if (!Array.isArray(assistant_enabled_models)) {
          return NextResponse.json(
            { error: 'assistant_enabled_models must be an array of model IDs.' },
            { status: 400 }
          );
        }
        const cleaned = Array.from(
          new Set(
            assistant_enabled_models
              .map((m) => (typeof m === 'string' ? m.trim() : ''))
              .filter((m) => m.length > 0)
          )
        );
        const invalid = cleaned.filter((m) => !allowedSet.has(m));
        if (invalid.length > 0) {
          return NextResponse.json(
            { error: `Unknown assistant model(s): ${invalid.join(', ')}` },
            { status: 400 }
          );
        }
        if (cleaned.length === 0) {
          return NextResponse.json(
            { error: 'At least one assistant model must remain enabled.' },
            { status: 400 }
          );
        }
        nextAssistant.enabled_models = cleaned;
      }

      if (assistant_default_model !== undefined) {
        if (typeof assistant_default_model !== 'string' || !allowedSet.has(assistant_default_model)) {
          return NextResponse.json(
            { error: `Invalid assistant_default_model: ${String(assistant_default_model)}` },
            { status: 400 }
          );
        }
        nextAssistant.default_model = assistant_default_model;
      }

      updates.settings = {
        ...currentSettings,
        assistant: nextAssistant,
      };
    }

    const { data: updatedTenant, error: updateErr } = await service
      .from('tenants')
      .update(updates)
      .eq('id', tenantId)
      .select('id, slug, name, tier, owner_id, settings, metadata, updated_at')
      .single();

    if (updateErr) {
      return NextResponse.json({ error: updateErr.message }, { status: 500 });
    }

    return NextResponse.json({
      success: true,
      tenant: sanitizeTenantSecrets(updatedTenant),
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 });
  }
}
