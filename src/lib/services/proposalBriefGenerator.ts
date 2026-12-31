import type { DiscoverySubmission } from '@/lib/discovery-schema';
import { AVERAGE_LABOR_COST_PER_HOUR, computeAnnualLaborRecovery } from '@/lib/discovery-schema';
import type { ProjectBlueprint, ArchetypeId } from '@/lib/services/archetypeMatcher';

export interface ProposalBrief {
  markdown: string;
  videoScript: string;
  annualLaborRecovery: number;
}

const PAIN_LABEL: Record<DiscoverySubmission['primaryPainPoint'], string> = {
  manual_reentry: 'manual data re-entry between systems',
  inventory_desync: 'inventory and order status that drift apart',
  spreadsheet_bottleneck: 'a spreadsheet that slows customer handoffs',
  hours_visibility: 'no clear view of project and engineering hours',
};

const DIAGNOSIS: Record<ArchetypeId, string[]> = {
  ARCHETYPE_ERP_CRM_BRIDGE: [
    'Schema drift: a field changes in one system and the other never hears about it.',
    'Polling locks: nightly syncs hold records and miss late edits.',
    'No webhook bus: nothing tells the next system that something changed.',
  ],
  ARCHETYPE_SPREADSHEET_MIGRATION: [
    'Copies diverge: each person edits their own version of the workbook.',
    'No validation: bad values reach customers before anyone notices.',
    'No history: nobody can say who changed a number or when.',
  ],
  ARCHETYPE_FIELD_OPS_TELEMETRY: [
    'Status lags: field updates reach the office hours or days late.',
    'No proof of work: jobs close without a photo or signature.',
    'Stock is wrong: inventory is corrected by hand after the fact.',
  ],
  ARCHETYPE_SOVEREIGN_DEV_PLATFORM: [
    'Hours are invisible: effort is guessed at the end of the month.',
    'Tracking is coupled to one vendor, so data and history are hard to move.',
    'Unverified work: tasks close without proof that anything shipped.',
  ],
};

const SOLUTION: Record<ArchetypeId, string> = {
  ARCHETYPE_ERP_CRM_BRIDGE:
    'A small event-driven bridge. Each system emits signed change events, the bridge maps fields, and a drift check flags mismatches.',
  ARCHETYPE_SPREADSHEET_MIGRATION:
    'Move the workbook into a database with validation, then give customers a live status view in place of the emailed sheet.',
  ARCHETYPE_FIELD_OPS_TELEMETRY:
    'One-tap mobile status with proof of work, feeding orders and inventory as events.',
  ARCHETYPE_SOVEREIGN_DEV_PLATFORM:
    'Decoupled task tracking with per-item hours and an audited ledger that backs every efficiency statement.',
};

function money(n: number): string {
  return `$${n.toLocaleString('en-US')}`;
}

function roadmap(target: DiscoverySubmission['engagementTarget']): string[] {
  if (target === 'self_serve') {
    return [
      'Tier 1, self-serve onboarding.',
      'Week 1: create the workspace and import the starter backlog.',
      'Week 2: connect your first system and run it side by side with the old process.',
    ];
  }
  if (target === 'diagnostic_audit') {
    return [
      'Tier 2, a 2-week diagnostic audit.',
      'Week 1: map systems and measure the real labor drain.',
      'Week 2: write up findings and recommendations, with a costed plan.',
      'Building starts only if you choose to go ahead.',
    ];
  }
  return [
    target === 'advisory'
      ? 'Tier 2 diagnostic sprint, then ongoing advisory.'
      : 'Tier 2, a 2-to-4 week diagnostic sprint.',
    'Week 1: map systems and measure the real labor drain.',
    'Weeks 2-3: build and test the first integration on a copy of your data.',
    'Week 4: cut over, compare totals, and hand over the runbook.',
  ];
}

export function generateProposalBrief(
  d: DiscoverySubmission,
  blueprint: ProjectBlueprint
): ProposalBrief {
  const annual = computeAnnualLaborRecovery(d.wastedHoursPerWeek);
  const pain = PAIN_LABEL[d.primaryPainPoint];
  const hosting =
    d.hostingPreference === 'isolated_edge'
      ? 'an isolated local or on-premises database'
      : 'multi-tenant managed cloud';

  const markdown = [
    `# Action Brief: ${d.companyName}`,
    '',
    '## Executive Summary',
    `${d.companyName} loses about ${d.wastedHoursPerWeek} hours a week to ${pain}. The closest fit is **${blueprint.label}**.`,
    '',
    '## Technical Debt Diagnosis',
    ...DIAGNOSIS[blueprint.archetype].map((l) => `- ${l}`),
    '',
    '## Proposed Solution Architecture',
    SOLUTION[blueprint.archetype],
    `Hosting: ${hosting}.`,
    '',
    '## Projected Operational ROI',
    `${d.wastedHoursPerWeek} hours × 52 weeks × ${money(AVERAGE_LABOR_COST_PER_HOUR)} per hour = **${money(annual)} per year** in recoverable labor.`,
    '',
    '## Engagement Roadmap',
    ...roadmap(d.engagementTarget).map((l, i) => (i === 0 ? l : `- ${l}`)),
    '',
    '### Starter Backlog',
    ...blueprint.template.map((t) => `- ${t.title}`),
    '',
  ].join('\n');

  const videoScript = [
    `# 3-Minute Walkthrough: ${d.companyName}`,
    '',
    '## 0:00 - 0:30 The problem',
    `- Your team spends about ${d.wastedHoursPerWeek} hours a week on ${pain}.`,
    `- That is ${money(annual)} a year.`,
    '',
    '## 0:30 - 1:15 Why it keeps happening',
    ...DIAGNOSIS[blueprint.archetype].map((l) => `- ${l}`),
    '',
    '## 1:15 - 2:00 What we would build',
    `- ${SOLUTION[blueprint.archetype]}`,
    `- Hosting: ${hosting}.`,
    '',
    '## 2:00 - 2:40 The plan',
    ...roadmap(d.engagementTarget).map((l) => `- ${l}`),
    '',
    '## 2:40 - 3:00 Next step',
    '- Reply to this brief with the system you want connected first.',
    '',
  ].join('\n');

  return { markdown, videoScript, annualLaborRecovery: annual };
}
