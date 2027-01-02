import { hasVerifiableArtifactProof } from '@/lib/services/valueLedgerService';
import { getTenantMemberRecipients } from '@/lib/notifications';
import { isItemCompletedInSettings } from '@/lib/sprint-utils';
import type { ProjectSettings } from '@/types/tracker';
import type {
  WorkItemWithProjectMode,
  DualStreamMintResult,
  EfficiencyMintSummary,
  AttestMintParams,
  BountyAttestationPayload,
  MintAttestationOutboxRecord,
} from '@/types/statements';


// Supabase mock/query chains in this file are dynamically shaped by design:
// the production client types are deeply generic and the runtime code is
// deliberately defensive about chain shape. The escape hatch is consolidated
// into this single documented alias instead of scattered annotations; proper
// typing is tracked in STORY-TRK-LINT-BURNDOWN.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DynamicSupabaseChain = any;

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

export const OUTBOX_PENDING_LEASE_MS = 2 * 60 * 1000;

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '0.0.0.0' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local')
  );
}

export function resolveBountyEngineBaseUrl(overrideUrl?: string): string {
  const raw = (overrideUrl || process.env.BOUNTY_ENGINE_URL || '')
    .trim()
    .replace(/\/+$/, '');

  if (!raw) {
    throw new BountyAttestationError(
      'Bounty Engine URL is not configured (set BOUNTY_ENGINE_URL).',
      { status: 'failed' }
    );
  }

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

  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new BountyAttestationError(
      `Refusing insecure http: Bounty Engine URL "${parsed.origin}" for non-local host; https: is required.`,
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
    created_at: item.created_at ?? null,
    updated_at: item.updated_at ?? null,
    completed_at: item.completed_at ?? item.updated_at ?? null,
    metadata: {
      ...(item.metadata || {}),
      ...(params?.metadata || {}),
      attested_via: 'sunshade_tracker_bounty_gateway',
    },
  };
}

export function buildMintAttestationTransportPayload(
  payload: BountyAttestationPayload
): Record<string, unknown> {
  const metadata = payload.metadata || {};
  const proofRef: Record<string, unknown> = {};
  const artifactType = typeof payload.artifact_type === 'string' ? payload.artifact_type.trim() : '';
  const artifactRef = typeof payload.artifact_ref === 'string' ? payload.artifact_ref.trim() : '';

  if (artifactType && artifactRef) {
    if (artifactType === 'commit_sha') {
      proofRef.commit_sha = artifactRef;
    } else if (artifactType === 'pr_url') {
      if (/^\d+$/.test(artifactRef)) {
        proofRef.pr_number = artifactRef;
      } else {
        proofRef.pr_url = artifactRef;
      }
    } else if (artifactType === 'zkp_attestation_id') {
      proofRef.zkp_attestation_id = artifactRef;
    }
  }

  if (artifactType === 'ai_usage_logs' && Array.isArray(metadata.ai_usage_logs)) {
    proofRef.ai_usage_logs = metadata.ai_usage_logs;
  }

  const artifactRefId =
    typeof metadata.artifact_ref_id === 'string' && metadata.artifact_ref_id.trim().length > 0
      ? metadata.artifact_ref_id.trim()
      : null;
  const aiCostUsd = parseFiniteNumberOrNull(metadata.ai_cost_usd);

  return {
    work_item_id: payload.work_item_id,
    tenant_id: payload.tenant_id,
    project_id: payload.project_id,
    ledger_mode: payload.project_ledger_mode || 'standard_workspace',
    story_points: payload.story_points,
    complexity: payload.complexity,
    ...(payload.item_type ? { item_type: payload.item_type } : {}),
    assignee: payload.assignee,
    recipient_user_id: payload.recipient_user_id,
    artifact_ref_id: artifactRefId,
    ai_cost_usd: aiCostUsd ?? 0,
    proof_ref: proofRef,
    created_at: payload.created_at ?? null,
    updated_at: payload.updated_at ?? null,
    completed_at: payload.completed_at ?? null,
  };
}

/**
 * Computes the next retry timestamp using exponential backoff (1m, 2m, 4m, ... capped at 24h).
 */
export function computeNextRetryAt(attempts: number, now: Date = new Date()): string {
  const safeAttempts = Math.max(1, Math.floor(attempts || 1));
  const delayMs = Math.min(24 * 60 * 60 * 1000, 60_000 * Math.pow(2, safeAttempts - 1));
  return new Date(now.getTime() + delayMs).toISOString();
}

/**
 * Attempts cap for mint outbox retries. Under the exponential backoff above,
 * 12 attempts span roughly two to three days of retrying. Beyond the cap the
 * row transitions to terminal failure (`failed` with null next_retry_at, the
 * same representation used for parked rows) and is never picked up by the
 * drain again; manual retry remains the resurrection path.
 */
export const MINT_OUTBOX_MAX_ATTEMPTS = 12;

export function isMintOutboxTerminal(attempts: number): boolean {
  return attempts >= MINT_OUTBOX_MAX_ATTEMPTS;
}

function isMissingOutboxTableError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '');
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    /relation .*mint_attestation_outbox.* does not exist|could not find the table/i.test(msg)
  );
}

interface OutboxAttemptPrep {
  available: boolean;
  alreadyAttested: boolean;
  attempts: number;
  row: MintAttestationOutboxRecord | null;
}

async function prepareMintOutboxAttempt(
  supabaseClient: any,
  payload: BountyAttestationPayload
): Promise<OutboxAttemptPrep> {
  const trackerClient = getSchemaClient(supabaseClient, 'tracker');
  const table = trackerClient?.from?.('mint_attestation_outbox');

  if (!table || typeof table.select !== 'function' || typeof table.upsert !== 'function') {
    return { available: false, alreadyAttested: false, attempts: 1, row: null };
  }

  let selectQuery: any = table.select('*');
  if (typeof selectQuery?.eq === 'function') {
    selectQuery = selectQuery.eq('work_item_id', payload.work_item_id);
  }
  const selectRes =
    typeof selectQuery?.maybeSingle === 'function'
      ? await selectQuery.maybeSingle()
      : await selectQuery;

  if (selectRes?.error) {
    if (isMissingOutboxTableError(selectRes.error)) {
      console.warn(
        '[efficiencyMintBridge] Compatibility fallback: tracker.mint_attestation_outbox unavailable:',
        selectRes.error.message
      );
      return { available: false, alreadyAttested: false, attempts: 1, row: null };
    }
    throw new Error(`Failed to query mint_attestation_outbox: ${selectRes.error.message}`);
  }

  const existing: MintAttestationOutboxRecord | null = Array.isArray(selectRes?.data)
    ? selectRes.data[0] || null
    : selectRes?.data || null;

  if (existing && existing.status === 'attested') {
    return {
      available: true,
      alreadyAttested: true,
      attempts: Number(existing.attempts) || 1,
      row: existing,
    };
  }

  const nextAttempts = (Number(existing?.attempts) || 0) + 1;
  const now = new Date();
  const nowIso = now.toISOString();
  const leaseUntilIso = new Date(now.getTime() + OUTBOX_PENDING_LEASE_MS).toISOString();
  const upsertCall = table.upsert(
    {
      work_item_id: payload.work_item_id,
      tenant_id: payload.tenant_id,
      project_id: payload.project_id,
      payload,
      status: 'pending',
      attempts: nextAttempts,
      last_error: null,
      next_retry_at: leaseUntilIso,
      updated_at: nowIso,
    },
    { onConflict: 'work_item_id' }
  );

  const upsertQuery =
    typeof upsertCall?.select === 'function' ? upsertCall.select('*') : upsertCall;
  const upsertRes =
    typeof upsertQuery?.maybeSingle === 'function'
      ? await upsertQuery.maybeSingle()
      : await upsertQuery;

  if (upsertRes?.error) {
    if (isMissingOutboxTableError(upsertRes.error)) {
      console.warn(
        '[efficiencyMintBridge] Compatibility fallback: tracker.mint_attestation_outbox unavailable:',
        upsertRes.error.message
      );
      return { available: false, alreadyAttested: false, attempts: nextAttempts, row: null };
    }
    throw new Error(`Failed to upsert mint_attestation_outbox: ${upsertRes.error.message}`);
  }

  const savedRow: MintAttestationOutboxRecord | null = Array.isArray(upsertRes?.data)
    ? upsertRes.data[0] || null
    : upsertRes?.data || existing;

  return {
    available: true,
    alreadyAttested: false,
    attempts: nextAttempts,
    row: savedRow,
  };
}

async function finalizeMintOutboxSuccess(
  supabaseClient: any,
  workItemId: string
): Promise<MintAttestationOutboxRecord | null> {
  const trackerClient = getSchemaClient(supabaseClient, 'tracker');
  const table = trackerClient?.from?.('mint_attestation_outbox');
  if (!table || typeof table.update !== 'function') return null;

  const nowIso = new Date().toISOString();
  let updateQuery: any = table.update({
    status: 'attested',
    last_error: null,
    next_retry_at: null,
    attested_at: nowIso,
    updated_at: nowIso,
  });
  if (typeof updateQuery?.eq === 'function') {
    updateQuery = updateQuery.eq('work_item_id', workItemId);
  }
  if (typeof updateQuery?.select === 'function') {
    updateQuery = updateQuery.select('*');
  }
  const res =
    typeof updateQuery?.maybeSingle === 'function'
      ? await updateQuery.maybeSingle()
      : await updateQuery;

  if (res?.error && !isMissingOutboxTableError(res.error)) {
    console.warn(
      '[efficiencyMintBridge] Failed to mark mint_attestation_outbox attested:',
      res.error.message
    );
  }
  return Array.isArray(res?.data) ? res.data[0] || null : res?.data || null;
}

async function finalizeMintOutboxFailure(
  supabaseClient: any,
  workItemId: string,
  errorMessage: string,
  attempts: number
): Promise<MintAttestationOutboxRecord | null> {
  const trackerClient = getSchemaClient(supabaseClient, 'tracker');
  const table = trackerClient?.from?.('mint_attestation_outbox');
  if (!table || typeof table.update !== 'function') return null;

  const now = new Date();
  const terminal = isMintOutboxTerminal(attempts);
  let updateQuery: any = table.update({
    status: 'failed',
    last_error: terminal
      ? `Terminal after ${attempts} attempts: ${errorMessage}`
      : errorMessage,
    attempts,
    next_retry_at: terminal ? null : computeNextRetryAt(attempts, now),
    updated_at: now.toISOString(),
  });
  if (typeof updateQuery?.eq === 'function') {
    updateQuery = updateQuery.eq('work_item_id', workItemId);
  }
  if (typeof updateQuery?.select === 'function') {
    updateQuery = updateQuery.select('*');
  }
  const res =
    typeof updateQuery?.maybeSingle === 'function'
      ? await updateQuery.maybeSingle()
      : await updateQuery;

  if (res?.error && !isMissingOutboxTableError(res.error)) {
    console.warn(
      '[efficiencyMintBridge] Failed to mark mint_attestation_outbox failed:',
      res.error.message
    );
  }
  return Array.isArray(res?.data) ? res.data[0] || null : res?.data || null;
}

async function parkMintOutboxSkipped(
  supabaseClient: any,
  workItemId: string,
  reason: string
): Promise<MintAttestationOutboxRecord | null> {
  const trackerClient = getSchemaClient(supabaseClient, 'tracker');
  const table = trackerClient?.from?.('mint_attestation_outbox');
  if (!table || typeof table.update !== 'function') return null;

  const nowIso = new Date().toISOString();
  let updateQuery: any = table.update({
    status: 'failed',
    last_error: reason,
    next_retry_at: null,
    updated_at: nowIso,
  });
  if (typeof updateQuery?.eq === 'function') {
    updateQuery = updateQuery.eq('work_item_id', workItemId);
  }
  if (typeof updateQuery?.select === 'function') {
    updateQuery = updateQuery.select('*');
  }
  const res =
    typeof updateQuery?.maybeSingle === 'function'
      ? await updateQuery.maybeSingle()
      : await updateQuery;

  if (res?.error && !isMissingOutboxTableError(res.error)) {
    console.warn(
      '[efficiencyMintBridge] Failed to park skipped mint_attestation_outbox row:',
      res.error.message
    );
  }
  return Array.isArray(res?.data) ? res.data[0] || null : res?.data || null;
}

async function claimDueMintOutboxRow(
  supabaseClient: any,
  row: MintAttestationOutboxRecord
): Promise<boolean> {
  const trackerClient = getSchemaClient(supabaseClient, 'tracker');
  const table = trackerClient?.from?.('mint_attestation_outbox');
  if (!table || typeof table.update !== 'function') return true;

  const now = new Date();
  const leaseIso = new Date(now.getTime() + OUTBOX_PENDING_LEASE_MS).toISOString();
  let q: any = table.update({
    status: 'pending',
    next_retry_at: leaseIso,
    updated_at: now.toISOString(),
  });
  if (typeof q?.eq === 'function') q = q.eq('work_item_id', row.work_item_id);
  if (typeof q?.eq === 'function' && row.status) q = q.eq('status', row.status);
  if (typeof q?.eq === 'function' && typeof row.attempts === 'number') {
    q = q.eq('attempts', row.attempts);
  }
  if (typeof q?.select === 'function') q = q.select('id, work_item_id');

  const res = typeof q?.maybeSingle === 'function' ? await q.maybeSingle() : await q;
  if (res?.error) {
    if (isMissingOutboxTableError(res.error)) return true;
    return false;
  }
  if (Array.isArray(res?.data)) {
    return res.data.length > 0;
  }
  return Boolean(res?.data);
}

/**
 * Enqueues a completed work item for asynchronous mint attestation by upserting a
 * due row in `tracker.mint_attestation_outbox` — without contacting the Bounty Engine.
 *
 * This is the transactional-outbox enqueue half of the pipeline: callers only need
 * INSERT access to the queue table, the drain half (`replayDueMintOutboxEntries`)
 * holds the engine credential, and execution-time validation in the engine RPC stays
 * authoritative. A missing gateway URL keeps the opt-in skip semantics (no row written).
 */
export async function enqueueMintAttestation(
  supabaseClient: DynamicSupabaseChain,
  item: WorkItemWithProjectMode,
  params?: Partial<AttestMintParams>
): Promise<{
  status: string;
  reason?: string;
  error?: string;
  outbox?: MintAttestationOutboxRecord | null;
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

  const configuredEngineUrl = (params?.bountyEngineUrl ?? process.env.BOUNTY_ENGINE_URL ?? '').trim();
  if (!configuredEngineUrl) {
    return {
      status: 'skipped' as const,
      reason:
        'Bounty Engine attestation gateway not configured (set BOUNTY_ENGINE_URL to enable mint attestation).',
      yieldResult,
    };
  }

  const payload = buildBountyAttestationPayload(
    await withResolvedMintRecipient(supabaseClient, item),
    params
  );

  const trackerClient = getSchemaClient(supabaseClient, 'tracker');
  const table = trackerClient?.from?.('mint_attestation_outbox');
  if (!table || typeof table.upsert !== 'function') {
    return {
      status: 'failed' as const,
      error: 'Mint attestation outbox is unavailable; cannot enqueue attestation.',
      payload,
      yieldResult,
    };
  }

  const selectQuery: DynamicSupabaseChain = table.select('*');
  const existingRes =
    typeof selectQuery?.eq === 'function'
      ? await selectQuery.eq('work_item_id', payload.work_item_id).maybeSingle()
      : await selectQuery;
  if (existingRes?.error && !isMissingOutboxTableError(existingRes.error)) {
    throw new Error(`Failed to query mint_attestation_outbox: ${existingRes.error.message}`);
  }
  const existing: MintAttestationOutboxRecord | null = Array.isArray(existingRes?.data)
    ? existingRes.data[0] || null
    : existingRes?.data || null;

  if (existing && existing.status === 'attested') {
    return {
      status: 'already_attested',
      reason: 'Work item mint attestation already recorded in outbox.',
      outbox: existing,
      payload,
      yieldResult,
    };
  }

  const nowIso = new Date().toISOString();
  const upsertCall = table.upsert(
    {
      work_item_id: payload.work_item_id,
      tenant_id: payload.tenant_id,
      project_id: payload.project_id,
      payload,
      status: 'pending',
      attempts: Number(existing?.attempts) || 0,
      last_error: null,
      next_retry_at: nowIso,
      updated_at: nowIso,
    },
    { onConflict: 'work_item_id' }
  );
  const upsertQuery =
    typeof upsertCall?.select === 'function' ? upsertCall.select('*') : upsertCall;
  const upsertRes =
    typeof upsertQuery?.maybeSingle === 'function'
      ? await upsertQuery.maybeSingle()
      : await upsertQuery;

  if (upsertRes?.error) {
    if (isMissingOutboxTableError(upsertRes.error)) {
      return {
        status: 'failed' as const,
        error: 'Mint attestation outbox is unavailable; cannot enqueue attestation.',
        payload,
        yieldResult,
      };
    }
    throw new Error(`Failed to upsert mint_attestation_outbox: ${upsertRes.error.message}`);
  }

  const savedRow: MintAttestationOutboxRecord | null = Array.isArray(upsertRes?.data)
    ? upsertRes.data[0] || null
    : upsertRes?.data || null;

  return {
    status: 'pending' as const,
    reason: 'Mint attestation queued for asynchronous processing.',
    outbox: savedRow,
    payload,
    yieldResult,
  };
}

/**
 * Attests a completed work item through the Bounty Engine gateway (`POST /api/v1/mint/attest`),
 * backed by a durable retry outbox in `tracker.mint_attestation_outbox`.
 */
/**
 * Recipient resolution for mint crediting. The display-name `assignee` is the
 * only assignee identity that exists on work items today; resolution through
 * the tenant member roster maps it to the durable member user id so rewards
 * credit the person rather than silently falling back to the ecosystem pool.
 *
 * Rosters are cached per tenant for a few minutes: drain batches process many
 * rows for the same tenant in one invocation, and warm serverless reuse stays
 * within an acceptable staleness window for membership changes.
 */
const recipientResolverCache = new Map<
  string,
  { resolve: (identity: string | null | undefined) => { id: string } | null; expiresAt: number }
>();
const RECIPIENT_RESOLVER_TTL_MS = 5 * 60 * 1000;

async function resolveMintRecipientUserId(
  supabaseClient: Parameters<typeof getTenantMemberRecipients>[1],
  tenantId: string | null | undefined,
  assignee: string | null | undefined
): Promise<string | null> {
  if (!tenantId || !assignee) return null;
  try {
    const now = Date.now();
    let cached = recipientResolverCache.get(tenantId);
    if (!cached || cached.expiresAt < now) {
      const recipients = await getTenantMemberRecipients(tenantId, supabaseClient);
      if (recipients.loadComplete === false) {
        // A partial roster must not be pinned: the next mint retries the load
        // rather than misrouting rewards to the ecosystem pool for minutes.
        const member = recipients.resolve(assignee);
        return member ? member.id : null;
      }
      cached = { resolve: recipients.resolve, expiresAt: now + RECIPIENT_RESOLVER_TTL_MS };
      recipientResolverCache.set(tenantId, cached);
    }
    const member = cached.resolve(assignee);
    return member ? member.id : null;
  } catch (err) {
    console.warn('mint recipient resolution failed; falling back to ecosystem pool:', err);
    return null;
  }
}

/**
 * Returns the item with a resolved durable recipient injected into
 * `assignee_id` (the field the attestation payload binds to). Resolution can
 * only improve crediting: when it fails or finds no match the item passes
 * through untouched and the mint falls back to the ecosystem pool exactly as
 * before.
 */
async function withResolvedMintRecipient(
  supabaseClient: Parameters<typeof getTenantMemberRecipients>[1],
  item: WorkItemWithProjectMode
): Promise<WorkItemWithProjectMode> {
  if (item.assignee_id) return item;
  const recipientId = await resolveMintRecipientUserId(supabaseClient, item.tenant_id, item.assignee);
  if (!recipientId) return item;
  return { ...item, assignee_id: recipientId };
}

export async function attestAndMintEfficiencyYield(
  supabaseClient: any,
  item: WorkItemWithProjectMode,
  params?: Partial<AttestMintParams>
): Promise<{
  status: string;
  reason?: string;
  error?: string;
  attestation?: any;
  outbox?: MintAttestationOutboxRecord | null;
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

  // Minting is opt-in per environment: BOUNTY_ENGINE_URL is the enablement flag.
  // When it is absent the gateway is simply not enabled here, so the item is
  // skipped (not failed) and no outbox row is created. A configured URL with a
  // missing service token is still a loud failure, since that is a partial
  // misconfiguration an operator must fix.
  const configuredEngineUrl = (params?.bountyEngineUrl ?? process.env.BOUNTY_ENGINE_URL ?? '').trim();

  if (!configuredEngineUrl) {
    return {
      status: 'skipped' as const,
      reason:
        'Bounty Engine attestation gateway not configured (set BOUNTY_ENGINE_URL to enable mint attestation).',
      yieldResult,
    };
  }

  const payload = buildBountyAttestationPayload(
    await withResolvedMintRecipient(supabaseClient, item),
    params
  );
  const outboxState = await prepareMintOutboxAttempt(supabaseClient, payload);

  if (outboxState.alreadyAttested) {
    return {
      status: 'already_attested',
      reason: 'Work item mint attestation already recorded in outbox.',
      attestation: outboxState.row,
      outbox: outboxState.row,
      payload,
      yieldResult,
    };
  }

  let baseUrl: string;
  try {
    baseUrl = resolveBountyEngineBaseUrl(params?.bountyEngineUrl);
  } catch (err: any) {
    if (outboxState.available) {
      await finalizeMintOutboxFailure(
        supabaseClient,
        payload.work_item_id,
        err?.message || 'Invalid Bounty Engine URL',
        outboxState.attempts
      );
    }
    throw err;
  }

  const serviceToken = resolveBountyEngineServiceToken(params?.serviceToken);

  if (!serviceToken) {
    const missingMsg =
      'Bounty Engine internal service token is not configured (set BOUNTY_ENGINE_API_KEY or SUNSHADE_INTERNAL_SERVICE_TOKEN).';
    if (outboxState.available) {
      await finalizeMintOutboxFailure(
        supabaseClient,
        payload.work_item_id,
        missingMsg,
        outboxState.attempts
      );
    }
    throw new BountyAttestationError(missingMsg, {
      status: 'failed',
      outboxId: outboxState.row?.id,
    });
  }

  const fetchImpl = params?.fetchFn || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    const noFetchMsg = 'Fetch implementation unavailable for Bounty Engine attestation.';
    if (outboxState.available) {
      await finalizeMintOutboxFailure(
        supabaseClient,
        payload.work_item_id,
        noFetchMsg,
        outboxState.attempts
      );
    }
    throw new BountyAttestationError(noFetchMsg, {
      status: 'failed',
      outboxId: outboxState.row?.id,
    });
  }

  const transportPayload = buildMintAttestationTransportPayload(payload);
  const timeoutMs = params?.timeoutMs ?? 10_000;
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  let rawBodyText = '';
  try {
    response = await fetchImpl(`${baseUrl}/api/v1/mint/attest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${serviceToken}`,
        'Idempotency-Key': `complete:${payload.work_item_id}`,
        'X-Sunshade-Source': 'sunshade-tracker',
      },
      body: JSON.stringify(transportPayload),
      redirect: 'manual',
      signal: controller.signal,
    });
    if (typeof response.text === 'function') {
      rawBodyText = await response.text();
    } else if (typeof response.json === 'function') {
      const parsedFallback = await response.json();
      rawBodyText = JSON.stringify(parsedFallback);
    }
  } catch (err: any) {
    if (err?.name === 'AbortError' || controller.signal.aborted) {
      const timeoutMsg = `Bounty Engine attestation request timed out after ${timeoutMs}ms`;
      if (outboxState.available) {
        await finalizeMintOutboxFailure(
          supabaseClient,
          payload.work_item_id,
          timeoutMsg,
          outboxState.attempts
        );
      }
      throw new BountyAttestationError(timeoutMsg, {
        status: 'deferred',
        outboxId: outboxState.row?.id,
      });
    }
    const netMsg = `Bounty Engine attestation network failure: ${err?.message || 'Unknown fetch error'}`;
    if (outboxState.available) {
      await finalizeMintOutboxFailure(
        supabaseClient,
        payload.work_item_id,
        netMsg,
        outboxState.attempts
      );
    }
    throw new BountyAttestationError(netMsg, {
      status: 'deferred',
      outboxId: outboxState.row?.id,
    });
  } finally {
    clearTimeout(timeoutHandle);
  }

  let data: any = null;
  let jsonParseFailed = false;
  if (rawBodyText.trim().length > 0) {
    try {
      data = JSON.parse(rawBodyText);
    } catch {
      jsonParseFailed = true;
    }
  }

  if (!response.ok) {
    const msg =
      (typeof data?.error === 'string' && data.error.trim()) ||
      (typeof data?.reason === 'string' && data.reason.trim()) ||
      (typeof data?.message === 'string' && data.message.trim()) ||
      response.statusText ||
      `HTTP ${response.status}`;

    const fullMsg = `Bounty Engine attestation failed (HTTP ${response.status}): ${msg}`;
    const mappedStatus: 'deferred' | 'refused' | 'failed' =
      response.status === 403 || response.status === 422
        ? 'refused'
        : response.status === 429 || response.status >= 500
        ? 'deferred'
        : 'failed';

    if (outboxState.available) {
      await finalizeMintOutboxFailure(
        supabaseClient,
        payload.work_item_id,
        fullMsg,
        outboxState.attempts
      );
    }

    throw new BountyAttestationError(fullMsg, {
      httpStatus: response.status,
      status: mappedStatus,
      outboxId: outboxState.row?.id,
    });
  }

  if (jsonParseFailed || !data || typeof data !== 'object' || Array.isArray(data)) {
    const unreadableMsg =
      'Bounty Engine returned an empty or unreadable 2xx response without attestation confirmation';
    if (outboxState.available) {
      await finalizeMintOutboxFailure(
        supabaseClient,
        payload.work_item_id,
        unreadableMsg,
        outboxState.attempts
      );
    }
    throw new BountyAttestationError(unreadableMsg, {
      httpStatus: response.status,
      status: 'deferred',
      outboxId: outboxState.row?.id,
    });
  }

  const responseStatus = typeof data?.status === 'string' ? data.status : undefined;
  if (
    data?.success === false ||
    responseStatus === 'refused' ||
    responseStatus === 'deferred' ||
    responseStatus === 'failed'
  ) {
    const errMsg =
      (typeof data?.error === 'string' && data.error) ||
      (typeof data?.reason === 'string' && data.reason) ||
      `Bounty Engine returned ${responseStatus || 'failed'}`;
    const updatedOutbox = outboxState.available
      ? await finalizeMintOutboxFailure(
          supabaseClient,
          payload.work_item_id,
          errMsg,
          outboxState.attempts
        )
      : outboxState.row;

    return {
      status: responseStatus || 'failed',
      ...(data?.reason ? { reason: data.reason } : {}),
      ...(data?.error ? { error: data.error } : {}),
      outbox: updatedOutbox,
      payload,
      yieldResult,
    };
  }

  const isConfirmedAttestation =
    responseStatus === 'attested' ||
    responseStatus === 'already_attested' ||
    (data.success === true && data.attestation != null);

  if (!isConfirmedAttestation) {
    const unrecognizedMsg = `Bounty Engine returned an unrecognized 2xx attestation response (status=${String(
      responseStatus ?? 'missing'
    )})`;
    if (outboxState.available) {
      await finalizeMintOutboxFailure(
        supabaseClient,
        payload.work_item_id,
        unrecognizedMsg,
        outboxState.attempts
      );
    }
    throw new BountyAttestationError(unrecognizedMsg, {
      httpStatus: response.status,
      status: 'deferred',
      outboxId: outboxState.row?.id,
    });
  }

  const attestedOutbox = outboxState.available
    ? await finalizeMintOutboxSuccess(supabaseClient, payload.work_item_id)
    : outboxState.row;

  return {
    status: responseStatus || 'attested',
    attestation: data?.attestation ?? data,
    ...(data?.reason ? { reason: data.reason } : {}),
    outbox: attestedOutbox,
    payload,
    yieldResult,
  };
}

export interface ReplayMintOutboxOptions {
  limit?: number;
  bountyEngineUrl?: string;
  serviceToken?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export interface ReplayMintOutboxResult {
  processed: number;
  attested: number;
  failed: number;
  results: Array<{
    work_item_id: string;
    status: string;
    error?: string;
  }>;
}

/**
 * Replays failed `tracker.mint_attestation_outbox` entries whose `next_retry_at` is due.
 */
export async function replayDueMintOutboxEntries(
  supabaseClient: any,
  options?: ReplayMintOutboxOptions
): Promise<ReplayMintOutboxResult> {
  const trackerClient = getSchemaClient(supabaseClient, 'tracker');
  const outboxTable = trackerClient?.from?.('mint_attestation_outbox');
  if (!outboxTable || typeof outboxTable.select !== 'function') {
    return { processed: 0, attested: 0, failed: 0, results: [] };
  }

  const limit = Math.min(100, Math.max(1, options?.limit ?? 25));
  const nowIso = new Date().toISOString();

  let query: any = outboxTable.select('*');
  if (typeof query?.in === 'function') {
    query = query.in('status', ['pending', 'failed']);
  } else if (typeof query?.eq === 'function') {
    query = query.eq('status', 'failed');
  }
  if (typeof query?.lte === 'function') query = query.lte('next_retry_at', nowIso);
  if (typeof query?.order === 'function') query = query.order('next_retry_at', { ascending: true });
  if (typeof query?.limit === 'function') query = query.limit(limit);

  const { data: dueRows, error } = await query;
  if (error) {
    if (isMissingOutboxTableError(error)) {
      return { processed: 0, attested: 0, failed: 0, results: [] };
    }
    throw new Error(`Failed to fetch due mint_attestation_outbox rows: ${error.message}`);
  }

  const rows: MintAttestationOutboxRecord[] = Array.isArray(dueRows) ? dueRows : [];
  const results: ReplayMintOutboxResult['results'] = [];
  let attested = 0;
  let failed = 0;

  for (const row of rows) {
    const claimed = await claimDueMintOutboxRow(supabaseClient, row);
    if (!claimed) {
      continue;
    }

    const storedPayload = (row.payload || {}) as Partial<BountyAttestationPayload>;
    let itemToAttest: WorkItemWithProjectMode | null = null;
    let projectSettings: Record<string, any> | null = null;

    const workItemsTable = trackerClient?.from?.('work_items');
    if (workItemsTable && typeof workItemsTable.select === 'function') {
      const itemQ: any = workItemsTable.select('*').eq('id', row.work_item_id);
      const itemRes =
        typeof itemQ?.maybeSingle === 'function' ? await itemQ.maybeSingle() : await itemQ;

      if (itemRes?.error) {
        const readErrMsg = `Failed to verify work item before replay: ${itemRes.error.message}`;
        await finalizeMintOutboxFailure(
          supabaseClient,
          row.work_item_id,
          readErrMsg,
          (Number(row.attempts) || 0) + 1
        );
        failed++;
        results.push({ work_item_id: row.work_item_id, status: 'failed', error: readErrMsg });
        continue;
      }

      const loadedItem = Array.isArray(itemRes?.data) ? itemRes.data[0] : itemRes?.data;
      if (!loadedItem) {
        await parkMintOutboxSkipped(
          supabaseClient,
          row.work_item_id,
          'Skipped: work item no longer exists'
        );
        results.push({ work_item_id: row.work_item_id, status: 'skipped' });
        continue;
      }
      if (loadedItem.deleted_at) {
        await parkMintOutboxSkipped(
          supabaseClient,
          row.work_item_id,
          'Skipped: work item was deleted'
        );
        results.push({ work_item_id: row.work_item_id, status: 'skipped' });
        continue;
      }
      itemToAttest = loadedItem;
    } else {
      itemToAttest = {
        id: row.work_item_id,
        tenant_id: row.tenant_id ?? storedPayload.tenant_id ?? undefined,
        project_id: row.project_id ?? storedPayload.project_id ?? '',
        external_ref_id: storedPayload.external_ref_id ?? undefined,
        item_type: storedPayload.item_type ?? undefined,
        assignee: storedPayload.assignee ?? undefined,
        assignee_id: storedPayload.recipient_user_id ?? undefined,
        project_ledger_mode: storedPayload.project_ledger_mode || 'standard_workspace',
        status: 'complete',
        metadata: {
          ...(storedPayload.metadata || {}),
          ...(storedPayload.story_points !== null && storedPayload.story_points !== undefined
            ? { story_points: storedPayload.story_points }
            : {}),
          ...(storedPayload.complexity !== null && storedPayload.complexity !== undefined
            ? { complexity: storedPayload.complexity }
            : {}),
        },
      };
    }

    if (!itemToAttest) {
      continue;
    }

    const projectsTable = trackerClient?.from?.('projects');
    if (itemToAttest.project_id && projectsTable && typeof projectsTable.select === 'function') {
      const projQ: any = projectsTable
        .select('id, settings, deleted_at')
        .eq('id', itemToAttest.project_id);
      const projRes =
        typeof projQ?.maybeSingle === 'function' ? await projQ.maybeSingle() : await projQ;

      if (projRes?.error) {
        const projErrMsg = `Failed to verify project settings before replay: ${projRes.error.message}`;
        await finalizeMintOutboxFailure(
          supabaseClient,
          row.work_item_id,
          projErrMsg,
          (Number(row.attempts) || 0) + 1
        );
        failed++;
        results.push({ work_item_id: row.work_item_id, status: 'failed', error: projErrMsg });
        continue;
      }

      const proj = Array.isArray(projRes?.data) ? projRes.data[0] : projRes?.data;
      if (!proj || proj.deleted_at) {
        await parkMintOutboxSkipped(
          supabaseClient,
          row.work_item_id,
          'Skipped: project no longer exists or was deleted'
        );
        results.push({ work_item_id: row.work_item_id, status: 'skipped' });
        continue;
      }

      projectSettings = proj.settings || null;
      if (projectSettings?.ledger_mode) {
        itemToAttest.project_ledger_mode = projectSettings.ledger_mode;
      }
    }

    try {
      const mintRes = await attestAndMintEfficiencyYield(supabaseClient, itemToAttest, {
        tenantId: itemToAttest.tenant_id || row.tenant_id || undefined,
        projectSettings,
        bountyEngineUrl: options?.bountyEngineUrl,
        serviceToken: options?.serviceToken,
        fetchFn: options?.fetchFn,
        timeoutMs: options?.timeoutMs,
      });

      if (mintRes.status === 'attested' || mintRes.status === 'already_attested') {
        attested++;
        results.push({ work_item_id: row.work_item_id, status: mintRes.status });
        if (itemToAttest.tenant_id) {
          const { persistMintMetadataBestEffort } = await import('@/lib/service-refusal-server');
          await persistMintMetadataBestEffort(
            supabaseClient,
            itemToAttest.tenant_id,
            itemToAttest,
            { mint_status: 'attested', mint_attempted_at: new Date().toISOString() },
            ['mint_error']
          );
        }
      } else if (mintRes.status === 'skipped') {
        await parkMintOutboxSkipped(
          supabaseClient,
          row.work_item_id,
          mintRes.reason || 'Skipped: work item is not eligible for minting'
        );
        results.push({ work_item_id: row.work_item_id, status: 'skipped' });
      } else {
        failed++;
        results.push({
          work_item_id: row.work_item_id,
          status: mintRes.status,
          error: mintRes.error || mintRes.reason,
        });
      }
    } catch (err: any) {
      failed++;
      results.push({
        work_item_id: row.work_item_id,
        status: 'failed',
        error: err?.message || 'Unknown replay error',
      });
    }
  }

  return {
    processed: rows.length,
    attested,
    failed,
    results,
  };
}

export interface SweepOrphanedPendingMintsResult {
  scanned: number;
  reenqueued: number;
  results: Array<{ work_item_id: string; status: string; error?: string }>;
}

/**
 * Reconciliation sweep for the asynchronous mint pipeline. Finds work items whose
 * metadata says `mint_status = 'pending'` but which have no row in
 * `tracker.mint_attestation_outbox` — the crash window between the completion
 * metadata write and the outbox enqueue — and re-enqueues them as due.
 *
 * Deliberately narrow: items with no mint metadata at all (pre-minting-era history)
 * are never backfilled by this sweep.
 */
export async function sweepOrphanedPendingMints(
  supabaseClient: DynamicSupabaseChain,
  options?: { limit?: number; bountyEngineUrl?: string }
): Promise<SweepOrphanedPendingMintsResult> {
  const trackerClient = getSchemaClient(supabaseClient, 'tracker');
  const workItemsTable = trackerClient?.from?.('work_items');
  const outboxTable = trackerClient?.from?.('mint_attestation_outbox');
  if (!workItemsTable || !outboxTable) {
    return { scanned: 0, reenqueued: 0, results: [] };
  }

  const limit = Math.min(200, Math.max(1, options?.limit ?? 100));
  const query: DynamicSupabaseChain = workItemsTable
    .select('id, tenant_id, project_id, status, metadata, deleted_at')
    .eq('metadata->>mint_status', 'pending')
    .is('deleted_at', null)
    .limit(limit);
  const { data: rows, error } = await query;
  if (error) {
    if (isMissingOutboxTableError(error)) return { scanned: 0, reenqueued: 0, results: [] };
    throw new Error(`Failed to scan pending mint work items: ${error.message}`);
  }

  const items: DynamicSupabaseChain[] = Array.isArray(rows) ? rows : [];
  const results: SweepOrphanedPendingMintsResult['results'] = [];
  let reenqueued = 0;

  for (const item of items) {
    let existingQuery: DynamicSupabaseChain = outboxTable.select('work_item_id, status');
    if (typeof existingQuery?.eq === 'function') existingQuery = existingQuery.eq('work_item_id', item.id);
    const existingRes =
      typeof existingQuery?.maybeSingle === 'function'
        ? await existingQuery.maybeSingle()
        : await existingQuery;
    const existingRow = Array.isArray(existingRes?.data)
      ? existingRes.data[0]
      : existingRes?.data;
    if (existingRow) continue;

    try {
      const enqueueResult = await enqueueMintAttestation(supabaseClient, item, {
        bountyEngineUrl: options?.bountyEngineUrl,
      });
      if (enqueueResult.status === 'pending') {
        reenqueued++;
        results.push({ work_item_id: item.id, status: 'reenqueued' });
      } else {
        results.push({
          work_item_id: item.id,
          status: enqueueResult.status,
          error: enqueueResult.error || enqueueResult.reason,
        });
      }
    } catch (err: unknown) {
      results.push({
        work_item_id: item.id,
        status: 'failed',
        error: err instanceof Error ? err.message : 'Unknown sweep re-enqueue error',
      });
    }
  }

  return { scanned: items.length, reenqueued, results };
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
