'use client';

import React, { useState, useEffect, useCallback, useRef, createContext, useContext } from 'react';
import { PanelLeftClose, PanelLeftOpen, X } from 'lucide-react';

export interface WorkspaceShellRhnContextValue {
  rightWidth: number;
  isRightExpanded: boolean;
  isEffectiveRightExpanded: boolean;
  toggleRightExpand: () => void;
  setRightExpanded: (expanded: boolean) => void;
  setRightWidth: (width: number) => void;
  resetRightWidth: () => void;
}

const WorkspaceShellRhnContext = createContext<WorkspaceShellRhnContextValue | null>(null);

export function useWorkspaceShellRhn() {
  return useContext(WorkspaceShellRhnContext);
}

export interface WorkspaceShellProps {
  header?: React.ReactNode;
  leftPane?: React.ReactNode;
  centerPane: React.ReactNode;
  rightPane?: React.ReactNode;
  isLeftCollapsed?: boolean;
  onToggleLeftCollapse?: () => void;
  isMobileLeftOpen?: boolean;
  onToggleMobileLeft?: () => void;
  isRightOpen?: boolean;
  onCloseRight?: () => void;
  isRightExpanded?: boolean;
  onToggleRightExpand?: () => void;
  isKioskMode?: boolean;
  className?: string;
}

export const DEFAULT_LHN_WIDTH = 280;
export const MIN_LHN_WIDTH = 200;
export const MAX_LHN_WIDTH = 560;
export const MIN_CANVAS_WIDTH = 320;
export const MIN_EXPANDED_CANVAS_WIDTH = 240;
export const DEFAULT_RHN_WIDTH = 384;
export const MIN_RHN_WIDTH = 320;
export const MAX_RHN_WIDTH = 1120;
export const EXPANDED_RHN_THRESHOLD = 680;
const STORAGE_KEY_LHN_WIDTH = 'sunshade_lhn_width';
const STORAGE_KEY_RHN_WIDTH = 'sunshade_rhn_width';

export function WorkspaceShell({
  header,
  leftPane,
  centerPane,
  rightPane,
  isLeftCollapsed: externalIsLeftCollapsed,
  onToggleLeftCollapse: externalOnToggleLeftCollapse,
  isMobileLeftOpen: externalIsMobileLeftOpen,
  onToggleMobileLeft: externalOnToggleMobileLeft,
  isRightOpen = false,
  onCloseRight,
  isRightExpanded: externalIsRightExpanded,
  onToggleRightExpand: externalOnToggleRightExpand,
  isKioskMode = false,
  className = '',
}: WorkspaceShellProps) {
  const [internalIsLeftCollapsed, setInternalIsLeftCollapsed] = useState(false);
  const [internalIsMobileLeftOpen, setInternalIsMobileLeftOpen] = useState(false);
  // Initialize to defaults to prevent SSR hydration mismatch; hydrate from localStorage once on mount
  const [lhnWidth, setLhnWidth] = useState<number>(DEFAULT_LHN_WIDTH);
  const [isDraggingLhn, setIsDraggingLhn] = useState(false);

  const [rhnWidth, setRhnWidth] = useState<number>(DEFAULT_RHN_WIDTH);
  const [internalIsRightExpanded, setInternalIsRightExpanded] = useState(false);
  const [isDraggingRhn, setIsDraggingRhn] = useState(false);
  const [viewportWidth, setViewportWidth] = useState<number>(1440);
  const preExpandRhnWidthRef = useRef<number>(DEFAULT_RHN_WIDTH);
  const isDraggingRhnRef = useRef<boolean>(false);
  const rhnDragStartRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const isLeftCollapsed =
    externalIsLeftCollapsed !== undefined
      ? externalIsLeftCollapsed
      : internalIsLeftCollapsed;

  const isMobileLeftOpen =
    externalIsMobileLeftOpen !== undefined
      ? externalIsMobileLeftOpen
      : internalIsMobileLeftOpen;

  const isRightExpanded =
    externalIsRightExpanded !== undefined
      ? externalIsRightExpanded
      : internalIsRightExpanded;

  // Hydrate preferred widths from localStorage strictly once on mount (prevents resize/hydration oscillation)
  useEffect(() => {
    if (typeof window !== 'undefined') {
      setViewportWidth(window.innerWidth);
    }
    try {
      const savedLhn = localStorage.getItem(STORAGE_KEY_LHN_WIDTH);
      if (savedLhn) {
        const parsed = parseInt(savedLhn, 10);
        if (!isNaN(parsed) && parsed >= MIN_LHN_WIDTH) {
          setLhnWidth(Math.min(MAX_LHN_WIDTH, parsed));
        }
      }
      const savedRhn = localStorage.getItem(STORAGE_KEY_RHN_WIDTH);
      if (savedRhn) {
        const parsedRhn = parseInt(savedRhn, 10);
        if (!isNaN(parsedRhn) && parsedRhn >= MIN_RHN_WIDTH) {
          const clampedRhn = Math.min(MAX_RHN_WIDTH, parsedRhn);
          setRhnWidth(clampedRhn);
          preExpandRhnWidthRef.current =
            clampedRhn < EXPANDED_RHN_THRESHOLD ? clampedRhn : DEFAULT_RHN_WIDTH;
        }
      }
    } catch {}
  }, []);

  // Track viewport width changes in a single passive resize listener
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleResize = () => setViewportWidth(window.innerWidth);
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const hasLhn = Boolean(leftPane) && !isKioskMode;
  const isDesktopInspectorDocked = isRightOpen && Boolean(rightPane) && viewportWidth >= 1024;

  // Single-pass deterministic width allocation for LHN and RHN without mutating saved preferences
  const { effectiveLhnWidth, effectiveRhnWidth } = React.useMemo(() => {
    const targetLhn = !hasLhn
      ? 0
      : isLeftCollapsed
      ? 56
      : Math.min(MAX_LHN_WIDTH, Math.max(MIN_LHN_WIDTH, lhnWidth));

    const targetRhn = isRightExpanded
      ? Math.min(
          MAX_RHN_WIDTH,
          Math.max(EXPANDED_RHN_THRESHOLD, Math.min(920, Math.round(viewportWidth * 0.6)))
        )
      : Math.min(MAX_RHN_WIDTH, Math.max(MIN_RHN_WIDTH, rhnWidth));

    if (!isDesktopInspectorDocked) {
      const maxLhnOnly = Math.max(MIN_LHN_WIDTH, Math.min(MAX_LHN_WIDTH, viewportWidth - MIN_CANVAS_WIDTH));
      return {
        effectiveLhnWidth: !hasLhn ? 0 : isLeftCollapsed ? 56 : Math.min(maxLhnOnly, targetLhn),
        effectiveRhnWidth: targetRhn,
      };
    }

    const minCanvas = isRightExpanded ? MIN_EXPANDED_CANVAS_WIDTH : MIN_CANVAS_WIDTH;
    const available = Math.max(0, viewportWidth - minCanvas);

    if (!hasLhn) {
      return {
        effectiveLhnWidth: 0,
        effectiveRhnWidth: Math.max(MIN_RHN_WIDTH, Math.min(targetRhn, available)),
      };
    }

    if (isLeftCollapsed) {
      return {
        effectiveLhnWidth: 56,
        effectiveRhnWidth: Math.max(MIN_RHN_WIDTH, Math.min(targetRhn, available - 56)),
      };
    }

    if (targetLhn + targetRhn <= available) {
      return { effectiveLhnWidth: targetLhn, effectiveRhnWidth: targetRhn };
    }

    if (isDraggingLhn) {
      const rhn = Math.min(targetRhn, Math.max(MIN_RHN_WIDTH, available - MIN_LHN_WIDTH));
      const lhn = Math.max(MIN_LHN_WIDTH, Math.min(targetLhn, available - rhn));
      return { effectiveLhnWidth: lhn, effectiveRhnWidth: rhn };
    }

    if (isDraggingRhn) {
      const lhn = Math.min(targetLhn, Math.max(MIN_LHN_WIDTH, available - MIN_RHN_WIDTH));
      const rhn = Math.max(MIN_RHN_WIDTH, Math.min(targetRhn, available - lhn));
      return { effectiveLhnWidth: lhn, effectiveRhnWidth: rhn };
    }

    // Proportional allocation above minimum pane bounds when viewport shrinks
    const minTotal = MIN_LHN_WIDTH + MIN_RHN_WIDTH;
    const flexPool = Math.max(0, available - minTotal);
    const lhnFlex = Math.max(0, targetLhn - MIN_LHN_WIDTH);
    const rhnFlex = Math.max(0, targetRhn - MIN_RHN_WIDTH);
    const totalFlex = lhnFlex + rhnFlex;
    const allocatedLhn =
      totalFlex > 0 ? MIN_LHN_WIDTH + Math.floor((flexPool * lhnFlex) / totalFlex) : MIN_LHN_WIDTH;
    const allocatedRhn = Math.max(MIN_RHN_WIDTH, available - allocatedLhn);
    return { effectiveLhnWidth: allocatedLhn, effectiveRhnWidth: allocatedRhn };
  }, [
    hasLhn,
    isLeftCollapsed,
    lhnWidth,
    rhnWidth,
    isRightExpanded,
    isDesktopInspectorDocked,
    viewportWidth,
    isDraggingLhn,
    isDraggingRhn,
  ]);

  const getMaxRhnWidth = useCallback(
    (forExpanded = false) => {
      if (typeof window === 'undefined') return MAX_RHN_WIDTH;
      const windowWidth = window.innerWidth;
      const activeLhnWidth = hasLhn ? (isLeftCollapsed ? 56 : effectiveLhnWidth) : 0;
      const minCanvas = forExpanded ? MIN_EXPANDED_CANVAS_WIDTH : MIN_CANVAS_WIDTH;
      const available = windowWidth - activeLhnWidth - minCanvas;
      return Math.max(MIN_RHN_WIDTH, Math.min(MAX_RHN_WIDTH, available));
    },
    [hasLhn, isLeftCollapsed, effectiveLhnWidth]
  );

  const isEffectiveRightExpanded = isRightExpanded || effectiveRhnWidth >= EXPANDED_RHN_THRESHOLD;

  // Dynamically clamp maximum LHN sidebar width so canvas is never squeezed below MIN_CANVAS_WIDTH
  const getMaxLhnWidth = useCallback(() => {
    if (typeof window === 'undefined') return MAX_LHN_WIDTH;
    const windowWidth = window.innerWidth;
    const docked = isRightOpen && Boolean(rightPane) && windowWidth >= 1024;
    const activeRhnWidth = docked ? effectiveRhnWidth : 0;
    const reservedWidth = activeRhnWidth + MIN_CANVAS_WIDTH;
    const available = windowWidth - reservedWidth;
    return Math.max(MIN_LHN_WIDTH, Math.min(MAX_LHN_WIDTH, available));
  }, [isRightOpen, rightPane, effectiveRhnWidth]);

  useEffect(() => {
    if (!isDraggingLhn) return;

    const handlePointerMove = (e: MouseEvent | PointerEvent) => {
      const clientX =
        typeof e.clientX === 'number' && !isNaN(e.clientX)
          ? e.clientX
          : (e as any).touches?.[0]?.clientX;
      if (typeof clientX !== 'number' || isNaN(clientX)) return;

      const maxAllowed = getMaxLhnWidth();
      const clamped = Math.min(maxAllowed, Math.max(MIN_LHN_WIDTH, clientX));
      setLhnWidth(clamped);
    };

    const handlePointerUp = (e: MouseEvent | PointerEvent) => {
      const clientX =
        typeof e.clientX === 'number' && !isNaN(e.clientX)
          ? e.clientX
          : (e as any).touches?.[0]?.clientX;
      if (typeof clientX === 'number' && !isNaN(clientX)) {
        const maxAllowed = getMaxLhnWidth();
        const finalWidth = Math.min(maxAllowed, Math.max(MIN_LHN_WIDTH, clientX));
        setLhnWidth(finalWidth);
        try {
          localStorage.setItem(STORAGE_KEY_LHN_WIDTH, String(finalWidth));
        } catch {}
      }
      setIsDraggingLhn(false);
    };

    document.body.classList.add('select-none');
    document.body.style.cursor = 'col-resize';

    window.addEventListener('mousemove', handlePointerMove);
    window.addEventListener('mouseup', handlePointerUp);
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);

    return () => {
      document.body.classList.remove('select-none');
      document.body.style.cursor = '';
      window.removeEventListener('mousemove', handlePointerMove);
      window.removeEventListener('mouseup', handlePointerUp);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
    };
  }, [isDraggingLhn, getMaxLhnWidth]);

  useEffect(() => {
    if (!isDraggingRhn) return;

    const computeDraggedRhnWidth = (clientX: number) => {
      const start = rhnDragStartRef.current;
      const rawWidth = start
        ? start.startWidth + (start.startX - clientX)
        : (typeof window !== 'undefined' ? window.innerWidth - clientX : DEFAULT_RHN_WIDTH);
      const maxAllowed = getMaxRhnWidth(rawWidth >= EXPANDED_RHN_THRESHOLD);
      return Math.min(maxAllowed, Math.max(MIN_RHN_WIDTH, Math.round(rawWidth)));
    };

    const handlePointerMove = (e: MouseEvent | PointerEvent) => {
      const clientX =
        typeof e.clientX === 'number' && !isNaN(e.clientX)
          ? e.clientX
          : (e as any).touches?.[0]?.clientX;
      if (typeof clientX !== 'number' || isNaN(clientX)) return;

      const clamped = computeDraggedRhnWidth(clientX);
      setRhnWidth(clamped);
      if (externalIsRightExpanded === undefined) {
        if (clamped < EXPANDED_RHN_THRESHOLD && internalIsRightExpanded) {
          setInternalIsRightExpanded(false);
        }
      }
    };

    const handlePointerUp = (e: MouseEvent | PointerEvent) => {
      const clientX =
        typeof e.clientX === 'number' && !isNaN(e.clientX)
          ? e.clientX
          : (e as any).touches?.[0]?.clientX;
      if (typeof clientX === 'number' && !isNaN(clientX)) {
        const finalWidth = computeDraggedRhnWidth(clientX);
        setRhnWidth(finalWidth);
        if (finalWidth < EXPANDED_RHN_THRESHOLD) {
          preExpandRhnWidthRef.current = finalWidth;
        }
        try {
          localStorage.setItem(STORAGE_KEY_RHN_WIDTH, String(finalWidth));
        } catch {}
      }
      isDraggingRhnRef.current = false;
      rhnDragStartRef.current = null;
      setIsDraggingRhn(false);
    };

    document.body.classList.add('select-none');
    document.body.style.cursor = 'col-resize';

    window.addEventListener('mousemove', handlePointerMove);
    window.addEventListener('mouseup', handlePointerUp);
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);

    return () => {
      document.body.classList.remove('select-none');
      document.body.style.cursor = '';
      window.removeEventListener('mousemove', handlePointerMove);
      window.removeEventListener('mouseup', handlePointerUp);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
    };
  }, [isDraggingRhn, getMaxRhnWidth, externalIsRightExpanded, internalIsRightExpanded]);

  const startDragging = (e: React.MouseEvent | React.PointerEvent) => {
    e.preventDefault();
    setIsDraggingLhn(true);
  };

  const startDraggingRhn = (e: React.MouseEvent | React.PointerEvent) => {
    e.preventDefault();
    if (isDraggingRhnRef.current) return;
    const clientX =
      typeof e.clientX === 'number' && !isNaN(e.clientX)
        ? e.clientX
        : (e as any).touches?.[0]?.clientX ?? 0;
    const startWidth = effectiveRhnWidth;
    if (isRightExpanded && externalIsRightExpanded === undefined) {
      setRhnWidth(startWidth);
      setInternalIsRightExpanded(false);
    }
    isDraggingRhnRef.current = true;
    rhnDragStartRef.current = { startX: clientX, startWidth };
    setIsDraggingRhn(true);
  };

  const handleSplitterKeyDown = (e: React.KeyboardEvent) => {
    const maxAllowed = getMaxLhnWidth();
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const newWidth = Math.max(MIN_LHN_WIDTH, effectiveLhnWidth - 10);
      setLhnWidth(newWidth);
      try {
        localStorage.setItem(STORAGE_KEY_LHN_WIDTH, String(newWidth));
      } catch {}
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      const newWidth = Math.min(maxAllowed, effectiveLhnWidth + 10);
      setLhnWidth(newWidth);
      try {
        localStorage.setItem(STORAGE_KEY_LHN_WIDTH, String(newWidth));
      } catch {}
    }
  };

  const handleRhnSplitterKeyDown = (e: React.KeyboardEvent) => {
    const maxAllowed = getMaxRhnWidth(true);
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const newWidth = Math.min(maxAllowed, effectiveRhnWidth + 10);
      if (isRightExpanded && externalIsRightExpanded === undefined) {
        setInternalIsRightExpanded(false);
      }
      setRhnWidth(newWidth);
      if (newWidth < EXPANDED_RHN_THRESHOLD) {
        preExpandRhnWidthRef.current = newWidth;
      }
      try {
        localStorage.setItem(STORAGE_KEY_RHN_WIDTH, String(newWidth));
      } catch {}
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      const newWidth = Math.max(MIN_RHN_WIDTH, effectiveRhnWidth - 10);
      if (isRightExpanded && externalIsRightExpanded === undefined) {
        setInternalIsRightExpanded(false);
      }
      setRhnWidth(newWidth);
      if (newWidth < EXPANDED_RHN_THRESHOLD) {
        preExpandRhnWidthRef.current = newWidth;
      }
      try {
        localStorage.setItem(STORAGE_KEY_RHN_WIDTH, String(newWidth));
      } catch {}
    }
  };

  const handleResetRhnWidth = useCallback(() => {
    if (externalIsRightExpanded === undefined) {
      setInternalIsRightExpanded(false);
    }
    setRhnWidth(DEFAULT_RHN_WIDTH);
    preExpandRhnWidthRef.current = DEFAULT_RHN_WIDTH;
    try {
      localStorage.setItem(STORAGE_KEY_RHN_WIDTH, String(DEFAULT_RHN_WIDTH));
    } catch {}
  }, [externalIsRightExpanded]);

  const setRightExpandedState = useCallback(
    (nextExpanded: boolean) => {
      if (externalIsRightExpanded !== undefined) {
        if (nextExpanded !== externalIsRightExpanded) {
          externalOnToggleRightExpand?.();
        }
        return;
      }

      if (nextExpanded) {
        if (rhnWidth < EXPANDED_RHN_THRESHOLD) {
          preExpandRhnWidthRef.current = rhnWidth;
        }
        setInternalIsRightExpanded(true);
      } else {
        setInternalIsRightExpanded(false);
        const restored =
          preExpandRhnWidthRef.current >= MIN_RHN_WIDTH &&
          preExpandRhnWidthRef.current < EXPANDED_RHN_THRESHOLD
            ? preExpandRhnWidthRef.current
            : DEFAULT_RHN_WIDTH;
        setRhnWidth(restored);
        try {
          localStorage.setItem(STORAGE_KEY_RHN_WIDTH, String(restored));
        } catch {}
      }
    },
    [externalIsRightExpanded, externalOnToggleRightExpand, rhnWidth]
  );

  const toggleRightExpand = useCallback(() => {
    if (externalIsRightExpanded !== undefined) {
      externalOnToggleRightExpand?.();
      return;
    }
    if (isEffectiveRightExpanded) {
      setRightExpandedState(false);
    } else {
      setRightExpandedState(true);
    }
  }, [externalIsRightExpanded, externalOnToggleRightExpand, isEffectiveRightExpanded, setRightExpandedState]);

  const updateRightWidth = useCallback(
    (width: number) => {
      const maxAllowed = getMaxRhnWidth(width >= EXPANDED_RHN_THRESHOLD);
      const clamped = Math.min(maxAllowed, Math.max(MIN_RHN_WIDTH, Math.round(width)));
      if (externalIsRightExpanded === undefined) {
        setInternalIsRightExpanded(false);
      }
      setRhnWidth(clamped);
      if (clamped < EXPANDED_RHN_THRESHOLD) {
        preExpandRhnWidthRef.current = clamped;
      }
      try {
        localStorage.setItem(STORAGE_KEY_RHN_WIDTH, String(clamped));
      } catch {}
    },
    [getMaxRhnWidth, externalIsRightExpanded]
  );

  // Intelligent Drawer Arbitration (TASK-TRK-3PANE-CONTAINER-RESPONSIVENESS)
  // When user opens docked RHN inspector on screens 1024px-1440px (or expands RHN when space requires it),
  // auto-collapse LHN to icon rail. On screens < 1024px, the inspector is an overlay, so LHN docking does not compete with canvas.
  // When RHN inspector closes, restore previous user preference unless overridden.
  const userLeftCollapsedPrefRef = React.useRef<boolean>(false);
  const wasAutoCollapsedRef = React.useRef<boolean>(false);
  const prevIsRightOpenRef = React.useRef<boolean>(isRightOpen);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const isNarrowDockedViewport = window.innerWidth >= 1024 && window.innerWidth < 1440;
    const isDockedViewport = window.innerWidth >= 1024;
    const needsCollapseForExpanded =
      isDockedViewport &&
      isRightOpen &&
      Boolean(rightPane) &&
      isEffectiveRightExpanded &&
      window.innerWidth - lhnWidth - MIN_EXPANDED_CANVAS_WIDTH < EXPANDED_RHN_THRESHOLD;
    const wasJustOpened = isRightOpen && !prevIsRightOpenRef.current;
    const wasJustClosed = !isRightOpen && prevIsRightOpenRef.current;
    prevIsRightOpenRef.current = isRightOpen;

    if (((wasJustOpened && Boolean(rightPane) && isNarrowDockedViewport) || needsCollapseForExpanded)) {
      if (!isLeftCollapsed) {
        userLeftCollapsedPrefRef.current = false;
        wasAutoCollapsedRef.current = true;
        if (externalOnToggleLeftCollapse) {
          externalOnToggleLeftCollapse();
        } else {
          setInternalIsLeftCollapsed(true);
        }
      }
    } else if (wasJustClosed && wasAutoCollapsedRef.current) {
      wasAutoCollapsedRef.current = false;
      if (!userLeftCollapsedPrefRef.current && isLeftCollapsed) {
        if (externalOnToggleLeftCollapse) {
          externalOnToggleLeftCollapse();
        } else {
          setInternalIsLeftCollapsed(false);
        }
      }
    }
  }, [isRightOpen, Boolean(rightPane), isLeftCollapsed, externalOnToggleLeftCollapse, isEffectiveRightExpanded, lhnWidth]);

  const handleToggleLeft = () => {
    wasAutoCollapsedRef.current = false;
    userLeftCollapsedPrefRef.current = !isLeftCollapsed;
    if (externalOnToggleLeftCollapse) {
      externalOnToggleLeftCollapse();
    } else {
      setInternalIsLeftCollapsed((prev) => !prev);
    }
  };

  const handleToggleMobileLeft = () => {
    if (externalOnToggleMobileLeft) {
      externalOnToggleMobileLeft();
    } else {
      setInternalIsMobileLeftOpen((prev) => !prev);
    }
  };

  // Dismiss the mobile LHN drawer on Escape
  useEffect(() => {
    if (!isMobileLeftOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') handleToggleMobileLeft();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMobileLeftOpen, externalOnToggleMobileLeft]);

  const rhnContextValue: WorkspaceShellRhnContextValue = {
    rightWidth: effectiveRhnWidth,
    isRightExpanded,
    isEffectiveRightExpanded,
    toggleRightExpand,
    setRightExpanded: setRightExpandedState,
    setRightWidth: updateRightWidth,
    resetRightWidth: handleResetRhnWidth,
  };

  return (
    <WorkspaceShellRhnContext.Provider value={rhnContextValue}>
      <div
        data-testid="workspace-shell"
        className={`h-[100dvh] w-full flex flex-col overflow-hidden bg-[#090d16] text-slate-100 ${className}`}
      >
      {/* ── Top Header Bar (Fixed, shrink-0) ── */}
      {header && !isKioskMode && (
        <div data-testid="workspace-header" className="shrink-0 w-full z-30">
          {header}
        </div>
      )}

      {/* ── Three-Pane Body Row ── */}
      <div className="flex-1 min-h-0 w-full flex flex-row overflow-hidden relative">
        {/* ── Left Pane (LHN) ── */}
        {leftPane && !isKioskMode && (
          <aside
            data-testid="workspace-lhn"
            style={{ width: isLeftCollapsed ? 56 : effectiveLhnWidth }}
            className={`hidden md:flex flex-col border-r border-slate-800 bg-slate-950/70 shrink-0 overflow-hidden relative ${
              isDraggingLhn ? 'transition-none select-none' : 'transition-[width] duration-200 ease-in-out'
            } ${isLeftCollapsed ? 'w-14' : ''}`}
          >
            {/* Collapse / Expand rail toggle bar */}
            <div
              className={`flex items-center ${
                isLeftCollapsed ? 'justify-center' : 'justify-end'
              } px-2 py-1.5 border-b border-slate-800/60 bg-slate-900/40 shrink-0`}
            >
              <button
                type="button"
                onClick={handleToggleLeft}
                aria-label={isLeftCollapsed ? 'Expand navigation tree' : 'Collapse navigation tree'}
                className="p-1 rounded text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 transition-colors"
                title={isLeftCollapsed ? 'Expand sidebar' : 'Collapse to icon rail'}
              >
                {isLeftCollapsed ? (
                  <PanelLeftOpen className="w-4 h-4" />
                ) : (
                  <PanelLeftClose className="w-4 h-4" />
                )}
              </button>
            </div>

            {/* Scrollable Tree Container */}
            <div className="flex-1 min-h-0 min-w-0 overflow-y-auto custom-scrollbar flex flex-col">
              {leftPane}
            </div>

            {/* Interactive Resizable Splitter Handle */}
            {!isLeftCollapsed && (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-valuenow={effectiveLhnWidth}
                aria-valuemin={MIN_LHN_WIDTH}
                aria-valuemax={MAX_LHN_WIDTH}
                aria-label="Resize Left Navigation"
                tabIndex={0}
                data-testid="workspace-lhn-splitter"
                onPointerDown={startDragging}
                onMouseDown={startDragging}
                onKeyDown={handleSplitterKeyDown}
                className={`absolute top-0 right-0 w-1.5 h-full cursor-col-resize z-30 transition-colors group touch-none ${
                  isDraggingLhn ? 'bg-emerald-500' : 'hover:bg-emerald-500/50'
                }`}
                title="Drag to resize sidebar width"
              >
                <div
                  className={`w-0.5 h-full mx-auto transition-colors ${
                    isDraggingLhn ? 'bg-emerald-400' : 'group-hover:bg-emerald-400/80'
                  }`}
                />
              </div>
            )}
          </aside>
        )}

        {/* ── Middle Pane (Central Canvas) ── */}
        <main
          data-testid="workspace-canvas"
          className="flex-1 min-w-0 flex flex-col overflow-hidden relative [container-type:inline-size] [container-name:central-stage]"
          style={{ containerType: 'inline-size', containerName: 'central-stage' }}
        >
          <div className="flex-1 min-h-0 min-w-0 overflow-y-auto custom-scrollbar flex flex-col">
            {centerPane}
          </div>
        </main>

        {/* ── Right Pane (RHN Drawer) ── */}
        {isRightOpen && rightPane && (
          <>
            {/* Desktop wide-screen docked pane (>= 1024px / lg) - non-blocking inline pinned pane */}
            <aside
              data-testid="workspace-rhn-docked"
              data-expanded={isEffectiveRightExpanded ? 'true' : 'false'}
              style={{ width: effectiveRhnWidth }}
              className={`hidden lg:flex w-96 shrink-0 border-l border-slate-800 bg-slate-900/90 backdrop-blur-md flex-col overflow-hidden relative z-20 ${
                isDraggingRhn ? 'transition-none select-none' : 'transition-[width] duration-200 ease-in-out'
              }`}
            >
              {/* Interactive Resizable Splitter Handle (Left Edge) */}
              <div
                role="separator"
                aria-orientation="vertical"
                aria-valuenow={effectiveRhnWidth}
                aria-valuemin={MIN_RHN_WIDTH}
                aria-valuemax={getMaxRhnWidth(true)}
                aria-label="Resize Inspector Pane"
                tabIndex={0}
                data-testid="workspace-rhn-splitter"
                onPointerDown={startDraggingRhn}
                onMouseDown={startDraggingRhn}
                onKeyDown={handleRhnSplitterKeyDown}
                onDoubleClick={handleResetRhnWidth}
                className={`absolute top-0 left-0 w-1.5 h-full cursor-col-resize z-30 transition-colors group touch-none flex items-center justify-center ${
                  isDraggingRhn ? 'bg-emerald-500/80' : 'hover:bg-emerald-500/40'
                }`}
                title="Drag to resize inspector width (double-click to reset)"
              >
                <div
                  className={`w-0.5 h-full mx-auto transition-colors ${
                    isDraggingRhn ? 'bg-emerald-400' : 'group-hover:bg-emerald-400/80'
                  }`}
                />
                <div
                  aria-hidden="true"
                  className={`absolute top-1/2 -translate-y-1/2 w-1 h-8 rounded-full transition-colors pointer-events-none ${
                    isDraggingRhn
                      ? 'bg-emerald-300'
                      : 'bg-slate-600/60 group-hover:bg-emerald-300/90'
                  }`}
                />
              </div>

              <div className="flex-1 min-h-0 min-w-0 overflow-y-auto custom-scrollbar flex flex-col">
                {rightPane}
              </div>
            </aside>

            {/* Mobile / Tablet slide-over overlay (< 1024px / lg) with isolated pointer events */}
            <div
              data-testid="workspace-rhn-overlay"
              data-expanded={isEffectiveRightExpanded ? 'true' : 'false'}
              className={`lg:hidden fixed inset-y-0 right-0 z-40 ${
                isEffectiveRightExpanded ? 'w-full sm:w-[min(92vw,840px)]' : 'w-full sm:w-[420px]'
              } max-w-full bg-slate-900/95 border-l border-slate-800 shadow-2xl backdrop-blur-md flex flex-col overflow-hidden top-14 pointer-events-auto transition-[width] duration-200 ease-in-out`}
            >
              <div className="flex-1 min-h-0 min-w-0 overflow-y-auto custom-scrollbar flex flex-col">
                {rightPane}
              </div>
            </div>

            {/* Backdrop: hidden on desktop & tablet (>= 768px / md), rendered only for mobile (< 768px) */}
            <div
              data-testid="workspace-rhn-backdrop"
              onClick={onCloseRight}
              className="md:hidden fixed inset-0 z-30 bg-black/60 backdrop-blur-xs top-14"
              aria-hidden="true"
            />
          </>
        )}

        {/* Mobile Left Navigation Trigger (< md) — shown only when no header provides toggle */}
        {leftPane && !isKioskMode && !header && (
          <button
            type="button"
            data-testid="workspace-lhn-mobile-trigger"
            onClick={handleToggleMobileLeft}
            className="md:hidden fixed bottom-4 left-4 z-30 flex items-center gap-1.5 px-3 py-2 rounded-full bg-slate-800/90 hover:bg-slate-700 text-slate-200 border border-slate-700/80 shadow-lg text-xs font-medium backdrop-blur-md transition-colors"
            aria-label="Toggle navigation drawer"
          >
            <PanelLeftOpen className="w-4 h-4 text-indigo-400" />
            <span>Navigation</span>
          </button>
        )}

        {/* Mobile Left Navigation Drawer (< md) */}
        {leftPane && isMobileLeftOpen && (
          <>
            <div
              data-testid="workspace-lhn-mobile-overlay"
              className="md:hidden fixed inset-y-0 left-0 z-50 w-72 max-w-[85vw] bg-slate-950 border-r border-slate-800 shadow-2xl flex flex-col overflow-hidden"
            >
              <div className="flex items-center justify-between px-3 py-2.5 border-b border-slate-800 bg-slate-900/50 shrink-0">
                <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">Navigation</span>
                <button
                  type="button"
                  onClick={handleToggleMobileLeft}
                  className="p-1 rounded text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 transition-colors"
                  aria-label="Close navigation drawer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="flex-1 min-h-0 min-w-0 overflow-y-auto custom-scrollbar flex flex-col">
                {leftPane}
              </div>
            </div>
            <div
              data-testid="workspace-lhn-mobile-backdrop"
              onClick={handleToggleMobileLeft}
              className="md:hidden fixed inset-0 z-40 bg-black/60 backdrop-blur-xs"
              aria-hidden="true"
            />
          </>
        )}
      </div>
    </div>
    </WorkspaceShellRhnContext.Provider>
  );
}
