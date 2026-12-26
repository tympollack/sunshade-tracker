import type { AutomationRecipe } from '@/types/automation-recipes';

/**
 * Default ecosystem automation recipes (pure client/server catalog).
 * Used alongside `tracker.automation_recipes` and as the documented fallback
 * when the `tracker.automation_recipes` table is not yet deployed in `sunshade-db-platform`.
 */
export const DEFAULT_AUTOMATION_RECIPES: AutomationRecipe[] = [
  {
    id: 'builtin-editorial-cadence-slotting',
    tenant_id: null,
    slug: 'editorial-cadence-slotting',
    name: 'Editorial Cadence Slotting',
    category: 'editorial',
    description:
      'Automatically assigns the next collision-free weekly publishing slot when content moves into the target scheduled status.',
    icon: 'CalendarClock',
    version: '1.0.0',
    author: 'SunShade Ecosystem',
    parameters: [
      {
        key: 'trigger_status',
        label: 'Scheduled Status',
        type: 'project_status',
        description: 'Status that triggers automatic publishing slot calculation.',
        default: 'in_review',
        required: true,
      },
      {
        key: 'cadence_days',
        label: 'Cadence Interval (days)',
        type: 'number',
        description: 'Minimum number of days between scheduled items.',
        default: 7,
        placeholder: '7',
        required: true,
      },
      {
        key: 'weekday',
        label: 'Preferred Weekday',
        type: 'string',
        description: 'Target publishing weekday (e.g. Monday, Wednesday, Friday).',
        default: 'Monday',
        placeholder: 'Monday',
        required: true,
      },
      {
        key: 'slot_field',
        label: 'Slot Metadata Field',
        type: 'metadata_field',
        description: 'Metadata key to stamp with the computed slot timestamp.',
        default: 'scheduled_slot_date',
        required: true,
      },
    ],
    required_custom_fields: ['{{parameters.slot_field}}', 'scheduled_weekday'],
    rule_template: {
      name: 'Editorial Cadence Slotting',
      enabled: true,
      trigger: {
        event: 'status_transition',
        status: '{{parameters.trigger_status}}',
      },
      conditions: [],
      actions: [
        {
          type: 'calculate_calendar_slot',
          cadence_days: '{{parameters.cadence_days}}' as any,
          weekday: '{{parameters.weekday}}',
          utc_time: '14:00',
          output_field: '{{parameters.slot_field}}',
        },
      ],
    },
  },
  {
    id: 'builtin-github-pr-commit-guardrails',
    tenant_id: null,
    slug: 'github-pr-commit-guardrails',
    name: 'GitHub PR & Commit Guardrails',
    category: 'devops',
    description:
      'Stamps commit SHA and merge metadata onto work items and advances them to your staging column when a pull request merges.',
    icon: 'GitPullRequest',
    version: '1.0.0',
    author: 'SunShade Ecosystem',
    parameters: [
      {
        key: 'staging_status',
        label: 'Post-Merge Status',
        type: 'project_status',
        description: 'Column items transition into when a PR merges.',
        default: 'in_review',
        required: true,
      },
      {
        key: 'pr_field',
        label: 'PR URL Metadata Field',
        type: 'metadata_field',
        description: 'Metadata key storing the linked GitHub pull request URL.',
        default: 'pr_url',
        required: true,
      },
    ],
    required_custom_fields: ['{{parameters.pr_field}}', 'commit_hash', 'merged_at'],
    rule_template: {
      name: 'GitHub PR & Commit Guardrails',
      enabled: true,
      trigger: {
        event: 'github_pr_updated',
      },
      conditions: [
        {
          field: 'pr.merged',
          operator: '$eq',
          value: true,
        },
      ],
      actions: [
        {
          type: 'patch_metadata',
          metadata: {
            merged_at: '{{NOW()}}',
            commit_hash: '{{pr.commit_sha}}',
            '{{parameters.pr_field}}': '{{pr.html_url}}',
          },
        },
        {
          type: 'transition_status',
          status: '{{parameters.staging_status}}',
        },
      ],
    },
  },
  {
    id: 'builtin-autonomous-whats-new-digest',
    tenant_id: null,
    slug: 'autonomous-whats-new-digest',
    name: "Autonomous What's New Digest",
    category: 'governance',
    description:
      'Flags completed deliverables for release digest inclusion and broadcasts an HMAC-signed payload to your documentation portal webhook.',
    icon: 'BookOpen',
    version: '1.0.0',
    author: 'SunShade Ecosystem',
    parameters: [
      {
        key: 'completed_status',
        label: 'Completed Status',
        type: 'project_status',
        description: 'Status indicating an item is ready for release note synthesis.',
        default: 'complete',
        required: true,
      },
      {
        key: 'webhook_url',
        label: 'Portal Webhook URL',
        type: 'string',
        description: 'HTTPS endpoint that receives the release digest event.',
        placeholder: 'https://hub.sunshade.icu/api/webhooks/release-notes',
        required: true,
      },
    ],
    required_custom_fields: ['changelog_ready', 'changelog_category'],
    rule_template: {
      name: "Autonomous What's New Digest",
      enabled: true,
      trigger: {
        event: 'status_transition',
        status: '{{parameters.completed_status}}',
      },
      conditions: [
        {
          field: 'metadata.suppress_changelog',
          operator: '$ne',
          value: true,
        },
      ],
      actions: [
        {
          type: 'patch_metadata',
          metadata: {
            changelog_ready: true,
            changelog_flagged_at: '{{NOW()}}',
          },
        },
        {
          type: 'dispatch_webhook',
          url: '{{parameters.webhook_url}}',
          include_parent_context: true,
        },
      ],
    },
  },
  {
    id: 'builtin-sentry-anomaly-issue-reopener',
    tenant_id: null,
    slug: 'sentry-anomaly-issue-reopener',
    name: 'Sentry Anomaly Issue Reopener',
    category: 'observability',
    description:
      'Flags matching work items as incident-active and spawns a Critical triage bug card when an observability alert fires.',
    icon: 'ShieldAlert',
    version: '1.0.0',
    author: 'SunShade Ecosystem',
    parameters: [
      {
        key: 'triage_status',
        label: 'Triage Status',
        type: 'project_status',
        description: 'Initial status assigned to spawned incident defect cards.',
        default: 'not_started',
        required: true,
      },
      {
        key: 'incident_field',
        label: 'Incident Flag Field',
        type: 'metadata_field',
        description: 'Metadata field stamped when an active production anomaly occurs.',
        default: 'incident_active',
        required: true,
      },
    ],
    required_custom_fields: ['{{parameters.incident_field}}', 'error_signature'],
    rule_template: {
      name: 'Sentry Anomaly Issue Reopener',
      enabled: true,
      trigger: {
        event: 'observability_alert',
      },
      conditions: [],
      actions: [
        {
          type: 'create_bug',
          item_type: 'bug',
          external_ref_id: '{{external_ref_id}}',
          status: '{{parameters.triage_status}}',
          priority: 'Critical',
          title: '[P0 Alert] {{error_signature}}',
          metadata: {
            '{{parameters.incident_field}}': true,
            error_signature: '{{error_signature}}',
          },
        },
      ],
    },
  },
];

/**
 * Reference append-only migration SQL for `sunshade-db-platform/supabase/migrations/`.
 * Do NOT place migration files inside `sunshade-tracker`.
 */
export const AUTOMATION_RECIPES_PLATFORM_MIGRATION_SQL = `-- Target repo: sunshade-db-platform/supabase/migrations/YYYYMMDDHHMMSS_create_automation_recipes.sql
CREATE TABLE IF NOT EXISTS tracker.automation_recipes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tracker.tenants(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('editorial', 'devops', 'governance', 'observability', 'general')),
  description TEXT NOT NULL,
  icon TEXT DEFAULT 'Sparkles',
  version TEXT NOT NULL DEFAULT '1.0.0',
  parameters JSONB NOT NULL DEFAULT '[]'::jsonb,
  required_custom_fields JSONB DEFAULT '[]'::jsonb,
  rule_template JSONB NOT NULL,
  created_at TIMESTAMPTZ DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_automation_recipes_global_slug
  ON tracker.automation_recipes (slug)
  WHERE tenant_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_automation_recipes_tenant_slug
  ON tracker.automation_recipes (tenant_id, slug)
  WHERE tenant_id IS NOT NULL;

ALTER TABLE tracker.automation_recipes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS automation_recipes_read_global_or_tenant ON tracker.automation_recipes;
CREATE POLICY automation_recipes_read_global_or_tenant
  ON tracker.automation_recipes
  FOR SELECT
  TO authenticated
  USING (
    tenant_id IS NULL
    OR tenant_id IN (
      SELECT tm.tenant_id FROM tracker.tenant_members tm WHERE tm.user_id = auth.uid()
    )
    OR tenant_id IN (
      SELECT t.id FROM tracker.tenants t WHERE t.owner_id = auth.uid() AND t.deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS automation_recipes_write_tenant ON tracker.automation_recipes;
CREATE POLICY automation_recipes_write_tenant
  ON tracker.automation_recipes
  FOR ALL
  TO authenticated
  USING (
    tenant_id IS NOT NULL
    AND (
      tenant_id IN (
        SELECT tm.tenant_id FROM tracker.tenant_members tm
        WHERE tm.user_id = auth.uid() AND tm.role IN ('owner', 'admin', 'member')
      )
      OR tenant_id IN (
        SELECT t.id FROM tracker.tenants t WHERE t.owner_id = auth.uid() AND t.deleted_at IS NULL
      )
    )
  )
  WITH CHECK (
    tenant_id IS NOT NULL
    AND (
      tenant_id IN (
        SELECT tm.tenant_id FROM tracker.tenant_members tm
        WHERE tm.user_id = auth.uid() AND tm.role IN ('owner', 'admin', 'member')
      )
      OR tenant_id IN (
        SELECT t.id FROM tracker.tenants t WHERE t.owner_id = auth.uid() AND t.deleted_at IS NULL
      )
    )
  );
`;
