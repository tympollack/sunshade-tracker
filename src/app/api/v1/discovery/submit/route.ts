import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { discoverySubmissionSchema, computeAnnualLaborRecovery } from '@/lib/discovery-schema';
import { matchArchetype } from '@/lib/services/archetypeMatcher';
import { generateProposalBrief } from '@/lib/services/proposalBriefGenerator';
import { signDiscoverySubmission } from '@/lib/discovery-auth';

export async function POST(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = discoverySubmissionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Validation failed', issues: parsed.error.issues },
      { status: 400 }
    );
  }

  const data = parsed.data;
  const annualLaborRecovery = computeAnnualLaborRecovery(data.wastedHoursPerWeek);
  const blueprint = matchArchetype(data);
  const brief = generateProposalBrief(data, blueprint);

  // Persist. The summary is still returned if storage is unavailable (e.g. the
  // tracker.discovery_submissions migration is not applied yet); `persisted`
  // tells the client which case it is.
  let persisted = false;
  let submissionId: string | null = null;
  try {
    const { data: row, error } = await supabaseAdmin
      .from('discovery_submissions')
      .insert({
        company_name: data.companyName,
        domain: data.domain.toLowerCase(),
        industry: data.industry,
        payload: data,
        archetype: blueprint.archetype,
        annual_labor_recovery: annualLaborRecovery,
      })
      .select('id')
      .single();
    if (error) {
      console.error('[discovery] persist failed:', error.message);
    } else {
      persisted = true;
      submissionId = row?.id ?? null;
    }
  } catch (err) {
    console.error('[discovery] persist unavailable:', err instanceof Error ? err.message : err);
  }

  const provisionToken = submissionId ? signDiscoverySubmission(submissionId) : null;

  return NextResponse.json(
    {
      id: submissionId,
      persisted,
      ...(provisionToken ? { provisionToken } : {}),
      annualLaborRecovery,
      archetype: blueprint.archetype,
      archetypeLabel: blueprint.label,
      summary: brief.markdown,
      videoScript: brief.videoScript,
    },
    { status: 201 }
  );
}
