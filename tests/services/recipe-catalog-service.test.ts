import { describe, it, expect, vi, beforeEach } from 'vitest';

let mockResponse: { data: any; error: any } = { data: [], error: null };
let lastInserted: any = null;

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: () => ({
      select: () => ({
        or: () => Promise.resolve(mockResponse),
        is: () => Promise.resolve(mockResponse),
      }),
      insert: (record: any) => {
        lastInserted = record;
        return {
          select: () => ({
            single: async () =>
              mockResponse.error
                ? { data: null, error: mockResponse.error }
                : { data: { id: 'db-rec-1', ...record }, error: null },
          }),
        };
      },
    }),
  },
}));

import {
  listAutomationRecipes,
  publishTenantRecipe,
} from '@/lib/services/recipeCatalogService';
import {
  AUTOMATION_RECIPES_PLATFORM_MIGRATION_SQL,
  DEFAULT_AUTOMATION_RECIPES,
} from '@/lib/seeds/automationRecipesCatalog';

describe('recipeCatalogService', () => {
  beforeEach(() => {
    mockResponse = { data: [], error: null };
    lastInserted = null;
  });

  it('falls back gracefully to all 4 built-in ecosystem recipes when table is missing', async () => {
    mockResponse = {
      data: null,
      error: { code: 'PGRST205', message: "Could not find the table 'tracker.automation_recipes' in the schema cache" },
    };

    const res = await listAutomationRecipes('tenant-1');
    expect(res.source).toBe('builtin_fallback');
    expect(res.recipes).toHaveLength(DEFAULT_AUTOMATION_RECIPES.length);
    expect(res.recipes.map((r) => r.slug)).toEqual(
      expect.arrayContaining([
        'editorial-cadence-slotting',
        'github-pr-commit-guardrails',
        'autonomous-whats-new-digest',
        'sentry-anomaly-issue-reopener',
      ])
    );
  });

  it('merges tenant DB recipes while filtering out foreign tenant rows', async () => {
    mockResponse = {
      data: [
        {
          id: 'r-tenant-1',
          tenant_id: 'tenant-1',
          slug: 'org-custom-sync',
          name: 'Org Custom Sync',
          category: 'devops',
          description: 'Custom',
          version: '1.0.0',
          parameters: [],
          required_custom_fields: [],
          rule_template: { trigger: { event: 'item_created' }, actions: [] },
        },
        {
          id: 'r-foreign',
          tenant_id: 'tenant-2',
          slug: 'foreign-secret-recipe',
          name: 'Foreign Secret',
          category: 'devops',
          description: 'Should be excluded',
          version: '1.0.0',
          parameters: [],
          required_custom_fields: [],
          rule_template: { trigger: { event: 'item_created' }, actions: [] },
        },
      ],
      error: null,
    };

    const res = await listAutomationRecipes('tenant-1');
    expect(res.source).toBe('database+builtin');
    expect(res.recipes.some((r) => r.slug === 'org-custom-sync')).toBe(true);
    expect(res.recipes.some((r) => r.slug === 'foreign-secret-recipe')).toBe(false);
  });

  it('strictly scopes published recipes to the caller tenant_id', async () => {
    const res = await publishTenantRecipe('tenant-1', {
      slug: 'Custom Alert Flow',
      name: 'Custom Alert Flow',
      category: 'observability',
      description: 'Tenant rule',
      version: '1.0.0',
      parameters: [],
      required_custom_fields: [],
      rule_template: { trigger: { event: 'observability_alert' }, actions: [] },
    });

    expect(res.error).toBeNull();
    expect(lastInserted.tenant_id).toBe('tenant-1');
    expect(lastInserted.slug).toBe('custom-alert-flow');
  });

  it('rejects malformed manifests on publishTenantRecipe and skips malformed DB rows', async () => {
    const badRes = await publishTenantRecipe('tenant-1', {
      slug: 'bad-manifest',
      name: 'Bad',
      category: 'general',
      description: '',
      version: '1.0.0',
      parameters: [{ key: 'only-key' } as any],
      required_custom_fields: [],
      rule_template: { trigger: { event: 'item_created' }, actions: [] },
    });
    expect(badRes.recipe).toBeNull();
    expect(badRes.error).toContain('Invalid recipe manifest');

    mockResponse = {
      data: [
        {
          id: 'bad-row',
          tenant_id: 'tenant-1',
          slug: 'broken-recipe',
          name: 'Broken',
          rule_template: 'not-an-object',
        },
        {
          id: 'partial-row',
          tenant_id: 'tenant-1',
          slug: 'normalized-recipe',
          name: 'Normalized',
          parameters: null,
          required_custom_fields: 'bad',
          rule_template: { trigger: { event: 'item_created' }, actions: null },
        },
      ],
      error: null,
    };

    const listRes = await listAutomationRecipes('tenant-1');
    expect(listRes.recipes.some((r) => r.slug === 'broken-recipe')).toBe(false);
    const normalized = listRes.recipes.find((r) => r.slug === 'normalized-recipe');
    expect(normalized?.parameters).toEqual([]);
    expect(normalized?.required_custom_fields).toEqual([]);
    expect(normalized?.rule_template.actions).toEqual([]);
  });

  it('defines tenant-scoped partial unique indexes in AUTOMATION_RECIPES_PLATFORM_MIGRATION_SQL', () => {
    expect(AUTOMATION_RECIPES_PLATFORM_MIGRATION_SQL).not.toContain('slug TEXT NOT NULL UNIQUE');
    expect(AUTOMATION_RECIPES_PLATFORM_MIGRATION_SQL).toContain('WHERE tenant_id IS NULL');
    expect(AUTOMATION_RECIPES_PLATFORM_MIGRATION_SQL).toContain('WHERE tenant_id IS NOT NULL');
  });
});
