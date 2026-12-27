import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  computeVotaryStanceDistribution,
  formatLockboxCountdown,
  resolveVotaryLinkage,
  type VotaryStanceSummary,
} from '@/lib/services/votaryService';
import { VotarySentimentCard } from '@/components/votary/VotarySentimentCard';

describe('Votary Sentiment Service & Card', () => {
  it('resolves explicit votary_poll_id, Valerie ecosystem webhook poll_id, and patchwork_port_id', () => {
    expect(resolveVotaryLinkage({ votary_poll_id: 'abc' })).toEqual({
      pollId: 'abc',
      patchworkPortId: null,
    });
    expect(resolveVotaryLinkage({ ecosystem_source: 'valerie', poll_id: '884' })).toEqual({
      pollId: '884',
      patchworkPortId: null,
    });
    expect(resolveVotaryLinkage({ ecosystem_source: 'patchwork', poll_id: '999' })).toEqual({
      pollId: null,
      patchworkPortId: null,
    });
    expect(resolveVotaryLinkage({ patchwork_port_id: 'port-42' })).toEqual({
      pollId: null,
      patchworkPortId: 'port-42',
    });
  });

  it('computes bivariate stance distribution and sampling margin of error accurately', () => {
    const past = '2026-01-01T00:00:00.000Z';
    const responses = [
      { likert_score: 2, confidence_score: 90, locked_until: past },
      { likert_score: 1, confidence_score: 80, locked_until: past },
      { likert_score: 2, confidence_score: 85, locked_until: past },
      { likert_score: 2, confidence_score: 75, locked_until: past },
      { likert_score: 2, confidence_score: 95, locked_until: past },
      { likert_score: 2, confidence_score: 90, locked_until: past },
      { likert_score: 2, confidence_score: 88, locked_until: past },
      { likert_score: -2, confidence_score: 90, locked_until: past },
      { likert_score: 0, confidence_score: 60, locked_until: past },
      { likert_score: 1, confidence_score: 20, locked_until: past },
    ];

    const dist = computeVotaryStanceDistribution(responses, new Date('2026-02-01T00:00:00.000Z').getTime());
    expect(dist.isLocked).toBe(false);
    expect(dist.sampleCount).toBe(10);
    expect(dist.bedrockSupportPct).toBe(70);
    expect(dist.bedrockDissentPct).toBe(10);
    expect(dist.equilibriumPct).toBe(10);
    expect(dist.skepticismPct).toBe(10);
    expect(dist.supermajorityReached).toBe(true);
    expect(dist.marginOfErrorPct).toBeCloseTo(31.0, 1);
  });

  it('tests supermajority threshold using unrounded ratios (142/203 = 69.95% must NOT pass)', () => {
    const past = '2026-01-01T00:00:00.000Z';
    const responses = [
      ...Array.from({ length: 142 }, () => ({ likert_score: 2, confidence_score: 90, locked_until: past })),
      ...Array.from({ length: 61 }, () => ({ likert_score: -2, confidence_score: 90, locked_until: past })),
    ];

    const dist = computeVotaryStanceDistribution(responses, new Date('2026-02-01T00:00:00.000Z').getTime());
    expect(dist.bedrockSupportPct).toBe(70.0);
    expect(dist.supermajorityReached).toBe(false);

    const decreeBelow = computeVotaryStanceDistribution(responses, new Date('2026-02-01T00:00:00.000Z').getTime(), 0.6995);
    expect(decreeBelow.supermajorityReached).toBe(false);
  });

  it('withholds stance percentages during active 24-hour blind commit lockbox', () => {
    const nowMs = new Date('2026-12-27T00:00:00.000Z').getTime();
    const future = new Date(nowMs + 5 * 3600 * 1000).toISOString();
    const dist = computeVotaryStanceDistribution(
      [{ likert_score: 2, confidence_score: 95, locked_until: future }],
      nowMs
    );

    expect(dist.isLocked).toBe(true);
    expect(dist.bedrockSupportPct).toBe(0);
    expect(dist.supermajorityReached).toBe(false);
    expect(formatLockboxCountdown(future, nowMs)).toBe('05:00:00');
  });

  it('renders decree PDF button when supermajority consensus is reached', () => {
    const summary: VotaryStanceSummary = {
      pollId: 'poll-1',
      questionText: 'Should excessive luminance billboards be removed?',
      auditStatus: 'DELIBERATING',
      patchworkPortId: 'port-42',
      sampleCount: 300,
      isLocked: false,
      lockboxExpiresAt: null,
      bedrockSupportPct: 74.5,
      bedrockDissentPct: 10.5,
      equilibriumPct: 10.0,
      skepticismPct: 5.0,
      consensusSharePct: 74.5,
      marginOfErrorPct: 5.7,
      supermajorityReached: true,
      decree: {
        id: 'decree-1',
        title: 'Decree on Luminance',
        status: 'SEALED',
        consensusSharePct: 74.5,
        verifiedCitizenCount: 300,
        merkleRootHash: 'abc123',
        downloadUrl: 'https://valerie.sunshade.icu/decrees/decree-1/pdf',
      },
      hasCastStance: false,
      isAuthenticated: false,
      castStanceUrl: 'https://valerie.sunshade.icu/polls/poll-1',
    };

    render(<VotarySentimentCard initialSummary={summary} />);
    expect(screen.getByTestId('votary-bedrock-support').textContent).toBe('74.5%');
    expect(screen.getByTestId('votary-sampling-moe').textContent).toContain('Est. Sampling MoE ±5.7%');
    expect(screen.getByTestId('votary-download-decree-btn')).toBeInTheDocument();
    expect(screen.getByTestId('votary-cast-stance-link')).toBeInTheDocument();
  });

  it('renders blind commit lockbox countdown when lockbox is active', () => {
    const future = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const summary: VotaryStanceSummary = {
      pollId: 'poll-2',
      questionText: 'Pending blind commit poll',
      auditStatus: 'REPORTED',
      patchworkPortId: null,
      sampleCount: 12,
      isLocked: true,
      lockboxExpiresAt: future,
      bedrockSupportPct: 0,
      bedrockDissentPct: 0,
      equilibriumPct: 0,
      skepticismPct: 0,
      consensusSharePct: 0,
      marginOfErrorPct: 28.3,
      supermajorityReached: false,
      decree: null,
      hasCastStance: true,
      isAuthenticated: true,
      castStanceUrl: 'https://valerie.sunshade.icu/polls/poll-2',
    };

    render(<VotarySentimentCard initialSummary={summary} />);
    expect(screen.getByTestId('votary-lockbox-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('votary-download-decree-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('votary-cast-stance-link')).not.toBeInTheDocument();
  });
});
