'use client';

import React from 'react';
import { Download, Printer, ShieldCheck, Clock, DollarSign, Sparkles } from 'lucide-react';
import {
  CIVIC_HOURS_PER_PORTED_AUDIT,
  CIVIC_HOURS_PER_REMEDIATED_AD,
  CIVIC_HOURS_PER_ZONING_DECREE,
  generateCivicStatementCsv,
  type CivicDividendStatement,
} from '@/lib/services/civicEfficiencyService';

interface CivicEfficiencyStatementViewProps {
  statement: CivicDividendStatement;
}

function formatCurrency(amount: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

export function CivicEfficiencyStatementView({
  statement,
}: CivicEfficiencyStatementViewProps) {
  const handleDownloadCsv = () => {
    const csv = generateCivicStatementCsv(statement);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `civic-efficiency-${statement.tenant_slug}-${statement.generated_at.slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handlePrintPdf = () => {
    window.print();
  };

  return (
    <div className="min-h-screen bg-[#090d16] text-slate-100 print:min-h-0 print:bg-white print:text-slate-900">
      <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8 print:max-w-none print:px-0 print:py-0">
        <header className="mb-8 flex flex-col gap-4 border-b border-slate-800 pb-6 sm:flex-row sm:items-start sm:justify-between print:mb-4 print:border-slate-300 print:pb-3">
          <div>
            <div className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-0.5 text-xs font-medium text-cyan-300 print:border-slate-400 print:bg-slate-100 print:text-slate-800">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              Public Community Efficiency Statement
            </div>
            <h1 className="text-2xl font-bold tracking-tight text-white sm:text-3xl print:text-slate-900">
              {statement.tenant_name} — Civic Dividend Audit
            </h1>
            <p className="mt-1 text-sm text-slate-300 print:text-slate-600">
              Generated {statement.generated_at.slice(0, 10)} · Baseline Rate {formatCurrency(statement.baseline_hourly_rate)}/hr · Workspace @{statement.tenant_slug}
            </p>
          </div>

          <div className="flex flex-wrap gap-2 print:hidden">
            <button
              type="button"
              onClick={handleDownloadCsv}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-4 py-2 text-sm font-medium text-slate-100 hover:bg-slate-800 transition-colors"
            >
              <Download className="h-4 w-4 text-cyan-300" aria-hidden="true" />
              Export CSV
            </button>
            <button
              type="button"
              onClick={handlePrintPdf}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-cyan-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-cyan-400 transition-colors"
            >
              <Printer className="h-4 w-4" aria-hidden="true" />
              Print / PDF
            </button>
          </div>
        </header>

        <section
          aria-label="Civic dividend summary metrics"
          className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-3 print:mb-4 print:grid-cols-3 print:gap-2"
        >
          <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-5 print:rounded print:border-slate-300 print:bg-white print:p-3">
            <p className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-slate-400 print:text-slate-600">
              <Clock className="h-4 w-4 text-cyan-300 print:text-slate-700" aria-hidden="true" />
              Total Hours Reclaimed
            </p>
            <p className="mt-2 text-3xl font-bold text-white tabular-nums print:text-2xl print:text-slate-900">
              {statement.total_hours_reclaimed.toFixed(1)} hrs
            </p>
          </div>

          <div className="rounded-xl border border-cyan-500/30 bg-cyan-950/30 p-5 print:rounded print:border-slate-300 print:bg-slate-50 print:p-3">
            <p className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-cyan-300 print:text-slate-600">
              <DollarSign className="h-4 w-4" aria-hidden="true" />
              Gross Realized Civic Value
            </p>
            <p className="mt-2 text-3xl font-bold text-white tabular-nums print:text-2xl print:text-slate-900">
              {formatCurrency(statement.gross_realized_civic_value)}
            </p>
          </div>

          <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/25 p-5 print:rounded print:border-slate-300 print:bg-white print:p-3">
            <p className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-emerald-300 print:text-slate-600">
              <Sparkles className="h-4 w-4" aria-hidden="true" />
              Community Subscription Fee
            </p>
            <p className="mt-2 text-3xl font-bold text-emerald-300 tabular-nums print:text-2xl print:text-slate-900">
              {formatCurrency(statement.community_subscription_fee)}
            </p>
            <p className="mt-1 text-xs text-slate-300 print:text-slate-600">
              100% Realized Dividend ({formatCurrency(statement.net_realized_dividend)})
            </p>
          </div>
        </section>

        <section
          aria-label="Category formula breakdown"
          className="mb-8 rounded-xl border border-slate-800 bg-slate-950/70 p-5 print:mb-4 print:rounded print:border-slate-300 print:bg-white print:p-3"
        >
          <h2 className="text-sm font-semibold text-white mb-3 print:text-slate-900">
            Civic Dividend Formula Breakdown
          </h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 print:grid-cols-3">
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3 print:border-slate-200 print:bg-white">
              <p className="text-xs text-slate-400 print:text-slate-600">Remediated Ads ({CIVIC_HOURS_PER_REMEDIATED_AD} hrs each)</p>
              <p className="mt-1 text-lg font-semibold text-white tabular-nums print:text-slate-900">
                {statement.remediated_ads_count} items · {(statement.remediated_ads_count * CIVIC_HOURS_PER_REMEDIATED_AD).toFixed(1)} hrs
              </p>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3 print:border-slate-200 print:bg-white">
              <p className="text-xs text-slate-400 print:text-slate-600">Zoning Decrees ({CIVIC_HOURS_PER_ZONING_DECREE.toFixed(1)} hrs each)</p>
              <p className="mt-1 text-lg font-semibold text-white tabular-nums print:text-slate-900">
                {statement.zoning_decrees_count} items · {(statement.zoning_decrees_count * CIVIC_HOURS_PER_ZONING_DECREE).toFixed(1)} hrs
              </p>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3 print:border-slate-200 print:bg-white">
              <p className="text-xs text-slate-400 print:text-slate-600">Active Ported Audits ({CIVIC_HOURS_PER_PORTED_AUDIT} hrs each)</p>
              <p className="mt-1 text-lg font-semibold text-white tabular-nums print:text-slate-900">
                {statement.active_ported_audits_count} items · {(statement.active_ported_audits_count * CIVIC_HOURS_PER_PORTED_AUDIT).toFixed(1)} hrs
              </p>
            </div>
          </div>
        </section>

        <section
          aria-label="Itemized civic remediations"
          className="rounded-xl border border-slate-800 bg-slate-950/70 overflow-hidden print:rounded print:border-slate-300 print:bg-white"
        >
          <div className="border-b border-slate-800 px-5 py-3.5 print:border-slate-300 print:px-3 print:py-2">
            <h2 className="text-sm font-semibold text-white print:text-slate-900">
              Itemized Civic Remediations ({statement.items.length})
            </h2>
          </div>

          {statement.items.length === 0 ? (
            <div className="px-6 py-10 text-center">
              <p className="text-sm font-medium text-slate-300 print:text-slate-700">
                No public civic remediations recorded yet.
              </p>
              <p className="mt-1 text-xs text-slate-400 print:text-slate-500">
                Items tagged with a civic category (`remediated_ad`, `zoning_decree`, or `ported_audit`) in public projects appear here automatically.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-slate-800 bg-slate-900/70 text-xs uppercase text-slate-400 print:border-slate-300 print:bg-slate-100 print:text-slate-700">
                  <tr>
                    <th scope="col" className="px-4 py-2.5">Ref</th>
                    <th scope="col" className="px-4 py-2.5">Item</th>
                    <th scope="col" className="px-4 py-2.5">Category</th>
                    <th scope="col" className="px-4 py-2.5 text-right">Hours</th>
                    <th scope="col" className="px-4 py-2.5 text-right">Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80 print:divide-slate-200">
                  {statement.items.map((item) => (
                    <tr key={item.id} className="break-inside-avoid">
                      <td className="whitespace-nowrap px-4 py-2.5 font-mono text-xs text-cyan-300 print:text-slate-700">
                        {item.external_ref_id || item.id.slice(0, 8)}
                      </td>
                      <td className="px-4 py-2.5 text-slate-100 print:text-slate-900">
                        <div className="font-medium">{item.title}</div>
                        {item.project_name ? (
                          <div className="text-xs text-slate-400 print:text-slate-600">{item.project_name}</div>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-xs text-slate-300 print:text-slate-700">
                        {item.category_label}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums text-slate-200 print:text-slate-900">
                        {item.hours_reclaimed.toFixed(1)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums font-medium text-emerald-300 print:text-slate-900">
                        {formatCurrency(item.realized_value_usd)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
