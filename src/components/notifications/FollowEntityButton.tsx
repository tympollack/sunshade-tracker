'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Bell, BellRing, Check, Loader2, X } from 'lucide-react';
import {
  ALL_SUBSCRIPTION_EVENTS,
  DEFAULT_SUBSCRIPTION_EVENTS,
  SUBSCRIPTION_URGENCY_OPTIONS,
  type SubscriptionEventType,
  type SubscriptionScope,
  type SubscriptionUrgency,
} from '@/types/subscriptions';
import {
  getEntitySubscriptionStateAction,
  toggleEntitySubscriptionAction,
} from '@/app/actions/subscriptionActions';

export interface FollowEntityButtonProps {
  tenantSlug: string;
  scope: SubscriptionScope;
  targetId: string;
  initialSubscribed?: boolean;
  initialFollowerCount?: number;
  initialEvents?: SubscriptionEventType[];
  initialUrgency?: SubscriptionUrgency;
  disabled?: boolean;
  className?: string;
}

export function FollowEntityButton({
  tenantSlug,
  scope,
  targetId,
  initialSubscribed = false,
  initialFollowerCount = 0,
  initialEvents = DEFAULT_SUBSCRIPTION_EVENTS,
  initialUrgency = 'TIER_2_DIGEST',
  disabled = false,
  className = '',
}: FollowEntityButtonProps) {
  const [subscribed, setSubscribed] = useState(initialSubscribed);
  const [followerCount, setFollowerCount] = useState(initialFollowerCount);
  const [selectedEvents, setSelectedEvents] = useState<SubscriptionEventType[]>(initialEvents);
  const [urgency, setUrgency] = useState<SubscriptionUrgency>(initialUrgency);
  const [canSubscribe, setCanSubscribe] = useState(true);
  const [isOpen, setIsOpen] = useState(false);
  const [isPending, setIsPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mounted, setMounted] = useState(false);
  const [coords, setCoords] = useState<{
    top?: number;
    bottom?: number;
    right: number;
    maxHeight: number;
  } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!tenantSlug || !targetId) return;

    getEntitySubscriptionStateAction(tenantSlug, scope, targetId)
      .then((res) => {
        if (cancelled || !res.success) return;
        setSubscribed(res.state.subscribed);
        setFollowerCount(res.state.followerCount);
        setSelectedEvents(res.state.subscribedEvents);
        setUrgency(res.state.urgencyPreference);
        setCanSubscribe(res.state.canSubscribe);
      })
      .catch(() => {
        // Keep initial state silently
      });

    return () => {
      cancelled = true;
    };
  }, [tenantSlug, scope, targetId]);

  const updatePosition = useCallback(() => {
    if (!triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const pad = 12;
    const gap = 8;
    const spaceBelow = window.innerHeight - rect.bottom - gap - pad;
    const spaceAbove = rect.top - gap - pad;
    const right = Math.max(pad, window.innerWidth - rect.right);

    if (spaceBelow < 260 && spaceAbove > spaceBelow) {
      setCoords({
        bottom: Math.max(pad, window.innerHeight - rect.top + gap),
        right,
        maxHeight: Math.max(160, spaceAbove),
      });
    } else {
      setCoords({
        top: Math.max(pad, rect.bottom + gap),
        right,
        maxHeight: Math.max(160, Math.min(window.innerHeight - pad * 2, spaceBelow)),
      });
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    updatePosition();

    const handleOutsideClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        triggerRef.current &&
        !triggerRef.current.contains(target) &&
        popoverRef.current &&
        !popoverRef.current.contains(target)
      ) {
        setIsOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setIsOpen(false);
      }
    };

    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, updatePosition]);

  const handleToggleFollow = async () => {
    if (disabled || !canSubscribe || isPending) return;
    setError(null);

    const prevSubscribed = subscribed;
    const prevCount = followerCount;
    const nextSubscribed = !prevSubscribed;

    // Optimistic UI update immediately before network round-trip
    setSubscribed(nextSubscribed);
    setFollowerCount(Math.max(0, prevCount + (nextSubscribed ? 1 : -1)));
    setIsPending(true);

    try {
      const res = await toggleEntitySubscriptionAction(tenantSlug, {
        scope,
        targetId,
        urgencyPreference: urgency,
        subscribedEvents: selectedEvents,
      });

      if (!res.success) {
        // Roll back optimistic state on error
        setSubscribed(prevSubscribed);
        setFollowerCount(prevCount);
        setError(res.error || 'Could not update follow status.');
        return;
      }

      if (typeof res.subscribed === 'boolean' && res.subscribed !== nextSubscribed) {
        setSubscribed(res.subscribed);
        setFollowerCount(Math.max(0, prevCount + (res.subscribed ? 1 : -1)));
      }
    } catch (err: any) {
      setSubscribed(prevSubscribed);
      setFollowerCount(prevCount);
      setError(err?.message || 'Network error updating follow status.');
    } finally {
      setIsPending(false);
    }
  };

  const handleToggleEvent = async (eventType: SubscriptionEventType) => {
    const exists = selectedEvents.includes(eventType);
    const nextEvents = exists
      ? selectedEvents.filter((e) => e !== eventType)
      : [...selectedEvents, eventType];

    if (nextEvents.length === 0) return;

    const prevEvents = selectedEvents;
    setSelectedEvents(nextEvents);
    setError(null);

    if (subscribed && canSubscribe && !disabled) {
      const res = await toggleEntitySubscriptionAction(tenantSlug, {
        scope,
        targetId,
        urgencyPreference: urgency,
        subscribedEvents: nextEvents,
        updatePreferencesOnly: true,
      });
      if (!res.success) {
        setSelectedEvents(prevEvents);
        setError(res.error || 'Failed to save event filter.');
      }
    }
  };

  const handleSelectUrgency = async (nextUrgency: SubscriptionUrgency) => {
    const prevUrgency = urgency;
    setUrgency(nextUrgency);
    setError(null);

    if (subscribed && canSubscribe && !disabled) {
      const res = await toggleEntitySubscriptionAction(tenantSlug, {
        scope,
        targetId,
        urgencyPreference: nextUrgency,
        subscribedEvents: selectedEvents,
        updatePreferencesOnly: true,
      });
      if (!res.success) {
        setUrgency(prevUrgency);
        setError(res.error || 'Failed to save delivery tier.');
      }
    }
  };

  const buttonClasses = subscribed
    ? 'border-cyan-500 bg-cyan-950/40 text-cyan-200 hover:bg-cyan-900/50'
    : 'border-slate-800 bg-transparent text-slate-400 hover:border-slate-700 hover:text-slate-200';

  return (
    <div className={`relative inline-flex items-center ${className}`}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setIsOpen((prev) => !prev)}
        disabled={disabled}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        data-testid="follow-entity-button"
        data-following={subscribed ? 'true' : 'false'}
        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${buttonClasses}`}
        title={subscribed ? 'Following — manage alerts' : 'Follow for updates'}
      >
        {subscribed ? (
          <BellRing className="w-3.5 h-3.5 text-cyan-300 shrink-0" />
        ) : (
          <Bell className="w-3.5 h-3.5 shrink-0" />
        )}
        <span className="hidden sm:inline">{subscribed ? 'Following' : 'Follow'}</span>
        <span
          data-testid="follow-entity-count"
          className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono ${
            subscribed ? 'bg-cyan-500/20 text-cyan-200' : 'bg-slate-800 text-slate-300'
          }`}
        >
          {followerCount}
        </span>
      </button>

      {isOpen &&
        mounted &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label="Follow notification preferences"
            data-testid="follow-entity-popover"
            style={{
              position: 'fixed',
              top: coords?.top !== undefined ? `${coords.top}px` : undefined,
              bottom: coords?.bottom !== undefined ? `${coords.bottom}px` : undefined,
              right: coords ? `${coords.right}px` : undefined,
              maxHeight: coords ? `${coords.maxHeight}px` : 'calc(100dvh - 24px)',
            }}
            className="w-72 max-w-[calc(100vw-24px)] overflow-y-auto overscroll-contain rounded-xl bg-slate-900 border border-slate-700/80 shadow-2xl z-[110] p-4 space-y-4 text-slate-100"
          >
            <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
              <div>
                <h4 className="text-xs font-bold uppercase tracking-wider text-white">
                  Event Alerts
                </h4>
                <p className="text-[11px] text-slate-400">
                  Scope: <span className="font-mono text-slate-300">{scope}</span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                className="p-1 rounded text-slate-400 hover:text-white hover:bg-slate-800"
                aria-label="Close follow preferences"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            {error && (
              <div
                role="alert"
                data-testid="follow-entity-error"
                className="p-2 rounded-lg bg-red-950/60 border border-red-800/60 text-[11px] text-red-200"
              >
                {error}
              </div>
            )}

            {/* Event Checkboxes */}
            <fieldset className="space-y-2">
              <legend className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1">
                Subscribed Events
              </legend>
              {ALL_SUBSCRIPTION_EVENTS.map((ev) => {
                const checked = selectedEvents.includes(ev.key);
                return (
                  <label
                    key={ev.key}
                    className="flex items-start gap-2 text-xs cursor-pointer hover:bg-slate-800/50 rounded-md p-1 -mx-1"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled || !canSubscribe}
                      onChange={() => handleToggleEvent(ev.key)}
                      data-testid={`follow-event-${ev.key}`}
                      className="mt-0.5 rounded border-slate-700 bg-slate-950 text-cyan-500 focus:ring-cyan-500/40"
                    />
                    <span className="leading-tight">
                      <span className="font-medium text-slate-200 block">{ev.label}</span>
                      <span className="text-[10px] text-slate-500">{ev.description}</span>
                    </span>
                  </label>
                );
              })}
            </fieldset>

            {/* Delivery Tier Radio Selector */}
            <fieldset className="space-y-1.5 border-t border-slate-800 pt-3">
              <legend className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1">
                Delivery Tier
              </legend>
              {SUBSCRIPTION_URGENCY_OPTIONS.map((opt) => (
                <label
                  key={opt.value}
                  className={`flex items-start gap-2 text-xs cursor-pointer rounded-lg p-1.5 border transition-colors ${
                    urgency === opt.value
                      ? 'border-cyan-500/50 bg-cyan-950/30 text-cyan-100'
                      : 'border-transparent hover:bg-slate-800/50 text-slate-300'
                  }`}
                >
                  <input
                    type="radio"
                    name={`urgency-${scope}-${targetId}`}
                    value={opt.value}
                    checked={urgency === opt.value}
                    disabled={disabled || !canSubscribe}
                    onChange={() => handleSelectUrgency(opt.value)}
                    data-testid={`follow-tier-${opt.value}`}
                    className="mt-0.5 text-cyan-500 focus:ring-cyan-500/40"
                  />
                  <span className="leading-tight">
                    <span className="font-medium block">{opt.label}</span>
                    <span className="text-[10px] text-slate-400">{opt.description}</span>
                  </span>
                </label>
              ))}
            </fieldset>

            <button
              type="button"
              onClick={handleToggleFollow}
              disabled={disabled || !canSubscribe || isPending}
              data-testid="follow-toggle-submit-btn"
              className={`w-full py-2 px-3 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 ${
                subscribed
                  ? 'bg-slate-800 hover:bg-red-950/70 text-slate-200 hover:text-red-200 border border-slate-700 hover:border-red-700/60'
                  : 'bg-cyan-500 hover:bg-cyan-400 text-slate-950'
              }`}
            >
              {isPending ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : subscribed ? (
                <Check className="w-3.5 h-3.5 text-cyan-300" />
              ) : (
                <Bell className="w-3.5 h-3.5" />
              )}
              <span>
                {!canSubscribe
                  ? 'Sign in to Follow'
                  : subscribed
                  ? 'Unfollow'
                  : 'Follow Entity'}
              </span>
            </button>
          </div>,
          document.body
        )}
    </div>
  );
}
