import React, { useCallback, useDeferredValue, useMemo, useState } from 'react';
import {
  Award,
  BarChart3,
  CheckCircle2,
  ChevronDown,
  Clock,
  Download,
  Filter,
  Layers,
  MinusCircle,
  Percent,
  Search,
  ShieldCheck,
  Target,
  TrendingUp,
  XCircle,
} from 'lucide-react';
import { Fixture, MarketOption } from '../core/types.js';
import {
  EvaluatedMarketDetail,
  HistoryMarketCategory,
  HISTORY_MARKET_CATEGORIES,
  SPECIFIC_MARKET_OPTIONS_BY_CATEGORY,
  evaluateFixtureForMarketFilter,
  evaluateMarketOutcome,
  getGenericMarketLabel,
  getHistoryMarketCategory,
  isDisallowedMarketKey,
  normalizeMarketKey,
  resolveMelbetMarketOdds,
} from '../core/marketEvaluator.js';
import { formatMatchDateTime, normalizeDateStr } from '../core/dateUtils.js';
import { usePersistedState } from '../core/workspacePersistence.js';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  LoadingState,
  PaginationBar,
  SectionHeader,
  SegmentedTabs,
  Select,
  StatTile,
} from './ui/index.js';

export interface MarketProbabilityCalibrationSectionProps {
  fixtures: Fixture[];
  importedEvaluation?: any | null;
  onSelectDetail?: (fixture: Fixture) => void;
  isLoadDataEnabled?: boolean;
  isLoadDataBlocked?: boolean;
}

export type RangeScope = 'ACTIONABLE' | 'HIGH_CONFIDENCE' | 'FULL';
export type BinWidth = '10' | '5';
export type PredictionScope = 'ALL_GENERAL' | 'TOP_RECOMMENDED';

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

export interface CalibrationBucket {
  id: string;
  minProb: number;
  maxProb: number;
  rangeLabel: string;
  sampleCount: number;
  wonCount: number;
  lostCount: number;
  voidCount: number;
  settledCount: number;
  actualHitRate: number;
  avgPredictedProb: number;
  calibrationDelta: number;
  calibrationTone: 'success' | 'accent' | 'warning' | 'danger' | 'default';
  statusLabel: string;
  oddsSampleCount: number;
  avgOdds: number;
  flatProfitUnits: number;
  flatRoiPct: number;
  predictions: CalibratedPredictionItem[];
  byCategory: Record<
    Exclude<HistoryMarketCategory, 'ALL'>,
    { count: number; won: number; lost: number; hitRate: number }
  >;
}

const CATEGORY_NAMES: Record<HistoryMarketCategory, string> = {
  ALL: 'All Markets',
  COMBOS: 'Combo Bet Markets',
  '1X2': '1X2 Match Winner',
  DOUBLE_CHANCE: 'Double Chance & DNB',
  OVER_UNDER: 'Over / Under Goals',
  BTTS: 'Both Teams to Score',
  TEAM_GOALS: 'Team Goals & Clean Sheets',
  SPECIALS: 'Specials & Handicaps',
};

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
  const [drillDownPageSize, setDrillDownPageSize] = useState<number>(20);

  // Reset drill-down page when expanding another bucket or changing category
  const handleToggleBucket = useCallback((bucketId: string) => {
    setExpandedBucketId((prev) => (prev === bucketId ? null : bucketId));
    setDrillDownPage(1);
    setDrillDownCategory('ALL');
  }, []);

  // 1. Flatten all evaluated market predictions from all finished fixtures
  const allEvaluatedPredictions = useMemo<CalibratedPredictionItem[]>(() => {
    if (isLoadDataBlocked || (!isLoadDataEnabled && (!fixtures || fixtures.length === 0) && !importedEvaluation)) {
      return [];
    }

    const items: CalibratedPredictionItem[] = [];

    // Helper to evaluate a synthetic or real fixture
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

      // Primary evaluation of all market options
      const res = evaluateFixtureForMarketFilter(f, 'ALL', 'AUTO');
      const authKey = res.pickKey ? normalizeMarketKey(res.pickKey) : '';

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
          leagueName: f.leagueName || f.league || 'International',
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

  // Extract available leagues for the league filter
  const availableLeagues = useMemo(() => {
    const set = new Map<string, { code: string; name: string; count: number }>();
    for (const p of allEvaluatedPredictions) {
      const code = p.league;
      const name = p.leagueName;
      const key = (code || name).toLowerCase();
      const existing = set.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        set.set(key, { code, name, count: 1 });
      }
    }
    return Array.from(set.values()).sort((a, b) => b.count - a.count);
  }, [allEvaluatedPredictions]);

  // 2. Filter predictions based on active controls
  const filteredPredictions = useMemo<CalibratedPredictionItem[]>(() => {
    const q = deferredSearchQuery.trim().toLowerCase();
    const cat = marketCategory;
    const spec = specificMarket !== 'AUTO' ? normalizeMarketKey(specificMarket) : null;
    const isTopOnly = predictionScope === 'TOP_RECOMMENDED';
    const targetLeague = selectedLeague.trim().toLowerCase();

    return allEvaluatedPredictions.filter((item) => {
      // Prediction scope: General vs Recommended
      if (isTopOnly && !item.isTopPick) return false;

      // Market category filter
      if (cat !== 'ALL' && item.marketCategory !== cat) return false;

      // Specific market filter
      if (spec && normalizeMarketKey(item.marketKey) !== spec) return false;

      // League filter
      if (targetLeague !== 'all') {
        const itemCode = (item.league || '').toLowerCase();
        const itemName = (item.leagueName || '').toLowerCase();
        if (itemCode !== targetLeague && itemName !== targetLeague) return false;
      }

      // Search query (team or league)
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

  // 3. Compute probability ranges (10% or 5% buckets)
  const calibrationBuckets = useMemo<CalibrationBucket[]>(() => {
    const isFive = binWidth === '5';
    const step = isFive ? 0.05 : 0.1;

    // Define all target buckets in descending probability order
    const rawBuckets: Array<{ min: number; max: number; label: string }> = [];

    if (isFive) {
      for (let max = 1.0; max > 0.001; max -= 0.05) {
        const min = Math.max(0, Number((max - 0.05).toFixed(2)));
        const roundedMax = Number(max.toFixed(2));
        const minPct = Math.round(min * 100);
        const maxPct = Math.round(roundedMax * 100);
        rawBuckets.push({
          min,
          max: roundedMax,
          label: maxPct === 100 ? `${minPct}% – 100%` : `${minPct}% – ${maxPct - 0.1}%`,
        });
      }
    } else {
      for (let max = 1.0; max > 0.001; max -= 0.1) {
        const min = Math.max(0, Number((max - 0.1).toFixed(2)));
        const roundedMax = Number(max.toFixed(2));
        const minPct = Math.round(min * 100);
        const maxPct = Math.round(roundedMax * 100);
        rawBuckets.push({
          min,
          max: roundedMax,
          label: maxPct === 100 ? `${minPct}% – 100%` : `${minPct}% – ${maxPct - 0.1}%`,
        });
      }
    }

    // Filter buckets based on rangeScope
    const scopedBuckets = rawBuckets.filter((b) => {
      if (rangeScope === 'ACTIONABLE') return b.min >= 0.5;
      if (rangeScope === 'HIGH_CONFIDENCE') return b.min >= 0.7;
      return true;
    });

    const categories: Array<Exclude<HistoryMarketCategory, 'ALL'>> = [
      '1X2',
      'DOUBLE_CHANCE',
      'OVER_UNDER',
      'BTTS',
      'COMBOS',
      'TEAM_GOALS',
      'SPECIALS',
    ];

    return scopedBuckets.map((b) => {
      const id = `bucket_${Math.round(b.min * 100)}_${Math.round(b.max * 100)}`;
      const inRange = filteredPredictions.filter((p) => {
        if (b.max >= 1.0) {
          return p.probability >= b.min && p.probability <= b.max;
        }
        return p.probability >= b.min && p.probability < b.max;
      });

      let won = 0;
      let lost = 0;
      let voidCount = 0;
      let sumProb = 0;
      let oddsCount = 0;
      let sumOdds = 0;
      let profit = 0;

      const byCat = {} as Record<
        Exclude<HistoryMarketCategory, 'ALL'>,
        { count: number; won: number; lost: number; hitRate: number }
      >;
      for (const cat of categories) {
        byCat[cat] = { count: 0, won: 0, lost: 0, hitRate: 0 };
      }

      for (const p of inRange) {
        sumProb += p.probability;
        if (p.outcome === 'WON') won++;
        else if (p.outcome === 'LOST') lost++;
        else if (p.outcome === 'VOID') voidCount++;

        if (p.melbetOdds && p.melbetOdds > 1.0) {
          oddsCount++;
          sumOdds += p.melbetOdds;
          if (p.outcome === 'WON') profit += p.melbetOdds - 1;
          else if (p.outcome === 'LOST') profit -= 1;
        }

        const catSlot = byCat[p.marketCategory];
        if (catSlot) {
          catSlot.count++;
          if (p.outcome === 'WON') catSlot.won++;
          else if (p.outcome === 'LOST') catSlot.lost++;
        }
      }

      for (const cat of categories) {
        const slot = byCat[cat];
        const settledCat = slot.won + slot.lost;
        slot.hitRate = settledCat > 0 ? (slot.won / settledCat) * 100 : 0;
      }

      const settledCount = won + lost;
      const actualHitRate = settledCount > 0 ? (won / settledCount) * 100 : 0;
      const avgPredictedProb =
        inRange.length > 0 ? (sumProb / inRange.length) * 100 : ((b.min + b.max) / 2) * 100;
      const calibrationDelta = actualHitRate - avgPredictedProb;

      let tone: CalibrationBucket['calibrationTone'] = 'default';
      let statusLabel = 'Insufficient Data';

      if (settledCount >= 5) {
        const absDelta = Math.abs(calibrationDelta);
        if (absDelta <= 3.0) {
          tone = 'success';
          statusLabel = 'Spot On (Well Calibrated)';
        } else if (calibrationDelta > 3.0) {
          tone = 'accent';
          statusLabel = `Outperforming (+${calibrationDelta.toFixed(1)}%)`;
        } else {
          tone = calibrationDelta < -7.0 ? 'danger' : 'warning';
          statusLabel = `Underperforming (${calibrationDelta.toFixed(1)}%)`;
        }
      }

      return {
        id,
        minProb: b.min,
        maxProb: b.max,
        rangeLabel: b.label,
        sampleCount: inRange.length,
        wonCount: won,
        lostCount: lost,
        voidCount,
        settledCount,
        actualHitRate,
        avgPredictedProb,
        calibrationDelta,
        calibrationTone: tone,
        statusLabel,
        oddsSampleCount: oddsCount,
        avgOdds: oddsCount > 0 ? sumOdds / oddsCount : 0,
        flatProfitUnits: profit,
        flatRoiPct: oddsCount > 0 ? (profit / oddsCount) * 100 : 0,
        predictions: inRange,
        byCategory: byCat,
      };
    });
  }, [binWidth, rangeScope, filteredPredictions]);

  // 4. Overall Macro Calibration Statistics
  const macroStats = useMemo(() => {
    let totalPreds = 0;
    let totalWon = 0;
    let totalLost = 0;
    let totalSettled = 0;
    let weightedBrierSum = 0;
    let sumEce = 0;
    let totalEceWeight = 0;

    let actionablePreds = 0;
    let actionableWon = 0;
    let actionableSettled = 0;

    let highConfPreds = 0;
    let highConfWon = 0;
    let highConfSettled = 0;

    for (const b of calibrationBuckets) {
      totalPreds += b.sampleCount;
      totalWon += b.wonCount;
      totalLost += b.lostCount;
      totalSettled += b.settledCount;

      if (b.settledCount > 0) {
        const error = Math.abs(b.actualHitRate - b.avgPredictedProb);
        sumEce += error * b.settledCount;
        totalEceWeight += b.settledCount;
      }

      if (b.minProb >= 0.5) {
        actionablePreds += b.sampleCount;
        actionableWon += b.wonCount;
        actionableSettled += b.settledCount;
      }

      if (b.minProb >= 0.7) {
        highConfPreds += b.sampleCount;
        highConfWon += b.wonCount;
        highConfSettled += b.settledCount;
      }
    }

    const overallHitRate = totalSettled > 0 ? (totalWon / totalSettled) * 100 : 0;
    const actionableHitRate = actionableSettled > 0 ? (actionableWon / actionableSettled) * 100 : 0;
    const highConfHitRate = highConfSettled > 0 ? (highConfWon / highConfSettled) * 100 : 0;
    const ecePct = totalEceWeight > 0 ? sumEce / totalEceWeight : 0;

    return {
      totalPreds,
      totalWon,
      totalLost,
      totalSettled,
      overallHitRate,
      actionablePreds,
      actionableWon,
      actionableSettled,
      actionableHitRate,
      highConfPreds,
      highConfWon,
      highConfSettled,
      highConfHitRate,
      ecePct,
    };
  }, [calibrationBuckets]);

  // 5. Active drill-down bucket items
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

  // CSV Export handler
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
      `all_markets_calibration_ranges_${marketCategory.toLowerCase()}_${new Date().toISOString().slice(0, 10)}.csv`
    );
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [calibrationBuckets, marketCategory]);

  return (
    <div className="space-y-3 font-sans">
      {/* Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="space-y-0.5">
          <SectionHeader
            title="All Markets Prediction Hit Rate by % Range"
            icon={<Target className="w-4 h-4 text-theme-primary" />}
            size="md"
          />
          <p className="text-xs text-theme-sub">
            Empirical success rate across all evaluated bet markets (1X2, Goals, BTTS, Double Chance, Combos) binned by Poisson probability range.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <Button
            variant="secondary"
            size="sm"
            onClick={handleExportCalibrationCSV}
            disabled={calibrationBuckets.length === 0}
            title="Export calibration performance table across probability ranges to CSV"
          >
            <Download className="w-3.5 h-3.5 shrink-0" />
            <span>Export Ranges CSV</span>
          </Button>
        </div>
      </div>

      {/* 4-Tile High-Level Calibration Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
        <StatTile
          label="Total Market Predictions"
          value={macroStats.totalPreds.toLocaleString()}
          subValue={`${macroStats.totalSettled.toLocaleString()} settled · ${macroStats.overallHitRate.toFixed(1)}% base hit`}
          icon={<Layers className="w-3.5 h-3.5" />}
          tone="default"
          surface="card"
        />

        <StatTile
          label="Actionable (50%+ Prob) Hit Rate"
          value={`${macroStats.actionableHitRate.toFixed(1)}%`}
          subValue={`${macroStats.actionableWon.toLocaleString()} of ${macroStats.actionableSettled.toLocaleString()} won`}
          icon={<CheckCircle2 className="w-3.5 h-3.5" />}
          tone={macroStats.actionableHitRate >= 60 ? 'accent' : 'default'}
          surface="card"
          progress={macroStats.actionableHitRate}
        />

        <StatTile
          label="High-Confidence (70%+) Hit Rate"
          value={`${macroStats.highConfHitRate.toFixed(1)}%`}
          subValue={
            macroStats.highConfSettled > 0
              ? `${macroStats.highConfWon.toLocaleString()} of ${macroStats.highConfSettled.toLocaleString()} won`
              : 'No 70%+ predictions'
          }
          icon={<Award className="w-3.5 h-3.5" />}
          tone={macroStats.highConfHitRate >= 70 ? 'accent' : 'info'}
          surface="card"
          progress={macroStats.highConfHitRate}
        />

        <StatTile
          label="Expected Calibration Error (ECE)"
          value={`±${macroStats.ecePct.toFixed(1)}%`}
          subValue={
            macroStats.ecePct <= 3.5
              ? 'Excellent engine reliability'
              : macroStats.ecePct <= 6.0
              ? 'Good empirical calibration'
              : 'Moderate model variance'
          }
          icon={<Target className="w-3.5 h-3.5" />}
          tone={macroStats.ecePct <= 3.5 ? 'accent' : macroStats.ecePct <= 6.0 ? 'info' : 'warning'}
          surface="card"
        />
      </div>

      {/* Filter Controls Card */}
      <Card surface="default" padding="md" radius="2xl" className="space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
          {/* Prediction Scope Toggle: General (All Markets) vs Top Recommended Tips */}
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs font-medium text-theme-dim">
              Scope
            </span>
            <div className="inline-flex rounded-xl bg-theme-subtle p-[0.1875rem] border border-theme-subdued">
              <button
                type="button"
                onClick={() => setPredictionScope('ALL_GENERAL')}
                className={`px-3 py-1 text-xs rounded-lg transition-colors cursor-pointer ${
                  predictionScope === 'ALL_GENERAL'
                    ? 'bg-theme-card text-theme-main border border-theme-subdued shadow-theme-sm font-semibold'
                    : 'border border-transparent text-theme-dim hover:text-theme-main font-medium'
                }`}
              >
                All General Predictions (All Markets)
              </button>
              <button
                type="button"
                onClick={() => setPredictionScope('TOP_RECOMMENDED')}
                className={`px-3 py-1 text-xs rounded-lg transition-colors cursor-pointer ${
                  predictionScope === 'TOP_RECOMMENDED'
                    ? 'bg-theme-card text-theme-main border border-theme-subdued shadow-theme-sm font-semibold'
                    : 'border border-transparent text-theme-dim hover:text-theme-main font-medium'
                }`}
              >
                Top Recommended Tip Only
              </button>
            </div>
          </div>

          {/* Granularity & Range Scope Options */}
          <div className="flex items-center gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-theme-dim">
                Range
              </span>
              <Select
                selectSize="sm"
                surface="card"
                value={rangeScope}
                onChange={(e) => setRangeScope(e.target.value as RangeScope)}
                aria-label="Filter probability range coverage"
                options={[
                  { value: 'ACTIONABLE', label: 'Actionable (50% – 100%)' },
                  { value: 'HIGH_CONFIDENCE', label: 'High Confidence (70% – 100%)' },
                  { value: 'FULL', label: 'Full Spectrum (0% – 100%)' },
                ]}
              />
            </div>

            <div className="flex items-center gap-1.5">
              <span className="text-2xs font-semibold uppercase tracking-wider text-theme-sub">
                Bins:
              </span>
              <Select
                selectSize="sm"
                surface="card"
                value={binWidth}
                onChange={(e) => setBinWidth(e.target.value as BinWidth)}
                aria-label="Select bucket step size"
                options={[
                  { value: '10', label: '10% Standard Steps' },
                  { value: '5', label: '5% Granular Steps' },
                ]}
              />
            </div>
          </div>
        </div>

        {/* Secondary Filter Line: Market Category + Specific Market + League + Search */}
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-2 pt-1 border-t border-theme-subdued">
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
                    { value: 'AUTO', label: `All in ${CATEGORY_NAMES[marketCategory] || marketCategory}` },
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
              { value: 'ALL', label: 'All Leagues Worldwide' },
              ...availableLeagues.slice(0, 30).map((l) => ({
                value: (l.code || l.name).toLowerCase(),
                label: `${l.name} (${l.count})`,
              })),
            ]}
          />

          <Input
            inputSize="sm"
            surface="card"
            placeholder="Search teams or league..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onClear={() => setSearchQuery('')}
            leftIcon={<Search className="w-3.5 h-3.5" />}
          />
        </div>
      </Card>

      {/* Main Probability Range Ledger Table */}
      {calibrationBuckets.length === 0 ? (
        <EmptyState
          icon={<BarChart3 className="w-5 h-5" />}
          title="No finished predictions found"
          description="Evaluate historical matches from the prediction engine database or import an evaluation JSON to see empirical success rates across probability ranges."
          minHeight="min-h-[12rem]"
        />
      ) : (
        <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs tabular-nums">
              <thead className="bg-theme-surface text-2xs font-semibold uppercase tracking-wider text-theme-sub border-b border-theme-subdued">
                <tr>
                  <th className="py-2.5 px-3.5">Probability Range</th>
                  <th className="py-2.5 px-3 text-right">Predictions</th>
                  <th className="py-2.5 px-3 text-right">Hit / Miss</th>
                  <th className="py-2.5 px-3 min-w-[13rem]">Actual Success Rate vs Predicted</th>
                  <th className="py-2.5 px-3 text-right">Reliability Delta</th>
                  <th className="py-2.5 px-3 text-right">Avg Odds / Yield</th>
                  <th className="py-2.5 pr-3.5 text-right">Drill-Down</th>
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
                        onClick={() => hasData && handleToggleBucket(bucket.id)}
                        className={`transition-colors duration-150 ${
                          hasData ? 'cursor-pointer hover:bg-theme-card-elevated' : 'opacity-60'
                        } ${isExpanded ? 'bg-theme-card-elevated' : 'bg-theme-card'}`}
                      >
                        {/* Range Label */}
                        <td className="py-3 px-3.5 whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <span className="font-bold text-sm text-theme-main">
                              {bucket.rangeLabel}
                            </span>
                            {bucket.minProb >= 0.7 && (
                              <Badge variant="accent" size="xs">
                                High
                              </Badge>
                            )}
                          </div>
                          <div className="text-2xs text-theme-sub mt-0.5">
                            Avg model: {bucket.avgPredictedProb.toFixed(1)}%
                          </div>
                        </td>

                        {/* Sample Count */}
                        <td className="py-3 px-3 text-right font-semibold text-theme-main whitespace-nowrap">
                          {bucket.sampleCount.toLocaleString()}
                        </td>

                        {/* Hits / Misses */}
                        <td className="py-3 px-3 text-right whitespace-nowrap">
                          {hasData ? (
                            <div>
                              <span className="font-bold text-theme-success">
                                {bucket.wonCount.toLocaleString()}
                              </span>
                              <span className="text-theme-dim mx-1">/</span>
                              <span className="text-theme-danger">
                                {bucket.lostCount.toLocaleString()}
                              </span>
                              {bucket.voidCount > 0 && (
                                <span className="text-2xs text-theme-sub ml-1">
                                  ({bucket.voidCount} void)
                                </span>
                              )}
                            </div>
                          ) : (
                            <span className="text-theme-dim">—</span>
                          )}
                        </td>

                        {/* Visual Bar: Actual Success Rate vs Predicted Gauge */}
                        <td className="py-3 px-3 min-w-[13rem]">
                          {hasData ? (
                            <div className="space-y-1">
                              <div className="flex items-center justify-between gap-2 text-xs">
                                <span className="font-bold text-theme-main">
                                  {bucket.actualHitRate.toFixed(1)}% Success
                                </span>
                                <span className="text-2xs text-theme-sub">
                                  Target: {bucket.avgPredictedProb.toFixed(1)}%
                                </span>
                              </div>

                              <div className="relative w-full h-2 rounded-full bg-theme-subtle overflow-hidden">
                                {/* Actual Hit Rate Fill */}
                                <div
                                  className={`h-full rounded-full transition-all duration-300 ${
                                    bucket.actualHitRate >= bucket.avgPredictedProb - 2.5
                                      ? 'bg-theme-success'
                                      : 'bg-theme-warning'
                                  }`}
                                  style={{
                                    width: `${Math.min(100, Math.max(0, bucket.actualHitRate))}%`,
                                  }}
                                />

                                {/* Expected Model Target Marker Line */}
                                <div
                                  className="absolute top-0 bottom-0 w-0.5 bg-theme-primary z-10"
                                  style={{
                                    left: `${Math.min(99, Math.max(1, bucket.avgPredictedProb))}%`,
                                  }}
                                  title={`Model Average: ${bucket.avgPredictedProb.toFixed(1)}%`}
                                />
                              </div>
                            </div>
                          ) : (
                            <span className="text-2xs text-theme-dim">No settled predictions in this bucket</span>
                          )}
                        </td>

                        {/* Reliability Delta */}
                        <td className="py-3 px-3 text-right whitespace-nowrap">
                          {hasData ? (
                            <div className="flex flex-col items-end">
                              <span
                                className={`font-bold ${
                                  bucket.calibrationTone === 'success' || bucket.calibrationTone === 'accent'
                                    ? 'text-theme-success'
                                    : bucket.calibrationTone === 'warning'
                                    ? 'text-theme-warning'
                                    : 'text-theme-danger'
                                }`}
                              >
                                {deltaSign}
                                {bucket.calibrationDelta.toFixed(1)}%
                              </span>
                              <span className="text-3xs text-theme-sub">{bucket.statusLabel}</span>
                            </div>
                          ) : (
                            <span className="text-theme-dim">—</span>
                          )}
                        </td>

                        {/* Avg Odds & Flat ROI */}
                        <td className="py-3 px-3 text-right whitespace-nowrap">
                          {bucket.oddsSampleCount > 0 ? (
                            <div>
                              <div className="font-semibold text-theme-main">
                                @{bucket.avgOdds.toFixed(2)}
                              </div>
                              <div
                                className={`text-2xs font-semibold ${
                                  bucket.flatRoiPct >= 0
                                    ? 'text-theme-success'
                                    : 'text-theme-danger'
                                }`}
                              >
                                {bucket.flatRoiPct >= 0 ? '+' : ''}
                                {bucket.flatRoiPct.toFixed(1)}% ROI
                              </div>
                            </div>
                          ) : (
                            <span className="text-theme-dim text-2xs">No bookmaker odds</span>
                          )}
                        </td>

                        {/* Drill Down Chevron */}
                        <td className="py-3 pr-3.5 text-right whitespace-nowrap">
                          {hasData ? (
                            <div className="inline-flex items-center gap-1 text-xs text-theme-sub">
                              <span className="text-2xs hidden md:inline">
                                {isExpanded ? 'Hide' : 'Inspect'}
                              </span>
                              <ChevronDown
                                className={`w-4 h-4 transition-transform duration-150 ${
                                  isExpanded ? 'rotate-180 text-theme-primary' : ''
                                }`}
                              />
                            </div>
                          ) : null}
                        </td>
                      </tr>

                      {/* Expanded Drill-Down Drawer for Bucket */}
                      {isExpanded && activeDrillDownBucket && (
                        <tr className="bg-theme-subtle">
                          <td colSpan={7} className="p-3.5 space-y-3">
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-theme-subdued pb-2.5">
                              <div>
                                <div className="text-xs font-bold text-theme-main flex items-center gap-1.5">
                                  <BarChart3 className="w-3.5 h-3.5 text-theme-primary shrink-0" />
                                  <span>
                                    Drill-Down Analysis: {activeDrillDownBucket.rangeLabel} (
                                    {activeDrillDownBucket.sampleCount} Predictions)
                                  </span>
                                </div>
                                <div className="text-2xs text-theme-sub">
                                  Breakdown of all market types that fell into this probability bracket.
                                </div>
                              </div>

                              {/* Category Filter for Drill-Down */}
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="text-2xs font-medium text-theme-sub">
                                  Category:
                                </span>
                                <Select
                                  selectSize="xs"
                                  surface="card"
                                  value={drillDownCategory}
                                  onChange={(e) => {
                                    setDrillDownCategory(e.target.value as HistoryMarketCategory);
                                    setDrillDownPage(1);
                                  }}
                                  options={[
                                    { value: 'ALL', label: 'All Categories' },
                                    ...HISTORY_MARKET_CATEGORIES.filter((c) => c.id !== 'ALL').map((c) => ({
                                      value: c.id,
                                      label: c.label,
                                    })),
                                  ]}
                                />
                              </div>
                            </div>

                            {/* Market Category Success Rate Tiles inside this bucket */}
                            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
                              {(
                                [
                                  '1X2',
                                  'DOUBLE_CHANCE',
                                  'OVER_UNDER',
                                  'BTTS',
                                  'COMBOS',
                                  'TEAM_GOALS',
                                ] as Array<Exclude<HistoryMarketCategory, 'ALL'>>
                              ).map((catKey) => {
                                const catStats = activeDrillDownBucket.byCategory[catKey];
                                if (!catStats || catStats.count === 0) return null;
                                return (
                                  <div
                                    key={catKey}
                                    className={`p-2 rounded-xl border transition-colors ${
                                      drillDownCategory === catKey
                                        ? 'bg-theme-card-elevated border-theme-primary'
                                        : 'bg-theme-card border-theme-subdued hover:bg-theme-card-elevated'
                                    } cursor-pointer`}
                                    onClick={() => {
                                      setDrillDownCategory((prev) => (prev === catKey ? 'ALL' : catKey));
                                      setDrillDownPage(1);
                                    }}
                                  >
                                    <div className="text-3xs font-semibold text-theme-sub truncate">
                                      {CATEGORY_NAMES[catKey]}
                                    </div>
                                    <div className="text-sm font-bold text-theme-main mt-0.5">
                                      {catStats.hitRate.toFixed(1)}%
                                    </div>
                                    <div className="text-3xs text-theme-dim mt-0.5">
                                      {catStats.won}W – {catStats.lost}L ({catStats.count} bets)
                                    </div>
                                  </div>
                                );
                              })}
                            </div>

                            {/* Detailed Matching Matches Ledger */}
                            <div className="rounded-xl border border-theme-subdued bg-theme-card overflow-hidden">
                              <div className="px-3 py-2 bg-theme-surface border-b border-theme-subdued flex items-center justify-between text-2xs font-semibold text-theme-sub uppercase">
                                <span>Matching Match Predictions in this Range</span>
                                <span className="tabular-nums">
                                  {drillDownTotalItems} matches found
                                </span>
                              </div>

                              <div className="divide-y divide-[var(--border-subdued)] max-h-72 overflow-y-auto">
                                {paginatedDrillDownItems.length === 0 ? (
                                  <div className="p-4 text-center text-xs text-theme-sub">
                                    No predictions match the active category in this bracket.
                                  </div>
                                ) : (
                                  paginatedDrillDownItems.map((pred) => {
                                    return (
                                      <div
                                        key={pred.id}
                                        onClick={() => onSelectDetail?.(pred.fixture)}
                                        className={`px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 transition-colors ${
                                          onSelectDetail
                                            ? 'cursor-pointer hover:bg-theme-subtle'
                                            : ''
                                        }`}
                                      >
                                        <div className="min-w-0 flex-1">
                                          <div className="flex items-center gap-1.5 text-3xs text-theme-sub truncate">
                                            <span>{pred.leagueName}</span>
                                            <span>·</span>
                                            <span>{pred.matchDate}</span>
                                            {pred.isTopPick && (
                                              <Badge variant="accent" size="xs">
                                                Top Pick
                                              </Badge>
                                            )}
                                          </div>
                                          <div className="text-xs font-semibold text-theme-main mt-0.5 flex items-center gap-1.5 flex-wrap">
                                            <span>
                                              {pred.homeTeam} vs {pred.awayTeam}
                                            </span>
                                            <span className="font-bold text-theme-primary tabular-nums">
                                              ({pred.homeScore}–{pred.awayScore})
                                            </span>
                                          </div>
                                        </div>

                                        <div className="flex items-center justify-between sm:justify-end gap-2.5 shrink-0 tabular-nums">
                                          <div className="text-right">
                                            <div className="text-xs font-bold text-theme-main">
                                              {pred.marketName}
                                            </div>
                                            <div className="text-2xs text-theme-sub">
                                              Model: {(pred.probability * 100).toFixed(1)}%
                                              {pred.melbetOdds ? ` · @${pred.melbetOdds.toFixed(2)}` : ''}
                                            </div>
                                          </div>

                                          <Badge
                                            variant={
                                              pred.outcome === 'WON'
                                                ? 'success'
                                                : pred.outcome === 'LOST'
                                                ? 'danger'
                                                : 'default'
                                            }
                                            size="xs"
                                          >
                                            {pred.outcome === 'WON' ? (
                                              <CheckCircle2 className="w-3 h-3" />
                                            ) : pred.outcome === 'LOST' ? (
                                              <XCircle className="w-3 h-3" />
                                            ) : (
                                              <MinusCircle className="w-3 h-3" />
                                            )}
                                            <span>
                                              {pred.outcome === 'WON'
                                                ? 'Hit'
                                                : pred.outcome === 'LOST'
                                                ? 'Miss'
                                                : 'Void'}
                                            </span>
                                          </Badge>
                                        </div>
                                      </div>
                                    );
                                  })
                                )}
                              </div>

                              {drillDownTotalPages > 1 && (
                                <PaginationBar
                                  embedded
                                  currentPage={safeDrillDownPage}
                                  totalPages={drillDownTotalPages}
                                  totalItems={drillDownTotalItems}
                                  startIndex={drillDownStartIdx + 1}
                                  endIndex={Math.min(
                                    drillDownStartIdx + drillDownPageSize,
                                    drillDownTotalItems
                                  )}
                                  pageSize={drillDownPageSize}
                                  pageSizeOptions={[10, 20, 50]}
                                  onPageChange={setDrillDownPage}
                                  onPageSizeChange={(sz) => {
                                    setDrillDownPageSize(sz);
                                    setDrillDownPage(1);
                                  }}
                                  itemLabel="matches"
                                />
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
});

MarketProbabilityCalibrationSection.displayName = 'MarketProbabilityCalibrationSection';
