import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ViewSwitcher } from '@/components/navigation/ViewSwitcher';
import { ProjectHeader } from '@/components/board/ProjectHeader';
import { ProjectWorkspaceView } from '@/components/views/ProjectWorkspaceView';
import { PRIMARY_VIEW_TABS, getPrimaryViewShortcut } from '@/components/Navigation';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => '/sunshade/tracker',
}));

vi.mock('@/lib/supabase-browser', () => ({
  createBrowserClient: () => ({
    auth: {
      getUser: vi.fn().mockResolvedValue({
        data: { user: { id: 'user-1', email: 'builder@sunshade.icu' } },
      }),
      getSession: vi.fn().mockResolvedValue({
        data: { session: { access_token: 'tok-1', user: { id: 'user-1', email: 'builder@sunshade.icu' } } },
      }),
    },
  }),
}));

describe('TASK-TRK-UNIFIED-VIEW-SWITCHER-DESIGN: Segmented ViewSwitcher & Keyboard Shortcuts', () => {
  it('exposes canonical primary screens with 1..4 shortcuts in Navigation.tsx', () => {
    expect(PRIMARY_VIEW_TABS.map((t) => [t.id, t.shortcut])).toEqual([
      ['board', '1'],
      ['tree', '2'],
      ['sprint', '3'],
      ['live', '4'],
    ]);
    expect(getPrimaryViewShortcut('1')).toBe('board');
    expect(getPrimaryViewShortcut('2')).toBe('tree');
    expect(getPrimaryViewShortcut('3')).toBe('sprint');
    expect(getPrimaryViewShortcut('4')).toBe('live');
    expect(getPrimaryViewShortcut('9')).toBeNull();
  });

  it('renders segmented tablist with WAI-ARIA attributes, shortcut badges, and roving keyboard navigation', () => {
    const onTabChange = vi.fn();
    render(<ViewSwitcher activeTab="board" onTabChange={onTabChange} />);

    const tablist = screen.getByRole('tablist', { name: /primary screen switcher/i });
    expect(tablist).toHaveAttribute('data-testid', 'top-view-tabs');

    const boardTab = screen.getByTestId('view-switcher-tab-board');
    const treeTab = screen.getByTestId('view-switcher-tab-tree');
    const sprintTab = screen.getByTestId('view-switcher-tab-sprint');
    const liveTab = screen.getByTestId('view-switcher-tab-live');

    expect(boardTab).toHaveAttribute('aria-selected', 'true');
    expect(treeTab).toHaveAttribute('aria-selected', 'false');
    expect(boardTab).toHaveAttribute('aria-keyshortcuts', '1');
    expect(treeTab).toHaveAttribute('aria-keyshortcuts', '2');
    expect(sprintTab).toHaveAttribute('aria-keyshortcuts', '3');
    expect(liveTab).toHaveAttribute('aria-keyshortcuts', '4');

    expect(screen.getByTestId('view-switcher-shortcut-board')).toHaveTextContent('1');
    expect(screen.getByTestId('view-switcher-shortcut-live')).toHaveTextContent('4');

    // ArrowRight moves from board -> tree
    boardTab.focus();
    fireEvent.keyDown(boardTab, { key: 'ArrowRight' });
    expect(onTabChange).toHaveBeenCalledWith('tree');

    // ArrowLeft from board wraps around to live
    fireEvent.keyDown(boardTab, { key: 'ArrowLeft' });
    expect(onTabChange).toHaveBeenCalledWith('live');

    // End jumps to live, Home jumps to board
    fireEvent.keyDown(treeTab, { key: 'End' });
    expect(onTabChange).toHaveBeenCalledWith('live');
    fireEvent.keyDown(liveTab, { key: 'Home' });
    expect(onTabChange).toHaveBeenCalledWith('board');
  });

  it('uses roving tabIndex on the active view (or first tab for non-primary views) and allows bounded header scrolling', () => {
    const { rerender } = render(<ViewSwitcher activeTab="sprint" onTabChange={vi.fn()} />);

    const switcher = screen.getByTestId('top-view-tabs');
    expect(switcher).toHaveClass('min-w-0', 'flex-1', 'overflow-x-auto', 'no-scrollbar');

    expect(screen.getByTestId('view-switcher-tab-board')).toHaveAttribute('tabIndex', '-1');
    expect(screen.getByTestId('view-switcher-tab-tree')).toHaveAttribute('tabIndex', '-1');
    expect(screen.getByTestId('view-switcher-tab-sprint')).toHaveAttribute('tabIndex', '0');
    expect(screen.getByTestId('view-switcher-tab-live')).toHaveAttribute('tabIndex', '-1');

    // Non-primary tab ('spark') falls back to tabIndex=0 on the first primary tab
    rerender(<ViewSwitcher activeTab="spark" onTabChange={vi.fn()} />);
    expect(screen.getByTestId('view-switcher-tab-board')).toHaveAttribute('tabIndex', '0');
    expect(screen.getByTestId('view-switcher-tab-sprint')).toHaveAttribute('tabIndex', '-1');
  });

  it('mounts ViewSwitcher separately from NavToolsDropdown inside ProjectHeader desktop-view-nav', () => {
    const onTabChange = vi.fn();
    render(
      <ProjectHeader
        tenantSlug="sunshade"
        projectSlug="tracker"
        allWorkspaces={[]}
        allProjects={[]}
        isReadOnly={false}
        activeTab="sprint"
        onTabChange={onTabChange}
        onOpenSearch={vi.fn()}
        onOpenQuickAdd={vi.fn()}
        deviations={[]}
        onOpenReconciliation={vi.fn()}
        isRefreshing={false}
        onRefresh={vi.fn()}
        items={[]}
        onSelectItem={vi.fn()}
        loading={false}
        currentUser={{ email: 'builder@sunshade.icu' }}
        tenantInfo={null}
        onArchiveProject={vi.fn()}
      />
    );

    const desktopNav = screen.getByTestId('desktop-view-nav');
    const switcher = screen.getByTestId('top-view-tabs');
    const toolsTrigger = screen.getByTestId('nav-tools-dropdown-trigger');

    expect(desktopNav).toContainElement(switcher);
    expect(desktopNav).toContainElement(toolsTrigger);
    expect(switcher).not.toContainElement(toolsTrigger);
    expect(desktopNav).toHaveClass('min-w-0', 'flex-1', 'max-w-fit');
    expect(switcher).toHaveClass('min-w-0', 'flex-1', 'overflow-x-auto');
    expect(toolsTrigger.parentElement).toHaveClass('shrink-0');

    expect(screen.getByTestId('view-switcher-tab-sprint')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByTestId('view-switcher-tab-live'));
    expect(onTabChange).toHaveBeenCalledWith('live');
  });

  describe('Global numeric keyboard shortcuts (1-4) in ProjectWorkspaceView', () => {
    const originalFetch = globalThis.fetch;
    const originalMatchMedia = window.matchMedia;

    beforeEach(() => {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('768px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));

      globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/v1/tenants/me')) {
          return new Response(
            JSON.stringify({
              user: { id: 'user-1', email: 'builder@sunshade.icu', full_name: 'Tymz' },
              workspaces: [
                {
                  id: 't1',
                  slug: 'sunshade',
                  name: 'SunShade',
                  tier: 'pro',
                  role: 'owner',
                  projects: [{ id: 'p1', slug: 'tracker', name: 'Tracker' }],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/items')) {
          return new Response(JSON.stringify({ items: [], coldCount: 0 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ projects: [], sprints: [], notifications: [], unreadCount: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
      window.matchMedia = originalMatchMedia;
      vi.clearAllMocks();
    });

    it('switches primary views on keys 1-4 and ignores shortcuts when typing in an input', async () => {
      render(<ProjectWorkspaceView tenantSlug="sunshade" projectSlug="tracker" />);

      await screen.findByTestId('top-view-tabs');
      expect(screen.getByTestId('view-switcher-tab-board')).toHaveAttribute('aria-selected', 'true');

      fireEvent.keyDown(window, { key: '3' });
      await waitFor(() => {
        expect(screen.getByTestId('view-switcher-tab-sprint')).toHaveAttribute('aria-selected', 'true');
      });

      fireEvent.keyDown(window, { key: '2' });
      await waitFor(() => {
        expect(screen.getByTestId('view-switcher-tab-tree')).toHaveAttribute('aria-selected', 'true');
      });

      fireEvent.keyDown(window, { key: '4' });
      await waitFor(() => {
        expect(screen.getByTestId('view-switcher-tab-live')).toHaveAttribute('aria-selected', 'true');
      });

      // Typing '1' inside a focused input must NOT switch back to board
      const dummyInput = document.createElement('input');
      document.body.appendChild(dummyInput);
      dummyInput.focus();
      fireEvent.keyDown(dummyInput, { key: '1' });
      expect(screen.getByTestId('view-switcher-tab-live')).toHaveAttribute('aria-selected', 'true');
      dummyInput.remove();

      // Pressing '1' outside inputs switches to board
      fireEvent.keyDown(window, { key: '1' });
      await waitFor(() => {
        expect(screen.getByTestId('view-switcher-tab-board')).toHaveAttribute('aria-selected', 'true');
      });
    });

    it('exits kiosk mode and fullscreen when switching away from Live Deck via keyboard shortcut', async () => {
      const exitFullscreenMock = vi.fn().mockResolvedValue(undefined);
      const originalFullscreenDesc = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
      const originalExitFullscreen = document.exitFullscreen;

      Object.defineProperty(document, 'fullscreenElement', {
        configurable: true,
        get: () => document.documentElement,
      });
      document.exitFullscreen = exitFullscreenMock;

      try {
        render(
          <ProjectWorkspaceView
            tenantSlug="sunshade"
            projectSlug="tracker"
            searchParams={{ tab: 'live' }}
          />
        );

        const kioskBtn = await screen.findByTestId('live-kiosk-toggle-btn');
        fireEvent.click(kioskBtn);

        // Header hides in kiosk mode
        await waitFor(() => {
          expect(screen.queryByTestId('workspace-header')).not.toBeInTheDocument();
        });

        // Pressing '1' switches back to Kanban, exits kiosk mode, and exits browser fullscreen
        fireEvent.keyDown(window, { key: '1' });

        await waitFor(() => {
          expect(screen.getByTestId('workspace-header')).toBeInTheDocument();
        });
        expect(screen.getByTestId('view-switcher-tab-board')).toHaveAttribute('aria-selected', 'true');
        expect(exitFullscreenMock).toHaveBeenCalledTimes(1);
      } finally {
        if (originalFullscreenDesc) {
          Object.defineProperty(document, 'fullscreenElement', originalFullscreenDesc);
        } else {
          delete (document as any).fullscreenElement;
        }
        document.exitFullscreen = originalExitFullscreen;
      }
    });

    it('suppresses global 1-4 shortcuts while Customize Dashboard modal drawer is open', async () => {
      render(
        <ProjectWorkspaceView
          tenantSlug="sunshade"
          projectSlug="tracker"
          searchParams={{ tab: 'live' }}
        />
      );

      await screen.findByTestId('top-view-tabs');
      const customizeBtn = await screen.findByRole('button', { name: /customize/i });
      fireEvent.click(customizeBtn);

      const drawer = await screen.findByTestId('customize-dashboard-drawer');
      expect(drawer).toBeInTheDocument();
      expect(drawer).toHaveAttribute('aria-modal', 'true');

      const closeBtn = screen.getByTestId('customize-dashboard-close-btn');
      closeBtn.focus();

      fireEvent.keyDown(closeBtn, { key: '1' });
      expect(screen.getByTestId('view-switcher-tab-live')).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByTestId('customize-dashboard-drawer')).toBeInTheDocument();
    });
  });
});
