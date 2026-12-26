import { z } from 'zod';
import { supabaseAdmin } from '@/lib/db';
import { DEFAULT_AUTOMATION_RECIPES } from '@/lib/seeds/automationRecipesCatalog';
import type { AutomationRecipe } from '@/types/automation-recipes';

const RecipeParameterSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(['project_status', 'metadata_field', 'number', 'boolean', 'string']),
  description: z.string().optional(),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  placeholder: z.string().optional(),
  required: z.boolean().optional(),
});

const RecipeManifestSchema = z.object({
  slug: z.string().min(1),
  name: z.string().min(1),
  category: z.enum(['editorial', 'devops', 'governance', 'observability', 'general']).optional(),
  description: z.string().optional(),
  icon: z.string().optional(),
  version: z.string().optional(),
  parameters: z.array(RecipeParameterSchema).optional(),
  required_custom_fields: z.array(z.string()).optional(),
  rule_template: z
    .object({
      name: z.string().optional(),
      enabled: z.boolean().optional(),
      trigger: z.record(z.string(), z.any()),
      conditions: z.array(z.any()).optional(),
      actions: z.array(z.any()).optional(),
      action: z.any().optional(),
    })
    .passthrough(),
});

function normalizeRecipeRow(row: any): AutomationRecipe | null {
  if (!row || typeof row !== 'object' || typeof row.slug !== 'string' || !row.slug.trim()) {
    return null;
  }
  const rt =
    row.rule_template && typeof row.rule_template === 'object' && !Array.isArray(row.rule_template)
      ? row.rule_template
      : null;
  if (!rt) return null;
  return {
    ...row,
    name: typeof row.name === 'string' && row.name.trim() ? row.name : row.slug,
    category: row.category || 'general',
    description: typeof row.description === 'string' ? row.description : '',
    version: typeof row.version === 'string' && row.version.trim() ? row.version : '1.0.0',
    parameters: Array.isArray(row.parameters)
      ? row.parameters.filter((p: any) => p && typeof p === 'object' && typeof p.key === 'string')
      : [],
    required_custom_fields: Array.isArray(row.required_custom_fields)
      ? row.required_custom_fields.filter((f: any) => typeof f === 'string')
      : [],
    rule_template: {
      ...rt,
      actions: Array.isArray(rt.actions) ? rt.actions : rt.action ? [rt.action] : [],
      trigger: rt.trigger && typeof rt.trigger === 'object' ? rt.trigger : { event: 'item_created' },
    },
    author: row.tenant_id ? 'Organization' : 'SunShade Ecosystem',
  } as AutomationRecipe;
}

/**
 * Detects PostgreSQL / PostgREST errors indicating `tracker.automation_recipes`
 * has not yet been deployed via `sunshade-db-platform/supabase/migrations/`.
 */
export function isMissingRecipesTableError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || err.details || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    (msg.includes('automation_recipes') &&
      (msg.includes('does not exist') ||
        msg.includes('schema cache') ||
        msg.includes('could not find')))
  );
}

/**
 * Lists global ecosystem recipes (`tenant_id IS NULL`) merged with tenant-scoped
 * custom recipes. Gracefully falls back to `DEFAULT_AUTOMATION_RECIPES` when the
 * `tracker.automation_recipes` migration has not yet been applied.
 */
export async function listAutomationRecipes(tenantId?: string | null): Promise<{
  recipes: AutomationRecipe[];
  source: 'database+builtin' | 'builtin_fallback';
  error?: string;
}> {
  if (!supabaseAdmin || typeof supabaseAdmin.from !== 'function') {
    return { recipes: DEFAULT_AUTOMATION_RECIPES, source: 'builtin_fallback' };
  }

  let query: any = supabaseAdmin
    .from('automation_recipes')
    .select('*');

  if (tenantId && typeof query.or === 'function') {
    query = query.or(`tenant_id.is.null,tenant_id.eq.${tenantId}`);
  } else if (typeof query.is === 'function') {
    query = query.is('tenant_id', null);
  }

  const { data, error } = await query;
  if (error) {
    // Compatibility fallback documented for pre-migration environments prior to sunshade-db-platform rollout
    if (isMissingRecipesTableError(error)) {
      return { recipes: DEFAULT_AUTOMATION_RECIPES, source: 'builtin_fallback' };
    }
    return {
      recipes: DEFAULT_AUTOMATION_RECIPES,
      source: 'builtin_fallback',
      error: error.message,
    };
  }

  // Merge DB rows over built-in defaults (DB row wins on identical slug)
  const bySlug = new Map<string, AutomationRecipe>();
  for (const builtin of DEFAULT_AUTOMATION_RECIPES) {
    bySlug.set(builtin.slug, builtin);
  }
  for (const row of Array.isArray(data) ? data : []) {
    if (!row?.slug) continue;
    // Extra defense-in-depth tenant isolation filter
    if (row.tenant_id && row.tenant_id !== tenantId) continue;
    const normalized = normalizeRecipeRow(row);
    if (!normalized) continue;
    bySlug.set(normalized.slug, normalized);
  }

  return {
    recipes: Array.from(bySlug.values()),
    source: 'database+builtin',
  };
}

export async function getAutomationRecipeByIdOrSlug(
  tenantId: string | null | undefined,
  idOrSlug: string
): Promise<AutomationRecipe | null> {
  const { recipes } = await listAutomationRecipes(tenantId);
  return (
    recipes.find((r) => r.id === idOrSlug || r.slug === idOrSlug) || null
  );
}

/**
 * Publishes a custom recipe manifest scoped strictly to `tenantId` (never global).
 */
export async function publishTenantRecipe(
  tenantId: string,
  recipe: Omit<AutomationRecipe, 'id' | 'tenant_id' | 'created_at'>
): Promise<{ recipe: AutomationRecipe | null; error: string | null; requiresMigration?: boolean }> {
  if (!tenantId) {
    return { recipe: null, error: 'Tenant ID is required to publish an organization recipe.' };
  }
  if (!recipe?.slug || !recipe?.name || !recipe?.rule_template) {
    return { recipe: null, error: 'Recipe slug, name, and rule_template are required.' };
  }

  const parsed = RecipeManifestSchema.safeParse(recipe);
  if (!parsed.success) {
    return {
      recipe: null,
      error: `Invalid recipe manifest: ${parsed.error.issues
        .map((e: { path: PropertyKey[]; message: string }) => `${e.path.join('.') || 'manifest'}: ${e.message}`)
        .join('; ')}`,
    };
  }

  const valid = parsed.data;
  const record = {
    tenant_id: tenantId,
    slug: valid.slug.trim().toLowerCase().replace(/[^a-z0-9-_]/g, '-'),
    name: valid.name.trim(),
    category: valid.category || 'general',
    description: valid.description || '',
    icon: valid.icon || 'Sparkles',
    version: valid.version || '1.0.0',
    parameters: valid.parameters || [],
    required_custom_fields: valid.required_custom_fields || [],
    rule_template: valid.rule_template,
  };

  const { data, error } = await supabaseAdmin
    .from('automation_recipes')
    .insert(record)
    .select()
    .single();

  if (error) {
    if (isMissingRecipesTableError(error)) {
      return {
        recipe: null,
        requiresMigration: true,
        error:
          'The tracker.automation_recipes table is not yet deployed. Apply AUTOMATION_RECIPES_PLATFORM_MIGRATION_SQL in sunshade-db-platform to enable organization publishing.',
      };
    }
    return { recipe: null, error: error.message };
  }

  return {
    recipe: { ...(data as AutomationRecipe), author: 'Organization' },
    error: null,
  };
}
