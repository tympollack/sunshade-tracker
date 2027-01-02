import { sanitizePublicText, type RawWorkItemRow } from './publicBoardService';

export const CIVIC_HOURS_PER_REMEDIATED_AD = 4.5;
export const CIVIC_HOURS_PER_ZONING_DECREE = 3.0;
export const CIVIC_HOURS_PER_PORTED_AUDIT = 0.5;
export const CIVIC_BASELINE_HOURLY_RATE = 125;
export const COMMUNITY_SUBSCRIPTION_FEE = 0;

export type CivicCategoryKey = 'remediated_ad' | 'zoning_decree' | 'ported_audit';

export interface CivicRemediationEntry {
  id: string;
  external_ref_id: string | null;
  title: string;
  project_name: string | null;
  category: CivicCategoryKey;
  category_label: string;
  hours_reclaimed: number;
  realized_value_usd: number;
  status: string;
  updated_at: string | null;
}

export interface CivicDividendStatement {
  tenant_slug: string;
  tenant_name: string;
  generated_at: string;
  baseline_hourly_rate: number;
  community_subscription_fee: number;
  remediated_ads_count: number;
  zoning_decrees_count: number;
  active_ported_audits_count: number;
  total_hours_reclaimed: number;
  gross_realized_civic_value: number;
  net_realized_dividend: number;
  items: CivicRemediationEntry[];
}

const CATEGORY_META: Record<CivicCategoryKey, { label: string; hours: number }> = {
  remediated_ad: { label: 'Remediated Ad', hours: CIVIC_HOURS_PER_REMEDIATED_AD },
  zoning_decree: { label: 'Zoning Decree', hours: CIVIC_HOURS_PER_ZONING_DECREE },
  ported_audit: { label: 'Active Ported Audit', hours: CIVIC_HOURS_PER_PORTED_AUDIT },
};

/**
 * Classifies a public work item into a Civic Dividend category using explicit
 * metadata (`civic_category` / `category`) or unambiguous item_type markers.
 */
export function classifyCivicCategory(item: RawWorkItemRow): CivicCategoryKey | null {
  const meta = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
  const explicit = String(meta.civic_category ?? meta.category ?? '')
    .toLowerCase()
    .trim();

  if (
    explicit === 'remediated_ad' ||
    explicit === 'remediated_ads' ||
    explicit === 'ad_remediation' ||
    explicit === 'billboard'
  ) {
    return 'remediated_ad';
  }
  if (
    explicit === 'zoning_decree' ||
    explicit === 'zoning_decrees' ||
    explicit === 'decree' ||
    explicit === 'zoning'
  ) {
    return 'zoning_decree';
  }
  if (
    explicit === 'ported_audit' ||
    explicit === 'ported_audits' ||
    explicit === 'active_ported_audit' ||
    explicit === 'audit'
  ) {
    return 'ported_audit';
  }

  const itemType = String(item.item_type || '').toLowerCase().trim();
  if (itemType === 'remediated_ad' || itemType === 'ad_remediation') return 'remediated_ad';
  if (itemType === 'zoning_decree' || itemType === 'decree') return 'zoning_decree';
  if (itemType === 'ported_audit' || itemType === 'audit') return 'ported_audit';

  return null;
}

/**
 * Computes the Civic Dividend Statement from public-safe work items:
 * - Hours Reclaimed = (Remediated Ads * 4.5) + (Zoning Decrees * 3.0) + (Active Ported Audits * 0.5)
 * - Gross Realized Civic Value = Hours Reclaimed * $125/hr baseline
 * - Community Subscription Fee = $0.00 (100% Realized Dividend)
 */
export function calculateCivicDividendStatement(params: {
  tenantSlug: string;
  tenantName: string;
  rows: Array<RawWorkItemRow & { project_name?: string | null }>;
  generatedAt?: string;
}): CivicDividendStatement {
  let remediatedAds = 0;
  let zoningDecrees = 0;
  let portedAudits = 0;
  const entries: CivicRemediationEntry[] = [];

  for (const row of params.rows) {
    const meta = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
    if (meta.visibility === 'private' || meta.is_public === false) {
      continue;
    }

    const category = classifyCivicCategory(row);
    if (!category) continue;

    if (category === 'remediated_ad') remediatedAds += 1;
    else if (category === 'zoning_decree') zoningDecrees += 1;
    else if (category === 'ported_audit') portedAudits += 1;

    const cfg = CATEGORY_META[category];
    entries.push({
      id: row.id,
      external_ref_id: typeof row.external_ref_id === 'string' ? row.external_ref_id : null,
      title: sanitizePublicText(row.title) || 'Civic Item',
      project_name: sanitizePublicText(row.project_name),
      category,
      category_label: cfg.label,
      hours_reclaimed: cfg.hours,
      realized_value_usd: Math.round(cfg.hours * CIVIC_BASELINE_HOURLY_RATE * 100) / 100,
      status: typeof row.status === 'string' && row.status.trim() ? row.status.trim() : 'active',
      updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
    });
  }

  const totalHours =
    Math.round(
      (remediatedAds * CIVIC_HOURS_PER_REMEDIATED_AD +
        zoningDecrees * CIVIC_HOURS_PER_ZONING_DECREE +
        portedAudits * CIVIC_HOURS_PER_PORTED_AUDIT) *
        100
    ) / 100;

  const grossValue = Math.round(totalHours * CIVIC_BASELINE_HOURLY_RATE * 100) / 100;
  const netDividend = Math.round((grossValue - COMMUNITY_SUBSCRIPTION_FEE) * 100) / 100;

  entries.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || '') || a.title.localeCompare(b.title));

  return {
    tenant_slug: params.tenantSlug,
    tenant_name: params.tenantName,
    generated_at: params.generatedAt || new Date().toISOString(),
    baseline_hourly_rate: CIVIC_BASELINE_HOURLY_RATE,
    community_subscription_fee: COMMUNITY_SUBSCRIPTION_FEE,
    remediated_ads_count: remediatedAds,
    zoning_decrees_count: zoningDecrees,
    active_ported_audits_count: portedAudits,
    total_hours_reclaimed: totalHours,
    gross_realized_civic_value: grossValue,
    net_realized_dividend: netDividend,
    items: entries,
  };
}

function escapeCsvCell(value: string | number | null | undefined): string {
  let str = String(value ?? '');
  // Neutralize spreadsheet formula injection.
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Generates an RFC-4180 CSV export of the Civic Dividend Statement with
 * spreadsheet formula-injection neutralization.
 */
export function generateCivicStatementCsv(statement: CivicDividendStatement): string {
  const header = [
    'Ref ID',
    'Title',
    'Project',
    'Category',
    'Status',
    'Hours Reclaimed',
    'Baseline Rate ($/hr)',
    'Realized Civic Value ($)',
    'Updated At',
  ];

  const rows = statement.items.map((item) => [
    item.external_ref_id || item.id,
    item.title,
    item.project_name || '',
    item.category_label,
    item.status,
    item.hours_reclaimed.toFixed(2),
    statement.baseline_hourly_rate.toFixed(2),
    item.realized_value_usd.toFixed(2),
    item.updated_at ? item.updated_at.slice(0, 10) : '',
  ]);

  rows.push([
    'TOTAL',
    'Gross Realized Civic Value ($0.00 Community Fee)',
    '',
    '',
    '',
    statement.total_hours_reclaimed.toFixed(2),
    statement.baseline_hourly_rate.toFixed(2),
    statement.gross_realized_civic_value.toFixed(2),
    statement.generated_at.slice(0, 10),
  ]);

  return [header, ...rows].map((row) => row.map(escapeCsvCell).join(',')).join('\r\n');
}
