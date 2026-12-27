import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AssistantDrawer } from '@/components/assistant/AssistantDrawer';
import { ProposalDiffCard } from '@/components/assistant/ProposalDiffCard';
import type { ProposedActionBatch } from '@/lib/assistant/types';

const PROJECTS = [
  { slug: 'cozy', name: 'Cozy Home' },
  { slug: 'valerie', name: 'Project Valerie' },
  { slug: 'patchwork', name: 'PatchWork' },
];

describe('AssistantDrawer', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('initializes in portfolio scope on /all and switches starter chips when toggling scope', () => {
    render(
      <AssistantDrawer
        isOpen={true}
        onClose={vi.fn()}
        tenantSlug="sunshade"
        activeProjectSlug="all"
        availableProjects={PROJECTS}
      />
    );

    expect(screen.getByText('portfolio (all projects)')).toBeInTheDocument();
    expect(screen.getByText('Audit cross-repo duplicates')).toBeInTheDocument();
    expect(screen.getByText('Balance Q1 capacity across projects')).toBeInTheDocument();

    // Narrow scope to Active Project mid-session
    fireEvent.click(screen.getByTestId('assistant-scope-project'));
    expect(screen.getByText('Find duplicates & orphans')).toBeInTheDocument();
    expect(screen.getByText('Slice top story for bounties')).toBeInTheDocument();

    // Widen back to All Projects
    fireEvent.click(screen.getByTestId('assistant-scope-portfolio'));
    expect(screen.getByText('Route bug to right repo')).toBeInTheDocument();
  });

  it('initializes in project scope for a single project slug', () => {
    render(
      <AssistantDrawer
        isOpen={true}
        onClose={vi.fn()}
        tenantSlug="sunshade"
        activeProjectSlug="cozy"
        availableProjects={PROJECTS}
      />
    );

    expect(screen.getByText('cozy')).toBeInTheDocument();
    expect(screen.getByText('Recommend next 2-week pull list')).toBeInTheDocument();
  });

  it('shows BugReportDropzone when Report Bug mode tab is selected', () => {
    render(
      <AssistantDrawer
        isOpen={true}
        onClose={vi.fn()}
        tenantSlug="sunshade"
        activeProjectSlug="cozy"
        availableProjects={PROJECTS}
      />
    );

    fireEvent.click(screen.getByTestId('assistant-mode-bug_report'));
    expect(screen.getByTestId('bug-report-dropzone')).toBeInTheDocument();
  });
});

describe('ProposalDiffCard', () => {
  const crossProjectProposal: ProposedActionBatch = {
    proposal_id: 'prop-1',
    mode: 'bug_report',
    summary: 'Route bug and update sibling item',
    ingest_items: [
      {
        project_slug: 'cozy',
        external_ref_id: 'BUG-COZY-77',
        title: 'Broken mobile sheet overflow',
        description: 'Repro: open on 375px. Expected: fits. Actual: overflows.',
        severity: 'high',
        metadata: { agent_prompt: 'Constrain sheet height.' },
      },
    ],
    patch_items: [
      {
        project_slug: 'valerie',
        external_ref_id: 'VAL-12',
        title: 'Telemetry check',
        updates: { status: 'queued' },
      },
    ],
    archive_items: [
      {
        project_slug: 'cozy',
        external_ref_id: 'COZY-OLD',
        title: 'Duplicate card',
        reason: 'Superseded by BUG-COZY-77',
      },
    ],
    duplicate_pairs: [
      {
        primary: { project_slug: 'cozy', external_ref_id: 'BUG-COZY-77' },
        duplicate: { project_slug: 'cozy', external_ref_id: 'COZY-OLD' },
        reason: 'Identical root cause',
      },
    ],
  };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('groups proposed items by project_slug and displays duplicate_pairs', () => {
    render(
      <ProposalDiffCard
        proposal={crossProjectProposal}
        availableProjects={PROJECTS}
        tenantSlug="sunshade"
      />
    );

    expect(screen.getByTestId('proposal-group-cozy')).toBeInTheDocument();
    expect(screen.getByTestId('proposal-group-valerie')).toBeInTheDocument();
    expect(screen.getByTestId('proposal-duplicate-pairs')).toBeInTheDocument();
    expect(screen.getByTestId('proposal-apply-btn')).toHaveTextContent('Apply Selected (3)');
  });

  it('supports target-project rerouting and checkbox selection filtering on apply', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 207,
      json: async () => ({
        ok: false,
        summary: {
          total_projects: 1,
          succeeded_projects: 0,
          failed_projects: 1,
          created: 0,
          updated: 0,
          archived: 0,
          skipped_conflicts: 0,
        },
        results: [
          {
            project_slug: 'patchwork',
            ok: false,
            created: 0,
            updated: 0,
            archived: 0,
            skipped_conflicts: 0,
            warnings: [],
            refusals: [
              {
                code: 'SPRINT_CAPACITY_EXCEEDED',
                error: 'Sprint capacity exceeded.',
                overridable: true,
              },
            ],
            errors: [],
          },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ProposalDiffCard
        proposal={crossProjectProposal}
        availableProjects={PROJECTS}
        tenantSlug="sunshade"
        isWorkspaceAdmin={true}
      />
    );

    // Reroute BUG-COZY-77 from cozy -> patchwork
    fireEvent.change(screen.getByTestId('proposal-reroute-ingest:0'), {
      target: { value: 'patchwork' },
    });
    expect(screen.getByTestId('proposal-group-patchwork')).toBeInTheDocument();

    // Uncheck patch & archive items so only the rerouted bug is applied
    fireEvent.click(screen.getByTestId('proposal-checkbox-patch:0'));
    fireEvent.click(screen.getByTestId('proposal-checkbox-archive:0'));
    expect(screen.getByTestId('proposal-apply-btn')).toHaveTextContent('Apply Selected (1)');

    fireEvent.click(screen.getByTestId('proposal-apply-btn'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const [, options] = fetchMock.mock.calls[0];
    const sentBody = JSON.parse(options.body);
    expect(sentBody.ingest_items).toHaveLength(1);
    expect(sentBody.ingest_items[0].project_slug).toBe('patchwork');
    expect(sentBody.patch_items).toHaveLength(0);
    expect(sentBody.archive_items).toHaveLength(0);

    // Renders refusal feedback and admin Override & Apply button
    await waitFor(() => {
      expect(screen.getByTestId('proposal-apply-results')).toHaveTextContent('SPRINT_CAPACITY_EXCEEDED');
      expect(screen.getByTestId('proposal-override-apply-btn')).toBeInTheDocument();
    });
  });
});
