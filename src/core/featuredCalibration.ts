import { evaluateMarketOutcome } from './marketEvaluator.js';
import {
  classifyFeaturedMarketTier,
  PRECISION_MIN_COMPLETENESS_SCORE,
} from './featuredAccumulatorBuilder.js';
import { isSqliteEnabled, sqliteDb } from './sqliteClient.js';

export type ProbabilityBandKey = '50_69' | '70_79' | '80_84' | '85_89' | '90_PLUS';

export interface MarketCalibrationBucket {
  marketKey: string;
  count: number;
  wins: number;
  sumPredicted: number;
  avgPredicted: number;
  actualWinRate: number;
  rawBias: number;
  shrunkBias: number;
  brierScore?: number;
  logLoss?: number;
}

export interface MarketCalibrationSnapshot {
  computedAt: number;
  totalFinishedMatches: number;
  buckets: Map<string, MarketCalibrationBucket>;
  bandBuckets: Map<ProbabilityBandKey, MarketCalibrationBucket>;
  overallBrierScore?: number;
  overallLogLoss?: number;
}

const CALIBRATION_PRIOR_STRENGTH = 15;
const BAND_PRIOR_STRENGTH = 25;
// Cover 0.50-0.99 so the overconfident 70-84% bands are calibrated instead of blind-spotted at >=0.80
const CALIBRATION_MIN_PROB_FOR_FIT = 0.50;
const CALIBRATION_MAX_NEGATIVE_BIAS = -0.18;
const CALIBRATION_MAX_POSITIVE_BIAS = 0.02;
const CALIBRATION_CACHE_TTL_MS = 10 * 60 * 1000;

let cachedCalibration: MarketCalibrationSnapshot | null = null;

export function getProbabilityBandKey(prob: number): ProbabilityBandKey {
  if (prob >= 0.90) return '90_PLUS';
  if (prob >= 0.85) return '85_89';
  if (prob >= 0.80) return '80_84';
  if (prob >= 0.70) return '70_79';
  return '50_69';
}

/**
 * Pure helper to build hierarchical Bayesian shrinkage calibration across BOTH global
 * probability bands (50-69%, 70-79%, 80-84%, 85-89%, 90%+) and individual Tier A/B markets.
 * Also records Brier Score & Log-Loss so calibration quality is auditable.
 */
export function buildMarketCalibrationFromRows(
  rows: Array<{
    homeScore: number;
    awayScore: number;
    markets: Array<{ key: string; probability: number }>;
  }>,
  options?: {
    priorStrength?: number;
    bandPriorStrength?: number;
    minProb?: number;
    maxNegativeBias?: number;
    maxPositiveBias?: number;
  }
): MarketCalibrationSnapshot {
  const prior = options?.priorStrength ?? CALIBRATION_PRIOR_STRENGTH;
  const bandPrior = options?.bandPriorStrength ?? BAND_PRIOR_STRENGTH;
  const minProb = options?.minProb ?? CALIBRATION_MIN_PROB_FOR_FIT;
  const maxNeg = options?.maxNegativeBias ?? CALIBRATION_MAX_NEGATIVE_BIAS;
  const maxPos = options?.maxPositiveBias ?? CALIBRATION_MAX_POSITIVE_BIAS;

  type Acc = { count: number; wins: number; sumPred: number; sumBrier: number; sumLogLoss: number };
  const marketAccum = new Map<string, Acc>();
  const bandAccum = new Map<ProbabilityBandKey, Acc>();
  let totalCount = 0;
  let totalBrier = 0;
  let totalLogLoss = 0;

  const pushAcc = (acc: Acc, prob: number, won: boolean) => {
    const y = won ? 1 : 0;
    const pClip = Math.max(1e-4, Math.min(1 - 1e-4, prob));
    acc.count += 1;
    acc.wins += y;
    acc.sumPred += prob;
    acc.sumBrier += (prob - y) * (prob - y);
    acc.sumLogLoss += -(y * Math.log(pClip) + (1 - y) * Math.log(1 - pClip));
  };

  for (const row of rows) {
    if (!Number.isFinite(row.homeScore) || !Number.isFinite(row.awayScore)) continue;
    for (const m of row.markets) {
      const key = String(m.key || '').trim().toUpperCase();
      if (!classifyFeaturedMarketTier(key)) continue;
      const prob = Number(m.probability ?? 0);
      if (!Number.isFinite(prob) || prob < minProb || prob > 0.999) continue;

      const outcome = evaluateMarketOutcome(key, row.homeScore, row.awayScore);
      if (outcome !== 'WON' && outcome !== 'LOST') continue;
      const won = outcome === 'WON';

      const mAcc = marketAccum.get(key) || { count: 0, wins: 0, sumPred: 0, sumBrier: 0, sumLogLoss: 0 };
      pushAcc(mAcc, prob, won);
      marketAccum.set(key, mAcc);

      // Keep UNDER_35 in its own heavily shrunk market bucket, but exclude it from the
      // shared global band prior so it doesn't poison well-calibrated markets like OVER_15 / DC_X2.
      if (key !== 'UNDER_35') {
        const band = getProbabilityBandKey(prob);
        const bAcc = bandAccum.get(band) || { count: 0, wins: 0, sumPred: 0, sumBrier: 0, sumLogLoss: 0 };
        pushAcc(bAcc, prob, won);
        bandAccum.set(band, bAcc);

        const y = won ? 1 : 0;
        const pClip = Math.max(1e-4, Math.min(1 - 1e-4, prob));
        totalCount += 1;
        totalBrier += (prob - y) * (prob - y);
        totalLogLoss += -(y * Math.log(pClip) + (1 - y) * Math.log(1 - pClip));
      }
    }
  }

  const finalizeBucket = (label: string, stats: Acc, shrinkPrior: number): MarketCalibrationBucket => {
    const avgPredicted = stats.sumPred / stats.count;
    const actualWinRate = stats.wins / stats.count;
    const rawBias = actualWinRate - avgPredicted;
    const shrunk = (stats.count / (stats.count + shrinkPrior)) * rawBias;
    const shrunkBias = Math.max(maxNeg, Math.min(maxPos, shrunk));
    return {
      marketKey: label,
      count: stats.count,
      wins: stats.wins,
      sumPredicted: Number(stats.sumPred.toFixed(4)),
      avgPredicted: Number(avgPredicted.toFixed(4)),
      actualWinRate: Number(actualWinRate.toFixed(4)),
      rawBias: Number(rawBias.toFixed(4)),
      shrunkBias: Number(shrunkBias.toFixed(4)),
      brierScore: Number((stats.sumBrier / stats.count).toFixed(4)),
      logLoss: Number((stats.sumLogLoss / stats.count).toFixed(4)),
    };
  };

  const buckets = new Map<string, MarketCalibrationBucket>();
  for (const [marketKey, stats] of marketAccum.entries()) {
    buckets.set(marketKey, finalizeBucket(marketKey, stats, prior));
  }

  const bandBuckets = new Map<ProbabilityBandKey, MarketCalibrationBucket>();
  for (const [bandKey, stats] of bandAccum.entries()) {
    bandBuckets.set(bandKey, finalizeBucket(bandKey, stats, bandPrior));
  }

  return {
    computedAt: Date.now(),
    totalFinishedMatches: rows.length,
    buckets,
    bandBuckets,
    overallBrierScore: totalCount > 0 ? Number((totalBrier / totalCount).toFixed(4)) : undefined,
    overallLogLoss: totalCount > 0 ? Number((totalLogLoss / totalCount).toFixed(4)) : undefined,
  };
}

/**
 * Loads empirical hierarchical calibration snapshot from settled predictions in SQLite.
 * Cached for 10 minutes unless forced.
 */
export function getEmpiricalMarketCalibration(forceRefresh = false): MarketCalibrationSnapshot {
  if (!forceRefresh && cachedCalibration && Date.now() - cachedCalibration.computedAt < CALIBRATION_CACHE_TTL_MS) {
    return cachedCalibration;
  }

  if (!isSqliteEnabled()) {
    return { computedAt: Date.now(), totalFinishedMatches: 0, buckets: new Map(), bandBuckets: new Map() };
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
    return { computedAt: Date.now(), totalFinishedMatches: 0, buckets: new Map(), bandBuckets: new Map() };
  }
}

export function clearEmpiricalMarketCalibrationCache(): void {
  cachedCalibration = null;
}

/**
 * Applies hierarchical Bayesian shrinkage calibration:
 * - Global probability-band bias acts as a prior (correcting systemic overconfidence even at moderate n)
 * - Market-specific bias blends in smoothly as market sample count grows
 * - Asymmetric bounds cap upward credit tightly (+2 pp) while allowing real downward shrinkage (-18 pp)
 */
export function applyMarketCalibration(
  rawModelProb: number,
  marketKey: string,
  snapshot: MarketCalibrationSnapshot
): number {
  const base = Math.max(0.01, Math.min(0.995, Number(rawModelProb) || 0));
  const key = String(marketKey || '').trim().toUpperCase();
  const bandKey = getProbabilityBandKey(base);
  const bandBucket = snapshot.bandBuckets?.get(bandKey);
  const marketBucket = snapshot.buckets.get(key);

  const bandPriorBias = bandBucket && bandBucket.count >= 8 ? bandBucket.shrunkBias : 0;

  let combinedBias = bandPriorBias;
  if (marketBucket && marketBucket.count >= 6) {
    const mktWeight = marketBucket.count / (marketBucket.count + CALIBRATION_PRIOR_STRENGTH);
    combinedBias = (1 - mktWeight) * bandPriorBias + mktWeight * marketBucket.shrunkBias;
  }

  // Extra conservative shrinkage for historically high-variance Under/Away markets when sample is still thin
  if ((key === 'UNDER_35' || key === 'AWAY_WIN') && (!marketBucket || marketBucket.count < 15)) {
    combinedBias = Math.min(combinedBias, -0.02);
  }

  const boundedBias = Math.max(CALIBRATION_MAX_NEGATIVE_BIAS, Math.min(CALIBRATION_MAX_POSITIVE_BIAS, combinedBias));
  return Number(Math.max(0.01, Math.min(0.995, base + boundedBias)).toFixed(4));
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

export type FeaturedLeagueTier = 'PROVEN' | 'CLEAN_UNPROVEN' | 'REJECTED';

/**
 * 3-tier Bayesian league eligibility classifier:
 * - REJECTED: Volatile, simulation, or proven-poor leagues (settled >= 5 with win rate < 55%).
 * - PROVEN: Empirically validated winning leagues (highest priority in ranking).
 * - CLEAN_UNPROVEN: Clean leagues lacking enough settled history (< 8 matches) — eligible in
 *   VALUE_PRECISION with an extra EV buffer so fresh/large slates aren't emptied by small-sample noise.
 * Single-match `isMostLosing` flags (settled < 5) are ignored so top leagues aren't banned off 1 loss.
 */
export function classifyFeaturedLeagueTier(input: FeaturedLeagueEligibilityInput): FeaturedLeagueTier {
  if (input.isVolatile || input.isSimulation) {
    return 'REJECTED';
  }

  const perfSettled = Number(input.perfSettled ?? 0);
  const perfWinRate = Number(input.perfWinRate ?? 0);
  const accSettled = Number(input.accSettled ?? 0);
  const accRate = Number(input.accRate ?? 0);

  if (input.isMostLosing && (perfSettled >= 5 || perfSettled === 0)) {
    return 'REJECTED';
  }
  if (perfSettled >= 5 && perfWinRate < 55) return 'REJECTED';
  if (accSettled >= 5 && accRate < 55) return 'REJECTED';

  const provenByPerf =
    (perfSettled >= 8 && perfWinRate >= 62) ||
    (perfSettled >= 5 && perfWinRate >= 68);
  const provenByAcc =
    (accSettled >= 8 && accRate >= 68) ||
    (accSettled >= 5 && accRate >= 72);

  if (provenByPerf || provenByAcc) {
    return 'PROVEN';
  }

  // Reject early downward drift once at least 3 settled games exist
  if (perfSettled >= 3 && perfWinRate < 50) return 'REJECTED';
  if (accSettled >= 3 && accRate < 50) return 'REJECTED';

  return 'CLEAN_UNPROVEN';
}

/**
 * Strict proven-league gate for ultra-strict 90%+ Precision Featured Accumulators.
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
 * Permanent data-quality, conviction, and volatility gate active across ALL probability ranges.
 * Rejects missing/undefined completenessScore so incomplete fixtures can never bypass the gate.
 */
export function passesFeaturedDataQualityGate(params: {
  hasPrediction: boolean;
  marketsCount: number;
  convictionTier?: string;
  volatilityCoefficient?: number;
  completenessScore?: number;
  minCompleteness?: number;
}): boolean {
  if (!params.hasPrediction || params.marketsCount <= 0) return false;
  if (params.convictionTier === 'SKIP') return false;
  const vL = params.volatilityCoefficient ?? 1.0;
  if (!Number.isFinite(vL) || vL > 1.15) return false;
  const minComp = params.minCompleteness ?? PRECISION_MIN_COMPLETENESS_SCORE;
  if (params.completenessScore === undefined || !Number.isFinite(params.completenessScore)) {
    return false;
  }
  if (params.completenessScore < minComp) {
    return false;
  }
  return true;
}
