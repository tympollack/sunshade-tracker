import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import LandingPage from '@/app/page';

const permanentRedirectMock = vi.fn((_url: string) => {
  throw new Error('NEXT_REDIRECT');
});

vi.mock('next/navigation', () => ({
  permanentRedirect: (url: string) => permanentRedirectMock(url),
}));

const DOCS_URL = 'https://docs.sunshade.icu/docs/apps/sunshade-tracker';

describe('STORY-TRK-ACCESSIBLE-LANDING Test Suite', () => {
  describe('TASK-TRK-LANDING-UI-COPY: LandingPage', () => {
    it('renders eyebrow pill for open bounties and multi-tenant workspaces', () => {
      render(<LandingPage />);
      expect(
        screen.getByText('OPEN BOUNTIES • MULTI-TENANT WORKSPACES • AGENT-READY')
      ).toBeDefined();
    });

    it('renders plain-language headline and subhead aligned with www.sunshade.icu funnel', () => {
      render(<LandingPage />);
      const heading = screen.getByRole('heading', { level: 1 });
      expect(heading.textContent).toContain('Open project tracking built for');
      expect(heading.textContent).toContain('human bandwidth');

      expect(
        screen.getByText(
          'Inspect live Digital Canopy roadmaps and claim 20-hour-friendly bounties—or spin up a free, multi-tenant workspace for your own team with zero seat tax.'
        )
      ).toBeDefined();
    });

    it('renders primary, secondary, and tertiary CTAs with correct destinations', () => {
      render(<LandingPage />);

      const workspacesLink = screen.getByRole('link', { name: /Open Workspaces/i });
      expect(workspacesLink).toBeDefined();
      expect(workspacesLink.getAttribute('href')).toBe('/workspaces');

      const demoBoardLink = screen.getByRole('link', { name: /Explore Demo Board/i });
      expect(demoBoardLink).toBeDefined();
      expect(demoBoardLink.getAttribute('href')).toBe('/sunshade/portfolio');

      const readDocsLink = screen.getByRole('link', { name: /Read the Docs/i });
      expect(readDocsLink).toBeDefined();
      expect(readDocsLink.getAttribute('href')).toBe(DOCS_URL);
      expect(readDocsLink.getAttribute('rel')).toBe('noopener noreferrer');
    });

    it('renders the 3 core feature cards with exact copy', () => {
      render(<LandingPage />);

      expect(
        screen.getByRole('heading', { level: 2, name: 'Public Boards & Open Bounties' })
      ).toBeDefined();
      expect(
        screen.getByText(
          'Browse live roadmaps, see every reclaimed hour, and claim scoped code or civic tasks without resume gatekeeping.'
        )
      ).toBeDefined();

      expect(
        screen.getByRole('heading', { level: 2, name: 'Schema-Driven Workflows' })
      ).toBeDefined();
      expect(
        screen.getByText(
          'Every project runs differently. Configure custom statuses, tags, and automated rules directly in project settings without database migrations.'
        )
      ).toBeDefined();

      expect(
        screen.getByRole('heading', { level: 2, name: 'Native AI Agent & MCP Sync' })
      ).toBeDefined();
      expect(
        screen.getByText(
          'Push tasks from chats, CI pipelines, or coding agents via our idempotent Ingest API and MCP server—eliminating manual ticket busywork.'
        )
      ).toBeDefined();
    });

    it('renders the two-path audience strip and SiteFooter without exposed API keys', () => {
      const { container } = render(<LandingPage />);

      expect(
        screen.getByRole('heading', { level: 2, name: 'For Builders & Contributors' })
      ).toBeDefined();
      expect(
        screen.getByText(
          'Jump into the SunShade public board (Tenant 0), pick up a scoped chore, and track your work in the open.'
        )
      ).toBeDefined();

      expect(
        screen.getByRole('heading', { level: 2, name: 'For Teams & Organizers' })
      ).toBeDefined();
      expect(
        screen.getByText(
          'Create your own isolated workspace with custom workflows, webhook automations, and shared SunShade Hub SSO.'
        )
      ).toBeDefined();

      expect(
        screen.getByText('Multi-tenant project tracking. SunShade Systems is Tenant 0.')
      ).toBeDefined();

      expect(container.textContent).not.toContain('tk_live_sunshade_master_key');
      expect(container.textContent).not.toContain('Ingest API Specification');

      const navLinks = Array.from(container.querySelectorAll('a')).map((a) =>
        a.getAttribute('href')
      );
      expect(navLinks).toContain(DOCS_URL);
      expect(navLinks).toContain('/workspaces');
      expect(navLinks).toContain('/sunshade/portfolio');
      expect(navLinks).toContain('/login');
      expect(navLinks).not.toContain('/docs');
    });
  });

  describe('DocsPage permanent redirect', () => {
    it('permanently redirects /docs to docs.sunshade.icu', async () => {
      const { default: DocsPage } = await import('@/app/docs/page');
      expect(() => DocsPage()).toThrow('NEXT_REDIRECT');
      expect(permanentRedirectMock).toHaveBeenCalledWith(DOCS_URL);
    });
  });
});
