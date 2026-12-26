import { describe, it, expect, vi, beforeEach } from 'vitest';

let mockProjects: any[] = [];
let savedSettings: any = null;
let updateShouldFail = false;

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table === 'automation_recipes') {
        return {
          select: () => ({
            or: () =>
              Promise.resolve({
                data: null,
                error: { code: '42P01', message: 'relation "tracker.automation_recipes" does not exist' },
              }),
          }),
        };
      }
      if (table === 'projects') {
        const filters: Record<string, any> = {};
        const q: any = {
          select: () => q,
          eq: (col: string, val: any) => {
            filters[col] = val;
            return q;
          },
          is: () => q,
          maybeSingle: async () => ({
            data:
              mockProjects.find(
                (p) =>
                  p.tenant_id === filters.tenant_id &&
                  ((filters.id && p.id === filters.id) ||
                    (filters.slug && p.slug === filters.slug))
              ) ?? null,
            error: null,
          }),
          update: (payload: any) => {
            savedSettings = payload.settings;
            return {
              eq: () => ({
                eq: async () => ({
                  error: updateShouldFail ? { message: 'write failed' } : null,
                }),
              }),
            };
          },
        };
        return q;
      }
      return {};
    },
  },
}));

import { compileRecipeIntoProjectSettings } from '@/lib/services/recipeCompiler';
import { installRecipeToProject } from '@/lib/services/recipeInstallerService';
import { DEFAULT_AUTOMATION_RECIPES } from '@/lib/seeds/automationRecipesCatalog';
import type { ProjectSettings } from '@/types/tracker';

const baseSettings: ProjectSettings = {
  schema_version: '1.0',
  hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
  statuses: [
    { id: 'scheduled', label: 'Scheduled', color: '#38bdf8', order: 1 },
    { id: 'complete', label: 'Complete', color: '#22c55e', order: 2, is_completed: true },
  ],
  custom_fields: ['scheduled_weekday'],
  automations: [],
};

describe('recipeCompiler & recipeInstallerService', () => {
  beforeEach(() => {
    savedSettings = null;
    updateShouldFail = false;
    mockProjects = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        tenant_id: 'tenant-1',
        slug: 'editorial',
        settings: baseSettings,
      },
    ];
  });

  it('rejects missing required parameters cleanly', () => {
    const recipe = DEFAULT_AUTOMATION_RECIPES[0];
    expect(() =>
      compileRecipeIntoProjectSettings(recipe, { trigger_status: 'scheduled' }, baseSettings)
    ).toThrow(/Cadence Interval/);
  });

  it('interpolates {{parameters.*}} tokens, converts numeric params, and auto-adds missing custom fields without duplicates', () => {
    const recipe = DEFAULT_AUTOMATION_RECIPES[0]; // editorial-cadence-slotting
    const res = compileRecipeIntoProjectSettings(
      recipe,
      {
        trigger_status: 'scheduled',
        cadence_days: 14,
        weekday: 'Wednesday',
        slot_field: 'publish_slot_at',
      },
      baseSettings
    );

    expect(res.compiledRule.id).toMatch(/^rule_installed_editorial-cadence-slotting_\d+$/);
    expect(res.compiledRule.trigger.status).toBe('scheduled');
    expect((res.compiledRule.actions?.[0] as any).cadence_days).toBe(14);
    expect((res.compiledRule.actions?.[0] as any).weekday).toBe('Wednesday');
    expect(res.addedCustomFields).toEqual(['publish_slot_at']);
    expect(res.nextSettings.custom_fields).toEqual(['scheduled_weekday', 'publish_slot_at']);
  });

  it('persists installed rule via installRecipeToProject and surfaces DB errors', async () => {
    const okRes = await installRecipeToProject(
      'tenant-1',
      '11111111-1111-4111-8111-111111111111',
      'github-pr-commit-guardrails',
      {
        staging_status: 'complete',
        pr_field: 'pr_url',
      }
    );
    expect(okRes.success).toBe(true);
    expect(savedSettings.automations).toHaveLength(1);
    expect(savedSettings.custom_fields).toEqual(
      expect.arrayContaining(['pr_url', 'commit_hash', 'merged_at'])
    );

    updateShouldFail = true;
    const failRes = await installRecipeToProject(
      'tenant-1',
      '11111111-1111-4111-8111-111111111111',
      'github-pr-commit-guardrails',
      { staging_status: 'complete', pr_field: 'pr_url' }
    );
    expect(failRes.success).toBe(false);
    expect(failRes.error).toContain('write failed');
  });

  it('installs by project slug, avoids shadowing custom_metadata_fields, and preserves booleans', async () => {
    const slugRes = await installRecipeToProject(
      'tenant-1',
      'editorial',
      'editorial-cadence-slotting',
      {
        trigger_status: 'scheduled',
        cadence_days: 7,
        weekday: 'Monday',
        slot_field: 'publish_date',
      }
    );
    expect(slugRes.success).toBe(true);
    expect((slugRes.rule?.actions || [])).toHaveLength(1);
    expect((slugRes.rule?.actions?.[0] as any).output_field).toBe('publish_date');

    const typedSettings: ProjectSettings = {
      ...baseSettings,
      custom_fields: [],
      custom_metadata_fields: [
        { key: 'publish_date', label: 'Publish Date', type: 'date' },
      ],
    };
    const compiled = compileRecipeIntoProjectSettings(
      {
        slug: 'bool-recipe',
        name: 'Boolean Recipe',
        category: 'governance',
        description: 'Preserves booleans',
        version: '1.0.0',
        parameters: [
          { key: 'flag', label: 'Flag', type: 'boolean', default: true, required: true },
        ],
        required_custom_fields: ['publish_date', 'new_flag'],
        rule_template: {
          name: 'Bool Rule',
          trigger: { event: 'item_updated' },
          conditions: [{ field: 'metadata.enabled', operator: '$eq', value: '{{parameters.flag}}' as any }],
          actions: [],
        },
      },
      { flag: 'false' },
      typedSettings
    );
    expect(compiled.addedCustomFields).toEqual(['new_flag']);
    expect(compiled.compiledRule.conditions?.[0].value).toBe(false);
  });
});
