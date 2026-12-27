import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const mockAuthenticate = vi.fn();
const mockFrom = vi.fn();
const mockIngestPost = vi.fn();
const mockPatchRoute = vi.fn();
const mockDeleteRoute = vi.fn();

vi.mock('@/lib/auth-guard', () => ({
  authenticate: (...args: any[]) => mockAuthenticate(...args),
}));

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: (...args: any[]) => mockFrom(...args),
  },
}));

vi.mock('@/app/api/v1/items/ingest/route', () => ({
  POST: (...args: any[]) => mockIngestPost(...args),
}));

vi.mock('@/app/api/v1/items/route', () => ({
  PATCH: (...args: any[]) => mockPatchRoute(...args),
  DELETE: (...args: any[]) => mockDeleteRoute(...args),
}));

import { POST } from '@/app/api/v1/assistant/apply/route';

function createQueryChain(resolvedData: any, error: any = null) {
  const chain: any = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    is: vi.fn(() => chain),
    maybeSingle: vi.fn(async () => ({
      data: Array.isArray(resolvedData) ? resolvedData[0] ?? null : resolvedData,
      error,
    })),
    then: (resolve: any, reject: any) => Promise.resolve({ data: resolvedData, error }).then(resolve, reject),
  };
  return chain;
}

describe('POST /api/v1/assistant/apply', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthenticate.mockResolvedValue({
      context: {
        tenant: { id: 'tenant-1', slug: 'sunshade', name: 'SunShade', tier: 'pro', settings: {}, metadata: {} },
        userId: 'user-1',
        role: 'admin',
      },
      errorResponse: null,
    });

    mockFrom.mockImplementation((table: string) => {
      if (table === 'projects') {
        return createQueryChain([
          { id: 'proj-cozy', tenant_id: 'tenant-1', slug: 'cozy', name: 'Cozy', settings: {} },
          { id: 'proj-val', tenant_id: 'tenant-1', slug: 'valerie', name: 'Valerie', settings: {} },
        ]);
      }
      if (table === 'work_items') {
        return createQueryChain({ id: 'uuid-item-1' });
      }
      return createQueryChain([]);
    });
  });

  it('rejects viewer role with 403', async () => {
    mockAuthenticate.mockResolvedValueOnce({
      context: {
        tenant: { id: 'tenant-1', slug: 'sunshade', name: 'SunShade', tier: 'demo', settings: {}, metadata: {} },
        userId: 'viewer-1',
        role: 'viewer',
      },
      errorResponse: null,
    });

    const req = new NextRequest('http://localhost/api/v1/assistant/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ingest_items: [{ project_slug: 'cozy', title: 'Should fail' }],
      }),
    });
    const res = await POST(req);
    expect(res.status).toBe(403);
  });

  it('returns 403 when any target project_slug is unauthorized/outside tenant', async () => {
    const req = new NextRequest('http://localhost/api/v1/assistant/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ingest_items: [
          { project_slug: 'cozy', title: 'Valid item' },
          { project_slug: 'other-tenant-secret', title: 'Unauthorized item' },
        ],
      }),
    });
    const res = await POST(req);
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.code).toBe('UNAUTHORIZED_PROJECT_SCOPE');
    expect(mockIngestPost).not.toHaveBeenCalled();
  });

  it('groups cross-project actions by project_slug and surfaces overridable refusal envelopes', async () => {
    mockIngestPost.mockResolvedValueOnce(
      NextResponse.json({
        ok: true,
        summary: { created: 1, updated: 0, skipped_conflicts: 0 },
        items: [{ id: 'new-1', external_ref_id: 'COZY-99' }],
      })
    );
    mockPatchRoute.mockResolvedValueOnce(
      NextResponse.json(
        {
          code: 'SPRINT_CAPACITY_EXCEEDED',
          error: 'Sprint capacity exceeded by 2 pts.',
          overridable: true,
          details: { overflow: 2 },
        },
        { status: 422 }
      )
    );
    mockDeleteRoute.mockResolvedValueOnce(
      NextResponse.json({ success: true, id: 'uuid-item-1' })
    );

    const req = new NextRequest('http://localhost/api/v1/assistant/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tk_live_test' },
      body: JSON.stringify({
        ingest_items: [
          { project_slug: 'cozy', external_ref_id: 'COZY-99', title: 'Create in cozy' },
        ],
        patch_items: [
          { project_slug: 'valerie', external_ref_id: 'VAL-1', updates: { status: 'active' } },
        ],
        archive_items: [
          { project_slug: 'cozy', external_ref_id: 'COZY-OLD' },
        ],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(207);
    const json = await res.json();
    expect(json.ok).toBe(false);
    expect(json.summary.created).toBe(1);
    expect(json.summary.archived).toBe(1);

    const valResult = json.results.find((r: any) => r.project_slug === 'valerie');
    expect(valResult.ok).toBe(false);
    expect(valResult.refusals).toHaveLength(1);
    expect(valResult.refusals[0].code).toBe('SPRINT_CAPACITY_EXCEEDED');
    expect(valResult.refusals[0].overridable).toBe(true);
  });
});
