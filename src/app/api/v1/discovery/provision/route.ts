import { NextRequest, NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { authenticate } from '@/lib/auth-guard';
import { supabaseAdmin } from '@/lib/db';
import {
  discoverySubmissionSchema,
  computeAnnualLaborRecovery,
  type DiscoverySubmission,
} from '@/lib/discovery-schema';
import { verifyDiscoveryProvisionToken } from '@/lib/discovery-auth';
import { matchArchetype, type ProjectBlueprint } from '@/lib/services/archetypeMatcher';
import { generateProposalBrief } from '@/lib/services/proposalBriefGenerator';
import { applyServiceTierDefaults } from '@/lib/dynamic-schema';
import { buildTemplateRecords } from '@/lib/automation-engine';
import { computeChangedFields, recordBulkAuditLogs } from '@/lib/audit-log';
import type {
  ProjectSettings,
  ProjectTemplateItem,
  ServiceTierLevel,
  StatusDefinition,
  WorkItem,
} from '@/types/tracker';
import type { LedgerMode } from '@/types/statements';

const provisionBodySchema = z.object({
  submissionId: z.string().trim().min(1, 'submissionId is required'),
  targetWorkspaceId: z.string().trim().min(1).optional(),
  provisionToken: z.string().trim().min(1).optional(),
});

/**
 * Fixed route segments under `src/app/(dashboard)/[tenantSlug]/` and
 * `src/app/(public)/[tenantSlug]/` (plus `portfolio` overview alias).
 * Project slugs matching these segments would be shadowed by static pages.
 */
const RESERVED_PROJECT_SLUGS = new Set([
  'all',
  'portfolio',
  'settings',
  'sprints',
  'statements',
  'bounties',
]);

const ENGAGEMENT_TO_SERVICE_TIER: Record<
  DiscoverySubmission['engagementTarget'],
  ServiceTierLevel
> = {
  self_serve: 'tier_1_sovereign',
  diagnostic_audit: 'tier_2_catalyst',
  advisory: 'tier_3_fractional',
};

const DISCOVERY_HIERARCHY = [
  { type: 'epic', label: 'Epic', level: 1, allowed_parents: [], color: '#38bdf8' },
  { type: 'story', label: 'Story', level: 2, allowed_parents: ['epic'], color: '#34d399' },
  { type: 'task', label: 'Task', level: 3, allowed_parents: ['story', 'epic'], color: '#fbbf24' },
  { type: 'subtask', label: 'Subtask', level: 4, allowed_parents: ['task'], color: '#a78bfa' },
];

const DISCOVERY_CUSTOM_FIELDS = [
  'priority',
  'complexity',
  'archetype',
  'source',
  'estimated_hours',
];

function slugify(value: string, fallback = 'discovery-project'): string {
  const cleaned = value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

function resolveBaseProjectSlug(companySlug: string): string {
  return RESERVED_PROJECT_SLUGS.has(companySlug)
    ? `${companySlug}-discovery`
    : companySlug;
}

function buildDiscoveryEpicRef(companySlug: string): string {
  const token = companySlug.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `EPIC-DISCOVERY-${token || 'PROJECT'}`;
}

function buildBlueprintStatuses(blueprint: ProjectBlueprint): StatusDefinition[] {
  return blueprint.settings.statuses.map((s) => ({
    ...s,
    ...(s.id === 'complete' ? { is_completed: true } : {}),
  }));
}

function buildDiagnosticTaskTemplates(
  data: DiscoverySubmission,
  blueprint: ProjectBlueprint,
  annualLaborRecovery: number
): ProjectTemplateItem[] {
  const recommendedBacklog = blueprint.template
    .map((item) => `- ${item.title}: ${item.description ?? ''}`.trim())
    .join('\n');

  return [
    {
      external_ref_id: 'RECON',
      title: 'Company Recon',
      description: [
        `Baseline operational reconnaissance for ${data.companyName} (${data.domain}).`,
        `Industry: ${data.industry}. Current stack: ${data.coreStack.join(', ')}.`,
        `Primary friction: ${data.primaryPainPoint} (~${data.wastedHoursPerWeek} hrs/week wasted).`,
      ].join('\n'),
      item_type: 'task',
      status: 'not_started',
      metadata: {
        source: 'discovery',
        diagnostic_step: 'company_recon',
        archetype: blueprint.archetype,
      },
    },
    {
      external_ref_id: 'TECH-DEBT-AUDIT',
      title: 'Tech Debt Audit',
      description: [
        `Audit integration seams, manual re-entry paths, and data quality risks across: ${data.coreStack.join(', ')}.`,
        `Hosting target: ${data.hostingPreference}.`,
        `Estimated recoverable labor: $${annualLaborRecovery.toLocaleString('en-US')}/yr.`,
      ].join('\n'),
      item_type: 'task',
      status: 'not_started',
      metadata: {
        source: 'discovery',
        diagnostic_step: 'tech_debt_audit',
        archetype: blueprint.archetype,
      },
    },
    {
      external_ref_id: 'ARCH-BRIEF',
      title: 'Proposed Architecture Brief',
      description: [
        `Synthesize the ${blueprint.label} architecture brief and implementation sequence.`,
        '',
        'Recommended starter backlog:',
        recommendedBacklog,
      ].join('\n'),
      item_type: 'task',
      status: 'not_started',
      metadata: {
        source: 'discovery',
        diagnostic_step: 'proposed_architecture_brief',
        archetype: blueprint.archetype,
        archetype_backlog: blueprint.template.map((t) => ({
          external_ref_id: t.external_ref_id ?? null,
          title: t.title,
        })),
      },
    },
  ];
}

function resolveLedgerMode(blueprint: ProjectBlueprint): LedgerMode {
  return blueprint.settings.ledger_mode === 'audited_production'
    ? 'audited_production'
    : 'standard_workspace';
}

function safeRevalidatePaths(paths: string[]) {
  for (const p of paths) {
    try {
      revalidatePath(p);
    } catch {
      // Safe outside active Next.js request context (e.g., unit tests)
    }
  }
}

interface DiscoverySubmissionRow {
  id: string;
  company_name?: string | null;
  domain?: string | null;
  industry?: string | null;
  payload: unknown;
  archetype?: string | null;
  annual_labor_recovery?: number | null;
}

interface ProjectRow {
  id: string;
  tenant_id: string;
  slug: string;
  name: string;
  description?: string | null;
  settings: ProjectSettings;
  deleted_at?: string | null;
}

function isMissingSprintIdColumnError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  const msg = String(error.message || '');
  return (
    error.code === '42703' ||
    error.code === 'PGRST204' ||
    /column .*sprint_id.* does not exist|could not find the 'sprint_id' column/i.test(msg)
  );
}

/**
 * Inserts only missing discovery diagnostic tasks without overwriting active or
 * soft-deleted rows so replay preserves user edits and intentional deletions.
 */
async function seedMissingDiagnosticTasks(params: {
  tenantId: string;
  projectId: string;
  epic: WorkItem;
  template: ProjectTemplateItem[];
  settings: ProjectSettings;
  actorId: string | null;
  actorName: string | null;
}): Promise<{ tasks: WorkItem[]; error: string | null }> {
  const records = buildTemplateRecords({
    tenantId: params.tenantId,
    projectId: params.projectId,
    template: params.template,
    parentItem: params.epic,
    settings: params.settings,
    actorId: params.actorId,
  });

  if (records.length === 0) {
    return { tasks: [], error: null };
  }

  const extRefIds = records
    .map((r: { external_ref_id?: string | null }) => r.external_ref_id)
    .filter((id): id is string => Boolean(id));

  const priorChildMap = new Map<string, WorkItem>();
  if (extRefIds.length > 0) {
    const { data: priors, error: priorErr } = await supabaseAdmin
      .from('work_items')
      .select('*')
      .eq('project_id', params.projectId)
      .in('external_ref_id', extRefIds);

    if (priorErr) {
      return {
        tasks: [],
        error: `Failed to check existing diagnostic tasks: ${priorErr.message}`,
      };
    }

    for (const p of (priors || []) as WorkItem[]) {
      if (p.external_ref_id) {
        priorChildMap.set(p.external_ref_id, p);
      }
    }
  }

  // Never overwrite existing active or soft-deleted tasks on replay.
  const missingRecords = records.filter((rec: { external_ref_id?: string | null }) => {
    if (!rec.external_ref_id) return true;
    return !priorChildMap.has(rec.external_ref_id);
  });

  if (missingRecords.length === 0) {
    return { tasks: Array.from(priorChildMap.values()), error: null };
  }

  let { data: inserted, error: insertErr } = await supabaseAdmin
    .from('work_items')
    .insert(missingRecords)
    .select('*');

  if (insertErr && isMissingSprintIdColumnError(insertErr)) {
    const fallbackRecords = missingRecords.map((rec: Record<string, unknown>) => {
      const copy = { ...rec };
      delete copy.sprint_id;
      return copy;
    });
    const retry = await supabaseAdmin
      .from('work_items')
      .insert(fallbackRecords)
      .select('*');
    inserted = retry.data;
    insertErr = retry.error;
  }

  if (insertErr) {
    return {
      tasks: Array.from(priorChildMap.values()),
      error: `Failed to insert diagnostic tasks: ${insertErr.message}`,
    };
  }

  const insertedTasks = (inserted || []) as WorkItem[];

  if (insertedTasks.length > 0) {
    await recordBulkAuditLogs(
      insertedTasks.map((task) => ({
        tenant_id: params.tenantId,
        project_id: params.projectId,
        item_id: task.id,
        actor_id: params.actorId,
        actor_name: params.actorName,
        action: 'create' as const,
        changed_fields: computeChangedFields(null, task),
      }))
    );
  }

  return {
    tasks: [...Array.from(priorChildMap.values()), ...insertedTasks],
    error: null,
  };
}

/**
 * POST /api/v1/discovery/provision
 *
 * Privileged provisioning endpoint that idempotently creates (or reuses) a tracker
 * project configured from a discovery submission's archetype blueprint, service tier
 * defaults, ledger mode, and sparse workspace efficiency inheritance, then seeds
 * the initial discovery epic and 3 diagnostic tasks without overwriting existing or
 * soft-deleted items.
 */
export async function POST(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth.errorResponse) return auth.errorResponse;
  const authCtx = auth.context;

  if (authCtx.role === 'viewer') {
    return NextResponse.json(
      { error: 'Forbidden: Viewer role cannot provision projects' },
      { status: 403 }
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsedBody = provisionBodySchema.safeParse(body);
  if (!parsedBody.success) {
    return NextResponse.json(
      { error: 'Validation failed', issues: parsedBody.error.issues },
      { status: 400 }
    );
  }

  const { submissionId, targetWorkspaceId } = parsedBody.data;
  const headerToken = req.headers.get('x-discovery-token')?.trim() || null;
  const provisionToken = parsedBody.data.provisionToken || headerToken;

  if (targetWorkspaceId && targetWorkspaceId !== authCtx.tenant.id) {
    return NextResponse.json(
      { error: 'Forbidden: targetWorkspaceId does not match authenticated workspace' },
      { status: 403 }
    );
  }

  // Source authorization: require a valid HMAC-signed submission token (fail closed).
  if (!verifyDiscoveryProvisionToken(submissionId, provisionToken)) {
    return NextResponse.json(
      { error: 'Forbidden: Valid discovery submission authorization token is required' },
      { status: 403 }
    );
  }

  const tenant = authCtx.tenant;

  try {
    // 1. Prevent claiming a submission already provisioned to a different workspace (active or archived).
    const { data: claimedProject, error: claimCheckErr } = await supabaseAdmin
      .from('projects')
      .select('id, tenant_id, deleted_at')
      .eq('settings->>discovery_submission_id', submissionId)
      .neq('tenant_id', tenant.id)
      .limit(1)
      .maybeSingle();

    if (claimCheckErr) {
      return NextResponse.json(
        { error: `Failed to verify discovery submission ownership: ${claimCheckErr.message}` },
        { status: 500 }
      );
    }

    if (claimedProject) {
      return NextResponse.json(
        { error: 'Forbidden: Discovery submission belongs to another workspace' },
        { status: 403 }
      );
    }

    // 2. Retrieve discovery submission & compute archetype blueprint
    const { data: submission, error: subErr } = await supabaseAdmin
      .from('discovery_submissions')
      .select('id, company_name, domain, industry, payload, archetype, annual_labor_recovery')
      .eq('id', submissionId)
      .maybeSingle();

    if (subErr) {
      return NextResponse.json(
        { error: `Failed to retrieve discovery submission: ${subErr.message}` },
        { status: 500 }
      );
    }

    if (!submission) {
      return NextResponse.json(
        { error: 'Discovery submission not found' },
        { status: 404 }
      );
    }

    const subRow = submission as DiscoverySubmissionRow;
    const parsed = discoverySubmissionSchema.safeParse(subRow.payload);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Discovery submission payload is invalid' },
        { status: 422 }
      );
    }

    const data = parsed.data;
    const blueprint = matchArchetype(data);
    const brief = generateProposalBrief(data, blueprint);
    const annualLaborRecovery =
      typeof subRow.annual_labor_recovery === 'number' && Number.isFinite(subRow.annual_labor_recovery)
        ? subRow.annual_labor_recovery
        : computeAnnualLaborRecovery(data.wastedHoursPerWeek);

    const companySlug = slugify(data.companyName, 'discovery-project');
    const baseProjectSlug = resolveBaseProjectSlug(companySlug);
    const epicRefId = buildDiscoveryEpicRef(companySlug);
    const requestedServiceTier = ENGAGEMENT_TO_SERVICE_TIER[data.engagementTarget];
    const tierDefaults = applyServiceTierDefaults({ service_tier: requestedServiceTier });
    const ledgerMode = resolveLedgerMode(blueprint);

    const projectSettings: ProjectSettings = {
      schema_version: '1.0',
      hierarchy: DISCOVERY_HIERARCHY,
      statuses: buildBlueprintStatuses(blueprint),
      custom_fields: DISCOVERY_CUSTOM_FIELDS,
      ledger_mode: ledgerMode,
      service_tier: tierDefaults.service_tier,
      support_sla_hours: tierDefaults.support_sla_hours,
      onboarding_status: 'blueprint_generated',
      discovery_submission_id: submissionId,
      discovery_epic_ref: epicRefId,
      archetype: blueprint.archetype,
      archetype_label: blueprint.label,
      diagnostic_metadata: {
        tech_stack: data.coreStack,
        primary_friction_domain: data.primaryPainPoint,
        wasted_hours_per_week: data.wastedHoursPerWeek,
        annual_labor_recovery: annualLaborRecovery,
        hosting_preference: data.hostingPreference,
        engagement_target: data.engagementTarget,
        domain: data.domain,
        industry: data.industry,
      },
      // Sparse config so workspace rate/currency updates propagate automatically.
      efficiency_statement: { inherit_workspace_defaults: true },
    };

    // 3. Idempotency check: reuse active project or refuse duplicate over an archived project.
    const { data: existingBySub, error: existingSubErr } = await supabaseAdmin
      .from('projects')
      .select('id, tenant_id, slug, name, description, settings, deleted_at')
      .eq('tenant_id', tenant.id)
      .eq('settings->>discovery_submission_id', submissionId)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();

    if (existingSubErr) {
      return NextResponse.json(
        { error: `Failed to check existing discovery project: ${existingSubErr.message}` },
        { status: 500 }
      );
    }

    if (existingBySub && existingBySub.deleted_at !== null) {
      return NextResponse.json(
        {
          error:
            'Conflict: A discovery project for this submission already exists in this workspace (archived). Restore it instead of creating a duplicate.',
        },
        { status: 409 }
      );
    }

    let project: ProjectRow | null = (existingBySub as ProjectRow | null) ?? null;
    let alreadyExisted = Boolean(project);

    if (!project) {
      // Check slug collision with an unrelated project in the same workspace
      const { data: existingBySlug, error: slugErr } = await supabaseAdmin
        .from('projects')
        .select('id, tenant_id, slug, name, description, settings, deleted_at')
        .eq('tenant_id', tenant.id)
        .eq('slug', baseProjectSlug)
        .is('deleted_at', null)
        .maybeSingle();

      if (slugErr) {
        return NextResponse.json(
          { error: `Failed to check project slug availability: ${slugErr.message}` },
          { status: 500 }
        );
      }

      const existingSlugRow = existingBySlug as ProjectRow | null;
      let targetSlug = baseProjectSlug;

      if (existingSlugRow) {
        if (existingSlugRow.settings?.discovery_submission_id === submissionId) {
          project = existingSlugRow;
          alreadyExisted = true;
        } else {
          const suffix =
            submissionId.replace(/[^a-z0-9]/gi, '').slice(0, 6).toLowerCase() || 'disc';
          targetSlug = `${baseProjectSlug}-${suffix}`;
        }
      }

      if (!project) {
        const { data: inserted, error: insertErr } = await supabaseAdmin
          .from('projects')
          .insert({
            tenant_id: tenant.id,
            slug: targetSlug,
            name: data.companyName,
            description: `${blueprint.label} diagnostic project provisioned from discovery submission.`,
            app_id: 'core',
            settings: projectSettings,
          })
          .select('id, tenant_id, slug, name, description, settings, deleted_at')
          .single();

        if (insertErr) {
          if (insertErr.code === '23505') {
            const { data: raced, error: raceErr } = await supabaseAdmin
              .from('projects')
              .select('id, tenant_id, slug, name, description, settings, deleted_at')
              .eq('tenant_id', tenant.id)
              .eq('slug', targetSlug)
              .is('deleted_at', null)
              .maybeSingle();

            if (raceErr || !raced) {
              return NextResponse.json(
                {
                  error: `Failed to resolve concurrent project creation: ${raceErr?.message || insertErr.message}`,
                },
                { status: 500 }
              );
            }
            const racedRow = raced as ProjectRow;
            if (racedRow.settings?.discovery_submission_id !== submissionId) {
              return NextResponse.json(
                { error: `Project slug "${targetSlug}" is already in use by another project.` },
                { status: 409 }
              );
            }
            project = racedRow;
            alreadyExisted = true;
          } else {
            return NextResponse.json(
              { error: `Failed to create project: ${insertErr.message}` },
              { status: 500 }
            );
          }
        } else {
          project = inserted as ProjectRow;

          // Post-insert exclusivity check for overlapping cross-tenant claims.
          // NOTE: Enforce a unique partial DB index on (settings->>'discovery_submission_id')
          // in sunshade-db-platform for full database-level atomicity.
          const { data: allClaims, error: claimVerifyErr } = await supabaseAdmin
            .from('projects')
            .select('id, tenant_id, created_at')
            .eq('settings->>discovery_submission_id', submissionId)
            .order('created_at', { ascending: true })
            .order('id', { ascending: true });

          if (claimVerifyErr) {
            return NextResponse.json(
              { error: `Failed to verify exclusive discovery claim: ${claimVerifyErr.message}` },
              { status: 500 }
            );
          }

          const claimRows = (allClaims || []) as Array<{
            id: string;
            tenant_id: string;
            created_at?: string;
          }>;
          const winner = claimRows[0];
          if (winner && winner.id !== project.id && winner.tenant_id !== tenant.id) {
            const { error: cleanupErr } = await supabaseAdmin
              .from('projects')
              .delete()
              .eq('id', project.id)
              .eq('tenant_id', tenant.id);
            if (cleanupErr) {
              console.error(
                '[discovery:provision] Failed to roll back losing claim project:',
                cleanupErr.message
              );
            }
            return NextResponse.json(
              { error: 'Forbidden: Discovery submission belongs to another workspace' },
              { status: 403 }
            );
          }
        }
      }
    }

    // 4. Instantiate Initial Discovery Epic ONLY if absent (never overwrite active or deleted rows)
    const { data: existingEpic, error: epicLookupErr } = await supabaseAdmin
      .from('work_items')
      .select('*')
      .eq('project_id', project.id)
      .eq('external_ref_id', epicRefId)
      .maybeSingle();

    if (epicLookupErr) {
      return NextResponse.json(
        { error: `Failed to check discovery epic: ${epicLookupErr.message}` },
        { status: 500 }
      );
    }

    let epic: WorkItem;
    let tasks: WorkItem[] = [];

    if (existingEpic) {
      epic = existingEpic as WorkItem;
      // Only seed missing diagnostic tasks when the epic is still active.
      if (existingEpic.deleted_at === null) {
        const diagnosticTemplate = buildDiagnosticTaskTemplates(data, blueprint, annualLaborRecovery);
        const seedRes = await seedMissingDiagnosticTasks({
          tenantId: tenant.id,
          projectId: project.id,
          epic,
          template: diagnosticTemplate,
          settings: project.settings || projectSettings,
          actorId: authCtx.userId,
          actorName: authCtx.userName ?? null,
        });
        if (seedRes.error) {
          return NextResponse.json({ error: seedRes.error }, { status: 500 });
        }
        tasks = seedRes.tasks;
      }
    } else {
      const nowIso = new Date().toISOString();
      const { data: insertedEpic, error: epicErr } = await supabaseAdmin
        .from('work_items')
        .insert({
          tenant_id: tenant.id,
          project_id: project.id,
          parent_id: null,
          external_ref_id: epicRefId,
          item_type: 'epic',
          status: 'not_started',
          title: `Discovery Blueprint: ${data.companyName}`,
          description: brief.markdown,
          order_index: 1000,
          metadata: {
            source: 'discovery',
            submission_id: submissionId,
            archetype: blueprint.archetype,
            archetype_label: blueprint.label,
            annual_labor_recovery: annualLaborRecovery,
            engagement_target: data.engagementTarget,
          },
          deleted_at: null,
          updated_at: nowIso,
        })
        .select('*')
        .single();

      if (epicErr || !insertedEpic) {
        return NextResponse.json(
          { error: `Failed to create discovery epic: ${epicErr?.message || 'Unknown error'}` },
          { status: 500 }
        );
      }
      epic = insertedEpic as WorkItem;

      await recordBulkAuditLogs([
        {
          tenant_id: tenant.id,
          project_id: project.id,
          item_id: epic.id,
          actor_id: authCtx.userId,
          actor_name: authCtx.userName ?? null,
          action: 'create',
          changed_fields: computeChangedFields(null, epic),
        },
      ]);

      const diagnosticTemplate = buildDiagnosticTaskTemplates(data, blueprint, annualLaborRecovery);
      const seedRes = await seedMissingDiagnosticTasks({
        tenantId: tenant.id,
        projectId: project.id,
        epic,
        template: diagnosticTemplate,
        settings: project.settings || projectSettings,
        actorId: authCtx.userId,
        actorName: authCtx.userName ?? null,
      });
      if (seedRes.error) {
        return NextResponse.json({ error: seedRes.error }, { status: 500 });
      }
      tasks = seedRes.tasks;
    }

    // 5. Revalidate workspace and project routes
    safeRevalidatePaths([
      '/workspaces',
      '/projects',
      `/${tenant.slug}`,
      `/${tenant.slug}/${project.slug}`,
    ]);

    return NextResponse.json(
      {
        success: true,
        alreadyExisted,
        project: {
          id: project.id,
          tenant_id: project.tenant_id,
          slug: project.slug,
          name: project.name,
          description: project.description,
          settings: project.settings,
        },
        epic,
        tasks,
      },
      { status: alreadyExisted ? 200 : 201 }
    );
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : 'Failed to provision project from discovery';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
