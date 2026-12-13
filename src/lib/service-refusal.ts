import { hasVerifiableArtifactProof } from '@/lib/services/valueLedgerService';
import { isItemCompletedInSettings } from '@/lib/sprint-utils';
import type { ProjectSettings } from '@/types/tracker';

export interface ServiceRefusalEnvelope {
  code: string;
  error: string;
  overridable: boolean;
  details?: Record<string, unknown>;
  errors?: string[];
  violations?: string[];
}

export interface MutationWarning {
  code: string;
  message: string;
  mint_status?: 'deferred' | 'refused' | 'failed';
  details?: Record<string, unknown>;
}

export interface ServiceRefusalResult {
  status: number;
  payload: ServiceRefusalEnvelope;
}

export interface OverrideResolution {
  valid: boolean;
  validationError?: string;
  requestedOverride: boolean;
  overrideParamUsed: 'override_guard' | 'override_capacity' | 'admin_override' | null;
}

export function buildServiceRefusal(params: {
  code: string;
  error: string;
  overridable: boolean;
  details?: Record<string, unknown>;
  errors?: string[];
  violations?: string[];
}): ServiceRefusalEnvelope {
  const payload: ServiceRefusalEnvelope = {
    code: params.code,
    error: params.error,
    overridable: params.overridable,
  };
  if (params.details && Object.keys(params.details).length > 0) {
    payload.details = params.details;
  }
  if (Array.isArray(params.errors) && params.errors.length > 0) {
    payload.errors = params.errors;
  }
  if (Array.isArray(params.violations) && params.violations.length > 0) {
    payload.violations = params.violations;
  }
  return payload;
}

/**
 * Validates and resolves admin guard override flags from a request body and headers.
 * Accepts `override_guard` (preferred) and remains backward-compatible with `override_capacity`.
 */
export function resolveGuardOverrideParams(
  body: Record<string, any> | null | undefined,
  headers?: Headers | null
): OverrideResolution {
  const targets = [body, body?.updates].filter(
    (obj): obj is Record<string, any> => Boolean(obj && typeof obj === 'object' && !Array.isArray(obj))
  );

  for (const target of targets) {
    if (target.override_guard !== undefined && typeof target.override_guard !== 'boolean') {
      return {
        valid: false,
        validationError: '"override_guard" must be a boolean',
        requestedOverride: false,
        overrideParamUsed: null,
      };
    }
    if (target.override_capacity !== undefined && typeof target.override_capacity !== 'boolean') {
      return {
        valid: false,
        validationError: '"override_capacity" must be a boolean',
        requestedOverride: false,
        overrideParamUsed: null,
      };
    }
  }

  const hasHeaderGuard = headers?.get('x-guard-override') === 'true';
  const hasHeaderCapacity = headers?.get('x-capacity-override') === 'true';

  const hasBodyGuard = targets.some((t) => Boolean(t.override_guard));
  const hasBodyCapacity = targets.some((t) => Boolean(t.override_capacity));
  const hasLegacyAdmin = targets.some((t) => Boolean(t.capacity_override || t.admin_override));

  const requestedOverride = Boolean(
    hasBodyGuard || hasHeaderGuard || hasBodyCapacity || hasHeaderCapacity || hasLegacyAdmin
  );

  let overrideParamUsed: OverrideResolution['overrideParamUsed'] = null;
  if (hasBodyGuard || hasHeaderGuard) {
    overrideParamUsed = 'override_guard';
  } else if (hasBodyCapacity || hasHeaderCapacity) {
    overrideParamUsed = 'override_capacity';
  } else if (hasLegacyAdmin) {
    overrideParamUsed = 'admin_override';
  }

  return {
    valid: true,
    requestedOverride,
    overrideParamUsed,
  };
}

/**
 * Evaluates reassignment lease and cooldown guardrails stored on an item's metadata.
 * Returns null when reassignment is allowed, or a standardized overridable refusal otherwise.
 */
export function evaluateReassignmentGuards(
  existingItem: { id?: string; assignee?: string | null; metadata?: Record<string, any> | null },
  nextAssignee: string | null | undefined,
  context?: { actorId?: string | null; actorName?: string | null; nowMs?: number }
): ServiceRefusalResult | null {
  if (nextAssignee === undefined || nextAssignee === existingItem.assignee) {
    return null;
  }

  const meta = existingItem.metadata && typeof existingItem.metadata === 'object' ? existingItem.metadata : {};
  const nowMs = context?.nowMs ?? Date.now();

  const leaseExpiresRaw = meta.lease_expires_at ?? meta.lease?.expires_at ?? null;
  const leaseExpiresMs = leaseExpiresRaw ? Date.parse(String(leaseExpiresRaw)) : NaN;
  const isLeaseTimedActive = Number.isFinite(leaseExpiresMs) && leaseExpiresMs > nowMs;
  const hasExplicitLease = meta.active_lease === true;

  if (hasExplicitLease || isLeaseTimedActive) {
    const leaseHolder = meta.lease_holder ?? meta.lease?.holder ?? existingItem.assignee ?? null;
    const leaseHolderId = meta.lease_holder_id ?? meta.lease?.holder_id ?? null;
    const isSameHolder =
      leaseHolder &&
      (nextAssignee === leaseHolder ||
        (context?.actorId &&
          (leaseHolder === context.actorId || leaseHolderId === context.actorId)));

    if (leaseHolder && !isSameHolder) {
      return {
        status: 409,
        payload: buildServiceRefusal({
          code: 'ACTIVE_LEASE_HELD',
          error: `Item is currently leased by "${leaseHolder}"${leaseExpiresRaw ? ` until ${leaseExpiresRaw}` : ''}. Cannot reassign without releasing the lease or using an Admin Override.`,
          overridable: true,
          details: {
            lease_holder: leaseHolder,
            lease_expires_at: leaseExpiresRaw,
            current_assignee: existingItem.assignee ?? null,
            requested_assignee: nextAssignee ?? null,
          },
        }),
      };
    }
  }

  const cooldownRaw = meta.cooldown_until ?? meta.reassignment_cooldown_until ?? null;
  const cooldownMs = cooldownRaw ? Date.parse(String(cooldownRaw)) : NaN;
  if (Number.isFinite(cooldownMs) && cooldownMs > nowMs) {
    return {
      status: 429,
      payload: buildServiceRefusal({
        code: 'COOLDOWN_ACTIVE',
        error: `Reassignment cooldown is active until ${cooldownRaw}. Retry after cooldown expires or apply an Admin Override.`,
        overridable: true,
        details: {
          cooldown_until: cooldownRaw,
          current_assignee: existingItem.assignee ?? null,
          requested_assignee: nextAssignee ?? null,
        },
      }),
    };
  }

  return null;
}

const PROTECTED_VERIFICATION_POLICY_KEYS = ['require_verification_artifact'] as const;
const PROTECTED_LOCK_POLICY_KEYS = [
  'active_lease',
  'lease_holder',
  'lease_holder_id',
  'lease_expires_at',
  'lease',
  'cooldown_until',
  'reassignment_cooldown_until',
] as const;

function stableMetaEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined && b === undefined) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Prevents non-admin workspace members from altering or removing verification policy
 * or reassignment lease/cooldown lock fields in item metadata.
 */
export function validateProtectedPolicyMetadataEdits(params: {
  existingMetadata: Record<string, any> | null | undefined;
  incomingMetadata: Record<string, any> | null | undefined;
  fullReplacement: boolean;
  isCallerAdmin: boolean;
}): ServiceRefusalResult | null {
  const { existingMetadata, incomingMetadata, fullReplacement, isCallerAdmin } = params;
  if (isCallerAdmin || !incomingMetadata || typeof incomingMetadata !== 'object') {
    return null;
  }

  const existing = existingMetadata && typeof existingMetadata === 'object' ? existingMetadata : {};

  for (const key of PROTECTED_VERIFICATION_POLICY_KEYS) {
    if (key in incomingMetadata) {
      if (!stableMetaEqual(incomingMetadata[key], existing[key])) {
        return {
          status: 403,
          payload: buildServiceRefusal({
            code: 'FORBIDDEN_POLICY_EDIT',
            error: `Forbidden: Only workspace admins and owners can modify "${key}" verification policy.`,
            overridable: false,
            details: { protected_key: key },
          }),
        };
      }
    } else if (fullReplacement && existing[key] !== undefined) {
      return {
        status: 403,
        payload: buildServiceRefusal({
          code: 'FORBIDDEN_POLICY_EDIT',
          error: `Forbidden: Only workspace admins and owners can remove "${key}" verification policy.`,
          overridable: false,
          details: { protected_key: key },
        }),
      };
    }
  }

  for (const key of PROTECTED_LOCK_POLICY_KEYS) {
    if (key in incomingMetadata) {
      if (!stableMetaEqual(incomingMetadata[key], existing[key])) {
        return {
          status: 403,
          payload: buildServiceRefusal({
            code: 'FORBIDDEN_POLICY_EDIT',
            error: `Forbidden: Only workspace admins and owners can modify reassignment lock field "${key}".`,
            overridable: false,
            details: { protected_key: key },
          }),
        };
      }
    } else if (fullReplacement && existing[key] !== undefined) {
      return {
        status: 403,
        payload: buildServiceRefusal({
          code: 'FORBIDDEN_POLICY_EDIT',
          error: `Forbidden: Only workspace admins and owners can clear reassignment lock field "${key}".`,
          overridable: false,
          details: { protected_key: key },
        }),
      };
    }
  }

  return null;
}

/**
 * Checks whether an item explicitly requiring a verification artifact on completion
 * has verifiable proof attached before transitioning into a completed status.
 */
export function evaluateArtifactRequirementOnCompletion(
  existingItem: { id?: string; status?: string; project_id?: string; metadata?: Record<string, any> | null },
  candidateItem: { id?: string; status?: string; project_id?: string; metadata?: Record<string, any> | null },
  targetStatus: string,
  projectSettings?: ProjectSettings | Record<string, any> | null
): ServiceRefusalResult | null {
  if (!targetStatus || targetStatus === existingItem.status) {
    return null;
  }

  const isCompleting = isItemCompletedInSettings(targetStatus, projectSettings as ProjectSettings);
  if (!isCompleting) {
    return null;
  }

  const existingMeta =
    existingItem?.metadata && typeof existingItem.metadata === 'object' ? existingItem.metadata : {};
  const meta =
    candidateItem?.metadata && typeof candidateItem.metadata === 'object' ? candidateItem.metadata : {};
  if (existingMeta.require_verification_artifact !== true && meta.require_verification_artifact !== true) {
    return null;
  }

  const proof = hasVerifiableArtifactProof({
    id: candidateItem.id || existingItem.id || '',
    project_id: candidateItem.project_id || existingItem.project_id || '',
    status: targetStatus,
    metadata: meta,
  });

  if (proof.hasArtifactProof) {
    return null;
  }

  return {
    status: 422,
    payload: buildServiceRefusal({
      code: 'MISSING_VERIFICATION_ARTIFACT',
      error:
        'Completion requires a verifiable artifact proof (PR URL, commit SHA, ZKP attestation, or AI usage log).',
      overridable: true,
      details: {
        target_status: targetStatus,
        required_proofs: ['pr_url', 'commit_hash', 'zkp_attestation_id', 'ai_usage_logs'],
      },
    }),
  };
}

export function classifyMintFailure(errorOrReason: unknown): {
  mintStatus: 'deferred' | 'refused' | 'failed';
  mintError: string;
  warningCode: 'MINT_DEFERRED' | 'MINT_REFUSED' | 'MINT_FAILED';
} {
  const rawMessage =
    errorOrReason instanceof Error
      ? errorOrReason.message
      : typeof errorOrReason === 'string'
      ? errorOrReason
      : typeof (errorOrReason as any)?.error === 'string'
      ? (errorOrReason as any).error
      : typeof (errorOrReason as any)?.reason === 'string'
      ? (errorOrReason as any).reason
      : 'Downstream minting/attestation failed';

  const mintError = rawMessage.trim() || 'Downstream minting/attestation failed';
  const explicitStatus =
    errorOrReason && typeof errorOrReason === 'object' ? (errorOrReason as any).status : undefined;

  if (
    explicitStatus === 'deferred' ||
    /\b(rate.?limit|429|timeout|timed.?out|502|503|504|5\d\d|unavailable|econn|network|temporar|defer)\b/i.test(
      mintError
    )
  ) {
    return { mintStatus: 'deferred', mintError, warningCode: 'MINT_DEFERRED' };
  }

  if (
    explicitStatus === 'refused' ||
    /\b(ceiling|cap|quota|refus|reject|ineligible|403|422|limit.?exceeded)\b/i.test(mintError)
  ) {
    return { mintStatus: 'refused', mintError, warningCode: 'MINT_REFUSED' };
  }

  return { mintStatus: 'failed', mintError, warningCode: 'MINT_FAILED' };
}
