import { normalizeCustomField, type AutomationRule, type ProjectSettings } from '@/types/tracker';
import type { AutomationRecipe } from '@/types/automation-recipes';

export interface CompiledRecipeResult {
  compiledRule: AutomationRule;
  addedCustomFields: string[];
  nextSettings: ProjectSettings;
}

function resolveBindingValue(
  key: string,
  recipe: AutomationRecipe,
  userBindings: Record<string, any>
): any {
  const param = (recipe.parameters || []).find((p) => p.key === key);
  const raw = userBindings[key] ?? param?.default;
  if (param?.type === 'number' && raw !== undefined && raw !== null && raw !== '') {
    const num = Number(raw);
    return Number.isNaN(num) ? raw : num;
  }
  if (param?.type === 'boolean' && raw !== undefined && raw !== null && raw !== '') {
    if (typeof raw === 'boolean') return raw;
    const norm = String(raw).trim().toLowerCase();
    if (norm === 'true') return true;
    if (norm === 'false') return false;
  }
  return raw;
}

function deepInterpolateParams(
  value: any,
  recipe: AutomationRecipe,
  userBindings: Record<string, any>
): any {
  if (typeof value === 'string') {
    const exactMatch = value.trim().match(/^\{\{\s*parameters\.([\w-]+)\s*\}\}$/);
    if (exactMatch) {
      const resolved = resolveBindingValue(exactMatch[1], recipe, userBindings);
      return resolved !== undefined ? resolved : '';
    }
    return value.replace(/\{\{\s*parameters\.([\w-]+)\s*\}\}/g, (_match, key: string) => {
      const resolved = resolveBindingValue(key, recipe, userBindings);
      return resolved !== undefined && resolved !== null ? String(resolved) : '';
    });
  }

  if (Array.isArray(value)) {
    return value.map((entry) => deepInterpolateParams(entry, recipe, userBindings));
  }

  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      const interpolatedKey = deepInterpolateParams(k, recipe, userBindings);
      const safeKey = String(interpolatedKey || k).trim();
      out[safeKey] = deepInterpolateParams(v, recipe, userBindings);
    }
    return out;
  }

  return value;
}

/**
 * Pure client/server recipe compiler.
 * Validates required parameters, interpolates `{{parameters.<key>}}` tokens in both
 * `required_custom_fields` and `rule_template`, auto-appends missing custom fields,
 * and appends a uniquely ID'd compiled rule to `project.settings.automations`.
 */
export function compileRecipeIntoProjectSettings(
  recipe: AutomationRecipe,
  userBindings: Record<string, any>,
  currentSettings: ProjectSettings
): CompiledRecipeResult {
  const safeBindings = userBindings && typeof userBindings === 'object' ? userBindings : {};

  // 1. Validate required parameters
  for (const param of recipe.parameters || []) {
    if (param.required === false) continue;
    const val = safeBindings[param.key];
    if (val === undefined || val === null || String(val).trim() === '') {
      throw new Error(`Missing required parameter "${param.label || param.key}" (${param.key}).`);
    }
  }

  // 2. Interpolate required custom fields and auto-append any missing ones
  const existingCustomFields = Array.isArray(currentSettings.custom_fields)
    ? [...currentSettings.custom_fields]
    : [];
  const existingKeys = new Set<string>();
  for (const f of existingCustomFields) {
    const key = normalizeCustomField(f).key.trim().toLowerCase();
    if (key) existingKeys.add(key);
  }
  if (Array.isArray(currentSettings.custom_metadata_fields)) {
    for (const f of currentSettings.custom_metadata_fields) {
      const key = (typeof f === 'string' ? f : f?.key || '').trim().toLowerCase();
      if (key) existingKeys.add(key);
    }
  }
  const addedCustomFields: string[] = [];

  for (const rawField of recipe.required_custom_fields || []) {
    const interpolatedField = String(
      deepInterpolateParams(rawField, recipe, safeBindings) || ''
    ).trim();
    if (!interpolatedField) continue;
    const normKey = interpolatedField.toLowerCase();
    if (!existingKeys.has(normKey)) {
      existingKeys.add(normKey);
      existingCustomFields.push(interpolatedField);
      addedCustomFields.push(interpolatedField);
    }
  }

  // 3. Interpolate rule template & assign unique installed rule ID
  const compiledTemplate = deepInterpolateParams(
    JSON.parse(JSON.stringify(recipe.rule_template || {})),
    recipe,
    safeBindings
  ) as AutomationRule;

  const uniqueRuleId = `rule_installed_${recipe.slug}_${Date.now()}`;
  const compiledRule: AutomationRule = {
    ...compiledTemplate,
    id: uniqueRuleId,
    name: compiledTemplate.name || recipe.name,
    enabled: compiledTemplate.enabled !== false,
    recipe_slug: recipe.slug,
    recipe_version: recipe.version,
  };

  const existingAutomations = Array.isArray(currentSettings.automations)
    ? currentSettings.automations
    : [];

  const nextSettings: ProjectSettings = {
    ...currentSettings,
    custom_fields: existingCustomFields,
    automations: [...existingAutomations, compiledRule],
  };

  return {
    compiledRule,
    addedCustomFields,
    nextSettings,
  };
}
