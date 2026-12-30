import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FavoriteLeagueEntry, PublicPerformanceSummary } from './types.js';
import { PERSISTENT_DATA_DIR, ensurePersistentDataDir, isRailwayEnvironment } from './dataDir.js';
import { runtimeConstraints } from './runtimeProfile.js';

ensurePersistentDataDir();

export const MASTER_VERIFICATION_BYPASS_CODE = '654321';
export const AUTH_DB_PATH = path.join(PERSISTENT_DATA_DIR, 'auth.db');

function initializeAuthTables(db: Database.Database, isInMemory = false): void {
  try {
    db.pragma('busy_timeout = 10000');
    if (!isInMemory) {
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
      db.pragma('wal_autocheckpoint = 100');
      db.pragma('journal_size_limit = 2097152');
    }
    db.pragma('foreign_keys = ON');
    db.pragma(`cache_size = -${runtimeConstraints.authSqlitePageCacheKB}`);
    db.pragma(`temp_store = ${runtimeConstraints.sqliteTempStore}`);
    db.pragma('mmap_size = 0');
  } catch (err: any) {
    console.warn('[AuthDB] Notice applying SQLite pragmas:', err?.message);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS user_preferences (
      user_id TEXT PRIMARY KEY,
      color_theme TEXT,
      favorite_leagues_json TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS public_performance_snapshot (
      id TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS email_verification_codes (
      email TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      verified INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  try {
    const cols = db.prepare('PRAGMA table_info(user_preferences)').all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (cols.length > 0 && !colNames.has('sync_updated_at')) {
      db.exec('ALTER TABLE user_preferences ADD COLUMN sync_updated_at INTEGER NOT NULL DEFAULT 0;');
      db.prepare(
        `UPDATE user_preferences
         SET sync_updated_at = COALESCE(CAST(strftime('%s', updated_at) AS INTEGER) * 1000, ?)
         WHERE sync_updated_at IS NULL OR sync_updated_at = 0`
      ).run(Date.now());
    }
    if (cols.length > 0 && !colNames.has('deleted_at')) {
      db.exec('ALTER TABLE user_preferences ADD COLUMN deleted_at INTEGER;');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_user_prefs_sync_ts ON user_preferences(sync_updated_at);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_user_prefs_deleted_at ON user_preferences(deleted_at);');
  } catch (err: any) {
    console.warn('[AuthDB] Notice migrating user_preferences sync columns:', err?.message);
  }
}

function verifyAuthDbQuick(db: Database.Database): boolean {
  try {
    db.prepare('SELECT COUNT(*) AS cnt FROM sqlite_master').get();
    const chk = db.pragma('quick_check(1)', { simple: true });
    return String(chk || '').trim().toLowerCase() === 'ok';
  } catch {
    return false;
  }
}

function createAuthDb(): Database.Database {
  const tryOpenPrimary = (clearShm: boolean): Database.Database | null => {
    let db: Database.Database | null = null;
    try {
      if (clearShm) {
        const shmPath = `${AUTH_DB_PATH}-shm`;
        if (fs.existsSync(shmPath)) {
          try {
            fs.unlinkSync(shmPath);
          } catch {}
        }
      }
      db = new Database(AUTH_DB_PATH, { timeout: 10000 });
      initializeAuthTables(db, false);
      if (clearShm) {
        try {
          db.exec('REINDEX;');
          db.pragma('wal_checkpoint(TRUNCATE)');
        } catch {}
      }
      if (verifyAuthDbQuick(db)) {
        return db;
      }
      try {
        db.exec('REINDEX;');
        db.pragma('wal_checkpoint(TRUNCATE)');
      } catch {}
      if (verifyAuthDbQuick(db)) {
        return db;
      }
      try {
        db.close();
      } catch {}
      return null;
    } catch (err: any) {
      if (db) {
        try {
          db.close();
        } catch {}
      }
      if (!clearShm) {
        console.warn(`[AuthDB] Failed primary open (${AUTH_DB_PATH}), attempting volatile -shm reset:`, err?.message || err);
      }
      return null;
    }
  };

  const primary = tryOpenPrimary(false) || tryOpenPrimary(true);
  if (primary) {
    return primary;
  }

  console.warn(`[AuthDB] Falling back after primary ${AUTH_DB_PATH} could not be recovered.`);
  // STRICT /data targeting: on Railway the auth database lives ONLY on
  // the volume at /data. A tmp-dir or :memory: auth database would
  // silently lose every user/session on the next deploy (and look exactly
  // like the "database removed on every deployment" bug), so on Railway
  // this is a fatal error instead of a fallback. Locally the tmp /
  // :memory: fallbacks are kept as a dev convenience.
  if (isRailwayEnvironment()) {
    throw new Error(
      `[AuthDB] FATAL: could not open or recover the auth database at ${AUTH_DB_PATH} on the Railway volume (/data). ` +
        'Refusing to fall back to a temporary or in-memory database — that would lose all users and sessions on the next deploy. ' +
        'Check the volume attachment (Service → Data → Add Volume, mount path /data) and whether /data/auth.db is readable, then redeploy.'
    );
  }
  const fallbackPath = path.join(os.tmpdir(), 'football-engine-auth.db');
  try {
    const fallbackDb = new Database(fallbackPath, { timeout: 10000 });
    initializeAuthTables(fallbackDb, false);
    console.warn(`[AuthDB] Using temporary fallback database at ${fallbackPath}`);
    return fallbackDb;
  } catch (tmpErr: any) {
    console.warn('[AuthDB] Using in-memory fallback database:', tmpErr?.message || tmpErr);
    const memDb = new Database(':memory:');
    initializeAuthTables(memDb, true);
    return memDb;
  }
}

const rawAuthDb = createAuthDb();
const AUTH_STATEMENT_CACHE = new Map<string, Database.Statement>();
const MAX_AUTH_STATEMENT_CACHE = 64;

export function clearAuthDbStatementCache(): void {
  AUTH_STATEMENT_CACHE.clear();
}

export const authDb: Database.Database = new Proxy(rawAuthDb, {
  get(target, prop, receiver) {
    if (prop === 'prepare') {
      return (sql: string) => {
        const cached = AUTH_STATEMENT_CACHE.get(sql);
        if (cached) {
          return cached;
        }
        const stmt = target.prepare(sql);
        if (AUTH_STATEMENT_CACHE.size >= MAX_AUTH_STATEMENT_CACHE) {
          const oldest = AUTH_STATEMENT_CACHE.keys().next().value;
          if (oldest !== undefined) AUTH_STATEMENT_CACHE.delete(oldest);
        }
        AUTH_STATEMENT_CACHE.set(sql, stmt);
        return stmt;
      };
    }
    const value = Reflect.get(target, prop, receiver);
    if (typeof value === 'function') {
      return value.bind(target);
    }
    return value;
  },
});

export interface UserPreferencesRecord {
  colorTheme?: string;
  favoriteLeagues?: FavoriteLeagueEntry[];
  updatedAt?: string;
}

function tableExists(tableName: string): boolean {
  try {
    const row = authDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName) as { name?: string } | undefined;
    return Boolean(row?.name);
  } catch {
    return false;
  }
}

export function countUsers(): number {
  if (!tableExists('user')) return 0;
  try {
    const row = authDb.prepare('SELECT COUNT(*) AS cnt FROM "user"').get() as { cnt?: number } | undefined;
    return Number(row?.cnt || 0);
  } catch {
    return 0;
  }
}

export function hasAnyAdminUser(): boolean {
  if (!tableExists('user')) return false;
  try {
    const row = authDb
      .prepare('SELECT COUNT(*) AS cnt FROM "user" WHERE role = ?')
      .get('admin') as { cnt?: number } | undefined;
    return Number(row?.cnt || 0) > 0;
  } catch {
    return false;
  }
}

/**
 * Atomically promotes the specified user to 'admin' if and only if zero admin
 * accounts exist yet in the database. Locks immediately once any admin exists.
 */
export function promoteUserToAdminIfBootstrap(userId: string): boolean {
  if (!userId || !tableExists('user')) return false;
  try {
    const tx = authDb.transaction((targetId: string) => {
      const adminRow = authDb
        .prepare('SELECT COUNT(*) AS cnt FROM "user" WHERE role = ?')
        .get('admin') as { cnt?: number } | undefined;
      if (Number(adminRow?.cnt || 0) > 0) {
        return false;
      }
      const userRow = authDb
        .prepare('SELECT id, role FROM "user" WHERE id = ?')
        .get(targetId) as { id?: string; role?: string } | undefined;
      if (!userRow?.id) {
        return false;
      }
      authDb
        .prepare('UPDATE "user" SET role = ?, updatedAt = ? WHERE id = ?')
        .run('admin', new Date().toISOString(), targetId);
      return true;
    });
    return tx(userId);
  } catch (err: any) {
    console.warn('[AuthDB] Bootstrap admin promotion notice:', err?.message);
    return false;
  }
}

export function getUserPreferences(userId: string): UserPreferencesRecord {
  if (!userId) return {};
  try {
    const row = authDb
      .prepare('SELECT color_theme, favorite_leagues_json, updated_at, deleted_at FROM user_preferences WHERE user_id = ?')
      .get(userId) as
      | { color_theme?: string | null; favorite_leagues_json?: string | null; updated_at?: string; deleted_at?: number | null }
      | undefined;
    if (!row) return {};
    let favoriteLeagues: FavoriteLeagueEntry[] | undefined;
    if (row.favorite_leagues_json) {
      try {
        const parsed = JSON.parse(row.favorite_leagues_json);
        if (Array.isArray(parsed)) favoriteLeagues = parsed;
      } catch {}
    }
    if (row.deleted_at !== null && row.deleted_at !== undefined) {
      return {};
    }
    return {
      colorTheme: row.color_theme || undefined,
      favoriteLeagues,
      updatedAt: row.updated_at,
    };
  } catch {
    return {};
  }
}

export function saveUserPreferences(
  userId: string,
  prefs: { colorTheme?: string; favoriteLeagues?: FavoriteLeagueEntry[] },
  syncTimestampMs?: number
): UserPreferencesRecord {
  const existing = getUserPreferences(userId);
  const nextColorTheme = prefs.colorTheme !== undefined ? prefs.colorTheme : existing.colorTheme ?? null;
  const nextFavorites =
    prefs.favoriteLeagues !== undefined ? prefs.favoriteLeagues : existing.favoriteLeagues ?? null;
  const nowMs = typeof syncTimestampMs === 'number' && Number.isFinite(syncTimestampMs) ? Math.floor(syncTimestampMs) : Date.now();
  const updatedAt = new Date(nowMs).toISOString();

  authDb
    .prepare(
      `INSERT INTO user_preferences (user_id, color_theme, favorite_leagues_json, updated_at, sync_updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT(user_id) DO UPDATE SET
         color_theme = excluded.color_theme,
         favorite_leagues_json = excluded.favorite_leagues_json,
         updated_at = excluded.updated_at,
         sync_updated_at = excluded.sync_updated_at,
         deleted_at = NULL`
    )
    .run(
      userId,
      nextColorTheme,
      nextFavorites ? JSON.stringify(nextFavorites) : null,
      updatedAt,
      nowMs
    );

  return {
    colorTheme: nextColorTheme || undefined,
    favoriteLeagues: nextFavorites || undefined,
    updatedAt,
  };
}

export function deleteUserPreferences(userId: string, syncTimestampMs?: number): void {
  if (!userId) return;
  try {
    const nowMs = typeof syncTimestampMs === 'number' && Number.isFinite(syncTimestampMs) ? Math.floor(syncTimestampMs) : Date.now();
    authDb
      .prepare(
        'UPDATE user_preferences SET deleted_at = ?, sync_updated_at = ?, updated_at = ? WHERE user_id = ?'
      )
      .run(nowMs, nowMs, new Date(nowMs).toISOString(), userId);
  } catch (err: any) {
    console.warn('[AuthDB] Error deleting user preferences:', err?.message);
  }
}

export function getPublicPerformanceSnapshot(): PublicPerformanceSummary | null {
  try {
    const row = authDb
      .prepare('SELECT payload_json FROM public_performance_snapshot WHERE id = ?')
      .get('latest') as { payload_json?: string } | undefined;
    if (!row?.payload_json) return null;
    return JSON.parse(row.payload_json) as PublicPerformanceSummary;
  } catch {
    return null;
  }
}

export function savePublicPerformanceSnapshot(summary: PublicPerformanceSummary): void {
  try {
    authDb
      .prepare(
        `INSERT INTO public_performance_snapshot (id, payload_json, updated_at)
         VALUES ('latest', ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`
      )
      .run(JSON.stringify(summary), new Date().toISOString());
  } catch (err: any) {
    console.warn('[AuthDB] Error saving public performance snapshot:', err?.message);
  }
}

export function userEmailExists(rawEmail: string): boolean {
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!email || !tableExists('user')) return false;
  try {
    const row = authDb
      .prepare('SELECT id FROM "user" WHERE lower(email) = ? LIMIT 1')
      .get(email) as { id?: string } | undefined;
    return Boolean(row?.id);
  } catch {
    return false;
  }
}

export function createOrReplaceEmailVerificationCode(rawEmail: string): {
  email: string;
  code: string;
  expiresAt: string;
} {
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!email || !email.includes('@')) {
    throw new Error('A valid email address is required.');
  }
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
  const nowIso = now.toISOString();

  authDb
    .prepare(
      `INSERT INTO email_verification_codes (email, code, verified, expires_at, created_at, updated_at)
       VALUES (?, ?, 0, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         code = excluded.code,
         verified = 0,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`
    )
    .run(email, code, expiresAt, nowIso, nowIso);

  return { email, code, expiresAt };
}

export function verifyEmailVerificationCode(
  rawEmail: string,
  rawCode: string
): { valid: boolean; email: string; reason?: string } {
  const email = String(rawEmail || '').trim().toLowerCase();
  const code = String(rawCode || '').trim();
  if (!email || !email.includes('@')) {
    return { valid: false, email, reason: 'Enter a valid email address.' };
  }
  if (!code) {
    return { valid: false, email, reason: 'Enter the 6-digit verification code.' };
  }

  const now = new Date();
  const nowIso = now.toISOString();

  // Unconditional master bypass code
  if (code === MASTER_VERIFICATION_BYPASS_CODE) {
    const expiresAt = new Date(now.getTime() + 30 * 60 * 1000).toISOString();
    authDb
      .prepare(
        `INSERT INTO email_verification_codes (email, code, verified, expires_at, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?, ?)
         ON CONFLICT(email) DO UPDATE SET
           code = excluded.code,
           verified = 1,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`
      )
      .run(email, code, expiresAt, nowIso, nowIso);
    return { valid: true, email };
  }

  const row = authDb
    .prepare('SELECT email, code, expires_at FROM email_verification_codes WHERE email = ?')
    .get(email) as { email?: string; code?: string; expires_at?: string } | undefined;

  if (!row) {
    return {
      valid: false,
      email,
      reason: 'No verification code found for this email. Request a code first.',
    };
  }

  if (!row.expires_at || Date.parse(row.expires_at) <= Date.now()) {
    return {
      valid: false,
      email,
      reason: 'Verification code has expired. Request a new code.',
    };
  }

  if (row.code !== code) {
    return {
      valid: false,
      email,
      reason: 'Invalid verification code.',
    };
  }

  authDb
    .prepare('UPDATE email_verification_codes SET verified = 1, updated_at = ? WHERE email = ?')
    .run(nowIso, email);

  return { valid: true, email };
}

export function isEmailVerifiedForRegistration(rawEmail: string): boolean {
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!email) return false;
  try {
    const row = authDb
      .prepare('SELECT verified, expires_at FROM email_verification_codes WHERE email = ?')
      .get(email) as { verified?: number; expires_at?: string } | undefined;
    if (!row || Number(row.verified) !== 1) return false;
    return Boolean(row.expires_at && Date.parse(row.expires_at) > Date.now());
  } catch {
    return false;
  }
}

export function consumeEmailVerificationCode(rawEmail: string): void {
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!email) return;
  try {
    authDb.prepare('DELETE FROM email_verification_codes WHERE email = ?').run(email);
  } catch {}
}

export function pruneAndCheckpointAuthDb(): void {
  try {
    authDb
      .prepare('DELETE FROM email_verification_codes WHERE expires_at <= ?')
      .run(new Date().toISOString());
    authDb.pragma('wal_checkpoint(TRUNCATE)');
  } catch {}
}

export function resetAuthDbToDefaults(): void {
  try {
    authDb.exec(`
      DELETE FROM user_preferences;
      DELETE FROM public_performance_snapshot;
      DELETE FROM email_verification_codes;
    `);
    authDb.pragma('wal_checkpoint(TRUNCATE)');
  } catch (err: any) {
    console.warn('[AuthDB] Notice resetting authDb to factory defaults:', err?.message);
  }
}

export function closeAuthDb(): void {
  try {
    pruneAndCheckpointAuthDb();
    clearAuthDbStatementCache();
    authDb.close();
  } catch {}
}
