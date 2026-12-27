import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NextRequest } from 'next/server';
import {
  sanitizeTenantSecrets,
  isGlobalAssistantEnabled,
  isTenantAssistantEnabled,
  getEnabledAssistantModels,
} from '@/lib/assistant/types';
import { validateIngestItemTaxonomy } from '@/lib/assistant/schemas';
import { buildBoundedHistory, AssistantDrawer } from '@/components/assistant/AssistantDrawer';
import { ProposalDiffCard } from '@/components/assistant/ProposalDiffCard';
import { AssistantWorkspaceSettingsCard } from '@/components/settings/AssistantWorkspaceSettingsCard';
import type { ProposedActionBatch } from '@/lib/assistant/types';

describe('PR #248 security & helper fixes', () => {
  const originalEnv = process.env.GEMINI_ASSISTANT_ENABLED;

  beforeEach(() => {
    vi.restoreAllMocks();
    if (originalEnv === undefined) {
      delete process.env.GEMINI_ASSISTANT_ENABLED;
    } else {
      process.env.GEMINI_ASSISTANT_ENABLED = originalEnv;
    }
  });

  it('strips Gemini API credentials from tenant objects while flagging presence', () => {
    const rawTenant = {
      id: 't1',
      slug: 'acme',
      settings: {
        assistant: {
          enabled: true,
          enabled_models: ['gemini-4-hydrogen'],
          gemini_api_key: 'SECRET_KEY_123',
        },
      },
      metadata: {
        is_public: true,
        gemini_api_key: 'SECRET_META_456',
      },
    };
    const safe = sanitizeTenantSecrets(rawTenant);
    expect((safe.settings.assistant as any).gemini_api_key).toBeUndefined();
    expect((safe.metadata as any).gemini_api_key).toBeUndefined();
    expect((safe.metadata as Record<string, any>).has_gemini_api_key).toBe(true);
    expect(safe.settings.assistant.enabled_models).toEqual(['gemini-4-hydrogen']);
  });

  it('evaluates global and tenant feature kill switches', () => {
    delete process.env.GEMINI_ASSISTANT_ENABLED;
    expect(isGlobalAssistantEnabled()).toBe(true);

    process.env.GEMINI_ASSISTANT_ENABLED = 'false';
    expect(isGlobalAssistantEnabled()).toBe(false);

    expect(isTenantAssistantEnabled({})).toBe(true);
    expect(isTenantAssistantEnabled({ assistant: { enabled: false } })).toBe(false);

    expect(getEnabledAssistantModels({})).toEqual([
      'gemini-4-hydrogen',
      'gemini-3.5-flash-lite',
    ]);
    expect(
      getEnabledAssistantModels({
        assistant: { enabled_models: ['gemini-helium', 'invalid-model'] },
      })
    ).toEqual(['gemini-helium']);
  });

  it('validates rerouted draft status and item_type against destination schema', () => {
    const destSettings = {
      statuses: [{ id: 'open', label: 'Open', color: '#fff', order: 1 }],
      hierarchy: [{ type: 'issue', label: 'Issue', level: 0, allowed_parents: ['none'] }],
    };

    const invalid = validateIngestItemTaxonomy(
      { title: 'Bug', status: 'queued', item_type: 'bug' },
      destSettings
    );
    expect(invalid.valid).toBe(false);
    expect(invalid.errors).toHaveLength(2);
    expect(invalid.validStatuses).toEqual(['open']);
    expect(invalid.validTypes).toEqual(['issue']);

    const valid = validateIngestItemTaxonomy(
      { title: 'Bug', status: 'open', item_type: 'issue' },
      destSettings
    );
    expect(valid.valid).toBe(true);
  });

  it('bounds chat history while preserving attachments on earlier turns', () => {
    const entries = Array.from({ length: 70 }, (_, idx) => ({
      id: `m-${idx}`,
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `msg ${idx}`,
      ...(idx === 60
        ? { attachments: [{ mimeType: 'image/png' as const, base64Data: 'abc', name: 'shot.png' }] }
        : {}),
    }));

    const bounded = buildBoundedHistory(entries);
    expect(bounded.length).toBeLessThanOrEqual(58);
    expect(bounded[0].role).toBe('user');
    const withAttachment = bounded.find((m) => m.attachments?.length);
    expect(withAttachment?.content).toBe('msg 60');
  });
});

describe('PR #248 UI & settings components', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('marks AssistantDrawer as modal scroll surface and renders enabled model & thinking selectors', () => {
    render(
      <AssistantDrawer
        isOpen={true}
        onClose={vi.fn()}
        tenantSlug="sunshade"
        activeProjectSlug="cozy"
        availableProjects={[{ slug: 'cozy', name: 'Cozy' }]}
        enabledModels={['gemini-helium', 'gemini-3.5-flash-lite']}
        defaultModel="gemini-helium"
        defaultThinkingLevel="high"
      />
    );

    const drawer = screen.getByTestId('assistant-drawer');
    expect(drawer).toHaveAttribute('data-modal-content', 'true');

    const modelSelect = screen.getByTestId('assistant-model-select') as HTMLSelectElement;
    expect(Array.from(modelSelect.options).map((o) => o.value)).toEqual([
      'gemini-helium',
      'gemini-3.5-flash-lite',
    ]);
    expect(modelSelect.value).toBe('gemini-helium');

    const thinkSelect = screen.getByTestId('assistant-thinking-select') as HTMLSelectElement;
    expect(thinkSelect.value).toBe('high');
  });

  it('locks succeeded actions on partial apply so Override & Apply skips duplicates and validates rerouted taxonomy', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 207,
      json: async () => ({
        ok: false,
        summary: {
          total_projects: 1,
          succeeded_projects: 0,
          failed_projects: 1,
          created: 1,
          updated: 0,
          archived: 0,
          skipped_conflicts: 0,
        },
        results: [
          {
            project_slug: 'cozy',
            ok: false,
            created: 1,
            updated: 0,
            archived: 0,
            skipped_conflicts: 0,
            succeeded_action_keys: ['p-dup:ingest:0'],
            warnings: [],
            refusals: [
              {
                code: 'SPRINT_CAPACITY_EXCEEDED',
                error: 'Overflow',
                overridable: true,
                action_key: 'p-dup:patch:0',
              },
            ],
            errors: [],
          },
        ],
      }),
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        summary: {
          total_projects: 1,
          succeeded_projects: 1,
          failed_projects: 0,
          created: 0,
          updated: 1,
          archived: 0,
          skipped_conflicts: 0,
        },
        results: [
          {
            project_slug: 'cozy',
            ok: true,
            created: 0,
            updated: 1,
            archived: 0,
            skipped_conflicts: 0,
            succeeded_action_keys: ['p-dup:patch:0'],
            warnings: [],
            refusals: [],
            errors: [],
          },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const proposal: ProposedActionBatch = {
      proposal_id: 'p-dup',
      summary: 'Create task and update status',
      ingest_items: [{ project_slug: 'cozy', title: 'New task', status: 'queued', item_type: 'task' }],
      patch_items: [{ project_slug: 'cozy', external_ref_id: 'COZY-1', updates: { status: 'queued' } }],
      archive_items: [],
    };

    const projects = [
      {
        slug: 'cozy',
        name: 'Cozy',
        settings: {
          schema_version: '1.0',
          statuses: [{ id: 'queued', label: 'Queued', color: '#fff', order: 1 }],
          hierarchy: [{ type: 'task', label: 'Task', level: 0, allowed_parents: ['none'] }],
          custom_fields: [],
        },
      },
      {
        slug: 'other',
        name: 'Other',
        settings: {
          schema_version: '1.0',
          statuses: [{ id: 'open', label: 'Open', color: '#fff', order: 1 }],
          hierarchy: [{ type: 'issue', label: 'Issue', level: 0, allowed_parents: ['none'] }],
          custom_fields: [],
        },
      },
    ];

    render(
      <ProposalDiffCard
        proposal={proposal}
        availableProjects={projects}
        tenantSlug="sunshade"
        isWorkspaceAdmin={true}
      />
    );

    // Verify rerouting warns on incompatible taxonomy and disables apply
    fireEvent.change(screen.getByTestId('proposal-reroute-ingest:0'), { target: { value: 'other' } });
    expect(screen.getByTestId('proposal-taxonomy-warning-ingest:0')).toBeInTheDocument();
    expect(screen.getByTestId('proposal-apply-btn')).toBeDisabled();

    // Reroute back to compatible project and apply
    fireEvent.change(screen.getByTestId('proposal-reroute-ingest:0'), { target: { value: 'cozy' } });
    fireEvent.click(screen.getByTestId('proposal-apply-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('proposal-applied-badge-ingest:0')).toBeInTheDocument();
      expect(screen.getByTestId('proposal-override-apply-btn')).toBeInTheDocument();
    });

    // Retry with Override & Apply — must NOT resend already-created ingest item
    fireEvent.click(screen.getByTestId('proposal-override-apply-btn'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const retryBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(retryBody.override_guard).toBe(true);
    expect(retryBody.ingest_items).toHaveLength(0);
    expect(retryBody.patch_items).toHaveLength(1);
  });

  it('allows admins to toggle feature kill switch and model availability, and users to pick model/thinking', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        tenant: { settings: { assistant: { enabled: false, enabled_models: ['gemini-4-hydrogen'] } } },
        assistant_preferences: { model: 'gemini-3.5-flash-lite', thinking_level: 'high' },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AssistantWorkspaceSettingsCard
        tenantId="tenant-1"
        tenantSlug="sunshade"
        tenantSettings={{
          assistant: {
            enabled: true,
            enabled_models: ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'],
          },
        }}
        canManageWorkspace={true}
        userPreferences={{ model: 'gemini-4-hydrogen', thinking_level: 'medium' }}
      />
    );

    // User changes thinking level
    fireEvent.change(screen.getByTestId('user-assistant-thinking-select'), {
      target: { value: 'high' },
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/tenants/me');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).assistant_preferences).toEqual({
      model: 'gemini-4-hydrogen',
      thinking_level: 'high',
    });

    // Admin toggles master feature kill switch off
    fireEvent.click(screen.getByTestId('admin-assistant-master-toggle'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][0]).toBe('/api/v1/tenants/tenant-1');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ assistant_enabled: false });
  });
});

// Sanity test for Request construction compatibility
describe('PR #248 unused import check', () => {
  it('constructs NextRequest cleanly', () => {
    expect(new NextRequest('http://localhost/api/v1/assistant/chat').url).toContain('/assistant/chat');
  });
});
