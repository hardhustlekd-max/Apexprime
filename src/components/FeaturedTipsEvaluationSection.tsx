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
  AccumulatorTier,
  ALL_ACCUMULATOR_TIERS,
  FeaturedAccumulatorGroupDTO,
  FeaturedAccumulatorLegItem,
  FeaturedTipLegRecord,
  FeaturedTipsEvaluationResponse,
  FeaturedTipStatus,
  Fixture,
} from '../core/types.js';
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
  SegmentedTabs,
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

const TIER_META: Record<AccumulatorTier, { title: string; band: string }> = {
  LOW: { title: 'Low Risk', band: '1.80x – 3.50x' },
  MEDIUM: { title: 'Medium Target', band: '3.50x – 8.00x' },
  MEGA: { title: 'Mega Value', band: '8.00x – 50.00x' },
  MEGA_50_200: { title: 'Mega 50–200x', band: '50.00x – 200.00x' },
  MEGA_200_400: { title: 'Mega 200–400x', band: '200.00x – 400.00x' },
  MEGA_400_800: { title: 'Mega 400–800x', band: '400.00x – 800.00x' },
  MEGA_800_2000: { title: 'Mega 800–2000x', band: '800.00x – 2000.00x' },
};

const CORE_TIERS: AccumulatorTier[] = ['LOW', 'MEDIUM', 'MEGA'];
const MEGA_HIGH_ODDS_TIERS: AccumulatorTier[] = [
  'MEGA_50_200',
  'MEGA_200_400',
  'MEGA_400_800',
  'MEGA_800_2000',
];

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
  const [tierFilter, setTierFilter] = useState<'ALL' | AccumulatorTier>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | FeaturedTipStatus>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [expandedSlipIds, setExpandedSlipIds] = useState<Record<string, boolean>>({});
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(25);

  const lastSyncedKeyRef = useRef<string>('');
  const prevRefreshKeyRef = useRef<number>(refreshKey);

  const loadReport = useCallback(async (force = false) => {
    if (isLoadDataBlocked) {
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
    if (force) {
      setIsRefreshing(true);
    } else if (!reportRef.current) {
      setIsLoading(true);
    }
    try {
      const res = await EngineService.getFeaturedTipsEvaluation(force);
      if (res && res.summary) {
        setReport(res);
      }
    } catch (err) {
      console.error('Failed to load featured tips evaluation:', err);
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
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
  }, [subView, tierFilter, statusFilter, searchQuery]);

  const summary = report?.summary;
  const allSlips = report?.accumulators || [];
  const allLegs = report?.legs || [];

  const filteredSlips = useMemo<FeaturedAccumulatorGroupDTO[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    return allSlips.filter((slip) => {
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
  }, [allSlips, tierFilter, statusFilter, searchQuery]);

  const filteredLegs = useMemo<FeaturedTipLegRecord[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    return allLegs.filter((leg) => {
      if (tierFilter !== 'ALL' && !(leg.tiers || []).includes(tierFilter)) return false;
      if (statusFilter !== 'ALL' && leg.status !== statusFilter) return false;
      if (q) {
        const hay = `${leg.batchDate} ${leg.homeTeam} ${leg.awayTeam} ${leg.leagueName} ${leg.marketName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allLegs, tierFilter, statusFilter, searchQuery]);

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
            title="Featured 60%+ Tips Evaluation"
            icon={<Award className="w-4 h-4" />}
            size="md"
          />
          <span className="text-xs text-theme-sub">
            Pre-kickoff Top Winning league snapshots · Low / Medium / Mega (8x–2000x) slips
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

      {/* 4-Column KPI Strip */}
      {summary && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
          <StatTile
            label="Leg Accuracy (60% Target)"
            value={`${summary.legHitRate.toFixed(1)}%`}
            subValue={
              summary.settledLegs > 0
                ? `${summary.wonLegs}/${summary.settledLegs} settled · Avg ${summary.avgLegModelProb.toFixed(1)}%`
                : `${summary.totalLegs} tracked`
            }
            icon={<Target className="w-3.5 h-3.5" />}
            tone={
              summary.settledLegs === 0
                ? 'default'
                : summary.legHitRate >= 60
                ? 'accent'
                : summary.legHitRate >= 50
                ? 'info'
                : 'warning'
            }
            surface="card"
            progress={summary.settledLegs > 0 ? summary.legHitRate : undefined}
          />

          <StatTile
            label="Accumulator Slip Win Rate"
            value={`${summary.slipWinRate.toFixed(1)}%`}
            subValue={
              summary.settledSlips > 0
                ? `${summary.wonSlips}/${summary.settledSlips} won · ${summary.voidSlips} void`
                : `${summary.totalSlips} slips`
            }
            icon={<Layers className="w-3.5 h-3.5" />}
            tone={summary.wonSlips > 0 ? 'accent' : 'default'}
            surface="card"
            progress={summary.settledSlips > 0 ? summary.slipWinRate : undefined}
          />

          <StatTile
            label="Accumulator Flat ROI"
            value={`${summary.slipFlatRoiPct >= 0 ? '+' : ''}${summary.slipFlatRoiPct.toFixed(1)}%`}
            subValue={`Leg ROI ${summary.legFlatRoiPct >= 0 ? '+' : ''}${summary.legFlatRoiPct.toFixed(1)}% · Avg @${summary.avgLegOdds.toFixed(2)}`}
            icon={<TrendingUp className="w-3.5 h-3.5" />}
            tone={
              summary.settledSlips === 0
                ? 'default'
                : summary.slipFlatRoiPct >= 0
                ? 'accent'
                : 'danger'
            }
            surface="card"
          />

          <StatTile
            label="Pending / Tracked Slips"
            value={`${summary.pendingSlips}`}
            subValue={`${summary.totalSlips} slips · ${summary.totalLegs} legs (${summary.pendingLegs} open)`}
            icon={<Clock className="w-3.5 h-3.5" />}
            tone="info"
            surface="card"
          />
        </div>
      )}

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
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
              {CORE_TIERS.map(renderTierCard)}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              {MEGA_HIGH_ODDS_TIERS.map(renderTierCard)}
            </div>
          </div>
        );
      })()}

      {/* Sub-View Switcher & Filters */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-2.5">
        <SegmentedTabs<EvalSubView>
          items={[
            { id: 'SLIPS', label: 'Accumulator Slips', count: filteredSlips.length },
            { id: 'LEGS', label: 'Individual Featured Legs', count: filteredLegs.length },
          ]}
          value={subView}
          onChange={setSubView}
          variant="card"
          size="md"
          ariaLabel="Switch between accumulator slips and individual legs"
        />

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
          description="Open the Featured Tips tab when Top Winning league matches are priced by Melbet to snapshot 60%+ legs and Low, Medium, and Mega (8x–2000x) slips for automatic post-match grading."
          minHeight="min-h-[11rem]"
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
                                    />{' '}
                                    <span className="text-theme-sub font-normal">vs</span>{' '}
                                    <TeamName
                                      name={leg.awayTeam}
                                      leagueName={leg.leagueName}
                                      fixtureId={leg.fixtureId}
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
                        />{' '}
                        <span className="text-theme-sub font-normal">vs</span>{' '}
                        <TeamName
                          name={leg.awayTeam}
                          leagueCode={leg.league}
                          leagueName={leg.leagueName}
                          fixtureId={leg.fixtureId}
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
