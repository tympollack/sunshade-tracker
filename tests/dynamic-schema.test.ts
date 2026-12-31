import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { GET as getSettingsHandler, PUT as putSettingsHandler } from '@/app/api/v1/projects/[projectId]/settings/route';
import { supabaseAdmin } from '@/lib/db';
import {
  validateProjectSettings,
  DEFAULT_SERVICE_TIER,
  SERVICE_TIER_DEFAULT_SLA_HOURS,
  isValidServiceTier,
  parseServiceTier,
  resolveServiceTier,
  resolveSupportSlaHours,
  applyServiceTierDefaults,
} from '@/lib/dynamic-schema';
import type { AutomationRule, ProjectSettings } from '@/types/tracker';

vi.mock('@/lib/db', () => {
  return {
    supabaseAdmin: {
      from: vi.fn(),
    },
  };
});

describe('Dynamic Schema Settings Endpoint (/api/v1/projects/[projectId]/settings)', () => {
  const mockTenant = { id: '00000000-0000-0000-0000-000000000000', slug: 'sunshade' };
  const mockProject = {
    id: 'proj-123',
    tenant_id: mockTenant.id,
    slug: 'portfolio',
    name: 'Portfolio Project',
    settings: {
      schema_version: '1.0',
      hierarchy: [
        { type: 'project', label: 'Project', level: 1, allowed_parents: [] },
        { type: 'epic', label: 'Epic', level: 2, allowed_parents: ['project'] },
        { type: 'story', label: 'Story', level: 3, allowed_parents: ['epic'] },
        { type: 'task', label: 'Task', level: 4, allowed_parents: ['story', 'epic'] },
      ],
      statuses: [
        { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
      ],
      custom_fields: ['priority', 'complexity', 'timeline'],
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should export project settings JSON schema', async () => {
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
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/projects/portfolio/settings', {
      headers: { Authorization: 'Bearer tk_live_sunshade_master_key' },
    });

    const res = await getSettingsHandler(req, {
      params: Promise.resolve({ projectId: 'portfolio' }),
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.project_slug).toBe('portfolio');
    expect(json.settings.schema_version).toBe('1.0');
    expect(json.settings.hierarchy).toHaveLength(4);
    expect(json.settings.statuses).toHaveLength(2);
  });

  it('should reject invalid schema update payload lacking required arrays', async () => {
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
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/projects/portfolio/settings', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer tk_live_sunshade_master_key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ settings: { invalid_key: true } }),
    });

    const res = await putSettingsHandler(req, {
      params: Promise.resolve({ projectId: 'portfolio' }),
    });

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain('Invalid settings payload');
  });

  it('should update settings successfully when payload is valid with automations and templates', async () => {
    const validSettings = {
      ...mockProject.settings,
      automations: [
        {
          trigger: { type: 'item_created' },
          actions: [{ type: 'apply_template', target: 'tmpl-welcome' }],
        },
      ],
      templates: [
        {
          id: 'tmpl-welcome',
          actions: [{ type: 'set_status', target: 'not_started' }],
        },
      ],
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
          update: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                select: vi.fn(() => ({
                  single: vi.fn().mockResolvedValue({
                    data: { ...mockProject, settings: validSettings },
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

    const req = new NextRequest('http://localhost:3000/api/v1/projects/portfolio/settings', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer tk_live_sunshade_master_key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ settings: validSettings }),
    });

    const res = await putSettingsHandler(req, {
      params: Promise.resolve({ projectId: 'portfolio' }),
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.project.settings.automations).toHaveLength(1);
  });

  it('should reject settings update with 422 if automation trigger is malformed', async () => {
    const invalidSettings = {
      ...mockProject.settings,
      automations: [
        {
          // malformed trigger lacking type
          trigger: {},
          actions: [{ type: 'apply_template', target: 'tmpl-1' }],
        },
      ],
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
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/projects/portfolio/settings', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer tk_live_sunshade_master_key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ settings: invalidSettings }),
    });

    const res = await putSettingsHandler(req, {
      params: Promise.resolve({ projectId: 'portfolio' }),
    });

    expect(res.status).toBe(422);
    const json = await res.json();
    expect(json.error).toContain('Unprocessable Entity');
    expect(json.errors).toBeDefined();
    expect(json.errors.some((e: any) => e.path.includes('automations[0].trigger'))).toBe(true);
  });

  it('should reject settings update with 422 if template action target is missing', async () => {
    const invalidSettings = {
      ...mockProject.settings,
      automations: [
        {
          trigger: { type: 'item_created' },
          // Missing target for apply_template action
          actions: [{ type: 'apply_template' }],
        },
      ],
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
      return {} as any;
    });

    const req = new NextRequest('http://localhost:3000/api/v1/projects/portfolio/settings', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer tk_live_sunshade_master_key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ settings: invalidSettings }),
    });

    const res = await putSettingsHandler(req, {
      params: Promise.resolve({ projectId: 'portfolio' }),
    });

    expect(res.status).toBe(422);
    const json = await res.json();
    expect(json.error).toContain('Unprocessable Entity');
    expect(json.errors).toBeDefined();
    expect(json.errors.some((e: any) => e.path.includes('automations[0].actions[0].target'))).toBe(true);
  });

  describe('Runtime Schema Validator (validateProjectSettings)', () => {
    const baseValidSettings: ProjectSettings = {
      schema_version: '1.0',
      hierarchy: [
        { type: 'story', label: 'Story', level: 1, allowed_parents: [] },
        { type: 'task', label: 'Task', level: 2, allowed_parents: ['story'] },
      ],
      statuses: [
        { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
      ],
      custom_fields: ['priority'],
    };

    it('validates compliant automation payloads and item templates', () => {
      const compliantSettings: ProjectSettings = {
        ...baseValidSettings,
        automations: [
          {
            id: 'rule-auto-scaffold',
            name: 'Auto-scaffold subtasks',
            enabled: true,
            trigger: {
              event: 'item_created',
              item_type: 'story',
              'metadata.company_domain': 'acme.com',
            },
            actions: [
              {
                type: 'expand_children_template',
                template_id: 'standard-onboarding-tasks',
              },
              {
                type: 'dispatch_webhook',
                url: 'https://api.acme.com/webhooks/ingest',
                include_parent_context: true,
              },
            ],
          },
        ],
        templates: {
          'standard-onboarding-tasks': [
            {
              title: 'Provision domain {{metadata.company_domain}}',
              item_type: 'task',
              status: 'not_started',
            },
          ],
        },
      };

      expect(validateProjectSettings(compliantSettings)).toBe(true);
    });

    it('rejects malformed action with missing template_id on expand_children_template', () => {
      const invalidSettings = {
        ...baseValidSettings,
        automations: [
          {
            trigger: { event: 'item_created' },
            actions: [
              {
                type: 'expand_children_template',
                // missing template_id
              },
            ],
          },
        ],
      };

      expect(validateProjectSettings(invalidSettings)).toBe(false);
    });

    it('rejects malformed action with missing url on dispatch_webhook', () => {
      const invalidSettings = {
        ...baseValidSettings,
        automations: [
          {
            trigger: { event: 'item_created' },
            actions: [
              {
                type: 'dispatch_webhook',
                // missing url
              },
            ],
          },
        ],
      };

      expect(validateProjectSettings(invalidSettings)).toBe(false);
    });

    it('rejects malformed trigger missing both event and type', () => {
      const invalidSettings = {
        ...baseValidSettings,
        automations: [
          {
            trigger: {
              item_type: 'task',
            },
            actions: [
              {
                type: 'dispatch_webhook',
                url: 'https://example.com',
              },
            ],
          },
        ],
      };

      expect(validateProjectSettings(invalidSettings)).toBe(false);
    });

    it('rejects null or non-object settings', () => {
      expect(validateProjectSettings(null)).toBe(false);
      expect(validateProjectSettings(undefined)).toBe(false);
      expect(validateProjectSettings('not-an-object')).toBe(false);
      expect(validateProjectSettings([1, 2, 3])).toBe(false);
    });
  });

  describe('Service & Support Tier Metadata Validation', () => {
    const baseValidSettings: ProjectSettings = {
      schema_version: '1.0',
      hierarchy: [
        { type: 'story', label: 'Story', level: 1, allowed_parents: [] },
        { type: 'task', label: 'Task', level: 2, allowed_parents: ['story'] },
      ],
      statuses: [
        { id: 'not_started', label: 'Not Started', color: '#94a3b8', order: 1 },
        { id: 'in_progress', label: 'In Progress', color: '#38bdf8', order: 2 },
      ],
      custom_fields: ['priority'],
    };

    it('accepts all valid service tier levels with SLA, onboarding status, and diagnostic metadata', () => {
      const tier1: ProjectSettings = {
        ...baseValidSettings,
        service_tier: 'tier_1_sovereign',
        support_sla_hours: 0,
        onboarding_status: 'active_execution',
      };
      const tier2: ProjectSettings = {
        ...baseValidSettings,
        service_tier: 'tier_2_catalyst',
        support_sla_hours: 48,
        onboarding_status: 'discovery_pending',
        diagnostic_metadata: {
          baseline_employee_count: 25,
          tech_stack: ['Next.js', 'Supabase'],
          primary_friction_domain: 'Deployment velocity',
        },
      };
      const tier3: ProjectSettings = {
        ...baseValidSettings,
        service_tier: 'tier_3_fractional',
        support_sla_hours: 12,
        onboarding_status: 'blueprint_generated',
      };

      expect(validateProjectSettings(tier1)).toBe(true);
      expect(validateProjectSettings(tier2)).toBe(true);
      expect(validateProjectSettings(tier3)).toBe(true);
    });

    it('accepts settings that omit service tier configuration and defaults to tier_1_sovereign', () => {
      expect(validateProjectSettings(baseValidSettings)).toBe(true);
      expect(resolveServiceTier(baseValidSettings)).toBe(DEFAULT_SERVICE_TIER);
      expect(resolveServiceTier(null)).toBe('tier_1_sovereign');
      expect(resolveServiceTier(undefined)).toBe('tier_1_sovereign');
      expect(resolveSupportSlaHours(baseValidSettings)).toBe(0);
      expect(applyServiceTierDefaults(baseValidSettings)).toEqual({
        service_tier: 'tier_1_sovereign',
        support_sla_hours: 0,
        onboarding_status: 'discovery_pending',
      });
    });

    it('resolves default SLA hours for each valid tier when support_sla_hours is omitted', () => {
      expect(resolveSupportSlaHours({ service_tier: 'tier_1_sovereign' })).toBe(
        SERVICE_TIER_DEFAULT_SLA_HOURS.tier_1_sovereign
      );
      expect(resolveSupportSlaHours({ service_tier: 'tier_2_catalyst' })).toBe(48);
      expect(resolveSupportSlaHours({ service_tier: 'tier_3_fractional' })).toBe(12);
      expect(
        resolveSupportSlaHours({ service_tier: 'tier_2_catalyst', support_sla_hours: 24 })
      ).toBe(24);
    });

    it('rejects unknown service tier identifiers in validateProjectSettings and parseServiceTier', () => {
      const invalidSettings = {
        ...baseValidSettings,
        service_tier: 'tier_99_enterprise_gold',
      };

      expect(validateProjectSettings(invalidSettings)).toBe(false);
      expect(isValidServiceTier('tier_99_enterprise_gold')).toBe(false);
      expect(isValidServiceTier('tier_1_sovereign')).toBe(true);
      expect(isValidServiceTier('tier_2_catalyst')).toBe(true);
      expect(isValidServiceTier('tier_3_fractional')).toBe(true);
      expect(parseServiceTier(undefined)).toBe('tier_1_sovereign');
      expect(parseServiceTier(null)).toBe('tier_1_sovereign');
      expect(parseServiceTier('tier_2_catalyst')).toBe('tier_2_catalyst');
      expect(() => parseServiceTier('tier_invalid')).toThrow(/Invalid service_tier/);
      expect(resolveServiceTier({ service_tier: 'tier_invalid' })).toBe('tier_1_sovereign');
    });

    it('rejects negative support_sla_hours and invalid onboarding_status', () => {
      expect(
        validateProjectSettings({
          ...baseValidSettings,
          support_sla_hours: -5,
        })
      ).toBe(false);
      expect(
        validateProjectSettings({
          ...baseValidSettings,
          onboarding_status: 'unknown_phase',
        })
      ).toBe(false);
      expect(
        validateProjectSettings({
          ...baseValidSettings,
          diagnostic_metadata: { baseline_employee_count: -1 },
        })
      ).toBe(false);
    });

    it('rejects PUT /api/v1/projects/[projectId]/settings with 422 for unknown service_tier', async () => {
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
        return {} as any;
      });

      const req = new NextRequest('http://localhost:3000/api/v1/projects/portfolio/settings', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer tk_live_sunshade_master_key',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          settings: {
            ...mockProject.settings,
            service_tier: 'tier_unknown',
          },
        }),
      });

      const res = await putSettingsHandler(req, {
        params: Promise.resolve({ projectId: 'portfolio' }),
      });

      expect(res.status).toBe(422);
      const json = await res.json();
      expect(json.errors.some((e: any) => e.path === 'service_tier')).toBe(true);
    });
  });
});

