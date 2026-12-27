export interface VotaryRawResponse {
  likert_score: number;
  confidence_score: number;
  locked_until?: string | null;
}

export interface VotaryDecreeSummary {
  id: string;
  title: string;
  status: string;
  consensusSharePct: number;
  verifiedCitizenCount: number;
  merkleRootHash: string;
  downloadUrl: string;
}

export interface VotaryStanceSummary {
  pollId: string;
  questionText: string;
  auditStatus: string | null;
  patchworkPortId: string | null;
  sampleCount: number;
  isLocked: boolean;
  lockboxExpiresAt: string | null;
  bedrockSupportPct: number;
  bedrockDissentPct: number;
  equilibriumPct: number;
  skepticismPct: number;
  consensusSharePct: number;
  marginOfErrorPct: number | null;
  supermajorityReached: boolean;
  decree: VotaryDecreeSummary | null;
  hasCastStance: boolean;
  isAuthenticated: boolean;
  castStanceUrl: string;
}

export interface StanceDistributionResult {
  sampleCount: number;
  isLocked: boolean;
  lockboxExpiresAt: string | null;
  bedrockSupportPct: number;
  bedrockDissentPct: number;
  equilibriumPct: number;
  skepticismPct: number;
  consensusSharePct: number;
  marginOfErrorPct: number | null;
  supermajorityReached: boolean;
}

export interface VotaryLinkage {
  pollId: string | null;
  patchworkPortId: string | null;
}

function normalizeLinkageId(val: unknown): string | null {
  if (typeof val === 'string' && val.trim()) return val.trim();
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  return null;
}

/**
 * Shared resolver extracting Valerie poll and PatchWork port linkage from work item metadata.
 * Supports explicit `votary_poll_id`, ecosystem webhook items (`ecosystem_source: 'valerie'` + `poll_id`),
 * and `patchwork_port_id`.
 */
export function resolveVotaryLinkage(metadata?: Record<string, any> | null): VotaryLinkage {
  if (!metadata || typeof metadata !== 'object') {
    return { pollId: null, patchworkPortId: null };
  }
  const explicitPollId = normalizeLinkageId(metadata.votary_poll_id);
  const ecosystemSource =
    typeof metadata.ecosystem_source === 'string'
      ? metadata.ecosystem_source.trim().toLowerCase()
      : '';
  const webhookPollId =
    ecosystemSource === 'valerie' ? normalizeLinkageId(metadata.poll_id) : null;
  const patchworkPortId = normalizeLinkageId(metadata.patchwork_port_id);

  return {
    pollId: explicitPollId || webhookPollId,
    patchworkPortId,
  };
}

const BEDROCK_CONFIDENCE_THRESHOLD = 70;
const EQUILIBRIUM_CONFIDENCE_THRESHOLD = 40;
const SUPERMAJORITY_PCT = 70;

/**
 * Computes bivariate stance distribution and simple-random-sample margin of error
 * while honoring Valerie's 24-hour blind commit lockbox. When any response has a future
 * `locked_until`, stance percentages are withheld (all 0) until reveal.
 */
export function computeVotaryStanceDistribution(
  responses: VotaryRawResponse[],
  nowMs: number = Date.now(),
  decreeConsensusShare?: number | null
): StanceDistributionResult {
  const valid = Array.isArray(responses) ? responses : [];
  const sampleCount = valid.length;

  let latestLockMs = 0;
  for (const r of valid) {
    if (!r?.locked_until) continue;
    const ms = new Date(r.locked_until).getTime();
    if (!Number.isNaN(ms) && ms > nowMs && ms > latestLockMs) {
      latestLockMs = ms;
    }
  }

  const isLocked = latestLockMs > nowMs;
  // Simple binomial worst-case sampling approximation (p=0.5, z=1.96); not Census MRP post-stratified.
  const marginOfErrorPct =
    sampleCount > 0
      ? Number((1.96 * Math.sqrt(0.25 / sampleCount) * 100).toFixed(1))
      : null;

  if (sampleCount === 0 || isLocked) {
    return {
      sampleCount,
      isLocked,
      lockboxExpiresAt: isLocked ? new Date(latestLockMs).toISOString() : null,
      bedrockSupportPct: 0,
      bedrockDissentPct: 0,
      equilibriumPct: 0,
      skepticismPct: 0,
      consensusSharePct: 0,
      marginOfErrorPct,
      supermajorityReached: false,
    };
  }

  let bedrockSupport = 0;
  let bedrockDissent = 0;
  let equilibrium = 0;
  let skepticism = 0;

  for (const r of valid) {
    const likert = Number(r.likert_score ?? 0);
    const confidence = Number(r.confidence_score ?? 0);

    if (confidence < EQUILIBRIUM_CONFIDENCE_THRESHOLD) {
      skepticism++;
    } else if (likert > 0 && confidence >= BEDROCK_CONFIDENCE_THRESHOLD) {
      bedrockSupport++;
    } else if (likert < 0 && confidence >= BEDROCK_CONFIDENCE_THRESHOLD) {
      bedrockDissent++;
    } else {
      equilibrium++;
    }
  }

  const toPct = (count: number) => Number(((count / sampleCount) * 100).toFixed(1));
  const bedrockSupportPct = toPct(bedrockSupport);
  const bedrockDissentPct = toPct(bedrockDissent);
  const equilibriumPct = toPct(equilibrium);
  const skepticismPct = toPct(skepticism);

  // Compare supermajority threshold using unrounded ratios so e.g. 142/203 (69.95%) never rounds up to pass.
  const rawComputedConsensusPct = (Math.max(bedrockSupport, bedrockDissent) / sampleCount) * 100;
  const rawConsensusSharePct =
    typeof decreeConsensusShare === 'number' && Number.isFinite(decreeConsensusShare)
      ? decreeConsensusShare <= 1
        ? decreeConsensusShare * 100
        : decreeConsensusShare
      : rawComputedConsensusPct;
  const consensusSharePct = Number(rawConsensusSharePct.toFixed(1));

  return {
    sampleCount,
    isLocked: false,
    lockboxExpiresAt: null,
    bedrockSupportPct,
    bedrockDissentPct,
    equilibriumPct,
    skepticismPct,
    consensusSharePct,
    marginOfErrorPct,
    supermajorityReached: rawConsensusSharePct >= SUPERMAJORITY_PCT,
  };
}

/**
 * Formats remaining milliseconds as HH:MM:SS for blind commit lockbox countdown.
 */
export function formatLockboxCountdown(expiresAtIso: string, nowMs: number = Date.now()): string {
  const targetMs = new Date(expiresAtIso).getTime();
  if (Number.isNaN(targetMs) || targetMs <= nowMs) return '00:00:00';
  const totalSec = Math.floor((targetMs - nowMs) / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return [hours, mins, secs].map((n) => String(n).padStart(2, '0')).join(':');
}
