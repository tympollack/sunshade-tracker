import { createHash } from 'node:crypto';
import { supabaseAdmin } from '@/lib/db';
import { fetchAllRows } from './postgrest-pagination';
import {
  buildEfficiencyCacheControl,
  calculateStatementMetrics,
  COMPLETION_STATUSES as DEFAULT_COMPLETION_STATUSES,
  computeEfficiencyMetrics,
  DEFAULT_EFFICIENCY_STATEMENT_CONFIG,
  deriveEfficiencyPeriodKey,
  ECOSYSTEM_NOTE,
  EfficiencyMetricsPayload,
  EfficiencyStatementConfig,
  hasVerifiableArtifactProof,
  inspectFullUtcDayRange,
  isEfficiencyPeriodClosed,
  type ItemizedYield,
  matchesIfNoneMatch,
  mergeEfficiencyConfigs,
  resolveProjectCompletionStatuses,
} from './valueLedgerService';

/**
 * Extracts legacy workspace hourly rate if `efficiency_statement.baseline_hourly_rate` is unset.
 */
export function resolveLegacyTenantEfficiencyRate(tenant: any): number | undefined {
  const raw =
    tenant?.settings?.efficiency?.hourly_rate ??
    tenant?.metadata?.efficiency?.hourly_rate;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

/**
 * Builds effective workspace default efficiency statement config while honoring
 * legacy `settings.efficiency.hourly_rate` / `metadata.efficiency.hourly_rate`.
 */
export function buildTenantEfficiencyDefaults(tenant: any): EfficiencyStatementConfig {
  const rawStatement = tenant?.settings?.efficiency_statement ?? null;
  const legacyRate = resolveLegacyTenantEfficiencyRate(tenant);
  const seeded =
    rawStatement && typeof rawStatement === 'object'
      ? {
          ...rawStatement,
          ...(rawStatement.baseline_hourly_rate === undefined && legacyRate !== undefined
            ? { baseline_hourly_rate: legacyRate }
            : {}),
        }
      : legacyRate !== undefined
      ? { baseline_hourly_rate: legacyRate }
      : null;

  return mergeEfficiencyConfigs(seeded, null);
}

/**
 * Resolves the effective efficiency statement configuration by cascading:
 *   DEFAULT_EFFICIENCY_STATEMENT_CONFIG -> tenant.settings.efficiency_statement
 *   -> project.settings.efficiency_statement (when projectSlug is provided and
 *   inherit_workspace_defaults !== false).
 *
 * Preserves soft-delete filtering and checks every Supabase { error }.
 */
export async function resolveEfficiencyConfig(
  tenantSlug: string,
  projectSlug?: string
): Promise<EfficiencyStatementConfig> {
  const cleanTenantSlug = (tenantSlug || '').replace(/^@/, '').trim();
  if (!cleanTenantSlug) {
    return mergeEfficiencyConfigs();
  }

  let tenantQuery: any = supabaseAdmin
    .from('tenants')
    .select('id, slug, settings')
    .eq('slug', cleanTenantSlug);
  if (typeof tenantQuery.is === 'function') {
    tenantQuery = tenantQuery.is('deleted_at', null);
  }
  const { data: tenant, error: tenantErr } = await tenantQuery.maybeSingle();

  if (tenantErr) {
    throw new Error(
      `Failed to resolve tenant efficiency config for "@${cleanTenantSlug}": ${tenantErr.message}`
    );
  }
  if (!tenant) {
    return mergeEfficiencyConfigs();
  }

  const tenantEffConfig = buildTenantEfficiencyDefaults(tenant);

  if (!projectSlug || !projectSlug.trim()) {
    return tenantEffConfig;
  }

  const cleanProjectSlug = projectSlug.trim();
  let projectQuery: any = supabaseAdmin
    .from('projects')
    .select('id, slug, settings')
    .eq('tenant_id', tenant.id)
    .eq('slug', cleanProjectSlug);
  if (typeof projectQuery.is === 'function') {
    projectQuery = projectQuery.is('deleted_at', null);
  }
  const { data: project, error: projErr } = await projectQuery.maybeSingle();

  if (projErr) {
    throw new Error(
      `Failed to resolve project efficiency config for "${cleanProjectSlug}": ${projErr.message}`
    );
  }

  const projectEffConfig = project?.settings?.efficiency_statement ?? null;
  return mergeEfficiencyConfigs(tenantEffConfig, projectEffConfig);
}

export interface GetEfficiencyOptions {
  startDate?: string;
  endDate?: string;
  period?: 'monthly' | 'all-time' | 'month' | 'quarter' | 'year' | 'week' | 'weekly' | 'custom';
  periodMultiplier?: number;
  periodLabel?: string;
  projectSlug?: string;
  forceRefresh?: boolean;
  ifNoneMatch?: string | null;
}

export interface EfficiencyMetricsResult {
  notModified: boolean;
  payload: EfficiencyMetricsPayload | null;
  etag: string;
  cacheControl: string;
  isClosed: boolean;
  configVersion: string;
  periodType: string;
  periodKey: string;
  sourceMaxUpdatedAt: string | null;
  cacheSource: 'snapshot' | 'rollup' | 'live' | 'not_modified';
}

const AUDIT_QUERY_CHUNK_SIZE = 200;

function normalizePeriodType(period?: string): string {
  const raw = (period || 'month').toLowerCase();
  if (raw === 'monthly' || raw === 'month') return 'month';
  if (raw === 'weekly' || raw === 'week') return 'week';
  if (raw === 'quarter') return 'quarter';
  if (raw === 'year') return 'year';
  if (raw === 'all-time') return 'all-time';
  return 'custom';
}

function normalizeIsoTimestampEpoch(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const ms = new Date(ts).getTime();
  return isNaN(ms) ? null : ms;
}

/**
 * Deterministic SHA-256 hash isolating snapshots whenever valuation rates,
 * velocity assumptions, project ledger modes, or terminal status configs change.
 */
export function computeEfficiencyConfigVersion(params: {
  tenantName?: string;
  tenantTier?: string;
  hourlyRate?: number;
  velocityFactor?: string;
  projectSlug?: string;
  efficiencyStatement?: any;
  projects: Array<{ id: string; ledger_mode?: string; settings?: any }>;
  projectCompletionMap: Map<string, Set<string>>;
}): string {
  const canonicalProjects = [...params.projects]
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
    .map((proj) => {
      const mode =
        proj.settings?.ledger_mode || proj.ledger_mode || 'standard_workspace';
      const statuses = Array.from(
        params.projectCompletionMap.get(proj.id) || DEFAULT_COMPLETION_STATUSES
      ).sort();
      return {
        id: proj.id,
        mode,
        statuses,
        ...(proj.settings?.efficiency_statement
          ? { efficiencyStatement: proj.settings.efficiency_statement }
          : {}),
      };
    });

  const canonical = JSON.stringify({
    v: 4,
    tenantName: params.tenantName ?? '',
    tenantTier: params.tenantTier ?? '',
    rate: params.hourlyRate ?? 125,
    velocity: params.velocityFactor ?? '+18%',
    ...(params.projectSlug ? { projectSlug: params.projectSlug } : {}),
    efficiencyStatement: params.efficiencyStatement ?? null,
    projects: canonicalProjects,
  });

  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/**
 * Builds a strong quoted ETag uniquely identifying the tenant, period,
 * source data watermark, and config version.
 */
export function buildEfficiencyEtag(params: {
  tenantId: string;
  periodType: string;
  periodKey: string;
  startDate?: string;
  endDate?: string;
  sourceMaxUpdatedAt: string | null;
  configVersion: string;
  hasDirtyDates?: boolean;
}): string {
  const watermarkKey = params.sourceMaxUpdatedAt
    ? String(normalizeIsoTimestampEpoch(params.sourceMaxUpdatedAt) ?? params.sourceMaxUpdatedAt)
    : 'none';
  const startKey = params.startDate
    ? String(normalizeIsoTimestampEpoch(params.startDate) ?? params.startDate)
    : '';
  const endKey = params.endDate
    ? String(normalizeIsoTimestampEpoch(params.endDate) ?? params.endDate)
    : '';
  const raw = `${params.tenantId}|${params.periodType}|${params.periodKey}|${startKey}|${endKey}|${watermarkKey}|${params.configVersion}|${params.hasDirtyDates ? 'dirty' : 'clean'}`;
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 20);
  return `"eff-${digest}"`;
}

function buildDefaultPeriodLabel(
  periodType: string,
  startDate: string,
  endDate: string,
  isExplicitBounds: boolean
): string {
  if (periodType === 'quarter') {
    const dStart = new Date(startDate);
    const q = Math.floor(dStart.getUTCMonth() / 3) + 1;
    return `Q${q} ${dStart.getUTCFullYear()} Statement`;
  }
  if (periodType === 'year') {
    const dStart = new Date(startDate);
    return `${dStart.getUTCFullYear()} Annual Statement`;
  }
  if (periodType === 'month') {
    const dStart = new Date(startDate);
    const monthLabel = new Intl.DateTimeFormat('en-US', {
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(dStart);
    return `${monthLabel} Statement`;
  }
  if (periodType === 'week') {
    return `Weekly Statement (${startDate.slice(0, 10)} to ${endDate.slice(0, 10)})`;
  }
  if (periodType === 'all-time') {
    return isExplicitBounds
      ? `All-Time Statement (${startDate.slice(0, 10)} to ${endDate.slice(0, 10)})`
      : 'All-Time Statement';
  }
  return `Custom Statement (${startDate.slice(0, 10)} to ${endDate.slice(0, 10)})`;
}

function resolvePeriodDates(
  tenantCreatedAt: string | null | undefined,
  options?: GetEfficiencyOptions,
  now: Date = new Date()
): {
  startDate: string;
  endDate: string;
  periodType: string;
  isAllTime: boolean;
  isExplicitBounds: boolean;
} {
  const periodType = normalizePeriodType(options?.period);
  const isAllTime = periodType === 'all-time';

  const normalizedStartOpt =
    options?.startDate && /^\d{4}-\d{2}-\d{2}$/.test(options.startDate.trim())
      ? `${options.startDate.trim()}T00:00:00.000Z`
      : options?.startDate?.trim();
  const normalizedEndOpt =
    options?.endDate && /^\d{4}-\d{2}-\d{2}$/.test(options.endDate.trim())
      ? `${options.endDate.trim()}T23:59:59.999Z`
      : options?.endDate?.trim();

  let startDate: string;
  let endDate: string;

  if (normalizedStartOpt && normalizedEndOpt) {
    startDate = normalizedStartOpt;
    endDate = normalizedEndOpt;
  } else if (isAllTime) {
    startDate = normalizedStartOpt || tenantCreatedAt || new Date(0).toISOString();
    endDate = normalizedEndOpt || now.toISOString();
  } else if (periodType === 'year') {
    startDate =
      normalizedStartOpt ||
      new Date(Date.UTC(now.getUTCFullYear(), 0, 1)).toISOString();
    endDate =
      normalizedEndOpt ||
      new Date(Date.UTC(now.getUTCFullYear(), 11, 31, 23, 59, 59, 999)).toISOString();
  } else if (periodType === 'quarter') {
    const q = Math.floor(now.getUTCMonth() / 3);
    startDate =
      normalizedStartOpt ||
      new Date(Date.UTC(now.getUTCFullYear(), q * 3, 1)).toISOString();
    endDate =
      normalizedEndOpt ||
      new Date(Date.UTC(now.getUTCFullYear(), q * 3 + 3, 0, 23, 59, 59, 999)).toISOString();
  } else if (periodType === 'week') {
    const utcDay = now.getUTCDay();
    const diffToMonday = utcDay === 0 ? -6 : 1 - utcDay;
    startDate =
      normalizedStartOpt ||
      new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + diffToMonday)
      ).toISOString();
    endDate =
      normalizedEndOpt ||
      new Date(
        Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth(),
          now.getUTCDate() + diffToMonday + 6,
          23,
          59,
          59,
          999
        )
      ).toISOString();
  } else {
    const firstOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const lastOfMonth = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59, 999)
    );
    startDate = normalizedStartOpt || firstOfMonth.toISOString();
    endDate = normalizedEndOpt || lastOfMonth.toISOString();
  }

  return {
    startDate,
    endDate,
    periodType,
    isAllTime,
    isExplicitBounds: Boolean(normalizedStartOpt || normalizedEndOpt),
  };
}

/**
 * Queries the lightweight source watermark RPC and dirty-date table.
 * Compatibility fallback: returns `{ available: false }` when the DB migration
 * RPCs or test mocks are absent so callers fall back cleanly to live computation.
 */
async function checkSourceWatermarkAndDirtyState(
  service: any,
  tenantId: string,
  startDate: string,
  endDate: string
): Promise<{
  available: boolean;
  sourceMaxUpdatedAt: string | null;
  hasDirtyDates: boolean;
}> {
  if (typeof service.rpc !== 'function') {
    return { available: false, sourceMaxUpdatedAt: null, hasDirtyDates: false };
  }

  let sourceMaxUpdatedAt: string | null = null;
  try {
    const { data: watermark, error: wmErr } = await service.rpc(
      'get_efficiency_source_watermark',
      {
        p_tenant_id: tenantId,
        p_start: startDate,
        p_end: endDate,
      }
    );
    if (wmErr) {
      // Compatibility fallback if RPC is not yet deployed in this environment
      return { available: false, sourceMaxUpdatedAt: null, hasDirtyDates: false };
    }
    sourceMaxUpdatedAt = typeof watermark === 'string' && watermark ? watermark : null;
  } catch {
    return { available: false, sourceMaxUpdatedAt: null, hasDirtyDates: false };
  }

  let hasDirtyDates = false;
  try {
    const startDay = startDate.slice(0, 10);
    const endDay = endDate.slice(0, 10);
    let dirtyQuery: any = service
      .from('efficiency_dirty_dates')
      .select('bucket_date')
      .eq('tenant_id', tenantId);
    if (typeof dirtyQuery.gte === 'function') dirtyQuery = dirtyQuery.gte('bucket_date', startDay);
    if (typeof dirtyQuery.lte === 'function') dirtyQuery = dirtyQuery.lte('bucket_date', endDay);
    if (typeof dirtyQuery.limit === 'function') dirtyQuery = dirtyQuery.limit(1);

    if (typeof dirtyQuery.then === 'function') {
      const { data: dirtyRows, error: dirtyErr } = await dirtyQuery;
      if (!dirtyErr && Array.isArray(dirtyRows) && dirtyRows.length > 0) {
        hasDirtyDates = true;
      }
    }
  } catch {
    // Compatibility fallback if dirty-date table is unavailable in this environment
  }

  return { available: true, sourceMaxUpdatedAt, hasDirtyDates };
}

/**
 * Reads a persisted statement snapshot if present and matching both
 * `config_version` and `source_max_updated_at`.
 */
async function readMatchingSnapshot(
  service: any,
  tenantId: string,
  periodType: string,
  periodKey: string,
  configVersion: string,
  sourceMaxUpdatedAt: string | null,
  startDate: string,
  endDate: string
): Promise<EfficiencyMetricsPayload | null> {
  try {
    const q: any = service
      .from('efficiency_statement_snapshots')
      .select('start_date, end_date, source_max_updated_at, payload, is_closed, computed_at')
      .eq('tenant_id', tenantId)
      .eq('period_type', periodType)
      .eq('period_key', periodKey)
      .eq('config_version', configVersion);

    if (typeof q.maybeSingle !== 'function') return null;

    const { data, error } = await q.maybeSingle();
    if (error || !data || !data.payload) return null;

    const storedEpoch = normalizeIsoTimestampEpoch(data.source_max_updated_at);
    const currentEpoch = normalizeIsoTimestampEpoch(sourceMaxUpdatedAt);
    if (storedEpoch !== currentEpoch) {
      return null;
    }

    // Defense-in-depth: verify stored bounds match requested bounds exactly when persisted
    if (data.start_date !== undefined && data.start_date !== null) {
      if (normalizeIsoTimestampEpoch(data.start_date) !== normalizeIsoTimestampEpoch(startDate)) {
        return null;
      }
    }
    if (data.end_date !== undefined && data.end_date !== null) {
      if (normalizeIsoTimestampEpoch(data.end_date) !== normalizeIsoTimestampEpoch(endDate)) {
        return null;
      }
    }

    return data.payload as EfficiencyMetricsPayload;
  } catch {
    // Compatibility fallback if snapshot table is not yet deployed
    return null;
  }
}

/**
 * Reads pre-aggregated daily rollups (paginated past PostgREST 1,000-row cap)
 * ONLY when:
 * 1. The requested window aligns to exact full UTC days (`00:00:00.000Z`–`23:59:59.999Z`),
 * 2. Every UTC day in the range (including empty days) is confirmed covered in
 *    `efficiency_rollup_coverage`, and
 * 3. No rollup row in the range is marked `is_dirty`.
 */
async function readCleanDailyRollups(
  service: any,
  tenantId: string,
  startDate: string,
  endDate: string
): Promise<any[] | null> {
  try {
    const rangeInfo = inspectFullUtcDayRange(startDate, endDate);
    if (!rangeInfo.isFullUtcDays) {
      return null;
    }
    const { startDay, endDay, expectedDays } = rangeInfo;

    // Require explicit full-range coverage (including empty days) before trusting rollups
    let covQuery: any = service
      .from('efficiency_rollup_coverage')
      .select('bucket_date', { count: 'exact', head: true })
      .eq('tenant_id', tenantId);
    if (typeof covQuery?.gte !== 'function') return null;
    covQuery = covQuery.gte('bucket_date', startDay);
    if (typeof covQuery?.lte !== 'function') return null;
    covQuery = covQuery.lte('bucket_date', endDay);
    const { count: coveredDays, error: covErr } = await covQuery;
    if (covErr || typeof coveredDays !== 'number' || coveredDays < expectedDays) {
      return null;
    }

    let q: any = service
      .from('efficiency_daily_rollups')
      .select(
        'project_id, bucket_date, status, item_type, completed_count, verified_count, personal_excluded_count, unverified_excluded_count, story_points_sum, hours_reclaimed, source_max_updated_at, is_dirty'
      )
      .eq('tenant_id', tenantId);

    if (typeof q.gte !== 'function') return null;
    q = q.gte('bucket_date', startDay);
    if (typeof q.lte !== 'function') return null;
    q = q.lte('bucket_date', endDay);
    if (typeof q.order !== 'function') return null;
    q = q.order('bucket_date', { ascending: true });
    if (typeof q.order === 'function') {
      q = q.order('project_id', { ascending: true });
    }

    const { data, error } = await fetchAllRows(q);
    if (error || !Array.isArray(data)) return null;

    if (data.some((row: any) => row?.is_dirty === true)) {
      return null;
    }

    return data;
  } catch {
    // Compatibility fallback if rollup/coverage tables are not yet deployed
    return null;
  }
}

/**
 * Best-effort snapshot persistence. Never fails statement generation if the
 * cache table is unavailable or temporarily rejects writes.
 */
async function persistSnapshot(
  service: any,
  params: {
    tenantId: string;
    periodType: string;
    periodKey: string;
    configVersion: string;
    startDate: string;
    endDate: string;
    sourceMaxUpdatedAt: string | null;
    payload: EfficiencyMetricsPayload;
    isClosed: boolean;
  }
): Promise<void> {
  try {
    const table: any = service.from('efficiency_statement_snapshots');
    if (typeof table?.upsert !== 'function') return;

    const { cache: _omitCache, ...payloadToStore } = params.payload;
    const { error } = await table.upsert(
      {
        tenant_id: params.tenantId,
        period_type: params.periodType,
        period_key: params.periodKey,
        config_version: params.configVersion,
        start_date: params.startDate,
        end_date: params.endDate,
        source_max_updated_at: params.sourceMaxUpdatedAt,
        payload: payloadToStore,
        is_closed: params.isClosed,
        computed_at: new Date().toISOString(),
      },
      { onConflict: 'tenant_id,period_type,period_key,config_version' }
    );
    if (error) {
      console.warn('Failed to persist efficiency statement snapshot:', error.message);
    }
  } catch {
    // Non-fatal compatibility fallback
  }
}

/**
 * Computes efficiency metrics using the two-layer snapshot + daily rollup cache
 * with ETag 304 short-circuiting and period-aware Cache-Control headers.
 */
export async function getTenantEfficiencyMetricsWithCache(
  tenantSlug: string,
  options?: GetEfficiencyOptions
): Promise<EfficiencyMetricsResult> {
  const service = supabaseAdmin;

  // 1. Fetch tenant (including optional settings/metadata for rate/velocity config hash)
  let tenantQuery: any = service
    .from('tenants')
    .select('id, name, slug, tier, created_at, settings, metadata')
    .eq('slug', tenantSlug);

  if (typeof tenantQuery.is === 'function') {
    tenantQuery = tenantQuery.is('deleted_at', null);
  }

  const { data: tenant, error: tenantErr } = await tenantQuery.maybeSingle();

  if (tenantErr) {
    throw new Error(`Database error fetching workspace "@${tenantSlug}": ${tenantErr.message}`);
  }

  if (!tenant) {
    throw new Error(`Workspace "@${tenantSlug}" not found.`);
  }

  // 2. Fetch projects with settings to resolve dynamic completion status mappings and ledger mode
  let projectQuery: any = service
    .from('projects')
    .select('id, slug, name, settings, ledger_mode')
    .eq('tenant_id', tenant.id);

  if (typeof projectQuery.is === 'function') {
    projectQuery = projectQuery.is('deleted_at', null);
  }
  if (typeof projectQuery.order === 'function') {
    projectQuery = projectQuery.order('id', { ascending: true });
  }

  const { data: projects, error: projErr } = await fetchAllRows(projectQuery);

  if (projErr) {
    throw new Error(`Failed to load projects for workspace: ${projErr.message}`);
  }

  const projectList = projects || [];

  // Build project-specific completion status and ledger mode maps
  const projectCompletionMap = new Map<string, Set<string>>();
  const projectLedgerModeMap = new Map<string, any>();
  for (const proj of projectList) {
    projectCompletionMap.set(proj.id, resolveProjectCompletionStatuses(proj.settings));
    const mode = proj.settings?.ledger_mode || (proj as any).ledger_mode || 'standard_workspace';
    projectLedgerModeMap.set(proj.id, mode);
  }

  // 3. Resolve UTC period window, identity, closed status, and Cache-Control
  const now = new Date();
  const { startDate, endDate, periodType, isExplicitBounds } = resolvePeriodDates(
    tenant.created_at,
    options,
    now
  );
  const isUnboundedAllTime = periodType === 'all-time' && !isExplicitBounds;
  const periodKey = isUnboundedAllTime
    ? 'all-time'
    : deriveEfficiencyPeriodKey(periodType, startDate, endDate);
  const isClosed = periodType === 'all-time' ? false : isEfficiencyPeriodClosed(endDate, now);
  const cacheControl = buildEfficiencyCacheControl(isClosed);
  const resolvedPeriodLabel =
    options?.periodLabel ||
    buildDefaultPeriodLabel(periodType, startDate, endDate, isExplicitBounds);

  const cleanProjectSlug = options?.projectSlug?.trim() || undefined;
  const scopedProjects = cleanProjectSlug
    ? projectList.filter((p: any) => p.slug === cleanProjectSlug || p.id === cleanProjectSlug)
    : projectList;
  const scopedProjectIds = new Set(scopedProjects.map((p: any) => p.id));

  const tenantEffDefaults = buildTenantEfficiencyDefaults(tenant);
  const effectiveProjectConfigMap = new Map<string, EfficiencyStatementConfig>();
  let hasCustomEfficiencyRules = false;
  let hasProjectEffOverrides = false;
  for (const proj of scopedProjects) {
    const rawProjEff = proj.settings?.efficiency_statement ?? null;
    if (rawProjEff && typeof rawProjEff === 'object') {
      hasProjectEffOverrides = true;
    }
    const mergedProjEff = mergeEfficiencyConfigs(tenantEffDefaults, rawProjEff);
    effectiveProjectConfigMap.set(proj.id, mergedProjEff);
    if (mergedProjEff.categories.length > 0) {
      hasCustomEfficiencyRules = true;
    }
  }
  const hasCustomStatementConfig =
    hasCustomEfficiencyRules ||
    hasProjectEffOverrides ||
    Boolean(tenant.settings?.efficiency_statement?.categories?.length) ||
    Boolean(
      tenant.settings?.efficiency_statement?.platform_subscription_fee &&
        tenant.settings.efficiency_statement.platform_subscription_fee > 0
    ) ||
    Boolean(
      tenant.settings?.efficiency_statement?.currency_symbol &&
        tenant.settings.efficiency_statement.currency_symbol !== '$'
    );

  // Resolve optional tenant-level valuation config overrides
  const rawRate =
    tenant.settings?.efficiency_statement?.baseline_hourly_rate ??
    resolveLegacyTenantEfficiencyRate(tenant);
  const hourlyRate =
    typeof rawRate === 'number' && Number.isFinite(rawRate) && rawRate > 0
      ? rawRate
      : undefined;
  const rawVelocity =
    tenant.settings?.efficiency?.velocity_factor ??
    tenant.metadata?.efficiency?.velocity_factor;
  const velocityFactor =
    typeof rawVelocity === 'string' && rawVelocity.trim()
      ? rawVelocity.trim()
      : undefined;

  const configVersion = computeEfficiencyConfigVersion({
    tenantName: tenant.name,
    tenantTier: tenant.tier,
    hourlyRate,
    velocityFactor,
    ...(cleanProjectSlug ? { projectSlug: cleanProjectSlug } : {}),
    projects: scopedProjects,
    projectCompletionMap,
    ...(tenant.settings?.efficiency_statement
      ? { efficiencyStatement: tenant.settings.efficiency_statement }
      : {}),
  });

  // 4. Lightweight watermark + dirty-date check
  const watermarkState = await checkSourceWatermarkAndDirtyState(
    service,
    tenant.id,
    startDate,
    endDate
  );

  const etag = buildEfficiencyEtag({
    tenantId: tenant.id,
    periodType,
    periodKey,
    startDate,
    endDate,
    sourceMaxUpdatedAt: watermarkState.sourceMaxUpdatedAt,
    configVersion,
    hasDirtyDates: watermarkState.hasDirtyDates,
  });

  const canUseCache =
    !options?.forceRefresh &&
    watermarkState.available &&
    !watermarkState.hasDirtyDates;

  // 5. Fast HTTP 304 Not Modified before reading snapshot body or work items
  if (canUseCache && matchesIfNoneMatch(options?.ifNoneMatch, etag)) {
    return {
      notModified: true,
      payload: null,
      etag,
      cacheControl,
      isClosed,
      configVersion,
      periodType,
      periodKey,
      sourceMaxUpdatedAt: watermarkState.sourceMaxUpdatedAt,
      cacheSource: 'not_modified',
    };
  }

  // 6. Snapshot table hit check (skip unbounded all-time moving window to avoid row accumulation)
  if (canUseCache && !isUnboundedAllTime) {
    const cachedPayload = await readMatchingSnapshot(
      service,
      tenant.id,
      periodType,
      periodKey,
      configVersion,
      watermarkState.sourceMaxUpdatedAt,
      startDate,
      endDate
    );

    if (cachedPayload) {
      const payload: EfficiencyMetricsPayload = {
        ...cachedPayload,
        dateRange: {
          ...cachedPayload.dateRange,
          periodLabel: options?.periodLabel || cachedPayload.dateRange?.periodLabel || resolvedPeriodLabel,
        },
        cache: {
          hit: true,
          source: 'snapshot',
          periodType,
          periodKey,
          configVersion,
          sourceMaxUpdatedAt: watermarkState.sourceMaxUpdatedAt,
          isClosed,
          etag,
        },
      };

      return {
        notModified: false,
        payload,
        etag,
        cacheControl,
        isClosed,
        configVersion,
        periodType,
        periodKey,
        sourceMaxUpdatedAt: watermarkState.sourceMaxUpdatedAt,
        cacheSource: 'snapshot',
      };
    }
  }

  // Determine multiplier for period if specified
  let periodMultiplier = options?.periodMultiplier;
  if (!periodMultiplier) {
    if (periodType === 'quarter') periodMultiplier = 3;
    else if (periodType === 'year') periodMultiplier = 12;
    else if (periodType === 'month') periodMultiplier = 1;
    else if (periodType === 'week') periodMultiplier = 0.25;
  }

  // 7. Cache-miss rebuild: prefer clean daily rollups when no custom category rules/project overrides apply
  let metricsPayload: EfficiencyMetricsPayload | null = null;
  let cacheSource: 'rollup' | 'live' = 'live';
  let computedMaxUpdatedAt: string | null = watermarkState.sourceMaxUpdatedAt;

  if (canUseCache && !hasCustomStatementConfig && !cleanProjectSlug) {
    const rollupRows = await readCleanDailyRollups(service, tenant.id, startDate, endDate);
    if (rollupRows !== null) {
      let completedItemsCount = 0;
      let verifiedItemsCount = 0;
      let personalExcludedCount = 0;
      let unverifiedExcludedCount = 0;
      const projectVerifiedMap = new Map<string, number>();
      const projectMonthsMap = new Map<string, Set<string>>();

      for (const row of rollupRows) {
        const projId = row.project_id;
        const ledgerMode = projectLedgerModeMap.get(projId) || 'standard_workspace';
        const c = Number(row.completed_count || 0);
        const v = Number(row.verified_count || 0);
        const pe = Number(row.personal_excluded_count || 0);
        const ue = Number(row.unverified_excluded_count || 0);

        if (ledgerMode === 'personal_organizer') {
          personalExcludedCount += pe + c;
          continue;
        }

        completedItemsCount += c;
        verifiedItemsCount += v;
        personalExcludedCount += pe;
        unverifiedExcludedCount += ue;

        if (v > 0) {
          projectVerifiedMap.set(projId, (projectVerifiedMap.get(projId) || 0) + v);
        }
        if (typeof row.bucket_date === 'string' && row.bucket_date.length >= 7) {
          if (!projectMonthsMap.has(projId)) projectMonthsMap.set(projId, new Set<string>());
          projectMonthsMap.get(projId)!.add(row.bucket_date.slice(0, 7));
        }

        if (row.source_max_updated_at) {
          const rowMs = normalizeIsoTimestampEpoch(row.source_max_updated_at);
          const curMs = normalizeIsoTimestampEpoch(computedMaxUpdatedAt);
          if (rowMs !== null && (curMs === null || rowMs > curMs)) {
            computedMaxUpdatedAt = row.source_max_updated_at;
          }
        }
      }

      const qualifyingProjectIds = new Set<string>();
      for (const [projId, vCount] of projectVerifiedMap.entries()) {
        if (vCount >= 3) qualifyingProjectIds.add(projId);
      }

      // Enrich project activity months with creation/update activity in [startDate, endDate]
      // so qualifying projects never lose project-months that had non-completion activity.
      let activityLookupOk = true;
      try {
        let actQuery: any = service
          .from('work_items')
          .select('id, project_id, created_at, updated_at')
          .eq('tenant_id', tenant.id);
        if (typeof actQuery?.is === 'function') {
          actQuery = actQuery.is('deleted_at', null);
        }
        if (typeof actQuery?.or === 'function') {
          actQuery = actQuery.or(
            `and(created_at.gte.${startDate},created_at.lte.${endDate}),and(updated_at.gte.${startDate},updated_at.lte.${endDate})`
          );
          if (typeof actQuery?.order === 'function') {
            actQuery = actQuery.order('id', { ascending: true });
          }
          const { data: actRows, error: actErr } = await fetchAllRows(actQuery);
          if (actErr) {
            activityLookupOk = false;
          } else if (Array.isArray(actRows)) {
            const startMsAct = new Date(startDate).getTime();
            const endMsAct = new Date(endDate).getTime();
            for (const item of actRows) {
              const projId = item?.project_id;
              if (!projId) continue;
              const ledgerMode = projectLedgerModeMap.get(projId) || 'standard_workspace';
              if (ledgerMode === 'personal_organizer') continue;
              const createdMs = normalizeIsoTimestampEpoch(item.created_at) ?? 0;
              const updatedMs = normalizeIsoTimestampEpoch(item.updated_at) ?? 0;
              for (const ts of [createdMs, updatedMs]) {
                if (ts > 0 && ts >= startMsAct && ts <= endMsAct) {
                  if (!projectMonthsMap.has(projId)) projectMonthsMap.set(projId, new Set<string>());
                  projectMonthsMap.get(projId)!.add(new Date(ts).toISOString().slice(0, 7));
                }
              }
            }
          }
        }
      } catch {
        activityLookupOk = false;
      }

      if (activityLookupOk) {
        // Match computeEfficiencyMetrics() isPersonalOnly rule: when only personal_organizer
        // items completed in the period, activeProjectsCount must be 0.
        const isPersonalOnlyCompletions =
          completedItemsCount === 0 && personalExcludedCount > 0;
        const activeProjectsCount = isPersonalOnlyCompletions ? 0 : projectMonthsMap.size;
        const qualifyingProjectsCount = isPersonalOnlyCompletions ? 0 : qualifyingProjectIds.size;
        let totalQualifyingProjectMonths = 0;
        if (!isPersonalOnlyCompletions) {
          for (const projId of qualifyingProjectIds) {
            totalQualifyingProjectMonths += projectMonthsMap.get(projId)?.size || 0;
          }
        }

        // Cheap head-only exact count of active work items for totalItemsCount
        let totalItemsCount = completedItemsCount + personalExcludedCount;
        try {
          const countQuery: any = service
            .from('work_items')
            .select('id', { count: 'exact', head: true })
            .eq('tenant_id', tenant.id)
            .is('deleted_at', null);
          const { count, error: countErr } = await countQuery;
          if (!countErr && typeof count === 'number') {
            totalItemsCount = count;
          }
        } catch {
          // Non-fatal fallback
        }

        const effectiveProjectMonths =
          qualifyingProjectsCount === 0
            ? 0
            : periodMultiplier !== undefined && periodMultiplier < 1
            ? Number((qualifyingProjectsCount * periodMultiplier).toFixed(2))
            : totalQualifyingProjectMonths;

        metricsPayload = computeEfficiencyMetrics({
          tenantSlug: tenant.slug,
          tenantName: tenant.name,
          tier: tenant.tier,
          hourlyRate,
          velocityFactor,
          completedItemsCount,
          verifiedItemsCount,
          personalExcludedCount,
          unverifiedExcludedCount,
          activeProjectsCount,
          totalItemsCount,
          startDate,
          endDate,
          periodMultiplier,
          projectMonths: effectiveProjectMonths,
        });
        cacheSource = 'rollup';
      }
    }
  }

  // 8. Full paginated fallback computation (zero 1,000-row silent truncation)
  if (!metricsPayload) {
    let itemsQuery: any = service
      .from('work_items')
      .select('id, project_id, item_type, status, created_at, updated_at, metadata')
      .eq('tenant_id', tenant.id);

    if (typeof itemsQuery.is === 'function') {
      itemsQuery = itemsQuery.is('deleted_at', null);
    }
    if (typeof itemsQuery.order === 'function') {
      itemsQuery = itemsQuery.order('id', { ascending: true });
    }

    const { data: items, error: itemsErr } = await fetchAllRows(itemsQuery);

    if (itemsErr) {
      throw new Error(`Failed to load work items for workspace: ${itemsErr.message}`);
    }

    const itemList = cleanProjectSlug
      ? (items || []).filter((item: any) => scopedProjectIds.has(item.project_id))
      : items || [];
    const startMs = new Date(startDate).getTime();
    const endMs = new Date(endDate).getTime();

    const completedCandidates = itemList.filter((item: any) => {
      const rawStatus = String(item.status || '').toLowerCase().trim();
      const allowedStatuses =
        (item.project_id && projectCompletionMap.get(item.project_id)) ||
        DEFAULT_COMPLETION_STATUSES;
      return allowedStatuses.has(rawStatus);
    });

    // Query audit logs in bounded chunks & pages to resolve completion transitions
    const auditTransitionMap = new Map<string, number>();
    if (completedCandidates.length > 0) {
      try {
        const candidateById = new Map<string, any>(
          completedCandidates.map((c: any) => [c.id, c])
        );
        const candidateIds = completedCandidates.map((c: any) => c.id);

        for (let i = 0; i < candidateIds.length; i += AUDIT_QUERY_CHUNK_SIZE) {
          const chunk = candidateIds.slice(i, i + AUDIT_QUERY_CHUNK_SIZE);
          let auditQuery: any = service
            .from('audit_logs')
            .select('item_id, changed_fields, created_at')
            .eq('tenant_id', tenant.id)
            .in('item_id', chunk);

          if (typeof auditQuery.order === 'function') {
            auditQuery = auditQuery.order('created_at', { ascending: false });
          }

          const { data: logs, error: auditErr } = await fetchAllRows(auditQuery);
          if (auditErr || !Array.isArray(logs)) continue;

          for (const log of logs) {
            const rawAfter =
              log?.changed_fields?.status?.after ??
              (typeof log?.changed_fields?.status === 'string'
                ? log.changed_fields.status
                : undefined);
            if (!rawAfter || !log?.item_id || !log?.created_at) continue;

            const afterStatus = String(rawAfter).toLowerCase().trim();
            const item = candidateById.get(log.item_id);
            const allowed =
              (item?.project_id && projectCompletionMap.get(item.project_id)) ||
              DEFAULT_COMPLETION_STATUSES;

            if (allowed.has(afterStatus)) {
              const logMs = new Date(log.created_at).getTime();
              if (!isNaN(logMs)) {
                const existingMs = auditTransitionMap.get(log.item_id);
                if (existingMs === undefined || logMs > existingMs) {
                  auditTransitionMap.set(log.item_id, logMs);
                }
              }
            }
          }
        }
      } catch {
        // Fall through to metadata / creation timestamps if audit logs query fails or is not mocked
      }
    }

    function getCompletionTimestamp(item: any): number | null {
      const explicitCompletedAt = item.metadata?.completed_at || item.completed_at;
      if (explicitCompletedAt) {
        const ms = new Date(explicitCompletedAt).getTime();
        if (!isNaN(ms)) return ms;
      }

      if (auditTransitionMap.has(item.id)) {
        return auditTransitionMap.get(item.id)!;
      }

      if (item.metadata?.stage_entered_at) {
        const ms = new Date(item.metadata.stage_entered_at).getTime();
        if (!isNaN(ms)) return ms;
      }

      if (item.created_at) {
        const ms = new Date(item.created_at).getTime();
        if (!isNaN(ms)) return ms;
      }

      return null;
    }

    const completedCount = completedCandidates.filter((item: any) => {
      const completionTime = getCompletionTimestamp(item);
      if (completionTime !== null) {
        return completionTime >= startMs && completionTime <= endMs;
      }
      return false;
    }).length;

    const totalItemsCount = itemList.length;

    const periodItems = itemList
      .filter((item: any) => {
        const allowed =
          (item.project_id && projectCompletionMap.get(item.project_id)) ||
          DEFAULT_COMPLETION_STATUSES;
        const rawStatus = String(item.status || '').toLowerCase().trim();
        const isCandidate = allowed.has(rawStatus);
        const completionTime = isCandidate ? getCompletionTimestamp(item) : null;
        return completionTime !== null && completionTime >= startMs && completionTime <= endMs;
      })
      .map((item: any) => ({
        id: item.id,
        project_id: item.project_id,
        project_ledger_mode: projectLedgerModeMap.get(item.project_id) || 'standard_workspace',
        status: 'complete',
        is_completed: true,
        metadata: item.metadata || {},
        created_at: item.created_at,
        updated_at: item.updated_at,
        assignee: item.assignee,
        assignee_id: item.assignee_id,
      }));

    // Track source_max_updated_at when watermark RPC was unavailable
    if (!computedMaxUpdatedAt) {
      let maxMs = -1;
      for (const item of itemList) {
        const createdMs = normalizeIsoTimestampEpoch(item.created_at) ?? 0;
        const updatedMs = normalizeIsoTimestampEpoch(item.updated_at) ?? 0;
        const compMs = getCompletionTimestamp(item) ?? 0;
        const inWindow =
          (compMs >= startMs && compMs <= endMs) ||
          (createdMs >= startMs && createdMs <= endMs) ||
          (updatedMs >= startMs && updatedMs <= endMs);
        if (inWindow && updatedMs > maxMs) {
          maxMs = updatedMs;
          computedMaxUpdatedAt = item.updated_at;
        }
      }
    }

    const projectVerifiedMap = new Map<string, number>();
    for (const item of periodItems) {
      if (item.project_ledger_mode === 'personal_organizer') continue;
      const proof = hasVerifiableArtifactProof(item);
      if (proof.hasArtifactProof) {
        projectVerifiedMap.set(item.project_id, (projectVerifiedMap.get(item.project_id) || 0) + 1);
      }
    }

    const qualifyingProjectIds = new Set<string>();
    for (const [projId, count] of projectVerifiedMap.entries()) {
      if (count >= 3) {
        qualifyingProjectIds.add(projId);
      }
    }

    const allActiveProjectsMap = new Map<string, Set<string>>();
    const qualifyingProjectActiveMonthsMap = new Map<string, Set<string>>();

    for (const item of itemList) {
      const projId = item.project_id;
      if (!projId) continue;
      const ledgerMode = projectLedgerModeMap.get(projId);
      if (ledgerMode === 'personal_organizer') continue;

      const createdMs = item.created_at ? new Date(item.created_at).getTime() : 0;
      const updatedMs = item.updated_at ? new Date(item.updated_at).getTime() : 0;
      const completedMs = getCompletionTimestamp(item) || 0;

      const timestamps = [createdMs, updatedMs, completedMs].filter(
        (ts) => ts > 0 && ts >= startMs && ts <= endMs
      );

      if (timestamps.length > 0) {
        if (!allActiveProjectsMap.has(projId)) {
          allActiveProjectsMap.set(projId, new Set<string>());
        }
        const allMonths = allActiveProjectsMap.get(projId)!;
        for (const ts of timestamps) {
          allMonths.add(new Date(ts).toISOString().slice(0, 7));
        }

        if (qualifyingProjectIds.has(projId)) {
          if (!qualifyingProjectActiveMonthsMap.has(projId)) {
            qualifyingProjectActiveMonthsMap.set(projId, new Set<string>());
          }
          const qMonths = qualifyingProjectActiveMonthsMap.get(projId)!;
          for (const ts of timestamps) {
            qMonths.add(new Date(ts).toISOString().slice(0, 7));
          }
        }
      }
    }

    const activeProjectsCount = allActiveProjectsMap.size;
    const qualifyingProjectsCount = qualifyingProjectActiveMonthsMap.size;

    let totalQualifyingProjectMonths = 0;
    for (const monthsSet of qualifyingProjectActiveMonthsMap.values()) {
      totalQualifyingProjectMonths += monthsSet.size;
    }

    const effectiveProjectMonths =
      qualifyingProjectsCount === 0
        ? 0
        : periodMultiplier !== undefined && periodMultiplier < 1
        ? Number((qualifyingProjectsCount * periodMultiplier).toFixed(2))
        : totalQualifyingProjectMonths;

    if (hasCustomEfficiencyRules) {
      const commercialCompletedCount = completedCandidates.filter((item: { project_id: string; [key: string]: unknown }) => {
        const ledgerMode = projectLedgerModeMap.get(item.project_id) || 'standard_workspace';
        if (ledgerMode === 'personal_organizer') return false;
        const completionTime = getCompletionTimestamp(item);
        return completionTime !== null && completionTime >= startMs && completionTime <= endMs;
      }).length;

      const windowItems = itemList.filter((item: any) => {
        const compMs = getCompletionTimestamp(item);
        const createdMs = normalizeIsoTimestampEpoch(item.created_at);
        const updatedMs = normalizeIsoTimestampEpoch(item.updated_at);
        const effectiveMs = compMs ?? updatedMs ?? createdMs;
        return effectiveMs !== null && effectiveMs >= startMs && effectiveMs <= endMs;
      });

      let totalHours = 0;
      let grossValue = 0;
      let totalFee = 0;
      let matchedProjects = 0;
      let commercialProjectsVisited = 0;
      const categoryAgg = new Map<string, ItemizedYield & { matchedCount: number }>();

      for (const proj of scopedProjects) {
        const ledgerMode = projectLedgerModeMap.get(proj.id) || 'standard_workspace';
        // Personal organizer projects are strictly excluded from commercial efficiency statements
        if (ledgerMode === 'personal_organizer') continue;
        commercialProjectsVisited++;

        const rawProjConfig = effectiveProjectConfigMap.get(proj.id) || tenantEffDefaults;
        // Guard against legacy mixed-currency project overrides during workspace rollups
        const projConfig =
          !cleanProjectSlug && rawProjConfig.currency_symbol !== tenantEffDefaults.currency_symbol
            ? {
                ...rawProjConfig,
                baseline_hourly_rate: tenantEffDefaults.baseline_hourly_rate,
                currency_symbol: tenantEffDefaults.currency_symbol,
              }
            : rawProjConfig;
        const projItems = windowItems.filter((it: any) => it.project_id === proj.id);
        if (projItems.length > 0) matchedProjects++;
        const calc = calculateStatementMetrics(projItems, projConfig);
        totalHours += calc.total_hours_reclaimed;
        grossValue += calc.gross_realized_value;
        if (cleanProjectSlug) {
          totalFee += calc.platform_subscription_fee;
        }
        for (const cat of calc.categories) {
          const existing = categoryAgg.get(cat.id);
          if (existing) {
            existing.matchedCount += cat.matched_count;
            existing.hoursReclaimed = Number((existing.hoursReclaimed + cat.hours_reclaimed).toFixed(2));
            existing.realizedValue = Number((existing.realizedValue + cat.realized_value).toFixed(2));
            existing.metric = `${existing.matchedCount} matched item${existing.matchedCount === 1 ? '' : 's'}`;
          } else {
            categoryAgg.set(cat.id, {
              id: cat.id,
              frictionPoint: cat.label,
              description: cat.description,
              metric: `${cat.matched_count} matched item${cat.matched_count === 1 ? '' : 's'}`,
              hoursReclaimed: cat.hours_reclaimed,
              ratePerHour: cat.hourly_rate,
              realizedValue: cat.realized_value,
              matchedCount: cat.matched_count,
            });
          }
        }
      }

      if (!cleanProjectSlug && commercialProjectsVisited > 0) {
        totalFee = tenantEffDefaults.platform_subscription_fee;
      }

      const activeEffConfig =
        cleanProjectSlug && scopedProjects.length === 1
          ? effectiveProjectConfigMap.get(scopedProjects[0].id) || tenantEffDefaults
          : tenantEffDefaults;
      const roundedHours = Number(totalHours.toFixed(2));
      const roundedGross = Number(grossValue.toFixed(2));
      const roundedFee = Number(totalFee.toFixed(2));
      const netSavings = Number((roundedGross - roundedFee).toFixed(2));

      metricsPayload = {
        tenant: {
          slug: tenant.slug,
          name: tenant.name,
          tier: tenant.tier,
        },
        dateRange: {
          periodLabel: resolvedPeriodLabel,
          startDate,
          endDate,
        },
        kpis: {
          completedItemsCount: commercialCompletedCount,
          activeProjectsCount: matchedProjects,
          totalItemsCount,
          totalHoursReclaimed: roundedHours,
          hourlyRate: activeEffConfig.baseline_hourly_rate,
          currencySymbol: activeEffConfig.currency_symbol,
          velocityFactor: velocityFactor ?? (commercialCompletedCount === 0 ? '0%' : '+18%'),
          grossRealizedValue: roundedGross,
          platformSubscriptionFee: roundedFee,
          netRealizedSavings: netSavings,
        },
        itemizedYields: Array.from(categoryAgg.values()).map(({ matchedCount: _m, ...rest }) => rest),
        ecosystemNote: ECOSYSTEM_NOTE,
        generatedAt: now.toISOString(),
      };
    } else {
      const effectiveConfig =
        cleanProjectSlug && scopedProjects.length === 1
          ? effectiveProjectConfigMap.get(scopedProjects[0].id) || tenantEffDefaults
          : tenantEffDefaults;

      const resolveProjectRateForScope = (projId: string): number => {
        const projEff = effectiveProjectConfigMap.get(projId);
        if (
          !cleanProjectSlug &&
          projEff &&
          projEff.currency_symbol !== tenantEffDefaults.currency_symbol
        ) {
          // Never mix foreign-currency project overrides into a single-currency workspace statement
          return tenantEffDefaults.baseline_hourly_rate;
        }
        return (
          projEff?.baseline_hourly_rate ??
          hourlyRate ??
          DEFAULT_EFFICIENCY_STATEMENT_CONFIG.baseline_hourly_rate
        );
      };

      const commercialScopedProjects = scopedProjects.filter(
        (proj: { id: string }) => (projectLedgerModeMap.get(proj.id) || 'standard_workspace') !== 'personal_organizer'
      );
      const distinctCommercialRates = new Set(
        commercialScopedProjects.map((proj: { id: string }) => resolveProjectRateForScope(proj.id))
      );

      if (!cleanProjectSlug && distinctCommercialRates.size > 1) {
        let totalHours = 0;
        let grossValue = 0;
        let commercialCompleted = 0;
        let verifiedArtifactCount = 0;
        let unverifiedExcludedCount = 0;
        const personalExcludedCount = periodItems.filter(
          (it: { project_ledger_mode?: string }) => it.project_ledger_mode === 'personal_organizer'
        ).length;

        const yieldAgg = new Map<string, ItemizedYield>();
        for (const proj of commercialScopedProjects) {
          const projRate = resolveProjectRateForScope(proj.id);
          const projPeriodItems = periodItems.filter((it: { project_id?: string }) => it.project_id === proj.id);
          const projActiveCount = allActiveProjectsMap.has(proj.id) ? 1 : 0;
          const projQualifyingMonths = !qualifyingProjectIds.has(proj.id)
            ? 0
            : periodMultiplier !== undefined && periodMultiplier < 1
            ? Number(periodMultiplier.toFixed(2))
            : qualifyingProjectActiveMonthsMap.get(proj.id)?.size || 0;

          const projMetrics = computeEfficiencyMetrics({
            tenantSlug: tenant.slug,
            tenantName: tenant.name,
            tier: tenant.tier,
            hourlyRate: projRate,
            velocityFactor,
            completedItemsCount: projPeriodItems.length,
            activeProjectsCount: projActiveCount,
            totalItemsCount: itemList.filter((it: { project_id?: string }) => it.project_id === proj.id).length,
            items: projPeriodItems,
            startDate,
            endDate,
            periodMultiplier,
            projectMonths: projQualifyingMonths,
          });

          totalHours += projMetrics.kpis.totalHoursReclaimed;
          grossValue += projMetrics.kpis.grossRealizedValue;
          commercialCompleted += projMetrics.kpis.completedItemsCount;
          if (projMetrics.kpis.breakdown) {
            verifiedArtifactCount += projMetrics.kpis.breakdown.verifiedArtifactCount;
            unverifiedExcludedCount += projMetrics.kpis.breakdown.unverifiedExcludedCount;
          }

          for (const y of projMetrics.itemizedYields) {
            const existing = yieldAgg.get(y.id);
            if (existing) {
              const nextHours = Number((existing.hoursReclaimed + y.hoursReclaimed).toFixed(2));
              const nextValue = Number((existing.realizedValue + y.realizedValue).toFixed(2));
              existing.hoursReclaimed = nextHours;
              existing.realizedValue = nextValue;
              existing.ratePerHour =
                nextHours > 0
                  ? Number((nextValue / nextHours).toFixed(2))
                  : effectiveConfig.baseline_hourly_rate;
            } else {
              yieldAgg.set(y.id, { ...y });
            }
          }
        }

        const aggregatedYields = Array.from(yieldAgg.values()).map((y) => {
          if (y.id === 'hierarchical-status-rollup') {
            return {
              ...y,
              metric: `${activeProjectsCount} active project${activeProjectsCount === 1 ? '' : 's'} (${effectiveProjectMonths} proj-mo)`,
            };
          }
          if (y.id === 'backlog-triage-state-sync') {
            return {
              ...y,
              metric: `${commercialCompleted} completed item${commercialCompleted === 1 ? '' : 's'}`,
            };
          }
          if (y.id === 'autonomous-review-dev-cycles') {
            return {
              ...y,
              metric: `${verifiedArtifactCount} verified item${verifiedArtifactCount === 1 ? '' : 's'}`,
            };
          }
          return y;
        });

        const roundedHours = Number(totalHours.toFixed(2));
        const roundedGross = Number(grossValue.toFixed(2));
        metricsPayload = {
          tenant: {
            slug: tenant.slug,
            name: tenant.name,
            tier: tenant.tier,
          },
          dateRange: {
            periodLabel: resolvedPeriodLabel,
            startDate,
            endDate,
          },
          kpis: {
            completedItemsCount: commercialCompleted,
            activeProjectsCount,
            totalItemsCount,
            totalHoursReclaimed: roundedHours,
            hourlyRate: effectiveConfig.baseline_hourly_rate,
            currencySymbol: effectiveConfig.currency_symbol || '$',
            velocityFactor: velocityFactor ?? (commercialCompleted === 0 ? '0%' : '+18%'),
            grossRealizedValue: roundedGross,
            platformSubscriptionFee: 0.0,
            netRealizedSavings: roundedGross,
            breakdown: {
              verifiedArtifactCount,
              personalExcludedCount,
              unverifiedExcludedCount,
              totalConsideredCount: commercialCompleted + personalExcludedCount,
            },
          },
          itemizedYields: aggregatedYields,
          ecosystemNote: ECOSYSTEM_NOTE,
          generatedAt: now.toISOString(),
        };
      } else {
        const effectiveRate =
          cleanProjectSlug && scopedProjects.length === 1
            ? effectiveProjectConfigMap.get(scopedProjects[0].id)?.baseline_hourly_rate ?? hourlyRate
            : commercialScopedProjects.length > 0
            ? resolveProjectRateForScope(commercialScopedProjects[0].id)
            : hourlyRate;

        metricsPayload = computeEfficiencyMetrics({
          tenantSlug: tenant.slug,
          tenantName: tenant.name,
          tier: tenant.tier,
          hourlyRate: effectiveRate,
          velocityFactor,
          completedItemsCount: completedCount,
          activeProjectsCount,
          totalItemsCount,
          items: periodItems,
          startDate,
          endDate,
          periodMultiplier,
          projectMonths: effectiveProjectMonths,
        });
      }

      if (effectiveConfig.currency_symbol && effectiveConfig.currency_symbol !== '$') {
        metricsPayload.kpis.currencySymbol = effectiveConfig.currency_symbol;
      }
      if (effectiveConfig.platform_subscription_fee > 0) {
        metricsPayload.kpis.platformSubscriptionFee = effectiveConfig.platform_subscription_fee;
        metricsPayload.kpis.netRealizedSavings = Number(
          (metricsPayload.kpis.grossRealizedValue - effectiveConfig.platform_subscription_fee).toFixed(2)
        );
      }
    }
    cacheSource = 'live';
  }

  metricsPayload.dateRange.periodLabel = resolvedPeriodLabel;

  const finalEtag = buildEfficiencyEtag({
    tenantId: tenant.id,
    periodType,
    periodKey,
    startDate,
    endDate,
    sourceMaxUpdatedAt: watermarkState.available
      ? watermarkState.sourceMaxUpdatedAt
      : computedMaxUpdatedAt,
    configVersion,
    hasDirtyDates: false,
  });

  // Persist rebuilt snapshot (skip unbounded moving-window all-time requests to avoid row accumulation)
  if (!isUnboundedAllTime) {
    await persistSnapshot(service, {
      tenantId: tenant.id,
      periodType,
      periodKey,
      configVersion,
      startDate,
      endDate,
      sourceMaxUpdatedAt: watermarkState.available
        ? watermarkState.sourceMaxUpdatedAt
        : computedMaxUpdatedAt,
      payload: metricsPayload,
      isClosed,
    });
  }

  metricsPayload.cache = {
    hit: false,
    source: cacheSource,
    periodType,
    periodKey,
    configVersion,
    sourceMaxUpdatedAt: watermarkState.available
      ? watermarkState.sourceMaxUpdatedAt
      : computedMaxUpdatedAt,
    isClosed,
    etag: finalEtag,
  };

  return {
    notModified: false,
    payload: metricsPayload,
    etag: finalEtag,
    cacheControl,
    isClosed,
    configVersion,
    periodType,
    periodKey,
    sourceMaxUpdatedAt: watermarkState.available
      ? watermarkState.sourceMaxUpdatedAt
      : computedMaxUpdatedAt,
    cacheSource,
  };
}

/**
 * Service function to load workspace metrics from the database and compute efficiency statement.
 * This is server-only and queries supabaseAdmin directly.
 */
export async function getTenantEfficiencyMetrics(
  tenantSlug: string,
  options?: GetEfficiencyOptions
): Promise<EfficiencyMetricsPayload> {
  const result = await getTenantEfficiencyMetricsWithCache(tenantSlug, {
    ...options,
    ifNoneMatch: null,
  });
  return result.payload!;
}
