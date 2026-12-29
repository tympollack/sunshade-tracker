import { z } from 'zod';

export const INDUSTRIES = [
  'logistics',
  'manufacturing',
  'field_services',
  'retail',
  'software_hardware',
  'other',
] as const;

export const CORE_STACK = [
  'quickbooks_xero',
  'salesforce_hubspot',
  'legacy_erp_as400',
  'sheets_excel',
  'custom_sql',
] as const;

export const PAIN_POINTS = [
  'manual_reentry',
  'inventory_desync',
  'spreadsheet_bottleneck',
  'hours_visibility',
] as const;

export const HOSTING_PREFERENCES = ['managed_cloud', 'isolated_edge'] as const;
export const ENGAGEMENT_TARGETS = ['self_serve', 'diagnostic_audit', 'advisory'] as const;

/** Average fully loaded labor cost used for the annual recovery estimate. */
export const AVERAGE_LABOR_COST_PER_HOUR = 35;
export const MIN_WASTED_HOURS = 5;
/** The slider tops out at "40+"; 40 is stored. */
export const MAX_WASTED_HOURS = 40;

const DOMAIN_RE = /^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/**
 * Bare domains only. Unicode domains (müller.de) are converted to Punycode
 * (xn--mller-kva.de). Returns null for anything with a scheme, path, port or space.
 */
export function normalizeDomain(input: string): string | null {
  const v = input.trim();
  if (!v || /[\s/?#@:\\]/.test(v)) return null;
  try {
    return new URL(`http://${v}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export const discoverySubmissionSchema = z.object({
  companyName: z.string().trim().min(1, 'Company name is required').max(200),
  domain: z
    .string()
    .trim()
    .min(3, 'Domain is required')
    .max(253)
    .transform((v) => normalizeDomain(v) ?? v)
    .pipe(z.string().regex(DOMAIN_RE, 'Enter a domain like example.com')),
  industry: z.enum(INDUSTRIES),
  coreStack: z.array(z.enum(CORE_STACK)).min(1, 'Pick at least one system'),
  primaryPainPoint: z.enum(PAIN_POINTS),
  wastedHoursPerWeek: z.number().int().min(MIN_WASTED_HOURS).max(MAX_WASTED_HOURS),
  hostingPreference: z.enum(HOSTING_PREFERENCES),
  engagementTarget: z.enum(ENGAGEMENT_TARGETS),
});

export type DiscoverySubmission = z.infer<typeof discoverySubmissionSchema>;

/** Annual labor recovery in USD: (hours * 52) * average hourly labor cost. */
export function computeAnnualLaborRecovery(wastedHoursPerWeek: number): number {
  return wastedHoursPerWeek * 52 * AVERAGE_LABOR_COST_PER_HOUR;
}
