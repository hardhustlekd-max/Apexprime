import React from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { AppLogo } from './AppLogo.js';
import { Button } from './Button.js';

export type ServerWakeStage =
  | 'connecting'
  | 'starting'
  | 'auth'
  | 'database'
  | 'warming'
  | 'syncing'
  | 'ready'
  | 'degraded';

export interface ServerWakeOverlayProps {
  isOpen: boolean;
  stage?: ServerWakeStage;
  elapsedSeconds?: number;
  onRetry?: () => void;
}

const STAGE_COPY: Record<ServerWakeStage, { title: string; subtitle: string }> = {
  connecting: {
    title: 'Waiting for server to wake…',
    subtitle: 'Reconnecting after idle sleep.',
  },
  starting: {
    title: 'Waiting for server to wake…',
    subtitle: 'Starting server runtime.',
  },
  auth: {
    title: 'Waiting for server to wake…',
    subtitle: 'Preparing session services.',
  },
  database: {
    title: 'Loading data from volume…',
    subtitle: 'Waiting for Railway volume and database to be ready.',
  },
  warming: {
    title: 'Loading data from volume…',
    subtitle: 'Warming matches and prediction index.',
  },
  syncing: {
    title: 'Loading latest data…',
    subtitle: 'Syncing fixtures, odds, and predictions.',
  },
  ready: {
    title: 'Server is ready',
    subtitle: 'Loading workspace…',
  },
  degraded: {
    title: 'Server woke with a notice',
    subtitle: 'Loading available data…',
  },
};

export const ServerWakeOverlay: React.FC<ServerWakeOverlayProps> = React.memo(
  ({ isOpen, stage = 'connecting', elapsedSeconds = 0, onRetry }) => {
    if (!isOpen) return null;

    const copy = STAGE_COPY[stage] ?? STAGE_COPY.connecting;
    const showRetry = Boolean(onRetry) && elapsedSeconds >= 25;

    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-live="polite"
        aria-label={copy.title}
        className="fixed inset-0 z-[200] bg-theme-overlay backdrop-blur-sm flex items-center justify-center p-5 popup-backdrop-enter"
      >
        <div className="bg-theme-card border border-theme-subdued shadow-theme-md rounded-2xl px-7 py-7 flex flex-col items-center gap-4 text-center max-w-xs w-full font-sans popup-card-enter">
          <div className="relative flex items-center justify-center">
            <AppLogo size={56} title="Apex predictions" />
          </div>

          <div className="space-y-1.5">
            <div className="inline-flex items-center justify-center gap-2 text-base font-bold text-theme-main tracking-[-0.015em] leading-snug">
              <Loader2 className="w-4 h-4 animate-spin text-theme-primary shrink-0 stroke-[2.5]" />
              <span>{copy.title}</span>
            </div>
            <p className="text-xs text-theme-sub leading-relaxed">{copy.subtitle}</p>
          </div>

          {elapsedSeconds >= 3 && (
            <span className="text-[11px] font-medium text-theme-muted tabular-nums">
              {elapsedSeconds}s elapsed
            </span>
          )}

          {showRetry && (
            <Button
              variant="secondary"
              size="sm"
              onClick={onRetry}
              fullWidth
            >
              <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
              <span>Check again</span>
            </Button>
          )}
        </div>
      </div>
    );
  }
);

ServerWakeOverlay.displayName = 'ServerWakeOverlay';
