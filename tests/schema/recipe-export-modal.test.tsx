import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { RecipeExportModal } from '@/components/schema/RecipeExportModal';
import type { AutomationRule } from '@/types/tracker';

const mockPublish = vi.fn(async () => ({
  success: true,
  recipe: { id: 'r-1', slug: 'weekly-sync', name: 'Weekly Sync' },
}));

vi.mock('@/app/actions/recipeActions', () => ({
  publishRecipeAction: (...args: any[]) => mockPublish(...(args as [])),
}));

const rule: AutomationRule = {
  id: 'r-1',
  name: 'Weekly Sync',
  enabled: true,
  trigger: { event: 'status_transition', status: 'in_review' },
  actions: [{ type: 'dispatch_webhook', url: 'https://example.com/hook' }],
};

describe('RecipeExportModal', () => {
  it('publishes parameterized manifest to organization gallery scoped to tenantSlug', async () => {
    render(
      <RecipeExportModal
        isOpen={true}
        rule={rule}
        tenantSlug="pym-energy"
        onClose={vi.fn()}
      />
    );

    expect(screen.getByTestId('recipe-export-modal')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('export-recipe-name-input'), {
      target: { value: 'Org Webhook Sync' },
    });
    fireEvent.click(screen.getByTestId('export-publish-gallery-button'));

    await waitFor(() => {
      expect(mockPublish).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantSlug: 'pym-energy',
          recipe: expect.objectContaining({
            slug: 'org-webhook-sync',
            name: 'Org Webhook Sync',
          }),
        })
      );
    });

    expect(screen.getByTestId('recipe-export-status')).toHaveTextContent(
      'Published "Org Webhook Sync"'
    );
  });
});
