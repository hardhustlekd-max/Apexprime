import React, { useState, useEffect, useCallback, useMemo, useDeferredValue, useRef } from 'react';
import { Trophy, Search } from 'lucide-react';
import { LeagueStandingGroup, LeagueStandingTable, StandingsCatalogItem } from '../core/types.js';
import { teamMatchScore } from '../core/feedParser.js';
import { EngineService } from '../services/engineService.js';
import { ClientCache } from '../core/clientCache.js';
import { useCachedQuery } from '../core/useCachedQuery.js';
import { DataFreshnessBadge } from './DataFreshness.js';
import { usePersistedState } from '../core/workspacePersistence.js';
import {
  isLeagueFavorited,
  toggleFavoriteLeague,
  useFavoriteLeagues,
} from '../core/favoriteLeagues.js';
import {
  Button,
  Card,
  EmptyState,
  FavoriteStarButton,
  Input,
  LoadingState,
  SectionHeader,
  SegmentedTabs,
  Select,
  TeamAvatar,
  TeamName,
} from './ui/index.js';

interface LeagueStandingsProps {
  initialLeague?: string;
  selectedLeague?: string;
  onSelectLeague?: (league: string) => void;
  leagueContext?: { leagueUrl?: string; leagueName?: string };
  preloadedStandings?: LeagueStandingTable | null;
  isLoadingPreloaded?: boolean;
  highlightTeams?: { homeTeam?: string; awayTeam?: string };
  compact?: boolean;
  onTriggerFullSync?: () => void;
  refreshKey?: number;
  isLoadDataEnabled?: boolean;
  isLoadDataBlocked?: boolean;
}

type AvailabilityFilter = 'SYNCED' | 'FAVORITES' | 'ALL';

const EMPTY_GROUPS: LeagueStandingGroup[] = [];

export const LeagueStandings: React.FC<LeagueStandingsProps> = React.memo(({
  initialLeague = 'england_premier_league',
  selectedLeague: externalSelectedLeague,
  onSelectLeague: externalOnSelectLeague,
  leagueContext,
  preloadedStandings,
  isLoadingPreloaded = false,
  highlightTeams,
  compact = false,
  onTriggerFullSync,
  refreshKey = 0,
  isLoadDataEnabled = true,
  isLoadDataBlocked = false,
}) => {
  const favorites = useFavoriteLeagues();
  const [internalLeague, setInternalLeague] = useState<string>(
    initialLeague &&
      initialLeague !== 'ALL' &&
      initialLeague !== 'FAVORITES' &&
      initialLeague !== 'TOP_WINNING' &&
      initialLeague !== 'EXCLUDE_LOSING'
      ? initialLeague
      : 'england_premier_league'
  );

  useEffect(() => {
    if (
      initialLeague &&
      initialLeague !== 'ALL' &&
      initialLeague !== 'FAVORITES' &&
      initialLeague !== 'TOP_WINNING' &&
      initialLeague !== 'EXCLUDE_LOSING'
    ) {
      setInternalLeague(initialLeague);
    }
  }, [initialLeague]);

  const currentLeague =
    externalSelectedLeague &&
    externalSelectedLeague !== 'ALL' &&
    externalSelectedLeague !== 'FAVORITES' &&
    externalSelectedLeague !== 'TOP_WINNING' &&
    externalSelectedLeague !== 'EXCLUDE_LOSING'
      ? externalSelectedLeague
      : internalLeague;

  const handleLeagueChange = (code: string) => {
    setInternalLeague(code);
    if (externalOnSelectLeague) {
      externalOnSelectLeague(code);
    }
  };

  // Catalog state (only loaded in full-page mode)
  const initialCatalogSnapshot = useMemo(
    () => (compact ? null : EngineService.getCachedStandingsCatalogSnapshotSync()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  const [catalog, setCatalog] = useState<StandingsCatalogItem[]>(
    () => initialCatalogSnapshot?.leagues || []
  );
  const catalogLengthRef = useRef<number>(catalog.length);
  catalogLengthRef.current = catalog.length;
  const [syncedCount, setSyncedCount] = useState<number>(
    () => initialCatalogSnapshot?.syncedCount || 0
  );
  const [isLoadingCatalog, setIsLoadingCatalog] = useState<boolean>(
    () => !compact && isLoadDataEnabled && !(initialCatalogSnapshot?.leagues?.length)
  );
  const [searchQuery, setSearchQuery] = usePersistedState<string>('standings.searchQuery', '');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [selectedCountry, setSelectedCountry] = usePersistedState<string>('standings.selectedCountry', 'ALL');
  const [standingsTab, setStandingsTab] = usePersistedState<'TABLE' | 'LEAGUES'>(
    'standings.viewTab',
    'TABLE'
  );
  const [availabilityFilter, setAvailabilityFilter] = usePersistedState<AvailabilityFilter>(
    'standings.availabilityFilter',
    'SYNCED'
  );

  // Active table state hydrated synchronously when cached
  const initialStandingsSnap = useMemo(
    () =>
      preloadedStandings !== undefined
        ? null
        : EngineService.getCachedLeagueStandingsSnapshotSync(currentLeague, {
            leagueUrl: leagueContext?.leagueUrl,
            leagueName: leagueContext?.leagueName,
            homeTeam: highlightTeams?.homeTeam,
            awayTeam: highlightTeams?.awayTeam,
          }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  const [fetchedStandingsData, setFetchedStandingsData] = useState<LeagueStandingTable | null>(
    () => initialStandingsSnap
  );
  const fetchedStandingsRef = useRef<LeagueStandingTable | null>(fetchedStandingsData);
  fetchedStandingsRef.current = fetchedStandingsData;
  const [isFetchingStandings, setIsFetchingStandings] = useState<boolean>(
    () => preloadedStandings === undefined && isLoadDataEnabled && !initialStandingsSnap
  );
  const [standingsUpdatedAt, setStandingsUpdatedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const standingsAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      standingsAbortRef.current?.abort();
    };
  }, []);

  const usingPreloaded = preloadedStandings !== undefined;
  const standingsData = usingPreloaded ? preloadedStandings : fetchedStandingsData;
  const isLoading = usingPreloaded ? isLoadingPreloaded : isFetchingStandings;

  // Phase 2 (§2.1): standings catalog through the shared data layer —
  // fresh (<15 min) => no request at all; stale => paint cached, revalidate
  // in background; spinner only when there is nothing to show.
  const catalogQuery = useCachedQuery<{ syncedCount: number; leagues: StandingsCatalogItem[] }>(
    compact ? null : 'standings-catalog',
    'standings',
    () => EngineService.getStandingsCatalog(),
    {
      enabled: !compact && isLoadDataEnabled && !isLoadDataBlocked,
      getEntry: () => ClientCache.getCachedStandingsCatalogSync(),
    }
  );

  useEffect(() => {
    if (!catalogQuery.data) return;
    if (catalogQuery.data.leagues.length > 0 || catalogLengthRef.current === 0) {
      setCatalog(catalogQuery.data.leagues);
      setSyncedCount(catalogQuery.data.syncedCount);
    }
    if (catalogQuery.data.syncedCount === 0 && catalogQuery.data.leagues.length > 0) {
      setAvailabilityFilter('ALL');
    }
  }, [catalogQuery.data]);

  useEffect(() => {
    if (!compact && isLoadDataEnabled) {
      setIsLoadingCatalog(catalogQuery.isLoading && catalogLengthRef.current === 0);
    }
  }, [catalogQuery.isLoading, compact, isLoadDataEnabled]);

  const fetchStandings = useCallback(async (leagueCode: string, forceRefresh = false) => {
    if (isLoadDataBlocked) {
      if (isMountedRef.current) {
        setFetchedStandingsData(null);
        setIsFetchingStandings(false);
        setError(null);
      }
      return;
    }
    if (!isLoadDataEnabled) {
      if (isMountedRef.current) {
        setIsFetchingStandings(false);
      }
      return;
    }
    standingsAbortRef.current?.abort();
    const controller = new AbortController();
    standingsAbortRef.current = controller;

    const cleanCode = (leagueCode || 'england_premier_league').trim();
    const queryContext = {
      leagueUrl: leagueContext?.leagueUrl,
      leagueName: leagueContext?.leagueName,
      homeTeam: highlightTeams?.homeTeam,
      awayTeam: highlightTeams?.awayTeam,
    };
    const cachedSnap = !forceRefresh
      ? EngineService.getCachedLeagueStandingsSnapshotSync(cleanCode, queryContext)
      : null;
    const hasRows = (tbl: LeagueStandingTable | null | undefined): tbl is LeagueStandingTable =>
      Boolean(
        tbl &&
          ((Array.isArray(tbl.table) && tbl.table.length > 0) ||
            (Array.isArray(tbl.groups) && tbl.groups.length > 0))
      );

    if (hasRows(cachedSnap)) {
      if (isMountedRef.current) {
        setStandingsUpdatedAt(
          EngineService.getCachedLeagueStandingsEntryUpdatedAtSync(cleanCode, queryContext)
        );
        setFetchedStandingsData(cachedSnap);
        setError(null);
        setIsFetchingStandings(false);
      }
    } else if (!fetchedStandingsRef.current && isMountedRef.current) {
      setIsFetchingStandings(true);
    }
    try {
      const data = await EngineService.getLeagueStandings(cleanCode, {
        ...queryContext,
        forceRefresh,
        signal: controller.signal,
      });
      if (controller.signal.aborted || !isMountedRef.current) return;
      if (hasRows(data)) {
        setStandingsUpdatedAt(Date.now());
        setFetchedStandingsData(data);
        setError(null);
        return;
      }

      if (!fetchedStandingsRef.current) {
        setError('No standings data found');
        setFetchedStandingsData(data);
      }
    } catch {
      if (!controller.signal.aborted && isMountedRef.current && !fetchedStandingsRef.current) {
        setError('No standings data found');
        setFetchedStandingsData(null);
      }
    } finally {
      if (standingsAbortRef.current === controller) {
        standingsAbortRef.current = null;
      }
      if (isMountedRef.current && !controller.signal.aborted) {
        setIsFetchingStandings(false);
      }
    }
  }, [
    isLoadDataEnabled,
    isLoadDataBlocked,
    leagueContext?.leagueUrl,
    leagueContext?.leagueName,
    highlightTeams?.homeTeam,
    highlightTeams?.awayTeam,
  ]);

  const prevCatalogRefreshKeyRef = useRef<number>(refreshKey);
  const prevStandingsRefreshKeyRef = useRef<number>(refreshKey);

  // Catalog refreshes are driven by the data layer now (refreshKey bumps
  // only re-run the hook when the key changes; fresh entries make no request).
  useEffect(() => {
    prevCatalogRefreshKeyRef.current = refreshKey;
    if (refreshKey > 0) catalogQuery.refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  useEffect(() => {
    if (externalSelectedLeague === 'FAVORITES' && favorites.length > 0) {
      if (!compact) {
        setAvailabilityFilter('FAVORITES');
      }
      if (!favorites.some((f) => f.code.toLowerCase() === internalLeague.toLowerCase())) {
        setInternalLeague(favorites[0].code);
      }
    }
  }, [externalSelectedLeague, favorites, compact, internalLeague]);

  useEffect(() => {
    if (isLoadDataBlocked) {
      setFetchedStandingsData(null);
      setIsFetchingStandings(false);
      setError(null);
      return;
    }
    if (!isLoadDataEnabled) {
      setIsFetchingStandings(false);
      setError('Turn Load Data ON to view standings');
      return;
    }
    if (usingPreloaded) {
      if (!isLoadingPreloaded) {
        if (
          preloadedStandings &&
          ((Array.isArray(preloadedStandings.table) && preloadedStandings.table.length > 0) ||
            (Array.isArray(preloadedStandings.groups) && preloadedStandings.groups.length > 0))
        ) {
          setError(null);
        } else {
          setError('No standings data found');
        }
      } else {
        setError(null);
      }
      return;
    }
    const isRefreshBump = refreshKey !== prevStandingsRefreshKeyRef.current && refreshKey > 0;
    prevStandingsRefreshKeyRef.current = refreshKey;
    const code =
      currentLeague &&
      currentLeague !== 'ALL' &&
      currentLeague !== 'FAVORITES' &&
      currentLeague !== 'TOP_WINNING' &&
      currentLeague !== 'EXCLUDE_LOSING'
        ? currentLeague
        : 'england_premier_league';
    void fetchStandings(code, isRefreshBump);
  }, [isLoadDataEnabled, isLoadDataBlocked, usingPreloaded, isLoadingPreloaded, preloadedStandings, currentLeague, fetchStandings, refreshKey]);

  const countryOptions = useMemo(() => {
    const countries = new Set<string>();
    for (const item of catalog) {
      if (item.country) countries.add(item.country);
    }
    const sorted = Array.from(countries).sort((a, b) => a.localeCompare(b));
    return [{ value: 'ALL', label: 'All Countries' }, ...sorted.map((c) => ({ value: c, label: c }))];
  }, [catalog]);

  const favCatalogCount = useMemo(
    () =>
      catalog.filter((item) =>
        isLeagueFavorited(item.code, item.name, favorites, item.country)
      ).length,
    [catalog, favorites]
  );

  const filteredCatalog = useMemo(() => {
    const q = deferredSearchQuery.trim().toLowerCase();
    const matched = catalog.filter((item) => {
      if (availabilityFilter === 'SYNCED' && !item.hasStandings) return false;
      if (
        availabilityFilter === 'FAVORITES' &&
        !isLeagueFavorited(item.code, item.name, favorites, item.country)
      ) {
        return false;
      }
      if (selectedCountry !== 'ALL' && item.country !== selectedCountry) return false;
      if (q) {
        const hay = `${item.name} ${item.country} ${item.code}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (favorites.length === 0) return matched;
    const favItems: StandingsCatalogItem[] = [];
    const otherItems: StandingsCatalogItem[] = [];
    for (const item of matched) {
      if (isLeagueFavorited(item.code, item.name, favorites, item.country)) {
        favItems.push(item);
      } else {
        otherItems.push(item);
      }
    }
    return [...favItems, ...otherItems];
  }, [catalog, availabilityFilter, selectedCountry, deferredSearchQuery, favorites]);

  const homeTarget = highlightTeams?.homeTeam?.trim() || '';
  const awayTarget = highlightTeams?.awayTeam?.trim() || '';

  const isTeamHighlighted = useCallback(
    (teamName: string): 'HOME' | 'AWAY' | null => {
      if (!teamName) return null;
      const homeScore = homeTarget ? teamMatchScore(homeTarget, teamName) : 0;
      const awayScore = awayTarget ? teamMatchScore(awayTarget, teamName) : 0;
      if (homeScore > 0 && homeScore >= awayScore) return 'HOME';
      if (awayScore > 0) return 'AWAY';
      return null;
    },
    [homeTarget, awayTarget]
  );

  const displayGroups = useMemo<LeagueStandingGroup[]>(() => {
    if (!standingsData) return EMPTY_GROUPS;
    const rawGroups =
      Array.isArray(standingsData.groups) && standingsData.groups.length > 0
        ? standingsData.groups
        : Array.isArray(standingsData.table) && standingsData.table.length > 0
        ? [{ name: 'Standings', table: standingsData.table }]
        : EMPTY_GROUPS;

    if (compact && rawGroups.length > 1 && (homeTarget || awayTarget)) {
      return [...rawGroups].sort((a, b) => {
        const aHas = a.table.some((r) => isTeamHighlighted(r.teamName) !== null) ? 1 : 0;
        const bHas = b.table.some((r) => isTeamHighlighted(r.teamName) !== null) ? 1 : 0;
        return bHas - aHas;
      });
    }
    return rawGroups;
  }, [standingsData, compact, homeTarget, awayTarget, isTeamHighlighted]);

  const formatGD = (gd: number): string => {
    if (!Number.isFinite(gd)) return '0';
    return gd > 0 ? `+${gd}` : String(gd);
  };

  const getRankBadgeClass = (zoneCode: string | undefined, rank: number, totalRows: number): string => {
    const z = (zoneCode || '').toLowerCase();
    if (z.startsWith('q')) {
      return 'bg-theme-primary-subtle text-theme-primary font-semibold';
    }
    if (z.startsWith('p')) {
      return 'bg-amber-500/12 text-theme-warning font-semibold';
    }
    if (z.startsWith('r')) {
      return 'bg-rose-500/12 text-theme-danger font-semibold';
    }
    if (!zoneCode && totalRows >= 10) {
      if (rank <= 4) return 'bg-theme-primary-subtle text-theme-primary font-semibold';
      if (rank > totalRows - 3) return 'bg-rose-500/12 text-theme-danger font-semibold';
    }
    return 'text-theme-dim font-medium';
  };

  const renderGroupTable = (group: LeagueStandingGroup, showGroupHeader: boolean, groupIdx: number) => (
    <Card key={`${group.name}-${groupIdx}`} surface="default" padding="none" radius="2xl" className="overflow-hidden">
      {showGroupHeader && (
        <div className="min-h-[2.5rem] px-3.5 py-2 bg-theme-card border-b border-theme-subdued flex items-center justify-between gap-2">
          <span className="text-sm font-semibold text-theme-main truncate">{group.name}</span>
          <span className="text-xs font-normal text-theme-dim tabular-nums shrink-0">
            {group.table.length} teams
          </span>
        </div>
      )}
      <div className="overflow-x-auto no-scrollbar">
        <table className="w-full text-left border-collapse text-sm">
          <thead>
            <tr className="h-[2.25rem] bg-theme-card border-b border-theme-subdued text-xs font-medium text-theme-dim">
              <th className="py-1.5 pl-2.5 pr-1 text-center w-7 tabular-nums">#</th>
              <th className="py-1.5 px-2">Team</th>
              <th className="py-1.5 px-1 text-center w-7 tabular-nums" title="Matches Played">MP</th>
              {!compact && (
                <>
                  <th className="py-1.5 px-1 text-center w-7 tabular-nums" title="Won">W</th>
                  <th className="py-1.5 px-1 text-center w-7 tabular-nums" title="Drawn">D</th>
                  <th className="py-1.5 px-1 text-center w-7 tabular-nums" title="Lost">L</th>
                  <th className="py-1.5 px-1 text-center w-8 tabular-nums" title="Goals For">GF</th>
                  <th className="py-1.5 px-1 text-center w-8 tabular-nums" title="Goals Against">GA</th>
                </>
              )}
              <th className="py-1.5 px-1 text-center w-8 tabular-nums" title="Goal Difference">GD</th>
              <th className={`py-1.5 ${compact ? 'pl-1 pr-2.5' : 'px-2'} text-center font-semibold text-theme-main w-9 tabular-nums`} title="Points">PTS</th>
              {!compact && (
                <th className="py-1.5 pl-1 pr-2.5 text-right w-[6.75rem]" title="Last 5 Matches">Form</th>
              )}
            </tr>
          </thead>
          <tbody className="font-normal divide-y divide-[var(--border-subdued)]">
            {group.table.map((row) => {
              const highlightRole = isTeamHighlighted(row.teamName);
              const badgeCls = getRankBadgeClass(row.zoneCode, row.rank, group.table.length);

              return (
                <tr
                  key={`${group.name}-${row.rank}-${row.teamName}`}
                  className={`h-[1.8125rem] transition-colors duration-150 hover:bg-theme-subtle ${
                    highlightRole === 'HOME'
                      ? 'bg-theme-primary-subtle text-theme-main font-semibold'
                      : highlightRole === 'AWAY'
                      ? 'bg-[var(--status-info)]/10 text-theme-main font-semibold'
                      : ''
                  }`}
                >
                  <td className="py-1.5 pl-2.5 pr-1 text-center tabular-nums text-xs">
                    <span
                      title={row.zoneLabel || undefined}
                      className={`inline-flex items-center justify-center w-[1.375rem] h-[1.375rem] rounded-md text-xs ${badgeCls}`}
                    >
                      {row.rank}
                    </span>
                  </td>

                  <td className={`py-1 px-2 ${compact ? 'min-w-[5.5rem] max-w-[11rem]' : 'min-w-[7.8125rem] max-w-[13.75rem]'}`}>
                    <div className="flex items-center gap-1.5 min-w-0">
                      <TeamAvatar src={row.badge} name={row.teamName} size="xs" />
                      <TeamName
                        name={row.teamName}
                        badge={row.badge}
                        leagueCode={standingsData?.leagueCode}
                        leagueName={standingsData?.leagueName}
                        className="truncate text-theme-main font-medium text-sm"
                      />
                      {highlightRole && (
                        <span
                          className={`text-2xs font-bold shrink-0 ${
                            highlightRole === 'HOME'
                              ? 'text-theme-primary'
                              : 'text-theme-info'
                          }`}
                        >
                          {highlightRole === 'HOME' ? 'H' : 'A'}
                        </span>
                      )}
                    </div>
                  </td>

                  <td className="py-1 px-1 text-center tabular-nums text-theme-sub">{row.played}</td>
                  {!compact && (
                    <>
                      <td className="py-1 px-1 text-center tabular-nums text-theme-sub">{row.won}</td>
                      <td className="py-1 px-1 text-center tabular-nums text-theme-sub">{row.drawn}</td>
                      <td className="py-1 px-1 text-center tabular-nums text-theme-sub">{row.lost}</td>
                      <td className="py-1 px-1 text-center tabular-nums text-theme-sub">{row.goalsFor}</td>
                      <td className="py-1 px-1 text-center tabular-nums text-theme-sub">{row.goalsAgainst}</td>
                    </>
                  )}
                  <td className="py-1 px-1 text-center tabular-nums text-theme-sub">
                    {formatGD(row.goalDifference)}
                  </td>
                  <td className={`py-1 ${compact ? 'pl-1 pr-2.5' : 'px-2'} text-center tabular-nums font-semibold text-theme-main text-sm`}>
                    {row.points}
                  </td>

                  {!compact && (
                    <td className="py-1 pl-1 pr-2.5 text-right whitespace-nowrap">
                      {row.form && row.form.length > 0 ? (
                        <div className="inline-flex items-center justify-end gap-0.5 tabular-nums">
                          {row.form.slice(0, 5).map((res, idx) => (
                            <span
                              key={idx}
                              aria-label={res === 'W' ? 'Win' : res === 'D' ? 'Draw' : 'Loss'}
                              className={`w-[1.0625rem] h-[1.0625rem] rounded-full inline-flex items-center justify-center text-2xs leading-none font-bold ${
                                res === 'W'
                                  ? 'bg-theme-primary text-theme-primary-text'
                                  : res === 'D'
                                  ? 'bg-amber-400 text-slate-950'
                                  : 'bg-theme-live text-white'
                              }`}
                            >
                              {res}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="text-2xs text-theme-dim tabular-nums">-</span>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );

  const tableArea = (
    <div className="space-y-2.5 min-w-0">
      {!compact && standingsData && (
        <div className="min-h-[2.125rem] flex flex-wrap items-center justify-between gap-2 px-0.5">
          <div className="flex items-center gap-2 min-w-0">
            <FavoriteStarButton
              size="sm"
              isFavorite={isLeagueFavorited(
                standingsData.leagueCode || currentLeague,
                standingsData.leagueName,
                favorites,
                standingsData.country
              )}
              label={standingsData.leagueName}
              onToggle={() =>
                toggleFavoriteLeague({
                  code: standingsData.leagueCode || currentLeague,
                  name: standingsData.leagueName,
                  country: standingsData.country,
                })
              }
            />
            <div className="min-w-0">
              <h2 className="text-lg font-semibold text-theme-main tracking-[-0.015em] truncate">
                {standingsData.leagueName}
              </h2>
              <p className="text-xs text-theme-sub tabular-nums truncate">
                <span>{standingsData.country || 'International'}</span>
                {displayGroups.length > 1 && <span> · {displayGroups.length} groups</span>}
                {standingsData.table.length > 0 && <span> · {standingsData.table.length} teams</span>}
              </p>
            </div>
          </div>
          <Button
            variant="secondary"
            size="xs"
            onClick={() => void fetchStandings(currentLeague, true)}
            disabled={isLoading}
          >
            <span>{isLoading ? 'Refreshing...' : 'Refresh'}</span>
          </Button>
        </div>
      )}

      {compact && standingsData && (
        <div className="min-h-[2rem] flex items-center justify-between gap-2 px-1">
          <div className="flex items-center gap-1.5 min-w-0">
            <Trophy className="w-4 h-4 text-theme-primary shrink-0" />
            <span className="text-base font-semibold text-theme-main tracking-[-0.01em] truncate">
              {standingsData.leagueName} Table
            </span>
            <FavoriteStarButton
              size="xs"
              isFavorite={isLeagueFavorited(
                standingsData.leagueCode || currentLeague,
                standingsData.leagueName,
                favorites,
                standingsData.country
              )}
              label={standingsData.leagueName}
              onToggle={() =>
                toggleFavoriteLeague({
                  code: standingsData.leagueCode || currentLeague,
                  name: standingsData.leagueName,
                  country: standingsData.country,
                })
              }
            />
          </div>
          <span className="text-xs font-normal tabular-nums text-theme-sub shrink-0">
            Flashscore Table
          </span>
        </div>
      )}

      {isLoading && displayGroups.length === 0 && <LoadingState variant="skeleton" rows={8} />}

      {!isLoading && error && displayGroups.length === 0 && (
        <EmptyState
          icon={<Trophy className="w-5 h-5" />}
          title={error}
        />
      )}

      {displayGroups.length > 0 && (
        <div className="space-y-2.5">
          {displayGroups.map((grp, idx) => renderGroupTable(grp, displayGroups.length > 1, idx))}
        </div>
      )}
    </div>
  );

  if (compact) {
    return <div className="space-y-2.5 font-sans">{tableArea}</div>;
  }

  return (
    <div className="space-y-2.5 font-sans">
      <div className="flex items-center justify-between gap-2">
        <SectionHeader
          title="Standings"
          icon={<Trophy className="w-4 h-4" />}
          action={
            <span className="flex items-center gap-2">
              <DataFreshnessBadge
                updatedAt={standingsUpdatedAt}
                stale={standingsUpdatedAt != null && Date.now() - standingsUpdatedAt > 15 * 60_000}
                onRefresh={() => void fetchStandings(currentLeague)}
              />
              {catalog.length > 0 ? (
                <span className="text-xs font-normal tabular-nums text-theme-sub whitespace-nowrap">
                  {syncedCount} synced tables · {catalog.length} catalog leagues
                </span>
              ) : null}
            </span>
          }
          size="md"
          className="w-full"
        />
      </div>

      <SegmentedTabs<'TABLE' | 'LEAGUES'>
        items={[
          { id: 'TABLE', label: 'Table' },
          { id: 'LEAGUES', label: 'Leagues', count: catalog.length },
        ]}
        value={standingsTab}
        onChange={(val) => setStandingsTab(val)}
        variant="subtle"
        size="xs"
        fullWidth
        ariaLabel="Standings view"
      />

      {standingsTab === 'TABLE' ? (
        <div className="space-y-2.5 min-w-0">
          {/* Sticky league selector — table first, chrome second */}
          <div className="sticky top-2 z-10 flex items-center gap-2 rounded-xl border border-theme-subdued bg-theme-card px-2.5 py-2 shadow-theme-sm">
            <Trophy className="w-4 h-4 text-theme-primary shrink-0" />
            <Select
              options={
                catalog.length > 0
                  ? catalog.map((item) => ({ value: item.code, label: `${item.country ? `${item.country} — ` : ''}${item.name}` }))
                  : [{ value: currentLeague, label: standingsData?.leagueName || currentLeague }]
              }
              value={currentLeague}
              onChange={(e) => handleLeagueChange(e.target.value)}
              selectSize="sm"
              surface="card"
              containerClassName="flex-1 min-w-0"
              aria-label="Select league table"
            />
            <span className="text-xs font-normal tabular-nums text-theme-sub whitespace-nowrap shrink-0 hidden sm:inline">
              {syncedCount} synced
            </span>
          </div>
          {tableArea}
        </div>
      ) : (
        <Card
          surface="default"
          padding="none"
          radius="2xl"
          className="lg:col-span-4 overflow-hidden lg:sticky lg:top-[4.25rem]"
        >
          <div className="p-3 space-y-2.5 bg-theme-card border-b border-theme-subdued">
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onClear={() => setSearchQuery('')}
              placeholder="Search leagues or countries..."
              leftIcon={<Search className="w-3.5 h-3.5" />}
              inputSize="sm"
              surface="card"
              aria-label="Search standings leagues"
            />

            <div className="flex items-center gap-1.5">
              <Select
                options={countryOptions}
                value={selectedCountry}
                onChange={(e) => setSelectedCountry(e.target.value)}
                selectSize="sm"
                surface="card"
                containerClassName="flex-1 min-w-0"
                aria-label="Filter by country"
              />
            </div>

            <SegmentedTabs<AvailabilityFilter>
              items={[
                { id: 'SYNCED', label: 'Tables', count: syncedCount },
                { id: 'FAVORITES', label: 'Favorites', count: favCatalogCount },
                { id: 'ALL', label: 'All', count: catalog.length },
              ]}
              value={availabilityFilter}
              onChange={(val) => setAvailabilityFilter(val)}
              variant="subtle"
              size="xs"
              fullWidth
              ariaLabel="Filter standings availability"
            />
          </div>

          <div className="max-h-[16.25rem] lg:max-h-[calc(100vh-16.25rem)] overflow-y-auto overscroll-contain divide-y divide-[var(--border-subdued)]">
            {isLoadingCatalog && catalog.length === 0 ? (
              <div className="p-2.5 space-y-1.5">
                {[0, 1, 2, 3, 4, 5].map((i) => (
                  <div key={i} className="h-[2.125rem] rounded-lg bg-theme-subtle animate-pulse" />
                ))}
              </div>
            ) : filteredCatalog.length === 0 ? (
              <div className="py-6 px-3 text-center text-sm text-theme-sub">
                {availabilityFilter === 'FAVORITES'
                  ? 'No favorite leagues yet. Star a league to pin it here.'
                  : 'No leagues found'}
              </div>
            ) : (
              filteredCatalog.map((item) => {
                const isSelected =
                  currentLeague.toLowerCase() === item.code.toLowerCase() ||
                  standingsData?.leagueCode?.toLowerCase() === item.code.toLowerCase();
                const isFav = isLeagueFavorited(item.code, item.name, favorites, item.country);
                return (
                  <div
                    key={`${item.code}-${item.leagueUrl || item.name}`}
                    className={`w-full px-2.5 py-2 flex items-center gap-1.5 transition-colors ${
                      isSelected
                        ? 'bg-theme-primary-subtle'
                        : 'hover:bg-theme-subtle'
                    }`}
                  >
                    <FavoriteStarButton
                      size="xs"
                      isFavorite={isFav}
                      label={item.name}
                      onToggle={() =>
                        toggleFavoriteLeague({
                          code: item.code,
                          name: item.name,
                          country: item.country,
                        })
                      }
                    />
                    <button
                      type="button"
                      onClick={() => handleLeagueChange(item.code)}
                      className="flex-1 min-w-0 text-left flex items-center justify-between gap-2 cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                    >
                      <div className="min-w-0 flex-1">
                        <span className="text-2xs text-theme-dim block truncate">
                          {item.country}
                        </span>
                        <span
                          className={`text-sm truncate block ${
                            isSelected ? 'font-semibold text-theme-primary' : 'font-medium text-theme-main'
                          }`}
                        >
                          {item.name}
                        </span>
                      </div>

                      <div className="shrink-0 text-right tabular-nums text-2xs text-theme-sub whitespace-nowrap">
                        {item.hasStandings ? (
                          <span>
                            {item.teamCount} teams
                            {item.groupCount > 1 ? ` · ${item.groupCount} grps` : ''}
                          </span>
                        ) : (
                          <span className="text-theme-dim">Pending</span>
                        )}
                      </div>
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </Card>
      )}
    </div>
  );
});
