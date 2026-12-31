import { createHmac } from 'node:crypto';
import { verifyHmacSignature } from '@/lib/webhooks/verify-hmac';

const TOKEN_DOMAIN_PREFIX = 'discovery-provision:';

export function getDiscoveryProvisionSecret(): string | null {
  const secret = process.env.DISCOVERY_PROVISION_SECRET;
  if (typeof secret !== 'string') return null;
  const trimmed = secret.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Generates a stateless HMAC-SHA256 authorization token binding a caller
 * to a specific discovery submission ID. Returns null when the server secret
 * is not configured so callers never fall back to an unsigned token.
 */
export function signDiscoverySubmission(
  submissionId: string,
  secretOverride?: string | null
): string | null {
  const secret = secretOverride === undefined ? getDiscoveryProvisionSecret() : secretOverride;
  const trimmedId = submissionId.trim();
  if (!secret || !trimmedId) return null;

  return createHmac('sha256', secret)
    .update(`${TOKEN_DOMAIN_PREFIX}${trimmedId}`)
    .digest('hex');
}

/**
 * Constant-time verification of a discovery submission provision token.
 * Fails closed when either the token or the server secret is missing.
 */
export function verifyDiscoveryProvisionToken(
  submissionId: string,
  token: string | null | undefined,
  secretOverride?: string | null
): boolean {
  const secret = secretOverride === undefined ? getDiscoveryProvisionSecret() : secretOverride;
  const trimmedId = submissionId.trim();
  if (!secret || !trimmedId || !token || typeof token !== 'string') return false;

  return verifyHmacSignature(`${TOKEN_DOMAIN_PREFIX}${trimmedId}`, token, secret);
}
