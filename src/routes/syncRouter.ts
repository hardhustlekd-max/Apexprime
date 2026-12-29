import { Router, Response } from 'express';
import { PUBLIC_ACCESS_MODE, PUBLIC_WORKSPACE_USER } from '../core/accessConfig.js';
import { AuthenticatedRequest, requireAuth } from '../core/auth.js';
import { authDb } from '../core/authDb.js';
import { db } from '../core/db.js';
import {
  getSqliteGateState,
  isSqliteEnabled,
  notifyDbMutation,
  sqliteDb,
} from '../core/sqliteClient.js';
import { invalidateBetsEvaluationCache } from './betsRouter.js';

const router = Router();
router.use(requireAuth);

const MAX_BATCH_MUTATIONS = 200;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000; // Clamp client timestamps at +5m to protect LWW ordering

const SYNCABLE_APP_SETTINGS_KEYS = new Set([
  'engine_settings',
  'manual_league_ranking_overrides',
  'imported_league_evaluation_outcomes',
]);

const WRITABLE_SYNC_TABLES = new Set(['bets', 'app_settings', 'user_preferences']);
const ALLOWED_ACTIONS = new Set(['create', 'upsert', 'update', 'delete']);
const ALLOWED_BET_STATUSES = new Set(['PENDING', 'WON', 'LOST', 'VOID', 'PARTIAL']);

export interface SyncMutationInput {
  id?: string | number;
  table: string;
  action: 'create' | 'upsert' | 'update' | 'delete';
  payload: Record<string, any>;
  clientTimestamp: number;
}

export interface SyncMutationOutcome {
  mutationId?: string | number;
  table: string;
  recordId: string;
  action: string;
  reason?: string;
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeIncomingTimestamp(rawTs: unknown, serverNow: number): number {
  const num = Number(rawTs);
  if (!Number.isFinite(num) || num <= 0) return serverNow;
  return Math.min(Math.floor(num), serverNow + MAX_CLOCK_SKEW_MS);
}

function mapBetRowForSync(row: any): Record<string, any> {
  return {
    id: String(row.id),
    userId: row.user_id ? String(row.user_id) : undefined,
    stake: Number(row.stake),
    totalOdds: Number(row.total_odds),
    potentialWin: Number(row.potential_win),
    currency: String(row.currency || 'Birr'),
    status: String(row.status || 'PENDING'),
    selections: safeParseJson<any[]>(row.selections_json, []),
    placedAt: String(row.placed_at || new Date(row.updated_at || Date.now()).toISOString()),
    evaluatedAt: row.evaluated_at ? String(row.evaluated_at) : undefined,
    updated_at: Number(row.updated_at || 0),
    deleted_at: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
  };
}

function mapAppSettingRowForSync(row: any): Record<string, any> {
  return {
    key: String(row.key),
    value: safeParseJson<any>(row.value, row.value),
    updated_at: Number(row.updated_at || 0),
    deleted_at: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
  };
}

function mapUserPrefRowForSync(row: any): Record<string, any> {
  return {
    userId: String(row.user_id),
    colorTheme: row.color_theme ? String(row.color_theme) : undefined,
    favoriteLeagues: safeParseJson<any[]>(row.favorite_leagues_json, []),
    updatedAt: row.updated_at ? String(row.updated_at) : undefined,
    updated_at: Number(row.sync_updated_at || 0),
    deleted_at: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
  };
}

function mapFeaturedLegRowForSync(row: any): Record<string, any> {
  return {
    ...row,
    updated_at: Number(row.updated_at || 0),
    deleted_at: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
  };
}

function mapFeaturedAccaRowForSync(row: any): Record<string, any> {
  return {
    ...row,
    updated_at: Number(row.updated_at || 0),
    deleted_at: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
  };
}

function mapStandingRowForSync(row: any): Record<string, any> {
  return {
    leagueCode: String(row.league_code),
    leagueName: String(row.league_name || row.league_code),
    country: row.country ? String(row.country) : 'International',
    leagueUrl: row.league_url ? String(row.league_url) : undefined,
    season: row.season ? String(row.season) : undefined,
    table: safeParseJson<any[]>(row.standings_json, []),
    groups: row.groups_json ? safeParseJson<any[]>(row.groups_json, []) : undefined,
    source: row.source ? String(row.source) : 'FLASHSCORE_SCRAPED',
    updatedAt: row.updated_at ? String(row.updated_at) : undefined,
    updated_at: Number(row.sync_updated_at || 0),
    deleted_at: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
  };
}

function mapRankingRowForSync(row: any): Record<string, any> {
  return {
    leagueKey: String(row.league_key),
    leagueCode: String(row.league_code),
    leagueName: String(row.league_name),
    country: row.country ? String(row.country) : undefined,
    dbWon: Number(row.db_won || 0),
    dbLost: Number(row.db_lost || 0),
    dbVoid: Number(row.db_void || 0),
    importedWon: Number(row.imported_won || 0),
    importedLost: Number(row.imported_lost || 0),
    importedVoid: Number(row.imported_void || 0),
    totalWon: Number(row.total_won || 0),
    totalLost: Number(row.total_lost || 0),
    totalVoid: Number(row.total_void || 0),
    settledCount: Number(row.settled_count || 0),
    winRate: Number(row.win_rate || 0),
    lossRate: Number(row.loss_rate || 0),
    wilsonScore: Number(row.wilson_score || 0),
    lossWilsonScore: Number(row.loss_wilson_score || 0),
    isTopWinning: Boolean(row.is_top_winning),
    topWinningRank: row.top_winning_rank === null || row.top_winning_rank === undefined ? undefined : Number(row.top_winning_rank),
    isMostLosing: Boolean(row.is_most_losing),
    mostLosingRank: row.most_losing_rank === null || row.most_losing_rank === undefined ? undefined : Number(row.most_losing_rank),
    updatedAt: row.updated_at ? String(row.updated_at) : undefined,
    updated_at: Number(row.sync_updated_at || 0),
    deleted_at: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
  };
}

/**
 * GET /api/sync?since=<timestamp>
 * Returns all changed or soft-deleted rows across synced tables where
 * updated_at > since OR deleted_at > since, plus authoritative serverTimestamp.
 */
router.get('/', (req: AuthenticatedRequest, res: Response) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  const rawSince = req.query.since;
  const parsedSince = rawSince === undefined ? 0 : Number(rawSince);
  if (!Number.isFinite(parsedSince) || parsedSince < 0) {
    return res.status(400).json({
      success: false,
      error: 'Invalid since timestamp parameter',
    });
  }
  const since = Math.floor(parsedSince);
  const serverTimestamp = Date.now();
  const isPublicMode = PUBLIC_ACCESS_MODE || !req.authSession;
  const userId = req.authUser?.id || PUBLIC_WORKSPACE_USER.id;

  const changes: Record<string, Record<string, any>[]> = {
    bets: [],
    app_settings: [],
    user_preferences: [],
    featured_tip_legs: [],
    featured_accumulators: [],
    league_standings: [],
    league_performance_rankings: [],
  };

  // Always sync user_preferences from authDb (available even when main SQLite DB is paused)
  try {
    const prefRows = (
      isPublicMode
        ? authDb
            .prepare(
              'SELECT * FROM user_preferences WHERE user_id = ? AND (sync_updated_at > ? OR deleted_at > ?)'
            )
            .all(userId, since, since)
        : authDb
            .prepare(
              'SELECT * FROM user_preferences WHERE user_id = ? AND (sync_updated_at > ? OR deleted_at > ?)'
            )
            .all(userId, since, since)
    ) as any[];
    changes.user_preferences = prefRows.map(mapUserPrefRowForSync);
  } catch (err: any) {
    console.warn('[SyncRouter] Non-fatal user_preferences delta read error:', err?.message);
  }

  if (!isSqliteEnabled()) {
    return res.json({
      success: true,
      sqliteBlocked: true,
      sqliteGate: getSqliteGateState(),
      changes,
      serverTimestamp,
    });
  }

  try {
    const sqlite = sqliteDb;

    const betRows = (
      isPublicMode
        ? sqlite
            .prepare(
              'SELECT * FROM bets WHERE updated_at > ? OR deleted_at > ? ORDER BY updated_at ASC'
            )
            .all(since, since)
        : sqlite
            .prepare(
              'SELECT * FROM bets WHERE user_id = ? AND (updated_at > ? OR deleted_at > ?) ORDER BY updated_at ASC'
            )
            .all(userId, since, since)
    ) as any[];
    changes.bets = betRows.map(mapBetRowForSync);

    const allowedKeys = Array.from(SYNCABLE_APP_SETTINGS_KEYS);
    const placeholders = allowedKeys.map(() => '?').join(',');
    const settingsRows = sqlite
      .prepare(
        `SELECT * FROM app_settings
         WHERE key IN (${placeholders}) AND (updated_at > ? OR deleted_at > ?)
         ORDER BY updated_at ASC`
      )
      .all(...allowedKeys, since, since) as any[];
    changes.app_settings = settingsRows.map(mapAppSettingRowForSync);

    const legRows = sqlite
      .prepare(
        'SELECT * FROM featured_tip_legs WHERE updated_at > ? OR deleted_at > ? ORDER BY updated_at ASC LIMIT 500'
      )
      .all(since, since) as any[];
    changes.featured_tip_legs = legRows.map(mapFeaturedLegRowForSync);

    const accaRows = sqlite
      .prepare(
        'SELECT * FROM featured_accumulators WHERE updated_at > ? OR deleted_at > ? ORDER BY updated_at ASC LIMIT 200'
      )
      .all(since, since) as any[];
    changes.featured_accumulators = accaRows.map(mapFeaturedAccaRowForSync);

    const standingRows = sqlite
      .prepare(
        'SELECT * FROM league_standings WHERE sync_updated_at > ? OR deleted_at > ? ORDER BY sync_updated_at ASC LIMIT 400'
      )
      .all(since, since) as any[];
    changes.league_standings = standingRows.map(mapStandingRowForSync);

    const rankingRows = sqlite
      .prepare(
        'SELECT * FROM league_performance_rankings WHERE sync_updated_at > ? OR deleted_at > ? ORDER BY sync_updated_at ASC LIMIT 500'
      )
      .all(since, since) as any[];
    changes.league_performance_rankings = rankingRows.map(mapRankingRowForSync);

    return res.json({
      success: true,
      changes,
      serverTimestamp,
    });
  } catch (err: any) {
    console.error('[SyncRouter] GET /api/sync failed:', err?.message || err);
    return res.status(500).json({
      success: false,
      error: 'Failed to load sync delta',
    });
  }
});

/**
 * POST /api/sync
 * Processes queued client mutations inside atomic SQLite transactions using
 * Last-Write-Wins (LWW) conflict resolution and returns authoritative server records.
 */
router.post('/', (req: AuthenticatedRequest, res: Response) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  const rawBody = req.body;
  const rawMutations: unknown = Array.isArray(rawBody)
    ? rawBody
    : Array.isArray(rawBody?.mutations)
    ? rawBody.mutations
    : rawBody && typeof rawBody === 'object' && typeof rawBody.table === 'string'
    ? [rawBody]
    : null;

  if (!Array.isArray(rawMutations)) {
    return res.status(400).json({
      success: false,
      error: 'Expected { mutations: [...] } array',
    });
  }
  if (rawMutations.length > MAX_BATCH_MUTATIONS) {
    return res.status(400).json({
      success: false,
      error: `Too many mutations in one batch (max ${MAX_BATCH_MUTATIONS})`,
    });
  }

  const serverTimestamp = Date.now();
  const isPublicMode = PUBLIC_ACCESS_MODE || !req.authSession;
  const userId = req.authUser?.id || PUBLIC_WORKSPACE_USER.id;
  const isAdmin = PUBLIC_ACCESS_MODE || String(req.authUser?.role || '').toLowerCase() === 'admin';

  const applied: SyncMutationOutcome[] = [];
  const skipped: SyncMutationOutcome[] = [];
  const records: Record<string, Record<string, any>[]> = {
    bets: [],
    app_settings: [],
    user_preferences: [],
  };

  const sqliteMutations: SyncMutationInput[] = [];
  const authMutations: SyncMutationInput[] = [];

  for (const item of rawMutations) {
    if (!item || typeof item !== 'object') {
      skipped.push({ table: 'unknown', recordId: '', action: 'unknown', reason: 'invalid_mutation' });
      continue;
    }
    const m = item as SyncMutationInput;
    const table = String(m.table || '').trim();
    const action = String(m.action || '').trim().toLowerCase() as SyncMutationInput['action'];
    if (!WRITABLE_SYNC_TABLES.has(table) || !ALLOWED_ACTIONS.has(action)) {
      skipped.push({
        mutationId: m.id,
        table,
        recordId: '',
        action,
        reason: 'unsupported_table_or_action',
      });
      continue;
    }
    if (!m.payload || typeof m.payload !== 'object') {
      skipped.push({
        mutationId: m.id,
        table,
        recordId: '',
        action,
        reason: 'invalid_payload',
      });
      continue;
    }
    if (table === 'user_preferences') {
      authMutations.push({ ...m, table, action });
    } else {
      sqliteMutations.push({ ...m, table, action });
    }
  }

  // 1. Atomic transaction for authDb (user_preferences)
  if (authMutations.length > 0) {
    try {
      const runAuthTx = authDb.transaction((items: SyncMutationInput[]) => {
        const selectPref = authDb.prepare('SELECT * FROM user_preferences WHERE user_id = ? LIMIT 1');
        const upsertPref = authDb.prepare(
          `INSERT INTO user_preferences (user_id, color_theme, favorite_leagues_json, updated_at, sync_updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, NULL)
           ON CONFLICT(user_id) DO UPDATE SET
             color_theme = excluded.color_theme,
             favorite_leagues_json = excluded.favorite_leagues_json,
             updated_at = excluded.updated_at,
             sync_updated_at = excluded.sync_updated_at,
             deleted_at = NULL`
        );
        const softDeletePref = authDb.prepare(
          `INSERT INTO user_preferences (user_id, color_theme, favorite_leagues_json, updated_at, sync_updated_at, deleted_at)
           VALUES (?, NULL, NULL, ?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET
             updated_at = excluded.updated_at,
             sync_updated_at = excluded.sync_updated_at,
             deleted_at = excluded.deleted_at`
        );

        for (const m of items) {
          const incomingTs = normalizeIncomingTimestamp(m.clientTimestamp, serverTimestamp);
          const existing = selectPref.get(userId) as any;
          const existingTs = existing
            ? Math.max(Number(existing.sync_updated_at || 0), Number(existing.deleted_at || 0))
            : -1;

          if (existing && incomingTs < existingTs) {
            skipped.push({
              mutationId: m.id,
              table: 'user_preferences',
              recordId: userId,
              action: m.action,
              reason: 'stale_lww',
            });
            records.user_preferences.push(mapUserPrefRowForSync(existing));
            continue;
          }

          if (m.action === 'delete') {
            softDeletePref.run(userId, new Date(incomingTs).toISOString(), incomingTs, incomingTs);
          } else {
            const colorTheme =
              typeof m.payload.colorTheme === 'string' && m.payload.colorTheme.trim().length <= 64
                ? m.payload.colorTheme.trim()
                : existing?.color_theme ?? null;
            const favs = Array.isArray(m.payload.favoriteLeagues)
              ? JSON.stringify(m.payload.favoriteLeagues.slice(0, 200))
              : existing?.favorite_leagues_json ?? null;
            upsertPref.run(userId, colorTheme, favs, new Date(incomingTs).toISOString(), incomingTs);
          }

          const updated = selectPref.get(userId) as any;
          if (updated) {
            records.user_preferences.push(mapUserPrefRowForSync(updated));
          }
          applied.push({
            mutationId: m.id,
            table: 'user_preferences',
            recordId: userId,
            action: m.action,
          });
        }
      });
      runAuthTx(authMutations);
    } catch (err: any) {
      console.error('[SyncRouter] AuthDB sync transaction failed:', err?.message || err);
      return res.status(500).json({
        success: false,
        error: 'Failed to apply preference mutations',
      });
    }
  }

  // 2. Atomic transaction for main SQLite DB (bets, app_settings)
  let betsChanged = false;
  let sqliteChanged = false;

  if (sqliteMutations.length > 0) {
    if (!isSqliteEnabled()) {
      for (const m of sqliteMutations) {
        skipped.push({
          mutationId: m.id,
          table: m.table,
          recordId: String(m.payload?.id || m.payload?.key || ''),
          action: m.action,
          reason: 'sqlite_disabled',
        });
      }
    } else {
      try {
        const sqlite = sqliteDb;
        const runSqliteTx = sqlite.transaction((items: SyncMutationInput[]) => {
          const selectBet = sqlite.prepare('SELECT * FROM bets WHERE id = ? LIMIT 1');
          const upsertBet = sqlite.prepare(`
            INSERT OR REPLACE INTO bets (
              id, user_id, stake, total_odds, potential_win, currency, status, selections_json, placed_at, evaluated_at, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
          `);
          const softDeleteBet = sqlite.prepare(
            'UPDATE bets SET deleted_at = ?, updated_at = ? WHERE id = ?'
          );

          const selectSetting = sqlite.prepare('SELECT * FROM app_settings WHERE key = ? LIMIT 1');
          const upsertSetting = sqlite.prepare(
            'INSERT OR REPLACE INTO app_settings (key, value, updated_at, deleted_at) VALUES (?, ?, ?, NULL)'
          );
          const softDeleteSetting = sqlite.prepare(
            'UPDATE app_settings SET deleted_at = ?, updated_at = ? WHERE key = ?'
          );

          for (const m of items) {
            const incomingTs = normalizeIncomingTimestamp(m.clientTimestamp, serverTimestamp);

            if (m.table === 'bets') {
              const betId = typeof m.payload.id === 'string' ? m.payload.id.trim() : '';
              if (!betId || betId.length > 128) {
                skipped.push({ mutationId: m.id, table: 'bets', recordId: betId, action: m.action, reason: 'invalid_id' });
                continue;
              }
              const existing = selectBet.get(betId) as any;
              if (existing && !isPublicMode && existing.user_id && existing.user_id !== userId) {
                skipped.push({ mutationId: m.id, table: 'bets', recordId: betId, action: m.action, reason: 'forbidden' });
                continue;
              }

              const existingTs = existing
                ? Math.max(Number(existing.updated_at || 0), Number(existing.deleted_at || 0))
                : -1;
              if (existing && incomingTs < existingTs) {
                skipped.push({ mutationId: m.id, table: 'bets', recordId: betId, action: m.action, reason: 'stale_lww' });
                records.bets.push(mapBetRowForSync(existing));
                continue;
              }

              if (m.action === 'delete') {
                if (existing) {
                  softDeleteBet.run(incomingTs, incomingTs, betId);
                  betsChanged = true;
                  sqliteChanged = true;
                } else {
                  // Persist tombstone so other devices won't resurrect an offline-created-then-deleted bet
                  upsertBet.run(betId, userId, 0, 1, 0, 'Birr', 'VOID', '[]', new Date(incomingTs).toISOString(), null, incomingTs);
                  softDeleteBet.run(incomingTs, incomingTs, betId);
                  betsChanged = true;
                  sqliteChanged = true;
                }
              } else {
                const stake = Number(m.payload.stake ?? existing?.stake ?? 0);
                const totalOdds = Number(m.payload.totalOdds ?? existing?.total_odds ?? 1);
                const potentialWin = Number(m.payload.potentialWin ?? existing?.potential_win ?? stake * totalOdds);
                const selections = Array.isArray(m.payload.selections)
                  ? m.payload.selections
                  : safeParseJson<any[]>(existing?.selections_json, []);
                const status = String(m.payload.status || existing?.status || 'PENDING');
                if (
                  !Number.isFinite(stake) ||
                  stake < 0 ||
                  stake > 1_000_000 ||
                  !Number.isFinite(totalOdds) ||
                  totalOdds < 1 ||
                  totalOdds > 100_000 ||
                  !ALLOWED_BET_STATUSES.has(status) ||
                  selections.length === 0 ||
                  selections.length > 40
                ) {
                  skipped.push({ mutationId: m.id, table: 'bets', recordId: betId, action: m.action, reason: 'invalid_bet_fields' });
                  continue;
                }
                const placedAt =
                  typeof m.payload.placedAt === 'string' && m.payload.placedAt.trim()
                    ? m.payload.placedAt.trim()
                    : existing?.placed_at || new Date(incomingTs).toISOString();
                const evaluatedAt =
                  typeof m.payload.evaluatedAt === 'string'
                    ? m.payload.evaluatedAt
                    : existing?.evaluated_at || null;
                upsertBet.run(
                  betId,
                  existing?.user_id || userId,
                  stake,
                  totalOdds,
                  Number.isFinite(potentialWin) ? potentialWin : stake * totalOdds,
                  String(m.payload.currency || existing?.currency || 'Birr'),
                  status,
                  JSON.stringify(selections),
                  placedAt,
                  evaluatedAt,
                  incomingTs
                );
                betsChanged = true;
                sqliteChanged = true;
              }

              const authoritative = selectBet.get(betId) as any;
              if (authoritative) {
                records.bets.push(mapBetRowForSync(authoritative));
              }
              applied.push({ mutationId: m.id, table: 'bets', recordId: betId, action: m.action });
            } else if (m.table === 'app_settings') {
              const key = typeof m.payload.key === 'string' ? m.payload.key.trim() : '';
              if (!SYNCABLE_APP_SETTINGS_KEYS.has(key)) {
                skipped.push({ mutationId: m.id, table: 'app_settings', recordId: key, action: m.action, reason: 'key_not_allowed' });
                continue;
              }
              if (key !== 'engine_settings' && !isAdmin) {
                skipped.push({ mutationId: m.id, table: 'app_settings', recordId: key, action: m.action, reason: 'forbidden' });
                continue;
              }

              const existing = selectSetting.get(key) as any;
              const existingTs = existing
                ? Math.max(Number(existing.updated_at || 0), Number(existing.deleted_at || 0))
                : -1;
              if (existing && incomingTs < existingTs) {
                skipped.push({ mutationId: m.id, table: 'app_settings', recordId: key, action: m.action, reason: 'stale_lww' });
                records.app_settings.push(mapAppSettingRowForSync(existing));
                continue;
              }

              if (m.action === 'delete') {
                if (existing) {
                  softDeleteSetting.run(incomingTs, incomingTs, key);
                  sqliteChanged = true;
                }
              } else {
                let nextValueObj = m.payload.value;
                if (key === 'engine_settings' && nextValueObj && typeof nextValueObj === 'object') {
                  const prevObj = safeParseJson<Record<string, any>>(existing?.value, {});
                  const merged = { ...prevObj, ...nextValueObj };
                  nextValueObj = merged;
                }
                const serialized =
                  typeof nextValueObj === 'string' ? nextValueObj : JSON.stringify(nextValueObj ?? {});
                upsertSetting.run(key, serialized, incomingTs);
                sqliteChanged = true;
              }

              const authoritative = selectSetting.get(key) as any;
              if (authoritative) {
                records.app_settings.push(mapAppSettingRowForSync(authoritative));
              }
              applied.push({ mutationId: m.id, table: 'app_settings', recordId: key, action: m.action });
            }
          }
        });

        runSqliteTx(sqliteMutations);

        if (betsChanged) {
          invalidateBetsEvaluationCache();
          try {
            db.evaluateBets();
          } catch {}
        }
        if (sqliteChanged) {
          notifyDbMutation('all');
        }
      } catch (err: any) {
        console.error('[SyncRouter] SQLite sync transaction failed:', err?.message || err);
        return res.status(500).json({
          success: false,
          error: 'Failed to apply sync mutations atomically',
        });
      }
    }
  }

  return res.json({
    success: true,
    serverTimestamp,
    applied,
    skipped,
    records,
  });
});

export const syncRouter = router;
