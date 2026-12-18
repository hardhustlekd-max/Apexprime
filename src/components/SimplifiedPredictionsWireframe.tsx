import React, { useMemo, useEffect, useRef, useCallback } from 'react';
import { ChevronDown } from 'lucide-react';
import { BetSelection, Fixture, LeagueGroupDTO, LeagueOptionDTO } from '../core/types.js';
import { formatMatchDateTime } from '../core/dateUtils.js';
import { isAboveMinRecommendationOdds } from '../core/oddsMath.js';
import { usePersistedState } from '../core/workspacePersistence.js';
import {
  isFavoriteLeagueMatch,
  isLeagueFavorited,
  toggleFavoriteLeague,
  useFavoriteLeagues,
} from '../core/favoriteLeagues.js';
import {
  formatLeagueRuleBadge,
  resolveTierRuleFallback,
} from '../core/leagueRules.js';
import { Badge, FavoriteStarButton, PaginationBar, TeamAvatar } from './ui/index.js';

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

  const getMelbetOddsOnly = (marketKey: string): number | undefined => {
    const mOdds = fixture.marketOdds;
    if (!mOdds || mOdds.provider !== 'MELBET') return undefined;
    const mapped = mOdds.marketOddsByKey?.[marketKey as keyof typeof mOdds.marketOddsByKey];
    if (mapped && mapped > 1.01) return mapped;
    if (marketKey === 'HOME_WIN' && mOdds.homeOdds && mOdds.homeOdds > 1.01) return mOdds.homeOdds;
    if (marketKey === 'DRAW' && mOdds.drawOdds && mOdds.drawOdds > 1.01) return mOdds.drawOdds;
    if (marketKey === 'AWAY_WIN' && mOdds.awayOdds && mOdds.awayOdds > 1.01) return mOdds.awayOdds;
    if (marketKey === 'DOUBLE_CHANCE_1X' && mOdds.dc1XOdds && mOdds.dc1XOdds > 1.01) return mOdds.dc1XOdds;
    if (marketKey === 'DOUBLE_CHANCE_X2' && mOdds.dcX2Odds && mOdds.dcX2Odds > 1.01) return mOdds.dcX2Odds;
    if (marketKey === 'DOUBLE_CHANCE_12' && mOdds.dc12Odds && mOdds.dc12Odds > 1.01) return mOdds.dc12Odds;
    if (marketKey === 'DNB_HOME' && mOdds.dnbHomeOdds && mOdds.dnbHomeOdds > 1.01) return mOdds.dnbHomeOdds;
    if (marketKey === 'DNB_AWAY' && mOdds.dnbAwayOdds && mOdds.dnbAwayOdds > 1.01) return mOdds.dnbAwayOdds;
    if (marketKey === 'OVER_15' && mOdds.over15Odds && mOdds.over15Odds > 1.01) return mOdds.over15Odds;
    if (marketKey === 'UNDER_15' && mOdds.under15Odds && mOdds.under15Odds > 1.01) return mOdds.under15Odds;
    if (marketKey === 'OVER_25' && mOdds.over25Odds && mOdds.over25Odds > 1.01) return mOdds.over25Odds;
    if (marketKey === 'UNDER_25' && mOdds.under25Odds && mOdds.under25Odds > 1.01) return mOdds.under25Odds;
    if (marketKey === 'OVER_35' && mOdds.over35Odds && mOdds.over35Odds > 1.01) return mOdds.over35Odds;
    if (marketKey === 'UNDER_35' && mOdds.under35Odds && mOdds.under35Odds > 1.01) return mOdds.under35Odds;
    if (marketKey === 'OVER_45' && mOdds.over45Odds && mOdds.over45Odds > 1.01) return mOdds.over45Odds;
    if (marketKey === 'UNDER_45' && mOdds.under45Odds && mOdds.under45Odds > 1.01) return mOdds.under45Odds;
    if (marketKey === 'BTTS_YES' && mOdds.bttsYesOdds && mOdds.bttsYesOdds > 1.01) return mOdds.bttsYesOdds;
    if (marketKey === 'BTTS_NO' && mOdds.bttsNoOdds && mOdds.bttsNoOdds > 1.01) return mOdds.bttsNoOdds;
    return undefined;
  };

  const passesRowMinOdds = (marketKey: string, probability: number): boolean =>
    isAboveMinRecommendationOdds(probability, getMelbetOddsOnly(marketKey));

  const getOddsForMarket = (marketKey: string, probability: number): number => {
    const melbetOdd = getMelbetOddsOnly(marketKey);
    if (melbetOdd && melbetOdd > 1.01) return melbetOdd;
    const rawFair = probability > 0 ? 1 / probability : 1.5;
    return Number(Math.max(1.02, Math.min(50, rawFair)).toFixed(2));
  };

  const handleAddBet = (e: React.MouseEvent, marketKey: string, marketName: string, prob: number) => {
    e.stopPropagation();
    if (!canBet || !onAddSelection) return;
    const odds = getOddsForMarket(marketKey, prob);
    onAddSelection({
      fixtureId: fixture.id,
      homeTeam: fixture.homeTeam,
      awayTeam: fixture.awayTeam,
      leagueName: fixture.leagueName || fixture.stage || 'League',
      marketKey,
      marketName,
      odds,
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
      const bestOu = [
        { key: 'OVER_25' as const, sl: 'O2.5', label: 'Over 2.5 Goals', pct: over25 },
        { key: 'UNDER_25' as const, sl: 'U2.5', label: 'Under 2.5 Goals', pct: under25 },
      ]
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

  const resolvePickKey = (p: typeof pick): string => {
    if (!p) return 'HOME_WIN';
    if ('key' in p && p.key) return p.key;
    const t = 'type' in p ? p.type : undefined;
    if (t === '1') return 'HOME_WIN';
    if (t === 'X') return 'DRAW';
    if (t === '2') return 'AWAY_WIN';
    if (t === 'O2.5') return 'OVER_25';
    if (t === 'U2.5') return 'UNDER_25';
    if (t === 'BTTS_Y') return 'BTTS_YES';
    if (t === 'BTTS_N') return 'BTTS_NO';
    if (t === '1X') return 'DOUBLE_CHANCE_1X';
    if (t === 'X2') return 'DOUBLE_CHANCE_X2';
    return marketFilter === '1X2' ? 'HOME_WIN' : 'OVER_25';
  };

  const pickKey = resolvePickKey(pick);
  const isPickSelected = Boolean(pick && isSel(pickKey));

  const tier = marketFilter === 'MOST_LIKELY' ? fixture.mostLikelyOutcome?.convictionTier : undefined;
  const reason = marketFilter === 'MOST_LIKELY' ? fixture.mostLikelyOutcome?.selectionReason : undefined;
  const isTwoWayCoinFlip =
    (marketFilter === 'OVER_UNDER' || marketFilter === 'BTTS' || marketFilter === 'DOUBLE_CHANCE') &&
    Boolean(pick && pick.probabilityPercent < 55);
  const isSkipPick = tier === 'SKIP' || isTwoWayCoinFlip;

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
      className={`list-item-contain group flex items-center justify-between min-h-[2.75rem] px-2.5 py-1 border-b border-theme-subdued last:border-b-0 transition-colors duration-150 cursor-pointer gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
        isSelected
          ? 'bg-theme-primary-subtle'
          : isLive
          ? 'bg-rose-500/[0.06] hover:bg-rose-500/[0.10]'
          : 'bg-transparent hover:bg-theme-subtle'
      }`}
    >
      {/* Match Info Column */}
      <div className="flex-1 flex flex-col justify-center min-w-0 pr-1">
        {/* Home Team */}
        <div className="flex items-center justify-between gap-1.5 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <TeamAvatar src={fixture.homeBadge} name={fixture.homeTeam} size="xs" />
            <span
              className="font-semibold text-sm truncate whitespace-nowrap text-theme-main"
              title={fixture.homeTeam}
            >
              {fixture.homeTeam}
            </span>
          </div>
          {fixture.score && fixture.score.home !== undefined && (
            <span
              className={`tabular-nums text-sm shrink-0 font-bold ${
                isLive
                  ? 'min-w-[1.25rem] h-[1.125rem] inline-flex items-center justify-center px-1.5 rounded-sm bg-theme-live text-white text-xs leading-none'
                  : 'min-w-[0.875rem] text-right text-theme-main'
              }`}
            >
              {fixture.score.home}
            </span>
          )}
        </div>

        {/* Away Team */}
        <div className="flex items-center justify-between gap-1.5 min-w-0 mt-0.5">
          <div className="flex items-center gap-1.5 min-w-0">
            <TeamAvatar src={fixture.awayBadge} name={fixture.awayTeam} size="xs" />
            <span
              className="font-normal text-sm truncate whitespace-nowrap text-theme-sub"
              title={fixture.awayTeam}
            >
              {fixture.awayTeam}
            </span>
          </div>
          {fixture.score && fixture.score.away !== undefined && (
            <span
              className={`tabular-nums text-sm shrink-0 font-bold ${
                isLive
                  ? 'min-w-[1.25rem] h-[1.125rem] inline-flex items-center justify-center px-1.5 rounded-sm bg-theme-live text-white text-xs leading-none'
                  : 'min-w-[0.875rem] text-right text-theme-main'
              }`}
            >
              {fixture.score.away}
            </span>
          )}
        </div>

        {/* Subtext info: Kickoff time, Status, League */}
        <div className="flex items-center gap-1.5 mt-0.5 text-xs font-normal tabular-nums whitespace-nowrap min-w-0 truncate">
          {isLive ? (
            <span className="h-[1rem] inline-flex items-center gap-1 px-2 rounded-sm bg-theme-live text-white font-bold text-2xs leading-none animate-pulse shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-white" />
              <span>LIVE {fixture.minute ? `${fixture.minute}'` : ''}</span>
            </span>
          ) : null}
          {showLeagueInRow && (
            <>
              <span
                className="text-theme-sub truncate max-w-[5.625rem] font-normal"
                title={fixture.leagueName || fixture.league}
              >
                {fixture.leagueName || fixture.league}
              </span>
              <span aria-hidden="true" className="text-theme-dim shrink-0">·</span>
            </>
          )}
          {!isLive && (
            <span className="text-theme-dim shrink-0 font-normal tabular-nums">
              {kickOff}
            </span>
          )}
        </div>
      </div>

      {/* Prediction Data Columns */}
      <div className="flex items-center justify-end gap-1 sm:gap-2 shrink-0">
        {/* Section 1: Highest Probability Pick */}
        <div
          className="w-[4rem] sm:w-[6.25rem] flex items-center justify-center shrink-0"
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
              <span className="w-full h-[2.25rem] px-1.5 inline-flex items-center justify-center rounded-lg text-xs leading-none font-semibold bg-theme-subtle text-theme-dim whitespace-nowrap">
                SKIP
              </span>
            ) : canBet ? (
              <button
                type="button"
                aria-pressed={isPickSelected}
                onClick={(e) => handleAddBet(e, pickKey, pick.label, pick.probabilityPercent / 100)}
                title={`Tap to ${isPickSelected ? 'remove' : 'add'} ${pick.label} to Bet Builder`}
                className={`w-full h-[2.25rem] min-h-[2.25rem] px-1.5 flex items-center justify-center gap-1 tabular-nums rounded-lg text-sm whitespace-nowrap cursor-pointer touch-manipulation transition-colors duration-150 active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  isPickSelected
                    ? 'bg-theme-primary text-theme-primary-text font-bold'
                    : 'bg-theme-subtle hover:bg-theme-primary/15'
                }`}
              >
                <span
                  className={`truncate text-xs leading-none font-bold tabular-nums ${
                    isPickSelected ? 'text-theme-primary-text' : 'text-theme-model-pick'
                  }`}
                >
                  {pick.shortLabel || pick.type || '1'}
                </span>
                <span
                  className={`hidden sm:inline-block shrink-0 text-xs font-semibold tabular-nums ${
                    isPickSelected ? 'text-theme-primary-text/90' : 'text-theme-main'
                  }`}
                >
                  {(pick.probabilityPercent ?? 0).toFixed(0)}%
                </span>
              </button>
            ) : (
              <div className="w-full h-[2.25rem] px-1.5 flex items-center justify-center gap-1 rounded-lg bg-theme-subtle tabular-nums">
                <span className="truncate text-xs leading-none font-bold text-theme-model-pick tabular-nums">
                  {pick.shortLabel || pick.type || '1'}
                </span>
                <span className="hidden sm:inline-block shrink-0 text-xs font-semibold text-theme-main tabular-nums">
                  {(pick.probabilityPercent ?? 0).toFixed(0)}%
                </span>
              </div>
            )
          ) : (
            <span className="text-sm font-normal text-theme-dim">-</span>
          )}
        </div>

        {/* Section 2: Touch-Friendly Tabular Probabilities */}
        <div className="flex items-center justify-end gap-1 tabular-nums text-sm shrink-0 whitespace-nowrap">
          {marketFilter === 'OVER_UNDER' ? (
            <>
              {canBet && over25 !== null ? (
                <button
                  type="button"
                  aria-pressed={isSel('OVER_25')}
                  onClick={(e) => handleAddBet(e, 'OVER_25', 'Over 2.5 Goals', over25 / 100)}
                  title="Tap to add Over 2.5 Goals to Bet Builder"
                  className={`min-w-[2.375rem] sm:min-w-[2.5rem] min-h-[2.25rem] px-1 flex items-center justify-center rounded-lg text-sm whitespace-nowrap shrink-0 cursor-pointer touch-manipulation transition-colors duration-150 tabular-nums active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                    isSel('OVER_25')
                      ? 'bg-theme-primary text-theme-primary-text font-bold'
                      : over25 >= 50
                      ? 'bg-theme-primary-subtle text-theme-primary font-semibold hover:bg-theme-primary/20'
                      : 'bg-theme-subtle text-theme-sub font-medium hover:bg-theme-primary/15'
                  }`}
                >
                  {(over25 ?? 0).toFixed(0)}
                </button>
              ) : (
                <span
                  className={`w-[2.375rem] sm:w-[2.5rem] h-[2.25rem] flex items-center justify-center rounded-lg text-sm whitespace-nowrap shrink-0 transition-colors tabular-nums ${
                    over25 && over25 >= 50
                      ? 'bg-theme-primary-subtle text-theme-primary font-semibold'
                      : 'text-theme-sub font-normal'
                  }`}
                >
                  {over25 !== null ? (over25 ?? 0).toFixed(0) : '-'}
                </span>
              )}
              {canBet && under25 !== null ? (
                <button
                  type="button"
                  aria-pressed={isSel('UNDER_25')}
                  onClick={(e) => handleAddBet(e, 'UNDER_25', 'Under 2.5 Goals', under25 / 100)}
                  title="Tap to add Under 2.5 Goals to Bet Builder"
                  className={`min-w-[2.375rem] sm:min-w-[2.5rem] min-h-[2.25rem] px-1 flex items-center justify-center rounded-lg text-sm whitespace-nowrap shrink-0 cursor-pointer touch-manipulation transition-colors duration-150 tabular-nums active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                    isSel('UNDER_25')
                      ? 'bg-theme-primary text-theme-primary-text font-bold'
                      : under25 >= 50
                      ? 'bg-theme-primary-subtle text-theme-primary font-semibold hover:bg-theme-primary/20'
                      : 'bg-theme-subtle text-theme-sub font-medium hover:bg-theme-primary/15'
                  }`}
                >
                  {(under25 ?? 0).toFixed(0)}
                </button>
              ) : (
                <span
                  className={`w-[2.375rem] sm:w-[2.5rem] h-[2.25rem] flex items-center justify-center rounded-lg text-sm whitespace-nowrap shrink-0 transition-colors tabular-nums ${
                    under25 && under25 >= 50
                      ? 'bg-theme-primary-subtle text-theme-primary font-semibold'
                      : 'text-theme-sub font-normal'
                  }`}
                >
                  {under25 !== null ? (under25 ?? 0).toFixed(0) : '-'}
                </span>
              )}
            </>
          ) : marketFilter === 'BTTS' ? (
            <>
              {canBet && bttsYes !== null ? (
                <button
                  type="button"
                  aria-pressed={isSel('BTTS_YES')}
                  onClick={(e) => handleAddBet(e, 'BTTS_YES', 'Both Teams To Score (Yes)', bttsYes / 100)}
                  title="Tap to add BTTS Yes to Bet Builder"
                  className={`min-w-[2.375rem] sm:min-w-[2.5rem] min-h-[2.25rem] px-1 flex items-center justify-center rounded-lg text-sm whitespace-nowrap shrink-0 cursor-pointer touch-manipulation transition-colors duration-150 tabular-nums active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                    isSel('BTTS_YES')
                      ? 'bg-theme-primary text-theme-primary-text font-bold'
                      : bttsYes >= 50
                      ? 'bg-theme-primary-subtle text-theme-primary font-semibold hover:bg-theme-primary/20'
                      : 'bg-theme-subtle text-theme-sub font-medium hover:bg-theme-primary/15'
                  }`}
                >
                  {(bttsYes ?? 0).toFixed(0)}
                </button>
              ) : (
                <span
                  className={`w-[2.375rem] sm:w-[2.5rem] h-[2.25rem] flex items-center justify-center rounded-lg text-sm whitespace-nowrap shrink-0 transition-colors tabular-nums ${
                    bttsYes && bttsYes >= 50
                      ? 'bg-theme-primary-subtle text-theme-primary font-semibold'
                      : 'text-theme-sub font-normal'
                  }`}
                >
                  {bttsYes !== null ? (bttsYes ?? 0).toFixed(0) : '-'}
                </span>
              )}
              {canBet && bttsNo !== null ? (
                <button
                  type="button"
                  aria-pressed={isSel('BTTS_NO')}
                  onClick={(e) => handleAddBet(e, 'BTTS_NO', 'Both Teams To Score (No)', bttsNo / 100)}
                  title="Tap to add BTTS No to Bet Builder"
                  className={`min-w-[2.375rem] sm:min-w-[2.5rem] min-h-[2.25rem] px-1 flex items-center justify-center rounded-lg text-sm whitespace-nowrap shrink-0 cursor-pointer touch-manipulation transition-colors duration-150 tabular-nums active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                    isSel('BTTS_NO')
                      ? 'bg-theme-primary text-theme-primary-text font-bold'
                      : bttsNo >= 50
                      ? 'bg-theme-primary-subtle text-theme-primary font-semibold hover:bg-theme-primary/20'
                      : 'bg-theme-subtle text-theme-sub font-medium hover:bg-theme-primary/15'
                  }`}
                >
                  {(bttsNo ?? 0).toFixed(0)}
                </button>
              ) : (
                <span
                  className={`w-[2.375rem] sm:w-[2.5rem] h-[2.25rem] flex items-center justify-center rounded-lg text-sm whitespace-nowrap shrink-0 transition-colors tabular-nums ${
                    bttsNo && bttsNo >= 50
                      ? 'bg-theme-primary-subtle text-theme-primary font-semibold'
                      : 'text-theme-sub font-normal'
                  }`}
                >
                  {bttsNo !== null ? (bttsNo ?? 0).toFixed(0) : '-'}
                </span>
              )}
            </>
          ) : (
            <>
              {canBet && homeProb !== null ? (
                <button
                  type="button"
                  aria-pressed={isSel('HOME_WIN')}
                  onClick={(e) => handleAddBet(e, 'HOME_WIN', `${fixture.homeTeam} Win`, homeProb / 100)}
                  title="Tap to add Home Win (1) to Bet Builder"
                  className={`min-w-[2rem] sm:min-w-[2.25rem] min-h-[2.25rem] px-1 flex items-center justify-center rounded-lg text-sm whitespace-nowrap shrink-0 cursor-pointer touch-manipulation transition-colors duration-150 tabular-nums active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                    isSel('HOME_WIN')
                      ? 'bg-theme-primary text-theme-primary-text font-bold'
                      : homeProb >= 50
                      ? 'bg-theme-primary-subtle text-theme-primary font-semibold hover:bg-theme-primary/20'
                      : homeProb >= 35
                      ? 'bg-theme-subtle text-theme-main font-medium hover:bg-theme-primary/15'
                      : 'bg-theme-subtle text-theme-sub font-normal hover:bg-theme-primary/15'
                  }`}
                >
                  {(homeProb ?? 0).toFixed(0)}
                </button>
              ) : (
                <span
                  className={`w-[2rem] sm:w-[2.25rem] h-[2.25rem] flex items-center justify-center rounded-lg text-sm whitespace-nowrap shrink-0 transition-colors tabular-nums ${
                    homeProb && homeProb >= 50
                      ? 'bg-theme-primary-subtle text-theme-primary font-semibold'
                      : homeProb && homeProb >= 35
                      ? 'text-theme-main font-medium'
                      : 'text-theme-sub font-normal'
                  }`}
                >
                  {homeProb !== null ? (homeProb ?? 0).toFixed(0) : '-'}
                </span>
              )}
              {canBet && drawProb !== null ? (
                <button
                  type="button"
                  aria-pressed={isSel('DRAW')}
                  onClick={(e) => handleAddBet(e, 'DRAW', 'Draw', drawProb / 100)}
                  title="Tap to add Draw (X) to Bet Builder"
                  className={`min-w-[2rem] sm:min-w-[2.25rem] min-h-[2.25rem] px-1 flex items-center justify-center rounded-lg text-sm whitespace-nowrap shrink-0 cursor-pointer touch-manipulation transition-colors duration-150 tabular-nums active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                    isSel('DRAW')
                      ? 'bg-theme-primary text-theme-primary-text font-bold'
                      : drawProb >= 35
                      ? 'bg-amber-500/12 text-theme-warning font-semibold hover:bg-theme-primary/15'
                      : 'bg-theme-subtle text-theme-sub font-normal hover:bg-theme-primary/15'
                  }`}
                >
                  {(drawProb ?? 0).toFixed(0)}
                </button>
              ) : (
                <span
                  className={`w-[2rem] sm:w-[2.25rem] h-[2.25rem] flex items-center justify-center rounded-lg text-sm whitespace-nowrap shrink-0 transition-colors tabular-nums ${
                    drawProb && drawProb >= 35
                      ? 'bg-amber-500/12 text-theme-warning font-semibold'
                      : 'text-theme-sub font-normal'
                  }`}
                >
                  {drawProb !== null ? (drawProb ?? 0).toFixed(0) : '-'}
                </span>
              )}
              {canBet && awayProb !== null ? (
                <button
                  type="button"
                  aria-pressed={isSel('AWAY_WIN')}
                  onClick={(e) => handleAddBet(e, 'AWAY_WIN', `${fixture.awayTeam} Win`, awayProb / 100)}
                  title="Tap to add Away Win (2) to Bet Builder"
                  className={`min-w-[2rem] sm:min-w-[2.25rem] min-h-[2.25rem] px-1 flex items-center justify-center rounded-lg text-sm whitespace-nowrap shrink-0 cursor-pointer touch-manipulation transition-colors duration-150 tabular-nums active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                    isSel('AWAY_WIN')
                      ? 'bg-theme-primary text-theme-primary-text font-bold'
                      : awayProb >= 50
                      ? 'bg-theme-primary-subtle text-theme-primary font-semibold hover:bg-theme-primary/20'
                      : awayProb >= 35
                      ? 'bg-theme-subtle text-theme-main font-medium hover:bg-theme-primary/15'
                      : 'bg-theme-subtle text-theme-sub font-normal hover:bg-theme-primary/15'
                  }`}
                >
                  {(awayProb ?? 0).toFixed(0)}
                </button>
              ) : (
                <span
                  className={`w-[2rem] sm:w-[2.25rem] h-[2.25rem] flex items-center justify-center rounded-lg text-sm whitespace-nowrap shrink-0 transition-colors tabular-nums ${
                    awayProb && awayProb >= 50
                      ? 'bg-theme-primary-subtle text-theme-primary font-semibold'
                      : awayProb && awayProb >= 35
                      ? 'text-theme-main font-medium'
                      : 'text-theme-sub font-normal'
                  }`}
                >
                  {awayProb !== null ? (awayProb ?? 0).toFixed(0) : '-'}
                </span>
              )}
            </>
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
}) => {
  const listTopRef = useRef<HTMLDivElement>(null);
  const [currentPage, setCurrentPage] = usePersistedState<number>('wireframe.currentPage', 1);
  const [pageSize, setPageSize] = usePersistedState<number>('wireframe.pageSize', 10);
  const [leagueListPage, setLeagueListPage] = usePersistedState<number>('wireframe.leagueListPage', 1);
  const [leagueListPageSize, setLeagueListPageSize] = usePersistedState<number>(
    'wireframe.leagueListPageSize',
    10
  );
  const [expandedLeagues, setExpandedLeagues] = usePersistedState<Record<string, boolean>>(
    'wireframe.expandedLeagues',
    {}
  );
  const [leaguePages, setLeaguePages] = usePersistedState<Record<string, number>>(
    'wireframe.leaguePages',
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
      if (l.name) map.set(l.name.trim().toLowerCase(), l);
    }
    return map;
  }, [rankedLeaguesPool]);

  const resolveGroupRanking = useCallback((leagueKey: string, leagueName: string, subDivision?: string): LeagueOptionDTO | null => {
    if (rankedLeaguesPool.length === 0) return null;
    const direct =
      rankedLeagueByCode.get(leagueKey.trim().toLowerCase()) ||
      rankedLeagueByCode.get(leagueName.trim().toLowerCase()) ||
      (subDivision ? rankedLeagueByCode.get(subDivision.trim().toLowerCase()) : undefined);
    if (direct) return direct;
    return (
      rankedLeaguesPool.find((l) =>
        isFavoriteLeagueMatch(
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
      setLeagueListPage(1);
      setLeaguePages({});
    }
  }, [marketFilter, sortBy, leagueGroupsSignature, setCurrentPage, setLeagueListPage, setLeaguePages]);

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
    const startIndex = (safeCurrentPage - 1) * pageSize;
    return orderedFixtures.slice(startIndex, startIndex + pageSize);
  }, [orderedFixtures, safeCurrentPage, pageSize]);

  const startItemIndex = orderedFixtures.length === 0 ? 0 : (safeCurrentPage - 1) * pageSize + 1;
  const endItemIndex = Math.min(safeCurrentPage * pageSize, orderedFixtures.length);

  const totalLeaguePages = Math.max(1, Math.ceil(groupedByLeague.length / leagueListPageSize));
  const safeLeagueListPage = Math.min(leagueListPage, totalLeaguePages);

  useEffect(() => {
    if (leagueListPage > totalLeaguePages && totalLeaguePages > 0) {
      setLeagueListPage(totalLeaguePages);
    }
  }, [totalLeaguePages, leagueListPage]);

  const leagueStartIdx = (safeLeagueListPage - 1) * leagueListPageSize;
  const paginatedLeagues = useMemo(() => {
    return groupedByLeague.slice(leagueStartIdx, leagueStartIdx + leagueListPageSize);
  }, [groupedByLeague, leagueStartIdx, leagueListPageSize]);

  const groupMetaByHeaderKey = useMemo(() => {
    const meta = new Map<
      string,
      {
        isFavLeague: boolean;
        groupRanking: LeagueOptionDTO | null;
        ruleBadge: ReturnType<typeof formatLeagueRuleBadge>;
        ruleBadgeVariant: Exclude<ReturnType<typeof formatLeagueRuleBadge>['variant'], 'neutral'> | 'default';
      }
    >();
    for (const group of paginatedLeagues) {
      const isFavLeague = isLeagueFavorited(group.leagueKey, group.leagueName, favorites);
      const groupRanking = resolveGroupRanking(group.leagueKey, group.leagueName, group.subDivision);
      const groupRule =
        group.fixtures.find((f) => f.prediction?.leagueRuleContext)?.prediction?.leagueRuleContext ||
        resolveTierRuleFallback(group.leagueKey, group.leagueName, group.subDivision);
      const ruleBadge = formatLeagueRuleBadge(groupRule);
      const ruleBadgeVariant = ruleBadge.variant === 'neutral' ? 'default' : ruleBadge.variant;
      meta.set(group.headerKey, {
        isFavLeague,
        groupRanking,
        ruleBadge,
        ruleBadgeVariant,
      });
    }
    return meta;
  }, [paginatedLeagues, favorites, resolveGroupRanking]);

  const leagueStartDisplay = groupedByLeague.length === 0 ? 0 : leagueStartIdx + 1;
  const leagueEndDisplay = Math.min(
    safeLeagueListPage * leagueListPageSize,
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
    <div ref={listTopRef} className="w-full max-w-full space-y-2.5 text-theme-main font-sans">
      {orderedFixtures.length === 0 ? (
        <div className="p-6 text-center text-theme-sub bg-theme-card glass-surface border border-theme-subdued rounded-2xl font-medium text-sm">
          No matches found
        </div>
      ) : isPercentageSortActive ? (
        <div className="rounded-2xl overflow-hidden bg-theme-card glass-surface border border-theme-subdued transition-colors">
          <div className="bg-theme-card-elevated border-b border-theme-subdued flex items-center justify-between px-2.5 sm:px-3 py-1.5 gap-1.5 select-none min-h-[2.375rem]">
            <div className="flex-1 flex items-center gap-1.5 min-w-0 pr-1">
              <span className="truncate whitespace-nowrap font-semibold text-base tracking-[-0.01em] text-theme-main">Matches</span>
            </div>
            <div className="flex items-center justify-end gap-1 sm:gap-2 shrink-0">
              <div className="w-[4rem] sm:w-[6.25rem] flex items-center justify-center shrink-0">
                <button
                  type="button"
                  onClick={() =>
                    onSelectSortBy?.(sortBy === 'PROB_DESC' ? 'PROB_ASC' : 'PROB_DESC')
                  }
                  className="h-[1.5rem] flex items-center justify-center gap-1 tabular-nums text-2xs font-medium text-theme-sub hover:text-theme-primary cursor-pointer rounded-lg px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                  title="Sort by Model Pick Probability"
                  aria-label="Sort by Model Pick Probability"
                >
                  <span>PICK</span>
                </button>
              </div>
              <div className="flex items-center justify-end gap-1 tabular-nums text-2xs font-medium text-theme-sub shrink-0">
                {marketFilter === 'OVER_UNDER' ? (
                  <>
                    <span className="w-[2.375rem] sm:w-[2.5rem] h-[1.5rem] flex items-center justify-center text-center">O2.5</span>
                    <span className="w-[2.375rem] sm:w-[2.5rem] h-[1.5rem] flex items-center justify-center text-center">U2.5</span>
                  </>
                ) : marketFilter === 'BTTS' ? (
                  <>
                    <span className="w-[2.375rem] sm:w-[2.5rem] h-[1.5rem] flex items-center justify-center text-center">YES</span>
                    <span className="w-[2.375rem] sm:w-[2.5rem] h-[1.5rem] flex items-center justify-center text-center">NO</span>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        onSelectSortBy?.(sortBy === 'HOME_DESC' ? 'DEFAULT' : 'HOME_DESC')
                      }
                      className={`h-[1.5rem] w-[2rem] sm:w-[2.25rem] flex items-center justify-center rounded-md cursor-pointer hover:text-theme-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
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
                      className={`h-[1.5rem] w-[2rem] sm:w-[2.25rem] flex items-center justify-center rounded-md cursor-pointer hover:text-theme-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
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
                      className={`h-[1.5rem] w-[2rem] sm:w-[2.25rem] flex items-center justify-center rounded-md cursor-pointer hover:text-theme-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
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
          {groupedByLeague.length > 1 && (
            <div className="flex items-center justify-between px-1 py-0.5 text-xs text-theme-sub">
              <span className="font-normal tabular-nums">
                {groupedByLeague.length} competitions · {orderedFixtures.length} {orderedFixtures.length === 1 ? 'match' : 'matches'}
                {totalLeaguePages > 1 ? ` · Page ${safeLeagueListPage}/${totalLeaguePages}` : ''}
              </span>
              <button
                type="button"
                onClick={handleToggleAllLeagues}
                className="h-[1.5rem] inline-flex items-center text-xs font-medium text-theme-sub hover:text-theme-primary hover:bg-theme-card transition-colors cursor-pointer px-2.5 rounded-lg whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
              >
                <span>{areAllLeaguesExpanded ? 'Collapse all' : 'Expand all'}</span>
              </button>
            </div>
          )}

          {paginatedLeagues.map((group) => {
            const isExpanded = expandedLeagues[group.headerKey] ?? true;
            const isCollapsed = !isExpanded;
            const panelId = `league-accordion-${group.headerKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
            const totalGroupMatches = group.fixtures.length;
            const showLeaguePagination = totalGroupMatches > pageSize;
            const totalGroupPages = Math.max(1, Math.ceil(totalGroupMatches / pageSize));
            const rawGroupPage = leaguePages[group.headerKey] || 1;
            const safeGroupPage = Math.min(rawGroupPage, totalGroupPages);
            const groupStartIdx = (safeGroupPage - 1) * pageSize;
            const visibleGroupFixtures = showLeaguePagination
              ? group.fixtures.slice(groupStartIdx, groupStartIdx + pageSize)
              : group.fixtures;

            const cachedMeta = groupMetaByHeaderKey.get(group.headerKey)!;
            const isFavLeague = cachedMeta.isFavLeague;
            const groupRanking = cachedMeta.groupRanking;
            const ruleBadge = cachedMeta.ruleBadge;
            const ruleBadgeVariant = cachedMeta.ruleBadgeVariant;

            return (
              <div
                key={group.headerKey}
                className="rounded-2xl overflow-hidden bg-theme-card glass-surface border border-theme-subdued transition-colors"
              >
                <div
                  className={`w-full min-h-[2.125rem] flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 transition-colors select-none ${
                    isCollapsed
                      ? 'bg-transparent hover:bg-theme-card-elevated'
                      : 'bg-theme-card-elevated border-b border-theme-subdued'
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
                    className="flex-1 min-w-0 flex items-center justify-between gap-2 text-left cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <span
                        className={`font-semibold text-theme-main text-xs leading-snug tracking-[-0.01em] ${
                          isCollapsed ? 'truncate' : 'break-words'
                        }`}
                        title={group.subDivision || group.leagueName}
                      >
                        {group.subDivision || group.leagueName}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {groupRanking?.isTopWinning && groupRanking.topWinningRank !== undefined ? (
                        <Badge
                          variant="success"
                          size="xs"
                          title={`Top Winning League #${groupRanking.topWinningRank} (${groupRanking.historyWinRate ?? 0}% win · ${groupRanking.historyWon ?? 0}W-${groupRanking.historyLost ?? 0}L)`}
                        >
                          <span className="sm:hidden">Top #{groupRanking.topWinningRank}</span>
                          <span className="hidden sm:inline">
                            Top #{groupRanking.topWinningRank} · {groupRanking.historyWinRate ?? 0}%
                          </span>
                        </Badge>
                      ) : groupRanking?.isMostLosing && groupRanking.mostLosingRank !== undefined ? (
                        <Badge
                          variant="danger"
                          size="xs"
                          title={`Most Losing League #${groupRanking.mostLosingRank} (${groupRanking.historyLossRate ?? 0}% loss · ${groupRanking.historyWon ?? 0}W-${groupRanking.historyLost ?? 0}L)`}
                        >
                          <span className="sm:hidden">Risk #{groupRanking.mostLosingRank}</span>
                          <span className="hidden sm:inline">
                            Losing #{groupRanking.mostLosingRank} · {groupRanking.historyLossRate ?? 0}%
                          </span>
                        </Badge>
                      ) : null}
                      <Badge variant={ruleBadgeVariant} size="xs" title={ruleBadge.title}>
                        <span className="sm:hidden">{ruleBadge.shortTag}</span>
                        <span className="hidden sm:inline">{ruleBadge.label}</span>
                      </Badge>
                      <span className="h-[1.25rem] min-w-[1.375rem] px-1.5 rounded-md bg-theme-subtle text-theme-sub text-2xs font-medium tabular-nums flex items-center justify-center shrink-0">
                        {totalGroupMatches}
                      </span>
                      <ChevronDown
                        className={`w-3.5 h-3.5 shrink-0 transition-transform duration-200 ${
                          isCollapsed ? 'rotate-0 text-theme-sub' : 'rotate-180 text-theme-primary'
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
                            endIndex={Math.min(safeGroupPage * pageSize, totalGroupMatches)}
                            pageSize={pageSize}
                            onPageChange={(nextPage) =>
                              setLeaguePages((prev) => ({
                                ...prev,
                                [group.headerKey]: nextPage,
                              }))
                            }
                            onPageSizeChange={(size) => {
                              setPageSize(size);
                              setLeaguePages({});
                              setCurrentPage(1);
                            }}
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
      {!isPercentageSortActive && groupedByLeague.length > 0 && (
        <PaginationBar
          currentPage={safeLeagueListPage}
          totalPages={totalLeaguePages}
          totalItems={groupedByLeague.length}
          startIndex={leagueStartDisplay}
          endIndex={leagueEndDisplay}
          pageSize={leagueListPageSize}
          pageSizeOptions={[5, 10, 20, 50]}
          itemLabel={groupedByLeague.length === 1 ? 'league' : 'leagues'}
          onPageChange={(nextPage) => {
            setLeagueListPage(nextPage);
            listTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}
          onPageSizeChange={(size) => {
            setLeagueListPageSize(size);
            setLeagueListPage(1);
            listTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}
        />
      )}

      {/* Flat list pagination when percentage sort is active */}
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
            setLeaguePages({});
            setCurrentPage(1);
            listTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}
        />
      )}
    </div>
  );
});
