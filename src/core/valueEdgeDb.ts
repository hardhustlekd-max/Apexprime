import {
  cleanFixtureId,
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
import {
  evaluateMarketOutcome,
  getHistoryMarketCategory,
  isDisallowedMarketKey,
  TRIVIAL_EXTREME_LINES,
} from './marketEvaluator.js';
import { isSimulationLeague } from './leagueMapper.js';
import { isSqliteEnabled, notifyDbMutation, sqliteDb } from './sqliteClient.js';
import { loggerService } from '../services/loggerService.js';

interface ResolvedMatchOutcome {
  status: 'FINISHED' | 'POSTPONED' | 'CANCELLED';
  homeScore: number | null;
  awayScore: number | null;
}

export function determineValueEdgeTier(evEdge: number): ValueEdgeTier {
  if (evEdge >= 0.15) return 'HIGH';
  if (evEdge >= 0.08) return 'MODERATE';
  return 'BALANCED';
}

export function createEmptyTierStats(tier: ValueEdgeTier): ValueEdgeTierStats {
  const label =
    tier === 'HIGH' ? 'High Edge' : tier === 'MODERATE' ? 'Moderate Edge' : 'Balanced Edge';
  const edgeRange =
    tier === 'HIGH' ? '≥ 15.0% EV' : tier === 'MODERATE' ? '8.0% – 15.0% EV' : '3.0% – 8.0% EV';
  return {
    tier,
    label,
    edgeRange,
    total: 0,
    settled: 0,
    won: 0,
    lost: 0,
    voidCount: 0,
    pending: 0,
    winRate: 0,
    avgEvEdge: 0,
    avgModelProb: 0,
    avgOdds: 0,
    flatRoiPct: 0,
    kellyRoiPct: 0,
    unitsProfit: 0,
  };
}

export function createEmptyValueEdgeSummary(): ValueEdgeEvaluationSummary {
  return {
    totalRecommendations: 0,
    settledRecommendations: 0,
    wonRecommendations: 0,
    lostRecommendations: 0,
    voidRecommendations: 0,
    pendingRecommendations: 0,
    hitRate: 0,
    avgModelProb: 0,
    avgMelbetOdds: 0,
    avgEvEdge: 0,
    flatRoiPct: 0,
    kellyRoiPct: 0,
    unitsProfit: 0,
    bestValueOnly: {
      total: 0,
      settled: 0,
      won: 0,
      lost: 0,
      voidCount: 0,
      pending: 0,
      hitRate: 0,
      avgEvEdge: 0,
      avgOdds: 0,
      flatRoiPct: 0,
      unitsProfit: 0,
    },
    byTier: {
      HIGH: createEmptyTierStats('HIGH'),
      MODERATE: createEmptyTierStats('MODERATE'),
      BALANCED: createEmptyTierStats('BALANCED'),
    },
    byCategory: [],
  };
}

export class ValueEdgeDatabase {
  private mapRow(row: any): ValueEdgeRecommendationRecord {
    return {
      id: String(row.id),
      fixtureId: String(row.fixture_id),
      league: String(row.league || ''),
      leagueName: String(row.league_name || row.league || 'Unknown Competition'),
      homeTeam: String(row.home_team),
      awayTeam: String(row.away_team),
      matchDate: normalizeDateStr(String(row.match_date)),
      kickOffTime: String(row.kick_off_time || 'TBD'),
      timestamp:
        row.timestamp !== null && row.timestamp !== undefined ? Number(row.timestamp) : undefined,
      marketKey: String(row.market_key),
      marketName: String(row.market_name),
      marketCategory: String(row.market_category || '1X2'),
      modelProb: Number(row.model_prob ?? 0),
      melbetOdds: Number(row.melbet_odds ?? 1),
      fairOdds: Number(row.fair_odds ?? (row.model_prob > 0 ? 1 / row.model_prob : 1)),
      evEdge: Number(row.ev_edge ?? 0),
      minEvRequired: Number(row.min_ev_required ?? 0.03),
      kellyFraction: Number(row.kelly_fraction ?? 0),
      isBestValue: Boolean(row.is_best_value),
      status: (String(row.status || 'PENDING').toUpperCase() as ValueEdgeRecommendationStatus) || 'PENDING',
      homeScore:
        row.home_score !== null && row.home_score !== undefined ? Number(row.home_score) : null,
      awayScore:
        row.away_score !== null && row.away_score !== undefined ? Number(row.away_score) : null,
      snapshotLocked: Boolean(row.snapshot_locked),
      createdAt: String(row.created_at || new Date().toISOString()),
      settledAt: row.settled_at ? String(row.settled_at) : null,
    };
  }

  /**
   * Scans fixtures and persists positive EV recommendations backed by Melbet decimal odds into SQLite.
   * Locks pre-match odds & model metrics as soon as the match kicks off.
   */
  saveValueEdgeRecommendations(fixtures: Fixture[]): number {
    if (!isSqliteEnabled() || !Array.isArray(fixtures) || fixtures.length === 0) {
      return 0;
    }

    const now = new Date().toISOString();
    let savedCount = 0;

    try {
      const existingStmt = sqliteDb.prepare(`
        SELECT id, status, snapshot_locked, match_date, kick_off_time, timestamp
        FROM melbet_value_edge_recommendations
        WHERE fixture_id = ? AND market_key = ?
        LIMIT 1
      `);

      const insertStmt = sqliteDb.prepare(`
        INSERT INTO melbet_value_edge_recommendations (
          id, fixture_id, league, league_name, home_team, away_team,
          match_date, kick_off_time, timestamp, market_key, market_name,
          market_category, model_prob, melbet_odds, fair_odds, ev_edge,
          min_ev_required, kelly_fraction, is_best_value, status,
          home_score, away_score, snapshot_locked, created_at, settled_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?
        )
      `);

      const updatePendingStmt = sqliteDb.prepare(`
        UPDATE melbet_value_edge_recommendations
        SET league = ?, league_name = ?, home_team = ?, away_team = ?,
            match_date = ?, kick_off_time = ?, timestamp = ?, market_name = ?,
            market_category = ?, model_prob = ?, melbet_odds = ?, fair_odds = ?,
            ev_edge = ?, min_ev_required = ?, kelly_fraction = ?, is_best_value = ?
        WHERE id = ? AND snapshot_locked = 0
      `);

      const writeTx = sqliteDb.transaction(() => {
        for (const f of fixtures) {
          if (!f || !f.id || !f.homeTeam || !f.awayTeam) continue;
          if (isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)) {
            continue;
          }

          const started = isMatchStarted({
            matchDate: f.matchDate,
            kickOffTime: f.kickOffTime,
            timestamp: f.timestamp,
            status: f.status,
          });

          // Check if fixture has Melbet market odds
          const hasMelbetOdds =
            f.marketOdds?.provider === 'MELBET' ||
            f.prediction?.marketOdds?.provider === 'MELBET';

          const pred = f.prediction;
          const bestVal = pred?.bestValueBet;
          const markets: MarketOption[] = Array.isArray(f.markets) ? f.markets : [];

          // Collect candidates: bestValueBet + any market with positive EV edge >= 0.02
          const candidateMap = new Map<
            string,
            {
              key: string;
              name: string;
              prob: number;
              odds: number;
              evEdge: number;
              minEvRequired: number;
              kellyFraction: number;
              isBestValue: boolean;
            }
          >();

          if (
            bestVal &&
            bestVal.key &&
            !isDisallowedMarketKey(bestVal.key) &&
            !TRIVIAL_EXTREME_LINES.has(bestVal.key) &&
            bestVal.marketOdds &&
            bestVal.marketOdds > 1.01 &&
            bestVal.evEdge > 0
          ) {
            candidateMap.set(bestVal.key, {
              key: bestVal.key,
              name: bestVal.name || bestVal.key,
              prob: Number(bestVal.probability.toFixed(4)),
              odds: Number(bestVal.marketOdds.toFixed(2)),
              evEdge: Number(bestVal.evEdge.toFixed(4)),
              minEvRequired: Number((bestVal.minEvRequired ?? 0.03).toFixed(4)),
              kellyFraction: Number((bestVal.kellyFraction ?? 0).toFixed(4)),
              isBestValue: true,
            });
          }

          for (const m of markets) {
            if (
              !m ||
              !m.key ||
              isDisallowedMarketKey(m.key) ||
              TRIVIAL_EXTREME_LINES.has(m.key) ||
              !m.marketOdds ||
              m.marketOdds <= 1.01
            ) {
              continue;
            }

            const evEdge =
              m.evEdge !== undefined
                ? m.evEdge
                : Number((m.probability * m.marketOdds - 1).toFixed(4));
            const minReq = m.minEvThreshold ?? 0.03;
            const isPositive = m.isPositiveEV ?? evEdge >= minReq;

            // Value edge criterion: must have positive EV edge and viable model confidence (>= 40% win rate)
            if (isPositive && evEdge >= 0.02 && m.probability >= 0.40) {
              const isBest = bestVal?.key === m.key;
              if (!candidateMap.has(m.key)) {
                candidateMap.set(m.key, {
                  key: m.key,
                  name: m.name || m.key,
                  prob: Number(m.probability.toFixed(4)),
                  odds: Number(m.marketOdds.toFixed(2)),
                  evEdge: Number(evEdge.toFixed(4)),
                  minEvRequired: Number(minReq.toFixed(4)),
                  kellyFraction: Number((m.kellyStakeFraction ?? 0).toFixed(4)),
                  isBestValue: isBest,
                });
              } else if (isBest) {
                const existing = candidateMap.get(m.key)!;
                existing.isBestValue = true;
              }
            }
          }

          // If no market candidates directly had odds, but fixture had Melbet provider odds, attempt extraction
          if (candidateMap.size === 0 && hasMelbetOdds && pred) {
            const hwOdds = f.marketOdds?.homeOdds ?? f.prediction?.marketOdds?.homeOdds;
            const awOdds = f.marketOdds?.awayOdds ?? f.prediction?.marketOdds?.awayOdds;
            const drOdds = f.marketOdds?.drawOdds ?? f.prediction?.marketOdds?.drawOdds;
            const o25Odds = f.marketOdds?.over25Odds ?? f.prediction?.marketOdds?.over25Odds;
            const bttsOdds = f.marketOdds?.bttsYesOdds ?? f.prediction?.marketOdds?.bttsYesOdds;

            const checkManual = (key: string, name: string, prob: number, odds?: number) => {
              if (odds && odds > 1.01 && prob >= 0.40) {
                const edge = Number((prob * odds - 1).toFixed(4));
                if (edge >= 0.03) {
                  candidateMap.set(key, {
                    key,
                    name,
                    prob: Number(prob.toFixed(4)),
                    odds: Number(odds.toFixed(2)),
                    evEdge: edge,
                    minEvRequired: 0.03,
                    kellyFraction: Number(Math.min(0.25, Math.max(0, (prob * (odds - 1) - (1 - prob)) / (odds - 1)) * 0.25).toFixed(4)),
                    isBestValue: bestVal?.key === key,
                  });
                }
              }
            };

            checkManual('HOME_WIN', `${f.homeTeam} to Win`, pred.homeWinProb, hwOdds);
            checkManual('AWAY_WIN', `${f.awayTeam} to Win`, pred.awayWinProb, awOdds);
            checkManual('DRAW', 'Draw', pred.drawProb, drOdds);
            checkManual('OVER_25', 'Over 2.5 Goals', pred.over25Prob, o25Odds);
            checkManual('BTTS_YES', 'Both Teams to Score', pred.bttsProb, bttsOdds);
          }

          if (candidateMap.size === 0) continue;

          for (const cand of candidateMap.values()) {
            const cleanId = cleanFixtureId(f.id);
            const recId = `mve_${cleanId}_${cand.key}`;
            const category = getHistoryMarketCategory(cand.key);
            const fairOdds = cand.prob > 0 ? Number((1 / cand.prob).toFixed(2)) : 2.0;

            const existingRow = existingStmt.get(f.id, cand.key) as any;
            if (existingRow) {
              // If already started or snapshot locked, do not overwrite pre-match odds/prob
              if (existingRow.snapshot_locked || started) {
                continue;
              }
              updatePendingStmt.run(
                f.league || '',
                f.leagueName || f.league || 'Competition',
                f.homeTeam,
                f.awayTeam,
                f.matchDate,
                f.kickOffTime || 'TBD',
                f.timestamp ?? null,
                cand.name,
                category,
                cand.prob,
                cand.odds,
                fairOdds,
                cand.evEdge,
                cand.minEvRequired,
                cand.kellyFraction,
                cand.isBestValue ? 1 : 0,
                existingRow.id
              );
              savedCount++;
            } else {
              insertStmt.run(
                recId,
                f.id,
                f.league || '',
                f.leagueName || f.league || 'Competition',
                f.homeTeam,
                f.awayTeam,
                f.matchDate,
                f.kickOffTime || 'TBD',
                f.timestamp ?? null,
                cand.key,
                cand.name,
                category,
                cand.prob,
                cand.odds,
                fairOdds,
                cand.evEdge,
                cand.minEvRequired,
                cand.kellyFraction,
                cand.isBestValue ? 1 : 0,
                'PENDING',
                null,
                null,
                started ? 1 : 0,
                now,
                null
              );
              savedCount++;
            }
          }
        }
      });

      writeTx();
      if (savedCount > 0) {
        notifyDbMutation();
      }
    } catch (err: any) {
      console.warn('[ValueEdgeDB] Error saving value edge recommendations:', err?.message);
    }

    return savedCount;
  }

  /**
   * Looks up actual match outcome across SQLite tables
   */
  private lookupMatchOutcome(
    fixtureId: string,
    homeTeam: string,
    awayTeam: string,
    matchDate: string
  ): ResolvedMatchOutcome | null {
    if (!isSqliteEnabled()) return null;
    const cleanId = cleanFixtureId(fixtureId);
    const mDate = normalizeDateStr(matchDate);

    // 1. Check predictions table
    try {
      const predRow = sqliteDb
        .prepare(`
          SELECT status, home_score, away_score
          FROM predictions
          WHERE (fixture_id = ? OR fixture_id = ? OR fixture_id = ?)
            OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?)
          LIMIT 1
        `)
        .get(fixtureId, cleanId, `fs_${cleanId}`, homeTeam, awayTeam, mDate) as any;

      if (predRow) {
        const status = String(predRow.status || '').toUpperCase();
        if (
          (status === 'FINISHED' || status === 'FT') &&
          predRow.home_score !== null &&
          predRow.away_score !== null
        ) {
          return {
            status: 'FINISHED',
            homeScore: Number(predRow.home_score),
            awayScore: Number(predRow.away_score),
          };
        }
        if (status === 'POSTPONED' || status === 'CANCELLED') {
          return { status, homeScore: null, awayScore: null };
        }
      }
    } catch {}

    // 2. Check flashscore_scraped_matches
    try {
      const scrapedRow = sqliteDb
        .prepare(`
          SELECT status, home_score, away_score
          FROM flashscore_scraped_matches
          WHERE (match_id = ? OR match_id = ?)
            OR (LOWER(home_name) = LOWER(?) AND LOWER(away_name) = LOWER(?) AND SUBSTR(match_date, 1, 10) = ?)
          LIMIT 1
        `)
        .get(cleanId, fixtureId, homeTeam, awayTeam, mDate) as any;

      if (scrapedRow) {
        const status = String(scrapedRow.status || '').toUpperCase();
        if (
          (status === 'FINISHED' || status === 'FT') &&
          scrapedRow.home_score !== null &&
          scrapedRow.away_score !== null
        ) {
          return {
            status: 'FINISHED',
            homeScore: Number(scrapedRow.home_score),
            awayScore: Number(scrapedRow.away_score),
          };
        }
        if (status === 'POSTPONED' || status === 'CANCELLED') {
          return { status, homeScore: null, awayScore: null };
        }
      }
    } catch {}

    // 3. Check historical_matches
    try {
      const histRow = sqliteDb
        .prepare(`
          SELECT fthg as home_score, ftag as away_score
          FROM historical_matches
          WHERE (id = ? OR id = ? OR id = ?)
            OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?)
          LIMIT 1
        `)
        .get(fixtureId, cleanId, `fs_hist_${cleanId}`, homeTeam, awayTeam, mDate) as any;

      if (histRow && histRow.home_score !== null && histRow.away_score !== null) {
        return {
          status: 'FINISHED',
          homeScore: Number(histRow.home_score),
          awayScore: Number(histRow.away_score),
        };
      }
    } catch {}

    // 4. Check upcoming_fixtures score_json
    try {
      const upRow = sqliteDb
        .prepare(`
          SELECT status, score_json
          FROM upcoming_fixtures
          WHERE (id = ? OR id = ?)
            OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?)
          LIMIT 1
        `)
        .get(fixtureId, cleanId, homeTeam, awayTeam, mDate) as any;

      if (upRow) {
        const status = String(upRow.status || '').toUpperCase();
        if (upRow.score_json) {
          try {
            const parsed = JSON.parse(upRow.score_json);
            if (parsed?.home !== undefined && parsed?.away !== undefined) {
              return {
                status: 'FINISHED',
                homeScore: Number(parsed.home),
                awayScore: Number(parsed.away),
              };
            }
          } catch {}
        }
        if (status === 'POSTPONED' || status === 'CANCELLED') {
          return { status, homeScore: null, awayScore: null };
        }
      }
    } catch {}

    return null;
  }

  /**
   * Reconciles all pending Melbet value edge recommendations against finished match outcomes.
   */
  reconcileValueEdgeOutcomes(): { updatedCount: number } {
    if (!isSqliteEnabled()) return { updatedCount: 0 };
    let updatedCount = 0;
    const now = new Date().toISOString();

    try {
      const pendingRows = sqliteDb
        .prepare("SELECT * FROM melbet_value_edge_recommendations WHERE status = 'PENDING'")
        .all() as any[];

      const updateResultStmt = sqliteDb.prepare(`
        UPDATE melbet_value_edge_recommendations
        SET status = ?, home_score = ?, away_score = ?, snapshot_locked = 1, settled_at = ?
        WHERE id = ?
      `);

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
            updateResultStmt.run(graded, outcome.homeScore, outcome.awayScore, now, row.id);
            updatedCount++;
          } else if (outcome.status === 'POSTPONED' || outcome.status === 'CANCELLED') {
            updateResultStmt.run('VOID', null, null, now, row.id);
            updatedCount++;
          }
        }
      }

      if (updatedCount > 0) {
        notifyDbMutation();
        loggerService.addLog({
          level: 'SUCCESS',
          category: 'DATABASE',
          source: 'ValueEdgeDB',
          message: `Reconciled ${updatedCount} Melbet value edge recommendation outcome(s)`,
        });
      }
    } catch (err: any) {
      console.warn('[ValueEdgeDB] Error reconciling value edge outcomes:', err?.message);
    }

    return { updatedCount };
  }

  /**
   * Seeds value edge recommendations from existing upcoming fixtures and predictions in SQLite if table is empty.
   */
  seedFromExistingUpcomingFixtures(): number {
    if (!isSqliteEnabled()) return 0;
    try {
      const countRow = sqliteDb
        .prepare('SELECT COUNT(*) as count FROM melbet_value_edge_recommendations')
        .get() as any;
      if (countRow && Number(countRow.count) > 0) {
        // Table already has records; run reconciliation for any pending matches
        return this.reconcileValueEdgeOutcomes().updatedCount;
      }

      const rows = sqliteDb
        .prepare(`
          SELECT full_fixture_json
          FROM predictions
          WHERE full_fixture_json IS NOT NULL
        `)
        .all() as any[];

      const fixtures: Fixture[] = [];
      for (const r of rows) {
        try {
          const parsed = JSON.parse(r.full_fixture_json) as Fixture;
          if (parsed && parsed.id && parsed.prediction) {
            fixtures.push(parsed);
          }
        } catch {}
      }

      const saved = this.saveValueEdgeRecommendations(fixtures);
      this.reconcileValueEdgeOutcomes();
      return saved;
    } catch (err: any) {
      console.warn('[ValueEdgeDB] Notice seeding value edge recommendations:', err?.message);
      return 0;
    }
  }

  /**
   * Retrieves all recommendations, applies optional filters, and computes comprehensive evaluation summary.
   */
  getValueEdgeEvaluation(filters?: {
    tier?: 'ALL' | ValueEdgeTier;
    onlyBestValue?: boolean;
    category?: string;
    status?: 'ALL' | ValueEdgeRecommendationStatus;
    search?: string;
    sortBy?: 'EV_DESC' | 'DATE_DESC' | 'ODDS_DESC' | 'PROB_DESC';
  }): ValueEdgeEvaluationResponse {
    if (!isSqliteEnabled()) {
      return {
        success: false,
        sqliteBlocked: true,
        summary: createEmptyValueEdgeSummary(),
        recommendations: [],
      };
    }

    try {
      this.seedFromExistingUpcomingFixtures();

      const allRows = sqliteDb
        .prepare(`
          SELECT * FROM melbet_value_edge_recommendations
          ORDER BY match_date DESC, kick_off_time DESC, ev_edge DESC
        `)
        .all() as any[];

      const allRecords: ValueEdgeRecommendationRecord[] = allRows.map((r) => this.mapRow(r));

      // Global Summary Aggregation
      let totalRecs = allRecords.length;
      let settledRecs = 0;
      let wonRecs = 0;
      let lostRecs = 0;
      let voidRecs = 0;
      let pendingRecs = 0;

      let sumModelProb = 0;
      let sumOdds = 0;
      let sumEvEdge = 0;

      let flatProfitUnits = 0;
      let kellyProfitUnits = 0;
      let kellyStakesTotal = 0;

      // Best Value only metrics
      let bvTotal = 0;
      let bvSettled = 0;
      let bvWon = 0;
      let bvLost = 0;
      let bvVoid = 0;
      let bvPending = 0;
      let bvSumEv = 0;
      let bvSumOdds = 0;
      let bvFlatProfit = 0;

      // Tier accumulators
      const tierMap: Record<ValueEdgeTier, {
        total: number;
        settled: number;
        won: number;
        lost: number;
        void: number;
        pending: number;
        sumEv: number;
        sumProb: number;
        sumOdds: number;
        flatProfit: number;
        kellyProfit: number;
        kellyStakes: number;
      }> = {
        HIGH: { total: 0, settled: 0, won: 0, lost: 0, void: 0, pending: 0, sumEv: 0, sumProb: 0, sumOdds: 0, flatProfit: 0, kellyProfit: 0, kellyStakes: 0 },
        MODERATE: { total: 0, settled: 0, won: 0, lost: 0, void: 0, pending: 0, sumEv: 0, sumProb: 0, sumOdds: 0, flatProfit: 0, kellyProfit: 0, kellyStakes: 0 },
        BALANCED: { total: 0, settled: 0, won: 0, lost: 0, void: 0, pending: 0, sumEv: 0, sumProb: 0, sumOdds: 0, flatProfit: 0, kellyProfit: 0, kellyStakes: 0 },
      };

      // Category accumulators
      const catMap = new Map<string, {
        category: string;
        label: string;
        total: number;
        settled: number;
        won: number;
        lost: number;
        void: number;
        pending: number;
        sumOdds: number;
        sumEv: number;
        flatProfit: number;
      }>();

      for (const rec of allRecords) {
        sumModelProb += rec.modelProb;
        sumOdds += rec.melbetOdds;
        sumEvEdge += rec.evEdge;

        const tier = determineValueEdgeTier(rec.evEdge);
        const tAccum = tierMap[tier];
        tAccum.total++;
        tAccum.sumEv += rec.evEdge;
        tAccum.sumProb += rec.modelProb;
        tAccum.sumOdds += rec.melbetOdds;

        let catAccum = catMap.get(rec.marketCategory);
        if (!catAccum) {
          catAccum = {
            category: rec.marketCategory,
            label: rec.marketCategory.replace(/_/g, ' '),
            total: 0,
            settled: 0,
            won: 0,
            lost: 0,
            void: 0,
            pending: 0,
            sumOdds: 0,
            sumEv: 0,
            flatProfit: 0,
          };
          catMap.set(rec.marketCategory, catAccum);
        }
        catAccum.total++;
        catAccum.sumOdds += rec.melbetOdds;
        catAccum.sumEv += rec.evEdge;

        if (rec.isBestValue) {
          bvTotal++;
          bvSumEv += rec.evEdge;
          bvSumOdds += rec.melbetOdds;
        }

        if (rec.status === 'WON') {
          settledRecs++;
          wonRecs++;
          flatProfitUnits += rec.melbetOdds - 1;
          const kStake = rec.kellyFraction > 0 ? rec.kellyFraction : 0.05;
          kellyStakesTotal += kStake;
          kellyProfitUnits += kStake * (rec.melbetOdds - 1);

          tAccum.settled++;
          tAccum.won++;
          tAccum.flatProfit += rec.melbetOdds - 1;
          tAccum.kellyStakes += kStake;
          tAccum.kellyProfit += kStake * (rec.melbetOdds - 1);

          catAccum.settled++;
          catAccum.won++;
          catAccum.flatProfit += rec.melbetOdds - 1;

          if (rec.isBestValue) {
            bvSettled++;
            bvWon++;
            bvFlatProfit += rec.melbetOdds - 1;
          }
        } else if (rec.status === 'LOST') {
          settledRecs++;
          lostRecs++;
          flatProfitUnits -= 1;
          const kStake = rec.kellyFraction > 0 ? rec.kellyFraction : 0.05;
          kellyStakesTotal += kStake;
          kellyProfitUnits -= kStake;

          tAccum.settled++;
          tAccum.lost++;
          tAccum.flatProfit -= 1;
          tAccum.kellyStakes += kStake;
          tAccum.kellyProfit -= kStake;

          catAccum.settled++;
          catAccum.lost++;
          catAccum.flatProfit -= 1;

          if (rec.isBestValue) {
            bvSettled++;
            bvLost++;
            bvFlatProfit -= 1;
          }
        } else if (rec.status === 'VOID') {
          settledRecs++;
          voidRecs++;
          tAccum.settled++;
          tAccum.void++;
          catAccum.settled++;
          catAccum.void++;
          if (rec.isBestValue) {
            bvSettled++;
            bvVoid++;
          }
        } else {
          pendingRecs++;
          tAccum.pending++;
          catAccum.pending++;
          if (rec.isBestValue) {
            bvPending++;
          }
        }
      }

      const hitRate =
        settledRecs > 0 ? Number(((wonRecs / settledRecs) * 100).toFixed(1)) : 0;
      const avgModelProb =
        totalRecs > 0 ? Number(((sumModelProb / totalRecs) * 100).toFixed(1)) : 0;
      const avgMelbetOdds =
        totalRecs > 0 ? Number((sumOdds / totalRecs).toFixed(2)) : 0;
      const avgEvEdge =
        totalRecs > 0 ? Number(((sumEvEdge / totalRecs) * 100).toFixed(1)) : 0;
      const flatRoiPct =
        settledRecs > 0 ? Number(((flatProfitUnits / settledRecs) * 100).toFixed(1)) : 0;
      const kellyRoiPct =
        kellyStakesTotal > 0
          ? Number(((kellyProfitUnits / kellyStakesTotal) * 100).toFixed(1))
          : 0;

      const buildTierOutput = (t: ValueEdgeTier): ValueEdgeTierStats => {
        const raw = tierMap[t];
        const empty = createEmptyTierStats(t);
        const wRate = raw.settled > 0 ? Number(((raw.won / raw.settled) * 100).toFixed(1)) : 0;
        const roi = raw.settled > 0 ? Number(((raw.flatProfit / raw.settled) * 100).toFixed(1)) : 0;
        const kRoi = raw.kellyStakes > 0 ? Number(((raw.kellyProfit / raw.kellyStakes) * 100).toFixed(1)) : 0;
        return {
          ...empty,
          total: raw.total,
          settled: raw.settled,
          won: raw.won,
          lost: raw.lost,
          voidCount: raw.void,
          pending: raw.pending,
          winRate: wRate,
          avgEvEdge: raw.total > 0 ? Number(((raw.sumEv / raw.total) * 100).toFixed(1)) : 0,
          avgModelProb: raw.total > 0 ? Number(((raw.sumProb / raw.total) * 100).toFixed(1)) : 0,
          avgOdds: raw.total > 0 ? Number((raw.sumOdds / raw.total).toFixed(2)) : 0,
          flatRoiPct: roi,
          kellyRoiPct: kRoi,
          unitsProfit: Number(raw.flatProfit.toFixed(2)),
        };
      };

      const categoriesOutput: ValueEdgeCategoryStats[] = Array.from(catMap.values())
        .map((c) => ({
          category: c.category,
          label: c.label,
          total: c.total,
          settled: c.settled,
          won: c.won,
          lost: c.lost,
          voidCount: c.void,
          pending: c.pending,
          winRate: c.settled > 0 ? Number(((c.won / c.settled) * 100).toFixed(1)) : 0,
          avgOdds: c.total > 0 ? Number((c.sumOdds / c.total).toFixed(2)) : 0,
          avgEvEdge: c.total > 0 ? Number(((c.sumEv / c.total) * 100).toFixed(1)) : 0,
          flatRoiPct: c.settled > 0 ? Number(((c.flatProfit / c.settled) * 100).toFixed(1)) : 0,
          unitsProfit: Number(c.flatProfit.toFixed(2)),
        }))
        .sort((a, b) => b.total - a.total);

      const bvHitRate =
        bvSettled > 0 ? Number(((bvWon / bvSettled) * 100).toFixed(1)) : 0;
      const bvAvgEv =
        bvTotal > 0 ? Number(((bvSumEv / bvTotal) * 100).toFixed(1)) : 0;
      const bvAvgOdds =
        bvTotal > 0 ? Number((bvSumOdds / bvTotal).toFixed(2)) : 0;
      const bvRoi =
        bvSettled > 0 ? Number(((bvFlatProfit / bvSettled) * 100).toFixed(1)) : 0;

      const summary: ValueEdgeEvaluationSummary = {
        totalRecommendations: totalRecs,
        settledRecommendations: settledRecs,
        wonRecommendations: wonRecs,
        lostRecommendations: lostRecs,
        voidRecommendations: voidRecs,
        pendingRecommendations: pendingRecs,
        hitRate,
        avgModelProb,
        avgMelbetOdds,
        avgEvEdge,
        flatRoiPct,
        kellyRoiPct,
        unitsProfit: Number(flatProfitUnits.toFixed(2)),
        bestValueOnly: {
          total: bvTotal,
          settled: bvSettled,
          won: bvWon,
          lost: bvLost,
          voidCount: bvVoid,
          pending: bvPending,
          hitRate: bvHitRate,
          avgEvEdge: bvAvgEv,
          avgOdds: bvAvgOdds,
          flatRoiPct: bvRoi,
          unitsProfit: Number(bvFlatProfit.toFixed(2)),
        },
        byTier: {
          HIGH: buildTierOutput('HIGH'),
          MODERATE: buildTierOutput('MODERATE'),
          BALANCED: buildTierOutput('BALANCED'),
        },
        byCategory: categoriesOutput,
      };

      // Apply Filters to recommendations list
      let filtered = allRecords;

      if (filters?.onlyBestValue) {
        filtered = filtered.filter((r) => r.isBestValue);
      }

      if (filters?.tier && filters.tier !== 'ALL') {
        filtered = filtered.filter((r) => determineValueEdgeTier(r.evEdge) === filters.tier);
      }

      if (filters?.category && filters.category !== 'ALL') {
        const catUpper = filters.category.toUpperCase();
        filtered = filtered.filter((r) => r.marketCategory === catUpper);
      }

      if (filters?.status && filters.status !== 'ALL') {
        filtered = filtered.filter((r) => r.status === filters.status);
      }

      if (filters?.search && filters.search.trim()) {
        const q = filters.search.trim().toLowerCase();
        filtered = filtered.filter((r) =>
          `${r.homeTeam} ${r.awayTeam} ${r.leagueName} ${r.marketName} ${r.marketKey}`
            .toLowerCase()
            .includes(q)
        );
      }

      // Sort
      const sortBy = filters?.sortBy || 'EV_DESC';
      filtered = filtered.slice().sort((a, b) => {
        if (sortBy === 'DATE_DESC') {
          const c = b.matchDate.localeCompare(a.matchDate);
          if (c !== 0) return c;
          return (b.kickOffTime || '').localeCompare(a.kickOffTime || '');
        }
        if (sortBy === 'ODDS_DESC') {
          return b.melbetOdds - a.melbetOdds;
        }
        if (sortBy === 'PROB_DESC') {
          return b.modelProb - a.modelProb;
        }
        // EV_DESC
        if (Math.abs(b.evEdge - a.evEdge) > 1e-4) return b.evEdge - a.evEdge;
        return b.matchDate.localeCompare(a.matchDate);
      });

      return {
        success: true,
        sqliteBlocked: false,
        summary,
        recommendations: filtered,
        updatedAt: allRecords[0]?.settledAt || allRecords[0]?.createdAt || new Date().toISOString(),
      };
    } catch (err: any) {
      console.warn('[ValueEdgeDB] Error evaluating value bets:', err?.message);
      return {
        success: false,
        sqliteBlocked: false,
        summary: createEmptyValueEdgeSummary(),
        recommendations: [],
      };
    }
  }

  clearValueEdgeRecommendationsSync(): void {
    if (!isSqliteEnabled()) return;
    try {
      sqliteDb.exec('DELETE FROM melbet_value_edge_recommendations;');
      notifyDbMutation();
    } catch (err: any) {
      console.warn('[ValueEdgeDB] Failed to clear value edge recommendations:', err?.message);
    }
  }
}

export const valueEdgeDb = new ValueEdgeDatabase();
