'use client';

import { useState } from 'react';
import {
  CORE_STACK,
  ENGAGEMENT_TARGETS,
  HOSTING_PREFERENCES,
  INDUSTRIES,
  PAIN_POINTS,
  discoverySubmissionSchema,
  computeAnnualLaborRecovery,
} from '@/lib/discovery-schema';

const INDUSTRY_LABEL: Record<(typeof INDUSTRIES)[number], string> = {
  logistics: 'Logistics',
  manufacturing: 'Manufacturing',
  field_services: 'Field Services',
  retail: 'Retail',
  software_hardware: 'Software / Hardware',
  other: 'Other',
};
const STACK_LABEL: Record<(typeof CORE_STACK)[number], string> = {
  quickbooks_xero: 'QuickBooks / Xero',
  salesforce_hubspot: 'Salesforce / HubSpot',
  legacy_erp_as400: 'Legacy ERP / AS400',
  sheets_excel: 'Google Sheets / Excel',
  custom_sql: 'Custom PostgreSQL / SQL Server',
};
const PAIN_LABEL: Record<(typeof PAIN_POINTS)[number], string> = {
  manual_reentry: 'Manual data re-entry between systems',
  inventory_desync: 'Inventory/Order status desync',
  spreadsheet_bottleneck: 'Spreadsheet bottleneck slowing customer handoffs',
  hours_visibility: 'Lack of visibility into project/engineering hours',
};
const HOSTING_LABEL: Record<(typeof HOSTING_PREFERENCES)[number], string> = {
  managed_cloud: 'Multi-tenant managed cloud',
  isolated_edge: 'Isolated local edge / on-premises database',
};
const ENGAGEMENT_LABEL: Record<(typeof ENGAGEMENT_TARGETS)[number], string> = {
  self_serve: 'Self-serve setup',
  diagnostic_audit: '2-week diagnostic audit',
  advisory: 'Ongoing advisory',
};

interface Result {
  persisted: boolean;
  annualLaborRecovery: number;
  archetypeLabel: string;
  summary: string;
  videoScript: string;
}

const inputCls = 'w-full rounded border border-slate-600 bg-slate-900 px-3 py-2 text-slate-100';

export default function DiscoveryPage() {
  const [step, setStep] = useState(1);
  const [companyName, setCompanyName] = useState('');
  const [domain, setDomain] = useState('');
  const [industry, setIndustry] = useState<(typeof INDUSTRIES)[number] | ''>('');
  const [coreStack, setCoreStack] = useState<string[]>([]);
  const [primaryPainPoint, setPrimaryPainPoint] = useState('');
  const [hours, setHours] = useState(10);
  const [hosting, setHosting] = useState('');
  const [engagement, setEngagement] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  const payload = () => ({
    companyName,
    domain,
    industry,
    coreStack,
    primaryPainPoint,
    wastedHoursPerWeek: hours,
    hostingPreference: hosting,
    engagementTarget: engagement,
  });

  const validateStep = (s: number): string[] => {
    const r = discoverySubmissionSchema.safeParse(payload());
    if (r.success) return [];
    const fields: Record<number, string[]> = {
      1: ['companyName', 'domain', 'industry', 'coreStack'],
      2: ['primaryPainPoint', 'wastedHoursPerWeek'],
      3: ['hostingPreference', 'engagementTarget'],
    };
    return r.error.issues
      .filter((i) => fields[s].includes(String(i.path[0])))
      .map((i) => (i.message.startsWith('Invalid') ? `Pick a value for ${String(i.path[0])}` : i.message));
  };

  const next = () => {
    const e = validateStep(step);
    setErrors(e);
    if (e.length === 0) setStep(step + 1);
  };

  const submit = async () => {
    const e = validateStep(3);
    setErrors(e);
    if (e.length > 0) return;
    setSubmitting(true);
    try {
      const res = await fetch('/api/v1/discovery/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload()),
      });
      const json = await res.json();
      if (res.status !== 201) {
        setErrors([json.error ?? 'Submission failed. Try again.']);
        return;
      }
      setResult(json as Result);
    } catch {
      setErrors(['Network error. Try again.']);
    } finally {
      setSubmitting(false);
    }
  };

  if (result) {
    return (
      <main className="mx-auto max-w-3xl p-6 text-slate-100" data-testid="discovery-result">
        <h1 className="text-2xl font-semibold">Your discovery summary</h1>
        {!result.persisted && (
          <div role="alert" className="mt-3 rounded border border-amber-500 p-3 text-sm text-amber-300">
            Your answers were not saved. The summary below is still yours to keep.
            <div className="mt-2 flex gap-2">
              <button type="button" className="rounded bg-amber-600 px-3 py-1 text-white disabled:opacity-50" disabled={submitting} onClick={submit}>
                {submitting ? 'Sending…' : 'Try saving again'}
              </button>
              <button type="button" className="rounded border border-amber-500 px-3 py-1" onClick={() => { setResult(null); setStep(1); }}>
                Edit answers
              </button>
            </div>
          </div>
        )}
        <p className="mt-2">
          Recoverable labor: <strong>${result.annualLaborRecovery.toLocaleString('en-US')}</strong> per year.
          Best fit: {result.archetypeLabel}.
        </p>
        <pre className="mt-4 whitespace-pre-wrap rounded bg-slate-900 p-4 text-sm">{result.summary}</pre>
        <details className="mt-4">
          <summary className="cursor-pointer">3-minute walkthrough script</summary>
          <pre className="mt-2 whitespace-pre-wrap rounded bg-slate-900 p-4 text-sm">{result.videoScript}</pre>
        </details>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-xl p-6 text-slate-100">
      <h1 className="text-2xl font-semibold">Discovery</h1>
      <p className="mt-1 text-sm text-slate-400">Step {step} of 3. Three minutes, no sales call.</p>

      {step === 1 && (
        <section className="mt-6 space-y-4" aria-label="Organization and tech">
          <label className="block">
            <span className="text-sm">Company name</span>
            <input className={inputCls} value={companyName} onChange={(e) => setCompanyName(e.target.value)} />
          </label>
          <label className="block">
            <span className="text-sm">Domain</span>
            <input className={inputCls} placeholder="example.com" value={domain} onChange={(e) => setDomain(e.target.value)} />
          </label>
          <label className="block">
            <span className="text-sm">Industry</span>
            <select className={inputCls} value={industry} onChange={(e) => setIndustry(e.target.value as typeof industry)}>
              <option value="">Select…</option>
              {INDUSTRIES.map((i) => (
                <option key={i} value={i}>{INDUSTRY_LABEL[i]}</option>
              ))}
            </select>
          </label>
          <fieldset>
            <legend className="text-sm">What do you run today?</legend>
            {CORE_STACK.map((s) => (
              <label key={s} className="mt-1 flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={coreStack.includes(s)}
                  onChange={(e) =>
                    setCoreStack(e.target.checked ? [...coreStack, s] : coreStack.filter((x) => x !== s))
                  }
                />
                {STACK_LABEL[s]}
              </label>
            ))}
          </fieldset>
        </section>
      )}

      {step === 2 && (
        <section className="mt-6 space-y-4" aria-label="Operational friction">
          <fieldset>
            <legend className="text-sm">What hurts most?</legend>
            {PAIN_POINTS.map((p) => (
              <label key={p} className="mt-1 flex items-center gap-2">
                <input type="radio" name="pain" checked={primaryPainPoint === p} onChange={() => setPrimaryPainPoint(p)} />
                {PAIN_LABEL[p]}
              </label>
            ))}
          </fieldset>
          <label className="block">
            <span className="text-sm">Manual hours wasted per week: {hours === 40 ? '40+' : hours}</span>
            <input
              type="range"
              min={5}
              max={40}
              value={hours}
              onChange={(e) => setHours(Number(e.target.value))}
              className="w-full"
            />
            <span className="text-xs text-slate-400">
              About ${computeAnnualLaborRecovery(hours).toLocaleString('en-US')} per year at $35/hr.
            </span>
          </label>
        </section>
      )}

      {step === 3 && (
        <section className="mt-6 space-y-4" aria-label="Architecture and security">
          <fieldset>
            <legend className="text-sm">Where should it run?</legend>
            {HOSTING_PREFERENCES.map((h) => (
              <label key={h} className="mt-1 flex items-center gap-2">
                <input type="radio" name="hosting" checked={hosting === h} onChange={() => setHosting(h)} />
                {HOSTING_LABEL[h]}
              </label>
            ))}
          </fieldset>
          <fieldset>
            <legend className="text-sm">How do you want to work with us?</legend>
            {ENGAGEMENT_TARGETS.map((t) => (
              <label key={t} className="mt-1 flex items-center gap-2">
                <input type="radio" name="engagement" checked={engagement === t} onChange={() => setEngagement(t)} />
                {ENGAGEMENT_LABEL[t]}
              </label>
            ))}
          </fieldset>
        </section>
      )}

      {errors.length > 0 && (
        <ul role="alert" className="mt-4 text-sm text-red-400">
          {errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      )}

      <div className="mt-6 flex gap-3">
        {step > 1 && (
          <button type="button" className="rounded border border-slate-600 px-4 py-2" onClick={() => { setErrors([]); setStep(step - 1); }}>
            Back
          </button>
        )}
        {step < 3 ? (
          <button type="button" className="rounded bg-sky-600 px-4 py-2" onClick={next}>
            Next
          </button>
        ) : (
          <button type="button" className="rounded bg-sky-600 px-4 py-2 disabled:opacity-50" disabled={submitting} onClick={submit}>
            {submitting ? 'Sending…' : 'Get my summary'}
          </button>
        )}
      </div>
    </main>
  );
}
