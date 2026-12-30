import { describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

const insertMock = vi.fn();
vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: () => ({
      insert: (row: unknown) => {
        insertMock(row);
        return { select: () => ({ single: async () => ({ data: { id: 'abc' }, error: null }) }) };
      },
    }),
  },
}));

import { POST } from '@/app/api/v1/discovery/submit/route';
import { verifyDiscoveryProvisionToken } from '@/lib/discovery-auth';

const valid = {
  companyName: 'Acme',
  domain: 'acme.example.com',
  industry: 'logistics',
  coreStack: ['legacy_erp_as400'],
  primaryPainPoint: 'manual_reentry',
  wastedHoursPerWeek: 10,
  hostingPreference: 'managed_cloud',
  engagementTarget: 'self_serve',
};

const req = (body: unknown) =>
  new NextRequest('http://localhost/api/v1/discovery/submit', {
    method: 'POST',
    body: JSON.stringify(body),
  });

describe('POST /api/v1/discovery/submit', () => {
  it('returns 201 with recovery metrics and summary', async () => {
    const res = await POST(req(valid));
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.annualLaborRecovery).toBe(10 * 52 * 35);
    expect(json.persisted).toBe(true);
    expect(json.summary).toContain('Executive Summary');
    expect(insertMock).toHaveBeenCalled();
  });

  it('returns 400 for invalid payloads', async () => {
    const res = await POST(req({ ...valid, companyName: '' }));
    expect(res.status).toBe(400);
  });

  it('returns a signed provisionToken when DISCOVERY_PROVISION_SECRET is set', async () => {
    const prev = process.env.DISCOVERY_PROVISION_SECRET;
    process.env.DISCOVERY_PROVISION_SECRET = 'submit-test-secret';
    try {
      const res = await POST(req(valid));
      expect(res.status).toBe(201);
      const json = await res.json();
      expect(typeof json.provisionToken).toBe('string');
      expect(verifyDiscoveryProvisionToken(json.id, json.provisionToken)).toBe(true);
      expect(verifyDiscoveryProvisionToken('other-id', json.provisionToken)).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.DISCOVERY_PROVISION_SECRET;
      else process.env.DISCOVERY_PROVISION_SECRET = prev;
    }
  });
});
