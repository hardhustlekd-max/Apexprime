import React, { useMemo } from 'react';
import { Ban, ChevronRight, Filter, Flame, RotateCcw, Star, Trophy } from 'lucide-react';
import {
  KICKOFF_WINDOW_OPTIONS,
  KickoffWindowFilter,
  getDateFilterDisplayLabel,
  normalizeKickoffWindowFilter,
  resolveDateFilter,
} from '../core/dateUtils.js';
import {
  HISTORY_MARKET_CATEGORIES,
  HistoryMarketCategory,
  PROBABILITY_RANGE_OPTIONS,
  SPECIFIC_MARKET_OPTIONS_BY_CATEGORY,
  parseUpcomingMarketFilter,
} from '../core/marketEvaluator.js';
import { PopularMarketEntry, getTopPopularMarkets } from '../core/marketActivity.js';
import { useFavoriteLeagues } from '../core/favoriteLeagues.js';
import { Button, Modal, Select } from './ui/index.js';

interface FixturesFilterModalProps {
  isOpen: boolean;
  onClose: () => void;
  selectedLeague: string;
  onSelectLeague: (league: string) => void;
  dateFilter: string;
  setDateFilter: (d: string) => void;
  kickoffWindow?: KickoffWindowFilter | string;
  setKickoffWindow?: (w: KickoffWindowFilter) => void;
  marketChoiceFilter: string;
  setMarketChoiceFilter: (m: string) => void;
  probabilityRange: string;
  setProbabilityRange: (r: string) => void;
  viewMode?: string;
  sortBy?: string;
  onSelectSortBy?: (s: string) => void;
  setIsLeagueModalOpen: (b: boolean) => void;
  onResetFilters?: () => void;
  activeFilterCount?: number;
  leagueOptions: { code: string; name: string }[];
  dateOptions: { key: string; label: string }[];
  marketOptions?: { key: string; label: string }[];
  popularMarkets?: PopularMarketEntry[];
  sortOptions: { key: string; label: string }[];
  topWinningCount?: number;
  mostLosingCount?: number;
}

const MODAL_MARKET_CATEGORIES = [
  { key: 'MOST_LIKELY', label: 'All' },
  { key: 'POPULAR', label: 'Popular' },
  { key: '1X2', label: '1X2' },
  { key: 'OVER_UNDER', label: 'O/U' },
  { key: 'DOUBLE_CHANCE', label: 'DC / DNB' },
  { key: 'BTTS', label: 'BTTS' },
  { key: 'COMBOS', label: 'Combos' },
  { key: 'TEAM_GOALS', label: 'Team' },
  { key: 'SPECIALS', label: 'Specials' },
] as const;

export const FixturesFilterModal: React.FC<FixturesFilterModalProps> = React.memo(({
  isOpen,
  onClose,
  selectedLeague,
  onSelectLeague,
  dateFilter,
  setDateFilter,
  kickoffWindow = 'ALL',
  setKickoffWindow,
  marketChoiceFilter,
  setMarketChoiceFilter,
  probabilityRange,
  setProbabilityRange,
  sortBy,
  onSelectSortBy,
  setIsLeagueModalOpen,
  onResetFilters,
  activeFilterCount = 0,
  leagueOptions,
  dateOptions,
  popularMarkets,
  sortOptions,
  topWinningCount = 0,
  mostLosingCount = 0,
}) => {
  const favorites = useFavoriteLeagues();

  const allCategoryOptgroups = useMemo(
    () =>
      HISTORY_MARKET_CATEGORIES.filter((c) => c.id !== 'ALL').map((cat) => (
        <optgroup key={cat.id} label={cat.label}>
          {SPECIFIC_MARKET_OPTIONS_BY_CATEGORY[
            cat.id as Exclude<HistoryMarketCategory, 'ALL'>
          ].map((opt) => (
            <option key={opt.key} value={opt.key} className="bg-theme-card text-theme-main">
              {opt.label}
            </option>
          ))}
        </optgroup>
      )),
    []
  );

  if (!isOpen) return null;

  const canonicalDateFilter = resolveDateFilter(dateFilter).canonicalKey;
  const hasMatchingDateOption = dateOptions.some((opt) => opt.key === canonicalDateFilter);
  const isToday = canonicalDateFilter === 'TODAY';
  const normalizedWindow = normalizeKickoffWindowFilter(kickoffWindow);
  const effectiveWindow = isToday ? normalizedWindow : 'ALL';

  const { category: parsedCategory, specificMarket: parsedSpecificMarket } =
    parseUpcomingMarketFilter(marketChoiceFilter);

  const resolvedPopularMarkets =
    popularMarkets && popularMarkets.length > 0 ? popularMarkets : getTopPopularMarkets(3);

  const selectedCategoryValue = parsedCategory === 'ALL' ? 'MOST_LIKELY' : parsedCategory;
  const selectedCategoryLabel =
    parsedCategory === 'POPULAR'
      ? 'Popular Top 3'
      : HISTORY_MARKET_CATEGORIES.find((c) => c.id === parsedCategory)?.label || 'All Markets';

  const handleSpecificMarketChange = (nextSpecificKey: string) => {
    if (!nextSpecificKey || nextSpecificKey === 'AUTO') {
      setMarketChoiceFilter(selectedCategoryValue);
    } else {
      setMarketChoiceFilter(nextSpecificKey);
    }
  };

  const selectedLeagueLabel =
    selectedLeague === 'ALL'
      ? 'All Leagues & Competitions'
      : selectedLeague === 'TOP_WINNING'
      ? `Top Winning Leagues (${topWinningCount})`
      : selectedLeague === 'EXCLUDE_LOSING'
      ? `Exclude Most Losing (${mostLosingCount})`
      : selectedLeague === 'FAVORITES'
      ? `Favorite Leagues (${favorites.length})`
      : leagueOptions.find((l) => l.code === selectedLeague)?.name || selectedLeague;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="max-w-md"
      mobileSheet
      title="Filter & Sort"
      icon={<Filter className="w-4 h-4" />}
      closeLabel="Close filters"
      bodyClassName="p-0 overflow-y-auto overscroll-contain divide-y divide-[var(--border-subdued)]"
      footer={
        <div className="flex items-center gap-2 w-full">
          {onResetFilters && (
            <Button
              variant="secondary"
              size="md"
              onClick={onResetFilters}
              disabled={activeFilterCount === 0}
              className="shrink-0"
            >
              <RotateCcw className="w-3.5 h-3.5 shrink-0" />
              <span>Reset</span>
            </Button>
          )}
          <Button variant="primary" size="md" onClick={onClose} className="flex-1 min-w-0">
            <span>Show Matches {activeFilterCount > 0 ? `(${activeFilterCount} active)` : ''}</span>
          </Button>
        </div>
      }
    >
      {/* 1. Competition */}
      <div className="p-4 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-theme-main">Competition</span>
          {selectedLeague !== 'ALL' && (
            <button
              type="button"
              onClick={() => onSelectLeague('ALL')}
              className="text-2xs font-medium text-theme-sub hover:text-theme-main cursor-pointer"
            >
              Reset to all
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={() => {
            onClose();
            setIsLeagueModalOpen(true);
          }}
          className="w-full h-10 px-3 rounded-xl bg-theme-subtle hover:bg-theme-card-elevated border border-theme-subdued text-theme-main text-sm font-medium flex items-center justify-between gap-2 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
        >
          <span className="truncate">{selectedLeagueLabel}</span>
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-theme-primary shrink-0">
            <span>Browse</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </span>
        </button>

        {(topWinningCount > 0 ||
          mostLosingCount > 0 ||
          favorites.length > 0 ||
          selectedLeague === 'TOP_WINNING' ||
          selectedLeague === 'EXCLUDE_LOSING' ||
          selectedLeague === 'FAVORITES') && (
          <div className="flex items-center gap-1.5 flex-wrap">
            {(topWinningCount > 0 || selectedLeague === 'TOP_WINNING') && (
              <button
                type="button"
                aria-pressed={selectedLeague === 'TOP_WINNING'}
                onClick={() =>
                  onSelectLeague(selectedLeague === 'TOP_WINNING' ? 'ALL' : 'TOP_WINNING')
                }
                className={`h-7 px-2.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  selectedLeague === 'TOP_WINNING'
                    ? 'border-theme-primary bg-theme-primary-subtle text-theme-primary font-semibold'
                    : 'border-theme-subdued bg-theme-card text-theme-sub hover:text-theme-main'
                }`}
              >
                <Trophy
                  className={`w-3 h-3 shrink-0 ${
                    selectedLeague === 'TOP_WINNING' ? 'text-theme-primary' : 'text-theme-success'
                  }`}
                />
                <span>Top Winning</span>
                <span className="tabular-nums opacity-75">{topWinningCount}</span>
              </button>
            )}
            {(mostLosingCount > 0 || selectedLeague === 'EXCLUDE_LOSING') && (
              <button
                type="button"
                aria-pressed={selectedLeague === 'EXCLUDE_LOSING'}
                onClick={() =>
                  onSelectLeague(selectedLeague === 'EXCLUDE_LOSING' ? 'ALL' : 'EXCLUDE_LOSING')
                }
                className={`h-7 px-2.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  selectedLeague === 'EXCLUDE_LOSING'
                    ? 'border-theme-primary bg-theme-primary-subtle text-theme-primary font-semibold'
                    : 'border-theme-subdued bg-theme-card text-theme-sub hover:text-theme-main'
                }`}
              >
                <Ban
                  className={`w-3 h-3 shrink-0 ${
                    selectedLeague === 'EXCLUDE_LOSING' ? 'text-theme-primary' : 'text-theme-danger'
                  }`}
                />
                <span>Excl. Losing</span>
                <span className="tabular-nums opacity-75">{mostLosingCount}</span>
              </button>
            )}
            {favorites.length > 0 && (
              <button
                type="button"
                aria-pressed={selectedLeague === 'FAVORITES'}
                onClick={() =>
                  onSelectLeague(selectedLeague === 'FAVORITES' ? 'ALL' : 'FAVORITES')
                }
                className={`h-7 px-2.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  selectedLeague === 'FAVORITES'
                    ? 'border-theme-primary bg-theme-primary-subtle text-theme-primary font-semibold'
                    : 'border-theme-subdued bg-theme-card text-theme-sub hover:text-theme-main'
                }`}
              >
                <Star className="w-3 h-3 shrink-0 fill-current text-theme-primary" />
                <span>Favorites</span>
                <span className="tabular-nums opacity-75">{favorites.length}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* 2. Date & Kickoff Timing (Merged) */}
      <div className="p-4 space-y-2.5">
        <span className="text-xs font-semibold text-theme-main block">Schedule &amp; Timing</span>
        <div className={`grid gap-2.5 ${setKickoffWindow ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1'}`}>
          <div className="min-w-0">
            <label
              htmlFor="upcoming-date-filter"
              className="text-2xs font-medium text-theme-dim block mb-1"
            >
              Date range
            </label>
            <Select
              id="upcoming-date-filter"
              value={canonicalDateFilter}
              onChange={(e) => setDateFilter(resolveDateFilter(e.target.value).canonicalKey)}
              containerClassName="w-full"
            >
              {!hasMatchingDateOption && (
                <option value={canonicalDateFilter} className="bg-theme-card text-theme-main">
                  {getDateFilterDisplayLabel(canonicalDateFilter)}
                </option>
              )}
              {dateOptions.map((opt) => (
                <option key={opt.key} value={opt.key} className="bg-theme-card text-theme-main">
                  {opt.label}
                </option>
              ))}
            </Select>
          </div>

          {setKickoffWindow && (
            <div className="min-w-0">
              <label
                htmlFor="upcoming-kickoff-window-filter"
                className="text-2xs font-medium text-theme-dim block mb-1"
              >
                Kickoff window (Today)
              </label>
              <Select
                id="upcoming-kickoff-window-filter"
                value={effectiveWindow}
                onChange={(e) => {
                  const nextWindow = normalizeKickoffWindowFilter(e.target.value);
                  setKickoffWindow(nextWindow);
                  if (nextWindow !== 'ALL' && !isToday) {
                    setDateFilter('TODAY');
                  }
                }}
                containerClassName="w-full"
              >
                {KICKOFF_WINDOW_OPTIONS.map((opt) => (
                  <option key={opt.key} value={opt.key} className="bg-theme-card text-theme-main">
                    {opt.label}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </div>
      </div>

      {/* 3. Unified Market Selection (Merged Category + Specific Market) */}
      <div className="p-4 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-theme-main">Market</span>
          {marketChoiceFilter !== 'MOST_LIKELY' && (
            <button
              type="button"
              onClick={() => setMarketChoiceFilter('MOST_LIKELY')}
              className="text-2xs font-medium text-theme-sub hover:text-theme-main cursor-pointer"
            >
              Reset market
            </button>
          )}
        </div>

        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Market category">
          {MODAL_MARKET_CATEGORIES.map((cat) => {
            const isSelected = selectedCategoryValue === cat.key;
            return (
              <button
                key={cat.key}
                type="button"
                aria-pressed={isSelected}
                onClick={() => setMarketChoiceFilter(cat.key)}
                className={`h-7 px-2.5 rounded-lg border text-xs transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  isSelected
                    ? 'border-theme-primary bg-theme-primary-subtle text-theme-primary font-semibold'
                    : 'border-theme-subdued bg-theme-subtle/70 text-theme-sub hover:text-theme-main font-medium'
                }`}
              >
                {cat.label}
              </button>
            );
          })}
        </div>

        {parsedCategory === 'POPULAR' && resolvedPopularMarkets.length > 0 && (
          <div className="flex items-center gap-1.5 flex-wrap pt-0.5 text-xs">
            <span className="text-2xs font-medium text-theme-dim inline-flex items-center gap-1 shrink-0">
              <Flame className="w-3 h-3 text-theme-warning" />
              <span>Top 3</span>
            </span>
            {resolvedPopularMarkets.map((pm, idx) => (
              <button
                key={pm.key}
                type="button"
                onClick={() => setMarketChoiceFilter(pm.key)}
                title={`Filter strictly by #${idx + 1} ${pm.label}`}
                className={`h-6 px-2 rounded-md text-xs font-medium inline-flex items-center gap-1 cursor-pointer transition-colors tabular-nums border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  marketChoiceFilter === pm.key
                    ? 'bg-theme-primary-subtle border-theme-accent text-theme-primary font-semibold'
                    : 'bg-theme-subtle border-theme-subdued hover:bg-theme-card-elevated text-theme-main'
                }`}
              >
                <span className="text-theme-primary font-semibold">#{idx + 1}</span>
                <span>{pm.shortLabel}</span>
                {pm.count > 0 && (
                  <span className="text-2xs text-theme-dim font-normal">({pm.count})</span>
                )}
              </button>
            ))}
          </div>
        )}

        <div className="min-w-0">
          <label
            htmlFor="upcoming-market-type-filter"
            className="text-2xs font-medium text-theme-dim block mb-1"
          >
            Specific pick within {selectedCategoryLabel}
          </label>
          <Select
            id="upcoming-market-type-filter"
            aria-label="Filter upcoming fixtures by market type"
            value={parsedSpecificMarket}
            onChange={(e) => handleSpecificMarketChange(e.target.value)}
            containerClassName="w-full"
          >
            <option value="AUTO" className="bg-theme-card text-theme-main">
              {parsedCategory === 'ALL'
                ? 'Best Pick (All Markets)'
                : `Best Pick (${selectedCategoryLabel})`}
            </option>
            {parsedCategory === 'POPULAR' ? (
              <>
                <optgroup label="Top 3 Popular">
                  {resolvedPopularMarkets.map((pm, idx) => (
                    <option
                      key={`pop_${pm.key}`}
                      value={pm.key}
                      className="bg-theme-card text-theme-main"
                    >
                      #{idx + 1} {pm.label}
                      {pm.count > 0 ? ` (${pm.count})` : ''}
                    </option>
                  ))}
                </optgroup>
                {allCategoryOptgroups}
              </>
            ) : parsedCategory === 'ALL' ? (
              <>
                <optgroup label="Popular (Top 3)">
                  {resolvedPopularMarkets.map((pm, idx) => (
                    <option
                      key={`top_${pm.key}`}
                      value={pm.key}
                      className="bg-theme-card text-theme-main"
                    >
                      #{idx + 1} {pm.label}
                      {pm.count > 0 ? ` (${pm.count})` : ''}
                    </option>
                  ))}
                </optgroup>
                {allCategoryOptgroups}
              </>
            ) : (
              SPECIFIC_MARKET_OPTIONS_BY_CATEGORY[parsedCategory].map((opt) => (
                <option key={opt.key} value={opt.key} className="bg-theme-card text-theme-main">
                  {opt.label}
                </option>
              ))
            )}
          </Select>
        </div>
      </div>

      {/* 4. Probability & Sort (Merged Side by Side) */}
      <div className="p-4 space-y-2.5">
        <span className="text-xs font-semibold text-theme-main block">Probability &amp; Sorting</span>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div className="min-w-0">
            <label
              htmlFor="upcoming-probability-range-filter"
              className="text-2xs font-medium text-theme-dim block mb-1"
            >
              Probability range
            </label>
            <Select
              id="upcoming-probability-range-filter"
              value={probabilityRange}
              onChange={(e) => setProbabilityRange(e.target.value)}
              containerClassName="w-full"
            >
              {PROBABILITY_RANGE_OPTIONS.map((opt) => (
                <option key={opt.key} value={opt.key} className="bg-theme-card text-theme-main">
                  {opt.label}
                </option>
              ))}
            </Select>
          </div>

          <div className="min-w-0">
            <label
              htmlFor="sort-predictions-by-percentage"
              className="text-2xs font-medium text-theme-dim block mb-1"
            >
              Sort order
            </label>
            <Select
              id="sort-predictions-by-percentage"
              value={sortBy || 'DEFAULT'}
              onChange={(e) => onSelectSortBy?.(e.target.value)}
              containerClassName="w-full"
            >
              {sortOptions.map((opt) => (
                <option key={opt.key} value={opt.key} className="bg-theme-card text-theme-main">
                  {opt.label}
                </option>
              ))}
            </Select>
          </div>
        </div>
      </div>
    </Modal>
  );
});

FixturesFilterModal.displayName = 'FixturesFilterModal';
