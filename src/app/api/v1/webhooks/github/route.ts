import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { verifyHmacSignature } from '@/lib/webhooks/verify-hmac';
import { projectMatchesRepository } from '@/lib/webhooks/deployments';
import {
  extractGithubWebhookPayload,
  itemMatchesGithubPr,
} from '@/lib/webhooks/github';
import { fetchAllRows } from '@/lib/services/postgrest-pagination';
import { triggerAutomationEvent } from '@/lib/automation-engine';

/**
 * POST /api/v1/webhooks/github
 *
 * Receives GitHub pull_request, pull_request_review, check_suite, check_run, and ping webhooks.
 * Verifies X-Hub-Signature-256 against project/tenant (or platform-scoped) HMAC secrets,
 * matches work items by PR URL or branch external_ref_id regex, and dispatches
 * `github_pr_updated` through the project automation engine.
 */
export async function POST(req: NextRequest) {
  const rawBody = await req.text();

  let body: any;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Malformed JSON payload' }, { status: 400 });
  }

  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Invalid webhook payload' }, { status: 400 });
  }

  const githubEventHeader = req.headers.get('x-github-event');
  const signature =
    req.headers.get('x-hub-signature-256') ||
    req.headers.get('x-sunshade-signature') ||
    req.headers.get('x-signature');

  const extracted = extractGithubWebhookPayload(body, githubEventHeader);

  // 1. Resolve tenant workspace
  const searchParams = new URL(req.url).searchParams;
  const tenantSlug =
    req.headers.get('x-tenant-slug') ||
    body.tenant_slug ||
    body.tenant ||
    searchParams.get('tenant') ||
    searchParams.get('tenant_slug') ||
    process.env.TRACKER_TENANT ||
    'pym-energy';

  let tenantQuery: any = supabaseAdmin
    .from('tenants')
    .select('id, slug, name, tier, metadata')
    .eq('slug', tenantSlug);

  if (typeof tenantQuery.is === 'function') {
    tenantQuery = tenantQuery.is('deleted_at', null);
  }

  const { data: tenant, error: tenantErr } = await tenantQuery.maybeSingle();
  if (tenantErr) {
    return NextResponse.json(
      { error: `Database error resolving tenant: ${tenantErr.message}` },
      { status: 500 }
    );
  }
  if (!tenant) {
    return NextResponse.json(
      { error: `Tenant workspace "${tenantSlug}" not found` },
      { status: 404 }
    );
  }

  // 2. Load candidate projects within the tenant
  const targetProjectSlug =
    req.headers.get('x-project-slug') ||
    body.project_slug ||
    body.project ||
    searchParams.get('project') ||
    searchParams.get('project_slug');

  let projectsQuery: any = supabaseAdmin
    .from('projects')
    .select('id, tenant_id, slug, name, settings')
    .eq('tenant_id', tenant.id);

  if (typeof projectsQuery.is === 'function') {
    projectsQuery = projectsQuery.is('deleted_at', null);
  }

  const { data: projectsData, error: projectsErr } = await projectsQuery;
  if (projectsErr) {
    return NextResponse.json(
      { error: `Database error querying projects: ${projectsErr.message}` },
      { status: 500 }
    );
  }

  const allProjects: any[] = Array.isArray(projectsData) ? projectsData : [];
  let candidateProjects = allProjects;

  if (targetProjectSlug) {
    candidateProjects = allProjects.filter((p) => p.slug === targetProjectSlug);
  } else if (extracted.repository) {
    const repoMatched = allProjects.filter((p) =>
      projectMatchesRepository(p, extracted.repository || undefined)
    );
    if (repoMatched.length > 0) {
      candidateProjects = repoMatched;
    }
  }

  // 3. Enforce HMAC SHA-256 verification using server-side tenant metadata secrets only
  // (never read viewer-readable project.settings.github_webhook_secret).
  const getTenantProjectSecret = (project: any): string => {
    const slug = project?.slug;
    if (!slug || typeof slug !== 'string') return '';
    const fromProjectMap = tenant?.metadata?.project_webhook_secrets?.[slug];
    if (typeof fromProjectMap === 'string' && fromProjectMap.trim().length > 0) {
      return fromProjectMap.trim();
    }
    const fromGithubMap = tenant?.metadata?.github_webhook_secrets?.[slug];
    if (typeof fromGithubMap === 'string' && fromGithubMap.trim().length > 0) {
      return fromGithubMap.trim();
    }
    return '';
  };

  const tenantSecret =
    typeof tenant?.metadata?.github_webhook_secret === 'string'
      ? tenant.metadata.github_webhook_secret.trim()
      : '';
  const globalSecret = (
    process.env.GITHUB_WEBHOOK_SECRET ||
    process.env.SUNSHADE_WEBHOOK_SECRET ||
    ''
  ).trim();

  const isPlatformWorkspace =
    tenant.slug === 'pym-energy' ||
    tenant.slug === 'sunshade' ||
    tenant.tier === 'demo' ||
    Boolean(tenant.metadata?.allow_global_webhook_secret);

  const workspaceSecret = tenantSecret || (isPlatformWorkspace ? globalSecret : '');

  let hasAnyConfiguredSecret = Boolean(workspaceSecret);
  const projectsWithOwnSecretIds = new Set<string>();
  const projectSecretAuthorizedProjects: any[] = [];

  for (const proj of candidateProjects) {
    const projSecret = getTenantProjectSecret(proj);
    if (!projSecret) continue;
    hasAnyConfiguredSecret = true;
    projectsWithOwnSecretIds.add(proj.id);
    if (signature && verifyHmacSignature(rawBody, signature, projSecret)) {
      projectSecretAuthorizedProjects.push(proj);
    }
  }

  if (!hasAnyConfiguredSecret) {
    return NextResponse.json(
      {
        error:
          'Unauthorized: GitHub webhook secret is not configured for this project or workspace',
      },
      { status: 401 }
    );
  }

  let authorizedProjects: any[] = [];
  let isValidSig = false;

  if (projectSecretAuthorizedProjects.length > 0) {
    isValidSig = true;
    authorizedProjects = projectSecretAuthorizedProjects;
  } else if (
    workspaceSecret &&
    signature &&
    verifyHmacSignature(rawBody, signature, workspaceSecret)
  ) {
    // Never let a workspace/platform fallback secret authorize projects with their own secret
    const fallbackAuthorized = candidateProjects.filter(
      (proj) => !projectsWithOwnSecretIds.has(proj.id)
    );
    if (fallbackAuthorized.length > 0) {
      isValidSig = true;
      authorizedProjects = fallbackAuthorized;
    }
  }

  if (!isValidSig) {
    return NextResponse.json(
      { error: 'Unauthorized: Invalid or missing GitHub webhook HMAC signature' },
      { status: 401 }
    );
  }

  // 4. Acknowledge ping & unsupported events cleanly
  if (extracted.isPing) {
    return NextResponse.json({
      success: true,
      event: 'ping',
      github_event: 'ping',
      message: 'GitHub webhook handshake verified.',
    });
  }

  if (!extracted.isSupported || !extracted.pr) {
    return NextResponse.json({
      success: true,
      event: extracted.githubEvent,
      ignored: true,
      reason: `Unsupported or incomplete GitHub event "${extracted.githubEvent}"`,
    });
  }

  // 5. Query work items strictly scoped to authorized projects and paginated past PostgREST cap
  if (authorizedProjects.length === 0) {
    return NextResponse.json({
      success: true,
      event: 'github_pr_updated',
      github_event: extracted.githubEvent,
      matched_count: 0,
      matched_refs: [],
      executed_rules: [],
      updated_items: [],
      pr: extracted.pr,
    });
  }

  const authorizedProjectIds = authorizedProjects.map((p) => p.id);

  let itemsQuery: any = supabaseAdmin
    .from('work_items')
    .select('*')
    .eq('tenant_id', tenant.id);

  if (authorizedProjectIds.length === 1) {
    itemsQuery = itemsQuery.eq('project_id', authorizedProjectIds[0]);
  } else if (typeof itemsQuery.in === 'function') {
    itemsQuery = itemsQuery.in('project_id', authorizedProjectIds);
  }

  if (typeof itemsQuery.is === 'function') {
    itemsQuery = itemsQuery.is('deleted_at', null);
  }
  if (typeof itemsQuery.order === 'function') {
    itemsQuery = itemsQuery.order('id', { ascending: true });
  }

  const { data: itemsData, error: itemsErr } = await fetchAllRows<any>(itemsQuery);
  if (itemsErr) {
    return NextResponse.json(
      { error: `Database error querying work items: ${itemsErr.message}` },
      { status: 500 }
    );
  }

  const authorizedProjectIdSet = new Set(authorizedProjectIds);
  const candidateItems: any[] = (Array.isArray(itemsData) ? itemsData : []).filter((item) =>
    authorizedProjectIdSet.has(item.project_id)
  );
  const matchedItems = candidateItems.filter((item) =>
    itemMatchesGithubPr(item, extracted.pr, extracted.candidateRefIds)
  );

  if (matchedItems.length === 0) {
    return NextResponse.json({
      success: true,
      event: 'github_pr_updated',
      github_event: extracted.githubEvent,
      matched_count: 0,
      matched_refs: [],
      executed_rules: [],
      updated_items: [],
      pr: extracted.pr,
    });
  }

  // 6. Group matched items by project and invoke automation pipeline
  const itemsByProject = new Map<string, any[]>();
  for (const item of matchedItems) {
    const pid = item.project_id;
    const list = itemsByProject.get(pid) || [];
    list.push(item);
    itemsByProject.set(pid, list);
  }

  const executedRules: string[] = [];
  const updatedItems: any[] = [];
  const createdItems: any[] = [];

  for (const [projectId, projectItems] of itemsByProject.entries()) {
    const project = allProjects.find((p) => p.id === projectId);
    const result = await triggerAutomationEvent({
      tenantId: tenant.id,
      projectId,
      settings: project?.settings || null,
      event: 'github_pr_updated',
      payload: {
        ...extracted,
        source: 'github',
        pr: extracted.pr,
        pr_url: extracted.pr.html_url,
        commit_sha: extracted.pr.commit_sha,
        commit_hash: extracted.pr.commit_sha,
        branch: extracted.pr.branch,
      },
      matchedItems: projectItems,
      actorName: 'GitHub Webhook',
    });

    executedRules.push(...(result.executedRules || []));
    updatedItems.push(...(result.updatedItems || []));
    createdItems.push(...(result.createdItems || []));
  }

  return NextResponse.json({
    success: true,
    event: 'github_pr_updated',
    github_event: extracted.githubEvent,
    matched_count: matchedItems.length,
    matched_refs: matchedItems.map((it) => it.external_ref_id).filter(Boolean),
    executed_rules: executedRules,
    updated_items: updatedItems,
    created_items: createdItems,
    pr: extracted.pr,
  });
}
