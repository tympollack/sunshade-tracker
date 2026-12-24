import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { refreshRecentAndDirtyRollups } from '@/lib/services/efficiencyCacheInvalidation';

function verifyCronBearerSecret(authHeader: string, expectedSecret: string | undefined): boolean {
  if (!expectedSecret || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const provided = authHeader.slice('Bearer '.length);
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedSecret, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * POST /api/internal/efficiency/refresh-rollups
 *
 * Authenticated, idempotent cron endpoint that refreshes recent (default last
 * 7 days) and any marked dirty dates in `tracker.efficiency_daily_rollups`.
 */
export async function POST(req: NextRequest) {
  const authHeader = req.headers.get('authorization') || '';
  const cronSecret = process.env.CRON_SECRET || process.env.INTERNAL_CRON_SECRET;

  if (!verifyCronBearerSecret(authHeader, cronSecret)) {
    return NextResponse.json(
      { error: 'Unauthorized: Invalid or missing bearer cron secret' },
      { status: 401 }
    );
  }

  let body: { tenant_id?: string; lookback_days?: number } = {};
  try {
    const rawText = await req.text();
    if (rawText.trim()) {
      body = JSON.parse(rawText);
    }
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const tenantIds =
    typeof body.tenant_id === 'string' && body.tenant_id.trim()
      ? [body.tenant_id.trim()]
      : undefined;
  const lookbackDays =
    typeof body.lookback_days === 'number' && Number.isFinite(body.lookback_days)
      ? body.lookback_days
      : 7;

  try {
    const summary = await refreshRecentAndDirtyRollups({
      tenantIds,
      lookbackDays,
    });

    const status = summary.errors.length > 0 && summary.rangesRefreshed === 0 ? 500 : 200;
    return NextResponse.json(
      {
        success: status === 200,
        tenants_processed: summary.tenantsProcessed,
        ranges_refreshed: summary.rangesRefreshed,
        rows_written: summary.rowsWritten,
        ...(summary.errors.length > 0 ? { errors: summary.errors } : {}),
      },
      { status }
    );
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Failed to refresh efficiency rollups' },
      { status: 500 }
    );
  }
}
