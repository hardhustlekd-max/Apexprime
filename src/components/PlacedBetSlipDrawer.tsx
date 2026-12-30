import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Fixture, SlipBet } from '../core/types.js';
import { formatMatchDateTime } from '../core/dateUtils.js';
import { formatBirr } from '../core/formatters.js';
import { Badge, Button, ConfirmModal, TeamName } from './ui/index.js';
import { BACK_LAYER_PRIORITY, useBackNavigationLayer } from '../core/mobileBackNavigation.js';
import {
  ArrowLeft,
  CheckCircle2,
  XCircle,
  Clock,
  MinusCircle,
  Trash2,
  ChevronRight,
  Ticket,
} from 'lucide-react';

export interface PlacedBetSlipDrawerProps {
  bet: SlipBet | null;
  onClose: () => void;
  onDelete: (id: string) => void | Promise<void>;
  onSelectDetail?: (fixture: Fixture) => void;
}

type LegStatusFilter = 'ALL' | 'PENDING' | 'WON' | 'LOST' | 'VOID';

const renderSlipStatusBadge = (status: SlipBet['status'], size: 'xs' | 'sm' = 'sm') => {
  if (status === 'WON') {
    return (
      <Badge variant="success" size={size}>
        <CheckCircle2 className="w-3.5 h-3.5" />
        <span>Won</span>
      </Badge>
    );
  }
  if (status === 'LOST') {
    return (
      <Badge variant="danger" size={size}>
        <XCircle className="w-3.5 h-3.5" />
        <span>Lost</span>
      </Badge>
    );
  }
  if (status === 'VOID') {
    return (
      <Badge variant="default" size={size}>
        <MinusCircle className="w-3.5 h-3.5" />
        <span>Void</span>
      </Badge>
    );
  }
  return (
    <Badge variant="warning" size={size}>
      <Clock className="w-3.5 h-3.5" />
      <span>Pending</span>
    </Badge>
  );
};

const formatSlipDate = (value: string): string => {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
};

export const PlacedBetSlipDrawer: React.FC<PlacedBetSlipDrawerProps> = React.memo(({
  bet,
  onClose,
  onDelete,
  onSelectDetail,
}) => {
  const [legFilter, setLegFilter] = useState<LegStatusFilter>('ALL');
  const [isDeleting, setIsDeleting] = useState(false);
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const betId = bet?.id ?? null;

  useBackNavigationLayer({
    isOpen: Boolean(betId),
    priority: BACK_LAYER_PRIORITY.DRAWER_BASE,
    onBack: onClose,
  });

  // Reset leg filter whenever a different bet slip is opened
  useEffect(() => {
    setLegFilter('ALL');
    setIsDeleting(false);
    setIsConfirmingDelete(false);
  }, [betId]);

  // Lock root scroll and handle Escape without interfering with a higher-priority MatchDetailDrawer
  useEffect(() => {
    if (!betId) return;

    const prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';

    const focusTimer = window.setTimeout(() => {
      drawerRef.current?.focus({ preventScroll: true });
    }, 0);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // If a modal dialog (e.g. MatchDetailDrawer) is stacked above this drawer, let it handle Escape first.
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      e.preventDefault();
      onClose();
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.documentElement.style.overflow = prevOverflow;
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [betId, onClose]);

  const legStats = useMemo(() => {
    if (!bet) {
      return {
        total: 0,
        settled: 0,
        live: 0,
        won: 0,
        lost: 0,
        voidCount: 0,
        pending: 0,
        distinctStatuses: 0,
      };
    }

    let settled = 0;
    let live = 0;
    let won = 0;
    let lost = 0;
    let voidCount = 0;
    let pending = 0;

    for (const sel of bet.selections) {
      const st = sel.status || 'PENDING';
      if (st === 'WON') won++;
      else if (st === 'LOST') lost++;
      else if (st === 'VOID') voidCount++;
      else pending++;

      const isFinished =
        sel.matchStatus === 'FINISHED' ||
        sel.matchStatus === 'CANCELLED' ||
        st !== 'PENDING';
      if (isFinished) settled++;
      else if (sel.matchStatus === 'LIVE') live++;
    }

    const distinctStatuses = [won, lost, voidCount, pending].filter((n) => n > 0).length;

    return {
      total: bet.selections.length,
      settled,
      live,
      won,
      lost,
      voidCount,
      pending,
      distinctStatuses,
    };
  }, [bet]);

  const filteredSelections = useMemo(() => {
    if (!bet) return [];
    return bet.selections
      .map((sel, index) => ({ sel, index }))
      .filter(({ sel }) => {
        if (legFilter === 'ALL') return true;
        return (sel.status || 'PENDING') === legFilter;
      });
  }, [bet, legFilter]);

  if (!bet) return null;

  const slipCode = bet.id.slice(-6).toUpperCase();
  const placedDate = formatSlipDate(bet.placedAt);
  const evaluatedDate = bet.evaluatedAt ? formatSlipDate(bet.evaluatedAt) : null;

  const payoutInfo = (() => {
    if (bet.status === 'WON') {
      return {
        label: 'Payout',
        footerLabel: 'Actual Payout',
        amount: formatBirr(bet.potentialWin, { suffix: bet.currency }),
        valueClass: 'text-theme-success',
      };
    }
    if (bet.status === 'VOID') {
      return {
        label: 'Refunded',
        footerLabel: 'Refunded Stake',
        amount: formatBirr(bet.stake, { suffix: bet.currency }),
        valueClass: 'text-theme-main',
      };
    }
    if (bet.status === 'LOST') {
      return {
        label: 'Return',
        footerLabel: 'Actual Return',
        amount: formatBirr(0, { suffix: bet.currency }),
        valueClass: 'text-theme-dim',
      };
    }
    return {
      label: 'Potential Win',
      footerLabel: 'Potential Payout',
      amount: formatBirr(bet.potentialWin, { suffix: bet.currency }),
      valueClass: 'text-theme-main',
    };
  })();

  const progressParts: string[] = [];
  if (legStats.won > 0) progressParts.push(`${legStats.won}W`);
  if (legStats.lost > 0) progressParts.push(`${legStats.lost}L`);
  if (legStats.voidCount > 0) progressParts.push(`${legStats.voidCount}V`);
  if (legStats.live > 0) progressParts.push(`${legStats.live} Live`);
  else if (legStats.pending > 0 && (legStats.won > 0 || legStats.lost > 0 || legStats.voidCount > 0)) {
    progressParts.push(`${legStats.pending}P`);
  }

  const allFilterOptions: Array<{ key: LegStatusFilter; label: string; count: number }> = [
    { key: 'ALL', label: 'All', count: legStats.total },
    { key: 'PENDING', label: 'Pending', count: legStats.pending },
    { key: 'WON', label: 'Won', count: legStats.won },
    { key: 'LOST', label: 'Lost', count: legStats.lost },
    { key: 'VOID', label: 'Void', count: legStats.voidCount },
  ];
  const filterOptions = allFilterOptions.filter((opt) => opt.key === 'ALL' || opt.count > 0);

  const handleDelete = async () => {
    if (isDeleting) return;
    setIsDeleting(true);
    try {
      await onDelete(bet.id);
      setIsConfirmingDelete(false);
    } finally {
      setIsDeleting(false);
    }
  };

  const drawerNode = (
    <div
      ref={drawerRef}
      tabIndex={-1}
      role="region"
      data-betslip-drawer="true"
      aria-label={`Bet slip #${slipCode} details`}
      className="fixed inset-0 z-[80] bg-theme-bg text-theme-main flex flex-col overflow-hidden font-sans panel-fade-enter outline-none"
    >
      <div aria-hidden="true" className="ambient-backdrop" />

      {/* Sticky Full-Screen Page Header */}
      <header className="relative z-10 bg-theme-glass border-b border-theme-subdued shrink-0 pt-[env(safe-area-inset-top)]">
        <div className="max-w-3xl mx-auto w-full px-4 sm:px-6 min-h-[3.5rem] py-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={onClose}
              className="w-9 h-9 -ml-1.5 rounded-xl hover:bg-theme-subtle text-theme-main transition-colors cursor-pointer flex items-center justify-center shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
              aria-label="Back to My Bet Slips"
              title="Back to My Bet Slips"
            >
              <ArrowLeft className="w-4 h-4 stroke-[2.25]" />
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-2 min-w-0">
                <Ticket className="w-4 h-4 text-theme-primary shrink-0 hidden sm:block" />
                <h1 className="text-base sm:text-lg font-bold text-theme-main font-mono tracking-[-0.015em] truncate">
                  Slip #{slipCode}
                </h1>
                {legStats.live > 0 && (
                  <span className="inline-flex items-center gap-1 text-2xs font-bold px-1.5 py-0.5 rounded-md bg-rose-500/12 text-theme-danger shrink-0">
                    <span className="live-dot w-1.5 h-1.5 rounded-full bg-theme-live animate-pulse" />
                    <span>{legStats.live} Live</span>
                  </span>
                )}
              </div>
              <p className="text-xs text-theme-dim truncate">
                {legStats.total} {legStats.total === 1 ? 'match' : 'matches'} · {placedDate}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {renderSlipStatusBadge(bet.status, 'sm')}
            <button
              type="button"
              onClick={() => setIsConfirmingDelete(true)}
              disabled={isDeleting}
              className="w-8 h-8 rounded-lg text-theme-dim hover:text-theme-danger hover:bg-theme-subtle flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50"
              title="Delete bet slip"
              aria-label="Delete bet slip"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      {/* Scrollable Content Body */}
      <main className="relative z-10 flex-1 overflow-y-auto overscroll-contain">
        <div className="max-w-3xl mx-auto w-full px-4 sm:px-6 py-4 space-y-4">
          {/* 4-Tile Financial Summary Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="bg-theme-card border border-theme-subdued rounded-2xl p-3.5 flex flex-col justify-start">
              <span className="text-xs font-medium text-theme-dim">Stake</span>
              <span className="font-mono text-lg font-bold text-theme-main tabular-nums mt-1.5 leading-tight">
                {formatBirr(bet.stake, { suffix: bet.currency })}
              </span>
            </div>

            <div className="bg-theme-card border border-theme-subdued rounded-2xl p-3.5 flex flex-col justify-start">
              <span className="text-xs font-medium text-theme-dim">Total Odds</span>
              <span className="font-mono text-lg font-bold text-theme-primary tabular-nums mt-1.5 leading-tight">
                {bet.totalOdds.toFixed(2)}x
              </span>
            </div>

            <div className="bg-theme-card border border-theme-subdued rounded-2xl p-3.5 flex flex-col justify-start">
              <span className="text-xs font-medium text-theme-dim">{payoutInfo.label}</span>
              <span className={`font-mono text-lg font-bold tabular-nums mt-1.5 leading-tight ${payoutInfo.valueClass}`}>
                {payoutInfo.amount}
              </span>
            </div>

            <div className="bg-theme-card border border-theme-subdued rounded-2xl p-3.5 flex flex-col justify-start">
              <span className="text-xs font-medium text-theme-dim">Progress</span>
              <div className="mt-1.5">
                <span className="text-lg font-bold text-theme-main tabular-nums leading-tight">
                  {legStats.settled}/{legStats.total}
                </span>
                <span className="text-xs text-theme-dim block mt-0.5 truncate tabular-nums">
                  {progressParts.length > 0
                    ? progressParts.join(' · ')
                    : evaluatedDate
                    ? 'Settled'
                    : 'Awaiting kickoff'}
                </span>
              </div>
            </div>
          </div>

          {/* Leg Status Filter (only when multiple distinct leg outcomes exist) */}
          {legStats.total > 1 && legStats.distinctStatuses >= 2 && (
            <div className="flex items-center gap-1 p-[0.1875rem] bg-theme-subtle border border-theme-subdued rounded-xl w-fit max-w-full overflow-x-auto">
              {filterOptions.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => setLegFilter(opt.key)}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0 tabular-nums ${
                    legFilter === opt.key
                      ? 'bg-theme-primary text-theme-primary-text'
                      : 'text-theme-sub hover:text-theme-main'
                  }`}
                >
                  {opt.label} ({opt.count})
                </button>
              ))}
            </div>
          )}

          {/* Selections Ledger */}
          <section
            aria-label="Bet slip selections"
            className="rounded-2xl bg-theme-card border border-theme-subdued overflow-hidden"
          >
            <div className="px-4 py-2.5 bg-theme-card-elevated border-b border-theme-subdued flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-theme-main">
                Selections{' '}
                <span className="text-theme-dim font-medium tabular-nums">
                  {legFilter === 'ALL'
                    ? `(${legStats.total})`
                    : `(${filteredSelections.length} of ${legStats.total})`}
                </span>
              </span>
              {onSelectDetail && (
                <span className="text-2xs text-theme-dim">
                  Tap a match for details
                </span>
              )}
            </div>

            <div className="divide-y divide-[var(--border-subdued)]">
              {filteredSelections.map(({ sel, index }) => {
                const legStatus = sel.status || 'PENDING';
                const hasScore = Boolean(
                  sel.score &&
                    typeof sel.score.home === 'number' &&
                    typeof sel.score.away === 'number'
                );
                const isMatchFinished =
                  sel.matchStatus === 'FINISHED' ||
                  sel.matchStatus === 'CANCELLED' ||
                  legStatus === 'WON' ||
                  legStatus === 'LOST' ||
                  legStatus === 'VOID';
                const isMatchLive = !isMatchFinished && sel.matchStatus === 'LIVE';
                const { dateStr, timeStr } = formatMatchDateTime(
                  sel.matchDate,
                  sel.kickOffTime,
                  sel.timestamp
                );

                const handleOpenMatchDetail = () => {
                  if (!onSelectDetail) return;
                  onSelectDetail({
                    id: sel.fixtureId,
                    providerId: 'FLASHSCORE',
                    league: sel.leagueName || '',
                    leagueName: sel.leagueName || 'Competition',
                    homeTeam: sel.homeTeam,
                    awayTeam: sel.awayTeam,
                    matchDate: sel.matchDate || '',
                    kickOffTime: sel.kickOffTime || 'TBD',
                    timestamp: sel.timestamp,
                    status: sel.matchStatus || 'SCHEDULED',
                    minute: sel.minute,
                    score: sel.score,
                  });
                };

                return (
                  <div
                    key={`${sel.fixtureId}_${index}`}
                    role={onSelectDetail ? 'button' : undefined}
                    tabIndex={onSelectDetail ? 0 : undefined}
                    onClick={onSelectDetail ? handleOpenMatchDetail : undefined}
                    onKeyDown={
                      onSelectDetail
                        ? (e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              handleOpenMatchDetail();
                            }
                          }
                        : undefined
                    }
                    title={onSelectDetail ? `View match details for ${sel.homeTeam} vs ${sel.awayTeam}` : undefined}
                    className={`px-4 py-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 sm:gap-3 text-sm tabular-nums transition-colors ${
                      onSelectDetail
                        ? 'cursor-pointer group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent'
                        : ''
                    } ${
                      legStatus === 'WON'
                        ? 'bg-emerald-500/[0.04] hover:bg-emerald-500/[0.08]'
                        : legStatus === 'LOST'
                        ? 'bg-rose-500/[0.04] hover:bg-rose-500/[0.08]'
                        : 'bg-theme-card hover:bg-theme-subtle'
                    }`}
                  >
                    <div className="flex items-start gap-3 min-w-0 flex-1">
                      <span className="w-6 h-6 mt-0.5 rounded-lg bg-theme-subtle text-theme-sub text-xs font-semibold flex items-center justify-center shrink-0 tabular-nums">
                        {index + 1}
                      </span>

                      <div className="min-w-0 flex-1">
                        <div className="text-xs text-theme-sub font-medium flex flex-col sm:flex-row sm:items-center gap-0.5 sm:gap-1.5">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="truncate">{sel.leagueName}</span>
                            <span aria-hidden="true" className="text-theme-dim hidden sm:inline">·</span>
                            <span className="sm:hidden shrink-0 inline-flex items-center gap-1">
                              {isMatchLive && (
                                <span className="inline-flex items-center gap-1 text-2xs font-bold text-theme-danger whitespace-nowrap">
                                  <span className="live-dot w-1.5 h-1.5 rounded-full bg-theme-live animate-pulse" />
                                  <span>{sel.minute ? `${sel.minute}'` : 'LIVE'}</span>
                                </span>
                              )}
                              {!isMatchLive && sel.matchStatus === 'FINISHED' && (
                                <span className="text-2xs font-semibold text-theme-dim uppercase whitespace-nowrap">FT</span>
                              )}
                              {!isMatchLive && sel.matchStatus === 'CANCELLED' && (
                                <span className="text-2xs font-semibold text-theme-warning uppercase whitespace-nowrap">Cancelled</span>
                              )}
                              {!isMatchLive && sel.matchStatus === 'POSTPONED' && (
                                <span className="text-2xs font-semibold text-theme-warning uppercase whitespace-nowrap">Postponed</span>
                              )}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <span className="text-theme-dim whitespace-nowrap">{dateStr} {timeStr}</span>
                            <span className="hidden sm:inline-flex items-center gap-1">
                              {isMatchLive && (
                                <span className="inline-flex items-center gap-1 text-2xs font-bold text-theme-danger whitespace-nowrap">
                                  <span className="live-dot w-1.5 h-1.5 rounded-full bg-theme-live animate-pulse" />
                                  <span>{sel.minute ? `${sel.minute}'` : 'LIVE'}</span>
                                </span>
                              )}
                              {!isMatchLive && sel.matchStatus === 'FINISHED' && (
                                <span className="text-2xs font-semibold text-theme-dim uppercase whitespace-nowrap">FT</span>
                              )}
                              {!isMatchLive && sel.matchStatus === 'CANCELLED' && (
                                <span className="text-2xs font-semibold text-theme-warning uppercase whitespace-nowrap">Cancelled</span>
                              )}
                              {!isMatchLive && sel.matchStatus === 'POSTPONED' && (
                                <span className="text-2xs font-semibold text-theme-warning uppercase whitespace-nowrap">Postponed</span>
                              )}
                            </span>
                          </div>
                        </div>

                        <div
                          className={`font-semibold text-theme-main text-sm sm:text-[0.9375rem] tracking-[-0.01em] mt-1 leading-snug ${
                            onSelectDetail ? 'group-hover:text-theme-primary transition-colors' : ''
                          }`}
                        >
                          <TeamName
                            name={sel.homeTeam}
                            leagueName={sel.leagueName}
                            fixtureId={sel.fixtureId}
                            disabled
                          />{' '}
                          <span className="text-theme-sub font-normal">vs</span>{' '}
                          <TeamName
                            name={sel.awayTeam}
                            leagueName={sel.leagueName}
                            fixtureId={sel.fixtureId}
                            disabled
                          />
                        </div>

                        <div className="text-xs text-theme-primary font-medium mt-1">
                          Pick: {sel.marketName}
                        </div>
                      </div>
                    </div>

                    <div className="pl-9 sm:pl-0 shrink-0 flex items-center justify-between sm:justify-end gap-2.5 sm:gap-3 pt-1 sm:pt-0 border-t border-[var(--border-subdued)]/60 sm:border-t-0">
                      <div className="flex items-center gap-2 sm:block sm:text-right">
                        <span className="font-mono font-bold text-sm sm:text-base text-theme-main leading-tight sm:block">
                          {sel.odds.toFixed(2)}
                        </span>
                        {hasScore ? (
                          <span
                            className={`text-xs font-semibold tabular-nums sm:block sm:mt-0.5 whitespace-nowrap ${
                              legStatus === 'WON'
                                ? 'text-theme-success'
                                : legStatus === 'LOST'
                                ? 'text-theme-danger'
                                : isMatchLive
                                ? 'text-theme-danger font-bold'
                                : 'text-theme-sub'
                            }`}
                          >
                            {isMatchFinished
                              ? 'FT'
                              : sel.minute
                              ? `Live ${sel.minute}'`
                              : isMatchLive
                              ? 'Live'
                              : 'Score'}{' '}
                            {sel.score!.home} - {sel.score!.away}
                          </span>
                        ) : isMatchLive ? (
                          <span className="text-2xs font-bold text-theme-danger uppercase sm:block sm:mt-0.5 whitespace-nowrap">
                            {sel.minute ? `Live ${sel.minute}'` : 'Live'}
                          </span>
                        ) : (
                          <span className="text-2xs text-theme-dim uppercase sm:block sm:mt-0.5 whitespace-nowrap">
                            {isMatchFinished ? 'FT' : timeStr}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5">
                        {legStatus === 'WON' ? (
                          <Badge variant="success" size="xs">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>Won</span>
                          </Badge>
                        ) : legStatus === 'LOST' ? (
                          <Badge variant="danger" size="xs">
                            <XCircle className="w-3.5 h-3.5" />
                            <span>Lost</span>
                          </Badge>
                        ) : legStatus === 'VOID' ? (
                          <Badge variant="default" size="xs">
                            <MinusCircle className="w-3.5 h-3.5" />
                            <span>Void</span>
                          </Badge>
                        ) : (
                          <Badge variant="warning" size="xs">
                            <Clock className="w-3.5 h-3.5" />
                            <span>{isMatchLive ? 'In-Play' : 'Pending'}</span>
                          </Badge>
                        )}
                        {onSelectDetail && (
                          <ChevronRight className="w-4 h-4 text-theme-dim group-hover:text-theme-primary transition-colors" />
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {evaluatedDate && (
            <p className="text-xs text-theme-dim text-center tabular-nums pb-2">
              Evaluated {evaluatedDate}
            </p>
          )}
        </div>
      </main>

      {/* Sticky Bottom Summary Footer */}
      <footer className="relative z-10 bg-theme-card border-t border-theme-subdued shrink-0 pt-3 pb-[calc(env(safe-area-inset-bottom)+0.75rem)]">
        <div className="max-w-3xl mx-auto w-full px-4 sm:px-6 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-4 sm:gap-6 tabular-nums text-xs sm:text-sm">
            <div>
              <span className="text-2xs text-theme-dim uppercase block font-medium">Stake</span>
              <span className="font-mono font-bold text-theme-main">
                {formatBirr(bet.stake, { suffix: bet.currency })}
              </span>
            </div>
            <div>
              <span className="text-2xs text-theme-dim uppercase block font-medium">Total Odds</span>
              <span className="font-mono font-bold text-theme-primary">{bet.totalOdds.toFixed(2)}x</span>
            </div>
            <div>
              <span className="text-2xs text-theme-dim uppercase block font-medium">
                {payoutInfo.footerLabel}
              </span>
              <span className={`font-mono font-bold ${payoutInfo.valueClass}`}>{payoutInfo.amount}</span>
            </div>
          </div>

          <Button variant="secondary" size="sm" onClick={onClose}>
            <span>Close</span>
          </Button>
        </div>
      </footer>

      <ConfirmModal
        isOpen={isConfirmingDelete}
        onClose={() => {
          if (!isDeleting) setIsConfirmingDelete(false);
        }}
        onConfirm={handleDelete}
        title="Delete Bet Slip"
        variant="danger"
        confirmLabel="Delete Slip"
        confirmingLabel="Deleting..."
        isConfirming={isDeleting}
        zIndexClass="z-[95]"
        message="Permanently remove this placed bet slip from your history?"
        details={
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono font-semibold text-theme-main">Slip #{slipCode}</span>
            <span className="text-theme-sub">
              {legStats.total} {legStats.total === 1 ? 'leg' : 'legs'} ·{' '}
              {formatBirr(bet.stake, { suffix: bet.currency })}
            </span>
          </div>
        }
      />
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(drawerNode, document.body);
  }
  return drawerNode;
});
