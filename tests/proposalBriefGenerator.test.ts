import { describe, it, expect } from 'vitest';
import { generateProposalBrief } from '@/lib/services/proposalBriefGenerator';
import { matchArchetype } from '@/lib/services/archetypeMatcher';
import { computeAnnualLaborRecovery, discoverySubmissionSchema } from '@/lib/discovery-schema';

const input = {
  companyName: 'Acme',
  domain: 'acme.example.com',
  industry: 'manufacturing' as const,
  coreStack: ['legacy_erp_as400' as const, 'quickbooks_xero' as const],
  primaryPainPoint: 'manual_reentry' as const,
  wastedHoursPerWeek: 20,
  hostingPreference: 'managed_cloud' as const,
  engagementTarget: 'diagnostic_audit' as const,
};

describe('discovery', () => {
  it('computes annual labor recovery', () => {
    expect(computeAnnualLaborRecovery(20)).toBe(20 * 52 * 35);
  });

  it('rejects invalid submissions', () => {
    expect(discoverySubmissionSchema.safeParse({ ...input, domain: 'nope' }).success).toBe(false);
    expect(discoverySubmissionSchema.safeParse({ ...input, coreStack: [] }).success).toBe(false);
    expect(discoverySubmissionSchema.safeParse({ ...input, wastedHoursPerWeek: 2 }).success).toBe(false);
    expect(discoverySubmissionSchema.safeParse(input).success).toBe(true);
  });

  it('generates the brief sections and video script', () => {
    const b = generateProposalBrief(input, matchArchetype(input));
    for (const h of [
      '## Executive Summary',
      '## Technical Debt Diagnosis',
      '## Proposed Solution Architecture',
      '## Projected Operational ROI',
      '## Engagement Roadmap',
    ]) {
      expect(b.markdown).toContain(h);
    }
    expect(b.markdown).toContain('$36,400');
    expect(b.videoScript).toContain('0:00 - 0:30');
    expect(b.videoScript).toContain('2:40 - 3:00');
  });
});
