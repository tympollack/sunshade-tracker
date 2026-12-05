import type { ProjectCacheEntry } from '@/context/ProjectDataContext';

export interface WorkspaceHydrationState {
  isLoadingSession: boolean;
  isLoadingSchema: boolean;
  isLoadingItems: boolean;
  isHydrated: boolean;
  isReadOnly: boolean;
  canEvaluateDeviations: boolean;
  canEvaluateLocks: boolean;
}

export interface ResolveWorkspaceHydrationInput {
  tenantSlug: string;
  projectSlug: string;
  isAllProjects: boolean;
  sessionLoadedTenant: string | null;
  schemaLoadedKey: string | null;
  itemsLoadedKey: string | null;
  initialCache?: ProjectCacheEntry;
  currentUser: { id?: string; email?: string; full_name?: string } | null;
  tenantRole?: string | null;
  fetchError?: string | null;
}

/**
 * Computes explicit workspace hydration flags so UI banners, schema deviation checks,
 * and lock states remain suppressed until session, schema, and items resolve.
 */
export function resolveWorkspaceHydrationState(
  input: ResolveWorkspaceHydrationInput
): WorkspaceHydrationState {
  const {
    tenantSlug,
    projectSlug,
    isAllProjects,
    sessionLoadedTenant,
    schemaLoadedKey,
    itemsLoadedKey,
    initialCache,
    currentUser,
    tenantRole,
    fetchError,
  } = input;

  const activeKey = `${tenantSlug}:${projectSlug}`;

  const isLoadingSession = sessionLoadedTenant !== tenantSlug;

  // Portfolio preloads populate items with DEFAULT_PROJECT_SETTINGS (hasSchema !== true).
  // Never treat partial/placeholder cache settings as a hydrated project schema.
  const hasCachedSchema =
    !isAllProjects &&
    Boolean(initialCache && !initialCache.isPartial && initialCache.hasSchema === true);
  const hasCachedItems = !isAllProjects && Boolean(initialCache);

  const isLoadingSchema = schemaLoadedKey !== activeKey && !hasCachedSchema;
  const isLoadingItems = itemsLoadedKey !== activeKey && !hasCachedItems;
  const isHydrated = !isLoadingSession && !isLoadingSchema && !isLoadingItems;

  const isReadOnly =
    !isLoadingSession && (currentUser === null || tenantRole === 'viewer');

  const canEvaluateDeviations = !isLoadingSchema && !isLoadingItems && !fetchError;
  const canEvaluateLocks = !isLoadingSession && !isLoadingSchema && !isLoadingItems;

  return {
    isLoadingSession,
    isLoadingSchema,
    isLoadingItems,
    isHydrated,
    isReadOnly,
    canEvaluateDeviations,
    canEvaluateLocks,
  };
}
