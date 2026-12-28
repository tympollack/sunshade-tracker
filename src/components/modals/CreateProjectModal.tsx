'use client';

import React, { useState, useEffect } from 'react';
import { X, FolderPlus, Loader2 } from 'lucide-react';
import type { Project, ServiceTierLevel } from '@/types/tracker';
import {
  DEFAULT_SERVICE_TIER,
  SERVICE_TIER_DEFAULT_SLA_HOURS,
} from '@/lib/dynamic-schema';
import { SCHEMA_TEMPLATES } from '@/lib/schema-templates';
import { ServiceTierSelector } from '@/components/onboarding/ServiceTierSelector';

function slugifyProject(str: string): string {
  return str
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .substring(0, 40);
}

export interface CreateProjectModalProps {
  isOpen: boolean;
  tenantSlug: string;
  defaultServiceTier?: ServiceTierLevel;
  onClose: () => void;
  onCreated: (project: Project) => void | Promise<void>;
}

export function CreateProjectModal({
  isOpen,
  tenantSlug,
  defaultServiceTier = DEFAULT_SERVICE_TIER,
  onClose,
  onCreated,
}: CreateProjectModalProps) {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  const [slugManuallyEdited, setSlugManuallyEdited] = useState(false);
  const [serviceTier, setServiceTier] = useState<ServiceTierLevel>(defaultServiceTier);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    setServiceTier(defaultServiceTier);
    setError('');
  }, [isOpen, defaultServiceTier]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isSubmitting, onClose]);

  if (!isOpen) return null;

  const handleNameChange = (val: string) => {
    setName(val);
    if (!slugManuallyEdited) {
      setSlug(slugifyProject(val));
    }
  };

  const resetForm = () => {
    setName('');
    setSlug('');
    setDescription('');
    setSlugManuallyEdited(false);
    setServiceTier(defaultServiceTier);
    setError('');
  };

  const handleClose = () => {
    if (isSubmitting) return;
    resetForm();
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !slug.trim()) {
      setError('Project name and slug are required.');
      return;
    }

    setIsSubmitting(true);
    setError('');

    try {
      const payload = {
        name: name.trim(),
        slug: slug.trim(),
        description: description.trim() || null,
        settings: {
          ...SCHEMA_TEMPLATES[0].settings,
          service_tier: serviceTier,
          support_sla_hours: SERVICE_TIER_DEFAULT_SLA_HOURS[serviceTier],
          onboarding_status: 'discovery_pending' as const,
        },
      };

      const res = await fetch('/api/v1/projects', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'x-tenant-slug': tenantSlug,
        },
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.project) {
        setError(data.error || 'Failed to create project.');
        return;
      }

      resetForm();
      await onCreated(data.project);
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Failed to create project.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-3 sm:p-6 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-project-modal-title"
      data-testid="create-project-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div className="relative w-full max-w-3xl max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-2xl border border-slate-800 bg-slate-900 shadow-2xl shadow-black/60">
        {/* Header */}
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-slate-800 bg-slate-900/95 backdrop-blur px-5 py-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-amber-500/30 bg-amber-500/10 text-amber-400">
              <FolderPlus className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2
                id="create-project-modal-title"
                className="text-sm sm:text-base font-bold text-white truncate"
              >
                Create New Project
              </h2>
              <p className="text-xs text-slate-400 truncate">
                Workspace @{tenantSlug}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            disabled={isSubmitting}
            aria-label="Close create project modal"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white transition-colors disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="p-5 space-y-5">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            <div className="space-y-1.5">
              <label
                htmlFor="create-project-name"
                className="text-xs font-semibold text-slate-300"
              >
                Project Name
              </label>
              <input
                id="create-project-name"
                type="text"
                placeholder="e.g. Core Platform"
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
                required
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-amber-500 transition-colors"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="create-project-slug"
                className="text-xs font-semibold text-slate-300"
              >
                Project Slug
              </label>
              <input
                id="create-project-slug"
                type="text"
                placeholder="e.g. core-platform"
                value={slug}
                onChange={(e) => {
                  setSlugManuallyEdited(true);
                  setSlug(e.target.value);
                }}
                required
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-sm font-mono text-amber-300 placeholder-slate-500 focus:outline-none focus:border-amber-500 transition-colors"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="create-project-description"
              className="text-xs font-semibold text-slate-300"
            >
              Description <span className="text-slate-500 font-normal">(optional)</span>
            </label>
            <input
              id="create-project-description"
              type="text"
              placeholder="Short description of this project's scope"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-amber-500 transition-colors"
            />
          </div>

          {/* Service & Support Tier selector */}
          <ServiceTierSelector
            value={serviceTier}
            onChange={setServiceTier}
            disabled={isSubmitting}
            idPrefix="modal-service-tier"
          />

          {error && (
            <p
              role="alert"
              className="text-xs text-red-400 bg-red-950/40 border border-red-800/40 rounded-lg px-3 py-2"
            >
              {error}
            </p>
          )}

          {/* Footer actions */}
          <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 pt-2 border-t border-slate-800">
            <button
              type="button"
              onClick={handleClose}
              disabled={isSubmitting}
              className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting || !name.trim() || !slug.trim()}
              data-testid="create-project-submit"
              className="px-5 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center justify-center gap-1.5 transition-colors disabled:opacity-50"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Creating…</span>
                </>
              ) : (
                <span>Create Project</span>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
