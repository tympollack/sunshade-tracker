import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { KanbanCard } from '@/components/board/KanbanCard';
import { CopyableRefId } from '@/components/CopyableRefId';
import { WorkItem, HierarchyLevel, StatusDefinition } from '@/types/tracker';

const mockHierarchy: HierarchyLevel[] = [
  { level: 1, type: 'story', label: 'Story', color: '#0ea5e9', allowed_parents: [] },
  { level: 2, type: 'task', label: 'Task', color: '#10b981', allowed_parents: ['story'] },
];

const mockStatuses: StatusDefinition[] = [
  { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 1 },
  { id: 'complete', label: 'Complete', color: '#22c55e', order: 2, is_completed: true },
];

function makeLongItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 'card-overlap-1',
    tenant_id: 't1',
    project_id: 'p1',
    external_ref_id: 'STORY-TRK-VERY-LONG-PREHYDRATION-IDENTIFIER-12345',
    title: 'Long Kanban card title that must fit cleanly without clipping or overlapping pills',
    description: 'Detailed description',
    item_type: 'story',
    status: 'in_progress',
    order_index: 1000,
    assignee: 'extremely-long-assignee-handle-name',
    metadata: {
      story_points: 8,
      priority: 'High',
      sprint: 'Sprint 2026-Q4',
      flag: 'review',
    },
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('BUG-TRK-KANBAN-CARD-SPACE-AND-PILL-OVERLAP: Kanban Card Containment & Space Efficiency', () => {
  it('enforces min-w-0, overflow-hidden, and truncating ref IDs in compact mode so PointBadge never overlaps', () => {
    const item = makeLongItem();
    render(
      <KanbanCard
        item={item}
        compact={true}
        childCount={3}
        rollupPoints={12}
        isAllProjects={true}
        allProjects={[{ id: 'p1', name: 'SunShade Tracker Platform' }]}
        isCardImmutable={true}
        itemHierarchy={mockHierarchy}
      />
    );

    const card = screen.getByTestId('kanban-card-card-overlap-1');
    expect(card.className).toContain('p-2');
    expect(card.className).toContain('gap-1');
    expect(card.className).toContain('overflow-hidden');

    const header = screen.getByTestId('kanban-card-header-card-overlap-1');
    expect(header.className).toContain('min-w-0');
    expect(header.className).toContain('overflow-hidden');

    const leftCluster = header.firstElementChild as HTMLElement;
    expect(leftCluster.className).toContain('min-w-0');
    expect(leftCluster.className).toContain('flex-1');
    expect(leftCluster.className).toContain('overflow-hidden');
    expect(leftCluster.className).not.toContain('flex-wrap');

    const refBtn = screen.getByTestId('copyable-ref-id-STORY-TRK-VERY-LONG-PREHYDRATION-IDENTIFIER-12345');
    expect(refBtn.className).toContain('min-w-0');
    expect(refBtn.className).toContain('truncate');
    expect(refBtn.className).not.toContain('shrink-0');

    const pointBadge = screen.getByTestId('dual-point-badge');
    expect(pointBadge).toHaveTextContent('Σ 12 pts');
    expect(pointBadge.className).toContain('shrink-0');

    const rightCluster = header.lastElementChild as HTMLElement;
    expect(rightCluster.className).toContain('shrink-0');
    expect(rightCluster).toContainElement(pointBadge);

    const footer = screen.getByTestId('kanban-card-footer-card-overlap-1');
    expect(footer.className).toContain('min-w-0');
    expect(footer.className).toContain('overflow-hidden');
  });

  it('keeps Edit/Delete actions in a dedicated non-shrinking track separate from wrapping badges in detailed mode', () => {
    const item = makeLongItem();
    const handleDelete = vi.fn();
    render(
      <KanbanCard
        item={item}
        compact={false}
        childCount={2}
        rollupPoints={8}
        isAllProjects={true}
        allProjects={[{ id: 'p1', name: 'SunShade Tracker' }]}
        itemHierarchy={mockHierarchy}
        getItemStatuses={() => mockStatuses}
        onUpdateStatus={vi.fn()}
        onEditItem={vi.fn()}
        onDeleteItem={handleDelete}
      />
    );

    const card = screen.getByTestId('kanban-card-card-overlap-1');
    expect(card.className).toContain('p-2.5');
    expect(card.className).toContain('space-y-1.5');

    const header = screen.getByTestId('kanban-card-header-card-overlap-1');
    const actionsTrack = screen.getByTestId('kanban-card-actions-card-overlap-1');
    expect(header).toContainElement(actionsTrack);
    expect(actionsTrack.className).toContain('shrink-0');

    const deleteBtn = screen.getByTestId('delete-item-btn-card-overlap-1');
    expect(actionsTrack).toContainElement(deleteBtn);
    fireEvent.click(deleteBtn);
    expect(handleDelete).toHaveBeenCalledWith(item);

    const badgesTrack = screen.getByTestId('kanban-card-badges-card-overlap-1');
    expect(badgesTrack.className).toContain('flex-wrap');
    const pointBadge = screen.getByTestId('dual-point-badge');
    expect(badgesTrack).toContainElement(pointBadge);
    expect(actionsTrack).not.toContainElement(pointBadge);

    const refBtn = screen.getByTestId('copyable-ref-id-STORY-TRK-VERY-LONG-PREHYDRATION-IDENTIFIER-12345');
    expect(refBtn.className).not.toContain('shrink-0');
    expect(refBtn.className).toContain('min-w-0');
    expect(refBtn.className).toContain('truncate');

    const footer = screen.getByTestId('kanban-card-footer-card-overlap-1');
    expect(footer.className).toContain('min-w-0');
    expect(footer.className).toContain('overflow-hidden');
  });

  it('CopyableRefId applies min-w-0 and truncate on inner label instead of shrink-0', () => {
    render(<CopyableRefId id="TASK-TRK-LONG-REF" showHash className="truncate max-w-[100px]" />);
    const btn = screen.getByTestId('copyable-ref-id-TASK-TRK-LONG-REF');
    expect(btn.className).toContain('min-w-0');
    expect(btn.className).toContain('overflow-hidden');
    const textSpan = btn.querySelector('span');
    expect(textSpan?.className).toContain('truncate');
    expect(textSpan?.className).toContain('min-w-0');
    expect(textSpan?.className).not.toContain('shrink-0');
  });
});
