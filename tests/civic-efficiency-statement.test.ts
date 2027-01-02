import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  calculateCivicDividendStatement,
  CIVIC_BASELINE_HOURLY_RATE,
  CIVIC_HOURS_PER_PORTED_AUDIT,
  CIVIC_HOURS_PER_REMEDIATED_AD,
  CIVIC_HOURS_PER_ZONING_DECREE,
  generateCivicStatementCsv,
} from '@/lib/services/civicEfficiencyService';

const { notFoundMock, fromMock } = vi.hoisted(() => ({
  notFoundMock: vi.fn(() => {
    const err = new Error('NEXT_NOT_FOUND');
    (err as Error & { digest: string }).digest = 'NEXT_HTTP_ERROR_FALLBACK;404';
    throw err;
  }),
  fromMock: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  notFound: notFoundMock,
}));

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: fromMock,
  },
}));

import PublicCivicEfficiencyPage from '@/app/(public)/public/[tenantSlug]/efficiency/page';

describe('civicEfficiencyService & PublicCivicEfficiencyPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('computes the exact Civic Dividend formula and excludes private items', () => {
    const statement = calculateCivicDividendStatement({
      tenantSlug: 'city-demo',
      tenantName: 'City Demo',
      generatedAt: '2027-01-02T00:00:00.000Z',
      rows: [
        {
          id: '1',
          external_ref_id: 'AD-1',
          title: 'Billboard Remediation 1',
          metadata: { civic_category: 'remediated_ad' },
          status: 'complete',
          updated_at: '2027-01-01T00:00:00.000Z',
        },
        {
          id: '2',
          external_ref_id: 'AD-2',
          title: 'Billboard Remediation 2',
          metadata: { civic_category: 'remediated_ad' },
          status: 'complete',
          updated_at: '2027-01-01T00:00:00.000Z',
        },
        {
          id: '3',
          external_ref_id: 'DEC-1',
          title: 'Zoning Variance Decree',
          metadata: { civic_category: 'zoning_decree' },
          status: 'complete',
          updated_at: '2027-01-01T00:00:00.000Z',
        },
        {
          id: '4',
          external_ref_id: 'AUD-1',
          title: 'Ported Signage Audit',
          item_type: 'ported_audit',
          status: 'in_progress',
          updated_at: '2027-01-01T00:00:00.000Z',
        },
        {
          id: '5',
          external_ref_id: 'PRIV-1',
          title: 'Private Draft',
          metadata: { civic_category: 'remediated_ad', visibility: 'private' },
          status: 'complete',
        },
      ],
    });

    const expectedHours =
      2 * CIVIC_HOURS_PER_REMEDIATED_AD +
      1 * CIVIC_HOURS_PER_ZONING_DECREE +
      1 * CIVIC_HOURS_PER_PORTED_AUDIT;
    expect(expectedHours).toBe(12.5);
    expect(statement.remediated_ads_count).toBe(2);
    expect(statement.zoning_decrees_count).toBe(1);
    expect(statement.active_ported_audits_count).toBe(1);
    expect(statement.total_hours_reclaimed).toBe(12.5);
    expect(statement.gross_realized_civic_value).toBe(12.5 * CIVIC_BASELINE_HOURLY_RATE);
    expect(statement.community_subscription_fee).toBe(0);
    expect(statement.net_realized_dividend).toBe(1562.5);
    expect(statement.items).toHaveLength(4);
  });

  it('renders clean empty state totals when zero civic items exist', () => {
    const empty = calculateCivicDividendStatement({
      tenantSlug: 'empty-city',
      tenantName: 'Empty City',
      generatedAt: '2027-01-02T00:00:00.000Z',
      rows: [],
    });
    expect(empty.total_hours_reclaimed).toBe(0);
    expect(empty.gross_realized_civic_value).toBe(0);
    expect(empty.items).toEqual([]);
  });

  it('generates RFC-4180 CSV neutralizing spreadsheet formula injection', () => {
    const statement = calculateCivicDividendStatement({
      tenantSlug: 'csv-city',
      tenantName: 'CSV City',
      generatedAt: '2027-01-02T00:00:00.000Z',
      rows: [
        {
          id: '1',
          external_ref_id: 'AD-1',
          title: '=HYPERLINK("http://evil.example")',
          metadata: { civic_category: 'remediated_ad' },
          status: 'complete',
          updated_at: '2027-01-01T00:00:00.000Z',
        },
      ],
    });
    const csv = generateCivicStatementCsv(statement);
    expect(csv).toContain("'=HYPERLINK(");
    expect(csv).toContain('TOTAL,Gross Realized Civic Value ($0.00 Community Fee)');
    expect(csv).toContain('562.50');
  });

  it('returns 404 when tenant is private and has no public projects', async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        const c: Record<string, unknown> = {};
        c.select = vi.fn(() => c);
        c.eq = vi.fn(() => c);
        c.is = vi.fn(() => c);
        c.maybeSingle = vi.fn(async () => ({
          data: { id: 't1', slug: 'secret', name: 'Secret', tier: 'standard', metadata: {} },
          error: null,
        }));
        return c;
      }
      const c: Record<string, unknown> = {};
      c.select = vi.fn(() => c);
      c.eq = vi.fn(() => c);
      c.is = vi.fn(async () => ({
        data: [{ id: 'p1', name: 'Private', settings: { is_public: false } }],
        error: null,
      }));
      return c;
    });

    await expect(
      PublicCivicEfficiencyPage({ params: Promise.resolve({ tenantSlug: 'secret' }) })
    ).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFoundMock).toHaveBeenCalledTimes(1);
  });
});
