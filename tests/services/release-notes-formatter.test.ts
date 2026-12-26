import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  generateReleaseNotesDigest,
  stripTechnicalJargon,
  validatePeplinkTone,
} from '@/lib/services/releaseNotesFormatter';
import type { ReleaseScopeHarvest } from '@/types/release-notes';

const sampleHarvest: ReleaseScopeHarvest = {
  window: { start: '2026-12-18T00:00:00Z', end: '2026-12-25T00:00:00Z' },
  project: { id: 'p-1', name: 'SunShade Tracker', slug: 'sunshade-tracker' },
  config: {
    enabled: true,
    cadence: 'weekly',
    tracked_statuses: ['complete'],
    categories: ['New Capabilities', 'Refinements', 'Bug Fixes'],
    tone: 'peplink_plain',
    destinations: [],
  },
  items: [
    {
      id: '1',
      item_type: 'story',
      status: 'complete',
      title: 'Added flexible custom rule conditions to automations',
      completed_at: '2026-12-24T12:00:00Z',
      pr_url: 'https://github.com/tympollack/sunshade-tracker/pull/101',
      metadata: {},
      children: [],
    },
    {
      id: '2',
      item_type: 'bug',
      status: 'complete',
      title: 'fix: resolve duplicate sprint rows on pagination',
      completed_at: '2026-12-24T14:00:00Z',
      metadata: {},
      children: [],
    },
  ],
  totalItems: 2,
};

describe('releaseNotesFormatter', () => {
  const origKey = process.env.GEMINI_API_KEY;

  afterEach(() => {
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
    vi.restoreAllMocks();
  });

  it('strips technical jargon and flags marketing hype in Peplink tone checks', () => {
    expect(stripTechnicalJargon('refactored AST condition parser')).toBe(
      'Improved custom rule conditions.'
    );
    expect(validatePeplinkTone('- Added a revolutionary seamless workflow.').valid).toBe(false);
    expect(validatePeplinkTone('- Added custom rule conditions for automations.').valid).toBe(true);
  });

  it('groups summaries into configured headers, links PR URLs, and falls back without GEMINI_API_KEY', async () => {
    delete process.env.GEMINI_API_KEY;
    const digest = await generateReleaseNotesDigest(sampleHarvest);

    expect(digest.usedAi).toBe(false);
    expect(digest.toneCheck.valid).toBe(true);
    expect(digest.markdown).toContain('## New Capabilities');
    expect(digest.markdown).toContain('## Bug Fixes');
    expect(digest.markdown).toContain('https://github.com/tympollack/sunshade-tracker/pull/101');
    expect(digest.html).toContain('<h2>New Capabilities</h2>');
  });

  it('includes nested grandchildren recursively with overflow indicator in markdown digest', async () => {
    delete process.env.GEMINI_API_KEY;
    const nestedHarvest: ReleaseScopeHarvest = {
      ...sampleHarvest,
      totalItems: 5,
      items: [
        {
          id: 'epic-1',
          item_type: 'epic',
          status: 'complete',
          title: 'Release Automation Epic',
          completed_at: '2026-12-24T12:00:00Z',
          metadata: {},
          children: [
            {
              id: 'story-1',
              item_type: 'story',
              status: 'complete',
              title: 'Added schedule evaluator',
              completed_at: '2026-12-24T12:00:00Z',
              metadata: {},
              children: [
                {
                  id: 'task-1',
                  item_type: 'task',
                  status: 'complete',
                  title: 'Enforced weekly UTC window',
                  completed_at: '2026-12-24T12:00:00Z',
                  metadata: {},
                  children: [],
                },
                {
                  id: 'task-2',
                  item_type: 'task',
                  status: 'complete',
                  title: 'Persisted last dispatched period',
                  completed_at: '2026-12-24T12:00:00Z',
                  metadata: {},
                  children: [],
                },
                {
                  id: 'task-3',
                  item_type: 'task',
                  status: 'complete',
                  title: 'Added cron GET handler',
                  completed_at: '2026-12-24T12:00:00Z',
                  metadata: {},
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    };

    const digest = await generateReleaseNotesDigest(nestedHarvest);
    expect(digest.markdown).toContain('Enforced weekly UTC window');
    expect(digest.markdown).toContain('(+ 1 more)');
  });
});
