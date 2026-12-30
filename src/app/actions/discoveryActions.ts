'use server';

import { revalidatePath } from 'next/cache';
import { createServerClient } from '@/lib/supabase-server';
import { supabaseAdmin } from '@/lib/db';
import {
  discoverySubmissionSchema,
  computeAnnualLaborRecovery,
  type DiscoverySubmission,
} from '@/lib/discovery-schema';
import { matchArchetype, type ProjectBlueprint } from '@/lib/services/archetypeMatcher';
import { generateProposalBrief } from '@/lib/services/proposalBriefGenerator';
import { applyServiceTierDefaults } from '@/lib/dynamic-schema';
import { expandTemplate } from '@/lib/automation-engine';
import type {
  ProjectSettings,
  ProjectTemplateItem,
  ServiceTierLevel,
  StatusDefinition,
  WorkItem,
} from '@/types/tracker';
import type { LedgerMode } from '@/types/statements';

export interface ProvisionProjectResult {
  success: boolean;
  alreadyExisted?: boolean;
  project?: {
    id: string;
    tenant_id: string;
    slug: string;
    name: string;
    description?: string | null;
    settings: ProjectSettings;
  };
  epic?: WorkItem;
  tasks?: WorkItem[];
  error?: string;
}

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

interface TenantRecord {
  id: string;
  slug: string;
  owner_id: string | null;
  settings?: Record<string, unknown> | null;
}

async function authorizeWorkspaceWrite(
  targetWorkspaceId: string
): Promise<{ tenant: TenantRecord | null; actorId: string | null; error: string | null }> {
  const supabase = await createServerClient();
  const {
    data: { user },
    error: userErr,
  } = await supabase.auth.getUser();

  if (userErr || !user) {
    return { tenant: null, actorId: null, error: 'Unauthorized: Session required' };
  }

  const { data: tenant, error: tenantErr } = await supabaseAdmin
    .from('tenants')
    .select('id, slug, owner_id, settings')
    .eq('id', targetWorkspaceId)
    .is('deleted_at', null)
    .maybeSingle();

  if (tenantErr) {
    return {
      tenant: null,
      actorId: null,
      error: `Failed to load workspace: ${tenantErr.message}`,
    };
  }

  if (!tenant) {
    return { tenant: null, actorId: null, error: 'Target workspace not found' };
  }

  const tenantRow = tenant as TenantRecord;

  if (tenantRow.owner_id === user.id) {
    return { tenant: tenantRow, actorId: user.id, error: null };
  }

  const { data: member, error: memberErr } = await supabaseAdmin
    .from('tenant_members')
    .select('role')
    .eq('tenant_id', tenantRow.id)
    .eq('user_id', user.id)
    .maybeSingle();

  if (memberErr) {
    return {
      tenant: null,
      actorId: null,
      error: `Failed to verify workspace membership: ${memberErr.message}`,
    };
  }

  if (!member) {
    return {
      tenant: null,
      actorId: null,
      error: 'Forbidden: You do not have access to this workspace',
    };
  }

  if (member.role === 'viewer') {
    return {
      tenant: null,
      actorId: null,
      error: 'Forbidden: Viewer role cannot provision projects',
    };
  }

  return { tenant: tenantRow, actorId: user.id, error: null };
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

function buildEfficiencyBaselineSettings(
  tenantSettings: Record<string, unknown> | null | undefined
): ProjectSettings['efficiency_statement'] {
  const raw = tenantSettings?.efficiency_statement;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    return {
      inherit_workspace_defaults: true,
      ...(typeof rec.baseline_hourly_rate === 'number'
        ? { baseline_hourly_rate: rec.baseline_hourly_rate }
        : {}),
      ...(typeof rec.currency_symbol === 'string' && rec.currency_symbol.trim()
        ? { currency_symbol: rec.currency_symbol.trim() }
        : {}),
    };
  }
  return { inherit_workspace_defaults: true };
}

/**
 * Automated project provisioning pipeline from a discovery submission.
 *
 * Idempotently creates (or reuses) a tracker project configured with the matched
 * SMB archetype blueprint, service tier defaults, ledger mode, and workspace
 * efficiency baseline, then seeds the initial discovery epic and 3 diagnostic tasks.
 */
export async function provisionProjectFromDiscovery(
  submissionId: string,
  targetWorkspaceId: string
): Promise<ProvisionProjectResult> {
  const trimmedSubmissionId = typeof submissionId === 'string' ? submissionId.trim() : '';
  const trimmedWorkspaceId = typeof targetWorkspaceId === 'string' ? targetWorkspaceId.trim() : '';

  if (!trimmedSubmissionId || !trimmedWorkspaceId) {
    return {
      success: false,
      error: 'Both submissionId and targetWorkspaceId are required',
    };
  }

  try {
    const { tenant, actorId, error: authErr } = await authorizeWorkspaceWrite(trimmedWorkspaceId);
    if (authErr || !tenant) {
      return { success: false, error: authErr || 'Unauthorized' };
    }

    // 1. Retrieve discovery submission & compute archetype blueprint
    const { data: submission, error: subErr } = await supabaseAdmin
      .from('discovery_submissions')
      .select('id, company_name, domain, industry, payload, archetype, annual_labor_recovery')
      .eq('id', trimmedSubmissionId)
      .maybeSingle();

    if (subErr) {
      return {
        success: false,
        error: `Failed to retrieve discovery submission: ${subErr.message}`,
      };
    }

    if (!submission) {
      return { success: false, error: 'Discovery submission not found' };
    }

    const subRow = submission as DiscoverySubmissionRow;
    const parsed = discoverySubmissionSchema.safeParse(subRow.payload);
    if (!parsed.success) {
      return {
        success: false,
        error: 'Discovery submission payload is invalid',
      };
    }

    const data = parsed.data;
    const blueprint = matchArchetype(data);
    const brief = generateProposalBrief(data, blueprint);
    const annualLaborRecovery =
      typeof subRow.annual_labor_recovery === 'number' && Number.isFinite(subRow.annual_labor_recovery)
        ? subRow.annual_labor_recovery
        : computeAnnualLaborRecovery(data.wastedHoursPerWeek);

    const companySlug = slugify(data.companyName, 'discovery-project');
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
      discovery_submission_id: trimmedSubmissionId,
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
      efficiency_statement: buildEfficiencyBaselineSettings(tenant.settings),
    };

    // 2. Idempotency check: reuse project already provisioned for this submission
    const { data: existingBySub, error: existingSubErr } = await supabaseAdmin
      .from('projects')
      .select('id, tenant_id, slug, name, description, settings, deleted_at')
      .eq('tenant_id', tenant.id)
      .eq('settings->>discovery_submission_id', trimmedSubmissionId)
      .is('deleted_at', null)
      .maybeSingle();

    if (existingSubErr) {
      return {
        success: false,
        error: `Failed to check existing discovery project: ${existingSubErr.message}`,
      };
    }

    let project: ProjectRow | null = (existingBySub as ProjectRow | null) ?? null;
    let alreadyExisted = Boolean(project);

    if (!project) {
      // Check slug collision with an unrelated project in the same workspace
      const { data: existingBySlug, error: slugErr } = await supabaseAdmin
        .from('projects')
        .select('id, tenant_id, slug, name, description, settings, deleted_at')
        .eq('tenant_id', tenant.id)
        .eq('slug', companySlug)
        .is('deleted_at', null)
        .maybeSingle();

      if (slugErr) {
        return {
          success: false,
          error: `Failed to check project slug availability: ${slugErr.message}`,
        };
      }

      const existingSlugRow = existingBySlug as ProjectRow | null;
      let targetSlug = companySlug;

      if (existingSlugRow) {
        if (existingSlugRow.settings?.discovery_submission_id === trimmedSubmissionId) {
          project = existingSlugRow;
          alreadyExisted = true;
        } else {
          const suffix = trimmedSubmissionId.replace(/[^a-z0-9]/gi, '').slice(0, 6).toLowerCase() || 'disc';
          targetSlug = `${companySlug}-${suffix}`;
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
          // Concurrent duplicate click: re-read the row created by the winning request
          if (insertErr.code === '23505') {
            const { data: raced, error: raceErr } = await supabaseAdmin
              .from('projects')
              .select('id, tenant_id, slug, name, description, settings, deleted_at')
              .eq('tenant_id', tenant.id)
              .eq('slug', targetSlug)
              .is('deleted_at', null)
              .maybeSingle();

            if (raceErr || !raced) {
              return {
                success: false,
                error: `Failed to resolve concurrent project creation: ${raceErr?.message || insertErr.message}`,
              };
            }
            const racedRow = raced as ProjectRow;
            if (racedRow.settings?.discovery_submission_id !== trimmedSubmissionId) {
              return {
                success: false,
                error: `Project slug "${targetSlug}" is already in use by another project.`,
              };
            }
            project = racedRow;
            alreadyExisted = true;
          } else {
            return {
              success: false,
              error: `Failed to create project: ${insertErr.message}`,
            };
          }
        } else {
          project = inserted as ProjectRow;
        }
      }
    }

    // 3. Instantiate (or preserve) Initial Discovery Epic
    const { data: existingEpic, error: epicLookupErr } = await supabaseAdmin
      .from('work_items')
      .select('*')
      .eq('project_id', project.id)
      .eq('external_ref_id', epicRefId)
      .maybeSingle();

    if (epicLookupErr) {
      return {
        success: false,
        error: `Failed to check discovery epic: ${epicLookupErr.message}`,
      };
    }

    let epic: WorkItem;
    if (existingEpic && existingEpic.deleted_at === null) {
      epic = existingEpic as WorkItem;
    } else {
      const nowIso = new Date().toISOString();
      const { data: upsertedEpic, error: epicErr } = await supabaseAdmin
        .from('work_items')
        .upsert(
          {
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
              submission_id: trimmedSubmissionId,
              archetype: blueprint.archetype,
              archetype_label: blueprint.label,
              annual_labor_recovery: annualLaborRecovery,
              engagement_target: data.engagementTarget,
            },
            deleted_at: null,
            updated_at: nowIso,
          },
          { onConflict: 'project_id, external_ref_id' }
        )
        .select('*')
        .single();

      if (epicErr || !upsertedEpic) {
        return {
          success: false,
          error: `Failed to create discovery epic: ${epicErr?.message || 'Unknown error'}`,
        };
      }
      epic = upsertedEpic as WorkItem;
    }

    // 4. Expand child diagnostic tasks (Company Recon, Tech Debt Audit, Proposed Architecture Brief)
    const diagnosticTemplate = buildDiagnosticTaskTemplates(data, blueprint, annualLaborRecovery);
    const effectiveSettings = project.settings || projectSettings;

    const tasks = await expandTemplate({
      tenantId: tenant.id,
      projectId: project.id,
      template: diagnosticTemplate,
      parentItem: epic,
      settings: effectiveSettings,
      actorId,
    });

    // 5. Revalidate workspace and project routes
    safeRevalidatePaths([
      '/workspaces',
      '/projects',
      `/${tenant.slug}`,
      `/${tenant.slug}/${project.slug}`,
    ]);

    return {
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
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to provision project from discovery';
    return { success: false, error: message };
  }
}
