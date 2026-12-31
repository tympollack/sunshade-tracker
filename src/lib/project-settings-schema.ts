import { z } from 'zod';

export const HexColorRegex = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export const HierarchyLevelSchema = z.object({
  type: z
    .string({ error: (issue) => (issue.input === undefined ? 'Type is required' : undefined) })
    .min(1, 'Type cannot be empty'),
  label: z
    .string({ error: (issue) => (issue.input === undefined ? 'Label is required' : undefined) })
    .min(1, 'Label cannot be empty'),
  level: z
    .number({ error: (issue) => (issue.input === undefined ? 'Level is required' : undefined) })
    .int('Level must be an integer')
    .min(0, 'Level must be >= 0'),
  allowed_parents: z.array(z.string(), {
    error: 'allowed_parents must be an array of string types',
  }),
  color: z
    .string()
    .regex(HexColorRegex, 'Invalid hex color (e.g. #38bdf8)')
    .optional(),
});

export const LifecycleStageEnum = z.enum([
  'unstarted',
  'execution',
  'verification',
  'staging',
  'terminal',
]);

export const ServiceTierLevelSchema = z.enum([
  'tier_1_sovereign',
  'tier_2_catalyst',
  'tier_3_fractional',
]);

export const OnboardingStatusSchema = z.enum([
  'discovery_pending',
  'blueprint_generated',
  'active_execution',
  'completed',
]);

export const DiagnosticMetadataSchema = z
  .object({
    baseline_employee_count: z.number().int().min(0).optional(),
    tech_stack: z.array(z.string()).optional(),
    primary_friction_domain: z.string().optional(),
  })
  .passthrough();

export const StatusDefinitionSchema = z.object({
  id: z
    .string({ error: (issue) => (issue.input === undefined ? 'Status ID is required' : undefined) })
    .min(1, 'Status ID cannot be empty'),
  label: z
    .string({ error: (issue) => (issue.input === undefined ? 'Status label is required' : undefined) })
    .min(1, 'Status label cannot be empty'),
  color: z
    .string({ error: (issue) => (issue.input === undefined ? 'Status color is required' : undefined) })
    .regex(HexColorRegex, 'Color must be a valid hex string (e.g. #94a3b8)'),
  order: z.number({ error: (issue) => (issue.input === undefined ? 'Status order is required' : undefined) }),
  is_completed: z.boolean().optional(),
  lifecycle_category: LifecycleStageEnum.optional(),
});

export const CustomFieldSchema = z.union([
  z.string().min(1, 'Field key cannot be empty'),
  z
    .object({
      key: z.string().min(1, 'Field key is required'),
      label: z.string().optional(),
      type: z.enum(['number', 'string', 'text', 'enum', 'boolean', 'date']).optional(),
      options: z.array(z.string()).optional(),
      unit: z.string().optional(),
      placeholder: z.string().optional(),
      description: z.string().optional(),
      default: z.any().optional(),
      required: z.boolean().optional(),
    })
    .passthrough(),
  z.record(z.string(), z.union([z.array(z.string()), z.any()])),
]);

export const WorkMetricConfigSchema = z.object({
  field_key: z.string().min(1, 'field_key is required'),
  label: z.string().optional(),
  unit_label: z.string().optional(),
});

export const RowColumnConfigSchema = z.object({
  key: z.string().trim().min(1, 'Column key is required'),
  label: z.string().optional(),
  source: z.enum(['static', 'dynamic']).optional(),
  visible: z.boolean().optional(),
  width: z.enum(['xs', 'sm', 'md', 'lg']).optional(),
  views: z.array(z.enum(['tree', 'table'])).optional(),
});

export const EfficiencyStatementSchema = z
  .object({
    inherit_workspace_defaults: z.boolean().optional(),
    baseline_hourly_rate: z.number().finite().positive().optional(),
    currency_symbol: z.string().min(1).max(8).optional(),
    work_unit_field: z.string().min(1).max(64).optional(),
    default_hours_per_unit: z.number().finite().min(0).optional(),
    platform_subscription_fee: z.number().finite().min(0).optional(),
    categories: z
      .array(
        z
          .object({
            id: z.string().min(1),
            label: z.string().min(1),
            description: z.string().optional(),
            hours_per_item: z.number().finite().min(0),
            hourly_rate_override: z.number().finite().min(0).nullable().optional(),
            formula: z.string().max(256).nullable().optional(),
            match: z
              .object({
                item_types: z.array(z.string()).optional(),
                statuses: z.array(z.string()).optional(),
                metadata_tags: z
                  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
                  .optional(),
              })
              .optional(),
          })
          .passthrough()
      )
      .optional(),
  })
  .passthrough();

export const ProjectSettingsSchema = z
  .object({
    schema_version: z.string().optional().default('1.0'),
    hierarchy: z
      .array(HierarchyLevelSchema, {
        error: 'hierarchy must be an array of level definitions',
      })
      .min(1, 'hierarchy array cannot be empty')
      .optional(),
    statuses: z
      .array(StatusDefinitionSchema, {
        error: 'statuses must be an array of status definitions',
      })
      .min(1, 'statuses array cannot be empty')
      .optional(),
    custom_fields: z
      .array(CustomFieldSchema, {
        error: 'custom_fields must be an array',
      })
      .nullable()
      .optional()
      .default([]),
    custom_metadata_fields: z.array(z.any()).nullable().optional(),
    work_metric_config: WorkMetricConfigSchema.nullable().optional(),
    work_unit_field: z.string().nullable().optional(),
    process_efficiency_factor: z
      .number({ error: 'process_efficiency_factor must be a number' })
      .finite('process_efficiency_factor must be a finite number')
      .min(0.1, 'process_efficiency_factor must be >= 0.1')
      .max(5.0, 'process_efficiency_factor must be <= 5.0')
      .nullable()
      .optional(),
    row_columns: z.array(RowColumnConfigSchema).nullable().optional(),
    wip_limit: z.number().int().min(1).nullable().optional(),
    default_sprint_cadence: z
      .enum(['1_week', '2_weeks', 'month', 'quarter', 'custom'])
      .nullable()
      .optional(),
    sprint_settings: z.record(z.string(), z.any()).nullable().optional(),
    sprint_metrics: z.record(z.string(), z.any()).nullable().optional(),
    metric_rules: z.record(z.string(), z.any()).nullable().optional(),
    github_repo: z.string().nullable().optional(),
    repository_url: z.string().nullable().optional(),
    automations: z.array(z.any()).nullable().optional(),
    transition_guards: z.array(z.any()).nullable().optional(),
    workflow: z.record(z.string(), z.any()).nullable().optional(),
    templates: z.any().nullable().optional(),
    release_notes_config: z
      .object({
        enabled: z.boolean().optional(),
        cadence: z.enum(['daily', 'weekly', 'sprint_close']).optional(),
        weekday: z.string().optional(),
        utc_time: z.string().optional(),
        tracked_statuses: z.array(z.string()).optional(),
        categories: z.array(z.string()).optional(),
        tone: z.enum(['peplink_plain', 'technical_spec', 'executive_value']).optional(),
        destinations: z.array(z.record(z.string(), z.any())).optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    assistant: z
      .object({
        enabled: z.boolean().optional(),
        default_model: z
          .enum(['gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-helium', 'gemini-4-neon'])
          .optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    efficiency_statement: EfficiencyStatementSchema.nullable().optional(),
    service_tier: ServiceTierLevelSchema.nullable().optional(),
    support_sla_hours: z
      .number({ error: 'support_sla_hours must be a non-negative number' })
      .finite('support_sla_hours must be a finite number')
      .min(0, 'support_sla_hours must be >= 0')
      .nullable()
      .optional(),
    onboarding_status: OnboardingStatusSchema.nullable().optional(),
    diagnostic_metadata: DiagnosticMetadataSchema.nullable().optional(),
  })
  .passthrough();

export interface SchemaLintError {
  path: string;
  message: string;
}

export function formatZodPath(pathSegments: PropertyKey[]): string {
  if (pathSegments.length === 0) return 'settings';
  let formatted = '';
  for (let i = 0; i < pathSegments.length; i++) {
    const seg = pathSegments[i];
    if (typeof seg === 'number') {
      formatted += `[${seg}]`;
    } else {
      if (formatted.length > 0) {
        formatted += '.';
      }
      formatted += String(seg);
    }
  }
  return formatted;
}

/**
 * Validates a project settings object against ProjectSettingsSchema and
 * cross-field integrity constraints (unique types, allowed_parents references, unique status IDs).
 */
export function lintProjectSettings(settings: unknown): {
  valid: boolean;
  errors: SchemaLintError[];
} {
  if (settings === null || settings === undefined || typeof settings !== 'object') {
    return {
      valid: false,
      errors: [{ path: 'settings', message: 'Project schema settings must be a JSON object' }],
    };
  }

  const result = ProjectSettingsSchema.safeParse(settings);
  if (!result.success) {
    const errors: SchemaLintError[] = result.error.issues.map((err) => ({
      path: formatZodPath(err.path),
      message: err.message,
    }));
    return { valid: false, errors };
  }

  const data = result.data;
  const errors: SchemaLintError[] = [];
  const validHierarchyTypes = new Set((data.hierarchy || []).map((h) => h.type));

  // 1. Check duplicate hierarchy types & allowed_parents validity
  const seenHierarchy = new Set<string>();
  (data.hierarchy || []).forEach((h, idx) => {
    if (seenHierarchy.has(h.type)) {
      errors.push({
        path: `hierarchy[${idx}].type`,
        message: `Duplicate hierarchy type "${h.type}"`,
      });
    }
    seenHierarchy.add(h.type);

    (h.allowed_parents || []).forEach((parentType) => {
      if (parentType !== 'none' && parentType !== '' && !validHierarchyTypes.has(parentType)) {
        errors.push({
          path: `hierarchy[${idx}].allowed_parents`,
          message: `Referenced parent type "${parentType}" does not exist in hierarchy`,
        });
      }
    });
  });

  // 2. Check duplicate status IDs
  const seenStatuses = new Set<string>();
  (data.statuses || []).forEach((s, idx) => {
    if (seenStatuses.has(s.id)) {
      errors.push({
        path: `statuses[${idx}].id`,
        message: `Duplicate status id "${s.id}"`,
      });
    }
    seenStatuses.add(s.id);
  });

  // 3. Validate release_notes_config.tracked_statuses reference configured statuses
  const rnTracked = data.release_notes_config?.tracked_statuses;
  if (Array.isArray(rnTracked) && seenStatuses.size > 0) {
    rnTracked.forEach((statusId, idx) => {
      if (!seenStatuses.has(statusId)) {
        errors.push({
          path: `release_notes_config.tracked_statuses[${idx}]`,
          message: `Tracked release notes status "${statusId}" does not exist in statuses`,
        });
      }
    });
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
