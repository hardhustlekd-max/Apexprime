import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Fixture,
  LeaguePerformanceRankingsResponse,
  LeagueRuleProfile,
  LeagueRuleTier,
  MarketOption,
  ScrapedMarketOdds,
} from '../core/types.js';
import { ClientCache } from '../core/clientCache.js';
import { EngineService } from '../services/engineService.js';
import { usePersistedState } from '../core/workspacePersistence.js';
import {
  CheckCircle2,
  XCircle,
  BarChart3,
  ShieldCheck,
  Target,
  Layers,
  FileSpreadsheet,
  Clock,
  X,
  AlertTriangle,
  Calendar,
  Percent,
  Filter,
  Search,
  MinusCircle,
  Trophy,
  ChevronDown,
  RefreshCw,
  Download,
  FileJson,
  Database,
  Ban,
  Trash2,
} from 'lucide-react';
import {
  normalizeDateStr,
  normalizeTimeStr,
  getHistoryDateFilterOptions,
  matchesDateFilter,
} from '../core/dateUtils.js';
import {
  EvaluatedMarketDetail,
  HistoryMarketCategory,
  HISTORY_MARKET_CATEGORIES,
  MarketOutcomeState,
  SPECIFIC_MARKET_OPTIONS_BY_CATEGORY,
  TRIVIAL_EXTREME_LINES,
  evaluateFixtureForMarketFilter,
  evaluateMarketOutcome,
  getGenericMarketLabel,
  getHistoryMarketCategory,
  isDisallowedMarketKey,
  normalizeMarketKey,
  resolveMelbetMarketOdds,
} from '../core/marketEvaluator.js';
import {
  isFavoriteLeagueMatch,
  isLeagueFavorited,
  toggleFavoriteLeague,
  useFavoriteLeagues,
} from '../core/favoriteLeagues.js';
import {
  rankTopWinningLeagues,
  matchesMostLosingLeagueRefs,
  matchesTopWinningLeagueRefs,
  MostLosingLeagueRef,
  TopWinningLeagueRef,
} from '../core/topWinningLeagues.js';
import {
  TIER_RULE_PRIORS,
  formatLeagueRuleBadge,
  toLeagueRuleContext,
} from '../core/leagueRules.js';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  FavoriteStarButton,
  Input,
  LoadingState,
  PaginationBar,
  SectionHeader,
  SegmentedTabs,
  Select,
  StatTile,
  TeamName,
} from './ui/index.js';
import { FeaturedTipsEvaluationSection } from './FeaturedTipsEvaluationSection.js';
import { ValueBetsEvaluationSection } from './ValueBetsEvaluationSection.js';
import { MarketProbabilityCalibrationSection } from './MarketProbabilityCalibrationSection.js';

interface PredictionHistoryViewProps {
  isProcessingActive?: boolean;
  onTriggerFullSync?: () => void;
  onSelectDetail?: (fixture: Fixture) => void;
  refreshKey?: number;
  reopenEpoch?: number;
  onShowToast?: (message: string, type?: 'success' | 'info' | 'danger') => void;
  isLoadDataEnabled?: boolean;
  isLoadDataBlocked?: boolean;
  onLeaguePerformanceUpdated?: () => void;
}

interface EvaluatedImportItem {
  fixtureId: string;
  league: string;
  leagueName: string;
  matchDate: string;
  kickOffTime: string;
  homeTeam: string;
  awayTeam: string;
  status: string;
  homeScore: number | null;
  awayScore: number | null;
  homeXG?: number | null;
  awayXG?: number | null;
  homeWinProb: number;
  drawProb: number;
  awayWinProb: number;
  over15Prob?: number | null;
  over25Prob?: number | null;
  over35Prob?: number | null;
  bttsProb?: number | null;
  tipKey: string;
  tipName: string;
  tipProb: number;
  marketOdds?: ScrapedMarketOdds;
  markets?: MarketOption[];
  actualOutcome: 'HOME_WIN' | 'DRAW' | 'AWAY_WIN' | null;
  isCorrect: boolean | null;
  evaluationState: 'WON' | 'LOST' | 'VOID' | 'PENDING';
}

interface ImportedEvaluationData {
  fileName: string;
  summary: {
    totalImported: number;
    evaluatedCount: number;
    pendingCount: number;
    wonCount: number;
    lostCount: number;
    voidCount?: number;
    accuracy: number;
    homePicksCount: number;
    drawPicksCount: number;
    awayPicksCount: number;
  };
  evaluated: EvaluatedImportItem[];
}

export type EvaluationOutcomeFilter = 'ALL' | 'WON' | 'LOST' | 'VOID' | 'PENDING';
export type HistorySortMode = 'DATE_DESC' | 'PROB_DESC' | 'PROB_ASC';

interface EvaluatedRowModel {
  rowKey: string;
  fixtureId: string;
  fixture?: Fixture;
  homeTeam: string;
  awayTeam: string;
  leagueKey: string;
  leagueCode?: string;
  leagueLabel: string;
  matchDate: string;
  kickOffTime: string;
  status: string;
  homeScore: number | null;
  awayScore: number | null;
  homeXG?: number | null;
  awayXG?: number | null;
  pickKey: string;
  predictedLabel: string;
  pickCategory: Exclude<HistoryMarketCategory, 'ALL'>;
  topProb: number;
  melbetOdds?: number;
  outcomeState: 'WON' | 'LOST' | 'VOID' | 'PENDING';
  allEvaluatedMarkets: EvaluatedMarketDetail[];
  hasPendingScore: boolean;
}

const CATEGORY_LABEL_MAP: Record<HistoryMarketCategory, string> = Object.fromEntries(
  HISTORY_MARKET_CATEGORIES.map((c) => [c.id, c.label])
) as Record<HistoryMarketCategory, string>;

const COMPACT_CATEGORY_LABELS: Record<HistoryMarketCategory, string> = {
  ALL: 'All',
  COMBOS: 'Combos',
  '1X2': '1X2',
  OVER_UNDER: 'Over / Under',
  DOUBLE_CHANCE: 'DC / DNB',
  BTTS: 'BTTS',
  TEAM_GOALS: 'Team',
  SPECIALS: 'Specials',
};

export const PROB_RANGE_OPTIONS = [
  { value: 'ALL', label: 'All Probabilities' },
  { value: '75_PLUS', label: '≥ 75% High Confidence' },
  { value: '65_75', label: '65% – 75% Moderate-High' },
  { value: '55_65', label: '55% – 65% Balanced' },
  { value: 'UNDER_55', label: '< 55% Low / Toss-up' },
];

export function matchesProbabilityRange(prob: number, range: string): boolean {
  if (range === 'ALL') return true;
  const normalized = prob > 1.0 ? prob / 100 : prob;
  if (range === '75_PLUS') return normalized >= 0.75;
  if (range === '65_75') return normalized >= 0.65 && normalized < 0.75;
  if (range === '55_65') return normalized >= 0.55 && normalized < 0.65;
  if (range === 'UNDER_55') return normalized < 0.55;
  return true;
}

function buildSyntheticFixtureFromImport(item: EvaluatedImportItem): Fixture {
  const hw = Number(item.homeWinProb ?? 0);
  const dr = Number(item.drawProb ?? 0);
  const aw = Number(item.awayWinProb ?? 0);
  const hasScore =
    item.homeScore !== null &&
    item.homeScore !== undefined &&
    item.awayScore !== null &&
    item.awayScore !== undefined;

  const hasAnyPredictionProb =
    hw > 0 ||
    dr > 0 ||
    aw > 0 ||
    (item.over15Prob !== null && item.over15Prob !== undefined) ||
    (item.over25Prob !== null && item.over25Prob !== undefined) ||
    (item.bttsProb !== null && item.bttsProb !== undefined);

  const cleanImportedMarkets = Array.isArray(item.markets)
    ? item.markets.filter((m) => !isDisallowedMarketKey(m.key))
    : undefined;

  return {
    id: item.fixtureId,
    providerId: item.fixtureId,
    league: item.league,
    leagueName: item.leagueName || item.league,
    matchDate: item.matchDate,
    kickOffTime: item.kickOffTime,
    homeTeam: item.homeTeam,
    awayTeam: item.awayTeam,
    status: hasScore ? 'FINISHED' : ((String(item.status || 'SCHEDULED').toUpperCase() as Fixture['status']) || 'SCHEDULED'),
    score: hasScore
      ? { home: Number(item.homeScore), away: Number(item.awayScore) }
      : undefined,
    marketOdds: item.marketOdds?.provider === 'MELBET' ? item.marketOdds : undefined,
    markets: cleanImportedMarkets,
    prediction: hasAnyPredictionProb
      ? {
          homeXG: Number(item.homeXG ?? 1.25),
          awayXG: Number(item.awayXG ?? 1.05),
          homeWinProb: hw,
          drawProb: dr,
          awayWinProb: aw,
          over15Prob: Number(item.over15Prob ?? 0),
          over25Prob: Number(item.over25Prob ?? 0),
          over35Prob: Number(item.over35Prob ?? 0),
          bttsProb: Number(item.bttsProb ?? 0),
          topCorrectScores: [],
          homeAttackStrength: 1,
          homeDefenseStrength: 1,
          awayAttackStrength: 1,
          awayDefenseStrength: 1,
          homeFormMultiplier: 1,
          awayFormMultiplier: 1,
          probabilityMatrix: [],
        }
      : undefined,
  };
}

function evaluateImportItemForFilter(
  item: EvaluatedImportItem,
  idx: number,
  category: HistoryMarketCategory,
  specificMarketKey: string
): EvaluatedRowModel | null {
  const hasScore =
    item.homeScore !== null &&
    item.homeScore !== undefined &&
    item.awayScore !== null &&
    item.awayScore !== undefined;
  const hG = hasScore ? Number(item.homeScore) : 0;
  const aG = hasScore ? Number(item.awayScore) : 0;

  const syntheticFixture = buildSyntheticFixtureFromImport(item);
  const marketEval = evaluateFixtureForMarketFilter(
    syntheticFixture,
    category,
    specificMarketKey
  );

  // Use imported pick as baseline when category is ALL & AUTO and item carried an explicit pick
  const normalizedImportedTip = normalizeMarketKey(item.tipKey);
  const importedTipCategory = getHistoryMarketCategory(normalizedImportedTip);

  let pickKey = marketEval.pickKey;
  let predictedLabel = marketEval.predictedLabel;
  let pickCategory = marketEval.pickCategory;
  let topProb = marketEval.topProb;
  let melbetOdds = marketEval.melbetOdds;
  let outcomeState: 'WON' | 'LOST' | 'VOID' | 'PENDING' = 'PENDING';
  let allEvaluatedMarkets = marketEval.allEvaluatedMarkets;

  if (allEvaluatedMarkets.length === 0 && normalizedImportedTip) {
    const importedOutcome: MarketOutcomeState | 'PENDING' = hasScore
      ? evaluateMarketOutcome(normalizedImportedTip, hG, aG)
      : 'PENDING';
    const importedOdd = resolveMelbetMarketOdds(syntheticFixture, normalizedImportedTip);
    const fallbackMarket: EvaluatedMarketDetail = {
      key: normalizedImportedTip,
      name:
        item.tipName ||
        getGenericMarketLabel(normalizedImportedTip, item.homeTeam, item.awayTeam),
      category: importedTipCategory,
      probability: Number(item.tipProb ?? 0),
      ...(importedOdd !== undefined ? { marketOdds: importedOdd } : {}),
      outcome: importedOutcome,
      isCorrect: importedOutcome === 'WON',
    };
    allEvaluatedMarkets = [fallbackMarket];

    if (specificMarketKey !== 'AUTO') {
      if (normalizeMarketKey(specificMarketKey) !== normalizedImportedTip) {
        return null;
      }
    } else if (category !== 'ALL' && importedTipCategory !== category) {
      return null;
    }

    pickKey = normalizedImportedTip;
    predictedLabel = fallbackMarket.name;
    pickCategory = importedTipCategory;
    topProb = fallbackMarket.probability;
    melbetOdds = importedOdd;
    outcomeState = importedOutcome;
  } else if (category === 'ALL' && specificMarketKey === 'AUTO' && normalizedImportedTip) {
    // Respect explicit imported pick when viewing All Markets / Best Pick, while keeping allEvaluatedMarkets populated
    const matchedInMarkets = allEvaluatedMarkets.find((m) => m.key === normalizedImportedTip);
    const importedOutcome: MarketOutcomeState | 'PENDING' = hasScore
      ? evaluateMarketOutcome(normalizedImportedTip, hG, aG)
      : 'PENDING';
    pickKey = normalizedImportedTip;
    predictedLabel =
      item.tipName ||
      matchedInMarkets?.name ||
      getGenericMarketLabel(normalizedImportedTip, item.homeTeam, item.awayTeam);
    pickCategory = importedTipCategory;
    topProb = Number(item.tipProb || matchedInMarkets?.probability || marketEval.topProb || 0);
    melbetOdds = matchedInMarkets?.marketOdds ?? resolveMelbetMarketOdds(syntheticFixture, normalizedImportedTip);
    outcomeState = importedOutcome;
  } else {
    if (!marketEval.hasMatch) {
      return null;
    }
    outcomeState = hasScore ? marketEval.outcome : 'PENDING';
  }

  const rawLeagueLabel = String(item.leagueName || item.league || 'Unknown League').trim();
  const leagueKey = rawLeagueLabel.toLowerCase();

  return {
    rowKey: `${item.fixtureId}_${idx}`,
    fixtureId: item.fixtureId,
    homeTeam: item.homeTeam,
    awayTeam: item.awayTeam,
    leagueKey,
    leagueCode: item.league,
    leagueLabel: rawLeagueLabel,
    matchDate: item.matchDate,
    kickOffTime: item.kickOffTime || 'TBD',
    status: item.status,
    homeScore: hasScore ? hG : null,
    awayScore: hasScore ? aG : null,
    homeXG: item.homeXG,
    awayXG: item.awayXG,
    pickKey,
    predictedLabel,
    pickCategory,
    topProb,
    ...(melbetOdds !== undefined ? { melbetOdds } : {}),
    outcomeState,
    allEvaluatedMarkets,
    hasPendingScore: !hasScore,
  };
}

interface HistoryMatchRowProps {
  row: EvaluatedRowModel;
  activeMarketCategory: HistoryMarketCategory;
  isExpanded: boolean;
  onToggleExpand: (rowKey: string) => void;
  onSelectFixtureDetail?: (fixture: Fixture) => void;
  isFavoriteLeague: boolean;
  onToggleFavoriteLeague: (leagueCode: string, leagueLabel: string) => void;
}

const HistoryMatchRow: React.FC<HistoryMatchRowProps> = React.memo(({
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
              />{' '}
              <span className="text-theme-sub font-normal">vs</span>{' '}
              <TeamName
                name={row.awayTeam}
                badge={row.fixture.awayBadge}
                leagueCode={row.fixture.league}
                leagueName={row.leagueLabel}
                fixtureId={row.fixture.id}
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

function parseCalibrationTelemetry(calib: any): {
  rules: LeagueRuleProfile[];
  impact: {
    baselineTipHitRate: number;
    ruleTipHitRate: number;
    tipHitDeltaPct: number;
    baselineActionableCount: number;
    ruleActionableCount: number;
    baselineActionableHitRate: number;
    ruleActionableHitRate: number;
    baselineOneX2LogLoss: number;
    ruleOneX2LogLoss: number;
    baselineEce: number;
    ruleEce: number;
  } | null;
  telemetry: {
    settledCount: number;
    overallHitRate: number;
    gatedActionableHitRate: number;
    gatedActionableCount: number;
    wfEce?: number;
    wfTipHit?: number;
    clvSampleCount?: number;
    avgHomeClvPct?: number;
    beatClosingLineRate?: number;
    tipWithOddsCount?: number;
    tipFlatRoiPct?: number;
    bestValueCount?: number;
    bestValueFlatRoiPct?: number;
  } | null;
} {
  if (!calib) return { rules: [], impact: null, telemetry: null };
  const audit = calib.settledAudit;
  const wf = calib.latestWalkForward?.summary;
  const rules = Array.isArray(calib.leagueRules) ? calib.leagueRules : [];
  const impact = wf?.leagueRulesImpact || null;
  let telemetry = null;
  if (audit || wf) {
    const vClv = audit?.valueAndClv;
    telemetry = {
      settledCount: audit?.totalSettled ?? audit?.settledCount ?? 0,
      overallHitRate: audit?.tipPerformance?.overallHitRate ?? audit?.overallHitRate ?? 0,
      gatedActionableHitRate:
        audit?.tipPerformance?.gatedTipPerformance?.actionableHitRate ??
        audit?.gatedActionableHitRate ??
        0,
      gatedActionableCount:
        audit?.tipPerformance?.gatedTipPerformance?.actionableCount ??
        audit?.gatedActionableCount ??
        0,
      wfEce: wf?.oneX2?.ece,
      wfTipHit: wf?.tipPerformance?.overallHitRate ?? wf?.tipMarket?.hitRate,
      clvSampleCount: vClv?.clvSampleCount,
      avgHomeClvPct: vClv?.avgHomeClvPct,
      beatClosingLineRate: vClv?.beatClosingLineRate,
      tipWithOddsCount: vClv?.tipWithOddsCount,
      tipFlatRoiPct: vClv?.tipFlatRoiPct,
      bestValueCount: vClv?.bestValueCount,
      bestValueFlatRoiPct: vClv?.bestValueFlatRoiPct,
    };
  }
  return { rules, impact, telemetry };
}

export const PredictionHistoryView: React.FC<PredictionHistoryViewProps> = React.memo(({
  isProcessingActive = false,
  onTriggerFullSync,
  onSelectDetail,
  refreshKey = 0,
  reopenEpoch = 0,
  onShowToast,
  isLoadDataEnabled = true,
  isLoadDataBlocked = false,
  onLeaguePerformanceUpdated,
}) => {
  const initialHistorySnapRef = useRef<ReturnType<typeof EngineService.getCachedHistoricalEvaluationSnapshotSync> | undefined>(
    undefined
  );
  if (initialHistorySnapRef.current === undefined) {
    initialHistorySnapRef.current = EngineService.getCachedHistoricalEvaluationSnapshotSync('ALL', 0);
  }
  const initialHistorySnap = initialHistorySnapRef.current;

  const initialEvaluated = useMemo(() => {
    if (!initialHistorySnap?.matches) return [];
    return initialHistorySnap.matches.filter(
      (f) =>
        f.prediction !== undefined &&
        f.status === 'FINISHED' &&
        f.score?.home !== undefined &&
        f.score?.away !== undefined
    );
  }, [initialHistorySnap]);

  const [history, setHistory] = useState<Fixture[]>(() => initialEvaluated);
  const historyCountRef = useRef<number>(history.length);
  historyCountRef.current = history.length;
  const [summary, setSummary] = useState<{
    upcomingFixturesInDb: number;
    totalPredictions: number;
    upcomingPredictions: number;
    livePredictions: number;
    completedWithScore: number;
    completedAwaitingScore: number;
  } | null>(() => initialHistorySnap?.summary || null);
  const [isLoading, setIsLoading] = useState<boolean>(
    () => Boolean(isLoadDataEnabled && initialEvaluated.length === 0)
  );
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [isSyncingHistory, setIsSyncingHistory] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Redesigned Top Filter States (All Markets + Combos + League + Search + Date + Prob + Outcome + Sort)
  const [marketCategory, setMarketCategory] = usePersistedState<HistoryMarketCategory>(
    'history.marketCategory',
    'ALL'
  );
  const [specificMarket, setSpecificMarket] = usePersistedState<string>('history.specificMarket', 'AUTO');
  const [selectedLeague, setSelectedLeague] = usePersistedState<string>('history.selectedLeague', 'ALL');
  const favorites = useFavoriteLeagues();
  const [searchQuery, setSearchQuery] = usePersistedState<string>('history.searchQuery', '');
  const [dateFilter, setDateFilter] = usePersistedState<string>('history.dateFilter', 'ALL');
  const [probFilter, setProbFilter] = usePersistedState<string>('history.probFilter', 'ALL');
  const [outcomeFilter, setOutcomeFilter] = usePersistedState<EvaluationOutcomeFilter>(
    'history.outcomeFilter',
    'ALL'
  );
  const [sortMode, setSortMode] = usePersistedState<HistorySortMode>('history.sortMode', 'DATE_DESC');
  const [isFiltersExpanded, setIsFiltersExpanded] = usePersistedState<boolean>(
    'history.isFiltersExpanded',
    false
  );

  // Bottom Pagination & Expanded Match Audit States
  const [currentPage, setCurrentPage] = usePersistedState<number>('history.currentPage', 1);
  const [pageSize, setPageSize] = usePersistedState<number>('history.pageSize', 25);
  const [expandedRowKeys, setExpandedRowKeys] = usePersistedState<Record<string, boolean>>(
    'history.expandedRowKeys',
    {}
  );

  // Import & Evaluation States
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isImporting, setIsImporting] = useState<boolean>(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importedEvaluation, setImportedEvaluation] = useState<ImportedEvaluationData | null>(
    () => ClientCache.getCachedImportedEvaluationSync<ImportedEvaluationData>()?.data || null
  );
  const [evalSection, setEvalSection] = usePersistedState<
    'ALL_MATCHES' | 'MARKET_CALIBRATION' | 'FEATURED_TIPS' | 'VALUE_BETS'
  >(
    'history.evalSection',
    'ALL_MATCHES'
  );

  // Export Menu States
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const [isExportMenuOpen, setIsExportMenuOpen] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportScope, setExportScope] = usePersistedState<'filtered' | 'all'>('history.exportScope', 'filtered');

  const initialCalib = EngineService.getCachedCalibrationStatsSnapshotSync();
  const initialCalibParsed = useMemo(
    () => parseCalibrationTelemetry(initialCalib?.calibration),
    [initialCalib]
  );
  const [calibrationTelemetry, setCalibrationTelemetry] = useState<{
    settledCount: number;
    overallHitRate: number;
    gatedActionableHitRate: number;
    gatedActionableCount: number;
    wfEce?: number;
    wfTipHit?: number;
    clvSampleCount?: number;
    avgHomeClvPct?: number;
    beatClosingLineRate?: number;
    tipWithOddsCount?: number;
    tipFlatRoiPct?: number;
    bestValueCount?: number;
    bestValueFlatRoiPct?: number;
  } | null>(() => initialCalibParsed.telemetry);
  const [leagueRules, setLeagueRules] = useState<LeagueRuleProfile[]>(() => initialCalibParsed.rules);
  const [leagueRulesImpact, setLeagueRulesImpact] = useState<{
    baselineTipHitRate: number;
    ruleTipHitRate: number;
    tipHitDeltaPct: number;
    baselineActionableCount: number;
    ruleActionableCount: number;
    baselineActionableHitRate: number;
    ruleActionableHitRate: number;
    baselineOneX2LogLoss: number;
    ruleOneX2LogLoss: number;
    baselineEce: number;
    ruleEce: number;
  } | null>(() => initialCalibParsed.impact);

  const [showLeagueRulesPanel, setShowLeagueRulesPanel] = usePersistedState<boolean>(
    'history.showLeagueRulesPanel',
    false
  );
  const [leagueRuleSearch, setLeagueRuleSearch] = usePersistedState<string>('history.leagueRuleSearch', '');
  const [leagueRuleTierFilter, setLeagueRuleTierFilter] = usePersistedState<'ALL' | LeagueRuleTier>(
    'history.leagueRuleTierFilter',
    'ALL'
  );
  const [leagueRuleSortBy, setLeagueRuleSortBy] = usePersistedState<
    'SAMPLES_DESC' | 'HIT_DESC' | 'PENALTY_DESC' | 'GOAL_SCALE_ASC' | 'LEAGUE_ASC'
  >('history.leagueRuleSortBy', 'SAMPLES_DESC');
  const [isRecomputingRules, setIsRecomputingRules] = useState<boolean>(false);
  const [showAllLeagueRules, setShowAllLeagueRules] = useState<boolean>(false);
  const [persistedRankings, setPersistedRankings] =
    useState<LeaguePerformanceRankingsResponse | null>(
      () => EngineService.getCachedLeaguePerformanceRankingsSnapshotSync()
    );
  const [showWinLossPanel, setShowWinLossPanel] = usePersistedState<boolean>(
    'history.showWinLossPanel',
    false
  );
  const [winLossPanelTab, setWinLossPanelTab] = usePersistedState<
    'TOP_WINNING' | 'MOST_LOSING' | 'ALL'
  >('history.winLossPanelTab', 'TOP_WINNING');
  const [winLossPanelSearch, setWinLossPanelSearch] = usePersistedState<string>(
    'history.winLossPanelSearch',
    ''
  );
  const [isRecomputingWinLoss, setIsRecomputingWinLoss] = useState<boolean>(false);
  const [isClearingImportedWinLoss, setIsClearingImportedWinLoss] = useState<boolean>(false);
  const [showAllPersistedRankings, setShowAllPersistedRankings] = useState<boolean>(false);
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const deferredLeagueRuleSearch = useDeferredValue(leagueRuleSearch);
  const deferredWinLossSearch = useDeferredValue(winLossPanelSearch);

  const lastHistorySyncKeyRef = useRef<string>('');
  const prevHistoryRefreshKeyRef = useRef<number>(refreshKey);
  const historyFetchSeqRef = useRef<number>(0);

  // Restore any persisted full imported JSON evaluation from local cache on mount
  useEffect(() => {
    let cancelled = false;
    ClientCache.getCachedImportedEvaluation<ImportedEvaluationData>()
      .then((entry) => {
        if (!cancelled && entry?.data?.evaluated && entry?.data?.summary) {
          setImportedEvaluation(entry.data);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const fetchHistory = async (showRefreshing = false) => {
    const reqSeq = ++historyFetchSeqRef.current;
    if (isLoadDataBlocked) {
      setHistory([]);
      setSummary(null);
      setLoadError(null);
      setIsLoading(false);
      setIsRefreshing(false);
      return;
    }
    if (!isLoadDataEnabled) {
      setLoadError(null);
      setIsLoading(false);
      setIsRefreshing(false);
      return;
    }
    setLoadError(null);
    if (showRefreshing) {
      setIsRefreshing(true);
    } else if (historyCountRef.current === 0) {
      setIsLoading(true);
    }
    try {
      // Query Server SQLite first (EngineService falls back to IndexedDB automatically if server fails)
      const { matches, summary: evalSummary, sqliteBlocked, error } = await EngineService.getHistoricalEvaluation(
        'ALL',
        0,
        showRefreshing
      );
      if (reqSeq !== historyFetchSeqRef.current) return;
      if (sqliteBlocked) {
        setHistory([]);
        setSummary(null);
        setLoadError(null);
        return;
      }
      if (error) {
        setLoadError(error);
        if (historyCountRef.current > 0 && (!matches || matches.length === 0)) {
          onShowToast?.(error, 'danger');
          return;
        }
      }
      setSummary(evalSummary);

      const evaluatedOnly = (matches || []).filter(
        (f) =>
          f.prediction !== undefined &&
          f.status === 'FINISHED' &&
          f.score?.home !== undefined &&
          f.score?.away !== undefined
      );

      setHistory(evaluatedOnly);
      if (showRefreshing) {
        void EngineService.getLeaguePerformanceRankings(true)
          .then((perfRes) => {
            if (perfRes?.success) {
              setPersistedRankings(perfRes);
            }
          })
          .catch(() => {});
        void EngineService.getLeaguesCatalog(true).catch(() => {});
        onLeaguePerformanceUpdated?.();
      }
    } catch (err: any) {
      if (reqSeq === historyFetchSeqRef.current) {
        setLoadError(err?.message || 'Failed to load historical predictions.');
      }
      console.error('Error fetching historical predictions:', err);
    } finally {
      if (reqSeq === historyFetchSeqRef.current) {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    }
  };

  useEffect(() => {
    if (isLoadDataBlocked) {
      historyFetchSeqRef.current += 1;
      lastHistorySyncKeyRef.current = '';
      setHistory([]);
      setSummary(null);
      setLoadError(null);
      setIsLoading(false);
      setIsRefreshing(false);
      return;
    }
    if (!isLoadDataEnabled) {
      historyFetchSeqRef.current += 1;
      lastHistorySyncKeyRef.current = '';
      setLoadError(null);
      setIsLoading(false);
      setIsRefreshing(false);
      return;
    }
    const syncKey = `${reopenEpoch}:${refreshKey}`;
    if (lastHistorySyncKeyRef.current === syncKey) {
      return;
    }
    const isRefreshBump = refreshKey !== prevHistoryRefreshKeyRef.current && refreshKey > 0;
    prevHistoryRefreshKeyRef.current = refreshKey;
    lastHistorySyncKeyRef.current = syncKey;
    void fetchHistory(isRefreshBump);
  }, [isLoadDataEnabled, isLoadDataBlocked, refreshKey, reopenEpoch]);

  useEffect(() => {
    if (isLoadDataBlocked) {
      setCalibrationTelemetry(null);
      setLeagueRules([]);
      setLeagueRulesImpact(null);
      return;
    }
    if (!isLoadDataEnabled) {
      return;
    }
    let cancelled = false;
    if (importedEvaluation) return;
    EngineService.getCalibrationStats()
      .then((res) => {
        if (cancelled || !res.success || !res.calibration) return;
        const parsed = parseCalibrationTelemetry(res.calibration);
        if (parsed.rules.length > 0) {
          setLeagueRules(parsed.rules);
        }
        setLeagueRulesImpact(parsed.impact);
        if (parsed.telemetry) {
          setCalibrationTelemetry(parsed.telemetry);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isLoadDataEnabled, isLoadDataBlocked, refreshKey, importedEvaluation]);

  useEffect(() => {
    if (isLoadDataBlocked) {
      setPersistedRankings(null);
      return;
    }
    if (!isLoadDataEnabled) {
      return;
    }
    let cancelled = false;
    EngineService.getLeaguePerformanceRankings(false)
      .then((res) => {
        if (!cancelled && res.success) {
          setPersistedRankings(res);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isLoadDataEnabled, isLoadDataBlocked, refreshKey, reopenEpoch]);

  const filteredLeagueRules = useMemo(() => {
    const q = deferredLeagueRuleSearch.trim().toLowerCase();
    const list = leagueRules.filter((r) => {
      if (leagueRuleTierFilter !== 'ALL' && r.tier !== leagueRuleTierFilter) return false;
      if (q) {
        const hay = `${r.league_name} ${r.league_id} ${r.tier_label}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return list.slice().sort((a, b) => {
      switch (leagueRuleSortBy) {
        case 'HIT_DESC': {
          const ah = a.historical_hit_rate ?? -1;
          const bh = b.historical_hit_rate ?? -1;
          return bh - ah || b.settled_predictions_count - a.settled_predictions_count || b.sample_size - a.sample_size;
        }
        case 'PENALTY_DESC':
          return b.straight_1x2_min_prob - a.straight_1x2_min_prob || b.one_x2_penalty - a.one_x2_penalty;
        case 'GOAL_SCALE_ASC':
          return a.goal_scale - b.goal_scale || b.sample_size - a.sample_size;
        case 'LEAGUE_ASC':
          return a.league_name.localeCompare(b.league_name);
        case 'SAMPLES_DESC':
        default:
          return b.sample_size - a.sample_size || b.settled_predictions_count - a.settled_predictions_count || a.league_name.localeCompare(b.league_name);
      }
    });
  }, [leagueRules, deferredLeagueRuleSearch, leagueRuleTierFilter, leagueRuleSortBy]);

  const handleRecomputeLeagueRules = async () => {
    if (!isLoadDataEnabled) {
      onShowToast?.('Turn on Load Data to recompute league rules from SQLite', 'info');
      return;
    }
    if (isRecomputingRules) return;
    setIsRecomputingRules(true);
    try {
      const res = await EngineService.recomputeLeagueRules();
      if (res.success && Array.isArray(res.leagueRules)) {
        setLeagueRules(res.leagueRules);
        onShowToast?.(`Recalculated ${res.leagueRules.length} league learning rules`, 'success');
      } else if (res.sqliteBlocked) {
        onShowToast?.('Turn on Load Data to recompute league rules from SQLite', 'info');
      } else {
        onShowToast?.('Could not recompute league rules', 'danger');
      }
    } finally {
      setIsRecomputingRules(false);
    }
  };

  const handleRecomputeWinLossRankings = async () => {
    if (!isLoadDataEnabled) {
      onShowToast?.('Turn on Load Data to recompute Top Winning / Most Losing rankings', 'info');
      return;
    }
    if (isRecomputingWinLoss) return;
    setIsRecomputingWinLoss(true);
    try {
      const res = await EngineService.recomputeLeaguePerformanceRankings();
      if (res.success && !res.sqliteBlocked) {
        setPersistedRankings(res);
        void EngineService.getLeaguesCatalog(true).catch(() => {});
        onLeaguePerformanceUpdated?.();
        onShowToast?.(
          `Updated league rankings: ${res.topWinningCount} Top Winning, ${res.mostLosingCount} Most Losing`,
          'success'
        );
      } else if (res.sqliteBlocked) {
        onShowToast?.('Turn on Load Data to recompute rankings from SQLite', 'info');
      } else {
        onShowToast?.('Could not recompute Win/Loss league rankings', 'danger');
      }
    } finally {
      setIsRecomputingWinLoss(false);
    }
  };

  const handleClearImportedWinLossOutcomes = async () => {
    if (!isLoadDataEnabled) {
      onShowToast?.('Turn on Load Data to clear imported league outcomes', 'info');
      return;
    }
    if (isClearingImportedWinLoss) return;
    setIsClearingImportedWinLoss(true);
    try {
      const res = await EngineService.clearImportedLeagueOutcomes();
      if (res.success && !res.sqliteBlocked) {
        setPersistedRankings(res);
        void EngineService.getLeaguesCatalog(true).catch(() => {});
        onLeaguePerformanceUpdated?.();
        onShowToast?.(
          `Cleared imported outcomes; ${res.topWinningCount} Top Winning, ${res.mostLosingCount} Most Losing from DB`,
          'success'
        );
      } else if (res.sqliteBlocked) {
        onShowToast?.('Turn on Load Data to modify persisted league rankings', 'info');
      } else {
        onShowToast?.('Could not clear imported league outcomes', 'danger');
      }
    } finally {
      setIsClearingImportedWinLoss(false);
    }
  };

  const filteredPersistedRankings = useMemo(() => {
    const base = persistedRankings?.rankings ?? [];
    const q = deferredWinLossSearch.trim().toLowerCase();
    const scoped = base.filter((row) => {
      if (winLossPanelTab === 'TOP_WINNING' && !row.isTopWinning) return false;
      if (winLossPanelTab === 'MOST_LOSING' && !row.isMostLosing) return false;
      if (q) {
        const hay = `${row.leagueName} ${row.leagueCode} ${row.country ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return scoped.slice().sort((a, b) => {
      if (winLossPanelTab === 'TOP_WINNING') {
        return (a.topWinningRank ?? 999) - (b.topWinningRank ?? 999);
      }
      if (winLossPanelTab === 'MOST_LOSING') {
        return (a.mostLosingRank ?? 999) - (b.mostLosingRank ?? 999);
      }
      if (a.isTopWinning !== b.isTopWinning) return a.isTopWinning ? -1 : 1;
      if (a.isTopWinning && b.isTopWinning) {
        return (a.topWinningRank ?? 999) - (b.topWinningRank ?? 999);
      }
      if (a.isMostLosing !== b.isMostLosing) return a.isMostLosing ? -1 : 1;
      if (a.isMostLosing && b.isMostLosing) {
        return (a.mostLosingRank ?? 999) - (b.mostLosingRank ?? 999);
      }
      if (b.settledCount !== a.settledCount) return b.settledCount - a.settledCount;
      return b.winRate - a.winRate;
    });
  }, [persistedRankings, winLossPanelTab, deferredWinLossSearch]);

  // Reset pagination to page 1 only when user actively changes filters/sort/mode (preserve restored page on mount)
  const hasMountedHistoryFilterRef = useRef<boolean>(false);
  useEffect(() => {
    if (!hasMountedHistoryFilterRef.current) {
      hasMountedHistoryFilterRef.current = true;
      return;
    }
    setCurrentPage(1);
  }, [
    marketCategory,
    specificMarket,
    selectedLeague,
    searchQuery,
    dateFilter,
    probFilter,
    outcomeFilter,
    sortMode,
    importedEvaluation,
    pageSize,
    setCurrentPage,
  ]);

  const handleSyncHistoryScraper = async () => {
    if (!isLoadDataEnabled) {
      onShowToast?.('Turn on Load Data to sync historical league feeds.', 'info');
      return;
    }
    setIsSyncingHistory(true);
    onShowToast?.('Historical archive scraper running: fetching multi-year league feeds...', 'info');
    try {
      const res = await EngineService.syncHistoryOnly();
      if (res.success) {
        onShowToast?.(res.message || 'Historical database populated with fresh archive data.', 'success');
        await fetchHistory(true);
      } else {
        onShowToast?.(res.message || 'Historical scraper sync encountered an issue.', 'danger');
      }
    } catch (err) {
      console.error('Error syncing historical scraper:', err);
      onShowToast?.('Failed to execute historical archive scraper.', 'danger');
    } finally {
      setIsSyncingHistory(false);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsImporting(true);
    setImportError(null);

    try {
      const fileNameLower = file.name.toLowerCase();
      if (fileNameLower.endsWith('.csv')) {
        throw new Error('CSV files cannot be imported into Prediction History. Please export and import JSON prediction evaluation files.');
      }
      if (fileNameLower.endsWith('.db') || fileNameLower.endsWith('.sqlite')) {
        throw new Error('SQLite database files should be restored via Settings -> Database Storage, not Prediction History import.');
      }

      const text = await file.text();
      let parsed: any;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(
          'Selected file is not valid JSON. Please select a JSON file exported from the Prediction Engine.'
        );
      }

      const res = await EngineService.evaluateImportedPredictions(parsed);
      if (res.success && res.summary && res.evaluated) {
        const importPayload: ImportedEvaluationData = {
          fileName: file.name,
          summary: res.summary,
          evaluated: res.evaluated,
        };
        setImportedEvaluation(importPayload);
        await ClientCache.setCachedImportedEvaluation(importPayload);
        void EngineService.getLeaguePerformanceRankings(true)
          .then((perfRes) => {
            if (perfRes?.success) {
              setPersistedRankings(perfRes);
            }
          })
          .catch(() => {});
        void EngineService.getLeaguesCatalog(true).catch(() => {});
        onLeaguePerformanceUpdated?.();
        setOutcomeFilter('ALL');
        setCurrentPage(1);
        onShowToast?.(`Evaluated ${res.summary.totalImported} predictions from ${file.name}`, 'success');
      } else {
        setImportError(res.error || 'Failed to evaluate imported predictions.');
      }
    } catch (err: any) {
      console.error('Import evaluation error:', err);
      setImportError(err?.message || 'Error processing JSON file.');
    } finally {
      setIsImporting(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  useEffect(() => {
    if (!isExportMenuOpen) return;
    const handleOutsideClick = (event: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(event.target as Node)) {
        setIsExportMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsExportMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isExportMenuOpen]);

  const handleExportHistory = async (format: 'json' | 'csv' | 'sqlite') => {
    if (isExporting) return;
    const hasFilterSubset = filteredRows.length !== totalRawCount;
    const effectiveScope: 'filtered' | 'all' = hasFilterSubset ? exportScope : 'all';
    const targetCount = effectiveScope === 'filtered' ? filteredRows.length : totalRawCount;

    if (targetCount === 0) {
      onShowToast?.('No matches available in the selected export scope.', 'info');
      setIsExportMenuOpen(false);
      return;
    }

    setIsExportMenuOpen(false);
    setIsExporting(true);

    try {
      const filterSummary = {
        marketCategory,
        specificMarket,
        selectedLeague,
        searchQuery: searchQuery.trim() || undefined,
        dateFilter,
        probFilter,
        outcomeFilter,
        sortMode,
      };

      let res;
      if (importedEvaluation) {
        const importItemMap = new Map<string, EvaluatedImportItem>();
        importedEvaluation.evaluated.forEach((item, idx) => {
          importItemMap.set(`${item.fixtureId}_${idx}`, item);
        });

        const importedItemsToSend =
          effectiveScope === 'filtered'
            ? filteredRows
                .map((row) => {
                  const base = importItemMap.get(row.rowKey);
                  if (!base) return null;
                  return {
                    ...base,
                    pickKey: row.pickKey,
                    pickName: row.predictedLabel,
                    pickCategory: row.pickCategory,
                    pickProb: row.topProb,
                    outcomeState: row.outcomeState,
                  };
                })
                .filter((x): x is NonNullable<typeof x> => x !== null)
            : importedEvaluation.evaluated;

        res = await EngineService.exportHistoricalEvaluation({
          format,
          mode: 'imported',
          scope: effectiveScope,
          importedItems: importedItemsToSend,
          importedFileName: importedEvaluation.fileName,
          filterSummary,
        });
      } else {
        const selections =
          effectiveScope === 'filtered'
            ? filteredRows.map((row) => ({
                fixtureId: row.fixtureId,
                pickKey: row.pickKey,
                pickName: row.predictedLabel,
                pickCategory: row.pickCategory,
                pickProb: row.topProb,
                outcomeState: row.outcomeState,
              }))
            : undefined;

        res = await EngineService.exportHistoricalEvaluation({
          format,
          mode: 'database',
          scope: effectiveScope,
          selections,
          filterSummary,
        });
      }

      if (res.success) {
        const formatLabel = format === 'sqlite' ? 'SQLite DB' : format.toUpperCase();
        onShowToast?.(
          `Exported ${res.count ?? targetCount} matches to ${formatLabel} (${res.filename || formatLabel})`,
          'success'
        );
      } else if (res.sqliteBlocked) {
        onShowToast?.('Turn on Load Data to export full database prediction history.', 'info');
      } else {
        onShowToast?.(res.error || 'Failed to export prediction history.', 'danger');
      }
    } catch (err: any) {
      onShowToast?.(err?.message || 'Failed to export prediction history.', 'danger');
    } finally {
      setIsExporting(false);
    }
  };

  const resetAllFilters = () => {
    setMarketCategory('ALL');
    setSpecificMarket('AUTO');
    setSelectedLeague('ALL');
    setSearchQuery('');
    setDateFilter('ALL');
    setProbFilter('ALL');
    setOutcomeFilter('ALL');
    setSortMode('DATE_DESC');
    setCurrentPage(1);
  };

  const activeFilterCount = [
    marketCategory !== 'ALL',
    specificMarket !== 'AUTO',
    selectedLeague !== 'ALL',
    searchQuery.trim() !== '',
    dateFilter !== 'ALL',
    probFilter !== 'ALL',
    outcomeFilter !== 'ALL',
    sortMode !== 'DATE_DESC',
  ].filter(Boolean).length;

  const hasActiveFilters = activeFilterCount > 0;

  // Build available league options from active dataset (database or imported JSON), ranked with evaluation win stats
  const leagueOptions = useMemo(() => {
    const map = new Map<
      string,
      {
        value: string;
        label: string;
        code?: string;
        name: string;
        count: number;
        isFav: boolean;
        won: number;
        lost: number;
        voidCount: number;
      }
    >();
    const addEntry = (
      rawName?: string,
      rawCode?: string,
      outcome?: 'WON' | 'LOST' | 'VOID' | 'PENDING'
    ) => {
      const displayName = String(rawName || rawCode || 'Unknown League').trim();
      if (!displayName) return;
      const key = displayName.toLowerCase();
      let existing = map.get(key);
      if (existing) {
        existing.count += 1;
        if (!existing.code && rawCode) existing.code = rawCode;
      } else {
        existing = {
          value: key,
          label: displayName,
          code: rawCode,
          name: displayName,
          count: 1,
          isFav: isLeagueFavorited(rawCode, displayName, favorites),
          won: 0,
          lost: 0,
          voidCount: 0,
        };
        map.set(key, existing);
      }
      if (outcome === 'WON') existing.won += 1;
      else if (outcome === 'LOST') existing.lost += 1;
      else if (outcome === 'VOID') existing.voidCount += 1;
    };

    if (importedEvaluation) {
      importedEvaluation.evaluated.forEach((item, idx) => {
        const baseline = evaluateImportItemForFilter(item, idx, 'ALL', 'AUTO');
        addEntry(item.leagueName, item.league, baseline?.outcomeState);
      });
    } else {
      for (const f of history) {
        const baseline = evaluateFixtureForMarketFilter(f, 'ALL', 'AUTO');
        addEntry(f.leagueName, f.league, baseline.hasMatch ? baseline.outcome : undefined);
      }
    }

    const ranked = rankTopWinningLeagues(Array.from(map.values()), 15);
    return ranked.sort((a, b) => {
      if (a.isFav !== b.isFav) return a.isFav ? -1 : 1;
      if (b.count !== a.count) return b.count - a.count;
      return a.label.localeCompare(b.label);
    });
  }, [history, importedEvaluation, favorites]);

  const topWinningLeagues = useMemo(() => {
    return leagueOptions
      .filter((opt) => opt.isTopWinning)
      .slice()
      .sort((a, b) => (a.topWinningRank ?? 999) - (b.topWinningRank ?? 999));
  }, [leagueOptions]);

  const topWinningLeagueKeys = useMemo(
    () => new Set(topWinningLeagues.map((opt) => opt.value)),
    [topWinningLeagues]
  );

  const topWinningAggregate = useMemo(() => {
    let won = 0;
    let settled = 0;
    for (const opt of topWinningLeagues) {
      won += opt.won;
      settled += opt.settled;
    }
    const winRate = settled > 0 ? Number(((won / settled) * 100).toFixed(1)) : 0;
    return { won, settled, winRate };
  }, [topWinningLeagues]);

  const mostLosingLeagues = useMemo(() => {
    return leagueOptions
      .filter((opt) => opt.isMostLosing)
      .slice()
      .sort((a, b) => (a.mostLosingRank ?? 999) - (b.mostLosingRank ?? 999));
  }, [leagueOptions]);

  const mostLosingLeagueKeys = useMemo(
    () => new Set(mostLosingLeagues.map((opt) => opt.value)),
    [mostLosingLeagues]
  );

  const allMostLosingRefs = useMemo<Array<Pick<MostLosingLeagueRef, 'code' | 'name' | 'country'>>>(() => {
    const list: Array<Pick<MostLosingLeagueRef, 'code' | 'name' | 'country'>> = [];
    const seen = new Set<string>();

    for (const opt of mostLosingLeagues) {
      const key = `${opt.code || ''}|${opt.name || opt.label}`.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        list.push({
          code: opt.code,
          name: opt.name || opt.label,
          country: opt.country,
        });
      }
    }

    if (persistedRankings?.rankings) {
      for (const r of persistedRankings.rankings) {
        if (r.isMostLosing) {
          const key = `${r.leagueCode || ''}|${r.leagueName}`.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            list.push({
              code: r.leagueCode,
              name: r.leagueName,
              country: r.country,
            });
          }
        }
      }
    }

    return list;
  }, [mostLosingLeagues, persistedRankings]);

  const allTopWinningRefs = useMemo<Array<Pick<TopWinningLeagueRef, 'code' | 'name' | 'country'>>>(() => {
    const list: Array<Pick<TopWinningLeagueRef, 'code' | 'name' | 'country'>> = [];
    const seen = new Set<string>();

    for (const opt of topWinningLeagues) {
      const key = `${opt.code || ''}|${opt.name || opt.label}`.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        list.push({
          code: opt.code,
          name: opt.name || opt.label,
          country: opt.country,
        });
      }
    }

    if (persistedRankings?.rankings) {
      for (const r of persistedRankings.rankings) {
        if (r.isTopWinning) {
          const key = `${r.leagueCode || ''}|${r.leagueName}`.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            list.push({
              code: r.leagueCode,
              name: r.leagueName,
              country: r.country,
            });
          }
        }
      }
    }

    return list;
  }, [topWinningLeagues, persistedRankings]);

  const isMostLosingMatch = useCallback(
    (leagueCode?: string, leagueName?: string) => {
      if (allMostLosingRefs.length > 0 && matchesMostLosingLeagueRefs(leagueCode, leagueName, allMostLosingRefs)) {
        return true;
      }
      const c1 = leagueName ? leagueName.toLowerCase() : '';
      const c2 = leagueCode ? leagueCode.toLowerCase() : '';
      return (c1 !== '' && mostLosingLeagueKeys.has(c1)) || (c2 !== '' && mostLosingLeagueKeys.has(c2));
    },
    [allMostLosingRefs, mostLosingLeagueKeys]
  );

  const isTopWinningMatch = useCallback(
    (leagueCode?: string, leagueName?: string) => {
      if (allTopWinningRefs.length > 0 && matchesTopWinningLeagueRefs(leagueCode, leagueName, allTopWinningRefs)) {
        return true;
      }
      const c1 = leagueName ? leagueName.toLowerCase() : '';
      const c2 = leagueCode ? leagueCode.toLowerCase() : '';
      return (c1 !== '' && topWinningLeagueKeys.has(c1)) || (c2 !== '' && topWinningLeagueKeys.has(c2));
    },
    [allTopWinningRefs, topWinningLeagueKeys]
  );

  const mostLosingAggregate = useMemo(() => {
    let lost = 0;
    let settled = 0;
    for (const opt of mostLosingLeagues) {
      lost += opt.lost;
      settled += opt.settled;
    }
    const lossRate = settled > 0 ? Number(((lost / settled) * 100).toFixed(1)) : 0;
    return { lost, settled, lossRate };
  }, [mostLosingLeagues]);

  const otherLeagueOptions = useMemo(
    () => leagueOptions.filter((opt) => !opt.isTopWinning && !opt.isMostLosing),
    [leagueOptions]
  );

  useEffect(() => {
    if (isLoading) return;
    if (selectedLeague === 'FAVORITES') {
      if (favorites.length === 0) {
        setSelectedLeague('ALL');
      }
      return;
    }
    if (selectedLeague === 'TOP_WINNING') {
      if (topWinningLeagues.length === 0 && allTopWinningRefs.length === 0 && topWinningLeagueKeys.size === 0) {
        setSelectedLeague('ALL');
      }
      return;
    }
    if (selectedLeague === 'EXCLUDE_LOSING') {
      // Keep filter active as selected by user
      return;
    }
    if (selectedLeague !== 'ALL' && !leagueOptions.some((opt) => opt.value === selectedLeague)) {
      setSelectedLeague('ALL');
    }
  }, [
    isLoading,
    leagueOptions,
    selectedLeague,
    favorites.length,
    topWinningLeagues.length,
    allTopWinningRefs.length,
    topWinningLeagueKeys.size,
  ]);

  const selectedLeagueLabel = useMemo(() => {
    if (selectedLeague === 'ALL') return null;
    if (selectedLeague === 'TOP_WINNING') {
      const count = topWinningLeagues.length || allTopWinningRefs.length || topWinningLeagueKeys.size;
      return `Top Winning Leagues (${count})`;
    }
    if (selectedLeague === 'EXCLUDE_LOSING') {
      const count = mostLosingLeagues.length || allMostLosingRefs.length || mostLosingLeagueKeys.size;
      return `Exclude Most Losing (${count})`;
    }
    if (selectedLeague === 'FAVORITES') return `Favorite Leagues (${favorites.length})`;
    return leagueOptions.find((opt) => opt.value === selectedLeague)?.label || null;
  }, [
    leagueOptions,
    selectedLeague,
    favorites.length,
    topWinningLeagues.length,
    allTopWinningRefs.length,
    topWinningLeagueKeys.size,
    mostLosingLeagues.length,
    allMostLosingRefs.length,
    mostLosingLeagueKeys.size,
  ]);

  // Build evaluated rows across all markets (including combos) for DB or Imported dataset
  const { allEvaluatedRows, categoryCounts } = useMemo(() => {
    const counts: Record<HistoryMarketCategory, number> = {
      ALL: 0,
      COMBOS: 0,
      '1X2': 0,
      OVER_UNDER: 0,
      DOUBLE_CHANCE: 0,
      BTTS: 0,
      TEAM_GOALS: 0,
      SPECIALS: 0,
    };

    const rows: EvaluatedRowModel[] = [];

    if (importedEvaluation) {
      importedEvaluation.evaluated.forEach((item, idx) => {
        const itemLeagueLabel = String(item.leagueName || item.league || 'Unknown League').trim();
        const itemLeagueKey = itemLeagueLabel.toLowerCase();
        if (selectedLeague === 'FAVORITES') {
          if (!isLeagueFavorited(item.league, itemLeagueLabel, favorites)) return;
        } else if (selectedLeague === 'TOP_WINNING') {
          if (!isTopWinningMatch(item.league, itemLeagueLabel)) return;
        } else if (selectedLeague === 'EXCLUDE_LOSING') {
          if (isMostLosingMatch(item.league, itemLeagueLabel)) return;
        } else if (selectedLeague !== 'ALL' && itemLeagueKey !== selectedLeague) {
          return;
        }

        counts.ALL += 1;
        const baseline = evaluateImportItemForFilter(item, idx, 'ALL', 'AUTO');
        if (baseline) {
          const presentCats = new Set(baseline.allEvaluatedMarkets.map((m) => m.category));
          for (const cat of presentCats) {
            counts[cat] = (counts[cat] || 0) + 1;
          }
        }

        const evaluated = evaluateImportItemForFilter(
          item,
          idx,
          marketCategory,
          specificMarket
        );
        if (evaluated) {
          rows.push(evaluated);
        }
      });
    } else {
      for (const f of history) {
        const fixtureLeagueLabel = String(f.leagueName || f.league || 'Unknown League').trim();
        const fixtureLeagueKey = fixtureLeagueLabel.toLowerCase();
        if (selectedLeague === 'FAVORITES') {
          if (!isLeagueFavorited(f.league, fixtureLeagueLabel, favorites)) continue;
        } else if (selectedLeague === 'TOP_WINNING') {
          if (!isTopWinningMatch(f.league, fixtureLeagueLabel)) continue;
        } else if (selectedLeague === 'EXCLUDE_LOSING') {
          if (isMostLosingMatch(f.league, fixtureLeagueLabel)) continue;
        } else if (selectedLeague !== 'ALL' && fixtureLeagueKey !== selectedLeague) {
          continue;
        }

        counts.ALL += 1;
        const res = evaluateFixtureForMarketFilter(f, marketCategory, specificMarket);
        const presentCats = new Set(res.allEvaluatedMarkets.map((m) => m.category));
        for (const cat of presentCats) {
          counts[cat] = (counts[cat] || 0) + 1;
        }

        if (!res.hasMatch) continue;

        rows.push({
          rowKey: f.id,
          fixtureId: f.id,
          fixture: f,
          homeTeam: f.homeTeam,
          awayTeam: f.awayTeam,
          leagueKey: fixtureLeagueKey,
          leagueCode: f.league,
          leagueLabel: fixtureLeagueLabel,
          matchDate: normalizeDateStr(f.matchDate),
          kickOffTime: f.kickOffTime || 'FT',
          status: f.status,
          homeScore: res.hG,
          awayScore: res.aG,
          homeXG: f.prediction?.homeXG !== undefined ? Number(f.prediction.homeXG.toFixed(2)) : null,
          awayXG: f.prediction?.awayXG !== undefined ? Number(f.prediction.awayXG.toFixed(2)) : null,
          pickKey: res.pickKey,
          predictedLabel: res.predictedLabel,
          pickCategory: res.pickCategory,
          topProb: res.topProb,
          ...(res.melbetOdds !== undefined ? { melbetOdds: res.melbetOdds } : {}),
          outcomeState: res.outcome,
          allEvaluatedMarkets: res.allEvaluatedMarkets,
          hasPendingScore: false,
        });
      }
    }

    return { allEvaluatedRows: rows, categoryCounts: counts };
  }, [
    history,
    importedEvaluation,
    marketCategory,
    specificMarket,
    selectedLeague,
    favorites,
    isTopWinningMatch,
    isMostLosingMatch,
  ]);

  // Apply Search, Date, Probability, Outcome filters + Sorting
  const filteredRows = useMemo(() => {
    const q = deferredSearchQuery.trim().toLowerCase();

    const matched = allEvaluatedRows.filter((row) => {
      if (selectedLeague === 'FAVORITES') {
        if (!isLeagueFavorited(row.leagueCode, row.leagueLabel, favorites)) {
          return false;
        }
      } else if (selectedLeague === 'TOP_WINNING') {
        if (!isTopWinningMatch(row.leagueCode, row.leagueLabel)) {
          return false;
        }
      } else if (selectedLeague === 'EXCLUDE_LOSING') {
        if (isMostLosingMatch(row.leagueCode, row.leagueLabel)) {
          return false;
        }
      } else if (selectedLeague !== 'ALL' && row.leagueKey !== selectedLeague) {
        return false;
      }

      if (q) {
        const matchesText =
          row.homeTeam.toLowerCase().includes(q) ||
          row.awayTeam.toLowerCase().includes(q) ||
          row.leagueLabel.toLowerCase().includes(q) ||
          row.predictedLabel.toLowerCase().includes(q);
        if (!matchesText) return false;
      }

      if (
        dateFilter !== 'ALL' &&
        !matchesDateFilter(
          { matchDate: row.matchDate, kickOffTime: row.kickOffTime },
          dateFilter
        )
      ) {
        return false;
      }

      if (probFilter !== 'ALL' && !matchesProbabilityRange(row.topProb, probFilter)) {
        return false;
      }

      if (outcomeFilter !== 'ALL' && row.outcomeState !== outcomeFilter) {
        return false;
      }

      return true;
    });

    return matched.slice().sort((a, b) => {
      if (sortMode === 'PROB_DESC') {
        if (b.topProb !== a.topProb) return b.topProb - a.topProb;
      } else if (sortMode === 'PROB_ASC') {
        if (a.topProb !== b.topProb) return a.topProb - b.topProb;
      }

      const dateA = normalizeDateStr(a.matchDate);
      const dateB = normalizeDateStr(b.matchDate);
      if (dateA !== dateB) return dateB.localeCompare(dateA);

      const timeA = normalizeTimeStr(a.kickOffTime || '00:00');
      const timeB = normalizeTimeStr(b.kickOffTime || '00:00');
      return timeB.localeCompare(timeA);
    });
  }, [
    allEvaluatedRows,
    selectedLeague,
    favorites,
    isTopWinningMatch,
    isMostLosingMatch,
    deferredSearchQuery,
    dateFilter,
    probFilter,
    outcomeFilter,
    sortMode,
  ]);

  // Compute accuracy and summary metrics for current active filter selection
  const metrics = useMemo(() => {
    let wonCount = 0;
    let lostCount = 0;
    let voidCount = 0;
    let pendingCount = 0;
    let probSum = 0;
    let highConfCount = 0;

    for (const row of filteredRows) {
      if (row.outcomeState === 'WON') wonCount++;
      else if (row.outcomeState === 'LOST') lostCount++;
      else if (row.outcomeState === 'VOID') voidCount++;
      else pendingCount++;

      probSum += row.topProb;
      if (row.topProb >= 0.75) highConfCount++;
    }

    const settledCount = wonCount + lostCount;
    const accuracyPct =
      settledCount > 0 ? ((wonCount / settledCount) * 100).toFixed(1) : '0.0';
    const avgConfidencePct =
      filteredRows.length > 0
        ? ((probSum / filteredRows.length) * 100).toFixed(1)
        : '0.0';

    return {
      totalRows: filteredRows.length,
      settledCount,
      wonCount,
      lostCount,
      voidCount,
      pendingCount,
      accuracyPct,
      avgConfidencePct,
      highConfCount,
    };
  }, [filteredRows]);

  // Pagination slice
  const totalItems = filteredRows.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(Math.max(1, currentPage), totalPages);
  const startOffset = (safePage - 1) * pageSize;
  const paginatedRows = useMemo(
    () => filteredRows.slice(startOffset, startOffset + pageSize),
    [filteredRows, startOffset, pageSize]
  );
  const startIndexDisplay = totalItems === 0 ? 0 : startOffset + 1;
  const endIndexDisplay = Math.min(totalItems, startOffset + pageSize);

  const activeCategoryLabel = CATEGORY_LABEL_MAP[marketCategory] || 'All Markets';
  const totalRawCount = importedEvaluation
    ? importedEvaluation.evaluated.length
    : history.length;

  const marketTabItems = useMemo(
    () =>
      HISTORY_MARKET_CATEGORIES.map((cat) => ({
        id: cat.id,
        label: cat.label,
        count: categoryCounts[cat.id] ?? 0,
      })),
    [categoryCounts]
  );

  const toggleRowExpanded = useCallback((rowKey: string) => {
    setExpandedRowKeys((prev) => ({
      ...prev,
      [rowKey]: !prev[rowKey],
    }));
  }, []);

  const handleToggleRowFavoriteLeague = useCallback((leagueCode: string, leagueLabel: string) => {
    toggleFavoriteLeague({
      code: leagueCode || leagueLabel,
      name: leagueLabel,
    });
  }, []);

  return (
    <div className="space-y-3 font-sans">
      <input
        type="file"
        ref={fileInputRef}
        accept=".json,application/json"
        onChange={handleFileUpload}
        className="hidden"
        aria-hidden="true"
      />

      {importError && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-rose-500/12 text-theme-danger text-sm font-medium flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 text-theme-danger" />
            <span>{importError}</span>
          </div>
          <button
            type="button"
            onClick={() => setImportError(null)}
            className="w-[1.5rem] h-[1.5rem] inline-flex items-center justify-center rounded-lg text-theme-danger hover:bg-rose-500/15 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
            aria-label="Dismiss error"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <SectionHeader
          title={importedEvaluation ? 'Imported Evaluation' : 'Prediction History'}
          icon={
            importedEvaluation ? (
              <FileSpreadsheet className="w-4 h-4" />
            ) : (
              <BarChart3 className="w-4 h-4" />
            )
          }
          size="md"
        />

        <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
          {importedEvaluation ? (
            <>
              <Button
                variant="inverse"
                size="sm"
                onClick={() => fileInputRef.current?.click()}
                disabled={isImporting}
                title="Import another prediction JSON file"
              >
                <span>{isImporting ? 'Evaluating...' : 'Import Another File'}</span>
              </Button>

              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setImportedEvaluation(null);
                  void ClientCache.clearCachedImportedEvaluation();
                }}
                title="Exit imported evaluation and return to database history"
              >
                <span>Exit Imported View</span>
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="inverse"
                size="sm"
                onClick={() => fileInputRef.current?.click()}
                disabled={isImporting || isProcessingActive}
                title="Import a predictions JSON file exported from the Prediction Engine to evaluate accuracy across all markets"
              >
                <span>{isImporting ? 'Evaluating File...' : 'Import & Evaluate'}</span>
              </Button>

              <Button
                variant="secondary"
                size="sm"
                onClick={handleSyncHistoryScraper}
                disabled={isSyncingHistory || isRefreshing || isProcessingActive}
                title="Run historical archive scraper to populate database with multi-year results"
              >
                <span>{isSyncingHistory ? 'Syncing...' : 'Sync History'}</span>
              </Button>

              <Button
                variant="primary"
                size="sm"
                onClick={() => fetchHistory(true)}
                disabled={isRefreshing || isSyncingHistory || isProcessingActive}
              >
                <span>{isRefreshing ? 'Refreshing...' : 'Refresh'}</span>
              </Button>
            </>
          )}

          {totalRawCount > 0 && (
            <div className="relative" ref={exportMenuRef}>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setIsExportMenuOpen((prev) => !prev)}
                disabled={isExporting || isImporting}
                aria-haspopup="menu"
                aria-expanded={isExportMenuOpen}
                title="Export full match & team evaluation data to JSON, SQLite DB, or CSV"
              >
                <Download className="w-3.5 h-3.5 shrink-0" />
                <span>{isExporting ? 'Exporting...' : 'Export'}</span>
                <ChevronDown
                  className={`w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${
                    isExportMenuOpen ? 'rotate-180' : ''
                  }`}
                />
              </Button>

              {isExportMenuOpen && (
                <div
                  role="menu"
                  aria-label="Export full evaluation history"
                  className="absolute right-0 mt-1.5 w-[calc(100vw-2rem)] sm:w-[20.5rem] max-w-[20.5rem] z-50 rounded-2xl bg-theme-card-elevated border border-theme-subdued shadow-theme-md p-2 space-y-1.5 popup-card-enter"
                >
                    <div className="px-2 pt-1 pb-1.5 border-b border-theme-subdued flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-theme-main">
                          Export Full Match &amp; Team Data
                        </div>
                        <div className="text-2xs text-theme-dim tabular-nums">
                          {filteredRows.length !== totalRawCount
                            ? `${exportScope === 'filtered' ? filteredRows.length : totalRawCount} matches selected`
                            : `${totalRawCount} matches ready`}
                        </div>
                      </div>

                      {filteredRows.length !== totalRawCount && (
                        <div className="inline-flex items-center rounded-lg border border-theme-subdued bg-theme-surface p-0.5 text-2xs shrink-0">
                          <button
                            type="button"
                            onClick={() => setExportScope('filtered')}
                            className={`px-2 py-0.5 rounded-md font-medium transition-colors duration-150 cursor-pointer tabular-nums ${
                              exportScope === 'filtered'
                                ? 'bg-theme-card-elevated text-theme-main border border-theme-subdued'
                                : 'text-theme-sub hover:text-theme-main'
                            }`}
                          >
                            Filtered ({filteredRows.length})
                          </button>
                          <button
                            type="button"
                            onClick={() => setExportScope('all')}
                            className={`px-2 py-0.5 rounded-md font-medium transition-colors duration-150 cursor-pointer tabular-nums ${
                              exportScope === 'all'
                                ? 'bg-theme-card-elevated text-theme-main border border-theme-subdued'
                                : 'text-theme-sub hover:text-theme-main'
                            }`}
                          >
                            All ({totalRawCount})
                          </button>
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => handleExportHistory('json')}
                      className="w-full text-left px-2.5 py-2 rounded-xl hover:bg-theme-subtle transition-colors duration-150 flex items-start gap-2.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                    >
                      <FileJson className="w-4 h-4 text-theme-primary shrink-0 mt-0.5" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="text-xs font-semibold text-theme-main">
                            JSON (.json)
                          </span>
                          <Badge variant="accent" size="xs">
                            Recommended
                          </Badge>
                        </div>
                        <div className="text-2xs text-theme-sub leading-snug mt-0.5">
                          Lossless match, full team profiles, H2H, stats &amp; re-importable
                        </div>
                      </div>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => handleExportHistory('sqlite')}
                      className="w-full text-left px-2.5 py-2 rounded-xl hover:bg-theme-subtle transition-colors duration-150 flex items-start gap-2.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                    >
                      <Database className="w-4 h-4 text-theme-sub shrink-0 mt-0.5" />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold text-theme-main">
                          SQLite Database (.db)
                        </div>
                        <div className="text-2xs text-theme-sub leading-snug mt-0.5">
                          Normalized 11-table relational DB with indexed queries &amp; summary view
                        </div>
                      </div>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => handleExportHistory('csv')}
                      className="w-full text-left px-2.5 py-2 rounded-xl hover:bg-theme-subtle transition-colors duration-150 flex items-start gap-2.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                    >
                      <FileSpreadsheet className="w-4 h-4 text-theme-sub shrink-0 mt-0.5" />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold text-theme-main">
                          CSV Spreadsheet (.csv)
                        </div>
                        <div className="text-2xs text-theme-sub leading-snug mt-0.5">
                          Flattened columns for Excel/Sheets with team metrics &amp; rules
                        </div>
                      </div>
                    </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Top-Level Evaluation Section Switcher */}
      {importedEvaluation ? (
        <SegmentedTabs<'ALL_MATCHES' | 'MARKET_CALIBRATION'>
          items={[
            { id: 'ALL_MATCHES', label: 'Imported Matches', count: importedEvaluation.evaluated.length },
            { id: 'MARKET_CALIBRATION', label: 'Market Accuracy by % Range' },
          ]}
          value={evalSection === 'MARKET_CALIBRATION' ? 'MARKET_CALIBRATION' : 'ALL_MATCHES'}
          onChange={(val) => setEvalSection(val)}
          variant="card"
          size="md"
          ariaLabel="Switch Imported Prediction Evaluation section"
        />
      ) : (
        <SegmentedTabs<'ALL_MATCHES' | 'MARKET_CALIBRATION' | 'FEATURED_TIPS' | 'VALUE_BETS'>
          items={[
            { id: 'ALL_MATCHES', label: 'All Match Predictions', count: history.length },
            { id: 'MARKET_CALIBRATION', label: 'Market Accuracy by % Range' },
            { id: 'FEATURED_TIPS', label: 'Featured Tips & Accumulators' },
            { id: 'VALUE_BETS', label: 'Melbet Value Edge' },
          ]}
          value={evalSection}
          onChange={setEvalSection}
          variant="card"
          size="md"
          ariaLabel="Switch Prediction Evaluation section"
        />
      )}

      {evalSection === 'MARKET_CALIBRATION' ? (
        isLoading && history.length === 0 && !importedEvaluation ? (
          <LoadingState label="Loading historical predictions..." minHeight="min-h-[11.25rem]" />
        ) : (
          <MarketProbabilityCalibrationSection
            fixtures={history}
            importedEvaluation={importedEvaluation}
            onSelectDetail={onSelectDetail}
            isLoadDataEnabled={isLoadDataEnabled}
            isLoadDataBlocked={isLoadDataBlocked}
          />
        )
      ) : !importedEvaluation && evalSection === 'FEATURED_TIPS' ? (
        <FeaturedTipsEvaluationSection
          onSelectDetail={onSelectDetail}
          refreshKey={refreshKey}
          reopenEpoch={reopenEpoch}
          isLoadDataEnabled={isLoadDataEnabled}
          isLoadDataBlocked={isLoadDataBlocked}
        />
      ) : !importedEvaluation && evalSection === 'VALUE_BETS' ? (
        <ValueBetsEvaluationSection
          onSelectDetail={onSelectDetail}
          refreshKey={refreshKey}
          reopenEpoch={reopenEpoch}
          isLoadDataEnabled={isLoadDataEnabled}
          isLoadDataBlocked={isLoadDataBlocked}
        />
      ) : (
        <>
      {/* Expandable Filter Accordion: Market Scope Tabs (including Combos) + Full Filter Controls */}
      <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
        <div
          className={`w-full min-h-[2.75rem] flex items-center justify-between gap-2 px-3.5 py-2 select-none transition-colors ${
            isFiltersExpanded
              ? 'bg-theme-card border-b border-theme-subdued'
              : 'bg-transparent hover:bg-theme-subtle/50'
          }`}
        >
          <button
            id="history-filters-accordion-toggle"
            type="button"
            onClick={() => setIsFiltersExpanded((prev) => !prev)}
            aria-expanded={isFiltersExpanded}
            aria-controls="history-filters-accordion-panel"
            className="flex-1 min-w-0 flex items-center justify-between gap-2 text-left cursor-pointer rounded-lg py-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
          >
            <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
              <Filter className="w-3.5 h-3.5 text-theme-primary shrink-0" />
              <span className="text-xs font-semibold text-theme-main">
                Market &amp; Evaluation Filters
              </span>
              <span className="text-2xs font-normal tabular-nums text-theme-sub truncate">
                · {activeCategoryLabel} · {totalItems} of {totalRawCount}{' '}
                {importedEvaluation ? 'imported' : 'historical'} matches
              </span>
              {activeFilterCount > 0 && (
                <Badge variant="accent" size="xs">
                  {activeFilterCount} active
                </Badge>
              )}
            </div>

            <div className="flex items-center gap-1.5 shrink-0 text-xs font-medium text-theme-sub">
              <span className="hidden sm:inline text-2xs">
                {isFiltersExpanded ? 'Hide' : 'Expand'}
              </span>
              <ChevronDown
                className={`w-4 h-4 transition-transform duration-150 ${
                  isFiltersExpanded ? 'rotate-180 text-theme-primary' : ''
                }`}
              />
            </div>
          </button>

          <div className="flex items-center gap-1.5 shrink-0">
            {(topWinningLeagues.length > 0 || allTopWinningRefs.length > 0 || selectedLeague === 'TOP_WINNING') && (
              <button
                type="button"
                onClick={() =>
                  setSelectedLeague((prev) =>
                    prev === 'TOP_WINNING' ? 'ALL' : 'TOP_WINNING'
                  )
                }
                aria-pressed={selectedLeague === 'TOP_WINNING'}
                title={
                  selectedLeague === 'TOP_WINNING'
                    ? 'Show all leagues'
                    : `Filter by Top Winning Leagues (${topWinningAggregate.winRate}% avg win)`
                }
                className={`h-[1.75rem] px-2.5 rounded-lg text-xs whitespace-nowrap shrink-0 cursor-pointer transition-colors inline-flex items-center gap-1 border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  selectedLeague === 'TOP_WINNING'
                    ? 'bg-theme-primary-subtle border-theme-accent text-theme-primary font-semibold'
                    : 'bg-theme-subtle border-theme-subdued text-theme-sub hover:text-theme-main hover:bg-theme-card font-medium'
                }`}
              >
                <Trophy
                  className={`w-3 h-3 shrink-0 ${
                    selectedLeague === 'TOP_WINNING' ? 'text-theme-primary' : 'text-theme-success'
                  }`}
                />
                <span className="hidden sm:inline">Top Winning</span>
                <span className="sm:hidden">Top</span>
                <span className="tabular-nums opacity-75">({topWinningLeagues.length || allTopWinningRefs.length})</span>
              </button>
            )}

            {(mostLosingLeagues.length > 0 || allMostLosingRefs.length > 0 || selectedLeague === 'EXCLUDE_LOSING') && (
              <button
                type="button"
                onClick={() =>
                  setSelectedLeague((prev) =>
                    prev === 'EXCLUDE_LOSING' ? 'ALL' : 'EXCLUDE_LOSING'
                  )
                }
                aria-pressed={selectedLeague === 'EXCLUDE_LOSING'}
                title={
                  selectedLeague === 'EXCLUDE_LOSING'
                    ? 'Include all leagues'
                    : `Exclude ${mostLosingLeagues.length || allMostLosingRefs.length} most losing leagues (${mostLosingAggregate.lossRate}% avg loss)`
                }
                className={`h-[1.75rem] px-2.5 rounded-lg text-xs whitespace-nowrap shrink-0 cursor-pointer transition-colors inline-flex items-center gap-1 border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  selectedLeague === 'EXCLUDE_LOSING'
                    ? 'bg-theme-primary-subtle border-theme-accent text-theme-primary font-semibold'
                    : 'bg-theme-subtle border-theme-subdued text-theme-sub hover:text-theme-main hover:bg-theme-card font-medium'
                }`}
              >
                <Ban
                  className={`w-3 h-3 shrink-0 ${
                    selectedLeague === 'EXCLUDE_LOSING' ? 'text-theme-primary' : 'text-theme-danger'
                  }`}
                />
                <span className="hidden sm:inline">Excl. Losing</span>
                <span className="sm:hidden">Excl.</span>
                <span className="tabular-nums opacity-75">({mostLosingLeagues.length || allMostLosingRefs.length})</span>
              </button>
            )}

            {hasActiveFilters && (
              <Button
                variant="subtle"
                size="xs"
                onClick={resetAllFilters}
                title="Reset all market, search, date, confidence, outcome, and sort filters"
              >
                <span>Reset</span>
              </Button>
            )}
          </div>
        </div>

        <div
          id="history-filters-accordion-panel"
          aria-labelledby="history-filters-accordion-toggle"
          data-open={isFiltersExpanded ? 'true' : 'false'}
          aria-hidden={!isFiltersExpanded}
          className="accordion-grid"
        >
          <div className="accordion-inner">
            <div className="p-3 sm:p-3.5 space-y-2.5">
                {/* Market Scope Tabs covering All Markets, Combos, 1X2, Over/Under, Double Chance, BTTS, Team Goals, Specials */}
                <SegmentedTabs
                  items={marketTabItems}
                  value={marketCategory}
                  onChange={(cat) => {
                    setMarketCategory(cat);
                    setSpecificMarket('AUTO');
                  }}
                  variant="subtle"
                  size="xs"
                  className="w-full"
                  ariaLabel="Filter historical evaluation by market category"
                />

                {/* Responsive 7-Control Filter Matrix (2 balanced rows on desktop) */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
          {/* Search Team or Match */}
          <div className="space-y-1 sm:col-span-2 lg:col-span-2">
            <label
              htmlFor="history-search-input"
              className="text-xs font-medium text-theme-dim flex items-center gap-1.5"
            >
              <Search className="w-3.5 h-3.5 text-theme-sub" />
              <span>Search match</span>
            </label>
            <Input
              id="history-search-input"
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onClear={() => setSearchQuery('')}
              placeholder="Search team, league, or market..."
              inputSize="sm"
              surface="subtle"
              leftIcon={<Search className="w-3.5 h-3.5" />}
            />
          </div>

          {/* Filter by League */}
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-1.5">
              <label
                htmlFor="history-league-filter"
                className="text-xs font-medium text-theme-dim flex items-center gap-1.5 shrink-0"
              >
                <Trophy className="w-3.5 h-3.5 text-theme-sub" />
                <span>League</span>
              </label>
              <div className="flex items-center gap-1 min-w-0">
                {topWinningLeagues.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedLeague((prev) => (prev === 'TOP_WINNING' ? 'ALL' : 'TOP_WINNING'))
                    }
                    title={`Filter by Top Winning Leagues (${topWinningAggregate.winRate}% avg win)`}
                    className={`text-2xs font-medium px-1.5 py-0.5 rounded-md whitespace-nowrap cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                      selectedLeague === 'TOP_WINNING'
                        ? 'bg-theme-primary text-theme-primary-text font-semibold'
                        : 'text-theme-success hover:bg-theme-subtle'
                    }`}
                  >
                    Top ({topWinningLeagues.length || allTopWinningRefs.length})
                  </button>
                )}
                {(mostLosingLeagues.length > 0 || allMostLosingRefs.length > 0) && (
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedLeague((prev) =>
                        prev === 'EXCLUDE_LOSING' ? 'ALL' : 'EXCLUDE_LOSING'
                      )
                    }
                    title={`Exclude Most Losing Leagues (${mostLosingAggregate.lossRate}% avg loss)`}
                    className={`text-2xs font-medium px-1.5 py-0.5 rounded-md whitespace-nowrap cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                      selectedLeague === 'EXCLUDE_LOSING'
                        ? 'bg-theme-primary text-theme-primary-text font-semibold'
                        : 'text-theme-danger hover:bg-theme-subtle'
                    }`}
                  >
                    Excl. ({mostLosingLeagues.length || allMostLosingRefs.length})
                  </button>
                )}
              </div>
            </div>
            <Select
              id="history-league-filter"
              aria-label="Filter predictions by league"
              value={selectedLeague}
              onChange={(e) => setSelectedLeague(e.target.value)}
              surface="subtle"
              selectSize="sm"
              containerClassName="w-full"
            >
              <option value="ALL" className="bg-[var(--bg-primary)] text-[var(--text-primary)]">
                All Leagues ({totalRawCount})
              </option>
              {(topWinningLeagues.length > 0 || allTopWinningRefs.length > 0) && (
                <option value="TOP_WINNING" className="bg-[var(--bg-primary)] text-[var(--text-primary)]">
                  Top Winning Leagues ({topWinningLeagues.length || allTopWinningRefs.length} · {topWinningAggregate.winRate}% win)
                </option>
              )}
              {(mostLosingLeagues.length > 0 || allMostLosingRefs.length > 0) && (
                <option value="EXCLUDE_LOSING" className="bg-[var(--bg-primary)] text-[var(--text-primary)]">
                  Exclude Most Losing Leagues ({mostLosingLeagues.length || allMostLosingRefs.length} · {mostLosingAggregate.lossRate}% loss)
                </option>
              )}
              {favorites.length > 0 && (
                <option value="FAVORITES" className="bg-[var(--bg-primary)] text-[var(--text-primary)]">
                  Favorite Leagues ({favorites.length})
                </option>
              )}
              {topWinningLeagues.length > 0 && (
                <optgroup label="Top Winning Leagues (By Eval Win)">
                  {topWinningLeagues.map((opt) => (
                    <option
                      key={`top-${opt.value}`}
                      value={opt.value}
                      className="bg-[var(--bg-primary)] text-[var(--text-primary)]"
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
                      className="bg-[var(--bg-primary)] text-[var(--text-primary)]"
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
                      className="bg-[var(--bg-primary)] text-[var(--text-primary)]"
                    >
                      {opt.label} ({opt.count}
                      {opt.settled > 0 ? ` · ${opt.winRate}%` : ''})
                      {opt.isFav ? ' · Fav' : ''}
                    </option>
                  ))}
                </optgroup>
              )}
            </Select>
          </div>

          {/* Specific Market (including Combo markets) */}
          <div className="space-y-1">
            <label
              htmlFor="history-specific-market"
              className="text-xs font-medium text-theme-dim flex items-center gap-1.5"
            >
              <Layers className="w-3.5 h-3.5 text-theme-sub" />
              <span>Specific market</span>
            </label>
            <Select
              id="history-specific-market"
              aria-label="Filter by specific market"
              value={specificMarket}
              onChange={(e) => setSpecificMarket(e.target.value)}
              surface="subtle"
              selectSize="sm"
              containerClassName="w-full"
            >
              <option value="AUTO" className="bg-[var(--bg-primary)] text-[var(--text-primary)]">
                Best Pick ({activeCategoryLabel})
              </option>
              {marketCategory === 'ALL' ? (
                HISTORY_MARKET_CATEGORIES.filter((c) => c.id !== 'ALL').map((cat) => (
                  <optgroup key={cat.id} label={cat.label}>
                    {SPECIFIC_MARKET_OPTIONS_BY_CATEGORY[
                      cat.id as Exclude<HistoryMarketCategory, 'ALL'>
                    ].map((opt) => (
                      <option
                        key={opt.key}
                        value={opt.key}
                        className="bg-[var(--bg-primary)] text-[var(--text-primary)]"
                      >
                        {opt.label}
                      </option>
                    ))}
                  </optgroup>
                ))
              ) : (
                SPECIFIC_MARKET_OPTIONS_BY_CATEGORY[marketCategory].map((opt) => (
                  <option
                    key={opt.key}
                    value={opt.key}
                    className="bg-[var(--bg-primary)] text-[var(--text-primary)]"
                  >
                    {opt.label}
                  </option>
                ))
              )}
            </Select>
          </div>

          {/* Date Filter */}
          <div className="space-y-1">
            <label
              htmlFor="history-date-filter"
              className="text-xs font-medium text-theme-dim flex items-center gap-1.5"
            >
              <Calendar className="w-3.5 h-3.5 text-theme-sub" />
              <span>Date filter</span>
            </label>
            <Select
              id="history-date-filter"
              aria-label="Filter predictions by date"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
              surface="subtle"
              selectSize="sm"
              containerClassName="w-full"
              options={getHistoryDateFilterOptions().map((opt) => ({
                value: opt.key,
                label: opt.label,
              }))}
            />
          </div>

          {/* Probability Range Filter */}
          <div className="space-y-1">
            <label
              htmlFor="history-prob-filter"
              className="text-xs font-medium text-theme-dim flex items-center gap-1.5"
            >
              <Percent className="w-3.5 h-3.5 text-theme-sub" />
              <span>Probability %</span>
            </label>
            <Select
              id="history-prob-filter"
              aria-label="Filter predictions by probability range"
              value={probFilter}
              onChange={(e) => setProbFilter(e.target.value)}
              surface="subtle"
              selectSize="sm"
              containerClassName="w-full"
              options={PROB_RANGE_OPTIONS}
            />
          </div>

          {/* Result Status */}
          <div className="space-y-1">
            <label
              htmlFor="history-outcome-filter"
              className="text-xs font-medium text-theme-dim block"
            >
              Result status
            </label>
            <Select
              id="history-outcome-filter"
              aria-label="Filter by evaluation result status"
              value={outcomeFilter}
              onChange={(e) => setOutcomeFilter(e.target.value as EvaluationOutcomeFilter)}
              surface="subtle"
              selectSize="sm"
              containerClassName="w-full"
              options={[
                { value: 'ALL', label: 'All Outcomes' },
                { value: 'WON', label: 'Hits / Won' },
                { value: 'LOST', label: 'Missed / Lost' },
                { value: 'VOID', label: 'Void (DNB Draw)' },
                ...(importedEvaluation
                  ? [{ value: 'PENDING', label: 'Pending FT' }]
                  : []),
              ]}
            />
          </div>

          {/* Sort Order */}
          <div className="space-y-1">
            <label
              htmlFor="history-sort-mode"
              className="text-2xs font-medium text-theme-sub uppercase tracking-[0.05em] block"
            >
              Sort Order
            </label>
            <Select
              id="history-sort-mode"
              aria-label="Sort predictions"
              value={sortMode}
              onChange={(e) => setSortMode(e.target.value as HistorySortMode)}
              surface="subtle"
              selectSize="sm"
              containerClassName="w-full"
              options={[
                { value: 'DATE_DESC', label: 'Newest Date First' },
                { value: 'PROB_DESC', label: 'Highest Probability %' },
                { value: 'PROB_ASC', label: 'Lowest Probability %' },
              ]}
            />
          </div>
                </div>
              </div>
            </div>
          </div>
      </Card>

      {/* Imported File Info Strip (when evaluating uploaded JSON) */}
      {importedEvaluation && (
        <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden">
          <div className="min-h-[2.375rem] px-3 py-1.5 bg-theme-card-elevated flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <FileSpreadsheet className="w-4 h-4 text-theme-primary shrink-0" />
              <div className="min-w-0">
                <span className="font-semibold text-base text-theme-main truncate block tracking-[-0.01em]">
                  {importedEvaluation.fileName}
                </span>
                <span className="text-xs font-normal tabular-nums text-theme-sub">
                  {totalItems} matching {activeCategoryLabel} · {importedEvaluation.summary.totalImported} total in file
                </span>
              </div>
            </div>

            <div className="flex items-center gap-1 shrink-0 flex-wrap">
              <Button
                variant={outcomeFilter === 'ALL' ? 'primary' : 'subtle'}
                size="xs"
                onClick={() => setOutcomeFilter('ALL')}
              >
                All ({metrics.totalRows})
              </Button>
              <Button
                variant={outcomeFilter === 'WON' ? 'primary' : 'subtle'}
                size="xs"
                onClick={() => setOutcomeFilter('WON')}
              >
                Hits ({metrics.wonCount})
              </Button>
              <Button
                variant={outcomeFilter === 'LOST' ? 'danger' : 'subtle'}
                size="xs"
                onClick={() => setOutcomeFilter('LOST')}
              >
                Missed ({metrics.lostCount})
              </Button>
              {metrics.voidCount > 0 && (
                <Button
                  variant={outcomeFilter === 'VOID' ? 'secondary' : 'subtle'}
                  size="xs"
                  onClick={() => setOutcomeFilter('VOID')}
                >
                  Void ({metrics.voidCount})
                </Button>
              )}
              {metrics.pendingCount > 0 && (
                <Button
                  variant={outcomeFilter === 'PENDING' ? 'secondary' : 'subtle'}
                  size="xs"
                  onClick={() => setOutcomeFilter('PENDING')}
                >
                  Pending ({metrics.pendingCount})
                </Button>
              )}
            </div>
          </div>
        </Card>
      )}

      {/* KPI Metrics Strip */}
      {metrics.totalRows > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <StatTile
            label="Evaluated Matches"
            value={metrics.settledCount}
            subValue={
              importedEvaluation && metrics.pendingCount > 0
                ? `${metrics.pendingCount} pending FT`
                : `${activeCategoryLabel}`
            }
            icon={<Layers className="w-4 h-4" />}
            tone="default"
            surface="card"
            radius="2xl"
          />

          <StatTile
            label="Model Accuracy"
            value={`${metrics.accuracyPct}%`}
            subValue={`${metrics.wonCount} / ${metrics.settledCount} settled`}
            icon={<ShieldCheck className="w-4 h-4" />}
            tone="accent"
            surface="card"
            radius="2xl"
            progress={Number(metrics.accuracyPct)}
          />

          <StatTile
            label="Hits / Missed"
            value={`${metrics.wonCount} / ${metrics.lostCount}`}
            subValue={
              metrics.voidCount > 0
                ? `${metrics.voidCount} void (DNB)`
                : specificMarket !== 'AUTO'
                ? getGenericMarketLabel(specificMarket)
                : activeCategoryLabel
            }
            icon={<Target className="w-4 h-4" />}
            tone="default"
            surface="card"
            radius="2xl"
          />

          <StatTile
            label={importedEvaluation && metrics.pendingCount > 0 ? 'Pending FT' : 'Avg Confidence'}
            value={
              importedEvaluation && metrics.pendingCount > 0
                ? metrics.pendingCount
                : `${metrics.avgConfidencePct}%`
            }
            subValue={
              importedEvaluation && metrics.pendingCount > 0
                ? `Avg ${metrics.avgConfidencePct}% conf`
                : `${metrics.highConfCount} ≥ 75% picks`
            }
            icon={
              importedEvaluation && metrics.pendingCount > 0 ? (
                <Clock className="w-4 h-4" />
              ) : (
                <Percent className="w-4 h-4" />
              )
            }
            tone={importedEvaluation && metrics.pendingCount > 0 ? 'warning' : 'default'}
            surface="card"
            radius="2xl"
          />
        </div>
      )}

      {!importedEvaluation && ((calibrationTelemetry && (calibrationTelemetry.settledCount > 0 || calibrationTelemetry.wfEce !== undefined)) || leagueRules.length > 0) && (
        <div className="space-y-2">
          <div className="px-3 py-2 rounded-xl bg-theme-card border border-theme-subdued flex items-center justify-between gap-2 flex-wrap text-xs tabular-nums text-theme-sub">
            <div className="flex items-center gap-1.5 font-medium text-theme-main">
              <ShieldCheck className="w-3.5 h-3.5 text-theme-primary shrink-0" />
              <span>Calibration Telemetry</span>
            </div>
            <div className="flex items-center gap-2.5 flex-wrap">
              {calibrationTelemetry && calibrationTelemetry.gatedActionableCount > 0 && (
                <span>
                  Gated Actionable:{' '}
                  <strong className="text-theme-primary font-semibold">
                    {(calibrationTelemetry.gatedActionableHitRate * 100).toFixed(1)}%
                  </strong>{' '}
                  <span className="text-theme-dim">({calibrationTelemetry.gatedActionableCount})</span>
                </span>
              )}
              {calibrationTelemetry?.wfTipHit !== undefined && (
                <span>
                  Walk-Forward Tip:{' '}
                  <strong className="text-theme-main font-semibold">
                    {(calibrationTelemetry.wfTipHit * 100).toFixed(1)}%
                  </strong>
                </span>
              )}
              {calibrationTelemetry?.wfEce !== undefined && (
                <span>
                  1X2 ECE:{' '}
                  <strong className="text-theme-success font-semibold">
                    {calibrationTelemetry.wfEce.toFixed(4)}
                  </strong>
                </span>
              )}
              {(calibrationTelemetry?.clvSampleCount ?? 0) > 0 && calibrationTelemetry?.avgHomeClvPct !== undefined && (
                <span>
                  CLV:{' '}
                  <strong
                    className={`font-semibold ${
                      calibrationTelemetry.avgHomeClvPct >= 0 ? 'text-theme-success' : 'text-theme-danger'
                    }`}
                  >
                    {calibrationTelemetry.avgHomeClvPct >= 0 ? '+' : ''}
                    {calibrationTelemetry.avgHomeClvPct.toFixed(2)}%
                  </strong>{' '}
                  <span className="text-theme-dim">
                    ({Math.round((calibrationTelemetry.beatClosingLineRate ?? 0) * 100)}% beat)
                  </span>
                </span>
              )}
              {(calibrationTelemetry?.tipWithOddsCount ?? 0) > 0 && calibrationTelemetry?.tipFlatRoiPct !== undefined && (
                <span>
                  Tip ROI:{' '}
                  <strong
                    className={`font-semibold ${
                      calibrationTelemetry.tipFlatRoiPct >= 0 ? 'text-theme-success' : 'text-theme-danger'
                    }`}
                  >
                    {calibrationTelemetry.tipFlatRoiPct >= 0 ? '+' : ''}
                    {calibrationTelemetry.tipFlatRoiPct.toFixed(1)}%
                  </strong>{' '}
                  <span className="text-theme-dim">({calibrationTelemetry.tipWithOddsCount})</span>
                </span>
              )}
              {(calibrationTelemetry?.bestValueCount ?? 0) > 0 && calibrationTelemetry?.bestValueFlatRoiPct !== undefined && (
                <span>
                  +EV ROI:{' '}
                  <strong
                    className={`font-semibold ${
                      calibrationTelemetry.bestValueFlatRoiPct >= 0 ? 'text-theme-success' : 'text-theme-danger'
                    }`}
                  >
                    {calibrationTelemetry.bestValueFlatRoiPct >= 0 ? '+' : ''}
                    {calibrationTelemetry.bestValueFlatRoiPct.toFixed(1)}%
                  </strong>{' '}
                  <span className="text-theme-dim">({calibrationTelemetry.bestValueCount})</span>
                </span>
              )}
              <button
                type="button"
                onClick={() => setShowWinLossPanel((v) => !v)}
                aria-expanded={showWinLossPanel}
                className="h-[1.5rem] px-2 rounded-lg bg-theme-subtle hover:bg-theme-card-elevated border border-theme-subdued text-theme-main text-xs font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                <Trophy className="w-3 h-3 text-theme-success shrink-0" />
                <span>
                  Win/Loss Rankings ({persistedRankings?.topWinningCount ?? topWinningLeagues.length}/
                  {persistedRankings?.mostLosingCount ?? mostLosingLeagues.length})
                </span>
                <ChevronDown
                  className={`w-3.5 h-3.5 text-theme-sub transition-transform duration-150 ${
                    showWinLossPanel ? 'rotate-180' : ''
                  }`}
                />
              </button>
              <button
                type="button"
                onClick={() => setShowLeagueRulesPanel((v) => !v)}
                aria-expanded={showLeagueRulesPanel}
                className="h-[1.5rem] px-2 rounded-lg bg-theme-subtle hover:bg-theme-card-elevated border border-theme-subdued text-theme-main text-xs font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                <span>League Rules ({leagueRules.length})</span>
                <ChevronDown
                  className={`w-3.5 h-3.5 text-theme-sub transition-transform duration-150 ${
                    showLeagueRulesPanel ? 'rotate-180' : ''
                  }`}
                />
              </button>
            </div>
          </div>

          {showLeagueRulesPanel && (
            <Card radius="2xl" className="overflow-hidden">
                  <div className="px-3 py-2.5 bg-theme-card-elevated border-b border-theme-subdued flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 min-w-0 flex-wrap">
                        <span className="text-xs font-semibold text-theme-main">
                          Learned League Rules Inspector
                        </span>
                        <span className="text-2xs text-theme-sub tabular-nums">
                          {leagueRules.filter((r) => r.source === 'EMPIRICAL_BLENDED').length} Empirical ·{' '}
                          {leagueRules.filter((r) => r.source === 'TIER_PRIOR').length} Tier Prior
                        </span>
                        {leagueRulesImpact && (
                          <span className="text-2xs text-theme-dim tabular-nums">
                            · Walk-Forward Tip {(leagueRulesImpact.baselineTipHitRate * 100).toFixed(1)}% →{' '}
                            <strong className="text-theme-success font-semibold">
                              {(leagueRulesImpact.ruleTipHitRate * 100).toFixed(1)}%
                            </strong>{' '}
                            ({leagueRulesImpact.tipHitDeltaPct >= 0 ? '+' : ''}
                            {leagueRulesImpact.tipHitDeltaPct.toFixed(1)}pp)
                          </span>
                        )}
                      </div>
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => void handleRecomputeLeagueRules()}
                        disabled={isRecomputingRules}
                      >
                        <RefreshCw className={`w-3 h-3 ${isRecomputingRules ? 'animate-spin' : ''}`} />
                        <span>{isRecomputingRules ? 'Learning...' : 'Recompute Rules'}</span>
                      </Button>
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                      <Input
                        inputSize="sm"
                        surface="card"
                        containerClassName="flex-1 min-w-[11rem]"
                        value={leagueRuleSearch}
                        onChange={(e) => setLeagueRuleSearch(e.target.value)}
                        onClear={() => setLeagueRuleSearch('')}
                        placeholder="Search league name or code..."
                        leftIcon={<Search className="w-3.5 h-3.5" />}
                      />
                      <Select
                        selectSize="xs"
                        surface="card"
                        value={leagueRuleTierFilter}
                        onChange={(e) => setLeagueRuleTierFilter(e.target.value as 'ALL' | LeagueRuleTier)}
                        aria-label="Filter league rules by tier"
                        options={[
                          { value: 'ALL', label: 'All Tiers' },
                          ...(Object.keys(TIER_RULE_PRIORS) as LeagueRuleTier[]).map((tierKey) => ({
                            value: tierKey,
                            label: TIER_RULE_PRIORS[tierKey].tierLabel,
                          })),
                        ]}
                      />
                      <Select
                        selectSize="xs"
                        surface="card"
                        value={leagueRuleSortBy}
                        onChange={(e) =>
                          setLeagueRuleSortBy(
                            e.target.value as
                              | 'SAMPLES_DESC'
                              | 'HIT_DESC'
                              | 'PENALTY_DESC'
                              | 'GOAL_SCALE_ASC'
                              | 'LEAGUE_ASC'
                          )
                        }
                        aria-label="Sort league rules"
                        options={[
                          { value: 'SAMPLES_DESC', label: 'Sort: Samples' },
                          { value: 'HIT_DESC', label: 'Sort: History Hit %' },
                          { value: 'PENALTY_DESC', label: 'Sort: Strictest 1X2 Gate' },
                          { value: 'GOAL_SCALE_ASC', label: 'Sort: Lowest xG Scale' },
                          { value: 'LEAGUE_ASC', label: 'Sort: League A–Z' },
                        ]}
                      />
                    </div>
                  </div>

                  {filteredLeagueRules.length === 0 ? (
                    <div className="px-4 py-6 text-center text-xs text-theme-sub">
                      {leagueRules.length === 0
                        ? 'No learned league profiles cached yet. Enable Load Data and run Update Predictions or Recompute Rules.'
                        : 'No leagues match your active search or tier filter.'}
                    </div>
                  ) : (
                    <div className="overflow-x-auto max-h-[22rem]">
                      <table className="w-full text-left border-collapse text-xs tabular-nums">
                        <thead className="sticky top-0 z-10 bg-theme-card-elevated border-b border-theme-subdued text-2xs font-semibold text-theme-sub uppercase tracking-wide">
                          <tr>
                            <th className="py-2 px-3">League</th>
                            <th className="py-2 px-2">Tier</th>
                            <th className="py-2 px-2">Source</th>
                            <th className="py-2 px-2">xG / HA</th>
                            <th className="py-2 px-2">Draw % / V_L</th>
                            <th className="py-2 px-2">1X2 Gate / Skip</th>
                            <th className="py-2 px-3 text-right">Hist Hit %</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--border-subdued)]">
                          {(showAllLeagueRules ? filteredLeagueRules : filteredLeagueRules.slice(0, 20)).map((rule) => {
                            const badge = formatLeagueRuleBadge(toLeagueRuleContext(rule));
                            const badgeVariant = badge.variant === 'neutral' ? 'default' : badge.variant;
                            return (
                              <tr
                                key={`${rule.league_id}__${rule.league_name}`}
                                className="hover:bg-theme-subtle transition-colors"
                                title={rule.rule_notes?.join(' · ') || badge.title}
                              >
                                <td className="py-2 px-3 min-w-[10rem]">
                                  <div className="font-medium text-theme-main truncate max-w-[14rem]">
                                    {rule.league_name}
                                  </div>
                                  <div className="text-2xs text-theme-dim">{rule.league_id}</div>
                                </td>
                                <td className="py-2 px-2 whitespace-nowrap">
                                  <Badge variant={badgeVariant} size="xs">
                                    {TIER_RULE_PRIORS[rule.tier]?.shortLabel || rule.tier_label}
                                  </Badge>
                                </td>
                                <td className="py-2 px-2 whitespace-nowrap text-theme-sub">
                                  {rule.source === 'EMPIRICAL_BLENDED' ? (
                                    <span className="text-theme-main font-medium">
                                      Empirical · N={rule.sample_size}
                                    </span>
                                  ) : (
                                    <span className="text-theme-dim">Prior · N={rule.sample_size}</span>
                                  )}
                                </td>
                                <td className="py-2 px-2 whitespace-nowrap text-theme-main font-medium">
                                  {rule.goal_scale.toFixed(2)}× / {rule.home_adv_scale.toFixed(2)}×
                                </td>
                                <td className="py-2 px-2 whitespace-nowrap text-theme-sub">
                                  {(rule.empirical_draw_rate * 100).toFixed(0)}% · V_L{' '}
                                  {rule.volatility_coefficient.toFixed(2)}
                                </td>
                                <td className="py-2 px-2 whitespace-nowrap">
                                  <span className="text-theme-primary font-semibold">
                                    ≥{Math.round(rule.straight_1x2_min_prob * 100)}%
                                  </span>{' '}
                                  <span className="text-theme-dim">
                                    · Skip &lt;{Math.round(rule.min_actionable_prob * 100)}% · D≥{rule.min_team_depth}
                                  </span>
                                </td>
                                <td className="py-2 px-3 text-right whitespace-nowrap">
                                  {rule.historical_hit_rate !== undefined && rule.settled_predictions_count > 0 ? (
                                    <span
                                      className={`font-semibold ${
                                        rule.historical_hit_rate >= 0.65
                                          ? 'text-theme-success'
                                          : rule.historical_hit_rate < 0.5
                                          ? 'text-theme-danger'
                                          : 'text-theme-main'
                                      }`}
                                    >
                                      {(rule.historical_hit_rate * 100).toFixed(1)}%{' '}
                                      <span className="text-theme-dim font-normal">
                                        ({rule.settled_predictions_count})
                                      </span>
                                    </span>
                                  ) : (
                                    <span className="text-theme-dim">—</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                      {filteredLeagueRules.length > 20 && (
                        <div className="px-3 py-1.5 text-2xs text-theme-dim border-t border-theme-subdued bg-theme-card-elevated flex items-center justify-between gap-2">
                          <span>
                            Showing {showAllLeagueRules ? filteredLeagueRules.length : 20} of {filteredLeagueRules.length} leagues.
                          </span>
                          <button
                            type="button"
                            onClick={() => setShowAllLeagueRules((v) => !v)}
                            className="text-theme-main hover:underline font-medium cursor-pointer"
                          >
                            {showAllLeagueRules ? 'Show top 20' : `Show all ${filteredLeagueRules.length}`}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </Card>
          )}
        </div>
      )}

      {/* Persisted Wilson Lower-Bound Top Winning & Most Losing Leagues Inspector */}
      {isLoadDataEnabled && ((persistedRankings?.totalLeagues ?? 0) > 0 || topWinningLeagues.length > 0 || mostLosingLeagues.length > 0) && (
        <div className="space-y-2">
          {(importedEvaluation || !(calibrationTelemetry && (calibrationTelemetry.settledCount > 0 || calibrationTelemetry.wfEce !== undefined)) && leagueRules.length === 0) && (
            <div className="px-3 py-2 rounded-xl bg-theme-card border border-theme-subdued flex items-center justify-between gap-2 flex-wrap text-xs tabular-nums text-theme-sub">
              <div className="flex items-center gap-1.5 font-medium text-theme-main">
                <Trophy className="w-3.5 h-3.5 text-theme-success shrink-0" />
                <span>Top Winning &amp; Most Losing Leagues (Wilson Rank)</span>
              </div>
              <button
                type="button"
                onClick={() => setShowWinLossPanel((v) => !v)}
                aria-expanded={showWinLossPanel}
                className="h-[1.5rem] px-2 rounded-lg bg-theme-subtle hover:bg-theme-card-elevated border border-theme-subdued text-theme-main text-xs font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                <span>
                  Win/Loss Rankings ({persistedRankings?.topWinningCount ?? topWinningLeagues.length}/
                  {persistedRankings?.mostLosingCount ?? mostLosingLeagues.length})
                </span>
                <ChevronDown
                  className={`w-3.5 h-3.5 text-theme-sub transition-transform duration-150 ${
                    showWinLossPanel ? 'rotate-180' : ''
                  }`}
                />
              </button>
            </div>
          )}

          {showWinLossPanel && (
            <Card radius="2xl" className="overflow-hidden">
                <div className="px-3 py-2.5 bg-theme-card-elevated border-b border-theme-subdued flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                      <span className="text-xs font-semibold text-theme-main">
                        Win / Loss League Rankings Inspector
                      </span>
                      <span className="text-2xs text-theme-sub tabular-nums">
                        {persistedRankings?.topWinningCount ?? 0} Top Winning ·{' '}
                        {persistedRankings?.mostLosingCount ?? 0} Most Losing ·{' '}
                        {persistedRankings?.totalLeagues ?? 0} Tracked
                        {(persistedRankings?.importedLeaguesCount ?? 0) > 0 &&
                          ` · ${persistedRankings?.importedLeaguesCount} Imported`}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                      {(persistedRankings?.importedLeaguesCount ?? 0) > 0 && (
                        <Button
                          size="xs"
                          variant="subtle"
                          onClick={() => void handleClearImportedWinLossOutcomes()}
                          disabled={isClearingImportedWinLoss || isRecomputingWinLoss}
                          title="Remove imported file outcomes and keep database-settled league rankings only"
                        >
                          <Trash2 className="w-3 h-3" />
                          <span>{isClearingImportedWinLoss ? 'Clearing...' : 'Clear Imported'}</span>
                        </Button>
                      )}
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => void handleRecomputeWinLossRankings()}
                        disabled={isRecomputingWinLoss || isClearingImportedWinLoss}
                        title="Reconcile settled database matches and recompute Wilson lower-bound rankings"
                      >
                        <RefreshCw className={`w-3 h-3 ${isRecomputingWinLoss ? 'animate-spin' : ''}`} />
                        <span>{isRecomputingWinLoss ? 'Ranking...' : 'Recompute Rankings'}</span>
                      </Button>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 flex-wrap">
                    <SegmentedTabs<'TOP_WINNING' | 'MOST_LOSING' | 'ALL'>
                      items={[
                        {
                          id: 'TOP_WINNING',
                          label: 'Top Winning',
                          count: persistedRankings?.topWinningCount ?? 0,
                        },
                        {
                          id: 'MOST_LOSING',
                          label: 'Most Losing',
                          count: persistedRankings?.mostLosingCount ?? 0,
                        },
                        {
                          id: 'ALL',
                          label: 'All Tracked',
                          count: persistedRankings?.totalLeagues ?? 0,
                        },
                      ]}
                      value={winLossPanelTab}
                      onChange={setWinLossPanelTab}
                      variant="subtle"
                      size="xs"
                      ariaLabel="Switch league performance ranking tier"
                    />
                    <Input
                      inputSize="sm"
                      surface="card"
                      containerClassName="flex-1 min-w-[11rem]"
                      value={winLossPanelSearch}
                      onChange={(e) => setWinLossPanelSearch(e.target.value)}
                      onClear={() => setWinLossPanelSearch('')}
                      placeholder="Search ranked league or country..."
                      leftIcon={<Search className="w-3.5 h-3.5" />}
                    />
                  </div>
                </div>

                {filteredPersistedRankings.length === 0 ? (
                  <div className="px-4 py-6 text-center text-xs text-theme-sub">
                    {(persistedRankings?.totalLeagues ?? 0) === 0
                      ? 'No settled league rankings persisted yet. Run Recompute Rankings or import an evaluation file.'
                      : 'No ranked leagues match your active tab or search query.'}
                  </div>
                ) : (
                  <div className="overflow-x-auto max-h-[22rem]">
                    <table className="w-full text-left border-collapse text-xs tabular-nums">
                      <thead className="sticky top-0 z-10 bg-theme-card-elevated border-b border-theme-subdued text-2xs font-semibold text-theme-sub uppercase tracking-wide">
                        <tr>
                          <th className="py-2 px-3">Rank</th>
                          <th className="py-2 px-2">League</th>
                          <th className="py-2 px-2">DB W-L</th>
                          <th className="py-2 px-2">Imported W-L</th>
                          <th className="py-2 px-2">Combined</th>
                          <th className="py-2 px-2 text-right">Win / Loss %</th>
                          <th className="py-2 px-3 text-right">Wilson LB</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-subdued)]">
                        {(showAllPersistedRankings ? filteredPersistedRankings : filteredPersistedRankings.slice(0, 20)).map((row) => {
                          const matchingOption = leagueOptions.find(
                            (opt) =>
                              opt.value === row.leagueName.toLowerCase() ||
                              isFavoriteLeagueMatch(
                                { code: row.leagueCode, name: row.leagueName, country: row.country },
                                opt.code,
                                opt.name
                              )
                          );
                          const displayRate = row.isMostLosing ? row.lossRate : row.winRate;
                          const displayWilson = row.isMostLosing ? row.lossWilsonScore : row.wilsonScore;
                          return (
                            <tr
                              key={row.leagueKey}
                              onClick={() => {
                                if (matchingOption) {
                                  setSelectedLeague(matchingOption.value);
                                  setCurrentPage(1);
                                }
                              }}
                              className={`transition-colors ${
                                matchingOption
                                  ? 'hover:bg-theme-subtle cursor-pointer'
                                  : 'hover:bg-theme-subtle'
                              }`}
                              title={
                                matchingOption
                                  ? `Click to filter history to ${row.leagueName}`
                                  : row.leagueName
                              }
                            >
                              <td className="py-2 px-3 whitespace-nowrap">
                                {row.isTopWinning ? (
                                  <Badge variant="success" size="xs">
                                    Top #{row.topWinningRank}
                                  </Badge>
                                ) : row.isMostLosing ? (
                                  <Badge variant="danger" size="xs">
                                    Losing #{row.mostLosingRank}
                                  </Badge>
                                ) : (
                                  <span className="text-theme-dim">—</span>
                                )}
                              </td>
                              <td className="py-2 px-2 min-w-[10rem]">
                                <div className="font-medium text-theme-main truncate max-w-[15rem]">
                                  {row.leagueName}
                                </div>
                                <div className="text-2xs text-theme-dim">
                                  {row.leagueCode}
                                  {row.country ? ` · ${row.country}` : ''}
                                </div>
                              </td>
                              <td className="py-2 px-2 whitespace-nowrap text-theme-sub">
                                {row.dbWon}W-{row.dbLost}L
                              </td>
                              <td className="py-2 px-2 whitespace-nowrap text-theme-sub">
                                {row.importedWon + row.importedLost > 0
                                  ? `${row.importedWon}W-${row.importedLost}L`
                                  : '—'}
                              </td>
                              <td className="py-2 px-2 whitespace-nowrap font-medium text-theme-main">
                                {row.totalWon}W-{row.totalLost}L{' '}
                                <span className="text-theme-dim font-normal">({row.settledCount})</span>
                              </td>
                              <td className="py-2 px-2 text-right whitespace-nowrap font-semibold">
                                <span
                                  className={
                                    row.isTopWinning
                                      ? 'text-theme-success'
                                      : row.isMostLosing
                                      ? 'text-theme-danger'
                                      : 'text-theme-main'
                                  }
                                >
                                  {displayRate.toFixed(1)}% {row.isMostLosing ? 'loss' : 'win'}
                                </span>
                              </td>
                              <td className="py-2 px-3 text-right whitespace-nowrap text-theme-sub">
                                {(displayWilson * 100).toFixed(1)}%
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    {filteredPersistedRankings.length > 20 && (
                      <div className="px-3 py-1.5 text-2xs text-theme-dim border-t border-theme-subdued bg-theme-card-elevated flex items-center justify-between gap-2">
                        <span>
                          Showing {showAllPersistedRankings ? filteredPersistedRankings.length : 20} of {filteredPersistedRankings.length} leagues.
                        </span>
                        <button
                          type="button"
                          onClick={() => setShowAllPersistedRankings((v) => !v)}
                          className="text-theme-main hover:underline font-medium cursor-pointer"
                        >
                          {showAllPersistedRankings ? 'Show top 20' : `Show all ${filteredPersistedRankings.length}`}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </Card>
          )}
        </div>
      )}

      {/* Loading, Error, Empty States or Paginated History List */}
      {!importedEvaluation && isLoading && history.length === 0 ? (
        <LoadingState label="Loading historical predictions..." minHeight="min-h-[11.25rem]" />
      ) : !importedEvaluation && loadError && history.length === 0 ? (
        <EmptyState
          icon={<AlertTriangle className="w-5 h-5 text-theme-danger" />}
          title="Could not load historical predictions"
          description={loadError}
          actions={
            <Button variant="primary" size="sm" onClick={() => void fetchHistory(true)}>
              <span>Retry</span>
            </Button>
          }
          minHeight="min-h-[9.75rem]"
        />
      ) : !importedEvaluation && history.length === 0 ? (
        <EmptyState
          icon={<BarChart3 className="w-5 h-5" />}
          title="No prediction history found"
          minHeight="min-h-[9.75rem]"
        />
      ) : filteredRows.length === 0 ? (
        <EmptyState
          icon={<Filter className="w-5 h-5" />}
          title="No matching predictions found"
          minHeight="min-h-[9.75rem]"
        />
      ) : (
        <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
          <div className="divide-y divide-[var(--border-subdued)]">
            {paginatedRows.map((row) => (
              <HistoryMatchRow
                key={row.rowKey}
                row={row}
                activeMarketCategory={marketCategory}
                isExpanded={Boolean(expandedRowKeys[row.rowKey])}
                onToggleExpand={toggleRowExpanded}
                isFavoriteLeague={isLeagueFavorited(row.leagueCode, row.leagueLabel, favorites)}
                onToggleFavoriteLeague={handleToggleRowFavoriteLeague}
                onSelectFixtureDetail={onSelectDetail}
              />
            ))}
          </div>

          <PaginationBar
            embedded
            currentPage={safePage}
            totalPages={totalPages}
            totalItems={totalItems}
            startIndex={startIndexDisplay}
            endIndex={endIndexDisplay}
            pageSize={pageSize}
            pageSizeOptions={[10, 25, 50, 100]}
            onPageChange={(page) => setCurrentPage(page)}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setCurrentPage(1);
            }}
          />
        </Card>
      )}
        </>
      )}
    </div>
  );
});
