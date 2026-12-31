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

  it('accepts Unicode and Punycode domains and normalizes to ASCII', () => {
    const uni = discoverySubmissionSchema.safeParse({ ...input, domain: 'müller.de' });
    const puny = discoverySubmissionSchema.safeParse({ ...input, domain: 'xn--mller-kva.de' });
    expect(uni.success && uni.data.domain).toBe('xn--mller-kva.de');
    expect(puny.success && puny.data.domain).toBe('xn--mller-kva.de');
    expect(discoverySubmissionSchema.safeParse({ ...input, domain: 'https://acme.com/x' }).success).toBe(false);
  });

  it('keeps the diagnostic audit to two weeks with no build milestones', () => {
    const b = generateProposalBrief(input, matchArchetype(input));
    expect(b.markdown).toContain('2-week diagnostic audit');
    expect(b.markdown).not.toContain('Week 4');
    expect(b.markdown).not.toContain('Weeks 2-3');
    const sprint = generateProposalBrief({ ...input, engagementTarget: 'advisory' }, matchArchetype(input));
    expect(sprint.markdown).toContain('Week 4');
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
