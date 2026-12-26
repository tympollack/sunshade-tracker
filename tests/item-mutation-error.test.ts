import { describe, it, expect, vi } from 'vitest';
import {
  formatWeeklyCapacityBreakdown,
  ItemMutationError,
  parseItemMutationError,
  parseMutationWarnings,
  toItemMutationError,
} from '@/lib/item-mutation-error';
import { saveModalItem } from '@/lib/save-modal-item';
import { WorkItem } from '@/types/tracker';

describe('BUG-TRK-SURFACE-ASSIGNMENT-CAPACITY-ERROR: item mutation error parsing', () => {
  it('parses WEEKLY_CAPACITY_EXCEEDED structured JSON and formats capacity breakdown', async () => {
    const mockRes = new Response(
      JSON.stringify({
        error:
          'Claiming this bounty (240,000 tokens / 4 hrs) exceeds your 20-hour weekly sovereign capacity (1,200,000 tokens/week). Current utilization: 1,080,000 tokens (18 hrs).',
        code: 'WEEKLY_CAPACITY_EXCEEDED',
        details: {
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
        },
      }),
      { status: 422, headers: { 'Content-Type': 'application/json' } }
    );

    const parsed = await parseItemMutationError(mockRes, 'Fallback');
    expect(parsed.status).toBe(422);
    expect(parsed.code).toBe('WEEKLY_CAPACITY_EXCEEDED');
    expect(parsed.error).toContain('exceeds your 20-hour weekly sovereign capacity');
    expect(parsed.details?.weeklyTokensCap).toBe(1200000);
    expect(parsed.formattedCapacitySummary).toContain('1,080,000 / 1,200,000 tokens');
    expect(parsed.formattedCapacitySummary).toContain('18 / 20 hrs');
    expect(parsed.formattedCapacitySummary).toContain('+240,000 tokens (4 hrs)');
    expect(parsed.formattedCapacitySummary).toContain('1,320,000 tokens (22 hrs)');
  });

  it('falls back cleanly on non-JSON 5xx responses', async () => {
    const mockRes = new Response('Bad Gateway', { status: 502 });
    const parsed = await parseItemMutationError(mockRes, 'Failed to update assignee');
    expect(parsed.status).toBe(502);
    expect(parsed.error).toBe('Failed to update assignee (502)');
    expect(parsed.formattedCapacitySummary).toBeUndefined();
  });

  it('formatWeeklyCapacityBreakdown returns undefined when capacity metrics are missing', () => {
    expect(formatWeeklyCapacityBreakdown(null)).toBeUndefined();
    expect(formatWeeklyCapacityBreakdown({})).toBeUndefined();
  });

  it('toItemMutationError preserves ItemMutationError fields', () => {
    const err = new ItemMutationError({
      status: 422,
      code: 'WEEKLY_CAPACITY_EXCEEDED',
      error: 'Capacity exceeded',
      details: {
        currentWeeklyTokens: 1200000,
        weeklyTokensCap: 1200000,
        currentWeeklyHours: 20,
        weeklyHoursCap: 20,
      },
    });
    const normalized = toItemMutationError(err);
    expect(normalized.code).toBe('WEEKLY_CAPACITY_EXCEEDED');
    expect(normalized.formattedCapacitySummary).toContain('1,200,000 / 1,200,000 tokens');
  });

  it('saveModalItem throws ItemMutationError with code and details on 422 WEEKLY_CAPACITY_EXCEEDED', async () => {
    const item: WorkItem = {
      id: 'item-1',
      tenant_id: 't-1',
      project_id: 'p-1',
      item_type: 'task',
      status: 'not_started',
      title: 'Test Task',
      order_index: 1000,
      metadata: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const apiFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: 'Exceeds 20-hour weekly capacity',
          code: 'WEEKLY_CAPACITY_EXCEEDED',
          details: {
            allowed: false,
            weeklyTokensCap: 1200000,
            weeklyHoursCap: 20,
            currentWeeklyTokens: 1200000,
            currentWeeklyHours: 20,
          },
        }),
        { status: 422, headers: { 'Content-Type': 'application/json' } }
      )
    );

    let caught: unknown;
    try {
      await saveModalItem({
        itemId: 'item-1',
        updates: { assignee: 'tympollack' },
        items: [item],
        editingItem: item,
        allProjects: [{ id: 'p-1', slug: 'tracker', name: 'Tracker' }],
        projectSlug: 'tracker',
        tenantSlug: 'pym-energy',
        setItems: vi.fn(),
        setEditingItem: vi.fn(),
        setBulkToast: vi.fn(),
        fetchData: vi.fn(),
        apiFetch,
      });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(ItemMutationError);
    const mutErr = caught as ItemMutationError;
    expect(mutErr.status).toBe(422);
    expect(mutErr.code).toBe('WEEKLY_CAPACITY_EXCEEDED');
    expect(mutErr.message).toBe('Exceeds 20-hour weekly capacity');
    expect(mutErr.formattedCapacitySummary).toContain('1,200,000 / 1,200,000 tokens');
  });

  it('parses generic overridable refusal envelope and completion warnings in saveModalItem', async () => {
    const refusalRes = new Response(
      JSON.stringify({
        code: 'COOLDOWN_ACTIVE',
        error: 'Reassignment cooldown active',
        overridable: true,
        details: { cooldown_until: '2026-12-14T00:00:00Z' },
      }),
      { status: 429, headers: { 'Content-Type': 'application/json' } }
    );
    const parsed = await parseItemMutationError(refusalRes);
    expect(parsed.overridable).toBe(true);
    expect(parsed.code).toBe('COOLDOWN_ACTIVE');

    const warnings = parseMutationWarnings({
      warnings: [{ code: 'MINT_REFUSED', message: 'Mint ceiling reached', mint_status: 'refused' }],
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0].code).toBe('MINT_REFUSED');

    const item: WorkItem = {
      id: 'item-warn-1',
      tenant_id: 't-1',
      project_id: 'p-1',
      item_type: 'task',
      status: 'in_progress',
      title: 'Complete With Warning',
      order_index: 1000,
      metadata: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const onWarnings = vi.fn();
    const apiFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          item: { ...item, status: 'complete', metadata: { mint_status: 'refused' } },
          warnings: [{ code: 'MINT_REFUSED', message: 'Mint ceiling reached', mint_status: 'refused' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    await saveModalItem({
      itemId: 'item-warn-1',
      updates: { status: 'complete', override_guard: true },
      items: [item],
      editingItem: item,
      allProjects: [{ id: 'p-1', slug: 'tracker', name: 'Tracker' }],
      projectSlug: 'tracker',
      tenantSlug: 'pym-energy',
      setItems: vi.fn(),
      setEditingItem: vi.fn(),
      setBulkToast: vi.fn(),
      onWarnings,
      fetchData: vi.fn(),
      apiFetch,
    });

    expect(onWarnings).toHaveBeenCalledWith([
      expect.objectContaining({ code: 'MINT_REFUSED', mint_status: 'refused' }),
    ]);
  });
});
