import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { GET as getItemsHandler, POST as createItemHandler, PATCH as patchItemHandler } from '@/app/api/v1/items/route';
import { supabaseAdmin } from '@/lib/db';

vi.mock('@/lib/db', () => {
  return {
    supabaseAdmin: {
      from: vi.fn(),
    },
  };
});

describe('Work Items REST Endpoint (/api/v1/items)', () => {
  const mockTenant = { id: '00000000-0000-0000-0000-000000000000', slug: 'sunshade' };
  const mockProject = {
    id: 'proj-123',
    tenant_id: mockTenant.id,
    slug: 'portfolio',
    name: 'Portfolio Project',
    settings: {
      schema_version: '1.0',
      hierarchy: [
        { type: 'epic', label: 'Epic', level: 1, allowed_parents: [] },
        { type: 'task', label: 'Task', level: 2, allowed_parents: ['epic'] },
      ],
      statuses: [
        { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
      ],
      custom_fields: ['complexity'],
    },
  };

  const sampleItems = [
    {
      id: 'epic-1',
      tenant_id: mockTenant.id,
      project_id: mockProject.id,
      parent_id: null,
      external_ref_id: 'EPIC-01',
      item_type: 'epic',
      status: 'in_progress',
      title: 'Infrastructure Setup',
      order_index: 1000.0,
      metadata: {},
    },
    {
      id: 'task-1',
      tenant_id: mockTenant.id,
      project_id: mockProject.id,
      parent_id: 'epic-1',
      external_ref_id: 'TASK-01',
      item_type: 'task',
      status: 'not_started',
      title: 'Configure DB',
      order_index: 2000.0,
      metadata: {},
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return nested tree hierarchy when format=tree', async () => {
    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                order: vi.fn().mockResolvedValue({ data: sampleItems, error: null }),
              })),
            })),
          })),
        } as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items?project_slug=portfolio&format=tree', {
      headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
    });

    const res = await getItemsHandler(req);
    expect(res.status).toBe(200);

    const json = await res.json();
    expect(json.format).toBe('tree');
    expect(json.count).toBe(2);
    expect(json.tree).toHaveLength(1); // 1 root epic
    expect(json.tree[0].id).toBe('epic-1');
    expect(json.tree[0].children).toHaveLength(1); // 1 child task
    expect(json.tree[0].children[0].id).toBe('task-1');
  });

  it('should return grouped columns when format=board', async () => {
    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                order: vi.fn().mockResolvedValue({ data: sampleItems, error: null }),
              })),
            })),
          })),
        } as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items?project_slug=portfolio&format=board', {
      headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
    });

    const res = await getItemsHandler(req);
    expect(res.status).toBe(200);

    const json = await res.json();
    expect(json.format).toBe('board');
    expect(json.columns).toHaveLength(2);
    expect(json.columns[0].status.id).toBe('not_started');
    expect(json.columns[0].items).toHaveLength(1); // task-1
    expect(json.columns[1].status.id).toBe('in_progress');
    expect(json.columns[1].items).toHaveLength(1); // epic-1
  });

  it('should patch item and recalculate fractional order index', async () => {
    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: sampleItems[1], error: null }),
              })),
            })),
          })),
          update: vi.fn((updates: any) => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                select: vi.fn(() => ({
                  single: vi.fn().mockResolvedValue({
                    data: { id: 'task-1', ...updates },
                    error: null,
                  }),
                })),
              })),
            })),
          })),
        } as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer tk_live_sunshade_master_key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: 'task-1',
        status: 'in_progress',
        prev_order: 1000.0,
        next_order: 2000.0,
      }),
    });

    const res = await patchItemHandler(req);
    expect(res.status).toBe(200);

    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.item.status).toBe('in_progress');
    expect(json.item.order_index).toBe(1500.0); // Fractional midpoint calculation
  });

  it('should persist external_ref_id on PATCH and reject duplicate in same project', async () => {
    const fromMock = vi.mocked(supabaseAdmin.from);
    let selectCount = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        const b: any = { eq: vi.fn(() => b), single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }) };
        return { select: vi.fn(() => b) } as any;
      }
      if (table === 'projects') {
        const b: any = { eq: vi.fn(() => b), single: vi.fn().mockResolvedValue({ data: mockProject, error: null }) };
        return { select: vi.fn(() => b) } as any;
      }
      if (table === 'work_items') {
        return {
          select: vi.fn(() => {
            selectCount++;
            if (selectCount === 1) {
              const b: any = {
                eq: vi.fn(() => b),
                single: vi.fn().mockResolvedValue({ data: sampleItems[1], error: null }),
              };
              return b;
            }
            const b: any = {
              eq: vi.fn(() => b),
              neq: vi.fn(() => b),
              is: vi.fn(() => b),
              maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'other-item' }, error: null }),
            };
            return b;
          }),
        } as any;
      }
      return {} as any;
    });

    // Attempting to use duplicate reference
    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer tk_live_sunshade_master_key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: 'task-1',
        external_ref_id: 'DUPLICATE-REF',
      }),
    });

    const res = await patchItemHandler(req);
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error).toContain('already exists');
  });

  it('should reject invalid item_type on PATCH with 422', async () => {
    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: sampleItems[1], error: null }),
              })),
            })),
          })),
        } as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer tk_live_sunshade_master_key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: 'task-1',
        item_type: 'nonexistent_type',
      }),
    });

    const res = await patchItemHandler(req);
    expect(res.status).toBe(422);
    const json = await res.json();
    expect(json.error).toContain("Invalid item_type 'nonexistent_type'");
  });

  it('should accept and persist direct order_index on PATCH', async () => {
    const fromMock = vi.mocked(supabaseAdmin.from);
    let capturedUpdates: any = null;
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: sampleItems[1], error: null }),
              })),
            })),
          })),
          update: vi.fn((updates: any) => {
            capturedUpdates = updates;
            return {
              eq: vi.fn(() => ({
                eq: vi.fn(() => ({
                  select: vi.fn(() => ({
                    single: vi.fn().mockResolvedValue({
                      data: { id: 'task-1', ...updates },
                      error: null,
                    }),
                  })),
                })),
              })),
            };
          }),
        } as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer tk_live_sunshade_master_key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: 'task-1',
        order_index: 3500.0,
      }),
    });

    const res = await patchItemHandler(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.item.order_index).toBe(3500.0);
    expect(capturedUpdates.order_index).toBe(3500.0);
  });

  it('should accept and persist direct order_index on POST', async () => {
    const fromMock = vi.mocked(supabaseAdmin.from);
    let capturedPayload: any = null;
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        const b: any = {
          eq: vi.fn(() => b),
          single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
        };
        return {
          select: vi.fn(() => b),
        } as any;
      }
      if (table === 'work_items') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: { item_type: 'epic' }, error: null }),
              })),
            })),
          })),
          insert: vi.fn((payload: any) => {
            capturedPayload = payload;
            return {
              select: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({
                  data: { id: 'new-task-1', ...payload },
                  error: null,
                }),
              })),
            };
          }),
        } as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tk_live_sunshade_master_key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        project_id: mockProject.id,
        parent_id: 'epic-1',
        title: 'New Subtask',
        item_type: 'task',
        external_ref_id: 'TASK-99',
        order_index: 2500.0,
      }),
    });

    const res = await createItemHandler(req);
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.item.order_index).toBe(2500.0);
    expect(capturedPayload.order_index).toBe(2500.0);
  });

  it('should return 304 Not Modified when If-Modified-Since is >= MAX(updated_at)', async () => {
    const latestTouchTime = '2026-10-15T02:00:00.000Z';
    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        const queryBuilder: any = {
          select: vi.fn(() => queryBuilder),
          eq: vi.fn(() => queryBuilder),
          order: vi.fn(() => queryBuilder),
          limit: vi.fn(() => queryBuilder),
          single: vi.fn().mockResolvedValue({ data: { updated_at: latestTouchTime }, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: latestTouchTime }, error: null }),
        };
        return queryBuilder as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items?project_slug=portfolio', {
      headers: {
        Authorization: 'Bearer tk_live_sunshade_master_key',
        'If-Modified-Since': new Date(latestTouchTime).toUTCString(),
      },
    });

    const res = await getItemsHandler(req);
    expect(res.status).toBe(304);
    expect(res.headers.get('Last-Modified')).toBe(new Date(latestTouchTime).toUTCString());
    expect(res.headers.get('Cache-Control')).toBe('private, no-cache');
  });

  it('should return delta payload with updated items and deleted_ids when updated_since is provided', async () => {
    const syncTime = '2026-10-15T01:00:00.000Z';
    const deltaRows = [
      {
        id: 'task-1',
        title: 'Updated Task',
        status: 'in_progress',
        updated_at: '2026-10-15T01:30:00.000Z',
        deleted_at: null,
      },
      {
        id: 'task-deleted',
        title: 'Deleted Task',
        status: 'not_started',
        updated_at: '2026-10-15T01:45:00.000Z',
        deleted_at: '2026-10-15T01:45:00.000Z',
      },
    ];

    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        let isTouchQuery = false;
        const queryBuilder: any = {
          select: vi.fn((fields: string) => {
            if (fields === 'updated_at') isTouchQuery = true;
            return queryBuilder;
          }),
          eq: vi.fn(() => queryBuilder),
          gt: vi.fn(() => queryBuilder),
          order: vi.fn(() => {
            if (isTouchQuery) return queryBuilder;
            return Promise.resolve({ data: deltaRows, error: null });
          }),
          limit: vi.fn(() => queryBuilder),
          single: vi.fn().mockResolvedValue({ data: { updated_at: '2026-10-15T01:45:00.000Z' }, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: '2026-10-15T01:45:00.000Z' }, error: null }),
        };
        return queryBuilder as any;
      }
      return {} as any;
    });

    const req = new NextRequest(`http://localhost:3000/api/v1/items?project_slug=portfolio&updated_since=${syncTime}`, {
      headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
    });

    const res = await getItemsHandler(req);
    expect(res.status).toBe(200);

    const json = await res.json();
    expect(json.is_delta).toBe(true);
    expect(json.items).toHaveLength(1);
    expect(json.items[0].id).toBe('task-1');
    expect(json.deleted_ids).toEqual(['task-deleted']);
    expect(json.latest_at).toBe('2026-10-15T01:45:00.000Z');
    expect(res.headers.get('Last-Modified')).toBe(new Date('2026-10-15T01:45:00.000Z').toUTCString());
    expect(res.headers.get('Cache-Control')).toBe('private, no-cache');
  });

  it('should exclude cold completed items older than 14 days unless include_cold_archive=true', async () => {
    const recentDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(); // 2 days ago
    const coldDate = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString(); // 20 days ago

    const itemsWithCold = [
      {
        id: 'task-active',
        status: 'in_progress',
        updated_at: coldDate,
        deleted_at: null,
      },
      {
        id: 'task-recent-done',
        status: 'complete',
        updated_at: recentDate,
        deleted_at: null,
      },
      {
        id: 'task-cold-done',
        status: 'complete',
        updated_at: coldDate,
        deleted_at: null,
      },
    ];

    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        let isTouchQuery = false;
        const queryBuilder: any = {
          select: vi.fn((fields: string) => {
            if (fields === 'updated_at') isTouchQuery = true;
            return queryBuilder;
          }),
          eq: vi.fn(() => queryBuilder),
          is: vi.fn(() => queryBuilder),
          order: vi.fn(() => {
            if (isTouchQuery) return queryBuilder;
            return Promise.resolve({ data: itemsWithCold, error: null });
          }),
          limit: vi.fn(() => queryBuilder),
          single: vi.fn().mockResolvedValue({ data: { updated_at: recentDate }, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: recentDate }, error: null }),
        };
        return queryBuilder as any;
      }
      return {} as any;
    });

    // 1. Without include_cold_archive: task-cold-done is filtered out
    const reqDefault = new NextRequest('http://localhost:3000/api/v1/items?project_slug=portfolio', {
      headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
    });
    const resDefault = await getItemsHandler(reqDefault);
    expect(resDefault.status).toBe(200);
    const jsonDefault = await resDefault.json();
    expect(jsonDefault.items).toHaveLength(2);
    expect(jsonDefault.items.map((i: any) => i.id)).toEqual(['task-active', 'task-recent-done']);
    expect(jsonDefault.cold_count).toBe(1);

    // 2. With include_cold_archive=true: all items returned including cold task
    const reqCold = new NextRequest('http://localhost:3000/api/v1/items?project_slug=portfolio&include_cold_archive=true', {
      headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
    });
    const resCold = await getItemsHandler(reqCold);
    expect(resCold.status).toBe(200);
    const jsonCold = await resCold.json();
    expect(jsonCold.items).toHaveLength(3);
    expect(jsonCold.cold_count).toBe(0);
  });

  it('should invalidate cache (return 200 instead of 304) when project schema is updated after item touch', async () => {
    const itemTouchTime = '2026-10-15T01:00:00.000Z';
    const projectSchemaTouchTime = '2026-10-15T02:00:00.000Z';
    const clientCachedTime = '2026-10-15T01:30:00.000Z'; // between item touch and schema touch

    const projectWithNewerTouch = {
      ...mockProject,
      updated_at: projectSchemaTouchTime,
    };

    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: projectWithNewerTouch, error: null }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        let isTouchQuery = false;
        const queryBuilder: any = {
          select: vi.fn((fields: string) => {
            if (fields === 'updated_at') isTouchQuery = true;
            return queryBuilder;
          }),
          eq: vi.fn(() => queryBuilder),
          is: vi.fn(() => queryBuilder),
          order: vi.fn(() => {
            if (isTouchQuery) return queryBuilder;
            return Promise.resolve({ data: sampleItems, error: null });
          }),
          limit: vi.fn(() => queryBuilder),
          single: vi.fn().mockResolvedValue({ data: { updated_at: itemTouchTime }, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: itemTouchTime }, error: null }),
        };
        return queryBuilder as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items?project_slug=portfolio', {
      headers: {
        Authorization: 'Bearer tk_live_sunshade_master_key',
        'If-Modified-Since': new Date(clientCachedTime).toUTCString(),
      },
    });

    const res = await getItemsHandler(req);
    // Since project.updated_at (02:00) > clientCachedTime (01:30), response must NOT be 304
    expect(res.status).toBe(200);
  });

  it('should retain older completed items in main list if associated with an active sprint by name', async () => {
    const coldDate = new Date(Date.now() - 25 * 24 * 60 * 60 * 1000).toISOString(); // 25 days ago
    const projectWithActiveSprint = {
      ...mockProject,
      settings: {
        ...mockProject.settings,
        sprint_settings: {
          sprints: [
            { id: 'sprint-uuid-1', name: 'Sprint Oct 2026', status: 'active', is_active: true },
          ],
        },
      },
    };

    const items = [
      {
        id: 'task-active-sprint-cold',
        status: 'complete',
        updated_at: coldDate,
        deleted_at: null,
        metadata: { sprint: 'Sprint Oct 2026' }, // Matches by sprint NAME
      },
      {
        id: 'task-cold-regular',
        status: 'complete',
        updated_at: coldDate,
        deleted_at: null,
        metadata: { sprint: 'Sprint Sep 2026' }, // Inactive sprint
      },
    ];

    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: projectWithActiveSprint, error: null }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        let isTouchQuery = false;
        const queryBuilder: any = {
          select: vi.fn((fields: string) => {
            if (fields === 'updated_at') isTouchQuery = true;
            return queryBuilder;
          }),
          eq: vi.fn(() => queryBuilder),
          is: vi.fn(() => queryBuilder),
          order: vi.fn(() => {
            if (isTouchQuery) return queryBuilder;
            return Promise.resolve({ data: items, error: null });
          }),
          limit: vi.fn(() => queryBuilder),
          single: vi.fn().mockResolvedValue({ data: { updated_at: coldDate }, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: coldDate }, error: null }),
        };
        return queryBuilder as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items?project_slug=portfolio', {
      headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
    });

    const res = await getItemsHandler(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    // task-active-sprint-cold is kept because it belongs to active sprint 'Sprint Oct 2026'
    expect(json.items).toHaveLength(1);
    expect(json.items[0].id).toBe('task-active-sprint-cold');
    expect(json.cold_count).toBe(1); // task-cold-regular was partitioned
  });

  it('should auto-chunk and paginate queries with >1000 items using .range()', async () => {
    // Generate 1250 mock work items
    const largeItemList = Array.from({ length: 1250 }, (_, i) => ({
      id: `task-chunk-${i}`,
      tenant_id: mockTenant.id,
      project_id: mockProject.id,
      title: `Task #${i}`,
      status: 'in_progress',
      order_index: i * 10,
      metadata: {},
      updated_at: new Date().toISOString(),
      deleted_at: null,
    }));

    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        let isTouchQuery = false;
        const queryBuilder: any = {
          select: vi.fn((fields: string) => {
            if (fields === 'updated_at') isTouchQuery = true;
            return queryBuilder;
          }),
          eq: vi.fn(() => queryBuilder),
          is: vi.fn(() => queryBuilder),
          order: vi.fn(() => queryBuilder),
          limit: vi.fn(() => queryBuilder),
          single: vi.fn().mockResolvedValue({ data: { updated_at: new Date().toISOString() }, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: new Date().toISOString() }, error: null }),
          range: vi.fn((from: number, to: number) => {
            const slice = largeItemList.slice(from, to + 1);
            return Promise.resolve({ data: slice, error: null });
          }),
        };
        return queryBuilder as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items?project_slug=portfolio', {
      headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
    });

    const res = await getItemsHandler(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.count).toBe(1250);
    expect(json.items).toHaveLength(1250);
    expect(json.items[0].id).toBe('task-chunk-0');
    expect(json.items[1249].id).toBe('task-chunk-1249');
  });

  it('should filter items by sprint_id and return all sprint items without cold exclusion', async () => {
    const sprintDate = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString(); // 60 days ago
    const items = [
      {
        id: 'task-target-sprint-done',
        status: 'complete',
        updated_at: sprintDate,
        deleted_at: null,
        metadata: { sprint_id: 'sprint-q3' },
      },
      {
        id: 'task-other-sprint',
        status: 'complete',
        updated_at: sprintDate,
        deleted_at: null,
        metadata: { sprint_id: 'sprint-q2' },
      },
    ];

    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        let isTouchQuery = false;
        const queryBuilder: any = {
          select: vi.fn((fields: string) => {
            if (fields === 'updated_at') isTouchQuery = true;
            return queryBuilder;
          }),
          eq: vi.fn(() => queryBuilder),
          is: vi.fn(() => queryBuilder),
          order: vi.fn(() => {
            if (isTouchQuery) return queryBuilder;
            return Promise.resolve({ data: items, error: null });
          }),
          limit: vi.fn(() => queryBuilder),
          single: vi.fn().mockResolvedValue({ data: { updated_at: sprintDate }, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: sprintDate }, error: null }),
        };
        return queryBuilder as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items?project_slug=portfolio&sprint_id=sprint-q3', {
      headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
    });

    const res = await getItemsHandler(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.items).toHaveLength(1);
    expect(json.items[0].id).toBe('task-target-sprint-done');
    expect(json.cold_count).toBe(0);
  });

  it('should resolve name-only sprint items when queried by sprint UUID', async () => {
    const sprintDate = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    const sprintUuid = '123e4567-e89b-12d3-a456-426614174000';
    const items = [
      {
        id: 'task-named-sprint',
        status: 'complete',
        updated_at: sprintDate,
        deleted_at: null,
        metadata: { sprint: 'Sprint 2026-Q3' },
      },
      {
        id: 'task-other-sprint',
        status: 'complete',
        updated_at: sprintDate,
        deleted_at: null,
        metadata: { sprint: 'Sprint 2026-Q2' },
      },
    ];

    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: mockProject, error: null }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'sprints') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              or: vi.fn().mockResolvedValue({
                data: [{ id: sprintUuid, name: 'Sprint 2026-Q3' }],
                error: null,
              }),
              eq: vi.fn(() => ({
                or: vi.fn().mockResolvedValue({
                  data: [{ id: sprintUuid, name: 'Sprint 2026-Q3' }],
                  error: null,
                }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        let isTouchQuery = false;
        const queryBuilder: any = {
          select: vi.fn((fields: string) => {
            if (fields === 'updated_at') isTouchQuery = true;
            return queryBuilder;
          }),
          eq: vi.fn(() => queryBuilder),
          is: vi.fn(() => queryBuilder),
          order: vi.fn(() => {
            if (isTouchQuery) return queryBuilder;
            return Promise.resolve({ data: items, error: null });
          }),
          limit: vi.fn(() => queryBuilder),
          single: vi.fn().mockResolvedValue({ data: { updated_at: sprintDate }, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: sprintDate }, error: null }),
        };
        return queryBuilder as any;
      }
      return {} as any;
    });

    const req = new NextRequest(`http://localhost:3000/api/v1/items?project_slug=portfolio&sprint_id=${sprintUuid}`, {
      headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
    });

    const res = await getItemsHandler(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.items).toHaveLength(1);
    expect(json.items[0].id).toBe('task-named-sprint');
    expect(json.cold_count).toBe(0);
  });

  it('should cold partition items with custom completed status from closed sprints', async () => {
    const oldDate = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString(); // 120 days ago
    const customProject = {
      ...mockProject,
      settings: {
        ...mockProject.settings,
        statuses: [
          { id: 'todo', label: 'To Do', is_completed: false },
          { id: 'done', label: 'Done', is_completed: true },
        ],
      },
    };

    const items = [
      {
        id: 'task-done-old',
        status: 'done',
        updated_at: oldDate,
        deleted_at: null,
        metadata: { sprint: 'Closed Sprint' },
      },
      {
        id: 'task-active',
        status: 'todo',
        updated_at: oldDate,
        deleted_at: null,
        metadata: { sprint: 'Closed Sprint' },
      },
    ];

    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: customProject, error: null }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'sprints') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              or: vi.fn().mockResolvedValue({ data: [], error: null }),
              eq: vi.fn(() => ({
                or: vi.fn().mockResolvedValue({ data: [], error: null }),
              })),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        let isTouchQuery = false;
        const queryBuilder: any = {
          select: vi.fn((fields: string) => {
            if (fields === 'updated_at') isTouchQuery = true;
            return queryBuilder;
          }),
          eq: vi.fn(() => queryBuilder),
          is: vi.fn(() => queryBuilder),
          order: vi.fn(() => {
            if (isTouchQuery) return queryBuilder;
            return Promise.resolve({ data: items, error: null });
          }),
          limit: vi.fn(() => queryBuilder),
          single: vi.fn().mockResolvedValue({ data: { updated_at: oldDate }, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: oldDate }, error: null }),
        };
        return queryBuilder as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items?project_slug=portfolio', {
      headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
    });

    const res = await getItemsHandler(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    // Incomplete item remains, custom completed item 'done' from closed sprint is cold-partitioned
    expect(json.items).toHaveLength(1);
    expect(json.items[0].id).toBe('task-active');
    expect(json.cold_count).toBe(1);
  });

  it('should filter items by sprint_id in portfolio mode without returning entire archive', async () => {
    const sprintDate = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    const items = [
      {
        id: 'portfolio-task-target',
        status: 'complete',
        updated_at: sprintDate,
        deleted_at: null,
        metadata: { sprint_id: 'sprint-q3' },
      },
      {
        id: 'portfolio-task-other',
        status: 'complete',
        updated_at: sprintDate,
        deleted_at: null,
        metadata: { sprint_id: 'sprint-q2' },
      },
    ];

    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              order: vi.fn().mockResolvedValue({ data: [mockProject], error: null }),
              limit: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: sprintDate } }),
              }),
            })),
          })),
        } as any;
      }
      if (table === 'sprints') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              or: vi.fn().mockResolvedValue({ data: [{ id: 'sprint-q3', name: 'Q3' }], error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        let isTouchQuery = false;
        const queryBuilder: any = {
          select: vi.fn((fields: string) => {
            if (fields === 'updated_at') isTouchQuery = true;
            return queryBuilder;
          }),
          eq: vi.fn(() => queryBuilder),
          is: vi.fn(() => queryBuilder),
          order: vi.fn(() => {
            if (isTouchQuery) return queryBuilder;
            return Promise.resolve({ data: items, error: null });
          }),
          limit: vi.fn(() => queryBuilder),
          single: vi.fn().mockResolvedValue({ data: { updated_at: sprintDate }, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: sprintDate }, error: null }),
        };
        return queryBuilder as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items?all_projects=true&sprint_id=sprint-q3&include_cold_archive=true', {
      headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
    });

    const res = await getItemsHandler(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.items).toHaveLength(1);
    expect(json.items[0].id).toBe('portfolio-task-target');
  });

  it('reconciles direct sprint_id into metadata and recovers without sprint_id on schema cache error during PATCH', async () => {
    const existingItem = {
      id: 'task-direct-sprint',
      tenant_id: mockTenant.id,
      project_id: mockProject.id,
      item_type: 'task',
      status: 'not_started',
      title: 'Direct Sprint Task',
      order_index: 1000,
      metadata: { sprint: 'Old Sprint', sprint_id: 'old-sprint-id' },
    };

    const mockProjectWithSprints = {
      ...mockProject,
      settings: {
        ...mockProject.settings,
        sprint_settings: {
          sprints: [
            { id: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', name: 'Sprint New (Planned)', status: 'planned', is_active: false },
          ],
        },
      },
    };

    const attemptedUpdates: any[] = [];
    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        const b: any = { eq: vi.fn(() => b), single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }) };
        return { select: vi.fn(() => b) } as any;
      }
      if (table === 'projects') {
        const b: any = {
          eq: vi.fn(() => b),
          single: vi.fn().mockResolvedValue({ data: mockProjectWithSprints, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: mockProjectWithSprints, error: null }),
        };
        return { select: vi.fn(() => b) } as any;
      }
      if (table === 'work_items') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({ data: existingItem, error: null }),
              }),
            }),
          }),
          update: vi.fn().mockImplementation((fields: any) => {
            attemptedUpdates.push(fields);
            if ('sprint_id' in fields) {
              return {
                eq: vi.fn().mockReturnThis(),
                select: vi.fn().mockReturnValue({
                  single: vi.fn().mockResolvedValue({
                    data: null,
                    error: { message: "Could not find the 'sprint_id' column of 'work_items' in the schema cache" },
                  }),
                }),
              };
            }
            return {
              eq: vi.fn().mockReturnThis(),
              select: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { ...existingItem, ...fields },
                  error: null,
                }),
              }),
            };
          }),
        } as any;
      }
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/items', {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer tk_live_sunshade_master_key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: 'task-direct-sprint',
        sprint_id: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
      }),
    });

    const res = await patchItemHandler(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    // Verified 2 attempts: first with sprint_id, second with metadata only
    expect(attemptedUpdates.length).toBe(2);
    expect(attemptedUpdates[0].sprint_id).toBe('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11');
    expect(attemptedUpdates[1].sprint_id).toBeUndefined();
    expect(attemptedUpdates[1].metadata.sprint).toBe('Sprint New (Planned)');
    expect(attemptedUpdates[1].metadata.sprint_id).toBe('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11');
    expect(json.item.metadata.sprint).toBe('Sprint New (Planned)');
  });

  it('loads all sibling projects records for shared historical sprint (e.g. Sprint 2026-Q3) by UUID or name in portfolio mode', async () => {
    const oldDate = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const q3ProjAUuid = '11111111-1111-4111-8111-111111111111';
    const q3ProjBUuid = '22222222-2222-4222-8222-222222222222';
    const q3ProjCUuid = '33333333-3333-4333-8333-333333333333';

    const items = [
      {
        id: 'task-q3-proj-a',
        project_id: 'proj-a',
        sprint_id: q3ProjAUuid, // top-level sprint_id only
        status: 'complete',
        updated_at: oldDate,
        deleted_at: null,
        metadata: {},
      },
      {
        id: 'task-q3-proj-b',
        project_id: 'proj-b',
        status: 'complete',
        updated_at: oldDate,
        deleted_at: null,
        metadata: { sprint_id: q3ProjBUuid },
      },
      {
        id: 'task-q3-proj-c',
        project_id: 'proj-c',
        status: 'complete',
        updated_at: oldDate,
        deleted_at: null,
        metadata: { sprint_id: q3ProjCUuid },
      },
      {
        id: 'task-q2-other',
        project_id: 'proj-a',
        status: 'complete',
        updated_at: oldDate,
        deleted_at: null,
        metadata: { sprint: 'Sprint 2026-Q2' },
      },
    ];

    const sprintProjects = [
      { id: 'proj-a', settings: { statuses: [{ id: 'complete', is_completed: true }] } },
      { id: 'proj-b', settings: { statuses: [{ id: 'complete', is_completed: true }] } },
      {
        id: 'proj-c',
        settings: {
          statuses: [{ id: 'complete', is_completed: true }],
          sprint_settings: {
            sprints: [{ id: q3ProjCUuid, name: 'Sprint 2026-Q3', status: 'completed' }],
          },
        },
      },
    ];

    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              is: vi.fn().mockResolvedValue({ data: sprintProjects, error: null }),
              order: vi.fn().mockResolvedValue({ data: sprintProjects, error: null }),
              limit: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: oldDate } }),
              }),
            })),
          })),
        } as any;
      }
      if (table === 'sprints') {
        const allDbSprints = [
          { id: q3ProjAUuid, name: 'Sprint 2026-Q3' },
          { id: q3ProjBUuid, name: 'Sprint 2026-Q3' },
        ];
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              or: vi.fn().mockImplementation((expr: string) => {
                // Must NEVER generate id.eq."Sprint 2026-Q3" on non-UUID queries
                expect(expr).not.toContain('id.eq."Sprint 2026-Q3"');
                return Promise.resolve({
                  data: allDbSprints.filter((s) => expr.includes(s.id) || expr.includes(s.name)),
                  error: null,
                });
              }),
              eq: vi.fn((col: string, val: string) => {
                if (col === 'name') {
                  return Promise.resolve({
                    data: allDbSprints.filter((s) => s.name === val),
                    error: null,
                  });
                }
                return Promise.resolve({ data: [], error: null });
              }),
            })),
          })),
        } as any;
      }
      if (table === 'work_items') {
        let isTouchQuery = false;
        const queryBuilder: any = {
          select: vi.fn((fields: string) => {
            if (fields === 'updated_at') isTouchQuery = true;
            return queryBuilder;
          }),
          eq: vi.fn(() => queryBuilder),
          is: vi.fn(() => queryBuilder),
          order: vi.fn(() => {
            if (isTouchQuery) return queryBuilder;
            return Promise.resolve({ data: items, error: null });
          }),
          limit: vi.fn(() => queryBuilder),
          single: vi.fn().mockResolvedValue({ data: { updated_at: oldDate }, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: oldDate }, error: null }),
        };
        return queryBuilder as any;
      }
      return {} as any;
    });

    // 1. Querying by Project A's sprint UUID still returns items from Project A, B, and C
    const uuidReq = new NextRequest(
      `http://localhost:3000/api/v1/items?all_projects=true&sprint_id=${q3ProjAUuid}&include_cold_archive=true`,
      { headers: { Authorization: 'Bearer tk_live_sunshade_master_key' } }
    );
    const uuidRes = await getItemsHandler(uuidReq);
    expect(uuidRes.status).toBe(200);
    const uuidJson = await uuidRes.json();
    expect(uuidJson.items.map((i: any) => i.id)).toEqual([
      'task-q3-proj-a',
      'task-q3-proj-b',
      'task-q3-proj-c',
    ]);

    // 2. Querying by sprint name ("Sprint 2026-Q3") also returns all 3 without UUID syntax error
    const nameReq = new NextRequest(
      `http://localhost:3000/api/v1/items?all_projects=true&sprint_id=${encodeURIComponent('Sprint 2026-Q3')}&include_cold_archive=true`,
      { headers: { Authorization: 'Bearer tk_live_sunshade_master_key' } }
    );
    const nameRes = await getItemsHandler(nameReq);
    expect(nameRes.status).toBe(200);
    const nameJson = await nameRes.json();
    expect(nameJson.items.map((i: any) => i.id)).toEqual([
      'task-q3-proj-a',
      'task-q3-proj-b',
      'task-q3-proj-c',
    ]);
  });

  it('BUG-TRK-COLD-STORAGE-FUTURE-SPRINT-BOUNDARY: keeps completed items in planned/unplanned sprints out of cold storage while still partitioning completed sprints and preserving 14-day cutoff', async () => {
    const oldDate = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString();
    const plannedSprintUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const completedSprintUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    const projectWithFutureSprint = {
      ...mockProject,
      settings: {
        ...mockProject.settings,
        sprint_settings: {
          sprints: [
            { id: 's-settings-planned', name: 'Sprint 2027-Q2', status: 'planned' },
            { id: completedSprintUuid, name: 'Sprint 2026-Q2', status: 'completed' },
          ],
        },
      },
    };

    const items = [
      {
        id: 'task-planned-rel-done',
        project_id: mockProject.id,
        status: 'complete',
        updated_at: oldDate,
        deleted_at: null,
        sprint_id: plannedSprintUuid,
        metadata: { sprint: 'Sprint 2027-Q1', sprint_id: plannedSprintUuid },
      },
      {
        id: 'task-planned-settings-done',
        project_id: mockProject.id,
        status: 'complete',
        updated_at: oldDate,
        deleted_at: null,
        metadata: { sprint: 'Sprint 2027-Q2' },
      },
      {
        id: 'task-completed-sprint-done',
        project_id: mockProject.id,
        status: 'complete',
        updated_at: oldDate,
        deleted_at: null,
        sprint_id: completedSprintUuid,
        metadata: { sprint: 'Sprint 2026-Q2', sprint_id: completedSprintUuid },
      },
      {
        id: 'task-unassigned-old-done',
        project_id: mockProject.id,
        status: 'complete',
        updated_at: oldDate,
        deleted_at: null,
        metadata: {},
      },
    ];

    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          is: vi.fn(() => Promise.resolve({ data: [projectWithFutureSprint], error: null })),
          single: vi.fn().mockResolvedValue({ data: projectWithFutureSprint, error: null }),
        };
        return qb as any;
      }
      if (table === 'sprints') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          or: vi.fn((expr: string) => {
            expect(expr.includes('project_id.is.null') || expr.includes('status.eq.completed')).toBe(true);
            return Promise.resolve({
              data: [
                {
                  id: plannedSprintUuid,
                  name: 'Sprint 2027-Q1',
                  project_id: mockProject.id,
                  status: 'planned',
                  is_active: false,
                  created_at: oldDate,
                },
                {
                  id: completedSprintUuid,
                  name: 'Sprint 2026-Q2',
                  project_id: mockProject.id,
                  status: 'completed',
                  is_active: true, // Stale flag must not override completed status
                  created_at: oldDate,
                },
              ],
              error: null,
            });
          }),
        };
        return qb as any;
      }
      if (table === 'work_items') {
        let isTouchQuery = false;
        const queryBuilder: any = {
          select: vi.fn((fields: string) => {
            if (fields === 'updated_at') isTouchQuery = true;
            return queryBuilder;
          }),
          eq: vi.fn(() => queryBuilder),
          is: vi.fn(() => queryBuilder),
          order: vi.fn(() => {
            if (isTouchQuery) return queryBuilder;
            return Promise.resolve({ data: items, error: null });
          }),
          limit: vi.fn(() => queryBuilder),
          single: vi.fn().mockResolvedValue({ data: { updated_at: oldDate }, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: oldDate }, error: null }),
        };
        return queryBuilder as any;
      }
      return {} as any;
    });

    // Single-project mode
    const projReq = new NextRequest('http://localhost:3000/api/v1/items?project_slug=portfolio', {
      headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
    });
    const projRes = await getItemsHandler(projReq);
    expect(projRes.status).toBe(200);
    const projJson = await projRes.json();
    expect(projJson.items.map((i: any) => i.id)).toEqual([
      'task-planned-rel-done',
      'task-planned-settings-done',
    ]);
    expect(projJson.cold_count).toBe(2);

    // Portfolio mode
    const allReq = new NextRequest('http://localhost:3000/api/v1/items?all_projects=true', {
      headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
    });
    const allRes = await getItemsHandler(allReq);
    expect(allRes.status).toBe(200);
    const allJson = await allRes.json();
    expect(allJson.items.map((i: any) => i.id)).toEqual([
      'task-planned-rel-done',
      'task-planned-settings-done',
    ]);
    expect(allJson.cold_count).toBe(2);
  });

  it('PR-209 BUG_0003/0004/0005: retains workspace planned sprints, overrides stale settings with closed relational sprints, and separates cold_backlog_count', async () => {
    const oldDate = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString();
    const wsPlannedId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const closedRelId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

    const projWithStaleSettings = {
      ...mockProject,
      settings: {
        ...mockProject.settings,
        sprint_settings: {
          sprints: [
            // Stale copy says 'planned', relational row below says 'completed'
            { id: closedRelId, name: 'Sprint Closed In DB', status: 'planned' },
          ],
        },
      },
    };

    const items = [
      {
        id: 'task-ws-planned-done',
        project_id: mockProject.id,
        status: 'complete',
        updated_at: oldDate,
        deleted_at: null,
        sprint_id: wsPlannedId,
        metadata: { sprint: 'April Planning', sprint_id: wsPlannedId },
      },
      {
        id: 'task-ws-planned-name-only',
        project_id: mockProject.id,
        status: 'complete',
        updated_at: oldDate,
        deleted_at: null,
        metadata: { sprint: 'April Planning' },
      },
      {
        id: 'task-stale-settings-closed',
        project_id: mockProject.id,
        status: 'complete',
        updated_at: oldDate,
        deleted_at: null,
        sprint_id: closedRelId,
        metadata: { sprint: 'Sprint Closed In DB', sprint_id: closedRelId },
      },
      {
        id: 'task-stale-settings-name-only',
        project_id: mockProject.id,
        status: 'complete',
        updated_at: oldDate,
        deleted_at: null,
        metadata: { sprint: 'Sprint Closed In DB' },
      },
      {
        id: 'task-cold-backlog-done',
        project_id: mockProject.id,
        status: 'complete',
        updated_at: oldDate,
        deleted_at: null,
        metadata: {},
      },
    ];

    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          is: vi.fn(() => Promise.resolve({ data: [projWithStaleSettings], error: null })),
          single: vi.fn().mockResolvedValue({ data: projWithStaleSettings, error: null }),
        };
        return qb as any;
      }
      if (table === 'sprints') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          or: vi.fn().mockResolvedValue({
            data: [
              {
                id: wsPlannedId,
                name: 'April Planning',
                project_id: null,
                status: 'planned',
                is_active: false,
                created_at: oldDate,
              },
              {
                id: closedRelId,
                name: 'Sprint Closed In DB',
                project_id: mockProject.id,
                status: 'completed',
                is_active: false,
                created_at: oldDate,
              },
            ],
            error: null,
          }),
        };
        return qb as any;
      }
      if (table === 'work_items') {
        let isTouchQuery = false;
        const queryBuilder: any = {
          select: vi.fn((fields: string) => {
            if (fields === 'updated_at') isTouchQuery = true;
            return queryBuilder;
          }),
          eq: vi.fn(() => queryBuilder),
          is: vi.fn(() => queryBuilder),
          order: vi.fn(() => {
            if (isTouchQuery) return queryBuilder;
            return Promise.resolve({ data: items, error: null });
          }),
          limit: vi.fn(() => queryBuilder),
          single: vi.fn().mockResolvedValue({ data: { updated_at: oldDate }, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: oldDate }, error: null }),
        };
        return queryBuilder as any;
      }
      return {} as any;
    });

    // Single-project mode
    const projRes = await getItemsHandler(
      new NextRequest('http://localhost:3000/api/v1/items?project_slug=portfolio', {
        headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
      })
    );
    expect(projRes.status).toBe(200);
    const projJson = await projRes.json();
    expect(projJson.items.map((i: any) => i.id)).toEqual([
      'task-ws-planned-done',
      'task-ws-planned-name-only',
    ]);
    expect(projJson.cold_count).toBe(3);
    expect(projJson.cold_backlog_count).toBe(1);

    // Portfolio mode
    const allRes = await getItemsHandler(
      new NextRequest('http://localhost:3000/api/v1/items?all_projects=true', {
        headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
      })
    );
    expect(allRes.status).toBe(200);
    const allJson = await allRes.json();
    expect(allJson.items.map((i: any) => i.id)).toEqual([
      'task-ws-planned-done',
      'task-ws-planned-name-only',
    ]);
    expect(allJson.cold_count).toBe(3);
    expect(allJson.cold_backlog_count).toBe(1);
  });

  it('PR-210 BUG_0002: retains legacy completed items whose metadata.sprint stores a sprint ID differing from its name', async () => {
    const oldDate = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString();
    const closedRelId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const projWithLegacyId = {
      ...mockProject,
      settings: {
        ...mockProject.settings,
        sprint_settings: {
          sprints: [
            { id: 'q3-legacy', name: 'Sprint Q3', status: 'active' },
            { id: closedRelId, name: 'Closed Legacy', status: 'planned' }, // stale
          ],
        },
      },
    };

    const items = [
      {
        id: 'task-legacy-active-id',
        project_id: mockProject.id,
        status: 'complete',
        updated_at: oldDate,
        deleted_at: null,
        metadata: { sprint: 'q3-legacy' }, // ID stored in metadata.sprint only
      },
      {
        id: 'task-legacy-closed-id',
        project_id: mockProject.id,
        status: 'complete',
        updated_at: oldDate,
        deleted_at: null,
        metadata: { sprint: closedRelId }, // relational row overrides stale settings
      },
    ];

    const fromMock = vi.mocked(supabaseAdmin.from);
    fromMock.mockImplementation((table: string) => {
      if (table === 'tenants') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({ data: mockTenant, error: null }),
            })),
          })),
        } as any;
      }
      if (table === 'projects') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          is: vi.fn(() => Promise.resolve({ data: [projWithLegacyId], error: null })),
          single: vi.fn().mockResolvedValue({ data: projWithLegacyId, error: null }),
        };
        return qb as any;
      }
      if (table === 'sprints') {
        const qb: any = {
          select: vi.fn(() => qb),
          eq: vi.fn(() => qb),
          or: vi.fn().mockResolvedValue({
            data: [
              {
                id: closedRelId,
                name: 'Closed Legacy',
                project_id: mockProject.id,
                status: 'completed',
                is_active: false,
                created_at: oldDate,
              },
            ],
            error: null,
          }),
        };
        return qb as any;
      }
      if (table === 'work_items') {
        let isTouchQuery = false;
        const queryBuilder: any = {
          select: vi.fn((fields: string) => {
            if (fields === 'updated_at') isTouchQuery = true;
            return queryBuilder;
          }),
          eq: vi.fn(() => queryBuilder),
          is: vi.fn(() => queryBuilder),
          order: vi.fn(() => {
            if (isTouchQuery) return queryBuilder;
            return Promise.resolve({ data: items, error: null });
          }),
          limit: vi.fn(() => queryBuilder),
          single: vi.fn().mockResolvedValue({ data: { updated_at: oldDate }, error: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: { updated_at: oldDate }, error: null }),
        };
        return queryBuilder as any;
      }
      return {} as any;
    });

    // Single-project mode
    const projRes = await getItemsHandler(
      new NextRequest('http://localhost:3000/api/v1/items?project_slug=portfolio', {
        headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
      })
    );
    expect(projRes.status).toBe(200);
    const projJson = await projRes.json();
    expect(projJson.items.map((i: any) => i.id)).toEqual(['task-legacy-active-id']);
    expect(projJson.cold_count).toBe(1);

    // Portfolio mode
    const allRes = await getItemsHandler(
      new NextRequest('http://localhost:3000/api/v1/items?all_projects=true', {
        headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
      })
    );
    expect(allRes.status).toBe(200);
    const allJson = await allRes.json();
    expect(allJson.items.map((i: any) => i.id)).toEqual(['task-legacy-active-id']);
    expect(allJson.cold_count).toBe(1);
  });
});
