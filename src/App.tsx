import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Header } from './components/Header.js';
import { DesktopSidebar } from './components/DesktopSidebar.js';
import { FixturesList } from './components/FixturesList.js';
import { DailyFeaturedTip } from './components/DailyFeaturedTip.js';
import { LeagueStandings } from './components/LeagueStandings.js';
import { PredictionHistoryView } from './components/PredictionHistoryView.js';
import { MatchDetailDrawer, MatchDetailView } from './components/MatchDetailDrawer.js';
import { SettingPage } from './components/SettingPage.js';
import { TerminalModal } from './components/TerminalModal.js';
import { ErrorLogModal } from './components/ErrorLogModal.js';
import { BottomNavDock } from './components/BottomNavDock.js';
import { SyncLockOverlay } from './components/SyncLockOverlay.js';
import { BetsView } from './components/BetsView.js';
import { BetSlipDrawer } from './components/BetSlipDrawer.js';
import { PublicLandingPage } from './components/PublicLandingPage.js';
import { AccountManagementModal } from './components/AccountManagementModal.js';
import { clearInMemoryAuthToken, useAuthSession } from './lib/authClient.js';
import { ACCOUNT_MANAGEMENT_ENABLED, PUBLIC_ACCESS_MODE } from './core/accessConfig.js';
import { LoadDataOverlayCard, PullToRefresh, SavedOverlayToast, Toast } from './components/ui/index.js';
import {
  Fixture,
  LeagueGroupDTO,
  LeagueOptionDTO,
  EngineSettings,
  ProviderStatus,
  BetSelection,
  SqliteGateState,
  ScrapingGateState,
  TeamSuggestionDTO,
  PoissonPrediction,
  cleanFixtureId,
} from './core/types.js';
import { getUtcDateStr, isMatchStarted, matchesResolvedDateFilter, resolveDateFilter } from './core/dateUtils.js';
import { matchesLeague } from './core/leagueMapper.js';
import { LiveScore } from './providers/types.js';
import { EngineService } from './services/engineService.js';
import { TerminalLogEntry } from './services/loggerService.js';
import type { SyncJobState } from './services/syncJobService.js';
import { applyColorTheme, getActiveColorThemeId, setThemeMode, getSavedThemeMode } from './core/themeEngine.js';
import { ClientCache } from './core/clientCache.js';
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
  isFavoriteLeagueMatch,
  isLeagueFavorited,
  syncFavoriteLeaguesFromSettings,
  useFavoriteLeagues,
} from './core/favoriteLeagues.js';
import {
  matchesMostLosingLeagueRefs,
  matchesTopWinningLeagueRefs,
} from './core/topWinningLeagues.js';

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
  const [activeTab, setActiveTab] = useState<'FIXTURES' | 'ACCAS' | 'STANDINGS' | 'HISTORY' | 'BETS'>(() =>
    getRootWorkspaceState('activeTab', 'FIXTURES')
  );
  const [historyOpenEpoch, setHistoryOpenEpoch] = useState<number>(1);
  const prevActiveTabForHistoryRef = useRef(activeTab);
  useEffect(() => {
    if (activeTab === 'HISTORY' && prevActiveTabForHistoryRef.current !== 'HISTORY') {
      setHistoryOpenEpoch((n) => n + 1);
    }
    prevActiveTabForHistoryRef.current = activeTab;
  }, [activeTab]);

  const [betSelections, setBetSelections] = useState<BetSelection[]>(() =>
    getRootWorkspaceState('betSelections', [])
  );

  const betSelectionsRef = useRef<BetSelection[]>(betSelections);
  betSelectionsRef.current = betSelections;

  const handleToggleSelection = useCallback((selection: BetSelection) => {
    const alreadyExists = betSelectionsRef.current.some(
      (s) => s.fixtureId === selection.fixtureId && s.marketKey === selection.marketKey
    );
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

  const [activeScope, setActiveScope] = useState<'UPCOMING' | 'LIVE' | 'HISTORY'>(() =>
    getRootWorkspaceState('activeScope', 'UPCOMING')
  );
  const [fixtures, setFixtures] = useState<Fixture[]>([]);
  const [fixtureGroups, setFixtureGroups] = useState<LeagueGroupDTO[]>([]);
  const [totalDatabaseCount, setTotalDatabaseCount] = useState<number>(0);
  const [leaguesCatalog, setLeaguesCatalog] = useState<LeagueOptionDTO[]>([]);
  const [isLoadingFixtures, setIsLoadingFixtures] = useState<boolean>(true);
  const [selectedLeague, setSelectedLeague] = useState<string>(() =>
    getRootWorkspaceState('selectedLeague', 'ALL')
  );
  const [dateFilter, setDateFilter] = useState<string>(() => {
    const saved = getRootWorkspaceState('dateFilter', 'TODAY');
    const today = getUtcDateStr(0);
    if (/^\d{4}-\d{2}-\d{2}$/.test(saved) && saved < today) {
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
  const [isLeagueModalOpen, setIsLeagueModalOpen] = useState<boolean>(() =>
    getRootWorkspaceState('isLeagueModalOpen', false)
  );
  const [sortBy, setSortBy] = useState<'DEFAULT' | 'PROB_DESC' | 'PROB_ASC' | 'HOME_DESC' | 'DRAW_DESC' | 'AWAY_DESC'>(() =>
    getRootWorkspaceState('sortBy', 'DEFAULT')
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
  const [liveScores, setLiveScores] = useState<LiveScore[]>([]);
  const [liveFixtures, setLiveFixtures] = useState<Fixture[]>([]);
  const [liveGroups, setLiveGroups] = useState<LeagueGroupDTO[]>([]);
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
  const [isTerminalOpen, setIsTerminalOpen] = useState<boolean>(() =>
    getRootWorkspaceState('isTerminalOpen', false)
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
  const [sqliteGate, setSqliteGate] = useState<SqliteGateState | null>(null);
  const [scrapingGate, setScrapingGate] = useState<ScrapingGateState | null>(null);
  const [hasResolvedLoadDataGate, setHasResolvedLoadDataGate] = useState<boolean>(false);
  const [isTogglingLoadData, setIsTogglingLoadData] = useState<boolean>(false);
  const [uiReloadEpoch, setUiReloadEpoch] = useState<number>(0);
  const [hasBrowserStoredDb, setHasBrowserStoredDb] = useState<boolean>(false);
  const hasCheckedResumeJobRef = useRef<boolean>(false);
  const skipNextAutoFixturesFetchRef = useRef<boolean>(false);
  const forceNextFixturesRefreshRef = useRef<boolean>(false);
  const isRunningStartupSyncRef = useRef<boolean>(false);
  const loadDataGateEpochRef = useRef<number>(0);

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



  const initialPersistedDateFilter = getRootWorkspaceState('dateFilter', '');
  const utcTodayStr = getUtcDateStr(0);
  const isValidFuturePersistedDate = Boolean(
    initialPersistedDateFilter &&
    initialPersistedDateFilter !== 'TODAY' &&
    initialPersistedDateFilter !== 'AUTO' &&
    /^\d{4}-\d{2}-\d{2}$/.test(initialPersistedDateFilter) &&
    initialPersistedDateFilter >= utcTodayStr
  );
  const hasInitializedDateFilterRef = useRef<boolean>(isValidFuturePersistedDate);
  const skipNextDateFilterFetchRef = useRef<boolean>(false);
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
      const rawErrs = await EngineService.getTerminalLogs({ level: 'ERROR', limit: 50 });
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
      // Ignore background log polling network hiccups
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

  const handleSelectFixture = useCallback((f: Fixture) => {
    setSelectedDetailFixture(f);
    if (typeof window !== 'undefined' && window.innerWidth < 1024) {
      setIsMobileDetailOpen(true);
    }
  }, []);

  // Pre-select first/best fixture and keep selectedDetailFixture in sync when SQLite predictions reload
  useEffect(() => {
    if (fixtures.length === 0 && liveFixtures.length === 0) return;
    setSelectedDetailFixture((prev) => {
      if (!prev && fixtures.length > 0) {
        const highValue = fixtures.find((f) => f.prediction && f.prediction.homeWinProb >= 0.55);
        return highValue || fixtures.find((f) => Boolean(f.prediction)) || fixtures[0];
      }
      if (!prev) return prev;
      const cleanPrevId = cleanFixtureId(prev.id);
      const updated =
        fixtures.find((f) => f.id === prev.id || (cleanPrevId && cleanFixtureId(f.id) === cleanPrevId)) ||
        liveFixtures.find((f) => f.id === prev.id || (cleanPrevId && cleanFixtureId(f.id) === cleanPrevId));
      return updated || prev;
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
      return (
        (lsHome === selHome && lsAway === selAway) ||
        (lsHome.includes(selHome) && lsAway.includes(selAway)) ||
        (selHome.includes(lsHome) && selAway.includes(lsAway))
      );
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
    hasInitializedDateFilterRef.current = false;
    lastLiveScoresSigRef.current = '';
    setFixtures([]);
    setFixtureGroups([]);
    setTotalDatabaseCount(0);
    setLeaguesCatalog([]);
    setLiveScores([]);
    setLiveFixtures([]);
    setLiveGroups([]);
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
        await EngineService.clearClientStorage().catch(() => {});
      }
      setIsSyncingData(true);
      setActiveSyncJob({
        id: '',
        status: 'RUNNING',
        jobType: 'FULL',
        progress: 5,
        currentStep: shouldReset
          ? 'Cleaning UI, cookies & cache and initializing Full Data Sync...'
          : 'Connecting Flashscore live scraper and initializing Full Data Sync...',
        stepIndex: 1,
        totalSteps: 8,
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
        await EngineService.clearClientStorage().catch(() => {});
      }
      setIsCalculatingPredictions(true);
      setActiveSyncJob({
        id: '',
        status: 'RUNNING',
        jobType: 'PREDICTIONS',
        progress: 10,
        currentStep: shouldReset
          ? 'Cleaning UI, cookies & cache and clearing existing predictions...'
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

  // Debounce search input cleanly before triggering server-side queries
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearchQuery(searchQuery);
    }, 250);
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
      return;
    }

    const controller = new AbortController();
    upcomingAbortRef.current = controller;
    const gateEpoch = loadDataGateEpochRef.current;

    const params = latestQueryParamsRef.current;
    const isInitialAuto = !hasInitializedDateFilterRef.current;
    const queryDateFilter = isInitialAuto ? 'AUTO' : params.dateFilter;

    try {
      const activePopularMarkets =
        params.marketChoiceFilter === 'POPULAR' ? popularMarketsRef.current : undefined;
      const cacheKey = EngineService.buildQueryFixturesCacheKey({
        league: params.selectedLeague,
        dateFilter: queryDateFilter,
        search: params.debouncedSearchQuery,
        sortBy: params.sortBy,
        marketFilter: params.marketChoiceFilter,
        popularMarkets: activePopularMarkets,
      });

      if (!options?.forceRefresh && isLoadDataEnabled) {
        const cached = await ClientCache.getCachedQueryResponse(cacheKey);
        if (controller.signal.aborted || gateEpoch !== loadDataGateEpochRef.current) return;
        if (cached?.data && !cached.data.sqliteBlocked && Array.isArray(cached.data.fixtures)) {
          setFixtures(cached.data.fixtures);
          setFixtureGroups(cached.data.groups || []);
          setTotalDatabaseCount(cached.data.totalDatabaseCount ?? cached.data.fixtures.length);
          setIsLoadingFixtures(false);
        } else if (fixturesCountRef.current === 0) {
          setIsLoadingFixtures(true);
        }
      } else if (fixturesCountRef.current === 0) {
        setIsLoadingFixtures(true);
      }

      const res = await EngineService.queryFixtures(
        {
          league: params.selectedLeague,
          dateFilter: queryDateFilter,
          search: params.debouncedSearchQuery,
          sortBy: params.sortBy,
          marketFilter: params.marketChoiceFilter,
          popularMarkets: activePopularMarkets,
        },
        { forceRefresh: options?.forceRefresh, signal: controller.signal }
      );

      if (controller.signal.aborted || gateEpoch !== loadDataGateEpochRef.current) return;

      if (res?.sqliteGate) {
        setSqliteGate(res.sqliteGate);
      }

      if (res?.sqliteBlocked) {
        setFixtures([]);
        setFixtureGroups([]);
        setTotalDatabaseCount(0);
        return;
      }

      if (res && Array.isArray(res.fixtures)) {
        setFixtures(res.fixtures);
        setFixtureGroups(res.groups || []);
        setTotalDatabaseCount(res.totalDatabaseCount ?? res.fixtures.length);

        if (isInitialAuto) {
          hasInitializedDateFilterRef.current = true;
          if (res.resolvedDateFilter && res.resolvedDateFilter !== params.dateFilter) {
            skipNextDateFilterFetchRef.current = true;
            setDateFilter(res.resolvedDateFilter);
          }
        }
      }
    } catch (e: any) {
      if (e?.name !== 'AbortError') {
        console.error('Failed to fetch fixtures:', e);
        if (fixturesCountRef.current === 0) {
          showNotification('Server Error: ' + (e?.message || 'Failed to fetch fixtures from server'), 'info');
        }
      }
    } finally {
      if (!controller.signal.aborted) {
        setIsLoadingFixtures(false);
      }
    }
  }, [isAuthenticated, isLoadDataEnabled, hasResolvedLoadDataGate, showNotification]);

  const fetchSettingsAndProviders = useCallback(async () => {
    if (!isAuthenticated) return;
    const gateEpoch = loadDataGateEpochRef.current;
    try {
      const [storageData, pData, accountPrefs] = await Promise.all([
        EngineService.getStorageStatus(),
        EngineService.getProviders(),
        EngineService.getAccountPreferences(),
      ]);

      if (gateEpoch !== loadDataGateEpochRef.current) {
        return;
      }

      setProviders(pData);

      if (accountPrefs?.colorTheme) {
        applyColorTheme(accountPrefs.colorTheme);
      }

      if (!storageData) {
        setHasResolvedLoadDataGate(true);
        return;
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
        setSettings((prev) => prev || {
          rollingMatchWindow: 15,
          safeWinThreshold: 0.72,
          homeAdvantageFactor: 1.12,
          formDecayRate: 0.85,
          autoSyncDaily: true,
          colorTheme: accountPrefs?.colorTheme as EngineSettings['colorTheme'],
        });
        if (Array.isArray(accountPrefs?.favoriteLeagues)) {
          lastSyncedFavKeyRef.current = accountPrefs.favoriteLeagues
            .map((f) => `${f.code}|${f.name}|${f.country || ''}`)
            .join(';');
          syncFavoriteLeaguesFromSettings(accountPrefs.favoriteLeagues);
          hasHydratedSettingsFavsRef.current = true;
        }
        setStats({ totalMatches: 0, totalTeams: 0, leagues: [], upcomingCount: 0, predictionsCount: 0 });
        setHasResolvedLoadDataGate(true);
        return;
      }

      const [sData, statsData] = await Promise.all([
        EngineService.getSettings(),
        EngineService.getStats(),
      ]);

      if (gateEpoch !== loadDataGateEpochRef.current) {
        return;
      }

      const mergedSettings = accountPrefs?.colorTheme
        ? { ...sData, colorTheme: accountPrefs.colorTheme as EngineSettings['colorTheme'] }
        : sData;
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
    } catch (e) {
      console.error('Failed to fetch settings/providers/stats:', e);
      setHasResolvedLoadDataGate(true);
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
      setLiveFixtures([]);
      setLiveGroups([]);
      setIsLoadingLivePredictions(false);
      return;
    }
    const params = latestQueryParamsRef.current;
    try {
      if (liveFixturesCountRef.current === 0) {
        setIsLoadingLivePredictions(true);
      }
      const res = await EngineService.queryLiveFixtures({
        league: params.selectedLeague,
        search: params.debouncedSearchQuery,
        sortBy: params.sortBy,
        marketFilter: params.marketChoiceFilter,
        popularMarkets: params.marketChoiceFilter === 'POPULAR' ? popularMarketsRef.current : undefined,
        limit: 200,
      });
      setLiveFixtures(res.fixtures || []);
      setLiveGroups(res.groups || []);
    } catch (err) {
      console.error('Failed to load live fixtures from worker:', err);
    } finally {
      setIsLoadingLivePredictions(false);
    }
  }, [isAuthenticated, isLoadDataEnabled]);

  const prevLoadDataEnabledRef = useRef<boolean>(isLoadDataEnabled);
  useEffect(() => {
    if (!prevLoadDataEnabledRef.current && isLoadDataEnabled) {
      hasInitializedDateFilterRef.current = false;
      forceNextFixturesRefreshRef.current = true;
    }
    prevLoadDataEnabledRef.current = isLoadDataEnabled;
  }, [isLoadDataEnabled]);

  const hydrateFromBrowserIndexedDb = useCallback(async (): Promise<boolean> => {
    if (!isAuthenticated) return false;
    try {
      const params = latestQueryParamsRef.current;
      const queryDateFilter = !hasInitializedDateFilterRef.current ? 'AUTO' : params.dateFilter;
      const activePopularMarkets =
        params.marketChoiceFilter === 'POPULAR' ? popularMarketsRef.current : undefined;
      const cacheKey = EngineService.buildQueryFixturesCacheKey({
        league: params.selectedLeague,
        dateFilter: queryDateFilter,
        search: params.debouncedSearchQuery,
        sortBy: params.sortBy,
        marketFilter: params.marketChoiceFilter,
        popularMarkets: activePopularMarkets,
      });

      const [cachedLeagues, cachedRankings, cachedQuery, fullSnapshot] = await Promise.all([
        ClientCache.getCachedLeagues(),
        ClientCache.getCachedLeaguePerformanceRankings(),
        ClientCache.getCachedQueryResponse(cacheKey),
        ClientCache.getCachedFullUpcomingSnapshot(),
      ]);

      let hydrated = false;

      if (Array.isArray(cachedLeagues?.data) && cachedLeagues.data.length > 0) {
        setLeaguesCatalog(cachedLeagues.data);
        hydrated = true;
      }

      // Check for available matches in full snapshot
      const fullSnapshotFixtures = (fullSnapshot?.data?.fixtures || []).filter((f) => !isMatchStarted(f));
      const hasFullSnapshot = Boolean(
        fullSnapshot?.data &&
          !fullSnapshot.data.sqliteBlocked &&
          fullSnapshotFixtures.length > 0
      );

      // Collect all available predictions from fullSnapshot
      const snapshotPredictions = new Map<string, PoissonPrediction>();
      for (const f of fullSnapshot?.data?.fixtures || []) {
        if (
          f.id &&
          f.prediction &&
          ((f.prediction.homeWinProb && f.prediction.homeWinProb > 0) ||
            (f.prediction.drawProb && f.prediction.drawProb > 0) ||
            (f.prediction.awayWinProb && f.prediction.awayWinProb > 0))
        ) {
          snapshotPredictions.set(f.id, f.prediction);
        }
      }

      const exactCachedFixtures = (cachedQuery?.data?.fixtures || []).filter((f) => !isMatchStarted(f));
      const hasExactCachedQuery = Boolean(
        cachedQuery?.data &&
          !cachedQuery.data.sqliteBlocked &&
          exactCachedFixtures.length > 0
      );

      // Count predictions in exact cached query
      const cachedQueryPredCount = exactCachedFixtures.filter((f) =>
        Boolean(
          f.prediction &&
            ((f.prediction.homeWinProb && f.prediction.homeWinProb > 0) ||
              (f.prediction.drawProb && f.prediction.drawProb > 0) ||
              (f.prediction.awayWinProb && f.prediction.awayWinProb > 0))
        )
      ).length;

      // If cachedQuery has matches, enrich any missing predictions from snapshotPredictions
      const enrichedCachedFixtures = exactCachedFixtures.map((f) => {
        const hasPred = Boolean(
          f.prediction &&
            ((f.prediction.homeWinProb && f.prediction.homeWinProb > 0) ||
              (f.prediction.drawProb && f.prediction.drawProb > 0) ||
              (f.prediction.awayWinProb && f.prediction.awayWinProb > 0))
        );
        if (!hasPred && snapshotPredictions.has(f.id)) {
          return { ...f, prediction: snapshotPredictions.get(f.id), hasPrediction: true };
        }
        return f;
      });

      // Use exact cached query if it has matches AND (either has predictions or fullSnapshot doesn't have more)
      const shouldUseExactCache =
        hasExactCachedQuery &&
        enrichedCachedFixtures.length > 0 &&
        (!hasFullSnapshot ||
          cachedQueryPredCount > 0 ||
          snapshotPredictions.size === 0 ||
          (cachedQuery?.timestamp || 0) >= (fullSnapshot?.timestamp || 0) - 2000);

      if (shouldUseExactCache) {
        const upcomingIds = new Set(enrichedCachedFixtures.map((f) => f.id));
        const filteredGroups = (cachedQuery!.data!.groups || [])
          .map((g) => ({
            ...g,
            fixtureIds: g.fixtureIds.filter((id) => upcomingIds.has(id)),
          }))
          .filter((g) => g.fixtureIds.length > 0);
        setFixtures(enrichedCachedFixtures);
        setFixtureGroups(filteredGroups);
        setTotalDatabaseCount(
          cachedQuery!.data!.totalDatabaseCount ?? fullSnapshot?.data?.fixtures?.length ?? enrichedCachedFixtures.length
        );
        setIsLoadingFixtures(false);
        return true;
      }

      if (hasFullSnapshot && fullSnapshot?.data) {
        const q = (params.debouncedSearchQuery || '').trim().toLowerCase();
        const cachedRankingRows = cachedRankings?.data?.rankings || [];
        const cachedTopWinningRefs = (
          (cachedLeagues?.data || [])
            .filter((l) => l.isTopWinning && l.topWinningRank !== undefined)
            .map((l) => ({
              code: l.code,
              name: l.name,
              country: l.country,
              won: l.historyWon ?? 0,
              lost: l.historyLost ?? 0,
              settled: l.historySettled ?? 0,
              winRate: l.historyWinRate ?? 0,
              topWinningRank: l.topWinningRank!,
            }))
        );
        const topWinningRefs =
          cachedTopWinningRefs.length > 0
            ? cachedTopWinningRefs
            : cachedRankingRows
                .filter((r) => r.isTopWinning && r.topWinningRank !== undefined)
                .map((r) => ({
                  code: r.leagueCode,
                  name: r.leagueName,
                  country: r.country,
                  won: r.totalWon,
                  lost: r.totalLost,
                  settled: r.settledCount,
                  winRate: r.winRate,
                  topWinningRank: r.topWinningRank!,
                }));

        const cachedMostLosingRefs = (
          (cachedLeagues?.data || [])
            .filter((l) => l.isMostLosing && l.mostLosingRank !== undefined)
            .map((l) => ({
              code: l.code,
              name: l.name,
              country: l.country,
              won: l.historyWon ?? 0,
              lost: l.historyLost ?? 0,
              settled: l.historySettled ?? 0,
              lossRate: l.historyLossRate ?? 0,
              mostLosingRank: l.mostLosingRank!,
            }))
        );
        const mostLosingRefs =
          cachedMostLosingRefs.length > 0
            ? cachedMostLosingRefs
            : cachedRankingRows
                .filter((r) => r.isMostLosing && r.mostLosingRank !== undefined)
                .map((r) => ({
                  code: r.leagueCode,
                  name: r.leagueName,
                  country: r.country,
                  won: r.totalWon,
                  lost: r.totalLost,
                  settled: r.settledCount,
                  lossRate: r.lossRate,
                  mostLosingRank: r.mostLosingRank!,
                }));

        const upperSelectedLeague = (params.selectedLeague || '').toUpperCase();
        const baseMatches = fullSnapshot.data.fixtures.filter((f) => {
          if (isMatchStarted(f)) return false;
          if (upperSelectedLeague === 'FAVORITES') {
            if (!isLeagueFavorited(f.league, f.leagueName)) return false;
          } else if (upperSelectedLeague === 'TOP_WINNING') {
            if (
              topWinningRefs.length > 0 &&
              !matchesTopWinningLeagueRefs(f.league, f.leagueName, topWinningRefs)
            ) {
              return false;
            }
          } else if (upperSelectedLeague === 'EXCLUDE_LOSING') {
            if (
              mostLosingRefs.length > 0 &&
              matchesMostLosingLeagueRefs(f.league, f.leagueName, mostLosingRefs)
            ) {
              return false;
            }
          } else if (params.selectedLeague && upperSelectedLeague !== 'ALL') {
            if (!matchesLeague(f.league, f.leagueName, params.selectedLeague)) return false;
          }
          if (q) {
            const hay = `${f.homeTeam} ${f.awayTeam} ${f.leagueName || ''} ${f.league || ''}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });

        let finalMatches: Fixture[] = [];
        if (!hasInitializedDateFilterRef.current) {
          const todayResolved = resolveDateFilter('TODAY');
          const todayMatches = baseMatches.filter((f) => matchesResolvedDateFilter(f, todayResolved));
          if (todayMatches.length > 0) {
            finalMatches = todayMatches;
          } else {
            const tomorrowResolved = resolveDateFilter('TOMORROW');
            const tomorrowMatches = baseMatches.filter((f) => matchesResolvedDateFilter(f, tomorrowResolved));
            finalMatches = tomorrowMatches.length > 0 ? tomorrowMatches : baseMatches;
          }
        } else {
          const resolved = resolveDateFilter(params.dateFilter);
          const filterMatches = baseMatches.filter((f) => matchesResolvedDateFilter(f, resolved));
          finalMatches = filterMatches.length > 0 ? filterMatches : baseMatches;
        }

        if (finalMatches.length > 0) {
          const matchedIds = new Set(finalMatches.map((f) => f.id));
          const hydratedGroups: LeagueGroupDTO[] = (fullSnapshot.data.groups || [])
            .map((g) => ({
              ...g,
              fixtureIds: g.fixtureIds.filter((id) => matchedIds.has(id)),
            }))
            .filter((g) => g.fixtureIds.length > 0);

          setFixtures(finalMatches);
          setFixtureGroups(hydratedGroups);
          setTotalDatabaseCount(fullSnapshot.data.totalDatabaseCount ?? fullSnapshot.data.fixtures.length);
          setIsLoadingFixtures(false);
          hydrated = true;
        }
      }

      return hydrated;
    } catch {
      return false;
    }
  }, [isAuthenticated]);

  const reloadAllUiDataAfterProcess = useCallback(async (signal?: AbortSignal) => {
    if (signal?.aborted) return;

    hasInitializedDateFilterRef.current = false;
    lastLiveScoresSigRef.current = '';

    const params = latestQueryParamsRef.current;
    const activePopularMarkets =
      params.marketChoiceFilter === 'POPULAR' ? popularMarketsRef.current : undefined;

    const [, catalog, fixturesRes, fullUpcomingRes, scores, liveRes] = await Promise.all([
      fetchSettingsAndProviders(),
      EngineService.getLeaguesCatalog(true),
      EngineService.queryFixtures(
        {
          league: params.selectedLeague,
          dateFilter: 'AUTO',
          search: '',
          sortBy: params.sortBy,
          marketFilter: params.marketChoiceFilter,
          popularMarkets: activePopularMarkets,
        },
        { forceRefresh: true, signal }
      ),
      EngineService.queryFixtures(
        {
          league: 'ALL',
          dateFilter: 'ALL',
          search: '',
          sortBy: 'DEFAULT',
          marketFilter: 'MOST_LIKELY',
        },
        { forceRefresh: true, signal }
      ),
      EngineService.getLiveScores(),
      activeScope === 'LIVE'
        ? EngineService.queryLiveFixtures({
            league: params.selectedLeague,
            search: '',
            sortBy: params.sortBy,
            marketFilter: params.marketChoiceFilter,
            popularMarkets: activePopularMarkets,
            limit: 200,
          })
        : Promise.resolve(null),
      EngineService.getFeaturedTips(true).catch(() => null),
      EngineService.getLeaguePerformanceRankings(true).catch(() => null),
    ]);

    if (signal?.aborted) return;

    await ClientCache.clearDynamicData().catch(() => {});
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

    let nextFixtures: Fixture[] = [];
    let nextGroups: LeagueGroupDTO[] = [];
    let resolvedDate: string | undefined = undefined;

    if (fixturesRes?.success && Array.isArray(fixturesRes.fixtures) && fixturesRes.fixtures.length > 0) {
      nextFixtures = fixturesRes.fixtures;
      nextGroups = fixturesRes.groups || [];
      resolvedDate = fixturesRes.resolvedDateFilter;
    } else if (fullUpcomingRes?.success && Array.isArray(fullUpcomingRes.fixtures) && fullUpcomingRes.fixtures.length > 0) {
      const upcoming = fullUpcomingRes.fixtures.filter((f) => !isMatchStarted(f));
      if (upcoming.length > 0) {
        const todayResolved = resolveDateFilter('TODAY');
        const todayMatches = upcoming.filter((f) => matchesResolvedDateFilter(f, todayResolved));
        if (todayMatches.length > 0) {
          nextFixtures = todayMatches;
          resolvedDate = 'TODAY';
        } else {
          const tomorrowResolved = resolveDateFilter('TOMORROW');
          const tomorrowMatches = upcoming.filter((f) => matchesResolvedDateFilter(f, tomorrowResolved));
          if (tomorrowMatches.length > 0) {
            nextFixtures = tomorrowMatches;
            resolvedDate = 'TOMORROW';
          } else {
            nextFixtures = upcoming;
            resolvedDate = 'ALL';
          }
        }
        const matchedIds = new Set(nextFixtures.map((f) => f.id));
        nextGroups = (fullUpcomingRes.groups || [])
          .map((g) => ({
            ...g,
            fixtureIds: g.fixtureIds.filter((id) => matchedIds.has(id)),
          }))
          .filter((g) => g.fixtureIds.length > 0);
      }
    }

    if (nextFixtures.length > 0) {
      setFixtures(nextFixtures);
      setFixtureGroups(nextGroups);
      hasInitializedDateFilterRef.current = true;
      if (resolvedDate && resolvedDate !== params.dateFilter) {
        skipNextDateFilterFetchRef.current = true;
        setDateFilter(resolvedDate);
      }
    } else {
      hasInitializedDateFilterRef.current = false;
      forceNextFixturesRefreshRef.current = true;
    }

    setTotalDatabaseCount(
      fullUpcomingRes?.totalDatabaseCount ??
        fixturesRes?.totalDatabaseCount ??
        fullUpcomingRes?.fixtures?.length ??
        nextFixtures.length
    );

    if (Array.isArray(scores)) {
      const nextSig = scores
        .map((s) => `${s.fixtureId}:${s.status}:${s.minute ?? ''}:${s.homeScore}-${s.awayScore}`)
        .join('|');
      lastLiveScoresSigRef.current = nextSig;
      setLiveScores(scores);
    }

    if (liveRes && Array.isArray(liveRes.fixtures)) {
      setLiveFixtures(liveRes.fixtures);
      setLiveGroups(liveRes.groups || []);
    }

    setIsLoadingFixtures(false);
    setIsLoadingLivePredictions(false);
    setDataRefreshVersion((v) => v + 1);
    setUiReloadEpoch((v) => v + 1);

    const saveDbRes = await EngineService.saveDatabaseToBrowser({ quiet: true });
    if (saveDbRes.success && !signal?.aborted) {
      setHasBrowserStoredDb(true);
    }
  }, [activeScope, fetchSettingsAndProviders]);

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
      upcomingAbortRef.current?.abort();
      setFixtures([]);
      setFixtureGroups([]);
      setTotalDatabaseCount(0);
      setIsLoadingFixtures(false);
      return;
    }
    if (!isLoadDataEnabled) {
      upcomingAbortRef.current?.abort();
      return;
    }
    if (isProcessingActive) {
      upcomingAbortRef.current?.abort();
      return;
    }
    if (skipNextAutoFixturesFetchRef.current) {
      skipNextAutoFixturesFetchRef.current = false;
      return;
    }
    if (skipNextDateFilterFetchRef.current) {
      skipNextDateFilterFetchRef.current = false;
      return;
    }
    const shouldForceRefresh = forceNextFixturesRefreshRef.current;
    forceNextFixturesRefreshRef.current = false;
    void fetchFixtures(shouldForceRefresh ? { forceRefresh: true } : undefined);
  }, [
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
      searchQuery,
      viewMode,
      sortBy,
      isSettingsOpen,
      isTerminalOpen,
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
    searchQuery,
    viewMode,
    sortBy,
    isSettingsOpen,
    isTerminalOpen,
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

    const attemptRestore = () => {
      if (cancelled || hasRestoredWindowScrollRef.current || document.hidden) return;
      const docHeight = document.documentElement?.scrollHeight ?? 0;
      const winHeight = window.innerHeight || 0;
      if (docHeight >= targetY + Math.min(200, winHeight * 0.25)) {
        requestAnimationFrame(() => {
          if (!cancelled && !hasRestoredWindowScrollRef.current && !document.hidden) {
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

  // Query live matches only when authenticated, LIVE scope AND Load Data are active
  useEffect(() => {
    if (!isAuthenticated || activeScope !== 'LIVE' || !isDataInteractive) {
      setLiveFixtures([]);
      setLiveGroups([]);
      setIsLoadingLivePredictions(false);
      return;
    }
    void fetchLivePredictions();
  }, [
    isAuthenticated,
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

  useVisibilityPausedInterval(
    () => {
      void fetchLivePredictions();
    },
    15000,
    isAuthenticated && activeScope === 'LIVE' && isDataInteractive
  );

  // Poll live scores only while authenticated, Load Data is ON, idle, and tab is visible
  useEffect(() => {
    if (!isAuthenticated || !isDataInteractive) {
      lastLiveScoresSigRef.current = '';
      setLiveScores((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    void fetchLiveScores();
  }, [isAuthenticated, isDataInteractive, fetchLiveScores]);

  useVisibilityPausedInterval(
    () => {
      void fetchLiveScores();
    },
    activeScope === 'LIVE' ? 15000 : 30000,
    isAuthenticated && isDataInteractive
  );

  // Refresh leagues catalog only while authenticated, Load Data is ON and idle
  useEffect(() => {
    if (!isAuthenticated || !isDataInteractive) {
      if (!isLoadDataEnabled || !isAuthenticated) {
        setLeaguesCatalog([]);
      }
      return;
    }
    let cancelled = false;
    void Promise.all([
      EngineService.getLeaguesCatalog(dataRefreshVersion > 0),
      EngineService.getLeaguePerformanceRankings(dataRefreshVersion > 0).catch(() => null),
    ]).then(([catalog]) => {
      if (!cancelled && Array.isArray(catalog)) {
        setLeaguesCatalog(catalog);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, isDataInteractive, isLoadDataEnabled, dataRefreshVersion]);

  const handleLeaguePerformanceUpdated = useCallback(() => {
    if (!isAuthenticated || !isDataInteractive) return;
    forceNextFixturesRefreshRef.current = true;
    void EngineService.getLeaguesCatalog(true)
      .then((catalog) => {
        if (Array.isArray(catalog)) {
          setLeaguesCatalog(catalog);
        }
      })
      .catch(() => {});
    setDataRefreshVersion((v) => v + 1);
  }, [isAuthenticated, isDataInteractive]);

  useEffect(() => {
    const onPerfUpdated = () => {
      if (!isAuthenticated || !isDataInteractive) return;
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
      setIsTerminalOpen(false);
      setIsAccountModalOpen(false);
      setIsErrorLogModalOpen(false);
      setErrorLogs([]);
      setHasResolvedLoadDataGate(false);
      hasHydratedSettingsFavsRef.current = false;
      hasCheckedResumeJobRef.current = false;
      void ClientCache.clearDynamicData();
    }
  }, [isAuthPending, isAuthenticated, clearAllUiData]);

  // Mount & auth-gated initialization
  useEffect(() => {
    let isCancelled = false;

    const runStartup = async () => {
      applyColorTheme(getActiveColorThemeId());
      const meta = await EngineService.getBrowserDatabaseMetadata().catch(() => null);
      if (isCancelled) return;
      setHasBrowserStoredDb(
        Boolean(meta && (meta.predictionsCount > 0 || meta.upcomingCount > 0 || meta.historicalCount > 0))
      );

      if (!isAuthenticated) return;

      // Immediately hydrate stored upcoming matches & predictions from Browser IndexedDB on startup
      await hydrateFromBrowserIndexedDb();
      if (isCancelled) return;

      isRunningStartupSyncRef.current = true;
      try {
        const syncResult = await EngineService.autoSyncDatabase({
          onRestored: (msg) => {
            if (!isCancelled) {
              hasInitializedDateFilterRef.current = false;
              forceNextFixturesRefreshRef.current = true;
              setHasBrowserStoredDb(true);
              showNotification(msg, 'success');
            }
          },
          onSaved: () => {
            if (!isCancelled) {
              setHasBrowserStoredDb(true);
            }
          },
        });
        if (!isCancelled && syncResult.action === 'RESTORED') {
          await ClientCache.clearDynamicData().catch(() => {});
          hasInitializedDateFilterRef.current = false;
          forceNextFixturesRefreshRef.current = true;
          setDataRefreshVersion((v) => v + 1);
          void fetchFixtures({ forceRefresh: true });
        }
      } catch {
        // Non-fatal startup browser DB sync notice
      } finally {
        isRunningStartupSyncRef.current = false;
      }

      if (isCancelled) return;
      await fetchSettingsAndProviders();
      if (!isCancelled && !EngineService.isClientLoadDataBlocked()) {
        // Ensure full upcoming match list + predictions snapshot exists in Browser IndexedDB
        const cachedFull = await ClientCache.getCachedFullUpcomingSnapshot().catch(() => null);
        if (!cachedFull?.data?.fixtures?.length) {
          void EngineService.queryFixtures({
            league: 'ALL',
            dateFilter: 'ALL',
            search: '',
            sortBy: 'DEFAULT',
            marketFilter: 'MOST_LIKELY',
          }).catch(() => null);
        }
      }
      if (!isCancelled && isAdmin) {
        void checkForNewErrorLogs(true);
      }
    };

    void runStartup();

    const onDbRestored = () => {
      setHasBrowserStoredDb(true);
      hasInitializedDateFilterRef.current = false;
      forceNextFixturesRefreshRef.current = true;
      if (isRunningStartupSyncRef.current) return;
      const wasEnabled = isLoadDataEnabledRef.current;
      void (async () => {
        await ClientCache.clearDynamicData().catch(() => {});
        await fetchSettingsAndProviders();
        if (wasEnabled) {
          setDataRefreshVersion((v) => v + 1);
        }
      })();
    };
    const onDbSynced = () => {
      setHasBrowserStoredDb(true);
    };

    window.addEventListener('browser-db-restored', onDbRestored);
    window.addEventListener('browser-db-synced', onDbSynced);

    const handleWindowError = (event: ErrorEvent) => {
      const details = {
        filename: event.filename,
        lineno: event.lineno,
        colno: event.colno,
        stack: event.error?.stack,
      };
      if (isIgnoredHmrWebSocketError(event.message || '', details)) {
        event.preventDefault();
        return;
      }
      if (isAuthenticated && isAdmin) {
        void EngineService.recordTerminalLog({
          level: 'ERROR',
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
      const details = reason instanceof Error ? { stack: reason.stack } : reason;
      if (isIgnoredHmrWebSocketError(msg, details)) {
        event.preventDefault();
        return;
      }
      if (isAuthenticated && isAdmin) {
        void EngineService.recordTerminalLog({
          level: 'ERROR',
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
      window.removeEventListener('browser-db-restored', onDbRestored);
      window.removeEventListener('browser-db-synced', onDbSynced);
      window.removeEventListener('error', handleWindowError);
      window.removeEventListener('unhandledrejection', handleUnhandledRejection);
    };
  }, [isAuthenticated, isAdmin, hydrateFromBrowserIndexedDb, fetchSettingsAndProviders, checkForNewErrorLogs, isIgnoredHmrWebSocketError, showNotification]);

  useVisibilityPausedInterval(
    () => {
      void checkForNewErrorLogs(true);
    },
    10000,
    isAuthenticated && isAdmin,
    { runOnVisible: false }
  );

  // Attach to any in-flight background job once authenticated Admin & Load Data gate resolves ON
  useEffect(() => {
    if (!isAuthenticated || !isAdmin || !hasResolvedLoadDataGate || !isLoadDataEnabled || hasCheckedResumeJobRef.current) return;
    hasCheckedResumeJobRef.current = true;

    const resumeController = new AbortController();
    void (async () => {
      try {
        const runningJob = await EngineService.getActiveSyncJob();
        if (!runningJob || resumeController.signal.aborted || syncAbortControllerRef.current) return;
        syncAbortControllerRef.current = resumeController;
        const isPred = runningJob.jobType === 'PREDICTIONS';
        if (isPred) setIsCalculatingPredictions(true);
        else setIsSyncingData(true);
        setActiveSyncJob(runningJob);

        const pollRes = await EngineService.pollBackgroundJob(runningJob.id, {
          onProgress: (updatedJob) => {
            if (!resumeController.signal.aborted) {
              setActiveSyncJob(updatedJob);
            }
          },
          signal: resumeController.signal,
          pollIntervalMs: 900,
          inactivityTimeoutMs: 135_000,
          maxDurationMs: isPred ? 6 * 60 * 1000 : 9 * 60 * 1000,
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
    })();

    return () => {
      resumeController.abort();
    };
  }, [
    hasResolvedLoadDataGate,
    isLoadDataEnabled,
    reloadAllUiDataAfterProcess,
    checkForNewErrorLogs,
    showNotification,
  ]);

  const handleSaveSettings = async (
    newSettings: Partial<EngineSettings>,
    options?: { skipOverlay?: boolean }
  ) => {
    if (newSettings.colorTheme) {
      await EngineService.saveAccountPreferences({ colorTheme: newSettings.colorTheme }).catch(() => false);
      setSettings((prev) => (prev ? { ...prev, colorTheme: newSettings.colorTheme } : prev));
    }
    if (!isAdmin) {
      if (!options?.skipOverlay) {
        triggerSavedOverlay('Preferences Saved');
      }
      return;
    }
    if (!isLoadDataEnabled) {
      if (newSettings.colorTheme && !options?.skipOverlay) {
        triggerSavedOverlay('Preferences Saved');
        return;
      }
      showNotification('Turn on Load Data before modifying database settings.', 'info');
      return;
    }
    try {
      const updated = await EngineService.updateSettings(newSettings);
      setSettings(updated);
      if (!options?.skipOverlay) {
        triggerSavedOverlay('Settings Saved');
      }
      await fetchFixtures({ forceRefresh: true });
      await fetchSettingsAndProviders();
    } catch (e) {
      console.error('Failed to update settings:', e);
    }
  };

  const handleRefresh = async () => {
    // 1. Immediately retrieve and load upcoming matches & predictions from Browser IndexedDB
    await hydrateFromBrowserIndexedDb();

    // 2. Restore server DB/predictions from Browser IndexedDB if server restarted or lost predictions
    isRunningStartupSyncRef.current = true;
    try {
      const syncRes = await EngineService.autoSyncDatabase({
        onRestored: (msg) => {
          hasInitializedDateFilterRef.current = false;
          forceNextFixturesRefreshRef.current = true;
          setHasBrowserStoredDb(true);
          showNotification(msg, 'success');
        },
        onSaved: () => {
          setHasBrowserStoredDb(true);
        },
      });
      if (syncRes.action === 'RESTORED') {
        await ClientCache.clearDynamicData().catch(() => {});
      }
    } catch {
      // Non-fatal pull-to-refresh browser DB sync check
    } finally {
      isRunningStartupSyncRef.current = false;
    }

    await fetchSettingsAndProviders();
    if (EngineService.isClientLoadDataBlocked()) {
      return;
    }

    const params = latestQueryParamsRef.current;
    const isAlreadyFullUpcomingQuery =
      params.selectedLeague === 'ALL' &&
      params.dateFilter === 'ALL' &&
      !params.debouncedSearchQuery.trim() &&
      params.sortBy === 'DEFAULT' &&
      params.marketChoiceFilter === 'MOST_LIKELY';

    await Promise.all([
      fetchFixtures({ forceRefresh: true }),
      !isAlreadyFullUpcomingQuery
        ? EngineService.queryFixtures(
            {
              league: 'ALL',
              dateFilter: 'ALL',
              search: '',
              sortBy: 'DEFAULT',
              marketFilter: 'MOST_LIKELY',
            },
            { forceRefresh: true }
          ).catch(() => null)
        : Promise.resolve(null),
      EngineService.getLeaguesCatalog(true).then((catalog) => {
        if (Array.isArray(catalog)) setLeaguesCatalog(catalog);
      }),
      EngineService.getLeaguePerformanceRankings(true).catch(() => null),
      fetchLiveScores(),
      activeScope === 'LIVE' ? fetchLivePredictions() : Promise.resolve(),
    ]);

    skipNextAutoFixturesFetchRef.current = true;
    setDataRefreshVersion((v) => v + 1);

    // Keep Browser IndexedDB synchronized if server has newer predictions/upcoming fixtures
    void EngineService.autoSyncDatabase({
      onSaved: () => {
        setHasBrowserStoredDb(true);
      },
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
        hasInitializedDateFilterRef.current = false;
        forceNextFixturesRefreshRef.current = true;
        await fetchSettingsAndProviders();
        showNotification(res.message || 'Load Data switched ON.', 'success');
      } else {
        EngineService.setClientLoadDataEnabled(false, true);
        lastLiveScoresSigRef.current = '';
        setFixtures([]);
        setFixtureGroups([]);
        setLiveFixtures([]);
        setLiveGroups([]);
        setLiveScores([]);
        setLeaguesCatalog([]);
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

  const topWinningLeagues = useMemo(
    () => leaguesCatalog.filter((l) => l.isTopWinning),
    [leaguesCatalog]
  );

  const mostLosingLeagues = useMemo(
    () => leaguesCatalog.filter((l) => l.isMostLosing),
    [leaguesCatalog]
  );

  const handleSelectTeamSuggestion = useCallback(
    (team: TeamSuggestionDTO) => {
      const cleanName = team.name.trim();
      setSearchQuery(cleanName);
      setDebouncedSearchQuery(cleanName);
      setActiveTab('FIXTURES');

      if (selectedLeague === 'FAVORITES') {
        if (!isLeagueFavorited(team.leagueCode, team.leagueName, favorites)) {
          setSelectedLeague('ALL');
        }
      } else if (selectedLeague === 'TOP_WINNING') {
        const inTopWinning = topWinningLeagues.some((l) =>
          isFavoriteLeagueMatch(
            { code: l.code, name: l.name, country: l.country },
            team.leagueCode,
            team.leagueName
          )
        );
        if (!inTopWinning) {
          setSelectedLeague('ALL');
        }
      } else if (selectedLeague === 'EXCLUDE_LOSING') {
        const inMostLosing = mostLosingLeagues.some((l) =>
          isFavoriteLeagueMatch(
            { code: l.code, name: l.name, country: l.country },
            team.leagueCode,
            team.leagueName
          )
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
        setActiveScope('LIVE');
        return;
      }

      if (team.nextMatch) {
        if (team.nextMatch.status === 'LIVE') {
          setActiveScope('LIVE');
          return;
        }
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
        setActiveScope('HISTORY');
      }
    },
    [selectedLeague, dateFilter, favorites, topWinningLeagues, mostLosingLeagues]
  );

  const handleOpenSettings = useCallback(() => setIsSettingsOpen(true), []);
  const handleCloseSettings = useCallback(() => setIsSettingsOpen(false), []);
  const handleOpenTerminal = useCallback(() => setIsTerminalOpen(true), []);
  const handleCloseTerminal = useCallback(() => setIsTerminalOpen(false), []);
  const handleOpenLeagueModal = useCallback(() => setIsLeagueModalOpen(true), []);
  const handleRefreshErrorLogs = useCallback(() => void checkForNewErrorLogs(false), [checkForNewErrorLogs]);
  const handleCloseMobileDetail = useCallback(() => setIsMobileDetailOpen(false), []);
  const handleOpenAccount = useCallback(() => setIsAccountModalOpen(true), []);
  const handleCloseAccount = useCallback(() => setIsAccountModalOpen(false), []);

  const handleSignedOutOrDeleted = useCallback(async () => {
    setIsAccountModalOpen(false);
    setIsSettingsOpen(false);
    setIsTerminalOpen(false);
    setIsErrorLogModalOpen(false);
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
          onDismiss={() => {
            if (notificationTimerRef.current) {
              clearTimeout(notificationTimerRef.current);
              notificationTimerRef.current = null;
            }
            setNotification(null);
          }}
        />
        <SavedOverlayToast
          isOpen={Boolean(savedOverlayMessage)}
          message={savedOverlayMessage ?? 'Settings Saved'}
          onDismiss={() => setSavedOverlayMessage(null)}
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
    <div className="min-h-screen bg-transparent text-theme-main flex flex-col font-sans transition-colors">
      {/* Toast Notification */}
      <Toast
        message={notification?.message ?? null}
        type={notification?.type ?? 'info'}
        onDismiss={() => {
          if (notificationTimerRef.current) {
            clearTimeout(notificationTimerRef.current);
            notificationTimerRef.current = null;
          }
          setNotification(null);
        }}
      />
      <SavedOverlayToast
        isOpen={Boolean(savedOverlayMessage)}
        message={savedOverlayMessage ?? 'Settings Saved'}
        onDismiss={() => setSavedOverlayMessage(null)}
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
          onSelectTab={setActiveTab}
          selectedLeague={selectedLeague}
          onSelectLeague={setSelectedLeague}
          onOpenTerminal={isAdmin ? handleOpenTerminal : undefined}
          onOpenLeagueModal={handleOpenLeagueModal}
          theme={theme}
          onToggleTheme={toggleTheme}
          totalMatchesCount={totalDatabaseCount || stats?.upcomingCount || fixtures.length}
          liveMatchesCount={liveScores.length}
          topWinningCount={topWinningLeagues.length}
          mostLosingCount={mostLosingLeagues.length}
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
            <main className="flex-1 w-full max-w-7xl mx-auto px-2.5 sm:px-4 lg:px-5 py-2.5 space-y-2.5 pb-20 lg:pb-5">
              {/* Blocking Job Overlay when Full Data Sync or Calculate Predictions is in progress */}
              {isProcessingActive && (
                <SyncLockOverlay
                  job={activeSyncJob}
                  onCancel={async (jobId) => {
                    syncAbortControllerRef.current?.abort();
                    syncAbortControllerRef.current = null;
                    setActiveSyncJob(null);
                    setIsSyncingData(false);
                    setIsCalculatingPredictions(false);
                    if (jobId) {
                      await EngineService.cancelSyncJob(jobId);
                    }
                  }}
                />
              )}

              {/* Central Animated Load Data Gate Card when switched off or loading */}
              <LoadDataOverlayCard
                isOpen={
                  (isLoadDataBlocked || isTogglingLoadData) &&
                  !isSettingsOpen &&
                  !isTerminalOpen &&
                  !isErrorLogModalOpen &&
                  !isAccountModalOpen &&
                  !isProcessingActive
                }
                isLoading={isTogglingLoadData}
                disabled={isTogglingLoadData || isProcessingActive}
                canEnable={isAdmin}
                title={
                  sqliteGate?.blockedReason === 'MISSING_DB_ON_PREVIEW'
                    ? hasBrowserStoredDb
                      ? 'Server Restarted — DB in Browser'
                      : 'Load Data Off — No Local DB'
                    : 'Load Data Switched Off'
                }
                subtitle={
                  sqliteGate?.blockedReason === 'MISSING_DB_ON_PREVIEW' && hasBrowserStoredDb
                    ? 'A full database snapshot is safely preserved in your browser. Click below to restore instantly.'
                    : undefined
                }
                actionLabel={
                  sqliteGate?.blockedReason === 'MISSING_DB_ON_PREVIEW' && hasBrowserStoredDb
                    ? 'Restore DB from Browser'
                    : 'Load Data ON'
                }
                onEnableLoadData={() => {
                  if (sqliteGate?.blockedReason === 'MISSING_DB_ON_PREVIEW' && hasBrowserStoredDb) {
                    setIsTogglingLoadData(true);
                    void EngineService.restoreDatabaseFromBrowser()
                      .then((res) => {
                        if (res.success) {
                          showNotification('Database successfully restored from browser storage!', 'success');
                          return handleToggleLoadData(true);
                        } else {
                          showNotification(res.error || 'Failed to restore database from browser.', 'danger');
                          return handleToggleLoadData(true);
                        }
                      })
                      .finally(() => setIsTogglingLoadData(false));
                  } else {
                    void handleToggleLoadData(true);
                  }
                }}
              />

              {activeTab === 'FIXTURES' && (
                <div key={`fixtures-tab-${uiReloadEpoch}`} className={`w-full grid grid-cols-12 gap-3 lg:gap-3.5 items-start ${isProcessingActive ? 'pointer-events-none opacity-40 select-none' : ''}`}>
                  {/* Master Feed Column */}
                  <div className="col-span-12 lg:col-span-7 xl:col-span-7 min-w-0">
                    <FixturesList
                      fixtures={fixtures}
                      fixtureGroups={fixtureGroups}
                      totalDatabaseCount={totalDatabaseCount}
                      liveScores={liveScores}
                      liveFixtures={liveFixtures}
                      liveGroups={liveGroups}
                      leaguesCatalog={leaguesCatalog}
                      activeScope={activeScope}
                      onSelectScope={setActiveScope}
                      isLoading={isLoadingFixtures}
                      isLoadingLive={isLoadingLivePredictions}
                      onSelectDetail={handleSelectFixture}
                      selectedLeague={selectedLeague}
                      onSelectLeague={setSelectedLeague}
                      dateFilter={dateFilter}
                      setDateFilter={setDateFilter}
                      marketChoiceFilter={marketChoiceFilter}
                      setMarketChoiceFilter={handleSelectMarketChoiceFilter}
                      searchQuery={searchQuery}
                      setSearchQuery={setSearchQuery}
                      viewMode={viewMode}
                      setViewMode={setViewMode}
                      isLeagueModalOpen={isLeagueModalOpen}
                      setIsLeagueModalOpen={setIsLeagueModalOpen}
                      sortBy={sortBy}
                      onSelectSortBy={setSortBy}
                      selectedFixtureId={selectedDetailFixture?.id}
                      isProcessingActive={isProcessingActive}
                      onTriggerFullSync={handleResetAndSyncData}
                      refreshKey={dataRefreshVersion}
                      isLoadDataEnabled={isDataInteractive}
                      onAddSelection={handleToggleSelection}
                      selectedSelections={betSelections}
                    />
                  </div>

                  {/* Detail Inspector Column (Mounted Only on Desktop lg+ Viewports to Save Mobile RAM) */}
                  {isDesktopViewport && (
                    <div className="hidden lg:block lg:col-span-5 xl:col-span-5 sticky top-[3.25rem] h-[calc(100vh-3.875rem)] rounded-3xl bg-theme-glass border border-theme-subdued shadow-theme-md overflow-hidden">
                      <MatchDetailView
                        fixture={selectedDetailFixture}
                        isPanel={true}
                        onAddSelection={handleToggleSelection}
                        selectedSelections={betSelections}
                        isLoadDataEnabled={isDataInteractive}
                      />
                    </div>
                  )}
                </div>
              )}

              {activeTab === 'ACCAS' && (
                <div key={`accas-tab-${uiReloadEpoch}`} className={`max-w-4xl mx-auto w-full ${isProcessingActive ? 'pointer-events-none opacity-40 select-none' : ''}`}>
                  <DailyFeaturedTip
                    onSelectDetail={handleSelectFixture}
                    onAddSelection={handleToggleSelection}
                    onAddCombo={handleAddComboSelections}
                    selectedSelections={betSelections}
                    refreshKey={dataRefreshVersion}
                    isLoadDataEnabled={isDataInteractive}
                  />
                </div>
              )}

              {activeTab === 'STANDINGS' && (
                <div key={`standings-tab-${uiReloadEpoch}`} className={`max-w-6xl mx-auto w-full ${isProcessingActive ? 'pointer-events-none opacity-40 select-none' : ''}`}>
                  <LeagueStandings
                    selectedLeague={selectedLeague}
                    onSelectLeague={setSelectedLeague}
                    onTriggerFullSync={handleResetAndSyncData}
                    refreshKey={dataRefreshVersion}
                    isLoadDataEnabled={isDataInteractive}
                  />
                </div>
              )}

              {activeTab === 'HISTORY' && (
                <div key={`history-tab-${uiReloadEpoch}`} className={`max-w-4xl mx-auto w-full ${isProcessingActive ? 'pointer-events-none opacity-40 select-none' : ''}`}>
                  <PredictionHistoryView
                    isProcessingActive={isProcessingActive}
                    onTriggerFullSync={handleResetAndSyncData}
                    onSelectDetail={handleSelectFixture}
                    refreshKey={dataRefreshVersion}
                    reopenEpoch={historyOpenEpoch}
                    onShowToast={showNotification}
                    isLoadDataEnabled={isDataInteractive}
                    onLeaguePerformanceUpdated={handleLeaguePerformanceUpdated}
                  />
                </div>
              )}

              {activeTab === 'BETS' && (
                <div key={`bets-tab-${uiReloadEpoch}`} className={`max-w-4xl mx-auto w-full ${isProcessingActive ? 'pointer-events-none opacity-40 select-none' : ''}`}>
                  <BetsView refreshKey={dataRefreshVersion} isLoadDataEnabled={isDataInteractive} />
                </div>
              )}
            </main>
          </PullToRefresh>
        </div>
      </div>

      {/* Fullscreen Match Detail Page Drawer (mobile & tablet viewports) */}
      {isMobileDetailOpen && selectedDetailFixture && (
        <div className="lg:hidden">
          <MatchDetailDrawer
            fixture={selectedDetailFixture}
            onClose={handleCloseMobileDetail}
            onAddSelection={handleToggleSelection}
            selectedSelections={betSelections}
            isLoadDataEnabled={isDataInteractive}
          />
        </div>
      )}

      {/* Floating Bet Slip Builder Tray */}
      {betSelections.length > 0 && (
        <BetSlipDrawer
          selections={betSelections}
          onRemoveSelection={handleRemoveSelection}
          onClearSelections={handleClearSelections}
          onBetPlaced={() => {
            triggerSavedOverlay('Bet Placed');
            if (isLoadDataEnabled) {
              forceNextFixturesRefreshRef.current = true;
            }
            setDataRefreshVersion((v) => v + 1);
          }}
          showToast={showNotification}
        />
      )}

      {/* Terminal Logs Modal (Mounted Only When Open) */}
      {isTerminalOpen && (
        <TerminalModal
          isOpen={isTerminalOpen}
          onClose={handleCloseTerminal}
        />
      )}

      {/* Auto-Bound Error Log Modal (surfaces SQLite/database/runtime errors immediately) */}
      {isErrorLogModalOpen && (
        <ErrorLogModal
          isOpen={isErrorLogModalOpen}
          onClose={handleDismissErrorLogModal}
          errors={errorLogs}
          isLoading={isLoadingErrorLogs}
          onRefresh={handleRefreshErrorLogs}
          onClearErrors={async () => {
            await EngineService.clearTerminalLogs();
            acknowledgedErrorIdsRef.current.clear();
            lastErrorIdsSigRef.current = '';
            setErrorLogs([]);
            setIsErrorLogModalOpen(false);
          }}
          onOpenTerminal={() => {
            handleDismissErrorLogModal();
            setIsTerminalOpen(true);
          }}
        />
      )}

      {/* Settings Full Page (Mounted Only When Open; Tab & Form State Persisted) */}
      {isSettingsOpen && (
        <SettingPage
          isOpen={isSettingsOpen}
          onClose={handleCloseSettings}
          settings={settings}
          providers={providers}
          stats={stats}
          onSaveSettings={handleSaveSettings}
          onResetAndSync={handleResetAndSyncData}
          isResettingAndSyncing={isProcessingActive || isSeeding}
          theme={theme}
          onToggleTheme={toggleTheme}
          isSyncingData={isProcessingActive}
          onCalculatePredictions={handleCalculatePredictions}
          onOpenTerminal={
            isAdmin
              ? () => {
                  setIsSettingsOpen(false);
                  setIsTerminalOpen(true);
                }
              : undefined
          }
          onRefreshMetrics={handleRefresh}
          sqliteGate={sqliteGate}
          scrapingGate={scrapingGate}
          loadDataEnabled={isLoadDataEnabled}
          isTogglingLoadData={isTogglingLoadData}
          onToggleLoadData={handleToggleLoadData}
          onTriggerSavedOverlay={triggerSavedOverlay}
          onShowToast={showNotification}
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

      {/* Floating Bottom Navigation Dock (Mobile Only) */}
      <BottomNavDock
        activeTab={activeTab}
        onSelectTab={setActiveTab}
      />
    </div>
  );
}
