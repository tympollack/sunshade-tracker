'use client';

import React, { useState, useCallback, useRef, useEffect } from 'react';
import { FolderPlus, Loader2 } from 'lucide-react';
import { Modal } from '@digitalcanopy/ui/web';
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

const CREATE_PROJECT_FORM_ID = 'create-project-modal-form';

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

  // Track previous open state & default tier cleanly without setState-in-effect
  const [prevIsOpen, setPrevIsOpen] = useState(isOpen);
  if (isOpen !== prevIsOpen) {
    setPrevIsOpen(isOpen);
    if (isOpen) {
      setName('');
      setSlug('');
      setDescription('');
      setSlugManuallyEdited(false);
      setServiceTier(defaultServiceTier);
      setError('');
    }
  }

  // Keep refs fresh so handleClose stays referentially stable for Modal's focus-management effect
  const isSubmittingRef = useRef(isSubmitting);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    isSubmittingRef.current = isSubmitting;
    onCloseRef.current = onClose;
  }, [isSubmitting, onClose]);

  const resetForm = useCallback(() => {
    setName('');
    setSlug('');
    setDescription('');
    setSlugManuallyEdited(false);
    setServiceTier(defaultServiceTier);
    setError('');
  }, [defaultServiceTier]);

  const handleClose = useCallback(() => {
    if (isSubmittingRef.current) return;
    setName('');
    setSlug('');
    setDescription('');
    setSlugManuallyEdited(false);
    setError('');
    onCloseRef.current();
  }, []);

  const handleNameChange = (val: string) => {
    setName(val);
    if (!slugManuallyEdited) {
      setSlug(slugifyProject(val));
    }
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
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to create project.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      title="Create New Project"
      subtitle={`Workspace @${tenantSlug}`}
      icon={
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-amber-500/30 bg-amber-500/10 text-amber-400">
          <FolderPlus className="w-4 h-4" />
        </div>
      }
      size="lg"
      testID="create-project-modal"
      closeAriaLabel="Close create project modal"
      closeOnBackdropClick={!isSubmitting}
      closeOnEscape={!isSubmitting}
      backdropClassName="bg-slate-950/80 p-3 sm:p-6"
      className="max-w-3xl max-h-[calc(100dvh-2rem)] bg-slate-900 border-slate-800 text-slate-100 shadow-black/60"
      headerClassName="border-slate-800 bg-slate-900/95 px-5 py-4"
      bodyClassName="px-5 py-5"
      footerClassName="border-slate-800 bg-slate-900/95 px-5 py-3.5"
      footer={
        <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 w-full">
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
            form={CREATE_PROJECT_FORM_ID}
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
      }
    >
      <form id={CREATE_PROJECT_FORM_ID} onSubmit={handleSubmit} className="space-y-5">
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
      </form>
    </Modal>
  );
}
