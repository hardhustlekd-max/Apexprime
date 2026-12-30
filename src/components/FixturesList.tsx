import React, { useMemo, useState, useEffect, useRef, useCallback } from 'react';
import { Calendar, ChevronDown, SlidersHorizontal } from 'lucide-react';
import {
  BetSelection,
  cleanFixtureId,
  Fixture,
  LeagueGroupDTO,
  LeagueOptionDTO,
  LeaguePerformanceRankingsResponse,
} from '../core/types.js';
import { LiveScore } from '../providers/types.js';
import {
  KICKOFF_WINDOW_OPTIONS,
  KickoffWindowFilter,
  getUtcDateStr,
  getCalendarStripDays,
  getDateFilterOptions,
  isMatchStarted,
  matchesKickoffWindow,
  normalizeKickoffWindowFilter,
  resolveDateFilter,
} from '../core/dateUtils.js';
import { foldLatinAccents, resolveFixtureAlignment } from '../core/feedParser.js';
import { FixtureCard } from './FixtureCard.js';
import { SimplifiedPredictionsWireframe } from './SimplifiedPredictionsWireframe.js';
import { LeagueSelectorModal } from './LeagueSelectorModal.js';
import { FixturesFilterModal } from './FixturesFilterModal.js';
import { EngineService } from '../services/engineService.js';
import { usePersistedState, useVisibilityPausedInterval } from '../core/workspacePersistence.js';
import {
  UPCOMING_MARKET_CATEGORIES,
  getFixtureProbabilityForFilter,
  matchesProbabilityRange,
} from '../core/marketEvaluator.js';
import {
  PopularMarketEntry,
  getTopPopularMarkets,
  subscribeMarketActivity,
} from '../core/marketActivity.js';
import {
  formatFavoriteLeagueDisplayName,
  isLeagueFavorited,
  matchesAnyFavoriteLeague,
  parseLeagueCountryAndName,
  toggleFavoriteLeague,
  useFavoriteLeagues,
} from '../core/favoriteLeagues.js';
import { cleanStr } from '../core/leagueMapper.js';
import {
  countFilteredLiveScores,
  getCanonicalLeagueRankingsSummary,
  isLeagueRefMatch,
  matchesMostLosingLeagueRefs,
  matchesTopWinningLeagueRefs,
  syncCatalogWithPersistedRankings,
} from '../core/topWinningLeagues.js';
import {
  formatLeagueRuleBadge,
  resolveTierRuleFallback,
} from '../core/leagueRules.js';
import {
  Button,
  EmptyState,
  FavoriteStarButton,
  LoadingState,
  PaginationBar,
  SegmentedTabs,
} from './ui/index.js';

interface FixturesListProps {
  fixtures: Fixture[];
  fixtureGroups?: LeagueGroupDTO[];
  totalDatabaseCount?: number;
  liveScores?: LiveScore[];
  liveFixtures?: Fixture[];
  liveGroups?: LeagueGroupDTO[];
  leaguesCatalog?: LeagueOptionDTO[];
  leagueRankings?: LeaguePerformanceRankingsResponse | null;
  onLiveCountChange?: (count: number) => void;
  activeScope?: 'UPCOMING' | 'LIVE' | 'HISTORY';
  onSelectScope?: (scope: 'UPCOMING' | 'LIVE' | 'HISTORY') => void;
  isLoading: boolean;
  isLoadingLive?: boolean;
  onSelectDetail: (fixture: Fixture) => void;
  selectedLeague: string;
  onSelectLeague: (league: string) => void;
  dateFilter: string;
  setDateFilter: (d: any) => void;
  marketChoiceFilter: string;
  setMarketChoiceFilter: (m: any) => void;
  searchQuery: string;
  setSearchQuery: (s: string) => void;
  viewMode: string;
  setViewMode: (v: any) => void;
  isLeagueModalOpen: boolean;
  setIsLeagueModalOpen: (b: boolean) => void;
  sortBy?: 'DEFAULT' | 'PROB_DESC' | 'PROB_ASC' | 'HOME_DESC' | 'DRAW_DESC' | 'AWAY_DESC';
  onSelectSortBy?: (s: 'DEFAULT' | 'PROB_DESC' | 'PROB_ASC' | 'HOME_DESC' | 'DRAW_DESC' | 'AWAY_DESC') => void;
  selectedFixtureId?: string | number;
  isProcessingActive?: boolean;
  onTriggerFullSync?: () => void;
  refreshKey?: number;
  isLoadDataEnabled?: boolean;
  isLoadDataBlocked?: boolean;
  onAddSelection?: (selection: BetSelection) => void;
  selectedMarketByFixture?: ReadonlyMap<string, string>;
  selectedSelections?: BetSelection[];
}

export const FixturesList: React.FC<FixturesListProps> = React.memo(({
  fixtures,
  fixtureGroups,
  totalDatabaseCount,
  liveScores,
  liveFixtures: propLiveFixtures = [],
  liveGroups = [],
  leaguesCatalog: propLeaguesCatalog,
  leagueRankings,
  onLiveCountChange,
  activeScope: propActiveScope,
  onSelectScope,
  isLoading,
  isLoadingLive = false,
  onSelectDetail,
  selectedLeague,
  onSelectLeague,
  dateFilter,
  setDateFilter,
  marketChoiceFilter,
  setMarketChoiceFilter,
  searchQuery,
  setSearchQuery,
  viewMode,
  setViewMode,
  isLeagueModalOpen,
  setIsLeagueModalOpen,
  sortBy = 'DEFAULT',
  onSelectSortBy,
  selectedFixtureId,
  onTriggerFullSync,
  refreshKey = 0,
  isLoadDataEnabled = true,
  isLoadDataBlocked = false,
  onAddSelection,
  selectedMarketByFixture,
  selectedSelections = [],
}) => {
  const [internalScope, setInternalScope] = useState<'UPCOMING' | 'LIVE' | 'HISTORY'>('UPCOMING');
  const activeScope = propActiveScope ?? internalScope;
  const setActiveScope = (next: 'UPCOMING' | 'LIVE' | 'HISTORY') => {
    if (onSelectScope) onSelectScope(next);
    else setInternalScope(next);
  };

  const [popularMarkets, setPopularMarkets] = useState<PopularMarketEntry[]>(() => getTopPopularMarkets(3));
  const initialHistorySnapshotRef = useRef<ReturnType<typeof EngineService.getCachedHistoricalEvaluationSnapshotSync> | undefined>(
    undefined
  );
  if (initialHistorySnapshotRef.current === undefined) {
    initialHistorySnapshotRef.current = EngineService.getCachedHistoricalEvaluationSnapshotSync(
      selectedLeague,
      200,
      {
        search: searchQuery,
        sortBy,
        marketFilter: marketChoiceFilter,
        popularMarkets: marketChoiceFilter === 'POPULAR' ? popularMarkets.map((p) => p.key) : undefined,
      }
    );
  }
  const initialHistorySnapshot = initialHistorySnapshotRef.current;

  const [historyFixtures, setHistoryFixtures] = useState<Fixture[]>(
    () => initialHistorySnapshot?.matches || []
  );
  const historyCountRef = useRef<number>(historyFixtures.length);
  historyCountRef.current = historyFixtures.length;
  const [historyGroups, setHistoryGroups] = useState<LeagueGroupDTO[]>(
    () => initialHistorySnapshot?.groups || []
  );
  const [historySummary, setHistorySummary] = useState<{
    upcomingFixturesInDb: number;
    totalPredictions: number;
    upcomingPredictions: number;
    livePredictions: number;
    completedWithScore: number;
    completedAwaitingScore: number;
  } | null>(() => initialHistorySnapshot?.summary || null);
  const [isLoadingHistory, setIsLoadingHistory] = useState<boolean>(false);
  const [fetchedLeaguesCatalog, setFetchedLeaguesCatalog] = useState<LeagueOptionDTO[]>(
    () => EngineService.getCachedLeaguesCatalogSnapshotSync() || []
  );
  const [debouncedHistorySearch, setDebouncedHistorySearch] = useState<string>(searchQuery);
  const [isFilterOpen, setIsFilterOpen] = usePersistedState<boolean>('fixtures.isFilterOpen', false);
  const [probabilityRange, setProbabilityRange] = usePersistedState<string>('fixtures.probabilityRange', 'ALL');
  const [kickoffWindow, setKickoffWindow] = usePersistedState<KickoffWindowFilter>('fixtures.kickoffWindow', 'ALL');
  const normalizedKickoffWindow = normalizeKickoffWindowFilter(kickoffWindow);
  const cardsListTopRef = useRef<HTMLDivElement>(null);
  const [expandedLeagues, setExpandedLeagues] = usePersistedState<Record<string, boolean>>(
    'fixtures.expandedLeagues',
    {}
  );
  const [cardsPageSize, setCardsPageSize] = usePersistedState<number>('fixtures.cardsPageSize', 10);
  const [cardsLeaguePages, setCardsLeaguePages] = usePersistedState<Record<string, number>>(
    'fixtures.cardsLeaguePages',
    {}
  );
  const [cardsLeaguesPage, setCardsLeaguesPage] = usePersistedState<number>('fixtures.cardsLeaguesPage', 1);
  const [cardsLeaguesPageSize, setCardsLeaguesPageSize] = usePersistedState<number>(
    'fixtures.cardsLeaguesPageSize',
    10
  );
  const favorites = useFavoriteLeagues();

  useEffect(() => {
    return subscribeMarketActivity(() => {
      setPopularMarkets(getTopPopularMarkets(3));
    });
  }, []);

  const prevCatalogRefreshKeyRef = useRef<number>(refreshKey);
  const prevHistoryRefreshKeyRef = useRef<number>(refreshKey);

  const hasPropLeaguesCatalog = propLeaguesCatalog !== undefined;

  useEffect(() => {
    if (isLoadDataBlocked) {
      setFetchedLeaguesCatalog([]);
      return;
    }
    if (!isLoadDataEnabled) {
      return;
    }
    const isRefreshBump = refreshKey !== prevCatalogRefreshKeyRef.current && refreshKey > 0;
    prevCatalogRefreshKeyRef.current = refreshKey;
    if (hasPropLeaguesCatalog) {
      return;
    }
    let cancelled = false;
    const fetchCatalog = (force = false) => {
      EngineService.getLeaguesCatalog(force).then((list) => {
        if (!cancelled && Array.isArray(list)) {
          setFetchedLeaguesCatalog(list);
        }
      });
    };
    fetchCatalog(isRefreshBump);
    const handlePerfUpdated = () => fetchCatalog(true);
    window.addEventListener('league-performance-updated', handlePerfUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener('league-performance-updated', handlePerfUpdated);
    };
  }, [isLoadDataEnabled, isLoadDataBlocked, hasPropLeaguesCatalog, refreshKey]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedHistorySearch(searchQuery);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const toggleLeagueExpand = useCallback((headerKey: string) => {
    setExpandedLeagues((prev) => ({
      ...prev,
      [headerKey]: !(prev[headerKey] ?? true),
    }));
  }, [setExpandedLeagues]);

  const dateOptions = useMemo(() => getDateFilterOptions(), []);

  const marketOptions = UPCOMING_MARKET_CATEGORIES;

  const popularMarketsKey =
    marketChoiceFilter === 'POPULAR' ? popularMarkets.map((p) => p.key).join(',') : '';

  const sortOptions = [
    { key: 'DEFAULT', label: 'Default (League & Kickoff)' },
    { key: 'PROB_DESC', label: 'Highest Tip % (High → Low)' },
    { key: 'PROB_ASC', label: 'Lowest Tip % (Low → High)' },
    { key: 'HOME_DESC', label: 'Highest Home Win % (1)' },
    { key: 'DRAW_DESC', label: 'Highest Draw % (X)' },
    { key: 'AWAY_DESC', label: 'Highest Away Win % (2)' },
  ];

  const resolvedLeaguesCatalog = useMemo(() => {
    const rawBase =
      propLeaguesCatalog && propLeaguesCatalog.length > 0
        ? propLeaguesCatalog
        : fetchedLeaguesCatalog;
    const base = leagueRankings ? syncCatalogWithPersistedRankings(rawBase, leagueRankings) : rawBase;
    const byCode = new Map<string, LeagueOptionDTO>();
    const byCleanName = new Map<string, LeagueOptionDTO[]>();
    const addIndex = (entry: LeagueOptionDTO) => {
      if (entry.code) {
        byCode.set(entry.code.toLowerCase(), entry);
      }
      const cleanName = cleanStr(entry.name || '');
      if (cleanName) {
        const bucket = byCleanName.get(cleanName) || [];
        bucket.push(entry);
        byCleanName.set(cleanName, bucket);
      }
    };
    for (const l of base) {
      if (l?.code && !byCode.has(l.code.toLowerCase())) {
        addIndex(l);
      }
    }
    const addFromFixture = (f: Fixture) => {
      if (!f?.league || !f?.leagueName) return;
      const code = String(f.league).trim();
      const key = code.toLowerCase();
      if (byCode.has(key)) return;
      const parsed = parseLeagueCountryAndName(f.leagueName, undefined, code);
      const cleanName = cleanStr(parsed.name);
      const candidates = cleanName ? byCleanName.get(cleanName) || [] : [];
      const alreadyMatched = candidates.some((existing) =>
        isLeagueRefMatch(
          { code: existing.code, name: existing.name, country: existing.country },
          code,
          f.leagueName,
          parsed.country
        )
      );
      if (alreadyMatched) return;

      const added: LeagueOptionDTO = {
        code,
        name: parsed.name || String(f.leagueName).trim(),
        country: parsed.country || f.stage || 'Global',
      };
      addIndex(added);
    };
    for (const f of fixtures) addFromFixture(f);
    for (const f of propLiveFixtures) addFromFixture(f);
    return Array.from(byCode.values());
  }, [propLeaguesCatalog, fetchedLeaguesCatalog, leagueRankings, fixtures, propLiveFixtures]);

  const canonicalRankings = useMemo(
    () => getCanonicalLeagueRankingsSummary(resolvedLeaguesCatalog, leagueRankings),
    [resolvedLeaguesCatalog, leagueRankings]
  );

  const rankedLeaguesPool = useMemo(
    () => resolvedLeaguesCatalog.filter((l) => l.isTopWinning || l.isMostLosing),
    [resolvedLeaguesCatalog]
  );

  const rankedLeagueByCode = useMemo(() => {
    const map = new Map<string, LeagueOptionDTO>();
    for (const l of rankedLeaguesPool) {
      if (l.code) map.set(l.code.trim().toLowerCase(), l);
      const qualified = formatFavoriteLeagueDisplayName({
        code: l.code,
        name: l.name,
        country: l.country,
      }).trim().toLowerCase();
      if (qualified) map.set(qualified, l);
    }
    return map;
  }, [rankedLeaguesPool]);

  const resolveGroupRanking = useCallback((leagueKey: string, leagueName: string, subDivision?: string): LeagueOptionDTO | null => {
    if (rankedLeaguesPool.length === 0) return null;
    const direct =
      rankedLeagueByCode.get(leagueKey.trim().toLowerCase()) ||
      rankedLeagueByCode.get(leagueName.trim().toLowerCase()) ||
      (subDivision ? rankedLeagueByCode.get(subDivision.trim().toLowerCase()) : undefined);
    if (
      direct &&
      isLeagueRefMatch(
        { code: direct.code || direct.name, name: direct.name, country: direct.country },
        leagueKey,
        leagueName
      )
    ) {
      return direct;
    }
    return (
      rankedLeaguesPool.find((l) =>
        isLeagueRefMatch(
          { code: l.code || l.name, name: l.name, country: l.country },
          leagueKey,
          leagueName
        )
      ) || null
    );
  }, [rankedLeaguesPool, rankedLeagueByCode]);

  const leagueOptions = useMemo(
    () => [
      { code: 'ALL', name: 'All Leagues Worldwide' },
      ...resolvedLeaguesCatalog.map((l) => ({
        code: l.code,
        name:
          l.country && !l.name.toLowerCase().startsWith(l.country.toLowerCase())
            ? `${l.name} (${l.country})`
            : l.name,
      })),
    ],
    [resolvedLeaguesCatalog]
  );

  const utcToday = getUtcDateStr(0);
  const resolvedDateFilter = useMemo(() => resolveDateFilter(dateFilter), [dateFilter]);
  const canonicalDateFilter = resolvedDateFilter.canonicalKey;

  const handleSelectDateFilter = (nextDateFilter: string) => {
    const resolvedNext = resolveDateFilter(nextDateFilter);
    setDateFilter(resolvedNext.canonicalKey);
    if (activeScope !== 'UPCOMING') {
      setActiveScope('UPCOMING');
    }
  };

  useEffect(() => {
    if (isLoadDataBlocked) {
      setHistoryFixtures([]);
      setHistoryGroups([]);
      setHistorySummary(null);
      setIsLoadingHistory(false);
      return;
    }
    if (activeScope !== 'HISTORY' || !isLoadDataEnabled) {
      setIsLoadingHistory(false);
      return;
    }
    let isCancelled = false;
    const isRefreshBump = refreshKey !== prevHistoryRefreshKeyRef.current && refreshKey > 0;
    prevHistoryRefreshKeyRef.current = refreshKey;
    const historyOptions = {
      search: debouncedHistorySearch,
      sortBy,
      marketFilter: marketChoiceFilter,
      popularMarkets: marketChoiceFilter === 'POPULAR' ? popularMarkets.map((p) => p.key) : undefined,
    };

    async function fetchHistory() {
      try {
        let hasInstantCache = false;
        if (!isRefreshBump) {
          const cachedSnap = EngineService.getCachedHistoricalEvaluationSnapshotSync(
            selectedLeague,
            200,
            historyOptions
          );
          if (cachedSnap && Array.isArray(cachedSnap.matches)) {
            hasInstantCache = true;
            setHistoryFixtures(cachedSnap.matches);
            setHistoryGroups(cachedSnap.groups || []);
            setHistorySummary(cachedSnap.summary || null);
            setIsLoadingHistory(false);
          }
        }
        if (historyCountRef.current === 0 && !hasInstantCache) {
          setIsLoadingHistory(true);
        }
        const { matches, groups, summary, sqliteBlocked, error } = await EngineService.getHistoricalEvaluation(
          selectedLeague,
          200,
          isRefreshBump,
          historyOptions
        );
        if (!isCancelled) {
          if (sqliteBlocked) {
            setHistoryFixtures([]);
            setHistoryGroups([]);
            setHistorySummary(null);
            return;
          }
          if (error && historyCountRef.current > 0 && (!matches || matches.length === 0)) {
            return;
          }
          setHistoryFixtures(matches);
          setHistoryGroups(groups || []);
          setHistorySummary(summary);
        }
      } catch (err) {
        console.error('Failed to load history predictions from db:', err);
      } finally {
        if (!isCancelled) {
          setIsLoadingHistory(false);
        }
      }
    }

    void fetchHistory();

    return () => {
      isCancelled = true;
    };
  }, [
    isLoadDataEnabled,
    isLoadDataBlocked,
    activeScope,
    selectedLeague,
    debouncedHistorySearch,
    sortBy,
    marketChoiceFilter,
    popularMarketsKey,
    refreshKey,
  ]);

  const [upcomingTimeBucket, setUpcomingTimeBucket] = useState<number>(() => Math.floor(Date.now() / 30_000));

  useEffect(() => {
    if (activeScope !== 'UPCOMING' || !isLoadDataEnabled) return;
    setUpcomingTimeBucket(Math.floor(Date.now() / 30_000));
  }, [activeScope, isLoadDataEnabled]);

  useVisibilityPausedInterval(
    () => {
      setUpcomingTimeBucket(Math.floor(Date.now() / 30_000));
    },
    30_000,
    activeScope === 'UPCOMING' && isLoadDataEnabled,
    { runOnVisible: false }
  );

  const { liveScoresMap, liveScoresByPair, liveTeamPairSet } = useMemo(() => {
    const map = new Map<string, LiveScore>();
    const byPair = new Map<string, LiveScore>();
    const pairs = new Set<string>();
    const normTeam = (name?: string) =>
      foldLatinAccents(String(name || '')).toLowerCase().replace(/[^a-z0-9]/g, '');

    if (liveScores && liveScores.length > 0) {
      for (const s of liveScores) {
        if (s.fixtureId) {
          map.set(s.fixtureId, s);
          const clean = cleanFixtureId(s.fixtureId);
          map.set(clean, s);
          map.set(`fs_${clean}`, s);
          map.set(`mb_${clean}`, s);
        }
        const h = normTeam(s.homeTeam);
        const a = normTeam(s.awayTeam);
        if (h && a) {
          const pairKey = `${h}__${a}`;
          pairs.add(pairKey);
          if (!byPair.has(pairKey)) {
            byPair.set(pairKey, s);
          }
        }
      }
    }
    return { liveScoresMap: map, liveScoresByPair: byPair, liveTeamPairSet: pairs };
  }, [liveScores]);

  const displayedFixtures = useMemo(() => {
    if (activeScope === 'HISTORY') return historyFixtures;

    const normTeam = (name?: string) =>
      foldLatinAccents(String(name || '')).toLowerCase().replace(/[^a-z0-9]/g, '');

    const findMatchedLiveScore = (f: Fixture): LiveScore | undefined => {
      const cleanId = cleanFixtureId(f.id);
      const pairKey = `${normTeam(f.homeTeam)}__${normTeam(f.awayTeam)}`;
      const direct =
        liveScoresMap.get(f.id) ||
        liveScoresMap.get(cleanId) ||
        liveScoresByPair.get(pairKey);
      if (direct) return direct;
      if (!liveScores || liveScores.length === 0) return undefined;
      return liveScores.find((ls) => {
        const align = resolveFixtureAlignment(f.homeTeam, f.awayTeam, ls.homeTeam, ls.awayTeam);
        return align.matched && align.isHomeFixture;
      });
    };

    let list: Fixture[];
    if (activeScope === 'LIVE') {
      if (liveScoresMap.size === 0) {
        list = propLiveFixtures;
      } else {
        list = propLiveFixtures.map((f) => {
          const ls = findMatchedLiveScore(f);
          if (!ls) return f;
          return {
            ...f,
            status: (ls.status === 'FINISHED' ? 'FINISHED' : 'LIVE') as any,
            minute: ls.minute ?? f.minute,
            score: { home: ls.homeScore, away: ls.awayScore },
            kickOffTime: ls.status === 'FINISHED' ? 'FT' : ls.minute ? `${ls.minute}'` : 'Live',
          };
        });
      }
    } else {
      void upcomingTimeBucket;
      const nowMs = Date.now();
      const applyTodayKickoffWindow =
        canonicalDateFilter === 'TODAY' && normalizedKickoffWindow !== 'ALL';
      list = fixtures.filter((f) => {
        const cleanId = cleanFixtureId(f.id);
        if (liveScoresMap.has(f.id) || liveScoresMap.has(cleanId)) {
          return false;
        }
        if (liveTeamPairSet.size > 0) {
          const pairKey = `${normTeam(f.homeTeam)}__${normTeam(f.awayTeam)}`;
          if (liveTeamPairSet.has(pairKey)) return false;
        }
        if (isMatchStarted(f, nowMs)) {
          return false;
        }
        if (applyTodayKickoffWindow && !matchesKickoffWindow(f, normalizedKickoffWindow, nowMs)) {
          return false;
        }
        return true;
      });
    }

    if (selectedLeague === 'EXCLUDE_LOSING' && canonicalRankings.mostLosingRefs.length > 0) {
      list = list.filter((f) => !matchesMostLosingLeagueRefs(f.league, f.leagueName, canonicalRankings.mostLosingRefs));
    } else if (selectedLeague === 'TOP_WINNING' && (canonicalRankings.topWinningRefs.length > 0 || resolvedLeaguesCatalog.length > 0)) {
      list = list.filter((f) => matchesTopWinningLeagueRefs(f.league, f.leagueName, canonicalRankings.topWinningRefs));
    } else if (selectedLeague === 'FAVORITES' && favorites.length > 0) {
      list = list.filter((f) => matchesAnyFavoriteLeague(f.league, f.leagueName, favorites));
    }

    if (probabilityRange !== 'ALL') {
      list = list.filter((f) => matchesProbabilityRange(getFixtureProbabilityForFilter(f, marketChoiceFilter), probabilityRange));
    }

    return list;
  }, [
    activeScope,
    fixtures,
    propLiveFixtures,
    historyFixtures,
    liveScores,
    liveScoresMap,
    liveScoresByPair,
    liveTeamPairSet,
    upcomingTimeBucket,
    canonicalDateFilter,
    normalizedKickoffWindow,
    selectedLeague,
    resolvedLeaguesCatalog.length,
    canonicalRankings.mostLosingRefs,
    canonicalRankings.topWinningRefs,
    favorites,
    probabilityRange,
    marketChoiceFilter,
  ]);

  const activeGroups = useMemo(() => {
    if (activeScope === 'LIVE') return liveGroups;
    if (activeScope === 'HISTORY') return historyGroups;
    return fixtureGroups;
  }, [activeScope, fixtureGroups, liveGroups, historyGroups]);

  // O(N) Map reconstruction from server-computed LeagueGroupDTO[] (zero client sorting/scoring)
  const groupedByLeague = useMemo(() => {
    interface LeagueGroupView {
      leagueKey: string;
      leagueName: string;
      subDivision?: string;
      headerKey: string;
      fixtures: Fixture[];
    }

    if (activeGroups && activeGroups.length > 0) {
      const fixtureById = new Map<string, Fixture>();
      for (const f of displayedFixtures) {
        if (f.id) fixtureById.set(f.id, f);
      }
      const hydrated: LeagueGroupView[] = [];
      for (const g of activeGroups) {
        const matched: Fixture[] = [];
        for (const id of g.fixtureIds) {
          const item = fixtureById.get(id);
          if (item) matched.push(item);
        }
        if (matched.length > 0) {
          hydrated.push({
            leagueKey: g.leagueKey,
            leagueName: g.leagueName,
            subDivision: g.subDivision,
            headerKey: g.headerKey,
            fixtures: matched,
          });
        }
      }
      if (hydrated.length > 0) {
        if (favorites.length === 0) return hydrated;
        const favGroups: LeagueGroupView[] = [];
        const otherGroups: LeagueGroupView[] = [];
        for (const grp of hydrated) {
          if (isLeagueFavorited(grp.leagueKey, grp.leagueName, favorites)) {
            favGroups.push(grp);
          } else {
            otherGroups.push(grp);
          }
        }
        return [...favGroups, ...otherGroups];
      }
    }

    const map = new Map<string, LeagueGroupView>();
    for (const f of displayedFixtures) {
      const leagueKey = f.league || f.leagueName || 'ALL';
      const leagueName = f.leagueName || f.league || 'Other Competition';
      const subDivision = f.stage || f.leagueName || f.league;
      const headerKey = `${leagueKey}_${subDivision}`;
      let group = map.get(headerKey);
      if (!group) {
        group = {
          leagueKey,
          leagueName,
          subDivision,
          headerKey,
          fixtures: [],
        };
        map.set(headerKey, group);
      }
      group.fixtures.push(f);
    }
    const groupsList = Array.from(map.values());
    if (favorites.length === 0) return groupsList;
    const favGroups: LeagueGroupView[] = [];
    const otherGroups: LeagueGroupView[] = [];
    for (const grp of groupsList) {
      if (isLeagueFavorited(grp.leagueKey, grp.leagueName, favorites)) {
        favGroups.push(grp);
      } else {
        otherGroups.push(grp);
      }
    }
    return [...favGroups, ...otherGroups];
  }, [displayedFixtures, activeGroups, favorites]);

  const cardsLeagueGroupsSignature = useMemo(
    () => groupedByLeague.map((g) => g.headerKey).join('|'),
    [groupedByLeague]
  );

  const prevResetDepsRef = useRef({
    activeScope,
    selectedLeague,
    canonicalDateFilter,
    normalizedKickoffWindow,
    probabilityRange,
    marketChoiceFilter,
    sortBy,
    sig: cardsLeagueGroupsSignature,
  });
  useEffect(() => {
    const prev = prevResetDepsRef.current;
    const filterChanged =
      prev.activeScope !== activeScope ||
      prev.selectedLeague !== selectedLeague ||
      prev.canonicalDateFilter !== canonicalDateFilter ||
      prev.normalizedKickoffWindow !== normalizedKickoffWindow ||
      prev.probabilityRange !== probabilityRange ||
      prev.marketChoiceFilter !== marketChoiceFilter ||
      prev.sortBy !== sortBy;
    const populatedSigChanged =
      prev.sig !== '' && cardsLeagueGroupsSignature !== '' && prev.sig !== cardsLeagueGroupsSignature;

    prevResetDepsRef.current = {
      activeScope,
      selectedLeague,
      canonicalDateFilter,
      normalizedKickoffWindow,
      probabilityRange,
      marketChoiceFilter,
      sortBy,
      sig: cardsLeagueGroupsSignature || prev.sig,
    };

    if (filterChanged) {
      setCardsLeaguesPage(1);
      setCardsLeaguePages({});
    }
  }, [activeScope, selectedLeague, canonicalDateFilter, normalizedKickoffWindow, probabilityRange, marketChoiceFilter, sortBy, cardsLeagueGroupsSignature, setCardsLeaguesPage, setCardsLeaguePages]);

  const totalCardsLeaguePages = Math.max(1, Math.ceil(groupedByLeague.length / cardsLeaguesPageSize));
  const safeCardsLeaguesPage = Math.min(cardsLeaguesPage, totalCardsLeaguePages);

  useEffect(() => {
    if (cardsLeaguesPage > totalCardsLeaguePages && totalCardsLeaguePages > 0) {
      setCardsLeaguesPage(totalCardsLeaguePages);
    }
  }, [totalCardsLeaguePages, cardsLeaguesPage]);

  // "Load more" semantics: page N shows leagues 1..N*pageSize (cumulative append),
  // so the numbered PaginationBar below stays as a fallback on the same state.
  const paginatedCardsLeagues = useMemo(() => {
    return groupedByLeague.slice(0, safeCardsLeaguesPage * cardsLeaguesPageSize);
  }, [groupedByLeague, safeCardsLeaguesPage, cardsLeaguesPageSize]);

  const cardsGroupMetaByHeaderKey = useMemo(() => {
    const meta = new Map<
      string,
      {
        isFavLeague: boolean;
        groupRanking: LeagueOptionDTO | null;
        ruleBadge: ReturnType<typeof formatLeagueRuleBadge>;
        bestPick: {
          label: string;
          shortLabel?: string;
          probabilityFormatted: string;
          probabilityPercent: number;
        } | null;
      }
    >();
    for (const group of paginatedCardsLeagues) {
      const isFavLeague = isLeagueFavorited(group.leagueKey, group.leagueName, favorites);
      const groupRanking = resolveGroupRanking(group.leagueKey, group.leagueName, group.subDivision);
      const groupRule =
        group.fixtures.find((f) => f.prediction?.leagueRuleContext)?.prediction?.leagueRuleContext ||
        resolveTierRuleFallback(group.leagueKey, group.leagueName, group.subDivision);
      const ruleBadge = formatLeagueRuleBadge(groupRule);
      let bestPick: {
        label: string;
        shortLabel?: string;
        probabilityFormatted: string;
        probabilityPercent: number;
      } | null = null;
      for (const f of group.fixtures) {
        const cand = f.highestPick ?? f.authoritativePick;
        if (cand && (!bestPick || cand.probabilityPercent > bestPick.probabilityPercent)) {
          bestPick = cand;
        }
      }
      meta.set(group.headerKey, {
        isFavLeague,
        groupRanking,
        ruleBadge,
        bestPick,
      });
    }
    return meta;
  }, [paginatedCardsLeagues, favorites, resolveGroupRanking]);

  const cardsLeagueStartDisplay = groupedByLeague.length === 0 ? 0 : 1;
  const cardsLeagueEndDisplay = Math.min(
    safeCardsLeaguesPage * cardsLeaguesPageSize,
    groupedByLeague.length
  );

  const activeFilterCount = useMemo(() => {
    let count = 0;
    if (selectedLeague !== 'ALL') count++;
    if (activeScope === 'UPCOMING') {
      if (canonicalDateFilter !== 'TODAY') count++;
      if (canonicalDateFilter === 'TODAY' && normalizedKickoffWindow !== 'ALL') count++;
    }
    if (searchQuery.trim().length > 0) count++;
    if (marketChoiceFilter !== 'MOST_LIKELY') count++;
    if (sortBy && sortBy !== 'DEFAULT') count++;
    if (activeScope !== 'HISTORY' && probabilityRange !== 'ALL') count++;
    return count;
  }, [
    activeScope,
    selectedLeague,
    canonicalDateFilter,
    normalizedKickoffWindow,
    searchQuery,
    marketChoiceFilter,
    sortBy,
    probabilityRange,
  ]);

  const handleResetAllFilters = () => {
    onSelectLeague('ALL');
    setDateFilter('TODAY');
    setKickoffWindow('ALL');
    setMarketChoiceFilter('MOST_LIKELY');
    setSearchQuery('');
    onSelectSortBy?.('DEFAULT');
    setProbabilityRange('ALL');
  };

  const calendarDays = useMemo(() => getCalendarStripDays(7), [utcToday]);

  const filteredLiveScoresCount = useMemo(
    () =>
      countFilteredLiveScores(liveScores, {
        selectedLeague,
        searchQuery,
        topWinningRefs: canonicalRankings.topWinningRefs,
        mostLosingRefs: canonicalRankings.mostLosingRefs,
        favorites,
      }),
    [
      liveScores,
      selectedLeague,
      searchQuery,
      canonicalRankings.topWinningRefs,
      canonicalRankings.mostLosingRefs,
      favorites,
    ]
  );

  const effectiveLiveCount =
    activeScope === 'LIVE' && (!isLoadingLive || propLiveFixtures.length > 0)
      ? displayedFixtures.length
      : filteredLiveScoresCount;

  useEffect(() => {
    onLiveCountChange?.(effectiveLiveCount);
  }, [effectiveLiveCount, onLiveCountChange]);

  const scopeTabs = useMemo(
    () => [
      {
        id: 'UPCOMING' as const,
        label: 'Upcoming',
        buttonId: 'subtab-upcoming-btn',
      },
      {
        id: 'LIVE' as const,
        label: 'Live',
        buttonId: 'subtab-live-btn',
        count: effectiveLiveCount > 0 ? effectiveLiveCount : undefined,
      },
      {
        id: 'HISTORY' as const,
        label: 'History',
        buttonId: 'subtab-history-btn',
      },
    ],
    [effectiveLiveCount]
  );

  const activeKickoffOption = KICKOFF_WINDOW_OPTIONS.find((opt) => opt.key === normalizedKickoffWindow);
  const emptyTitle =
    activeScope === 'UPCOMING'
      ? canonicalDateFilter === 'TODAY'
        ? normalizedKickoffWindow !== 'ALL' && activeKickoffOption
          ? `No matches starting in the next ${activeKickoffOption.shortLabel}`
          : 'No matches scheduled for today'
        : 'No upcoming fixtures found'
      : activeScope === 'LIVE'
      ? 'No live matches found'
      : 'No historical predictions found';

  return (
    <div className="space-y-3.5 font-sans flex-1 flex flex-col pb-28 sm:pb-32">
      {/* 7-Day Date Strip */}
      <div
        role="group"
        aria-label="Select match date"
        className="grid grid-cols-7 gap-1 items-stretch w-full p-1 rounded-2xl bg-theme-card border border-theme-subdued"
      >
        {calendarDays.map((cd) => {
          const isSelected =
            resolvedDateFilter.kind === 'SINGLE' && resolvedDateFilter.dayIndex === cd.index;
          const isInRange =
            resolvedDateFilter.kind === 'RANGE' &&
            cd.dateStr >= resolvedDateFilter.startDate &&
            cd.dateStr <= resolvedDateFilter.endDate;
          const isToday = cd.index === 0;

          return (
            <button
              key={cd.dateStr}
              type="button"
              onClick={() => handleSelectDateFilter(cd.filterKey)}
              aria-pressed={isSelected || isInRange}
              title={cd.fullLabel}
              className={`min-h-[2.875rem] py-1.5 px-1 rounded-xl flex flex-col items-center justify-center gap-0.5 transition-[background-color,color,box-shadow,transform] duration-150 cursor-pointer active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                isSelected
                  ? 'bg-theme-primary text-theme-primary-text shadow-theme-sm'
                  : isInRange
                  ? 'bg-theme-subtle text-theme-main'
                  : 'bg-transparent hover:bg-theme-subtle/75 text-theme-sub hover:text-theme-main'
              }`}
            >
              <span
                className={`text-2xs leading-none tracking-[0.02em] ${
                  isSelected
                    ? 'font-semibold text-theme-primary-text/85'
                    : isToday
                    ? 'font-semibold text-theme-primary'
                    : 'font-medium text-theme-dim'
                }`}
              >
                {isToday ? 'Today' : cd.dayTwoLetter}
              </span>
              <span
                className={`text-sm tabular-nums leading-none tracking-[-0.01em] ${
                  isSelected ? 'font-bold text-theme-primary-text' : 'font-semibold text-theme-main'
                }`}
              >
                {cd.dayNum}
              </span>
            </button>
          );
        })}
      </div>

      {/* Scope Switcher + Filter Trigger */}
      <div className="flex items-center gap-2">
        <SegmentedTabs
          items={scopeTabs}
          value={activeScope}
          onChange={(val) => setActiveScope(val)}
          variant="card"
          size="md"
          className="flex-1 min-w-0"
          ariaLabel="Match scope"
        />

        <button
          id="subtab-filters-btn"
          type="button"
          onClick={() => setIsFilterOpen(true)}
          className={`h-[2.45rem] px-3.5 rounded-xl border text-sm inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors duration-150 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
            activeFilterCount > 0
              ? 'bg-theme-primary-subtle border-theme-accent text-theme-primary font-semibold'
              : 'bg-theme-card border-theme-subdued text-theme-main hover:bg-theme-subtle font-medium'
          }`}
          aria-label="Open match filters"
        >
          <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
          <span>Filters</span>
          {activeFilterCount > 0 && (
            <span className="h-[1.125rem] min-w-[1.125rem] px-1 rounded-md bg-theme-primary text-theme-primary-text text-2xs font-bold tabular-nums inline-flex items-center justify-center leading-none">
              {activeFilterCount}
            </span>
          )}
        </button>

        {/* Filter Modal */}
        <FixturesFilterModal
          isOpen={isFilterOpen}
          onClose={() => setIsFilterOpen(false)}
          selectedLeague={selectedLeague}
          onSelectLeague={onSelectLeague}
          dateFilter={canonicalDateFilter}
          setDateFilter={handleSelectDateFilter}
          kickoffWindow={normalizedKickoffWindow}
          setKickoffWindow={setKickoffWindow}
          marketChoiceFilter={marketChoiceFilter}
          setMarketChoiceFilter={setMarketChoiceFilter}
          probabilityRange={probabilityRange}
          setProbabilityRange={setProbabilityRange}
          viewMode={viewMode}
          sortBy={sortBy}
          onSelectSortBy={onSelectSortBy}
          setIsLeagueModalOpen={setIsLeagueModalOpen}
          onResetFilters={handleResetAllFilters}
          activeFilterCount={activeFilterCount}
          leagueOptions={leagueOptions}
          dateOptions={dateOptions}
          marketOptions={marketOptions}
          popularMarkets={popularMarkets}
          sortOptions={sortOptions}
          topWinningCount={canonicalRankings.topWinningCount}
          mostLosingCount={canonicalRankings.mostLosingCount}
        />
      </div>

      {/* View Switcher — Cards (default) / Compact list */}
      <div className="flex items-center justify-end">
        <div
          role="tablist"
          aria-label="Fixture view"
          className="flex items-center gap-0.5 p-[0.1875rem] rounded-xl bg-theme-card border border-theme-subdued"
        >
          {(
            [
              { id: 'CARDS', label: 'Cards' },
              { id: 'WIREFRAME', label: 'Compact list' },
            ] as const
          ).map((opt) => {
            const isActive = viewMode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => setViewMode(opt.id)}
                className={`min-h-9 px-3 rounded-lg text-sm whitespace-nowrap cursor-pointer transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  isActive
                    ? 'bg-theme-subtle text-theme-main font-semibold shadow-theme-sm'
                    : 'text-theme-dim hover:text-theme-main font-medium'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Match List Display */}
      {(isLoading && activeScope === 'UPCOMING' && displayedFixtures.length === 0) ||
      (isLoadingHistory && activeScope === 'HISTORY' && historyFixtures.length === 0) ||
      (isLoadingLive && activeScope === 'LIVE' && displayedFixtures.length === 0) ? (
        <LoadingState />
      ) : displayedFixtures.length === 0 ? (
        <EmptyState
          icon={<Calendar className="w-5 h-5" />}
          title={emptyTitle}
          actions={
            activeScope === 'UPCOMING' ? (
              canonicalDateFilter === 'TODAY' && normalizedKickoffWindow !== 'ALL' ? (
                <>
                  <Button variant="secondary" size="xs" onClick={() => setKickoffWindow('ALL')}>
                    Show all today&apos;s matches
                  </Button>
                  {activeFilterCount > 1 && (
                    <Button variant="ghost" size="xs" onClick={handleResetAllFilters}>
                      Reset filters
                    </Button>
                  )}
                </>
              ) : canonicalDateFilter === 'TODAY' ? (
                <>
                  <Button variant="secondary" size="xs" onClick={() => handleSelectDateFilter('ALL')}>
                    Show all upcoming dates
                  </Button>
                  {activeFilterCount > 0 && (
                    <Button variant="ghost" size="xs" onClick={handleResetAllFilters}>
                      Reset filters
                    </Button>
                  )}
                </>
              ) : activeFilterCount > 0 ? (
                <Button variant="secondary" size="xs" onClick={handleResetAllFilters}>
                  Reset filters
                </Button>
              ) : undefined
            ) : undefined
          }
          minHeight="min-h-[9.75rem]"
        />
      ) : viewMode === 'CARDS' ? (
        <div ref={cardsListTopRef} className="space-y-2.5">
          {groupedByLeague.length > 0 && (
            <div className="flex items-center justify-between px-1 py-0.5 text-xs text-theme-sub">
              <span className="font-normal tabular-nums">
                {groupedByLeague.length} {groupedByLeague.length === 1 ? 'competition' : 'competitions'} · {displayedFixtures.length}{' '}
                {displayedFixtures.length === 1 ? 'match' : 'matches'}
                {totalCardsLeaguePages > 1 ? ` · Page ${safeCardsLeaguesPage}/${totalCardsLeaguePages}` : ''}
              </span>
              {groupedByLeague.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    const allOpen =
                      paginatedCardsLeagues.length > 0 &&
                      paginatedCardsLeagues.every((g) => expandedLeagues[g.headerKey] ?? true);
                    setExpandedLeagues((prev) => {
                      const next = { ...prev };
                      for (const g of paginatedCardsLeagues) {
                        next[g.headerKey] = !allOpen;
                      }
                      return next;
                    });
                  }}
                  className="h-[1.5rem] inline-flex items-center text-xs font-medium text-theme-sub hover:text-theme-primary hover:bg-theme-card transition-colors cursor-pointer px-2.5 rounded-lg whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                >
                  <span>
                    {paginatedCardsLeagues.length > 0 &&
                    paginatedCardsLeagues.every((g) => expandedLeagues[g.headerKey] ?? true)
                      ? 'Collapse all'
                      : 'Expand all'}
                  </span>
                </button>
              )}
            </div>
          )}
          {paginatedCardsLeagues.map((group) => {
            const isExpanded = expandedLeagues[group.headerKey] ?? true;
            const isCollapsed = !isExpanded;
            const panelId = `cards-accordion-${group.headerKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
            const totalGroupMatches = group.fixtures.length;
            const showLeaguePagination = totalGroupMatches > cardsPageSize;
            const totalGroupPages = Math.max(1, Math.ceil(totalGroupMatches / cardsPageSize));
            const rawGroupPage = cardsLeaguePages[group.headerKey] || 1;
            const safeGroupPage = Math.min(rawGroupPage, totalGroupPages);
            const groupStartIdx = (safeGroupPage - 1) * cardsPageSize;
            const visibleGroupFixtures = showLeaguePagination
              ? group.fixtures.slice(groupStartIdx, groupStartIdx + cardsPageSize)
              : group.fixtures;

            const cachedMeta = cardsGroupMetaByHeaderKey.get(group.headerKey)!;
            const isFavLeague = cachedMeta.isFavLeague;
            const groupRanking = cachedMeta.groupRanking;
            const ruleBadge = cachedMeta.ruleBadge;
            const bestPick = cachedMeta.bestPick;

            return (
              <div key={group.headerKey} className="bg-theme-card border border-theme-subdued rounded-2xl overflow-hidden">
                <div
                  className={`w-full min-h-[2.875rem] flex items-center justify-between gap-2.5 px-3.5 sm:px-4 py-2.5 transition-colors select-none ${
                    isCollapsed ? 'bg-transparent hover:bg-theme-subtle/40' : 'bg-theme-subtle/40 border-b border-theme-subdued'
                  }`}
                >
                  <FavoriteStarButton
                    size="xs"
                    isFavorite={isFavLeague}
                    label={group.leagueName}
                    onToggle={() =>
                      toggleFavoriteLeague({
                        code: group.leagueKey,
                        name: group.leagueName,
                      })
                    }
                  />
                  <button
                    type="button"
                    onClick={() => toggleLeagueExpand(group.headerKey)}
                    aria-expanded={isExpanded}
                    aria-controls={panelId}
                    className="flex-1 min-w-0 flex items-center justify-between gap-3 text-left cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                  >
                    <div className="min-w-0 flex-1 flex items-center gap-2">
                      <span
                        className="font-semibold text-sm leading-snug tracking-[-0.015em] text-theme-main truncate"
                        title={group.leagueName}
                      >
                        {group.leagueName}
                      </span>
                      {bestPick && (
                        <span
                          className="text-xs font-medium text-theme-model-pick truncate shrink-0 tabular-nums"
                          title={`Best pick: ${bestPick.label} (${bestPick.probabilityFormatted})`}
                        >
                          {bestPick.shortLabel ?? bestPick.label} · {bestPick.probabilityFormatted}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs font-medium text-theme-dim tabular-nums">
                        {totalGroupMatches}
                      </span>
                      <ChevronDown
                        className={`w-4 h-4 shrink-0 transition-transform duration-200 ${
                          isCollapsed ? 'rotate-0 text-theme-dim' : 'rotate-180 text-theme-primary'
                        }`}
                        aria-hidden="true"
                      />
                    </div>
                  </button>
                </div>

                <div
                  id={panelId}
                  data-open={isExpanded ? 'true' : 'false'}
                  aria-hidden={isCollapsed}
                  className="accordion-grid bg-transparent"
                >
                  <div className="accordion-inner">
                    {isExpanded && (
                      <>
                        <div className="px-3 pt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-theme-dim">
                          {group.subDivision && group.subDivision !== group.leagueName && (
                            <span className="truncate">{group.subDivision}</span>
                          )}
                          {groupRanking?.isTopWinning && groupRanking.topWinningRank !== undefined && (
                            <span
                              className="text-theme-success font-medium whitespace-nowrap"
                              title={`Top Winning League #${groupRanking.topWinningRank} (${groupRanking.historyWinRate ?? 0}% win · ${groupRanking.historyWon ?? 0}W-${groupRanking.historyLost ?? 0}L)`}
                            >
                              Top #{groupRanking.topWinningRank} ({groupRanking.historyWinRate ?? 0}% · {groupRanking.historyWon ?? 0}W-{groupRanking.historyLost ?? 0}L)
                            </span>
                          )}
                          {groupRanking?.isMostLosing && groupRanking.mostLosingRank !== undefined && (
                            <span
                              className="text-theme-danger font-medium whitespace-nowrap"
                              title={`Most Losing League #${groupRanking.mostLosingRank} (${groupRanking.historyLossRate ?? 0}% loss · ${groupRanking.historyWon ?? 0}W-${groupRanking.historyLost ?? 0}L)`}
                            >
                              Risk #{groupRanking.mostLosingRank} ({groupRanking.historyLossRate ?? 0}% · {groupRanking.historyWon ?? 0}W-{groupRanking.historyLost ?? 0}L)
                            </span>
                          )}
                          <span
                            className={`whitespace-nowrap truncate ${
                              ruleBadge.variant === 'warning'
                                ? 'text-theme-warning font-medium'
                                : ruleBadge.variant === 'accent'
                                ? 'text-theme-primary font-medium'
                                : ruleBadge.variant === 'info'
                                ? 'text-theme-info font-medium'
                                : ruleBadge.variant === 'success'
                                ? 'text-theme-success font-medium'
                                : 'text-theme-dim'
                            }`}
                            title={ruleBadge.title}
                          >
                            {ruleBadge.label}
                          </span>
                        </div>
                        <div className="p-3 grid grid-cols-1 md:grid-cols-2 gap-2.5">
                          {visibleGroupFixtures.map((fixture, idx) => (
                            <FixtureCard
                              key={`${fixture.id}_${idx}`}
                              fixture={fixture}
                              onSelectDetail={onSelectDetail}
                              isSelected={selectedFixtureId !== undefined && String(selectedFixtureId) === String(fixture.id)}
                              marketFilter={marketChoiceFilter as any}
                              onAddSelection={onAddSelection}
                              selectedMarketKey={selectedMarketByFixture?.get(fixture.id)}
                              selectedSelections={selectedMarketByFixture ? undefined : selectedSelections}
                            />
                          ))}
                        </div>
                        {showLeaguePagination && (
                          <PaginationBar
                            embedded
                            currentPage={safeGroupPage}
                            totalPages={totalGroupPages}
                            totalItems={totalGroupMatches}
                            startIndex={groupStartIdx + 1}
                            endIndex={Math.min(safeGroupPage * cardsPageSize, totalGroupMatches)}
                            pageSize={cardsPageSize}
                            onPageChange={(nextPage) =>
                              setCardsLeaguePages((prev) => ({
                                ...prev,
                                [group.headerKey]: nextPage,
                              }))
                            }
                            onPageSizeChange={(size) => {
                              setCardsPageSize(size);
                              setCardsLeaguePages({});
                            }}
                          />
                        )}
                      </>
                    )}
                  </div>
                </div>
              </div>
            );
          })}

          {safeCardsLeaguesPage < totalCardsLeaguePages && (
            <button
              type="button"
              onClick={() => setCardsLeaguesPage(safeCardsLeaguesPage + 1)}
              className="w-full min-h-10 px-4 rounded-xl border border-theme-subdued bg-theme-card text-sm font-semibold text-theme-main hover:bg-theme-subtle cursor-pointer transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
            >
              Load more leagues · {groupedByLeague.length - safeCardsLeaguesPage * cardsLeaguesPageSize} remaining
            </button>
          )}

          {groupedByLeague.length > 0 && (
            <PaginationBar
              currentPage={safeCardsLeaguesPage}
              totalPages={totalCardsLeaguePages}
              totalItems={groupedByLeague.length}
              startIndex={cardsLeagueStartDisplay}
              endIndex={cardsLeagueEndDisplay}
              pageSize={cardsLeaguesPageSize}
              pageSizeOptions={[5, 10, 20, 50]}
              itemLabel={groupedByLeague.length === 1 ? 'league' : 'leagues'}
              onPageChange={(nextPage) => {
                setCardsLeaguesPage(nextPage);
                cardsListTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }}
              onPageSizeChange={(size) => {
                setCardsLeaguesPageSize(size);
                setCardsLeaguesPage(1);
                cardsListTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }}
            />
          )}
        </div>
      ) : (
        <SimplifiedPredictionsWireframe
          fixtures={displayedFixtures}
          groups={activeGroups}
          leaguesCatalog={resolvedLeaguesCatalog}
          onSelectDetail={onSelectDetail}
          marketFilter={marketChoiceFilter as any}
          sortBy={sortBy}
          onSelectSortBy={onSelectSortBy}
          selectedFixtureId={selectedFixtureId}
          onAddSelection={onAddSelection}
          selectedMarketByFixture={selectedMarketByFixture}
          selectedSelections={selectedMarketByFixture ? undefined : selectedSelections}
          leaguePage={safeCardsLeaguesPage}
          onLeaguePageChange={setCardsLeaguesPage}
          leaguePageSize={cardsLeaguesPageSize}
          onLeaguePageSizeChange={(size) => {
            setCardsLeaguesPageSize(size);
            setCardsLeaguesPage(1);
          }}
          groupPages={cardsLeaguePages}
          onGroupPageChange={(headerKey, page) =>
            setCardsLeaguePages((prev) => ({ ...prev, [headerKey]: page }))
          }
          onGroupPagesReset={() => setCardsLeaguePages({})}
          groupPageSize={cardsPageSize}
          onGroupPageSizeChange={(size) => {
            setCardsPageSize(size);
            setCardsLeaguePages({});
          }}
        />
      )}

      <LeagueSelectorModal
        isOpen={isLeagueModalOpen}
        onClose={() => setIsLeagueModalOpen(false)}
        selectedLeague={selectedLeague}
        onSelectLeague={onSelectLeague}
        leagues={resolvedLeaguesCatalog}
        leagueRankings={leagueRankings}
        canonicalTopWinningCount={canonicalRankings.topWinningCount}
        canonicalMostLosingCount={canonicalRankings.mostLosingCount}
        isLoadDataEnabled={isLoadDataEnabled}
        isLoadDataBlocked={isLoadDataBlocked}
      />
    </div>
  );
});
