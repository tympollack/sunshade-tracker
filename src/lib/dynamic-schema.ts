import { lintProjectSettings } from './project-settings-schema';
import { validateProjectSettings as validateWithErrors } from './project-settings-validator';
import type { OnboardingStatus, ProjectSettings, ServiceTierLevel } from '@/types/tracker';
export * from '@/types/tracker';

export const DEFAULT_SERVICE_TIER: ServiceTierLevel = 'tier_1_sovereign';

export const SERVICE_TIER_VALUES: readonly ServiceTierLevel[] = [
  'tier_1_sovereign',
  'tier_2_catalyst',
  'tier_3_fractional',
] as const;

export const SERVICE_TIER_DEFAULT_SLA_HOURS: Record<ServiceTierLevel, number> = {
  tier_1_sovereign: 0,
  tier_2_catalyst: 48,
  tier_3_fractional: 12,
};

export const DEFAULT_ONBOARDING_STATUS: OnboardingStatus = 'discovery_pending';

/**
 * Type guard checking whether an unknown value is a supported ServiceTierLevel.
 */
export function isValidServiceTier(value: unknown): value is ServiceTierLevel {
  return (
    typeof value === 'string' &&
    (SERVICE_TIER_VALUES as readonly string[]).includes(value)
  );
}

/**
 * Parses a service tier value, falling back to 'tier_1_sovereign' when omitted
 * (undefined or null) and throwing on unknown identifiers.
 */
export function parseServiceTier(value: unknown): ServiceTierLevel {
  if (value === undefined || value === null) {
    return DEFAULT_SERVICE_TIER;
  }
  if (isValidServiceTier(value)) {
    return value;
  }
  throw new Error(
    `Invalid service_tier "${String(value)}". Expected one of: ${SERVICE_TIER_VALUES.join(', ')}`
  );
}

/**
 * Resolves the effective service tier from project settings, defaulting to
 * 'tier_1_sovereign' when service tier configuration is omitted or unrecognized.
 */
export function resolveServiceTier(
  settings?: Partial<ProjectSettings> | Record<string, any> | null
): ServiceTierLevel {
  const raw = settings?.service_tier;
  return isValidServiceTier(raw) ? raw : DEFAULT_SERVICE_TIER;
}

/**
 * Resolves the effective support SLA in hours for a project, falling back to
 * the default SLA for its resolved service tier when omitted or invalid.
 */
export function resolveSupportSlaHours(
  settings?: Partial<ProjectSettings> | Record<string, any> | null
): number {
  const raw = settings?.support_sla_hours;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  return SERVICE_TIER_DEFAULT_SLA_HOURS[resolveServiceTier(settings)];
}

/**
 * Applies default service tier metadata fields to a project settings object
 * when omitted. Does not mutate the input object.
 */
export function applyServiceTierDefaults(
  settings?: Partial<ProjectSettings> | Record<string, any> | null
): {
  service_tier: ServiceTierLevel;
  support_sla_hours: number;
  onboarding_status: OnboardingStatus;
} {
  const service_tier = resolveServiceTier(settings);
  const support_sla_hours = resolveSupportSlaHours(settings);
  const rawStatus = settings?.onboarding_status;
  const onboarding_status: OnboardingStatus =
    rawStatus === 'discovery_pending' ||
    rawStatus === 'blueprint_generated' ||
    rawStatus === 'active_execution' ||
    rawStatus === 'completed'
      ? rawStatus
      : DEFAULT_ONBOARDING_STATUS;

  return {
    service_tier,
    support_sla_hours,
    onboarding_status,
  };
}

/**
 * Runtime schema validator for project settings.
 * Validates hierarchy, statuses, custom fields, service tiers, automations, and templates.
 * Returns true if the settings payload is valid, false otherwise.
 */
export function validateProjectSettings(settings: unknown): boolean {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return false;
  }

  // 1. Cross-field linting & zod schema validation
  const lintResult = lintProjectSettings(settings);
  if (!lintResult.valid) {
    return false;
  }

  // 2. Deep settings, metrics, automations & templates validation
  const valResult = validateWithErrors(settings);
  if (!valResult.valid) {
    return false;
  }

  return true;
}
