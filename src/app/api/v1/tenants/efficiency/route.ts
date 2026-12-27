import { NextRequest, NextResponse } from 'next/server';
import { authenticate } from '@/lib/auth-guard';
import { getTenantEfficiencyMetricsWithCache } from '@/lib/services/valueLedgerServer';
import { formatEfficiencyStatementCSV } from '@/lib/services/valueLedgerService';

/**
 * GET /api/v1/tenants/efficiency
 *
 * Query operational drag rollups and efficiency metrics for the workspace.
 * Supports:
 * - Query param `?format=csv` for raw CSV export
 * - Query param `?period=monthly|month|quarter|year|week|all-time|custom`
 * - Query param `?force_refresh=true` to bypass snapshot/rollup caches
 * - Query param `?tenant_slug=...` or header `x-tenant-slug` for tenant context
 * - Conditional `If-None-Match` -> HTTP `304 Not Modified`
 * - Period-aware `Cache-Control` headers
 * - Dual authentication (session cookies or Bearer API keys)
 */
export async function GET(req: NextRequest) {
  try {
    const auth = await authenticate(req);
    if (auth.errorResponse) return auth.errorResponse;

    const { tenant } = auth.context;
    const { searchParams } = new URL(req.url);
    const tenantSlugParam = searchParams.get('tenant_slug') || req.headers.get('x-tenant-slug');

    // Default to the authenticated tenant slug
    const targetSlug = tenantSlugParam || tenant.slug;

    // Strict multi-tenant isolation: caller may ONLY access the workspace they authenticated against
    if (targetSlug !== tenant.slug) {
      return NextResponse.json(
        { error: `Unauthorized: You do not have permission to access workspace '${targetSlug}'.` },
        { status: 403 }
      );
    }

    const periodParam = (searchParams.get('period') || 'monthly').toLowerCase();
    const period =
      periodParam === 'all-time'
        ? 'all-time'
        : periodParam === 'year'
        ? 'year'
        : periodParam === 'quarter'
        ? 'quarter'
        : periodParam === 'week' || periodParam === 'weekly'
        ? 'week'
        : periodParam === 'custom'
        ? 'custom'
        : 'monthly';

    const startDate = searchParams.get('start_date') || undefined;
    const endDate = searchParams.get('end_date') || undefined;
    const projectSlug = searchParams.get('project_slug') || undefined;
    const forceRefresh = searchParams.get('force_refresh') === 'true';
    const format = searchParams.get('format');
    const ifNoneMatch = format === 'csv' ? null : req.headers.get('if-none-match');

    const result = await getTenantEfficiencyMetricsWithCache(targetSlug, {
      period,
      startDate,
      endDate,
      projectSlug,
      forceRefresh,
      ifNoneMatch,
    });

    const baseHeaders: Record<string, string> = {
      ETag: result.etag,
      'Cache-Control': forceRefresh ? 'no-store' : result.cacheControl,
      Vary: 'Cookie, Authorization, x-tenant-slug',
      'X-Efficiency-Cache': result.cacheSource,
    };

    if (result.notModified) {
      return new NextResponse(null, {
        status: 304,
        headers: baseHeaders,
      });
    }

    const payload = result.payload!;

    if (format === 'csv') {
      const csv = formatEfficiencyStatementCSV(payload);
      return new NextResponse(csv, {
        status: 200,
        headers: {
          ...baseHeaders,
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="efficiency-statement-${targetSlug}.csv"`,
        },
      });
    }

    return NextResponse.json(payload, { status: 200, headers: baseHeaders });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || 'Failed to generate efficiency statement' },
      { status: 500 }
    );
  }
}
