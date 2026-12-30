import React, { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Fixture, SlipBet } from '../core/types.js';
import { hasIndexedDbSupport, localDb } from '../core/localDb.js';
import { EngineService } from '../services/engineService.js';
import { formatBirr } from '../core/formatters.js';
import { usePersistedState, useVisibilityPausedInterval } from '../core/workspacePersistence.js';
import { Card, SectionHeader, EmptyState, LoadingState, Badge, Button, ConfirmModal } from './ui/index.js';
import { PlacedBetSlipDrawer } from './PlacedBetSlipDrawer.js';
import {
  Ticket,
  CheckCircle2,
  XCircle,
  Clock,
  Trash2,
  MinusCircle,
  ChevronRight,
} from 'lucide-react';

interface BetsViewProps {
  onSelectDetail?: (fixture: Fixture) => void;
  refreshKey?: number;
  isLoadDataEnabled?: boolean;
  isLoadDataBlocked?: boolean;
  /** Navigate to the Fixtures tab. Wired by App.tsx — see wiring note in the empty state below. */
  onGoToFixtures?: () => void;
}

export const BetsView: React.FC<BetsViewProps> = React.memo(({
  onSelectDetail,
  refreshKey = 0,
  isLoadDataEnabled = true,
  isLoadDataBlocked = false,
  onGoToFixtures,
}) => {
  const initialBetsRef = useRef<SlipBet[] | null | undefined>(undefined);
  if (initialBetsRef.current === undefined) {
    initialBetsRef.current = EngineService.getCachedBetsSnapshotSync();
  }
  const initialBets = initialBetsRef.current;

  const liveDbBets = useLiveQuery(async () => {
    if (!hasIndexedDbSupport() || !isLoadDataEnabled) return undefined;
    try {
      const rows = await localDb.bets.toArray();
      return rows
        .filter((r) => r.deleted_at === null || r.deleted_at === undefined)
        .sort((a, b) => String(b.placedAt || '').localeCompare(String(a.placedAt || '')));
    } catch {
      return undefined;
    }
  }, [isLoadDataEnabled]);

  const [bets, setBets] = useState<SlipBet[]>(() => initialBets || []);
  const [isLoading, setIsLoading] = useState<boolean>(
    () => Boolean(isLoadDataEnabled && initialBets === null)
  );
  const [isLiveSyncing, setIsLiveSyncing] = useState<boolean>(false);

  useEffect(() => {
    if (Array.isArray(liveDbBets)) {
      hasLoadedOnceRef.current = true;
      setBets(liveDbBets);
      setIsLoading(false);
    }
  }, [liveDbBets]);
  const [filterStatus, setFilterStatus] = usePersistedState<'ALL' | 'PENDING' | 'WON' | 'LOST' | 'VOID'>(
    'bets.filterStatus',
    'ALL'
  );
  const [selectedBetId, setSelectedBetId] = useState<string | null>(null);
  const [pendingDeleteBet, setPendingDeleteBet] = useState<SlipBet | null>(null);
  const [isDeletingPendingBet, setIsDeletingPendingBet] = useState<boolean>(false);
  const hasLoadedOnceRef = useRef<boolean>(Boolean(initialBets !== null));
  const isFetchingRef = useRef<boolean>(false);
  const isMountedRef = useRef<boolean>(true);
  const betsAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      betsAbortRef.current?.abort();
    };
  }, []);

  const loadBets = useCallback(async (isSilent = false) => {
    if (!isLoadDataEnabled) {
      if (isMountedRef.current) {
        setIsLoading(false);
        setIsLiveSyncing(false);
      }
      return;
    }
    if (isFetchingRef.current) return;
    isFetchingRef.current = true;
    betsAbortRef.current?.abort();
    const controller = new AbortController();
    betsAbortRef.current = controller;

    try {
      const showSkeleton = !isSilent && !hasLoadedOnceRef.current;
      if (showSkeleton && isMountedRef.current) setIsLoading(true);
      else if (isMountedRef.current) setIsLiveSyncing(true);

      const list = await EngineService.getBets(false, { signal: controller.signal });
      if (controller.signal.aborted || !isMountedRef.current) return;
      const safeList = Array.isArray(list) ? list : [];
      hasLoadedOnceRef.current = true;

      setBets((prev) => {
        if (prev.length !== safeList.length) return safeList;
        for (let i = 0; i < safeList.length; i++) {
          const a = prev[i];
          const b = safeList[i];
          if (
            a.id !== b.id ||
            a.status !== b.status ||
            a.stake !== b.stake ||
            a.totalOdds !== b.totalOdds ||
            a.potentialWin !== b.potentialWin ||
            a.selections.length !== b.selections.length
          ) {
            return safeList;
          }
          for (let j = 0; j < b.selections.length; j++) {
            const sa = a.selections[j];
            const sb = b.selections[j];
            if (
              sa.fixtureId !== sb.fixtureId ||
              sa.status !== sb.status ||
              sa.matchStatus !== sb.matchStatus ||
              sa.minute !== sb.minute ||
              sa.score?.home !== sb.score?.home ||
              sa.score?.away !== sb.score?.away
            ) {
              return safeList;
            }
          }
        }
        return prev;
      });
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        console.error('Failed to load bets:', err);
      }
    } finally {
      if (betsAbortRef.current === controller) {
        betsAbortRef.current = null;
      }
      isFetchingRef.current = false;
      if (isMountedRef.current && !controller.signal.aborted) {
        setIsLoading(false);
        setIsLiveSyncing(false);
      }
    }
  }, [isLoadDataEnabled]);

  const handleDeleteBet = useCallback(async (id: string) => {
    if (!isLoadDataEnabled) return;
    try {
      await EngineService.deleteBet(id);
      setBets((prev) => prev.filter((b) => b.id !== id));
      setSelectedBetId((prev) => (prev === id ? null : prev));
    } catch (err) {
      console.error('Failed to delete bet:', err);
    }
  }, [isLoadDataEnabled]);

  const filteredBets = useMemo(
    () => (filterStatus === 'ALL' ? bets : bets.filter((b) => b.status === filterStatus)),
    [bets, filterStatus]
  );

  const selectedBet = useMemo(
    () => (selectedBetId ? bets.find((b) => b.id === selectedBetId) || null : null),
    [bets, selectedBetId]
  );

  // Summary row (§3.6): bankroll = total staked, win rate over settled slips,
  // profit/loss = payouts minus stakes (pending slips contribute 0).
  const summary = useMemo(() => {
    let totalStaked = 0;
    let settledCount = 0;
    let wonCount = 0;
    let profitLoss = 0;
    for (const b of bets) {
      totalStaked += b.stake || 0;
      if (b.status === 'WON') {
        settledCount += 1;
        wonCount += 1;
        profitLoss += (b.potentialWin || 0) - (b.stake || 0);
      } else if (b.status === 'LOST') {
        settledCount += 1;
        profitLoss -= b.stake || 0;
      }
    }
    return {
      totalStaked,
      winRate: settledCount > 0 ? (wonCount / settledCount) * 100 : null,
      profitLoss,
    };
  }, [bets]);

  // Smooth silent background polling every 10s only while Load Data is ON and tab is visible
  useEffect(() => {
    if (isLoadDataBlocked) {
      hasLoadedOnceRef.current = false;
      setBets([]);
      setSelectedBetId(null);
      setIsLoading(false);
      setIsLiveSyncing(false);
      return;
    }
    if (!isLoadDataEnabled) {
      setIsLoading(false);
      setIsLiveSyncing(false);
      return;
    }

    void loadBets(hasLoadedOnceRef.current);
  }, [isLoadDataEnabled, isLoadDataBlocked, loadBets, refreshKey]);

  useVisibilityPausedInterval(
    () => {
      void loadBets(true);
    },
    10000,
    isLoadDataEnabled,
    { runOnVisible: false }
  );

  return (
    <div className="max-w-4xl mx-auto w-full space-y-3 font-sans">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <SectionHeader
            title="My Bet Slips"
            icon={<Ticket className="w-4 h-4" />}
            size="md"
          />
          {isLoadDataEnabled ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-2xs font-semibold bg-emerald-500/12 text-theme-success">
              <span className={`live-dot w-1.5 h-1.5 rounded-full bg-theme-success ${isLiveSyncing ? 'animate-ping' : 'animate-pulse'}`} />
              <span>Live Polling</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-2xs font-semibold bg-theme-subtle text-theme-sub border border-theme-subdued">
              <span className="w-1.5 h-1.5 rounded-full bg-theme-sub" />
              <span>Polling Paused</span>
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            variant="secondary"
            size="xs"
            onClick={() => void loadBets(true)}
            disabled={isLoading || !isLoadDataEnabled}
          >
            <span>{isLoading || isLiveSyncing ? 'Refreshing...' : 'Refresh'}</span>
          </Button>
        </div>
      </div>

      {/* Filter Tabs */}
      <div className="flex items-center gap-1 p-[0.1875rem] bg-theme-subtle border border-theme-subdued rounded-xl w-fit flex-wrap">
        {(['ALL', 'PENDING', 'WON', 'LOST', 'VOID'] as const).map((st) => (
          <button
            key={st}
            type="button"
            onClick={() => setFilterStatus(st)}
            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              filterStatus === st
                ? 'bg-theme-primary text-theme-primary-text'
                : 'text-theme-sub hover:text-theme-main'
            }`}
          >
            {st.charAt(0) + st.slice(1).toLowerCase()}
          </button>
        ))}
      </div>

      {/* Summary first: bankroll / win rate / profit-loss (§3.6) */}
      <div className="grid grid-cols-3 gap-2.5" aria-label="Betting summary">
        <div className="bg-theme-card border border-theme-subdued rounded-xl px-3.5 py-3">
          <span className="text-xs font-medium text-theme-dim block">Bankroll staked</span>
          <span className="font-mono font-bold text-base text-theme-main tabular-nums block mt-1">
            {formatBirr(summary.totalStaked, { short: true, trimZeroDecimals: true })}
          </span>
        </div>
        <div className="bg-theme-card border border-theme-subdued rounded-xl px-3.5 py-3">
          <span className="text-xs font-medium text-theme-dim block">Win rate</span>
          <span className="font-mono font-bold text-base text-theme-main tabular-nums block mt-1">
            {summary.winRate === null ? '—' : `${summary.winRate.toFixed(1)}%`}
          </span>
        </div>
        <div className="bg-theme-card border border-theme-subdued rounded-xl px-3.5 py-3">
          <span className="text-xs font-medium text-theme-dim block">Profit / Loss</span>
          <span
            className={`font-mono font-bold text-base tabular-nums block mt-1 ${
              summary.profitLoss > 0
                ? 'text-theme-success'
                : summary.profitLoss < 0
                ? 'text-theme-danger'
                : 'text-theme-main'
            }`}
          >
            {summary.profitLoss > 0 ? '+' : ''}
            {formatBirr(summary.profitLoss, { short: true, trimZeroDecimals: true })}
          </span>
        </div>
      </div>

      {isLoading && bets.length === 0 ? (
        <LoadingState variant="fixture" rows={4} />
      ) : filteredBets.length === 0 ? (
        <EmptyState
          icon={<Ticket className="w-5 h-5" />}
          title="No bets yet — add a pick from any fixture"
          description={
            bets.length === 0
              ? 'Tap a pick on a fixture card and it lands in your bet slip.'
              : 'No slips match this filter.'
          }
          actions={
            bets.length === 0 ? (
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  // TODO (App.tsx wiring): pass onGoToFixtures={() => setActiveTab('FIXTURES')}
                  // to <BetsView /> in App.tsx. Until then this button is a no-op.
                  onGoToFixtures?.();
                }}
              >
                <span>Browse Fixtures</span>
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="space-y-2.5">
          {filteredBets.map((bet) => {
            const placedDateObj = new Date(bet.placedAt);
            const placedDate = Number.isNaN(placedDateObj.getTime())
              ? bet.placedAt
              : placedDateObj.toLocaleString(undefined, {
                  month: 'short',
                  day: 'numeric',
                  year: 'numeric',
                  hour: 'numeric',
                  minute: '2-digit',
                });
            const liveLegCount = bet.selections.filter((s) => s.matchStatus === 'LIVE').length;
            const settledLegCount = bet.selections.filter(
              (s) => (s.status || 'PENDING') !== 'PENDING' || s.matchStatus === 'FINISHED'
            ).length;
            const isSelected = selectedBetId === bet.id;

            const payoutLabel =
              bet.status === 'WON'
                ? 'Payout'
                : bet.status === 'VOID'
                ? 'Refunded'
                : bet.status === 'LOST'
                ? 'Return'
                : 'Potential Win';
            const payoutAmount =
              bet.status === 'VOID'
                ? bet.stake
                : bet.status === 'LOST'
                ? 0
                : bet.potentialWin;

            return (
              <Card
                key={bet.id}
                surface="elevated"
                padding="none"
                radius="2xl"
                className="overflow-hidden transition-colors duration-150"
              >
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => setSelectedBetId(bet.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedBetId(bet.id);
                    }
                  }}
                  className="w-full px-3.5 py-3 bg-theme-card-elevated flex items-center justify-between gap-3 cursor-pointer select-none hover:bg-theme-subtle transition-colors group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent"
                  aria-expanded={isSelected}
                  aria-label={`Open bet slip #${bet.id.slice(-6).toUpperCase()} ${bet.status.toLowerCase()}`}
                >
                  {/* Left: Slip Identity */}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-mono font-bold text-theme-main group-hover:text-theme-primary transition-colors">
                        #{bet.id.slice(-6).toUpperCase()}
                      </span>
                      <span className="text-2xs font-semibold px-2 py-0.5 rounded-md bg-theme-subtle text-theme-sub">
                        {bet.selections.length} {bet.selections.length === 1 ? 'Match' : 'Matches'}
                      </span>
                      {liveLegCount > 0 && (
                        <span className="inline-flex items-center gap-1 text-2xs font-bold px-2 py-0.5 rounded-md bg-rose-500/12 text-theme-danger">
                          <span className="live-dot w-1.5 h-1.5 rounded-full bg-theme-live animate-pulse" />
                          <span>{liveLegCount} Live</span>
                        </span>
                      )}
                      {settledLegCount > 0 && settledLegCount < bet.selections.length && (
                        <span className="text-2xs font-medium text-theme-dim tabular-nums">
                          {settledLegCount}/{bet.selections.length} Settled
                        </span>
                      )}
                    </div>
                    <span className="text-2xs font-normal text-theme-dim block mt-0.5">
                      {placedDate}
                    </span>
                    {/* Compact financial summary for mobile viewports */}
                    <div className="flex sm:hidden items-center gap-2 mt-1.5 text-2xs tabular-nums text-theme-sub flex-wrap">
                      <span>
                        Stake <strong className="text-theme-main">{formatBirr(bet.stake, { short: true, trimZeroDecimals: true })}</strong>
                      </span>
                      <span aria-hidden="true" className="text-theme-dim">·</span>
                      <span className="font-mono font-bold text-theme-primary">{bet.totalOdds.toFixed(2)}x</span>
                      <span aria-hidden="true" className="text-theme-dim">·</span>
                      <span>
                        {payoutLabel}{' '}
                        <strong className={bet.status === 'WON' ? 'text-theme-success' : bet.status === 'LOST' ? 'text-theme-dim' : 'text-theme-main'}>
                          {formatBirr(payoutAmount, { short: true, trimZeroDecimals: true })}
                        </strong>
                      </span>
                    </div>
                  </div>

                  {/* Center: Financial Quick Stats (visible on sm+ screens) */}
                  <div className="hidden sm:flex items-center gap-5 text-xs tabular-nums text-theme-sub shrink-0">
                    <div>
                      <span className="text-2xs text-theme-dim uppercase block">Stake</span>
                      <span className="font-mono font-semibold text-theme-main">{formatBirr(bet.stake, { suffix: bet.currency })}</span>
                    </div>
                    <div>
                      <span className="text-2xs text-theme-dim uppercase block">Odds</span>
                      <span className="font-mono font-bold text-theme-primary">{bet.totalOdds.toFixed(2)}x</span>
                    </div>
                    <div className="text-right min-w-[6.5rem]">
                      <span className="text-2xs text-theme-dim uppercase block">{payoutLabel}</span>
                      <span
                        className={`font-bold ${
                          bet.status === 'WON'
                            ? 'text-theme-success'
                            : bet.status === 'LOST'
                            ? 'text-theme-dim'
                            : 'text-theme-main'
                        }`}
                      >
                        {formatBirr(payoutAmount, { suffix: bet.currency })}
                      </span>
                    </div>
                  </div>

                  {/* Right: Status Badge, Delete, and Drawer Chevron */}
                  <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                    {bet.status === 'WON' ? (
                      <Badge variant="success" size="sm">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Won</span>
                      </Badge>
                    ) : bet.status === 'LOST' ? (
                      <Badge variant="danger" size="sm">
                        <XCircle className="w-3.5 h-3.5" />
                        <span>Lost</span>
                      </Badge>
                    ) : bet.status === 'VOID' ? (
                      <Badge variant="default" size="sm">
                        <MinusCircle className="w-3.5 h-3.5" />
                        <span>Void</span>
                      </Badge>
                    ) : (
                      <Badge variant="warning" size="sm">
                        <Clock className="w-3.5 h-3.5" />
                        <span>Pending</span>
                      </Badge>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setPendingDeleteBet(bet);
                      }}
                      className="w-[1.75rem] h-[1.75rem] rounded-lg text-theme-dim hover:text-theme-danger hover:bg-theme-subtle flex items-center justify-center transition-colors cursor-pointer"
                      title="Delete bet slip"
                      aria-label="Delete bet slip"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                    <ChevronRight className="w-4 h-4 text-theme-dim group-hover:text-theme-primary transition-colors" />
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      <PlacedBetSlipDrawer
        bet={selectedBet}
        onClose={() => setSelectedBetId(null)}
        onDelete={handleDeleteBet}
        onSelectDetail={onSelectDetail}
      />

      <ConfirmModal
        isOpen={Boolean(pendingDeleteBet)}
        onClose={() => {
          if (!isDeletingPendingBet) setPendingDeleteBet(null);
        }}
        onConfirm={async () => {
          if (!pendingDeleteBet) return;
          setIsDeletingPendingBet(true);
          try {
            await handleDeleteBet(pendingDeleteBet.id);
            setPendingDeleteBet(null);
          } finally {
            setIsDeletingPendingBet(false);
          }
        }}
        title="Delete Bet Slip"
        variant="danger"
        confirmLabel="Delete Slip"
        confirmingLabel="Deleting..."
        isConfirming={isDeletingPendingBet}
        message="Permanently remove this placed bet slip from your history?"
        details={
          pendingDeleteBet ? (
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono font-semibold text-theme-main">
                Slip #{pendingDeleteBet.id.slice(-6).toUpperCase()}
              </span>
              <span className="text-theme-sub">
                {pendingDeleteBet.selections.length}{' '}
                {pendingDeleteBet.selections.length === 1 ? 'leg' : 'legs'} ·{' '}
                {formatBirr(pendingDeleteBet.stake, { suffix: pendingDeleteBet.currency })}
              </span>
            </div>
          ) : undefined
        }
      />
    </div>
  );
});
