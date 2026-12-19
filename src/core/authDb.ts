import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FavoriteLeagueEntry, PublicPerformanceSummary } from './types.js';
import { PERSISTENT_DATA_DIR, ensurePersistentDataDir } from './dataDir.js';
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
}

function isAuthDbCorruptionError(err: any): boolean {
  const code = String(err?.code || '').toUpperCase();
  if (code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB') return true;
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes('malformed') || msg.includes('file is not a database');
}

function backupCorruptAuthFiles(dbPath: string): void {
  const suffix = `.corrupt.${Date.now()}`;
  for (const target of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      if (fs.existsSync(target)) {
        fs.renameSync(target, `${target}${suffix}`);
      }
    } catch {}
  }
}

function createAuthDb(): Database.Database {
  try {
    const db = new Database(AUTH_DB_PATH, { timeout: 10000 });
    initializeAuthTables(db, false);
    return db;
  } catch (primaryErr: any) {
    console.warn(`[AuthDB] Failed to open ${AUTH_DB_PATH}:`, primaryErr?.message || primaryErr);

    if (isAuthDbCorruptionError(primaryErr)) {
      backupCorruptAuthFiles(AUTH_DB_PATH);
      try {
        const fresh = new Database(AUTH_DB_PATH, { timeout: 10000 });
        initializeAuthTables(fresh, false);
        console.log('[AuthDB] Recreated clean auth.db after corruption recovery.');
        return fresh;
      } catch (recreateErr: any) {
        console.warn('[AuthDB] Recreate after corruption notice:', recreateErr?.message || recreateErr);
      }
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
}

export const authDb = createAuthDb();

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
      .prepare('SELECT color_theme, favorite_leagues_json, updated_at FROM user_preferences WHERE user_id = ?')
      .get(userId) as
      | { color_theme?: string | null; favorite_leagues_json?: string | null; updated_at?: string }
      | undefined;
    if (!row) return {};
    let favoriteLeagues: FavoriteLeagueEntry[] | undefined;
    if (row.favorite_leagues_json) {
      try {
        const parsed = JSON.parse(row.favorite_leagues_json);
        if (Array.isArray(parsed)) favoriteLeagues = parsed;
      } catch {}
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
  prefs: { colorTheme?: string; favoriteLeagues?: FavoriteLeagueEntry[] }
): UserPreferencesRecord {
  const existing = getUserPreferences(userId);
  const nextColorTheme = prefs.colorTheme !== undefined ? prefs.colorTheme : existing.colorTheme ?? null;
  const nextFavorites =
    prefs.favoriteLeagues !== undefined ? prefs.favoriteLeagues : existing.favoriteLeagues ?? null;
  const updatedAt = new Date().toISOString();

  authDb
    .prepare(
      `INSERT INTO user_preferences (user_id, color_theme, favorite_leagues_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         color_theme = excluded.color_theme,
         favorite_leagues_json = excluded.favorite_leagues_json,
         updated_at = excluded.updated_at`
    )
    .run(
      userId,
      nextColorTheme,
      nextFavorites ? JSON.stringify(nextFavorites) : null,
      updatedAt
    );

  return {
    colorTheme: nextColorTheme || undefined,
    favoriteLeagues: nextFavorites || undefined,
    updatedAt,
  };
}

export function deleteUserPreferences(userId: string): void {
  if (!userId) return;
  try {
    authDb.prepare('DELETE FROM user_preferences WHERE user_id = ?').run(userId);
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
    authDb.close();
  } catch {}
}
