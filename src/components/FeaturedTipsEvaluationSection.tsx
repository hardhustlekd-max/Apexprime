import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Award,
  CheckCircle2,
  ChevronDown,
  Clock,
  Layers,
  MinusCircle,
  RefreshCw,
  Search,
  ShieldCheck,
  Target,
  TrendingUp,
  XCircle,
} from 'lucide-react';
import {
  AccumulatorRegime,
  AccumulatorTier,
  ALL_ACCUMULATOR_TIERS,
  FeaturedAccumulatorGroupDTO,
  FeaturedAccumulatorLegItem,
  FeaturedTipLegRecord,
  FeaturedTipsEvaluationResponse,
  FeaturedTipStatus,
  Fixture,
  LEGACY_ACCUMULATOR_TIERS,
  PRECISION_ACCUMULATOR_TIERS,
  TOTAL_ODDS_ACCUMULATOR_TIERS,
} from '../core/types.js';
import { getTierRegime } from '../core/featuredAccumulatorBuilder.js';
import { EngineService } from '../services/engineService.js';
import { formatMatchDateTime } from '../core/dateUtils.js';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  LoadingState,
  PaginationBar,
  SectionHeader,
  Select,
  StatTile,
  TeamName,
} from './ui/index.js';

interface FeaturedTipsEvaluationSectionProps {
  onSelectDetail?: (fixture: Fixture) => void;
  refreshKey?: number;
  reopenEpoch?: number;
  isLoadDataEnabled?: boolean;
  isLoadDataBlocked?: boolean;
}

type EvalSubView = 'SLIPS' | 'LEGS';
type RegimeFilter = 'TOTAL_ODDS' | 'VALUE_PRECISION' | 'PRECISION_90' | 'LEGACY' | 'ALL';

const TIER_META: Record<AccumulatorTier, { title: string; band: string }> = {
  ODDS_4_8: { title: '4 – 8x Odds', band: '4–8x' },
  ODDS_8_20: { title: '8 – 20x Odds', band: '8–20x' },
  ODDS_20_50: { title: '20 – 50x Odds', band: '20–50x' },
  ODDS_50_100: { title: '50 – 100x Odds', band: '50–100x' },
  ODDS_100_300: { title: '100 – 300x Odds', band: '100–300x' },
  ODDS_300_600: { title: '300 – 600x Odds', band: '300–600x' },
  ODDS_600_1200: { title: '600 – 1200x Odds', band: '600–1200x' },
  ODDS_1200_PLUS: { title: '1200x+ Odds', band: '>1200x' },
  SAFE_TREBLE: { title: 'Value Treble', band: '3 legs' },
  FOLD_5: { title: '5-Fold Acca', band: '5 legs' },
  FOLD_10: { title: '10-Fold Acca', band: '10 legs' },
  FOLD_15: { title: '15-Fold Acca', band: '15 legs' },
  FOLD_20: { title: '20-Fold Acca', band: '20 legs' },
  SAFE_SINGLE: { title: 'Single Banker (Historical)', band: '1 leg' },
  SAFE_DOUBLE: { title: 'Safe Double (Historical)', band: '2 legs' },
  LOW: { title: 'Low Risk', band: 'Legacy · 1.8x–3.5x' },
  MEDIUM: { title: 'Medium Target', band: 'Legacy · 3.5x–8x' },
  MEGA: { title: 'Mega Value', band: 'Legacy · 8x–50x' },
  MEGA_50_200: { title: 'Mega 50–200x', band: 'Legacy' },
  MEGA_200_400: { title: 'Mega 200–400x', band: 'Legacy' },
  MEGA_400_800: { title: 'Mega 400–800x', band: 'Legacy' },
  MEGA_800_2000: { title: 'Mega 800–2000x', band: 'Legacy' },
};

const TOTAL_ODDS_TIERS: AccumulatorTier[] = TOTAL_ODDS_ACCUMULATOR_TIERS;
const PRECISION_TIERS: AccumulatorTier[] = PRECISION_ACCUMULATOR_TIERS;
const LEGACY_TIERS: AccumulatorTier[] = LEGACY_ACCUMULATOR_TIERS;

function getTierMeta(tier: AccumulatorTier, fallbackLabel?: string): { title: string; band: string } {
  return TIER_META[tier] || { title: fallbackLabel || tier, band: '' };
}

function statusBadgeProps(status: FeaturedTipStatus): {
  label: string;
  variant: 'success' | 'danger' | 'default' | 'warning';
  icon: React.ReactNode;
} {
  switch (status) {
    case 'WON':
      return {
        label: 'Hit',
        variant: 'success',
        icon: <CheckCircle2 className="w-3 h-3" />,
      };
    case 'LOST':
      return {
        label: 'Missed',
        variant: 'danger',
        icon: <XCircle className="w-3 h-3" />,
      };
    case 'VOID':
      return {
        label: 'Void',
        variant: 'default',
        icon: <MinusCircle className="w-3 h-3" />,
      };
    default:
      return {
        label: 'Pending',
        variant: 'warning',
        icon: <Clock className="w-3 h-3" />,
      };
  }
}

function toMinimalFixture(item: {
  fixtureId: string;
  league: string;
  leagueName: string;
  homeTeam: string;
  awayTeam: string;
  matchDate: string;
  kickOffTime: string;
  timestamp?: number;
  homeScore?: number | null;
  awayScore?: number | null;
  status: FeaturedTipStatus;
}): Fixture {
  const hasScore =
    item.homeScore !== null &&
    item.homeScore !== undefined &&
    item.awayScore !== null &&
    item.awayScore !== undefined;
  return {
    id: item.fixtureId,
    providerId: 'FLASHSCORE',
    league: item.league,
    leagueName: item.leagueName,
    homeTeam: item.homeTeam,
    awayTeam: item.awayTeam,
    matchDate: item.matchDate,
    kickOffTime: item.kickOffTime,
    timestamp: item.timestamp,
    status: item.status === 'VOID' ? 'CANCELLED' : hasScore ? 'FINISHED' : 'SCHEDULED',
    score: hasScore
      ? { home: Number(item.homeScore), away: Number(item.awayScore) }
      : undefined,
  };
}

export const FeaturedTipsEvaluationSection: React.FC<FeaturedTipsEvaluationSectionProps> = ({
  onSelectDetail,
  refreshKey = 0,
  reopenEpoch = 0,
  isLoadDataEnabled = true,
  isLoadDataBlocked = false,
}) => {
  const initialSnapRef = useRef<FeaturedTipsEvaluationResponse | null | undefined>(undefined);
  if (initialSnapRef.current === undefined) {
    initialSnapRef.current = EngineService.getCachedFeaturedTipsEvaluationSnapshotSync();
  }
  const initialSnap = initialSnapRef.current;

  const [report, setReport] = useState<FeaturedTipsEvaluationResponse | null>(() => initialSnap || null);
  const reportRef = useRef<FeaturedTipsEvaluationResponse | null>(report);
  reportRef.current = report;

  const [isLoading, setIsLoading] = useState<boolean>(
    () => Boolean(isLoadDataEnabled && !initialSnap)
  );
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [subView, setSubView] = useState<EvalSubView>('SLIPS');
  const [regimeFilter, setRegimeFilter] = useState<RegimeFilter>('TOTAL_ODDS');
  const [tierFilter, setTierFilter] = useState<'ALL' | AccumulatorTier>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | FeaturedTipStatus>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [expandedSlipIds, setExpandedSlipIds] = useState<Record<string, boolean>>({});
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(25);

  const lastSyncedKeyRef = useRef<string>('');
  const prevRefreshKeyRef = useRef<number>(refreshKey);
  const isMountedRef = useRef<boolean>(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const loadReport = useCallback(async (force = false) => {
    if (isLoadDataBlocked) {
      if (isMountedRef.current) {
        setReport(null);
        setIsLoading(false);
        setIsRefreshing(false);
      }
      return;
    }
    if (!isLoadDataEnabled) {
      if (isMountedRef.current) {
        setIsLoading(false);
        setIsRefreshing(false);
      }
      return;
    }
    if (force) {
      setIsRefreshing(true);
    } else if (!reportRef.current) {
      setIsLoading(true);
    }
    try {
      const res = await EngineService.getFeaturedTipsEvaluation(force);
      if (isMountedRef.current && res && res.summary) {
        setReport(res);
      }
    } catch (err) {
      console.error('Failed to load featured tips evaluation:', err);
    } finally {
      if (isMountedRef.current) {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    }
  }, [isLoadDataEnabled, isLoadDataBlocked]);

  useEffect(() => {
    if (isLoadDataBlocked) {
      lastSyncedKeyRef.current = '';
      setReport(null);
      setIsLoading(false);
      setIsRefreshing(false);
      return;
    }
    if (!isLoadDataEnabled) {
      setIsLoading(false);
      setIsRefreshing(false);
      return;
    }
    const syncKey = `${reopenEpoch}:${refreshKey}`;
    if (lastSyncedKeyRef.current === syncKey) return;
    const isRefreshBump = refreshKey !== prevRefreshKeyRef.current && refreshKey > 0;
    prevRefreshKeyRef.current = refreshKey;
    lastSyncedKeyRef.current = syncKey;
    void loadReport(isRefreshBump);
  }, [isLoadDataEnabled, isLoadDataBlocked, loadReport, refreshKey, reopenEpoch]);

  const hasMountedFilterRef = useRef<boolean>(false);
  useEffect(() => {
    if (!hasMountedFilterRef.current) {
      hasMountedFilterRef.current = true;
      return;
    }
    setCurrentPage(1);
  }, [subView, regimeFilter, tierFilter, statusFilter, searchQuery]);

  const summary = report?.summary;
  const allSlips = report?.accumulators || [];
  const allLegs = report?.legs || [];

  const totalOddsSlipsCount = useMemo(
    () => allSlips.filter((s) => (s.regime ?? getTierRegime(s.tier)) === 'TOTAL_ODDS').length,
    [allSlips]
  );
  const valuePrecisionSlipsCount = useMemo(
    () => allSlips.filter((s) => (s.regime ?? getTierRegime(s.tier)) === 'VALUE_PRECISION').length,
    [allSlips]
  );
  const precisionSlipsCount = useMemo(
    () => allSlips.filter((s) => (s.regime ?? getTierRegime(s.tier)) === 'PRECISION_90').length,
    [allSlips]
  );
  const legacySlipsCount = useMemo(
    () => allSlips.filter((s) => (s.regime ?? getTierRegime(s.tier)) === 'LEGACY').length,
    [allSlips]
  );

  const legRegime = (leg: FeaturedTipLegRecord): AccumulatorRegime => {
    if (
      leg.regime === 'TOTAL_ODDS' ||
      leg.regime === 'VALUE_PRECISION' ||
      leg.regime === 'PRECISION_90' ||
      leg.regime === 'LEGACY'
    ) {
      return leg.regime;
    }
    if ((leg.tiers || []).some((t) => getTierRegime(t) === 'TOTAL_ODDS')) return 'TOTAL_ODDS';
    if (leg.marketTier === 'A' || leg.marketTier === 'B') return 'VALUE_PRECISION';
    if ((leg.tiers || []).some((t) => getTierRegime(t) === 'VALUE_PRECISION')) return 'VALUE_PRECISION';
    return 'LEGACY';
  };

  const filteredSlips = useMemo<FeaturedAccumulatorGroupDTO[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    return allSlips.filter((slip) => {
      const slipRegime = slip.regime ?? getTierRegime(slip.tier);
      if (regimeFilter !== 'ALL' && slipRegime !== regimeFilter) return false;
      if (tierFilter !== 'ALL' && slip.tier !== tierFilter) return false;
      if (statusFilter !== 'ALL' && slip.status !== statusFilter) return false;
      if (q) {
        const hay = [
          slip.batchDate,
          slip.label,
          slip.tier,
          ...slip.legs.map((l) => `${l.homeTeam} ${l.awayTeam} ${l.leagueName} ${l.marketName}`),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allSlips, regimeFilter, tierFilter, statusFilter, searchQuery]);

  const filteredLegs = useMemo<FeaturedTipLegRecord[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    return allLegs.filter((leg) => {
      if (regimeFilter !== 'ALL' && legRegime(leg) !== regimeFilter) return false;
      if (tierFilter !== 'ALL' && !(leg.tiers || []).includes(tierFilter)) return false;
      if (statusFilter !== 'ALL' && leg.status !== statusFilter) return false;
      if (q) {
        const hay = `${leg.batchDate} ${leg.homeTeam} ${leg.awayTeam} ${leg.leagueName} ${leg.marketName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allLegs, regimeFilter, tierFilter, statusFilter, searchQuery]);

  const activeItemsCount = subView === 'SLIPS' ? filteredSlips.length : filteredLegs.length;
  const totalPages = Math.max(1, Math.ceil(activeItemsCount / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const startIdx = (safePage - 1) * pageSize;
  const paginatedSlips = filteredSlips.slice(startIdx, startIdx + pageSize);
  const paginatedLegs = filteredLegs.slice(startIdx, startIdx + pageSize);

  const toggleSlipExpanded = (id: string) => {
    setExpandedSlipIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  if (isLoading && !report) {
    return (
      <LoadingState
        variant="spinner"
        minHeight="min-h-[12rem]"
        label="Loading featured tips evaluation..."
      />
    );
  }

  return (
    <div className="space-y-3">
      {/* Header Toolbar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <SectionHeader
            title="Featured Tips Evaluation"
            icon={<Award className="w-4 h-4" />}
            size="md"
          />
          <span className="text-xs text-theme-sub">
            {regimeFilter === 'TOTAL_ODDS'
              ? '>90% data · >70% engine % · ≥1.20 Melbet odds across 8 total-odds categories'
              : regimeFilter === 'VALUE_PRECISION'
              ? '70–80%+ EV slips · Pre-kickoff snapshots'
              : regimeFilter === 'PRECISION_90'
              ? '90%+ precision slips · Pre-kickoff snapshots'
              : regimeFilter === 'LEGACY'
              ? 'Historical legacy archive (read-only baseline)'
              : 'Combined accumulator snapshot history'}
          </span>
        </div>

        <Button
          variant="secondary"
          size="sm"
          onClick={() => void loadReport(true)}
          disabled={isRefreshing || !isLoadDataEnabled}
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
          <span>{isRefreshing ? 'Reconciling...' : 'Refresh & Reconcile'}</span>
        </Button>
      </div>

      {/* Regime Selector Grid */}
      <div
        role="group"
        aria-label="Filter evaluation by accumulator regime"
        className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2"
      >
        {(
          [
            { id: 'TOTAL_ODDS' as const, label: 'Total Odds Bands', count: totalOddsSlipsCount },
            { id: 'VALUE_PRECISION' as const, label: '70–80%+ EV', count: valuePrecisionSlipsCount },
            { id: 'PRECISION_90' as const, label: '90%+ Precision', count: precisionSlipsCount },
            { id: 'LEGACY' as const, label: 'Legacy', count: legacySlipsCount },
            { id: 'ALL' as const, label: 'All History', count: allSlips.length },
          ] as const
        ).map((item) => {
          const isActive = regimeFilter === item.id;
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={isActive}
              onClick={() => {
                setRegimeFilter(item.id);
                setTierFilter('ALL');
              }}
              className={`px-3 py-2 rounded-xl border text-left transition-colors cursor-pointer flex items-center justify-between gap-2 min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                isActive
                  ? 'border-theme-primary bg-theme-primary-subtle/50 text-theme-main'
                  : 'border-theme-subdued bg-theme-card hover:bg-theme-card-elevated text-theme-sub'
              }`}
            >
              <span className="text-xs font-semibold truncate">{item.label}</span>
              <span
                className={`text-xs font-semibold tabular-nums shrink-0 ${
                  isActive ? 'text-theme-primary' : 'text-theme-dim'
                }`}
              >
                {item.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* 4-Column KPI Strip (scoped to active regime) */}
      {summary && (() => {
        const activeRegimeStats =
          regimeFilter === 'TOTAL_ODDS'
            ? summary.byRegime?.TOTAL_ODDS
            : regimeFilter === 'VALUE_PRECISION'
            ? summary.byRegime?.VALUE_PRECISION
            : regimeFilter === 'PRECISION_90'
            ? summary.byRegime?.PRECISION_90
            : regimeFilter === 'LEGACY'
            ? summary.byRegime?.LEGACY
            : undefined;
        const kpiSlipsTotal = activeRegimeStats?.total ?? summary.totalSlips;
        const kpiSlipsSettled = activeRegimeStats?.settled ?? summary.settledSlips;
        const kpiSlipsWon = activeRegimeStats?.won ?? summary.wonSlips;
        const kpiSlipsVoid = activeRegimeStats?.voidCount ?? summary.voidSlips;
        const kpiSlipsPending = activeRegimeStats?.pending ?? summary.pendingSlips;
        const kpiSlipWinRate = activeRegimeStats?.winRate ?? summary.slipWinRate;
        const kpiSlipRoi = activeRegimeStats?.flatRoiPct ?? summary.slipFlatRoiPct;

        const scopedLegsWon = filteredLegs.filter((l) => l.status === 'WON').length;
        const scopedLegsLost = filteredLegs.filter((l) => l.status === 'LOST').length;
        const scopedLegsSettled = scopedLegsWon + scopedLegsLost;
        const scopedLegHitRate =
          scopedLegsSettled > 0 ? Number(((scopedLegsWon / scopedLegsSettled) * 100).toFixed(1)) : 0;
        const scopedLegProbAvg =
          filteredLegs.length > 0
            ? Number(
                (
                  (filteredLegs.reduce((s, l) => s + (l.effectiveProb ?? l.modelProb), 0) /
                    filteredLegs.length) *
                  100
                ).toFixed(1)
              )
            : 0;
        const targetLabel =
          regimeFilter === 'VALUE_PRECISION'
            ? 'Slip Win Rate (+EV Regime)'
            : regimeFilter === 'PRECISION_90'
            ? 'Slip Win Rate (90%+ Target)'
            : 'Accumulator Slip Win Rate';

        return (
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
            <StatTile
              label={targetLabel}
              value={kpiSlipsSettled > 0 ? `${kpiSlipWinRate.toFixed(1)}%` : '—'}
              subValue={
                kpiSlipsSettled > 0
                  ? `${kpiSlipsWon}/${kpiSlipsSettled} won · ${kpiSlipsVoid} void`
                  : `${kpiSlipsTotal} tracked slips`
              }
              icon={<Layers className="w-3.5 h-3.5" />}
              tone={
                kpiSlipsSettled === 0
                  ? 'default'
                  : regimeFilter === 'PRECISION_90' && kpiSlipWinRate >= 90
                  ? 'accent'
                  : kpiSlipWinRate >= 70
                  ? 'info'
                  : 'warning'
              }
              surface="card"
              progress={kpiSlipsSettled > 0 ? kpiSlipWinRate : undefined}
            />

            <StatTile
              label="Leg Accuracy"
              value={scopedLegsSettled > 0 ? `${scopedLegHitRate.toFixed(1)}%` : '—'}
              subValue={
                scopedLegsSettled > 0
                  ? `${scopedLegsWon}/${scopedLegsSettled} settled · Avg ${scopedLegProbAvg.toFixed(1)}%`
                  : `${filteredLegs.length} tracked legs`
              }
              icon={<Target className="w-3.5 h-3.5" />}
              tone={
                scopedLegsSettled === 0
                  ? 'default'
                  : scopedLegHitRate >= 90
                  ? 'accent'
                  : scopedLegHitRate >= 75
                  ? 'info'
                  : 'warning'
              }
              surface="card"
              progress={scopedLegsSettled > 0 ? scopedLegHitRate : undefined}
            />

            <StatTile
              label="Flat Slip ROI"
              value={kpiSlipsSettled > 0 ? `${kpiSlipRoi >= 0 ? '+' : ''}${kpiSlipRoi.toFixed(1)}%` : '—'}
              subValue={`Overall Leg ROI ${summary.legFlatRoiPct >= 0 ? '+' : ''}${summary.legFlatRoiPct.toFixed(1)}% · Avg @${summary.avgLegOdds.toFixed(2)}`}
              icon={<TrendingUp className="w-3.5 h-3.5" />}
              tone={
                kpiSlipsSettled === 0
                  ? 'default'
                  : kpiSlipRoi >= 0
                  ? 'accent'
                  : 'danger'
              }
              surface="card"
            />

            <StatTile
              label="Pending / Tracked Slips"
              value={`${kpiSlipsPending}`}
              subValue={`${kpiSlipsTotal} slips · ${filteredLegs.length} legs`}
              icon={<Clock className="w-3.5 h-3.5" />}
              tone="info"
              surface="card"
            />
          </div>
        );
      })()}

      {/* Per-Tier Performance Strip */}
      {summary && (() => {
        const renderTierCard = (tier: AccumulatorTier) => {
          const stats = summary.byTier[tier] || {
            total: 0,
            won: 0,
            lost: 0,
            voided: 0,
            pending: 0,
            settled: 0,
            winRate: 0,
            flatProfitUnits: 0,
            flatRoiPct: 0,
            avgTotalOdds: 0,
          };
          const meta = getTierMeta(tier);
          return (
            <Card
              key={tier}
              surface="default"
              padding="sm"
              radius="xl"
              className="flex items-center justify-between gap-3"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <ShieldCheck className="w-3.5 h-3.5 text-theme-primary shrink-0" />
                  <span className="text-xs font-semibold text-theme-main">{meta.title}</span>
                  {meta.band && (
                    <span className="text-2xs text-theme-dim tabular-nums">{meta.band}</span>
                  )}
                </div>
                <div className="mt-1 flex items-center gap-2 text-xs text-theme-sub tabular-nums flex-wrap">
                  <span>
                    <strong className="text-theme-main">{stats.won}</strong>W–
                    <strong className="text-theme-main">{stats.lost}</strong>L
                  </span>
                  {stats.pending > 0 && (
                    <>
                      <span aria-hidden="true" className="text-theme-dim">·</span>
                      <span>{stats.pending} pending</span>
                    </>
                  )}
                  <span aria-hidden="true" className="text-theme-dim">·</span>
                  <span>Avg {stats.avgTotalOdds.toFixed(2)}x</span>
                </div>
              </div>

              <div className="text-right shrink-0 tabular-nums">
                <div className="text-sm font-bold text-theme-main leading-none">
                  {stats.settled > 0 ? `${stats.winRate.toFixed(1)}%` : '—'}
                </div>
                <div
                  className={`text-2xs font-semibold mt-1 ${
                    stats.settled === 0
                      ? 'text-theme-dim'
                      : stats.flatRoiPct >= 0
                      ? 'text-theme-success'
                      : 'text-theme-danger'
                  }`}
                >
                  {stats.settled > 0
                    ? `${stats.flatRoiPct >= 0 ? '+' : ''}${stats.flatRoiPct.toFixed(1)}% ROI`
                    : `${stats.total} tracked`}
                </div>
              </div>
            </Card>
          );
        };

        return (
          <div className="space-y-2.5">
            {(regimeFilter === 'TOTAL_ODDS' || regimeFilter === 'ALL') && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                {TOTAL_ODDS_TIERS.map(renderTierCard)}
              </div>
            )}
            {(regimeFilter === 'VALUE_PRECISION' || regimeFilter === 'PRECISION_90' || regimeFilter === 'ALL') && (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                {PRECISION_TIERS.map(renderTierCard)}
              </div>
            )}
            {(regimeFilter === 'LEGACY' || regimeFilter === 'ALL') && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                {LEGACY_TIERS.map(renderTierCard)}
              </div>
            )}
          </div>
        );
      })()}

      {/* Sub-View Switcher & Filters */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-2.5">
        <div
          role="group"
          aria-label="Switch between accumulator slips and individual legs"
          className="grid grid-cols-2 sm:inline-grid sm:grid-cols-2 gap-1.5 shrink-0"
        >
          {(
            [
              { id: 'SLIPS' as const, label: 'Slips', count: filteredSlips.length },
              { id: 'LEGS' as const, label: 'Featured Legs', count: filteredLegs.length },
            ] as const
          ).map((item) => {
            const isActive = subView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={isActive}
                onClick={() => setSubView(item.id)}
                className={`h-8 px-3 rounded-xl border text-xs inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  isActive
                    ? 'border-theme-primary bg-theme-primary-subtle text-theme-primary font-semibold'
                    : 'border-theme-subdued bg-theme-card text-theme-sub hover:text-theme-main font-medium'
                }`}
              >
                <span>{item.label}</span>
                <span className="text-2xs tabular-nums opacity-80">{item.count}</span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2 flex-wrap flex-1 md:justify-end">
          <Input
            inputSize="sm"
            surface="card"
            containerClassName="w-full sm:w-52"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onClear={() => setSearchQuery('')}
            placeholder="Search team, league, date..."
            leftIcon={<Search className="w-3.5 h-3.5" />}
          />

          <Select
            selectSize="sm"
            surface="card"
            value={tierFilter}
            onChange={(e) => setTierFilter(e.target.value as 'ALL' | AccumulatorTier)}
            aria-label="Filter by accumulator tier"
            options={[
              { value: 'ALL', label: 'All Tiers' },
              ...ALL_ACCUMULATOR_TIERS.map((tier) => {
                const meta = getTierMeta(tier);
                return {
                  value: tier,
                  label: meta.band ? `${meta.title} (${meta.band})` : meta.title,
                };
              }),
            ]}
          />

          <Select
            selectSize="sm"
            surface="card"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'ALL' | FeaturedTipStatus)}
            aria-label="Filter by settlement outcome"
            options={[
              { value: 'ALL', label: 'All Outcomes' },
              { value: 'WON', label: 'Hit' },
              { value: 'LOST', label: 'Missed' },
              { value: 'VOID', label: 'Void' },
              { value: 'PENDING', label: 'Pending' },
            ]}
          />
        </div>
      </div>

      {/* Content Area */}
      {allSlips.length === 0 && allLegs.length === 0 ? (
        <EmptyState
          icon={<Award className="w-5 h-5" />}
          title="No persisted featured tips or accumulators yet"
          description="Open Featured Tips when verified proven-league matches are priced by Melbet to snapshot 90%+ precision slips for automatic post-match grading."
          minHeight="min-h-[11rem]"
        />
      ) : activeItemsCount === 0 && regimeFilter === 'PRECISION_90' && legacySlipsCount > 0 ? (
        <EmptyState
          icon={<ShieldCheck className="w-5 h-5" />}
          title="No 90%+ precision slips recorded yet"
          description={`Pre-redesign results are kept separate in Legacy Archive (${legacySlipsCount} slips) so post-redesign accuracy is measured honestly against the 90%+ target.`}
          minHeight="min-h-[10rem]"
          actions={
            <Button variant="secondary" size="sm" onClick={() => setRegimeFilter('LEGACY')}>
              View Legacy Archive ({legacySlipsCount})
            </Button>
          }
        />
      ) : activeItemsCount === 0 ? (
        <EmptyState
          icon={<Search className="w-5 h-5" />}
          title="No featured entries match your active filters"
          minHeight="min-h-[9rem]"
        />
      ) : subView === 'SLIPS' ? (
        <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
          <div className="divide-y divide-[var(--border-subdued)]">
            {paginatedSlips.map((slip) => {
              const badge = statusBadgeProps(slip.status);
              const meta = getTierMeta(slip.tier, slip.label);
              const isExpanded = Boolean(expandedSlipIds[slip.id]);
              const settledCount = slip.wonLegs + slip.lostLegs + slip.voidLegs;
              const returnDisplay =
                slip.status === 'WON'
                  ? `+${(slip.settledReturnUnits ?? (slip.effectiveSettledOdds ?? slip.totalOdds) - 1).toFixed(2)}u`
                  : slip.status === 'LOST'
                  ? '-1.00u'
                  : slip.status === 'VOID'
                  ? '0.00u'
                  : 'Open';

              return (
                <div key={slip.id} className="bg-theme-card">
                  <button
                    type="button"
                    onClick={() => toggleSlipExpanded(slip.id)}
                    aria-expanded={isExpanded}
                    className="w-full text-left px-3.5 py-2.5 hover:bg-theme-card-elevated transition-colors cursor-pointer flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-xs text-theme-sub tabular-nums flex-wrap">
                        <span className="font-semibold text-theme-main">{slip.batchDate}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-semibold text-theme-primary">
                          {meta.title}{meta.band ? ` (${meta.band})` : ''}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>
                          {slip.wonLegs}/{slip.legCount} legs hit
                          {slip.voidLegs > 0 ? ` · ${slip.voidLegs} void` : ''}
                          {slip.status === 'PENDING' && settledCount < slip.legCount
                            ? ` · ${slip.legCount - settledCount} pending`
                            : ''}
                        </span>
                      </div>

                      <div className="flex items-center gap-2 mt-1 text-sm tabular-nums flex-wrap">
                        <span className="font-bold text-theme-primary">
                          @{slip.totalOdds.toFixed(2)}x
                        </span>
                        {slip.effectiveSettledOdds !== undefined &&
                          slip.status === 'WON' &&
                          Math.abs(slip.effectiveSettledOdds - slip.totalOdds) >= 0.01 && (
                            <>
                              <span aria-hidden="true" className="text-theme-dim">·</span>
                              <span className="text-xs text-theme-sub">
                                Settled @{slip.effectiveSettledOdds.toFixed(2)}x
                              </span>
                            </>
                          )}
                        <span aria-hidden="true" className="text-theme-dim">·</span>
                        <span className="text-xs text-theme-sub">
                          {(slip.combinedProb * 100).toFixed(1)}% slip prob
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between sm:justify-end gap-2.5 shrink-0 tabular-nums">
                      <span
                        className={`text-xs font-bold ${
                          slip.status === 'WON'
                            ? 'text-theme-success'
                            : slip.status === 'LOST'
                            ? 'text-theme-danger'
                            : 'text-theme-sub'
                        }`}
                      >
                        {returnDisplay}
                      </span>
                      <Badge variant={badge.variant} size="sm">
                        {badge.icon}
                        <span>{badge.label}</span>
                      </Badge>
                      <ChevronDown
                        className={`w-4 h-4 text-theme-sub transition-transform duration-150 ${
                          isExpanded ? 'rotate-180 text-theme-primary' : ''
                        }`}
                      />
                    </div>
                  </button>

                  {isExpanded && (
                    <div className="bg-theme-subtle border-t border-theme-subdued px-3.5 py-2.5 overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs tabular-nums">
                        <thead className="text-2xs font-semibold uppercase tracking-wide text-theme-sub border-b border-theme-subdued">
                          <tr>
                            <th className="py-1.5 pr-3">Match</th>
                            <th className="py-1.5 px-2">Pick & Odds</th>
                            <th className="py-1.5 px-2">Model Prob</th>
                            <th className="py-1.5 px-2 text-center">Score</th>
                            <th className="py-1.5 pl-2 text-right">Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--border-subdued)]">
                          {slip.legs.map((leg: FeaturedAccumulatorLegItem) => {
                            const legBadge = statusBadgeProps(leg.status);
                            const { dateStr, timeStr } = formatMatchDateTime(
                              leg.matchDate,
                              leg.kickOffTime,
                              leg.timestamp
                            );
                            const hasScore =
                              leg.homeScore !== null &&
                              leg.homeScore !== undefined &&
                              leg.awayScore !== null &&
                              leg.awayScore !== undefined;
                            return (
                              <tr
                                key={leg.legId}
                                onClick={() =>
                                  onSelectDetail &&
                                  onSelectDetail(toMinimalFixture(leg))
                                }
                                className={
                                  onSelectDetail
                                    ? 'hover:bg-theme-card-elevated cursor-pointer transition-colors'
                                    : ''
                                }
                              >
                                <td className="py-2 pr-3 min-w-[11rem]">
                                  <div className="font-semibold text-theme-main">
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
                                  </div>
                                  <div className="text-2xs text-theme-sub">
                                    {leg.leagueName} · {dateStr} {timeStr}
                                  </div>
                                </td>
                                <td className="py-2 px-2 whitespace-nowrap">
                                  <span className="font-semibold text-theme-model-pick">
                                    {leg.marketName}
                                  </span>{' '}
                                  <span className="text-theme-primary font-semibold">
                                    @{leg.melbetOdds.toFixed(2)}
                                  </span>
                                </td>
                                <td className="py-2 px-2 whitespace-nowrap text-theme-main font-medium">
                                  {(leg.modelProb * 100).toFixed(1)}%
                                </td>
                                <td className="py-2 px-2 text-center font-semibold text-theme-main whitespace-nowrap">
                                  {hasScore ? `${leg.homeScore}–${leg.awayScore}` : '—'}
                                </td>
                                <td className="py-2 pl-2 text-right whitespace-nowrap">
                                  <Badge variant={legBadge.variant} size="xs">
                                    {legBadge.icon}
                                    <span>{legBadge.label}</span>
                                  </Badge>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <PaginationBar
            embedded
            currentPage={safePage}
            totalPages={totalPages}
            totalItems={activeItemsCount}
            startIndex={startIdx + 1}
            endIndex={Math.min(startIdx + pageSize, activeItemsCount)}
            pageSize={pageSize}
            pageSizeOptions={[10, 25, 50, 100]}
            onPageChange={setCurrentPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setCurrentPage(1);
            }}
            itemLabel="slips"
          />
        </Card>
      ) : (
        <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
          <div className="divide-y divide-[var(--border-subdued)]">
            {paginatedLegs.map((leg) => {
              const badge = statusBadgeProps(leg.status);
              const { dateStr, timeStr } = formatMatchDateTime(
                leg.matchDate,
                leg.kickOffTime,
                leg.timestamp
              );
              const hasScore =
                leg.homeScore !== null &&
                leg.homeScore !== undefined &&
                leg.awayScore !== null &&
                leg.awayScore !== undefined;
              const tiersStr = (leg.tiers || []).join(' · ');

              return (
                <div
                  key={leg.id}
                  role={onSelectDetail ? 'button' : undefined}
                  tabIndex={onSelectDetail ? 0 : undefined}
                  onClick={() => onSelectDetail && onSelectDetail(toMinimalFixture(leg))}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && onSelectDetail) {
                      e.preventDefault();
                      onSelectDetail(toMinimalFixture(leg));
                    }
                  }}
                  className={`px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 transition-colors ${
                    onSelectDetail
                      ? 'hover:bg-theme-card-elevated cursor-pointer'
                      : ''
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-xs text-theme-sub tabular-nums flex-wrap">
                      <span className="truncate font-medium">{leg.leagueName}</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {dateStr} {timeStr}
                      </span>
                      {tiersStr && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-semibold text-theme-primary">{tiersStr}</span>
                        </>
                      )}
                    </div>

                    <div className="text-sm font-semibold text-theme-main mt-0.5 flex items-center gap-2 flex-wrap">
                      <span>
                        <TeamName
                          name={leg.homeTeam}
                          leagueCode={leg.league}
                          leagueName={leg.leagueName}
                          fixtureId={leg.fixtureId}
                          disabled
                        />{' '}
                        <span className="text-theme-sub font-normal">vs</span>{' '}
                        <TeamName
                          name={leg.awayTeam}
                          leagueCode={leg.league}
                          leagueName={leg.leagueName}
                          fixtureId={leg.fixtureId}
                          disabled
                        />
                      </span>
                      {hasScore && (
                        <span className="text-xs font-bold text-theme-primary tabular-nums">
                          ({leg.homeScore}–{leg.awayScore})
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 mt-0.5 text-xs tabular-nums flex-wrap">
                      <span className="font-semibold text-theme-model-pick">{leg.marketName}</span>
                      <span className="text-theme-sub">
                        ({(leg.modelProb * 100).toFixed(1)}% · Melbet @{leg.melbetOdds.toFixed(2)} · Fair @
                        {leg.fairOdds.toFixed(2)})
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-2 shrink-0 tabular-nums">
                    <Badge variant={badge.variant} size="sm">
                      {badge.icon}
                      <span>{badge.label}</span>
                    </Badge>
                  </div>
                </div>
              );
            })}
          </div>

          <PaginationBar
            embedded
            currentPage={safePage}
            totalPages={totalPages}
            totalItems={activeItemsCount}
            startIndex={startIdx + 1}
            endIndex={Math.min(startIdx + pageSize, activeItemsCount)}
            pageSize={pageSize}
            pageSizeOptions={[10, 25, 50, 100]}
            onPageChange={setCurrentPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setCurrentPage(1);
            }}
            itemLabel="legs"
          />
        </Card>
      )}
    </div>
  );
};
