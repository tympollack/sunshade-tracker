import type { ProjectSettings } from '@/types/tracker';

/**
 * Pure client-safe check for whether a child item type is permitted under a given
 * parent item type according to the project hierarchy configuration.
 */
export function isAllowedChildType(
  parentType: string | undefined,
  childType: string,
  settings?: ProjectSettings
): boolean {
  if (!settings?.hierarchy || settings.hierarchy.length === 0 || !parentType) {
    return true;
  }
  const childLevel = settings.hierarchy.find((h) => h.type === childType);
  if (!childLevel) return false;
  if (Array.isArray(childLevel.allowed_parents)) {
    return childLevel.allowed_parents.includes(parentType);
  }
  return true;
}

/**
 * Pure client-safe resolver for the default child item_type compliant with project
 * settings hierarchy. Returns null if the parent is a leaf type that cannot have children.
 */
export function resolveDefaultChildType(
  parentItem: { item_type?: string } | null | undefined,
  settings?: ProjectSettings
): string | null {
  if (!settings?.hierarchy || settings.hierarchy.length === 0) {
    return 'task';
  }

  const hierarchy = settings.hierarchy;
  const parentType = parentItem?.item_type;

  if (parentType) {
    // 1. Prefer a child type that explicitly allows parentItem.item_type as an allowed parent
    const directChild = hierarchy.find(
      (h) => Array.isArray(h.allowed_parents) && h.allowed_parents.includes(parentType)
    );
    if (directChild) return directChild.type;

    // 2. Check if parent is at deepest level (leaf)
    const sorted = [...hierarchy].sort((a, b) => (b.level ?? 0) - (a.level ?? 0));
    const deepestLevel = sorted[0]?.level ?? 0;
    const parentLevelObj = hierarchy.find((h) => h.type === parentType);
    if (parentLevelObj && parentLevelObj.level >= deepestLevel) {
      return null;
    }
  }

  const sorted = [...hierarchy].sort((a, b) => (b.level ?? 0) - (a.level ?? 0));
  return sorted[0]?.type || 'task';
}
