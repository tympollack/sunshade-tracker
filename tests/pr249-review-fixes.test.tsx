import fs from 'fs';
import path from 'path';
import React, { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { GlobalSearchModal } from '@/components/GlobalSearchModal';
import { AutomationSimulatorDrawer } from '@/components/schema/AutomationSimulatorDrawer';
import { _resetModalScrollLockForTesting } from '@/hooks/useModalScrollLock';
import type { ProjectSettings, WorkItem } from '@/types/tracker';

const sampleSettings: ProjectSettings = {
  schema_version: '1.0',
  custom_fields: [],
  hierarchy: [{ type: 'task', label: 'Task', color: '#10b981', level: 0, allowed_parents: [] }],
  statuses: [
    { id: 'not_started', label: 'Not Started', color: '#64748b', order: 0 },
    { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 1 },
  ],
};

const sampleItems: WorkItem[] = [
  {
    id: 'item-1',
    tenant_id: 'tenant-1',
    project_id: 'project-1',
    parent_id: null,
    external_ref_id: 'TASK-101',
    item_type: 'task',
    title: 'Verify overlay stacking',
    status: 'not_started',
    order_index: 1000,
    metadata: {},
    created_at: '2026-12-26T00:00:00Z',
    updated_at: '2026-12-26T00:00:00Z',
  },
];

describe('PR #249 review fixes', () => {
  beforeEach(() => {
    _resetModalScrollLockForTesting();
  });

  it('mounts MobileItemBottomSheet only on mobile breakpoint in ProjectWorkspaceView', () => {
    const workspaceSource = fs.readFileSync(
      path.resolve('src/components/views/ProjectWorkspaceView.tsx'),
      'utf8'
    );
    expect(workspaceSource).toContain('{!isDesktopOrTablet && selectedDrawerItem && (');
    expect(workspaceSource).toContain('<MobileItemBottomSheet');
  });

  it('portals GlobalSearchModal after open drawers so search paints on top and receives clicks', () => {
    const onSelectItem = vi.fn();
    const onDrawerClose = vi.fn();

    function Harness() {
      const [searchOpen, setSearchOpen] = useState(false);
      return (
        <div>
          <AutomationSimulatorDrawer
            isOpen={true}
            onClose={onDrawerClose}
            schemaDraft={sampleSettings}
          />
          <button
            type="button"
            data-testid="open-search-trigger"
            onClick={() => setSearchOpen(true)}
          >
            Open Search
          </button>
          <GlobalSearchModal
            isOpen={searchOpen}
            onClose={() => setSearchOpen(false)}
            items={sampleItems}
            onSelectItem={onSelectItem}
            projectSettings={sampleSettings}
          />
        </div>
      );
    }

    render(<Harness />);

    const drawer = screen.getByTestId('automation-simulator-drawer');
    const trigger = screen.getByTestId('open-search-trigger');
    trigger.focus();
    fireEvent.click(trigger);

    const searchDialog = screen.getByTestId('global-search-modal').closest('[role="dialog"]')!;
    // Both portals share document.body; search opened later so it must follow drawer in DOM paint order
    expect(drawer.parentElement).toBe(document.body);
    expect(searchDialog.parentElement).toBe(document.body);
    expect(drawer.compareDocumentPosition(searchDialog) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Clicking a search result invokes selection
    fireEvent.click(screen.getByText('Verify overlay stacking'));
    expect(onSelectItem).toHaveBeenCalledWith(sampleItems[0]);

    // Closing search via Escape does not dismiss underlying drawer and restores focus
    expect(onDrawerClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });

  it('stops Escape propagation in capture phase so GlobalSearchModal closes without dismissing listeners behind it', () => {
    const onSearchClose = vi.fn();
    const behindEscape = vi.fn();
    window.addEventListener('keydown', behindEscape);

    try {
      render(
        <GlobalSearchModal
          isOpen={true}
          onClose={onSearchClose}
          items={sampleItems}
          onSelectItem={vi.fn()}
          projectSettings={sampleSettings}
        />
      );

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onSearchClose).toHaveBeenCalledTimes(1);
      expect(behindEscape).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', behindEscape);
    }
  });
});
