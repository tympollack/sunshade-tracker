import { redirect } from 'next/navigation';
import { createServerClient, createServiceClient } from '@/lib/supabase-server';
import { getSessionUser } from '@/lib/auth-claims';
import DiscoveryClient from './DiscoveryClient';

export const dynamic = 'force-dynamic';

/**
 * Serves the public SMB discovery intake form while preserving compatibility
 * for any pre-existing workspace created with the legacy `discovery` slug.
 */
export default async function DiscoveryPage() {
  let redirectTarget: string | null = null;

  try {
    const service = createServiceClient();
    const { data: tenant, error: tenantErr } = await service
      .from('tenants')
      .select('id, slug, tier, owner_id, metadata')
      .eq('slug', 'discovery')
      .is('deleted_at', null)
      .maybeSingle();

    if (!tenantErr && tenant) {
      const isPublic =
        tenant.tier === 'demo' || Boolean(tenant.metadata?.is_public);

      let hasAccess = isPublic;
      let hasUser = false;

      if (!isPublic) {
        const supabase = await createServerClient();
        const { user } = await getSessionUser(supabase);
        if (user) {
          hasUser = true;
          if (tenant.owner_id === user.id) {
            hasAccess = true;
          } else {
            const { data: member, error: memberErr } = await service
              .from('tenant_members')
              .select('role')
              .eq('tenant_id', tenant.id)
              .eq('user_id', user.id)
              .maybeSingle();
            hasAccess = !memberErr && Boolean(member);
          }
        }
      }

      if (hasAccess) {
        const { data: project, error: projectErr } = await service
          .from('projects')
          .select('slug')
          .eq('tenant_id', tenant.id)
          .is('deleted_at', null)
          .order('created_at', { ascending: true })
          .limit(1)
          .maybeSingle();

        if (!projectErr && project?.slug) {
          redirectTarget = `/discovery/${project.slug}`;
        } else {
          redirectTarget = hasUser ? '/discovery/settings' : '/discovery/portfolio';
        }
      }
    }
  } catch {
    // Render public intake when Supabase env vars are unavailable (e.g. local smoke test).
  }

  if (redirectTarget) {
    redirect(redirectTarget);
  }

  return <DiscoveryClient />;
}
