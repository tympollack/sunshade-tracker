import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ReleaseNotesConfigPanel } from '@/components/schema/ReleaseNotesConfigPanel';
import { lintProjectSettings } from '@/lib/project-settings-schema';
import type { ProjectSettings, WorkItem } from '@/types/tracker';

const baseSettings: ProjectSettings = {
  schema_version: '1.0',
  hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
  statuses: [
    { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 1 },
    { id: 'staged', label: 'Staged', color: '#a855f7', order: 2 },
    { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
  ],
  custom_fields: [],
};

const activeItems: WorkItem[] = [
  {
    id: 'w-1',
    tenant_id: 't-1',
    project_id: 'p-1',
    item_type: 'story',
    status: 'complete',
    title: 'Added weekly digest preview drawer',
    order_index: 1000,
    metadata: { completed_at: new Date().toISOString() },
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  },
];

describe('ReleaseNotesConfigPanel', () => {
  it('renders dynamic status checkboxes, toggles enable, and shows weekly schedule picker', () => {
    const onChange = vi.fn();
    render(
      <ReleaseNotesConfigPanel
        settings={baseSettings}
        onChange={onChange}
        activeItems={activeItems}
      />
    );

    expect(screen.getByTestId('rn-status-checkbox-staged')).toHaveTextContent('Staged');
    expect(screen.getByTestId('rn-status-checkbox-complete')).toHaveTextContent('Complete');
    expect(screen.getByTestId('release-notes-weekly-schedule')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('release-notes-enabled-toggle'));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        release_notes_config: expect.objectContaining({ enabled: true }),
      })
    );
  });

  it('opens Preview Digest drawer with generated markdown', async () => {
    render(
      <ReleaseNotesConfigPanel
        settings={baseSettings}
        onChange={vi.fn()}
        activeItems={activeItems}
      />
    );

    fireEvent.click(screen.getByTestId('preview-release-digest-button'));
    await waitFor(() => {
      expect(screen.getByTestId('release-notes-preview-drawer')).toBeInTheDocument();
    });
    expect(screen.getByTestId('release-notes-preview-markdown')).toHaveTextContent(
      'Added weekly digest preview drawer.'
    );
  });

  it('preserves branch, commit_message, and extra destinations when editing GitHub path', () => {
    const onChange = vi.fn();
    const settingsWithDests: ProjectSettings = {
      ...baseSettings,
      release_notes_config: {
        enabled: true,
        cadence: 'weekly',
        tracked_statuses: ['complete'],
        categories: ['New Capabilities'],
        tone: 'peplink_plain',
        destinations: [
          {
            type: 'github_commit',
            file_path: 'docs/old.md',
            branch: 'release-docs',
            commit_message: 'docs: custom msg',
          },
          {
            type: 'github_commit',
            file_path: 'docs/secondary.md',
            branch: 'main',
          },
        ],
      },
    };

    render(
      <ReleaseNotesConfigPanel
        settings={settingsWithDests}
        onChange={onChange}
        activeItems={activeItems}
      />
    );

    const ghInput = screen.getByDisplayValue('docs/old.md');
    fireEvent.change(ghInput, { target: { value: 'docs/new.md' } });

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        release_notes_config: expect.objectContaining({
          destinations: [
            {
              type: 'github_commit',
              file_path: 'docs/new.md',
              branch: 'release-docs',
              commit_message: 'docs: custom msg',
            },
            {
              type: 'github_commit',
              file_path: 'docs/secondary.md',
              branch: 'main',
            },
          ],
        }),
      })
    );
  });

  it('preserves last_dispatched_period and last_dispatched_at when editing config', () => {
    const onChange = vi.fn();
    const settingsWithDispatch: ProjectSettings = {
      ...baseSettings,
      release_notes_config: {
        enabled: true,
        cadence: 'sprint_close',
        tracked_statuses: ['complete'],
        categories: ['New Capabilities'],
        tone: 'peplink_plain',
        destinations: [],
        last_dispatched_period: 'sprint:sprint-99',
        last_dispatched_at: '2026-12-25T17:00:00Z',
        last_dispatched_window_end: '2026-12-25T12:00:00.000Z',
      },
    };

    render(
      <ReleaseNotesConfigPanel
        settings={settingsWithDispatch}
        onChange={onChange}
        activeItems={activeItems}
      />
    );

    fireEvent.change(screen.getByTestId('release-notes-tone-select'), {
      target: { value: 'executive_value' },
    });

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        release_notes_config: expect.objectContaining({
          tone: 'executive_value',
          last_dispatched_period: 'sprint:sprint-99',
          last_dispatched_at: '2026-12-25T17:00:00Z',
          last_dispatched_window_end: '2026-12-25T12:00:00.000Z',
        }),
      })
    );
  });

  it('lintProjectSettings rejects unknown release_notes_config.tracked_statuses IDs', () => {
    const res = lintProjectSettings({
      ...baseSettings,
      release_notes_config: {
        enabled: true,
        tracked_statuses: ['complete', 'nonexistent_status'],
      },
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.path.includes('release_notes_config.tracked_statuses'))).toBe(
      true
    );
  });
});
