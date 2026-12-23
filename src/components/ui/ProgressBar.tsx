import React from 'react';

export interface ProgressBarProps {
  value: number;
  max?: number;
  size?: 'sm' | 'md' | 'lg';
  trackSurface?: 'card' | 'subtle';
  animated?: boolean;
  tone?: 'primary' | 'warning' | 'danger' | 'success';
  milestones?: number;
  className?: string;
}

const TONE_FILL_CLASSES: Record<NonNullable<ProgressBarProps['tone']>, string> = {
  primary: 'bg-theme-primary',
  warning: 'bg-theme-warning',
  danger: 'bg-theme-danger',
  success: 'bg-theme-success',
};

export const ProgressBar: React.FC<ProgressBarProps> = ({
  value,
  max = 100,
  size = 'md',
  trackSurface = 'subtle',
  animated = false,
  tone = 'primary',
  milestones = 0,
  className = '',
}) => {
  const pct = Math.min(100, Math.max(0, (value / max) * 100));
  const trackHeight = size === 'sm' ? 'h-1' : size === 'lg' ? 'h-2.5' : 'h-1.5';
  const trackBg = trackSurface === 'card' ? 'bg-theme-card' : 'bg-theme-subtle';
  const fillClass = TONE_FILL_CLASSES[tone];
  const hasTicks = milestones > 1;

  return (
    <div
      role="progressbar"
      aria-valuenow={Math.round(pct)}
      aria-valuemin={0}
      aria-valuemax={100}
      className={`relative w-full ${trackBg} ${
        size === 'lg' ? 'rounded-md border border-theme-subdued' : 'rounded-full'
      } ${trackHeight} overflow-hidden ${className}`}
    >
      <div
        className={`relative ${fillClass} h-full ${
          size === 'lg' ? 'rounded-[3px]' : 'rounded-full'
        } transition-[width] duration-300 ease-out overflow-hidden`}
        style={{ width: `${pct}%` }}
      >
        {animated && pct > 0 && pct < 100 && (
          <span
            aria-hidden="true"
            className="sync-progress-sheen pointer-events-none absolute inset-y-0 left-0 w-1/3 bg-gradient-to-r from-transparent via-white/30 to-transparent"
          />
        )}
      </div>

      {hasTicks &&
        Array.from({ length: milestones - 1 }, (_, i) => {
          const leftPct = ((i + 1) / milestones) * 100;
          return (
            <span
              key={i}
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 w-px bg-[var(--bg-card)]/60"
              style={{ left: `${leftPct}%` }}
            />
          );
        })}
    </div>
  );
};
