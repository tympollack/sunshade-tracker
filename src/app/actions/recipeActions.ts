'use server';

import { revalidatePath } from 'next/cache';
import { createServerClient } from '@/lib/supabase-server';
import { supabaseAdmin } from '@/lib/db';
import type { AutomationRecipe } from '@/types/automation-recipes';
import { listAutomationRecipes, publishTenantRecipe } from '@/lib/services/recipeCatalogService';
import { installRecipeToProject } from '@/lib/services/recipeInstallerService';

async function resolveUserTenant(tenantSlug: string, requireWriteRole: boolean = false) {
  const supabase = await createServerClient();
  const {
    data: { user },
    error: userErr,
  } = await supabase.auth.getUser();

  if (userErr || !user) {
    return { tenantId: null, error: 'Unauthorized: Session required' };
  }

  const { data: tenant, error: tenantErr } = await supabaseAdmin
    .from('tenants')
    .select('id, slug, owner_id')
    .eq('slug', tenantSlug)
    .is('deleted_at', null)
    .maybeSingle();

  if (tenantErr || !tenant) {
    return { tenantId: null, error: tenantErr?.message || 'Tenant workspace not found' };
  }

  if (tenant.owner_id === user.id) {
    return { tenantId: tenant.id, error: null };
  }

  const { data: member, error: memberErr } = await supabaseAdmin
    .from('tenant_members')
    .select('role')
    .eq('tenant_id', tenant.id)
    .eq('user_id', user.id)
    .maybeSingle();

  if (memberErr || !member) {
    return { tenantId: null, error: 'Forbidden: You do not have access to this workspace' };
  }

  if (requireWriteRole && member.role === 'viewer') {
    return { tenantId: null, error: 'Forbidden: Viewer role cannot modify project automations' };
  }

  return { tenantId: tenant.id, error: null };
}

export async function listRecipesAction(tenantSlug: string): Promise<{
  success: boolean;
  recipes: AutomationRecipe[];
  source: 'database+builtin' | 'builtin_fallback';
  error?: string;
}> {
  const { tenantId, error: authErr } = await resolveUserTenant(tenantSlug, false);
  if (authErr || !tenantId) {
    return { success: false, recipes: [], source: 'builtin_fallback', error: authErr || 'Unauthorized' };
  }
  const result = await listAutomationRecipes(tenantId);
  return { success: true, ...result };
}

export async function installRecipeAction(params: {
  tenantSlug: string;
  projectId: string;
  projectSlug?: string;
  recipeId: string;
  bindings: Record<string, any>;
}) {
  const { tenantId, error: authErr } = await resolveUserTenant(params.tenantSlug, true);
  if (authErr || !tenantId) {
    return { success: false, error: authErr || 'Unauthorized' };
  }

  const result = await installRecipeToProject(
    tenantId,
    params.projectId,
    params.recipeId,
    params.bindings
  );

  if (result.success) {
    const slug = params.projectSlug || params.projectId;
    revalidatePath(`/${params.tenantSlug}/${slug}`);
  }
  return result;
}

export async function publishRecipeAction(params: {
  tenantSlug: string;
  recipe: Omit<AutomationRecipe, 'id' | 'tenant_id' | 'created_at'>;
}) {
  const { tenantId, error: authErr } = await resolveUserTenant(params.tenantSlug, true);
  if (authErr || !tenantId) {
    return { success: false, recipe: null, error: authErr || 'Unauthorized' };
  }

  const { recipe, error, requiresMigration } = await publishTenantRecipe(tenantId, params.recipe);
  return {
    success: !error && Boolean(recipe),
    recipe,
    error: error || undefined,
    requiresMigration,
  };
}
