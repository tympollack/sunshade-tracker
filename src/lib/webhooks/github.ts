import { extractTaskRefId } from '@/lib/bounties/extractRef';

export interface ExtractedGithubPrInfo {
  number?: number;
  title: string;
  body: string;
  html_url?: string;
  url?: string;
  branch?: string;
  base_branch?: string;
  commit_sha?: string;
  merge_commit_sha?: string;
  merged: boolean;
  raw_state: 'open' | 'closed' | string;
  state: 'open' | 'closed' | 'merged' | string;
  action?: string;
  merged_at?: string | null;
  closed_at?: string | null;
  review_state?: string | null;
  reviewer?: string | null;
  repository?: string | null;
  check_status?: string | null;
  check_conclusion?: string | null;
}

export interface ExtractedGithubWebhookPayload {
  githubEvent: string;
  action: string;
  repository: string | null;
  isPing: boolean;
  isSupported: boolean;
  pr: ExtractedGithubPrInfo | null;
  candidateRefIds: string[];
  commit_sha?: string;
  branch?: string;
}

const GENERAL_MULTI_SEGMENT_REF_REGEX = /\b([A-Z]{2,8}-[A-Z0-9]{2,12}(?:-[A-Z0-9]{1,24})+)\b/gi;
const IGNORED_REF_PREFIXES = new Set(['PATCH-', 'SHA256-', 'UTF-']);

export function extractCandidateRefIds(pr: {
  branch?: string | null;
  title?: string | null;
  body?: string | null;
}): string[] {
  const seen = new Set<string>();
  const results: string[] = [];

  const addRef = (raw?: string | null) => {
    if (!raw) return;
    const normalized = raw.trim().toUpperCase();
    if (!normalized || seen.has(normalized)) return;
    for (const prefix of IGNORED_REF_PREFIXES) {
      if (normalized.startsWith(prefix)) return;
    }
    seen.add(normalized);
    results.push(normalized);
  };

  // Primary structured extractor per field
  addRef(extractTaskRefId([pr.branch]));
  addRef(extractTaskRefId([pr.title]));
  addRef(extractTaskRefId([pr.body]));

  // Multi-segment ref regex sweep for branches/titles/bodies referencing multiple items
  const texts = [pr.branch, pr.title, pr.body].filter(Boolean) as string[];
  for (const text of texts) {
    GENERAL_MULTI_SEGMENT_REF_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = GENERAL_MULTI_SEGMENT_REF_REGEX.exec(text)) !== null) {
      addRef(match[1]);
    }
  }

  return results;
}

export function extractGithubWebhookPayload(
  body: Record<string, any>,
  githubEventHeader?: string | null
): ExtractedGithubWebhookPayload {
  const rawEvent = (githubEventHeader || '').toLowerCase().trim();
  const inferredEvent =
    rawEvent ||
    (body.zen
      ? 'ping'
      : body.review && body.pull_request
      ? 'pull_request_review'
      : body.check_suite
      ? 'check_suite'
      : body.check_run
      ? 'check_run'
      : body.pull_request
      ? 'pull_request'
      : 'unknown');

  const repository = body.repository?.full_name || body.repository?.name || null;
  const action = String(body.action || '');

  if (inferredEvent === 'ping') {
    return {
      githubEvent: 'ping',
      action,
      repository,
      isPing: true,
      isSupported: true,
      pr: null,
      candidateRefIds: [],
    };
  }

  if (inferredEvent === 'pull_request' || inferredEvent === 'pull_request_review') {
    const pullRequest = body.pull_request;
    if (!pullRequest || typeof pullRequest !== 'object') {
      return {
        githubEvent: inferredEvent,
        action,
        repository,
        isPing: false,
        isSupported: false,
        pr: null,
        candidateRefIds: [],
      };
    }

    const merged = Boolean(pullRequest.merged || pullRequest.merged_at);
    const rawState = String(pullRequest.state || 'open').toLowerCase();
    const state = merged ? 'merged' : rawState;
    const htmlUrl = pullRequest.html_url || pullRequest.url || undefined;
    const branch = pullRequest.head?.ref || undefined;
    const commitSha =
      (merged ? pullRequest.merge_commit_sha : undefined) ||
      pullRequest.head?.sha ||
      pullRequest.merge_commit_sha ||
      undefined;

    const reviewState = body.review?.state ? String(body.review.state).toUpperCase() : null;
    const reviewer = body.review?.user?.login || null;

    const pr: ExtractedGithubPrInfo = {
      number: typeof pullRequest.number === 'number' ? pullRequest.number : undefined,
      title: String(pullRequest.title || ''),
      body: String(pullRequest.body || ''),
      html_url: htmlUrl,
      url: htmlUrl,
      branch,
      base_branch: pullRequest.base?.ref || undefined,
      commit_sha: commitSha,
      merge_commit_sha: pullRequest.merge_commit_sha || undefined,
      merged,
      raw_state: rawState,
      state,
      action,
      merged_at: pullRequest.merged_at || null,
      closed_at: pullRequest.closed_at || null,
      review_state: reviewState,
      reviewer,
      repository,
    };

    const candidateRefIds = extractCandidateRefIds(pr);
    return {
      githubEvent: inferredEvent,
      action,
      repository,
      isPing: false,
      isSupported: true,
      pr,
      candidateRefIds,
      commit_sha: commitSha,
      branch,
    };
  }

  if (inferredEvent === 'check_suite' || inferredEvent === 'check_run') {
    const checkObj = body.check_suite || body.check_run || {};
    const pullRequests: any[] = Array.isArray(checkObj.pull_requests) ? checkObj.pull_requests : [];
    const firstPr = pullRequests[0] || null;
    const branch = checkObj.head_branch || firstPr?.head?.ref || undefined;
    const commitSha = checkObj.head_sha || firstPr?.head?.sha || undefined;
    const htmlUrl = firstPr?.html_url || firstPr?.url || checkObj.html_url || undefined;

    const pr: ExtractedGithubPrInfo = {
      number: typeof firstPr?.number === 'number' ? firstPr.number : undefined,
      title: String(firstPr?.title || checkObj.name || ''),
      body: String(firstPr?.body || ''),
      html_url: htmlUrl,
      url: htmlUrl,
      branch,
      commit_sha: commitSha,
      merged: false,
      raw_state: 'open',
      state: 'open',
      action,
      repository,
      check_status: checkObj.status || null,
      check_conclusion: checkObj.conclusion || null,
    };

    const candidateRefIds = extractCandidateRefIds(pr);
    return {
      githubEvent: inferredEvent,
      action,
      repository,
      isPing: false,
      isSupported: true,
      pr,
      candidateRefIds,
      commit_sha: commitSha,
      branch,
    };
  }

  return {
    githubEvent: inferredEvent,
    action,
    repository,
    isPing: false,
    isSupported: false,
    pr: null,
    candidateRefIds: [],
  };
}

export function itemMatchesGithubPr(
  item: Record<string, any> | null | undefined,
  pr: ExtractedGithubPrInfo | null | undefined,
  candidateRefIds: string[] = []
): boolean {
  if (!item || !pr) return false;

  const targetUrl = pr.html_url ? String(pr.html_url).trim().toLowerCase() : '';
  if (targetUrl) {
    const metaPrUrl = item.metadata?.pr_url ? String(item.metadata.pr_url).trim().toLowerCase() : '';
    if (metaPrUrl && metaPrUrl === targetUrl) {
      return true;
    }
    const metaPrUrls = Array.isArray(item.metadata?.pr_urls) ? item.metadata.pr_urls : [];
    if (metaPrUrls.some((u: any) => String(u || '').trim().toLowerCase() === targetUrl)) {
      return true;
    }
  }

  const itemRef = item.external_ref_id ? String(item.external_ref_id).trim().toUpperCase() : '';
  if (!itemRef) return false;

  if (candidateRefIds.some((ref) => ref.toUpperCase() === itemRef)) {
    return true;
  }

  if (pr.branch) {
    const escapedRef = itemRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const boundaryRegex = new RegExp(`(^|[^A-Z0-9_-])${escapedRef}([^A-Z0-9_-]|$)`, 'i');
    if (boundaryRegex.test(pr.branch)) {
      return true;
    }
  }

  return false;
}
