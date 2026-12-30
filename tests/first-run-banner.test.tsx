import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { FirstRunBanner } from '@/components/onboarding/FirstRunBanner';

describe('FirstRunBanner', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it('renders all 4 steps and progress indicator when workItemCount <= 5 and onboarding is incomplete', () => {
    render(
      <FirstRunBanner
        tenantSlug="acme"
        projectSlug="erp-bridge"
        workItemCount={4}
        onboardingStatus="blueprint_generated"
        discoveryEpicRef="EPIC-DISCOVERY-ACME"
      />
    );

    expect(screen.getByTestId('first-run-onboarding-banner')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-progress-label')).toHaveTextContent('0 of 4 completed');
    expect(screen.getByText('Review Discovery Blueprint')).toBeInTheDocument();
    expect(screen.getByText('Configure Project Schema & GitHub Repo')).toBeInTheDocument();
    expect(screen.getByText('Connect Automated Ingestion')).toBeInTheDocument();
    expect(screen.getByText('View Reclaimed Hours Statement')).toBeInTheDocument();

    expect(screen.getByTestId('onboarding-step-blueprint-action')).toHaveAttribute(
      'href',
      '/acme/erp-bridge?item=EPIC-DISCOVERY-ACME'
    );
    expect(screen.getByTestId('onboarding-step-schema-action')).toHaveAttribute(
      'href',
      '/acme/erp-bridge?tab=schema'
    );
    expect(screen.getByTestId('onboarding-step-docs-action')).toHaveAttribute('href', '/docs');
    expect(screen.getByTestId('onboarding-step-efficiency-action')).toHaveAttribute(
      'href',
      '/acme/settings/efficiency'
    );
    expect(
      screen.getByText('npm run cli -- task:next --tenant acme --project erp-bridge')
    ).toBeInTheDocument();
  });

  it('omits the blueprint step on manual projects without a blueprint and tracks progress out of 3', () => {
    render(
      <FirstRunBanner
        tenantSlug="acme"
        projectSlug="manual-project"
        workItemCount={0}
        onboardingStatus="discovery_pending"
      />
    );

    expect(screen.queryByTestId('onboarding-step-review_blueprint')).not.toBeInTheDocument();
    expect(screen.getByTestId('onboarding-progress-label')).toHaveTextContent('0 of 3 completed');
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuemax', '3');

    fireEvent.click(screen.getByTestId('onboarding-toggle-configure_schema'));
    expect(screen.getByTestId('onboarding-progress-label')).toHaveTextContent('1 of 3 completed');
  });

  it('stays hidden when workItemCount > 5 or onboardingStatus is completed', () => {
    const { rerender } = render(
      <FirstRunBanner
        tenantSlug="acme"
        projectSlug="erp-bridge"
        workItemCount={6}
        onboardingStatus="blueprint_generated"
      />
    );
    expect(screen.queryByTestId('first-run-onboarding-banner')).not.toBeInTheDocument();

    rerender(
      <FirstRunBanner
        tenantSlug="acme"
        projectSlug="erp-bridge"
        workItemCount={3}
        onboardingStatus="completed"
      />
    );
    expect(screen.queryByTestId('first-run-onboarding-banner')).not.toBeInTheDocument();
  });

  it('toggles step completion and persists state to localStorage', () => {
    const { unmount } = render(
      <FirstRunBanner
        tenantSlug="acme"
        projectSlug="erp-bridge"
        workItemCount={4}
        onboardingStatus="blueprint_generated"
        discoveryEpicRef="EPIC-DISCOVERY-ACME"
      />
    );

    fireEvent.click(screen.getByTestId('onboarding-toggle-review_blueprint'));
    expect(screen.getByTestId('onboarding-progress-label')).toHaveTextContent('1 of 4 completed');
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '1');

    unmount();

    render(
      <FirstRunBanner
        tenantSlug="acme"
        projectSlug="erp-bridge"
        workItemCount={4}
        onboardingStatus="blueprint_generated"
        discoveryEpicRef="EPIC-DISCOVERY-ACME"
      />
    );
    expect(screen.getByTestId('onboarding-progress-label')).toHaveTextContent('1 of 4 completed');
  });

  it('dismisses checklist and remembers dismissal in localStorage', () => {
    const onDismiss = vi.fn();
    const { unmount } = render(
      <FirstRunBanner
        tenantSlug="acme"
        projectSlug="erp-bridge"
        workItemCount={4}
        onboardingStatus="blueprint_generated"
        discoveryEpicRef="EPIC-DISCOVERY-ACME"
        onDismiss={onDismiss}
      />
    );

    fireEvent.click(screen.getByTestId('onboarding-dismiss-btn'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('first-run-onboarding-banner')).not.toBeInTheDocument();

    unmount();

    render(
      <FirstRunBanner
        tenantSlug="acme"
        projectSlug="erp-bridge"
        workItemCount={4}
        onboardingStatus="blueprint_generated"
      />
    );
    expect(screen.queryByTestId('first-run-onboarding-banner')).not.toBeInTheDocument();
  });

  it('invokes callback handlers for blueprint and schema steps when provided', () => {
    const onSelectEpic = vi.fn();
    const onOpenSchema = vi.fn();
    render(
      <FirstRunBanner
        tenantSlug="acme"
        projectSlug="erp-bridge"
        workItemCount={4}
        onboardingStatus="blueprint_generated"
        onSelectEpic={onSelectEpic}
        onOpenSchema={onOpenSchema}
      />
    );

    fireEvent.click(screen.getByTestId('onboarding-step-blueprint-action'));
    fireEvent.click(screen.getByTestId('onboarding-step-schema-action'));
    expect(onSelectEpic).toHaveBeenCalledTimes(1);
    expect(onOpenSchema).toHaveBeenCalledTimes(1);
  });

  it('copies the CLI snippet when Copy is clicked', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    render(
      <FirstRunBanner
        tenantSlug="acme"
        projectSlug="erp-bridge"
        workItemCount={4}
        onboardingStatus="blueprint_generated"
      />
    );

    fireEvent.click(screen.getByTestId('onboarding-copy-cli-btn'));
    expect(writeText).toHaveBeenCalledWith(
      'npm run cli -- task:next --tenant acme --project erp-bridge'
    );
    expect(await screen.findByText('Copied')).toBeInTheDocument();
  });
});
