'use client';

import { useState, useCallback, useRef, useEffect } from 'react';
import {
  isEfficiencyPeriodClosed,
  type EfficiencyMetricsPayload,
} from '@/lib/services/valueLedgerService';
import {
  buildEfficiencyCacheKey,
  clearTenantEfficiencyCache,
  getCachedStatement,
  getCachedStatementSync,
  isStatementRevalidationDue,
  putCachedStatement,
  type CachedEfficiencyEntry,
} from '@/lib/cache/efficiencyStatementStore';
import { stepDateRange } from '@/lib/utils/dateRanges';

export interface FetchStatementTarget {
  tenantSlug: string;
  periodType: string;
  startDate: string; // YYYY-MM-DD or ISO
  endDate: string;   // YYYY-MM-DD or ISO
  configHash?: string;
}

export interface UseEfficiencyStatementOptions {
  tenantSlug: string;
  endpoint: '/api/v1/statements' | '/api/v1/tenants/efficiency';
  configHash?: string;
  onDataChange?: (data: EfficiencyMetricsPayload) => void;
  /** Optional fetcher override for tests. */
  fetcher?: typeof fetch;
}

function toUtcBoundaryIso(dateStr: string, boundary: 'start' | 'end'): string {
  const trimmed = (dateStr || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T${boundary === 'start' ? '00:00:00.000Z' : '23:59:59.999Z'}`;
  }
  const parsed = new Date(trimmed);
  if (!isNaN(parsed.getTime())) {
    return parsed.toISOString();
  }
  return trimmed;
}

function getResponseHeader(res: Response, name: string): string | null {
  try {
    return res.headers?.get?.(name) ?? res.headers?.get?.(name.toLowerCase()) ?? null;
  } catch {
    return null;
  }
}

export function buildEfficiencyEndpointUrl(
  endpoint: '/api/v1/statements' | '/api/v1/tenants/efficiency',
  target: FetchStatementTarget,
  forceRefresh?: boolean
): string {
  const params = new URLSearchParams({
    period: target.periodType,
    tenant_slug: target.tenantSlug,
  });
  if (target.startDate) {
    params.set('start_date', toUtcBoundaryIso(target.startDate, 'start'));
  }
  if (target.endDate) {
    params.set('end_date', toUtcBoundaryIso(target.endDate, 'end'));
  }
  if (forceRefresh) {
    params.set('force_refresh', 'true');
  }
  return `${endpoint}?${params.toString()}`;
}

/**
 * Multi-period client cache hook for Efficiency Statements.
 * - Renders cached entries synchronously at 0ms when toggling timeframes or stepping periods.
 * - Revalidates silently via HTTP `If-None-Match` (`304 Not Modified`).
 * - Skips redundant closed-period fetches if recently validated.
 * - Pre-warms the adjacent `< Prev` period during browser idle time.
 * - Supports explicit `forceRefresh` (`?force_refresh=true`).
 */
export function useEfficiencyStatement(options: UseEfficiencyStatementOptions) {
  const { tenantSlug, endpoint, configHash = 'default', onDataChange, fetcher } = options;

  const [data, setData] = useState<EfficiencyMetricsPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [isRevalidating, setIsRevalidating] = useState(false);
  const [isFromCache, setIsFromCache] = useState(false);
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reqIdRef = useRef(0);
  const activeKeyRef = useRef<string>('');
  const authorizedTenantRef = useRef<string | null>(null);
  const idleHandleRef = useRef<number | null>(null);
  const inFlightKeysRef = useRef<Map<string, Promise<CachedEfficiencyEntry | null>>>(new Map());

  useEffect(() => {
    if (authorizedTenantRef.current && authorizedTenantRef.current !== tenantSlug) {
      authorizedTenantRef.current = null;
      setData(null);
      setFetchedAt(null);
      setIsFromCache(false);
    }
  }, [tenantSlug]);

  const cancelIdlePrewarm = useCallback(() => {
    if (idleHandleRef.current === null) return;
    if (typeof window !== 'undefined') {
      const w = window as unknown as {
        cancelIdleCallback?: (id: number) => void;
      };
      if (typeof w.cancelIdleCallback === 'function') {
        w.cancelIdleCallback(idleHandleRef.current);
      } else {
        window.clearTimeout(idleHandleRef.current);
      }
    }
    idleHandleRef.current = null;
  }, []);

  useEffect(() => {
    return () => cancelIdlePrewarm();
  }, [cancelIdlePrewarm]);

  const executeFetch = useCallback(
    async (
      target: FetchStatementTarget,
      opts?: {
        cached?: CachedEfficiencyEntry | null;
        forceRefresh?: boolean;
      }
    ): Promise<CachedEfficiencyEntry | null> => {
      const cacheKey = buildEfficiencyCacheKey({
        ...target,
        configHash: target.configHash || configHash,
      });

      if (!opts?.forceRefresh) {
        const existing = inFlightKeysRef.current.get(cacheKey);
        if (existing) return existing;
      }

      const fetchImpl = fetcher || fetch;
      const run = (async (): Promise<CachedEfficiencyEntry | null> => {
        const headers: Record<string, string> = {
          'x-tenant-slug': target.tenantSlug,
        };
        if (!opts?.forceRefresh && opts?.cached?.etag) {
          headers['If-None-Match'] = opts.cached.etag;
        }

        const url = buildEfficiencyEndpointUrl(endpoint, target, opts?.forceRefresh);
        const res = await fetchImpl(url, {
          headers,
          ...(opts?.forceRefresh ? { cache: 'no-store' as RequestCache } : {}),
        });

        if (res.status === 401 || res.status === 403) {
          authorizedTenantRef.current = null;
          await clearTenantEfficiencyCache(target.tenantSlug);
          const errData = await res.json().catch(() => ({}));
          const authErr = new Error(
            errData.error || `HTTP ${res.status}: Unauthorized access to workspace`
          ) as Error & { status?: number };
          authErr.status = res.status;
          throw authErr;
        }

        if (res.status === 304 && opts?.cached) {
          authorizedTenantRef.current = target.tenantSlug;
          const refreshedEntry: CachedEfficiencyEntry = {
            ...opts.cached,
            fetchedAt: Date.now(),
          };
          await putCachedStatement(refreshedEntry);
          return refreshedEntry;
        }

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || `HTTP ${res.status}: Failed to generate statement`);
        }

        authorizedTenantRef.current = target.tenantSlug;
        const payload: EfficiencyMetricsPayload = await res.json();
        const etag = getResponseHeader(res, 'etag') || payload.cache?.etag || null;
        const resolvedStart = target.startDate
          ? toUtcBoundaryIso(target.startDate, 'start')
          : payload.dateRange?.startDate || '';
        const resolvedEnd = target.endDate
          ? toUtcBoundaryIso(target.endDate, 'end')
          : payload.dateRange?.endDate || '';
        const isClosed =
          payload.cache?.isClosed !== undefined
            ? Boolean(payload.cache.isClosed)
            : target.periodType === 'all-time'
            ? false
            : isEfficiencyPeriodClosed(resolvedEnd);

        const entry: CachedEfficiencyEntry = {
          key: cacheKey,
          tenantSlug: target.tenantSlug,
          periodType: target.periodType,
          startDate: resolvedStart,
          endDate: resolvedEnd,
          configHash: target.configHash || configHash,
          payload,
          etag,
          fetchedAt: Date.now(),
          isClosed,
        };
        await putCachedStatement(entry);
        return entry;
      })();

      if (!opts?.forceRefresh) {
        inFlightKeysRef.current.set(cacheKey, run);
      }

      try {
        return await run;
      } finally {
        if (inFlightKeysRef.current.get(cacheKey) === run) {
          inFlightKeysRef.current.delete(cacheKey);
        }
      }
    },
    [configHash, endpoint, fetcher]
  );

  const schedulePrevPrewarm = useCallback(
    (target: FetchStatementTarget) => {
      cancelIdlePrewarm();
      if (typeof window === 'undefined') return;
      if (
        !target.startDate ||
        (target.periodType !== 'week' &&
          target.periodType !== 'month' &&
          target.periodType !== 'quarter' &&
          target.periodType !== 'year')
      ) {
        return;
      }

      const prevRange = stepDateRange(target.periodType, target.startDate, -1);
      if (!prevRange.startDate || !prevRange.endDate) return;

      const prevTarget: FetchStatementTarget = {
        tenantSlug: target.tenantSlug,
        periodType: target.periodType,
        startDate: toUtcBoundaryIso(prevRange.startDate, 'start'),
        endDate: toUtcBoundaryIso(prevRange.endDate, 'end'),
        configHash: target.configHash || configHash,
      };
      const prevKey = buildEfficiencyCacheKey(prevTarget);
      const cachedPrev = getCachedStatementSync(prevKey);
      if (cachedPrev && !isStatementRevalidationDue(cachedPrev)) {
        return;
      }

      const runPrewarm = () => {
        idleHandleRef.current = null;
        getCachedStatement(prevKey)
          .then((existing) => {
            if (existing && !isStatementRevalidationDue(existing)) return;
            return executeFetch(prevTarget, { cached: existing }).catch(() => {
              // Silent background pre-warm
            });
          })
          .catch(() => {});
      };

      const w = window as unknown as {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      };
      if (typeof w.requestIdleCallback === 'function') {
        idleHandleRef.current = w.requestIdleCallback(runPrewarm, { timeout: 2000 });
      } else {
        idleHandleRef.current = window.setTimeout(runPrewarm, 1200);
      }
    },
    [cancelIdlePrewarm, configHash, executeFetch]
  );

  const loadStatement = useCallback(
    async (
      periodType: string,
      startDate: string,
      endDate: string,
      opts?: { forceRefresh?: boolean; skipPrewarm?: boolean }
    ): Promise<EfficiencyMetricsPayload | null> => {
      const target: FetchStatementTarget = {
        tenantSlug,
        periodType,
        startDate: startDate ? toUtcBoundaryIso(startDate, 'start') : '',
        endDate: endDate ? toUtcBoundaryIso(endDate, 'end') : '',
        configHash,
      };
      const cacheKey = buildEfficiencyCacheKey(target);
      activeKeyRef.current = cacheKey;
      const reqId = ++reqIdRef.current;

      setError(null);

      // Security: only render cached data before network validation once this
      // mount has verified authorization for the active tenantSlug.
      const isTenantAuthorized = authorizedTenantRef.current === tenantSlug;

      // 1. Synchronous 0ms memory cache hit
      let cached: CachedEfficiencyEntry | null = opts?.forceRefresh
        ? null
        : getCachedStatementSync(cacheKey);

      if (cached && isTenantAuthorized) {
        setData(cached.payload);
        setFetchedAt(cached.fetchedAt);
        setIsFromCache(true);
        setLoading(false);
        onDataChange?.(cached.payload);
      } else if (!opts?.forceRefresh) {
        // 2. Check IndexedDB before showing blocking spinner (for ETag + fast authorized hydration)
        setLoading(true);
        if (!cached) {
          cached = await getCachedStatement(cacheKey);
        }
        if (reqId !== reqIdRef.current) return null;
        if (cached && isTenantAuthorized) {
          setData(cached.payload);
          setFetchedAt(cached.fetchedAt);
          setIsFromCache(true);
          setLoading(false);
          onDataChange?.(cached.payload);
        }
      } else {
        setIsRevalidating(true);
      }

      // Skip network if closed historical period was recently validated in an authorized session
      if (
        cached &&
        isTenantAuthorized &&
        !opts?.forceRefresh &&
        cached.isClosed &&
        !isStatementRevalidationDue(cached)
      ) {
        setIsRevalidating(false);
        if (!opts?.skipPrewarm) schedulePrevPrewarm(target);
        return cached.payload;
      }

      // Always revalidate silently if unauthorized on this mount, open & stale, or missing ETag
      const shouldRevalidate =
        !isTenantAuthorized ||
        Boolean(opts?.forceRefresh) ||
        !cached ||
        !cached.etag ||
        isStatementRevalidationDue(cached);

      if (!shouldRevalidate && cached) {
        setIsRevalidating(false);
        if (!opts?.skipPrewarm) schedulePrevPrewarm(target);
        return cached.payload;
      }

      if (cached && isTenantAuthorized) {
        setIsRevalidating(true);
      } else {
        setLoading(true);
      }

      try {
        const entry = await executeFetch(target, {
          cached,
          forceRefresh: opts?.forceRefresh,
        });
        if (reqId !== reqIdRef.current || !entry) return null;

        setData(entry.payload);
        setFetchedAt(entry.fetchedAt);
        setIsFromCache(false);
        setError(null);
        onDataChange?.(entry.payload);

        if (!opts?.skipPrewarm) {
          schedulePrevPrewarm(target);
        }
        return entry.payload;
      } catch (err: any) {
        if (reqId !== reqIdRef.current) return null;
        const status = (err as { status?: number })?.status;
        if (status === 401 || status === 403) {
          setData(null);
          setFetchedAt(null);
          setIsFromCache(false);
          setError(err?.message || 'Unauthorized access to workspace');
          return null;
        }
        if (!cached || !isTenantAuthorized) {
          setError(err?.message || 'Error generating statement');
        }
        return null;
      } finally {
        if (reqId === reqIdRef.current) {
          setLoading(false);
          setIsRevalidating(false);
        }
      }
    },
    [configHash, executeFetch, onDataChange, schedulePrevPrewarm, tenantSlug]
  );

  const seedCache = useCallback(
    (
      periodType: string,
      startDate: string,
      endDate: string,
      payload: EfficiencyMetricsPayload
    ) => {
      const cacheKey = buildEfficiencyCacheKey({
        tenantSlug,
        periodType,
        startDate,
        endDate,
        configHash,
      });
      const entry: CachedEfficiencyEntry = {
        key: cacheKey,
        tenantSlug,
        periodType,
        startDate: startDate.slice(0, 10),
        endDate: endDate.slice(0, 10),
        configHash,
        payload,
        etag: payload.cache?.etag || null,
        fetchedAt: Date.now(),
        isClosed:
          payload.cache?.isClosed !== undefined
            ? Boolean(payload.cache.isClosed)
            : isEfficiencyPeriodClosed(toUtcBoundaryIso(endDate, 'end')),
      };
      putCachedStatement(entry).catch(() => {});
      setData(payload);
      setFetchedAt(entry.fetchedAt);
      setIsFromCache(false);
    },
    [configHash, tenantSlug]
  );

  return {
    data,
    setData,
    loading,
    isRevalidating,
    isFromCache,
    fetchedAt,
    error,
    loadStatement,
    seedCache,
  };
}
