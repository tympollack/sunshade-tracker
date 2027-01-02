import React from 'react';
import { notFound } from 'next/navigation';
import { supabaseAdmin } from '@/lib/db';
import { CivicEfficiencyStatementView } from '@/components/statements/CivicEfficiencyStatementView';
import { calculateCivicDividendStatement } from '@/lib/services/civicEfficiencyService';
import { isProjectPublic, type RawProjectSettings, type RawWorkItemRow } from '@/lib/services/publicBoardService';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ tenantSlug: string }>;
}

/**
 * Token-less public Civic Dividend & Efficiency Statement:
 * `/public/[tenantSlug]/efficiency`
 *
 * Security posture:
 * - Only exposes work items belonging to projects explicitly marked `settings.is_public = true`.
 * - Returns HTTP 404 when the tenant does not exist or has no public transparency exposure.
 * - Preserves soft-delete filters and checks every Supabase `{ error }`.
 */
export default async function PublicCivicEfficiencyPage({ params }: PageProps) {
  const resolved = await params;
  const tenantSlug = (resolved?.tenantSlug || '').replace(/^@/, '').trim();
  if (!tenantSlug) {
    notFound();
  }

  const { data: tenant, error: tenantError } = await supabaseAdmin
    .from('tenants')
    .select('id, slug, name, tier, metadata')
    .eq('slug', tenantSlug)
    .is('deleted_at', null)
    .maybeSingle();

  if (tenantError || !tenant) {
    notFound();
  }

  const { data: projects, error: projectsError } = await supabaseAdmin
    .from('projects')
    .select('id, name, settings')
    .eq('tenant_id', tenant.id)
    .is('deleted_at', null);

  if (projectsError) {
    throw new Error(`Failed to resolve projects for civic statement: ${projectsError.message}`);
  }

  const publicProjects = (projects || []).filter((p) =>
    isProjectPublic((p.settings || {}) as RawProjectSettings)
  );
  const tenantIsPublic =
    tenant.slug === 'sunshade' ||
    tenant.tier === 'demo' ||
    Boolean((tenant.metadata as Record<string, unknown> | null)?.is_public);

  if (!tenantIsPublic && publicProjects.length === 0) {
    notFound();
  }

  const projectNameById = new Map<string, string>();
  const publicProjectIds: string[] = [];
  for (const p of publicProjects) {
    projectNameById.set(p.id, p.name || '');
    publicProjectIds.push(p.id);
  }

  let rows: Array<RawWorkItemRow & { project_name?: string | null }> = [];
  if (publicProjectIds.length > 0) {
    const { data: workItems, error: itemsError } = await supabaseAdmin
      .from('work_items')
      .select('id, project_id, external_ref_id, title, item_type, status, updated_at, metadata')
      .eq('tenant_id', tenant.id)
      .in('project_id', publicProjectIds)
      .is('deleted_at', null);

    if (itemsError) {
      throw new Error(`Failed to load civic remediations: ${itemsError.message}`);
    }

    rows = (workItems || []).map((it) => ({
      id: it.id,
      external_ref_id: it.external_ref_id,
      title: it.title,
      item_type: it.item_type,
      status: it.status,
      updated_at: it.updated_at,
      metadata: (it.metadata || {}) as Record<string, unknown>,
      project_name: projectNameById.get(it.project_id) || null,
    }));
  }

  const statement = calculateCivicDividendStatement({
    tenantSlug: tenant.slug,
    tenantName: tenant.name || tenant.slug,
    rows,
  });

  return <CivicEfficiencyStatementView statement={statement} />;
}
