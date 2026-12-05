import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { POST as ingestHandler } from '@/app/api/v1/items/ingest/route';
import { supabaseAdmin } from '@/lib/db';
import { detectIngestMode, buildBatchPreview } from '@/components/ingestion/IngestionDialog';

vi.mock('@/lib/db', () => ({ supabaseAdmin: { from: vi.fn() } }));
vi.mock('@/lib/notifications', () => ({
  dispatchItemNotifications: vi.fn().mockResolvedValue(undefined),
  getTenantMemberRecipients: vi.fn().mockResolvedValue({ resolve: vi.fn() }),
}));

const mockTenant = { id: 'tenant-123', slug: 'sunshade' };

function mockDb(knownProjects: string[]) {
  vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
    if (table === 'tenants') {
      return {
        select: vi.fn(() => ({
          eq: vi.fn(() => ({ single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }) })),
        })),
      } as any;
    }
    if (table === 'projects') {
      const chain: any = {};
      let slug = '';
      chain.select = vi.fn(() => chain);
      chain.eq = vi.fn((col: string, val: string) => {
        if (col === 'slug') slug = val;
        return chain;
      });
      chain.is = vi.fn(() => chain);
      chain.single = vi.fn(async () =>
        knownProjects.includes(slug)
          ? { data: null, error: { message: 'unsupported in mock' } }
          : { data: null, error: { message: 'not found' } }
      );
      return chain;
    }
    return {} as any;
  });
}

function post(body: unknown) {
  return ingestHandler(
    new NextRequest('http://localhost:3000/api/v1/items/ingest', {
      method: 'POST',
      headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
      body: JSON.stringify(body),
    })
  );
}

const item = (n: number) => ({ title: `Item ${n}` });

describe('POST /api/v1/items/ingest — batches envelope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb([]);
  });

  it('400s when both batches and project_slug/items are sent', async () => {
    const res = await post({ batches: [{ project_slug: 'a', items: [item(1)] }], project_slug: 'a', items: [item(1)] });
    expect(res.status).toBe(400);
  });

  it('400s when neither mode is sent', async () => {
    const res = await post({});
    expect(res.status).toBe(400);
  });

  it('400s when batches is empty or not an array', async () => {
    expect((await post({ batches: [] })).status).toBe(400);
    expect((await post({ batches: 'x' })).status).toBe(400);
  });

  it('400s when more than 25 batches are sent', async () => {
    const batches = Array.from({ length: 26 }, (_, i) => ({ project_slug: `p${i}`, items: [item(i)] }));
    const res = await post({ batches });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('25');
  });

  it('400s when more than 500 items are sent across batches', async () => {
    const batches = [
      { project_slug: 'a', items: Array.from({ length: 300 }, (_, i) => item(i)) },
      { project_slug: 'b', items: Array.from({ length: 201 }, (_, i) => item(i)) },
    ];
    const res = await post({ batches });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('500');
  });

  it('400s with per-batch results when every batch fails, isolating each failure', async () => {
    const res = await post({
      batches: [
        { project_slug: 'missing-project', items: [item(1), item(2)] },
        { project_slug: '', items: [item(3)] },
      ],
    });
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.ok).toBe(false);
    expect(json.summary).toMatchObject({
      total_batches: 2,
      succeeded_batches: 0,
      failed_batches: 2,
      created: 0,
      updated: 0,
      failed_items: 3,
    });
    expect(json.results).toHaveLength(2);
    expect(json.results[0].errors[0].message).toContain("Project 'missing-project' not found");
    expect(json.results[1].errors).toHaveLength(1);
  });

  it('reports items saved before a mid-batch write failure instead of discarding them', async () => {
    const mockProject = { id: 'proj-1', tenant_id: mockTenant.id, slug: 'portfolio', settings: {} };
    let upserts = 0;
    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({ single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }) })),
          })),
        } as any;
      }
      if (table === 'projects') {
        const chain: any = {};
        chain.select = vi.fn(() => chain);
        chain.eq = vi.fn(() => chain);
        chain.is = vi.fn(() => chain);
        chain.single = vi.fn().mockResolvedValue({ data: mockProject, error: null });
        return chain;
      }
      if (table === 'work_items') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              order: vi.fn(() => ({
                limit: vi.fn(() => ({ single: vi.fn().mockResolvedValue({ data: null, error: null }) })),
              })),
              in: vi.fn().mockResolvedValue({ data: [], error: null }),
            })),
          })),
          upsert: vi.fn((payload: any) => {
            upserts += 1;
            const result =
              upserts === 1
                ? { data: { id: 'saved-1', ...payload }, error: null }
                : { data: null, error: { message: 'write failed' } };
            return { select: vi.fn(() => ({ single: vi.fn().mockResolvedValue(result) })) };
          }),
        } as any;
      }
      return {} as any;
    });

    const res = await post({
      batches: [
        {
          project_slug: 'portfolio',
          items: [
            { external_ref_id: 'A-1', title: 'First' },
            { external_ref_id: 'A-2', title: 'Second' },
            { external_ref_id: 'A-3', title: 'Third' },
          ],
        },
      ],
    });
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.summary).toMatchObject({ created: 1, updated: 0, failed_items: 2, failed_batches: 1 });
    expect(json.results[0]).toMatchObject({ ok: false, created: 1, updated: 0 });
    expect(json.results[0].items.map((it: any) => it.id)).toEqual(['saved-1']);
    expect(json.results[0].errors[0].message).toBe('write failed');
  });

  it('rejects non-boolean override flags', async () => {
    const res = await post({ batches: [{ project_slug: 'a', items: [item(1)] }], override_capacity: 'yes' });
    expect(res.status).toBe(400);
  });
});

describe('IngestionDialog payload detection', () => {
  it('detects single vs batch payloads', () => {
    expect(detectIngestMode({ project_slug: 'a', items: [] })).toBe('single');
    expect(detectIngestMode({ batches: [] })).toBe('batch');
    expect(detectIngestMode({ foo: 1 })).toBe('unknown');
    expect(detectIngestMode(null)).toBe('unknown');
  });

  it('per-batch override flags take precedence over top-level defaults', () => {
    const preview = buildBatchPreview({
      override_capacity: true,
      batches: [
        { project_slug: 'a', items: [item(1)] },
        { project_slug: 'b', items: [item(1), item(2)], override_capacity: false, override_schema: true },
      ],
    });
    expect(preview[0]).toMatchObject({ projectSlug: 'a', itemCount: 1, overrideCapacity: true, overrideSchema: false });
    expect(preview[1]).toMatchObject({ projectSlug: 'b', itemCount: 2, overrideCapacity: false, overrideSchema: true });
  });
});
