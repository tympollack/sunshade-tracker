'use client';

import React, { useState, useRef, useEffect } from 'react';
import { Copy, Check, Hash } from 'lucide-react';
import { copyToClipboard } from '@/lib/clipboard';

export interface CopyableRefIdProps {
  id: string;
  displayId?: string;
  showHash?: boolean;
  brackets?: boolean;
  className?: string;
  title?: string;
}

export function CopyableRefId({
  id,
  displayId,
  showHash = false,
  brackets = false,
  className = '',
  title = 'Click to copy ID',
}: CopyableRefIdProps) {
  const [copied, setCopied] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    };
  }, []);

  const handleCopy = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const ok = await copyToClipboard(id);
    if (ok) {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
      setCopied(true);
      timeoutRef.current = setTimeout(() => setCopied(false), 2000);
    }
  };

  const text = displayId || id;
  const renderedText = brackets ? `[${text}]` : text;
  const isTruncatable =
    (className.includes('truncate') || className.includes('min-w-0')) &&
    !className.includes('shrink-0');

  return (
    <button
      type="button"
      onClick={handleCopy}
      title={copied ? 'Copied!' : title}
      data-testid={`copyable-ref-id-${id}`}
      className={`inline-flex items-center space-x-0.5 font-mono cursor-pointer select-none transition-colors rounded px-1 py-0.5 -mx-1 group hover:bg-slate-800/80 ${
        isTruncatable ? 'min-w-0 max-w-full overflow-hidden ' : ''
      }${
        copied
          ? 'text-emerald-400 font-semibold'
          : `${className.includes('text-') ? '' : 'text-slate-400'} ${className.includes('hover:text-') ? '' : 'hover:text-emerald-400'}`
      } ${className}`}
    >
      {copied ? (
        <>
          <Check className="w-3 h-3 text-emerald-400 shrink-0" />
          <span className="text-emerald-400 text-[10px]">Copied!</span>
        </>
      ) : (
        <>
          {showHash && (
            <Hash className="w-2.5 h-2.5 text-slate-500 group-hover:text-emerald-400 shrink-0" />
          )}
          <span className={isTruncatable ? 'font-mono min-w-0 truncate' : `font-mono shrink-0 whitespace-nowrap ${className}`}>
            {renderedText}
          </span>
          <Copy className="w-2.5 h-2.5 opacity-0 group-hover:opacity-100 transition-opacity ml-0.5 text-slate-400 group-hover:text-emerald-400 shrink-0" />
        </>
      )}
    </button>
  );
}
