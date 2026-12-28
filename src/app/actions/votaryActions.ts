'use server';

import { createServiceClient as createCanopyServiceClient } from '@digitalcanopy/supabase/server';
import { createServerClient } from '@/lib/supabase-server';
import { supabaseAdmin } from '@/lib/db';
import { fetchAllRows } from '@/lib/services/postgrest-pagination';
import {
  computeVotaryStanceDistribution,
  resolveVotaryLinkage,
  type VotaryStanceSummary,
} from '@/lib/services/votaryService';

const VALERIE_BASE_URL = 'https://valerie.sunshade.icu';

function getValerieServiceClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    return null;
  }
  return createCanopyServiceClient(url, key, {
    db: { schema: 'valerie' },
  });
}

function isMissingValerieObjectError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    code === 'PGRST106' ||
    msg.includes('does not exist') ||
    msg.includes('invalid schema')
  );
}

/**
 * Resolves live Votary consensus & bivariate stance distribution strictly on the server.
 * Requires authorized access to the owning tenant & linked work item so callers cannot
 * probe arbitrary Valerie poll identifiers through the service-role client.
 * Never returns raw voter identifiers or locked blind-commit scores.
 */
export async function getVotarySentimentAction(params: {
  tenantSlug?: string | null;
  itemId?: string | null;
  pollId?: string | null;
  patchworkPortId?: string | null;
}): Promise<{
  success: boolean;
  found: boolean;
  summary: VotaryStanceSummary | null;
  error: string | null;
}> {
  const cleanTenantSlug = params.tenantSlug?.replace(/^@/, '').trim() || '';
  const cleanItemId = params.itemId?.trim() || '';

  if (!cleanTenantSlug || !cleanItemId) {
    return {
      success: false,
      found: false,
      summary: null,
      error: 'Workspace and work item context are required to load Votary sentiment.',
    };
  }

  try {
    // 1. Resolve tenant & verify caller read access (public workspace OR authenticated member/owner)
    const { data: tenant, error: tenantErr } = await supabaseAdmin
      .from('tenants')
      .select('id, slug, tier, owner_id, metadata')
      .eq('slug', cleanTenantSlug)
      .is('deleted_at', null)
      .maybeSingle();

    if (tenantErr || !tenant) {
      return {
        success: false,
        found: false,
        summary: null,
        error: tenantErr?.message || `Workspace "@${cleanTenantSlug}" not found.`,
      };
    }

    const isPublic =
      tenant.slug === 'sunshade' ||
      tenant.tier === 'demo' ||
      Boolean(tenant.metadata?.is_public);

    let user: any = null;
    try {
      const supabase = await createServerClient();
      const authRes = await supabase?.auth?.getUser?.();
      user = authRes?.data?.user ?? null;
    } catch {
      user = null;
    }

    let hasAccess = isPublic;
    if (!hasAccess && user) {
      if (tenant.owner_id === user.id) {
        hasAccess = true;
      } else {
        const { data: member, error: memberErr } = await supabaseAdmin
          .from('tenant_members')
          .select('role')
          .eq('tenant_id', tenant.id)
          .eq('user_id', user.id)
          .maybeSingle();
        if (memberErr) {
          return {
            success: false,
            found: false,
            summary: null,
            error: `Failed to verify workspace membership: ${memberErr.message}`,
          };
        }
        hasAccess = Boolean(member);
      }
    }

    if (!hasAccess) {
      return {
        success: false,
        found: false,
        summary: null,
        error: 'Unauthorized: Access denied for this workspace.',
      };
    }

    // 2. Load the work item strictly inside the authorized tenant and derive linkage server-side
    const { data: item, error: itemErr } = await supabaseAdmin
      .from('work_items')
      .select('id, tenant_id, metadata')
      .eq('id', cleanItemId)
      .eq('tenant_id', tenant.id)
      .is('deleted_at', null)
      .maybeSingle();

    if (itemErr) {
      return {
        success: false,
        found: false,
        summary: null,
        error: `Failed to load work item linkage: ${itemErr.message}`,
      };
    }

    if (!item) {
      return {
        success: false,
        found: false,
        summary: null,
        error: 'Work item not found in workspace.',
      };
    }

    const linkage = resolveVotaryLinkage(item.metadata);
    let resolvedPollId = linkage.pollId;
    const rawPortId = linkage.patchworkPortId;

    if (!resolvedPollId && !rawPortId) {
      return { success: true, found: false, summary: null, error: null };
    }

    // 2b. Verify workspace entitlement for Project Valerie ecosystem linkage
    // (mirrors src/app/api/v1/webhooks/ecosystem/route.ts so arbitrary tenants cannot
    // dereference Valerie records via ingested metadata links)
    const isEcosystemAllowed =
      tenant.slug === 'pym-energy' ||
      tenant.slug === 'sunshade' ||
      tenant.tier === 'demo' ||
      Boolean(tenant.metadata?.ecosystem_enabled);

    if (!isEcosystemAllowed) {
      return {
        success: false,
        found: false,
        summary: null,
        error: `Unauthorized: Workspace "@${tenant.slug}" is not enabled for Project Valerie ecosystem links.`,
      };
    }

    const valerie = getValerieServiceClient();
    if (!valerie) {
      return { success: true, found: false, summary: null, error: null };
    }

    let auditStatus: string | null = null;
    let resolvedPortId: string | null = rawPortId;

    // 3. Resolve via valerie.ad_compliance_audits if linked by patchwork_port_id
    // Restrict strictly to publicly visible statuses matching Valerie RLS (`ad_compliance_audits_select`).
    if (rawPortId) {
      const { data: audit, error: auditErr } = await valerie
        .from('ad_compliance_audits')
        .select('id, patchwork_port_id, decomposed_poll_id, status')
        .eq('patchwork_port_id', rawPortId)
        .in('status', ['NORMALIZED', 'DELIBERATING', 'RESOLVED'])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (auditErr) {
        if (isMissingValerieObjectError(auditErr)) {
          return { success: true, found: false, summary: null, error: null };
        }
        return {
          success: false,
          found: false,
          summary: null,
          error: `Failed to query Valerie compliance audit: ${auditErr.message}`,
        };
      }

      if (audit) {
        auditStatus = audit.status || null;
        resolvedPortId = audit.patchwork_port_id || rawPortId;
        if (!resolvedPollId && audit.decomposed_poll_id) {
          resolvedPollId = audit.decomposed_poll_id;
        }
      }
    }

    if (!resolvedPollId) {
      return { success: true, found: false, summary: null, error: null };
    }

    // 4. Fetch poll metadata and public sealed decree (if any) before reading responses
    const { data: poll, error: pollErr } = await valerie
      .from('polls')
      .select('id, question_text, is_active')
      .eq('id', resolvedPollId)
      .maybeSingle();

    if (pollErr) {
      if (isMissingValerieObjectError(pollErr)) {
        return { success: true, found: false, summary: null, error: null };
      }
      return {
        success: false,
        found: false,
        summary: null,
        error: `Failed to fetch Votary poll: ${pollErr.message}`,
      };
    }

    if (!poll) {
      return { success: true, found: false, summary: null, error: null };
    }

    // 4b. Fetch sealed sovereign decree (public read per Valerie RLS)
    const { data: decree, error: decreeErr } = await valerie
      .from('sovereign_decrees')
      .select('id, decree_title, calibrated_consensus_share, verified_citizen_count, merkle_root_hash, status')
      .eq('poll_id', resolvedPollId)
      .maybeSingle();

    if (decreeErr && !isMissingValerieObjectError(decreeErr)) {
      return {
        success: false,
        found: false,
        summary: null,
        error: `Failed to fetch sovereign decree: ${decreeErr.message}`,
      };
    }

    // Mirror Valerie RLS (`valerie_polls: authenticated read active`): never expose inactive
    // polls unless backed by a public sovereign decree.
    if (!poll.is_active && !decree) {
      return { success: true, found: false, summary: null, error: null };
    }

    // 5. Fetch ALL responses paginated past PostgREST 1,000-row cap (never return raw voter IDs)
    const responsesQuery = valerie
      .from('poll_responses')
      .select('id, likert_score, confidence_score, locked_until')
      .eq('poll_id', resolvedPollId)
      .order('id', { ascending: true });

    const { data: responses, error: respErr } = await fetchAllRows(responsesQuery);

    if (respErr) {
      return {
        success: false,
        found: false,
        summary: null,
        error: `Failed to load Votary stance responses: ${respErr.message}`,
      };
    }

    const distribution = computeVotaryStanceDistribution(
      Array.isArray(responses) ? responses : [],
      Date.now(),
      decree ? Number(decree.calibrated_consensus_share) : null
    );

    // 7. Check whether authenticated caller has cast a stance
    let isAuthenticated = false;
    let hasCastStance = false;
    if (user?.id) {
      isAuthenticated = true;
      const { data: existingVote, error: voteErr } = await valerie
        .from('poll_responses')
        .select('id')
        .eq('poll_id', resolvedPollId)
        .eq('user_id', user.id)
        .limit(1)
        .maybeSingle();
      if (!voteErr && existingVote) {
        hasCastStance = true;
      }
    }

    const decreeShareRaw = decree ? Number(decree.calibrated_consensus_share) : 0;
    const decreeSharePct =
      decreeShareRaw <= 1
        ? Number((decreeShareRaw * 100).toFixed(1))
        : Number(decreeShareRaw.toFixed(1));

    const summary: VotaryStanceSummary = {
      pollId: poll.id,
      questionText: poll.question_text,
      auditStatus,
      patchworkPortId: resolvedPortId,
      ...distribution,
      decree: decree
        ? {
            id: decree.id,
            title: decree.decree_title,
            status: decree.status,
            consensusSharePct: decreeSharePct,
            verifiedCitizenCount: Number(decree.verified_citizen_count || 0),
            merkleRootHash: decree.merkle_root_hash,
            downloadUrl: `${VALERIE_BASE_URL}/decrees/${encodeURIComponent(decree.id)}/pdf`,
          }
        : null,
      hasCastStance,
      isAuthenticated,
      castStanceUrl: `${VALERIE_BASE_URL}/polls/${encodeURIComponent(poll.id)}`,
    };

    return { success: true, found: true, summary, error: null };
  } catch (err: any) {
    return {
      success: false,
      found: false,
      summary: null,
      error: err?.message || 'Unexpected error loading Votary sentiment.',
    };
  }
}
