import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  MinusCircle,
  XCircle,
} from 'lucide-react';
import { Fixture } from '../../core/types.js';
import {
  HistoryMarketCategory,
  HISTORY_MARKET_CATEGORIES,
  TRIVIAL_EXTREME_LINES,
  normalizeMarketKey,
} from '../../core/marketEvaluator.js';
import {
  Badge,
  FavoriteStarButton,
  TeamName,
} from '../ui/index.js';
import {
  COMPACT_CATEGORY_LABELS,
  EvaluatedRowModel,
} from './historyHelpers.js';

export interface HistoryMatchRowProps {
  row: EvaluatedRowModel;
  activeMarketCategory: HistoryMarketCategory;
  isExpanded: boolean;
  onToggleExpand: (rowKey: string) => void;
  onSelectFixtureDetail?: (fixture: Fixture) => void;
  isFavoriteLeague: boolean;
  onToggleFavoriteLeague: (leagueCode: string, leagueLabel: string) => void;
}

export const HistoryMatchRow: React.FC<HistoryMatchRowProps> = React.memo(({
  row,
  activeMarketCategory,
  isExpanded,
  onToggleExpand,
  onSelectFixtureDetail,
  isFavoriteLeague,
  onToggleFavoriteLeague,
}) => {
  const [drawerCategory, setDrawerCategory] = useState<HistoryMarketCategory>(activeMarketCategory);

  useEffect(() => {
    setDrawerCategory(activeMarketCategory);
  }, [activeMarketCategory]);

  const visibleMarkets = useMemo(() => {
    const filtered =
      drawerCategory === 'ALL'
        ? row.allEvaluatedMarkets.filter((m) => !TRIVIAL_EXTREME_LINES.has(String(m.key)))
        : row.allEvaluatedMarkets.filter((m) => m.category === drawerCategory);
    return filtered.slice().sort((a, b) => b.probability - a.probability);
  }, [row.allEvaluatedMarkets, drawerCategory]);

  const drawerCategoriesWithCounts = useMemo(() => {
    const counts = new Map<HistoryMarketCategory, number>();
    counts.set(
      'ALL',
      row.allEvaluatedMarkets.filter((m) => !TRIVIAL_EXTREME_LINES.has(String(m.key))).length
    );
    for (const m of row.allEvaluatedMarkets) {
      counts.set(m.category, (counts.get(m.category) || 0) + 1);
    }
    return HISTORY_MARKET_CATEGORIES.filter((c) => (counts.get(c.id) || 0) > 0).map((c) => ({
      ...c,
      count: counts.get(c.id) || 0,
    }));
  }, [row.allEvaluatedMarkets]);

  const hasScore = row.homeScore !== null && row.awayScore !== null;
  const pickCatLabel = COMPACT_CATEGORY_LABELS[row.pickCategory] || row.pickCategory;
  const totalMarketsCount = row.allEvaluatedMarkets.length;

  const statusBadge =
    row.outcomeState === 'WON' ? (
      <Badge variant="success" size="sm">
        <CheckCircle2 className="w-3.5 h-3.5" />
        <span>Hit</span>
      </Badge>
    ) : row.outcomeState === 'LOST' ? (
      <Badge variant="danger" size="sm">
        <XCircle className="w-3.5 h-3.5" />
        <span>Missed</span>
      </Badge>
    ) : row.outcomeState === 'VOID' ? (
      <Badge variant="warning" size="sm">
        <MinusCircle className="w-3.5 h-3.5" />
        <span>Void</span>
      </Badge>
    ) : (
      <Badge variant="warning" size="sm">
        <Clock className="w-3.5 h-3.5" />
        <span>Pending</span>
      </Badge>
    );

  const handleSelectRowDetail =
    row.fixture && onSelectFixtureDetail
      ? () => onSelectFixtureDetail(row.fixture!)
      : undefined;

  return (
    <div className="list-item-contain transition-colors duration-150">
      <div className="min-h-[2.75rem] px-3 py-2 hover:bg-theme-card-elevated transition-colors duration-150 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-sm">
        <div
          onClick={handleSelectRowDetail}
          onKeyDown={
            handleSelectRowDetail
              ? (e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    handleSelectRowDetail();
                  }
                }
              : undefined
          }
          role={handleSelectRowDetail ? 'button' : undefined}
          tabIndex={handleSelectRowDetail ? 0 : undefined}
          className={`flex-1 min-w-0 space-y-0.5 rounded-lg ${
            handleSelectRowDetail
              ? 'cursor-pointer group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent'
              : ''
          }`}
        >
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-semibold text-theme-main text-base tracking-[-0.01em]">
              <TeamName
                name={row.homeTeam}
                badge={row.fixture.homeBadge}
                leagueCode={row.fixture.league}
                leagueName={row.leagueLabel}
                fixtureId={row.fixture.id}
                disabled
              />{' '}
              <span className="text-theme-sub font-normal">vs</span>{' '}
              <TeamName
                name={row.awayTeam}
                badge={row.fixture.awayBadge}
                leagueCode={row.fixture.league}
                leagueName={row.leagueLabel}
                fixtureId={row.fixture.id}
                disabled
              />
            </span>
          </div>

          <div className="flex items-center gap-1.5 text-xs text-theme-sub tabular-nums flex-wrap">
            <span className="font-medium">{row.leagueLabel}</span>
            <span aria-hidden="true">·</span>
            <span className="font-normal">{row.matchDate}</span>
            {row.kickOffTime &&
              row.kickOffTime !== 'FT' &&
              row.kickOffTime !== 'TBD' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{row.kickOffTime}</span>
                </>
              )}
          </div>

          <div className="text-sm text-theme-sub font-normal tabular-nums flex items-center gap-1.5 flex-wrap">
            {hasScore ? (
              <span>
                Final Score:{' '}
                <strong className="text-theme-main font-semibold">
                  {row.homeScore} - {row.awayScore}
                </strong>
              </span>
            ) : (
              <span className="text-theme-warning font-medium">
                Score: {row.status === 'LIVE' ? 'In Play' : 'Awaiting Final Result'}
              </span>
            )}
            <span className="text-theme-sub" aria-hidden="true">
              ·
            </span>
            <span>
              <span className="text-theme-dim">{pickCatLabel}:</span>{' '}
              <strong className="text-theme-main font-semibold">{row.predictedLabel}</strong>{' '}
              <span className="text-theme-primary font-semibold">
                ({(row.topProb * 100).toFixed(0)}%)
              </span>
              {row.melbetOdds !== undefined ? (
                <span
                  className="text-theme-sub font-semibold ml-1"
                  title={`Melbet odd for ${row.predictedLabel}: ${row.melbetOdds.toFixed(2)}`}
                >
                  (Melbet @{row.melbetOdds.toFixed(2)})
                </span>
              ) : row.topProb > 0 ? (
                (() => {
                  const normProb = row.topProb > 1 ? row.topProb / 100 : row.topProb;
                  const fairOdd = Math.max(1.02, Math.min(50, 1 / normProb));
                  return (
                    <span
                      className="text-theme-dim font-medium ml-1"
                      title={`Model fair odd for ${row.predictedLabel}: ${fairOdd.toFixed(2)} (Melbet odd unavailable for this market)`}
                    >
                      (Fair @{fairOdd.toFixed(2)})
                    </span>
                  );
                })()
              ) : null}
            </span>
            {row.homeXG !== null &&
              row.homeXG !== undefined &&
              row.awayXG !== null &&
              row.awayXG !== undefined && (
                <>
                  <span className="text-theme-sub" aria-hidden="true">
                    ·
                  </span>
                  <span>
                    xG: {row.homeXG} - {row.awayXG}
                  </span>
                </>
              )}
          </div>
        </div>

        <div className="shrink-0 flex items-center gap-1.5 self-start sm:self-center">
          <FavoriteStarButton
            size="xs"
            isFavorite={isFavoriteLeague}
            label={row.leagueLabel}
            onToggle={() => onToggleFavoriteLeague(row.leagueCode || row.leagueLabel, row.leagueLabel)}
          />
          {totalMarketsCount > 0 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleExpand(row.rowKey);
              }}
              aria-expanded={isExpanded}
              className="h-[1.75rem] min-h-[1.75rem] px-2.5 rounded-lg bg-theme-subtle hover:bg-theme-card-elevated text-xs font-medium text-theme-main inline-flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
              title="Inspect all markets and combo predictions for this match"
            >
              <span>Markets ({totalMarketsCount})</span>
            </button>
          )}
          {statusBadge}
        </div>
      </div>

      {isExpanded && totalMarketsCount > 0 && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="px-3 pb-3 pt-2 bg-theme-subtle space-y-2"
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1 overflow-x-auto no-scrollbar py-0.5">
              {drawerCategoriesWithCounts.map((cat) => {
                const isCatActive = drawerCategory === cat.id;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setDrawerCategory(cat.id)}
                    className={`h-[1.625rem] px-2.5 rounded-lg text-2xs font-medium whitespace-nowrap cursor-pointer transition-colors flex items-center gap-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                      isCatActive
                        ? 'bg-theme-primary text-theme-primary-text font-semibold'
                        : 'bg-theme-card text-theme-sub hover:text-theme-main'
                    }`}
                  >
                    <span>{COMPACT_CATEGORY_LABELS[cat.id]}</span>
                    <span className="tabular-nums opacity-80">{cat.count}</span>
                  </button>
                );
              })}
            </div>

            <span className="text-2xs text-theme-sub tabular-nums">
              {visibleMarkets.length} markets
              {hasScore && ` · FT ${row.homeScore}-${row.awayScore}`}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5 max-h-[16.25rem] overflow-y-auto pr-0.5">
            {visibleMarkets.map((m) => {
              const isSelectedPick = normalizeMarketKey(String(m.key)) === normalizeMarketKey(row.pickKey);
              const marketOutcome = row.hasPendingScore ? 'PENDING' : m.outcome;

              return (
                <div
                  key={`${row.rowKey}_${m.key}`}
                  className={`px-2.5 py-1.5 rounded-xl text-xs flex items-center justify-between gap-2 ${
                    isSelectedPick
                      ? 'bg-theme-card ring-1 ring-theme-accent'
                      : 'bg-theme-card border border-theme-subdued'
                  }`}
                >
                  <div className="min-w-0 flex items-center gap-1.5">
                    <span
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        marketOutcome === 'WON'
                          ? 'bg-theme-success'
                          : marketOutcome === 'LOST'
                          ? 'bg-theme-danger'
                          : 'bg-theme-warning'
                      }`}
                    />
                    <span
                      className={`truncate ${
                        isSelectedPick ? 'font-semibold text-theme-main' : 'font-medium text-theme-main'
                      }`}
                      title={m.name}
                    >
                      {m.name}
                    </span>
                  </div>

                  <div className="shrink-0 flex items-center gap-1.5 tabular-nums whitespace-nowrap">
                    <span className="font-semibold text-theme-main">
                      {(m.probability * 100).toFixed(0)}%
                    </span>
                    {m.marketOdds !== undefined ? (
                      <span
                        className="text-2xs font-semibold text-theme-sub"
                        title={`Melbet odd: ${m.marketOdds.toFixed(2)}`}
                      >
                        (Melbet @{m.marketOdds.toFixed(2)})
                      </span>
                    ) : m.probability > 0 ? (
                      (() => {
                        const normProb = m.probability > 1 ? m.probability / 100 : m.probability;
                        const fairOdd = Math.max(1.02, Math.min(50, 1 / normProb));
                        return (
                          <span
                            className="text-2xs font-medium text-theme-dim"
                            title={`Model fair odd: ${fairOdd.toFixed(2)} (Melbet odd unavailable)`}
                          >
                            (Fair @{fairOdd.toFixed(2)})
                          </span>
                        );
                      })()
                    ) : null}
                    <span
                      className={`text-2xs font-semibold ${
                        marketOutcome === 'WON'
                          ? 'text-theme-success'
                          : marketOutcome === 'LOST'
                          ? 'text-theme-danger'
                          : 'text-theme-warning'
                      }`}
                    >
                      {marketOutcome === 'WON'
                        ? 'Hit'
                        : marketOutcome === 'LOST'
                        ? 'Miss'
                        : marketOutcome === 'VOID'
                        ? 'Void'
                        : 'Pend'}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
});
