import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  MinusCircle,
  Percent,
  RefreshCw,
  Search,
  ShieldCheck,
  Target,
  TrendingUp,
  XCircle,
} from 'lucide-react';
import {
  Fixture,
  ValueEdgeEvaluationResponse,
  ValueEdgeRecommendationRecord,
  ValueEdgeRecommendationStatus,
  ValueEdgeTier,
} from '../core/types.js';
import { formatMatchDateTime } from '../core/dateUtils.js';
import { EngineService } from '../services/engineService.js';
import { PROBABILITY_RANGE_OPTIONS, matchesProbabilityRange } from '../core/marketEvaluator.js';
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

interface ValueBetsEvaluationSectionProps {
  onSelectDetail?: (fixture: Fixture) => void;
  refreshKey?: number;
  reopenEpoch?: number;
  isLoadDataEnabled?: boolean;
  isLoadDataBlocked?: boolean;
}

const TIER_META: Record<ValueEdgeTier, { title: string; band: string }> = {
  STRONG: { title: 'Strong Edge', band: '+12.0% EV+' },
  MODERATE: { title: 'Moderate Edge', band: '+6.0% – 11.9%' },
  SLIGHT: { title: 'Slight Edge', band: '+3.0% – 5.9%' },
};

function statusBadgeProps(status: ValueEdgeRecommendationStatus): {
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

function tierBadgeVariant(tier: ValueEdgeTier): 'accent' | 'info' | 'default' {
  if (tier === 'STRONG') return 'accent';
  if (tier === 'MODERATE') return 'info';
  return 'default';
}

function toMinimalFixture(item: ValueEdgeRecommendationRecord): Fixture {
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

export const ValueBetsEvaluationSection: React.FC<ValueBetsEvaluationSectionProps> = ({
  onSelectDetail,
  refreshKey = 0,
  reopenEpoch = 0,
  isLoadDataEnabled = true,
  isLoadDataBlocked = false,
}) => {
  const initialSnapRef = useRef<ValueEdgeEvaluationResponse | null | undefined>(undefined);
  if (initialSnapRef.current === undefined) {
    initialSnapRef.current = EngineService.getCachedValueEdgeEvaluationSnapshotSync();
  }
  const initialSnap = initialSnapRef.current;

  const [report, setReport] = useState<ValueEdgeEvaluationResponse | null>(() => initialSnap || null);
  const reportRef = useRef<ValueEdgeEvaluationResponse | null>(report);
  reportRef.current = report;

  const [isLoading, setIsLoading] = useState<boolean>(
    () => Boolean(isLoadDataEnabled && !initialSnap)
  );
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [tierFilter, setTierFilter] = useState<'ALL' | ValueEdgeTier>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | ValueEdgeRecommendationStatus>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');
  const [probabilityRange, setProbabilityRange] = useState<string>('ALL');
  const [sortBy, setSortBy] = useState<'DATE_DESC' | 'EV_DESC' | 'ODDS_DESC' | 'PROB_DESC'>('DATE_DESC');
  const [searchQuery, setSearchQuery] = useState<string>('');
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

  const loadReport = useCallback(
    async (mode: 'mount_or_reopen' | 'reconcile' | 'force_refresh') => {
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

      if (mode === 'reconcile' || mode === 'force_refresh') {
        setIsRefreshing(true);
      } else if (!reportRef.current) {
        setIsLoading(true);
      }

      try {
        const res =
          mode === 'reconcile'
            ? await EngineService.reconcileValueEdgeOutcomes()
            : await EngineService.getValueEdgeEvaluation(mode === 'force_refresh');
        if (isMountedRef.current && res && res.summary) {
          setReport(res);
        }
      } catch (err) {
        console.error('Failed to load Melbet value edge evaluation:', err);
      } finally {
        if (isMountedRef.current) {
          setIsLoading(false);
          setIsRefreshing(false);
        }
      }
    },
    [isLoadDataEnabled, isLoadDataBlocked]
  );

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
    if (lastSyncedKeyRef.current === syncKey) {
      return;
    }
    const isRefreshBump = refreshKey !== prevRefreshKeyRef.current && refreshKey > 0;
    prevRefreshKeyRef.current = refreshKey;
    lastSyncedKeyRef.current = syncKey;
    void loadReport(isRefreshBump ? 'force_refresh' : 'mount_or_reopen');
  }, [isLoadDataEnabled, isLoadDataBlocked, refreshKey, reopenEpoch, loadReport]);

  const hasMountedFilterRef = useRef<boolean>(false);
  useEffect(() => {
    if (!hasMountedFilterRef.current) {
      hasMountedFilterRef.current = true;
      return;
    }
    setCurrentPage(1);
  }, [tierFilter, statusFilter, categoryFilter, sortBy, searchQuery, probabilityRange]);

  const summary = report?.summary;
  const recommendations = report?.recommendations || [];

  const categoryOptions = useMemo(() => {
    const cats = new Set<string>();
    for (const r of recommendations) {
      if (r.category) cats.add(r.category);
    }
    return Array.from(cats).sort();
  }, [recommendations]);

  const filteredPicks = useMemo<ValueEdgeRecommendationRecord[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = recommendations.filter((rec) => {
      if (tierFilter !== 'ALL' && rec.tier !== tierFilter) return false;
      if (statusFilter !== 'ALL' && rec.status !== statusFilter) return false;
      if (categoryFilter !== 'ALL' && rec.category !== categoryFilter) return false;
      if (probabilityRange !== 'ALL' && !matchesProbabilityRange(rec.modelProb, probabilityRange)) return false;
      if (q) {
        const hay = `${rec.matchDate} ${rec.homeTeam} ${rec.awayTeam} ${rec.leagueName} ${rec.marketName} ${rec.category}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return list.slice().sort((a, b) => {
      if (sortBy === 'EV_DESC') {
        return b.evEdge - a.evEdge || b.modelProb - a.modelProb;
      }
      if (sortBy === 'ODDS_DESC') {
        return b.melbetOdds - a.melbetOdds || b.evEdge - a.evEdge;
      }
      if (sortBy === 'PROB_DESC') {
        return b.modelProb - a.modelProb || b.evEdge - a.evEdge;
      }
      const dateCmp = String(b.matchDate || '').localeCompare(String(a.matchDate || ''));
      if (dateCmp !== 0) return dateCmp;
      return (b.timestamp ?? 0) - (a.timestamp ?? 0) || b.evEdge - a.evEdge;
    });
  }, [recommendations, tierFilter, statusFilter, categoryFilter, probabilityRange, sortBy, searchQuery]);

  const totalItems = filteredPicks.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const startIdx = (safePage - 1) * pageSize;
  const paginatedPicks = filteredPicks.slice(startIdx, startIdx + pageSize);

  if (isLoading && !report) {
    return (
      <LoadingState
        variant="spinner"
        minHeight="min-h-[12rem]"
        label="Loading Melbet value edge evaluation..."
      />
    );
  }

  return (
    <div className="space-y-3">
      {/* Header Toolbar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <SectionHeader
            title="Melbet +EV Value Edge Evaluation"
            icon={<Percent className="w-4 h-4" />}
            size="md"
          />
          <span className="text-xs text-theme-sub">
            Pre-kickoff positive-EV snapshots · Automatic FT outcome & ROI grading
          </span>
        </div>

        <Button
          variant="secondary"
          size="sm"
          onClick={() => void loadReport('reconcile')}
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
            label="Value Edge Hit Rate"
            value={`${summary.hitRate.toFixed(1)}%`}
            subValue={
              summary.settledPicks > 0
                ? `${summary.wonPicks}/${summary.settledPicks} won · Avg Prob ${summary.avgModelProb.toFixed(1)}%`
                : `${summary.totalPicks} tracked`
            }
            icon={<Target className="w-3.5 h-3.5" />}
            tone={
              summary.settledPicks === 0
                ? 'default'
                : summary.hitRate >= 55
                ? 'accent'
                : summary.hitRate >= 45
                ? 'info'
                : 'warning'
            }
            surface="card"
            progress={summary.settledPicks > 0 ? summary.hitRate : undefined}
          />

          <StatTile
            label="Flat 1u ROI & Yield"
            value={`${summary.flatRoiPct >= 0 ? '+' : ''}${summary.flatRoiPct.toFixed(1)}%`}
            subValue={`${summary.totalProfitUnits >= 0 ? '+' : ''}${summary.totalProfitUnits.toFixed(2)}u net · Avg @${summary.avgMelbetOdds.toFixed(2)}`}
            icon={<TrendingUp className="w-3.5 h-3.5" />}
            tone={
              summary.settledPicks === 0
                ? 'default'
                : summary.flatRoiPct >= 0
                ? 'accent'
                : 'danger'
            }
            surface="card"
          />

          <StatTile
            label="Average Expected Edge"
            value={`+${summary.avgEvEdge.toFixed(1)}%`}
            subValue={`${summary.totalPicks} +EV picks · ${summary.settledPicks} settled`}
            icon={<Percent className="w-3.5 h-3.5" />}
            tone="accent"
            surface="card"
          />

          <StatTile
            label="Pending / Void Picks"
            value={`${summary.pendingPicks}`}
            subValue={`${summary.voidPicks} void · ${summary.byCategory.length} market groups`}
            icon={<Clock className="w-3.5 h-3.5" />}
            tone="info"
            surface="card"
          />
        </div>
      )}

      {/* Per-Tier Edge Breakdown */}
      {summary && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          {(['STRONG', 'MODERATE', 'SLIGHT'] as ValueEdgeTier[]).map((tier) => {
            const stats = summary.byTier[tier];
            const meta = TIER_META[tier];
            return (
              <Card
                key={tier}
                surface="default"
                padding="sm"
                radius="xl"
                className="flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-theme-primary shrink-0" />
                    <span className="text-xs font-semibold text-theme-main">{meta.title}</span>
                    <span className="text-2xs text-theme-dim tabular-nums">{meta.band}</span>
                  </div>
                  <div className="mt-1 flex items-center gap-2 text-xs text-theme-sub tabular-nums flex-wrap">
                    <span>
                      <strong className="text-theme-main">{stats.won}</strong>W–
                      <strong className="text-theme-main">{stats.lost}</strong>L
                    </span>
                    {stats.pending > 0 && (
                      <>
                        <span aria-hidden="true" className="text-theme-dim">·</span>
                        <span>{stats.pending} open</span>
                      </>
                    )}
                    <span aria-hidden="true" className="text-theme-dim">·</span>
                    <span>Avg @{stats.avgOdds.toFixed(2)}</span>
                  </div>
                </div>

                <div className="text-right shrink-0 tabular-nums">
                  <div className="text-sm font-bold text-theme-main leading-none">
                    {stats.settled > 0 ? `${stats.winRate.toFixed(1)}%` : `+${stats.avgEvEdge.toFixed(1)}%`}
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
          })}
        </div>
      )}

      {/* Filter Controls */}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          inputSize="sm"
          surface="card"
          containerClassName="w-full sm:w-56 flex-1 min-w-[11rem]"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onClear={() => setSearchQuery('')}
          placeholder="Search team, league, market..."
          leftIcon={<Search className="w-3.5 h-3.5" />}
        />

        <Select
          selectSize="sm"
          surface="card"
          value={tierFilter}
          onChange={(e) => setTierFilter(e.target.value as 'ALL' | ValueEdgeTier)}
          aria-label="Filter by value edge tier"
          options={[
            { value: 'ALL', label: 'All Edge Tiers' },
            { value: 'STRONG', label: 'Strong (+12% EV+)' },
            { value: 'MODERATE', label: 'Moderate (+6–12%)' },
            { value: 'SLIGHT', label: 'Slight (+3–6%)' },
          ]}
        />

        <Select
          selectSize="sm"
          surface="card"
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          aria-label="Filter by market category"
          options={[
            { value: 'ALL', label: 'All Market Types' },
            ...categoryOptions.map((cat) => ({
              value: cat,
              label: cat.replace(/_/g, ' '),
            })),
          ]}
        />

        <Select
          selectSize="sm"
          surface="card"
          value={probabilityRange}
          onChange={(e) => setProbabilityRange(e.target.value)}
          aria-label="Filter by probability range"
          options={PROBABILITY_RANGE_OPTIONS.map((opt) => ({
            value: opt.key,
            label: opt.label,
          }))}
        />

        <Select
          selectSize="sm"
          surface="card"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as 'ALL' | ValueEdgeRecommendationStatus)}
          aria-label="Filter by outcome status"
          options={[
            { value: 'ALL', label: 'All Outcomes' },
            { value: 'WON', label: 'Hit' },
            { value: 'LOST', label: 'Missed' },
            { value: 'VOID', label: 'Void' },
            { value: 'PENDING', label: 'Pending' },
          ]}
        />

        <Select
          selectSize="sm"
          surface="card"
          value={sortBy}
          onChange={(e) =>
            setSortBy(e.target.value as 'DATE_DESC' | 'EV_DESC' | 'ODDS_DESC' | 'PROB_DESC')
          }
          aria-label="Sort value picks"
          options={[
            { value: 'DATE_DESC', label: 'Sort: Match Date' },
            { value: 'EV_DESC', label: 'Sort: Highest EV+' },
            { value: 'ODDS_DESC', label: 'Sort: Highest Odds' },
            { value: 'PROB_DESC', label: 'Sort: Model Prob' },
          ]}
        />
      </div>

      {/* Recommendations Ledger */}
      {recommendations.length === 0 ? (
        <EmptyState
          icon={<Percent className="w-5 h-5" />}
          title="No persisted Melbet +EV picks yet"
          description="Upcoming predictions priced with Melbet odds that clear the positive EV threshold are automatically saved here and graded after full time."
          minHeight="min-h-[11rem]"
        />
      ) : totalItems === 0 ? (
        <EmptyState
          icon={<Search className="w-5 h-5" />}
          title="No value edge picks match your active filters"
          minHeight="min-h-[9rem]"
        />
      ) : (
        <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
          <div className="divide-y divide-[var(--border-subdued)]">
            {paginatedPicks.map((rec) => {
              const badge = statusBadgeProps(rec.status);
              const { dateStr, timeStr } = formatMatchDateTime(
                rec.matchDate,
                rec.kickOffTime,
                rec.timestamp
              );
              const hasScore =
                rec.homeScore !== null &&
                rec.homeScore !== undefined &&
                rec.awayScore !== null &&
                rec.awayScore !== undefined;
              const unitNet =
                rec.status === 'WON'
                  ? `+${(rec.melbetOdds - 1).toFixed(2)}u`
                  : rec.status === 'LOST'
                  ? '-1.00u'
                  : rec.status === 'VOID'
                  ? '0.00u'
                  : 'Open';

              return (
                <div
                  key={rec.id}
                  role={onSelectDetail ? 'button' : undefined}
                  tabIndex={onSelectDetail ? 0 : undefined}
                  onClick={() => onSelectDetail && onSelectDetail(toMinimalFixture(rec))}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && onSelectDetail) {
                      e.preventDefault();
                      onSelectDetail(toMinimalFixture(rec));
                    }
                  }}
                  className={`px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 transition-colors ${
                    onSelectDetail ? 'hover:bg-theme-card-elevated cursor-pointer' : ''
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-xs text-theme-sub tabular-nums flex-wrap">
                      <span className="truncate font-medium">{rec.leagueName}</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {dateStr} {timeStr}
                      </span>
                      <Badge variant={tierBadgeVariant(rec.tier)} size="xs">
                        {rec.tier} +{(rec.evEdge * 100).toFixed(1)}%
                      </Badge>
                    </div>

                    <div className="text-sm font-semibold text-theme-main mt-0.5 flex items-center gap-2 flex-wrap">
                      <span>
                        <TeamName
                          name={rec.homeTeam}
                          leagueCode={rec.league}
                          leagueName={rec.leagueName}
                          fixtureId={rec.fixtureId}
                          disabled
                        />{' '}
                        <span className="text-theme-sub font-normal">vs</span>{' '}
                        <TeamName
                          name={rec.awayTeam}
                          leagueCode={rec.league}
                          leagueName={rec.leagueName}
                          fixtureId={rec.fixtureId}
                          disabled
                        />
                      </span>
                      {hasScore && (
                        <span className="text-xs font-bold text-theme-primary tabular-nums">
                          ({rec.homeScore}–{rec.awayScore})
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 mt-0.5 text-xs tabular-nums flex-wrap">
                      <span className="font-semibold text-theme-model-pick">{rec.marketName}</span>
                      <span className="text-theme-sub">
                        ({(rec.modelProb * 100).toFixed(1)}% · Melbet @{rec.melbetOdds.toFixed(2)} · Fair @
                        {rec.fairOdds.toFixed(2)})
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center justify-between sm:justify-end gap-2.5 shrink-0 tabular-nums">
                    <span
                      className={`text-xs font-bold ${
                        rec.status === 'WON'
                          ? 'text-theme-success'
                          : rec.status === 'LOST'
                          ? 'text-theme-danger'
                          : 'text-theme-sub'
                      }`}
                    >
                      {unitNet}
                    </span>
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
            totalItems={totalItems}
            startIndex={startIdx + 1}
            endIndex={Math.min(startIdx + pageSize, totalItems)}
            pageSize={pageSize}
            pageSizeOptions={[10, 25, 50, 100]}
            onPageChange={setCurrentPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setCurrentPage(1);
            }}
            itemLabel="value picks"
          />
        </Card>
      )}
    </div>
  );
};
