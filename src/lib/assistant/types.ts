import type { ProjectSettings } from '@/types/tracker';

export type AssistantScope = 'project' | 'portfolio';
export type AssistantMode = 'groom' | 'plan' | 'bug_report';
export type AssistantModelTier = 'default' | 'fast';
export type AssistantThinkingLevel = 'low' | 'medium' | 'high';

export const DEFAULT_ASSISTANT_MODEL = 'gemini-4-hydrogen' as const;
export const FAST_ASSISTANT_MODEL = 'gemini-3.5-flash-lite' as const;

export const ALLOWED_ASSISTANT_MODELS = [
  DEFAULT_ASSISTANT_MODEL,
  FAST_ASSISTANT_MODEL,
] as const;

export type AssistantModelId = (typeof ALLOWED_ASSISTANT_MODELS)[number];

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
