'use client';

import React, { useState, useCallback, useSyncExternalStore } from 'react';
import Link from 'next/link';
import {
  CheckCircle2,
  Circle,
  ClipboardCheck,
  Copy,
  Check,
  ExternalLink,
  Settings,
  Terminal,
  TrendingUp,
  X,
} from 'lucide-react';
import type { OnboardingStatus } from '@/types/tracker';

export interface FirstRunBannerProps {
  tenantSlug: string;
  projectSlug: string;
  workItemCount: number;
  onboardingStatus?: OnboardingStatus | string | null;
  discoveryEpicRef?: string | null;
  onSelectEpic?: () => void;
  onOpenSchema?: () => void;
  onDismiss?: () => void;
  className?: string;
}

type StepId =
  | 'review_blueprint'
  | 'configure_schema'
  | 'connect_ingestion'
  | 'view_efficiency';

interface PersistedChecklistState {
  dismissed: boolean;
  completedSteps: StepId[];
}

const VALID_STEP_IDS = new Set<StepId>([
  'review_blueprint',
  'configure_schema',
  'connect_ingestion',
  'view_efficiency',
]);

const storeListeners = new Set<() => void>();

function notifyStoreListeners(): void {
  storeListeners.forEach((listener) => listener());
}

function subscribeToChecklistStore(listener: () => void): () => void {
  storeListeners.add(listener);
  const handleStorage = () => listener();
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', handleStorage);
  }
  return () => {
    storeListeners.delete(listener);
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', handleStorage);
    }
  };
}

function getStorageKey(tenantSlug: string, projectSlug: string): string {
  return `sunshade_onboarding_${tenantSlug}_${projectSlug}`;
}

function readRawSnapshot(storageKey: string): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(storageKey) ?? '';
  } catch {
    return '';
  }
}

function parsePersistedState(raw: string): PersistedChecklistState {
  if (!raw) return { dismissed: false, completedSteps: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedChecklistState>;
    const completedSteps = Array.isArray(parsed.completedSteps)
      ? parsed.completedSteps.filter((id): id is StepId => VALID_STEP_IDS.has(id as StepId))
      : [];
    return {
      dismissed: Boolean(parsed.dismissed),
      completedSteps,
    };
  } catch {
    return { dismissed: false, completedSteps: [] };
  }
}

function writePersistedState(storageKey: string, state: PersistedChecklistState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(state));
  } catch {
    // Ignore storage quota or privacy mode errors
  }
  notifyStoreListeners();
}

export function FirstRunBanner({
  tenantSlug,
  projectSlug,
  workItemCount,
  onboardingStatus,
  discoveryEpicRef,
  onSelectEpic,
  onOpenSchema,
  onDismiss,
  className = '',
}: FirstRunBannerProps) {
  const storageKey = getStorageKey(tenantSlug, projectSlug);
  const rawSnapshot = useSyncExternalStore(
    subscribeToChecklistStore,
    () => readRawSnapshot(storageKey),
    () => '__SSR__'
  );
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const hydrated = rawSnapshot !== '__SSR__';
  const { dismissed, completedSteps } = hydrated
    ? parsePersistedState(rawSnapshot)
    : { dismissed: false, completedSteps: [] as StepId[] };

  const toggleStep = useCallback(
    (stepId: StepId) => {
      const current = parsePersistedState(readRawSnapshot(storageKey));
      const nextSteps = current.completedSteps.includes(stepId)
        ? current.completedSteps.filter((id) => id !== stepId)
        : [...current.completedSteps, stepId];
      writePersistedState(storageKey, {
        dismissed: current.dismissed,
        completedSteps: nextSteps,
      });
    },
    [storageKey]
  );

  const handleDismiss = useCallback(() => {
    const current = parsePersistedState(readRawSnapshot(storageKey));
    writePersistedState(storageKey, {
      dismissed: true,
      completedSteps: current.completedSteps,
    });
    onDismiss?.();
  }, [onDismiss, storageKey]);

  const cliSnippet = `npm run cli -- task:next --tenant ${tenantSlug} --project ${projectSlug}`;

  const handleCopySnippet = useCallback(async () => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cliSnippet);
      }
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 2000);
    } catch {
      setCopiedSnippet(false);
    }
  }, [cliSnippet]);

  const shouldShow =
    hydrated &&
    !dismissed &&
    workItemCount <= 5 &&
    onboardingStatus !== 'completed';

  if (!shouldShow) {
    return null;
  }

  const hasBlueprint = Boolean(onSelectEpic || discoveryEpicRef);
  const epicHref = discoveryEpicRef
    ? `/${tenantSlug}/${projectSlug}?item=${encodeURIComponent(discoveryEpicRef)}`
    : null;
  const schemaHref = `/${tenantSlug}/${projectSlug}?tab=schema`;
  const efficiencyHref = `/${tenantSlug}/settings/efficiency`;

  const steps: Array<{
    id: StepId;
    title: string;
    description: string;
    icon: React.ReactNode;
    action: React.ReactNode;
    extra?: React.ReactNode;
  }> = [
    ...(hasBlueprint
      ? [
          {
            id: 'review_blueprint' as const,
            title: 'Review Discovery Blueprint',
            description: 'Inspect the initial discovery epic and diagnostic tasks.',
            icon: <ClipboardCheck className="w-4 h-4 text-amber-300 shrink-0" aria-hidden="true" />,
            action: onSelectEpic ? (
              <button
                type="button"
                onClick={onSelectEpic}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-300 hover:text-amber-200 transition-colors cursor-pointer"
                data-testid="onboarding-step-blueprint-action"
              >
                <span>Open Blueprint</span>
                <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              </button>
            ) : epicHref ? (
              <Link
                href={epicHref}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-300 hover:text-amber-200 transition-colors"
                data-testid="onboarding-step-blueprint-action"
              >
                <span>Open Blueprint</span>
                <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              </Link>
            ) : null,
          },
        ]
      : []),
    {
      id: 'configure_schema',
      title: 'Configure Project Schema & GitHub Repo',
      description: 'Review workflow statuses, fields, and linked repository.',
      icon: <Settings className="w-4 h-4 text-sky-300 shrink-0" aria-hidden="true" />,
      action: onOpenSchema ? (
        <button
          type="button"
          onClick={onOpenSchema}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-sky-300 hover:text-sky-200 transition-colors cursor-pointer"
          data-testid="onboarding-step-schema-action"
        >
          <span>Open Schema</span>
          <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        </button>
      ) : (
        <Link
          href={schemaHref}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-sky-300 hover:text-sky-200 transition-colors"
          data-testid="onboarding-step-schema-action"
        >
          <span>Open Schema</span>
          <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        </Link>
      ),
    },
    {
      id: 'connect_ingestion',
      title: 'Connect Automated Ingestion',
      description: 'Query or claim work items from agents and CI via the Tracker CLI.',
      icon: <Terminal className="w-4 h-4 text-emerald-300 shrink-0" aria-hidden="true" />,
      action: (
        <Link
          href="/docs"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-300 hover:text-emerald-200 transition-colors"
          data-testid="onboarding-step-docs-action"
        >
          <span>View Docs</span>
          <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        </Link>
      ),
      extra: (
        <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 min-w-0">
          <code className="text-[11px] font-mono text-slate-200 truncate">
            {cliSnippet}
          </code>
          <button
            type="button"
            onClick={handleCopySnippet}
            className="inline-flex items-center gap-1 shrink-0 rounded px-2 py-1 text-[11px] font-semibold text-slate-200 bg-slate-800 hover:bg-slate-700 transition-colors cursor-pointer"
            aria-label="Copy CLI snippet"
            data-testid="onboarding-copy-cli-btn"
          >
            {copiedSnippet ? (
              <>
                <Check className="w-3 h-3 text-emerald-400" aria-hidden="true" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="w-3 h-3" aria-hidden="true" />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>
      ),
    },
    {
      id: 'view_efficiency',
      title: 'View Reclaimed Hours Statement',
      description: 'Verify your efficiency baseline and hourly rate settings.',
      icon: <TrendingUp className="w-4 h-4 text-amber-300 shrink-0" aria-hidden="true" />,
      action: (
        <Link
          href={efficiencyHref}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-300 hover:text-amber-200 transition-colors"
          data-testid="onboarding-step-efficiency-action"
        >
          <span>Open Efficiency</span>
          <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        </Link>
      ),
    },
  ];

  const totalSteps = steps.length;
  const visibleStepIds = new Set(steps.map((s) => s.id));
  const completedCount = completedSteps.filter((id) => visibleStepIds.has(id)).length;
  const progressPercent = totalSteps > 0 ? Math.round((completedCount / totalSteps) * 100) : 0;

  return (
    <section
      aria-label="Project onboarding checklist"
      data-testid="first-run-onboarding-banner"
      className={`mb-3 w-full min-w-0 rounded-xl border border-slate-700/90 bg-slate-900/95 p-3.5 sm:p-4 shadow-md ${className}`}
    >
      {/* Header row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="inline-flex items-center rounded-full border border-amber-500/50 bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wider text-amber-200 shrink-0">
            First-Run Setup
          </span>
          <h2 className="text-sm font-semibold text-white">
            Get started with {projectSlug}
          </h2>
          <span
            data-testid="onboarding-progress-label"
            className="inline-flex items-center rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-200 shrink-0"
          >
            {completedCount} of {totalSteps} completed
          </span>
        </div>

        <button
          type="button"
          onClick={handleDismiss}
          data-testid="onboarding-dismiss-btn"
          className="inline-flex items-center justify-center gap-1.5 self-start sm:self-auto rounded-lg border border-slate-700 bg-slate-800/80 hover:bg-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:text-white transition-colors shrink-0 cursor-pointer"
        >
          <X className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Dismiss Checklist</span>
        </button>
      </div>

      {/* Progress bar */}
      <div
        role="progressbar"
        aria-valuenow={completedCount}
        aria-valuemin={0}
        aria-valuemax={totalSteps}
        aria-label="Onboarding checklist progress"
        className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-slate-800"
      >
        <div
          className="h-full rounded-full bg-emerald-400 transition-all duration-300"
          style={{ width: `${progressPercent}%` }}
        />
      </div>

      {/* Checklist grid */}
      <ol
        className={`mt-3 grid grid-cols-1 sm:grid-cols-2 ${
          totalSteps === 4 ? 'xl:grid-cols-4' : 'xl:grid-cols-3'
        } gap-2.5`}
      >
        {steps.map((step, index) => {
          const isDone = completedSteps.includes(step.id);
          return (
            <li
              key={step.id}
              data-testid={`onboarding-step-${step.id}`}
              className={`flex flex-col rounded-lg border p-3 min-w-0 transition-colors ${
                isDone
                  ? 'border-emerald-500/40 bg-emerald-950/20'
                  : 'border-slate-700/80 bg-slate-950/70'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <button
                    type="button"
                    onClick={() => toggleStep(step.id)}
                    aria-pressed={isDone}
                    aria-label={
                      isDone
                        ? `Mark "${step.title}" incomplete`
                        : `Mark "${step.title}" complete`
                    }
                    data-testid={`onboarding-toggle-${step.id}`}
                    className="mt-0.5 shrink-0 rounded-full text-slate-400 hover:text-emerald-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 cursor-pointer"
                  >
                    {isDone ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400" aria-hidden="true" />
                    ) : (
                      <Circle className="w-4 h-4 text-slate-500" aria-hidden="true" />
                    )}
                  </button>
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                    Step {index + 1}
                  </span>
                </div>
                {step.icon}
              </div>

              <p
                className={`mt-2 text-xs font-semibold leading-snug break-words ${
                  isDone ? 'text-emerald-200 line-through' : 'text-slate-100'
                }`}
              >
                {step.title}
              </p>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-300 break-words flex-1">
                {step.description}
              </p>

              {step.extra}

              <div className="mt-2.5 pt-2 border-t border-slate-800/80">
                {step.action}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
