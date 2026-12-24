import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Trophy,
  X,
} from 'lucide-react';
import {
  LeaguePerformanceRankingsResponse,
  ManualLeagueRankingOverrideTier,
  PersistedLeaguePerformanceRecord,
} from '../../core/types.js';
import { Button, ConfirmModal, Input, Modal, SegmentedTabs } from '../ui/index.js';
import { SettingsMetricStrip, SettingsSection } from './SettingsPrimitives.js';

export type LeagueRankingsFilterMode = 'BOTH' | 'WINNING' | 'LOSING' | 'ALL';

export interface LeagueCandidateOption {
  code: string;
  name: string;
  country?: string;
  won?: number;
  lost?: number;
  settledCount?: number;
  winRate?: number;
  lossRate?: number;
  currentTier?: 'TOP_WINNING' | 'MOST_LOSING' | 'NEUTRAL';
}

export interface LeagueRankingOverridePayload {
  leagueCode?: string;
  leagueName: string;
  country?: string;
  tier: ManualLeagueRankingOverrideTier | 'AUTO';
}

export interface LeagueRankingsSectionProps {
  isAdmin: boolean;
  isLoadDataActive: boolean;
  isOperating: boolean;
  rankingsData: LeaguePerformanceRankingsResponse | null;
  availableLeagues?: LeagueCandidateOption[];
  isLoading: boolean;
  isRecomputing: boolean;
  isClearingImported: boolean;
  mutatingLeagueKey: string | null;
  errorMessage: string | null;
  filterMode: LeagueRankingsFilterMode;
  setFilterMode: (mode: LeagueRankingsFilterMode) => void;
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  onRefresh: () => void;
  onRecompute: () => void;
  onClearImported: () => void;
  onSetOverride: (payload: LeagueRankingOverridePayload) => Promise<boolean> | void;
}

function matchesSearch(row: PersistedLeaguePerformanceRecord, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    row.leagueName.toLowerCase().includes(q) ||
    row.leagueCode.toLowerCase().includes(q) ||
    (row.country ? row.country.toLowerCase().includes(q) : false)
  );
}

interface RankingsTableProps {
  rows: PersistedLeaguePerformanceRecord[];
  tone: 'winning' | 'losing' | 'all';
  isAdmin: boolean;
  disabled: boolean;
  mutatingLeagueKey: string | null;
  emptyMessage: string;
  maxPreview?: number;
  onSetOverride: (payload: LeagueRankingOverridePayload) => Promise<boolean> | void;
}

const RankingsTable: React.FC<RankingsTableProps> = ({
  rows,
  tone,
  isAdmin,
  disabled,
  mutatingLeagueKey,
  emptyMessage,
  maxPreview = 20,
  onSetOverride,
}) => {
  const [expanded, setExpanded] = useState(false);

  if (rows.length === 0) {
    return (
      <div className="px-4 py-7 sm:px-5 text-center text-xs text-theme-dim">
        {emptyMessage}
      </div>
    );
  }

  const visibleRows = expanded ? rows : rows.slice(0, maxPreview);

  return (
    <>
      {/* Mobile stacked rows: prevents long league names from pushing W-L counts off-screen */}
      <div className="sm:hidden divide-y divide-[var(--border-subdued)] max-h-[26rem] overflow-y-auto">
        {visibleRows.map((row) => {
          const isLosing = row.isMostLosing && !row.isTopWinning;
          const displayRate = isLosing ? row.lossRate : row.winRate;
          const rankText = row.isTopWinning
            ? `#${row.topWinningRank ?? '—'} Win`
            : row.isMostLosing
            ? `#${row.mostLosingRank ?? '—'} Loss`
            : '—';
          const isBusyRow =
            mutatingLeagueKey === row.leagueKey || mutatingLeagueKey === row.leagueName;
          const isManualPinned =
            row.manualOverride === 'TOP_WINNING' || row.manualOverride === 'MOST_LOSING';
          const isManualRemoved = row.manualOverride === 'NEUTRAL';

          return (
            <div
              key={`m-${row.leagueKey}`}
              className="px-4 py-3 space-y-1.5 hover:bg-theme-subtle/50 transition-colors"
            >
              <div className="flex items-start justify-between gap-2.5">
                <div className="min-w-0 flex-1 flex items-baseline gap-2">
                  <span
                    className={`text-xs font-semibold shrink-0 tabular-nums ${
                      row.isTopWinning
                        ? 'text-theme-success'
                        : row.isMostLosing
                        ? 'text-theme-danger'
                        : 'text-theme-dim font-normal'
                    }`}
                  >
                    {rankText}
                  </span>
                  <span className="text-xs font-medium text-theme-main leading-snug break-words min-w-0">
                    {row.leagueName}
                  </span>
                </div>

                {isAdmin && (
                  <div className="shrink-0 flex items-center gap-1.5">
                    {tone === 'winning' || tone === 'losing' ? (
                      <button
                        type="button"
                        disabled={disabled || isBusyRow}
                        onClick={() =>
                          void onSetOverride({
                            leagueCode: row.leagueCode,
                            leagueName: row.leagueName,
                            country: row.country,
                            tier: isManualPinned ? 'AUTO' : 'NEUTRAL',
                          })
                        }
                        title={
                          isManualPinned
                            ? 'Remove manual addition and return to algorithm ranking'
                            : `Remove ${row.leagueName} from ${tone === 'winning' ? 'Top Winning' : 'Most Losing'}`
                        }
                        className="inline-flex items-center gap-1 text-xs font-medium text-theme-dim hover:text-theme-danger transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent rounded px-1.5 py-0.5"
                      >
                        <X className="w-3.5 h-3.5 shrink-0" />
                        <span>Remove</span>
                      </button>
                    ) : (
                      <div className="inline-flex items-center gap-1.5">
                        {!row.isTopWinning && (
                          <button
                            type="button"
                            disabled={disabled || isBusyRow}
                            onClick={() =>
                              void onSetOverride({
                                leagueCode: row.leagueCode,
                                leagueName: row.leagueName,
                                country: row.country,
                                tier: 'TOP_WINNING',
                              })
                            }
                            className="text-xs font-medium text-theme-success hover:underline cursor-pointer disabled:opacity-40 px-1 py-0.5"
                          >
                            + Top
                          </button>
                        )}
                        {!row.isMostLosing && (
                          <button
                            type="button"
                            disabled={disabled || isBusyRow}
                            onClick={() =>
                              void onSetOverride({
                                leagueCode: row.leagueCode,
                                leagueName: row.leagueName,
                                country: row.country,
                                tier: 'MOST_LOSING',
                              })
                            }
                            className="text-xs font-medium text-theme-danger hover:underline cursor-pointer disabled:opacity-40 px-1 py-0.5"
                          >
                            + Losing
                          </button>
                        )}
                        {row.manualOverride && (
                          <button
                            type="button"
                            disabled={disabled || isBusyRow}
                            onClick={() =>
                              void onSetOverride({
                                leagueCode: row.leagueCode,
                                leagueName: row.leagueName,
                                country: row.country,
                                tier: 'AUTO',
                              })
                            }
                            title="Reset to automatic Wilson ranking"
                            className="inline-flex items-center gap-0.5 text-xs font-medium text-theme-dim hover:text-theme-main cursor-pointer disabled:opacity-40 px-1 py-0.5"
                          >
                            <RotateCcw className="w-3 h-3 shrink-0" />
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between gap-2 text-2xs tabular-nums">
                <div className="text-theme-dim truncate min-w-0 flex-1">
                  {row.leagueCode}
                  {row.country ? ` · ${row.country}` : ''}
                  {isManualPinned && (
                    <span className="text-theme-primary font-medium"> · Manual</span>
                  )}
                  {isManualRemoved && (
                    <span className="text-theme-warning font-medium"> · Excluded</span>
                  )}
                </div>
                <div className="shrink-0 flex items-center gap-1.5 whitespace-nowrap font-medium">
                  {row.settledCount > 0 ? (
                    <>
                      <span className="text-theme-main">
                        {row.totalWon}W–{row.totalLost}L
                      </span>
                      <span className="text-theme-dim" aria-hidden="true">·</span>
                      <span
                        className={
                          row.isTopWinning
                            ? 'text-theme-success font-semibold'
                            : row.isMostLosing
                            ? 'text-theme-danger font-semibold'
                            : 'text-theme-sub font-semibold'
                        }
                      >
                        {displayRate.toFixed(1)}% {isLosing ? 'loss' : 'win'}
                      </span>
                    </>
                  ) : (
                    <span className="text-theme-dim font-normal">0W–0L</span>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Desktop / Tablet table */}
      <div className="hidden sm:block overflow-x-auto max-h-[26rem]">
        <table className="w-full text-left border-collapse text-xs tabular-nums">
          <thead className="sticky top-0 z-10 bg-theme-card border-b border-theme-subdued text-2xs font-medium text-theme-dim">
            <tr>
              <th className="px-4 sm:px-5 py-2.5 w-20">Rank</th>
              <th className="px-2 py-2.5">League</th>
              <th className="px-2 py-2.5 text-right hidden sm:table-cell">DB W–L</th>
              <th className="px-2 py-2.5 text-right hidden md:table-cell">Imported</th>
              <th className="px-2 py-2.5 text-right">Combined</th>
              <th className="px-2 py-2.5 text-right">
                {tone === 'losing' ? 'Loss %' : tone === 'winning' ? 'Win %' : 'Rate'}
              </th>
              <th className="px-2 py-2.5 text-right">Wilson LB</th>
              {isAdmin && (
                <th className="px-4 sm:px-5 py-2.5 text-right whitespace-nowrap">Action</th>
              )}
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subdued)]">
            {visibleRows.map((row) => {
              const isLosing = row.isMostLosing && !row.isTopWinning;
              const displayRate = isLosing ? row.lossRate : row.winRate;
              const displayWilson = isLosing ? row.lossWilsonScore : row.wilsonScore;
              const rankText = row.isTopWinning
                ? `#${row.topWinningRank ?? '—'} Win`
                : row.isMostLosing
                ? `#${row.mostLosingRank ?? '—'} Loss`
                : '—';
              const isBusyRow = mutatingLeagueKey === row.leagueKey || mutatingLeagueKey === row.leagueName;
              const isManualPinned =
                row.manualOverride === 'TOP_WINNING' || row.manualOverride === 'MOST_LOSING';
              const isManualRemoved = row.manualOverride === 'NEUTRAL';

              return (
                <tr
                  key={row.leagueKey}
                  className="h-10 hover:bg-theme-subtle/50 transition-colors"
                >
                  <td className="px-4 sm:px-5 py-2 whitespace-nowrap font-semibold">
                    <span
                      className={
                        row.isTopWinning
                          ? 'text-theme-success'
                          : row.isMostLosing
                          ? 'text-theme-danger'
                          : 'text-theme-dim font-normal'
                      }
                    >
                      {rankText}
                    </span>
                  </td>
                  <td className="px-2 py-2 min-w-[10rem]">
                    <div className="font-medium text-theme-main truncate max-w-[16rem]">
                      {row.leagueName}
                    </div>
                    <div className="text-2xs text-theme-dim truncate max-w-[16rem]">
                      {row.leagueCode}
                      {row.country ? ` · ${row.country}` : ''}
                      {isManualPinned && (
                        <span className="text-theme-primary font-medium"> · Manual</span>
                      )}
                      {isManualRemoved && (
                        <span className="text-theme-warning font-medium"> · Excluded</span>
                      )}
                    </div>
                  </td>
                  <td className="px-2 py-2 text-right whitespace-nowrap text-theme-sub hidden sm:table-cell">
                    {row.dbWon}–{row.dbLost}
                  </td>
                  <td className="px-2 py-2 text-right whitespace-nowrap text-theme-sub hidden md:table-cell">
                    {row.importedWon + row.importedLost > 0
                      ? `${row.importedWon}–${row.importedLost}`
                      : '—'}
                  </td>
                  <td className="px-2 py-2 text-right whitespace-nowrap font-medium text-theme-main">
                    {row.settledCount > 0 ? (
                      <>
                        {row.totalWon}–{row.totalLost}
                        <span className="text-theme-dim font-normal ml-1">({row.settledCount})</span>
                      </>
                    ) : (
                      <span className="text-theme-dim font-normal">0–0</span>
                    )}
                  </td>
                  <td className="px-2 py-2 text-right whitespace-nowrap font-semibold">
                    {row.settledCount > 0 ? (
                      <span
                        className={
                          row.isTopWinning
                            ? 'text-theme-success'
                            : row.isMostLosing
                            ? 'text-theme-danger'
                            : 'text-theme-main'
                        }
                      >
                        {displayRate.toFixed(1)}%
                        {tone === 'all' && (
                          <span className="text-2xs font-normal text-theme-dim ml-1">
                            {isLosing ? 'loss' : 'win'}
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="text-theme-dim font-normal">—</span>
                    )}
                  </td>
                  <td className="px-2 py-2 text-right whitespace-nowrap text-theme-sub">
                    {row.settledCount > 0 ? `${(displayWilson * 100).toFixed(1)}%` : '—'}
                  </td>
                  {isAdmin && (
                    <td className="px-4 sm:px-5 py-2 text-right whitespace-nowrap">
                      {tone === 'winning' || tone === 'losing' ? (
                        <button
                          type="button"
                          disabled={disabled || isBusyRow}
                          onClick={() =>
                            void onSetOverride({
                              leagueCode: row.leagueCode,
                              leagueName: row.leagueName,
                              country: row.country,
                              tier: isManualPinned ? 'AUTO' : 'NEUTRAL',
                            })
                          }
                          title={
                            isManualPinned
                              ? 'Remove manual addition and return to algorithm ranking'
                              : `Remove ${row.leagueName} from ${tone === 'winning' ? 'Top Winning' : 'Most Losing'}`
                          }
                          className="inline-flex items-center gap-1 text-xs font-medium text-theme-dim hover:text-theme-danger transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent rounded px-1.5 py-0.5"
                        >
                          <X className="w-3.5 h-3.5 shrink-0" />
                          <span className="hidden sm:inline">Remove</span>
                        </button>
                      ) : (
                        <div className="inline-flex items-center gap-1.5">
                          {!row.isTopWinning && (
                            <button
                              type="button"
                              disabled={disabled || isBusyRow}
                              onClick={() =>
                                void onSetOverride({
                                  leagueCode: row.leagueCode,
                                  leagueName: row.leagueName,
                                  country: row.country,
                                  tier: 'TOP_WINNING',
                                })
                              }
                              title={`Add ${row.leagueName} to Top Winning`}
                              className="text-xs font-medium text-theme-success hover:underline cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent rounded px-1 py-0.5"
                            >
                              + Top
                            </button>
                          )}
                          {!row.isMostLosing && (
                            <button
                              type="button"
                              disabled={disabled || isBusyRow}
                              onClick={() =>
                                void onSetOverride({
                                  leagueCode: row.leagueCode,
                                  leagueName: row.leagueName,
                                  country: row.country,
                                  tier: 'MOST_LOSING',
                                })
                              }
                              title={`Add ${row.leagueName} to Most Losing`}
                              className="text-xs font-medium text-theme-danger hover:underline cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent rounded px-1 py-0.5"
                            >
                              + Losing
                            </button>
                          )}
                          {row.manualOverride && (
                            <button
                              type="button"
                              disabled={disabled || isBusyRow}
                              onClick={() =>
                                void onSetOverride({
                                  leagueCode: row.leagueCode,
                                  leagueName: row.leagueName,
                                  country: row.country,
                                  tier: 'AUTO',
                                })
                              }
                              title="Reset to automatic Wilson ranking"
                              className="inline-flex items-center gap-0.5 text-xs font-medium text-theme-dim hover:text-theme-main cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent rounded px-1 py-0.5"
                            >
                              <RotateCcw className="w-3 h-3 shrink-0" />
                              <span className="hidden lg:inline">Auto</span>
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {rows.length > maxPreview && (
        <div className="px-4 sm:px-5 py-2 bg-theme-subtle/40 text-2xs text-theme-dim flex items-center justify-between gap-2 tabular-nums">
          <span>
            Showing {visibleRows.length} of {rows.length} leagues
          </span>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-theme-main hover:underline font-medium cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent rounded"
          >
            {expanded ? `Show top ${maxPreview}` : `Show all ${rows.length}`}
          </button>
        </div>
      )}
    </>
  );
};

export const LeagueRankingsSection: React.FC<LeagueRankingsSectionProps> = ({
  isAdmin,
  isLoadDataActive,
  isOperating,
  rankingsData,
  availableLeagues = [],
  isLoading,
  isRecomputing,
  isClearingImported,
  mutatingLeagueKey,
  errorMessage,
  filterMode,
  setFilterMode,
  searchQuery,
  setSearchQuery,
  onRefresh,
  onRecompute,
  onClearImported,
  onSetOverride,
}) => {
  const [isConfirmingClear, setIsConfirmingClear] = useState(false);
  const [addModalTier, setAddModalTier] = useState<'TOP_WINNING' | 'MOST_LOSING' | null>(null);
  const [addSearch, setAddSearch] = useState('');
  const [customLeagueName, setCustomLeagueName] = useState('');
  const [customCountry, setCustomCountry] = useState('');
  const [customCode, setCustomCode] = useState('');

  const allRankings = rankingsData?.rankings ?? [];
  const topWinningCount =
    rankingsData?.topWinningCount ?? allRankings.filter((r) => r.isTopWinning).length;
  const mostLosingCount =
    rankingsData?.mostLosingCount ?? allRankings.filter((r) => r.isMostLosing).length;
  const totalTracked = rankingsData?.totalLeagues ?? allRankings.length;
  const importedCount = rankingsData?.importedLeaguesCount ?? 0;
  const manualOverridesCount =
    rankingsData?.manualOverridesCount ??
    allRankings.filter((r) => Boolean(r.manualOverride)).length;

  const topWinningRows = useMemo(
    () =>
      allRankings
        .filter((r) => r.isTopWinning && matchesSearch(r, searchQuery))
        .sort((a, b) => (a.topWinningRank ?? 999) - (b.topWinningRank ?? 999)),
    [allRankings, searchQuery]
  );

  const mostLosingRows = useMemo(
    () =>
      allRankings
        .filter((r) => r.isMostLosing && matchesSearch(r, searchQuery))
        .sort((a, b) => (a.mostLosingRank ?? 999) - (b.mostLosingRank ?? 999)),
    [allRankings, searchQuery]
  );

  const allFilteredRows = useMemo(
    () =>
      allRankings
        .filter((r) => matchesSearch(r, searchQuery))
        .sort((a, b) => {
          if (a.isTopWinning !== b.isTopWinning) return a.isTopWinning ? -1 : 1;
          if (a.isTopWinning && b.isTopWinning) {
            return (a.topWinningRank ?? 999) - (b.topWinningRank ?? 999);
          }
          if (a.isMostLosing !== b.isMostLosing) return a.isMostLosing ? -1 : 1;
          if (a.isMostLosing && b.isMostLosing) {
            return (a.mostLosingRank ?? 999) - (b.mostLosingRank ?? 999);
          }
          return b.winRate - a.winRate;
        }),
    [allRankings, searchQuery]
  );

  const candidateOptions = useMemo<LeagueCandidateOption[]>(() => {
    if (!addModalTier) return [];
    const seen = new Set<string>();
    const list: LeagueCandidateOption[] = [];
    const q = addSearch.trim().toLowerCase();

    const addOption = (opt: LeagueCandidateOption) => {
      const key = `${opt.country || ''}::${opt.name}`.toLowerCase();
      if (!opt.name.trim() || seen.has(key)) return;
      if (opt.currentTier === addModalTier) return;
      if (
        q &&
        !opt.name.toLowerCase().includes(q) &&
        !opt.code.toLowerCase().includes(q) &&
        !(opt.country && opt.country.toLowerCase().includes(q))
      ) {
        return;
      }
      seen.add(key);
      list.push(opt);
    };

    for (const r of allRankings) {
      addOption({
        code: r.leagueCode,
        name: r.leagueName,
        country: r.country,
        won: r.totalWon,
        lost: r.totalLost,
        settledCount: r.settledCount,
        winRate: r.winRate,
        lossRate: r.lossRate,
        currentTier: r.isTopWinning ? 'TOP_WINNING' : r.isMostLosing ? 'MOST_LOSING' : 'NEUTRAL',
      });
    }
    for (const a of availableLeagues) {
      addOption(a);
    }

    return list.sort((a, b) => (b.settledCount ?? 0) - (a.settledCount ?? 0) || a.name.localeCompare(b.name));
  }, [addModalTier, addSearch, allRankings, availableLeagues]);

  const openAddModal = (tier: 'TOP_WINNING' | 'MOST_LOSING') => {
    setAddModalTier(tier);
    setAddSearch('');
    setCustomLeagueName('');
    setCustomCountry('');
    setCustomCode('');
  };

  const closeAddModal = () => {
    setAddModalTier(null);
  };

  const handleSelectCandidate = async (opt: LeagueCandidateOption) => {
    if (!addModalTier) return;
    const ok = await onSetOverride({
      leagueCode: opt.code || opt.name,
      leagueName: opt.name,
      country: opt.country,
      tier: addModalTier,
    });
    if (ok !== false) {
      closeAddModal();
    }
  };

  const handleSubmitCustomLeague = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!addModalTier) return;
    const name = customLeagueName.trim();
    if (!name) return;
    const ok = await onSetOverride({
      leagueCode: customCode.trim() || name,
      leagueName: name,
      country: customCountry.trim() || undefined,
      tier: addModalTier,
    });
    if (ok !== false) {
      closeAddModal();
    }
  };

  const hasBusyAction = isRecomputing || isClearingImported || isOperating || Boolean(mutatingLeagueKey);

  return (
    <div className="space-y-6">
      <SettingsSection
        title="Overview"
        description="Mutually exclusive tiers from the Wilson lower-bound ranking algorithm, with manual add/remove overrides preserved across recomputes."
        action={
          isLoadDataActive ? (
            <div className="flex items-center gap-2 flex-wrap">
              {isAdmin && importedCount > 0 && (
                <Button
                  id="settings-clear-imported-rankings-btn"
                  variant="ghost"
                  size="xs"
                  onClick={() => setIsConfirmingClear(true)}
                  disabled={hasBusyAction}
                >
                  <Trash2 className="w-3 h-3 shrink-0" />
                  <span>{isClearingImported ? 'Clearing...' : 'Clear Imported'}</span>
                </Button>
              )}
              <Button
                id="settings-refresh-rankings-btn"
                variant="ghost"
                size="xs"
                onClick={onRefresh}
                disabled={isLoading || hasBusyAction}
              >
                <RefreshCw className={`w-3 h-3 shrink-0 ${isLoading ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </Button>
              {isAdmin && (
                <Button
                  id="settings-recompute-rankings-btn"
                  variant="secondary"
                  size="xs"
                  onClick={onRecompute}
                  disabled={hasBusyAction}
                >
                  <RefreshCw className={`w-3 h-3 shrink-0 ${isRecomputing ? 'animate-spin' : ''}`} />
                  <span>{isRecomputing ? 'Recomputing...' : 'Recompute'}</span>
                </Button>
              )}
            </div>
          ) : undefined
        }
      >
        <SettingsMetricStrip
          columns={4}
          items={[
            {
              label: 'Top Winning',
              value: isLoadDataActive ? topWinningCount : '—',
              sublabel: 'Wilson LB tier',
              tone: 'accent',
            },
            {
              label: 'Most Losing',
              value: isLoadDataActive ? mostLosingCount : '—',
              sublabel: 'Filtered out tier',
            },
            {
              label: 'Tracked Leagues',
              value: isLoadDataActive ? totalTracked : '—',
              sublabel: importedCount > 0 ? `${importedCount} imported merged` : 'With settled outcomes',
            },
            {
              label: 'Manual Overrides',
              value: isLoadDataActive ? manualOverridesCount : '—',
              sublabel: 'Kept on recompute',
            },
          ]}
        />

        <div className="px-4 py-3 sm:px-5 flex flex-col sm:flex-row sm:items-center gap-2.5">
          <div className="flex-1 min-w-0">
            <Input
              placeholder="Search league, country, or code..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onClear={() => setSearchQuery('')}
              leftIcon={<Search className="w-3.5 h-3.5" />}
              inputSize="sm"
              surface="subtle"
              disabled={!isLoadDataActive}
            />
          </div>
          <SegmentedTabs<LeagueRankingsFilterMode>
            items={[
              { id: 'BOTH', label: 'Split View' },
              {
                id: 'WINNING',
                label: 'Top Winning',
                count: isLoadDataActive ? topWinningCount : undefined,
              },
              {
                id: 'LOSING',
                label: 'Most Losing',
                count: isLoadDataActive ? mostLosingCount : undefined,
              },
              {
                id: 'ALL',
                label: 'All Tracked',
                count: isLoadDataActive ? totalTracked : undefined,
              },
            ]}
            value={filterMode}
            onChange={setFilterMode}
            variant="subtle"
            size="xs"
            ariaLabel="League ranking view"
          />
        </div>
      </SettingsSection>

      {!isLoadDataActive ? (
        <SettingsSection
          title="Rankings Unavailable"
          description="Enable Load Data in Data & Storage to inspect or edit Top Winning and Most Losing leagues."
        >
          <div className="px-4 py-8 sm:px-5 text-center text-xs text-theme-dim">
            Data loading is currently turned off.
          </div>
        </SettingsSection>
      ) : errorMessage ? (
        <SettingsSection
          title="Unable to Load Rankings"
          description={errorMessage}
          action={
            <Button variant="secondary" size="xs" onClick={onRefresh}>
              Retry
            </Button>
          }
        >
          <div className="px-4 py-6 sm:px-5 text-xs text-theme-sub">
            Check server connectivity and retry to fetch the latest league rankings.
          </div>
        </SettingsSection>
      ) : isLoading && allRankings.length === 0 ? (
        <SettingsSection
          title="Loading League Rankings"
          description="Reading persisted Wilson lower-bound standings from the database."
        >
          <div className="divide-y divide-[var(--border-subdued)]">
            {Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="px-4 sm:px-5 h-10 flex items-center justify-between gap-4">
                <div className="h-3 w-14 rounded bg-theme-subtle animate-pulse" />
                <div className="h-3 flex-1 max-w-[14rem] rounded bg-theme-subtle animate-pulse" />
                <div className="h-3 w-16 rounded bg-theme-subtle animate-pulse" />
                <div className="h-3 w-12 rounded bg-theme-subtle animate-pulse" />
              </div>
            ))}
          </div>
        </SettingsSection>
      ) : (
        <>
          {totalTracked === 0 && (
            <SettingsSection
              title="No Ranked Leagues Yet"
              description="Settle finished predictions, recompute rankings, or add leagues manually to either list."
              action={
                isAdmin ? (
                  <div className="flex items-center gap-2 flex-wrap">
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={() => openAddModal('TOP_WINNING')}
                      disabled={hasBusyAction}
                    >
                      <Plus className="w-3 h-3 shrink-0" />
                      <span>Add League</span>
                    </Button>
                    <Button
                      variant="primary"
                      size="xs"
                      onClick={onRecompute}
                      disabled={hasBusyAction}
                    >
                      <Trophy className="w-3 h-3 shrink-0" />
                      <span>{isRecomputing ? 'Recomputing...' : 'Recompute'}</span>
                    </Button>
                  </div>
                ) : undefined
              }
            >
              <div className="px-4 py-6 sm:px-5 text-center text-xs text-theme-dim">
                No settled prediction outcomes are available for ranking yet.
              </div>
            </SettingsSection>
          )}

          {totalTracked > 0 && (filterMode === 'BOTH' || filterMode === 'WINNING') && (
            <SettingsSection
              title={`Top Winning Leagues (${topWinningRows.length})`}
              description="Highest confidence winning leagues ranked by Wilson lower bound (z = 1.28, ≥ 3 settled at ≥ 55% win rate when available)."
              action={
                isAdmin ? (
                  <Button
                    id="settings-add-top-winning-btn"
                    variant="secondary"
                    size="xs"
                    onClick={() => openAddModal('TOP_WINNING')}
                    disabled={hasBusyAction}
                  >
                    <Plus className="w-3 h-3 shrink-0" />
                    <span>Add League</span>
                  </Button>
                ) : undefined
              }
            >
              <RankingsTable
                rows={topWinningRows}
                tone="winning"
                isAdmin={isAdmin}
                disabled={hasBusyAction}
                mutatingLeagueKey={mutatingLeagueKey}
                onSetOverride={onSetOverride}
                emptyMessage={
                  searchQuery.trim()
                    ? 'No top winning leagues match your search.'
                    : 'No leagues currently qualify for the Top Winning tier.'
                }
              />
            </SettingsSection>
          )}

          {totalTracked > 0 && (filterMode === 'BOTH' || filterMode === 'LOSING') && (
            <SettingsSection
              title={`Most Losing Leagues (${mostLosingRows.length})`}
              description="Consistently losing leagues isolated by the ranking algorithm (mutually exclusive with Top Winning, ≥ 3 settled at ≥ 55% loss rate when available)."
              action={
                isAdmin ? (
                  <Button
                    id="settings-add-most-losing-btn"
                    variant="secondary"
                    size="xs"
                    onClick={() => openAddModal('MOST_LOSING')}
                    disabled={hasBusyAction}
                  >
                    <Plus className="w-3 h-3 shrink-0" />
                    <span>Add League</span>
                  </Button>
                ) : undefined
              }
            >
              <RankingsTable
                rows={mostLosingRows}
                tone="losing"
                isAdmin={isAdmin}
                disabled={hasBusyAction}
                mutatingLeagueKey={mutatingLeagueKey}
                onSetOverride={onSetOverride}
                emptyMessage={
                  searchQuery.trim()
                    ? 'No most losing leagues match your search.'
                    : 'No leagues currently fall into the Most Losing tier.'
                }
              />
            </SettingsSection>
          )}

          {totalTracked > 0 && filterMode === 'ALL' && (
            <SettingsSection
              title={`All Tracked Leagues (${allFilteredRows.length})`}
              description="Complete table combining Top Winning, Most Losing, and neutral leagues. Assign any league manually or reset it to automatic ranking."
              action={
                isAdmin ? (
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => openAddModal('TOP_WINNING')}
                    disabled={hasBusyAction}
                  >
                    <Plus className="w-3 h-3 shrink-0" />
                    <span>Add League</span>
                  </Button>
                ) : undefined
              }
            >
              <RankingsTable
                rows={allFilteredRows}
                tone="all"
                isAdmin={isAdmin}
                disabled={hasBusyAction}
                mutatingLeagueKey={mutatingLeagueKey}
                onSetOverride={onSetOverride}
                emptyMessage="No tracked leagues match your search."
                maxPreview={25}
              />
            </SettingsSection>
          )}
        </>
      )}

      <Modal
        isOpen={Boolean(addModalTier)}
        onClose={closeAddModal}
        title="Add League Manually"
        subtitle="Pick a tracked league or enter a custom league name to persist across recomputes."
        maxWidth="max-w-xl"
        mobileSheet
      >
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-theme-sub">Target List</span>
            <SegmentedTabs<'TOP_WINNING' | 'MOST_LOSING'>
              items={[
                { id: 'TOP_WINNING', label: 'Top Winning' },
                { id: 'MOST_LOSING', label: 'Most Losing' },
              ]}
              value={addModalTier || 'TOP_WINNING'}
              onChange={(t) => setAddModalTier(t)}
              variant="subtle"
              size="xs"
              ariaLabel="Select target ranking tier"
            />
          </div>

          <div className="space-y-2">
            <Input
              placeholder="Search existing or active leagues..."
              value={addSearch}
              onChange={(e) => setAddSearch(e.target.value)}
              onClear={() => setAddSearch('')}
              leftIcon={<Search className="w-3.5 h-3.5" />}
              inputSize="sm"
              surface="subtle"
            />
            <div className="max-h-52 overflow-y-auto rounded-xl border border-theme-subdued divide-y divide-[var(--border-subdued)]">
              {candidateOptions.length === 0 ? (
                <div className="px-3 py-5 text-center text-xs text-theme-dim">
                  No matching leagues found. Enter a custom league name below.
                </div>
              ) : (
                candidateOptions.slice(0, 60).map((opt) => {
                  const hasSettled = typeof opt.settledCount === 'number' && opt.settledCount > 0;
                  const isLosingPick = addModalTier === 'MOST_LOSING';
                  const rate = isLosingPick ? opt.lossRate ?? 0 : opt.winRate ?? 0;
                  return (
                    <button
                      key={`${opt.country || ''}::${opt.code}::${opt.name}`}
                      type="button"
                      disabled={hasBusyAction}
                      onClick={() => void handleSelectCandidate(opt)}
                      className="w-full px-3 py-2.5 flex items-center justify-between gap-2.5 text-left text-xs hover:bg-theme-subtle transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:bg-theme-subtle"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="font-medium text-theme-main leading-snug line-clamp-2 break-words">
                          {opt.name}
                        </div>
                        <div className="text-2xs text-theme-dim truncate mt-0.5">
                          {opt.country ? `${opt.country} · ` : ''}
                          {opt.code}
                        </div>
                      </div>

                      <div className="shrink-0 flex items-center gap-2.5 tabular-nums">
                        {hasSettled && (
                          <div className="text-right leading-tight">
                            <div className="text-xs font-semibold text-theme-main whitespace-nowrap">
                              {opt.won ?? 0}W–{opt.lost ?? 0}L
                            </div>
                            <div
                              className={`text-2xs whitespace-nowrap ${
                                isLosingPick ? 'text-theme-danger' : 'text-theme-success'
                              }`}
                            >
                              {rate.toFixed(1)}% {isLosingPick ? 'loss' : 'win'}
                            </div>
                          </div>
                        )}
                        <span
                          className={`text-xs font-semibold shrink-0 whitespace-nowrap ${
                            isLosingPick ? 'text-theme-danger' : 'text-theme-success'
                          }`}
                        >
                          + Add
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <form
            onSubmit={(e) => void handleSubmitCustomLeague(e)}
            className="pt-3 border-t border-theme-subdued space-y-2.5"
          >
            <div className="text-xs font-medium text-theme-main">Or add custom league</div>
            <Input
              placeholder="League name (required)"
              value={customLeagueName}
              onChange={(e) => setCustomLeagueName(e.target.value)}
              inputSize="sm"
              surface="subtle"
              required
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <Input
                placeholder="Country (optional)"
                value={customCountry}
                onChange={(e) => setCustomCountry(e.target.value)}
                inputSize="sm"
                surface="subtle"
              />
              <Input
                placeholder="Code (optional)"
                value={customCode}
                onChange={(e) => setCustomCode(e.target.value)}
                inputSize="sm"
                surface="subtle"
              />
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <Button variant="ghost" size="xs" type="button" onClick={closeAddModal}>
                Cancel
              </Button>
              <Button
                variant="primary"
                size="xs"
                type="submit"
                disabled={!customLeagueName.trim() || hasBusyAction}
              >
                <Plus className="w-3 h-3 shrink-0" />
                <span>
                  Add to {addModalTier === 'MOST_LOSING' ? 'Most Losing' : 'Top Winning'}
                </span>
              </Button>
            </div>
          </form>
        </div>
      </Modal>

      <ConfirmModal
        isOpen={isConfirmingClear}
        onClose={() => setIsConfirmingClear(false)}
        onConfirm={() => {
          setIsConfirmingClear(false);
          onClearImported();
        }}
        title="Clear Imported League Outcomes"
        variant="danger"
        icon={<AlertTriangle className="w-4 h-4 text-theme-danger" />}
        confirmLabel="Clear Imported"
        message="Remove imported file Win/Loss outcomes and retain only database-settled league performance rankings?"
      />
    </div>
  );
};
