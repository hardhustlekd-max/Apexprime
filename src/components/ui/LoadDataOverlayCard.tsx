import React from 'react';
import { Database, Loader2 } from 'lucide-react';
import { Button } from './Button.js';

export interface LoadDataOverlayCardProps {
  isOpen: boolean;
  isLoading?: boolean;
  disabled?: boolean;
  canEnable?: boolean;
  title?: string;
  subtitle?: string;
  actionLabel?: string;
  onEnableLoadData: () => void;
  secondaryAction?: {
    label: string;
    onClick: () => void;
  };
}

export const LoadDataOverlayCard: React.FC<LoadDataOverlayCardProps> = React.memo(({
  isOpen,
  isLoading = false,
  disabled = false,
  canEnable = true,
  title = 'Load Data Switched Off',
  subtitle,
  actionLabel = 'Load Data ON',
  onEnableLoadData,
  secondaryAction,
}) => {
  if (!isOpen) return null;

  if (isLoading) {
    return (
      <div
        role="status"
        aria-live="polite"
        aria-label="Loading data"
        className="fixed inset-0 top-[2.625rem] z-30 bg-transparent pointer-events-none flex items-center justify-center p-4 pb-20 lg:pb-4"
      >
        <div className="inline-flex items-center gap-2.5 text-sm font-medium text-theme-main">
          <Loader2 className="w-5 h-5 animate-spin text-theme-primary stroke-[2.5]" />
          <span>Loading data...</span>
        </div>
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-live="polite"
      aria-label={title}
      className="fixed inset-0 top-[2.625rem] z-30 bg-theme-overlay flex items-center justify-center p-4 pb-20 lg:pb-4 popup-backdrop-enter"
    >
      <div className="bg-theme-glass border border-theme-accent shadow-theme-md rounded-3xl px-7 py-6 flex flex-col items-center gap-3 text-center max-w-xs w-full font-sans popup-card-enter">
        <div className="w-11 h-11 rounded-2xl flex items-center justify-center transition-colors duration-150 bg-theme-primary-subtle text-theme-primary border border-theme-accent">
          <Database className="w-5 h-5 stroke-[2.25]" />
        </div>

        <div className="space-y-1">
          <span className="text-base font-bold text-theme-main tracking-[-0.015em] leading-snug block">
            {title}
          </span>
          {subtitle && (
            <p className="text-xs text-theme-sub leading-relaxed">{subtitle}</p>
          )}
        </div>

        {canEnable ? (
          <div className="flex flex-col gap-2 w-full mt-0.5">
            <Button
              id="banner-load-data-toggle-btn"
              variant="primary"
              size="sm"
              onClick={onEnableLoadData}
              disabled={disabled}
              fullWidth
            >
              <span>{actionLabel}</span>
            </Button>
            {secondaryAction && (
              <Button
                variant="secondary"
                size="sm"
                onClick={secondaryAction.onClick}
                disabled={disabled}
                fullWidth
              >
                <span>{secondaryAction.label}</span>
              </Button>
            )}
          </div>
        ) : (
          <span className="text-xs text-theme-sub">
            An administrator can enable data loading in Settings.
          </span>
        )}
      </div>
    </div>
  );
});

LoadDataOverlayCard.displayName = 'LoadDataOverlayCard';
