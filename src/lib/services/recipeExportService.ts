import type { AutomationRule } from '@/types/tracker';
import type {
  AutomationRecipe,
  RecipeCategory,
  RecipeParameter,
  RecipeParameterType,
} from '@/types/automation-recipes';

export interface ExportableParameterCandidate {
  id: string;
  path: string;
  key: string;
  label: string;
  type: RecipeParameterType;
  currentValue: string | number;
}

function slugify(raw: string): string {
  return String(raw || 'custom-recipe')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'custom-recipe';
}

/**
 * Scans a configured AutomationRule to detect hardcoded trigger statuses, condition values,
 * and action parameters that can be converted into reusable recipe parameters.
 */
export function extractExportableParameters(rule: AutomationRule): ExportableParameterCandidate[] {
  const candidates: ExportableParameterCandidate[] = [];

  if (rule?.trigger?.status) {
    candidates.push({
      id: 'trigger.status',
      path: 'trigger.status',
      key: 'trigger_status',
      label: 'Trigger Status',
      type: 'project_status',
      currentValue: String(rule.trigger.status),
    });
  }

  (rule?.conditions || []).forEach((cond, idx) => {
    if (cond?.value !== undefined && cond?.value !== null && typeof cond.value !== 'object') {
      candidates.push({
        id: `conditions.${idx}.value`,
        path: `conditions.${idx}.value`,
        key: `condition_value_${idx + 1}`,
        label: `Condition (${cond.field}) Value`,
        type: typeof cond.value === 'number' ? 'number' : 'string',
        currentValue: cond.value,
      });
    }
  });

  const actions = Array.isArray(rule?.actions)
    ? rule.actions
    : rule?.action
    ? [rule.action]
    : [];

  actions.forEach((action, idx) => {
    if (!action || typeof action !== 'object') return;
    if (action.status && typeof action.status === 'string') {
      candidates.push({
        id: `actions.${idx}.status`,
        path: `actions.${idx}.status`,
        key: `target_status_${idx + 1}`,
        label: `Action #${idx + 1} Target Status`,
        type: 'project_status',
        currentValue: action.status,
      });
    }
    if (action.url && typeof action.url === 'string') {
      candidates.push({
        id: `actions.${idx}.url`,
        path: `actions.${idx}.url`,
        key: `webhook_url_${idx + 1}`,
        label: `Action #${idx + 1} Webhook URL`,
        type: 'string',
        currentValue: action.url,
      });
    }
    if (typeof (action as any).cadence_days === 'number') {
      candidates.push({
        id: `actions.${idx}.cadence_days`,
        path: `actions.${idx}.cadence_days`,
        key: `cadence_days_${idx + 1}`,
        label: `Action #${idx + 1} Cadence Days`,
        type: 'number',
        currentValue: (action as any).cadence_days,
      });
    }
    if (typeof (action as any).weekday === 'string') {
      candidates.push({
        id: `actions.${idx}.weekday`,
        path: `actions.${idx}.weekday`,
        key: `weekday_${idx + 1}`,
        label: `Action #${idx + 1} Weekday`,
        type: 'string',
        currentValue: (action as any).weekday,
      });
    }
  });

  return candidates;
}

function setByPath(obj: any, dotPath: string, value: any): void {
  const parts = dotPath.split('.');
  let current = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = /^\d+$/.test(parts[i]) ? Number(parts[i]) : parts[i];
    if (current[key] === undefined || current[key] === null) return;
    current = current[key];
  }
  const lastKey = /^\d+$/.test(parts[parts.length - 1])
    ? Number(parts[parts.length - 1])
    : parts[parts.length - 1];
  current[lastKey] = value;
}

/**
 * Converts a live AutomationRule into a parameterized AutomationRecipe JSON manifest.
 */
export function buildRecipeManifestFromRule(options: {
  rule: AutomationRule;
  name: string;
  category: RecipeCategory;
  description: string;
  selectedParameterIds: string[];
  version?: string;
}): AutomationRecipe {
  const {
    rule,
    name,
    category,
    description,
    selectedParameterIds,
    version = '1.0.0',
  } = options;

  const clonedRule: AutomationRule = JSON.parse(JSON.stringify(rule));
  delete clonedRule.id;
  clonedRule.name = name;

  const allCandidates = extractExportableParameters(rule);
  const selectedSet = new Set(selectedParameterIds);
  const parameters: RecipeParameter[] = [];

  for (const candidate of allCandidates) {
    if (!selectedSet.has(candidate.id)) continue;
    parameters.push({
      key: candidate.key,
      label: candidate.label,
      type: candidate.type,
      default: candidate.currentValue,
      required: true,
    });
    setByPath(clonedRule, candidate.path, `{{parameters.${candidate.key}}}`);
  }

  return {
    slug: slugify(name),
    name: name.trim() || 'Custom Automation Recipe',
    category,
    description: description.trim(),
    icon: 'Sparkles',
    version,
    parameters,
    required_custom_fields: [],
    rule_template: clonedRule,
  };
}
