import React, { useMemo } from 'react';
import { Ban, Clock, Filter, Layers, Percent, RotateCcw, Star, Trophy } from 'lucide-react';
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
  UPCOMING_MARKET_CATEGORIES,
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
  marketOptions,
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
            <option
              key={opt.key}
              value={opt.key}
              className="bg-theme-card text-theme-main"
            >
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

  const categoryOptions =
    marketOptions && marketOptions.length >= UPCOMING_MARKET_CATEGORIES.length
      ? marketOptions
      : UPCOMING_MARKET_CATEGORIES;

  const { category: parsedCategory, specificMarket: parsedSpecificMarket } =
    parseUpcomingMarketFilter(marketChoiceFilter);

  const resolvedPopularMarkets =
    popularMarkets && popularMarkets.length > 0 ? popularMarkets : getTopPopularMarkets(3);

  const selectedCategoryValue = parsedCategory === 'ALL' ? 'MOST_LIKELY' : parsedCategory;
  const selectedCategoryLabel =
    parsedCategory === 'POPULAR'
      ? 'Popular Top 3'
      : HISTORY_MARKET_CATEGORIES.find((c) => c.id === parsedCategory)?.label || 'All Markets';

  const handleCategoryChange = (nextCategoryValue: string) => {
    setMarketChoiceFilter(nextCategoryValue || 'MOST_LIKELY');
  };

  const handleSpecificMarketChange = (nextSpecificKey: string) => {
    if (!nextSpecificKey || nextSpecificKey === 'AUTO') {
      setMarketChoiceFilter(selectedCategoryValue);
    } else {
      setMarketChoiceFilter(nextSpecificKey);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="max-w-md"
      title="Filters"
      icon={<Filter className="w-4 h-4" />}
      closeLabel="Close filters"
      bodyClassName="p-4 flex flex-col gap-3.5 overflow-y-auto overscroll-contain"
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
            <span>Apply Filters {activeFilterCount > 0 ? `(${activeFilterCount})` : ''}</span>
          </Button>
        </div>
      }
    >
      {/* League Filter */}
      <div className="w-full relative min-w-0">
        <div className="flex items-center justify-between mb-1.5 gap-2 flex-wrap">
          <label
            className="text-xs font-medium text-theme-dim truncate"
          >
            League filter
          </label>
          <div className="flex items-center gap-1.5 flex-wrap">
            {(topWinningCount > 0 || selectedLeague === 'TOP_WINNING') && (
              <button
                type="button"
                onClick={() => onSelectLeague(selectedLeague === 'TOP_WINNING' ? 'ALL' : 'TOP_WINNING')}
                className={`h-[1.625rem] px-2.5 rounded-lg text-xs font-medium inline-flex items-center gap-1 cursor-pointer transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  selectedLeague === 'TOP_WINNING'
                    ? 'bg-theme-primary-subtle text-theme-primary font-semibold'
                    : 'bg-theme-subtle text-theme-sub hover:text-theme-main hover:bg-theme-card-elevated'
                }`}
              >
                <Trophy strokeWidth={2} className={`w-3 h-3 shrink-0 ${selectedLeague === 'TOP_WINNING' ? 'text-theme-primary' : 'text-theme-success'}`} />
                <span>Top Winning ({topWinningCount})</span>
              </button>
            )}
            {(mostLosingCount > 0 || selectedLeague === 'EXCLUDE_LOSING') && (
              <button
                type="button"
                onClick={() => onSelectLeague(selectedLeague === 'EXCLUDE_LOSING' ? 'ALL' : 'EXCLUDE_LOSING')}
                className={`h-[1.625rem] px-2.5 rounded-lg text-xs font-medium inline-flex items-center gap-1 cursor-pointer transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  selectedLeague === 'EXCLUDE_LOSING'
                    ? 'bg-theme-primary-subtle text-theme-primary font-semibold'
                    : 'bg-theme-subtle text-theme-sub hover:text-theme-main hover:bg-theme-card-elevated'
                }`}
              >
                <Ban strokeWidth={2} className={`w-3 h-3 shrink-0 ${selectedLeague === 'EXCLUDE_LOSING' ? 'text-theme-primary' : 'text-theme-danger'}`} />
                <span>Excl. Losing ({mostLosingCount})</span>
              </button>
            )}
            {favorites.length > 0 && (
              <button
                type="button"
                onClick={() => onSelectLeague(selectedLeague === 'FAVORITES' ? 'ALL' : 'FAVORITES')}
                className={`h-[1.625rem] px-2.5 rounded-lg text-xs font-medium inline-flex items-center gap-1 cursor-pointer transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  selectedLeague === 'FAVORITES'
                    ? 'bg-theme-primary-subtle text-theme-primary font-semibold'
                    : 'bg-theme-subtle text-theme-sub hover:text-theme-main hover:bg-theme-card-elevated'
                }`}
              >
                <Star strokeWidth={1.9} className="w-3 h-3 shrink-0 fill-current text-theme-primary" />
                <span>Favorites ({favorites.length})</span>
              </button>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            onClose();
            setIsLeagueModalOpen(true);
          }}
          className="w-full min-h-[2.5rem] px-3.5 py-2 rounded-xl bg-theme-subtle hover:bg-theme-card-elevated text-theme-main text-sm font-medium flex items-center justify-between gap-2 transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
        >
          <span className="truncate">
            {selectedLeague === 'ALL'
              ? 'All Leagues & Competitions'
              : selectedLeague === 'TOP_WINNING'
              ? `Top Winning Leagues (${topWinningCount})`
              : selectedLeague === 'EXCLUDE_LOSING'
              ? `Exclude Most Losing (${mostLosingCount})`
              : selectedLeague === 'FAVORITES'
              ? `Favorite Leagues (${favorites.length})`
              : leagueOptions.find((l) => l.code === selectedLeague)?.name || selectedLeague}
          </span>
          <span className="text-xs font-semibold text-theme-primary px-2.5 py-1 rounded-md bg-theme-primary/15 shrink-0">
            Browse All Leagues
          </span>
        </button>
      </div>

      {/* Date Range & Market Category */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="relative min-w-0">
          <label
            htmlFor="upcoming-date-filter"
            className="text-xs font-medium text-theme-dim block mb-1.5"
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

        <div className="relative min-w-0">
          <label
            htmlFor="upcoming-market-category-filter"
            className="text-xs font-medium text-theme-dim block mb-1.5"
          >
            Market category
          </label>
          <Select
            id="upcoming-market-category-filter"
            value={selectedCategoryValue}
            onChange={(e) => handleCategoryChange(e.target.value)}
            containerClassName="w-full"
          >
            {categoryOptions.map((opt) => (
              <option key={opt.key} value={opt.key} className="bg-theme-card text-theme-main">
                {opt.label}
              </option>
            ))}
          </Select>
        </div>
      </div>

      {/* Today's Kickoff Window Filter */}
      {setKickoffWindow && (() => {
        const isToday = canonicalDateFilter === 'TODAY';
        const normalizedWindow = normalizeKickoffWindowFilter(kickoffWindow);
        const effectiveWindow = isToday ? normalizedWindow : 'ALL';
        return (
          <div className="relative min-w-0">
            <div className="flex items-center justify-between mb-1.5 gap-2">
              <label
                htmlFor="upcoming-kickoff-window-filter"
                className="text-xs font-medium text-theme-dim flex items-center gap-1.5"
              >
                <Clock className="w-3.5 h-3.5 text-theme-sub" />
                <span>Kickoff window (Today)</span>
              </label>
              {effectiveWindow !== 'ALL' && (
                <button
                  type="button"
                  onClick={() => setKickoffWindow('ALL')}
                  className="text-xs font-medium text-theme-danger hover:underline cursor-pointer rounded-md px-2 py-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                >
                  Reset Window
                </button>
              )}
            </div>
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
            {!isToday && (
              <p className="text-2xs text-theme-dim mt-1">
                Applies to Today&apos;s matches (selecting a window switches Date range to Today).
              </p>
            )}
          </div>
        );
      })()}

      {/* Filter by Specific Market Type (All Market Types Including Combo Markets) */}
      <div className="relative min-w-0">
        <div className="flex items-center justify-between mb-1.5">
          <label
            htmlFor="upcoming-market-type-filter"
            className="text-xs font-medium text-theme-dim flex items-center gap-1.5"
          >
            <Layers className="w-3.5 h-3.5 text-theme-sub" />
            <span>Market type</span>
          </label>
          {marketChoiceFilter !== 'MOST_LIKELY' && (
            <button
              type="button"
              onClick={() => setMarketChoiceFilter('MOST_LIKELY')}
              className="text-xs font-medium text-theme-danger hover:underline cursor-pointer rounded-md px-2 py-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
            >
              Reset Market
            </button>
          )}
        </div>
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
              <optgroup label="Top 3 Popular (User Activity)">
                {resolvedPopularMarkets.map((pm, idx) => (
                  <option
                    key={`pop_${pm.key}`}
                    value={pm.key}
                    className="bg-theme-card text-theme-main"
                  >
                    #{idx + 1} {pm.label}{pm.count > 0 ? ` (${pm.count})` : ''}
                  </option>
                ))}
              </optgroup>
              {allCategoryOptgroups}
            </>
          ) : parsedCategory === 'ALL' ? (
            <>
              <optgroup label="Popular (Top 3 by Activity)">
                {resolvedPopularMarkets.map((pm, idx) => (
                  <option
                    key={`top_${pm.key}`}
                    value={pm.key}
                    className="bg-theme-card text-theme-main"
                  >
                    #{idx + 1} {pm.label}{pm.count > 0 ? ` (${pm.count})` : ''}
                  </option>
                ))}
              </optgroup>
              {allCategoryOptgroups}
            </>
          ) : (
            SPECIFIC_MARKET_OPTIONS_BY_CATEGORY[parsedCategory].map((opt) => (
              <option
                key={opt.key}
                value={opt.key}
                className="bg-theme-card text-theme-main"
              >
                {opt.label}
              </option>
            ))
          )}
        </Select>
      </div>

      {/* Probability Range Filter */}
      <div className="relative min-w-0">
        <div className="flex items-center justify-between mb-1.5">
          <label
            htmlFor="upcoming-probability-range-filter"
            className="text-xs font-medium text-theme-dim flex items-center gap-1.5"
          >
            <Percent className="w-3.5 h-3.5 text-theme-sub" />
            <span>Probability range</span>
          </label>
          {probabilityRange !== 'ALL' && (
            <button
              type="button"
              onClick={() => setProbabilityRange('ALL')}
              className="text-xs font-medium text-theme-danger hover:underline cursor-pointer rounded-md px-2 py-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
            >
              Reset Range
            </button>
          )}
        </div>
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

      {/* Sort by Percentage */}
      <div className="relative min-w-0">
        <div className="flex items-center justify-between mb-1.5">
          <label
            htmlFor="sort-predictions-by-percentage"
            className="text-xs font-medium text-theme-dim block"
          >
            Sort by percentage
          </label>
          {sortBy && sortBy !== 'DEFAULT' && (
            <button
              type="button"
              onClick={() => onSelectSortBy?.('DEFAULT')}
              className="text-xs font-medium text-theme-danger hover:underline cursor-pointer rounded-md px-2 py-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
            >
              Reset Sort
            </button>
          )}
        </div>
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
    </Modal>
  );
});

FixturesFilterModal.displayName = 'FixturesFilterModal';
