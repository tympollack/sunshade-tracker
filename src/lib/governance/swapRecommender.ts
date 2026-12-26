import type { MetricRules, WorkItem } from '@/types/tracker';
import {
  evaluateProjectedSprintCapacity,
  extractStoryPoints,
  isEmergencyPriority,
  isUnstartedStatus,
} from '@/lib/services/sprintGuardrailService';

export interface SwapRecommendation {
  id: string;
  items: WorkItem[];
  itemIds: string[];
  totalPoints: number;
  wastePoints: number;
  priorityScore: number;
  summaryLabel: string;
}

export interface SwapRecommendationResult {
  requiredPoints: number;
  recommendations: SwapRecommendation[];
  promptMessage: string;
  excludedReasons: Record<string, string>;
}

export interface RecommendZeroSumSwapsParams {
  requiredEjectionPoints: number;
  incomingPoints?: number;
  sprintItems: WorkItem[];
  allProjectItems?: WorkItem[];
  incomingItemId?: string;
  committedPoints?: number;
  enteringItems?: WorkItem[];
  metricKey?: string;
  unit?: string;
  rules?: MetricRules;
  maxRecommendations?: number;
  maxBundleSize?: number;
}

function getPriorityWeight(item: WorkItem): number {
  const raw = String(item.metadata?.priority || (item as any).priority || '')
    .trim()
    .toLowerCase();
  if (raw === 'low' || raw === 'p3' || raw === 'p4') return 1;
  if (!raw || raw === 'medium' || raw === 'normal' || raw === 'p2') return 2;
  if (raw === 'high' || raw === 'p1') return 3;
  if (raw === 'critical' || raw === 'p0' || raw === 'emergency') return 4;
  return 2;
}

function isCompletedOrClosed(status?: string | null, rules?: MetricRules): boolean {
  const norm = String(status || '').trim().toLowerCase();
  if (!norm) return false;
  if (Array.isArray(rules?.completed_statuses) && rules.completed_statuses.length > 0) {
    return rules.completed_statuses.some((s) => s.toLowerCase().trim() === norm);
  }
  return ['complete', 'completed', 'done', 'resolved', 'closed', 'shipped'].includes(norm);
}

function isInProgressLike(status?: string | null, rules?: MetricRules): boolean {
  const norm = String(status || '').trim().toLowerCase();
  if (!norm) return false;
  if (Array.isArray(rules?.in_progress_statuses) && rules.in_progress_statuses.length > 0) {
    if (rules.in_progress_statuses.some((s) => s.toLowerCase().trim() === norm)) {
      return true;
    }
  }
  return !isUnstartedStatus(norm, rules?.unstarted_statuses) && !isCompletedOrClosed(norm, rules);
}

function parseDepRefs(raw: any): string[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [raw];
  return list
    .map((v) => String(v ?? '').trim().toUpperCase())
    .filter(Boolean);
}

function collectSprintDescendants(
  root: WorkItem,
  scope: WorkItem[],
  rules?: MetricRules
): WorkItem[] {
  const visited = new Set<string>();
  if (root.id) visited.add(root.id);
  const descendants: WorkItem[] = [];

  const walk = (currId?: string, currExt?: string | null) => {
    for (const candidate of scope) {
      if (!candidate?.id || visited.has(candidate.id)) continue;
      if (isCompletedOrClosed(candidate.status, rules)) continue;
      const matchesParent =
        (currId && candidate.parent_id === currId) ||
        Boolean(currExt && candidate.parent_id === currExt);
      if (matchesParent) {
        visited.add(candidate.id);
        descendants.push(candidate);
        walk(candidate.id, candidate.external_ref_id);
      }
    }
  };

  walk(root.id, root.external_ref_id);
  return descendants;
}

function expandEjectionBundle(
  selectedRoots: WorkItem[],
  scope: WorkItem[],
  rules?: MetricRules
): WorkItem[] {
  const seen = new Set<string>();
  const expanded: WorkItem[] = [];
  for (const root of selectedRoots) {
    if (root?.id && !seen.has(root.id)) {
      seen.add(root.id);
      expanded.push(root);
    }
    for (const desc of collectSprintDescendants(root, scope, rules)) {
      if (desc?.id && !seen.has(desc.id)) {
        seen.add(desc.id);
        expanded.push(desc);
      }
    }
  }
  return expanded;
}

function formatItemLabel(item: WorkItem, metricKey?: string, unit: string = 'pts'): string {
  const ref = item.external_ref_id || item.title || item.id.slice(0, 8);
  const pts = extractStoryPoints(item, metricKey);
  return `${ref} (${pts}${unit})`;
}

/**
 * Pure algorithmic recommender that identifies optimal unstarted sprint items to eject
 * back to the backlog during mid-flight intake to preserve zero-sum sprint commitment.
 */
export function recommendZeroSumSwaps(
  params: RecommendZeroSumSwapsParams
): SwapRecommendationResult {
  const {
    requiredEjectionPoints,
    incomingPoints,
    sprintItems,
    allProjectItems,
    incomingItemId,
    committedPoints,
    enteringItems,
    metricKey,
    unit = 'pts',
    rules,
    maxRecommendations = 3,
    maxBundleSize = 3,
  } = params;

  const targetPoints = Math.max(0, Number(requiredEjectionPoints) || 0);
  const excludedReasons: Record<string, string> = {};

  if (targetPoints <= 0 || !Array.isArray(sprintItems) || sprintItems.length === 0) {
    return {
      requiredPoints: targetPoints,
      recommendations: [],
      promptMessage: '',
      excludedReasons,
    };
  }

  const dependencyScope = allProjectItems && allProjectItems.length > 0 ? allProjectItems : sprintItems;

  // Build set of external_ref_ids actively depended upon by in-progress items
  const blockedActiveRefs = new Set<string>();
  for (const it of dependencyScope) {
    if (!it || it.id === incomingItemId) continue;
    if (!isInProgressLike(it.status, rules)) continue;
    const refs = parseDepRefs(it.metadata?.depends_on_ref);
    for (const r of refs) {
      const bare = r.includes(':') ? r.slice(r.indexOf(':') + 1) : r;
      blockedActiveRefs.add(bare);
      blockedActiveRefs.add(r);
    }
  }

  // Group items by parent_id to detect siblings already in progress
  const parentsWithActiveSiblings = new Set<string>();
  for (const it of dependencyScope) {
    if (!it?.parent_id) continue;
    if (isInProgressLike(it.status, rules)) {
      parentsWithActiveSiblings.add(String(it.parent_id));
    }
  }

  const nonEmergencyCandidates: Array<{ item: WorkItem; points: number; weight: number }> = [];
  const emergencyCandidates: Array<{ item: WorkItem; points: number; weight: number }> = [];

  for (const item of sprintItems) {
    if (!item?.id) continue;
    if (incomingItemId && item.id === incomingItemId) {
      excludedReasons[item.id] = 'incoming_item';
      continue;
    }
    if (!isUnstartedStatus(item.status, rules?.unstarted_statuses)) {
      excludedReasons[item.id] = 'already_started';
      continue;
    }
    const pts = extractStoryPoints(item, metricKey);
    if (pts <= 0) {
      excludedReasons[item.id] = 'zero_points';
      continue;
    }
    if (item.parent_id && parentsWithActiveSiblings.has(String(item.parent_id))) {
      excludedReasons[item.id] = 'parent_has_in_progress_sibling';
      continue;
    }
    const refUpper = item.external_ref_id ? item.external_ref_id.trim().toUpperCase() : '';
    if (refUpper && blockedActiveRefs.has(refUpper)) {
      excludedReasons[item.id] = 'blocks_active_sprint_item';
      continue;
    }

    const descendants = collectSprintDescendants(item, dependencyScope, rules);
    if (descendants.some((d) => isInProgressLike(d.status, rules))) {
      excludedReasons[item.id] = 'has_in_progress_descendant';
      continue;
    }

    const weight = getPriorityWeight(item);
    if (isEmergencyPriority(item, rules)) {
      excludedReasons[item.id] = 'emergency_priority';
      emergencyCandidates.push({ item, points: pts, weight });
    } else {
      nonEmergencyCandidates.push({ item, points: pts, weight });
    }
  }

  const rawPool = nonEmergencyCandidates.length > 0 ? nonEmergencyCandidates : emergencyCandidates;
  if (rawPool.length === 0) {
    return {
      requiredPoints: targetPoints,
      recommendations: [],
      promptMessage: '',
      excludedReasons,
    };
  }

  // Bound search pool to top 24 candidates prioritizing low priority & proximity to target
  const pool = [...rawPool]
    .sort((a, b) => {
      if (a.weight !== b.weight) return a.weight - b.weight;
      return Math.abs(a.points - targetPoints) - Math.abs(b.points - targetPoints);
    })
    .slice(0, 24);

  const combos: SwapRecommendation[] = [];
  const seenKeys = new Set<string>();

  const useCapacityProjection =
    committedPoints !== undefined &&
    committedPoints !== null &&
    Array.isArray(allProjectItems) &&
    allProjectItems.length > 0 &&
    Array.isArray(enteringItems) &&
    enteringItems.length > 0;

  const considerCombo = (entries: Array<{ item: WorkItem; points: number; weight: number }>) => {
    const sortedIds = entries.map((e) => e.item.id).sort();
    const key = sortedIds.join('|');
    if (seenKeys.has(key)) return;

    const items = entries.map((e) => e.item);
    let totalPoints: number;
    let wastePoints: number;

    if (useCapacityProjection) {
      const expandedEjected = expandEjectionBundle(items, allProjectItems!, rules);
      if (expandedEjected.some((e) => isInProgressLike(e.status, rules))) {
        return;
      }
      const proj = evaluateProjectedSprintCapacity({
        currentSprintItems: allProjectItems!,
        incomingItems: enteringItems!,
        ejectedItems: expandedEjected,
        committedPoints: committedPoints!,
        metricKeyOrSettings: metricKey,
      });
      if (!proj.isSwapSatisfied) return;
      totalPoints = Math.max(0, proj.projectedPoints - proj.afterSwapPoints);
      wastePoints = Math.max(0, totalPoints - targetPoints);
    } else {
      totalPoints = entries.reduce((sum, e) => sum + e.points, 0);
      if (totalPoints < targetPoints) return;
      wastePoints = totalPoints - targetPoints;
    }

    seenKeys.add(key);

    const priorityScore = entries.reduce((sum, e) => sum + e.weight, 0) / entries.length;
    const summaryLabel = items.map((it) => formatItemLabel(it, metricKey, unit)).join(' + ');

    combos.push({
      id: key,
      items,
      itemIds: items.map((it) => it.id),
      totalPoints,
      wastePoints,
      priorityScore,
      summaryLabel,
    });
  };

  const maxSize = Math.max(1, Math.min(3, maxBundleSize));
  const n = pool.length;

  // Size 1
  for (let i = 0; i < n; i++) {
    considerCombo([pool[i]]);
  }
  // Size 2
  if (maxSize >= 2) {
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        considerCombo([pool[i], pool[j]]);
      }
    }
  }
  // Size 3
  if (maxSize >= 3) {
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (!useCapacityProjection && pool[i].points + pool[j].points >= targetPoints) continue;
        for (let k = j + 1; k < n; k++) {
          considerCombo([pool[i], pool[j], pool[k]]);
        }
      }
    }
  }

  combos.sort((a, b) => {
    if (a.wastePoints !== b.wastePoints) return a.wastePoints - b.wastePoints;
    if (Math.abs(a.priorityScore - b.priorityScore) > 0.001) return a.priorityScore - b.priorityScore;
    if (a.items.length !== b.items.length) return a.items.length - b.items.length;
    return a.id.localeCompare(b.id);
  });

  const recommendations = combos.slice(0, Math.max(1, maxRecommendations));
  const displayIncoming = incomingPoints && incomingPoints > 0 ? incomingPoints : targetPoints;
  const promptMessage =
    recommendations.length > 0
      ? `To add this ${displayIncoming}pt task, eject ${recommendations
          .map((r) => `[${r.summaryLabel}]`)
          .join(' or ')} back to backlog`
      : '';

  return {
    requiredPoints: targetPoints,
    recommendations,
    promptMessage,
    excludedReasons,
  };
}
