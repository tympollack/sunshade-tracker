import { createHash } from 'crypto';
import { createEmailClient, type EmailClient } from '@digitalcanopy/email';

/**
 * Mint outcome email notifications.
 *
 * Lifecycle contract (2027-01 design session): at most TWO emails per mint.
 *  1. First failure — the completion is recorded, the mint is queued, this
 *     pass hit a problem, automatic retry continues. Never repeated.
 *  2. Success — which additionally flags mints that "got unstuck"
 *     (attempts > 1 at attestation time).
 * Terminal rows, mid-retry failures, and skipped rows send nothing.
 *
 * Batch rollup: within one drain invocation, all of a recipient's outcomes of
 * the same class collapse into a single email.
 */

export interface MintOutcomeDrainEntry {
  work_item_id: string;
  status: string;
  error?: string;
}

export interface MintOutcomeNotificationSummary {
  candidates: number;
  recipients: number;
  sent: number;
  failures: number;
  skippedReason?: string;
}

// The real Supabase client is deeply generic and structural typing cannot
// satisfy its chained query builder; the escape hatch is consolidated in
// these aliases. Proper typing is tracked in STORY-TRK-LINT-BURNDOWN.
/* eslint-disable @typescript-eslint/no-explicit-any */
type SupabaseClientLike = any;
type QueryRow = any;
/* eslint-enable @typescript-eslint/no-explicit-any */

interface OutboxRowState {
  work_item_id: string;
  status: string | null;
  attempts: number | null;
  next_retry_at: string | null;
}

interface NotifiableOutcome {
  workItemId: string;
  kind: 'success' | 'first_failure';
  attempts: number;
}

function getSchemaClient(supabaseClient: SupabaseClientLike, schema: 'public' | 'tracker'): SupabaseClientLike {
  if (typeof supabaseClient?.schema === 'function') {
    try {
      return supabaseClient.schema(schema) || supabaseClient;
    } catch {
      return supabaseClient;
    }
  }
  return supabaseClient;
}

function resolveEmailClient(): EmailClient | null {
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  if (!apiKey) return null;
  return createEmailClient({
    apiKey,
    appId: 'tracker',
    defaultFrom:
      (process.env.RESEND_FROM_EMAIL || '').trim() ||
      'SunShade Tracker <notifications@sunshade.icu>',
  });
}

function escapeHtml(str: string): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function formatSht(amount: number | null | undefined): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '';
  return `${amount.toLocaleString('en-US')} SHT`;
}

function buildEmailShell(title: string, bodyHtml: string): string {
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background-color:#0b0f17;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#f1f5f9;">
  <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color:#0b0f17;padding:32px 16px;">
    <tr><td align="center">
      <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#111827;border:1px solid #1f2937;border-radius:12px;overflow:hidden;">
        <tr><td style="padding:24px 28px;background-color:#0f172a;border-bottom:1px solid #1e293b;">
          <span style="font-size:15px;font-weight:600;color:#38bdf8;">SunShade Tracker</span>
        </td></tr>
        <tr><td style="padding:28px;">
          ${bodyHtml}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

async function resolveRecipientEmails(
  supabaseClient: SupabaseClientLike,
  userIds: string[]
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  const admin = supabaseClient?.auth?.admin;
  if (!admin || typeof admin.getUserById !== 'function') return resolved;
  for (const userId of userIds) {
    try {
      const { data, error } = await admin.getUserById(userId);
      const email = data?.user?.email;
      if (!error && typeof email === 'string' && email.includes('@')) {
        resolved.set(userId, email);
      }
    } catch {
      // Unresolvable recipients are dropped from the batch silently.
    }
  }
  return resolved;
}

/**
 * Inspects the outbox rows a drain batch just processed, classifies the
 * notification-worthy outcomes, and sends per-recipient rollup emails.
 * Designed to be fire-and-forget: never throws, never blocks the drain
 * response on email delivery problems.
 */
export async function sendMintOutcomeNotifications(
  supabaseClient: SupabaseClientLike,
  results: MintOutcomeDrainEntry[],
  deps?: { emailClient?: EmailClient | null }
): Promise<MintOutcomeNotificationSummary> {
  const summary: MintOutcomeNotificationSummary = {
    candidates: 0,
    recipients: 0,
    sent: 0,
    failures: 0,
  };
  try {
    if (!Array.isArray(results) || results.length === 0) return summary;

    const emailClient = deps?.emailClient !== undefined ? deps.emailClient : resolveEmailClient();
    if (!emailClient) {
      summary.skippedReason = 'email_not_configured';
      return summary;
    }

    const candidateIds = results
      .filter((r) => r && typeof r.work_item_id === 'string' && r.status !== 'skipped')
      .map((r) => r.work_item_id);
    if (candidateIds.length === 0) return summary;

    const trackerClient = getSchemaClient(supabaseClient, 'tracker');
    const outboxTable = trackerClient?.from?.('mint_attestation_outbox');
    const workItemsTable = trackerClient?.from?.('work_items');
    if (!outboxTable?.select || !workItemsTable?.select) return summary;

    // Current outbox state is the single source of truth for classification:
    // attempts carries both the first-failure signal (=== 1) and the recovery
    // signal (> 1 at attestation).
    const { data: outboxRows } = await outboxTable
      .select('work_item_id, status, attempts, next_retry_at')
      .in('work_item_id', candidateIds);
    const rowByItem = new Map<string, OutboxRowState>(
      (Array.isArray(outboxRows) ? outboxRows : []).map((r: QueryRow) => [r.work_item_id, r])
    );

    const outcomes: NotifiableOutcome[] = [];
    for (const entry of results) {
      const row = rowByItem.get(entry.work_item_id);
      if (!row) continue;
      const attempts = Number(row.attempts) || 0;
      if (entry.status === 'attested') {
        outcomes.push({ workItemId: entry.work_item_id, kind: 'success', attempts });
      } else if (
        entry.status !== 'already_attested' &&
        entry.status !== 'skipped' &&
        row.status === 'failed' &&
        attempts === 1
      ) {
        outcomes.push({ workItemId: entry.work_item_id, kind: 'first_failure', attempts });
      }
    }
    summary.candidates = outcomes.length;
    if (outcomes.length === 0) return summary;

    const { data: items } = await workItemsTable
      .select('id, title, external_ref_id, assignee_id, project_id, tenant_id')
      .in('id', outcomes.map((o) => o.workItemId));
    const itemById = new Map<string, QueryRow>((Array.isArray(items) ? items : []).map((i: QueryRow) => [i.id, i]));

    // Amounts are enhancement, not substance: ledger lookup failure degrades
    // to count-only emails rather than blocking notification.
    const amountByItem = new Map<string, number>();
    const successIds = outcomes.filter((o) => o.kind === 'success').map((o) => o.workItemId);
    if (successIds.length > 0) {
      try {
        const publicClient = getSchemaClient(supabaseClient, 'public');
        const ledgerTable = publicClient?.from?.('hub_tokens_ledger');
        if (ledgerTable?.select) {
          const { data: ledgerRows } = await ledgerTable
            .select('amount, metadata')
            .in('metadata->>work_item_id', successIds);
          for (const row of Array.isArray(ledgerRows) ? ledgerRows : []) {
            const itemId = (row as QueryRow)?.metadata?.work_item_id;
            const amount = Number((row as QueryRow)?.amount);
            if (itemId && Number.isFinite(amount)) {
              amountByItem.set(itemId, (amountByItem.get(itemId) || 0) + amount);
            }
          }
        }
      } catch {
        // Amount enrichment is best-effort.
      }
    }

    // Project/tenant slugs for deep links, batch-loaded once.
    const projectIds = [...new Set([...itemById.values()].map((i) => i.project_id).filter(Boolean))];
    const tenantIds = [...new Set([...itemById.values()].map((i) => i.tenant_id).filter(Boolean))];
    const projectSlugById = new Map<string, string>();
    const tenantSlugById = new Map<string, string>();
    try {
      const projectsTable = trackerClient?.from?.('projects');
      if (projectsTable?.select && projectIds.length > 0) {
        const { data: projects } = await projectsTable.select('id, slug').in('id', projectIds);
        for (const p of Array.isArray(projects) ? projects : []) {
          if (p?.id && p?.slug) projectSlugById.set(p.id, p.slug);
        }
      }
      const tenantsTable = trackerClient?.from?.('tenants');
      if (tenantsTable?.select && tenantIds.length > 0) {
        const { data: tenants } = await tenantsTable.select('id, slug').in('id', tenantIds);
        for (const t of Array.isArray(tenants) ? tenants : []) {
          if (t?.id && t?.slug) tenantSlugById.set(t.id, t.slug);
        }
      }
    } catch {
      // Deep links degrade to the app root.
    }

    const appBase = (process.env.NEXT_PUBLIC_APP_URL || 'https://track.sunshade.icu').replace(/\/+$/, '');
    const linkFor = (item: QueryRow): string => {
      const tSlug = tenantSlugById.get(item?.tenant_id);
      const pSlug = projectSlugById.get(item?.project_id);
      return tSlug && pSlug ? `${appBase}/${tSlug}/${pSlug}` : appBase;
    };

    // Group per recipient, split by outcome kind: at most one success rollup
    // and one first-failure rollup per user per batch.
    const userIds = [...new Set(
      outcomes
        .map((o) => itemById.get(o.workItemId)?.assignee_id)
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
    )];
    const emailByUser = await resolveRecipientEmails(supabaseClient, userIds);
    summary.recipients = emailByUser.size;
    if (emailByUser.size === 0) return summary;

    const grouped = new Map<string, { success: NotifiableOutcome[]; first_failure: NotifiableOutcome[] }>();
    for (const outcome of outcomes) {
      const item = itemById.get(outcome.workItemId);
      const assignee = item?.assignee_id;
      if (!assignee || !emailByUser.has(assignee)) continue;
      if (!grouped.has(assignee)) grouped.set(assignee, { success: [], first_failure: [] });
      grouped.get(assignee)![outcome.kind].push(outcome);
    }

    for (const [userId, group] of grouped) {
      const email = emailByUser.get(userId)!;
      for (const kind of ['success', 'first_failure'] as const) {
        const list = group[kind];
        if (list.length === 0) continue;
        try {
          const lines = list.map((outcome) => {
            const item = itemById.get(outcome.workItemId) || {};
            const title = item.title || 'Untitled work item';
            const ref = item.external_ref_id ? ` [${item.external_ref_id}]` : '';
            const amount = kind === 'success' ? formatSht(amountByItem.get(outcome.workItemId)) : '';
            const recovered = kind === 'success' && outcome.attempts > 1;
            return { title, ref, amount, recovered, link: linkFor(item) };
          });

          const totalSht = lines.reduce((sum, l) => {
            const item = list[lines.indexOf(l)];
            return sum + (amountByItem.get(item.workItemId) || 0);
          }, 0);

          let subject: string;
          let bodyHtml: string;
          if (kind === 'success') {
            const first = lines[0];
            subject =
              lines.length === 1
                ? `Mint complete: ${first.title}${first.amount ? ` — ${first.amount}` : ''}`
                : `${lines.length} mints complete${totalSht ? ` — ${formatSht(totalSht)} total` : ''}`;
            const rowsHtml = lines
              .map((l) => {
                const amountHtml = l.amount
                  ? `<span style="color:#4ade80;font-weight:600;">${escapeHtml(l.amount)}</span>`
                  : '';
                const recoveredHtml = l.recovered
                  ? `<span style="display:inline-block;margin-left:8px;padding:1px 8px;font-size:11px;border-radius:4px;background:#164e2a;color:#4ade80;border:1px solid #166534;">recovered after retry</span>`
                  : '';
                return `<tr><td style="padding:8px 0;border-bottom:1px solid #1f2937;">
                  <span style="color:#f1f5f9;">${escapeHtml(l.title)}</span>
                  <span style="color:#64748b;font-family:monospace;font-size:12px;">${escapeHtml(l.ref)}</span>
                  ${recoveredHtml}
                  <div style="margin-top:2px;">${amountHtml}</div>
                </td></tr>`;
              })
              .join('');
            bodyHtml = `
              <h2 style="margin:0 0 8px;font-size:18px;color:#f1f5f9;">${lines.length === 1 ? 'Your mint has completed' : `${lines.length} mints have completed`}</h2>
              <p style="margin:0 0 18px;color:#94a3b8;font-size:14px;">Tokens have been attested and credited to your wallet.</p>
              <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0">${rowsHtml}</table>
              ${lines.some((l) => l.recovered) ? '<p style="margin:16px 0 0;color:#94a3b8;font-size:13px;">Mints marked as recovered hit a delay on earlier passes and have now cleared.</p>' : ''}
              <p style="margin:20px 0 0;"><a href="${escapeHtml(lines[0].link)}" style="color:#38bdf8;text-decoration:none;font-size:14px;">View in tracker &rarr;</a></p>`;
          } else {
            const first = lines[0];
            subject =
              lines.length === 1
                ? `Mint queued: ${first.title}`
                : `${lines.length} mints queued — first pass delayed`;
            const rowsHtml = lines
              .map(
                (l) => `<tr><td style="padding:8px 0;border-bottom:1px solid #1f2937;">
                  <span style="color:#f1f5f9;">${escapeHtml(l.title)}</span>
                  <span style="color:#64748b;font-family:monospace;font-size:12px;">${escapeHtml(l.ref)}</span>
                </td></tr>`
              )
              .join('');
            bodyHtml = `
              <h2 style="margin:0 0 8px;font-size:18px;color:#f1f5f9;">${lines.length === 1 ? 'Your mint is queued' : `${lines.length} mints are queued`}</h2>
              <p style="margin:0 0 18px;color:#94a3b8;font-size:14px;">Your completion was recorded and the mint is safely in the queue. This pass hit a temporary problem, but automatic retries continue in the background &mdash; there is nothing you need to do. You will only hear from us again once it goes through.</p>
              <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0">${rowsHtml}</table>
              <p style="margin:20px 0 0;"><a href="${escapeHtml(lines[0].link)}" style="color:#38bdf8;text-decoration:none;font-size:14px;">View in tracker &rarr;</a></p>`;
          }

          const dedupBase = `${kind}:${userId}:${list.map((o) => `${o.workItemId}:${o.attempts}`).sort().join(',')}`;
          const idempotencyKey = `mint-notify-${createHash('sha256').update(dedupBase).digest('hex').slice(0, 32)}`;

          const result = await emailClient.sendTransactional({
            to: email,
            subject,
            html: buildEmailShell(subject, bodyHtml),
            idempotencyKey,
          });
          if (result?.id) {
            summary.sent++;
          } else {
            summary.failures++;
          }
        } catch (err: unknown) {
          summary.failures++;
          console.warn(
            '[mint-notifications] dispatch failed for recipient:',
            err instanceof Error ? err.message : err
          );
        }
      }
    }
    return summary;
  } catch (err: unknown) {
    console.warn(
      '[mint-notifications] notification pass failed:',
      err instanceof Error ? err.message : err
    );
    summary.failures++;
    return summary;
  }
}
