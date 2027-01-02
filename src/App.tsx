import { useState, useEffect, useCallback, useMemo, useRef, useTransition, lazy, Suspense } from 'react';
import { Header } from './components/Header.js';
import { DesktopSidebar } from './components/DesktopSidebar.js';
import { FixturesList } from './components/FixturesList.js';
import { DailyFeaturedTip } from './components/DailyFeaturedTip.js';
import { LeagueStandings } from './components/LeagueStandings.js';
import { clearMatchDetailMemoryCache } from './components/matchDetail/matchDetailHelpers.js';
import { ErrorLogModal } from './components/ErrorLogModal.js';
import { BottomNavDock } from './components/BottomNavDock.js';
import { SyncLockOverlay } from './components/SyncLockOverlay.js';
import { BetSlipDrawer } from './components/BetSlipDrawer.js';
import { Onboarding, hasSeenOnboarding } from './components/Onboarding.js';
import { FloatingBetSlipButton } from './components/FloatingBetSlipButton.js';
import { PublicLandingPage } from './components/PublicLandingPage.js';
import { AccountManagementModal } from './components/AccountManagementModal.js';

// perf/free-tier: heavy views are code-split so the first load is mainly the
// Fixtures view. Each chunk loads on demand when its tab/drawer first opens
// (TeamProfileDrawer mounts always, so its chunk loads just after first paint
// rather than blocking it). Named exports are mapped to default for lazy().
const PredictionHistoryView = lazy(() =>
  import('./components/PredictionHistoryView.js').then((m) => ({ default: m.PredictionHistoryView }))
);
const MatchDetailView = lazy(() =>
  import('./components/MatchDetailDrawer.js').then((m) => ({ default: m.MatchDetailView }))
);
const MatchDetailDrawer = lazy(() =>
  import('./components/MatchDetailDrawer.js').then((m) => ({ default: m.MatchDetailDrawer }))
);
const SettingPage = lazy(() =>
  import('./components/SettingPage.js').then((m) => ({ default: m.SettingPage }))
);
const BetsView = lazy(() =>
  import('./components/BetsView.js').then((m) => ({ default: m.BetsView }))
);
const TeamProfileDrawer = lazy(() =>
  import('./components/TeamProfileDrawer.js').then((m) => ({ default: m.TeamProfileDrawer }))
);

function LazyViewFallback() {
  return <div className="flex items-center justify-center py-16 text-sm opacity-70">Loading…</div>;
}
import { TeamProfileProvider } from './core/teamProfileContext.js';
import { clearInMemoryAuthToken, useAuthSession } from './lib/authClient.js';
import { ACCOUNT_MANAGEMENT_ENABLED, PUBLIC_ACCESS_MODE } from './core/accessConfig.js';
import { LoadDataOverlayCard, PullToRefresh, SavedOverlayToast, Toast } from './components/ui/index.js';
import { flushAndSync, getLocalEngineSettings, initSyncEngine } from './services/syncEngine.js';
import {
  Fixture,
  LeagueGroupDTO,
  LeagueOptionDTO,
  LeaguePerformanceRankingsResponse,
  EngineSettings,
  ProviderStatus,
  BetSelection,
  SqliteGateState,
  ScrapingGateState,
  TeamSuggestionDTO,
  cleanFixtureId,
} from './core/types.js';
import {
  countFilteredLiveScores,
  getCanonicalLeagueRankingsSummary,
  matchesMostLosingLeagueRefs,
  matchesTopWinningLeagueRefs,
  syncCatalogWithPersistedRankings,
} from './core/topWinningLeagues.js';
import { getUtcDateStr, matchesResolvedDateFilter, resolveDateFilter } from './core/dateUtils.js';
import { resolveFixtureAlignment } from './core/feedParser.js';
import { LiveScore } from './providers/types.js';
import { EngineService } from './services/engineService.js';
import { SYNC_POLL_DEFAULTS } from './services/engineSyncHelpers.js';
import { TerminalLogEntry } from './services/loggerService.js';
import type { SyncJobState } from './services/syncJobService.js';
import { applyColorTheme, getActiveColorThemeId, setThemeMode, getSavedThemeMode } from './core/themeEngine.js';
import { ClientCache } from './core/clientCache.js';
import { logTabSwitch } from './core/dataCache.js';
import { useKeepAwakePoller } from './hooks/useKeepAwakePoller.js';
import {
  getRootWorkspaceState,
  saveRootWorkspaceState,
  getSavedWindowScrollY,
  initWorkspaceLifecycleListeners,
  useVisibilityPausedInterval,
  useMediaQuery,
} from './core/workspacePersistence.js';
import { OfflineIndicator } from './components/OfflineIndicator.js';
import {
  getPopularMarketKeys,
  recordMarketActivity,
  subscribeMarketActivity,
} from './core/marketActivity.js';
import {
  isLeagueFavorited,
  syncFavoriteLeaguesFromSettings,
  useFavoriteLeagues,
} from './core/favoriteLeagues.js';
import {
  getSharedBackNavigationCoordinator,
  NavViewSnapshot,
} from './core/mobileBackNavigation.js';

export default function App() {
  const { data: sessionData, isPending: rawIsAuthPending, refetch: refetchSession } = useAuthSession();
  const isAuthPending = ACCOUNT_MANAGEMENT_ENABLED ? rawIsAuthPending : false;
  const authUser = ACCOUNT_MANAGEMENT_ENABLED ? sessionData?.user || null : null;
  const currentSessionId = ACCOUNT_MANAGEMENT_ENABLED ? sessionData?.session?.id || null : null;
  const isAuthenticated = PUBLIC_ACCESS_MODE || Boolean(authUser);
  const isAdmin =
    PUBLIC_ACCESS_MODE ||
    String((authUser as { role?: string | null } | null)?.role || 'user').toLowerCase() === 'admin';

  const isDesktopViewport = useMediaQuery('(min-width: 1024px)');
  const [isAccountModalOpen, setIsAccountModalOpen] = useState<boolean>(false);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = getSavedThemeMode();
    return saved === 'light' ? 'light' : 'dark';
  });
  const [, startTransition] = useTransition();
  const [activeTab, setActiveTab] = useState<'FIXTURES' | 'ACCAS' | 'STANDINGS' | 'HISTORY' | 'BETS'>(() => {
    // Deep-linkable tabs (§4.1): #history etc. wins over the persisted tab.
    const hash = typeof window !== 'undefined' ? window.location.hash.replace('#', '').toUpperCase() : '';
    const byHash: Record<string, 'FIXTURES' | 'ACCAS' | 'STANDINGS' | 'HISTORY' | 'BETS'> = {
      TODAY: 'FIXTURES', FIXTURES: 'FIXTURES', TIPS: 'ACCAS', ACCAS: 'ACCAS',
      TABLE: 'STANDINGS', STANDINGS: 'STANDINGS', HISTORY: 'HISTORY', BETS: 'BETS',
    };
    return byHash[hash] ?? getRootWorkspaceState('activeTab', 'FIXTURES');
  });
  const [showOnboarding, setShowOnboarding] = useState<boolean>(() => !hasSeenOnboarding());
  const [isSlipOpen, setIsSlipOpen] = useState<boolean>(true);
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  // Bumped every time the History tab is opened, so the history view
  // revalidates in the background on open even though it stays mounted
  // between visits in some flows. (It used to be a constant 1, so the
  // view's open-effect could never fire twice.)
  const [historyOpenEpoch, setHistoryOpenEpoch] = useState<number>(1);
  // Same for Standings: it is keep-alive now (see the render below), so
  // an open-epoch bump is what triggers its background revalidation when
  // the user returns to it.
  const [standingsOpenEpoch, setStandingsOpenEpoch] = useState<number>(1);
  // Window scroll position per tab, so switching tabs and coming back
  // returns to where the user was instead of the top (or wherever the
  // other tab left the window).
  const tabScrollYRef = useRef<Partial<Record<string, number>>>({});

  const [activeScope, setActiveScope] = useState<'UPCOMING' | 'LIVE' | 'HISTORY'>(() =>
    getRootWorkspaceState('activeScope', 'UPCOMING')
  );
  const activeScopeRef = useRef(activeScope);
  activeScopeRef.current = activeScope;

  const handleSelectTab = useCallback(
    (tab: 'FIXTURES' | 'ACCAS' | 'STANDINGS' | 'HISTORY' | 'BETS') => {
      if (tab === activeTabRef.current) return;
      logTabSwitch(activeTabRef.current, tab);
      // Remember where the user was on the tab they are leaving.
      try {
        tabScrollYRef.current[activeTabRef.current] = window.scrollY || 0;
      } catch {}
      setVisitedTabs((prev) => {
        if (prev.has(tab)) return prev;
        const next = new Set(prev);
        next.add(tab);
        return next;
      });
      getSharedBackNavigationCoordinator().pushViewHistory({
        activeTab: activeTabRef.current,
        activeScope: activeScopeRef.current,
      });
      if (tab === 'HISTORY') {
        setHistoryOpenEpoch((v) => v + 1);
      }
      if (tab === 'STANDINGS') {
        setStandingsOpenEpoch((v) => v + 1);
      }
      activeTabRef.current = tab;
      try {
        const label = tab === 'FIXTURES' ? 'today' : tab.toLowerCase();
        window.history.replaceState(null, '', `#${label}`);
      } catch {}
      startTransition(() => {
        setActiveTab(tab);
      });
    },
    []
  );

  const handleSelectScope = useCallback(
    (scope: 'UPCOMING' | 'LIVE' | 'HISTORY') => {
      if (scope === activeScopeRef.current) return;
      getSharedBackNavigationCoordinator().pushViewHistory({
        activeTab: activeTabRef.current,
        activeScope: activeScopeRef.current,
      });
      activeScopeRef.current = scope;
      setActiveScope(scope);
    },
    []
  );

  useEffect(() => {
    const coordinator = getSharedBackNavigationCoordinator();
    coordinator.setRestoreViewHandler((snapshot: NavViewSnapshot) => {
      activeTabRef.current = snapshot.activeTab;
      activeScopeRef.current = snapshot.activeScope;
      startTransition(() => {
        setActiveTab(snapshot.activeTab);
        setActiveScope(snapshot.activeScope);
      });
    });
    return () => {
      coordinator.setRestoreViewHandler(null);
    };
  }, []);

  const [betSelections, setBetSelections] = useState<BetSelection[]>(() =>
    getRootWorkspaceState('betSelections', [])
  );

  const selectedMarketByFixture = useMemo<ReadonlyMap<string, string>>(() => {
    const map = new Map<string, string>();
    for (const s of betSelections) {
      map.set(s.fixtureId, s.marketKey);
    }
    return map;
  }, [betSelections]);

  const betSelectionsRef = useRef<BetSelection[]>(betSelections);
  betSelectionsRef.current = betSelections;

  const handleToggleSelection = useCallback((selection: BetSelection) => {
    const alreadyExists = betSelectionsRef.current.some(
      (s) => s.fixtureId === selection.fixtureId && s.marketKey === selection.marketKey
    );
    // Best-pick fix 1 — central backstop: never add a selection whose odds
    // are not real Melbet odds. A market with no Melbet price has no odds
    // at all (there is no fair-odds fallback anymore); settlement would
    // pay out at a fictional price. Removal (toggle-off) is always allowed,
    // so legacy selections stored before this flag existed can still be removed.
    if (!alreadyExists && selection.isMelbet !== true) {
      return;
    }
    if (!alreadyExists && selection.marketKey) {
      recordMarketActivity(selection.marketKey, 'BET_SLIP');
    }
    setBetSelections((prev) => {
      const exists = prev.some((s) => s.fixtureId === selection.fixtureId && s.marketKey === selection.marketKey);
      if (exists) {
        return prev.filter((s) => !(s.fixtureId === selection.fixtureId && s.marketKey === selection.marketKey));
      } else {
        const filtered = prev.filter((s) => s.fixtureId !== selection.fixtureId);
        return [...filtered, selection];
      }
    });
  }, []);

  const handleRemoveSelection = useCallback((fixtureId: string) => {
    setBetSelections((prev) => prev.filter((s) => s.fixtureId !== fixtureId));
  }, []);

  const handleClearSelections = useCallback(() => {
    setBetSelections([]);
  }, []);

  const [selectedLeague, setSelectedLeague] = useState<string>(() =>
    getRootWorkspaceState('selectedLeague', 'ALL')
  );
  const handleSelectLeague = useCallback((league: string) => {
    startTransition(() => {
      setSelectedLeague(league);
    });
  }, []);
  const [dateFilter, setDateFilter] = useState<string>(() => {
    const saved = getRootWorkspaceState('dateFilter', 'TODAY');
    const resolved = resolveDateFilter(saved);
    if (resolved.kind === 'SINGLE' && resolved.targetDate < getUtcDateStr(0)) {
      return 'TODAY';
    }
    return saved || 'TODAY';
  });
  const [marketChoiceFilter, setMarketChoiceFilter] = useState<string>(() =>
    getRootWorkspaceState('marketChoiceFilter', 'MOST_LIKELY')
  );
  const [popularMarkets, setPopularMarkets] = useState<string[]>(() => getPopularMarketKeys(3));
  const [searchQuery, setSearchQuery] = useState<string>(() =>
    getRootWorkspaceState('searchQuery', '')
  );
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState<string>(() =>
    getRootWorkspaceState('searchQuery', '')
  );
  const [viewMode, setViewMode] = useState<'WIREFRAME' | 'CARDS'>(() =>
    getRootWorkspaceState('viewMode', 'WIREFRAME')
  );
  // Keep-awake poller switch. Default ON; the server value (engine_settings
  // in the DB) wins on first settings load — see the effect below.
  const [keepAwake, setKeepAwake] = useState<boolean>(true);
  const [isLeagueModalOpen, setIsLeagueModalOpen] = useState<boolean>(() =>
    getRootWorkspaceState('isLeagueModalOpen', false)
  );
  const [sortBy, setSortBy] = useState<'DEFAULT' | 'PROB_DESC' | 'PROB_ASC' | 'HOME_DESC' | 'DRAW_DESC' | 'AWAY_DESC'>(() =>
    getRootWorkspaceState('sortBy', 'DEFAULT')
  );

  const initialFixturesSnapshotRef = useRef<ReturnType<typeof EngineService.getCachedQueryFixturesSnapshotSync> | undefined>(
    undefined
  );
  if (initialFixturesSnapshotRef.current === undefined) {
    initialFixturesSnapshotRef.current = EngineService.getCachedQueryFixturesSnapshotSync({
      league: selectedLeague,
      dateFilter: dateFilter || 'TODAY',
      search: debouncedSearchQuery,
      sortBy,
      marketFilter: marketChoiceFilter,
      popularMarkets: marketChoiceFilter === 'POPULAR' ? popularMarkets : undefined,
    });
  }
  const initialFixturesSnapshot = initialFixturesSnapshotRef.current;

  const [fixtures, setFixtures] = useState<Fixture[]>(() => initialFixturesSnapshot?.fixtures || []);
  const fixturesRef = useRef<Fixture[]>(fixtures);
  fixturesRef.current = fixtures;
  const [fixtureGroups, setFixtureGroups] = useState<LeagueGroupDTO[]>(
    () => initialFixturesSnapshot?.groups || []
  );
  const [totalDatabaseCount, setTotalDatabaseCount] = useState<number>(
    () => initialFixturesSnapshot?.totalDatabaseCount ?? initialFixturesSnapshot?.fixtures?.length ?? 0
  );
  const [leaguesCatalog, setLeaguesCatalog] = useState<LeagueOptionDTO[]>(
    () => EngineService.getCachedLeaguesCatalogSnapshotSync() || []
  );
  const [leagueRankings, setLeagueRankings] = useState<LeaguePerformanceRankingsResponse | null>(
    () => EngineService.getCachedLeaguePerformanceRankingsSnapshotSync()
  );
  const [isLoadingFixtures, setIsLoadingFixtures] = useState<boolean>(
    () => !(initialFixturesSnapshot && Array.isArray(initialFixturesSnapshot.fixtures) && initialFixturesSnapshot.fixtures.length > 0)
  );
  const favorites = useFavoriteLeagues();
  const hasHydratedSettingsFavsRef = useRef<boolean>(false);
  const lastSyncedFavKeyRef = useRef<string>('');

  const [settings, setSettings] = useState<EngineSettings | null>(null);
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [stats, setStats] = useState<{ totalMatches: number; totalTeams: number; leagues: any[]; upcomingCount?: number; predictionsCount?: number }>({
    totalMatches: 0,
    totalTeams: 0,
    leagues: [],
  });
  const [liveScores, setLiveScores] = useState<LiveScore[]>(
    () => EngineService.getCachedLiveScoresSnapshotSync() || []
  );
  const initialLiveSnapshot = EngineService.getCachedLiveFixturesSnapshotSync({
    league: selectedLeague,
    search: debouncedSearchQuery,
    sortBy,
    marketFilter: marketChoiceFilter,
    popularMarkets: marketChoiceFilter === 'POPULAR' ? popularMarkets : undefined,
  });
  const [liveFixtures, setLiveFixtures] = useState<Fixture[]>(
    () => initialLiveSnapshot?.fixtures || []
  );
  const liveFixturesRef = useRef<Fixture[]>(liveFixtures);
  liveFixturesRef.current = liveFixtures;
  const [liveGroups, setLiveGroups] = useState<LeagueGroupDTO[]>(
    () => initialLiveSnapshot?.groups || []
  );
  const [reportedLiveCount, setReportedLiveCount] = useState<number | null>(null);
  const [isLoadingLivePredictions, setIsLoadingLivePredictions] = useState<boolean>(false);

  // Modals & Detail (restored synchronously from persisted snapshot)
  const [selectedDetailFixture, setSelectedDetailFixture] = useState<Fixture | null>(() =>
    getRootWorkspaceState('selectedDetailFixture', null)
  );
  const [isMobileDetailOpen, setIsMobileDetailOpen] = useState<boolean>(() =>
    Boolean(
      getRootWorkspaceState('isMobileDetailOpen', false) &&
        getRootWorkspaceState('selectedDetailFixture', null)
    )
  );
  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(() =>
    getRootWorkspaceState('isSettingsOpen', false)
  );
  const [errorLogs, setErrorLogs] = useState<TerminalLogEntry[]>([]);
  const [isErrorLogModalOpen, setIsErrorLogModalOpen] = useState<boolean>(false);
  const [isLoadingErrorLogs, setIsLoadingErrorLogs] = useState<boolean>(false);
  const acknowledgedErrorIdsRef = useRef<Set<string>>(new Set());
  const lastErrorIdsSigRef = useRef<string>('');
  const lastLiveScoresSigRef = useRef<string>('');
  const [isSeeding] = useState<boolean>(false);
  const [isSyncingData, setIsSyncingData] = useState<boolean>(false);
  const [isCalculatingPredictions, setIsCalculatingPredictions] = useState<boolean>(false);
  const [activeSyncJob, setActiveSyncJob] = useState<SyncJobState | null>(null);
  const [dataRefreshVersion, setDataRefreshVersion] = useState<number>(0);
  // Phase 1 (§4.3): per-table refresh versions — a bet settling must not
  // invalidate fixtures, and standings must not invalidate history.
  const [betsRefreshVersion, setBetsRefreshVersion] = useState<number>(0);
  const [standingsRefreshVersion, setStandingsRefreshVersion] = useState<number>(0);
  const [historyRefreshVersion] = useState<number>(0);
  const [accasRefreshVersion, setAccasRefreshVersion] = useState<number>(0);
  // Phase 2 (§2.2): tabs visited this session — Fixtures + Bets stay
  // mounted-but-hidden once visited, so their state survives switching.
  const [visitedTabs, setVisitedTabs] = useState<Set<string>>(() => new Set(['FIXTURES']));
  const [sqliteGate, setSqliteGate] = useState<SqliteGateState | null>(null);
  const [scrapingGate, setScrapingGate] = useState<ScrapingGateState | null>(null);
  const [hasResolvedLoadDataGate, setHasResolvedLoadDataGate] = useState<boolean>(false);
  const [isTogglingLoadData, setIsTogglingLoadData] = useState<boolean>(false);
  const [uiReloadEpoch, setUiReloadEpoch] = useState<number>(0);
  const hasCheckedResumeJobRef = useRef<boolean>(false);
  const forceNextFixturesRefreshRef = useRef<boolean>(false);
  const loadDataGateEpochRef = useRef<number>(0);
  const lastCatalogRefreshVersionRef = useRef<number>(0);
  const skipFixturesRefreshVersionRef = useRef<number>(-1);
  const skipLiveRefreshVersionRef = useRef<number>(-1);
  const prevFixturesDataVersionRef = useRef<number>(0);
  const prevLiveDataVersionRef = useRef<number>(0);
  const hasUserSelectedDetailRef = useRef<boolean>(false);
  const hasValidatedInitialSelectionRef = useRef<boolean>(false);

  const isLoadDataEnabled = Boolean(hasResolvedLoadDataGate && sqliteGate?.enabled && scrapingGate?.enabled);
  const isLoadDataEnabledRef = useRef<boolean>(isLoadDataEnabled);
  isLoadDataEnabledRef.current = isLoadDataEnabled;
  const isLoadDataBlocked = Boolean(
    hasResolvedLoadDataGate && ((sqliteGate && !sqliteGate.enabled) || (scrapingGate && !scrapingGate.enabled))
  );
  const isProcessingActive = Boolean(
    isSyncingData ||
    isCalculatingPredictions ||
    (activeSyncJob && (activeSyncJob.status === 'RUNNING' || activeSyncJob.status === 'PENDING'))
  );
  const isDataInteractive = isLoadDataEnabled && !isProcessingActive;

  useEffect(() => {
    EngineService.setClientLoadDataEnabled(isLoadDataEnabled, hasResolvedLoadDataGate);
  }, [isLoadDataEnabled, hasResolvedLoadDataGate]);

  const fixturesCountRef = useRef<number>(0);
  fixturesCountRef.current = fixtures.length;
  const liveFixturesCountRef = useRef<number>(0);
  liveFixturesCountRef.current = liveFixtures.length;
  const upcomingAbortRef = useRef<AbortController | null>(null);
  const popularMarketsRef = useRef<string[]>(popularMarkets);
  popularMarketsRef.current = popularMarkets;
  const latestQueryParamsRef = useRef({
    selectedLeague,
    dateFilter,
    debouncedSearchQuery,
    sortBy,
    marketChoiceFilter,
  });
  latestQueryParamsRef.current = {
    selectedLeague,
    dateFilter,
    debouncedSearchQuery,
    sortBy,
    marketChoiceFilter,
  };

  useEffect(() => {
    return subscribeMarketActivity(() => {
      setPopularMarkets(getPopularMarketKeys(3));
    });
  }, []);

  const handleSelectMarketChoiceFilter = useCallback((nextFilter: string) => {
    const normalized = String(nextFilter || 'MOST_LIKELY').trim().toUpperCase();
    setMarketChoiceFilter(normalized);
    if (normalized !== 'MOST_LIKELY' && normalized !== 'ALL' && normalized !== 'POPULAR') {
      const isCategory = [
        '1X2',
        'OVER_UNDER',
        'DOUBLE_CHANCE',
        'BTTS',
        'COMBOS',
        'TEAM_GOALS',
        'SPECIALS',
      ].includes(normalized);
      recordMarketActivity(normalized, isCategory ? 'CATEGORY_FILTER' : 'SPECIFIC_FILTER');
    }
  }, []);

  const syncAbortControllerRef = useRef<AbortController | null>(null);
  const [notification, setNotification] = useState<{ message: string; type: 'success' | 'info' | 'danger' } | null>(null);
  const notificationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [savedOverlayMessage, setSavedOverlayMessage] = useState<string | null>(null);
  const savedOverlayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const triggerSavedOverlay = useCallback((message: string = 'Settings Saved') => {
    if (notificationTimerRef.current) {
      clearTimeout(notificationTimerRef.current);
      notificationTimerRef.current = null;
    }
    setNotification(null);
    if (savedOverlayTimerRef.current) {
      clearTimeout(savedOverlayTimerRef.current);
    }
    setSavedOverlayMessage(message);
    savedOverlayTimerRef.current = setTimeout(() => {
      setSavedOverlayMessage(null);
      savedOverlayTimerRef.current = null;
    }, 1800);
  }, []);

  useEffect(() => {
    return () => {
      if (savedOverlayTimerRef.current) {
        clearTimeout(savedOverlayTimerRef.current);
      }
      if (notificationTimerRef.current) {
        clearTimeout(notificationTimerRef.current);
      }
    };
  }, []);

  const isIgnoredHmrWebSocketError = useCallback((message: string, details?: any): boolean => {
    const msg = String(message || '').toLowerCase();
    const detailStr =
      typeof details === 'string'
        ? details.toLowerCase()
        : JSON.stringify(details || {}).toLowerCase();
    const combined = `${msg} ${detailStr}`;
    return (
      combined.includes('/@vite/client') ||
      combined.includes('websocket closed without opened') ||
      combined.includes('failed to connect to websocket') ||
      (combined.includes('websocket') && combined.includes('vite')) ||
      combined.includes('application failed to respond') ||
      combined.includes('bad gateway') ||
      combined.includes('data fetch http 502') ||
      combined.includes('data fetch http 503') ||
      combined.includes('data fetch http 504') ||
      combined.includes('server temporarily reconnecting')
    );
  }, []);

  const checkForNewErrorLogs = useCallback(async (silent = false) => {
    if (!isAuthenticated || !isAdmin) return;
    try {
      if (!silent) {
        setIsLoadingErrorLogs(true);
      }
      const rawErrs = await EngineService.getErrorLogs(50);
      if (!Array.isArray(rawErrs)) return;
      const errs = rawErrs.filter((e) => !isIgnoredHmrWebSocketError(e.message, e.details));
      const nextSig = errs.map((e) => e.id || `${e.timestamp}:${e.message}`).join('|');
      if (nextSig !== lastErrorIdsSigRef.current) {
        lastErrorIdsSigRef.current = nextSig;
        setErrorLogs(errs);
      }
      const hasUnacknowledged = errs.some((e) => e.id && !acknowledgedErrorIdsRef.current.has(e.id));
      if (hasUnacknowledged) {
        setIsErrorLogModalOpen(true);
      }
    } catch {
      // Ignore background error polling network hiccups
    } finally {
      if (!silent) {
        setIsLoadingErrorLogs(false);
      }
    }
  }, [isAuthenticated, isAdmin, isIgnoredHmrWebSocketError]);

  const handleDismissErrorLogModal = useCallback(() => {
    for (const err of errorLogs) {
      if (err.id) acknowledgedErrorIdsRef.current.add(err.id);
    }
    setIsErrorLogModalOpen(false);
  }, [errorLogs]);

  const showNotification = useCallback((message: string, type: 'success' | 'info' | 'danger' = 'success') => {
    if (savedOverlayTimerRef.current) {
      clearTimeout(savedOverlayTimerRef.current);
      savedOverlayTimerRef.current = null;
    }
    setSavedOverlayMessage(null);
    if (notificationTimerRef.current) {
      clearTimeout(notificationTimerRef.current);
    }
    setNotification({ message, type });
    notificationTimerRef.current = setTimeout(() => {
      setNotification(null);
      notificationTimerRef.current = null;
    }, 2600);
  }, []);

  const handleAddComboSelections = useCallback((items: BetSelection[]) => {
    for (const item of items) {
      if (item.marketKey) {
        recordMarketActivity(item.marketKey, 'BET_SLIP');
      }
    }
    setBetSelections((prev) => {
      const incomingMap = new Map(items.map((item) => [item.fixtureId, item]));
      const merged = prev.filter((s) => !incomingMap.has(s.fixtureId));
      return [...merged, ...items];
    });
    showNotification(`Added ${items.length}-Fold Combo to Bet Slip`, 'success');
  }, [showNotification]);

  const [overlayTopLayer, setOverlayTopLayer] = useState<'MATCH' | 'TEAM'>('MATCH');

  const handleSelectFixture = useCallback((f: Fixture, options?: { openModal?: boolean }) => {
    hasUserSelectedDetailRef.current = true;
    const cleanId = cleanFixtureId(f.id);
    const existingRich =
      fixturesRef.current.find(
        (item) => item.id === f.id || (cleanId && cleanFixtureId(item.id) === cleanId)
      ) ||
      liveFixturesRef.current.find(
        (item) => item.id === f.id || (cleanId && cleanFixtureId(item.id) === cleanId)
      );
    const resolvedFixture = existingRich && !f.prediction && !f.markets ? existingRich : f;
    setSelectedDetailFixture(resolvedFixture);
    const isSmallScreen = typeof window !== 'undefined' && window.innerWidth < 1024;
    if (isSmallScreen || activeTabRef.current !== 'FIXTURES' || options?.openModal) {
      setIsMobileDetailOpen(true);
      setOverlayTopLayer('MATCH');
    }
  }, []);

  const handleOpenDetailModal = useCallback(
    (f: Fixture) => handleSelectFixture(f, { openModal: true }),
    [handleSelectFixture]
  );

  // Pre-select first/best fixture and keep selectedDetailFixture in sync when SQLite predictions reload
  useEffect(() => {
    if (fixtures.length === 0 && liveFixtures.length === 0) return;
    setSelectedDetailFixture((prev) => {
      if (!prev && fixtures.length > 0) {
        hasValidatedInitialSelectionRef.current = true;
        const highValue = fixtures.find((f) => f.prediction && f.prediction.homeWinProb >= 0.55);
        return highValue || fixtures.find((f) => Boolean(f.prediction)) || fixtures[0];
      }
      if (!prev) return prev;
      const cleanPrevId = cleanFixtureId(prev.id);
      const updated =
        fixtures.find((f) => f.id === prev.id || (cleanPrevId && cleanFixtureId(f.id) === cleanPrevId)) ||
        liveFixtures.find((f) => f.id === prev.id || (cleanPrevId && cleanFixtureId(f.id) === cleanPrevId)) ||
        liveFixtures.find((f) => {
          const align = resolveFixtureAlignment(prev.homeTeam, prev.awayTeam, f.homeTeam, f.awayTeam);
          return align.matched && align.isHomeFixture;
        });
      if (updated) {
        hasValidatedInitialSelectionRef.current = true;
        const isUnchanged =
          prev.id === updated.id &&
          prev.status === updated.status &&
          prev.minute === updated.minute &&
          prev.score?.home === updated.score?.home &&
          prev.score?.away === updated.score?.away &&
          Boolean(prev.prediction) === Boolean(updated.prediction) &&
          (prev.marketOdds?.fetchedAt || '') === (updated.marketOdds?.fetchedAt || '') &&
          (prev.markets?.length ?? 0) === (updated.markets?.length ?? 0);
        return isUnchanged ? prev : { ...updated, id: prev.id };
      }
      // Replace stale restored fixture from a previous day on initial startup load
      if (!hasValidatedInitialSelectionRef.current && !hasUserSelectedDetailRef.current && fixtures.length > 0) {
        hasValidatedInitialSelectionRef.current = true;
        const highValue = fixtures.find((f) => f.prediction && f.prediction.homeWinProb >= 0.55);
        return highValue || fixtures.find((f) => Boolean(f.prediction)) || fixtures[0];
      }
      hasValidatedInitialSelectionRef.current = true;
      return prev;
    });
  }, [fixtures, liveFixtures]);

  // Synchronize selectedDetailFixture live scores and in-play minutes as liveScores poll updates
  useEffect(() => {
    if (!selectedDetailFixture || liveScores.length === 0) return;

    const selCleanId = cleanFixtureId(selectedDetailFixture.id);
    const selHome = selectedDetailFixture.homeTeam.trim().toLowerCase();
    const selAway = selectedDetailFixture.awayTeam.trim().toLowerCase();

    const matchedScore = liveScores.find((ls) => {
      const lsCleanId = cleanFixtureId(ls.fixtureId);
      if (lsCleanId && selCleanId && (lsCleanId === selCleanId || lsCleanId.includes(selCleanId) || selCleanId.includes(lsCleanId))) {
        return true;
      }
      const lsHome = ls.homeTeam.trim().toLowerCase();
      const lsAway = ls.awayTeam.trim().toLowerCase();
      if (
        (lsHome === selHome && lsAway === selAway) ||
        (lsHome.includes(selHome) && lsAway.includes(selAway)) ||
        (selHome.includes(lsHome) && selAway.includes(lsAway))
      ) {
        return true;
      }
      const align = resolveFixtureAlignment(selectedDetailFixture.homeTeam, selectedDetailFixture.awayTeam, ls.homeTeam, ls.awayTeam);
      return align.matched && align.isHomeFixture;
    });

    if (matchedScore) {
      const isFinished = matchedScore.status === 'FINISHED';
      const liveStatus = isFinished ? 'FINISHED' : 'LIVE';
      const newScore = { home: matchedScore.homeScore, away: matchedScore.awayScore };
      const newMinute = matchedScore.minute;

      setSelectedDetailFixture((prev) => {
        if (!prev) return prev;
        if (
          prev.status === liveStatus &&
          prev.minute === newMinute &&
          prev.score?.home === newScore.home &&
          prev.score?.away === newScore.away
        ) {
          return prev;
        }
        return {
          ...prev,
          status: liveStatus,
          minute: newMinute,
          score: newScore,
        };
      });
    }
  }, [liveScores, selectedDetailFixture?.id, selectedDetailFixture?.homeTeam, selectedDetailFixture?.awayTeam]);

  const clearAllUiData = useCallback(() => {
    upcomingAbortRef.current?.abort();
    clearMatchDetailMemoryCache();
    EngineService.clearTeamProfileCache();
    lastLiveScoresSigRef.current = '';
    setFixtures([]);
    setFixtureGroups([]);
    setTotalDatabaseCount(0);
    setLeaguesCatalog([]);
    setLeagueRankings(null);
    setLiveScores([]);
    setLiveFixtures([]);
    setLiveGroups([]);
    setReportedLiveCount(null);
    setSelectedDetailFixture(null);
    setIsMobileDetailOpen(false);
    setBetSelections([]);
    setSearchQuery('');
    setDebouncedSearchQuery('');
    setStats({ totalMatches: 0, totalTeams: 0, leagues: [], upcomingCount: 0, predictionsCount: 0 });
    setIsLoadingFixtures(false);
    setIsLoadingLivePredictions(false);
    setUiReloadEpoch((v) => v + 1);
  }, []);

  const handleResetAndSyncData = async (resetData?: boolean) => {
    if (!isLoadDataEnabled) {
      showNotification('Turn on Load Data first before syncing fixtures.', 'info');
      return;
    }
    if (isSyncingData || isCalculatingPredictions) return;
    const shouldReset = resetData === true;
    syncAbortControllerRef.current?.abort();
    const controller = new AbortController();
    syncAbortControllerRef.current = controller;

    try {
      if (shouldReset) {
        clearAllUiData();
        await ClientCache.clearDynamicData().catch(() => {});
      }
      setIsSyncingData(true);
      setActiveSyncJob({
        id: '',
        status: 'RUNNING',
        jobType: 'FULL',
        progress: 5,
        currentStep: shouldReset
          ? 'Clearing dynamic cache and initializing Full Data Sync...'
          : 'Connecting Flashscore live scraper and initializing Full Data Sync...',
        stepIndex: 1,
        totalSteps: 4,
        matchesCount: 0,
        upcomingCount: 0,
        predictionsCount: 0,
        historicalPredictionsCount: 0,
        livePredictionsCount: 0,
        startTime: Date.now(),
        lastUpdatedAt: Date.now(),
      });
      if (controller.signal.aborted) return;

      showNotification(
        shouldReset ? 'Resetting existing data and starting Full Data Sync...' : 'Starting Full Data Sync...',
        'info'
      );

      const res = await EngineService.resetAndSyncDatabase(
        (job) => {
          if (!controller.signal.aborted) {
            setActiveSyncJob(job);
          }
        },
        controller.signal,
        { resetData: shouldReset }
      );

      if (controller.signal.aborted || res.cancelled) {
        showNotification('Full Data Sync cancelled.', 'info');
        return;
      }

      if (res.success) {
        setActiveSyncJob((prev) =>
          prev
            ? {
                ...prev,
                status: 'RUNNING',
                progress: 98,
                currentStep: 'Reloading UI and populating all synchronized data...',
              }
            : prev
        );
        await reloadAllUiDataAfterProcess(controller.signal);
        showNotification(res.message || 'Full Data Sync completed cleanly!', 'success');

        // P5 (2027-01-02): the data sync is COMPLETED, but P3 chains a
        // PREDICTIONS job right after the COMPLETED persist — re-query
        // /active and attach polling to it instead of going idle while
        // predictions are still calculating. The overlay then shows the
        // chained job's own currentStep/progress ("data done, calculating
        // predictions…") via the existing SyncLockOverlay.
        //
        // Race (a): the chain call is synchronous on the server, immediately
        // after COMPLETED persists (syncJobService.ts, P3 block), so any
        // client poll that observes COMPLETED runs after the chained job is
        // already in the jobs map — a single re-query cannot miss it on
        // ordering grounds. The 500 ms delay mirrors the existing attach
        // fallback in startSyncJob/updateUpcomingPredictions and covers a
        // slow /active read; if this query transiently fails, the
        // focus/online resume path (checkAndResumeBackgroundJob) re-attaches
        // to the still-active chained job as a backstop.
        //
        // Race (b): if no PREDICTIONS job is active (data-only run,
        // autoCalculatePredictions=false, or the chain call threw), this
        // behaves exactly as before — data reloaded above, UI goes idle in
        // the finally below, no spinner, no error.
        if (!controller.signal.aborted) {
          await new Promise((r) => setTimeout(r, 500));
          const chainedJob = controller.signal.aborted
            ? null
            : await EngineService.getActiveSyncJob().catch(() => null);
          if (chainedJob && chainedJob.jobType === 'PREDICTIONS' && !controller.signal.aborted) {
            setIsSyncingData(false);
            setIsCalculatingPredictions(true);
            setActiveSyncJob(chainedJob);
            const predRes = await EngineService.pollBackgroundJob(chainedJob.id, {
              onProgress: (updatedJob) => {
                if (!controller.signal.aborted) {
                  setActiveSyncJob(updatedJob);
                }
              },
              signal: controller.signal,
              pollIntervalMs: 1000,
              inactivityTimeoutMs: 150_000,
              maxDurationMs: SYNC_POLL_DEFAULTS.PREDICTIONS_MAX_DURATION_MS,
              initialJob: chainedJob,
            });
            if (controller.signal.aborted || predRes.cancelled) {
              showNotification('Prediction calculation cancelled.', 'info');
            } else if (predRes.success) {
              await reloadAllUiDataAfterProcess(controller.signal);
              showNotification(
                predRes.job?.message || 'Predictions calculated!',
                'success'
              );
            } else {
              // Data sync already succeeded and was reloaded above; only
              // the chained prediction run failed — surface its error
              // without implying the data sync failed.
              await reloadAllUiDataAfterProcess(controller.signal);
              showNotification(predRes.error || 'Prediction calculation failed.', 'info');
              void checkForNewErrorLogs();
            }
          }
        }
      } else {
        showNotification(res.message || 'Failed to run Full Data Sync', 'info');
        void checkForNewErrorLogs();
      }
    } catch (err: any) {
      if (!controller.signal.aborted) {
        console.error('Error syncing data:', err);
        showNotification(err?.message || 'Error executing Full Data Sync', 'info');
        void checkForNewErrorLogs();
      }
    } finally {
      if (syncAbortControllerRef.current === controller) {
        syncAbortControllerRef.current = null;
        setIsSyncingData(false);
        // P5: also cleared when a chained PREDICTIONS job was attached above.
        setIsCalculatingPredictions(false);
        setActiveSyncJob(null);
      }
    }
  };

  const handleCalculatePredictions = async (resetData?: boolean) => {
    if (!isLoadDataEnabled) {
      showNotification('Turn on Load Data first before calculating predictions.', 'info');
      return;
    }
    if (isSyncingData || isCalculatingPredictions) return;
    const shouldReset = resetData === true;
    syncAbortControllerRef.current?.abort();
    const controller = new AbortController();
    syncAbortControllerRef.current = controller;

    try {
      if (shouldReset) {
        clearAllUiData();
        await ClientCache.clearDynamicData().catch(() => {});
      }
      setIsCalculatingPredictions(true);
      setActiveSyncJob({
        id: '',
        status: 'RUNNING',
        jobType: 'PREDICTIONS',
        progress: 10,
        currentStep: shouldReset
          ? 'Clearing dynamic cache and clearing existing predictions...'
          : 'Querying upcoming fixtures and calculating predictions...',
        stepIndex: 1,
        totalSteps: 3,
        matchesCount: 0,
        skippedCount: 0,
        upcomingCount: 0,
        predictionsCount: 0,
        historicalPredictionsCount: 0,
        livePredictionsCount: 0,
        startTime: Date.now(),
        lastUpdatedAt: Date.now(),
      });
      if (controller.signal.aborted) return;

      showNotification(
        shouldReset ? 'Resetting prediction data and starting Calculate Predictions...' : 'Starting Calculate Predictions...',
        'info'
      );

      const res = await EngineService.updateUpcomingPredictions(
        (job) => {
          if (!controller.signal.aborted) {
            setActiveSyncJob(job);
          }
        },
        controller.signal,
        { resetData: shouldReset }
      );

      if (controller.signal.aborted || res.cancelled) {
        showNotification('Calculate Predictions cancelled.', 'info');
        return;
      }

      if (res.success) {
        setActiveSyncJob((prev) =>
          prev
            ? {
                ...prev,
                status: 'RUNNING',
                progress: 98,
                currentStep: 'Reloading UI and populating all recalculated predictions...',
              }
            : prev
        );
        await reloadAllUiDataAfterProcess(controller.signal);
        showNotification(res.message || 'Successfully recalculated predictions for upcoming matches.', 'success');
      } else {
        showNotification(res.error || 'Failed to calculate predictions', 'info');
        void checkForNewErrorLogs();
      }
    } catch (err: any) {
      if (!controller.signal.aborted) {
        console.error('Error calculating predictions:', err);
        showNotification(err?.message || 'Error executing Calculate Predictions', 'info');
        void checkForNewErrorLogs();
      }
    } finally {
      if (syncAbortControllerRef.current === controller) {
        syncAbortControllerRef.current = null;
        setIsCalculatingPredictions(false);
        setActiveSyncJob(null);
      }
    }
  };

  const toggleTheme = useCallback(() => {
    setTheme((prevTheme) => (prevTheme === 'light' ? 'dark' : 'light'));
    triggerSavedOverlay('Settings Saved');
  }, [triggerSavedOverlay]);

  useEffect(() => {
    setThemeMode(theme);
  }, [theme]);

  // Apply server-persisted UI prefs (fixture view + keep-awake) once, on
  // first settings load. Local changes after that are authoritative and are
  // saved back via updateSettings; a reload re-applies the server value.
  const hasAppliedUiPrefsRef = useRef(false);
  useEffect(() => {
    if (hasAppliedUiPrefsRef.current || !settings) return;
    hasAppliedUiPrefsRef.current = true;
    if (settings.viewMode === 'WIREFRAME' || settings.viewMode === 'CARDS') {
      setViewMode(settings.viewMode);
    }
    if (typeof settings.keepAwake === 'boolean') {
      setKeepAwake(settings.keepAwake);
    }
  }, [settings]);

  // Light keep-alive: GET /api/health every 4 min while this tab is open
  // and visible, so the Railway server never sleeps. No state updates, no
  // refetches — see src/hooks/useKeepAwakePoller.ts.
  useKeepAwakePoller(keepAwake);

  // Synchronize theme changes across open tabs without OS/browser media queries
  useEffect(() => {
    const handleStorageChange = (e: StorageEvent) => {
      if (e.key === 'theme' && (e.newValue === 'light' || e.newValue === 'dark')) {
        setTheme(e.newValue);
        setThemeMode(e.newValue);
      }
    };
    window.addEventListener('storage', handleStorageChange);
    return () => window.removeEventListener('storage', handleStorageChange);
  }, []);

  // Sync search input cleanly before triggering server-side queries
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearchQuery(searchQuery);
    }, 80);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const fetchFixtures = useCallback(async (options?: { forceRefresh?: boolean }) => {
    upcomingAbortRef.current?.abort();

    if (!isAuthenticated) {
      setFixtures([]);
      setFixtureGroups([]);
      setTotalDatabaseCount(0);
      setIsLoadingFixtures(false);
      return;
    }

    if (!isLoadDataEnabled) {
      setIsLoadingFixtures(false);
      return;
    }

    const controller = new AbortController();
    upcomingAbortRef.current = controller;
    const gateEpoch = loadDataGateEpochRef.current;
    const params = latestQueryParamsRef.current;
    const queryDateFilter = params.dateFilter || 'TODAY';

    const activePopularMarkets =
      params.marketChoiceFilter === 'POPULAR' ? popularMarketsRef.current : undefined;
    const queryInput = {
      league: params.selectedLeague,
      dateFilter: queryDateFilter,
      search: params.debouncedSearchQuery,
      sortBy: params.sortBy,
      marketFilter: params.marketChoiceFilter,
      popularMarkets: activePopularMarkets,
    };

    try {
      let hasInstantMatch = false;
      if (!options?.forceRefresh) {
        const cachedSnap = EngineService.getCachedQueryFixturesSnapshotSync(queryInput);
        if (cachedSnap && cachedSnap.success && Array.isArray(cachedSnap.fixtures)) {
          hasInstantMatch = true;
          setFixtures(cachedSnap.fixtures);
          setFixtureGroups(cachedSnap.groups || []);
          setTotalDatabaseCount(cachedSnap.totalDatabaseCount ?? cachedSnap.fixtures.length);
          setIsLoadingFixtures(false);
        }
      }

      // Only show full loading state when there are genuinely no fixtures displayed yet
      if (fixturesCountRef.current === 0 && !hasInstantMatch) {
        setIsLoadingFixtures(true);
      }

      // Primary source: Server SQLite DB
      const res = await EngineService.queryFixtures(
        queryInput,
        { forceRefresh: options?.forceRefresh, signal: controller.signal }
      );

      if (controller.signal.aborted || gateEpoch !== loadDataGateEpochRef.current) return;

      if (res?.sqliteGate) {
        setSqliteGate(res.sqliteGate);
      }

      if (res?.sqliteBlocked) {
        // Blocked does not mean the cached fixtures are wrong — keep them
        // on screen. Wiping here emptied the UI on every transient
        // blocked response and forced a manual refresh to get data back.
        return;
      }

      if (res?.success && Array.isArray(res.fixtures)) {
        setFixtures(res.fixtures);
        setFixtureGroups(res.groups || []);
        setTotalDatabaseCount(res.totalDatabaseCount ?? res.fixtures.length);
      }
    } catch (e: any) {
      if (e?.name !== 'AbortError') {
        console.error('Failed to fetch fixtures from server SQLite:', e);
        if (fixturesCountRef.current === 0) {
          showNotification('Server Error: ' + (e?.message || 'Failed to fetch fixtures from server'), 'info');
        }
      }
    } finally {
      if (!controller.signal.aborted) {
        setIsLoadingFixtures(false);
      }
    }
  }, [isAuthenticated, isLoadDataEnabled, showNotification]);

  const fetchSettingsAndProviders = useCallback(async (): Promise<boolean> => {
    if (!isAuthenticated) return false;
    const gateEpoch = loadDataGateEpochRef.current;
    try {
      const [storageData, pData, accountPrefs] = await Promise.all([
        EngineService.getStorageStatus(),
        EngineService.getProviders(),
        EngineService.getAccountPreferences(),
      ]);

      if (gateEpoch !== loadDataGateEpochRef.current) {
        return false;
      }

      setProviders(pData);

      if (accountPrefs?.colorTheme) {
        applyColorTheme(accountPrefs.colorTheme);
      }

      if (!storageData) {
        setIsLoadingFixtures(false);
        setIsLoadingLivePredictions(false);
        setHasResolvedLoadDataGate(true);
        return false;
      }

      const nextSqliteGate = storageData.sqliteGate || null;
      const nextScrapingGate = storageData.scrapingGate || null;
      if (nextSqliteGate) {
        setSqliteGate(nextSqliteGate);
      }
      if (nextScrapingGate) {
        setScrapingGate(nextScrapingGate);
      }

      const gateEnabled = Boolean(
        storageData.loadDataEnabled ?? (nextSqliteGate?.enabled && nextScrapingGate?.enabled)
      );
      EngineService.setClientLoadDataEnabled(gateEnabled, true);

      if (!gateEnabled) {
        setSettings((prev) =>
          prev || {
            rollingMatchWindow: 15,
            safeWinThreshold: 0.72,
            homeAdvantageFactor: 1.12,
            formDecayRate: 0.85,
            autoSyncDaily: true,
            colorTheme: accountPrefs?.colorTheme as EngineSettings['colorTheme'],
          }
        );
        if (Array.isArray(accountPrefs?.favoriteLeagues)) {
          lastSyncedFavKeyRef.current = accountPrefs.favoriteLeagues
            .map((f) => `${f.code}|${f.name}|${f.country || ''}`)
            .join(';');
          syncFavoriteLeaguesFromSettings(accountPrefs.favoriteLeagues);
          hasHydratedSettingsFavsRef.current = true;
        }
        setStats({ totalMatches: 0, totalTeams: 0, leagues: [], upcomingCount: 0, predictionsCount: 0 });
        setIsLoadingFixtures(false);
        setIsLoadingLivePredictions(false);
        setHasResolvedLoadDataGate(true);
        return true;
      }

      const [sData, statsData] = await Promise.all([
        EngineService.getSettings(),
        EngineService.getStats(),
      ]);

      if (gateEpoch !== loadDataGateEpochRef.current) {
        return false;
      }

      const mergedSettings: EngineSettings = {
        ...sData,
        ...(accountPrefs?.colorTheme
          ? { colorTheme: accountPrefs.colorTheme as EngineSettings['colorTheme'] }
          : {}),
      };
      setSettings(mergedSettings);
      const serverFavs =
        accountPrefs?.favoriteLeagues && accountPrefs.favoriteLeagues.length > 0
          ? accountPrefs.favoriteLeagues
          : Array.isArray(sData?.favoriteLeagues)
          ? sData.favoriteLeagues
          : [];
      lastSyncedFavKeyRef.current = serverFavs
        .map((f) => `${f.code}|${f.name}|${f.country || ''}`)
        .join(';');
      syncFavoriteLeaguesFromSettings(serverFavs);
      hasHydratedSettingsFavsRef.current = true;
      setStats(statsData);
      if (statsData?.sqliteGate) {
        setSqliteGate(statsData.sqliteGate);
      }
      setHasResolvedLoadDataGate(true);
      return true;
    } catch (e) {
      console.error('Failed to fetch settings/providers/stats:', e);
      setIsLoadingFixtures(false);
      setIsLoadingLivePredictions(false);
      setHasResolvedLoadDataGate(true);
      return false;
    }
  }, [isAuthenticated]);

  const fetchLiveScores = useCallback(async () => {
    if (!isAuthenticated || !isLoadDataEnabled) return;
    try {
      const scores = await EngineService.getLiveScores();
      if (!scores || !Array.isArray(scores)) return;
      const nextSig = scores
        .map((s) => `${s.fixtureId}:${s.status}:${s.minute ?? ''}:${s.homeScore}-${s.awayScore}`)
        .join('|');
      if (nextSig !== lastLiveScoresSigRef.current) {
        lastLiveScoresSigRef.current = nextSig;
        setLiveScores(scores);
      }
    } catch (e) {
      console.error('Failed to fetch live scores:', e);
    }
  }, [isAuthenticated, isLoadDataEnabled]);

  const fetchLivePredictions = useCallback(async () => {
    if (!isAuthenticated || !isLoadDataEnabled) {
      if (!isAuthenticated || isLoadDataBlocked) {
        setLiveFixtures([]);
        setLiveGroups([]);
      }
      setIsLoadingLivePredictions(false);
      return;
    }
    const params = latestQueryParamsRef.current;
    const queryInput = {
      league: params.selectedLeague,
      search: params.debouncedSearchQuery,
      sortBy: params.sortBy,
      marketFilter: params.marketChoiceFilter,
      popularMarkets: params.marketChoiceFilter === 'POPULAR' ? popularMarketsRef.current : undefined,
      limit: 200,
    };
    try {
      const cachedLive = EngineService.getCachedLiveFixturesSnapshotSync(queryInput);
      if (cachedLive && cachedLive.success && Array.isArray(cachedLive.fixtures)) {
        setLiveFixtures(cachedLive.fixtures);
        setLiveGroups(cachedLive.groups || []);
        setIsLoadingLivePredictions(false);
      } else if (liveFixturesCountRef.current === 0) {
        setIsLoadingLivePredictions(true);
      }
      const res = await EngineService.queryLiveFixtures(queryInput);
      if (res?.sqliteBlocked) {
        // Keep the cached live fixtures visible; a transient blocked
        // response must not blank the LIVE scope.
        return;
      }
      if (res?.success && Array.isArray(res.fixtures)) {
        setLiveFixtures(res.fixtures);
        setLiveGroups(res.groups || []);
      }
    } catch (err) {
      console.error('Failed to load live fixtures from worker:', err);
    } finally {
      setIsLoadingLivePredictions(false);
    }
  }, [isAuthenticated, isLoadDataEnabled, isLoadDataBlocked]);

  const prevLoadDataEnabledRef = useRef<boolean>(isLoadDataEnabled);
  useEffect(() => {
    if (!prevLoadDataEnabledRef.current && isLoadDataEnabled) {
      forceNextFixturesRefreshRef.current = true;
    }
    prevLoadDataEnabledRef.current = isLoadDataEnabled;
  }, [isLoadDataEnabled]);

  const reloadAllUiDataAfterProcess = useCallback(async (signal?: AbortSignal) => {
    if (signal?.aborted) return;

    lastLiveScoresSigRef.current = '';
    // Phase 1 (§1.5/§4.3): do NOT wipe the cache here. Mark the scopes stale
    // instead — the data layer revalidates them in the background and the
    // user keeps seeing content. Delta sync first, then stale-only revalidation.
    ClientCache.markStale('fixtures');
    ClientCache.markStale('history');
    ClientCache.markStale('leagues');
    await flushAndSync({ force: true, signal }).catch(() => {});

    const gateReady = await fetchSettingsAndProviders();
    if (signal?.aborted) return;
    if (!gateReady || EngineService.isClientLoadDataBlocked()) {
      setIsLoadingFixtures(false);
      setIsLoadingLivePredictions(false);
      return;
    }

    const params = latestQueryParamsRef.current;
    const activePopularMarkets =
      params.marketChoiceFilter === 'POPULAR' ? popularMarketsRef.current : undefined;
    const activeDateFilter = params.dateFilter || 'TODAY';

    const [catalog, fixturesRes, scores, liveRes, , perfRes] = await Promise.all([
      EngineService.getLeaguesCatalog(),
      EngineService.queryFixtures(
        {
          league: params.selectedLeague,
          dateFilter: activeDateFilter,
          search: params.debouncedSearchQuery,
          sortBy: params.sortBy,
          marketFilter: params.marketChoiceFilter,
          popularMarkets: activePopularMarkets,
        },
        { signal }
      ),
      EngineService.getLiveScores(),
      activeScope === 'LIVE'
        ? EngineService.queryLiveFixtures({
            league: params.selectedLeague,
            search: params.debouncedSearchQuery,
            sortBy: params.sortBy,
            marketFilter: params.marketChoiceFilter,
            popularMarkets: activePopularMarkets,
            limit: 200,
          })
        : Promise.resolve(null),
      EngineService.getFeaturedTips().catch(() => null),
      EngineService.getLeaguePerformanceRankings().catch(() => null),
    ]);

    if (signal?.aborted) return;

    const freshStats = await EngineService.getStats().catch(() => null);
    if (freshStats) {
      setStats(freshStats);
      if (freshStats.sqliteGate) {
        setSqliteGate(freshStats.sqliteGate);
      }
    }

    if (Array.isArray(catalog)) {
      setLeaguesCatalog(catalog);
    }
    if (perfRes?.success) {
      setLeagueRankings(perfRes);
    }

    if (fixturesRes?.success && !fixturesRes.sqliteBlocked && Array.isArray(fixturesRes.fixtures)) {
      setFixtures(fixturesRes.fixtures);
      setFixtureGroups(fixturesRes.groups || []);
      setTotalDatabaseCount(fixturesRes.totalDatabaseCount ?? fixturesRes.fixtures.length);
    }

    if (Array.isArray(scores)) {
      const nextSig = scores
        .map((s) => `${s.fixtureId}:${s.status}:${s.minute ?? ''}:${s.homeScore}-${s.awayScore}`)
        .join('|');
      lastLiveScoresSigRef.current = nextSig;
      setLiveScores(scores);
    }

    if (liveRes && !liveRes.sqliteBlocked && Array.isArray(liveRes.fixtures)) {
      setLiveFixtures(liveRes.fixtures);
      setLiveGroups(liveRes.groups || []);
    }

    setIsLoadingFixtures(false);
    setIsLoadingLivePredictions(false);
    // No global dataRefreshVersion bump here: the scopes were marked stale
    // above, so each view revalidates only its own data on next use, and
    // EngineService returns fresh cached data with no request at all.
  }, [activeScope, fetchSettingsAndProviders]);

  // Phase 2 (§2.6): prefetch the next most likely tab (Accas) once, when
  // idle and only after the current view is fresh. One tab only, one time.
  const hasPrefetchedNextTabRef = useRef<boolean>(false);
  useEffect(() => {
    if (!isDataInteractive || hasPrefetchedNextTabRef.current) return;
    hasPrefetchedNextTabRef.current = true;
    const run = () => {
      if (document.hidden) return;
      void EngineService.getFeaturedTips().catch(() => {});
      void EngineService.getStandingsCatalog().catch(() => {});
    };
    if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
      const id = (window as any).requestIdleCallback(run, { timeout: 4000 });
      return () => (window as any).cancelIdleCallback?.(id);
    }
    const timer = setTimeout(run, 2000);
    return () => clearTimeout(timer);
  }, [isDataInteractive]);

  const popularMarketsKey = marketChoiceFilter === 'POPULAR' ? popularMarkets.join(',') : '';
  const activeFavoritesFilterKey =
    selectedLeague === 'FAVORITES'
      ? favorites.map((f) => `${f.code}|${f.name}`).join(';')
      : '';

  // Silently persist favorite league changes to per-user preferences (and EngineSettings for admins)
  useEffect(() => {
    if (!isAuthenticated || !hasHydratedSettingsFavsRef.current) return;
    const currentKey = favorites
      .map((f) => `${f.code}|${f.name}|${f.country || ''}`)
      .join(';');
    if (currentKey === lastSyncedFavKeyRef.current) return;

    let cancelled = false;
    const prevKey = lastSyncedFavKeyRef.current;
    lastSyncedFavKeyRef.current = currentKey;

    const tasks: Array<Promise<unknown>> = [
      EngineService.saveAccountPreferences({ favoriteLeagues: favorites }),
    ];
    if (isAdmin && isDataInteractive) {
      tasks.push(
        EngineService.updateSettings({ favoriteLeagues: favorites }).then((updated) => {
          if (!cancelled && updated) {
            setSettings(updated);
          }
        })
      );
    }

    Promise.all(tasks).catch(() => {
      if (!cancelled) {
        lastSyncedFavKeyRef.current = prevKey;
      }
    });

    return () => {
      cancelled = true;
    };
  }, [favorites, isAuthenticated, isAdmin, isDataInteractive]);

  // Execute server-side fixtures query on mount (once authenticated & Load Data gate resolves ON)
  useEffect(() => {
    if (!isAuthenticated) {
      if (!isAuthPending) {
        upcomingAbortRef.current?.abort();
        setFixtures([]);
        setFixtureGroups([]);
        setTotalDatabaseCount(0);
        setIsLoadingFixtures(false);
      }
      return;
    }
    if (!hasResolvedLoadDataGate) {
      // Gate still resolving on boot: keep loading indicator (or cached fixtures) without flashing empty
      return;
    }
    if (!isLoadDataEnabled) {
      upcomingAbortRef.current?.abort();
      setIsLoadingFixtures(false);
      return;
    }
    if (isProcessingActive) {
      upcomingAbortRef.current?.abort();
      return;
    }
    const versionChanged = dataRefreshVersion !== prevFixturesDataVersionRef.current;
    prevFixturesDataVersionRef.current = dataRefreshVersion;
    if (versionChanged && skipFixturesRefreshVersionRef.current === dataRefreshVersion) {
      return;
    }
    const shouldForceRefresh = forceNextFixturesRefreshRef.current;
    forceNextFixturesRefreshRef.current = false;
    void fetchFixtures(shouldForceRefresh ? { forceRefresh: true } : undefined);
  }, [
    isAuthPending,
    isAuthenticated,
    isLoadDataEnabled,
    isProcessingActive,
    hasResolvedLoadDataGate,
    selectedLeague,
    activeFavoritesFilterKey,
    dateFilter,
    debouncedSearchQuery,
    sortBy,
    marketChoiceFilter,
    popularMarketsKey,
    dataRefreshVersion,
    fetchFixtures,
  ]);

  // Persist active workspace state continuously and register mobile lifecycle listeners
  useEffect(() => {
    initWorkspaceLifecycleListeners();
  }, []);

  useEffect(() => {
    if (!isAuthenticated) return;
    saveRootWorkspaceState({
      activeTab,
      activeScope,
      selectedLeague,
      dateFilter,
      marketChoiceFilter,
      searchQuery: debouncedSearchQuery,
      viewMode,
      sortBy,
      isSettingsOpen,
      isLeagueModalOpen,
      isMobileDetailOpen,
      betSelections,
      selectedDetailFixture,
    });
  }, [
    isAuthenticated,
    activeTab,
    activeScope,
    selectedLeague,
    dateFilter,
    marketChoiceFilter,
    debouncedSearchQuery,
    viewMode,
    sortBy,
    isSettingsOpen,
    isLeagueModalOpen,
    isMobileDetailOpen,
    betSelections,
    selectedDetailFixture,
  ]);

  // Restore saved window scroll position once content height is ready after reload/discard
  const initialScrollTargetRef = useRef<number>(getSavedWindowScrollY());
  const hasRestoredWindowScrollRef = useRef<boolean>(initialScrollTargetRef.current <= 0);
  useEffect(() => {
    if (hasRestoredWindowScrollRef.current) return;
    const targetY = initialScrollTargetRef.current;
    if (targetY <= 0) {
      hasRestoredWindowScrollRef.current = true;
      return;
    }

    let cancelled = false;
    const cancelOnUserScroll = () => {
      hasRestoredWindowScrollRef.current = true;
    };
    window.addEventListener('wheel', cancelOnUserScroll, { passive: true, once: true });
    window.addEventListener('touchstart', cancelOnUserScroll, { passive: true, once: true });
    window.addEventListener('blur', cancelOnUserScroll, { once: true });

    const isUnfocusedIframe = () => {
      try {
        return (
          window.self !== window.top &&
          typeof document.hasFocus === 'function' &&
          !document.hasFocus()
        );
      } catch {
        return false;
      }
    };

    const attemptRestore = () => {
      if (cancelled || hasRestoredWindowScrollRef.current || document.hidden) return;
      if (isUnfocusedIframe()) {
        hasRestoredWindowScrollRef.current = true;
        return;
      }
      const docHeight = document.documentElement?.scrollHeight ?? 0;
      const winHeight = window.innerHeight || 0;
      if (docHeight >= targetY + Math.min(200, winHeight * 0.25)) {
        requestAnimationFrame(() => {
          if (
            !cancelled &&
            !hasRestoredWindowScrollRef.current &&
            !document.hidden &&
            !isUnfocusedIframe()
          ) {
            window.scrollTo({ top: targetY, behavior: 'auto' });
            hasRestoredWindowScrollRef.current = true;
          }
        });
      }
    };

    attemptRestore();
    const fallbackTimeout = setTimeout(() => {
      hasRestoredWindowScrollRef.current = true;
    }, 3000);

    return () => {
      cancelled = true;
      clearTimeout(fallbackTimeout);
      window.removeEventListener('wheel', cancelOnUserScroll);
      window.removeEventListener('touchstart', cancelOnUserScroll);
      window.removeEventListener('blur', cancelOnUserScroll);
    };
  }, [activeTab, activeScope, fixtures.length, liveFixtures.length, isLoadingFixtures]);

  // Restore the saved scroll position when returning to a tab visited
  // before. The first visit has no saved position and is left alone;
  // the retry covers lazy tabs whose content is not tall enough yet on
  // the first paint. User scrolling in between cancels the retry.
  useEffect(() => {
    const savedY = tabScrollYRef.current[activeTab];
    if (!savedY || savedY <= 0 || document.hidden) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelOnUserScroll = () => {
      cancelled = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
    };
    window.addEventListener('wheel', cancelOnUserScroll, { passive: true, once: true });
    window.addEventListener('touchstart', cancelOnUserScroll, { passive: true, once: true });
    const attempt = () => {
      if (cancelled || document.hidden) return;
      const docHeight = document.documentElement?.scrollHeight ?? 0;
      if (docHeight > savedY) {
        window.scrollTo({ top: savedY, behavior: 'auto' });
        return;
      }
      retryTimer = setTimeout(attempt, 400);
    };
    const raf = requestAnimationFrame(attempt);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      if (retryTimer !== null) clearTimeout(retryTimer);
      window.removeEventListener('wheel', cancelOnUserScroll);
      window.removeEventListener('touchstart', cancelOnUserScroll);
    };
  }, [activeTab]);

  // Query live matches only when authenticated, LIVE scope AND Load Data are active
  useEffect(() => {
    if (!isAuthenticated && !isAuthPending) {
      setLiveFixtures([]);
      setLiveGroups([]);
      setIsLoadingLivePredictions(false);
      return;
    }
    if (isLoadDataBlocked) {
      // Gate blocked: keep the cached live fixtures on screen instead of
      // blanking the LIVE scope until the gate resolves.
      setIsLoadingLivePredictions(false);
      return;
    }
    if (!isAuthenticated || activeScope !== 'LIVE' || !isDataInteractive) {
      setIsLoadingLivePredictions(false);
      return;
    }
    const versionChanged = dataRefreshVersion !== prevLiveDataVersionRef.current;
    prevLiveDataVersionRef.current = dataRefreshVersion;
    if (versionChanged && skipLiveRefreshVersionRef.current === dataRefreshVersion) {
      return;
    }
    void fetchLivePredictions();
  }, [
    isAuthPending,
    isAuthenticated,
    isLoadDataBlocked,
    activeScope,
    isDataInteractive,
    selectedLeague,
    activeFavoritesFilterKey,
    debouncedSearchQuery,
    sortBy,
    marketChoiceFilter,
    popularMarketsKey,
    dataRefreshVersion,
    fetchLivePredictions,
  ]);

  // ONE live loop for the whole app. This used to be two separate
  // intervals (live predictions every 15s + live scores every 15/45s) plus
  // BetsView's own 10s full-bets poll — three overlapping full refetches
  // hitting the server at once, including while the Bets tab was merely
  // mounted-but-hidden. Now a single tick drives both fetches (live
  // predictions only on the LIVE scope), and the betslip is updated from
  // the same live-scores delta instead of polling on its own (BetsView).
  useVisibilityPausedInterval(
    () => {
      void fetchLiveScores();
      if (activeScope === 'LIVE') {
        void fetchLivePredictions();
      }
    },
    activeScope === 'LIVE' ? 15000 : 45000,
    isAuthenticated && isDataInteractive,
    { runOnVisible: false }
  );

  // Fetch live scores once on auth/gate change (the interval above handles repeats)
  useEffect(() => {
    if ((!isAuthenticated && !isAuthPending) || isLoadDataBlocked) {
      lastLiveScoresSigRef.current = '';
      // Keep the cached live scores visible on a transient blocked
      // response; the live loop revalidates them shortly.
      return;
    }
    if (!isAuthenticated || !isDataInteractive) {
      return;
    }
    void fetchLiveScores();
  }, [isAuthPending, isAuthenticated, isLoadDataBlocked, isDataInteractive, fetchLiveScores]);

  // Refresh leagues catalog only while authenticated, Load Data is ON and idle
  useEffect(() => {
    if (!isAuthenticated && !isAuthPending) {
      setLeaguesCatalog([]);
      setLeagueRankings(null);
      return;
    }
    if (isLoadDataBlocked) {
      // Gate blocked: keep the cached catalog/rankings on screen.
      return;
    }
    if (!isAuthenticated || !isDataInteractive) {
      return;
    }
    const isRefreshBump =
      dataRefreshVersion !== lastCatalogRefreshVersionRef.current && dataRefreshVersion > 0;
    lastCatalogRefreshVersionRef.current = dataRefreshVersion;
    let cancelled = false;
    void Promise.all([
      EngineService.getLeaguesCatalog(isRefreshBump),
      EngineService.getLeaguePerformanceRankings(isRefreshBump).catch(() => null),
    ]).then(([catalog, perfRes]) => {
      if (cancelled) return;
      if (Array.isArray(catalog)) {
        setLeaguesCatalog(catalog);
      }
      if (perfRes?.success) {
        setLeagueRankings(perfRes);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isAuthPending, isAuthenticated, isLoadDataBlocked, isDataInteractive, dataRefreshVersion]);

  const handleLeaguePerformanceUpdated = useCallback((rankings?: LeaguePerformanceRankingsResponse) => {
    if (!isAuthenticated || !isDataInteractive) return;
    forceNextFixturesRefreshRef.current = true;
    void ClientCache.invalidateFixturesCaches().catch(() => {});
    const targetRankings = rankings?.success
      ? rankings
      : EngineService.getCachedLeaguePerformanceRankingsSnapshotSync();
    if (targetRankings?.success) {
      setLeagueRankings(targetRankings);
    }
    void Promise.all([
      EngineService.getLeaguesCatalog(true),
      targetRankings?.success
        ? Promise.resolve(targetRankings)
        : EngineService.getLeaguePerformanceRankings(false).catch(() => null),
    ])
      .then(([catalog, perfRes]) => {
        if (Array.isArray(catalog)) {
          setLeaguesCatalog(catalog);
        }
        if (perfRes?.success) {
          setLeagueRankings(perfRes);
        }
      })
      .catch(() => {});
    setDataRefreshVersion((v) => v + 1);
  }, [isAuthenticated, isDataInteractive]);

  useEffect(() => {
    const onPerfUpdated = (evt: Event) => {
      if (!isAuthenticated || !isDataInteractive) return;
      const customEvt = evt as CustomEvent<LeaguePerformanceRankingsResponse | undefined>;
      if (customEvt?.detail?.success) {
        setLeagueRankings(customEvt.detail);
      } else {
        void EngineService.getLeaguePerformanceRankings(true)
          .then((perfRes) => {
            if (perfRes?.success) {
              setLeagueRankings(perfRes);
            }
          })
          .catch(() => {});
      }
      void EngineService.getLeaguesCatalog(true)
        .then((catalog) => {
          if (Array.isArray(catalog)) {
            setLeaguesCatalog(catalog);
          }
        })
        .catch(() => {});
    };
    window.addEventListener('league-performance-updated', onPerfUpdated);
    return () => {
      window.removeEventListener('league-performance-updated', onPerfUpdated);
    };
  }, [isAuthenticated, isDataInteractive]);

  // Clear workspace state immediately whenever user is signed out
  useEffect(() => {
    if (isAuthPending) return;
    if (!isAuthenticated) {
      clearAllUiData();
      setIsSettingsOpen(false);
      setIsAccountModalOpen(false);
      setIsErrorLogModalOpen(false);
      setErrorLogs([]);
      setHasResolvedLoadDataGate(false);
      hasHydratedSettingsFavsRef.current = false;
      hasCheckedResumeJobRef.current = false;
      void ClientCache.clearDynamicData();
    }
  }, [isAuthPending, isAuthenticated, clearAllUiData]);

  // Dedicated sync engine lifecycle and IndexedDB remote update listener
  useEffect(() => {
    const cleanupSync = initSyncEngine();
    const onDexieSyncUpdated = (evt: Event) => {
      const customEvt = evt as CustomEvent<{ tables?: string[] }>;
      const tables = customEvt?.detail?.tables || [];
      if (tables.includes('app_settings') || tables.includes('user_preferences')) {
        void getLocalEngineSettings().then((local) => {
          if (local) {
            setSettings((prev) => (prev ? { ...prev, ...local } : local));
          }
        });
      }
      if (tables.includes('bets')) {
        setBetsRefreshVersion((v) => v + 1);
      }
      if (tables.includes('league_standings') || tables.includes('league_performance_rankings')) {
        setStandingsRefreshVersion((v) => v + 1);
      }
      if (tables.includes('featured_tip_legs') || tables.includes('featured_accumulators')) {
        setAccasRefreshVersion((v) => v + 1);
      }
    };
    window.addEventListener('dexie-sync-updated', onDexieSyncUpdated);
    return () => {
      cleanupSync();
      window.removeEventListener('dexie-sync-updated', onDexieSyncUpdated);
    };
  }, []);

  // Mount & auth-gated initialization
  useEffect(() => {
    let isCancelled = false;

    const runStartup = async () => {
      applyColorTheme(getActiveColorThemeId());
      if (!isAuthenticated) return;

      await fetchSettingsAndProviders();
      if (isCancelled) return;

      if (!isCancelled && isAdmin) {
        void checkForNewErrorLogs(true);
      }
    };

    void runStartup();

    const handleWindowError = (event: ErrorEvent) => {
      const details = {
        filename: event.filename,
        lineno: event.lineno,
        colno: event.colno,
      };
      if (isIgnoredHmrWebSocketError(event.message || '', details)) {
        event.preventDefault();
        return;
      }
      if (isAuthenticated && isAdmin) {
        void EngineService.recordErrorLog({
          category: 'ENGINE',
          source: 'BrowserWindow',
          message: event.message || 'Unhandled browser runtime error',
          details,
        }).then(() => checkForNewErrorLogs());
      }
    };

    const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      const msg = reason instanceof Error ? reason.message : String(reason || 'Unhandled promise rejection');
      const details = reason instanceof Error ? { name: reason.name } : { reason: String(reason || '') };
      if (isIgnoredHmrWebSocketError(msg, details)) {
        event.preventDefault();
        return;
      }
      if (isAuthenticated && isAdmin) {
        void EngineService.recordErrorLog({
          category: 'ENGINE',
          source: 'BrowserPromise',
          message: msg,
          details,
        }).then(() => checkForNewErrorLogs());
      }
    };

    window.addEventListener('error', handleWindowError);
    window.addEventListener('unhandledrejection', handleUnhandledRejection);

    return () => {
      isCancelled = true;
      upcomingAbortRef.current?.abort();
      window.removeEventListener('error', handleWindowError);
      window.removeEventListener('unhandledrejection', handleUnhandledRejection);
    };
  }, [isAuthenticated, isAdmin, fetchSettingsAndProviders, checkForNewErrorLogs, isIgnoredHmrWebSocketError]);

  useVisibilityPausedInterval(
    () => {
      void checkForNewErrorLogs(true);
    },
    30000,
    isAuthenticated && isAdmin,
    { runOnVisible: false }
  );

  const checkAndResumeBackgroundJob = useCallback(async () => {
    if (!isAuthenticated || !isAdmin || !hasResolvedLoadDataGate || !isLoadDataEnabled) return;
    if (syncAbortControllerRef.current) return;

    const resumeController = new AbortController();
    syncAbortControllerRef.current = resumeController;

    try {
      let targetJob = await EngineService.getActiveSyncJob();

      if (!targetJob && !resumeController.signal.aborted) {
        const persistedJobId = EngineService.getPersistedActiveJobId();
        if (persistedJobId) {
          const detailed = await EngineService.getSyncJobStatusDetailed(persistedJobId);
          if (detailed.transient || resumeController.signal.aborted) {
            return;
          }
          if (detailed.notFound || !detailed.job) {
            EngineService.persistActiveJobId(null);
            return;
          }
          if (detailed.job.status === 'COMPLETED') {
            EngineService.persistActiveJobId(null);
            await reloadAllUiDataAfterProcess(resumeController.signal);
            showNotification(
              detailed.job.message || 'Background process completed while offline — data updated!',
              'success'
            );
            return;
          }
          if (detailed.job.status === 'FAILED' || detailed.job.status === 'CANCELLED') {
            EngineService.persistActiveJobId(null);
            if (detailed.job.status === 'FAILED') {
              showNotification(detailed.job.error || 'Background process failed.', 'info');
              void checkForNewErrorLogs();
            }
            return;
          }
          targetJob = detailed.job;
        }
      }

      if (!targetJob || resumeController.signal.aborted) {
        return;
      }

      const isPred = targetJob.jobType === 'PREDICTIONS';
      if (isPred) setIsCalculatingPredictions(true);
      else setIsSyncingData(true);
      setActiveSyncJob(targetJob);

      const pollRes = await EngineService.pollBackgroundJob(targetJob.id, {
        onProgress: (updatedJob) => {
          if (!resumeController.signal.aborted) {
            setActiveSyncJob(updatedJob);
          }
        },
        signal: resumeController.signal,
        pollIntervalMs: 900,
        inactivityTimeoutMs: 150_000,
        // P5 (2027-01-02): PREDICTIONS was a 16-min literal while the
        // server watchdog allows 90 min (the poller cancels on
        // maxDuration, so a healthy long job was killed at 16 min).
        // FULL stays 21 min — P5 scope is predictions only; the FULL
        // value is a separate decision (see report).
        maxDurationMs: isPred ? SYNC_POLL_DEFAULTS.PREDICTIONS_MAX_DURATION_MS : 21 * 60 * 1000,
        initialJob: targetJob,
      });

      if (pollRes.success && !resumeController.signal.aborted) {
        await reloadAllUiDataAfterProcess(resumeController.signal);
        showNotification(pollRes.job?.message || 'Background process completed!', 'success');
      } else if (!pollRes.cancelled && !resumeController.signal.aborted) {
        showNotification(pollRes.error || 'Background process failed.', 'info');
        void checkForNewErrorLogs();
      }
    } catch {
      // Non-fatal check
    } finally {
      if (syncAbortControllerRef.current === resumeController) {
        syncAbortControllerRef.current = null;
        setIsSyncingData(false);
        setIsCalculatingPredictions(false);
        setActiveSyncJob(null);
      }
    }
  }, [
    isAuthenticated,
    isAdmin,
    hasResolvedLoadDataGate,
    isLoadDataEnabled,
    reloadAllUiDataAfterProcess,
    checkForNewErrorLogs,
    showNotification,
  ]);

  // Attach to any in-flight or offline-completed background job on startup, reconnect, or tab focus
  useEffect(() => {
    if (!isAuthenticated || !isAdmin || !hasResolvedLoadDataGate || !isLoadDataEnabled) return;

    if (!hasCheckedResumeJobRef.current) {
      hasCheckedResumeJobRef.current = true;
      void checkAndResumeBackgroundJob();
    }

    const handleOnline = () => {
      void checkAndResumeBackgroundJob();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void checkAndResumeBackgroundJob();
      }
    };

    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [
    isAuthenticated,
    isAdmin,
    hasResolvedLoadDataGate,
    isLoadDataEnabled,
    checkAndResumeBackgroundJob,
  ]);

  // Abort active polling loop if user logs out, Load Data switches off, or component unmounts
  useEffect(() => {
    if (!isAuthenticated || !isLoadDataEnabled) {
      syncAbortControllerRef.current?.abort();
    }
  }, [isAuthenticated, isLoadDataEnabled]);

  useEffect(() => {
    return () => {
      syncAbortControllerRef.current?.abort();
    };
  }, []);

  // UI prefs (fixture view + keep-awake): saved straight to engine_settings
  // in the server DB via the sync outbox — no admin gate, no fixture refetch.
  const handleViewModeChange = useCallback((mode: 'WIREFRAME' | 'CARDS') => {
    setViewMode(mode);
    setSettings((prev) => (prev ? { ...prev, viewMode: mode } : prev));
    void EngineService.updateSettings({ viewMode: mode }).catch(() => {});
  }, []);

  const handleKeepAwakeChange = useCallback((enabled: boolean) => {
    setKeepAwake(enabled);
    setSettings((prev) => (prev ? { ...prev, keepAwake: enabled } : prev));
    void EngineService.updateSettings({ keepAwake: enabled }).catch(() => {});
  }, []);

  const handleSaveSettings = async (
    newSettings: Partial<EngineSettings>,
    options?: { skipOverlay?: boolean }
  ): Promise<boolean> => {
    if (newSettings.colorTheme) {
      await EngineService.saveAccountPreferences({ colorTheme: newSettings.colorTheme }).catch(() => false);
      setSettings((prev) => (prev ? { ...prev, colorTheme: newSettings.colorTheme } : prev));
    }
    if (!isAdmin) {
      if (!options?.skipOverlay) {
        triggerSavedOverlay('Preferences Saved');
      }
      return true;
    }
    if (!isLoadDataEnabled) {
      if (newSettings.colorTheme && !options?.skipOverlay) {
        triggerSavedOverlay('Preferences Saved');
        return true;
      }
      showNotification('Turn on Load Data before modifying database settings.', 'info');
      return false;
    }
    try {
      const updated = await EngineService.updateSettings(newSettings);
      if (updated) {
        setSettings((prev) => (prev ? { ...prev, ...updated } : updated));
      }
      if (!options?.skipOverlay) {
        triggerSavedOverlay('Settings Saved');
      }
      if (isLoadDataEnabled) {
        await fetchFixtures({ forceRefresh: true });
        await fetchSettingsAndProviders();
      }
      return true;
    } catch (e: any) {
      const msg = e?.message || 'Failed to update settings.';
      showNotification(msg, 'danger');
      return false;
    }
  };

  const handleRefresh = async () => {
    const serverReachable = await fetchSettingsAndProviders();
    if (!serverReachable) {
      return;
    }

    if (EngineService.isClientLoadDataBlocked()) {
      return;
    }

    clearMatchDetailMemoryCache();
    EngineService.clearTeamProfileCache();

    await Promise.all([
      fetchFixtures({ forceRefresh: true }),
      EngineService.getLeaguesCatalog(true).then((catalog) => {
        if (Array.isArray(catalog)) setLeaguesCatalog(catalog);
      }),
      EngineService.getLeaguePerformanceRankings(true)
        .then((perfRes) => {
          if (perfRes?.success) setLeagueRankings(perfRes);
        })
        .catch(() => null),
      fetchLiveScores(),
      activeScope === 'LIVE' ? fetchLivePredictions() : Promise.resolve(),
    ]);

    setDataRefreshVersion((v) => {
      const next = v + 1;
      skipFixturesRefreshVersionRef.current = next;
      skipLiveRefreshVersionRef.current = next;
      return next;
    });
  };

  const handleToggleLoadData = async (enabled: boolean) => {
    if (isTogglingLoadData) return;
    setIsTogglingLoadData(true);
    loadDataGateEpochRef.current += 1;
    upcomingAbortRef.current?.abort();
    try {
      if (!enabled) {
        syncAbortControllerRef.current?.abort();
        EngineService.setClientLoadDataEnabled(false, true);
      }
      const res = await EngineService.toggleLoadData(enabled);
      if (res.sqliteGate) {
        setSqliteGate(res.sqliteGate);
      }
      if (res.scrapingGate) {
        setScrapingGate(res.scrapingGate);
      }
      setHasResolvedLoadDataGate(true);

      if (!res.success) {
        if (!enabled) {
          EngineService.setClientLoadDataEnabled(
            Boolean(res.sqliteGate?.enabled && res.scrapingGate?.enabled),
            true
          );
        }
        showNotification(res.error || `Failed to switch Load Data ${enabled ? 'ON' : 'OFF'}.`, 'info');
        return;
      }

      if (enabled) {
        EngineService.setClientLoadDataEnabled(true, true);
        forceNextFixturesRefreshRef.current = true;
        await fetchSettingsAndProviders();
        showNotification(res.message || 'Load Data switched ON.', 'success');
      } else {
        EngineService.setClientLoadDataEnabled(false, true);
        clearMatchDetailMemoryCache();
        EngineService.clearTeamProfileCache();
        lastLiveScoresSigRef.current = '';
        setFixtures([]);
        setFixtureGroups([]);
        setLiveFixtures([]);
        setLiveGroups([]);
        setLiveScores([]);
        setReportedLiveCount(null);
        setLeaguesCatalog([]);
        setLeagueRankings(null);
        setTotalDatabaseCount(0);
        setSelectedDetailFixture(null);
        setIsLoadingFixtures(false);
        setIsLoadingLivePredictions(false);
        setStats({ totalMatches: 0, totalTeams: 0, leagues: [], upcomingCount: 0, predictionsCount: 0 });
        await Promise.all([
          ClientCache.clearDynamicData(),
          ClientCache.setCachedLiveScores([]),
          fetchSettingsAndProviders(),
        ]);
        setDataRefreshVersion((v) => v + 1);
        showNotification(res.message || 'Load Data switched OFF.', 'info');
      }
    } finally {
      setIsTogglingLoadData(false);
    }
  };

  const effectiveLeaguesCatalog = useMemo(
    () => syncCatalogWithPersistedRankings(leaguesCatalog, leagueRankings),
    [leaguesCatalog, leagueRankings]
  );

  const canonicalRankings = useMemo(
    () => getCanonicalLeagueRankingsSummary(effectiveLeaguesCatalog, leagueRankings),
    [effectiveLeaguesCatalog, leagueRankings]
  );

  const fallbackLiveMatchesCount = useMemo(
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

  const sidebarLiveMatchesCount =
    activeTab === 'FIXTURES' && reportedLiveCount !== null
      ? reportedLiveCount
      : fallbackLiveMatchesCount;

  const handleSelectTeamSuggestion = useCallback(
    (team: TeamSuggestionDTO) => {
      const cleanName = team.name.trim();
      setSearchQuery(cleanName);
      setDebouncedSearchQuery(cleanName);

      let targetScope: 'UPCOMING' | 'LIVE' | 'HISTORY' = activeScopeRef.current;
      if (team.liveCount && team.liveCount > 0 && (!team.upcomingCount || team.upcomingCount === 0)) {
        targetScope = 'LIVE';
      } else if (team.nextMatch) {
        targetScope = team.nextMatch.status === 'LIVE' ? 'LIVE' : 'UPCOMING';
      } else if (team.historyCount && team.historyCount > 0 && !team.upcomingCount && !team.liveCount) {
        targetScope = 'HISTORY';
      }

      if (activeTabRef.current !== 'FIXTURES' || targetScope !== activeScopeRef.current) {
        getSharedBackNavigationCoordinator().pushViewHistory({
          activeTab: activeTabRef.current,
          activeScope: activeScopeRef.current,
        });
      }

      activeTabRef.current = 'FIXTURES';
      setActiveTab('FIXTURES');

      if (selectedLeague === 'FAVORITES') {
        if (!isLeagueFavorited(team.leagueCode, team.leagueName, favorites)) {
          setSelectedLeague('ALL');
        }
      } else if (selectedLeague === 'TOP_WINNING') {
        const inTopWinning = matchesTopWinningLeagueRefs(
          team.leagueCode,
          team.leagueName,
          canonicalRankings.topWinningRefs
        );
        if (!inTopWinning) {
          setSelectedLeague('ALL');
        }
      } else if (selectedLeague === 'EXCLUDE_LOSING') {
        const inMostLosing = matchesMostLosingLeagueRefs(
          team.leagueCode,
          team.leagueName,
          canonicalRankings.mostLosingRefs
        );
        if (inMostLosing) {
          setSelectedLeague('ALL');
        }
      } else if (
        selectedLeague !== 'ALL' &&
        team.leagueCode &&
        selectedLeague.toUpperCase() !== team.leagueCode.toUpperCase()
      ) {
        setSelectedLeague('ALL');
      }

      if (team.liveCount && team.liveCount > 0 && (!team.upcomingCount || team.upcomingCount === 0)) {
        activeScopeRef.current = 'LIVE';
        setActiveScope('LIVE');
        return;
      }

      if (team.nextMatch) {
        if (team.nextMatch.status === 'LIVE') {
          activeScopeRef.current = 'LIVE';
          setActiveScope('LIVE');
          return;
        }
        activeScopeRef.current = 'UPCOMING';
        setActiveScope('UPCOMING');
        if (dateFilter !== 'ALL' && team.nextMatch.matchDate) {
          const resolved = resolveDateFilter(dateFilter);
          const matchesCurrentDate = matchesResolvedDateFilter(
            { matchDate: team.nextMatch.matchDate } as Fixture,
            resolved
          );
          if (!matchesCurrentDate) {
            setDateFilter('ALL');
          }
        }
        return;
      }

      if (team.historyCount && team.historyCount > 0 && !team.upcomingCount && !team.liveCount) {
        activeScopeRef.current = 'HISTORY';
        setActiveScope('HISTORY');
      }
    },
    [selectedLeague, dateFilter, favorites, canonicalRankings.topWinningRefs, canonicalRankings.mostLosingRefs]
  );

  const handleDismissToast = useCallback(() => {
    if (notificationTimerRef.current) {
      clearTimeout(notificationTimerRef.current);
      notificationTimerRef.current = null;
    }
    setNotification(null);
  }, []);
  const handleDismissSavedOverlay = useCallback(() => {
    if (savedOverlayTimerRef.current) {
      clearTimeout(savedOverlayTimerRef.current);
      savedOverlayTimerRef.current = null;
    }
    setSavedOverlayMessage(null);
  }, []);
  const handleOpenSettings = useCallback(() => setIsSettingsOpen(true), []);
  const handleCloseSettings = useCallback(() => setIsSettingsOpen(false), []);
  const handleOpenLeagueModal = useCallback(() => setIsLeagueModalOpen(true), []);
  const handleRefreshErrorLogs = useCallback(() => void checkForNewErrorLogs(false), [checkForNewErrorLogs]);
  const handleCloseMobileDetail = useCallback(() => {
    setIsMobileDetailOpen(false);
    setOverlayTopLayer('TEAM');
  }, []);
  const handleOpenAccount = useCallback(() => setIsAccountModalOpen(true), []);
  const handleCloseAccount = useCallback(() => setIsAccountModalOpen(false), []);

  const handleSignedOutOrDeleted = useCallback(async () => {
    setIsAccountModalOpen(false);
    setIsSettingsOpen(false);
    setIsErrorLogModalOpen(false);
    getSharedBackNavigationCoordinator().resetViewHistory();
    clearInMemoryAuthToken();
    clearAllUiData();
    setHasResolvedLoadDataGate(false);
    hasHydratedSettingsFavsRef.current = false;
    hasCheckedResumeJobRef.current = false;
    await ClientCache.clearDynamicData().catch(() => {});
    await refetchSession();
  }, [clearAllUiData, refetchSession]);

  if (ACCOUNT_MANAGEMENT_ENABLED && isAuthPending) {
    return (
      <div className="min-h-screen bg-transparent text-theme-main flex items-center justify-center font-sans">
        <div className="flex items-center gap-2.5 text-sm text-theme-sub">
          <div className="w-4 h-4 rounded-full border-2 border-theme-primary border-t-transparent animate-spin" />
          <span>Verifying session...</span>
        </div>
      </div>
    );
  }

  if (ACCOUNT_MANAGEMENT_ENABLED && (!isAuthenticated || !authUser)) {
    return (
      <div className="min-h-screen bg-transparent text-theme-main flex flex-col font-sans transition-colors">
        <Toast
          message={notification?.message ?? null}
          type={notification?.type ?? 'info'}
          onDismiss={handleDismissToast}
        />
        <SavedOverlayToast
          isOpen={Boolean(savedOverlayMessage)}
          message={savedOverlayMessage ?? 'Settings Saved'}
          onDismiss={handleDismissSavedOverlay}
        />
        <PublicLandingPage
          theme={theme}
          onToggleTheme={toggleTheme}
          onAuthenticated={async () => {
            await refetchSession();
          }}
          onShowToast={showNotification}
        />
      </div>
    );
  }

  return (
    <TeamProfileProvider
      onOpen={() => setOverlayTopLayer('TEAM')}
      onClose={() => setOverlayTopLayer('MATCH')}
    >
      <div className="min-h-screen bg-transparent text-theme-main flex flex-col font-sans transition-colors">
      {/* Toast Notification */}
      <Toast
        message={notification?.message ?? null}
        type={notification?.type ?? 'info'}
        onDismiss={handleDismissToast}
      />
      <SavedOverlayToast
        isOpen={Boolean(savedOverlayMessage)}
        message={savedOverlayMessage ?? 'Settings Saved'}
        onDismiss={handleDismissSavedOverlay}
      />

      {/* Top Application Header */}
      <Header
        activeTab={activeTab}
        onOpenSettings={handleOpenSettings}
        authUser={ACCOUNT_MANAGEMENT_ENABLED ? authUser : null}
        onOpenAccount={ACCOUNT_MANAGEMENT_ENABLED ? handleOpenAccount : undefined}
        searchQuery={searchQuery}
        setSearchQuery={setSearchQuery}
        fixtures={fixtures}
        liveFixtures={liveFixtures}
        liveScores={liveScores}
        isLoadDataEnabled={isDataInteractive}
        onSelectTeamSuggestion={handleSelectTeamSuggestion}
      />

      {/* Offline Status Strip */}
      <OfflineIndicator />

      {/* Main Workspace with Desktop Sidebar & Viewport */}
      <div className="flex-1 w-full flex min-w-0">
        {/* Desktop Sidebar (lg:flex, hidden on mobile) */}
        <DesktopSidebar
          key={`sidebar-${uiReloadEpoch}`}
          activeTab={activeTab}
          onSelectTab={handleSelectTab}
          selectedLeague={selectedLeague}
          onSelectLeague={handleSelectLeague}
          onOpenLeagueModal={handleOpenLeagueModal}
          theme={theme}
          onToggleTheme={toggleTheme}
          totalMatchesCount={totalDatabaseCount || stats?.upcomingCount || fixtures.length}
          liveMatchesCount={sidebarLiveMatchesCount}
          topWinningCount={canonicalRankings.topWinningCount}
          mostLosingCount={canonicalRankings.mostLosingCount}
        />

        {/* Content Viewport */}
        <div className="flex-1 min-w-0 flex flex-col">
          <PullToRefresh
            onRefresh={handleRefresh}
            pullingContent=""
            refreshingContent={
              <div className="flex items-center justify-center py-3">
                <div
                  className="w-9 h-9 rounded-full bg-theme-card border border-theme-subdued flex items-center justify-center text-theme-primary"
                  role="status"
                  aria-label="Refreshing"
                >
                  <svg className="w-5 h-5 animate-spin" viewBox="0 0 24 24" fill="none">
                    <circle
                      cx="12"
                      cy="12"
                      r="9"
                      stroke="currentColor"
                      strokeWidth="2.75"
                      className="opacity-20"
                    />
                    <path
                      d="M12 3a9 9 0 0 1 9 9"
                      stroke="currentColor"
                      strokeWidth="2.75"
                      strokeLinecap="round"
                    />
                  </svg>
                </div>
              </div>
            }
          >
            <main className="flex-1 w-full max-w-7xl mx-auto px-3 sm:px-5 lg:px-7 py-4 space-y-4 pb-24 lg:pb-8">
              {/* Blocking Job Overlay when Full Data Sync or Calculate Predictions is in progress */}
              {isProcessingActive && (
                <SyncLockOverlay
                  job={activeSyncJob}
                  onCancel={async (jobId) => {
                    const targetId = jobId || EngineService.getPersistedActiveJobId() || '';
                    syncAbortControllerRef.current?.abort();
                    syncAbortControllerRef.current = null;
                    EngineService.persistActiveJobId(null);
                    setActiveSyncJob(null);
                    setIsSyncingData(false);
                    setIsCalculatingPredictions(false);
                    if (targetId) {
                      await EngineService.cancelSyncJob(targetId);
                    }
                  }}
                />
              )}

              {/* Central Animated Load Data Gate Card when switched off or loading */}
              <LoadDataOverlayCard
                isOpen={
                  (isLoadDataBlocked || isTogglingLoadData) &&
                  !isSettingsOpen &&
                  !isErrorLogModalOpen &&
                  !isAccountModalOpen &&
                  !isProcessingActive
                }
                isLoading={isTogglingLoadData}
                disabled={isTogglingLoadData || isProcessingActive}
                canEnable={isAdmin}
                title={
                  sqliteGate?.blockedReason === 'MISSING_DB_ON_PREVIEW'
                    ? 'Load Data Off — No Local DB'
                    : 'Load Data Switched Off'
                }
                actionLabel="Load Data ON"
                onEnableLoadData={() => {
                  void handleToggleLoadData(true);
                }}
              />

              {(activeTab === 'FIXTURES' || visitedTabs.has('FIXTURES')) && (
                <div className={`w-full grid grid-cols-12 gap-3 lg:gap-3.5 items-start ${activeTab !== 'FIXTURES' ? 'hidden' : ''}`}>
                  {/* Master Feed Column */}
                  <div className="col-span-12 lg:col-span-7 xl:col-span-7 min-w-0">
                    <FixturesList
                      fixtures={fixtures}
                      fixtureGroups={fixtureGroups}
                      liveScores={liveScores}
                      liveFixtures={liveFixtures}
                      liveGroups={liveGroups}
                      leaguesCatalog={effectiveLeaguesCatalog}
                      leagueRankings={leagueRankings}
                      onLiveCountChange={setReportedLiveCount}
                      activeScope={activeScope}
                      onSelectScope={handleSelectScope}
                      isLoading={isLoadingFixtures}
                      isLoadingLive={isLoadingLivePredictions}
                      onSelectDetail={handleSelectFixture}
                      selectedLeague={selectedLeague}
                      onSelectLeague={handleSelectLeague}
                      dateFilter={dateFilter}
                      setDateFilter={setDateFilter}
                      marketChoiceFilter={marketChoiceFilter}
                      setMarketChoiceFilter={handleSelectMarketChoiceFilter}
                      searchQuery={searchQuery}
                      setSearchQuery={setSearchQuery}
                      viewMode={viewMode}
                      isLeagueModalOpen={isLeagueModalOpen}
                      setIsLeagueModalOpen={setIsLeagueModalOpen}
                      sortBy={sortBy}
                      onSelectSortBy={setSortBy}
                      selectedFixtureId={selectedDetailFixture?.id}
                      isProcessingActive={isProcessingActive}
                      refreshKey={dataRefreshVersion}
                      isLoadDataEnabled={isDataInteractive}
                      isLoadDataBlocked={isLoadDataBlocked}
                      onAddSelection={handleToggleSelection}
                      selectedMarketByFixture={selectedMarketByFixture}
                    />
                  </div>

                  {/* Detail Inspector Column (Mounted Only on Desktop lg+ Viewports to Save Mobile RAM) */}
                  {isDesktopViewport && (
                    <div className="hidden lg:block lg:col-span-5 xl:col-span-5 sticky top-[3.25rem] h-[calc(100vh-3.875rem)] rounded-3xl bg-theme-glass border border-theme-subdued shadow-theme-md overflow-hidden">
                      <Suspense fallback={<LazyViewFallback />}>
                        <MatchDetailView
                          fixture={selectedDetailFixture}
                          isPanel={true}
                          onAddSelection={handleToggleSelection}
                          selectedSelections={betSelections}
                          isLoadDataEnabled={isDataInteractive}
                        />
                      </Suspense>
                    </div>
                  )}
                </div>
              )}

              {(activeTab === 'ACCAS' || visitedTabs.has('ACCAS')) && (
                <div className={`max-w-4xl mx-auto w-full ${activeTab !== 'ACCAS' ? 'hidden' : ''}`}>
                  <DailyFeaturedTip
                    onSelectDetail={handleSelectFixture}
                    onAddSelection={handleToggleSelection}
                    onAddCombo={handleAddComboSelections}
                    selectedMarketByFixture={selectedMarketByFixture}
                    refreshKey={accasRefreshVersion}
                    isLoadDataEnabled={isDataInteractive}
                    isLoadDataBlocked={isLoadDataBlocked}
                  />
                </div>
              )}

              {(activeTab === 'STANDINGS' || visitedTabs.has('STANDINGS')) && (
                <div className={`max-w-6xl mx-auto w-full ${activeTab !== 'STANDINGS' ? 'hidden' : ''}`}>
                  <LeagueStandings
                    selectedLeague={selectedLeague}
                    onSelectLeague={handleSelectLeague}
                    refreshKey={standingsRefreshVersion}
                    reopenEpoch={standingsOpenEpoch}
                    isLoadDataEnabled={isDataInteractive}
                    isLoadDataBlocked={isLoadDataBlocked}
                  />
                </div>
              )}

              {(activeTab === 'HISTORY' || visitedTabs.has('HISTORY')) && (
                <div className={`max-w-5xl mx-auto w-full ${activeTab !== 'HISTORY' ? 'hidden' : ''}`}>
                  <Suspense fallback={<LazyViewFallback />}>
                    <PredictionHistoryView
                      isProcessingActive={isProcessingActive}
                      onSelectDetail={handleSelectFixture}
                      refreshKey={historyRefreshVersion}
                      reopenEpoch={historyOpenEpoch}
                      onShowToast={showNotification}
                      isLoadDataEnabled={isDataInteractive}
                      isLoadDataBlocked={isLoadDataBlocked}
                      isLoadDataGateEnabled={isLoadDataEnabled}
                      onEnableLoadData={handleToggleLoadData}
                      onLeaguePerformanceUpdated={handleLeaguePerformanceUpdated}
                    />
                  </Suspense>
                </div>
              )}

              {(activeTab === 'BETS' || visitedTabs.has('BETS')) && (
                <div className={`max-w-4xl mx-auto w-full ${activeTab !== 'BETS' ? 'hidden' : ''}`}>
                  <Suspense fallback={<LazyViewFallback />}>
                    <BetsView
                      onSelectDetail={handleSelectFixture}
                      refreshKey={betsRefreshVersion}
                      isLoadDataEnabled={isDataInteractive}
                      isLoadDataBlocked={isLoadDataBlocked}
                      liveScores={liveScores}
                    />
                  </Suspense>
                </div>
              )}
            </main>
          </PullToRefresh>
        </div>
      </div>

      {/* Match Detail Drawer / Modal (mobile fullscreen & desktop modal when opened outside Fixtures or from Bet Slip) */}
      {isMobileDetailOpen && selectedDetailFixture && (
        <Suspense fallback={<LazyViewFallback />}>
          <MatchDetailDrawer
            fixture={selectedDetailFixture}
            onClose={handleCloseMobileDetail}
            onAddSelection={handleToggleSelection}
            selectedSelections={betSelections}
            isLoadDataEnabled={isDataInteractive}
            zIndex={overlayTopLayer === 'MATCH' ? 120 : 100}
            isTopLayer={overlayTopLayer === 'MATCH'}
          />
        </Suspense>
      )}

      {/* Full-Screen Team Information Drawer */}
      <Suspense fallback={null}>
        <TeamProfileDrawer
          onSelectDetail={handleOpenDetailModal}
          isLoadDataEnabled={isDataInteractive}
          zIndex={overlayTopLayer === 'TEAM' ? 125 : 115}
          isTopLayer={overlayTopLayer === 'TEAM'}
        />
      </Suspense>

      {/* Persistent slip affordance (§4.1): floating button while the drawer is closed */}
      {betSelections.length > 0 && !isSlipOpen && (
        <FloatingBetSlipButton
          count={betSelections.length}
          totalOdds={betSelections.reduce((acc, sel) => acc * Math.max(1.01, sel.odds), 1.0)}
          onOpen={() => setIsSlipOpen(true)}
        />
      )}

      {/* Floating Bet Slip Builder Tray */}
      {betSelections.length > 0 && (
        <BetSlipDrawer
          isOpen={isSlipOpen}
          onClose={() => setIsSlipOpen(false)}
          selections={betSelections}
          onRemoveSelection={handleRemoveSelection}
          onClearSelections={handleClearSelections}
          onSelectDetail={handleOpenDetailModal}
          onBetPlaced={() => {
            setIsSlipOpen(false);
            triggerSavedOverlay('Bet Placed');
            if (isLoadDataEnabled) {
              forceNextFixturesRefreshRef.current = true;
            }
            setDataRefreshVersion((v) => v + 1);
          }}
          showToast={showNotification}
        />
      )}

      {/* Auto-Bound Error Log Modal (surfaces application/database/runtime errors) */}
      {isErrorLogModalOpen && (
        <ErrorLogModal
          isOpen={isErrorLogModalOpen}
          onClose={handleDismissErrorLogModal}
          errors={errorLogs}
          isLoading={isLoadingErrorLogs}
          onRefresh={handleRefreshErrorLogs}
          onClearErrors={async () => {
            await EngineService.clearErrorLogs();
            acknowledgedErrorIdsRef.current.clear();
            lastErrorIdsSigRef.current = '';
            setErrorLogs([]);
            setIsErrorLogModalOpen(false);
          }}
        />
      )}

      {/* Settings Full Page (Mounted Only When Open; Tab & Form State Persisted) */}
      {isSettingsOpen && (
        <Suspense fallback={<LazyViewFallback />}>
          <SettingPage
            isOpen={isSettingsOpen}
            onClose={handleCloseSettings}
          settings={settings}
          viewMode={viewMode}
          keepAwake={keepAwake}
          onViewModeChange={handleViewModeChange}
          onKeepAwakeChange={handleKeepAwakeChange}
          providers={providers}
          stats={stats}
          onSaveSettings={handleSaveSettings}
          onResetAndSync={handleResetAndSyncData}
          isResettingAndSyncing={isProcessingActive || isSeeding}
          theme={theme}
          onToggleTheme={toggleTheme}
          isSyncingData={isProcessingActive}
          onCalculatePredictions={handleCalculatePredictions}
          onRefreshMetrics={handleRefresh}
          sqliteGate={sqliteGate}
          scrapingGate={scrapingGate}
          loadDataEnabled={isLoadDataEnabled}
          isTogglingLoadData={isTogglingLoadData}
          onToggleLoadData={handleToggleLoadData}
          onTriggerSavedOverlay={triggerSavedOverlay}
          onShowToast={showNotification}
          onLeaguePerformanceUpdated={handleLeaguePerformanceUpdated}
          authUser={ACCOUNT_MANAGEMENT_ENABLED ? authUser : null}
          onOpenAccount={
            ACCOUNT_MANAGEMENT_ENABLED
              ? () => {
                  setIsSettingsOpen(false);
                  setIsAccountModalOpen(true);
                }
              : undefined
          }
          />
        </Suspense>
      )}

      {/* Account Management & Admin User Panel Modal */}
      {ACCOUNT_MANAGEMENT_ENABLED && isAccountModalOpen && authUser && (
        <AccountManagementModal
          isOpen={isAccountModalOpen}
          onClose={handleCloseAccount}
          user={authUser}
          currentSessionId={currentSessionId}
          onSessionUpdated={async () => {
            await refetchSession();
          }}
          onSignedOut={handleSignedOutOrDeleted}
          onAccountDeleted={handleSignedOutOrDeleted}
          onShowToast={showNotification}
        />
      )}

      {/* First-run onboarding (§4.2): once, skippable, ~30 seconds */}
      {showOnboarding && <Onboarding onDone={() => setShowOnboarding(false)} />}

      {/* Floating Bottom Navigation Dock (Mobile Only) */}
      <BottomNavDock
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
      />
      </div>
    </TeamProfileProvider>
  );
}
