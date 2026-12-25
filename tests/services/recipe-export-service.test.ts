import { describe, it, expect } from 'vitest';
import {
  buildRecipeManifestFromRule,
  extractExportableParameters,
} from '@/lib/services/recipeExportService';
import type { AutomationRule } from '@/types/tracker';

const workingRule: AutomationRule = {
  id: 'rule-live-1',
  name: 'Schedule Weekly Release',
  enabled: true,
  trigger: { event: 'status_transition', status: 'scheduled' },
  conditions: [{ field: 'metadata.priority', operator: '$eq', value: 'High' }],
  actions: [
    { type: 'calculate_calendar_slot', cadence_days: 7, weekday: 'Monday' },
    { type: 'dispatch_webhook', url: 'https://example.com/hook' },
  ],
};

describe('recipeExportService', () => {
  it('extracts hardcoded trigger, condition, and action values as parameter candidates', () => {
    const candidates = extractExportableParameters(workingRule);
    expect(candidates.map((c) => c.id)).toEqual(
      expect.arrayContaining([
        'trigger.status',
        'conditions.0.value',
        'actions.0.cadence_days',
        'actions.0.weekday',
        'actions.1.url',
      ])
    );
  });

  it('replaces selected hardcoded values with {{parameters.*}} tokens and strips rule id', () => {
    const manifest = buildRecipeManifestFromRule({
      rule: workingRule,
      name: 'My Reusable Cadence',
      category: 'editorial',
      description: 'Reusable weekly slot rule',
      selectedParameterIds: ['trigger.status', 'actions.0.cadence_days'],
    });

    expect(manifest.slug).toBe('my-reusable-cadence');
    expect(manifest.rule_template.id).toBeUndefined();
    expect(manifest.rule_template.trigger.status).toBe('{{parameters.trigger_status}}');
    expect((manifest.rule_template.actions?.[0] as any).cadence_days).toBe(
      '{{parameters.cadence_days_1}}'
    );
    // Unselected parameter remains hardcoded
    expect((manifest.rule_template.actions?.[0] as any).weekday).toBe('Monday');
    expect(manifest.parameters).toHaveLength(2);
  });
});
