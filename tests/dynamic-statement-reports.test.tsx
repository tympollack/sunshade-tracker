import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { StatementGenerator } from '@/components/statements/StatementGenerator';
import { EfficiencyMetricsPayload } from '@/lib/services/valueLedgerService';

vi.mock('@/lib/auth-guard', () => ({
  authenticate: vi.fn(),
}));

vi.mock('@/lib/services/valueLedgerServer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/valueLedgerServer')>();
  return {
    ...actual,
    getTenantEfficiencyMetrics: vi.fn(actual.getTenantEfficiencyMetrics),
    getTenantEfficiencyMetricsWithCache: vi.fn(actual.getTenantEfficiencyMetricsWithCache),
  };
});

const mockPayload: EfficiencyMetricsPayload = {
  tenant: {
    slug: 'acme-corp',
    name: 'Acme Corp',
    tier: 'Enterprise',
  },
  dateRange: {
    periodLabel: 'Q3 2026 Statement',
    startDate: '2026-07-01T00:00:00.000Z',
    endDate: '2026-09-30T23:59:59.999Z',
  },
  kpis: {
    completedItemsCount: 24,
    activeProjectsCount: 4,
    totalItemsCount: 60,
    totalHoursReclaimed: 14.0,
    hourlyRate: 125,
    velocityFactor: '+18%',
    grossRealizedValue: 1750.0,
    platformSubscriptionFee: 0.0,
    netRealizedSavings: 1750.0,
  },
  itemizedYields: [
    {
      id: 'hierarchical-status-rollup',
      frictionPoint: 'Hierarchical Status Rollup',
      description: 'Saved via automated hierarchy queries.',
      metric: '4 active projects tracked',
      hoursReclaimed: 8.0,
      ratePerHour: 125,
      realizedValue: 1000.0,
    },
    {
      id: 'backlog-triage-state-sync',
      frictionPoint: 'Backlog Triage & State Sync',
      description: 'Eliminated via atomic status transitions.',
      metric: '24 completed work items',
      hoursReclaimed: 1.2,
      ratePerHour: 125,
      realizedValue: 150.0,
    },
    {
      id: 'autonomous-review-dev-cycles',
      frictionPoint: 'Autonomous Review & Dev Cycles',
      description: 'Eliminated via automated PR linking.',
      metric: '24 attributed items',
      hoursReclaimed: 4.8,
      ratePerHour: 125,
      realizedValue: 600.0,
    },
  ],
  ecosystemNote: 'Built to eliminate busywork.',
  generatedAt: '2026-09-19T12:00:00.000Z',
};

describe('FEAT-TRK-DYNAMIC-STATEMENT-REPORTS: Dynamic Date Range Statement Generator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/v1/statements')) {
        return Promise.resolve({
          ok: true,
          json: async () => mockPayload,
        });
      }
      return Promise.reject(new Error(`Unhandled URL: ${url}`));
    });
  });

  it('renders timeframe selector with Month, Quarter, Year, and Custom options', () => {
    render(<StatementGenerator tenantSlug="acme-corp" initialData={mockPayload} />);

    expect(screen.getByTestId('timeframe-btn-month')).toBeInTheDocument();
    expect(screen.getByTestId('timeframe-btn-quarter')).toBeInTheDocument();
    expect(screen.getByTestId('timeframe-btn-year')).toBeInTheDocument();
    expect(screen.getByTestId('timeframe-btn-custom')).toBeInTheDocument();
  });

  it('switches timeframe to Quarter and triggers dynamic calculation', async () => {
    render(<StatementGenerator tenantSlug="acme-corp" initialData={mockPayload} />);

    const quarterBtn = screen.getByTestId('timeframe-btn-quarter');
    fireEvent.click(quarterBtn);

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('period=quarter'),
        expect.anything()
      );
    });
  });

  it('reveals custom date picker and validates end_date >= start_date', async () => {
    render(<StatementGenerator tenantSlug="acme-corp" initialData={mockPayload} />);

    const customBtn = screen.getByTestId('timeframe-btn-custom');
    fireEvent.click(customBtn);

    expect(screen.getByTestId('custom-date-range-form')).toBeInTheDocument();

    const startDateInput = screen.getByTestId('custom-start-date');
    const endDateInput = screen.getByTestId('custom-end-date');
    const applyBtn = screen.getByTestId('apply-custom-range-btn');

    // Set invalid date range: start after end
    fireEvent.change(startDateInput, { target: { value: '2026-10-01' } });
    fireEvent.change(endDateInput, { target: { value: '2026-09-01' } });
    fireEvent.click(applyBtn);

    expect(screen.getByTestId('date-validation-error')).toHaveTextContent(
      'Start date cannot be after end date.'
    );

    // Fix valid date range
    fireEvent.change(endDateInput, { target: { value: '2026-10-31' } });
    fireEvent.click(applyBtn);

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('period=custom'),
        expect.anything()
      );
    });
  });

  it('displays statement metrics and itemized yields', () => {
    render(<StatementGenerator tenantSlug="acme-corp" initialData={mockPayload} />);

    expect(screen.getByTestId('statement-period-label')).toHaveTextContent('Q3 2026 Statement');
    expect(screen.getByTestId('statement-date-range')).toHaveTextContent('Jul 1, 2026 – Sep 30, 2026');
    expect(screen.getByTestId('kpi-hours-reclaimed')).toHaveTextContent('14.0 hrs');
    expect(screen.getByTestId('kpi-realized-value')).toHaveTextContent('$1,750.00');
    expect(screen.getByTestId('kpi-completed-items')).toHaveTextContent('24');
    expect(screen.getByTestId('kpi-active-projects')).toHaveTextContent('4');
  });

  it('formats UTC midnight startDate boundaries without off-by-one shift', () => {
    const decPayload: EfficiencyMetricsPayload = {
      ...mockPayload,
      dateRange: {
        periodLabel: 'Dec 2026 Statement',
        startDate: '2026-12-01T00:00:00.000Z',
        endDate: '2026-12-31T23:59:59.999Z',
      },
    };
    render(<StatementGenerator tenantSlug="acme-corp" initialData={decPayload} />);
    expect(screen.getByTestId('statement-date-range')).toHaveTextContent('Dec 1, 2026 – Dec 31, 2026');
    expect(screen.getByTestId('statement-date-range')).not.toHaveTextContent('Nov 30');
  });
});

describe('GET /api/v1/statements date validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects invalid date format with 400', async () => {
    const { authenticate } = await import('@/lib/auth-guard');
    const { GET } = await import('@/app/api/v1/statements/route');
    const { NextRequest } = await import('next/server');

    (authenticate as any).mockResolvedValue({
      context: {
        tenant: { id: 't-1', slug: 'acme-corp', name: 'Acme Corp' },
        user: { id: 'u-1' },
        role: 'owner',
      },
    });

    const req = new NextRequest('http://localhost:3000/api/v1/statements?tenant_slug=acme-corp&start_date=not-a-date&end_date=2026-09-30');
    const res = await GET(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('Invalid date');
  });

  it('rejects end_date before start_date with 400', async () => {
    const { authenticate } = await import('@/lib/auth-guard');
    const { GET } = await import('@/app/api/v1/statements/route');
    const { NextRequest } = await import('next/server');

    (authenticate as any).mockResolvedValue({
      context: {
        tenant: { id: 't-1', slug: 'acme-corp', name: 'Acme Corp' },
        user: { id: 'u-1' },
        role: 'owner',
      },
    });

    const req = new NextRequest('http://localhost:3000/api/v1/statements?tenant_slug=acme-corp&start_date=2026-10-01&end_date=2026-09-01');
    const res = await GET(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('Invalid date range');
  });

  it('rejects calendar overflow dates such as February 31 with 400', async () => {
    const { authenticate } = await import('@/lib/auth-guard');
    const { GET } = await import('@/app/api/v1/statements/route');
    const { NextRequest } = await import('next/server');

    (authenticate as any).mockResolvedValue({
      context: {
        tenant: { id: 't-1', slug: 'acme-corp', name: 'Acme Corp' },
        user: { id: 'u-1' },
        role: 'owner',
      },
    });

    const req = new NextRequest(
      'http://localhost:3000/api/v1/statements?tenant_slug=acme-corp&start_date=2026-02-31&end_date=2026-03-31'
    );
    const res = await GET(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('Invalid date');
    expect(body.error).toContain('start_date');
  });

  it('rejects locale formatted date strings with 400', async () => {
    const { authenticate } = await import('@/lib/auth-guard');
    const { GET } = await import('@/app/api/v1/statements/route');
    const { NextRequest } = await import('next/server');

    (authenticate as any).mockResolvedValue({
      context: {
        tenant: { id: 't-1', slug: 'acme-corp', name: 'Acme Corp' },
        user: { id: 'u-1' },
        role: 'owner',
      },
    });

    const req = new NextRequest(
      'http://localhost:3000/api/v1/statements?tenant_slug=acme-corp&start_date=10/01/2026&end_date=10/31/2026'
    );
    const res = await GET(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('Invalid date');
  });

  it('decorates timeframe-aware UTC periodLabel across month, quarter, year, week, and all-time', async () => {
    const { authenticate } = await import('@/lib/auth-guard');
    const { getTenantEfficiencyMetricsWithCache } = await import('@/lib/services/valueLedgerServer');
    const { GET } = await import('@/app/api/v1/statements/route');
    const { NextRequest } = await import('next/server');

    (authenticate as any).mockResolvedValue({
      context: {
        tenant: { id: 't-1', slug: 'acme-corp', name: 'Acme Corp' },
        user: { id: 'u-1' },
        role: 'owner',
      },
    });

    (getTenantEfficiencyMetricsWithCache as any).mockImplementation(async (_slug: string, opts: any) => ({
      notModified: false,
      etag: '"eff-test"',
      cacheControl: 'private, max-age=60, stale-while-revalidate=300',
      isClosed: false,
      configVersion: 'cfg1',
      periodType: opts?.period || 'month',
      periodKey: '2026-01',
      sourceMaxUpdatedAt: null,
      cacheSource: 'live',
      payload: {
        ...mockPayload,
        dateRange: {
          periodLabel: 'Placeholder',
          startDate: opts?.startDate || '2026-01-01T00:00:00.000Z',
          endDate: opts?.endDate || '2026-01-31T23:59:59.999Z',
        },
      },
    }));

    const monthReq = new NextRequest(
      'http://localhost:3000/api/v1/statements?tenant_slug=acme-corp&period=month&start_date=2026-11-01T00:00:00.000Z&end_date=2026-11-30T23:59:59.999Z'
    );
    const monthJson = await (await GET(monthReq)).json();
    expect(monthJson.dateRange.periodLabel).toBe('Nov 2026 Statement');

    const q4Req = new NextRequest(
      'http://localhost:3000/api/v1/statements?tenant_slug=acme-corp&period=quarter&start_date=2026-10-01&end_date=2026-12-31'
    );
    const q4Json = await (await GET(q4Req)).json();
    expect(q4Json.dateRange.periodLabel).toBe('Q4 2026 Statement');
    expect(q4Json.dateRange.endDate).toBe('2026-12-31T23:59:59.999Z');

    const yearReq = new NextRequest(
      'http://localhost:3000/api/v1/statements?tenant_slug=acme-corp&period=year&start_date=2025-01-01T00:00:00.000Z&end_date=2025-12-31T23:59:59.999Z'
    );
    const yearJson = await (await GET(yearReq)).json();
    expect(yearJson.dateRange.periodLabel).toBe('2025 Annual Statement');

    const weekReq = new NextRequest(
      'http://localhost:3000/api/v1/statements?tenant_slug=acme-corp&period=week&start_date=2026-09-28&end_date=2026-10-04'
    );
    const weekJson = await (await GET(weekReq)).json();
    expect(weekJson.dateRange.periodLabel).toBe('Weekly Statement (2026-09-28 to 2026-10-04)');

    const allTimeReq = new NextRequest(
      'http://localhost:3000/api/v1/statements?tenant_slug=acme-corp&period=all-time'
    );
    const allTimeJson = await (await GET(allTimeReq)).json();
    expect(allTimeJson.dateRange.periodLabel).toBe('All-Time Statement');
  });
});
