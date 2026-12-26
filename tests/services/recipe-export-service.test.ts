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

  it('emits boolean parameter type for boolean conditions and strips webhook secrets recursively', () => {
    const secretRule: AutomationRule = {
      id: 'rule-secret',
      name: 'Signed Digest',
      enabled: true,
      trigger: { event: 'status_transition', status: 'complete' },
      conditions: [
        { field: 'metadata.suppress_changelog', operator: '$ne', value: true },
        { field: 'metadata.webhook_secret', operator: '$eq', value: 'should-ignore' },
      ],
      actions: [
        {
          type: 'dispatch_webhook',
          url: 'https://example.com/hook',
          secret: 'super-secret-signing-key',
          metadata: { api_key: 'sk-live-secret', nested_ok: 'keep' },
        },
      ],
    };

    const candidates = extractExportableParameters(secretRule);
    const boolCand = candidates.find((c) => c.id === 'conditions.0.value');
    expect(boolCand?.type).toBe('boolean');
    expect(boolCand?.currentValue).toBe(true);
    expect(candidates.some((c) => c.id === 'conditions.1.value')).toBe(false);

    const manifest = buildRecipeManifestFromRule({
      rule: secretRule,
      name: 'Safe Export',
      category: 'governance',
      description: 'Redacted manifest',
      selectedParameterIds: ['conditions.0.value'],
    });

    expect(manifest.parameters[0].type).toBe('boolean');
    expect(manifest.parameters[0].default).toBe(true);
    const json = JSON.stringify(manifest);
    expect(json).not.toContain('super-secret-signing-key');
    expect(json).not.toContain('sk-live-secret');
    expect(json).toContain('keep');
  });
});
