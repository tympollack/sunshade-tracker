import { z } from 'zod';
import {
  ALLOWED_ASSISTANT_MODELS,
  ALLOWED_ATTACHMENT_MIME_TYPES,
  ASSISTANT_THINKING_LEVELS,
  MAX_ATTACHMENT_BYTES,
  type ProposedIngestItem,
} from './types';
import type { ProjectSettings } from '@/types/tracker';

const nonEmptyTrimmed = z.string().trim().min(1);

export const AssistantScopeSchema = z.enum(['project', 'portfolio']);
export const AssistantModeSchema = z.enum(['groom', 'plan', 'bug_report']);
export const AssistantModelTierSchema = z.enum(['default', 'fast']);
export const AssistantModelIdSchema = z.enum(ALLOWED_ASSISTANT_MODELS);
export const AssistantThinkingLevelSchema = z.enum(ASSISTANT_THINKING_LEVELS);

export const AssistantUserPreferencesSchema = z.object({
  model: AssistantModelIdSchema.optional(),
  thinking_level: AssistantThinkingLevelSchema.optional(),
});

export const DuplicateItemRefSchema = z.object({
  project_slug: nonEmptyTrimmed,
  external_ref_id: nonEmptyTrimmed,
  title: z.string().optional(),
});

export const ProposedDuplicatePairSchema = z.object({
  primary: DuplicateItemRefSchema,
  duplicate: DuplicateItemRefSchema,
  reason: nonEmptyTrimmed,
  confidence: z.number().min(0).max(1).optional(),
  recommended_action: z
    .enum(['archive_duplicate', 'merge_into_primary', 'review'])
    .optional(),
});

export const ProposedIngestItemSchema = z.object({
  action_key: z.string().trim().min(1).optional(),
  project_slug: nonEmptyTrimmed,
  external_ref_id: z.string().trim().min(1).optional(),
  parent_ref_id: z.string().trim().min(1).optional(),
  item_type: z.string().trim().min(1).optional(),
  status: z.string().trim().min(1).optional(),
  title: nonEmptyTrimmed,
  description: z.string().optional(),
  assignee: z.string().trim().optional(),
  sprint: z.string().trim().nullable().optional(),
  order_index: z.number().finite().optional(),
  severity: z.string().trim().min(1).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const BUG_REPRO_PATTERN = /\b(repro|reproduce|steps)\b/i;
const BUG_EXPECTED_PATTERN = /\b(expected)\b/i;
const BUG_ACTUAL_PATTERN = /\b(actual)\b/i;

export function hasStructuredBugDescription(description: string | undefined | null): boolean {
  if (!description || typeof description !== 'string') return false;
  const trimmed = description.trim();
  if (trimmed.length < 15) return false;
  return (
    BUG_REPRO_PATTERN.test(trimmed) &&
    BUG_EXPECTED_PATTERN.test(trimmed) &&
    BUG_ACTUAL_PATTERN.test(trimmed)
  );
}

export const BugReportIngestItemSchema = ProposedIngestItemSchema.extend({
  project_slug: nonEmptyTrimmed,
  external_ref_id: nonEmptyTrimmed,
  title: nonEmptyTrimmed,
  description: nonEmptyTrimmed.refine(
    (val) => hasStructuredBugDescription(val),
    {
      message:
        'Bug report description must include structured repro steps, expected behavior, and actual behavior.',
    }
  ),
  severity: nonEmptyTrimmed.optional(),
  metadata: z
    .object({
      agent_prompt: nonEmptyTrimmed,
      severity: nonEmptyTrimmed.optional(),
    })
    .passthrough(),
}).superRefine((val, ctx) => {
  const effectiveSeverity = val.severity ?? val.metadata?.severity;
  if (!effectiveSeverity || !String(effectiveSeverity).trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['severity'],
      message: 'Bug report must include a severity (top-level or metadata.severity).',
    });
  }
});

export const ProposedPatchItemSchema = z
  .object({
    action_key: z.string().trim().min(1).optional(),
    project_slug: nonEmptyTrimmed,
    id: z.string().trim().min(1).optional(),
    external_ref_id: z.string().trim().min(1).optional(),
    title: z.string().optional(),
    reason: z.string().optional(),
    updates: z
      .record(z.string(), z.unknown())
      .refine((obj) => Object.keys(obj).length > 0, {
        message: 'Patch item "updates" must contain at least one field.',
      }),
  })
  .refine((val) => Boolean(val.id || val.external_ref_id), {
    message: 'Patch item must specify either "id" or "external_ref_id".',
    path: ['external_ref_id'],
  });

export const ProposedArchiveItemSchema = z
  .object({
    action_key: z.string().trim().min(1).optional(),
    project_slug: nonEmptyTrimmed,
    id: z.string().trim().min(1).optional(),
    external_ref_id: z.string().trim().min(1).optional(),
    title: z.string().optional(),
    reason: z.string().optional(),
  })
  .refine((val) => Boolean(val.id || val.external_ref_id), {
    message: 'Archive item must specify either "id" or "external_ref_id".',
    path: ['external_ref_id'],
  });

export const ProposedActionBatchSchema = z
  .object({
    proposal_id: z.string().trim().min(1).optional(),
    mode: AssistantModeSchema.optional(),
    summary: nonEmptyTrimmed,
    rationale: z.string().optional(),
    ingest_items: z.array(ProposedIngestItemSchema).default([]),
    patch_items: z.array(ProposedPatchItemSchema).default([]),
    archive_items: z.array(ProposedArchiveItemSchema).default([]),
    duplicate_pairs: z.array(ProposedDuplicatePairSchema).optional(),
  })
  .superRefine((batch, ctx) => {
    const totalActions =
      batch.ingest_items.length +
      batch.patch_items.length +
      batch.archive_items.length +
      (batch.duplicate_pairs?.length ?? 0);

    if (totalActions === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary'],
        message:
          'ProposedActionBatch must include at least one ingest item, patch item, archive item, or duplicate pair.',
      });
    }

    if (batch.mode === 'bug_report') {
      if (batch.ingest_items.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ingest_items'],
          message: 'bug_report proposals must include at least one ingest_items entry.',
        });
      }
      batch.ingest_items.forEach((item, idx) => {
        const parsed = BugReportIngestItemSchema.safeParse(item);
        if (!parsed.success) {
          parsed.error.issues.forEach((issue) => {
            ctx.addIssue({
              ...issue,
              path: ['ingest_items', idx, ...issue.path],
            });
          });
        }
      });
    }
  });

export function estimateBase64Bytes(base64Data: string): number {
  const cleaned = base64Data.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

export const AssistantAttachmentSchema = z
  .object({
    mimeType: z.enum(ALLOWED_ATTACHMENT_MIME_TYPES),
    base64Data: nonEmptyTrimmed,
    name: z.string().trim().max(255).optional(),
  })
  .refine((att) => estimateBase64Bytes(att.base64Data) <= MAX_ATTACHMENT_BYTES, {
    message: `Attachment exceeds maximum size of ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB.`,
    path: ['base64Data'],
  });

export const AssistantChatMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().max(50_000),
  attachments: z.array(AssistantAttachmentSchema).max(5).optional(),
});

export const AssistantChatRequestSchema = z.object({
  project_slug: nonEmptyTrimmed,
  mode: AssistantModeSchema.default('groom'),
  model: AssistantModelIdSchema.optional(),
  model_tier: AssistantModelTierSchema.optional(),
  thinking_level: AssistantThinkingLevelSchema.optional(),
  messages: z.array(AssistantChatMessageSchema).min(1).max(60),
  attachments: z.array(AssistantAttachmentSchema).max(5).optional(),
});

export interface IngestTaxonomyCompatibilityResult {
  valid: boolean;
  errors: string[];
  validStatuses: string[];
  validTypes: string[];
}

/**
 * Validates a proposed ingest item's status and item_type against the target
 * project's configured schema so rerouted drafts cannot save incompatible taxonomy.
 */
export function validateIngestItemTaxonomy(
  item: Pick<ProposedIngestItem, 'status' | 'item_type' | 'title'>,
  projectSettings?: Partial<ProjectSettings> | null
): IngestTaxonomyCompatibilityResult {
  const validStatuses = (projectSettings?.statuses ?? [])
    .map((s) => s?.id)
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
  const validTypes = (projectSettings?.hierarchy ?? [])
    .map((h) => h?.type)
    .filter((t): t is string => typeof t === 'string' && t.trim().length > 0);

  const errors: string[] = [];
  if (item.status && validStatuses.length > 0 && !validStatuses.includes(item.status)) {
    errors.push(
      `Status "${item.status}" is not valid in target project (allowed: ${validStatuses.join(', ')}).`
    );
  }
  if (item.item_type && validTypes.length > 0 && !validTypes.includes(item.item_type)) {
    errors.push(
      `Item type "${item.item_type}" is not valid in target project (allowed: ${validTypes.join(', ')}).`
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    validStatuses,
    validTypes,
  };
}

export const AssistantApplyRequestSchema = z.object({
  proposal_id: z.string().trim().min(1).optional(),
  mode: AssistantModeSchema.optional(),
  override_guard: z.boolean().optional(),
  ingest_items: z.array(ProposedIngestItemSchema).default([]),
  patch_items: z.array(ProposedPatchItemSchema).default([]),
  archive_items: z.array(ProposedArchiveItemSchema).default([]),
});
