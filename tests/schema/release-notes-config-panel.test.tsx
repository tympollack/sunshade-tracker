import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ReleaseNotesConfigPanel } from '@/components/schema/ReleaseNotesConfigPanel';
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
});
