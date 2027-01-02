import { HistoricalMatch, Fixture, EngineSettings, HeadToHeadMeasurement, TeamFormMatch, ScrapedMarketOdds, LeagueStandingTable, LeagueVolatilityRecord, LeagueRuleProfile, DEFAULT_ENGINE_SETTINGS, cleanFixtureId, SlipBet, BetSelection, LeagueRegistryEntry, HydrationTask, HydrationTaskType, HydrationTaskStatus } from './types.js';
import { getCurrentSeason, getFixtureKickoffMs, getUtcDateStr, normalizeDateStr, resolveDateFilter, isMatchStarted } from './dateUtils.js';
import { loggerService } from '../services/loggerService.js';
import { sortFixturesByPopularityInPlace } from './leaguePriority.js';
import {
  CompetitionContext,
  FlashscoreTournamentMeta,
  getTeamJoinKey,
  resolveFixtureAlignment,
  resolveTeamCohort,
  teamMatchScore,
  isPopulatedH2HMeasurement,
  alignH2HMeasurementToFixture,
  projectSingleH2HMeasurementToHistorical,
} from './feedParser.js';
import { isHardExcludedMatch, isSimulationLeague, getLeagueAliases, resolveDisplayCompetitionName, isUnpredictableLeague, cleanStr } from './leagueMapper.js';
import {
  sqliteDb,
  initSqliteSchema,
  ensureUpcomingFixturesColumns,
  isSqliteEnabled,
  getSqliteDbStats,
  checkpointSqliteWal,
  notifyDbMutation,
  registerDbMutationListener,
  registerSqliteCloseHook,
  trySilentSqliteReindexOnMalformed,
  recordFixtureDeletions,
  FIXTURE_DELETIONS_WIPE_SENTINEL,
} from './sqliteClient.js';
import { CalibrationProfile, setActiveCalibrationProfile } from './calibration.js';
import { safeJsonParse } from './safeJson.js';
import {
  extractTeamQueryTokens,
  mapHistoricalMatchRow,
  mapLeagueRuleRow,
  mapLeagueStandingsRow,
  mapScrapedMatchRow,
  mapSyncJobRow,
  parseMelbetOdds,
} from './dbRowMappers.js';
import { evaluateBetSlips, LiveScoreOverride } from './betEvaluator.js';

export type DbClearOrigin = 'fullsync' | 'update_predictions';

// FULL SYNC SPEED — M1 (2027-01-02): how long a "never met" H2H marker
// is trusted before the pair is re-proved with a fresh fetch.
export const NEVER_MET_H2H_MARKER_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// FULL SYNC SPEED — U2 (2027-01-02): how long an "empty shots" marker
// is trusted before the match's df_st_1_ feed is re-proved with a
// fresh fetch. Same 7-day horizon as M1: a finished match's shot feed
// almost never gains data later, and the TTL bounds the staleness if
// it does (the write path below also clears the marker the moment
// shot data lands, so the TTL is only the backstop).
export const EMPTY_SHOTS_MARKER_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// FULL SYNC SPEED — U4 (2027-01-02): how long an "archive attempted,
// 0 new matches" marker is trusted before the league's archive is
// crawled again. Same 7-day horizon as M1/U2; the hist-count check in
// the caller is the primary invalidation (new finished matches since
// the mark clear it immediately), the TTL is the backstop.
export const ARCHIVE_EMPTY_MARKER_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Fix 1 + Fix 5 (coverage 745/1495) — count of *real* unique unstarted
 * matches, not raw upcoming_fixtures rows. Excludes started / LIVE /
 * postponed / cancelled / simulation rows, hard-excluded matches, and
 * un-predictable leagues (friendlies, youth, 3rd divisions), and dedupes
 * `fs_` vs `mb_` rows for the same match by normalised team names + UTC
 * kickoff date (same keying as the UI merged index). Pure function so the
 * counting rule is unit-testable without opening SQLite.
 */
export function countUniqueUnstartedFixtures(fixtures: Fixture[]): number {
  const seen = new Set<string>();
  let count = 0;
  for (const f of fixtures) {
    if (!f?.id) continue;
    if (isMatchStarted(f)) continue;
    if (isHardExcludedMatch(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) continue;
    if (isUnpredictableLeague(f.league, f.leagueName, f.stage)) continue;
    const home = cleanStr(f.homeTeam || '');
    const away = cleanStr(f.awayTeam || '');
    const date = normalizeDateStr(String(f.matchDate || '').trim());
    if (!home || !away || !date) continue;
    const key = `${date}::${home}::${away}`;
    if (seen.has(key)) continue;
    seen.add(key);
    count++;
  }
  return count;
}

export class FootballDB {
  private isInitialized = false;
  private fallbackSettings: EngineSettings = { ...DEFAULT_ENGINE_SETTINGS };
  private unregisterCloseHook: (() => void) | null = null;
  private flashscoreIdLookupCache = new Map<string, { value: string | null; cachedAt: number; epoch: number }>();
  private flashscoreLookupEpoch = 0;
  private registeredLookupInvalidation = false;

  async init(): Promise<void> {
    if (!isSqliteEnabled()) {
      this.isInitialized = false;
      return;
    }
    if (!this.registeredLookupInvalidation) {
      this.registeredLookupInvalidation = true;
      registerDbMutationListener((domain) => {
        if (domain === 'all' || domain === 'upcoming' || domain === 'live' || domain === 'metadata') {
          this.flashscoreLookupEpoch++;
          this.flashscoreIdLookupCache.clear();
        }
      });
    }
    if (!this.unregisterCloseHook) {
      this.unregisterCloseHook = registerSqliteCloseHook(() => {
        this.isInitialized = false;
        this.fallbackSettings = { ...DEFAULT_ENGINE_SETTINGS };
        this.flashscoreLookupEpoch++;
        this.flashscoreIdLookupCache.clear();
      });
    }
    if (this.isInitialized) return;

    try {
      initSqliteSchema();
      ensureUpcomingFixturesColumns(sqliteDb);
      
      // Load settings & persisted out-of-sample calibration profile
      const settingsRow = sqliteDb.prepare("SELECT value FROM app_settings WHERE key = 'engine_settings'").get() as any;
      if (settingsRow && settingsRow.value) {
        try {
          const parsed = JSON.parse(settingsRow.value);
          const merged: EngineSettings = {
            ...DEFAULT_ENGINE_SETTINGS,
            ...(parsed && typeof parsed === 'object' ? parsed : {}),
          };
          this.fallbackSettings = merged;
        } catch {}
      } else {
        this.fallbackSettings = { ...DEFAULT_ENGINE_SETTINGS };
      }

      const calProfile = this.getCalibrationProfile();
      if (calProfile) {
        setActiveCalibrationProfile(calProfile);
      }
      const oddsCalProfile = this.getOddsAnchoredCalibrationProfile();
      if (oddsCalProfile) {
        setActiveCalibrationProfile(oddsCalProfile);
      }

      // Run full-table legacy purges only once per DB hygiene version (write paths already enforce exclusions)
      const DB_HYGIENE_VERSION = 'v2_20261214';
      const dbHygieneRow = sqliteDb
        .prepare("SELECT value FROM app_settings WHERE key = 'db_hygiene_version' LIMIT 1")
        .get() as { value?: string } | undefined;
      if (dbHygieneRow?.value !== DB_HYGIENE_VERSION) {
        this.purgeCyrillicFixtures();
        this.purgeSimulationLeagues();
        this.purgeNonMelbetOddsCache();
        this.purgeEmptyPredictionMeasurements();
        sqliteDb
          .prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('db_hygiene_version', ?)")
          .run(DB_HYGIENE_VERSION);
      }

      // Evaluate pending bets against latest SQLite match results on startup
      this.evaluateBets();

      console.log('[FootballDB] Initialized persistent SQLite database (data/football_engine.db) in WAL mode.');
    } catch (err: any) {
      console.error('[FootballDB] SQLite initialization error:', err?.message);
      loggerService.addLog({
        level: 'ERROR',
        category: 'DATABASE',
        source: 'FootballDB',
        message: `SQLite initialization error: ${err?.message}`,
      });
    }

    this.isInitialized = true;
  }

  async clearAllData(clearRaw = true, origin?: DbClearOrigin): Promise<void> {
    if (!isSqliteEnabled()) return;
    if (origin !== 'fullsync') {
      console.warn(`[FootballDB] Blocked unauthorized clearAllData call (origin=${String(origin || 'none')}). Only fullsync may empty all tables.`);
      loggerService.addLog({
        level: 'WARN',
        category: 'DATABASE',
        source: 'FootballDB',
        message: `Blocked unauthorized clearAllData attempt (origin=${String(origin || 'none')})`,
      });
      return;
    }

    try {
      const runDelete = sqliteDb.transaction(() => {
        const resetTs = Date.now();
        sqliteDb.exec('DELETE FROM historical_matches;');
        sqliteDb.exec('DELETE FROM upcoming_fixtures;');
        // Phase 3 delta sync: a full wipe invalidates every cached delta
        // baseline — record the wipe sentinel so a delta with an older
        // `since` answers fullRefreshRecommended instead of silently
        // returning an empty change set.
        recordFixtureDeletions(sqliteDb, [FIXTURE_DELETIONS_WIPE_SENTINEL], resetTs);
        sqliteDb.exec('DELETE FROM flashscore_scraped_matches;');
        sqliteDb.exec('DELETE FROM predictions;');
        sqliteDb.exec('DELETE FROM prediction_measurements_cache;');
        sqliteDb.exec('DELETE FROM h2h_never_met_markers;');
        sqliteDb.exec('DELETE FROM shots_empty_markers;');
        sqliteDb.exec('DELETE FROM archive_empty_markers;');
        sqliteDb.exec('DELETE FROM match_odds_cache;');
        sqliteDb.prepare('UPDATE league_standings SET deleted_at = ?, sync_updated_at = ? WHERE deleted_at IS NULL').run(resetTs, resetTs);
        sqliteDb.prepare('UPDATE league_performance_rankings SET deleted_at = ?, sync_updated_at = ? WHERE deleted_at IS NULL').run(resetTs, resetTs);
        sqliteDb.exec('DELETE FROM melbet_value_edge_recommendations;');
        sqliteDb.exec('DELETE FROM hydration_queue;');
        sqliteDb.prepare('UPDATE app_settings SET deleted_at = ?, updated_at = ? WHERE key = ? AND deleted_at IS NULL').run(
          resetTs,
          resetTs,
          'imported_league_evaluation_outcomes'
        );
        if (clearRaw) {
          // Minimal-SQLite v5: the raw_feed_data table was dropped, so there
          // is no verbatim feed text left to clear. The flag still resets
          // the league-registry sync cursors so a full reset re-syncs from
          // scratch (live feeds are re-fetched, not restored from storage).
          sqliteDb.exec("UPDATE league_registry SET last_archive_synced_at = NULL, last_fixtures_synced_at = NULL, last_standings_synced_at = NULL, archive_matches_count = 0, standings_teams_count = 0;");
        }
      });
      runDelete();
      checkpointSqliteWal('TRUNCATE');
      notifyDbMutation('all');

      loggerService.addLog({
        level: 'SUCCESS',
        category: 'DATABASE',
        source: 'FootballDB',
        message: `Database tables cleared from SQLite (origin: ${origin})`,
      });
    } catch (err: any) {
      console.error('[FootballDB] Error clearing SQLite tables:', err?.message);
      loggerService.addLog({
        level: 'ERROR',
        category: 'DATABASE',
        source: 'FootballDB',
        message: `Error clearing SQLite tables: ${err?.message}`,
      });
    }
  }

  insertHistoricalMatches(matches: HistoricalMatch[]): number {
    if (!isSqliteEnabled() || matches.length === 0) return 0;
    const validMatches = matches.filter(
      (m) => !isSimulationLeague(m.div, m.leagueName, undefined, undefined, undefined, m.homeTeam, m.awayTeam)
    );
    if (validMatches.length === 0) return 0;

    try {
      const insertStmt = sqliteDb.prepare(`
        INSERT INTO historical_matches (
          id, div, season, match_date, home_team, away_team,
          fthg, ftag, ftr, hthg, htag, hs, as_shots, hst, ast
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          div = COALESCE(NULLIF(excluded.div, ''), historical_matches.div),
          season = COALESCE(NULLIF(excluded.season, ''), historical_matches.season),
          match_date = COALESCE(NULLIF(excluded.match_date, ''), historical_matches.match_date),
          home_team = excluded.home_team,
          away_team = excluded.away_team,
          fthg = excluded.fthg,
          ftag = excluded.ftag,
          ftr = excluded.ftr,
          hthg = COALESCE(excluded.hthg, historical_matches.hthg),
          htag = COALESCE(excluded.htag, historical_matches.htag),
          hs = COALESCE(excluded.hs, historical_matches.hs),
          as_shots = COALESCE(excluded.as_shots, historical_matches.as_shots),
          hst = COALESCE(excluded.hst, historical_matches.hst),
          ast = COALESCE(excluded.ast, historical_matches.ast)
      `);

      const insertMany = sqliteDb.transaction((rows: HistoricalMatch[]) => {
        for (const m of rows) {
          insertStmt.run(
            m.id,
            m.div,
            m.season,
            m.matchDate,
            m.homeTeam,
            m.awayTeam,
            m.fthg,
            m.ftag,
            m.ftr,
            m.hthg ?? null,
            m.htag ?? null,
            m.hs ?? null,
            m.asShots ?? null,
            m.hst ?? null,
            m.ast ?? null
          );
        }
      });

      insertMany(validMatches);
      if (validMatches.length >= 20) {
        checkpointSqliteWal('PASSIVE');
      }
      return validMatches.length;
    } catch (err: any) {
      console.error('[FootballDB] Error inserting historical matches into SQLite:', err?.message);
      loggerService.addLog({
        level: 'ERROR',
        category: 'DATABASE',
        source: 'FootballDB',
        message: `Error inserting historical matches: ${err?.message}`,
      });
      return 0;
    }
  }

  public getAllUpcomingLeagues(): Array<{ league: string; leagueName: string; stage?: string; country?: string }> {
    if (!isSqliteEnabled()) return [];
    try {
      const rows = sqliteDb
        .prepare(`
          SELECT league, league_name, MAX(stage) as stage, MAX(league_url) as league_url
          FROM (
            SELECT league, league_name, stage, league_url
            FROM upcoming_fixtures
            WHERE league IS NOT NULL AND TRIM(league) != ''
              AND league_name IS NOT NULL AND TRIM(league_name) != ''
            UNION ALL
            SELECT league, league_name, stage, NULL as league_url
            FROM predictions
            WHERE league IS NOT NULL AND TRIM(league) != ''
              AND league_name IS NOT NULL AND TRIM(league_name) != ''
              AND (match_state IS NULL OR match_state != 'completed')
              AND (status IS NULL OR status NOT IN ('FINISHED', 'CANCELLED', 'POSTPONED'))
          )
          GROUP BY LOWER(league)
        `)
        .all() as any[];
      return rows
        .filter((r) => !isSimulationLeague(r.league, r.league_name, undefined, r.league_url, r.stage))
        .map((r) => ({
          league: String(r.league).trim(),
          leagueName: String(r.league_name).trim(),
          stage: r.stage ? String(r.stage).trim() : undefined,
        }));
    } catch (err: any) {
      console.warn('[FootballDB] getAllUpcomingLeagues failed:', err?.message);
      return [];
    }
  }

  async saveUpcomingFixtures(fixtures: Fixture[]): Promise<void> {
    this.saveUpcomingFixturesSync(fixtures);
  }

  saveUpcomingFixturesSync(fixtures: Fixture[], options?: { skipPredictionRecovery?: boolean }): void {
    if (!isSqliteEnabled() || fixtures.length === 0) return;
    const seen = new Set<string>();
    const unique = fixtures.filter((f) => {
      if (!f.id || seen.has(f.id)) return false;
      if (isHardExcludedMatch(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) return false;
      seen.add(f.id);
      return true;
    });

    if (unique.length === 0) return;

    const runSaveUpcoming = () => {
      const sqlInsert = `
        INSERT INTO upcoming_fixtures (
          id, provider_id, league, league_name, match_date, kick_off_time, timestamp,
          home_team, away_team, home_badge, away_badge, stage,
          rest_days_home, rest_days_away,
          status, score_json,
          prediction_json, markets_json, most_likely_outcome_json,
          home_stats_json, away_stats_json, measurements_json, h2h_matches_json,
          information_json, statistics_json, market_odds_json,
          feed_path, league_url, flashscore_id, completeness_score, missing_pillars_json, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?,
          ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?, ?
        )
        ON CONFLICT(id) DO UPDATE SET
          provider_id = excluded.provider_id,
          league = COALESCE(NULLIF(excluded.league, ''), upcoming_fixtures.league),
          league_name = COALESCE(NULLIF(excluded.league_name, ''), upcoming_fixtures.league_name),
          match_date = excluded.match_date,
          kick_off_time = excluded.kick_off_time,
          timestamp = COALESCE(excluded.timestamp, upcoming_fixtures.timestamp),
          home_team = excluded.home_team,
          away_team = excluded.away_team,
          home_badge = COALESCE(excluded.home_badge, upcoming_fixtures.home_badge),
          away_badge = COALESCE(excluded.away_badge, upcoming_fixtures.away_badge),
          stage = COALESCE(excluded.stage, upcoming_fixtures.stage),
          rest_days_home = COALESCE(excluded.rest_days_home, upcoming_fixtures.rest_days_home),
          rest_days_away = COALESCE(excluded.rest_days_away, upcoming_fixtures.rest_days_away),
          status = excluded.status,
          score_json = COALESCE(excluded.score_json, upcoming_fixtures.score_json),
          prediction_json = COALESCE(excluded.prediction_json, upcoming_fixtures.prediction_json),
          markets_json = COALESCE(excluded.markets_json, upcoming_fixtures.markets_json),
          most_likely_outcome_json = COALESCE(excluded.most_likely_outcome_json, upcoming_fixtures.most_likely_outcome_json),
          home_stats_json = COALESCE(excluded.home_stats_json, upcoming_fixtures.home_stats_json),
          away_stats_json = COALESCE(excluded.away_stats_json, upcoming_fixtures.away_stats_json),
          measurements_json = COALESCE(excluded.measurements_json, upcoming_fixtures.measurements_json),
          h2h_matches_json = COALESCE(excluded.h2h_matches_json, upcoming_fixtures.h2h_matches_json),
          information_json = CASE
            WHEN excluded.information_json IS NOT NULL AND excluded.information_json != '[]'
            THEN excluded.information_json
            ELSE upcoming_fixtures.information_json
          END,
          statistics_json = CASE
            WHEN excluded.statistics_json IS NOT NULL AND excluded.statistics_json != '[]'
            THEN excluded.statistics_json
            ELSE upcoming_fixtures.statistics_json
          END,
          market_odds_json = COALESCE(excluded.market_odds_json, upcoming_fixtures.market_odds_json),
          feed_path = COALESCE(excluded.feed_path, upcoming_fixtures.feed_path),
          league_url = COALESCE(NULLIF(excluded.league_url, ''), upcoming_fixtures.league_url),
          flashscore_id = COALESCE(NULLIF(excluded.flashscore_id, ''), upcoming_fixtures.flashscore_id),
          completeness_score = COALESCE(excluded.completeness_score, upcoming_fixtures.completeness_score),
          missing_pillars_json = COALESCE(excluded.missing_pillars_json, upcoming_fixtures.missing_pillars_json),
          updated_at = excluded.updated_at
      `;

      let insertStmt;
      try {
        insertStmt = sqliteDb.prepare(sqlInsert);
      } catch (prepErr: any) {
        if (
          String(prepErr?.message || '').includes('no column named') ||
          String(prepErr?.message || '').includes('no such column')
        ) {
          ensureUpcomingFixturesColumns(sqliteDb);
          insertStmt = sqliteDb.prepare(sqlInsert);
        } else {
          throw prepErr;
        }
      }

      const syncPredLiveStmt = sqliteDb.prepare(`
        UPDATE predictions
        SET status = ?,
            match_state = CASE WHEN ? IN ('FINISHED', 'CANCELLED', 'POSTPONED') THEN 'completed' ELSE match_state END,
            home_score = COALESCE(?, home_score),
            away_score = COALESCE(?, away_score)
        WHERE fixture_id IN (?, ?, ?)
      `);

      // Build lookup for stored predictions so newly scraped mb_ fixtures preserve/inherit existing predictions
      interface StoredPredAttachment {
        prediction: any;
        markets?: any;
        mostLikelyOutcome?: any;
        homeTeam: string;
        awayTeam: string;
        matchDate: string;
      }
      const needsPredRecovery = !options?.skipPredictionRecovery && unique.some((f) => !f.prediction);
      const predById = new Map<string, StoredPredAttachment>();
      const predByTeamDate = new Map<string, StoredPredAttachment>();
      const predByDateBucket = new Map<string, StoredPredAttachment[]>();
      const normTeamForJoin = (name?: string, comp?: CompetitionContext | string | null) =>
        getTeamJoinKey(name, comp);

      if (needsPredRecovery) {
        try {
          const targetPredIds = new Set<string>();
          const targetPredDates = new Set<string>();
          for (const uf of unique) {
            if (uf.prediction) continue;
            if (uf.id) {
              targetPredIds.add(uf.id);
              const cid = cleanFixtureId(uf.id);
              if (cid) targetPredIds.add(cid);
            }
            const ud = normalizeDateStr(uf.matchDate || '');
            if (ud) {
              targetPredDates.add(ud);
              const bd = new Date(`${ud}T12:00:00Z`);
              if (!isNaN(bd.getTime())) {
                targetPredDates.add(getUtcDateStr(-1, bd));
                targetPredDates.add(getUtcDateStr(1, bd));
              }
            }
          }

          const predIter = sqliteDb
            .prepare(
              `SELECT fixture_id, match_date, home_team, away_team, full_fixture_json,
                      home_xg, away_xg, home_win_prob, draw_prob, away_win_prob,
                      over15_prob, over25_prob, over35_prob, btts_prob,
                      tip_key, tip_name, tip_prob
               FROM predictions
               WHERE (match_state IS NULL OR LOWER(match_state) != 'completed')
                 AND UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('FINISHED', 'FT', 'AET', 'AP', 'CANCELLED', 'CANCELED', 'POSTPONED', 'ABANDONED', 'SUSPENDED')`
            )
            .iterate() as IterableIterator<any>;

          for (const pr of predIter) {
            const fid = String(pr.fixture_id || '').trim();
            const cid = fid ? cleanFixtureId(fid) : '';
            const rawDate = normalizeDateStr(String(pr.match_date || ''));
            const idMatches = Boolean((fid && targetPredIds.has(fid)) || (cid && targetPredIds.has(cid)));
            const dateMatches = Boolean(rawDate && targetPredDates.has(rawDate));
            if (!idMatches && !dateMatches) continue;

            let parsedFix: any = null;
            if (pr.full_fixture_json) {
              try {
                parsedFix = JSON.parse(pr.full_fixture_json);
              } catch {}
            }
            const hasScalar =
              pr.home_win_prob !== null && pr.home_win_prob !== undefined;
            const predObj =
              parsedFix?.prediction ||
              (hasScalar
                ? {
                    homeXG: Number(pr.home_xg ?? 0),
                    awayXG: Number(pr.away_xg ?? 0),
                    homeWinProb: Number(pr.home_win_prob ?? 0),
                    drawProb: Number(pr.draw_prob ?? 0),
                    awayWinProb: Number(pr.away_win_prob ?? 0),
                    over15Prob: Number(pr.over15_prob ?? 0),
                    over25Prob: Number(pr.over25_prob ?? 0),
                    over35Prob: Number(pr.over35_prob ?? 0),
                    bttsProb: Number(pr.btts_prob ?? 0),
                    ...(pr.tip_key
                      ? {
                          mostLikelyOutcome: {
                            marketKey: pr.tip_key,
                            selection: pr.tip_name || pr.tip_key,
                            probability: Number(pr.tip_prob ?? 0),
                          },
                        }
                      : {}),
                  }
                : null);

            if (!predObj) continue;
            const hTeam = String(parsedFix?.homeTeam || pr.home_team || '');
            const aTeam = String(parsedFix?.awayTeam || pr.away_team || '');
            const dStr = normalizeDateStr(String(parsedFix?.matchDate || pr.match_date || ''));
            const entry: StoredPredAttachment = {
              prediction: predObj,
              markets: parsedFix?.markets,
              mostLikelyOutcome: parsedFix?.mostLikelyOutcome || predObj.mostLikelyOutcome,
              homeTeam: hTeam,
              awayTeam: aTeam,
              matchDate: dStr,
            };
            if (fid) {
              predById.set(fid, entry);
              if (cid) predById.set(cid, entry);
            }
            const predCompCtx: CompetitionContext = {
              div: parsedFix?.league || undefined,
              leagueName: parsedFix?.leagueName || undefined,
              stage: parsedFix?.stage || undefined,
            };
            const hk = normTeamForJoin(hTeam, predCompCtx);
            const ak = normTeamForJoin(aTeam, predCompCtx);
            if (hk && ak && dStr) {
              predByTeamDate.set(`${dStr}__${hk}__${ak}`, entry);
              const bucket = predByDateBucket.get(dStr) || [];
              bucket.push(entry);
              predByDateBucket.set(dStr, bucket);
            }
          }
        } catch {}
      }

      const resolveStoredAttachment = (f: Fixture): StoredPredAttachment | undefined => {
        if (!needsPredRecovery || (predById.size === 0 && predByDateBucket.size === 0)) {
          return undefined;
        }
        const cid = cleanFixtureId(f.id);
        const byId = predById.get(f.id) || (cid ? predById.get(cid) : undefined);
        if (byId) return byId;

        const dStr = normalizeDateStr(f.matchDate || '');
        const fixCompCtx: CompetitionContext = {
          div: f.league,
          leagueName: f.leagueName,
          stage: f.stage,
        };
        const hk = normTeamForJoin(f.homeTeam, fixCompCtx);
        const ak = normTeamForJoin(f.awayTeam, fixCompCtx);
        if (!dStr || !hk || !ak) return undefined;

        const baseDate = new Date(`${dStr}T12:00:00Z`);
        const dateWindow = isNaN(baseDate.getTime())
          ? [dStr]
          : [dStr, getUtcDateStr(-1, baseDate), getUtcDateStr(1, baseDate)];

        for (const dw of dateWindow) {
          const exact = predByTeamDate.get(`${dw}__${hk}__${ak}`);
          if (exact) return exact;
        }

        let bestMatch: { entry: StoredPredAttachment; score: number } | null = null;
        for (const dw of dateWindow) {
          const bucket = predByDateBucket.get(dw);
          if (!bucket) continue;
          for (const cand of bucket) {
            const hScore = teamMatchScore(f.homeTeam, cand.homeTeam);
            if (hScore < 80) continue;
            const aScore = teamMatchScore(f.awayTeam, cand.awayTeam);
            if (aScore < 80) continue;
            const total = hScore + aScore;
            if (!bestMatch || total > bestMatch.score) {
              bestMatch = { entry: cand, score: total };
            }
          }
        }
        return bestMatch?.entry;
      };

      const now = new Date().toISOString();
      const insertMany = sqliteDb.transaction((rows: Fixture[]) => {
        for (const f of rows) {
          const recovered = !f.prediction ? resolveStoredAttachment(f) : undefined;
          const effectivePrediction = f.prediction || recovered?.prediction;
          const effectiveMarkets = f.markets || recovered?.markets;
          const effectiveMlo = f.mostLikelyOutcome || recovered?.mostLikelyOutcome || effectivePrediction?.mostLikelyOutcome;
          const resolvedMeasurements = f.measurements || effectivePrediction?.measurements;

          let leanPredictionJson: string | null = null;
          if (effectivePrediction) {
            const { measurements: _pm, marketOdds: _pmo, mostLikelyOutcome: _pml, ...restPred } = effectivePrediction;
            leanPredictionJson = JSON.stringify(restPred);
          }
          insertStmt.run(
            f.id,
            f.providerId || 'FLASHSCORE',
            String(f.league),
            f.leagueName,
            f.matchDate,
            f.kickOffTime,
            f.timestamp ? Number(f.timestamp) : null,
            f.homeTeam,
            f.awayTeam,
            f.homeBadge || null,
            f.awayBadge || null,
            f.stage || null,
            f.restDaysHome ?? null,
            f.restDaysAway ?? null,
            f.status || 'SCHEDULED',
            f.score ? JSON.stringify(f.score) : null,
            leanPredictionJson,
            effectiveMarkets ? JSON.stringify(effectiveMarkets) : null,
            effectiveMlo ? JSON.stringify(effectiveMlo) : null,
            f.homeStats ? JSON.stringify(f.homeStats) : null,
            f.awayStats ? JSON.stringify(f.awayStats) : null,
            resolvedMeasurements ? JSON.stringify(resolvedMeasurements) : null,
            f.h2hMatches ? JSON.stringify(f.h2hMatches) : null,
            f.information ? JSON.stringify(f.information) : null,
            f.statistics ? JSON.stringify(f.statistics) : null,
            f.marketOdds ? JSON.stringify(f.marketOdds) : null,
            (f as any).feed_path || null,
            f.leagueUrl || (f as any).league_url || null,
            f.flashscoreId || (f as any).flashscore_id || null,
            typeof f.completenessScore === 'number' && Number.isFinite(f.completenessScore)
              ? f.completenessScore
              : typeof (f as any).completeness_score === 'number' && Number.isFinite((f as any).completeness_score)
                ? (f as any).completeness_score
                : null,
            Array.isArray(f.missingPillars)
              ? JSON.stringify(f.missingPillars)
              : typeof (f as any).missing_pillars_json === 'string'
                ? (f as any).missing_pillars_json
                : Array.isArray((f as any).missing_pillars)
                  ? JSON.stringify((f as any).missing_pillars)
                  : null,
            now
          );
          if (f.status === 'LIVE' || f.status === 'FINISHED' || f.status === 'CANCELLED' || f.status === 'POSTPONED') {
            const cleanId = cleanFixtureId(f.id);
            syncPredLiveStmt.run(
              f.status,
              f.status,
              f.score?.home ?? null,
              f.score?.away ?? null,
              cleanId,
              `fs_${cleanId}`,
              `mb_${cleanId}`
            );
          }
        }
      });

      insertMany(unique);
      notifyDbMutation('upcoming');
    };

    try {
      runSaveUpcoming();
    } catch (err: any) {
      if (trySilentSqliteReindexOnMalformed(err)) {
        try {
          runSaveUpcoming();
          return;
        } catch (retryErr: any) {
          console.error('[FootballDB] Error saving upcoming fixtures to SQLite:', retryErr?.message);
          loggerService.addLog({
            level: 'ERROR',
            category: 'DATABASE',
            source: 'FootballDB',
            message: `Error saving upcoming fixtures: ${retryErr?.message}`,
          });
          return;
        }
      }
      console.error('[FootballDB] Error saving upcoming fixtures to SQLite:', err?.message);
      loggerService.addLog({
        level: 'ERROR',
        category: 'DATABASE',
        source: 'FootballDB',
        message: `Error saving upcoming fixtures: ${err?.message}`,
      });
    }
  }

  clearPredictionsOnUpcomingFixtures(fixtureIds: string[]): void {
    if (!isSqliteEnabled() || !fixtureIds || fixtureIds.length === 0) return;
    try {
      const stmt = sqliteDb.prepare(`
        UPDATE upcoming_fixtures
        SET prediction_json = NULL,
            markets_json = NULL,
            most_likely_outcome_json = NULL,
            home_stats_json = NULL,
            away_stats_json = NULL,
            measurements_json = NULL,
            updated_at = ?
        WHERE id = ?
      `);
      const now = new Date().toISOString();
      const clearTx = sqliteDb.transaction((ids: string[]) => {
        for (const id of ids) {
          stmt.run(now, id);
        }
      });
      clearTx(fixtureIds);
      notifyDbMutation('upcoming');
    } catch (err: any) {
      console.warn('[FootballDB] Notice clearing stale predictions on upcoming_fixtures:', err?.message);
    }
  }

  clearAllPredictionData(): void {
    if (!isSqliteEnabled()) return;
    try {
      const now = new Date().toISOString();
      const clearTx = sqliteDb.transaction(() => {
        // Phase 3 delta sync: this wipes the prediction payload every cached
        // fixture carries, so it must bump updated_at like every other
        // upcoming_fixtures write — otherwise a delta client never learns
        // the predictions were cleared.
        sqliteDb.prepare(`
          UPDATE upcoming_fixtures
          SET prediction_json = NULL,
              markets_json = NULL,
              most_likely_outcome_json = NULL,
              home_stats_json = NULL,
              away_stats_json = NULL,
              measurements_json = NULL,
              updated_at = ?
        `).run(now);
        sqliteDb.exec('DELETE FROM prediction_measurements_cache;');
      });
      clearTx();
      checkpointSqliteWal('PASSIVE');
      notifyDbMutation('predictions');

      loggerService.addLog({
        level: 'INFO',
        category: 'DATABASE',
        source: 'FootballDB',
        message: 'Cleared existing upcoming prediction payloads and measurement cache prior to recalculation',
      });
    } catch (err: any) {
      console.warn('[FootballDB] Notice clearing all prediction data:', err?.message);
    }
  }

  updateUpcomingFixtureStatuses(
    updates: Array<{ id: string; status: string; kickOffTime?: string; score?: { home: number; away: number } }>,
    options?: { skipNotify?: boolean }
  ): void {
    if (!isSqliteEnabled() || !updates || updates.length === 0) return;
    try {
      const stmt = sqliteDb.prepare(`
        UPDATE upcoming_fixtures
        SET status = ?,
            kick_off_time = COALESCE(?, kick_off_time),
            score_json = COALESCE(?, score_json),
            updated_at = ?
        WHERE id IN (?, ?, ?)
      `);
      const syncPredStmt = sqliteDb.prepare(`
        UPDATE predictions
        SET status = ?,
            match_state = CASE WHEN ? IN ('FINISHED', 'CANCELLED', 'POSTPONED') THEN 'completed' ELSE match_state END,
            home_score = COALESCE(?, home_score),
            away_score = COALESCE(?, away_score)
        WHERE fixture_id IN (?, ?, ?)
      `);
      const now = new Date().toISOString();
      const applyUpdates = sqliteDb.transaction((items: typeof updates) => {
        for (const u of items) {
          const cleanId = cleanFixtureId(u.id);
          stmt.run(
            u.status,
            u.kickOffTime || null,
            u.score ? JSON.stringify(u.score) : null,
            now,
            u.id,
            `fs_${cleanId}`,
            `mb_${cleanId}`
          );
          syncPredStmt.run(
            u.status,
            u.status,
            u.score?.home ?? null,
            u.score?.away ?? null,
            cleanId,
            `fs_${cleanId}`,
            `mb_${cleanId}`
          );
        }
      });
      applyUpdates(updates);
      if (!options?.skipNotify) {
        notifyDbMutation('live');
      }
    } catch (err: any) {
      console.warn('[FootballDB] Notice updating upcoming fixture statuses:', err?.message);
    }
  }

  getUpcomingFixturesCount(): number {
    if (!isSqliteEnabled()) return 0;
    try {
      // Fix 1 (coverage 745/1495): the old `SELECT COUNT(*) ... WHERE status
      // != 'FINISHED'` counted dead rows (started/LIVE/postponed/cancelled/
      // simulation) and `fs_`/`mb_` duplicates for the same match. Count
      // unique unstarted matches instead (see countUniqueUnstartedFixtures).
      const rows = sqliteDb
        .prepare(
          'SELECT id, home_team, away_team, match_date, kick_off_time, timestamp, status, league, league_name, league_url, stage FROM upcoming_fixtures'
        )
        .all() as any[];
      const fixtures = rows.map((r) => ({
        id: String(r.id),
        homeTeam: r.home_team,
        awayTeam: r.away_team,
        matchDate: r.match_date,
        kickOffTime: r.kick_off_time,
        timestamp: r.timestamp,
        status: r.status,
        league: r.league,
        leagueName: r.league_name,
        leagueUrl: r.league_url,
        stage: r.stage,
      })) as Fixture[];
      return countUniqueUnstartedFixtures(fixtures);
    } catch (err: any) {
      console.error('[FootballDB] Error getting upcoming fixtures count:', err?.message);
      return 0;
    }
  }

  getUpcomingDateCounts(dates: string[]): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const d of dates) {
      counts[d] = 0;
    }
    if (!isSqliteEnabled() || dates.length === 0) return counts;
    try {
      const placeholders = dates.map(() => '?').join(', ');
      const rows = sqliteDb
        .prepare(
          `SELECT match_date, COUNT(*) as count FROM upcoming_fixtures WHERE status NOT IN ('FINISHED', 'CANCELLED', 'POSTPONED') AND match_date IN (${placeholders}) GROUP BY match_date`
        )
        .all(...dates) as any[];
      for (const r of rows) {
        counts[String(r.match_date)] = Number(r.count) || 0;
      }
      return counts;
    } catch (err: any) {
      console.error('[FootballDB] Error getting upcoming date counts:', err?.message);
      return counts;
    }
  }

  hasCyrillicUpcomingData(): boolean {
    if (!isSqliteEnabled()) return false;
    try {
      const row = sqliteDb
        .prepare(
          "SELECT 1 as found FROM upcoming_fixtures WHERE league_name GLOB '*[А-Яа-яЁё]*' OR stage GLOB '*[А-Яа-яЁё]*' OR home_team GLOB '*[А-Яа-яЁё]*' OR away_team GLOB '*[А-Яа-яЁё]*' LIMIT 1"
        )
        .get() as any;
      return Boolean(row?.found);
    } catch {
      return false;
    }
  }

  purgeUnstartedLegacyUpcomingFixtures(): number {
    if (!isSqliteEnabled()) return 0;
    try {
      // Spare rows updated in the last 2 days: the Full Data Sync saves
      // Flashscore-only (not on Melbet) fixtures as fs_ rows every run so
      // they stay listed without a prediction. Without this, a sync whose
      // Flashscore lane fails would purge those rows in the Melbet lane
      // before they could be re-saved. Genuinely stale legacy rows (old or
      // missing updated_at) are still purged.
      const res = sqliteDb
        .prepare(
          `DELETE FROM upcoming_fixtures
           WHERE id NOT LIKE 'mb_%'
             AND COALESCE(UPPER(provider_id), '') != 'MELBET'
             AND UPPER(COALESCE(status, 'SCHEDULED')) IN ('SCHEDULED', 'TIMED')
             AND (updated_at IS NULL OR datetime(updated_at) < datetime('now', '-2 days'))
             AND (
               prediction_json IS NULL
               OR EXISTS (
                 SELECT 1 FROM predictions p
                 WHERE p.fixture_id = upcoming_fixtures.id
                    OR p.fixture_id = REPLACE(upcoming_fixtures.id, 'fs_', '')
               )
             )`
        )
        .run();
      const removed = Number(res.changes || 0);
      if (removed > 0) {
        notifyDbMutation('upcoming');
      }
      return removed;
    } catch (err: any) {
      console.warn('[FootballDB] Error purging legacy unstarted upcoming fixtures:', err?.message);
      return 0;
    }
  }

  purgeCyrillicFixtures(): number {
    if (!isSqliteEnabled()) return 0;
    try {
      let removed = 0;
      const runClean = sqliteDb.transaction(() => {
        const res1 = sqliteDb
          .prepare(
            "DELETE FROM upcoming_fixtures WHERE league_name GLOB '*[А-Яа-яЁё]*' OR stage GLOB '*[А-Яа-яЁё]*' OR home_team GLOB '*[А-Яа-яЁё]*' OR away_team GLOB '*[А-Яа-яЁё]*'"
          )
          .run();
        const res2 = sqliteDb
          .prepare(
            "DELETE FROM flashscore_scraped_matches WHERE league_name GLOB '*[А-Яа-яЁё]*' OR country GLOB '*[А-Яа-яЁё]*' OR stage GLOB '*[А-Яа-яЁё]*' OR home_name GLOB '*[А-Яа-яЁё]*' OR away_name GLOB '*[А-Яа-яЁё]*'"
          )
          .run();
        const res3 = sqliteDb
          .prepare(
            "DELETE FROM predictions WHERE league_name GLOB '*[А-Яа-яЁё]*' OR home_team GLOB '*[А-Яа-яЁё]*' OR away_team GLOB '*[А-Яа-яЁё]*'"
          )
          .run();
        removed = (res1.changes || 0) + (res2.changes || 0) + (res3.changes || 0);
      });
      runClean();
      if (removed > 0) {
        loggerService.addLog({
          level: 'INFO',
          category: 'DATABASE',
          source: 'FootballDB',
          message: `Purged ${removed} Russian/Cyrillic-encoded cached records so English feeds reload cleanly`,
        });
      }
      return removed;
    } catch (err: any) {
      console.error('[FootballDB] Error purging Cyrillic fixtures:', err?.message);
      loggerService.addLog({
        level: 'ERROR',
        category: 'DATABASE',
        source: 'FootballDB',
        message: `Error purging Cyrillic fixtures: ${err?.message}`,
      });
      return 0;
    }
  }

  purgeSimulationLeagues(): number {
    if (!isSqliteEnabled()) return 0;
    try {
      let removed = 0;
      const runClean = sqliteDb.transaction(() => {
        const upRows = sqliteDb
          .prepare('SELECT id, league, league_name, league_url, stage, home_team, away_team FROM upcoming_fixtures')
          .all() as any[];
        const delUp = sqliteDb.prepare('DELETE FROM upcoming_fixtures WHERE id = ?');
        const deletedIds: string[] = [];
        for (const r of upRows) {
          if (isSimulationLeague(r.league, r.league_name, undefined, r.league_url, r.stage, r.home_team, r.away_team)) {
            delUp.run(r.id);
            deletedIds.push(String(r.id));
            removed++;
          }
        }
        // Phase 3 delta sync: record tombstones so delta clients drop them.
        if (deletedIds.length > 0) recordFixtureDeletions(sqliteDb, deletedIds);

        const predRows = sqliteDb
          .prepare('SELECT fixture_id, league, league_name, stage, home_team, away_team FROM predictions')
          .all() as any[];
        const delPred = sqliteDb.prepare('DELETE FROM predictions WHERE fixture_id = ?');
        for (const r of predRows) {
          if (isSimulationLeague(r.league, r.league_name, undefined, undefined, r.stage, r.home_team, r.away_team)) {
            delPred.run(r.fixture_id);
            removed++;
          }
        }

        const histRows = sqliteDb
          .prepare('SELECT id, div, home_team, away_team FROM historical_matches')
          .all() as any[];
        const delHist = sqliteDb.prepare('DELETE FROM historical_matches WHERE id = ?');
        for (const r of histRows) {
          if (isSimulationLeague(r.div, r.div, undefined, undefined, undefined, r.home_team, r.away_team)) {
            delHist.run(r.id);
            removed++;
          }
        }

        const scrapedRows = sqliteDb
          .prepare('SELECT match_id, league_name, country, stage, home_name, away_name FROM flashscore_scraped_matches')
          .all() as any[];
        const delScraped = sqliteDb.prepare('DELETE FROM flashscore_scraped_matches WHERE match_id = ?');
        for (const r of scrapedRows) {
          if (isSimulationLeague(undefined, r.league_name || r.stage, r.country, undefined, r.stage, r.home_name, r.away_name)) {
            delScraped.run(r.match_id);
            removed++;
          }
        }

        const standingRows = sqliteDb
          .prepare('SELECT league_code, league_name, country, league_url FROM league_standings WHERE deleted_at IS NULL')
          .all() as any[];
        const cleanTs = Date.now();
        const delStanding = sqliteDb.prepare(
          'UPDATE league_standings SET deleted_at = ?, sync_updated_at = ? WHERE league_code = ? AND deleted_at IS NULL'
        );
        for (const r of standingRows) {
          if (isSimulationLeague(r.league_code, r.league_name, r.country, r.league_url)) {
            delStanding.run(cleanTs, cleanTs, r.league_code);
            removed++;
          }
        }

        const volRows = sqliteDb
          .prepare('SELECT league_id, league_name FROM league_volatility')
          .all() as any[];
        const delVol = sqliteDb.prepare('DELETE FROM league_volatility WHERE league_id = ?');
        for (const r of volRows) {
          if (isSimulationLeague(r.league_id, r.league_name)) {
            delVol.run(r.league_id);
            removed++;
          }
        }
      });

      runClean();
      if (removed > 0) {
        checkpointSqliteWal('PASSIVE');
        notifyDbMutation('all');
        loggerService.addLog({
          level: 'INFO',
          category: 'DATABASE',
          source: 'FootballDB',
          message: `Purged ${removed} simulation/virtual/esports league records from SQLite`,
        });
      }
      return removed;
    } catch (err: any) {
      console.error('[FootballDB] Error purging simulation leagues:', err?.message);
      return 0;
    }
  }

  getFixtureById(id: string): Fixture | null {
    if (!isSqliteEnabled() || !id) return null;
    const cleanId = cleanFixtureId(id);
    
    try {
      // 1. Check upcoming_fixtures
      const row = sqliteDb
        .prepare("SELECT * FROM upcoming_fixtures WHERE id IN (?, ?, ?, ?, ?) LIMIT 1")
        .get(id, cleanId, `fs_${cleanId}`, `mb_${cleanId}`, `scraped_${cleanId}`) as any;
      if (row) {
        if (isSimulationLeague(row.league, row.league_name, undefined, row.league_url, row.stage, row.home_team, row.away_team)) {
          return null;
        }
        return {
          id: String(row.id),
          providerId: (row.provider_id as any) || 'FLASHSCORE',
          league: String(row.league || ''),
          leagueName: String(row.league_name || row.league || ''),
          leagueUrl: row.league_url ? String(row.league_url) : undefined,
          matchDate: String(row.match_date || ''),
          kickOffTime: String(row.kick_off_time || ''),
          timestamp: row.timestamp !== null && row.timestamp !== undefined ? Number(row.timestamp) : undefined,
          homeTeam: String(row.home_team || ''),
          awayTeam: String(row.away_team || ''),
          homeBadge: row.home_badge ? String(row.home_badge) : undefined,
          awayBadge: row.away_badge ? String(row.away_badge) : undefined,
          stage: row.stage ? String(row.stage) : undefined,
          restDaysHome: row.rest_days_home !== null ? Number(row.rest_days_home) : undefined,
          restDaysAway: row.rest_days_away !== null ? Number(row.rest_days_away) : undefined,
          status: (row.status as any) || 'SCHEDULED',
          score: safeJsonParse(row.score_json, undefined),
          prediction: (() => {
            const pred = safeJsonParse<any>(row.prediction_json, undefined);
            if (!pred) return undefined;
            const meas = safeJsonParse(row.measurements_json, undefined);
            const mlo = safeJsonParse(row.most_likely_outcome_json, undefined);
            const odds = parseMelbetOdds(row.market_odds_json);
            if (!pred.measurements && meas) pred.measurements = meas;
            if (!pred.mostLikelyOutcome && mlo) pred.mostLikelyOutcome = mlo;
            if (!pred.marketOdds && odds) pred.marketOdds = odds;
            return pred;
          })(),
          markets: safeJsonParse(row.markets_json, undefined),
          mostLikelyOutcome: safeJsonParse(row.most_likely_outcome_json, undefined),
          homeStats: safeJsonParse(row.home_stats_json, undefined),
          awayStats: safeJsonParse(row.away_stats_json, undefined),
          measurements: safeJsonParse(row.measurements_json, undefined),
          h2hMatches: safeJsonParse(row.h2h_matches_json, undefined),
          information: safeJsonParse(row.information_json, undefined),
          statistics: safeJsonParse(row.statistics_json, undefined),
          flashscoreId: row.flashscore_id ? String(row.flashscore_id) : undefined,
          completenessScore:
            row.completeness_score !== null && row.completeness_score !== undefined
              ? Number(row.completeness_score)
              : undefined,
          missingPillars: row.missing_pillars_json ? safeJsonParse(row.missing_pillars_json, undefined) : undefined,
          marketOdds: parseMelbetOdds(row.market_odds_json),
        };
      }

      // 2. Check historical_matches table
      const histRow = sqliteDb.prepare(
        "SELECT * FROM historical_matches WHERE id = ? OR id = ? OR id = ? OR id = ? LIMIT 1"
      ).get(id, cleanId, `fs_hist_${cleanId}`, `hist_${cleanId}`) as any;

      if (histRow) {
        if (isSimulationLeague(histRow.div, histRow.div, undefined, undefined, undefined, histRow.home_team, histRow.away_team)) {
          return null;
        }
        const fthg = Number(histRow.fthg) || 0;
        const ftag = Number(histRow.ftag) || 0;
        const homeShots = histRow.hs !== null && histRow.hs !== undefined ? Number(histRow.hs) : undefined;
        const awayShots = histRow.as_shots !== null && histRow.as_shots !== undefined ? Number(histRow.as_shots) : undefined;
        const homeTarget = histRow.hst !== null && histRow.hst !== undefined ? Number(histRow.hst) : undefined;
        const awayTarget = histRow.ast !== null && histRow.ast !== undefined ? Number(histRow.ast) : undefined;

        const stats: Array<{ category: string; homeValue?: any; awayValue?: any }> = [];
        if (homeShots !== undefined && awayShots !== undefined) {
          stats.push({ category: 'Goal Attempts', homeValue: homeShots, awayValue: awayShots });
        }
        if (homeTarget !== undefined && awayTarget !== undefined) {
          stats.push({ category: 'Shots on Goal', homeValue: homeTarget, awayValue: awayTarget });
        }
        stats.push({ category: 'Goals', homeValue: fthg, awayValue: ftag });

        const info = [
          { category: 'Match Date', value: String(histRow.match_date) },
          { category: 'Competition', value: String(histRow.div) },
          { category: 'Status', value: 'Full Time' },
          { category: 'Result', value: `${fthg} - ${ftag}` },
        ];

        return {
          id: String(histRow.id),
          providerId: 'FLASHSCORE',
          league: String(histRow.div),
          leagueName: String(histRow.div),
          matchDate: normalizeDateStr(String(histRow.match_date)),
          kickOffTime: 'FT',
          homeTeam: String(histRow.home_team),
          awayTeam: String(histRow.away_team),
          status: 'FINISHED' as const,
          score: { home: fthg, away: ftag },
          statistics: stats,
          information: info,
        };
      }
    } catch (err: any) {
      console.error('[FootballDB] Error getting fixture by ID:', err?.message);
    }

    return null;
  }

  getUpcomingFixtures(
    filterOrLeague?: string | {
      league?: string;
      dateFilter?: string;
      date?: string;
      startDate?: string;
      endDate?: string;
      limit?: number;
      skipSort?: boolean;
      skipPredictionBlobs?: boolean;
      listProjection?: boolean;
      /**
       * Phase 3 delta sync: only return rows whose `updated_at` (ISO text)
       * is strictly newer than this value. When set, callers usually also
       * set `includeTerminal` so fixtures that left the upcoming set
       * (FINISHED / CANCELLED / POSTPONED) are returned for classification
       * into `removedIds` instead of silently disappearing from the delta.
       */
      updatedSince?: string;
      includeTerminal?: boolean;
    },
    _dateFilterLegacy?: string
  ): Fixture[] {
    if (!isSqliteEnabled()) return [];
    try {
      let leagueFilter: string | undefined;
      let dateFilter: string | undefined;
      let dateParam: string | undefined;
      let rowLimit = 100000;
      let skipSort = false;
      let skipPredictionBlobs = false;
      let listProjection = false;
      let updatedSince: string | undefined;
      let includeTerminal = false;

      if (typeof filterOrLeague === 'object' && filterOrLeague !== null) {
        leagueFilter = filterOrLeague.league;
        dateFilter = filterOrLeague.dateFilter;
        dateParam = filterOrLeague.date;
        if (filterOrLeague.limit && filterOrLeague.limit > 0) rowLimit = filterOrLeague.limit;
        skipSort = Boolean(filterOrLeague.skipSort);
        skipPredictionBlobs = Boolean(filterOrLeague.skipPredictionBlobs);
        listProjection = Boolean(filterOrLeague.listProjection);
        updatedSince = filterOrLeague.updatedSince;
        includeTerminal = Boolean(filterOrLeague.includeTerminal);
      } else {
        leagueFilter = typeof filterOrLeague === 'string' ? filterOrLeague : undefined;
        dateFilter = _dateFilterLegacy;
      }

      const selectCols = skipPredictionBlobs
        ? `id, provider_id, league, league_name, league_url, flashscore_id, completeness_score, missing_pillars_json,
           match_date, kick_off_time, timestamp,
           home_team, away_team, home_badge, away_badge, stage,
           rest_days_home, rest_days_away, status, score_json,
           (prediction_json IS NOT NULL) AS has_prediction,
           information_json, statistics_json, market_odds_json`
        : listProjection
        ? `id, provider_id, league, league_name, league_url, flashscore_id, completeness_score, missing_pillars_json,
           match_date, kick_off_time, timestamp,
           home_team, away_team, home_badge, away_badge, stage, status,
           score_json, prediction_json, markets_json, most_likely_outcome_json, market_odds_json`
        : '*';

      // Phase 3 delta sync: when a caller asks for terminal rows as well,
      // the status exclusion is skipped so finished/cancelled fixtures can
      // be classified into removedIds; otherwise the upcoming list keeps
      // its long-standing "not finished" shape.
      let query = includeTerminal
        ? `SELECT ${selectCols} FROM upcoming_fixtures WHERE 1 = 1`
        : `SELECT ${selectCols} FROM upcoming_fixtures WHERE UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('FINISHED', 'FT', 'AET', 'AP', 'CANCELLED', 'CANCELED', 'POSTPONED', 'ABANDONED', 'SUSPENDED')`;
      const params: any[] = [];

      if (updatedSince) {
        query += ' AND updated_at > ?';
        params.push(updatedSince);
      }

      if (leagueFilter && leagueFilter !== 'ALL') {
        query += " AND UPPER(league) = ?";
        params.push(leagueFilter.toUpperCase());
      }

      if (dateParam) {
        query += " AND match_date = ?";
        params.push(normalizeDateStr(dateParam));
      } else if (dateFilter && dateFilter !== 'ALL') {
        const resolved = resolveDateFilter(dateFilter);
        if (resolved.kind === 'SINGLE') {
          query += " AND match_date = ?";
          params.push(resolved.targetDate);
        } else if (resolved.kind === 'RANGE') {
          query += " AND match_date >= ? AND match_date <= ?";
          params.push(resolved.startDate, resolved.endDate);
        }
      }

      if (!skipSort) {
        query += " ORDER BY match_date ASC, kick_off_time ASC";
      }
      query += " LIMIT ?";
      params.push(rowLimit);

      const rowIter = sqliteDb.prepare(query).iterate(...params) as IterableIterator<any>;
      const fixtures: Fixture[] = [];
      for (const row of rowIter) {
        const rowLeague = String(row.league || '');
        const rowLeagueName = String(row.league_name || row.league || '');
        const rowLeagueUrl = row.league_url ? String(row.league_url) : undefined;
        const rowStage = row.stage ? String(row.stage) : undefined;
        const rowHome = String(row.home_team || '');
        const rowAway = String(row.away_team || '');
        if (isSimulationLeague(rowLeague, rowLeagueName, undefined, rowLeagueUrl, rowStage, rowHome, rowAway)) {
          continue;
        }
        const skipDetailBlobs = skipPredictionBlobs || listProjection;
        const hydratedMeas = skipDetailBlobs ? undefined : (row.measurements_json ? safeJsonParse(row.measurements_json, undefined) : undefined);
        const hydratedMlo = skipPredictionBlobs ? undefined : (row.most_likely_outcome_json ? safeJsonParse(row.most_likely_outcome_json, undefined) : undefined);
        const hydratedOdds = row.market_odds_json ? parseMelbetOdds(row.market_odds_json) : undefined;
        const hydratedPred = skipPredictionBlobs ? undefined : safeJsonParse<any>(row.prediction_json, undefined);
        if (hydratedPred) {
          if (listProjection && hydratedPred.measurements) {
            hydratedPred.measurements = undefined;
          }
          if (!hydratedPred.measurements && hydratedMeas) hydratedPred.measurements = hydratedMeas;
          if (!hydratedPred.mostLikelyOutcome && hydratedMlo) hydratedPred.mostLikelyOutcome = hydratedMlo;
          if (!hydratedPred.marketOdds && hydratedOdds) hydratedPred.marketOdds = hydratedOdds;
        }
        const f: Fixture & { _hasExistingPrediction?: boolean } = {
          id: String(row.id),
          providerId: (row.provider_id as any) || 'FLASHSCORE',
          league: rowLeague,
          leagueName: rowLeagueName,
          leagueUrl: rowLeagueUrl,
          matchDate: String(row.match_date || ''),
          kickOffTime: String(row.kick_off_time || ''),
          timestamp: (() => {
            if (row.timestamp && Number(row.timestamp) > 0) return Number(row.timestamp);
            const ms = getFixtureKickoffMs({
              matchDate: String(row.match_date || ''),
              kickOffTime: String(row.kick_off_time || ''),
            });
            return ms ? Math.floor(ms / 1000) : undefined;
          })(),
          homeTeam: rowHome,
          awayTeam: rowAway,
          homeBadge: row.home_badge ? String(row.home_badge) : undefined,
          awayBadge: row.away_badge ? String(row.away_badge) : undefined,
          stage: rowStage,
          restDaysHome: !listProjection && row.rest_days_home !== null && row.rest_days_home !== undefined ? Number(row.rest_days_home) : undefined,
          restDaysAway: !listProjection && row.rest_days_away !== null && row.rest_days_away !== undefined ? Number(row.rest_days_away) : undefined,
          status: (row.status as any) || 'SCHEDULED',
          score: row.score_json ? safeJsonParse(row.score_json, undefined) : undefined,
          prediction: hydratedPred,
          markets: skipPredictionBlobs ? undefined : safeJsonParse(row.markets_json, undefined),
          mostLikelyOutcome: hydratedMlo,
          homeStats: skipDetailBlobs ? undefined : safeJsonParse(row.home_stats_json, undefined),
          awayStats: skipDetailBlobs ? undefined : safeJsonParse(row.away_stats_json, undefined),
          measurements: hydratedMeas,
          h2hMatches: skipDetailBlobs ? undefined : (row.h2h_matches_json ? safeJsonParse(row.h2h_matches_json, undefined) : undefined),
          information: listProjection ? undefined : (row.information_json ? safeJsonParse(row.information_json, undefined) : undefined),
          statistics: listProjection ? undefined : (row.statistics_json ? safeJsonParse(row.statistics_json, undefined) : undefined),
          flashscoreId: row.flashscore_id ? String(row.flashscore_id) : undefined,
          completenessScore:
            row.completeness_score !== null && row.completeness_score !== undefined
              ? Number(row.completeness_score)
              : undefined,
          missingPillars: row.missing_pillars_json ? safeJsonParse(row.missing_pillars_json, undefined) : undefined,
          marketOdds: hydratedOdds,
        };
        if (skipPredictionBlobs && row.has_prediction) {
          f._hasExistingPrediction = true;
        }
        fixtures.push(f);
      }
      if (!skipSort) {
        sortFixturesByPopularityInPlace(fixtures);
      }
      return fixtures;
    } catch (err: any) {
      console.error('[FootballDB] Error getting upcoming fixtures:', err?.message);
      return [];
    }
  }

  /**
   * Fast, unsorted query tailored for batch prediction recalculation.
   * Avoids parsing stale prediction/markets/stats JSON blobs and skips popularity sorting.
   */
  getUpcomingFixturesForPrediction(): Array<Fixture & { _hasExistingPrediction?: boolean }> {
    return this.getUpcomingFixtures({
      skipSort: true,
      skipPredictionBlobs: true,
      limit: 100000,
    }) as Array<Fixture & { _hasExistingPrediction?: boolean }>;
  }

  getTeamHistoricalMatches(
    teamName: string,
    limit = 20,
    competitionContext?: CompetitionContext | string | null
  ): HistoricalMatch[] {
    if (!isSqliteEnabled() || !teamName) return [];
    try {
      const cleanName = teamName.trim();
      const lowerName = cleanName.toLowerCase();
      const targetCohort = resolveTeamCohort(cleanName, competitionContext);
      const matchesCohort = (
        hName: string,
        aName: string,
        comp: CompetitionContext | string | null
      ): boolean => {
        const hScore = teamMatchScore(cleanName, hName);
        const aScore = teamMatchScore(cleanName, aName);
        if (hScore <= 0 && aScore <= 0) return false;
        const matchedSide = hScore >= aScore ? hName : aName;
        return resolveTeamCohort(matchedSide, comp) === targetCohort;
      };

      const exactCandidateLimit = Math.max(limit * 3, 60);
      const rawExactRows = sqliteDb.prepare(`
        SELECT * FROM historical_matches 
        WHERE LOWER(home_team) = ? OR LOWER(away_team) = ? 
        ORDER BY match_date DESC LIMIT ?
      `).all(lowerName, lowerName, exactCandidateLimit) as any[];

      const rows: any[] = [];
      const existingIds = new Set<string>();
      for (const er of rawExactRows) {
        const compCtx: CompetitionContext = {
          div: String(er.div || ''),
          leagueName: resolveDisplayCompetitionName(String(er.div || '')),
        };
        if (!matchesCohort(String(er.home_team || ''), String(er.away_team || ''), compCtx)) continue;
        rows.push(er);
        existingIds.add(String(er.id));
        if (rows.length >= limit) break;
      }

      const queryTokens = extractTeamQueryTokens(cleanName);
      const tokenPatterns = queryTokens.length > 0 ? queryTokens.map((t) => `%${t}%`) : [`%${lowerName}%`];
      const buildTokenWhere = (colA: string, colB: string): { clause: string; params: string[] } => {
        const parts: string[] = [];
        const params: string[] = [];
        for (const pat of tokenPatterns) {
          parts.push(`LOWER(${colA}) LIKE ?`, `LOWER(${colB}) LIKE ?`);
          params.push(pat, pat);
        }
        return { clause: parts.join(' OR '), params };
      };

      // If fewer than limit matches found, use distinctive token lookup gated strictly by teamMatchScore + cohort
      if (rows.length < limit && tokenPatterns.length > 0) {
        const candidateLimit = Math.max(limit * 6, 120);
        const histLike = buildTokenWhere('home_team', 'away_team');
        const fuzzyRows = sqliteDb.prepare(`
          SELECT * FROM historical_matches 
          WHERE (${histLike.clause})
          ORDER BY match_date DESC LIMIT ?
        `).all(...histLike.params, candidateLimit) as any[];

        for (const fr of fuzzyRows) {
          if (existingIds.has(String(fr.id))) continue;
          const compCtx: CompetitionContext = {
            div: String(fr.div || ''),
            leagueName: resolveDisplayCompetitionName(String(fr.div || '')),
          };
          if (!matchesCohort(String(fr.home_team || ''), String(fr.away_team || ''), compCtx)) continue;
          rows.push(fr);
          existingIds.add(String(fr.id));
          if (rows.length >= limit) break;
        }
      }

      const combined: HistoricalMatch[] = rows
        .map(mapHistoricalMatchRow)
        .filter((m) => !isSimulationLeague(m.div, m.leagueName, undefined, undefined, undefined, m.homeTeam, m.awayTeam));

      const seenMatchKeys = new Set<string>(
        combined.map((m) => `${normalizeDateStr(m.matchDate)}::${m.homeTeam.trim().toLowerCase()}::${m.awayTeam.trim().toLowerCase()}`)
      );

      // Supplement from finished flashscore_scraped_matches when historical_matches has fewer than limit
      if (combined.length < limit) {
        try {
          const scrapedLike = buildTokenWhere('home_name', 'away_name');
          const scrapedRows = sqliteDb.prepare(`
            SELECT match_id, stage, league_name, country, match_date, home_name, away_name, home_score, away_score
            FROM flashscore_scraped_matches
            WHERE UPPER(COALESCE(status, '')) = 'FINISHED'
              AND home_score IS NOT NULL
              AND away_score IS NOT NULL
              AND (LOWER(home_name) = ? OR LOWER(away_name) = ? OR ${scrapedLike.clause})
            ORDER BY match_date DESC
            LIMIT ?
          `).all(lowerName, lowerName, ...scrapedLike.params, Math.max(limit * 6, 120)) as any[];

          for (const sr of scrapedRows) {
            const hName = String(sr.home_name || '').trim();
            const aName = String(sr.away_name || '').trim();
            if (!hName || !aName) continue;
            const leagueLabel = resolveDisplayCompetitionName(sr.stage, sr.league_name);
            if (isSimulationLeague(undefined, leagueLabel, sr.country, undefined, sr.stage, hName, aName)) continue;
            const compCtx: CompetitionContext = {
              leagueName: leagueLabel,
              stage: sr.stage ? String(sr.stage) : undefined,
            };
            if (!matchesCohort(hName, aName, compCtx)) continue;

            const mDate = normalizeDateStr(String(sr.match_date || '').slice(0, 10));
            const key = `${mDate}::${hName.toLowerCase()}::${aName.toLowerCase()}`;
            if (seenMatchKeys.has(key)) continue;
            seenMatchKeys.add(key);

            const fthg = Number(sr.home_score);
            const ftag = Number(sr.away_score);
            if (!Number.isFinite(fthg) || !Number.isFinite(ftag)) continue;
            combined.push({
              id: `fs_hist_${String(sr.match_id || key)}`,
              div: leagueLabel,
              leagueName: leagueLabel,
              season: getCurrentSeason(),
              matchDate: mDate,
              homeTeam: hName,
              awayTeam: aName,
              fthg,
              ftag,
              ftr: fthg > ftag ? 'H' : fthg < ftag ? 'A' : 'D',
            });
          }
        } catch {
          // Non-fatal fallback
        }
      }

      // Supplement from completed predictions when still below limit
      if (combined.length < limit) {
        try {
          const predLike = buildTokenWhere('home_team', 'away_team');
          const predRows = sqliteDb.prepare(`
            SELECT fixture_id, league, league_name, match_date, home_team, away_team, home_score, away_score
            FROM predictions
            WHERE (UPPER(COALESCE(status, '')) = 'FINISHED' OR match_state = 'completed')
              AND home_score IS NOT NULL
              AND away_score IS NOT NULL
              AND (LOWER(home_team) = ? OR LOWER(away_team) = ? OR ${predLike.clause})
            ORDER BY match_date DESC
            LIMIT ?
          `).all(lowerName, lowerName, ...predLike.params, Math.max(limit * 4, 80)) as any[];

          for (const pr of predRows) {
            const hName = String(pr.home_team || '').trim();
            const aName = String(pr.away_team || '').trim();
            if (!hName || !aName) continue;
            const leagueCode = String(pr.league || pr.league_name || 'FLASHSCORE').trim();
            const leagueName = resolveDisplayCompetitionName(pr.league, pr.league_name);
            if (isSimulationLeague(leagueCode, leagueName, undefined, undefined, undefined, hName, aName)) continue;
            const compCtx: CompetitionContext = {
              div: leagueCode,
              leagueName,
            };
            if (!matchesCohort(hName, aName, compCtx)) continue;

            const mDate = normalizeDateStr(String(pr.match_date || '').slice(0, 10));
            const key = `${mDate}::${hName.toLowerCase()}::${aName.toLowerCase()}`;
            if (seenMatchKeys.has(key)) continue;
            seenMatchKeys.add(key);

            const fthg = Number(pr.home_score);
            const ftag = Number(pr.away_score);
            if (!Number.isFinite(fthg) || !Number.isFinite(ftag)) continue;
            combined.push({
              id: `pred_hist_${String(pr.fixture_id || key)}`,
              div: leagueCode,
              leagueName,
              season: getCurrentSeason(),
              matchDate: mDate,
              homeTeam: hName,
              awayTeam: aName,
              fthg,
              ftag,
              ftr: fthg > ftag ? 'H' : fthg < ftag ? 'A' : 'D',
            });
          }
        } catch {
          // Non-fatal fallback
        }
      }

      return combined
        .sort((a, b) => normalizeDateStr(b.matchDate).localeCompare(normalizeDateStr(a.matchDate)))
        .slice(0, limit);
    } catch (err: any) {
      console.error('[FootballDB] Error getting team historical matches:', err?.message);
      return [];
    }
  }

  searchHistoricalTeams(query: string, limit = 12): Array<{ name: string; leagueCode?: string; leagueName?: string; count: number }> {
    if (!isSqliteEnabled()) return [];
    const q = (query || '').trim().toLowerCase();
    if (q.length < 2) return [];
    try {
      const likePattern = `%${q}%`;
      const rows = sqliteDb
        .prepare(
          `SELECT home_team, away_team, div, match_date
           FROM historical_matches
           WHERE LOWER(home_team) LIKE ? OR LOWER(away_team) LIKE ?
           ORDER BY match_date DESC
           LIMIT 120`
        )
        .all(likePattern, likePattern) as Array<{
          home_team: string;
          away_team: string;
          div: string;
          match_date: string;
        }>;

      const byTeam = new Map<string, { name: string; leagueCode?: string; leagueName?: string; count: number }>();
      for (const r of rows) {
        const div = String(r.div || '');
        const home = String(r.home_team || '').trim();
        const away = String(r.away_team || '').trim();
        if (isSimulationLeague(div, div, undefined, undefined, undefined, home, away)) continue;

        for (const candidate of [home, away]) {
          if (!candidate) continue;
          const lower = candidate.toLowerCase();
          if (!lower.includes(q)) continue;
          const existing = byTeam.get(lower);
          if (existing) {
            existing.count += 1;
          } else {
            byTeam.set(lower, {
              name: candidate,
              leagueCode: div || undefined,
              leagueName: div || undefined,
              count: 1,
            });
          }
        }
      }

      return Array.from(byTeam.values())
        .sort((a, b) => {
          const aLower = a.name.toLowerCase();
          const bLower = b.name.toLowerCase();
          const aPrefix = aLower.startsWith(q) ? 1 : 0;
          const bPrefix = bLower.startsWith(q) ? 1 : 0;
          if (aPrefix !== bPrefix) return bPrefix - aPrefix;
          return b.count - a.count || a.name.localeCompare(b.name);
        })
        .slice(0, limit);
    } catch (err: any) {
      console.error('[FootballDB] Error searching historical teams:', err?.message);
      return [];
    }
  }

  getHistoricalMatchById(matchId: string): HistoricalMatch | null {
    if (!isSqliteEnabled() || !matchId) return null;
    const cleanId = cleanFixtureId(matchId);
    try {
      const row = sqliteDb
        .prepare(
          'SELECT * FROM historical_matches WHERE id IN (?, ?, ?, ?) LIMIT 1'
        )
        .get(matchId, cleanId, `fs_hist_${cleanId}`, `hist_${cleanId}`) as any;
      if (!row) return null;
      const mapped = mapHistoricalMatchRow(row);
      if (isSimulationLeague(mapped.div, mapped.leagueName, undefined, undefined, undefined, mapped.homeTeam, mapped.awayTeam)) {
        return null;
      }
      return mapped;
    } catch (err: any) {
      console.error('[FootballDB] Error getting historical match by ID:', err?.message);
      return null;
    }
  }

  getDirectH2HHistoricalMatches(
    homeTeam: string,
    awayTeam: string,
    limit = 15,
    competitionContext?: CompetitionContext | string | null
  ): HistoricalMatch[] {
    if (!isSqliteEnabled() || !homeTeam || !awayTeam) return [];
    try {
      const homeCohort = resolveTeamCohort(homeTeam, competitionContext);
      const awayCohort = resolveTeamCohort(awayTeam, competitionContext);
      // Gather candidate matches for homeTeam (handles exact and club-affix variations via getTeamHistoricalMatches)
      const candidates = this.getTeamHistoricalMatches(homeTeam, 200, competitionContext);
      return candidates
        .filter((m) => {
          const align = resolveFixtureAlignment(homeTeam, awayTeam, m.homeTeam, m.awayTeam);
          if (!align.matched) return false;
          const mHome = align.isHomeFixture ? m.homeTeam : m.awayTeam;
          const mAway = align.isHomeFixture ? m.awayTeam : m.homeTeam;
          const mComp: CompetitionContext = { div: m.div, leagueName: m.leagueName };
          return (
            resolveTeamCohort(mHome, mComp) === homeCohort &&
            resolveTeamCohort(mAway, mComp) === awayCohort
          );
        })
        .sort((a, b) => normalizeDateStr(b.matchDate).localeCompare(normalizeDateStr(a.matchDate)))
        .slice(0, limit);
    } catch (err: any) {
      console.error('[FootballDB] Error getting direct H2H historical matches:', err?.message);
      return [];
    }
  }

  getAllHistoricalMatches(limit?: number): HistoricalMatch[] {
    if (!isSqliteEnabled()) return [];
    try {
      const hasLimit = typeof limit === 'number' && limit > 0;
      const iter = (
        hasLimit
          ? sqliteDb.prepare("SELECT * FROM historical_matches ORDER BY match_date DESC LIMIT ?").iterate(limit)
          : sqliteDb.prepare("SELECT * FROM historical_matches ORDER BY match_date DESC").iterate()
      ) as IterableIterator<any>;

      const results: HistoricalMatch[] = [];
      for (const row of iter) {
        const mapped = mapHistoricalMatchRow(row);
        if (!isSimulationLeague(mapped.div, mapped.leagueName, undefined, undefined, undefined, mapped.homeTeam, mapped.awayTeam)) {
          results.push(mapped);
        }
      }
      return results;
    } catch (err: any) {
      console.error('[FootballDB] Error getting all historical matches:', err?.message);
      return [];
    }
  }

  /**
   * perf/free-tier: narrowed universe load. ServerEngine only ever keeps matches
   * from the current/previous season or within the last 2 years, so load just
   * those rows from SQLite (idx_hist_date / idx_hist_div_date) instead of the
   * whole table. The predicate is deliberately wider than the in-memory filter:
   * NULL/empty/non-ISO dates and both seasons are included, so the result is
   * identical to filtering the full load in memory — only the rows that could
   * never be kept are skipped. Callers must still apply the in-memory filter.
   */
  getHistoricalMatchesForUniverse(cutoffDate: string, seasons: string[]): HistoricalMatch[] {
    if (!isSqliteEnabled()) return [];
    try {
      const seasonPlaceholders = seasons.map(() => '?').join(', ');
      const iter = sqliteDb
        .prepare(
          `SELECT * FROM historical_matches
           WHERE match_date >= ?
              OR match_date IS NULL OR match_date = ''
              OR match_date NOT GLOB '2[0-9][0-9][0-9]-*'
              OR season IN (${seasonPlaceholders})
           ORDER BY match_date DESC`
        )
        .iterate(cutoffDate, ...seasons) as IterableIterator<any>;

      const results: HistoricalMatch[] = [];
      for (const row of iter) {
        const mapped = mapHistoricalMatchRow(row);
        if (!isSimulationLeague(mapped.div, mapped.leagueName, undefined, undefined, undefined, mapped.homeTeam, mapped.awayTeam)) {
          results.push(mapped);
        }
      }
      return results;
    } catch (err: any) {
      console.error('[FootballDB] Error getting historical matches for universe:', err?.message);
      return this.getAllHistoricalMatches();
    }
  }

  getStatsSummary() {
    const sqliteStats = getSqliteDbStats();
    if (!isSqliteEnabled()) {
      return {
        totalMatches: 0,
        totalTeams: 0,
        dbSizeMB: sqliteStats.sizeMB,
        sqliteStats,
        leagues: [],
      };
    }
    return {
      totalMatches: sqliteStats.tableCounts['historical_matches'] || 0,
      totalTeams: 78,
      dbSizeMB: sqliteStats.sizeMB,
      sqliteStats,
      leagues: [
        { div: 'E0', matches: 80, avgHomeGoals: 1.65, avgAwayGoals: 1.35 },
        { div: 'SP1', matches: 80, avgHomeGoals: 1.55, avgAwayGoals: 1.15 },
        { div: 'D1', matches: 72, avgHomeGoals: 1.85, avgAwayGoals: 1.45 },
        { div: 'I1', matches: 80, avgHomeGoals: 1.45, avgAwayGoals: 1.20 },
      ],
    };
  }

  /**
   * ESPN backfill dedupe: `date|home|away` keys (lower-cased, both
   * orientations) for a league's historical rows since a date. Uses the
   * (div, match_date) index, so one cheap query per league — lets the ESPN
   * sync skip matches Flashscore already archived instead of storing the
   * same match twice under a different id (which would double-weight it
   * in Elo / depth counts).
   */
  getHistoricalMatchKeysForLeague(div: string, sinceDate: string): Set<string> {
    const keys = new Set<string>();
    if (!isSqliteEnabled() || !div) return keys;
    try {
      const rows = sqliteDb
        .prepare(
          `SELECT match_date, home_team, away_team FROM historical_matches
           WHERE LOWER(div) = LOWER(?) AND match_date >= ?`
        )
        .all(div, sinceDate) as Array<{ match_date: string; home_team: string; away_team: string }>;
      for (const r of rows) {
        const d = String(r.match_date || '').slice(0, 10);
        const h = String(r.home_team || '').toLowerCase().trim();
        const a = String(r.away_team || '').toLowerCase().trim();
        if (!d || !h || !a) continue;
        keys.add(`${d}|${h}|${a}`);
        keys.add(`${d}|${a}|${h}`);
      }
    } catch (err: any) {
      console.error('[FootballDB] Error getting historical match keys for league:', err?.message);
    }
    return keys;
  }

  getSettings(): EngineSettings {
    if (!isSqliteEnabled()) {
      return { ...DEFAULT_ENGINE_SETTINGS };
    }
    return {
      ...DEFAULT_ENGINE_SETTINGS,
      ...this.fallbackSettings,
    };
  }

  saveSettings(settings: EngineSettings): void {
    const nextSettings: EngineSettings = {
      ...DEFAULT_ENGINE_SETTINGS,
      ...settings,
    };
    this.fallbackSettings = nextSettings;
    if (!isSqliteEnabled()) return;
    try {
      const nowMs = Date.now();
      sqliteDb
        .prepare("INSERT OR REPLACE INTO app_settings (key, value, updated_at, deleted_at) VALUES ('engine_settings', ?, ?, NULL)")
        .run(JSON.stringify(nextSettings), nowMs);
    } catch (err: any) {
      console.error('[FootballDB] Error saving settings:', err?.message);
      loggerService.addLog({
        level: 'ERROR',
        category: 'DATABASE',
        source: 'FootballDB',
        message: `Error saving settings: ${err?.message}`,
      });
    }
  }

  getCalibrationProfile(): CalibrationProfile | null {
    if (!isSqliteEnabled()) return null;
    try {
      const row = sqliteDb
        .prepare("SELECT value FROM app_settings WHERE key = 'calibration_profile'")
        .get() as { value?: string } | undefined;
      if (!row?.value) return null;
      return safeJsonParse<CalibrationProfile | null>(row.value, null);
    } catch {
      return null;
    }
  }

  getOddsAnchoredCalibrationProfile(): CalibrationProfile | null {
    if (!isSqliteEnabled()) return null;
    try {
      const row = sqliteDb
        .prepare("SELECT value FROM app_settings WHERE key = 'calibration_profile_odds_anchored'")
        .get() as { value?: string } | undefined;
      if (!row?.value) return null;
      const parsed = safeJsonParse<CalibrationProfile | null>(row.value, null);
      if (!parsed) return null;
      return { ...parsed, regime: 'ODDS_ANCHORED' };
    } catch {
      return null;
    }
  }

  saveOddsAnchoredCalibrationProfile(profile: CalibrationProfile): void {
    const normalized: CalibrationProfile = { ...profile, regime: 'ODDS_ANCHORED' };
    setActiveCalibrationProfile(normalized);
    if (!isSqliteEnabled()) return;
    try {
      sqliteDb
        .prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('calibration_profile_odds_anchored', ?)")
        .run(JSON.stringify(normalized));
    } catch (err: any) {
      console.warn('[FootballDB] Error saving odds-anchored calibration profile:', err?.message);
    }
  }

  saveCalibrationProfile(profile: CalibrationProfile): void {
    if (profile.regime === 'ODDS_ANCHORED') {
      this.saveOddsAnchoredCalibrationProfile(profile);
      return;
    }
    setActiveCalibrationProfile(profile);
    if (!isSqliteEnabled()) return;
    try {
      sqliteDb
        .prepare("INSERT OR REPLACE INTO app_settings (key, value, updated_at, deleted_at) VALUES ('calibration_profile', ?, ?, NULL)")
        .run(JSON.stringify(profile), Date.now());
    } catch (err: any) {
      console.warn('[FootballDB] Error saving calibration profile:', err?.message);
    }
  }

  getAppSettingJson<T>(key: string): T | null {
    if (!isSqliteEnabled() || !key) return null;
    try {
      const row = sqliteDb
        .prepare('SELECT value FROM app_settings WHERE key = ? AND deleted_at IS NULL LIMIT 1')
        .get(key) as { value?: string } | undefined;
      if (!row?.value) return null;
      return safeJsonParse<T | null>(row.value, null);
    } catch {
      return null;
    }
  }

  setAppSettingJson(key: string, value: unknown): void {
    if (!isSqliteEnabled() || !key) return;
    try {
      sqliteDb
        .prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)')
        .run(key, JSON.stringify(value));
    } catch (err: any) {
      console.warn(`[FootballDB] Error saving app setting '${key}':`, err?.message);
    }
  }

  clearHistoricalData(origin?: DbClearOrigin): void {
    if (!isSqliteEnabled()) return;
    if (origin !== 'fullsync') {
      console.warn(`[FootballDB] Blocked unauthorized clearHistoricalData call (origin=${String(origin || 'none')}).`);
      return;
    }
    try {
      sqliteDb.exec('DELETE FROM historical_matches;');
      checkpointSqliteWal('PASSIVE');
    } catch (err: any) {
      console.error('[FootballDB] Error clearing historical data:', err?.message);
    }
  }

  saveFlashscoreScrapedMatches(matches: Array<any>): void {
    if (!isSqliteEnabled() || matches.length === 0) return;
    const filteredMatches = matches.filter(
      (m) =>
        !isSimulationLeague(
          undefined,
          m.leagueName || m.stage,
          m.country,
          undefined,
          m.stage,
          m.home?.name || m.homeTeam,
          m.away?.name || m.awayTeam
        )
    );
    if (filteredMatches.length === 0) return;

    try {
      const stmt = sqliteDb.prepare(`
        INSERT INTO flashscore_scraped_matches (
          match_id, stage, status, match_date, country, league_name,
          home_name, home_image, away_name, away_image,
          home_score, away_score, regulation_time, penalties,
          information_json, statistics_json, scraped_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(match_id) DO UPDATE SET
          stage = COALESCE(excluded.stage, flashscore_scraped_matches.stage),
          status = excluded.status,
          match_date = COALESCE(NULLIF(excluded.match_date, ''), flashscore_scraped_matches.match_date),
          country = COALESCE(excluded.country, flashscore_scraped_matches.country),
          league_name = COALESCE(excluded.league_name, flashscore_scraped_matches.league_name),
          home_name = excluded.home_name,
          home_image = COALESCE(excluded.home_image, flashscore_scraped_matches.home_image),
          away_name = excluded.away_name,
          away_image = COALESCE(excluded.away_image, flashscore_scraped_matches.away_image),
          home_score = COALESCE(excluded.home_score, flashscore_scraped_matches.home_score),
          away_score = COALESCE(excluded.away_score, flashscore_scraped_matches.away_score),
          regulation_time = COALESCE(excluded.regulation_time, flashscore_scraped_matches.regulation_time),
          penalties = COALESCE(excluded.penalties, flashscore_scraped_matches.penalties),
          information_json = CASE
            WHEN excluded.information_json IS NOT NULL AND excluded.information_json != '[]'
            THEN excluded.information_json
            ELSE flashscore_scraped_matches.information_json
          END,
          statistics_json = CASE
            WHEN excluded.statistics_json IS NOT NULL AND excluded.statistics_json != '[]'
            THEN excluded.statistics_json
            ELSE flashscore_scraped_matches.statistics_json
          END,
          scraped_at = excluded.scraped_at
      `);

      const now = new Date().toISOString();
      const insertMany = sqliteDb.transaction((rows: any[]) => {
        for (const m of rows) {
          stmt.run(
            m.matchId,
            m.stage || null,
            m.status || 'SCHEDULED',
            m.date || '',
            m.country || null,
            m.leagueName || null,
            m.home?.name || m.homeTeam || '',
            m.home?.image || m.homeBadge || null,
            m.away?.name || m.awayTeam || '',
            m.away?.image || m.awayBadge || null,
            (m.result?.home !== undefined && m.result?.home !== null && m.result?.home !== '') ? parseInt(String(m.result.home), 10) : null,
            (m.result?.away !== undefined && m.result?.away !== null && m.result?.away !== '') ? parseInt(String(m.result.away), 10) : null,
            m.result?.regulationTime || null,
            m.result?.penalties || null,
            m.information ? JSON.stringify(m.information) : null,
            m.statistics ? JSON.stringify(m.statistics) : null,
            now
          );
        }
      });
      insertMany(filteredMatches);
      if (filteredMatches.length >= 20) {
        checkpointSqliteWal('PASSIVE');
      }
    } catch (err: any) {
      console.error('[FootballDB] Error saving scraped matches:', err?.message);
      loggerService.addLog({
        level: 'ERROR',
        category: 'DATABASE',
        source: 'FootballDB',
        message: `Error saving scraped matches: ${err?.message}`,
      });
    }
  }

  getFlashscoreScrapedMatchById(matchId: string, includeJsonBlobs = true): any | null {
    if (!isSqliteEnabled() || !matchId) return null;
    const cleanId = cleanFixtureId(matchId);
    try {
      const cols = includeJsonBlobs
        ? '*'
        : 'match_id, stage, status, match_date, country, league_name, home_name, home_image, away_name, away_image, home_score, away_score, regulation_time, penalties, scraped_at';
      const row = sqliteDb
        .prepare(`SELECT ${cols} FROM flashscore_scraped_matches WHERE match_id IN (?, ?) LIMIT 1`)
        .get(matchId, cleanId) as any;
      if (!row) return null;
      const mapped = mapScrapedMatchRow(row, includeJsonBlobs);
      if (
        isSimulationLeague(
          undefined,
          mapped.leagueName || mapped.stage,
          mapped.country,
          undefined,
          mapped.stage,
          mapped.home?.name,
          mapped.away?.name
        )
      ) {
        return null;
      }
      return mapped;
    } catch (err: any) {
      console.error('[FootballDB] Error getting scraped match by ID:', err?.message);
      return null;
    }
  }

  getFlashscoreScrapedMatches(limit?: number, options?: { includeJsonBlobs?: boolean; sinceDate?: string }): any[] {
    if (!isSqliteEnabled()) return [];
    try {
      const includeJsonBlobs = options?.includeJsonBlobs ?? true;
      const cols = includeJsonBlobs
        ? '*'
        : 'match_id, stage, status, match_date, country, league_name, home_name, home_image, away_name, away_image, home_score, away_score, regulation_time, penalties, scraped_at';
      const hasLimit = typeof limit === 'number' && limit > 0;
      // perf/free-tier: sinceDate narrows the load to rows the universe merge can
      // keep (same guard as getHistoricalMatchesForUniverse: NULL/empty/non-ISO
      // dates are always included so no row is lost to a format quirk).
      const whereClause = options?.sinceDate
        ? `WHERE match_date >= ? OR match_date IS NULL OR match_date = '' OR match_date NOT GLOB '2[0-9][0-9][0-9]-*'`
        : '';
      const whereParams: any[] = options?.sinceDate ? [options.sinceDate] : [];
      const iter = (
        hasLimit
          ? sqliteDb.prepare(`SELECT ${cols} FROM flashscore_scraped_matches ${whereClause} ORDER BY scraped_at DESC LIMIT ?`).iterate(...whereParams, limit)
          : sqliteDb.prepare(`SELECT ${cols} FROM flashscore_scraped_matches ${whereClause} ORDER BY scraped_at DESC`).iterate(...whereParams)
      ) as IterableIterator<any>;

      const results: any[] = [];
      for (const row of iter) {
        const m = mapScrapedMatchRow(row, includeJsonBlobs);
        if (
          !isHardExcludedMatch(
            undefined,
            m.leagueName || m.stage,
            m.country,
            undefined,
            m.stage,
            m.home?.name,
            m.away?.name
          )
        ) {
          results.push(m);
        }
      }
      return results;
    } catch (err: any) {
      console.error('[FootballDB] Error getting scraped matches:', err?.message);
      return [];
    }
  }

  getBatchFlashscoreScrapedMatches(
    items: Array<{ id?: string; flashscoreId?: string; homeTeam?: string; awayTeam?: string } | string>,
    options?: { includeJsonBlobs?: boolean }
  ): Map<string, any> {
    const map = new Map<string, any>();
    if (!isSqliteEnabled() || !Array.isArray(items) || items.length === 0) return map;
    try {
      const includeJsonBlobs = options?.includeJsonBlobs ?? false;
      const cols = includeJsonBlobs
        ? '*'
        : 'match_id, stage, status, match_date, country, league_name, home_name, home_image, away_name, away_image, home_score, away_score, regulation_time, penalties, scraped_at';

      const idCandidates = new Set<string>();
      const homeLowerSet = new Set<string>();
      for (const item of items) {
        if (typeof item === 'string') {
          const clean = cleanFixtureId(item);
          if (item) idCandidates.add(item);
          if (clean) {
            idCandidates.add(clean);
            idCandidates.add(`fs_${clean}`);
          }
        } else if (item) {
          for (const raw of [item.id, item.flashscoreId]) {
            if (!raw) continue;
            const clean = cleanFixtureId(raw);
            idCandidates.add(raw);
            if (clean) {
              idCandidates.add(clean);
              idCandidates.add(`fs_${clean}`);
            }
          }
          if (item.homeTeam) {
            homeLowerSet.add(item.homeTeam.trim().toLowerCase());
          }
        }
      }

      const ingestRow = (row: any) => {
        const sm = mapScrapedMatchRow(row, includeJsonBlobs);
        if (
          isHardExcludedMatch(
            undefined,
            sm.leagueName || sm.stage,
            sm.country,
            undefined,
            sm.stage,
            sm.home?.name,
            sm.away?.name
          )
        ) {
          return;
        }
        if (sm.matchId) {
          map.set(sm.matchId, sm);
          map.set(`fs_${sm.matchId}`, sm);
        }
        if (sm.home?.name && sm.away?.name) {
          const pairKey = `${sm.home.name.toLowerCase()}__${sm.away.name.toLowerCase()}`;
          if (!map.has(pairKey)) {
            map.set(pairKey, sm);
          }
        }
      };

      const idList = Array.from(idCandidates);
      const CHUNK = 300;
      for (let i = 0; i < idList.length; i += CHUNK) {
        const chunk = idList.slice(i, i + CHUNK);
        const ph = chunk.map(() => '?').join(', ');
        const iter = sqliteDb
          .prepare(`SELECT ${cols} FROM flashscore_scraped_matches WHERE match_id IN (${ph})`)
          .iterate(...chunk) as IterableIterator<any>;
        for (const row of iter) ingestRow(row);
      }

      const homeList = Array.from(homeLowerSet);
      for (let i = 0; i < homeList.length; i += CHUNK) {
        const chunk = homeList.slice(i, i + CHUNK);
        const ph = chunk.map(() => '?').join(', ');
        const iter = sqliteDb
          .prepare(`SELECT ${cols} FROM flashscore_scraped_matches WHERE LOWER(home_name) IN (${ph}) ORDER BY scraped_at DESC`)
          .iterate(...chunk) as IterableIterator<any>;
        for (const row of iter) ingestRow(row);
      }
    } catch (err: any) {
      console.warn('[FootballDB] Error batch-loading scraped matches:', err?.message);
    }
    return map;
  }

  hasUpcomingFlashscoreScrapedMatches(): boolean {
    if (!isSqliteEnabled()) return false;
    try {
      const row = sqliteDb
        .prepare("SELECT 1 FROM flashscore_scraped_matches WHERE UPPER(COALESCE(status, 'SCHEDULED')) IN ('SCHEDULED', 'TIMED', 'LIVE') LIMIT 1")
        .get();
      return Boolean(row);
    } catch {
      return false;
    }
  }

  getScrapedMatchShotsMap(): Map<string, { hs?: number; asShots?: number; hst?: number; ast?: number; cornersHome?: number; cornersAway?: number; possessionHome?: number; possessionAway?: number }> {
    const map = new Map<string, { hs?: number; asShots?: number; hst?: number; ast?: number; cornersHome?: number; cornersAway?: number; possessionHome?: number; possessionAway?: number }>();
    if (!isSqliteEnabled()) return map;
    try {
      const iter = sqliteDb
        .prepare(
          `SELECT match_id, statistics_json
           FROM flashscore_scraped_matches
           WHERE UPPER(status) = 'FINISHED'
             AND statistics_json IS NOT NULL
             AND statistics_json != ''
             AND statistics_json != '[]'`
        )
        .iterate() as IterableIterator<{ match_id: string; statistics_json: string }>;

      for (const r of iter) {
        const stats = safeJsonParse<Array<{ category?: string; homeValue?: any; awayValue?: any }>>(r.statistics_json, []);
        if (!Array.isArray(stats) || stats.length === 0) continue;
        let hs: number | undefined;
        let asShots: number | undefined;
        let hst: number | undefined;
        let ast: number | undefined;
        let cornersHome: number | undefined;
        let cornersAway: number | undefined;
        let possessionHome: number | undefined;
        let possessionAway: number | undefined;
        for (const st of stats) {
          const cat = String(st?.category || '').toLowerCase();
          const hRaw = String(st?.homeValue ?? '').trim();
          const aRaw = String(st?.awayValue ?? '').trim();
          if (!cat) continue;
          if (cat.includes('shots on goal') || cat.includes('shots on target')) {
            const pH = parseInt(hRaw, 10);
            const pA = parseInt(aRaw, 10);
            if (Number.isFinite(pH)) hst = pH;
            if (Number.isFinite(pA)) ast = pA;
          } else if (cat.includes('goal attempts') || cat === 'shots' || cat.includes('total shots')) {
            if (hRaw.includes('-') && aRaw.includes('-')) {
              const [hTot, hOn] = hRaw.split('-').map((x) => parseInt(x, 10));
              const [aTot, aOn] = aRaw.split('-').map((x) => parseInt(x, 10));
              if (Number.isFinite(hTot)) hs = hTot;
              if (Number.isFinite(aTot)) asShots = aTot;
              if (Number.isFinite(hOn) && hst === undefined) hst = hOn;
              if (Number.isFinite(aOn) && ast === undefined) ast = aOn;
            } else {
              const pH = parseInt(hRaw, 10);
              const pA = parseInt(aRaw, 10);
              if (Number.isFinite(pH)) hs = pH;
              if (Number.isFinite(pA)) asShots = pA;
            }
          } else if (cat.includes('corner kicks') || cat.includes('corners')) {
            const pH = parseInt(hRaw, 10);
            const pA = parseInt(aRaw, 10);
            if (Number.isFinite(pH)) cornersHome = pH;
            if (Number.isFinite(pA)) cornersAway = pA;
          } else if (cat.includes('ball possession') || cat.includes('possession')) {
            const pH = parseInt(hRaw.replace('%', ''), 10);
            const pA = parseInt(aRaw.replace('%', ''), 10);
            if (Number.isFinite(pH)) possessionHome = pH;
            if (Number.isFinite(pA)) possessionAway = pA;
          }
        }
        if (
          hs !== undefined ||
          asShots !== undefined ||
          hst !== undefined ||
          ast !== undefined ||
          cornersHome !== undefined ||
          cornersAway !== undefined
        ) {
          const cleanId = cleanFixtureId(String(r.match_id));
          map.set(cleanId, {
            hs,
            asShots,
            hst,
            ast,
            cornersHome,
            cornersAway,
            possessionHome,
            possessionAway,
          });
        }
      }
    } catch (err: any) {
      console.warn('[FootballDB] Error loading scraped shot stats map:', err?.message);
    }
    return map;
  }

  getRecentFinishedMatchesMissingShotsForTeams(
    teamNames: string[],
    limit = 90
  ): Array<{ matchId: string; homeTeam: string; awayTeam: string; matchDate: string }> {
    if (!isSqliteEnabled() || !teamNames || teamNames.length === 0) return [];
    const normalizedSet = new Set(
      teamNames.map((t) => String(t || '').trim().toLowerCase()).filter((t) => t.length >= 2)
    );
    if (normalizedSet.size === 0) return [];

    const results = new Map<string, { matchId: string; homeTeam: string; awayTeam: string; matchDate: string }>();
    try {
      const cutoffDate = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);

      // Priority 1: Recent historical_matches with Flashscore IDs lacking shot totals
      const histRows = sqliteDb
        .prepare(
          `SELECT id, home_team, away_team, match_date
           FROM historical_matches
           WHERE match_date >= ?
             AND (hs IS NULL OR as_shots IS NULL OR hst IS NULL OR ast IS NULL)
             AND (id LIKE 'fs_hist_%' OR id LIKE 'fs_%' OR length(id) = 8)
           ORDER BY match_date DESC
           LIMIT 2500`
        )
        .all(cutoffDate) as Array<{ id: string; home_team: string; away_team: string; match_date: string }>;

      for (const r of histRows) {
        const hLow = String(r.home_team || '').trim().toLowerCase();
        const aLow = String(r.away_team || '').trim().toLowerCase();
        if (!normalizedSet.has(hLow) && !normalizedSet.has(aLow)) continue;
        const cleanId = cleanFixtureId(String(r.id));
        if (!cleanId || cleanId.startsWith('csv_') || cleanId.includes('_')) continue;
        if (!results.has(cleanId)) {
          results.set(cleanId, {
            matchId: cleanId,
            homeTeam: String(r.home_team),
            awayTeam: String(r.away_team),
            matchDate: String(r.match_date || ''),
          });
          if (results.size >= limit) break;
        }
      }

      if (results.size < limit) {
        const scrapedRows = sqliteDb
          .prepare(
            `SELECT match_id, home_name, away_name, match_date
             FROM flashscore_scraped_matches
             WHERE UPPER(status) = 'FINISHED'
               AND SUBSTR(match_date, 1, 10) >= ?
               AND (statistics_json IS NULL OR statistics_json = '' OR statistics_json = '[]')
             ORDER BY match_date DESC
             LIMIT 1500`
          )
          .all(cutoffDate) as Array<{ match_id: string; home_name: string; away_name: string; match_date: string }>;

        for (const r of scrapedRows) {
          const hLow = String(r.home_name || '').trim().toLowerCase();
          const aLow = String(r.away_name || '').trim().toLowerCase();
          if (!normalizedSet.has(hLow) && !normalizedSet.has(aLow)) continue;
          const cleanId = cleanFixtureId(String(r.match_id));
          if (!cleanId || cleanId.includes('_')) continue;
          if (!results.has(cleanId)) {
            results.set(cleanId, {
              matchId: cleanId,
              homeTeam: String(r.home_name),
              awayTeam: String(r.away_name),
              matchDate: String(r.match_date || '').slice(0, 10),
            });
            if (results.size >= limit) break;
          }
        }
      }
    } catch (err: any) {
      console.warn('[FootballDB] Error finding matches missing shot stats:', err?.message);
    }

    return Array.from(results.values());
  }

  updateHistoricalAndScrapedShotStatsBatch(
    updates: Array<{
      matchId: string;
      hs?: number;
      asShots?: number;
      hst?: number;
      ast?: number;
      statistics?: Array<{ category: string; homeValue?: string; awayValue?: string }>;
    }>,
    options?: { skipCheckpoint?: boolean }
  ): number {
    if (!isSqliteEnabled() || !updates || updates.length === 0) return 0;
    try {
      const updateHistStmt = sqliteDb.prepare(`
        UPDATE historical_matches
        SET hs = COALESCE(?, hs),
            as_shots = COALESCE(?, as_shots),
            hst = COALESCE(?, hst),
            ast = COALESCE(?, ast)
        WHERE id IN (?, ?, ?)
      `);
      const updateScrapedStmt = sqliteDb.prepare(`
        UPDATE flashscore_scraped_matches
        SET statistics_json = ?
        WHERE match_id IN (?, ?)
      `);

      let updated = 0;
      const tx = sqliteDb.transaction((items: typeof updates) => {
        for (const u of items) {
          const cleanId = cleanFixtureId(u.matchId);
          if (!cleanId) continue;
          if (u.hs !== undefined || u.asShots !== undefined || u.hst !== undefined || u.ast !== undefined) {
            const hRes = updateHistStmt.run(
              u.hs ?? null,
              u.asShots ?? null,
              u.hst ?? null,
              u.ast ?? null,
              cleanId,
              `fs_hist_${cleanId}`,
              `hist_${cleanId}`
            );
            if (hRes.changes > 0) updated += hRes.changes;
          }
          if (Array.isArray(u.statistics) && u.statistics.length > 0) {
            const sRes = updateScrapedStmt.run(
              JSON.stringify(u.statistics),
              cleanId,
              `fs_${cleanId}`
            );
            if (sRes.changes > 0) updated += sRes.changes;
          }
        }
      });
      tx(updates);
      // FULL SYNC SPEED — U2 (2027-01-02): invalidation for the
      // empty-shots markers. This is the one writer of shot stats
      // for existing rows: if shot data is being written for a match,
      // its proven-empty marker (if any) is stale — clear it so the
      // next lane call treats the match as unproven again. Clearing
      // is keyed on the write, not on `updated > 0`, because an
      // upsert of identical values still proves the data exists.
      for (const u of updates) {
        if (
          u.hs !== undefined ||
          u.asShots !== undefined ||
          u.hst !== undefined ||
          u.ast !== undefined ||
          (Array.isArray(u.statistics) && u.statistics.length > 0)
        ) {
          this.clearEmptyShotsMarker(u.matchId);
        }
      }
      if (updated > 0) {
        if (!options?.skipCheckpoint) {
          checkpointSqliteWal('PASSIVE');
        }
        notifyDbMutation('history');
      }
      return updated;
    } catch (err: any) {
      console.warn('[FootballDB] Error updating shot stats batch:', err?.message);
      return 0;
    }
  }

  purgeEmptyPredictionMeasurements(): number {
    if (!isSqliteEnabled()) return 0;
    try {
      const iter = sqliteDb
        .prepare("SELECT fixture_id, h2h_json FROM prediction_measurements_cache")
        .iterate() as IterableIterator<{ fixture_id: string; h2h_json: string }>;
      const toDelete: string[] = [];
      for (const r of iter) {
        const parsed = safeJsonParse<HeadToHeadMeasurement | null>(r.h2h_json, null);
        if (!parsed || (parsed.parserVersion ?? 0) < 2 || !isPopulatedH2HMeasurement(parsed)) {
          toDelete.push(String(r.fixture_id));
        }
      }
      if (toDelete.length > 0) {
        const delStmt = sqliteDb.prepare("DELETE FROM prediction_measurements_cache WHERE fixture_id = ?");
        const tx = sqliteDb.transaction(() => {
          for (const id of toDelete) delStmt.run(id);
        });
        tx();
        notifyDbMutation('measurements');
      }
      return toDelete.length;
    } catch {
      return 0;
    }
  }

  /**
   * Resolves a canonical Flashscore alphanumeric match ID (e.g. "hKo3V1Ia") from local SQLite tables
   * by matching both team names via category-safe resolveFixtureAlignment() and optional kickoff date window.
   */
  findFlashscoreMatchIdByTeams(
    homeTeam?: string,
    awayTeam?: string,
    matchDate?: string,
    competitionContext?: CompetitionContext | string | null
  ): string | null {
    if (!isSqliteEnabled() || !homeTeam || !awayTeam) return null;
    const compKey =
      typeof competitionContext === 'string'
        ? competitionContext
        : competitionContext
          ? `${competitionContext.div || ''}|${competitionContext.leagueName || ''}|${competitionContext.stage || ''}`
          : '';
    const cacheKey = `${homeTeam}\0${awayTeam}\0${matchDate || ''}\0${compKey}`;
    const now = Date.now();
    const cached = this.flashscoreIdLookupCache.get(cacheKey);
    if (cached && cached.epoch === this.flashscoreLookupEpoch && now - cached.cachedAt < 30_000) {
      return cached.value;
    }
    try {
      const targetHomeCohort = resolveTeamCohort(homeTeam, competitionContext);
      const targetAwayCohort = resolveTeamCohort(awayTeam, competitionContext);
      const targetNormDate = matchDate ? normalizeDateStr(matchDate) : '';
      const targetDateMs = targetNormDate ? Date.parse(`${targetNormDate}T12:00:00Z`) : NaN;
      let bestId: string | null = null;
      let bestRank = -1;

      const evaluateCandidate = (
        rawId: string,
        candHome: string,
        candAway: string,
        status?: string,
        candDate?: string,
        baseBonus = 0,
        candComp?: CompetitionContext | string | null
      ) => {
        const cleaned = cleanFixtureId(rawId);
        if (!cleaned || /^mb_/i.test(rawId)) return;
        const hasLetter = /[A-Za-z]/.test(cleaned);
        if (!hasLetter && baseBonus < 100) return;

        const align = resolveFixtureAlignment(homeTeam, awayTeam, candHome, candAway);
        if (!align.matched) return;

        const matchedCandHome = align.isHomeFixture ? candHome : candAway;
        const matchedCandAway = align.isHomeFixture ? candAway : candHome;
        if (
          resolveTeamCohort(matchedCandHome, candComp) !== targetHomeCohort ||
          resolveTeamCohort(matchedCandAway, candComp) !== targetAwayCohort
        ) {
          return;
        }

        let dateScore = 0;
        if (Number.isFinite(targetDateMs) && candDate) {
          const candNorm = normalizeDateStr(candDate.slice(0, 10));
          const candMs = candNorm ? Date.parse(`${candNorm}T12:00:00Z`) : NaN;
          if (Number.isFinite(candMs)) {
            const diffDays = Math.abs(targetDateMs - candMs) / 86_400_000;
            if (diffDays <= 1.1) dateScore = 60;
            else if (diffDays <= 3.1) dateScore = 30;
            else if (diffDays > 10) dateScore = -40;
          }
        }

        const pairScore = align.isHomeFixture
          ? teamMatchScore(homeTeam, candHome) + teamMatchScore(awayTeam, candAway)
          : teamMatchScore(homeTeam, candAway) + teamMatchScore(awayTeam, candHome);
        const stUpper = String(status || '').toUpperCase();
        const liveBonus = stUpper === 'LIVE' ? 30 : (stUpper === 'SCHEDULED' || stUpper === 'TIMED' ? 20 : 0);
        const rank = baseBonus + pairScore + liveBonus + dateScore + (align.isHomeFixture ? 5 : 0);
        if (rank > bestRank) {
          bestRank = rank;
          bestId = cleaned;
        }
      };

      const hTokens = extractTeamQueryTokens(homeTeam);
      const aTokens = extractTeamQueryTokens(awayTeam);
      const dateParams: string[] = [];
      let dateClause = '';
      if (Number.isFinite(targetDateMs)) {
        const startIso = new Date(targetDateMs - 4 * 86_400_000).toISOString().slice(0, 10);
        const endIso = new Date(targetDateMs + 4 * 86_400_000).toISOString().slice(0, 10);
        dateClause = ' AND match_date >= ? AND match_date <= ?';
        dateParams.push(startIso, endIso);
      }

      const buildTeamClause = (hCol: string, aCol: string): { clause: string; params: string[] } => {
        if (hTokens.length > 0 && aTokens.length > 0) {
          const hPat = `%${hTokens[0]}%`;
          const aPat = `%${aTokens[0]}%`;
          return {
            clause: `((LOWER(${hCol}) LIKE ? AND LOWER(${aCol}) LIKE ?) OR (LOWER(${hCol}) LIKE ? AND LOWER(${aCol}) LIKE ?))`,
            params: [hPat, aPat, aPat, hPat],
          };
        }
        const single = hTokens[0] || aTokens[0];
        if (single) {
          const pat = `%${single}%`;
          return {
            clause: `(LOWER(${hCol}) LIKE ? OR LOWER(${aCol}) LIKE ?)`,
            params: [pat, pat],
          };
        }
        return { clause: '1=1', params: [] };
      };

      const scrapedTeamFilter = buildTeamClause('home_name', 'away_name');
      const scrapedRows = sqliteDb
        .prepare(
          `SELECT match_id, stage, league_name, home_name, away_name, status, match_date
           FROM flashscore_scraped_matches
           WHERE ${scrapedTeamFilter.clause}${dateClause}
           ORDER BY match_date DESC
           LIMIT 160`
        )
        .all(...scrapedTeamFilter.params, ...dateParams) as Array<{ match_id: string; stage?: string; league_name?: string; home_name: string; away_name: string; status: string; match_date?: string }>;
      for (const sr of scrapedRows) {
        evaluateCandidate(
          String(sr.match_id || ''),
          String(sr.home_name || ''),
          String(sr.away_name || ''),
          sr.status,
          sr.match_date,
          150,
          { leagueName: sr.league_name, stage: sr.stage }
        );
      }

      const upTeamFilter = buildTeamClause('home_team', 'away_team');
      const fsUpcomingRows = sqliteDb
        .prepare(
          `SELECT id, flashscore_id, league, league_name, stage, home_team, away_team, status, match_date
           FROM upcoming_fixtures
           WHERE (UPPER(provider_id) = 'FLASHSCORE' OR id LIKE 'fs_%' OR flashscore_id IS NOT NULL)
             AND ${upTeamFilter.clause}${dateClause}
           ORDER BY match_date DESC
           LIMIT 160`
        )
        .all(...upTeamFilter.params, ...dateParams) as Array<{ id: string; flashscore_id?: string; league?: string; league_name?: string; stage?: string; home_team: string; away_team: string; status: string; match_date?: string }>;
      for (const ur of fsUpcomingRows) {
        const candidateId = ur.flashscore_id || ur.id;
        evaluateCandidate(
          String(candidateId || ''),
          String(ur.home_team || ''),
          String(ur.away_team || ''),
          ur.status,
          ur.match_date,
          ur.flashscore_id ? 140 : 100,
          { div: ur.league, leagueName: ur.league_name, stage: ur.stage }
        );
      }

      // Widen date window only if nothing matched inside +/- 4 days (handles rescheduled fixtures)
      if (!bestId && dateClause && (hTokens.length > 0 || aTokens.length > 0)) {
        const fallbackScraped = sqliteDb
          .prepare(
            `SELECT match_id, stage, league_name, home_name, away_name, status, match_date
             FROM flashscore_scraped_matches
             WHERE ${scrapedTeamFilter.clause}
             ORDER BY match_date DESC
             LIMIT 120`
          )
          .all(...scrapedTeamFilter.params) as Array<{ match_id: string; stage?: string; league_name?: string; home_name: string; away_name: string; status: string; match_date?: string }>;
        for (const sr of fallbackScraped) {
          evaluateCandidate(
            String(sr.match_id || ''),
            String(sr.home_name || ''),
            String(sr.away_name || ''),
            sr.status,
            sr.match_date,
            150,
            { leagueName: sr.league_name, stage: sr.stage }
          );
        }
      }

      if (this.flashscoreIdLookupCache.size >= 2000) {
        const firstKey = this.flashscoreIdLookupCache.keys().next().value;
        if (firstKey !== undefined) this.flashscoreIdLookupCache.delete(firstKey);
      }
      this.flashscoreIdLookupCache.set(cacheKey, {
        value: bestId,
        cachedAt: Date.now(),
        epoch: this.flashscoreLookupEpoch,
      });
      return bestId;
    } catch {
      return null;
    }
  }

  /**
   * Collects all paired fixture IDs (across Melbet mb_* and Flashscore fs_*) for the same real-world match.
   */
  findPairedFixtureIds(fixtureId: string, homeTeam?: string, awayTeam?: string): string[] {
    if (!isSqliteEnabled()) return [];
    const ids = new Set<string>();
    const pushVariant = (raw?: string | null) => {
      const v = String(raw || '').trim();
      if (!v) return;
      const c = cleanFixtureId(v);
      ids.add(v);
      if (c) {
        ids.add(c);
        ids.add(`fs_${c}`);
        ids.add(`mb_${c}`);
      }
    };

    pushVariant(fixtureId);
    if (!homeTeam || !awayTeam) {
      const direct = this.getFixtureById(fixtureId);
      if (direct) {
        homeTeam = homeTeam || direct.homeTeam;
        awayTeam = awayTeam || direct.awayTeam;
      }
    }

    if (homeTeam && awayTeam) {
      try {
        const fsId = this.findFlashscoreMatchIdByTeams(homeTeam, awayTeam);
        if (fsId) pushVariant(fsId);

        const homeTokens = extractTeamQueryTokens(homeTeam);
        const awayTokens = extractTeamQueryTokens(awayTeam);
        const homePat = homeTokens.length > 0 ? `%${homeTokens[0]}%` : `%${homeTeam.toLowerCase()}%`;
        const awayPat = awayTokens.length > 0 ? `%${awayTokens[0]}%` : `%${awayTeam.toLowerCase()}%`;

        const upRows = sqliteDb
          .prepare(
            `SELECT id, home_team, away_team FROM upcoming_fixtures
             WHERE LOWER(home_team) LIKE ? OR LOWER(away_team) LIKE ?
                OR LOWER(home_team) LIKE ? OR LOWER(away_team) LIKE ?
             ORDER BY match_date DESC, updated_at DESC
             LIMIT 160`
          )
          .all(homePat, homePat, awayPat, awayPat) as Array<{ id: string; home_team: string; away_team: string }>;
        for (const r of upRows) {
          if (resolveFixtureAlignment(homeTeam, awayTeam, r.home_team, r.away_team).matched) {
            pushVariant(r.id);
          }
        }

        const predRows = sqliteDb
          .prepare(
            `SELECT fixture_id, home_team, away_team FROM predictions
             WHERE LOWER(home_team) LIKE ? OR LOWER(away_team) LIKE ?
                OR LOWER(home_team) LIKE ? OR LOWER(away_team) LIKE ?
             ORDER BY CASE WHEN LOWER(COALESCE(match_state, 'upcoming')) != 'completed' THEN 0 ELSE 1 END,
                      match_date DESC, predicted_at DESC
             LIMIT 160`
          )
          .all(homePat, homePat, awayPat, awayPat) as Array<{ fixture_id: string; home_team: string; away_team: string }>;
        let matchedAnyPred = false;
        for (const r of predRows) {
          if (resolveFixtureAlignment(homeTeam, awayTeam, r.home_team, r.away_team).matched) {
            pushVariant(r.fixture_id);
            matchedAnyPred = true;
          }
        }

        // Fallback for accented or short-alias team names (e.g. "Man Utd" vs "Manchester United", "Wolves" vs "Wolverhampton")
        if (!matchedAnyPred) {
          const recentPredRows = sqliteDb
            .prepare(
              `SELECT fixture_id, home_team, away_team FROM predictions
               WHERE UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('CANCELLED', 'CANCELED', 'POSTPONED')
               ORDER BY CASE WHEN LOWER(COALESCE(match_state, 'upcoming')) != 'completed' THEN 0 ELSE 1 END,
                        match_date DESC, predicted_at DESC
               LIMIT 450`
            )
            .all() as Array<{ fixture_id: string; home_team: string; away_team: string }>;
          for (const r of recentPredRows) {
            if (resolveFixtureAlignment(homeTeam, awayTeam, r.home_team, r.away_team).matched) {
              pushVariant(r.fixture_id);
            }
          }
        }
      } catch {}
    }

    return Array.from(ids);
  }

  /**
   * Recovers cached TeamFormMatch[] entries for a specific club from prediction_measurements_cache
   * when no fixture-specific row exists in SQLite.
   */
  getTeamRecentMatchesFromCache(
    teamName: string,
    limit = 20,
    competitionContext?: CompetitionContext | string | null
  ): TeamFormMatch[] {
    if (!isSqliteEnabled() || !teamName) return [];
    try {
      const targetCohort = resolveTeamCohort(teamName, competitionContext);
      const tokens = extractTeamQueryTokens(teamName);
      const pattern = tokens.length > 0 ? `%${tokens[0]}%` : `%${teamName.trim().toLowerCase()}%`;
      const rows = sqliteDb
        .prepare("SELECT h2h_json FROM prediction_measurements_cache WHERE LOWER(h2h_json) LIKE ? ORDER BY calculated_at DESC LIMIT 80")
        .all(pattern) as Array<{ h2h_json: string }>;

      const collected: TeamFormMatch[] = [];
      const seen = new Set<string>();
      for (const r of rows) {
        const parsed = safeJsonParse<HeadToHeadMeasurement | null>(r.h2h_json, null);
        if (!parsed || (parsed.parserVersion ?? 0) < 2) continue;
        const homeScore = parsed.homeClub ? teamMatchScore(teamName, parsed.homeClub) : 0;
        const awayScore = parsed.awayClub ? teamMatchScore(teamName, parsed.awayClub) : 0;
        const matchedClub =
          homeScore >= 80 && homeScore >= awayScore
            ? parsed.homeClub
            : awayScore >= 80
            ? parsed.awayClub
            : undefined;
        const list =
          homeScore >= 80 && homeScore >= awayScore
            ? parsed.homeRecentMatches
            : awayScore >= 80
            ? parsed.awayRecentMatches
            : undefined;
        if (!matchedClub || !Array.isArray(list) || list.length === 0) continue;
        if (resolveTeamCohort(matchedClub) !== targetCohort) continue;
        for (const item of list) {
          if (!item?.opponent) continue;
          if (item.competition && resolveTeamCohort(matchedClub, item.competition) !== targetCohort) {
            continue;
          }
          const d = normalizeDateStr(item.date || '');
          const k = `${d}::${item.isHome ? 'H' : 'A'}::${item.goalsFor}-${item.goalsAgainst}::${item.opponent.toLowerCase()}`;
          if (seen.has(k)) continue;
          seen.add(k);
          collected.push({ ...item, date: d || item.date });
        }
      }
      return collected
        .sort((a, b) => normalizeDateStr(b.date || '').localeCompare(normalizeDateStr(a.date || '')))
        .slice(0, limit);
    } catch {
      return [];
    }
  }

  savePredictionMeasurement(fixtureId: string, h2h: HeadToHeadMeasurement): void {
    if (!isSqliteEnabled() || !fixtureId || !isPopulatedH2HMeasurement(h2h)) return;
    const cleanId = cleanFixtureId(fixtureId);
    if (!cleanId) return;
    const versioned: HeadToHeadMeasurement = {
      ...h2h,
      parserVersion: h2h.parserVersion ?? 2,
    };

    try {
      sqliteDb.prepare(`
        INSERT OR REPLACE INTO prediction_measurements_cache (fixture_id, h2h_json, calculated_at)
        VALUES (?, ?, ?)
      `).run(cleanId, JSON.stringify(versioned), new Date().toISOString());
    } catch (err: any) {
      console.error('[FootballDB] Error saving prediction measurement:', err?.message);
      loggerService.addLog({
        level: 'ERROR',
        category: 'DATABASE',
        source: 'FootballDB',
        message: `Error saving prediction measurement: ${err?.message}`,
      });
    }
  }

  savePredictionMeasurementsBatch(items: Array<{ fixtureId: string; h2h: HeadToHeadMeasurement }>): void {
    if (!isSqliteEnabled() || !items || items.length === 0) return;
    try {
      const stmt = sqliteDb.prepare(`
        INSERT OR REPLACE INTO prediction_measurements_cache (fixture_id, h2h_json, calculated_at)
        VALUES (?, ?, ?)
      `);
      const now = new Date().toISOString();
      const saveTx = sqliteDb.transaction((entries: typeof items) => {
        for (const item of entries) {
          if (!item?.fixtureId || !isPopulatedH2HMeasurement(item.h2h)) continue;
          const cleanId = cleanFixtureId(item.fixtureId);
          if (!cleanId) continue;
          const versioned: HeadToHeadMeasurement = {
            ...item.h2h,
            parserVersion: item.h2h.parserVersion ?? 2,
          };
          stmt.run(cleanId, JSON.stringify(versioned), now);
        }
      });
      saveTx(items);
    } catch (err: any) {
      console.error('[FootballDB] Error batch saving prediction measurements:', err?.message);
    }
  }

  // FULL SYNC SPEED — M1 (2027-01-02): "never met" H2H markers.
  //
  // A never-met pair used to be re-fetched every sync — in the Stage 3
  // H2H prefetch AND again in Stage 4's serial inline loop — because
  // persistH2H returns early unless the measurement is populated
  // ("never persist empty cache"), so an empty feed left nothing
  // behind. A marker records that a pair was PROVEN never-met (a
  // successful df_hh_1_ fetch returned no meetings and the historical
  // supplement was empty too), so later calls skip the remote fetch
  // for 7 days. Markers are keyed by the team pair, order-insensitive
  // (sorted normalized names — a reverse fixture is the same pair).
  //
  // Invalidation is lazy and provable at every consult: the marker
  // path always rebuilds the local historical supplement first, and
  // the merged supplement's matchesCount is > 0 exactly when a direct
  // meeting exists in historical_matches — a finished match between
  // the pair lands there from the daily feed (fetchAndParseFeed), so
  // the first consult after the teams play sees it, clears the marker
  // and falls through to the remote fetch. Expiry is enforced on read
  // (stale rows are deleted when seen). Markers are also wiped by the
  // full reset above, which wipes historical_matches with them.
  // A marker is NEVER written on a fetch failure or timeout — only
  // the caller (flashscoreScraperService) can tell a successful empty
  // feed from a failed one, so these methods take no position on that;
  // they only store what they are told.

  buildNeverMetH2HPairKey(homeTeam?: string, awayTeam?: string): string | null {
    const a = cleanStr(homeTeam || '');
    const b = cleanStr(awayTeam || '');
    if (!a || !b) return null;
    return [a, b].sort().join('::');
  }

  saveNeverMetH2HMarker(homeTeam: string, awayTeam: string, markedAtMs: number = Date.now()): boolean {
    if (!isSqliteEnabled()) return false;
    const pairKey = this.buildNeverMetH2HPairKey(homeTeam, awayTeam);
    if (!pairKey) return false;
    try {
      sqliteDb.prepare(`
        INSERT OR REPLACE INTO h2h_never_met_markers (pair_key, home_team, away_team, marked_at)
        VALUES (?, ?, ?, ?)
      `).run(pairKey, homeTeam, awayTeam, markedAtMs);
      return true;
    } catch (err: any) {
      console.error('[FootballDB] Error saving never-met H2H marker:', err?.message);
      return false;
    }
  }

  getNeverMetH2HMarker(homeTeam: string, awayTeam: string): { markedAt: number } | null {
    if (!isSqliteEnabled()) return null;
    const pairKey = this.buildNeverMetH2HPairKey(homeTeam, awayTeam);
    if (!pairKey) return null;
    try {
      const row = sqliteDb.prepare(
        'SELECT marked_at FROM h2h_never_met_markers WHERE pair_key = ?'
      ).get(pairKey) as { marked_at: number } | undefined;
      if (!row) return null;
      if (Date.now() - row.marked_at > NEVER_MET_H2H_MARKER_TTL_MS) {
        // Expired: drop it so the pair is re-proved on this call.
        try {
          sqliteDb.prepare('DELETE FROM h2h_never_met_markers WHERE pair_key = ?').run(pairKey);
        } catch {}
        return null;
      }
      return { markedAt: row.marked_at };
    } catch (err: any) {
      console.error('[FootballDB] Error reading never-met H2H marker:', err?.message);
      return null;
    }
  }

  clearNeverMetH2HMarker(homeTeam: string, awayTeam: string): void {
    if (!isSqliteEnabled()) return;
    const pairKey = this.buildNeverMetH2HPairKey(homeTeam, awayTeam);
    if (!pairKey) return;
    try {
      sqliteDb.prepare('DELETE FROM h2h_never_met_markers WHERE pair_key = ?').run(pairKey);
    } catch (err: any) {
      console.error('[FootballDB] Error clearing never-met H2H marker:', err?.message);
    }
  }

  // FULL SYNC SPEED — U2 (2027-01-02): "empty shots" markers.
  //
  // A finished match whose df_st_1_ feed was PROVEN empty (a
  // successful fetch returned no shot data, or the feed 404'd) used
  // to be re-targeted in every later chunk and every sync, because
  // the outcome was only counted, never persisted. A marker records
  // that proof, so later calls skip the remote fetch for 7 days.
  // Markers are keyed by the cleaned Flashscore match id.
  //
  // Invalidation is provable at the write path: the one writer of
  // shot stats for existing rows (updateHistoricalAndScrapedShotStatsBatch
  // below) clears the marker for every match it writes shots for, so
  // the first call after a match's data appears re-fetches it. Expiry
  // is enforced on read (stale rows are deleted when seen). Markers
  // are also wiped by the full reset above, which wipes
  // historical_matches with them. A marker is NEVER written on a
  // fetch failure or timeout — only the caller
  // (flashscoreScraperService) can tell a successful empty feed from
  // a failed one, so these methods take no position on that; they
  // only store what they are told.

  saveEmptyShotsMarker(matchId: string, markedAtMs: number = Date.now()): boolean {
    if (!isSqliteEnabled()) return false;
    const cleanId = cleanFixtureId(matchId);
    if (!cleanId) return false;
    try {
      sqliteDb.prepare(`
        INSERT OR REPLACE INTO shots_empty_markers (match_id, marked_at)
        VALUES (?, ?)
      `).run(cleanId, markedAtMs);
      return true;
    } catch (err: any) {
      console.error('[FootballDB] Error saving empty-shots marker:', err?.message);
      return false;
    }
  }

  getEmptyShotsMarker(matchId: string): { markedAt: number } | null {
    if (!isSqliteEnabled()) return null;
    const cleanId = cleanFixtureId(matchId);
    if (!cleanId) return null;
    try {
      const row = sqliteDb.prepare(
        'SELECT marked_at FROM shots_empty_markers WHERE match_id = ?'
      ).get(cleanId) as { marked_at: number } | undefined;
      if (!row) return null;
      if (Date.now() - row.marked_at > EMPTY_SHOTS_MARKER_TTL_MS) {
        // Expired: drop it so the match is re-proved on this call.
        try {
          sqliteDb.prepare('DELETE FROM shots_empty_markers WHERE match_id = ?').run(cleanId);
        } catch {}
        return null;
      }
      return { markedAt: row.marked_at };
    } catch (err: any) {
      console.error('[FootballDB] Error reading empty-shots marker:', err?.message);
      return null;
    }
  }

  /**
   * Batch consult for the shots lane: which of these match ids carry
   * a live (unexpired) empty-shots marker. One chunked IN query, so
   * a 1,000-target chunk costs one round trip, not 1,000. Expired
   * rows found on the way are deleted, like the single-getter.
   */
  getEmptyShotsMarkers(matchIds: string[]): Set<string> {
    const live = new Set<string>();
    if (!isSqliteEnabled() || !matchIds || matchIds.length === 0) return live;
    const cleanIds = [...new Set(matchIds.map((id) => cleanFixtureId(String(id || ''))).filter(Boolean))];
    if (cleanIds.length === 0) return live;
    try {
      const now = Date.now();
      const expired: string[] = [];
      for (let i = 0; i < cleanIds.length; i += 400) {
        const chunk = cleanIds.slice(i, i + 400);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = sqliteDb.prepare(
          `SELECT match_id, marked_at FROM shots_empty_markers WHERE match_id IN (${placeholders})`
        ).all(...chunk) as Array<{ match_id: string; marked_at: number }>;
        for (const row of rows) {
          if (now - row.marked_at > EMPTY_SHOTS_MARKER_TTL_MS) expired.push(row.match_id);
          else live.add(row.match_id);
        }
      }
      for (const id of expired) {
        try {
          sqliteDb.prepare('DELETE FROM shots_empty_markers WHERE match_id = ?').run(id);
        } catch {}
      }
    } catch (err: any) {
      console.error('[FootballDB] Error reading empty-shots markers:', err?.message);
    }
    return live;
  }

  clearEmptyShotsMarker(matchId: string): void {
    if (!isSqliteEnabled()) return;
    const cleanId = cleanFixtureId(matchId);
    if (!cleanId) return;
    try {
      sqliteDb.prepare('DELETE FROM shots_empty_markers WHERE match_id = ?').run(cleanId);
    } catch (err: any) {
      console.error('[FootballDB] Error clearing empty-shots marker:', err?.message);
    }
  }

  // FULL SYNC SPEED — U4 (2027-01-02): "archive attempted, 0 new
  // matches" markers.
  //
  // A league whose archive crawl SUCCEEDED but found nothing new to
  // the DB used to be re-crawled every sync forever (the backfill
  // attempts every under-covered league on every call). A marker
  // records that proof, so later calls skip the crawl for 7 days.
  // Markers are keyed by the lower-cased league code and store the
  // league's historical-match count at mark time, so the caller can
  // invalidate provably: if the count has grown since the mark, new
  // finished matches landed in the DB and the league is crawled
  // again. Expiry is enforced on read (stale rows are deleted when
  // seen). Markers are also wiped by the full reset above, which
  // wipes historical_matches with them. A marker is NEVER written on
  // a failed crawl — only the caller (flashscoreScraperService) can
  // tell a successful crawl from a failed one (pagesOk > 0), so these
  // methods take no position on that; they only store what they are
  // told.

  saveArchiveEmptyMarker(leagueCode: string, histCount: number, markedAtMs: number = Date.now()): boolean {
    if (!isSqliteEnabled()) return false;
    const code = String(leagueCode || '').toLowerCase().trim();
    if (!code) return false;
    try {
      sqliteDb.prepare(`
        INSERT OR REPLACE INTO archive_empty_markers (league_code, hist_count, marked_at)
        VALUES (?, ?, ?)
      `).run(code, Math.max(0, Math.floor(histCount) || 0), markedAtMs);
      return true;
    } catch (err: any) {
      console.error('[FootballDB] Error saving archive-empty marker:', err?.message);
      return false;
    }
  }

  getArchiveEmptyMarker(leagueCode: string): { markedAt: number; histCount: number } | null {
    if (!isSqliteEnabled()) return null;
    const code = String(leagueCode || '').toLowerCase().trim();
    if (!code) return null;
    try {
      const row = sqliteDb.prepare(
        'SELECT hist_count, marked_at FROM archive_empty_markers WHERE league_code = ?'
      ).get(code) as { hist_count: number; marked_at: number } | undefined;
      if (!row) return null;
      if (Date.now() - row.marked_at > ARCHIVE_EMPTY_MARKER_TTL_MS) {
        // Expired: drop it so the league is re-crawled on this call.
        try {
          sqliteDb.prepare('DELETE FROM archive_empty_markers WHERE league_code = ?').run(code);
        } catch {}
        return null;
      }
      return { markedAt: row.marked_at, histCount: Number(row.hist_count || 0) };
    } catch (err: any) {
      console.error('[FootballDB] Error reading archive-empty marker:', err?.message);
      return null;
    }
  }

  clearArchiveEmptyMarker(leagueCode: string): void {
    if (!isSqliteEnabled()) return;
    const code = String(leagueCode || '').toLowerCase().trim();
    if (!code) return;
    try {
      sqliteDb.prepare('DELETE FROM archive_empty_markers WHERE league_code = ?').run(code);
    } catch (err: any) {
      console.error('[FootballDB] Error clearing archive-empty marker:', err?.message);
    }
  }

  /**
   * Which of these historical-match ids are already stored. One
   * chunked IN query — the U4 marker logic uses it to tell "the
   * crawl found nothing NEW" (0 ids outside this set) from "the
   * crawl returned matches" (ids already stored still count as
   * returned, but not as new).
   */
  getExistingHistoricalMatchIds(ids: string[]): Set<string> {
    const existing = new Set<string>();
    if (!isSqliteEnabled() || !ids || ids.length === 0) return existing;
    const cleanIds = [...new Set(ids.map((id) => String(id || '').trim()).filter(Boolean))];
    if (cleanIds.length === 0) return existing;
    try {
      for (let i = 0; i < cleanIds.length; i += 400) {
        const chunk = cleanIds.slice(i, i + 400);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = sqliteDb.prepare(
          `SELECT id FROM historical_matches WHERE id IN (${placeholders})`
        ).all(...chunk) as Array<{ id: string }>;
        for (const row of rows) existing.add(String(row.id));
      }
    } catch (err: any) {
      console.error('[FootballDB] Error checking existing historical match ids:', err?.message);
    }
    return existing;
  }

  getPredictionMeasurement(
    fixtureId: string,
    homeTeam?: string,
    awayTeam?: string,
    competitionContext?: CompetitionContext | string | null
  ): HeadToHeadMeasurement | null {
    if (!isSqliteEnabled() || !fixtureId) return null;
    const cleanId = cleanFixtureId(fixtureId);
    const homeCohort = homeTeam ? resolveTeamCohort(homeTeam, competitionContext) : undefined;
    const awayCohort = awayTeam ? resolveTeamCohort(awayTeam, competitionContext) : undefined;

    const parseAndAlign = (rawJson?: string | null): HeadToHeadMeasurement | null => {
      if (!rawJson) return null;
      const parsed = safeJsonParse<HeadToHeadMeasurement | null>(rawJson, null);
      if (!parsed || (parsed.parserVersion ?? 0) < 2 || !isPopulatedH2HMeasurement(parsed)) {
        return null;
      }
      const aligned = alignH2HMeasurementToFixture(parsed, homeTeam, awayTeam);
      if (!aligned) return null;
      if (homeCohort) {
        if (aligned.homeClub && resolveTeamCohort(aligned.homeClub, competitionContext) !== homeCohort) {
          return null;
        }
        if (Array.isArray(aligned.homeRecentMatches)) {
          aligned.homeRecentMatches = aligned.homeRecentMatches.filter(
            (m) => !m.competition || resolveTeamCohort(homeTeam || aligned.homeClub, m.competition) === homeCohort
          );
        }
      }
      if (awayCohort) {
        if (aligned.awayClub && resolveTeamCohort(aligned.awayClub, competitionContext) !== awayCohort) {
          return null;
        }
        if (Array.isArray(aligned.awayRecentMatches)) {
          aligned.awayRecentMatches = aligned.awayRecentMatches.filter(
            (m) => !m.competition || resolveTeamCohort(awayTeam || aligned.awayClub, m.competition) === awayCohort
          );
        }
      }
      if (homeCohort && awayCohort && Array.isArray(aligned.recentH2H)) {
        aligned.recentH2H = aligned.recentH2H.filter(
          (m) => !m.competition || resolveTeamCohort(homeTeam || aligned.homeClub, m.competition) === homeCohort
        );
      }
      return isPopulatedH2HMeasurement(aligned) ? aligned : null;
    };

    try {
      // 1. Direct ID lookup in prediction_measurements_cache
      const directIds = Array.from(
        new Set([cleanId, fixtureId.trim(), `fs_${cleanId}`, `mb_${cleanId}`].filter(Boolean))
      );
      const directPlaceholders = directIds.map(() => '?').join(', ');
      const directRows = sqliteDb
        .prepare(`SELECT fixture_id, h2h_json FROM prediction_measurements_cache WHERE fixture_id IN (${directPlaceholders})`)
        .all(...directIds) as Array<{ fixture_id: string; h2h_json: string }>;

      let bestMatch: HeadToHeadMeasurement | null = null;
      const considerCandidate = (cand: HeadToHeadMeasurement | null) => {
        if (!cand) return;
        if (!bestMatch) {
          bestMatch = cand;
          return;
        }
        const candScore =
          (cand.homeRecentMatches?.length ?? 0) +
          (cand.awayRecentMatches?.length ?? 0) +
          (cand.recentH2H?.length ?? 0) * 2;
        const bestScore =
          (bestMatch.homeRecentMatches?.length ?? 0) +
          (bestMatch.awayRecentMatches?.length ?? 0) +
          (bestMatch.recentH2H?.length ?? 0) * 2;
        if (candScore > bestScore) {
          bestMatch = cand;
        }
      };

      for (const r of directRows) {
        considerCandidate(parseAndAlign(r.h2h_json));
      }
      if (
        bestMatch &&
        (bestMatch.homeRecentMatches?.length ?? 0) >= 10 &&
        (bestMatch.awayRecentMatches?.length ?? 0) >= 10 &&
        (bestMatch.recentH2H?.length ?? 0) > 0
      ) {
        return bestMatch;
      }

      // 2. Paired cross-provider ID lookup (mb_* <-> fs_*)
      const pairedIds = this.findPairedFixtureIds(fixtureId, homeTeam, awayTeam).filter(
        (id) => !directIds.includes(id)
      );
      if (pairedIds.length > 0) {
        const pairedPlaceholders = pairedIds.map(() => '?').join(', ');
        const pairedRows = sqliteDb
          .prepare(`SELECT fixture_id, h2h_json FROM prediction_measurements_cache WHERE fixture_id IN (${pairedPlaceholders})`)
          .all(...pairedIds) as Array<{ fixture_id: string; h2h_json: string }>;
        for (const r of pairedRows) {
          considerCandidate(parseAndAlign(r.h2h_json));
        }
      }

      // 3. Team-pair lookup across prediction_measurements_cache
      if (!bestMatch && homeTeam && awayTeam) {
        const hTokens = extractTeamQueryTokens(homeTeam);
        const aTokens = extractTeamQueryTokens(awayTeam);
        if (hTokens.length > 0 && aTokens.length > 0) {
          const teamRows = sqliteDb
            .prepare(
              `SELECT h2h_json FROM prediction_measurements_cache
               WHERE LOWER(h2h_json) LIKE ? AND LOWER(h2h_json) LIKE ?
               ORDER BY calculated_at DESC LIMIT 20`
            )
            .all(`%${hTokens[0]}%`, `%${aTokens[0]}%`) as Array<{ h2h_json: string }>;
          for (const r of teamRows) {
            considerCandidate(parseAndAlign(r.h2h_json));
          }
        }
      }

      // 4. Fallback to upcoming_fixtures.measurements_json / predictions.full_fixture_json across all candidate IDs
      const allCandidateIds = Array.from(new Set([...directIds, ...pairedIds]));
      if (!bestMatch && allCandidateIds.length > 0) {
        const allPlaceholders = allCandidateIds.map(() => '?').join(', ');
        const upRows = sqliteDb
          .prepare(
            `SELECT measurements_json FROM upcoming_fixtures
             WHERE id IN (${allPlaceholders}) AND measurements_json IS NOT NULL LIMIT 5`
          )
          .all(...allCandidateIds) as Array<{ measurements_json: string }>;
        for (const ur of upRows) {
          const wrapped = safeJsonParse<{ h2h?: HeadToHeadMeasurement } | null>(ur.measurements_json, null);
          if (wrapped?.h2h) {
            considerCandidate(parseAndAlign(JSON.stringify(wrapped.h2h)));
          }
        }
      }

      return bestMatch;
    } catch (err: any) {
      console.error('[FootballDB] Error getting prediction measurement:', err?.message);
    }

    return null;
  }

  getBatchPredictionMeasurements(fixtureIds: string[]): Map<string, HeadToHeadMeasurement> {
    const measurements = new Map<string, HeadToHeadMeasurement>();
    if (!isSqliteEnabled() || !Array.isArray(fixtureIds) || fixtureIds.length === 0) return measurements;
    try {
      const candidates = new Set<string>();
      for (const rawId of fixtureIds) {
        const trimmed = String(rawId || '').trim();
        if (!trimmed) continue;
        const cId = cleanFixtureId(trimmed);
        candidates.add(trimmed);
        if (cId) {
          candidates.add(cId);
          candidates.add(`fs_${cId}`);
          candidates.add(`mb_${cId}`);
          candidates.add(`hist_${cId}`);
        }
      }
      const list = Array.from(candidates);
      const CHUNK = 400;
      for (let i = 0; i < list.length; i += CHUNK) {
        const chunk = list.slice(i, i + CHUNK);
        const placeholders = chunk.map(() => '?').join(', ');
        const iter = sqliteDb
          .prepare(`SELECT fixture_id, h2h_json FROM prediction_measurements_cache WHERE fixture_id IN (${placeholders})`)
          .iterate(...chunk) as IterableIterator<{ fixture_id: string; h2h_json: string }>;
        for (const row of iter) {
          try {
            const parsed = JSON.parse(row.h2h_json) as HeadToHeadMeasurement;
            if (parsed && (parsed.parserVersion ?? 0) >= 2 && isPopulatedH2HMeasurement(parsed)) {
              const rawKey = String(row.fixture_id);
              const cKey = cleanFixtureId(rawKey);
              measurements.set(rawKey, parsed);
              if (cKey && !measurements.has(cKey)) {
                measurements.set(cKey, parsed);
              }
            }
          } catch {}
        }
      }
    } catch (err: any) {
      console.error('[FootballDB] Error batch-loading prediction measurements:', err?.message);
    }
    return measurements;
  }

  getAllPredictionMeasurements(): Map<string, HeadToHeadMeasurement> {
    // This method is primarily used for stats or massive bulk operations
    const measurements = new Map<string, HeadToHeadMeasurement>();
    if (!isSqliteEnabled()) return measurements;
    try {
      const iter = sqliteDb.prepare("SELECT fixture_id, h2h_json FROM prediction_measurements_cache LIMIT 100000").iterate() as IterableIterator<any>;
      for (const row of iter) {
        try {
          const parsed = JSON.parse(row.h2h_json) as HeadToHeadMeasurement;
          if (parsed && (parsed.parserVersion ?? 0) >= 2 && isPopulatedH2HMeasurement(parsed)) {
            const rawId = String(row.fixture_id);
            const cId = cleanFixtureId(rawId);
            measurements.set(rawId, parsed);
            if (cId && !measurements.has(cId)) {
              measurements.set(cId, parsed);
            }
          }
        } catch {}
      }
    } catch (err: any) {
      console.error('[FootballDB] Error getting all prediction measurements:', err?.message);
    }
    return measurements;
  }

  /**
   * Streams H2H measurements from SQLite row-by-row directly into `target` HistoricalMatch[]
   * without materializing all 1,100+ HeadToHeadMeasurement JSON objects in memory at once.
   */
  projectH2HMeasurementsToHistoricalInto(target: HistoricalMatch[], seenKeys: Set<string>): number {
    if (!isSqliteEnabled()) return 0;
    let added = 0;
    const counter = { count: 0 };
    try {
      const iter = sqliteDb
        .prepare("SELECT h2h_json FROM prediction_measurements_cache LIMIT 100000")
        .iterate() as IterableIterator<{ h2h_json: string }>;
      for (const row of iter) {
        if (!row?.h2h_json) continue;
        try {
          const parsed = JSON.parse(row.h2h_json) as HeadToHeadMeasurement;
          if (parsed && (parsed.parserVersion ?? 0) >= 2 && isPopulatedH2HMeasurement(parsed)) {
            added += projectSingleH2HMeasurementToHistorical(parsed, seenKeys, target, counter);
          }
        } catch {}
      }
    } catch (err: any) {
      console.error('[FootballDB] Error streaming H2H projection into universe:', err?.message);
    }
    return added;
  }

  private mergeOddsLineMovement(existingJson: string | undefined, incoming: ScrapedMarketOdds, now: string): ScrapedMarketOdds {
    const prev = existingJson ? parseMelbetOdds(existingJson) : undefined;
    const openH = prev?.openingHomeOdds ?? prev?.homeOdds ?? incoming.openingHomeOdds ?? incoming.homeOdds;
    const openD = prev?.openingDrawOdds ?? prev?.drawOdds ?? incoming.openingDrawOdds ?? incoming.drawOdds;
    const openA = prev?.openingAwayOdds ?? prev?.awayOdds ?? incoming.openingAwayOdds ?? incoming.awayOdds;
    const openO25 = prev?.openingOver25Odds ?? prev?.over25Odds ?? incoming.openingOver25Odds ?? incoming.over25Odds;

    let steamDeltaHome: number | undefined = prev?.steamDeltaHome;
    if (openH && openD && openA && incoming.homeOdds && incoming.drawOdds && incoming.awayOdds) {
      const pOpenSum = 1 / openH + 1 / openD + 1 / openA;
      const pOpenH = pOpenSum > 0 ? (1 / openH) / pOpenSum : 0;
      const pCurrH = incoming.homeImpliedProb ?? ((1 / incoming.homeOdds) / (1 / incoming.homeOdds + 1 / incoming.drawOdds + 1 / incoming.awayOdds));
      if (pOpenH > 0 && pCurrH > 0) {
        steamDeltaHome = Number((pCurrH - pOpenH).toFixed(4));
      }
    }

    let steamDeltaOver25: number | undefined = prev?.steamDeltaOver25;
    if (openO25 && incoming.over25Odds && openO25 > 1.01 && incoming.over25Odds > 1.01) {
      steamDeltaOver25 = Number(((1 / incoming.over25Odds) - (1 / openO25)).toFixed(4));
    }

    return {
      ...incoming,
      openingHomeOdds: openH,
      openingDrawOdds: openD,
      openingAwayOdds: openA,
      openingOver25Odds: openO25,
      oddsUpdatedAt: now,
      ...(steamDeltaHome !== undefined ? { steamDeltaHome } : {}),
      ...(steamDeltaOver25 !== undefined ? { steamDeltaOver25 } : {}),
    };
  }

  saveMatchOddsCache(fixtureId: string, odds: ScrapedMarketOdds): ScrapedMarketOdds | null {
    if (!isSqliteEnabled() || !fixtureId || !odds || odds.provider !== 'MELBET') return odds || null;
    const cleanId = cleanFixtureId(fixtureId);
    if (!cleanId) return null;
    const now = new Date().toISOString();
    const idVariants = Array.from(
      new Set([cleanId, fixtureId.trim(), `fs_${cleanId}`, `hist_${cleanId}`, `fs_hist_${cleanId}`])
    );

    try {
      const placeholders = idVariants.map(() => '?').join(', ');
      const existingRow = sqliteDb.prepare(
        `SELECT odds_json FROM match_odds_cache WHERE fixture_id IN (${placeholders}) LIMIT 1`
      ).get(...idVariants) as { odds_json?: string } | undefined;
      const merged = this.mergeOddsLineMovement(existingRow?.odds_json, odds, now);
      const serialized = JSON.stringify(merged);

      sqliteDb.prepare(`
        INSERT INTO match_odds_cache (fixture_id, odds_json, fetched_at)
        VALUES (?, ?, ?)
        ON CONFLICT(fixture_id) DO UPDATE SET
          odds_json = excluded.odds_json,
          fetched_at = excluded.fetched_at
      `).run(cleanId, serialized, now);

      sqliteDb.prepare(`
        UPDATE upcoming_fixtures
        SET market_odds_json = ?, updated_at = ?
        WHERE id IN (${placeholders})
      `).run(serialized, now, ...idVariants);
      notifyDbMutation('odds');
      return merged;
    } catch (err: any) {
      console.error('[FootballDB] Error saving match odds cache:', err?.message);
      loggerService.addLog({
        level: 'ERROR',
        category: 'DATABASE',
        source: 'FootballDB',
        message: `Error saving match odds cache: ${err?.message}`,
      });
      return odds;
    }
  }

  saveMatchOddsBatch(items: Array<{ fixtureId: string; odds: ScrapedMarketOdds }>): Map<string, ScrapedMarketOdds> {
    const mergedMap = new Map<string, ScrapedMarketOdds>();
    if (!isSqliteEnabled() || !items || items.length === 0) return mergedMap;
    const now = new Date().toISOString();
    try {
      const selectStmt = sqliteDb.prepare(
        "SELECT odds_json FROM match_odds_cache WHERE fixture_id IN (?, ?, ?, ?) LIMIT 1"
      );
      const cacheStmt = sqliteDb.prepare(`
        INSERT INTO match_odds_cache (fixture_id, odds_json, fetched_at)
        VALUES (?, ?, ?)
        ON CONFLICT(fixture_id) DO UPDATE SET
          odds_json = excluded.odds_json,
          fetched_at = excluded.fetched_at
      `);
      const upStmt = sqliteDb.prepare(`
        UPDATE upcoming_fixtures
        SET market_odds_json = ?, updated_at = ?
        WHERE id IN (?, ?, ?, ?)
      `);

      const saveTx = sqliteDb.transaction((entries: Array<{ fixtureId: string; odds: ScrapedMarketOdds }>) => {
        for (const item of entries) {
          const cleanId = cleanFixtureId(item.fixtureId);
          if (!cleanId || !item.odds || item.odds.provider !== 'MELBET') continue;
          const fsId = `fs_${cleanId}`;
          const histId = `hist_${cleanId}`;
          const fsHistId = `fs_hist_${cleanId}`;
          const existingRow = selectStmt.get(cleanId, fsId, histId, fsHistId) as { odds_json?: string } | undefined;
          const merged = this.mergeOddsLineMovement(existingRow?.odds_json, item.odds, now);
          mergedMap.set(cleanId, merged);
          const serialized = JSON.stringify(merged);
          cacheStmt.run(cleanId, serialized, now);
          upStmt.run(serialized, now, cleanId, fsId, histId, fsHistId);
        }
      });
      saveTx(items);
      if (items.length >= 10) {
        checkpointSqliteWal('PASSIVE');
      }
      notifyDbMutation('odds');
    } catch (err: any) {
      console.error('[FootballDB] Error batch saving match odds cache:', err?.message);
    }
    return mergedMap;
  }

  getMatchOddsCache(fixtureId: string): ScrapedMarketOdds | null {
    if (!isSqliteEnabled() || !fixtureId) return null;
    const cleanId = cleanFixtureId(fixtureId);
    if (!cleanId) return null;
    const idVariants = Array.from(
      new Set([cleanId, fixtureId.trim(), `fs_${cleanId}`, `hist_${cleanId}`, `fs_hist_${cleanId}`, `scraped_${cleanId}`])
    );
    const placeholders = idVariants.map(() => '?').join(', ');

    try {
      const row = sqliteDb.prepare(
        `SELECT odds_json FROM match_odds_cache WHERE fixture_id IN (${placeholders}) LIMIT 1`
      ).get(...idVariants) as any;
      if (row && row.odds_json) {
        const parsed = parseMelbetOdds(row.odds_json);
        if (parsed) return parsed;
      }

      const upRow = sqliteDb.prepare(
        `SELECT market_odds_json FROM upcoming_fixtures WHERE market_odds_json IS NOT NULL AND id IN (${placeholders}) LIMIT 1`
      ).get(...idVariants) as { market_odds_json?: string } | undefined;
      if (upRow?.market_odds_json) {
        return parseMelbetOdds(upRow.market_odds_json) || null;
      }
    } catch (err: any) {
      console.error('[FootballDB] Error getting match odds cache:', err?.message);
    }
    return null;
  }

  getBatchMatchOddsCache(fixtureIds: string[]): Map<string, ScrapedMarketOdds> {
    const oddsMap = new Map<string, ScrapedMarketOdds>();
    if (!isSqliteEnabled() || !Array.isArray(fixtureIds) || fixtureIds.length === 0) return oddsMap;
    try {
      const candidates = new Set<string>();
      for (const rawId of fixtureIds) {
        const trimmed = String(rawId || '').trim();
        if (!trimmed) continue;
        const cId = cleanFixtureId(trimmed);
        candidates.add(trimmed);
        if (cId) {
          candidates.add(cId);
          candidates.add(`fs_${cId}`);
          candidates.add(`mb_${cId}`);
          candidates.add(`hist_${cId}`);
        }
      }
      const list = Array.from(candidates);
      const CHUNK = 400;
      for (let i = 0; i < list.length; i += CHUNK) {
        const chunk = list.slice(i, i + CHUNK);
        const placeholders = chunk.map(() => '?').join(', ');
        const cacheIter = sqliteDb
          .prepare(`SELECT fixture_id, odds_json FROM match_odds_cache WHERE fixture_id IN (${placeholders})`)
          .iterate(...chunk) as IterableIterator<{ fixture_id: string; odds_json: string }>;
        for (const row of cacheIter) {
          const parsed = parseMelbetOdds(row.odds_json);
          if (parsed) {
            const rawId = String(row.fixture_id || '').trim();
            const cleanId = cleanFixtureId(rawId);
            if (rawId) oddsMap.set(rawId, parsed);
            if (cleanId && !oddsMap.has(cleanId)) oddsMap.set(cleanId, parsed);
          }
        }

        const upIter = sqliteDb
          .prepare(
            `SELECT id, market_odds_json FROM upcoming_fixtures
             WHERE market_odds_json IS NOT NULL AND id IN (${placeholders})`
          )
          .iterate(...chunk) as IterableIterator<{ id: string; market_odds_json: string }>;
        for (const row of upIter) {
          const parsed = parseMelbetOdds(row.market_odds_json);
          if (parsed) {
            const rawId = String(row.id || '').trim();
            const cleanId = cleanFixtureId(rawId);
            if (rawId && !oddsMap.has(rawId)) oddsMap.set(rawId, parsed);
            if (cleanId && !oddsMap.has(cleanId)) oddsMap.set(cleanId, parsed);
          }
        }
      }
    } catch (err: any) {
      console.error('[FootballDB] Error batch-loading match odds cache:', err?.message);
    }
    return oddsMap;
  }

  /**
   * Lightweight membership check returning fixture IDs (raw & cleaned) that already
   * have MELBET market odds stored, avoiding full JSON parsing of large odds blobs.
   */
  getMelbetOddsFixtureIds(fixtureIds: string[]): Set<string> {
    const idsWithOdds = new Set<string>();
    if (!isSqliteEnabled() || !Array.isArray(fixtureIds) || fixtureIds.length === 0) return idsWithOdds;
    try {
      const candidates = new Set<string>();
      for (const rawId of fixtureIds) {
        const trimmed = String(rawId || '').trim();
        if (!trimmed) continue;
        const cId = cleanFixtureId(trimmed);
        candidates.add(trimmed);
        if (cId) {
          candidates.add(cId);
          candidates.add(`fs_${cId}`);
          candidates.add(`mb_${cId}`);
          candidates.add(`hist_${cId}`);
        }
      }
      const list = Array.from(candidates);
      const CHUNK = 400;
      for (let i = 0; i < list.length; i += CHUNK) {
        const chunk = list.slice(i, i + CHUNK);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = sqliteDb
          .prepare(
            `SELECT fixture_id FROM match_odds_cache
             WHERE odds_json LIKE '%"provider":"MELBET"%' AND fixture_id IN (${placeholders})`
          )
          .all(...chunk) as Array<{ fixture_id: string }>;
        for (const row of rows) {
          const rawId = String(row.fixture_id || '').trim();
          const cleanId = cleanFixtureId(rawId);
          if (rawId) idsWithOdds.add(rawId);
          if (cleanId) idsWithOdds.add(cleanId);
        }

        const upRows = sqliteDb
          .prepare(
            `SELECT id FROM upcoming_fixtures
             WHERE market_odds_json IS NOT NULL
               AND market_odds_json LIKE '%"provider":"MELBET"%'
               AND id IN (${placeholders})`
          )
          .all(...chunk) as Array<{ id: string }>;
        for (const row of upRows) {
          const rawId = String(row.id || '').trim();
          const cleanId = cleanFixtureId(rawId);
          if (rawId) idsWithOdds.add(rawId);
          if (cleanId) idsWithOdds.add(cleanId);
        }
      }
    } catch (err: any) {
      console.error('[FootballDB] Error checking MELBET odds fixture IDs:', err?.message);
    }
    return idsWithOdds;
  }

  /**
   * U6 INCREMENTAL SYNC (2027-01-02): per-fixture Melbet odds fetch
   * time, for the planner's stale-odds classification. A fixture is
   * stale when now - fetchedAt >= its Q4 TTL (getOddsTtlMsForFixture);
   * a fixture with no row here has no cached odds at all. Keyed by
   * the stored fixture_id as written (the planner looks ids up with
   * the same fs_/mb_/clean variants getMelbetOddsFixtureIds uses).
   * fetched_at is ISO text (see saveMatchOddsCache); unparseable
   * values read as 0, i.e. stale — never fresh on missing data.
   */
  getMatchOddsFetchedAtMap(fixtureIds: string[]): Map<string, number> {
    const out = new Map<string, number>();
    if (!isSqliteEnabled() || !Array.isArray(fixtureIds) || fixtureIds.length === 0) return out;
    try {
      const candidates = new Set<string>();
      for (const rawId of fixtureIds) {
        const trimmed = String(rawId || '').trim();
        if (!trimmed) continue;
        const cId = cleanFixtureId(trimmed);
        candidates.add(trimmed);
        if (cId) {
          candidates.add(cId);
          candidates.add(`fs_${cId}`);
          candidates.add(`mb_${cId}`);
          candidates.add(`hist_${cId}`);
        }
      }
      const list = Array.from(candidates);
      const CHUNK = 400;
      for (let i = 0; i < list.length; i += CHUNK) {
        const chunk = list.slice(i, i + CHUNK);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = sqliteDb
          .prepare(
            `SELECT fixture_id, fetched_at FROM match_odds_cache
             WHERE odds_json LIKE '%"provider":"MELBET"%' AND fixture_id IN (${placeholders})`
          )
          .all(...chunk) as Array<{ fixture_id: string; fetched_at?: string | number }>;
        for (const row of rows) {
          const rawId = String(row.fixture_id || '').trim();
          if (!rawId) continue;
          const ms =
            typeof row.fetched_at === 'number'
              ? row.fetched_at
              : Date.parse(String(row.fetched_at || ''));
          out.set(rawId, Number.isFinite(ms) ? ms : 0);
        }
      }
    } catch (err: any) {
      console.error('[FootballDB] Error reading match odds fetch times:', err?.message);
    }
    return out;
  }

  /**
   * U6 INCREMENTAL SYNC (2027-01-02): fixture_deletions tombstones
   * (Phase 3 delta sync) newer than `sinceMs`. A `__ALL__` wipe
   * sentinel in the window invalidates the incremental baseline
   * entirely — the planner falls back to the full pass.
   */
  getFixtureDeletionsSince(sinceMs: number): { ids: string[]; wiped: boolean } {
    const out: { ids: string[]; wiped: boolean } = { ids: [], wiped: false };
    if (!isSqliteEnabled() || !Number.isFinite(sinceMs)) return out;
    try {
      const rows = sqliteDb
        .prepare('SELECT id FROM fixture_deletions WHERE deleted_at > ? ORDER BY deleted_at ASC LIMIT 100000')
        .all(sinceMs) as Array<{ id: string }>;
      for (const row of rows) {
        const id = String(row.id || '').trim();
        if (!id) continue;
        if (id === '__ALL__') {
          out.wiped = true;
        } else {
          out.ids.push(id);
        }
      }
    } catch (err: any) {
      console.error('[FootballDB] Error reading fixture deletions:', err?.message);
    }
    return out;
  }

  getAllMatchOddsCache(): Map<string, ScrapedMarketOdds> {
    const oddsMap = new Map<string, ScrapedMarketOdds>();
    if (!isSqliteEnabled()) return oddsMap;
    try {
      const cacheIter = sqliteDb.prepare("SELECT fixture_id, odds_json FROM match_odds_cache LIMIT 100000").iterate() as IterableIterator<any>;
      for (const row of cacheIter) {
        const parsed = parseMelbetOdds(row.odds_json);
        if (parsed) {
          const rawId = String(row.fixture_id || '').trim();
          const cleanId = cleanFixtureId(rawId);
          if (rawId) oddsMap.set(rawId, parsed);
          if (cleanId && !oddsMap.has(cleanId)) oddsMap.set(cleanId, parsed);
        }
      }

      const upIter = sqliteDb
        .prepare("SELECT id, market_odds_json FROM upcoming_fixtures WHERE market_odds_json IS NOT NULL LIMIT 100000")
        .iterate() as IterableIterator<{ id: string; market_odds_json: string }>;
      for (const row of upIter) {
        const parsed = parseMelbetOdds(row.market_odds_json);
        if (parsed) {
          const rawId = String(row.id || '').trim();
          const cleanId = cleanFixtureId(rawId);
          if (rawId && !oddsMap.has(rawId)) oddsMap.set(rawId, parsed);
          if (cleanId && !oddsMap.has(cleanId)) oddsMap.set(cleanId, parsed);
        }
      }
    } catch (err: any) {
      console.error('[FootballDB] Error loading all match odds cache:', err?.message);
    }
    return oddsMap;
  }

  getActiveMatchOddsCache(targetFixtureIds?: Set<string>): Map<string, ScrapedMarketOdds> {
    const oddsMap = new Map<string, ScrapedMarketOdds>();
    if (!isSqliteEnabled()) return oddsMap;
    if (targetFixtureIds && targetFixtureIds.size === 0) return oddsMap;

    const shouldIncludeId = (rawId: string, cleanId: string): boolean => {
      if (!targetFixtureIds) return true;
      return (
        targetFixtureIds.has(rawId) ||
        (cleanId.length > 0 && targetFixtureIds.has(cleanId)) ||
        (cleanId.length > 0 && targetFixtureIds.has(`mb_${cleanId}`)) ||
        (cleanId.length > 0 && targetFixtureIds.has(`fs_${cleanId}`))
      );
    };

    try {
      const cacheIter = sqliteDb
        .prepare(
          `SELECT fixture_id, odds_json
           FROM match_odds_cache
           WHERE fetched_at >= datetime('now', '-7 days')
           LIMIT 50000`
        )
        .iterate() as IterableIterator<{ fixture_id: string; odds_json: string }>;
      for (const row of cacheIter) {
        const rawId = String(row.fixture_id || '').trim();
        const cleanId = cleanFixtureId(rawId);
        if (!shouldIncludeId(rawId, cleanId)) continue;
        const parsed = parseMelbetOdds(row.odds_json);
        if (parsed) {
          if (rawId) oddsMap.set(rawId, parsed);
          if (cleanId && !oddsMap.has(cleanId)) oddsMap.set(cleanId, parsed);
        }
      }

      const upIter = sqliteDb
        .prepare(
          `SELECT id, market_odds_json
           FROM upcoming_fixtures
           WHERE market_odds_json IS NOT NULL
             AND UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('FINISHED', 'FT', 'AET', 'AP', 'CANCELLED', 'CANCELED', 'POSTPONED', 'ABANDONED', 'SUSPENDED')
           LIMIT 50000`
        )
        .iterate() as IterableIterator<{ id: string; market_odds_json: string }>;
      for (const row of upIter) {
        const rawId = String(row.id || '').trim();
        const cleanId = cleanFixtureId(rawId);
        if (!shouldIncludeId(rawId, cleanId)) continue;
        if (oddsMap.has(rawId) || (cleanId && oddsMap.has(cleanId))) continue;
        const parsed = parseMelbetOdds(row.market_odds_json);
        if (parsed) {
          if (rawId) oddsMap.set(rawId, parsed);
          if (cleanId && !oddsMap.has(cleanId)) oddsMap.set(cleanId, parsed);
        }
      }
    } catch (err: any) {
      console.error('[FootballDB] Error loading active match odds cache:', err?.message);
    }
    return oddsMap;
  }

  getUpcomingMelbetTeamDatePool(): Array<{
    homeTeam: string;
    awayTeam: string;
    matchDate: string;
    odds: ScrapedMarketOdds;
  }> {
    const pool: Array<{
      homeTeam: string;
      awayTeam: string;
      matchDate: string;
      odds: ScrapedMarketOdds;
    }> = [];
    if (!isSqliteEnabled()) return pool;
    try {
      const rows = sqliteDb
        .prepare(
          "SELECT home_team, away_team, match_date, market_odds_json FROM upcoming_fixtures WHERE market_odds_json IS NOT NULL LIMIT 100000"
        )
        .all() as Array<{
          home_team: string;
          away_team: string;
          match_date: string;
          market_odds_json: string;
        }>;
      for (const row of rows) {
        const parsed = parseMelbetOdds(row.market_odds_json);
        if (parsed && row.home_team && row.away_team) {
          pool.push({
            homeTeam: String(row.home_team),
            awayTeam: String(row.away_team),
            matchDate: normalizeDateStr(String(row.match_date || '')),
            odds: parsed,
          });
        }
      }
    } catch (err: any) {
      console.error('[FootballDB] Error loading upcoming Melbet team-date pool:', err?.message);
    }
    return pool;
  }

  purgeNonMelbetOddsCache(): { cacheDeleted: number; upcomingCleared: number } {
    if (!isSqliteEnabled()) return { cacheDeleted: 0, upcomingCleared: 0 };
    let cacheDeleted = 0;
    let upcomingCleared = 0;
    try {
      const cacheRows = sqliteDb
        .prepare("SELECT fixture_id, odds_json FROM match_odds_cache")
        .all() as Array<{ fixture_id: string; odds_json: string }>;
      const invalidIds: string[] = [];
      for (const row of cacheRows) {
        if (!parseMelbetOdds(row.odds_json)) {
          invalidIds.push(String(row.fixture_id));
        }
      }

      const upRows = sqliteDb
        .prepare("SELECT id, market_odds_json FROM upcoming_fixtures WHERE market_odds_json IS NOT NULL")
        .all() as Array<{ id: string; market_odds_json: string }>;
      const invalidUpcomingIds: string[] = [];
      for (const row of upRows) {
        if (!parseMelbetOdds(row.market_odds_json)) {
          invalidUpcomingIds.push(String(row.id));
        }
      }

      if (invalidIds.length > 0 || invalidUpcomingIds.length > 0) {
        const tx = sqliteDb.transaction(() => {
          const delStmt = sqliteDb.prepare("DELETE FROM match_odds_cache WHERE fixture_id = ?");
          for (const id of invalidIds) {
            cacheDeleted += delStmt.run(id).changes;
          }
          // Phase 3 delta sync: clearing the odds changes the served
          // fixture, so bump updated_at.
          const clrStmt = sqliteDb.prepare(
            "UPDATE upcoming_fixtures SET market_odds_json = NULL, updated_at = ? WHERE id = ?"
          );
          const now = new Date().toISOString();
          for (const id of invalidUpcomingIds) {
            upcomingCleared += clrStmt.run(now, id).changes;
          }
        });
        tx();
        notifyDbMutation('odds');
      }
    } catch (err: any) {
      console.error('[FootballDB] Error purging non-Melbet odds cache:', err?.message);
    }
    return { cacheDeleted, upcomingCleared };
  }

  // Minimal-SQLite v5: verbatim raw feeds are no longer persisted. The
  // save/get accessors for raw_feed_data were removed; readers now use
  // the parsed tables or a live fetch (see flashscoreScraperService,
  // serverEngine, onDemandParser, teamProfileService). getRawFeedsCount
  // is kept as a 0 stub so the scraper-status / engine-stats responses
  // keep their shape.
  getRawFeedsCount(): number {
    return 0;
  }

  saveH2HRecord(fixtureId: string, h2hOrHomeTeam: any, _awayTeam?: string, h2hObj?: HeadToHeadMeasurement): void {
    const h2h = typeof h2hOrHomeTeam === 'object' ? h2hOrHomeTeam : h2hObj;
    if (h2h) {
      this.savePredictionMeasurement(fixtureId, h2h);
    }
  }

  saveLeagueStandings(tableObjOrLeagueCode: any, leagueName?: string, country?: string, standings?: any[], source = 'FLASHSCORE_SCRAPED'): void {
    if (!isSqliteEnabled()) return;
    let leagueCode = '';
    let name = '';
    let ctry: string | undefined;
    let leagueUrl: string | undefined;
    let season: string | undefined;
    let tableData: any[] = [];
    let groupsData: any[] | undefined;

    if (typeof tableObjOrLeagueCode === 'object' && tableObjOrLeagueCode !== null) {
      leagueCode = tableObjOrLeagueCode.leagueCode || tableObjOrLeagueCode.league_code;
      name = tableObjOrLeagueCode.leagueName || tableObjOrLeagueCode.league_name;
      ctry = tableObjOrLeagueCode.country;
      leagueUrl = tableObjOrLeagueCode.leagueUrl || tableObjOrLeagueCode.league_url;
      season = tableObjOrLeagueCode.season;
      tableData = tableObjOrLeagueCode.table || tableObjOrLeagueCode.standings || [];
      groupsData = Array.isArray(tableObjOrLeagueCode.groups) && tableObjOrLeagueCode.groups.length > 0
        ? tableObjOrLeagueCode.groups
        : undefined;
      if (tableData.length === 0 && groupsData) {
        tableData = groupsData.flatMap((g: any) => (Array.isArray(g.table) ? g.table : []));
      }
    } else {
      leagueCode = String(tableObjOrLeagueCode);
      name = leagueName || leagueCode;
      ctry = country;
      tableData = standings || [];
    }

    if (!leagueCode || isSimulationLeague(leagueCode, name, ctry, leagueUrl)) return;

    try {
      const nowMs = Date.now();
      sqliteDb.prepare(`
        INSERT OR REPLACE INTO league_standings (
          league_code, league_name, country, league_url, season, standings_json, groups_json, source, updated_at, sync_updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `).run(
        leagueCode,
        name || leagueCode,
        ctry || null,
        leagueUrl || null,
        season || null,
        JSON.stringify(tableData),
        groupsData ? JSON.stringify(groupsData) : null,
        source,
        new Date(nowMs).toISOString(),
        nowMs
      );
      notifyDbMutation('standings');
    } catch (err: any) {
      console.error('[FootballDB] Error saving league standings:', err?.message);
      loggerService.addLog({
        level: 'ERROR',
        category: 'DATABASE',
        source: 'FootballDB',
        message: `Error saving league standings for ${leagueCode}: ${err?.message}`,
      });
    }
  }

  private mapLeagueStandingsRow(row: any): LeagueStandingTable & { standings?: any[] } {
    return mapLeagueStandingsRow(row);
  }

  getLeagueStandings(leagueCode: string, leagueUrl?: string, leagueName?: string): any {
    if (!isSqliteEnabled()) return null;
    if (isSimulationLeague(leagueCode, leagueName, undefined, leagueUrl)) return null;
    const aliasMap: Record<string, string[]> = {
      'e0': ['england_premier_league'],
      'england_premier_league': ['e0'],
      'e1': ['england_championship'],
      'england_championship': ['e1'],
      'sp1': ['spain_la_liga'],
      'spain_la_liga': ['sp1'],
      'd1': ['germany_bundesliga'],
      'germany_bundesliga': ['d1'],
      'd2': ['germany_2_bundesliga'],
      'germany_2_bundesliga': ['d2'],
      'i1': ['italy_serie_a'],
      'italy_serie_a': ['i1'],
      'f1': ['france_ligue_1'],
      'france_ligue_1': ['f1'],
      'n1': ['netherlands_eredivisie'],
      'nl1': ['netherlands_eredivisie'],
      'netherlands_eredivisie': ['n1', 'nl1'],
      'p1': ['portugal_primeira_liga'],
      'po1': ['portugal_primeira_liga'],
      'portugal_primeira_liga': ['p1', 'po1'],

      'ucl': ['europe_champions_league_league_phase', 'europe_champions_league', 'europe_uefa_champions_league'],
      'europe_champions_league': ['europe_champions_league_league_phase', 'ucl'],
      'europe_champions_league_league_phase': ['europe_champions_league', 'ucl'],
      'uel': ['europe_europa_league_league_phase', 'europe_europa_league', 'europe_uefa_europa_league'],
      'europe_europa_league': ['europe_europa_league_league_phase', 'uel'],
      'europe_europa_league_league_phase': ['europe_europa_league', 'uel'],
      'ucol': ['europe_conference_league_league_phase', 'europe_uefa_conference_league', 'uecl'],
      'uecl': ['europe_conference_league_league_phase', 'europe_uefa_conference_league', 'ucol'],
    };

    try {
      if (leagueUrl && leagueUrl.trim()) {
        const cleanUrl = leagueUrl.trim().replace(/\/+$/, '').toLowerCase();
        const urlRows = sqliteDb
          .prepare("SELECT * FROM league_standings WHERE league_url IS NOT NULL AND deleted_at IS NULL")
          .all() as any[];
        for (const row of urlRows) {
          const rowUrl = String(row.league_url || '').trim().replace(/\/+$/, '').toLowerCase();
          if (rowUrl && rowUrl === cleanUrl && row.standings_json) {
            if (isSimulationLeague(row.league_code, row.league_name, row.country, row.league_url)) return null;
            return this.mapLeagueStandingsRow(row);
          }
        }
      }

      const clean = String(leagueCode || '').toLowerCase().trim();
      const dynamicAliases = [
        ...getLeagueAliases(leagueCode),
        ...(leagueName ? getLeagueAliases(leagueName) : []),
      ].map((a) => a.toLowerCase());

      const candidates = Array.from(
        new Set(
          [
            leagueCode,
            clean,
            ...(aliasMap[clean] || []),
            leagueName ? leagueName.toLowerCase().trim() : '',
            ...dynamicAliases,
          ].filter(Boolean)
        )
      );

      for (const code of candidates) {
        const row = sqliteDb
          .prepare("SELECT * FROM league_standings WHERE LOWER(league_code) = LOWER(?) AND deleted_at IS NULL LIMIT 1")
          .get(code) as any;
        if (row && row.standings_json) {
          if (isSimulationLeague(row.league_code, row.league_name, row.country, row.league_url)) return null;
          return this.mapLeagueStandingsRow(row);
        }
      }
    } catch (err: any) {
      console.error('[FootballDB] Error getting league standings:', err?.message);
    }

    return null;
  }

  getAllLeagueStandingsTables(): LeagueStandingTable[] {
    if (!isSqliteEnabled()) return [];
    try {
      const rows = sqliteDb
        .prepare("SELECT * FROM league_standings WHERE standings_json IS NOT NULL AND deleted_at IS NULL")
        .all() as any[];
      return rows
        .filter((row) => !isSimulationLeague(row.league_code, row.league_name, row.country, row.league_url))
        .map((row) => this.mapLeagueStandingsRow(row))
        .filter((t) => Array.isArray(t.table) && t.table.length > 0);
    } catch (err: any) {
      console.error('[FootballDB] Error bulk loading league standings:', err?.message);
      return [];
    }
  }

  getAllLeagueStandingsSummaries(): Array<{
    leagueCode: string;
    leagueName: string;
    country: string;
    leagueUrl?: string;
    season?: string;
    teamCount: number;
    groupCount: number;
    updatedAt: string;
  }> {
    if (!isSqliteEnabled()) return [];
    try {
      const rows = sqliteDb
        .prepare("SELECT league_code, league_name, country, league_url, season, standings_json, groups_json, updated_at FROM league_standings WHERE deleted_at IS NULL")
        .all() as any[];

      return rows
        .filter((row) => !isSimulationLeague(row.league_code, row.league_name, row.country, row.league_url))
        .map((row) => {
          const parsedTable = safeJsonParse<any[]>(row.standings_json, []);
          const parsedGroups = row.groups_json ? safeJsonParse<any[]>(row.groups_json, []) : [];
          return {
            leagueCode: String(row.league_code),
            leagueName: String(row.league_name || row.league_code),
            country: String(row.country || 'International'),
            leagueUrl: row.league_url ? String(row.league_url) : undefined,
            season: row.season ? String(row.season) : undefined,
            teamCount: Array.isArray(parsedTable) ? parsedTable.length : 0,
            groupCount: Array.isArray(parsedGroups) && parsedGroups.length > 0 ? parsedGroups.length : (Array.isArray(parsedTable) && parsedTable.length > 0 ? 1 : 0),
            updatedAt: String(row.updated_at || ''),
          };
        });
    } catch (err: any) {
      console.error('[FootballDB] Error getting standings summaries:', err?.message);
      return [];
    }
  }

  saveLeagueVolatilitiesBatch(records: LeagueVolatilityRecord[]): void {
    if (!isSqliteEnabled() || !records || records.length === 0) return;
    const validRecords = records.filter((r) => !isSimulationLeague(r.league_id, r.league_name));
    if (validRecords.length === 0) return;
    try {
      const stmt = sqliteDb.prepare(`
        INSERT OR REPLACE INTO league_volatility (
          league_id, league_name, volatility_coefficient, historical_log_loss,
          elo_spread_iqr, matches_evaluated, temperature_alpha, dixon_coles_rho, is_fallback, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      const saveTx = sqliteDb.transaction((rows: LeagueVolatilityRecord[]) => {
        for (const r of rows) {
          const isFallback = r.matches_evaluated < 30 || Boolean(r.is_fallback);
          const vl = isFallback
            ? 1.0
            : Math.max(0.75, Math.min(1.35, Number(r.volatility_coefficient || 1.0)));
          const rhoVal =
            r.dixon_coles_rho !== undefined && Number.isFinite(r.dixon_coles_rho)
              ? Number(Math.max(-0.14, Math.min(0.02, r.dixon_coles_rho)).toFixed(4))
              : null;
          stmt.run(
            String(r.league_id),
            String(r.league_name || r.league_id),
            Number(vl.toFixed(3)),
            Number((r.historical_log_loss || 0).toFixed(4)),
            Number((r.elo_spread_iqr || 0).toFixed(1)),
            Math.max(0, Math.round(r.matches_evaluated || 0)),
            Number((r.temperature_alpha ?? 1.0).toFixed(3)),
            rhoVal,
            isFallback ? 1 : 0,
            r.updated_at || now
          );
        }
      });
      saveTx(validRecords);
      notifyDbMutation('metadata');
    } catch (err: any) {
      console.error('[FootballDB] Error saving league volatility table:', err?.message);
    }
  }

  getAllLeagueVolatilities(): LeagueVolatilityRecord[] {
    if (!isSqliteEnabled()) return [];
    try {
      const rows = sqliteDb
        .prepare("SELECT * FROM league_volatility ORDER BY matches_evaluated DESC, league_name ASC")
        .all() as any[];
      return rows
        .filter((r) => !isSimulationLeague(r.league_id, r.league_name))
        .map((r) => ({
          league_id: String(r.league_id),
          league_name: String(r.league_name),
          volatility_coefficient: Number(r.volatility_coefficient ?? 1.0),
          historical_log_loss: Number(r.historical_log_loss ?? 0),
          elo_spread_iqr: Number(r.elo_spread_iqr ?? 0),
          matches_evaluated: Number(r.matches_evaluated ?? 0),
          temperature_alpha: r.temperature_alpha !== null && r.temperature_alpha !== undefined ? Number(r.temperature_alpha) : 1.0,
          dixon_coles_rho: r.dixon_coles_rho !== null && r.dixon_coles_rho !== undefined ? Number(r.dixon_coles_rho) : undefined,
          is_fallback: Boolean(r.is_fallback) || Number(r.matches_evaluated ?? 0) < 30,
          updated_at: r.updated_at ? String(r.updated_at) : undefined,
        }));
    } catch (err: any) {
      console.error('[FootballDB] Error getting league volatilities:', err?.message);
      return [];
    }
  }

  getLeagueVolatility(leagueId?: string, leagueName?: string): LeagueVolatilityRecord | null {
    if (!isSqliteEnabled() || (!leagueId && !leagueName)) return null;
    if (isSimulationLeague(leagueId, leagueName)) return null;
    try {
      const candidates = Array.from(
        new Set(
          [
            leagueId,
            leagueName,
            ...(leagueId ? getLeagueAliases(leagueId) : []),
            ...(leagueName ? getLeagueAliases(leagueName) : []),
          ]
            .filter(Boolean)
            .map((v) => String(v).trim())
        )
      );
      for (const c of candidates) {
        const row = sqliteDb
          .prepare("SELECT * FROM league_volatility WHERE LOWER(league_id) = LOWER(?) OR LOWER(league_name) = LOWER(?) LIMIT 1")
          .get(c, c) as any;
        if (row) {
          if (isSimulationLeague(row.league_id, row.league_name)) return null;
          const matchesEvaluated = Number(row.matches_evaluated ?? 0);
          const isFallback = Boolean(row.is_fallback) || matchesEvaluated < 30;
          return {
            league_id: String(row.league_id),
            league_name: String(row.league_name),
            volatility_coefficient: isFallback ? 1.0 : Number(row.volatility_coefficient ?? 1.0),
            historical_log_loss: Number(row.historical_log_loss ?? 0),
            elo_spread_iqr: Number(row.elo_spread_iqr ?? 0),
            matches_evaluated: matchesEvaluated,
            temperature_alpha: row.temperature_alpha !== null && row.temperature_alpha !== undefined ? Number(row.temperature_alpha) : 1.0,
            dixon_coles_rho: row.dixon_coles_rho !== null && row.dixon_coles_rho !== undefined ? Number(row.dixon_coles_rho) : undefined,
            is_fallback: isFallback,
            updated_at: row.updated_at ? String(row.updated_at) : undefined,
          };
        }
      }
    } catch (err: any) {
      console.error('[FootballDB] Error getting league volatility:', err?.message);
    }
    return null;
  }

  saveLeagueRulesBatch(records: LeagueRuleProfile[]): void {
    if (!isSqliteEnabled() || !records || records.length === 0) return;
    const validRecords = records.filter((r) => !isSimulationLeague(r.league_id, r.league_name));
    if (validRecords.length === 0) return;
    try {
      const stmt = sqliteDb.prepare(`
        INSERT OR REPLACE INTO league_rules (
          league_id, league_name, tier, tier_label, source, sample_size, settled_predictions_count,
          goal_scale, home_adv_scale, avg_goals_per_match, empirical_draw_rate, empirical_home_win_rate,
          one_x2_penalty, safe_market_boost, min_team_depth, min_actionable_prob, straight_1x2_min_prob,
          over_under_hit_rate, over_under_goal_bias, over_under_penalty, over_under_min_prob,
          historical_hit_rate, dixon_coles_rho, volatility_coefficient, rule_notes_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      const saveTx = sqliteDb.transaction((rows: LeagueRuleProfile[]) => {
        for (const r of rows) {
          stmt.run(
            String(r.league_id),
            String(r.league_name || r.league_id),
            String(r.tier),
            String(r.tier_label || r.tier),
            r.source === 'EMPIRICAL_BLENDED' ? 'EMPIRICAL_BLENDED' : 'TIER_PRIOR',
            Math.max(0, Math.round(r.sample_size || 0)),
            Math.max(0, Math.round(r.settled_predictions_count || 0)),
            Number(Math.max(0.75, Math.min(1.2, r.goal_scale || 1.0)).toFixed(4)),
            Number(Math.max(0.35, Math.min(1.2, r.home_adv_scale || 1.0)).toFixed(4)),
            Number((r.avg_goals_per_match ?? 2.55).toFixed(3)),
            Number((r.empirical_draw_rate ?? 0.26).toFixed(4)),
            Number((r.empirical_home_win_rate ?? 0.44).toFixed(4)),
            Number(Math.max(0, Math.min(0.2, r.one_x2_penalty ?? 0.04)).toFixed(4)),
            Number(Math.max(0, Math.min(0.15, r.safe_market_boost ?? 0.03)).toFixed(4)),
            Math.max(1, Math.min(10, Math.round(r.min_team_depth ?? 3))),
            Number(Math.max(0.55, Math.min(0.85, r.min_actionable_prob ?? 0.65)).toFixed(4)),
            Number(Math.max(0.50, Math.min(0.85, r.straight_1x2_min_prob ?? 0.62)).toFixed(4)),
            r.over_under_hit_rate !== undefined && r.over_under_hit_rate !== null && Number.isFinite(r.over_under_hit_rate)
              ? Number(r.over_under_hit_rate.toFixed(4))
              : null,
            r.over_under_goal_bias !== undefined && r.over_under_goal_bias !== null && Number.isFinite(r.over_under_goal_bias)
              ? Number(Math.max(-0.5, Math.min(0.5, r.over_under_goal_bias)).toFixed(4))
              : 0,
            Number(Math.max(0, Math.min(0.1, r.over_under_penalty ?? 0.01)).toFixed(4)),
            Number(Math.max(0.58, Math.min(0.80, r.over_under_min_prob ?? 0.62)).toFixed(4)),
            r.historical_hit_rate !== undefined && r.historical_hit_rate !== null && Number.isFinite(r.historical_hit_rate)
              ? Number(r.historical_hit_rate.toFixed(4))
              : null,
            Number(Math.max(-0.14, Math.min(0.02, r.dixon_coles_rho ?? -0.065)).toFixed(4)),
            Number(Math.max(0.75, Math.min(1.35, r.volatility_coefficient ?? 1.0)).toFixed(3)),
            JSON.stringify(Array.isArray(r.rule_notes) ? r.rule_notes.slice(0, 6) : []),
            r.updated_at || now
          );
        }
      });
      saveTx(validRecords);
      notifyDbMutation('metadata');
    } catch (err: any) {
      console.error('[FootballDB] Error saving league rules table:', err?.message);
    }
  }

  private mapLeagueRuleRow(r: any): LeagueRuleProfile {
    return mapLeagueRuleRow(r);
  }

  getAllLeagueRules(): LeagueRuleProfile[] {
    if (!isSqliteEnabled()) return [];
    try {
      const rows = sqliteDb
        .prepare("SELECT * FROM league_rules ORDER BY sample_size DESC, settled_predictions_count DESC, league_name ASC")
        .all() as any[];
      return rows
        .filter((r) => !isSimulationLeague(r.league_id, r.league_name))
        .map((r) => this.mapLeagueRuleRow(r));
    } catch (err: any) {
      console.error('[FootballDB] Error getting league rules:', err?.message);
      return [];
    }
  }

  getLeagueRule(leagueId?: string, leagueName?: string): LeagueRuleProfile | null {
    if (!isSqliteEnabled() || (!leagueId && !leagueName)) return null;
    if (isSimulationLeague(leagueId, leagueName)) return null;
    try {
      const candidates = Array.from(
        new Set(
          [
            leagueId,
            leagueName,
            ...(leagueId ? getLeagueAliases(leagueId) : []),
            ...(leagueName ? getLeagueAliases(leagueName) : []),
          ]
            .filter(Boolean)
            .map((v) => String(v).trim())
        )
      );
      for (const c of candidates) {
        const row = sqliteDb
          .prepare("SELECT * FROM league_rules WHERE LOWER(league_id) = LOWER(?) OR LOWER(league_name) = LOWER(?) LIMIT 1")
          .get(c, c) as any;
        if (row) {
          if (isSimulationLeague(row.league_id, row.league_name)) return null;
          return this.mapLeagueRuleRow(row);
        }
      }
    } catch (err: any) {
      console.error('[FootballDB] Error getting league rule:', err?.message);
    }
    return null;
  }

  saveModelBacktestReport(report: {
    id: string;
    scope: string;
    modelVersion: string;
    matchesEvaluated: number;
    summary: any;
    createdAt?: string;
  }): void {
    if (!isSqliteEnabled()) return;
    try {
      sqliteDb.prepare(`
        INSERT OR REPLACE INTO model_backtests (
          id, scope, model_version, matches_evaluated, summary_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        report.id,
        report.scope,
        report.modelVersion,
        Math.max(0, Math.round(report.matchesEvaluated || 0)),
        JSON.stringify(report.summary || {}),
        report.createdAt || new Date().toISOString()
      );
      notifyDbMutation('metadata');
    } catch (err: any) {
      console.warn('[FootballDB] Error saving model backtest report:', err?.message);
    }
  }

  getLatestModelBacktestReport(scope = 'WALK_FORWARD_REAL'): any | null {
    if (!isSqliteEnabled()) return null;
    try {
      const row = sqliteDb
        .prepare("SELECT * FROM model_backtests WHERE scope = ? ORDER BY created_at DESC LIMIT 1")
        .get(scope) as any;
      if (!row) return null;
      return {
        id: String(row.id),
        scope: String(row.scope),
        modelVersion: String(row.model_version),
        matchesEvaluated: Number(row.matches_evaluated || 0),
        summary: safeJsonParse(row.summary_json, null),
        createdAt: String(row.created_at),
      };
    } catch (err: any) {
      console.warn('[FootballDB] Error loading latest model backtest report:', err?.message);
      return null;
    }
  }

  getModelBacktestHistory(limit = 10): Array<{
    id: string;
    scope: string;
    modelVersion: string;
    matchesEvaluated: number;
    summary: any;
    createdAt: string;
  }> {
    if (!isSqliteEnabled()) return [];
    try {
      const rows = sqliteDb
        .prepare("SELECT * FROM model_backtests ORDER BY created_at DESC LIMIT ?")
        .all(limit) as any[];
      return rows.map((row) => ({
        id: String(row.id),
        scope: String(row.scope),
        modelVersion: String(row.model_version),
        matchesEvaluated: Number(row.matches_evaluated || 0),
        summary: safeJsonParse(row.summary_json, null),
        createdAt: String(row.created_at),
      }));
    } catch (err: any) {
      console.warn('[FootballDB] Error loading model backtest history:', err?.message);
      return [];
    }
  }

  getDiscoveredTournamentsFromDb(): Array<FlashscoreTournamentMeta & { leagueCode?: string }> {
    const collected: Array<FlashscoreTournamentMeta & { leagueCode?: string }> = [];
    if (!isSqliteEnabled()) return collected;
    const seenKeys = new Set<string>();

    // Minimal-SQLite v5: the stored daily f_1_* feeds are gone, so
    // tournament discovery no longer scans raw_feed_data. New leagues are
    // discovered from the live daily feed text during the sync itself
    // (extractTournamentMetadataFromFeed on the fetched text in
    // flashscoreScraperService) and persisted to league_registry, which
    // is source 2 below; active leagues also surface via
    // upcoming_fixtures (source 1).
    try {
      // 1. Inspect distinct leagues persisted in upcoming_fixtures
      const fixRows = sqliteDb
        .prepare("SELECT DISTINCT league, league_name, league_url FROM upcoming_fixtures WHERE league IS NOT NULL")
        .all() as Array<{ league: string; league_name: string; league_url?: string }>;

      for (const r of fixRows) {
        const leagueUrl = r.league_url ? String(r.league_url) : undefined;
        const rawName = String(r.league_name || r.league || '').trim();
        const colonIdx = rawName.indexOf(':');
        const country = colonIdx > 0 ? rawName.slice(0, colonIdx).trim() : 'International';
        const tournament = colonIdx > 0 ? rawName.slice(colonIdx + 1).trim() : rawName;
        if (isHardExcludedMatch(String(r.league || ''), rawName, country, leagueUrl)) continue;
        const key = `${leagueUrl || ''}::${country}::${tournament}`.toLowerCase();
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        collected.push({
          leagueCode: String(r.league),
          tournament: rawName,
          country,
          leagueUrl,
        });
      }
    } catch (err: any) {
      console.warn('[FootballDB] Notice scanning upcoming_fixtures for tournaments:', err?.message);
    }

    try {
      // 2. Merge any persisted league_registry entries carrying Flashscore URLs or IDs
      const regRows = sqliteDb
        .prepare("SELECT league_code, league_name, country, flashscore_url, flashscore_tournament_id, flashscore_stage_id, flashscore_template_id FROM league_registry")
        .all() as Array<{
          league_code: string;
          league_name: string;
          country?: string;
          flashscore_url?: string;
          flashscore_tournament_id?: string;
          flashscore_stage_id?: string;
          flashscore_template_id?: string;
        }>;
      for (const rr of regRows) {
        if (isHardExcludedMatch(rr.league_code, rr.league_name, rr.country, rr.flashscore_url)) continue;
        const key = `${rr.flashscore_url || ''}::${rr.country || 'International'}::${rr.league_name}`.toLowerCase();
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        collected.push({
          leagueCode: rr.league_code,
          tournament: rr.league_name,
          country: rr.country || 'International',
          leagueUrl: rr.flashscore_url || undefined,
          tournamentId: rr.flashscore_tournament_id || undefined,
          tournamentStageId: rr.flashscore_stage_id || undefined,
          tournamentTemplateId: rr.flashscore_template_id || undefined,
        });
      }
    } catch {}

    return collected;
  }

  saveBet(bet: SlipBet, updatedAtMs?: number): void {
    if (!isSqliteEnabled()) return;
    try {
      const nowMs =
        typeof updatedAtMs === 'number' && Number.isFinite(updatedAtMs)
          ? Math.floor(updatedAtMs)
          : Date.now();
      const stmt = sqliteDb.prepare(`
        INSERT OR REPLACE INTO bets (
          id, user_id, stake, total_odds, potential_win, currency, status, selections_json, placed_at, evaluated_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `);
      stmt.run(
        bet.id,
        bet.userId || null,
        bet.stake,
        bet.totalOdds,
        bet.potentialWin,
        bet.currency || 'Birr',
        bet.status || 'PENDING',
        JSON.stringify(bet.selections || []),
        bet.placedAt || new Date(nowMs).toISOString(),
        bet.evaluatedAt || null,
        nowMs
      );
      notifyDbMutation('bets');
    } catch (err: any) {
      console.error('[FootballDB] Error saving bet slip:', err?.message);
    }
  }

  getAllBets(userId?: string): SlipBet[] {
    if (!isSqliteEnabled()) return [];
    try {
      const rows = (userId
        ? sqliteDb.prepare("SELECT * FROM bets WHERE user_id = ? AND deleted_at IS NULL ORDER BY placed_at DESC").all(userId)
        : sqliteDb.prepare("SELECT * FROM bets WHERE deleted_at IS NULL ORDER BY placed_at DESC").all()) as any[];
      return rows.map((r) => ({
        id: String(r.id),
        userId: r.user_id ? String(r.user_id) : undefined,
        stake: Number(r.stake),
        totalOdds: Number(r.total_odds),
        potentialWin: Number(r.potential_win),
        currency: (r.currency || 'Birr') as 'Birr',
        status: (r.status || 'PENDING') as 'PENDING' | 'WON' | 'LOST' | 'VOID',
        selections: safeJsonParse<BetSelection[]>(r.selections_json, []),
        placedAt: String(r.placed_at),
        evaluatedAt: r.evaluated_at ? String(r.evaluated_at) : undefined,
      }));
    } catch (err: any) {
      console.error('[FootballDB] Error fetching bets:', err?.message);
      return [];
    }
  }

  deleteBet(id: string, userId?: string, deletedAtMs?: number): boolean {
    if (!isSqliteEnabled()) return false;
    try {
      const nowMs =
        typeof deletedAtMs === 'number' && Number.isFinite(deletedAtMs)
          ? Math.floor(deletedAtMs)
          : Date.now();
      const info = userId
        ? sqliteDb
            .prepare("UPDATE bets SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL")
            .run(nowMs, nowMs, id, userId)
        : sqliteDb
            .prepare("UPDATE bets SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL")
            .run(nowMs, nowMs, id);
      if (info.changes > 0) {
        notifyDbMutation('bets');
        return true;
      }
      return false;
    } catch (err: any) {
      console.error('[FootballDB] Error deleting bet:', err?.message);
      return false;
    }
  }

  evaluateBets(liveScoresOverride?: LiveScoreOverride[]): void {
    if (!isSqliteEnabled()) return;
    try {
      evaluateBetSlips(this.getAllBets(), liveScoresOverride);
    } catch (err: any) {
      console.warn('[FootballDB] Error evaluating bets:', err?.message);
    }
  }

  // ==========================================
  // Dynamic League Discovery Registry & Completeness Persistence
  // ==========================================

  updateUpcomingFixturesAlignmentAndCompletenessBatch(
    updates: Array<{
      id: string;
      flashscoreId?: string;
      leagueUrl?: string;
      completenessScore?: number;
      missingPillars?: string[];
    }>
  ): void {
    if (!isSqliteEnabled() || !updates || updates.length === 0) return;
    try {
      const sqlUpdate = `
        UPDATE upcoming_fixtures
        SET flashscore_id = COALESCE(NULLIF(?, ''), flashscore_id),
            league_url = COALESCE(NULLIF(?, ''), league_url),
            completeness_score = COALESCE(?, completeness_score),
            missing_pillars_json = COALESCE(?, missing_pillars_json),
            updated_at = ?
        WHERE id = ?
      `;

      let stmt;
      try {
        stmt = sqliteDb.prepare(sqlUpdate);
      } catch (prepErr: any) {
        if (
          String(prepErr?.message || '').includes('no column named') ||
          String(prepErr?.message || '').includes('no such column')
        ) {
          ensureUpcomingFixturesColumns(sqliteDb);
          stmt = sqliteDb.prepare(sqlUpdate);
        } else {
          throw prepErr;
        }
      }
      const tx = sqliteDb.transaction((rows: typeof updates) => {
        const now = new Date().toISOString();
        for (const u of rows) {
          if (!u?.id) continue;
          stmt.run(
            u.flashscoreId || null,
            u.leagueUrl || null,
            typeof u.completenessScore === 'number' && Number.isFinite(u.completenessScore)
              ? u.completenessScore
              : null,
            Array.isArray(u.missingPillars) ? JSON.stringify(u.missingPillars) : null,
            now,
            u.id
          );
        }
      });
      tx(updates);
    } catch (err: any) {
      console.warn('[FootballDB] Notice updating fixture alignment/completeness:', err?.message);
    }
  }

  upsertLeagueRegistryBatch(
    entries: Array<{
      leagueKey: string;
      leagueCode: string;
      leagueName: string;
      country?: string;
      flashscoreUrl?: string;
      flashscoreTournamentId?: string;
      flashscoreStageId?: string;
      flashscoreTemplateId?: string;
      source?: string;
      archiveMatchesCount?: number;
      standingsTeamsCount?: number;
      lastArchiveSyncedAt?: string;
      lastFixturesSyncedAt?: string;
      lastStandingsSyncedAt?: string;
      noStandingsUntil?: string;
    }>
  ): void {
    if (!isSqliteEnabled() || !entries || entries.length === 0) return;
    const runUpsert = () => {
      const stmt = sqliteDb.prepare(`
        INSERT INTO league_registry (
          league_key, league_code, league_name, country,
          flashscore_url, flashscore_tournament_id, flashscore_stage_id, flashscore_template_id,
          source, last_archive_synced_at, last_fixtures_synced_at, last_standings_synced_at,
          archive_matches_count, standings_teams_count, no_standings_until, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(league_key) DO UPDATE SET
          league_code = COALESCE(NULLIF(excluded.league_code, ''), league_registry.league_code),
          league_name = COALESCE(NULLIF(excluded.league_name, ''), league_registry.league_name),
          country = COALESCE(NULLIF(excluded.country, ''), league_registry.country),
          flashscore_url = COALESCE(NULLIF(excluded.flashscore_url, ''), league_registry.flashscore_url),
          flashscore_tournament_id = COALESCE(NULLIF(excluded.flashscore_tournament_id, ''), league_registry.flashscore_tournament_id),
          flashscore_stage_id = COALESCE(NULLIF(excluded.flashscore_stage_id, ''), league_registry.flashscore_stage_id),
          flashscore_template_id = COALESCE(NULLIF(excluded.flashscore_template_id, ''), league_registry.flashscore_template_id),
          source = COALESCE(excluded.source, league_registry.source),
          last_archive_synced_at = COALESCE(excluded.last_archive_synced_at, league_registry.last_archive_synced_at),
          last_fixtures_synced_at = COALESCE(excluded.last_fixtures_synced_at, league_registry.last_fixtures_synced_at),
          last_standings_synced_at = COALESCE(excluded.last_standings_synced_at, league_registry.last_standings_synced_at),
          archive_matches_count = MAX(excluded.archive_matches_count, league_registry.archive_matches_count),
          standings_teams_count = MAX(excluded.standings_teams_count, league_registry.standings_teams_count),
          no_standings_until = COALESCE(excluded.no_standings_until, league_registry.no_standings_until),
          updated_at = excluded.updated_at
      `);
      const now = new Date().toISOString();
      const tx = sqliteDb.transaction((rows: typeof entries) => {
        for (const e of rows) {
          if (!e?.leagueKey || !e.leagueCode) continue;
          if (isHardExcludedMatch(e.leagueCode, e.leagueName, e.country, e.flashscoreUrl)) continue;
          stmt.run(
            e.leagueKey.toLowerCase().trim(),
            e.leagueCode.toLowerCase().trim(),
            e.leagueName.trim(),
            e.country?.trim() || null,
            e.flashscoreUrl?.trim() || null,
            e.flashscoreTournamentId?.trim() || null,
            e.flashscoreStageId?.trim() || null,
            e.flashscoreTemplateId?.trim() || null,
            e.source || 'DISCOVERED',
            e.lastArchiveSyncedAt || null,
            e.lastFixturesSyncedAt || null,
            e.lastStandingsSyncedAt || null,
            e.archiveMatchesCount ?? 0,
            e.standingsTeamsCount ?? 0,
            e.noStandingsUntil || null,
            now
          );
        }
      });
      tx(entries);
    };

    try {
      runUpsert();
    } catch (err: any) {
      if (trySilentSqliteReindexOnMalformed(err)) {
        try {
          runUpsert();
          return;
        } catch (retryErr: any) {
          console.warn('[FootballDB] Error upserting league_registry batch:', retryErr?.message);
          return;
        }
      }
      console.warn('[FootballDB] Error upserting league_registry batch:', err?.message);
    }
  }

  getLeagueRegistryAll(): LeagueRegistryEntry[] {
    if (!isSqliteEnabled()) return [];
    try {
      const rows = sqliteDb.prepare("SELECT * FROM league_registry ORDER BY updated_at DESC").all() as any[];
      return rows.map((r) => ({
        leagueKey: String(r.league_key),
        leagueCode: String(r.league_code),
        leagueName: String(r.league_name),
        country: r.country ? String(r.country) : undefined,
        flashscoreUrl: r.flashscore_url ? String(r.flashscore_url) : undefined,
        flashscoreTournamentId: r.flashscore_tournament_id ? String(r.flashscore_tournament_id) : undefined,
        flashscoreStageId: r.flashscore_stage_id ? String(r.flashscore_stage_id) : undefined,
        flashscoreTemplateId: r.flashscore_template_id ? String(r.flashscore_template_id) : undefined,
        source: r.source ? String(r.source) : undefined,
        lastArchiveSyncedAt: r.last_archive_synced_at ? String(r.last_archive_synced_at) : undefined,
        lastFixturesSyncedAt: r.last_fixtures_synced_at ? String(r.last_fixtures_synced_at) : undefined,
        lastStandingsSyncedAt: r.last_standings_synced_at ? String(r.last_standings_synced_at) : undefined,
        archiveMatchesCount: Number(r.archive_matches_count || 0),
        standingsTeamsCount: Number(r.standings_teams_count || 0),
        noStandingsUntil: r.no_standings_until ? String(r.no_standings_until) : undefined,
        updatedAt: String(r.updated_at || ''),
      }));
    } catch {
      return [];
    }
  }

  getLeagueRegistryByCode(leagueCode: string): LeagueRegistryEntry | null {
    if (!isSqliteEnabled() || !leagueCode) return null;
    try {
      const cleanCode = leagueCode.toLowerCase().trim();
      const r = sqliteDb
        .prepare("SELECT * FROM league_registry WHERE league_code = ? ORDER BY updated_at DESC LIMIT 1")
        .get(cleanCode) as any;
      if (!r) return null;
      return {
        leagueKey: String(r.league_key),
        leagueCode: String(r.league_code),
        leagueName: String(r.league_name),
        country: r.country ? String(r.country) : undefined,
        flashscoreUrl: r.flashscore_url ? String(r.flashscore_url) : undefined,
        flashscoreTournamentId: r.flashscore_tournament_id ? String(r.flashscore_tournament_id) : undefined,
        flashscoreStageId: r.flashscore_stage_id ? String(r.flashscore_stage_id) : undefined,
        flashscoreTemplateId: r.flashscore_template_id ? String(r.flashscore_template_id) : undefined,
        source: r.source ? String(r.source) : undefined,
        lastArchiveSyncedAt: r.last_archive_synced_at ? String(r.last_archive_synced_at) : undefined,
        lastFixturesSyncedAt: r.last_fixtures_synced_at ? String(r.last_fixtures_synced_at) : undefined,
        lastStandingsSyncedAt: r.last_standings_synced_at ? String(r.last_standings_synced_at) : undefined,
        archiveMatchesCount: Number(r.archive_matches_count || 0),
        standingsTeamsCount: Number(r.standings_teams_count || 0),
        noStandingsUntil: r.no_standings_until ? String(r.no_standings_until) : undefined,
        updatedAt: String(r.updated_at || ''),
      };
    } catch {
      return null;
    }
  }

  purgeNonMelbetLeagues(
    isLeagueOnMelbet: (code?: string, leagueName?: string, country?: string, stage?: string) => boolean,
    canonicalRegistryKeys?: Set<string>
  ): { upcomingRemoved: number; registryRemoved: number } {
    if (!isSqliteEnabled()) return { upcomingRemoved: 0, registryRemoved: 0 };
    let upcomingRemoved = 0;
    let registryRemoved = 0;

    const runPurge = () => {
      const regRows = sqliteDb
        .prepare('SELECT league_key, league_code, league_name, country FROM league_registry')
        .all() as Array<{ league_key: string; league_code: string; league_name: string; country?: string }>;
      const badKeys = regRows
        .filter((r) => {
          if (canonicalRegistryKeys && canonicalRegistryKeys.size > 0) {
            return !canonicalRegistryKeys.has(String(r.league_key || '').toLowerCase().trim());
          }
          return !isLeagueOnMelbet(r.league_code, r.league_name, r.country || undefined);
        })
        .map((r) => r.league_key);

      if (badKeys.length > 0) {
        const delReg = sqliteDb.prepare('DELETE FROM league_registry WHERE league_key = ?');
        const tx = sqliteDb.transaction((keys: string[]) => {
          for (const k of keys) {
            const res = delReg.run(k);
            registryRemoved += Number(res.changes || 0);
          }
        });
        tx(badKeys);
      }

      const upRows = sqliteDb
        .prepare(
          `SELECT id, provider_id, league, league_name, stage
           FROM upcoming_fixtures
           WHERE COALESCE(UPPER(provider_id), '') != 'MELBET'
             AND id NOT LIKE 'mb_%'
             AND UPPER(COALESCE(status, 'SCHEDULED')) IN ('SCHEDULED', 'TIMED')`
        )
        .all() as Array<{ id: string; provider_id?: string; league?: string; league_name?: string; stage?: string }>;

      const badFixtureIds = upRows
        .filter((r) => !isLeagueOnMelbet(r.league, r.league_name, undefined, r.stage))
        .map((r) => r.id);

      if (badFixtureIds.length > 0) {
        const delFix = sqliteDb.prepare('DELETE FROM upcoming_fixtures WHERE id = ?');
        const txFix = sqliteDb.transaction((ids: string[]) => {
          for (const id of ids) {
            const res = delFix.run(id);
            upcomingRemoved += Number(res.changes || 0);
          }
        });
        txFix(badFixtureIds);
        // Phase 3 delta sync: record tombstones so delta clients drop them.
        recordFixtureDeletions(sqliteDb, badFixtureIds);
      }

      if (upcomingRemoved > 0 || registryRemoved > 0) {
        notifyDbMutation('all');
      }
    };

    try {
      runPurge();
    } catch (err: any) {
      if (trySilentSqliteReindexOnMalformed(err)) {
        try {
          upcomingRemoved = 0;
          registryRemoved = 0;
          runPurge();
          return { upcomingRemoved, registryRemoved };
        } catch (retryErr: any) {
          console.warn('[FootballDB] Error purging non-Melbet leagues:', retryErr?.message);
          return { upcomingRemoved, registryRemoved };
        }
      }
      console.warn('[FootballDB] Error purging non-Melbet leagues:', err?.message);
    }

    return { upcomingRemoved, registryRemoved };
  }

  getLeagueRegistryMatchCountMap(): Map<string, number> {
    const counts = new Map<string, number>();
    if (!isSqliteEnabled()) return counts;
    try {
      const rows = sqliteDb
        .prepare("SELECT LOWER(div) as div_low, COUNT(*) as cnt FROM historical_matches GROUP BY LOWER(div)")
        .all() as Array<{ div_low: string; cnt: number }>;
      for (const r of rows) {
        if (r.div_low) counts.set(r.div_low, Number(r.cnt || 0));
      }
    } catch {}
    return counts;
  }

  /**
   * FULL SYNC SPEED — M3 (2027-01-02): latest finished-match date per
   * league (LOWER(div) -> MAX(match_date), YYYY-MM-DD) from
   * historical_matches, which Stage 2's daily feeds + history backfill
   * populate before the standings lane runs. One grouped query; the
   * standings dirty-check uses it to keep a table whose league has no
   * finished match on/after the day the table was saved. A league with
   * no finished-match record at all is absent from the map (treated as
   * dirty — fetched — never skipped on missing data).
   */
  getLatestFinishedMatchDateByLeague(): Map<string, string> {
    const latest = new Map<string, string>();
    if (!isSqliteEnabled()) return latest;
    try {
      const rows = sqliteDb
        .prepare(
          "SELECT LOWER(div) as div_low, MAX(match_date) as latest FROM historical_matches WHERE match_date IS NOT NULL AND match_date != '' GROUP BY LOWER(div)"
        )
        .all() as Array<{ div_low: string; latest: string }>;
      for (const r of rows) {
        if (r.div_low && r.latest) latest.set(r.div_low, String(r.latest).slice(0, 10));
      }
    } catch {}
    return latest;
  }

  // ==========================================
  // Persistent Resumable Hydration Queue
  // ==========================================

  enqueueHydrationTasks(
    tasks: Array<{
      fixtureId: string;
      taskType: HydrationTaskType;
      targetKey: string;
      priority: number;
      payload?: any;
      forceRequeue?: boolean;
    }>
  ): number {
    if (!isSqliteEnabled() || !tasks || tasks.length === 0) return 0;
    try {
      const insertOrSkipStmt = sqliteDb.prepare(`
        INSERT INTO hydration_queue (
          id, fixture_id, task_type, target_key, priority, status,
          attempts, last_error, next_retry_at, payload_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'PENDING', 0, NULL, NULL, ?, ?, ?)
        ON CONFLICT(fixture_id, task_type, target_key) DO UPDATE SET
          priority = MAX(excluded.priority, hydration_queue.priority),
          payload_json = COALESCE(excluded.payload_json, hydration_queue.payload_json),
          status = CASE
            WHEN hydration_queue.status IN ('FAILED', 'SKIPPED') AND (hydration_queue.next_retry_at IS NULL OR hydration_queue.next_retry_at <= excluded.updated_at) THEN 'PENDING'
            ELSE hydration_queue.status
          END,
          updated_at = excluded.updated_at
      `);
      const forceStmt = sqliteDb.prepare(`
        INSERT INTO hydration_queue (
          id, fixture_id, task_type, target_key, priority, status,
          attempts, last_error, next_retry_at, payload_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'PENDING', 0, NULL, NULL, ?, ?, ?)
        ON CONFLICT(fixture_id, task_type, target_key) DO UPDATE SET
          priority = MAX(excluded.priority, hydration_queue.priority),
          payload_json = COALESCE(excluded.payload_json, hydration_queue.payload_json),
          status = 'PENDING',
          attempts = 0,
          next_retry_at = NULL,
          updated_at = excluded.updated_at
      `);

      const now = new Date().toISOString();
      let affected = 0;
      const tx = sqliteDb.transaction((items: typeof tasks) => {
        for (const t of items) {
          if (!t?.fixtureId || !t?.taskType || !t?.targetKey) continue;
          const id = `${t.taskType}:${t.fixtureId}:${t.targetKey}`.slice(0, 180);
          const payloadStr = t.payload !== undefined ? JSON.stringify(t.payload) : null;
          const stmt = t.forceRequeue ? forceStmt : insertOrSkipStmt;
          const res = stmt.run(id, t.fixtureId, t.taskType, t.targetKey, t.priority, payloadStr, now, now);
          if (res.changes > 0) affected++;
        }
      });
      tx(tasks);
      return affected;
    } catch (err: any) {
      console.warn('[FootballDB] Error enqueuing hydration tasks:', err?.message);
      return 0;
    }
  }

  /**
   * Fix 6 (coverage 745/1495) — which of the given fixture ids still have
   * PENDING hydration tasks (ODDS/H2H/SHOTS/...). A prediction must not be
   * deleted while its data is still queued: the fixture failed the gate
   * because the data hasn't arrived yet, not because it doesn't exist.
   * Matches both the raw id and the clean id (tasks are stored under
   * either). Returns the set of ids (as passed in) that have pending work.
   */
  getFixturesWithPendingHydration(fixtureIds: string[]): Set<string> {
    const found = new Set<string>();
    if (!isSqliteEnabled() || !fixtureIds || fixtureIds.length === 0) return found;
    try {
      const wanted = new Set<string>();
      for (const id of fixtureIds) {
        if (!id) continue;
        wanted.add(id);
        const clean = cleanFixtureId(id);
        if (clean) wanted.add(clean);
      }
      if (wanted.size === 0) return found;
      const placeholders = Array.from(wanted, () => '?').join(', ');
      const rows = sqliteDb
        .prepare(
          `SELECT DISTINCT fixture_id FROM hydration_queue WHERE status = 'PENDING' AND fixture_id IN (${placeholders})`
        )
        .all(...Array.from(wanted)) as any[];
      const pending = new Set(rows.map((r) => String(r.fixture_id)));
      for (const id of fixtureIds) {
        if (!id) continue;
        if (pending.has(id) || (cleanFixtureId(id) && pending.has(cleanFixtureId(id)))) {
          found.add(id);
        }
      }
      return found;
    } catch (err: any) {
      console.warn('[FootballDB] Error checking pending hydration tasks:', err?.message);
      return found;
    }
  }

  claimNextHydrationTasks(limit = 8, allowedTypes?: HydrationTaskType[]): HydrationTask[] {
    if (!isSqliteEnabled() || limit <= 0) return [];
    try {
      const nowIso = new Date().toISOString();
      const staleIso = new Date(Date.now() - 3 * 60_000).toISOString();

      // Recover stale IN_PROGRESS tasks after crash or server restart
      sqliteDb
        .prepare("UPDATE hydration_queue SET status = 'PENDING', updated_at = ? WHERE status = 'IN_PROGRESS' AND updated_at < ?")
        .run(nowIso, staleIso);

      let typeClause = '';
      const params: any[] = [nowIso];
      if (allowedTypes && allowedTypes.length > 0) {
        typeClause = ` AND task_type IN (${allowedTypes.map(() => '?').join(', ')})`;
        params.push(...allowedTypes);
      }
      params.push(limit);

      const rows = sqliteDb
        .prepare(
          `SELECT * FROM hydration_queue
           WHERE status = 'PENDING'
             AND (next_retry_at IS NULL OR next_retry_at <= ?)
             ${typeClause}
           ORDER BY priority DESC, created_at ASC
           LIMIT ?`
        )
        .all(...params) as any[];

      if (rows.length === 0) return [];

      const markStmt = sqliteDb.prepare(
        "UPDATE hydration_queue SET status = 'IN_PROGRESS', attempts = attempts + 1, updated_at = ? WHERE id = ?"
      );
      const claimTx = sqliteDb.transaction((claimed: any[]) => {
        for (const r of claimed) {
          markStmt.run(nowIso, r.id);
        }
      });
      claimTx(rows);

      return rows.map((r) => ({
        id: String(r.id),
        fixtureId: String(r.fixture_id),
        taskType: r.task_type as HydrationTaskType,
        targetKey: String(r.target_key),
        priority: Number(r.priority || 0),
        status: 'IN_PROGRESS',
        attempts: Number(r.attempts || 0) + 1,
        lastError: r.last_error ? String(r.last_error) : undefined,
        nextRetryAt: r.next_retry_at ? String(r.next_retry_at) : undefined,
        payloadJson: r.payload_json ? String(r.payload_json) : undefined,
        createdAt: String(r.created_at),
        updatedAt: nowIso,
      }));
    } catch (err: any) {
      console.warn('[FootballDB] Error claiming hydration tasks:', err?.message);
      return [];
    }
  }

  completeHydrationTask(
    taskId: string,
    status: HydrationTaskStatus,
    lastError?: string,
    retryDelayMs?: number
  ): void {
    if (!isSqliteEnabled() || !taskId) return;
    try {
      const nowIso = new Date().toISOString();
      const nextRetryAt =
        retryDelayMs && retryDelayMs > 0 ? new Date(Date.now() + retryDelayMs).toISOString() : null;
      sqliteDb
        .prepare(
          `UPDATE hydration_queue
           SET status = ?, last_error = ?, next_retry_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(status, lastError || null, nextRetryAt, nowIso, taskId);
    } catch {}
  }

  clearCompletedHydrationTasks(olderThanHours = 24): number {
    if (!isSqliteEnabled()) return 0;
    try {
      const cutoff = new Date(Date.now() - olderThanHours * 3600_000).toISOString();
      const res = sqliteDb
        .prepare("DELETE FROM hydration_queue WHERE status IN ('COMPLETED', 'SKIPPED') AND updated_at < ?")
        .run(cutoff);
      return Number(res.changes || 0);
    } catch {
      return 0;
    }
  }

  getHydrationQueueStats(): {
    pending: number;
    inProgress: number;
    completed: number;
    failed: number;
    skipped: number;
    total: number;
    byTypePending: Record<string, number>;
  } {
    const empty = {
      pending: 0,
      inProgress: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      total: 0,
      byTypePending: {} as Record<string, number>,
    };
    if (!isSqliteEnabled()) return empty;
    try {
      const statusRows = sqliteDb
        .prepare("SELECT status, COUNT(*) as cnt FROM hydration_queue GROUP BY status")
        .all() as Array<{ status: string; cnt: number }>;
      for (const r of statusRows) {
        const cnt = Number(r.cnt || 0);
        empty.total += cnt;
        if (r.status === 'PENDING') empty.pending = cnt;
        else if (r.status === 'IN_PROGRESS') empty.inProgress = cnt;
        else if (r.status === 'COMPLETED') empty.completed = cnt;
        else if (r.status === 'FAILED') empty.failed = cnt;
        else if (r.status === 'SKIPPED') empty.skipped = cnt;
      }
      const typeRows = sqliteDb
        .prepare("SELECT task_type, COUNT(*) as cnt FROM hydration_queue WHERE status IN ('PENDING', 'IN_PROGRESS') GROUP BY task_type")
        .all() as Array<{ task_type: string; cnt: number }>;
      for (const r of typeRows) {
        empty.byTypePending[String(r.task_type)] = Number(r.cnt || 0);
      }
      return empty;
    } catch {
      return empty;
    }
  }

  // ==========================================
  // Persistent Background Sync Job State
  // ==========================================

  upsertSyncJob(job: {
    id: string;
    jobType?: 'FULL' | 'PREDICTIONS';
    status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
    progress: number;
    currentStep: string;
    stepIndex: number;
    totalSteps: number;
    matchesCount: number;
    skippedCount?: number;
    upcomingCount: number;
    predictionsCount: number;
    historicalPredictionsCount: number;
    livePredictionsCount: number;
    message?: string;
    error?: string;
    options?: Record<string, any>;
    stats?: any;
    steps?: any[];
    startTime: number;
    lastUpdatedAt: number;
    endTime?: number;
    timedOut?: boolean;
  }): void {
    if (!isSqliteEnabled() || !job?.id) return;
    try {
      const optionsJson = job.options !== undefined ? JSON.stringify(job.options) : null;
      const statsJson = job.stats !== undefined ? JSON.stringify(job.stats) : null;
      const stepsJson = job.steps !== undefined ? JSON.stringify(job.steps) : null;
      sqliteDb
        .prepare(
          `INSERT INTO sync_jobs (
            id, job_type, status, progress, current_step, step_index, total_steps,
            matches_count, skipped_count, upcoming_count, predictions_count,
            historical_predictions_count, live_predictions_count,
            message, error, options_json, stats_json, steps_json, start_time, last_updated_at, end_time, timed_out
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            job_type = excluded.job_type,
            status = excluded.status,
            progress = excluded.progress,
            current_step = excluded.current_step,
            step_index = excluded.step_index,
            total_steps = excluded.total_steps,
            matches_count = excluded.matches_count,
            skipped_count = excluded.skipped_count,
            upcoming_count = excluded.upcoming_count,
            predictions_count = excluded.predictions_count,
            historical_predictions_count = excluded.historical_predictions_count,
            live_predictions_count = excluded.live_predictions_count,
            message = excluded.message,
            error = excluded.error,
            options_json = COALESCE(excluded.options_json, sync_jobs.options_json),
            stats_json = COALESCE(excluded.stats_json, sync_jobs.stats_json),
            steps_json = COALESCE(excluded.steps_json, sync_jobs.steps_json),
            last_updated_at = excluded.last_updated_at,
            end_time = excluded.end_time,
            timed_out = excluded.timed_out`
        )
        .run(
          job.id,
          job.jobType || 'FULL',
          job.status,
          Number(job.progress || 0),
          String(job.currentStep || ''),
          Number(job.stepIndex || 1),
          Number(job.totalSteps || 1),
          Number(job.matchesCount || 0),
          Number(job.skippedCount || 0),
          Number(job.upcomingCount || 0),
          Number(job.predictionsCount || 0),
          Number(job.historicalPredictionsCount || 0),
          Number(job.livePredictionsCount || 0),
          job.message || null,
          job.error || null,
          optionsJson,
          statsJson,
          stepsJson,
          Number(job.startTime || Date.now()),
          Number(job.lastUpdatedAt || Date.now()),
          job.endTime !== undefined ? Number(job.endTime) : null,
          job.timedOut ? 1 : 0
        );
    } catch (err: any) {
      console.warn('[FootballDB] Error persisting sync_job state:', err?.message);
    }
  }

  private mapSyncJobRow(r: any) {
    return mapSyncJobRow(r);
  }

  getSyncJobById(jobId: string) {
    if (!isSqliteEnabled() || !jobId) return null;
    try {
      const row = sqliteDb.prepare('SELECT * FROM sync_jobs WHERE id = ? LIMIT 1').get(jobId) as any;
      return row ? this.mapSyncJobRow(row) : null;
    } catch {
      return null;
    }
  }

  getLatestActiveSyncJob() {
    if (!isSqliteEnabled()) return null;
    try {
      const row = sqliteDb
        .prepare("SELECT * FROM sync_jobs WHERE status IN ('RUNNING', 'PENDING') ORDER BY last_updated_at DESC LIMIT 1")
        .get() as any;
      return row ? this.mapSyncJobRow(row) : null;
    } catch {
      return null;
    }
  }

  getInterruptedSyncJobs() {
    if (!isSqliteEnabled()) return [];
    try {
      const rows = sqliteDb
        .prepare("SELECT * FROM sync_jobs WHERE status IN ('RUNNING', 'PENDING') ORDER BY last_updated_at DESC")
        .all() as any[];
      return rows.map((r) => this.mapSyncJobRow(r));
    } catch {
      return [];
    }
  }

  pruneOldSyncJobs(olderThanMs = 24 * 60 * 60 * 1000): number {
    if (!isSqliteEnabled()) return 0;
    try {
      const cutoff = Date.now() - olderThanMs;
      const res = sqliteDb
        .prepare("DELETE FROM sync_jobs WHERE status IN ('COMPLETED', 'FAILED', 'CANCELLED') AND last_updated_at < ?")
        .run(cutoff);
      return Number(res.changes || 0);
    } catch {
      return 0;
    }
  }

  clearSyncJobs(): void {
    if (!isSqliteEnabled()) return;
    try {
      sqliteDb.prepare('DELETE FROM sync_jobs').run();
    } catch {}
  }

  // --- Checkpointed sync chunks (2026-12-31, research recommendation #2)
  // One row per chunk of a sync job's lane; see the sync_chunks table
  // comment in sqliteClient.ts. All methods are no-ops / empty when
  // SQLite is off, and swallow errors like the sync_jobs methods above
  // (a checkpoint failure must never fail the sync itself).

  /** Insert the lane's chunk plan; existing rows (a resumed job) are kept. */
  upsertSyncChunkPlan(
    jobId: string,
    lane: string,
    chunks: Array<{ chunkKey: string; priority: number; itemIds: string[] }>
  ): void {
    if (!isSqliteEnabled() || !jobId || !chunks || chunks.length === 0) return;
    try {
      const now = Date.now();
      const insert = sqliteDb.prepare(
        `INSERT OR IGNORE INTO sync_chunks
          (job_id, lane, chunk_key, status, priority, attempts, item_count, item_ids_json, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', ?, 0, ?, ?, ?, ?)`
      );
      const tx = sqliteDb.transaction(() => {
        for (const c of chunks) {
          insert.run(jobId, lane, c.chunkKey, c.priority, c.itemIds.length, JSON.stringify(c.itemIds), now, now);
        }
      });
      tx();
    } catch (err: any) {
      console.warn('[FootballDB] Error persisting sync chunk plan:', err?.message);
    }
  }

  getSyncChunks(jobId: string, lane?: string): Array<{
    jobId: string;
    lane: string;
    chunkKey: string;
    status: string;
    priority: number;
    attempts: number;
    itemCount: number;
    itemIds: string[];
    resultJson: string | null;
    error: string | null;
    nextRunAt: number | null;
    heartbeatAt: number | null;
    createdAt: number;
    updatedAt: number;
  }> {
    if (!isSqliteEnabled() || !jobId) return [];
    try {
      const rows = (
        lane
          ? sqliteDb
              .prepare('SELECT * FROM sync_chunks WHERE job_id = ? AND lane = ? ORDER BY priority ASC, chunk_key ASC')
              .all(jobId, lane)
          : sqliteDb
              .prepare('SELECT * FROM sync_chunks WHERE job_id = ? ORDER BY lane ASC, priority ASC, chunk_key ASC')
              .all(jobId)
      ) as any[];
      return rows.map((r) => ({
        jobId: r.job_id,
        lane: r.lane,
        chunkKey: r.chunk_key,
        status: r.status,
        priority: Number(r.priority || 0),
        attempts: Number(r.attempts || 0),
        itemCount: Number(r.item_count || 0),
        itemIds: (() => {
          try {
            const parsed = JSON.parse(r.item_ids_json || '[]');
            return Array.isArray(parsed) ? parsed.map(String) : [];
          } catch {
            return [];
          }
        })(),
        resultJson: r.result_json ?? null,
        error: r.error ?? null,
        nextRunAt: r.next_run_at != null ? Number(r.next_run_at) : null,
        heartbeatAt: r.heartbeat_at != null ? Number(r.heartbeat_at) : null,
        createdAt: Number(r.created_at || 0),
        updatedAt: Number(r.updated_at || 0),
      }));
    } catch {
      return [];
    }
  }

  getSyncChunkSummary(jobId: string, lane: string): Record<string, number> {
    const summary: Record<string, number> = { pending: 0, running: 0, done: 0, failed: 0, dead: 0, total: 0 };
    for (const c of this.getSyncChunks(jobId, lane)) {
      summary.total++;
      if (c.status in summary) summary[c.status]++;
    }
    return summary;
  }

  /**
   * Next chunk this job may work on, in priority order: pending first,
   * then failed whose backoff has elapsed, then running whose heartbeat
   * is stale (crashed mid-chunk — reclaimable). Cursor-based by
   * (priority, chunk_key); never OFFSET.
   */
  getNextClaimableSyncChunk(
    jobId: string,
    lane: string,
    now: number,
    staleClaimMs: number
  ): { chunkKey: string; priority: number; attempts: number; itemIds: string[] } | null {
    if (!isSqliteEnabled() || !jobId) return null;
    try {
      const row = sqliteDb
        .prepare(
          `SELECT chunk_key, priority, attempts, item_ids_json FROM sync_chunks
            WHERE job_id = ? AND lane = ? AND (
              status = 'pending'
              OR (status = 'failed' AND (next_run_at IS NULL OR next_run_at <= ?))
              OR (status = 'running' AND (heartbeat_at IS NULL OR heartbeat_at < ?))
            )
            ORDER BY priority ASC, chunk_key ASC LIMIT 1`
        )
        .get(jobId, lane, now, now - staleClaimMs) as any;
      if (!row) return null;
      let itemIds: string[] = [];
      try {
        const parsed = JSON.parse(row.item_ids_json || '[]');
        if (Array.isArray(parsed)) itemIds = parsed.map(String);
      } catch {}
      return { chunkKey: row.chunk_key, priority: Number(row.priority || 0), attempts: Number(row.attempts || 0), itemIds };
    } catch {
      return null;
    }
  }

  /** Atomically claim a chunk for work (increments attempts, stamps the heartbeat). */
  claimSyncChunk(jobId: string, lane: string, chunkKey: string, now: number, staleClaimMs: number): boolean {
    if (!isSqliteEnabled() || !jobId) return false;
    try {
      const res = sqliteDb
        .prepare(
          `UPDATE sync_chunks SET status = 'running', heartbeat_at = ?, updated_at = ?, attempts = attempts + 1
            WHERE job_id = ? AND lane = ? AND chunk_key = ? AND (
              status = 'pending'
              OR (status = 'failed' AND (next_run_at IS NULL OR next_run_at <= ?))
              OR (status = 'running' AND (heartbeat_at IS NULL OR heartbeat_at < ?))
            )`
        )
        .run(now, now, jobId, lane, chunkKey, now, now - staleClaimMs);
      return Number(res.changes || 0) > 0;
    } catch {
      return false;
    }
  }

  heartbeatSyncChunk(jobId: string, lane: string, chunkKey: string, now: number): void {
    if (!isSqliteEnabled() || !jobId) return;
    try {
      sqliteDb
        .prepare("UPDATE sync_chunks SET heartbeat_at = ?, updated_at = ? WHERE job_id = ? AND lane = ? AND chunk_key = ? AND status = 'running'")
        .run(now, now, jobId, lane, chunkKey);
    } catch {}
  }

  completeSyncChunk(jobId: string, lane: string, chunkKey: string, resultJson: string | null, now: number): void {
    if (!isSqliteEnabled() || !jobId) return;
    try {
      sqliteDb
        .prepare("UPDATE sync_chunks SET status = 'done', result_json = ?, error = NULL, next_run_at = NULL, heartbeat_at = ?, updated_at = ? WHERE job_id = ? AND lane = ? AND chunk_key = ?")
        .run(resultJson, now, now, jobId, lane, chunkKey);
    } catch (err: any) {
      console.warn('[FootballDB] Error completing sync chunk:', err?.message);
    }
  }

  /**
   * Record a chunk failure. attempts was already incremented at claim
   * time; at maxAttempts the chunk goes dead (retried by the NEXT job's
   * fresh plan, never silently dropped), otherwise failed with a
   * backoff before it may be claimed again.
   */
  failSyncChunk(
    jobId: string,
    lane: string,
    chunkKey: string,
    error: string,
    now: number,
    maxAttempts: number,
    backoffMs: number
  ): void {
    if (!isSqliteEnabled() || !jobId) return;
    try {
      sqliteDb
        .prepare(
          `UPDATE sync_chunks SET
             status = CASE WHEN attempts >= ? THEN 'dead' ELSE 'failed' END,
             next_run_at = CASE WHEN attempts >= ? THEN NULL ELSE ? END,
             error = ?, updated_at = ?
           WHERE job_id = ? AND lane = ? AND chunk_key = ?`
        )
        .run(maxAttempts, maxAttempts, now + backoffMs, String(error || 'chunk failed').slice(0, 500), now, jobId, lane, chunkKey);
    } catch (err: any) {
      console.warn('[FootballDB] Error failing sync chunk:', err?.message);
    }
  }

  pruneOldSyncChunks(olderThanMs = 24 * 60 * 60 * 1000): number {
    if (!isSqliteEnabled()) return 0;
    try {
      const cutoff = Date.now() - olderThanMs;
      const res = sqliteDb.prepare('DELETE FROM sync_chunks WHERE created_at < ?').run(cutoff);
      return Number(res.changes || 0);
    } catch {
      return 0;
    }
  }

  /** A done chunk whose item-ids drifted from the current plan goes back to pending so it is re-run. */
  resetSyncChunk(jobId: string, lane: string, chunkKey: string, now: number): void {
    if (!isSqliteEnabled() || !jobId) return;
    try {
      sqliteDb
        .prepare(
          "UPDATE sync_chunks SET status = 'pending', attempts = 0, error = NULL, next_run_at = NULL, result_json = NULL, updated_at = ? WHERE job_id = ? AND lane = ? AND chunk_key = ?"
        )
        .run(now, jobId, lane, chunkKey);
    } catch {}
  }

  clearSyncChunks(): void {
    if (!isSqliteEnabled()) return;
    try {
      sqliteDb.prepare('DELETE FROM sync_chunks').run();
    } catch {}
  }
}

export const db = new FootballDB();
