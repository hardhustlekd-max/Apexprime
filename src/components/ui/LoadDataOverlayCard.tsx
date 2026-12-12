import React from 'react';
import { Database, Loader2 } from 'lucide-react';
import { Button } from './Button.js';

export interface LoadDataOverlayCardProps {
  isOpen: boolean;
  isLoading?: boolean;
  disabled?: boolean;
  canEnable?: boolean;
  title?: string;
  onEnableLoadData: () => void;
}

export const LoadDataOverlayCard: React.FC<LoadDataOverlayCardProps> = React.memo(({
  isOpen,
  isLoading = false,
  disabled = false,
  canEnable = true,
  title = 'Load Data Switched Off',
  onEnableLoadData,
}) => {
  if (!isOpen) return null;

  return (
    <div
      role={isLoading ? 'status' : 'dialog'}
      aria-live="polite"
      aria-label={isLoading ? 'Loading data' : title}
      className="fixed inset-0 top-[2.625rem] z-30 pointer-events-none flex items-center justify-center p-4 pb-20 lg:pb-4"
    >
      <div className="pointer-events-auto bg-theme-glass border border-theme-accent shadow-theme-md rounded-3xl px-7 py-6 flex flex-col items-center gap-3 text-center max-w-xs w-full font-sans popup-card-enter">
        <div
          className={`w-11 h-11 rounded-2xl flex items-center justify-center transition-colors duration-150 ${
            isLoading
              ? 'bg-theme-primary text-theme-primary-text'
              : 'bg-theme-primary-subtle text-theme-primary border border-theme-accent'
          }`}
        >
          {isLoading ? (
            <Loader2 className="w-5 h-5 animate-spin stroke-[2.5]" />
          ) : (
            <Database className="w-5 h-5 stroke-[2.25]" />
          )}
        </div>

        <span className="text-base font-bold text-theme-main tracking-[-0.015em] leading-snug">
          {isLoading ? 'Loading Data...' : title}
        </span>

        {!isLoading && (
          canEnable ? (
            <Button
              id="banner-load-data-toggle-btn"
              variant="primary"
              size="sm"
              onClick={onEnableLoadData}
              disabled={disabled}
              className="mt-0.5"
            >
              <span>Load Data ON</span>
            </Button>
          ) : (
            <span className="text-xs text-theme-sub">
              An administrator can enable data loading in Settings.
            </span>
          )
        )}
      </div>
    </div>
  );
});

LoadDataOverlayCard.displayName = 'LoadDataOverlayCard';
