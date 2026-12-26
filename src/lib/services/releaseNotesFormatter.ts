import {
  DEFAULT_RELEASE_NOTES_CATEGORIES,
  type FormattedReleaseDigest,
  type HarvestedWorkItem,
  type ReleaseNotesTone,
  type ReleaseScopeHarvest,
  type ToneCheckResult,
} from '@/types/release-notes';

export const PEPLINK_BANNED_HYPE_TERMS = [
  'revolutionary',
  'game-changing',
  'cutting-edge',
  'synergistic',
  'world-class',
  'seamless',
  'next-gen',
  'disruptive',
  'magic',
  'effortless',
];

/**
 * Validates Markdown release notes against the Peplink Communication Standard:
 * short, active single sentences with zero marketing hype terms.
 */
export function validatePeplinkTone(markdown: string): ToneCheckResult {
  const issues: string[] = [];
  const lower = String(markdown || '').toLowerCase();

  for (const term of PEPLINK_BANNED_HYPE_TERMS) {
    const regex = new RegExp(`\\b${term.replace('-', '[-\\s]')}\\b`, 'i');
    if (regex.test(lower)) {
      issues.push(`Avoid hype term "${term}".`);
    }
  }

  const lines = String(markdown || '').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('- ')) continue;
    const body = trimmed
      .slice(2)
      .replace(/\[[^\]]+\]\([^)]+\)/g, '')
      .replace(/`[^`]+`/g, '')
      .trim();
    const sentenceBreaks = body.split(/[.!?]+/).filter((s) => s.trim().length > 0);
    if (sentenceBreaks.length > 2) {
      issues.push(`Bullet exceeds concise one-sentence limit: "${body.slice(0, 60)}..."`);
    }
  }

  return {
    valid: issues.length === 0,
    issues,
  };
}

/**
 * Rewrites internal engineering titles/descriptions into concise, user-facing language.
 */
export function stripTechnicalJargon(rawText: string): string {
  let text = String(rawText || '').trim();
  if (!text) return 'Updated workflow behavior.';

  // Strip conventional commit prefixes
  text = text.replace(/^(?:feat|fix|chore|refactor|perf|docs|test|style)(?:\([^)]*\))?:\s*/i, '');

  // Replace common internal phrasing with active capability language
  text = text
    .replace(/\brefactored\b/gi, 'Improved')
    .replace(/\brefactoring\b/gi, 'Improvements to')
    .replace(/\bAST condition parser\b/gi, 'custom rule conditions')
    .replace(/\bschema migration\b/gi, 'data update')
    .replace(/\bRPC\b/g, 'service call')
    .replace(/\bPR\b/g, 'update');

  // Remove banned hype terms defensively
  for (const term of PEPLINK_BANNED_HYPE_TERMS) {
    const regex = new RegExp(`\\b${term.replace('-', '[-\\s]')}\\b\\s*`, 'gi');
    text = text.replace(regex, '');
  }

  text = text.replace(/\s+/g, ' ').trim();
  // Take only the first sentence to respect one-breath cadence
  const firstSentence = text.split(/(?<=[.!?])\s+/)[0] || text;
  const cleaned = firstSentence.replace(/[.!?]+$/, '').trim();
  if (!cleaned) return 'Updated workflow behavior.';

  const capitalized = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  return `${capitalized}.`;
}

function classifyItemCategory(item: HarvestedWorkItem, categories: string[]): string {
  if (item.category) {
    const exact = categories.find((c) => c.toLowerCase() === String(item.category).toLowerCase());
    if (exact) return exact;
  }

  const type = String(item.item_type || '').toLowerCase();
  const title = String(item.title || '').toLowerCase();

  const findCategory = (needles: string[], fallbackIdx: number) => {
    const match = categories.find((c) => needles.some((n) => c.toLowerCase().includes(n)));
    return match || categories[Math.min(fallbackIdx, categories.length - 1)] || categories[0];
  };

  if (type === 'bug' || type === 'defect' || /\b(fix|fixed|bug|regression|patch|resolve)\b/.test(title)) {
    return findCategory(['bug', 'fix', 'issue', 'stability'], 2);
  }
  if (/\b(improve|refine|update|optimi|polish|enhance|speed|cache)\b/.test(title) || type === 'chore') {
    return findCategory(['refine', 'improve', 'enhance', 'update'], 1);
  }
  return findCategory(['new', 'capabil', 'feature', 'launch'], 0);
}

/**
 * Groups harvested items dynamically into the project's configured category headers.
 */
export function categorizeReleaseItems(
  items: HarvestedWorkItem[],
  categories: string[] = DEFAULT_RELEASE_NOTES_CATEGORIES
): Record<string, HarvestedWorkItem[]> {
  const effectiveCategories =
    categories.length > 0 ? categories : [...DEFAULT_RELEASE_NOTES_CATEGORIES];

  const grouped: Record<string, HarvestedWorkItem[]> = {};
  for (const cat of effectiveCategories) {
    grouped[cat] = [];
  }

  for (const item of items) {
    const bucket = classifyItemCategory(item, effectiveCategories);
    if (!grouped[bucket]) grouped[bucket] = [];
    grouped[bucket].push(item);
  }

  return grouped;
}

function collectAllDescendants(item: HarvestedWorkItem): HarvestedWorkItem[] {
  const out: HarvestedWorkItem[] = [];
  const stack = Array.isArray(item.children) ? [...item.children] : [];
  while (stack.length > 0) {
    const current = stack.shift()!;
    out.push(current);
    if (Array.isArray(current.children) && current.children.length > 0) {
      stack.unshift(...current.children);
    }
  }
  return out;
}

function formatBulletLine(item: HarvestedWorkItem, tone: ReleaseNotesTone): string {
  const summarySource =
    tone === 'technical_spec' && item.external_ref_id
      ? `${item.title} (${item.external_ref_id})`
      : stripTechnicalJargon(item.title);

  const links: string[] = [];
  if (item.pr_url) links.push(`[PR](${item.pr_url})`);
  if (item.docs_url) links.push(`[Docs](${item.docs_url})`);
  const linkSuffix = links.length > 0 ? ` (${links.join(' · ')})` : '';

  const allDescendants = collectAllDescendants(item);
  if (allDescendants.length > 0) {
    const childTitles = allDescendants
      .slice(0, 3)
      .map((c) => stripTechnicalJargon(c.title).replace(/\.$/, ''))
      .join('; ');
    const overflow = allDescendants.length > 3 ? ` (+ ${allDescendants.length - 3} more)` : '';
    return `- **${summarySource.replace(/\.$/, '')}.** Includes: ${childTitles}${overflow}.${linkSuffix}`;
  }

  return `- ${summarySource}${linkSuffix}`;
}

/**
 * Deterministic Markdown generator enforcing concise active sentences, H2 category headers,
 * timestamp metadata header, and documentation/PR links.
 */
export function formatReleaseNotesMarkdown(
  harvest: ReleaseScopeHarvest,
  options?: { releaseDate?: string; tone?: ReleaseNotesTone }
): { markdown: string; categories: Record<string, HarvestedWorkItem[]> } {
  const releaseDate = options?.releaseDate || harvest.window.end.split('T')[0];
  const tone = options?.tone || harvest.config.tone || 'peplink_plain';
  const categories = categorizeReleaseItems(harvest.items, harvest.config.categories);

  const headerLines = [
    `# What's New — ${harvest.project.name}`,
    '',
    `> **Release Date:** ${releaseDate}  `,
    `> **Window:** ${harvest.window.start.split('T')[0]} to ${harvest.window.end.split('T')[0]}  `,
    `> **Deliverables:** ${harvest.totalItems} completed item${harvest.totalItems === 1 ? '' : 's'}  `,
    `> **Style:** ${tone}`,
    '',
  ];

  const sectionLines: string[] = [];
  for (const [catName, catItems] of Object.entries(categories)) {
    if (catItems.length === 0) continue;
    sectionLines.push(`## ${catName}`);
    sectionLines.push('');
    for (const item of catItems) {
      sectionLines.push(formatBulletLine(item, tone));
    }
    sectionLines.push('');
  }

  if (sectionLines.length === 0) {
    sectionLines.push('No customer-facing changes completed during this window.');
    sectionLines.push('');
  }

  return {
    markdown: [...headerLines, ...sectionLines].join('\n').trim() + '\n',
    categories,
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderDigestToHtml(markdown: string): string {
  const lines = String(markdown || '').split('\n');
  const htmlParts: string[] = [];
  let inList = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (inList) {
        htmlParts.push('</ul>');
        inList = false;
      }
      continue;
    }

    if (line.startsWith('# ')) {
      if (inList) { htmlParts.push('</ul>'); inList = false; }
      htmlParts.push(`<h1>${escapeHtml(line.slice(2))}</h1>`);
    } else if (line.startsWith('## ')) {
      if (inList) { htmlParts.push('</ul>'); inList = false; }
      htmlParts.push(`<h2>${escapeHtml(line.slice(3))}</h2>`);
    } else if (line.startsWith('> ')) {
      if (inList) { htmlParts.push('</ul>'); inList = false; }
      htmlParts.push(`<blockquote>${escapeHtml(line.slice(2))}</blockquote>`);
    } else if (line.startsWith('- ')) {
      if (!inList) {
        htmlParts.push('<ul>');
        inList = true;
      }
      htmlParts.push(`<li>${escapeHtml(line.slice(2))}</li>`);
    } else {
      if (inList) { htmlParts.push('</ul>'); inList = false; }
      htmlParts.push(`<p>${escapeHtml(line)}</p>`);
    }
  }
  if (inList) htmlParts.push('</ul>');
  return htmlParts.join('\n');
}

/**
 * Generates a formatted release notes digest. Uses Gemini REST synthesis when
 * `GEMINI_API_KEY` is configured and `useAi !== false`; otherwise falls back cleanly
 * to the deterministic Peplink-standard Markdown formatter.
 */
export async function generateReleaseNotesDigest(
  harvest: ReleaseScopeHarvest,
  options?: { useAi?: boolean; releaseDate?: string }
): Promise<FormattedReleaseDigest> {
  const releaseDate = options?.releaseDate || harvest.window.end.split('T')[0];
  const tone = harvest.config.tone || 'peplink_plain';
  const deterministic = formatReleaseNotesMarkdown(harvest, { releaseDate, tone });

  let markdown = deterministic.markdown;
  let usedAi = false;

  const apiKey = process.env.GEMINI_API_KEY;
  if (apiKey && options?.useAi !== false && harvest.items.length > 0) {
    try {
      const prompt = [
        'Write concise Markdown release notes following the Peplink Communication Standard:',
        '- Short, active single sentences readable in one breath.',
        '- Zero marketing hype terms (no revolutionary, seamless, cutting-edge, effortless).',
        '- Replace internal engineering jargon with clear user-facing capability.',
        `- Group strictly under these H2 headers: ${harvest.config.categories.join(', ')}.`,
        `- Project: ${harvest.project.name}. Release Date: ${releaseDate}. Tone: ${tone}.`,
        'Raw items JSON:',
        JSON.stringify(
          harvest.items.map((it) => ({
            title: it.title,
            description: it.description,
            item_type: it.item_type,
            pr_url: it.pr_url,
            children: collectAllDescendants(it).map((c) => c.title),
          }))
        ),
      ].join('\n');

      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
          }),
          signal: AbortSignal.timeout(10000),
        }
      );

      if (response.ok) {
        const json = await response.json();
        const candidateText = json?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (typeof candidateText === 'string' && candidateText.trim().length > 0) {
          const candidateCheck = validatePeplinkTone(candidateText);
          if (candidateCheck.valid) {
            markdown = candidateText.trim() + '\n';
            usedAi = true;
          }
        }
      }
    } catch {
      // Intentional graceful fallback to deterministic formatter when AI endpoint fails
      usedAi = false;
    }
  }

  return {
    markdown,
    html: renderDigestToHtml(markdown),
    categories: deterministic.categories,
    itemsCount: harvest.totalItems,
    releaseDate,
    tone,
    toneCheck: validatePeplinkTone(markdown),
    usedAi,
  };
}
