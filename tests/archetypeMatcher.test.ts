import { describe, it, expect } from 'vitest';
import { matchArchetype } from '@/lib/services/archetypeMatcher';
import type { DiscoverySubmission } from '@/lib/discovery-schema';

const base: DiscoverySubmission = {
  companyName: 'Acme',
  domain: 'acme.example.com',
  industry: 'manufacturing',
  coreStack: ['sheets_excel'],
  primaryPainPoint: 'manual_reentry',
  wastedHoursPerWeek: 20,
  hostingPreference: 'managed_cloud',
  engagementTarget: 'diagnostic_audit',
};

describe('matchArchetype', () => {
  it('maps AS400/QuickBooks re-entry friction to the ERP-CRM bridge', () => {
    const a = matchArchetype({ ...base, coreStack: ['legacy_erp_as400', 'quickbooks_xero'] });
    expect(a.archetype).toBe('ARCHETYPE_ERP_CRM_BRIDGE');
    expect(a.template.map((t) => t.external_ref_id)).toContain('EVENTS');
    expect(a.settings.ledger_mode).toBe('audited_production');
  });

  it('maps spreadsheet bottlenecks to spreadsheet migration', () => {
    const a = matchArchetype({ ...base, primaryPainPoint: 'spreadsheet_bottleneck' });
    expect(a.archetype).toBe('ARCHETYPE_SPREADSHEET_MIGRATION');
  });

  it('maps logistics inventory desync to field ops telemetry', () => {
    const a = matchArchetype({
      ...base,
      industry: 'logistics',
      coreStack: ['custom_sql'],
      primaryPainPoint: 'inventory_desync',
    });
    expect(a.archetype).toBe('ARCHETYPE_FIELD_OPS_TELEMETRY');
  });

  it('maps hours visibility on software teams to the dev platform', () => {
    const a = matchArchetype({
      ...base,
      industry: 'software_hardware',
      coreStack: ['custom_sql'],
      primaryPainPoint: 'hours_visibility',
    });
    expect(a.archetype).toBe('ARCHETYPE_SOVEREIGN_DEV_PLATFORM');
  });

  it('is deterministic and exposes an expandTemplate-shaped payload', () => {
    const input = { ...base, coreStack: ['legacy_erp_as400' as const] };
    const a = matchArchetype(input);
    expect(matchArchetype(input)).toEqual(a);
    expect(a.hydration.template).toBe(a.template);
    expect(a.template.every((t) => t.title && t.item_type === 'task')).toBe(true);
    expect(a.settings.statuses[0].id).toBe('not_started');
  });
});
