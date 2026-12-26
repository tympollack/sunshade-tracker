import { NextRequest, NextResponse } from 'next/server';
import { GoogleGenAI, ThinkingLevel, type Content, type Part } from '@google/genai';
import { authenticate } from '@/lib/auth-guard';
import { supabaseAdmin } from '@/lib/db';
import { AssistantChatRequestSchema } from '@/lib/assistant/schemas';
import { buildAssistantSystemPrompt } from '@/lib/assistant/prompts';
import { assistantToolDeclarations } from '@/lib/assistant/tools';
import {
  executeAssistantTool,
  loadPortfolioRegistry,
} from '@/lib/assistant/toolExecutor';
import {
  checkTenantDailyAssistantQuota,
  estimateAssistantCostUsd,
  logAssistantUsage,
  resolveGeminiApiKey,
} from '@/lib/assistant/usageLogger';
import {
  DEFAULT_ASSISTANT_MODEL,
  FAST_ASSISTANT_MODEL,
  type AssistantScope,
  type AssistantThinkingLevel,
} from '@/lib/assistant/types';
import type { Project, ProjectSettings } from '@/types/tracker';

const MAX_TOOL_HOPS = 6;

function formatSseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function mapThinkingLevel(level?: AssistantThinkingLevel): ThinkingLevel | undefined {
  switch (level) {
    case 'low':
      return ThinkingLevel.LOW;
    case 'medium':
      return ThinkingLevel.MEDIUM;
    case 'high':
      return ThinkingLevel.HIGH;
    default:
      return undefined;
  }
}

function buildGeminiContents(
  messages: Array<{
    role: 'user' | 'assistant';
    content: string;
    attachments?: Array<{ mimeType: string; base64Data: string }>;
  }>,
  topLevelAttachments?: Array<{ mimeType: string; base64Data: string }>
): Content[] {
  const contents: Content[] = messages.map((msg, idx) => {
    const parts: Part[] = [];
    if (msg.content) {
      parts.push({ text: msg.content });
    }
    const attachments = [
      ...(msg.attachments ?? []),
      ...(idx === messages.length - 1 && msg.role === 'user' ? topLevelAttachments ?? [] : []),
    ];
    for (const att of attachments) {
      const cleaned = att.base64Data.replace(/^data:[^;]+;base64,/, '');
      parts.push({
        inlineData: {
          mimeType: att.mimeType,
          data: cleaned,
        },
      });
    }
    if (parts.length === 0) {
      parts.push({ text: '' });
    }
    return {
      role: msg.role === 'assistant' ? 'model' : 'user',
      parts,
    };
  });
  return contents;
}

export async function POST(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth.errorResponse) return auth.errorResponse;
  const authCtx = auth.context;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
  }

  const parsed = AssistantChatRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: 'Invalid assistant chat request payload',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
      { status: 400 }
    );
  }

  const body = parsed.data;
  const scope: AssistantScope = body.project_slug === 'portfolio' ? 'portfolio' : 'project';

  // Load workspace projects to verify tenant ownership on requested project_slug
  let projectsQuery: any = supabaseAdmin
    .from('projects')
    .select('id, tenant_id, app_id, name, slug, description, settings, order_index, created_at, updated_at, deleted_at')
    .eq('tenant_id', authCtx.tenant.id);
  if (typeof projectsQuery.is === 'function') {
    projectsQuery = projectsQuery.is('deleted_at', null);
  }
  const { data: projectRows, error: projectsErr } = await projectsQuery;
  if (projectsErr) {
    return NextResponse.json(
      { error: `Failed to verify workspace projects: ${projectsErr.message ?? projectsErr}` },
      { status: 500 }
    );
  }

  const projects: Project[] = Array.isArray(projectRows) ? (projectRows as Project[]) : [];
  const projectsBySlug = new Map<string, Project>();
  for (const p of projects) {
    projectsBySlug.set(p.slug, p);
  }

  let activeProject: Project | undefined;
  if (scope === 'project') {
    activeProject = projectsBySlug.get(body.project_slug);
    if (!activeProject) {
      return NextResponse.json(
        { error: `Project "${body.project_slug}" does not exist or does not belong to this workspace.` },
        { status: 403 }
      );
    }
  }

  // Enforce per-tenant daily quota
  const quota = await checkTenantDailyAssistantQuota({
    tenantId: authCtx.tenant.id,
    tenantSettings: authCtx.tenant.settings ?? null,
  });
  if (!quota.allowed) {
    return NextResponse.json(
      {
        error: quota.reason || 'Daily assistant quota exceeded',
        code: 'ASSISTANT_QUOTA_EXCEEDED',
        details: {
          requests_today: quota.requestsToday,
          tokens_today: quota.tokensToday,
          request_limit: quota.requestLimit,
          token_limit: quota.tokenLimit,
        },
      },
      { status: 429 }
    );
  }

  // Resolve Gemini API key (optional tenant BYOK -> server env var)
  const apiKey = resolveGeminiApiKey(authCtx.tenant);
  if (!apiKey) {
    return NextResponse.json(
      {
        error: 'Gemini Assistant is not configured on this server (missing GEMINI_API_KEY).',
        code: 'ASSISTANT_NOT_CONFIGURED',
      },
      { status: 503 }
    );
  }

  const activeSettings = (activeProject?.settings ?? {}) as ProjectSettings;
  const defaultModel =
    (typeof activeSettings?.assistant?.default_model === 'string' &&
      activeSettings.assistant.default_model.trim()) ||
    process.env.GEMINI_DEFAULT_MODEL ||
    DEFAULT_ASSISTANT_MODEL;
  const fastModel = process.env.GEMINI_FAST_MODEL || FAST_ASSISTANT_MODEL;
  const selectedModel = body.model_tier === 'fast' ? fastModel : defaultModel;

  const portfolioRegistry =
    scope === 'portfolio' ? await loadPortfolioRegistry(authCtx.tenant.id, projects) : undefined;

  const systemInstruction = buildAssistantSystemPrompt({
    scope,
    mode: body.mode,
    projectSlug: activeProject?.slug,
    projectName: activeProject?.name,
    projectSettings: scope === 'project' ? activeSettings : undefined,
    portfolioRegistry,
  });

  const ai = new GoogleGenAI({ apiKey });
  const initialContents = buildGeminiContents(body.messages, body.attachments);
  const thinkingLevel = mapThinkingLevel(body.thinking_level);

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        controller.enqueue(encoder.encode(formatSseEvent(event, data)));
      };

      let totalInputTokens = 0;
      let totalCachedTokens = 0;
      let totalOutputTokens = 0;
      let toolHops = 0;

      try {
        send('meta', {
          scope,
          mode: body.mode,
          project_slug: body.project_slug,
          model: selectedModel,
        });

        const contents: Content[] = [...initialContents];

        for (let hop = 0; hop < MAX_TOOL_HOPS; hop++) {
          const responseStream = await ai.models.generateContentStream({
            model: selectedModel,
            contents,
            config: {
              systemInstruction,
              tools: [{ functionDeclarations: assistantToolDeclarations }],
              ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
            },
          });

          const modelParts: Part[] = [];
          const functionCalls: Array<{ id?: string; name: string; args?: Record<string, unknown> }> = [];
          let lastUsage: any = null;

          for await (const chunk of responseStream as any) {
            if (chunk?.usageMetadata) {
              lastUsage = chunk.usageMetadata;
            }
            const candidateParts: Part[] =
              chunk?.candidates?.[0]?.content?.parts ?? [];
            if (candidateParts.length > 0) {
              for (const part of candidateParts) {
                modelParts.push(part);
                if (typeof part.text === 'string' && part.text.length > 0 && !part.thought) {
                  send('delta', { text: part.text });
                }
              }
            } else if (typeof chunk?.text === 'string' && chunk.text.length > 0) {
              modelParts.push({ text: chunk.text });
              send('delta', { text: chunk.text });
            }

            if (Array.isArray(chunk?.functionCalls) && chunk.functionCalls.length > 0) {
              for (const fc of chunk.functionCalls) {
                if (fc?.name) {
                  functionCalls.push({
                    id: fc.id,
                    name: String(fc.name),
                    args: fc.args && typeof fc.args === 'object' ? fc.args : {},
                  });
                }
              }
            }
          }

          if (lastUsage) {
            totalInputTokens += Number(lastUsage.promptTokenCount ?? 0);
            totalCachedTokens += Number(lastUsage.cachedContentTokenCount ?? 0);
            totalOutputTokens += Number(lastUsage.candidatesTokenCount ?? 0);
          }

          // Deduplicate function calls if streamed both in parts and chunk.functionCalls
          if (functionCalls.length === 0) {
            for (const part of modelParts) {
              if (part.functionCall?.name) {
                functionCalls.push({
                  id: part.functionCall.id,
                  name: String(part.functionCall.name),
                  args:
                    part.functionCall.args && typeof part.functionCall.args === 'object'
                      ? (part.functionCall.args as Record<string, unknown>)
                      : {},
                });
              }
            }
          }

          if (functionCalls.length === 0) {
            break;
          }

          toolHops += 1;
          contents.push({
            role: 'model',
            parts: modelParts.length > 0 ? modelParts : functionCalls.map((fc) => ({ functionCall: fc })),
          });

          const responseParts: Part[] = [];
          for (const fc of functionCalls) {
            send('tool_call', { name: fc.name, args: fc.args ?? {} });

            const result = await executeAssistantTool(fc.name, fc.args, {
              tenantId: authCtx.tenant.id,
              activeProjectSlug: body.project_slug,
              projectsBySlug,
            });

            send('tool_result', { name: fc.name, ok: result.ok });

            if (result.proposal) {
              send('proposal', result.proposal);
            }

            responseParts.push({
              functionResponse: {
                ...(fc.id ? { id: fc.id } : {}),
                name: fc.name,
                response: result.ok
                  ? (result.data as Record<string, unknown>) ?? { ok: true }
                  : { error: result.error, details: result.data },
              },
            });
          }

          contents.push({
            role: 'user',
            parts: responseParts,
          });
        }

        const estimatedCostUsd = estimateAssistantCostUsd({
          model: selectedModel,
          inputTokens: totalInputTokens,
          cachedTokens: totalCachedTokens,
          outputTokens: totalOutputTokens,
        });

        send('usage', {
          input_tokens: totalInputTokens,
          cached_tokens: totalCachedTokens,
          output_tokens: totalOutputTokens,
          estimated_cost_usd: estimatedCostUsd,
          model: selectedModel,
        });

        void logAssistantUsage({
          tenantId: authCtx.tenant.id,
          projectId: activeProject?.id ?? null,
          userId: authCtx.userId,
          model: selectedModel,
          scope,
          mode: body.mode,
          modelTier: body.model_tier,
          thinkingLevel: body.thinking_level,
          inputTokens: totalInputTokens,
          cachedTokens: totalCachedTokens,
          outputTokens: totalOutputTokens,
          toolHops,
        });

        send('done', { tool_hops: toolHops });
      } catch (err: any) {
        send('error', {
          error: err?.message || 'Gemini Assistant stream failed',
          code: 'ASSISTANT_STREAM_ERROR',
        });
      } finally {
        controller.close();
      }
    },
  });

  return new NextResponse(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
