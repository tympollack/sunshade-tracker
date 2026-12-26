import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { createFakeIndexedDB } from './fakeIndexedDb';
import {
  buildEfficiencyCacheKey,
  clearEfficiencyStatementMemoryCache,
  clearTenantEfficiencyCache,
  closeEfficiencyStatementStore,
  getCachedStatement,
  getCachedStatementSync,
  isStatementRevalidationDue,
  putCachedStatement,
  wipeEfficiencyStatementCache,
} from '@/lib/cache/efficiencyStatementStore';
import { StatementGenerator } from '@/components/statements/StatementGenerator';
import type { EfficiencyMetricsPayload } from '@/lib/services/valueLedgerService';

function makePayload(label: string, completedItemsCount: number, etag: string): EfficiencyMetricsPayload {
  return {
    tenant: { slug: 'acme', name: 'Acme Corp', tier: 'Enterprise' },
    dateRange: {
      periodLabel: label,
      startDate: '2026-10-01T00:00:00.000Z',
      endDate: '2026-10-31T23:59:59.999Z',
    },
    kpis: {
      completedItemsCount,
      activeProjectsCount: 2,
      totalItemsCount: completedItemsCount + 10,
      totalHoursReclaimed: completedItemsCount * 0.25,
      hourlyRate: 125,
      velocityFactor: '+18%',
      grossRealizedValue: completedItemsCount * 31.25,
      platformSubscriptionFee: 0,
      netRealizedSavings: completedItemsCount * 31.25,
    },
    itemizedYields: [],
    ecosystemNote: 'Zero overhead.',
    generatedAt: '2026-12-23T12:00:00.000Z',
    cache: {
      hit: false,
      source: 'snapshot',
      periodType: 'month',
      periodKey: '2026-10',
      configVersion: 'cfg-v1',
      sourceMaxUpdatedAt: '2026-10-30T00:00:00.000Z',
      isClosed: true,
      etag,
    },
  };
}

describe('Efficiency Statement Client Cache & Instant Stepping', () => {
  let fakeIdb: ReturnType<typeof createFakeIndexedDB>;
  const origIndexedDB = (globalThis as any).indexedDB;
  const origIDBKeyRange = (globalThis as any).IDBKeyRange;

  beforeEach(async () => {
    vi.clearAllMocks();
    clearEfficiencyStatementMemoryCache();
    await closeEfficiencyStatementStore();
    fakeIdb = createFakeIndexedDB();
    (globalThis as any).indexedDB = fakeIdb.factory;
    (globalThis as any).IDBKeyRange = fakeIdb.keyRange;
    window.history.replaceState(null, '', '/acme/statements');
  });

  afterEach(async () => {
    await wipeEfficiencyStatementCache();
    await closeEfficiencyStatementStore();
    (globalThis as any).indexedDB = origIndexedDB;
    (globalThis as any).IDBKeyRange = origIDBKeyRange;
  });

  it('persists entries across memory and IndexedDB with tenant/period/config isolation', async () => {
    const keyA = buildEfficiencyCacheKey({
      tenantSlug: 'acme',
      periodType: 'month',
      startDate: '2026-10-01',
      endDate: '2026-10-31',
      configHash: 'cfg-1',
    });
    const keyB = buildEfficiencyCacheKey({
      tenantSlug: 'other',
      periodType: 'month',
      startDate: '2026-10-01',
      endDate: '2026-10-31',
      configHash: 'cfg-1',
    });

    await putCachedStatement({
      key: keyA,
      tenantSlug: 'acme',
      periodType: 'month',
      startDate: '2026-10-01',
      endDate: '2026-10-31',
      configHash: 'cfg-1',
      payload: makePayload('Oct 2026', 12, '"etag-a"'),
      etag: '"etag-a"',
      fetchedAt: Date.now(),
      isClosed: true,
    });
    await putCachedStatement({
      key: keyB,
      tenantSlug: 'other',
      periodType: 'month',
      startDate: '2026-10-01',
      endDate: '2026-10-31',
      configHash: 'cfg-1',
      payload: makePayload('Oct 2026 Other', 99, '"etag-b"'),
      etag: '"etag-b"',
      fetchedAt: Date.now(),
      isClosed: true,
    });

    expect(getCachedStatementSync(keyA)?.payload.kpis.completedItemsCount).toBe(12);

    // Simulate reload: clear memory Map and verify IndexedDB hydration
    clearEfficiencyStatementMemoryCache();
    expect(getCachedStatementSync(keyA)).toBeNull();
    const hydrated = await getCachedStatement(keyA);
    expect(hydrated?.payload.kpis.completedItemsCount).toBe(12);
    expect(hydrated?.etag).toBe('"etag-a"');

    // Tenant-scoped wipe leaves sibling tenant intact
    await clearTenantEfficiencyCache('acme');
    expect(await getCachedStatement(keyA)).toBeNull();
    expect(await getCachedStatement(keyB)).not.toBeNull();

    // Sign-out wipe clears everything
    await wipeEfficiencyStatementCache();
    expect(await getCachedStatement(keyB)).toBeNull();
  });

  it('applies 60s revalidation TTL for open periods and 1h TTL for closed periods', () => {
    const now = 1_700_000_000_000;
    expect(isStatementRevalidationDue({ fetchedAt: now - 30_000, isClosed: false }, now)).toBe(false);
    expect(isStatementRevalidationDue({ fetchedAt: now - 61_000, isClosed: false }, now)).toBe(true);
    expect(isStatementRevalidationDue({ fetchedAt: now - 30 * 60_000, isClosed: true }, now)).toBe(false);
    expect(isStatementRevalidationDue({ fetchedAt: now - 61 * 60_000, isClosed: true }, now)).toBe(true);
  });

  it('toggles Month -> Quarter -> Year -> Month with 0ms cached hit and supports Refresh force_refresh=true', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/api/v1/statements/calibration')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ defaultVelocityRatio: 2.0, projects: [] }),
        };
      }
      if (url.includes('period=quarter')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ ETag: '"etag-q"' }),
          json: async () => makePayload('Quarter Cached Statement', 30, '"etag-q"'),
        };
      }
      if (url.includes('period=year')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ ETag: '"etag-y"' }),
          json: async () => makePayload('Year Cached Statement', 120, '"etag-y"'),
        };
      }
      if (url.includes('force_refresh=true')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ ETag: '"etag-m-v2"' }),
          json: async () => makePayload('Month Forced Fresh', 99, '"etag-m-v2"'),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ ETag: '"etag-m"' }),
        json: async () => makePayload('Month Cached Statement', 10, '"etag-m"'),
      };
    });
    global.fetch = fetchMock as any;

    await act(async () => {
      render(<StatementGenerator tenantSlug="acme" />);
    });

    await waitFor(() => {
      expect(screen.getByTestId('statement-period-label').textContent).toBe(
        'Month Cached Statement'
      );
    });

    const quarterBtn = screen.getByRole('button', { name: /^Quarter$/i });
    const yearBtn = screen.getByRole('button', { name: /^Year$/i });
    const monthBtn = screen.getByRole('button', { name: /^Month$/i });

    await act(async () => {
      fireEvent.click(quarterBtn);
    });
    await waitFor(() => {
      expect(screen.getByTestId('statement-period-label').textContent).toBe(
        'Quarter Cached Statement'
      );
    });

    await act(async () => {
      fireEvent.click(yearBtn);
    });
    await waitFor(() => {
      expect(screen.getByTestId('statement-period-label').textContent).toBe(
        'Year Cached Statement'
      );
    });

    // Return to Month: should display cached payload immediately with zero loading spinner
    await act(async () => {
      fireEvent.click(monthBtn);
    });
    expect(screen.getByTestId('statement-period-label').textContent).toBe(
      'Month Cached Statement'
    );
    expect(screen.queryByTestId('statement-loading')).toBeNull();
    expect(screen.getByTestId('statement-cache-badge').textContent).toMatch(/Cached · Updated/i);

    // Clicking Refresh sends force_refresh=true and updates displayed data
    const refreshBtn = screen.getByTestId('refresh-statement-btn');
    await act(async () => {
      fireEvent.click(refreshBtn);
    });
    await waitFor(() => {
      expect(screen.getByTestId('statement-period-label').textContent).toBe(
        'Month Forced Fresh'
      );
    });
    expect(
      fetchMock.mock.calls.some(
        ([u, init]) =>
          typeof u === 'string' &&
          u.includes('force_refresh=true') &&
          init?.cache === 'no-store'
      )
    ).toBe(true);
    expect(screen.getByTestId('statement-cache-badge').textContent).toMatch(/Live · Updated/i);
  });

  it('wipes tenant cache and hides saved statements on 403 revocation', async () => {
    const startIso = '2026-12-01T00:00:00.000Z';
    const endIso = '2026-12-31T23:59:59.999Z';
    const key = buildEfficiencyCacheKey({
      tenantSlug: 'acme',
      periodType: 'month',
      startDate: startIso,
      endDate: endIso,
      configHash: 'default',
    });

    await putCachedStatement({
      key,
      tenantSlug: 'acme',
      periodType: 'month',
      startDate: startIso,
      endDate: endIso,
      configHash: 'default',
      payload: makePayload('Cached Secret Statement', 55, '"etag-secret"'),
      etag: '"etag-secret"',
      fetchedAt: Date.now(),
      isClosed: false,
    });

    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      headers: new Headers(),
      json: async () => ({ error: 'Forbidden: membership revoked' }),
    }) as any;

    await act(async () => {
      render(<StatementGenerator tenantSlug="acme" />);
    });

    await waitFor(() => {
      expect(screen.getByTestId('statement-error').textContent).toContain('revoked');
    });
    expect(screen.queryByText('Cached Secret Statement')).toBeNull();
    expect(await getCachedStatement(key)).toBeNull();
  });
});
