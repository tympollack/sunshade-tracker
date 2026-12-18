import { describe, it, expect } from 'vitest';
import {
  computeEfficiencyMetrics,
  formatEfficiencyStatementCSV,
  formatEfficiencyStatementJSON,
  ECOSYSTEM_NOTE,
} from '@/lib/services/valueLedgerService';

describe('Value Realization Ledger Service', () => {
  it('computes efficiency metrics correctly for standard active workspace', () => {
    // 10 completed items, 2 active projects, $125/hr baseline
    // Hierarchy: 2 * 2.0 = 4.0 hrs ($500.00)
    // Triage: 10 * 0.05 = 0.5 hrs ($62.50)
    // Autonomous: 10 * 0.20 = 2.0 hrs ($250.00)
    // Total Hours = 4.0 + 0.5 + 2.0 = 6.5 hrs
    // Gross Realized Value = 6.5 * 125 = $812.50
    // Subscription Fee = $0.00
    // Net Savings = $812.50
    const res = computeEfficiencyMetrics({
      tenantSlug: 'acme-corp',
      tenantName: 'Acme Corporation',
      tier: 'Pro',
      completedItemsCount: 10,
      activeProjectsCount: 2,
      totalItemsCount: 25,
    });

    expect(res.tenant.slug).toBe('acme-corp');
    expect(res.tenant.name).toBe('Acme Corporation');
    expect(res.kpis.completedItemsCount).toBe(10);
    expect(res.kpis.activeProjectsCount).toBe(2);
    expect(res.kpis.totalItemsCount).toBe(25);
    expect(res.kpis.totalHoursReclaimed).toBe(6.5);
    expect(res.kpis.hourlyRate).toBe(125);
    expect(res.kpis.velocityFactor).toBe('+18%');
    expect(res.kpis.grossRealizedValue).toBe(812.5);
    expect(res.kpis.platformSubscriptionFee).toBe(0.0);
    expect(res.kpis.netRealizedSavings).toBe(812.5);
    expect(res.ecosystemNote).toBe(ECOSYSTEM_NOTE);

    expect(res.itemizedYields).toHaveLength(3);
    const [hierarchy, triage, autonomous] = res.itemizedYields;

    expect(hierarchy.id).toBe('hierarchical-status-rollup');
    expect(hierarchy.hoursReclaimed).toBe(4.0);
    expect(hierarchy.realizedValue).toBe(500.0);

    expect(triage.id).toBe('backlog-triage-state-sync');
    expect(triage.hoursReclaimed).toBe(0.5);
    expect(triage.realizedValue).toBe(62.5);

    expect(autonomous.id).toBe('autonomous-review-dev-cycles');
    expect(autonomous.hoursReclaimed).toBe(2.0);
    expect(autonomous.realizedValue).toBe(250.0);
  });

  it('handles edge case: zero projects and zero completed items without NaN or errors', () => {
    const res = computeEfficiencyMetrics({
      tenantSlug: 'empty-workspace',
      completedItemsCount: 0,
      activeProjectsCount: 0,
      totalItemsCount: 0,
    });

    expect(res.kpis.completedItemsCount).toBe(0);
    expect(res.kpis.activeProjectsCount).toBe(0);
    expect(res.kpis.totalHoursReclaimed).toBe(0);
    expect(res.kpis.grossRealizedValue).toBe(0);
    expect(res.kpis.platformSubscriptionFee).toBe(0.0);
    expect(res.kpis.netRealizedSavings).toBe(0);

    expect(res.itemizedYields[0].hoursReclaimed).toBe(0);
    expect(res.itemizedYields[1].hoursReclaimed).toBe(0);
    expect(res.itemizedYields[2].hoursReclaimed).toBe(0);
  });

  it('handles edge case: uncompleted backlogs only (0 completed, 50 total, 3 active projects)', () => {
    // 3 projects * 2.0 hrs = 6.0 hrs
    // 0 completed items * 0.25 hrs = 0 hrs
    // Total Hours = 6.0 hrs
    // Gross Value = 6.0 * 125 = $750.00
    const res = computeEfficiencyMetrics({
      tenantSlug: 'backlog-heavy',
      completedItemsCount: 0,
      activeProjectsCount: 3,
      totalItemsCount: 50,
    });

    expect(res.kpis.completedItemsCount).toBe(0);
    expect(res.kpis.activeProjectsCount).toBe(3);
    expect(res.kpis.totalItemsCount).toBe(50);
    expect(res.kpis.totalHoursReclaimed).toBe(6.0);
    expect(res.kpis.grossRealizedValue).toBe(750.0);
    expect(res.kpis.netRealizedSavings).toBe(750.0);
  });

  it('handles custom hourly rate and velocity factor overrides', () => {
    const res = computeEfficiencyMetrics({
      tenantSlug: 'enterprise-client',
      completedItemsCount: 20,
      activeProjectsCount: 5,
      totalItemsCount: 40,
      hourlyRate: 150,
      velocityFactor: '+25%',
    });

    // Hierarchy: 5 * 2.0 = 10 hrs
    // Triage + Autonomous: 20 * 0.25 = 5.0 hrs
    // Total: 15.0 hrs
    // Value: 15 * 150 = $2,250.00
    expect(res.kpis.totalHoursReclaimed).toBe(15.0);
    expect(res.kpis.hourlyRate).toBe(150);
    expect(res.kpis.velocityFactor).toBe('+25%');
    expect(res.kpis.grossRealizedValue).toBe(2250.0);
    expect(res.kpis.platformSubscriptionFee).toBe(0.0);
  });

  it('formats CSV output accurately conforming to RFC-4180 rules including carriage returns', () => {
    const res = computeEfficiencyMetrics({
      tenantSlug: 'test-slug',
      tenantName: 'Test, Inc.\r\nSpecial Division',
      completedItemsCount: 4,
      activeProjectsCount: 1,
      totalItemsCount: 10,
    });

    const csv = formatEfficiencyStatementCSV(res);
    expect(csv).toContain('"Test, Inc.\r\nSpecial Division"');
    expect(csv).toContain('Operational Yield & Efficiency Statement');
    expect(csv).toContain('Hierarchical Status Rollup');
    expect(csv).toContain('Platform Subscription Fee,$0.00');
    expect(csv).toContain('Net Realized Savings');
  });

  it('computes velocity factor dynamically based on completed count when not explicitly provided', () => {
    // 0 completed items -> 0%
    const zeroRes = computeEfficiencyMetrics({
      tenantSlug: 'zero-slug',
      completedItemsCount: 0,
      activeProjectsCount: 2,
      totalItemsCount: 10,
    });
    expect(zeroRes.kpis.velocityFactor).toBe('0%');

    // 20 completed items -> +18% (8 + 10)
    const twentyRes = computeEfficiencyMetrics({
      tenantSlug: 'active-slug',
      completedItemsCount: 20,
      activeProjectsCount: 2,
      totalItemsCount: 30,
    });
    expect(twentyRes.kpis.velocityFactor).toBe('+18%');
  });

  it('formats JSON output cleanly', () => {
    const res = computeEfficiencyMetrics({
      tenantSlug: 'test-json',
      completedItemsCount: 2,
      activeProjectsCount: 1,
      totalItemsCount: 5,
    });

    const jsonStr = formatEfficiencyStatementJSON(res);
    const parsed = JSON.parse(jsonStr);
    expect(parsed.tenant.slug).toBe('test-json');
    expect(parsed.kpis.totalHoursReclaimed).toBe(2.5);
  });

  it('scales hierarchical status rollup yield by duration in months for multi-month periods', () => {
    // 1 active project, 0 completed items
    // monthly: 1 project * 2.0 * 1 = 2.0 hrs ($250.00)
    // quarter (3 months): 1 project * 2.0 * 3 = 6.0 hrs ($750.00)
    // annual (12 months): 1 project * 2.0 * 12 = 24.0 hrs ($3,000.00)
    const quarterRes = computeEfficiencyMetrics({
      tenantSlug: 'quarter-client',
      completedItemsCount: 0,
      activeProjectsCount: 1,
      totalItemsCount: 10,
      periodMultiplier: 3,
    });
    expect(quarterRes.kpis.totalHoursReclaimed).toBe(6.0);
    expect(quarterRes.kpis.grossRealizedValue).toBe(750.0);
    expect(quarterRes.itemizedYields[0].hoursReclaimed).toBe(6.0);
    expect(quarterRes.itemizedYields[0].realizedValue).toBe(750.0);

    const annualRes = computeEfficiencyMetrics({
      tenantSlug: 'annual-client',
      completedItemsCount: 0,
      activeProjectsCount: 1,
      totalItemsCount: 10,
      periodMultiplier: 12,
    });
    expect(annualRes.kpis.totalHoursReclaimed).toBe(24.0);
    expect(annualRes.kpis.grossRealizedValue).toBe(3000.0);
    expect(annualRes.itemizedYields[0].hoursReclaimed).toBe(24.0);
    expect(annualRes.itemizedYields[0].realizedValue).toBe(3000.0);
  });

  it('scales hierarchical status rollup accurately based on active projectMonths rather than blind full-period scaling', () => {
    // 2 active projects in an annual statement (12 months), but project 1 only had 1 active month,
    // and project 2 only had 2 active months -> projectMonths = 3
    const res = computeEfficiencyMetrics({
      tenantSlug: 'brief-activity-client',
      completedItemsCount: 0,
      activeProjectsCount: 2,
      totalItemsCount: 5,
      periodMultiplier: 12,
      projectMonths: 3,
    });

    // 3 project-months * 2.0 hrs = 6.0 hrs ($750.00)
    // (Instead of 2 projects * 12 mos * 2.0 hrs = 48.0 hrs)
    expect(res.kpis.activeProjectsCount).toBe(2);
    expect(res.kpis.totalHoursReclaimed).toBe(6.0);
    expect(res.kpis.grossRealizedValue).toBe(750.0);
    expect(res.itemizedYields[0].hoursReclaimed).toBe(6.0);
    expect(res.itemizedYields[0].realizedValue).toBe(750.0);
    expect(res.itemizedYields[0].metric).toBe('2 active projects (3 proj-mo)');
  });

  describe('Anti-Chore Farming and Verified Efficiency Yield Filter', () => {
    it('strictly excludes personal_organizer items, yielding 0.0 hrs and $0.00 for 100 completed chores', () => {
      const personalItems = Array.from({ length: 100 }, (_, i) => ({
        id: `personal-chore-${i}`,
        project_id: 'proj-personal-organizer',
        project_ledger_mode: 'personal_organizer' as const,
        status: 'complete',
        metadata: {
          title: `Chore ${i}`,
        },
      }));

      const res = computeEfficiencyMetrics({
        tenantSlug: 'personal-user',
        items: personalItems,
      });

      expect(res.kpis.completedItemsCount).toBe(0);
      expect(res.kpis.totalHoursReclaimed).toBe(0);
      expect(res.kpis.grossRealizedValue).toBe(0);
      expect(res.kpis.netRealizedSavings).toBe(0);
      expect(res.kpis.activeProjectsCount).toBe(0);
      expect(res.kpis.breakdown?.personalExcludedCount).toBe(100);
      expect(res.kpis.breakdown?.verifiedArtifactCount).toBe(0);
      expect(res.kpis.breakdown?.unverifiedExcludedCount).toBe(0);
      expect(res.kpis.breakdown?.totalConsideredCount).toBe(100);
    });

    it('awards Autonomous Review (0.20 hrs) only to items with verified artifact proofs', () => {
      const mixedItems = [
        // 1 item with commit_sha
        {
          id: 'item-commit',
          project_id: 'proj-prod',
          project_ledger_mode: 'audited_production' as const,
          status: 'complete',
          metadata: { commit_sha: 'a1b2c3d4e5f6' },
        },
        // 1 item with pr_url
        {
          id: 'item-pr',
          project_id: 'proj-prod',
          project_ledger_mode: 'audited_production' as const,
          status: 'complete',
          metadata: { pr_url: 'https://github.com/org/repo/pull/42' },
        },
        // 1 item with zkp_attestation_id
        {
          id: 'item-zkp',
          project_id: 'proj-prod',
          project_ledger_mode: 'standard_workspace' as const,
          status: 'complete',
          metadata: { zkp_attestation_id: 'zkp_987654321' },
        },
        // 1 item with ai_usage_logs
        {
          id: 'item-ai',
          project_id: 'proj-prod',
          project_ledger_mode: 'standard_workspace' as const,
          status: 'complete',
          metadata: { ai_usage_logs: [{ run_id: 'run-1', tokens: 1500 }] },
        },
        // 2 items WITHOUT artifact proof (e.g., manual checkmark without artifacts)
        {
          id: 'item-unverified-1',
          project_id: 'proj-prod',
          project_ledger_mode: 'standard_workspace' as const,
          status: 'complete',
          metadata: { notes: 'manual task done' },
        },
        {
          id: 'item-unverified-2',
          project_id: 'proj-prod',
          project_ledger_mode: 'standard_workspace' as const,
          status: 'complete',
          metadata: {},
        },
      ];

      const res = computeEfficiencyMetrics({
        tenantSlug: 'acme-corp',
        items: mixedItems,
      });

      // 6 completed commercial items:
      // Triage: 6 * 0.05 = 0.30 hrs
      // Autonomous Review: only 4 verified items * 0.20 = 0.80 hrs
      // Proj-prod has 4 verified items (>= 3), so activeProjectsCount = 1 -> Hierarchy: 1 * 2.0 = 2.0 hrs
      // Total Hours = 2.0 + 0.30 + 0.80 = 3.10 hrs
      expect(res.kpis.completedItemsCount).toBe(6);
      expect(res.kpis.breakdown?.verifiedArtifactCount).toBe(4);
      expect(res.kpis.breakdown?.unverifiedExcludedCount).toBe(2);
      expect(res.kpis.breakdown?.personalExcludedCount).toBe(0);

      const [hierarchy, triage, autonomous] = res.itemizedYields;
      expect(triage.hoursReclaimed).toBe(0.3);
      expect(autonomous.hoursReclaimed).toBe(0.8);
      expect(hierarchy.hoursReclaimed).toBe(2.0);
      expect(res.kpis.totalHoursReclaimed).toBe(3.1);
    });

    it('requires at least 3 verified completed items per non-personal project to unlock Hierarchical Status Rollup', () => {
      // Project A has only 2 verified completions (< 3)
      // Project B has 3 verified completions (>= 3)
      const items = [
        {
          id: 'item-a1',
          project_id: 'proj-a',
          project_ledger_mode: 'standard_workspace' as const,
          status: 'complete',
          metadata: { commit_sha: 'sha-a1b2c3d' },
        },
        {
          id: 'item-a2',
          project_id: 'proj-a',
          project_ledger_mode: 'standard_workspace' as const,
          status: 'complete',
          metadata: { commit_sha: 'sha-a2b2c3d' },
        },
        {
          id: 'item-b1',
          project_id: 'proj-b',
          project_ledger_mode: 'audited_production' as const,
          status: 'complete',
          metadata: { pr_url: 'https://github.com/org/repo/pull/1' },
        },
        {
          id: 'item-b2',
          project_id: 'proj-b',
          project_ledger_mode: 'audited_production' as const,
          status: 'complete',
          metadata: { pr_url: 'https://github.com/org/repo/pull/2' },
        },
        {
          id: 'item-b3',
          project_id: 'proj-b',
          project_ledger_mode: 'audited_production' as const,
          status: 'complete',
          metadata: { pr_url: 'https://github.com/org/repo/pull/3' },
        },
      ];

      const res = computeEfficiencyMetrics({
        tenantSlug: 'acme-corp',
        items,
      });

      // Only Project B qualifies (activeProjectsCount = 1)
      expect(res.kpis.activeProjectsCount).toBe(1);
      const [hierarchy] = res.itemizedYields;
      expect(hierarchy.hoursReclaimed).toBe(2.0);
      expect(hierarchy.metric).toBe('1 active project (1 proj-mo)');
    });

    it('verifies array-only artifact records (commit_hashes and pr_urls arrays)', () => {
      const items = [
        {
          id: 'item-arr-1',
          project_id: 'proj-1',
          project_ledger_mode: 'standard_workspace' as const,
          status: 'done',
          metadata: { pr_urls: ['https://github.com/acme/app/pull/7'] },
        },
        {
          id: 'item-arr-2',
          project_id: 'proj-1',
          project_ledger_mode: 'standard_workspace' as const,
          status: 'completed',
          metadata: { commit_hashes: ['0123456789abcdef0123456789abcdef01234567'] },
        },
      ];

      const res = computeEfficiencyMetrics({
        tenantSlug: 'acme-corp',
        items,
      });

      expect(res.kpis.completedItemsCount).toBe(2);
      expect(res.kpis.breakdown?.verifiedArtifactCount).toBe(2);
      expect(res.kpis.breakdown?.unverifiedExcludedCount).toBe(0);
      expect(res.itemizedYields[2].hoursReclaimed).toBe(0.4); // 2 * 0.20 hrs
    });

    it('rejects fabricated or malformed artifact metadata', () => {
      const fakeItems = [
        {
          id: 'fake-1',
          project_id: 'proj-1',
          project_ledger_mode: 'standard_workspace' as const,
          status: 'complete',
          metadata: { commit_sha: 'yes' }, // Too short / non-hex
        },
        {
          id: 'fake-2',
          project_id: 'proj-1',
          project_ledger_mode: 'standard_workspace' as const,
          status: 'complete',
          metadata: { pr_url: 'http://example.com' }, // Not a pull request URL
        },
        {
          id: 'fake-3',
          project_id: 'proj-1',
          project_ledger_mode: 'standard_workspace' as const,
          status: 'complete',
          metadata: { has_ai_logs: true }, // Boolean shortcut without telemetry objects
        },
        {
          id: 'fake-4',
          project_id: 'proj-1',
          project_ledger_mode: 'standard_workspace' as const,
          status: 'complete',
          metadata: { zkp_attestation_id: 'true' }, // Invalid reserved token
        },
      ];

      const res = computeEfficiencyMetrics({
        tenantSlug: 'acme-corp',
        items: fakeItems,
      });

      expect(res.kpis.completedItemsCount).toBe(4);
      expect(res.kpis.breakdown?.verifiedArtifactCount).toBe(0);
      expect(res.kpis.breakdown?.unverifiedExcludedCount).toBe(4);
      expect(res.itemizedYields[2].hoursReclaimed).toBe(0); // 0 autonomous hours
    });

    it('returns zero hierarchy hours when only personal items exist, even if projectMonths is provided', () => {
      const res = computeEfficiencyMetrics({
        tenantSlug: 'demo',
        items: [
          {
            id: '1',
            project_id: 'p',
            status: 'complete',
            project_ledger_mode: 'personal_organizer' as const,
          },
        ],
        projectMonths: 1,
      });

      expect(res.kpis.activeProjectsCount).toBe(0);
      expect(res.kpis.totalHoursReclaimed).toBe(0);
      expect(res.itemizedYields[0].hoursReclaimed).toBe(0);
      expect(res.itemizedYields[0].realizedValue).toBe(0);
    });

    it('derives monthly periodLabel from startDate in UTC rather than current wall-clock month', () => {
      const res = computeEfficiencyMetrics({
        tenantSlug: 'acme-corp',
        completedItemsCount: 2,
        activeProjectsCount: 1,
        totalItemsCount: 4,
        startDate: '2026-02-01T00:00:00.000Z',
        endDate: '2026-02-28T23:59:59.999Z',
      });

      expect(res.dateRange.periodLabel).toBe('Feb 2026 Statement');
    });
  });
});
