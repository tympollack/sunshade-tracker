'use server';

import { createServerClient } from '@/lib/supabase-server';
import { supabaseAdmin } from '@/lib/db';
import {
  DEFAULT_SUBSCRIPTION_EVENTS,
  type EntitySubscriptionState,
  type SubscriptionEventType,
  type SubscriptionScope,
  type SubscriptionUrgency,
} from '@/types/subscriptions';

const VALID_SCOPES = new Set<SubscriptionScope>(['ITEM', 'SPATIAL_H3', 'PROJECT']);
const VALID_URGENCY = new Set<SubscriptionUrgency>([
  'TIER_1_INSTANT',
  'TIER_2_DIGEST',
  'TIER_3_SILENT',
]);
const VALID_EVENTS = new Set<SubscriptionEventType>(DEFAULT_SUBSCRIPTION_EVENTS);

function isMissingSubscriptionsSchemaError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === '42883' ||
    code === 'PGRST205' ||
    code === 'PGRST202' ||
    msg.includes('does not exist') ||
    msg.includes('schema cache')
  );
}

function normalizeEvents(events?: string[] | null): SubscriptionEventType[] {
  if (!Array.isArray(events)) return [...DEFAULT_SUBSCRIPTION_EVENTS];
  const filtered = events.filter((e): e is SubscriptionEventType =>
    VALID_EVENTS.has(e as SubscriptionEventType)
  );
  return filtered.length > 0 ? filtered : [...DEFAULT_SUBSCRIPTION_EVENTS];
}

function applyScopeFilter(query: any, scope: SubscriptionScope, targetId: string) {
  const cleanTarget = targetId.trim();
  if (scope === 'ITEM') {
    return query.eq('scope', 'ITEM').eq('work_item_id', cleanTarget);
  }
  if (scope === 'PROJECT') {
    return query.eq('scope', 'PROJECT').eq('project_id', cleanTarget);
  }
  return query.eq('scope', 'SPATIAL_H3').eq('h3_index_res8', cleanTarget.toLowerCase());
}

/**
 * Fetches follower count and caller's subscription state for a work item, H3 cell, or project.
 */
export async function getEntitySubscriptionStateAction(
  tenantSlug: string,
  scope: SubscriptionScope,
  targetId: string
): Promise<{ success: boolean; state: EntitySubscriptionState; error: string | null }> {
  const emptyState: EntitySubscriptionState = {
    subscribed: false,
    subscriptionId: null,
    followerCount: 0,
    urgencyPreference: 'TIER_2_DIGEST',
    subscribedEvents: [...DEFAULT_SUBSCRIPTION_EVENTS],
    canSubscribe: false,
  };

  if (!VALID_SCOPES.has(scope) || !targetId?.trim()) {
    return { success: false, state: emptyState, error: 'Invalid subscription target.' };
  }

  try {
    const cleanSlug = tenantSlug.replace(/^@/, '').trim();
    const { data: tenant, error: tenantErr } = await supabaseAdmin
      .from('tenants')
      .select('id, slug, tier, owner_id, metadata')
      .eq('slug', cleanSlug)
      .is('deleted_at', null)
      .maybeSingle();

    if (tenantErr || !tenant) {
      return {
        success: false,
        state: emptyState,
        error: tenantErr?.message || `Workspace "@${cleanSlug}" not found.`,
      };
    }

    const isPublic =
      tenant.slug === 'sunshade' ||
      tenant.tier === 'demo' ||
      Boolean(tenant.metadata?.is_public);

    let user: any = null;
    try {
      const supabase = await createServerClient();
      const authRes = await supabase?.auth?.getUser?.();
      user = authRes?.data?.user ?? null;
    } catch {
      user = null;
    }

    let isMember = false;
    let memberRole: string | null = null;
    if (user) {
      if (tenant.owner_id === user.id) {
        isMember = true;
        memberRole = 'owner';
      } else {
        const { data: member, error: memberErr } = await supabaseAdmin
          .from('tenant_members')
          .select('role')
          .eq('tenant_id', tenant.id)
          .eq('user_id', user.id)
          .maybeSingle();
        if (memberErr) {
          return {
            success: false,
            state: emptyState,
            error: `Failed to verify workspace membership: ${memberErr.message}`,
          };
        }
        isMember = Boolean(member);
        memberRole = member?.role ?? null;
      }
    }

    const canWriteSubscription = Boolean(user && isMember && memberRole !== 'viewer');

    if (!isPublic && !isMember) {
      return {
        success: false,
        state: emptyState,
        error: 'Unauthorized: Membership required to view subscription state.',
      };
    }

    const countQuery = applyScopeFilter(
      supabaseAdmin
        .from('subscriptions')
        .select('id', { count: 'exact', head: true })
        .eq('tenant_id', tenant.id),
      scope,
      targetId
    );
    const { count, error: countErr } = await countQuery;

    if (countErr) {
      // Compatibility fallback before migration 20261227064500_tracker_event_subscriptions.sql is deployed
      if (isMissingSubscriptionsSchemaError(countErr)) {
        return {
          success: true,
          state: { ...emptyState, canSubscribe: canWriteSubscription },
          error: null,
        };
      }
      return {
        success: false,
        state: emptyState,
        error: `Failed to load follower count: ${countErr.message}`,
      };
    }

    let existing: any = null;
    if (user && isMember) {
      const selfQuery = applyScopeFilter(
        supabaseAdmin
          .from('subscriptions')
          .select('id, urgency_preference, subscribed_events')
          .eq('tenant_id', tenant.id)
          .eq('user_id', user.id),
        scope,
        targetId
      );
      const { data: selfRow, error: selfErr } = await selfQuery.maybeSingle();
      if (selfErr) {
        return {
          success: false,
          state: emptyState,
          error: `Failed to load subscription state: ${selfErr.message}`,
        };
      }
      existing = selfRow;
    }

    return {
      success: true,
      state: {
        subscribed: Boolean(existing),
        subscriptionId: existing?.id ?? null,
        followerCount: typeof count === 'number' ? count : 0,
        urgencyPreference: VALID_URGENCY.has(existing?.urgency_preference)
          ? existing.urgency_preference
          : 'TIER_2_DIGEST',
        subscribedEvents: normalizeEvents(existing?.subscribed_events),
        canSubscribe: canWriteSubscription,
      },
      error: null,
    };
  } catch (err: any) {
    return {
      success: false,
      state: emptyState,
      error: err?.message || 'Failed to fetch subscription state.',
    };
  }
}

export interface ToggleSubscriptionInput {
  scope: SubscriptionScope;
  targetId: string;
  urgencyPreference?: SubscriptionUrgency;
  subscribedEvents?: SubscriptionEventType[];
  updatePreferencesOnly?: boolean;
}

/**
 * Toggles or updates a user's subscription via tracker.toggle_subscription RPC.
 */
export async function toggleEntitySubscriptionAction(
  tenantSlug: string,
  input: ToggleSubscriptionInput
): Promise<{
  success: boolean;
  subscribed?: boolean;
  subscriptionId?: string | null;
  urgencyPreference?: SubscriptionUrgency;
  subscribedEvents?: SubscriptionEventType[];
  error: string | null;
}> {
  if (!VALID_SCOPES.has(input.scope) || !input.targetId?.trim()) {
    return { success: false, error: 'Invalid subscription scope or target.' };
  }

  const urgency: SubscriptionUrgency =
    input.urgencyPreference && VALID_URGENCY.has(input.urgencyPreference)
      ? input.urgencyPreference
      : 'TIER_2_DIGEST';
  const events = normalizeEvents(input.subscribedEvents);

  try {
    const supabase = await createServerClient();
    const {
      data: { user },
      error: authErr,
    } = await supabase.auth.getUser();

    if (authErr || !user) {
      return { success: false, error: 'Unauthorized: Sign in to follow entities.' };
    }

    const cleanSlug = tenantSlug.replace(/^@/, '').trim();
    const { data: tenant, error: tenantErr } = await supabaseAdmin
      .from('tenants')
      .select('id, slug, owner_id')
      .eq('slug', cleanSlug)
      .is('deleted_at', null)
      .maybeSingle();

    if (tenantErr || !tenant) {
      return {
        success: false,
        error: tenantErr?.message || `Workspace "@${cleanSlug}" not found.`,
      };
    }

    if (tenant.owner_id !== user.id) {
      const { data: member, error: memberErr } = await supabaseAdmin
        .from('tenant_members')
        .select('role')
        .eq('tenant_id', tenant.id)
        .eq('user_id', user.id)
        .maybeSingle();
      if (memberErr || !member) {
        return {
          success: false,
          error: 'Forbidden: You must be a workspace member to follow entities.',
        };
      }
      if (member.role === 'viewer') {
        return {
          success: false,
          error: 'Forbidden: Viewer role cannot modify subscriptions.',
        };
      }
    }

    const cleanTarget =
      input.scope === 'SPATIAL_H3'
        ? input.targetId.trim().toLowerCase()
        : input.targetId.trim();

    if (input.updatePreferencesOnly) {
      const updateQuery = applyScopeFilter(
        supabaseAdmin
          .from('subscriptions')
          .update({
            urgency_preference: urgency,
            subscribed_events: events,
            updated_at: new Date().toISOString(),
          })
          .eq('tenant_id', tenant.id)
          .eq('user_id', user.id),
        input.scope,
        cleanTarget
      ).select('id, urgency_preference, subscribed_events');

      const { data: updatedRow, error: updateErr } = await updateQuery.maybeSingle();
      if (updateErr) {
        return { success: false, error: `Failed to update preferences: ${updateErr.message}` };
      }
      if (updatedRow) {
        return {
          success: true,
          subscribed: true,
          subscriptionId: updatedRow.id,
          urgencyPreference: updatedRow.urgency_preference,
          subscribedEvents: normalizeEvents(updatedRow.subscribed_events),
          error: null,
        };
      }
      // Fall through to toggle_subscription if row did not exist yet
    }

    const trackerClient =
      typeof (supabase as any).schema === 'function'
        ? (supabase as any).schema('tracker')
        : supabase;

    const { data: rpcResult, error: rpcErr } = await trackerClient.rpc(
      'toggle_subscription',
      {
        p_scope: input.scope,
        p_target_id: cleanTarget,
        p_urgency_preference: urgency,
        p_subscribed_events: events,
        p_tenant_id: input.scope === 'SPATIAL_H3' ? tenant.id : null,
      }
    );

    if (rpcErr) {
      if (isMissingSubscriptionsSchemaError(rpcErr)) {
        return {
          success: false,
          error:
            'Subscriptions schema is not yet deployed in this environment. Run migration 20261227064500_tracker_event_subscriptions.sql.',
        };
      }
      return { success: false, error: `Failed to toggle subscription: ${rpcErr.message}` };
    }

    return {
      success: true,
      subscribed: Boolean(rpcResult?.subscribed),
      subscriptionId: rpcResult?.subscription_id ?? null,
      urgencyPreference: VALID_URGENCY.has(rpcResult?.urgency_preference)
        ? rpcResult.urgency_preference
        : urgency,
      subscribedEvents: normalizeEvents(rpcResult?.subscribed_events ?? events),
      error: null,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Unexpected error toggling subscription.',
    };
  }
}
