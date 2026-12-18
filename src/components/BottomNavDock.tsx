import React from 'react';
import { Calendar, Award, Trophy, History, Ticket } from 'lucide-react';

interface BottomNavDockProps {
  activeTab: 'FIXTURES' | 'ACCAS' | 'STANDINGS' | 'HISTORY' | 'BETS';
  onSelectTab: (tab: 'FIXTURES' | 'ACCAS' | 'STANDINGS' | 'HISTORY' | 'BETS') => void;
}

const NAV_ITEMS = [
  { id: 'FIXTURES' as const, label: 'Today', icon: Calendar, ariaLabel: 'Home and Fixtures' },
  { id: 'ACCAS' as const, label: 'Tips', icon: Award, ariaLabel: 'Featured Tips' },
  { id: 'STANDINGS' as const, label: 'Table', icon: Trophy, ariaLabel: 'League Standings' },
  { id: 'HISTORY' as const, label: 'History', icon: History, ariaLabel: 'Prediction History' },
  { id: 'BETS' as const, label: 'Bets', icon: Ticket, ariaLabel: 'My Bets & Slips' },
];

export const BottomNavDock: React.FC<BottomNavDockProps> = React.memo(({
  activeTab,
  onSelectTab,
}) => {
  return (
    <nav
      aria-label="Mobile navigation"
      className="fixed bottom-0 inset-x-0 z-40 lg:hidden pb-[env(safe-area-inset-bottom)] bg-theme-glass border-t border-theme-subdued transition-colors font-sans"
    >
      <div className="max-w-lg mx-auto grid grid-cols-5 h-[3.5rem] px-1 w-full">
        {NAV_ITEMS.map(({ id, label, icon: Icon, ariaLabel }) => {
          const isActive = activeTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => onSelectTab(id)}
              aria-current={isActive ? 'page' : undefined}
              aria-label={ariaLabel}
              className={`flex flex-col items-center justify-center gap-1 px-1 transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent active:scale-95 ${
                isActive
                  ? 'text-theme-primary font-semibold'
                  : 'text-theme-dim hover:text-theme-main font-medium'
              }`}
            >
              <Icon className="w-[1.125rem] h-[1.125rem] shrink-0" strokeWidth={isActive ? 2.15 : 1.75} />
              <span className="text-[0.6875rem] leading-none tracking-[-0.005em] truncate max-w-full">
                {label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
});
