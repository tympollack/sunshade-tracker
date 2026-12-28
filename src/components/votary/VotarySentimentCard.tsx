'use client';

import React, { useEffect, useState } from 'react';
import { Lock, ExternalLink, FileText, Users, ShieldCheck, Scale } from 'lucide-react';
import {
  formatLockboxCountdown,
  type VotaryStanceSummary,
} from '@/lib/services/votaryService';
import { getVotarySentimentAction } from '@/app/actions/votaryActions';

export interface VotarySentimentCardProps {
  tenantSlug?: string;
  itemId?: string;
  pollId?: string | null;
  patchworkPortId?: string | null;
  initialSummary?: VotaryStanceSummary | null;
  className?: string;
}

export function VotarySentimentCard({
  tenantSlug,
  itemId,
  pollId,
  patchworkPortId,
  initialSummary = null,
  className = '',
}: VotarySentimentCardProps) {
  const [summary, setSummary] = useState<VotaryStanceSummary | null>(initialSummary);
  const [loading, setLoading] = useState<boolean>(
    !initialSummary && Boolean(tenantSlug && itemId && (pollId || patchworkPortId))
  );
  const [countdown, setCountdown] = useState<string>('');

  useEffect(() => {
    if (initialSummary) {
      setSummary(initialSummary);
      setLoading(false);
      return;
    }
    if (!tenantSlug || !itemId || (!pollId && !patchworkPortId)) {
      setSummary(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);

    getVotarySentimentAction({ tenantSlug, itemId, pollId, patchworkPortId })
      .then((res) => {
        if (cancelled) return;
        if (res.success && res.found && res.summary) {
          setSummary(res.summary);
        } else {
          setSummary(null);
        }
      })
      .catch(() => {
        if (!cancelled) setSummary(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [pollId, patchworkPortId, initialSummary]);

  useEffect(() => {
    if (!summary?.isLocked || !summary.lockboxExpiresAt) {
      setCountdown('');
      return;
    }

    const update = () => {
      setCountdown(formatLockboxCountdown(summary.lockboxExpiresAt!));
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [summary?.isLocked, summary?.lockboxExpiresAt]);

  if (loading) {
    return (
      <div
        data-testid="votary-sentiment-skeleton"
        className={`p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 animate-pulse space-y-2 ${className}`}
      >
        <div className="h-3.5 w-36 bg-slate-800 rounded" />
        <div className="h-2.5 w-full bg-slate-800/70 rounded" />
      </div>
    );
  }

  if (!summary) return null;

  const hasSupermajority = !summary.isLocked && summary.supermajorityReached;

  return (
    <section
      data-testid="votary-sentiment-card"
      aria-label="Votary Civic Consensus"
      className={`p-3.5 rounded-xl bg-slate-950/80 border border-indigo-500/30 space-y-3 overflow-hidden min-w-0 ${className}`}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2 min-w-0">
        <div className="space-y-0.5 min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <Scale className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
            <span className="text-[11px] font-bold uppercase tracking-wider text-indigo-300">
              Votary Consensus
            </span>
            {summary.auditStatus && (
              <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-900 border border-slate-700 text-slate-300">
                {summary.auditStatus}
              </span>
            )}
          </div>
          <p className="text-xs text-slate-200 leading-snug break-words">
            {summary.questionText}
          </p>
        </div>
      </div>

      {/* Blind Commit Lockbox Banner */}
      {summary.isLocked && summary.lockboxExpiresAt ? (
        <div
          data-testid="votary-lockbox-banner"
          className="p-2.5 rounded-lg bg-amber-950/40 border border-amber-500/30 flex items-center justify-between gap-2 text-xs text-amber-200"
        >
          <div className="flex items-center gap-2 min-w-0">
            <Lock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span className="truncate">24h Blind Commit Lockbox Active</span>
          </div>
          <span
            data-testid="votary-lockbox-countdown"
            className="font-mono font-bold text-amber-300 shrink-0"
          >
            {countdown || '00:00:00'}
          </span>
        </div>
      ) : (
        <div className="space-y-2">
          {/* Distribution Bar */}
          <div
            className="h-2.5 w-full rounded-full overflow-hidden bg-slate-900 flex"
            role="img"
            aria-label={`Bedrock support ${summary.bedrockSupportPct}%, Bedrock dissent ${summary.bedrockDissentPct}%, Equilibrium ${summary.equilibriumPct}%, Skepticism ${summary.skepticismPct}%`}
          >
            <div
              className="bg-emerald-500 h-full transition-all"
              style={{ width: `${summary.bedrockSupportPct}%` }}
            />
            <div
              className="bg-rose-500 h-full transition-all"
              style={{ width: `${summary.bedrockDissentPct}%` }}
            />
            <div
              className="bg-sky-500 h-full transition-all"
              style={{ width: `${summary.equilibriumPct}%` }}
            />
            <div
              className="bg-amber-500/80 h-full transition-all"
              style={{ width: `${summary.skepticismPct}%` }}
            />
          </div>

          {/* Stance Legend Grid */}
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] font-mono">
            <div className="flex items-center justify-between gap-1 text-emerald-300">
              <span className="truncate font-sans text-slate-400">Bedrock Support</span>
              <span data-testid="votary-bedrock-support">{summary.bedrockSupportPct.toFixed(1)}%</span>
            </div>
            <div className="flex items-center justify-between gap-1 text-rose-300">
              <span className="truncate font-sans text-slate-400">Bedrock Dissent</span>
              <span data-testid="votary-bedrock-dissent">{summary.bedrockDissentPct.toFixed(1)}%</span>
            </div>
            <div className="flex items-center justify-between gap-1 text-sky-300">
              <span className="truncate font-sans text-slate-400">Equilibrium</span>
              <span data-testid="votary-equilibrium">{summary.equilibriumPct.toFixed(1)}%</span>
            </div>
            <div className="flex items-center justify-between gap-1 text-amber-300">
              <span className="truncate font-sans text-slate-400">Skepticism</span>
              <span data-testid="votary-skepticism">{summary.skepticismPct.toFixed(1)}%</span>
            </div>
          </div>
        </div>
      )}

      {/* Sample Count & Sampling Margin of Error */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-slate-400 border-t border-slate-800/80 pt-2">
        <span className="inline-flex items-center gap-1" data-testid="votary-sample-count">
          <Users className="w-3 h-3 text-slate-500" />
          N = {summary.sampleCount.toLocaleString()}
        </span>
        {summary.marginOfErrorPct !== null ? (
          <span data-testid="votary-sampling-moe">
            Est. Sampling MoE ±{summary.marginOfErrorPct.toFixed(1)}%
          </span>
        ) : (
          <span>No verified stances yet</span>
        )}
        {hasSupermajority && (
          <span className="inline-flex items-center gap-1 text-emerald-400 font-semibold">
            <ShieldCheck className="w-3 h-3" />
            Supermajority {summary.consensusSharePct.toFixed(1)}%
          </span>
        )}
      </div>

      {/* Supermajority Decree Download Button */}
      {hasSupermajority && (
        <a
          href={
            summary.decree?.downloadUrl ||
            `${summary.castStanceUrl}/decree.pdf`
          }
          target="_blank"
          rel="noopener noreferrer"
          data-testid="votary-download-decree-btn"
          className="w-full py-2 px-3 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-emerald-200 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors"
        >
          <FileText className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">Download Sovereign Citizen Decree PDF</span>
        </a>
      )}

      {/* Cast Stance Deep Link for Unauthenticated / Unvoted Users */}
      {(!summary.isAuthenticated || !summary.hasCastStance) && (
        <a
          href={summary.castStanceUrl}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="votary-cast-stance-link"
          className="w-full py-1.5 px-3 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/30 text-indigo-200 text-xs font-medium flex items-center justify-center gap-1.5 transition-colors"
        >
          <span className="truncate">Cast Your Stance in Valerie</span>
          <ExternalLink className="w-3 h-3 shrink-0" />
        </a>
      )}
    </section>
  );
}
