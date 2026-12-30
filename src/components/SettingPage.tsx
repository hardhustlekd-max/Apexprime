import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Database,
  TrendingUp,
  Trophy,
  User as UserIcon,
} from 'lucide-react';
import {
  EngineSettings,
  LeaguePerformanceRankingsResponse,
  LeagueVolatilityRecord,
  ProviderStatus,
  ScrapingGateState,
  SqliteGateState,
} from '../core/types.js';
import { EngineService } from '../services/engineService.js';
import { ClientCache } from '../core/clientCache.js';
import { applyColorTheme, getActiveColorThemeId } from '../core/themeEngine.js';
import {
  clearWorkspacePersistence,
  usePersistedState,
  useRestoredContainerScroll,
} from '../core/workspacePersistence.js';
import { ACCOUNT_MANAGEMENT_ENABLED, PUBLIC_ACCESS_MODE } from '../core/accessConfig.js';
import { PWAInstallButton } from './PWAInstallButton.js';
import { Button, SegmentedTabs, hasActiveModalDialog } from './ui/index.js';
import { BACK_LAYER_PRIORITY, useBackNavigationLayer } from '../core/mobileBackNavigation.js';
import { DataSyncSection } from './settings/DataSyncSection.js';
import { PredictionsSection } from './settings/PredictionsSection.js';
import {
  LeagueCandidateOption,
  LeagueRankingOverridePayload,
  LeagueRankingsFilterMode,
  LeagueRankingsSection,
} from './settings/LeagueRankingsSection.js';
import { AppearanceSection } from './settings/AppearanceSection.js';
import { SettingsRow, SettingsSection, SettingsToggle } from './settings/SettingsPrimitives.js';

type StoredSettingsTab =
  | 'DATA'
  | 'PREDICTIONS'
  | 'LEAGUE_RANKINGS'
  | 'STORAGE'
  | 'APPEARANCE'
  | 'UI';
type ActiveSettingsTab = 'DATA' | 'PREDICTIONS' | 'LEAGUE_RANKINGS' | 'APPEARANCE';

interface NavItem {
  id: ActiveSettingsTab;
  label: string;
  shortLabel: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
}

// Engine navigation only. Appearance moved to the top-level Settings page
// (section 3.8): Settings = Appearance, Notifications, Account, About;
// Engine = the operator tooling below, behind one "Engine & data" row.
const NAV_ITEMS: NavItem[] = [
  {
    id: 'DATA',
    label: 'Data & Storage',
    shortLabel: 'Data & Storage',
    description: 'Pipeline switch, sync, SQLite backups, and maintenance.',
    icon: Database,
  },
  {
    id: 'PREDICTIONS',
    label: 'Predictions',
    shortLabel: 'Predictions',
    description: 'Calculations, JSON export, and league volatility gates.',
    icon: TrendingUp,
  },
  {
    id: 'LEAGUE_RANKINGS',
    label: 'League Rankings',
    shortLabel: 'Rankings',
    description: 'Top winning and most losing leagues ranked by the learning algorithm.',
    icon: Trophy,
  },
];

interface SettingPageProps {
  isOpen: boolean;
  onClose: () => void;
  settings: EngineSettings | null;
  viewMode: 'WIREFRAME' | 'CARDS';
  keepAwake: boolean;
  onViewModeChange: (mode: 'WIREFRAME' | 'CARDS') => void;
  onKeepAwakeChange: (enabled: boolean) => void;
  providers: ProviderStatus[];
  onSaveSettings: (
    newSettings: Partial<EngineSettings>,
    options?: { skipOverlay?: boolean }
  ) => void | boolean | Promise<boolean | void>;
  onResetAndSync?: (resetData?: boolean) => void | Promise<void>;
  isResettingAndSyncing?: boolean;
  isSyncingData?: boolean;
  onCalculatePredictions?: (resetData?: boolean) => void | Promise<void>;
  stats?: {
    totalMatches: number;
    totalTeams: number;
    leagues: any[];
    rawFeedsCount?: number;
    upcomingCount?: number;
    predictionsCount?: number;
  };
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onRefreshMetrics?: () => void | Promise<void>;
  sqliteGate?: SqliteGateState | null;
  scrapingGate?: ScrapingGateState | null;
  loadDataEnabled?: boolean;
  isTogglingLoadData?: boolean;
  onToggleLoadData?: (enabled: boolean) => Promise<void> | void;
  onTriggerSavedOverlay?: (message?: string) => void;
  onShowToast?: (message: string, type?: 'success' | 'info' | 'danger') => void;
  authUser?: {
    id: string;
    name: string;
    email: string;
    role?: string | null;
  } | null;
  onOpenAccount?: () => void;
  onLeaguePerformanceUpdated?: (rankings?: LeaguePerformanceRankingsResponse) => void;
}

export const SettingPage: React.FC<SettingPageProps> = ({
  isOpen,
  onClose,
  settings,
  viewMode,
  keepAwake,
  onViewModeChange,
  onKeepAwakeChange,
  onSaveSettings,
  onResetAndSync,
  isResettingAndSyncing,
  isSyncingData,
  onCalculatePredictions,
  stats,
  theme,
  onToggleTheme,
  onRefreshMetrics,
  sqliteGate,
  scrapingGate,
  loadDataEnabled,
  isTogglingLoadData = false,
  onToggleLoadData,
  onShowToast,
  authUser,
  onOpenAccount,
  onLeaguePerformanceUpdated,
}) => {
  const isAdmin = PUBLIC_ACCESS_MODE || String(authUser?.role || '').toLowerCase() === 'admin';
  const [rawActiveTab, setRawActiveTab] = usePersistedState<StoredSettingsTab>(
    'settings.activeTab',
    'DATA'
  );
  // Top-level split (section 3.8): Settings (user preferences) vs Engine
  // (operator tooling). Appearance is the first section of Settings.
  const [settingsView, setSettingsView] = usePersistedState<'SETTINGS' | 'ENGINE'>(
    'settings.view',
    'SETTINGS'
  );
  const activeTab: ActiveSettingsTab =
    rawActiveTab === 'UI' || rawActiveTab === 'APPEARANCE'
      ? 'APPEARANCE'
      : rawActiveTab === 'LEAGUE_RANKINGS'
      ? 'LEAGUE_RANKINGS'
      : rawActiveTab === 'PREDICTIONS'
      ? 'PREDICTIONS'
      : 'DATA';
  // Inside the Engine view there is no Appearance tab; fall back to Data.
  const engineTab: Exclude<ActiveSettingsTab, 'APPEARANCE'> =
    activeTab === 'APPEARANCE' ? 'DATA' : activeTab;
  const activeNav = NAV_ITEMS.find((item) => item.id === engineTab) || NAV_ITEMS[0];

  const [activeThemeId, setActiveThemeId] = useState<string>(
    settings?.colorTheme || getActiveColorThemeId()
  );
  const bodyScrollRef = useRef<HTMLDivElement>(null);
  useRestoredContainerScroll('settingsBody', bodyScrollRef, isOpen);

  useEffect(() => {
    if (settings?.colorTheme) {
      setActiveThemeId(settings.colorTheme);
      applyColorTheme(settings.colorTheme);
    }
  }, [settings?.colorTheme]);

  const handleSelectColorTheme = (themeId: string) => {
    setActiveThemeId(themeId);
    applyColorTheme(themeId);
    onSaveSettings({ colorTheme: themeId as any });
  };

  const [isConfirmingReset, setIsConfirmingReset] = useState(false);
  const [resetFullSyncData, setResetFullSyncData] = usePersistedState<boolean>(
    'settings.resetFullSyncData',
    false
  );
  const [isConfirmingCalc, setIsConfirmingCalc] = useState(false);
  const [resetCalcData, setResetCalcData] = usePersistedState<boolean>(
    'settings.resetCalcData',
    false
  );

  const [storageStatus, setStorageStatus] = useState<any>(null);
  const [scraperStatus, setScraperStatus] = useState<any>(null);
  const [localStats, setLocalStats] = useState<any>(stats);
  const [isRefreshingMetrics, setIsRefreshingMetrics] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);

  const [exportSort, setExportSort] = usePersistedState<'default' | 'desc' | 'asc'>(
    'settings.exportSort',
    'default'
  );
  const [leagueVolatilities, setLeagueVolatilities] = useState<LeagueVolatilityRecord[]>([]);
  const [isLoadingVolatility, setIsLoadingVolatility] = useState<boolean>(false);
  const [isCalibratingVolatility, setIsCalibratingVolatility] = useState<boolean>(false);
  const [volatilityMessage, setVolatilityMessage] = useState<string | null>(null);
  const [volatilitySearch, setVolatilitySearch] = usePersistedState<string>(
    'settings.volatilitySearch',
    ''
  );
  const [volatilityTierFilter, setVolatilityTierFilter] = usePersistedState<
    'ALL' | 'HIGH' | 'STANDARD'
  >('settings.volatilityTierFilter', 'ALL');

  const [leagueRankings, setLeagueRankings] =
    useState<LeaguePerformanceRankingsResponse | null>(() =>
      EngineService.getCachedLeaguePerformanceRankingsSnapshotSync()
    );
  const [isLoadingRankings, setIsLoadingRankings] = useState<boolean>(false);
  const [isRecomputingRankings, setIsRecomputingRankings] = useState<boolean>(false);
  const [isClearingImportedRankings, setIsClearingImportedRankings] = useState<boolean>(false);
  const [mutatingLeagueKey, setMutatingLeagueKey] = useState<string | null>(null);
  const [rankingsError, setRankingsError] = useState<string | null>(null);
  const [rankingsFilterMode, setRankingsFilterMode] =
    usePersistedState<LeagueRankingsFilterMode>('settings.rankingsFilterMode', 'BOTH');
  const [rankingsSearch, setRankingsSearch] = usePersistedState<string>(
    'settings.rankingsSearch',
    ''
  );

  const [isUploadingDb, setIsUploadingDb] = useState<boolean>(false);
  const [isWipingAll, setIsWipingAll] = useState<boolean>(false);
  const [isConfirmingWipeAll, setIsConfirmingWipeAll] = useState<boolean>(false);
  const [internalTogglingLoadData, setInternalTogglingLoadData] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const wipeReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshMetricsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (wipeReloadTimerRef.current) {
        clearTimeout(wipeReloadTimerRef.current);
        wipeReloadTimerRef.current = null;
      }
      if (refreshMetricsTimerRef.current) {
        clearTimeout(refreshMetricsTimerRef.current);
        refreshMetricsTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (stats) setLocalStats(stats);
  }, [stats]);

  const fetchStorageStatus = async () => {
    try {
      const data = await EngineService.getStorageStatus();
      if (isMountedRef.current && data) setStorageStatus(data);
    } catch (err) {
      console.error('Error checking database storage status:', err);
    }
  };

  const fetchScraperStatus = async () => {
    try {
      const data = await EngineService.getScraperStatus();
      if (isMountedRef.current && data) setScraperStatus(data);
    } catch (err) {
      console.error('Error checking Scraper status:', err);
    }
  };

  const fetchFreshStats = async () => {
    try {
      const s = await EngineService.getStats();
      if (isMountedRef.current && s) setLocalStats(s);
    } catch (err) {
      console.error('Error fetching fresh stats:', err);
    }
  };

  const fetchLeagueVolatilities = async () => {
    setIsLoadingVolatility(true);
    try {
      const res = await EngineService.getLeagueVolatilities();
      if (isMountedRef.current && res.success) setLeagueVolatilities(res.leagues);
    } finally {
      if (isMountedRef.current) setIsLoadingVolatility(false);
    }
  };

  const fetchLeagueRankings = async (forceRefresh = false) => {
    setIsLoadingRankings(true);
    setRankingsError(null);
    try {
      const res = await EngineService.getLeaguePerformanceRankings(forceRefresh);
      if (!isMountedRef.current) return;
      if (res.success) {
        setLeagueRankings(res);
      } else {
        setRankingsError('Failed to load league performance rankings.');
      }
    } catch (err: any) {
      if (isMountedRef.current) {
        setRankingsError(err?.message || 'Failed to load league performance rankings.');
      }
    } finally {
      if (isMountedRef.current) setIsLoadingRankings(false);
    }
  };

  const handleRecomputeRankings = async () => {
    setIsRecomputingRankings(true);
    setRankingsError(null);
    try {
      const res = await EngineService.recomputeLeaguePerformanceRankings();
      if (res.success) {
        setLeagueRankings(res);
        onLeaguePerformanceUpdated?.(res);
        onShowToast?.(
          `Updated rankings: ${res.topWinningCount} top winning · ${res.mostLosingCount} most losing.`,
          'success'
        );
      } else {
        setRankingsError('Failed to recompute league rankings.');
        onShowToast?.('Failed to recompute league rankings.', 'danger');
      }
    } catch (err: any) {
      setRankingsError(err?.message || 'Failed to recompute league rankings.');
      onShowToast?.(err?.message || 'Failed to recompute league rankings.', 'danger');
    } finally {
      if (isMountedRef.current) setIsRecomputingRankings(false);
    }
  };

  const handleClearImportedRankings = async () => {
    setIsClearingImportedRankings(true);
    setRankingsError(null);
    try {
      const res = await EngineService.clearImportedLeagueOutcomes();
      if (res.success) {
        setLeagueRankings(res);
        onLeaguePerformanceUpdated?.(res);
        onShowToast?.('Cleared imported league outcomes and rebuilt DB rankings.', 'success');
      } else {
        setRankingsError('Failed to clear imported league outcomes.');
        onShowToast?.('Failed to clear imported league outcomes.', 'danger');
      }
    } catch (err: any) {
      setRankingsError(err?.message || 'Failed to clear imported league outcomes.');
      onShowToast?.(err?.message || 'Failed to clear imported league outcomes.', 'danger');
    } finally {
      if (isMountedRef.current) setIsClearingImportedRankings(false);
    }
  };

  const handleSetLeagueRankingOverride = async (
    payload: LeagueRankingOverridePayload
  ): Promise<boolean> => {
    setMutatingLeagueKey(payload.leagueName);
    setRankingsError(null);
    try {
      const res = await EngineService.setLeagueRankingOverride(payload);
      if (res.success) {
        setLeagueRankings(res);
        onLeaguePerformanceUpdated?.(res);
        const msg =
          payload.tier === 'TOP_WINNING'
            ? `Added ${payload.leagueName} to Top Winning.`
            : payload.tier === 'MOST_LOSING'
            ? `Added ${payload.leagueName} to Most Losing.`
            : payload.tier === 'NEUTRAL'
            ? `Removed ${payload.leagueName} from ranked tiers.`
            : `Reset ${payload.leagueName} to automatic ranking.`;
        onShowToast?.(msg, 'success');
        return true;
      }
      setRankingsError(res.error || 'Failed to update league ranking.');
      onShowToast?.(res.error || 'Failed to update league ranking.', 'danger');
      return false;
    } catch (err: any) {
      const msg = err?.message || 'Failed to update league ranking.';
      setRankingsError(msg);
      onShowToast?.(msg, 'danger');
      return false;
    } finally {
      if (isMountedRef.current) setMutatingLeagueKey(null);
    }
  };

  const handleExportPredictions = async () => {
    setIsExporting(true);
    try {
      const sortParam = exportSort === 'default' ? undefined : exportSort;
      const res = await EngineService.downloadPredictionsJson(sortParam);
      if (res.success) {
        onShowToast?.(`Exported ${res.count ?? 0} predictions to ${res.filename}`, 'success');
      } else {
        onShowToast?.(res.error || 'Failed to export predictions.', 'danger');
      }
    } catch (err: any) {
      onShowToast?.(err?.message || 'Error exporting predictions.', 'danger');
    } finally {
      setIsExporting(false);
    }
  };

  const handleDownloadDbFile = async () => {
    try {
      await EngineService.downloadDatabaseFile();
      onShowToast?.('Database download started.', 'info');
    } catch (err: any) {
      onShowToast?.(err?.message || 'Failed to download database file.', 'danger');
    }
  };

  const handleUploadDbFile = async (file: File) => {
    if (!file) return;
    setIsUploadingDb(true);
    try {
      const res = await EngineService.importDatabaseFile(file);
      if (res.success) {
        onShowToast?.(
          res.message || 'SQLite database imported and restored successfully.',
          'success'
        );
        await fetchStorageStatus();
        await fetchFreshStats();
        await onRefreshMetrics?.();
      } else {
        onShowToast?.(res.error || 'Failed to import SQLite database file.', 'danger');
      }
    } finally {
      setIsUploadingDb(false);
    }
  };

  const handleClearAllVolumeAndCache = async () => {
    setIsWipingAll(true);
    setIsConfirmingWipeAll(false);
    try {
      const res = await EngineService.clearAllVolumeData();
      if (!res?.success) {
        throw new Error(res?.error || 'Failed to reset Railway volume database.');
      }
      clearWorkspacePersistence(true);
      await EngineService.clearClientStorage({ includeSqliteBackup: true });
      await ClientCache.clearAll();
      try {
        localStorage.clear();
        sessionStorage.clear();
      } catch {}
      onShowToast?.(
        res.message || 'Factory reset complete: Railway SQLite DB and browser caches wiped.',
        'success'
      );
      if (wipeReloadTimerRef.current) clearTimeout(wipeReloadTimerRef.current);
      wipeReloadTimerRef.current = setTimeout(() => {
        window.location.reload();
      }, 1200);
    } catch (err: any) {
      onShowToast?.(err?.message || 'Failed to complete factory reset', 'danger');
    } finally {
      if (isMountedRef.current) setIsWipingAll(false);
    }
  };

  const handleCalibrateVolatility = async () => {
    setIsCalibratingVolatility(true);
    setVolatilityMessage(null);
    try {
      const res = await EngineService.calibrateLeagueVolatilities();
      if (res.success && Array.isArray(res.leagues)) {
        setLeagueVolatilities(res.leagues);
        setVolatilityMessage(
          `Calibrated ${res.calibratedCount ?? 0} leagues (>=100 matches) + ${res.fallbackCount ?? 0} fallback · Global Log-Loss ${(res.globalLogLoss ?? 0).toFixed(4)}`
        );
      } else {
        setVolatilityMessage(res.error || 'Calibration failed.');
      }
    } finally {
      setIsCalibratingVolatility(false);
    }
  };

  const handleManualLoadDataToggle = async (nextEnabled: boolean) => {
    setInternalTogglingLoadData(true);
    try {
      if (onToggleLoadData) {
        await onToggleLoadData(nextEnabled);
      } else {
        await EngineService.toggleLoadData(nextEnabled);
      }
      await Promise.all([fetchStorageStatus(), fetchScraperStatus(), fetchFreshStats()]);
    } finally {
      setInternalTogglingLoadData(false);
    }
  };

  const handleRefreshMetrics = async () => {
    setIsRefreshingMetrics(true);
    try {
      await Promise.all([fetchStorageStatus(), fetchScraperStatus(), fetchFreshStats()]);
      if (onRefreshMetrics) await onRefreshMetrics();
    } catch (err) {
      console.error('Error refreshing live database & feed metrics:', err);
    } finally {
      if (refreshMetricsTimerRef.current) clearTimeout(refreshMetricsTimerRef.current);
      refreshMetricsTimerRef.current = setTimeout(() => {
        if (isMountedRef.current) setIsRefreshingMetrics(false);
      }, 300);
    }
  };

  const isLoadDataTogglingNow = Boolean(isTogglingLoadData || internalTogglingLoadData);
  const effectiveGate: SqliteGateState | null = sqliteGate || storageStatus?.sqliteGate || null;
  const effectiveScrapingGate: ScrapingGateState | null =
    scrapingGate || storageStatus?.scrapingGate || scraperStatus?.scrapingGate || null;
  const isSqliteActive = effectiveGate
    ? effectiveGate.enabled
    : storageStatus?.storageEngine?.enabled !== false;
  const isScrapingActive = effectiveScrapingGate ? effectiveScrapingGate.enabled : false;
  const isLoadDataActive =
    typeof loadDataEnabled === 'boolean'
      ? loadDataEnabled
      : Boolean(isSqliteActive && isScrapingActive);
  const isOperating = Boolean(isResettingAndSyncing || isSyncingData || isLoadDataTogglingNow);

  useBackNavigationLayer({
    isOpen: Boolean(isOpen && settings),
    priority: BACK_LAYER_PRIORITY.PAGE,
    onBack: () => {
      if (
        !isConfirmingWipeAll &&
        !isConfirmingReset &&
        !isConfirmingCalc &&
        !hasActiveModalDialog()
      ) {
        onClose();
      }
    },
  });

  useEffect(() => {
    if (!isOpen) {
      setIsConfirmingReset(false);
      setResetFullSyncData(false);
      setIsConfirmingCalc(false);
      setResetCalcData(false);
      setIsConfirmingWipeAll(false);
      return;
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !isConfirmingWipeAll &&
        !isConfirmingReset &&
        !isConfirmingCalc &&
        !hasActiveModalDialog()
      ) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isConfirmingWipeAll, isConfirmingReset, isConfirmingCalc, onClose, setResetCalcData, setResetFullSyncData]);

  useEffect(() => {
    if (isResettingAndSyncing || isSyncingData) {
      setLocalStats({
        totalMatches: 0,
        totalTeams: 0,
        leagues: [],
        upcomingCount: 0,
        predictionsCount: 0,
        rawFeedsCount: 0,
      });
      setLeagueVolatilities([]);
      setLeagueRankings(null);
      return;
    }
    if (isLoadDataTogglingNow) return;
    if (
      isOpen &&
      settingsView === 'ENGINE' &&
      (engineTab === 'DATA' ||
        engineTab === 'PREDICTIONS' ||
        engineTab === 'LEAGUE_RANKINGS')
    ) {
      void fetchStorageStatus();
      void fetchScraperStatus();
      if (isLoadDataActive) {
        void fetchFreshStats();
        if (engineTab === 'PREDICTIONS') {
          void fetchLeagueVolatilities();
        }
        if (engineTab === 'LEAGUE_RANKINGS') {
          void fetchLeagueRankings(false);
        }
      } else {
        setLeagueVolatilities([]);
        if (engineTab === 'LEAGUE_RANKINGS') {
          setLeagueRankings(null);
        }
      }
    }
  }, [
    isOpen,
    settingsView,
    engineTab,
    isLoadDataTogglingNow,
    isResettingAndSyncing,
    isSyncingData,
    isLoadDataActive,
  ]);

  if (!isOpen || !settings) return null;

  const handleExecuteResetAndSync = () => {
    const shouldReset = resetFullSyncData;
    setIsConfirmingReset(false);
    onClose();
    if (onResetAndSync) onResetAndSync(shouldReset);
  };

  const handleCalculatePredictions = () => {
    const shouldReset = resetCalcData;
    setIsConfirmingCalc(false);
    onClose();
    if (onCalculatePredictions) onCalculatePredictions(shouldReset);
  };

  const handleSave = () => {
    onSaveSettings({
      rollingMatchWindow: settings.rollingMatchWindow ?? 15,
      safeWinThreshold: settings.safeWinThreshold ?? 0.72,
      homeAdvantageFactor: settings.homeAdvantageFactor ?? 1.12,
      formDecayRate: settings.formDecayRate ?? 0.85,
    });
  };

  const storedPredictionsCount =
    localStats?.predictionsCount ??
    storageStatus?.storageEngine?.tableCounts?.predictions ??
    stats?.predictionsCount ??
    '—';

  const upcomingCount = localStats?.upcomingCount ?? stats?.upcomingCount ?? '—';

  const handleSelectTab = (tab: ActiveSettingsTab) => {
    setRawActiveTab(tab);
    if (bodyScrollRef.current) {
      bodyScrollRef.current.scrollTop = 0;
    }
  };

  return (
    <div
      role="region"
      aria-label="Settings Page"
      className="fixed inset-0 z-50 bg-theme-bg text-theme-main flex flex-col overflow-hidden font-sans panel-fade-enter"
    >
      <header className="relative z-10 bg-theme-glass border-b border-theme-subdued shrink-0 pt-[env(safe-area-inset-top)]">
        <div className="max-w-5xl mx-auto w-full px-4 sm:px-6">
          <div className="h-14 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={onClose}
                className="w-9 h-9 -ml-2 rounded-xl hover:bg-theme-subtle text-theme-main transition-colors cursor-pointer flex items-center justify-center shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                aria-label="Back to workspace"
                title="Back"
              >
                <ArrowLeft className="w-4 h-4 stroke-[2.25]" />
              </button>
              <h1 className="text-base font-semibold text-theme-main tracking-[-0.015em] truncate">
                Settings
              </h1>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <PWAInstallButton />
            </div>
          </div>

          <div className="pb-3">
            <SegmentedTabs<'SETTINGS' | 'ENGINE'>
              items={[
                { id: 'SETTINGS', label: 'Settings' },
                { id: 'ENGINE', label: 'Engine & data' },
              ]}
              value={settingsView}
              onChange={setSettingsView}
              variant="subtle"
              size="xs"
              fullWidth
              ariaLabel="Settings or Engine"
            />
          </div>
          {settingsView === 'ENGINE' && (
            <div className="pb-3 md:hidden">
              <SegmentedTabs<ActiveSettingsTab>
                items={NAV_ITEMS.map((item) => ({
                  id: item.id,
                  label: item.shortLabel,
                }))}
                value={engineTab}
                onChange={handleSelectTab}
                variant="subtle"
                size="xs"
                fullWidth
                ariaLabel="Engine sections"
              />
            </div>
          )}
        </div>
      </header>

      <div
        ref={bodyScrollRef}
        className="relative z-10 flex-1 min-h-0 overflow-y-auto overscroll-contain"
      >
        <div className="max-w-5xl mx-auto w-full px-4 sm:px-6 py-5 sm:py-8">
          <div className="flex flex-col md:flex-row gap-6 lg:gap-10 items-start">
            {settingsView === 'ENGINE' && (
              <aside className="hidden md:block w-52 shrink-0 sticky top-6">
                <nav aria-label="Engine navigation" className="space-y-1">
                  {NAV_ITEMS.map((item) => {
                    const Icon = item.icon;
                    const isActive = engineTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleSelectTab(item.id)}
                      aria-current={isActive ? 'page' : undefined}
                      className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-left transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                        isActive
                          ? 'bg-theme-card text-theme-main border border-theme-subdued shadow-theme-sm'
                          : 'border border-transparent text-theme-sub hover:text-theme-main hover:bg-theme-subtle/70'
                      }`}
                    >
                      <Icon
                        className={`w-4 h-4 shrink-0 ${
                          isActive ? 'text-theme-primary' : 'text-theme-dim'
                        }`}
                      />
                      <span className="text-sm font-medium leading-tight truncate">
                        {item.label}
                      </span>
                    </button>
                  );
                  })}
                </nav>
              </aside>
            )}

            <main className="flex-1 min-w-0 w-full">
              {settingsView === 'SETTINGS' ? (
                <>
                  <div className="mb-6">
                    <h2 className="text-xl font-semibold text-theme-main tracking-[-0.02em]">
                      Appearance
                    </h2>
                  </div>

                  <div className="space-y-4">
                    <AppearanceSection
                      theme={theme}
                      onToggleTheme={onToggleTheme}
                      activeThemeId={activeThemeId}
                      onSelectColorTheme={handleSelectColorTheme}
                    />

                    <SettingsSection title="Display">
                      <SettingsRow
                        label="Fixture view"
                        control={
                          <SegmentedTabs<'WIREFRAME' | 'CARDS'>
                            items={[
                              { id: 'WIREFRAME', label: 'Compact list' },
                              { id: 'CARDS', label: 'Cards' },
                            ]}
                            value={viewMode}
                            onChange={onViewModeChange}
                            variant="subtle"
                            size="xs"
                            ariaLabel="Fixture view"
                          />
                        }
                      />
                      <SettingsRow
                        label="Keep server awake"
                        control={
                          <SettingsToggle
                            id="settings-keep-awake-toggle"
                            checked={keepAwake}
                            onChange={onKeepAwakeChange}
                            label="Keep server awake"
                            stateLabel={keepAwake ? 'On' : 'Off'}
                          />
                        }
                      />
                    </SettingsSection>

                    <SettingsSection title="Notifications">
                      <SettingsRow label="In-app alerts" />
                    </SettingsSection>

                    {ACCOUNT_MANAGEMENT_ENABLED && authUser && (
                      <SettingsSection title="Account">
                        <SettingsRow
                          icon={<UserIcon className="w-4 h-4" />}
                          label={authUser.name}
                          meta={
                            <span className="text-xs font-medium text-theme-dim">
                              {isAdmin ? 'Admin' : 'Member'}
                            </span>
                          }
                          description={authUser.email}
                          control={
                            onOpenAccount ? (
                              <Button
                                id="settings-manage-account-btn"
                                variant="secondary"
                                size="sm"
                                onClick={onOpenAccount}
                              >
                                Manage Account
                              </Button>
                            ) : undefined
                          }
                        />
                      </SettingsSection>
                    )}

                    <SettingsSection title="About">
                      <SettingsRow label="ApexTips" description="18+. Bet responsibly." />
                    </SettingsSection>
                  </div>
                </>
              ) : (
                <>
                  <div className="mb-6">
                    <h2 className="text-xl font-semibold text-theme-main tracking-[-0.02em]">
                      {activeNav.label}
                    </h2>
                    <p className="text-sm text-theme-sub mt-1">{activeNav.description}</p>
                  </div>

              {engineTab === 'DATA' && (
                <DataSyncSection
                  isAdmin={isAdmin}
                  authUser={authUser}
                  onOpenAccount={onOpenAccount}
                  isLoadDataActive={isLoadDataActive}
                  isLoadDataTogglingNow={isLoadDataTogglingNow}
                  isSqliteActive={isSqliteActive}
                  isScrapingActive={isScrapingActive}
                  effectiveGate={effectiveGate}
                  isOperating={isOperating}
                  isResettingAndSyncing={isResettingAndSyncing}
                  isSyncingData={isSyncingData}
                  onToggleLoadData={(enabled) => void handleManualLoadDataToggle(enabled)}
                  localStats={localStats}
                  stats={stats}
                  storedPredictionsCount={storedPredictionsCount}
                  isRefreshingMetrics={isRefreshingMetrics}
                  onRefreshMetrics={() => void handleRefreshMetrics()}
                  scraperStatus={scraperStatus}
                  resetFullSyncData={resetFullSyncData}
                  setResetFullSyncData={setResetFullSyncData}
                  isConfirmingReset={isConfirmingReset}
                  setIsConfirmingReset={setIsConfirmingReset}
                  onExecuteResetAndSync={handleExecuteResetAndSync}
                  storageStatus={storageStatus}
                  fileInputRef={fileInputRef}
                  isUploadingDb={isUploadingDb}
                  onDownloadDbFile={() => void handleDownloadDbFile()}
                  onUploadDbFile={(file) => void handleUploadDbFile(file)}
                  isConfirmingWipeAll={isConfirmingWipeAll}
                  setIsConfirmingWipeAll={setIsConfirmingWipeAll}
                  isWipingAll={isWipingAll}
                  onConfirmFactoryReset={() => void handleClearAllVolumeAndCache()}
                />
              )}

              {engineTab === 'PREDICTIONS' && (
                <PredictionsSection
                  isAdmin={isAdmin}
                  isLoadDataActive={isLoadDataActive}
                  isSqliteActive={isSqliteActive}
                  isOperating={isOperating}
                  storedPredictionsCount={storedPredictionsCount}
                  upcomingCount={upcomingCount}
                  resetCalcData={resetCalcData}
                  setResetCalcData={setResetCalcData}
                  isConfirmingCalc={isConfirmingCalc}
                  setIsConfirmingCalc={setIsConfirmingCalc}
                  onCalculatePredictions={handleCalculatePredictions}
                  leagueVolatilities={leagueVolatilities}
                  isLoadingVolatility={isLoadingVolatility}
                  isCalibratingVolatility={isCalibratingVolatility}
                  volatilityMessage={volatilityMessage}
                  onCalibrateVolatility={() => void handleCalibrateVolatility()}
                  volatilitySearch={volatilitySearch}
                  setVolatilitySearch={setVolatilitySearch}
                  volatilityTierFilter={volatilityTierFilter}
                  setVolatilityTierFilter={setVolatilityTierFilter}
                  exportSort={exportSort}
                  setExportSort={setExportSort}
                  isExporting={isExporting}
                  onExportPredictions={() => void handleExportPredictions()}
                />
              )}

              {engineTab === 'LEAGUE_RANKINGS' && (
                <LeagueRankingsSection
                  isAdmin={isAdmin}
                  isLoadDataActive={isLoadDataActive}
                  isOperating={isOperating}
                  rankingsData={leagueRankings}
                  availableLeagues={(() => {
                    const cachedCatalog = EngineService.getCachedLeaguesCatalogSnapshotSync() || [];
                    const rawPool = [
                      ...(Array.isArray(localStats?.leagues) ? localStats.leagues : []),
                      ...(Array.isArray(stats?.leagues) ? stats.leagues : []),
                      ...cachedCatalog,
                    ];
                    const seen = new Set<string>();
                    const out: LeagueCandidateOption[] = [];
                    for (const entry of rawPool) {
                      if (!entry) continue;
                      const candidate: LeagueCandidateOption | null =
                        typeof entry === 'string'
                          ? { code: entry, name: entry }
                          : (() => {
                              const name = String(entry.leagueName || entry.name || entry.div || entry.code || '').trim();
                              if (!name) return null;
                              return {
                                code: String(entry.code || entry.div || entry.id || name).trim(),
                                name,
                                country: entry.country ? String(entry.country).trim() : undefined,
                              };
                            })();
                      if (!candidate) continue;
                      const dedupeKey = `${candidate.code.toLowerCase()}|${(candidate.country || '').toLowerCase()}|${candidate.name.toLowerCase()}`;
                      if (seen.has(dedupeKey)) continue;
                      seen.add(dedupeKey);
                      out.push(candidate);
                    }
                    return out;
                  })()}
                  isLoading={isLoadingRankings}
                  isRecomputing={isRecomputingRankings}
                  isClearingImported={isClearingImportedRankings}
                  mutatingLeagueKey={mutatingLeagueKey}
                  errorMessage={rankingsError}
                  filterMode={rankingsFilterMode}
                  setFilterMode={setRankingsFilterMode}
                  searchQuery={rankingsSearch}
                  setSearchQuery={setRankingsSearch}
                  onRefresh={() => void fetchLeagueRankings(true)}
                  onRecompute={() => void handleRecomputeRankings()}
                  onClearImported={() => void handleClearImportedRankings()}
                  onSetOverride={handleSetLeagueRankingOverride}
                />
              )}

                </>
              )}
            </main>
          </div>
        </div>
      </div>

      <footer className="relative z-10 bg-theme-glass border-t border-theme-subdued shrink-0 px-4 sm:px-6 pt-3 pb-[calc(env(safe-area-inset-bottom)+0.75rem)]">
        <div className="max-w-5xl mx-auto w-full flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
          {(settingsView === 'SETTINGS' ||
            (engineTab !== 'LEAGUE_RANKINGS' && isAdmin)) && (
            <Button id="save-settings-btn" variant="primary" size="sm" onClick={handleSave}>
              Save Settings
            </Button>
          )}
        </div>
      </footer>
    </div>
  );
};
