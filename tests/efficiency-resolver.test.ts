import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  DEFAULT_EFFICIENCY_STATEMENT_CONFIG,
  buildSparseProjectEfficiencyOverride,
  evaluateSafeFormula,
  mergeEfficiencyConfigs,
  matchesCategoryCriteria,
  calculateStatementMetrics,
  type EfficiencyStatementConfig,
} from '@/lib/services/valueLedgerService';
import {
  buildTenantEfficiencyDefaults,
  getTenantEfficiencyMetricsWithCache,
  resolveEfficiencyConfig,
} from '@/lib/services/valueLedgerServer';
import { EfficiencyStatementSchema } from '@/lib/project-settings-schema';
import { supabaseAdmin } from '@/lib/db';

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
  },
}));

describe('Cascading Efficiency Formula Resolver', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('evaluateSafeFormula', () => {
    it('evaluates basic arithmetic expressions with variables and precedence', () => {
      expect(evaluateSafeFormula('item_count * hours_per_item', { item_count: 5, hours_per_item: 1.5 })).toBe(7.5);
      expect(evaluateSafeFormula('(item_count * hours_per_item) + unit_sum * 0.5', { item_count: 4, hours_per_item: 2, unit_sum: 10 })).toBe(13);
      expect(evaluateSafeFormula('unit_sum / 2', { unit_sum: 9 })).toBe(4.5);
    });

    it('rejects division by zero, unknown variables, and unsafe code', () => {
      expect(evaluateSafeFormula('item_count / 0', { item_count: 5 })).toBeNull();
      expect(evaluateSafeFormula('process.exit(1)', { item_count: 5 })).toBeNull();
      expect(evaluateSafeFormula('unknown_var * 2', { item_count: 5 })).toBeNull();
      expect(evaluateSafeFormula('item_count *', { item_count: 5 })).toBeNull();
    });
  });

  describe('mergeEfficiencyConfigs', () => {
    it('returns standard defaults when completely unconfigured', () => {
      const merged = mergeEfficiencyConfigs(null, null);
      expect(merged.baseline_hourly_rate).toBe(125);
      expect(merged.currency_symbol).toBe('$');
      expect(merged.default_hours_per_unit).toBe(2.0);
      expect(merged.platform_subscription_fee).toBe(0.0);
      expect(merged.categories).toEqual([]);
      expect(merged).toEqual(DEFAULT_EFFICIENCY_STATEMENT_CONFIG);
    });

    it('cascades project overrides over workspace defaults when inherit_workspace_defaults is true or unset', () => {
      const tenantConfig: Partial<EfficiencyStatementConfig> = {
        baseline_hourly_rate: 150,
        currency_symbol: '€',
        work_unit_field: 'complexity',
        default_hours_per_unit: 3.0,
        platform_subscription_fee: 49,
        categories: [
          { id: 'cat-a', label: 'Tenant Category', hours_per_item: 1.2 },
        ],
      };

      const projectConfig: Partial<EfficiencyStatementConfig> = {
        baseline_hourly_rate: 200,
      };

      const merged = mergeEfficiencyConfigs(tenantConfig, projectConfig);
      expect(merged.baseline_hourly_rate).toBe(200);
      expect(merged.currency_symbol).toBe('€');
      expect(merged.work_unit_field).toBe('complexity');
      expect(merged.default_hours_per_unit).toBe(3.0);
      expect(merged.platform_subscription_fee).toBe(49);
      expect(merged.categories).toHaveLength(1);
      expect(merged.categories[0].label).toBe('Tenant Category');
    });

    it('ignores workspace defaults when inherit_workspace_defaults is explicitly false', () => {
      const tenantConfig: Partial<EfficiencyStatementConfig> = {
        baseline_hourly_rate: 180,
        currency_symbol: '£',
        categories: [
          { id: 'cat-tenant', label: 'Tenant Only', hours_per_item: 4 },
        ],
      };

      const projectConfig: Partial<EfficiencyStatementConfig> = {
        inherit_workspace_defaults: false,
        baseline_hourly_rate: 95,
      };

      const merged = mergeEfficiencyConfigs(tenantConfig, projectConfig);
      expect(merged.baseline_hourly_rate).toBe(95);
      expect(merged.currency_symbol).toBe('$');
      expect(merged.categories).toEqual([]);
      expect(merged.inherit_workspace_defaults).toBe(false);
    });
  });

  describe('matchesCategoryCriteria & calculateStatementMetrics', () => {
    it('filters items by item_type, status, and metadata tags including array membership', () => {
      const item = {
        item_type: 'task',
        status: 'complete',
        metadata: { story_points: 5, domain: 'civic', tags: ['ad-removal', 'verified'] },
      };

      expect(matchesCategoryCriteria(item, { item_types: ['TASK'], statuses: ['complete'] })).toBe(true);
      expect(matchesCategoryCriteria(item, { item_types: ['epic'] })).toBe(false);
      expect(matchesCategoryCriteria(item, { metadata_tags: { domain: 'civic' } })).toBe(true);
      expect(matchesCategoryCriteria(item, { metadata_tags: { tags: 'ad-removal' } })).toBe(true);
      expect(matchesCategoryCriteria(item, { metadata_tags: { tags: 'missing' } })).toBe(false);
    });

    it('computes category hours, rate overrides, formulas, and net realized savings accurately', () => {
      const items = [
        { item_type: 'task', status: 'complete', metadata: { story_points: 3, tag: 'audit' } },
        { item_type: 'task', status: 'complete', metadata: { story_points: 5, tag: 'audit' } },
        { item_type: 'bug', status: 'resolved', metadata: { story_points: 2 } },
        { item_type: 'task', status: 'in_progress', metadata: { story_points: 8, tag: 'audit' } },
      ];

      const config: EfficiencyStatementConfig = {
        baseline_hourly_rate: 100,
        currency_symbol: '$',
        work_unit_field: 'story_points',
        default_hours_per_unit: 2.0,
        platform_subscription_fee: 50,
        categories: [
          {
            id: 'audits',
            label: 'Compliance Audits',
            hours_per_item: 1.5,
            hourly_rate_override: 200,
            match: { item_types: ['task'], statuses: ['complete'], metadata_tags: { tag: 'audit' } },
          },
          {
            id: 'bugs',
            label: 'Formula Bug Fixes',
            hours_per_item: 0.5,
            formula: 'unit_sum * 1.25',
            match: { item_types: ['bug'], statuses: ['resolved'] },
          },
        ],
      };

      const result = calculateStatementMetrics(items, config);
      expect(result.categories).toHaveLength(2);

      // Audits: 2 items * 1.5 hrs = 3.0 hrs * $200/hr = $600
      expect(result.categories[0].matched_count).toBe(2);
      expect(result.categories[0].unit_sum).toBe(8);
      expect(result.categories[0].hours_reclaimed).toBe(3);
      expect(result.categories[0].realized_value).toBe(600);

      // Bugs: formula unit_sum (2) * 1.25 = 2.5 hrs * $100/hr = $250
      expect(result.categories[1].matched_count).toBe(1);
      expect(result.categories[1].hours_reclaimed).toBe(2.5);
      expect(result.categories[1].realized_value).toBe(250);
      expect(result.categories[1].formula_used).toBe('unit_sum * 1.25');

      expect(result.total_hours_reclaimed).toBe(5.5);
      expect(result.gross_realized_value).toBe(850);
      expect(result.platform_subscription_fee).toBe(50);
      expect(result.net_realized_savings).toBe(800);
    });
  });

  describe('resolveEfficiencyConfig (server)', () => {
    it('queries tenant and project settings with soft-delete filters and deep merges overrides', async () => {
      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'tenants') {
          return {
            select: () => ({
              eq: () => ({
                is: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: 't-1',
                      slug: 'acme',
                      settings: {
                        efficiency_statement: {
                          baseline_hourly_rate: 140,
                          currency_symbol: '$',
                          work_unit_field: 'story_points',
                          categories: [{ id: 'base', label: 'Base Work', hours_per_item: 2 }],
                        },
                      },
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'projects') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  is: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: 'p-1',
                        slug: 'civic',
                        settings: {
                          efficiency_statement: {
                            inherit_workspace_defaults: true,
                            baseline_hourly_rate: 175,
                          },
                        },
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      });

      const resolved = await resolveEfficiencyConfig('acme', 'civic');
      expect(resolved.baseline_hourly_rate).toBe(175);
      expect(resolved.work_unit_field).toBe('story_points');
      expect(resolved.categories).toHaveLength(1);
      expect(resolved.categories[0].label).toBe('Base Work');
    });

    it('falls back to standard defaults when tenant is not found', async () => {
      (supabaseAdmin.from as any).mockImplementation(() => ({
        select: () => ({
          eq: () => ({
            is: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        }),
      }));

      const resolved = await resolveEfficiencyConfig('missing');
      expect(resolved).toEqual(DEFAULT_EFFICIENCY_STATEMENT_CONFIG);
    });

    it('throws when Supabase returns an error', async () => {
      (supabaseAdmin.from as any).mockImplementation(() => ({
        select: () => ({
          eq: () => ({
            is: () => ({
              maybeSingle: async () => ({ data: null, error: { message: 'db down' } }),
            }),
          }),
        }),
      }));

      await expect(resolveEfficiencyConfig('acme')).rejects.toThrow('db down');
    });
  });

  describe('PR #251 review fixes', () => {
    it('preserves hourly_rate_override of 0 instead of reverting to baseline', () => {
      const merged = mergeEfficiencyConfigs({
        baseline_hourly_rate: 150,
        categories: [
          { id: 'non-billable', label: 'Internal Chore', hours_per_item: 2, hourly_rate_override: 0 },
        ],
      });
      expect(merged.categories[0].hourly_rate_override).toBe(0);

      const calc = calculateStatementMetrics(
        [{ item_type: 'task', status: 'complete' }],
        merged
      );
      expect(calc.categories[0].hourly_rate).toBe(0);
      expect(calc.categories[0].realized_value).toBe(0);
      expect(EfficiencyStatementSchema.safeParse(merged).success).toBe(true);
    });

    it('stores only sparse overridden fields when inherit_workspace_defaults is true', () => {
      const ws = mergeEfficiencyConfigs({
        baseline_hourly_rate: 150,
        currency_symbol: '$',
        work_unit_field: 'story_points',
        default_hours_per_unit: 2,
        platform_subscription_fee: 0,
        categories: [{ id: 'base', label: 'Base', hours_per_item: 1 }],
      });
      const submitted: EfficiencyStatementConfig = {
        ...ws,
        inherit_workspace_defaults: true,
        baseline_hourly_rate: 210,
      };
      const sparse = buildSparseProjectEfficiencyOverride(ws, submitted, submitted);
      expect(sparse).toEqual({
        inherit_workspace_defaults: true,
        baseline_hourly_rate: 210,
      });
    });

    it('preserves legacy settings.efficiency.hourly_rate when efficiency_statement omits it', () => {
      const defaults = buildTenantEfficiencyDefaults({
        settings: { efficiency: { hourly_rate: 195 } },
      });
      expect(defaults.baseline_hourly_rate).toBe(195);
    });

    it('rejects formulas over 256 chars and work_unit_field over 64 chars via Zod', () => {
      const invalid = EfficiencyStatementSchema.safeParse({
        work_unit_field: 'x'.repeat(65),
        categories: [{ id: 'c1', label: 'Too long', hours_per_item: 1, formula: '1+'.repeat(130) + '1' }],
      });
      expect(invalid.success).toBe(false);
    });

    it('applies custom project rules, overrides, currency, and fees in getTenantEfficiencyMetricsWithCache', async () => {
      const nowIso = new Date().toISOString();
      (supabaseAdmin.from as any).mockImplementation((table: string) => {
        if (table === 'tenants') {
          return {
            select: () => ({
              eq: () => ({
                is: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: 't-1',
                      name: 'Acme',
                      slug: 'acme',
                      tier: 'Pro',
                      created_at: '2026-01-01T00:00:00.000Z',
                      settings: {
                        efficiency_statement: {
                          baseline_hourly_rate: 100,
                          currency_symbol: '€',
                          platform_subscription_fee: 25,
                          categories: [
                            {
                              id: 'bugs',
                              label: 'Resolved Bugs',
                              hours_per_item: 2,
                              match: { item_types: ['bug'], statuses: ['resolved'] },
                            },
                          ],
                        },
                      },
                      metadata: {},
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'projects') {
          return {
            select: () => ({
              eq: () => ({
                is: () => ({
                  order: () =>
                    Promise.resolve({
                      data: [
                        {
                          id: 'p-1',
                          slug: 'core',
                          name: 'Core',
                          settings: {
                            efficiency_statement: {
                              inherit_workspace_defaults: true,
                              baseline_hourly_rate: 200,
                            },
                          },
                        },
                      ],
                      error: null,
                    }),
                }),
              }),
            }),
          };
        }
        if (table === 'work_items') {
          return {
            select: () => ({
              eq: () => ({
                is: () => ({
                  order: () =>
                    Promise.resolve({
                      data: [
                        {
                          id: 'w-1',
                          project_id: 'p-1',
                          item_type: 'bug',
                          status: 'resolved',
                          created_at: nowIso,
                          updated_at: nowIso,
                          metadata: { completed_at: nowIso },
                        },
                      ],
                      error: null,
                    }),
                }),
              }),
            }),
          };
        }
        if (table === 'audit_logs') {
          return {
            select: () => ({
              eq: () => ({
                in: () => ({
                  order: () => Promise.resolve({ data: [], error: null }),
                }),
              }),
            }),
          };
        }
        return {
          upsert: async () => ({ error: null }),
        };
      });

      const res = await getTenantEfficiencyMetricsWithCache('acme', {
        period: 'month',
        startDate: nowIso.slice(0, 7) + '-01T00:00:00.000Z',
        endDate: nowIso,
      });

      expect(res.payload).not.toBeNull();
      expect(res.payload!.itemizedYields).toHaveLength(1);
      expect(res.payload!.itemizedYields[0].frictionPoint).toBe('Resolved Bugs');
      expect(res.payload!.itemizedYields[0].hoursReclaimed).toBe(2);
      expect(res.payload!.itemizedYields[0].ratePerHour).toBe(200);
      expect(res.payload!.kpis.grossRealizedValue).toBe(400);
      expect(res.payload!.kpis.platformSubscriptionFee).toBe(25);
      expect(res.payload!.kpis.netRealizedSavings).toBe(375);
      expect(res.payload!.kpis.currencySymbol).toBe('€');
    });
  });
});
