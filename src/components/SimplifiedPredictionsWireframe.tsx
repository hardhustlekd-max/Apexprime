import React, { useMemo, useEffect, useRef, useCallback } from 'react';
import { ChevronDown } from 'lucide-react';
import { BetSelection, Fixture, LeagueGroupDTO, LeagueOptionDTO } from '../core/types.js';
import { formatMatchDateTime } from '../core/dateUtils.js';
import {
  extractMelbetOddFromScraped,
  resolveMelbetOddsForDisplay,
  resolvePickMarketKey,
} from '../core/marketEvaluator.js';
import { isAboveMinRecommendationOdds } from '../core/oddsMath.js';
import { usePersistedState } from '../core/workspacePersistence.js';
import {
  formatFavoriteLeagueDisplayName,
  isLeagueFavorited,
  toggleFavoriteLeague,
  useFavoriteLeagues,
} from '../core/favoriteLeagues.js';
import { isLeagueRefMatch } from '../core/topWinningLeagues.js';
import {
  formatLeagueRuleBadge,
  resolveTierRuleFallback,
} from '../core/leagueRules.js';
import { FavoriteStarButton, PaginationBar, TeamAvatar, TeamName } from './ui/index.js';

interface SimplifiedPredictionsWireframeProps {
  fixtures: Fixture[];
  groups?: LeagueGroupDTO[];
  leaguesCatalog?: LeagueOptionDTO[];
  onSelectDetail: (fixture: Fixture) => void;
  marketFilter?: string;
  sortBy?: 'DEFAULT' | 'PROB_DESC' | 'PROB_ASC' | 'HOME_DESC' | 'DRAW_DESC' | 'AWAY_DESC';
  onSelectSortBy?: (s: 'DEFAULT' | 'PROB_DESC' | 'PROB_ASC' | 'HOME_DESC' | 'DRAW_DESC' | 'AWAY_DESC') => void;
  selectedFixtureId?: string | number;
  onAddSelection?: (selection: BetSelection) => void;
  selectedMarketByFixture?: ReadonlyMap<string, string>;
  selectedSelections?: BetSelection[];
  /** League-level pagination, shared with Cards mode (owned by FixturesList). */
  leaguePage: number;
  onLeaguePageChange: (page: number) => void;
  leaguePageSize: number;
  onLeaguePageSizeChange: (size: number) => void;
  /** Per-league fixture pages, shared with Cards mode. */
  groupPages: Record<string, number>;
  onGroupPageChange: (headerKey: string, page: number) => void;
  onGroupPagesReset: () => void;
  groupPageSize: number;
  onGroupPageSizeChange: (size: number) => void;
}

interface FixtureRowProps {
  fixture: Fixture;
  showLeagueInRow: boolean;
  isSelected: boolean;
  marketFilter: string;
  onSelectDetail: (fixture: Fixture) => void;
  onAddSelection?: (selection: BetSelection) => void;
  selectedMarketKey?: string;
  selectedSelections?: BetSelection[];
}

const FixtureRow: React.FC<FixtureRowProps> = React.memo(({
  fixture,
  showLeagueInRow,
  isSelected,
  marketFilter,
  onSelectDetail,
  onAddSelection,
  selectedMarketKey,
  selectedSelections = [],
}) => {
  const isLive = fixture.status === 'LIVE';
  const kickOff = formatMatchDateTime(fixture.matchDate, fixture.kickOffTime || '19:00', fixture.timestamp).timeStr;
  const hasPred = fixture.hasPrediction ?? Boolean(fixture.prediction || fixture.probs);
  const probs = fixture.probs;

  const homeProb = hasPred && probs ? probs.home : null;
  const drawProb = hasPred && probs ? probs.draw : null;
  const awayProb = hasPred && probs ? probs.away : null;
  const over25 = hasPred && probs ? probs.over25 : null;
  const under25 = hasPred && probs ? probs.under25 : null;
  const bttsYes = hasPred && probs ? probs.bttsYes : null;
  const bttsNo = hasPred && probs ? probs.bttsNo : null;

  const canBet = Boolean(
    onAddSelection &&
      fixture.status !== 'FINISHED' &&
      fixture.status !== 'CANCELLED' &&
      fixture.status !== 'POSTPONED'
  );
  const isSel = (marketKey: string) =>
    selectedMarketKey !== undefined
      ? selectedMarketKey === marketKey
      : selectedSelections.some((s) => s.fixtureId === fixture.id && s.marketKey === marketKey);

  const passesRowMinOdds = (marketKey: string, probability: number): boolean =>
    isAboveMinRecommendationOdds(probability, extractMelbetOddFromScraped(marketKey, fixture.marketOdds));

  // Melbet odds only — no fair-odds fallback exists anymore: a market
  // with no Melbet price has no display odd and cannot enter the slip.
  const getOddsForMarket = (marketKey: string) =>
    resolveMelbetOddsForDisplay(marketKey, fixture.marketOdds);

  const hasMelbetOddsFor = (marketKey: string): boolean => {
    const odd = extractMelbetOddFromScraped(marketKey, fixture.marketOdds);
    return odd !== undefined && odd > 1.01;
  };

  const handleAddBet = (e: React.MouseEvent, marketKey: string, marketName: string) => {
    e.stopPropagation();
    if (!canBet || !onAddSelection) return;
    const { odds, isMelbet } = getOddsForMarket(marketKey);
    // Fail closed: without a real Melbet odd nothing enters the slip.
    // App.handleToggleSelection refuses non-Melbet adds (removal of an
    // already-added selection is still allowed). The buttons below are
    // disabled without Melbet odds as well — this is the backstop, not the UI.
    if (!isMelbet || odds === undefined) return;
    onAddSelection({
      fixtureId: fixture.id,
      homeTeam: fixture.homeTeam,
      awayTeam: fixture.awayTeam,
      leagueName: fixture.leagueName || fixture.stage || 'League',
      marketKey,
      marketName,
      odds,
      isMelbet,
      matchDate: fixture.matchDate,
      kickOffTime: fixture.kickOffTime,
      timestamp: fixture.timestamp,
      score: fixture.score,
    });
  };

  const pick = (() => {
    if (!hasPred) return null;
    if (marketFilter !== 'MOST_LIKELY' && fixture.activeMarketPick) {
      if (!passesRowMinOdds(fixture.activeMarketPick.key, fixture.activeMarketPick.probability)) {
        return null;
      }
      return {
        key: fixture.activeMarketPick.key,
        type: 'MARKET',
        shortLabel: fixture.activeMarketPick.shortLabel,
        label: fixture.activeMarketPick.label,
        probabilityPercent: fixture.activeMarketPick.probabilityPercent,
        probabilityFormatted: fixture.activeMarketPick.probabilityFormatted,
      };
    }
    if (marketFilter === 'COMBOS') {
      if (fixture.comboPick && passesRowMinOdds(fixture.comboPick.key, fixture.comboPick.probability)) {
        return {
          key: fixture.comboPick.key,
          type: 'COMBO',
          shortLabel: fixture.comboPick.shortLabel,
          label: fixture.comboPick.label,
          probabilityPercent: fixture.comboPick.probabilityPercent,
          probabilityFormatted: fixture.comboPick.probabilityFormatted,
        };
      }
      return null;
    }
    if (marketFilter === 'DOUBLE_CHANCE') {
      if (fixture.dcPick && passesRowMinOdds(fixture.dcPick.key, fixture.dcPick.probability)) {
        return {
          key: fixture.dcPick.key,
          type: fixture.dcPick.shortLabel,
          shortLabel: fixture.dcPick.shortLabel,
          label: fixture.dcPick.label,
          probabilityPercent: fixture.dcPick.probabilityPercent,
          probabilityFormatted: fixture.dcPick.probabilityFormatted,
        };
      }
      if (homeProb !== null && drawProb !== null && awayProb !== null) {
        const dc1X = Math.min(99, homeProb + drawProb);
        const dcX2 = Math.min(99, awayProb + drawProb);
        const bestDc = [
          { key: 'DOUBLE_CHANCE_1X' as const, sl: '1X', label: `${fixture.homeTeam} or Draw (1X)`, pct: dc1X },
          { key: 'DOUBLE_CHANCE_X2' as const, sl: 'X2', label: `Draw or ${fixture.awayTeam} (X2)`, pct: dcX2 },
        ]
          .filter((c) => passesRowMinOdds(c.key, c.pct / 100))
          .sort((a, b) => b.pct - a.pct)[0];
        if (!bestDc) return null;
        return {
          key: bestDc.key,
          type: bestDc.sl,
          shortLabel: bestDc.sl,
          label: bestDc.label,
          probabilityPercent: bestDc.pct,
          probabilityFormatted: `${(bestDc.pct ?? 0).toFixed(1)}%`,
        };
      }
      return null;
    }
    if (marketFilter === 'OVER_UNDER' && over25 !== null && under25 !== null) {
      const ouCandidates: Array<{ key: string; sl: string; label: string; pct: number }> = [
        { key: 'OVER_25', sl: 'O2.5', label: 'Over 2.5 Goals', pct: over25 },
        { key: 'UNDER_25', sl: 'U2.5', label: 'Under 2.5 Goals', pct: under25 },
      ];
      if (typeof fixture.prediction?.over15Prob === 'number' && fixture.prediction.over15Prob > 0) {
        const o15 = Number((fixture.prediction.over15Prob * 100).toFixed(1));
        const u15 = Number((100 - o15).toFixed(1));
        ouCandidates.push({ key: 'OVER_15', sl: 'O1.5', label: 'Over 1.5 Goals', pct: o15 });
        ouCandidates.push({ key: 'UNDER_15', sl: 'U1.5', label: 'Under 1.5 Goals', pct: u15 });
      }
      if (typeof fixture.prediction?.over35Prob === 'number' && fixture.prediction.over35Prob > 0) {
        const o35 = Number((fixture.prediction.over35Prob * 100).toFixed(1));
        const u35 = Number((100 - o35).toFixed(1));
        ouCandidates.push({ key: 'OVER_35', sl: 'O3.5', label: 'Over 3.5 Goals', pct: o35 });
        ouCandidates.push({ key: 'UNDER_35', sl: 'U3.5', label: 'Under 3.5 Goals', pct: u35 });
      }
      const bestOu = ouCandidates
        .filter((c) => passesRowMinOdds(c.key, c.pct / 100))
        .sort((a, b) => b.pct - a.pct)[0];
      if (!bestOu) return null;
      return {
        key: bestOu.key,
        type: bestOu.sl,
        shortLabel: bestOu.sl,
        label: bestOu.label,
        probabilityPercent: bestOu.pct,
        probabilityFormatted: `${(bestOu.pct ?? 0).toFixed(1)}%`,
      };
    }
    if (marketFilter === 'BTTS' && bttsYes !== null && bttsNo !== null) {
      const bestBtts = [
        { key: 'BTTS_YES' as const, t: 'BTTS_Y', sl: 'GG', label: 'Both Teams To Score (Yes)', pct: bttsYes },
        { key: 'BTTS_NO' as const, t: 'BTTS_N', sl: 'NG', label: 'Both Teams To Score (No)', pct: bttsNo },
      ]
        .filter((c) => passesRowMinOdds(c.key, c.pct / 100))
        .sort((a, b) => b.pct - a.pct)[0];
      if (!bestBtts) return null;
      return {
        key: bestBtts.key,
        type: bestBtts.t,
        shortLabel: bestBtts.sl,
        label: bestBtts.label,
        probabilityPercent: bestBtts.pct,
        probabilityFormatted: `${(bestBtts.pct ?? 0).toFixed(1)}%`,
      };
    }
    if (marketFilter === 'MOST_LIKELY' && fixture.highestPick) {
      if (!fixture.highestPick.key || passesRowMinOdds(fixture.highestPick.key, fixture.highestPick.probability)) {
        const sl =
          fixture.highestPick.type === 'BTTS_Y'
            ? 'GG'
            : fixture.highestPick.type === 'BTTS_N'
            ? 'NG'
            : fixture.highestPick.shortLabel;
        return {
          ...fixture.highestPick,
          shortLabel: sl,
        };
      }
    }
    if (
      fixture.authoritativePick &&
      passesRowMinOdds(fixture.authoritativePick.key, fixture.authoritativePick.probability)
    ) {
      return fixture.authoritativePick;
    }
    return null;
  })();

  const pickKey = resolvePickMarketKey(pick, marketFilter);
  const isPickSelected = Boolean(pick && isSel(pickKey));
  // Best-pick fix 1: the pick row is only tappable when Melbet has a price
  // for it; otherwise it stays visible but disabled (see below).
  const pickHasMelbetOdds = Boolean(pick && hasMelbetOddsFor(pickKey));

  const tier = marketFilter === 'MOST_LIKELY' ? fixture.mostLikelyOutcome?.convictionTier : undefined;
  const reason = marketFilter === 'MOST_LIKELY' ? fixture.mostLikelyOutcome?.selectionReason : undefined;
  const isTwoWayCoinFlip =
    Boolean(pick) &&
    ((marketFilter === 'OVER_UNDER' && pick!.probabilityPercent < 60) ||
      ((marketFilter === 'BTTS' || marketFilter === 'DOUBLE_CHANCE') && pick!.probabilityPercent < 55));
  const isSkipPick = tier === 'SKIP' || isTwoWayCoinFlip;

  const isFinished = fixture.status === 'FINISHED';
  const hasScore = Boolean(fixture.score && fixture.score.home !== undefined && fixture.score.away !== undefined);
  const homeWonScore = isFinished && hasScore && (fixture.score!.home ?? 0) > (fixture.score!.away ?? 0);
  const awayWonScore = isFinished && hasScore && (fixture.score!.away ?? 0) > (fixture.score!.home ?? 0);

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onSelectDetail(fixture)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelectDetail(fixture);
        }
      }}
      className={`list-item-contain group flex flex-col sm:flex-row sm:items-center sm:justify-between min-h-[3.5rem] px-3 sm:px-4 py-2.5 sm:py-2 border-b border-theme-subdued last:border-b-0 transition-colors duration-150 cursor-pointer gap-2 sm:gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent ${
        isSelected
          ? 'bg-theme-primary-subtle/80'
          : isLive
          ? 'bg-rose-500/[0.045] hover:bg-rose-500/[0.085]'
          : 'bg-transparent hover:bg-theme-subtle/55'
      }`}
    >
      {/* Primary Top Row on Mobile / Left+Center Columns on Desktop */}
      <div className="flex items-center gap-2.5 sm:gap-3 min-w-0 flex-1 w-full sm:w-auto">
        {/* Left Time / Status Gutter */}
        <div className="w-[2.75rem] sm:w-[3.375rem] pr-2 sm:pr-2.5 border-r border-theme-subdued flex flex-col items-center justify-center text-center shrink-0 tabular-nums self-stretch">
          {isLive ? (
            <>
              <span className="inline-flex items-center gap-1 text-2xs font-bold text-theme-live leading-tight">
                <span className="w-1.5 h-1.5 rounded-full bg-theme-live animate-pulse shrink-0" />
                <span>Live</span>
              </span>
              {fixture.minute ? (
                <span className="text-2xs font-semibold text-theme-live leading-tight mt-0.5">
                  {fixture.minute}&apos;
                </span>
              ) : null}
            </>
          ) : isFinished ? (
            <span className="text-xs font-medium text-theme-dim leading-tight">FT</span>
          ) : (
            <span className="text-xs font-medium text-theme-sub leading-tight">{kickOff}</span>
          )}
        </div>

        {/* Match Info Column */}
        <div className="flex-1 flex flex-col justify-center gap-1 min-w-0">
          {/* Home Team */}
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-2 flex-1 min-w-0">
              <TeamAvatar src={fixture.homeBadge} name={fixture.homeTeam} size="xs" />
              <TeamName
                name={fixture.homeTeam}
                badge={fixture.homeBadge}
                leagueCode={fixture.league}
                leagueName={fixture.leagueName || fixture.stage}
                fixtureId={fixture.id}
                disabled
                className={`min-w-0 block text-sm leading-snug sm:truncate sm:whitespace-nowrap transition-colors group-hover:text-theme-primary ${
                  awayWonScore ? 'font-normal text-theme-sub' : 'font-semibold text-theme-main'
                }`}
                title={fixture.homeTeam}
              />
            </div>
            {hasScore && (
              <span
                className={`tabular-nums text-sm shrink-0 min-w-[1.25rem] text-right ${
                  isLive
                    ? 'font-bold text-theme-live'
                    : homeWonScore
                    ? 'font-bold text-theme-main'
                    : 'font-medium text-theme-sub'
                }`}
              >
                {fixture.score!.home}
              </span>
            )}
          </div>

          {/* Away Team */}
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-2 flex-1 min-w-0">
              <TeamAvatar src={fixture.awayBadge} name={fixture.awayTeam} size="xs" />
              <TeamName
                name={fixture.awayTeam}
                badge={fixture.awayBadge}
                leagueCode={fixture.league}
                leagueName={fixture.leagueName || fixture.stage}
                fixtureId={fixture.id}
                disabled
                className={`min-w-0 block text-sm leading-snug sm:truncate sm:whitespace-nowrap transition-colors group-hover:text-theme-primary ${
                  homeWonScore ? 'font-normal text-theme-sub' : 'font-medium text-theme-main'
                }`}
                title={fixture.awayTeam}
              />
            </div>
            {hasScore && (
              <span
                className={`tabular-nums text-sm shrink-0 min-w-[1.25rem] text-right ${
                  isLive
                    ? 'font-bold text-theme-live'
                    : awayWonScore
                    ? 'font-bold text-theme-main'
                    : 'font-medium text-theme-sub'
                }`}
              >
                {fixture.score!.away}
              </span>
            )}
          </div>

          {/* Competition name only in flat percentage-sorted view */}
          {showLeagueInRow && (
            <div className="text-2xs font-normal text-theme-dim truncate leading-tight">
              {fixture.leagueName || fixture.league}
            </div>
          )}
        </div>
      </div>

      {/* Prediction Data Columns */}
      <div
        className={`${
          hasPred ? 'flex' : 'hidden sm:flex'
        } items-center justify-between sm:justify-end gap-2 sm:gap-3 shrink-0 w-full sm:w-auto pl-[3.375rem] sm:pl-0 pt-1.5 sm:pt-0 border-t border-theme-subdued/45 sm:border-t-0`}
      >
        {/* Section 1: Model Pick */}
        <div
          className="w-[4.75rem] sm:w-[5.75rem] flex items-center justify-center shrink-0"
          title={
            isSkipPick
              ? reason || 'Skipped — coin-flip / low-conviction match with no actionable edge'
              : pick
              ? `Model Pick: ${pick.label} (${pick.probabilityFormatted})${tier ? ` [${tier}]` : ''}${reason ? ` — ${reason}` : ''}`
              : 'No Prediction in Database'
          }
        >
          {pick && hasPred ? (
            isSkipPick ? (
              <span className="text-xs font-medium text-theme-dim whitespace-nowrap">
                Skip
              </span>
            ) : canBet ? (
              <button
                type="button"
                aria-pressed={isPickSelected}
                disabled={!pickHasMelbetOdds}
                onClick={(e) => handleAddBet(e, pickKey, pick.label)}
                title={pickHasMelbetOdds ? `Tap to ${isPickSelected ? 'remove' : 'add'} ${pick.label} to Bet Builder` : `No Melbet odds for ${pick.label}`}
                className={`w-full h-[2.125rem] px-1.5 sm:px-2 flex items-center justify-center gap-1 tabular-nums rounded-lg border text-xs whitespace-nowrap cursor-pointer touch-manipulation disabled:opacity-50 disabled:cursor-not-allowed transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  isPickSelected
                    ? 'bg-theme-primary border-theme-primary text-theme-primary-text font-bold'
                    : 'bg-theme-primary-subtle/75 border-theme-accent/25 hover:bg-theme-primary-subtle hover:border-theme-accent/50'
                }`}
              >
                <span
                  className={`truncate leading-none font-semibold tabular-nums ${
                    isPickSelected ? 'text-theme-primary-text' : 'text-theme-model-pick'
                  }`}
                >
                  {pick.shortLabel || pick.type || '1'}
                </span>
                <span
                  className={`inline-block shrink-0 font-semibold tabular-nums ${
                    isPickSelected ? 'text-theme-primary-text/90' : 'text-theme-main'
                  }`}
                >
                  {(pick.probabilityPercent ?? 0).toFixed(0)}%
                </span>
              </button>
            ) : (
              <div className="w-full h-[2.125rem] px-1.5 sm:px-2 flex items-center justify-center gap-1 rounded-lg bg-theme-primary-subtle/60 border border-theme-accent/20 tabular-nums text-xs">
                <span className="truncate leading-none font-semibold text-theme-model-pick tabular-nums">
                  {pick.shortLabel || pick.type || '1'}
                </span>
                <span className="inline-block shrink-0 font-semibold text-theme-main tabular-nums">
                  {(pick.probabilityPercent ?? 0).toFixed(0)}%
                </span>
              </div>
            )
          ) : (
            <span className="text-xs font-normal text-theme-dim">—</span>
          )}
        </div>

        {/* Section 2: Clean De-Boxed Probabilities + Proportional Balance Bar */}
        <div className="flex-1 sm:flex-none flex flex-col gap-1 min-w-0">
          <div className="flex items-center justify-end gap-1 tabular-nums text-xs sm:text-sm whitespace-nowrap">
            {marketFilter === 'OVER_UNDER' ? (
              <>
                {canBet && over25 !== null ? (
                  <button
                    type="button"
                    aria-pressed={isSel('OVER_25')}
                    disabled={!hasMelbetOddsFor('OVER_25')}
                    onClick={(e) => handleAddBet(e, 'OVER_25', 'Over 2.5 Goals')}
                    title={hasMelbetOddsFor('OVER_25') ? 'Tap to add Over 2.5 Goals to Bet Builder' : 'No Melbet odds for Over 2.5 Goals'}
                    className={`flex-1 sm:flex-none sm:w-[2.75rem] h-[2rem] px-1.5 sm:px-0 flex items-center justify-center gap-1 rounded-lg whitespace-nowrap shrink-0 cursor-pointer touch-manipulation disabled:opacity-50 disabled:cursor-not-allowed transition-[background-color,color,transform] duration-150 tabular-nums active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                      isSel('OVER_25')
                        ? 'bg-theme-primary text-theme-primary-text font-bold'
                        : over25 >= 50
                        ? 'bg-theme-primary-subtle/80 text-theme-primary font-semibold hover:bg-theme-primary/20'
                        : 'bg-transparent text-theme-sub font-medium hover:bg-theme-subtle hover:text-theme-main'
                    }`}
                  >
                    <span className="sm:hidden text-2xs opacity-70 font-medium">O2.5</span>
                    <span>{(over25 ?? 0).toFixed(0)}</span>
                  </button>
                ) : (
                  <span
                    className={`flex-1 sm:flex-none sm:w-[2.75rem] h-[2rem] px-1.5 sm:px-0 flex items-center justify-center gap-1 rounded-lg whitespace-nowrap shrink-0 tabular-nums ${
                      over25 && over25 >= 50
                        ? 'bg-theme-primary-subtle/80 text-theme-primary font-semibold'
                        : 'text-theme-sub font-normal'
                    }`}
                  >
                    <span className="sm:hidden text-2xs opacity-70 font-medium">O2.5</span>
                    <span>{over25 !== null ? (over25 ?? 0).toFixed(0) : '—'}</span>
                  </span>
                )}
                {canBet && under25 !== null ? (
                  <button
                    type="button"
                    aria-pressed={isSel('UNDER_25')}
                    disabled={!hasMelbetOddsFor('UNDER_25')}
                    onClick={(e) => handleAddBet(e, 'UNDER_25', 'Under 2.5 Goals')}
                    title={hasMelbetOddsFor('UNDER_25') ? 'Tap to add Under 2.5 Goals to Bet Builder' : 'No Melbet odds for Under 2.5 Goals'}
                    className={`flex-1 sm:flex-none sm:w-[2.75rem] h-[2rem] px-1.5 sm:px-0 flex items-center justify-center gap-1 rounded-lg whitespace-nowrap shrink-0 cursor-pointer touch-manipulation disabled:opacity-50 disabled:cursor-not-allowed transition-[background-color,color,transform] duration-150 tabular-nums active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                      isSel('UNDER_25')
                        ? 'bg-theme-primary text-theme-primary-text font-bold'
                        : under25 >= 50
                        ? 'bg-theme-primary-subtle/80 text-theme-primary font-semibold hover:bg-theme-primary/20'
                        : 'bg-transparent text-theme-sub font-medium hover:bg-theme-subtle hover:text-theme-main'
                    }`}
                  >
                    <span className="sm:hidden text-2xs opacity-70 font-medium">U2.5</span>
                    <span>{(under25 ?? 0).toFixed(0)}</span>
                  </button>
                ) : (
                  <span
                    className={`flex-1 sm:flex-none sm:w-[2.75rem] h-[2rem] px-1.5 sm:px-0 flex items-center justify-center gap-1 rounded-lg whitespace-nowrap shrink-0 tabular-nums ${
                      under25 && under25 >= 50
                        ? 'bg-theme-primary-subtle/80 text-theme-primary font-semibold'
                        : 'text-theme-sub font-normal'
                    }`}
                  >
                    <span className="sm:hidden text-2xs opacity-70 font-medium">U2.5</span>
                    <span>{under25 !== null ? (under25 ?? 0).toFixed(0) : '—'}</span>
                  </span>
                )}
              </>
            ) : marketFilter === 'BTTS' ? (
              <>
                {canBet && bttsYes !== null ? (
                  <button
                    type="button"
                    aria-pressed={isSel('BTTS_YES')}
                    disabled={!hasMelbetOddsFor('BTTS_YES')}
                    onClick={(e) => handleAddBet(e, 'BTTS_YES', 'Both Teams To Score (Yes)')}
                    title={hasMelbetOddsFor('BTTS_YES') ? 'Tap to add BTTS Yes to Bet Builder' : 'No Melbet odds for BTTS Yes'}
                    className={`flex-1 sm:flex-none sm:w-[2.75rem] h-[2rem] px-1.5 sm:px-0 flex items-center justify-center gap-1 rounded-lg whitespace-nowrap shrink-0 cursor-pointer touch-manipulation disabled:opacity-50 disabled:cursor-not-allowed transition-[background-color,color,transform] duration-150 tabular-nums active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                      isSel('BTTS_YES')
                        ? 'bg-theme-primary text-theme-primary-text font-bold'
                        : bttsYes >= 50
                        ? 'bg-theme-primary-subtle/80 text-theme-primary font-semibold hover:bg-theme-primary/20'
                        : 'bg-transparent text-theme-sub font-medium hover:bg-theme-subtle hover:text-theme-main'
                    }`}
                  >
                    <span className="sm:hidden text-2xs opacity-70 font-medium">Yes</span>
                    <span>{(bttsYes ?? 0).toFixed(0)}</span>
                  </button>
                ) : (
                  <span
                    className={`flex-1 sm:flex-none sm:w-[2.75rem] h-[2rem] px-1.5 sm:px-0 flex items-center justify-center gap-1 rounded-lg whitespace-nowrap shrink-0 tabular-nums ${
                      bttsYes && bttsYes >= 50
                        ? 'bg-theme-primary-subtle/80 text-theme-primary font-semibold'
                        : 'text-theme-sub font-normal'
                    }`}
                  >
                    <span className="sm:hidden text-2xs opacity-70 font-medium">Yes</span>
                    <span>{bttsYes !== null ? (bttsYes ?? 0).toFixed(0) : '—'}</span>
                  </span>
                )}
                {canBet && bttsNo !== null ? (
                  <button
                    type="button"
                    aria-pressed={isSel('BTTS_NO')}
                    disabled={!hasMelbetOddsFor('BTTS_NO')}
                    onClick={(e) => handleAddBet(e, 'BTTS_NO', 'Both Teams To Score (No)')}
                    title={hasMelbetOddsFor('BTTS_NO') ? 'Tap to add BTTS No to Bet Builder' : 'No Melbet odds for BTTS No'}
                    className={`flex-1 sm:flex-none sm:w-[2.75rem] h-[2rem] px-1.5 sm:px-0 flex items-center justify-center gap-1 rounded-lg whitespace-nowrap shrink-0 cursor-pointer touch-manipulation disabled:opacity-50 disabled:cursor-not-allowed transition-[background-color,color,transform] duration-150 tabular-nums active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                      isSel('BTTS_NO')
                        ? 'bg-theme-primary text-theme-primary-text font-bold'
                        : bttsNo >= 50
                        ? 'bg-theme-primary-subtle/80 text-theme-primary font-semibold hover:bg-theme-primary/20'
                        : 'bg-transparent text-theme-sub font-medium hover:bg-theme-subtle hover:text-theme-main'
                    }`}
                  >
                    <span className="sm:hidden text-2xs opacity-70 font-medium">No</span>
                    <span>{(bttsNo ?? 0).toFixed(0)}</span>
                  </button>
                ) : (
                  <span
                    className={`flex-1 sm:flex-none sm:w-[2.75rem] h-[2rem] px-1.5 sm:px-0 flex items-center justify-center gap-1 rounded-lg whitespace-nowrap shrink-0 tabular-nums ${
                      bttsNo && bttsNo >= 50
                        ? 'bg-theme-primary-subtle/80 text-theme-primary font-semibold'
                        : 'text-theme-sub font-normal'
                    }`}
                  >
                    <span className="sm:hidden text-2xs opacity-70 font-medium">No</span>
                    <span>{bttsNo !== null ? (bttsNo ?? 0).toFixed(0) : '—'}</span>
                  </span>
                )}
              </>
            ) : (
              <>
                {canBet && homeProb !== null ? (
                  <button
                    type="button"
                    aria-pressed={isSel('HOME_WIN')}
                    disabled={!hasMelbetOddsFor('HOME_WIN')}
                    onClick={(e) => handleAddBet(e, 'HOME_WIN', `${fixture.homeTeam} Win`)}
                    title={hasMelbetOddsFor('HOME_WIN') ? 'Tap to add Home Win (1) to Bet Builder' : 'No Melbet odds for Home Win (1)'}
                    className={`flex-1 sm:flex-none sm:w-[2.5rem] h-[2rem] px-1 sm:px-0 flex items-center justify-center gap-1 rounded-lg whitespace-nowrap shrink-0 cursor-pointer touch-manipulation disabled:opacity-50 disabled:cursor-not-allowed transition-[background-color,color,transform] duration-150 tabular-nums active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                      isSel('HOME_WIN')
                        ? 'bg-theme-primary text-theme-primary-text font-bold'
                        : homeProb >= 50
                        ? 'bg-theme-primary-subtle/80 text-theme-primary font-semibold hover:bg-theme-primary/20'
                        : homeProb >= 35
                        ? 'bg-transparent text-theme-main font-semibold hover:bg-theme-subtle'
                        : 'bg-transparent text-theme-sub font-normal hover:bg-theme-subtle hover:text-theme-main'
                    }`}
                  >
                    <span className="sm:hidden text-2xs opacity-70 font-medium">1</span>
                    <span>{(homeProb ?? 0).toFixed(0)}</span>
                  </button>
                ) : (
                  <span
                    className={`flex-1 sm:flex-none sm:w-[2.5rem] h-[2rem] px-1 sm:px-0 flex items-center justify-center gap-1 rounded-lg whitespace-nowrap shrink-0 tabular-nums ${
                      homeProb && homeProb >= 50
                        ? 'bg-theme-primary-subtle/80 text-theme-primary font-semibold'
                        : homeProb && homeProb >= 35
                        ? 'text-theme-main font-semibold'
                        : 'text-theme-sub font-normal'
                    }`}
                  >
                    <span className="sm:hidden text-2xs opacity-70 font-medium">1</span>
                    <span>{homeProb !== null ? (homeProb ?? 0).toFixed(0) : '—'}</span>
                  </span>
                )}
                {canBet && drawProb !== null ? (
                  <button
                    type="button"
                    aria-pressed={isSel('DRAW')}
                    disabled={!hasMelbetOddsFor('DRAW')}
                    onClick={(e) => handleAddBet(e, 'DRAW', 'Draw')}
                    title={hasMelbetOddsFor('DRAW') ? 'Tap to add Draw (X) to Bet Builder' : 'No Melbet odds for Draw (X)'}
                    className={`flex-1 sm:flex-none sm:w-[2.5rem] h-[2rem] px-1 sm:px-0 flex items-center justify-center gap-1 rounded-lg whitespace-nowrap shrink-0 cursor-pointer touch-manipulation disabled:opacity-50 disabled:cursor-not-allowed transition-[background-color,color,transform] duration-150 tabular-nums active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                      isSel('DRAW')
                        ? 'bg-theme-primary text-theme-primary-text font-bold'
                        : drawProb >= 35
                        ? 'bg-amber-500/12 text-theme-warning font-semibold hover:bg-amber-500/20'
                        : 'bg-transparent text-theme-sub font-normal hover:bg-theme-subtle hover:text-theme-main'
                    }`}
                  >
                    <span className="sm:hidden text-2xs opacity-70 font-medium">X</span>
                    <span>{(drawProb ?? 0).toFixed(0)}</span>
                  </button>
                ) : (
                  <span
                    className={`flex-1 sm:flex-none sm:w-[2.5rem] h-[2rem] px-1 sm:px-0 flex items-center justify-center gap-1 rounded-lg whitespace-nowrap shrink-0 tabular-nums ${
                      drawProb && drawProb >= 35
                        ? 'bg-amber-500/12 text-theme-warning font-semibold'
                        : 'text-theme-sub font-normal'
                    }`}
                  >
                    <span className="sm:hidden text-2xs opacity-70 font-medium">X</span>
                    <span>{drawProb !== null ? (drawProb ?? 0).toFixed(0) : '—'}</span>
                  </span>
                )}
                {canBet && awayProb !== null ? (
                  <button
                    type="button"
                    aria-pressed={isSel('AWAY_WIN')}
                    disabled={!hasMelbetOddsFor('AWAY_WIN')}
                    onClick={(e) => handleAddBet(e, 'AWAY_WIN', `${fixture.awayTeam} Win`)}
                    title={hasMelbetOddsFor('AWAY_WIN') ? 'Tap to add Away Win (2) to Bet Builder' : 'No Melbet odds for Away Win (2)'}
                    className={`flex-1 sm:flex-none sm:w-[2.5rem] h-[2rem] px-1 sm:px-0 flex items-center justify-center gap-1 rounded-lg whitespace-nowrap shrink-0 cursor-pointer touch-manipulation disabled:opacity-50 disabled:cursor-not-allowed transition-[background-color,color,transform] duration-150 tabular-nums active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                      isSel('AWAY_WIN')
                        ? 'bg-theme-primary text-theme-primary-text font-bold'
                        : awayProb >= 50
                        ? 'bg-theme-primary-subtle/80 text-theme-primary font-semibold hover:bg-theme-primary/20'
                        : awayProb >= 35
                        ? 'bg-transparent text-theme-main font-semibold hover:bg-theme-subtle'
                        : 'bg-transparent text-theme-sub font-normal hover:bg-theme-subtle hover:text-theme-main'
                    }`}
                  >
                    <span className="sm:hidden text-2xs opacity-70 font-medium">2</span>
                    <span>{(awayProb ?? 0).toFixed(0)}</span>
                  </button>
                ) : (
                  <span
                    className={`flex-1 sm:flex-none sm:w-[2.5rem] h-[2rem] px-1 sm:px-0 flex items-center justify-center gap-1 rounded-lg whitespace-nowrap shrink-0 tabular-nums ${
                      awayProb && awayProb >= 50
                        ? 'bg-theme-primary-subtle/80 text-theme-primary font-semibold'
                        : awayProb && awayProb >= 35
                        ? 'text-theme-main font-semibold'
                        : 'text-theme-sub font-normal'
                    }`}
                  >
                    <span className="sm:hidden text-2xs opacity-70 font-medium">2</span>
                    <span>{awayProb !== null ? (awayProb ?? 0).toFixed(0) : '—'}</span>
                  </span>
                )}
              </>
            )}
          </div>

          {/* Whisper-thin Probability Balance Bar */}
          {hasPred && (
            <div className="h-[2px] w-full bg-theme-subtle/80 rounded-full flex overflow-hidden gap-px px-0.5" aria-hidden="true">
              {marketFilter === 'OVER_UNDER' && over25 !== null && under25 !== null ? (
                <>
                  <div style={{ width: `${over25}%` }} className="bg-theme-primary/80 rounded-full" />
                  <div style={{ width: `${under25}%` }} className="bg-theme-dim/40 rounded-full" />
                </>
              ) : marketFilter === 'BTTS' && bttsYes !== null && bttsNo !== null ? (
                <>
                  <div style={{ width: `${bttsYes}%` }} className="bg-theme-primary/80 rounded-full" />
                  <div style={{ width: `${bttsNo}%` }} className="bg-theme-dim/40 rounded-full" />
                </>
              ) : homeProb !== null && drawProb !== null && awayProb !== null ? (
                <>
                  <div style={{ width: `${homeProb}%` }} className="bg-theme-primary/85 rounded-full" />
                  <div style={{ width: `${drawProb}%` }} className="bg-theme-dim/35 rounded-full" />
                  <div style={{ width: `${awayProb}%` }} className="bg-theme-main/55 rounded-full" />
                </>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

export const SimplifiedPredictionsWireframe: React.FC<SimplifiedPredictionsWireframeProps> = React.memo(({
  fixtures,
  groups,
  leaguesCatalog,
  onSelectDetail,
  marketFilter = 'MOST_LIKELY',
  sortBy = 'DEFAULT',
  onSelectSortBy,
  selectedFixtureId,
  onAddSelection,
  selectedMarketByFixture,
  selectedSelections = [],
  leaguePage,
  onLeaguePageChange,
  leaguePageSize,
  onLeaguePageSizeChange,
  groupPages,
  onGroupPageChange,
  onGroupPagesReset,
  groupPageSize,
  onGroupPageSizeChange,
}) => {
  const listTopRef = useRef<HTMLDivElement>(null);
  const [currentPage, setCurrentPage] = usePersistedState<number>('wireframe.currentPage', 1);
  const [pageSize, setPageSize] = usePersistedState<number>('wireframe.pageSize', 10);
  const [expandedLeagues, setExpandedLeagues] = usePersistedState<Record<string, boolean>>(
    'wireframe.expandedLeagues',
    {}
  );
  const favorites = useFavoriteLeagues();

  const rankedLeaguesPool = useMemo(
    () => (leaguesCatalog || []).filter((l) => l.isTopWinning || l.isMostLosing),
    [leaguesCatalog]
  );

  const rankedLeagueByCode = useMemo(() => {
    const map = new Map<string, LeagueOptionDTO>();
    for (const l of rankedLeaguesPool) {
      if (l.code) map.set(l.code.trim().toLowerCase(), l);
      const qualified = formatFavoriteLeagueDisplayName({
        code: l.code,
        name: l.name,
        country: l.country,
      }).trim().toLowerCase();
      if (qualified) map.set(qualified, l);
    }
    return map;
  }, [rankedLeaguesPool]);

  const resolveGroupRanking = useCallback((leagueKey: string, leagueName: string, subDivision?: string): LeagueOptionDTO | null => {
    if (rankedLeaguesPool.length === 0) return null;
    const direct =
      rankedLeagueByCode.get(leagueKey.trim().toLowerCase()) ||
      rankedLeagueByCode.get(leagueName.trim().toLowerCase()) ||
      (subDivision ? rankedLeagueByCode.get(subDivision.trim().toLowerCase()) : undefined);
    if (
      direct &&
      isLeagueRefMatch(
        { code: direct.code || direct.name, name: direct.name, country: direct.country },
        leagueKey,
        leagueName
      )
    ) {
      return direct;
    }
    return (
      rankedLeaguesPool.find((l) =>
        isLeagueRefMatch(
          { code: l.code || l.name, name: l.name, country: l.country },
          leagueKey,
          leagueName
        )
      ) || null
    );
  }, [rankedLeaguesPool, rankedLeagueByCode]);

  // Server already deduplicates and sorts fixtures by active sortBy/marketFilter
  const orderedFixtures = fixtures;

  // O(N) Map reconstruction from server-ordered LeagueGroupDTO[] (zero client sorting or scoring)
  const groupedByLeague = useMemo(() => {
    interface LeagueGroupView {
      leagueKey: string;
      leagueName: string;
      subDivision?: string;
      headerKey: string;
      fixtures: Fixture[];
    }

    const partitionFavoritesFirst = (list: LeagueGroupView[]): LeagueGroupView[] => {
      if (favorites.length === 0) return list;
      const favList: LeagueGroupView[] = [];
      const restList: LeagueGroupView[] = [];
      for (const grp of list) {
        if (isLeagueFavorited(grp.leagueKey, grp.leagueName, favorites)) {
          favList.push(grp);
        } else {
          restList.push(grp);
        }
      }
      return [...favList, ...restList];
    };

    if (groups && groups.length > 0) {
      const fixtureById = new Map<string, Fixture>();
      for (const f of orderedFixtures) {
        if (f.id) fixtureById.set(f.id, f);
      }

      const hydrated: LeagueGroupView[] = [];
      for (const g of groups) {
        const matched: Fixture[] = [];
        for (const id of g.fixtureIds) {
          const item = fixtureById.get(id);
          if (item) matched.push(item);
        }
        if (matched.length > 0) {
          hydrated.push({
            leagueKey: g.leagueKey,
            leagueName: g.leagueName,
            subDivision: g.subDivision,
            headerKey: g.headerKey,
            fixtures: matched,
          });
        }
      }
      if (hydrated.length > 0) {
        return partitionFavoritesFirst(hydrated);
      }
    }

    const groupMap = new Map<string, LeagueGroupView>();
    for (const fixture of orderedFixtures) {
      const leagueKey = fixture.league || fixture.leagueName || 'Other';
      const leagueName = fixture.leagueName || fixture.league || 'Other Competition';
      const subDivision = fixture.stage || fixture.leagueName || fixture.league;
      const headerKey = `${leagueKey}_${subDivision}`;

      let group = groupMap.get(headerKey);
      if (!group) {
        group = {
          leagueKey,
          leagueName,
          subDivision,
          headerKey,
          fixtures: [],
        };
        groupMap.set(headerKey, group);
      }
      group.fixtures.push(fixture);
    }
    return partitionFavoritesFirst(Array.from(groupMap.values()));
  }, [orderedFixtures, groups, favorites]);

  const leagueGroupsSignature = useMemo(
    () => groupedByLeague.map((g) => g.headerKey).join('|'),
    [groupedByLeague]
  );

  const prevWireframeDepsRef = useRef({
    marketFilter,
    sortBy,
    sig: leagueGroupsSignature,
  });
  useEffect(() => {
    const prev = prevWireframeDepsRef.current;
    const filterChanged = prev.marketFilter !== marketFilter || prev.sortBy !== sortBy;
    const populatedSigChanged =
      prev.sig !== '' && leagueGroupsSignature !== '' && prev.sig !== leagueGroupsSignature;

    prevWireframeDepsRef.current = {
      marketFilter,
      sortBy,
      sig: leagueGroupsSignature || prev.sig,
    };

    if (filterChanged || populatedSigChanged) {
      setCurrentPage(1);
      onLeaguePageChange(1);
      onGroupPagesReset();
    }
  }, [marketFilter, sortBy, leagueGroupsSignature, setCurrentPage, onLeaguePageChange, onGroupPagesReset]);

  const toggleLeagueExpand = useCallback((headerKey: string) => {
    setExpandedLeagues((prev) => ({
      ...prev,
      [headerKey]: !(prev[headerKey] ?? true),
    }));
  }, [setExpandedLeagues]);

  const totalPages = Math.max(1, Math.ceil(orderedFixtures.length / pageSize));
  const safeCurrentPage = Math.min(currentPage, totalPages);

  useEffect(() => {
    if (currentPage > totalPages && totalPages > 0) {
      setCurrentPage(totalPages);
    }
  }, [totalPages, currentPage]);

  const paginatedFixtures = useMemo(() => {
    return orderedFixtures.slice(0, safeCurrentPage * pageSize);
  }, [orderedFixtures, safeCurrentPage, pageSize]);

  const startItemIndex = orderedFixtures.length === 0 ? 0 : 1;
  const endItemIndex = Math.min(safeCurrentPage * pageSize, orderedFixtures.length);

  const totalLeaguePages = Math.max(1, Math.ceil(groupedByLeague.length / leaguePageSize));
  const safeLeagueListPage = Math.min(leaguePage, totalLeaguePages);

  useEffect(() => {
    if (leaguePage > totalLeaguePages && totalLeaguePages > 0) {
      onLeaguePageChange(totalLeaguePages);
    }
  }, [totalLeaguePages, leaguePage, onLeaguePageChange]);

  // "Load more" semantics: page N shows leagues 1..N*pageSize (cumulative append),
  // shared with Cards mode — one pagination state for both modes.
  const paginatedLeagues = useMemo(() => {
    return groupedByLeague.slice(0, safeLeagueListPage * leaguePageSize);
  }, [groupedByLeague, safeLeagueListPage, leaguePageSize]);

  const groupMetaByHeaderKey = useMemo(() => {
    const meta = new Map<
      string,
      {
        isFavLeague: boolean;
        groupRanking: LeagueOptionDTO | null;
        ruleBadge: ReturnType<typeof formatLeagueRuleBadge>;
        bestPick: {
          label: string;
          shortLabel?: string;
          probabilityFormatted: string;
          probabilityPercent: number;
        } | null;
      }
    >();
    for (const group of paginatedLeagues) {
      const isFavLeague = isLeagueFavorited(group.leagueKey, group.leagueName, favorites);
      const groupRanking = resolveGroupRanking(group.leagueKey, group.leagueName, group.subDivision);
      const groupRule =
        group.fixtures.find((f) => f.prediction?.leagueRuleContext)?.prediction?.leagueRuleContext ||
        resolveTierRuleFallback(group.leagueKey, group.leagueName, group.subDivision);
      const ruleBadge = formatLeagueRuleBadge(groupRule);
      let bestPick: {
        label: string;
        shortLabel?: string;
        probabilityFormatted: string;
        probabilityPercent: number;
      } | null = null;
      for (const f of group.fixtures) {
        const cand = f.highestPick ?? f.authoritativePick;
        if (cand && (!bestPick || cand.probabilityPercent > bestPick.probabilityPercent)) {
          bestPick = cand;
        }
      }
      meta.set(group.headerKey, {
        isFavLeague,
        groupRanking,
        ruleBadge,
        bestPick,
      });
    }
    return meta;
  }, [paginatedLeagues, favorites, resolveGroupRanking]);

  const leagueStartDisplay = groupedByLeague.length === 0 ? 0 : 1;
  const leagueEndDisplay = Math.min(
    safeLeagueListPage * leaguePageSize,
    groupedByLeague.length
  );

  const isPercentageSortActive = sortBy && sortBy !== 'DEFAULT';
  const areAllLeaguesExpanded =
    paginatedLeagues.length > 0 && paginatedLeagues.every((g) => expandedLeagues[g.headerKey] ?? true);

  const handleToggleAllLeagues = useCallback(() => {
    setExpandedLeagues((prev) => {
      const next = { ...prev };
      for (const g of paginatedLeagues) {
        next[g.headerKey] = !areAllLeaguesExpanded;
      }
      return next;
    });
  }, [paginatedLeagues, areAllLeaguesExpanded, setExpandedLeagues]);

  return (
    <div ref={listTopRef} className="w-full max-w-full space-y-3 text-theme-main font-sans">
      {orderedFixtures.length === 0 ? (
        <div className="p-8 text-center text-theme-sub bg-theme-card border border-theme-subdued rounded-2xl font-medium text-sm">
          No matches found
        </div>
      ) : isPercentageSortActive ? (
        <div className="rounded-2xl overflow-hidden bg-theme-card border border-theme-subdued transition-colors">
          <div className="hidden sm:flex bg-theme-subtle/45 border-b border-theme-subdued items-center justify-between px-3 sm:px-4 py-2 gap-2 sm:gap-3 select-none min-h-[2.5rem]">
            <div className="w-[2.875rem] sm:w-[3.375rem] text-center text-2xs font-medium text-theme-dim shrink-0">
              Time
            </div>
            <div className="flex-1 flex items-center min-w-0">
              <span className="truncate whitespace-nowrap font-medium text-2xs text-theme-dim">Match</span>
            </div>
            <div className="flex items-center justify-end gap-1.5 sm:gap-3 shrink-0">
              <div className="w-[3.75rem] sm:w-[5.75rem] flex items-center justify-center shrink-0">
                <button
                  type="button"
                  onClick={() =>
                    onSelectSortBy?.(sortBy === 'PROB_DESC' ? 'PROB_ASC' : 'PROB_DESC')
                  }
                  className="h-[1.5rem] flex items-center justify-center tabular-nums text-2xs font-medium text-theme-dim hover:text-theme-primary cursor-pointer rounded-md px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                  title="Sort by Model Pick Probability"
                  aria-label="Sort by Model Pick Probability"
                >
                  <span>Pick</span>
                </button>
              </div>
              <div className="flex items-center justify-end gap-0.5 sm:gap-1 tabular-nums text-2xs font-medium text-theme-dim shrink-0">
                {marketFilter === 'OVER_UNDER' ? (
                  <>
                    <span className="w-[2.5rem] sm:w-[2.75rem] h-[1.5rem] flex items-center justify-center text-center">O2.5</span>
                    <span className="w-[2.5rem] sm:w-[2.75rem] h-[1.5rem] flex items-center justify-center text-center">U2.5</span>
                  </>
                ) : marketFilter === 'BTTS' ? (
                  <>
                    <span className="w-[2.5rem] sm:w-[2.75rem] h-[1.5rem] flex items-center justify-center text-center">Yes</span>
                    <span className="w-[2.5rem] sm:w-[2.75rem] h-[1.5rem] flex items-center justify-center text-center">No</span>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        onSelectSortBy?.(sortBy === 'HOME_DESC' ? 'DEFAULT' : 'HOME_DESC')
                      }
                      className={`h-[1.5rem] w-[2.125rem] sm:w-[2.5rem] flex items-center justify-center rounded-md cursor-pointer hover:text-theme-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                        sortBy === 'HOME_DESC' ? 'text-theme-primary font-semibold' : ''
                      }`}
                      title="Sort by Home Win %"
                      aria-label="Sort by Home Win %"
                    >
                      <span>1</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        onSelectSortBy?.(sortBy === 'DRAW_DESC' ? 'DEFAULT' : 'DRAW_DESC')
                      }
                      className={`h-[1.5rem] w-[2.125rem] sm:w-[2.5rem] flex items-center justify-center rounded-md cursor-pointer hover:text-theme-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                        sortBy === 'DRAW_DESC' ? 'text-theme-primary font-semibold' : ''
                      }`}
                      title="Sort by Draw %"
                      aria-label="Sort by Draw %"
                    >
                      <span>X</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        onSelectSortBy?.(sortBy === 'AWAY_DESC' ? 'DEFAULT' : 'AWAY_DESC')
                      }
                      className={`h-[1.5rem] w-[2.125rem] sm:w-[2.5rem] flex items-center justify-center rounded-md cursor-pointer hover:text-theme-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                        sortBy === 'AWAY_DESC' ? 'text-theme-primary font-semibold' : ''
                      }`}
                      title="Sort by Away Win %"
                      aria-label="Sort by Away Win %"
                    >
                      <span>2</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
          <div className="bg-transparent">
            {paginatedFixtures.map((fixture, idx) => (
              <FixtureRow
                key={`${fixture.id}_${idx}`}
                fixture={fixture}
                showLeagueInRow={true}
                isSelected={selectedFixtureId !== undefined && String(selectedFixtureId) === String(fixture.id)}
                marketFilter={marketFilter}
                onSelectDetail={onSelectDetail}
                onAddSelection={onAddSelection}
                selectedMarketKey={selectedMarketByFixture?.get(fixture.id)}
                selectedSelections={selectedMarketByFixture ? undefined : selectedSelections}
              />
            ))}
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          {groupedByLeague.length > 0 && (
            <div className="flex items-center justify-between px-1 py-0.5 text-xs text-theme-sub">
              <span className="font-normal tabular-nums">
                {groupedByLeague.length} {groupedByLeague.length === 1 ? 'competition' : 'competitions'} ·{' '}
                {orderedFixtures.length} {orderedFixtures.length === 1 ? 'match' : 'matches'}
                {totalLeaguePages > 1 ? ` · Page ${safeLeagueListPage}/${totalLeaguePages}` : ''}
              </span>
              {groupedByLeague.length > 1 && (
                <button
                  type="button"
                  onClick={handleToggleAllLeagues}
                  className="h-[1.5rem] inline-flex items-center text-xs font-medium text-theme-sub hover:text-theme-primary hover:bg-theme-card transition-colors cursor-pointer px-2.5 rounded-lg whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                >
                  <span>{areAllLeaguesExpanded ? 'Collapse all' : 'Expand all'}</span>
                </button>
              )}
            </div>
          )}

          {paginatedLeagues.map((group) => {
            const isExpanded = expandedLeagues[group.headerKey] ?? true;
            const isCollapsed = !isExpanded;
            const panelId = `league-accordion-${group.headerKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
            const totalGroupMatches = group.fixtures.length;
            const showLeaguePagination = totalGroupMatches > groupPageSize;
            const totalGroupPages = Math.max(1, Math.ceil(totalGroupMatches / groupPageSize));
            const rawGroupPage = groupPages[group.headerKey] || 1;
            const safeGroupPage = Math.min(rawGroupPage, totalGroupPages);
            const groupStartIdx = (safeGroupPage - 1) * groupPageSize;
            const visibleGroupFixtures = showLeaguePagination
              ? group.fixtures.slice(groupStartIdx, groupStartIdx + pageSize)
              : group.fixtures;

            const cachedMeta = groupMetaByHeaderKey.get(group.headerKey)!;
            const isFavLeague = cachedMeta.isFavLeague;
            const groupRanking = cachedMeta.groupRanking;
            const ruleBadge = cachedMeta.ruleBadge;
            const bestPick = cachedMeta.bestPick;

            return (
              <div
                key={group.headerKey}
                className="rounded-2xl overflow-hidden bg-theme-card border border-theme-subdued transition-colors"
              >
                <div
                  className={`w-full min-h-[2.875rem] flex items-center gap-2.5 px-3.5 sm:px-4 py-2.5 transition-colors select-none ${
                    isCollapsed
                      ? 'bg-transparent hover:bg-theme-subtle/40'
                      : 'bg-theme-subtle/45 border-b border-theme-subdued'
                  }`}
                >
                  <FavoriteStarButton
                    size="xs"
                    isFavorite={isFavLeague}
                    label={group.leagueName}
                    onToggle={() =>
                      toggleFavoriteLeague({
                        code: group.leagueKey,
                        name: group.leagueName,
                      })
                    }
                  />
                  <button
                    type="button"
                    onClick={() => toggleLeagueExpand(group.headerKey)}
                    aria-expanded={isExpanded}
                    aria-controls={panelId}
                    className="flex-1 min-w-0 flex items-center justify-between gap-3 text-left cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                  >
                    <div className="min-w-0 flex-1 flex items-center gap-2">
                      <span
                        className="font-semibold text-theme-main text-sm leading-snug tracking-[-0.015em] truncate"
                        title={group.subDivision || group.leagueName}
                      >
                        {group.subDivision || group.leagueName}
                      </span>
                      {bestPick && (
                        <span
                          className="text-xs font-medium text-theme-model-pick truncate shrink-0 tabular-nums"
                          title={`Best pick: ${bestPick.label} (${bestPick.probabilityFormatted})`}
                        >
                          {bestPick.shortLabel ?? bestPick.label} · {bestPick.probabilityFormatted}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs font-medium text-theme-dim tabular-nums shrink-0">
                        {totalGroupMatches}
                      </span>
                      <ChevronDown
                        className={`w-4 h-4 shrink-0 transition-transform duration-200 ${
                          isCollapsed ? 'rotate-0 text-theme-dim' : 'rotate-180 text-theme-primary'
                        }`}
                        aria-hidden="true"
                      />
                    </div>
                  </button>
                </div>

                <div
                  id={panelId}
                  data-open={isExpanded ? 'true' : 'false'}
                  aria-hidden={isCollapsed}
                  className="accordion-grid bg-theme-card"
                >
                  <div className="accordion-inner">
                    {isExpanded && (
                      <>
                        <div className="px-3 pt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-theme-dim">
                          {group.leagueName && group.leagueName !== (group.subDivision || group.leagueName) && (
                            <span className="truncate">{group.leagueName}</span>
                          )}
                          {groupRanking?.isTopWinning && groupRanking.topWinningRank !== undefined && (
                            <span
                              className="text-theme-success font-medium whitespace-nowrap"
                              title={`Top Winning League #${groupRanking.topWinningRank} (${groupRanking.historyWinRate ?? 0}% win · ${groupRanking.historyWon ?? 0}W-${groupRanking.historyLost ?? 0}L)`}
                            >
                              Top #{groupRanking.topWinningRank} ({groupRanking.historyWinRate ?? 0}% · {groupRanking.historyWon ?? 0}W-{groupRanking.historyLost ?? 0}L)
                            </span>
                          )}
                          {groupRanking?.isMostLosing && groupRanking.mostLosingRank !== undefined && (
                            <span
                              className="text-theme-danger font-medium whitespace-nowrap"
                              title={`Most Losing League #${groupRanking.mostLosingRank} (${groupRanking.historyLossRate ?? 0}% loss · ${groupRanking.historyWon ?? 0}W-${groupRanking.historyLost ?? 0}L)`}
                            >
                              Risk #{groupRanking.mostLosingRank} ({groupRanking.historyLossRate ?? 0}% · {groupRanking.historyWon ?? 0}W-{groupRanking.historyLost ?? 0}L)
                            </span>
                          )}
                          <span
                            className={`whitespace-nowrap truncate ${
                              ruleBadge.variant === 'warning'
                                ? 'text-theme-warning font-medium'
                                : ruleBadge.variant === 'accent'
                                ? 'text-theme-primary font-medium'
                                : ruleBadge.variant === 'info'
                                ? 'text-theme-info font-medium'
                                : ruleBadge.variant === 'success'
                                ? 'text-theme-success font-medium'
                                : 'text-theme-dim'
                            }`}
                            title={ruleBadge.title}
                          >
                            {ruleBadge.label}
                          </span>
                        </div>
                        {/* Quiet aligned column labels */}
                        <div className="hidden sm:flex items-center justify-between px-3 sm:px-4 py-1.5 border-b border-theme-subdued/70 text-2xs font-medium text-theme-dim select-none gap-2 sm:gap-3">
                          <span className="w-[2.875rem] sm:w-[3.375rem] text-center shrink-0">Time</span>
                          <span className="flex-1 min-w-0">Match</span>
                          <div className="flex items-center justify-end gap-1.5 sm:gap-3 shrink-0">
                            <span className="w-[3.75rem] sm:w-[5.75rem] text-center shrink-0">Pick</span>
                            <div className="flex items-center justify-end gap-0.5 sm:gap-1 tabular-nums shrink-0">
                              {marketFilter === 'OVER_UNDER' ? (
                                <>
                                  <span className="w-[2.5rem] sm:w-[2.75rem] text-center">O2.5</span>
                                  <span className="w-[2.5rem] sm:w-[2.75rem] text-center">U2.5</span>
                                </>
                              ) : marketFilter === 'BTTS' ? (
                                <>
                                  <span className="w-[2.5rem] sm:w-[2.75rem] text-center">Yes</span>
                                  <span className="w-[2.5rem] sm:w-[2.75rem] text-center">No</span>
                                </>
                              ) : (
                                <>
                                  <span className="w-[2.125rem] sm:w-[2.5rem] text-center">1</span>
                                  <span className="w-[2.125rem] sm:w-[2.5rem] text-center">X</span>
                                  <span className="w-[2.125rem] sm:w-[2.5rem] text-center">2</span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>

                        {visibleGroupFixtures.map((fixture, idx) => (
                          <FixtureRow
                            key={`${fixture.id}_${idx}`}
                            fixture={fixture}
                            showLeagueInRow={false}
                            isSelected={selectedFixtureId !== undefined && String(selectedFixtureId) === String(fixture.id)}
                            marketFilter={marketFilter}
                            onSelectDetail={onSelectDetail}
                            onAddSelection={onAddSelection}
                            selectedMarketKey={selectedMarketByFixture?.get(fixture.id)}
                            selectedSelections={selectedMarketByFixture ? undefined : selectedSelections}
                          />
                        ))}
                        {showLeaguePagination && (
                          <PaginationBar
                            embedded
                            currentPage={safeGroupPage}
                            totalPages={totalGroupPages}
                            totalItems={totalGroupMatches}
                            startIndex={groupStartIdx + 1}
                            endIndex={Math.min(safeGroupPage * groupPageSize, totalGroupMatches)}
                            pageSize={groupPageSize}
                            onPageChange={(nextPage) => onGroupPageChange(group.headerKey, nextPage)}
                            onPageSizeChange={onGroupPageSizeChange}
                          />
                        )}
                      </>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Bottom league-list pagination for grouped competitions */}
      {!isPercentageSortActive && safeLeagueListPage < totalLeaguePages && (
        <button
          type="button"
          onClick={() => onLeaguePageChange(safeLeagueListPage + 1)}
          className="w-full min-h-10 px-4 rounded-xl border border-theme-subdued bg-theme-card text-sm font-semibold text-theme-main hover:bg-theme-subtle cursor-pointer transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
        >
          Load more leagues · {groupedByLeague.length - safeLeagueListPage * leaguePageSize} remaining
        </button>
      )}
      {!isPercentageSortActive && groupedByLeague.length > 0 && (
        <PaginationBar
          currentPage={safeLeagueListPage}
          totalPages={totalLeaguePages}
          totalItems={groupedByLeague.length}
          startIndex={leagueStartDisplay}
          endIndex={leagueEndDisplay}
          pageSize={leaguePageSize}
          pageSizeOptions={[5, 10, 20, 50]}
          itemLabel={groupedByLeague.length === 1 ? 'league' : 'leagues'}
          onPageChange={(nextPage) => {
            onLeaguePageChange(nextPage);
            listTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}
          onPageSizeChange={(size) => {
            onLeaguePageSizeChange(size);
            listTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}
        />
      )}

      {/* Flat list pagination when percentage sort is active */}
      {isPercentageSortActive && safeCurrentPage < totalPages && (
        <button
          type="button"
          onClick={() => setCurrentPage(safeCurrentPage + 1)}
          className="w-full min-h-10 px-4 rounded-xl border border-theme-subdued bg-theme-card text-sm font-semibold text-theme-main hover:bg-theme-subtle cursor-pointer transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
        >
          Load more matches · {orderedFixtures.length - safeCurrentPage * pageSize} remaining
        </button>
      )}
      {isPercentageSortActive && orderedFixtures.length > pageSize && (
        <PaginationBar
          currentPage={safeCurrentPage}
          totalPages={totalPages}
          totalItems={orderedFixtures.length}
          startIndex={startItemIndex}
          endIndex={endItemIndex}
          pageSize={pageSize}
          onPageChange={(nextPage) => {
            setCurrentPage(nextPage);
            listTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}
          onPageSizeChange={(size) => {
            setPageSize(size);
            onGroupPagesReset();
            setCurrentPage(1);
            listTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}
        />
      )}
    </div>
  );
});
