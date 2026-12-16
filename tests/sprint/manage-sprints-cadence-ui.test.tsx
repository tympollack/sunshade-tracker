import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ManageSprintsModal } from '@/components/ManageSprintsModal';
import { ProjectSchemaEditor } from '@/components/schema/ProjectSchemaEditor';
import { ProjectSettings, SprintDefinition } from '@/types/tracker';

describe('FEAT-TRK-SMART-SPRINT-CADENCE-DATES: Cadence Presets & Schema UI', () => {
  const existingSprints: SprintDefinition[] = [
    {
      id: 's1',
      name: 'Sprint 2026-Q4',
      start_date: '2026-10-01',
      end_date: '2026-12-31',
      status: 'active',
      is_current: true,
    },
  ];

  it('pre-populates start_date, project default cadence, end_date, and sequential name on + New Sprint', () => {
    render(
      <ManageSprintsModal
        isOpen={true}
        onClose={vi.fn()}
        sprints={existingSprints}
        onSaveSprints={vi.fn().mockResolvedValue(undefined)}
        defaultSprintCadence="quarter"
      />
    );

    fireEvent.click(screen.getByTestId('create-new-sprint-btn'));

    expect((screen.getByTestId('sprint-form-name-input') as HTMLInputElement).value).toBe(
      'Sprint 2027-Q1'
    );
    expect((screen.getByTestId('sprint-form-start-date-input') as HTMLInputElement).value).toBe(
      '2027-01-01'
    );
    expect((screen.getByTestId('sprint-form-end-date-input') as HTMLInputElement).value).toBe(
      '2027-03-31'
    );
    expect(screen.getByTestId('sprint-cadence-preset-quarter')).toHaveAttribute(
      'aria-pressed',
      'true'
    );
  });

  it('recalculates end_date immediately when clicking 1W / 2W / Month / Quarter presets or changing start_date', () => {
    render(
      <ManageSprintsModal
        isOpen={true}
        onClose={vi.fn()}
        sprints={existingSprints}
        onSaveSprints={vi.fn().mockResolvedValue(undefined)}
        defaultSprintCadence="2_weeks"
      />
    );

    fireEvent.click(screen.getByTestId('create-new-sprint-btn'));

    // Default 2 Weeks from 2027-01-01 -> 2027-01-14
    const startInput = screen.getByTestId('sprint-form-start-date-input') as HTMLInputElement;
    const endInput = screen.getByTestId('sprint-form-end-date-input') as HTMLInputElement;
    expect(startInput.value).toBe('2027-01-01');
    expect(endInput.value).toBe('2027-01-14');

    // Click 1 Week -> 2027-01-07
    fireEvent.click(screen.getByTestId('sprint-cadence-preset-1_week'));
    expect(endInput.value).toBe('2027-01-07');

    // Click Month -> 2027-01-31
    fireEvent.click(screen.getByTestId('sprint-cadence-preset-month'));
    expect(endInput.value).toBe('2027-01-31');

    // Click Quarter -> 2027-03-31
    fireEvent.click(screen.getByTestId('sprint-cadence-preset-quarter'));
    expect(endInput.value).toBe('2027-03-31');

    // Change start_date to 2027-04-01 while Quarter is active -> 2027-06-30
    fireEvent.change(startInput, { target: { value: '2027-04-01' } });
    expect(endInput.value).toBe('2027-06-30');

    // Manually edit end_date -> switches pill highlight to Custom
    fireEvent.change(endInput, { target: { value: '2027-05-15' } });
    expect(endInput.value).toBe('2027-05-15');
    expect(screen.getByTestId('sprint-cadence-preset-custom')).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(screen.getByTestId('sprint-cadence-preset-quarter')).toHaveAttribute(
      'aria-pressed',
      'false'
    );
  });

  it('renders Default Sprint Cadence dropdown in ProjectSchemaEditor and updates settings', () => {
    const baseSettings: ProjectSettings = {
      schema_version: '1.0',
      hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
      statuses: [{ id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 }],
      custom_fields: [],
    };
    const onChange = vi.fn();

    render(<ProjectSchemaEditor settings={baseSettings} onChange={onChange} />);

    const select = screen.getByTestId('default-sprint-cadence-select') as HTMLSelectElement;
    expect(select.value).toBe('');

    fireEvent.change(select, { target: { value: 'quarter' } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        default_sprint_cadence: 'quarter',
        sprint_settings: expect.objectContaining({
          default_sprint_cadence: 'quarter',
        }),
      })
    );
  });
});
