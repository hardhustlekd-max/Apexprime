import React, { useMemo, useState, useEffect, useRef, useCallback } from 'react';
import { Ban, Calendar, ChevronDown, Clock, Flame, Star, Trophy } from 'lucide-react';
import { BetSelection, cleanFixtureId, Fixture, LeagueGroupDTO, LeagueOptionDTO } from '../core/types.js';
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
  parseUpcomingMarketFilter,
  getFixtureProbabilityForFilter,
  matchesProbabilityRange,
} from '../core/marketEvaluator.js';
import {
  PopularMarketEntry,
  getTopPopularMarkets,
  subscribeMarketActivity,
} from '../core/marketActivity.js';
import {
  isFavoriteLeagueMatch,
  isLeagueFavorited,
  matchesAnyFavoriteLeague,
  toggleFavoriteLeague,
  useFavoriteLeagues,
} from '../core/favoriteLeagues.js';
import {
  matchesMostLosingLeagueRefs,
  matchesTopWinningLeagueRefs,
} from '../core/topWinningLeagues.js';
import {
  formatLeagueRuleBadge,
  resolveTierRuleFallback,
} from '../core/leagueRules.js';
import {
  Badge,
  Button,
  EmptyState,
  FavoriteStarButton,
  LoadingState,
  PaginationBar,
  SegmentedTabs,
  Select,
} from './ui/index.js';

interface FixturesListProps {
  fixtures: Fixture[];
  fixtureGroups?: LeagueGroupDTO[];
  totalDatabaseCount?: number;
  liveScores?: LiveScore[];
  liveFixtures?: Fixture[];
  liveGroups?: LeagueGroupDTO[];
  leaguesCatalog?: LeagueOptionDTO[];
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
  const setActiveScope = (next: 'UPCOMING' | 'LIVE' | 'HISTORY' | 'FILTERS') => {
    if (next === 'FILTERS') {
      setIsFilterOpen(true);
      return;
    }
    if (onSelectScope) onSelectScope(next as 'UPCOMING' | 'LIVE' | 'HISTORY');
    else setInternalScope(next as 'UPCOMING' | 'LIVE' | 'HISTORY');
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
    const fetchCatalog = (force = false) => {
      EngineService.getLeaguesCatalog(force).then((list) => {
        if (Array.isArray(list)) {
          setFetchedLeaguesCatalog(list);
        }
      });
    };
    fetchCatalog(isRefreshBump);
    const handlePerfUpdated = () => fetchCatalog(true);
    window.addEventListener('league-performance-updated', handlePerfUpdated);
    return () => {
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

  const compactMarketTabs = useMemo(
    () => [
      { key: 'MOST_LIKELY', label: 'All' },
      { key: 'POPULAR', label: 'Popular' },
      { key: '1X2', label: '1X2' },
      { key: 'OVER_UNDER', label: 'O/U' },
      { key: 'DOUBLE_CHANCE', label: 'DC / DNB' },
      { key: 'BTTS', label: 'BTTS' },
      { key: 'COMBOS', label: 'Combos' },
      { key: 'TEAM_GOALS', label: 'Team' },
      { key: 'SPECIALS', label: 'Specials' },
    ],
    []
  );

  const parsedMarketFilter = useMemo(
    () => parseUpcomingMarketFilter(marketChoiceFilter),
    [marketChoiceFilter]
  );

  const activeMarketTabKey =
    parsedMarketFilter.category === 'ALL'
      ? 'MOST_LIKELY'
      : parsedMarketFilter.category;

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
    const base =
      propLeaguesCatalog && propLeaguesCatalog.length > 0
        ? propLeaguesCatalog
        : fetchedLeaguesCatalog;
    const byCode = new Map<string, LeagueOptionDTO>();
    for (const l of base) {
      if (l?.code) {
        byCode.set(l.code.toLowerCase(), l);
      }
    }
    const addFromFixture = (f: Fixture) => {
      if (!f?.league || !f?.leagueName) return;
      const code = String(f.league).trim();
      const key = code.toLowerCase();
      if (!byCode.has(key)) {
        const raw = String(f.leagueName).trim();
        const colonIdx = raw.indexOf(':');
        const name = colonIdx > 0 ? raw.slice(colonIdx + 1).trim() || raw : raw;
        const country = colonIdx > 0 ? raw.slice(0, colonIdx).trim() : (f.stage || 'Global');
        byCode.set(key, { code, name, country });
      }
    };
    for (const f of fixtures) addFromFixture(f);
    for (const f of propLiveFixtures) addFromFixture(f);
    return Array.from(byCode.values());
  }, [propLeaguesCatalog, fetchedLeaguesCatalog, fixtures, propLiveFixtures]);

  const topWinningLeagues = useMemo(
    () => resolvedLeaguesCatalog.filter((l) => l.isTopWinning),
    [resolvedLeaguesCatalog]
  );

  const mostLosingLeagues = useMemo(
    () => resolvedLeaguesCatalog.filter((l) => l.isMostLosing),
    [resolvedLeaguesCatalog]
  );

  const rankedLeaguesPool = useMemo(
    () => resolvedLeaguesCatalog.filter((l) => l.isTopWinning || l.isMostLosing),
    [resolvedLeaguesCatalog]
  );

  const rankedLeagueByCode = useMemo(() => {
    const map = new Map<string, LeagueOptionDTO>();
    for (const l of rankedLeaguesPool) {
      if (l.code) map.set(l.code.trim().toLowerCase(), l);
      if (l.name) map.set(l.name.trim().toLowerCase(), l);
    }
    return map;
  }, [rankedLeaguesPool]);

  const resolveGroupRanking = useCallback((leagueKey: string, leagueName: string, subDivision?: string): LeagueOptionDTO | null => {
    if (rankedLeaguesPool.length === 0) return null;
    const direct =
      rankedLeagueByCode.get(leagueKey.trim().toLowerCase()) ||
      rankedLeagueByCode.get(leagueName.trim().toLowerCase()) ||
      (subDivision ? rankedLeagueByCode.get(subDivision.trim().toLowerCase()) : undefined);
    if (direct) return direct;
    return (
      rankedLeaguesPool.find((l) =>
        isFavoriteLeagueMatch(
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

    if (selectedLeague === 'EXCLUDE_LOSING' && mostLosingLeagues.length > 0) {
      list = list.filter((f) => !matchesMostLosingLeagueRefs(f.league, f.leagueName, mostLosingLeagues));
    } else if (selectedLeague === 'TOP_WINNING' && topWinningLeagues.length > 0) {
      list = list.filter((f) => matchesTopWinningLeagueRefs(f.league, f.leagueName, topWinningLeagues));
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
    mostLosingLeagues,
    topWinningLeagues,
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

  const cardsLeagueStartIdx = (safeCardsLeaguesPage - 1) * cardsLeaguesPageSize;
  const paginatedCardsLeagues = useMemo(() => {
    return groupedByLeague.slice(cardsLeagueStartIdx, cardsLeagueStartIdx + cardsLeaguesPageSize);
  }, [groupedByLeague, cardsLeagueStartIdx, cardsLeaguesPageSize]);

  const cardsGroupMetaByHeaderKey = useMemo(() => {
    const meta = new Map<
      string,
      {
        isFavLeague: boolean;
        groupRanking: LeagueOptionDTO | null;
        ruleBadge: ReturnType<typeof formatLeagueRuleBadge>;
        ruleBadgeVariant: Exclude<ReturnType<typeof formatLeagueRuleBadge>['variant'], 'neutral'> | 'default';
      }
    >();
    for (const group of paginatedCardsLeagues) {
      const isFavLeague = isLeagueFavorited(group.leagueKey, group.leagueName, favorites);
      const groupRanking = resolveGroupRanking(group.leagueKey, group.leagueName, group.subDivision);
      const groupRule =
        group.fixtures.find((f) => f.prediction?.leagueRuleContext)?.prediction?.leagueRuleContext ||
        resolveTierRuleFallback(group.leagueKey, group.leagueName, group.subDivision);
      const ruleBadge = formatLeagueRuleBadge(groupRule);
      const ruleBadgeVariant = ruleBadge.variant === 'neutral' ? 'default' : ruleBadge.variant;
      meta.set(group.headerKey, {
        isFavLeague,
        groupRanking,
        ruleBadge,
        ruleBadgeVariant,
      });
    }
    return meta;
  }, [paginatedCardsLeagues, favorites, resolveGroupRanking]);

  const cardsLeagueStartDisplay = groupedByLeague.length === 0 ? 0 : cardsLeagueStartIdx + 1;
  const cardsLeagueEndDisplay = Math.min(
    safeCardsLeaguesPage * cardsLeaguesPageSize,
    groupedByLeague.length
  );

  const activeFilterCount = useMemo(() => {
    let count = 0;
    if (selectedLeague !== 'ALL') count++;
    if (canonicalDateFilter !== 'TODAY') count++;
    if (canonicalDateFilter === 'TODAY' && normalizedKickoffWindow !== 'ALL') count++;
    if (searchQuery.trim().length > 0) count++;
    if (marketChoiceFilter !== 'MOST_LIKELY') count++;
    if (sortBy && sortBy !== 'DEFAULT') count++;
    if (probabilityRange !== 'ALL') count++;
    return count;
  }, [selectedLeague, canonicalDateFilter, normalizedKickoffWindow, searchQuery, marketChoiceFilter, sortBy, probabilityRange]);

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
        count: liveScores && liveScores.length > 0 ? liveScores.length : undefined,
      },
      {
        id: 'HISTORY' as const,
        label: 'History',
        buttonId: 'subtab-history-btn',
      },
      {
        id: 'FILTERS' as const,
        label: activeFilterCount > 0 ? `Filters (${activeFilterCount})` : 'Filters',
        buttonId: 'subtab-filters-btn',
        count: activeFilterCount > 0 ? activeFilterCount : undefined,
      },
    ],
    [liveScores, activeFilterCount]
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
      {/* 7-Day Selector Bar */}
      <div className="grid grid-cols-7 gap-1 items-center justify-items-center w-full">
        {calendarDays.map((cd) => {
          const isSelected =
            resolvedDateFilter.kind === 'SINGLE' && resolvedDateFilter.dayIndex === cd.index;
          const isInRange =
            resolvedDateFilter.kind === 'RANGE' &&
            cd.dateStr >= resolvedDateFilter.startDate &&
            cd.dateStr <= resolvedDateFilter.endDate;

          return (
            <button
              key={cd.dateStr}
              type="button"
              onClick={() => handleSelectDateFilter(cd.filterKey)}
              aria-pressed={isSelected || isInRange}
              title={cd.fullLabel}
              className={`w-full max-w-[2.5rem] h-[2.375rem] flex flex-col items-center justify-center transition-[background-color,color,transform] duration-150 cursor-pointer active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent rounded-xl bg-transparent hover:bg-theme-subtle`}
            >
              <span
                className={`text-base font-semibold tabular-nums leading-none tracking-[-0.01em] ${
                  isSelected || isInRange
                    ? 'text-theme-primary font-bold'
                    : 'text-theme-main'
                }`}
              >
                {cd.dayNum}
              </span>
              <span
                className={`text-2xs font-medium leading-none mt-1 ${
                  isSelected || isInRange
                    ? 'text-theme-primary font-semibold'
                    : 'text-theme-sub'
                }`}
              >
                {cd.dayTwoLetter}
              </span>
            </button>
          );
        })}
      </div>

      {/* Scope Sub-Tabs & Filters Bar */}
      <div>
        <SegmentedTabs
          items={scopeTabs}
          value={activeScope}
          onChange={(val) => setActiveScope(val)}
          variant="card"
          size="sm"
          className="min-w-0 w-full"
          ariaLabel="Match scope and filters"
        />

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
          topWinningCount={topWinningLeagues.length}
          mostLosingCount={mostLosingLeagues.length}
        />
      </div>

      {/* League Quick Toggles + Market Filter Tabs Strip */}
      <div className="space-y-2">
        {(topWinningLeagues.length > 0 ||
          mostLosingLeagues.length > 0 ||
          favorites.length > 0 ||
          selectedLeague === 'TOP_WINNING' ||
          selectedLeague === 'EXCLUDE_LOSING' ||
          selectedLeague === 'FAVORITES') && (
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            {(topWinningLeagues.length > 0 || selectedLeague === 'TOP_WINNING') && (
              <button
                type="button"
                onClick={() =>
                  onSelectLeague(selectedLeague === 'TOP_WINNING' ? 'ALL' : 'TOP_WINNING')
                }
                aria-pressed={selectedLeague === 'TOP_WINNING'}
                title={
                  selectedLeague === 'TOP_WINNING'
                    ? 'Show all leagues'
                    : 'Filter by Top Winning Leagues from Prediction History'
                }
                className={`h-[1.95rem] px-3 rounded-xl text-xs whitespace-nowrap shrink-0 cursor-pointer transition-colors duration-150 inline-flex items-center gap-1.5 border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  selectedLeague === 'TOP_WINNING'
                    ? 'bg-theme-primary-subtle border-theme-accent text-theme-primary font-semibold'
                    : 'bg-theme-card border-theme-subdued text-theme-sub hover:text-theme-main hover:bg-theme-subtle font-medium'
                }`}
              >
                <Trophy
                  strokeWidth={2}
                  className={`w-3 h-3 shrink-0 ${
                    selectedLeague === 'TOP_WINNING' ? 'text-theme-primary' : 'text-theme-success'
                  }`}
                />
                <span>Top Winning</span>
                <span className="tabular-nums opacity-75">({topWinningLeagues.length})</span>
              </button>
            )}
            {(mostLosingLeagues.length > 0 || selectedLeague === 'EXCLUDE_LOSING') && (
              <button
                type="button"
                onClick={() =>
                  onSelectLeague(selectedLeague === 'EXCLUDE_LOSING' ? 'ALL' : 'EXCLUDE_LOSING')
                }
                aria-pressed={selectedLeague === 'EXCLUDE_LOSING'}
                title={
                  selectedLeague === 'EXCLUDE_LOSING'
                    ? 'Show all leagues'
                    : 'Exclude Most Losing Leagues from Prediction History'
                }
                className={`h-[1.95rem] px-3 rounded-xl text-xs whitespace-nowrap shrink-0 cursor-pointer transition-colors duration-150 inline-flex items-center gap-1.5 border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  selectedLeague === 'EXCLUDE_LOSING'
                    ? 'bg-theme-primary-subtle border-theme-accent text-theme-primary font-semibold'
                    : 'bg-theme-card border-theme-subdued text-theme-sub hover:text-theme-main hover:bg-theme-subtle font-medium'
                }`}
              >
                <Ban
                  strokeWidth={2}
                  className={`w-3 h-3 shrink-0 ${
                    selectedLeague === 'EXCLUDE_LOSING' ? 'text-theme-primary' : 'text-theme-danger'
                  }`}
                />
                <span>Exclude Losing</span>
                <span className="tabular-nums opacity-75">({mostLosingLeagues.length})</span>
              </button>
            )}
            {(favorites.length > 0 || selectedLeague === 'FAVORITES') && (
              <button
                type="button"
                onClick={() =>
                  onSelectLeague(selectedLeague === 'FAVORITES' ? 'ALL' : 'FAVORITES')
                }
                aria-pressed={selectedLeague === 'FAVORITES'}
                title={
                  selectedLeague === 'FAVORITES'
                    ? 'Show all leagues'
                    : 'Filter by favorite leagues'
                }
                className={`h-[1.95rem] px-3 rounded-xl text-xs whitespace-nowrap shrink-0 cursor-pointer transition-colors duration-150 inline-flex items-center gap-1.5 border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  selectedLeague === 'FAVORITES'
                    ? 'bg-theme-primary-subtle border-theme-accent text-theme-primary font-semibold'
                    : 'bg-theme-card border-theme-subdued text-theme-sub hover:text-theme-main hover:bg-theme-subtle font-medium'
                }`}
              >
                <Star
                  strokeWidth={1.9}
                  className="w-3 h-3 shrink-0 fill-current text-theme-primary"
                />
                <span>Favorites</span>
                <span className="tabular-nums opacity-75">({favorites.length})</span>
              </button>
            )}
          </div>
        )}
        <div
          role="tablist"
          aria-label="Market filter categories"
          className="w-full min-w-0 flex items-center gap-0.5 overflow-x-auto no-scrollbar p-[0.1875rem] bg-theme-subtle border border-theme-subdued rounded-xl"
        >
            {compactMarketTabs.map((tab) => {
              const isTabActive = activeMarketTabKey === tab.key;
              const isPopularTab = tab.key === 'POPULAR';
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={isTabActive}
                  onClick={() => setMarketChoiceFilter(tab.key)}
                  title={
                    isPopularTab
                      ? `Prioritize top 3 markets: ${popularMarkets.map((p) => p.shortLabel).join(', ')}`
                      : undefined
                  }
                  className={`h-[1.75rem] px-2.5 rounded-lg text-xs whitespace-nowrap shrink-0 cursor-pointer transition-[background-color,color,box-shadow] duration-150 inline-flex items-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                    isTabActive
                      ? 'bg-theme-card text-theme-main border border-theme-subdued shadow-theme-sm font-semibold'
                      : 'border border-transparent text-theme-dim hover:text-theme-main font-medium'
                  }`}
                >
                  <span>{tab.label}</span>
                </button>
              );
            })}
        </div>

        {activeScope === 'UPCOMING' && canonicalDateFilter === 'TODAY' && (
          <div className="flex items-center justify-between gap-2 flex-wrap px-3 py-1.5 rounded-xl bg-theme-card border border-theme-subdued">
            <label
              htmlFor="upcoming-today-kickoff-window"
              className="text-xs font-medium text-theme-sub inline-flex items-center gap-1.5 shrink-0"
            >
              <Clock className="w-3.5 h-3.5 text-theme-primary shrink-0" />
              <span>Today&apos;s kickoff</span>
            </label>
            <div className="flex items-center gap-2 min-w-0 flex-1 sm:flex-initial justify-end">
              <Select
                id="upcoming-today-kickoff-window"
                selectSize="xs"
                surface="subtle"
                value={normalizedKickoffWindow}
                onChange={(e) => setKickoffWindow(normalizeKickoffWindowFilter(e.target.value))}
                aria-label="Filter today's upcoming matches by kickoff window"
                containerClassName="min-w-[9.75rem] max-w-full"
                options={KICKOFF_WINDOW_OPTIONS.map((opt) => ({
                  value: opt.key,
                  label: opt.label,
                }))}
              />
              {normalizedKickoffWindow !== 'ALL' && (
                <button
                  type="button"
                  onClick={() => setKickoffWindow('ALL')}
                  className="text-xs font-medium text-theme-danger hover:underline cursor-pointer shrink-0 px-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                >
                  Reset
                </button>
              )}
            </div>
          </div>
        )}

        {activeMarketTabKey === 'POPULAR' && popularMarkets.length > 0 && (
          <div className="flex items-center gap-1.5 flex-wrap px-3 py-2 rounded-xl bg-theme-card border border-theme-subdued text-xs">
            <span className="text-xs font-medium text-theme-dim inline-flex items-center gap-1 shrink-0">
              <Flame className="w-3.5 h-3.5 text-theme-warning" />
              <span>Top 3 active</span>
            </span>
            {popularMarkets.map((pm, idx) => (
              <button
                key={pm.key}
                type="button"
                onClick={() => setMarketChoiceFilter(pm.key)}
                title={`Filter strictly by #${idx + 1} ${pm.label}`}
                className="h-[1.5rem] px-2.5 rounded-lg bg-theme-subtle hover:bg-theme-card-elevated text-theme-main text-xs font-medium inline-flex items-center gap-1 cursor-pointer transition-colors tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
              >
                <span className="text-theme-primary font-semibold">#{idx + 1}</span>
                <span>{pm.shortLabel}</span>
                {pm.count > 0 && (
                  <span className="text-xs text-theme-dim font-normal">({pm.count})</span>
                )}
              </button>
            ))}
          </div>
        )}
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
          {groupedByLeague.length > 1 && (
            <div className="flex items-center justify-between px-1 py-0.5 text-xs text-theme-sub">
              <span className="font-normal tabular-nums">
                {groupedByLeague.length} competitions · {displayedFixtures.length}{' '}
                {displayedFixtures.length === 1 ? 'match' : 'matches'}
                {totalCardsLeaguePages > 1 ? ` · Page ${safeCardsLeaguesPage}/${totalCardsLeaguePages}` : ''}
              </span>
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
            const ruleBadgeVariant = cachedMeta.ruleBadgeVariant;

            return (
              <div key={group.headerKey} className="bg-theme-card border border-theme-subdued rounded-2xl overflow-hidden">
                <div
                  className={`w-full min-h-[2.5rem] flex items-center justify-between gap-2 px-3.5 py-2 transition-colors select-none ${
                    isCollapsed ? 'bg-transparent hover:bg-theme-subtle/50' : 'bg-theme-card border-b border-theme-subdued'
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
                    className="flex-1 min-w-0 flex items-center justify-between gap-2 text-left cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <span
                        className={`font-semibold text-xs leading-snug tracking-[-0.01em] text-theme-main ${
                          isCollapsed ? 'truncate' : 'break-words'
                        }`}
                        title={group.leagueName}
                      >
                        {group.leagueName}
                      </span>
                      {group.subDivision && group.subDivision !== group.leagueName && (
                        <span className="text-2xs font-normal text-theme-sub truncate hidden sm:inline">
                          · {group.subDivision}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                      {groupRanking?.isTopWinning && groupRanking.topWinningRank !== undefined ? (
                        <Badge
                          variant="success"
                          size="xs"
                          title={`Top Winning League #${groupRanking.topWinningRank} (${groupRanking.historyWinRate ?? 0}% win · ${groupRanking.historyWon ?? 0}W-${groupRanking.historyLost ?? 0}L)`}
                        >
                          <span className="sm:hidden">Top #{groupRanking.topWinningRank}</span>
                          <span className="hidden sm:inline">
                            Top #{groupRanking.topWinningRank} · {groupRanking.historyWinRate ?? 0}%
                          </span>
                        </Badge>
                      ) : groupRanking?.isMostLosing && groupRanking.mostLosingRank !== undefined ? (
                        <Badge
                          variant="danger"
                          size="xs"
                          title={`Most Losing League #${groupRanking.mostLosingRank} (${groupRanking.historyLossRate ?? 0}% loss · ${groupRanking.historyWon ?? 0}W-${groupRanking.historyLost ?? 0}L)`}
                        >
                          <span className="sm:hidden">Risk #{groupRanking.mostLosingRank}</span>
                          <span className="hidden sm:inline">
                            Losing #{groupRanking.mostLosingRank} · {groupRanking.historyLossRate ?? 0}%
                          </span>
                        </Badge>
                      ) : null}
                      <Badge variant={ruleBadgeVariant} size="xs" title={ruleBadge.title}>
                        <span className="sm:hidden">{ruleBadge.shortTag}</span>
                        <span className="hidden sm:inline">{ruleBadge.label}</span>
                      </Badge>
                      <span className="h-[1.25rem] min-w-[1.375rem] px-1.5 rounded-md bg-theme-subtle text-theme-sub text-2xs font-medium tabular-nums flex items-center justify-center">
                        {totalGroupMatches}
                      </span>
                      <span className="text-2xs font-normal text-theme-sub hidden sm:inline">
                        {isCollapsed ? 'Expand' : 'Collapse'}
                      </span>
                      <ChevronDown
                        className={`w-3.5 h-3.5 shrink-0 transition-transform duration-200 ${
                          isCollapsed ? 'rotate-0 text-theme-sub' : 'rotate-180 text-theme-primary'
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
        />
      )}

      <LeagueSelectorModal
        isOpen={isLeagueModalOpen}
        onClose={() => setIsLeagueModalOpen(false)}
        selectedLeague={selectedLeague}
        onSelectLeague={onSelectLeague}
        leagues={resolvedLeaguesCatalog}
        isLoadDataEnabled={isLoadDataEnabled}
        isLoadDataBlocked={isLoadDataBlocked}
      />
    </div>
  );
});
