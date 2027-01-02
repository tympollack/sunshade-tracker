import { NextRequest, NextResponse, after } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import {
  replayDueMintOutboxEntries,
  sweepOrphanedPendingMints,
} from '@/lib/services/efficiencyMintBridge';
import {
  asOutcomeClient,
  sendMintOutcomeNotifications,
} from '@/lib/services/mintOutcomeNotifications';

// Asynchronous batch drain: warm-up budget + per-item attestation must fit the
// serverless execution window. Rows not processed in one invocation stay due
// for the next scheduled run.
export const maxDuration = 60;

const CRON_ATTEST_TIMEOUT_MS = 30_000;
const WARMUP_BUDGET_MS = 25_000;

function resolveEngineHealthUrl(): string | null {
  const base = (process.env.BOUNTY_ENGINE_URL || '').trim().replace(/\/+$/, '');
  return base ? `${base}/api/v1/mint/health` : null;
}

/**
 * Pings the public engine health endpoint until it responds or the warmup budget
 * is exhausted. Render free-tier cold starts take ~10-15s; paying that cost once
 * here keeps it from consuming the per-item attestation timeout for the batch.
 */
async function warmUpEngine(): Promise<{ warmed: boolean; elapsedMs: number }> {
  const healthUrl = resolveEngineHealthUrl();
  if (!healthUrl) return { warmed: false, elapsedMs: 0 };

  const started = Date.now();
  while (Date.now() - started < WARMUP_BUDGET_MS) {
    try {
      const controller = new AbortController();
      const handle = setTimeout(() => controller.abort(), 8_000);
      try {
        const res = await fetch(healthUrl, { signal: controller.signal, redirect: 'manual' });
        if (res.ok) return { warmed: true, elapsedMs: Date.now() - started };
      } finally {
        clearTimeout(handle);
      }
    } catch {
      // Engine still cold or unreachable; retry within budget.
    }
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
  return { warmed: false, elapsedMs: Date.now() - started };
}

export async function POST(req: NextRequest) {
  try {
    const authHeader = req.headers.get('authorization') || '';
    const cronSecret = process.env.CRON_SECRET;

    if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
      return NextResponse.json(
        { error: 'Unauthorized: Invalid or missing bearer cron secret' },
        { status: 401 }
      );
    }

    let body: any = {};
    try {
      body = await req.json();
    } catch {
      // Optional body
    }

    const rawLimit = Number(body?.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, rawLimit) : 25;

    // Reconciliation sweep first: re-enqueue orphaned pending items so they are
    // due for the batch below. Then pay the engine cold-start cost once, up front.
    const sweep = await sweepOrphanedPendingMints(supabaseAdmin).catch((err: unknown) => ({
      scanned: 0,
      reenqueued: 0,
      results: [],
      error: err instanceof Error ? err.message : 'Sweep failed',
    }));

    const warmup = await warmUpEngine();

    const summary = await replayDueMintOutboxEntries(supabaseAdmin, {
      limit,
      timeoutMs: CRON_ATTEST_TIMEOUT_MS,
    });

    // Outcome emails ride the trailing invocation window rather than the
    // response path: large batches already run near the execution budget,
    // and delivery problems must never surface as drain failures. after()
    // throws outside the Next.js request lifecycle (unit tests invoke the
    // handler directly), so fall back to a detached promise there.
    const notificationWork = sendMintOutcomeNotifications(
      asOutcomeClient(supabaseAdmin),
      summary.results
    );
    try {
      after(notificationWork);
    } catch {
      void notificationWork;
    }

    return NextResponse.json({
      success: true,
      timestamp: new Date().toISOString(),
      warmup,
      sweep,
      ...summary,
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Internal error processing mint attestation outbox retry' },
      { status: 500 }
    );
  }
}
