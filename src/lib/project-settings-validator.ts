/**
 * Project Settings Schema & Automation Validator
 *
 * Enforces schema integrity on project settings mutations, validating
 * triggers and template action targets.
 */
import {
  RowColumnConfigSchema,
  ServiceTierLevelSchema,
  OnboardingStatusSchema,
  DiagnosticMetadataSchema,
  formatZodPath,
} from './project-settings-schema';

export interface ValidationError {
  path: string;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: ValidationError[];
}

/**
 * Validates project settings payload for automations and templates structure.
 */
export function validateProjectSettings(settings: any): ValidationResult {
  const errors: ValidationError[] = [];

  if (!settings || typeof settings !== 'object') {
    return {
      valid: false,
      errors: [{ path: 'settings', message: 'Settings must be an object' }],
    };
  }

  // Validate github_repo if present
  if ('github_repo' in settings && settings.github_repo !== null && settings.github_repo !== undefined) {
    if (typeof settings.github_repo !== 'string') {
      errors.push({
        path: 'github_repo',
        message: 'github_repo must be a string (e.g. "owner/repo")',
      });
    }
  }

  // Validate sprint_metrics if present
  if ('sprint_metrics' in settings && settings.sprint_metrics !== null && settings.sprint_metrics !== undefined) {
    if (typeof settings.sprint_metrics !== 'object' || Array.isArray(settings.sprint_metrics)) {
      errors.push({
        path: 'sprint_metrics',
        message: 'sprint_metrics must be a JSON object containing metric governance rules',
      });
    } else {
      const sm = settings.sprint_metrics;
      if ('velocity_window' in sm && (typeof sm.velocity_window !== 'number' || sm.velocity_window < 1)) {
        errors.push({
          path: 'sprint_metrics.velocity_window',
          message: 'velocity_window must be a positive integer >= 1',
        });
      }
      if (
        'late_runway_threshold' in sm &&
        sm.late_runway_threshold !== null &&
        (typeof sm.late_runway_threshold !== 'number' || sm.late_runway_threshold < 0 || sm.late_runway_threshold > 1)
      ) {
        errors.push({
          path: 'sprint_metrics.late_runway_threshold',
          message: 'late_runway_threshold must be a decimal between 0 and 1 (e.g. 0.60) or null',
        });
      }
      if (
        'runway_cutoff' in sm &&
        sm.runway_cutoff !== null &&
        (typeof sm.runway_cutoff !== 'number' || sm.runway_cutoff < 0 || sm.runway_cutoff > 1)
      ) {
        errors.push({
          path: 'sprint_metrics.runway_cutoff',
          message: 'runway_cutoff must be a decimal between 0 and 1 (e.g. 0.60) or null',
        });
      }
      if (
        'late_runway_max_points' in sm &&
        sm.late_runway_max_points !== null &&
        (typeof sm.late_runway_max_points !== 'number' || sm.late_runway_max_points < 0)
      ) {
        errors.push({
          path: 'sprint_metrics.late_runway_max_points',
          message: 'late_runway_max_points must be a non-negative number or null',
        });
      }
      if (
        'late_inflow_cap' in sm &&
        sm.late_inflow_cap !== null &&
        (typeof sm.late_inflow_cap !== 'number' || sm.late_inflow_cap < 0)
      ) {
        errors.push({
          path: 'sprint_metrics.late_inflow_cap',
          message: 'late_inflow_cap must be a non-negative number or null',
        });
      }
      if ('reliability_healthy_threshold' in sm && (typeof sm.reliability_healthy_threshold !== 'number' || sm.reliability_healthy_threshold < 0 || sm.reliability_healthy_threshold > 100)) {
        errors.push({
          path: 'sprint_metrics.reliability_healthy_threshold',
          message: 'reliability_healthy_threshold must be a percentage between 0 and 100',
        });
      }
      if ('reliability_warning_threshold' in sm && (typeof sm.reliability_warning_threshold !== 'number' || sm.reliability_warning_threshold < 0 || sm.reliability_warning_threshold > 100)) {
        errors.push({
          path: 'sprint_metrics.reliability_warning_threshold',
          message: 'reliability_warning_threshold must be a percentage between 0 and 100',
        });
      }
    }
  }

  // Validate work_metric_config if present
  if ('work_metric_config' in settings && settings.work_metric_config !== null && settings.work_metric_config !== undefined) {
    if (typeof settings.work_metric_config !== 'object' || Array.isArray(settings.work_metric_config)) {
      errors.push({
        path: 'work_metric_config',
        message: 'work_metric_config must be an object',
      });
    } else {
      if (!settings.work_metric_config.field_key || typeof settings.work_metric_config.field_key !== 'string') {
        errors.push({
          path: 'work_metric_config.field_key',
          message: 'field_key is required and must be a non-empty string',
        });
      }
      if ('label' in settings.work_metric_config && settings.work_metric_config.label !== undefined && typeof settings.work_metric_config.label !== 'string') {
        errors.push({
          path: 'work_metric_config.label',
          message: 'label must be a string',
        });
      }
      if ('unit_label' in settings.work_metric_config && settings.work_metric_config.unit_label !== undefined && typeof settings.work_metric_config.unit_label !== 'string') {
        errors.push({
          path: 'work_metric_config.unit_label',
          message: 'unit_label must be a string',
        });
      }
    }
  }

  // Validate work_unit_field if present
  if ('work_unit_field' in settings && settings.work_unit_field !== null && settings.work_unit_field !== undefined) {
    if (typeof settings.work_unit_field !== 'string') {
      errors.push({
        path: 'work_unit_field',
        message: 'work_unit_field must be a string',
      });
    }
  }

  // Validate process_efficiency_factor if present
  if (
    'process_efficiency_factor' in settings &&
    settings.process_efficiency_factor !== null &&
    settings.process_efficiency_factor !== undefined
  ) {
    const pef = settings.process_efficiency_factor;
    if (typeof pef !== 'number' || !Number.isFinite(pef) || pef < 0.1 || pef > 5.0) {
      errors.push({
        path: 'process_efficiency_factor',
        message: 'process_efficiency_factor must be a finite number between 0.1 and 5.0',
      });
    }
  }

  // Validate row_columns if present
  if ('row_columns' in settings && settings.row_columns !== null && settings.row_columns !== undefined) {
    if (!Array.isArray(settings.row_columns)) {
      errors.push({
        path: 'row_columns',
        message: 'row_columns must be an array of column configurations',
      });
    } else {
      settings.row_columns.forEach((col: any, idx: number) => {
        if (!col || typeof col !== 'object' || Array.isArray(col)) {
          errors.push({
            path: `row_columns[${idx}]`,
            message: 'row_columns entry must be an object',
          });
          return;
        }
        const parsed = RowColumnConfigSchema.safeParse(col);
        if (!parsed.success) {
          parsed.error.issues.forEach((err) => {
            const subPath = err.path.length > 0 ? `.${formatZodPath(err.path)}` : '';
            errors.push({
              path: `row_columns[${idx}]${subPath}`,
              message: err.message,
            });
          });
        }
      });
    }
  }

  // Validate wip_limit if present
  if ('wip_limit' in settings && settings.wip_limit !== null && settings.wip_limit !== undefined) {
    if (typeof settings.wip_limit !== 'number' || !Number.isFinite(settings.wip_limit) || settings.wip_limit < 1) {
      errors.push({
        path: 'wip_limit',
        message: 'wip_limit must be a positive number >= 1',
      });
    }
  }

  // Validate service_tier if present
  if ('service_tier' in settings && settings.service_tier !== null && settings.service_tier !== undefined) {
    const parsedTier = ServiceTierLevelSchema.safeParse(settings.service_tier);
    if (!parsedTier.success) {
      errors.push({
        path: 'service_tier',
        message:
          'Invalid service_tier. Expected one of: tier_1_sovereign, tier_2_catalyst, tier_3_fractional',
      });
    }
  }

  // Validate support_sla_hours if present
  if (
    'support_sla_hours' in settings &&
    settings.support_sla_hours !== null &&
    settings.support_sla_hours !== undefined
  ) {
    const sla = settings.support_sla_hours;
    if (typeof sla !== 'number' || !Number.isFinite(sla) || sla < 0) {
      errors.push({
        path: 'support_sla_hours',
        message: 'support_sla_hours must be a finite non-negative number',
      });
    }
  }

  // Validate onboarding_status if present
  if (
    'onboarding_status' in settings &&
    settings.onboarding_status !== null &&
    settings.onboarding_status !== undefined
  ) {
    const parsedStatus = OnboardingStatusSchema.safeParse(settings.onboarding_status);
    if (!parsedStatus.success) {
      errors.push({
        path: 'onboarding_status',
        message:
          'Invalid onboarding_status. Expected one of: discovery_pending, blueprint_generated, active_execution, completed',
      });
    }
  }

  // Validate diagnostic_metadata if present
  if (
    'diagnostic_metadata' in settings &&
    settings.diagnostic_metadata !== null &&
    settings.diagnostic_metadata !== undefined
  ) {
    const parsedDiag = DiagnosticMetadataSchema.safeParse(settings.diagnostic_metadata);
    if (!parsedDiag.success) {
      parsedDiag.error.issues.forEach((err) => {
        const subPath = err.path.length > 0 ? `.${formatZodPath(err.path)}` : '';
        errors.push({
          path: `diagnostic_metadata${subPath}`,
          message: err.message,
        });
      });
    }
  }

  // 1. Validate automations if present
  if ('automations' in settings && settings.automations !== null && settings.automations !== undefined) {
    if (!Array.isArray(settings.automations)) {
      errors.push({
        path: 'automations',
        message: 'Automations must be an array of automation rules',
      });
    } else {
      settings.automations.forEach((rule: any, index: number) => {
        const basePath = `automations[${index}]`;

        if (!rule || typeof rule !== 'object') {
          errors.push({
            path: basePath,
            message: 'Automation rule must be an object',
          });
          return;
        }

        // Validate trigger
        if (!rule.trigger || typeof rule.trigger !== 'object') {
          errors.push({
            path: `${basePath}.trigger`,
            message: 'Malformed trigger: trigger object is required',
          });
        } else {
          const triggerType = rule.trigger.event ?? rule.trigger.type;
          if (!triggerType || typeof triggerType !== 'string' || !triggerType.trim()) {
            errors.push({
              path: `${basePath}.trigger.type`,
              message: 'Malformed trigger: trigger.type or trigger.event is required and must be a non-empty string',
            });
          }
        }

        // Validate actions / action
        const actionsList: any[] = Array.isArray(rule.actions)
          ? rule.actions
          : rule.action
          ? [rule.action]
          : [];

        if (!rule.actions && !rule.action) {
          errors.push({
            path: `${basePath}.actions`,
            message: 'Automation rule must specify at least one action',
          });
        } else if (rule.actions && !Array.isArray(rule.actions)) {
          errors.push({
            path: `${basePath}.actions`,
            message: 'Actions must be an array',
          });
        } else {
          actionsList.forEach((action: any, actionIndex: number) => {
            const actionPath = Array.isArray(rule.actions)
              ? `${basePath}.actions[${actionIndex}]`
              : `${basePath}.action`;

            if (!action || typeof action !== 'object') {
              errors.push({
                path: actionPath,
                message: 'Action must be an object',
              });
              return;
            }

            // Check for template action target requirements
            const isTemplateAction =
              action.type === 'apply_template' ||
              action.type === 'template' ||
              action.type === 'execute_template' ||
              action.type === 'expand_children_template' ||
              Boolean(action.template);

            if (isTemplateAction) {
              const target = action.target ?? action.template_id ?? action.template;
              if (target === undefined || target === null || (typeof target === 'string' && !target.trim())) {
                errors.push({
                  path: `${actionPath}.target`,
                  message: 'Missing template action target: target is required for template actions',
                });
              }
            } else if (action.type === 'dispatch_webhook') {
              const url = action.url ?? action.target;
              if (url === undefined || url === null || (typeof url === 'string' && !url.trim())) {
                errors.push({
                  path: `${actionPath}.url`,
                  message: 'Missing webhook action url: url is required for dispatch_webhook',
                });
              }
            } else if ('target' in action) {
              if (action.target === undefined || action.target === null || (typeof action.target === 'string' && !action.target.trim())) {
                errors.push({
                  path: `${actionPath}.target`,
                  message: 'Missing template action target: target cannot be empty',
                });
              }
            }
          });
        }
      });
    }
  }

  // 2. Validate templates if present
  if ('templates' in settings && settings.templates !== null && settings.templates !== undefined) {
    if (Array.isArray(settings.templates)) {
      settings.templates.forEach((tmpl: any, index: number) => {
        const tmplPath = `templates[${index}]`;
        if (!tmpl || typeof tmpl !== 'object') {
          errors.push({
            path: tmplPath,
            message: 'Template must be an object',
          });
          return;
        }

        if (Array.isArray(tmpl.actions)) {
          tmpl.actions.forEach((act: any, actIndex: number) => {
            const actPath = `${tmplPath}.actions[${actIndex}]`;
            if (act && typeof act === 'object' && ('target' in act || act.type === 'apply_template')) {
              const target = act.target ?? act.template_id;
              if (target === undefined || target === null || (typeof target === 'string' && !target.trim())) {
                errors.push({
                  path: `${actPath}.target`,
                  message: 'Missing template action target: target is required',
                });
              }
            }
          });
        }
      });
    } else if (typeof settings.templates === 'object') {
      Object.entries(settings.templates).forEach(([key, tmpl]: [string, any]) => {
        const tmplPath = `templates.${key}`;
        if (tmpl && typeof tmpl === 'object' && Array.isArray(tmpl.actions)) {
          tmpl.actions.forEach((act: any, actIndex: number) => {
            const actPath = `${tmplPath}.actions[${actIndex}]`;
            if (act && typeof act === 'object' && ('target' in act || act.type === 'apply_template')) {
              const target = act.target ?? act.template_id;
              if (target === undefined || target === null || (typeof target === 'string' && !target.trim())) {
                errors.push({
                  path: `${actPath}.target`,
                  message: 'Missing template action target: target is required',
                });
              }
            }
          });
        }
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
