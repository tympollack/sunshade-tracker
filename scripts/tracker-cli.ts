#!/usr/bin/env node
import { Command } from 'commander';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { SunshadeCliApi } from '../bin/sunshade-cli';

export interface TrackerWorkItem {
  id: string;
  external_ref_id?: string | null;
  parent_id?: string | null;
  item_type?: string;
  status?: string;
  title?: string;
  sprint_id?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface SprintRecord {
  id: string;
  name: string;
  status?: string;
  is_active?: boolean;
  is_current?: boolean;
}

export interface ProjectStatusDef {
  id?: string;
  label?: string;
  is_completed?: boolean;
  lifecycle_category?: string;
}

export interface ProjectSettingsLite {
  statuses?: ProjectStatusDef[];
  completed_statuses?: string[];
  sprint_metrics?: {
    completed_statuses?: string[];
  };
}

export interface PullSprintOptions {
  from: string;
  to: string;
  refs: string[];
  capacity?: number;
  dryRun?: boolean;
  strict?: boolean;
  allowMidSprint?: boolean;
  projectSlug?: string;
  projectSettings?: ProjectSettingsLite;
}

export interface PullSprintPlan {
  fromSprint: string;
  sourceSprintId: string | null;
  toSprint: string;
  targetSprintId: string | null;
  targetSprintStatus: string | null;
  storyRefs: string[];
  itemsToMove: TrackerWorkItem[];
  skippedCompleteItems: TrackerWorkItem[];
  missingRefs: string[];
  outOfSourceRefs: string[];
  blockedActiveIntakeRefs: string[];
  validationErrors: string[];
  totalLeafPoints: number;
  executionPoints: number;
  managementPoints: number;
  capacity: number | null;
  exceedsCapacity: boolean;
  overByPoints: number;
  executionSharePct: number;
  managementSharePct: number;
  patchPayload: {
    updates: Array<{
      id: string;
      sprint_id: string | null;
      metadata: Record<string, unknown>;
    }>;
  };
}

const DEFAULT_COMPLETED_STATUSES = new Set([
  'done',
  'closed',
  'complete',
  'completed',
  'shipped',
  'approved',
  'published',
  'resolved',
  'syndicated',
  'archived',
  'released',
  'finished',
  'live',
]);

/**
 * Project-aware completion check matching `src/lib/sprint-utils.ts:isItemCompletedInSettings`.
 */
export function isCompletedInSettings(
  status?: string | null,
  settings?: ProjectSettingsLite
): boolean {
  if (!status) return false;
  const normalized = String(status).toLowerCase().trim();
  if (!normalized) return false;

  if (Array.isArray(settings?.statuses) && settings.statuses.length > 0) {
    const matched = settings.statuses.find(
      (s) => s && typeof s.id === 'string' && s.id.toLowerCase().trim() === normalized
    );
    if (matched) {
      if (matched.is_completed === false) return false;
      if (matched.is_completed === true) return true;
      if (typeof matched.lifecycle_category === 'string' && matched.lifecycle_category.trim()) {
        return matched.lifecycle_category.toLowerCase().trim() === 'terminal';
      }
    }
  }

  const completedBuckets = [
    ...(Array.isArray(settings?.completed_statuses) ? settings.completed_statuses : []),
    ...(Array.isArray(settings?.sprint_metrics?.completed_statuses)
      ? settings.sprint_metrics.completed_statuses
      : []),
  ];
  if (
    completedBuckets.some(
      (s) => typeof s === 'string' && s.toLowerCase().trim() === normalized
    )
  ) {
    return true;
  }

  const set = new Set(DEFAULT_COMPLETED_STATUSES);
  if (Array.isArray(settings?.statuses)) {
    for (const s of settings.statuses) {
      const id = String(s.id || '').toLowerCase().trim();
      const label = String(s.label || '').toLowerCase().trim();
      const category = typeof s.lifecycle_category === 'string'
        ? s.lifecycle_category.toLowerCase().trim()
        : '';
      if (s.is_completed === false || (s.is_completed === undefined && Boolean(category) && category !== 'terminal')) {
        if (id) set.delete(id);
        if (label) set.delete(label);
      } else if (s.is_completed === true || category === 'terminal') {
        if (id) set.add(id);
        if (label) set.add(label);
      }
    }
  }
  return set.has(normalized);
}

/**
 * Canonical sprint membership check matching `SprintRelationalService.buildHistoricalSummaryFromRows`:
 * metadata sprint/sprint_id wins over stale relational sprint_id.
 */
export function isItemInSprint(
  item: TrackerWorkItem,
  sprint: { id?: string | null; name: string }
): boolean {
  const meta = item.metadata as Record<string, unknown> | null | undefined;
  const metaSprint = typeof meta?.sprint === 'string' ? meta.sprint.trim() : '';
  const metaSprintId = typeof meta?.sprint_id === 'string' ? meta.sprint_id.trim() : '';

  if (metaSprint || metaSprintId) {
    if (metaSprint && metaSprint.toLowerCase() === sprint.name.toLowerCase()) return true;
    if (sprint.id && metaSprintId && metaSprintId === sprint.id) return true;
    return false;
  }

  // Explicitly cleared metadata sprint keys mean backlog — never match stale sprint_id.
  if (meta && ('sprint' in meta || 'sprint_id' in meta)) {
    return false;
  }

  return Boolean(sprint.id && item.sprint_id && item.sprint_id === sprint.id);
}

function getStoryPoints(item: TrackerWorkItem): number {
  const raw = item.metadata?.story_points ?? item.metadata?.points;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function isSprintActive(sprint?: SprintRecord): boolean {
  if (!sprint) return false;
  return (
    String(sprint.status || '').toLowerCase() === 'active' ||
    Boolean(sprint.is_active) ||
    Boolean(sprint.is_current)
  );
}

function isManagementItem(item: TrackerWorkItem, parentMap: Map<string, TrackerWorkItem>): boolean {
  let cursor: TrackerWorkItem | undefined = item;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    const wave = String(cursor.metadata?.wave || '').toLowerCase();
    const ref = String(cursor.external_ref_id || '').toUpperCase();
    if (
      wave === 'standing-20-percent' ||
      wave.includes('management') ||
      ref.includes('MGMT') ||
      ref.startsWith('EPIC-OPS-') ||
      ref.startsWith('STORY-OPS-') ||
      ref.startsWith('TASK-OPS-')
    ) {
      return true;
    }
    cursor = cursor.parent_id ? parentMap.get(cursor.parent_id) : undefined;
  }
  return false;
}

/**
 * Pure planner that validates source/destination sprint membership, respects project-aware
 * completion status, checks active-sprint intake constraints, expands stories to open
 * descendants, and splits leaf story points between execution and management reserve.
 */
export function buildPullSprintPlan(
  allItems: TrackerWorkItem[],
  sprints: SprintRecord[],
  options: PullSprintOptions
): PullSprintPlan {
  const byId = new Map<string, TrackerWorkItem>();
  const byRef = new Map<string, TrackerWorkItem>();
  const childrenByParent = new Map<string, TrackerWorkItem[]>();

  for (const item of allItems) {
    byId.set(item.id, item);
    if (item.external_ref_id) byRef.set(item.external_ref_id, item);
    if (item.parent_id) {
      const list = childrenByParent.get(item.parent_id) || [];
      list.push(item);
      childrenByParent.set(item.parent_id, list);
    }
  }

  const sourceSprintRecord = sprints.find(
    (s) => s.name.toLowerCase() === options.from.toLowerCase() || s.id === options.from
  );
  const targetSprintRecord = sprints.find(
    (s) => s.name.toLowerCase() === options.to.toLowerCase() || s.id === options.to
  );

  const validationErrors: string[] = [];
  if (!sourceSprintRecord) {
    validationErrors.push(`Source sprint "${options.from}" could not be resolved from project sprint records.`);
  }
  if (!targetSprintRecord) {
    validationErrors.push(`Destination sprint "${options.to}" could not be resolved from project sprint records.`);
  }

  const canonicalFrom = sourceSprintRecord?.name || options.from;
  const canonicalTo = targetSprintRecord?.name || options.to;
  const targetSprintId = targetSprintRecord?.id ?? null;
  const sourceSprintId = sourceSprintRecord?.id ?? null;
  const targetIsActive = isSprintActive(targetSprintRecord);

  const selectedIds = new Set<string>();
  const itemsToMove: TrackerWorkItem[] = [];
  const skippedCompleteItems: TrackerWorkItem[] = [];
  const missingRefs: string[] = [];
  const outOfSourceRefs: string[] = [];
  const blockedActiveIntakeRefs: string[] = [];

  const addItem = (item: TrackerWorkItem) => {
    if (selectedIds.has(item.id)) return;
    selectedIds.add(item.id);
    if (isCompletedInSettings(item.status, options.projectSettings)) {
      skippedCompleteItems.push(item);
      return;
    }
    itemsToMove.push(item);
  };

  for (const rawRef of options.refs) {
    const ref = rawRef.trim();
    if (!ref) continue;
    const root = byRef.get(ref) || byId.get(ref);
    if (!root) {
      missingRefs.push(ref);
      continue;
    }

    if (sourceSprintRecord && !isItemInSprint(root, sourceSprintRecord)) {
      outOfSourceRefs.push(ref);
      continue;
    }

    // BFS expand descendants so eligible stories pull all non-complete child tasks/subtasks.
    const queue: TrackerWorkItem[] = [root];
    const seenSubtree = new Set<string>();
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (seenSubtree.has(current.id)) continue;
      seenSubtree.add(current.id);
      addItem(current);
      const children = childrenByParent.get(current.id) || [];
      for (const child of children) {
        queue.push(child);
      }
    }
  }

  if (outOfSourceRefs.length > 0) {
    validationErrors.push(
      `Requested reference(s) do not belong to source sprint "${canonicalFrom}": ${outOfSourceRefs.join(', ')}.`
    );
  }

  if (targetIsActive) {
    for (const item of itemsToMove) {
      const hasPoints = getStoryPoints(item) > 0;
      const alreadyMidSprint = Boolean(item.metadata?.added_mid_sprint);
      if (hasPoints && !alreadyMidSprint && !options.allowMidSprint) {
        blockedActiveIntakeRefs.push(item.external_ref_id || item.id);
      }
    }
    if (blockedActiveIntakeRefs.length > 0) {
      validationErrors.push(
        `Active sprint "${canonicalTo}" locks estimated intake without added_mid_sprint flag (pass --allow-mid-sprint to opt in): ${blockedActiveIntakeRefs.join(', ')}.`
      );
    }
  }

  // Compute net leaf story points (exclude parent rows that have non-complete children in the move set).
  const movedIdSet = new Set(itemsToMove.map((it) => it.id));
  let executionPoints = 0;
  let managementPoints = 0;

  for (const item of itemsToMove) {
    const children = childrenByParent.get(item.id) || [];
    const hasChildInMoveSet = children.some((c) => movedIdSet.has(c.id));
    if (hasChildInMoveSet) continue;

    const pts = getStoryPoints(item);
    if (isManagementItem(item, byId)) {
      managementPoints += pts;
    } else {
      executionPoints += pts;
    }
  }

  const totalLeafPoints = executionPoints + managementPoints;
  const capacity = typeof options.capacity === 'number' && Number.isFinite(options.capacity)
    ? options.capacity
    : null;
  const exceedsCapacity = capacity !== null && totalLeafPoints > capacity;
  const overByPoints = exceedsCapacity && capacity !== null ? totalLeafPoints - capacity : 0;

  const executionSharePct = totalLeafPoints > 0
    ? Math.round((executionPoints / totalLeafPoints) * 100)
    : 0;
  const managementSharePct = totalLeafPoints > 0
    ? 100 - executionSharePct
    : 0;

  const patchPayload = {
    updates: itemsToMove.map((item) => ({
      id: item.id,
      sprint_id: targetSprintId,
      metadata: {
        ...(item.metadata || {}),
        sprint: canonicalTo,
        ...(targetSprintId ? { sprint_id: targetSprintId } : {}),
        pulled_from_sprint: canonicalFrom,
        ...(targetIsActive && options.allowMidSprint && getStoryPoints(item) > 0
          ? { added_mid_sprint: true }
          : {}),
      },
    })),
  };

  return {
    fromSprint: canonicalFrom,
    sourceSprintId,
    toSprint: canonicalTo,
    targetSprintId,
    targetSprintStatus: targetSprintRecord?.status ?? null,
    storyRefs: options.refs.map((r) => r.trim()).filter(Boolean),
    itemsToMove,
    skippedCompleteItems,
    missingRefs,
    outOfSourceRefs,
    blockedActiveIntakeRefs,
    validationErrors,
    totalLeafPoints,
    executionPoints,
    managementPoints,
    capacity,
    exceedsCapacity,
    overByPoints,
    executionSharePct,
    managementSharePct,
    patchPayload,
  };
}

export function formatPullSprintSummary(plan: PullSprintPlan, dryRun: boolean): string {
  const lines = [
    `Rolling-Wave Sprint Pull (${dryRun ? 'DRY RUN' : 'APPLIED'})`,
    `From: ${plan.fromSprint} -> To: ${plan.toSprint}${plan.targetSprintId ? ` (${plan.targetSprintId})` : ' (unresolved sprint_id)'}`,
    `Stories requested: ${plan.storyRefs.join(', ') || '(none)'}`,
    `Items to move: ${plan.itemsToMove.length} | Skipped complete: ${plan.skippedCompleteItems.length}`,
    `Leaf Points: ${plan.totalLeafPoints}pt (Execution: ${plan.executionPoints}pt / ${plan.executionSharePct}% | Management Reserve: ${plan.managementPoints}pt / ${plan.managementSharePct}%)`,
  ];

  if (plan.capacity !== null) {
    lines.push(`Capacity: ${plan.totalLeafPoints}/${plan.capacity}pt`);
  }
  if (plan.exceedsCapacity) {
    lines.push(`WARNING: Pulled scope exceeds capacity by ${plan.overByPoints}pt.`);
  }
  if (plan.missingRefs.length > 0) {
    lines.push(`WARNING: Missing references not found: ${plan.missingRefs.join(', ')}`);
  }
  for (const err of plan.validationErrors) {
    lines.push(`ERROR: ${err}`);
  }

  for (const item of plan.itemsToMove) {
    const label = item.external_ref_id || item.id;
    lines.push(`  - [${label}] (${item.item_type || 'item'}, ${getStoryPoints(item)}pt) ${item.title || ''}`);
  }

  return lines.join('\n');
}

export async function executePullSprint(
  api: SunshadeCliApi,
  options: PullSprintOptions
): Promise<{ plan: PullSprintPlan; applied: boolean }> {
  const slug = options.projectSlug || api.config.projectSlug;
  const tenantParam = api.config.tenantSlug
    ? `&tenant_slug=${encodeURIComponent(api.config.tenantSlug)}`
    : '';

  const [itemsRes, sprintsRes, projectsRes] = await Promise.all([
    api.request(`/api/v1/items?project_slug=${encodeURIComponent(slug)}${tenantParam}&include_cold_archive=true`),
    api.request(`/api/v1/sprints?project_slug=${encodeURIComponent(slug)}${tenantParam}`),
    api.request(`/api/v1/projects?${tenantParam.replace(/^&/, '')}`).catch(() => null),
  ]);

  const items: TrackerWorkItem[] = Array.isArray(itemsRes?.items) ? itemsRes.items : [];
  const sprints: SprintRecord[] = Array.isArray(sprintsRes?.sprints) ? sprintsRes.sprints : [];
  const projectList = Array.isArray(projectsRes?.projects) ? projectsRes.projects : [];
  const matchedProject = projectList.find((p: { slug?: string }) => p.slug === slug);
  const projectSettings: ProjectSettingsLite | undefined =
    options.projectSettings || matchedProject?.settings;

  const plan = buildPullSprintPlan(items, sprints, {
    ...options,
    projectSettings,
  });

  if (plan.validationErrors.length > 0) {
    throw new Error(plan.validationErrors.join(' '));
  }

  if (options.strict && plan.exceedsCapacity) {
    throw new Error(
      `Capacity exceeded by ${plan.overByPoints}pt (${plan.totalLeafPoints}/${plan.capacity}pt) in --strict mode.`
    );
  }

  if (options.dryRun || plan.patchPayload.updates.length === 0) {
    return { plan, applied: false };
  }

  for (const update of plan.patchPayload.updates) {
    await api.request('/api/v1/items', {
      method: 'PATCH',
      body: update as unknown as BodyInit,
    });
  }

  return { plan, applied: true };
}

export function buildTrackerCliProgram(apiOverride?: SunshadeCliApi): Command {
  const program = new Command('tracker-cli');

  program
    .version('1.0.0')
    .description('SunShade Tracker Rolling-Wave Planning CLI')
    .option('--project <slug>', 'Target project slug')
    .option('--base-url <url>', 'Override SunShade Tracker base URL')
    .option('--key <api-key>', 'Override Bearer API key')
    .option('--tenant <slug>', 'Override tenant slug')
    .option('--json', 'Output JSON');

  program
    .command('pull-sprint')
    .description('Pull stories and non-complete child tasks from a holding sprint into an execution sprint')
    .requiredOption('--from <name>', 'Source holding sprint name (e.g., "Sprint 2027-Q1")')
    .requiredOption('--to <name>', 'Target execution sprint name or ID (e.g., "2027-Q1-S1")')
    .requiredOption('--refs <csv>', 'Comma-separated story external_ref_id list')
    .option('--capacity <points>', 'Target sprint capacity in story points', (v) => Number(v))
    .option('--dry-run', 'Preview changes without mutating Tracker items', false)
    .option('--strict', 'Exit non-zero if pulled points exceed --capacity', false)
    .option('--allow-mid-sprint', 'Mark estimated items entering an active sprint with added_mid_sprint', false)
    .option('--json', 'Output structured JSON')
    .action(async (cmdOpts) => {
      try {
        const globalOpts = program.opts();
        const api =
          apiOverride ||
          new SunshadeCliApi({
            projectSlug: globalOpts.project,
            baseUrl: globalOpts.baseUrl,
            apiKey: globalOpts.key,
            tenantSlug: globalOpts.tenant,
          });

        const refs = String(cmdOpts.refs)
          .split(',')
          .map((r) => r.trim())
          .filter(Boolean);

        const { plan, applied } = await executePullSprint(api, {
          from: cmdOpts.from,
          to: cmdOpts.to,
          refs,
          capacity: cmdOpts.capacity,
          dryRun: Boolean(cmdOpts.dryRun),
          strict: Boolean(cmdOpts.strict),
          allowMidSprint: Boolean(cmdOpts.allowMidSprint),
          projectSlug: globalOpts.project,
        });

        if (cmdOpts.json || globalOpts.json) {
          console.log(JSON.stringify({ applied, ...plan }, null, 2));
        } else {
          console.log(formatPullSprintSummary(plan, Boolean(cmdOpts.dryRun)));
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (cmdOpts.json || program.opts().json) {
          console.error(JSON.stringify({ error: message }));
        } else {
          console.error(`Error: ${message}`);
        }
        process.exitCode = 1;
      }
    });

  return program;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  buildTrackerCliProgram()
    .parseAsync(process.argv)
    .catch((err) => {
      console.error('Fatal tracker-cli error:', err);
      process.exit(1);
    });
}
