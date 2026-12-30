import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockGetUser = vi.fn();
const mockRevalidatePath = vi.fn();
const mockExpandTemplate = vi.fn();

const state = {
  tenant: null as Record<string, unknown> | null,
  tenantMember: null as Record<string, unknown> | null,
  submission: null as Record<string, unknown> | null,
  projectsBySub: null as Record<string, unknown> | null,
  projectsBySlug: null as Record<string, unknown> | null,
  insertProjectError: null as { message: string; code?: string } | null,
  racedProject: null as Record<string, unknown> | null,
  existingEpic: null as Record<string, unknown> | null,
  insertedProjects: [] as Array<Record<string, unknown>>,
  upsertedEpics: [] as Array<Record<string, unknown>>,
};

vi.mock('next/cache', () => ({
  revalidatePath: (path: string) => mockRevalidatePath(path),
}));

vi.mock('@/lib/supabase-server', () => ({
  createServerClient: async () => ({
    auth: {
      getUser: () => mockGetUser(),
    },
  }),
}));

vi.mock('@/lib/automation-engine', () => ({
  expandTemplate: (opts: unknown) => mockExpandTemplate(opts),
}));

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({ data: state.tenant, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'tenant_members') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: state.tenantMember, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'discovery_submissions') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: state.submission, error: null }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => {
            let filterCol = '';
            const chain = {
              eq: (col: string) => {
                if (col === 'settings->>discovery_submission_id' || col === 'slug') {
                  filterCol = col;
                }
                return chain;
              },
              is: () => ({
                maybeSingle: async () => {
                  if (filterCol === 'settings->>discovery_submission_id') {
                    return { data: state.projectsBySub, error: null };
                  }
                  return { data: state.racedProject ?? state.projectsBySlug, error: null };
                },
              }),
            };
            return chain;
          },
          insert: (row: Record<string, unknown>) => {
            state.insertedProjects.push(row);
            return {
              select: () => ({
                single: async () => {
                  if (state.insertProjectError) {
                    return { data: null, error: state.insertProjectError };
                  }
                  return {
                    data: { id: 'proj-1', deleted_at: null, ...row },
                    error: null,
                  };
                },
              }),
            };
          },
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: state.existingEpic, error: null }),
              }),
            }),
          }),
          upsert: (row: Record<string, unknown>) => {
            state.upsertedEpics.push(row);
            return {
              select: () => ({
                single: async () => ({
                  data: { id: 'epic-1', ...row },
                  error: null,
                }),
              }),
            };
          },
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    },
  },
}));

import { provisionProjectFromDiscovery } from '@/app/actions/discoveryActions';

const baseSubmission = {
  id: 'sub-123456',
  company_name: 'Acme Logistics',
  domain: 'acme.example.com',
  industry: 'logistics',
  archetype: 'ARCHETYPE_ERP_CRM_BRIDGE',
  annual_labor_recovery: 36400,
  payload: {
    companyName: 'Acme Logistics',
    domain: 'acme.example.com',
    industry: 'logistics',
    coreStack: ['legacy_erp_as400', 'quickbooks_xero'],
    primaryPainPoint: 'manual_reentry',
    wastedHoursPerWeek: 20,
    hostingPreference: 'managed_cloud',
    engagementTarget: 'diagnostic_audit',
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  state.tenant = {
    id: 'tenant-1',
    slug: 'acme',
    owner_id: 'user-1',
    settings: {
      efficiency_statement: {
        baseline_hourly_rate: 150,
        currency_symbol: '$',
      },
    },
  };
  state.tenantMember = null;
  state.submission = baseSubmission;
  state.projectsBySub = null;
  state.projectsBySlug = null;
  state.insertProjectError = null;
  state.racedProject = null;
  state.existingEpic = null;
  state.insertedProjects = [];
  state.upsertedEpics = [];
  mockGetUser.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null });
  mockExpandTemplate.mockResolvedValue([
    { id: 't1', external_ref_id: 'EPIC-DISCOVERY-ACME-LOGISTICS-RECON', title: 'Company Recon' },
    { id: 't2', external_ref_id: 'EPIC-DISCOVERY-ACME-LOGISTICS-TECH-DEBT-AUDIT', title: 'Tech Debt Audit' },
    { id: 't3', external_ref_id: 'EPIC-DISCOVERY-ACME-LOGISTICS-ARCH-BRIEF', title: 'Proposed Architecture Brief' },
  ]);
});

describe('provisionProjectFromDiscovery', () => {
  it('creates a project with ledger_mode, service tier, efficiency baseline, epic, and 3 diagnostic tasks', async () => {
    const res = await provisionProjectFromDiscovery('sub-123456', 'tenant-1');

    expect(res.success).toBe(true);
    expect(res.alreadyExisted).toBe(false);
    expect(state.insertedProjects).toHaveLength(1);

    const inserted = state.insertedProjects[0];
    expect(inserted.slug).toBe('acme-logistics');
    expect(inserted.name).toBe('Acme Logistics');

    const settings = inserted.settings as Record<string, unknown>;
    expect(settings.ledger_mode).toBe('audited_production');
    expect(settings.service_tier).toBe('tier_2_catalyst');
    expect(settings.support_sla_hours).toBe(48);
    expect(settings.onboarding_status).toBe('blueprint_generated');
    expect(settings.discovery_submission_id).toBe('sub-123456');
    expect(settings.efficiency_statement).toEqual({
      inherit_workspace_defaults: true,
      baseline_hourly_rate: 150,
      currency_symbol: '$',
    });

    expect(state.upsertedEpics).toHaveLength(1);
    expect(state.upsertedEpics[0].external_ref_id).toBe('EPIC-DISCOVERY-ACME-LOGISTICS');
    expect(state.upsertedEpics[0].item_type).toBe('epic');

    expect(mockExpandTemplate).toHaveBeenCalledTimes(1);
    const expandArgs = mockExpandTemplate.mock.calls[0][0] as {
      template: Array<{ title: string }>;
    };
    expect(expandArgs.template.map((t) => t.title)).toEqual([
      'Company Recon',
      'Tech Debt Audit',
      'Proposed Architecture Brief',
    ]);
    expect(res.tasks).toHaveLength(3);

    expect(mockRevalidatePath).toHaveBeenCalledWith('/workspaces');
    expect(mockRevalidatePath).toHaveBeenCalledWith('/projects');
    expect(mockRevalidatePath).toHaveBeenCalledWith('/acme');
    expect(mockRevalidatePath).toHaveBeenCalledWith('/acme/acme-logistics');
  });

  it('is idempotent when a project already exists for the submission', async () => {
    state.projectsBySub = {
      id: 'proj-existing',
      tenant_id: 'tenant-1',
      slug: 'acme-logistics',
      name: 'Acme Logistics',
      settings: {
        schema_version: '1.0',
        hierarchy: [],
        statuses: [],
        custom_fields: [],
        discovery_submission_id: 'sub-123456',
      },
      deleted_at: null,
    };
    state.existingEpic = {
      id: 'epic-existing',
      external_ref_id: 'EPIC-DISCOVERY-ACME-LOGISTICS',
      item_type: 'epic',
      title: 'Discovery Blueprint: Acme Logistics',
      deleted_at: null,
    };

    const res = await provisionProjectFromDiscovery('sub-123456', 'tenant-1');

    expect(res.success).toBe(true);
    expect(res.alreadyExisted).toBe(true);
    expect(state.insertedProjects).toHaveLength(0);
    expect(state.upsertedEpics).toHaveLength(0);
    expect(mockExpandTemplate).toHaveBeenCalledTimes(1);
  });

  it('suffixes slug when an unrelated project uses the same slug', async () => {
    state.projectsBySlug = {
      id: 'proj-other',
      tenant_id: 'tenant-1',
      slug: 'acme-logistics',
      name: 'Acme Logistics',
      settings: { discovery_submission_id: 'other-sub' },
      deleted_at: null,
    };

    const res = await provisionProjectFromDiscovery('sub-123456', 'tenant-1');

    expect(res.success).toBe(true);
    expect(state.insertedProjects[0].slug).toBe('acme-logistics-sub123');
  });

  it('handles concurrent unique-violation (23505) by reusing the winning project', async () => {
    state.insertProjectError = { code: '23505', message: 'duplicate key value' };
    state.racedProject = {
      id: 'proj-raced',
      tenant_id: 'tenant-1',
      slug: 'acme-logistics',
      name: 'Acme Logistics',
      settings: {
        schema_version: '1.0',
        hierarchy: [],
        statuses: [],
        custom_fields: [],
        discovery_submission_id: 'sub-123456',
      },
      deleted_at: null,
    };

    const res = await provisionProjectFromDiscovery('sub-123456', 'tenant-1');

    expect(res.success).toBe(true);
    expect(res.alreadyExisted).toBe(true);
    expect(res.project?.id).toBe('proj-raced');
  });

  it('rejects unauthenticated requests and viewer roles', async () => {
    mockGetUser.mockResolvedValueOnce({ data: { user: null }, error: null });
    const unauth = await provisionProjectFromDiscovery('sub-123456', 'tenant-1');
    expect(unauth.success).toBe(false);
    expect(unauth.error).toContain('Unauthorized');

    state.tenant = { id: 'tenant-1', slug: 'acme', owner_id: 'owner-other', settings: {} };
    state.tenantMember = { role: 'viewer' };
    const viewer = await provisionProjectFromDiscovery('sub-123456', 'tenant-1');
    expect(viewer.success).toBe(false);
    expect(viewer.error).toContain('Forbidden');
  });

  it('rejects missing submission and blank arguments', async () => {
    const empty = await provisionProjectFromDiscovery('', 'tenant-1');
    expect(empty.success).toBe(false);

    state.submission = null;
    const missing = await provisionProjectFromDiscovery('sub-missing', 'tenant-1');
    expect(missing.success).toBe(false);
    expect(missing.error).toContain('not found');
  });
});
