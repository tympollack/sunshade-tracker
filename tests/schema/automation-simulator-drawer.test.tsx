import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { AutomationSimulatorDrawer } from '@/components/schema/AutomationSimulatorDrawer';
import type { ProjectSettings } from '@/types/tracker';

const schemaDraft: ProjectSettings = {
  schema_version: '1.0',
  hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
  statuses: [
    { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
    { id: 'in_review', label: 'In Review', color: '#f59e0b', order: 2 },
  ],
  custom_fields: ['pr_url'],
  transition_guards: [
    {
      id: 'guard-pr',
      name: 'PR URL Required',
      target_status: 'in_review',
      conditions: [
        { field: 'metadata.pr_url', operator: '$is_not_null', message: 'Missing Pull Request URL' },
      ],
    },
  ],
  automations: [
    {
      id: 'rule-match',
      name: 'Stamp Review Timestamp',
      enabled: true,
      trigger: { event: 'status_transition', status: 'in_review' },
      actions: [
        { type: 'patch_metadata', metadata: { review_started: 'yes' } },
      ],
    },
    {
      id: 'rule-skip',
      name: 'Only On Create',
      enabled: true,
      trigger: { event: 'item_created' },
      actions: [],
    },
  ],
};

describe('AutomationSimulatorDrawer', () => {
  it('renders matched and skipped rules, guardrail rejection, and metadata diff', () => {
    const onClose = vi.fn();
    render(
      <AutomationSimulatorDrawer isOpen={true} onClose={onClose} schemaDraft={schemaDraft} />
    );

    expect(screen.getByTestId('automation-simulator-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('simulator-guard-guard-pr')).toHaveTextContent(
      'Missing Pull Request URL'
    );
    expect(screen.getByTestId('simulator-rule-rule-match')).toHaveAttribute('data-status', 'matched');
    expect(screen.getByTestId('simulator-rule-rule-skip')).toHaveAttribute('data-status', 'skipped');
    expect(screen.getByTestId('simulator-metadata-diff')).toHaveTextContent('+ review_started: yes');
  });

  it('re-evaluates guard checks when valid metadata JSON is supplied and reports invalid JSON', () => {
    render(
      <AutomationSimulatorDrawer isOpen={true} onClose={vi.fn()} schemaDraft={schemaDraft} />
    );

    const textarea = screen.getByTestId('simulator-metadata-input');
    fireEvent.change(textarea, { target: { value: '{bad json' } });
    fireEvent.click(screen.getByTestId('simulator-run-button'));
    expect(screen.getByTestId('simulator-json-error')).toBeInTheDocument();

    fireEvent.change(textarea, {
      target: { value: JSON.stringify({ pr_url: 'https://github.com/org/repo/pull/7' }) },
    });
    fireEvent.click(screen.getByTestId('simulator-run-button'));
    expect(screen.queryByTestId('simulator-json-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('simulator-guard-guard-pr')).not.toHaveTextContent(
      'Missing Pull Request URL'
    );
  });

  it('shows an error instead of crashing when schemaDraft is null or non-object', () => {
    render(
      <AutomationSimulatorDrawer isOpen={true} onClose={vi.fn()} schemaDraft={null as any} />
    );

    expect(screen.getByTestId('automation-simulator-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('simulator-json-error')).toHaveTextContent(
      /valid JSON object/i
    );
  });
});
