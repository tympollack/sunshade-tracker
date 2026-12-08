import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { PATCH as itemsPATCH } from '@/app/api/v1/items/route';
import * as authGuard from '@/lib/auth-guard';
import { supabaseAdmin } from '@/lib/db';
import { assertRunnerWeeklyCapacity } from '@/lib/bounties/flexLedgerService';
import { recordAuditLog } from '@/lib/audit-log';

vi.mock('@/lib/auth-guard', () => ({
  authenticate: vi.fn(),
}));

vi.mock('@/lib/bounties/flexLedgerService', () => ({
  assertRunnerWeeklyCapacity: vi.fn(),
}));

vi.mock('@/lib/audit-log', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/audit-log')>();
  return {
    ...actual,
    recordAuditLog: vi.fn().mockResolvedValue(null),
  };
});

vi.mock('@/lib/notifications', () => ({
  resolveRecipient: vi.fn().mockResolvedValue(null),
  dispatchItemNotifications: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/db', () => ({
  supabaseAdmin: {
    from: vi.fn(),
  },
}));

describe('FEAT-TRK-ADMIN-CAPACITY-OVERRIDE: PATCH /api/v1/items capacity override', () => {
  const existingItem = {
    id: 'item-1',
    tenant_id: 'tenant-1',
    project_id: 'proj-1',
    item_type: 'task',
    status: 'not_started',
    title: 'Capacity Guarded Task',
    assignee: null,
    order_index: 1000,
    metadata: { estimated_hours: 4 },
  };

  const projectRow = {
    id: 'proj-1',
    settings: {
      hierarchy: [{ type: 'task', label: 'Task', level: 1, allowed_parents: [] }],
      statuses: [
        { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
      ],
    },
  };

  function setupSupabaseMock(updatedAssignee: string | null = 'tympollack') {
    const updatedRow = { ...existingItem, assignee: updatedAssignee };

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'work_items') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: existingItem, error: null }),
              })),
            })),
          })),
          update: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                select: vi.fn(() => ({
                  single: vi.fn().mockResolvedValue({ data: updatedRow, error: null }),
                })),
              })),
            })),
          })),
        } as any;
      }

      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: projectRow, error: null }),
            })),
          })),
        } as any;
      }

      return {
        select: vi.fn(() => ({
          eq: vi.fn().mockResolvedValue({ data: [], error: null }),
        })),
      } as any;
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    setupSupabaseMock();
  });

  it('rejects non-admin member passing override_capacity: true with HTTP 403', async () => {
    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: {
        tenant: { id: 'tenant-1', slug: 'pym-energy' },
        userId: 'member-1',
        role: 'member',
        userName: 'Regular Member',
      } as any,
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'item-1',
        assignee: 'tympollack',
        override_capacity: true,
      }),
    });

    const res = await itemsPATCH(req);
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.error).toContain('Forbidden');
    expect(assertRunnerWeeklyCapacity).not.toHaveBeenCalled();
  });

  it('rejects non-boolean override_capacity with HTTP 400', async () => {
    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: {
        tenant: { id: 'tenant-1', slug: 'pym-energy' },
        userId: 'admin-1',
        role: 'admin',
        userName: 'Workspace Admin',
      } as any,
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'item-1',
        assignee: 'tympollack',
        override_capacity: 'yes',
      }),
    });

    const res = await itemsPATCH(req);
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain('"override_capacity" must be a boolean');
  });

  it('enforces WEEKLY_CAPACITY_EXCEEDED (422) when override_capacity is omitted or false', async () => {
    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: {
        tenant: { id: 'tenant-1', slug: 'pym-energy' },
        userId: 'admin-1',
        role: 'admin',
        userName: 'Workspace Admin',
      } as any,
    });

    vi.mocked(assertRunnerWeeklyCapacity).mockResolvedValue({
      allowed: false,
      weeklyTokensCap: 1200000,
      weeklyHoursCap: 20,
      currentWeeklyTokens: 1080000,
      currentWeeklyHours: 18,
      candidateBountyTokens: 240000,
      candidateBountyHours: 4,
      projectedTokens: 1320000,
      projectedHours: 22,
      remainingTokens: 0,
      remainingHours: 0,
      tokensExceeded: 120000,
      reason: 'Exceeds 20-hour weekly sovereign capacity',
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'item-1',
        assignee: 'tympollack',
        override_capacity: false,
      }),
    });

    const res = await itemsPATCH(req);
    expect(res.status).toBe(422);
    const json = await res.json();
    expect(json.code).toBe('WEEKLY_CAPACITY_EXCEEDED');
    expect(json.details.weeklyTokensCap).toBe(1200000);
    expect(assertRunnerWeeklyCapacity).toHaveBeenCalledWith(
      expect.objectContaining({ adminOverride: false })
    );
  });

  it('allows workspace admin with override_capacity: true, persists assignee, and logs capacity override audit metadata', async () => {
    vi.mocked(authGuard.authenticate).mockResolvedValue({
      errorResponse: null,
      context: {
        tenant: { id: 'tenant-1', slug: 'pym-energy' },
        userId: 'admin-1',
        role: 'owner',
        userName: 'Tymz',
      } as any,
    });

    vi.mocked(assertRunnerWeeklyCapacity).mockResolvedValue({
      allowed: true,
      weeklyTokensCap: 1200000,
      weeklyHoursCap: 20,
      currentWeeklyTokens: 1080000,
      currentWeeklyHours: 18,
      candidateBountyTokens: 240000,
      candidateBountyHours: 4,
      projectedTokens: 1320000,
      projectedHours: 22,
      remainingTokens: 0,
      remainingHours: 0,
      tokensExceeded: 120000,
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'item-1',
        assignee: 'tympollack',
        override_capacity: true,
      }),
    });

    const res = await itemsPATCH(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.item.assignee).toBe('tympollack');

    expect(assertRunnerWeeklyCapacity).toHaveBeenCalledWith(
      expect.objectContaining({ adminOverride: true })
    );

    expect(recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'update',
        changed_fields: expect.objectContaining({
          assignee: { before: null, after: 'tympollack' },
          capacity_override: expect.objectContaining({
            before: null,
            after: expect.objectContaining({
              capacity_overridden_by: 'Tymz',
              tokens_exceeded: 120000,
            }),
          }),
        }),
      })
    );
  });
});
