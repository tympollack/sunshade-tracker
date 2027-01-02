'use client';

import React, { useMemo, useState } from 'react';
import Link from 'next/link';
import {
  CheckCircle2,
  ClipboardCheck,
  Search,
  ShieldCheck,
  Wrench,
  ArrowUpRight,
} from 'lucide-react';
import type { PublicBoardItem, PublicLifecycleStage } from '@/lib/services/publicBoardService';

interface PublicKanbanBoardProps {
  tenantSlug: string;
  tenantName: string;
  projectSlug: string;
  projectName: string;
  projectDescription: string | null;
  items: PublicBoardItem[];
}

const STAGE_META: Record<
  PublicLifecycleStage,
  { label: string; subtitle: string; badgeClass: string; borderClass: string; icon: React.ComponentType<{ className?: string }> }
> = {
  execution: {
    label: 'Execution',
    subtitle: 'Active civic remediations & work in flight',
    badgeClass: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30',
    borderClass: 'border-cyan-500/30',
    icon: Wrench,
  },
  verification: {
    label: 'Verification',
    subtitle: 'In public review, QA, or compliance verification',
    badgeClass: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    borderClass: 'border-amber-500/30',
    icon: ClipboardCheck,
  },
  staging: {
    label: 'Staging',
    subtitle: 'Verified items staged or delivered',
    badgeClass: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
    borderClass: 'border-emerald-500/30',
    icon: CheckCircle2,
  },
};

const STAGE_ORDER: PublicLifecycleStage[] = ['execution', 'verification', 'staging'];

export function PublicKanbanBoard({
  tenantSlug,
  tenantName,
  projectSlug,
  projectName,
  projectDescription,
  items,
}: PublicKanbanBoardProps) {
  const [query, setQuery] = useState('');

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        (item.external_ref_id || '').toLowerCase().includes(q) ||
        (item.description || '').toLowerCase().includes(q) ||
        item.item_type.toLowerCase().includes(q)
    );
  }, [items, query]);

  const grouped = useMemo(() => {
    const buckets: Record<PublicLifecycleStage, PublicBoardItem[]> = {
      execution: [],
      verification: [],
      staging: [],
    };
    for (const item of filteredItems) {
      buckets[item.stage].push(item);
    }
    return buckets;
  }, [filteredItems]);

  return (
    <div className="min-h-screen bg-[#090d16] text-slate-100">
      <header className="border-b border-slate-800 bg-slate-950/80 backdrop-blur">
        <div className="mx-auto max-w-7xl px-4 py-5 sm:px-6 lg:px-8 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-xs text-cyan-300 mb-1">
              <span className="inline-flex items-center gap-1 rounded-full border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-0.5 font-medium">
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                Public Transparency Board
              </span>
              <span className="text-slate-400">@{tenantSlug} / {projectSlug}</span>
            </div>
            <h1 className="text-2xl font-bold tracking-tight text-white break-words">
              {projectName}
            </h1>
            <p className="mt-1 text-sm text-slate-300 max-w-prose">
              {projectDescription || `Live public lifecycle view for ${tenantName}. Read-only; internal developer notes and credentials are excluded.`}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3 shrink-0">
            <Link
              href={`/public/${encodeURIComponent(tenantSlug)}/efficiency`}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-4 py-2 text-sm font-medium text-cyan-200 hover:bg-cyan-500/20 transition-colors"
            >
              Civic Efficiency Statement
              <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
        <section
          aria-label="Board summary and search"
          className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="grid grid-cols-3 gap-2 sm:gap-3">
            {STAGE_ORDER.map((stage) => {
              const meta = STAGE_META[stage];
              return (
                <div
                  key={stage}
                  className="rounded-lg border border-slate-800 bg-slate-900/70 px-3 py-2.5 sm:px-4"
                >
                  <p className="text-xs font-medium text-slate-400">{meta.label}</p>
                  <p className="text-xl font-bold text-white tabular-nums">
                    {grouped[stage].length}
                  </p>
                </div>
              );
            })}
          </div>

          <div className="relative w-full sm:max-w-xs">
            <label htmlFor="public-board-search" className="sr-only">
              Filter public items
            </label>
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <input
              id="public-board-search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter items by title or ID..."
              className="min-h-[44px] w-full rounded-lg border border-slate-700 bg-slate-900 pl-9 pr-3 py-2 text-sm text-slate-100 placeholder:text-slate-400 focus:border-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan-400/30"
            />
          </div>
        </section>

        <section
          aria-label="Public lifecycle Kanban columns"
          className="grid grid-cols-1 gap-4 lg:grid-cols-3"
        >
          {STAGE_ORDER.map((stage) => {
            const meta = STAGE_META[stage];
            const Icon = meta.icon;
            const stageItems = grouped[stage];

            return (
              <div
                key={stage}
                data-testid={`public-stage-${stage}`}
                className={`flex flex-col rounded-xl border bg-slate-950/70 ${meta.borderClass}`}
              >
                <div className="border-b border-slate-800 px-4 py-3">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="inline-flex items-center gap-2 text-sm font-semibold text-white">
                      <Icon className="h-4 w-4 text-cyan-300" aria-hidden="true" />
                      {meta.label}
                    </h2>
                    <span
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-semibold tabular-nums ${meta.badgeClass}`}
                    >
                      {stageItems.length}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-400">{meta.subtitle}</p>
                </div>

                <div className="flex-1 space-y-3 p-3">
                  {stageItems.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-slate-800 bg-slate-900/40 px-4 py-8 text-center">
                      <p className="text-sm font-medium text-slate-300">
                        No items in {meta.label.toLowerCase()}
                      </p>
                      <p className="mt-1 text-xs text-slate-400">
                        {query.trim()
                          ? 'Try clearing your filter to view all public items.'
                          : 'Updates appear here automatically when work enters this stage.'}
                      </p>
                    </div>
                  ) : (
                    stageItems.map((item) => (
                      <article
                        key={item.id}
                        className="rounded-lg border border-slate-800 bg-slate-900/90 p-3.5 shadow-sm"
                      >
                        <div className="flex flex-wrap items-center gap-2 text-xs mb-1.5">
                          {item.external_ref_id ? (
                            <span className="font-mono text-cyan-300">
                              {item.external_ref_id}
                            </span>
                          ) : null}
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300 capitalize">
                            {item.item_type}
                          </span>
                          {item.priority ? (
                            <span className="rounded border border-slate-700 px-1.5 py-0.5 text-slate-300">
                              {item.priority}
                            </span>
                          ) : null}
                        </div>
                        <h3 className="text-sm font-semibold text-white leading-snug break-words">
                          {item.title}
                        </h3>
                        {item.description ? (
                          <p className="mt-1.5 text-xs text-slate-300 leading-relaxed break-words">
                            {item.description}
                          </p>
                        ) : null}
                        {item.updated_at ? (
                          <p className="mt-2 text-xs text-slate-400">
                            Updated {item.updated_at.slice(0, 10)}
                          </p>
                        ) : null}
                      </article>
                    ))
                  )}
                </div>
              </div>
            );
          })}
        </section>
      </main>
    </div>
  );
}
