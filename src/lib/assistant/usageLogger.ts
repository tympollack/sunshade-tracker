import { supabaseAdmin } from '@/lib/db';
import type { AssistantMode, AssistantModelTier, AssistantScope, AssistantThinkingLevel } from './types';
import { DEFAULT_ASSISTANT_MODEL, FAST_ASSISTANT_MODEL } from './types';

export interface ModelPricing {
  inputPerMillionUsd: number;
  cachedInputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

const MODEL_PRICING: Record<string, ModelPricing> = {
  [DEFAULT_ASSISTANT_MODEL]: {
    inputPerMillionUsd: 0.5,
    cachedInputPerMillionUsd: 0.125,
    outputPerMillionUsd: 3.0,
  },
  [FAST_ASSISTANT_MODEL]: {
    inputPerMillionUsd: 0.1,
    cachedInputPerMillionUsd: 0.025,
    outputPerMillionUsd: 0.4,
  },
  'gemini-helium': {
    inputPerMillionUsd: 0.5,
    cachedInputPerMillionUsd: 0.125,
    outputPerMillionUsd: 3.0,
  },
};

export function estimateAssistantCostUsd(params: {
  model: string;
  inputTokens: number;
  cachedTokens?: number;
  outputTokens: number;
}): number {
  const pricing = MODEL_PRICING[params.model] ?? MODEL_PRICING[DEFAULT_ASSISTANT_MODEL];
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
}

/**
 * Non-blockingly logs Gemini Project Assistant token and USD cost telemetry
 * into `tracker.ai_usage_logs` using its existing schema columns.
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

  try {
    const trackerClient =
      typeof (supabaseAdmin as any).schema === 'function'
        ? (supabaseAdmin as any).schema('tracker') || supabaseAdmin
        : supabaseAdmin;
    const table = trackerClient?.from?.('ai_usage_logs');
    if (!table || typeof table.insert !== 'function') return;

    const { error } = await table.insert({
      tenant_id: params.tenantId,
      project_id: params.projectId ?? null,
      work_item_id: null,
      model: params.model,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      compute_cost_usd: computeCostUsd,
      metadata: {
        source: 'gemini_assistant',
        scope: params.scope,
        mode: params.mode,
        cached_tokens: cachedTokens,
        model_tier: params.modelTier ?? null,
        thinking_level: params.thinkingLevel ?? null,
        tool_hops: params.toolHops ?? 0,
        user_id: params.userId ?? null,
      },
    });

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
 * Checks per-tenant daily assistant request & token limits against `tracker.ai_usage_logs`.
 * Tolerates unavailable/mocked telemetry tables safely without crashing requests.
 */
export async function checkTenantDailyAssistantQuota(params: {
  tenantId: string;
  tenantSettings?: Record<string, any> | null;
}): Promise<TenantQuotaCheckResult> {
  const assistantCfg = params.tenantSettings?.assistant;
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

    const trackerClient =
      typeof (supabaseAdmin as any).schema === 'function'
        ? (supabaseAdmin as any).schema('tracker') || supabaseAdmin
        : supabaseAdmin;
    const table = trackerClient?.from?.('ai_usage_logs');
    if (!table || typeof table.select !== 'function') {
      return { allowed: true, requestsToday: 0, tokensToday: 0, requestLimit, tokenLimit };
    }

    let q: any = table.select('input_tokens, output_tokens, metadata');
    if (typeof q?.eq === 'function') q = q.eq('tenant_id', params.tenantId);
    if (typeof q?.gte === 'function') q = q.gte('created_at', startOfDay.toISOString());

    const { data, error } = await q;
    if (error || !Array.isArray(data)) {
      // Compatibility fallback: if ai_usage_logs cannot be read (e.g. legacy mock), allow request safely
      return { allowed: true, requestsToday: 0, tokensToday: 0, requestLimit, tokenLimit };
    }

    const assistantRows = data.filter(
      (row: any) => row?.metadata?.source === 'gemini_assistant'
    );
    const requestsToday = assistantRows.length;
    const tokensToday = assistantRows.reduce(
      (sum: number, row: any) =>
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

/**
 * Resolves the server-side Gemini API key, supporting optional tenant BYOK override
 * stored in server-side tenant settings/metadata before falling back to `GEMINI_API_KEY`.
 */
export function resolveGeminiApiKey(tenant: {
  settings?: Record<string, any> | null;
  metadata?: Record<string, any> | null;
}): string | null {
  const byok =
    tenant?.settings?.assistant?.gemini_api_key ??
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
