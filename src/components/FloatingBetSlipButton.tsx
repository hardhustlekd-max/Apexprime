import React from 'react';
import { Ticket } from 'lucide-react';

export interface FloatingBetSlipButtonProps {
  /** Number of selections currently in the slip. */
  count: number;
  /** Combined odds of the selections. */
  totalOdds: number;
  /** Opens the bet slip drawer. */
  onOpen: () => void;
}

/** Floating button with the selection count + total odds, shown while
 * selections exist and the drawer is closed. One tap opens the drawer.
 * Positioned above the mobile bottom dock; on desktop it sits bottom-right. */
export const FloatingBetSlipButton: React.FC<FloatingBetSlipButtonProps> = ({
  count,
  totalOdds,
  onOpen,
}) => {
  if (count <= 0) return null;

  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`Open bet slip, ${count} ${count === 1 ? 'selection' : 'selections'}, total odds ${totalOdds.toFixed(2)}`}
      className="fixed bottom-[calc(env(safe-area-inset-bottom)+4.5rem)] lg:bottom-6 right-3 lg:right-6 z-40 h-9 pl-3 pr-3.5 rounded-full bg-theme-primary text-theme-primary-text shadow-theme-md flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-primary)] active:scale-95 transition-transform"
    >
      <Ticket className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      <span className="text-xs font-bold tabular-nums whitespace-nowrap">
        Slip · {count}
      </span>
      <span aria-hidden="true" className="opacity-60 text-xs">·</span>
      <span className="text-xs font-bold tabular-nums whitespace-nowrap">
        {totalOdds.toFixed(2)}x
      </span>
    </button>
  );
};
