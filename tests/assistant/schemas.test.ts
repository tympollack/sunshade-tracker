import { describe, expect, it } from 'vitest';
import {
  AssistantChatRequestSchema,
  AssistantAttachmentSchema,
  ProposedActionBatchSchema,
  BugReportIngestItemSchema,
  estimateBase64Bytes,
} from '@/lib/assistant/schemas';
import { buildAssistantSystemPrompt } from '@/lib/assistant/prompts';
import { assistantToolDeclarations } from '@/lib/assistant/tools';
import { MAX_ATTACHMENT_BYTES } from '@/lib/assistant/types';

describe('assistant schemas', () => {
  it('accepts valid multi-project ProposedActionBatch payloads', () => {
    const parsed = ProposedActionBatchSchema.safeParse({
      mode: 'groom',
      summary: 'Split parent item and archive duplicate across projects',
      ingest_items: [
        {
          project_slug: 'cozy',
          external_ref_id: 'TASK-COZY-101',
          parent_ref_id: 'STORY-COZY-10',
          item_type: 'task',
          status: 'backlog',
          title: 'Add empty state card',
          metadata: { story_points: 1, agent_prompt: 'Build EmptyStateCard.' },
        },
      ],
      patch_items: [
        {
          project_slug: 'valerie',
          external_ref_id: 'VAL-12',
          updates: { status: 'queued' },
          reason: 'Ready for next cycle',
        },
      ],
      archive_items: [
        {
          project_slug: 'cozy',
          external_ref_id: 'TASK-COZY-99',
          reason: 'Duplicate of VAL-12',
        },
      ],
      duplicate_pairs: [
        {
          primary: { project_slug: 'valerie', external_ref_id: 'VAL-12' },
          duplicate: { project_slug: 'cozy', external_ref_id: 'TASK-COZY-99' },
          reason: 'Identical scope and title',
          confidence: 0.92,
          recommended_action: 'archive_duplicate',
        },
      ],
    });

    expect(parsed.success).toBe(true);
  });

  it('accepts deduplication audit batch with only duplicate_pairs', () => {
    const parsed = ProposedActionBatchSchema.safeParse({
      summary: 'Found 1 potential duplicate pair across portfolio',
      duplicate_pairs: [
        {
          primary: { project_slug: 'alpha', external_ref_id: 'A-1' },
          duplicate: { project_slug: 'beta', external_ref_id: 'B-2' },
          reason: 'Same objective',
        },
      ],
    });

    expect(parsed.success).toBe(true);
  });

  it('rejects ingest_items, patch_items, or archive_items missing project_slug', () => {
    const missingIngestSlug = ProposedActionBatchSchema.safeParse({
      summary: 'Missing ingest slug',
      ingest_items: [{ title: 'Item without slug' }],
    });
    expect(missingIngestSlug.success).toBe(false);

    const missingPatchSlug = ProposedActionBatchSchema.safeParse({
      summary: 'Missing patch slug',
      patch_items: [{ external_ref_id: 'TRK-1', updates: { title: 'Updated' } }],
    });
    expect(missingPatchSlug.success).toBe(false);

    const missingArchiveSlug = ProposedActionBatchSchema.safeParse({
      summary: 'Missing archive slug',
      archive_items: [{ external_ref_id: 'TRK-2' }],
    });
    expect(missingArchiveSlug.success).toBe(false);
  });

  it('rejects empty action batch and malformed patch/archive envelopes', () => {
    const empty = ProposedActionBatchSchema.safeParse({
      summary: 'Nothing proposed',
      ingest_items: [],
      patch_items: [],
      archive_items: [],
    });
    expect(empty.success).toBe(false);

    const emptyUpdates = ProposedActionBatchSchema.safeParse({
      summary: 'Patch with empty updates',
      patch_items: [{ project_slug: 'cozy', external_ref_id: 'COZY-1', updates: {} }],
    });
    expect(emptyUpdates.success).toBe(false);

    const missingTarget = ProposedActionBatchSchema.safeParse({
      summary: 'Archive without id or ref',
      archive_items: [{ project_slug: 'cozy' }],
    });
    expect(missingTarget.success).toBe(false);
  });

  it('enforces complete bug_report contract including repro/expected/actual, severity, and agent_prompt', () => {
    const validBug = ProposedActionBatchSchema.safeParse({
      mode: 'bug_report',
      summary: 'Report crash on submit',
      ingest_items: [
        {
          project_slug: 'patchwork',
          external_ref_id: 'BUG-PW-42',
          title: 'Submit button crashes on empty form',
          description:
            '## Repro Steps\n1. Open form.\n2. Click submit.\n\n## Expected\nValidation warning appears.\n\n## Actual\nUnhandled TypeError thrown.',
          severity: 'high',
          metadata: {
            agent_prompt: 'Guard empty payload in submit handler and add unit test.',
          },
        },
      ],
    });
    expect(validBug.success).toBe(true);

    const missingAgentPrompt = ProposedActionBatchSchema.safeParse({
      mode: 'bug_report',
      summary: 'Incomplete bug',
      ingest_items: [
        {
          project_slug: 'patchwork',
          external_ref_id: 'BUG-PW-43',
          title: 'Broken layout',
          description: 'Repro: open page. Expected: aligned. Actual: clipped.',
          severity: 'medium',
          metadata: {},
        },
      ],
    });
    expect(missingAgentPrompt.success).toBe(false);

    const missingStructuredSections = BugReportIngestItemSchema.safeParse({
      project_slug: 'patchwork',
      external_ref_id: 'BUG-PW-44',
      title: 'Broken layout',
      description: 'The button looks weird on mobile.',
      severity: 'low',
      metadata: { agent_prompt: 'Fix button layout.' },
    });
    expect(missingStructuredSections.success).toBe(false);

    const missingSeverity = BugReportIngestItemSchema.safeParse({
      project_slug: 'patchwork',
      external_ref_id: 'BUG-PW-45',
      title: 'Missing severity bug',
      description: 'Repro: open page. Expected: works. Actual: fails.',
      metadata: { agent_prompt: 'Investigate failure.' },
    });
    expect(missingSeverity.success).toBe(false);
  });

  it('validates attachments and rejects files over 5 MB or unsupported mime types', () => {
    const validPng = AssistantAttachmentSchema.safeParse({
      mimeType: 'image/png',
      base64Data: 'iVBORw0KGgo=',
      name: 'error.png',
    });
    expect(validPng.success).toBe(true);

    const badMime = AssistantAttachmentSchema.safeParse({
      mimeType: 'application/pdf',
      base64Data: 'JVBERi0x',
    });
    expect(badMime.success).toBe(false);

    const oversized = 'A'.repeat(Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 16);
    expect(estimateBase64Bytes(oversized)).toBeGreaterThan(MAX_ATTACHMENT_BYTES);
    expect(
      AssistantAttachmentSchema.safeParse({
        mimeType: 'image/webp',
        base64Data: oversized,
      }).success
    ).toBe(false);
  });

  it('validates chat request payload', () => {
    const valid = AssistantChatRequestSchema.safeParse({
      project_slug: 'portfolio',
      mode: 'plan',
      model_tier: 'fast',
      thinking_level: 'low',
      messages: [{ role: 'user', content: 'Summarize open work' }],
    });
    expect(valid.success).toBe(true);
  });
});

describe('buildAssistantSystemPrompt', () => {
  it('injects full project schema at the top for project scope implicit caching', () => {
    const prompt = buildAssistantSystemPrompt({
      scope: 'project',
      mode: 'groom',
      projectSlug: 'editorial-calendar',
      projectName: 'Editorial Calendar',
      projectSettings: {
        hierarchy: [{ type: 'issue', label: 'Issue', level: 0, allowed_parents: ['none'] }],
        statuses: [{ id: 'drafting', label: 'Drafting', color: '#38bdf8', order: 1 }],
        custom_fields: [{ key: 'word_count', type: 'number', label: 'Word Count' }],
        transition_guards: [{ id: 'g1', target_status: 'published', conditions: [] }],
        governance: { max_concurrent_drafts: 3 },
      },
    });

    expect(prompt.indexOf('STATIC PROJECT SCHEMA CONTEXT')).toBe(3);
    expect(prompt).toContain('editorial-calendar');
    expect(prompt).toContain('"word_count"');
    expect(prompt).toContain('"drafting"');
    expect(prompt).toContain('### transition_guards');
    expect(prompt).toContain('"max_concurrent_drafts": 3');
    // Must not hardcode unrelated software status strings when not in project settings
    expect(prompt).not.toContain('in_progress');
    expect(prompt).not.toContain('in_review');
    expect(prompt).not.toContain('story_points');
  });

  it('injects compact portfolioRegistry and mandates schema lookup in portfolio scope', () => {
    const prompt = buildAssistantSystemPrompt({
      scope: 'portfolio',
      mode: 'plan',
      portfolioRegistry: [
        {
          slug: 'cozy',
          name: 'Cozy Home',
          statuses: [{ id: 'queued', label: 'Queued' }],
          work_unit_field: 'hours',
          active_sprints: [{ name: 'Cycle 12', end_date: '2026-12-31' }],
          planned_sprints: [{ name: 'Cycle 13', start_date: '2027-01-01' }],
          open_item_count: 14,
        },
      ],
    });

    expect(prompt).toContain('PORTFOLIO REGISTRY SUMMARY');
    expect(prompt).toContain('slug: cozy');
    expect(prompt).toContain('Work Unit Field: `hours`');
    expect(prompt).toContain('Open Items: 14');
    expect(prompt).toContain('get_project_schema_and_sprints(project_slug)');
    expect(prompt).not.toContain('in_progress');
    expect(prompt).not.toContain('story_points');
  });
});

describe('assistantToolDeclarations', () => {
  it('declares all six required read-only + proposal tools', () => {
    const names = assistantToolDeclarations.map((t) => t.name);
    expect(names).toEqual([
      'list_portfolio_projects',
      'get_project_schema_and_sprints',
      'query_work_items',
      'get_item_detail',
      'get_velocity_and_health',
      'propose_tracker_actions',
    ]);
  });

  it('includes required query_work_items and propose_tracker_actions schema properties', () => {
    const queryTool = assistantToolDeclarations.find((t) => t.name === 'query_work_items');
    expect(queryTool?.parametersJsonSchema ?? queryTool?.parameters).toBeDefined();
    const queryProps = Object.keys(
      ((queryTool?.parameters?.properties ??
        (queryTool?.parametersJsonSchema as Record<string, any>)?.properties) as Record<string, unknown>) ?? {}
    );
    expect(queryProps).toEqual(
      expect.arrayContaining(['project_slug', 'project_slugs', 'status', 'sprint', 'search', 'limit'])
    );

    const proposeTool = assistantToolDeclarations.find((t) => t.name === 'propose_tracker_actions');
    const proposeProps = Object.keys(
      ((proposeTool?.parameters?.properties ??
        (proposeTool?.parametersJsonSchema as Record<string, any>)?.properties) as Record<string, unknown>) ?? {}
    );
    expect(proposeProps).toEqual(
      expect.arrayContaining([
        'summary',
        'mode',
        'ingest_items',
        'patch_items',
        'archive_items',
        'duplicate_pairs',
      ])
    );
  });
});
