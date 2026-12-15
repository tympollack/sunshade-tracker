import type { MutationWarning } from '@/lib/service-refusal';

export type { MutationWarning };

export interface WeeklyCapacityDetails {
  allowed?: boolean;
  weeklyTokensCap?: number;
  weeklyHoursCap?: number;
  currentWeeklyTokens?: number;
  currentWeeklyHours?: number;
  candidateBountyTokens?: number;
  candidateBountyHours?: number;
  projectedTokens?: number;
  projectedHours?: number;
  remainingTokens?: number;
  remainingHours?: number;
  tokensExceeded?: number;
  reason?: string;
}

export interface ParsedItemMutationError {
  status: number;
  code?: string;
  error: string;
  overridable?: boolean;
  errors?: string[];
  violations?: string[];
  details?: WeeklyCapacityDetails & Record<string, any>;
  formattedCapacitySummary?: string;
}

/**
 * Formats weekly capacity details returned with `WEEKLY_CAPACITY_EXCEEDED`
 * into a concise human-readable breakdown for UI error banners and toasts.
 */
export function formatWeeklyCapacityBreakdown(
  details?: WeeklyCapacityDetails | null
): string | undefined {
  if (!details || typeof details !== 'object') return undefined;

  const hasTokens =
    typeof details.currentWeeklyTokens === 'number' &&
    typeof details.weeklyTokensCap === 'number';
  const hasHours =
    typeof details.currentWeeklyHours === 'number' &&
    typeof details.weeklyHoursCap === 'number';

  if (!hasTokens && !hasHours) return undefined;

  const parts: string[] = [];

  if (hasTokens) {
    const hoursPart = hasHours
      ? ` (${details.currentWeeklyHours} / ${details.weeklyHoursCap} hrs)`
      : '';
    parts.push(
      `Current weekly utilization: ${details.currentWeeklyTokens!.toLocaleString()} / ${details.weeklyTokensCap!.toLocaleString()} tokens${hoursPart}`
    );
  } else if (hasHours) {
    parts.push(
      `Current weekly utilization: ${details.currentWeeklyHours} / ${details.weeklyHoursCap} hrs`
    );
  }

  if (typeof details.candidateBountyTokens === 'number') {
    const candidateHrs =
      typeof details.candidateBountyHours === 'number'
        ? ` (${details.candidateBountyHours} hrs)`
        : '';
    parts.push(
      `Item requires: +${details.candidateBountyTokens.toLocaleString()} tokens${candidateHrs}`
    );
  }

  if (typeof details.projectedTokens === 'number') {
    const projectedHrs =
      typeof details.projectedHours === 'number'
        ? ` (${details.projectedHours} hrs)`
        : '';
    parts.push(
      `Projected: ${details.projectedTokens.toLocaleString()} tokens${projectedHrs}`
    );
  }

  return parts.join(' • ');
}

export class ItemMutationError extends Error {
  public readonly status: number;
  public readonly code?: string;
  public readonly overridable?: boolean;
  public readonly errors?: string[];
  public readonly violations?: string[];
  public readonly details?: WeeklyCapacityDetails & Record<string, any>;
  public readonly formattedCapacitySummary?: string;

  constructor(parsed: ParsedItemMutationError) {
    super(parsed.error);
    this.name = 'ItemMutationError';
    this.status = parsed.status;
    this.code = parsed.code;
    this.overridable = parsed.overridable;
    this.errors = parsed.errors;
    this.violations = parsed.violations;
    this.details = parsed.details;
    this.formattedCapacitySummary = parsed.formattedCapacitySummary;
  }
}

export function parseMutationWarnings(body: any): MutationWarning[] {
  if (!body || typeof body !== 'object' || !Array.isArray(body.warnings)) {
    return [];
  }
  return body.warnings
    .filter(
      (w: unknown): w is Record<string, any> =>
        Boolean(w && typeof w === 'object' && typeof (w as any).message === 'string')
    )
    .map((w: Record<string, any>) => ({
      code: typeof w.code === 'string' ? w.code : 'MUTATION_WARNING',
      message: w.message,
      ...(typeof w.mint_status === 'string' ? { mint_status: w.mint_status as MutationWarning['mint_status'] } : {}),
      ...(w.details && typeof w.details === 'object' ? { details: w.details } : {}),
    }));
}

export async function parseItemMutationError(
  res: Response,
  fallbackMessage = 'Request failed'
): Promise<ParsedItemMutationError> {
  const body = await res.json().catch(() => null);
  const code =
    body && typeof body === 'object' && typeof body.code === 'string'
      ? body.code
      : undefined;
  const overridable =
    body && typeof body === 'object' && typeof body.overridable === 'boolean'
      ? body.overridable
      : undefined;
  const rawError =
    body && typeof body === 'object' && typeof body.error === 'string' && body.error.trim()
      ? body.error.trim()
      : body && typeof body === 'object' && typeof body.message === 'string' && body.message.trim()
      ? body.message.trim()
      : `${fallbackMessage} (${res.status})`;
  const errors =
    body && typeof body === 'object' && Array.isArray(body.errors)
      ? body.errors.filter((e: unknown): e is string => typeof e === 'string' && e.trim().length > 0)
      : undefined;
  const violations =
    body && typeof body === 'object' && Array.isArray(body.violations)
      ? body.violations.filter((e: unknown): e is string => typeof e === 'string' && e.trim().length > 0)
      : undefined;
  const details =
    body && typeof body === 'object' && body.details && typeof body.details === 'object'
      ? (body.details as WeeklyCapacityDetails & Record<string, any>)
      : undefined;

  const formattedCapacitySummary = formatWeeklyCapacityBreakdown(details);

  return {
    status: res.status,
    code,
    error: rawError,
    overridable,
    errors,
    violations,
    details,
    formattedCapacitySummary,
  };
}

export function toItemMutationError(
  err: unknown,
  fallbackMessage = 'Request failed'
): ParsedItemMutationError {
  if (err instanceof ItemMutationError) {
    return {
      status: err.status,
      code: err.code,
      error: err.message,
      overridable: err.overridable,
      errors: err.errors,
      violations: err.violations,
      details: err.details,
      formattedCapacitySummary:
        err.formattedCapacitySummary || formatWeeklyCapacityBreakdown(err.details),
    };
  }

  if (err && typeof err === 'object') {
    const anyErr = err as Record<string, any>;
    const code = typeof anyErr.code === 'string' ? anyErr.code : undefined;
    const overridable =
      typeof anyErr.overridable === 'boolean' ? anyErr.overridable : undefined;
    const details =
      anyErr.details && typeof anyErr.details === 'object' ? anyErr.details : undefined;
    const message =
      typeof anyErr.message === 'string' && anyErr.message.trim()
        ? anyErr.message.trim()
        : typeof anyErr.error === 'string' && anyErr.error.trim()
        ? anyErr.error.trim()
        : fallbackMessage;

    return {
      status: typeof anyErr.status === 'number' ? anyErr.status : 500,
      code,
      error: message,
      overridable,
      errors: Array.isArray(anyErr.errors) ? anyErr.errors : undefined,
      violations: Array.isArray(anyErr.violations) ? anyErr.violations : undefined,
      details,
      formattedCapacitySummary:
        typeof anyErr.formattedCapacitySummary === 'string'
          ? anyErr.formattedCapacitySummary
          : formatWeeklyCapacityBreakdown(details),
    };
  }

  return {
    status: 500,
    error: typeof err === 'string' && err.trim() ? err.trim() : fallbackMessage,
  };
}
