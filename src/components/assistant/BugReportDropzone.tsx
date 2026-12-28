'use client';

import React, { useRef, useState } from 'react';
import { ImagePlus, X, AlertCircle } from 'lucide-react';
import { cn } from '@digitalcanopy/ui/web';
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  MAX_ATTACHMENT_BYTES,
  type AssistantAttachment,
  type AssistantAttachmentMimeType,
} from '@/lib/assistant/types';

export interface BugReportDropzoneProps {
  attachments: AssistantAttachment[];
  onChange: (next: AssistantAttachment[]) => void;
  maxFiles?: number;
  disabled?: boolean;
  className?: string;
}

const ALLOWED_SET = new Set<string>(ALLOWED_ATTACHMENT_MIME_TYPES);

export function fileToAttachment(file: File): Promise<AssistantAttachment> {
  return new Promise((resolve, reject) => {
    if (!ALLOWED_SET.has(file.type)) {
      reject(new Error(`Unsupported file type "${file.type || file.name}". Use PNG, JPEG, or WebP.`));
      return;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      reject(new Error(`"${file.name}" exceeds the 5 MB limit.`));
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const base64Data = result.includes(',') ? result.split(',')[1] : result;
      resolve({
        mimeType: file.type as AssistantAttachmentMimeType,
        base64Data,
        name: file.name || `screenshot.${file.type.split('/')[1] || 'png'}`,
      });
    };
    reader.onerror = () => reject(new Error(`Failed to read "${file.name}".`));
    reader.readAsDataURL(file);
  });
}

export function BugReportDropzone({
  attachments,
  onChange,
  maxFiles = 5,
  disabled = false,
  className,
}: BugReportDropzoneProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleFiles = async (fileList: FileList | File[]) => {
    if (disabled) return;
    setError(null);
    const files = Array.from(fileList);
    if (files.length === 0) return;

    const remaining = maxFiles - attachments.length;
    if (remaining <= 0) {
      setError(`Maximum of ${maxFiles} screenshots reached.`);
      return;
    }

    const toProcess = files.slice(0, remaining);
    const added: AssistantAttachment[] = [];
    for (const file of toProcess) {
      try {
        const att = await fileToAttachment(file);
        added.push(att);
      } catch (err: any) {
        setError(err?.message || 'Could not attach image.');
      }
    }

    if (added.length > 0) {
      onChange([...attachments, ...added]);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageFiles = items
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((f): f is File => Boolean(f));

    if (imageFiles.length > 0) {
      e.preventDefault();
      void handleFiles(imageFiles);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (disabled) return;
    if (e.dataTransfer?.files?.length) {
      void handleFiles(e.dataTransfer.files);
    }
  };

  const handleRemove = (index: number) => {
    onChange(attachments.filter((_, i) => i !== index));
    setError(null);
  };

  return (
    <div
      className={cn('space-y-2', className)}
      onPaste={handlePaste}
      data-testid="bug-report-dropzone"
    >
      <div
        role="button"
        tabIndex={disabled ? -1 : 0}
        onClick={() => !disabled && inputRef.current?.click()}
        onKeyDown={(e) => {
          if (!disabled && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            inputRef.current?.click();
          }
        }}
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled) setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDrop}
        aria-label="Attach bug screenshot via click, drag-and-drop, or paste"
        className={cn(
          'flex items-center justify-center gap-2 rounded-lg border border-dashed px-3 py-2.5 text-xs transition-colors cursor-pointer min-h-[44px]',
          isDragging
            ? 'border-emerald-400 bg-emerald-950/40 text-emerald-200'
            : 'border-slate-700 bg-slate-900/70 text-slate-300 hover:border-slate-500 hover:text-white',
          disabled && 'opacity-50 cursor-not-allowed'
        )}
      >
        <ImagePlus className="w-4 h-4 text-emerald-400 shrink-0" />
        <span className="truncate">
          Drop, paste, or upload screenshot (PNG/JPEG/WebP, max 5 MB)
        </span>
        <input
          ref={inputRef}
          type="file"
          accept={ALLOWED_ATTACHMENT_MIME_TYPES.join(',')}
          multiple
          className="hidden"
          disabled={disabled}
          onChange={(e) => {
            if (e.target.files) {
              void handleFiles(e.target.files);
            }
            e.target.value = '';
          }}
        />
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-1.5 rounded-md border border-rose-500/40 bg-rose-950/60 px-2.5 py-1.5 text-[11px] text-rose-200"
        >
          <AlertCircle className="w-3.5 h-3.5 text-rose-300 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-2" data-testid="bug-attachment-previews">
          {attachments.map((att, idx) => (
            <div
              key={`${att.name || 'img'}-${idx}`}
              className="relative group w-16 h-16 rounded-lg overflow-hidden border border-slate-700 bg-slate-900 shrink-0"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`data:${att.mimeType};base64,${att.base64Data}`}
                alt={att.name || `Screenshot ${idx + 1}`}
                className="w-full h-full object-cover"
              />
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleRemove(idx);
                }}
                aria-label={`Remove ${att.name || `screenshot ${idx + 1}`}`}
                data-testid={`remove-attachment-${idx}`}
                className="absolute top-0.5 right-0.5 inline-flex items-center justify-center w-5 h-5 rounded-full bg-slate-950/90 text-slate-200 hover:text-white border border-slate-700 cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
