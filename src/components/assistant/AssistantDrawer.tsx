'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  Sparkles,
  X,
  Send,
  Loader2,
  Wrench,
  Layers,
  FolderOpen,
  AlertCircle,
  Zap,
} from 'lucide-react';
import { cn } from '@digitalcanopy/ui/web';
import { BugReportDropzone, fileToAttachment } from './BugReportDropzone';
import { ProposalDiffCard } from './ProposalDiffCard';
import type {
  AssistantApplyResponse,
  AssistantAttachment,
  AssistantMode,
  AssistantModelTier,
  AssistantScope,
  AssistantTriggerContext,
  ProposedActionBatch,
} from '@/lib/assistant/types';

export interface AssistantDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  tenantSlug: string;
  activeProjectSlug: string;
  availableProjects: Array<{ slug: string; name: string }>;
  isReadOnly?: boolean;
  isWorkspaceAdmin?: boolean;
  triggerContext?: AssistantTriggerContext | null;
  onConsumeTrigger?: () => void;
  onProposalApplied?: (response: AssistantApplyResponse) => Promise<void> | void;
}

interface ChatTimelineEntry {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  attachments?: AssistantAttachment[];
  proposals?: ProposedActionBatch[];
  toolCalls?: Array<{ name: string; ok?: boolean }>;
  usage?: {
    input_tokens: number;
    cached_tokens: number;
    output_tokens: number;
    estimated_cost_usd: number;
    model: string;
  };
  error?: string;
}

const MODE_TABS: Array<{ id: AssistantMode; label: string }> = [
  { id: 'groom', label: 'Groom' },
  { id: 'plan', label: 'Plan' },
  { id: 'bug_report', label: 'Report Bug' },
];

export const PROJECT_STARTER_CHIPS: Array<{ label: string; mode: AssistantMode; prompt: string }> = [
  {
    label: 'Find duplicates & orphans',
    mode: 'groom',
    prompt: 'Audit this project for duplicate items and orphaned child items.',
  },
  {
    label: 'Slice top story for bounties',
    mode: 'groom',
    prompt: 'Find the top unstarted parent story and propose atomic bounty-ready child tasks with agent prompts.',
  },
  {
    label: 'Recommend next 2-week pull list',
    mode: 'plan',
    prompt: 'Check velocity and open workload, then recommend the next 2-week pull list.',
  },
  {
    label: 'Draft bug from log/screenshot',
    mode: 'bug_report',
    prompt: 'Draft a structured bug report with repro steps, expected/actual behavior, severity, and agent_prompt from the pasted log or screenshot.',
  },
];

export const PORTFOLIO_STARTER_CHIPS: Array<{ label: string; mode: AssistantMode; prompt: string }> = [
  {
    label: 'Audit cross-repo duplicates',
    mode: 'groom',
    prompt: 'Audit all workspace projects for duplicate or overlapping work items and report duplicate_pairs.',
  },
  {
    label: 'Balance Q1 capacity across projects',
    mode: 'plan',
    prompt: 'Compare open workload and trailing velocity across all projects to balance Q1 capacity.',
  },
  {
    label: 'Find unscheduled Q1 items',
    mode: 'plan',
    prompt: 'List high-priority unscheduled items across the portfolio and propose target cycles.',
  },
  {
    label: 'Route bug to right repo',
    mode: 'bug_report',
    prompt: 'Identify the right project for this issue and draft a complete bug report with repro, expected, actual, severity, and agent_prompt.',
  },
];

function deriveDefaultScope(projectSlug: string): AssistantScope {
  return projectSlug === 'all' || projectSlug === 'portfolio' ? 'portfolio' : 'project';
}

export function AssistantDrawer({
  isOpen,
  onClose,
  tenantSlug,
  activeProjectSlug,
  availableProjects,
  isReadOnly = false,
  isWorkspaceAdmin = false,
  triggerContext,
  onConsumeTrigger,
  onProposalApplied,
}: AssistantDrawerProps) {
  const [scope, setScope] = useState<AssistantScope>(() => deriveDefaultScope(activeProjectSlug));
  const [mode, setMode] = useState<AssistantMode>('groom');
  const [modelTier, setModelTier] = useState<AssistantModelTier>('default');
  const [messages, setMessages] = useState<ChatTimelineEntry[]>([]);
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<AssistantAttachment[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Sync default scope when navigating between individual projects and /all
  useEffect(() => {
    setScope(deriveDefaultScope(activeProjectSlug));
  }, [activeProjectSlug]);

  // Scroll to bottom when new content arrives
  useEffect(() => {
    if (isOpen && scrollEndRef.current && typeof scrollEndRef.current.scrollIntoView === 'function') {
      scrollEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, isOpen]);

  // Hydrate contextual triggers (card detail, sprint header, portfolio)
  useEffect(() => {
    if (!isOpen || !triggerContext) return;
    if (triggerContext.scope) setScope(triggerContext.scope);
    if (triggerContext.mode) setMode(triggerContext.mode);
    if (triggerContext.prompt) setInput(triggerContext.prompt);
    onConsumeTrigger?.();
  }, [isOpen, triggerContext, onConsumeTrigger]);

  // Escape key closes drawer
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  const effectiveProjectSlug =
    scope === 'portfolio'
      ? 'portfolio'
      : activeProjectSlug === 'all' || activeProjectSlug === 'portfolio'
      ? availableProjects[0]?.slug || activeProjectSlug
      : activeProjectSlug;

  const starterChips = scope === 'portfolio' ? PORTFOLIO_STARTER_CHIPS : PROJECT_STARTER_CHIPS;

  const sendMessage = async (overridePrompt?: string, overrideMode?: AssistantMode) => {
    const text = (overridePrompt ?? input).trim();
    const activeMode = overrideMode ?? mode;
    if (!text && attachments.length === 0) return;
    if (isStreaming) return;

    setGlobalError(null);
    const currentAttachments = [...attachments];
    const userMsg: ChatTimelineEntry = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: text,
      attachments: currentAttachments.length > 0 ? currentAttachments : undefined,
    };

    const assistantId = `a-${Date.now() + 1}`;
    const assistantMsg: ChatTimelineEntry = {
      id: assistantId,
      role: 'assistant',
      content: '',
      proposals: [],
      toolCalls: [],
    };

    const priorHistory = messages.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    setMessages((prev) => [...prev, userMsg, assistantMsg]);
    setInput('');
    setAttachments([]);
    setIsStreaming(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (tenantSlug) headers['x-tenant-slug'] = tenantSlug;

      const res = await fetch('/api/v1/assistant/chat', {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          project_slug: effectiveProjectSlug,
          mode: activeMode,
          model_tier: modelTier,
          messages: [...priorHistory, { role: 'user', content: text }],
          attachments: currentAttachments.length > 0 ? currentAttachments : undefined,
        }),
      });

      if (!res.ok || !res.body) {
        const errJson = await res.json().catch(() => null);
        const errMsg = errJson?.error || `Assistant request failed (${res.status}).`;
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? { ...m, error: errMsg } : m))
        );
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';

        for (const frame of frames) {
          const lines = frame.split('\n');
          let eventName = 'message';
          let dataLine = '';
          for (const line of lines) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
          }
          if (!dataLine) continue;
          let payload: any;
          try {
            payload = JSON.parse(dataLine);
          } catch {
            continue;
          }

          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== assistantId) return m;
              switch (eventName) {
                case 'delta':
                  return { ...m, content: m.content + String(payload?.text ?? '') };
                case 'tool_call':
                  return {
                    ...m,
                    toolCalls: [...(m.toolCalls ?? []), { name: String(payload?.name ?? '') }],
                  };
                case 'tool_result':
                  return {
                    ...m,
                    toolCalls: (m.toolCalls ?? []).map((tc, i, arr) =>
                      i === arr.length - 1 && tc.name === payload?.name
                        ? { ...tc, ok: Boolean(payload?.ok) }
                        : tc
                    ),
                  };
                case 'proposal':
                  return {
                    ...m,
                    proposals: [...(m.proposals ?? []), payload as ProposedActionBatch],
                  };
                case 'usage':
                  return { ...m, usage: payload };
                case 'error':
                  return { ...m, error: String(payload?.error ?? 'Assistant error') };
                default:
                  return m;
              }
            })
          );
        }
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        const msg = err?.message || 'Failed to connect to Gemini Assistant.';
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? { ...m, error: msg } : m))
        );
      }
    } finally {
      abortRef.current = null;
      setIsStreaming(false);
    }
  };

  const handleComposerPaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageFiles = items
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((f): f is File => Boolean(f));
    if (imageFiles.length === 0) return;

    e.preventDefault();
    const added: AssistantAttachment[] = [];
    for (const file of imageFiles) {
      try {
        added.push(await fileToAttachment(file));
      } catch (err: any) {
        setGlobalError(err?.message || 'Failed to attach pasted image.');
      }
    }
    if (added.length > 0) {
      setAttachments((prev) => [...prev, ...added].slice(0, 5));
      if (mode !== 'bug_report') setMode('bug_report');
    }
  };

  if (!isOpen) return null;

  return (
    <aside
      data-testid="assistant-drawer"
      aria-label="Gemini Project Assistant"
      className={cn(
        'fixed inset-x-0 bottom-0 z-50 flex flex-col border-t border-slate-700 bg-slate-950 text-slate-100 shadow-2xl',
        'max-h-[85dvh] rounded-t-2xl',
        'md:inset-y-0 md:left-auto md:right-0 md:h-[100dvh] md:max-h-[100dvh] md:w-[420px] md:max-w-[100vw] md:rounded-none md:border-t-0 md:border-l'
      )}
    >
      {/* Header */}
      <div className="shrink-0 border-b border-slate-800 px-4 py-3 space-y-2.5 bg-slate-950/95">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-emerald-500/40 bg-emerald-950/60 text-emerald-300 shrink-0">
              <Sparkles className="w-4 h-4" />
            </span>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-white truncate">Gemini Assistant</h2>
              <p className="text-[10px] font-mono text-slate-400 truncate">
                {scope === 'portfolio' ? 'portfolio (all projects)' : effectiveProjectSlug}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setModelTier((t) => (t === 'default' ? 'fast' : 'default'))}
              title={modelTier === 'fast' ? 'Using fast model (click for default)' : 'Using default model (click for fast)'}
              data-testid="assistant-model-tier-btn"
              className={cn(
                'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[10px] font-mono transition-colors cursor-pointer min-h-[28px]',
                modelTier === 'fast'
                  ? 'border-amber-500/40 bg-amber-950/60 text-amber-200'
                  : 'border-slate-700 bg-slate-900 text-slate-300 hover:text-white'
              )}
            >
              <Zap className="w-3 h-3" />
              <span>{modelTier === 'fast' ? 'Fast' : 'Std'}</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close Gemini Assistant"
              data-testid="assistant-close-btn"
              className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Segmented Scope Pill */}
        <div
          role="group"
          aria-label="Assistant Scope"
          className="grid grid-cols-2 rounded-lg border border-slate-800 bg-slate-900 p-0.5"
        >
          <button
            type="button"
            onClick={() => setScope('project')}
            data-testid="assistant-scope-project"
            className={cn(
              'inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer min-h-[32px]',
              scope === 'project'
                ? 'bg-emerald-600 text-white shadow-sm'
                : 'text-slate-300 hover:text-white'
            )}
          >
            <FolderOpen className="w-3.5 h-3.5" />
            <span>Active Project</span>
          </button>
          <button
            type="button"
            onClick={() => setScope('portfolio')}
            data-testid="assistant-scope-portfolio"
            className={cn(
              'inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer min-h-[32px]',
              scope === 'portfolio'
                ? 'bg-emerald-600 text-white shadow-sm'
                : 'text-slate-300 hover:text-white'
            )}
          >
            <Layers className="w-3.5 h-3.5" />
            <span>All Projects</span>
          </button>
        </div>

        {/* Mode Tabs */}
        <div className="flex items-center gap-1" role="tablist" aria-label="Assistant Mode">
          {MODE_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={mode === tab.id}
              data-testid={`assistant-mode-${tab.id}`}
              onClick={() => setMode(tab.id)}
              className={cn(
                'flex-1 rounded-md border px-2 py-1.5 text-[11px] font-semibold transition-colors cursor-pointer min-h-[32px]',
                mode === tab.id
                  ? 'border-emerald-500/50 bg-emerald-950/60 text-emerald-200'
                  : 'border-slate-800 bg-slate-900/60 text-slate-300 hover:text-white hover:border-slate-700'
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Scrollable conversation area */}
      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3 min-h-0">
        {globalError && (
          <div
            role="alert"
            className="flex items-start gap-1.5 rounded-lg border border-rose-500/40 bg-rose-950/60 p-2 text-xs text-rose-200"
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-300" />
            <span>{globalError}</span>
          </div>
        )}

        {messages.length === 0 ? (
          <div className="space-y-3 pt-1">
            <p className="text-xs text-slate-300 leading-relaxed">
              {scope === 'portfolio'
                ? 'Analyze all workspace projects, audit cross-repo duplicates, or route issues to the right project.'
                : `Work inside "${effectiveProjectSlug}" using its configured hierarchy, statuses, and governance rules.`}
            </p>
            <div className="flex flex-wrap gap-1.5" data-testid="assistant-starter-chips">
              {starterChips.map((chip) => (
                <button
                  key={chip.label}
                  type="button"
                  onClick={() => {
                    setMode(chip.mode);
                    if (chip.mode === 'bug_report') {
                      setInput(chip.prompt);
                    } else {
                      void sendMessage(chip.prompt, chip.mode);
                    }
                  }}
                  className="rounded-lg border border-slate-700 bg-slate-900 hover:border-emerald-500/50 hover:bg-slate-800 px-2.5 py-1.5 text-left text-[11px] font-medium text-slate-200 transition-colors cursor-pointer min-h-[32px]"
                >
                  {chip.label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg) => (
            <div
              key={msg.id}
              className={cn(
                'space-y-2',
                msg.role === 'user' ? 'flex flex-col items-end' : 'flex flex-col items-stretch'
              )}
            >
              {msg.toolCalls && msg.toolCalls.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {msg.toolCalls.map((tc, i) => (
                    <span
                      key={`${tc.name}-${i}`}
                      className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-900 px-1.5 py-0.5 text-[10px] font-mono text-slate-300"
                    >
                      <Wrench className="w-2.5 h-2.5 text-emerald-400" />
                      {tc.name}
                    </span>
                  ))}
                </div>
              )}

              {(msg.content || msg.error) && (
                <div
                  className={cn(
                    'rounded-xl px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words max-w-[95%]',
                    msg.role === 'user'
                      ? 'bg-emerald-700 text-white'
                      : msg.error
                      ? 'border border-rose-500/40 bg-rose-950/60 text-rose-200'
                      : 'border border-slate-800 bg-slate-900 text-slate-100'
                  )}
                >
                  {msg.error || msg.content}
                </div>
              )}

              {msg.proposals?.map((prop, i) => (
                <ProposalDiffCard
                  key={`${msg.id}-prop-${i}`}
                  proposal={prop}
                  availableProjects={availableProjects}
                  tenantSlug={tenantSlug}
                  isReadOnly={isReadOnly}
                  isWorkspaceAdmin={isWorkspaceAdmin}
                  onApplied={onProposalApplied}
                />
              ))}

              {msg.usage && (
                <p className="text-[10px] font-mono text-slate-400">
                  {msg.usage.model} · {msg.usage.input_tokens} in ({msg.usage.cached_tokens} cached) / {msg.usage.output_tokens} out · ${msg.usage.estimated_cost_usd.toFixed(4)}
                </p>
              )}
            </div>
          ))
        )}

        {isStreaming && (
          <div className="flex items-center gap-1.5 text-xs text-slate-300">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400" />
            <span>Thinking...</span>
          </div>
        )}

        <div ref={scrollEndRef} />
      </div>

      {/* Composer */}
      <div className="shrink-0 border-t border-slate-800 bg-slate-950 px-4 py-3 space-y-2">
        {(mode === 'bug_report' || attachments.length > 0) && (
          <BugReportDropzone
            attachments={attachments}
            onChange={setAttachments}
            disabled={isStreaming}
          />
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void sendMessage();
          }}
          className="flex items-end gap-2"
        >
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onPaste={(e) => void handleComposerPaste(e)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void sendMessage();
              }
            }}
            rows={2}
            placeholder={
              mode === 'bug_report'
                ? 'Paste error logs, repro details, or screenshot (Ctrl+V)...'
                : scope === 'portfolio'
                ? 'Ask across all projects...'
                : `Ask about ${effectiveProjectSlug}...`
            }
            data-testid="assistant-input"
            className="min-w-0 flex-1 resize-none rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-400 focus:border-emerald-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={isStreaming || (!input.trim() && attachments.length === 0)}
            aria-label="Send message"
            data-testid="assistant-send-btn"
            className="inline-flex items-center justify-center w-9 h-9 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-400 text-white transition-colors shrink-0 cursor-pointer disabled:cursor-not-allowed"
          >
            {isStreaming ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          </button>
        </form>
      </div>
    </aside>
  );
}
