import type { AutomationRule } from '@/types/tracker';

export type RecipeCategory =
  | 'editorial'
  | 'devops'
  | 'governance'
  | 'observability'
  | 'general';

export type RecipeParameterType =
  | 'project_status'
  | 'metadata_field'
  | 'number'
  | 'boolean'
  | 'string';

export interface RecipeParameter {
  key: string;
  label: string;
  type: RecipeParameterType;
  description?: string;
  default?: string | number | boolean;
  placeholder?: string;
  required?: boolean;
}

export interface AutomationRecipe {
  id?: string;
  tenant_id?: string | null;
  slug: string;
  name: string;
  category: RecipeCategory;
  description: string;
  icon?: string;
  version: string;
  author?: string;
  parameters: RecipeParameter[];
  required_custom_fields: string[];
  rule_template: AutomationRule;
  created_at?: string;
}

export interface RecipeInstallResult {
  success: boolean;
  rule?: AutomationRule;
  addedCustomFields?: string[];
  error?: string;
}
