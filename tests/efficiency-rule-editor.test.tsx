import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { EfficiencyRuleEditor } from '@/components/settings/EfficiencyRuleEditor';
import type { EfficiencyStatementConfig } from '@/lib/services/valueLedgerService';

describe('EfficiencyRuleEditor', () => {
  const baseConfig: EfficiencyStatementConfig = {
    inherit_workspace_defaults: true,
    baseline_hourly_rate: 100,
    currency_symbol: '$',
    work_unit_field: 'story_points',
    default_hours_per_unit: 2,
    platform_subscription_fee: 0,
    categories: [
      {
        id: 'cat-1',
        label: 'Ad Removals',
        hours_per_item: 2,
        match: { item_types: ['task'], statuses: ['complete'] },
      },
    ],
  };

  it('recalculates live preview immediately when hours_per_item or hourly rate changes', () => {
    render(
      <EfficiencyRuleEditor
        scope="project"
        initialConfig={baseConfig}
        availableStatuses={[{ id: 'complete', label: 'Complete' }]}
        availableItemTypes={[{ type: 'task', label: 'Task' }]}
        previewItems={[
          { item_type: 'task', status: 'complete', metadata: { story_points: 3 } },
          { item_type: 'task', status: 'complete', metadata: { story_points: 2 } },
        ]}
        onSave={vi.fn(async () => ({ success: true }))}
      />
    );

    // 2 items * 2 hrs = 4.00 hrs * $100 = $400.00
    expect(screen.getByTestId('preview-total-hours').textContent).toContain('4.00');
    expect(screen.getByTestId('preview-gross-value').textContent).toContain('400.00');

    // Change hours per item to 3.5 -> 7.00 hrs * $100 = $700.00
    fireEvent.change(screen.getByTestId('category-hours-0'), { target: { value: '3.5' } });
    expect(screen.getByTestId('preview-total-hours').textContent).toContain('7.00');
    expect(screen.getByTestId('preview-gross-value').textContent).toContain('700.00');

    // Change hourly rate to 150 -> 7.00 hrs * $150 = $1,050.00
    fireEvent.change(screen.getByTestId('baseline-hourly-rate-input'), { target: { value: '150' } });
    expect(screen.getByTestId('preview-gross-value').textContent).toContain('1,050.00');
  });

  it('toggles workspace inheritance and persists strictly typed config', async () => {
    const onSave = vi.fn(async () => ({ success: true }));
    render(
      <EfficiencyRuleEditor
        scope="project"
        initialConfig={baseConfig}
        onSave={onSave}
      />
    );

    const toggle = screen.getByTestId('inherit-workspace-defaults-toggle');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(screen.getByTestId('save-efficiency-config-btn'));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
    });
    const saved = (onSave.mock.calls as any[][])[0][0] as EfficiencyStatementConfig;
    expect(saved.inherit_workspace_defaults).toBe(false);
    expect(saved.baseline_hourly_rate).toBe(100);
    expect(saved.categories[0].label).toBe('Ad Removals');
  });

  it('adds and removes category rules cleanly', () => {
    render(
      <EfficiencyRuleEditor
        scope="workspace"
        initialConfig={{ ...baseConfig, categories: [] }}
        onSave={vi.fn(async () => ({ success: true }))}
      />
    );

    expect(screen.getByText('No custom categories configured.')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('add-category-btn'));
    expect(screen.getByTestId('efficiency-category-row-0')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('remove-category-0'));
    expect(screen.getByText('No custom categories configured.')).toBeInTheDocument();
  });

  it('preserves trailing comma separators in workspace filter text inputs', () => {
    render(
      <EfficiencyRuleEditor
        scope="workspace"
        initialConfig={baseConfig}
        onSave={vi.fn(async () => ({ success: true }))}
      />
    );

    const statusInput = screen.getByTestId('category-statuses-input-0') as HTMLInputElement;
    fireEvent.change(statusInput, { target: { value: 'complete, ' } });
    expect(statusInput.value).toBe('complete, ');

    const typeInput = screen.getByTestId('category-item-types-input-0') as HTMLInputElement;
    fireEvent.change(typeInput, { target: { value: 'task, ' } });
    expect(typeInput.value).toBe('task, ');
  });
});
