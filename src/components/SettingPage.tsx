import React, { useState, useEffect, useRef } from 'react';
import {
  ArrowLeft,
  Settings,
  Cpu,
  Check,
  Database,
  RefreshCw,
  Server,
  Palette,
  TrendingUp,
  Download,
  Upload,
  HardDrive,
  Cloud,
  AlertTriangle,
  Search,
  ShieldAlert,
  User as UserIcon,
  Trash2,
  Gauge,
} from 'lucide-react';
import {
  EngineSettings,
  ProviderStatus,
  SqliteGateState,
  ScrapingGateState,
  LeagueVolatilityRecord,
} from '../core/types.js';
import { KNOWN_VOLATILE_LEAGUES } from '../core/volatileLeagues.js';
import { EngineService } from '../services/engineService.js';
import { ClientCache } from '../core/clientCache.js';
import { COLOR_THEMES, applyColorTheme, getActiveColorThemeId } from '../core/themeEngine.js';
import {
  clearWorkspacePersistence,
  usePersistedState,
  useRestoredContainerScroll,
} from '../core/workspacePersistence.js';
import { ACCOUNT_MANAGEMENT_ENABLED, PUBLIC_ACCESS_MODE } from '../core/accessConfig.js';
import { PWAInstallButton } from './PWAInstallButton.js';
import {
  AppLogo,
  AppLogoVariant,
  Badge,
  Button,
  Card,
  Input,
  SectionHeader,
  SegmentedTabs,
  Select,
  StatTile,
} from './ui/index.js';

type SettingsTab = 'DATA' | 'PREDICTIONS' | 'UI';

const isViteDev = Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV);

interface SettingPageProps {
  isOpen: boolean;
  onClose: () => void;
  settings: EngineSettings | null;
  providers: ProviderStatus[];
  onSaveSettings: (newSettings: Partial<EngineSettings>, options?: { skipOverlay?: boolean }) => void;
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
  onOpenTerminal?: () => void;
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
}

export const SettingPage: React.FC<SettingPageProps> = ({
  isOpen,
  onClose,
  settings,
  onSaveSettings,
  onResetAndSync,
  isResettingAndSyncing,
  isSyncingData,
  onCalculatePredictions,
  stats,
  theme,
  onToggleTheme,
  onOpenTerminal,
  onRefreshMetrics,
  sqliteGate,
  scrapingGate,
  loadDataEnabled,
  isTogglingLoadData = false,
  onToggleLoadData,
  onTriggerSavedOverlay,
  onShowToast,
  authUser,
  onOpenAccount,
}) => {
  const isAdmin = PUBLIC_ACCESS_MODE || String(authUser?.role || '').toLowerCase() === 'admin';
  const [activeTab, setActiveTab] = usePersistedState<SettingsTab>('settings.activeTab', 'DATA');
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
  const [resetFullSyncData, setResetFullSyncData] = usePersistedState<boolean>('settings.resetFullSyncData', false);
  const [isConfirmingCalc, setIsConfirmingCalc] = useState(false);
  const [resetCalcData, setResetCalcData] = usePersistedState<boolean>('settings.resetCalcData', false);
  const [storageStatus, setStorageStatus] = useState<any>(null);
  const [scraperStatus, setScraperStatus] = useState<any>(null);
  const [localStats, setLocalStats] = useState<any>(stats);
  const [isCheckingStorage, setIsCheckingStorage] = useState<boolean>(false);
  const [isRefreshingMetrics, setIsRefreshingMetrics] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [storageReport, setStorageReport] = useState<any>(null);
  const [isOptimizingDb, setIsOptimizingDb] = useState<boolean>(false);
  const [isTogglingAutoOpt, setIsTogglingAutoOpt] = useState<boolean>(false);

  const [exportSort, setExportSort] = usePersistedState<'default' | 'desc' | 'asc'>('settings.exportSort', 'default');
  const [leagueVolatilities, setLeagueVolatilities] = useState<LeagueVolatilityRecord[]>([]);
  const [isLoadingVolatility, setIsLoadingVolatility] = useState<boolean>(false);
  const [isCalibratingVolatility, setIsCalibratingVolatility] = useState<boolean>(false);
  const [volatilityMessage, setVolatilityMessage] = useState<string | null>(null);

  const [excludeVolatileLeaguesLocal, setExcludeVolatileLeaguesLocal] = useState<boolean>(
    settings?.excludeVolatileLeagues !== false
  );
  const [volatilitySearch, setVolatilitySearch] = usePersistedState<string>('settings.volatilitySearch', '');
  const [volatilityTierFilter, setVolatilityTierFilter] = usePersistedState<'ALL' | 'HIGH' | 'STANDARD'>(
    'settings.volatilityTierFilter',
    'ALL'
  );
  const [volatileLeaguesSearch, setVolatileLeaguesSearch] = usePersistedState<string>(
    'settings.volatileLeaguesSearch',
    ''
  );

  useEffect(() => {
    if (settings?.excludeVolatileLeagues !== undefined) {
      setExcludeVolatileLeaguesLocal(settings.excludeVolatileLeagues);
    }
  }, [settings?.excludeVolatileLeagues]);

  const isDevPreviewClient = Boolean(isViteDev) && storageStatus?.storageEngine?.isDevPreview !== false;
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

  useEffect(() => {
    if (stats) setLocalStats(stats);
  }, [stats]);

  const [isUploadingDb, setIsUploadingDb] = useState<boolean>(false);
  const [isWipingAll, setIsWipingAll] = useState<boolean>(false);
  const [isConfirmingWipeAll, setIsConfirmingWipeAll] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleDownloadDbFile = async () => {
    try {
      await EngineService.downloadDatabaseFile();
      onShowToast?.('Database download started.', 'info');
    } catch (err: any) {
      onShowToast?.(err?.message || 'Failed to download database file.', 'danger');
    }
  };

  const handleUploadDbFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setIsUploadingDb(true);
    try {
      const res = await EngineService.importDatabaseFile(file);
      if (res.success) {
        onShowToast?.(res.message || 'SQLite database imported and restored successfully.', 'success');
        await fetchStorageStatus();
        await fetchFreshStats();
        await onRefreshMetrics?.();
      } else {
        onShowToast?.(res.error || 'Failed to import SQLite database file.', 'danger');
      }
    } finally {
      setIsUploadingDb(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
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
      setTimeout(() => {
        window.location.reload();
      }, 1200);
    } catch (err: any) {
      onShowToast?.(err?.message || 'Failed to complete factory reset', 'danger');
    } finally {
      setIsWipingAll(false);
    }
  };

  const fetchStorageReport = async () => {
    if (!isAdmin) return;
    try {
      const data = await EngineService.getStorageStats();
      if (data?.success && data.report) {
        setStorageReport(data.report);
      }
    } catch (err) {
      console.error('Error loading database storage report:', err);
    }
  };

  const fetchStorageStatus = async () => {
    setIsCheckingStorage(true);
    try {
      const data = await EngineService.getStorageStatus();
      if (data) {
        setStorageStatus(data);
      }
      if (isAdmin) {
        await fetchStorageReport();
      }
    } catch (err) {
      console.error('Error checking database storage status:', err);
    } finally {
      setIsCheckingStorage(false);
    }
  };

  const handleToggleAutoOptimize = async () => {
    const nextEnabled = !(storageReport?.autoOptimizeEnabled !== false);
    setIsTogglingAutoOpt(true);
    try {
      const res = await EngineService.setAutoOptimizeDb(nextEnabled);
      if (res.success && res.report) {
        setStorageReport(res.report);
        onShowToast?.(
          nextEnabled
            ? 'Automatic non-destructive DB optimization enabled.'
            : 'Automatic DB optimization paused.',
          'success'
        );
      } else {
        onShowToast?.(res.error || 'Failed to update auto-optimize setting.', 'danger');
      }
    } finally {
      setIsTogglingAutoOpt(false);
    }
  };

  const handleOptimizeDatabase = async () => {
    setIsOptimizingDb(true);
    try {
      const res = await EngineService.optimizeDatabase({ forceVacuum: false });
      if (res.success) {
        if (res.report) {
          setStorageReport(res.report);
        } else {
          await fetchStorageReport();
        }
        const reclaimed = Number(res.reclaimedMB ?? 0).toFixed(2);
        const rowsDel = Number(res.rowsDeleted ?? 0);
        const duration = Number(res.durationMs ?? 0);
        onShowToast?.(
          `Database optimized in ${duration} ms (${rowsDel} records deleted, ${reclaimed} MB reclaimed).`,
          'success'
        );
      } else {
        onShowToast?.(res.error || 'Database optimization failed.', 'danger');
      }
    } catch (err: any) {
      onShowToast?.(err?.message || 'Database optimization failed.', 'danger');
    } finally {
      setIsOptimizingDb(false);
    }
  };

  const fetchScraperStatus = async () => {
    try {
      const data = await EngineService.getScraperStatus();
      if (data) {
        setScraperStatus(data);
      }
    } catch (err) {
      console.error('Error checking Scraper status:', err);
    }
  };

  const fetchFreshStats = async () => {
    try {
      const s = await EngineService.getStats();
      if (s) setLocalStats(s);
    } catch (err) {
      console.error('Error fetching fresh stats:', err);
    }
  };

  const fetchLeagueVolatilities = async () => {
    setIsLoadingVolatility(true);
    try {
      const res = await EngineService.getLeagueVolatilities();
      if (res.success) {
        setLeagueVolatilities(res.leagues);
      }
    } finally {
      setIsLoadingVolatility(false);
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
          `Calibrated ${res.calibratedCount ?? 0} leagues (>=100 matches) + ${res.fallbackCount ?? 0} fallback · LL_global=${(res.globalLogLoss ?? 0).toFixed(4)}`
        );
      } else {
        setVolatilityMessage(res.error || 'Calibration failed.');
      }
    } finally {
      setIsCalibratingVolatility(false);
    }
  };

  const [internalTogglingLoadData, setInternalTogglingLoadData] = useState<boolean>(false);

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
      if (onRefreshMetrics) {
        await onRefreshMetrics();
      }
    } catch (err) {
      console.error('Error refreshing live database & feed metrics:', err);
    } finally {
      setTimeout(() => setIsRefreshingMetrics(false), 300);
    }
  };

  const isLoadDataTogglingNow = Boolean(isTogglingLoadData || internalTogglingLoadData);
  const effectiveGate: SqliteGateState | null = sqliteGate || storageStatus?.sqliteGate || null;
  const effectiveScrapingGate: ScrapingGateState | null =
    scrapingGate || storageStatus?.scrapingGate || scraperStatus?.scrapingGate || null;
  const isSqliteActive = effectiveGate ? effectiveGate.enabled : storageStatus?.storageEngine?.enabled !== false;
  const isScrapingActive = effectiveScrapingGate ? effectiveScrapingGate.enabled : false;
  const isLoadDataActive =
    typeof loadDataEnabled === 'boolean'
      ? loadDataEnabled
      : Boolean(isSqliteActive && isScrapingActive);
  const isOperating = Boolean(isResettingAndSyncing || isSyncingData || isLoadDataTogglingNow);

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
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (isResettingAndSyncing || isSyncingData) {
      setLocalStats({ totalMatches: 0, totalTeams: 0, leagues: [], upcomingCount: 0, predictionsCount: 0, rawFeedsCount: 0 });
      setLeagueVolatilities([]);
      return;
    }
    if (isLoadDataTogglingNow) {
      return;
    }
    if (isOpen && (activeTab === 'DATA' || activeTab === 'PREDICTIONS')) {
      void fetchStorageStatus();
      void fetchScraperStatus();
      if (isLoadDataActive) {
        void fetchFreshStats();
        if (activeTab === 'PREDICTIONS') {
          void fetchLeagueVolatilities();
        }
      } else {
        setLeagueVolatilities([]);
      }
    }
  }, [isOpen, activeTab, isLoadDataTogglingNow, isResettingAndSyncing, isSyncingData, isLoadDataActive]);

  if (!isOpen || !settings) return null;

  const handleExecuteResetAndSync = () => {
    const shouldReset = resetFullSyncData;
    setIsConfirmingReset(false);
    onClose();
    if (onResetAndSync) {
      onResetAndSync(shouldReset);
    }
  };

  const handleCalculatePredictions = () => {
    const shouldReset = resetCalcData;
    setIsConfirmingCalc(false);
    onClose();
    if (onCalculatePredictions) {
      onCalculatePredictions(shouldReset);
    }
  };

  const handleToggleExcludeVolatile = (enabled: boolean) => {
    setExcludeVolatileLeaguesLocal(enabled);
    onSaveSettings({ excludeVolatileLeagues: enabled }, { skipOverlay: true });
  };

  const handleSave = () => {
    onSaveSettings({
      rollingMatchWindow: 15,
      safeWinThreshold: 0.72,
      homeAdvantageFactor: 1.12,
      formDecayRate: 0.85,
      excludeVolatileLeagues: excludeVolatileLeaguesLocal,
    });
  };

  const storedPredictionsCount =
    localStats?.predictionsCount ??
    storageStatus?.storageEngine?.tableCounts?.predictions ??
    stats?.predictionsCount ??
    '—';

  return (
    <div
      role="region"
      aria-label="Settings Page"
      className="fixed inset-0 z-50 bg-theme-bg text-theme-main flex flex-col overflow-hidden font-sans panel-fade-enter"
    >
      <div aria-hidden="true" className="ambient-backdrop" />
      {/* Full-Page Top Bar */}
      <header className="relative z-10 bg-theme-glass border-b border-theme-subdued shrink-0 pt-[env(safe-area-inset-top)]">
        <div className="max-w-4xl mx-auto w-full px-4 sm:px-6">
          <div className="min-h-[3.25rem] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={onClose}
                className="w-9 h-9 -ml-1.5 rounded-xl hover:bg-theme-subtle text-theme-main transition-colors cursor-pointer flex items-center justify-center shrink-0 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                aria-label="Back"
                title="Back"
              >
                <ArrowLeft className="w-4 h-4 stroke-[2.25]" />
              </button>
              <Settings className="w-4 h-4 text-theme-primary shrink-0" />
              <h1 className="text-lg font-bold text-theme-main tracking-[-0.015em] truncate">
                Settings
              </h1>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <PWAInstallButton />
              {isAdmin && onOpenTerminal && (
                <Button
                  id="settings-open-terminal-btn"
                  variant="subtle"
                  size="sm"
                  onClick={onOpenTerminal}
                  title="Terminal Logs"
                >
                  <span>Terminal</span>
                </Button>
              )}
            </div>
          </div>

          <div className="pb-2.5">
            <SegmentedTabs<SettingsTab>
              items={[
                { id: 'DATA', label: 'Data Management' },
                { id: 'PREDICTIONS', label: 'Predictions' },
                { id: 'UI', label: 'UI Themes' },
              ]}
              value={activeTab}
              onChange={(val) => setActiveTab(val)}
              variant="subtle"
              size="xs"
              fullWidth
              ariaLabel="Settings categories"
            />
          </div>
        </div>
      </header>

      {/* Full-Page Scrollable Body */}
      <div
        ref={bodyScrollRef}
        className="relative z-10 flex-1 min-h-0 overflow-y-auto overscroll-contain"
      >
        <div className="max-w-4xl mx-auto w-full p-3 sm:p-5 space-y-3">
        {activeTab === 'DATA' && (
          <div className="space-y-2.5">
            {ACCOUNT_MANAGEMENT_ENABLED && authUser && (
              <Card surface="elevated" padding="sm" radius="2xl" className="sm:p-3.5">
                <div className="flex items-center justify-between gap-2.5 flex-wrap">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-8 h-8 rounded-xl bg-theme-primary-subtle text-theme-primary flex items-center justify-center shrink-0">
                      <UserIcon className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-sm font-semibold text-theme-main truncate">{authUser.name}</span>
                        <Badge variant={isAdmin ? 'accent' : 'default'} size="xs">
                          {isAdmin ? 'ADMIN' : 'USER'}
                        </Badge>
                      </div>
                      <div className="text-xs text-theme-sub truncate">{authUser.email}</div>
                    </div>
                  </div>
                  {onOpenAccount && (
                    <Button
                      id="settings-manage-account-btn"
                      variant="secondary"
                      size="sm"
                      onClick={onOpenAccount}
                    >
                      <span>Manage Account</span>
                    </Button>
                  )}
                </div>
              </Card>
            )}

            {/* Unified Load Data Switch (SQLite DB + Live Scraping) */}
            <Card surface="elevated" padding="sm" radius="2xl" className="sm:p-3.5">
              <div className="flex items-center justify-between gap-2.5 flex-wrap">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-theme-main">Load Data</span>
                    <Badge variant={isLoadDataActive ? 'accent' : 'warning'} size="xs">
                      {isLoadDataActive ? 'ON' : 'OFF'}
                    </Badge>
                  </div>
                  <div className="text-xs text-theme-sub mt-0.5 tabular-nums">
                    SQLite: {isSqliteActive ? 'Active' : 'Off'} · Scraping: {isScrapingActive ? 'Online' : 'Off'} ·{' '}
                    {effectiveGate?.dbExists ? 'Local DB present' : 'No local DB'}
                  </div>
                </div>
                {isAdmin ? (
                  <Button
                    id="manual-load-data-toggle-btn"
                    variant={isLoadDataActive ? 'secondary' : 'primary'}
                    size="sm"
                    onClick={() => void handleManualLoadDataToggle(!isLoadDataActive)}
                    disabled={isLoadDataTogglingNow || Boolean(isResettingAndSyncing || isSyncingData)}
                    title={isLoadDataActive ? 'Switch Load Data OFF' : 'Switch Load Data ON'}
                  >
                    <span>
                      {isLoadDataTogglingNow
                        ? isLoadDataActive
                          ? 'Switching Off...'
                          : 'Switching On...'
                        : isLoadDataActive
                        ? 'Load Data OFF'
                        : 'Load Data ON'}
                    </span>
                  </Button>
                ) : (
                  <span className="text-xs text-theme-dim font-medium">Admin controlled</span>
                )}
              </div>
            </Card>

            {/* Live Database Metrics Overview */}
            <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden">
              <div className="min-h-[2.125rem] px-3.5 pt-2.5 pb-1.5 flex items-center">
                <SectionHeader
                  title="Database Metrics"
                  icon={<Database className="w-3.5 h-3.5" />}
                  size="sm"
                  className="w-full"
                  action={
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={handleRefreshMetrics}
                      disabled={isRefreshingMetrics}
                      title="Refresh live metrics & feed stats"
                    >
                      <span>{isRefreshingMetrics ? 'Refreshing...' : 'Refresh'}</span>
                    </Button>
                  }
                />
              </div>

              <div className="p-3 pt-1.5 grid grid-cols-2 sm:grid-cols-4 gap-2">
                <StatTile
                  label="Upcoming"
                  value={localStats?.upcomingCount ?? stats?.upcomingCount ?? '—'}
                  tone="accent"
                  surface="card"
                />
                <StatTile
                  label="Predictions"
                  value={storedPredictionsCount}
                  tone="accent"
                  surface="card"
                />
                <StatTile
                  label="Raw Feeds"
                  value={localStats?.rawFeedsCount ?? stats?.rawFeedsCount ?? '—'}
                  tone="accent"
                  surface="card"
                />
                <StatTile
                  label="Historical"
                  value={localStats?.totalMatches ?? stats?.totalMatches ?? '—'}
                  tone="accent"
                  surface="card"
                />
              </div>
            </Card>

            {/* Scraper Engine & Circuit Breaker Diagnostics Card */}
            <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden">
              <div className="min-h-[2.125rem] px-3.5 pt-2.5 pb-1.5 flex items-center justify-between gap-2 flex-wrap">
                <SectionHeader
                  title="Scraper Health"
                  icon={<Cpu className="w-3.5 h-3.5" />}
                  size="sm"
                />
                <div className="flex items-center gap-2">
                  <Badge variant={isScrapingActive ? 'accent' : 'warning'} size="xs">
                    {isScrapingActive ? 'ONLINE' : 'OFF'}
                  </Badge>
                  <span className="text-xs font-normal tabular-nums text-theme-sub">
                    Circuit Failures:{' '}
                    <strong className="text-theme-main font-semibold">{scraperStatus?.circuit?.failureCount ?? 0}</strong>
                  </span>
                </div>
              </div>

              {scraperStatus?.mirrors && scraperStatus.mirrors.length > 0 && (
                <div className="divide-y divide-[var(--border-subdued)] text-sm">
                  {scraperStatus.mirrors.map((m: any, idx: number) => (
                    <div key={idx} className="min-h-[2rem] px-3.5 py-1.5 flex items-center justify-between gap-2">
                      <span className="truncate text-theme-main font-medium">{m.name}</span>
                      <span className={`text-xs font-semibold shrink-0 ${isScrapingActive ? 'text-theme-primary' : 'text-theme-warning'}`}>
                        {m.status}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </Card>

            {/* Primary Server SQLite Storage Section */}
            <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden">
              <div className="min-h-[2.125rem] px-3.5 pt-2.5 pb-1.5 flex items-center justify-between gap-2 flex-wrap">
                <SectionHeader
                  title="Database Storage (Server SQLite Primary)"
                  icon={<HardDrive className="w-3.5 h-3.5 text-theme-primary" />}
                  size="sm"
                />
                <div className="flex items-center gap-1.5">
                  <Badge variant={isSqliteActive ? 'success' : 'warning'} size="xs">
                    {isSqliteActive ? 'SQLITE PRIMARY' : 'SQLITE PAUSED'}
                  </Badge>
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={fetchStorageStatus}
                    disabled={isCheckingStorage}
                  >
                    <span>{isCheckingStorage ? 'Testing...' : 'Test'}</span>
                  </Button>
                </div>
              </div>

              <div className="px-3.5 pb-3.5 pt-1 space-y-2.5 text-xs text-theme-sub tabular-nums">
                <div className="p-2.5 rounded-xl bg-theme-subtle border border-theme-subdued space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-theme-sub font-normal">Primary Storage:</span>
                    <strong className="text-theme-primary font-semibold">Server SQLite (Local Disk)</strong>
                  </div>
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-theme-sub font-normal">Server Database Size:</span>
                    <span className="text-theme-main font-semibold">
                      {storageStatus?.storageEngine?.sizeMB ?? 0} MB ({storageStatus?.storageEngine?.journalMode || (isSqliteActive ? 'DELETE' : 'OFF')})
                    </span>
                  </div>
                </div>

                <div className="truncate text-theme-sub text-2xs font-normal">
                  Server Path:{' '}
                  <span className="text-theme-main font-medium">
                    {storageStatus?.storageEngine?.dbPath || 'data/football_engine.db'}
                  </span>
                </div>

                {/* Storage Actions: Download, Upload */}
                <div className="grid grid-cols-2 gap-1.5 pt-1">
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={handleDownloadDbFile}
                    title="Download the full football_engine.db SQLite file to your computer"
                  >
                    <Download className="w-3 h-3 shrink-0" />
                    <span>Download .db</span>
                  </Button>

                  <label className="inline-flex">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".db,.sqlite,.sqlite3"
                      className="hidden"
                      onChange={handleUploadDbFile}
                      disabled={isUploadingDb}
                    />
                    <Button
                      variant="secondary"
                      size="xs"
                      fullWidth
                      disabled={isUploadingDb}
                      title="Upload an existing SQLite .db file from your computer"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Upload className="w-3 h-3 shrink-0" />
                      <span>{isUploadingDb ? 'Uploading...' : 'Upload .db'}</span>
                    </Button>
                  </label>
                </div>

                {(storageStatus?.footballDb?.error || storageStatus?.predictionsDb?.error) && (
                  <p className="text-xs text-theme-danger truncate font-medium">
                    Err: {storageStatus?.footballDb?.error || storageStatus?.predictionsDb?.error}
                  </p>
                )}
              </div>
            </Card>

            {/* Database Performance & Maintenance Card (Admin Only, Non-Destructive) */}
            {isAdmin && (
              <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden">
                <div className="min-h-[2.125rem] px-3.5 pt-2.5 pb-1.5 flex items-center justify-between gap-2 flex-wrap">
                  <SectionHeader
                    title="Database Performance & Maintenance"
                    icon={<Gauge className="w-3.5 h-3.5 text-theme-primary" />}
                    size="sm"
                  />
                  <Badge variant="success" size="xs">0 ROWS DELETED</Badge>
                </div>

                <div className="px-3.5 pb-3.5 pt-1 space-y-2.5 text-xs text-theme-sub tabular-nums">
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                    <div className="p-2 rounded-xl bg-theme-subtle border border-theme-subdued">
                      <div className="text-2xs text-theme-sub">DB Size</div>
                      <div className="text-xs font-semibold text-theme-main">
                        {storageReport ? `${storageReport.dbMB} MB` : '—'}
                      </div>
                    </div>
                    <div className="p-2 rounded-xl bg-theme-subtle border border-theme-subdued">
                      <div className="text-2xs text-theme-sub">WAL Size</div>
                      <div className="text-xs font-semibold text-theme-main">
                        {storageReport ? `${storageReport.walMB} MB` : '—'}
                      </div>
                    </div>
                    <div className="p-2 rounded-xl bg-theme-subtle border border-theme-subdued">
                      <div className="text-2xs text-theme-sub">Reclaimable</div>
                      <div className="text-xs font-semibold text-theme-main">
                        {storageReport ? `${storageReport.reclaimableMB} MB (${storageReport.fragmentationPct}%)` : '—'}
                      </div>
                    </div>
                    <div className="p-2 rounded-xl bg-theme-subtle border border-theme-subdued">
                      <div className="text-2xs text-theme-sub">Preserved Rows</div>
                      <div className="text-xs font-semibold text-theme-primary">
                        {storageReport ? Number(storageReport.totalPreservedRows || 0).toLocaleString() : '—'}
                      </div>
                    </div>
                    <div className="p-2 rounded-xl bg-theme-subtle border border-theme-subdued">
                      <div className="text-2xs text-theme-sub">Indexes</div>
                      <div className="text-xs font-semibold text-theme-main">
                        {storageReport ? storageReport.indexCount : '—'}
                      </div>
                    </div>
                    <div className="p-2 rounded-xl bg-theme-subtle border border-theme-subdued">
                      <div className="text-2xs text-theme-sub">Cache / mmap</div>
                      <div className="text-xs font-semibold text-theme-main">
                        {storageReport ? `${storageReport.cacheMB} / ${storageReport.mmapMB} MB` : '—'}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-theme-subtle border border-theme-subdued">
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-theme-main">
                        Auto-Optimize (Non-Destructive)
                      </div>
                      <div className="text-2xs text-theme-sub">
                        Updates query statistics, truncates WAL, and reclaims free pages automatically while keeping all records forever.
                      </div>
                    </div>
                    <Button
                      variant={storageReport?.autoOptimizeEnabled !== false ? 'primary' : 'secondary'}
                      size="xs"
                      onClick={handleToggleAutoOptimize}
                      disabled={isTogglingAutoOpt || !isSqliteActive}
                    >
                      <span>{storageReport?.autoOptimizeEnabled !== false ? 'ON' : 'OFF'}</span>
                    </Button>
                  </div>

                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="text-2xs text-theme-sub">
                      Last Optimized:{' '}
                      <span className="text-theme-main font-medium">
                        {storageReport?.lastMaintenance?.ranAt
                          ? new Date(storageReport.lastMaintenance.ranAt).toLocaleString()
                          : 'Not yet run'}
                      </span>
                      {storageReport?.lastMaintenance && (
                        <span>
                          {' '}({storageReport.lastMaintenance.durationMs} ms · {storageReport.lastMaintenance.reclaimedMB} MB reclaimed)
                        </span>
                      )}
                    </div>
                    <Button
                      variant="primary"
                      size="xs"
                      onClick={handleOptimizeDatabase}
                      disabled={isOptimizingDb || !isSqliteActive}
                    >
                      <RefreshCw className={`w-3 h-3 shrink-0 ${isOptimizingDb ? 'animate-spin' : ''}`} />
                      <span>{isOptimizingDb ? 'Optimizing...' : 'Optimize Database'}</span>
                    </Button>
                  </div>
                </div>
              </Card>
            )}

            {/* Wipe Railway Volume & Browser Cache Card (Admin Only) */}
            {isAdmin && (
              <Card surface="elevated" padding="sm" radius="2xl" className="sm:p-3.5 space-y-2.5 border border-amber-500/30">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <SectionHeader
                    title="Factory Reset (Railway Volume & Browser Cache)"
                    size="sm"
                    icon={<AlertTriangle className="w-3.5 h-3.5 text-theme-warning" />}
                  />
                  <Badge variant="warning" size="xs">DANGER ZONE</Badge>
                </div>
                <p className="text-xs text-theme-sub">
                  Resets the Railway SQLite database and volume to factory defaults and clears all browser caches and saved state.
                </p>
                {!isConfirmingWipeAll ? (
                  <Button
                    variant="danger"
                    size="sm"
                    fullWidth
                    onClick={() => setIsConfirmingWipeAll(true)}
                    disabled={isOperating || isWipingAll}
                  >
                    <Trash2 className="w-3.5 h-3.5 shrink-0" />
                    <span>{isWipingAll ? 'Resetting to Factory Defaults...' : 'Factory Reset All Railway & Browser Data'}</span>
                  </Button>
                ) : (
                  <div className="pt-1 space-y-2">
                    <p className="text-xs font-semibold text-theme-warning flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      <span>Confirm factory reset? All SQLite data, IndexedDB backups, and browser caches will be permanently erased.</span>
                    </p>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="danger"
                        size="sm"
                        className="flex-1"
                        onClick={handleClearAllVolumeAndCache}
                        disabled={isOperating || isWipingAll}
                      >
                        <Trash2 className="w-3.5 h-3.5 shrink-0" />
                        <span>{isWipingAll ? 'Resetting...' : 'Confirm Factory Reset'}</span>
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setIsConfirmingWipeAll(false)}
                        disabled={isWipingAll}
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}
              </Card>
            )}

            {/* Full Data Sync Card (Admin Only) */}
            {isAdmin && (
            <Card surface="elevated" padding="sm" radius="2xl" className="sm:p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <SectionHeader
                  title="Full Data Sync"
                  size="sm"
                  icon={<RefreshCw className="w-3.5 h-3.5" />}
                />
                <Badge variant={resetFullSyncData ? 'warning' : 'default'} size="xs">
                  {resetFullSyncData ? 'RESET & SYNC' : 'MERGE & RETAIN'}
                </Badge>
              </div>

              {!isLoadDataActive && (
                <p className="text-xs text-theme-sub">
                  Requires Load Data ON
                </p>
              )}

              <label
                htmlFor="full-sync-reset-data-checkbox"
                className={`flex items-center gap-2.5 p-2.5 rounded-xl transition-colors cursor-pointer select-none ${
                  resetFullSyncData
                    ? 'bg-amber-500/12'
                    : 'bg-theme-card hover:bg-theme-subtle'
                } ${!isLoadDataActive || isOperating ? 'opacity-60 pointer-events-none' : ''}`}
              >
                <input
                  id="full-sync-reset-data-checkbox"
                  type="checkbox"
                  checked={resetFullSyncData}
                  onChange={(e) => setResetFullSyncData(e.target.checked)}
                  disabled={!isLoadDataActive || isOperating}
                  className="h-4 w-4 rounded-sm border-theme accent-[var(--status-warning)] focus-visible:ring-2 focus-visible:ring-theme-accent shrink-0 cursor-pointer"
                />
                <div className="min-w-0 flex-1 flex items-center gap-1.5 flex-wrap">
                  <span className="text-xs font-semibold text-theme-main">
                    Reset existing data before sync
                  </span>
                  {resetFullSyncData && (
                    <span className="inline-flex items-center gap-1 text-2xs font-semibold text-theme-warning">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      Wipes DB &amp; cache
                    </span>
                  )}
                </div>
              </label>

              {!isConfirmingReset ? (
                <Button
                  id="full-data-sync-btn"
                  variant="primary"
                  size="md"
                  fullWidth
                  onClick={() => setIsConfirmingReset(true)}
                  disabled={!isLoadDataActive || isOperating}
                >
                  <span>{resetFullSyncData ? 'Reset & Full Data Sync' : 'Full Data Sync'}</span>
                </Button>
              ) : (
                <div className="pt-1 space-y-2">
                  <p className="text-sm font-semibold text-theme-main flex items-center gap-1.5">
                    {resetFullSyncData ? (
                      <AlertTriangle className="w-3.5 h-3.5 text-theme-warning shrink-0" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5 text-theme-primary shrink-0" />
                    )}
                    <span>
                      {resetFullSyncData ? 'Confirm Reset & Full Data Sync?' : 'Confirm Full Data Sync?'}
                    </span>
                  </p>

                  <div className="flex items-center gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      className="flex-1"
                      onClick={handleExecuteResetAndSync}
                      disabled={isOperating}
                    >
                      <span>{resetFullSyncData ? 'Reset & Start Sync' : 'Confirm & Start Sync'}</span>
                    </Button>
                    <Button variant="secondary" size="sm" onClick={() => setIsConfirmingReset(false)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              )}
            </Card>
            )}
          </div>
        )}

        {activeTab === 'PREDICTIONS' && (
          <div className="space-y-3">
            {/* Action Card: Calculate Predictions (Admin Only) */}
            {isAdmin && (
            <Card surface="elevated" padding="sm" radius="2xl" className="sm:p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <SectionHeader
                  title="Calculate Predictions"
                  size="sm"
                  icon={<TrendingUp className="w-3.5 h-3.5" />}
                />
                <div className="flex items-center gap-2">
                  <span className="text-xs font-normal tabular-nums text-theme-sub">
                    {storedPredictionsCount} stored · {localStats?.upcomingCount ?? stats?.upcomingCount ?? '—'} upcoming
                  </span>
                  <Badge variant={resetCalcData ? 'warning' : 'default'} size="xs">
                    {resetCalcData ? 'RESET & RECALC' : 'UPCOMING ONLY'}
                  </Badge>
                </div>
              </div>

              <label
                htmlFor="calc-predictions-reset-data-checkbox"
                className={`flex items-center gap-2.5 p-2.5 rounded-xl transition-colors cursor-pointer select-none ${
                  resetCalcData
                    ? 'bg-amber-500/12'
                    : 'bg-theme-card hover:bg-theme-subtle'
                } ${!isSqliteActive || isOperating ? 'opacity-60 pointer-events-none' : ''}`}
              >
                <input
                  id="calc-predictions-reset-data-checkbox"
                  type="checkbox"
                  checked={resetCalcData}
                  onChange={(e) => setResetCalcData(e.target.checked)}
                  disabled={!isSqliteActive || isOperating}
                  className="h-4 w-4 rounded-sm border-theme accent-[var(--status-warning)] focus-visible:ring-2 focus-visible:ring-theme-accent shrink-0 cursor-pointer"
                />
                <div className="min-w-0 flex-1 flex items-center gap-1.5 flex-wrap">
                  <span className="text-xs font-semibold text-theme-main">
                    Reset existing prediction data
                  </span>
                  {resetCalcData && (
                    <span className="inline-flex items-center gap-1 text-2xs font-semibold text-theme-warning">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      Clears stored predictions
                    </span>
                  )}
                </div>
              </label>

              {!isConfirmingCalc ? (
                <Button
                  id="update-upcoming-predictions-btn"
                  variant="primary"
                  size="md"
                  fullWidth
                  onClick={() => setIsConfirmingCalc(true)}
                  disabled={!isLoadDataActive || isOperating}
                >
                  <span>{resetCalcData ? 'Reset & Calculate Predictions' : 'Calculate Predictions'}</span>
                </Button>
              ) : (
                <div className="pt-1 space-y-2">
                  <p className="text-sm font-semibold text-theme-main flex items-center gap-1.5">
                    {resetCalcData ? (
                      <AlertTriangle className="w-3.5 h-3.5 text-theme-warning shrink-0" />
                    ) : (
                      <TrendingUp className="w-3.5 h-3.5 text-theme-primary shrink-0" />
                    )}
                    <span>
                      {resetCalcData
                        ? 'Confirm Reset & Calculate Predictions?'
                        : 'Confirm Calculate Predictions?'}
                    </span>
                  </p>

                  <div className="flex items-center gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      className="flex-1"
                      onClick={handleCalculatePredictions}
                      disabled={!isLoadDataActive || isOperating}
                    >
                      <span>{resetCalcData ? 'Reset & Calculate' : 'Confirm & Calculate'}</span>
                    </Button>
                    <Button variant="secondary" size="sm" onClick={() => setIsConfirmingCalc(false)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              )}
            </Card>
            )}

            {/* Dedicated Card: Volatile Competitions & High Parity Exclusions */}
            <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden">
              <div className="min-h-[2.375rem] px-3.5 pt-2.5 pb-1.5 flex items-center justify-between gap-2 flex-wrap">
                <SectionHeader
                  title="Volatile Leagues Filter & Exclusions"
                  size="sm"
                  icon={<ShieldAlert className="w-3.5 h-3.5 text-theme-warning" />}
                />
                <div className="flex items-center gap-2">
                  <Badge variant={excludeVolatileLeaguesLocal ? 'accent' : 'warning'} size="xs">
                    {excludeVolatileLeaguesLocal ? 'EXCLUSIONS ACTIVE' : 'EXCLUSIONS OFF'}
                  </Badge>
                  {isAdmin && (
                    <Button
                      id="toggle-exclude-volatile-btn"
                      variant={excludeVolatileLeaguesLocal ? 'secondary' : 'primary'}
                      size="xs"
                      onClick={() => handleToggleExcludeVolatile(!excludeVolatileLeaguesLocal)}
                      title="Toggle whether high-volatility/parity leagues are hidden from default fixture feeds. All real senior leagues are still scraped and predicted, and Featured Tips uses dynamic V_L and win-rate gates."
                    >
                      <span>{excludeVolatileLeaguesLocal ? 'Turn Off Filter' : 'Hide Volatile Leagues'}</span>
                    </Button>
                  )}
                </div>
              </div>

              <div className="px-3.5 pb-3.5 pt-1.5 space-y-2.5 text-xs text-theme-sub">
                <p className="text-2xs text-theme-dim">
                  Display filter only — scraping and predictions include all real senior leagues, and Featured Tips gates picks dynamically using live volatility (V_L &le; 1.15) and proven league accuracy.
                </p>
                <div>
                  <Input
                    placeholder="Search volatile leagues..."
                    value={volatileLeaguesSearch}
                    onChange={(e) => setVolatileLeaguesSearch(e.target.value)}
                    leftIcon={<Search className="w-3.5 h-3.5" />}
                    onClear={() => setVolatileLeaguesSearch('')}
                    inputSize="sm"
                    surface="subtle"
                  />
                </div>

                <div className="space-y-1.5 max-h-56 overflow-y-auto pr-0.5 divide-y divide-[var(--border-subdued)]">
                  {KNOWN_VOLATILE_LEAGUES.filter((l) => {
                    if (!volatileLeaguesSearch.trim()) return true;
                    const q = volatileLeaguesSearch.trim().toLowerCase();
                    return (
                      l.name.toLowerCase().includes(q) ||
                      l.country.toLowerCase().includes(q) ||
                      l.code.toLowerCase().includes(q)
                    );
                  }).map((l) => (
                    <div key={l.id} className="pt-1.5 first:pt-0 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div className="min-w-0 flex items-center gap-1.5 flex-wrap">
                        <span className="font-semibold text-theme-main text-sm">{l.name}</span>
                        <span className="text-2xs font-normal text-theme-sub">({l.country})</span>
                        <Badge variant="default" size="xs">
                          {l.code}
                        </Badge>
                        <Badge variant="warning" size="xs">
                          V_L ~ {(l.typicalVl ?? 0).toFixed(2)}x
                        </Badge>
                      </div>
                      <div className="shrink-0">
                        <span
                          className={`text-2xs font-semibold px-2 py-0.5 rounded-sm ${
                            excludeVolatileLeaguesLocal
                              ? 'bg-emerald-500/12 text-theme-success'
                              : 'bg-amber-500/12 text-theme-warning'
                          }`}
                        >
                          {excludeVolatileLeaguesLocal ? 'EXCLUDED' : 'INCLUDED'}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </Card>

            {/* Calibration Card: League Volatility Coefficient (V_L) - ALL LEAGUES LISTED */}
            <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden">
              <div className="min-h-[2.375rem] px-3.5 pt-2.5 pb-1.5 flex items-center justify-between gap-2 flex-wrap">
                <SectionHeader
                  title="League Volatility Calibration (V_L)"
                  size="sm"
                  icon={<TrendingUp className="w-3.5 h-3.5" />}
                />
                {isAdmin && (
                  <Button
                    id="calibrate-volatility-btn"
                    variant="secondary"
                    size="xs"
                    onClick={() => void handleCalibrateVolatility()}
                    disabled={!isLoadDataActive || isCalibratingVolatility || isOperating}
                  >
                    <span>{isCalibratingVolatility ? 'Calibrating...' : 'Calibrate V_L'}</span>
                  </Button>
                )}
              </div>

              <div className="px-3.5 py-2 text-xs text-theme-sub space-y-2">
                {volatilityMessage && (
                  <div className="px-2.5 py-1.5 rounded-lg bg-theme-primary-subtle text-theme-primary font-medium">
                    {volatilityMessage}
                  </div>
                )}

                {/* Filter and Search Controls */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-1">
                  <div className="flex-1">
                    <Input
                      placeholder="Search all calibrated leagues..."
                      value={volatilitySearch}
                      onChange={(e) => setVolatilitySearch(e.target.value)}
                      leftIcon={<Search className="w-3.5 h-3.5" />}
                      onClear={() => setVolatilitySearch('')}
                      inputSize="sm"
                      surface="subtle"
                    />
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <Button
                      variant={volatilityTierFilter === 'ALL' ? 'primary' : 'subtle'}
                      size="xs"
                      onClick={() => setVolatilityTierFilter('ALL')}
                    >
                      All ({leagueVolatilities.length})
                    </Button>
                    <Button
                      variant={volatilityTierFilter === 'HIGH' ? 'primary' : 'subtle'}
                      size="xs"
                      onClick={() => setVolatilityTierFilter('HIGH')}
                    >
                      High (V_L &gt; 1.05)
                    </Button>
                    <Button
                      variant={volatilityTierFilter === 'STANDARD' ? 'primary' : 'subtle'}
                      size="xs"
                      onClick={() => setVolatilityTierFilter('STANDARD')}
                    >
                      Standard
                    </Button>
                  </div>
                </div>
              </div>

              {isLoadingVolatility ? (
                <div className="px-3.5 py-3 text-xs text-theme-dim">
                  Loading volatility calibration table...
                </div>
              ) : leagueVolatilities.length > 0 ? (
                (() => {
                  const filtered = leagueVolatilities.filter((r) => {
                    if (volatilityTierFilter === 'HIGH' && r.volatility_coefficient <= 1.05) return false;
                    if (volatilityTierFilter === 'STANDARD' && r.volatility_coefficient > 1.05) return false;
                    if (volatilitySearch.trim()) {
                      const q = volatilitySearch.trim().toLowerCase();
                      return r.league_name.toLowerCase().includes(q) || r.league_id.toLowerCase().includes(q);
                    }
                    return true;
                  });

                  return (
                    <div>
                      <div className="max-h-72 overflow-y-auto">
                        <table className="w-full text-left text-xs tabular-nums">
                          <thead className="sticky top-0 bg-theme-card border-b border-theme-subdued text-xs text-theme-dim z-10">
                            <tr>
                              <th className="px-3 py-1.5 font-semibold">League</th>
                              <th className="px-2 py-1.5 font-semibold text-right">Matches</th>
                              <th className="px-2 py-1.5 font-semibold text-right">Log-Loss</th>
                              <th className="px-2 py-1.5 font-semibold text-right">Elo IQR</th>
                              <th className="px-3 py-1.5 font-semibold text-right">V_L</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[var(--border-subdued)]">
                            {filtered.length === 0 ? (
                              <tr>
                                <td colSpan={5} className="px-3 py-4 text-center text-xs text-theme-dim">
                                  No leagues found
                                </td>
                              </tr>
                            ) : (
                              filtered.map((row) => (
                                <tr key={row.league_id} className="hover:bg-theme-card">
                                  <td className="px-3 py-1.5 font-medium text-theme-main max-w-[11.875rem] truncate">
                                    {row.league_name}
                                  </td>
                                  <td className="px-2 py-1.5 text-right text-theme-sub">{row.matches_evaluated}</td>
                                  <td className="px-2 py-1.5 text-right text-theme-sub">
                                    {(row.historical_log_loss ?? 0).toFixed(3)}
                                  </td>
                                  <td className="px-2 py-1.5 text-right text-theme-sub">
                                    {(row.elo_spread_iqr ?? 0).toFixed(0)}
                                  </td>
                                  <td className="px-3 py-1.5 text-right font-semibold">
                                    <span
                                      className={
                                        row.is_fallback
                                          ? 'text-theme-dim'
                                          : (row.volatility_coefficient ?? 1.0) > 1.05
                                          ? 'text-theme-warning'
                                          : 'text-theme-primary'
                                      }
                                    >
                                      {(row.volatility_coefficient ?? 0).toFixed(2)}
                                      {row.is_fallback ? '*' : ''}
                                    </span>
                                  </td>
                                </tr>
                              ))
                            )}
                          </tbody>
                        </table>
                      </div>
                      <div className="px-3 py-1.5 bg-theme-subtle border-t border-theme-subdued text-2xs text-theme-dim flex items-center justify-between">
                        <span>Showing {filtered.length} of {leagueVolatilities.length} leagues in database</span>
                        <span>* Fallback (N &lt; 100)</span>
                      </div>
                    </div>
                  );
                })()
              ) : (
                <div className="px-3.5 py-2.5 text-xs text-theme-dim">
                  No volatility data found
                </div>
              )}
            </Card>

            {/* Action Card: Export All-Market Predictions to JSON */}
            <Card surface="elevated" padding="sm" radius="2xl" className="sm:p-3.5 space-y-2.5">
              <SectionHeader
                title="Export Predictions"
                size="sm"
                icon={<Download className="w-3.5 h-3.5" />}
              />

              <div className="space-y-1 pt-0.5">
                <label className="text-xs font-medium text-theme-sub block">
                  Sort Order (Probability %)
                </label>
                <Select
                  aria-label="Export sort order"
                  value={exportSort}
                  onChange={(e) => setExportSort(e.target.value as any)}
                  surface="subtle"
                  selectSize="md"
                  options={[
                    { value: 'default', label: 'Default Date Order' },
                    { value: 'desc', label: 'Highest Probability First (Descending)' },
                    { value: 'asc', label: 'Lowest Probability First (Ascending)' },
                  ]}
                />
              </div>

              <Button
                id="export-predictions-json-btn"
                variant="inverse"
                size="md"
                fullWidth
                onClick={handleExportPredictions}
                disabled={!isLoadDataActive || isExporting || isOperating}
              >
                <span>{isExporting ? 'Exporting Predictions...' : 'Export All-Market Predictions (JSON)'}</span>
              </Button>
            </Card>

            {/* Calculated Market Categories Info */}
            <Card surface="elevated" padding="sm" radius="2xl" className="sm:p-3.5 space-y-2">
              <SectionHeader title="Market Categories" size="sm" />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-sm font-normal text-theme-main">
                <div className="min-h-[1.75rem] px-2.5 py-1 rounded-lg bg-theme-subtle flex items-center gap-2">
                  <span className="w-2 h-2 rounded-sm bg-theme-warning shrink-0" />
                  <span>1X2 Match Outcomes</span>
                </div>
                <div className="min-h-[1.75rem] px-2.5 py-1 rounded-lg bg-theme-subtle flex items-center gap-2">
                  <span className="w-2 h-2 rounded-sm bg-theme-success shrink-0" />
                  <span>Goals Over/Under (1.5, 2.5, 3.5, 4.5)</span>
                </div>
                <div className="min-h-[1.75rem] px-2.5 py-1 rounded-lg bg-theme-subtle flex items-center gap-2">
                  <span className="w-2 h-2 rounded-sm bg-theme-primary shrink-0" />
                  <span>Both Teams to Score (BTTS)</span>
                </div>
                <div className="min-h-[1.75rem] px-2.5 py-1 rounded-lg bg-theme-subtle flex items-center gap-2">
                  <span className="w-2 h-2 rounded-sm bg-[var(--status-info)] shrink-0" />
                  <span>Double Chance &amp; Draw No Bet</span>
                </div>
                <div className="min-h-[1.75rem] px-2.5 py-1 rounded-lg bg-theme-subtle flex items-center gap-2">
                  <span className="w-2 h-2 rounded-sm bg-theme-danger shrink-0" />
                  <span>Combo Bet Markets (Result/DC/BTTS + Goals)</span>
                </div>
                <div className="min-h-[1.75rem] px-2.5 py-1 rounded-lg bg-theme-subtle flex items-center gap-2">
                  <span className="w-2 h-2 rounded-sm bg-theme-model-pick shrink-0" />
                  <span>Team Goals, Win to Nil &amp; Specials</span>
                </div>
              </div>
            </Card>
          </div>
        )}

        {activeTab === 'UI' && (
          <div className="space-y-2.5">
            {/* Appearance / Theme Selector */}
            <Card surface="elevated" padding="sm" radius="2xl" className="sm:p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <SectionHeader title="Display Mode" size="sm" />
                <span className="text-xs font-medium text-theme-sub">
                  App Controlled
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => theme !== 'light' && onToggleTheme()}
                  className={`h-[2.25rem] px-3.5 rounded-xl flex items-center justify-center transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                    theme === 'light'
                      ? 'bg-theme-primary-subtle border border-theme-accent text-theme-primary font-semibold'
                      : 'bg-theme-subtle border border-theme-subdued text-theme-sub font-medium hover:bg-theme-card-elevated hover:text-theme-main'
                  }`}
                >
                  <span className="text-sm">Light</span>
                </button>

                <button
                  type="button"
                  onClick={() => theme !== 'dark' && onToggleTheme()}
                  className={`h-[2.25rem] px-3.5 rounded-xl flex items-center justify-center transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                    theme === 'dark'
                      ? 'bg-theme-primary-subtle border border-theme-accent text-theme-primary font-semibold'
                      : 'bg-theme-subtle border border-theme-subdued text-theme-sub font-medium hover:bg-theme-card-elevated hover:text-theme-main'
                  }`}
                >
                  <span className="text-sm">Dark</span>
                </button>
              </div>
            </Card>

            {/* Color System Theme Selector */}
            <Card surface="elevated" padding="sm" radius="2xl" className="sm:p-3.5 space-y-2.5">
              <SectionHeader
                title="Theme Palette"
                icon={<Palette className="w-3.5 h-3.5" />}
                size="sm"
              />

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {COLOR_THEMES.map((t) => {
                  const isSelected = activeThemeId === t.id;
                  return (
                    <div
                      key={t.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => handleSelectColorTheme(t.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleSelectColorTheme(t.id);
                        }
                      }}
                      className={`group relative rounded-xl overflow-hidden transition-colors duration-150 cursor-pointer flex flex-col justify-between focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                        isSelected
                          ? 'bg-theme-card ring-2 ring-theme-accent shadow-theme-sm'
                          : 'bg-theme-card border border-theme-subdued hover:bg-theme-subtle'
                      }`}
                    >
                      {/* Theme Accent Gradient Strip Header */}
                      <div
                        className="h-1.5 w-full"
                        style={{
                          background: `linear-gradient(90deg, ${t.previewColors.primary}, ${t.previewColors.modelPick})`,
                        }}
                      />

                      <div className="p-2.5 space-y-1.5">
                        <div className="flex items-start justify-between gap-2.5">
                          <div className="flex items-center gap-2.5 min-w-0 flex-1">
                            <AppLogo
                              variant={t.id as AppLogoVariant}
                              mode={theme}
                              size={32}
                              title={`${t.name} (${theme} mode crest)`}
                            />
                            <div className="min-w-0 flex-1">
                              <span className="text-base font-semibold text-theme-main truncate block tracking-[-0.01em]">{t.name}</span>
                              <p className="text-xs font-normal text-theme-sub truncate">{t.tagline}</p>
                            </div>
                          </div>
                          {isSelected ? (
                            <Badge variant="solid" size="xs" className="shrink-0">
                              <Check className="w-3.5 h-3.5 stroke-[2.75]" />
                              <span>Active</span>
                            </Badge>
                          ) : null}
                        </div>

                        {t.colorways && t.colorways.length > 0 && (
                          <p className="text-xs font-normal text-theme-dim truncate">
                            {t.colorways.join(' · ')}
                          </p>
                        )}

                        <div className="pt-1.5 flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <span
                              className="w-4 h-4 rounded-md shrink-0"
                              style={{ backgroundColor: t.previewColors.primary }}
                              title={`Primary Accent: ${t.accentName}`}
                            />
                            <span
                              className="w-3 h-3 rounded-full shrink-0"
                              style={{ backgroundColor: t.previewColors.modelPick }}
                              title={`Model Pick & Value: ${t.modelPickName}`}
                            />
                            <span
                              className="w-3 h-3 rounded-full shrink-0"
                              style={{ backgroundColor: t.previewColors.live }}
                              title="Live Status Signal"
                            />
                            <span
                              className="w-3 h-3 rounded-full shrink-0"
                              style={{ backgroundColor: t.previewColors.surfaceDark }}
                              title="Dark Surface Canvas"
                            />
                            <span
                              className="w-3 h-3 rounded-full shrink-0"
                              style={{ backgroundColor: t.previewColors.surfaceLight }}
                              title="Light Surface Canvas"
                            />
                          </div>
                          <span className="text-xs font-medium text-theme-sub truncate">
                            {t.accentName}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </Card>

            {/* App Crest Varieties (Light & Dark Mode Preview) */}
            <Card surface="elevated" padding="sm" radius="2xl" className="sm:p-3.5 space-y-2.5">
              <SectionHeader
                title="App Emblem Varieties (Light & Dark)"
                icon={<Palette className="w-3.5 h-3.5" />}
                size="sm"
              />

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {COLOR_THEMES.map((t) => {
                  const isCurrentPalette = activeThemeId === t.id;
                  return (
                    <div
                      key={t.id}
                      className={`rounded-xl p-2 space-y-1.5 transition-[background-color,box-shadow] duration-150 ${
                        isCurrentPalette
                          ? 'bg-theme-primary-subtle ring-2 ring-theme-accent'
                          : 'bg-theme-subtle border border-theme-subdued'
                      }`}
                    >
                      <div className="text-2xs font-semibold text-theme-main truncate text-center">
                        {t.accentName}
                      </div>
                      <div className="grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            if (theme !== 'light') onToggleTheme();
                            handleSelectColorTheme(t.id);
                          }}
                          className={`p-1.5 rounded-lg border border-black/10 flex flex-col items-center gap-1 cursor-pointer transition-[background-color,box-shadow] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                            isCurrentPalette && theme === 'light'
                              ? 'ring-2 ring-theme-accent'
                              : 'hover:ring-1 hover:ring-theme-accent'
                          }`}
                          style={{ backgroundColor: t.previewColors.surfaceLight }}
                          title={`Apply ${t.name} in Light mode`}
                        >
                          <AppLogo variant={t.id as AppLogoVariant} mode="light" size={28} />
                          <span className="text-[0.5625rem] font-bold uppercase tracking-wider text-[#0a1712]">Light</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (theme !== 'dark') onToggleTheme();
                            handleSelectColorTheme(t.id);
                          }}
                          className={`p-1.5 rounded-lg border border-white/15 flex flex-col items-center gap-1 cursor-pointer transition-[background-color,box-shadow] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                            isCurrentPalette && theme === 'dark'
                              ? 'ring-2 ring-theme-accent'
                              : 'hover:ring-1 hover:ring-theme-accent'
                          }`}
                          style={{ backgroundColor: t.previewColors.surfaceDark }}
                          title={`Apply ${t.name} in Dark mode`}
                        >
                          <AppLogo variant={t.id as AppLogoVariant} mode="dark" size={28} />
                          <span className="text-[0.5625rem] font-bold uppercase tracking-wider text-[#f7faf8]">Dark</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </Card>
          </div>
        )}

        </div>
      </div>

      {/* Full-Page Footer Action Bar */}
      <footer className="relative z-10 bg-theme-glass border-t border-theme-subdued shrink-0 px-3 sm:px-5 pt-2.5 pb-[calc(env(safe-area-inset-bottom)+0.625rem)]">
        <div className="max-w-4xl mx-auto w-full flex items-center justify-end gap-2">
          <Button variant="subtle" size="sm" onClick={onClose}>
            Close
          </Button>
          {(isAdmin || activeTab === 'UI') && (
            <Button id="save-settings-btn" variant="primary" size="sm" onClick={handleSave}>
              Save Settings
            </Button>
          )}
        </div>
      </footer>
    </div>
  );
};
