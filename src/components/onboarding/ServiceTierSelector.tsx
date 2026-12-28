'use client';

import React, { useRef } from 'react';
import { ShieldCheck, Compass, Wrench, Sparkles } from 'lucide-react';
import type { ServiceTierLevel } from '@/types/tracker';
import { SERVICE_TIER_DEFAULT_SLA_HOURS } from '@/lib/dynamic-schema';

export interface ServiceTierOption {
  id: ServiceTierLevel;
  tierLabel: string;
  title: string;
  subtitle: string;
  badge: string;
  description: string;
  slaSummary: string;
  highlights: string[];
  icon: 'sovereign' | 'catalyst' | 'fractional';
}

export const SERVICE_TIER_OPTIONS: ServiceTierOption[] = [
  {
    id: 'tier_1_sovereign',
    tierLabel: 'Tier 1',
    title: 'Sovereign Canopy',
    subtitle: 'Community / Self-Serve',
    badge: 'Autonomous',
    description:
      'Full access to tracker boards, hierarchical trees, and reverse efficiency invoicing. Self-guided setup.',
    slaSummary: 'Self-serve · Async community support',
    highlights: [
      'Automated efficiency reporting',
      'Self-guided onboarding & templates',
    ],
    icon: 'sovereign',
  },
  {
    id: 'tier_2_catalyst',
    tierLabel: 'Tier 2',
    title: 'Operational Catalyst',
    subtitle: 'Diagnostic Audit',
    badge: 'Sprint / Audit',
    description:
      'Structured technical debt diagnostic, 48-hour SLA asynchronous brief, and architectural problem breakdown.',
    slaSummary: `${SERVICE_TIER_DEFAULT_SLA_HOURS.tier_2_catalyst}-hour async SLA · Priority triage`,
    highlights: [
      '2-week technical audit sprint',
      'Priority issue triage & brief',
    ],
    icon: 'catalyst',
  },
  {
    id: 'tier_3_fractional',
    tierLabel: 'Tier 3',
    title: 'Fractional Architecture',
    subtitle: 'Embedded Retainer',
    badge: 'Advisory Retainer',
    description:
      'Continuous architectural oversight, priority webhook pipelines, and weekly roadmap synchronization.',
    slaSummary: `${SERVICE_TIER_DEFAULT_SLA_HOURS.tier_3_fractional}-hour async SLA · Weekly roadmap sync`,
    highlights: [
      'Weekly async Loom digests',
      'Custom webhook priority routing',
    ],
    icon: 'fractional',
  },
];

function renderTierIcon(icon: ServiceTierOption['icon'], selected: boolean) {
  const colorClass = selected ? 'text-amber-400' : 'text-slate-400';
  switch (icon) {
    case 'sovereign':
      return <Compass className={`w-4 h-4 shrink-0 ${colorClass}`} />;
    case 'catalyst':
      return <Wrench className={`w-4 h-4 shrink-0 ${colorClass}`} />;
    case 'fractional':
      return <Sparkles className={`w-4 h-4 shrink-0 ${colorClass}`} />;
  }
}

export interface ServiceTierSelectorProps {
  value: ServiceTierLevel;
  onChange: (tier: ServiceTierLevel) => void;
  disabled?: boolean;
  /** Render stacked single-column cards for narrow containers (e.g. onboarding wizard) */
  compact?: boolean;
  idPrefix?: string;
  className?: string;
}

export function ServiceTierSelector({
  value,
  onChange,
  disabled = false,
  compact = false,
  idPrefix = 'service-tier',
  className = '',
}: ServiceTierSelectorProps) {
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (disabled) return;
    let nextIndex = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIndex = (index + 1) % SERVICE_TIER_OPTIONS.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIndex = (index - 1 + SERVICE_TIER_OPTIONS.length) % SERVICE_TIER_OPTIONS.length;
    } else if (e.key === 'Home') {
      nextIndex = 0;
    } else if (e.key === 'End') {
      nextIndex = SERVICE_TIER_OPTIONS.length - 1;
    }

    if (nextIndex !== -1) {
      e.preventDefault();
      const nextOption = SERVICE_TIER_OPTIONS[nextIndex];
      onChange(nextOption.id);
      optionRefs.current[nextIndex]?.focus();
    }
  };

  return (
    <div className={`space-y-3 ${className}`} data-testid="service-tier-selector">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1.5">
        <span
          id={`${idPrefix}-label`}
          className="text-xs font-semibold uppercase tracking-wider text-slate-300"
        >
          Service &amp; Support Tier
        </span>
        <span className="text-[11px] font-medium text-amber-300/90">
          Human partnership cadence — not a paywall
        </span>
      </div>

      {/* Non-paywall assurance banner */}
      <div
        className="flex items-start gap-2.5 rounded-lg border border-amber-500/25 bg-amber-950/20 px-3 py-2.5 text-[11px] leading-relaxed text-amber-100/85"
        data-testid="service-tier-no-lockout-banner"
      >
        <ShieldCheck className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
        <p>
          <span className="font-semibold text-amber-300">
            100% software access across all tiers.
          </span>{' '}
          Every feature — boards, trees, automation, and efficiency statements — stays
          fully unlocked. Tiers only determine human operational partnership and advisory cadence.
        </p>
      </div>

      {/* Selectable radio cards */}
      <div
        role="radiogroup"
        aria-labelledby={`${idPrefix}-label`}
        className={
          compact
            ? 'grid grid-cols-1 gap-2.5'
            : 'grid grid-cols-1 md:grid-cols-3 gap-3'
        }
      >
        {SERVICE_TIER_OPTIONS.map((option, index) => {
          const isSelected = value === option.id;
          return (
            <button
              key={option.id}
              ref={(el) => {
                optionRefs.current[index] = el;
              }}
              type="button"
              role="radio"
              aria-checked={isSelected}
              tabIndex={isSelected ? 0 : -1}
              disabled={disabled}
              data-testid={`service-tier-option-${option.id}`}
              onClick={() => onChange(option.id)}
              onKeyDown={(e) => handleKeyDown(e, index)}
              className={`group relative flex flex-col text-left rounded-xl border p-3.5 transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 disabled:opacity-50 disabled:cursor-not-allowed ${
                isSelected
                  ? 'border-amber-500/70 bg-slate-900 shadow-lg shadow-amber-950/30 ring-1 ring-amber-500/35'
                  : 'border-slate-800 bg-slate-950 hover:border-slate-700 hover:bg-slate-900/70'
              }`}
            >
              {/* Top row: radio indicator + badge */}
              <div className="flex items-start justify-between gap-2 mb-2.5 w-full">
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    aria-hidden="true"
                    className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors ${
                      isSelected
                        ? 'border-amber-400 bg-amber-500/20'
                        : 'border-slate-600 bg-slate-900 group-hover:border-slate-500'
                    }`}
                  >
                    {isSelected && (
                      <span className="h-2 w-2 rounded-full bg-amber-400" />
                    )}
                  </span>
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    {option.tierLabel}
                  </span>
                </div>

                <span
                  className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                    isSelected
                      ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                      : 'border-slate-700 bg-slate-900 text-slate-400'
                  }`}
                >
                  {option.badge}
                </span>
              </div>

              {/* Title + subtitle */}
              <div className="flex items-center gap-1.5 mb-0.5">
                {renderTierIcon(option.icon, isSelected)}
                <span
                  className={`text-sm font-semibold leading-snug ${
                    isSelected ? 'text-white' : 'text-slate-200'
                  }`}
                >
                  {option.title}
                </span>
              </div>
              <span className="text-[11px] text-amber-300/75 font-medium mb-2">
                {option.subtitle}
              </span>

              {/* Description */}
              <p className="text-xs leading-relaxed text-slate-400 flex-1">
                {option.description}
              </p>

              {/* Footer SLA & highlights */}
              <div className="mt-3 pt-2.5 border-t border-slate-800/80 w-full space-y-1">
                <p
                  className={`text-[11px] font-medium ${
                    isSelected ? 'text-amber-300' : 'text-slate-400'
                  }`}
                >
                  {option.slaSummary}
                </p>
                {!compact && (
                  <ul className="space-y-0.5">
                    {option.highlights.map((item) => (
                      <li key={item} className="text-[11px] text-slate-500 flex items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className={`h-1 w-1 rounded-full shrink-0 ${
                            isSelected ? 'bg-amber-400' : 'bg-slate-600'
                          }`}
                        />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
