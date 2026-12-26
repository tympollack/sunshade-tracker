import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { AutomationsGalleryView } from '@/components/schema/AutomationsGalleryView';
import type { ProjectSettings } from '@/types/tracker';

vi.mock('@/app/actions/recipeActions', () => ({
  listRecipesAction: vi.fn(async () => ({ success: false, recipes: [], source: 'builtin_fallback' })),
  installRecipeAction: vi.fn(async () => ({ success: false })),
}));

const settingsWithInstalled: ProjectSettings = {
  schema_version: '1.0',
  hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
  statuses: [
    { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
    { id: 'in_review', label: 'In Review', color: '#f59e0b', order: 2 },
    { id: 'complete', label: 'Complete', color: '#22c55e', order: 3, is_completed: true },
  ],
  custom_fields: [],
  automations: [
    {
      id: 'rule_installed_github-pr-commit-guardrails_123',
      name: 'GitHub PR & Commit Guardrails',
      recipe_slug: 'github-pr-commit-guardrails',
      trigger: { event: 'github_pr_updated' },
      actions: [],
    },
  ],
};

describe('AutomationsGalleryView', () => {
  it('displays Installed badge for active recipes and filters by category and search query', () => {
    render(
      <AutomationsGalleryView
        settings={settingsWithInstalled}
        onSettingsUpdated={vi.fn()}
      />
    );

    expect(
      screen.getByTestId('recipe-installed-badge-github-pr-commit-guardrails')
    ).toBeInTheDocument();
    expect(
      screen.getByTestId('install-recipe-button-editorial-cadence-slotting')
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('gallery-category-observability'));
    expect(screen.getByTestId('recipe-card-sentry-anomaly-issue-reopener')).toBeInTheDocument();
    expect(
      screen.queryByTestId('recipe-card-editorial-cadence-slotting')
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('gallery-category-all'));
    fireEvent.change(screen.getByTestId('gallery-search-input'), {
      target: { value: 'editorial' },
    });
    expect(screen.getByTestId('recipe-card-editorial-cadence-slotting')).toBeInTheDocument();
    expect(
      screen.queryByTestId('recipe-card-sentry-anomaly-issue-reopener')
    ).not.toBeInTheDocument();
  });

  it('opens recipe detail drawer when clicking a recipe card', () => {
    render(
      <AutomationsGalleryView
        settings={settingsWithInstalled}
        onSettingsUpdated={vi.fn()}
      />
    );

    fireEvent.click(screen.getByText('Editorial Cadence Slotting'));
    expect(screen.getByTestId('recipe-detail-drawer')).toBeInTheDocument();
    expect(screen.getByText('Execution Flow Preview')).toBeInTheDocument();
  });

  it('does not mark shorter slugs installed when a variant recipe id starts with the same prefix', () => {
    const variantSettings: ProjectSettings = {
      ...settingsWithInstalled,
      automations: [
        {
          id: 'rule_installed_editorial-cadence-slotting-v2_1700000000',
          name: 'Editorial Cadence Slotting V2',
          trigger: { event: 'status_transition' },
          actions: [],
        },
      ],
    };

    render(
      <AutomationsGalleryView
        settings={variantSettings}
        onSettingsUpdated={vi.fn()}
      />
    );

    expect(
      screen.getByTestId('install-recipe-button-editorial-cadence-slotting')
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId('recipe-installed-badge-editorial-cadence-slotting')
    ).not.toBeInTheDocument();
  });
});
