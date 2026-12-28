import React, { useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Database,
  Download,
  Gauge,
  HardDrive,
  RefreshCw,
  Terminal as TerminalIcon,
  Trash2,
  Upload,
  User as UserIcon,
} from 'lucide-react';
import { SqliteGateState } from '../../core/types.js';
import { ACCOUNT_MANAGEMENT_ENABLED } from '../../core/accessConfig.js';
import { Button, ConfirmModal } from '../ui/index.js';
import {
  SettingsMetricStrip,
  SettingsRow,
  SettingsSection,
  SettingsToggle,
} from './SettingsPrimitives.js';

export interface DataSyncSectionProps {
  isAdmin: boolean;
  authUser?: {
    id: string;
    name: string;
    email: string;
    role?: string | null;
  } | null;
  onOpenAccount?: () => void;
  isLoadDataActive: boolean;
  isLoadDataTogglingNow: boolean;
  isSqliteActive: boolean;
  isScrapingActive: boolean;
  effectiveGate: SqliteGateState | null;
  isOperating: boolean;
  isResettingAndSyncing?: boolean;
  isSyncingData?: boolean;
  onToggleLoadData: (enabled: boolean) => void;
  localStats: any;
  stats?: {
    totalMatches: number;
    totalTeams: number;
    leagues: any[];
    rawFeedsCount?: number;
    upcomingCount?: number;
    predictionsCount?: number;
  };
  storedPredictionsCount: number | string;
  isRefreshingMetrics: boolean;
  onRefreshMetrics: () => void;
  scraperStatus: any;
  resetFullSyncData: boolean;
  setResetFullSyncData: (val: boolean) => void;
  isConfirmingReset: boolean;
  setIsConfirmingReset: (val: boolean) => void;
  onExecuteResetAndSync: () => void;
  storageStatus: any;
  storageReport: any;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  isUploadingDb: boolean;
  onDownloadDbFile: () => void;
  onUploadDbFile: (file: File) => void | Promise<void>;
  isTogglingAutoOpt: boolean;
  onToggleAutoOptimize: () => void;
  isOptimizingDb: boolean;
  onOptimizeDatabase: () => void;
  isConfirmingWipeAll: boolean;
  setIsConfirmingWipeAll: (val: boolean) => void;
  isWipingAll: boolean;
  onConfirmFactoryReset: () => void;
  disableAutoLogging?: boolean;
  isTogglingDisableAutoLogging?: boolean;
  autoLoggingEnvForced?: boolean;
  onToggleDisableAutoLogging?: (disabled: boolean) => void;
}

export const DataSyncSection: React.FC<DataSyncSectionProps> = ({
  isAdmin,
  authUser,
  onOpenAccount,
  isLoadDataActive,
  isLoadDataTogglingNow,
  isSqliteActive,
  isScrapingActive,
  effectiveGate,
  isOperating,
  isResettingAndSyncing,
  isSyncingData,
  onToggleLoadData,
  localStats,
  stats,
  storedPredictionsCount,
  isRefreshingMetrics,
  onRefreshMetrics,
  scraperStatus,
  resetFullSyncData,
  setResetFullSyncData,
  isConfirmingReset,
  setIsConfirmingReset,
  onExecuteResetAndSync,
  storageStatus,
  storageReport,
  fileInputRef,
  isUploadingDb,
  onDownloadDbFile,
  onUploadDbFile,
  isTogglingAutoOpt,
  onToggleAutoOptimize,
  isOptimizingDb,
  onOptimizeDatabase,
  isConfirmingWipeAll,
  setIsConfirmingWipeAll,
  isWipingAll,
  onConfirmFactoryReset,
  disableAutoLogging,
  isTogglingDisableAutoLogging = false,
  autoLoggingEnvForced = false,
  onToggleDisableAutoLogging,
}) => {
  const [showMirrors, setShowMirrors] = useState(false);
  const [pendingUploadFile, setPendingUploadFile] = useState<File | null>(null);

  const formatCount = (value: number | string | undefined) => {
    if (value === undefined || value === null || value === '—') return '—';
    const num = Number(value);
    return Number.isFinite(num) ? num.toLocaleString() : String(value);
  };

  const upcomingCount = localStats?.upcomingCount ?? stats?.upcomingCount ?? '—';
  const rawFeedsCount = localStats?.rawFeedsCount ?? stats?.rawFeedsCount ?? '—';
  const totalMatches = localStats?.totalMatches ?? stats?.totalMatches ?? '—';
  const failureCount = scraperStatus?.circuit?.failureCount ?? 0;
  const mirrors: any[] = Array.isArray(scraperStatus?.mirrors) ? scraperStatus.mirrors : [];

  const dbPath = storageStatus?.storageEngine?.dbPath || 'data/football_engine.db';
  const sizeMB = storageStatus?.storageEngine?.sizeMB ?? 0;
  const journalMode =
    storageStatus?.storageEngine?.journalMode || (isSqliteActive ? 'DELETE' : 'OFF');
  const storageError = storageStatus?.footballDb?.error || storageStatus?.predictionsDb?.error;
  const autoOptimizeEnabled = storageReport?.autoOptimizeEnabled !== false;

  return (
    <div className="space-y-6">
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

      <SettingsSection
        title="Data Pipeline & Sync"
        description="Control live database reads, scraper feeds, and full ingestion cycles."
        action={
          <Button
            variant="secondary"
            size="xs"
            onClick={onRefreshMetrics}
            disabled={isRefreshingMetrics}
            title="Refresh live metrics, storage, and scraper status"
          >
            <RefreshCw className={`w-3 h-3 shrink-0 ${isRefreshingMetrics ? 'animate-spin' : ''}`} />
            <span>{isRefreshingMetrics ? 'Refreshing...' : 'Refresh'}</span>
          </Button>
        }
      >
        <SettingsRow
          icon={<Database className="w-4 h-4" />}
          label="Load Data"
          description={
            <span className="tabular-nums">
              SQLite: {isSqliteActive ? 'Active' : 'Paused'} · Scraper:{' '}
              {isScrapingActive ? 'Online' : 'Offline'} · Failures: {failureCount} ·{' '}
              {effectiveGate?.dbExists ? 'Local DB ready' : 'No local DB'}
            </span>
          }
          control={
            isAdmin ? (
              <SettingsToggle
                id="manual-load-data-toggle-btn"
                checked={isLoadDataActive}
                disabled={isLoadDataTogglingNow || Boolean(isResettingAndSyncing || isSyncingData)}
                onChange={onToggleLoadData}
                label={isLoadDataActive ? 'Turn Load Data off' : 'Turn Load Data on'}
                stateLabel={
                  isLoadDataTogglingNow
                    ? isLoadDataActive
                      ? 'Stopping...'
                      : 'Starting...'
                    : isLoadDataActive
                    ? 'On'
                    : 'Off'
                }
              />
            ) : (
              <span className="text-xs font-medium text-theme-dim">Admin controlled</span>
            )
          }
        >
          {mirrors.length > 0 && (
            <div>
              <button
                type="button"
                onClick={() => setShowMirrors((prev) => !prev)}
                className="inline-flex items-center gap-1 text-xs font-medium text-theme-sub hover:text-theme-main transition-colors cursor-pointer"
              >
                <span>
                  {showMirrors ? 'Hide' : 'Show'} scraper sources ({mirrors.length})
                </span>
                {showMirrors ? (
                  <ChevronUp className="w-3.5 h-3.5" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5" />
                )}
              </button>

              {showMirrors && (
                <div className="mt-2 rounded-xl border border-theme-subdued divide-y divide-[var(--border-subdued)] overflow-hidden">
                  {mirrors.map((m: any, idx: number) => (
                    <div
                      key={`${m.name || 'mirror'}-${idx}`}
                      className="px-3 py-2 flex items-center justify-between gap-3 text-xs bg-theme-bg/50"
                    >
                      <span className="text-theme-main font-medium truncate">{m.name}</span>
                      <span
                        className={`font-medium shrink-0 ${
                          isScrapingActive ? 'text-theme-primary' : 'text-theme-warning'
                        }`}
                      >
                        {m.status}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </SettingsRow>

        <SettingsMetricStrip
          columns={4}
          items={[
            { label: 'Upcoming', value: formatCount(upcomingCount) },
            { label: 'Predictions', value: formatCount(storedPredictionsCount), tone: 'accent' },
            { label: 'Raw Feeds', value: formatCount(rawFeedsCount) },
            { label: 'Historical', value: formatCount(totalMatches) },
          ]}
        />

        {isAdmin && (
          <SettingsRow
            icon={<RefreshCw className="w-4 h-4" />}
            label="Full Data Sync"
            description={
              !isLoadDataActive
                ? 'Enable Load Data above before running a sync.'
                : 'Runs the 4-stage parallel sync: prepare, discover, enrich, and calibrate.'
            }
            control={
              <Button
                id="full-data-sync-btn"
                variant="primary"
                size="sm"
                onClick={() => setIsConfirmingReset(true)}
                disabled={!isLoadDataActive || isOperating}
              >
                <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                <span>Full Data Sync</span>
              </Button>
            }
          />
        )}
      </SettingsSection>

      <SettingsSection
        title="SQLite Database & Maintenance"
        description="Download or restore the SQLite file and keep query indexes tuned without deleting rows."
      >
        <SettingsRow
          icon={<HardDrive className="w-4 h-4" />}
          label="Storage & Backups"
          meta={
            <span
              className={`text-xs font-medium ${
                isSqliteActive ? 'text-theme-success' : 'text-theme-warning'
              }`}
            >
              {isSqliteActive ? 'Active' : 'Paused'}
            </span>
          }
          description={
            <span className="tabular-nums break-all">
              {sizeMB} MB · {journalMode} · {dbPath}
            </span>
          }
          control={
            <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
              <Button
                variant="secondary"
                size="sm"
                onClick={onDownloadDbFile}
                title="Download the full football_engine.db SQLite file"
              >
                <Download className="w-3.5 h-3.5 shrink-0" />
                <span>Download .db</span>
              </Button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".db,.sqlite,.sqlite3"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) {
                    setPendingUploadFile(file);
                  }
                  if (fileInputRef.current) fileInputRef.current.value = '';
                }}
                disabled={isUploadingDb}
              />
              <Button
                variant="secondary"
                size="sm"
                disabled={isUploadingDb}
                title="Restore from an existing SQLite .db file"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload className="w-3.5 h-3.5 shrink-0" />
                <span>{isUploadingDb ? 'Uploading...' : 'Upload .db'}</span>
              </Button>
            </div>
          }
        >
          {storageError && (
            <p className="text-xs font-medium text-theme-danger truncate">
              Error: {storageError}
            </p>
          )}
        </SettingsRow>

        {isAdmin && (
          <>
            <SettingsMetricStrip
              columns={4}
              items={[
                {
                  label: 'DB Size',
                  value: storageReport ? `${storageReport.dbMB} MB` : '—',
                  sublabel: storageReport ? `WAL: ${storageReport.walMB} MB` : undefined,
                },
                {
                  label: 'Reclaimable',
                  value: storageReport ? `${storageReport.reclaimableMB} MB` : '—',
                  sublabel: storageReport
                    ? `${storageReport.fragmentationPct}% frag`
                    : undefined,
                },
                {
                  label: 'Preserved Rows',
                  value: storageReport
                    ? Number(storageReport.totalPreservedRows || 0).toLocaleString()
                    : '—',
                  sublabel: storageReport ? `${storageReport.indexCount} indexes` : undefined,
                  tone: 'accent',
                },
                {
                  label: 'Cache / mmap',
                  value: storageReport
                    ? `${storageReport.cacheMB} / ${storageReport.mmapMB} MB`
                    : '—',
                },
              ]}
            />

            <SettingsRow
              icon={<Gauge className="w-4 h-4" />}
              label="Non-Destructive Optimization"
              description={
                <span className="tabular-nums">
                  Refreshes planner stats and reclaims free pages · Last run:{' '}
                  {storageReport?.lastMaintenance?.ranAt
                    ? `${new Date(storageReport.lastMaintenance.ranAt).toLocaleString()} (${storageReport.lastMaintenance.durationMs} ms)`
                    : 'Not yet run'}
                </span>
              }
              control={
                <div className="flex items-center gap-3 flex-wrap sm:flex-nowrap">
                  <SettingsToggle
                    checked={autoOptimizeEnabled}
                    disabled={isTogglingAutoOpt || !isSqliteActive}
                    onChange={onToggleAutoOptimize}
                    label="Toggle automatic database optimization"
                    stateLabel={autoOptimizeEnabled ? 'Auto On' : 'Auto Off'}
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={onOptimizeDatabase}
                    disabled={isOptimizingDb || !isSqliteActive}
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 shrink-0 ${isOptimizingDb ? 'animate-spin' : ''}`}
                    />
                    <span>{isOptimizingDb ? 'Optimizing...' : 'Optimize'}</span>
                  </Button>
                </div>
              }
            />
          </>
        )}
      </SettingsSection>

      <SettingsSection
        title="Terminal & Diagnostic Logging"
        description="Configure diagnostic log capture and terminal console verbosity."
      >
        <SettingsRow
          icon={<TerminalIcon className="w-4 h-4" />}
          label="Disable Auto Logging"
          meta={
            <span
              className={`text-xs font-medium ${
                disableAutoLogging ? 'text-theme-warning' : 'text-theme-success'
              }`}
            >
              {autoLoggingEnvForced && disableAutoLogging
                ? 'Locked Off (Env/CLI)'
                : disableAutoLogging
                ? 'Logging Blocked'
                : 'Logging Active'}
            </span>
          }
          description={
            autoLoggingEnvForced && disableAutoLogging
              ? 'Locked off at startup by DISABLE_AUTO_LOGGING or --disable-auto-logging. Remove that flag and restart to re-enable logging.'
              : 'Blocks terminal and diagnostic auto-logging completely from app initialization to eliminate stdout, memory, and CPU overhead.'
          }
          control={
            isAdmin && onToggleDisableAutoLogging ? (
              <SettingsToggle
                id="disable-auto-logging-toggle"
                checked={Boolean(disableAutoLogging)}
                disabled={
                  isOperating ||
                  isTogglingDisableAutoLogging ||
                  Boolean(autoLoggingEnvForced && disableAutoLogging)
                }
                onChange={onToggleDisableAutoLogging}
                label="Disable auto terminal logging"
                stateLabel={disableAutoLogging ? 'Logging Blocked' : 'Logging Active'}
              />
            ) : (
              <span className="text-xs font-medium text-theme-dim">Admin controlled</span>
            )
          }
        />
      </SettingsSection>

      {isAdmin && (
        <SettingsSection
          title="Danger Zone"
          description="Irreversible reset affecting the server volume database and local browser storage."
          tone="danger"
        >
          <SettingsRow
            label="Factory Reset All Data"
            description="Permanently erases SQLite tables, IndexedDB backups, and saved browser caches."
            control={
              <Button
                variant="danger"
                size="sm"
                onClick={() => setIsConfirmingWipeAll(true)}
                disabled={isOperating || isWipingAll}
              >
                <Trash2 className="w-3.5 h-3.5 shrink-0" />
                <span>{isWipingAll ? 'Resetting...' : 'Factory Reset'}</span>
              </Button>
            }
          />
        </SettingsSection>
      )}

      <ConfirmModal
        isOpen={isConfirmingReset}
        onClose={() => setIsConfirmingReset(false)}
        onConfirm={onExecuteResetAndSync}
        title={resetFullSyncData ? 'Reset & Run Full Data Sync' : 'Start Full Data Sync'}
        subtitle={resetFullSyncData ? 'Existing database and local caches will be wiped' : undefined}
        variant={resetFullSyncData ? 'danger' : 'primary'}
        icon={
          resetFullSyncData ? (
            <AlertTriangle className="w-4 h-4 text-theme-danger" />
          ) : (
            <RefreshCw className="w-4 h-4 text-theme-primary" />
          )
        }
        confirmIcon={<RefreshCw className="w-3.5 h-3.5 shrink-0" />}
        confirmLabel={resetFullSyncData ? 'Reset & Start Sync' : 'Start Full Sync'}
        confirmDisabled={isOperating}
        message="Runs 4 parallelized stages with isolated origin limits, incremental history, and automatic prediction calibration:"
      >
        <div className="mb-3 grid grid-cols-2 sm:grid-cols-4 border border-theme-subdued rounded-lg divide-y sm:divide-y-0 sm:divide-x divide-[var(--border-subdued)] text-[11px] bg-theme-subtle/30">
          <div className="px-2.5 py-2">
            <div className="font-semibold text-theme-main">01. Prepare</div>
            <div className="text-theme-dim mt-0.5">Reconcile or reset</div>
          </div>
          <div className="px-2.5 py-2">
            <div className="font-semibold text-theme-main">02. Discover</div>
            <div className="text-theme-dim mt-0.5">Schedules &amp; 7d history</div>
          </div>
          <div className="px-2.5 py-2">
            <div className="font-semibold text-theme-main">03. Enrich</div>
            <div className="text-theme-dim mt-0.5">Odds, tables &amp; context</div>
          </div>
          <div className="px-2.5 py-2">
            <div className="font-semibold text-theme-main">04. Calibrate</div>
            <div className="text-theme-dim mt-0.5">Predict &amp; index</div>
          </div>
        </div>

        <fieldset className="space-y-2">
          <legend className="sr-only">Full Data Sync mode</legend>

          <label
            htmlFor="full-sync-mode-merge"
            className={`flex items-start gap-2.5 p-3 rounded-xl border text-xs transition-colors cursor-pointer ${
              !resetFullSyncData
                ? 'border-theme-primary bg-theme-primary-subtle'
                : 'border-theme-subdued bg-theme-subtle/50 hover:bg-theme-subtle'
            }`}
          >
            <input
              id="full-sync-mode-merge"
              type="radio"
              name="full-sync-mode"
              checked={!resetFullSyncData}
              onChange={() => setResetFullSyncData(false)}
              disabled={isOperating}
              className="mt-0.5 h-4 w-4 accent-[var(--accent-default)] shrink-0 cursor-pointer"
            />
            <span className="leading-relaxed">
              <span className="font-semibold text-theme-main block">
                Merge &amp; retain existing data
              </span>
              <span className="text-theme-sub block mt-0.5">
                Incremental sync that fetches missing schedules, 7-day results, odds, and standings while preserving history.
              </span>
            </span>
          </label>

          <label
            htmlFor="full-sync-mode-reset"
            className={`flex items-start gap-2.5 p-3 rounded-xl border text-xs transition-colors cursor-pointer ${
              resetFullSyncData
                ? 'border-theme-danger bg-rose-500/10'
                : 'border-theme-subdued bg-theme-subtle/50 hover:bg-theme-subtle'
            }`}
          >
            <input
              id="full-sync-mode-reset"
              type="radio"
              name="full-sync-mode"
              checked={resetFullSyncData}
              onChange={() => setResetFullSyncData(true)}
              disabled={isOperating}
              className="mt-0.5 h-4 w-4 accent-[var(--status-danger)] shrink-0 cursor-pointer"
            />
            <span className="leading-relaxed">
              <span className="font-semibold text-theme-main inline-flex items-center gap-1.5">
                <span>Reset existing data before sync</span>
                <AlertTriangle className="w-3 h-3 text-theme-danger shrink-0" />
              </span>
              <span className="text-theme-sub block mt-0.5">
                Erases stored SQLite tables and local caches first, then runs a clean 4-stage parallel sync.
              </span>
            </span>
          </label>
        </fieldset>
      </ConfirmModal>

      <ConfirmModal
        isOpen={Boolean(pendingUploadFile)}
        onClose={() => {
          if (!isUploadingDb) setPendingUploadFile(null);
        }}
        onConfirm={async () => {
          if (!pendingUploadFile) return;
          const file = pendingUploadFile;
          await onUploadDbFile(file);
          setPendingUploadFile(null);
        }}
        title="Restore SQLite Database"
        subtitle="Replaces current server database"
        variant="warning"
        confirmIcon={<Upload className="w-3.5 h-3.5 shrink-0" />}
        confirmLabel="Restore Database"
        confirmingLabel="Restoring..."
        isConfirming={isUploadingDb}
        message="Importing this backup will overwrite the active SQLite database on the server."
        details={
          pendingUploadFile ? (
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium truncate">{pendingUploadFile.name}</span>
              <span className="text-theme-sub shrink-0">
                {(pendingUploadFile.size / (1024 * 1024)).toFixed(2)} MB
              </span>
            </div>
          ) : undefined
        }
      />

      <ConfirmModal
        isOpen={isConfirmingWipeAll}
        onClose={() => setIsConfirmingWipeAll(false)}
        onConfirm={onConfirmFactoryReset}
        title="Confirm Factory Reset"
        subtitle="This action cannot be undone"
        variant="danger"
        icon={<AlertTriangle className="w-4 h-4 text-theme-danger" />}
        confirmLabel="Confirm Factory Reset"
        confirmingLabel="Resetting..."
        isConfirming={isWipingAll}
        confirmDisabled={isOperating}
        message="All server SQLite tables, historical matches, predictions, IndexedDB backups, and local browser caches will be permanently erased and reset to factory defaults."
      />
    </div>
  );
};
