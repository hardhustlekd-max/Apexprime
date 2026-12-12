import Database from 'better-sqlite3';
import path from 'path';
import { ensurePersistentDataDirExists, PERSISTENT_DATA_DIR, RESOLVED_DATA_DIR } from './dataDir.js';
import { FavoriteLeagueEntry, PublicPerformanceSummary } from './types.js';

export const DATA_DIR = ensurePersistentDataDirExists();
export const AUTH_DB_PATH = path.join(DATA_DIR, 'auth.db');

let isAuthDbClosed = false;

function createAuthDb(): Database.Database {
  ensurePersistentDataDirExists();
  const db = new Database(AUTH_DB_PATH);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.pragma('wal_autocheckpoint = 100');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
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
  `);

  console.log(
    `[AuthDB] Initialized SQLite auth store at ${AUTH_DB_PATH} (dirSource=${RESOLVED_DATA_DIR.source})`
  );

  return db;
}

export const authDb = createAuthDb();

export function checkpointAuthDb(): void {
  if (isAuthDbClosed) return;
  try {
    authDb.pragma('wal_checkpoint(TRUNCATE)');
  } catch (err: any) {
    console.warn('[AuthDB] WAL checkpoint notice:', err?.message);
  }
}

export function closeAuthDb(): void {
  if (isAuthDbClosed) return;
  isAuthDbClosed = true;
  try {
    authDb.pragma('wal_checkpoint(TRUNCATE)');
  } catch {}
  try {
    authDb.close();
  } catch {}
}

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

export function findUserByEmailCaseInsensitive(
  email: string
): { id: string; email: string; name: string; role?: string | null } | null {
  const clean = email.trim().toLowerCase();
  if (!clean || !tableExists('user')) return null;
  try {
    const row = authDb
      .prepare('SELECT id, email, name, role FROM "user" WHERE lower(email) = ? LIMIT 1')
      .get(clean) as { id: string; email: string; name: string; role?: string | null } | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

export function upsertVerificationCodeForIdentifier(identifier: string, code: string): void {
  const cleanId = identifier.trim();
  if (!cleanId || !tableExists('verification')) return;
  try {
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const id = `ver_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    authDb.prepare('DELETE FROM verification WHERE identifier = ?').run(cleanId);
    authDb
      .prepare(
        `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, cleanId, code, expiresAt, now, now);
  } catch (err: any) {
    console.warn('[AuthDB] Error upserting verification code:', err?.message);
  }
}

