import { createHmac } from 'node:crypto';
import { isAllowedWebhookUrl } from '@/lib/automation-engine';
import { recordBulkAuditLogs } from '@/lib/audit-log';
import type { ProjectSettings } from '@/types/tracker';
import type {
  FormattedReleaseDigest,
  ReleaseDispatchResult,
  ReleaseNotesDestination,
  ReleaseScopeHarvest,
} from '@/types/release-notes';

/**
 * Interpolates `{{date_slug}}` in a destination markdown file path and rejects path traversal.
 */
export function interpolateFilePath(template: string, releaseDateIso: string): string {
  const dateSlug = String(releaseDateIso || new Date().toISOString()).split('T')[0];
  const rawPath = String(template || 'docs/whats-new/{{date_slug}}.md')
    .replace(/\{\{\s*date_slug\s*\}\}/gi, dateSlug)
    .trim()
    .replace(/^\/+/, '');

  if (!rawPath || rawPath.includes('..') || rawPath.includes('\\')) {
    throw new Error(`Invalid release notes file path: "${template}"`);
  }
  return rawPath;
}

function parseGithubRepo(repoStr?: string | null): { owner: string; repo: string } | null {
  if (!repoStr || typeof repoStr !== 'string') return null;
  const cleaned = repoStr.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const parts = cleaned.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { owner: parts[0], repo: parts[1] };
}

export interface DispatchReleaseNotesOptions {
  tenantId: string;
  projectId: string;
  projectSettings: ProjectSettings | null | undefined;
  harvest: ReleaseScopeHarvest;
  digest: FormattedReleaseDigest;
  destinations: ReleaseNotesDestination[];
  actorId?: string | null;
  actorName?: string | null;
}

/**
 * Dispatches generated release notes digests to configured GitHub repository paths
 * and SSRF-protected HMAC-signed webhooks, recording audit trail entries.
 */
export async function dispatchReleaseNotes(
  options: DispatchReleaseNotesOptions
): Promise<ReleaseDispatchResult[]> {
  const {
    tenantId,
    projectId,
    projectSettings,
    harvest,
    digest,
    destinations,
    actorId,
    actorName,
  } = options;

  const results: ReleaseDispatchResult[] = [];
  const githubToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const parsedRepo = parseGithubRepo(projectSettings?.github_repo);

  for (const dest of destinations || []) {
    if (!dest || typeof dest !== 'object') continue;

    if (dest.type === 'github_commit') {
      let targetPath: string;
      try {
        targetPath = interpolateFilePath(dest.file_path, digest.releaseDate);
      } catch (err: any) {
        results.push({
          type: 'github_commit',
          target: dest.file_path || '',
          status: 'failed',
          error: err.message,
        });
        continue;
      }

      if (!parsedRepo) {
        results.push({
          type: 'github_commit',
          target: targetPath,
          status: 'skipped',
          error: 'Missing or invalid project.settings.github_repo (expected owner/repo).',
        });
        continue;
      }

      if (!githubToken) {
        results.push({
          type: 'github_commit',
          target: `${parsedRepo.owner}/${parsedRepo.repo}:${targetPath}`,
          status: 'skipped',
          error: 'GITHUB_TOKEN is not configured.',
        });
        continue;
      }

      const apiUrl = `https://api.github.com/repos/${encodeURIComponent(parsedRepo.owner)}/${encodeURIComponent(parsedRepo.repo)}/contents/${targetPath.split('/').map(encodeURIComponent).join('/')}`;
      const ghHeaders: Record<string, string> = {
        Authorization: `Bearer ${githubToken}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'SunShade-Tracker-ReleaseNotes/1.0',
      };

      try {
        // Fetch existing file SHA if updating
        let existingSha: string | undefined;
        const getUrl = dest.branch ? `${apiUrl}?ref=${encodeURIComponent(dest.branch)}` : apiUrl;
        const getRes = await fetch(getUrl, {
          method: 'GET',
          headers: ghHeaders,
          signal: AbortSignal.timeout(10000),
        });
        if (getRes.ok) {
          const existingJson = await getRes.json();
          if (existingJson?.sha) existingSha = existingJson.sha;
        }

        const commitMessage =
          dest.commit_message || `docs(release-notes): publish digest for ${digest.releaseDate}`;
        const putRes = await fetch(apiUrl, {
          method: 'PUT',
          headers: ghHeaders,
          body: JSON.stringify({
            message: commitMessage,
            content: Buffer.from(digest.markdown, 'utf-8').toString('base64'),
            ...(dest.branch ? { branch: dest.branch } : {}),
            ...(existingSha ? { sha: existingSha } : {}),
          }),
          signal: AbortSignal.timeout(10000),
        });

        if (!putRes.ok) {
          const errText = await putRes.text().catch(() => '');
          results.push({
            type: 'github_commit',
            target: `${parsedRepo.owner}/${parsedRepo.repo}:${targetPath}`,
            status: 'failed',
            httpStatus: putRes.status,
            error: `GitHub API error (${putRes.status}): ${errText.slice(0, 200)}`,
          });
        } else {
          const putJson = await putRes.json();
          results.push({
            type: 'github_commit',
            target: `${parsedRepo.owner}/${parsedRepo.repo}:${targetPath}`,
            status: 'dispatched',
            httpStatus: putRes.status,
            commitSha: putJson?.commit?.sha || undefined,
          });
        }
      } catch (err: any) {
        results.push({
          type: 'github_commit',
          target: `${parsedRepo.owner}/${parsedRepo.repo}:${targetPath}`,
          status: 'failed',
          error: err?.message || 'GitHub commit dispatch failed',
        });
      }
      continue;
    }

    if (dest.type === 'webhook') {
      const url = String(dest.url || '').trim();
      if (!url || !isAllowedWebhookUrl(url)) {
        results.push({
          type: 'webhook',
          target: url,
          status: 'failed',
          error: `Webhook URL blocked or invalid: "${url}"`,
        });
        continue;
      }

      const payload = {
        markdown: digest.markdown,
        html: digest.html,
        items_count: digest.itemsCount,
        release_date: digest.releaseDate,
        project_slug: harvest.project.slug,
        window: harvest.window,
      };
      const rawBody = JSON.stringify(payload);
      const effectiveSecret = dest.secret || process.env.TRACKER_WEBHOOK_SECRET || '';
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent': 'SunShade-Tracker-ReleaseNotes/1.0',
      };
      if (effectiveSecret) {
        const sig = createHmac('sha256', effectiveSecret).update(rawBody).digest('hex');
        headers['X-Tracker-Signature'] = `sha256=${sig}`;
        headers['X-Hub-Signature-256'] = `sha256=${sig}`;
      }

      try {
        const res = await fetch(url, {
          method: 'POST',
          headers,
          body: rawBody,
          redirect: 'manual',
          signal: AbortSignal.timeout(5000),
        });
        results.push({
          type: 'webhook',
          target: url,
          status: res.ok ? 'dispatched' : 'failed',
          httpStatus: res.status,
          ...(res.ok ? {} : { error: `HTTP ${res.status}` }),
        });
      } catch (err: any) {
        results.push({
          type: 'webhook',
          target: url,
          status: 'failed',
          error: err?.message || 'Webhook dispatch failed',
        });
      }
    }
  }

  if (results.length > 0) {
    await recordBulkAuditLogs([
      {
        tenant_id: tenantId,
        project_id: projectId,
        item_id: projectId,
        actor_id: actorId || null,
        actor_name: actorName || 'Release Notes Dispatcher',
        action: 'update',
        changed_fields: {
          release_notes_dispatch: {
            before: null,
            after: {
              release_date: digest.releaseDate,
              items_count: digest.itemsCount,
              results,
            },
          },
        },
      },
    ]).catch(() => {});
  }

  return results;
}
