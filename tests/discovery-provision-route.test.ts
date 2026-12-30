import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockAuthenticate = vi.fn();
const mockRevalidatePath = vi.fn();
const mockExpandTemplate = vi.fn();

const state = {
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

vi.mock('@/lib/auth-guard', () => ({
  authenticate: (req: NextRequest) => mockAuthenticate(req),
}));

vi.mock('@/lib/automation-engine', () => ({
  expandTemplate: (opts: unknown) => mockExpandTemplate(opts),
}));

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: (table: string) => {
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

import { POST } from '@/app/api/v1/discovery/provision/route';
import { NextResponse } from 'next/server';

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

function makeReq(body: unknown) {
  return new NextRequest('http://localhost/api/v1/discovery/provision', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.submission = baseSubmission;
  state.projectsBySub = null;
  state.projectsBySlug = null;
  state.insertProjectError = null;
  state.racedProject = null;
  state.existingEpic = null;
  state.insertedProjects = [];
  state.upsertedEpics = [];
  mockAuthenticate.mockResolvedValue({
    context: {
      tenant: {
        id: 'tenant-1',
        slug: 'acme',
        settings: {
          efficiency_statement: {
            baseline_hourly_rate: 150,
            currency_symbol: '$',
          },
        },
      },
      userId: 'user-1',
      role: 'owner',
    },
    errorResponse: null,
  });
  mockExpandTemplate.mockResolvedValue([
    { id: 't1', external_ref_id: 'EPIC-DISCOVERY-ACME-LOGISTICS-RECON', title: 'Company Recon' },
    { id: 't2', external_ref_id: 'EPIC-DISCOVERY-ACME-LOGISTICS-TECH-DEBT-AUDIT', title: 'Tech Debt Audit' },
    { id: 't3', external_ref_id: 'EPIC-DISCOVERY-ACME-LOGISTICS-ARCH-BRIEF', title: 'Proposed Architecture Brief' },
  ]);
});

describe('POST /api/v1/discovery/provision', () => {
  it('creates a project with ledger_mode, service tier, efficiency baseline, epic, and 3 diagnostic tasks', async () => {
    const res = await POST(makeReq({ submissionId: 'sub-123456', targetWorkspaceId: 'tenant-1' }));
    expect(res.status).toBe(201);
    const json = await res.json();

    expect(json.success).toBe(true);
    expect(json.alreadyExisted).toBe(false);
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
    expect(json.tasks).toHaveLength(3);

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

    const res = await POST(makeReq({ submissionId: 'sub-123456', targetWorkspaceId: 'tenant-1' }));
    expect(res.status).toBe(200);
    const json = await res.json();

    expect(json.success).toBe(true);
    expect(json.alreadyExisted).toBe(true);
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

    const res = await POST(makeReq({ submissionId: 'sub-123456', targetWorkspaceId: 'tenant-1' }));
    expect(res.status).toBe(201);
    expect(state.insertedProjects[0].slug).toBe('acme-logistics-sub123');
  });

  it('handles concurrent unique-violation (23505) and rejects mismatched owner', async () => {
    state.insertProjectError = { code: '23505', message: 'duplicate key value' };
    state.racedProject = {
      id: 'proj-raced',
      tenant_id: 'tenant-1',
      slug: 'acme-logistics',
      name: 'Acme Logistics',
      settings: { discovery_submission_id: 'sub-123456' },
      deleted_at: null,
    };

    const okRes = await POST(makeReq({ submissionId: 'sub-123456', targetWorkspaceId: 'tenant-1' }));
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson.alreadyExisted).toBe(true);
    expect(okJson.project?.id).toBe('proj-raced');

    state.racedProject = {
      id: 'proj-other',
      tenant_id: 'tenant-1',
      slug: 'acme-logistics',
      name: 'Acme Logistics',
      settings: { discovery_submission_id: 'sub-different' },
      deleted_at: null,
    };
    const conflictRes = await POST(makeReq({ submissionId: 'sub-123456' }));
    expect(conflictRes.status).toBe(409);
  });

  it('rejects unauthenticated requests, viewers, and cross-tenant targetWorkspaceId', async () => {
    mockAuthenticate.mockResolvedValueOnce({
      context: null,
      errorResponse: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    });
    const unauth = await POST(makeReq({ submissionId: 'sub-123456' }));
    expect(unauth.status).toBe(401);

    mockAuthenticate.mockResolvedValueOnce({
      context: {
        tenant: { id: 'tenant-1', slug: 'acme', settings: {} },
        userId: 'user-2',
        role: 'viewer',
      },
      errorResponse: null,
    });
    const viewer = await POST(makeReq({ submissionId: 'sub-123456' }));
    expect(viewer.status).toBe(403);

    const crossTenant = await POST(
      makeReq({ submissionId: 'sub-123456', targetWorkspaceId: 'tenant-other' })
    );
    expect(crossTenant.status).toBe(403);
  });

  it('returns 400 on invalid payload and 404 on missing submission', async () => {
    const bad = await POST(makeReq({ submissionId: '' }));
    expect(bad.status).toBe(400);

    state.submission = null;
    const missing = await POST(makeReq({ submissionId: 'sub-missing' }));
    expect(missing.status).toBe(404);
  });
});
