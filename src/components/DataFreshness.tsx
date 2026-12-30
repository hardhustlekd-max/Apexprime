import React from 'react';
import { formatUpdatedAgo } from '../core/clientCache.js';

/**
 * DataFreshness — "Updated Xm ago" + Stale badge (UI caching plan §5).
 * Shown in view headers; tapping it (or pull-to-refresh) refreshes only
 * that view. Never a spinner: cached content stays visible underneath.
 */
export const DataFreshnessBadge: React.FC<{
  updatedAt: number | null | undefined;
  stale?: boolean;
  updating?: boolean;
  onRefresh?: () => void;
}> = ({ updatedAt, stale = false, updating = false, onRefresh }) => {
  const label = updatedAt ? `Updated ${formatUpdatedAgo(updatedAt)}` : 'Not loaded yet';
  return (
    <button
      type="button"
      onClick={onRefresh}
      title={onRefresh ? 'Tap to refresh this view' : label}
      className="inline-flex items-center gap-1.5 rounded-full border border-theme-subdued bg-theme-glass px-2 py-0.5 text-[11px] text-theme-muted hover:text-theme-primary"
    >
      <span aria-hidden="true" className={updating ? 'animate-pulse' : ''}>
        {updating ? '↻' : '●'}
      </span>
      <span>{updating ? 'Updating…' : label}</span>
      {stale && !updating && (
        <span className="rounded-full bg-amber-500/20 px-1.5 py-px text-[10px] font-semibold text-amber-400">
          Stale
        </span>
      )}
    </button>
  );
};
