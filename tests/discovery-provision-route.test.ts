import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { signDiscoverySubmission } from '@/lib/discovery-auth';
import { mergeEfficiencyConfigs } from '@/lib/services/valueLedgerService';

const mockAuthenticate = vi.fn();
const mockRevalidatePath = vi.fn();
const mockRecordBulkAuditLogs = vi.fn();

const state = {
  submission: null as Record<string, unknown> | null,
  claimedByOtherTenant: null as Record<string, unknown> | null,
  allClaims: [] as Array<{ id: string; tenant_id: string; created_at?: string }>,
  projectsBySub: null as Record<string, unknown> | null,
  projectsBySlug: null as Record<string, unknown> | null,
  insertProjectError: null as { message: string; code?: string } | null,
  racedProject: null as Record<string, unknown> | null,
  existingEpic: null as Record<string, unknown> | null,
  existingTasks: [] as Array<Record<string, unknown>>,
  insertedProjects: [] as Array<Record<string, unknown>>,
  deletedProjectIds: [] as string[],
  insertedWorkItems: [] as Array<Record<string, unknown>>,
  upsertedWorkItems: [] as Array<Record<string, unknown>>,
};

vi.mock('next/cache', () => ({
  revalidatePath: (path: string) => mockRevalidatePath(path),
}));

vi.mock('@/lib/auth-guard', () => ({
  authenticate: (req: NextRequest) => mockAuthenticate(req),
}));

vi.mock('@/lib/audit-log', () => ({
  computeChangedFields: (before: unknown, after: unknown) => ({
    _snapshot: { before, after },
  }),
  recordBulkAuditLogs: (entries: unknown[]) => mockRecordBulkAuditLogs(entries),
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
            let hasNeq = false;
            let orderCalls = 0;
            let hasLimit = false;
            const resolveAll = () =>
              Promise.resolve({ data: state.allClaims, error: null });
            const chain = {
              eq: (col: string) => {
                if (col === 'settings->>discovery_submission_id' || col === 'slug') {
                  filterCol = col;
                }
                return chain;
              },
              neq: () => {
                hasNeq = true;
                return chain;
              },
              is: () => chain,
              order: () => {
                orderCalls += 1;
                if (orderCalls >= 2) {
                  return resolveAll();
                }
                return chain;
              },
              limit: () => {
                hasLimit = true;
                return chain;
              },
              maybeSingle: async () => {
                if (hasNeq) {
                  return { data: state.claimedByOtherTenant, error: null };
                }
                if (filterCol === 'settings->>discovery_submission_id' || hasLimit) {
                  return { data: state.projectsBySub, error: null };
                }
                return { data: state.racedProject ?? state.projectsBySlug, error: null };
              },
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
          delete: () => ({
            eq: (_col: string, id: string) => {
              state.deletedProjectIds.push(id);
              return {
                eq: async () => ({ error: null }),
              };
            },
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: state.existingEpic, error: null }),
              }),
              in: async () => ({ data: state.existingTasks, error: null }),
            }),
          }),
          insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
            const rows = Array.isArray(payload) ? payload : [payload];
            state.insertedWorkItems.push(...rows);
            return {
              select: () => {
                if (Array.isArray(payload)) {
                  return Promise.resolve({
                    data: rows.map((r, i) => ({ id: `task-${i + 1}`, ...r })),
                    error: null,
                  });
                }
                return {
                  single: async () => ({
                    data: { id: 'epic-1', ...rows[0] },
                    error: null,
                  }),
                };
              },
            };
          },
          upsert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
            const rows = Array.isArray(payload) ? payload : [payload];
            state.upsertedWorkItems.push(...rows);
            return {
              select: () => ({
                single: async () => ({ data: rows[0], error: null }),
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

const TEST_SECRET = 'test-discovery-provision-secret';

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

function makeReq(body: unknown, headers?: Record<string, string>) {
  return new NextRequest('http://localhost/api/v1/discovery/provision', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: JSON.stringify(body),
  });
}

function validToken(submissionId = 'sub-123456') {
  return signDiscoverySubmission(submissionId, TEST_SECRET) as string;
}

const origSecret = process.env.DISCOVERY_PROVISION_SECRET;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.DISCOVERY_PROVISION_SECRET = TEST_SECRET;
  state.submission = baseSubmission;
  state.claimedByOtherTenant = null;
  state.allClaims = [];
  state.projectsBySub = null;
  state.projectsBySlug = null;
  state.insertProjectError = null;
  state.racedProject = null;
  state.existingEpic = null;
  state.existingTasks = [];
  state.insertedProjects = [];
  state.deletedProjectIds = [];
  state.insertedWorkItems = [];
  state.upsertedWorkItems = [];
  mockRecordBulkAuditLogs.mockResolvedValue([]);
  mockAuthenticate.mockResolvedValue({
    context: {
      tenant: {
        id: 'tenant-1',
        slug: 'acme',
        settings: {
          efficiency_statement: {
            baseline_hourly_rate: 150,
            currency_symbol: '€',
          },
        },
      },
      userId: 'user-1',
      userName: 'Alice Owner',
      role: 'owner',
    },
    errorResponse: null,
  });
});

afterEach(() => {
  if (origSecret === undefined) {
    delete process.env.DISCOVERY_PROVISION_SECRET;
  } else {
    process.env.DISCOVERY_PROVISION_SECRET = origSecret;
  }
});

describe('POST /api/v1/discovery/provision', () => {
  it('creates a project with sparse efficiency inheritance, audit logs, epic, and 3 tasks', async () => {
    const res = await POST(
      makeReq({
        submissionId: 'sub-123456',
        targetWorkspaceId: 'tenant-1',
        provisionToken: validToken(),
      })
    );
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
    });
    const effAfterUpdate = mergeEfficiencyConfigs(
      { baseline_hourly_rate: 200, currency_symbol: '£' },
      settings.efficiency_statement as Record<string, unknown>
    );
    expect(effAfterUpdate.baseline_hourly_rate).toBe(200);
    expect(effAfterUpdate.currency_symbol).toBe('£');

    expect(state.insertedWorkItems[0].external_ref_id).toBe('EPIC-DISCOVERY-ACME-LOGISTICS');
    expect(json.tasks).toHaveLength(3);
    expect(state.upsertedWorkItems).toHaveLength(0);

    // Audit entries recorded for 1 epic + 3 tasks with initiating actor
    expect(mockRecordBulkAuditLogs).toHaveBeenCalledTimes(2);
    const epicAudit = mockRecordBulkAuditLogs.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(epicAudit).toHaveLength(1);
    expect(epicAudit[0]).toMatchObject({
      item_id: 'epic-1',
      actor_id: 'user-1',
      actor_name: 'Alice Owner',
      action: 'create',
    });
    const taskAudits = mockRecordBulkAuditLogs.mock.calls[1][0] as Array<Record<string, unknown>>;
    expect(taskAudits).toHaveLength(3);
    expect(taskAudits.every((e) => e.action === 'create' && e.actor_id === 'user-1')).toBe(true);

    expect(mockRevalidatePath).toHaveBeenCalledWith('/workspaces');
    expect(mockRevalidatePath).toHaveBeenCalledWith('/projects');
    expect(mockRevalidatePath).toHaveBeenCalledWith('/acme');
    expect(mockRevalidatePath).toHaveBeenCalledWith('/acme/acme-logistics');
  });

  it('requires a valid provisionToken and fails closed when secret is missing', async () => {
    const missingToken = await POST(
      makeReq({ submissionId: 'sub-123456', targetWorkspaceId: 'tenant-1' })
    );
    expect(missingToken.status).toBe(403);

    const wrongToken = await POST(
      makeReq({
        submissionId: 'sub-123456',
        targetWorkspaceId: 'tenant-1',
        provisionToken: validToken('other-submission'),
      })
    );
    expect(wrongToken.status).toBe(403);

    delete process.env.DISCOVERY_PROVISION_SECRET;
    const noSecret = await POST(
      makeReq({
        submissionId: 'sub-123456',
        targetWorkspaceId: 'tenant-1',
        provisionToken: validToken(),
      })
    );
    expect(noSecret.status).toBe(403);
  });

  it('blocks claiming a submission already provisioned (active or archived) to another workspace', async () => {
    state.claimedByOtherTenant = {
      id: 'proj-other',
      tenant_id: 'tenant-other',
      deleted_at: '2026-12-30T12:00:00Z',
    };
    const res = await POST(
      makeReq({
        submissionId: 'sub-123456',
        targetWorkspaceId: 'tenant-1',
        provisionToken: validToken(),
      })
    );
    expect(res.status).toBe(403);
    expect(state.insertedProjects).toHaveLength(0);
  });

  it('returns 409 if the same workspace already has an archived project for this submission', async () => {
    state.projectsBySub = {
      id: 'proj-archived',
      tenant_id: 'tenant-1',
      slug: 'acme-logistics',
      name: 'Acme Logistics',
      settings: { discovery_submission_id: 'sub-123456' },
      deleted_at: '2026-12-30T12:00:00Z',
    };

    const res = await POST(
      makeReq({
        submissionId: 'sub-123456',
        targetWorkspaceId: 'tenant-1',
        provisionToken: validToken(),
      })
    );
    expect(res.status).toBe(409);
    expect(state.insertedProjects).toHaveLength(0);
  });

  it('rolls back losing project and returns 403 on overlapping cross-tenant claim race', async () => {
    state.allClaims = [
      { id: 'proj-winner', tenant_id: 'tenant-other', created_at: '2026-12-30T10:00:00Z' },
      { id: 'proj-1', tenant_id: 'tenant-1', created_at: '2026-12-30T10:00:01Z' },
    ];

    const res = await POST(
      makeReq({
        submissionId: 'sub-123456',
        targetWorkspaceId: 'tenant-1',
        provisionToken: validToken(),
      })
    );
    expect(res.status).toBe(403);
    expect(state.deletedProjectIds).toEqual(['proj-1']);
  });

  it('preserves soft-deleted edited epic and tasks on replay without overwriting or re-auditing', async () => {
    state.projectsBySub = {
      id: 'proj-existing',
      tenant_id: 'tenant-1',
      slug: 'acme-logistics',
      name: 'Acme Logistics',
      settings: {
        schema_version: '1.0',
        hierarchy: [
          { type: 'epic', label: 'Epic', level: 1, allowed_parents: [] },
          { type: 'task', label: 'Task', level: 3, allowed_parents: ['epic'] },
        ],
        statuses: [{ id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 }],
        custom_fields: [],
        discovery_submission_id: 'sub-123456',
      },
      deleted_at: null,
    };

    state.existingEpic = {
      id: 'epic-deleted',
      external_ref_id: 'EPIC-DISCOVERY-ACME-LOGISTICS',
      item_type: 'epic',
      title: 'Custom Renamed Epic',
      description: 'Saved interview notes',
      deleted_at: '2026-12-30T12:00:00Z',
    };
    const resEpic = await POST(
      makeReq({
        submissionId: 'sub-123456',
        targetWorkspaceId: 'tenant-1',
        provisionToken: validToken(),
      })
    );
    expect(resEpic.status).toBe(200);
    const jsonEpic = await resEpic.json();
    expect(jsonEpic.epic.title).toBe('Custom Renamed Epic');
    expect(state.insertedWorkItems).toHaveLength(0);
    expect(state.upsertedWorkItems).toHaveLength(0);
    expect(mockRecordBulkAuditLogs).not.toHaveBeenCalled();

    state.existingEpic = { ...state.existingEpic, deleted_at: null };
    state.existingTasks = [
      {
        id: 'task-recon-archived',
        external_ref_id: 'EPIC-DISCOVERY-ACME-LOGISTICS-RECON',
        title: 'Company Recon',
        description: 'Interview notes preserved',
        deleted_at: '2026-12-30T12:00:00Z',
      },
    ];
    const resTask = await POST(
      makeReq({
        submissionId: 'sub-123456',
        targetWorkspaceId: 'tenant-1',
        provisionToken: validToken(),
      })
    );
    expect(resTask.status).toBe(200);
    const jsonTask = await resTask.json();
    expect(state.upsertedWorkItems).toHaveLength(0);
    expect(state.insertedWorkItems.map((t) => t.external_ref_id)).toEqual([
      'EPIC-DISCOVERY-ACME-LOGISTICS-TECH-DEBT-AUDIT',
      'EPIC-DISCOVERY-ACME-LOGISTICS-ARCH-BRIEF',
    ]);
    // Audit log emitted only for the 2 newly inserted tasks
    expect(mockRecordBulkAuditLogs).toHaveBeenCalledTimes(1);
    const insertedAudits = mockRecordBulkAuditLogs.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(insertedAudits).toHaveLength(2);
    const preserved = (jsonTask.tasks as Array<{ external_ref_id: string; description: string }>).find(
      (t) => t.external_ref_id === 'EPIC-DISCOVERY-ACME-LOGISTICS-RECON'
    );
    expect(preserved?.description).toBe('Interview notes preserved');
  });

  it('avoids reserved workspace route segments such as settings, statements, and bounties', async () => {
    for (const name of ['Settings', 'Statements', 'Bounties']) {
      state.insertedProjects = [];
      state.submission = {
        ...baseSubmission,
        company_name: name,
        payload: { ...baseSubmission.payload, companyName: name },
      };
      const res = await POST(
        makeReq({
          submissionId: 'sub-123456',
          targetWorkspaceId: 'tenant-1',
          provisionToken: validToken(),
        })
      );
      expect(res.status).toBe(201);
      expect(state.insertedProjects[0].slug).toBe(`${name.toLowerCase()}-discovery`);
    }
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

    const res = await POST(
      makeReq({
        submissionId: 'sub-123456',
        targetWorkspaceId: 'tenant-1',
        provisionToken: validToken(),
      })
    );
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

    const okRes = await POST(
      makeReq({
        submissionId: 'sub-123456',
        targetWorkspaceId: 'tenant-1',
        provisionToken: validToken(),
      })
    );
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
    const conflictRes = await POST(
      makeReq({ submissionId: 'sub-123456', provisionToken: validToken() })
    );
    expect(conflictRes.status).toBe(409);
  });

  it('rejects unauthenticated requests, viewers, and cross-tenant targetWorkspaceId', async () => {
    mockAuthenticate.mockResolvedValueOnce({
      context: null,
      errorResponse: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    });
    const unauth = await POST(
      makeReq({ submissionId: 'sub-123456', provisionToken: validToken() })
    );
    expect(unauth.status).toBe(401);

    mockAuthenticate.mockResolvedValueOnce({
      context: {
        tenant: { id: 'tenant-1', slug: 'acme', settings: {} },
        userId: 'user-2',
        role: 'viewer',
      },
      errorResponse: null,
    });
    const viewer = await POST(
      makeReq({ submissionId: 'sub-123456', provisionToken: validToken() })
    );
    expect(viewer.status).toBe(403);

    const crossTenant = await POST(
      makeReq({
        submissionId: 'sub-123456',
        targetWorkspaceId: 'tenant-other',
        provisionToken: validToken(),
      })
    );
    expect(crossTenant.status).toBe(403);
  });

  it('returns 400 on invalid payload and 404 on missing submission', async () => {
    const bad = await POST(makeReq({ submissionId: '' }));
    expect(bad.status).toBe(400);

    state.submission = null;
    const missing = await POST(
      makeReq({ submissionId: 'sub-missing', provisionToken: validToken('sub-missing') })
    );
    expect(missing.status).toBe(404);
  });
});
