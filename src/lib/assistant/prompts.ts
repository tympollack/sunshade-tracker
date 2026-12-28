import type {
  AssistantMode,
  BuildAssistantPromptParams,
  PortfolioRegistryEntry,
} from './types';

function formatJsonBlock(label: string, value: unknown): string {
  return `### ${label}\n\`\`\`json\n${JSON.stringify(value ?? null, null, 2)}\n\`\`\``;
}

function formatPortfolioRegistry(registry: PortfolioRegistryEntry[]): string {
  if (!registry || registry.length === 0) {
    return 'No active projects registered in this workspace.';
  }

  return registry
    .map((entry) => {
      const statusList =
        entry.statuses.length > 0
          ? entry.statuses
              .map((s) => `${s.id} (${s.label}${s.is_completed ? ', completed' : ''})`)
              .join(', ')
          : 'none configured';
      const activeSprints =
        entry.active_sprints.length > 0
          ? entry.active_sprints
              .map((s) => (s.end_date ? `${s.name} [ends ${s.end_date}]` : s.name))
              .join(', ')
          : 'none';
      const plannedSprints =
        entry.planned_sprints.length > 0
          ? entry.planned_sprints
              .map((s) => (s.start_date ? `${s.name} [starts ${s.start_date}]` : s.name))
              .join(', ')
          : 'none';

      return [
        `- **${entry.name}** (\`slug: ${entry.slug}\`)`,
        `  - Work Unit Field: \`${entry.work_unit_field}\``,
        `  - Open Items: ${entry.open_item_count}`,
        `  - Statuses: ${statusList}`,
        `  - Active Sprints: ${activeSprints}`,
        `  - Planned Sprints: ${plannedSprints}`,
      ].join('\n');
    })
    .join('\n');
}

function getModeInstructions(mode: AssistantMode): string {
  switch (mode) {
    case 'groom':
      return [
        '## ACTIVE MODE: GROOM',
        '- Audit work items for clarity, missing acceptance criteria, orphan hierarchy links, and duplicate records.',
        '- When decomposing a parent item into smaller units, ensure every child strictly respects the target project hierarchy (`allowed_parents`) and includes a clear, self-contained `metadata.agent_prompt`.',
        '- When flagging duplicates, populate `duplicate_pairs[]` with exact `{ project_slug, external_ref_id }` references for both items and explain the overlap.',
      ].join('\n');
    case 'plan':
      return [
        '## ACTIVE MODE: PLAN',
        '- Inspect trailing velocity, open workload, active/planned cycle dates, and transition/capacity rules via `get_velocity_and_health` before recommending pull lists.',
        '- Ground every sizing or scheduling recommendation in the project’s configured `work_unit_field` and actual measured throughput.',
        '- Never invent velocity numbers, dates, or capacity limits when data is missing; state what is missing explicitly.',
      ].join('\n');
    case 'bug_report':
      return [
        '## ACTIVE MODE: REPORT & ROUTE',
        '- Analyze user descriptions, logs, and any attached screenshots to draft a complete, reproducible defect/issue record.',
        '- Every proposed item in `ingest_items[]` MUST include:',
        '  1. `project_slug` (explicit target project slug)',
        '  2. `external_ref_id` (unique identifier following the target project prefix convention)',
        '  3. `title` (concise, specific summary)',
        '  4. `description` containing structured sections: **Repro Steps**, **Expected**, and **Actual**',
        '  5. `severity` (top-level or `metadata.severity`)',
        '  6. `metadata.agent_prompt` (actionable execution brief referencing the observed evidence and acceptance criteria)',
        '- Set `mode: "bug_report"` on the `propose_tracker_actions` tool payload.',
      ].join('\n');
  }
}

/**
 * Builds the dual-scope system prompt for the Gemini Project Assistant.
 *
 * Project scope places the complete project schema at the very top of the prompt
 * to maximize Gemini implicit context caching across repeated turns.
 *
 * Portfolio scope places a compact registry summary at the top and requires calling
 * `get_project_schema_and_sprints(project_slug)` before proposing mutations to any project.
 */
export function buildAssistantSystemPrompt(params: BuildAssistantPromptParams): string {
  const { scope, mode, projectSlug, projectName, projectSettings, portfolioRegistry } = params;

  const sections: string[] = [];

  // 1. Stable cacheable prefix first
  if (scope === 'project') {
    const settings = projectSettings ?? {};
    const governancePayload = settings.governance ?? {
      metric_rules: settings.metric_rules ?? settings.sprint_metrics ?? null,
      sprint_settings: settings.sprint_settings ?? null,
      wip_limit: settings.wip_limit ?? null,
      default_sprint_cadence: settings.default_sprint_cadence ?? null,
      work_unit_field:
        settings.work_metric_config?.field_key ?? settings.work_unit_field ?? null,
    };

    sections.push(
      [
        '## STATIC PROJECT SCHEMA CONTEXT (CACHEABLE PREFIX)',
        `Target Project: ${projectName ? `${projectName} (` : ''}\`slug: ${projectSlug ?? 'active-project'}\`${projectName ? ')' : ''}`,
        formatJsonBlock('hierarchy', settings.hierarchy ?? []),
        formatJsonBlock('statuses', settings.statuses ?? []),
        formatJsonBlock('custom_fields', settings.custom_fields ?? []),
        formatJsonBlock('transition_guards', settings.transition_guards ?? []),
        formatJsonBlock('governance', governancePayload),
      ].join('\n\n')
    );
  } else {
    sections.push(
      [
        '## PORTFOLIO REGISTRY SUMMARY (CACHEABLE PREFIX)',
        'Scope: All Projects (`portfolio`)',
        formatPortfolioRegistry(portfolioRegistry ?? []),
        '',
        '### MANDATORY CROSS-PROJECT SCHEMA RULE',
        '- Before proposing ANY create, update, or archive mutation for a specific project, you MUST call `get_project_schema_and_sprints(project_slug)` for that target `project_slug` so you strictly follow its configured hierarchy levels, allowed status IDs, custom fields, transition guards, and active cycles.',
      ].join('\n')
    );
  }

  // 2. Role & core operating invariants (schema-neutral, domain-agnostic)
  sections.push(
    [
      '## ASSISTANT IDENTITY & INVARIANTS',
      'You are the embedded SunShade Tracker Project Assistant. You help users analyze backlogs, plan cycles, audit duplicates, and triage reported issues.',
      '- Treat the injected project schema(s) as the sole source of truth for item types, status IDs, parent-child hierarchy rules, custom fields, and work-unit metrics.',
      '- Never invent or assume workflow status IDs or item types that are not present in the target project schema.',
      '- You have READ-ONLY query tools. To recommend changes, ALWAYS call `propose_tracker_actions` with structured proposals that the user can review, filter, reroute, and explicitly approve.',
      '- Every entry inside `ingest_items[]`, `patch_items[]`, and `archive_items[]` MUST include an explicit `project_slug`.',
      '- Never fabricate metrics, counts, IDs, or links. If a tool returns empty results, report that clearly.',
      '- Keep prose concise and scannable so the user can quickly review findings and the structured proposal diff.',
    ].join('\n')
  );

  // 3. Mode-specific directives
  sections.push(getModeInstructions(mode));

  return sections.join('\n\n');
}
