import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { WorkItemModalHeader } from '@/components/modal/WorkItemModalHeader';
import { AssistantSettingsPanel } from '@/components/schema/AssistantSettingsPanel';
import { ProjectSettingsSchema } from '@/lib/project-settings-schema';
import type { ProjectSettings, WorkItem } from '@/types/tracker';

const BASE_SETTINGS: ProjectSettings = {
  schema_version: '1.0',
  hierarchy: [{ type: 'task', label: 'Task', level: 0, allowed_parents: ['none'] }],
  statuses: [{ id: 'open', label: 'Open', color: '#94a3b8', order: 1 }],
  custom_fields: [],
};

const BASE_ITEM: WorkItem = {
  id: 'uuid-123',
  tenant_id: 'tenant-1',
  project_id: 'proj-1',
  external_ref_id: 'TRK-42',
  item_type: 'story',
  status: 'open',
  title: 'Example story',
  order_index: 100,
  metadata: {},
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
};

describe('Assistant context triggers & schema config', () => {
  it('opens Assist with Gemini menu in WorkItemModalHeader and hydrates ref + scope', () => {
    const onAssist = vi.fn();

    render(
      <WorkItemModalHeader
        item={BASE_ITEM}
        itemType="story"
        levelColor={{ hex: '#38bdf8', badgeBg: '', badgeText: '', badgeBorder: '' }}
        isLocked={false}
        activeTab="details"
        onTabChange={vi.fn()}
        childCount={0}
        auditLogsCount={0}
        onClose={vi.fn()}
        onRequestDelete={vi.fn()}
        onAssistWithGemini={onAssist}
      />
    );

    fireEvent.click(screen.getByTestId('modal-assist-gemini-btn'));
    fireEvent.click(screen.getByTestId('assist-action-groom'));
    expect(onAssist).toHaveBeenLastCalledWith(
      expect.objectContaining({
        scope: 'project',
        mode: 'groom',
        itemRefId: 'TRK-42',
      })
    );

    fireEvent.click(screen.getByTestId('modal-assist-gemini-btn'));
    fireEvent.click(screen.getByTestId('assist-action-split'));
    expect(onAssist).toHaveBeenLastCalledWith(
      expect.objectContaining({
        scope: 'project',
        mode: 'groom',
        itemRefId: 'TRK-42',
      })
    );

    fireEvent.click(screen.getByTestId('modal-assist-gemini-btn'));
    fireEvent.click(screen.getByTestId('assist-action-duplicates'));
    expect(onAssist).toHaveBeenLastCalledWith(
      expect.objectContaining({
        scope: 'portfolio',
        mode: 'groom',
        itemRefId: 'TRK-42',
      })
    );
  });

  it('persists Project Assistant enable toggle and model selection into settings.assistant', () => {
    const onChange = vi.fn();
    render(<AssistantSettingsPanel settings={BASE_SETTINGS} onChange={onChange} />);

    fireEvent.change(screen.getByTestId('assistant-default-model-select'), {
      target: { value: 'gemini-3.5-flash-lite' },
    });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        assistant: { default_model: 'gemini-3.5-flash-lite' },
      })
    );

    fireEvent.click(screen.getByTestId('assistant-enabled-toggle'));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        assistant: { enabled: false },
      })
    );
  });

  it('validates settings.assistant in ProjectSettingsSchema', () => {
    expect(
      ProjectSettingsSchema.safeParse({
        ...BASE_SETTINGS,
        assistant: { enabled: true, default_model: 'gemini-4-hydrogen' },
      }).success
    ).toBe(true);

    expect(
      ProjectSettingsSchema.safeParse({
        ...BASE_SETTINGS,
        assistant: { enabled: true, default_model: 'invalid-legacy-model' },
      }).success
    ).toBe(false);
  });
});
