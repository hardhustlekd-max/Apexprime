import React, { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { Fixture, SlipBet } from '../core/types.js';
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
  Coins,
  Trash2,
  MinusCircle,
  ChevronRight,
} from 'lucide-react';

interface BetsViewProps {
  onSelectDetail?: (fixture: Fixture) => void;
  refreshKey?: number;
  isLoadDataEnabled?: boolean;
  isLoadDataBlocked?: boolean;
}

export const BetsView: React.FC<BetsViewProps> = React.memo(({
  onSelectDetail,
  refreshKey = 0,
  isLoadDataEnabled = true,
  isLoadDataBlocked = false,
}) => {
  const initialBetsRef = useRef<SlipBet[] | null | undefined>(undefined);
  if (initialBetsRef.current === undefined) {
    initialBetsRef.current = EngineService.getCachedBetsSnapshotSync();
  }
  const initialBets = initialBetsRef.current;

  const [bets, setBets] = useState<SlipBet[]>(() => initialBets || []);
  const [isLoading, setIsLoading] = useState<boolean>(
    () => Boolean(isLoadDataEnabled && initialBets === null)
  );
  const [isLiveSyncing, setIsLiveSyncing] = useState<boolean>(false);
  const [filterStatus, setFilterStatus] = usePersistedState<'ALL' | 'PENDING' | 'WON' | 'LOST' | 'VOID'>(
    'bets.filterStatus',
    'ALL'
  );
  const [selectedBetId, setSelectedBetId] = useState<string | null>(null);
  const [pendingDeleteBet, setPendingDeleteBet] = useState<SlipBet | null>(null);
  const [isDeletingPendingBet, setIsDeletingPendingBet] = useState<boolean>(false);
  const hasLoadedOnceRef = useRef<boolean>(Boolean(initialBets !== null));
  const isFetchingRef = useRef<boolean>(false);

  const loadBets = useCallback(async (isSilent = false) => {
    if (!isLoadDataEnabled) {
      setIsLoading(false);
      setIsLiveSyncing(false);
      return;
    }
    if (isFetchingRef.current) return;
    isFetchingRef.current = true;
    try {
      const showSkeleton = !isSilent && !hasLoadedOnceRef.current;
      if (showSkeleton) setIsLoading(true);
      else setIsLiveSyncing(true);

      const list = await EngineService.getBets();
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
    } catch (err) {
      console.error('Failed to load bets:', err);
    } finally {
      isFetchingRef.current = false;
      setIsLoading(false);
      setIsLiveSyncing(false);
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

  const stats = useMemo(() => {
    let pending = 0;
    let won = 0;
    let lost = 0;
    let totalStaked = 0;
    let totalWon = 0;
    for (const b of bets) {
      totalStaked += b.stake;
      if (b.status === 'PENDING') pending++;
      else if (b.status === 'WON') {
        won++;
        totalWon += b.potentialWin;
      } else if (b.status === 'LOST') {
        lost++;
      }
    }
    return {
      total: bets.length,
      pending,
      won,
      lost,
      totalStaked,
      totalWon,
    };
  }, [bets]);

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
              <span className={`w-1.5 h-1.5 rounded-full bg-theme-success ${isLiveSyncing ? 'animate-ping' : 'animate-pulse'}`} />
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

      {/* Summary KPI Bar */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="bg-theme-card border border-theme-subdued rounded-2xl p-3.5 flex flex-col justify-between">
          <span className="text-xs font-medium text-theme-dim">Total Bets</span>
          <span className="text-xl font-bold text-theme-main tabular-nums mt-1.5">{stats.total}</span>
        </div>
        <div className="bg-theme-card border border-theme-subdued rounded-2xl p-3.5 flex flex-col justify-between">
          <span className="text-xs font-medium text-theme-dim">Pending</span>
          <span className="text-xl font-bold text-theme-warning tabular-nums mt-1.5">{stats.pending}</span>
        </div>
        <div className="bg-theme-card border border-theme-subdued rounded-2xl p-3.5 flex flex-col justify-between">
          <span className="text-xs font-medium text-theme-dim">Won</span>
          <div className="mt-1.5">
            <span className="text-xl font-bold text-theme-success tabular-nums">{stats.won}</span>
            {stats.totalWon > 0 && (
              <span className="text-xs font-medium text-theme-success/90 block truncate mt-0.5">
                {formatBirr(stats.totalWon, { short: true, trimZeroDecimals: true })}
              </span>
            )}
          </div>
        </div>
        <div className="bg-theme-card border border-theme-subdued rounded-2xl p-3.5 flex flex-col justify-between">
          <span className="text-xs font-medium text-theme-dim">Total Staked</span>
          <span className="text-xl font-bold text-theme-main tabular-nums mt-1.5 flex items-center gap-1.5">
            <Coins className="w-4 h-4 text-theme-sub shrink-0" />
            <span>{formatBirr(stats.totalStaked)}</span>
          </span>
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

      {isLoading && bets.length === 0 ? (
        <LoadingState variant="skeleton" rows={4} />
      ) : filteredBets.length === 0 ? (
        <EmptyState
          icon={<Ticket className="w-5 h-5" />}
          title="No bet slips found"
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
                          <span className="w-1.5 h-1.5 rounded-full bg-theme-live animate-pulse" />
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
                      <span className="font-bold text-theme-primary">{bet.totalOdds.toFixed(2)}x</span>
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
                      <span className="font-semibold text-theme-main">{formatBirr(bet.stake, { suffix: bet.currency })}</span>
                    </div>
                    <div>
                      <span className="text-2xs text-theme-dim uppercase block">Odds</span>
                      <span className="font-bold text-theme-primary">{bet.totalOdds.toFixed(2)}x</span>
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
