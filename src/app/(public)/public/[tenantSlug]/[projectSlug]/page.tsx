import React from 'react';
import { notFound } from 'next/navigation';
import { supabaseAdmin } from '@/lib/db';
import { PublicKanbanBoard } from '@/components/board/PublicKanbanBoard';
import {
  buildPublicBoardItems,
  isProjectPublic,
  type RawProjectSettings,
  type RawWorkItemRow,
} from '@/lib/services/publicBoardService';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ tenantSlug: string; projectSlug: string }>;
}

/**
 * Token-less public transparency board route:
 * `/public/[tenantSlug]/[projectSlug]`
 *
 * Security posture:
 * - Strictly requires `tracker.projects.settings->>'is_public'` to be true; returns HTTP 404 otherwise.
 * - Preserves soft-delete filters on tenants, projects, and work_items.
 * - Checks every returned Supabase `{ error }` object before reading data.
 * - Projects work items through a strict allowlist (excluding internal comments, API keys, prompts, IPs).
 */
export default async function PublicProjectBoardPage({ params }: PageProps) {
  const resolved = await params;
  const tenantSlug = (resolved?.tenantSlug || '').replace(/^@/, '').trim();
  const projectSlug = (resolved?.projectSlug || '').trim();

  if (!tenantSlug || !projectSlug) {
    notFound();
  }

  const { data: tenant, error: tenantError } = await supabaseAdmin
    .from('tenants')
    .select('id, slug, name')
    .eq('slug', tenantSlug)
    .is('deleted_at', null)
    .maybeSingle();

  if (tenantError || !tenant) {
    notFound();
  }

  const { data: project, error: projectError } = await supabaseAdmin
    .from('projects')
    .select('id, slug, name, description, settings')
    .eq('tenant_id', tenant.id)
    .eq('slug', projectSlug)
    .is('deleted_at', null)
    .maybeSingle();

  if (projectError || !project) {
    notFound();
  }

  const settings = (project.settings || {}) as RawProjectSettings;
  if (!isProjectPublic(settings)) {
    notFound();
  }

  const { data: workItems, error: itemsError } = await supabaseAdmin
    .from('work_items')
    .select('id, external_ref_id, title, description, item_type, status, order_index, updated_at, metadata')
    .eq('tenant_id', tenant.id)
    .eq('project_id', project.id)
    .is('deleted_at', null)
    .order('order_index', { ascending: true });

  if (itemsError) {
    throw new Error(`Failed to load public project board: ${itemsError.message}`);
  }

  const publicItems = buildPublicBoardItems((workItems || []) as RawWorkItemRow[], settings);

  return (
    <PublicKanbanBoard
      tenantSlug={tenant.slug}
      tenantName={tenant.name || tenant.slug}
      projectSlug={project.slug}
      projectName={project.name || project.slug}
      projectDescription={typeof project.description === 'string' ? project.description : null}
      items={publicItems}
    />
  );
}
