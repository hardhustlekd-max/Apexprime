import React from 'react';
import { Ban, Star, Terminal, Trophy } from 'lucide-react';
import {
  formatFavoriteLeagueDisplayName,
  isLeagueFavorited,
  toggleFavoriteLeague,
  useFavoriteLeagues,
} from '../core/favoriteLeagues.js';
import { FavoriteStarButton } from './ui/index.js';

interface DesktopSidebarProps {
  activeTab: 'FIXTURES' | 'ACCAS' | 'STANDINGS' | 'HISTORY' | 'BETS';
  onSelectTab: (tab: 'FIXTURES' | 'ACCAS' | 'STANDINGS' | 'HISTORY' | 'BETS') => void;
  selectedLeague: string;
  onSelectLeague: (league: string) => void;
  onOpenTerminal?: () => void;
  onOpenLeagueModal: () => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  totalMatchesCount?: number;
  liveMatchesCount?: number;
  topWinningCount?: number;
  mostLosingCount?: number;
}

const POPULAR_LEAGUES = [
  { code: 'E0', name: 'Premier League', country: 'England' },
  { code: 'SP1', name: 'La Liga', country: 'Spain' },
  { code: 'I1', name: 'Serie A', country: 'Italy' },
  { code: 'D1', name: 'Bundesliga', country: 'Germany' },
  { code: 'F1', name: 'Ligue 1', country: 'France' },
  { code: 'UCL', name: 'Champions League', country: 'Europe' },
];

export const DesktopSidebar: React.FC<DesktopSidebarProps> = React.memo(({
  activeTab,
  onSelectTab,
  selectedLeague,
  onSelectLeague,
  onOpenTerminal,
  onOpenLeagueModal,
  theme,
  onToggleTheme,
  totalMatchesCount = 0,
  liveMatchesCount = 0,
  topWinningCount = 0,
  mostLosingCount = 0,
}) => {
  const favorites = useFavoriteLeagues();

  const handleChooseLeague = (code: string) => {
    onSelectLeague(code);
    if (activeTab !== 'FIXTURES' && activeTab !== 'STANDINGS') {
      onSelectTab('FIXTURES');
    }
  };

  return (
    <aside className="w-[12.25rem] shrink-0 hidden lg:flex flex-col h-[calc(100vh-2.625rem)] sticky top-[2.625rem] bg-theme-glass border-r border-theme-subdued z-20 select-none overflow-y-auto no-scrollbar justify-between font-sans">
      <div className="p-2.5 space-y-4">
        {/* Primary Navigation Sections */}
        <nav aria-label="Workspace navigation" className="space-y-0.5">
          <p className="px-2.5 text-2xs font-medium uppercase tracking-[0.06em] text-theme-dim mb-1">
            Navigation
          </p>

          <button
            type="button"
            onClick={() => onSelectTab('FIXTURES')}
            className={`w-full h-[2rem] flex items-center justify-between px-2.5 rounded-xl text-sm transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
              activeTab === 'FIXTURES'
                ? 'bg-theme-primary text-theme-primary-text font-semibold'
                : 'text-theme-sub hover:bg-theme-subtle hover:text-theme-main font-medium'
            }`}
          >
            <span className="truncate whitespace-nowrap">Predictions &amp; Live</span>
            {liveMatchesCount > 0 ? (
              <span className={`h-[1.125rem] min-w-[1.25rem] px-1.5 rounded-md inline-flex items-center justify-center text-2xs leading-none tabular-nums font-semibold shrink-0 ${
                activeTab === 'FIXTURES'
                  ? 'bg-black/20 text-theme-primary-text'
                  : 'bg-theme-primary text-theme-primary-text'
              }`}>
                {liveMatchesCount}
              </span>
            ) : totalMatchesCount > 0 ? (
              <span className={`text-xs font-normal tabular-nums shrink-0 ${
                activeTab === 'FIXTURES' ? 'opacity-90' : 'text-theme-dim'
              }`}>
                {totalMatchesCount}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            onClick={() => onSelectTab('ACCAS')}
            className={`w-full h-[2rem] flex items-center justify-between px-2.5 rounded-xl text-sm transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
              activeTab === 'ACCAS'
                ? 'bg-theme-primary text-theme-primary-text font-semibold'
                : 'text-theme-sub hover:bg-theme-subtle hover:text-theme-main font-medium'
            }`}
          >
            <span className="truncate whitespace-nowrap">Accumulators</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectTab('STANDINGS')}
            className={`w-full h-[2rem] flex items-center justify-between px-2.5 rounded-xl text-sm transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
              activeTab === 'STANDINGS'
                ? 'bg-theme-primary text-theme-primary-text font-semibold'
                : 'text-theme-sub hover:bg-theme-subtle hover:text-theme-main font-medium'
            }`}
          >
            <span className="truncate whitespace-nowrap">Standings Table</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectTab('HISTORY')}
            className={`w-full h-[2rem] flex items-center justify-between px-2.5 rounded-xl text-sm transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
              activeTab === 'HISTORY'
                ? 'bg-theme-primary text-theme-primary-text font-semibold'
                : 'text-theme-sub hover:bg-theme-subtle hover:text-theme-main font-medium'
            }`}
          >
            <span className="truncate whitespace-nowrap">Prediction History</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectTab('BETS')}
            className={`w-full h-[2rem] flex items-center justify-between px-2.5 rounded-xl text-sm transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
              activeTab === 'BETS'
                ? 'bg-theme-primary text-theme-primary-text font-semibold'
                : 'text-theme-sub hover:bg-theme-subtle hover:text-theme-main font-medium'
            }`}
          >
            <span className="truncate whitespace-nowrap">My Bets</span>
          </button>
        </nav>

        {/* Favorite Leagues Section */}
        <div className="space-y-1 pt-2.5 border-t border-theme-subdued">
          <div className="flex items-center justify-between px-2.5 mb-1">
            <span className="text-2xs font-medium uppercase tracking-[0.06em] text-theme-dim">
              Favorites
            </span>
            {favorites.length > 0 && (
              <span className="text-2xs tabular-nums text-theme-sub font-medium">
                {favorites.length}
              </span>
            )}
          </div>

          {favorites.length === 0 ? (
            <button
              type="button"
              onClick={onOpenLeagueModal}
              className="w-full px-2.5 py-1.5 rounded-xl text-left text-xs text-theme-sub hover:text-theme-main hover:bg-theme-subtle transition-colors cursor-pointer flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
            >
              <Star strokeWidth={1.9} className="w-3 h-3 text-theme-dim shrink-0" />
              <span className="truncate">Star leagues to pin</span>
            </button>
          ) : (
            <div className="space-y-0.5">
              <button
                type="button"
                onClick={() => {
                  onSelectLeague(selectedLeague === 'FAVORITES' ? 'ALL' : 'FAVORITES');
                  if (activeTab !== 'FIXTURES') onSelectTab('FIXTURES');
                }}
                className={`w-full h-[1.875rem] flex items-center justify-between px-2.5 rounded-xl text-sm transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  selectedLeague === 'FAVORITES'
                    ? 'bg-theme-primary-subtle text-theme-primary font-semibold'
                    : 'text-theme-main hover:bg-theme-subtle font-medium'
                }`}
              >
                <span className="inline-flex items-center gap-1.5 min-w-0">
                  <Star strokeWidth={1.9} className="w-3 h-3 fill-current text-theme-primary shrink-0" />
                  <span className="truncate">All Favorites</span>
                </span>
                <span className="text-2xs tabular-nums text-theme-sub shrink-0">
                  {favorites.length}
                </span>
              </button>

              {favorites.map((fav) => {
                const isSelected = selectedLeague.toUpperCase() === fav.code.toUpperCase();
                const displayLabel = formatFavoriteLeagueDisplayName(fav);
                return (
                  <div
                    key={`fav-${fav.code}-${fav.name}`}
                    className={`group flex items-center justify-between gap-1 rounded-xl pr-1 transition-colors ${
                      isSelected
                        ? 'bg-theme-primary-subtle'
                        : 'hover:bg-theme-subtle'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => handleChooseLeague(fav.code)}
                      title={displayLabel}
                      className={`flex-1 min-w-0 h-[1.875rem] flex items-center pl-2.5 pr-1 rounded-lg text-sm text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                        isSelected
                          ? 'text-theme-primary font-semibold'
                          : 'text-theme-sub group-hover:text-theme-main font-normal'
                      }`}
                    >
                      <span className="truncate">{fav.name}</span>
                    </button>
                    <FavoriteStarButton
                      isFavorite={true}
                      size="xs"
                      label={fav.name}
                      onToggle={() => toggleFavoriteLeague(fav)}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Popular Competitions Quick Selector */}
        <div className="space-y-1 pt-2.5 border-t border-theme-subdued">
          <div className="flex items-center justify-between px-2.5 mb-1">
            <span className="text-2xs font-medium uppercase tracking-[0.06em] text-theme-dim">
              Competitions
            </span>
            <button
              type="button"
              onClick={onOpenLeagueModal}
              className="h-[1.375rem] px-2 text-xs text-theme-primary hover:underline cursor-pointer font-medium inline-flex items-center whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent rounded-md"
            >
              <span>All</span>
            </button>
          </div>

          <div className="space-y-0.5">
            <button
              type="button"
              onClick={() => handleChooseLeague('ALL')}
              className={`w-full h-[1.875rem] flex items-center justify-between px-2.5 rounded-xl text-sm transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                selectedLeague === 'ALL'
                  ? 'bg-theme-primary-subtle text-theme-primary font-semibold'
                  : 'text-theme-sub hover:bg-theme-subtle hover:text-theme-main font-normal'
              }`}
            >
              <span className="truncate">All Matches</span>
              {selectedLeague === 'ALL' && (
                <span className="w-1.5 h-1.5 rounded-full bg-theme-primary shrink-0" />
              )}
            </button>

            {(topWinningCount > 0 || selectedLeague === 'TOP_WINNING') && (
              <button
                type="button"
                onClick={() =>
                  handleChooseLeague(selectedLeague === 'TOP_WINNING' ? 'ALL' : 'TOP_WINNING')
                }
                className={`w-full h-[1.875rem] flex items-center justify-between px-2.5 rounded-xl text-sm transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  selectedLeague === 'TOP_WINNING'
                    ? 'bg-theme-primary-subtle text-theme-primary font-semibold'
                    : 'text-theme-main hover:bg-theme-subtle font-medium'
                }`}
                title="Leagues with top win results in Prediction History"
              >
                <span className="inline-flex items-center gap-1.5 min-w-0">
                  <Trophy strokeWidth={2} className="w-3 h-3 text-theme-success shrink-0" />
                  <span className="truncate">Top Winning</span>
                </span>
                <span className="text-2xs tabular-nums text-theme-sub shrink-0">
                  {topWinningCount}
                </span>
              </button>
            )}

            {(mostLosingCount > 0 || selectedLeague === 'EXCLUDE_LOSING') && (
              <button
                type="button"
                onClick={() =>
                  handleChooseLeague(selectedLeague === 'EXCLUDE_LOSING' ? 'ALL' : 'EXCLUDE_LOSING')
                }
                className={`w-full h-[1.875rem] flex items-center justify-between px-2.5 rounded-xl text-sm transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  selectedLeague === 'EXCLUDE_LOSING'
                    ? 'bg-theme-primary-subtle text-theme-primary font-semibold'
                    : 'text-theme-main hover:bg-theme-subtle font-medium'
                }`}
                title="Exclude most losing leagues from Prediction History"
              >
                <span className="inline-flex items-center gap-1.5 min-w-0">
                  <Ban strokeWidth={2} className="w-3 h-3 text-theme-danger shrink-0" />
                  <span className="truncate">Excl. Losing</span>
                </span>
                <span className="text-2xs tabular-nums text-theme-sub shrink-0">
                  {mostLosingCount}
                </span>
              </button>
            )}

            {POPULAR_LEAGUES.map((league) => {
              const isSelected = selectedLeague.toUpperCase() === league.code.toUpperCase();
              const isFav = isLeagueFavorited(league.code, `${league.country}: ${league.name}`, favorites, league.country);
              return (
                <div
                  key={league.code}
                  className={`group flex items-center justify-between gap-1 rounded-xl pr-1 transition-colors ${
                    isSelected
                      ? 'bg-theme-primary-subtle'
                      : 'hover:bg-theme-subtle'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => handleChooseLeague(league.code)}
                    className={`flex-1 min-w-0 h-[1.875rem] flex items-center pl-2.5 pr-1 rounded-lg text-sm text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                      isSelected
                        ? 'text-theme-primary font-semibold'
                        : 'text-theme-sub group-hover:text-theme-main font-normal'
                    }`}
                  >
                    <span className="truncate">{league.name}</span>
                  </button>
                  <FavoriteStarButton
                    isFavorite={isFav}
                    size="xs"
                    label={league.name}
                    onToggle={() =>
                      toggleFavoriteLeague({
                        code: league.code,
                        name: league.name,
                        country: league.country,
                      })
                    }
                    className={isFav ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'}
                  />
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Bottom Footer Controls */}
      <div className="p-2.5 bg-theme-card-elevated border-t border-theme-subdued">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleTheme}
            className="flex-1 h-[2rem] flex items-center justify-center rounded-xl bg-theme-subtle text-theme-main hover:bg-theme-card hover:text-theme-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent transition-colors duration-150 text-sm font-medium cursor-pointer whitespace-nowrap"
            title="Toggle Light / Dark mode"
          >
            <span>{theme === 'dark' ? 'Light' : 'Dark'}</span>
          </button>

          {onOpenTerminal && (
            <button
              type="button"
              onClick={onOpenTerminal}
              className="h-[2rem] w-[2rem] rounded-xl bg-theme-subtle text-theme-main hover:bg-theme-card hover:text-theme-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent transition-colors duration-150 cursor-pointer flex items-center justify-center shrink-0"
              title="System Terminal & Logs"
              aria-label="Open Terminal Logs"
            >
              <Terminal className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>
    </aside>
  );
});

