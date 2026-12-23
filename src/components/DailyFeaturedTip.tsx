import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
  Award,
  Ban,
  Check,
  ChevronRight,
  Layers,
  ShieldCheck,
  Star,
  Trophy,
} from 'lucide-react';
import {
  AccumulatorTier,
  BetSelection,
  FeaturedAccumulatorGroupDTO,
  FeaturedAccumulatorLegItem,
  FeaturedMarketTier,
  FeaturedSlateDiagnostics,
  FeaturedTipComboOptionDTO,
  FeaturedTipDTO,
  Fixture,
  MarketOption,
  PRECISION_ACCUMULATOR_TIERS,
} from '../core/types.js';
import { formatMatchDateTime } from '../core/dateUtils.js';
import { EngineService } from '../services/engineService.js';
import { usePersistedState } from '../core/workspacePersistence.js';
import {
  isLeagueFavorited,
  toggleFavoriteLeague,
  useFavoriteLeagues,
} from '../core/favoriteLeagues.js';
import { isDisallowedMarketKey, PROBABILITY_RANGE_OPTIONS, matchesProbabilityRange } from '../core/marketEvaluator.js';
import {
  FEATURED_ACCA_DAY_RANGE_OPTIONS,
  FEATURED_ACCA_MIN_ODDS_OPTIONS,
  FEATURED_ACCA_PROB_RANGE_OPTIONS,
  matchesFeaturedDayRange,
  matchesMinLegOddsConstraint,
  resolveFeaturedDayRangePreset,
  resolveFeaturedMinOddsPreset,
  resolveFeaturedProbFilterPreset,
} from '../core/featuredAccumulatorBuilder.js';
import {
  Button,
  Card,
  FavoriteStarButton,
  LoadingState,
  SectionHeader,
  SegmentedTabs,
  SegmentedTabItem,
  Select,
  TeamName,
} from './ui/index.js';

interface DailyFeaturedTipProps {
  onSelectDetail?: (fixture: Fixture) => void;
  onAddSelection?: (selection: BetSelection) => void;
  onAddCombo?: (selections: BetSelection[]) => void;
  selectedMarketByFixture?: ReadonlyMap<string, string>;
  selectedSelections?: BetSelection[];
  refreshKey?: number;
  isLoadDataEnabled?: boolean;
  isLoadDataBlocked?: boolean;
}

type FeaturedMarketCategory =
  | 'ALL'
  | '1X2'
  | 'DOUBLE_CHANCE'
  | 'OVER_UNDER'
  | 'BTTS'
  | 'COMBOS'
  | 'TEAM_GOALS'
  | 'SPECIALS';

type ComboSubFilter = 'ALL' | 'WIN_GOALS' | 'DC_GOALS' | 'BTTS_COMBOS';

const STRICT_MIN_PROBABILITY = 0.85;
const PRECISION_MIN_ODD = 1.05;

const MARKET_CATEGORY_META: Array<{ id: Exclude<FeaturedMarketCategory, 'ALL'>; label: string }> = [
  { id: '1X2', label: '1X2' },
  { id: 'DOUBLE_CHANCE', label: 'Double Chance' },
  { id: 'OVER_UNDER', label: 'O/U' },
  { id: 'BTTS', label: 'BTTS' },
  { id: 'COMBOS', label: 'Combos' },
  { id: 'TEAM_GOALS', label: 'Team Goals' },
  { id: 'SPECIALS', label: 'Specials' },
];

const COMBO_SUBFILTER_META: Array<{ id: ComboSubFilter; label: string }> = [
  { id: 'ALL', label: 'All' },
  { id: 'WIN_GOALS', label: 'Win & Goals' },
  { id: 'DC_GOALS', label: 'DC & Goals' },
  { id: 'BTTS_COMBOS', label: 'BTTS Combos' },
];

const PRECISION_TIERS: AccumulatorTier[] = PRECISION_ACCUMULATOR_TIERS;

function toMinimalFixtureFromAccaLeg(leg: FeaturedAccumulatorLegItem): Fixture {
  const hasScore =
    leg.homeScore !== null &&
    leg.homeScore !== undefined &&
    leg.awayScore !== null &&
    leg.awayScore !== undefined;
  return {
    id: leg.fixtureId,
    providerId: 'FLASHSCORE',
    league: leg.league || '',
    leagueName: leg.leagueName || 'Competition',
    homeTeam: leg.homeTeam,
    awayTeam: leg.awayTeam,
    matchDate: leg.matchDate,
    kickOffTime: leg.kickOffTime,
    timestamp: leg.timestamp,
    status: leg.status === 'VOID' ? 'CANCELLED' : hasScore ? 'FINISHED' : 'SCHEDULED',
    score: hasScore
      ? { home: Number(leg.homeScore), away: Number(leg.awayScore) }
      : undefined,
  };
}

const TIER_SHORT_LABELS: Record<AccumulatorTier, { title: string; band: string }> = {
  SAFE_TREBLE: { title: 'Value Treble', band: '3 legs' },
  FOLD_5: { title: '5-Fold Acca', band: '5 legs' },
  FOLD_10: { title: '10-Fold Acca', band: '10 legs' },
  FOLD_15: { title: '15-Fold Acca', band: '15 legs' },
  FOLD_20: { title: '20-Fold Acca', band: '20 legs' },
  SAFE_SINGLE: { title: 'Single Banker', band: '1 leg' },
  SAFE_DOUBLE: { title: 'Safe Double', band: '2 legs' },
  LOW: { title: 'Low Risk', band: 'Legacy' },
  MEDIUM: { title: 'Medium Target', band: 'Legacy' },
  MEGA: { title: 'Mega Value', band: 'Legacy' },
  MEGA_50_200: { title: 'Mega 50–200x', band: 'Legacy' },
  MEGA_200_400: { title: 'Mega 200–400x', band: 'Legacy' },
  MEGA_400_800: { title: 'Mega 400–800x', band: 'Legacy' },
  MEGA_800_2000: { title: 'Mega 800–2000x', band: 'Legacy' },
};

function getTierMeta(
  tier: AccumulatorTier,
  fallbackLabel?: string,
  isCustomRange = false,
  legCount?: number
): { title: string; band: string } {
  if (isCustomRange && fallbackLabel) {
    return {
      title: fallbackLabel,
      band: legCount ? `${legCount} ${legCount === 1 ? 'leg' : 'legs'}` : '',
    };
  }
  return TIER_SHORT_LABELS[tier] || { title: fallbackLabel || tier, band: '' };
}

function getMarketCategory(key: MarketOption['key']): Exclude<FeaturedMarketCategory, 'ALL'> {
  if (key === 'HOME_WIN' || key === 'DRAW' || key === 'AWAY_WIN') return '1X2';
  if (key.startsWith('DOUBLE_CHANCE_') || key.startsWith('DNB_')) return 'DOUBLE_CHANCE';
  if (key.startsWith('OVER_') || key.startsWith('UNDER_')) return 'OVER_UNDER';
  if (key.startsWith('BTTS_')) return 'BTTS';
  if (key.startsWith('COMBO_') || key === 'HOME_WIN_TO_NIL' || key === 'AWAY_WIN_TO_NIL') return 'COMBOS';
  if (key.startsWith('HOME_') || key.startsWith('AWAY_')) return 'TEAM_GOALS';
  return 'SPECIALS';
}

function getComboSubGroup(key: string): Exclude<ComboSubFilter, 'ALL'> {
  if (key.includes('BTTS')) return 'BTTS_COMBOS';
  if (key.startsWith('COMBO_1X_') || key.startsWith('COMBO_X2_') || key.startsWith('COMBO_12_')) return 'DC_GOALS';
  return 'WIN_GOALS';
}

function computeClientFallbackOdds(prob: number): number {
  const raw = prob > 0 ? 1 / prob : 1.25;
  return Number(Math.max(1.02, Math.min(50, raw)).toFixed(2));
}

const EMPTY_COMBO_OPTIONS: FeaturedTipComboOptionDTO[] = [];

function sanitizeFeaturedTips(
  rawTips: FeaturedTipDTO[] | undefined,
  minProbFloor = STRICT_MIN_PROBABILITY,
  maxProbCeiling?: number,
  minLegOdds = PRECISION_MIN_ODD,
  minLegOddsExclusive = false,
  dayRangeKey?: string
): FeaturedTipDTO[] {
  if (!Array.isArray(rawTips)) return [];
  return rawTips.filter((tip) => {
    if (tip.isMostLosingLeague) return false;
    const key = String(tip.market?.key || '').toUpperCase();
    if (isDisallowedMarketKey(key)) return false;
    if (tip.convictionTier === 'SKIP') return false;
    if (dayRangeKey && !matchesFeaturedDayRange(tip.fixture, dayRangeKey)) return false;
    const prob = Number(tip.effectiveProb ?? tip.market?.probability ?? 0);
    if (!Number.isFinite(prob) || prob < minProbFloor - 1e-6) return false;
    if (maxProbCeiling !== undefined && prob > maxProbCeiling + 1e-6) return false;
    return Boolean(tip.hasScrapedOdds && matchesMinLegOddsConstraint(tip.odds, minLegOdds, minLegOddsExclusive));
  });
}

interface FeaturedTipItemProps {
  tipItem: FeaturedTipDTO;
  tipKey: string;
  isExpanded: boolean;
  comboSubFilter: ComboSubFilter;
  comboOptions: FeaturedTipComboOptionDTO[];
  isLoadingCombos: boolean;
  selectedMarketKey?: string;
  isFavLeague: boolean;
  onToggleAccordion: (tipKey: string, fixture: Fixture, existingCombos: FeaturedTipComboOptionDTO[]) => void;
  onChangeComboSubFilter: (tipKey: string, sub: ComboSubFilter) => void;
  onSelectDetail?: (fixture: Fixture) => void;
  onAddSelection?: (selection: BetSelection) => void;
}

const FeaturedTipItem: React.FC<FeaturedTipItemProps> = React.memo(({
  tipItem,
  tipKey,
  isExpanded,
  comboSubFilter,
  comboOptions,
  isLoadingCombos,
  selectedMarketKey,
  isFavLeague,
  onToggleAccordion,
  onChangeComboSubFilter,
  onSelectDetail,
  onAddSelection,
}) => {
  const { fixture, market, odds } = tipItem;
  const accordionId = `tip-combos-${tipKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const { dateStr, timeStr } = formatMatchDateTime(
    fixture.matchDate,
    fixture.kickOffTime,
    fixture.timestamp
  );
  const effectiveProb = tipItem.effectiveProb ?? market.probability;
  const probPercent = (effectiveProb * 100).toFixed(1);
  const fairOdds = tipItem.fairOdds ?? computeClientFallbackOdds(effectiveProb);
  const kellyPct = (
    (tipItem.kellyStakeFraction ?? market.kellyStakeFraction ?? 0) * 100
  ).toFixed(1);
  const consensusGapPct =
    tipItem.consensusGap !== undefined ? (tipItem.consensusGap * 100).toFixed(1) : null;
  const filteredComboOptions = useMemo(
    () =>
      comboSubFilter === 'ALL'
        ? comboOptions
        : comboOptions.filter((c) => getComboSubGroup(c.market.key) === comboSubFilter),
    [comboOptions, comboSubFilter]
  );
  const isTipSelected = selectedMarketKey === market.key;
  const tierNames = (tipItem.tiers || []).join(' · ');

  return (
    <div className="list-item-contain bg-theme-card">
      <div className="min-h-[3.625rem] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 px-3.5 py-2.5 hover:bg-theme-card-elevated transition-colors group">
        <div className="flex-1 min-w-0 flex items-start gap-2">
          <FavoriteStarButton
            size="xs"
            className="-ml-1 mt-0.5"
            isFavorite={isFavLeague}
            label={fixture.leagueName}
            onToggle={() =>
              toggleFavoriteLeague({
                code: fixture.league,
                name: fixture.leagueName,
              })
            }
          />
          <div
            role="button"
            tabIndex={0}
            onClick={() => onSelectDetail && onSelectDetail(fixture)}
            onKeyDown={(e) => {
              if ((e.key === 'Enter' || e.key === ' ') && onSelectDetail) {
                e.preventDefault();
                onSelectDetail(fixture);
              }
            }}
            className="flex-1 min-w-0 cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
          >
            <div className="flex items-center gap-1.5 text-xs text-theme-sub flex-wrap">
              <span className="truncate font-medium">{fixture.leagueName}</span>
              {tipItem.isTopWinningLeague && tipItem.topWinningRank !== undefined && (
                <>
                  <span aria-hidden="true">·</span>
                  <span
                    className="inline-flex items-center gap-0.5 font-semibold text-theme-success tabular-nums shrink-0"
                    title={`Top Winning League #${tipItem.topWinningRank} (${tipItem.leagueWinRate ?? tipItem.leagueAccuracy ?? 0}% historical win rate)`}
                  >
                    <Trophy className="w-3 h-3 shrink-0" />
                    <span>Top #{tipItem.topWinningRank}</span>
                  </span>
                </>
              )}
              {!tipItem.isTopWinningLeague && tipItem.isMostLosingLeague && tipItem.mostLosingRank !== undefined && (
                <>
                  <span aria-hidden="true">·</span>
                  <span
                    className="inline-flex items-center gap-0.5 font-semibold text-theme-danger tabular-nums shrink-0"
                    title={`Most Losing League #${tipItem.mostLosingRank} (${tipItem.leagueLossRate ?? 0}% historical loss rate)`}
                  >
                    <Ban className="w-3 h-3 shrink-0" />
                    <span>Losing #{tipItem.mostLosingRank}</span>
                  </span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span className="tabular-nums shrink-0 font-normal">
                {dateStr ? `${dateStr} · ${timeStr}` : timeStr}
              </span>
              {tipItem.leagueAccuracy !== undefined && (
                <>
                  <span aria-hidden="true">·</span>
                  <span
                    className="tabular-nums font-medium text-theme-sub"
                    title={`Historical prediction model accuracy for ${fixture.leagueName}: ${tipItem.leagueAccuracy}% (${tipItem.leagueWonMatches ?? 0} won / ${tipItem.leagueSettledMatches ?? 0} settled)`}
                  >
                    {tipItem.leagueAccuracy.toFixed(0)}% League Acc
                    {tipItem.leagueSettledMatches ? ` (${tipItem.leagueSettledMatches})` : ''}
                  </span>
                </>
              )}
              {(tipItem.convictionTier === 'ELITE' || tipItem.convictionTier === 'HIGH') && (
                <>
                  <span aria-hidden="true">·</span>
                  <span
                    className={`font-semibold ${
                      tipItem.convictionTier === 'ELITE'
                        ? 'text-theme-primary'
                        : 'text-theme-success'
                    }`}
                  >
                    {tipItem.convictionTier === 'ELITE' ? 'Elite Match' : 'High Conf.'}
                  </span>
                </>
              )}
              {tierNames && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-semibold text-theme-primary">{tierNames}</span>
                </>
              )}
            </div>

            <div className="text-base font-semibold text-theme-main truncate mt-0.5 tracking-[-0.01em] group-hover:text-theme-primary transition-colors">
              <TeamName
                name={fixture.homeTeam}
                badge={fixture.homeBadge}
                leagueCode={fixture.league}
                leagueName={fixture.leagueName || fixture.stage}
                fixtureId={fixture.id}
                disabled
              />{' '}
              <span className="text-theme-sub font-normal">vs</span>{' '}
              <TeamName
                name={fixture.awayTeam}
                badge={fixture.awayBadge}
                leagueCode={fixture.league}
                leagueName={fixture.leagueName || fixture.stage}
                fixtureId={fixture.id}
                disabled
              />
            </div>

            <div className="flex items-center gap-1.5 mt-1 text-sm tabular-nums flex-wrap">
              <span className="font-semibold text-theme-model-pick">{market.name}</span>
              <span aria-hidden="true" className="text-theme-dim">·</span>
              <span className="text-theme-primary font-semibold">
                Melbet @{odds.toFixed(2)}
              </span>
              <span aria-hidden="true" className="text-theme-dim">·</span>
              <span className="text-xs text-theme-sub font-medium">
                Fair @{fairOdds.toFixed(2)}
              </span>
              {tipItem.marketTier && (
                <>
                  <span aria-hidden="true" className="text-theme-dim">·</span>
                  <span className={`text-xs font-semibold ${tipItem.marketTier === 'A' ? 'text-theme-success' : 'text-theme-sub'}`}>
                    {tipItem.marketTier === 'A' ? 'Tier A Anchor' : 'Tier B Safe'}
                  </span>
                </>
              )}
              {consensusGapPct !== null && (
                <>
                  <span aria-hidden="true" className="text-theme-dim">·</span>
                  <span
                    className={`text-xs font-medium ${
                      Number(consensusGapPct) <= 4 ? 'text-theme-success' : 'text-theme-sub'
                    }`}
                    title="Calibrated model probability minus Melbet implied probability"
                  >
                    Gap {Number(consensusGapPct) >= 0 ? '+' : ''}{consensusGapPct}pp
                  </span>
                </>
              )}
              {tipItem.completenessScore !== undefined && (
                <>
                  <span aria-hidden="true" className="text-theme-dim">·</span>
                  <span className="text-xs text-theme-sub font-medium">
                    Data {(tipItem.completenessScore * 100).toFixed(0)}%
                  </span>
                </>
              )}
              {Number(kellyPct) > 0 && (
                <>
                  <span aria-hidden="true" className="text-theme-dim">·</span>
                  <span className="text-xs text-theme-sub font-medium">
                    Kelly {kellyPct}%
                  </span>
                </>
              )}
              {tipItem.steamDelta !== undefined && Math.abs(tipItem.steamDelta) >= 0.015 && (
                <>
                  <span aria-hidden="true" className="text-theme-dim">·</span>
                  <span
                    className={`text-xs font-medium ${
                      tipItem.steamDelta > 0 ? 'text-theme-success' : 'text-theme-dim'
                    }`}
                    title="Melbet implied probability change since opening line"
                  >
                    Steam {tipItem.steamDelta > 0 ? '+' : ''}
                    {(tipItem.steamDelta * 100).toFixed(1)}%
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between sm:justify-end gap-2.5 shrink-0 flex-wrap">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleAccordion(tipKey, fixture, comboOptions);
              }}
              aria-expanded={isExpanded}
              aria-controls={accordionId}
              className={`h-[1.875rem] px-2.5 rounded-lg text-xs font-semibold flex items-center justify-center transition-colors duration-150 cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent whitespace-nowrap ${
                isExpanded
                  ? 'bg-theme-primary/15 text-theme-primary'
                  : 'bg-theme-subtle text-theme-sub hover:text-theme-main hover:bg-theme-card-elevated'
              }`}
              title="Expand alternate safe markets"
            >
              <span>Alternates{comboOptions.length > 0 ? ` (${comboOptions.length})` : ''}</span>
            </button>

            {onAddSelection && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onAddSelection({
                    fixtureId: fixture.id,
                    homeTeam: fixture.homeTeam,
                    awayTeam: fixture.awayTeam,
                    leagueName: fixture.leagueName,
                    marketKey: market.key,
                    marketName: market.name,
                    odds: Number(odds.toFixed(2)),
                    matchDate: fixture.matchDate,
                    kickOffTime: fixture.kickOffTime,
                    timestamp: fixture.timestamp,
                    score: fixture.score,
                  });
                }}
                className={`h-[1.875rem] px-2.5 rounded-lg text-xs font-semibold flex items-center justify-center transition-colors duration-150 cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent whitespace-nowrap ${
                  isTipSelected
                    ? 'bg-theme-primary text-theme-primary-text'
                    : 'bg-theme-subtle text-theme-main hover:bg-theme-primary/10 hover:text-theme-primary'
                }`}
                title="Add to Bet Slip"
                aria-label="Add to Bet Slip"
              >
                <span>{isTipSelected ? 'Added' : '+ Slip'}</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0 tabular-nums">
            <div className="text-right">
              <div className="text-lg font-bold text-theme-success leading-none tracking-[-0.015em]">
                {probPercent}%
              </div>
              <div className="text-2xs font-medium text-theme-sub mt-0.5">
                @{odds.toFixed(2)} Melbet
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-theme-sub group-hover:text-theme-primary transition-colors duration-150" />
          </div>
        </div>
      </div>

      {/* Expandable 60%+ Combo Bet Options Accordion */}
      <div
        id={accordionId}
        data-open={isExpanded ? 'true' : 'false'}
        aria-hidden={!isExpanded}
        className="accordion-grid bg-theme-subtle"
      >
        <div className="accordion-inner">
          {isExpanded && (
            <>
              <div className="px-3.5 pt-2.5 pb-2 flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-semibold text-theme-main">
                    Safe Alternate Markets
                  </span>
                  <span aria-hidden="true" className="text-theme-dim">·</span>
                  <span className="text-theme-sub tabular-nums">
                    {comboOptions.length} qualifying options
                  </span>
                </div>

                {comboOptions.length > 0 && (
                  <div className="flex items-center gap-1 overflow-x-auto no-scrollbar p-0.5 bg-theme-card rounded-lg">
                    {COMBO_SUBFILTER_META.map((sub) => {
                      const subCount =
                        sub.id === 'ALL'
                          ? comboOptions.length
                          : comboOptions.filter((c) => getComboSubGroup(c.market.key) === sub.id).length;
                      if (sub.id !== 'ALL' && subCount === 0) return null;
                      const isSubActive = comboSubFilter === sub.id;
                      return (
                        <button
                          key={sub.id}
                          type="button"
                          onClick={() => onChangeComboSubFilter(tipKey, sub.id)}
                          className={`h-[1.5rem] px-2.5 rounded-md text-2xs font-semibold whitespace-nowrap transition-colors cursor-pointer shrink-0 ${
                            isSubActive
                              ? 'bg-theme-primary text-theme-primary-text'
                              : 'text-theme-sub hover:text-theme-main'
                          }`}
                        >
                          {sub.label} ({subCount})
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {isLoadingCombos ? (
                <div className="py-5 px-4 text-center text-xs text-theme-sub">
                  Loading safe alternates...
                </div>
              ) : filteredComboOptions.length === 0 ? (
                <div className="py-5 px-4 text-center text-xs text-theme-sub">
                  No additional Tier A/B safe markets cleared calibration gates for this match
                </div>
              ) : (
                <div className="px-3 pb-3 pt-1 grid grid-cols-1 md:grid-cols-2 gap-1.5 max-h-[22.5rem] overflow-y-auto overscroll-contain">
                  {filteredComboOptions.map((combo) => {
                    const comboProbPct = (combo.market.probability * 100).toFixed(1);
                    const isComboSelected = selectedMarketKey === combo.market.key;

                    return (
                      <div
                        key={combo.market.key}
                        className="list-item-contain rounded-xl bg-theme-card hover:bg-theme-card-elevated px-3 py-2 flex items-center justify-between gap-2.5 transition-colors"
                      >
                        <div className="min-w-0 flex-1">
                          <div
                            className="text-xs font-semibold text-theme-main truncate"
                            title={combo.market.name}
                          >
                            {combo.market.name}
                          </div>
                          <div className="flex items-center gap-1.5 mt-0.5 text-2xs tabular-nums flex-wrap">
                            <span className="font-bold text-theme-success">
                              {comboProbPct}% Model
                            </span>
                            <span aria-hidden="true" className="text-theme-dim">·</span>
                            <span className="font-semibold text-theme-primary">
                              Melbet @{combo.odds.toFixed(2)}
                            </span>
                          </div>
                        </div>

                        {onAddSelection && (
                          <button
                            type="button"
                            onClick={() =>
                              onAddSelection({
                                fixtureId: fixture.id,
                                homeTeam: fixture.homeTeam,
                                awayTeam: fixture.awayTeam,
                                leagueName: fixture.leagueName,
                                marketKey: combo.market.key,
                                marketName: combo.market.name,
                                odds: Number(combo.odds.toFixed(2)),
                                matchDate: fixture.matchDate,
                                kickOffTime: fixture.kickOffTime,
                                timestamp: fixture.timestamp,
                                score: fixture.score,
                              })
                            }
                            className={`h-[1.625rem] px-2.5 rounded-lg text-2xs font-semibold flex items-center justify-center transition-colors duration-150 cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent whitespace-nowrap ${
                              isComboSelected
                                ? 'bg-theme-primary text-theme-primary-text'
                                : 'bg-theme-subtle text-theme-main hover:bg-theme-primary/15 hover:text-theme-primary'
                            }`}
                            aria-label={`${
                              isComboSelected ? 'Remove' : 'Add'
                            } ${combo.market.name} to Bet Slip`}
                          >
                            <span>{isComboSelected ? 'Added' : '+ Slip'}</span>
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
});

export const DailyFeaturedTip: React.FC<DailyFeaturedTipProps> = React.memo(({
  onSelectDetail,
  onAddSelection,
  onAddCombo,
  selectedMarketByFixture,
  selectedSelections = [],
  refreshKey = 0,
  isLoadDataEnabled = true,
  isLoadDataBlocked = false,
}) => {
  const [accaProbRange, setAccaProbRange] = usePersistedState<string>('featured.accaProbRange.v2', 'VALUE_PRECISION_70_80');
  const [accaMinOdds, setAccaMinOdds] = usePersistedState<string>('featured.accaMinOdds', 'OVER_1_20');
  const [accaDayRange, setAccaDayRange] = usePersistedState<string>('featured.accaDayRange', 'TODAY');
  const activeAccaPreset = useMemo(() => resolveFeaturedProbFilterPreset(accaProbRange), [accaProbRange]);
  const activeMinOddsPreset = useMemo(() => resolveFeaturedMinOddsPreset(accaMinOdds), [accaMinOdds]);
  const activeDayRangePreset = useMemo(() => resolveFeaturedDayRangePreset(accaDayRange), [accaDayRange]);
  const isCustomAccaRange = !activeAccaPreset.isDefaultPrecision;
  const isStrict90Range = activeAccaPreset.key === 'PRECISION_90';
  const isCustomMinOdds = !activeMinOddsPreset.isDefault;
  const isCustomDayRange = !activeDayRangePreset.isDefault;
  const isUsingDefaultSnapshotFilters =
    activeAccaPreset.isDefaultPrecision && activeMinOddsPreset.isDefault && activeDayRangePreset.isDefault;

  const initialTipsSnapRef = useRef<ReturnType<typeof EngineService.getCachedFeaturedTipsSnapshotSync> | undefined>(
    undefined
  );
  if (initialTipsSnapRef.current === undefined) {
    initialTipsSnapRef.current = EngineService.getCachedFeaturedTipsSnapshotSync();
  }
  const initialTipsSnap = isUsingDefaultSnapshotFilters ? initialTipsSnapRef.current : null;
  const initialSanitizedTips = useMemo(
    () =>
      sanitizeFeaturedTips(
        initialTipsSnap?.tips,
        activeAccaPreset.minProb,
        activeAccaPreset.maxProb,
        activeMinOddsPreset.minOdds,
        activeMinOddsPreset.exclusive,
        activeDayRangePreset.key
      ),
    [
      initialTipsSnap,
      activeAccaPreset.minProb,
      activeAccaPreset.maxProb,
      activeMinOddsPreset.minOdds,
      activeMinOddsPreset.exclusive,
      activeDayRangePreset.key,
    ]
  );

  const [tips, setTips] = useState<FeaturedTipDTO[]>(() => initialSanitizedTips);
  const [accumulators, setAccumulators] = useState<FeaturedAccumulatorGroupDTO[]>(
    () => (Array.isArray(initialTipsSnap?.accumulators) ? initialTipsSnap.accumulators : [])
  );
  const [batchDate, setBatchDate] = useState<string>(
    () => initialTipsSnap?.batchDate || initialTipsSnap?.slateDiagnostics?.batchDate || ''
  );
  const [comboMarketsByFixture, setComboMarketsByFixture] = useState<Record<string, FeaturedTipComboOptionDTO[]>>(
    () => initialTipsSnap?.comboMarketsByFixture || {}
  );
  const [loadingCombosForFixture, setLoadingCombosForFixture] = useState<Record<string, boolean>>({});
  const [expandedTipKeys, setExpandedTipKeys] = usePersistedState<Record<string, boolean>>(
    'featured.expandedTipKeys',
    {}
  );
  const [comboSubFilters, setComboSubFilters] = usePersistedState<Record<string, ComboSubFilter>>(
    'featured.comboSubFilters',
    {}
  );
  const [isLoading, setIsLoading] = useState<boolean>(
    () => Boolean(isLoadDataEnabled && !initialTipsSnap)
  );
  const [slateDiagnostics, setSlateDiagnostics] = useState<FeaturedSlateDiagnostics | null>(
    () => initialTipsSnap?.slateDiagnostics || null
  );
  const [showGateFunnel, setShowGateFunnel] = useState<boolean>(false);
  const [expandedAccaIds, setExpandedAccaIds] = useState<Record<string, boolean>>({});
  const [marketTierFilter, setMarketTierFilter] = usePersistedState<'ALL' | FeaturedMarketTier>(
    'featured.marketTierFilter',
    'ALL'
  );
  const [marketFilter, setMarketFilter] = usePersistedState<FeaturedMarketCategory>('featured.marketFilter', 'ALL');
  const [activeTierFilter, setActiveTierFilter] = usePersistedState<'ALL' | AccumulatorTier>(
    'featured.activeTierFilter',
    'ALL'
  );
  const [favoritesOnly, setFavoritesOnly] = usePersistedState<boolean>('featured.favoritesOnly', false);
  const [topWinningOnly, setTopWinningOnly] = usePersistedState<boolean>('featured.topWinningOnly', false);
  const [excludeMostLosing, setExcludeMostLosing] = usePersistedState<boolean>('featured.excludeMostLosing', false);
  const [probabilityRange, setProbabilityRange] = usePersistedState<string>('featured.probabilityRange', 'ALL');
  const favorites = useFavoriteLeagues();
  const hasLoadedRef = useRef<boolean>(Boolean(initialTipsSnap));
  const tipsCountRef = useRef<number>(tips.length);
  tipsCountRef.current = tips.length;
  const prevRefreshKeyRef = useRef<number>(refreshKey);
  const prevAccaRangeRef = useRef<string>(accaProbRange);
  const prevMinOddsRef = useRef<string>(accaMinOdds);
  const prevDayRangeRef = useRef<string>(accaDayRange);

  useEffect(() => {
    if (isLoadDataBlocked) {
      hasLoadedRef.current = false;
      setTips([]);
      setAccumulators([]);
      setBatchDate('');
      setComboMarketsByFixture({});
      setLoadingCombosForFixture({});
      setIsLoading(false);
      return;
    }
    if (!isLoadDataEnabled) {
      setIsLoading(false);
      return;
    }

    const isRefreshBump = refreshKey !== prevRefreshKeyRef.current && refreshKey > 0;
    const isFilterChange =
      accaProbRange !== prevAccaRangeRef.current ||
      accaMinOdds !== prevMinOddsRef.current ||
      accaDayRange !== prevDayRangeRef.current;
    prevRefreshKeyRef.current = refreshKey;
    prevAccaRangeRef.current = accaProbRange;
    prevMinOddsRef.current = accaMinOdds;
    prevDayRangeRef.current = accaDayRange;

    let isCancelled = false;
    async function loadFeaturedTips() {
      try {
        if ((!hasLoadedRef.current && tipsCountRef.current === 0) || isFilterChange) {
          setIsLoading(true);
        }
        const res = await EngineService.getFeaturedTips(
          isRefreshBump,
          accaProbRange,
          accaMinOdds,
          accaDayRange
        );
        if (!isCancelled) {
          if (res?.sqliteBlocked) {
            hasLoadedRef.current = false;
            setTips([]);
            setAccumulators([]);
            setBatchDate('');
            setComboMarketsByFixture({});
            return;
          }
          if (!res.success && tipsCountRef.current > 0) {
            return;
          }
          setTips(
            sanitizeFeaturedTips(
              res.tips,
              activeAccaPreset.minProb,
              activeAccaPreset.maxProb,
              activeMinOddsPreset.minOdds,
              activeMinOddsPreset.exclusive,
              activeDayRangePreset.key
            )
          );
          setAccumulators(Array.isArray(res.accumulators) ? res.accumulators : []);
          setBatchDate(res.batchDate || res.slateDiagnostics?.batchDate || '');
          setSlateDiagnostics(res.slateDiagnostics || null);
          if (res.comboMarketsByFixture) {
            setComboMarketsByFixture(res.comboMarketsByFixture);
          }
          hasLoadedRef.current = true;
        }
      } catch (err) {
        console.error('Error loading featured tips from server:', err);
      } finally {
        if (!isCancelled) {
          setIsLoading(false);
        }
      }
    }
    void loadFeaturedTips();
    return () => {
      isCancelled = true;
    };
  }, [
    isLoadDataEnabled,
    isLoadDataBlocked,
    refreshKey,
    accaProbRange,
    accaMinOdds,
    accaDayRange,
    activeAccaPreset.minProb,
    activeAccaPreset.maxProb,
    activeMinOddsPreset.minOdds,
    activeMinOddsPreset.exclusive,
    activeDayRangePreset.key,
  ]);

  const loadComboOptionsFallback = useCallback(
    async (fixtureId: string) => {
      if (!isLoadDataEnabled || comboMarketsByFixture[fixtureId]?.length || loadingCombosForFixture[fixtureId]) return;
      setLoadingCombosForFixture((prev) => ({ ...prev, [fixtureId]: true }));
      try {
        const detail = await EngineService.getMatchDetail(fixtureId);
        if (detail?.markets?.length) {
          const mOdds = detail.marketOdds;
          const combos: FeaturedTipComboOptionDTO[] = detail.markets
            .filter(
              (m) =>
                m.key.startsWith('COMBO_') &&
                !isDisallowedMarketKey(m.key) &&
                m.probability >= activeAccaPreset.minProb &&
                typeof m.marketOdds === 'number' &&
                matchesMinLegOddsConstraint(
                  m.marketOdds,
                  activeMinOddsPreset.minOdds,
                  activeMinOddsPreset.exclusive
                )
            )
            .map((m) => ({
              market: m,
              odds: Number((m.marketOdds || computeClientFallbackOdds(m.probability)).toFixed(2)),
              hasScrapedOdds: Boolean(mOdds && m.marketOdds),
              evEdge: m.evEdge,
              fairOdds: computeClientFallbackOdds(m.probability),
              isPositiveEV: Boolean(m.isPositiveEV),
              kellyStakeFraction: m.kellyStakeFraction,
            }))
            .sort((a, b) => b.market.probability - a.market.probability || b.odds - a.odds);
          setComboMarketsByFixture((prev) => ({ ...prev, [fixtureId]: combos }));
        }
      } catch (err) {
        console.warn('Failed to load match combo options:', err);
      } finally {
        setLoadingCombosForFixture((prev) => ({ ...prev, [fixtureId]: false }));
      }
    },
    [
      isLoadDataEnabled,
      comboMarketsByFixture,
      loadingCombosForFixture,
      activeAccaPreset.minProb,
      activeMinOddsPreset.minOdds,
      activeMinOddsPreset.exclusive,
    ]
  );

  const expandedTipKeysRef = useRef(expandedTipKeys);
  expandedTipKeysRef.current = expandedTipKeys;

  const toggleTipAccordion = useCallback(
    (tipKey: string, fixture: Fixture, existingCombos: FeaturedTipComboOptionDTO[]) => {
      const nextExpanded = !expandedTipKeysRef.current[tipKey];
      setExpandedTipKeys((prev) => ({ ...prev, [tipKey]: nextExpanded }));
      if (nextExpanded && existingCombos.length === 0) {
        void loadComboOptionsFallback(fixture.id);
      }
    },
    [setExpandedTipKeys, loadComboOptionsFallback]
  );

  const handleChangeComboSubFilter = useCallback(
    (tipKey: string, sub: ComboSubFilter) => {
      setComboSubFilters((prev) => ({
        ...prev,
        [tipKey]: sub,
      }));
    },
    [setComboSubFilters]
  );

  const resolvedMarketByFixture = useMemo<ReadonlyMap<string, string>>(() => {
    if (selectedMarketByFixture) return selectedMarketByFixture;
    const map = new Map<string, string>();
    for (const s of selectedSelections) {
      map.set(s.fixtureId, s.marketKey);
    }
    return map;
  }, [selectedMarketByFixture, selectedSelections]);

  const filteredCombosByFixture = useMemo(() => {
    const map = new Map<string, FeaturedTipComboOptionDTO[]>();
    for (const tipItem of tips) {
      const fid = tipItem.fixture.id;
      if (map.has(fid)) continue;
      const raw = tipItem.comboMarkets ?? comboMarketsByFixture[fid];
      if (!raw || raw.length === 0) {
        map.set(fid, EMPTY_COMBO_OPTIONS);
      } else {
        const filtered = raw.filter((c) => c.market.probability >= activeAccaPreset.minProb);
        map.set(fid, filtered.length > 0 ? filtered : EMPTY_COMBO_OPTIONS);
      }
    }
    return map;
  }, [tips, comboMarketsByFixture, activeAccaPreset.minProb]);

  const activeTierFixtureIds = useMemo(() => {
    if (activeTierFilter === 'ALL') return null;
    const targetAcc = accumulators.find((a) => a.tier === activeTierFilter && a.available);
    if (!targetAcc) return new Set<string>();
    return new Set(targetAcc.legs.map((l) => l.fixtureId));
  }, [activeTierFilter, accumulators]);

  useEffect(() => {
    if (
      accumulators.length > 0 &&
      activeTierFilter !== 'ALL' &&
      !accumulators.some((a) => a.tier === activeTierFilter && a.available)
    ) {
      setActiveTierFilter('ALL');
    }
  }, [activeTierFilter, accumulators]);

  const availableMarketTabs = useMemo<SegmentedTabItem<FeaturedMarketCategory>[]>(() => {
    const counts: Record<Exclude<FeaturedMarketCategory, 'ALL'>, number> = {
      '1X2': 0,
      DOUBLE_CHANCE: 0,
      OVER_UNDER: 0,
      BTTS: 0,
      COMBOS: 0,
      TEAM_GOALS: 0,
      SPECIALS: 0,
    };

    for (const tip of tips) {
      counts[getMarketCategory(tip.market.key)] += 1;
    }

    const tabs: SegmentedTabItem<FeaturedMarketCategory>[] = [
      { id: 'ALL', label: 'All Safe Picks', count: tips.length },
    ];

    for (const meta of MARKET_CATEGORY_META) {
      if (counts[meta.id] > 0) {
        tabs.push({
          id: meta.id,
          label: meta.label,
          count: counts[meta.id],
        });
      }
    }

    return tabs;
  }, [tips]);

  useEffect(() => {
    if (tips.length > 0 && marketFilter !== 'ALL' && !availableMarketTabs.some((t) => t.id === marketFilter)) {
      setMarketFilter('ALL');
    }
  }, [tips.length, availableMarketTabs, marketFilter]);

  useEffect(() => {
    if (favoritesOnly && favorites.length === 0) {
      setFavoritesOnly(false);
    }
  }, [favoritesOnly, favorites.length]);

  const topWinningTipsCount = useMemo(
    () => tips.filter((tip) => tip.isTopWinningLeague).length,
    [tips]
  );

  const mostLosingTipsCount = useMemo(
    () => tips.filter((tip) => tip.isMostLosingLeague).length,
    [tips]
  );

  useEffect(() => {
    if (topWinningOnly && tips.length > 0 && topWinningTipsCount === 0) {
      setTopWinningOnly(false);
    }
  }, [topWinningOnly, tips.length, topWinningTipsCount]);

  const favoriteTipsCount = useMemo(() => {
    if (favorites.length === 0) return 0;
    return tips.filter((tip) =>
      isLeagueFavorited(tip.fixture.league, tip.fixture.leagueName, favorites)
    ).length;
  }, [tips, favorites]);

  const filteredTips = useMemo(() => {
    let base =
      marketFilter === 'ALL'
        ? tips
        : tips.filter((tip) => getMarketCategory(tip.market.key) === marketFilter);

    if (activeTierFixtureIds) {
      base = base.filter((tip) => activeTierFixtureIds.has(tip.fixture.id));
    }

    if (topWinningOnly && topWinningTipsCount > 0) {
      base = base.filter((tip) => tip.isTopWinningLeague);
    }

    if (excludeMostLosing) {
      base = base.filter((tip) => !tip.isMostLosingLeague);
    }

    if (favoritesOnly && favorites.length > 0) {
      base = base.filter((tip) =>
        isLeagueFavorited(tip.fixture.league, tip.fixture.leagueName, favorites)
      );
    }

    if (marketTierFilter !== 'ALL') {
      base = base.filter((tip) => tip.marketTier === marketTierFilter);
    }

    if (probabilityRange !== 'ALL') {
      base = base.filter((tip) => matchesProbabilityRange(tip.effectiveProb ?? tip.market.probability, probabilityRange));
    }

    if (favorites.length === 0) return base;
    const favList: FeaturedTipDTO[] = [];
    const restList: FeaturedTipDTO[] = [];
    for (const tip of base) {
      if (isLeagueFavorited(tip.fixture.league, tip.fixture.leagueName, favorites)) {
        favList.push(tip);
      } else {
        restList.push(tip);
      }
    }
    return [...favList, ...restList];
  }, [
    tips,
    marketFilter,
    marketTierFilter,
    activeTierFixtureIds,
    topWinningOnly,
    topWinningTipsCount,
    excludeMostLosing,
    mostLosingTipsCount,
    favoritesOnly,
    favorites,
    probabilityRange,
  ]);

  const uniqueMatchComboTips = useMemo(() => {
    const seen = new Set<string>();
    const unique: FeaturedTipDTO[] = [];
    for (const tip of filteredTips) {
      if (seen.has(tip.fixture.id)) continue;
      seen.add(tip.fixture.id);
      unique.push(tip);
    }
    return unique;
  }, [filteredTips]);

  const filteredTotalOdds = useMemo(() => {
    if (uniqueMatchComboTips.length === 0) return 1.0;
    return Number(uniqueMatchComboTips.reduce((acc, tip) => acc * tip.odds, 1.0).toFixed(2));
  }, [uniqueMatchComboTips]);

  const avgModelPercent = useMemo(() => {
    if (filteredTips.length === 0) return 0;
    const avg =
      filteredTips.reduce((acc, tip) => acc + Number(tip.market?.probability ?? 0), 0) /
      filteredTips.length;
    return avg * 100;
  }, [filteredTips]);

  const handleAccaProbRangeChange = useCallback(
    (nextRange: string) => {
      setAccaProbRange(nextRange);
      setActiveTierFilter('ALL');
    },
    [setAccaProbRange, setActiveTierFilter]
  );

  const handleAccaMinOddsChange = useCallback(
    (nextMinOdds: string) => {
      setAccaMinOdds(nextMinOdds);
      setActiveTierFilter('ALL');
    },
    [setAccaMinOdds, setActiveTierFilter]
  );

  const handleAccaDayRangeChange = useCallback(
    (nextDayRange: string) => {
      setAccaDayRange(nextDayRange);
      setActiveTierFilter('ALL');
    },
    [setAccaDayRange, setActiveTierFilter]
  );

  if (isLoading && tips.length === 0) {
    return (
      <LoadingState
        variant="spinner"
        minHeight="min-h-[7.75rem]"
        label={
          isCustomAccaRange || isCustomMinOdds || isCustomDayRange
            ? `Generating ${activeAccaPreset.shortLabel} · ${activeMinOddsPreset.shortLabel} (${activeDayRangePreset.shortLabel}) accumulators...`
            : 'Evaluating 70–80%+ EV slips (>1.20 odd/leg · Today)...'
        }
      />
    );
  }

  const funnel = slateDiagnostics?.gateFunnel;

  const renderGateFunnelPanel = () => {
    if (!funnel) return null;
    return (
      <div className="border-t border-theme-subdued bg-theme-subtle px-4 py-3 text-xs tabular-nums">
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
          <div>
            <div className="text-theme-sub">Evaluated</div>
            <div className="font-semibold text-theme-main">{funnel.evaluatedCount}</div>
          </div>
          <div>
            <div className="text-theme-sub">Data / volatility</div>
            <div className="font-semibold text-theme-main">{funnel.rejectedDataQuality}</div>
          </div>
          <div>
            <div className="text-theme-sub">Unproven / losing league</div>
            <div className="font-semibold text-theme-main">{funnel.rejectedUnprovenLeague}</div>
          </div>
          <div>
            <div className="text-theme-sub">Market disagreement</div>
            <div className="font-semibold text-theme-main">{funnel.rejectedConsensusGap}</div>
          </div>
          <div>
            <div className="text-theme-sub">Adverse steam drift</div>
            <div className="font-semibold text-theme-main">{funnel.rejectedAdverseSteam ?? 0}</div>
          </div>
          <div>
            <div className="text-theme-sub">Below prob floor</div>
            <div className="font-semibold text-theme-main">{funnel.rejectedProbFloor}</div>
          </div>
          <div>
            <div className="text-theme-sub">Negative EV / vig drag</div>
            <div className="font-semibold text-theme-main">{funnel.rejectedNegativeEv ?? 0}</div>
          </div>
          <div>
            <div className="text-theme-sub">Below min odd / no market</div>
            <div className="font-semibold text-theme-main">{funnel.rejectedOddsUnavailable + funnel.rejectedMarketTier}</div>
          </div>
          <div>
            <div className="text-theme-sub">Correlation / reuse cap</div>
            <div className="font-semibold text-theme-main">{funnel.rejectedCorrelationReuse ?? 0}</div>
          </div>
          <div>
            <div className="text-theme-sub">Passed all gates</div>
            <div className="font-semibold text-theme-success">{funnel.passedCount}</div>
          </div>
        </div>
      </div>
    );
  };

  const renderAccaDayRangeSelect = () => (
    <Select
      selectSize="sm"
      surface="card"
      value={accaDayRange}
      onChange={(e) => handleAccaDayRangeChange(e.target.value)}
      aria-label="Select accumulator day range"
      options={FEATURED_ACCA_DAY_RANGE_OPTIONS.map((opt) => ({
        value: opt.key,
        label: opt.label,
      }))}
    />
  );

  const renderAccaProbRangeSelect = () => (
    <Select
      selectSize="sm"
      surface="card"
      value={accaProbRange}
      onChange={(e) => handleAccaProbRangeChange(e.target.value)}
      aria-label="Select accumulator probability range filter"
      options={FEATURED_ACCA_PROB_RANGE_OPTIONS.map((opt) => ({
        value: opt.key,
        label: opt.label,
      }))}
    />
  );

  const renderAccaMinOddsSelect = () => (
    <Select
      selectSize="sm"
      surface="card"
      value={accaMinOdds}
      onChange={(e) => handleAccaMinOddsChange(e.target.value)}
      aria-label="Select minimum odd per leg"
      options={FEATURED_ACCA_MIN_ODDS_OPTIONS.map((opt) => ({
        value: opt.key,
        label: opt.label,
      }))}
    />
  );

  if (tips.length === 0) {
    return (
      <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
        <div className="min-h-[2.75rem] px-4 py-2.5 bg-theme-card border-b border-theme-subdued flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            <SectionHeader
              title={
                isStrict90Range
                  ? '90%+ Precision Accumulators'
                  : isCustomAccaRange
                  ? `${activeAccaPreset.shortLabel} Accumulators`
                  : '70–80%+ EV Accumulators'
              }
              icon={<Award className="w-4 h-4" />}
              size="md"
            />
            <span className="text-xs font-medium text-theme-dim tabular-nums">
              {isStrict90Range
                ? `${activeDayRangePreset.shortLabel} · Ultra-Strict 90% · ${activeMinOddsPreset.shortLabel} · 3–20 Legs · Tier A/B`
                : isCustomAccaRange
                ? `${activeDayRangePreset.shortLabel} · ${activeAccaPreset.shortLabel} Legs · ${activeMinOddsPreset.shortLabel} · Safety Guards On`
                : `${activeDayRangePreset.shortLabel} · +EV Devigged · ${activeMinOddsPreset.shortLabel} · 3, 5, 10, 15 & 20 Legs · Tier A/B`}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            {renderAccaDayRangeSelect()}
            {renderAccaProbRangeSelect()}
            {renderAccaMinOddsSelect()}
          </div>
        </div>
        <div className="py-8 px-4 text-center space-y-2">
          <p className="text-sm font-medium text-theme-main">
            {isStrict90Range
              ? `No upcoming fixtures in ${activeDayRangePreset.label} clear all 90%+ precision gates (${activeMinOddsPreset.shortLabel}).`
              : isCustomAccaRange
              ? `No upcoming fixtures in ${activeDayRangePreset.label} match ${activeAccaPreset.shortLabel} (${activeMinOddsPreset.shortLabel}).`
              : `No upcoming fixtures in ${activeDayRangePreset.label} clear all +EV and safety gates (${activeMinOddsPreset.shortLabel}).`}
          </p>
          <p className="text-xs text-theme-sub max-w-2xl mx-auto">
            {slateDiagnostics?.thinSlateMessage ||
              'Adjust the day range, probability range, or minimum odd selector above to generate accumulators from available Melbet-priced predictions.'}
          </p>
          <div className="flex items-center justify-center gap-2 flex-wrap pt-1">
            {activeDayRangePreset.key !== 'DAYS_7' && (
              <Button
                variant="secondary"
                size="xs"
                onClick={() => setAccaDayRange('DAYS_7')}
              >
                Show Next 7 Days
              </Button>
            )}
            {activeMinOddsPreset.key === 'OVER_1_20' && (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => setAccaMinOdds('GE_1_20')}
              >
                Include @1.20 Odds
              </Button>
            )}
            {funnel && (
              <button
                type="button"
                onClick={() => setShowGateFunnel((prev) => !prev)}
                className="text-xs font-semibold text-theme-primary hover:underline cursor-pointer px-2"
              >
                {showGateFunnel ? 'Hide Gate Funnel Breakdown' : 'Show Gate Funnel Breakdown'}
              </button>
            )}
          </div>
        </div>
        {showGateFunnel && renderGateFunnelPanel()}
      </Card>
    );
  }

  const renderAccumulatorCard = (acc: FeaturedAccumulatorGroupDTO) => {
    const meta = getTierMeta(acc.tier, acc.label, isCustomAccaRange, acc.legCount);
    const isTierFiltering = activeTierFilter === acc.tier;
    const allTierLegsInSlip =
      acc.available &&
      acc.legs.length > 0 &&
      acc.legs.every((leg) => resolvedMarketByFixture.get(leg.fixtureId) === leg.marketKey);
    const avgTierProbPct =
      acc.avgLegProb !== undefined
        ? acc.avgLegProb * 100
        : acc.legs.length > 0
        ? (acc.legs.reduce((sum, l) => sum + (l.effectiveProb ?? l.modelProb), 0) / acc.legs.length) * 100
        : 0;
    const slipEvVal =
      acc.slipEv !== undefined ? acc.slipEv : acc.combinedProb * acc.totalOdds - 1;
    const slipEvPct = slipEvVal * 100;
    const isHighVarianceFold = acc.legCount >= 10;

    return (
      <div
        key={acc.id}
        className={`rounded-xl border p-3.5 flex flex-col justify-between gap-2.5 transition-colors duration-150 ${
          !acc.available
            ? 'bg-theme-subtle border-theme-subdued'
            : isTierFiltering
            ? 'bg-theme-card border-theme-accent'
            : 'bg-theme-card border-theme-subdued hover:bg-theme-subtle/50'
        }`}
      >
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <ShieldCheck
                className={`w-3.5 h-3.5 shrink-0 ${
                  acc.available ? 'text-theme-primary' : 'text-theme-dim'
                }`}
              />
              <span className="text-xs font-semibold text-theme-main truncate">
                {meta.title}
              </span>
            </div>
            {meta.band && (
              <span className="text-2xs font-medium text-theme-sub tabular-nums shrink-0">
                {meta.band}
              </span>
            )}
          </div>

          {acc.available ? (
            <>
              <div className="flex items-baseline justify-between gap-2 tabular-nums">
                <span className="text-xl font-bold text-theme-primary leading-none tracking-[-0.02em]">
                  {acc.totalOdds.toFixed(2)}x
                </span>
                <span className="text-2xs font-medium text-theme-sub">
                  {acc.combinedProb < 0.01
                    ? `${(acc.combinedProb * 100).toFixed(2)}%`
                    : `${(acc.combinedProb * 100).toFixed(1)}%`}{' '}
                  fair hit prob
                </span>
              </div>

              <div className="flex items-center gap-1.5 text-2xs text-theme-sub tabular-nums flex-wrap">
                <span className="font-semibold text-theme-main">
                  Avg {avgTierProbPct.toFixed(1)}%/leg
                </span>
                <span aria-hidden="true" className="text-theme-dim">·</span>
                <span className={`font-semibold ${slipEvVal > 0 ? 'text-theme-success' : 'text-theme-danger'}`}>
                  {slipEvPct >= 0 ? '+' : ''}{slipEvPct.toFixed(1)}% EV
                </span>
                <span aria-hidden="true" className="text-theme-dim">·</span>
                <span className={acc.recommendedStakeFraction > 0 ? 'text-theme-primary font-medium' : 'text-theme-dim'}>
                  {acc.recommendedStakeFraction > 0
                    ? `Stake ${(acc.recommendedStakeFraction * 100).toFixed(1)}% Kelly`
                    : '0.0% Stake (Skip)'}
                </span>
              </div>

              {(acc.leagueCount !== undefined || acc.marketFamilyCount !== undefined) && (
                <div className="text-2xs text-theme-dim tabular-nums">
                  {acc.leagueCount ?? 0} {acc.leagueCount === 1 ? 'league' : 'leagues'}
                  {acc.marketFamilyCount !== undefined
                    ? ` · ${acc.marketFamilyCount} market ${acc.marketFamilyCount === 1 ? 'family' : 'families'}`
                    : ''}
                  {isHighVarianceFold ? ' · High variance (compound odds)' : ''}
                </div>
              )}

              {(() => {
                const isAccaExpanded = Boolean(expandedAccaIds[acc.id]);
                const visibleLegs = isAccaExpanded ? acc.legs : acc.legs.slice(0, 5);
                return (
                  <div className="pt-1 space-y-1 text-2xs text-theme-sub">
                    <div
                      className={
                        isAccaExpanded && acc.legs.length > 6
                          ? 'space-y-0.5 max-h-56 overflow-y-auto pr-1'
                          : 'space-y-0.5'
                      }
                    >
                      {visibleLegs.map((leg) => {
                        const legProbPct = ((leg.effectiveProb ?? leg.modelProb) * 100).toFixed(1);
                        const handleOpenLegDetail = onSelectDetail
                          ? () => onSelectDetail(toMinimalFixtureFromAccaLeg(leg))
                          : undefined;
                        return (
                          <div
                            key={leg.legId}
                            role={handleOpenLegDetail ? 'button' : undefined}
                            tabIndex={handleOpenLegDetail ? 0 : undefined}
                            onClick={handleOpenLegDetail}
                            onKeyDown={
                              handleOpenLegDetail
                                ? (e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault();
                                      handleOpenLegDetail();
                                    }
                                  }
                                : undefined
                            }
                            title={
                              handleOpenLegDetail
                                ? `View match details for ${leg.homeTeam} vs ${leg.awayTeam}`
                                : undefined
                            }
                            className={`flex items-center justify-between gap-2 truncate tabular-nums rounded-md px-1 -mx-1 py-0.5 transition-colors ${
                              handleOpenLegDetail
                                ? 'cursor-pointer hover:bg-theme-subtle hover:text-theme-primary group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent'
                                : ''
                            }`}
                          >
                            <span
                              className={`truncate text-theme-main ${
                                handleOpenLegDetail ? 'group-hover:text-theme-primary transition-colors' : ''
                              }`}
                            >
                              <TeamName
                                name={leg.homeTeam}
                                leagueName={leg.leagueName}
                                fixtureId={leg.fixtureId}
                                disabled
                              />{' '}
                              <span className="text-theme-sub font-normal">vs</span>{' '}
                              <TeamName
                                name={leg.awayTeam}
                                leagueName={leg.leagueName}
                                fixtureId={leg.fixtureId}
                                disabled
                              />
                            </span>
                            <span className="shrink-0 inline-flex items-center gap-1.5">
                              {leg.reuseCount !== undefined && leg.reuseCount > 1 && (
                                <span
                                  className="text-2xs text-theme-dim font-medium"
                                  title={`Reused across ${leg.reuseCount} slips (capped at 2)`}
                                >
                                  ×{leg.reuseCount}
                                </span>
                              )}
                              <span className="text-theme-success font-medium">{legProbPct}%</span>
                              <span className="font-semibold text-theme-primary">
                                @{leg.melbetOdds.toFixed(2)}
                              </span>
                            </span>
                          </div>
                        );
                      })}
                    </div>
                    {acc.legs.length > 5 && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedAccaIds((prev) => ({
                            ...prev,
                            [acc.id]: !prev[acc.id],
                          }))
                        }
                        className="text-2xs font-semibold text-theme-primary hover:underline cursor-pointer"
                      >
                        {isAccaExpanded
                          ? 'Show fewer legs'
                          : `Show all ${acc.legs.length} legs (+${acc.legs.length - 5} more)`}
                      </button>
                    )}
                  </div>
                );
              })()}
            </>
          ) : (
            <div className="py-1 space-y-1">
              <div className="text-sm font-semibold text-theme-dim">
                Withheld on this slate
              </div>
              <p className="text-2xs text-theme-sub leading-relaxed">
                {acc.unavailableReason || 'Insufficient verified +EV legs to satisfy diversity, reuse, and safety gates.'}
              </p>
            </div>
          )}
        </div>

        {acc.available && (
          <div className="flex items-center gap-1.5 pt-1 border-t border-theme-subdued">
            <button
              type="button"
              onClick={() =>
                setActiveTierFilter((prev) => (prev === acc.tier ? 'ALL' : acc.tier))
              }
              className={`h-[1.75rem] px-2.5 rounded-lg text-2xs font-semibold transition-colors duration-150 cursor-pointer flex-1 truncate ${
                isTierFiltering
                  ? 'bg-theme-primary/15 text-theme-primary'
                  : 'bg-theme-subtle text-theme-sub hover:text-theme-main'
              }`}
            >
              {isTierFiltering ? 'Showing Legs' : `Filter (${acc.legCount})`}
            </button>

            {onAddCombo && (
              <button
                type="button"
                onClick={() =>
                  onAddCombo(
                    acc.legs.map((leg) => ({
                      fixtureId: leg.fixtureId,
                      homeTeam: leg.homeTeam,
                      awayTeam: leg.awayTeam,
                      leagueName: leg.leagueName,
                      marketKey: String(leg.marketKey),
                      marketName: leg.marketName,
                      odds: Number(leg.melbetOdds.toFixed(2)),
                      matchDate: leg.matchDate,
                      kickOffTime: leg.kickOffTime,
                      timestamp: leg.timestamp,
                    }))
                  )
                }
                className={`h-[1.75rem] px-2.5 rounded-lg text-2xs font-semibold inline-flex items-center justify-center gap-1 transition-colors duration-150 cursor-pointer shrink-0 whitespace-nowrap ${
                  allTierLegsInSlip
                    ? 'bg-theme-primary text-theme-primary-text'
                    : 'bg-theme-primary/15 text-theme-primary hover:bg-theme-primary hover:text-theme-primary-text'
                }`}
              >
                {allTierLegsInSlip && <Check className="w-3 h-3" />}
                <span>{allTierLegsInSlip ? 'In Slip' : 'Add Slip'}</span>
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  const accByTier = new Map(accumulators.map((acc) => [acc.tier, acc]));
  const precisionAccumulators = PRECISION_TIERS.map((tier) => accByTier.get(tier)).filter(
    (acc): acc is FeaturedAccumulatorGroupDTO => Boolean(acc)
  );
  const activePrecisionCount = precisionAccumulators.filter((a) => a.available).length;

  return (
    <div className="space-y-4">
      {/* 90%+ Precision Accumulator Builder */}
      {precisionAccumulators.length > 0 && (
        <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
          <div className="min-h-[2.75rem] px-4 py-2.5 bg-theme-card border-b border-theme-subdued flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 flex-wrap">
              <SectionHeader
                title={
                  isStrict90Range
                    ? '90%+ Precision Slips'
                    : isCustomAccaRange
                    ? `${activeAccaPreset.shortLabel} Accumulators`
                    : '70–80%+ EV Slips'
                }
                icon={<Layers className="w-4 h-4" />}
                size="md"
              />
              <span className="text-xs text-theme-sub tabular-nums">
                {activePrecisionCount}/{precisionAccumulators.length} active ·{' '}
                {activeDayRangePreset.shortLabel} ·{' '}
                {activeMinOddsPreset.shortLabel} ·{' '}
                {isStrict90Range
                  ? 'Tier A/B anchors · Proven leagues'
                  : isCustomAccaRange
                  ? 'Custom prob · Safety guards on'
                  : 'Devigged +EV · Tier A/B · Diversified'}
                {batchDate && activeDayRangePreset.days === 1 ? ` · ${batchDate}` : ''}
              </span>
            </div>
            <div className="flex items-center gap-2.5 flex-wrap">
              {renderAccaDayRangeSelect()}
              {renderAccaProbRangeSelect()}
              {renderAccaMinOddsSelect()}
              {funnel && (
                <button
                  type="button"
                  onClick={() => setShowGateFunnel((prev) => !prev)}
                  className="text-xs font-medium text-theme-sub hover:text-theme-main cursor-pointer"
                >
                  {showGateFunnel ? 'Hide Funnel' : 'Gate Funnel'}
                </button>
              )}
              {activeTierFilter !== 'ALL' && (
                <button
                  type="button"
                  onClick={() => setActiveTierFilter('ALL')}
                  className="text-xs font-semibold text-theme-primary hover:underline cursor-pointer"
                >
                  Show All {tips.length} {isCustomAccaRange ? 'Legs' : 'Safe Legs'}
                </button>
              )}
            </div>
          </div>

          <div className="p-3">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
              {precisionAccumulators.map(renderAccumulatorCard)}
            </div>
          </div>
          {showGateFunnel && renderGateFunnelPanel()}
        </Card>
      )}

      {/* Top Market Filter + Favorites Toggle */}
      <div className="flex items-center justify-between gap-2 flex-wrap sm:flex-nowrap">
        <SegmentedTabs<FeaturedMarketCategory>
          items={availableMarketTabs}
          value={marketFilter}
          onChange={setMarketFilter}
          variant="card"
          size="md"
          ariaLabel="Filter featured tips by market"
          className="max-w-full flex-1 min-w-0"
        />
        <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
          {(topWinningTipsCount > 0 || topWinningOnly) && (
            <button
              type="button"
              onClick={() => {
                setTopWinningOnly((prev) => !prev);
                if (!topWinningOnly) setExcludeMostLosing(false);
              }}
              aria-pressed={topWinningOnly}
              title={
                topWinningOnly
                  ? 'Show featured tips from all qualifying leagues'
                  : 'Show featured tips only from Top Winning leagues'
              }
              className={`h-[2.25rem] px-3 rounded-xl text-xs whitespace-nowrap shrink-0 cursor-pointer transition-colors duration-150 inline-flex items-center gap-1.5 border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                topWinningOnly
                  ? 'bg-theme-primary-subtle border-theme-accent text-theme-primary font-semibold'
                  : 'bg-theme-card border-theme-subdued text-theme-sub hover:text-theme-main hover:bg-theme-subtle font-medium'
              }`}
            >
              <Trophy
                className={`w-3 h-3 shrink-0 ${
                  topWinningOnly ? 'text-theme-primary' : 'text-theme-success'
                }`}
              />
              <span>Top Winning</span>
              <span className="tabular-nums opacity-75">({topWinningTipsCount})</span>
            </button>
          )}
          {(mostLosingTipsCount > 0 || excludeMostLosing) && (
            <button
              type="button"
              onClick={() => setExcludeMostLosing((prev) => !prev)}
              aria-pressed={excludeMostLosing}
              title={
                excludeMostLosing
                  ? 'Include Most Losing leagues'
                  : 'Exclude Most Losing leagues from featured picks'
              }
              className={`h-[2.25rem] px-3 rounded-xl text-xs whitespace-nowrap shrink-0 cursor-pointer transition-colors duration-150 inline-flex items-center gap-1.5 border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                excludeMostLosing
                  ? 'bg-theme-primary-subtle border-theme-accent text-theme-primary font-semibold'
                  : 'bg-theme-card border-theme-subdued text-theme-sub hover:text-theme-main hover:bg-theme-subtle font-medium'
              }`}
            >
              <Ban
                className={`w-3 h-3 shrink-0 ${
                  excludeMostLosing ? 'text-theme-primary' : 'text-theme-danger'
                }`}
              />
              <span>Excl. Losing</span>
              <span className="tabular-nums opacity-75">({mostLosingTipsCount})</span>
            </button>
          )}
          {favorites.length > 0 && (
            <button
              type="button"
              onClick={() => setFavoritesOnly((prev) => !prev)}
              aria-pressed={favoritesOnly}
              title={
                favoritesOnly
                  ? 'Show featured tips from all leagues'
                  : 'Show featured tips only from favorite leagues'
              }
              className={`h-[2.25rem] px-3 rounded-xl text-xs whitespace-nowrap shrink-0 cursor-pointer transition-colors duration-150 inline-flex items-center gap-1.5 border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                favoritesOnly
                  ? 'bg-theme-primary-subtle border-theme-accent text-theme-primary font-semibold'
                  : 'bg-theme-card border-theme-subdued text-theme-sub hover:text-theme-main hover:bg-theme-subtle font-medium'
              }`}
            >
              <Star
                strokeWidth={1.9}
                className="w-3 h-3 shrink-0 fill-current text-theme-primary"
              />
              <span>Favorites</span>
              <span className="tabular-nums opacity-75">({favoriteTipsCount})</span>
            </button>
          )}

          <div className="w-full sm:w-40">
            <Select
              selectSize="sm"
              surface="card"
              value={marketTierFilter}
              onChange={(e) => setMarketTierFilter(e.target.value as 'ALL' | FeaturedMarketTier)}
              aria-label="Filter by market safety tier"
              options={[
                { value: 'ALL', label: 'All Safe Tiers' },
                { value: 'A', label: 'Tier A Anchor' },
                { value: 'B', label: 'Tier B Safe' },
              ]}
            />
          </div>

          <div className="w-full sm:w-44">
            <Select
              selectSize="sm"
              surface="card"
              value={probabilityRange}
              onChange={(e) => setProbabilityRange(e.target.value)}
              aria-label="Filter featured tips by probability range"
              options={PROBABILITY_RANGE_OPTIONS.map((opt) => ({
                value: opt.key,
                label: opt.label,
              }))}
            />
          </div>
        </div>
      </div>

      <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
        <div className="min-h-[2.75rem] px-4 py-2.5 bg-theme-card border-b border-theme-subdued flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            <SectionHeader
              title={
                activeTierFilter === 'ALL'
                  ? isCustomAccaRange
                    ? `Qualified ${activeAccaPreset.shortLabel} Pool (${activeMinOddsPreset.shortLabel})`
                    : `Qualified 85%+ Anchor Pool (${activeMinOddsPreset.shortLabel})`
                  : `${getTierMeta(activeTierFilter).title} Legs${
                      getTierMeta(activeTierFilter).band
                        ? ` (${getTierMeta(activeTierFilter).band})`
                        : ''
                    }`
              }
              icon={<Award className="w-4 h-4" />}
              size="md"
            />
            <span className="hidden sm:inline text-xs font-medium text-theme-sub tabular-nums">
              Melbet Odds · Avg {avgModelPercent.toFixed(1)}% Model
            </span>
          </div>
          <div className="flex items-center gap-2.5 text-sm tabular-nums flex-wrap">
            <div className="flex items-center gap-1.5">
              <span className="text-theme-sub font-medium">Combined Odds:</span>
              <span className="font-bold text-theme-primary">{filteredTotalOdds.toFixed(2)}x</span>
              <span aria-hidden="true" className="text-theme-dim">·</span>
              <span className="text-xs text-theme-sub font-medium">
                {filteredTips.length} {filteredTips.length === 1 ? 'leg' : 'legs'}
              </span>
            </div>
            {onAddCombo && uniqueMatchComboTips.length > 0 && (() => {
              const allInSlip = uniqueMatchComboTips.every(({ fixture, market }) =>
                resolvedMarketByFixture.get(fixture.id) === market.key
              );
              return (
                <button
                  type="button"
                  onClick={() =>
                    onAddCombo(
                      uniqueMatchComboTips.map(({ fixture, market, odds }) => ({
                        fixtureId: fixture.id,
                        homeTeam: fixture.homeTeam,
                        awayTeam: fixture.awayTeam,
                        leagueName: fixture.leagueName,
                        marketKey: market.key,
                        marketName: market.name,
                        odds: Number(odds.toFixed(2)),
                        matchDate: fixture.matchDate,
                        kickOffTime: fixture.kickOffTime,
                        timestamp: fixture.timestamp,
                        score: fixture.score,
                      }))
                    )
                  }
                  className={`h-[1.875rem] px-3 rounded-xl text-xs font-semibold flex items-center justify-center transition-colors duration-150 cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent whitespace-nowrap ${
                    allInSlip
                      ? 'bg-theme-primary text-theme-primary-text'
                      : 'bg-theme-primary/15 text-theme-primary hover:bg-theme-primary hover:text-theme-primary-text'
                  }`}
                >
                  <span>
                    {allInSlip ? 'Combo in Slip' : `Add ${uniqueMatchComboTips.length}-Fold Combo`}
                  </span>
                </button>
              );
            })()}
          </div>
        </div>

        <div className="divide-y divide-[var(--border-subdued)]">
          {filteredTips.length === 0 ? (
            <div className="py-8 px-4 text-center space-y-2">
              <p className="text-sm text-theme-sub">
                No verified safe legs match the active filter combination.
              </p>
              {(favoritesOnly || topWinningOnly || excludeMostLosing || activeTierFilter !== 'ALL' || marketFilter !== 'ALL' || marketTierFilter !== 'ALL') && (
                <button
                  type="button"
                  onClick={() => {
                    setFavoritesOnly(false);
                    setTopWinningOnly(false);
                    setExcludeMostLosing(false);
                    setActiveTierFilter('ALL');
                    setMarketFilter('ALL');
                    setMarketTierFilter('ALL');
                  }}
                  className="text-xs font-semibold text-theme-primary hover:underline cursor-pointer rounded-lg px-2.5 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                >
                  Reset Filters
                </button>
              )}
            </div>
          ) : (
            filteredTips.map((tipItem) => {
              const { fixture, market } = tipItem;
              const tipKey = `${fixture.id}_${market.key}`;
              const isExpanded = Boolean(expandedTipKeys[tipKey]);
              const comboOptions = filteredCombosByFixture.get(fixture.id) ?? EMPTY_COMBO_OPTIONS;
              const isLoadingCombos = Boolean(loadingCombosForFixture[fixture.id]);
              const activeComboSubFilter = comboSubFilters[tipKey] ?? 'ALL';
              const isFavLeague = isLeagueFavorited(fixture.league, fixture.leagueName, favorites);

              return (
                <FeaturedTipItem
                  key={tipKey}
                  tipItem={tipItem}
                  tipKey={tipKey}
                  isExpanded={isExpanded}
                  comboSubFilter={activeComboSubFilter}
                  comboOptions={comboOptions}
                  isLoadingCombos={isLoadingCombos}
                  selectedMarketKey={resolvedMarketByFixture.get(fixture.id)}
                  isFavLeague={isFavLeague}
                  onToggleAccordion={toggleTipAccordion}
                  onChangeComboSubFilter={handleChangeComboSubFilter}
                  onSelectDetail={onSelectDetail}
                  onAddSelection={onAddSelection}
                />
              );
            })
          )}
        </div>
      </Card>
    </div>
  );
});
