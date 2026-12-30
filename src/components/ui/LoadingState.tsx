import React from 'react';

export interface LoadingStateProps {
  label?: string;
  variant?: 'spinner' | 'skeleton' | 'fixture' | 'standings';
  rows?: number;
  minHeight?: string;
  className?: string;
}

export const LoadingState: React.FC<LoadingStateProps> = ({
  label = 'Loading...',
  variant = 'spinner',
  rows = 6,
  minHeight = 'min-h-[9.75rem]',
  className = '',
}) => {
  if (variant === 'skeleton') {
    return (
      <div className={`bg-theme-card border border-theme-subdued rounded-2xl p-4 space-y-2 animate-pulse font-sans ${className}`}>
        <div className="h-3 bg-theme-subtle rounded-lg w-1/3 mb-2" />
        {Array.from({ length: rows }).map((_, i) => (
          <div key={i} className="h-[1.5rem] bg-theme-subtle rounded-lg" />
        ))}
      </div>
    );
  }

  /* Phase 1 (quiet pitch): skeletons that mirror the real layout — same
     heights/radii as the surface they replace, so content doesn't jump.
     Rule: show a skeleton only when there is genuinely nothing cached. */
  if (variant === 'fixture') {
    return (
      <div
        className={`bg-theme-card border border-theme-subdued rounded-[20px] p-4 space-y-3 animate-pulse font-sans ${className}`}
        role="status"
        aria-live="polite"
        aria-label={label}
      >
        {/* League line */}
        <div className="h-3 bg-theme-subtle rounded-lg w-1/3" />
        {/* Team rows */}
        <div className="flex items-center gap-3">
          <div className="h-8 w-8 bg-theme-subtle rounded-full shrink-0" />
          <div className="h-3.5 bg-theme-subtle rounded-lg flex-1" />
        </div>
        <div className="flex items-center gap-3">
          <div className="h-8 w-8 bg-theme-subtle rounded-full shrink-0" />
          <div className="h-3.5 bg-theme-subtle rounded-lg flex-1" />
        </div>
        {/* Pick row */}
        <div className="h-10 bg-theme-subtle rounded-xl" />
      </div>
    );
  }

  if (variant === 'standings') {
    return (
      <div
        className={`bg-theme-card border border-theme-subdued rounded-[20px] p-4 space-y-2 animate-pulse font-sans ${className}`}
        role="status"
        aria-live="polite"
        aria-label={label}
      >
        {/* Header row */}
        <div className="flex items-center gap-3 pb-2 border-b border-theme-subdued">
          <div className="h-3 bg-theme-subtle rounded-lg w-8" />
          <div className="h-3 bg-theme-subtle rounded-lg flex-1" />
          <div className="h-3 bg-theme-subtle rounded-lg w-10" />
          <div className="h-3 bg-theme-subtle rounded-lg w-10" />
        </div>
        {/* 8 table rows */}
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="flex items-center gap-3 py-1">
            <div className="h-3.5 bg-theme-subtle rounded-lg w-8" />
            <div className="h-3.5 bg-theme-subtle rounded-lg flex-1" />
            <div className="h-3.5 bg-theme-subtle rounded-lg w-10" />
            <div className="h-3.5 bg-theme-subtle rounded-lg w-10" />
          </div>
        ))}
      </div>
    );
  }

  return (
    <div
      className={`bg-theme-card border border-theme-subdued rounded-2xl p-6 flex-1 ${minHeight} flex flex-col items-center justify-center text-center font-sans ${className}`}
      role="status"
      aria-live="polite"
    >
      <div className="w-6 h-6 rounded-full border-2 border-[var(--accent-default)] border-t-transparent animate-spin shrink-0 mx-auto" />
      <span className="mt-2.5 text-sm text-theme-sub font-medium">{label}</span>
    </div>
  );
};
