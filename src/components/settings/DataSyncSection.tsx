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
  Trash2,
  Upload,
  User as UserIcon,
} from 'lucide-react';
import { SqliteGateState } from '../../core/types.js';
import { ACCOUNT_MANAGEMENT_ENABLED } from '../../core/accessConfig.js';
import { Button, Modal } from '../ui/index.js';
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
  onUploadDbFile: (e: React.ChangeEvent<HTMLInputElement>) => void;
  isTogglingAutoOpt: boolean;
  onToggleAutoOptimize: () => void;
  isOptimizingDb: boolean;
  onOptimizeDatabase: () => void;
  isConfirmingWipeAll: boolean;
  setIsConfirmingWipeAll: (val: boolean) => void;
  isWipingAll: boolean;
  onConfirmFactoryReset: () => void;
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
}) => {
  const [showMirrors, setShowMirrors] = useState(false);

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
            meta={
              <span
                className={`text-xs font-medium ${
                  resetFullSyncData ? 'text-theme-warning' : 'text-theme-dim'
                }`}
              >
                {resetFullSyncData ? 'Reset & sync' : 'Merge & retain'}
              </span>
            }
            description={
              !isLoadDataActive
                ? 'Enable Load Data above before running a sync.'
                : 'Fetches schedules, odds, and results across active leagues.'
            }
            control={
              !isConfirmingReset ? (
                <Button
                  id="full-data-sync-btn"
                  variant={resetFullSyncData ? 'danger' : 'primary'}
                  size="sm"
                  onClick={() => setIsConfirmingReset(true)}
                  disabled={!isLoadDataActive || isOperating}
                >
                  <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                  <span>{resetFullSyncData ? 'Reset & Sync' : 'Full Data Sync'}</span>
                </Button>
              ) : undefined
            }
          >
            <label
              htmlFor="full-sync-reset-data-checkbox"
              className={`flex items-start gap-2.5 text-xs select-none ${
                !isLoadDataActive || isOperating ? 'opacity-50 pointer-events-none' : 'cursor-pointer'
              }`}
            >
              <input
                id="full-sync-reset-data-checkbox"
                type="checkbox"
                checked={resetFullSyncData}
                onChange={(e) => setResetFullSyncData(e.target.checked)}
                disabled={!isLoadDataActive || isOperating}
                className="mt-0.5 h-4 w-4 rounded-sm border-theme accent-[var(--status-warning)] focus-visible:ring-2 focus-visible:ring-theme-accent shrink-0 cursor-pointer"
              />
              <span className="leading-relaxed">
                <span className="font-medium text-theme-main">Reset existing data before sync</span>
                {resetFullSyncData ? (
                  <span className="text-theme-warning ml-1.5 inline-flex items-center gap-1">
                    <AlertTriangle className="w-3 h-3 shrink-0" />
                    Wipes database and local cache first
                  </span>
                ) : (
                  <span className="text-theme-sub ml-1.5">
                    — Merges new records with existing history.
                  </span>
                )}
              </span>
            </label>

            {isConfirmingReset && (
              <div className="mt-3 pt-3 border-t border-theme-subdued flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <p className="text-xs font-medium text-theme-main flex items-center gap-1.5">
                  {resetFullSyncData ? (
                    <AlertTriangle className="w-3.5 h-3.5 text-theme-warning shrink-0" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5 text-theme-primary shrink-0" />
                  )}
                  <span>
                    {resetFullSyncData
                      ? 'Confirm resetting existing data and running a full sync?'
                      : 'Start a full data sync now?'}
                  </span>
                </p>
                <div className="flex items-center gap-2 shrink-0">
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => setIsConfirmingReset(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    variant={resetFullSyncData ? 'danger' : 'primary'}
                    size="xs"
                    onClick={onExecuteResetAndSync}
                    disabled={isOperating}
                  >
                    {resetFullSyncData ? 'Reset & Start Sync' : 'Confirm Sync'}
                  </Button>
                </div>
              </div>
            )}
          </SettingsRow>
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
                onChange={onUploadDbFile}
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

      <Modal
        isOpen={isConfirmingWipeAll}
        onClose={() => {
          if (!isWipingAll) setIsConfirmingWipeAll(false);
        }}
        title="Confirm Factory Reset"
        subtitle="This action cannot be undone"
        icon={<AlertTriangle className="w-4 h-4 text-theme-danger" />}
        maxWidth="max-w-md"
        mobileSheet
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setIsConfirmingWipeAll(false)}
              disabled={isWipingAll}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={onConfirmFactoryReset}
              disabled={isOperating || isWipingAll}
            >
              <Trash2 className="w-3.5 h-3.5 shrink-0" />
              <span>{isWipingAll ? 'Resetting...' : 'Confirm Factory Reset'}</span>
            </Button>
          </div>
        }
      >
        <p className="text-sm text-theme-sub leading-relaxed">
          All server SQLite tables, historical matches, predictions, IndexedDB backups, and local
          browser caches will be permanently erased and reset to factory defaults.
        </p>
      </Modal>
    </div>
  );
};
