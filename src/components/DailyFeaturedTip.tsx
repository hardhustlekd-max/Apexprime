import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Layers,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
} from 'lucide-react';
import {
  AccumulatorTier,
  BetSelection,
  FeaturedAccumulatorGroupDTO,
  FeaturedAccumulatorLegItem,
  FeaturedTipComboOptionDTO,
  FeaturedTipDTO,
  FeaturedTipsResponse,
  Fixture,
  MarketOption,
  TOTAL_ODDS_ACCUMULATOR_TIERS,
} from '../core/types.js';
import { TOTAL_ODDS_CATEGORY_SPECS } from '../core/featuredAccumulatorBuilder.js';
import { getHistoryMarketCategory, HISTORY_MARKET_CATEGORIES } from '../core/marketEvaluator.js';
import { formatMatchDateTime } from '../core/dateUtils.js';
import { EngineService } from '../services/engineService.js';
import { ClientCache } from '../core/clientCache.js';
import { useCachedQuery } from '../core/useCachedQuery.js';
import { usePersistedState } from '../core/workspacePersistence.js';
import {
  Button,
  Card,
  EmptyState,
  Input,
  LoadingState,
  PaginationBar,
  SectionHeader,
  Select,
  TeamName,
} from './ui/index.js';

interface DailyFeaturedTipProps {
  onSelectDetail: (fixture: Fixture) => void;
  onAddSelection?: (selection: BetSelection) => void;
  onAddCombo?: (selections: BetSelection[]) => void;
  selectedMarketByFixture: ReadonlyMap<string, string>;
  refreshKey?: number;
  isLoadDataEnabled?: boolean;
  isLoadDataBlocked?: boolean;
}

function legToFixture(leg: FeaturedAccumulatorLegItem): Fixture {
  return {
    id: leg.fixtureId,
    providerId: 'FLASHSCORE',
    league: leg.league,
    leagueName: leg.leagueName,
    homeTeam: leg.homeTeam,
    awayTeam: leg.awayTeam,
    matchDate: leg.matchDate,
    kickOffTime: leg.kickOffTime,
    timestamp: leg.timestamp,
    status: 'SCHEDULED',
    completenessScore: leg.completenessScore,
  };
}

function legToBetSelection(leg: FeaturedAccumulatorLegItem): BetSelection {
  return {
    fixtureId: leg.fixtureId,
    homeTeam: leg.homeTeam,
    awayTeam: leg.awayTeam,
    leagueName: leg.leagueName,
    marketKey: String(leg.marketKey),
    marketName: leg.marketName,
    odds: leg.melbetOdds,
    // Best-pick fix 1: acca legs always carry real Melbet odds by construction.
    isMelbet: true,
    matchDate: leg.matchDate,
    kickOffTime: leg.kickOffTime,
    timestamp: leg.timestamp,
  };
}

function fixtureMarketToBetSelection(fixture: Fixture, market: MarketOption, odds: number): BetSelection {
  return {
    fixtureId: fixture.id,
    homeTeam: fixture.homeTeam,
    awayTeam: fixture.awayTeam,
    leagueName: fixture.leagueName || fixture.league,
    marketKey: String(market.key),
    marketName: market.name,
    odds,
    // Best-pick fix 1: featured tips hard-require Melbet odds, so `odds`
    // here is always a real Melbet price.
    isMelbet: true,
    matchDate: fixture.matchDate,
    kickOffTime: fixture.kickOffTime,
    timestamp: fixture.timestamp,
  };
}

function formatTotalOddsDisplay(val: number): string {
  if (!Number.isFinite(val) || val <= 1) return '1.00x';
  if (val >= 1000) return `${val.toLocaleString(undefined, { maximumFractionDigits: 1 })}x`;
  return `${val.toFixed(2)}x`;
}

function formatBandShort(spec: (typeof TOTAL_ODDS_CATEGORY_SPECS)[number]): string {
  return spec.shortLabel;
}

export const DailyFeaturedTip: React.FC<DailyFeaturedTipProps> = React.memo(({
  onSelectDetail,
  onAddSelection,
  onAddCombo,
  selectedMarketByFixture,
  refreshKey = 0,
  isLoadDataEnabled = true,
  isLoadDataBlocked = false,
}) => {
  const initialSnapRef = useRef<FeaturedTipsResponse | null | undefined>(undefined);
  if (initialSnapRef.current === undefined) {
    initialSnapRef.current = EngineService.getCachedFeaturedTipsSnapshotSync();
  }
  const initialSnap = initialSnapRef.current;

  const [data, setData] = useState<FeaturedTipsResponse | null>(() => initialSnap || null);

  const [isLoading, setIsLoading] = useState<boolean>(
    () => Boolean(isLoadDataEnabled && !initialSnap)
  );
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [selectedTier, setSelectedTier] = usePersistedState<AccumulatorTier>(
    'apex_acca_selected_band_v2',
    'ODDS_4_8'
  );
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [marketCategoryFilter, setMarketCategoryFilter] = useState<string>('ALL');
  const [expandedTipIds, setExpandedTipIds] = useState<Record<string, boolean>>({});
  const [showLegs, setShowLegs] = useState<boolean>(true);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(20);

  const prevRefreshKeyRef = useRef<number>(refreshKey);

  // Phase 3 (§2.1): accas through the shared data layer — fresh (<10 min)
  // => no request at all on tab switch; stale => paint cached, revalidate
  // in background; spinner only when there is nothing to show.
  const forceFetchRef = useRef<boolean>(false);
  const featuredQuery = useCachedQuery<FeaturedTipsResponse>(
    'featured-tips',
    'featured',
    () => {
      const force = forceFetchRef.current;
      forceFetchRef.current = false;
      return EngineService.getFeaturedTips(force);
    },
    {
      enabled: isLoadDataEnabled && !isLoadDataBlocked,
      getEntry: () => ClientCache.getCachedFeaturedTipsSync(),
    }
  );

  useEffect(() => {
    if (featuredQuery.data) {
      setData(featuredQuery.data);
    }
  }, [featuredQuery.data]);

  // Sync loading flags from the hook without ever clearing the initial
  // spinner before the hook has run (no flash of an empty view).
  useEffect(() => {
    if (!isLoadDataEnabled || isLoadDataBlocked) {
      // Blocked does not mean the cached accas are wrong — keep them on
      // screen; the background refresh simply does not run.
      setIsLoading(false);
      setIsRefreshing(false);
      return;
    }
    if (featuredQuery.isLoading) {
      if (featuredQuery.data) setIsRefreshing(true);
      else setIsLoading(true);
    } else if (featuredQuery.data) {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, [featuredQuery.isLoading, featuredQuery.data, isLoadDataEnabled, isLoadDataBlocked]);

  // A refreshKey bump is an explicit rebuild request from the app (the
  // manual Rebuild button uses rebuild() below instead).
  useEffect(() => {
    if (refreshKey > 0 && refreshKey !== prevRefreshKeyRef.current) {
      prevRefreshKeyRef.current = refreshKey;
      forceFetchRef.current = true;
      featuredQuery.refresh();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  // Manual "Rebuild Slips" — a force refresh through the same hook.
  const rebuild = useCallback(() => {
    forceFetchRef.current = true;
    featuredQuery.refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const accumulatorsByTier = useMemo(() => {
    const map = new Map<AccumulatorTier, FeaturedAccumulatorGroupDTO>();
    for (const acc of data?.accumulators || []) {
      map.set(acc.tier, acc);
    }
    return map;
  }, [data?.accumulators]);

  // If the persisted selected tier is unavailable while another tier is active, switch to the first available tier once on load
  const hasAutoSelectedRef = useRef<boolean>(false);
  useEffect(() => {
    if (hasAutoSelectedRef.current) return;
    const list = data?.accumulators || [];
    if (list.length === 0) return;
    hasAutoSelectedRef.current = true;
    const current = accumulatorsByTier.get(selectedTier);
    if (!current || !current.available) {
      const firstAvail = TOTAL_ODDS_CATEGORY_SPECS.find(
        (spec) => accumulatorsByTier.get(spec.tier)?.available
      );
      if (firstAvail) {
        setSelectedTier(firstAvail.tier);
      }
    }
  }, [accumulatorsByTier, data?.accumulators, selectedTier, setSelectedTier]);

  const activeSpec = useMemo(
    () =>
      TOTAL_ODDS_CATEGORY_SPECS.find((s) => s.tier === selectedTier) ||
      TOTAL_ODDS_CATEGORY_SPECS[0],
    [selectedTier]
  );

  const activeSlip = accumulatorsByTier.get(activeSpec.tier);

  const activeSlipAllSelected = useMemo(() => {
    if (!activeSlip || !activeSlip.available || activeSlip.legs.length === 0) return false;
    return activeSlip.legs.every(
      (leg) => selectedMarketByFixture.get(leg.fixtureId) === leg.marketKey
    );
  }, [activeSlip, selectedMarketByFixture]);

  const handleAddActiveSlip = useCallback(() => {
    if (!onAddCombo || !activeSlip || !activeSlip.available || activeSlip.legs.length === 0) return;
    onAddCombo(activeSlip.legs.map((leg) => legToBetSelection(leg)));
  }, [activeSlip, onAddCombo]);

  const tipRows = useMemo(() => data?.tips || [], [data?.tips]);

  const filteredTips = useMemo<FeaturedTipDTO[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    const extrasMap = data?.comboMarketsByFixture || {};
    return tipRows.filter((tip) => {
      if (marketCategoryFilter !== 'ALL') {
        const primaryCat = getHistoryMarketCategory(String(tip.market.key));
        const extraMatch = (extrasMap[tip.fixture.id] || []).some(
          (opt) => getHistoryMarketCategory(String(opt.market.key)) === marketCategoryFilter
        );
        if (primaryCat !== marketCategoryFilter && !extraMatch) return false;
      }
      if (q) {
        const hay = `${tip.fixture.homeTeam} ${tip.fixture.awayTeam} ${tip.fixture.leagueName || tip.fixture.league} ${tip.market.name}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tipRows, data?.comboMarketsByFixture, marketCategoryFilter, searchQuery]);

  useEffect(() => {
    setCurrentPage(1);
  }, [searchQuery, marketCategoryFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredTips.length / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const startIdx = (safePage - 1) * pageSize;
  const paginatedTips = filteredTips.slice(startIdx, startIdx + pageSize);

  const funnel = data?.slateDiagnostics?.gateFunnel;
  const activeBandsCount = useMemo(
    () => (data?.accumulators || []).filter((a) => a.available).length,
    [data?.accumulators]
  );

  if (isLoading && !data) {
    return (
      <LoadingState
        variant="spinner"
        minHeight="min-h-[16rem]"
        label="Building today's accumulators..."
      />
    );
  }

  return (
    <div className="min-w-0 w-full max-w-full space-y-4">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="min-w-0">
          <SectionHeader
            title="Today's Accumulator Builder"
            icon={<Layers className="w-4 h-4" />}
            size="md"
          />
          <p className="mt-1 text-xs text-theme-sub tabular-nums">
            Today&apos;s predictions
            <span aria-hidden="true" className="mx-1.5 text-theme-dim">·</span>
            All market types
            <span aria-hidden="true" className="mx-1.5 text-theme-dim">·</span>
            Melbet ≥ 1.20 odds
          </p>
        </div>

        <Button
          variant="secondary"
          size="sm"
          onClick={() => rebuild()}
          disabled={isRefreshing || !isLoadDataEnabled}
          className="shrink-0 whitespace-nowrap self-start sm:self-auto"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
          <span>{isRefreshing ? 'Rebuilding...' : 'Rebuild Slips'}</span>
        </Button>
      </div>

      {/* Slate Summary Line */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-theme-sub tabular-nums border-b border-theme-subdued pb-3">
        <span>
          <strong className="font-semibold text-theme-main">{activeBandsCount}</strong> / {TOTAL_ODDS_ACCUMULATOR_TIERS.length} odds categories built
        </span>
        <span aria-hidden="true" className="text-theme-dim">·</span>
        <span>
          <strong className="font-semibold text-theme-main">{tipRows.length}</strong> qualifying matches today
        </span>
        {funnel?.qualifiedPickCount !== undefined && funnel.qualifiedPickCount > 0 && (
          <>
            <span aria-hidden="true" className="text-theme-dim">·</span>
            <span>
              <strong className="font-semibold text-theme-main">{funnel.qualifiedPickCount}</strong> market picks (≥1.20 odds)
            </span>
          </>
        )}
      </div>

      {/* 8 Total-Odds Category Selector */}
      <div
        role="tablist"
        aria-label="Accumulator total-odds categories"
        className="grid grid-cols-2 sm:grid-cols-4 gap-2"
      >
        {TOTAL_ODDS_CATEGORY_SPECS.map((spec) => {
          const slip = accumulatorsByTier.get(spec.tier);
          const isSelected = activeSpec.tier === spec.tier;
          const isAvail = Boolean(slip?.available && slip.legs.length > 0);
          return (
            <button
              key={spec.tier}
              role="tab"
              type="button"
              aria-selected={isSelected}
              onClick={() => setSelectedTier(spec.tier)}
              className={`px-3 py-2.5 rounded-xl border text-left transition-colors cursor-pointer min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                isSelected
                  ? 'border-theme-primary bg-theme-primary-subtle/50 text-theme-main'
                  : 'border-theme-subdued bg-theme-card hover:bg-theme-card-elevated text-theme-sub'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className={`text-xs font-semibold whitespace-nowrap ${
                    isSelected ? 'text-theme-primary' : 'text-theme-main'
                  }`}
                >
                  {formatBandShort(spec)}
                </span>
                <span
                  className={`text-xs font-bold tabular-nums whitespace-nowrap ${
                    isAvail ? 'text-theme-main' : 'text-theme-dim font-medium'
                  }`}
                >
                  {isAvail ? formatTotalOddsDisplay(slip!.totalOdds) : '—'}
                </span>
              </div>
              <div className="mt-1 text-2xs text-theme-sub tabular-nums truncate">
                {isAvail
                  ? `${slip!.legCount} ${slip!.legCount === 1 ? 'leg' : 'legs'} · ${((slip!.avgLegProb ?? 0) * 100).toFixed(1)}% avg`
                  : 'Insufficient odds today'}
              </div>
            </button>
          );
        })}
      </div>

      {/* Focused Accumulator Slip */}
      {isLoadDataBlocked ? (
        <EmptyState
          icon={<Layers className="w-5 h-5" />}
          title="Database is paused"
          description="Turn on Load Data in Settings to view today's accumulators."
          minHeight="min-h-[12rem]"
        />
      ) : activeSlip && activeSlip.available && activeSlip.legs.length > 0 ? (
        <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
          <div className="px-4 py-3 border-b border-theme-subdued flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-baseline gap-2 flex-wrap">
                <h3 className="text-sm font-bold text-theme-main">
                  {activeSpec.label} Accumulator
                </h3>
                <span className="text-xs text-theme-sub tabular-nums">
                  {activeSlip.legCount} {activeSlip.legCount === 1 ? 'leg' : 'legs'}
                  <span aria-hidden="true" className="mx-1.5 text-theme-dim">·</span>
                  Avg {((activeSlip.avgLegProb ?? 0) * 100).toFixed(1)}%
                  <span aria-hidden="true" className="mx-1.5 text-theme-dim">·</span>
                  {activeSlip.marketFamilyCount ?? 0} market {(activeSlip.marketFamilyCount ?? 0) === 1 ? 'type' : 'types'}
                </span>
              </div>
              <div className="mt-1 text-xs text-theme-sub tabular-nums">
                Wise selection by prediction confidence &amp; combined win probability
                {activeSlip.legs.some((l) => (l.reuseCount ?? 1) > 1) && (
                  <>
                    <span aria-hidden="true" className="mx-1.5 text-theme-dim">·</span>
                    <span>Distinct market types enforced on shared matches</span>
                  </>
                )}
              </div>
            </div>

            <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
              <div className="text-left sm:text-right tabular-nums">
                <div className="text-2xs text-theme-sub">Total Odds</div>
                <div className="text-base font-bold text-theme-primary leading-tight">
                  {formatTotalOddsDisplay(activeSlip.totalOdds)}
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setShowLegs((prev) => !prev)}
                  aria-expanded={showLegs}
                  className="whitespace-nowrap"
                >
                  <span>{showLegs ? 'Hide legs' : 'View legs'}</span>
                </Button>
                {onAddCombo && (
                  <Button
                    variant={activeSlipAllSelected ? 'primary' : 'secondary'}
                    size="sm"
                    onClick={handleAddActiveSlip}
                    className="whitespace-nowrap shrink-0"
                  >
                    {activeSlipAllSelected ? (
                      <>
                        <Check className="w-3.5 h-3.5" />
                        <span>Slip Added</span>
                      </>
                    ) : (
                      <>
                        <Plus className="w-3.5 h-3.5" />
                        <span>Add Slip</span>
                      </>
                    )}
                  </Button>
                )}
              </div>
            </div>
          </div>

          {/* Mobile Leg List (zero horizontal overflow) */}
          {showLegs && (
          <>
          <div className="md:hidden divide-y divide-[var(--border-subdued)]">
            {activeSlip.legs.map((leg, idx) => {
              const { timeStr } = formatMatchDateTime(
                leg.matchDate,
                leg.kickOffTime,
                leg.timestamp
              );
              const legSelected = selectedMarketByFixture.get(leg.fixtureId) === leg.marketKey;
              const fx = legToFixture(leg);
              const sel = legToBetSelection(leg);
              const compPct =
                leg.completenessScore !== undefined
                  ? `${Math.round(leg.completenessScore * 100)}% data`
                  : null;

              return (
                <div key={`${leg.legId}_${idx}_m`} className="px-3.5 py-3 min-w-0 space-y-2">
                  <div className="flex items-start justify-between gap-2.5 min-w-0">
                    <div className="min-w-0 flex-1">
                      <button
                        type="button"
                        onClick={() => onSelectDetail(fx)}
                        className="w-full text-left text-sm font-semibold text-theme-main hover:text-theme-primary transition-colors cursor-pointer break-words"
                      >
                        <span className="text-theme-dim font-medium mr-1.5 tabular-nums">
                          {idx + 1}.
                        </span>
                        <TeamName
                          name={leg.homeTeam}
                          leagueCode={leg.league}
                          leagueName={leg.leagueName}
                          fixtureId={leg.fixtureId}
                          disabled
                        />{' '}
                        <span className="font-normal text-theme-sub">vs</span>{' '}
                        <TeamName
                          name={leg.awayTeam}
                          leagueCode={leg.league}
                          leagueName={leg.leagueName}
                          fixtureId={leg.fixtureId}
                          disabled
                        />
                      </button>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-2xs text-theme-sub tabular-nums">
                        <span className="break-words">{leg.leagueName}</span>
                        <span aria-hidden="true" className="text-theme-dim">·</span>
                        <span>{timeStr}</span>
                        {compPct && (
                          <>
                            <span aria-hidden="true" className="text-theme-dim">·</span>
                            <span>{compPct}</span>
                          </>
                        )}
                        {(leg.reuseCount ?? 1) > 1 && (
                          <>
                            <span aria-hidden="true" className="text-theme-dim">·</span>
                            <span className="text-theme-warning font-medium">
                              Shared match (alt market)
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    {onAddSelection && (
                      <button
                        type="button"
                        onClick={() => onAddSelection(sel)}
                        aria-label={
                          legSelected
                            ? `Remove ${leg.homeTeam} vs ${leg.awayTeam} from bet slip`
                            : `Add ${leg.homeTeam} vs ${leg.awayTeam} to bet slip`
                        }
                        className={`w-7 h-7 rounded-lg border shrink-0 inline-flex items-center justify-center transition-colors cursor-pointer ${
                          legSelected
                            ? 'border-theme-primary bg-theme-primary text-white'
                            : 'border-theme-subdued bg-theme-subtle text-theme-sub hover:text-theme-main hover:border-theme-primary'
                        }`}
                      >
                        {legSelected ? <Check className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
                      </button>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-1 border-t border-[var(--border-subdued)]/60 text-xs tabular-nums min-w-0">
                    <span className="font-semibold text-theme-model-pick truncate min-w-0">
                      {leg.marketName}
                    </span>
                    <span className="shrink-0 flex items-center gap-2 whitespace-nowrap">
                      <span className="font-bold text-theme-success">
                        {(leg.modelProb * 100).toFixed(1)}%
                      </span>
                      <span aria-hidden="true" className="text-theme-dim">·</span>
                      <span className="font-bold text-theme-main">
                        @{leg.melbetOdds.toFixed(2)}
                      </span>
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Desktop Legs Table */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs tabular-nums">
              <thead>
                <tr className="border-b border-theme-subdued text-2xs font-semibold text-theme-sub bg-theme-subtle/40">
                  <th className="py-2 pl-4 pr-2 w-8">#</th>
                  <th className="py-2 px-2">Match</th>
                  <th className="py-2 px-2">Market Pick</th>
                  <th className="py-2 px-2 text-right">Engine %</th>
                  <th className="py-2 px-2 text-right">Melbet</th>
                  <th className="py-2 pl-2 pr-4 text-right w-14">Slip</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subdued)]">
                {activeSlip.legs.map((leg, idx) => {
                  const { timeStr } = formatMatchDateTime(
                    leg.matchDate,
                    leg.kickOffTime,
                    leg.timestamp
                  );
                  const legSelected = selectedMarketByFixture.get(leg.fixtureId) === leg.marketKey;
                  const fx = legToFixture(leg);
                  const sel = legToBetSelection(leg);
                  const compPct =
                    leg.completenessScore !== undefined
                      ? `${Math.round(leg.completenessScore * 100)}% data`
                      : null;

                  return (
                    <tr
                      key={`${leg.legId}_${idx}`}
                      className="hover:bg-theme-card-elevated/60 transition-colors"
                    >
                      <td className="py-2.5 pl-4 pr-2 text-theme-dim font-medium align-top">
                        {idx + 1}
                      </td>
                      <td className="py-2.5 px-2">
                        <button
                          type="button"
                          onClick={() => onSelectDetail(fx)}
                          className="text-left font-semibold text-theme-main hover:text-theme-primary transition-colors cursor-pointer"
                        >
                          <TeamName
                            name={leg.homeTeam}
                            leagueCode={leg.league}
                            leagueName={leg.leagueName}
                            fixtureId={leg.fixtureId}
                            disabled
                          />{' '}
                          <span className="font-normal text-theme-sub">vs</span>{' '}
                          <TeamName
                            name={leg.awayTeam}
                            leagueCode={leg.league}
                            leagueName={leg.leagueName}
                            fixtureId={leg.fixtureId}
                            disabled
                          />
                        </button>
                        <div className="mt-0.5 text-2xs text-theme-sub">
                          <span>{leg.leagueName}</span>
                          <span aria-hidden="true" className="mx-1 text-theme-dim">·</span>
                          <span>{timeStr}</span>
                          {compPct && (
                            <>
                              <span aria-hidden="true" className="mx-1 text-theme-dim">·</span>
                              <span>{compPct}</span>
                            </>
                          )}
                          {(leg.reuseCount ?? 1) > 1 && (
                            <>
                              <span aria-hidden="true" className="mx-1 text-theme-dim">·</span>
                              <span className="text-theme-warning font-medium">
                                Shared match (alt market)
                              </span>
                            </>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-2 whitespace-nowrap font-semibold text-theme-model-pick">
                        {leg.marketName}
                      </td>
                      <td className="py-2.5 px-2 text-right whitespace-nowrap font-bold text-theme-success">
                        {(leg.modelProb * 100).toFixed(1)}%
                      </td>
                      <td className="py-2.5 px-2 text-right whitespace-nowrap font-bold text-theme-main">
                        @{leg.melbetOdds.toFixed(2)}
                      </td>
                      <td className="py-2.5 pl-2 pr-4 text-right whitespace-nowrap">
                        {onAddSelection && (
                          <button
                            type="button"
                            onClick={() => onAddSelection(sel)}
                            aria-label={
                              legSelected
                                ? `Remove ${leg.homeTeam} vs ${leg.awayTeam} from bet slip`
                                : `Add ${leg.homeTeam} vs ${leg.awayTeam} to bet slip`
                            }
                            className={`w-7 h-7 rounded-lg border inline-flex items-center justify-center transition-colors cursor-pointer ${
                              legSelected
                                ? 'border-theme-primary bg-theme-primary text-white'
                                : 'border-theme-subdued bg-theme-subtle text-theme-sub hover:text-theme-main hover:border-theme-primary'
                            }`}
                          >
                            {legSelected ? <Check className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          </>
          )}
        </Card>
      ) : (
        <Card surface="default" padding="md" radius="2xl">
          <EmptyState
            icon={<Sparkles className="w-5 h-5" />}
            title={`${activeSpec.label} accumulator unavailable`}
            description={
              activeSlip?.unavailableReason ||
              data?.slateDiagnostics?.thinSlateMessage ||
              'Not enough qualifying predictions today (≥1.20 Melbet odd) to reach this total-odds band.'
            }
            minHeight="min-h-[10rem]"
          />
        </Card>
      )}

      {/* All Qualifying Today Predictions Pool */}
      <div className="space-y-3 pt-2 min-w-0">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-2.5 min-w-0">
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-theme-main">
              Qualifying Today&apos;s Picks
            </h3>
            <p className="text-xs text-theme-sub tabular-nums">
              Every upcoming match today with ≥1.20 Melbet odds, prioritized by strongest predictions first
            </p>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center gap-2 w-full md:w-auto min-w-0">
            <Input
              inputSize="sm"
              surface="card"
              containerClassName="w-full sm:w-52 min-w-0"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onClear={() => setSearchQuery('')}
              placeholder="Search team or league..."
              leftIcon={<Search className="w-3.5 h-3.5" />}
            />

            <Select
              selectSize="sm"
              surface="card"
              containerClassName="w-full sm:w-auto min-w-0"
              value={marketCategoryFilter}
              onChange={(e) => setMarketCategoryFilter(e.target.value)}
              aria-label="Filter qualifying picks by market type"
              options={HISTORY_MARKET_CATEGORIES.map((cat) => ({
                value: cat.id,
                label: cat.label,
              }))}
            />
          </div>
        </div>

        {filteredTips.length === 0 ? (
          <EmptyState
            icon={<Search className="w-5 h-5" />}
            title={tipRows.length === 0 ? 'No qualifying matches today' : 'No matches match your filter'}
            description={
              tipRows.length === 0
                ? data?.slateDiagnostics?.thinSlateMessage ||
                  'Run predictions or sync today Melbet odds to populate qualifying ≥1.20 picks.'
                : 'Adjust your search or market-type filter.'
            }
            minHeight="min-h-[9rem]"
          />
        ) : (
          <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
            <div className="divide-y divide-[var(--border-subdued)]">
              {paginatedTips.map((tip) => {
                const f = tip.fixture;
                const { timeStr } = formatMatchDateTime(
                  f.matchDate,
                  f.kickOffTime,
                  f.timestamp
                );
                const extras: FeaturedTipComboOptionDTO[] =
                  data?.comboMarketsByFixture?.[f.id] || [];
                const isExpanded = Boolean(expandedTipIds[f.id]);
                const isPrimarySelected =
                  selectedMarketByFixture.get(f.id) === tip.market.key;
                const compPct =
                  tip.completenessScore !== undefined
                    ? `${Math.round(tip.completenessScore * 100)}% data`
                    : null;

                return (
                  <div key={f.id} className="bg-theme-card min-w-0">
                    <div className="px-3.5 sm:px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 hover:bg-theme-card-elevated/50 transition-colors min-w-0">
                      <div className="min-w-0 flex-1">
                        <button
                          type="button"
                          onClick={() => onSelectDetail(f)}
                          className="w-full text-left text-sm font-semibold text-theme-main hover:text-theme-primary transition-colors cursor-pointer break-words"
                        >
                          <TeamName
                            name={f.homeTeam}
                            leagueCode={f.league}
                            leagueName={f.leagueName}
                            fixtureId={f.id}
                            disabled
                          />{' '}
                          <span className="font-normal text-theme-sub">vs</span>{' '}
                          <TeamName
                            name={f.awayTeam}
                            leagueCode={f.league}
                            leagueName={f.leagueName}
                            fixtureId={f.id}
                            disabled
                          />
                        </button>

                        <div className="mt-0.5 flex items-center gap-x-1.5 gap-y-0.5 text-2xs text-theme-sub tabular-nums flex-wrap min-w-0">
                          <span className="break-words">{f.leagueName || f.league}</span>
                          <span aria-hidden="true">·</span>
                          <span>{timeStr}</span>
                          {compPct && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{compPct}</span>
                            </>
                          )}
                          {(tip.tiers?.length ?? 0) > 0 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="text-theme-primary font-medium">
                                Used in {tip.tiers!.length}{' '}
                                {tip.tiers!.length === 1 ? 'category' : 'categories'}
                              </span>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center justify-between sm:justify-end gap-2.5 min-w-0 sm:shrink-0 tabular-nums">
                        <div className="text-left sm:text-right min-w-0">
                          <div className="text-xs font-semibold text-theme-model-pick truncate">
                            {tip.market.name}
                          </div>
                          <div className="text-2xs text-theme-sub whitespace-nowrap">
                            <span className="font-bold text-theme-success">
                              {((tip.market.probability ?? 0) * 100).toFixed(1)}%
                            </span>
                            <span aria-hidden="true" className="mx-1 text-theme-dim">·</span>
                            <span className="font-bold text-theme-main">
                              @{tip.odds.toFixed(2)}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {extras.length > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedTipIds((prev) => ({
                                  ...prev,
                                  [f.id]: !prev[f.id],
                                }))
                              }
                              aria-expanded={isExpanded}
                              className="h-7 px-2 rounded-lg border border-theme-subdued bg-theme-subtle text-2xs font-medium text-theme-sub hover:text-theme-main inline-flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap"
                            >
                              <span>+{extras.length}</span>
                              <ChevronDown
                                className={`w-3 h-3 transition-transform ${
                                  isExpanded ? 'rotate-180' : ''
                                }`}
                              />
                            </button>
                          )}

                          {onAddSelection && (
                            <button
                              type="button"
                              onClick={() =>
                                onAddSelection(fixtureMarketToBetSelection(f, tip.market, tip.odds))
                              }
                              aria-label={
                                isPrimarySelected
                                  ? `Remove ${f.homeTeam} vs ${f.awayTeam} from bet slip`
                                  : `Add ${f.homeTeam} vs ${f.awayTeam} to bet slip`
                              }
                              className={`w-7 h-7 rounded-lg border inline-flex items-center justify-center transition-colors cursor-pointer ${
                                isPrimarySelected
                                  ? 'border-theme-primary bg-theme-primary text-white'
                                  : 'border-theme-subdued bg-theme-subtle text-theme-sub hover:text-theme-main hover:border-theme-primary'
                              }`}
                            >
                              {isPrimarySelected ? (
                                <Check className="w-3.5 h-3.5" />
                              ) : (
                                <Plus className="w-3.5 h-3.5" />
                              )}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>

                    {isExpanded && extras.length > 0 && (
                      <div className="px-3.5 sm:px-4 py-2.5 bg-theme-subtle/50 border-t border-theme-subdued grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 min-w-0">
                        {extras.map((opt) => {
                          const optSelected =
                            selectedMarketByFixture.get(f.id) === opt.market.key;
                          return (
                            <button
                              key={String(opt.market.key)}
                              type="button"
                              onClick={() =>
                                onAddSelection &&
                                onAddSelection(fixtureMarketToBetSelection(f, opt.market, opt.odds))
                              }
                              className={`w-full min-w-0 px-2.5 py-1.5 rounded-lg border text-left flex items-center justify-between gap-2 text-xs tabular-nums transition-colors cursor-pointer ${
                                optSelected
                                  ? 'border-theme-primary bg-theme-primary-subtle/50 text-theme-main'
                                  : 'border-theme-subdued bg-theme-card hover:bg-theme-card-elevated text-theme-main'
                              }`}
                            >
                              <span className="font-medium truncate min-w-0">
                                {opt.market.name}
                              </span>
                              <span className="shrink-0 flex items-center gap-1.5 whitespace-nowrap">
                                <span className="font-bold text-theme-success">
                                  {((opt.market.probability ?? 0) * 100).toFixed(1)}%
                                </span>
                                <span className="font-bold text-theme-primary">
                                  @{opt.odds.toFixed(2)}
                                </span>
                              </span>
                            </button>
                          );
                        })}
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
              totalItems={filteredTips.length}
              startIndex={startIdx + 1}
              endIndex={Math.min(startIdx + pageSize, filteredTips.length)}
              pageSize={pageSize}
              pageSizeOptions={[10, 20, 50]}
              onPageChange={setCurrentPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setCurrentPage(1);
              }}
              itemLabel="matches"
            />
          </Card>
        )}
      </div>
    </div>
  );
});

DailyFeaturedTip.displayName = 'DailyFeaturedTip';
