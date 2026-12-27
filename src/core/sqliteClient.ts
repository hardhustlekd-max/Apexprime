import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import zlib from 'zlib';
import { loggerService } from '../services/loggerService.js';
import { DEFAULT_ENGINE_SETTINGS } from './types.js';
import { PERSISTENT_DATA_DIR, getPersistentVolumeUsage, ensurePersistentDataDir, seedPersistentVolumeIfNeeded } from './dataDir.js';
import { runtimeConstraints } from './runtimeProfile.js';
import {
  disableScrapingManually,
  enableScrapingManually,
  getScrapingGateState,
  isScrapingEnabled,
  setScrapingGateEnabled,
  type ScrapingGateState,
} from './scrapingGate.js';

export type DbMutationDomain =
  | 'all'
  | 'upcoming'
  | 'predictions'
  | 'odds'
  | 'history'
  | 'standings'
  | 'live'
  | 'measurements'
  | 'metadata'
  | 'bets';

const dbMutationListeners: Array<(domain: DbMutationDomain) => void> = [];

export function registerDbMutationListener(listener: (domain: DbMutationDomain) => void): void {
  if (!dbMutationListeners.includes(listener)) {
    dbMutationListeners.push(listener);
  }
}

export function notifyDbMutation(domain: DbMutationDomain = 'all'): void {
  for (const listener of dbMutationListeners) {
    try {
      listener(domain);
    } catch {}
  }
}

export const DATA_DIR = PERSISTENT_DATA_DIR;
export const DB_PATH = path.join(DATA_DIR, 'football_engine.db');
const GATE_STATE_PATH = path.join(DATA_DIR, '.load_data_gate.json');
const LOGGING_GATE_PATH = path.join(DATA_DIR, '.logging_gate.json');

export function persistLoggingGateFile(disableAutoLogging: boolean): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(
      LOGGING_GATE_PATH,
      JSON.stringify({ disableAutoLogging, updatedAt: new Date().toISOString() }),
      'utf-8'
    );
  } catch (err: any) {
    console.warn('[SQLite] Failed to persist Logging gate state:', err?.message || err);
  }
}

export function readPersistedLoggingGate(): { disableAutoLogging: boolean } {
  try {
    if (
      process.env.DISABLE_AUTO_LOGGING === 'true' ||
      process.env.DISABLE_AUTO_LOGGING === '1' ||
      (Array.isArray(process.argv) && process.argv.includes('--disable-auto-logging'))
    ) {
      return { disableAutoLogging: true };
    }
    if (!fs.existsSync(LOGGING_GATE_PATH)) {
      return { disableAutoLogging: false };
    }
    const raw = fs.readFileSync(LOGGING_GATE_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    return {
      disableAutoLogging: Boolean(parsed?.disableAutoLogging),
    };
  } catch {
    return { disableAutoLogging: false };
  }
}

export function restoreLoggingGateIfPersisted(): boolean {
  const gate = readPersistedLoggingGate();
  if (gate.disableAutoLogging) {
    loggerService.setAutoLoggingDisabled(true, { silent: true });
    return true;
  }
  return false;
}

function persistLoadDataGateFile(enabled: boolean, scrapingEnabled: boolean): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(
      GATE_STATE_PATH,
      JSON.stringify({ enabled, scrapingEnabled, updatedAt: new Date().toISOString() }),
      'utf-8'
    );
  } catch (err: any) {
    console.warn('[SQLite] Failed to persist Load Data gate state:', err?.message || err);
  }
}

function readPersistedLoadDataGateFile(): { enabled: boolean; scrapingEnabled: boolean } | null {
  try {
    if (!fs.existsSync(GATE_STATE_PATH)) return null;
    const raw = fs.readFileSync(GATE_STATE_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    return {
      enabled: Boolean(parsed?.enabled),
      scrapingEnabled: parsed?.scrapingEnabled !== undefined ? Boolean(parsed.scrapingEnabled) : Boolean(parsed?.enabled),
    };
  } catch {
    return null;
  }
}

export class SqliteBlockedError extends Error {
  public readonly sqliteBlocked = true;
  constructor(message = 'SQLite database initialization is blocked until switched on manually.') {
    super(message);
    this.name = 'SqliteBlockedError';
  }
}

export function isSqliteBlockedError(err: any): boolean {
  return Boolean(err?.sqliteBlocked || err?.name === 'SqliteBlockedError');
}

export interface SqliteGateState {
  enabled: boolean;
  initialized: boolean;
  dbExists: boolean;
  dbPath: string;
  isDevPreview: boolean;
  blockedReason: 'NOT_STARTED_MANUALLY' | 'MISSING_DB_ON_PREVIEW' | null;
}

let rawDbInstance: Database.Database | null = null;
let isRecoveringDb = false;
let isShuttingDownSqlite = false;
let sqliteManualEnabled = false;
let isSchemaInitialized = false;
let isInitializingSchema = false;

export function isSqliteDbFilePresent(): boolean {
  return fs.existsSync(DB_PATH);
}

export function isSqliteEnabled(): boolean {
  return sqliteManualEnabled && !isShuttingDownSqlite;
}

export function getSqliteGateState(): SqliteGateState {
  const dbExists = fs.existsSync(DB_PATH);
  const isDevPreview = process.env.NODE_ENV !== 'production';
  let blockedReason: SqliteGateState['blockedReason'] = null;
  if (!sqliteManualEnabled) {
    blockedReason = !dbExists ? 'MISSING_DB_ON_PREVIEW' : 'NOT_STARTED_MANUALLY';
  }
  return {
    enabled: sqliteManualEnabled,
    initialized: Boolean(sqliteManualEnabled && rawDbInstance && isSchemaInitialized),
    dbExists,
    dbPath: DB_PATH,
    isDevPreview,
    blockedReason,
  };
}

export function isLoadDataEnabled(): boolean {
  return sqliteManualEnabled && isScrapingEnabled();
}

export interface LoadDataGateState {
  enabled: boolean;
  sqliteGate: SqliteGateState;
  scrapingGate: ScrapingGateState;
}

export function getLoadDataGateState(): LoadDataGateState {
  const sqliteGate = getSqliteGateState();
  const scrapingGate = getScrapingGateState();
  return {
    enabled: sqliteGate.enabled && scrapingGate.enabled,
    sqliteGate,
    scrapingGate,
  };
}

export function enableSqliteManually(options?: { persist?: boolean }): SqliteGateState {
  sqliteManualEnabled = true;
  enableScrapingManually();
  initSqliteSchema();
  if (options?.persist !== false) {
    try {
      rawDbInstance?.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('scraping_gate_enabled', 'true')").run();
    } catch {}
    persistLoadDataGateFile(true, true);
  }
  notifyDbMutation();
  return getSqliteGateState();
}

export function disableSqliteManually(options?: { persist?: boolean }): SqliteGateState {
  if (options?.persist !== false) {
    try {
      rawDbInstance?.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('scraping_gate_enabled', 'false')").run();
    } catch {}
    persistLoadDataGateFile(false, false);
  }
  sqliteManualEnabled = false;
  disableScrapingManually();
  notifySqliteCloseHooks();
  closeSqliteDb();
  isSchemaInitialized = false;
  notifyDbMutation();
  return getSqliteGateState();
}

export function enableLoadDataManually(): LoadDataGateState {
  enableSqliteManually({ persist: true });
  return getLoadDataGateState();
}

export function disableLoadDataManually(): LoadDataGateState {
  disableSqliteManually({ persist: true });
  return getLoadDataGateState();
}

export function restoreLoadDataGateIfPersisted(options?: {
  deferSchemaInit?: boolean;
}): LoadDataGateState {
  const persisted = readPersistedLoadDataGateFile();
  const envAutoLoad = process.env.AUTO_ENABLE_LOAD_DATA;
  const envAutoScrape = process.env.AUTO_ENABLE_SCRAPING;
  const defaultEnable = envAutoLoad !== '0' && envAutoLoad !== 'false';
  const defaultScrape = envAutoScrape !== '0' && envAutoScrape !== 'false';
  const shouldEnable = persisted ? Boolean(persisted.enabled) : defaultEnable;
  if (shouldEnable) {
    sqliteManualEnabled = true;
    setScrapingGateEnabled(persisted ? persisted.scrapingEnabled !== false : defaultScrape);
    if (!persisted) {
      persistLoadDataGateFile(true, defaultScrape);
    }
    if (!options?.deferSchemaInit) {
      initSqliteSchema();
      notifyDbMutation();
    }
  } else {
    sqliteManualEnabled = false;
    setScrapingGateEnabled(false);
  }
  return getLoadDataGateState();
}

function assertSqliteAllowed(): void {
  if (isShuttingDownSqlite) {
    throw new SqliteBlockedError('SQLite database is closing for server shutdown.');
  }
  if (!sqliteManualEnabled) {
    const reason = !fs.existsSync(DB_PATH)
      ? 'Load Data is off and no local SQLite database exists on preview until switched on manually.'
      : 'Load Data (SQLite & Scraping) is off on app startup until switched on manually.';
    throw new SqliteBlockedError(reason);
  }
}

const RECOVERY_TABLES = [
  'app_settings',
  'historical_matches',
  'upcoming_fixtures',
  'predictions',
  'prediction_measurements_cache',
  'match_odds_cache',
  'raw_feed_data',
  'flashscore_scraped_matches',
  'league_standings',
  'league_volatility',
  'league_rules',
  'model_backtests',
  'bets',
  'featured_tip_legs',
  'featured_accumulators',
  'league_performance_rankings',
  'melbet_value_edge_recommendations',
  'league_registry',
  'hydration_queue',
  'sync_jobs',
];

function applySafeDbPragmas(db: Database.Database): void {
  db.pragma('busy_timeout = 20000');
  db.pragma('journal_mode = WAL');
  // NORMAL is crash-safe in WAL mode and avoids per-commit fsync stalls on large syncs/predictions
  db.pragma('synchronous = NORMAL');
  db.pragma('wal_autocheckpoint = 1000');
  db.pragma(`temp_store = ${runtimeConstraints.sqliteTempStore}`);
  db.pragma(`cache_size = -${runtimeConstraints.sqlitePageCacheKB}`);
  db.pragma(`mmap_size = ${runtimeConstraints.sqliteMmapBytes}`);
  db.pragma(`journal_size_limit = ${runtimeConstraints.isLowMemoryMode ? 16777216 : 67108864}`);
  db.pragma('foreign_keys = ON');
}

function createRawDbInstance(): Database.Database {
  assertSqliteAllowed();
  ensurePersistentDataDir();
  seedPersistentVolumeIfNeeded(DATA_DIR);

  const db = new Database(DB_PATH, { timeout: 20000 });
  applySafeDbPragmas(db);
  return db;
}

/**
 * Safely checkpoints SQLite WAL changes to disk without blocking readers
 */
export function checkpointSqliteWal(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'PASSIVE'): void {
  if (!rawDbInstance) return;
  try {
    rawDbInstance.pragma(`wal_checkpoint(${mode})`);
  } catch (err: any) {
    console.warn(`[SQLite] WAL checkpoint (${mode}) notice:`, err?.message);
  }
}

function cleanupOldCorruptBackups(): void {
  try {
    const files = fs.readdirSync(DATA_DIR);
    const corruptMainDbs = files
      .filter((f) => /^football_engine\.db\.corrupt\.\d+$/.test(f))
      .sort()
      .reverse();
    const vol = getPersistentVolumeUsage();
    const isConstrained = vol.nearLimit || runtimeConstraints.isLowMemoryMode;
    const maxAgeMs = isConstrained ? 60 * 60 * 1000 : 12 * 60 * 60 * 1000;
    const now = Date.now();
    // Prune large backup copies aggressively once the active DB is healthy
    const keepCount = isConstrained ? 0 : 1;
    const keepSet = new Set(corruptMainDbs.slice(0, keepCount));
    for (const f of files) {
      const isBackupArtifact = f.includes('.corrupt.') || f.includes('.pre_restore.') || f.includes('.repaired.');
      const isStaleTransferTemp = f.startsWith('.browser_export_') || f.startsWith('.browser_restore_');
      if (isBackupArtifact || isStaleTransferTemp) {
        const fullPath = path.join(DATA_DIR, f);
        try {
          const st = fs.statSync(fullPath);
          const staleTemp = isStaleTransferTemp && now - st.mtimeMs > 30 * 60 * 1000;
          if (staleTemp || (isBackupArtifact && (!keepSet.has(f) || now - st.mtimeMs > maxAgeMs || isConstrained))) {
            fs.unlinkSync(fullPath);
          }
        } catch {}
      }
    }
  } catch {}
}

const AUTO_OPTIMIZE_SETTING_KEY = 'db_auto_optimize_enabled';
const LAST_MAINTENANCE_SETTING_KEY = 'db_last_maintenance';

export interface DbMaintenanceSnapshot {
  ranAt: string;
  mode: 'non_destructive' | 'prune_caches';
  sizeBeforeMB: number;
  sizeAfterMB: number;
  walBeforeMB: number;
  walAfterMB: number;
  reclaimedMB: number;
  vacuumed: boolean;
  analyzed: boolean;
  rowsDeleted: number;
  prunedRawFeeds: number;
  prunedOddsCache: number;
  prunedMeasurements: number;
  durationMs: number;
}

export function getAutoOptimizeDbEnabled(): boolean {
  if (!sqliteManualEnabled || !rawDbInstance) return true;
  try {
    const row = rawDbInstance
      .prepare('SELECT value FROM app_settings WHERE key = ? LIMIT 1')
      .get(AUTO_OPTIMIZE_SETTING_KEY) as { value?: string } | undefined;
    if (!row || typeof row.value !== 'string') return true;
    return row.value !== '0' && row.value.toLowerCase() !== 'false';
  } catch {
    return true;
  }
}

export function setAutoOptimizeDbEnabled(enabled: boolean): boolean {
  if (!sqliteManualEnabled || !rawDbInstance) return Boolean(enabled);
  try {
    rawDbInstance
      .prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)')
      .run(AUTO_OPTIMIZE_SETTING_KEY, enabled ? '1' : '0');
  } catch {}
  return Boolean(enabled);
}

function getLastMaintenanceSnapshot(): DbMaintenanceSnapshot | null {
  if (!sqliteManualEnabled || !rawDbInstance) return null;
  try {
    const row = rawDbInstance
      .prepare('SELECT value FROM app_settings WHERE key = ? LIMIT 1')
      .get(LAST_MAINTENANCE_SETTING_KEY) as { value?: string } | undefined;
    if (!row?.value) return null;
    return JSON.parse(row.value) as DbMaintenanceSnapshot;
  } catch {
    return null;
  }
}

function measureDbAndWalBytes(): { dbBytes: number; walBytes: number } {
  let dbBytes = 0;
  let walBytes = 0;
  try {
    if (fs.existsSync(DB_PATH)) dbBytes = fs.statSync(DB_PATH).size;
    const walPath = `${DB_PATH}-wal`;
    if (fs.existsSync(walPath)) walBytes = fs.statSync(walPath).size;
  } catch {}
  return { dbBytes, walBytes };
}

/**
 * Ensures all non-destructive performance, composite, expression, and partial indexes exist.
 * Safe and idempotent on any database size.
 */
export function ensurePerformanceIndexes(dbInstance?: Database.Database): void {
  const target = dbInstance || rawDbInstance;
  if (!target) return;
  const statements = [
    // historical_matches: fast exact case-insensitive team + date lookups
    'CREATE INDEX IF NOT EXISTS idx_hist_date_desc ON historical_matches(match_date DESC)',
    'CREATE INDEX IF NOT EXISTS idx_hist_home_lower ON historical_matches(LOWER(home_team))',
    'CREATE INDEX IF NOT EXISTS idx_hist_away_lower ON historical_matches(LOWER(away_team))',
    'CREATE INDEX IF NOT EXISTS idx_hist_home_lower_date ON historical_matches(LOWER(home_team), match_date DESC)',
    'CREATE INDEX IF NOT EXISTS idx_hist_away_lower_date ON historical_matches(LOWER(away_team), match_date DESC)',

    // upcoming_fixtures: active/odds partial indexes & case-insensitive team lookups
    'CREATE INDEX IF NOT EXISTS idx_upcoming_date_ko ON upcoming_fixtures(match_date, kick_off_time)',
    'CREATE INDEX IF NOT EXISTS idx_upcoming_home_lower ON upcoming_fixtures(LOWER(home_team))',
    'CREATE INDEX IF NOT EXISTS idx_upcoming_away_lower ON upcoming_fixtures(LOWER(away_team))',
    "CREATE INDEX IF NOT EXISTS idx_upcoming_active_date ON upcoming_fixtures(match_date, kick_off_time) WHERE UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('FINISHED', 'FT', 'AET', 'AP', 'CANCELLED', 'CANCELED', 'POSTPONED', 'ABANDONED', 'SUSPENDED')",
    'CREATE INDEX IF NOT EXISTS idx_upcoming_has_odds ON upcoming_fixtures(id, match_date) WHERE market_odds_json IS NOT NULL',

    // predictions: covering summary indexes for History tab, league filters, and team lookups
    'CREATE INDEX IF NOT EXISTS idx_predictions_state_lower_date_desc ON predictions(LOWER(match_state), match_date DESC, kick_off_time DESC)',
    'CREATE INDEX IF NOT EXISTS idx_predictions_league_upper ON predictions(UPPER(league))',
    'CREATE INDEX IF NOT EXISTS idx_predictions_home_lower ON predictions(LOWER(home_team))',
    'CREATE INDEX IF NOT EXISTS idx_predictions_away_lower ON predictions(LOWER(away_team))',
    'CREATE INDEX IF NOT EXISTS idx_predictions_status_upper_date ON predictions(UPPER(status), match_date DESC)',

    // flashscore_scraped_matches: status + date + case-insensitive team lookups
    'CREATE INDEX IF NOT EXISTS idx_scraped_status_upper_date ON flashscore_scraped_matches(UPPER(status), match_date DESC)',
    'CREATE INDEX IF NOT EXISTS idx_scraped_date_prefix ON flashscore_scraped_matches(SUBSTR(match_date, 1, 10))',
    'CREATE INDEX IF NOT EXISTS idx_scraped_home_lower_date ON flashscore_scraped_matches(LOWER(home_name), match_date DESC)',
    'CREATE INDEX IF NOT EXISTS idx_scraped_away_lower_date ON flashscore_scraped_matches(LOWER(away_name), match_date DESC)',

    // cache & archive timestamp indexes (non-destructive fast window reads)
    'CREATE INDEX IF NOT EXISTS idx_match_odds_fetched_at ON match_odds_cache(fetched_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_pred_meas_calculated_at ON prediction_measurements_cache(calculated_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_raw_feed_scraped_at ON raw_feed_data(scraped_at DESC)',
  ];
  for (const sql of statements) {
    try {
      target.exec(sql);
    } catch {}
  }
}

/**
 * Optimizes SQLite storage, indexes, query planner statistics, and WAL files.
 * Defaults to 100% NON-DESTRUCTIVE mode (`preserveAllData: true`): zero rows are deleted
 * from any table so all historical records remain preserved forever.
 */
export function runSqliteStorageMaintenance(options?: {
  vacuumIfTight?: boolean;
  forceVacuum?: boolean;
  preserveAllData?: boolean;
  quiet?: boolean;
  skipAnalyze?: boolean;
  minWalBytesForCheckpoint?: number;
}): {
  prunedRawFeeds: number;
  prunedOddsCache: number;
  prunedMeasurements: number;
  rowsDeleted: number;
  vacuumed: boolean;
  analyzed: boolean;
  reclaimedMB: number;
  sizeBeforeMB: number;
  sizeAfterMB: number;
  walBeforeMB: number;
  walAfterMB: number;
  mode: 'non_destructive' | 'prune_caches';
  durationMs: number;
  volumeUsage: ReturnType<typeof getPersistentVolumeUsage>;
} {
  const startMs = Date.now();
  const preserveAllData = options?.preserveAllData !== false;
  cleanupOldCorruptBackups();

  let prunedRawFeeds = 0;
  let prunedOddsCache = 0;
  let prunedMeasurements = 0;
  let vacuumed = false;
  let analyzed = false;
  const before = measureDbAndWalBytes();
  const minWalBytes = typeof options?.minWalBytesForCheckpoint === 'number' ? options.minWalBytesForCheckpoint : 0;

  if (sqliteManualEnabled && rawDbInstance) {
    if (!preserveAllData) {
      try {
        const r1 = rawDbInstance
          .prepare("DELETE FROM raw_feed_data WHERE scraped_at < datetime('now', '-14 days')")
          .run();
        prunedRawFeeds = Number(r1.changes || 0);
      } catch {}

      try {
        const r2 = rawDbInstance
          .prepare(
            `DELETE FROM match_odds_cache
             WHERE fetched_at < datetime('now', '-7 days')
               AND fixture_id NOT IN (
                 SELECT id FROM upcoming_fixtures WHERE UPPER(status) NOT IN ('FINISHED', 'CANCELLED', 'POSTPONED')
               )
               AND ('fs_' || fixture_id) NOT IN (
                 SELECT id FROM upcoming_fixtures WHERE UPPER(status) NOT IN ('FINISHED', 'CANCELLED', 'POSTPONED')
               )`
          )
          .run();
        prunedOddsCache = Number(r2.changes || 0);
      } catch {}

      try {
        const r3 = rawDbInstance
          .prepare(
            `DELETE FROM prediction_measurements_cache
             WHERE calculated_at < datetime('now', '-21 days')
               AND fixture_id NOT IN (
                 SELECT id FROM upcoming_fixtures WHERE UPPER(status) NOT IN ('FINISHED', 'CANCELLED', 'POSTPONED')
               )
               AND ('fs_' || fixture_id) NOT IN (
                 SELECT id FROM upcoming_fixtures WHERE UPPER(status) NOT IN ('FINISHED', 'CANCELLED', 'POSTPONED')
               )`
          )
          .run();
        prunedMeasurements = Number(r3.changes || 0);
      } catch {}
    }

    if (!options?.skipAnalyze) {
      try {
        ensurePerformanceIndexes(rawDbInstance);
        rawDbInstance.exec('ANALYZE;');
        rawDbInstance.pragma('optimize');
        analyzed = true;
      } catch {}
    }

    if (before.walBytes >= minWalBytes) {
      try {
        rawDbInstance.pragma('wal_checkpoint(TRUNCATE)');
      } catch {}
    }

    if (options?.forceVacuum || options?.vacuumIfTight) {
      try {
        const freePages = Number(rawDbInstance.pragma('freelist_count', { simple: true }) || 0);
        const pageSize = Number(rawDbInstance.pragma('page_size', { simple: true }) || 4096);
        const reclaimableMB = (freePages * pageSize) / (1024 * 1024);
        const volBefore = getPersistentVolumeUsage({ forceFresh: true });
        const shouldVacuum =
          Boolean(options?.forceVacuum) ||
          (Boolean(options?.vacuumIfTight) && (reclaimableMB >= 8 || volBefore.nearLimit || volBefore.totalMB >= 320) && reclaimableMB >= 2);
        if (shouldVacuum) {
          rawDbInstance.exec('VACUUM;');
          rawDbInstance.pragma('wal_checkpoint(TRUNCATE)');
          vacuumed = true;
        }
      } catch (vacErr: any) {
        console.warn('[SQLite] Storage maintenance vacuum notice:', vacErr?.message);
      }
    }
  }

  // Keep optional debug log bounded on ephemeral/volume storage
  try {
    const dbgPath = path.join(process.cwd(), 'sqlite_debug.log');
    if (fs.existsSync(dbgPath) && fs.statSync(dbgPath).size > 512 * 1024) {
      fs.writeFileSync(dbgPath, '', 'utf-8');
    }
  } catch {}

  const after = measureDbAndWalBytes();
  const sizeBeforeMB = Number(((before.dbBytes + before.walBytes) / (1024 * 1024)).toFixed(2));
  const sizeAfterMB = Number(((after.dbBytes + after.walBytes) / (1024 * 1024)).toFixed(2));
  const walBeforeMB = Number((before.walBytes / (1024 * 1024)).toFixed(2));
  const walAfterMB = Number((after.walBytes / (1024 * 1024)).toFixed(2));
  const reclaimedMB = Number(Math.max(0, sizeBeforeMB - sizeAfterMB).toFixed(2));
  const rowsDeleted = prunedRawFeeds + prunedOddsCache + prunedMeasurements;
  const durationMs = Math.max(0, Date.now() - startMs);
  const mode: 'non_destructive' | 'prune_caches' = preserveAllData ? 'non_destructive' : 'prune_caches';

  if (sqliteManualEnabled && rawDbInstance && (analyzed || vacuumed || rowsDeleted > 0 || before.walBytes >= Math.max(1024 * 1024, minWalBytes))) {
    const snapshot: DbMaintenanceSnapshot = {
      ranAt: new Date().toISOString(),
      mode,
      sizeBeforeMB,
      sizeAfterMB,
      walBeforeMB,
      walAfterMB,
      reclaimedMB,
      vacuumed,
      analyzed,
      rowsDeleted,
      prunedRawFeeds,
      prunedOddsCache,
      prunedMeasurements,
      durationMs,
    };
    try {
      rawDbInstance
        .prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)')
        .run(LAST_MAINTENANCE_SETTING_KEY, JSON.stringify(snapshot));
    } catch {}
  }

  if (!options?.quiet && (analyzed || vacuumed || rowsDeleted > 0 || reclaimedMB > 0)) {
    loggerService.addLog({
      level: 'INFO',
      category: 'DATABASE',
      source: 'StorageMaintenance',
      message: preserveAllData
        ? `SQLite optimized (0 records deleted): ${sizeBeforeMB}MB -> ${sizeAfterMB}MB, WAL ${walAfterMB}MB${vacuumed ? ' + vacuumed' : ''} (${durationMs}ms)`
        : `SQLite storage tidy: pruned ${rowsDeleted} transient rows${vacuumed ? ' + compacted DB' : ''} (${sizeBeforeMB}MB -> ${sizeAfterMB}MB)`,
    });
  }

  return {
    prunedRawFeeds,
    prunedOddsCache,
    prunedMeasurements,
    rowsDeleted,
    vacuumed,
    analyzed,
    reclaimedMB,
    sizeBeforeMB,
    sizeAfterMB,
    walBeforeMB,
    walAfterMB,
    mode,
    durationMs,
    volumeUsage: getPersistentVolumeUsage({ forceFresh: Boolean(vacuumed || rowsDeleted > 0) }),
  };
}

function clearResolvedDebugLog(): void {
  try {
    const dbgPath = path.join(process.cwd(), 'sqlite_debug.log');
    if (fs.existsSync(dbgPath)) {
      fs.writeFileSync(dbgPath, '', 'utf-8');
    }
  } catch {}
}

function isIndexOnlyIntegrityFailure(lines: string[]): boolean {
  const nonEmpty = lines.map((l) => String(l || '').trim()).filter(Boolean);
  if (nonEmpty.length === 0) return false;
  return nonEmpty.every((line) => {
    const lower = line.toLowerCase();
    return (
      lower.startsWith('*** in database') ||
      lower.includes('wrong # of entries in index') ||
      lower.includes('missing from index') ||
      lower.includes('rowid') && lower.includes('out of order') === false && lower.includes('index')
    );
  });
}

/**
 * Attempts lossless recovery of all readable tables from a corrupted SQLite DB into a brand new clean B-tree file.
 * Falls back to empty DB reset only if the file is completely unreadable.
 */
export function recoverCorruptedSqliteDb(): Database.Database {
  assertSqliteAllowed();
  if (isRecoveringDb && rawDbInstance) {
    return rawDbInstance;
  }

  isRecoveringDb = true;
  const repairedPath = `${DB_PATH}.repaired.${Date.now()}`;
  let recoveredRowsTotal = 0;

  try {
    console.log('[SQLite] Initiating automatic lossless B-tree database recovery...');

    // Ensure any mid-flight transaction on rawDbInstance is rolled back before salvaging
    if (rawDbInstance) {
      if (rawDbInstance.inTransaction) {
        try {
          rawDbInstance.exec('ROLLBACK');
        } catch {}
      }
      try {
        rawDbInstance.pragma('wal_checkpoint(TRUNCATE)');
      } catch {}
    }

    // 1. Ensure we have a readable source handle
    let sourceDb = rawDbInstance;
    let openedTempSource = false;
    if (!sourceDb) {
      try {
        sourceDb = new Database(DB_PATH, { readonly: true, timeout: 5000 });
        openedTempSource = true;
      } catch {
        sourceDb = null;
      }
    }

    // 2. Create fresh clean target database with full schema
    const targetDb = new Database(repairedPath, { timeout: 10000 });
    targetDb.pragma('journal_mode = DELETE');
    targetDb.pragma('synchronous = FULL');
    targetDb.pragma('mmap_size = 0');
    initSqliteSchemaInternal(targetDb);

    if (sourceDb) {
      for (const table of RECOVERY_TABLES) {
        let rows: any[] = [];
        try {
          rows = sourceDb.prepare(`SELECT * FROM ${table}`).all() as any[];
        } catch {
          // Fallback: scan rowids individually to salvage intact rows around corrupt B-tree leaves
          try {
            const idRows = sourceDb.prepare(`SELECT rowid FROM ${table}`).all() as Array<{ rowid: number }>;
            const singleStmt = sourceDb.prepare(`SELECT * FROM ${table} WHERE rowid = ?`);
            for (const { rowid } of idRows) {
              try {
                const row = singleStmt.get(rowid);
                if (row) rows.push(row);
              } catch {}
            }
          } catch {}
        }

        if (rows.length > 0) {
          try {
            const targetColsInfo = targetDb.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
            const targetColSet = new Set(targetColsInfo.map((c) => c.name));
            const cols = Object.keys(rows[0]).filter((c) => targetColSet.has(c));
            if (cols.length === 0) continue;
            const placeholders = cols.map(() => '?').join(', ');
            const insertStmt = targetDb.prepare(
              `INSERT OR REPLACE INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`
            );
            const insertBatch = targetDb.transaction((batch: any[]) => {
              for (const row of batch) {
                try {
                  insertStmt.run(...cols.map((c) => row[c]));
                  recoveredRowsTotal++;
                } catch {}
              }
            });
            insertBatch(rows);
          } catch (tableErr: any) {
            console.log(`[SQLite] Partial table recovery notice for ${table}:`, tableErr?.message);
          }
        }
      }
    }

    if (openedTempSource && sourceDb) {
      try {
        sourceDb.close();
      } catch {}
    }

    // Verify recovered DB integrity before swapping
    const check = targetDb.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
    const isOk = check.length === 1 && check[0]?.integrity_check === 'ok';
    try {
      targetDb.close();
    } catch {}

    if (!isOk) {
      try {
        if (fs.existsSync(repairedPath)) fs.unlinkSync(repairedPath);
      } catch {}
      throw new Error('Recovered DB failed integrity verification');
    }

    // Close active handle and move corrupted files aside
    if (rawDbInstance) {
      try {
        rawDbInstance.close();
      } catch {}
      rawDbInstance = null;
    }

    const suffix = `.corrupt.${Date.now()}`;
    if (fs.existsSync(DB_PATH)) fs.renameSync(DB_PATH, `${DB_PATH}${suffix}`);
    if (fs.existsSync(`${DB_PATH}-wal`)) fs.renameSync(`${DB_PATH}-wal`, `${DB_PATH}-wal${suffix}`);
    if (fs.existsSync(`${DB_PATH}-shm`)) fs.renameSync(`${DB_PATH}-shm`, `${DB_PATH}-shm${suffix}`);
    if (fs.existsSync(`${DB_PATH}-journal`)) fs.renameSync(`${DB_PATH}-journal`, `${DB_PATH}-journal${suffix}`);

    fs.renameSync(repairedPath, DB_PATH);
    cleanupOldCorruptBackups();
    clearResolvedDebugLog();

    rawDbInstance = createRawDbInstance();
    initSqliteSchemaInternal(rawDbInstance);
    console.log(`[SQLite] Automatic database recovery succeeded (${recoveredRowsTotal} rows preserved, PRAGMA integrity_check = ok).`);
    loggerService.addLog({
      level: 'SUCCESS',
      category: 'DATABASE',
      source: 'SQLiteClient',
      message: `Automatic database recovery succeeded (${recoveredRowsTotal} rows preserved, integrity_check = ok)`,
      details: { recoveredRowsTotal },
    });
    return rawDbInstance;
  } catch (recoverErr: any) {
    console.warn('[SQLite] Lossless recovery fallback triggered reset:', recoverErr?.message);
    try {
      if (fs.existsSync(repairedPath)) fs.unlinkSync(repairedPath);
    } catch {}
    return resetCorruptedSqliteDb();
  } finally {
    isRecoveringDb = false;
  }
}

/**
 * Safely backs up and resets a confirmed corrupted SQLite database on disk
 */
export function resetCorruptedSqliteDb(): Database.Database {
  assertSqliteAllowed();
  console.log('[SQLite] Resetting unrecoverable database file to fresh schema...');
  if (rawDbInstance) {
    try {
      rawDbInstance.pragma('wal_checkpoint(TRUNCATE)');
    } catch {}
    try {
      rawDbInstance.close();
    } catch {}
    rawDbInstance = null;
  }

  const suffix = `.corrupt.${Date.now()}`;
  try {
    if (fs.existsSync(DB_PATH)) fs.renameSync(DB_PATH, `${DB_PATH}${suffix}`);
    if (fs.existsSync(`${DB_PATH}-wal`)) fs.renameSync(`${DB_PATH}-wal`, `${DB_PATH}-wal${suffix}`);
    if (fs.existsSync(`${DB_PATH}-shm`)) fs.renameSync(`${DB_PATH}-shm`, `${DB_PATH}-shm${suffix}`);
    if (fs.existsSync(`${DB_PATH}-journal`)) fs.renameSync(`${DB_PATH}-journal`, `${DB_PATH}-journal${suffix}`);
    cleanupOldCorruptBackups();
    clearResolvedDebugLog();
  } catch (err: any) {
    console.warn('[SQLite] Notice backing up corrupted database files:', err?.message);
  }

  rawDbInstance = createRawDbInstance();
  initSqliteSchemaInternal(rawDbInstance);
  console.log('[SQLite] Fresh database created and schema initialized successfully.');
  loggerService.addLog({
    level: 'INFO',
    category: 'DATABASE',
    source: 'SQLiteClient',
    message: 'Reset malformed SQLite file and initialized fresh clean schema',
  });
  return rawDbInstance;
}

/**
 * Verifies SQLite B-Tree integrity on disk and attempts in-place REINDEX for index-only mismatches.
 * Returns false only when full lossless B-tree rebuild is needed (without emitting noisy console errors/stacks).
 */
export function checkAndRepairSqliteIntegrity(dbInstance?: Database.Database): boolean {
  try {
    const db = dbInstance || getSqliteDb();
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {}

    const rows = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
    const lines = rows.map((r) => String(r.integrity_check || ''));
    const isOk = lines.length === 1 && lines[0] === 'ok';
    if (isOk) {
      return true;
    }

    // Attempt fast in-place REINDEX when only secondary index entries drifted
    if (isIndexOnlyIntegrityFailure(lines)) {
      try {
        db.exec('REINDEX;');
        db.pragma('wal_checkpoint(TRUNCATE)');
        const recheck = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
        if (recheck.length === 1 && String(recheck[0]?.integrity_check || '') === 'ok') {
          console.log('[SQLite] Rebuilt secondary indexes in-place (PRAGMA integrity_check = ok).');
          loggerService.addLog({
            level: 'SUCCESS',
            category: 'DATABASE',
            source: 'SQLiteClient',
            message: 'Rebuilt SQLite secondary indexes cleanly on startup (integrity_check = ok)',
          });
          clearResolvedDebugLog();
          return true;
        }
      } catch {}
    }

    const resultStr = lines.join('; ');
    console.log('[SQLite] Integrity check detected page mismatch; initiating automatic lossless recovery...');
    loggerService.addLog({
      level: 'INFO',
      category: 'DATABASE',
      source: 'SQLiteClient',
      message: `SQLite startup check initiated lossless recovery: ${resultStr.slice(0, 180)}`,
    });
    return false;
  } catch (err: any) {
    console.log(`[SQLite] Startup integrity check triggered automatic lossless recovery (${err?.message || 'malformed page'}).`);
    loggerService.addLog({
      level: 'INFO',
      category: 'DATABASE',
      source: 'SQLiteClient',
      message: `SQLite startup check initiated automatic recovery (${err?.message || 'malformed page'})`,
    });
    return false;
  }
}

function isFatalSqliteCorruptionError(err: any): boolean {
  const code = String(err?.code || '').toUpperCase();
  if (code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB') {
    return true;
  }
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes('database disk image is malformed') || msg.includes('file is not a database');
}

/**
 * Returns the current active raw SQLite database instance
 */
export function getSqliteDb(): Database.Database {
  assertSqliteAllowed();
  if (!rawDbInstance) {
    try {
      rawDbInstance = createRawDbInstance();
    } catch (err: any) {
      if (isFatalSqliteCorruptionError(err)) {
        return recoverCorruptedSqliteDb();
      }
      throw err;
    }
  }
  return rawDbInstance;
}

const MAX_CACHED_STATEMENTS_PER_DB = 200;
const STATEMENT_WRAPPER_CACHE = new WeakMap<Database.Database, Map<string, Database.Statement>>();

export function clearSqliteStatementCache(targetDb?: Database.Database | null): void {
  const db = targetDb || rawDbInstance;
  if (db) {
    STATEMENT_WRAPPER_CACHE.delete(db);
  }
}

function getCachedStatementMap(db: Database.Database): Map<string, Database.Statement> {
  let map = STATEMENT_WRAPPER_CACHE.get(db);
  if (!map) {
    map = new Map<string, Database.Statement>();
    STATEMENT_WRAPPER_CACHE.set(db, map);
  }
  return map;
}

function wrapStatementWithCorruptionRecovery(sql: string, initialStmt: Database.Statement): Database.Statement {
  let currentStmt = initialStmt;
  const recoverAndRun = (method: 'run' | 'get' | 'all' | 'iterate', args: any[]) => {
    const freshDb = recoverCorruptedSqliteDb();
    clearSqliteStatementCache(freshDb);
    currentStmt = freshDb.prepare(sql);
    return (currentStmt as any)[method](...args);
  };

  const wrapper: any = {
    get source() {
      return currentStmt.source;
    },
    get reader() {
      return currentStmt.reader;
    },
    get readonly() {
      return currentStmt.readonly;
    },
    get busy() {
      return currentStmt.busy;
    },
    get database() {
      return currentStmt.database;
    },
    run(...args: any[]) {
      try {
        return currentStmt.run(...args);
      } catch (err: any) {
        if (isFatalSqliteCorruptionError(err) && !isRecoveringDb && !isShuttingDownSqlite) {
          return recoverAndRun('run', args);
        }
        throw err;
      }
    },
    get(...args: any[]) {
      try {
        return currentStmt.get(...args);
      } catch (err: any) {
        if (isFatalSqliteCorruptionError(err) && !isRecoveringDb && !isShuttingDownSqlite) {
          return recoverAndRun('get', args);
        }
        throw err;
      }
    },
    all(...args: any[]) {
      try {
        return currentStmt.all(...args);
      } catch (err: any) {
        if (isFatalSqliteCorruptionError(err) && !isRecoveringDb && !isShuttingDownSqlite) {
          return recoverAndRun('all', args);
        }
        throw err;
      }
    },
    iterate(...args: any[]) {
      try {
        return currentStmt.iterate(...args);
      } catch (err: any) {
        if (isFatalSqliteCorruptionError(err) && !isRecoveringDb && !isShuttingDownSqlite) {
          return recoverAndRun('iterate', args);
        }
        throw err;
      }
    },
    columns() {
      return currentStmt.columns();
    },
    bind(...args: any[]) {
      const freshStmt = getSqliteDb().prepare(sql);
      freshStmt.bind(...args);
      return wrapStatementWithCorruptionRecovery(sql, freshStmt);
    },
    pluck(toggleState?: boolean) {
      const freshStmt = getSqliteDb().prepare(sql);
      freshStmt.pluck(toggleState);
      return wrapStatementWithCorruptionRecovery(sql, freshStmt);
    },
    expand(toggleState?: boolean) {
      const freshStmt = getSqliteDb().prepare(sql);
      freshStmt.expand(toggleState);
      return wrapStatementWithCorruptionRecovery(sql, freshStmt);
    },
    raw(toggleState?: boolean) {
      const freshStmt = getSqliteDb().prepare(sql);
      freshStmt.raw(toggleState);
      return wrapStatementWithCorruptionRecovery(sql, freshStmt);
    },
    safeIntegers(toggleState?: boolean) {
      const freshStmt = getSqliteDb().prepare(sql);
      freshStmt.safeIntegers(toggleState);
      return wrapStatementWithCorruptionRecovery(sql, freshStmt);
    },
  };
  return wrapper as Database.Statement;
}

const prepareFn = (sql: string): Database.Statement => {
  const db = getSqliteDb();
  const stmtCache = getCachedStatementMap(db);
  const cached = stmtCache.get(sql);
  if (cached) {
    return cached;
  }
  try {
    const stmt = db.prepare(sql);
    const wrapped = wrapStatementWithCorruptionRecovery(sql, stmt);
    if (stmtCache.size >= MAX_CACHED_STATEMENTS_PER_DB) {
      const firstKey = stmtCache.keys().next().value;
      if (firstKey !== undefined) stmtCache.delete(firstKey);
    }
    stmtCache.set(sql, wrapped);
    return wrapped;
  } catch (err: any) {
    if (isFatalSqliteCorruptionError(err) && !isRecoveringDb && !isShuttingDownSqlite) {
      const freshDb = recoverCorruptedSqliteDb();
      const stmt = freshDb.prepare(sql);
      const wrapped = wrapStatementWithCorruptionRecovery(sql, stmt);
      getCachedStatementMap(freshDb).set(sql, wrapped);
      return wrapped;
    }
    throw err;
  }
};

const transactionFn = (fn: (...args: any[]) => any) => {
  const db = getSqliteDb();
  const tx = db.transaction(fn);
  return function (...args: any[]) {
    try {
      return tx(...args);
    } catch (err: any) {
      if (isFatalSqliteCorruptionError(err) && !isRecoveringDb && !isShuttingDownSqlite) {
        const freshDb = recoverCorruptedSqliteDb();
        const freshTx = freshDb.transaction(fn);
        return freshTx(...args);
      }
      throw err;
    }
  };
};

/**
 * Proxy wrapper for sqliteDb (covers DB methods, prepared statements, and transactions)
 */
export const sqliteDb: Database.Database = new Proxy({} as any, {
  get(_target, prop, receiver) {
    if (!isSchemaInitialized && !isInitializingSchema && !isRecoveringDb && sqliteManualEnabled && !isShuttingDownSqlite) {
      initSqliteSchema();
    }
    if (prop === 'prepare') {
      return prepareFn;
    }
    if (prop === 'transaction') {
      return transactionFn;
    }
    const db = getSqliteDb();
    const value = Reflect.get(db, prop, receiver);

    if (typeof value === 'function') {
      return function (...args: any[]) {
        try {
          return value.apply(db, args);
        } catch (err: any) {
          if (isFatalSqliteCorruptionError(err) && !isRecoveringDb && !isShuttingDownSqlite && !checkAndRepairSqliteIntegrity(db)) {
            const freshDb = recoverCorruptedSqliteDb();
            const freshMethod = (freshDb as any)[prop];
            if (typeof freshMethod === 'function') {
              return freshMethod.apply(freshDb, args);
            }
          }
          throw err;
        }
      };
    }
    return value;
  },
});

function initSqliteSchemaInternal(targetDb: Database.Database): void {
  targetDb.exec(`
    -- PILLAR 1: Historical Matches for xG, Shot Efficiency & Form Momentum
    CREATE TABLE IF NOT EXISTS historical_matches (
      id TEXT PRIMARY KEY,
      div TEXT NOT NULL,
      season TEXT NOT NULL,
      match_date TEXT NOT NULL,
      home_team TEXT NOT NULL,
      away_team TEXT NOT NULL,
      fthg INTEGER NOT NULL,
      ftag INTEGER NOT NULL,
      ftr TEXT NOT NULL,
      hs INTEGER,
      as_shots INTEGER,
      hst INTEGER,
      ast INTEGER,
      hthg INTEGER,
      htag INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_hist_div ON historical_matches(div);
    CREATE INDEX IF NOT EXISTS idx_hist_date ON historical_matches(match_date);
    CREATE INDEX IF NOT EXISTS idx_hist_div_date ON historical_matches(div, match_date);
    CREATE INDEX IF NOT EXISTS idx_hist_home ON historical_matches(home_team);
    CREATE INDEX IF NOT EXISTS idx_hist_away ON historical_matches(away_team);

    -- PILLARS 3 & 5: Upcoming Fixtures with Tactical Rest Days
    CREATE TABLE IF NOT EXISTS upcoming_fixtures (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL DEFAULT 'FLASHSCORE',
      league TEXT NOT NULL,
      league_name TEXT NOT NULL,
      match_date TEXT NOT NULL,
      kick_off_time TEXT NOT NULL,
      timestamp INTEGER,
      home_team TEXT NOT NULL,
      away_team TEXT NOT NULL,
      home_badge TEXT,
      away_badge TEXT,
      stage TEXT,
      rest_days_home INTEGER,
      rest_days_away INTEGER,
      status TEXT NOT NULL DEFAULT 'SCHEDULED',
      score_json TEXT,
      prediction_json TEXT,
      markets_json TEXT,
      best_value_market_json TEXT,
      home_stats_json TEXT,
      away_stats_json TEXT,
      measurements_json TEXT,
      h2h_matches_json TEXT,
      information_json TEXT,
      statistics_json TEXT,
      market_odds_json TEXT,
      feed_path TEXT,
      league_url TEXT,
      flashscore_id TEXT,
      completeness_score REAL,
      missing_pillars_json TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_upcoming_date ON upcoming_fixtures(match_date);
    CREATE INDEX IF NOT EXISTS idx_upcoming_league ON upcoming_fixtures(league);
    CREATE INDEX IF NOT EXISTS idx_upcoming_status_date ON upcoming_fixtures(status, match_date);
    CREATE INDEX IF NOT EXISTS idx_upcoming_status_date_league ON upcoming_fixtures(status, match_date, league);

    -- UNIFIED PREDICTIONS TABLE: Dixon-Coles Poisson Predictions
    -- Used for upcoming, live, and historical evaluation
    CREATE TABLE IF NOT EXISTS predictions (
      fixture_id TEXT PRIMARY KEY,
      league TEXT NOT NULL,
      league_name TEXT NOT NULL,
      stage TEXT,
      match_date TEXT NOT NULL,
      kick_off_time TEXT NOT NULL,
      timestamp INTEGER,
      home_team TEXT NOT NULL,
      away_team TEXT NOT NULL,
      home_badge TEXT,
      away_badge TEXT,
      status TEXT NOT NULL DEFAULT 'SCHEDULED', -- Flashscore status: SCHEDULED, LIVE, FINISHED
      match_state TEXT DEFAULT 'upcoming', -- Internal state: upcoming, completed
      home_score INTEGER,
      away_score INTEGER,
      home_xg REAL,
      away_xg REAL,
      home_win_prob REAL,
      draw_prob REAL,
      away_win_prob REAL,
      over15_prob REAL,
      over25_prob REAL,
      over35_prob REAL,
      btts_prob REAL,
      tip_key TEXT, -- The 1x2 prediction key: HOME_WIN, DRAW, AWAY_WIN
      tip_name TEXT,
      tip_prob REAL,
      full_fixture_json TEXT,
      predicted_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_predictions_date ON predictions(match_date);
    CREATE INDEX IF NOT EXISTS idx_predictions_league ON predictions(league);
    CREATE INDEX IF NOT EXISTS idx_predictions_state ON predictions(match_state);
    CREATE INDEX IF NOT EXISTS idx_predictions_state_league ON predictions(match_state, league);
    CREATE INDEX IF NOT EXISTS idx_predictions_state_date ON predictions(match_state, match_date);
    CREATE INDEX IF NOT EXISTS idx_predictions_status ON predictions(status);
    CREATE INDEX IF NOT EXISTS idx_predictions_status_scores ON predictions(status, home_score, away_score);

    -- PILLAR 2: Head-to-Head & Venue Splits Measurement Cache
    CREATE TABLE IF NOT EXISTS prediction_measurements_cache (
      fixture_id TEXT PRIMARY KEY,
      h2h_json TEXT NOT NULL,
      calculated_at TEXT NOT NULL
    );

    -- SCRAPED MARKET ODDS CACHE: Melbet all-markets odds & implied probabilities
    CREATE TABLE IF NOT EXISTS match_odds_cache (
      fixture_id TEXT PRIMARY KEY,
      odds_json TEXT NOT NULL,
      fetched_at TEXT NOT NULL
    );

    -- BET SLIPS & BET BUILDER TABLE
    CREATE TABLE IF NOT EXISTS bets (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      stake REAL NOT NULL,
      total_odds REAL NOT NULL,
      potential_win REAL NOT NULL,
      currency TEXT NOT NULL DEFAULT 'Birr',
      status TEXT NOT NULL DEFAULT 'PENDING',
      selections_json TEXT NOT NULL,
      placed_at TEXT NOT NULL,
      evaluated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_bets_status ON bets(status);
    CREATE INDEX IF NOT EXISTS idx_bets_placed ON bets(placed_at DESC);

    -- FEATURED EV+ LEGS & ACCUMULATOR SNAPSHOTS
    CREATE TABLE IF NOT EXISTS featured_tip_legs (
      id TEXT PRIMARY KEY,
      batch_date TEXT NOT NULL,
      fixture_id TEXT NOT NULL,
      league TEXT,
      league_name TEXT,
      home_team TEXT NOT NULL,
      away_team TEXT NOT NULL,
      match_date TEXT NOT NULL,
      kick_off_time TEXT,
      timestamp INTEGER,
      market_key TEXT NOT NULL,
      market_name TEXT NOT NULL,
      model_prob REAL NOT NULL,
      melbet_odds REAL NOT NULL,
      fair_odds REAL NOT NULL,
      ev_edge REAL NOT NULL,
      kelly_fraction REAL NOT NULL DEFAULT 0,
      composite_score REAL NOT NULL DEFAULT 0,
      conviction_tier TEXT,
      conviction_score REAL,
      league_accuracy REAL,
      steam_delta REAL,
      tiers_json TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      home_score INTEGER,
      away_score INTEGER,
      snapshot_locked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      settled_at TEXT,
      UNIQUE(batch_date, fixture_id)
    );
    CREATE INDEX IF NOT EXISTS idx_featured_legs_batch ON featured_tip_legs(batch_date DESC);
    CREATE INDEX IF NOT EXISTS idx_featured_legs_status ON featured_tip_legs(status);
    CREATE INDEX IF NOT EXISTS idx_featured_legs_fixture ON featured_tip_legs(fixture_id);

    CREATE TABLE IF NOT EXISTS featured_accumulators (
      id TEXT PRIMARY KEY,
      batch_date TEXT NOT NULL,
      tier TEXT NOT NULL,
      label TEXT NOT NULL,
      target_min_odds REAL NOT NULL,
      target_max_odds REAL,
      leg_count INTEGER NOT NULL,
      total_odds REAL NOT NULL,
      combined_prob REAL NOT NULL,
      avg_ev_edge REAL NOT NULL,
      recommended_stake_fraction REAL NOT NULL DEFAULT 0,
      legs_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      won_legs INTEGER NOT NULL DEFAULT 0,
      lost_legs INTEGER NOT NULL DEFAULT 0,
      void_legs INTEGER NOT NULL DEFAULT 0,
      effective_settled_odds REAL,
      settled_return_units REAL,
      snapshot_locked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      settled_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_featured_accas_batch ON featured_accumulators(batch_date DESC);
    CREATE INDEX IF NOT EXISTS idx_featured_accas_tier_status ON featured_accumulators(tier, status);
    CREATE INDEX IF NOT EXISTS idx_featured_accas_created ON featured_accumulators(created_at DESC);

    -- ARCHIVAL: Single-Instance Compressed Raw Feeds (strictly 1 row per daily feed)
    CREATE TABLE IF NOT EXISTS raw_feed_data (
      feed_path TEXT PRIMARY KEY,
      compressed_data BLOB NOT NULL,
      uncompressed_length INTEGER NOT NULL,
      matches_count INTEGER NOT NULL DEFAULT 0,
      scraped_at TEXT NOT NULL
    );

    -- Auxiliary stores
    CREATE TABLE IF NOT EXISTS flashscore_scraped_matches (
      match_id TEXT PRIMARY KEY,
      stage TEXT,
      status TEXT NOT NULL,
      match_date TEXT NOT NULL,
      country TEXT,
      league_name TEXT,
      home_name TEXT NOT NULL,
      home_image TEXT,
      away_name TEXT NOT NULL,
      away_image TEXT,
      home_score INTEGER,
      away_score INTEGER,
      regulation_time TEXT,
      penalties TEXT,
      information_json TEXT,
      statistics_json TEXT,
      scraped_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_scraped_scraped_at ON flashscore_scraped_matches(scraped_at DESC);
    CREATE INDEX IF NOT EXISTS idx_scraped_teams_date ON flashscore_scraped_matches(home_name, away_name, match_date);

    CREATE TABLE IF NOT EXISTS league_standings (
      league_code TEXT PRIMARY KEY,
      league_name TEXT NOT NULL,
      country TEXT,
      league_url TEXT,
      season TEXT,
      standings_json TEXT NOT NULL,
      groups_json TEXT,
      source TEXT NOT NULL DEFAULT 'FLASHSCORE_SCRAPED',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS league_volatility (
      league_id TEXT PRIMARY KEY,
      league_name TEXT NOT NULL,
      volatility_coefficient REAL NOT NULL DEFAULT 1.0,
      historical_log_loss REAL NOT NULL DEFAULT 0.0,
      elo_spread_iqr REAL NOT NULL DEFAULT 0.0,
      matches_evaluated INTEGER NOT NULL DEFAULT 0,
      temperature_alpha REAL NOT NULL DEFAULT 1.0,
      dixon_coles_rho REAL,
      is_fallback INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_league_vol_name ON league_volatility(league_name);

    CREATE TABLE IF NOT EXISTS league_rules (
      league_id TEXT PRIMARY KEY,
      league_name TEXT NOT NULL,
      tier TEXT NOT NULL,
      tier_label TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'TIER_PRIOR',
      sample_size INTEGER NOT NULL DEFAULT 0,
      settled_predictions_count INTEGER NOT NULL DEFAULT 0,
      goal_scale REAL NOT NULL DEFAULT 1.0,
      home_adv_scale REAL NOT NULL DEFAULT 1.0,
      avg_goals_per_match REAL NOT NULL DEFAULT 2.55,
      empirical_draw_rate REAL NOT NULL DEFAULT 0.26,
      empirical_home_win_rate REAL NOT NULL DEFAULT 0.44,
      one_x2_penalty REAL NOT NULL DEFAULT 0.04,
      safe_market_boost REAL NOT NULL DEFAULT 0.03,
      min_team_depth INTEGER NOT NULL DEFAULT 3,
      min_actionable_prob REAL NOT NULL DEFAULT 0.65,
      straight_1x2_min_prob REAL NOT NULL DEFAULT 0.62,
      over_under_hit_rate REAL,
      over_under_goal_bias REAL DEFAULT 0.0,
      over_under_penalty REAL DEFAULT 0.01,
      over_under_min_prob REAL DEFAULT 0.62,
      historical_hit_rate REAL,
      dixon_coles_rho REAL NOT NULL DEFAULT -0.065,
      volatility_coefficient REAL NOT NULL DEFAULT 1.0,
      rule_notes_json TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_league_rules_name ON league_rules(league_name);
    CREATE INDEX IF NOT EXISTS idx_league_rules_tier ON league_rules(tier);

    CREATE TABLE IF NOT EXISTS model_backtests (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      model_version TEXT NOT NULL,
      matches_evaluated INTEGER NOT NULL DEFAULT 0,
      summary_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_model_backtests_created ON model_backtests(scope, created_at DESC);

    CREATE TABLE IF NOT EXISTS league_performance_rankings (
      league_key TEXT PRIMARY KEY,
      league_code TEXT NOT NULL,
      league_name TEXT NOT NULL,
      country TEXT,
      db_won INTEGER NOT NULL DEFAULT 0,
      db_lost INTEGER NOT NULL DEFAULT 0,
      db_void INTEGER NOT NULL DEFAULT 0,
      imported_won INTEGER NOT NULL DEFAULT 0,
      imported_lost INTEGER NOT NULL DEFAULT 0,
      imported_void INTEGER NOT NULL DEFAULT 0,
      total_won INTEGER NOT NULL DEFAULT 0,
      total_lost INTEGER NOT NULL DEFAULT 0,
      total_void INTEGER NOT NULL DEFAULT 0,
      settled_count INTEGER NOT NULL DEFAULT 0,
      win_rate REAL NOT NULL DEFAULT 0,
      loss_rate REAL NOT NULL DEFAULT 0,
      wilson_score REAL NOT NULL DEFAULT 0,
      loss_wilson_score REAL NOT NULL DEFAULT 0,
      is_top_winning INTEGER NOT NULL DEFAULT 0,
      top_winning_rank INTEGER,
      is_most_losing INTEGER NOT NULL DEFAULT 0,
      most_losing_rank INTEGER,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lpr_top_winning ON league_performance_rankings(is_top_winning, top_winning_rank);
    CREATE INDEX IF NOT EXISTS idx_lpr_most_losing ON league_performance_rankings(is_most_losing, most_losing_rank);

    -- POSITIVE EV MELBET VALUE EDGE RECOMMENDATIONS
    CREATE TABLE IF NOT EXISTS melbet_value_edge_recommendations (
      id TEXT PRIMARY KEY,
      fixture_id TEXT NOT NULL,
      league TEXT,
      league_name TEXT,
      home_team TEXT NOT NULL,
      away_team TEXT NOT NULL,
      match_date TEXT NOT NULL,
      kick_off_time TEXT,
      timestamp INTEGER,
      market_key TEXT NOT NULL,
      market_name TEXT NOT NULL,
      category TEXT,
      model_prob REAL NOT NULL,
      melbet_odds REAL NOT NULL,
      implied_prob REAL NOT NULL,
      fair_odds REAL NOT NULL,
      ev_edge REAL NOT NULL,
      min_ev_threshold REAL NOT NULL DEFAULT 0.03,
      kelly_fraction REAL NOT NULL DEFAULT 0,
      tier TEXT NOT NULL DEFAULT 'SLIGHT',
      conviction_tier TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      home_score INTEGER,
      away_score INTEGER,
      snapshot_locked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      settled_at TEXT,
      UNIQUE(fixture_id, market_key)
    );
    CREATE INDEX IF NOT EXISTS idx_value_edge_date ON melbet_value_edge_recommendations(match_date DESC);
    CREATE INDEX IF NOT EXISTS idx_value_edge_status ON melbet_value_edge_recommendations(status);
    CREATE INDEX IF NOT EXISTS idx_value_edge_fixture ON melbet_value_edge_recommendations(fixture_id);
    CREATE INDEX IF NOT EXISTS idx_value_edge_tier_status ON melbet_value_edge_recommendations(tier, status);

    CREATE TABLE IF NOT EXISTS league_registry (
      league_key TEXT PRIMARY KEY,
      league_code TEXT NOT NULL,
      league_name TEXT NOT NULL,
      country TEXT,
      flashscore_url TEXT,
      flashscore_tournament_id TEXT,
      flashscore_stage_id TEXT,
      flashscore_template_id TEXT,
      source TEXT DEFAULT 'DISCOVERED',
      last_archive_synced_at TEXT,
      last_fixtures_synced_at TEXT,
      last_standings_synced_at TEXT,
      archive_matches_count INTEGER NOT NULL DEFAULT 0,
      standings_teams_count INTEGER NOT NULL DEFAULT 0,
      no_standings_until TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_league_reg_code ON league_registry(league_code);
    CREATE INDEX IF NOT EXISTS idx_league_reg_url ON league_registry(flashscore_url);

    CREATE TABLE IF NOT EXISTS hydration_queue (
      id TEXT PRIMARY KEY,
      fixture_id TEXT NOT NULL,
      task_type TEXT NOT NULL,
      target_key TEXT NOT NULL,
      priority REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'PENDING',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      next_retry_at TEXT,
      payload_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(fixture_id, task_type, target_key)
    );
    CREATE INDEX IF NOT EXISTS idx_hq_status_prio ON hydration_queue(status, priority DESC, next_retry_at);
    CREATE INDEX IF NOT EXISTS idx_hq_fixture ON hydration_queue(fixture_id);

    CREATE TABLE IF NOT EXISTS sync_jobs (
      id TEXT PRIMARY KEY,
      job_type TEXT NOT NULL,
      status TEXT NOT NULL,
      progress REAL NOT NULL DEFAULT 0,
      current_step TEXT NOT NULL,
      step_index INTEGER NOT NULL DEFAULT 1,
      total_steps INTEGER NOT NULL DEFAULT 1,
      matches_count INTEGER NOT NULL DEFAULT 0,
      skipped_count INTEGER NOT NULL DEFAULT 0,
      upcoming_count INTEGER NOT NULL DEFAULT 0,
      predictions_count INTEGER NOT NULL DEFAULT 0,
      historical_predictions_count INTEGER NOT NULL DEFAULT 0,
      live_predictions_count INTEGER NOT NULL DEFAULT 0,
      message TEXT,
      error TEXT,
      options_json TEXT,
      stats_json TEXT,
      steps_json TEXT,
      start_time INTEGER NOT NULL,
      last_updated_at INTEGER NOT NULL,
      end_time INTEGER,
      timed_out INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_sync_jobs_status_updated ON sync_jobs(status, last_updated_at DESC);

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  ensureUpcomingFixturesColumns(targetDb);
  try {
    const syncJobCols = targetDb.prepare("PRAGMA table_info(sync_jobs)").all() as any[];
    if (syncJobCols.length > 0 && !syncJobCols.some((c) => c.name === 'steps_json')) {
      targetDb.exec('ALTER TABLE sync_jobs ADD COLUMN steps_json TEXT');
    }
  } catch {}
  ensurePerformanceIndexes(targetDb);
}

/**
 * Ensures all telemetry and alignment columns and indexes exist in upcoming_fixtures table
 */
export function ensureUpcomingFixturesColumns(dbInstance?: Database.Database): void {
  try {
    const db = dbInstance || getSqliteDb();
    const upCols = db.prepare("PRAGMA table_info(upcoming_fixtures)").all() as any[];
    if (!upCols || upCols.length === 0) return;
    const upColNames = upCols.map((c) => c.name);

    const definitions: Array<{ name: string; type: string }> = [
      { name: 'provider_id', type: "TEXT NOT NULL DEFAULT 'FLASHSCORE'" },
      { name: 'home_badge', type: 'TEXT' },
      { name: 'away_badge', type: 'TEXT' },
      { name: 'stage', type: 'TEXT' },
      { name: 'rest_days_home', type: 'INTEGER' },
      { name: 'rest_days_away', type: 'INTEGER' },
      { name: 'status', type: "TEXT NOT NULL DEFAULT 'SCHEDULED'" },
      { name: 'score_json', type: 'TEXT' },
      { name: 'prediction_json', type: 'TEXT' },
      { name: 'markets_json', type: 'TEXT' },
      { name: 'best_value_market_json', type: 'TEXT' },
      { name: 'home_stats_json', type: 'TEXT' },
      { name: 'away_stats_json', type: 'TEXT' },
      { name: 'measurements_json', type: 'TEXT' },
      { name: 'h2h_matches_json', type: 'TEXT' },
      { name: 'information_json', type: 'TEXT' },
      { name: 'statistics_json', type: 'TEXT' },
      { name: 'market_odds_json', type: 'TEXT' },
      { name: 'feed_path', type: 'TEXT' },
      { name: 'league_url', type: 'TEXT' },
      { name: 'flashscore_id', type: 'TEXT' },
      { name: 'completeness_score', type: 'REAL' },
      { name: 'missing_pillars_json', type: 'TEXT' },
      { name: 'timestamp', type: 'INTEGER' },
    ];

    for (const def of definitions) {
      if (!upColNames.includes(def.name)) {
        try {
          db.exec(`ALTER TABLE upcoming_fixtures ADD COLUMN ${def.name} ${def.type};`);
        } catch (e: any) {
          console.warn(`[SQLite] Migration note for upcoming_fixtures.${def.name}:`, e?.message);
        }
      }
    }

    try {
      db.exec("UPDATE upcoming_fixtures SET timestamp = CAST(strftime('%s', match_date || ' ' || substr(kick_off_time, 1, 5) || ':00') AS INTEGER) WHERE timestamp IS NULL AND kick_off_time GLOB '[0-2][0-9]:[0-5][0-9]*' AND match_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]';");
    } catch {}

    try {
      db.exec("CREATE INDEX IF NOT EXISTS idx_upcoming_fs_id ON upcoming_fixtures(flashscore_id);");
    } catch {}
  } catch (migErr: any) {
    console.warn('[SQLite] Migration note for upcoming_fixtures:', migErr?.message);
  }
}

/**
 * Initializes all database tables and indexes for the unified 5-Pillar Football Engine
 */
export function initSqliteSchema(): void {
  assertSqliteAllowed();
  if ((isSchemaInitialized && rawDbInstance) || isInitializingSchema) return;
  isInitializingSchema = true;

  try {
    let db = getSqliteDb();
    try {
      db.prepare('SELECT count(*) AS cnt FROM sqlite_master LIMIT 1').get();
    } catch (qcErr: any) {
      if (isFatalSqliteCorruptionError(qcErr)) {
        db = recoverCorruptedSqliteDb();
      }
    }
    if (!checkAndRepairSqliteIntegrity(db)) {
      db = recoverCorruptedSqliteDb();
    }
    if (!db || !db.open) {
      rawDbInstance = null;
      db = getSqliteDb();
    }
    initSqliteSchemaInternal(db);

    // Schema Migration: Ensure halftime columns exist in historical_matches
    try {
      const hmCols = db.prepare("PRAGMA table_info(historical_matches)").all() as any[];
      const hmColNames = hmCols.map((c) => c.name);
      if (!hmColNames.includes('hthg')) {
        db.exec("ALTER TABLE historical_matches ADD COLUMN hthg INTEGER;");
      }
      if (!hmColNames.includes('htag')) {
        db.exec("ALTER TABLE historical_matches ADD COLUMN htag INTEGER;");
      }
    } catch {}

    // Schema Migration: Ensure new columns exist in upcoming_fixtures
    ensureUpcomingFixturesColumns(db);

    // Schema Migration: Ensure league_standings supports groups_json, league_url, season
    try {
      const stCols = db.prepare("PRAGMA table_info(league_standings)").all() as any[];
      const stColNames = stCols.map((c) => c.name);
      if (!stColNames.includes('league_url')) {
        db.exec("ALTER TABLE league_standings ADD COLUMN league_url TEXT;");
      }
      if (!stColNames.includes('season')) {
        db.exec("ALTER TABLE league_standings ADD COLUMN season TEXT;");
      }
      if (!stColNames.includes('groups_json')) {
        db.exec("ALTER TABLE league_standings ADD COLUMN groups_json TEXT;");
      }
    } catch (migErr: any) {
      console.warn('[SQLite] Migration note for league_standings:', migErr?.message);
    }

    // Schema Migration: Handle transition to unified predictions table
    try {
      const tableCheck = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='predictions'").get();
      if (!tableCheck) {
        console.log('[SQLite] Creating unified predictions table and migrating data if possible...');
        // Temporary: drop old tables if they exist to avoid confusion
        db.exec("DROP TABLE IF EXISTS upcoming_predictions;");
        db.exec("DROP TABLE IF EXISTS live_predictions;");
        db.exec("DROP TABLE IF EXISTS historical_predictions;");
      } else {
        const predCols = db.prepare("PRAGMA table_info(predictions)").all() as any[];
        if (!predCols.map(c => c.name).includes('timestamp')) {
          console.log('[SQLite] Migrating predictions: Adding timestamp column');
          db.exec("ALTER TABLE predictions ADD COLUMN timestamp INTEGER;");
          db.exec("UPDATE predictions SET timestamp = CAST(strftime('%s', match_date || ' ' || substr(kick_off_time, 1, 5) || ':00') AS INTEGER) WHERE timestamp IS NULL AND kick_off_time GLOB '[0-2][0-9]:[0-5][0-9]*' AND match_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]';");
        }
      }
    } catch (migErr: any) {
      console.warn('[SQLite] Migration note for unified predictions:', migErr?.message);
    }

    // Ensure flashscore_scraped_matches also has these columns
    try {
      const columns = db.prepare("PRAGMA table_info(flashscore_scraped_matches)").all() as any[];
      const columnNames = columns.map(c => c.name);
      if (!columnNames.includes('information_json')) {
        db.exec("ALTER TABLE flashscore_scraped_matches ADD COLUMN information_json TEXT;");
      }
      if (!columnNames.includes('statistics_json')) {
        db.exec("ALTER TABLE flashscore_scraped_matches ADD COLUMN statistics_json TEXT;");
      }
    } catch {}

    // Ensure league_volatility has dixon_coles_rho column
    try {
      const volCols = db.prepare("PRAGMA table_info(league_volatility)").all() as any[];
      if (!volCols.some((c) => c.name === 'dixon_coles_rho')) {
        db.exec("ALTER TABLE league_volatility ADD COLUMN dixon_coles_rho REAL;");
      }
    } catch {}

    // Ensure league_rules has O/U rule telemetry & gate columns
    try {
      const ruleCols = db.prepare("PRAGMA table_info(league_rules)").all() as any[];
      const ruleColSet = new Set(ruleCols.map((c) => String(c.name || '')));
      if (!ruleColSet.has('over_under_hit_rate')) {
        db.exec("ALTER TABLE league_rules ADD COLUMN over_under_hit_rate REAL;");
      }
      if (!ruleColSet.has('over_under_goal_bias')) {
        db.exec("ALTER TABLE league_rules ADD COLUMN over_under_goal_bias REAL DEFAULT 0.0;");
      }
      if (!ruleColSet.has('over_under_penalty')) {
        db.exec("ALTER TABLE league_rules ADD COLUMN over_under_penalty REAL DEFAULT 0.01;");
      }
      if (!ruleColSet.has('over_under_min_prob')) {
        db.exec("ALTER TABLE league_rules ADD COLUMN over_under_min_prob REAL DEFAULT 0.62;");
      }
    } catch {}

    // Ensure bets table has user_id column and index for multi-user ownership
    try {
      const betCols = db.prepare("PRAGMA table_info(bets)").all() as any[];
      if (!betCols.some((c) => c.name === 'user_id')) {
        db.exec("ALTER TABLE bets ADD COLUMN user_id TEXT;");
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_bets_user ON bets(user_id, placed_at DESC);");
    } catch {}

    // Ensure default engine_settings row exists in app_settings
    try {
      db.prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('engine_settings', ?)").run(
        JSON.stringify(DEFAULT_ENGINE_SETTINGS)
      );
    } catch {}

    // Version-gated one-time legacy data purge so warm/persistent volume reboots avoid full-table LIKE scans
    const SCHEMA_HYGIENE_VERSION = 'v3_20261215';
    try {
      const hygieneRow = db
        .prepare("SELECT value FROM app_settings WHERE key = 'schema_hygiene_version' LIMIT 1")
        .get() as { value?: string } | undefined;
      if (hygieneRow?.value !== SCHEMA_HYGIENE_VERSION) {
        db.exec(`
          DELETE FROM historical_matches WHERE lower(div) IN ('mls', 'mls1') OR lower(div) LIKE 'usa_mls%' OR lower(div) LIKE 'usa_msl%' OR lower(div) LIKE 'usa_major_league_soccer%';
          DELETE FROM upcoming_fixtures WHERE lower(league) IN ('mls', 'mls1') OR lower(league) LIKE 'usa_mls%' OR lower(league) LIKE 'usa_msl%' OR lower(league) LIKE 'usa_major_league_soccer%' OR lower(league_name) LIKE '%major league soccer%' OR lower(league_name) LIKE '%usa: mls%' OR lower(league_name) LIKE '%usa: msl%' OR lower(league_url) LIKE '%/football/usa/mls%';
          DELETE FROM predictions WHERE lower(league) IN ('mls', 'mls1') OR lower(league) LIKE 'usa_mls%' OR lower(league) LIKE 'usa_msl%' OR lower(league) LIKE 'usa_major_league_soccer%' OR lower(league_name) LIKE '%major league soccer%' OR lower(league_name) LIKE '%usa: mls%' OR lower(league_name) LIKE '%usa: msl%';
          DELETE FROM league_standings WHERE lower(league_code) IN ('mls', 'mls1') OR lower(league_code) LIKE 'usa_mls%' OR lower(league_code) LIKE 'usa_msl%' OR lower(league_code) LIKE 'usa_major_league_soccer%' OR lower(league_name) LIKE '%major league soccer%' OR lower(league_name) LIKE '%usa: mls%' OR lower(league_name) LIKE '%usa: msl%' OR (lower(country) = 'usa' AND (lower(league_name) LIKE '%mls%' OR lower(league_name) LIKE '%msl%')) OR lower(league_url) LIKE '%/football/usa/mls%';
          DELETE FROM flashscore_scraped_matches WHERE lower(league_name) LIKE '%major league soccer%' OR lower(league_name) LIKE '%usa: mls%' OR lower(league_name) LIKE '%usa: msl%' OR (lower(country) = 'usa' AND (lower(league_name) LIKE '%mls%' OR lower(league_name) LIKE '%msl%'));

          DELETE FROM historical_matches WHERE lower(div) LIKE 'bra%' OR lower(div) LIKE 'lbr%' OR lower(div) LIKE 'cmr%' OR lower(div) LIKE 'irq%';
          DELETE FROM upcoming_fixtures WHERE lower(league) LIKE 'bra%' OR lower(league) LIKE 'lbr%' OR lower(league) LIKE 'cmr%' OR lower(league) LIKE 'irq%' OR lower(league_name) LIKE '%brazil%' OR lower(league_name) LIKE '%brasileirao%' OR lower(league_name) LIKE '%campeonato brasileiro%' OR lower(league_name) LIKE '%liberia%' OR lower(league_name) LIKE '%cameroon%' OR lower(league_name) LIKE '%iraq%' OR lower(league_url) LIKE '%/football/brazil%' OR lower(league_url) LIKE '%/football/liberia%' OR lower(league_url) LIKE '%/football/cameroon%' OR lower(league_url) LIKE '%/football/iraq%';
          DELETE FROM predictions WHERE lower(league) LIKE 'bra%' OR lower(league) LIKE 'lbr%' OR lower(league) LIKE 'cmr%' OR lower(league) LIKE 'irq%' OR lower(league_name) LIKE '%brazil%' OR lower(league_name) LIKE '%brasileirao%' OR lower(league_name) LIKE '%campeonato brasileiro%' OR lower(league_name) LIKE '%liberia%' OR lower(league_name) LIKE '%cameroon%' OR lower(league_name) LIKE '%iraq%';
          DELETE FROM league_standings WHERE lower(league_code) LIKE 'bra%' OR lower(league_code) LIKE 'lbr%' OR lower(league_code) LIKE 'cmr%' OR lower(league_code) LIKE 'irq%' OR lower(league_name) LIKE '%brazil%' OR lower(league_name) LIKE '%brasileirao%' OR lower(league_name) LIKE '%campeonato brasileiro%' OR lower(league_name) LIKE '%liberia%' OR lower(league_name) LIKE '%cameroon%' OR lower(league_name) LIKE '%iraq%' OR lower(country) IN ('brazil', 'liberia', 'cameroon', 'iraq') OR lower(league_url) LIKE '%/football/brazil%' OR lower(league_url) LIKE '%/football/liberia%' OR lower(league_url) LIKE '%/football/cameroon%' OR lower(league_url) LIKE '%/football/iraq%';
          DELETE FROM flashscore_scraped_matches WHERE lower(league_name) LIKE '%brazil%' OR lower(league_name) LIKE '%brasileirao%' OR lower(league_name) LIKE '%campeonato brasileiro%' OR lower(league_name) LIKE '%liberia%' OR lower(league_name) LIKE '%cameroon%' OR lower(league_name) LIKE '%iraq%' OR lower(country) IN ('brazil', 'liberia', 'cameroon', 'iraq');
          DELETE FROM league_volatility WHERE lower(league_id) LIKE 'bra%' OR lower(league_id) LIKE 'lbr%' OR lower(league_id) LIKE 'cmr%' OR lower(league_id) LIKE 'irq%' OR lower(league_name) LIKE '%brazil%' OR lower(league_name) LIKE '%brasileirao%' OR lower(league_name) LIKE '%campeonato brasileiro%' OR lower(league_name) LIKE '%liberia%' OR lower(league_name) LIKE '%cameroon%' OR lower(league_name) LIKE '%iraq%';

          -- Purge synthetic / fake betting specials and placeholders
          DELETE FROM upcoming_fixtures WHERE lower(home_team) IN ('home', 'away', 'home team', 'away team') OR lower(away_team) IN ('home', 'away', 'home team', 'away team') OR lower(home_team) LIKE '%special bets%' OR lower(away_team) LIKE '%special bets%' OR lower(home_team) LIKE '%statistics%' OR lower(away_team) LIKE '%statistics%' OR lower(home_team) = lower(away_team);
          DELETE FROM predictions WHERE lower(home_team) IN ('home', 'away', 'home team', 'away team') OR lower(away_team) IN ('home', 'away', 'home team', 'away team') OR lower(home_team) LIKE '%special bets%' OR lower(away_team) LIKE '%special bets%' OR lower(home_team) LIKE '%statistics%' OR lower(away_team) LIKE '%statistics%' OR lower(home_team) = lower(away_team);

          -- Purge obscure amateur divisions, youth/reserve fixtures, and unsupported minor leagues
          DELETE FROM upcoming_fixtures WHERE
            lower(league_name) LIKE '%premier league 2%' OR lower(league_name) LIKE '%northern premier%' OR lower(league_name) LIKE '%southern league%' OR lower(league_name) LIKE '%isthmian%' OR lower(league_name) LIKE '%northern league div%' OR lower(league_name) LIKE '%essex senior%' OR lower(league_name) LIKE '%hellenic league%' OR lower(league_name) LIKE '%north west counties%' OR
            lower(league_name) LIKE '%oberliga%' OR lower(league_name) LIKE '%verbandsliga%' OR lower(league_name) LIKE '%landesliga%' OR lower(league_name) LIKE '%bezirksliga%' OR
            lower(league_name) LIKE '%tweede divisie%' OR lower(league_name) LIKE '%derde divisie%' OR lower(league_name) LIKE '%vierde divisie%' OR lower(league_name) LIKE '%hoofdklasse%' OR
            lower(league_name) LIKE '%serie d%' OR lower(league_name) LIKE '%eccellenza%' OR lower(league_name) LIKE '%promozione%' OR
            lower(league_name) LIKE '%segunda federaci%' OR lower(league_name) LIKE '%segunda rfef%' OR lower(league_name) LIKE '%tercera federaci%' OR lower(league_name) LIKE '%tercera rfef%' OR lower(league_name) LIKE '%regional preferente%' OR
            lower(league_name) LIKE '%national 2%' OR lower(league_name) LIKE '%national 3%' OR
            lower(league_name) LIKE '%liga alef%' OR lower(league_name) LIKE '%liga bet%' OR lower(league_name) LIKE '%liga gimel%' OR
            lower(league_name) LIKE '%inter-r%' OR lower(league_name) LIKE '%interr%' OR
            lower(league_name) LIKE '%second division b%' OR lower(league_name) LIKE '%third division%' OR
            lower(league_name) LIKE '%kings league%' OR lower(league_name) LIKE '%baller league%' OR lower(league_name) LIKE '%barrios%' OR
            lower(league_name) LIKE '%primavera%' OR lower(league_name) LIKE '%u19%' OR lower(league_name) LIKE '%u20%' OR lower(league_name) LIKE '%u21%' OR lower(league_name) LIKE '%u23%' OR lower(league_name) LIKE '%reserve%' OR lower(league_name) LIKE '%development league%' OR
            lower(home_team) LIKE '%u19%' OR lower(home_team) LIKE '%u20%' OR lower(home_team) LIKE '%u21%' OR lower(home_team) LIKE '%u23%' OR lower(home_team) LIKE '%reserves%' OR
            lower(away_team) LIKE '%u19%' OR lower(away_team) LIKE '%u20%' OR lower(away_team) LIKE '%u21%' OR lower(away_team) LIKE '%u23%' OR lower(away_team) LIKE '%reserves%' OR
            lower(league_name) LIKE 'cuba:%' OR lower(league_name) LIKE 'gambia:%' OR lower(league_name) LIKE 'lesotho:%' OR lower(league_name) LIKE 'mali:%' OR lower(league_name) LIKE 'mauritania:%' OR lower(league_name) LIKE 'myanmar:%' OR lower(league_name) LIKE 'rwanda:%' OR lower(league_name) LIKE 'san marino:%' OR lower(league_name) LIKE 'uganda:%' OR lower(league_name) LIKE 'laos:%' OR lower(league_name) LIKE 'cambodia:%' OR lower(league_name) LIKE 'gibraltar:%' OR lower(league_name) LIKE 'bermuda:%' OR lower(league_name) LIKE 'barbados:%' OR lower(league_name) LIKE 'bhutan:%' OR lower(league_name) LIKE 'maldives:%' OR lower(league_name) LIKE 'somalia:%' OR lower(league_name) LIKE 'south sudan:%' OR lower(league_name) LIKE 'yemen:%' OR lower(league_name) LIKE 'djibouti:%' OR lower(league_name) LIKE 'eswatini:%' OR lower(league_name) LIKE 'burundi:%' OR lower(league_name) LIKE 'chad:%' OR lower(league_name) LIKE 'central african republic:%' OR lower(league_name) LIKE 'eritrea:%';

          DELETE FROM predictions WHERE
            lower(league_name) LIKE '%premier league 2%' OR lower(league_name) LIKE '%northern premier%' OR lower(league_name) LIKE '%southern league%' OR lower(league_name) LIKE '%isthmian%' OR lower(league_name) LIKE '%northern league div%' OR lower(league_name) LIKE '%essex senior%' OR lower(league_name) LIKE '%hellenic league%' OR lower(league_name) LIKE '%north west counties%' OR
            lower(league_name) LIKE '%oberliga%' OR lower(league_name) LIKE '%verbandsliga%' OR lower(league_name) LIKE '%landesliga%' OR lower(league_name) LIKE '%bezirksliga%' OR
            lower(league_name) LIKE '%tweede divisie%' OR lower(league_name) LIKE '%derde divisie%' OR lower(league_name) LIKE '%vierde divisie%' OR lower(league_name) LIKE '%hoofdklasse%' OR
            lower(league_name) LIKE '%serie d%' OR lower(league_name) LIKE '%eccellenza%' OR lower(league_name) LIKE '%promozione%' OR
            lower(league_name) LIKE '%segunda federaci%' OR lower(league_name) LIKE '%segunda rfef%' OR lower(league_name) LIKE '%tercera federaci%' OR lower(league_name) LIKE '%tercera rfef%' OR lower(league_name) LIKE '%regional preferente%' OR
            lower(league_name) LIKE '%national 2%' OR lower(league_name) LIKE '%national 3%' OR
            lower(league_name) LIKE '%liga alef%' OR lower(league_name) LIKE '%liga bet%' OR lower(league_name) LIKE '%liga gimel%' OR
            lower(league_name) LIKE '%inter-r%' OR lower(league_name) LIKE '%interr%' OR
            lower(league_name) LIKE '%second division b%' OR lower(league_name) LIKE '%third division%' OR
            lower(league_name) LIKE '%kings league%' OR lower(league_name) LIKE '%baller league%' OR lower(league_name) LIKE '%barrios%' OR
            lower(league_name) LIKE '%primavera%' OR lower(league_name) LIKE '%u19%' OR lower(league_name) LIKE '%u20%' OR lower(league_name) LIKE '%u21%' OR lower(league_name) LIKE '%u23%' OR lower(league_name) LIKE '%reserve%' OR lower(league_name) LIKE '%development league%' OR
            lower(home_team) LIKE '%u19%' OR lower(home_team) LIKE '%u20%' OR lower(home_team) LIKE '%u21%' OR lower(home_team) LIKE '%u23%' OR lower(home_team) LIKE '%reserves%' OR
            lower(away_team) LIKE '%u19%' OR lower(away_team) LIKE '%u20%' OR lower(away_team) LIKE '%u21%' OR lower(away_team) LIKE '%u23%' OR lower(away_team) LIKE '%reserves%' OR
            lower(league_name) LIKE 'cuba:%' OR lower(league_name) LIKE 'gambia:%' OR lower(league_name) LIKE 'lesotho:%' OR lower(league_name) LIKE 'mali:%' OR lower(league_name) LIKE 'mauritania:%' OR lower(league_name) LIKE 'myanmar:%' OR lower(league_name) LIKE 'rwanda:%' OR lower(league_name) LIKE 'san marino:%' OR lower(league_name) LIKE 'uganda:%' OR lower(league_name) LIKE 'laos:%' OR lower(league_name) LIKE 'cambodia:%' OR lower(league_name) LIKE 'gibraltar:%' OR lower(league_name) LIKE 'bermuda:%' OR lower(league_name) LIKE 'barbados:%' OR lower(league_name) LIKE 'bhutan:%' OR lower(league_name) LIKE 'maldives:%' OR lower(league_name) LIKE 'somalia:%' OR lower(league_name) LIKE 'south sudan:%' OR lower(league_name) LIKE 'yemen:%' OR lower(league_name) LIKE 'djibouti:%' OR lower(league_name) LIKE 'eswatini:%' OR lower(league_name) LIKE 'burundi:%' OR lower(league_name) LIKE 'chad:%' OR lower(league_name) LIKE 'central african republic:%' OR lower(league_name) LIKE 'eritrea:%';

          DELETE FROM match_odds_cache WHERE odds_json NOT LIKE '%"provider":"MELBET"%';
          UPDATE upcoming_fixtures SET market_odds_json = NULL WHERE market_odds_json IS NOT NULL AND market_odds_json NOT LIKE '%"provider":"MELBET"%';
        `);
        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('schema_hygiene_version', ?)").run(
          SCHEMA_HYGIENE_VERSION
        );
      }
    } catch (hygieneErr: any) {
      console.warn('[SQLite] Schema hygiene note:', hygieneErr?.message);
    }

    isSchemaInitialized = true;
  } catch (err: any) {
    const errMsg = String(err?.message || '').toLowerCase();
    if (isFatalSqliteCorruptionError(err) || errMsg.includes('database connection is not open')) {
      console.warn('[SQLite] Corruption or stale handle detected during schema init; triggering automatic recovery...');
      if (rawDbInstance && !rawDbInstance.open) {
        rawDbInstance = null;
      }
      const freshDb = recoverCorruptedSqliteDb();
      initSqliteSchemaInternal(freshDb);
      isSchemaInitialized = true;
      return;
    }
    console.warn('[SQLite] Error during schema init:', err?.message);
  } finally {
    isInitializingSchema = false;
  }
}

/**
 * Gzip compression helper for raw feeds
 */
export function compressString(str: string): Buffer {
  return zlib.gzipSync(Buffer.from(str, 'utf-8'), { level: 6 });
}

/**
 * Gzip decompression helper for raw feeds
 */
export function decompressBuffer(buf: Buffer): string {
  try {
    return zlib.gunzipSync(buf).toString('utf-8');
  } catch {
    return buf.toString('utf-8');
  }
}

/**
 * Returns disk stats for the SQLite database
 */
export function getSqliteDbStats(): {
  path: string;
  dbExists: boolean;
  enabled: boolean;
  initialized: boolean;
  sizeBytes: number;
  sizeMB: number;
  journalMode: string;
  tableCounts: Record<string, number>;
  walSizeBytes: number;
} {
  let sizeBytes = 0;
  let walSizeBytes = 0;
  const dbExists = fs.existsSync(DB_PATH);

  try {
    if (dbExists) {
      sizeBytes = fs.statSync(DB_PATH).size;
    }
    const walPath = `${DB_PATH}-wal`;
    if (fs.existsSync(walPath)) {
      walSizeBytes = fs.statSync(walPath).size;
    }
  } catch {}

  const tableCounts: Record<string, number> = {};
  const tables = [
    'historical_matches',
    'upcoming_fixtures',
    'predictions',
    'prediction_measurements_cache',
    'match_odds_cache',
    'raw_feed_data',
    'flashscore_scraped_matches',
    'league_standings',
    'league_volatility',
    'league_performance_rankings',
    'melbet_value_edge_recommendations',
    'league_registry',
    'hydration_queue',
  ];

  if (sqliteManualEnabled && dbExists) {
    for (const table of tables) {
      try {
        const row = sqliteDb.prepare(`SELECT COUNT(*) as count FROM ${table}`).get() as any;
        tableCounts[table] = row ? Number(row.count) : 0;
      } catch {
        tableCounts[table] = 0;
      }
    }
  } else {
    for (const table of tables) {
      tableCounts[table] = 0;
    }
  }

  const totalSize = sizeBytes + walSizeBytes;

  let actualJournalMode = sqliteManualEnabled ? 'DELETE' : 'BLOCKED';
  if (sqliteManualEnabled && rawDbInstance) {
    try {
      const jm = rawDbInstance.pragma('journal_mode', { simple: true });
      if (jm) actualJournalMode = String(jm).toUpperCase();
    } catch {}
  }

  return {
    path: DB_PATH,
    dbExists,
    enabled: sqliteManualEnabled,
    initialized: Boolean(sqliteManualEnabled && rawDbInstance && isSchemaInitialized),
    sizeBytes: totalSize,
    sizeMB: Number((totalSize / (1024 * 1024)).toFixed(2)),
    journalMode: actualJournalMode,
    tableCounts,
    walSizeBytes,
  };
}

/**
 * Returns rich health & storage metrics for the Settings Database Maintenance card.
 */
export function getDatabaseStorageReport() {
  const base = getSqliteDbStats();
  const { dbBytes, walBytes } = measureDbAndWalBytes();
  let pageCount = 0;
  let pageSize = 4096;
  let freelistCount = 0;
  let indexCount = 0;
  let mmapBytes = 0;
  let cacheKB: number = runtimeConstraints.sqlitePageCacheKB;

  if (sqliteManualEnabled && rawDbInstance) {
    try {
      pageCount = Number(rawDbInstance.pragma('page_count', { simple: true }) || 0);
      pageSize = Number(rawDbInstance.pragma('page_size', { simple: true }) || 4096);
      freelistCount = Number(rawDbInstance.pragma('freelist_count', { simple: true }) || 0);
      mmapBytes = Number(rawDbInstance.pragma('mmap_size', { simple: true }) || 0);
      const rawCache = Number(rawDbInstance.pragma('cache_size', { simple: true }) || 0);
      if (rawCache < 0) cacheKB = Math.abs(rawCache);
      const idxRow = rawDbInstance
        .prepare("SELECT COUNT(*) as c FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
        .get() as { c?: number } | undefined;
      indexCount = Number(idxRow?.c || 0);
    } catch {}
  }

  const totalPreservedRows = Object.values(base.tableCounts).reduce((acc, n) => acc + (Number(n) || 0), 0);
  const reclaimableMB = Number(((freelistCount * pageSize) / (1024 * 1024)).toFixed(2));
  const walMB = Number((walBytes / (1024 * 1024)).toFixed(2));
  const dbMB = Number((dbBytes / (1024 * 1024)).toFixed(2));
  const fragmentationPct = pageCount > 0 ? Number(((freelistCount / pageCount) * 100).toFixed(1)) : 0;

  return {
    ...base,
    dbMB,
    walMB,
    pageCount,
    pageSize,
    freelistCount,
    reclaimableMB,
    fragmentationPct,
    indexCount,
    mmapMB: Number((mmapBytes / (1024 * 1024)).toFixed(0)),
    cacheMB: Number((cacheKB / 1024).toFixed(0)),
    totalPreservedRows,
    autoOptimizeEnabled: getAutoOptimizeDbEnabled(),
    lastMaintenance: getLastMaintenanceSnapshot(),
    volumeUsage: getPersistentVolumeUsage(),
  };
}

const sqliteCloseHooks = new Set<() => void>();

export function registerSqliteCloseHook(fn: () => void): () => void {
  sqliteCloseHooks.add(fn);
  return () => sqliteCloseHooks.delete(fn);
}

function notifySqliteCloseHooks(): void {
  for (const fn of sqliteCloseHooks) {
    try {
      fn();
    } catch {}
  }
}

export function closeSqliteDb(options?: { forShutdown?: boolean }): void {
  if (options?.forShutdown) {
    isShuttingDownSqlite = true;
  }
  notifySqliteCloseHooks();
  if (rawDbInstance) {
    try {
      clearSqliteStatementCache(rawDbInstance);
      if (rawDbInstance.inTransaction) {
        try {
          rawDbInstance.exec('ROLLBACK');
        } catch {}
      }
      rawDbInstance.pragma('wal_checkpoint(TRUNCATE)');
      rawDbInstance.close();
    } catch (err: any) {
      console.warn('[SQLite] Notice closing database:', err?.message);
    }
    rawDbInstance = null;
  }
  isSchemaInitialized = false;
}

/**
 * Creates a consistent, self-contained SQLite backup snapshot at destPath using SQLite's online backup API.
 */
export async function createConsistentSqliteSnapshot(destPath: string): Promise<void> {
  if (fs.existsSync(destPath)) {
    try {
      fs.unlinkSync(destPath);
    } catch {}
  }
  if (!fs.existsSync(DB_PATH)) {
    throw new Error('No SQLite database file exists on server to snapshot.');
  }

  // Strategy 1: VACUUM INTO (atomically creates pristine consistent copy; skip when volume is already near limit to avoid extra temp journal overhead)
  const volUsage = getPersistentVolumeUsage();
  if (!volUsage.nearLimit) {
    try {
      if (sqliteManualEnabled && rawDbInstance) {
        try {
          rawDbInstance.pragma('wal_checkpoint(TRUNCATE)');
        } catch {}
        rawDbInstance.prepare('VACUUM INTO ?').run(destPath);
        if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
          return;
        }
      }
    } catch (vacuumErr) {
      console.warn('[SQLite] VACUUM INTO snapshot notice, falling back to backup/copy:', vacuumErr);
    }
  }

  // Strategy 2: Online backup API
  try {
    if (sqliteManualEnabled && rawDbInstance) {
      await rawDbInstance.backup(destPath);
      if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
        return;
      }
    }
  } catch (backupErr) {
    console.warn('[SQLite] Online backup API fallback notice:', backupErr);
  }

  // Strategy 3: Direct file copy
  try {
    if (fs.existsSync(`${DB_PATH}-wal`)) {
      try {
        if (rawDbInstance) {
          rawDbInstance.pragma('wal_checkpoint(FULL)');
        }
      } catch {}
    }
    fs.copyFileSync(DB_PATH, destPath);
    if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
      return;
    }
  } catch (copyErr: any) {
    throw new Error(`Failed to create database snapshot: ${copyErr?.message || 'Unknown error'}`);
  }

  if (!fs.existsSync(destPath) || fs.statSync(destPath).size === 0) {
    throw new Error('Failed to generate database export snapshot: output file is missing or empty.');
  }
}

/**
 * Validates an incoming SQLite file via PRAGMA integrity_check and atomically replaces DB_PATH.
 * Automatically rolls back if re-opening the restored database fails.
 */
export async function replaceSqliteDbFromFile(
  sourcePath: string
): Promise<{ sizeBytes: number; tableCounts: Record<string, number> }> {
  if (!fs.existsSync(sourcePath)) {
    throw new Error('SQLite backup file does not exist.');
  }

  // 1. Validate incoming SQLite file before touching active DB
  let probeDb: Database.Database | null = null;
  try {
    probeDb = new Database(sourcePath, { readonly: true, timeout: 10000 });
    const check = probeDb.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
    const isOk = check.length === 1 && String(check[0]?.integrity_check || '') === 'ok';
    if (!isOk) {
      throw new Error('Restored SQLite file failed PRAGMA integrity_check.');
    }
    const tables = probeDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>;
    const tableSet = new Set(tables.map((t) => t.name));
    if (!tableSet.has('predictions') && !tableSet.has('upcoming_fixtures') && !tableSet.has('historical_matches')) {
      throw new Error('Restored file does not contain expected Football Prediction Engine tables.');
    }
  } finally {
    if (probeDb) {
      try {
        probeDb.close();
      } catch {}
    }
  }

  // 2. Close current active DB handle and preserve pre-restore backup
  const prevManualEnabled = sqliteManualEnabled;
  closeSqliteDb();
  isSchemaInitialized = false;

  const backupPrevPath = `${DB_PATH}.pre_restore.${Date.now()}`;
  let movedOldDb = false;

  try {
    if (fs.existsSync(`${DB_PATH}-wal`)) fs.unlinkSync(`${DB_PATH}-wal`);
    if (fs.existsSync(`${DB_PATH}-shm`)) fs.unlinkSync(`${DB_PATH}-shm`);
    if (fs.existsSync(`${DB_PATH}-journal`)) fs.unlinkSync(`${DB_PATH}-journal`);
    if (fs.existsSync(DB_PATH)) {
      fs.renameSync(DB_PATH, backupPrevPath);
      movedOldDb = true;
    }

    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }

    fs.copyFileSync(sourcePath, DB_PATH);
    sqliteManualEnabled = true;
    enableScrapingManually();
    initSqliteSchema();
    persistLoadDataGateFile(true, true);

    // Remove temporary pre-restore copy after verified init
    if (movedOldDb && fs.existsSync(backupPrevPath)) {
      try {
        fs.unlinkSync(backupPrevPath);
      } catch {}
    }

    notifyDbMutation();
    const stats = getSqliteDbStats();
    return {
      sizeBytes: stats.sizeBytes,
      tableCounts: stats.tableCounts,
    };
  } catch (err) {
    // Rollback to previous DB file if swap failed
    closeSqliteDb();
    sqliteManualEnabled = prevManualEnabled;
    if (!prevManualEnabled) {
      disableScrapingManually();
    }
    isSchemaInitialized = false;
    if (movedOldDb && fs.existsSync(backupPrevPath)) {
      try {
        if (fs.existsSync(DB_PATH)) fs.unlinkSync(DB_PATH);
        fs.renameSync(backupPrevPath, DB_PATH);
        if (sqliteManualEnabled) {
          initSqliteSchema();
        }
      } catch {}
    }
    throw err;
  }
}

export function factoryResetSqliteDb(): {
  deletedFiles: string[];
  stats: ReturnType<typeof getSqliteDbStats>;
} {
  closeSqliteDb();
  isSchemaInitialized = false;
  const deletedFiles: string[] = [];

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  const primaryTargets = [
    DB_PATH,
    `${DB_PATH}-wal`,
    `${DB_PATH}-shm`,
    `${DB_PATH}-journal`,
    GATE_STATE_PATH,
    LOGGING_GATE_PATH,
  ];
  for (const target of primaryTargets) {
    try {
      if (fs.existsSync(target)) {
        fs.unlinkSync(target);
        deletedFiles.push(path.basename(target));
      }
    } catch {}
  }

  try {
    const entries = fs.readdirSync(DATA_DIR, { withFileTypes: true });
    for (const entry of entries) {
      const name = entry.name;
      if (
        entry.isFile() &&
        (name.startsWith('football_engine.db') ||
          name.startsWith('.browser_export_') ||
          name.startsWith('.browser_restore_') ||
          name.includes('.corrupt.') ||
          name.includes('.pre_restore.') ||
          name.includes('.repaired.') ||
          name === 'sqlite_debug.log')
      ) {
        try {
          fs.unlinkSync(path.join(DATA_DIR, name));
          deletedFiles.push(name);
        } catch {}
      }
    }
  } catch {}

  try {
    const cwdDebugLog = path.join(process.cwd(), 'sqlite_debug.log');
    if (fs.existsSync(cwdDebugLog)) {
      fs.unlinkSync(cwdDebugLog);
      deletedFiles.push('sqlite_debug.log');
    }
  } catch {}

  // Directly instantiate a fresh factory-default DB at DB_PATH without calling seedPersistentVolumeIfNeeded
  const freshDb = new Database(DB_PATH, { timeout: 20000 });
  applySafeDbPragmas(freshDb);

  initSqliteSchemaInternal(freshDb);
  freshDb
    .prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('engine_settings', ?)")
    .run(JSON.stringify(DEFAULT_ENGINE_SETTINGS));
  freshDb
    .prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('scraping_gate_enabled', 'true')")
    .run();

  rawDbInstance = freshDb;
  sqliteManualEnabled = true;
  enableScrapingManually();
  isSchemaInitialized = true;
  persistLoadDataGateFile(true, true);
  checkpointSqliteWal('TRUNCATE');
  notifyDbMutation();

  return {
    deletedFiles,
    stats: getSqliteDbStats(),
  };
}

// Flush WAL and close DB handle cleanly on process exit (signals are managed by server.ts)
process.on('exit', () => {
  closeSqliteDb({ forShutdown: true });
});
