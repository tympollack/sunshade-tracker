import { describe, it, expect, vi } from 'vitest';
import { evaluateAutomationsDryRun } from '@/lib/automation/dryRunSimulator';
import type { ProjectSettings } from '@/types/tracker';

const sampleSchema: ProjectSettings = {
  schema_version: '1.0',
  hierarchy: [
    { type: 'story', label: 'Story', level: 1, allowed_parents: [] },
    { type: 'task', label: 'Task', level: 2, allowed_parents: ['story'] },
  ],
  statuses: [
    { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
    { id: 'in_review', label: 'In Review', color: '#f59e0b', order: 2 },
    { id: 'scheduled', label: 'Scheduled', color: '#38bdf8', order: 3 },
  ],
  custom_fields: ['pr_url', 'scheduled_publish_at'],
  transition_guards: [
    {
      id: 'guard-pr-url',
      name: 'Require PR URL for Review',
      target_status: 'in_review',
      conditions: [
        {
          field: 'metadata.pr_url',
          operator: '$is_not_null',
          message: 'PR URL is required before moving to In Review.',
        },
      ],
    },
  ],
  templates: {
    qa_checklist: [
      {
        external_ref_id: 'QA',
        title: 'QA verify {{title}}',
        item_type: 'task',
        status: 'not_started',
      },
    ],
  },
  automations: [
    {
      id: 'rule-cadence',
      name: 'Schedule Publish Slot',
      enabled: true,
      trigger: { event: 'status_transition', status: 'scheduled' },
      actions: [
        {
          type: 'calculate_calendar_slot',
          cadence_days: 7,
          weekday: 'Monday',
          utc_time: '14:00',
        },
      ],
    },
    {
      id: 'rule-template',
      name: 'Expand QA Checklist',
      enabled: true,
      trigger: { event: 'status_transition', status: 'in_review' },
      conditions: [{ field: 'metadata.priority', operator: '$eq', value: 'High' }],
      actions: [
        { type: 'expand_children_template', template_id: 'qa_checklist' },
        { type: 'patch_metadata', metadata: { qa_ready: true } },
        { type: 'dispatch_webhook', url: 'https://example.com/hook' },
      ],
    },
    {
      id: 'rule-created-only',
      name: 'On Create Only',
      enabled: true,
      trigger: { event: 'item_created' },
      actions: [{ type: 'patch_metadata', metadata: { ingested: true } }],
    },
  ],
};

describe('evaluateAutomationsDryRun', () => {
  it('evaluates transition guards and flags rejection violations without mutating or fetching', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = evaluateAutomationsDryRun(sampleSchema, {
      eventType: 'status_transition',
      fromStatus: 'not_started',
      toStatus: 'in_review',
      itemType: 'story',
      title: 'Test Feature',
      externalRefId: 'STORY-1',
      metadata: { priority: 'High' },
    });

    expect(result.guardsAllowed).toBe(false);
    expect(result.guardChecks[0].violations).toEqual([
      'PR URL is required before moving to In Review.',
    ]);
    expect(result.matchedCount).toBe(1);
    expect(result.skippedCount).toBe(2);
    expect(result.ruleResults.find((r) => r.ruleId === 'rule-template')?.status).toBe('matched');
    expect(result.ruleResults.find((r) => r.ruleId === 'rule-cadence')?.status).toBe('skipped');
    expect(result.ruleResults.find((r) => r.ruleId === 'rule-created-only')?.status).toBe('skipped');
    expect(result.metadataDiff).toEqual([
      { key: 'qa_ready', kind: 'added', before: undefined, after: true },
    ]);
    expect(result.createdItemsPreview).toHaveLength(1);
    expect(result.createdItemsPreview[0].external_ref_id).toBe('STORY-1-QA');
    expect(result.webhooksPreview).toHaveLength(1);
    expect(result.webhooksPreview[0].dryRunNote).toContain('Not dispatched');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('computes concrete cadence slotting metadata diff in memory', () => {
    const result = evaluateAutomationsDryRun(sampleSchema, {
      eventType: 'status_transition',
      fromStatus: 'in_review',
      toStatus: 'scheduled',
      metadata: {},
      now: new Date('2027-04-06T12:00:00Z'),
    });

    expect(result.guardsAllowed).toBe(true);
    expect(result.matchedCount).toBe(1);
    expect(result.finalMetadata.scheduled_publish_at).toBe('2027-04-12T14:00:00.000Z');
    expect(result.metadataDiff.some((d) => d.key === 'scheduled_publish_at' && d.kind === 'added')).toBe(
      true
    );
  });

  it('passes guard check when required metadata is present', () => {
    const result = evaluateAutomationsDryRun(sampleSchema, {
      eventType: 'status_transition',
      fromStatus: 'not_started',
      toStatus: 'in_review',
      metadata: { pr_url: 'https://github.com/org/repo/pull/1', priority: 'Low' },
    });

    expect(result.guardsAllowed).toBe(true);
    expect(result.guardChecks[0].passed).toBe(true);
    // Low priority skips rule-template condition
    expect(result.ruleResults.find((r) => r.ruleId === 'rule-template')?.status).toBe('skipped');
  });

  it('rejects null, non-object, or array schema drafts', () => {
    expect(() => evaluateAutomationsDryRun(null as any, { eventType: 'item_created' })).toThrow();
    expect(() => evaluateAutomationsDryRun([] as any, { eventType: 'item_created' })).toThrow();
    expect(() => evaluateAutomationsDryRun('bad' as any, { eventType: 'item_created' })).toThrow();
  });

  it('does not treat empty-string trigger fields as wildcards', () => {
    const emptyTriggerSchema: ProjectSettings = {
      ...sampleSchema,
      automations: [
        {
          id: 'rule-empty-status',
          name: 'Empty status trigger',
          enabled: true,
          trigger: { event: 'status_transition', status: '' },
          actions: [{ type: 'patch_metadata', metadata: { hit: true } }],
        },
      ],
    };

    const result = evaluateAutomationsDryRun(emptyTriggerSchema, {
      eventType: 'status_transition',
      fromStatus: 'not_started',
      toStatus: 'in_review',
      metadata: {},
    });

    expect(result.matchedCount).toBe(0);
    expect(result.ruleResults[0].status).toBe('skipped');
  });

  it('keeps evaluationContext immutable across rules and patch fields', () => {
    const chainedSchema: ProjectSettings = {
      ...sampleSchema,
      automations: [
        {
          id: 'rule-a',
          name: 'Write ready flag',
          enabled: true,
          trigger: { event: 'status_transition', status: 'in_review' },
          actions: [
            {
              type: 'patch_metadata',
              metadata: {
                ready: true,
                copied_ready: '{{metadata.ready}}',
              },
            },
          ],
        },
        {
          id: 'rule-b',
          name: 'Requires ready flag',
          enabled: true,
          trigger: { event: 'status_transition', status: 'in_review' },
          conditions: [{ field: 'metadata.ready', operator: '$eq', value: true }],
          actions: [{ type: 'dispatch_webhook', url: 'https://example.com/ready' }],
        },
      ],
    };

    const result = evaluateAutomationsDryRun(chainedSchema, {
      eventType: 'status_transition',
      fromStatus: 'not_started',
      toStatus: 'in_review',
      metadata: {},
    });

    expect(result.ruleResults.find((r) => r.ruleId === 'rule-a')?.status).toBe('matched');
    expect(result.ruleResults.find((r) => r.ruleId === 'rule-b')?.status).toBe('skipped');
    expect(result.finalMetadata.ready).toBe(true);
    expect(result.finalMetadata.copied_ready).toBe('');
    expect(result.webhooksPreview).toHaveLength(0);
  });

  it('skips disallowed template child types based on hierarchy allowed_parents', () => {
    const result = evaluateAutomationsDryRun(sampleSchema, {
      eventType: 'status_transition',
      fromStatus: 'not_started',
      toStatus: 'in_review',
      itemType: 'task',
      externalRefId: 'TASK-9',
      metadata: { priority: 'High' },
    });

    expect(result.createdItemsPreview).toHaveLength(0);
    const tmplRule = result.ruleResults.find((r) => r.ruleId === 'rule-template');
    expect(tmplRule?.actionPreviews[0].summary).toContain('0 eligible child items');
    expect(tmplRule?.actionPreviews[0].summary).toContain('1 skipped by hierarchy');
  });
});
