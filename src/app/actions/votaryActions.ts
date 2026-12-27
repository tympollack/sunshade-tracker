'use server';

import { createServiceClient as createCanopyServiceClient } from '@digitalcanopy/supabase/server';
import { createServerClient } from '@/lib/supabase-server';
import {
  computeVotaryStanceDistribution,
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
 * Never returns raw voter identifiers or locked blind-commit scores.
 */
export async function getVotarySentimentAction(params: {
  pollId?: string | null;
  patchworkPortId?: string | null;
}): Promise<{
  success: boolean;
  found: boolean;
  summary: VotaryStanceSummary | null;
  error: string | null;
}> {
  const rawPollId = params.pollId?.trim() || null;
  const rawPortId = params.patchworkPortId?.trim() || null;

  if (!rawPollId && !rawPortId) {
    return { success: true, found: false, summary: null, error: null };
  }

  try {
    const valerie = getValerieServiceClient();
    if (!valerie) {
      return { success: true, found: false, summary: null, error: null };
    }

    let resolvedPollId = rawPollId;
    let auditStatus: string | null = null;
    let resolvedPortId: string | null = rawPortId;

    // 1. Resolve via valerie.ad_compliance_audits if linked by patchwork_port_id
    if (rawPortId) {
      const { data: audit, error: auditErr } = await valerie
        .from('ad_compliance_audits')
        .select('id, patchwork_port_id, decomposed_poll_id, status')
        .eq('patchwork_port_id', rawPortId)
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

    // 2. Fetch poll metadata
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

    // 3. Fetch responses (aggregate server-side; never return raw voter IDs)
    const { data: responses, error: respErr } = await valerie
      .from('poll_responses')
      .select('likert_score, confidence_score, locked_until')
      .eq('poll_id', resolvedPollId);

    if (respErr) {
      return {
        success: false,
        found: false,
        summary: null,
        error: `Failed to load Votary stance responses: ${respErr.message}`,
      };
    }

    // 4. Fetch sealed sovereign decree if one exists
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

    const distribution = computeVotaryStanceDistribution(
      Array.isArray(responses) ? responses : [],
      Date.now(),
      decree ? Number(decree.calibrated_consensus_share) : null
    );

    // 5. Check whether authenticated caller has cast a stance
    let isAuthenticated = false;
    let hasCastStance = false;
    try {
      const supabase = await createServerClient();
      const authRes = await supabase?.auth?.getUser?.();
      const user = authRes?.data?.user ?? null;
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
    } catch {
      // Unauthenticated / non-cookie context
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
