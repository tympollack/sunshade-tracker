import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextResponse } from 'next/server';

const mockProvisionPost = vi.fn();

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-tenant-slug': 'acme' }),
}));

vi.mock('@/app/api/v1/discovery/provision/route', () => ({
  POST: (req: Request) => mockProvisionPost(req),
}));

import { provisionProjectFromDiscovery } from '@/app/actions/discoveryActions';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('provisionProjectFromDiscovery', () => {
  it('rejects empty submissionId or targetWorkspaceId without invoking the route', async () => {
    const res = await provisionProjectFromDiscovery('', 'tenant-1');
    expect(res.success).toBe(false);
    expect(res.error).toContain('required');
    expect(mockProvisionPost).not.toHaveBeenCalled();
  });

  it('delegates provisioning to POST /api/v1/discovery/provision with forwarded auth headers', async () => {
    mockProvisionPost.mockResolvedValueOnce(
      NextResponse.json(
        {
          success: true,
          alreadyExisted: false,
          project: { id: 'proj-1', tenant_id: 'tenant-1', slug: 'acme-logistics', name: 'Acme', settings: {} },
          epic: { id: 'epic-1', external_ref_id: 'EPIC-DISCOVERY-ACME' },
          tasks: [{ id: 't1' }, { id: 't2' }, { id: 't3' }],
        },
        { status: 201 }
      )
    );

    const res = await provisionProjectFromDiscovery('sub-123', 'tenant-1', 'tok-abc');

    expect(mockProvisionPost).toHaveBeenCalledTimes(1);
    const forwardedReq = mockProvisionPost.mock.calls[0][0] as Request;
    expect(forwardedReq.headers.get('x-tenant-slug')).toBe('acme');
    expect(forwardedReq.headers.get('x-discovery-token')).toBe('tok-abc');
    expect(await forwardedReq.json()).toEqual({
      submissionId: 'sub-123',
      targetWorkspaceId: 'tenant-1',
      provisionToken: 'tok-abc',
    });

    expect(res.success).toBe(true);
    expect(res.alreadyExisted).toBe(false);
    expect(res.project?.id).toBe('proj-1');
    expect(res.tasks).toHaveLength(3);
  });

  it('surfaces API route errors cleanly', async () => {
    mockProvisionPost.mockResolvedValueOnce(
      NextResponse.json({ error: 'Forbidden: Viewer role cannot provision projects' }, { status: 403 })
    );

    const res = await provisionProjectFromDiscovery('sub-123', 'tenant-1');
    expect(res.success).toBe(false);
    expect(res.error).toContain('Forbidden');
  });
});
