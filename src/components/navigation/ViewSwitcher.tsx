'use client';

import React, { useEffect, useRef } from 'react';
import { PRIMARY_VIEW_TABS, PrimaryViewTabId, DashboardTab } from '@/components/Navigation';

export interface ViewSwitcherProps {
  activeTab: DashboardTab | string;
  onTabChange: (tab: PrimaryViewTabId) => void;
  variant?: 'header' | 'compact';
  showShortcuts?: boolean;
  testId?: string;
  className?: string;
}

/**
 * Cohesive segmented primary view switcher supporting Kanban, Hierarchy Tree,
 * Sprint Planning, and Live Deck with WAI-ARIA roving keyboard navigation and shortcut hints.
 */
export function ViewSwitcher({
  activeTab,
  onTabChange,
  variant = 'header',
  showShortcuts = true,
  testId = 'top-view-tabs',
  className = '',
}: ViewSwitcherProps) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    const activeIndex = PRIMARY_VIEW_TABS.findIndex((t) => t.id === activeTab);
    if (activeIndex >= 0) {
      const btn = tabRefs.current[activeIndex];
      if (btn && typeof btn.scrollIntoView === 'function') {
        btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
  }, [activeTab]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const total = PRIMARY_VIEW_TABS.length;
    let nextIndex: number | null = null;

    if (e.key === 'ArrowRight') {
      nextIndex = (index + 1) % total;
    } else if (e.key === 'ArrowLeft') {
      nextIndex = (index - 1 + total) % total;
    } else if (e.key === 'Home') {
      nextIndex = 0;
    } else if (e.key === 'End') {
      nextIndex = total - 1;
    }

    if (nextIndex !== null) {
      e.preventDefault();
      const targetTab = PRIMARY_VIEW_TABS[nextIndex];
      onTabChange(targetTab.id);
      tabRefs.current[nextIndex]?.focus();
    }
  };

  const hasActivePrimaryTab = PRIMARY_VIEW_TABS.some((view) => view.id === activeTab);

  const containerClasses =
    variant === 'compact'
      ? 'flex items-center gap-1 bg-slate-900/95 border border-slate-800/90 p-1 rounded-xl text-xs shadow-inner overflow-x-auto no-scrollbar w-full min-w-0'
      : 'flex items-center gap-0.5 bg-slate-900/95 border border-slate-800/90 p-1 rounded-xl text-xs shadow-inner overflow-x-auto no-scrollbar min-w-0 flex-1';

  return (
    <div
      role="tablist"
      aria-label="Primary screen switcher"
      data-testid={testId}
      className={`${containerClasses} ${className}`.trim()}
    >
      {PRIMARY_VIEW_TABS.map((tab, index) => {
        const Icon = tab.icon;
        const isActive = activeTab === tab.id;
        return (
          <button
            key={tab.id}
            ref={(el) => {
              tabRefs.current[index] = el;
            }}
            type="button"
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive || (index === 0 && !hasActivePrimaryTab) ? 0 : -1}
            aria-label={tab.label}
            aria-keyshortcuts={tab.shortcut}
            data-testid={`view-switcher-tab-${tab.id}`}
            onClick={() => onTabChange(tab.id)}
            onKeyDown={(e) => handleKeyDown(e, index)}
            title={`${tab.label} (Press ${tab.shortcut})`}
            className={`group flex items-center justify-center gap-1.5 rounded-lg transition-all duration-150 shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70 ${
              variant === 'compact'
                ? 'flex-1 min-h-[34px] px-2.5 py-1.5'
                : 'px-2.5 xl:px-3 py-1.5'
            } ${
              isActive
                ? 'bg-emerald-500 text-slate-950 font-semibold shadow-sm shadow-emerald-500/25'
                : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/70 font-medium'
            }`}
          >
            <Icon className="w-3.5 h-3.5 shrink-0" />
            <span
              className={
                variant === 'compact'
                  ? 'whitespace-nowrap truncate'
                  : isActive
                  ? 'inline whitespace-nowrap truncate max-w-[88px] lg:max-w-none'
                  : 'hidden lg:inline whitespace-nowrap'
              }
            >
              {variant === 'compact' ? tab.shortLabel : tab.label}
            </span>
            {showShortcuts && (
              <kbd
                aria-hidden="true"
                data-testid={`view-switcher-shortcut-${tab.id}`}
                className={`hidden xl:inline-flex items-center justify-center min-w-[16px] h-4 px-1 text-[10px] font-mono rounded border leading-none transition-colors ${
                  isActive
                    ? 'bg-slate-950/15 text-slate-950 border-slate-950/25'
                    : 'bg-slate-800/90 text-slate-400 border-slate-700/80 group-hover:text-slate-200'
                }`}
              >
                {tab.shortcut}
              </kbd>
            )}
          </button>
        );
      })}
    </div>
  );
}
