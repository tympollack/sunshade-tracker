import Link from 'next/link';
import { SiteFooter } from '@digitalcanopy/ui/web';
import { Layers, Zap, Cpu, Compass, Users, Building2 } from 'lucide-react';
import { SunShadeLogo } from '@/components/SunShadeLogo';

const DOCS_URL = 'https://docs.sunshade.icu/docs/apps/sunshade-tracker';

export default function LandingPage() {
  return (
    <div className="min-h-screen flex flex-col justify-between bg-[#090d16]">
      {/* Navigation */}
      <header className="border-b border-slate-800/80 bg-slate-950/60 backdrop-blur-md sticky top-0 z-50">
        <div className="max-w-7xl mx-auto px-3 sm:px-6 h-16 flex items-center justify-between gap-2">
          <SunShadeLogo
            variant="horizontal"
            size="sm"
            showBadge
            badgeText="V1.0 LIVE"
            href="/"
          />
          <nav aria-label="Primary" className="flex items-center gap-3 sm:gap-4 shrink-0">
            <a
              href={DOCS_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="hidden sm:inline-flex items-center min-h-[32px] text-sm text-slate-300 hover:text-white transition-colors whitespace-nowrap"
            >
              Documentation
            </a>
            <Link
              href="/sunshade/portfolio"
              className="hidden sm:inline-flex items-center min-h-[32px] text-sm text-slate-300 hover:text-white transition-colors whitespace-nowrap"
            >
              Demo Workspace
            </Link>
            <Link
              href="/login"
              className="inline-flex items-center justify-center min-h-[36px] min-w-[32px] text-xs sm:text-sm px-3 sm:px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white font-medium transition-all shadow-lg shadow-emerald-950/50 whitespace-nowrap"
            >
              Sign In
            </Link>
          </nav>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-7xl mx-auto px-4 sm:px-6 py-12 sm:py-16 w-full">
        {/* Hero Section */}
        <section className="text-center space-y-6 max-w-3xl mx-auto">
          <div className="inline-flex items-center justify-center gap-2 px-3 py-1.5 rounded-full bg-slate-900 border border-slate-800 text-[11px] sm:text-xs font-mono tracking-wide text-slate-300 max-w-full">
            <Zap className="w-3.5 h-3.5 text-amber-400 shrink-0" aria-hidden="true" />
            <span>OPEN BOUNTIES • MULTI-TENANT WORKSPACES • AGENT-READY</span>
          </div>

          <h1 className="text-3xl sm:text-5xl md:text-6xl font-extrabold tracking-tight text-white leading-tight">
            Open project tracking built for{' '}
            <span className="text-transparent bg-clip-text bg-gradient-to-r from-emerald-400 to-teal-300">
              human bandwidth
            </span>
            .
          </h1>

          <p className="text-base sm:text-lg text-slate-300 max-w-2xl mx-auto leading-relaxed">
            Inspect live Digital Canopy roadmaps and claim 20-hour-friendly bounties—or spin up a free, multi-tenant workspace for your own team with zero seat tax.
          </p>

          <div className="flex flex-wrap items-center justify-center gap-3 sm:gap-4 pt-2">
            <Link
              href="/workspaces"
              className="inline-flex items-center justify-center min-h-[44px] min-w-[32px] px-5 sm:px-6 py-3 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold transition-all shadow-lg shadow-emerald-500/20 whitespace-nowrap"
            >
              Open Workspaces &rarr;
            </Link>
            <Link
              href="/sunshade/portfolio"
              className="inline-flex items-center justify-center min-h-[44px] min-w-[32px] px-5 sm:px-6 py-3 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-100 font-medium transition-all whitespace-nowrap"
            >
              Explore Demo Board
            </Link>
            <a
              href={DOCS_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center min-h-[44px] min-w-[32px] px-3 py-2 text-sm font-medium text-emerald-300 hover:text-emerald-200 transition-colors whitespace-nowrap"
            >
              Read the Docs &rarr;
            </a>
          </div>
        </section>

        {/* Core Feature Grid */}
        <section aria-label="Core capabilities" className="grid md:grid-cols-3 gap-6 my-16 sm:my-20">
          <div className="p-6 rounded-xl bg-slate-900/50 border border-slate-800/80 hover:border-slate-700 transition-all space-y-3">
            <div className="w-10 h-10 rounded-lg bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
              <Compass className="w-5 h-5" aria-hidden="true" />
            </div>
            <h2 className="text-lg font-semibold text-white">Public Boards &amp; Open Bounties</h2>
            <p className="text-sm text-slate-300 leading-relaxed">
              Browse live roadmaps, see every reclaimed hour, and claim scoped code or civic tasks without resume gatekeeping.
            </p>
          </div>

          <div className="p-6 rounded-xl bg-slate-900/50 border border-slate-800/80 hover:border-slate-700 transition-all space-y-3">
            <div className="w-10 h-10 rounded-lg bg-teal-500/10 border border-teal-500/30 flex items-center justify-center text-teal-400">
              <Layers className="w-5 h-5" aria-hidden="true" />
            </div>
            <h2 className="text-lg font-semibold text-white">Schema-Driven Workflows</h2>
            <p className="text-sm text-slate-300 leading-relaxed">
              Every project runs differently. Configure custom statuses, tags, and automated rules directly in project settings without database migrations.
            </p>
          </div>

          <div className="p-6 rounded-xl bg-slate-900/50 border border-slate-800/80 hover:border-slate-700 transition-all space-y-3">
            <div className="w-10 h-10 rounded-lg bg-purple-500/10 border border-purple-500/30 flex items-center justify-center text-purple-400">
              <Cpu className="w-5 h-5" aria-hidden="true" />
            </div>
            <h2 className="text-lg font-semibold text-white">Native AI Agent &amp; MCP Sync</h2>
            <p className="text-sm text-slate-300 leading-relaxed">
              Push tasks from chats, CI pipelines, or coding agents via our idempotent Ingest API and MCP server—eliminating manual ticket busywork.
            </p>
          </div>
        </section>

        {/* Two-Path Audience Strip */}
        <section
          aria-label="Choose your path"
          className="grid md:grid-cols-2 gap-6 mb-8"
        >
          <div className="p-6 rounded-2xl bg-slate-900/60 border border-slate-800 flex flex-col justify-between gap-4">
            <div className="space-y-2">
              <div className="inline-flex items-center gap-2 text-xs font-mono uppercase tracking-wider text-emerald-300">
                <Users className="w-4 h-4" aria-hidden="true" />
                <span>Tenant 0 Public Board</span>
              </div>
              <h2 className="text-lg font-semibold text-white">For Builders &amp; Contributors</h2>
              <p className="text-sm text-slate-300 leading-relaxed">
                Jump into the SunShade public board (Tenant 0), pick up a scoped chore, and track your work in the open.
              </p>
            </div>
            <div>
              <Link
                href="/sunshade/bounties"
                className="inline-flex items-center min-h-[36px] min-w-[32px] text-sm font-medium text-emerald-300 hover:text-emerald-200 transition-colors"
              >
                Explore Open Bounties &rarr;
              </Link>
            </div>
          </div>

          <div className="p-6 rounded-2xl bg-slate-900/60 border border-slate-800 flex flex-col justify-between gap-4">
            <div className="space-y-2">
              <div className="inline-flex items-center gap-2 text-xs font-mono uppercase tracking-wider text-teal-300">
                <Building2 className="w-4 h-4" aria-hidden="true" />
                <span>Isolated Workspaces</span>
              </div>
              <h2 className="text-lg font-semibold text-white">For Teams &amp; Organizers</h2>
              <p className="text-sm text-slate-300 leading-relaxed">
                Create your own isolated workspace with custom workflows, webhook automations, and shared SunShade Hub SSO.
              </p>
            </div>
            <div>
              <Link
                href="/workspaces"
                className="inline-flex items-center min-h-[36px] min-w-[32px] text-sm font-medium text-teal-300 hover:text-teal-200 transition-colors"
              >
                Open Team Workspaces &rarr;
              </Link>
            </div>
          </div>
        </section>
      </main>

      <SiteFooter
        currentOrigin="https://track.sunshade.icu"
        disclosureNote="Multi-tenant project tracking. SunShade Systems is Tenant 0."
      />
    </div>
  );
}
