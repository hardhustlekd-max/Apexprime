import React, { useMemo } from 'react';
import { Ban, Filter, RotateCcw, Search, Star, Trophy } from 'lucide-react';
import { getHistoryDateFilterOptions } from '../../core/dateUtils.js';
import {
  HISTORY_MARKET_CATEGORIES,
  HistoryMarketCategory,
  SPECIFIC_MARKET_OPTIONS_BY_CATEGORY,
} from '../../core/marketEvaluator.js';
import { Button, Input, Modal, Select } from '../ui/index.js';
import { PROB_RANGE_OPTIONS } from './historyHelpers.js';

export interface HistoryLeagueOption {
  value: string;
  label: string;
  code?: string;
  name: string;
  count: number;
  isFav: boolean;
  won: number;
  lost: number;
  voidCount: number;
  settled: number;
  winRate: number;
  lossRate: number;
  isTopWinning?: boolean;
  topWinningRank?: number;
  isMostLosing?: boolean;
  mostLosingRank?: number;
}

export interface HistoryMarketTabItem {
  id: HistoryMarketCategory;
  label: string;
  count: number;
}

export type EvaluationOutcomeOption = 'ALL' | 'WON' | 'LOST' | 'VOID' | 'PENDING';
export type EvaluationSortOption = 'DATE_DESC' | 'PROB_DESC' | 'PROB_ASC';

interface HistoryEvaluationFilterModalProps {
  isOpen: boolean;
  onClose: () => void;
  marketCategory: HistoryMarketCategory;
  setMarketCategory: (cat: HistoryMarketCategory) => void;
  specificMarket: string;
  setSpecificMarket: (m: string) => void;
  activeCategoryLabel: string;
  marketTabItems: HistoryMarketTabItem[];
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  selectedLeague: string;
  setSelectedLeague: (league: string) => void;
  dateFilter: string;
  setDateFilter: (d: string) => void;
  probFilter: string;
  setProbFilter: (p: string) => void;
  outcomeFilter: EvaluationOutcomeOption;
  setOutcomeFilter: (o: EvaluationOutcomeOption) => void;
  sortMode: EvaluationSortOption;
  setSortMode: (s: EvaluationSortOption) => void;
  hasImportedEvaluation: boolean;
  totalRawCount: number;
  totalFilteredCount: number;
  favoritesCount: number;
  topWinningLeagues: HistoryLeagueOption[];
  mostLosingLeagues: HistoryLeagueOption[];
  otherLeagueOptions: HistoryLeagueOption[];
  topWinningCount: number;
  mostLosingCount: number;
  topWinningWinRate: number;
  mostLosingLossRate: number;
  activeFilterCount: number;
  onResetFilters: () => void;
}

export const HistoryEvaluationFilterModal: React.FC<HistoryEvaluationFilterModalProps> = React.memo(({
  isOpen,
  onClose,
  marketCategory,
  setMarketCategory,
  specificMarket,
  setSpecificMarket,
  activeCategoryLabel,
  marketTabItems,
  searchQuery,
  setSearchQuery,
  selectedLeague,
  setSelectedLeague,
  dateFilter,
  setDateFilter,
  probFilter,
  setProbFilter,
  outcomeFilter,
  setOutcomeFilter,
  sortMode,
  setSortMode,
  hasImportedEvaluation,
  totalRawCount,
  totalFilteredCount,
  favoritesCount,
  topWinningLeagues,
  mostLosingLeagues,
  otherLeagueOptions,
  topWinningCount,
  mostLosingCount,
  topWinningWinRate,
  mostLosingLossRate,
  activeFilterCount,
  onResetFilters,
}) => {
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

  const dateOptions = useMemo(() => getHistoryDateFilterOptions(), []);

  if (!isOpen) return null;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="max-w-md"
      mobileSheet
      title="Filter & Sort"
      icon={<Filter className="w-4 h-4" />}
      closeLabel="Close evaluation filters"
      bodyClassName="p-0 overflow-y-auto overscroll-contain divide-y divide-[var(--border-subdued)]"
      footer={
        <div className="flex items-center gap-2 w-full">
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
          <Button variant="primary" size="md" onClick={onClose} className="flex-1 min-w-0">
            <span>
              Show {totalFilteredCount.toLocaleString()}{' '}
              {totalFilteredCount === 1 ? 'Match' : 'Matches'}
              {activeFilterCount > 0 ? ` (${activeFilterCount} active)` : ''}
            </span>
          </Button>
        </div>
      }
    >
      {/* 1. Search Match */}
      <div className="p-4 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="history-search-input"
            className="text-xs font-semibold text-theme-main"
          >
            Search match
          </label>
          {searchQuery.trim() !== '' && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="text-2xs font-medium text-theme-sub hover:text-theme-main cursor-pointer"
            >
              Clear search
            </button>
          )}
        </div>
        <Input
          id="history-search-input"
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onClear={() => setSearchQuery('')}
          placeholder="Search team, league, or market..."
          inputSize="md"
          surface="subtle"
          leftIcon={<Search className="w-3.5 h-3.5" />}
        />
      </div>

      {/* 2. League / Competition */}
      <div className="p-4 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="history-league-filter"
            className="text-xs font-semibold text-theme-main"
          >
            League
          </label>
          {selectedLeague !== 'ALL' && (
            <button
              type="button"
              onClick={() => setSelectedLeague('ALL')}
              className="text-2xs font-medium text-theme-sub hover:text-theme-main cursor-pointer"
            >
              Reset to all
            </button>
          )}
        </div>

        <Select
          id="history-league-filter"
          aria-label="Filter predictions by league"
          value={selectedLeague}
          onChange={(e) => setSelectedLeague(e.target.value)}
          containerClassName="w-full"
        >
          <option value="ALL" className="bg-theme-card text-theme-main">
            All Leagues ({totalRawCount})
          </option>
          {(topWinningCount > 0 || selectedLeague === 'TOP_WINNING') && (
            <option value="TOP_WINNING" className="bg-theme-card text-theme-main">
              Top Winning Leagues ({topWinningCount} · {topWinningWinRate}% win)
            </option>
          )}
          {(mostLosingCount > 0 || selectedLeague === 'EXCLUDE_LOSING') && (
            <option value="EXCLUDE_LOSING" className="bg-theme-card text-theme-main">
              Exclude Most Losing Leagues ({mostLosingCount} · {mostLosingLossRate}% loss)
            </option>
          )}
          {favoritesCount > 0 && (
            <option value="FAVORITES" className="bg-theme-card text-theme-main">
              Favorite Leagues ({favoritesCount})
            </option>
          )}
          {topWinningLeagues.length > 0 && (
            <optgroup label="Top Winning Leagues (By Eval Win)">
              {topWinningLeagues.map((opt) => (
                <option
                  key={`top-${opt.value}`}
                  value={opt.value}
                  className="bg-theme-card text-theme-main"
                >
                  #{opt.topWinningRank} {opt.label} ({opt.winRate}% · {opt.won}W-{opt.lost}L)
                  {opt.isFav ? ' · Fav' : ''}
                </option>
              ))}
            </optgroup>
          )}
          {mostLosingLeagues.length > 0 && (
            <optgroup label="Most Losing Leagues (Excluded)">
              {mostLosingLeagues.map((opt) => (
                <option
                  key={`losing-${opt.value}`}
                  value={opt.value}
                  className="bg-theme-card text-theme-main"
                >
                  #{opt.mostLosingRank} {opt.label} ({opt.lossRate}% loss · {opt.won}W-{opt.lost}L)
                  {opt.isFav ? ' · Fav' : ''}
                </option>
              ))}
            </optgroup>
          )}
          {otherLeagueOptions.length > 0 && (
            <optgroup
              label={
                topWinningLeagues.length > 0 || mostLosingLeagues.length > 0
                  ? 'Other Evaluated Leagues'
                  : 'Leagues'
              }
            >
              {otherLeagueOptions.map((opt) => (
                <option
                  key={`other-${opt.value}`}
                  value={opt.value}
                  className="bg-theme-card text-theme-main"
                >
                  {opt.label} ({opt.count}
                  {opt.settled > 0 ? ` · ${opt.winRate}%` : ''})
                  {opt.isFav ? ' · Fav' : ''}
                </option>
              ))}
            </optgroup>
          )}
        </Select>

        {(topWinningCount > 0 ||
          mostLosingCount > 0 ||
          favoritesCount > 0 ||
          selectedLeague === 'TOP_WINNING' ||
          selectedLeague === 'EXCLUDE_LOSING' ||
          selectedLeague === 'FAVORITES') && (
          <div className="flex items-center gap-1.5 flex-wrap">
            {(topWinningCount > 0 || selectedLeague === 'TOP_WINNING') && (
              <button
                type="button"
                aria-pressed={selectedLeague === 'TOP_WINNING'}
                onClick={() =>
                  setSelectedLeague(selectedLeague === 'TOP_WINNING' ? 'ALL' : 'TOP_WINNING')
                }
                title={`Filter by Top Winning Leagues (${topWinningWinRate}% avg win)`}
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
                  setSelectedLeague(
                    selectedLeague === 'EXCLUDE_LOSING' ? 'ALL' : 'EXCLUDE_LOSING'
                  )
                }
                title={`Exclude Most Losing Leagues (${mostLosingLossRate}% avg loss)`}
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
            {favoritesCount > 0 && (
              <button
                type="button"
                aria-pressed={selectedLeague === 'FAVORITES'}
                onClick={() =>
                  setSelectedLeague(selectedLeague === 'FAVORITES' ? 'ALL' : 'FAVORITES')
                }
                className={`h-7 px-2.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  selectedLeague === 'FAVORITES'
                    ? 'border-theme-primary bg-theme-primary-subtle text-theme-primary font-semibold'
                    : 'border-theme-subdued bg-theme-card text-theme-sub hover:text-theme-main'
                }`}
              >
                <Star className="w-3 h-3 shrink-0 fill-current text-theme-primary" />
                <span>Favorites</span>
                <span className="tabular-nums opacity-75">{favoritesCount}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* 3. Market Category & Specific Market */}
      <div className="p-4 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-theme-main">Market</span>
          {(marketCategory !== 'ALL' || specificMarket !== 'AUTO') && (
            <button
              type="button"
              onClick={() => {
                setMarketCategory('ALL');
                setSpecificMarket('AUTO');
              }}
              className="text-2xs font-medium text-theme-sub hover:text-theme-main cursor-pointer"
            >
              Reset market
            </button>
          )}
        </div>

        <div
          role="group"
          aria-label="Filter historical evaluation by market category"
          className="flex flex-wrap gap-1.5"
        >
          {marketTabItems.map((item) => {
            const isSelected = marketCategory === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={isSelected}
                onClick={() => {
                  setMarketCategory(item.id);
                  setSpecificMarket('AUTO');
                }}
                className={`h-7 px-2.5 rounded-lg border text-xs inline-flex items-center gap-1.5 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  isSelected
                    ? 'border-theme-primary bg-theme-primary-subtle text-theme-primary font-semibold'
                    : 'border-theme-subdued bg-theme-subtle/70 text-theme-sub hover:text-theme-main font-medium'
                }`}
              >
                <span className="whitespace-nowrap">{item.label}</span>
                <span
                  className={`text-2xs tabular-nums ${
                    isSelected ? 'text-theme-primary' : 'text-theme-dim'
                  }`}
                >
                  {item.count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="min-w-0">
          <label
            htmlFor="history-specific-market"
            className="text-2xs font-medium text-theme-dim block mb-1"
          >
            Specific market within {activeCategoryLabel}
          </label>
          <Select
            id="history-specific-market"
            aria-label="Filter by specific market"
            value={specificMarket}
            onChange={(e) => setSpecificMarket(e.target.value)}
            containerClassName="w-full"
          >
            <option value="AUTO" className="bg-theme-card text-theme-main">
              Best Pick ({activeCategoryLabel})
            </option>
            {marketCategory === 'ALL'
              ? allCategoryOptgroups
              : SPECIFIC_MARKET_OPTIONS_BY_CATEGORY[marketCategory].map((opt) => (
                  <option
                    key={opt.key}
                    value={opt.key}
                    className="bg-theme-card text-theme-main"
                  >
                    {opt.label}
                  </option>
                ))}
          </Select>
        </div>
      </div>

      {/* 4. Date & Result Status */}
      <div className="p-4 space-y-2.5">
        <span className="text-xs font-semibold text-theme-main block">
          Date &amp; Result Status
        </span>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div className="min-w-0">
            <label
              htmlFor="history-date-filter"
              className="text-2xs font-medium text-theme-dim block mb-1"
            >
              Date filter
            </label>
            <Select
              id="history-date-filter"
              aria-label="Filter predictions by date"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
              containerClassName="w-full"
            >
              {dateOptions.map((opt) => (
                <option
                  key={opt.key}
                  value={opt.key}
                  className="bg-theme-card text-theme-main"
                >
                  {opt.label}
                </option>
              ))}
            </Select>
          </div>

          <div className="min-w-0">
            <label
              htmlFor="history-outcome-filter"
              className="text-2xs font-medium text-theme-dim block mb-1"
            >
              Result status
            </label>
            <Select
              id="history-outcome-filter"
              aria-label="Filter by evaluation result status"
              value={outcomeFilter}
              onChange={(e) => setOutcomeFilter(e.target.value as EvaluationOutcomeOption)}
              containerClassName="w-full"
            >
              <option value="ALL" className="bg-theme-card text-theme-main">
                All Outcomes
              </option>
              <option value="WON" className="bg-theme-card text-theme-main">
                Hits / Won
              </option>
              <option value="LOST" className="bg-theme-card text-theme-main">
                Missed / Lost
              </option>
              <option value="VOID" className="bg-theme-card text-theme-main">
                Void (DNB Draw)
              </option>
              {hasImportedEvaluation && (
                <option value="PENDING" className="bg-theme-card text-theme-main">
                  Pending FT
                </option>
              )}
            </Select>
          </div>
        </div>
      </div>

      {/* 5. Probability & Sorting */}
      <div className="p-4 space-y-2.5">
        <span className="text-xs font-semibold text-theme-main block">
          Probability &amp; Sorting
        </span>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div className="min-w-0">
            <label
              htmlFor="history-prob-filter"
              className="text-2xs font-medium text-theme-dim block mb-1"
            >
              Probability %
            </label>
            <Select
              id="history-prob-filter"
              aria-label="Filter predictions by probability range"
              value={probFilter}
              onChange={(e) => setProbFilter(e.target.value)}
              containerClassName="w-full"
            >
              {PROB_RANGE_OPTIONS.map((opt) => (
                <option
                  key={opt.value}
                  value={opt.value}
                  className="bg-theme-card text-theme-main"
                >
                  {opt.label}
                </option>
              ))}
            </Select>
          </div>

          <div className="min-w-0">
            <label
              htmlFor="history-sort-mode"
              className="text-2xs font-medium text-theme-dim block mb-1"
            >
              Sort order
            </label>
            <Select
              id="history-sort-mode"
              aria-label="Sort predictions"
              value={sortMode}
              onChange={(e) => setSortMode(e.target.value as EvaluationSortOption)}
              containerClassName="w-full"
            >
              <option value="DATE_DESC" className="bg-theme-card text-theme-main">
                Newest Date First
              </option>
              <option value="PROB_DESC" className="bg-theme-card text-theme-main">
                Highest Probability %
              </option>
              <option value="PROB_ASC" className="bg-theme-card text-theme-main">
                Lowest Probability %
              </option>
            </Select>
          </div>
        </div>
      </div>
    </Modal>
  );
});

HistoryEvaluationFilterModal.displayName = 'HistoryEvaluationFilterModal';
