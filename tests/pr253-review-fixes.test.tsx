import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextRequest } from 'next/server';

const {
  mockAuthenticate,
  mockFrom,
  mockSchema,
  mockGenerateContentStream,
  mockGetUser,
  mockValerieFrom,
} = vi.hoisted(() => ({
  mockAuthenticate: vi.fn(),
  mockFrom: vi.fn(),
  mockSchema: vi.fn(),
  mockGenerateContentStream: vi.fn(),
  mockGetUser: vi.fn(),
  mockValerieFrom: vi.fn(),
}));

vi.mock('@/lib/auth-guard', () => ({
  authenticate: (...args: any[]) => mockAuthenticate(...args),
}));

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: (...args: any[]) => mockFrom(...args),
    schema: (...args: any[]) => mockSchema(...args),
  },
}));

vi.mock('@/lib/supabase-server', () => ({
  createServerClient: vi.fn(async () => ({
    auth: {
      getUser: (...args: any[]) => mockGetUser(...args),
    },
  })),
}));

vi.mock('@digitalcanopy/supabase/server', () => ({
  createServiceClient: vi.fn(() => ({
    from: (...args: any[]) => mockValerieFrom(...args),
  })),
}));

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  return {
    ...actual,
    GoogleGenAI: vi.fn().mockImplementation(function (this: any) {
      this.models = {
        generateContentStream: (...args: any[]) => mockGenerateContentStream(...args),
      };
    }),
  };
});

import {
  ProposalDiffCard,
  buildFallbackExternalRefId,
} from '@/components/assistant/ProposalDiffCard';
import { executeAssistantTool } from '@/lib/assistant/toolExecutor';
import { getTenantEfficiencyMetricsWithCache } from '@/lib/services/valueLedgerServer';
import { getVotarySentimentAction } from '@/app/actions/votaryActions';
import { POST as chatPost } from '@/app/api/v1/assistant/chat/route';

function makeInMemoryUsageTable(initialRows: any[]) {
  const rows = initialRows.map((r) => ({ ...r }));
  let seq = rows.length + 1;

  return {
    rows,
    from: () => {
      const filters: Array<{ col: string; val: any; op: 'eq' | 'gte' }> = [];
      let pendingInsert: any = null;
      let pendingDelete = false;
      let pendingUpdate: any = null;
      const sorts: Array<{ col: string; asc: boolean }> = [];

      const applyFilters = () =>
        rows.filter((r) =>
          filters.every((f) => {
            if (f.op === 'eq') return r[f.col] === f.val;
            if (f.op === 'gte') return String(r[f.col] ?? '') >= String(f.val);
            return true;
          })
        );

      const applySorts = (list: any[]) => {
        if (sorts.length === 0) return list;
        return [...list].sort((a, b) => {
          for (const s of sorts) {
            const av = String(a[s.col] ?? '');
            const bv = String(b[s.col] ?? '');
            if (av !== bv) return s.asc ? av.localeCompare(bv) : bv.localeCompare(av);
          }
          return 0;
        });
      };

      const execute = () => {
        if (pendingInsert) {
          const id = `usage-${String(seq++).padStart(4, '0')}`;
          const newRow = {
            id,
            created_at: new Date(Date.now() + seq).toISOString(),
            ...pendingInsert,
          };
          rows.push(newRow);
          pendingInsert = null;
          return { data: newRow, error: null };
        }
        if (pendingDelete) {
          const matched = new Set(applyFilters().map((r) => r.id));
          for (let i = rows.length - 1; i >= 0; i--) {
            if (matched.has(rows[i].id)) rows.splice(i, 1);
          }
          pendingDelete = false;
          return { data: null, error: null };
        }
        if (pendingUpdate) {
          const matched = applyFilters();
          for (const r of matched) {
            Object.assign(r, pendingUpdate);
          }
          pendingUpdate = null;
          return { data: matched, error: null };
        }
        return { data: applySorts(applyFilters()), error: null };
      };

      const chain: any = {
        select: () => chain,
        eq: (col: string, val: any) => {
          filters.push({ col, val, op: 'eq' });
          return chain;
        },
        gte: (col: string, val: any) => {
          filters.push({ col, val, op: 'gte' });
          return chain;
        },
        order: (col: string, opts?: { ascending?: boolean }) => {
          sorts.push({ col, asc: opts?.ascending !== false });
          return chain;
        },
        insert: (row: any) => {
          pendingInsert = row;
          return chain;
        },
        update: (patch: any) => {
          pendingUpdate = patch;
          return chain;
        },
        delete: () => {
          pendingDelete = true;
          return chain;
        },
        maybeSingle: async () => {
          const res = execute();
          return {
            data: Array.isArray(res.data) ? res.data[0] ?? null : res.data,
            error: res.error,
          };
        },
        single: async () => {
          const res = execute();
          return {
            data: Array.isArray(res.data) ? res.data[0] ?? null : res.data,
            error: res.error,
          };
        },
        then: (resolve: any, reject: any) => Promise.resolve(execute()).then(resolve, reject),
      };
      return chain;
    },
  };
}

describe('PR #253 review fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
    process.env.GEMINI_API_KEY = 'test-gemini-key';
  });

  it('1. assigns unique proposal IDs and non-colliding fallback external_ref_ids across identical summary prefixes', async () => {
    // toolExecutor assigns unique proposal_id on emitted proposals
    const toolA = await executeAssistantTool(
      'propose_tracker_actions',
      { summary: 'Create tasks for onboarding', ingest_items: [{ project_slug: 'cozy', title: 'Task A' }] },
      { tenantId: 't1', activeProjectSlug: 'cozy' }
    );
    const toolB = await executeAssistantTool(
      'propose_tracker_actions',
      { summary: 'Create tasks for onboarding', ingest_items: [{ project_slug: 'cozy', title: 'Task B' }] },
      { tenantId: 't1', activeProjectSlug: 'cozy' }
    );
    expect(toolA.proposal?.proposal_id).toBeTruthy();
    expect(toolB.proposal?.proposal_id).toBeTruthy();
    expect(toolA.proposal?.proposal_id).not.toBe(toolB.proposal?.proposal_id);

    // Long prefixes sharing 30+ chars never collide and preserve index suffix
    const longPrefix = 'prop-' + 'A'.repeat(40);
    const ref0 = buildFallbackExternalRefId(`${longPrefix}:ingest:0`, 0);
    const ref1 = buildFallbackExternalRefId(`${longPrefix}:ingest:1`, 1);
    const refOtherLong = buildFallbackExternalRefId(`${longPrefix}X:ingest:0`, 0);
    expect(ref0.endsWith('-INGEST-0')).toBe(true);
    expect(ref1.endsWith('-INGEST-1')).toBe(true);
    expect(ref0).not.toBe(ref1);
    expect(ref0).not.toBe(refOtherLong);

    // Two ProposalDiffCards with identical summary prefix and omitted refs emit distinct external_ref_ids
    const submittedRefs: string[] = [];
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      submittedRefs.push(body.ingest_items[0].external_ref_id);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          summary: { total_projects: 1, succeeded_projects: 1, failed_projects: 0, created: 1, updated: 0, archived: 0, skipped_conflicts: 0 },
          results: [{ project_slug: 'cozy', ok: true, created: 1, updated: 0, archived: 0, skipped_conflicts: 0, warnings: [], refusals: [], errors: [] }],
        }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const projects = [{ slug: 'cozy', name: 'Cozy' }];
    const { unmount } = render(
      <ProposalDiffCard
        proposal={{
          summary: 'Create tasks for alpha',
          ingest_items: [{ project_slug: 'cozy', title: 'Draft 1' }],
          patch_items: [],
          archive_items: [],
        }}
        availableProjects={projects}
        tenantSlug="acme"
      />
    );
    fireEvent.click(screen.getByTestId('proposal-apply-btn'));
    await waitFor(() => expect(submittedRefs).toHaveLength(1));
    unmount();

    render(
      <ProposalDiffCard
        proposal={{
          summary: 'Create tasks for beta',
          ingest_items: [{ project_slug: 'cozy', title: 'Draft 2' }],
          patch_items: [],
          archive_items: [],
        }}
        availableProjects={projects}
        tenantSlug="acme"
      />
    );
    fireEvent.click(screen.getByTestId('proposal-apply-btn'));
    await waitFor(() => expect(submittedRefs).toHaveLength(2));

    expect(submittedRefs[0]).not.toBe(submittedRefs[1]);
    expect(submittedRefs[0].endsWith('-INGEST-0')).toBe(true);
    expect(submittedRefs[1].endsWith('-INGEST-0')).toBe(true);
  });

  it('2. excludes personal_organizer projects when evaluating custom efficiency categories', async () => {
    const nowIso = new Date().toISOString();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: 't-1',
                    name: 'Acme',
                    slug: 'acme',
                    tier: 'Pro',
                    created_at: '2026-01-01T00:00:00.000Z',
                    settings: {
                      efficiency_statement: {
                        baseline_hourly_rate: 100,
                        currency_symbol: '$',
                        categories: [
                          {
                            id: 'tasks',
                            label: 'Completed Tasks',
                            hours_per_item: 2,
                            match: { item_types: ['task'], statuses: ['complete'] },
                          },
                        ],
                      },
                    },
                    metadata: {},
                  },
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                order: () =>
                  Promise.resolve({
                    data: [
                      { id: 'p-comm', slug: 'commercial', name: 'Commercial', ledger_mode: 'standard_workspace', settings: {} },
                      { id: 'p-pers', slug: 'personal', name: 'Personal', ledger_mode: 'personal_organizer', settings: { ledger_mode: 'personal_organizer' } },
                    ],
                    error: null,
                  }),
              }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                order: () =>
                  Promise.resolve({
                    data: [
                      { id: 'w-1', project_id: 'p-comm', item_type: 'task', status: 'complete', created_at: nowIso, updated_at: nowIso, metadata: { completed_at: nowIso } },
                      { id: 'w-2', project_id: 'p-pers', item_type: 'task', status: 'complete', created_at: nowIso, updated_at: nowIso, metadata: { completed_at: nowIso } },
                    ],
                    error: null,
                  }),
              }),
            }),
          }),
        };
      }
      if (table === 'audit_logs') {
        return {
          select: () => ({
            eq: () => ({
              in: () => ({
                order: () => Promise.resolve({ data: [], error: null }),
              }),
            }),
          }),
        };
      }
      return { upsert: async () => ({ error: null }) };
    });

    const res = await getTenantEfficiencyMetricsWithCache('acme', {
      period: 'month',
      startDate: nowIso.slice(0, 7) + '-01T00:00:00.000Z',
      endDate: nowIso,
    });

    expect(res.payload).not.toBeNull();
    expect(res.payload!.kpis.completedItemsCount).toBe(1);
    expect(res.payload!.kpis.activeProjectsCount).toBe(1);
    expect(res.payload!.kpis.totalHoursReclaimed).toBe(2);
    expect(res.payload!.kpis.grossRealizedValue).toBe(200);
    expect(res.payload!.itemizedYields[0].metric).toBe('1 matched item');
  });

  it('3. values legacy workspace yields at each project resolved rate when no categories exist', async () => {
    const nowIso = new Date().toISOString();
    mockFrom.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: 't-1',
                    name: 'Acme',
                    slug: 'acme',
                    tier: 'Pro',
                    created_at: '2026-01-01T00:00:00.000Z',
                    settings: {
                      efficiency_statement: {
                        baseline_hourly_rate: 125,
                        currency_symbol: '$',
                        categories: [],
                      },
                    },
                    metadata: {},
                  },
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                order: () =>
                  Promise.resolve({
                    data: [
                      {
                        id: 'p-a',
                        slug: 'alpha',
                        name: 'Alpha',
                        ledger_mode: 'standard_workspace',
                        settings: { efficiency_statement: { inherit_workspace_defaults: true, baseline_hourly_rate: 125 } },
                      },
                      {
                        id: 'p-b',
                        slug: 'beta',
                        name: 'Beta',
                        ledger_mode: 'standard_workspace',
                        settings: { efficiency_statement: { inherit_workspace_defaults: true, baseline_hourly_rate: 200 } },
                      },
                    ],
                    error: null,
                  }),
              }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                order: () =>
                  Promise.resolve({
                    data: [
                      ...Array.from({ length: 4 }, (_, i) => ({
                        id: `a-${i}`,
                        project_id: 'p-a',
                        item_type: 'task',
                        status: 'complete',
                        created_at: nowIso,
                        updated_at: nowIso,
                        metadata: { completed_at: nowIso, commit_sha: 'a1b2c3d4' },
                      })),
                      ...Array.from({ length: 4 }, (_, i) => ({
                        id: `b-${i}`,
                        project_id: 'p-b',
                        item_type: 'task',
                        status: 'complete',
                        created_at: nowIso,
                        updated_at: nowIso,
                        metadata: { completed_at: nowIso, commit_sha: 'e5f6a7b8' },
                      })),
                    ],
                    error: null,
                  }),
              }),
            }),
          }),
        };
      }
      if (table === 'audit_logs') {
        return {
          select: () => ({
            eq: () => ({
              in: () => ({
                order: () => Promise.resolve({ data: [], error: null }),
              }),
            }),
          }),
        };
      }
      return { upsert: async () => ({ error: null }) };
    });

    const res = await getTenantEfficiencyMetricsWithCache('acme', {
      period: 'month',
      startDate: nowIso.slice(0, 7) + '-01T00:00:00.000Z',
      endDate: nowIso,
    });

    expect(res.payload).not.toBeNull();
    // Each project has 1 proj-mo (2.0h) + 4 triage (0.2h) + 4 verified (0.8h) = 3.0h
    // Alpha: 3.0 * $125 = $375; Beta: 3.0 * $200 = $600 => total 6.0h, $975 (NOT $750)
    expect(res.payload!.kpis.totalHoursReclaimed).toBe(6);
    expect(res.payload!.kpis.grossRealizedValue).toBe(975);
    expect(res.payload!.kpis.activeProjectsCount).toBe(2);
    expect(res.payload!.kpis.completedItemsCount).toBe(8);
  });

  it('4. blocks non-ecosystem workspaces and unpublic Valerie records in getVotarySentimentAction', async () => {
    mockGetUser.mockResolvedValue({ data: { user: { id: 'user-1' } } });

    // Non-ecosystem workspace cannot dereference ingested votary_poll_id
    mockFrom.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({
                  data: { id: 't-other', slug: 'random-co', tier: 'pro', owner_id: 'user-1', metadata: {} },
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                is: () => ({
                  maybeSingle: async () => ({
                    data: { id: 'item-1', tenant_id: 't-other', metadata: { votary_poll_id: 'secret-poll' } },
                    error: null,
                  }),
                }),
              }),
            }),
          }),
        };
      }
      return { select: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) };
    });

    const denied = await getVotarySentimentAction({ tenantSlug: 'random-co', itemId: 'item-1' });
    expect(denied.success).toBe(false);
    expect(denied.found).toBe(false);
    expect(mockValerieFrom).not.toHaveBeenCalled();

    // Ecosystem workspace still cannot expose inactive polls without a public sovereign decree
    mockFrom.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                maybeSingle: async () => ({
                  data: { id: 't-eco', slug: 'pym-energy', tier: 'pro', owner_id: 'user-1', metadata: { ecosystem_enabled: true } },
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'work_items') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                is: () => ({
                  maybeSingle: async () => ({
                    data: { id: 'item-2', tenant_id: 't-eco', metadata: { votary_poll_id: 'draft-poll', patchwork_port_id: 'port-1' } },
                    error: null,
                  }),
                }),
              }),
            }),
          }),
        };
      }
      return { select: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) };
    });

    const auditInSpy = vi.fn();
    mockValerieFrom.mockImplementation((table: string) => {
      if (table === 'ad_compliance_audits') {
        return {
          select: () => ({
            eq: () => ({
              in: (...args: any[]) => {
                auditInSpy(...args);
                return {
                  order: () => ({
                    limit: () => ({
                      maybeSingle: async () => ({ data: null, error: null }),
                    }),
                  }),
                };
              },
            }),
          }),
        };
      }
      if (table === 'polls') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { id: 'draft-poll', question_text: 'Hidden?', is_active: false }, error: null }),
            }),
          }),
        };
      }
      if (table === 'sovereign_decrees') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      throw new Error(`Should not query ${table} for inactive un-decreed poll`);
    });

    const inactive = await getVotarySentimentAction({ tenantSlug: 'pym-energy', itemId: 'item-2' });
    expect(inactive.success).toBe(true);
    expect(inactive.found).toBe(false);
    expect(auditInSpy).toHaveBeenCalledWith('status', ['NORMALIZED', 'DELIBERATING', 'RESOLVED']);
  });

  it('5. allows only one concurrent chat request to win the final quota slot', async () => {
    const todayIso = new Date().toISOString();
    const usageDb = makeInMemoryUsageTable([
      {
        id: 'usage-0001',
        tenant_id: 'tenant-1',
        created_at: todayIso,
        input_tokens: 100,
        output_tokens: 50,
        metadata: { source: 'gemini_assistant', status: 'completed' },
      },
    ]);

    mockAuthenticate.mockResolvedValue({
      context: {
        tenant: {
          id: 'tenant-1',
          slug: 'acme',
          name: 'Acme',
          tier: 'pro',
          settings: { assistant: { enabled: true, daily_request_limit: 2 } },
          metadata: {},
        },
        userId: 'user-1',
        role: 'owner',
      },
      errorResponse: null,
    });

    mockFrom.mockImplementation((table: string) => {
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              is: () =>
                Promise.resolve({
                  data: [{ id: 'p-1', tenant_id: 'tenant-1', slug: 'cozy', name: 'Cozy', settings: {} }],
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'ai_usage_logs') return usageDb.from();
      return { select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) };
    });
    mockSchema.mockImplementation(() => ({ from: mockFrom }));

    mockGenerateContentStream.mockImplementation(async () => {
      return (async function* () {
        yield {
          candidates: [{ content: { parts: [{ text: 'ok' }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        };
      })();
    });

    const makeReq = () =>
      new NextRequest('http://localhost/api/v1/assistant/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          project_slug: 'cozy',
          mode: 'groom',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });

    const [resA, resB] = await Promise.all([chatPost(makeReq()), chatPost(makeReq())]);
    // Drain winner stream so finally() finalizes its reservation
    await Promise.all([resA.text(), resB.text()]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([200, 429]);
    expect(mockGenerateContentStream).toHaveBeenCalledTimes(1);
    expect(usageDb.rows).toHaveLength(2);
  });
});
