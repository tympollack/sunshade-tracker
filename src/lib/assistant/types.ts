import type { ProjectSettings } from '@/types/tracker';

export type AssistantScope = 'project' | 'portfolio';
export type AssistantMode = 'groom' | 'plan' | 'bug_report';
export type AssistantModelTier = 'default' | 'fast';
export type AssistantThinkingLevel = 'low' | 'medium' | 'high';

export const DEFAULT_ASSISTANT_MODEL = 'gemini-4-hydrogen' as const;
export const FAST_ASSISTANT_MODEL = 'gemini-3.5-flash-lite' as const;
export const ASSISTANT_THINKING_LEVELS = ['low', 'medium', 'high'] as const;

export interface AssistantModelCatalogEntry {
  id: string;
  label: string;
  tier: 'fast' | 'default' | 'pro';
  description: string;
  inputPerMillionUsd: number;
  cachedInputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

export const ASSISTANT_MODEL_CATALOG: readonly AssistantModelCatalogEntry[] = [
  {
    id: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    tier: 'default',
    description: 'Balanced default for backlog grooming and planning.',
    inputPerMillionUsd: 0.5,
    cachedInputPerMillionUsd: 0.125,
    outputPerMillionUsd: 3.0,
  },
  {
    id: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash-Lite',
    tier: 'fast',
    description: 'Fast, low-cost model for triage and quick audits.',
    inputPerMillionUsd: 0.1,
    cachedInputPerMillionUsd: 0.025,
    outputPerMillionUsd: 0.4,
  },
  {
    id: 'gemini-helium',
    label: 'Gemini Helium',
    tier: 'default',
    description: 'Fast, token-efficient general-purpose agentic model.',
    inputPerMillionUsd: 0.5,
    cachedInputPerMillionUsd: 0.125,
    outputPerMillionUsd: 3.0,
  },
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    tier: 'pro',
    description: 'High-speed frontier reasoning for complex cross-repo planning.',
    inputPerMillionUsd: 1.5,
    cachedInputPerMillionUsd: 0.375,
    outputPerMillionUsd: 6.0,
  },
] as const;

export const ALLOWED_ASSISTANT_MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
  'gemini-helium',
  'gemini-4-neon',
] as const;

export type AssistantModelId = (typeof ALLOWED_ASSISTANT_MODELS)[number];

const CATALOG_ID_SET = new Set<string>(ALLOWED_ASSISTANT_MODELS);

/**
 * Checks the server-level global kill switch (`GEMINI_ASSISTANT_ENABLED`).
 * Defaults to enabled unless explicitly set to 'false' or '0'.
 */
export function isGlobalAssistantEnabled(): boolean {
  const raw = (process.env.GEMINI_ASSISTANT_ENABLED ?? '').trim().toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'off') return false;
  return true;
}

/**
 * Checks whether the assistant feature is enabled at the workspace (tenant) level.
 */
export function isTenantAssistantEnabled(
  tenantSettings?: Record<string, any> | null
): boolean {
  return tenantSettings?.assistant?.enabled !== false;
}

/**
 * Checks whether the assistant feature is enabled at the project level.
 */
export function isProjectAssistantEnabled(
  projectSettings?: Partial<ProjectSettings> | Record<string, any> | null
): boolean {
  return projectSettings?.assistant?.enabled !== false;
}

export function getEnabledAssistantModels(
  tenantSettings?: Record<string, any> | null
): AssistantModelId[] {
  const raw = tenantSettings?.assistant?.enabled_models;
  if (Array.isArray(raw)) {
    const valid = Array.from(
      new Set(
        raw
          .map((m) => (typeof m === 'string' ? m.trim() : ''))
          .filter((m): m is AssistantModelId => CATALOG_ID_SET.has(m))
      )
    );
    if (valid.length > 0) return valid;
  }
  return [DEFAULT_ASSISTANT_MODEL, FAST_ASSISTANT_MODEL];
}

export function getCatalogModelEntry(modelId: string): AssistantModelCatalogEntry | undefined {
  return ASSISTANT_MODEL_CATALOG.find((m) => m.id === modelId);
}

/**
 * Strips server-only Gemini credentials from tenant settings and metadata
 * before returning tenant objects to authenticated members or public guests.
 */
export function sanitizeTenantSecrets<T extends Record<string, any> | null | undefined>(
  tenant: T
): T {
  if (!tenant || typeof tenant !== 'object') return tenant;
  const clone: Record<string, any> = { ...tenant };
  let hasGeminiKey = false;

  if (clone.settings && typeof clone.settings === 'object' && !Array.isArray(clone.settings)) {
    const nextSettings: Record<string, any> = { ...clone.settings };
    if (
      nextSettings.assistant &&
      typeof nextSettings.assistant === 'object' &&
      !Array.isArray(nextSettings.assistant)
    ) {
      const nextAssistant: Record<string, any> = { ...nextSettings.assistant };
      if ('gemini_api_key' in nextAssistant) {
        if (typeof nextAssistant.gemini_api_key === 'string' && nextAssistant.gemini_api_key.trim()) {
          hasGeminiKey = true;
        }
        delete nextAssistant.gemini_api_key;
      }
      nextSettings.assistant = nextAssistant;
    }
    clone.settings = nextSettings;
  }

  if (clone.metadata && typeof clone.metadata === 'object' && !Array.isArray(clone.metadata)) {
    const nextMeta: Record<string, any> = { ...clone.metadata };
    if ('gemini_api_key' in nextMeta) {
      if (typeof nextMeta.gemini_api_key === 'string' && nextMeta.gemini_api_key.trim()) {
        hasGeminiKey = true;
      }
      delete nextMeta.gemini_api_key;
    }
    if (hasGeminiKey) {
      nextMeta.has_gemini_api_key = true;
    }
    clone.metadata = nextMeta;
  }

  return clone as T;
}

export const ALLOWED_ATTACHMENT_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;

export type AssistantAttachmentMimeType = (typeof ALLOWED_ATTACHMENT_MIME_TYPES)[number];

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MB

export interface ProjectAssistantSettings {
  enabled?: boolean;
  default_model?: AssistantModelId;
}

export interface AssistantUserPreferences {
  model?: AssistantModelId;
  thinking_level?: AssistantThinkingLevel;
}

export interface PortfolioRegistryEntry {
  slug: string;
  name: string;
  statuses: Array<{
    id: string;
    label: string;
    is_completed?: boolean;
    lifecycle_category?: string;
  }>;
  work_unit_field: string;
  active_sprints: Array<{ id?: string; name: string; end_date?: string | null }>;
  planned_sprints: Array<{ id?: string; name: string; start_date?: string | null }>;
  open_item_count: number;
}

export interface ProposedIngestItem {
  action_key?: string;
  project_slug: string;
  external_ref_id?: string;
  parent_ref_id?: string;
  item_type?: string;
  status?: string;
  title: string;
  description?: string;
  assignee?: string;
  sprint?: string | null;
  order_index?: number;
  severity?: 'low' | 'medium' | 'high' | 'critical' | string;
  metadata?: Record<string, unknown>;
}

export interface ProposedPatchItem {
  action_key?: string;
  project_slug: string;
  id?: string;
  external_ref_id?: string;
  title?: string;
  reason?: string;
  updates: {
    title?: string;
    description?: string;
    status?: string;
    item_type?: string;
    assignee?: string | null;
    parent_id?: string | null;
    sprint?: string | null;
    sprint_id?: string | null;
    metadata?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

export interface ProposedArchiveItem {
  action_key?: string;
  project_slug: string;
  id?: string;
  external_ref_id?: string;
  title?: string;
  reason?: string;
}

export interface DuplicateItemRef {
  project_slug: string;
  external_ref_id: string;
  title?: string;
}

export interface ProposedDuplicatePair {
  primary: DuplicateItemRef;
  duplicate: DuplicateItemRef;
  reason: string;
  confidence?: number;
  recommended_action?: 'archive_duplicate' | 'merge_into_primary' | 'review';
}

export interface ProposedActionBatch {
  proposal_id?: string;
  mode?: AssistantMode;
  summary: string;
  rationale?: string;
  ingest_items: ProposedIngestItem[];
  patch_items: ProposedPatchItem[];
  archive_items: ProposedArchiveItem[];
  duplicate_pairs?: ProposedDuplicatePair[];
}

export interface AssistantAttachment {
  mimeType: AssistantAttachmentMimeType;
  base64Data: string;
  name?: string;
}

export interface AssistantChatMessage {
  role: 'user' | 'assistant';
  content: string;
  attachments?: AssistantAttachment[];
}

export interface AssistantChatRequest {
  project_slug: string;
  mode: AssistantMode;
  model?: AssistantModelId;
  model_tier?: AssistantModelTier;
  thinking_level?: AssistantThinkingLevel;
  messages: AssistantChatMessage[];
  attachments?: AssistantAttachment[];
}

export interface AssistantApplyProjectWarning {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface AssistantApplyRefusal {
  code: string;
  error: string;
  overridable: boolean;
  action_key?: string;
  details?: Record<string, unknown>;
  errors?: string[];
  violations?: string[];
}

export interface AssistantApplyProjectResult {
  project_slug: string;
  ok: boolean;
  created: number;
  updated: number;
  archived: number;
  skipped_conflicts: number;
  succeeded_action_keys?: string[];
  warnings: AssistantApplyProjectWarning[];
  refusals: AssistantApplyRefusal[];
  errors: string[];
  items?: Array<{ id?: string; external_ref_id?: string; action: 'created' | 'updated' | 'archived' }>;
}

export interface AssistantApplyResponse {
  ok: boolean;
  summary: {
    total_projects: number;
    succeeded_projects: number;
    failed_projects: number;
    created: number;
    updated: number;
    archived: number;
    skipped_conflicts: number;
  };
  results: AssistantApplyProjectResult[];
}

export interface AssistantTriggerContext {
  scope?: AssistantScope;
  mode?: AssistantMode;
  prompt?: string;
  itemRefId?: string;
  sprintIds?: string[];
  projectSlug?: string;
  autoSend?: boolean;
}

export interface BuildAssistantPromptParams {
  scope: AssistantScope;
  mode: AssistantMode;
  projectSlug?: string;
  projectName?: string;
  projectSettings?: Partial<ProjectSettings> & { governance?: Record<string, unknown> | null };
  portfolioRegistry?: PortfolioRegistryEntry[];
}
