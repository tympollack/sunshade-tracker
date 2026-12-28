import { supabaseAdmin } from '@/lib/db';
import {
  DEFAULT_ASSISTANT_MODEL,
  getCatalogModelEntry,
  type AssistantMode,
  type AssistantModelTier,
  type AssistantScope,
  type AssistantThinkingLevel,
} from './types';

export function estimateAssistantCostUsd(params: {
  model: string;
  inputTokens: number;
  cachedTokens?: number;
  outputTokens: number;
}): number {
  const pricing =
    getCatalogModelEntry(params.model) ??
    getCatalogModelEntry(DEFAULT_ASSISTANT_MODEL)!;
  const cached = Math.max(0, Math.min(params.cachedTokens ?? 0, params.inputTokens));
  const uncachedInput = Math.max(0, params.inputTokens - cached);
  const output = Math.max(0, params.outputTokens);

  const total =
    (uncachedInput / 1_000_000) * pricing.inputPerMillionUsd +
    (cached / 1_000_000) * pricing.cachedInputPerMillionUsd +
    (output / 1_000_000) * pricing.outputPerMillionUsd;

  return Number(total.toFixed(6));
}

export interface LogAssistantUsageParams {
  reservationId?: string | null;
  tenantId: string;
  projectId?: string | null;
  userId?: string | null;
  model: string;
  scope: AssistantScope;
  mode: AssistantMode;
  modelTier?: AssistantModelTier;
  thinkingLevel?: AssistantThinkingLevel;
  inputTokens: number;
  cachedTokens?: number;
  outputTokens: number;
  toolHops?: number;
  status?: 'completed' | 'failed';
}

interface UsageQueryChain {
  eq?: (col: string, val: unknown) => UsageQueryChain;
  gte?: (col: string, val: unknown) => UsageQueryChain;
  order?: (col: string, opts?: { ascending?: boolean }) => UsageQueryChain;
  select?: (cols: string) => UsageQueryChain;
  maybeSingle?: () => Promise<UsageQueryResponse>;
  single?: () => Promise<UsageQueryResponse>;
  then?: PromiseLike<UsageQueryResponse>['then'];
}

interface UsageQueryResponse {
  data?: unknown;
  error?: { message?: string } | null;
}

interface AiUsageRow {
  id?: string;
  created_at?: string;
  input_tokens?: number | null;
  output_tokens?: number | null;
  metadata?: { source?: string; [key: string]: unknown } | null;
}

interface AiUsageTableLike {
  insert?: (payload: Record<string, unknown>) => UsageQueryChain | Promise<UsageQueryResponse>;
  update?: (payload: Record<string, unknown>) => UsageQueryChain | Promise<UsageQueryResponse>;
  delete?: () => UsageQueryChain | Promise<UsageQueryResponse>;
  select?: (cols: string) => UsageQueryChain;
}

function getAiUsageTable(): AiUsageTableLike | null {
  const admin = supabaseAdmin as unknown as {
    schema?: (name: string) => { from?: (table: string) => AiUsageTableLike };
    from?: (table: string) => AiUsageTableLike;
  };
  const trackerClient =
    typeof admin.schema === 'function' ? admin.schema('tracker') || admin : admin;
  return trackerClient?.from?.('ai_usage_logs') ?? null;
}

/**
 * Reserves an in-flight quota slot in `tracker.ai_usage_logs` before calling Gemini
 * so concurrent requests immediately count against the tenant's daily request limit.
 */
export async function reserveAssistantQuotaSlot(params: {
  tenantId: string;
  projectId?: string | null;
  userId?: string | null;
  model: string;
  scope: AssistantScope;
  mode: AssistantMode;
  thinkingLevel?: AssistantThinkingLevel;
}): Promise<string | null> {
  try {
    const table = getAiUsageTable();
    if (!table || typeof table.insert !== 'function') return null;

    let query: UsageQueryChain | Promise<UsageQueryResponse> = table.insert({
      tenant_id: params.tenantId,
      project_id: params.projectId ?? null,
      work_item_id: null,
      model: params.model,
      input_tokens: 0,
      output_tokens: 0,
      compute_cost_usd: 0,
      metadata: {
        source: 'gemini_assistant',
        status: 'in_flight',
        scope: params.scope,
        mode: params.mode,
        thinking_level: params.thinkingLevel ?? null,
        user_id: params.userId ?? null,
      },
    });

    if (query && 'select' in query && typeof query.select === 'function') {
      query = query.select('id');
      if (typeof query.maybeSingle === 'function') {
        query = query.maybeSingle();
      } else if (typeof query.single === 'function') {
        query = query.single();
      }
    }

    const res = await (query as Promise<UsageQueryResponse>);
    if (res?.error) return null;
    const row = Array.isArray(res?.data) ? res.data[0] : res?.data;
    const id = row && typeof row === 'object' ? (row as { id?: unknown }).id : null;
    return id ? String(id) : null;
  } catch {
    return null;
  }
}

/**
 * Non-blockingly logs Gemini Project Assistant token and USD cost telemetry
 * into `tracker.ai_usage_logs`, finalizing an in-flight reservation when provided.
 */
export async function logAssistantUsage(params: LogAssistantUsageParams): Promise<void> {
  const inputTokens = Math.max(0, Math.floor(params.inputTokens || 0));
  const cachedTokens = Math.max(0, Math.floor(params.cachedTokens || 0));
  const outputTokens = Math.max(0, Math.floor(params.outputTokens || 0));
  const computeCostUsd = estimateAssistantCostUsd({
    model: params.model,
    inputTokens,
    cachedTokens,
    outputTokens,
  });

  const payload = {
    tenant_id: params.tenantId,
    project_id: params.projectId ?? null,
    work_item_id: null,
    model: params.model,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    compute_cost_usd: computeCostUsd,
    metadata: {
      source: 'gemini_assistant',
      status: params.status ?? 'completed',
      scope: params.scope,
      mode: params.mode,
      cached_tokens: cachedTokens,
      model_tier: params.modelTier ?? null,
      thinking_level: params.thinkingLevel ?? null,
      tool_hops: params.toolHops ?? 0,
      user_id: params.userId ?? null,
    },
  };

  try {
    const table = getAiUsageTable();
    if (!table) return;

    if (params.reservationId && typeof table.update === 'function') {
      let updateQuery: UsageQueryChain | Promise<UsageQueryResponse> = table.update(payload);
      if (updateQuery && 'eq' in updateQuery && typeof updateQuery.eq === 'function') {
        updateQuery = updateQuery.eq('id', params.reservationId);
      }
      if (updateQuery && 'eq' in updateQuery && typeof updateQuery.eq === 'function') {
        updateQuery = updateQuery.eq('tenant_id', params.tenantId);
      }
      const { error } = await (updateQuery as Promise<UsageQueryResponse>);
      if (!error) return;
      console.warn('[assistant/usageLogger] Failed to finalize reservation row:', error.message ?? error);
    }

    if (typeof table.insert !== 'function') return;
    const { error } = await (table.insert(payload) as Promise<UsageQueryResponse>);
    if (error) {
      console.warn('[assistant/usageLogger] Failed to insert ai_usage_logs row:', error.message ?? error);
    }
  } catch (err) {
    console.warn('[assistant/usageLogger] Non-blocking telemetry error:', err);
  }
}

export interface TenantQuotaCheckResult {
  allowed: boolean;
  reason?: string;
  requestsToday: number;
  tokensToday: number;
  requestLimit: number;
  tokenLimit: number;
}

const DEFAULT_DAILY_REQUEST_LIMIT = 200;
const DEFAULT_DAILY_TOKEN_LIMIT = 2_000_000;

function parsePositiveInt(raw: unknown, fallback: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * Checks per-tenant daily assistant request & token limits against `tracker.ai_usage_logs`
 * (including in-flight reservation rows so concurrent calls cannot bypass request limits).
 */
export async function checkTenantDailyAssistantQuota(params: {
  tenantId: string;
  tenantSettings?: Record<string, unknown> | null;
}): Promise<TenantQuotaCheckResult> {
  const assistantCfg = params.tenantSettings?.assistant as
    | { daily_request_limit?: unknown; daily_token_limit?: unknown }
    | undefined;
  const requestLimit = parsePositiveInt(
    assistantCfg?.daily_request_limit ?? process.env.GEMINI_DAILY_REQUEST_LIMIT,
    DEFAULT_DAILY_REQUEST_LIMIT
  );
  const tokenLimit = parsePositiveInt(
    assistantCfg?.daily_token_limit ?? process.env.GEMINI_DAILY_TOKEN_LIMIT,
    DEFAULT_DAILY_TOKEN_LIMIT
  );

  try {
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);

    const table = getAiUsageTable();
    if (!table || typeof table.select !== 'function') {
      return { allowed: true, requestsToday: 0, tokensToday: 0, requestLimit, tokenLimit };
    }

    let q: UsageQueryChain = table.select('input_tokens, output_tokens, metadata');
    if (typeof q.eq === 'function') q = q.eq('tenant_id', params.tenantId);
    if (typeof q.gte === 'function') q = q.gte('created_at', startOfDay.toISOString());

    const { data, error } = await (q as unknown as Promise<UsageQueryResponse>);
    if (error || !Array.isArray(data)) {
      return { allowed: true, requestsToday: 0, tokensToday: 0, requestLimit, tokenLimit };
    }

    const assistantRows = (data as AiUsageRow[]).filter(
      (row) => row?.metadata?.source === 'gemini_assistant'
    );
    const requestsToday = assistantRows.length;
    const tokensToday = assistantRows.reduce(
      (sum: number, row) =>
        sum + Number(row?.input_tokens ?? 0) + Number(row?.output_tokens ?? 0),
      0
    );

    if (requestsToday >= requestLimit) {
      return {
        allowed: false,
        reason: `Daily assistant request limit reached (${requestsToday}/${requestLimit}).`,
        requestsToday,
        tokensToday,
        requestLimit,
        tokenLimit,
      };
    }

    if (tokensToday >= tokenLimit) {
      return {
        allowed: false,
        reason: `Daily assistant token budget reached (${tokensToday}/${tokenLimit}).`,
        requestsToday,
        tokensToday,
        requestLimit,
        tokenLimit,
      };
    }

    return { allowed: true, requestsToday, tokensToday, requestLimit, tokenLimit };
  } catch {
    return { allowed: true, requestsToday: 0, tokensToday: 0, requestLimit, tokenLimit };
  }
}

export async function releaseAssistantQuotaSlot(
  reservationId: string | null | undefined,
  tenantId: string
): Promise<void> {
  if (!reservationId) return;
  try {
    const table = getAiUsageTable();
    if (!table || typeof table.delete !== 'function') return;
    let q: UsageQueryChain | Promise<UsageQueryResponse> = table.delete();
    if (q && 'eq' in q && typeof q.eq === 'function') q = q.eq('id', reservationId);
    if (q && 'eq' in q && typeof q.eq === 'function') q = q.eq('tenant_id', tenantId);
    const res = await (q as Promise<UsageQueryResponse>);
    if (res?.error) {
      console.warn(
        '[assistant/usageLogger] Failed to release rejected quota reservation:',
        res.error.message ?? res.error
      );
    }
  } catch (err) {
    console.warn('[assistant/usageLogger] Error releasing rejected quota reservation:', err);
  }
}

export interface ReserveAndVerifyQuotaResult extends TenantQuotaCheckResult {
  reservationId: string | null;
}

/**
 * Atomically reserves an in-flight quota slot FIRST and then verifies the caller's
 * deterministic rank `(created_at ASC, id ASC)` inside the daily window.
 * If concurrent requests push total usage over `requestLimit` (or tokens are already
 * exhausted), the losing request deletes its own reservation and returns `allowed: false`
 * so concurrent chats cannot both invoke Gemini with one slot left.
 */
export async function reserveAndVerifyAssistantQuotaSlot(params: {
  tenantId: string;
  projectId?: string | null;
  userId?: string | null;
  tenantSettings?: Record<string, unknown> | null;
  model: string;
  scope: AssistantScope;
  mode: AssistantMode;
  thinkingLevel?: AssistantThinkingLevel;
}): Promise<ReserveAndVerifyQuotaResult> {
  const assistantCfg = params.tenantSettings?.assistant as
    | { daily_request_limit?: unknown; daily_token_limit?: unknown }
    | undefined;
  const requestLimit = parsePositiveInt(
    assistantCfg?.daily_request_limit ?? process.env.GEMINI_DAILY_REQUEST_LIMIT,
    DEFAULT_DAILY_REQUEST_LIMIT
  );
  const tokenLimit = parsePositiveInt(
    assistantCfg?.daily_token_limit ?? process.env.GEMINI_DAILY_TOKEN_LIMIT,
    DEFAULT_DAILY_TOKEN_LIMIT
  );

  const reservationId = await reserveAssistantQuotaSlot({
    tenantId: params.tenantId,
    projectId: params.projectId,
    userId: params.userId,
    model: params.model,
    scope: params.scope,
    mode: params.mode,
    thinkingLevel: params.thinkingLevel,
  });

  try {
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);

    const table = getAiUsageTable();
    if (!table || typeof table.select !== 'function') {
      return {
        allowed: true,
        reservationId,
        requestsToday: 0,
        tokensToday: 0,
        requestLimit,
        tokenLimit,
      };
    }

    let q: UsageQueryChain = table.select('id, created_at, input_tokens, output_tokens, metadata');
    if (typeof q.eq === 'function') q = q.eq('tenant_id', params.tenantId);
    if (typeof q.gte === 'function') q = q.gte('created_at', startOfDay.toISOString());
    if (typeof q.order === 'function') {
      q = q.order('created_at', { ascending: true });
      if (typeof q.order === 'function') {
        q = q.order('id', { ascending: true });
      }
    }

    const { data, error } = await (q as unknown as Promise<UsageQueryResponse>);
    if (error || !Array.isArray(data)) {
      return {
        allowed: true,
        reservationId,
        requestsToday: 0,
        tokensToday: 0,
        requestLimit,
        tokenLimit,
      };
    }

    const assistantRows = (data as AiUsageRow[])
      .filter((row) => row?.metadata?.source === 'gemini_assistant')
      .slice()
      .sort((a, b) => {
        const aTime = String(a?.created_at ?? '');
        const bTime = String(b?.created_at ?? '');
        if (aTime !== bTime) return aTime.localeCompare(bTime);
        return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
      });

    const requestsToday = assistantRows.length;
    const tokensToday = assistantRows.reduce(
      (sum: number, row) =>
        sum + Number(row?.input_tokens ?? 0) + Number(row?.output_tokens ?? 0),
      0
    );

    if (tokensToday >= tokenLimit) {
      await releaseAssistantQuotaSlot(reservationId, params.tenantId);
      return {
        allowed: false,
        reservationId: null,
        reason: `Daily assistant token budget reached (${tokensToday}/${tokenLimit}).`,
        requestsToday,
        tokensToday,
        requestLimit,
        tokenLimit,
      };
    }

    if (reservationId) {
      const slotIndex = assistantRows.findIndex((row) => String(row?.id ?? '') === reservationId);
      if (slotIndex !== -1 && slotIndex >= requestLimit) {
        await releaseAssistantQuotaSlot(reservationId, params.tenantId);
        return {
          allowed: false,
          reservationId: null,
          reason: `Daily assistant request limit reached (${Math.min(requestsToday - 1, requestLimit)}/${requestLimit}).`,
          requestsToday: Math.max(0, requestsToday - 1),
          tokensToday,
          requestLimit,
          tokenLimit,
        };
      }
      if (slotIndex === -1 && requestsToday >= requestLimit) {
        await releaseAssistantQuotaSlot(reservationId, params.tenantId);
        return {
          allowed: false,
          reservationId: null,
          reason: `Daily assistant request limit reached (${requestsToday}/${requestLimit}).`,
          requestsToday,
          tokensToday,
          requestLimit,
          tokenLimit,
        };
      }
    } else if (requestsToday >= requestLimit) {
      return {
        allowed: false,
        reservationId: null,
        reason: `Daily assistant request limit reached (${requestsToday}/${requestLimit}).`,
        requestsToday,
        tokensToday,
        requestLimit,
        tokenLimit,
      };
    }

    return {
      allowed: true,
      reservationId,
      requestsToday,
      tokensToday,
      requestLimit,
      tokenLimit,
    };
  } catch {
    return {
      allowed: true,
      reservationId,
      requestsToday: 0,
      tokensToday: 0,
      requestLimit,
      tokenLimit,
    };
  }
}

/**
 * Resolves the server-side Gemini API key, supporting optional tenant BYOK override
 * stored in server-side tenant settings/metadata before falling back to `GEMINI_API_KEY`.
 */
export function resolveGeminiApiKey(tenant: {
  settings?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
}): string | null {
  const assistantCfg = tenant?.settings?.assistant as
    | { gemini_api_key?: unknown }
    | undefined;
  const byok =
    assistantCfg?.gemini_api_key ??
    tenant?.metadata?.gemini_api_key ??
    null;

  if (typeof byok === 'string' && byok.trim().length > 0) {
    return byok.trim();
  }

  const envKey = process.env.GEMINI_API_KEY;
  if (typeof envKey === 'string' && envKey.trim().length > 0) {
    return envKey.trim();
  }

  return null;
}
