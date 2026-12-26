import { z } from 'zod';
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  MAX_ATTACHMENT_BYTES,
} from './types';

const nonEmptyTrimmed = z.string().trim().min(1);

export const AssistantScopeSchema = z.enum(['project', 'portfolio']);
export const AssistantModeSchema = z.enum(['groom', 'plan', 'bug_report']);
export const AssistantModelTierSchema = z.enum(['default', 'fast']);
export const AssistantThinkingLevelSchema = z.enum(['low', 'medium', 'high']);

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
  metadata: z.record(z.unknown()).optional(),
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
    project_slug: nonEmptyTrimmed,
    id: z.string().trim().min(1).optional(),
    external_ref_id: z.string().trim().min(1).optional(),
    title: z.string().optional(),
    reason: z.string().optional(),
    updates: z
      .record(z.unknown())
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
  model_tier: AssistantModelTierSchema.optional(),
  thinking_level: AssistantThinkingLevelSchema.optional(),
  messages: z.array(AssistantChatMessageSchema).min(1).max(60),
  attachments: z.array(AssistantAttachmentSchema).max(5).optional(),
});

export const AssistantApplyRequestSchema = z.object({
  proposal_id: z.string().trim().min(1).optional(),
  mode: AssistantModeSchema.optional(),
  override_guard: z.boolean().optional(),
  ingest_items: z.array(ProposedIngestItemSchema).default([]),
  patch_items: z.array(ProposedPatchItemSchema).default([]),
  archive_items: z.array(ProposedArchiveItemSchema).default([]),
});
