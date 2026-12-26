import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import fs from 'fs';
import path from 'path';
import { MobileBottomNav } from '@/components/MobileBottomNav';
import { ViewSwitcher } from '@/components/navigation/ViewSwitcher';
import { WorkspaceShell } from '@/components/layout/WorkspaceShell';
import { PRIMARY_VIEW_TABS } from '@/components/Navigation';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => '/sunshade/tracker',
}));

describe('TASK-TRK-RESPONSIVE-NAV-PARITY: Split-Screen & Mobile Screen Switcher Parity', () => {
  it('MobileBottomNav renders all 4 primary screens (Kanban, Hierarchy, Sprint, Live) from PRIMARY_VIEW_TABS plus Tools', () => {
    const onTabChange = vi.fn();
    render(<MobileBottomNav activeTab="live" onTabChange={onTabChange} />);

    for (const tab of PRIMARY_VIEW_TABS) {
      const btn = screen.getByTestId(`mobile-nav-${tab.id}`);
      expect(btn).toBeInTheDocument();
      expect(btn).toHaveClass('min-h-[44px]');
      expect(btn).toHaveTextContent(tab.shortLabel);
    }

    const liveBtn = screen.getByTestId('mobile-nav-live');
    expect(liveBtn).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('mobile-nav-active-pill-live')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('mobile-nav-board'));
    expect(onTabChange).toHaveBeenCalledWith('board');

    fireEvent.click(liveBtn);
    expect(onTabChange).toHaveBeenCalledWith('live');
  });

  it('MobileBottomNav dismisses mobile tools menu on Escape key', () => {
    render(<MobileBottomNav activeTab="board" onTabChange={vi.fn()} />);

    fireEvent.click(screen.getByTestId('mobile-nav-tools'));
    expect(screen.getByTestId('mobile-tools-menu')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('mobile-tools-menu')).not.toBeInTheDocument();
  });

  it('ViewSwitcher keeps the active tab label visible on md split-screen while collapsing inactive labels until lg', () => {
    render(<ViewSwitcher activeTab="sprint" onTabChange={vi.fn()} />);

    const activeLabel = screen.getByTestId('view-switcher-tab-sprint').querySelector('span');
    const inactiveLabel = screen.getByTestId('view-switcher-tab-board').querySelector('span');

    expect(activeLabel).toHaveClass('inline');
    expect(activeLabel).not.toHaveClass('hidden');
    expect(inactiveLabel).toHaveClass('hidden', 'lg:inline');
  });

  it('WorkspaceShell suppresses duplicate mobile bottom LHN pill when header provides mobile nav toggle', () => {
    render(
      <WorkspaceShell
        header={<div>Header with mobile toggle</div>}
        leftPane={<div>LHN</div>}
        centerPane={<div>Canvas</div>}
      />
    );

    expect(screen.queryByTestId('workspace-lhn-mobile-trigger')).not.toBeInTheDocument();
  });

  it('mounts MobileBottomNav with main-mobile-clearance on project analytics route for mobile/split-screen parity', () => {
    const analyticsPage = fs.readFileSync(
      path.resolve(__dirname, '../../src/app/(dashboard)/[tenantSlug]/[projectSlug]/analytics/page.tsx'),
      'utf-8'
    );
    expect(analyticsPage).toContain('<MobileBottomNav');
    expect(analyticsPage).toContain('activeTab="analytics"');
    expect(analyticsPage).toContain('main-mobile-clearance');
  });
});
