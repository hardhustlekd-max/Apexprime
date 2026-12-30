import {
  cleanFixtureId,
  DEFAULT_ENGINE_SETTINGS,
  Fixture,
  MarketOption,
  ScrapedMarketOdds,
  ValueEdgeCategoryStats,
  ValueEdgeEvaluationResponse,
  ValueEdgeEvaluationSummary,
  ValueEdgeRecommendationRecord,
  ValueEdgeRecommendationStatus,
  ValueEdgeTier,
  ValueEdgeTierStats,
} from './types.js';
import { isMatchStarted, normalizeDateStr } from './dateUtils.js';
import { isSimulationLeague } from './leagueMapper.js';
import {
  evaluateMarketOutcome,
  extractMelbetOddFromScraped,
  getHistoryMarketCategory,
  isDisallowedMarketKey,
  TRIVIAL_EXTREME_LINES,
} from './marketEvaluator.js';
import { ApexEngine } from './poisson.js';
import { inferEffectiveMinDepthFromPrediction } from './poissonMarkets.js';
import { resolveTierRuleFallback } from './leagueRules.js';
import { db } from './db.js';
import { isAboveMinRecommendationOdds } from './oddsMath.js';
import { isSqliteEnabled, notifyDbMutation, sqliteDb } from './sqliteClient.js';

const DEFAULT_MIN_EV_THRESHOLD = 0.03;
const MIN_ALLOWED_MELBET_ODD = 1.21;
const MAX_ALLOWED_MELBET_ODD = 50.0;

export function determineValueEdgeTier(evEdge: number): ValueEdgeTier {
  if (evEdge >= 0.12) return 'STRONG';
  if (evEdge >= 0.06) return 'MODERATE';
  return 'SLIGHT';
}

function createEmptyTierStats(): ValueEdgeTierStats {
  return {
    total: 0,
    settled: 0,
    won: 0,
    lost: 0,
    voidCount: 0,
    pending: 0,
    winRate: 0,
    flatRoiPct: 0,
    avgEvEdge: 0,
    avgOdds: 0,
  };
}

export function createEmptyValueEdgeSummary(): ValueEdgeEvaluationSummary {
  return {
    totalPicks: 0,
    settledPicks: 0,
    wonPicks: 0,
    lostPicks: 0,
    voidPicks: 0,
    pendingPicks: 0,
    hitRate: 0,
    avgModelProb: 0,
    avgMelbetOdds: 0,
    avgEvEdge: 0,
    flatRoiPct: 0,
    totalProfitUnits: 0,
    byTier: {
      STRONG: createEmptyTierStats(),
      MODERATE: createEmptyTierStats(),
      SLIGHT: createEmptyTierStats(),
    },
    byCategory: [],
  };
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function getPersistedSettingsSafe() {
  try {
    const row = sqliteDb
      .prepare("SELECT value FROM app_settings WHERE key = 'engine_settings' LIMIT 1")
      .get() as { value?: string } | undefined;
    if (row?.value) {
      return { ...DEFAULT_ENGINE_SETTINGS, ...JSON.parse(row.value) };
    }
  } catch {}
  return { ...DEFAULT_ENGINE_SETTINGS };
}

interface ExtractedCandidatePick {
  id: string;
  fixtureId: string;
  league: string;
  leagueName: string;
  homeTeam: string;
  awayTeam: string;
  matchDate: string;
  kickOffTime: string;
  timestamp?: number;
  marketKey: string;
  marketName: string;
  category: string;
  modelProb: number;
  melbetOdds: number;
  impliedProb: number;
  fairOdds: number;
  evEdge: number;
  minEvThreshold: number;
  kellyFraction: number;
  tier: ValueEdgeTier;
  convictionTier?: string;
}

interface ResolvedMatchOutcome {
  status: 'FINISHED' | 'POSTPONED' | 'CANCELLED';
  homeScore: number | null;
  awayScore: number | null;
}

class ValueEdgeDatabase {
  private mapRow(row: any): ValueEdgeRecommendationRecord {
    return {
      id: String(row.id),
      fixtureId: String(row.fixture_id),
      league: String(row.league || ''),
      leagueName: String(row.league_name || row.league || 'Competition'),
      homeTeam: String(row.home_team),
      awayTeam: String(row.away_team),
      matchDate: String(row.match_date),
      kickOffTime: String(row.kick_off_time || 'TBD'),
      timestamp:
        row.timestamp !== null && row.timestamp !== undefined ? Number(row.timestamp) : undefined,
      marketKey: String(row.market_key),
      marketName: String(row.market_name),
      category: String(row.category || getHistoryMarketCategory(row.market_key)),
      modelProb: Number(row.model_prob ?? 0),
      melbetOdds: Number(row.melbet_odds ?? 1),
      impliedProb: Number(row.implied_prob ?? 0),
      fairOdds: Number(row.fair_odds ?? 1),
      evEdge: Number(row.ev_edge ?? 0),
      minEvThreshold: Number(row.min_ev_threshold ?? DEFAULT_MIN_EV_THRESHOLD),
      kellyFraction: Number(row.kelly_fraction ?? 0),
      tier: determineValueEdgeTier(Number(row.ev_edge ?? 0)),
      convictionTier: row.conviction_tier ? String(row.conviction_tier) : undefined,
      status: (String(row.status || 'PENDING').toUpperCase() as ValueEdgeRecommendationStatus) || 'PENDING',
      homeScore:
        row.home_score !== null && row.home_score !== undefined ? Number(row.home_score) : null,
      awayScore:
        row.away_score !== null && row.away_score !== undefined ? Number(row.away_score) : null,
      snapshotLocked: Boolean(row.snapshot_locked),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at || row.created_at),
      settledAt: row.settled_at ? String(row.settled_at) : null,
    };
  }

  private lookupMelbetOdds(fixtureId: string, f: Fixture): ScrapedMarketOdds | undefined {
    if (f.marketOdds?.provider === 'MELBET') return f.marketOdds;
    if (f.prediction?.marketOdds?.provider === 'MELBET') return f.prediction.marketOdds;
    try {
      const cId = cleanFixtureId(fixtureId);
      const row = sqliteDb
        .prepare('SELECT odds_json FROM match_odds_cache WHERE fixture_id IN (?, ?, ?) LIMIT 1')
        .get(cId, fixtureId, `fs_${cId}`) as { odds_json?: string } | undefined;
      if (row?.odds_json) {
        const parsed = JSON.parse(row.odds_json) as ScrapedMarketOdds;
        if (parsed?.provider === 'MELBET') return parsed;
      }
    } catch {}
    return undefined;
  }

  private extractCandidatesForFixture(f: Fixture): ExtractedCandidatePick[] {
    if (!f || !f.prediction) return [];
    if (
      isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)
    ) {
      return [];
    }

    const statusUpper = String(f.status || 'SCHEDULED').toUpperCase();
    if (
      statusUpper === 'FINISHED' ||
      statusUpper === 'POSTPONED' ||
      statusUpper === 'CANCELLED' ||
      statusUpper === 'LIVE' ||
      isMatchStarted(f)
    ) {
      return [];
    }

    const melbetOdds = this.lookupMelbetOdds(f.id, f);
    if (!melbetOdds || melbetOdds.provider !== 'MELBET') return [];

    const activeSettings = getPersistedSettingsSafe();
    let markets: MarketOption[] = Array.isArray(f.markets) ? f.markets : [];

    // Recompute markets cleanly against Melbet odds if missing or lacking odds/EV tags
    if (markets.length === 0 || !markets.some((m) => typeof m.evEdge === 'number')) {
      const calc = ApexEngine.calculateMarkets(
        f.prediction,
        activeSettings,
        f.homeTeam,
        f.awayTeam,
        melbetOdds,
        {
          effectiveMinDepth: inferEffectiveMinDepthFromPrediction(f.prediction, f.mostLikelyOutcome),
          leagueRule:
            f.prediction.leagueRuleContext ||
            (isSqliteEnabled() ? db.getLeagueRule(f.league, f.leagueName) : null) ||
            resolveTierRuleFallback(f.league, f.leagueName, f.stage),
        }
      );
      markets = calc.markets || markets;
    }

    const baseMinEv = Number(
      f.prediction.volatilityContext?.minEvThreshold ??
        activeSettings.minEvBase ??
        DEFAULT_MIN_EV_THRESHOLD
    );
    const kellyScale = Number(activeSettings.kellyBaseFraction ?? 0.25);
    const convictionTier = (f.mostLikelyOutcome || f.prediction.mostLikelyOutcome)?.convictionTier;
    // Best-pick fix 2: a SKIP verdict on the model pick no longer hides the
    // value candidates (previously `return []` here) — they are judged by
    // their own EV bar below, and the conviction tier rides along per
    // candidate as the caveat.

    const cleanId = cleanFixtureId(f.id) || f.id;
    const matchDate = normalizeDateStr(f.matchDate);
    const candidates: ExtractedCandidatePick[] = [];

    for (const m of markets) {
      if (!m?.key) continue;
      if (isDisallowedMarketKey(m.key) || TRIVIAL_EXTREME_LINES.has(m.key)) continue;

      const modelProb = Number(m.probability ?? 0);
      if (!Number.isFinite(modelProb) || modelProb <= 0.05 || modelProb >= 0.99) continue;

      const melbetOdd =
        extractMelbetOddFromScraped(m.key, melbetOdds) ??
        (typeof m.marketOdds === 'number' &&
        Number.isFinite(m.marketOdds) &&
        m.marketOdds >= MIN_ALLOWED_MELBET_ODD &&
        m.marketOdds <= MAX_ALLOWED_MELBET_ODD
          ? m.marketOdds
          : undefined);

      if (
        melbetOdd === undefined ||
        melbetOdd < MIN_ALLOWED_MELBET_ODD ||
        melbetOdd > MAX_ALLOWED_MELBET_ODD ||
        !isAboveMinRecommendationOdds(modelProb, melbetOdd)
      ) {
        continue;
      }

      const evEdge = Number((modelProb * melbetOdd - 1).toFixed(4));
      const minThreshold = Number(m.minEvThreshold ?? baseMinEv);
      const isPositiveEv = m.isPositiveEV === true || evEdge >= minThreshold;
      if (!isPositiveEv || evEdge < minThreshold) continue;

      const impliedProb = Number((1 / melbetOdd).toFixed(4));
      const fairOdds = Number(Math.max(1.01, Math.min(100, 1 / modelProb)).toFixed(2));
      const b = melbetOdd - 1;
      const fullKelly = b > 0 ? Math.max(0, (modelProb * b - (1 - modelProb)) / b) : 0;
      const kellyFraction = Number(
        (m.kellyStakeFraction ?? Math.min(0.25, fullKelly * kellyScale)).toFixed(4)
      );

      candidates.push({
        id: `${cleanId}:${m.key}`,
        fixtureId: f.id,
        league: f.league || 'ALL',
        leagueName: f.leagueName || f.league || 'Competition',
        homeTeam: f.homeTeam,
        awayTeam: f.awayTeam,
        matchDate,
        kickOffTime: f.kickOffTime || 'TBD',
        timestamp: f.timestamp,
        marketKey: m.key,
        marketName: m.name || m.key,
        category: getHistoryMarketCategory(m.key),
        modelProb: Number(modelProb.toFixed(4)),
        melbetOdds: Number(melbetOdd.toFixed(2)),
        impliedProb,
        fairOdds,
        evEdge,
        minEvThreshold: Number(minThreshold.toFixed(4)),
        kellyFraction,
        tier: determineValueEdgeTier(evEdge),
        convictionTier,
      });
    }

    // Keep highest-EV positive picks per fixture (cap top 3 markets per match to avoid correlated noise bloat)
    candidates.sort((a, b) => b.evEdge - a.evEdge || b.modelProb - a.modelProb);
    return candidates.slice(0, 3);
  }

  public saveValueEdgeRecommendations(fixtures: Fixture[]): number {
    if (!isSqliteEnabled() || !Array.isArray(fixtures) || fixtures.length === 0) return 0;

    const now = new Date().toISOString();
    let changedCount = 0;

    try {
      const existingStmt = sqliteDb.prepare(
        `SELECT id, status, snapshot_locked, match_date, kick_off_time, timestamp
         FROM melbet_value_edge_recommendations
         WHERE fixture_id IN (?, ?) AND market_key = ?
         LIMIT 1`
      );
      const insertStmt = sqliteDb.prepare(`
        INSERT INTO melbet_value_edge_recommendations (
          id, fixture_id, league, league_name, home_team, away_team,
          match_date, kick_off_time, timestamp, market_key, market_name, category,
          model_prob, melbet_odds, implied_prob, fair_odds, ev_edge,
          min_ev_threshold, kelly_fraction, tier, conviction_tier,
          status, home_score, away_score, snapshot_locked,
          created_at, updated_at, settled_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          'PENDING', NULL, NULL, 0,
          ?, ?, NULL
        )
        ON CONFLICT(fixture_id, market_key) DO UPDATE SET
          league = excluded.league,
          league_name = excluded.league_name,
          kick_off_time = excluded.kick_off_time,
          timestamp = excluded.timestamp,
          market_name = excluded.market_name,
          category = excluded.category,
          model_prob = excluded.model_prob,
          melbet_odds = excluded.melbet_odds,
          implied_prob = excluded.implied_prob,
          fair_odds = excluded.fair_odds,
          ev_edge = excluded.ev_edge,
          min_ev_threshold = excluded.min_ev_threshold,
          kelly_fraction = excluded.kelly_fraction,
          tier = excluded.tier,
          conviction_tier = excluded.conviction_tier,
          updated_at = excluded.updated_at
        WHERE melbet_value_edge_recommendations.snapshot_locked = 0
          AND melbet_value_edge_recommendations.status = 'PENDING'
      `);

      const lockStmt = sqliteDb.prepare(
        `UPDATE melbet_value_edge_recommendations
         SET snapshot_locked = 1, updated_at = ?
         WHERE id = ? AND snapshot_locked = 0`
      );

      const tx = sqliteDb.transaction((items: Fixture[]) => {
        for (const f of items) {
          const picks = this.extractCandidatesForFixture(f);
          for (const p of picks) {
            const cleanId = cleanFixtureId(p.fixtureId);
            const existing = existingStmt.get(p.fixtureId, `fs_${cleanId}`, p.marketKey) as any;
            if (existing) {
              const started =
                Boolean(existing.snapshot_locked) ||
                existing.status !== 'PENDING' ||
                isMatchStarted({
                  matchDate: String(existing.match_date),
                  kickOffTime: String(existing.kick_off_time || ''),
                  timestamp:
                    existing.timestamp !== null && existing.timestamp !== undefined
                      ? Number(existing.timestamp)
                      : undefined,
                });
              if (started) {
                if (!existing.snapshot_locked) {
                  lockStmt.run(now, existing.id);
                }
                continue;
              }
            }

            const res = insertStmt.run(
              p.id,
              p.fixtureId,
              p.league,
              p.leagueName,
              p.homeTeam,
              p.awayTeam,
              p.matchDate,
              p.kickOffTime,
              p.timestamp ?? null,
              p.marketKey,
              p.marketName,
              p.category,
              p.modelProb,
              p.melbetOdds,
              p.impliedProb,
              p.fairOdds,
              p.evEdge,
              p.minEvThreshold,
              p.kellyFraction,
              p.tier,
              p.convictionTier ?? null,
              now,
              now
            );
            if (res.changes > 0) {
              changedCount += res.changes;
            }
          }
        }
      });

      tx(fixtures);
      if (changedCount > 0) {
        notifyDbMutation();
      }
    } catch (err: any) {
      console.warn('[ValueEdgeDB] Error saving positive-EV recommendations:', err?.message);
    }

    return changedCount;
  }

  public seedFromExistingUpcomingFixtures(): number {
    if (!isSqliteEnabled()) return 0;
    try {
      const pruned = sqliteDb
        .prepare(
          `DELETE FROM melbet_value_edge_recommendations
           WHERE status = 'PENDING'
             AND snapshot_locked = 0
             AND ROUND(melbet_odds, 2) <= 1.20`
        )
        .run();
      if (pruned.changes > 0) {
        notifyDbMutation();
      }

      const rows = sqliteDb
        .prepare(
          `SELECT full_fixture_json, status, kick_off_time, home_score, away_score
           FROM predictions
           WHERE match_state = 'upcoming'
             AND UPPER(COALESCE(status, 'SCHEDULED')) NOT IN ('FINISHED', 'POSTPONED', 'CANCELLED', 'LIVE')
             AND full_fixture_json IS NOT NULL`
        )
        .all() as any[];

      if (!rows || rows.length === 0) return 0;

      const fixtures: Fixture[] = [];
      for (const r of rows) {
        try {
          const f = JSON.parse(r.full_fixture_json) as Fixture;
          if (r.status) f.status = r.status;
          if (r.kick_off_time) f.kickOffTime = r.kick_off_time;
          fixtures.push(f);
        } catch {}
      }
      return this.saveValueEdgeRecommendations(fixtures);
    } catch (err: any) {
      console.warn('[ValueEdgeDB] Error seeding from existing upcoming fixtures:', err?.message);
      return 0;
    }
  }

  private lookupMatchOutcome(
    fixtureId: string,
    homeTeam: string,
    awayTeam: string,
    matchDate: string
  ): ResolvedMatchOutcome | null {
    const cleanId = cleanFixtureId(fixtureId);
    const normDate = normalizeDateStr(matchDate);
    const idVariants = [fixtureId, cleanId, `fs_${cleanId}`, `hist_${cleanId}`, `fs_hist_${cleanId}`];

    try {
      const predRow = sqliteDb
        .prepare(
          `SELECT status, home_score, away_score FROM predictions
           WHERE (fixture_id IN (?, ?, ?, ?, ?)
              OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?))
             AND (
               (UPPER(status) = 'FINISHED' AND home_score IS NOT NULL AND away_score IS NOT NULL)
               OR UPPER(status) IN ('POSTPONED', 'CANCELLED')
             )
           LIMIT 1`
        )
        .get(...idVariants, homeTeam, awayTeam, normDate) as any;
      if (predRow) {
        const st = String(predRow.status || '').toUpperCase();
        if (st === 'FINISHED' && predRow.home_score !== null && predRow.away_score !== null) {
          return {
            status: 'FINISHED',
            homeScore: Number(predRow.home_score),
            awayScore: Number(predRow.away_score),
          };
        }
        if (st === 'POSTPONED' || st === 'CANCELLED') {
          return { status: st, homeScore: null, awayScore: null };
        }
      }
    } catch {}

    try {
      const scrapedRow = sqliteDb
        .prepare(
          `SELECT status, home_score, away_score FROM flashscore_scraped_matches
           WHERE (match_id IN (?, ?, ?)
              OR (LOWER(home_name) = LOWER(?) AND LOWER(away_name) = LOWER(?) AND SUBSTR(match_date, 1, 10) = ?))
             AND (
               (UPPER(status) = 'FINISHED' AND home_score IS NOT NULL AND away_score IS NOT NULL)
               OR UPPER(status) IN ('POSTPONED', 'CANCELLED')
             )
           LIMIT 1`
        )
        .get(fixtureId, cleanId, `fs_${cleanId}`, homeTeam, awayTeam, normDate) as any;
      if (scrapedRow) {
        const st = String(scrapedRow.status || '').toUpperCase();
        if (st === 'FINISHED' && scrapedRow.home_score !== null && scrapedRow.away_score !== null) {
          return {
            status: 'FINISHED',
            homeScore: Number(scrapedRow.home_score),
            awayScore: Number(scrapedRow.away_score),
          };
        }
        if (st === 'POSTPONED' || st === 'CANCELLED') {
          return { status: st, homeScore: null, awayScore: null };
        }
      }
    } catch {}

    try {
      const histRow = sqliteDb
        .prepare(
          `SELECT fthg, ftag FROM historical_matches
           WHERE (id IN (?, ?, ?, ?)
              OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?))
             AND fthg IS NOT NULL AND ftag IS NOT NULL
           LIMIT 1`
        )
        .get(
          fixtureId,
          cleanId,
          `fs_hist_${cleanId}`,
          `hist_${cleanId}`,
          homeTeam,
          awayTeam,
          normDate
        ) as any;
      if (histRow && histRow.fthg !== null && histRow.ftag !== null) {
        return {
          status: 'FINISHED',
          homeScore: Number(histRow.fthg),
          awayScore: Number(histRow.ftag),
        };
      }
    } catch {}

    try {
      const upRow = sqliteDb
        .prepare(
          `SELECT status, score_json FROM upcoming_fixtures
           WHERE id IN (?, ?, ?)
             AND UPPER(status) IN ('FINISHED', 'POSTPONED', 'CANCELLED')
           LIMIT 1`
        )
        .get(fixtureId, cleanId, `fs_${cleanId}`) as any;
      if (upRow) {
        const st = String(upRow.status || '').toUpperCase();
        if (st === 'FINISHED' && upRow.score_json) {
          const parsedScore = safeParseJson<{ home?: number; away?: number }>(upRow.score_json, {});
          if (
            parsedScore.home !== undefined &&
            parsedScore.away !== undefined &&
            Number.isFinite(Number(parsedScore.home)) &&
            Number.isFinite(Number(parsedScore.away))
          ) {
            return {
              status: 'FINISHED',
              homeScore: Number(parsedScore.home),
              awayScore: Number(parsedScore.away),
            };
          }
        } else if (st === 'POSTPONED' || st === 'CANCELLED') {
          return { status: st, homeScore: null, awayScore: null };
        }
      }
    } catch {}

    return null;
  }

  public reconcileValueEdgeOutcomes(): { updatedCount: number; lockedCount: number } {
    if (!isSqliteEnabled()) return { updatedCount: 0, lockedCount: 0 };

    let updatedCount = 0;
    let lockedCount = 0;
    const now = new Date().toISOString();

    try {
      const pendingRows = sqliteDb
        .prepare("SELECT * FROM melbet_value_edge_recommendations WHERE status = 'PENDING'")
        .all() as any[];

      const updateResultStmt = sqliteDb.prepare(`
        UPDATE melbet_value_edge_recommendations
        SET status = ?, home_score = ?, away_score = ?, snapshot_locked = 1, settled_at = ?, updated_at = ?
        WHERE id = ?
      `);
      const lockStmt = sqliteDb.prepare(`
        UPDATE melbet_value_edge_recommendations
        SET snapshot_locked = 1, updated_at = ?
        WHERE id = ? AND snapshot_locked = 0
      `);

      const tx = sqliteDb.transaction(() => {
        for (const row of pendingRows) {
          const outcome = this.lookupMatchOutcome(
            String(row.fixture_id),
            String(row.home_team),
            String(row.away_team),
            String(row.match_date)
          );
          if (outcome) {
            if (
              outcome.status === 'FINISHED' &&
              outcome.homeScore !== null &&
              outcome.awayScore !== null
            ) {
              const graded = evaluateMarketOutcome(
                String(row.market_key),
                outcome.homeScore,
                outcome.awayScore
              );
              updateResultStmt.run(
                graded,
                outcome.homeScore,
                outcome.awayScore,
                now,
                now,
                row.id
              );
              updatedCount++;
            } else {
              updateResultStmt.run('VOID', null, null, now, now, row.id);
              updatedCount++;
            }
          } else if (
            !row.snapshot_locked &&
            isMatchStarted({
              matchDate: String(row.match_date),
              kickOffTime: String(row.kick_off_time || ''),
              timestamp:
                row.timestamp !== null && row.timestamp !== undefined
                  ? Number(row.timestamp)
                  : undefined,
            })
          ) {
            const res = lockStmt.run(now, row.id);
            lockedCount += res.changes;
          }
        }
      });

      tx();
      if (updatedCount > 0 || lockedCount > 0) {
        notifyDbMutation();
      }
    } catch (err: any) {
      console.warn('[ValueEdgeDB] Error reconciling value edge outcomes:', err?.message);
    }

    return { updatedCount, lockedCount };
  }

  public clearValueEdgeRecommendationsSync(): void {
    if (!isSqliteEnabled()) return;
    try {
      sqliteDb.exec('DELETE FROM melbet_value_edge_recommendations;');
      notifyDbMutation();
    } catch (err: any) {
      console.warn('[ValueEdgeDB] Error clearing value edge recommendations:', err?.message);
    }
  }

  public getEvaluationReport(): ValueEdgeEvaluationResponse {
    const emptySummary = createEmptyValueEdgeSummary();
    if (!isSqliteEnabled()) {
      return {
        success: true,
        summary: emptySummary,
        recommendations: [],
      };
    }

    // Seed from existing upcoming predictions if table has no pending rows yet, then reconcile outcomes
    try {
      const countRow = sqliteDb
        .prepare('SELECT COUNT(*) as cnt FROM melbet_value_edge_recommendations')
        .get() as { cnt?: number } | undefined;
      if (!countRow || Number(countRow.cnt || 0) === 0) {
        this.seedFromExistingUpcomingFixtures();
      }
    } catch {}

    this.reconcileValueEdgeOutcomes();

    try {
      const rows = sqliteDb
        .prepare(
          `SELECT * FROM melbet_value_edge_recommendations
           ORDER BY match_date DESC, COALESCE(timestamp, 0) DESC, ev_edge DESC`
        )
        .all() as any[];

      const recommendations = rows.map((r) => this.mapRow(r));
      const summary = createEmptyValueEdgeSummary();
      summary.totalPicks = recommendations.length;

      let probSum = 0;
      let oddsSum = 0;
      let evSum = 0;
      let profitUnits = 0;

      const tierAccum: Record<
        ValueEdgeTier,
        { profit: number; evSum: number; oddsSum: number }
      > = {
        STRONG: { profit: 0, evSum: 0, oddsSum: 0 },
        MODERATE: { profit: 0, evSum: 0, oddsSum: 0 },
        SLIGHT: { profit: 0, evSum: 0, oddsSum: 0 },
      };

      const categoryMap = new Map<
        string,
        ValueEdgeCategoryStats & { _profit: number; _evSum: number }
      >();

      for (const rec of recommendations) {
        probSum += rec.modelProb;
        oddsSum += rec.melbetOdds;
        evSum += rec.evEdge;

        const tierBucket = summary.byTier[rec.tier];
        tierBucket.total += 1;
        tierAccum[rec.tier].evSum += rec.evEdge;
        tierAccum[rec.tier].oddsSum += rec.melbetOdds;

        let catBucket = categoryMap.get(rec.category);
        if (!catBucket) {
          catBucket = {
            category: rec.category,
            total: 0,
            settled: 0,
            won: 0,
            lost: 0,
            voidCount: 0,
            pending: 0,
            winRate: 0,
            flatRoiPct: 0,
            avgEvEdge: 0,
            _profit: 0,
            _evSum: 0,
          };
          categoryMap.set(rec.category, catBucket);
        }
        catBucket.total += 1;
        catBucket._evSum += rec.evEdge;

        if (rec.status === 'WON') {
          summary.wonPicks += 1;
          tierBucket.won += 1;
          catBucket.won += 1;
          const net = rec.melbetOdds - 1;
          profitUnits += net;
          tierAccum[rec.tier].profit += net;
          catBucket._profit += net;
        } else if (rec.status === 'LOST') {
          summary.lostPicks += 1;
          tierBucket.lost += 1;
          catBucket.lost += 1;
          profitUnits -= 1;
          tierAccum[rec.tier].profit -= 1;
          catBucket._profit -= 1;
        } else if (rec.status === 'VOID') {
          summary.voidPicks += 1;
          tierBucket.voidCount += 1;
          catBucket.voidCount += 1;
        } else {
          summary.pendingPicks += 1;
          tierBucket.pending += 1;
          catBucket.pending += 1;
        }
      }

      summary.settledPicks = summary.wonPicks + summary.lostPicks;
      summary.hitRate =
        summary.settledPicks > 0
          ? Number(((summary.wonPicks / summary.settledPicks) * 100).toFixed(1))
          : 0;
      summary.avgModelProb =
        recommendations.length > 0
          ? Number(((probSum / recommendations.length) * 100).toFixed(1))
          : 0;
      summary.avgMelbetOdds =
        recommendations.length > 0
          ? Number((oddsSum / recommendations.length).toFixed(2))
          : 0;
      summary.avgEvEdge =
        recommendations.length > 0
          ? Number(((evSum / recommendations.length) * 100).toFixed(1))
          : 0;
      summary.totalProfitUnits = Number(profitUnits.toFixed(2));
      summary.flatRoiPct =
        summary.settledPicks > 0
          ? Number(((profitUnits / summary.settledPicks) * 100).toFixed(1))
          : 0;

      for (const tier of ['STRONG', 'MODERATE', 'SLIGHT'] as ValueEdgeTier[]) {
        const b = summary.byTier[tier];
        b.settled = b.won + b.lost;
        b.winRate = b.settled > 0 ? Number(((b.won / b.settled) * 100).toFixed(1)) : 0;
        b.flatRoiPct =
          b.settled > 0 ? Number(((tierAccum[tier].profit / b.settled) * 100).toFixed(1)) : 0;
        b.avgEvEdge =
          b.total > 0 ? Number(((tierAccum[tier].evSum / b.total) * 100).toFixed(1)) : 0;
        b.avgOdds = b.total > 0 ? Number((tierAccum[tier].oddsSum / b.total).toFixed(2)) : 0;
      }

      summary.byCategory = Array.from(categoryMap.values())
        .map(({ _profit, _evSum, ...c }) => {
          c.settled = c.won + c.lost;
          c.winRate = c.settled > 0 ? Number(((c.won / c.settled) * 100).toFixed(1)) : 0;
          c.flatRoiPct = c.settled > 0 ? Number(((_profit / c.settled) * 100).toFixed(1)) : 0;
          c.avgEvEdge = c.total > 0 ? Number(((_evSum / c.total) * 100).toFixed(1)) : 0;
          return c;
        })
        .sort((a, b) => b.total - a.total || b.flatRoiPct - a.flatRoiPct);

      return {
        success: true,
        summary,
        recommendations,
      };
    } catch (err: any) {
      console.error('[ValueEdgeDB] Error reading evaluation report:', err?.message);
      return {
        success: false,
        summary: emptySummary,
        recommendations: [],
      };
    }
  }
}

export const valueEdgeDb = new ValueEdgeDatabase();
