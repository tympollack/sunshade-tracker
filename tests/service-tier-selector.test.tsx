import React, { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ServiceTierSelector } from '@/components/onboarding/ServiceTierSelector';
import { CreateProjectModal } from '@/components/modals/CreateProjectModal';
import type { ServiceTierLevel } from '@/types/tracker';

function ControlledSelector({ initial = 'tier_1_sovereign' as ServiceTierLevel }) {
  const [value, setValue] = useState<ServiceTierLevel>(initial);
  return <ServiceTierSelector value={value} onChange={setValue} />;
}

describe('ServiceTierSelector', () => {
  it('renders all three tier option cards and the no-lockout assurance banner', () => {
    render(<ControlledSelector />);

    expect(screen.getByTestId('service-tier-no-lockout-banner')).toHaveTextContent(
      /100% software access across all tiers/i
    );

    const tier1 = screen.getByTestId('service-tier-option-tier_1_sovereign');
    const tier2 = screen.getByTestId('service-tier-option-tier_2_catalyst');
    const tier3 = screen.getByTestId('service-tier-option-tier_3_fractional');

    expect(tier1).toHaveTextContent('Sovereign Canopy');
    expect(tier1).toHaveTextContent('Autonomous');
    expect(tier1).toHaveAttribute('aria-checked', 'true');

    expect(tier2).toHaveTextContent('Operational Catalyst');
    expect(tier2).toHaveTextContent('Sprint / Audit');
    expect(tier2).toHaveAttribute('aria-checked', 'false');

    expect(tier3).toHaveTextContent('Fractional Architecture');
    expect(tier3).toHaveTextContent('Advisory Retainer');
    expect(tier3).toHaveAttribute('aria-checked', 'false');
  });

  it('updates selected tier on click and keyboard arrow navigation', () => {
    render(<ControlledSelector />);

    const tier1 = screen.getByTestId('service-tier-option-tier_1_sovereign');
    const tier2 = screen.getByTestId('service-tier-option-tier_2_catalyst');
    const tier3 = screen.getByTestId('service-tier-option-tier_3_fractional');

    fireEvent.click(tier2);
    expect(tier2).toHaveAttribute('aria-checked', 'true');
    expect(tier1).toHaveAttribute('aria-checked', 'false');

    fireEvent.keyDown(tier2, { key: 'ArrowRight' });
    expect(tier3).toHaveAttribute('aria-checked', 'true');
    expect(tier2).toHaveAttribute('aria-checked', 'false');

    fireEvent.keyDown(tier3, { key: 'ArrowLeft' });
    expect(tier2).toHaveAttribute('aria-checked', 'true');
  });
});

describe('CreateProjectModal', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('submits selected service_tier and default SLA hours inside project.settings', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        project: {
          id: 'proj-new',
          slug: 'alpha-platform',
          name: 'Alpha Platform',
          settings: {
            service_tier: 'tier_2_catalyst',
            support_sla_hours: 48,
            onboarding_status: 'discovery_pending',
          },
        },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const onCreated = vi.fn();
    const onClose = vi.fn();

    render(
      <CreateProjectModal
        isOpen
        tenantSlug="sunshade"
        onClose={onClose}
        onCreated={onCreated}
      />
    );

    fireEvent.change(screen.getByLabelText(/Project Name/i), {
      target: { value: 'Alpha Platform' },
    });
    fireEvent.click(screen.getByTestId('service-tier-option-tier_2_catalyst'));
    fireEvent.click(screen.getByTestId('create-project-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/projects');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body);
    expect(body.name).toBe('Alpha Platform');
    expect(body.slug).toBe('alpha-platform');
    expect(body.settings.service_tier).toBe('tier_2_catalyst');
    expect(body.settings.support_sla_hours).toBe(48);
    expect(body.settings.onboarding_status).toBe('discovery_pending');

    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('defaults to tier_1_sovereign when user does not change the tier card', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        project: { id: 'proj-default', slug: 'beta-ops', name: 'Beta Ops' },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <CreateProjectModal
        isOpen
        tenantSlug="sunshade"
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    );

    fireEvent.change(screen.getByLabelText(/Project Name/i), {
      target: { value: 'Beta Ops' },
    });
    fireEvent.click(screen.getByTestId('create-project-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.settings.service_tier).toBe('tier_1_sovereign');
    expect(body.settings.support_sla_hours).toBe(0);
    expect(body.settings.onboarding_status).toBe('discovery_pending');
  });

  it('moves focus inside on open, traps Tab and Shift+Tab, and restores focus on Escape', async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Open New Project
          </button>
          <a href="#outside">Outside Link</a>
          <CreateProjectModal
            isOpen={open}
            tenantSlug="sunshade"
            onClose={() => setOpen(false)}
            onCreated={vi.fn()}
          />
        </div>
      );
    }

    render(<Harness />);
    const opener = screen.getByRole('button', { name: /Open New Project/i });
    opener.focus();
    expect(document.activeElement).toBe(opener);

    fireEvent.click(opener);
    const dialog = screen.getByTestId('create-project-modal');
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });

    const closeBtn = screen.getByRole('button', { name: /Close create project modal/i });
    const cancelBtn = screen.getByRole('button', { name: /^Cancel$/i });

    // Shift+Tab from first focusable wraps to last focusable inside dialog
    closeBtn.focus();
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(cancelBtn);

    // Tab from last focusable wraps back to first focusable inside dialog
    cancelBtn.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(closeBtn);

    // Escape closes dialog and restores focus to opener
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('create-project-modal')).not.toBeInTheDocument();
      expect(document.activeElement).toBe(opener);
    });
  });

  it('resets all draft fields consistently when dismissed with Escape and reopened', async () => {
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Reopen Modal
          </button>
          <CreateProjectModal
            isOpen={open}
            tenantSlug="sunshade"
            defaultServiceTier="tier_1_sovereign"
            onClose={() => setOpen(false)}
            onCreated={vi.fn()}
          />
        </div>
      );
    }

    render(<Harness />);

    fireEvent.change(screen.getByLabelText(/Project Name/i), {
      target: { value: 'Temporary Draft' },
    });
    fireEvent.change(screen.getByLabelText(/Description/i), {
      target: { value: 'Temporary scope' },
    });
    fireEvent.click(screen.getByTestId('service-tier-option-tier_3_fractional'));
    expect(screen.getByTestId('service-tier-option-tier_3_fractional')).toHaveAttribute(
      'aria-checked',
      'true'
    );

    // Dismiss via Escape
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('create-project-modal')).not.toBeInTheDocument();
    });

    // Reopen: all text fields AND service tier should be cleanly reset
    fireEvent.click(screen.getByRole('button', { name: /Reopen Modal/i }));
    await waitFor(() => {
      expect(screen.getByTestId('create-project-modal')).toBeInTheDocument();
    });

    expect(screen.getByLabelText(/Project Name/i)).toHaveValue('');
    expect(screen.getByLabelText(/Project Slug/i)).toHaveValue('');
    expect(screen.getByLabelText(/Description/i)).toHaveValue('');
    expect(screen.getByTestId('service-tier-option-tier_1_sovereign')).toHaveAttribute(
      'aria-checked',
      'true'
    );
    expect(screen.getByTestId('service-tier-option-tier_3_fractional')).toHaveAttribute(
      'aria-checked',
      'false'
    );
  });
});
