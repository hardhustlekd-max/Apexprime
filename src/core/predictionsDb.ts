import { cleanFixtureId, DEFAULT_ENGINE_SETTINGS, EngineSettings, Fixture, LeagueCode, MarketOption, PersistedLeaguePerformanceRecord, ScrapedMarketOdds } from './types.js';
import { sortFixturesByPopularityInPlace } from './leaguePriority.js';
import { cleanStr, isSimulationLeague } from './leagueMapper.js';
import { getRelativeDateStr, getUtcDateStr, isMatchStarted, normalizeDateStr, normalizeTimeStr, resolveDateFilter } from './dateUtils.js';
import { sqliteDb, notifyDbMutation, isSqliteEnabled, registerSqliteCloseHook } from './sqliteClient.js';
import { isScrapingEnabled } from './scrapingGate.js';
import { loggerService } from '../services/loggerService.js';
import { evaluateFixtureForMarketFilter, evaluateMarketOutcome, extractMelbetOddFromScraped, hasMinOddsFloorViolation, normalizeMarketKey } from './marketEvaluator.js';
import { foldLatinAccents, resolveFixtureAlignment, teamMatchScore } from './feedParser.js';
import { featuredTipsDb } from './featuredTipsDb.js';
import { valueEdgeDb } from './valueEdgeDb.js';
import { ApexEngine } from './poisson.js';
import { isAboveMinRecommendationOdds } from './oddsMath.js';
import { leaguePerformanceDb } from './leaguePerformanceDb.js';
import type { MostLosingLeagueRef, TopWinningLeagueRef } from './topWinningLeagues.js';

function getPersistedEngineSettings(): EngineSettings {
  if (!isSqliteEnabled()) return DEFAULT_ENGINE_SETTINGS;
  try {
    const row = sqliteDb
      .prepare("SELECT value FROM app_settings WHERE key = 'engine_settings'")
      .get() as { value?: string } | undefined;
    if (row?.value) {
      return { ...DEFAULT_ENGINE_SETTINGS, ...JSON.parse(row.value) };
    }
  } catch {}
  return DEFAULT_ENGINE_SETTINGS;
}

export interface LeagueModelAccuracyRecord {
  league: string;
  leagueName: string;
  settled: number;
  won: number;
  lost: number;
  void: number;
  accuracy: number;
}

export interface PredictionEvaluationSummary {
  upcomingFixturesInDb: number;
  totalPredictions: number;
  upcomingPredictions: number;
  livePredictions: number;
  completedWithScore: number;
  completedAwaitingScore: number;
}

function parseMatchTimestampMs(matchDate: string, kickOffTime: string, fixture?: Fixture): number | null {
  if (fixture?.timestamp && fixture.timestamp > 0) {
    return fixture.timestamp > 1e11 ? fixture.timestamp : fixture.timestamp * 1000;
  }

  const normDate = normalizeDateStr(matchDate);
  const dateParts = normDate.split('-').map((p) => parseInt(p, 10));
  if (dateParts.length !== 3 || dateParts.some(isNaN)) return null;

  const normTime = normalizeTimeStr(kickOffTime);
  if (!normTime || !normTime.includes(':')) return null;

  const timeParts = normTime.split(':').map((p) => parseInt(p, 10));
  if (timeParts.length < 2 || isNaN(timeParts[0]) || isNaN(timeParts[1])) return null;

  return Date.UTC(dateParts[0], dateParts[1] - 1, dateParts[2], timeParts[0], timeParts[1]);
}

function getUtcDayOffsetFromToday(matchDateStr: string, todayStr: string): number | null {
  const normMatch = normalizeDateStr(matchDateStr);
  const normToday = normalizeDateStr(todayStr);
  const mParts = normMatch.split('-').map((n) => parseInt(n, 10));
  const tParts = normToday.split('-').map((n) => parseInt(n, 10));
  if (mParts.length !== 3 || tParts.length !== 3 || mParts.some(isNaN) || tParts.some(isNaN)) {
    return null;
  }
  const mUtc = Date.UTC(mParts[0], mParts[1] - 1, mParts[2]);
  const tUtc = Date.UTC(tParts[0], tParts[1] - 1, tParts[2]);
  return Math.round((mUtc - tUtc) / 86_400_000);
}

export class PredictionsDB {
  private isInitialized = false;
  private remoteSyncInFlight: Promise<void> | null = null;
  private lastRemoteSyncAt = 0;
  private readonly REMOTE_SYNC_COOLDOWN_MS = 30_000;
  private localReconcileInFlight: Promise<number> | null = null;
  private lastLocalReconcileAt = 0;
  private readonly LOCAL_RECONCILE_TTL_MS = 10_000;
  private autoReconcileTimer: ReturnType<typeof setInterval> | null = null;
  private unregisterCloseHook: (() => void) | null = null;
  private cachedLeagueAccuracies: Map<string, LeagueModelAccuracyRecord> | null = null;

  public invalidateLeagueAccuraciesCache(): void {
    this.cachedLeagueAccuracies = null;
    this.lastLocalReconcileAt = 0;
  }

  public trimMemoryCache(): void {
    this.cachedLeagueAccuracies = null;
  }

  public syncMissingUpcomingPredictionsFromUpcomingTable(): number {
    if (!isSqliteEnabled()) return 0;
    try {
      const upcomingRows = sqliteDb
        .prepare(
          `SELECT * FROM upcoming_fixtures
           WHERE prediction_json IS NOT NULL
             AND UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('FINISHED', 'FT', 'AET', 'AP', 'CANCELLED', 'CANCELED', 'POSTPONED', 'ABANDONED', 'SUSPENDED')`
        )
        .all() as any[];

      if (upcomingRows.length === 0) return 0;

      const existingRows = sqliteDb
        .prepare(
          `SELECT fixture_id, match_date, home_team, away_team
           FROM predictions`
        )
        .all() as Array<{ fixture_id: string; match_date: string; home_team: string; away_team: string }>;

      const existingIds = new Set<string>();
      const existingPairKeys = new Set<string>();
      const normKey = (name?: string) =>
        foldLatinAccents(String(name || ''))
          .toLowerCase()
          .replace(/[^a-z0-9]/g, '');

      for (const er of existingRows) {
        const fid = String(er.fixture_id || '').trim();
        if (fid) {
          existingIds.add(fid);
          existingIds.add(cleanFixtureId(fid));
        }
        const hk = normKey(er.home_team);
        const ak = normKey(er.away_team);
        const dStr = normalizeDateStr(er.match_date || '');
        if (hk && ak) {
          existingPairKeys.add(`${dStr}__${hk}__${ak}`);
          existingPairKeys.add(`__${hk}__${ak}`);
        }
      }

      const fixturesToSave: Fixture[] = [];
      for (const r of upcomingRows) {
        try {
          const parsedPred = r.prediction_json ? JSON.parse(r.prediction_json) : null;
          if (!parsedPred) continue;

          const rowId = String(r.id || '').trim();
          const cId = cleanFixtureId(rowId);
          if (existingIds.has(rowId) || (cId && existingIds.has(cId))) continue;

          const hk = normKey(r.home_team);
          const ak = normKey(r.away_team);
          const dStr = normalizeDateStr(r.match_date || '');
          if (hk && ak && (existingPairKeys.has(`${dStr}__${hk}__${ak}`) || existingPairKeys.has(`__${hk}__${ak}`))) {
            continue;
          }

          const score = r.score_json ? JSON.parse(r.score_json) : undefined;
          const markets = r.markets_json ? JSON.parse(r.markets_json) : undefined;
          const bestMarket = r.best_value_market_json ? JSON.parse(r.best_value_market_json) : undefined;
          const f: Fixture = {
            id: rowId,
            providerId: r.provider_id || (rowId.startsWith('mb_') ? 'MELBET' : 'FLASHSCORE'),
            league: String(r.league || 'ALL'),
            leagueName: r.league_name || r.league || 'Unknown League',
            leagueUrl: r.league_url || undefined,
            matchDate: normalizeDateStr(r.match_date || ''),
            kickOffTime: r.kick_off_time || 'TBD',
            timestamp: r.timestamp ? Number(r.timestamp) : undefined,
            homeTeam: r.home_team,
            awayTeam: r.away_team,
            homeBadge: r.home_badge || undefined,
            awayBadge: r.away_badge || undefined,
            stage: r.stage || undefined,
            status: r.status || 'SCHEDULED',
            score,
            prediction: parsedPred,
            markets,
            mostLikelyOutcome: bestMarket || parsedPred.mostLikelyOutcome,
          };
          fixturesToSave.push(f);
        } catch {}
      }

      if (fixturesToSave.length > 0) {
        this.savePredictionsSync(fixturesToSave, { quiet: true });
        console.log(`[PredictionsDB] Synced ${fixturesToSave.length} missing upcoming prediction(s) from upcoming_fixtures.`);
      }
      return fixturesToSave.length;
    } catch (err: any) {
      console.warn('[PredictionsDB] Notice syncing missing upcoming predictions:', err?.message);
      return 0;
    }
  }

  private backfillPredictionsFromUpcomingAndHistoryIfNeeded(): void {
    if (!isSqliteEnabled()) return;
    try {
      this.syncMissingUpcomingPredictionsFromUpcomingTable();

      const row = sqliteDb.prepare('SELECT COUNT(*) as cnt FROM predictions').get() as { cnt?: number } | undefined;
      const count = Number(row?.cnt || 0);
      if (count > 0) return;

      console.log('[PredictionsDB] Predictions table is empty. Backfilling from historical matches...');
      const histRows = sqliteDb.prepare('SELECT * FROM historical_matches LIMIT 500').all() as any[];
      const histFixtures: Fixture[] = [];
      for (const hr of histRows) {
        try {
          const homeGoals = Number(hr.fthg ?? hr.home_score);
          const awayGoals = Number(hr.ftag ?? hr.away_score);
          if (!Number.isFinite(homeGoals) || !Number.isFinite(awayGoals)) continue;
          const leagueCode = String(hr.div || hr.league || 'ALL');
          const score = hr.score_json ? JSON.parse(hr.score_json) : { home: homeGoals, away: awayGoals };
          const f: Fixture = {
            id: String(hr.id),
            providerId: hr.provider_id || 'FLASHSCORE',
            league: leagueCode,
            leagueName: hr.league_name || leagueCode,
            matchDate: normalizeDateStr(String(hr.match_date || '')),
            kickOffTime: hr.kick_off_time || 'FT',
            homeTeam: hr.home_team,
            awayTeam: hr.away_team,
            status: 'FINISHED',
            score,
            prediction: {
              homeWinProb: homeGoals > awayGoals ? 0.65 : homeGoals === awayGoals ? 0.3 : 0.1,
              drawProb: homeGoals === awayGoals ? 0.4 : 0.2,
              awayWinProb: homeGoals < awayGoals ? 0.65 : homeGoals === awayGoals ? 0.3 : 0.1,
              mostLikelyOutcome: {
                marketKey: '1X2' as any,
                probability: 0.6,
                selection: homeGoals > awayGoals ? 'Home Win' : homeGoals === awayGoals ? 'Draw' : 'Away Win',
                commentary: 'Historical match result',
              },
            } as any,
          };
          histFixtures.push(f);
        } catch {}
      }
      if (histFixtures.length > 0) {
        this.savePredictionsSync(histFixtures, { quiet: true });
        console.log(`[PredictionsDB] Successfully backfilled ${histFixtures.length} completed historical predictions.`);
      }
    } catch (err: any) {
      console.warn('[PredictionsDB] Notice during predictions backfill:', err?.message);
    }
  }

  async init(): Promise<void> {
    if (!isSqliteEnabled()) {
      this.isInitialized = false;
      this.stopAutoReconciliationScheduler();
      return;
    }
    if (this.isInitialized) return;

    try {
      this.backfillPredictionsFromUpcomingAndHistoryIfNeeded();
      await this.reconcileStaleMatches();
      this.enforceMinOddsFloorOnUpcomingPredictions();
      console.log('[PredictionsDB] Initialized unified SQLite prediction store and reconciled local match states.');
    } catch (err: any) {
      console.warn('[PredictionsDB] SQLite predictions initialization notice:', err?.message);
    }

    this.isInitialized = true;

    // Trigger background remote result reconciliation on app startup without blocking server boot
    if (isScrapingEnabled()) {
      void this.syncPendingPredictionResultsFromRemote(false).catch((err: any) => {
        console.warn('[PredictionsDB] Startup remote result sync notice:', err?.message);
      });
    }

    // Keep background FT reconciliation automated while Load Data & Scraping are active
    this.startAutoReconciliationScheduler();
  }

  public enforceMinOddsFloorOnUpcomingPredictions(): number {
    if (!isSqliteEnabled()) return 0;
    let updatedCount = 0;
    try {
      const activeSettings = getPersistedEngineSettings();
      const predRows = sqliteDb
        .prepare(`
          SELECT fixture_id, home_team, away_team, status, tip_key, tip_prob, full_fixture_json
          FROM predictions
          WHERE (match_state IS NULL OR LOWER(match_state) != 'completed')
            AND UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('FINISHED', 'FT', 'AET', 'AP', 'POSTPONED', 'CANCELLED', 'CANCELED')
        `)
        .all() as any[];

      const updatePredStmt = sqliteDb.prepare(`
        UPDATE predictions
        SET tip_key = ?, tip_name = ?, tip_prob = ?, full_fixture_json = ?
        WHERE fixture_id = ?
      `);

      const updatedFixturesForVe: Fixture[] = [];
      const applyPredUpdates = sqliteDb.transaction(() => {
        for (const r of predRows) {
          if (!r.full_fixture_json) continue;
          let f: Fixture;
          try {
            f = JSON.parse(r.full_fixture_json);
          } catch {
            continue;
          }
          const pred = f.prediction;
          if (!pred) continue;

          const oddsRef = f.marketOdds || pred.marketOdds;
          const mlo = f.mostLikelyOutcome || pred.mostLikelyOutcome;
          if (
            !hasMinOddsFloorViolation({
              mostLikelyOutcome: mlo,
              bestValueBet: pred.bestValueBet,
              markets: f.markets,
              oddsRef,
              fallbackTipKey: r.tip_key,
              fallbackTipProb: r.tip_prob,
            })
          ) {
            continue;
          }

          const calc = ApexEngine.calculateMarkets(
            pred,
            activeSettings,
            f.homeTeam || r.home_team,
            f.awayTeam || r.away_team,
            oddsRef
          );
          const nextTip = calc.mostLikelyOutcome;
          const nextFixture: Fixture = {
            ...f,
            markets: calc.markets,
            mostLikelyOutcome: nextTip,
            prediction: {
              ...pred,
              mostLikelyOutcome: nextTip,
              bestValueBet: calc.bestValueBet,
            },
          };
          const nextTipKey = nextTip?.marketKey || '';
          const nextTipName = nextTip?.selection || 'No Bet (>1.20)';
          const nextTipProb = Number(nextTip?.probability ?? 0);

          updatePredStmt.run(
            nextTipKey,
            nextTipName,
            nextTipProb,
            this.sanitizeFixtureForStorage(nextFixture),
            r.fixture_id
          );
          updatedFixturesForVe.push(nextFixture);
          updatedCount++;
        }
      });
      applyPredUpdates();

      const upcomingRows = sqliteDb
        .prepare(`
          SELECT id, home_team, away_team, status, prediction_json, markets_json, best_value_market_json, market_odds_json
          FROM upcoming_fixtures
          WHERE prediction_json IS NOT NULL
            AND UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('FINISHED', 'FT', 'AET', 'AP', 'POSTPONED', 'CANCELLED', 'CANCELED')
        `)
        .all() as any[];

      const updateUpcomingStmt = sqliteDb.prepare(`
        UPDATE upcoming_fixtures
        SET prediction_json = ?, markets_json = ?, best_value_market_json = ?
        WHERE id = ?
      `);

      const applyUpcomingUpdates = sqliteDb.transaction(() => {
        for (const ur of upcomingRows) {
          let pred: any;
          let markets: MarketOption[] | undefined;
          let bestMarket: any;
          let marketOdds: ScrapedMarketOdds | undefined;
          try {
            pred = ur.prediction_json ? JSON.parse(ur.prediction_json) : null;
            markets = ur.markets_json ? JSON.parse(ur.markets_json) : undefined;
            bestMarket = ur.best_value_market_json ? JSON.parse(ur.best_value_market_json) : undefined;
            marketOdds = ur.market_odds_json ? JSON.parse(ur.market_odds_json) : undefined;
          } catch {
            continue;
          }
          if (!pred) continue;

          const oddsRef = marketOdds || pred.marketOdds;
          const mlo = bestMarket || pred.mostLikelyOutcome;
          if (
            !hasMinOddsFloorViolation({
              mostLikelyOutcome: mlo,
              bestValueBet: pred.bestValueBet,
              markets,
              oddsRef,
            })
          ) {
            continue;
          }

          const calc = ApexEngine.calculateMarkets(
            pred,
            activeSettings,
            ur.home_team,
            ur.away_team,
            oddsRef
          );
          const { measurements: _pm, marketOdds: _pmo, mostLikelyOutcome: _pml, ...restPred } = {
            ...pred,
            bestValueBet: calc.bestValueBet,
          };
          updateUpcomingStmt.run(
            JSON.stringify(restPred),
            JSON.stringify(calc.markets),
            calc.mostLikelyOutcome ? JSON.stringify(calc.mostLikelyOutcome) : null,
            ur.id
          );
          updatedCount++;
        }
      });
      applyUpcomingUpdates();

      if (updatedFixturesForVe.length > 0) {
        try {
          valueEdgeDb.saveValueEdgeRecommendations(updatedFixturesForVe);
        } catch {}
      }
      if (updatedCount > 0) {
        notifyDbMutation('predictions');
        console.log(`[PredictionsDB] Enforced > 1.20 minimum odds floor across ${updatedCount} cached upcoming prediction record(s).`);
      }
    } catch (err: any) {
      console.warn('[PredictionsDB] Non-fatal notice enforcing >1.20 odds floor:', err?.message);
    }
    return updatedCount;
  }

  public hasPendingReconciliationCandidates(): boolean {
    if (!isSqliteEnabled()) return false;
    try {
      const todayStr = getRelativeDateStr(0);
      const rows = sqliteDb
        .prepare(`
          SELECT fixture_id, match_date, kick_off_time, status, match_state, home_score, away_score
          FROM predictions
          WHERE (home_score IS NULL OR away_score IS NULL OR UPPER(status) != 'FINISHED' OR match_state != 'completed')
            AND UPPER(status) NOT IN ('POSTPONED', 'CANCELLED')
            AND (match_date <= ? OR UPPER(status) = 'LIVE' OR UPPER(kick_off_time) = 'FT')
          LIMIT 50
        `)
        .all(todayStr) as any[];

      return rows.some((r) => this.isRowReadyForResultCheck(r));
    } catch {
      return false;
    }
  }

  public startAutoReconciliationScheduler(intervalMs = 5 * 60 * 1000): void {
    if (this.autoReconcileTimer) return;

    if (!this.unregisterCloseHook) {
      this.unregisterCloseHook = registerSqliteCloseHook(() => {
        this.stopAutoReconciliationScheduler();
      });
    }

    const safeInterval = Math.max(30_000, intervalMs);
    this.autoReconcileTimer = setInterval(() => {
      if (!isSqliteEnabled() || !isScrapingEnabled()) return;
      if (!this.hasPendingReconciliationCandidates()) return;
      void this.syncPendingPredictionResultsFromRemote(false).catch((err: any) => {
        console.warn('[PredictionsDB] Scheduled background FT reconciliation notice:', err?.message);
      });
    }, safeInterval);

    if (typeof this.autoReconcileTimer.unref === 'function') {
      this.autoReconcileTimer.unref();
    }
  }

  public stopAutoReconciliationScheduler(): void {
    if (this.autoReconcileTimer) {
      clearInterval(this.autoReconcileTimer);
      this.autoReconcileTimer = null;
    }
    this.cachedLeagueAccuracies = null;
    this.isInitialized = false;
  }

  private sanitizeFixtureForStorage(f: Fixture): string {
    const validOdds = f.marketOdds?.provider === 'MELBET' ? f.marketOdds : undefined;
    const validPredOdds = f.prediction?.marketOdds?.provider === 'MELBET' ? f.prediction.marketOdds : validOdds;
    const resolvedMeasurements = f.prediction?.measurements || f.measurements;

    // De-duplicate nested objects (marketOdds, mostLikelyOutcome, measurements, h2hMatches) before persisting
    let leanPrediction: any = undefined;
    if (f.prediction) {
      const { marketOdds: _mo, mostLikelyOutcome: _mlo, ...restPred } = f.prediction;
      leanPrediction = {
        ...restPred,
        measurements: resolvedMeasurements,
      };
    }

    const trimStats = (stats: any) =>
      stats && Array.isArray(stats.recentMatches) && stats.recentMatches.length > 15
        ? { ...stats, recentMatches: stats.recentMatches.slice(0, 15) }
        : stats;

    const lean: any = {
      ...f,
      marketOdds: validOdds || validPredOdds,
      homeStats: trimStats(f.homeStats),
      awayStats: trimStats(f.awayStats),
      // Top-level measurements & h2hMatches already live inside prediction.measurements(.h2h.recentH2H)
      measurements: undefined,
      h2hMatches:
        resolvedMeasurements?.h2h?.recentH2H && resolvedMeasurements.h2h.recentH2H.length > 0
          ? undefined
          : f.h2hMatches,
      prediction: leanPrediction,
    };
    return JSON.stringify(lean);
  }

  private hydrateFixtureFromRow(row: any): Fixture {
    let parsed: any = null;
    if (row?.full_fixture_json && typeof row.full_fixture_json === 'string') {
      try {
        parsed = JSON.parse(row.full_fixture_json);
      } catch {}
    }

    const fixtureId = String(parsed?.id || row?.fixture_id || '').trim();
    const inferredProvider =
      parsed?.providerId ||
      (fixtureId.startsWith('mb_') ? 'MELBET' : 'FLASHSCORE');

    const fixture: Fixture = parsed && typeof parsed === 'object'
      ? parsed
      : {
          id: fixtureId,
          providerId: inferredProvider,
          league: String(row?.league || 'ALL'),
          leagueName: String(row?.league_name || row?.league || 'Unknown League'),
          stage: row?.stage ? String(row.stage) : undefined,
          matchDate: normalizeDateStr(String(row?.match_date || '')),
          kickOffTime: String(row?.kick_off_time || 'TBD'),
          homeTeam: String(row?.home_team || ''),
          awayTeam: String(row?.away_team || ''),
          homeBadge: row?.home_badge ? String(row.home_badge) : undefined,
          awayBadge: row?.away_badge ? String(row.away_badge) : undefined,
          status: (row?.status as any) || 'SCHEDULED',
        };

    if (!fixture.id && fixtureId) fixture.id = fixtureId;
    if (!fixture.providerId) fixture.providerId = inferredProvider;
    if (!fixture.league && row?.league) fixture.league = String(row.league);
    if (!fixture.leagueName && (row?.league_name || row?.league)) {
      fixture.leagueName = String(row.league_name || row.league);
    }
    if (!fixture.stage && row?.stage) fixture.stage = String(row.stage);
    if (!fixture.matchDate && row?.match_date) {
      fixture.matchDate = normalizeDateStr(String(row.match_date));
    } else if (fixture.matchDate) {
      fixture.matchDate = normalizeDateStr(String(fixture.matchDate));
    }
    if (!fixture.kickOffTime && row?.kick_off_time) fixture.kickOffTime = String(row.kick_off_time);
    if (!fixture.homeTeam && row?.home_team) fixture.homeTeam = String(row.home_team);
    if (!fixture.awayTeam && row?.away_team) fixture.awayTeam = String(row.away_team);
    if (!fixture.homeBadge && row?.home_badge) fixture.homeBadge = String(row.home_badge);
    if (!fixture.awayBadge && row?.away_badge) fixture.awayBadge = String(row.away_badge);

    // Reconstruct or enrich prediction from scalar columns whenever JSON prediction is missing or partial
    const hasScalarProbs =
      (row?.home_win_prob !== null && row?.home_win_prob !== undefined) ||
      (row?.draw_prob !== null && row?.draw_prob !== undefined) ||
      (row?.away_win_prob !== null && row?.away_win_prob !== undefined) ||
      (row?.over25_prob !== null && row?.over25_prob !== undefined) ||
      (row?.btts_prob !== null && row?.btts_prob !== undefined) ||
      (row?.tip_prob !== null && row?.tip_prob !== undefined);

    if (!fixture.prediction && hasScalarProbs) {
      const hw = Number(row?.home_win_prob ?? 0);
      const dr = Number(row?.draw_prob ?? 0);
      const aw = Number(row?.away_win_prob ?? 0);
      const o15 = Number(row?.over15_prob ?? 0);
      const o25 = Number(row?.over25_prob ?? 0);
      const o35 = Number(row?.over35_prob ?? 0);
      const btts = Number(row?.btts_prob ?? 0);
      const tipKey = row?.tip_key ? String(row.tip_key) : undefined;
      const tipName = row?.tip_name ? String(row.tip_name) : undefined;
      const tipProb = row?.tip_prob !== null && row?.tip_prob !== undefined ? Number(row.tip_prob) : undefined;

      fixture.prediction = {
        homeXG: Number(row?.home_xg ?? 0),
        awayXG: Number(row?.away_xg ?? 0),
        homeWinProb: hw,
        drawProb: dr,
        awayWinProb: aw,
        over15Prob: o15,
        over25Prob: o25,
        over35Prob: o35,
        bttsProb: btts,
        ...(tipKey
          ? {
              mostLikelyOutcome: {
                marketKey: tipKey as any,
                selection: tipName || tipKey,
                probability: Number.isFinite(tipProb) ? Number(tipProb) : Math.max(hw, dr, aw),
              },
            }
          : {}),
      } as any;
    } else if (fixture.prediction) {
      if (fixture.prediction.homeXG === undefined && row?.home_xg !== null && row?.home_xg !== undefined) {
        fixture.prediction.homeXG = Number(row.home_xg);
      }
      if (fixture.prediction.awayXG === undefined && row?.away_xg !== null && row?.away_xg !== undefined) {
        fixture.prediction.awayXG = Number(row.away_xg);
      }
      if (fixture.prediction.homeWinProb === undefined && row?.home_win_prob !== null && row?.home_win_prob !== undefined) {
        fixture.prediction.homeWinProb = Number(row.home_win_prob);
      }
      if (fixture.prediction.drawProb === undefined && row?.draw_prob !== null && row?.draw_prob !== undefined) {
        fixture.prediction.drawProb = Number(row.draw_prob);
      }
      if (fixture.prediction.awayWinProb === undefined && row?.away_win_prob !== null && row?.away_win_prob !== undefined) {
        fixture.prediction.awayWinProb = Number(row.away_win_prob);
      }
      if (fixture.prediction.over15Prob === undefined && row?.over15_prob !== null && row?.over15_prob !== undefined) {
        fixture.prediction.over15Prob = Number(row.over15_prob);
      }
      if (fixture.prediction.over25Prob === undefined && row?.over25_prob !== null && row?.over25_prob !== undefined) {
        fixture.prediction.over25Prob = Number(row.over25_prob);
      }
      if (fixture.prediction.over35Prob === undefined && row?.over35_prob !== null && row?.over35_prob !== undefined) {
        fixture.prediction.over35Prob = Number(row.over35_prob);
      }
      if (fixture.prediction.bttsProb === undefined && row?.btts_prob !== null && row?.btts_prob !== undefined) {
        fixture.prediction.bttsProb = Number(row.btts_prob);
      }
    }

    if (fixture.marketOdds && fixture.marketOdds.provider !== 'MELBET') {
      fixture.marketOdds = undefined;
    }
    if (fixture.prediction) {
      if (fixture.prediction.marketOdds && fixture.prediction.marketOdds.provider !== 'MELBET') {
        fixture.prediction.marketOdds = undefined;
      }
      if (!fixture.prediction.marketOdds && fixture.marketOdds) {
        fixture.prediction.marketOdds = fixture.marketOdds;
      }
      if (!fixture.prediction.mostLikelyOutcome && fixture.mostLikelyOutcome) {
        fixture.prediction.mostLikelyOutcome = fixture.mostLikelyOutcome;
      }
      if (!fixture.measurements && fixture.prediction.measurements) {
        fixture.measurements = fixture.prediction.measurements;
      }
    }
    if (!fixture.h2hMatches && fixture.measurements?.h2h?.recentH2H) {
      fixture.h2hMatches = fixture.measurements.h2h.recentH2H;
    }
    if (row?.status) {
      fixture.status = row.status;
    }
    if (row?.kick_off_time) {
      fixture.kickOffTime = row.kick_off_time;
    }
    if (
      row?.home_score !== null &&
      row?.home_score !== undefined &&
      row?.away_score !== null &&
      row?.away_score !== undefined
    ) {
      fixture.score = {
        home: Number(row.home_score),
        away: Number(row.away_score),
      };
    }
    if (String(row?.match_state || '').toLowerCase() === 'completed') {
      (fixture as any).match_state = 'completed';
    }
    return fixture;
  }

  savePredictionsSync(fixtures: Fixture[], options?: { quiet?: boolean }): void {
    if (!isSqliteEnabled() || !fixtures || fixtures.length === 0) return;

    try {
      const stmt = sqliteDb.prepare(`
        INSERT INTO predictions (
          fixture_id, league, league_name, stage, match_date, kick_off_time,
          home_team, away_team, home_badge, away_badge, status, match_state,
          home_score, away_score,
          home_xg, away_xg, home_win_prob, draw_prob, away_win_prob,
          over15_prob, over25_prob, over35_prob, btts_prob,
          tip_key, tip_name, tip_prob, full_fixture_json, predicted_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?
        )
        ON CONFLICT(fixture_id) DO UPDATE SET
          league = excluded.league,
          league_name = excluded.league_name,
          stage = excluded.stage,
          match_date = excluded.match_date,
          kick_off_time = excluded.kick_off_time,
          home_team = excluded.home_team,
          away_team = excluded.away_team,
          home_badge = COALESCE(excluded.home_badge, predictions.home_badge),
          away_badge = COALESCE(excluded.away_badge, predictions.away_badge),
          status = excluded.status,
          match_state = excluded.match_state,
          home_score = COALESCE(excluded.home_score, predictions.home_score),
          away_score = COALESCE(excluded.away_score, predictions.away_score),
          home_xg = excluded.home_xg,
          away_xg = excluded.away_xg,
          home_win_prob = excluded.home_win_prob,
          draw_prob = excluded.draw_prob,
          away_win_prob = excluded.away_win_prob,
          over15_prob = excluded.over15_prob,
          over25_prob = excluded.over25_prob,
          over35_prob = excluded.over35_prob,
          btts_prob = excluded.btts_prob,
          tip_key = excluded.tip_key,
          tip_name = excluded.tip_name,
          tip_prob = excluded.tip_prob,
          full_fixture_json = excluded.full_fixture_json,
          predicted_at = excluded.predicted_at
        WHERE (predictions.match_state IS NULL OR predictions.match_state != 'completed')
          AND UPPER(COALESCE(predictions.status, '')) NOT IN ('FINISHED', 'POSTPONED', 'CANCELLED', 'LIVE')
      `);

      const activeSettings = getPersistedEngineSettings();
      const now = new Date().toISOString();
      let hasCompletedSaved = false;
      const insertMany = sqliteDb.transaction((rows: Fixture[]) => {
        let savedCount = 0;
        for (const f of rows) {
          try {
            // STRICT VALIDATION: Never save a prediction record if the prediction object itself is missing
            if (!f.prediction) continue;
            if (isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) {
              continue;
            }

            const statusUpper = String(f.status || 'SCHEDULED').toUpperCase();
            const isFin =
              statusUpper === 'FINISHED' ||
              statusUpper === 'POSTPONED' ||
              statusUpper === 'CANCELLED' ||
              (f as any).match_state === 'completed' ||
              f.kickOffTime === 'FT';
            const state = isFin ? 'completed' : 'upcoming';
            if (state === 'completed') {
              hasCompletedSaved = true;
            }

            const pred = f.prediction;
            let resolvedMarkets = f.markets;
            let bestTip = f.mostLikelyOutcome || pred.mostLikelyOutcome;
            const oddsRef = f.marketOdds || pred.marketOdds;
            const violatesFloor =
              state !== 'completed' &&
              hasMinOddsFloorViolation({
                mostLikelyOutcome: bestTip,
                bestValueBet: pred.bestValueBet,
                markets: resolvedMarkets,
                oddsRef,
              });

            let effectiveBestValueBet = pred.bestValueBet;
            if (!resolvedMarkets || resolvedMarkets.length === 0 || !bestTip || violatesFloor) {
              const calc = ApexEngine.calculateMarkets(
                pred,
                activeSettings,
                f.homeTeam,
                f.awayTeam,
                oddsRef
              );
              if (!resolvedMarkets || resolvedMarkets.length === 0 || violatesFloor) {
                resolvedMarkets = calc.markets;
              }
              if (!bestTip || violatesFloor) {
                bestTip = calc.mostLikelyOutcome;
              }
              if (violatesFloor) {
                effectiveBestValueBet = calc.bestValueBet;
              }
            }

            // Determine authoritative tip key/name/prob across all markets including combo markets
            const hw = Number(pred.homeWinProb ?? 0);
            const dr = Number(pred.drawProb ?? 0);
            const aw = Number(pred.awayWinProb ?? 0);

            let tipKey = bestTip?.marketKey || '';
            let tipName = (bestTip as any)?.selection || bestTip?.marketKey || '';
            let tipProb = Number(bestTip?.probability ?? 0);

            if (!tipKey && (hw > 0 || dr > 0 || aw > 0)) {
              const oneX2Cands = [
                { key: 'HOME_WIN', name: `${f.homeTeam} Win`, prob: hw },
                { key: 'AWAY_WIN', name: `${f.awayTeam} Win`, prob: aw },
                { key: 'DRAW', name: 'Draw', prob: dr },
              ]
                .filter((c) => c.prob > 0 && (state === 'completed' || isAboveMinRecommendationOdds(c.prob, extractMelbetOddFromScraped(c.key, oddsRef))))
                .sort((a, b) => b.prob - a.prob);
              if (oneX2Cands.length > 0) {
                tipKey = oneX2Cands[0].key;
                tipName = oneX2Cands[0].name;
                tipProb = oneX2Cands[0].prob;
              }
            }
            if (!tipKey) {
              tipKey = '';
              tipName = 'No Bet (>1.20)';
              tipProb = 0;
            }

            const fixtureToStore: Fixture = {
              ...f,
              markets: resolvedMarkets,
              mostLikelyOutcome: bestTip,
              prediction: {
                ...pred,
                mostLikelyOutcome: bestTip || undefined,
                bestValueBet: effectiveBestValueBet,
              },
            };

            stmt.run(
              f.id,
              f.league || 'ALL',
              f.leagueName || f.league || 'Unknown League',
              f.stage || null,
              normalizeDateStr(f.matchDate),
              f.kickOffTime || 'TBD',
              f.homeTeam,
              f.awayTeam,
              f.homeBadge || null,
              f.awayBadge || null,
              f.status || 'SCHEDULED',
              state,
              f.score?.home ?? null,
              f.score?.away ?? null,
              pred.homeXG ?? null,
              pred.awayXG ?? null,
              pred.homeWinProb ?? null,
              pred.drawProb ?? null,
              pred.awayWinProb ?? null,
              pred.over15Prob ?? null,
              pred.over25Prob ?? null,
              pred.over35Prob ?? null,
              pred.bttsProb ?? null,
              tipKey,
              tipName,
              tipProb,
              this.sanitizeFixtureForStorage(fixtureToStore),
              now
            );
            savedCount++;
          } catch (rowErr: any) {
            console.warn(`[PredictionsDB] Failed to save fixture ${f.id} (${f.homeTeam} vs ${f.awayTeam}):`, rowErr?.message);
          }
        }
        if (savedCount > 0 && !options?.quiet) {
          console.log(`[PredictionsDB] Successfully saved ${savedCount}/${rows.length} manual unified predictions to SQLite.`);
        }
      });

      insertMany(fixtures);
      try {
        valueEdgeDb.saveValueEdgeRecommendations(fixtures);
      } catch (veErr: any) {
        console.warn('[PredictionsDB] Non-fatal value edge persistence notice:', veErr?.message);
      }
      this.cachedLeagueAccuracies = null;
      if (hasCompletedSaved) {
        this.recomputeAndPersistLeagueRankings();
        notifyDbMutation('history');
      } else {
        notifyDbMutation('predictions');
      }
    } catch (err: any) {
      console.error('[PredictionsDB] Error persisting predictions to SQLite:', err?.message);
      throw err;
    }
  }

  getPredictions(filters?: {
    league?: string;
    date?: string;
    dateFilter?: string;
    unstartedOnly?: boolean;
    state?: 'upcoming' | 'completed' | 'all';
    skipSort?: boolean;
    limit?: number;
    skipFullFixtureJson?: boolean;
  }): Fixture[] {
    if (!isSqliteEnabled()) return [];
    try {
      const stateFilter = filters?.state || 'upcoming';
      const jsonCol = filters?.skipFullFixtureJson ? '' : ', full_fixture_json';
      let query = `
        SELECT fixture_id, league, league_name, stage, match_date, kick_off_time,
               home_team, away_team, home_badge, away_badge, status, match_state,
               home_score, away_score, home_xg, away_xg,
               home_win_prob, draw_prob, away_win_prob,
               over15_prob, over25_prob, over35_prob, btts_prob,
               tip_key, tip_name, tip_prob${jsonCol}
        FROM predictions
      `;
      const params: any[] = [];
      const whereClauses: string[] = [];

      if (stateFilter === 'upcoming') {
        whereClauses.push(
          "(match_state IS NULL OR LOWER(match_state) != 'completed') AND UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('FINISHED', 'FT', 'AET', 'AP', 'CANCELLED', 'CANCELED', 'POSTPONED', 'ABANDONED', 'SUSPENDED')"
        );
      } else if (stateFilter === 'completed') {
        whereClauses.push("LOWER(COALESCE(match_state, '')) = 'completed'");
      }

      if (filters?.league && filters.league !== 'ALL') {
        whereClauses.push('UPPER(league) = ?');
        params.push(filters.league.toUpperCase());
      }

      if (filters?.date) {
        whereClauses.push('match_date = ?');
        params.push(normalizeDateStr(filters.date));
      } else if (filters?.dateFilter && filters.dateFilter !== 'ALL') {
        const resolved = resolveDateFilter(filters.dateFilter);
        if (resolved.kind === 'SINGLE') {
          whereClauses.push('match_date = ?');
          params.push(resolved.targetDate);
        } else if (resolved.kind === 'RANGE') {
          whereClauses.push('match_date >= ? AND match_date <= ?');
          params.push(resolved.startDate, resolved.endDate);
        }
      }

      if (whereClauses.length > 0) {
        query += ' WHERE ' + whereClauses.join(' AND ');
      }

      if (filters?.limit && Number.isFinite(filters.limit) && filters.limit > 0) {
        if (stateFilter === 'completed') {
          query += ' ORDER BY match_date DESC, kick_off_time DESC';
        }
        query += ` LIMIT ${Math.floor(filters.limit)}`;
      }

      const rows = sqliteDb.prepare(query).all(...params) as any[];
      let fixtures: Fixture[] = [];
      for (const r of rows) {
        try {
          const f = this.hydrateFixtureFromRow(r);
          if (!f.homeTeam || !f.awayTeam) continue;
          if (!f.prediction && (!f.markets || f.markets.length === 0)) continue;
          if (isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) {
            continue;
          }
          fixtures.push(f);
        } catch {}
      }

      if (filters?.unstartedOnly) {
        fixtures = fixtures.filter((f) => !isMatchStarted(f));
      }

      if (!filters?.skipSort) {
        sortFixturesByPopularityInPlace(fixtures);
      }

      return fixtures;
    } catch (err: any) {
      console.error('[PredictionsDB] Error getting predictions:', err?.message);
      return [];
    }
  }

  getPredictionsPaginated(filters?: {
    league?: string;
    date?: string;
    dateFilter?: string;
    search?: string;
    state?: 'upcoming' | 'completed' | 'all';
    page?: number;
    pageSize?: number;
    skipFullFixtureJson?: boolean;
  }): { fixtures: Fixture[]; totalCount: number; page: number; pageSize: number; totalPages: number } {
    const page = Math.max(1, Math.floor(Number(filters?.page) || 1));
    const pageSize = Math.max(1, Math.min(200, Math.floor(Number(filters?.pageSize) || 50)));
    if (!isSqliteEnabled()) {
      return { fixtures: [], totalCount: 0, page, pageSize, totalPages: 1 };
    }
    try {
      const stateFilter = filters?.state || 'completed';
      const whereClauses: string[] = [];
      const params: any[] = [];

      if (stateFilter === 'upcoming') {
        whereClauses.push(
          "(match_state IS NULL OR LOWER(match_state) != 'completed') AND UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('FINISHED', 'FT', 'AET', 'AP', 'CANCELLED', 'CANCELED', 'POSTPONED', 'ABANDONED', 'SUSPENDED')"
        );
      } else if (stateFilter === 'completed') {
        whereClauses.push("LOWER(COALESCE(match_state, '')) = 'completed'");
      }

      if (filters?.league && filters.league !== 'ALL') {
        whereClauses.push('UPPER(league) = ?');
        params.push(filters.league.toUpperCase());
      }

      if (filters?.date) {
        whereClauses.push('match_date = ?');
        params.push(normalizeDateStr(filters.date));
      } else if (filters?.dateFilter && filters.dateFilter !== 'ALL') {
        const resolved = resolveDateFilter(filters.dateFilter);
        if (resolved.kind === 'SINGLE') {
          whereClauses.push('match_date = ?');
          params.push(resolved.targetDate);
        } else if (resolved.kind === 'RANGE') {
          whereClauses.push('match_date >= ? AND match_date <= ?');
          params.push(resolved.startDate, resolved.endDate);
        }
      }

      const trimmedSearch = String(filters?.search || '').trim().toLowerCase();
      if (trimmedSearch) {
        const pat = `%${trimmedSearch}%`;
        whereClauses.push('(LOWER(home_team) LIKE ? OR LOWER(away_team) LIKE ? OR LOWER(COALESCE(league_name, \'\')) LIKE ?)');
        params.push(pat, pat, pat);
      }

      const whereSql = whereClauses.length > 0 ? ' WHERE ' + whereClauses.join(' AND ') : '';
      const countRow = sqliteDb
        .prepare(`SELECT COUNT(*) AS cnt FROM predictions${whereSql}`)
        .get(...params) as { cnt: number };
      const totalCount = Number(countRow?.cnt || 0);
      const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
      const safePage = Math.min(page, totalPages);
      const offset = (safePage - 1) * pageSize;

      const jsonCol = filters?.skipFullFixtureJson ? '' : ', full_fixture_json';
      const orderSql =
        stateFilter === 'completed'
          ? ' ORDER BY match_date DESC, kick_off_time DESC'
          : ' ORDER BY match_date ASC, kick_off_time ASC';
      const rows = sqliteDb
        .prepare(
          `SELECT fixture_id, league, league_name, stage, match_date, kick_off_time,
                  home_team, away_team, home_badge, away_badge, status, match_state,
                  home_score, away_score, home_xg, away_xg,
                  home_win_prob, draw_prob, away_win_prob,
                  over15_prob, over25_prob, over35_prob, btts_prob,
                  tip_key, tip_name, tip_prob${jsonCol}
           FROM predictions${whereSql}${orderSql}
           LIMIT ? OFFSET ?`
        )
        .all(...params, pageSize, offset) as any[];

      const fixtures: Fixture[] = [];
      for (const r of rows) {
        try {
          const f = this.hydrateFixtureFromRow(r);
          if (!f.homeTeam || !f.awayTeam) continue;
          if (!f.prediction && (!f.markets || f.markets.length === 0)) continue;
          if (isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) {
            continue;
          }
          fixtures.push(f);
        } catch {}
      }
      return { fixtures, totalCount, page: safePage, pageSize, totalPages };
    } catch (err: any) {
      console.error('[PredictionsDB] Error paginating predictions:', err?.message);
      return { fixtures: [], totalCount: 0, page, pageSize, totalPages: 1 };
    }
  }

  async getPredictionsAsync(filters?: {
    league?: string;
    date?: string;
    dateFilter?: string;
    unstartedOnly?: boolean;
    state?: 'upcoming' | 'completed' | 'all';
    skipSort?: boolean;
    limit?: number;
    skipFullFixtureJson?: boolean;
  }): Promise<Fixture[]> {
    return this.getPredictions(filters);
  }

  /**
   * Projected index-only query loading ONLY active non-completed predictions and omitting
   * heavy detail blobs (stats, measurements, H2H) after extracting scalar prediction & markets.
   * Also reconstructs predictions from scalar columns when full_fixture_json is missing.
   */
  getUpcomingPredictionsForIndex(): Fixture[] {
    if (!isSqliteEnabled()) return [];
    try {
      const rows = sqliteDb
        .prepare(
          `SELECT fixture_id, league, league_name, stage, match_date, kick_off_time,
                  home_team, away_team, home_badge, away_badge, status, match_state,
                  home_score, away_score, home_xg, away_xg,
                  home_win_prob, draw_prob, away_win_prob,
                  over15_prob, over25_prob, over35_prob, btts_prob,
                  tip_key, tip_name, tip_prob, full_fixture_json
           FROM predictions
           WHERE (match_state IS NULL OR LOWER(match_state) != 'completed')
             AND UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('FINISHED', 'FT', 'AET', 'AP', 'CANCELLED', 'CANCELED', 'POSTPONED', 'ABANDONED', 'SUSPENDED')`
        )
        .all() as any[];

      const fixtures: Fixture[] = [];
      for (const r of rows) {
        try {
          const f = this.hydrateFixtureFromRow(r);
          if (!f.homeTeam || !f.awayTeam) continue;
          if (!f.prediction && (!f.markets || f.markets.length === 0)) continue;
          if (isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) {
            continue;
          }
          // Strip heavy historical detail arrays before passing into worker index builder
          f.homeStats = undefined;
          f.awayStats = undefined;
          f.measurements = undefined;
          f.h2hMatches = undefined;
          f.information = undefined;
          f.statistics = undefined;
          if (f.prediction) {
            f.prediction.measurements = undefined;
          }
          fixtures.push(f);
        } catch {}
      }
      return fixtures;
    } catch (err: any) {
      console.error('[PredictionsDB] Error getting projected upcoming predictions:', err?.message);
      return [];
    }
  }

  getPredictionById(fixtureId: string): Fixture | null {
    if (!isSqliteEnabled() || !fixtureId) return null;
    const universalCleanId = cleanFixtureId(fixtureId);
    const idVariants = Array.from(
      new Set(
        [
          fixtureId,
          universalCleanId,
          `fs_${universalCleanId}`,
          `mb_${universalCleanId}`,
          `hist_${universalCleanId}`,
          `fs_hist_${universalCleanId}`,
          `scraped_${universalCleanId}`,
        ].filter(Boolean)
      )
    );
    const placeholders = idVariants.map(() => '?').join(', ');

    try {
      const row = sqliteDb.prepare(`
        SELECT fixture_id, league, league_name, stage, match_date, kick_off_time,
               home_team, away_team, home_badge, away_badge, status, match_state,
               home_score, away_score, home_xg, away_xg,
               home_win_prob, draw_prob, away_win_prob,
               over15_prob, over25_prob, over35_prob, btts_prob,
               tip_key, tip_name, tip_prob, full_fixture_json
        FROM predictions
        WHERE fixture_id IN (${placeholders})
        LIMIT 1
      `).get(...idVariants) as any;

      if (row) {
        const hydrated = this.hydrateFixtureFromRow(row);
        if (isSimulationLeague(hydrated.league, hydrated.leagueName, undefined, hydrated.leagueUrl, hydrated.stage, hydrated.homeTeam, hydrated.awayTeam)) {
          return null;
        }
        return hydrated;
      }
    } catch (err: any) {
      console.error('[PredictionsDB] Error getting prediction by ID:', err?.message);
    }

    return null;
  }

  getPredictionsByIds(fixtureIds: string[]): Map<string, Fixture> {
    const result = new Map<string, Fixture>();
    if (!isSqliteEnabled() || !fixtureIds || fixtureIds.length === 0) return result;

    try {
      const candidateIds = new Set<string>();
      for (const rawId of fixtureIds) {
        if (!rawId) continue;
        const cId = cleanFixtureId(rawId);
        candidateIds.add(rawId);
        if (cId) {
          candidateIds.add(cId);
          candidateIds.add(`fs_${cId}`);
          candidateIds.add(`mb_${cId}`);
          candidateIds.add(`hist_${cId}`);
          candidateIds.add(`fs_hist_${cId}`);
          candidateIds.add(`scraped_${cId}`);
        }
      }

      const idList = Array.from(candidateIds);
      const CHUNK_SIZE = 400;
      for (let i = 0; i < idList.length; i += CHUNK_SIZE) {
        const chunk = idList.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = sqliteDb
          .prepare(
            `SELECT fixture_id, league, league_name, stage, match_date, kick_off_time,
                    home_team, away_team, home_badge, away_badge, status, match_state,
                    home_score, away_score, home_xg, away_xg,
                    home_win_prob, draw_prob, away_win_prob,
                    over15_prob, over25_prob, over35_prob, btts_prob,
                    tip_key, tip_name, tip_prob, full_fixture_json
             FROM predictions
             WHERE fixture_id IN (${placeholders})`
          )
          .all(...chunk) as any[];

        for (const row of rows) {
          const hydrated = this.hydrateFixtureFromRow(row);
          if (!hydrated.homeTeam || !hydrated.awayTeam) continue;
          if (!hydrated.prediction && (!hydrated.markets || hydrated.markets.length === 0)) continue;
          if (isSimulationLeague(hydrated.league, hydrated.leagueName, undefined, hydrated.leagueUrl, hydrated.stage, hydrated.homeTeam, hydrated.awayTeam)) {
            continue;
          }
          const key = String(row.fixture_id);
          const cKey = cleanFixtureId(key);
          result.set(key, hydrated);
          if (cKey) {
            result.set(cKey, hydrated);
            result.set(`fs_${cKey}`, hydrated);
            result.set(`mb_${cKey}`, hydrated);
          }
        }
      }
    } catch (err: any) {
      console.error('[PredictionsDB] Error batch-loading predictions by IDs:', err?.message);
    }

    return result;
  }

  /**
   * Resolves a stored pre-match prediction by team pair (using Latin-accent folding and
   * category-safe resolveFixtureAlignment) across +/- 2 UTC days or most recent predictions.
   */
  findPredictionByTeams(homeTeam?: string, awayTeam?: string, matchDate?: string): Fixture | null {
    if (!isSqliteEnabled() || !homeTeam || !awayTeam) return null;

    try {
      const cols = `fixture_id, league, league_name, stage, match_date, kick_off_time,
                    home_team, away_team, home_badge, away_badge, status, match_state,
                    home_score, away_score, home_xg, away_xg,
                    home_win_prob, draw_prob, away_win_prob,
                    over15_prob, over25_prob, over35_prob, btts_prob,
                    tip_key, tip_name, tip_prob, full_fixture_json`;

      const targetDate = matchDate ? normalizeDateStr(matchDate) : '';
      let rows: any[] = [];
      if (targetDate && /^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
        const base = new Date(`${targetDate}T12:00:00Z`);
        const windowDates = isNaN(base.getTime())
          ? [targetDate]
          : [
              getUtcDateStr(-2, base),
              getUtcDateStr(-1, base),
              targetDate,
              getUtcDateStr(1, base),
              getUtcDateStr(2, base),
            ];
        const placeholders = windowDates.map(() => '?').join(', ');
        rows = sqliteDb
          .prepare(
            `SELECT ${cols}
             FROM predictions
             WHERE match_date IN (${placeholders})
               AND UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('CANCELLED', 'CANCELED', 'POSTPONED')
             ORDER BY CASE WHEN LOWER(COALESCE(match_state, 'upcoming')) != 'completed' THEN 0 ELSE 1 END,
                      predicted_at DESC`
          )
          .all(...windowDates) as any[];
      }

      if (rows.length === 0) {
        rows = sqliteDb
          .prepare(
            `SELECT ${cols}
             FROM predictions
             WHERE UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('CANCELLED', 'CANCELED', 'POSTPONED')
             ORDER BY CASE WHEN LOWER(COALESCE(match_state, 'upcoming')) != 'completed' THEN 0 ELSE 1 END,
                      match_date DESC, predicted_at DESC
             LIMIT 600`
          )
          .all() as any[];
      }

      let bestRow: any | null = null;
      let bestRank = -1;

      for (const r of rows) {
        const align = resolveFixtureAlignment(homeTeam, awayTeam, r.home_team, r.away_team);
        if (!align.matched || !align.isHomeFixture) continue;

        const hScore = teamMatchScore(homeTeam, r.home_team);
        const aScore = teamMatchScore(awayTeam, r.away_team);
        if (hScore < 80 || aScore < 80) continue;

        const isUpcoming = String(r.match_state || '').toLowerCase() !== 'completed';
        const hasBlob = Boolean(r.full_fixture_json);
        const dateBonus = targetDate && normalizeDateStr(r.match_date || '') === targetDate ? 30 : 0;
        const rank = hScore + aScore + (isUpcoming ? 40 : 0) + (hasBlob ? 15 : 0) + dateBonus;
        if (rank > bestRank) {
          bestRank = rank;
          bestRow = r;
        }
      }

      if (!bestRow) return null;
      const hydrated = this.hydrateFixtureFromRow(bestRow);
      if (!hydrated.prediction && (!hydrated.markets || hydrated.markets.length === 0)) {
        return null;
      }
      if (isSimulationLeague(hydrated.league, hydrated.leagueName, undefined, hydrated.leagueUrl, hydrated.stage, hydrated.homeTeam, hydrated.awayTeam)) {
        return null;
      }
      return hydrated;
    } catch (err: any) {
      console.error('[PredictionsDB] Error finding prediction by teams:', err?.message);
      return null;
    }
  }

  /**
   * Batch-resolves pre-predicted fixtures from SQLite for a list of live matches
   * using both ID matching and fuzzy team-pair alignment across +/- 2 UTC days.
   */
  findPredictionsForLiveMatches(
    matches: Array<{ fixtureId: string; homeTeam: string; awayTeam: string; matchDate?: string }>
  ): Map<string, Fixture> {
    const result = new Map<string, Fixture>();
    if (!isSqliteEnabled() || !matches || matches.length === 0) return result;

    try {
      const idMatches = this.getPredictionsByIds(matches.map((m) => m.fixtureId).filter(Boolean));
      const unmatched: typeof matches = [];

      for (const m of matches) {
        const cleanId = cleanFixtureId(m.fixtureId);
        const direct = idMatches.get(m.fixtureId) || (cleanId ? idMatches.get(cleanId) : undefined);
        if (direct && (direct.prediction || (direct.markets && direct.markets.length > 0))) {
          result.set(m.fixtureId, direct);
          if (cleanId) result.set(cleanId, direct);
        } else {
          unmatched.push(m);
        }
      }

      if (unmatched.length === 0) return result;

      const todayBase = new Date();
      const windowDates = [
        getUtcDateStr(-2, todayBase),
        getUtcDateStr(-1, todayBase),
        getUtcDateStr(0, todayBase),
        getUtcDateStr(1, todayBase),
        getUtcDateStr(2, todayBase),
      ];
      const placeholders = windowDates.map(() => '?').join(', ');
      const candidateRows = sqliteDb
        .prepare(
          `SELECT fixture_id, league, league_name, stage, match_date, kick_off_time,
                  home_team, away_team, home_badge, away_badge, status, match_state,
                  home_score, away_score, home_xg, away_xg,
                  home_win_prob, draw_prob, away_win_prob,
                  over15_prob, over25_prob, over35_prob, btts_prob,
                  tip_key, tip_name, tip_prob, full_fixture_json
           FROM predictions
           WHERE match_date IN (${placeholders})
             AND UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('CANCELLED', 'CANCELED', 'POSTPONED')
           ORDER BY CASE WHEN LOWER(COALESCE(match_state, 'upcoming')) != 'completed' THEN 0 ELSE 1 END,
                    predicted_at DESC`
        )
        .all(...windowDates) as any[];

      if (candidateRows.length === 0) return result;

      const normTeam = (name?: string) =>
        foldLatinAccents(String(name || ''))
          .toLowerCase()
          .replace(/[^a-z0-9]/g, '');

      const exactPairMap = new Map<string, any>();
      for (const r of candidateRows) {
        const hk = normTeam(r.home_team);
        const ak = normTeam(r.away_team);
        if (hk && ak) {
          const pk = `${hk}__${ak}`;
          if (!exactPairMap.has(pk)) {
            exactPairMap.set(pk, r);
          }
        }
      }

      for (const m of unmatched) {
        if (!m.homeTeam || !m.awayTeam) continue;
        const pk = `${normTeam(m.homeTeam)}__${normTeam(m.awayTeam)}`;
        let chosenRow: any | null = (pk ? exactPairMap.get(pk) : undefined) || null;

        if (!chosenRow) {
          let bestRank = -1;
          const mDate = m.matchDate ? normalizeDateStr(m.matchDate) : '';
          for (const r of candidateRows) {
            const align = resolveFixtureAlignment(m.homeTeam, m.awayTeam, r.home_team, r.away_team);
            if (!align.matched || !align.isHomeFixture) continue;
            const hScore = teamMatchScore(m.homeTeam, r.home_team);
            if (hScore < 80) continue;
            const aScore = teamMatchScore(m.awayTeam, r.away_team);
            if (aScore < 80) continue;
            const isUpcoming = String(r.match_state || '').toLowerCase() !== 'completed';
            const dateBonus = mDate && normalizeDateStr(r.match_date || '') === mDate ? 25 : 0;
            const rank = hScore + aScore + (isUpcoming ? 30 : 0) + dateBonus;
            if (rank > bestRank) {
              bestRank = rank;
              chosenRow = r;
            }
          }
        }

        if (chosenRow) {
          try {
            const hydrated = this.hydrateFixtureFromRow(chosenRow);
            if (!hydrated.prediction && (!hydrated.markets || hydrated.markets.length === 0)) continue;
            if (isSimulationLeague(hydrated.league, hydrated.leagueName, undefined, hydrated.leagueUrl, hydrated.stage, hydrated.homeTeam, hydrated.awayTeam)) {
              continue;
            }
            const cleanId = cleanFixtureId(m.fixtureId);
            result.set(m.fixtureId, hydrated);
            if (cleanId) result.set(cleanId, hydrated);
          } catch {}
        }
      }
    } catch (err: any) {
      console.error('[PredictionsDB] Error batch-resolving predictions for live matches:', err?.message);
    }

    return result;
  }

  count(state: 'upcoming' | 'completed' | 'all' = 'upcoming'): number {
    if (!isSqliteEnabled()) return 0;
    try {
      let query = 'SELECT COUNT(*) as count FROM predictions';
      if (state === 'upcoming') {
        query +=
          " WHERE (match_state IS NULL OR LOWER(match_state) != 'completed') AND UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('FINISHED', 'FT', 'AET', 'AP', 'CANCELLED', 'CANCELED', 'POSTPONED', 'ABANDONED', 'SUSPENDED')";
      } else if (state === 'completed') {
        query += " WHERE LOWER(COALESCE(match_state, '')) = 'completed'";
      }
      const row = sqliteDb.prepare(query).get() as any;
      return row ? Number(row.count) : 0;
    } catch (err: any) {
      console.error('[PredictionsDB] Error counting predictions:', err?.message);
      return 0;
    }
  }

  async countAsync(state: 'upcoming' | 'completed' | 'all' = 'upcoming'): Promise<number> {
    return this.count(state);
  }

  async clearPredictions(
    state: 'upcoming' | 'completed' | 'all' = 'upcoming',
    origin?: 'fullsync' | 'update_predictions' | 'reset_predictions'
  ): Promise<void> {
    if (!isSqliteEnabled()) return;
    if (origin !== 'fullsync' && origin !== 'update_predictions' && origin !== 'reset_predictions') {
      console.warn(`[PredictionsDB] Blocked unauthorized clearPredictions call (state=${state}, origin=${String(origin || 'none')}).`);
      loggerService.addLog({
        level: 'WARN',
        category: 'DATABASE',
        source: 'PredictionsDB',
        message: `Blocked unauthorized clearPredictions attempt (state=${state}, origin=${String(origin || 'none')})`,
      });
      return;
    }

    // Update Predictions (without explicit reset) must only recalculate upcoming predictions and preserve completed records
    const effectiveState = origin === 'update_predictions' && state === 'all' ? 'upcoming' : state;

    try {
      this.cachedLeagueAccuracies = null;
      if (effectiveState === 'all') {
        sqliteDb.exec('DELETE FROM predictions;');
        leaguePerformanceDb.clearAllRankings();
        try {
          valueEdgeDb.clearValueEdgeRecommendationsSync();
        } catch {}
      } else if (origin === 'update_predictions' && effectiveState === 'upcoming') {
        // Preserve any LIVE or already-started matches awaiting reconciliation/FT so predictions are never lost mid-match
        const rows = sqliteDb
          .prepare(
            `SELECT fixture_id, match_date, kick_off_time, status, timestamp
             FROM predictions
             WHERE match_state = 'upcoming'`
          )
          .all() as Array<{
            fixture_id: string;
            match_date: string;
            kick_off_time: string;
            status: string;
            timestamp?: number | null;
          }>;
        const delStmt = sqliteDb.prepare('DELETE FROM predictions WHERE fixture_id = ?');
        const delTx = sqliteDb.transaction(() => {
          for (const r of rows) {
            const stUpper = String(r.status || '').toUpperCase();
            if (stUpper !== 'SCHEDULED' && stUpper !== 'TIMED' && stUpper !== '') continue;
            const startedByTs =
              typeof r.timestamp === 'number' &&
              Number.isFinite(r.timestamp) &&
              r.timestamp > 0 &&
              (r.timestamp > 1e12 ? r.timestamp : r.timestamp * 1000) <= Date.now();
            if (
              startedByTs ||
              isMatchStarted({
                matchDate: r.match_date,
                kickOffTime: r.kick_off_time,
                status: r.status as any,
              })
            ) {
              continue;
            }
            delStmt.run(r.fixture_id);
          }
        });
        delTx();
        notifyDbMutation('predictions');
      } else {
        sqliteDb.prepare('DELETE FROM predictions WHERE match_state = ?').run(effectiveState);
        if (effectiveState === 'completed') {
          leaguePerformanceDb.clearAllRankings();
          notifyDbMutation('history');
        } else {
          notifyDbMutation('predictions');
        }
      }
    } catch (err: any) {
      console.error('[PredictionsDB] Error clearing predictions:', err?.message);
    }
  }

  removePredictionsSync(fixtureIds: string[]): void {
    if (!isSqliteEnabled() || !fixtureIds || fixtureIds.length === 0) return;
    try {
      const stmt = sqliteDb.prepare('DELETE FROM predictions WHERE fixture_id = ?');
      const deleteMany = sqliteDb.transaction((ids: string[]) => {
        for (const id of ids) {
          stmt.run(id);
          const cleanId = cleanFixtureId(id);
          if (cleanId) {
            if (cleanId !== id) stmt.run(cleanId);
            stmt.run(`fs_${cleanId}`);
            stmt.run(`mb_${cleanId}`);
          }
        }
      });
      deleteMany(fixtureIds);
      this.cachedLeagueAccuracies = null;
      notifyDbMutation('predictions');
    } catch (err: any) {
      console.error('[PredictionsDB] Error removing predictions:', err?.message);
    }
  }

  async clearAll(origin?: 'fullsync' | 'update_predictions' | 'reset_predictions'): Promise<void> {
    if (origin === 'fullsync') {
      return this.clearPredictions('all', 'fullsync');
    }
    if (origin === 'reset_predictions') {
      return this.clearPredictions('all', 'reset_predictions');
    }
    if (origin === 'update_predictions') {
      return this.clearPredictions('upcoming', 'update_predictions');
    }
    console.warn(`[PredictionsDB] Blocked unauthorized clearAll call (origin=${String(origin || 'none')}).`);
  }

  /**
   * Ensures all existing stored prediction rows (including preserved completed/historical rows)
   * contain complete multi-market + combo bet market calculations and all-market tip metadata.
   */
  backfillAllMarketPredictionsSync(): { updatedCount: number } {
    if (!isSqliteEnabled()) return { updatedCount: 0 };

    try {
      const rows = sqliteDb
        .prepare(
          `SELECT fixture_id, home_team, away_team, tip_key, match_state, full_fixture_json
           FROM predictions
           WHERE full_fixture_json IS NOT NULL`
        )
        .all() as Array<{
          fixture_id: string;
          home_team: string;
          away_team: string;
          tip_key: string | null;
          match_state: string | null;
          full_fixture_json: string;
        }>;

      if (!rows || rows.length === 0) return { updatedCount: 0 };

      const activeSettings = getPersistedEngineSettings();
      const updateStmt = sqliteDb.prepare(`
        UPDATE predictions
        SET tip_key = ?, tip_name = ?, tip_prob = ?, full_fixture_json = ?
        WHERE fixture_id = ?
      `);

      let updatedCount = 0;
      const runTx = sqliteDb.transaction(() => {
        for (const row of rows) {
          try {
            const parsed = JSON.parse(row.full_fixture_json) as Fixture;
            if (!parsed?.prediction) continue;

            const hasCombos =
              Array.isArray(parsed.markets) &&
              parsed.markets.some((m) => m.key.startsWith('COMBO_'));
            const hasTotals =
              Array.isArray(parsed.markets) &&
              parsed.markets.some((m) => m.key === 'OVER_25');
            const currentMostLikely = parsed.mostLikelyOutcome || parsed.prediction.mostLikelyOutcome;
            const hasLockedTip = Boolean(currentMostLikely?.marketKey);

            // Only backfill missing markets/tips; never retroactively overwrite locked settled historical picks
            if (hasCombos && hasTotals && hasLockedTip && row.tip_key) continue;

            const calc = ApexEngine.calculateMarkets(
              parsed.prediction,
              activeSettings,
              parsed.homeTeam || row.home_team,
              parsed.awayTeam || row.away_team,
              parsed.marketOdds || parsed.prediction.marketOdds
            );

            const targetMostLikely =
              row.match_state === 'completed' && currentMostLikely?.marketKey
                ? currentMostLikely
                : (currentMostLikely?.marketKey ? currentMostLikely : calc.mostLikelyOutcome);
            const targetKey = targetMostLikely?.marketKey || row.tip_key || 'HOME_WIN';
            const targetName =
              targetMostLikely?.selection ||
              parsed.homeTeam ||
              row.home_team ||
              targetKey;
            const targetProb = Number(targetMostLikely?.probability ?? 0);

            const nextMarkets = hasCombos && hasTotals ? parsed.markets : calc.markets;

            const updatedFixture: Fixture = {
              ...parsed,
              markets: nextMarkets,
              mostLikelyOutcome: targetMostLikely,
              prediction: {
                ...parsed.prediction,
                mostLikelyOutcome: targetMostLikely,
                bestValueBet: calc.bestValueBet || parsed.prediction.bestValueBet,
              },
            };

            updateStmt.run(
              targetKey,
              targetName,
              targetProb,
              this.sanitizeFixtureForStorage(updatedFixture),
              row.fixture_id
            );
            updatedCount++;
          } catch {
            // Skip malformed row JSON
          }
        }
      });

      runTx();
      if (updatedCount > 0) {
        this.recomputeAndPersistLeagueRankings();
      }
      try {
        valueEdgeDb.seedFromExistingUpcomingFixtures();
      } catch {}
      return { updatedCount };
    } catch (err: any) {
      console.warn('[PredictionsDB] Error backfilling all-market predictions:', err?.message);
      return { updatedCount: 0 };
    }
  }

  getHistoricalPredictions(filters?: { league?: string; limit?: number }): Fixture[] {
    const fetchLimit = filters?.limit && filters.limit > 0 ? filters.limit * 2 : undefined;
    const list = this.getPredictions({ ...filters, state: 'completed', skipSort: true, limit: fetchLimit });
    const sortedDesc = list.slice().sort((a, b) => {
      const da = normalizeDateStr(a.matchDate);
      const db = normalizeDateStr(b.matchDate);
      if (da !== db) return db.localeCompare(da);
      return normalizeTimeStr(b.kickOffTime || '00:00').localeCompare(normalizeTimeStr(a.kickOffTime || '00:00'));
    });
    if (filters?.limit && filters.limit > 0 && sortedDesc.length > filters.limit) {
      return sortedDesc.slice(0, filters.limit);
    }
    return sortedDesc;
  }

  async getHistoricalPredictionsAsync(filters?: any): Promise<Fixture[]> {
    return this.getHistoricalPredictions(filters);
  }

  countHistoricalPredictions(): number {
    if (!isSqliteEnabled()) return 0;
    try {
      const row = sqliteDb.prepare(`
        SELECT COUNT(*) as count
        FROM predictions
        WHERE match_state = 'completed'
          AND UPPER(status) = 'FINISHED'
          AND home_score IS NOT NULL
          AND away_score IS NOT NULL
      `).get() as any;
      return row ? Number(row.count) : 0;
    } catch {
      return this.count('completed');
    }
  }

  getEvaluationSummary(): PredictionEvaluationSummary {
    if (!isSqliteEnabled()) {
      return {
        upcomingFixturesInDb: 0,
        totalPredictions: 0,
        upcomingPredictions: 0,
        livePredictions: 0,
        completedWithScore: 0,
        completedAwaitingScore: 0,
      };
    }
    const todayStr = getRelativeDateStr(0);
    try {
      const upcomingFixturesRow = sqliteDb
        .prepare("SELECT COUNT(*) as count FROM upcoming_fixtures WHERE UPPER(status) NOT IN ('FINISHED', 'POSTPONED', 'CANCELLED')")
        .get() as any;
      const summaryRow = sqliteDb.prepare(`
        SELECT
          COUNT(*) as totalPredictions,
          SUM(CASE WHEN UPPER(status) = 'FINISHED' AND home_score IS NOT NULL AND away_score IS NOT NULL THEN 1 ELSE 0 END) as completedWithScore,
          SUM(CASE WHEN UPPER(status) = 'LIVE' THEN 1 ELSE 0 END) as livePredictions,
          SUM(CASE WHEN (home_score IS NULL OR away_score IS NULL)
                    AND UPPER(status) NOT IN ('POSTPONED', 'CANCELLED', 'LIVE')
                    AND (match_date < ? OR match_state = 'completed' OR UPPER(status) = 'FINISHED') THEN 1 ELSE 0 END) as completedAwaitingScore,
          SUM(CASE WHEN match_state = 'upcoming'
                    AND UPPER(status) NOT IN ('FINISHED', 'LIVE', 'POSTPONED', 'CANCELLED')
                    AND match_date >= ? THEN 1 ELSE 0 END) as upcomingPredictions
        FROM predictions
      `).get(todayStr, todayStr) as any;

      return {
        upcomingFixturesInDb: upcomingFixturesRow ? Number(upcomingFixturesRow.count) : 0,
        totalPredictions: summaryRow?.totalPredictions ? Number(summaryRow.totalPredictions) : 0,
        upcomingPredictions: summaryRow?.upcomingPredictions ? Number(summaryRow.upcomingPredictions) : 0,
        livePredictions: summaryRow?.livePredictions ? Number(summaryRow.livePredictions) : 0,
        completedWithScore: summaryRow?.completedWithScore ? Number(summaryRow.completedWithScore) : 0,
        completedAwaitingScore: summaryRow?.completedAwaitingScore ? Number(summaryRow.completedAwaitingScore) : 0,
      };
    } catch (err: any) {
      console.warn('[PredictionsDB] Error computing evaluation summary:', err?.message);
      return {
        upcomingFixturesInDb: 0,
        totalPredictions: 0,
        upcomingPredictions: 0,
        livePredictions: 0,
        completedWithScore: 0,
        completedAwaitingScore: 0,
      };
    }
  }

  private recordLeagueAccuracyOutcome(
    accMap: Map<string, LeagueModelAccuracyRecord>,
    leagueCode: string,
    leagueName: string,
    outcome: 'WON' | 'LOST' | 'VOID'
  ): void {
    const cleanLeagueKey = cleanStr(leagueName || leagueCode || '');
    const rawLeagueCode = cleanStr(leagueCode || '');

    let rec = accMap.get(cleanLeagueKey);
    if (!rec && rawLeagueCode) {
      rec = accMap.get(rawLeagueCode);
    }

    if (!rec) {
      rec = {
        league: leagueCode || '',
        leagueName: leagueName || leagueCode || 'Unknown League',
        settled: 0,
        won: 0,
        lost: 0,
        void: 0,
        accuracy: 0,
      };
      if (cleanLeagueKey) accMap.set(cleanLeagueKey, rec);
      if (rawLeagueCode) accMap.set(rawLeagueCode, rec);
      const lowerName = (leagueName || '').trim().toLowerCase();
      if (lowerName) accMap.set(lowerName, rec);
      const lowerCode = (leagueCode || '').trim().toLowerCase();
      if (lowerCode) accMap.set(lowerCode, rec);
    }

    if (outcome === 'WON') rec.won++;
    else if (outcome === 'LOST') rec.lost++;
    else if (outcome === 'VOID') rec.void++;

    rec.settled = rec.won + rec.lost;
    rec.accuracy = rec.settled > 0 ? Number(((rec.won / rec.settled) * 100).toFixed(1)) : 0;
  }

  /**
   * Computes authoritative model accuracy by league based on all completed, settled historical predictions
   * in SQLite merged with non-duplicate settled outcomes from imported prediction evaluation files.
   * Matches evaluateFixtureForMarketFilter(f, 'ALL', 'AUTO') used in Prediction History.
   */
  getLeagueModelAccuracies(): Map<string, LeagueModelAccuracyRecord> {
    if (!isSqliteEnabled()) {
      this.cachedLeagueAccuracies = null;
      return new Map<string, LeagueModelAccuracyRecord>();
    }
    if (this.cachedLeagueAccuracies) {
      return this.cachedLeagueAccuracies;
    }

    const accMap = new Map<string, LeagueModelAccuracyRecord>();
    const dbCleanIds = new Set<string>();
    const dbMatchSigs = new Set<string>();

    try {
      const rows = sqliteDb
        .prepare(`
          SELECT fixture_id, full_fixture_json, status, match_state, league, league_name, home_score, away_score
          FROM predictions
          WHERE UPPER(status) = 'FINISHED'
            AND home_score IS NOT NULL
            AND away_score IS NOT NULL
        `)
        .all() as any[];

      for (const r of rows) {
        if (!r.full_fixture_json) continue;
        let f: Fixture;
        try {
          f = JSON.parse(r.full_fixture_json);
        } catch {
          continue;
        }
        if (r.status) f.status = r.status;
        if (r.home_score !== null && r.away_score !== null && r.home_score !== undefined && r.away_score !== undefined) {
          f.score = { home: Number(r.home_score), away: Number(r.away_score) };
        }
        if (f.status !== 'FINISHED' || f.score?.home === undefined || f.score?.away === undefined) {
          continue;
        }

        if (isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) {
          continue;
        }

        const res = evaluateFixtureForMarketFilter(f, 'ALL', 'AUTO');
        if (!res.hasMatch || (res.outcome !== 'WON' && res.outcome !== 'LOST' && res.outcome !== 'VOID')) {
          continue;
        }

        const cId = cleanFixtureId(String(f.id || r.fixture_id || ''));
        if (cId) dbCleanIds.add(cId);
        const mDate = normalizeDateStr(f.matchDate || '');
        const hClean = cleanStr(f.homeTeam || '');
        const aClean = cleanStr(f.awayTeam || '');
        if (mDate && hClean && aClean) {
          dbMatchSigs.add(`${mDate}|${hClean}|${aClean}`);
        }

        this.recordLeagueAccuracyOutcome(
          accMap,
          f.league || '',
          f.leagueName || f.league || 'Unknown League',
          res.outcome
        );
      }

      const importedOutcomes = leaguePerformanceDb.getImportedOutcomes();
      for (const imp of importedOutcomes) {
        const key = (imp.leagueCode || imp.leagueName || '').toLowerCase();
        if (!key) continue;
        const settled = Number(imp.won || 0) + Number(imp.lost || 0);
        if (settled <= 0 && Number(imp.voidCount || 0) <= 0) continue;
        const entry = accMap.get(key) || {
          league: imp.leagueCode || imp.leagueName,
          leagueName: imp.leagueName || imp.leagueCode,
          settled: 0,
          won: 0,
          lost: 0,
          void: 0,
          accuracy: 0,
        };
        entry.settled += settled;
        entry.won += Number(imp.won || 0);
        entry.lost += Number(imp.lost || 0);
        entry.void += Number(imp.voidCount || 0);
        entry.accuracy = entry.settled > 0 ? Number(((entry.won / entry.settled) * 100).toFixed(1)) : 0;
        accMap.set(key, entry);
      }
      this.cachedLeagueAccuracies = accMap;
    } catch (err: any) {
      console.warn('[PredictionsDB] Error computing league model accuracies:', err?.message);
    }

    return accMap;
  }

  /**
   * Computes Top Winning & Most Losing league rankings from settled historical predictions
   * and persists them in the dedicated SQLite `league_performance_rankings` table.
   */
  recomputeAndPersistLeagueRankings(_maxTopCount = 15): PersistedLeaguePerformanceRecord[] {
    if (!isSqliteEnabled()) return [];
    this.cachedLeagueAccuracies = null;
    return leaguePerformanceDb.recomputeAndPersistRankings();
  }

  /**
   * Returns persisted league performance rankings from SQLite, populating the table once
   * if empty while settled historical predictions or imported evaluations exist.
   */
  ensureLeagueRankingsPersisted(): PersistedLeaguePerformanceRecord[] {
    if (!isSqliteEnabled()) return [];
    return leaguePerformanceDb.getPersistedRankings(true);
  }

  getPersistedLeagueRankings(): PersistedLeaguePerformanceRecord[] {
    return this.ensureLeagueRankingsPersisted();
  }

  getPersistedTopWinningLeagues(): PersistedLeaguePerformanceRecord[] {
    return this.ensureLeagueRankingsPersisted().filter((r) => r.isTopWinning);
  }

  getPersistedMostLosingLeagues(): PersistedLeaguePerformanceRecord[] {
    return this.ensureLeagueRankingsPersisted().filter((r) => r.isMostLosing);
  }

  getPersistedTopWinningRefs(): TopWinningLeagueRef[] {
    return this.getPersistedTopWinningLeagues().map((r, idx) => ({
      code: r.leagueCode,
      name: r.leagueName,
      country: r.country,
      won: r.totalWon,
      lost: r.totalLost,
      settled: r.settledCount,
      winRate: r.winRate,
      topWinningRank: r.topWinningRank ?? idx + 1,
    }));
  }

  getPersistedMostLosingRefs(): MostLosingLeagueRef[] {
    return this.getPersistedMostLosingLeagues().map((r, idx) => ({
      code: r.leagueCode,
      name: r.leagueName,
      country: r.country,
      won: r.totalWon,
      lost: r.totalLost,
      settled: r.settledCount,
      lossRate: r.lossRate,
      mostLosingRank: r.mostLosingRank ?? idx + 1,
    }));
  }

  private applyMatchOutcomeToDb(
    row: {
      fixture_id: string;
      full_fixture_json: string;
      home_team?: string;
      away_team?: string;
      match_date?: string;
      league?: string;
      league_name?: string;
    },
    status: 'FINISHED' | 'LIVE' | 'SCHEDULED' | 'POSTPONED' | 'CANCELLED',
    homeScore?: number,
    awayScore?: number,
    skipCascadeReconcile = false
  ): void {
    if (!isSqliteEnabled()) return;
    const cleanId = cleanFixtureId(row.fixture_id);
    let fixture: Fixture;
    try {
      fixture = JSON.parse(row.full_fixture_json) as Fixture;
      if (!fixture || typeof fixture !== 'object') {
        throw new Error('Invalid fixture payload');
      }
    } catch {
      fixture = {
        id: row.fixture_id,
        providerId: String(row.fixture_id).startsWith('mb_') ? 'MELBET' : 'FLASHSCORE',
        league: (row.league || 'all') as LeagueCode,
        leagueName: row.league_name || row.league || 'Football',
        matchDate: row.match_date || '',
        kickOffTime: status === 'FINISHED' ? 'FT' : '00:00',
        homeTeam: row.home_team || 'Home',
        awayTeam: row.away_team || 'Away',
        status,
      };
    }

    if (!fixture.marketOdds || fixture.marketOdds.provider !== 'MELBET') {
      try {
        const cachedRow = sqliteDb
          .prepare(
            "SELECT odds_json FROM match_odds_cache WHERE fixture_id IN (?, ?, ?, ?, ?) LIMIT 1"
          )
          .get(cleanId, row.fixture_id, `fs_${cleanId}`, `hist_${cleanId}`, `fs_hist_${cleanId}`) as
          | { odds_json?: string }
          | undefined;
        let recovered: ScrapedMarketOdds | undefined;
        if (cachedRow?.odds_json) {
          const parsed = JSON.parse(cachedRow.odds_json) as ScrapedMarketOdds;
          if (parsed?.provider === 'MELBET') recovered = parsed;
        }
        if (!recovered) {
          const upOddsRow = sqliteDb
            .prepare(
              "SELECT market_odds_json FROM upcoming_fixtures WHERE market_odds_json IS NOT NULL AND id IN (?, ?, ?, ?) LIMIT 1"
            )
            .get(cleanId, row.fixture_id, `fs_${cleanId}`, `hist_${cleanId}`) as
            | { market_odds_json?: string }
            | undefined;
          if (upOddsRow?.market_odds_json) {
            const parsed = JSON.parse(upOddsRow.market_odds_json) as ScrapedMarketOdds;
            if (parsed?.provider === 'MELBET') recovered = parsed;
          }
        }
        if (recovered) {
          fixture.marketOdds = recovered;
        }
      } catch {}
    }

    if (status === 'FINISHED' && homeScore !== undefined && awayScore !== undefined) {
      fixture.status = 'FINISHED';
      fixture.kickOffTime = 'FT';
      fixture.score = { home: homeScore, away: awayScore };
      (fixture as any).match_state = 'completed';

      sqliteDb.prepare(`
        UPDATE predictions
        SET match_state = 'completed',
            status = 'FINISHED',
            kick_off_time = 'FT',
            home_score = ?,
            away_score = ?,
            full_fixture_json = ?
        WHERE fixture_id = ?
      `).run(homeScore, awayScore, this.sanitizeFixtureForStorage(fixture), row.fixture_id);

      sqliteDb.prepare(`
        UPDATE upcoming_fixtures
        SET status = 'FINISHED',
            kick_off_time = 'FT',
            score_json = ?
        WHERE id IN (?, ?, ?, ?)
      `).run(JSON.stringify({ home: homeScore, away: awayScore }), row.fixture_id, cleanId, `fs_${cleanId}`, `mb_${cleanId}`);
      if (!skipCascadeReconcile) {
        try {
          valueEdgeDb.reconcileValueEdgeOutcomes();
        } catch {}
      }
      return;
    }

    if (status === 'POSTPONED' || status === 'CANCELLED') {
      fixture.status = status;
      fixture.kickOffTime = status;
      (fixture as any).match_state = 'completed';

      sqliteDb.prepare(`
        UPDATE predictions
        SET match_state = 'completed',
            status = ?,
            kick_off_time = ?,
            full_fixture_json = ?
        WHERE fixture_id = ?
      `).run(status, status, this.sanitizeFixtureForStorage(fixture), row.fixture_id);

      sqliteDb.prepare(`
        UPDATE upcoming_fixtures
        SET status = ?,
            kick_off_time = ?
        WHERE id IN (?, ?, ?, ?)
      `).run(status, status, row.fixture_id, cleanId, `fs_${cleanId}`, `mb_${cleanId}`);
      if (!skipCascadeReconcile) {
        try {
          valueEdgeDb.reconcileValueEdgeOutcomes();
        } catch {}
      }
      return;
    }

    if (status === 'LIVE') {
      fixture.status = 'LIVE';
      if (homeScore !== undefined && awayScore !== undefined) {
        fixture.score = { home: homeScore, away: awayScore };
      }

      sqliteDb.prepare(`
        UPDATE predictions
        SET status = 'LIVE',
            home_score = COALESCE(?, home_score),
            away_score = COALESCE(?, away_score),
            full_fixture_json = ?
        WHERE fixture_id = ?
      `).run(homeScore ?? null, awayScore ?? null, this.sanitizeFixtureForStorage(fixture), row.fixture_id);

      sqliteDb.prepare(`
        UPDATE upcoming_fixtures
        SET status = 'LIVE',
            score_json = COALESCE(?, score_json)
        WHERE id IN (?, ?, ?, ?)
      `).run(
        homeScore !== undefined && awayScore !== undefined ? JSON.stringify({ home: homeScore, away: awayScore }) : null,
        row.fixture_id,
        cleanId,
        `fs_${cleanId}`,
        `mb_${cleanId}`
      );
    }
  }

  private isRowReadyForResultCheck(row: any, fixture?: Fixture): boolean {
    const statusUpper = String(row.status || '').toUpperCase();
    if (statusUpper === 'POSTPONED' || statusUpper === 'CANCELLED') return false;
    if (
      statusUpper === 'FINISHED' &&
      row.home_score !== null &&
      row.home_score !== undefined &&
      row.away_score !== null &&
      row.away_score !== undefined
    ) {
      return false;
    }

    if (statusUpper === 'LIVE' || statusUpper === 'FINISHED' || row.match_state === 'completed') {
      return true;
    }

    const todayStr = getRelativeDateStr(0);
    const normDate = normalizeDateStr(row.match_date);
    if (normDate < todayStr) return true;
    if (normDate > todayStr) return false;

    if (String(row.kick_off_time || '').toUpperCase() === 'FT') return true;

    const kickoffMs = parseMatchTimestampMs(normDate, row.kick_off_time, fixture);
    if (kickoffMs !== null) {
      // Check matches that kicked off at least 95 minutes ago
      return Date.now() - kickoffMs >= 95 * 60 * 1000;
    }

    return false;
  }

  async reconcileStaleMatches(force = false): Promise<number> {
    if (!isSqliteEnabled()) return 0;
    if (this.localReconcileInFlight) {
      return this.localReconcileInFlight;
    }
    const now = Date.now();
    if (!force && this.lastLocalReconcileAt > 0 && now - this.lastLocalReconcileAt < this.LOCAL_RECONCILE_TTL_MS) {
      return 0;
    }

    const runReconcile = async (): Promise<number> => {
      if (!isSqliteEnabled()) return 0;
      let updatedCount = 0;

      try {
        // 1. Repair rows that already have finished scores so match_state, status, kick_off_time, and full_fixture_json stay consistent
        const repairRows = sqliteDb.prepare(`
          SELECT fixture_id, status, match_state, kick_off_time, home_score, away_score, full_fixture_json
          FROM predictions
          WHERE home_score IS NOT NULL AND away_score IS NOT NULL
            AND UPPER(status) = 'FINISHED'
            AND (match_state != 'completed' OR kick_off_time != 'FT')
        `).all() as any[];

        if (repairRows.length > 0) {
          const repairTx = sqliteDb.transaction((rows: any[]) => {
            for (const r of rows) {
              this.applyMatchOutcomeToDb(r, 'FINISHED', Number(r.home_score), Number(r.away_score), true);
              updatedCount++;
            }
          });
          repairTx(repairRows);
        }

        // 2. Reconcile predictions within the active/past date window (or marked live/finished/FT) against local DB tables
        const tomorrowStr = getRelativeDateStr(1);
        const pendingRows = sqliteDb.prepare(`
          SELECT fixture_id, home_team, away_team, match_date, kick_off_time, status, match_state, home_score, away_score, full_fixture_json
          FROM predictions
          WHERE (home_score IS NULL OR away_score IS NULL OR UPPER(status) != 'FINISHED' OR match_state != 'completed')
            AND UPPER(status) NOT IN ('POSTPONED', 'CANCELLED')
            AND (
              match_date <= ?
              OR UPPER(status) IN ('LIVE', 'FINISHED')
              OR match_state = 'completed'
              OR UPPER(kick_off_time) = 'FT'
            )
        `).all(tomorrowStr) as any[];

        if (pendingRows.length === 0) {
          featuredTipsDb.reconcileFeaturedTipsOutcomes();
          try {
            valueEdgeDb.reconcileValueEdgeOutcomes();
          } catch {}
          this.lastLocalReconcileAt = Date.now();
          return updatedCount;
        }

      const scrapedStmt = sqliteDb.prepare(`
        SELECT status, home_score, away_score
        FROM flashscore_scraped_matches
        WHERE (
          match_id = ? OR match_id = ?
          OR (LOWER(home_name) = LOWER(?) AND LOWER(away_name) = LOWER(?) AND SUBSTR(match_date, 1, 10) = ?)
        )
        AND (
          (UPPER(status) = 'FINISHED' AND home_score IS NOT NULL AND away_score IS NOT NULL)
          OR UPPER(status) IN ('POSTPONED', 'CANCELLED')
        )
        LIMIT 1
      `);

      const histStmt = sqliteDb.prepare(`
        SELECT fthg as home_score, ftag as away_score
        FROM historical_matches
        WHERE (
          id IN (?, ?, ?, ?)
          OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?)
        )
        AND fthg IS NOT NULL AND ftag IS NOT NULL
        LIMIT 1
      `);

      const upcomingStmt = sqliteDb.prepare(`
        SELECT status, score_json
        FROM upcoming_fixtures
        WHERE id IN (?, ?, ?, ?)
          AND UPPER(status) IN ('FINISHED', 'POSTPONED', 'CANCELLED')
        LIMIT 1
      `);

      const scrapedDateWindowStmt = sqliteDb.prepare(`
        SELECT status, home_score, away_score, home_name, away_name
        FROM flashscore_scraped_matches
        WHERE SUBSTR(match_date, 1, 10) IN (?, ?, ?)
          AND (
            (UPPER(status) = 'FINISHED' AND home_score IS NOT NULL AND away_score IS NOT NULL)
            OR UPPER(status) IN ('POSTPONED', 'CANCELLED')
          )
      `);

      const histDateWindowStmt = sqliteDb.prepare(`
        SELECT fthg as home_score, ftag as away_score, home_team, away_team
        FROM historical_matches
        WHERE match_date IN (?, ?, ?)
          AND fthg IS NOT NULL AND ftag IS NOT NULL
      `);

      const scrapedWindowCache = new Map<string, any[]>();
      const histWindowCache = new Map<string, any[]>();
      const getDateWindow = (dateStr: string): [string, string, string] => {
        const base = new Date(`${dateStr}T12:00:00Z`);
        if (isNaN(base.getTime())) return [dateStr, dateStr, dateStr];
        return [getUtcDateStr(-1, base), dateStr, getUtcDateStr(1, base)];
      };

      let loopIdx = 0;
      for (const row of pendingRows) {
        loopIdx++;
        if ((loopIdx & 63) === 63) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        const cleanId = cleanFixtureId(row.fixture_id);
        const normDate = normalizeDateStr(row.match_date);

        // Priority 1: flashscore_scraped_matches
        const scrapedRow = scrapedStmt.get(
          row.fixture_id,
          cleanId,
          row.home_team,
          row.away_team,
          normDate
        ) as any;

        if (scrapedRow) {
          const scrapedStatus = String(scrapedRow.status || '').toUpperCase();
          if (scrapedStatus === 'FINISHED' && scrapedRow.home_score !== null && scrapedRow.away_score !== null) {
            this.applyMatchOutcomeToDb(row, 'FINISHED', Number(scrapedRow.home_score), Number(scrapedRow.away_score), true);
            updatedCount++;
            continue;
          }
          if (scrapedStatus === 'POSTPONED' || scrapedStatus === 'CANCELLED') {
            this.applyMatchOutcomeToDb(row, scrapedStatus as 'POSTPONED' | 'CANCELLED', undefined, undefined, true);
            updatedCount++;
            continue;
          }
        }

        // Priority 2: historical_matches (supports fs_hist_<id>, hist_<id>, and team+date match)
        const histRow = histStmt.get(
          row.fixture_id,
          cleanId,
          `fs_hist_${cleanId}`,
          `hist_${cleanId}`,
          row.home_team,
          row.away_team,
          normDate
        ) as any;

        if (histRow && histRow.home_score !== null && histRow.away_score !== null) {
          this.applyMatchOutcomeToDb(row, 'FINISHED', Number(histRow.home_score), Number(histRow.away_score), true);
          updatedCount++;
          continue;
        }

        // Priority 3: upcoming_fixtures if marked FINISHED/POSTPONED/CANCELLED
        const upRow = upcomingStmt.get(row.fixture_id, cleanId, `fs_${cleanId}`, `mb_${cleanId}`) as any;
        if (upRow) {
          const upStatus = String(upRow.status || '').toUpperCase();
          if (upStatus === 'FINISHED' && upRow.score_json) {
            try {
              const parsedScore = JSON.parse(upRow.score_json);
              if (parsedScore?.home !== undefined && parsedScore?.away !== undefined) {
                this.applyMatchOutcomeToDb(row, 'FINISHED', Number(parsedScore.home), Number(parsedScore.away), true);
                updatedCount++;
                continue;
              }
            } catch {}
          } else if (upStatus === 'POSTPONED' || upStatus === 'CANCELLED') {
            this.applyMatchOutcomeToDb(row, upStatus as 'POSTPONED' | 'CANCELLED', undefined, undefined, true);
            updatedCount++;
            continue;
          }
        }

        // Priority 4: Diacritic-folded / normalized team name fallback across ±1d UTC date window
        const [dPrev, dCur, dNext] = getDateWindow(normDate);
        let scrapedCandidates = scrapedWindowCache.get(normDate);
        if (!scrapedCandidates) {
          scrapedCandidates = scrapedDateWindowStmt.all(dPrev, dCur, dNext) as any[];
          scrapedWindowCache.set(normDate, scrapedCandidates);
        }
        const fuzzyScraped = scrapedCandidates.find(
          (c) =>
            teamMatchScore(row.home_team, c.home_name) >= 80 &&
            teamMatchScore(row.away_team, c.away_name) >= 80
        );
        if (fuzzyScraped) {
          const fsStatus = String(fuzzyScraped.status || '').toUpperCase();
          if (fsStatus === 'FINISHED' && fuzzyScraped.home_score !== null && fuzzyScraped.away_score !== null) {
            this.applyMatchOutcomeToDb(row, 'FINISHED', Number(fuzzyScraped.home_score), Number(fuzzyScraped.away_score), true);
            updatedCount++;
            continue;
          }
          if (fsStatus === 'POSTPONED' || fsStatus === 'CANCELLED') {
            this.applyMatchOutcomeToDb(row, fsStatus as 'POSTPONED' | 'CANCELLED', undefined, undefined, true);
            updatedCount++;
            continue;
          }
        }

        let histCandidates = histWindowCache.get(normDate);
        if (!histCandidates) {
          histCandidates = histDateWindowStmt.all(dPrev, dCur, dNext) as any[];
          histWindowCache.set(normDate, histCandidates);
        }
        const fuzzyHist = histCandidates.find(
          (c) =>
            teamMatchScore(row.home_team, c.home_team) >= 80 &&
            teamMatchScore(row.away_team, c.away_team) >= 80
        );
        if (fuzzyHist && fuzzyHist.home_score !== null && fuzzyHist.away_score !== null) {
          this.applyMatchOutcomeToDb(row, 'FINISHED', Number(fuzzyHist.home_score), Number(fuzzyHist.away_score), true);
          updatedCount++;
        }
      }

      if (updatedCount > 0) {
        console.log(`[PredictionsDB] Local reconciliation updated ${updatedCount} prediction record(s).`);
        this.recomputeAndPersistLeagueRankings();
      } else if (leaguePerformanceDb.getPersistedRankings(false).length === 0 && this.countHistoricalPredictions() > 0) {
        this.recomputeAndPersistLeagueRankings();
      }

        featuredTipsDb.reconcileFeaturedTipsOutcomes();
        try {
          valueEdgeDb.reconcileValueEdgeOutcomes();
        } catch {}
      } catch (err: any) {
        console.error('[PredictionsDB] Error reconciling stale matches:', err?.message);
      }

      this.lastLocalReconcileAt = Date.now();
      return updatedCount;
    };

    const reconcilePromise = runReconcile().finally(() => {
      if (this.localReconcileInFlight === reconcilePromise) {
        this.localReconcileInFlight = null;
      }
    });

    this.localReconcileInFlight = reconcilePromise;
    return reconcilePromise;
  }

  async syncPendingPredictionResultsFromRemote(force = false): Promise<void> {
    if (!isSqliteEnabled()) return;
    if (this.remoteSyncInFlight) {
      await this.remoteSyncInFlight;
      if (!force) return;
    }

    const now = Date.now();
    if (!force && now - this.lastRemoteSyncAt < this.REMOTE_SYNC_COOLDOWN_MS) {
      await this.reconcileStaleMatches(false);
      return;
    }

    const runSync = async () => {
      this.lastRemoteSyncAt = Date.now();

      // 1. Always attempt local SQLite reconciliation first
      await this.reconcileStaleMatches(force);

      // Do not hit remote Flashscore feeds/headers when data scraping is switched off
      if (!isScrapingEnabled()) {
        return;
      }

      // 2. Find remaining predictions whose kickoff/date has passed and lack confirmed final scores
      const tomorrowStr = getRelativeDateStr(1);
      const candidates = sqliteDb.prepare(`
        SELECT fixture_id, home_team, away_team, match_date, kick_off_time, status, match_state, home_score, away_score, full_fixture_json
        FROM predictions
        WHERE (home_score IS NULL OR away_score IS NULL OR UPPER(status) != 'FINISHED' OR match_state != 'completed')
          AND UPPER(status) NOT IN ('POSTPONED', 'CANCELLED')
          AND (
            match_date <= ?
            OR UPPER(status) IN ('LIVE', 'FINISHED')
            OR match_state = 'completed'
            OR UPPER(kick_off_time) = 'FT'
          )
      `).all(tomorrowStr) as any[];

      const readyToCheck = candidates.filter((row) => {
        try {
          const parsed = JSON.parse(row.full_fixture_json) as Fixture;
          return this.isRowReadyForResultCheck(row, parsed);
        } catch {
          return this.isRowReadyForResultCheck(row);
        }
      });

      if (readyToCheck.length === 0) {
        return;
      }

      const { flashscoreScraperService } = await import('../services/flashscoreScraperService.js');
      const todayStr = getRelativeDateStr(0);

      // 3. Batch refresh relevant Flashscore UTC daily feeds (t=0, offsets -7..0) for any ready candidates
      const offsetsToFetch = new Set<number>();
      for (const row of readyToCheck) {
        const delta = getUtcDayOffsetFromToday(row.match_date, todayStr);
        if (delta !== null && delta >= -7 && delta <= 0) {
          offsetsToFetch.add(delta);
        }
      }

      for (const offset of Array.from(offsetsToFetch).sort((a, b) => b - a)) {
        if (!isSqliteEnabled() || !isScrapingEnabled()) return;
        try {
          await flashscoreScraperService.syncDailyFeedForOffset(offset);
        } catch (feedErr: any) {
          console.warn(`[PredictionsDB] Daily UTC feed sync error for offset ${offset}:`, feedErr?.message);
        }
      }

      if (!isSqliteEnabled()) return;

      // Re-run local reconciliation immediately after persisting daily feeds
      const feedMatchedCount = await this.reconcileStaleMatches(true);

      if (!isSqliteEnabled() || !isScrapingEnabled()) return;

      // 4. For any candidates STILL without final scores (e.g. >7 days old or missing from main daily feed), query dc_1_<id> directly
      const remainingCandidates = sqliteDb.prepare(`
        SELECT fixture_id, home_team, away_team, match_date, kick_off_time, status, match_state, home_score, away_score, full_fixture_json
        FROM predictions
        WHERE (home_score IS NULL OR away_score IS NULL OR UPPER(status) != 'FINISHED' OR match_state != 'completed')
          AND UPPER(status) NOT IN ('POSTPONED', 'CANCELLED')
          AND (
            match_date <= ?
            OR UPPER(status) IN ('LIVE', 'FINISHED')
            OR match_state = 'completed'
            OR UPPER(kick_off_time) = 'FT'
          )
      `).all(getRelativeDateStr(1)) as any[];

      const stillMissing = remainingCandidates
        .filter((row) => {
          try {
            const parsed = JSON.parse(row.full_fixture_json) as Fixture;
            return this.isRowReadyForResultCheck(row, parsed);
          } catch {
            return this.isRowReadyForResultCheck(row);
          }
        })
        .slice(0, 40);

      let dcUpdatedCount = 0;
      const concurrency = 6;
      for (let i = 0; i < stillMissing.length; i += concurrency) {
        if (!isSqliteEnabled() || !isScrapingEnabled()) break;
        const batch = stillMissing.slice(i, i + concurrency);
        await Promise.allSettled(
          batch.map(async (row) => {
            if (!isSqliteEnabled() || !isScrapingEnabled()) return;
            const remote = await flashscoreScraperService.fetchMatchStatusAndScore(row.fixture_id);
            if (!remote) return;

            if (remote.status === 'FINISHED' && remote.homeScore !== undefined && remote.awayScore !== undefined) {
              this.applyMatchOutcomeToDb(row, 'FINISHED', remote.homeScore, remote.awayScore, true);
              dcUpdatedCount++;
            } else if (remote.status === 'POSTPONED' || remote.status === 'CANCELLED') {
              this.applyMatchOutcomeToDb(row, remote.status, undefined, undefined, true);
              dcUpdatedCount++;
            } else if (remote.status === 'LIVE' && remote.homeScore !== undefined && remote.awayScore !== undefined) {
              this.applyMatchOutcomeToDb(row, 'LIVE', remote.homeScore, remote.awayScore, true);
            }
          })
        );
      }

      const totalResolved = feedMatchedCount + dcUpdatedCount;
      if (dcUpdatedCount > 0) {
        this.recomputeAndPersistLeagueRankings();
        featuredTipsDb.reconcileFeaturedTipsOutcomes();
        try {
          valueEdgeDb.reconcileValueEdgeOutcomes();
        } catch {}
      }
      if (totalResolved > 0) {
        loggerService.addLog({
          level: 'SUCCESS',
          category: 'DATABASE',
          source: 'PredictionsDB',
          message: `Reconciled ${totalResolved} completed prediction result(s) from Flashscore`,
        });
      }
    };

    const syncPromise = runSync().finally(() => {
      if (this.remoteSyncInFlight === syncPromise) {
        this.remoteSyncInFlight = null;
      }
    });

    this.remoteSyncInFlight = syncPromise;
    await syncPromise;
  }

  async reconcileAndSyncResults(options?: { force?: boolean }): Promise<void> {
    await this.syncPendingPredictionResultsFromRemote(Boolean(options?.force));
  }

  export1X2Predictions(sortByProb?: 'desc' | 'asc'): {
    format: string;
    version: string;
    exportedAt: string;
    count: number;
    predictions: Array<{
      fixtureId: string;
      league: string;
      leagueName: string;
      stage: string | null;
      matchDate: string;
      kickOffTime: string;
      homeTeam: string;
      awayTeam: string;
      homeBadge: string | null;
      awayBadge: string | null;
      status: string;
      matchState: string;
      homeScore: number | null;
      awayScore: number | null;
      homeXG: number | null;
      awayXG: number | null;
      homeWinProb: number;
      drawProb: number;
      awayWinProb: number;
      over15Prob: number | null;
      over25Prob: number | null;
      over35Prob: number | null;
      bttsProb: number | null;
      tipKey: string;
      tipName: string;
      tipProb: number;
      markets?: Array<{ key: string; name: string; probability: number }>;
      predictedAt: string;
    }>;
  } {
    if (!isSqliteEnabled()) {
      return {
        format: 'APEX_ALL_MARKETS_PREDICTIONS',
        version: '2.0',
        exportedAt: new Date().toISOString(),
        count: 0,
        predictions: [],
      };
    }

    try {
      let orderClause = 'ORDER BY match_date ASC, kick_off_time ASC, fixture_id ASC';
      if (sortByProb === 'desc') {
        orderClause = 'ORDER BY tip_prob DESC, match_date ASC';
      } else if (sortByProb === 'asc') {
        orderClause = 'ORDER BY tip_prob ASC, match_date ASC';
      }

      const rows = sqliteDb.prepare(`
        SELECT 
          fixture_id, league, league_name, stage, match_date, kick_off_time,
          home_team, away_team, home_badge, away_badge, status, match_state,
          home_score, away_score, home_xg, away_xg,
          home_win_prob, draw_prob, away_win_prob,
          over15_prob, over25_prob, over35_prob, btts_prob,
          tip_key, tip_name, tip_prob, full_fixture_json, predicted_at
        FROM predictions
        ${orderClause}
      `).all() as any[];

      const predictions = rows
        .filter((r) => !isSimulationLeague(r.league, r.league_name, undefined, undefined, r.stage, r.home_team, r.away_team))
        .map((r) => {
        const hw = Number(r.home_win_prob ?? 0);
        const dr = Number(r.draw_prob ?? 0);
        const aw = Number(r.away_win_prob ?? 0);

        let fallbackTip: string = 'HOME_WIN';
        let fallbackName = `${r.home_team} Win`;
        let fallbackProb = hw;

        if (hw >= dr && hw >= aw) {
          fallbackTip = 'HOME_WIN';
          fallbackName = `${r.home_team} Win`;
          fallbackProb = hw;
        } else if (aw >= hw && aw >= dr) {
          fallbackTip = 'AWAY_WIN';
          fallbackName = `${r.away_team} Win`;
          fallbackProb = aw;
        } else {
          fallbackTip = 'DRAW';
          fallbackName = 'Draw';
          fallbackProb = dr;
        }

        const normalizedSavedKey = normalizeMarketKey(r.tip_key);
        const tipKey = normalizedSavedKey || fallbackTip;

        let markets: Array<{ key: string; name: string; probability: number }> | undefined;
        try {
          if (r.full_fixture_json) {
            const parsedFixture = JSON.parse(r.full_fixture_json) as Fixture;
            const rawMarkets =
              parsedFixture.markets && parsedFixture.markets.length > 0
                ? parsedFixture.markets
                : parsedFixture.prediction
                ? ApexEngine.calculateMarkets(
                    parsedFixture.prediction,
                    DEFAULT_ENGINE_SETTINGS,
                    r.home_team,
                    r.away_team
                  ).markets
                : [];
            if (rawMarkets.length > 0) {
              markets = rawMarkets.map((m) => ({
                key: m.key,
                name: m.name,
                probability: Number(Number(m.probability).toFixed(3)),
              }));
            }
          }
        } catch {}

        return {
          fixtureId: r.fixture_id,
          league: r.league,
          leagueName: r.league_name,
          stage: r.stage || null,
          matchDate: normalizeDateStr(r.match_date),
          kickOffTime: r.kick_off_time || 'TBD',
          homeTeam: r.home_team,
          awayTeam: r.away_team,
          homeBadge: r.home_badge || null,
          awayBadge: r.away_badge || null,
          status: r.status || 'SCHEDULED',
          matchState: r.match_state || 'upcoming',
          homeScore: r.home_score !== null && r.home_score !== undefined ? Number(r.home_score) : null,
          awayScore: r.away_score !== null && r.away_score !== undefined ? Number(r.away_score) : null,
          homeXG: r.home_xg !== null && r.home_xg !== undefined ? Number(r.home_xg) : null,
          awayXG: r.away_xg !== null && r.away_xg !== undefined ? Number(r.away_xg) : null,
          homeWinProb: Number(hw.toFixed(3)),
          drawProb: Number(dr.toFixed(3)),
          awayWinProb: Number(aw.toFixed(3)),
          over15Prob: r.over15_prob !== null && r.over15_prob !== undefined ? Number(Number(r.over15_prob).toFixed(3)) : null,
          over25Prob: r.over25_prob !== null && r.over25_prob !== undefined ? Number(Number(r.over25_prob).toFixed(3)) : null,
          over35Prob: r.over35_prob !== null && r.over35_prob !== undefined ? Number(Number(r.over35_prob).toFixed(3)) : null,
          bttsProb: r.btts_prob !== null && r.btts_prob !== undefined ? Number(Number(r.btts_prob).toFixed(3)) : null,
          tipKey: tipKey as any,
          tipName: r.tip_name || fallbackName,
          tipProb: Number(Number(r.tip_prob ?? fallbackProb).toFixed(3)),
          markets,
          predictedAt: r.predicted_at || new Date().toISOString(),
        };
      });

      return {
        format: 'APEX_ALL_MARKETS_PREDICTIONS',
        version: '2.0',
        exportedAt: new Date().toISOString(),
        count: predictions.length,
        predictions,
      };
    } catch (err: any) {
      console.error('[PredictionsDB] Error exporting predictions:', err?.message);
      return {
        format: 'APEX_ALL_MARKETS_PREDICTIONS',
        version: '2.0',
        exportedAt: new Date().toISOString(),
        count: 0,
        predictions: [],
      };
    }
  }

  evaluateImportedPredictions(importedPayload: any): {
    success: boolean;
    error?: string;
    summary: {
      totalImported: number;
      evaluatedCount: number;
      pendingCount: number;
      wonCount: number;
      lostCount: number;
      voidCount: number;
      accuracy: number;
      homePicksCount: number;
      drawPicksCount: number;
      awayPicksCount: number;
    };
    evaluated: Array<{
      fixtureId: string;
      league: string;
      leagueName: string;
      matchDate: string;
      kickOffTime: string;
      homeTeam: string;
      awayTeam: string;
      status: string;
      homeScore: number | null;
      awayScore: number | null;
      homeXG: number | null;
      awayXG: number | null;
      homeWinProb: number;
      drawProb: number;
      awayWinProb: number;
      over15Prob?: number | null;
      over25Prob?: number | null;
      over35Prob?: number | null;
      bttsProb?: number | null;
      tipKey: string;
      tipName: string;
      tipProb: number;
      marketOdds?: ScrapedMarketOdds;
      markets?: Array<{ key: string; name: string; probability: number; isBanker?: boolean; marketOdds?: number }>;
      actualOutcome: 'HOME_WIN' | 'DRAW' | 'AWAY_WIN' | null;
      isCorrect: boolean | null;
      evaluationState: 'WON' | 'LOST' | 'VOID' | 'PENDING';
    }>;
    leagueRankings?: PersistedLeaguePerformanceRecord[];
    rankingsUpdated?: boolean;
  } {
    let rawList: any[] = [];
    if (Array.isArray(importedPayload)) {
      rawList = importedPayload;
    } else if (importedPayload && Array.isArray(importedPayload.predictions)) {
      rawList = importedPayload.predictions;
    } else if (importedPayload && Array.isArray(importedPayload.fixtures)) {
      rawList = importedPayload.fixtures;
    } else {
      return {
        success: false,
        error: 'Invalid JSON format: expected an array of predictions or an object with a "predictions" array.',
        summary: {
          totalImported: 0,
          evaluatedCount: 0,
          pendingCount: 0,
          wonCount: 0,
          lostCount: 0,
          voidCount: 0,
          accuracy: 0,
          homePicksCount: 0,
          drawPicksCount: 0,
          awayPicksCount: 0,
        },
        evaluated: [],
      };
    }

    if (rawList.length === 0) {
      return {
        success: false,
        error: 'JSON file contains 0 predictions.',
        summary: {
          totalImported: 0,
          evaluatedCount: 0,
          pendingCount: 0,
          wonCount: 0,
          lostCount: 0,
          voidCount: 0,
          accuracy: 0,
          homePicksCount: 0,
          drawPicksCount: 0,
          awayPicksCount: 0,
        },
        evaluated: [],
      };
    }

    const sqliteActive = isSqliteEnabled();

    // Prepare lookup statements against SQLite database to reconcile actual scores (only if SQLite is enabled)
    const predStmt = sqliteActive
      ? sqliteDb.prepare(`
          SELECT status, home_score, away_score, full_fixture_json
          FROM predictions
          WHERE (fixture_id = ? OR fixture_id = ?)
            OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?)
          LIMIT 1
        `)
      : null;

    const scrapedStmt = sqliteActive
      ? sqliteDb.prepare(`
          SELECT status, home_score, away_score
          FROM flashscore_scraped_matches
          WHERE (match_id = ? OR match_id = ?)
            OR (LOWER(home_name) = LOWER(?) AND LOWER(away_name) = LOWER(?) AND SUBSTR(match_date, 1, 10) = ?)
          LIMIT 1
        `)
      : null;

    const histStmt = sqliteActive
      ? sqliteDb.prepare(`
          SELECT fthg as home_score, ftag as away_score
          FROM historical_matches
          WHERE (id = ? OR id = ? OR id = ?)
            OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?)
          LIMIT 1
        `)
      : null;

    const upcomingStmt = sqliteActive
      ? sqliteDb.prepare(`
          SELECT status, score_json
          FROM upcoming_fixtures
          WHERE id IN (?, ?, ?, ?)
            OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?)
          LIMIT 1
        `)
      : null;

    const oddsCacheStmt = sqliteActive
      ? sqliteDb.prepare(`
          SELECT odds_json
          FROM match_odds_cache
          WHERE fixture_id IN (?, ?, ?, ?, ?)
          LIMIT 1
        `)
      : null;

    const upcomingOddsStmt = sqliteActive
      ? sqliteDb.prepare(`
          SELECT market_odds_json
          FROM upcoming_fixtures
          WHERE market_odds_json IS NOT NULL
            AND (
              id IN (?, ?, ?, ?)
              OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?)
            )
          LIMIT 1
        `)
      : null;

    let lazyNormalizedPool: Array<{
      date: string;
      home: string;
      away: string;
      homeScore: number;
      awayScore: number;
      status: string;
    }> | null = null;

    const findNormalizedScoreFallback = (
      hName: string,
      aName: string,
      mDate: string
    ): { homeScore: number; awayScore: number; status: string } | null => {
      if (!sqliteActive || !hName || !aName) return null;
      if (lazyNormalizedPool === null) {
        lazyNormalizedPool = [];
        try {
          const pRows = sqliteDb
            .prepare(`
              SELECT match_date, home_team, away_team, home_score, away_score, status
              FROM predictions
              WHERE home_score IS NOT NULL AND away_score IS NOT NULL AND UPPER(status) = 'FINISHED'
            `)
            .all() as any[];
          for (const r of pRows) {
            lazyNormalizedPool.push({
              date: normalizeDateStr(r.match_date || ''),
              home: r.home_team || '',
              away: r.away_team || '',
              homeScore: Number(r.home_score),
              awayScore: Number(r.away_score),
              status: 'FINISHED',
            });
          }
          const sRows = sqliteDb
            .prepare(`
              SELECT match_date, home_name, away_name, home_score, away_score, status
              FROM flashscore_scraped_matches
              WHERE home_score IS NOT NULL AND away_score IS NOT NULL AND UPPER(status) = 'FINISHED'
            `)
            .all() as any[];
          for (const r of sRows) {
            lazyNormalizedPool.push({
              date: normalizeDateStr(String(r.match_date || '').slice(0, 10)),
              home: r.home_name || '',
              away: r.away_name || '',
              homeScore: Number(r.home_score),
              awayScore: Number(r.away_score),
              status: 'FINISHED',
            });
          }
          const hRows = sqliteDb
            .prepare(`
              SELECT match_date, home_team, away_team, fthg, ftag
              FROM historical_matches
              WHERE fthg IS NOT NULL AND ftag IS NOT NULL
            `)
            .all() as any[];
          for (const r of hRows) {
            lazyNormalizedPool.push({
              date: normalizeDateStr(r.match_date || ''),
              home: r.home_team || '',
              away: r.away_team || '',
              homeScore: Number(r.fthg),
              awayScore: Number(r.ftag),
              status: 'FINISHED',
            });
          }
        } catch {
          lazyNormalizedPool = [];
        }
      }

      const targetMs = mDate ? Date.parse(`${mDate}T12:00:00Z`) : NaN;
      let bestMatch: { homeScore: number; awayScore: number; status: string; score: number } | null = null;
      for (const cand of lazyNormalizedPool) {
        if (Number.isFinite(targetMs) && cand.date) {
          const candMs = Date.parse(`${cand.date}T12:00:00Z`);
          if (Number.isFinite(candMs) && Math.abs(candMs - targetMs) > 86_400_000) continue;
        }
        const hScore = teamMatchScore(hName, cand.home);
        if (hScore < 80) continue;
        const aScore = teamMatchScore(aName, cand.away);
        if (aScore < 80) continue;
        const combined = hScore + aScore;
        if (!bestMatch || combined > bestMatch.score) {
          bestMatch = {
            homeScore: cand.homeScore,
            awayScore: cand.awayScore,
            status: cand.status,
            score: combined,
          };
        }
      }
      return bestMatch
        ? { homeScore: bestMatch.homeScore, awayScore: bestMatch.awayScore, status: bestMatch.status }
        : null;
    };

    let wonCount = 0;
    let lostCount = 0;
    let voidCount = 0;
    let pendingCount = 0;
    let homePicksCount = 0;
    let drawPicksCount = 0;
    let awayPicksCount = 0;

    const evaluated: any[] = [];

    for (const item of rawList) {
      const fixtureId = String(item.fixtureId || item.id || '').trim();
      const cleanId = cleanFixtureId(fixtureId);
      const homeTeam = String(item.homeTeam || item.home_team || '').trim();
      const awayTeam = String(item.awayTeam || item.away_team || '').trim();
      const matchDate = normalizeDateStr(item.matchDate || item.match_date || getRelativeDateStr(0));
      const kickOffTime = String(item.kickOffTime || item.kick_off_time || 'TBD').trim();
      const league = String(item.league || 'ALL');
      const leagueName = String(item.leagueName || item.league_name || league);

      if (isSimulationLeague(league, leagueName, undefined, item.leagueUrl, item.stage, homeTeam, awayTeam)) {
        continue;
      }

      // Probabilities
      const hw = Number(item.homeWinProb ?? item.home_win_prob ?? item.prediction?.homeWinProb ?? 0);
      const dr = Number(item.drawProb ?? item.draw_prob ?? item.prediction?.drawProb ?? 0);
      const aw = Number(item.awayWinProb ?? item.away_win_prob ?? item.prediction?.awayWinProb ?? 0);

      // Determine predicted choice (supports all markets & combo markets)
      let tipKey: string = 'HOME_WIN';
      let tipName = item.tipName || item.tip_name || '';
      let tipProb = Number(item.tipProb ?? item.tip_prob ?? 0);

      const rawKey = normalizeMarketKey(item.tipKey || item.tip_key || item.predictedTip || '');
      if (rawKey) {
        tipKey = rawKey;
      } else {
        // Fallback to highest 1X2 probability
        if (hw >= dr && hw >= aw) {
          tipKey = 'HOME_WIN';
        } else if (aw >= hw && aw >= dr) {
          tipKey = 'AWAY_WIN';
        } else {
          tipKey = 'DRAW';
        }
      }

      if (!tipName) {
        tipName = tipKey === 'HOME_WIN' ? `${homeTeam} Win` : tipKey === 'AWAY_WIN' ? `${awayTeam} Win` : tipKey === 'DRAW' ? 'Draw' : tipKey;
      }
      if (tipProb <= 0) {
        tipProb = tipKey === 'HOME_WIN' ? hw : tipKey === 'AWAY_WIN' ? aw : tipKey === 'DRAW' ? dr : tipProb;
      }

      if (tipKey === 'HOME_WIN') homePicksCount++;
      else if (tipKey === 'DRAW') drawPicksCount++;
      else if (tipKey === 'AWAY_WIN') awayPicksCount++;

      // Resolve optional full markets array & Melbet marketOdds from item, predictions table, or match_odds_cache
      let resolvedMarkets: MarketOption[] | undefined = Array.isArray(item.markets) && item.markets.length > 0 ? item.markets : undefined;
      let resolvedMarketOdds: ScrapedMarketOdds | undefined =
        item.marketOdds?.provider === 'MELBET'
          ? item.marketOdds
          : item.prediction?.marketOdds?.provider === 'MELBET'
          ? item.prediction.marketOdds
          : undefined;
      let resolvedPredRow: any = null;
      if (predStmt) {
        resolvedPredRow = predStmt.get(fixtureId, cleanId, homeTeam, awayTeam, matchDate) as any;
        if (resolvedPredRow?.full_fixture_json) {
          try {
            const parsedDbFix = JSON.parse(resolvedPredRow.full_fixture_json) as Fixture;
            if (!resolvedMarketOdds) {
              if (parsedDbFix.marketOdds?.provider === 'MELBET') {
                resolvedMarketOdds = parsedDbFix.marketOdds;
              } else if (parsedDbFix.prediction?.marketOdds?.provider === 'MELBET') {
                resolvedMarketOdds = parsedDbFix.prediction.marketOdds;
              }
            }
            if (!resolvedMarkets) {
              if (parsedDbFix.markets && parsedDbFix.markets.length > 0) {
                resolvedMarkets = parsedDbFix.markets.map((m) => ({
                  key: m.key,
                  name: m.name,
                  probability: m.probability,
                  isBanker: m.isBanker,
                  ...(m.marketOdds ? { marketOdds: m.marketOdds } : {}),
                }));
              } else if (parsedDbFix.prediction) {
                resolvedMarkets = ApexEngine.calculateMarkets(
                  parsedDbFix.prediction,
                  getPersistedEngineSettings(),
                  homeTeam || parsedDbFix.homeTeam,
                  awayTeam || parsedDbFix.awayTeam,
                  resolvedMarketOdds
                ).markets.map((m) => ({
                  key: m.key,
                  name: m.name,
                  probability: m.probability,
                  isBanker: m.isBanker,
                  ...(m.marketOdds ? { marketOdds: m.marketOdds } : {}),
                }));
              }
            }
          } catch {}
        }
      }
      if (!resolvedMarketOdds && oddsCacheStmt) {
        try {
          const cachedRow = oddsCacheStmt.get(
            cleanId,
            fixtureId,
            `fs_${cleanId}`,
            `hist_${cleanId}`,
            `fs_hist_${cleanId}`
          ) as { odds_json?: string } | undefined;
          if (cachedRow?.odds_json) {
            const parsedOdds = JSON.parse(cachedRow.odds_json) as ScrapedMarketOdds;
            if (parsedOdds?.provider === 'MELBET') {
              resolvedMarketOdds = parsedOdds;
            }
          }
        } catch {}
      }
      if (!resolvedMarketOdds && upcomingOddsStmt) {
        try {
          const upRow = upcomingOddsStmt.get(
            cleanId,
            fixtureId,
            `fs_${cleanId}`,
            `hist_${cleanId}`,
            homeTeam,
            awayTeam,
            matchDate
          ) as { market_odds_json?: string } | undefined;
          if (upRow?.market_odds_json) {
            const parsedOdds = JSON.parse(upRow.market_odds_json) as ScrapedMarketOdds;
            if (parsedOdds?.provider === 'MELBET') {
              resolvedMarketOdds = parsedOdds;
            }
          }
        } catch {}
      }
      if (resolvedMarkets && resolvedMarketOdds) {
        resolvedMarkets = resolvedMarkets.map((m) => {
          const odd = m.marketOdds ?? extractMelbetOddFromScraped(m.key, resolvedMarketOdds);
          return odd !== undefined ? { ...m, marketOdds: odd } : m;
        });
      }

      // Reconcile actual scores
      let finalHomeScore: number | null = null;
      let finalAwayScore: number | null = null;
      let matchStatus = String(item.status || 'SCHEDULED').toUpperCase();

      // Priority 1: Was a valid score already present in the uploaded file?
      const itemHomeScore = item.homeScore !== undefined ? item.homeScore : item.home_score;
      const itemAwayScore = item.awayScore !== undefined ? item.awayScore : item.away_score;
      if (
        itemHomeScore !== null &&
        itemHomeScore !== undefined &&
        itemAwayScore !== null &&
        itemAwayScore !== undefined &&
        !isNaN(Number(itemHomeScore)) &&
        !isNaN(Number(itemAwayScore))
      ) {
        finalHomeScore = Number(itemHomeScore);
        finalAwayScore = Number(itemAwayScore);
        matchStatus = 'FINISHED';
      }

      // Priority 2: Look up updated result in predictions DB
      if (resolvedPredRow && (finalHomeScore === null || finalAwayScore === null)) {
        if (resolvedPredRow.home_score !== null && resolvedPredRow.away_score !== null) {
          finalHomeScore = Number(resolvedPredRow.home_score);
          finalAwayScore = Number(resolvedPredRow.away_score);
          matchStatus = String(resolvedPredRow.status || 'FINISHED').toUpperCase();
        }
      }

      // Priority 3: Look up in flashscore_scraped_matches
      if (scrapedStmt && (finalHomeScore === null || finalAwayScore === null)) {
        const scrapedRow = scrapedStmt.get(fixtureId, cleanId, homeTeam, awayTeam, matchDate) as any;
        if (scrapedRow && scrapedRow.home_score !== null && scrapedRow.away_score !== null) {
          finalHomeScore = Number(scrapedRow.home_score);
          finalAwayScore = Number(scrapedRow.away_score);
          matchStatus = String(scrapedRow.status || 'FINISHED').toUpperCase();
        }
      }

      // Priority 4: Look up in historical_matches
      if (histStmt && (finalHomeScore === null || finalAwayScore === null)) {
        const histRow = histStmt.get(fixtureId, cleanId, `fs_hist_${cleanId}`, homeTeam, awayTeam, matchDate) as any;
        if (histRow && histRow.home_score !== null && histRow.away_score !== null) {
          finalHomeScore = Number(histRow.home_score);
          finalAwayScore = Number(histRow.away_score);
          matchStatus = 'FINISHED';
        }
      }

      // Priority 5: Look up in upcoming_fixtures
      if (upcomingStmt && (finalHomeScore === null || finalAwayScore === null)) {
        const upRow = upcomingStmt.get(
          fixtureId,
          cleanId,
          `fs_${cleanId}`,
          `mb_${cleanId}`,
          homeTeam,
          awayTeam,
          matchDate
        ) as any;
        if (upRow && upRow.score_json) {
          try {
            const parsed = JSON.parse(upRow.score_json);
            if (parsed?.home !== undefined && parsed?.away !== undefined) {
              finalHomeScore = Number(parsed.home);
              finalAwayScore = Number(parsed.away);
              matchStatus = String(upRow.status || 'FINISHED').toUpperCase();
            }
          } catch {}
        }
      }

      // Priority 6: Normalized team-name ±1d fallback across DB tables (handles diacritics & TZ date boundaries)
      if ((finalHomeScore === null || finalAwayScore === null) && homeTeam && awayTeam) {
        const normHit = findNormalizedScoreFallback(homeTeam, awayTeam, matchDate);
        if (normHit) {
          finalHomeScore = normHit.homeScore;
          finalAwayScore = normHit.awayScore;
          matchStatus = normHit.status;
        }
      }

      // Outcome & Evaluation
      let actualOutcome: 'HOME_WIN' | 'DRAW' | 'AWAY_WIN' | null = null;
      let isCorrect: boolean | null = null;
      let evaluationState: 'WON' | 'LOST' | 'VOID' | 'PENDING' = 'PENDING';

      if (finalHomeScore !== null && finalAwayScore !== null && !isNaN(finalHomeScore) && !isNaN(finalAwayScore)) {
        if (finalHomeScore > finalAwayScore) actualOutcome = 'HOME_WIN';
        else if (finalAwayScore > finalHomeScore) actualOutcome = 'AWAY_WIN';
        else actualOutcome = 'DRAW';

        const outcome = evaluateMarketOutcome(tipKey, finalHomeScore, finalAwayScore);
        if (outcome === 'WON') {
          isCorrect = true;
          evaluationState = 'WON';
          wonCount++;
        } else if (outcome === 'VOID') {
          isCorrect = null;
          evaluationState = 'VOID';
          voidCount++;
        } else {
          isCorrect = false;
          evaluationState = 'LOST';
          lostCount++;
        }
      } else {
        evaluationState = 'PENDING';
        pendingCount++;
      }

      evaluated.push({
        fixtureId: fixtureId || `import_${evaluated.length}`,
        league,
        leagueName,
        matchDate,
        kickOffTime,
        homeTeam: homeTeam || 'Home Team',
        awayTeam: awayTeam || 'Away Team',
        status: matchStatus,
        homeScore: finalHomeScore,
        awayScore: finalAwayScore,
        homeXG: item.homeXG !== undefined && item.homeXG !== null ? Number(item.homeXG) : item.home_xg !== undefined && item.home_xg !== null ? Number(item.home_xg) : null,
        awayXG: item.awayXG !== undefined && item.awayXG !== null ? Number(item.awayXG) : item.away_xg !== undefined && item.away_xg !== null ? Number(item.away_xg) : null,
        homeWinProb: Number(hw.toFixed(3)),
        drawProb: Number(dr.toFixed(3)),
        awayWinProb: Number(aw.toFixed(3)),
        over15Prob: item.over15Prob ?? item.over15_prob ?? null,
        over25Prob: item.over25Prob ?? item.over25_prob ?? null,
        over35Prob: item.over35Prob ?? item.over35_prob ?? null,
        bttsProb: item.bttsProb ?? item.btts_prob ?? null,
        tipKey,
        tipName,
        tipProb: Number(tipProb.toFixed(3)),
        ...(resolvedMarketOdds ? { marketOdds: resolvedMarketOdds } : {}),
        markets: resolvedMarkets,
        actualOutcome,
        isCorrect,
        evaluationState,
      });
    }

    const totalImported = evaluated.length;
    const evaluatedCount = wonCount + lostCount;
    const accuracy = evaluatedCount > 0 ? Number(((wonCount / evaluatedCount) * 100).toFixed(1)) : 0;

    let leagueRankings: PersistedLeaguePerformanceRecord[] | undefined;
    let rankingsUpdated = false;
    if (sqliteActive) {
      const hasSettledImported = evaluated.some(
        (item) =>
          item.evaluationState === 'WON' ||
          item.evaluationState === 'LOST' ||
          item.evaluationState === 'VOID'
      );
      if (hasSettledImported) {
        this.cachedLeagueAccuracies = null;
        leagueRankings = leaguePerformanceDb.recordImportedOutcomes(evaluated);
        rankingsUpdated = true;
        try {
          valueEdgeDb.reconcileValueEdgeOutcomes();
        } catch {}
      } else {
        leagueRankings = leaguePerformanceDb.getPersistedRankings(true);
      }
    }

    return {
      success: true,
      summary: {
        totalImported,
        evaluatedCount,
        pendingCount,
        wonCount,
        lostCount,
        voidCount,
        accuracy,
        homePicksCount,
        drawPicksCount,
        awayPicksCount,
      },
      evaluated,
      ...(leagueRankings ? { leagueRankings, rankingsUpdated } : {}),
    };
  }
}

export const predictionsDb = new PredictionsDB();
