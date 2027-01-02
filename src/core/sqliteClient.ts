import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { DEFAULT_ENGINE_SETTINGS } from './types.js';
import { getUniverseCutoffDate } from './dateUtils.js';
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

export interface SqliteReadinessProbe {
  enabled: boolean;
  initialized: boolean;
  dbExists: boolean;
  readable: boolean;
  sizeBytes: number;
  error: string | null;
}

/**
 * Fast, read-only check verifying the active SQLite connection on the persistent volume
 * responds to SELECT 1 without opening, creating, or mutating any file.
 */
export function probeSqliteReadiness(): SqliteReadinessProbe {
  let dbExists = false;
  let sizeBytes = 0;
  try {
    if (fs.existsSync(DB_PATH)) {
      const st = fs.statSync(DB_PATH);
      dbExists = st.isFile();
      sizeBytes = st.size;
    }
  } catch {
    dbExists = false;
    sizeBytes = 0;
  }

  const enabled = isSqliteEnabled();
  const initialized = Boolean(enabled && rawDbInstance && isSchemaInitialized);
  if (!enabled) {
    return { enabled: false, initialized: false, dbExists, readable: false, sizeBytes, error: null };
  }
  if (!initialized || !rawDbInstance) {
    return { enabled: true, initialized: false, dbExists, readable: false, sizeBytes, error: null };
  }

  try {
    rawDbInstance.prepare('SELECT 1 AS ok').get();
    return { enabled: true, initialized: true, dbExists, readable: true, sizeBytes, error: null };
  } catch (err: any) {
    return {
      enabled: true,
      initialized: true,
      dbExists,
      readable: false,
      sizeBytes,
      error: String(err?.message || err).slice(0, 140),
    };
  }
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


function isWalJournalMode(db: Database.Database | null): boolean {
  if (!db) return false;
  try {
    return String(db.pragma('journal_mode', { simple: true }) || '').toLowerCase() === 'wal';
  } catch {
    return false;
  }
}

function applySafeDbPragmas(db: Database.Database): void {
  db.pragma('busy_timeout = 20000');
  // Default to WAL mode for concurrent reads, fast atomic commits, and delta-sync responsiveness.
  const requestedMode = (process.env.SQLITE_JOURNAL_MODE || 'WAL').trim().toUpperCase();
  const safeMode =
    requestedMode === 'WAL' ||
    requestedMode === 'DELETE' ||
    requestedMode === 'TRUNCATE' ||
    requestedMode === 'PERSIST'
      ? requestedMode
      : 'WAL';
  db.pragma(`journal_mode = ${safeMode}`);
  // FULL guarantees fsynced commits across abrupt container restarts/deploys,
  // and mmap_size = 0 prevents OverlayFS page-cache tearing (btreeInitPage error 11).
  db.pragma('synchronous = FULL');
  if (safeMode === 'WAL') {
    db.pragma('wal_autocheckpoint = 200');
  }
  db.pragma(`temp_store = ${runtimeConstraints.sqliteTempStore}`);
  db.pragma(`cache_size = -${runtimeConstraints.sqlitePageCacheKB}`);
  db.pragma('mmap_size = 0');
  db.pragma(`journal_size_limit = ${runtimeConstraints.isLowMemoryMode ? 16777216 : 67108864}`);
  db.pragma('foreign_keys = ON');
}

function applyPendingDbSwapIfPresent(): void {
  const pendingSwapPath = `${DB_PATH}.pending_swap`;
  if (!fs.existsSync(pendingSwapPath)) return;
  try {
    if (fs.existsSync(`${DB_PATH}-wal`)) fs.unlinkSync(`${DB_PATH}-wal`);
    if (fs.existsSync(`${DB_PATH}-shm`)) fs.unlinkSync(`${DB_PATH}-shm`);
    if (fs.existsSync(`${DB_PATH}-journal`)) fs.unlinkSync(`${DB_PATH}-journal`);
    fs.renameSync(pendingSwapPath, DB_PATH);
    console.log('[SQLite] Applied rebuilt database swap cleanly on startup.');
  } catch (err: any) {
    console.warn('[SQLite] Pending database swap notice:', err?.message || err);
  }
}

export function verifyDbIntegrityQuick(targetDb: Database.Database | null): boolean {
  if (!targetDb) return false;
  try {
    targetDb.prepare('SELECT COUNT(*) AS cnt FROM sqlite_master').get();
    const res = targetDb.pragma('quick_check(1)', { simple: true });
    return String(res || '').trim().toLowerCase() === 'ok';
  } catch {
    return false;
  }
}

function removeVolatileShmFile(): void {
  const shmPath = `${DB_PATH}-shm`;
  try {
    if (fs.existsSync(shmPath)) {
      fs.unlinkSync(shmPath);
    }
  } catch {}
}

function pruneOldCorruptBackups(): void {
  try {
    if (!fs.existsSync(DATA_DIR)) return;
    const entries = fs.readdirSync(DATA_DIR, { withFileTypes: true });
    const corruptFiles = entries
      .filter((e) => e.isFile() && e.name.includes('.corrupt.'))
      .map((e) => {
        const full = path.join(DATA_DIR, e.name);
        let mtime = 0;
        try {
          mtime = fs.statSync(full).mtimeMs;
        } catch {}
        return { full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);

    for (let i = 1; i < corruptFiles.length; i++) {
      try {
        fs.unlinkSync(corruptFiles[i].full);
      } catch {}
    }

    for (const e of entries) {
      if (e.isFile() && (e.name.includes('.repaired.') || e.name.includes('.pre_restore.'))) {
        try {
          fs.unlinkSync(path.join(DATA_DIR, e.name));
        } catch {}
      }
    }
  } catch {}
}

function salvageSqliteDatabaseFile(): boolean {
  if (!fs.existsSync(DB_PATH)) return false;
  const ts = Date.now();
  const repairedPath = `${DB_PATH}.repaired.${ts}`;
  const corruptBackupPath = `${DB_PATH}.corrupt.${ts}`;
  let sourceDb: Database.Database | null = null;
  let destDb: Database.Database | null = null;

  try {
    sourceDb = new Database(DB_PATH, { timeout: 10000 });
    try {
      sourceDb.pragma('busy_timeout = 10000');
      sourceDb.pragma('mmap_size = 0');
    } catch {}

    // Strategy A: Clean VACUUM INTO when table B-trees are readable
    try {
      sourceDb.pragma('wal_checkpoint(PASSIVE)');
    } catch {}
    try {
      sourceDb.prepare('VACUUM INTO ?').run(repairedPath);
      const checkDb = new Database(repairedPath, { timeout: 10000 });
      const ok = verifyDbIntegrityQuick(checkDb);
      checkDb.close();
      if (ok) {
        try {
          sourceDb.close();
        } catch {}
        sourceDb = null;
        try {
          fs.renameSync(DB_PATH, corruptBackupPath);
        } catch {}
        for (const ext of ['-wal', '-shm', '-journal']) {
          try {
            if (fs.existsSync(`${DB_PATH}${ext}`)) fs.unlinkSync(`${DB_PATH}${ext}`);
          } catch {}
        }
        fs.renameSync(repairedPath, DB_PATH);
        pruneOldCorruptBackups();
        console.warn('[SQLite] Auto-salvaged database cleanly via VACUUM INTO.');
        return true;
      }
    } catch {}

    if (fs.existsSync(repairedPath)) {
      try {
        fs.unlinkSync(repairedPath);
      } catch {}
    }

    // Strategy B: Table-by-table rescue into a pristine new SQLite file with rebuilt schema & indexes
    destDb = new Database(repairedPath, { timeout: 20000 });
    applySafeDbPragmas(destDb);
    initSqliteSchemaInternal(destDb);

    let tables: Array<{ name: string }> = [];
    try {
      tables = sourceDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>;
    } catch {
      tables = [];
    }

    let copiedRows = 0;
    for (const t of tables) {
      const tableName = String(t.name || '').trim();
      if (!tableName || !/^[a-zA-Z0-9_]+$/.test(tableName)) continue;
      try {
        const destCols = (destDb.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>).map(
          (c) => c.name
        );
        const srcCols = (sourceDb.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>).map(
          (c) => c.name
        );
        const sharedCols = srcCols.filter((c) => destCols.includes(c));
        if (sharedCols.length === 0) continue;

        const colList = sharedCols.map((c) => `"${c}"`).join(', ');
        const placeholders = sharedCols.map(() => '?').join(', ');
        const insertStmt = destDb.prepare(
          `INSERT OR IGNORE INTO "${tableName}" (${colList}) VALUES (${placeholders})`
        );
        const selectIter = sourceDb.prepare(`SELECT ${colList} FROM "${tableName}"`).iterate() as IterableIterator<
          Record<string, any>
        >;

        let batch: any[][] = [];
        const flushBatch = destDb.transaction((rows: any[][]) => {
          for (const vals of rows) {
            insertStmt.run(...vals);
          }
        });

        try {
          for (const row of selectIter) {
            batch.push(sharedCols.map((c) => row[c]));
            if (batch.length >= 400) {
              flushBatch(batch);
              copiedRows += batch.length;
              batch = [];
            }
          }
        } catch {}

        if (batch.length > 0) {
          flushBatch(batch);
          copiedRows += batch.length;
        }
      } catch {}
    }

    try {
      destDb.pragma('wal_checkpoint(TRUNCATE)');
    } catch {}
    const destOk = verifyDbIntegrityQuick(destDb);
    destDb.close();
    destDb = null;

    if (sourceDb) {
      try {
        sourceDb.close();
      } catch {}
      sourceDb = null;
    }

    if (destOk) {
      try {
        fs.renameSync(DB_PATH, corruptBackupPath);
      } catch {}
      for (const ext of ['-wal', '-shm', '-journal']) {
        try {
          if (fs.existsSync(`${DB_PATH}${ext}`)) fs.unlinkSync(`${DB_PATH}${ext}`);
        } catch {}
      }
      fs.renameSync(repairedPath, DB_PATH);
      pruneOldCorruptBackups();
      console.warn(`[SQLite] Salvaged ${copiedRows} intact rows into a clean rebuilt SQLite database.`);
      return true;
    }
  } catch (err: any) {
    console.warn('[SQLite] Salvage attempt notice:', err?.message || err);
  } finally {
    if (destDb) {
      try {
        destDb.close();
      } catch {}
    }
    if (sourceDb) {
      try {
        sourceDb.close();
      } catch {}
    }
    if (fs.existsSync(repairedPath)) {
      try {
        fs.unlinkSync(repairedPath);
      } catch {}
    }
  }
  return false;
}

function openVerifiedDatabaseHandle(): Database.Database {
  const tryOpenAndVerify = (reindexFirst: boolean): Database.Database | null => {
    let candidate: Database.Database | null = null;
    try {
      candidate = new Database(DB_PATH, { timeout: 20000 });
      applySafeDbPragmas(candidate);
      if (reindexFirst) {
        try {
          candidate.exec('REINDEX;');
        } catch {}
        try {
          candidate.pragma('wal_checkpoint(TRUNCATE)');
        } catch {}
      }
      if (verifyDbIntegrityQuick(candidate)) {
        return candidate;
      }
      try {
        candidate.exec('REINDEX;');
        candidate.pragma('wal_checkpoint(TRUNCATE)');
      } catch {}
      if (verifyDbIntegrityQuick(candidate)) {
        console.warn('[SQLite] Repaired index/WAL consistency cleanly during open.');
        return candidate;
      }
      try {
        candidate.close();
      } catch {}
      return null;
    } catch {
      if (candidate) {
        try {
          candidate.close();
        } catch {}
      }
      return null;
    }
  };

  // Pass 1: Fast standard open + quick_check(1)
  const firstTry = tryOpenAndVerify(false);
  if (firstTry) return firstTry;

  // Pass 2: Close, clear volatile -shm hash cache (reconstructed safely from -wal), reopen + REINDEX
  console.warn('[SQLite] Startup integrity check failed; clearing volatile -shm cache and reindexing...');
  removeVolatileShmFile();
  const secondTry = tryOpenAndVerify(true);
  if (secondTry) return secondTry;

  // Pass 3: Salvage intact tables into a clean rebuilt DB
  console.warn('[SQLite] Persisting corruption detected on startup; salvaging intact database tables...');
  salvageSqliteDatabaseFile();

  const thirdTry = tryOpenAndVerify(false);
  if (thirdTry) return thirdTry;

  // Last resort: open directly so callers get a usable handle
  const fallback = new Database(DB_PATH, { timeout: 20000 });
  applySafeDbPragmas(fallback);
  return fallback;
}

function createRawDbInstance(): Database.Database {
  assertSqliteAllowed();
  ensurePersistentDataDir();
  applyPendingDbSwapIfPresent();
  seedPersistentVolumeIfNeeded(DATA_DIR);

  return openVerifiedDatabaseHandle();
}

/**
 * Safely checkpoints SQLite WAL changes to disk without blocking readers
 */
export function checkpointSqliteWal(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'PASSIVE'): void {
  if (!rawDbInstance || !isWalJournalMode(rawDbInstance)) return;
  try {
    rawDbInstance.pragma(`wal_checkpoint(${mode})`);
  } catch (err: any) {
    console.warn(`[SQLite] WAL checkpoint (${mode}) notice:`, err?.message);
  }
}

/**
 * Releases native SQLite page-cache and statement allocations back to the OS.
 */
export function shrinkSqliteMemory(aggressive = false): void {
  if (!rawDbInstance) return;
  try {
    rawDbInstance.pragma('shrink_memory');
    if (aggressive) {
      clearSqliteStatementCache(rawDbInstance);
      if (isWalJournalMode(rawDbInstance) && !rawDbInstance.inTransaction) {
        rawDbInstance.pragma('wal_checkpoint(PASSIVE)');
      }
    }
  } catch {}
}

/**
 * Ensures all performance, composite, expression, and partial indexes exist.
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
    // Phase 3 delta sync: changed-since lookups on upcoming_fixtures
    'CREATE INDEX IF NOT EXISTS idx_upcoming_updated_at ON upcoming_fixtures(updated_at)',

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

    // cache & archive timestamp indexes (fast window reads)
    'CREATE INDEX IF NOT EXISTS idx_match_odds_fetched_at ON match_odds_cache(fetched_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_pred_meas_calculated_at ON prediction_measurements_cache(calculated_at DESC)',
  ];
  for (const sql of statements) {
    try {
      target.exec(sql);
    } catch {}
  }
}

/**
 * Returns the current active raw SQLite database instance
 */
export function getSqliteDb(): Database.Database {
  assertSqliteAllowed();
  if (!rawDbInstance) {
    rawDbInstance = createRawDbInstance();
  }
  return rawDbInstance;
}

const MAX_CACHED_STATEMENTS_PER_DB = runtimeConstraints.isLowMemoryMode ? 64 : 200;
const STATEMENT_CACHE = new WeakMap<Database.Database, Map<string, Database.Statement>>();

export function clearSqliteStatementCache(targetDb?: Database.Database | null): void {
  const db = targetDb || rawDbInstance;
  if (db) {
    STATEMENT_CACHE.delete(db);
  }
}

let lastSilentReindexAt = 0;
let lastFullRebuildAt = 0;
let isRecoveringCorruptDb = false;
let activeTransactionDepth = 0;
const SILENT_REINDEX_COOLDOWN_MS = 5_000;
const FULL_REBUILD_COOLDOWN_MS = 15_000;

export function isSqliteMalformedError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || '').toLowerCase();
  const code = String((err as any)?.code || '').toUpperCase();
  return (
    msg.includes('database disk image is malformed') ||
    msg.includes('file is not a database') ||
    msg.includes('malformed database schema') ||
    code === 'SQLITE_CORRUPT' ||
    code === 'SQLITE_CORRUPT_INDEX' ||
    code === 'SQLITE_CORRUPT_VTAB' ||
    code === 'SQLITE_NOTADB'
  );
}

export function recoverCorruptSqliteDb(
  err?: unknown,
  options?: { forceRebuildIfNeeded?: boolean }
): boolean {
  if (!isSqliteEnabled() || isShuttingDownSqlite || isRecoveringCorruptDb) {
    return false;
  }
  if (err !== undefined && !isSqliteMalformedError(err)) {
    return false;
  }
  const now = Date.now();
  if (!options?.forceRebuildIfNeeded && now - lastSilentReindexAt < SILENT_REINDEX_COOLDOWN_MS) {
    return false;
  }

  isRecoveringCorruptDb = true;
  lastSilentReindexAt = now;

  try {
    // Step 1: In-place REINDEX + WAL checkpoint if handle is intact and outside a transaction
    if (rawDbInstance && !rawDbInstance.inTransaction) {
      try {
        clearSqliteStatementCache(rawDbInstance);
        rawDbInstance.exec('REINDEX;');
        rawDbInstance.pragma('wal_checkpoint(TRUNCATE)');
        if (verifyDbIntegrityQuick(rawDbInstance)) {
          console.warn('[SQLite] Recovered from malformed index/WAL via REINDEX + WAL checkpoint.');
          return true;
        }
      } catch {}
    }

    // Step 2: Close poisoned handle, clear volatile -shm index cache, reopen & verify
    try {
      if (rawDbInstance) {
        clearSqliteStatementCache(rawDbInstance);
        if (rawDbInstance.inTransaction) {
          try {
            rawDbInstance.exec('ROLLBACK');
          } catch {}
        }
        try {
          rawDbInstance.close();
        } catch {}
        rawDbInstance = null;
      }
      isSchemaInitialized = false;
      removeVolatileShmFile();

      const reopened = new Database(DB_PATH, { timeout: 20000 });
      applySafeDbPragmas(reopened);
      try {
        reopened.exec('REINDEX;');
        reopened.pragma('wal_checkpoint(TRUNCATE)');
      } catch {}

      if (verifyDbIntegrityQuick(reopened)) {
        rawDbInstance = reopened;
        console.warn('[SQLite] Recovered cleanly by reopening DB and rebuilding volatile WAL-index (-shm).');
        return true;
      }
      try {
        reopened.close();
      } catch {}
    } catch {}

    // Step 3: Full table-by-table salvage rebuild (rate-limited)
    if (options?.forceRebuildIfNeeded || now - lastFullRebuildAt >= FULL_REBUILD_COOLDOWN_MS) {
      lastFullRebuildAt = now;
      if (salvageSqliteDatabaseFile()) {
        const rebuilt = new Database(DB_PATH, { timeout: 20000 });
        applySafeDbPragmas(rebuilt);
        if (verifyDbIntegrityQuick(rebuilt)) {
          rawDbInstance = rebuilt;
          isSchemaInitialized = false;
          return true;
        }
        try {
          rebuilt.close();
        } catch {}
      }
    }
    return false;
  } finally {
    isRecoveringCorruptDb = false;
  }
}

export function trySilentSqliteReindexOnMalformed(err: unknown): boolean {
  return recoverCorruptSqliteDb(err);
}

function getCachedStatementMap(db: Database.Database): Map<string, Database.Statement> {
  let map = STATEMENT_CACHE.get(db);
  if (!map) {
    map = new Map<string, Database.Statement>();
    STATEMENT_CACHE.set(db, map);
  }
  return map;
}

const prepareRawStmt = (sql: string): Database.Statement => {
  const db = getSqliteDb();
  const stmtCache = getCachedStatementMap(db);
  const cached = stmtCache.get(sql);
  if (cached) {
    return cached;
  }
  const stmt = db.prepare(sql);
  if (stmtCache.size >= MAX_CACHED_STATEMENTS_PER_DB) {
    const firstKey = stmtCache.keys().next().value;
    if (firstKey !== undefined) stmtCache.delete(firstKey);
  }
  stmtCache.set(sql, stmt);
  return stmt;
};

const prepareFn = (sql: string): Database.Statement => {
  let activeStmt = prepareRawStmt(sql);
  const wrappedMethods = new Set(['get', 'all', 'run', 'iterate']);

  return new Proxy(activeStmt, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && wrappedMethods.has(prop)) {
        return (...args: any[]) => {
          try {
            const current = prepareRawStmt(sql);
            activeStmt = current;
            return (current as any)[prop](...args);
          } catch (err: any) {
            if (
              activeTransactionDepth === 0 &&
              !rawDbInstance?.inTransaction &&
              !isRecoveringCorruptDb &&
              isSqliteMalformedError(err) &&
              recoverCorruptSqliteDb(err)
            ) {
              if (!isSchemaInitialized && !isInitializingSchema && sqliteManualEnabled && !isShuttingDownSqlite) {
                initSqliteSchema();
              }
              const freshStmt = prepareRawStmt(sql);
              activeStmt = freshStmt;
              return (freshStmt as any)[prop](...args);
            }
            throw err;
          }
        };
      }
      const value = Reflect.get(activeStmt || target, prop, receiver);
      if (typeof value === 'function') {
        return value.bind(activeStmt || target);
      }
      return value;
    },
  });
};

const transactionFn = (fn: (...args: any[]) => any) => {
  const invokeTx = (mode: 'default' | 'deferred' | 'immediate' | 'exclusive', args: any[]) => {
    const runOnce = () => {
      const db = getSqliteDb();
      const baseTx = db.transaction(fn);
      const runner = mode === 'default' ? baseTx : baseTx[mode];
      activeTransactionDepth++;
      try {
        return runner(...args);
      } finally {
        activeTransactionDepth = Math.max(0, activeTransactionDepth - 1);
      }
    };

    try {
      return runOnce();
    } catch (err: any) {
      if (
        activeTransactionDepth === 0 &&
        !rawDbInstance?.inTransaction &&
        !isRecoveringCorruptDb &&
        isSqliteMalformedError(err) &&
        recoverCorruptSqliteDb(err)
      ) {
        if (!isSchemaInitialized && !isInitializingSchema && sqliteManualEnabled && !isShuttingDownSqlite) {
          initSqliteSchema();
        }
        return runOnce();
      }
      throw err;
    }
  };

  const wrapper = ((...args: any[]) => invokeTx('default', args)) as Database.Transaction<any>;
  wrapper.default = (...args: any[]) => invokeTx('default', args);
  wrapper.deferred = (...args: any[]) => invokeTx('deferred', args);
  wrapper.immediate = (...args: any[]) => invokeTx('immediate', args);
  wrapper.exclusive = (...args: any[]) => invokeTx('exclusive', args);
  return wrapper;
};

/**
 * Proxy wrapper for sqliteDb (handles lazy schema init, cached prepared statements, and transactions)
 */
export const sqliteDb: Database.Database = new Proxy({} as any, {
  get(_target, prop, receiver) {
    if (!isSchemaInitialized && !isInitializingSchema && sqliteManualEnabled && !isShuttingDownSqlite) {
      initSqliteSchema();
    }
    if (prop === 'prepare') {
      return prepareFn;
    }
    if (prop === 'transaction') {
      return transactionFn;
    }
    if (prop === 'exec') {
      return (sql: string) => {
        try {
          return getSqliteDb().exec(sql);
        } catch (err: any) {
          if (
            activeTransactionDepth === 0 &&
            !rawDbInstance?.inTransaction &&
            !isRecoveringCorruptDb &&
            isSqliteMalformedError(err) &&
            recoverCorruptSqliteDb(err)
          ) {
            return getSqliteDb().exec(sql);
          }
          throw err;
        }
      };
    }
    const db = getSqliteDb();
    const value = Reflect.get(db, prop, receiver);
    if (typeof value === 'function') {
      return value.bind(db);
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
      most_likely_outcome_json TEXT,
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

    -- FULL SYNC SPEED — M1 (2027-01-02): "never met" H2H markers. One
    -- tiny row per team pair whose df_hh_1_ feed was successfully
    -- fetched and proved empty (no meetings, no supplement), so later
    -- syncs skip re-fetching the pair until the 7-day TTL lapses or
    -- the teams play each other. pair_key is order-insensitive
    -- (sorted normalized team names); marked_at is epoch ms. See
    -- db.ts saveNeverMetH2HMarker / getNeverMetH2HMarker.
    CREATE TABLE IF NOT EXISTS h2h_never_met_markers (
      pair_key TEXT PRIMARY KEY,
      home_team TEXT NOT NULL,
      away_team TEXT NOT NULL,
      marked_at INTEGER NOT NULL
    );

    -- FULL SYNC SPEED — U2 (2027-01-02): "empty shots" markers. One
    -- tiny row per finished match whose df_st_1_ feed was
    -- successfully fetched and proved empty (no shot data) or 404'd,
    -- so later syncs skip re-fetching it until the 7-day TTL lapses
    -- or shot data lands for the match (the write path clears the
    -- marker). match_id is the cleaned Flashscore id; marked_at is
    -- epoch ms. See db.ts saveEmptyShotsMarker / getEmptyShotsMarker.
    CREATE TABLE IF NOT EXISTS shots_empty_markers (
      match_id TEXT PRIMARY KEY,
      marked_at INTEGER NOT NULL
    );

    -- FULL SYNC SPEED — U4 (2027-01-02): "archive attempted, 0 new
    -- matches" markers. One tiny row per league whose archive crawl
    -- succeeded but found nothing new to the DB, so later syncs skip
    -- re-crawling it until the 7-day TTL lapses or its historical
    -- count grows (hist_count at mark time, for the caller's
    -- invalidation check). league_code is lower-cased; marked_at is
    -- epoch ms. See db.ts saveArchiveEmptyMarker /
    -- getArchiveEmptyMarker.
    CREATE TABLE IF NOT EXISTS archive_empty_markers (
      league_code TEXT PRIMARY KEY,
      hist_count INTEGER NOT NULL,
      marked_at INTEGER NOT NULL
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

    -- ARCHIVAL: verbatim raw feeds were dropped (minimal-SQLite v5):
    -- everything the engine needs lives in the parsed tables, and the
    -- raw text is re-fetched live when a reader needs it. The table is
    -- dropped by the v5 schema-hygiene migration for existing DBs.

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

    -- Checkpointed Full Sync chunks (2026-12-31, research recommendation
    -- #2): one row per chunk of a sync job's lane. A chunk is a
    -- deterministic slice of the lane's work — 20-50 fixtures, or a
    -- group of leagues — identified by (job_id, lane, chunk_key), where
    -- chunk_key is the chunk's index in the lane's deterministically
    -- sorted plan and item_ids_json is the exact item list, so a resumed
    -- job can tell whether a done chunk still matches the plan. Status
    -- is pending -> running -> done, or failed (retryable after
    -- next_run_at, with backoff) -> dead (exhausted attempts; retried
    -- by the NEXT job's fresh plan, never silently dropped). A chunk
    -- stuck in running whose heartbeat is stale is reclaimable — that
    -- is how a watchdog-aborted job resumes without re-running done
    -- chunks. Chunk data + checkpoint are NOT in one transaction here
    -- (the lane functions write through their own upserts); instead
    -- every lane write is an idempotent upsert by natural key, so
    -- re-running an interrupted chunk is safe and a no-op when nothing
    -- changed. Created by the schema init (idempotent, no version key
    -- — the schema_hygiene_version key stays at v7).
    CREATE TABLE IF NOT EXISTS sync_chunks (
      job_id TEXT NOT NULL,
      lane TEXT NOT NULL,
      chunk_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      priority INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      item_count INTEGER NOT NULL DEFAULT 0,
      item_ids_json TEXT,
      result_json TEXT,
      error TEXT,
      next_run_at INTEGER,
      heartbeat_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (job_id, lane, chunk_key)
    );
    CREATE INDEX IF NOT EXISTS idx_sync_chunks_job_lane ON sync_chunks(job_id, lane, status, priority);
    CREATE INDEX IF NOT EXISTS idx_sync_chunks_created ON sync_chunks(created_at);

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
  ensureDeltaSyncSchema(targetDb);
  ensurePerformanceIndexes(targetDb);
}

/**
 * Safely migrates user-facing and delta-synced tables to include numeric Unix-ms
 * change-tracking timestamps and nullable soft-delete tombstones (`deleted_at`).
 * Tables that already store an ISO TEXT `updated_at` column keep it untouched for
 * backwards compatibility and receive `sync_updated_at` (INTEGER Unix ms) instead.
 */
export function ensureDeltaSyncSchema(dbInstance?: Database.Database): void {
  const db = dbInstance || sqliteDb;
  if (!db) return;

  const nowMs = Date.now();
  const tableConfigs: Array<{
    table: string;
    tsColumn: 'updated_at' | 'sync_updated_at';
    backfillIsoCol?: string;
    indexName: string;
    deletedIndexName: string;
  }> = [
    {
      table: 'bets',
      tsColumn: 'updated_at',
      backfillIsoCol: 'placed_at',
      indexName: 'idx_bets_updated_at',
      deletedIndexName: 'idx_bets_deleted_at',
    },
    {
      table: 'app_settings',
      tsColumn: 'updated_at',
      indexName: 'idx_app_settings_updated_at',
      deletedIndexName: 'idx_app_settings_deleted_at',
    },
    {
      table: 'featured_tip_legs',
      tsColumn: 'updated_at',
      backfillIsoCol: 'created_at',
      indexName: 'idx_featured_legs_updated_at',
      deletedIndexName: 'idx_featured_legs_deleted_at',
    },
    {
      table: 'featured_accumulators',
      tsColumn: 'updated_at',
      backfillIsoCol: 'created_at',
      indexName: 'idx_featured_accas_updated_at',
      deletedIndexName: 'idx_featured_accas_deleted_at',
    },
    {
      table: 'league_standings',
      tsColumn: 'sync_updated_at',
      backfillIsoCol: 'updated_at',
      indexName: 'idx_league_standings_sync_ts',
      deletedIndexName: 'idx_league_standings_deleted_at',
    },
    {
      table: 'league_performance_rankings',
      tsColumn: 'sync_updated_at',
      backfillIsoCol: 'updated_at',
      indexName: 'idx_lpr_sync_ts',
      deletedIndexName: 'idx_lpr_deleted_at',
    },
  ];

  for (const cfg of tableConfigs) {
    try {
      const cols = db.prepare(`PRAGMA table_info(${cfg.table})`).all() as Array<{ name: string; type?: string }>;
      if (!cols || cols.length === 0) continue;
      const colNames = new Set(cols.map((c) => c.name));

      if (!colNames.has(cfg.tsColumn)) {
        db.exec(`ALTER TABLE ${cfg.table} ADD COLUMN ${cfg.tsColumn} INTEGER NOT NULL DEFAULT 0;`);
        if (cfg.backfillIsoCol && colNames.has(cfg.backfillIsoCol)) {
          db.prepare(
            `UPDATE ${cfg.table}
             SET ${cfg.tsColumn} = COALESCE(
               CAST(strftime('%s', ${cfg.backfillIsoCol}) AS INTEGER) * 1000,
               ?
             )
             WHERE ${cfg.tsColumn} IS NULL OR ${cfg.tsColumn} = 0`
          ).run(nowMs);
        } else {
          db.prepare(
            `UPDATE ${cfg.table} SET ${cfg.tsColumn} = ? WHERE ${cfg.tsColumn} IS NULL OR ${cfg.tsColumn} = 0`
          ).run(nowMs);
        }
      } else {
        db.prepare(
          `UPDATE ${cfg.table} SET ${cfg.tsColumn} = ? WHERE ${cfg.tsColumn} IS NULL OR ${cfg.tsColumn} = 0`
        ).run(nowMs);
      }

      if (!colNames.has('deleted_at')) {
        db.exec(`ALTER TABLE ${cfg.table} ADD COLUMN deleted_at INTEGER;`);
      }

      db.exec(`CREATE INDEX IF NOT EXISTS ${cfg.indexName} ON ${cfg.table}(${cfg.tsColumn});`);
      db.exec(`CREATE INDEX IF NOT EXISTS ${cfg.deletedIndexName} ON ${cfg.table}(deleted_at);`);
    } catch (err: any) {
      console.warn(`[SQLite] Delta-sync migration note for ${cfg.table}:`, err?.message || err);
    }
  }

  // Phase 3 delta sync: tombstones for fixtures deleted row-by-row, so
  // GET /api/fixtures/delta can report them as removedIds. Bulk wipes
  // (clearAllData) record the '__ALL__' sentinel instead — a delta whose
  // `since` predates a wipe must do a full refresh. Rows are pruned by the
  // delta reader (older than the 24 h delta window).
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS fixture_deletions (
      id TEXT PRIMARY KEY,
      deleted_at INTEGER NOT NULL
    );`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_fixture_deletions_ts ON fixture_deletions(deleted_at);');
  } catch (err: any) {
    console.warn('[SQLite] Delta-sync migration note for fixture_deletions:', err?.message || err);
  }
}

/** Sentinel id in `fixture_deletions` meaning "every fixture was wiped". */
export const FIXTURE_DELETIONS_WIPE_SENTINEL = '__ALL__';

/**
 * Records fixture deletions as delta tombstones (Phase 3). Callers pass the
 * ids they just deleted from `upcoming_fixtures`; the wipe sentinel is
 * recorded by passing `FIXTURE_DELETIONS_WIPE_SENTINEL`.
 */
export function recordFixtureDeletions(
  dbInstance: Database.Database | null | undefined,
  ids: string[],
  deletedAtMs: number = Date.now()
): void {
  const target = dbInstance || sqliteDb;
  if (!target || !ids || ids.length === 0) return;
  try {
    const stmt = target.prepare(
      'INSERT OR REPLACE INTO fixture_deletions (id, deleted_at) VALUES (?, ?)'
    );
    const run = target.transaction((list: string[]) => {
      for (const id of list) {
        if (typeof id === 'string' && id.length > 0) stmt.run(id, deletedAtMs);
      }
    });
    run(ids);
  } catch {}
}

// ---------------------------------------------------------------------------
// Minimal-SQLite footprint (v5, 2026-12-30): prune feed-derived data that
// lives outside the engine's retention window, so the DB stops growing
// without bound. Everything pruned here is outside the universe cutoff
// (previous season start or 2 years ago, whichever is earlier), which is
// the same window every engine read already uses — so no feature loses
// data it can still consume. Opening/closing odds are never dropped; the
// `predictions` table (the evaluation record) is never pruned.
// ---------------------------------------------------------------------------

export interface FeedPruneStats {
  scrapedBlobsNulled: number;
  upcomingDeleted: number;
  oddsSlimmed: number;
  measurementsDeleted: number;
}

/** Odds fields that survive slimming: every scalar market, opening and
 * closing lines, steam deltas and timestamps. Dropped are the bulky
 * derived blobs (marketOddsByKey, correctScores, topCorrectScores) and
 * the implied probabilities, which are all recomputable from the odds.
 * A later re-fetch re-populates the full object via mergeOddsLineMovement,
 * so slimming is reversible. */
const SLIM_ODDS_KEEP_KEYS = new Set([
  'provider',
  'homeOdds', 'drawOdds', 'awayOdds',
  'dc1XOdds', 'dc12Odds', 'dcX2Odds',
  'dnbHomeOdds', 'dnbAwayOdds',
  'over15Odds', 'under15Odds', 'over25Odds', 'under25Odds',
  'over35Odds', 'under35Odds', 'over45Odds', 'under45Odds',
  'bttsYesOdds', 'bttsNoOdds',
  'openingHomeOdds', 'openingDrawOdds', 'openingAwayOdds', 'openingOver25Odds',
  'closingHomeOdds', 'closingDrawOdds', 'closingAwayOdds', 'closingOver25Odds',
  'steamDeltaHome', 'steamDeltaOver25',
  'oddsUpdatedAt', 'oddsCapturedAt', 'oddsAgeMinutes',
]);

/**
 * Slims a stored Melbet odds JSON to the fields above. Returns the
 * slimmed JSON, the original when nothing can be dropped, or null when
 * the input is not a parseable object (caller keeps the original).
 */
export function slimMatchOddsJson(oddsJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(oddsJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const slimmed: Record<string, unknown> = {};
  let dropped = false;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (SLIM_ODDS_KEEP_KEYS.has(key)) slimmed[key] = value;
    else dropped = true;
  }
  if (!dropped) return oddsJson;
  return JSON.stringify(slimmed);
}

/** SQL guard: true when a fixture id belongs to a still-live fixture
 * (scheduled/live in upcoming_fixtures, or an upcoming prediction), so
 * the prune never touches data the serving path still needs. The id
 * variants mirror the ones the codebase already uses everywhere
 * (clean id, fs_ / mb_ prefixes, flashscore_id). */
function liveFixtureGuardSql(tableAlias: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM upcoming_fixtures u
    WHERE UPPER(COALESCE(u.status, 'SCHEDULED')) IN ('SCHEDULED', 'LIVE')
      AND (u.id = ${tableAlias}.fixture_id
        OR u.id = 'fs_' || ${tableAlias}.fixture_id
        OR u.id = 'mb_' || ${tableAlias}.fixture_id
        OR u.flashscore_id = ${tableAlias}.fixture_id)
  ) AND NOT EXISTS (
    SELECT 1 FROM predictions p
    WHERE p.match_state = 'upcoming'
      AND (p.fixture_id = ${tableAlias}.fixture_id
        OR p.fixture_id = 'fs_' || ${tableAlias}.fixture_id
        OR p.fixture_id = 'mb_' || ${tableAlias}.fixture_id)
  )`;
}

/**
 * Prunes feed-derived data outside the universe retention window.
 * Safe to run repeatedly: after the first run it deletes ~0 rows.
 * Never VACUUMs — callers decide that separately (the one-time v5
 * migration does; the recurring run does not, so freed pages are
 * simply reused by later inserts). Each step is independent: one
 * failing step logs and the rest still run.
 */
export function pruneStaleFeedData(
  dbInstance: Database.Database | null | undefined,
  nowMs: number = Date.now()
): FeedPruneStats {
  const stats: FeedPruneStats = {
    scrapedBlobsNulled: 0,
    upcomingDeleted: 0,
    oddsSlimmed: 0,
    measurementsDeleted: 0,
  };
  const target = dbInstance || sqliteDb;
  if (!target) return stats;
  const cutoff = getUniverseCutoffDate(nowMs);
  const slimBeforeIso = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();

  // 1. Shot/stats blobs for finished scraped matches older than the
  // window. Rows stay (scores/status are still used by settlement);
  // only the JSON blobs go. The shot data they carry is already folded
  // into historical_matches (hs/as/hst/ast) for in-window matches.
  try {
    const res = target
      .prepare(
        `UPDATE flashscore_scraped_matches
         SET information_json = NULL, statistics_json = NULL
         WHERE UPPER(COALESCE(status, '')) = 'FINISHED'
           AND match_date < ?
           AND (information_json IS NOT NULL OR statistics_json IS NOT NULL)`
      )
      .run(cutoff);
    stats.scrapedBlobsNulled = Number(res.changes || 0);
  } catch (err: any) {
    console.warn('[SQLite] Feed prune: scraped-blob step failed:', err?.message);
  }

  // 2. Stale served fixtures: terminal rows older than the window.
  // Tombstones are recorded so Phase 3 delta clients drop them.
  try {
    const stale = target
      .prepare(
        `SELECT id FROM upcoming_fixtures
         WHERE UPPER(COALESCE(status, '')) IN ('FINISHED', 'CANCELLED', 'POSTPONED')
           AND match_date < ?`
      )
      .all(cutoff) as Array<{ id: string }>;
    const ids = stale.map((r) => String(r.id || '')).filter(Boolean);
    if (ids.length > 0) {
      const delStmt = target.prepare('DELETE FROM upcoming_fixtures WHERE id = ?');
      const runDelete = target.transaction((list: string[]) => {
        for (const id of list) delStmt.run(id);
      });
      for (let i = 0; i < ids.length; i += 400) {
        runDelete(ids.slice(i, i + 400));
      }
      recordFixtureDeletions(target, ids, nowMs);
      stats.upcomingDeleted = ids.length;
    }
  } catch (err: any) {
    console.warn('[SQLite] Feed prune: stale-fixtures step failed:', err?.message);
  }

  // 3. Slim odds rows fetched >30 days ago (and not for a live fixture):
  // drop the bulky derived blobs, keep opening/closing/scalar odds.
  try {
    const rows = target
      .prepare(
        `SELECT fixture_id, odds_json FROM match_odds_cache
         WHERE fetched_at < ?
           AND ${liveFixtureGuardSql('match_odds_cache')}`
      )
      .all(slimBeforeIso) as Array<{ fixture_id: string; odds_json: string }>;
    const updateStmt = target.prepare(
      'UPDATE match_odds_cache SET odds_json = ? WHERE fixture_id = ?'
    );
    let slimmed = 0;
    const runSlim = target.transaction((list: Array<{ fixture_id: string; odds_json: string }>) => {
      for (const row of list) {
        const slim = slimMatchOddsJson(row.odds_json);
        if (slim && slim !== row.odds_json) {
          updateStmt.run(slim, row.fixture_id);
          slimmed += 1;
        }
      }
    });
    if (rows.length > 0) runSlim(rows);
    stats.oddsSlimmed = slimmed;
  } catch (err: any) {
    console.warn('[SQLite] Feed prune: odds-slim step failed:', err?.message);
  }

  // 4. H2H measurement cache rows calculated before the window (and not
  // for a live fixture). The prediction batch re-derives H2H on demand
  // (measurement cache → live fetch), so deleting them only costs a
  // re-fetch, never a feature.
  try {
    const res = target
      .prepare(
        `DELETE FROM prediction_measurements_cache
         WHERE calculated_at < ?
           AND ${liveFixtureGuardSql('prediction_measurements_cache')}`
      )
      .run(cutoff);
    stats.measurementsDeleted = Number(res.changes || 0);
  } catch (err: any) {
    console.warn('[SQLite] Feed prune: measurements step failed:', err?.message);
  }

  return stats;
}

/**
 * Runs VACUUM once, guarded: skipped when the DB is tiny (nothing to
 * gain) or when the volume does not have at least 2x the DB size free
 * (VACUUM rebuilds the file into a temp copy). A failure only logs —
 * the prune that ran before it already stands.
 */
export function vacuumSqliteIfSafe(
  dbInstance: Database.Database | null | undefined
): boolean {
  const target = dbInstance || sqliteDb;
  if (!target) return false;
  try {
    if (!fs.existsSync(DB_PATH)) return false;
    const dbMB = fs.statSync(DB_PATH).size / (1024 * 1024);
    if (dbMB < 1) return false;
    let freeMB = Number.POSITIVE_INFINITY;
    try {
      const usage = getPersistentVolumeUsage({ forceFresh: true });
      freeMB = usage.volumeLimitMB * (1 - (usage.usagePct || 0) / 100);
    } catch {}
    if (freeMB < dbMB * 2) {
      console.warn(
        `[SQLite] VACUUM skipped: only ${freeMB.toFixed(0)} MB free on the volume for a ${dbMB.toFixed(1)} MB database (needs ${(
          dbMB * 2
        ).toFixed(0)} MB).`
      );
      return false;
    }
    target.exec('VACUUM');
    console.log(`[SQLite] VACUUM complete (was ${dbMB.toFixed(1)} MB).`);
    return true;
  } catch (err: any) {
    console.warn('[SQLite] VACUUM failed (prune still stands):', err?.message);
    return false;
  }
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
      { name: 'most_likely_outcome_json', type: 'TEXT' },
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

function runSqliteSchemaMigrations(db: Database.Database): void {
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
  } catch (err: any) {
    if (isSqliteMalformedError(err)) throw err;
  }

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
    if (isSqliteMalformedError(migErr)) throw migErr;
    console.warn('[SQLite] Migration note for league_standings:', migErr?.message);
  }

  // Schema Migration: Handle transition to unified predictions table
  try {
    const tableCheck = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='predictions'").get();
    if (!tableCheck) {
      console.log('[SQLite] Creating unified predictions table and migrating data if possible...');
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
    if (isSqliteMalformedError(migErr)) throw migErr;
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
  } catch (err: any) {
    if (isSqliteMalformedError(err)) throw err;
  }

  // Ensure league_volatility has dixon_coles_rho column
  try {
    const volCols = db.prepare("PRAGMA table_info(league_volatility)").all() as any[];
    if (!volCols.some((c) => c.name === 'dixon_coles_rho')) {
      db.exec("ALTER TABLE league_volatility ADD COLUMN dixon_coles_rho REAL;");
    }
  } catch (err: any) {
    if (isSqliteMalformedError(err)) throw err;
  }

  // Ensure delta-sync timestamps and soft-delete columns exist on existing databases
  ensureDeltaSyncSchema(db);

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
  } catch (err: any) {
    if (isSqliteMalformedError(err)) throw err;
  }

  // Ensure bets table has user_id column and index for multi-user ownership
  try {
    const betCols = db.prepare("PRAGMA table_info(bets)").all() as any[];
    if (!betCols.some((c) => c.name === 'user_id')) {
      db.exec("ALTER TABLE bets ADD COLUMN user_id TEXT;");
    }
    db.exec("CREATE INDEX IF NOT EXISTS idx_bets_user ON bets(user_id, placed_at DESC);");
  } catch (err: any) {
    if (isSqliteMalformedError(err)) throw err;
  }

  // Ensure default engine_settings row exists in app_settings
  try {
    db.prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('engine_settings', ?)").run(
      JSON.stringify(DEFAULT_ENGINE_SETTINGS)
    );
  } catch (err: any) {
    if (isSqliteMalformedError(err)) throw err;
  }

  // Version-gated one-time legacy data purge so warm/persistent volume reboots avoid full-table LIKE scans
  const SCHEMA_HYGIENE_VERSION = 'v4_20261228';
  try {
    const hygieneRow = db
      .prepare("SELECT value FROM app_settings WHERE key = 'schema_hygiene_version' LIMIT 1")
      .get() as { value?: string } | undefined;
    if (hygieneRow?.value !== SCHEMA_HYGIENE_VERSION) {
      db.exec(`
        -- Purge synthetic / fake betting specials and placeholders only (real Melbet football leagues are kept)
        DELETE FROM upcoming_fixtures WHERE lower(home_team) IN ('home', 'away', 'home team', 'away team') OR lower(away_team) IN ('home', 'away', 'home team', 'away team') OR lower(home_team) LIKE '%special bets%' OR lower(away_team) LIKE '%special bets%' OR lower(home_team) LIKE '%statistics%' OR lower(away_team) LIKE '%statistics%' OR lower(home_team) = lower(away_team);
        DELETE FROM predictions WHERE lower(home_team) IN ('home', 'away', 'home team', 'away team') OR lower(away_team) IN ('home', 'away', 'home team', 'away team') OR lower(home_team) LIKE '%special bets%' OR lower(away_team) LIKE '%special bets%' OR lower(home_team) LIKE '%statistics%' OR lower(away_team) LIKE '%statistics%' OR lower(home_team) = lower(away_team);

        DELETE FROM match_odds_cache WHERE odds_json NOT LIKE '%"provider":"MELBET"%';
        UPDATE upcoming_fixtures SET market_odds_json = NULL WHERE market_odds_json IS NOT NULL AND market_odds_json NOT LIKE '%"provider":"MELBET"%';
      `);
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('schema_hygiene_version', ?)").run(
        SCHEMA_HYGIENE_VERSION
      );
    }
  } catch (hygieneErr: any) {
    if (isSqliteMalformedError(hygieneErr)) throw hygieneErr;
    console.warn('[SQLite] Schema hygiene note:', hygieneErr?.message);
  }

  // Minimal-SQLite v5 (2026-12-30): drop the verbatim raw-feed table,
  // prune feed-derived data outside the universe retention window, and
  // VACUUM once so the file actually shrinks (deletes alone do not).
  // Runs once per database, at boot, before any sync or prediction
  // batch starts — so no VACUUM can run concurrently with one.
  const MINIMAL_SQLITE_VERSION = 'v5_20261230_minimal_sqlite';
  try {
    const v5Row = db
      .prepare("SELECT value FROM app_settings WHERE key = 'schema_hygiene_version' LIMIT 1")
      .get() as { value?: string } | undefined;
    if (v5Row?.value !== MINIMAL_SQLITE_VERSION) {
      db.exec('DROP TABLE IF EXISTS raw_feed_data;');
      db.exec('DROP INDEX IF EXISTS idx_raw_feed_scraped_at;');
      const stats = pruneStaleFeedData(db);
      console.log('[SQLite] Minimal-SQLite v5 migration: dropped raw_feed_data, pruned', JSON.stringify(stats));
      vacuumSqliteIfSafe(db);
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('schema_hygiene_version', ?)").run(
        MINIMAL_SQLITE_VERSION
      );
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('last_feed_prune_at', ?)").run(
        String(Date.now())
      );
    }
  } catch (migErr: any) {
    if (isSqliteMalformedError(migErr)) throw migErr;
    console.warn('[SQLite] Minimal-SQLite v5 migration note:', migErr?.message);
  }

  // Best-pick fix 3 (v6, 2026-12-30): rename the misnamed
  // upcoming_fixtures.best_value_market_json column — it always stored the
  // most-likely outcome (MLO), not the best-value bet. All code now reads
  // most_likely_outcome_json. Guarded and idempotent: the ensure-columns
  // step above may already have added the new column on an old database,
  // in which case values are copied over and the legacy column is dropped
  // (best effort — a leftover legacy column is harmless, nothing reads it).
  const BEST_PICK_COLUMN_VERSION = 'v6_20261230_most_likely_outcome_json';
  try {
    const v6Row = db
      .prepare("SELECT value FROM app_settings WHERE key = 'schema_hygiene_version' LIMIT 1")
      .get() as { value?: string } | undefined;
    if (v6Row?.value !== BEST_PICK_COLUMN_VERSION) {
      const cols = db.prepare('PRAGMA table_info(upcoming_fixtures)').all() as Array<{ name: string }>;
      const colNames = new Set(cols.map((c) => c.name));
      const hasOld = colNames.has('best_value_market_json');
      const hasNew = colNames.has('most_likely_outcome_json');
      if (hasOld && !hasNew) {
        db.exec('ALTER TABLE upcoming_fixtures RENAME COLUMN best_value_market_json TO most_likely_outcome_json;');
        console.log('[SQLite] Best-pick v6 migration: renamed best_value_market_json -> most_likely_outcome_json');
      } else if (hasOld && hasNew) {
        db.exec(
          "UPDATE upcoming_fixtures SET most_likely_outcome_json = best_value_market_json WHERE most_likely_outcome_json IS NULL AND best_value_market_json IS NOT NULL;"
        );
        try {
          db.exec('ALTER TABLE upcoming_fixtures DROP COLUMN best_value_market_json;');
        } catch (dropErr: any) {
          console.warn('[SQLite] Best-pick v6 migration note: legacy column left in place:', dropErr?.message);
        }
        console.log('[SQLite] Best-pick v6 migration: copied MLO values to most_likely_outcome_json');
      }
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('schema_hygiene_version', ?)").run(
        BEST_PICK_COLUMN_VERSION
      );
    }
  } catch (migErr: any) {
    if (isSqliteMalformedError(migErr)) throw migErr;
    console.warn('[SQLite] Best-pick v6 migration note:', migErr?.message);
  }

  // Fair-odds removal (v7, 2026-12-31): drop the fair_odds columns from
  // featured_tip_legs and melbet_value_edge_recommendations. The feature
  // is gone from the app entirely — no code computes, stores, or displays
  // synthesised 1 / probability odds anymore — so the columns are dead
  // weight. Guarded and idempotent, best effort: a leftover column is
  // harmless, nothing reads it.
  const REMOVE_FAIR_ODDS_VERSION = 'v7_20261231_remove_fair_odds';
  try {
    const v7Row = db
      .prepare("SELECT value FROM app_settings WHERE key = 'schema_hygiene_version' LIMIT 1")
      .get() as { value?: string } | undefined;
    if (v7Row?.value !== REMOVE_FAIR_ODDS_VERSION) {
      for (const table of ['featured_tip_legs', 'melbet_value_edge_recommendations']) {
        const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        if (cols.some((c) => c.name === 'fair_odds')) {
          try {
            db.exec(`ALTER TABLE ${table} DROP COLUMN fair_odds;`);
            console.log(`[SQLite] Fair-odds v7 migration: dropped fair_odds from ${table}`);
          } catch (dropErr: any) {
            console.warn(`[SQLite] Fair-odds v7 migration note: ${table} column left in place:`, dropErr?.message);
          }
        }
      }
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('schema_hygiene_version', ?)")
        .run(REMOVE_FAIR_ODDS_VERSION);
    }
  } catch (migErr: any) {
    if (isSqliteMalformedError(migErr)) throw migErr;
    console.warn('[SQLite] Fair-odds v7 migration note:', migErr?.message);
  }

  // Recurring feed prune (no VACUUM): at most once per 24h, at boot.
  // Freed pages are reused by later inserts, so the file stays bounded
  // without paying for a VACUUM on every boot.
  try {
    const lastRow = db
      .prepare("SELECT value FROM app_settings WHERE key = 'last_feed_prune_at' LIMIT 1")
      .get() as { value?: string } | undefined;
    const lastPruneMs = Number(lastRow?.value || 0);
    if (!Number.isFinite(lastPruneMs) || Date.now() - lastPruneMs > 24 * 60 * 60 * 1000) {
      const stats = pruneStaleFeedData(db);
      const totalChanged =
        stats.scrapedBlobsNulled + stats.upcomingDeleted + stats.oddsSlimmed + stats.measurementsDeleted;
      if (totalChanged > 0) {
        console.log('[SQLite] Recurring feed prune:', JSON.stringify(stats));
      }
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('last_feed_prune_at', ?)").run(
        String(Date.now())
      );
    }
  } catch (pruneErr: any) {
    if (isSqliteMalformedError(pruneErr)) throw pruneErr;
    console.warn('[SQLite] Recurring feed prune note:', pruneErr?.message);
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
      runSqliteSchemaMigrations(db);
      isSchemaInitialized = true;
    } catch (err: any) {
      if (isSqliteMalformedError(err) && !isRecoveringCorruptDb) {
        console.warn('[SQLite] Schema init detected malformed DB; attempting automatic recovery...');
        isInitializingSchema = false;
        const recovered = recoverCorruptSqliteDb(err, { forceRebuildIfNeeded: true });
        if (recovered) {
          isInitializingSchema = true;
          db = getSqliteDb();
          runSqliteSchemaMigrations(db);
          isSchemaInitialized = true;
          return;
        }
      }
      throw err;
    }
  } catch (err: any) {
    isSchemaInitialized = false;
    console.warn('[SQLite] Error during schema init:', err?.message);
    if (isSqliteMalformedError(err)) {
      closeSqliteDb();
    }
  } finally {
    isInitializingSchema = false;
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
      if (isWalJournalMode(rawDbInstance)) {
        rawDbInstance.pragma('wal_checkpoint(TRUNCATE)');
      }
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
 * Validates an incoming SQLite file contains expected tables and atomically replaces DB_PATH.
 * Automatically rolls back if re-opening the restored database fails.
 */
export async function replaceSqliteDbFromFile(
  sourcePath: string
): Promise<{ sizeBytes: number; tableCounts: Record<string, number> }> {
  if (!fs.existsSync(sourcePath)) {
    throw new Error('SQLite backup file does not exist.');
  }

  // 1. Validate incoming SQLite file contains expected schema tables before touching active DB
  let probeDb: Database.Database | null = null;
  try {
    probeDb = new Database(sourcePath, { readonly: true, timeout: 10000 });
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
