import { HistoricalMatch, Fixture, EngineSettings, HeadToHeadMeasurement, TeamFormMatch, ScrapedMarketOdds, LeagueStandingTable, LeagueVolatilityRecord, LeagueRuleProfile, LeagueRuleTier, DEFAULT_ENGINE_SETTINGS, cleanFixtureId, SlipBet, BetSelection, LeagueRegistryEntry, HydrationTask, HydrationTaskType, HydrationTaskStatus } from './types.js';
import { getCurrentSeason, getFixtureKickoffMs, getUtcDateStr, normalizeDateStr, resolveDateFilter } from './dateUtils.js';
import { loggerService } from '../services/loggerService.js';
import { sortFixturesByPopularityInPlace } from './leaguePriority.js';
import {
  CompetitionContext,
  extractTournamentMetadataFromFeed,
  FlashscoreTournamentMeta,
  getTeamJoinKey,
  resolveFixtureAlignment,
  resolveTeamCohort,
  teamMatchScore,
  foldLatinAccents,
  isPopulatedH2HMeasurement,
  alignH2HMeasurementToFixture,
} from './feedParser.js';
import { isExcludedLeague, isSimulationLeague, getLeagueAliases, resolveDisplayCompetitionName } from './leagueMapper.js';
import {
  sqliteDb,
  initSqliteSchema,
  ensureUpcomingFixturesColumns,
  isSqliteEnabled,
  compressString,
  decompressBuffer,
  getSqliteDbStats,
  checkpointSqliteWal,
  notifyDbMutation,
  registerSqliteCloseHook,
} from './sqliteClient.js';
import { CalibrationProfile, setActiveCalibrationProfile } from './calibration.js';

export type DbClearOrigin = 'fullsync' | 'update_predictions';

function safeJsonParse<T>(raw: any, fallback: T): T {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseMelbetOdds(raw: any): ScrapedMarketOdds | undefined {
  const parsed = typeof raw === 'string' ? safeJsonParse<ScrapedMarketOdds | null>(raw, null) : raw;
  if (parsed && parsed.provider === 'MELBET') {
    if (parsed.marketOddsByKey && typeof parsed.marketOddsByKey === 'object') {
      const cleaned: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed.marketOddsByKey)) {
        const up = String(k || '').trim().toUpperCase();
        if (
          up === 'GOALS_ODD' ||
          up === 'GOALS_EVEN' ||
          up === 'ODD_EVEN' ||
          /(?:^|_)05(?:_|$)/.test(up)
        ) {
          continue;
        }
        if (typeof v === 'number' && Number.isFinite(v)) {
          cleaned[k] = v;
        }
      }
      parsed.marketOddsByKey = cleaned as ScrapedMarketOdds['marketOddsByKey'];
    }
    return parsed;
  }
  return undefined;
}

function mapHistoricalMatchRow(r: any): HistoricalMatch {
  const divStr = String(r.div || '');
  return {
    id: String(r.id),
    div: divStr,
    leagueName: resolveDisplayCompetitionName(divStr),
    season: String(r.season),
    matchDate: String(r.match_date),
    homeTeam: String(r.home_team),
    awayTeam: String(r.away_team),
    fthg: Number(r.fthg),
    ftag: Number(r.ftag),
    ftr: (r.ftr as 'H' | 'D' | 'A') || 'D',
    hthg: r.hthg !== null && r.hthg !== undefined ? Number(r.hthg) : undefined,
    htag: r.htag !== null && r.htag !== undefined ? Number(r.htag) : undefined,
    hs: r.hs !== null && r.hs !== undefined ? Number(r.hs) : undefined,
    asShots: r.as_shots !== null && r.as_shots !== undefined ? Number(r.as_shots) : undefined,
    hst: r.hst !== null && r.hst !== undefined ? Number(r.hst) : undefined,
    ast: r.ast !== null && r.ast !== undefined ? Number(r.ast) : undefined,
  };
}

const GENERIC_TEAM_TOKENS = new Set([
  'fc', 'cf', 'sc', 'ac', 'fk', 'sk', 'sv', 'vfb', 'afc', 'cfc',
  'united', 'utd', 'city', 'town', 'rovers', 'athletic', 'real', 'club',
  'sporting', 'deportivo', 'atletico', 'women', 'woman', 'youth', 'reserves',
  'saint', 'inter', 'dynamo', 'olympic', 'olympique', 'national',
]);

function extractTeamQueryTokens(teamName?: string): string[] {
  if (!teamName) return [];
  const folded = foldLatinAccents(teamName)
    .toLowerCase()
    .replace(/\(\s*(?:w|f|fem|femenino|femenina|frauen|vrouwen|ladies|women|u\d{2}|b|c|ii|iii|iv|2|3|res|reserves|youth|juv|juvenil|jong)\s*\)/gi, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!folded) return [];
  const allTokens = folded.split(' ').filter((t) => t.length >= 3);
  const distinctive = allTokens.filter((t) => t.length >= 4 && !GENERIC_TEAM_TOKENS.has(t));
  const selected = distinctive.length > 0 ? distinctive : allTokens;
  return Array.from(new Set(selected)).sort((a, b) => b.length - a.length).slice(0, 3);
}

function mapScrapedMatchRow(row: any, includeJsonBlobs = true): any {
  return {
    matchId: row.match_id,
    stage: row.stage,
    status: row.status,
    date: row.match_date,
    country: row.country,
    leagueName: row.league_name,
    home: { name: row.home_name, image: row.home_image },
    away: { name: row.away_name, image: row.away_image },
    result: {
      home: row.home_score,
      away: row.away_score,
      regulationTime: row.regulation_time,
      penalties: row.penalties,
    },
    information: includeJsonBlobs && row.information_json ? safeJsonParse(row.information_json, []) : [],
    statistics: includeJsonBlobs && row.statistics_json ? safeJsonParse(row.statistics_json, []) : [],
    scraped_at: row.scraped_at,
  };
}

export class FootballDB {
  private isInitialized = false;
  private fallbackSettings: EngineSettings = { ...DEFAULT_ENGINE_SETTINGS };
  private unregisterCloseHook: (() => void) | null = null;

  async init(): Promise<void> {
    if (!isSqliteEnabled()) {
      this.isInitialized = false;
      return;
    }
    if (!this.unregisterCloseHook) {
      this.unregisterCloseHook = registerSqliteCloseHook(() => {
        this.isInitialized = false;
        this.fallbackSettings = { ...DEFAULT_ENGINE_SETTINGS };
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
          this.fallbackSettings = JSON.parse(settingsRow.value);
        } catch {}
      }

      const calProfile = this.getCalibrationProfile();
      if (calProfile) {
        setActiveCalibrationProfile(calProfile);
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
        sqliteDb.exec('DELETE FROM historical_matches;');
        sqliteDb.exec('DELETE FROM upcoming_fixtures;');
        sqliteDb.exec('DELETE FROM flashscore_scraped_matches;');
        sqliteDb.exec('DELETE FROM predictions;');
        sqliteDb.exec('DELETE FROM prediction_measurements_cache;');
        sqliteDb.exec('DELETE FROM match_odds_cache;');
        sqliteDb.exec('DELETE FROM league_standings;');
        sqliteDb.exec('DELETE FROM league_performance_rankings;');
        sqliteDb.exec('DELETE FROM melbet_value_edge_recommendations;');
        sqliteDb.exec('DELETE FROM hydration_queue;');
        sqliteDb.prepare('DELETE FROM app_settings WHERE key = ?').run('imported_league_evaluation_outcomes');
        if (clearRaw) {
          sqliteDb.exec('DELETE FROM raw_feed_data;');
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
        message: `Database tables ${clearRaw ? 'and compressed raw feeds ' : ''}cleared from SQLite (origin: ${origin})`,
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

  saveUpcomingFixturesSync(fixtures: Fixture[]): void {
    if (!isSqliteEnabled() || fixtures.length === 0) return;
    const seen = new Set<string>();
    const unique = fixtures.filter((f) => {
      if (!f.id || seen.has(f.id)) return false;
      if (isExcludedLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) return false;
      seen.add(f.id);
      return true;
    });

    if (unique.length === 0) return;

    try {
      const sqlInsert = `
        INSERT INTO upcoming_fixtures (
          id, provider_id, league, league_name, match_date, kick_off_time, timestamp,
          home_team, away_team, home_badge, away_badge, stage,
          rest_days_home, rest_days_away,
          status, score_json,
          prediction_json, markets_json, best_value_market_json,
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
          best_value_market_json = COALESCE(excluded.best_value_market_json, upcoming_fixtures.best_value_market_json),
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
      const needsPredRecovery = unique.some((f) => !f.prediction);
      const predById = new Map<string, StoredPredAttachment>();
      const predByTeamDate = new Map<string, StoredPredAttachment>();
      const predByDateBucket = new Map<string, StoredPredAttachment[]>();
      const normTeamForJoin = (name?: string, comp?: CompetitionContext | string | null) =>
        getTeamJoinKey(name, comp);

      if (needsPredRecovery) {
        try {
          const predRows = sqliteDb
            .prepare(
              `SELECT fixture_id, match_date, home_team, away_team, full_fixture_json,
                      home_xg, away_xg, home_win_prob, draw_prob, away_win_prob,
                      over15_prob, over25_prob, over35_prob, btts_prob,
                      tip_key, tip_name, tip_prob
               FROM predictions
               WHERE (match_state IS NULL OR LOWER(match_state) != 'completed')
                 AND UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('FINISHED', 'FT', 'AET', 'AP', 'CANCELLED', 'CANCELED', 'POSTPONED', 'ABANDONED', 'SUSPENDED')`
            )
            .all() as any[];

          for (const pr of predRows) {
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
            const fid = String(pr.fixture_id || '').trim();
            if (fid) {
              predById.set(fid, entry);
              const cid = cleanFixtureId(fid);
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
    } catch (err: any) {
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
            best_value_market_json = NULL,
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
      const clearTx = sqliteDb.transaction(() => {
        sqliteDb.exec(`
          UPDATE upcoming_fixtures
          SET prediction_json = NULL,
              markets_json = NULL,
              best_value_market_json = NULL,
              home_stats_json = NULL,
              away_stats_json = NULL,
              measurements_json = NULL
        `);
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

  updateUpcomingFixturesInformationBatch(
    updates: Array<{ id: string; information: Array<{ category: string; value: string }> }>
  ): number {
    if (!isSqliteEnabled() || !updates || updates.length === 0) return 0;
    try {
      const stmt = sqliteDb.prepare(`
        UPDATE upcoming_fixtures
        SET information_json = ?, updated_at = ?
        WHERE id IN (?, ?, ?)
      `);
      const now = new Date().toISOString();
      let updated = 0;
      const tx = sqliteDb.transaction((items: typeof updates) => {
        for (const item of items) {
          if (!item.id || !Array.isArray(item.information) || item.information.length === 0) continue;
          const cleanId = cleanFixtureId(item.id);
          const res = stmt.run(JSON.stringify(item.information), now, item.id, `fs_${cleanId}`, `mb_${cleanId}`);
          if (res.changes > 0) updated++;
        }
      });
      tx(updates);
      if (updated > 0) {
        notifyDbMutation('metadata');
      }
      return updated;
    } catch (err: any) {
      console.warn('[FootballDB] Notice updating upcoming fixtures information:', err?.message);
      return 0;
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
      const row = sqliteDb.prepare("SELECT COUNT(*) as count FROM upcoming_fixtures WHERE status != 'FINISHED'").get() as any;
      return row ? Number(row.count) : 0;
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
      const res = sqliteDb
        .prepare(
          `DELETE FROM upcoming_fixtures
           WHERE id NOT LIKE 'mb_%'
             AND COALESCE(UPPER(provider_id), '') != 'MELBET'
             AND UPPER(COALESCE(status, 'SCHEDULED')) IN ('SCHEDULED', 'TIMED')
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

        const rawRows = sqliteDb.prepare('SELECT feed_path, compressed_data FROM raw_feed_data').all() as any[];
        const delRaw = sqliteDb.prepare('DELETE FROM raw_feed_data WHERE feed_path = ?');
        for (const r of rawRows) {
          if (r.compressed_data) {
            const text = decompressBuffer(r.compressed_data);
            if (/[\u0400-\u04FF]/.test(text)) {
              delRaw.run(r.feed_path);
              removed++;
            }
          }
        }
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
        details: { stack: err?.stack },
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
        for (const r of upRows) {
          if (isSimulationLeague(r.league, r.league_name, undefined, r.league_url, r.stage, r.home_team, r.away_team)) {
            delUp.run(r.id);
            removed++;
          }
        }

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
          .prepare('SELECT league_code, league_name, country, league_url FROM league_standings')
          .all() as any[];
        const delStanding = sqliteDb.prepare('DELETE FROM league_standings WHERE league_code = ?');
        for (const r of standingRows) {
          if (isSimulationLeague(r.league_code, r.league_name, r.country, r.league_url)) {
            delStanding.run(r.league_code);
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
            const mlo = safeJsonParse(row.best_value_market_json, undefined);
            const odds = parseMelbetOdds(row.market_odds_json);
            if (!pred.measurements && meas) pred.measurements = meas;
            if (!pred.mostLikelyOutcome && mlo) pred.mostLikelyOutcome = mlo;
            if (!pred.marketOdds && odds) pred.marketOdds = odds;
            return pred;
          })(),
          markets: safeJsonParse(row.markets_json, undefined),
          mostLikelyOutcome: safeJsonParse(row.best_value_market_json, undefined),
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

      if (typeof filterOrLeague === 'object' && filterOrLeague !== null) {
        leagueFilter = filterOrLeague.league;
        dateFilter = filterOrLeague.dateFilter;
        dateParam = filterOrLeague.date;
        if (filterOrLeague.limit && filterOrLeague.limit > 0) rowLimit = filterOrLeague.limit;
        skipSort = Boolean(filterOrLeague.skipSort);
        skipPredictionBlobs = Boolean(filterOrLeague.skipPredictionBlobs);
        listProjection = Boolean(filterOrLeague.listProjection);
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
           h2h_matches_json, information_json, statistics_json, market_odds_json`
        : listProjection
        ? `id, provider_id, league, league_name, league_url, flashscore_id, completeness_score, missing_pillars_json,
           match_date, kick_off_time, timestamp,
           home_team, away_team, home_badge, away_badge, stage, status,
           score_json, prediction_json, markets_json, best_value_market_json, market_odds_json`
        : '*';

      let query = `SELECT ${selectCols} FROM upcoming_fixtures WHERE UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('FINISHED', 'FT', 'AET', 'AP', 'CANCELLED', 'CANCELED', 'POSTPONED', 'ABANDONED', 'SUSPENDED')`;
      const params: any[] = [];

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

      const rows = sqliteDb.prepare(query).all(...params) as any[];
      const fixtures: Fixture[] = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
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
        const hydratedMlo = skipPredictionBlobs ? undefined : (row.best_value_market_json ? safeJsonParse(row.best_value_market_json, undefined) : undefined);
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
          h2hMatches: listProjection ? undefined : (row.h2h_matches_json ? safeJsonParse(row.h2h_matches_json, undefined) : undefined),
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
      const rows = (
        hasLimit
          ? sqliteDb.prepare("SELECT * FROM historical_matches ORDER BY match_date DESC LIMIT ?").all(limit)
          : sqliteDb.prepare("SELECT * FROM historical_matches ORDER BY match_date DESC").all()
      ) as any[];

      return rows
        .map(mapHistoricalMatchRow)
        .filter((m) => !isSimulationLeague(m.div, m.leagueName, undefined, undefined, undefined, m.homeTeam, m.awayTeam));
    } catch (err: any) {
      console.error('[FootballDB] Error getting all historical matches:', err?.message);
      return [];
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

  getSettings(): EngineSettings {
    if (!isSqliteEnabled()) {
      return { ...DEFAULT_ENGINE_SETTINGS };
    }
    return this.fallbackSettings;
  }

  saveSettings(settings: EngineSettings): void {
    this.fallbackSettings = settings;
    if (!isSqliteEnabled()) return;
    try {
      sqliteDb.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('engine_settings', ?)").run(
        JSON.stringify(settings)
      );
    } catch (err: any) {
      console.error('[FootballDB] Error saving settings:', err?.message);
      loggerService.addLog({
        level: 'ERROR',
        category: 'DATABASE',
        source: 'FootballDB',
        message: `Error saving settings: ${err?.message}`,
        details: { stack: err?.stack },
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

  saveCalibrationProfile(profile: CalibrationProfile): void {
    setActiveCalibrationProfile(profile);
    if (!isSqliteEnabled()) return;
    try {
      sqliteDb
        .prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('calibration_profile', ?)")
        .run(JSON.stringify(profile));
    } catch (err: any) {
      console.warn('[FootballDB] Error saving calibration profile:', err?.message);
    }
  }

  getAppSettingJson<T>(key: string): T | null {
    if (!isSqliteEnabled() || !key) return null;
    try {
      const row = sqliteDb
        .prepare('SELECT value FROM app_settings WHERE key = ? LIMIT 1')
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

  getFlashscoreScrapedMatches(limit?: number, options?: { includeJsonBlobs?: boolean }): any[] {
    if (!isSqliteEnabled()) return [];
    try {
      const includeJsonBlobs = options?.includeJsonBlobs ?? true;
      const cols = includeJsonBlobs
        ? '*'
        : 'match_id, stage, status, match_date, country, league_name, home_name, home_image, away_name, away_image, home_score, away_score, regulation_time, penalties, scraped_at';
      const hasLimit = typeof limit === 'number' && limit > 0;
      const rows = (
        hasLimit
          ? sqliteDb.prepare(`SELECT ${cols} FROM flashscore_scraped_matches ORDER BY scraped_at DESC LIMIT ?`).all(limit)
          : sqliteDb.prepare(`SELECT ${cols} FROM flashscore_scraped_matches ORDER BY scraped_at DESC`).all()
      ) as any[];
      return rows
        .map((row) => mapScrapedMatchRow(row, includeJsonBlobs))
        .filter(
          (m) =>
            !isExcludedLeague(
              undefined,
              m.leagueName || m.stage,
              m.country,
              undefined,
              m.stage,
              m.home?.name,
              m.away?.name
            )
        );
    } catch (err: any) {
      console.error('[FootballDB] Error getting scraped matches:', err?.message);
      return [];
    }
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
      const rows = sqliteDb
        .prepare(
          `SELECT match_id, statistics_json
           FROM flashscore_scraped_matches
           WHERE UPPER(status) = 'FINISHED'
             AND statistics_json IS NOT NULL
             AND statistics_json != ''
             AND statistics_json != '[]'`
        )
        .all() as Array<{ match_id: string; statistics_json: string }>;

      for (const r of rows) {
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
    }>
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
      if (updated > 0) {
        checkpointSqliteWal('PASSIVE');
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
      const rows = sqliteDb
        .prepare("SELECT fixture_id, h2h_json FROM prediction_measurements_cache")
        .all() as Array<{ fixture_id: string; h2h_json: string }>;
      const toDelete: string[] = [];
      for (const r of rows) {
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
        details: { stack: err?.stack },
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
        const rows = sqliteDb
          .prepare(`SELECT fixture_id, h2h_json FROM prediction_measurements_cache WHERE fixture_id IN (${placeholders})`)
          .all(...chunk) as Array<{ fixture_id: string; h2h_json: string }>;
        for (const row of rows) {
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
      const rows = sqliteDb.prepare("SELECT fixture_id, h2h_json FROM prediction_measurements_cache LIMIT 100000").all() as any[];
      for (const row of rows) {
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
        details: { stack: err?.stack },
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
        const rows = sqliteDb
          .prepare(`SELECT fixture_id, odds_json FROM match_odds_cache WHERE fixture_id IN (${placeholders})`)
          .all(...chunk) as Array<{ fixture_id: string; odds_json: string }>;
        for (const row of rows) {
          const parsed = parseMelbetOdds(row.odds_json);
          if (parsed) {
            const rawId = String(row.fixture_id || '').trim();
            const cleanId = cleanFixtureId(rawId);
            if (rawId) oddsMap.set(rawId, parsed);
            if (cleanId && !oddsMap.has(cleanId)) oddsMap.set(cleanId, parsed);
          }
        }

        const upRows = sqliteDb
          .prepare(
            `SELECT id, market_odds_json FROM upcoming_fixtures
             WHERE market_odds_json IS NOT NULL AND id IN (${placeholders})`
          )
          .all(...chunk) as Array<{ id: string; market_odds_json: string }>;
        for (const row of upRows) {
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

  getAllMatchOddsCache(): Map<string, ScrapedMarketOdds> {
    const oddsMap = new Map<string, ScrapedMarketOdds>();
    if (!isSqliteEnabled()) return oddsMap;
    try {
      const rows = sqliteDb.prepare("SELECT fixture_id, odds_json FROM match_odds_cache LIMIT 100000").all() as any[];
      for (const row of rows) {
        const parsed = parseMelbetOdds(row.odds_json);
        if (parsed) {
          const rawId = String(row.fixture_id || '').trim();
          const cleanId = cleanFixtureId(rawId);
          if (rawId) oddsMap.set(rawId, parsed);
          if (cleanId && !oddsMap.has(cleanId)) oddsMap.set(cleanId, parsed);
        }
      }

      const upRows = sqliteDb
        .prepare("SELECT id, market_odds_json FROM upcoming_fixtures WHERE market_odds_json IS NOT NULL LIMIT 100000")
        .all() as Array<{ id: string; market_odds_json: string }>;
      for (const row of upRows) {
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

  getActiveMatchOddsCache(): Map<string, ScrapedMarketOdds> {
    const oddsMap = new Map<string, ScrapedMarketOdds>();
    if (!isSqliteEnabled()) return oddsMap;
    try {
      const cacheRows = sqliteDb
        .prepare(
          `SELECT fixture_id, odds_json
           FROM match_odds_cache
           WHERE fetched_at >= datetime('now', '-7 days')
           LIMIT 50000`
        )
        .all() as Array<{ fixture_id: string; odds_json: string }>;
      for (const row of cacheRows) {
        const parsed = parseMelbetOdds(row.odds_json);
        if (parsed) {
          const rawId = String(row.fixture_id || '').trim();
          const cleanId = cleanFixtureId(rawId);
          if (rawId) oddsMap.set(rawId, parsed);
          if (cleanId && !oddsMap.has(cleanId)) oddsMap.set(cleanId, parsed);
        }
      }

      const upRows = sqliteDb
        .prepare(
          `SELECT id, market_odds_json
           FROM upcoming_fixtures
           WHERE market_odds_json IS NOT NULL
             AND UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('FINISHED', 'FT', 'AET', 'AP', 'CANCELLED', 'CANCELED', 'POSTPONED', 'ABANDONED', 'SUSPENDED')
           LIMIT 50000`
        )
        .all() as Array<{ id: string; market_odds_json: string }>;
      for (const row of upRows) {
        const parsed = parseMelbetOdds(row.market_odds_json);
        if (parsed) {
          const rawId = String(row.id || '').trim();
          const cleanId = cleanFixtureId(rawId);
          if (rawId && !oddsMap.has(rawId)) oddsMap.set(rawId, parsed);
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
          const clrStmt = sqliteDb.prepare("UPDATE upcoming_fixtures SET market_odds_json = NULL WHERE id = ?");
          for (const id of invalidUpcomingIds) {
            upcomingCleared += clrStmt.run(id).changes;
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

  saveRawFeedData(fixtureId: string, feedPath: string, rawText: string): { hasChanged: boolean } {
    if (!isSqliteEnabled() || !rawText) return { hasChanged: false };
    
    // We don't have memory hash cache anymore, but we can check if it exists in DB
    const canonicalKey = feedPath || fixtureId;
    
    try {
      const compressed = compressString(rawText);
      const matchesCount = (rawText.match(/AA÷/g) || []).length;

      sqliteDb.prepare(`
        INSERT OR REPLACE INTO raw_feed_data (
          feed_path, compressed_data, uncompressed_length, matches_count, scraped_at
        ) VALUES (?, ?, ?, ?, ?)
      `).run(canonicalKey, compressed, rawText.length, matchesCount, new Date().toISOString());
      
      return { hasChanged: true };
    } catch (err: any) {
      console.warn('[FootballDB] SQLite compressed raw feed insert error:', err?.message);
      loggerService.addLog({
        level: 'ERROR',
        category: 'DATABASE',
        source: 'FootballDB',
        message: `SQLite compressed raw feed insert error: ${err?.message}`,
        details: { canonicalKey, stack: err?.stack },
      });
      return { hasChanged: false };
    }
  }

  saveRawFeed(fixtureId: string, feedPath: string, rawText: string): { hasChanged: boolean } {
    return this.saveRawFeedData(fixtureId, feedPath, rawText);
  }

  getRawFeed(fixtureId: string, directOnly = false, extraCandidateIds?: string[]): { rawText: string } | null {
    if (!isSqliteEnabled() || !fixtureId) return null;
    const cleanId = cleanFixtureId(fixtureId);

    try {
      // Check direct feed_path match across primary + paired Flashscore candidate IDs
      const candidatePaths = new Set<string>();
      const addPathVariants = (raw?: string | null) => {
        const val = String(raw || '').trim();
        if (!val) return;
        const c = cleanFixtureId(val);
        candidatePaths.add(val);
        if (c) {
          candidatePaths.add(c);
          candidatePaths.add(`df_hh_1_${c}`);
        }
      };
      addPathVariants(fixtureId);
      addPathVariants(cleanId);
      if (Array.isArray(extraCandidateIds)) {
        for (const extra of extraCandidateIds) {
          addPathVariants(extra);
        }
      }

      const pathList = Array.from(candidatePaths);
      if (pathList.length > 0) {
        const placeholders = pathList.map(() => '?').join(', ');
        const directRow = sqliteDb
          .prepare(`SELECT compressed_data FROM raw_feed_data WHERE feed_path IN (${placeholders}) LIMIT 1`)
          .get(...pathList) as any;
        if (directRow && directRow.compressed_data) {
          return { rawText: decompressBuffer(directRow.compressed_data) };
        }
      }

      if (directOnly) {
        return null;
      }

      // Check daily feeds stored in SQLite
      const dailyRows = sqliteDb.prepare("SELECT feed_path, compressed_data FROM raw_feed_data WHERE feed_path LIKE 'f_1_%'").all() as any[];
      for (const row of dailyRows) {
        if (row.compressed_data) {
          const decompressed = decompressBuffer(row.compressed_data);
          if (decompressed.includes(`AA÷${cleanId}`) || decompressed.includes(`AA÷${fixtureId}`)) {
            return { rawText: decompressed };
          }
        }
      }
    } catch (err: any) {
      console.error('[FootballDB] Error getting raw feed:', err?.message);
    }

    return null;
  }

  getRawFeedPathsSet(): Set<string> {
    const paths = new Set<string>();
    if (!isSqliteEnabled()) return paths;
    try {
      const rows = sqliteDb.prepare("SELECT feed_path FROM raw_feed_data WHERE feed_path NOT LIKE 'f_1_%'").all() as Array<{ feed_path: string }>;
      for (const r of rows) {
        if (r.feed_path) paths.add(r.feed_path);
      }
    } catch {}
    return paths;
  }

  async getRawFeedAsync(fixtureId: string, extraCandidateIds?: string[]): Promise<{ rawText: string } | null> {
    return this.getRawFeed(fixtureId, false, extraCandidateIds);
  }

  getRawFeedsCount(): number {
    if (!isSqliteEnabled()) return 0;
    try {
      const row = sqliteDb.prepare("SELECT COUNT(*) as count FROM raw_feed_data").get() as any;
      return row ? Number(row.count) : 0;
    } catch (err: any) {
      console.error('[FootballDB] Error getting raw feeds count:', err?.message);
      return 0;
    }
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
      sqliteDb.prepare(`
        INSERT OR REPLACE INTO league_standings (
          league_code, league_name, country, league_url, season, standings_json, groups_json, source, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        leagueCode,
        name || leagueCode,
        ctry || null,
        leagueUrl || null,
        season || null,
        JSON.stringify(tableData),
        groupsData ? JSON.stringify(groupsData) : null,
        source,
        new Date().toISOString()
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
    const parsedTable = safeJsonParse<any[]>(row.standings_json, []);
    const parsedGroups = row.groups_json ? safeJsonParse<any[]>(row.groups_json, []) : [];
    const groups =
      Array.isArray(parsedGroups) && parsedGroups.length > 0
        ? parsedGroups
        : Array.isArray(parsedTable) && parsedTable.length > 0
        ? [{ name: 'Standings', table: parsedTable }]
        : [];

    return {
      leagueCode: String(row.league_code),
      leagueName: String(row.league_name || row.league_code),
      country: row.country ? String(row.country) : undefined,
      leagueUrl: row.league_url ? String(row.league_url) : undefined,
      season: row.season ? String(row.season) : undefined,
      table: parsedTable,
      standings: parsedTable,
      groups,
      source: (row.source as any) || 'FLASHSCORE_SCRAPED',
      updatedAt: String(row.updated_at || ''),
    };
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
          .prepare("SELECT * FROM league_standings WHERE league_url IS NOT NULL")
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
          .prepare("SELECT * FROM league_standings WHERE LOWER(league_code) = LOWER(?) LIMIT 1")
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
        .prepare("SELECT * FROM league_standings WHERE standings_json IS NOT NULL")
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
        .prepare("SELECT league_code, league_name, country, league_url, season, standings_json, groups_json, updated_at FROM league_standings")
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
          historical_hit_rate, dixon_coles_rho, volatility_coefficient, rule_notes_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    return {
      league_id: String(r.league_id),
      league_name: String(r.league_name),
      tier: String(r.tier) as LeagueRuleTier,
      tier_label: String(r.tier_label || r.tier),
      source: r.source === 'EMPIRICAL_BLENDED' ? 'EMPIRICAL_BLENDED' : 'TIER_PRIOR',
      sample_size: Number(r.sample_size ?? 0),
      settled_predictions_count: Number(r.settled_predictions_count ?? 0),
      goal_scale: Number(r.goal_scale ?? 1.0),
      home_adv_scale: Number(r.home_adv_scale ?? 1.0),
      avg_goals_per_match: Number(r.avg_goals_per_match ?? 2.55),
      empirical_draw_rate: Number(r.empirical_draw_rate ?? 0.26),
      empirical_home_win_rate: Number(r.empirical_home_win_rate ?? 0.44),
      one_x2_penalty: Number(r.one_x2_penalty ?? 0.04),
      safe_market_boost: Number(r.safe_market_boost ?? 0.03),
      min_team_depth: Number(r.min_team_depth ?? 3),
      min_actionable_prob: Number(r.min_actionable_prob ?? 0.65),
      straight_1x2_min_prob: Number(r.straight_1x2_min_prob ?? 0.62),
      historical_hit_rate: r.historical_hit_rate !== null && r.historical_hit_rate !== undefined ? Number(r.historical_hit_rate) : undefined,
      dixon_coles_rho: Number(r.dixon_coles_rho ?? -0.065),
      volatility_coefficient: Number(r.volatility_coefficient ?? 1.0),
      rule_notes: safeJsonParse<string[]>(r.rule_notes_json, []),
      updated_at: r.updated_at ? String(r.updated_at) : undefined,
    };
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

    try {
      // 1. From stored compressed f_1_* daily feeds (carries ZE tournamentId, ZC stageId, ZL leagueUrl)
      const dailyRows = sqliteDb
        .prepare("SELECT compressed_data FROM raw_feed_data WHERE feed_path LIKE 'f_1_%'")
        .all() as Array<{ compressed_data: Buffer }>;

      for (const r of dailyRows) {
        if (!r.compressed_data) continue;
        const text = decompressBuffer(r.compressed_data);
        const metas = extractTournamentMetadataFromFeed(text);
        for (const m of metas) {
          const key = `${m.leagueUrl || ''}::${m.country}::${m.tournament}`.toLowerCase();
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          collected.push(m);
        }
      }
    } catch (err: any) {
      console.warn('[FootballDB] Notice scanning raw feeds for tournaments:', err?.message);
    }

    try {
      // 2. Also inspect distinct leagues persisted in upcoming_fixtures
      const fixRows = sqliteDb
        .prepare("SELECT DISTINCT league, league_name, league_url FROM upcoming_fixtures WHERE league IS NOT NULL")
        .all() as Array<{ league: string; league_name: string; league_url?: string }>;

      for (const r of fixRows) {
        const leagueUrl = r.league_url ? String(r.league_url) : undefined;
        const rawName = String(r.league_name || r.league || '').trim();
        const colonIdx = rawName.indexOf(':');
        const country = colonIdx > 0 ? rawName.slice(0, colonIdx).trim() : 'International';
        const tournament = colonIdx > 0 ? rawName.slice(colonIdx + 1).trim() : rawName;
        if (isExcludedLeague(String(r.league || ''), rawName, country, leagueUrl)) continue;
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
      // 3. Merge any persisted league_registry entries carrying Flashscore URLs or IDs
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
        if (isExcludedLeague(rr.league_code, rr.league_name, rr.country, rr.flashscore_url)) continue;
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

  saveBet(bet: SlipBet): void {
    if (!isSqliteEnabled()) return;
    try {
      const stmt = sqliteDb.prepare(`
        INSERT OR REPLACE INTO bets (
          id, user_id, stake, total_odds, potential_win, currency, status, selections_json, placed_at, evaluated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        bet.placedAt || new Date().toISOString(),
        bet.evaluatedAt || null
      );
    } catch (err: any) {
      console.error('[FootballDB] Error saving bet slip:', err?.message);
    }
  }

  getAllBets(userId?: string): SlipBet[] {
    if (!isSqliteEnabled()) return [];
    try {
      const rows = (userId
        ? sqliteDb.prepare("SELECT * FROM bets WHERE user_id = ? ORDER BY placed_at DESC").all(userId)
        : sqliteDb.prepare("SELECT * FROM bets ORDER BY placed_at DESC").all()) as any[];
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

  deleteBet(id: string, userId?: string): boolean {
    if (!isSqliteEnabled()) return false;
    try {
      const info = userId
        ? sqliteDb.prepare("DELETE FROM bets WHERE id = ? AND user_id = ?").run(id, userId)
        : sqliteDb.prepare("DELETE FROM bets WHERE id = ?").run(id);
      if (info.changes > 0) {
        return true;
      }
      return false;
    } catch (err: any) {
      console.error('[FootballDB] Error deleting bet:', err?.message);
      return false;
    }
  }

  evaluateBets(
    liveScoresOverride?: Array<{
      fixtureId: string;
      homeScore?: number;
      awayScore?: number;
      minute?: number;
      status?: string;
      homeTeam?: string;
      awayTeam?: string;
      matchDate?: string;
    }>
  ): void {
    if (!isSqliteEnabled()) return;
    try {
      const isTerminalMatchStatus = (st?: string) =>
        st === 'FINISHED' || st === 'CANCELLED' || st === 'POSTPONED';

      const betsToCheck = this.getAllBets().filter((b) => {
        if (b.status === 'PENDING') return true;
        return (b.selections || []).some(
          (s) =>
            (s.status || 'PENDING') === 'PENDING' ||
            !s.score ||
            typeof s.score.home !== 'number' ||
            typeof s.score.away !== 'number' ||
            !isTerminalMatchStatus(s.matchStatus)
        );
      });
      if (betsToCheck.length === 0) return;

      type ScoreMapEntry = {
        home?: number;
        away?: number;
        isFinished: boolean;
        matchStatus: 'SCHEDULED' | 'LIVE' | 'FINISHED' | 'CANCELLED' | 'POSTPONED';
        minute?: number;
      };

      const normTeam = (name?: string, comp?: CompetitionContext | string | null): string =>
        getTeamJoinKey(name, comp);

      const parseDateMs = (dateStr?: string, timestamp?: number): number => {
        if (timestamp && Number.isFinite(timestamp) && timestamp > 0) {
          return timestamp > 1e12 ? timestamp : timestamp * 1000;
        }
        if (!dateStr) return 0;
        const norm = normalizeDateStr(String(dateStr).slice(0, 10));
        const ms = Date.parse(norm);
        return Number.isFinite(ms) ? ms : 0;
      };

      const scoreMap = new Map<string, ScoreMapEntry>();
      const teamPairIndex = new Map<string, Array<{ dateMs: number; entry: ScoreMapEntry }>>();

      const registerScoreEntry = (
        keys: Array<string | undefined | null>,
        entry: ScoreMapEntry,
        homeTeam?: string,
        awayTeam?: string,
        matchDate?: string,
        timestamp?: number,
        comp?: CompetitionContext | string | null
      ) => {
        for (const rawKey of keys) {
          if (!rawKey) continue;
          const k = String(rawKey).trim();
          if (!k) continue;
          const clean = cleanFixtureId(k);
          for (const candidateKey of [k, clean, clean ? `fs_${clean}` : '']) {
            if (!candidateKey) continue;
            const prev = scoreMap.get(candidateKey);
            if (!prev || (!prev.isFinished && (entry.isFinished || entry.matchStatus === 'LIVE')) || entry.isFinished) {
              scoreMap.set(candidateKey, entry);
            }
          }
        }

        const hNorm = normTeam(homeTeam, comp);
        const aNorm = normTeam(awayTeam, comp);
        if (hNorm && aNorm) {
          const pairKey = `${hNorm}__${aNorm}`;
          const dateMs = parseDateMs(matchDate, timestamp);
          let bucket = teamPairIndex.get(pairKey);
          if (!bucket) {
            bucket = [];
            teamPairIndex.set(pairKey, bucket);
          }
          const existingIdx = bucket.findIndex((b) => Math.abs(b.dateMs - dateMs) <= 86_400_000);
          if (existingIdx >= 0) {
            const prev = bucket[existingIdx].entry;
            if (!prev.isFinished && (entry.isFinished || entry.matchStatus === 'LIVE') || entry.isFinished) {
              bucket[existingIdx] = { dateMs: dateMs || bucket[existingIdx].dateMs, entry };
            }
          } else {
            bucket.push({ dateMs, entry });
          }
        }
      };

      // Build targeted lookup sets from only the bets we need to reconcile
      const targetIds = new Set<string>();
      const targetTeamTokens = new Set<string>();
      let minDateMs = Infinity;
      let maxDateMs = -Infinity;
      let hasMissingDate = false;
      for (const bet of betsToCheck) {
        for (const s of bet.selections || []) {
          if (s.fixtureId) {
            const raw = String(s.fixtureId).trim();
            const clean = cleanFixtureId(raw);
            if (raw) targetIds.add(raw);
            if (clean) {
              targetIds.add(clean);
              targetIds.add(`fs_${clean}`);
              targetIds.add(`mb_${clean}`);
              targetIds.add(`hist_${clean}`);
              targetIds.add(`scraped_${clean}`);
            }
          }
          for (const tok of extractTeamQueryTokens(s.homeTeam)) targetTeamTokens.add(tok);
          for (const tok of extractTeamQueryTokens(s.awayTeam)) targetTeamTokens.add(tok);
          const ms = parseDateMs(s.matchDate);
          if (ms > 0) {
            if (ms < minDateMs) minDateMs = ms;
            if (ms > maxDateMs) maxDateMs = ms;
          } else {
            hasMissingDate = true;
          }
        }
      }
      const useDateWindow = !hasMissingDate && Number.isFinite(minDateMs) && Number.isFinite(maxDateMs);
      const winStart = useDateWindow ? new Date(minDateMs - 4 * 86_400_000).toISOString().slice(0, 10) : '';
      const winEnd = useDateWindow ? new Date(maxDateMs + 4 * 86_400_000).toISOString().slice(0, 10) : '';
      const idList = Array.from(targetIds);
      const tokenList = Array.from(targetTeamTokens).slice(0, 24);
      const queryChunkedByIds = <T>(
        buildSql: (placeholders: string) => string,
        extraParams: any[] = []
      ): T[] => {
        if (idList.length === 0) return [];
        const out: T[] = [];
        const CHUNK = 350;
        for (let i = 0; i < idList.length; i += CHUNK) {
          const chunk = idList.slice(i, i + CHUNK);
          const placeholders = chunk.map(() => '?').join(', ');
          const rows = sqliteDb.prepare(buildSql(placeholders)).all(...chunk, ...extraParams) as T[];
          out.push(...rows);
        }
        return out;
      };
      const buildTokenFilter = (colA: string, colB: string): { clause: string; params: string[] } | null => {
        if (tokenList.length === 0) return null;
        const parts: string[] = [];
        const params: string[] = [];
        for (const tok of tokenList) {
          const pat = `%${tok}%`;
          parts.push(`LOWER(${colA}) LIKE ?`, `LOWER(${colB}) LIKE ?`);
          params.push(pat, pat);
        }
        return { clause: `(${parts.join(' OR ')})`, params };
      };
      const dateSql = useDateWindow ? ' AND match_date >= ? AND match_date <= ?' : '';
      const dateParams = useDateWindow ? [winStart, winEnd] : [];

      // 1. historical_matches (scoped by IDs or team/date window)
      const histById = queryChunkedByIds<any>(
        (ph) => `SELECT id, div, match_date, home_team, away_team, fthg, ftag FROM historical_matches WHERE fthg IS NOT NULL AND ftag IS NOT NULL AND id IN (${ph})`
      );
      const histSeen = new Set<string>(histById.map((r) => String(r.id)));
      const histTok = buildTokenFilter('home_team', 'away_team');
      const histByTeam = histTok
        ? (sqliteDb
            .prepare(
              `SELECT id, div, match_date, home_team, away_team, fthg, ftag FROM historical_matches
               WHERE fthg IS NOT NULL AND ftag IS NOT NULL AND ${histTok.clause}${dateSql}
               ORDER BY match_date DESC LIMIT 500`
            )
            .all(...histTok.params, ...dateParams) as any[])
        : [];
      for (const r of [...histById, ...histByTeam.filter((x) => !histSeen.has(String(x.id)))]) {
        registerScoreEntry(
          [r.id],
          {
            home: Number(r.fthg),
            away: Number(r.ftag),
            isFinished: true,
            matchStatus: 'FINISHED',
          },
          r.home_team,
          r.away_team,
          r.match_date,
          undefined,
          { div: r.div, leagueName: resolveDisplayCompetitionName(r.div) }
        );
      }

      // 2. upcoming_fixtures (scoped by IDs or team/date window)
      const upById = queryChunkedByIds<any>(
        (ph) => `SELECT id, league, league_name, stage, match_date, timestamp, home_team, away_team, status, score_json FROM upcoming_fixtures WHERE (score_json IS NOT NULL OR status IN ('LIVE', 'FINISHED', 'CANCELLED', 'POSTPONED')) AND id IN (${ph})`
      );
      const upSeen = new Set<string>(upById.map((r) => String(r.id)));
      const upTok = buildTokenFilter('home_team', 'away_team');
      const upByTeam = upTok
        ? (sqliteDb
            .prepare(
              `SELECT id, league, league_name, stage, match_date, timestamp, home_team, away_team, status, score_json FROM upcoming_fixtures
               WHERE (score_json IS NOT NULL OR status IN ('LIVE', 'FINISHED', 'CANCELLED', 'POSTPONED')) AND ${upTok.clause}${dateSql}
               ORDER BY match_date DESC LIMIT 500`
            )
            .all(...upTok.params, ...dateParams) as any[])
        : [];
      for (const r of [...upById, ...upByTeam.filter((x) => !upSeen.has(String(x.id)))]) {
        const rawStatus = String(r.status || '').toUpperCase();
        const isFin = rawStatus === 'FINISHED' || rawStatus === 'FT' || ['3', '10', '11', '47', '48', '49'].includes(rawStatus);
        const isCanc = rawStatus === 'CANCELLED' || ['5', '36'].includes(rawStatus);
        const isPostp = rawStatus === 'POSTPONED' || ['4', '6', '37', '38'].includes(rawStatus);
        const isLive = rawStatus === 'LIVE' || rawStatus === '2';
        const parsedScore = safeJsonParse<{ home?: number; away?: number } | null>(r.score_json, null);
        const hasScore = Boolean(parsedScore && typeof parsedScore.home === 'number' && typeof parsedScore.away === 'number');
        if (!hasScore && !isCanc && !isPostp && !isLive) continue;

        registerScoreEntry(
          [r.id],
          {
            home: hasScore ? Number(parsedScore!.home) : undefined,
            away: hasScore ? Number(parsedScore!.away) : undefined,
            isFinished: isFin,
            matchStatus: isFin ? 'FINISHED' : isCanc ? 'CANCELLED' : isPostp ? 'POSTPONED' : isLive ? 'LIVE' : 'SCHEDULED',
          },
          r.home_team,
          r.away_team,
          r.match_date,
          r.timestamp ? Number(r.timestamp) : undefined,
          { div: r.league, leagueName: r.league_name, stage: r.stage }
        );
      }

      // 3. predictions (omit 19KB full_fixture_json blob unless scalar scores are missing!)
      const predById = queryChunkedByIds<any>(
        (ph) => `SELECT fixture_id, league, league_name, match_date, home_team, away_team, home_score, away_score, status, match_state FROM predictions WHERE ((home_score IS NOT NULL AND away_score IS NOT NULL) OR UPPER(status) IN ('LIVE', 'FINISHED', 'CANCELLED', 'POSTPONED') OR LOWER(match_state) = 'completed') AND fixture_id IN (${ph})`
      );
      const predSeen = new Set<string>(predById.map((r) => String(r.fixture_id)));
      const predTok = buildTokenFilter('home_team', 'away_team');
      const predByTeam = predTok
        ? (sqliteDb
            .prepare(
              `SELECT fixture_id, league, league_name, match_date, home_team, away_team, home_score, away_score, status, match_state FROM predictions
               WHERE ((home_score IS NOT NULL AND away_score IS NOT NULL) OR UPPER(status) IN ('LIVE', 'FINISHED', 'CANCELLED', 'POSTPONED') OR LOWER(match_state) = 'completed') AND ${predTok.clause}${dateSql}
               ORDER BY match_date DESC LIMIT 500`
            )
            .all(...predTok.params, ...dateParams) as any[])
        : [];
      const predRows = [...predById, ...predByTeam.filter((x) => !predSeen.has(String(x.fixture_id)))];
      const missingScorePredIds = predRows
        .filter((r) => r.home_score === null || r.home_score === undefined || r.away_score === null || r.away_score === undefined)
        .map((r) => String(r.fixture_id));
      const fallbackPredScores = new Map<string, { home: number; away: number }>();
      if (missingScorePredIds.length > 0) {
        for (let i = 0; i < missingScorePredIds.length; i += 200) {
          const chunk = missingScorePredIds.slice(i, i + 200);
          const ph = chunk.map(() => '?').join(', ');
          const blobRows = sqliteDb
            .prepare(`SELECT fixture_id, full_fixture_json FROM predictions WHERE fixture_id IN (${ph}) AND full_fixture_json IS NOT NULL`)
            .all(...chunk) as Array<{ fixture_id: string; full_fixture_json: string }>;
          for (const br of blobRows) {
            const parsedFix = safeJsonParse<Fixture | null>(br.full_fixture_json, null);
            if (parsedFix?.score && typeof parsedFix.score.home === 'number' && typeof parsedFix.score.away === 'number') {
              fallbackPredScores.set(String(br.fixture_id), { home: parsedFix.score.home, away: parsedFix.score.away });
            }
          }
        }
      }
      for (const r of predRows) {
        const rawStatus = String(r.status || '').toUpperCase();
        const isCompleted = String(r.match_state || '').toLowerCase() === 'completed';
        const isFin = rawStatus === 'FINISHED' || rawStatus === 'FT' || ['3', '10', '11', '47', '48', '49'].includes(rawStatus) || isCompleted;
        const isCanc = rawStatus === 'CANCELLED' || ['5', '36'].includes(rawStatus);
        const isPostp = rawStatus === 'POSTPONED' || ['4', '6', '37', '38'].includes(rawStatus);
        const isLive = !isFin && (rawStatus === 'LIVE' || rawStatus === '2');

        let hScore = r.home_score !== null && r.home_score !== undefined ? Number(r.home_score) : undefined;
        let aScore = r.away_score !== null && r.away_score !== undefined ? Number(r.away_score) : undefined;
        if (hScore === undefined || aScore === undefined) {
          const fb = fallbackPredScores.get(String(r.fixture_id));
          if (fb) {
            hScore = fb.home;
            aScore = fb.away;
          }
        }
        const hasScore = typeof hScore === 'number' && !Number.isNaN(hScore) && typeof aScore === 'number' && !Number.isNaN(aScore);
        if (!hasScore && !isCanc && !isPostp && !isLive) continue;

        registerScoreEntry(
          [r.fixture_id],
          {
            home: hasScore ? hScore : undefined,
            away: hasScore ? aScore : undefined,
            isFinished: isFin,
            matchStatus: isFin ? 'FINISHED' : isCanc ? 'CANCELLED' : isPostp ? 'POSTPONED' : isLive ? 'LIVE' : 'SCHEDULED',
          },
          r.home_team,
          r.away_team,
          r.match_date,
          undefined,
          { div: r.league, leagueName: r.league_name }
        );
      }

      // 4. flashscore_scraped_matches (scoped by IDs or team/date window)
      const scrapById = queryChunkedByIds<any>(
        (ph) => `SELECT match_id, stage, league_name, match_date, home_name, away_name, home_score, away_score, status FROM flashscore_scraped_matches WHERE ((home_score IS NOT NULL AND away_score IS NOT NULL) OR UPPER(status) IN ('LIVE', 'FINISHED', 'CANCELLED', 'POSTPONED')) AND match_id IN (${ph})`
      );
      const scrapSeen = new Set<string>(scrapById.map((r) => String(r.match_id)));
      const scrapTok = buildTokenFilter('home_name', 'away_name');
      const scrapByTeam = scrapTok
        ? (sqliteDb
            .prepare(
              `SELECT match_id, stage, league_name, match_date, home_name, away_name, home_score, away_score, status FROM flashscore_scraped_matches
               WHERE ((home_score IS NOT NULL AND away_score IS NOT NULL) OR UPPER(status) IN ('LIVE', 'FINISHED', 'CANCELLED', 'POSTPONED')) AND ${scrapTok.clause}${dateSql}
               ORDER BY match_date DESC LIMIT 500`
            )
            .all(...scrapTok.params, ...dateParams) as any[])
        : [];
      for (const r of [...scrapById, ...scrapByTeam.filter((x) => !scrapSeen.has(String(x.match_id)))]) {
        const rawStatus = String(r.status || '').toUpperCase();
        const isFin = rawStatus === 'FINISHED' || rawStatus === 'FT' || ['3', '10', '11', '47', '48', '49'].includes(rawStatus);
        const isCanc = rawStatus === 'CANCELLED' || ['5', '36'].includes(rawStatus);
        const isPostp = rawStatus === 'POSTPONED' || ['4', '6', '37', '38'].includes(rawStatus);
        const isLive = !isFin && (rawStatus === 'LIVE' || rawStatus === '2');
        const hasScore = r.home_score !== null && r.away_score !== null;
        if (!hasScore && !isCanc && !isPostp && !isLive) continue;

        registerScoreEntry(
          [r.match_id],
          {
            home: hasScore ? Number(r.home_score) : undefined,
            away: hasScore ? Number(r.away_score) : undefined,
            isFinished: isFin,
            matchStatus: isFin ? 'FINISHED' : isCanc ? 'CANCELLED' : isPostp ? 'POSTPONED' : isLive ? 'LIVE' : 'SCHEDULED',
          },
          r.home_name,
          r.away_name,
          r.match_date,
          undefined,
          { leagueName: r.league_name, stage: r.stage }
        );
      }

      // 5. Overlay liveScoresOverride (supports live feed AND direct dc_1_ probe results)
      if (Array.isArray(liveScoresOverride)) {
        for (const ls of liveScoresOverride) {
          if (!ls.fixtureId) continue;
          const cleanId = cleanFixtureId(ls.fixtureId);
          const rawStatus = String(ls.status || 'LIVE').toUpperCase();
          const isFin = rawStatus === 'FINISHED' || rawStatus === 'FT' || ['3', '10', '11', '47', '48', '49'].includes(rawStatus);
          const isCanc = rawStatus === 'CANCELLED' || ['5', '36'].includes(rawStatus);
          const isPostp = rawStatus === 'POSTPONED' || ['4', '6', '37', '38'].includes(rawStatus);
          const hasScore = typeof ls.homeScore === 'number' && !Number.isNaN(ls.homeScore) && typeof ls.awayScore === 'number' && !Number.isNaN(ls.awayScore);

          const existing = scoreMap.get(cleanId) || scoreMap.get(ls.fixtureId);
          if (!existing || !existing.isFinished || isFin || isCanc || isPostp) {
            registerScoreEntry(
              [ls.fixtureId, cleanId],
              {
                home: hasScore ? Number(ls.homeScore) : existing?.home,
                away: hasScore ? Number(ls.awayScore) : existing?.away,
                isFinished: isFin,
                matchStatus: isFin ? 'FINISHED' : isCanc ? 'CANCELLED' : isPostp ? 'POSTPONED' : 'LIVE',
                minute: !isFin && !isCanc && !isPostp && typeof ls.minute === 'number' ? ls.minute : undefined,
              },
              ls.homeTeam,
              ls.awayTeam,
              ls.matchDate
            );
          }
        }
      }

      const resolveScoreForSelection = (sel: BetSelection): ScoreMapEntry | undefined => {
        const cleanId = cleanFixtureId(sel.fixtureId);
        const directHit =
          scoreMap.get(cleanId) ||
          scoreMap.get(String(sel.fixtureId)) ||
          scoreMap.get(`fs_${cleanId}`);
        if (directHit && directHit.isFinished && typeof directHit.home === 'number' && typeof directHit.away === 'number') {
          return directHit;
        }

        // Secondary team + date lookup (within +/- 2 days to prevent colliding with prior seasons or wrong squad tiers)
        const selComp: CompetitionContext = { leagueName: sel.leagueName };
        const hNorm = normTeam(sel.homeTeam, selComp);
        const aNorm = normTeam(sel.awayTeam, selComp);
        if (hNorm && aNorm) {
          const bucket = teamPairIndex.get(`${hNorm}__${aNorm}`);
          if (bucket && bucket.length > 0) {
            const selMs = parseDateMs(sel.matchDate, sel.timestamp);
            const candidates = selMs > 0
              ? bucket.filter((b) => b.dateMs === 0 || Math.abs(b.dateMs - selMs) <= 2 * 86_400_000)
              : bucket;
            const best = candidates.find((c) => c.entry.isFinished) || candidates[0];
            if (best && (!directHit || (!directHit.isFinished && best.entry.isFinished) || (typeof directHit.home !== 'number' && typeof best.entry.home === 'number'))) {
              return best.entry;
            }
          }
        }

        return directHit;
      };

      const updateStmt = sqliteDb.prepare(
        "UPDATE bets SET status = ?, total_odds = ?, potential_win = ?, selections_json = ?, evaluated_at = ? WHERE id = ?"
      );

      const evaluateSelection = (sel: BetSelection, hs: number, as: number): 'WON' | 'LOST' | 'VOID' | null => {
        if (isNaN(hs) || isNaN(as)) return null;
        const key = (sel.marketKey || '').toUpperCase().trim();
        const tot = hs + as;
        const csMatch = /^CORRECT_SCORE_(\d+)_(\d+)$/.exec(key);
        if (csMatch) {
          return hs === Number(csMatch[1]) && as === Number(csMatch[2]) ? 'WON' : 'LOST';
        }
        switch (key) {
          case 'HOME_WIN': return hs > as ? 'WON' : 'LOST';
          case 'AWAY_WIN': return as > hs ? 'WON' : 'LOST';
          case 'DRAW': return hs === as ? 'WON' : 'LOST';
          case 'DOUBLE_CHANCE_1X': return hs >= as ? 'WON' : 'LOST';
          case 'DOUBLE_CHANCE_X2': return as >= hs ? 'WON' : 'LOST';
          case 'DOUBLE_CHANCE_12': return hs !== as ? 'WON' : 'LOST';
          case 'DNB_HOME': return hs === as ? 'VOID' : hs > as ? 'WON' : 'LOST';
          case 'DNB_AWAY': return hs === as ? 'VOID' : as > hs ? 'WON' : 'LOST';
          case 'OVER_05': return tot >= 1 ? 'WON' : 'LOST';
          case 'UNDER_05': return tot === 0 ? 'WON' : 'LOST';
          case 'OVER_15': return tot >= 2 ? 'WON' : 'LOST';
          case 'UNDER_15': return tot <= 1 ? 'WON' : 'LOST';
          case 'OVER_25': return tot >= 3 ? 'WON' : 'LOST';
          case 'UNDER_25': return tot <= 2 ? 'WON' : 'LOST';
          case 'OVER_35': return tot >= 4 ? 'WON' : 'LOST';
          case 'UNDER_35': return tot <= 3 ? 'WON' : 'LOST';
          case 'OVER_45': return tot >= 5 ? 'WON' : 'LOST';
          case 'UNDER_45': return tot <= 4 ? 'WON' : 'LOST';
          case 'BTTS_YES': return hs > 0 && as > 0 ? 'WON' : 'LOST';
          case 'BTTS_NO': return hs === 0 || as === 0 ? 'WON' : 'LOST';
          case 'COMBO_1_OVER_15': return hs > as && tot >= 2 ? 'WON' : 'LOST';
          case 'COMBO_2_OVER_15': return as > hs && tot >= 2 ? 'WON' : 'LOST';
          case 'COMBO_1_OVER_25': return hs > as && tot >= 3 ? 'WON' : 'LOST';
          case 'COMBO_2_OVER_25': return as > hs && tot >= 3 ? 'WON' : 'LOST';
          case 'COMBO_1_OVER_35': return hs > as && tot >= 4 ? 'WON' : 'LOST';
          case 'COMBO_2_OVER_35': return as > hs && tot >= 4 ? 'WON' : 'LOST';
          case 'COMBO_1_UNDER_25': return hs > as && tot <= 2 ? 'WON' : 'LOST';
          case 'COMBO_2_UNDER_25': return as > hs && tot <= 2 ? 'WON' : 'LOST';
          case 'COMBO_1_UNDER_35': return hs > as && tot <= 3 ? 'WON' : 'LOST';
          case 'COMBO_2_UNDER_35': return as > hs && tot <= 3 ? 'WON' : 'LOST';
          case 'COMBO_X_UNDER_25': return hs === as && tot <= 2 ? 'WON' : 'LOST';
          case 'COMBO_X_OVER_15': return hs === as && tot >= 2 ? 'WON' : 'LOST';
          case 'COMBO_X_BTTS': return hs === as && hs > 0 && as > 0 ? 'WON' : 'LOST';
          case 'COMBO_1X_OVER_15': return hs >= as && tot >= 2 ? 'WON' : 'LOST';
          case 'COMBO_X2_OVER_15': return as >= hs && tot >= 2 ? 'WON' : 'LOST';
          case 'COMBO_12_OVER_15': return hs !== as && tot >= 2 ? 'WON' : 'LOST';
          case 'COMBO_1X_OVER_25': return hs >= as && tot >= 3 ? 'WON' : 'LOST';
          case 'COMBO_X2_OVER_25': return as >= hs && tot >= 3 ? 'WON' : 'LOST';
          case 'COMBO_12_OVER_25': return hs !== as && tot >= 3 ? 'WON' : 'LOST';
          case 'COMBO_1X_UNDER_25': return hs >= as && tot <= 2 ? 'WON' : 'LOST';
          case 'COMBO_X2_UNDER_25': return as >= hs && tot <= 2 ? 'WON' : 'LOST';
          case 'COMBO_1X_UNDER_35': return hs >= as && tot <= 3 ? 'WON' : 'LOST';
          case 'COMBO_X2_UNDER_35': return as >= hs && tot <= 3 ? 'WON' : 'LOST';
          case 'COMBO_12_UNDER_35': return hs !== as && tot <= 3 ? 'WON' : 'LOST';
          case 'COMBO_1X_BTTS': return hs >= as && hs > 0 && as > 0 ? 'WON' : 'LOST';
          case 'COMBO_X2_BTTS': return as >= hs && hs > 0 && as > 0 ? 'WON' : 'LOST';
          case 'COMBO_12_BTTS': return hs !== as && hs > 0 && as > 0 ? 'WON' : 'LOST';
          case 'COMBO_BTTS_OVER_25': return hs > 0 && as > 0 && tot >= 3 ? 'WON' : 'LOST';
          case 'COMBO_BTTS_OVER_35': return hs > 0 && as > 0 && tot >= 4 ? 'WON' : 'LOST';
          case 'COMBO_BTTS_UNDER_35': return hs > 0 && as > 0 && tot <= 3 ? 'WON' : 'LOST';
          case 'COMBO_BTTS_NO_UNDER_25': return (hs === 0 || as === 0) && tot <= 2 ? 'WON' : 'LOST';
          case 'COMBO_1_BTTS': return hs > as && hs > 0 && as > 0 ? 'WON' : 'LOST';
          case 'COMBO_2_BTTS': return as > hs && hs > 0 && as > 0 ? 'WON' : 'LOST';
          case 'HOME_OVER_05': return hs >= 1 ? 'WON' : 'LOST';
          case 'HOME_UNDER_05': return hs === 0 ? 'WON' : 'LOST';
          case 'HOME_OVER_15': return hs >= 2 ? 'WON' : 'LOST';
          case 'HOME_UNDER_15': return hs <= 1 ? 'WON' : 'LOST';
          case 'HOME_OVER_25': return hs >= 3 ? 'WON' : 'LOST';
          case 'HOME_UNDER_25': return hs <= 2 ? 'WON' : 'LOST';
          case 'AWAY_OVER_05': return as >= 1 ? 'WON' : 'LOST';
          case 'AWAY_UNDER_05': return as === 0 ? 'WON' : 'LOST';
          case 'AWAY_OVER_15': return as >= 2 ? 'WON' : 'LOST';
          case 'AWAY_UNDER_15': return as <= 1 ? 'WON' : 'LOST';
          case 'AWAY_OVER_25': return as >= 3 ? 'WON' : 'LOST';
          case 'AWAY_UNDER_25': return as <= 2 ? 'WON' : 'LOST';
          case 'HOME_CLEAN_SHEET': return as === 0 ? 'WON' : 'LOST';
          case 'AWAY_CLEAN_SHEET': return hs === 0 ? 'WON' : 'LOST';
          case 'HOME_WIN_TO_NIL': return hs > as && as === 0 ? 'WON' : 'LOST';
          case 'AWAY_WIN_TO_NIL': return as > hs && hs === 0 ? 'WON' : 'LOST';
          case 'HANDICAP_HOME_MINUS_1': return (hs - as) >= 2 ? 'WON' : 'LOST';
          case 'HANDICAP_AWAY_MINUS_1': return (as - hs) >= 2 ? 'WON' : 'LOST';
          case 'MULTIGOALS_1_3': return tot >= 1 && tot <= 3 ? 'WON' : 'LOST';
          case 'MULTIGOALS_2_4': return tot >= 2 && tot <= 4 ? 'WON' : 'LOST';
          case 'MULTIGOALS_2_5': return tot >= 2 && tot <= 5 ? 'WON' : 'LOST';
          case 'GOALS_ODD':
          case 'GOALS_EVEN':
            return 'VOID';
          default:
            return null;
        }
      };

      let mutatedCount = 0;
      const evalTx = sqliteDb.transaction((betsList: SlipBet[]) => {
        const now = new Date().toISOString();
        for (const bet of betsList) {
          if (!Array.isArray(bet.selections) || bet.selections.length === 0) {
            continue;
          }

          const prevStatus = bet.status;
          const prevTotalOdds = bet.totalOdds;
          const prevPotentialWin = bet.potentialWin;
          const prevEvaluatedAt = bet.evaluatedAt || null;
          const prevSelectionsJson = JSON.stringify(bet.selections);

          let anyLost = false;
          let anyWon = false;
          let allEvaluated = true;
          let effectiveTotalOdds = 1;

          for (const sel of bet.selections) {
            const scoreInfo = resolveScoreForSelection(sel);

            if (!scoreInfo) {
              sel.status = sel.status || 'PENDING';
              sel.matchStatus = sel.matchStatus || 'SCHEDULED';
              if (sel.status === 'PENDING') {
                allEvaluated = false;
              } else if (sel.status === 'LOST') {
                anyLost = true;
              } else if (sel.status === 'WON') {
                anyWon = true;
              }
              effectiveTotalOdds *= sel.status === 'VOID' ? 1 : (Number(sel.odds) || 1);
              continue;
            }

            sel.matchStatus = scoreInfo.matchStatus;
            sel.minute = scoreInfo.matchStatus === 'LIVE' ? scoreInfo.minute : undefined;
            if (typeof scoreInfo.home === 'number' && typeof scoreInfo.away === 'number') {
              sel.score = { home: scoreInfo.home, away: scoreInfo.away };
            }

            if (scoreInfo.matchStatus === 'CANCELLED') {
              sel.status = 'VOID';
              effectiveTotalOdds *= 1;
              continue;
            }

            if (!scoreInfo.isFinished || typeof scoreInfo.home !== 'number' || typeof scoreInfo.away !== 'number') {
              if (!sel.status || sel.status === 'PENDING') {
                sel.status = 'PENDING';
                allEvaluated = false;
              } else if (sel.status === 'LOST') {
                anyLost = true;
              } else if (sel.status === 'WON') {
                anyWon = true;
              }
              effectiveTotalOdds *= sel.status === 'VOID' ? 1 : (Number(sel.odds) || 1);
              continue;
            }

            const res = evaluateSelection(sel, scoreInfo.home, scoreInfo.away);
            if (res === null) {
              if (!sel.status || sel.status === 'PENDING') {
                sel.status = 'PENDING';
                allEvaluated = false;
              } else if (sel.status === 'LOST') {
                anyLost = true;
              } else if (sel.status === 'WON') {
                anyWon = true;
              }
              effectiveTotalOdds *= sel.status === 'VOID' ? 1 : (Number(sel.odds) || 1);
            } else if (res === 'LOST') {
              sel.status = 'LOST';
              anyLost = true;
              effectiveTotalOdds *= Number(sel.odds) || 1;
            } else if (res === 'VOID') {
              sel.status = 'VOID';
              effectiveTotalOdds *= 1;
            } else {
              sel.status = 'WON';
              anyWon = true;
              effectiveTotalOdds *= Number(sel.odds) || 1;
            }
          }

          const nextSelectionsJson = JSON.stringify(bet.selections);
          const updatedTotalOdds = Number(effectiveTotalOdds.toFixed(2));
          const updatedPotentialWin = Number((bet.stake * updatedTotalOdds).toFixed(2));

          let nextStatus: 'PENDING' | 'WON' | 'LOST' | 'VOID' = bet.status || 'PENDING';
          let nextTotalOdds = bet.totalOdds;
          let nextPotentialWin = bet.potentialWin;
          let nextEvaluatedAt = prevEvaluatedAt;

          if (bet.status === 'LOST' || anyLost) {
            nextStatus = 'LOST';
            nextEvaluatedAt = prevEvaluatedAt || now;
          } else if (allEvaluated) {
            nextStatus = anyWon ? 'WON' : 'VOID';
            nextTotalOdds = updatedTotalOdds;
            nextPotentialWin = updatedPotentialWin;
            nextEvaluatedAt = prevEvaluatedAt || now;
          } else {
            nextStatus = 'PENDING';
            nextTotalOdds = updatedTotalOdds;
            nextPotentialWin = updatedPotentialWin;
          }

          if (
            nextStatus !== prevStatus ||
            nextTotalOdds !== prevTotalOdds ||
            nextPotentialWin !== prevPotentialWin ||
            nextSelectionsJson !== prevSelectionsJson ||
            nextEvaluatedAt !== prevEvaluatedAt
          ) {
            bet.status = nextStatus;
            bet.totalOdds = nextTotalOdds;
            bet.potentialWin = nextPotentialWin;
            bet.evaluatedAt = nextEvaluatedAt || undefined;
            updateStmt.run(
              nextStatus,
              nextTotalOdds,
              nextPotentialWin,
              nextSelectionsJson,
              nextEvaluatedAt,
              bet.id
            );
            mutatedCount++;
          }
        }
      });

      evalTx(betsToCheck);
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
            missing_pillars_json = COALESCE(?, missing_pillars_json)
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
        for (const u of rows) {
          if (!u?.id) continue;
          stmt.run(
            u.flashscoreId || null,
            u.leagueUrl || null,
            typeof u.completenessScore === 'number' && Number.isFinite(u.completenessScore)
              ? u.completenessScore
              : null,
            Array.isArray(u.missingPillars) ? JSON.stringify(u.missingPillars) : null,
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
    try {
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
          if (isExcludedLeague(e.leagueCode, e.leagueName, e.country, e.flashscoreUrl)) continue;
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
    } catch (err: any) {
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

  purgeNonMelbetLeagues(
    isLeagueOnMelbet: (code?: string, leagueName?: string, country?: string, stage?: string) => boolean,
    canonicalRegistryKeys?: Set<string>
  ): { upcomingRemoved: number; registryRemoved: number } {
    if (!isSqliteEnabled()) return { upcomingRemoved: 0, registryRemoved: 0 };
    let upcomingRemoved = 0;
    let registryRemoved = 0;

    try {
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
      }

      if (upcomingRemoved > 0 || registryRemoved > 0) {
        notifyDbMutation('all');
      }
    } catch (err: any) {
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
    startTime: number;
    lastUpdatedAt: number;
    endTime?: number;
    timedOut?: boolean;
  }): void {
    if (!isSqliteEnabled() || !job?.id) return;
    try {
      const optionsJson = job.options !== undefined ? JSON.stringify(job.options) : null;
      const statsJson = job.stats !== undefined ? JSON.stringify(job.stats) : null;
      sqliteDb
        .prepare(
          `INSERT INTO sync_jobs (
            id, job_type, status, progress, current_step, step_index, total_steps,
            matches_count, skipped_count, upcoming_count, predictions_count,
            historical_predictions_count, live_predictions_count,
            message, error, options_json, stats_json, start_time, last_updated_at, end_time, timed_out
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          Number(job.startTime || Date.now()),
          Number(job.lastUpdatedAt || Date.now()),
          job.endTime !== undefined ? Number(job.endTime) : null,
          job.timedOut ? 1 : 0
        );
    } catch (err: any) {
      console.warn('[FootballDB] Error persisting sync_job state:', err?.message);
    }
  }

  private mapSyncJobRow(r: any): {
    id: string;
    jobType: 'FULL' | 'PREDICTIONS';
    status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
    progress: number;
    currentStep: string;
    stepIndex: number;
    totalSteps: number;
    matchesCount: number;
    skippedCount: number;
    upcomingCount: number;
    predictionsCount: number;
    historicalPredictionsCount: number;
    livePredictionsCount: number;
    message?: string;
    error?: string;
    options?: Record<string, any>;
    stats?: any;
    startTime: number;
    lastUpdatedAt: number;
    endTime?: number;
    timedOut?: boolean;
  } {
    return {
      id: String(r.id),
      jobType: (r.job_type === 'PREDICTIONS' ? 'PREDICTIONS' : 'FULL') as 'FULL' | 'PREDICTIONS',
      status: r.status as 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED',
      progress: Number(r.progress || 0),
      currentStep: String(r.current_step || ''),
      stepIndex: Number(r.step_index || 1),
      totalSteps: Number(r.total_steps || 1),
      matchesCount: Number(r.matches_count || 0),
      skippedCount: Number(r.skipped_count || 0),
      upcomingCount: Number(r.upcoming_count || 0),
      predictionsCount: Number(r.predictions_count || 0),
      historicalPredictionsCount: Number(r.historical_predictions_count || 0),
      livePredictionsCount: Number(r.live_predictions_count || 0),
      message: r.message ? String(r.message) : undefined,
      error: r.error ? String(r.error) : undefined,
      options: r.options_json ? safeJsonParse<Record<string, any> | undefined>(r.options_json, undefined) : undefined,
      stats: r.stats_json ? safeJsonParse<any>(r.stats_json, undefined) : undefined,
      startTime: Number(r.start_time || 0),
      lastUpdatedAt: Number(r.last_updated_at || 0),
      endTime: r.end_time !== null && r.end_time !== undefined ? Number(r.end_time) : undefined,
      timedOut: Boolean(r.timed_out),
    };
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
}

export const db = new FootballDB();
