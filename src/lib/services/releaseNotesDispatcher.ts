import { createHmac } from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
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
  const cleaned = repoStr
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  const parts = cleaned.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { owner: parts[0], repo: parts[1] };
}

function isRepoAuthorizedByAllowlist(
  owner: string,
  repo: string,
  allowlist: string[]
): boolean {
  const target = `${owner}/${repo}`.toLowerCase();
  const targetOwner = owner.toLowerCase();
  return allowlist.some((entry) => {
    const norm = String(entry || '').trim().toLowerCase();
    if (!norm) return false;
    if (norm.endsWith('/*')) {
      return norm.slice(0, -2) === targetOwner;
    }
    return norm === target;
  });
}

function isBlockedIpAddress(ip: string): boolean {
  const cleaned = String(ip || '').trim().toLowerCase();
  if (!cleaned) return true;

  // Handle IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1)
  if (cleaned.startsWith('::ffff:')) {
    const mapped = cleaned.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) {
      return isBlockedIpAddress(mapped);
    }
  }

  const family = net.isIP(cleaned);
  if (family === 4) {
    const octets = cleaned.split('.').map((p) => Number.parseInt(p, 10));
    if (octets.length !== 4 || octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  if (family === 6) {
    if (cleaned === '::' || cleaned === '::1') return true;
    if (cleaned.startsWith('fc') || cleaned.startsWith('fd')) return true; // ULA fc00::/7
    if (
      cleaned.startsWith('fe8') ||
      cleaned.startsWith('fe9') ||
      cleaned.startsWith('fea') ||
      cleaned.startsWith('feb')
    ) {
      return true; // link-local fe80::/10
    }
    if (cleaned.startsWith('ff')) return true; // multicast
    return false;
  }

  return true;
}

/**
 * Performs both lexical and DNS-resolution SSRF validation on outbound release webhook URLs.
 */
export async function assertSafeWebhookUrl(rawUrl: string): Promise<boolean> {
  if (!rawUrl || !isAllowedWebhookUrl(rawUrl)) return false;
  if (process.env.ALLOW_LOCAL_WEBHOOKS === 'true') return true;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) return false;

  if (net.isIP(hostname) !== 0) {
    return !isBlockedIpAddress(hostname);
  }

  try {
    const records = await dns.lookup(hostname, { all: true });
    if (!Array.isArray(records) || records.length === 0) return false;
    return records.every((rec) => !isBlockedIpAddress(rec.address));
  } catch {
    return false;
  }
}

export interface DispatchReleaseNotesOptions {
  tenantId: string;
  projectId: string;
  projectSettings: ProjectSettings | null | undefined;
  tenantMetadata?: Record<string, any> | null;
  webhookSecret?: string;
  harvest: ReleaseScopeHarvest;
  digest: FormattedReleaseDigest;
  destinations: ReleaseNotesDestination[];
  actorId?: string | null;
  actorName?: string | null;
}

/**
 * Dispatches generated release notes digests to authorized GitHub repository paths
 * and DNS-validated SSRF-protected HMAC-signed webhooks, recording audit trail entries.
 */
export async function dispatchReleaseNotes(
  options: DispatchReleaseNotesOptions
): Promise<ReleaseDispatchResult[]> {
  const {
    tenantId,
    projectId,
    projectSettings,
    tenantMetadata,
    webhookSecret,
    harvest,
    digest,
    destinations,
    actorId,
    actorName,
  } = options;

  const results: ReleaseDispatchResult[] = [];
  const tenantGithubToken =
    typeof tenantMetadata?.github_token === 'string' && tenantMetadata.github_token.trim()
      ? tenantMetadata.github_token.trim()
      : '';
  const sharedGithubToken = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
  const parsedRepo = parseGithubRepo(projectSettings?.github_repo);

  const tenantAllowlist = Array.isArray(tenantMetadata?.allowed_github_repos)
    ? tenantMetadata!.allowed_github_repos.map((s: any) => String(s || ''))
    : [];
  const envAllowlist = String(process.env.RELEASE_NOTES_ALLOWED_REPOS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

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

      const effectiveToken = tenantGithubToken || sharedGithubToken;
      if (!effectiveToken) {
        results.push({
          type: 'github_commit',
          target: `${parsedRepo.owner}/${parsedRepo.repo}:${targetPath}`,
          status: 'skipped',
          error: 'GITHUB_TOKEN is not configured.',
        });
        continue;
      }

      // Require either a tenant-owned GitHub token or explicit workspace-scoped repo
      // allowlist authorization (and deployment allowlist match when configured)
      // before committing with a shared deployment token.
      const authorizedByTenant = isRepoAuthorizedByAllowlist(
        parsedRepo.owner,
        parsedRepo.repo,
        tenantAllowlist
      );
      const authorizedByEnv =
        envAllowlist.length === 0 ||
        isRepoAuthorizedByAllowlist(parsedRepo.owner, parsedRepo.repo, envAllowlist);
      if (!tenantGithubToken && !(authorizedByTenant && authorizedByEnv)) {
        results.push({
          type: 'github_commit',
          target: `${parsedRepo.owner}/${parsedRepo.repo}:${targetPath}`,
          status: 'failed',
          error: `Repository "${parsedRepo.owner}/${parsedRepo.repo}" is not authorized for shared GITHUB_TOKEN publishing.`,
        });
        continue;
      }

      const apiUrl = `https://api.github.com/repos/${encodeURIComponent(parsedRepo.owner)}/${encodeURIComponent(parsedRepo.repo)}/contents/${targetPath.split('/').map(encodeURIComponent).join('/')}`;
      const ghHeaders: Record<string, string> = {
        Authorization: `Bearer ${effectiveToken}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'SunShade-Tracker-ReleaseNotes/1.0',
      };

      try {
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
      const safeUrl = await assertSafeWebhookUrl(url);
      if (!safeUrl) {
        results.push({
          type: 'webhook',
          target: url,
          status: 'failed',
          error: `Webhook URL blocked or invalid: "${url}"`,
        });
        continue;
      }

      const effectiveSecret =
        webhookSecret ||
        (typeof tenantMetadata?.release_notes_webhook_secret === 'string'
          ? tenantMetadata.release_notes_webhook_secret.trim()
          : '') ||
        process.env.TRACKER_WEBHOOK_SECRET ||
        '';

      if (process.env.NODE_ENV === 'production' && !effectiveSecret) {
        results.push({
          type: 'webhook',
          target: url,
          status: 'failed',
          error: 'Unsigned release webhooks are disabled in production without a signing secret.',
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
