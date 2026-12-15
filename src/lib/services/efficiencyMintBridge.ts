import { hasVerifiableArtifactProof } from '@/lib/services/valueLedgerService';
import { isItemCompletedInSettings } from '@/lib/sprint-utils';
import { getHubBaseUrl } from '@/lib/env';
import type { ProjectSettings } from '@/types/tracker';
import type {
  WorkItemWithProjectMode,
  DualStreamMintResult,
  EfficiencyMintSummary,
  AttestMintParams,
  BountyAttestationPayload,
} from '@/types/statements';

export const TOKEN_PER_HOUR = 60000; // Calibrated: 20 hrs = 1,200,000 tokens (1,000 tokens/min)
export const TRIAGE_UPKEEP_HOURS_PER_ITEM = 0.05; // 3 min
export const AUTONOMOUS_BOUNTY_HOURS_PER_ITEM = 0.20; // 12 min
export const SYSTEM_ECOSYSTEM_POOL_USER_ID = '00000000-0000-0000-0000-000000000000';
export const SYSTEM_ECOSYSTEM_POOL_WALLET_ID = 'SYSTEM_ECOSYSTEM_POOL';
export const DEFAULT_HOURLY_VALUATION_USD = 125;
export const DEFAULT_PATRONAGE_UPKEEP_SLICE = 2500;
export const DEFAULT_PATRONAGE_ALPHA = 2.8;

const COMPLETION_STATUSES = new Set(['complete', 'completed', 'done', 'closed', 'resolved']);

/**
 * Calculates the dual-stream token mint allocation for a given work item.
 *
 * Anti-Chore Farming and Dual Recipient Rules:
 * 1. Personal organizer items ('personal_organizer') are strictly excluded from all minting
 *    (both Upkeep and Bounty streams = 0 tokens).
 * 2. Incompleted items are not eligible for minting.
 * 3. Stream A (Ecosystem Upkeep):
 *    - Backlog Triage / Sync credit (0.05 hrs = 3,000 tokens)
 *    - Minted to SYSTEM_ECOSYSTEM_POOL (funds future public bounties)
 * 4. Stream B (Personal Execution Bounty):
 *    - Autonomous Review & Dev Cycles (0.20 hrs = 12,000 tokens baseline)
 *    - Strictly requires verifiable artifact proof (commit_sha, pr_url, zkp_attestation_id, or ai_usage_logs)
 *    - Scaled by neglect_multiplier M_neglect (default 1.0)
 *    - Minted to assignee's personal wallet
 */
export function calculateItemEfficiencyYield(
  item: WorkItemWithProjectMode,
  projectSettings?: ProjectSettings | Record<string, any> | null
): DualStreamMintResult {
  const ledgerMode = item.project_ledger_mode || 'standard_workspace';
  const effectiveSettings = projectSettings || (item as any)?.project_settings;
  const status = String(item.status || '').toLowerCase().trim();
  const isCompleted = effectiveSettings
    ? isItemCompletedInSettings(item.status, effectiveSettings as ProjectSettings)
    : COMPLETION_STATUSES.has(status);

  if (ledgerMode === 'personal_organizer') {
    return {
      upkeepHours: 0,
      upkeepTokens: 0,
      bountyHours: 0,
      bountyTokens: 0,
      neglectMultiplier: 1.0,
      hasArtifactProof: false,
      isEligibleForUpkeep: false,
      isEligibleForBounty: false,
      reason: 'Personal organizer items are strictly excluded from sovereign token minting.',
    };
  }

  if (!isCompleted) {
    return {
      upkeepHours: 0,
      upkeepTokens: 0,
      bountyHours: 0,
      bountyTokens: 0,
      neglectMultiplier: 1.0,
      hasArtifactProof: false,
      isEligibleForUpkeep: false,
      isEligibleForBounty: false,
      reason: 'Work item is not in completed status.',
    };
  }

  // Stream A: Ecosystem Upkeep
  const upkeepHours = TRIAGE_UPKEEP_HOURS_PER_ITEM;
  const upkeepTokens = Math.round(upkeepHours * TOKEN_PER_HOUR); // 3,000 tokens

  // Stream B: Personal Execution Bounty
  const proof = hasVerifiableArtifactProof(item);
  const rawNeglect = Number(item.metadata?.neglect_multiplier ?? 1.0);
  // Neglect multiplier clamped to [1.0, 3.0] (3x maximum capacity yield cap) to prevent artificial inflation
  const neglectMultiplier =
    !Number.isFinite(rawNeglect) || rawNeglect < 1.0
      ? 1.0
      : Math.min(3.0, Number(rawNeglect.toFixed(4)));

  if (!proof.hasArtifactProof) {
    return {
      upkeepHours,
      upkeepTokens,
      bountyHours: 0,
      bountyTokens: 0,
      neglectMultiplier,
      hasArtifactProof: false,
      isEligibleForUpkeep: true,
      isEligibleForBounty: false,
      reason: 'Artifact proof (commit, PR, ZKP, or AI logs) required for personal bounty minting.',
    };
  }

  const bountyHours = AUTONOMOUS_BOUNTY_HOURS_PER_ITEM;
  const bountyTokens = Math.round(bountyHours * TOKEN_PER_HOUR * neglectMultiplier);

  return {
    upkeepHours,
    upkeepTokens,
    bountyHours,
    bountyTokens,
    neglectMultiplier,
    hasArtifactProof: true,
    proofType: proof.proofType,
    proofRef: proof.proofRef,
    isEligibleForUpkeep: true,
    isEligibleForBounty: true,
  };
}

/**
 * Aggregates dual-stream token mint summary for a collection of workspace items.
 */
export function calculateTenantEfficiencyMintSummary(
  items: WorkItemWithProjectMode[]
): EfficiencyMintSummary {
  let totalUpkeepTokens = 0;
  let totalBountyTokens = 0;
  let eligibleItemsCount = 0;

  for (const item of items) {
    const yieldRes = calculateItemEfficiencyYield(item);
    if (yieldRes.isEligibleForUpkeep || yieldRes.isEligibleForBounty) {
      eligibleItemsCount++;
      totalUpkeepTokens += yieldRes.upkeepTokens;
      totalBountyTokens += yieldRes.bountyTokens;
    }
  }

  return {
    totalUpkeepTokens,
    totalBountyTokens,
    totalMintedTokens: totalUpkeepTokens + totalBountyTokens,
    ecosystemPoolAddress: SYSTEM_ECOSYSTEM_POOL_USER_ID,
    eligibleItemsCount,
  };
}

export class BountyAttestationError extends Error {
  public readonly httpStatus?: number;
  public readonly status?: 'deferred' | 'refused' | 'failed';
  public readonly outboxId?: string;

  constructor(
    message: string,
    options?: {
      httpStatus?: number;
      status?: 'deferred' | 'refused' | 'failed';
      outboxId?: string;
    }
  ) {
    super(message);
    this.name = 'BountyAttestationError';
    this.httpStatus = options?.httpStatus;
    this.status = options?.status;
    this.outboxId = options?.outboxId;
  }
}

export function resolveBountyEngineBaseUrl(overrideUrl?: string): string {
  const raw = (
    overrideUrl ||
    process.env.BOUNTY_ENGINE_URL ||
    process.env.HUB_API_URL ||
    process.env.NEXT_PUBLIC_HUB_API_URL ||
    getHubBaseUrl()
  )
    .trim()
    .replace(/\/+$/, '');

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new BountyAttestationError(`Invalid Bounty Engine base URL: "${raw}"`, {
      status: 'failed',
    });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BountyAttestationError(
      `Unsupported Bounty Engine protocol "${parsed.protocol}"; expected http: or https:.`,
      { status: 'failed' }
    );
  }

  return parsed.toString().replace(/\/+$/, '');
}

export function resolveBountyEngineServiceToken(overrideToken?: string): string | null {
  const candidates = [
    overrideToken,
    process.env.BOUNTY_ENGINE_SERVICE_TOKEN,
    process.env.BOUNTY_ENGINE_API_KEY,
    process.env.ENGINE_API_KEY,
    process.env.SUNSHADE_INTERNAL_SERVICE_TOKEN,
    process.env.INTERNAL_SERVICE_TOKEN,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

function parseFiniteNumberOrNull(val: unknown): number | null {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

/**
 * Builds the raw domain-fact attestation payload for the Bounty Engine gateway.
 * Strictly binds identity fields to the verified item so callers cannot redirect rewards,
 * and leaves token/multiplier calculations (`bounty_hours`, `upkeep_hours`, `M_neglect`) to the Bounty Engine.
 */
export function buildBountyAttestationPayload(
  item: WorkItemWithProjectMode,
  params?: Partial<AttestMintParams>
): BountyAttestationPayload {
  const proof = hasVerifiableArtifactProof(item);
  const rawStoryPoints = item.metadata?.story_points ?? item.metadata?.points;
  const rawComplexity = item.metadata?.complexity;

  return {
    work_item_id: item.id,
    tenant_id: item.tenant_id ?? null,
    project_id: item.project_id ?? null,
    assignee: item.assignee ?? null,
    recipient_user_id: item.assignee_id ?? null,
    story_points: parseFiniteNumberOrNull(rawStoryPoints),
    complexity: parseFiniteNumberOrNull(rawComplexity),
    item_type: item.item_type ?? item.metadata?.item_type ?? null,
    artifact_ref: proof.proofRef ?? null,
    artifact_type: proof.proofType ?? null,
    external_ref_id: item.external_ref_id ?? null,
    project_ledger_mode: item.project_ledger_mode || 'standard_workspace',
    metadata: {
      ...(item.metadata || {}),
      ...(params?.metadata || {}),
      attested_via: 'sunshade_tracker_bounty_gateway',
    },
  };
}

/**
 * Attests a completed work item through the Bounty Engine gateway (`POST /api/v1/bounties/attest`).
 */
export async function attestAndMintEfficiencyYield(
  supabaseClient: any,
  item: WorkItemWithProjectMode,
  params?: Partial<AttestMintParams>
): Promise<{
  status: string;
  reason?: string;
  error?: string;
  attestation?: any;
  payload?: BountyAttestationPayload;
  yieldResult: DualStreamMintResult;
}> {
  const yieldResult = calculateItemEfficiencyYield(item, params?.projectSettings);

  if (!yieldResult.isEligibleForUpkeep && !yieldResult.isEligibleForBounty) {
    return {
      status: 'skipped' as const,
      reason: yieldResult.reason,
      yieldResult,
    };
  }

  const hasExplicitGatewayConfig = Boolean(
    params?.fetchFn ||
      params?.bountyEngineUrl ||
      params?.serviceToken ||
      process.env.BOUNTY_ENGINE_URL ||
      process.env.HUB_API_URL ||
      process.env.BOUNTY_ENGINE_SERVICE_TOKEN ||
      process.env.BOUNTY_ENGINE_API_KEY ||
      process.env.ENGINE_API_KEY ||
      process.env.SUNSHADE_INTERNAL_SERVICE_TOKEN ||
      process.env.INTERNAL_SERVICE_TOKEN
  );

  if (process.env.NODE_ENV === 'test' && !hasExplicitGatewayConfig) {
    return {
      status: 'skipped' as const,
      reason: 'Bounty Engine attestation gateway not configured in test environment.',
      yieldResult,
    };
  }

  const payload = buildBountyAttestationPayload(item, params);
  const baseUrl = resolveBountyEngineBaseUrl(params?.bountyEngineUrl);
  const serviceToken = resolveBountyEngineServiceToken(params?.serviceToken);

  if (!serviceToken) {
    throw new BountyAttestationError(
      'Bounty Engine internal service token is not configured (set BOUNTY_ENGINE_API_KEY or SUNSHADE_INTERNAL_SERVICE_TOKEN).',
      { status: 'failed' }
    );
  }

  const fetchImpl = params?.fetchFn || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new BountyAttestationError('Fetch implementation unavailable for Bounty Engine attestation.', {
      status: 'failed',
    });
  }

  const timeoutMs = params?.timeoutMs ?? 10_000;
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}/api/v1/bounties/attest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${serviceToken}`,
        'Idempotency-Key': `complete:${payload.work_item_id}`,
        'X-Sunshade-Source': 'sunshade-tracker',
      },
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: controller.signal,
    });
  } catch (err: any) {
    if (err?.name === 'AbortError' || controller.signal.aborted) {
      throw new BountyAttestationError(
        `Bounty Engine attestation request timed out after ${timeoutMs}ms`,
        { status: 'deferred' }
      );
    }
    throw new BountyAttestationError(
      `Bounty Engine attestation network failure: ${err?.message || 'Unknown fetch error'}`,
      { status: 'deferred' }
    );
  } finally {
    clearTimeout(timeoutHandle);
  }

  const data: any = await response.json().catch(() => null);

  if (!response.ok) {
    const msg =
      (typeof data?.error === 'string' && data.error.trim()) ||
      (typeof data?.reason === 'string' && data.reason.trim()) ||
      (typeof data?.message === 'string' && data.message.trim()) ||
      response.statusText ||
      `HTTP ${response.status}`;

    const mappedStatus: 'deferred' | 'refused' | 'failed' =
      response.status === 403 || response.status === 422
        ? 'refused'
        : response.status === 429 || response.status >= 500
        ? 'deferred'
        : 'failed';

    throw new BountyAttestationError(
      `Bounty Engine attestation failed (HTTP ${response.status}): ${msg}`,
      {
        httpStatus: response.status,
        status: mappedStatus,
      }
    );
  }

  const responseStatus = typeof data?.status === 'string' ? data.status : undefined;
  if (
    data?.success === false ||
    responseStatus === 'refused' ||
    responseStatus === 'deferred' ||
    responseStatus === 'failed'
  ) {
    return {
      status: responseStatus || 'failed',
      ...(data?.reason ? { reason: data.reason } : {}),
      ...(data?.error ? { error: data.error } : {}),
      payload,
      yieldResult,
    };
  }

  return {
    status: responseStatus || 'attested',
    attestation: data?.attestation ?? data,
    ...(data?.reason ? { reason: data.reason } : {}),
    payload,
    yieldResult,
  };
}

export interface AttributedPatronageParams {
  cumulativeUses: number;
  survivalRatio?: number;
  baseUpkeepSlice?: number;
  alpha?: number;
  invocations?: number;
}

/**
 * Usage-Attenuated Relevance Curve:
 * credit = Math.round(baseUpkeepSlice * (1 / (1 + alpha * Math.log(1 + cumulativeUses))) * survivalRatio)
 *
 * - Early invocations attribute ~1,000–2,500 $SHT (at baseUpkeepSlice = 2500, alpha = 2.8).
 * - High-volume mature utilities taper smoothly into a 10–100 $SHT active heartbeat.
 * - Refactored/dead code (survivalRatio === 0) or zero invocations yields 0.
 * - Never enforces a calendar expiration clock.
 */
export function calculateAttributedPatronage(params: AttributedPatronageParams): number {
  const rawSurvival = params.survivalRatio === undefined ? 1.0 : Number(params.survivalRatio);
  if (!Number.isFinite(rawSurvival) || rawSurvival <= 0) {
    return 0;
  }
  if (params.invocations !== undefined && params.invocations <= 0) {
    return 0;
  }

  const survivalRatio = Math.min(1.0, rawSurvival);
  const cumulativeUses = Math.max(0, Number(params.cumulativeUses) || 0);
  const baseUpkeepSlice =
    params.baseUpkeepSlice === undefined
      ? DEFAULT_PATRONAGE_UPKEEP_SLICE
      : Math.max(0, Number(params.baseUpkeepSlice) || 0);
  const alpha =
    params.alpha === undefined ? DEFAULT_PATRONAGE_ALPHA : Math.max(0, Number(params.alpha) || 0);

  const credit = Math.round(
    baseUpkeepSlice * (1 / (1 + alpha * Math.log(1 + cumulativeUses))) * survivalRatio
  );
  return Math.max(0, credit);
}

export interface EfficiencyStatementMintParams {
  tenantId: string;
  workItemId?: string | null;
  checkpointHash?: string | null;
  projectId?: string | null;
  grossRealizedValueUsd: number;
  hourlyValuationUsd?: number;
  artifactRefId?: string | null;
  builderUserId?: string | null;
  baseUpkeepSlice?: number;
  alpha?: number;
  metadata?: Record<string, any>;
}

export interface EfficiencyStatementMintResult {
  status: 'attested' | 'already_attested' | 'skipped';
  reason?: string;
  mintedTokens: number;
  walletId: string;
  computeCostDeductedUsd: number;
  netRealizedValueUsd: number;
  patronageCreditAwarded: number;
  attributedBuilderId: string | null;
  artifactRefId: string | null;
  survivalRatio: number | null;
  cumulativeUses: number | null;
  attestation?: any;
  ledgerEntry?: any;
}

function getSchemaClient(supabaseClient: any, schema: 'public' | 'tracker') {
  if (supabaseClient && typeof supabaseClient.schema === 'function') {
    return supabaseClient.schema(schema) || supabaseClient;
  }
  return supabaseClient;
}

function isUniqueViolation(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '').toLowerCase();
  return code === '23505' || msg.includes('duplicate key') || msg.includes('unique constraint');
}

function isMissingRpcError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '').toLowerCase();
  return (
    code === 'PGRST202' ||
    code === '42883' ||
    msg.includes('could not find the function') ||
    (msg.includes('function') && msg.includes('does not exist'))
  );
}

const artifactExecutionLocks = new Map<string, Promise<unknown>>();

async function withArtifactLock<T>(key: string | null, fn: () => Promise<T>): Promise<T> {
  if (!key) return fn();
  const prev = artifactExecutionLocks.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current, () => current);
  artifactExecutionLocks.set(key, chained);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (artifactExecutionLocks.get(key) === chained) {
      artifactExecutionLocks.delete(key);
    }
  }
}

/**
 * Deducts tracker.ai_usage_logs compute costs from gross realized value, checks idempotency,
 * mints 100% of verified upkeep tokens into public.hub_tokens_ledger under SYSTEM_ECOSYSTEM_POOL,
 * and attributes non-transferable Patronage Credits to the originating artifact builder.
 */
export async function mintTokensFromEfficiencyStatement(
  supabaseClient: any,
  params: EfficiencyStatementMintParams
): Promise<EfficiencyStatementMintResult> {
  const trackerClient = getSchemaClient(supabaseClient, 'tracker');
  const publicClient = getSchemaClient(supabaseClient, 'public');

  const workItemId = params.workItemId || null;
  const checkpointHash = params.checkpointHash ? String(params.checkpointHash).trim() : null;
  const artifactRefId =
    params.artifactRefId ||
    (typeof params.metadata?.artifact_ref_id === 'string' ? params.metadata.artifact_ref_id.trim() : null) ||
    null;

  if (!workItemId && !checkpointHash) {
    throw new Error('Either workItemId or checkpointHash is required for idempotent efficiency minting.');
  }

  // 1. Deduct tracker.ai_usage_logs compute costs from gross realized value (fail-closed on query error)
  let computeCostDeductedUsd = 0;
  const logsTable = trackerClient?.from?.('ai_usage_logs');
  if (logsTable && typeof logsTable.select === 'function') {
    let logsQuery: any = logsTable
      .select('compute_cost_usd, work_item_id, tenant_id')
      .eq('tenant_id', params.tenantId);
    if (workItemId && typeof logsQuery.eq === 'function') {
      logsQuery = logsQuery.eq('work_item_id', workItemId);
    }
    const { data: usageLogs, error: logsError } = await logsQuery;
    if (logsError) {
      throw new Error(`Failed to query ai_usage_logs compute costs: ${logsError.message}`);
    }
    for (const row of usageLogs || []) {
      const cost = Number(row?.compute_cost_usd ?? row?.cost_usd ?? 0);
      if (Number.isFinite(cost) && cost > 0) {
        computeCostDeductedUsd += cost;
      }
    }
  }

  computeCostDeductedUsd = Number(computeCostDeductedUsd.toFixed(6));
  const grossUsd = Math.max(0, Number(params.grossRealizedValueUsd) || 0);
  const netRealizedValueUsd = Number(Math.max(0, grossUsd - computeCostDeductedUsd).toFixed(6));
  const hourlyValuationUsd =
    params.hourlyValuationUsd && params.hourlyValuationUsd > 0
      ? params.hourlyValuationUsd
      : DEFAULT_HOURLY_VALUATION_USD;

  const upkeepTokens = Math.round((netRealizedValueUsd / hourlyValuationUsd) * TOKEN_PER_HOUR);

  if (upkeepTokens <= 0) {
    return {
      status: 'skipped',
      reason: 'Net realized value after AI compute cost deduction is zero or negative.',
      mintedTokens: 0,
      walletId: SYSTEM_ECOSYSTEM_POOL_WALLET_ID,
      computeCostDeductedUsd,
      netRealizedValueUsd,
      patronageCreditAwarded: 0,
      attributedBuilderId: null,
      artifactRefId,
      survivalRatio: null,
      cumulativeUses: null,
    };
  }

  // 2. Prefer single-transaction PostgreSQL RPC when available
  if (typeof publicClient?.rpc === 'function') {
    const rpcRes = await publicClient.rpc('mint_attributed_efficiency_upkeep', {
      p_tenant_id: params.tenantId,
      p_work_item_id: workItemId,
      p_checkpoint_hash: checkpointHash,
      p_project_id: params.projectId || null,
      p_upkeep_tokens: upkeepTokens,
      p_compute_cost_deducted: computeCostDeductedUsd,
      p_artifact_ref_id: artifactRefId,
      p_base_upkeep_slice: params.baseUpkeepSlice ?? DEFAULT_PATRONAGE_UPKEEP_SLICE,
      p_alpha: params.alpha ?? DEFAULT_PATRONAGE_ALPHA,
      p_metadata: {
        ...(params.metadata || {}),
        gross_realized_value_usd: grossUsd,
        compute_cost_deducted_usd: computeCostDeductedUsd,
        net_realized_value_usd: netRealizedValueUsd,
      },
    });

    if (rpcRes?.error) {
      if (!isMissingRpcError(rpcRes.error)) {
        throw new Error(`RPC mint_attributed_efficiency_upkeep failed: ${rpcRes.error.message}`);
      }
    } else if (rpcRes?.data?.status) {
      const att = rpcRes.data.attestation || {};
      if (rpcRes.data.status === 'already_attested') {
        return {
          status: 'already_attested',
          reason: 'Efficiency statement already attested.',
          mintedTokens: 0,
          walletId: SYSTEM_ECOSYSTEM_POOL_WALLET_ID,
          computeCostDeductedUsd,
          netRealizedValueUsd,
          patronageCreditAwarded: Number(att.patronage_credit_awarded || 0),
          attributedBuilderId: att.attributed_builder_id || null,
          artifactRefId: att.artifact_ref_id || artifactRefId,
          survivalRatio: att.metadata?.survival_ratio ?? null,
          cumulativeUses: att.metadata?.cumulative_uses ?? null,
          attestation: att,
        };
      }
      if (rpcRes.data.status === 'skipped') {
        return {
          status: 'skipped',
          reason: rpcRes.data.reason,
          mintedTokens: 0,
          walletId: SYSTEM_ECOSYSTEM_POOL_WALLET_ID,
          computeCostDeductedUsd,
          netRealizedValueUsd,
          patronageCreditAwarded: 0,
          attributedBuilderId: null,
          artifactRefId,
          survivalRatio: null,
          cumulativeUses: null,
        };
      }
      return {
        status: 'attested',
        mintedTokens: Number(rpcRes.data.minted_tokens ?? upkeepTokens),
        walletId: SYSTEM_ECOSYSTEM_POOL_WALLET_ID,
        computeCostDeductedUsd,
        netRealizedValueUsd,
        patronageCreditAwarded: Number(rpcRes.data.patronage_credit_awarded ?? att.patronage_credit_awarded ?? 0),
        attributedBuilderId: att.attributed_builder_id || null,
        artifactRefId: att.artifact_ref_id || artifactRefId,
        survivalRatio: att.metadata?.survival_ratio ?? null,
        cumulativeUses: att.metadata?.cumulative_uses ?? null,
        attestation: att,
      };
    }
  }

  // 3. Serialized table fallback with compensating rollback if ledger write fails
  return withArtifactLock(artifactRefId, async () => {
    const attestTable = publicClient.from('efficiency_mint_attestations');
    if (attestTable && typeof attestTable.select === 'function') {
      let existing: any = null;
      if (checkpointHash) {
        const q = attestTable.select('*').eq('checkpoint_hash', checkpointHash);
        const res = typeof q.maybeSingle === 'function' ? await q.maybeSingle() : await q;
        if (res?.error) {
          throw new Error(`Failed to check checkpoint attestation idempotency: ${res.error.message}`);
        }
        existing = Array.isArray(res?.data) ? res.data[0] : res?.data;
      } else if (workItemId) {
        let q: any = attestTable.select('*').eq('work_item_id', workItemId);
        if (typeof q.is === 'function') {
          q = q.is('checkpoint_hash', null);
        }
        const res = typeof q.maybeSingle === 'function' ? await q.maybeSingle() : await q;
        if (res?.error) {
          throw new Error(`Failed to check work item attestation idempotency: ${res.error.message}`);
        }
        const candidate = Array.isArray(res?.data) ? res.data[0] : res?.data;
        if (candidate && !candidate.checkpoint_hash) {
          existing = candidate;
        }
      }

      if (existing) {
        return {
          status: 'already_attested',
          reason: 'Efficiency statement already attested.',
          mintedTokens: 0,
          walletId: SYSTEM_ECOSYSTEM_POOL_WALLET_ID,
          computeCostDeductedUsd,
          netRealizedValueUsd,
          patronageCreditAwarded: Number(existing.patronage_credit_awarded || 0),
          attributedBuilderId: existing.attributed_builder_id || null,
          artifactRefId: existing.artifact_ref_id || artifactRefId,
          survivalRatio: existing.metadata?.survival_ratio ?? null,
          cumulativeUses: existing.metadata?.cumulative_uses ?? null,
          attestation: existing,
        };
      }
    }

    let attributedBuilderId: string | null = null;
    let patronageCreditAwarded = 0;
    let survivalRatio: number | null = null;
    let prevUses = 0;
    let nextCumulativeUses: number | null = null;
    let resolvedArtifactRow: any = null;

    let artifactIncremented = false;
    let reservedBaseUses = 0;

    const rollbackArtifactUse = async () => {
      if (artifactIncremented && artifactRefId && resolvedArtifactRow) {
        const artifactsTable = publicClient.from('infrastructure_artifacts');
        if (artifactsTable && typeof artifactsTable.update === 'function') {
          try {
            await artifactsTable
              .update({
                cumulative_uses: reservedBaseUses,
                updated_at: new Date().toISOString(),
              })
              .eq('artifact_ref_id', artifactRefId);
          } catch {
            // Best-effort rollback in non-transactional fallback
          }
        }
      }
    };

    if (artifactRefId) {
      const artifactsTable = publicClient.from('infrastructure_artifacts');

      if (artifactsTable && typeof artifactsTable.select === 'function') {
        const q = artifactsTable.select('*').eq('artifact_ref_id', artifactRefId);
        const res = typeof q.maybeSingle === 'function' ? await q.maybeSingle() : await q;
        if (res?.error) {
          throw new Error(`Failed to load infrastructure artifact ${artifactRefId}: ${res.error.message}`);
        }
        resolvedArtifactRow = Array.isArray(res?.data) ? res.data[0] : res?.data;
      }

      if (resolvedArtifactRow) {
        let currentBaseUses = Math.max(0, Number(resolvedArtifactRow.cumulative_uses ?? 0));
        survivalRatio = Number(resolvedArtifactRow.survival_ratio ?? 1.0);
        attributedBuilderId = resolvedArtifactRow.builder_user_id || params.builderUserId || null;

        let calculatedNextUses = currentBaseUses + 1;
        let retryCount = 0;
        let reserved = false;

        if (artifactsTable && typeof artifactsTable.update === 'function') {
          while (!reserved && retryCount < 3) {
            let updQuery: any = artifactsTable
              .update({
                cumulative_uses: calculatedNextUses,
                last_invoked_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              })
              .eq('artifact_ref_id', artifactRefId);

            if (typeof currentBaseUses === 'number' && typeof updQuery.eq === 'function') {
              updQuery = updQuery.eq('cumulative_uses', currentBaseUses);
            }
            if (typeof updQuery.select === 'function') {
              updQuery = updQuery.select();
            }

            const updRes = await updQuery;
            if (updRes?.error) {
              throw new Error(`Failed to update infrastructure artifact usage: ${updRes.error.message}`);
            }

            const rowsMatched = Array.isArray(updRes?.data) ? updRes.data.length : 1;
            if (rowsMatched > 0) {
              reserved = true;
              artifactIncremented = true;
            } else {
              retryCount++;
              const fetchQuery: any = artifactsTable
                .select('cumulative_uses, survival_ratio')
                .eq('artifact_ref_id', artifactRefId);
              const { data: freshArtifact } =
                typeof fetchQuery?.maybeSingle === 'function'
                  ? await fetchQuery.maybeSingle()
                  : typeof fetchQuery?.single === 'function'
                  ? await fetchQuery.single().catch(() => ({ data: null }))
                  : { data: null };
              if (freshArtifact) {
                currentBaseUses = Number(freshArtifact.cumulative_uses) || 0;
                if (freshArtifact.survival_ratio !== undefined) {
                  survivalRatio = Number(freshArtifact.survival_ratio);
                }
                calculatedNextUses = currentBaseUses + 1;
              } else {
                break;
              }
            }
          }

          if (!reserved) {
            throw new Error(`Failed to acquire concurrent reservation for artifact ${artifactRefId} after retries`);
          }
        }

        prevUses = currentBaseUses;
        reservedBaseUses = currentBaseUses;
        nextCumulativeUses = calculatedNextUses;

        patronageCreditAwarded = attributedBuilderId
          ? calculateAttributedPatronage({
              cumulativeUses: currentBaseUses,
              survivalRatio,
              baseUpkeepSlice: params.baseUpkeepSlice,
              alpha: params.alpha,
            })
          : 0;
      }
    }

    const ledgerMetadata: Record<string, any> = {
      ...(params.metadata || {}),
      wallet_id: SYSTEM_ECOSYSTEM_POOL_WALLET_ID,
      target_pool: SYSTEM_ECOSYSTEM_POOL_WALLET_ID,
      stream: checkpointHash ? `telemetry:${checkpointHash}` : 'system_ecosystem_pool',
      gross_realized_value_usd: grossUsd,
      compute_cost_deducted_usd: computeCostDeductedUsd,
      net_realized_value_usd: netRealizedValueUsd,
      ...(workItemId ? { work_item_id: workItemId } : {}),
      ...(checkpointHash ? { checkpoint_hash: checkpointHash } : {}),
      ...(artifactRefId && attributedBuilderId
        ? {
            attributed_builder_id: attributedBuilderId,
            artifact_ref_id: artifactRefId,
            patronage_credit_awarded: patronageCreditAwarded,
            survival_ratio: survivalRatio,
            cumulative_uses: nextCumulativeUses,
          }
        : {}),
    };

    let insertedAttestation: any = null;
    if (attestTable && typeof attestTable.insert === 'function') {
      const insertCall = attestTable.insert({
        work_item_id: workItemId,
        checkpoint_hash: checkpointHash,
        tenant_id: params.tenantId,
        project_id: params.projectId || null,
        artifact_ref_id: attributedBuilderId ? artifactRefId : null,
        attributed_builder_id: attributedBuilderId,
        upkeep_tokens_minted: upkeepTokens,
        patronage_credit_awarded: patronageCreditAwarded,
        compute_cost_deducted: computeCostDeductedUsd,
        metadata: ledgerMetadata,
        attested_at: new Date().toISOString(),
      });
      const insertRes =
        typeof insertCall.select === 'function'
          ? await insertCall.select().single()
          : await insertCall;

      if (insertRes?.error) {
        await rollbackArtifactUse();
        if (isUniqueViolation(insertRes.error)) {
          return {
            status: 'already_attested',
            reason: 'Concurrent attestation already recorded.',
            mintedTokens: 0,
            walletId: SYSTEM_ECOSYSTEM_POOL_WALLET_ID,
            computeCostDeductedUsd,
            netRealizedValueUsd,
            patronageCreditAwarded: 0,
            attributedBuilderId,
            artifactRefId,
            survivalRatio,
            cumulativeUses: nextCumulativeUses,
          };
        }
        throw new Error(`Failed to record efficiency attestation: ${insertRes.error.message}`);
      }
      insertedAttestation = insertRes?.data || insertRes;
    }

    const rollbackAttestation = async () => {
      if (insertedAttestation && attestTable && typeof attestTable.delete === 'function') {
        try {
          if (insertedAttestation.id) {
            await attestTable.delete().eq('id', insertedAttestation.id);
          } else if (checkpointHash) {
            await attestTable.delete().eq('checkpoint_hash', checkpointHash);
          } else if (workItemId) {
            await attestTable.delete().eq('work_item_id', workItemId);
          }
        } catch {
          // Best-effort rollback in non-transactional fallback
        }
      }
    };

    try {
      const ledgerTable = publicClient.from('hub_tokens_ledger');
      let insertedLedger: any = null;
      if (ledgerTable && typeof ledgerTable.insert === 'function') {
        const ledgerInsert = ledgerTable.insert({
          user_id: SYSTEM_ECOSYSTEM_POOL_USER_ID,
          token_class: 'work_rebate_token',
          transaction_type: 'ECOSYSTEM_UPKEEP_MINT',
          amount: upkeepTokens,
          description: 'Verified Ecosystem Upkeep Mint into SYSTEM_ECOSYSTEM_POOL',
          metadata: ledgerMetadata,
        });
        const ledgerRes =
          typeof ledgerInsert.select === 'function'
            ? await ledgerInsert.select().single()
            : await ledgerInsert;

        if (ledgerRes?.error) {
          throw new Error(`Failed to mint upkeep tokens to hub_tokens_ledger: ${ledgerRes.error.message}`);
        }
        insertedLedger = ledgerRes?.data || ledgerRes;
      }

      return {
        status: 'attested',
        mintedTokens: upkeepTokens,
        walletId: SYSTEM_ECOSYSTEM_POOL_WALLET_ID,
        computeCostDeductedUsd,
        netRealizedValueUsd,
        patronageCreditAwarded,
        attributedBuilderId,
        artifactRefId,
        survivalRatio,
        cumulativeUses: nextCumulativeUses,
        attestation: insertedAttestation,
        ledgerEntry: insertedLedger,
      };
    } catch (err) {
      await rollbackArtifactUse();
      await rollbackAttestation();
      throw err;
    }
  });
}

/**
 * Non-blocking telemetry hook triggered when an infrastructure artifact (e.g. TOOL-GH-TRACKER)
 * automates a PR/commit sync on a work item.
 */
export async function recordArtifactTelemetry(
  artifactRefId: string,
  workItemId: string,
  options?: {
    supabaseClient?: any;
    tenantId?: string;
    projectId?: string | null;
    checkpointHash?: string;
    grossRealizedValueUsd?: number;
    metadata?: Record<string, any>;
  }
): Promise<EfficiencyStatementMintResult | null> {
  if (!artifactRefId || !workItemId) return null;

  let client = options?.supabaseClient;
  if (!client) {
    const { supabaseAdmin } = await import('@/lib/db');
    client = supabaseAdmin;
  }

  const checkpointHash = options?.checkpointHash || `telemetry:${artifactRefId}:${workItemId}`;
  const grossRealizedValueUsd =
    options?.grossRealizedValueUsd ?? TRIAGE_UPKEEP_HOURS_PER_ITEM * DEFAULT_HOURLY_VALUATION_USD; // $6.25 -> 3,000 $SHT

  try {
    return await mintTokensFromEfficiencyStatement(client, {
      tenantId: options?.tenantId || SYSTEM_ECOSYSTEM_POOL_USER_ID,
      workItemId,
      checkpointHash,
      projectId: options?.projectId || null,
      grossRealizedValueUsd,
      artifactRefId,
      metadata: {
        ...(options?.metadata || {}),
        telemetry_source: 'artifact_sync_hook',
        artifact_ref_id: artifactRefId,
      },
    });
  } catch (err) {
    console.warn('[efficiencyMintBridge] Non-blocking recordArtifactTelemetry failed:', err);
    return null;
  }
}

/**
 * Batches attestations for an array of work items.
 */
export async function batchAttestTenantEfficiency(
  supabaseClient: any,
  items: WorkItemWithProjectMode[],
  tenantId: string
) {
  const results = [];
  for (const item of items) {
    const yieldRes = calculateItemEfficiencyYield(item);
    if (yieldRes.isEligibleForUpkeep || yieldRes.isEligibleForBounty) {
      try {
        const res = await attestAndMintEfficiencyYield(supabaseClient, item, { tenantId });
        results.push({ itemId: item.id, ...res });
      } catch (err: any) {
        results.push({ itemId: item.id, status: 'error', error: err.message });
      }
    }
  }
  return results;
}
