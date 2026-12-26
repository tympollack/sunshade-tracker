'use client';

import React from 'react';
import { Kanban, GitFork, Calendar, Radio } from 'lucide-react';

export type PrimaryViewTabId = 'board' | 'tree' | 'sprint' | 'live';
export type DashboardTab = PrimaryViewTabId | 'spark' | 'schema';

export interface NavTabItem {
  id: PrimaryViewTabId;
  label: string;
  shortLabel: string;
  icon: React.ComponentType<{ className?: string }>;
  shortcut: string;
  description: string;
}

export const PRIMARY_VIEW_TABS: NavTabItem[] = [
  {
    id: 'board',
    label: 'Kanban',
    shortLabel: 'Kanban',
    icon: Kanban,
    shortcut: '1',
    description: 'Kanban Board',
  },
  {
    id: 'tree',
    label: 'Hierarchy Tree',
    shortLabel: 'Hierarchy',
    icon: GitFork,
    shortcut: '2',
    description: 'Work Item Hierarchy',
  },
  {
    id: 'sprint',
    label: 'Sprint Planning',
    shortLabel: 'Sprint',
    icon: Calendar,
    shortcut: '3',
    description: 'Sprint & Backlog Planning',
  },
  {
    id: 'live',
    label: 'Live Deck',
    shortLabel: 'Live',
    icon: Radio,
    shortcut: '4',
    description: 'Live Flight Deck Telemetry',
  },
];

export const DASHBOARD_NAV_TABS: NavTabItem[] = PRIMARY_VIEW_TABS;

const SHORTCUT_TO_TAB: Record<string, PrimaryViewTabId> = Object.fromEntries(
  PRIMARY_VIEW_TABS.map((tab) => [tab.shortcut, tab.id])
) as Record<string, PrimaryViewTabId>;

/**
 * Resolves a single-key numeric shortcut ('1'..'4') to its primary dashboard view.
 */
export function getPrimaryViewShortcut(key: string): PrimaryViewTabId | null {
  return SHORTCUT_TO_TAB[key] ?? null;
}
