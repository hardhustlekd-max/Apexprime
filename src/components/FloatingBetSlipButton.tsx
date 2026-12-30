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

/**
 * Persistent slip affordance (section 4.1): a floating button with the
 * selection count + total odds, visible whenever selections exist. One tap
 * opens the drawer.
 *
 * WIRING (App.tsx, parent-owned): App already renders <BetSlipDrawer /> when
 * `betSelections.length > 0`. Hold slip visibility state at the App level:
 *
 *   const [isSlipOpen, setIsSlipOpen] = useState(false);
 *   const slipTotalOdds = betSelections.reduce((acc, s) => acc * Math.max(1.01, s.odds), 1.0);
 *   ...
 *   {betSelections.length > 0 && !isSlipOpen && (
 *     <FloatingBetSlipButton
 *       count={betSelections.length}
 *       totalOdds={slipTotalOdds}
 *       onOpen={() => setIsSlipOpen(true)}
 *     />
 *   )}
 *   {betSelections.length > 0 && (
 *     <BetSlipDrawer ... isOpen={isSlipOpen} ... />
 *   )}
 *
 * `BetSlipDrawer` accepts the optional `isOpen` prop (defaults to true, so
 * current behaviour is unchanged until App wires this up). Clear the flag
 * when the drawer is dismissed / a bet is placed (onBetPlaced already fires).
 * Positioned above the mobile bottom dock; on desktop it sits bottom-right.
 */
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
      className="fixed bottom-[calc(env(safe-area-inset-bottom)+4.5rem)] lg:bottom-6 right-3 lg:right-6 z-40 min-h-11 h-11 pl-3.5 pr-4 rounded-full bg-theme-primary text-theme-primary-text shadow-theme-md flex items-center gap-2 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-primary)] active:scale-95 transition-transform"
    >
      <Ticket className="w-4 h-4 shrink-0" aria-hidden="true" />
      <span className="text-sm font-bold tabular-nums whitespace-nowrap">
        Slip · {count}
      </span>
      <span aria-hidden="true" className="opacity-60 text-sm">·</span>
      <span className="font-mono text-sm font-bold tabular-nums whitespace-nowrap">
        {totalOdds.toFixed(2)}x
      </span>
    </button>
  );
};
