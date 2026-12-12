import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Award,
  CheckCircle2,
  Clock,
  ExternalLink,
  Filter,
  Layers,
  MinusCircle,
  Percent,
  RefreshCw,
  Search,
  Sparkles,
  TrendingUp,
  XCircle,
  Zap,
} from 'lucide-react';
import {
  Fixture,
  ValueEdgeEvaluationResponse,
  ValueEdgeRecommendationRecord,
  ValueEdgeRecommendationStatus,
  ValueEdgeTier,
} from '../core/types.js';
import { EngineService } from '../services/engineService.js';
import { ClientCache } from '../core/clientCache.js';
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
} from './ui/index.js';

interface ValueBetsEvaluationSectionProps {
  onSelectDetail?: (fixture: Fixture) => void;
  refreshKey?: number;
  isLoadDataEnabled?: boolean;
}

const PAGE_SIZE = 20;

const TIER_CONFIG: Record<
  ValueEdgeTier,
  { label: string; range: string; tone: 'danger' | 'warning' | 'info' | 'accent' }
> = {
  HIGH: { label: 'High EV', range: '≥15% EV', tone: 'accent' },
  MODERATE: { label: 'Moderate EV', range: '8%–15% EV', tone: 'info' },
  BALANCED: { label: 'Balanced EV', range: '3%–8% EV', tone: 'warning' },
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
        icon: <CheckCircle2 className="w-3.5 h-3.5" />,
      };
    case 'LOST':
      return {
        label: 'Missed',
        variant: 'danger',
        icon: <XCircle className="w-3.5 h-3.5" />,
      };
    case 'VOID':
      return {
        label: 'Void',
        variant: 'default',
        icon: <MinusCircle className="w-3.5 h-3.5" />,
      };
    default:
      return {
        label: 'Pending',
        variant: 'warning',
        icon: <Clock className="w-3.5 h-3.5" />,
      };
  }
}

function toMinimalFixture(rec: ValueEdgeRecommendationRecord): Fixture {
  return {
    id: rec.fixtureId,
    providerId: rec.fixtureId,
    league: rec.league,
    leagueName: rec.leagueName,
    homeTeam: rec.homeTeam,
    awayTeam: rec.awayTeam,
    matchDate: rec.matchDate,
    kickOffTime: rec.kickOffTime,
    timestamp: rec.timestamp,
    status: 'SCHEDULED',
    score:
      rec.homeScore !== null && rec.homeScore !== undefined && rec.awayScore !== null && rec.awayScore !== undefined
        ? { home: rec.homeScore, away: rec.awayScore }
        : undefined,
  };
}

export const ValueBetsEvaluationSection: React.FC<ValueBetsEvaluationSectionProps> = ({
  onSelectDetail,
  refreshKey = 0,
  isLoadDataEnabled = true,
}) => {
  const [data, setData] = useState<ValueEdgeEvaluationResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Filters
  const [selectedTier, setSelectedTier] = useState<string>('ALL');
  const [onlyBestValue, setOnlyBestValue] = useState<boolean>(false);
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [selectedStatus, setSelectedStatus] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortBy, setSortBy] = useState<string>('EV_DESC');
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(PAGE_SIZE);

  const loadData = useCallback(
    async (force = false) => {
      if (!isLoadDataEnabled) {
        setLoading(false);
        return;
      }
      try {
        if (force) {
          setRefreshing(true);
        } else {
          setLoading(true);
        }
        setError(null);

        // 1. Fast cache hydration on initial load
        if (!force) {
          const cached = await ClientCache.getCachedValueEdgeEvaluation();
          if (cached?.data?.summary) {
            setData(cached.data);
            setLoading(false);
          }
        }

        // 2. Fetch fresh evaluation with filters
        const res = await EngineService.getValueEdgeEvaluation(
          {
            tier: selectedTier,
            onlyBestValue,
            category: selectedCategory,
            status: selectedStatus,
            search: searchQuery.trim(),
            sortBy,
          },
          force
        );

        if (res && res.summary) {
          setData(res);
        } else if (!force) {
          const fallback = await ClientCache.getCachedValueEdgeEvaluation();
          if (fallback?.data) {
            setData(fallback.data);
          }
        }
      } catch (err: any) {
        console.warn('[ValueBetsEvaluation] Non-fatal load notice:', err?.message);
        setError(err?.message || 'Failed to load value edge evaluation');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [isLoadDataEnabled, selectedTier, onlyBestValue, selectedCategory, selectedStatus, searchQuery, sortBy]
  );

  // Revalidate once when page mounts or filters/refreshKey change
  useEffect(() => {
    let isMounted = true;
    void loadData(false).then(() => {
      if (!isMounted) return;
    });
    return () => {
      isMounted = false;
    };
  }, [loadData, refreshKey]);

  // Reset page to 1 when filters change
  useEffect(() => {
    setCurrentPage(1);
  }, [selectedTier, onlyBestValue, selectedCategory, selectedStatus, searchQuery, sortBy]);

  const handleManualReconcile = async () => {
    setRefreshing(true);
    try {
      await EngineService.reconcileValueEdgeOutcomes();
      await loadData(true);
    } finally {
      setRefreshing(false);
    }
  };

  const summary = data?.summary;
  const recommendations = useMemo(() => data?.recommendations || [], [data?.recommendations]);

  // Client-side pagination
  const totalItems = recommendations.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const startIndex = (safePage - 1) * pageSize;
  const endIndex = Math.min(startIndex + pageSize, totalItems);

  const paginatedRecommendations = useMemo(() => {
    return recommendations.slice(startIndex, endIndex);
  }, [recommendations, startIndex, endIndex]);

  // Market categories available from summary byCategory array
  const availableCategories = useMemo(() => {
    if (!summary?.byCategory) return [];
    return summary.byCategory.map((c) => c.category).sort();
  }, [summary?.byCategory]);

  return (
    <div className="space-y-6">
      {/* Header and Action Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-bold text-theme-main tracking-tight flex items-center gap-2">
              <Zap className="w-5 h-5 text-theme-primary" />
              Melbet Value Edge Recommendations
            </h2>
            <Badge variant="accent" size="sm">
              Positive EV
            </Badge>
          </div>
          <p className="text-xs text-theme-muted mt-0.5">
            Real Poisson distribution model win probability vs pre-match Melbet decimal market odds.
            Persisted in SQLite database and reconciled automatically upon match completion.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={handleManualReconcile}
            disabled={refreshing || loading}
          >
            <RefreshCw className={`w-3.5 h-3.5 mr-1.5 ${refreshing ? 'animate-spin' : ''}`} />
            {refreshing ? 'Reconciling...' : 'Reconcile & Refresh'}
          </Button>
        </div>
      </div>

      {/* Summary KPI Strip */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <StatTile
          label="EV Hit Rate"
          value={summary ? `${summary.hitRate.toFixed(1)}%` : '0.0%'}
          subValue={summary ? `${summary.wonRecommendations} won / ${summary.settledRecommendations} settled` : '0 settled'}
          icon={<CheckCircle2 className="w-4 h-4" />}
          tone="accent"
          surface="subtle"
          progress={summary?.hitRate}
        />

        <StatTile
          label="Flat Stake ROI"
          value={
            summary
              ? `${summary.flatRoiPct >= 0 ? '+' : ''}${summary.flatRoiPct.toFixed(1)}%`
              : '0.0%'
          }
          subValue={
            summary
              ? `${summary.unitsProfit >= 0 ? '+' : ''}${summary.unitsProfit.toFixed(2)} units`
              : '0.00 units'
          }
          icon={<TrendingUp className="w-4 h-4" />}
          tone={summary && summary.flatRoiPct >= 0 ? 'accent' : 'danger'}
          surface="subtle"
        />

        <StatTile
          label="Mean EV Edge"
          value={summary ? `+${summary.avgEvEdge.toFixed(1)}%` : '+0.0%'}
          subValue="Expected edge vs bookmaker"
          icon={<Percent className="w-4 h-4" />}
          tone="info"
          surface="subtle"
        />

        <StatTile
          label="Pending / Tracked"
          value={summary ? `${summary.pendingRecommendations}` : '0'}
          subValue={summary ? `of ${summary.totalRecommendations} total recommendations` : '0 tracked'}
          icon={<Clock className="w-4 h-4" />}
          tone="warning"
          surface="subtle"
        />

        <StatTile
          label="Top Value Bets"
          value={summary ? `${summary.bestValueOnly.total}` : '0'}
          subValue="Ranked #1 EV in match"
          icon={<Award className="w-4 h-4" />}
          tone="default"
          surface="subtle"
        />
      </div>

      {/* Tier Breakdown Cards */}
      {summary?.byTier && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {(['HIGH', 'MODERATE', 'BALANCED'] as ValueEdgeTier[]).map((tKey) => {
            const tStats = summary.byTier[tKey];
            const cfg = TIER_CONFIG[tKey];
            if (!tStats) return null;
            const isSelected = selectedTier === tKey;
            return (
              <button
                key={tKey}
                type="button"
                onClick={() => setSelectedTier(isSelected ? 'ALL' : tKey)}
                className={`p-3.5 rounded-xl border text-left transition-all relative overflow-hidden flex flex-col justify-between ${
                  isSelected
                    ? 'border-theme-primary bg-theme-primary/10 shadow-sm ring-1 ring-theme-primary/25'
                    : 'border-theme-subdued bg-theme-card hover:bg-theme-subtle'
                }`}
              >
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-theme-main uppercase tracking-wider">
                      {cfg.label}
                    </span>
                    <Badge variant={cfg.tone} size="sm">
                      {cfg.range}
                    </Badge>
                  </div>
                  <div className="mt-2 flex items-baseline gap-2">
                    <span className="text-xl font-bold text-theme-main">
                      {tStats.winRate.toFixed(1)}%
                    </span>
                    <span className="text-xs text-theme-muted">hit rate</span>
                    <span
                      className={`text-xs font-semibold ml-auto ${
                        tStats.flatRoiPct >= 0 ? 'text-theme-primary' : 'text-theme-danger'
                      }`}
                    >
                      {tStats.flatRoiPct >= 0 ? '+' : ''}
                      {tStats.flatRoiPct.toFixed(1)}% ROI
                    </span>
                  </div>
                </div>

                <div className="mt-3 pt-2.5 border-t border-theme-subdued flex items-center justify-between text-[11px] text-theme-muted">
                  <span>
                    {tStats.won}W - {tStats.lost}L {tStats.voidCount > 0 ? `(${tStats.voidCount}V)` : ''}
                  </span>
                  <span>Avg Edge: +{tStats.avgEvEdge.toFixed(1)}%</span>
                  <span>{tStats.total} total</span>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Filter and Search Bar */}
      <Card surface="subtle" padding="sm" className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          {/* Tier Tabs */}
          <div className="flex items-center gap-1 bg-theme-subtle p-0.5 rounded-lg border border-theme-subdued text-xs">
            {[
              { id: 'ALL', label: 'All Tiers' },
              { id: 'HIGH', label: 'High EV (≥15%)' },
              { id: 'MODERATE', label: 'Moderate (8%–15%)' },
              { id: 'BALANCED', label: 'Balanced (3%–8%)' },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSelectedTier(tab.id)}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  selectedTier === tab.id
                    ? 'bg-theme-primary text-theme-on-primary shadow-xs'
                    : 'text-theme-muted hover:text-theme-main'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Best Value Toggle */}
          <button
            type="button"
            onClick={() => setOnlyBestValue(!onlyBestValue)}
            className={`px-3 py-1.5 rounded-lg border text-xs font-medium flex items-center gap-1.5 transition-colors ${
              onlyBestValue
                ? 'bg-theme-primary/15 border-theme-primary text-theme-primary font-bold'
                : 'border-theme-subdued text-theme-muted hover:text-theme-main bg-theme-subtle'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5" />
            Top Match Value Only
          </button>

          {/* Status filter */}
          <div className="flex items-center gap-1 bg-theme-subtle p-0.5 rounded-lg border border-theme-subdued text-xs ml-auto">
            {['ALL', 'WON', 'LOST', 'VOID', 'PENDING'].map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setSelectedStatus(st)}
                className={`px-2 py-1 rounded-md font-medium transition-colors ${
                  selectedStatus === st
                    ? 'bg-theme-surface text-theme-main shadow-xs border border-theme-subdued font-bold'
                    : 'text-theme-muted hover:text-theme-main'
                }`}
              >
                {st === 'ALL' ? 'All Status' : st}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col sm:flex-row gap-2 pt-1 border-t border-theme-subdued">
          {/* Search Box */}
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-theme-muted absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search team, league, selection..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-9 pr-3 py-1.5 text-xs rounded-lg bg-theme-subtle border border-theme-subdued text-theme-main placeholder:text-theme-muted focus:outline-hidden focus:border-theme-primary"
            />
          </div>

          {/* Category Filter */}
          {availableCategories.length > 0 && (
            <select
              value={selectedCategory}
              onChange={(e) => setSelectedCategory(e.target.value)}
              className="text-xs py-1.5 px-3 rounded-lg bg-theme-subtle border border-theme-subdued text-theme-main focus:outline-hidden focus:border-theme-primary"
            >
              <option value="ALL">All Markets ({summary?.totalRecommendations || 0})</option>
              {availableCategories.map((cat) => {
                const catItem = summary?.byCategory.find((c) => c.category === cat);
                return (
                  <option key={cat} value={cat}>
                    {catItem?.label || cat} ({catItem?.total || 0})
                  </option>
                );
              })}
            </select>
          )}

          {/* Sort selector */}
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value)}
            className="text-xs py-1.5 px-3 rounded-lg bg-theme-subtle border border-theme-subdued text-theme-main focus:outline-hidden focus:border-theme-primary"
          >
            <option value="EV_DESC">Sort: Highest EV Edge %</option>
            <option value="DATE_DESC">Sort: Match Date (Newest)</option>
            <option value="ODDS_DESC">Sort: Highest Melbet Odds</option>
            <option value="PROB_DESC">Sort: Highest Probability</option>
          </select>
        </div>
      </Card>

      {/* Main List / Table */}
      {loading && !data ? (
        <LoadingState label="Loading Melbet Value Edge Recommendations..." />
      ) : recommendations.length === 0 ? (
        <EmptyState
          icon={<Zap className="w-8 h-8 text-theme-muted" />}
          title="No Value Edge Recommendations Found"
          description={
            searchQuery || selectedTier !== 'ALL' || selectedCategory !== 'ALL' || selectedStatus !== 'ALL'
              ? 'No recommendations match your selected filters. Try clearing some filters or searching for another team.'
              : 'Positive EV recommendations will appear here as upcoming fixtures are analyzed and Melbet pre-match odds are fetched.'
          }
          actions={
            (searchQuery || selectedTier !== 'ALL' || selectedCategory !== 'ALL' || selectedStatus !== 'ALL') ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setSelectedTier('ALL');
                  setOnlyBestValue(false);
                  setSelectedCategory('ALL');
                  setSelectedStatus('ALL');
                  setSearchQuery('');
                  setSortBy('EV_DESC');
                }}
              >
                Reset All Filters
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="space-y-3">
          <div className="text-xs text-theme-muted flex items-center justify-between px-1">
            <span>
              Showing {paginatedRecommendations.length} of {totalItems} recommendation{totalItems === 1 ? '' : 's'}
            </span>
            <span>Page {safePage} of {totalPages}</span>
          </div>

          <div className="grid grid-cols-1 gap-2.5">
            {paginatedRecommendations.map((rec) => {
              const statusProps = statusBadgeProps(rec.status);
              const tier = determineValueEdgeTier(rec.evEdge);
              const tierCfg = TIER_CONFIG[tier] || TIER_CONFIG.BALANCED;
              const profitLoss =
                rec.status === 'WON'
                  ? rec.melbetOdds - 1
                  : rec.status === 'LOST'
                  ? -1
                  : 0;
              const dateTimeFmt = formatMatchDateTime(rec.matchDate, rec.kickOffTime);

              return (
                <div
                  key={rec.id}
                  className="p-3.5 rounded-xl border border-theme-subdued bg-theme-card hover:border-theme-primary/30 transition-all flex flex-col md:flex-row md:items-center justify-between gap-3 group"
                >
                  {/* Left: Match Details & Header */}
                  <div className="space-y-1.5 flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[11px] font-semibold text-theme-muted uppercase tracking-wider truncate max-w-[200px]">
                        {rec.leagueName || rec.league}
                      </span>
                      <span className="text-theme-muted text-xs">•</span>
                      <span className="text-xs text-theme-muted">
                        {dateTimeFmt.dateStr} {dateTimeFmt.timeStr}
                      </span>

                      {rec.isBestValue && (
                        <Badge variant="accent" size="sm" className="gap-1">
                          <Sparkles className="w-3 h-3" />
                          Top Value Pick
                        </Badge>
                      )}

                      <Badge variant={tierCfg.tone} size="sm">
                        {tier} EV
                      </Badge>

                      <Badge variant={statusProps.variant} size="sm" className="gap-1 ml-auto md:ml-0">
                        {statusProps.icon}
                        {statusProps.label}
                      </Badge>
                    </div>

                    {/* Match Score & Teams */}
                    <div className="flex items-center gap-2.5">
                      <span className="text-sm font-bold text-theme-main group-hover:text-theme-primary transition-colors">
                        {rec.homeTeam}
                      </span>
                      {rec.homeScore !== null &&
                      rec.homeScore !== undefined &&
                      rec.awayScore !== null &&
                      rec.awayScore !== undefined ? (
                        <span className="px-2 py-0.5 rounded bg-theme-subtle text-xs font-mono font-bold text-theme-main border border-theme-subdued">
                          {rec.homeScore} - {rec.awayScore}
                        </span>
                      ) : (
                        <span className="text-xs text-theme-muted font-medium">vs</span>
                      )}
                      <span className="text-sm font-bold text-theme-main group-hover:text-theme-primary transition-colors">
                        {rec.awayTeam}
                      </span>
                    </div>

                    {/* Market selection */}
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-semibold text-theme-main bg-theme-subtle px-2 py-0.5 rounded border border-theme-subdued">
                        {rec.marketName}
                      </span>
                      <span className="text-theme-muted">
                        Category: <strong className="text-theme-main">{rec.marketCategory}</strong>
                      </span>
                      {rec.kellyFraction > 0 && (
                        <span className="text-theme-muted">
                          Kelly: <strong className="text-theme-main">{(rec.kellyFraction * 100).toFixed(1)}%</strong>
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Right: Metrics & Odds */}
                  <div className="flex items-center gap-3 sm:gap-4 shrink-0 border-t md:border-t-0 md:border-l border-theme-subdued pt-2 md:pt-0 md:pl-4 justify-between md:justify-end">
                    <div className="text-left md:text-right">
                      <div className="text-[10px] text-theme-muted uppercase font-bold tracking-wider">
                        Model Prob
                      </div>
                      <div className="text-sm font-bold text-theme-main">
                        {(rec.modelProb * 100).toFixed(1)}%
                      </div>
                      <div className="text-[10px] text-theme-muted">
                        Fair: {rec.fairOdds.toFixed(2)}x
                      </div>
                    </div>

                    <div className="text-left md:text-right">
                      <div className="text-[10px] text-theme-muted uppercase font-bold tracking-wider">
                        Melbet Odds
                      </div>
                      <div className="text-sm font-black text-theme-primary">
                        {rec.melbetOdds.toFixed(2)}x
                      </div>
                      <div className="text-[10px] font-bold text-theme-primary">
                        +{(rec.evEdge * 100).toFixed(1)}% EV
                      </div>
                    </div>

                    {rec.status !== 'PENDING' && (
                      <div className="text-left md:text-right min-w-[55px]">
                        <div className="text-[10px] text-theme-muted uppercase font-bold tracking-wider">
                          P/L
                        </div>
                        <div
                          className={`text-sm font-bold ${
                            profitLoss > 0
                              ? 'text-theme-primary'
                              : profitLoss < 0
                              ? 'text-theme-danger'
                              : 'text-theme-muted'
                          }`}
                        >
                          {profitLoss > 0 ? `+${profitLoss.toFixed(2)}u` : `${profitLoss.toFixed(2)}u`}
                        </div>
                      </div>
                    )}

                    {onSelectDetail && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => onSelectDetail(toMinimalFixture(rec))}
                        className="shrink-0"
                        title="View Full Match Analysis"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Pagination bar */}
          {totalPages > 1 && (
            <div className="pt-2">
              <PaginationBar
                currentPage={safePage}
                totalPages={totalPages}
                totalItems={totalItems}
                startIndex={startIndex + 1}
                endIndex={endIndex}
                pageSize={pageSize}
                onPageChange={(p) => setCurrentPage(p)}
                onPageSizeChange={(size) => {
                  setPageSize(size);
                  setCurrentPage(1);
                }}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
};

function determineValueEdgeTier(evEdge: number): ValueEdgeTier {
  if (evEdge >= 0.15) return 'HIGH';
  if (evEdge >= 0.08) return 'MODERATE';
  return 'BALANCED';
}
