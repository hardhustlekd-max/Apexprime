import React, { useCallback, useDeferredValue, useMemo, useState } from 'react';
import {
  BarChart3,
  ChevronDown,
  Download,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import { Fixture } from '../core/types.js';
import {
  HistoryMarketCategory,
  HISTORY_MARKET_CATEGORIES,
  SPECIFIC_MARKET_OPTIONS_BY_CATEGORY,
  evaluateFixtureForMarketFilter,
  getGenericMarketLabel,
  isDisallowedMarketKey,
  normalizeMarketKey,
} from '../core/marketEvaluator.js';
import { normalizeDateStr } from '../core/dateUtils.js';
import {
  BinWidth,
  CALIBRATION_CATEGORIES,
  ComputedCalibrationBucket,
  PredictionScope,
  RangeScope,
  computeCalibrationBuckets,
  computeMacroCalibrationStats,
} from '../core/calibrationMetrics.js';
import { usePersistedState } from '../core/workspacePersistence.js';
import {
  Button,
  Card,
  EmptyState,
  Input,
  PaginationBar,
  SectionHeader,
  Select,
  TeamName,
} from './ui/index.js';
import { CalibrationCurveChart } from './CalibrationCurveChart.js';

export interface MarketProbabilityCalibrationSectionProps {
  fixtures: Fixture[];
  importedEvaluation?: any | null;
  onSelectDetail?: (fixture: Fixture) => void;
  isLoadDataEnabled?: boolean;
  isLoadDataBlocked?: boolean;
}

export interface CalibratedPredictionItem {
  id: string;
  fixtureId: string;
  homeTeam: string;
  awayTeam: string;
  league: string;
  leagueName: string;
  matchDate: string;
  kickOffTime: string;
  homeScore: number;
  awayScore: number;
  marketKey: string;
  marketName: string;
  marketCategory: Exclude<HistoryMarketCategory, 'ALL'>;
  probability: number;
  melbetOdds?: number;
  outcome: 'WON' | 'LOST' | 'VOID';
  isTopPick: boolean;
  fixture: Fixture;
}

export type CalibrationBucket = ComputedCalibrationBucket<CalibratedPredictionItem>;

const CATEGORY_NAMES: Record<HistoryMarketCategory, string> = {
  ALL: 'All Markets',
  COMBOS: 'Combo Bets',
  '1X2': '1X2 Winner',
  DOUBLE_CHANCE: 'Double Chance',
  OVER_UNDER: 'Over / Under',
  BTTS: 'Both Teams Score',
  TEAM_GOALS: 'Team Goals',
  SPECIALS: 'Specials',
};

const LEAGUE_CODE_LABELS: Record<string, string> = {
  e0: 'Premier League',
  e1: 'Championship',
  e2: 'League One',
  e3: 'League Two',
  sp1: 'La Liga',
  sp2: 'La Liga 2',
  i1: 'Serie A',
  i2: 'Serie B',
  d1: 'Bundesliga',
  d2: '2. Bundesliga',
  f1: 'Ligue 1',
  f2: 'Ligue 2',
  n1: 'Eredivisie',
  p1: 'Primeira Liga',
  b1: 'Pro League',
  t1: 'Super Lig',
  sc0: 'Scottish Prem',
  g1: 'Super League',
  cl: 'Champions League',
  el: 'Europa League',
};

function formatDisplayLeague(code: string, name: string): string {
  const cleanedName = (name || '').trim();
  const codeKey = (code || cleanedName).trim().toLowerCase();
  if (cleanedName && cleanedName.toLowerCase() !== codeKey && cleanedName.length > 3) {
    return cleanedName;
  }
  return LEAGUE_CODE_LABELS[codeKey] || cleanedName || code || 'International';
}

function getToneTextClass(tone: CalibrationBucket['calibrationTone']): string {
  if (tone === 'success' || tone === 'accent') return 'text-theme-success';
  if (tone === 'warning') return 'text-theme-warning';
  if (tone === 'danger') return 'text-theme-danger';
  return 'text-theme-dim';
}

export const MarketProbabilityCalibrationSection: React.FC<MarketProbabilityCalibrationSectionProps> = React.memo(({
  fixtures,
  importedEvaluation,
  onSelectDetail,
  isLoadDataEnabled = true,
  isLoadDataBlocked = false,
}) => {
  // Persisted view configuration
  const [rangeScope, setRangeScope] = usePersistedState<RangeScope>(
    'calib.rangeScope',
    'ACTIONABLE'
  );
  const [binWidth, setBinWidth] = usePersistedState<BinWidth>('calib.binWidth', '10');
  const [predictionScope, setPredictionScope] = usePersistedState<PredictionScope>(
    'calib.predictionScope',
    'ALL_GENERAL'
  );
  const [marketCategory, setMarketCategory] = usePersistedState<HistoryMarketCategory>(
    'calib.marketCategory',
    'ALL'
  );
  const [specificMarket, setSpecificMarket] = usePersistedState<string>(
    'calib.specificMarket',
    'AUTO'
  );
  const [selectedLeague, setSelectedLeague] = usePersistedState<string>('calib.selectedLeague', 'ALL');
  const [searchQuery, setSearchQuery] = usePersistedState<string>('calib.searchQuery', '');
  const deferredSearchQuery = useDeferredValue(searchQuery);

  // Drill-down & expanded range state
  const [expandedBucketId, setExpandedBucketId] = useState<string | null>(null);
  const [drillDownCategory, setDrillDownCategory] = useState<HistoryMarketCategory>('ALL');
  const [drillDownPage, setDrillDownPage] = useState<number>(1);
  const [drillDownPageSize, setDrillDownPageSize] = useState<number>(15);

  const handleToggleBucket = useCallback((bucketId: string) => {
    setExpandedBucketId((prev) => (prev === bucketId ? null : bucketId));
    setDrillDownPage(1);
    setDrillDownCategory('ALL');
  }, []);

  const hasActiveFilters =
    predictionScope !== 'ALL_GENERAL' ||
    rangeScope !== 'ACTIONABLE' ||
    binWidth !== '10' ||
    marketCategory !== 'ALL' ||
    specificMarket !== 'AUTO' ||
    selectedLeague !== 'ALL' ||
    searchQuery.trim().length > 0;

  const handleResetFilters = useCallback(() => {
    setPredictionScope('ALL_GENERAL');
    setRangeScope('ACTIONABLE');
    setBinWidth('10');
    setMarketCategory('ALL');
    setSpecificMarket('AUTO');
    setSelectedLeague('ALL');
    setSearchQuery('');
    setExpandedBucketId(null);
    setDrillDownCategory('ALL');
    setDrillDownPage(1);
  }, [
    setPredictionScope,
    setRangeScope,
    setBinWidth,
    setMarketCategory,
    setSpecificMarket,
    setSelectedLeague,
    setSearchQuery,
  ]);

  // 1. Flatten all evaluated market predictions from finished fixtures
  const allEvaluatedPredictions = useMemo<CalibratedPredictionItem[]>(() => {
    if (isLoadDataBlocked || (!isLoadDataEnabled && (!fixtures || fixtures.length === 0) && !importedEvaluation)) {
      return [];
    }

    const items: CalibratedPredictionItem[] = [];

    const processFixture = (f: Fixture) => {
      const hasScore =
        f.score?.home !== undefined &&
        f.score?.home !== null &&
        f.score?.away !== undefined &&
        f.score?.away !== null &&
        Number.isFinite(Number(f.score.home)) &&
        Number.isFinite(Number(f.score.away));

      if (!hasScore) return;
      const hG = Number(f.score!.home);
      const aG = Number(f.score!.away);

      const res = evaluateFixtureForMarketFilter(f, 'ALL', 'AUTO');
      const authKey = res.pickKey ? normalizeMarketKey(res.pickKey) : '';
      const displayLeague = formatDisplayLeague(f.league || '', f.leagueName || '');

      for (const m of res.allEvaluatedMarkets) {
        if (isDisallowedMarketKey(m.key)) continue;
        const prob = Number(m.probability ?? 0);
        if (!Number.isFinite(prob) || prob <= 0.01 || prob >= 0.999) continue;

        const outcome = m.outcome as 'WON' | 'LOST' | 'VOID';
        if (outcome !== 'WON' && outcome !== 'LOST' && outcome !== 'VOID') continue;

        const isTop = Boolean(authKey && normalizeMarketKey(m.key) === authKey);

        items.push({
          id: `${f.id}_${m.key}`,
          fixtureId: f.id,
          homeTeam: f.homeTeam,
          awayTeam: f.awayTeam,
          league: f.league || '',
          leagueName: displayLeague,
          matchDate: normalizeDateStr(f.matchDate),
          kickOffTime: f.kickOffTime || 'FT',
          homeScore: hG,
          awayScore: aG,
          marketKey: m.key,
          marketName: m.name || getGenericMarketLabel(m.key, f.homeTeam, f.awayTeam),
          marketCategory: m.category,
          probability: prob,
          melbetOdds: m.marketOdds,
          outcome,
          isTopPick: isTop,
          fixture: f,
        });
      }
    };

    if (importedEvaluation && Array.isArray(importedEvaluation.evaluated)) {
      for (const item of importedEvaluation.evaluated) {
        if (item.homeScore === null || item.awayScore === null) continue;
        const synthFixture: Fixture = {
          id: item.fixtureId,
          providerId: 'IMPORTED',
          league: item.league,
          leagueName: item.leagueName,
          homeTeam: item.homeTeam,
          awayTeam: item.awayTeam,
          matchDate: item.matchDate,
          kickOffTime: item.kickOffTime,
          status: 'FINISHED',
          score: { home: Number(item.homeScore), away: Number(item.awayScore) },
          prediction: {
            homeWinProb: item.homeWinProb,
            drawProb: item.drawProb,
            awayWinProb: item.awayWinProb,
            over15Prob: item.over15Prob,
            over25Prob: item.over25Prob,
            over35Prob: item.over35Prob,
            bttsProb: item.bttsProb,
            topCorrectScores: [],
            probabilityMatrix: [],
            mostLikelyOutcome: item.tipKey
              ? { marketKey: item.tipKey, selection: item.tipName, probability: item.tipProb || 0, commentary: item.tipName || '' }
              : undefined,
          } as any,
          markets: item.markets,
          marketOdds: item.marketOdds,
        };
        processFixture(synthFixture);
      }
    } else if (Array.isArray(fixtures)) {
      for (const f of fixtures) {
        processFixture(f);
      }
    }

    return items;
  }, [fixtures, importedEvaluation, isLoadDataEnabled, isLoadDataBlocked]);

  // Available leagues for the league filter
  const availableLeagues = useMemo(() => {
    const map = new Map<string, { code: string; name: string; count: number }>();
    for (const p of allEvaluatedPredictions) {
      const code = p.league;
      const name = p.leagueName;
      const key = (code || name).toLowerCase();
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(key, { code, name, count: 1 });
      }
    }
    return Array.from(map.values()).sort((a, b) => b.count - a.count);
  }, [allEvaluatedPredictions]);

  // 2. Filter predictions
  const filteredPredictions = useMemo<CalibratedPredictionItem[]>(() => {
    const q = deferredSearchQuery.trim().toLowerCase();
    const cat = marketCategory;
    const spec = specificMarket !== 'AUTO' ? normalizeMarketKey(specificMarket) : null;
    const isTopOnly = predictionScope === 'TOP_RECOMMENDED';
    const targetLeague = selectedLeague.trim().toLowerCase();

    return allEvaluatedPredictions.filter((item) => {
      if (isTopOnly && !item.isTopPick) return false;
      if (cat !== 'ALL' && item.marketCategory !== cat) return false;
      if (spec && normalizeMarketKey(item.marketKey) !== spec) return false;

      if (targetLeague !== 'all') {
        const itemCode = (item.league || '').toLowerCase();
        const itemName = (item.leagueName || '').toLowerCase();
        if (itemCode !== targetLeague && itemName !== targetLeague) return false;
      }

      if (q) {
        const hay = `${item.homeTeam} ${item.awayTeam} ${item.leagueName} ${item.marketName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }

      return true;
    });
  }, [
    allEvaluatedPredictions,
    predictionScope,
    marketCategory,
    specificMarket,
    selectedLeague,
    deferredSearchQuery,
  ]);

  // 3. Single-pass bucket computation & macro metrics
  const calibrationBuckets = useMemo<CalibrationBucket[]>(
    () => computeCalibrationBuckets(filteredPredictions, binWidth, rangeScope),
    [filteredPredictions, binWidth, rangeScope]
  );

  const macroStats = useMemo(
    () => computeMacroCalibrationStats(calibrationBuckets),
    [calibrationBuckets]
  );

  // 4. Active drill-down bucket items
  const activeDrillDownBucket = useMemo(() => {
    if (!expandedBucketId) return null;
    return calibrationBuckets.find((b) => b.id === expandedBucketId) || null;
  }, [expandedBucketId, calibrationBuckets]);

  const drillDownFilteredItems = useMemo(() => {
    if (!activeDrillDownBucket) return [];
    const list = activeDrillDownBucket.predictions;
    if (drillDownCategory === 'ALL') return list;
    return list.filter((p) => p.marketCategory === drillDownCategory);
  }, [activeDrillDownBucket, drillDownCategory]);

  const drillDownTotalItems = drillDownFilteredItems.length;
  const drillDownTotalPages = Math.max(1, Math.ceil(drillDownTotalItems / drillDownPageSize));
  const safeDrillDownPage = Math.min(drillDownPage, drillDownTotalPages);
  const drillDownStartIdx = (safeDrillDownPage - 1) * drillDownPageSize;
  const paginatedDrillDownItems = drillDownFilteredItems.slice(
    drillDownStartIdx,
    drillDownStartIdx + drillDownPageSize
  );

  // CSV export handler
  const handleExportCalibrationCSV = useCallback(() => {
    if (calibrationBuckets.length === 0) return;

    const headers = [
      'Probability Range',
      'Min Prob',
      'Max Prob',
      'Total Predictions',
      'Won',
      'Lost',
      'Void',
      'Settled',
      'Actual Hit Rate (%)',
      'Avg Predicted Prob (%)',
      'Calibration Delta (%)',
      'Avg Melbet Odds',
      'Flat ROI (%)',
    ];

    const rows = calibrationBuckets.map((b) => [
      `"${b.rangeLabel}"`,
      b.minProb.toFixed(2),
      b.maxProb.toFixed(2),
      b.sampleCount,
      b.wonCount,
      b.lostCount,
      b.voidCount,
      b.settledCount,
      b.actualHitRate.toFixed(2),
      b.avgPredictedProb.toFixed(2),
      b.calibrationDelta.toFixed(2),
      b.avgOdds > 0 ? b.avgOdds.toFixed(2) : 'N/A',
      b.oddsSampleCount > 0 ? `${b.flatRoiPct.toFixed(2)}%` : 'N/A',
    ]);

    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute(
      'download',
      `market_accuracy_ranges_${marketCategory.toLowerCase()}_${new Date().toISOString().slice(0, 10)}.csv`
    );
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [calibrationBuckets, marketCategory]);

  const eceStatusLabel =
    macroStats.totalSettled === 0
      ? 'No settled data'
      : macroStats.ecePct <= 3.5
      ? 'Tightly calibrated'
      : macroStats.ecePct <= 6.0
      ? 'Good reliability'
      : 'Moderate drift';

  const eceToneClass =
    macroStats.totalSettled === 0
      ? 'text-theme-dim'
      : macroStats.ecePct <= 3.5
      ? 'text-theme-success'
      : macroStats.ecePct <= 6.0
      ? 'text-theme-info'
      : 'text-theme-warning';

  const colSpanCount = macroStats.hasOddsData ? 7 : 6;

  // Render shared drill-down panel content (used identically in desktop & mobile layouts)
  const renderDrillDownContent = (bucket: CalibrationBucket) => {
    const activeCatStats = CALIBRATION_CATEGORIES.map((catKey) => ({
      catKey,
      stats: bucket.byCategory[catKey],
    })).filter(({ stats }) => stats && stats.count > 0);

    return (
      <div className="bg-theme-subtle/50 border-t border-theme-subdued px-3.5 sm:px-4 py-3.5 space-y-3 w-full min-w-0">
        {/* Drill-Down Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-theme-subdued min-w-0">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-theme-main flex items-center gap-2 flex-wrap">
              <span>{bucket.rangeLabel} breakdown</span>
              <span className="text-xs font-normal text-theme-sub tabular-nums">
                {bucket.sampleCount.toLocaleString()} predictions · {bucket.wonCount.toLocaleString()}W–{bucket.lostCount.toLocaleString()}L
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            <Select
              selectSize="xs"
              surface="card"
              value={drillDownCategory}
              onChange={(e) => {
                setDrillDownCategory(e.target.value as HistoryMarketCategory);
                setDrillDownPage(1);
              }}
              aria-label="Filter drill-down by market category"
              options={[
                { value: 'ALL', label: 'All categories' },
                ...activeCatStats.map(({ catKey, stats }) => ({
                  value: catKey,
                  label: `${CATEGORY_NAMES[catKey]} (${stats.count})`,
                })),
              ]}
            />
            <button
              type="button"
              onClick={() => setExpandedBucketId(null)}
              aria-label={`Close ${bucket.rangeLabel} breakdown`}
              className="h-[1.625rem] px-2 rounded-lg text-xs font-medium text-theme-sub hover:text-theme-main hover:bg-theme-card border border-theme-subdued inline-flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap shrink-0"
            >
              <X className="w-3 h-3" />
              <span>Close</span>
            </button>
          </div>
        </div>

        {/* Category Filter Buttons (single-level flat surface, clickable) */}
        {activeCatStats.length > 0 && (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2">
            {activeCatStats.map(({ catKey, stats }) => {
              const isSelected = drillDownCategory === catKey;
              return (
                <button
                  key={catKey}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => {
                    setDrillDownCategory((prev) => (prev === catKey ? 'ALL' : catKey));
                    setDrillDownPage(1);
                  }}
                  className={`px-3 py-2 rounded-xl border text-left transition-colors cursor-pointer min-w-0 ${
                    isSelected
                      ? 'bg-theme-card-elevated border-theme-primary'
                      : 'bg-theme-card border-theme-subdued hover:bg-theme-card-elevated'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span className="text-xs font-medium text-theme-sub truncate">
                      {CATEGORY_NAMES[catKey]}
                    </span>
                    <span className="text-sm font-bold text-theme-main tabular-nums shrink-0">
                      {stats.hitRate.toFixed(1)}%
                    </span>
                  </div>
                  <div className="text-2xs text-theme-dim tabular-nums mt-0.5">
                    {stats.won.toLocaleString()}W–{stats.lost.toLocaleString()}L · {stats.count.toLocaleString()} bets
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {/* Matching Match Predictions List (hairline-divided, zero overflow) */}
        <div className="border-t border-theme-subdued pt-1 min-w-0">
          <div className="flex items-center justify-between py-1.5 text-2xs font-medium text-theme-dim">
            <span>Match predictions in this band</span>
            <span className="tabular-nums">{drillDownTotalItems.toLocaleString()} matches</span>
          </div>

          <div className="divide-y divide-[var(--border-subdued)] max-h-80 overflow-y-auto pr-1">
            {paginatedDrillDownItems.length === 0 ? (
              <div className="py-6 text-center text-xs text-theme-sub">
                No predictions match this category in {bucket.rangeLabel}.
              </div>
            ) : (
              paginatedDrillDownItems.map((pred) => {
                const outcomeText =
                  pred.outcome === 'WON' ? 'Hit' : pred.outcome === 'LOST' ? 'Miss' : 'Void';
                const outcomeClass =
                  pred.outcome === 'WON'
                    ? 'text-theme-success'
                    : pred.outcome === 'LOST'
                    ? 'text-theme-danger'
                    : 'text-theme-dim';

                const rowContent = (
                  <>
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium text-theme-main truncate">
                        <span>
                          <TeamName
                            name={pred.homeTeam}
                            leagueCode={pred.fixture?.league}
                            leagueName={pred.leagueName}
                            fixtureId={pred.fixture?.id}
                            disabled
                          />{' '}
                          <span className="text-theme-sub font-normal">vs</span>{' '}
                          <TeamName
                            name={pred.awayTeam}
                            leagueCode={pred.fixture?.league}
                            leagueName={pred.leagueName}
                            fixtureId={pred.fixture?.id}
                            disabled
                          />
                        </span>
                        <span className="ml-2 text-xs font-semibold text-theme-sub tabular-nums">
                          {pred.homeScore}–{pred.awayScore}
                        </span>
                      </div>
                      <div className="text-2xs text-theme-dim truncate mt-0.5">
                        {pred.leagueName} · {pred.matchDate}
                        {pred.isTopPick ? ' · Top pick' : ''}
                      </div>
                    </div>

                    <div className="flex items-center gap-3 shrink-0 tabular-nums text-right">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-theme-main whitespace-nowrap">
                          {pred.marketName}
                        </div>
                        <div className="text-2xs text-theme-sub whitespace-nowrap">
                          {(pred.probability * 100).toFixed(1)}%
                          {pred.melbetOdds ? ` · @${pred.melbetOdds.toFixed(2)}` : ''}
                        </div>
                      </div>
                      <span className={`text-xs font-semibold w-9 text-right whitespace-nowrap ${outcomeClass}`}>
                        {outcomeText}
                      </span>
                    </div>
                  </>
                );

                return onSelectDetail ? (
                  <div
                    key={pred.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => onSelectDetail(pred.fixture)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectDetail(pred.fixture);
                      }
                    }}
                    className="w-full py-2.5 flex items-center justify-between gap-3 text-left hover:bg-theme-card/60 transition-colors cursor-pointer rounded-md px-1.5 -mx-1.5 min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                  >
                    {rowContent}
                  </div>
                ) : (
                  <div
                    key={pred.id}
                    className="py-2.5 flex items-center justify-between gap-3 min-w-0"
                  >
                    {rowContent}
                  </div>
                );
              })
            )}
          </div>

          {drillDownTotalPages > 1 && (
            <div className="pt-2 border-t border-theme-subdued mt-1">
              <PaginationBar
                embedded
                currentPage={safeDrillDownPage}
                totalPages={drillDownTotalPages}
                totalItems={drillDownTotalItems}
                startIndex={drillDownStartIdx + 1}
                endIndex={Math.min(drillDownStartIdx + drillDownPageSize, drillDownTotalItems)}
                pageSize={drillDownPageSize}
                pageSizeOptions={[15, 30, 50]}
                onPageChange={setDrillDownPage}
                onPageSizeChange={(sz) => {
                  setDrillDownPageSize(sz);
                  setDrillDownPage(1);
                }}
                itemLabel="matches"
              />
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-3 font-sans w-full min-w-0">
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2">
        <div className="space-y-0.5 min-w-0">
          <SectionHeader title="Market Accuracy by % Range" size="md" />
          <p className="text-xs text-theme-sub">
            Actual hit rate vs predicted probability across evaluated bet markets.
          </p>
        </div>

        <Button
          variant="secondary"
          size="sm"
          onClick={handleExportCalibrationCSV}
          disabled={calibrationBuckets.length === 0}
          className="whitespace-nowrap shrink-0 self-start sm:self-auto"
          title="Export probability range accuracy table to CSV"
        >
          <Download className="w-3.5 h-3.5 shrink-0" />
          <span>Export CSV</span>
        </Button>
      </div>

      {/* 4-Tile Balanced KPI Strip (zero truncation, uniform vertical rhythm) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
        <div className="px-3.5 py-3 rounded-xl bg-theme-card border border-theme-subdued min-w-0">
          <div className="text-xs font-medium text-theme-dim">Predictions</div>
          <div className="text-xl font-bold text-theme-main tabular-nums leading-tight mt-1">
            {macroStats.totalPreds.toLocaleString()}
          </div>
          <div className="text-2xs text-theme-sub tabular-nums mt-0.5 truncate">
            {macroStats.totalSettled.toLocaleString()} settled · {macroStats.overallHitRate.toFixed(1)}% hit
          </div>
        </div>

        <div className="px-3.5 py-3 rounded-xl bg-theme-card border border-theme-subdued min-w-0">
          <div className="text-xs font-medium text-theme-dim">50%+ Hit Rate</div>
          <div
            className={`text-xl font-bold tabular-nums leading-tight mt-1 ${
              macroStats.actionableSettled === 0
                ? 'text-theme-dim'
                : macroStats.actionableHitRate >= 60
                ? 'text-theme-success'
                : 'text-theme-main'
            }`}
          >
            {macroStats.actionableSettled > 0 ? `${macroStats.actionableHitRate.toFixed(1)}%` : '—'}
          </div>
          <div className="text-2xs text-theme-sub tabular-nums mt-0.5 truncate">
            {macroStats.actionableSettled > 0
              ? `${macroStats.actionableWon.toLocaleString()} of ${macroStats.actionableSettled.toLocaleString()} won`
              : 'No 50%+ picks'}
          </div>
        </div>

        <div className="px-3.5 py-3 rounded-xl bg-theme-card border border-theme-subdued min-w-0">
          <div className="text-xs font-medium text-theme-dim">70%+ Hit Rate</div>
          <div
            className={`text-xl font-bold tabular-nums leading-tight mt-1 ${
              macroStats.highConfSettled === 0
                ? 'text-theme-dim'
                : macroStats.highConfHitRate >= 70
                ? 'text-theme-success'
                : 'text-theme-info'
            }`}
          >
            {macroStats.highConfSettled > 0 ? `${macroStats.highConfHitRate.toFixed(1)}%` : '—'}
          </div>
          <div className="text-2xs text-theme-sub tabular-nums mt-0.5 truncate">
            {macroStats.highConfSettled > 0
              ? `${macroStats.highConfWon.toLocaleString()} of ${macroStats.highConfSettled.toLocaleString()} won`
              : 'No 70%+ picks'}
          </div>
        </div>

        <div className="px-3.5 py-3 rounded-xl bg-theme-card border border-theme-subdued min-w-0">
          <div className="text-xs font-medium text-theme-dim">Calibration Error</div>
          <div className={`text-xl font-bold tabular-nums leading-tight mt-1 ${eceToneClass}`}>
            {macroStats.totalSettled > 0 ? `±${macroStats.ecePct.toFixed(1)}%` : '—'}
          </div>
          <div className="text-2xs text-theme-sub tabular-nums mt-0.5 truncate">
            {macroStats.totalSettled > 0
              ? `${eceStatusLabel} · Brier ${macroStats.brierScore.toFixed(3)}`
              : 'No settled data'}
          </div>
        </div>
      </div>

      {/* Unified Filter Toolbar */}
      <Card surface="default" padding="sm" radius="2xl" className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* Prediction Scope Segmented Toggle */}
          <div
            role="group"
            aria-label="Prediction scope"
            className="inline-flex rounded-xl bg-theme-subtle p-[0.1875rem] border border-theme-subdued shrink-0"
          >
            <button
              type="button"
              aria-pressed={predictionScope === 'ALL_GENERAL'}
              onClick={() => setPredictionScope('ALL_GENERAL')}
              className={`px-3 py-1 text-xs rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                predictionScope === 'ALL_GENERAL'
                  ? 'bg-theme-card text-theme-main border border-theme-subdued shadow-theme-sm font-semibold'
                  : 'border border-transparent text-theme-dim hover:text-theme-main font-medium'
              }`}
            >
              All Markets
            </button>
            <button
              type="button"
              aria-pressed={predictionScope === 'TOP_RECOMMENDED'}
              onClick={() => setPredictionScope('TOP_RECOMMENDED')}
              className={`px-3 py-1 text-xs rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                predictionScope === 'TOP_RECOMMENDED'
                  ? 'bg-theme-card text-theme-main border border-theme-subdued shadow-theme-sm font-semibold'
                  : 'border border-transparent text-theme-dim hover:text-theme-main font-medium'
              }`}
            >
              Top Pick Only
            </button>
          </div>

          {/* Right Controls: Range + Bin Step + Reset */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-theme-dim whitespace-nowrap">Range</span>
              <Select
                selectSize="sm"
                surface="card"
                value={rangeScope}
                onChange={(e) => setRangeScope(e.target.value as RangeScope)}
                aria-label="Filter probability range coverage"
                options={[
                  { value: 'ACTIONABLE', label: '50–100%' },
                  { value: 'HIGH_CONFIDENCE', label: '70–100%' },
                  { value: 'FULL', label: '0–100% Full' },
                ]}
              />
            </div>

            <div className="flex items-center gap-1.5">
              <span className="text-xs text-theme-dim whitespace-nowrap">Step</span>
              <div
                role="group"
                aria-label="Bucket step size"
                className="inline-flex rounded-xl bg-theme-subtle p-[0.1875rem] border border-theme-subdued shrink-0"
              >
                {(['10', '5'] as BinWidth[]).map((w) => (
                  <button
                    key={w}
                    type="button"
                    aria-pressed={binWidth === w}
                    onClick={() => {
                      setBinWidth(w);
                      setExpandedBucketId(null);
                    }}
                    className={`px-2.5 py-1 text-xs rounded-lg tabular-nums transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      binWidth === w
                        ? 'bg-theme-card text-theme-main border border-theme-subdued shadow-theme-sm font-semibold'
                        : 'border border-transparent text-theme-dim hover:text-theme-main font-medium'
                    }`}
                  >
                    {w}%
                  </button>
                ))}
              </div>
            </div>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleResetFilters}
                className="h-[1.95rem] px-2.5 rounded-xl text-xs font-medium text-theme-sub hover:text-theme-main hover:bg-theme-subtle border border-theme-subdued inline-flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap shrink-0"
              >
                <RotateCcw className="w-3 h-3 shrink-0" />
                <span>Reset</span>
              </button>
            )}
          </div>
        </div>

        {/* Secondary Filter Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 pt-2 border-t border-theme-subdued">
          <Select
            selectSize="sm"
            surface="card"
            value={marketCategory}
            onChange={(e) => {
              setMarketCategory(e.target.value as HistoryMarketCategory);
              setSpecificMarket('AUTO');
            }}
            aria-label="Filter by market category"
            options={HISTORY_MARKET_CATEGORIES.map((c) => ({
              value: c.id,
              label: c.label,
            }))}
          />

          <Select
            selectSize="sm"
            surface="card"
            value={specificMarket}
            onChange={(e) => setSpecificMarket(e.target.value)}
            disabled={marketCategory === 'ALL'}
            aria-label="Filter by specific bet option"
            options={
              marketCategory === 'ALL'
                ? [{ value: 'AUTO', label: 'All Specific Markets' }]
                : [
                    { value: 'AUTO', label: `All ${CATEGORY_NAMES[marketCategory] || marketCategory}` },
                    ...(SPECIFIC_MARKET_OPTIONS_BY_CATEGORY[marketCategory as Exclude<HistoryMarketCategory, 'ALL'>] || []).map((m) => ({
                      value: m.key,
                      label: m.label,
                    })),
                  ]
            }
          />

          <Select
            selectSize="sm"
            surface="card"
            value={selectedLeague}
            onChange={(e) => setSelectedLeague(e.target.value)}
            aria-label="Filter by league"
            options={[
              { value: 'ALL', label: 'All Leagues' },
              ...availableLeagues.slice(0, 30).map((l) => ({
                value: (l.code || l.name).toLowerCase(),
                label: `${l.name} (${l.count})`,
              })),
            ]}
          />

          <Input
            inputSize="sm"
            surface="card"
            placeholder="Search team, league, market..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onClear={() => setSearchQuery('')}
            leftIcon={<Search className="w-3.5 h-3.5" />}
          />
        </div>
      </Card>

      {/* Main Content: Empty State vs Curve + Breakdown */}
      {macroStats.totalPreds === 0 ? (
        <EmptyState
          icon={<BarChart3 className="w-5 h-5" />}
          title="No matching predictions found"
          description={
            hasActiveFilters
              ? 'No settled predictions match your active filters. Try clearing filters or widening the probability range.'
              : 'Evaluate historical matches from the prediction engine database or import an evaluation JSON to see accuracy across probability ranges.'
          }
          actions={
            hasActiveFilters ? (
              <Button variant="secondary" size="sm" onClick={handleResetFilters}>
                Reset filters
              </Button>
            ) : undefined
          }
          minHeight="min-h-[12rem]"
        />
      ) : (
        <>
          {/* Interactive Reliability Curve Chart */}
          <CalibrationCurveChart
            buckets={calibrationBuckets}
            expandedBucketId={expandedBucketId}
            onSelectBucket={handleToggleBucket}
            bestCalibratedBand={macroStats.bestCalibratedBand}
            bestCalibratedDelta={macroStats.bestCalibratedDelta}
            largestBand={macroStats.largestBand}
            largestBandCount={macroStats.largestBandCount}
          />

          {/* Breakdown Table (Desktop md+) */}
          <Card surface="default" padding="none" radius="2xl" className="hidden md:block overflow-hidden">
            <div className="w-full overflow-x-auto">
              <table className="w-full table-auto text-left border-collapse text-xs tabular-nums">
                <thead className="bg-theme-subtle/40 text-2xs font-semibold text-theme-sub border-b border-theme-subdued">
                  <tr>
                    <th className="py-2.5 pl-4 pr-2 whitespace-nowrap">Range</th>
                    <th className="py-2.5 px-2.5 text-right whitespace-nowrap">Sample</th>
                    <th className="py-2.5 px-2.5 text-right whitespace-nowrap">Hit / Miss</th>
                    <th className="py-2.5 px-3 whitespace-nowrap w-[34%]">Actual vs target</th>
                    <th className="py-2.5 px-2.5 text-right whitespace-nowrap">Delta</th>
                    {macroStats.hasOddsData && (
                      <th className="py-2.5 px-2.5 text-right whitespace-nowrap">Odds / ROI</th>
                    )}
                    <th className="py-2.5 pl-2 pr-4 text-right whitespace-nowrap w-20">
                      <span className="sr-only">Inspect</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subdued)]">
                  {calibrationBuckets.map((bucket) => {
                    const isExpanded = expandedBucketId === bucket.id;
                    const hasData = bucket.settledCount > 0;
                    const deltaSign = bucket.calibrationDelta >= 0 ? '+' : '';

                    return (
                      <React.Fragment key={bucket.id}>
                        <tr
                          tabIndex={hasData ? 0 : -1}
                          aria-expanded={hasData ? isExpanded : undefined}
                          onClick={() => hasData && handleToggleBucket(bucket.id)}
                          onKeyDown={(e) => {
                            if (hasData && (e.key === 'Enter' || e.key === ' ')) {
                              e.preventDefault();
                              handleToggleBucket(bucket.id);
                            }
                          }}
                          className={`transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent ${
                            hasData
                              ? 'cursor-pointer hover:bg-theme-card-elevated'
                              : 'opacity-55'
                          } ${isExpanded ? 'bg-theme-card-elevated' : 'bg-theme-card'}`}
                        >
                          {/* Range Label */}
                          <td className="py-3 pl-4 pr-2 whitespace-nowrap">
                            <div className="font-semibold text-sm text-theme-main leading-tight">
                              {bucket.rangeLabel}
                            </div>
                            <div className="text-2xs text-theme-dim mt-0.5">
                              Avg {bucket.avgPredictedProb.toFixed(1)}%
                            </div>
                          </td>

                          {/* Sample */}
                          <td className="py-3 px-2.5 text-right whitespace-nowrap">
                            <div className="font-semibold text-theme-main">
                              {bucket.sampleCount.toLocaleString()}
                            </div>
                            {bucket.voidCount > 0 && (
                              <div className="text-2xs text-theme-dim">
                                {bucket.voidCount.toLocaleString()} void
                              </div>
                            )}
                          </td>

                          {/* Hit / Miss */}
                          <td className="py-3 px-2.5 text-right whitespace-nowrap">
                            {hasData ? (
                              <div>
                                <span className="font-semibold text-theme-success">
                                  {bucket.wonCount.toLocaleString()}
                                </span>
                                <span className="text-theme-dim mx-1">/</span>
                                <span className="text-theme-danger font-medium">
                                  {bucket.lostCount.toLocaleString()}
                                </span>
                              </div>
                            ) : (
                              <span className="text-theme-dim">—</span>
                            )}
                          </td>

                          {/* Actual vs Target Progress Bar */}
                          <td className="py-3 px-3">
                            {hasData ? (
                              <div className="space-y-1.5 min-w-[10rem]">
                                <div className="flex items-center justify-between gap-2 text-xs">
                                  <span className="font-semibold text-theme-main whitespace-nowrap">
                                    {bucket.actualHitRate.toFixed(1)}%
                                  </span>
                                  <span className="text-2xs text-theme-dim whitespace-nowrap">
                                    Target {bucket.avgPredictedProb.toFixed(1)}%
                                  </span>
                                </div>
                                <div className="relative w-full h-1.5 rounded-full bg-theme-subtle overflow-hidden">
                                  <div
                                    className={`h-full rounded-full transition-opacity duration-150 ${
                                      bucket.actualHitRate >= bucket.avgPredictedProb - 3.0
                                        ? 'bg-theme-success'
                                        : bucket.calibrationDelta < -7.0
                                        ? 'bg-theme-danger'
                                        : 'bg-theme-warning'
                                    }`}
                                    style={{
                                      width: `${Math.min(100, Math.max(0, bucket.actualHitRate))}%`,
                                    }}
                                  />
                                  <div
                                    className="absolute top-0 bottom-0 w-0.5 bg-theme-main/80 z-10"
                                    style={{
                                      left: `${Math.min(99, Math.max(1, bucket.avgPredictedProb))}%`,
                                    }}
                                    title={`Model average: ${bucket.avgPredictedProb.toFixed(1)}%`}
                                  />
                                </div>
                              </div>
                            ) : (
                              <span className="text-2xs text-theme-dim">No settled picks</span>
                            )}
                          </td>

                          {/* Reliability Delta */}
                          <td className="py-3 px-2.5 text-right whitespace-nowrap">
                            {hasData ? (
                              <div className="flex flex-col items-end">
                                <span className={`font-semibold ${getToneTextClass(bucket.calibrationTone)}`}>
                                  {deltaSign}
                                  {bucket.calibrationDelta.toFixed(1)}%
                                </span>
                                <span className="text-2xs text-theme-dim">
                                  {bucket.shortStatusLabel}
                                </span>
                              </div>
                            ) : (
                              <span className="text-theme-dim">—</span>
                            )}
                          </td>

                          {/* Optional Avg Odds / Flat ROI (only shown when odds data exists) */}
                          {macroStats.hasOddsData && (
                            <td className="py-3 px-2.5 text-right whitespace-nowrap">
                              {bucket.oddsSampleCount > 0 ? (
                                <div>
                                  <div className="font-semibold text-theme-main">
                                    @{bucket.avgOdds.toFixed(2)}
                                  </div>
                                  <div
                                    className={`text-2xs font-medium ${
                                      bucket.flatRoiPct >= 0 ? 'text-theme-success' : 'text-theme-danger'
                                    }`}
                                  >
                                    {bucket.flatRoiPct >= 0 ? '+' : ''}
                                    {bucket.flatRoiPct.toFixed(1)}% ROI
                                  </div>
                                </div>
                              ) : (
                                <span className="text-theme-dim">—</span>
                              )}
                            </td>
                          )}

                          {/* Inspect Action */}
                          <td className="py-3 pl-2 pr-4 text-right whitespace-nowrap">
                            {hasData ? (
                              <span className="inline-flex items-center gap-1 text-xs font-medium text-theme-sub">
                                <span>{isExpanded ? 'Hide' : 'Inspect'}</span>
                                <ChevronDown
                                  className={`w-3.5 h-3.5 transition-transform duration-150 ${
                                    isExpanded ? 'rotate-180 text-theme-primary' : ''
                                  }`}
                                />
                              </span>
                            ) : null}
                          </td>
                        </tr>

                        {isExpanded && activeDrillDownBucket && (
                          <tr>
                            <td colSpan={colSpanCount} className="p-0">
                              {renderDrillDownContent(activeDrillDownBucket)}
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {!macroStats.hasOddsData && (
              <div className="px-4 py-2 border-t border-theme-subdued text-2xs text-theme-dim">
                Odds and ROI columns appear automatically when bookmaker odds are available for evaluated matches.
              </div>
            )}
          </Card>

          {/* Compact Stacked Bucket List (Mobile < md) */}
          <Card surface="default" padding="none" radius="2xl" className="md:hidden overflow-hidden divide-y divide-[var(--border-subdued)]">
            {calibrationBuckets.map((bucket) => {
              const isExpanded = expandedBucketId === bucket.id;
              const hasData = bucket.settledCount > 0;
              const deltaSign = bucket.calibrationDelta >= 0 ? '+' : '';

              return (
                <div key={bucket.id}>
                  <button
                    type="button"
                    disabled={!hasData}
                    aria-expanded={hasData ? isExpanded : undefined}
                    onClick={() => hasData && handleToggleBucket(bucket.id)}
                    className={`w-full px-3.5 py-3 text-left space-y-2 transition-colors ${
                      hasData ? 'cursor-pointer active:bg-theme-card-elevated' : 'opacity-55'
                    } ${isExpanded ? 'bg-theme-card-elevated' : 'bg-theme-card'}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="text-sm font-semibold text-theme-main tabular-nums">
                          {bucket.rangeLabel}
                        </span>
                        <span className="text-2xs text-theme-dim ml-2 tabular-nums">
                          Avg {bucket.avgPredictedProb.toFixed(1)}%
                        </span>
                      </div>
                      <div className="flex items-center gap-2 shrink-0 tabular-nums">
                        {hasData ? (
                          <span className={`text-xs font-semibold ${getToneTextClass(bucket.calibrationTone)}`}>
                            {deltaSign}{bucket.calibrationDelta.toFixed(1)}%
                          </span>
                        ) : (
                          <span className="text-2xs text-theme-dim">—</span>
                        )}
                        {hasData && (
                          <ChevronDown
                            className={`w-4 h-4 text-theme-sub transition-transform duration-150 ${
                              isExpanded ? 'rotate-180 text-theme-primary' : ''
                            }`}
                          />
                        )}
                      </div>
                    </div>

                    {hasData ? (
                      <>
                        <div className="relative w-full h-1.5 rounded-full bg-theme-subtle overflow-hidden">
                          <div
                            className={`h-full rounded-full ${
                              bucket.actualHitRate >= bucket.avgPredictedProb - 3.0
                                ? 'bg-theme-success'
                                : bucket.calibrationDelta < -7.0
                                ? 'bg-theme-danger'
                                : 'bg-theme-warning'
                            }`}
                            style={{
                              width: `${Math.min(100, Math.max(0, bucket.actualHitRate))}%`,
                            }}
                          />
                          <div
                            className="absolute top-0 bottom-0 w-0.5 bg-theme-main/80 z-10"
                            style={{
                              left: `${Math.min(99, Math.max(1, bucket.avgPredictedProb))}%`,
                            }}
                          />
                        </div>

                        <div className="flex items-center justify-between gap-2 text-2xs text-theme-sub tabular-nums">
                          <span>
                            <strong className="text-theme-main">{bucket.actualHitRate.toFixed(1)}%</strong> hit · {bucket.shortStatusLabel}
                          </span>
                          <span>
                            <span className="text-theme-success font-medium">{bucket.wonCount.toLocaleString()}W</span>
                            {' / '}
                            <span className="text-theme-danger font-medium">{bucket.lostCount.toLocaleString()}L</span>
                            {bucket.voidCount > 0 ? ` · ${bucket.voidCount}V` : ''}
                          </span>
                        </div>
                      </>
                    ) : (
                      <div className="text-2xs text-theme-dim">No settled picks in this band</div>
                    )}
                  </button>

                  {isExpanded && activeDrillDownBucket && renderDrillDownContent(activeDrillDownBucket)}
                </div>
              );
            })}
          </Card>
        </>
      )}
    </div>
  );
});

MarketProbabilityCalibrationSection.displayName = 'MarketProbabilityCalibrationSection';
