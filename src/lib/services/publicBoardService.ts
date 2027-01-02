export type PublicLifecycleStage = 'execution' | 'verification' | 'staging';

export const PUBLIC_LIFECYCLE_STAGES: readonly PublicLifecycleStage[] = [
  'execution',
  'verification',
  'staging',
] as const;

export interface PublicBoardItem {
  id: string;
  external_ref_id: string | null;
  title: string;
  description: string | null;
  item_type: string;
  status: string;
  stage: PublicLifecycleStage;
  priority: string | null;
  order_index: number;
  updated_at: string | null;
}

export interface RawProjectSettings {
  is_public?: boolean | string;
  statuses?: Array<{
    id?: string;
    label?: string;
    is_completed?: boolean;
    lifecycle_category?: string;
  }>;
  [key: string]: unknown;
}

export interface RawWorkItemRow {
  id: string;
  external_ref_id?: string | null;
  title?: string | null;
  description?: string | null;
  item_type?: string | null;
  status?: string | null;
  order_index?: number | null;
  updated_at?: string | null;
  metadata?: Record<string, unknown> | null;
}

const SECRET_AND_PII_SCRUBBERS: Array<[RegExp, string]> = [
  [/(?:ghp_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[REDACTED]'],
  [/(?:tk_live_[a-z0-9_]{12,}|tk_test_[a-z0-9_]{12,}|sk_live_[A-Za-z0-9]{12,})/g, '[REDACTED]'],
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g, '[REDACTED]'],
  [/(?:Bearer\s+)[A-Za-z0-9_.-]{12,}/gi, 'Bearer [REDACTED]'],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[REDACTED_IP]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]'],
  [/(?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?[^\s"',;}\]]{6,}/gi, '[REDACTED_CREDENTIAL]'],
];

/**
 * Strictly checks whether a project opts into token-less public transparency.
 */
export function isProjectPublic(settings: RawProjectSettings | null | undefined): boolean {
  if (!settings || typeof settings !== 'object') return false;
  return settings.is_public === true || settings.is_public === 'true';
}

/**
 * Scrubs accidental tokens, API keys, emails, and IP addresses from public prose.
 */
export function sanitizePublicText(input: string | null | undefined): string | null {
  if (typeof input !== 'string') return null;
  let cleaned = input.trim();
  if (!cleaned) return null;
  for (const [pattern, replacement] of SECRET_AND_PII_SCRUBBERS) {
    cleaned = cleaned.replace(pattern, replacement);
  }
  return cleaned.length > 400 ? `${cleaned.slice(0, 397)}...` : cleaned;
}

/**
 * Maps a work item to one of the three public civic lifecycle stages:
 * `execution`, `verification`, or `staging`. Returns null if the item should
 * stay off the public lifecycle board (e.g., internal backlog/unplanned/draft).
 */
export function resolvePublicLifecycleStage(
  item: RawWorkItemRow,
  settings?: RawProjectSettings | null
): PublicLifecycleStage | null {
  const meta = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
  const explicitStage = String(meta.public_stage ?? meta.lifecycle_stage ?? '')
    .toLowerCase()
    .trim();

  if (
    explicitStage === 'execution' ||
    explicitStage === 'verification' ||
    explicitStage === 'staging'
  ) {
    return explicitStage;
  }

  // Respect explicit non-public opt-out on individual work items.
  if (meta.visibility === 'private' || meta.is_public === false) {
    return null;
  }

  const status = String(item.status || '').toLowerCase().trim();
  if (!status) return null;

  if (
    status === 'execution' ||
    status === 'in_progress' ||
    status === 'doing' ||
    status === 'active'
  ) {
    return 'execution';
  }
  if (
    status === 'verification' ||
    status === 'in_review' ||
    status === 'review' ||
    status === 'qa' ||
    status === 'testing'
  ) {
    return 'verification';
  }
  if (
    status === 'staging' ||
    status === 'staged' ||
    status === 'ready' ||
    status === 'complete' ||
    status === 'completed' ||
    status === 'done' ||
    status === 'shipped' ||
    status === 'released' ||
    status === 'resolved' ||
    status === 'published'
  ) {
    return 'staging';
  }

  // Honor custom project status taxonomy lifecycle categories when defined.
  const matchedStatus = Array.isArray(settings?.statuses)
    ? settings.statuses.find((s) => String(s?.id || '').toLowerCase().trim() === status)
    : undefined;

  if (matchedStatus?.is_completed === true) return 'staging';
  const category = String(matchedStatus?.lifecycle_category || '').toLowerCase().trim();
  if (category === 'terminal') return 'staging';
  if (category === 'active') return 'execution';

  return null;
}

/**
 * Projects a raw `tracker.work_items` row onto a strict public-safe allowlist.
 * Never returns internal comments, agent prompts, API keys, runtime logs, or IP telemetry.
 */
export function sanitizePublicWorkItem(
  item: RawWorkItemRow,
  settings?: RawProjectSettings | null
): PublicBoardItem | null {
  const stage = resolvePublicLifecycleStage(item, settings);
  if (!stage) return null;

  const meta = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
  const priority =
    typeof meta.priority === 'string' && meta.priority.trim()
      ? meta.priority.trim()
      : null;

  return {
    id: item.id,
    external_ref_id: typeof item.external_ref_id === 'string' ? item.external_ref_id : null,
    title: sanitizePublicText(item.title) || 'Untitled Item',
    description: sanitizePublicText(item.description),
    item_type: typeof item.item_type === 'string' && item.item_type.trim() ? item.item_type.trim() : 'task',
    status: typeof item.status === 'string' && item.status.trim() ? item.status.trim() : stage,
    stage,
    priority,
    order_index: typeof item.order_index === 'number' && Number.isFinite(item.order_index) ? item.order_index : 0,
    updated_at: typeof item.updated_at === 'string' ? item.updated_at : null,
  };
}

/**
 * Builds the sanitized public board array sorted deterministically by order_index.
 */
export function buildPublicBoardItems(
  rows: RawWorkItemRow[],
  settings?: RawProjectSettings | null
): PublicBoardItem[] {
  const sanitized: PublicBoardItem[] = [];
  for (const row of rows) {
    const projected = sanitizePublicWorkItem(row, settings);
    if (projected) sanitized.push(projected);
  }
  sanitized.sort((a, b) => a.order_index - b.order_index || a.title.localeCompare(b.title));
  return sanitized;
}
