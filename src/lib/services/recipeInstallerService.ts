import { supabaseAdmin } from '@/lib/db';
import type { ProjectSettings } from '@/types/tracker';
import type { RecipeInstallResult } from '@/types/automation-recipes';
import { getAutomationRecipeByIdOrSlug } from './recipeCatalogService';
import { compileRecipeIntoProjectSettings } from './recipeCompiler';

export { compileRecipeIntoProjectSettings };

/**
 * Server-side recipe installer. Fetches recipe manifest and target project settings
 * strictly scoped to `tenantId`, compiles interpolated parameters and missing custom fields,
 * and persists the updated `tracker.projects.settings` atomically.
 */
export async function installRecipeToProject(
  tenantId: string,
  projectId: string,
  recipeId: string,
  userBindings: Record<string, any>
): Promise<RecipeInstallResult & { settings?: ProjectSettings }> {
  if (!tenantId || !projectId || !recipeId) {
    return {
      success: false,
      error: 'tenantId, projectId, and recipeId are required.',
    };
  }

  const recipe = await getAutomationRecipeByIdOrSlug(tenantId, recipeId);
  if (!recipe) {
    return {
      success: false,
      error: `Automation recipe "${recipeId}" not found.`,
    };
  }

  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(projectId);

  let projQuery: any = supabaseAdmin
    .from('projects')
    .select('id, tenant_id, slug, settings')
    .eq('tenant_id', tenantId);
  projQuery = isUuid ? projQuery.eq('id', projectId) : projQuery.eq('slug', projectId);
  if (typeof projQuery.is === 'function') {
    projQuery = projQuery.is('deleted_at', null);
  }
  const { data: project, error: projErr } = await projQuery.maybeSingle();
  if (projErr) {
    return {
      success: false,
      error: `Failed to load project settings: ${projErr.message}`,
    };
  }
  if (!project) {
    return {
      success: false,
      error: `Project "${projectId}" not found in tenant scope.`,
    };
  }

  const currentSettings = (project.settings || {
    schema_version: '1.0',
    hierarchy: [],
    statuses: [],
    custom_fields: [],
  }) as ProjectSettings;

  let compiled;
  try {
    compiled = compileRecipeIntoProjectSettings(recipe, userBindings, currentSettings);
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to compile automation recipe.',
    };
  }

  const { error: updateErr } = await supabaseAdmin
    .from('projects')
    .update({
      settings: compiled.nextSettings,
      updated_at: new Date().toISOString(),
    })
    .eq('id', project.id)
    .eq('tenant_id', tenantId);

  if (updateErr) {
    return {
      success: false,
      error: `Failed to persist installed recipe: ${updateErr.message}`,
    };
  }

  return {
    success: true,
    rule: compiled.compiledRule,
    addedCustomFields: compiled.addedCustomFields,
    settings: compiled.nextSettings,
  };
}
