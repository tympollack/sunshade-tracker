import type {
  LedgerMode,
  EfficiencyBreakdownStats,
  ItemVerificationProof,
  WorkItemWithProjectMode,
} from '@/types/statements';

// ─── Dynamic Cascading Efficiency Statement Types ────────────────────────────

export interface EfficiencyMatchCriteria {
  item_types?: string[];
  statuses?: string[];
  metadata_tags?: Record<string, string | number | boolean>;
}

export interface EfficiencyCategoryRule {
  id: string;
  label: string;
  description?: string;
  hours_per_item: number;
  hourly_rate_override?: number | null;
  formula?: string | null;
  match?: EfficiencyMatchCriteria;
}

export interface EfficiencyStatementConfig {
  inherit_workspace_defaults?: boolean;
  baseline_hourly_rate: number;
  currency_symbol: string;
  work_unit_field: string;
  default_hours_per_unit: number;
  platform_subscription_fee: number;
  categories: EfficiencyCategoryRule[];
}

export interface CalculatedCategoryMetric {
  id: string;
  label: string;
  description: string;
  matched_count: number;
  unit_sum: number;
  hours_reclaimed: number;
  hourly_rate: number;
  realized_value: number;
  formula_used: string | null;
}

export interface CalculatedStatementMetrics {
  currency_symbol: string;
  baseline_hourly_rate: number;
  work_unit_field: string;
  default_hours_per_unit: number;
  total_items_evaluated: number;
  total_hours_reclaimed: number;
  gross_realized_value: number;
  platform_subscription_fee: number;
  net_realized_savings: number;
  categories: CalculatedCategoryMetric[];
}

export const DEFAULT_EFFICIENCY_STATEMENT_CONFIG: EfficiencyStatementConfig = {
  inherit_workspace_defaults: true,
  baseline_hourly_rate: 125,
  currency_symbol: '$',
  work_unit_field: 'story_points',
  default_hours_per_unit: 2.0,
  platform_subscription_fee: 0.0,
  categories: [],
};

const MAX_FORMULA_LENGTH = 256;
const MAX_FORMULA_DEPTH = 16;

type FormulaToken =
  | { type: 'num'; value: number }
  | { type: 'ident'; value: string }
  | { type: 'op'; value: '+' | '-' | '*' | '/' }
  | { type: 'paren'; value: '(' | ')' };

function tokenizeFormula(expr: string): FormulaToken[] | null {
  const tokens: FormulaToken[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/') {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: 'paren', value: ch });
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let numStr = '';
      let dotCount = 0;
      while (i < expr.length && /[0-9.]/.test(expr[i])) {
        if (expr[i] === '.') dotCount++;
        if (dotCount > 1) return null;
        numStr += expr[i++];
      }
      const value = Number(numStr);
      if (!Number.isFinite(value)) return null;
      tokens.push({ type: 'num', value });
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let ident = '';
      while (i < expr.length && /[a-zA-Z0-9_]/.test(expr[i])) {
        ident += expr[i++];
      }
      tokens.push({ type: 'ident', value: ident });
      continue;
    }
    return null;
  }
  return tokens;
}

/**
 * Evaluates a bounded arithmetic formula string safely without eval/Function.
 * Supported operators: +, -, *, /, parentheses, unary minus/plus.
 * Returns null if the expression is malformed, references an unknown variable,
 * or produces a non-finite result (e.g. division by zero).
 */
export function evaluateSafeFormula(
  formula: string,
  variables: Record<string, number>
): number | null {
  if (typeof formula !== 'string') return null;
  const trimmed = formula.trim();
  if (!trimmed || trimmed.length > MAX_FORMULA_LENGTH) return null;

  const tokens = tokenizeFormula(trimmed);
  if (!tokens || tokens.length === 0) return null;

  let pos = 0;

  const parseExpression = (depth: number): number | null => {
    if (depth > MAX_FORMULA_DEPTH) return null;
    let left = parseTerm(depth + 1);
    if (left === null) return null;
    while (pos < tokens.length) {
      const tok = tokens[pos];
      if (tok.type === 'op' && (tok.value === '+' || tok.value === '-')) {
        pos++;
        const right = parseTerm(depth + 1);
        if (right === null) return null;
        left = tok.value === '+' ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  };

  const parseTerm = (depth: number): number | null => {
    if (depth > MAX_FORMULA_DEPTH) return null;
    let left = parseFactor(depth + 1);
    if (left === null) return null;
    while (pos < tokens.length) {
      const tok = tokens[pos];
      if (tok.type === 'op' && (tok.value === '*' || tok.value === '/')) {
        pos++;
        const right = parseFactor(depth + 1);
        if (right === null) return null;
        if (tok.value === '/') {
          if (right === 0) return null;
          left = left / right;
        } else {
          left = left * right;
        }
      } else {
        break;
      }
    }
    return left;
  };

  const parseFactor = (depth: number): number | null => {
    if (depth > MAX_FORMULA_DEPTH || pos >= tokens.length) return null;
    const tok = tokens[pos];
    if (tok.type === 'op' && (tok.value === '-' || tok.value === '+')) {
      pos++;
      const operand = parseFactor(depth + 1);
      if (operand === null) return null;
      return tok.value === '-' ? -operand : operand;
    }
    if (tok.type === 'num') {
      pos++;
      return tok.value;
    }
    if (tok.type === 'ident') {
      pos++;
      if (!Object.prototype.hasOwnProperty.call(variables, tok.value)) return null;
      const val = variables[tok.value];
      return typeof val === 'number' && Number.isFinite(val) ? val : null;
    }
    if (tok.type === 'paren' && tok.value === '(') {
      pos++;
      const inner = parseExpression(depth + 1);
      if (inner === null || pos >= tokens.length) return null;
      const close = tokens[pos];
      if (close.type !== 'paren' || close.value !== ')') return null;
      pos++;
      return inner;
    }
    return null;
  };

  const result = parseExpression(0);
  if (result === null || pos !== tokens.length || !Number.isFinite(result)) {
    return null;
  }
  return result;
}

function sanitizeFiniteNumber(
  value: unknown,
  fallback: number,
  opts?: { min?: number; strictPositive?: boolean }
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  if (opts?.strictPositive && value <= 0) return fallback;
  if (opts?.min !== undefined && value < opts.min) return fallback;
  return value;
}

function sanitizeCategoryRule(raw: any, index: number, defaultHours: number): EfficiencyCategoryRule | null {
  if (!raw || typeof raw !== 'object') return null;
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : '';
  if (!label) return null;

  const id =
    typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : label
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '') || `category-${index + 1}`;

  const rawMatch = raw.match && typeof raw.match === 'object' ? raw.match : undefined;
  const match: EfficiencyMatchCriteria | undefined = rawMatch
    ? {
        ...(Array.isArray(rawMatch.item_types)
          ? {
              item_types: rawMatch.item_types
                .filter((t: any) => typeof t === 'string' && t.trim())
                .map((t: string) => t.trim()),
            }
          : {}),
        ...(Array.isArray(rawMatch.statuses)
          ? {
              statuses: rawMatch.statuses
                .filter((s: any) => typeof s === 'string' && s.trim())
                .map((s: string) => s.trim()),
            }
          : {}),
        ...(rawMatch.metadata_tags &&
        typeof rawMatch.metadata_tags === 'object' &&
        !Array.isArray(rawMatch.metadata_tags)
          ? { metadata_tags: { ...rawMatch.metadata_tags } }
          : {}),
      }
    : undefined;

  const rateOverride =
    raw.hourly_rate_override === null || raw.hourly_rate_override === undefined
      ? null
      : typeof raw.hourly_rate_override === 'number' &&
        Number.isFinite(raw.hourly_rate_override) &&
        raw.hourly_rate_override >= 0
      ? raw.hourly_rate_override
      : null;

  return {
    id,
    label,
    description: typeof raw.description === 'string' ? raw.description : '',
    hours_per_item: sanitizeFiniteNumber(raw.hours_per_item, defaultHours, { min: 0 }),
    hourly_rate_override: rateOverride,
    formula: typeof raw.formula === 'string' && raw.formula.trim() ? raw.formula.trim() : null,
    match,
  };
}

/**
 * Builds a sparse project-level override containing only fields that differ
 * from the effective workspace defaults when `inherit_workspace_defaults !== false`.
 * Prevents project saves from freezing inherited workspace defaults.
 */
export function buildSparseProjectEfficiencyOverride(
  workspaceDefaults: EfficiencyStatementConfig,
  submitted: Partial<EfficiencyStatementConfig>,
  normalized: EfficiencyStatementConfig
): Partial<EfficiencyStatementConfig> {
  if (submitted.inherit_workspace_defaults === false) {
    return {
      inherit_workspace_defaults: false,
      baseline_hourly_rate: normalized.baseline_hourly_rate,
      currency_symbol: normalized.currency_symbol,
      work_unit_field: normalized.work_unit_field,
      default_hours_per_unit: normalized.default_hours_per_unit,
      platform_subscription_fee: normalized.platform_subscription_fee,
      categories: normalized.categories,
    };
  }

  const sparse: Partial<EfficiencyStatementConfig> = {
    inherit_workspace_defaults: true,
  };

  if (normalized.baseline_hourly_rate !== workspaceDefaults.baseline_hourly_rate) {
    sparse.baseline_hourly_rate = normalized.baseline_hourly_rate;
  }
  if (normalized.currency_symbol !== workspaceDefaults.currency_symbol) {
    sparse.currency_symbol = normalized.currency_symbol;
  }
  if (normalized.work_unit_field !== workspaceDefaults.work_unit_field) {
    sparse.work_unit_field = normalized.work_unit_field;
  }
  if (normalized.default_hours_per_unit !== workspaceDefaults.default_hours_per_unit) {
    sparse.default_hours_per_unit = normalized.default_hours_per_unit;
  }
  if (normalized.platform_subscription_fee !== workspaceDefaults.platform_subscription_fee) {
    sparse.platform_subscription_fee = normalized.platform_subscription_fee;
  }

  const sameCategories =
    JSON.stringify(normalized.categories) === JSON.stringify(workspaceDefaults.categories);
  if (!sameCategories) {
    sparse.categories = normalized.categories;
  }

  return sparse;
}

/**
 * Pure hierarchical config merger cascading:
 *   DEFAULT_EFFICIENCY_STATEMENT_CONFIG -> tenantConfig -> projectConfig
 * When projectConfig.inherit_workspace_defaults === false, tenantConfig is skipped.
 */
export function mergeEfficiencyConfigs(
  tenantConfig?: Partial<EfficiencyStatementConfig> | null,
  projectConfig?: Partial<EfficiencyStatementConfig> | null
): EfficiencyStatementConfig {
  const inheritWorkspace = projectConfig?.inherit_workspace_defaults !== false;
  const baseTenant = inheritWorkspace && tenantConfig && typeof tenantConfig === 'object'
    ? tenantConfig
    : undefined;
  const proj = projectConfig && typeof projectConfig === 'object' ? projectConfig : undefined;

  const defaultHours = sanitizeFiniteNumber(
    proj?.default_hours_per_unit ?? baseTenant?.default_hours_per_unit,
    DEFAULT_EFFICIENCY_STATEMENT_CONFIG.default_hours_per_unit,
    { min: 0 }
  );

  const baselineHourlyRate = sanitizeFiniteNumber(
    proj?.baseline_hourly_rate ?? baseTenant?.baseline_hourly_rate,
    DEFAULT_EFFICIENCY_STATEMENT_CONFIG.baseline_hourly_rate,
    { strictPositive: true }
  );

  const currencySymbol =
    typeof proj?.currency_symbol === 'string' && proj.currency_symbol.trim()
      ? proj.currency_symbol.trim()
      : typeof baseTenant?.currency_symbol === 'string' && baseTenant.currency_symbol.trim()
      ? baseTenant.currency_symbol.trim()
      : DEFAULT_EFFICIENCY_STATEMENT_CONFIG.currency_symbol;

  const workUnitField =
    typeof proj?.work_unit_field === 'string' && proj.work_unit_field.trim()
      ? proj.work_unit_field.trim()
      : typeof baseTenant?.work_unit_field === 'string' && baseTenant.work_unit_field.trim()
      ? baseTenant.work_unit_field.trim()
      : DEFAULT_EFFICIENCY_STATEMENT_CONFIG.work_unit_field;

  const platformSubscriptionFee = sanitizeFiniteNumber(
    proj?.platform_subscription_fee ?? baseTenant?.platform_subscription_fee,
    DEFAULT_EFFICIENCY_STATEMENT_CONFIG.platform_subscription_fee,
    { min: 0 }
  );

  const rawCategories = Array.isArray(proj?.categories)
    ? proj.categories
    : Array.isArray(baseTenant?.categories)
    ? baseTenant.categories
    : [];

  const categories = rawCategories
    .map((cat, idx) => sanitizeCategoryRule(cat, idx, defaultHours))
    .filter((cat): cat is EfficiencyCategoryRule => cat !== null);

  return {
    inherit_workspace_defaults: inheritWorkspace,
    baseline_hourly_rate: baselineHourlyRate,
    currency_symbol: currencySymbol,
    work_unit_field: workUnitField,
    default_hours_per_unit: defaultHours,
    platform_subscription_fee: platformSubscriptionFee,
    categories,
  };
}

/**
 * Evaluates whether a work item satisfies a category's match predicates
 * across item_type, status, and metadata tag key/value pairs.
 */
export function matchesCategoryCriteria(
  item: Record<string, any>,
  match?: EfficiencyMatchCriteria
): boolean {
  if (!match) return true;

  if (Array.isArray(match.item_types) && match.item_types.length > 0) {
    const itemType = String(item?.item_type || '').trim().toLowerCase();
    const allowed = match.item_types.some((t) => String(t).trim().toLowerCase() === itemType);
    if (!allowed) return false;
  }

  if (Array.isArray(match.statuses) && match.statuses.length > 0) {
    const status = String(item?.status || '').trim().toLowerCase();
    const allowed = match.statuses.some((s) => String(s).trim().toLowerCase() === status);
    if (!allowed) return false;
  }

  if (match.metadata_tags && typeof match.metadata_tags === 'object') {
    const meta = item?.metadata && typeof item.metadata === 'object' ? item.metadata : {};
    for (const [key, expected] of Object.entries(match.metadata_tags)) {
      if (expected === '' || expected === undefined || expected === null) continue;
      const actual = meta[key];
      if (actual === undefined || actual === null) return false;
      if (Array.isArray(actual)) {
        const expNorm = String(expected).trim().toLowerCase();
        const found = actual.some((el) => String(el).trim().toLowerCase() === expNorm);
        if (!found) return false;
      } else if (typeof expected === 'string') {
        if (String(actual).trim().toLowerCase() !== expected.trim().toLowerCase()) {
          return false;
        }
      } else if (typeof expected === 'boolean') {
        const actBool =
          typeof actual === 'boolean'
            ? actual
            : String(actual).trim().toLowerCase() === 'true';
        if (actBool !== expected) return false;
      } else if (Number(actual) !== Number(expected)) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Config-driven statement calculator supporting dynamic category match predicates,
 * safe formula expressions, and per-category hourly rate overrides.
 */
export function calculateStatementMetrics(
  items: Array<Record<string, any>>,
  config: EfficiencyStatementConfig
): CalculatedStatementMetrics {
  const safeConfig = mergeEfficiencyConfigs(config);
  const safeItems = Array.isArray(items) ? items : [];
  const unitField = safeConfig.work_unit_field;

  let totalHours = 0;
  let grossValue = 0;

  const categories: CalculatedCategoryMetric[] = safeConfig.categories.map((cat) => {
    const matched = safeItems.filter((item) => matchesCategoryCriteria(item, cat.match));
    const matchedCount = matched.length;
    const unitSum = matched.reduce((acc, item) => {
      const rawVal = item?.metadata?.[unitField] ?? item?.[unitField];
      const num = Number(rawVal);
      return Number.isFinite(num) && num > 0 ? acc + num : acc;
    }, 0);

    const hourlyRate = cat.hourly_rate_override ?? safeConfig.baseline_hourly_rate;
    const hoursPerItem =
      typeof cat.hours_per_item === 'number' && Number.isFinite(cat.hours_per_item) && cat.hours_per_item >= 0
        ? cat.hours_per_item
        : safeConfig.default_hours_per_unit;

    let hoursReclaimed: number;
    let formulaUsed: string | null = null;

    if (cat.formula) {
      const evaluated = evaluateSafeFormula(cat.formula, {
        item_count: matchedCount,
        hours_per_item: hoursPerItem,
        unit_sum: unitSum,
        default_hours_per_unit: safeConfig.default_hours_per_unit,
        baseline_hourly_rate: safeConfig.baseline_hourly_rate,
        hourly_rate: hourlyRate,
      });
      if (evaluated !== null && evaluated >= 0) {
        hoursReclaimed = Number(evaluated.toFixed(2));
        formulaUsed = cat.formula;
      } else {
        hoursReclaimed = Number((matchedCount * hoursPerItem).toFixed(2));
      }
    } else {
      hoursReclaimed = Number((matchedCount * hoursPerItem).toFixed(2));
    }

    const realizedValue = Number((hoursReclaimed * hourlyRate).toFixed(2));
    totalHours += hoursReclaimed;
    grossValue += realizedValue;

    return {
      id: cat.id,
      label: cat.label,
      description: cat.description || '',
      matched_count: matchedCount,
      unit_sum: Number(unitSum.toFixed(2)),
      hours_reclaimed: hoursReclaimed,
      hourly_rate: hourlyRate,
      realized_value: realizedValue,
      formula_used: formulaUsed,
    };
  });

  const roundedHours = Number(totalHours.toFixed(2));
  const roundedGross = Number(grossValue.toFixed(2));
  const fee = safeConfig.platform_subscription_fee;
  const netSavings = Number((roundedGross - fee).toFixed(2));

  return {
    currency_symbol: safeConfig.currency_symbol,
    baseline_hourly_rate: safeConfig.baseline_hourly_rate,
    work_unit_field: unitField,
    default_hours_per_unit: safeConfig.default_hours_per_unit,
    total_items_evaluated: safeItems.length,
    total_hours_reclaimed: roundedHours,
    gross_realized_value: roundedGross,
    platform_subscription_fee: fee,
    net_realized_savings: netSavings,
    categories,
  };
}

export interface ItemizedYield {
  id: string;
  frictionPoint: string;
  description: string;
  metric: string;
  hoursReclaimed: number;
  ratePerHour: number;
  realizedValue: number;
}

export interface EfficiencySummaryKPIs {
  completedItemsCount: number;
  activeProjectsCount: number;
  totalItemsCount: number;
  totalHoursReclaimed: number;
  hourlyRate: number;
  currencySymbol?: string;
  velocityFactor: string;
  grossRealizedValue: number;
  platformSubscriptionFee: number;
  netRealizedSavings: number;
  breakdown?: EfficiencyBreakdownStats;
}

export interface EfficiencyStatementDateRange {
  periodLabel: string;
  startDate: string;
  endDate: string;
}

export interface EfficiencyCacheMeta {
  hit: boolean;
  source: 'snapshot' | 'rollup' | 'live';
  periodType: string;
  periodKey: string;
  configVersion: string;
  sourceMaxUpdatedAt: string | null;
  isClosed: boolean;
  etag: string;
}

export interface EfficiencyMetricsPayload {
  tenant: {
    slug: string;
    name: string;
    tier: string;
  };
  dateRange: EfficiencyStatementDateRange;
  kpis: EfficiencySummaryKPIs;
  itemizedYields: ItemizedYield[];
  ecosystemNote: string;
  generatedAt: string;
  cache?: EfficiencyCacheMeta;
}

export interface ComputeMetricsOptions {
  tenantSlug: string;
  tenantName?: string;
  tier?: string;
  completedItemsCount?: number;
  activeProjectsCount?: number;
  totalItemsCount?: number;
  hourlyRate?: number;
  velocityFactor?: string;
  startDate?: string;
  endDate?: string;
  periodMultiplier?: number;
  projectMonths?: number;
  // Item-level and project-level filtering inputs
  items?: WorkItemWithProjectMode[];
  verifiedItemsCount?: number;
  personalExcludedCount?: number;
  unverifiedExcludedCount?: number;
  qualifyingProjectsCount?: number;
}

const DEFAULT_HOURLY_RATE = 125;
const DEFAULT_VELOCITY_FACTOR = '+18%';
export const ECOSYSTEM_NOTE =
  'Built to eliminate busywork. Spend your reclaimed hours building, not managing administrative overhead.';

export const COMPLETION_STATUSES = new Set([
  'complete',
  'completed',
  'done',
  'closed',
  'resolved',
  'shipped',
  'published',
]);

/**
 * Resolves the set of terminal completion status IDs for a project's workflow settings.
 * Explicit `is_completed` / `lifecycle_category` flags and configured `completed_statuses`
 * buckets take precedence; legacy final-column fallback applies only when no status
 * explicitly opts into completion and the final column is not explicitly non-terminal.
 * Note: `approved` is intentionally excluded from built-in defaults so pre-publish gates
 * (e.g. Marketing template's Approved -> Published) do not inflate completed totals.
 */
export function resolveProjectCompletionStatuses(projectSettings?: any): Set<string> {
  const completionSet = new Set<string>(COMPLETION_STATUSES);

  const configuredCompletedBuckets = [
    ...(Array.isArray(projectSettings?.completed_statuses)
      ? projectSettings.completed_statuses
      : []),
    ...(Array.isArray(projectSettings?.sprint_metrics?.completed_statuses)
      ? projectSettings.sprint_metrics.completed_statuses
      : []),
  ];
  for (const s of configuredCompletedBuckets) {
    if (typeof s === 'string' && s.trim()) {
      completionSet.add(s.trim().toLowerCase());
    }
  }

  const statuses: Array<{
    id?: string;
    label?: string;
    is_completed?: boolean;
    lifecycle_category?: string;
  }> = Array.isArray(projectSettings?.statuses) ? projectSettings.statuses : [];

  let hasExplicitTerminal = false;
  for (const s of statuses) {
    const id = String(s?.id || '').trim().toLowerCase();
    const label = String(s?.label || '').trim().toLowerCase();
    const lifecycle = String(s?.lifecycle_category || '').trim().toLowerCase();

    if (s?.is_completed === false || (lifecycle && lifecycle !== 'terminal')) {
      if (id) completionSet.delete(id);
      continue;
    }

    if (s?.is_completed === true || lifecycle === 'terminal') {
      hasExplicitTerminal = true;
      if (id) completionSet.add(id);
      continue;
    }

    if (COMPLETION_STATUSES.has(id) || COMPLETION_STATUSES.has(label)) {
      if (id) completionSet.add(id);
    }
  }

  if (statuses.length > 0 && !hasExplicitTerminal) {
    const last = statuses[statuses.length - 1];
    const lastLifecycle = String(last?.lifecycle_category || '').trim().toLowerCase();
    if (
      last?.id &&
      last.is_completed !== false &&
      (!lastLifecycle || lastLifecycle === 'terminal')
    ) {
      completionSet.add(String(last.id).trim().toLowerCase());
    }
  }

  return completionSet;
}

export const GIT_COMMIT_SHA_REGEX = /^(commit-|sha-)?[0-9a-f]{3,40}$/i;
export const PR_URL_REGEX = /^https?:\/\/[^\s/$.?#].[^\s]*(\/pull\/|\/merge_requests?\/|\/pull-requests?\/)\d+/i;
export const ZKP_PROOF_REGEX = /^[a-zA-Z0-9_\-]{8,128}$/;

/**
 * Validates whether a completed item possesses verifiable artifact proof of execution.
 * Checks for git commit hashes, pull requests, ZKP attestations, or structured AI telemetry logs.
 */
export function hasVerifiableArtifactProof(
  item: WorkItemWithProjectMode
): ItemVerificationProof {
  const meta = item.metadata || {};

  // 1. Git Commit SHA / Hash
  if (meta.commit_sha && GIT_COMMIT_SHA_REGEX.test(String(meta.commit_sha).trim())) {
    return {
      hasArtifactProof: true,
      proofType: 'commit_sha',
      proofRef: String(meta.commit_sha).trim(),
    };
  }

  if (meta.commit_hash && GIT_COMMIT_SHA_REGEX.test(String(meta.commit_hash).trim())) {
    return {
      hasArtifactProof: true,
      proofType: 'commit_sha',
      proofRef: String(meta.commit_hash).trim(),
    };
  }

  if (Array.isArray(meta.commit_hashes)) {
    const validHash = meta.commit_hashes.find(
      (h: any) => typeof h === 'string' && GIT_COMMIT_SHA_REGEX.test(h.trim())
    );
    if (validHash) {
      return {
        hasArtifactProof: true,
        proofType: 'commit_sha',
        proofRef: String(validHash).trim(),
      };
    }
  }

  // 2. Pull Request URL or Number
  if (meta.pr_url && typeof meta.pr_url === 'string') {
    const trimmed = meta.pr_url.trim();
    if (PR_URL_REGEX.test(trimmed) || (trimmed.startsWith('http') && trimmed.includes('/pull/'))) {
      return {
        hasArtifactProof: true,
        proofType: 'pr_url',
        proofRef: trimmed,
      };
    }
  }

  if (Array.isArray(meta.pr_urls)) {
    const validUrl = meta.pr_urls.find(
      (u: any) =>
        typeof u === 'string' &&
        (PR_URL_REGEX.test(u.trim()) || (u.trim().startsWith('http') && u.includes('/pull/')))
    );
    if (validUrl) {
      return {
        hasArtifactProof: true,
        proofType: 'pr_url',
        proofRef: String(validUrl).trim(),
      };
    }
  }

  if (meta.pr_number !== undefined && meta.pr_number !== null) {
    const isNum = typeof meta.pr_number === 'number' && Number.isInteger(meta.pr_number) && meta.pr_number > 0;
    const isNumStr = typeof meta.pr_number === 'string' && /^\d+$/.test(meta.pr_number.trim()) && Number(meta.pr_number.trim()) > 0;
    if (isNum || isNumStr) {
      return {
        hasArtifactProof: true,
        proofType: 'pr_url',
        proofRef: String(meta.pr_number).trim(),
      };
    }
  }

  // 3. ZKP Attestation
  if (meta.zkp_attestation_id) {
    const s = String(meta.zkp_attestation_id).trim();
    if (ZKP_PROOF_REGEX.test(s) && !/^(true|false|null|undefined)$/i.test(s)) {
      return {
        hasArtifactProof: true,
        proofType: 'zkp_attestation_id',
        proofRef: s,
      };
    }
  }

  if (meta.zkp_hash) {
    const s = String(meta.zkp_hash).trim();
    if (ZKP_PROOF_REGEX.test(s) && !/^(true|false|null|undefined)$/i.test(s)) {
      return {
        hasArtifactProof: true,
        proofType: 'zkp_attestation_id',
        proofRef: s,
      };
    }
  }

  // 4. Structured AI Telemetry Logs
  if (
    Array.isArray(meta.ai_usage_logs) &&
    meta.ai_usage_logs.length > 0 &&
    typeof meta.ai_usage_logs[0] === 'object' &&
    meta.ai_usage_logs[0] !== null
  ) {
    return {
      hasArtifactProof: true,
      proofType: 'ai_usage_logs',
      proofRef: 'verified_telemetry_logs',
    };
  }

  return { hasArtifactProof: false };
}

/**
 * Pure calculation engine for deriving administrative drag hours reclaimed,
 * itemized yields, and realized financial value with Anti-Chore-Farming protection.
 *
 * Rules:
 * 1. Personal organizer projects ('personal_organizer') are strictly excluded from $125/hr
 *    commercial efficiency statements ($0.00 and 0.0 hrs).
 * 2. Backlog Triage & State Sync (0.05 hrs / 3 min per item) is awarded to completed items
 *    in 'standard_workspace' and 'audited_production'.
 * 3. Autonomous Review & Dev Cycles (0.20 hrs / 12 min per item) is strictly awarded ONLY
 *    to items possessing verified artifact proof (commit_sha, pr_url, zkp, or ai_usage_logs).
 * 4. Hierarchical Status Rollup (2.0 hrs/proj-mo) only counts non-personal projects with at least
 *    3 verified completed items.
 */
export function computeEfficiencyMetrics(
  opts: ComputeMetricsOptions
): EfficiencyMetricsPayload {
  const rate = opts.hourlyRate ?? DEFAULT_HOURLY_RATE;
  let verifiedArtifactCount = 0;
  let standardOrAuditedCompletedCount = 0;
  let personalExcludedCount = 0;
  let unverifiedExcludedCount = 0;
  let activeProjectsCount = opts.activeProjectsCount ?? 0;
  let totalItemsCount = opts.totalItemsCount ?? 0;
  let effectiveProjectMonths = 0;

  // Calculate period duration in months
  let durationMonths = opts.periodMultiplier ?? 1;
  if (!opts.periodMultiplier && opts.startDate && opts.endDate) {
    const sMs = new Date(opts.startDate).getTime();
    const eMs = new Date(opts.endDate).getTime();
    if (!isNaN(sMs) && !isNaN(eMs) && eMs >= sMs) {
      const days = (eMs - sMs) / (1000 * 60 * 60 * 24);
      if (days >= 350 && days <= 370) {
        durationMonths = 12;
      } else if (days >= 85 && days <= 95) {
        durationMonths = 3;
      } else if (days >= 27 && days <= 32) {
        durationMonths = 1;
      } else {
        durationMonths = Number(Math.max(1 / 30, days / 30.4375).toFixed(2));
      }
    }
  }

  if (Array.isArray(opts.items)) {
    totalItemsCount = opts.totalItemsCount ?? opts.items.length;
    const projectVerifiedCounts = new Map<string, number>();
    let personalItemsCount = 0;

    for (const item of opts.items) {
      const status = String(item.status || '').toLowerCase().trim();
      const isCompleted = item.is_completed !== undefined ? Boolean(item.is_completed) : COMPLETION_STATUSES.has(status);

      const ledgerMode: LedgerMode = item.project_ledger_mode || 'standard_workspace';
      if (ledgerMode === 'personal_organizer') {
        personalItemsCount++;
      }

      if (!isCompleted) continue;

      if (ledgerMode === 'personal_organizer') {
        // Excluded from commercial statements
        personalExcludedCount++;
        continue;
      }

      // Qualifying workspace/production item
      standardOrAuditedCompletedCount++;

      const proof = hasVerifiableArtifactProof(item);
      if (proof.hasArtifactProof) {
        verifiedArtifactCount++;
        const currentCount = projectVerifiedCounts.get(item.project_id) || 0;
        projectVerifiedCounts.set(item.project_id, currentCount + 1);
      } else {
        unverifiedExcludedCount++;
      }
    }

    // Projects qualifying for hierarchical status rollup: non-personal and >= 3 verified items
    let qualifyingProjects = 0;
    const qualifyingProjectIds = new Set<string>();
    for (const [projId, count] of projectVerifiedCounts.entries()) {
      if (count >= 3) {
        qualifyingProjects++;
        qualifyingProjectIds.add(projId);
      }
    }

    // If activeProjectsCount is explicitly passed, respect it unless all items are personal organizer items
    const isPersonalOnly = opts.items.length > 0 && personalItemsCount === opts.items.length;

    if (isPersonalOnly) {
      activeProjectsCount = 0;
      effectiveProjectMonths = 0;
    } else if (opts.activeProjectsCount !== undefined) {
      activeProjectsCount = opts.activeProjectsCount;
      effectiveProjectMonths =
        qualifyingProjects === 0
          ? 0
          : opts.projectMonths !== undefined
          ? opts.projectMonths
          : activeProjectsCount * durationMonths;
    } else {
      activeProjectsCount = qualifyingProjects;

      // Track active months strictly for qualifying commercial projects
      const qualifyingProjectMonthsMap = new Map<string, Set<string>>();
      for (const item of opts.items) {
        if (!item.project_id || !qualifyingProjectIds.has(item.project_id)) continue;
        const tsList = [item.created_at, item.updated_at, item.metadata?.completed_at]
          .filter(Boolean)
          .map((t: string) => new Date(t).getTime())
          .filter((ms: number) => !isNaN(ms) && ms > 0);
        if (tsList.length > 0) {
          if (!qualifyingProjectMonthsMap.has(item.project_id)) {
            qualifyingProjectMonthsMap.set(item.project_id, new Set<string>());
          }
          const set = qualifyingProjectMonthsMap.get(item.project_id)!;
          for (const ms of tsList) {
            set.add(new Date(ms).toISOString().slice(0, 7));
          }
        }
      }

      let calculatedProjectMonths = 0;
      for (const set of qualifyingProjectMonthsMap.values()) {
        calculatedProjectMonths += set.size;
      }
      if (calculatedProjectMonths === 0 && qualifyingProjects > 0) {
        calculatedProjectMonths = Number((qualifyingProjects * durationMonths).toFixed(2));
      }

      // If zero qualifying projects, hierarchy hours and project-months must strictly be 0
      effectiveProjectMonths =
        qualifyingProjects === 0
          ? 0
          : opts.projectMonths !== undefined
          ? Math.min(opts.projectMonths, calculatedProjectMonths)
          : calculatedProjectMonths;
    }
  } else {
    // Fallback when aggregate counts are passed directly
    personalExcludedCount = opts.personalExcludedCount ?? 0;
    unverifiedExcludedCount = opts.unverifiedExcludedCount ?? 0;

    if (opts.verifiedItemsCount !== undefined) {
      verifiedArtifactCount = opts.verifiedItemsCount;
      standardOrAuditedCompletedCount =
        opts.completedItemsCount ?? verifiedArtifactCount + unverifiedExcludedCount;
    } else {
      // Backward-compatible fallback for legacy unsegmented aggregate options
      const rawCompleted = Math.max(0, Math.floor(opts.completedItemsCount || 0));
      verifiedArtifactCount = Math.max(0, rawCompleted - unverifiedExcludedCount);
      standardOrAuditedCompletedCount = rawCompleted;
    }

    if (opts.qualifyingProjectsCount !== undefined) {
      activeProjectsCount = opts.qualifyingProjectsCount;
    }

    effectiveProjectMonths =
      activeProjectsCount === 0
        ? 0
        : opts.projectMonths !== undefined
        ? opts.projectMonths
        : activeProjectsCount * durationMonths;
  }

  const completedCount = standardOrAuditedCompletedCount;
  const velocity =
    opts.velocityFactor !== undefined
      ? opts.velocityFactor
      : completedCount === 0
      ? '0%'
      : DEFAULT_VELOCITY_FACTOR;

  // ─── Itemized Yield Breakdown ──────────────────────────────────────────────
  // 1. Hierarchical Status Rollup: 2.0 hrs per qualifying active project/month
  const hierarchyHours = Number((effectiveProjectMonths * 2.0).toFixed(2));
  const hierarchyValue = Number((hierarchyHours * rate).toFixed(2));

  // 2. Backlog Triage & State Sync: 0.05 hrs (3 min) per completed standard/audited item
  const triageHours = Number((standardOrAuditedCompletedCount * 0.05).toFixed(2));
  const triageValue = Number((triageHours * rate).toFixed(2));

  // 3. Autonomous Review & Dev Cycles: 0.20 hrs (12 min) ONLY per verified artifact item
  const autonomousHours = Number((verifiedArtifactCount * 0.2).toFixed(2));
  const autonomousValue = Number((autonomousHours * rate).toFixed(2));

  // Total Reclaimed Hours
  const totalHours = Number((hierarchyHours + triageHours + autonomousHours).toFixed(2));
  const grossValue = Number((totalHours * rate).toFixed(2));
  const subscriptionFee = 0.0;
  const netSavings = grossValue;

  const breakdown: EfficiencyBreakdownStats = {
    verifiedArtifactCount,
    personalExcludedCount,
    unverifiedExcludedCount,
    totalConsideredCount: completedCount + personalExcludedCount,
  };

  const itemizedYields: ItemizedYield[] = [
    {
      id: 'hierarchical-status-rollup',
      frictionPoint: 'Hierarchical Status Rollup',
      description:
        '15–30 min per project/week saved via automated hierarchy queries & real-time progress rollups (min. 3 verified completions).',
      metric: `${activeProjectsCount} active project${activeProjectsCount === 1 ? '' : 's'} (${effectiveProjectMonths} proj-mo)`,
      hoursReclaimed: hierarchyHours,
      ratePerHour: rate,
      realizedValue: hierarchyValue,
    },
    {
      id: 'backlog-triage-state-sync',
      frictionPoint: 'Backlog Triage & State Sync',
      description:
        '2–5 min per item eliminated via atomic status transitions and inline metadata management in commercial workspaces.',
      metric: `${standardOrAuditedCompletedCount} commercial work item${standardOrAuditedCompletedCount === 1 ? '' : 's'}`,
      hoursReclaimed: triageHours,
      ratePerHour: rate,
      realizedValue: triageValue,
    },
    {
      id: 'autonomous-review-dev-cycles',
      frictionPoint: 'Autonomous Review & Dev Cycles',
      description:
        'Friction eliminated via automated PR linking, commit attribution, and verified artifact proofs.',
      metric: `${verifiedArtifactCount} artifact-verified item${verifiedArtifactCount === 1 ? '' : 's'}`,
      hoursReclaimed: autonomousHours,
      ratePerHour: rate,
      realizedValue: autonomousValue,
    },
  ];

  const now = new Date();
  const start = opts.startDate || new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const end = opts.endDate || now.toISOString();
  const labelAnchor = new Date(start);
  const formattedPeriodMonth = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(!isNaN(labelAnchor.getTime()) ? labelAnchor : now);

  return {
    tenant: {
      slug: opts.tenantSlug,
      name: opts.tenantName || opts.tenantSlug,
      tier: opts.tier || 'Self-Administered',
    },
    dateRange: {
      periodLabel: `${formattedPeriodMonth} Statement`,
      startDate: start,
      endDate: end,
    },
    kpis: {
      completedItemsCount: standardOrAuditedCompletedCount,
      activeProjectsCount,
      totalItemsCount,
      totalHoursReclaimed: totalHours,
      hourlyRate: rate,
      velocityFactor: velocity,
      grossRealizedValue: grossValue,
      platformSubscriptionFee: subscriptionFee,
      netRealizedSavings: netSavings,
      breakdown,
    },
    itemizedYields,
    ecosystemNote: ECOSYSTEM_NOTE,
    generatedAt: now.toISOString(),
  };
}

/**
 * Format the efficiency statement as an RFC-4180 compliant CSV string.
 */
export function formatEfficiencyStatementCSV(payload: EfficiencyMetricsPayload): string {
  const escape = (val: any) => {
    const s = String(val ?? '');
    if (s.includes(',') || s.includes('"') || s.includes('\r') || s.includes('\n')) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };

  const rows: string[][] = [
    ['Operational Yield & Efficiency Statement'],
    ['Tenant', payload.tenant.name, `@${payload.tenant.slug}`],
    ['Tier', payload.tenant.tier],
    ['Period', payload.dateRange.periodLabel],
    ['Generated At', payload.generatedAt],
    [],
    ['Summary KPIs'],
    ['Metric', 'Value'],
    ['Commercial Work Items', String(payload.kpis.completedItemsCount)],
    ['Artifact-Verified Items', String(payload.kpis.breakdown?.verifiedArtifactCount ?? 0)],
    ['Personal / Chores Excluded', String(payload.kpis.breakdown?.personalExcludedCount ?? 0)],
    ['Active Projects', String(payload.kpis.activeProjectsCount)],
    ['Total Work Items', String(payload.kpis.totalItemsCount)],
    ['Hours Reclaimed', `${payload.kpis.totalHoursReclaimed} hrs`],
    ['Velocity Factor', payload.kpis.velocityFactor],
    ['Hourly Valuation Baseline', `${payload.kpis.currencySymbol || '$'}${payload.kpis.hourlyRate.toFixed(2)}/hr`],
    ['Gross Realized Value', `${payload.kpis.currencySymbol || '$'}${payload.kpis.grossRealizedValue.toFixed(2)}`],
    ['Platform Subscription Fee', `${payload.kpis.currencySymbol || '$'}${payload.kpis.platformSubscriptionFee.toFixed(2)}`],
    ['Net Realized Savings', `${payload.kpis.currencySymbol || '$'}${payload.kpis.netRealizedSavings.toFixed(2)}`],
    [],
    ['Itemized Yield Breakdown'],
    ['Friction Point', 'Metric', 'Hours Reclaimed', 'Hourly Rate', 'Realized Value', 'Description'],
    ...payload.itemizedYields.map((yieldItem) => [
      yieldItem.frictionPoint,
      yieldItem.metric,
      `${yieldItem.hoursReclaimed} hrs`,
      `${payload.kpis.currencySymbol || '$'}${yieldItem.ratePerHour.toFixed(2)}/hr`,
      `${payload.kpis.currencySymbol || '$'}${yieldItem.realizedValue.toFixed(2)}`,
      yieldItem.description,
    ]),
    [],
    ['Ecosystem Note', payload.ecosystemNote],
  ];

  return rows.map((r) => r.map(escape).join(',')).join('\r\n');
}

/**
 * Returns true if `[startDate, endDate]` spans exact full UTC calendar days
 * (`00:00:00.000Z` to `23:59:59.999Z`), along with the inclusive UTC day count.
 */
export function inspectFullUtcDayRange(
  startDate: string,
  endDate: string
): { isFullUtcDays: boolean; startDay: string; endDay: string; expectedDays: number } {
  const sDate = new Date(startDate);
  const eDate = new Date(endDate);
  if (isNaN(sDate.getTime()) || isNaN(eDate.getTime()) || eDate.getTime() < sDate.getTime()) {
    return { isFullUtcDays: false, startDay: '', endDay: '', expectedDays: 0 };
  }

  const isStartMidnight =
    sDate.getUTCHours() === 0 &&
    sDate.getUTCMinutes() === 0 &&
    sDate.getUTCSeconds() === 0 &&
    sDate.getUTCMilliseconds() === 0;
  const isEndOfDay =
    eDate.getUTCHours() === 23 &&
    eDate.getUTCMinutes() === 59 &&
    eDate.getUTCSeconds() === 59 &&
    eDate.getUTCMilliseconds() === 999;

  const startDay = sDate.toISOString().slice(0, 10);
  const endDay = eDate.toISOString().slice(0, 10);
  const startDayMs = Date.UTC(sDate.getUTCFullYear(), sDate.getUTCMonth(), sDate.getUTCDate());
  const endDayMs = Date.UTC(eDate.getUTCFullYear(), eDate.getUTCMonth(), eDate.getUTCDate());
  const expectedDays = Math.floor((endDayMs - startDayMs) / (24 * 60 * 60 * 1000)) + 1;

  return {
    isFullUtcDays: isStartMidnight && isEndOfDay && expectedDays > 0,
    startDay,
    endDay,
    expectedDays,
  };
}

/**
 * Derives a collision-free period key for snapshot storage & client cache keys.
 * Uses bare calendar labels (`YYYY-MM`, `YYYY-Q#`, `YYYY`) ONLY when the
 * effective bounds match the exact canonical UTC calendar period; otherwise
 * embeds the full normalized UTC start/end ISO timestamps.
 */
export function deriveEfficiencyPeriodKey(
  periodType: string,
  startDate: string,
  endDate: string
): string {
  const normType = (periodType || 'month').toLowerCase();
  const dStart = new Date(startDate);
  const dEnd = new Date(endDate);
  const startIso = !isNaN(dStart.getTime()) ? dStart.toISOString() : (startDate || '').trim();
  const endIso = !isNaN(dEnd.getTime()) ? dEnd.toISOString() : (endDate || '').trim();

  if (!isNaN(dStart.getTime()) && !isNaN(dEnd.getTime())) {
    const y = dStart.getUTCFullYear();
    const m = dStart.getUTCMonth();

    if (normType === 'month' || normType === 'monthly') {
      const canonStart = Date.UTC(y, m, 1, 0, 0, 0, 0);
      const canonEnd = Date.UTC(y, m + 1, 0, 23, 59, 59, 999);
      const monthKey = `${y}-${String(m + 1).padStart(2, '0')}`;
      if (dStart.getTime() === canonStart && dEnd.getTime() === canonEnd) {
        return monthKey;
      }
      return `${monthKey}:${startIso}..${endIso}`;
    }

    if (normType === 'quarter') {
      const q = Math.floor(m / 3);
      const canonStart = Date.UTC(y, q * 3, 1, 0, 0, 0, 0);
      const canonEnd = Date.UTC(y, q * 3 + 3, 0, 23, 59, 59, 999);
      const qKey = `${y}-Q${q + 1}`;
      if (dStart.getTime() === canonStart && dEnd.getTime() === canonEnd) {
        return qKey;
      }
      return `${qKey}:${startIso}..${endIso}`;
    }

    if (normType === 'year') {
      const canonStart = Date.UTC(y, 0, 1, 0, 0, 0, 0);
      const canonEnd = Date.UTC(y, 11, 31, 23, 59, 59, 999);
      const yKey = `${y}`;
      if (dStart.getTime() === canonStart && dEnd.getTime() === canonEnd) {
        return yKey;
      }
      return `${yKey}:${startIso}..${endIso}`;
    }
  }

  if (normType === 'all-time') {
    return `all-time:${startIso}..${endIso}`;
  }
  return `${startIso}..${endIso}`;
}

/**
 * Returns true if the period's UTC endDate lies strictly before today's UTC midnight.
 */
export function isEfficiencyPeriodClosed(endDate: string, now: Date = new Date()): boolean {
  const endMs = new Date(endDate).getTime();
  if (isNaN(endMs)) return false;
  const todayUtcStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return endMs < todayUtcStartMs;
}

/**
 * Period-aware Cache-Control header value for efficiency statement endpoints.
 */
export function buildEfficiencyCacheControl(isClosed: boolean): string {
  if (isClosed) {
    return 'private, max-age=3600, stale-while-revalidate=86400';
  }
  return 'private, max-age=60, stale-while-revalidate=300';
}

/**
 * Checks whether an HTTP If-None-Match header matches a given ETag value.
 * Supports weak validators (`W/"..."`), comma-separated lists, and `*`.
 */
export function matchesIfNoneMatch(headerValue: string | null | undefined, etag: string): boolean {
  if (!headerValue || !etag) return false;
  const normalize = (tag: string) => tag.trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
  const target = normalize(etag);
  return headerValue.split(',').some((candidate) => {
    const trimmed = candidate.trim();
    if (!trimmed) return false;
    if (trimmed === '*') return true;
    return normalize(trimmed) === target;
  });
}

/**
 * Format the efficiency statement as pretty-printed JSON.
 */
export function formatEfficiencyStatementJSON(payload: EfficiencyMetricsPayload): string {
  return JSON.stringify(payload, null, 2);
}
