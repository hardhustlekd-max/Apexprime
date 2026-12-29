import {
  AccumulatorRegime,
  AccumulatorTier,
  ALL_ACCUMULATOR_TIERS,
  cleanFixtureId,
  FeaturedAccumulatorGroupDTO,
  FeaturedAccumulatorLegItem,
  FeaturedMarketTier,
  FeaturedTierEvaluationStats,
  FeaturedTipLegRecord,
  FeaturedTipsEvaluationResponse,
  FeaturedTipsEvaluationSummary,
  FeaturedTipStatus,
} from './types.js';
import { getTierRegime } from './featuredAccumulatorBuilder.js';
import { isMatchStarted, normalizeDateStr } from './dateUtils.js';
import { evaluateMarketOutcome } from './marketEvaluator.js';
import { isSqliteEnabled, notifyDbMutation, sqliteDb } from './sqliteClient.js';

function safeParseJson<T>(raw: any, fallback: T): T {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function createEmptyTierStats(): FeaturedTierEvaluationStats {
  return {
    total: 0,
    settled: 0,
    won: 0,
    lost: 0,
    voidCount: 0,
    pending: 0,
    winRate: 0,
    flatRoiPct: 0,
    avgTotalOdds: 0,
  };
}

export function createEmptyFeaturedEvaluationSummary(): FeaturedTipsEvaluationSummary {
  return {
    totalLegs: 0,
    settledLegs: 0,
    wonLegs: 0,
    lostLegs: 0,
    voidLegs: 0,
    pendingLegs: 0,
    legHitRate: 0,
    avgLegModelProb: 0,
    avgLegOdds: 0,
    legFlatRoiPct: 0,
    totalSlips: 0,
    settledSlips: 0,
    wonSlips: 0,
    lostSlips: 0,
    voidSlips: 0,
    pendingSlips: 0,
    slipWinRate: 0,
    slipFlatRoiPct: 0,
    byTier: {
      ODDS_4_8: createEmptyTierStats(),
      ODDS_8_20: createEmptyTierStats(),
      ODDS_20_50: createEmptyTierStats(),
      ODDS_50_100: createEmptyTierStats(),
      ODDS_100_300: createEmptyTierStats(),
      ODDS_300_600: createEmptyTierStats(),
      ODDS_600_1200: createEmptyTierStats(),
      ODDS_1200_PLUS: createEmptyTierStats(),
      SAFE_TREBLE: createEmptyTierStats(),
      FOLD_5: createEmptyTierStats(),
      FOLD_10: createEmptyTierStats(),
      FOLD_15: createEmptyTierStats(),
      FOLD_20: createEmptyTierStats(),
      SAFE_SINGLE: createEmptyTierStats(),
      SAFE_DOUBLE: createEmptyTierStats(),
      LOW: createEmptyTierStats(),
      MEDIUM: createEmptyTierStats(),
      MEGA: createEmptyTierStats(),
      MEGA_50_200: createEmptyTierStats(),
      MEGA_200_400: createEmptyTierStats(),
      MEGA_400_800: createEmptyTierStats(),
      MEGA_800_2000: createEmptyTierStats(),
    },
    byRegime: {
      TOTAL_ODDS: createEmptyTierStats(),
      VALUE_PRECISION: createEmptyTierStats(),
      PRECISION_90: createEmptyTierStats(),
      LEGACY: createEmptyTierStats(),
    },
  };
}

interface ResolvedMatchOutcome {
  status: 'FINISHED' | 'POSTPONED' | 'CANCELLED';
  homeScore: number | null;
  awayScore: number | null;
}

class FeaturedTipsDatabase {
  private precisionColsEnsured = false;

  private ensurePrecisionColumns(): void {
    if (this.precisionColsEnsured || !isSqliteEnabled()) return;
    const cols: Array<[string, string]> = [
      ['effective_prob', 'REAL'],
      ['consensus_gap', 'REAL'],
      ['completeness_score', 'REAL'],
      ['market_tier', 'TEXT'],
      ['raw_model_prob', 'REAL'],
      ['calibrated_prob', 'REAL'],
      ['devigged_market_prob', 'REAL'],
      ['overround', 'REAL'],
      ['regime', 'TEXT'],
    ];
    for (const [col, def] of cols) {
      try {
        sqliteDb.exec(`ALTER TABLE featured_tip_legs ADD COLUMN ${col} ${def}`);
      } catch {
        // Column already exists
      }
    }
    try {
      sqliteDb.exec(`ALTER TABLE featured_accumulators ADD COLUMN regime TEXT`);
    } catch {
      // Column already exists
    }
    this.precisionColsEnsured = true;
  }

  private mapLegRow(row: any): FeaturedTipLegRecord {
    const tiers = safeParseJson<AccumulatorTier[]>(row.tiers_json, []);
    const rawTier = row.market_tier ? String(row.market_tier).toUpperCase() : undefined;
    const marketTier: FeaturedMarketTier | undefined =
      rawTier === 'A' || rawTier === 'B' ? rawTier : undefined;
    return {
      id: String(row.id),
      batchDate: String(row.batch_date),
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
      modelProb: Number(row.model_prob ?? 0),
      melbetOdds: Number(row.melbet_odds ?? 1),
      fairOdds: Number(row.fair_odds ?? 1),
      evEdge: Number(row.ev_edge ?? 0),
      kellyFraction: Number(row.kelly_fraction ?? 0),
      compositeScore: Number(row.composite_score ?? 0),
      convictionTier: row.conviction_tier || undefined,
      convictionScore:
        row.conviction_score !== null && row.conviction_score !== undefined
          ? Number(row.conviction_score)
          : undefined,
      leagueAccuracy:
        row.league_accuracy !== null && row.league_accuracy !== undefined
          ? Number(row.league_accuracy)
          : undefined,
      steamDelta:
        row.steam_delta !== null && row.steam_delta !== undefined
          ? Number(row.steam_delta)
          : undefined,
      effectiveProb:
        row.effective_prob !== null && row.effective_prob !== undefined
          ? Number(row.effective_prob)
          : undefined,
      consensusGap:
        row.consensus_gap !== null && row.consensus_gap !== undefined
          ? Number(row.consensus_gap)
          : undefined,
      completenessScore:
        row.completeness_score !== null && row.completeness_score !== undefined
          ? Number(row.completeness_score)
          : undefined,
      marketTier,
      rawModelProb:
        row.raw_model_prob !== null && row.raw_model_prob !== undefined
          ? Number(row.raw_model_prob)
          : undefined,
      calibratedProb:
        row.calibrated_prob !== null && row.calibrated_prob !== undefined
          ? Number(row.calibrated_prob)
          : undefined,
      deviggedMarketProb:
        row.devigged_market_prob !== null && row.devigged_market_prob !== undefined
          ? Number(row.devigged_market_prob)
          : undefined,
      overround:
        row.overround !== null && row.overround !== undefined
          ? Number(row.overround)
          : undefined,
      regime:
        row.regime === 'TOTAL_ODDS' ||
        row.regime === 'VALUE_PRECISION' ||
        row.regime === 'PRECISION_90' ||
        row.regime === 'LEGACY'
          ? (row.regime as AccumulatorRegime)
          : undefined,
      tiers: Array.isArray(tiers) ? tiers : [],
      status: (String(row.status || 'PENDING').toUpperCase() as FeaturedTipStatus) || 'PENDING',
      homeScore:
        row.home_score !== null && row.home_score !== undefined ? Number(row.home_score) : null,
      awayScore:
        row.away_score !== null && row.away_score !== undefined ? Number(row.away_score) : null,
      snapshotLocked: Boolean(row.snapshot_locked),
      createdAt: String(row.created_at),
      settledAt: row.settled_at ? String(row.settled_at) : null,
    };
  }

  private mapAccumulatorRow(row: any): FeaturedAccumulatorGroupDTO {
    const legs = safeParseJson<FeaturedAccumulatorLegItem[]>(row.legs_json, []);
    const tier = String(row.tier).toUpperCase() as AccumulatorTier;
    const rawRegime = row.regime ? String(row.regime).toUpperCase() : '';
    const regime: AccumulatorRegime =
      rawRegime === 'TOTAL_ODDS' ||
      rawRegime === 'VALUE_PRECISION' ||
      rawRegime === 'PRECISION_90' ||
      rawRegime === 'LEGACY'
        ? (rawRegime as AccumulatorRegime)
        : getTierRegime(tier);
    return {
      id: String(row.id),
      batchDate: String(row.batch_date),
      tier,
      regime,
      label: String(row.label),
      targetMinOdds: Number(row.target_min_odds ?? 1.05),
      targetMaxOdds:
        row.target_max_odds !== null && row.target_max_odds !== undefined
          ? Number(row.target_max_odds)
          : undefined,
      targetMinCombinedProb:
        regime === 'PRECISION_90'
          ? tier === 'SAFE_SINGLE'
            ? 0.92
            : tier === 'SAFE_TREBLE' || tier === 'SAFE_DOUBLE'
            ? 0.90
            : tier === 'FOLD_5'
            ? Number((Math.pow(0.90, 5) * 0.95).toFixed(6))
            : tier === 'FOLD_10'
            ? Number((Math.pow(0.90, 10) * 0.95).toFixed(6))
            : tier === 'FOLD_15'
            ? Number((Math.pow(0.90, 15) * 0.95).toFixed(6))
            : tier === 'FOLD_20'
            ? Number((Math.pow(0.90, 20) * 0.95).toFixed(6))
            : undefined
          : undefined,
      available: true,
      legCount: Number(row.leg_count ?? legs.length),
      totalOdds: Number(row.total_odds ?? 1),
      combinedProb: Number(row.combined_prob ?? 0),
      avgEvEdge: Number(row.avg_ev_edge ?? 0),
      recommendedStakeFraction: Number(row.recommended_stake_fraction ?? 0),
      legs: Array.isArray(legs) ? legs : [],
      status: (String(row.status || 'PENDING').toUpperCase() as FeaturedTipStatus) || 'PENDING',
      wonLegs: Number(row.won_legs ?? 0),
      lostLegs: Number(row.lost_legs ?? 0),
      voidLegs: Number(row.void_legs ?? 0),
      effectiveSettledOdds:
        row.effective_settled_odds !== null && row.effective_settled_odds !== undefined
          ? Number(row.effective_settled_odds)
          : undefined,
      settledReturnUnits:
        row.settled_return_units !== null && row.settled_return_units !== undefined
          ? Number(row.settled_return_units)
          : undefined,
      createdAt: row.created_at ? String(row.created_at) : undefined,
      settledAt: row.settled_at ? String(row.settled_at) : null,
    };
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

    // 1. predictions table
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

    // 2. flashscore_scraped_matches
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

    // 3. historical_matches
    try {
      const histRow = sqliteDb
        .prepare(
          `SELECT fthg, ftag FROM historical_matches
           WHERE (id IN (?, ?, ?, ?)
              OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?))
             AND fthg IS NOT NULL AND ftag IS NOT NULL
           LIMIT 1`
        )
        .get(fixtureId, cleanId, `fs_hist_${cleanId}`, `hist_${cleanId}`, homeTeam, awayTeam, normDate) as any;
      if (histRow && histRow.fthg !== null && histRow.ftag !== null) {
        return {
          status: 'FINISHED',
          homeScore: Number(histRow.fthg),
          awayScore: Number(histRow.ftag),
        };
      }
    } catch {}

    // 4. upcoming_fixtures (if reconciled to FINISHED/POSTPONED/CANCELLED)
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

  saveDailySnapshot(
    batchDate: string,
    legs: FeaturedTipLegRecord[],
    accumulators: FeaturedAccumulatorGroupDTO[]
  ): void {
    if (!isSqliteEnabled() || !batchDate) return;
    if (legs.length === 0 && accumulators.length === 0) return;

    this.ensurePrecisionColumns();
    const now = new Date().toISOString();
    let changed = false;

    try {
      const existingLegStmt = sqliteDb.prepare(
        `SELECT id, status, snapshot_locked, match_date, kick_off_time, timestamp
         FROM featured_tip_legs WHERE batch_date = ? AND fixture_id = ? LIMIT 1`
      );
      const insertLegStmt = sqliteDb.prepare(`
        INSERT INTO featured_tip_legs (
          id, batch_date, fixture_id, league, league_name, home_team, away_team,
          match_date, kick_off_time, timestamp, market_key, market_name,
          model_prob, melbet_odds, fair_odds, ev_edge, kelly_fraction,
          composite_score, conviction_tier, conviction_score, league_accuracy,
          steam_delta, tiers_json, effective_prob, consensus_gap, completeness_score, market_tier,
          raw_model_prob, calibrated_prob, devigged_market_prob, overround, regime,
          status, home_score, away_score,
          snapshot_locked, created_at, settled_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
      `);
      const updatePendingLegStmt = sqliteDb.prepare(`
        UPDATE featured_tip_legs
        SET league = ?, league_name = ?, kick_off_time = ?, timestamp = ?,
            market_key = ?, market_name = ?, model_prob = ?, melbet_odds = ?,
            fair_odds = ?, ev_edge = ?, kelly_fraction = ?, composite_score = ?,
            conviction_tier = ?, conviction_score = ?, league_accuracy = ?,
            steam_delta = ?, tiers_json = ?,
            effective_prob = ?, consensus_gap = ?, completeness_score = ?, market_tier = ?,
            raw_model_prob = ?, calibrated_prob = ?, devigged_market_prob = ?, overround = ?, regime = ?,
            updated_at = ?, deleted_at = NULL
        WHERE id = ?
      `);

      const existingAccaStmt = sqliteDb.prepare(
        `SELECT id, status, snapshot_locked, legs_json FROM featured_accumulators WHERE id = ? LIMIT 1`
      );
      const insertAccaStmt = sqliteDb.prepare(`
        INSERT INTO featured_accumulators (
          id, batch_date, tier, regime, label, target_min_odds, target_max_odds,
          leg_count, total_odds, combined_prob, avg_ev_edge, recommended_stake_fraction,
          legs_json, status, won_legs, lost_legs, void_legs,
          effective_settled_odds, settled_return_units, snapshot_locked, created_at, settled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const updatePendingAccaStmt = sqliteDb.prepare(`
        UPDATE featured_accumulators
        SET regime = ?, label = ?, target_min_odds = ?, target_max_odds = ?, leg_count = ?,
            total_odds = ?, combined_prob = ?, avg_ev_edge = ?,
            recommended_stake_fraction = ?, legs_json = ?, updated_at = ?, deleted_at = NULL
        WHERE id = ?
      `);
      const touchLegSyncStmt = sqliteDb.prepare(
        'UPDATE featured_tip_legs SET updated_at = ?, deleted_at = NULL WHERE id = ?'
      );
      const touchAccaSyncStmt = sqliteDb.prepare(
        'UPDATE featured_accumulators SET updated_at = ?, deleted_at = NULL WHERE id = ?'
      );
      const nowMs = Date.now();

      const tx = sqliteDb.transaction(() => {
        for (const leg of legs) {
          const started = isMatchStarted({
            matchDate: leg.matchDate,
            kickOffTime: leg.kickOffTime,
            timestamp: leg.timestamp,
          });
          if (started) continue;

          const existing = existingLegStmt.get(batchDate, leg.fixtureId) as any;
          const tiersJson = JSON.stringify(leg.tiers || []);
          if (!existing) {
            insertLegStmt.run(
              leg.id,
              batchDate,
              leg.fixtureId,
              leg.league,
              leg.leagueName,
              leg.homeTeam,
              leg.awayTeam,
              leg.matchDate,
              leg.kickOffTime,
              leg.timestamp ?? null,
              leg.marketKey,
              leg.marketName,
              leg.modelProb,
              leg.melbetOdds,
              leg.fairOdds,
              leg.evEdge,
              leg.kellyFraction,
              leg.compositeScore,
              leg.convictionTier ?? null,
              leg.convictionScore ?? null,
              leg.leagueAccuracy ?? null,
              leg.steamDelta ?? null,
              tiersJson,
              leg.effectiveProb ?? null,
              leg.consensusGap ?? null,
              leg.completenessScore ?? null,
              leg.marketTier ?? null,
              leg.rawModelProb ?? null,
              leg.calibratedProb ?? null,
              leg.deviggedMarketProb ?? null,
              leg.overround ?? null,
              leg.regime ?? null,
              'PENDING',
              null,
              null,
              0,
              now,
              null
            );
            touchLegSyncStmt.run(nowMs, leg.id);
            changed = true;
          } else {
            const existingStarted = isMatchStarted({
              matchDate: existing.match_date,
              kickOffTime: existing.kick_off_time,
              timestamp: existing.timestamp ?? undefined,
            });
            if (existing.status === 'PENDING' && !existing.snapshot_locked && !existingStarted) {
              updatePendingLegStmt.run(
                leg.league,
                leg.leagueName,
                leg.kickOffTime,
                leg.timestamp ?? null,
                leg.marketKey,
                leg.marketName,
                leg.modelProb,
                leg.melbetOdds,
                leg.fairOdds,
                leg.evEdge,
                leg.kellyFraction,
                leg.compositeScore,
                leg.convictionTier ?? null,
                leg.convictionScore ?? null,
                leg.leagueAccuracy ?? null,
                leg.steamDelta ?? null,
                tiersJson,
                leg.effectiveProb ?? null,
                leg.consensusGap ?? null,
                leg.completenessScore ?? null,
                leg.marketTier ?? null,
                leg.rawModelProb ?? null,
                leg.calibratedProb ?? null,
                leg.deviggedMarketProb ?? null,
                leg.overround ?? null,
                leg.regime ?? null,
                nowMs,
                existing.id
              );
              changed = true;
            }
          }
        }

        for (const acc of accumulators) {
          if (!acc.available || acc.legs.length === 0) continue;
          const accId = acc.id;
          const existing = existingAccaStmt.get(accId) as any;
          const legsJson = JSON.stringify(acc.legs);

          if (!existing) {
            insertAccaStmt.run(
              accId,
              batchDate,
              acc.tier,
              acc.regime ?? getTierRegime(acc.tier),
              acc.label,
              acc.targetMinOdds,
              acc.targetMaxOdds ?? null,
              acc.legCount,
              acc.totalOdds,
              acc.combinedProb,
              acc.avgEvEdge,
              acc.recommendedStakeFraction,
              legsJson,
              'PENDING',
              0,
              0,
              0,
              null,
              null,
              0,
              now,
              null
            );
            touchAccaSyncStmt.run(nowMs, accId);
            changed = true;
          } else if (existing.status === 'PENDING' && !existing.snapshot_locked) {
            const prevLegs = safeParseJson<FeaturedAccumulatorLegItem[]>(existing.legs_json, []);
            const anyStarted = prevLegs.some((l) =>
              l.status !== 'PENDING' ||
              isMatchStarted({
                matchDate: l.matchDate,
                kickOffTime: l.kickOffTime,
                timestamp: l.timestamp,
              })
            );
            if (!anyStarted) {
              updatePendingAccaStmt.run(
                acc.regime ?? getTierRegime(acc.tier),
                acc.label,
                acc.targetMinOdds,
                acc.targetMaxOdds ?? null,
                acc.legCount,
                acc.totalOdds,
                acc.combinedProb,
                acc.avgEvEdge,
                acc.recommendedStakeFraction,
                legsJson,
                nowMs,
                accId
              );
              changed = true;
            }
          }
        }
      });

      tx();
      if (changed) {
        notifyDbMutation();
      }
    } catch (err: any) {
      console.warn('[FeaturedTipsDB] Error saving daily featured snapshot:', err?.message);
    }
  }

  reconcileFeaturedTipsOutcomes(): { updatedLegs: number; updatedSlips: number } {
    if (!isSqliteEnabled()) return { updatedLegs: 0, updatedSlips: 0 };
    let updatedLegs = 0;
    let updatedSlips = 0;
    const now = new Date().toISOString();
    const nowMs = Date.now();

    try {
      const pendingLegs = sqliteDb
        .prepare("SELECT * FROM featured_tip_legs WHERE status = 'PENDING'")
        .all() as any[];

      const updateLegResultStmt = sqliteDb.prepare(`
        UPDATE featured_tip_legs
        SET status = ?, home_score = ?, away_score = ?, snapshot_locked = 1, settled_at = ?, updated_at = ?
        WHERE id = ?
      `);
      const lockLegStmt = sqliteDb.prepare(
        `UPDATE featured_tip_legs SET snapshot_locked = 1, updated_at = ? WHERE id = ? AND snapshot_locked = 0`
      );

      for (const row of pendingLegs) {
        const outcome = this.lookupMatchOutcome(
          String(row.fixture_id),
          String(row.home_team),
          String(row.away_team),
          String(row.match_date)
        );
        if (outcome) {
          if (outcome.status === 'FINISHED' && outcome.homeScore !== null && outcome.awayScore !== null) {
            const graded = evaluateMarketOutcome(
              String(row.market_key),
              outcome.homeScore,
              outcome.awayScore
            );
            updateLegResultStmt.run(graded, outcome.homeScore, outcome.awayScore, now, nowMs, row.id);
            updatedLegs++;
          } else {
            updateLegResultStmt.run('VOID', null, null, now, nowMs, row.id);
            updatedLegs++;
          }
        } else if (
          isMatchStarted({
            matchDate: String(row.match_date),
            kickOffTime: String(row.kick_off_time || ''),
            timestamp: row.timestamp !== null && row.timestamp !== undefined ? Number(row.timestamp) : undefined,
          })
        ) {
          lockLegStmt.run(nowMs, row.id);
        }
      }

      // Build quick map of latest graded legs
      const allLegs = sqliteDb.prepare('SELECT * FROM featured_tip_legs').all() as any[];
      const legById = new Map<string, FeaturedTipLegRecord>();
      const legByBatchFixture = new Map<string, FeaturedTipLegRecord>();
      for (const r of allLegs) {
        const mapped = this.mapLegRow(r);
        legById.set(mapped.id, mapped);
        legByBatchFixture.set(`${mapped.batchDate}::${cleanFixtureId(mapped.fixtureId)}`, mapped);
      }

      const pendingSlips = sqliteDb
        .prepare("SELECT * FROM featured_accumulators WHERE status = 'PENDING'")
        .all() as any[];
      const updateSlipStmt = sqliteDb.prepare(`
        UPDATE featured_accumulators
        SET legs_json = ?, status = ?, won_legs = ?, lost_legs = ?, void_legs = ?,
            effective_settled_odds = ?, settled_return_units = ?, snapshot_locked = ?, settled_at = ?, updated_at = ?
        WHERE id = ?
      `);

      for (const slipRow of pendingSlips) {
        const rawLegs = safeParseJson<FeaturedAccumulatorLegItem[]>(slipRow.legs_json, []);
        if (rawLegs.length === 0) continue;

        let wonLegs = 0;
        let lostLegs = 0;
        let voidLegs = 0;
        let anyChanged = false;
        let anyStarted = Boolean(slipRow.snapshot_locked);
        let settledProduct = 1.0;

        const refreshedLegs = rawLegs.map((item) => {
          const latestLeg =
            legById.get(item.legId) ||
            legByBatchFixture.get(`${slipRow.batch_date}::${cleanFixtureId(item.fixtureId)}`);

          let nextItem = item;
          if (latestLeg && (latestLeg.status !== item.status || latestLeg.homeScore !== item.homeScore)) {
            if (latestLeg.marketKey === item.marketKey || latestLeg.status === 'VOID') {
              anyChanged = true;
              nextItem = {
                ...item,
                status: latestLeg.status,
                homeScore: latestLeg.homeScore,
                awayScore: latestLeg.awayScore,
              };
            } else if (
              latestLeg.homeScore !== null &&
              latestLeg.homeScore !== undefined &&
              latestLeg.awayScore !== null &&
              latestLeg.awayScore !== undefined
            ) {
              anyChanged = true;
              nextItem = {
                ...item,
                status: evaluateMarketOutcome(
                  String(item.marketKey),
                  latestLeg.homeScore,
                  latestLeg.awayScore
                ),
                homeScore: latestLeg.homeScore,
                awayScore: latestLeg.awayScore,
              };
            }
          } else if (item.status === 'PENDING') {
            const directOutcome = this.lookupMatchOutcome(
              item.fixtureId,
              item.homeTeam,
              item.awayTeam,
              item.matchDate
            );
            if (directOutcome) {
              anyChanged = true;
              if (
                directOutcome.status === 'FINISHED' &&
                directOutcome.homeScore !== null &&
                directOutcome.awayScore !== null
              ) {
                nextItem = {
                  ...item,
                  status: evaluateMarketOutcome(
                    String(item.marketKey),
                    directOutcome.homeScore,
                    directOutcome.awayScore
                  ),
                  homeScore: directOutcome.homeScore,
                  awayScore: directOutcome.awayScore,
                };
              } else {
                nextItem = { ...item, status: 'VOID', homeScore: null, awayScore: null };
              }
            }
          }

          if (
            nextItem.status !== 'PENDING' ||
            isMatchStarted({
              matchDate: nextItem.matchDate,
              kickOffTime: nextItem.kickOffTime,
              timestamp: nextItem.timestamp,
            })
          ) {
            anyStarted = true;
          }

          if (nextItem.status === 'WON') {
            wonLegs++;
            settledProduct *= nextItem.melbetOdds;
          } else if (nextItem.status === 'LOST') {
            lostLegs++;
          } else if (nextItem.status === 'VOID') {
            voidLegs++;
          }
          return nextItem;
        });

        let nextStatus: FeaturedTipStatus = 'PENDING';
        let effectiveSettledOdds: number | null = null;
        let settledReturnUnits: number | null = null;
        let settledAt: string | null = null;

        if (lostLegs > 0) {
          nextStatus = 'LOST';
          effectiveSettledOdds = 0;
          settledReturnUnits = -1;
          settledAt = now;
        } else if (wonLegs + voidLegs === refreshedLegs.length) {
          if (wonLegs === 0) {
            nextStatus = 'VOID';
            effectiveSettledOdds = 1.0;
            settledReturnUnits = 0;
            settledAt = now;
          } else {
            nextStatus = 'WON';
            effectiveSettledOdds = Number(settledProduct.toFixed(2));
            settledReturnUnits = Number((effectiveSettledOdds - 1).toFixed(4));
            settledAt = now;
          }
        }

        if (
          anyChanged ||
          nextStatus !== slipRow.status ||
          wonLegs !== Number(slipRow.won_legs) ||
          lostLegs !== Number(slipRow.lost_legs) ||
          voidLegs !== Number(slipRow.void_legs) ||
          (anyStarted && !slipRow.snapshot_locked)
        ) {
          updateSlipStmt.run(
            JSON.stringify(refreshedLegs),
            nextStatus,
            wonLegs,
            lostLegs,
            voidLegs,
            effectiveSettledOdds,
            settledReturnUnits,
            anyStarted ? 1 : 0,
            settledAt,
            nowMs,
            slipRow.id
          );
          updatedSlips++;
        }
      }

      if (updatedLegs > 0 || updatedSlips > 0) {
        notifyDbMutation();
      }
    } catch (err: any) {
      console.warn('[FeaturedTipsDB] Error reconciling featured tips outcomes:', err?.message);
    }

    return { updatedLegs, updatedSlips };
  }

  getEvaluationReport(): FeaturedTipsEvaluationResponse {
    const emptySummary = createEmptyFeaturedEvaluationSummary();
    if (!isSqliteEnabled()) {
      return {
        success: true,
        summary: emptySummary,
        accumulators: [],
        legs: [],
      };
    }

    this.ensurePrecisionColumns();
    this.reconcileFeaturedTipsOutcomes();

    try {
      const legRows = sqliteDb
        .prepare(
          `SELECT * FROM featured_tip_legs
           ORDER BY batch_date DESC, COALESCE(timestamp, 0) DESC, composite_score DESC`
        )
        .all() as any[];

      const accaRows = sqliteDb
        .prepare(
          `SELECT * FROM featured_accumulators
           ORDER BY batch_date DESC,
             CASE tier
               WHEN 'SAFE_TREBLE' THEN 1
               WHEN 'FOLD_5' THEN 2
               WHEN 'FOLD_10' THEN 3
               WHEN 'FOLD_15' THEN 4
               WHEN 'FOLD_20' THEN 5
               WHEN 'SAFE_SINGLE' THEN 6
               WHEN 'SAFE_DOUBLE' THEN 7
               WHEN 'LOW' THEN 8
               WHEN 'MEDIUM' THEN 9
               WHEN 'MEGA' THEN 10
               WHEN 'MEGA_50_200' THEN 11
               WHEN 'MEGA_200_400' THEN 12
               WHEN 'MEGA_400_800' THEN 13
               WHEN 'MEGA_800_2000' THEN 14
               ELSE 15
             END ASC`
        )
        .all() as any[];

      const legs = legRows.map((r) => this.mapLegRow(r));
      const accumulators = accaRows.map((r) => this.mapAccumulatorRow(r));

      const summary = createEmptyFeaturedEvaluationSummary();
      summary.totalLegs = legs.length;

      let probSum = 0;
      let oddsSum = 0;
      let legProfitUnits = 0;

      for (const leg of legs) {
        probSum += leg.modelProb;
        oddsSum += leg.melbetOdds;
        if (leg.status === 'WON') {
          summary.wonLegs++;
          legProfitUnits += leg.melbetOdds - 1;
        } else if (leg.status === 'LOST') {
          summary.lostLegs++;
          legProfitUnits -= 1;
        } else if (leg.status === 'VOID') {
          summary.voidLegs++;
        } else {
          summary.pendingLegs++;
        }
      }

      summary.settledLegs = summary.wonLegs + summary.lostLegs;
      summary.legHitRate =
        summary.settledLegs > 0
          ? Number(((summary.wonLegs / summary.settledLegs) * 100).toFixed(1))
          : 0;
      summary.avgLegModelProb =
        legs.length > 0 ? Number(((probSum / legs.length) * 100).toFixed(1)) : 0;
      summary.avgLegOdds = legs.length > 0 ? Number((oddsSum / legs.length).toFixed(2)) : 0;
      summary.legFlatRoiPct =
        summary.settledLegs > 0
          ? Number(((legProfitUnits / summary.settledLegs) * 100).toFixed(1))
          : 0;

      summary.totalSlips = accumulators.length;
      let totalSlipProfitUnits = 0;
      const tierProfitUnits: Record<AccumulatorTier, number> = {
        ODDS_4_8: 0,
        ODDS_8_20: 0,
        ODDS_20_50: 0,
        ODDS_50_100: 0,
        ODDS_100_300: 0,
        ODDS_300_600: 0,
        ODDS_600_1200: 0,
        ODDS_1200_PLUS: 0,
        SAFE_TREBLE: 0,
        FOLD_5: 0,
        FOLD_10: 0,
        FOLD_15: 0,
        FOLD_20: 0,
        SAFE_SINGLE: 0,
        SAFE_DOUBLE: 0,
        LOW: 0,
        MEDIUM: 0,
        MEGA: 0,
        MEGA_50_200: 0,
        MEGA_200_400: 0,
        MEGA_400_800: 0,
        MEGA_800_2000: 0,
      };
      const tierOddsSum: Record<AccumulatorTier, number> = {
        ODDS_4_8: 0,
        ODDS_8_20: 0,
        ODDS_20_50: 0,
        ODDS_50_100: 0,
        ODDS_100_300: 0,
        ODDS_300_600: 0,
        ODDS_600_1200: 0,
        ODDS_1200_PLUS: 0,
        SAFE_TREBLE: 0,
        FOLD_5: 0,
        FOLD_10: 0,
        FOLD_15: 0,
        FOLD_20: 0,
        SAFE_SINGLE: 0,
        SAFE_DOUBLE: 0,
        LOW: 0,
        MEDIUM: 0,
        MEGA: 0,
        MEGA_50_200: 0,
        MEGA_200_400: 0,
        MEGA_400_800: 0,
        MEGA_800_2000: 0,
      };
      const regimeProfitUnits: Record<AccumulatorRegime, number> = {
        TOTAL_ODDS: 0,
        VALUE_PRECISION: 0,
        PRECISION_90: 0,
        LEGACY: 0,
      };
      const regimeOddsSum: Record<AccumulatorRegime, number> = {
        TOTAL_ODDS: 0,
        VALUE_PRECISION: 0,
        PRECISION_90: 0,
        LEGACY: 0,
      };

      for (const acc of accumulators) {
        const tierBucket = summary.byTier[acc.tier];
        const regime: AccumulatorRegime = acc.regime ?? getTierRegime(acc.tier);
        const regimeBucket = summary.byRegime![regime];
        if (!tierBucket) continue;
        tierBucket.total++;
        tierOddsSum[acc.tier] += acc.totalOdds;
        regimeBucket.total++;
        regimeOddsSum[regime] += acc.totalOdds;

        if (acc.status === 'WON') {
          summary.wonSlips++;
          tierBucket.won++;
          regimeBucket.won++;
          const net =
            acc.settledReturnUnits !== undefined
              ? acc.settledReturnUnits
              : (acc.effectiveSettledOdds ?? acc.totalOdds) - 1;
          totalSlipProfitUnits += net;
          tierProfitUnits[acc.tier] += net;
          regimeProfitUnits[regime] += net;
        } else if (acc.status === 'LOST') {
          summary.lostSlips++;
          tierBucket.lost++;
          regimeBucket.lost++;
          totalSlipProfitUnits -= 1;
          tierProfitUnits[acc.tier] -= 1;
          regimeProfitUnits[regime] -= 1;
        } else if (acc.status === 'VOID') {
          summary.voidSlips++;
          tierBucket.voidCount++;
          regimeBucket.voidCount++;
        } else {
          summary.pendingSlips++;
          tierBucket.pending++;
          regimeBucket.pending++;
        }
      }

      summary.settledSlips = summary.wonSlips + summary.lostSlips;
      summary.slipWinRate =
        summary.settledSlips > 0
          ? Number(((summary.wonSlips / summary.settledSlips) * 100).toFixed(1))
          : 0;
      summary.slipFlatRoiPct =
        summary.settledSlips > 0
          ? Number(((totalSlipProfitUnits / summary.settledSlips) * 100).toFixed(1))
          : 0;

      for (const tier of ALL_ACCUMULATOR_TIERS) {
        const bucket = summary.byTier[tier];
        bucket.settled = bucket.won + bucket.lost;
        bucket.winRate =
          bucket.settled > 0 ? Number(((bucket.won / bucket.settled) * 100).toFixed(1)) : 0;
        bucket.flatRoiPct =
          bucket.settled > 0
            ? Number(((tierProfitUnits[tier] / bucket.settled) * 100).toFixed(1))
            : 0;
        bucket.avgTotalOdds =
          bucket.total > 0 ? Number((tierOddsSum[tier] / bucket.total).toFixed(2)) : 0;
      }

      for (const regime of ['TOTAL_ODDS', 'VALUE_PRECISION', 'PRECISION_90', 'LEGACY'] as AccumulatorRegime[]) {
        const bucket = summary.byRegime![regime];
        bucket.settled = bucket.won + bucket.lost;
        bucket.winRate =
          bucket.settled > 0 ? Number(((bucket.won / bucket.settled) * 100).toFixed(1)) : 0;
        bucket.flatRoiPct =
          bucket.settled > 0
            ? Number(((regimeProfitUnits[regime] / bucket.settled) * 100).toFixed(1))
            : 0;
        bucket.avgTotalOdds =
          bucket.total > 0 ? Number((regimeOddsSum[regime] / bucket.total).toFixed(2)) : 0;
      }

      return {
        success: true,
        summary,
        accumulators,
        legs,
      };
    } catch (err: any) {
      console.error('[FeaturedTipsDB] Error reading featured evaluation report:', err?.message);
      return {
        success: false,
        summary: emptySummary,
        accumulators: [],
        legs: [],
      };
    }
  }
}

export const featuredTipsDb = new FeaturedTipsDatabase();
