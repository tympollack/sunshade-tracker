'use server';

import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import { POST as provisionPost } from '@/app/api/v1/discovery/provision/route';
import type { ProjectSettings, WorkItem } from '@/types/tracker';

export interface ProvisionProjectResult {
  success: boolean;
  alreadyExisted?: boolean;
  project?: {
    id: string;
    tenant_id: string;
    slug: string;
    name: string;
    description?: string | null;
    settings: ProjectSettings;
  };
  epic?: WorkItem;
  tasks?: WorkItem[];
  error?: string;
}

/**
 * Delegates automated discovery project provisioning to the authenticated
 * `POST /api/v1/discovery/provision` API route so all privileged service-role
 * writes remain strictly inside API routes.
 */
export async function provisionProjectFromDiscovery(
  submissionId: string,
  targetWorkspaceId: string,
  provisionToken?: string
): Promise<ProvisionProjectResult> {
  const trimmedSubmissionId = typeof submissionId === 'string' ? submissionId.trim() : '';
  const trimmedWorkspaceId = typeof targetWorkspaceId === 'string' ? targetWorkspaceId.trim() : '';
  const trimmedToken = typeof provisionToken === 'string' ? provisionToken.trim() : '';

  if (!trimmedSubmissionId || !trimmedWorkspaceId) {
    return {
      success: false,
      error: 'Both submissionId and targetWorkspaceId are required',
    };
  }

  try {
    const forwardHeaders = new Headers({ 'Content-Type': 'application/json' });
    try {
      const incoming = await headers();
      for (const name of ['cookie', 'authorization', 'x-api-key', 'x-tenant-slug', 'x-discovery-token']) {
        const val = incoming.get(name);
        if (val) forwardHeaders.set(name, val);
      }
    } catch {
      // Safe outside active Next.js request context (e.g., unit tests)
    }

    if (trimmedToken) {
      forwardHeaders.set('x-discovery-token', trimmedToken);
    }

    const req = new NextRequest('http://localhost/api/v1/discovery/provision', {
      method: 'POST',
      headers: forwardHeaders,
      body: JSON.stringify({
        submissionId: trimmedSubmissionId,
        targetWorkspaceId: trimmedWorkspaceId,
        ...(trimmedToken ? { provisionToken: trimmedToken } : {}),
      }),
    });

    const response = await provisionPost(req);
    const json = (await response.json().catch(() => ({}))) as ProvisionProjectResult;

    if (!response.ok || !json.success) {
      return {
        success: false,
        error: json.error || `Provisioning failed (HTTP ${response.status})`,
      };
    }

    return {
      success: true,
      alreadyExisted: json.alreadyExisted,
      project: json.project,
      epic: json.epic,
      tasks: json.tasks,
    };
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : 'Failed to provision project from discovery';
    return { success: false, error: message };
  }
}
