import { NextRequest, NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { authenticate } from '@/lib/auth-guard';
import { supabaseAdmin } from '@/lib/db';
import { EfficiencyStatementSchema } from '@/lib/project-settings-schema';
import {
  buildSparseProjectEfficiencyOverride,
  mergeEfficiencyConfigs,
} from '@/lib/services/valueLedgerService';
import { buildTenantEfficiencyDefaults } from '@/lib/services/valueLedgerServer';

/**
 * GET /api/v1/tenants/efficiency-config
 * Reads workspace default efficiency statement config and optional project override.
 */
export async function GET(req: NextRequest) {
  try {
    const auth = await authenticate(req);
    if (auth.errorResponse) return auth.errorResponse;

    const { tenant, role } = auth.context;
    const { searchParams } = new URL(req.url);
    const projectSlug = searchParams.get('project_slug')?.trim() || undefined;

    const { data: tenantRow, error: tenantErr } = await supabaseAdmin
      .from('tenants')
      .select('id, slug, settings, metadata')
      .eq('id', tenant.id)
      .is('deleted_at', null)
      .maybeSingle();

    if (tenantErr || !tenantRow) {
      return NextResponse.json(
        { error: tenantErr?.message || 'Workspace not found.' },
        { status: 404 }
      );
    }

    const { data: projectsData, error: projErr } = await supabaseAdmin
      .from('projects')
      .select('id, slug, name, settings')
      .eq('tenant_id', tenant.id)
      .is('deleted_at', null)
      .order('order_index', { ascending: true });

    if (projErr) {
      return NextResponse.json(
        { error: `Failed to load projects: ${projErr.message}` },
        { status: 500 }
      );
    }

    const allProjects = Array.isArray(projectsData) ? projectsData : [];
    const workspaceDefaults = buildTenantEfficiencyDefaults(tenantRow);
    const targetProject = projectSlug
      ? allProjects.find((p: any) => p.slug === projectSlug || p.id === projectSlug)
      : undefined;

    if (projectSlug && !targetProject) {
      return NextResponse.json(
        { error: `Project "${projectSlug}" not found.` },
        { status: 404 }
      );
    }

    const rawProjectOverride = targetProject?.settings?.efficiency_statement ?? null;
    const config = targetProject
      ? mergeEfficiencyConfigs(workspaceDefaults, rawProjectOverride)
      : workspaceDefaults;

    return NextResponse.json({
      success: true,
      config,
      workspaceDefaults,
      rawOverride: targetProject ? rawProjectOverride : (tenantRow.settings?.efficiency_statement ?? null),
      projectStatuses: Array.isArray(targetProject?.settings?.statuses)
        ? targetProject.settings.statuses.map((s: any) => ({
            id: String(s.id),
            label: String(s.label || s.id),
          }))
        : [],
      projectHierarchy: Array.isArray(targetProject?.settings?.hierarchy)
        ? targetProject.settings.hierarchy.map((h: any) => ({
            type: String(h.type),
            label: String(h.label || h.type),
          }))
        : [],
      projects: allProjects.map((p: any) => ({ id: p.id, slug: p.slug, name: p.name })),
      canEdit: role !== 'viewer',
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Failed to load efficiency configuration.' },
      { status: 500 }
    );
  }
}

/**
 * PUT /api/v1/tenants/efficiency-config
 * Updates workspace default or sparse project-level efficiency statement config.
 */
export async function PUT(req: NextRequest) {
  try {
    const auth = await authenticate(req);
    if (auth.errorResponse) return auth.errorResponse;

    const { tenant, role } = auth.context;
    if (role === 'viewer') {
      return NextResponse.json(
        { error: 'Forbidden: Viewer role cannot modify efficiency configuration.' },
        { status: 403 }
      );
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
    }

    const projectSlug =
      typeof body.project_slug === 'string' && body.project_slug.trim()
        ? body.project_slug.trim()
        : undefined;
    const rawConfig = body.config ?? body;

    const parsed = EfficiencyStatementSchema.safeParse(rawConfig);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('; ');
      return NextResponse.json({ error: `Invalid efficiency config: ${msg}` }, { status: 400 });
    }

    const { data: tenantRow, error: tenantErr } = await supabaseAdmin
      .from('tenants')
      .select('id, slug, settings, metadata')
      .eq('id', tenant.id)
      .is('deleted_at', null)
      .maybeSingle();

    if (tenantErr || !tenantRow) {
      return NextResponse.json(
        { error: tenantErr?.message || 'Workspace not found.' },
        { status: 404 }
      );
    }

    const workspaceDefaults = buildTenantEfficiencyDefaults(tenantRow);

    if (projectSlug) {
      const { data: projectsData, error: projErr } = await supabaseAdmin
        .from('projects')
        .select('id, slug, settings')
        .eq('tenant_id', tenant.id)
        .is('deleted_at', null);

      if (projErr) {
        return NextResponse.json(
          { error: `Failed to resolve project: ${projErr.message}` },
          { status: 500 }
        );
      }

      const project = (projectsData || []).find(
        (p: any) => p.slug === projectSlug || p.id === projectSlug
      );
      if (!project) {
        return NextResponse.json(
          { error: `Project "${projectSlug}" not found.` },
          { status: 404 }
        );
      }

      const normalized = mergeEfficiencyConfigs(workspaceDefaults, parsed.data);
      if (normalized.currency_symbol !== workspaceDefaults.currency_symbol) {
        return NextResponse.json(
          {
            error: `Project currency overrides are not supported in workspace statements. Use workspace currency "${workspaceDefaults.currency_symbol}" (received "${normalized.currency_symbol}").`,
          },
          { status: 400 }
        );
      }
      const sparseOverride = buildSparseProjectEfficiencyOverride(
        workspaceDefaults,
        parsed.data,
        normalized
      );

      const { error: updateErr } = await supabaseAdmin
        .from('projects')
        .update({
          settings: {
            ...(project.settings || {}),
            efficiency_statement: sparseOverride,
          },
          updated_at: new Date().toISOString(),
        })
        .eq('id', project.id)
        .eq('tenant_id', tenant.id);

      if (updateErr) {
        return NextResponse.json(
          { error: `Failed to save project efficiency config: ${updateErr.message}` },
          { status: 500 }
        );
      }

      try {
        revalidatePath(`/${tenant.slug}/${project.slug}`);
        revalidatePath(`/${tenant.slug}/settings/efficiency`);
        revalidatePath(`/${tenant.slug}/settings/efficiency-config`);
        revalidatePath(`/${tenant.slug}/statements`);
      } catch {
        // Safe catch outside request context
      }

      return NextResponse.json({ success: true, config: normalized, savedOverride: sparseOverride });
    }

    const normalized = mergeEfficiencyConfigs(workspaceDefaults, parsed.data);
    const { error: updateErr } = await supabaseAdmin
      .from('tenants')
      .update({
        settings: {
          ...(tenantRow.settings || {}),
          efficiency_statement: {
            baseline_hourly_rate: normalized.baseline_hourly_rate,
            currency_symbol: normalized.currency_symbol,
            work_unit_field: normalized.work_unit_field,
            default_hours_per_unit: normalized.default_hours_per_unit,
            platform_subscription_fee: normalized.platform_subscription_fee,
            categories: normalized.categories,
          },
        },
        updated_at: new Date().toISOString(),
      })
      .eq('id', tenant.id);

    if (updateErr) {
      return NextResponse.json(
        { error: `Failed to save workspace efficiency config: ${updateErr.message}` },
        { status: 500 }
      );
    }

    try {
      revalidatePath(`/${tenant.slug}/settings/efficiency`);
      revalidatePath(`/${tenant.slug}/settings/efficiency-config`);
      revalidatePath(`/${tenant.slug}/statements`);
    } catch {
      // Safe catch outside request context
    }

    return NextResponse.json({ success: true, config: normalized });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Failed to update efficiency configuration.' },
      { status: 500 }
    );
  }
}
