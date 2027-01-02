#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SunshadeCliApi } from '../bin/sunshade-cli';

export interface HorizonSprint {
  id: string;
  name: string;
  status?: string;
  sprint_type?: string;
  end_date?: string | null;
  ends_at?: string | null;
  start_date?: string | null;
  metadata?: {
    sprint_type?: string;
    pool_type?: string;
    summary?: {
      velocity?: number;
      completed_points?: number;
    };
  } | null;
}

export interface HorizonWorkItem {
  id: string;
  external_ref_id?: string | null;
  parent_id?: string | null;
  item_type?: string;
  status?: string;
  title?: string;
  order_index?: number | null;
  sprint_id?: string | null;
  metadata?: {
    sprint?: string;
    sprint_id?: string;
    priority?: string;
    wave?: string;
    story_points?: number | string;
    [key: string]: unknown;
  } | null;
}

export interface HorizonGateReport {
  source_sprint: string;
  target_sprint: string;
  velocity_window: number;
  trailing_sprints_used: Array<{ name: string; completed_points: number }>;
  trailing_velocity: number;
  total_remaining_points: number;
  recommended_final_sprint_pull: HorizonWorkItem[];
  recommended_final_sprint_points: number;
  recommended_q2_slide: HorizonWorkItem[];
  recommended_q2_slide_points: number;
  q2_slide_patch: {
    target_sprint: string;
    dry_run: true;
    updates: Array<{
      id: string;
      external_ref_id: string | null;
      metadata: Record<string, unknown>;
    }>;
  };
  markdown: string;
}

const PRIORITY_WEIGHTS: Record<string, number> = {
  p0: 5,
  critical: 5,
  urgent: 5,
  p1: 4,
  high: 4,
  p2: 3,
  medium: 3,
  normal: 2,
  p3: 2,
  low: 1,
};

const COMPLETED_STATUSES = new Set([
  'done',
  'closed',
  'complete',
  'completed',
  'shipped',
  'resolved',
]);

function getStoryPoints(item: HorizonWorkItem): number {
  const raw = item.metadata?.story_points;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function getWaveRank(wave?: string): number {
  const normalized = String(wave || '').toLowerCase().trim();
  if (normalized === 'standing-20-percent') return 0;
  const match = normalized.match(/wave[-_\s]*(\d+)/);
  if (match) return Number(match[1]);
  if (!normalized) return 99;
  return 50;
}

/**
 * Canonical sprint membership resolver matching `SprintRelationalService`:
 * when metadata carries a sprint name or ID, it is authoritative over a stale
 * relational `sprint_id`. Explicitly cleared metadata keys indicate backlog.
 */
export function isItemInCanonicalSprint(
  item: HorizonWorkItem,
  sprint: { id?: string | null; name: string }
): boolean {
  const meta = item.metadata;
  const metaSprint = typeof meta?.sprint === 'string' ? meta.sprint.trim() : '';
  const metaSprintId = typeof meta?.sprint_id === 'string' ? meta.sprint_id.trim() : '';

  if (metaSprint || metaSprintId) {
    if (metaSprint && metaSprint.toLowerCase() === sprint.name.toLowerCase()) return true;
    if (sprint.id && metaSprintId && metaSprintId === sprint.id) return true;
    return false;
  }

  if (meta && ('sprint' in meta || 'sprint_id' in meta)) {
    return false;
  }

  return Boolean(sprint.id && item.sprint_id && item.sprint_id === sprint.id);
}

/**
 * Determine whether a sprint is a quarterly holding / horizon pool rather than
 * a fixed-cadence execution sprint.
 */
export function isHorizonSprint(sprint: HorizonSprint): boolean {
  const explicitType = String(sprint.sprint_type || sprint.metadata?.sprint_type || sprint.metadata?.pool_type || '')
    .toLowerCase()
    .trim();
  if (explicitType === 'horizon' || explicitType === 'pool' || explicitType === 'holding') {
    return true;
  }
  if (explicitType === 'execution') {
    return false;
  }
  const name = sprint.name.trim();
  return /^(?:sprint\s+)?\d{4}-Q[1-4]$/i.test(name);
}

/**
 * Compute trailing velocity strictly from completed execution sprints, excluding
 * horizon/quarterly holding pools. Uses canonical sprint membership for fallback.
 */
export function computeTrailingVelocity(
  sprints: HorizonSprint[],
  items: HorizonWorkItem[],
  windowSize = 3
): {
  trailingSprintsUsed: Array<{ name: string; completed_points: number }>;
  trailingVelocity: number;
} {
  const completedExecution = sprints
    .filter((s) => String(s.status || '').toLowerCase() === 'completed' && !isHorizonSprint(s))
    .sort((a, b) => {
      const endA = Date.parse(a.end_date || a.ends_at || a.start_date || '') || 0;
      const endB = Date.parse(b.end_date || b.ends_at || b.start_date || '') || 0;
      if (endA !== endB) return endB - endA;
      return b.name.localeCompare(a.name, undefined, { numeric: true });
    })
    .slice(0, Math.max(1, windowSize));

  const parentIds = new Set(
    items.map((it) => it.parent_id).filter((id): id is string => Boolean(id))
  );

  const trailingSprintsUsed = completedExecution.map((sprint) => {
    const summaryVel = sprint.metadata?.summary?.completed_points ?? sprint.metadata?.summary?.velocity;
    if (typeof summaryVel === 'number' && Number.isFinite(summaryVel)) {
      return { name: sprint.name, completed_points: summaryVel };
    }

    const completedPoints = items
      .filter((it) => {
        const matchesSprint = isItemInCanonicalSprint(it, sprint);
        const isDone = COMPLETED_STATUSES.has(String(it.status || '').toLowerCase());
        const isLeaf = !parentIds.has(it.id);
        return matchesSprint && isDone && isLeaf;
      })
      .reduce((sum, it) => sum + getStoryPoints(it), 0);

    return { name: sprint.name, completed_points: completedPoints };
  });

  const trailingVelocity = trailingSprintsUsed.length > 0
    ? Math.round(
        (trailingSprintsUsed.reduce((sum, s) => sum + s.completed_points, 0) / trailingSprintsUsed.length) * 10
      ) / 10
    : 0;

  return { trailingSprintsUsed, trailingVelocity };
}

function compareHorizonItems(a: HorizonWorkItem, b: HorizonWorkItem): number {
  const pA = PRIORITY_WEIGHTS[String(a.metadata?.priority || '').toLowerCase()] || 0;
  const pB = PRIORITY_WEIGHTS[String(b.metadata?.priority || '').toLowerCase()] || 0;
  if (pA !== pB) return pB - pA;

  const wA = getWaveRank(a.metadata?.wave);
  const wB = getWaveRank(b.metadata?.wave);
  if (wA !== wB) return wA - wB;

  const oA = typeof a.order_index === 'number' ? a.order_index : 999999;
  const oB = typeof b.order_index === 'number' ? b.order_index : 999999;
  if (oA !== oB) return oA - oB;

  return String(a.external_ref_id || a.id).localeCompare(String(b.external_ref_id || b.id));
}

/**
 * Partition remaining `not_started` items in the source holding sprint by movable
 * root unit (keeping each story together with its open descendants so budget and
 * scope match `buildPullSprintPlan` exactly) using leaf points per unit.
 */
export function buildHorizonGateReport(
  sprints: HorizonSprint[],
  items: HorizonWorkItem[],
  options: {
    sourceSprint?: string;
    targetSprint?: string;
    windowSize?: number;
  } = {}
): HorizonGateReport {
  const sourceSprint = options.sourceSprint || 'Sprint 2027-Q1';
  const targetSprint = options.targetSprint || 'Sprint 2027-Q2';
  const windowSize = options.windowSize ?? 3;

  const { trailingSprintsUsed, trailingVelocity } = computeTrailingVelocity(
    sprints,
    items,
    windowSize
  );

  const sourceRecord = sprints.find(
    (s) => s.name.toLowerCase() === sourceSprint.toLowerCase() || s.id === sourceSprint
  );
  const canonicalSource = sourceRecord || { id: null, name: sourceSprint };

  const remainingItems = items.filter(
    (it) =>
      isItemInCanonicalSprint(it, canonicalSource) &&
      String(it.status || '').toLowerCase() === 'not_started'
  );
  const remainingById = new Map(remainingItems.map((it) => [it.id, it]));
  const childrenByParent = new Map<string, HorizonWorkItem[]>();

  for (const it of remainingItems) {
    if (it.parent_id && remainingById.has(it.parent_id)) {
      const list = childrenByParent.get(it.parent_id) || [];
      list.push(it);
      childrenByParent.set(it.parent_id, list);
    }
  }

  // Top-level movable units inside the remaining pool (items whose parent is not in remaining).
  const rootUnits = remainingItems
    .filter((it) => !it.parent_id || !remainingById.has(it.parent_id))
    .sort(compareHorizonItems)
    .map((root) => {
      const members: HorizonWorkItem[] = [];
      const queue: HorizonWorkItem[] = [root];
      const seen = new Set<string>();
      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (seen.has(cur.id)) continue;
        seen.add(cur.id);
        members.push(cur);
        for (const child of childrenByParent.get(cur.id) || []) {
          queue.push(child);
        }
      }
      const memberIds = new Set(members.map((m) => m.id));
      const leafPoints = members.reduce((sum, m) => {
        const hasMemberChild = (childrenByParent.get(m.id) || []).some((c) => memberIds.has(c.id));
        return hasMemberChild ? sum : sum + getStoryPoints(m);
      }, 0);
      return { root, members, leafPoints };
    });

  const recommendedPull: HorizonWorkItem[] = [];
  const recommendedSlide: HorizonWorkItem[] = [];
  let pullPoints = 0;
  let slidePoints = 0;

  for (const unit of rootUnits) {
    if (trailingVelocity > 0 && pullPoints + unit.leafPoints <= trailingVelocity) {
      recommendedPull.push(...unit.members);
      pullPoints += unit.leafPoints;
    } else {
      recommendedSlide.push(...unit.members);
      slidePoints += unit.leafPoints;
    }
  }

  const totalRemaining = pullPoints + slidePoints;

  const q2_slide_patch = {
    target_sprint: targetSprint,
    dry_run: true as const,
    updates: recommendedSlide.map((item) => ({
      id: item.id,
      external_ref_id: item.external_ref_id ?? null,
      metadata: {
        ...(item.metadata || {}),
        sprint: targetSprint,
        slid_from_sprint: sourceSprint,
      },
    })),
  };

  const mdLines = [
    `# Quarter-End Horizon Gate Report`,
    ``,
    `- **Source Pool:** ${sourceSprint}`,
    `- **Slide Target:** ${targetSprint}`,
    `- **Trailing Execution Velocity (${trailingSprintsUsed.length}-sprint avg):** ${trailingVelocity}pt`,
    `- **Remaining Not-Started Scope:** ${totalRemaining}pt (${remainingItems.length} items across ${rootUnits.length} unit(s))`,
    ``,
    `## Trailing Completed Execution Sprints`,
    trailingSprintsUsed.length > 0
      ? trailingSprintsUsed.map((s) => `- ${s.name}: ${s.completed_points}pt`).join('\n')
      : `- (no completed execution sprints found)`,
    ``,
    `## Recommended Final Sprint Pull (${pullPoints}pt / ${recommendedPull.length} items)`,
    recommendedPull.length > 0
      ? recommendedPull.map((it) => `- [${it.external_ref_id || it.id}] (${getStoryPoints(it)}pt, ${it.metadata?.priority || 'Unset'}, ${it.metadata?.wave || 'unwaved'}) ${it.title || ''}`).join('\n')
      : `- (none fit within trailing velocity)`,
    ``,
    `## Recommended ${targetSprint} Slide (${slidePoints}pt / ${recommendedSlide.length} items)`,
    recommendedSlide.length > 0
      ? recommendedSlide.map((it) => `- [${it.external_ref_id || it.id}] (${getStoryPoints(it)}pt, ${it.metadata?.priority || 'Unset'}, ${it.metadata?.wave || 'unwaved'}) ${it.title || ''}`).join('\n')
      : `- (none)`,
  ];

  return {
    source_sprint: sourceSprint,
    target_sprint: targetSprint,
    velocity_window: windowSize,
    trailing_sprints_used: trailingSprintsUsed,
    trailing_velocity: trailingVelocity,
    total_remaining_points: totalRemaining,
    recommended_final_sprint_pull: recommendedPull,
    recommended_final_sprint_points: pullPoints,
    recommended_q2_slide: recommendedSlide,
    recommended_q2_slide_points: slidePoints,
    q2_slide_patch,
    markdown: mdLines.join('\n'),
  };
}

export async function runHorizonGateCli(argv = process.argv.slice(2)): Promise<void> {
  const args = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      args.set('json', true);
    } else if (arg.startsWith('--') && i + 1 < argv.length) {
      args.set(arg.slice(2), argv[++i]);
    }
  }

  let sprints: HorizonSprint[];
  let items: HorizonWorkItem[];

  const inputFile = typeof args.get('input') === 'string' ? (args.get('input') as string) : null;
  if (inputFile) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(inputFile), 'utf8'));
    sprints = Array.isArray(raw.sprints) ? raw.sprints : [];
    items = Array.isArray(raw.items) ? raw.items : [];
  } else {
    const api = new SunshadeCliApi({
      projectSlug: typeof args.get('project') === 'string' ? (args.get('project') as string) : undefined,
      tenantSlug: typeof args.get('tenant') === 'string' ? (args.get('tenant') as string) : undefined,
    });
    const slug = api.config.projectSlug;
    const tenantParam = api.config.tenantSlug
      ? `&tenant_slug=${encodeURIComponent(api.config.tenantSlug)}`
      : '';
    const [itemsRes, sprintsRes] = await Promise.all([
      api.request(`/api/v1/items?project_slug=${encodeURIComponent(slug)}${tenantParam}&include_cold_archive=true`),
      api.request(`/api/v1/sprints?project_slug=${encodeURIComponent(slug)}${tenantParam}`),
    ]);
    items = Array.isArray(itemsRes?.items) ? itemsRes.items : [];
    sprints = Array.isArray(sprintsRes?.sprints) ? sprintsRes.sprints : [];
  }

  const report = buildHorizonGateReport(sprints, items, {
    sourceSprint: typeof args.get('source') === 'string' ? (args.get('source') as string) : undefined,
    targetSprint: typeof args.get('target') === 'string' ? (args.get('target') as string) : undefined,
    windowSize: typeof args.get('window') === 'string' ? Number(args.get('window')) : undefined,
  });

  if (args.get('json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(report.markdown);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runHorizonGateCli().catch((err) => {
    console.error('Horizon gate report failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
