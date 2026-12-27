import { Type, type FunctionDeclaration } from '@google/genai';

export const ASSISTANT_TOOL_NAMES = [
  'list_portfolio_projects',
  'get_project_schema_and_sprints',
  'query_work_items',
  'get_item_detail',
  'get_velocity_and_health',
  'propose_tracker_actions',
] as const;

export type AssistantToolName = (typeof ASSISTANT_TOOL_NAMES)[number];

export const listPortfolioProjectsDeclaration: FunctionDeclaration = {
  name: 'list_portfolio_projects',
  description:
    'List all active projects in the authenticated workspace with slug, name, work unit field, status IDs, active/planned sprints, and open item count.',
  parameters: {
    type: Type.OBJECT,
    properties: {},
  },
};

export const getProjectSchemaAndSprintsDeclaration: FunctionDeclaration = {
  name: 'get_project_schema_and_sprints',
  description:
    'Fetch the full schema configuration (hierarchy, statuses, custom_fields, transition_guards, governance, metric_rules) and relational sprints for a specific project_slug. Call this before proposing mutations to any project in portfolio scope.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      project_slug: {
        type: Type.STRING,
        description: 'Slug of the project whose schema and sprints should be loaded.',
      },
    },
    required: ['project_slug'],
  },
};

export const queryWorkItemsDeclaration: FunctionDeclaration = {
  name: 'query_work_items',
  description:
    'Query lean work item summaries (without heavy metadata.agent_prompt fields) for a single project or across the portfolio. Use get_item_detail to inspect full descriptions and agent prompts.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      project_slug: {
        type: Type.STRING,
        description: 'Specific project slug or "portfolio" to query across all workspace projects.',
      },
      project_slugs: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Optional subset of project slugs when querying across multiple projects.',
      },
      status: {
        type: Type.STRING,
        description: 'Optional status ID filter.',
      },
      sprint: {
        type: Type.STRING,
        description: 'Optional sprint name or UUID filter.',
      },
      search: {
        type: Type.STRING,
        description: 'Optional case-insensitive substring match against title or external_ref_id.',
      },
      limit: {
        type: Type.INTEGER,
        description: 'Maximum number of rows to return (default 50, max 200).',
      },
    },
  },
};

export const getItemDetailDeclaration: FunctionDeclaration = {
  name: 'get_item_detail',
  description:
    'Retrieve the full details for one work item (including full description, metadata.agent_prompt, parent, and direct children) by external_ref_id or UUID.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      id: {
        type: Type.STRING,
        description: 'Work item UUID or external_ref_id.',
      },
      project_slug: {
        type: Type.STRING,
        description: 'Optional project slug to disambiguate matching external_ref_id values.',
      },
    },
    required: ['id'],
  },
};

export const getVelocityAndHealthDeclaration: FunctionDeclaration = {
  name: 'get_velocity_and_health',
  description:
    'Return open work-unit totals, status breakdown, cycle breakdown, and trailing velocity per project. Pass a specific project_slug or "portfolio" for a workspace-wide aggregate.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      project_slug: {
        type: Type.STRING,
        description: 'Specific project slug or "portfolio" to aggregate across all workspace projects.',
      },
      sprint: {
        type: Type.STRING,
        description: 'Optional sprint name or UUID to focus the health snapshot.',
      },
    },
  },
};

export const proposeTrackerActionsDeclaration: FunctionDeclaration = {
  name: 'propose_tracker_actions',
  description:
    'Emit a structured, schema-validated action proposal for human review without mutating the database. Every entry in ingest_items, patch_items, and archive_items MUST specify an explicit project_slug.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      mode: {
        type: Type.STRING,
        enum: ['groom', 'plan', 'bug_report'],
        description: 'Assistant mode producing this proposal.',
      },
      summary: {
        type: Type.STRING,
        description: 'Concise summary of the proposed changes or audit findings.',
      },
      rationale: {
        type: Type.STRING,
        description: 'Brief explanation grounding the proposal in observed backlog/velocity data.',
      },
      ingest_items: {
        type: Type.ARRAY,
        description: 'New work items to create (upserted by external_ref_id when supplied).',
        items: {
          type: Type.OBJECT,
          properties: {
            project_slug: { type: Type.STRING, description: 'Explicit target project slug.' },
            external_ref_id: { type: Type.STRING, description: 'Unique reference ID.' },
            parent_ref_id: { type: Type.STRING, description: 'Optional parent reference ID.' },
            item_type: { type: Type.STRING, description: 'Hierarchy type from target project schema.' },
            status: { type: Type.STRING, description: 'Status ID from target project schema.' },
            title: { type: Type.STRING, description: 'Work item title.' },
            description: { type: Type.STRING, description: 'Detailed description (for bug_report: Repro/Expected/Actual).' },
            assignee: { type: Type.STRING, description: 'Optional assignee.' },
            sprint: { type: Type.STRING, description: 'Optional sprint name or UUID.' },
            severity: { type: Type.STRING, description: 'Required for bug_report items.' },
            metadata: {
              type: Type.OBJECT,
              description: 'Dynamic metadata including project work unit field and agent_prompt.',
            },
          },
          required: ['project_slug', 'title'],
        },
      },
      patch_items: {
        type: Type.ARRAY,
        description: 'Field-level updates for existing work items.',
        items: {
          type: Type.OBJECT,
          properties: {
            project_slug: { type: Type.STRING, description: 'Explicit target project slug.' },
            id: { type: Type.STRING, description: 'Work item UUID.' },
            external_ref_id: { type: Type.STRING, description: 'Work item external_ref_id.' },
            title: { type: Type.STRING, description: 'Display title for diff preview.' },
            reason: { type: Type.STRING, description: 'Reason for the change.' },
            updates: {
              type: Type.OBJECT,
              description: 'Fields to update (title, description, status, item_type, assignee, sprint, metadata).',
            },
          },
          required: ['project_slug', 'updates'],
        },
      },
      archive_items: {
        type: Type.ARRAY,
        description: 'Items recommended for soft-delete/archiving.',
        items: {
          type: Type.OBJECT,
          properties: {
            project_slug: { type: Type.STRING, description: 'Explicit target project slug.' },
            id: { type: Type.STRING, description: 'Work item UUID.' },
            external_ref_id: { type: Type.STRING, description: 'Work item external_ref_id.' },
            title: { type: Type.STRING, description: 'Display title for diff preview.' },
            reason: { type: Type.STRING, description: 'Reason for archiving.' },
          },
          required: ['project_slug'],
        },
      },
      duplicate_pairs: {
        type: Type.ARRAY,
        description: 'Potential duplicate pairs found across single or multiple projects.',
        items: {
          type: Type.OBJECT,
          properties: {
            primary: {
              type: Type.OBJECT,
              properties: {
                project_slug: { type: Type.STRING },
                external_ref_id: { type: Type.STRING },
                title: { type: Type.STRING },
              },
              required: ['project_slug', 'external_ref_id'],
            },
            duplicate: {
              type: Type.OBJECT,
              properties: {
                project_slug: { type: Type.STRING },
                external_ref_id: { type: Type.STRING },
                title: { type: Type.STRING },
              },
              required: ['project_slug', 'external_ref_id'],
            },
            reason: { type: Type.STRING },
            confidence: { type: Type.NUMBER },
            recommended_action: {
              type: Type.STRING,
              enum: ['archive_duplicate', 'merge_into_primary', 'review'],
            },
          },
          required: ['primary', 'duplicate', 'reason'],
        },
      },
    },
    required: ['summary'],
  },
};

export const assistantToolDeclarations: FunctionDeclaration[] = [
  listPortfolioProjectsDeclaration,
  getProjectSchemaAndSprintsDeclaration,
  queryWorkItemsDeclaration,
  getItemDetailDeclaration,
  getVelocityAndHealthDeclaration,
  proposeTrackerActionsDeclaration,
];
