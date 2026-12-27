'use client';

import React, { useEffect, useState } from 'react';
import { Sparkles, Shield, Check, Loader2, AlertTriangle } from 'lucide-react';
import {
  ASSISTANT_MODEL_CATALOG,
  ASSISTANT_THINKING_LEVELS,
  DEFAULT_ASSISTANT_MODEL,
  getEnabledAssistantModels,
  isTenantAssistantEnabled,
  type AssistantModelId,
  type AssistantThinkingLevel,
  type AssistantUserPreferences,
} from '@/lib/assistant/types';

export interface AssistantWorkspaceSettingsCardProps {
  tenantId: string;
  tenantSlug: string;
  tenantSettings?: Record<string, any> | null;
  globalFeatureEnabled?: boolean;
  canManageWorkspace: boolean;
  userPreferences?: AssistantUserPreferences | null;
  onTenantSettingsUpdated?: (nextSettings: Record<string, any>) => void;
  onUserPreferencesUpdated?: (nextPrefs: AssistantUserPreferences) => void;
}

export function AssistantWorkspaceSettingsCard({
  tenantId,
  tenantSlug,
  tenantSettings,
  globalFeatureEnabled = true,
  canManageWorkspace,
  userPreferences,
  onTenantSettingsUpdated,
  onUserPreferencesUpdated,
}: AssistantWorkspaceSettingsCardProps) {
  const [workspaceEnabled, setWorkspaceEnabled] = useState<boolean>(() =>
    isTenantAssistantEnabled(tenantSettings)
  );
  const [enabledModels, setEnabledModels] = useState<AssistantModelId[]>(() =>
    getEnabledAssistantModels(tenantSettings)
  );
  const [savingAdmin, setSavingAdmin] = useState(false);
  const [adminSaved, setAdminSaved] = useState(false);
  const [adminError, setAdminError] = useState<string | null>(null);

  const [preferredModel, setPreferredModel] = useState<AssistantModelId>(() => {
    const initialModels = getEnabledAssistantModels(tenantSettings);
    if (userPreferences?.model && initialModels.includes(userPreferences.model)) {
      return userPreferences.model;
    }
    return initialModels[0] ?? DEFAULT_ASSISTANT_MODEL;
  });
  const [thinkingLevel, setThinkingLevel] = useState<AssistantThinkingLevel>(
    () => userPreferences?.thinking_level ?? 'medium'
  );
  const [savingUser, setSavingUser] = useState(false);
  const [userSaved, setUserSaved] = useState(false);
  const [userError, setUserError] = useState<string | null>(null);

  useEffect(() => {
    const nextEnabled = isTenantAssistantEnabled(tenantSettings);
    const nextModels = getEnabledAssistantModels(tenantSettings);
    setWorkspaceEnabled(nextEnabled);
    setEnabledModels(nextModels);
    setPreferredModel((prev) =>
      nextModels.includes(prev) ? prev : nextModels[0] ?? DEFAULT_ASSISTANT_MODEL
    );
  }, [tenantSettings]);

  useEffect(() => {
    if (userPreferences?.model && enabledModels.includes(userPreferences.model)) {
      setPreferredModel(userPreferences.model);
    }
    if (userPreferences?.thinking_level) {
      setThinkingLevel(userPreferences.thinking_level);
    }
  }, [userPreferences, enabledModels]);

  const saveAdminSettings = async (next: {
    assistant_enabled?: boolean;
    assistant_enabled_models?: AssistantModelId[];
  }) => {
    if (!canManageWorkspace) return;
    setSavingAdmin(true);
    setAdminError(null);
    setAdminSaved(false);
    try {
      const res = await fetch(`/api/v1/tenants/${tenantId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-tenant-slug': tenantSlug,
        },
        credentials: 'include',
        body: JSON.stringify(next),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAdminError(json?.error || `Failed to save admin assistant settings (${res.status}).`);
        // Re-sync from props
        setWorkspaceEnabled(isTenantAssistantEnabled(tenantSettings));
        setEnabledModels(getEnabledAssistantModels(tenantSettings));
        return;
      }
      if (json?.tenant?.settings) {
        onTenantSettingsUpdated?.(json.tenant.settings);
      }
      setAdminSaved(true);
      setTimeout(() => setAdminSaved(false), 2000);
    } catch (err: any) {
      setAdminError(err?.message || 'Failed to save admin assistant settings.');
    } finally {
      setSavingAdmin(false);
    }
  };

  const handleToggleWorkspaceEnabled = () => {
    const next = !workspaceEnabled;
    setWorkspaceEnabled(next);
    void saveAdminSettings({ assistant_enabled: next });
  };

  const handleToggleModel = (modelId: AssistantModelId) => {
    setAdminError(null);
    const isCurrentlyEnabled = enabledModels.includes(modelId);
    if (isCurrentlyEnabled && enabledModels.length === 1) {
      setAdminError('At least one assistant model must remain enabled.');
      return;
    }
    const nextModels = isCurrentlyEnabled
      ? enabledModels.filter((m) => m !== modelId)
      : [...enabledModels, modelId];
    setEnabledModels(nextModels);
    if (!nextModels.includes(preferredModel)) {
      setPreferredModel(nextModels[0]);
    }
    void saveAdminSettings({ assistant_enabled_models: nextModels });
  };

  const saveUserPrefs = async (nextPrefs: AssistantUserPreferences) => {
    setSavingUser(true);
    setUserError(null);
    setUserSaved(false);
    try {
      const res = await fetch('/api/v1/tenants/me', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-tenant-slug': tenantSlug,
        },
        credentials: 'include',
        body: JSON.stringify({
          tenant_slug: tenantSlug,
          assistant_preferences: nextPrefs,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setUserError(json?.error || `Failed to save preferences (${res.status}).`);
        return;
      }
      onUserPreferencesUpdated?.(json?.assistant_preferences ?? nextPrefs);
      setUserSaved(true);
      setTimeout(() => setUserSaved(false), 2000);
    } catch (err: any) {
      setUserError(err?.message || 'Failed to save preferences.');
    } finally {
      setSavingUser(false);
    }
  };

  const isEffectivelyEnabled = globalFeatureEnabled && workspaceEnabled;

  return (
    <div className="space-y-6">
      {/* User-level Assistant Model & Thinking Level Preferences */}
      <div
        data-testid="assistant-user-prefs-card"
        className="p-6 rounded-xl bg-slate-900/60 border border-slate-800/80 space-y-4"
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center space-x-2">
            <Sparkles className="w-5 h-5 text-emerald-400" />
            <h2 className="text-sm font-bold uppercase tracking-wider text-slate-200">
              Gemini Assistant Preferences
            </h2>
          </div>
          {userSaved && (
            <span className="text-xs text-emerald-400 font-medium flex items-center space-x-1">
              <Check className="w-3.5 h-3.5" />
              <span>Saved</span>
            </span>
          )}
          {savingUser && <Loader2 className="w-4 h-4 animate-spin text-emerald-400" />}
        </div>

        {!globalFeatureEnabled && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-950/40 p-3 text-xs text-amber-200">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
            <span>
              Gemini Assistant is currently disabled globally by platform configuration (<code>GEMINI_ASSISTANT_ENABLED=false</code>).
            </span>
          </div>
        )}

        {globalFeatureEnabled && !workspaceEnabled && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-950/40 p-3 text-xs text-amber-200">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
            <span>
              Gemini Assistant is currently disabled for this workspace by an administrator.
            </span>
          </div>
        )}

        <p className="text-xs text-slate-400">
          Choose your default model and thinking level for the embedded Gemini Assistant. Only models enabled by workspace admins are selectable.
        </p>

        <div className="grid sm:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label
              htmlFor="user-assistant-model-select"
              className="block text-xs font-semibold text-slate-200"
            >
              Preferred Model
            </label>
            <select
              id="user-assistant-model-select"
              data-testid="user-assistant-model-select"
              value={preferredModel}
              disabled={!isEffectivelyEnabled || savingUser}
              onChange={(e) => {
                const next = e.target.value as AssistantModelId;
                setPreferredModel(next);
                void saveUserPrefs({ model: next, thinking_level: thinkingLevel });
              }}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs font-mono text-emerald-300 focus:outline-none focus:border-emerald-500 disabled:opacity-50 cursor-pointer"
            >
              {ASSISTANT_MODEL_CATALOG.filter((m) =>
                enabledModels.includes(m.id as AssistantModelId)
              ).map((model) => (
                <option key={model.id} value={model.id}>
                  {model.label} ({model.id})
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="user-assistant-thinking-select"
              className="block text-xs font-semibold text-slate-200"
            >
              Thinking Level
            </label>
            <select
              id="user-assistant-thinking-select"
              data-testid="user-assistant-thinking-select"
              value={thinkingLevel}
              disabled={!isEffectivelyEnabled || savingUser}
              onChange={(e) => {
                const next = e.target.value as AssistantThinkingLevel;
                setThinkingLevel(next);
                void saveUserPrefs({ model: preferredModel, thinking_level: next });
              }}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs font-mono text-slate-100 focus:outline-none focus:border-emerald-500 disabled:opacity-50 cursor-pointer"
            >
              {ASSISTANT_THINKING_LEVELS.map((lvl) => (
                <option key={lvl} value={lvl}>
                  {lvl.charAt(0).toUpperCase() + lvl.slice(1)}
                </option>
              ))}
            </select>
          </div>
        </div>

        {userError && (
          <p role="alert" className="text-xs text-rose-300 bg-rose-950/50 border border-rose-500/40 rounded-lg p-2">
            {userError}
          </p>
        )}
      </div>

      {/* Admin-only Feature Kill Switch & Model Availability Controls */}
      {canManageWorkspace && (
        <div
          data-testid="assistant-admin-controls-card"
          className="p-6 rounded-xl bg-slate-900/60 border border-slate-800/80 space-y-5"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-2">
              <Shield className="w-5 h-5 text-sky-400" />
              <h2 className="text-sm font-bold uppercase tracking-wider text-slate-200">
                Gemini Assistant Controls (Admin)
              </h2>
            </div>
            <div className="flex items-center gap-2">
              {adminSaved && (
                <span className="text-xs text-emerald-400 font-medium flex items-center space-x-1">
                  <Check className="w-3.5 h-3.5" />
                  <span>Saved</span>
                </span>
              )}
              {savingAdmin && <Loader2 className="w-4 h-4 animate-spin text-sky-400" />}
            </div>
          </div>

          {/* Master Workspace Kill Switch */}
          <div className="p-4 rounded-lg bg-slate-950 border border-slate-800 flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <span className="text-xs font-semibold text-white">
                Enable Gemini Assistant for this Workspace
              </span>
              <p className="text-[11px] text-slate-400">
                Master switch to halt all AI requests and spend immediately across every project in this workspace.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={workspaceEnabled}
              aria-label="Enable Gemini Assistant for this workspace"
              data-testid="admin-assistant-master-toggle"
              disabled={savingAdmin}
              onClick={handleToggleWorkspaceEnabled}
              className={`w-11 h-6 shrink-0 flex items-center rounded-full p-1 transition-colors cursor-pointer disabled:opacity-50 ${
                workspaceEnabled ? 'bg-emerald-500' : 'bg-slate-700'
              }`}
            >
              <div
                className={`bg-white w-4 h-4 rounded-full shadow-md transform transition-transform ${
                  workspaceEnabled ? 'translate-x-5' : 'translate-x-0'
                }`}
              />
            </button>
          </div>

          {/* Available Model Toggles */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-slate-200">
                Available Models
              </h3>
              <span className="text-[10px] font-mono text-slate-400">
                {enabledModels.length} of {ASSISTANT_MODEL_CATALOG.length} enabled
              </span>
            </div>
            <div className="grid sm:grid-cols-2 gap-2.5">
              {ASSISTANT_MODEL_CATALOG.map((model) => {
                const isOn = enabledModels.includes(model.id as AssistantModelId);
                return (
                  <label
                    key={model.id}
                    className={`flex items-start gap-2.5 p-3 rounded-lg border transition-colors cursor-pointer ${
                      isOn
                        ? 'border-emerald-500/40 bg-emerald-950/20'
                        : 'border-slate-800 bg-slate-950/70 opacity-75'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={isOn}
                      disabled={savingAdmin}
                      data-testid={`admin-model-toggle-${model.id}`}
                      onChange={() => handleToggleModel(model.id as AssistantModelId)}
                      className="mt-0.5 h-4 w-4 rounded border-slate-700 bg-slate-900 text-emerald-500 focus:ring-emerald-500/30 shrink-0"
                    />
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-white">{model.label}</span>
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-300">
                          {model.tier}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-400 leading-snug">{model.description}</p>
                      <p className="text-[10px] font-mono text-slate-500">
                        {model.id} · ${model.inputPerMillionUsd}/1M in · ${model.outputPerMillionUsd}/1M out
                      </p>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>

          {adminError && (
            <p role="alert" className="text-xs text-rose-300 bg-rose-950/50 border border-rose-500/40 rounded-lg p-2">
              {adminError}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
