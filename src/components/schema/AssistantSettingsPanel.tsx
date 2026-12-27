'use client';

import React from 'react';
import { Sparkles } from 'lucide-react';
import type { ProjectSettings } from '@/types/tracker';
import {
  ASSISTANT_MODEL_CATALOG,
  DEFAULT_ASSISTANT_MODEL,
  type AssistantModelId,
} from '@/lib/assistant/types';

export interface AssistantSettingsPanelProps {
  settings: ProjectSettings;
  onChange: (updatedSettings: ProjectSettings) => void;
  readOnly?: boolean;
  enabledModels?: AssistantModelId[];
}

export function AssistantSettingsPanel({
  settings,
  onChange,
  readOnly = false,
  enabledModels,
}: AssistantSettingsPanelProps) {
  const assistantCfg = settings.assistant ?? {};
  const enabled = assistantCfg.enabled !== false;
  const selectableModels =
    Array.isArray(enabledModels) && enabledModels.length > 0
      ? ASSISTANT_MODEL_CATALOG.filter((m) => enabledModels.includes(m.id as AssistantModelId))
      : ASSISTANT_MODEL_CATALOG;

  const defaultModel: string =
    assistantCfg.default_model &&
    selectableModels.some((m) => m.id === assistantCfg.default_model)
      ? assistantCfg.default_model
      : selectableModels[0]?.id ?? DEFAULT_ASSISTANT_MODEL;

  const updateConfig = (patch: Partial<NonNullable<ProjectSettings['assistant']>>) => {
    if (readOnly) return;
    onChange({
      ...settings,
      assistant: {
        ...assistantCfg,
        ...patch,
      },
    });
  };

  return (
    <div
      data-testid="assistant-settings-panel"
      className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-xs font-bold uppercase text-slate-300 tracking-wider flex items-center gap-1.5">
          <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
          <span>Project Assistant</span>
        </h4>
        <span className="text-[10px] text-slate-400 font-mono">settings.assistant</span>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
          <input
            type="checkbox"
            checked={enabled}
            disabled={readOnly}
            onChange={(e) => updateConfig({ enabled: e.target.checked })}
            data-testid="assistant-enabled-toggle"
            className="h-4 w-4 rounded border-slate-700 bg-slate-900 text-emerald-500 focus:ring-emerald-500/30 disabled:opacity-50"
          />
          <span>Enable embedded Gemini Assistant for this project</span>
        </label>

        <div className="flex items-center gap-2">
          <label
            htmlFor="assistant-default-model-select"
            className="text-[11px] text-slate-300 whitespace-nowrap"
          >
            Default Model
          </label>
          <select
            id="assistant-default-model-select"
            data-testid="assistant-default-model-select"
            value={defaultModel}
            disabled={readOnly || !enabled}
            onChange={(e) =>
              updateConfig({ default_model: e.target.value as AssistantModelId })
            }
            className="px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-emerald-300 text-xs font-mono focus:outline-none focus:border-emerald-500 disabled:opacity-50 cursor-pointer"
          >
            {selectableModels.map((model) => (
              <option key={model.id} value={model.id}>
                {model.id} ({model.tier})
              </option>
            ))}
          </select>
        </div>
      </div>

      <p className="text-[11px] text-slate-400">
        Persists to <code className="font-mono text-slate-300">tracker.projects.settings.assistant</code>. No database migration required.
      </p>
    </div>
  );
}
