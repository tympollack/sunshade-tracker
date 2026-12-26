import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { WorkspaceShell, useWorkspaceShellRhn } from '@/components/layout/WorkspaceShell';

describe('TASK-TRK-VIEWPORT-LOCK-SCAFFOLD: WorkspaceShell', () => {
  it('renders root container locking viewport to 100dvh with zero outer overflow', () => {
    const { container } = render(
      <WorkspaceShell
        header={<div>Header Content</div>}
        centerPane={<div>Central Board View</div>}
      />
    );

    const root = screen.getByTestId('workspace-shell');
    expect(root).toBeInTheDocument();
    expect(root.className).toContain('h-[100dvh]');
    expect(root.className).toContain('w-full');
    expect(root.className).toContain('overflow-hidden');
    expect(root.className).toContain('flex-col');
  });

  it('renders header with shrink-0 so it never collapses under pane compression', () => {
    render(
      <WorkspaceShell
        header={<div data-testid="custom-header">Header Content</div>}
        centerPane={<div>Central Board View</div>}
      />
    );

    const headerContainer = screen.getByTestId('workspace-header');
    expect(headerContainer.className).toContain('shrink-0');
    expect(screen.getByTestId('custom-header')).toBeInTheDocument();
  });

  it('renders three-pane layout with independent scroll containers', () => {
    render(
      <WorkspaceShell
        header={<div>Header</div>}
        leftPane={<div data-testid="lhn-tree">Tree Items</div>}
        centerPane={<div data-testid="board-canvas">Kanban Cards</div>}
        rightPane={<div data-testid="rhn-inspector">Inspector Drawer</div>}
        isRightOpen={true}
      />
    );

    const lhn = screen.getByTestId('workspace-lhn');
    expect(lhn).toBeInTheDocument();
    expect(lhn.style.width).toBe('280px');
    expect(lhn.className).toContain('shrink-0');
    expect(lhn.className).toContain('border-r');

    const canvas = screen.getByTestId('workspace-canvas');
    expect(canvas).toBeInTheDocument();
    expect(canvas.className).toContain('flex-1');
    expect(canvas.className).toContain('min-w-0');

    const dockedRhn = screen.getByTestId('workspace-rhn-docked');
    expect(dockedRhn).toBeInTheDocument();
    expect(dockedRhn.className).toContain('lg:flex');
    expect(dockedRhn.className).toContain('w-96');
    expect(dockedRhn.className).toContain('shrink-0');
  });

  it('supports collapsing left pane to a w-14 icon rail', () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <WorkspaceShell
        leftPane={<div>Tree Items</div>}
        centerPane={<div>Central Board</div>}
        isLeftCollapsed={false}
        onToggleLeftCollapse={onToggle}
      />
    );

    const lhn = screen.getByTestId('workspace-lhn');
    expect(lhn.style.width).toBe('280px');

    const collapseBtn = screen.getByRole('button', { name: /collapse navigation tree/i });
    fireEvent.click(collapseBtn);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <WorkspaceShell
        leftPane={<div>Tree Items</div>}
        centerPane={<div>Central Board</div>}
        isLeftCollapsed={true}
        onToggleLeftCollapse={onToggle}
      />
    );

    expect(lhn.className).toContain('w-14');
    expect(lhn.style.width).toBe('56px');
    expect(screen.queryByTestId('workspace-lhn-splitter')).not.toBeInTheDocument();
  });

  it('renders interactive splitter handle and resizes sidebar within 200px-560px bounds', () => {
    localStorage.clear();
    render(
      <WorkspaceShell
        leftPane={<div>Tree Items</div>}
        centerPane={<div>Central Board</div>}
      />
    );

    const lhn = screen.getByTestId('workspace-lhn');
    const splitter = screen.getByTestId('workspace-lhn-splitter');
    expect(splitter).toBeInTheDocument();
    expect(splitter).toHaveAttribute('role', 'separator');
    expect(lhn.style.width).toBe('280px');

    // 1. Drag resize to 380px
    fireEvent.mouseDown(splitter, { clientX: 280 });
    expect(document.body.classList.contains('select-none')).toBe(true);

    fireEvent.mouseMove(window, { clientX: 380 });
    expect(lhn.style.width).toBe('380px');

    fireEvent.mouseUp(window, { clientX: 380 });
    expect(document.body.classList.contains('select-none')).toBe(false);
    expect(lhn.style.width).toBe('380px');
    expect(localStorage.getItem('sunshade_lhn_width')).toBe('380');

    // 2. Clamps to max 560px
    fireEvent.mouseDown(splitter, { clientX: 380 });
    fireEvent.mouseMove(window, { clientX: 700 });
    fireEvent.mouseUp(window, { clientX: 700 });
    expect(lhn.style.width).toBe('560px');
    expect(localStorage.getItem('sunshade_lhn_width')).toBe('560');

    // 3. Clamps to min 200px
    fireEvent.mouseDown(splitter, { clientX: 560 });
    fireEvent.mouseMove(window, { clientX: 120 });
    fireEvent.mouseUp(window, { clientX: 120 });
    expect(lhn.style.width).toBe('200px');
    expect(localStorage.getItem('sunshade_lhn_width')).toBe('200');
  });

  it('restores chosen width from localStorage on mount', () => {
    localStorage.setItem('sunshade_lhn_width', '340');
    render(
      <WorkspaceShell
        leftPane={<div>Tree Items</div>}
        centerPane={<div>Central Board</div>}
      />
    );

    const lhn = screen.getByTestId('workspace-lhn');
    expect(lhn.style.width).toBe('340px');
  });

  it('supports keyboard arrow resizing on splitter handle', () => {
    localStorage.clear();
    render(
      <WorkspaceShell
        leftPane={<div>Tree Items</div>}
        centerPane={<div>Central Board</div>}
      />
    );

    const lhn = screen.getByTestId('workspace-lhn');
    const splitter = screen.getByTestId('workspace-lhn-splitter');
    expect(lhn.style.width).toBe('280px');

    fireEvent.keyDown(splitter, { key: 'ArrowRight' });
    expect(lhn.style.width).toBe('290px');
    expect(localStorage.getItem('sunshade_lhn_width')).toBe('290');

    fireEvent.keyDown(splitter, { key: 'ArrowLeft' });
    expect(lhn.style.width).toBe('280px');
    expect(localStorage.getItem('sunshade_lhn_width')).toBe('280');
  });

  it('supports touch drag resizing via pointer events on touch devices', () => {
    localStorage.clear();
    render(
      <WorkspaceShell
        leftPane={<div>Tree Items</div>}
        centerPane={<div>Central Board</div>}
      />
    );

    const lhn = screen.getByTestId('workspace-lhn');
    const splitter = screen.getByTestId('workspace-lhn-splitter');
    expect(splitter.className).toContain('touch-none');

    // Initiate touch drag with pointerDown
    fireEvent.pointerDown(splitter, { clientX: 280, pointerType: 'touch' });
    expect(document.body.classList.contains('select-none')).toBe(true);

    fireEvent.pointerMove(window, { clientX: 350, pointerType: 'touch' });
    expect(lhn.style.width).toBe('350px');

    fireEvent.pointerUp(window, { clientX: 350, pointerType: 'touch' });
    expect(document.body.classList.contains('select-none')).toBe(false);
    expect(lhn.style.width).toBe('350px');
    expect(localStorage.getItem('sunshade_lhn_width')).toBe('350');
  });

  it('clamps maximum sidebar width to protect canvas when inspector is docked at 1024px', () => {
    // Simulate 1024px viewport (lg breakpoint where inspector is docked inline at 384px)
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1024 });

    render(
      <WorkspaceShell
        leftPane={<div>Tree Items</div>}
        centerPane={<div>Central Board</div>}
        rightPane={<div>Inspector</div>}
        isRightOpen={true}
      />
    );

    const lhn = screen.getByTestId('workspace-lhn');
    const splitter = screen.getByTestId('workspace-lhn-splitter');

    // Drag to 600px: With window=1024, inspector=384, canvas min=320, available is 1024 - 704 = 320px
    fireEvent.mouseDown(splitter, { clientX: 280 });
    fireEvent.mouseMove(window, { clientX: 600 });
    fireEvent.mouseUp(window, { clientX: 600 });

    expect(lhn.style.width).toBe('320px');
  });

  it('renders non-blocking slide-over overlay with mobile-only backdrop when isRightOpen is true', () => {
    const onClose = vi.fn();
    render(
      <WorkspaceShell
        centerPane={<div>Central Board</div>}
        rightPane={<div data-testid="inspector-content">Details</div>}
        isRightOpen={true}
        onCloseRight={onClose}
      />
    );

    const overlay = screen.getByTestId('workspace-rhn-overlay');
    expect(overlay).toBeInTheDocument();
    expect(overlay.className).toContain('lg:hidden');
    expect(overlay.className).toContain('fixed');
    expect(overlay.className).toContain('pointer-events-auto');

    const backdrop = screen.getByTestId('workspace-rhn-backdrop');
    expect(backdrop).toBeInTheDocument();
    expect(backdrop.className).toContain('md:hidden');
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders mobile navigation trigger and supports opening mobile LHN drawer', () => {
    const { rerender } = render(
      <WorkspaceShell
        leftPane={<div data-testid="mobile-tree-content">Mobile Tree Content</div>}
        centerPane={<div>Central Board</div>}
      />
    );

    const trigger = screen.getByTestId('workspace-lhn-mobile-trigger');
    expect(trigger).toBeInTheDocument();

    // Click to open mobile drawer
    fireEvent.click(trigger);
    const mobileOverlay = screen.getByTestId('workspace-lhn-mobile-overlay');
    expect(mobileOverlay).toBeInTheDocument();
    expect(screen.getAllByTestId('mobile-tree-content').length).toBeGreaterThanOrEqual(1);

    const backdrop = screen.getByTestId('workspace-lhn-mobile-backdrop');
    expect(backdrop).toBeInTheDocument();
    fireEvent.click(backdrop);
    expect(screen.queryByTestId('workspace-lhn-mobile-overlay')).not.toBeInTheDocument();
  });

  describe('FEAT-TRK-RHN-DRAG-RESIZE-AND-EXPAND: RHN Drag-Resize & One-Click Expand Mode', () => {
    it('renders RHN left-edge splitter handle and resizes inspector pane with persistence and clamping', () => {
      localStorage.clear();
      Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1440 });

      render(
        <WorkspaceShell
          leftPane={<div>Tree Items</div>}
          centerPane={<div>Central Board</div>}
          rightPane={<div>Inspector</div>}
          isRightOpen={true}
        />
      );

      const dockedRhn = screen.getByTestId('workspace-rhn-docked');
      const splitter = screen.getByTestId('workspace-rhn-splitter');
      expect(splitter).toBeInTheDocument();
      expect(splitter).toHaveAttribute('role', 'separator');
      expect(splitter).toHaveAttribute('aria-orientation', 'vertical');
      expect(splitter.className).toContain('touch-none');
      expect(dockedRhn.style.width).toBe('384px');
      expect(dockedRhn).toHaveAttribute('data-expanded', 'false');

      // 1. Drag left by 140px (384 -> 524px)
      fireEvent.mouseDown(splitter, { clientX: 1056 });
      expect(document.body.classList.contains('select-none')).toBe(true);

      fireEvent.mouseMove(window, { clientX: 916 });
      expect(dockedRhn.style.width).toBe('524px');

      fireEvent.mouseUp(window, { clientX: 916 });
      expect(document.body.classList.contains('select-none')).toBe(false);
      expect(dockedRhn.style.width).toBe('524px');
      expect(localStorage.getItem('sunshade_rhn_width')).toBe('524');

      // 2. Drag past expanded threshold (>= 680px) triggers expanded attribute
      fireEvent.mouseDown(splitter, { clientX: 916 });
      fireEvent.mouseMove(window, { clientX: 716 });
      fireEvent.mouseUp(window, { clientX: 716 });
      expect(dockedRhn.style.width).toBe('724px');
      expect(dockedRhn).toHaveAttribute('data-expanded', 'true');
      expect(localStorage.getItem('sunshade_rhn_width')).toBe('724');

      // 3. Drag right past minimum clamps to 320px
      fireEvent.mouseDown(splitter, { clientX: 716 });
      fireEvent.mouseMove(window, { clientX: 1300 });
      fireEvent.mouseUp(window, { clientX: 1300 });
      expect(dockedRhn.style.width).toBe('320px');
      expect(dockedRhn).toHaveAttribute('data-expanded', 'false');
      expect(localStorage.getItem('sunshade_rhn_width')).toBe('320');
    });

    it('restores RHN width from localStorage and supports keyboard resize and double-click reset', () => {
      localStorage.clear();
      localStorage.setItem('sunshade_rhn_width', '480');
      Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1440 });

      render(
        <WorkspaceShell
          centerPane={<div>Central Board</div>}
          rightPane={<div>Inspector</div>}
          isRightOpen={true}
        />
      );

      const dockedRhn = screen.getByTestId('workspace-rhn-docked');
      const splitter = screen.getByTestId('workspace-rhn-splitter');
      expect(dockedRhn.style.width).toBe('480px');

      // ArrowLeft widens RHN by 10px
      fireEvent.keyDown(splitter, { key: 'ArrowLeft' });
      expect(dockedRhn.style.width).toBe('490px');
      expect(localStorage.getItem('sunshade_rhn_width')).toBe('490');

      // ArrowRight narrows RHN by 10px
      fireEvent.keyDown(splitter, { key: 'ArrowRight' });
      expect(dockedRhn.style.width).toBe('480px');
      expect(localStorage.getItem('sunshade_rhn_width')).toBe('480');

      // Double-click resets to default 384px
      fireEvent.doubleClick(splitter);
      expect(dockedRhn.style.width).toBe('384px');
      expect(localStorage.getItem('sunshade_rhn_width')).toBe('384');
    });

    it('supports pointer/touch drag resizing and one-click expand toggle preserving custom pre-expand width', () => {
      localStorage.clear();
      localStorage.setItem('sunshade_rhn_width', '450');
      Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1440 });

      function TestRhnConsumer() {
        const ctx = useWorkspaceShellRhn();
        return (
          <div>
            <span data-testid="ctx-expanded">{String(ctx?.isEffectiveRightExpanded)}</span>
            <button type="button" data-testid="ctx-toggle" onClick={() => ctx?.toggleRightExpand()}>
              Toggle
            </button>
          </div>
        );
      }

      render(
        <WorkspaceShell
          centerPane={<div>Central Board</div>}
          rightPane={<TestRhnConsumer />}
          isRightOpen={true}
        />
      );

      const dockedRhn = screen.getByTestId('workspace-rhn-docked');
      const splitter = screen.getByTestId('workspace-rhn-splitter');
      const dockedScope = within(dockedRhn);
      expect(dockedRhn.style.width).toBe('450px');
      expect(dockedScope.getByTestId('ctx-expanded')).toHaveTextContent('false');

      // One-click expand
      fireEvent.click(dockedScope.getByTestId('ctx-toggle'));
      expect(dockedScope.getByTestId('ctx-expanded')).toHaveTextContent('true');
      expect(dockedRhn).toHaveAttribute('data-expanded', 'true');
      expect(parseInt(dockedRhn.style.width, 10)).toBeGreaterThanOrEqual(680);

      // One-click collapse restores pre-expand 450px width
      fireEvent.click(dockedScope.getByTestId('ctx-toggle'));
      expect(dockedScope.getByTestId('ctx-expanded')).toHaveTextContent('false');
      expect(dockedRhn.style.width).toBe('450px');

      // Touch drag resize
      fireEvent.pointerDown(splitter, { clientX: 990, pointerType: 'touch' });
      fireEvent.pointerMove(window, { clientX: 890, pointerType: 'touch' });
      fireEvent.pointerUp(window, { clientX: 890, pointerType: 'touch' });
      expect(dockedRhn.style.width).toBe('550px');
      expect(localStorage.getItem('sunshade_rhn_width')).toBe('550');
    });

    it('allocates large saved LHN and RHN widths cleanly on viewport shrink without re-hydrating or looping during drag', () => {
      localStorage.clear();
      localStorage.setItem('sunshade_lhn_width', '500');
      localStorage.setItem('sunshade_rhn_width', '900');
      Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1920 });

      render(
        <WorkspaceShell
          leftPane={<div>Tree Items</div>}
          centerPane={<div>Central Board</div>}
          rightPane={<div>Inspector</div>}
          isRightOpen={true}
        />
      );

      const lhn = screen.getByTestId('workspace-lhn');
      const dockedRhn = screen.getByTestId('workspace-rhn-docked');
      expect(lhn.style.width).toBe('500px');
      expect(dockedRhn.style.width).toBe('900px');

      // Shrink viewport from 1920px -> 1440px (available = 1440 - 320 = 1120px)
      Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1440 });
      fireEvent(window, new Event('resize'));

      const lhnAfterShrink = parseInt(lhn.style.width, 10);
      const rhnAfterShrink = parseInt(dockedRhn.style.width, 10);
      expect(lhnAfterShrink + rhnAfterShrink).toBeLessThanOrEqual(1440 - 320);
      expect(lhnAfterShrink).toBeGreaterThanOrEqual(200);
      expect(rhnAfterShrink).toBeGreaterThanOrEqual(320);

      // Drag LHN splitter while saved widths exist: live drag must not snap back to saved 500px
      const lhnSplitter = screen.getByTestId('workspace-lhn-splitter');
      fireEvent.mouseDown(lhnSplitter, { clientX: lhnAfterShrink });
      fireEvent.mouseMove(window, { clientX: 210 });
      expect(lhn.style.width).toBe('210px');
      fireEvent.mouseUp(window, { clientX: 210 });
      expect(lhn.style.width).toBe('210px');
      expect(localStorage.getItem('sunshade_lhn_width')).toBe('210');
    });
  });
});
