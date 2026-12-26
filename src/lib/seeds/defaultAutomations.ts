import type { AutomationRule, ProjectSettings } from '@/types/tracker';

export type WorkflowStatusKey = 'staging_status' | 'review_status' | 'blocked_status';

/**
 * Resolves a dynamic workflow status ID from project settings, honoring explicit
 * `settings.workflow.<key>` overrides and falling back to lifecycle_category / standard status IDs.
 */
export function resolveWorkflowStatus(
  settings: ProjectSettings | Record<string, any> | null | undefined,
  key: WorkflowStatusKey
): string | null {
  const statuses: Array<{ id?: string; lifecycle_category?: string; is_completed?: boolean }> =
    Array.isArray(settings?.statuses) ? settings.statuses : [];
  const hasStatuses = statuses.length > 0;
  const isValidStatus = (candidate: string) =>
    !hasStatuses || statuses.some((s) => s?.id === candidate);

  const configured = settings?.workflow?.[key];
  if (typeof configured === 'string' && configured.trim().length > 0) {
    const trimmed = configured.trim();
    if (isValidStatus(trimmed)) {
      return trimmed;
    }
  }

  if (key === 'staging_status') {
    const byLifecycle = statuses.find((s) => s?.lifecycle_category === 'staging' && s?.id);
    if (byLifecycle?.id) return byLifecycle.id;
    const byId = statuses.find((s) => String(s?.id || '').toLowerCase() === 'staging');
    if (byId?.id) return byId.id;
    const firstCompleted = statuses.find((s) => s?.is_completed === true && s?.id);
    if (firstCompleted?.id) return firstCompleted.id;
    return hasStatuses ? null : 'complete';
  }

  if (key === 'review_status') {
    const byLifecycle = statuses.find((s) => s?.lifecycle_category === 'verification' && s?.id);
    if (byLifecycle?.id) return byLifecycle.id;
    const byId = statuses.find((s) =>
      ['in_review', 'review', 'code_review', 'peer_review'].includes(String(s?.id || '').toLowerCase())
    );
    if (byId?.id) return byId.id;
    return hasStatuses ? null : 'in_review';
  }

  const blocked = statuses.find((s) => String(s?.id || '').toLowerCase() === 'blocked');
  if (blocked?.id) return blocked.id;
  return hasStatuses ? null : 'blocked';
}

/**
 * Declarative default automation rules for GitHub PR lifecycle reconciliation.
 * Activated automatically when `github_pr_updated` fires and a project defines
 * no custom rule listening for `github_pr_updated`.
 */
export const DEFAULT_GITHUB_AUTOMATIONS: AutomationRule[] = [
  {
    id: 'default-github-pr-merged',
    name: 'GitHub PR Merged -> Move to Staging & Stamp Metadata',
    description: 'Stamps merged_at and commit_hash metadata and transitions work item to configured staging_status.',
    enabled: true,
    trigger: {
      event: 'github_pr_updated',
    },
    conditions: [
      {
        field: 'pr.merged',
        operator: '$eq',
        value: true,
      },
    ],
    actions: [
      {
        type: 'patch_metadata',
        metadata: {
          merged_at: '{{NOW()}}',
          commit_hash: '{{pr.commit_sha}}',
          pr_url: '{{pr.html_url}}',
          pr_state: 'merged',
        },
      },
      {
        type: 'transition_status',
        status: '{{settings.workflow.staging_status}}',
      },
    ],
  },
  {
    id: 'default-github-pr-approved',
    name: 'GitHub PR Approved -> Append Approval Badge',
    description: 'Records GitHub PR approval state and appends reviewer approval badge to item metadata.',
    enabled: true,
    trigger: {
      event: 'github_pr_updated',
    },
    conditions: [
      {
        field: 'pr.review_state',
        operator: '$eq',
        value: 'APPROVED',
      },
    ],
    actions: [
      {
        type: 'patch_metadata',
        metadata: {
          github_review_state: 'APPROVED',
          pr_approved: true,
          approved_at: '{{NOW()}}',
          approval_badge: 'Approved by {{pr.reviewer}}',
        },
      },
    ],
  },
  {
    id: 'default-github-pr-closed-unmerged',
    name: 'GitHub PR Closed Without Merge -> Block & Comment',
    description: 'Flags work item as blocked and posts a reconciliation comment when a PR closes unmerged.',
    enabled: true,
    trigger: {
      event: 'github_pr_updated',
    },
    conditions: [
      {
        field: 'pr.raw_state',
        operator: '$eq',
        value: 'closed',
      },
      {
        field: 'pr.merged',
        operator: '$eq',
        value: false,
        logic: 'AND',
      },
    ],
    actions: [
      {
        type: 'transition_status',
        status: '{{settings.workflow.blocked_status}}',
      },
      {
        type: 'add_comment',
        content: 'PR closed without merge',
      },
    ],
  },
  {
    id: 'default-github-pr-opened',
    name: 'GitHub PR Opened -> Move to Review',
    description: 'Populates pr_url/commit_hash metadata and transitions work item to review_status when opened.',
    enabled: true,
    trigger: {
      event: 'github_pr_updated',
    },
    conditions: [
      {
        field: 'pr.action',
        operator: '$in',
        value: ['opened', 'reopened', 'ready_for_review'],
      },
    ],
    actions: [
      {
        type: 'patch_metadata',
        metadata: {
          pr_url: '{{pr.html_url}}',
          commit_hash: '{{pr.commit_sha}}',
          pr_state: 'open',
        },
      },
      {
        type: 'transition_status',
        status: '{{settings.workflow.review_status}}',
      },
    ],
  },
];
