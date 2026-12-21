import { evaluateMarketOutcome } from './marketEvaluator.js';
import {
  classifyFeaturedMarketTier,
  PRECISION_MIN_COMPLETENESS_SCORE,
} from './featuredAccumulatorBuilder.js';
import { isSqliteEnabled, sqliteDb } from './sqliteClient.js';

export interface MarketCalibrationBucket {
  marketKey: string;
  count: number;
  wins: number;
  sumPredicted: number;
  avgPredicted: number;
  actualWinRate: number;
  rawBias: number;
  shrunkBias: number;
}

export interface MarketCalibrationSnapshot {
  computedAt: number;
  totalFinishedMatches: number;
  buckets: Map<string, MarketCalibrationBucket>;
}

const CALIBRATION_PRIOR_STRENGTH = 25;
const CALIBRATION_MIN_PROB_FOR_FIT = 0.80;
const CALIBRATION_MAX_NEGATIVE_BIAS = -0.12;
const CALIBRATION_MAX_POSITIVE_BIAS = 0.02;
const CALIBRATION_CACHE_TTL_MS = 10 * 60 * 1000;

let cachedCalibration: MarketCalibrationSnapshot | null = null;

/**
 * Pure helper to build shrinkage-calibrated bias estimates per Tier A/B market from settled rows.
 * Shared by live server evaluation and walk-forward backtests.
 */
export function buildMarketCalibrationFromRows(
  rows: Array<{
    homeScore: number;
    awayScore: number;
    markets: Array<{ key: string; probability: number }>;
  }>,
  options?: {
    priorStrength?: number;
    minProb?: number;
    maxNegativeBias?: number;
    maxPositiveBias?: number;
  }
): MarketCalibrationSnapshot {
  const prior = options?.priorStrength ?? CALIBRATION_PRIOR_STRENGTH;
  const minProb = options?.minProb ?? CALIBRATION_MIN_PROB_FOR_FIT;
  const maxNeg = options?.maxNegativeBias ?? CALIBRATION_MAX_NEGATIVE_BIAS;
  const maxPos = options?.maxPositiveBias ?? CALIBRATION_MAX_POSITIVE_BIAS;

  const accum = new Map<string, { count: number; wins: number; sumPred: number }>();

  for (const row of rows) {
    if (!Number.isFinite(row.homeScore) || !Number.isFinite(row.awayScore)) continue;
    for (const m of row.markets) {
      const key = String(m.key || '').trim().toUpperCase();
      if (!classifyFeaturedMarketTier(key)) continue;
      const prob = Number(m.probability ?? 0);
      if (!Number.isFinite(prob) || prob < minProb || prob > 0.999) continue;

      const outcome = evaluateMarketOutcome(key, row.homeScore, row.awayScore);
      if (outcome !== 'WON' && outcome !== 'LOST') continue;

      const bucket = accum.get(key) || { count: 0, wins: 0, sumPred: 0 };
      bucket.count += 1;
      if (outcome === 'WON') bucket.wins += 1;
      bucket.sumPred += prob;
      accum.set(key, bucket);
    }
  }

  const buckets = new Map<string, MarketCalibrationBucket>();
  for (const [marketKey, stats] of accum.entries()) {
    const avgPredicted = stats.sumPred / stats.count;
    const actualWinRate = stats.wins / stats.count;
    const rawBias = actualWinRate - avgPredicted;
    const shrunk = (stats.count / (stats.count + prior)) * rawBias;
    const shrunkBias = Math.max(maxNeg, Math.min(maxPos, shrunk));
    buckets.set(marketKey, {
      marketKey,
      count: stats.count,
      wins: stats.wins,
      sumPredicted: Number(stats.sumPred.toFixed(4)),
      avgPredicted: Number(avgPredicted.toFixed(4)),
      actualWinRate: Number(actualWinRate.toFixed(4)),
      rawBias: Number(rawBias.toFixed(4)),
      shrunkBias: Number(shrunkBias.toFixed(4)),
    });
  }

  return {
    computedAt: Date.now(),
    totalFinishedMatches: rows.length,
    buckets,
  };
}

/**
 * Loads empirical per-market calibration snapshot from settled predictions in SQLite.
 * Cached for 10 minutes unless forced.
 */
export function getEmpiricalMarketCalibration(forceRefresh = false): MarketCalibrationSnapshot {
  if (!forceRefresh && cachedCalibration && Date.now() - cachedCalibration.computedAt < CALIBRATION_CACHE_TTL_MS) {
    return cachedCalibration;
  }

  if (!isSqliteEnabled()) {
    return { computedAt: Date.now(), totalFinishedMatches: 0, buckets: new Map() };
  }

  try {
    const rawRows = sqliteDb
      .prepare(
        `SELECT home_score, away_score, full_fixture_json
         FROM predictions
         WHERE UPPER(status) = 'FINISHED'
           AND home_score IS NOT NULL
           AND away_score IS NOT NULL
           AND full_fixture_json IS NOT NULL
         ORDER BY match_date DESC
         LIMIT 2500`
      )
      .all() as Array<{ home_score: number; away_score: number; full_fixture_json: string }>;

    const parsed: Array<{
      homeScore: number;
      awayScore: number;
      markets: Array<{ key: string; probability: number }>;
    }> = [];

    for (const r of rawRows) {
      const hs = Number(r.home_score);
      const as = Number(r.away_score);
      if (!Number.isFinite(hs) || !Number.isFinite(as)) continue;
      try {
        const fx = JSON.parse(r.full_fixture_json);
        const mkts = Array.isArray(fx?.markets)
          ? fx.markets
          : Array.isArray(fx?.prediction?.markets)
          ? fx.prediction.markets
          : [];
        if (mkts.length > 0) {
          parsed.push({
            homeScore: hs,
            awayScore: as,
            markets: mkts.map((m: any) => ({
              key: String(m?.key || ''),
              probability: Number(m?.probability ?? 0),
            })),
          });
        }
      } catch {
        // Skip malformed rows safely
      }
    }

    cachedCalibration = buildMarketCalibrationFromRows(parsed);
    return cachedCalibration;
  } catch (err: any) {
    console.warn('[FeaturedCalibration] Failed loading market calibration:', err?.message);
    return { computedAt: Date.now(), totalFinishedMatches: 0, buckets: new Map() };
  }
}

export function clearEmpiricalMarketCalibrationCache(): void {
  cachedCalibration = null;
}

/**
 * Applies asymmetric shrinkage calibration to a raw model probability for a specific market key.
 */
export function applyMarketCalibration(
  rawModelProb: number,
  marketKey: string,
  snapshot: MarketCalibrationSnapshot
): number {
  const base = Math.max(0.01, Math.min(0.995, Number(rawModelProb) || 0));
  const key = String(marketKey || '').trim().toUpperCase();
  const bucket = snapshot.buckets.get(key);
  if (!bucket || bucket.count < 10) {
    return Number(base.toFixed(4));
  }
  return Number(Math.max(0.01, Math.min(0.995, base + bucket.shrunkBias)).toFixed(4));
}

export interface FeaturedLeagueEligibilityInput {
  isVolatile?: boolean;
  isSimulation?: boolean;
  isMostLosing?: boolean;
  perfSettled?: number;
  perfWinRate?: number;
  perfIsTopWinning?: boolean;
  accSettled?: number;
  accRate?: number;
}

/**
 * Strict proven-league gate for 90%+ Featured Accumulators.
 * Unproven leagues (fewer than 10 settled matches) and underperforming leagues (<55%) are strictly rejected.
 */
export function evaluateFeaturedLeagueEligibility(input: FeaturedLeagueEligibilityInput): boolean {
  if (input.isVolatile || input.isSimulation || input.isMostLosing) {
    return false;
  }

  const perfSettled = Number(input.perfSettled ?? 0);
  const perfWinRate = Number(input.perfWinRate ?? 0);
  const accSettled = Number(input.accSettled ?? 0);
  const accRate = Number(input.accRate ?? 0);

  if (perfSettled >= 5 && perfWinRate < 55) return false;
  if (accSettled >= 5 && accRate < 55) return false;

  const provenByPerf = perfSettled >= 10 && perfWinRate >= 65;
  const provenByAcc = accSettled >= 10 && accRate >= 72;

  return Boolean(provenByPerf || provenByAcc);
}

/**
 * Strict data-quality gate for 90%+ Featured Accumulators.
 */
export function passesFeaturedDataQualityGate(params: {
  hasPrediction: boolean;
  marketsCount: number;
  convictionTier?: string;
  volatilityCoefficient?: number;
  completenessScore?: number;
}): boolean {
  if (!params.hasPrediction || params.marketsCount <= 0) return false;
  if (params.convictionTier === 'SKIP') return false;
  const vL = params.volatilityCoefficient ?? 1.0;
  if (Number.isFinite(vL) && vL > 1.15) return false;
  if (params.completenessScore !== undefined) {
    if (!Number.isFinite(params.completenessScore) || params.completenessScore < PRECISION_MIN_COMPLETENESS_SCORE) {
      return false;
    }
  }
  return true;
}
