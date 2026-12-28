import type { ProjectTemplateItem } from '@/types/tracker';
import type { DiscoverySubmission } from '@/lib/discovery-schema';

export const ARCHETYPES = [
  'ARCHETYPE_ERP_CRM_BRIDGE',
  'ARCHETYPE_SPREADSHEET_MIGRATION',
  'ARCHETYPE_FIELD_OPS_TELEMETRY',
  'ARCHETYPE_SOVEREIGN_DEV_PLATFORM',
] as const;

export type ArchetypeId = (typeof ARCHETYPES)[number];

export interface BlueprintStatus {
  id: string;
  label: string;
  color: string;
  order: number;
}

export interface BlueprintSettings {
  ledger_mode: 'audited_production';
  statuses: BlueprintStatus[];
  [key: string]: unknown;
}

export interface ProjectBlueprint {
  archetype: ArchetypeId;
  label: string;
  score: number;
  scores: Record<ArchetypeId, number>;
  settings: BlueprintSettings;
  /** Initial backlog. Pass as `template` to `expandTemplate()`. */
  template: ProjectTemplateItem[];
  /** Ready-to-spread payload for `expandTemplate({ ...hydration, tenantId, projectId, parentItem })`. */
  hydration: { template: ProjectTemplateItem[]; settings: BlueprintSettings };
}

const BASE_STATUSES: BlueprintStatus[] = [
  { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
  { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
  { id: 'in_review', label: 'In Review', color: '#f59e0b', order: 3 },
  { id: 'complete', label: 'Complete', color: '#22c55e', order: 4 },
  { id: 'blocked', label: 'Blocked', color: '#ef4444', order: 5 },
];

interface ArchetypeDef {
  label: string;
  extraStatuses: BlueprintStatus[];
  backlog: Array<{ suffix: string; title: string; description: string }>;
}

const DEFS: Record<ArchetypeId, ArchetypeDef> = {
  ARCHETYPE_ERP_CRM_BRIDGE: {
    label: 'ERP-to-CRM Bridge',
    extraStatuses: [{ id: 'mapping', label: 'Field Mapping', color: '#a78bfa', order: 6 }],
    backlog: [
      { suffix: 'MAP', title: 'Map ERP and CRM records', description: 'List every field that is typed twice and name the system of record for each.' },
      { suffix: 'EVENTS', title: 'Add a webhook event bus', description: 'Replace polling and nightly exports with signed change events.' },
      { suffix: 'DRIFT', title: 'Detect schema drift', description: 'Alert when a field changes on one side and not the other.' },
      { suffix: 'CUTOVER', title: 'Cut over and retire manual entry', description: 'Run both paths for one cycle, compare totals, then switch off re-entry.' },
    ],
  },
  ARCHETYPE_SPREADSHEET_MIGRATION: {
    label: 'Spreadsheet Migration',
    extraStatuses: [{ id: 'migrating', label: 'Migrating', color: '#a78bfa', order: 6 }],
    backlog: [
      { suffix: 'INVENTORY', title: 'Inventory every workbook', description: 'Owner, purpose, and who depends on each sheet.' },
      { suffix: 'MODEL', title: 'Model the data in a database', description: 'Turn tabs into tables with keys and validation.' },
      { suffix: 'IMPORT', title: 'Import and reconcile', description: 'Load history and match row counts and totals against the source.' },
      { suffix: 'HANDOFF', title: 'Replace the customer handoff step', description: 'Give customers a status view so nobody emails a sheet.' },
    ],
  },
  ARCHETYPE_FIELD_OPS_TELEMETRY: {
    label: 'Field Ops Telemetry',
    extraStatuses: [{ id: 'dispatched', label: 'Dispatched', color: '#a78bfa', order: 6 }],
    backlog: [
      { suffix: 'STATUS', title: 'Define job status events', description: 'Agree on the few states a field job moves through.' },
      { suffix: 'MOBILE', title: 'Capture status from mobile', description: 'One-tap status updates that work with poor signal.' },
      { suffix: 'PROOF', title: 'Require proof of work', description: 'Photo or signature before a job can close.' },
      { suffix: 'SYNC', title: 'Sync stock and order state', description: 'Push job results back to inventory and orders.' },
    ],
  },
  ARCHETYPE_SOVEREIGN_DEV_PLATFORM: {
    label: 'Sovereign Dev Platform',
    extraStatuses: [{ id: 'verified', label: 'Verified', color: '#14b8a6', order: 6 }],
    backlog: [
      { suffix: 'HIERARCHY', title: 'Set up the work hierarchy', description: 'Epics, stories, and tasks that match how the team ships.' },
      { suffix: 'HOURS', title: 'Track engineering hours per item', description: 'Make effort visible without timesheets.' },
      { suffix: 'LEDGER', title: 'Turn on audited production ledger', description: 'Only verified work counts toward efficiency statements.' },
      { suffix: 'STATEMENT', title: 'Publish the first efficiency statement', description: 'Share one statement with the client or finance.' },
    ],
  },
};

export function scoreArchetypes(d: DiscoverySubmission): Record<ArchetypeId, number> {
  const has = (s: DiscoverySubmission['coreStack'][number]) => d.coreStack.includes(s);
  const pain = d.primaryPainPoint;
  const industry = d.industry;

  let erp = 0;
  if (has('legacy_erp_as400')) erp += 3;
  if (has('quickbooks_xero')) erp += 2;
  if (has('salesforce_hubspot')) erp += 2;
  if (pain === 'manual_reentry') erp += 3;

  let sheet = 0;
  if (has('sheets_excel')) sheet += 3;
  if (pain === 'spreadsheet_bottleneck') sheet += 4;
  if (pain === 'manual_reentry') sheet += 1;

  let field = 0;
  if (industry === 'field_services') field += 3;
  if (industry === 'logistics') field += 3;
  if (pain === 'inventory_desync') field += 3;

  let dev = 0;
  if (industry === 'software_hardware') dev += 3;
  if (pain === 'hours_visibility') dev += 4;
  if (has('custom_sql')) dev += 1;
  if (d.hostingPreference === 'isolated_edge') dev += 1;

  return {
    ARCHETYPE_ERP_CRM_BRIDGE: erp,
    ARCHETYPE_SPREADSHEET_MIGRATION: sheet,
    ARCHETYPE_FIELD_OPS_TELEMETRY: field,
    ARCHETYPE_SOVEREIGN_DEV_PLATFORM: dev,
  };
}

/**
 * Pure, deterministic. Highest score wins; ties go to the earlier entry in ARCHETYPES.
 */
export function matchArchetype(discoveryData: DiscoverySubmission): ProjectBlueprint {
  const scores = scoreArchetypes(discoveryData);
  let best: ArchetypeId = ARCHETYPES[0];
  for (const id of ARCHETYPES) {
    if (scores[id] > scores[best]) best = id;
  }
  const def = DEFS[best];

  const settings: BlueprintSettings = {
    ledger_mode: 'audited_production',
    statuses: [...BASE_STATUSES, ...def.extraStatuses],
  };

  const template: ProjectTemplateItem[] = def.backlog.map((b) => ({
    external_ref_id: b.suffix,
    title: b.title,
    description: b.description,
    item_type: 'task',
    metadata: { archetype: best, source: 'discovery' },
  }));

  return {
    archetype: best,
    label: def.label,
    score: scores[best],
    scores,
    settings,
    template,
    hydration: { template, settings },
  };
}
