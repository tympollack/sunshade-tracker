import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { RecipeInstallWizardModal } from '@/components/schema/RecipeInstallWizardModal';
import { DEFAULT_AUTOMATION_RECIPES } from '@/lib/seeds/automationRecipesCatalog';
import type { ProjectSettings } from '@/types/tracker';

import { installRecipeAction } from '@/app/actions/recipeActions';

vi.mock('@/app/actions/recipeActions', () => ({
  installRecipeAction: vi.fn(async () => ({ success: false, error: 'Server refused install' })),
}));

const projectSettings: ProjectSettings = {
  schema_version: '1.0',
  hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
  statuses: [
    { id: 'draft', label: 'Draft', color: '#94a3b8', order: 1 },
    { id: 'scheduled', label: 'Scheduled', color: '#38bdf8', order: 2 },
  ],
  custom_fields: ['existing_meta'],
  automations: [],
};

describe('RecipeInstallWizardModal', () => {
  it('introspects project statuses and metadata fields and supports Create new field', async () => {
    const onInstalled = vi.fn();
    const onClose = vi.fn();
    const editorialRecipe = DEFAULT_AUTOMATION_RECIPES[0];

    render(
      <RecipeInstallWizardModal
        isOpen={true}
        recipe={editorialRecipe}
        projectSettings={projectSettings}
        onClose={onClose}
        onInstalled={onInstalled}
      />
    );

    const statusSelect = screen.getByTestId('recipe-param-select-trigger_status');
    expect(statusSelect).toHaveTextContent('Scheduled (scheduled)');
    fireEvent.change(statusSelect, { target: { value: 'scheduled' } });

    const fieldSelect = screen.getByTestId('recipe-param-select-slot_field');
    expect(fieldSelect).toHaveTextContent('existing_meta');
    expect(fieldSelect).toHaveTextContent('+ Create new field...');
    fireEvent.change(fieldSelect, { target: { value: '__create_new_field__' } });

    const newFieldInput = screen.getByTestId('recipe-param-new-field-slot_field');
    fireEvent.change(newFieldInput, { target: { value: 'custom_publish_at' } });

    fireEvent.click(screen.getByTestId('recipe-wizard-submit-button'));
    await waitFor(() => {
      expect(onInstalled).toHaveBeenCalled();
    });

    const [updatedSettings, installedRecipe, addedFields] = onInstalled.mock.calls[0];
    expect(installedRecipe.slug).toBe('editorial-cadence-slotting');
    expect(addedFields).toContain('custom_publish_at');
    expect(updatedSettings.automations).toHaveLength(1);
    expect(updatedSettings.automations[0].trigger.status).toBe('scheduled');
  });

  it('validates required inputs before submitting', () => {
    const onInstalled = vi.fn();
    const digestRecipe = DEFAULT_AUTOMATION_RECIPES[2]; // webhook_url has no default

    render(
      <RecipeInstallWizardModal
        isOpen={true}
        recipe={digestRecipe}
        projectSettings={projectSettings}
        onClose={vi.fn()}
        onInstalled={onInstalled}
      />
    );

    fireEvent.click(screen.getByTestId('recipe-wizard-submit-button'));
    expect(screen.getByTestId('recipe-wizard-error')).toBeInTheDocument();
    expect(onInstalled).not.toHaveBeenCalled();
  });

  it('surfaces server install error for project slugs instead of silently falling back to draft', async () => {
    const onInstalled = vi.fn();
    render(
      <RecipeInstallWizardModal
        isOpen={true}
        recipe={DEFAULT_AUTOMATION_RECIPES[0]}
        projectSettings={projectSettings}
        tenantSlug="sunshade"
        projectId="editorial"
        onClose={vi.fn()}
        onInstalled={onInstalled}
      />
    );

    fireEvent.click(screen.getByTestId('recipe-wizard-submit-button'));
    await waitFor(() => {
      expect(installRecipeAction).toHaveBeenCalledWith(
        expect.objectContaining({ tenantSlug: 'sunshade', projectId: 'editorial' })
      );
      expect(screen.getByTestId('recipe-wizard-error')).toHaveTextContent(
        'Server refused install'
      );
    });
    expect(onInstalled).not.toHaveBeenCalled();
  });

  it('renders a boolean select control for boolean parameters', async () => {
    const onInstalled = vi.fn();
    render(
      <RecipeInstallWizardModal
        isOpen={true}
        recipe={{
          slug: 'bool-wiz',
          name: 'Bool Wizard',
          category: 'governance',
          description: 'Tests bool select',
          version: '1.0.0',
          parameters: [
            { key: 'suppress', label: 'Suppress', type: 'boolean', default: true, required: true },
          ],
          required_custom_fields: [],
          rule_template: {
            trigger: { event: 'item_updated' },
            conditions: [{ field: 'metadata.suppress', operator: '$ne', value: '{{parameters.suppress}}' as any }],
            actions: [],
          },
        }}
        projectSettings={projectSettings}
        onClose={vi.fn()}
        onInstalled={onInstalled}
      />
    );

    const select = screen.getByTestId('recipe-param-select-suppress');
    expect(select).toHaveValue('true');
    fireEvent.change(select, { target: { value: 'false' } });
    fireEvent.click(screen.getByTestId('recipe-wizard-submit-button'));
    await waitFor(() => {
      expect(onInstalled).toHaveBeenCalled();
    });
    const [nextSettings] = onInstalled.mock.calls[0];
    expect(nextSettings.automations[0].conditions[0].value).toBe(false);
  });
});
