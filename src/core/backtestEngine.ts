import { db } from './db.js';
import { predictionsDb } from './predictionsDb.js';
import { ApexEngine } from './poisson.js';
import { ServerEngine } from './serverEngine.js';
import {
  buildLeagueVolatilityLookup,
  computeTierMetrics,
  resolveLeagueVolatility,
  TierBacktestMetrics,
  VolatilityEvaluationSample,
} from './leagueVolatility.js';
import {
  cleanFixtureId,
  ConvictionTier,
  DEFAULT_ENGINE_SETTINGS,
  Fixture,
  HistoricalMatch,
  LeagueRuleContext,
  MarketKey,
  ScrapedMarketOdds,
} from './types.js';
import {
  evaluateMarketOutcome,
  getHistoryMarketCategory,
  isDisallowedMarketKey,
  scoreOverUnderCandidate,
} from './marketEvaluator.js';
import { normalizeDateStr, parseDateMsNoon } from './dateUtils.js';
import { shinDevigOdds } from './oddsMath.js';
import { getTeamHistoricalMatches, teamMatchScore } from './feedParser.js';
import { cleanStr, getCompetitionHomeAdvantageScale, isSimulationLeague } from './leagueMapper.js';
import {
  buildLeagueRuleLookup,
  DEFAULT_DIXON_COLES_RHO,
  learnLeagueRules,
  LeagueRuleLookup,
  resolveLeagueRule,
} from './leagueRules.js';
import { isSqliteEnabled, shrinkSqliteMemory, sqliteDb } from './sqliteClient.js';
import { runtimeConstraints } from './runtimeProfile.js';
import {
  BinaryCalibrationSample,
  CalibrationProfile,
  fitCalibrationProfileWithHoldout,
  OneX2CalibrationSample,
} from './calibration.js';

export interface BinaryMarketCalibrationMetrics {
  marketKey: string;
  count: number;
  wins: number;
  actualRate: number;
  avgPredictedProb: number;
  bias: number; // avgPredictedProb - actualRate
  brierScore: number;
  logLoss: number;
  hitRateAt50: number;
}

export interface ConfidenceBucketMetrics {
  bucket: string;
  minProb: number;
  maxProb: number;
  count: number;
  won: number;
  hitRate: number;
  avgPredictedProb: number;
  calibrationGap: number; // hitRate - avgPredictedProb
}

export interface SampleDepthBucketMetrics {
  bucket: string;
  count: number;
  won: number;
  hitRate: number;
  oneX2LogLoss: number;
}

export interface ConvictionTierMetrics {
  tier: ConvictionTier;
  count: number;
  won: number;
  hitRate: number;
  avgPredictedProb: number;
}

export interface GatedTipPerformanceSummary {
  actionableCount: number;
  actionableWon: number;
  actionableHitRate: number;
  eliteCount: number;
  eliteWon: number;
  eliteHitRate: number;
  abstainedCount: number;
  coverageRate: number;
}

export interface OverUnderAuditSummary {
  lines: BinaryMarketCalibrationMetrics[];
  primaryOuTipCount: number;
  primaryOuTipWon: number;
  primaryOuTipHitRate: number;
  categoryPickCount: number;
  categoryPickWon: number;
  categoryPickHitRate: number;
  categoryPickWithOddsCount: number;
  categoryPickFlatRoiPct: number;
}

export interface WalkForwardRealModelReport {
  modelVersion: string;
  createdAt: string;
  totalUniverseMatches: number;
  warmupMatches: number;
  evaluatedMatches: number;
  calibrationProfile?: CalibrationProfile | null;
  oneX2: TierBacktestMetrics & {
    hitRate: number;
    predictedAvg: { home: number; draw: number; away: number };
    actualRate: { home: number; draw: number; away: number };
    bias: { home: number; draw: number; away: number };
  };
  binaryMarkets: BinaryMarketCalibrationMetrics[];
  overUnderAudit?: OverUnderAuditSummary;
  tipPerformance: {
    overallCount: number;
    overallWon: number;
    overallHitRate: number;
    byConfidenceTier: ConfidenceBucketMetrics[];
    byConvictionTier: ConvictionTierMetrics[];
    gatedTipPerformance: GatedTipPerformanceSummary;
    bySampleDepth: SampleDepthBucketMetrics[];
    byCategory: Array<{ category: string; count: number; won: number; hitRate: number }>;
  };
  leagueRulesImpact?: {
    baselineTipHitRate: number;
    ruleTipHitRate: number;
    tipHitDeltaPct: number;
    baselineActionableCount: number;
    ruleActionableCount: number;
    baselineActionableHitRate: number;
    ruleActionableHitRate: number;
    baselineOneX2LogLoss: number;
    ruleOneX2LogLoss: number;
    baselineEce: number;
    ruleEce: number;
  };
  /**
   * #7 measurement / §5 rule 3: tuning hold-out — the last 3 months of the
   * eval span, which no grid search ever touches. If hold-out RPS/log-loss
   * does not improve, a tuned change is overfitting, however good the
   * tuned-span numbers look.
   */
  tuningHoldout?: {
    startDate: string;
    evaluatedMatches: number;
    tuningSpan: TierBacktestMetrics;
    holdoutSpan: TierBacktestMetrics;
  };
}

export interface ValueAndClvMetrics {
  oddsCoverageCount: number;
  clvSampleCount: number;
  avgHomeClvPct: number;
  beatClosingLineRate: number;
  tipWithOddsCount: number;
  tipFlatRoiPct: number;
  bestValueCount: number;
  bestValueWon: number;
  bestValueAvgEdge: number;
  bestValueFlatRoiPct: number;
  /** #1: best-value EV is computed from p_stats, never the blended probs. */
  bestValueStatsEv: boolean;
  /** #6: CLV de-vigging method used for the audit (Shin for 1X2). */
  clvDevigMethod: 'SHIN_1X2';
}

export interface SettledPredictionsAuditReport {
  createdAt: string;
  totalSettled: number;
  oneX2: {
    evaluated: number;
    hitRate: number;
    logLoss: number;
    brierScore: number;
    predictedAvg: { home: number; draw: number; away: number };
    actualRate: { home: number; draw: number; away: number };
    bias: { home: number; draw: number; away: number };
  };
  binaryMarkets: BinaryMarketCalibrationMetrics[];
  overUnderAudit?: OverUnderAuditSummary;
  tipPerformance: {
    overallCount: number;
    overallWon: number;
    overallLost: number;
    overallVoid: number;
    overallHitRate: number;
    byConfidenceTier: ConfidenceBucketMetrics[];
    byConvictionTier: ConvictionTierMetrics[];
    gatedTipPerformance: GatedTipPerformanceSummary;
    byCategory: Array<{ category: string; count: number; won: number; hitRate: number }>;
  };
  valueAndClv: ValueAndClvMetrics;
}

interface BinarySample {
  prob: number;
  actual: 0 | 1;
}

function computeBinaryMarketStats(marketKey: string, samples: BinarySample[]): BinaryMarketCalibrationMetrics {
  const n = samples.length;
  if (n === 0) {
    return {
      marketKey,
      count: 0,
      wins: 0,
      actualRate: 0,
      avgPredictedProb: 0,
      bias: 0,
      brierScore: 0,
      logLoss: 0,
      hitRateAt50: 0,
    };
  }
  let wins = 0;
  let probSum = 0;
  let brierSum = 0;
  let llSum = 0;
  let acc50 = 0;

  for (const s of samples) {
    const p = Math.max(1e-5, Math.min(1 - 1e-5, s.prob));
    const y = s.actual;
    if (y === 1) wins++;
    probSum += p;
    brierSum += (p - y) ** 2;
    llSum += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
    if ((p >= 0.5 && y === 1) || (p < 0.5 && y === 0)) {
      acc50++;
    }
  }

  const actualRate = wins / n;
  const avgPredictedProb = probSum / n;
  return {
    marketKey,
    count: n,
    wins,
    actualRate: Number(actualRate.toFixed(4)),
    avgPredictedProb: Number(avgPredictedProb.toFixed(4)),
    bias: Number((avgPredictedProb - actualRate).toFixed(4)),
    brierScore: Number((brierSum / n).toFixed(4)),
    logLoss: Number((llSum / n).toFixed(4)),
    hitRateAt50: Number((acc50 / n).toFixed(4)),
  };
}

const CONFIDENCE_BUCKETS: Array<{ label: string; min: number; max: number }> = [
  { label: '<55%', min: 0, max: 0.55 },
  { label: '55-65%', min: 0.55, max: 0.65 },
  { label: '65-75%', min: 0.65, max: 0.75 },
  { label: '>=75%', min: 0.75, max: 1.01 },
];

function summarizeConfidenceBuckets(
  items: Array<{ prob: number; won: boolean }>
): ConfidenceBucketMetrics[] {
  return CONFIDENCE_BUCKETS.map((b) => {
    const sub = items.filter((x) => x.prob >= b.min && x.prob < b.max);
    const count = sub.length;
    const won = sub.filter((x) => x.won).length;
    const avgPred = count > 0 ? sub.reduce((acc, x) => acc + x.prob, 0) / count : 0;
    const hitRate = count > 0 ? won / count : 0;
    return {
      bucket: b.label,
      minProb: b.min,
      maxProb: b.max,
      count,
      won,
      hitRate: Number(hitRate.toFixed(4)),
      avgPredictedProb: Number(avgPred.toFixed(4)),
      calibrationGap: Number((hitRate - avgPred).toFixed(4)),
    };
  });
}

const CONVICTION_TIERS: ConvictionTier[] = ['ELITE', 'HIGH', 'MEDIUM', 'SKIP'];

function summarizeConvictionTiers(
  items: Array<{ tier: ConvictionTier; prob: number; won: boolean }>
): {
  byConvictionTier: ConvictionTierMetrics[];
  gatedTipPerformance: GatedTipPerformanceSummary;
} {
  const byConvictionTier = CONVICTION_TIERS.map((tier) => {
    const sub = items.filter((x) => x.tier === tier);
    const count = sub.length;
    const won = sub.filter((x) => x.won).length;
    const avgPred = count > 0 ? sub.reduce((acc, x) => acc + x.prob, 0) / count : 0;
    return {
      tier,
      count,
      won,
      hitRate: count > 0 ? Number((won / count).toFixed(4)) : 0,
      avgPredictedProb: Number(avgPred.toFixed(4)),
    };
  });

  const elite = byConvictionTier.find((t) => t.tier === 'ELITE')!;
  const actionable = items.filter((x) => x.tier === 'ELITE' || x.tier === 'HIGH');
  const actionableCount = actionable.length;
  const actionableWon = actionable.filter((x) => x.won).length;
  const totalCount = items.length;
  const abstainedCount = Math.max(0, totalCount - actionableCount);

  return {
    byConvictionTier,
    gatedTipPerformance: {
      actionableCount,
      actionableWon,
      actionableHitRate: actionableCount > 0 ? Number((actionableWon / actionableCount).toFixed(4)) : 0,
      eliteCount: elite.count,
      eliteWon: elite.won,
      eliteHitRate: elite.hitRate,
      abstainedCount,
      coverageRate: totalCount > 0 ? Number((actionableCount / totalCount).toFixed(4)) : 0,
    },
  };
}

/**
 * Evaluates all real settled predictions saved in SQLite (`predictions` table)
 * to produce ground-truth baseline metrics across 1X2, binary markets, and tip tiers.
 */
export function auditSettledPredictions(options?: {
  league?: string;
  limit?: number;
}): SettledPredictionsAuditReport {
  const emptyReport: SettledPredictionsAuditReport = {
    createdAt: new Date().toISOString(),
    totalSettled: 0,
    oneX2: {
      evaluated: 0,
      hitRate: 0,
      logLoss: 0,
      brierScore: 0,
      predictedAvg: { home: 0, draw: 0, away: 0 },
      actualRate: { home: 0, draw: 0, away: 0 },
      bias: { home: 0, draw: 0, away: 0 },
    },
    binaryMarkets: [],
    tipPerformance: {
      overallCount: 0,
      overallWon: 0,
      overallLost: 0,
      overallVoid: 0,
      overallHitRate: 0,
      byConfidenceTier: summarizeConfidenceBuckets([]),
      ...summarizeConvictionTiers([]),
      byCategory: [],
    },
    valueAndClv: {
      oddsCoverageCount: 0,
      clvSampleCount: 0,
      avgHomeClvPct: 0,
      beatClosingLineRate: 0,
      tipWithOddsCount: 0,
      tipFlatRoiPct: 0,
      bestValueCount: 0,
      bestValueWon: 0,
      bestValueAvgEdge: 0,
      bestValueFlatRoiPct: 0,
      bestValueStatsEv: true,
      clvDevigMethod: 'SHIN_1X2',
    },
  };

  if (!isSqliteEnabled()) return emptyReport;

  const settled = predictionsDb.getHistoricalPredictions({
    league: options?.league,
    limit: options?.limit ?? 300,
  });

  const finished = settled.filter(
    (f) =>
      f.status === 'FINISHED' &&
      f.score &&
      typeof f.score.home === 'number' &&
      typeof f.score.away === 'number' &&
      !isSimulationLeague(f.league, f.leagueName, undefined, f.leagueUrl, f.stage, f.homeTeam, f.awayTeam)
  );

  if (finished.length === 0) return emptyReport;

  const oneX2Samples: VolatilityEvaluationSample[] = [];
  let oneX2Hits = 0;
  let sumPredH = 0;
  let sumPredD = 0;
  let sumPredA = 0;
  let actH = 0;
  let actD = 0;
  let actA = 0;

  const trackedBinaryKeys: MarketKey[] = [
    'OVER_15',
    'UNDER_15',
    'OVER_25',
    'UNDER_25',
    'OVER_35',
    'UNDER_35',
    'BTTS_YES',
    'DOUBLE_CHANCE_1X',
    'DOUBLE_CHANCE_X2',
  ];
  const OU_LINE_KEYS: MarketKey[] = ['OVER_15', 'UNDER_15', 'OVER_25', 'UNDER_25', 'OVER_35', 'UNDER_35'];
  const binarySamplesMap = new Map<MarketKey, BinarySample[]>(
    trackedBinaryKeys.map((k) => [k, []])
  );

  let tipWon = 0;
  let tipLost = 0;
  let tipVoid = 0;
  const tipBucketItems: Array<{ prob: number; won: boolean }> = [];
  const tipConvictionItems: Array<{ tier: ConvictionTier; prob: number; won: boolean }> = [];
  const categoryCounters = new Map<string, { count: number; won: number }>();

  let ouPrimaryTipCount = 0;
  let ouPrimaryTipWon = 0;
  let ouCategoryPickCount = 0;
  let ouCategoryPickWon = 0;
  let ouCategoryPickWithOddsCount = 0;
  let ouCategoryFlatProfitSum = 0;

  let oddsCoverageCount = 0;
  let clvSampleCount = 0;
  let clvPctSum = 0;
  let clvBeatCount = 0;
  let tipWithOddsCount = 0;
  let tipFlatProfitSum = 0;
  let bestValueCount = 0;
  let bestValueWon = 0;
  let bestValueEdgeSum = 0;
  let bestValueProfitSum = 0;

  const resolveMarketOddsForKey = (f: Fixture, key: string): number | undefined => {
    const odds = f.marketOdds || f.prediction?.marketOdds;
    if (odds && odds.provider === 'MELBET') {
      const fromMap = odds.marketOddsByKey?.[key as MarketKey];
      if (fromMap && fromMap > 1.01) return fromMap;
      switch (key) {
        case 'HOME_WIN': if (odds.homeOdds && odds.homeOdds > 1.01) return odds.homeOdds; break;
        case 'DRAW': if (odds.drawOdds && odds.drawOdds > 1.01) return odds.drawOdds; break;
        case 'AWAY_WIN': if (odds.awayOdds && odds.awayOdds > 1.01) return odds.awayOdds; break;
        case 'DOUBLE_CHANCE_1X': if (odds.dc1XOdds && odds.dc1XOdds > 1.01) return odds.dc1XOdds; break;
        case 'DOUBLE_CHANCE_X2': if (odds.dcX2Odds && odds.dcX2Odds > 1.01) return odds.dcX2Odds; break;
        case 'DOUBLE_CHANCE_12': if (odds.dc12Odds && odds.dc12Odds > 1.01) return odds.dc12Odds; break;
        case 'DNB_HOME': if (odds.dnbHomeOdds && odds.dnbHomeOdds > 1.01) return odds.dnbHomeOdds; break;
        case 'DNB_AWAY': if (odds.dnbAwayOdds && odds.dnbAwayOdds > 1.01) return odds.dnbAwayOdds; break;
        case 'OVER_15': if (odds.over15Odds && odds.over15Odds > 1.01) return odds.over15Odds; break;
        case 'UNDER_15': if (odds.under15Odds && odds.under15Odds > 1.01) return odds.under15Odds; break;
        case 'OVER_25': if (odds.over25Odds && odds.over25Odds > 1.01) return odds.over25Odds; break;
        case 'UNDER_25': if (odds.under25Odds && odds.under25Odds > 1.01) return odds.under25Odds; break;
        case 'OVER_35': if (odds.over35Odds && odds.over35Odds > 1.01) return odds.over35Odds; break;
        case 'UNDER_35': if (odds.under35Odds && odds.under35Odds > 1.01) return odds.under35Odds; break;
        case 'OVER_45': if (odds.over45Odds && odds.over45Odds > 1.01) return odds.over45Odds; break;
        case 'UNDER_45': if (odds.under45Odds && odds.under45Odds > 1.01) return odds.under45Odds; break;
        case 'BTTS_YES': if (odds.bttsYesOdds && odds.bttsYesOdds > 1.01) return odds.bttsYesOdds; break;
        case 'BTTS_NO': if (odds.bttsNoOdds && odds.bttsNoOdds > 1.01) return odds.bttsNoOdds; break;
      }
    }
    const fromMarkets = f.markets?.find((m) => m.key === key && m.marketOdds && m.marketOdds > 1.01)?.marketOdds;
    return fromMarkets && fromMarkets > 1.01 ? fromMarkets : undefined;
  };

  for (const f of finished) {
    const hG = Number(f.score!.home);
    const aG = Number(f.score!.away);
    const actualFtr: 'H' | 'D' | 'A' = hG > aG ? 'H' : aG > hG ? 'A' : 'D';

    const odds = f.marketOdds || f.prediction?.marketOdds;
    if (
      odds &&
      odds.provider === 'MELBET' &&
      (odds.homeOdds || odds.over25Odds || (odds.marketOddsByKey && Object.keys(odds.marketOddsByKey).length > 0))
    ) {
      oddsCoverageCount++;
      if (odds.openingHomeOdds && odds.openingHomeOdds > 1.01 && odds.homeOdds && odds.homeOdds > 1.01) {
        let clvPct = ((odds.openingHomeOdds / odds.homeOdds) - 1) * 100;
        if (
          odds.openingDrawOdds &&
          odds.openingDrawOdds > 1.01 &&
          odds.openingAwayOdds &&
          odds.openingAwayOdds > 1.01 &&
          odds.drawOdds &&
          odds.drawOdds > 1.01 &&
          odds.awayOdds &&
          odds.awayOdds > 1.01
        ) {
          // #6: Shin de-vigging for the CLV audit (was proportional
          // de-margining, which biases CLV toward longshots). Compare the
          // Shin fair home probability at open vs close.
          const [pOpenH] = shinDevigOdds([odds.openingHomeOdds, odds.openingDrawOdds, odds.openingAwayOdds]);
          const [pCloseH] = shinDevigOdds([odds.homeOdds, odds.drawOdds, odds.awayOdds]);
          if (pOpenH > 0 && pCloseH > 0) {
            clvPct = ((pCloseH - pOpenH) / pOpenH) * 100;
          }
        }
        if (Number.isFinite(clvPct)) {
          clvSampleCount++;
          clvPctSum += clvPct;
          if (clvPct > 0.05) clvBeatCount++;
        }
      }
    }

    const pred = f.prediction;
    if (pred && typeof pred.homeWinProb === 'number' && typeof pred.drawProb === 'number' && typeof pred.awayWinProb === 'number') {
      const pSum = pred.homeWinProb + pred.drawProb + pred.awayWinProb || 1;
      const pH = pred.homeWinProb / pSum;
      const pD = pred.drawProb / pSum;
      const pA = pred.awayWinProb / pSum;

      oneX2Samples.push({
        leagueId: f.league || 'DEFAULT',
        leagueName: f.leagueName || f.league || 'DEFAULT',
        actual: actualFtr,
        pHome: pH,
        pDraw: pD,
        pAway: pA,
      });

      const predPick: 'H' | 'D' | 'A' = pH >= pD && pH >= pA ? 'H' : pA >= pD ? 'A' : 'D';
      if (predPick === actualFtr) oneX2Hits++;

      sumPredH += pH;
      sumPredD += pD;
      sumPredA += pA;
      if (actualFtr === 'H') actH++;
      else if (actualFtr === 'D') actD++;
      else actA++;

      const marketProbMap = new Map<string, number>();
      if (Array.isArray(f.markets)) {
        for (const m of f.markets) {
          marketProbMap.set(m.key, m.probability);
        }
      }
      if (typeof pred.over15Prob === 'number') {
        marketProbMap.set('OVER_15', pred.over15Prob);
        marketProbMap.set('UNDER_15', Math.max(0.01, Math.min(0.99, 1 - pred.over15Prob)));
      }
      if (typeof pred.over25Prob === 'number') {
        marketProbMap.set('OVER_25', pred.over25Prob);
        marketProbMap.set('UNDER_25', Math.max(0.01, Math.min(0.99, 1 - pred.over25Prob)));
      }
      if (typeof pred.over35Prob === 'number') {
        marketProbMap.set('OVER_35', pred.over35Prob);
        marketProbMap.set('UNDER_35', Math.max(0.01, Math.min(0.99, 1 - pred.over35Prob)));
      }
      if (typeof pred.bttsProb === 'number') marketProbMap.set('BTTS_YES', pred.bttsProb);
      marketProbMap.set('DOUBLE_CHANCE_1X', Math.min(0.99, pH + pD));
      marketProbMap.set('DOUBLE_CHANCE_X2', Math.min(0.99, pA + pD));

      for (const mk of trackedBinaryKeys) {
        const p = marketProbMap.get(mk);
        if (typeof p === 'number' && Number.isFinite(p)) {
          const outcome = evaluateMarketOutcome(mk, hG, aG);
          if (outcome === 'WON' || outcome === 'LOST') {
            binarySamplesMap.get(mk)!.push({ prob: p, actual: outcome === 'WON' ? 1 : 0 });
          }
        }
      }

      // Evaluate OVER_UNDER category pick using production O/U selector
      let bestOuKey: MarketKey | null = null;
      let bestOuScore = -Infinity;
      for (const ouKey of OU_LINE_KEYS) {
        const prob = marketProbMap.get(ouKey);
        if (typeof prob !== 'number' || !Number.isFinite(prob) || prob < 0.56) continue;
        const mktOdd = resolveMarketOddsForKey(f, ouKey);
        const s = scoreOverUnderCandidate(ouKey, prob, mktOdd, odds);
        if (s > bestOuScore) {
          bestOuScore = s;
          bestOuKey = ouKey;
        }
      }
      if (bestOuKey) {
        const ouOut = evaluateMarketOutcome(bestOuKey, hG, aG);
        if (ouOut === 'WON' || ouOut === 'LOST') {
          ouCategoryPickCount++;
          const won = ouOut === 'WON';
          if (won) ouCategoryPickWon++;
          const ouOdd = resolveMarketOddsForKey(f, bestOuKey);
          if (ouOdd && ouOdd > 1.01) {
            ouCategoryPickWithOddsCount++;
            ouCategoryFlatProfitSum += won ? ouOdd - 1 : -1;
          }
        }
      }
    }

    const tip = f.mostLikelyOutcome || pred?.mostLikelyOutcome;
    if (tip?.marketKey) {
      const outcome = evaluateMarketOutcome(tip.marketKey, hG, aG);
      if (outcome === 'VOID') {
        tipVoid++;
      } else {
        const won = outcome === 'WON';
        const prob = Number(tip.probability || 0);
        const inferredTier: ConvictionTier =
          tip.convictionTier ||
          (prob >= 0.78 ? 'ELITE' : prob >= 0.72 ? 'HIGH' : prob >= 0.63 ? 'MEDIUM' : 'SKIP');
        if (won) tipWon++;
        else tipLost++;
        tipBucketItems.push({ prob, won });
        tipConvictionItems.push({ tier: inferredTier, prob, won });

        const cat = getHistoryMarketCategory(tip.marketKey);
        const cur = categoryCounters.get(cat) || { count: 0, won: 0 };
        cur.count++;
        if (won) cur.won++;
        categoryCounters.set(cat, cur);

        if (cat === 'OVER_UNDER') {
          ouPrimaryTipCount++;
          if (won) ouPrimaryTipWon++;
        }

        const tipOdds = resolveMarketOddsForKey(f, tip.marketKey);
        if (tipOdds && tipOdds > 1.01) {
          tipWithOddsCount++;
          tipFlatProfitSum += won ? tipOdds - 1 : -1;
        }
      }
    }

    const bestValRaw =
      pred?.bestValueBet ||
      f.markets
        ?.filter((m) => !isDisallowedMarketKey(m.key) && m.isPositiveEV && m.marketOdds && m.marketOdds > 1.01)
        .sort((a, b) => (b.evEdge ?? 0) - (a.evEdge ?? 0))[0];
    const bestVal =
      bestValRaw && !isDisallowedMarketKey(bestValRaw.key) && tip?.convictionTier !== 'SKIP'
        ? bestValRaw
        : undefined;
    if (bestVal?.key) {
      const bvOdds =
        (bestVal.marketOdds && bestVal.marketOdds > 1.01 ? bestVal.marketOdds : undefined) ||
        resolveMarketOddsForKey(f, bestVal.key);
      if (bvOdds && bvOdds > 1.01) {
        const bvOutcome = evaluateMarketOutcome(bestVal.key, hG, aG);
        if (bvOutcome === 'WON' || bvOutcome === 'LOST') {
          bestValueCount++;
          if (bvOutcome === 'WON') {
            bestValueWon++;
            bestValueProfitSum += bvOdds - 1;
          } else {
            bestValueProfitSum -= 1;
          }
          const edgeVal =
            typeof bestVal.evEdge === 'number' && Number.isFinite(bestVal.evEdge)
              ? bestVal.evEdge
              : bestVal.probability * bvOdds - 1;
          bestValueEdgeSum += edgeVal;
        }
      }
    }
  }

  const oneX2Metrics = computeTierMetrics(oneX2Samples);
  const n1X2 = oneX2Samples.length || 1;
  const predAvgH = sumPredH / n1X2;
  const predAvgD = sumPredD / n1X2;
  const predAvgA = sumPredA / n1X2;
  const actRateH = actH / n1X2;
  const actRateD = actD / n1X2;
  const actRateA = actA / n1X2;

  const tipSettled = tipWon + tipLost;

  return {
    createdAt: new Date().toISOString(),
    totalSettled: finished.length,
    oneX2: {
      evaluated: oneX2Samples.length,
      hitRate: oneX2Samples.length > 0 ? Number((oneX2Hits / oneX2Samples.length).toFixed(4)) : 0,
      logLoss: oneX2Metrics.logLoss,
      brierScore: oneX2Metrics.brierScore,
      predictedAvg: {
        home: Number(predAvgH.toFixed(4)),
        draw: Number(predAvgD.toFixed(4)),
        away: Number(predAvgA.toFixed(4)),
      },
      actualRate: {
        home: Number(actRateH.toFixed(4)),
        draw: Number(actRateD.toFixed(4)),
        away: Number(actRateA.toFixed(4)),
      },
      bias: {
        home: Number((predAvgH - actRateH).toFixed(4)),
        draw: Number((predAvgD - actRateD).toFixed(4)),
        away: Number((predAvgA - actRateA).toFixed(4)),
      },
    },
    binaryMarkets: trackedBinaryKeys.map((mk) =>
      computeBinaryMarketStats(mk, binarySamplesMap.get(mk) || [])
    ),
    overUnderAudit: {
      lines: OU_LINE_KEYS.map((mk) =>
        computeBinaryMarketStats(mk, binarySamplesMap.get(mk) || [])
      ),
      primaryOuTipCount: ouPrimaryTipCount,
      primaryOuTipWon: ouPrimaryTipWon,
      primaryOuTipHitRate:
        ouPrimaryTipCount > 0 ? Number((ouPrimaryTipWon / ouPrimaryTipCount).toFixed(4)) : 0,
      categoryPickCount: ouCategoryPickCount,
      categoryPickWon: ouCategoryPickWon,
      categoryPickHitRate:
        ouCategoryPickCount > 0 ? Number((ouCategoryPickWon / ouCategoryPickCount).toFixed(4)) : 0,
      categoryPickWithOddsCount: ouCategoryPickWithOddsCount,
      categoryPickFlatRoiPct:
        ouCategoryPickWithOddsCount > 0
          ? Number(((ouCategoryFlatProfitSum / ouCategoryPickWithOddsCount) * 100).toFixed(2))
          : 0,
    },
    tipPerformance: {
      overallCount: tipSettled,
      overallWon: tipWon,
      overallLost: tipLost,
      overallVoid: tipVoid,
      overallHitRate: tipSettled > 0 ? Number((tipWon / tipSettled).toFixed(4)) : 0,
      byConfidenceTier: summarizeConfidenceBuckets(tipBucketItems),
      ...summarizeConvictionTiers(tipConvictionItems),
      byCategory: Array.from(categoryCounters.entries())
        .map(([category, v]) => ({
          category,
          count: v.count,
          won: v.won,
          hitRate: v.count > 0 ? Number((v.won / v.count).toFixed(4)) : 0,
        }))
        .sort((a, b) => b.count - a.count),
    },
    valueAndClv: {
      oddsCoverageCount,
      clvSampleCount,
      avgHomeClvPct: clvSampleCount > 0 ? Number((clvPctSum / clvSampleCount).toFixed(2)) : 0,
      beatClosingLineRate: clvSampleCount > 0 ? Number((clvBeatCount / clvSampleCount).toFixed(4)) : 0,
      tipWithOddsCount,
      tipFlatRoiPct: tipWithOddsCount > 0 ? Number(((tipFlatProfitSum / tipWithOddsCount) * 100).toFixed(2)) : 0,
      bestValueCount,
      bestValueWon,
      bestValueAvgEdge: bestValueCount > 0 ? Number((bestValueEdgeSum / bestValueCount).toFixed(4)) : 0,
      bestValueFlatRoiPct: bestValueCount > 0 ? Number(((bestValueProfitSum / bestValueCount) * 100).toFixed(2)) : 0,
      bestValueStatsEv: true,
      clvDevigMethod: 'SHIN_1X2',
    },
  };
}

/**
 * Strictly causal chronological walk-forward evaluation executing the REAL production
 * `ApexEngine.predictMatch()` + `ApexEngine.calculateMarkets()` across historical matches.
 * Zero look-ahead leakage: same-day matches never enter the prior universe until the date advances.
 */
export function runRealModelWalkForwardBacktest(
  matchesOverride?: HistoricalMatch[],
  options?: {
    maxEvalMatches?: number;
    maxCalSamples?: number;
    warmupFraction?: number;
    modelVersion?: string;
    persist?: boolean;
    useLeagueRules?: boolean;
    includeBaselineComparison?: boolean;
    skipEval?: boolean;
  }
): WalkForwardRealModelReport {
  const useLeagueRules = options?.useLeagueRules !== false;
  const skipEval = options?.skipEval === true;
  const modelVersion = options?.modelVersion || 'baseline_v1';
  const rawUniverse = matchesOverride ?? ServerEngine.getUnifiedHistoricalUniverse();
  const validSorted = rawUniverse
    .filter(
      (m) =>
        m.homeTeam &&
        m.awayTeam &&
        Number.isFinite(m.fthg) &&
        Number.isFinite(m.ftag) &&
        !isSimulationLeague(m.div, m.leagueName, undefined, undefined, undefined, m.homeTeam, m.awayTeam)
    )
    .slice()
    .sort((a, b) => normalizeDateStr(a.matchDate).localeCompare(normalizeDateStr(b.matchDate)));

  const settings = db.getSettings() || { ...DEFAULT_ENGINE_SETTINGS };
  const volatilityRecords = db.getAllLeagueVolatilities();
  const volatilityLookup = buildLeagueVolatilityLookup(volatilityRecords);
  const volFn = (div?: string, lName?: string) =>
    resolveLeagueVolatility(volatilityLookup, div, lName).volatilityCoefficient;

  const buildNeutralBaselineRule = (leagueId?: string, leagueName?: string): LeagueRuleContext => ({
    leagueId: leagueId || 'DEFAULT',
    leagueName: leagueName || leagueId || 'DEFAULT',
    tier: 'TOP_DOMESTIC',
    tierLabel: 'Baseline (Neutral)',
    source: 'TIER_PRIOR',
    sampleSize: 0,
    settledPredictionsCount: 0,
    goalScale: 1.0,
    homeAdvScale: getCompetitionHomeAdvantageScale(leagueId, leagueName),
    avgGoalsPerMatch: 2.75,
    empiricalDrawRate: 0.25,
    empiricalHomeWinRate: 0.45,
    oneX2Penalty: 0,
    safeMarketBoost: 0,
    minTeamDepth: 1,
    minActionableProb: 0.63,
    straight1X2MinProb: 0,
    dixonColesRho: DEFAULT_DIXON_COLES_RHO,
    volatilityCoefficient: 1.0,
    ruleNotes: [],
  });

  const nTotal = validSorted.length;
  const warmupFraction = Math.max(0.25, Math.min(0.95, options?.warmupFraction ?? 0.45));
  const warmupCount = Math.min(Math.max(40, Math.floor(nTotal * warmupFraction)), Math.max(0, nTotal - 20));
  const maxEval = skipEval ? 0 : Math.max(25, Math.min(1000, options?.maxEvalMatches ?? 350));

  // Sample evaluation indices evenly across the post-warmup tail so runtime stays fast while remaining representative
  const candidateCount = Math.max(0, nTotal - warmupCount);
  const evalStride = !skipEval && candidateCount > maxEval ? candidateCount / maxEval : 1;
  const evalIndexSet = new Set<number>();
  if (!skipEval && candidateCount > 0) {
    for (let k = 0; k < Math.min(maxEval, candidateCount); k++) {
      const idx = Math.min(nTotal - 1, warmupCount + Math.floor(k * evalStride));
      evalIndexSet.add(idx);
    }
  }

  // Group indices by normalized date so same-day matches share the exact pre-day causal universe.
  // Phase 5: First fit an out-of-sample CalibrationProfile across the full pre-eval span
  // [calStart .. warmupCount - 1] with ZERO overlap into [warmupCount .. nTotal - 1].
  const calStart = Math.min(350, Math.floor(warmupCount * 0.25));
  const priorMatches: HistoricalMatch[] = validSorted.slice(0, calStart);
  const calStartCutoff = warmupCount > calStart ? normalizeDateStr(validSorted[calStart].matchDate) : '';
  const initialEloRefMs = priorMatches.length > 0
    ? parseDateMsNoon(priorMatches[priorMatches.length - 1].matchDate)
    : undefined;
  let causalEloMap = ApexEngine.computeAugmentedEloRatings(
    validSorted,
    volFn,
    initialEloRefMs,
    calStartCutoff ? { beforeDateStr: calStartCutoff } : undefined
  );
  let causalRuleLookup: LeagueRuleLookup | null = useLeagueRules
    ? buildLeagueRuleLookup(learnLeagueRules(priorMatches, { volatilityRecords }))
    : null;
  let lastEloRefreshCount = priorMatches.length;
  let lastRuleRefreshCount = priorMatches.length;

  const leaguePriorIndex = new Map<string, HistoricalMatch[]>();
  const registerMatchToLeagueIndex = (m: HistoricalMatch) => {
    const keys = new Set<string>([cleanStr(m.div), cleanStr(m.leagueName || '')].filter(Boolean));
    for (const k of keys) {
      let arr = leaguePriorIndex.get(k);
      if (!arr) {
        arr = [];
        leaguePriorIndex.set(k, arr);
      }
      arr.push(m);
    }
  };
  for (const pm of priorMatches) {
    registerMatchToLeagueIndex(pm);
  }

  const calOneX2Samples: OneX2CalibrationSample[] = [];
  const calBinaryMap = new Map<MarketKey, BinaryCalibrationSample[]>([
    ['OVER_15', []],
    ['OVER_25', []],
    ['OVER_35', []],
    ['BTTS_YES', []],
    ['DOUBLE_CHANCE_1X', []],
    ['DOUBLE_CHANCE_X2', []],
    ['HOME_UNDER_25', []],
    ['AWAY_UNDER_25', []],
    ['HOME_WIN', []],
    ['AWAY_WIN', []],
  ]);

  const preEvalCandidateCount = Math.max(0, warmupCount - calStart);
  const maxCalSamples = options?.maxCalSamples ?? (runtimeConstraints.isLowMemoryMode ? 240 : 450);
  const calStride = preEvalCandidateCount > maxCalSamples ? preEvalCandidateCount / maxCalSamples : 1;
  const calIndexSet = new Set<number>();
  if (preEvalCandidateCount >= 40) {
    for (let k = 0; k < Math.min(maxCalSamples, preEvalCandidateCount); k++) {
      calIndexSet.add(Math.min(warmupCount - 1, calStart + Math.floor(k * calStride)));
    }
  }

  const calEloStep = skipEval ? 140 : 80;
  const calRuleStep = skipEval ? 350 : 220;

  let preCursor = calStart;
  while (preCursor < warmupCount) {
    const batchDate = normalizeDateStr(validSorted[preCursor].matchDate);
    let batchEnd = preCursor + 1;
    while (batchEnd < warmupCount && normalizeDateStr(validSorted[batchEnd].matchDate) === batchDate) {
      batchEnd++;
    }

    let hasCalInBatch = false;
    for (let idx = preCursor; idx < batchEnd; idx++) {
      if (calIndexSet.has(idx)) {
        hasCalInBatch = true;
        break;
      }
    }

    if (hasCalInBatch) {
      const calRefMs = parseDateMsNoon(batchDate);
      if (priorMatches.length - lastEloRefreshCount >= calEloStep) {
        causalEloMap = ApexEngine.computeAugmentedEloRatings(
          validSorted,
          volFn,
          Number.isFinite(calRefMs) ? calRefMs : undefined,
          batchDate ? { beforeDateStr: batchDate } : undefined
        );
        lastEloRefreshCount = priorMatches.length;
      }
      if (useLeagueRules && priorMatches.length - lastRuleRefreshCount >= calRuleStep) {
        causalRuleLookup = buildLeagueRuleLookup(learnLeagueRules(priorMatches, { volatilityRecords }));
        lastRuleRefreshCount = priorMatches.length;
      }

      for (let idx = preCursor; idx < batchEnd; idx++) {
        if (!calIndexSet.has(idx)) continue;
        const m = validSorted[idx];
        const lKey = cleanStr(m.leagueName || m.div);
        const divKey = cleanStr(m.div);
        const leagueHist = leaguePriorIndex.get(divKey) || leaguePriorIndex.get(lKey) || [];
        const resolvedVol = resolveLeagueVolatility(volatilityLookup, m.div, m.leagueName);
        const activeRuleForCal = useLeagueRules
          ? resolveLeagueRule(causalRuleLookup, m.div, m.leagueName)
          : buildNeutralBaselineRule(m.div, m.leagueName);
        const { prediction } = ApexEngine.predictMatch(
          m.homeTeam,
          m.awayTeam,
          leagueHist,
          settings,
          null,
          validSorted,
          undefined,
          null,
          causalEloMap,
          null,
          {
            leagueId: resolvedVol.record?.league_id || m.div || 'DEFAULT',
            leagueName: resolvedVol.record?.league_name || m.leagueName || m.div,
            volatilityCoefficient: resolvedVol.volatilityCoefficient,
            temperatureAlpha: resolvedVol.temperatureAlpha,
            isFallback: resolvedVol.isFallback,
            leagueRule: activeRuleForCal,
          },
          null,
          {
            calibrationProfile: null,
            beforeDate: batchDate || undefined,
            leagueRule: activeRuleForCal,
            eloIsAlreadyCausal: true,
          }
        );

        const pSum = prediction.homeWinProb + prediction.drawProb + prediction.awayWinProb || 1;
        calOneX2Samples.push({
          pHome: prediction.homeWinProb / pSum,
          pDraw: prediction.drawProb / pSum,
          pAway: prediction.awayWinProb / pSum,
          actual: m.ftr,
        });
        const tot = m.fthg + m.ftag;
        calBinaryMap.get('OVER_15')!.push({ prob: prediction.over15Prob, actual: tot >= 2 ? 1 : 0 });
        calBinaryMap.get('OVER_25')!.push({ prob: prediction.over25Prob, actual: tot >= 3 ? 1 : 0 });
        calBinaryMap.get('OVER_35')!.push({ prob: prediction.over35Prob, actual: tot >= 4 ? 1 : 0 });
        calBinaryMap.get('BTTS_YES')!.push({ prob: prediction.bttsProb, actual: m.fthg > 0 && m.ftag > 0 ? 1 : 0 });
        const normH = prediction.homeWinProb / pSum;
        const normD = prediction.drawProb / pSum;
        const normA = prediction.awayWinProb / pSum;
        calBinaryMap.get('HOME_WIN')!.push({ prob: normH, actual: m.ftr === 'H' ? 1 : 0 });
        calBinaryMap.get('AWAY_WIN')!.push({ prob: normA, actual: m.ftr === 'A' ? 1 : 0 });
        calBinaryMap.get('DOUBLE_CHANCE_1X')!.push({ prob: Math.min(0.99, normH + normD), actual: m.ftr !== 'A' ? 1 : 0 });
        calBinaryMap.get('DOUBLE_CHANCE_X2')!.push({ prob: Math.min(0.99, normD + normA), actual: m.ftr !== 'H' ? 1 : 0 });
        const mat = prediction.probabilityMatrix;
        if (mat && mat.length > 0) {
          let hOver25 = 0;
          let aOver25 = 0;
          for (let h = 0; h < mat.length; h++) {
            const row = mat[h];
            for (let a = 0; a < row.length; a++) {
              const p = row[a] || 0;
              if (h >= 3) hOver25 += p;
              if (a >= 3) aOver25 += p;
            }
          }
          calBinaryMap.get('HOME_UNDER_25')!.push({ prob: Math.max(0.01, Math.min(0.99, 1 - hOver25)), actual: m.fthg <= 2 ? 1 : 0 });
          calBinaryMap.get('AWAY_UNDER_25')!.push({ prob: Math.max(0.01, Math.min(0.99, 1 - aOver25)), actual: m.ftag <= 2 ? 1 : 0 });
        }
      }
    }

    for (let idx = preCursor; idx < batchEnd; idx++) {
      const m = validSorted[idx];
      priorMatches.push(m);
      registerMatchToLeagueIndex(m);
    }
    preCursor = batchEnd;
  }

  const causalCalibrationProfile =
    calOneX2Samples.length >= 40
      ? fitCalibrationProfileWithHoldout(calOneX2Samples, calBinaryMap, `${modelVersion}_platt_v2`, 'STATS_ONLY', 0.25)
      : null;

  if (skipEval) {
    priorMatches.length = 0;
    leaguePriorIndex.clear();
    calOneX2Samples.length = 0;
    calBinaryMap.clear();
    if (runtimeConstraints.isLowMemoryMode && typeof global.gc === 'function') {
      global.gc();
    }
    const emptyTier = computeTierMetrics([]);
    return {
      modelVersion,
      createdAt: new Date().toISOString(),
      totalUniverseMatches: nTotal,
      warmupMatches: warmupCount,
      evaluatedMatches: 0,
      calibrationProfile: causalCalibrationProfile,
      oneX2: {
        ...emptyTier,
        hitRate: 0,
        predictedAvg: { home: 0, draw: 0, away: 0 },
        actualRate: { home: 0, draw: 0, away: 0 },
        bias: { home: 0, draw: 0, away: 0 },
      },
      binaryMarkets: [],
      overUnderAudit: {
        lines: [],
        primaryOuTipCount: 0,
        primaryOuTipWon: 0,
        primaryOuTipHitRate: 0,
        categoryPickCount: 0,
        categoryPickWon: 0,
        categoryPickHitRate: 0,
        categoryPickWithOddsCount: 0,
        categoryPickFlatRoiPct: 0,
      },
      tipPerformance: {
        overallCount: 0,
        overallWon: 0,
        overallHitRate: 0,
        byConfidenceTier: [],
        byConvictionTier: [],
        gatedTipPerformance: {
          actionableCount: 0,
          actionableWon: 0,
          actionableHitRate: 0,
          eliteCount: 0,
          eliteWon: 0,
          eliteHitRate: 0,
          abstainedCount: 0,
          coverageRate: 0,
        },
        bySampleDepth: [],
        byCategory: [],
      },
    };
  }

  const evalInitCutoff = warmupCount < nTotal ? normalizeDateStr(validSorted[warmupCount].matchDate) : '';
  const evalInitRefMs = priorMatches.length > 0
    ? parseDateMsNoon(priorMatches[priorMatches.length - 1].matchDate)
    : undefined;
  causalEloMap = ApexEngine.computeAugmentedEloRatings(
    validSorted,
    volFn,
    evalInitRefMs,
    evalInitCutoff ? { beforeDateStr: evalInitCutoff } : undefined
  );
  if (useLeagueRules) {
    causalRuleLookup = buildLeagueRuleLookup(learnLeagueRules(priorMatches, { volatilityRecords }));
  }
  lastEloRefreshCount = priorMatches.length;
  lastRuleRefreshCount = priorMatches.length;

  const oneX2Samples: VolatilityEvaluationSample[] = [];
  // #7 measurement: eval date per 1X2 sample, for the tuning hold-out split.
  const oneX2SampleDates: string[] = [];
  let oneX2Hits = 0;
  let sumPredH = 0;
  let sumPredD = 0;
  let sumPredA = 0;
  let actH = 0;
  let actD = 0;
  let actA = 0;

  const trackedBinaryKeys: MarketKey[] = [
    'OVER_15',
    'UNDER_15',
    'OVER_25',
    'UNDER_25',
    'OVER_35',
    'UNDER_35',
    'BTTS_YES',
    'DOUBLE_CHANCE_1X',
    'COMBO_1X_OVER_15',
  ];
  const OU_LINE_KEYS: MarketKey[] = ['OVER_15', 'UNDER_15', 'OVER_25', 'UNDER_25', 'OVER_35', 'UNDER_35'];
  const binarySamplesMap = new Map<MarketKey, BinarySample[]>(
    trackedBinaryKeys.map((k) => [k, []])
  );

  const tipBucketItems: Array<{ prob: number; won: boolean }> = [];
  const tipConvictionItems: Array<{ tier: ConvictionTier; prob: number; won: boolean }> = [];
  const categoryCounters = new Map<string, { count: number; won: number }>();
  const depthCounters: Record<'<4_matches' | '4_5_matches' | '>=6_matches', { samples: VolatilityEvaluationSample[]; won: number; count: number }> = {
    '<4_matches': { samples: [], won: 0, count: 0 },
    '4_5_matches': { samples: [], won: 0, count: 0 },
    '>=6_matches': { samples: [], won: 0, count: 0 },
  };
  let tipWon = 0;
  let tipCount = 0;
  let ouPrimaryTipCount = 0;
  let ouPrimaryTipWon = 0;
  let ouCategoryPickCount = 0;
  let ouCategoryPickWon = 0;

  let cursor = warmupCount;
  while (cursor < nTotal) {
    const batchDate = normalizeDateStr(validSorted[cursor].matchDate);
    let batchEnd = cursor + 1;
    while (batchEnd < nTotal && normalizeDateStr(validSorted[batchEnd].matchDate) === batchDate) {
      batchEnd++;
    }

    // Refresh Elo strictly from priorMatches every >= 45 new matches (maintaining causality)
    let hasEvalInBatch = false;
    for (let idx = cursor; idx < batchEnd; idx++) {
      if (evalIndexSet.has(idx)) {
        hasEvalInBatch = true;
        break;
      }
    }

    if (hasEvalInBatch) {
      const evalRefMs = parseDateMsNoon(batchDate);
      if (priorMatches.length - lastEloRefreshCount >= 60) {
        causalEloMap = ApexEngine.computeAugmentedEloRatings(
          validSorted,
          volFn,
          Number.isFinite(evalRefMs) ? evalRefMs : undefined,
          batchDate ? { beforeDateStr: batchDate } : undefined
        );
        lastEloRefreshCount = priorMatches.length;
      }
      if (useLeagueRules && priorMatches.length - lastRuleRefreshCount >= 220) {
        causalRuleLookup = buildLeagueRuleLookup(learnLeagueRules(priorMatches, { volatilityRecords }));
        lastRuleRefreshCount = priorMatches.length;
      }

      for (let idx = cursor; idx < batchEnd; idx++) {
        if (!evalIndexSet.has(idx)) continue;
        const m = validSorted[idx];
        const lKey = cleanStr(m.leagueName || m.div);
        const divKey = cleanStr(m.div);
        const leagueHist = leaguePriorIndex.get(divKey) || leaguePriorIndex.get(lKey) || [];
        const compCtx = { div: m.div, leagueName: m.leagueName };

        let homePriorCount = 0;
        for (const hm of getTeamHistoricalMatches(m.homeTeam, validSorted, compCtx)) {
          if (!batchDate || !hm.matchDate || normalizeDateStr(hm.matchDate) < batchDate) homePriorCount++;
        }
        let awayPriorCount = 0;
        for (const am of getTeamHistoricalMatches(m.awayTeam, validSorted, compCtx)) {
          if (!batchDate || !am.matchDate || normalizeDateStr(am.matchDate) < batchDate) awayPriorCount++;
        }
        const minTeamHistory = Math.min(homePriorCount, awayPriorCount);
        const depthBucketKey: '<4_matches' | '4_5_matches' | '>=6_matches' =
          minTeamHistory < 4 ? '<4_matches' : minTeamHistory < 6 ? '4_5_matches' : '>=6_matches';

        const resolvedVol = resolveLeagueVolatility(volatilityLookup, m.div, m.leagueName);
        const activeRuleForEval = useLeagueRules
          ? resolveLeagueRule(causalRuleLookup, m.div, m.leagueName)
          : buildNeutralBaselineRule(m.div, m.leagueName);
        const { prediction } = ApexEngine.predictMatch(
          m.homeTeam,
          m.awayTeam,
          leagueHist,
          settings,
          null,
          validSorted,
          undefined,
          null,
          causalEloMap,
          null,
          {
            leagueId: resolvedVol.record?.league_id || m.div || 'DEFAULT',
            leagueName: resolvedVol.record?.league_name || m.leagueName || m.div,
            volatilityCoefficient: resolvedVol.volatilityCoefficient,
            temperatureAlpha: resolvedVol.temperatureAlpha,
            isFallback: resolvedVol.isFallback,
            leagueRule: activeRuleForEval,
          },
          null,
          {
            calibrationProfile: causalCalibrationProfile,
            effectiveMinDepth: minTeamHistory,
            beforeDate: batchDate || undefined,
            leagueRule: activeRuleForEval,
            eloIsAlreadyCausal: true,
          }
        );

        const { markets, mostLikelyOutcome } = ApexEngine.calculateMarkets(
          prediction,
          settings,
          m.homeTeam,
          m.awayTeam,
          null,
          { effectiveMinDepth: minTeamHistory, leagueRule: activeRuleForEval }
        );

        const pSum = prediction.homeWinProb + prediction.drawProb + prediction.awayWinProb || 1;
        const pH = prediction.homeWinProb / pSum;
        const pD = prediction.drawProb / pSum;
        const pA = prediction.awayWinProb / pSum;

        const volSample: VolatilityEvaluationSample = {
          leagueId: String(m.div || 'DEFAULT'),
          leagueName: String(m.leagueName || m.div || 'DEFAULT'),
          actual: m.ftr,
          pHome: pH,
          pDraw: pD,
          pAway: pA,
        };
        oneX2Samples.push(volSample);
        oneX2SampleDates.push(batchDate);
        depthCounters[depthBucketKey].samples.push(volSample);

        const predPick: 'H' | 'D' | 'A' = pH >= pD && pH >= pA ? 'H' : pA >= pD ? 'A' : 'D';
        if (predPick === m.ftr) oneX2Hits++;

        sumPredH += pH;
        sumPredD += pD;
        sumPredA += pA;
        if (m.ftr === 'H') actH++;
        else if (m.ftr === 'D') actD++;
        else actA++;

        const marketMap = new Map<string, number>();
        for (const mkOpt of markets) {
          marketMap.set(mkOpt.key, mkOpt.probability);
        }
        if (!marketMap.has('UNDER_15')) marketMap.set('UNDER_15', Math.max(0.01, Math.min(0.99, 1 - prediction.over15Prob)));
        if (!marketMap.has('UNDER_25')) marketMap.set('UNDER_25', Math.max(0.01, Math.min(0.99, 1 - prediction.over25Prob)));
        if (!marketMap.has('UNDER_35')) marketMap.set('UNDER_35', Math.max(0.01, Math.min(0.99, 1 - prediction.over35Prob)));
        for (const mk of trackedBinaryKeys) {
          const prob = marketMap.get(mk);
          if (typeof prob === 'number' && Number.isFinite(prob)) {
            const out = evaluateMarketOutcome(mk, m.fthg, m.ftag);
            if (out === 'WON' || out === 'LOST') {
              binarySamplesMap.get(mk)!.push({ prob, actual: out === 'WON' ? 1 : 0 });
            }
          }
        }

        let bestOuKey: MarketKey | null = null;
        let bestOuScore = -Infinity;
        for (const ouKey of OU_LINE_KEYS) {
          const prob = marketMap.get(ouKey);
          if (typeof prob !== 'number' || !Number.isFinite(prob) || prob < 0.56) continue;
          const s = scoreOverUnderCandidate(ouKey, prob, undefined, null);
          if (s > bestOuScore) {
            bestOuScore = s;
            bestOuKey = ouKey;
          }
        }
        if (bestOuKey) {
          const ouOut = evaluateMarketOutcome(bestOuKey, m.fthg, m.ftag);
          if (ouOut === 'WON' || ouOut === 'LOST') {
            ouCategoryPickCount++;
            if (ouOut === 'WON') ouCategoryPickWon++;
          }
        }

        if (mostLikelyOutcome?.marketKey) {
          const tipOut = evaluateMarketOutcome(mostLikelyOutcome.marketKey, m.fthg, m.ftag);
          if (tipOut === 'WON' || tipOut === 'LOST') {
            const won = tipOut === 'WON';
            const tier: ConvictionTier = mostLikelyOutcome.convictionTier || 'MEDIUM';
            tipCount++;
            if (won) tipWon++;
            tipBucketItems.push({ prob: mostLikelyOutcome.probability, won });
            tipConvictionItems.push({ tier, prob: mostLikelyOutcome.probability, won });
            depthCounters[depthBucketKey].count++;
            if (won) depthCounters[depthBucketKey].won++;

            const cat = getHistoryMarketCategory(mostLikelyOutcome.marketKey);
            const cur = categoryCounters.get(cat) || { count: 0, won: 0 };
            cur.count++;
            if (won) cur.won++;
            categoryCounters.set(cat, cur);

            if (cat === 'OVER_UNDER') {
              ouPrimaryTipCount++;
              if (won) ouPrimaryTipWon++;
            }
          }
        }
      }
    }

    // Advance causal window after the entire date batch completes
    for (let idx = cursor; idx < batchEnd; idx++) {
      const m = validSorted[idx];
      priorMatches.push(m);
      registerMatchToLeagueIndex(m);
    }

    cursor = batchEnd;
  }

  priorMatches.length = 0;
  leaguePriorIndex.clear();
  causalEloMap.clear();
  if (runtimeConstraints.isLowMemoryMode && typeof global.gc === 'function') {
    global.gc();
  }

  const oneX2Metrics = computeTierMetrics(oneX2Samples);
  const n1X2 = oneX2Samples.length || 1;
  const predAvgH = sumPredH / n1X2;
  const predAvgD = sumPredD / n1X2;
  const predAvgA = sumPredA / n1X2;
  const actRateH = actH / n1X2;
  const actRateD = actD / n1X2;
  const actRateA = actA / n1X2;

  const report: WalkForwardRealModelReport = {
    modelVersion,
    createdAt: new Date().toISOString(),
    totalUniverseMatches: nTotal,
    warmupMatches: warmupCount,
    evaluatedMatches: oneX2Samples.length,
    calibrationProfile: causalCalibrationProfile,
    oneX2: {
      ...oneX2Metrics,
      hitRate: oneX2Samples.length > 0 ? Number((oneX2Hits / oneX2Samples.length).toFixed(4)) : 0,
      predictedAvg: {
        home: Number(predAvgH.toFixed(4)),
        draw: Number(predAvgD.toFixed(4)),
        away: Number(predAvgA.toFixed(4)),
      },
      actualRate: {
        home: Number(actRateH.toFixed(4)),
        draw: Number(actRateD.toFixed(4)),
        away: Number(actRateA.toFixed(4)),
      },
      bias: {
        home: Number((predAvgH - actRateH).toFixed(4)),
        draw: Number((predAvgD - actRateD).toFixed(4)),
        away: Number((predAvgA - actRateA).toFixed(4)),
      },
    },
    binaryMarkets: trackedBinaryKeys.map((mk) =>
      computeBinaryMarketStats(mk, binarySamplesMap.get(mk) || [])
    ),
    overUnderAudit: {
      lines: OU_LINE_KEYS.map((mk) =>
        computeBinaryMarketStats(mk, binarySamplesMap.get(mk) || [])
      ),
      primaryOuTipCount: ouPrimaryTipCount,
      primaryOuTipWon: ouPrimaryTipWon,
      primaryOuTipHitRate:
        ouPrimaryTipCount > 0 ? Number((ouPrimaryTipWon / ouPrimaryTipCount).toFixed(4)) : 0,
      categoryPickCount: ouCategoryPickCount,
      categoryPickWon: ouCategoryPickWon,
      categoryPickHitRate:
        ouCategoryPickCount > 0 ? Number((ouCategoryPickWon / ouCategoryPickCount).toFixed(4)) : 0,
      categoryPickWithOddsCount: 0,
      categoryPickFlatRoiPct: 0,
    },
    tipPerformance: {
      overallCount: tipCount,
      overallWon: tipWon,
      overallHitRate: tipCount > 0 ? Number((tipWon / tipCount).toFixed(4)) : 0,
      byConfidenceTier: summarizeConfidenceBuckets(tipBucketItems),
      ...summarizeConvictionTiers(tipConvictionItems),
      bySampleDepth: (['<4_matches', '4_5_matches', '>=6_matches'] as const).map((bucket) => {
        const d = depthCounters[bucket];
        const m = computeTierMetrics(d.samples);
        return {
          bucket,
          count: d.count,
          won: d.won,
          hitRate: d.count > 0 ? Number((d.won / d.count).toFixed(4)) : 0,
          oneX2LogLoss: m.logLoss,
        };
      }),
      byCategory: Array.from(categoryCounters.entries())
        .map(([category, v]) => ({
          category,
          count: v.count,
          won: v.won,
          hitRate: v.count > 0 ? Number((v.won / v.count).toFixed(4)) : 0,
        }))
        .sort((a, b) => b.count - a.count),
    },
  };

  // #7 measurement: tuning hold-out = last 3 months of the eval span.
  // No grid search ever touches it; report tuned vs hold-out separately.
  if (oneX2Samples.length > 0 && oneX2SampleDates.length === oneX2Samples.length) {
    const lastDateStr = oneX2SampleDates[oneX2SampleDates.length - 1];
    const lastMs = Date.parse(`${lastDateStr}T12:00:00Z`);
    if (Number.isFinite(lastMs)) {
      const d = new Date(lastMs);
      d.setUTCMonth(d.getUTCMonth() - 3);
      const holdoutStart = d.toISOString().slice(0, 10);
      const tuningSamples = oneX2Samples.filter((_, i) => oneX2SampleDates[i] < holdoutStart);
      const holdoutSamples = oneX2Samples.filter((_, i) => oneX2SampleDates[i] >= holdoutStart);
      if (tuningSamples.length > 0 && holdoutSamples.length > 0) {
        report.tuningHoldout = {
          startDate: holdoutStart,
          evaluatedMatches: holdoutSamples.length,
          tuningSpan: computeTierMetrics(tuningSamples),
          holdoutSpan: computeTierMetrics(holdoutSamples),
        };
      }
    }
  }

  if (useLeagueRules && options?.includeBaselineComparison && report.evaluatedMatches > 0) {
    const baseline = runRealModelWalkForwardBacktest(validSorted, {
      maxEvalMatches: options?.maxEvalMatches,
      warmupFraction: options?.warmupFraction,
      modelVersion: `${modelVersion}_baseline_cmp`,
      persist: false,
      useLeagueRules: false,
      includeBaselineComparison: false,
    });
    report.leagueRulesImpact = {
      baselineTipHitRate: baseline.tipPerformance.overallHitRate,
      ruleTipHitRate: report.tipPerformance.overallHitRate,
      tipHitDeltaPct: Number(((report.tipPerformance.overallHitRate - baseline.tipPerformance.overallHitRate) * 100).toFixed(2)),
      baselineActionableCount: baseline.tipPerformance.gatedTipPerformance.actionableCount,
      ruleActionableCount: report.tipPerformance.gatedTipPerformance.actionableCount,
      baselineActionableHitRate: baseline.tipPerformance.gatedTipPerformance.actionableHitRate,
      ruleActionableHitRate: report.tipPerformance.gatedTipPerformance.actionableHitRate,
      baselineOneX2LogLoss: baseline.oneX2.logLoss,
      ruleOneX2LogLoss: report.oneX2.logLoss,
      baselineEce: baseline.oneX2.ece,
      ruleEce: report.oneX2.ece,
    };
  }

  if (options?.persist !== false && isSqliteEnabled() && report.evaluatedMatches > 0) {
    db.saveModelBacktestReport({
      id: `wf_${modelVersion}_${Date.now()}`,
      scope: 'WALK_FORWARD_REAL',
      modelVersion,
      matchesEvaluated: report.evaluatedMatches,
      summary: report,
      createdAt: report.createdAt,
    });
  }

  return report;
}


/**
 * Fits a fresh out-of-sample CalibrationProfile from recent chronological history
 * and persists it into SQLite app_settings for live upcoming fixture predictions.
 */
export function recalibrateAndSaveLiveProfile(matchesOverride?: HistoricalMatch[]): CalibrationProfile | null {
  const report = runRealModelWalkForwardBacktest(matchesOverride, {
    maxCalSamples: runtimeConstraints.isLowMemoryMode ? 180 : 280,
    warmupFraction: 0.90,
    modelVersion: 'live_platt_fit',
    persist: false,
    skipEval: true,
  });
  const profile = report.calibrationProfile;
  if (profile && isSqliteEnabled()) {
    db.saveCalibrationProfile(profile);
  }
  return profile || null;
}

export async function recalibrateAndSaveLiveProfileAsync(
  matchesOverride?: HistoricalMatch[],
  hooks?: {
    onProgress?: (done: number, total: number) => void;
    shouldCancel?: () => boolean;
  }
): Promise<CalibrationProfile | null> {
  const rawUniverse = matchesOverride ?? ServerEngine.getUnifiedHistoricalUniverse();
  const validSorted = rawUniverse
    .filter(
      (m) =>
        m.homeTeam &&
        m.awayTeam &&
        Number.isFinite(m.fthg) &&
        Number.isFinite(m.ftag) &&
        !isSimulationLeague(m.div, m.leagueName, undefined, undefined, undefined, m.homeTeam, m.awayTeam)
    )
    .slice()
    .sort((a, b) => normalizeDateStr(a.matchDate).localeCompare(normalizeDateStr(b.matchDate)));

  const nTotal = validSorted.length;
  if (nTotal < 60) return null;

  const settings = db.getSettings() || { ...DEFAULT_ENGINE_SETTINGS };
  const volatilityRecords = db.getAllLeagueVolatilities();
  const volatilityLookup = buildLeagueVolatilityLookup(volatilityRecords);
  const volFn = (div?: string, lName?: string) =>
    resolveLeagueVolatility(volatilityLookup, div, lName).volatilityCoefficient;

  const warmupCount = Math.min(Math.max(40, Math.floor(nTotal * 0.90)), Math.max(0, nTotal - 20));
  const calStart = Math.min(350, Math.floor(warmupCount * 0.25));
  const priorMatches: HistoricalMatch[] = validSorted.slice(0, calStart);
  const calStartCutoff = warmupCount > calStart ? normalizeDateStr(validSorted[calStart].matchDate) : '';
  const initialEloRefMs = priorMatches.length > 0
    ? parseDateMsNoon(priorMatches[priorMatches.length - 1].matchDate)
    : undefined;
  let causalEloMap = ApexEngine.computeAugmentedEloRatings(
    validSorted,
    volFn,
    initialEloRefMs,
    calStartCutoff ? { beforeDateStr: calStartCutoff } : undefined
  );
  let causalRuleLookup: LeagueRuleLookup | null = buildLeagueRuleLookup(
    learnLeagueRules(priorMatches, { volatilityRecords })
  );
  let lastEloRefreshCount = priorMatches.length;
  let lastRuleRefreshCount = priorMatches.length;

  const leaguePriorIndex = new Map<string, HistoricalMatch[]>();
  const registerMatchToLeagueIndex = (m: HistoricalMatch) => {
    const keys = new Set<string>([cleanStr(m.div), cleanStr(m.leagueName || '')].filter(Boolean));
    for (const k of keys) {
      let arr = leaguePriorIndex.get(k);
      if (!arr) {
        arr = [];
        leaguePriorIndex.set(k, arr);
      }
      arr.push(m);
    }
  };
  for (const pm of priorMatches) registerMatchToLeagueIndex(pm);

  const calOneX2Samples: OneX2CalibrationSample[] = [];
  const calBinaryMap = new Map<MarketKey, BinaryCalibrationSample[]>([
    ['OVER_15', []],
    ['OVER_25', []],
    ['OVER_35', []],
    ['BTTS_YES', []],
    ['DOUBLE_CHANCE_1X', []],
    ['DOUBLE_CHANCE_X2', []],
    ['HOME_UNDER_25', []],
    ['AWAY_UNDER_25', []],
    ['HOME_WIN', []],
    ['AWAY_WIN', []],
  ]);

  const preEvalCandidateCount = Math.max(0, warmupCount - calStart);
  const maxCalSamples = runtimeConstraints.isLowMemoryMode ? 180 : 280;
  const calStride = preEvalCandidateCount > maxCalSamples ? preEvalCandidateCount / maxCalSamples : 1;
  const calIndexSet = new Set<number>();
  if (preEvalCandidateCount >= 40) {
    for (let k = 0; k < Math.min(maxCalSamples, preEvalCandidateCount); k++) {
      calIndexSet.add(Math.min(warmupCount - 1, calStart + Math.floor(k * calStride)));
    }
  }
  const totalSamplesTarget = calIndexSet.size;
  if (totalSamplesTarget < 40) return null;

  let processedSamples = 0;
  let sliceStartMs = Date.now();
  const yieldToLoop = () => new Promise<void>((r) => setImmediate(r));

  let preCursor = calStart;
  while (preCursor < warmupCount) {
    if (hooks?.shouldCancel?.()) break;
    const batchDate = normalizeDateStr(validSorted[preCursor].matchDate);
    let batchEnd = preCursor + 1;
    while (batchEnd < warmupCount && normalizeDateStr(validSorted[batchEnd].matchDate) === batchDate) {
      batchEnd++;
    }

    let hasCalInBatch = false;
    for (let idx = preCursor; idx < batchEnd; idx++) {
      if (calIndexSet.has(idx)) {
        hasCalInBatch = true;
        break;
      }
    }

    if (hasCalInBatch) {
      const calRefMs = parseDateMsNoon(batchDate);
      if (priorMatches.length - lastEloRefreshCount >= 140) {
        causalEloMap = ApexEngine.computeAugmentedEloRatings(
          validSorted,
          volFn,
          Number.isFinite(calRefMs) ? calRefMs : undefined,
          batchDate ? { beforeDateStr: batchDate } : undefined
        );
        lastEloRefreshCount = priorMatches.length;
        await yieldToLoop();
        sliceStartMs = Date.now();
      }
      if (priorMatches.length - lastRuleRefreshCount >= 350) {
        causalRuleLookup = buildLeagueRuleLookup(learnLeagueRules(priorMatches, { volatilityRecords }));
        lastRuleRefreshCount = priorMatches.length;
        await yieldToLoop();
        sliceStartMs = Date.now();
      }

      for (let idx = preCursor; idx < batchEnd; idx++) {
        if (!calIndexSet.has(idx)) continue;
        if (hooks?.shouldCancel?.()) break;
        const m = validSorted[idx];
        const lKey = cleanStr(m.leagueName || m.div);
        const divKey = cleanStr(m.div);
        const leagueHist = leaguePriorIndex.get(divKey) || leaguePriorIndex.get(lKey) || [];
        const resolvedVol = resolveLeagueVolatility(volatilityLookup, m.div, m.leagueName);
        const activeRuleForCal = resolveLeagueRule(causalRuleLookup, m.div, m.leagueName);
        const { prediction } = ApexEngine.predictMatch(
          m.homeTeam,
          m.awayTeam,
          leagueHist,
          settings,
          null,
          validSorted,
          undefined,
          null,
          causalEloMap,
          null,
          {
            leagueId: resolvedVol.record?.league_id || m.div || 'DEFAULT',
            leagueName: resolvedVol.record?.league_name || m.leagueName || m.div,
            volatilityCoefficient: resolvedVol.volatilityCoefficient,
            temperatureAlpha: resolvedVol.temperatureAlpha,
            isFallback: resolvedVol.isFallback,
            leagueRule: activeRuleForCal,
          },
          null,
          {
            calibrationProfile: null,
            beforeDate: batchDate || undefined,
            leagueRule: activeRuleForCal,
            eloIsAlreadyCausal: true,
          }
        );

        const pSum = prediction.homeWinProb + prediction.drawProb + prediction.awayWinProb || 1;
        calOneX2Samples.push({
          pHome: prediction.homeWinProb / pSum,
          pDraw: prediction.drawProb / pSum,
          pAway: prediction.awayWinProb / pSum,
          actual: m.ftr,
        });
        const tot = m.fthg + m.ftag;
        calBinaryMap.get('OVER_15')!.push({ prob: prediction.over15Prob, actual: tot >= 2 ? 1 : 0 });
        calBinaryMap.get('OVER_25')!.push({ prob: prediction.over25Prob, actual: tot >= 3 ? 1 : 0 });
        calBinaryMap.get('OVER_35')!.push({ prob: prediction.over35Prob, actual: tot >= 4 ? 1 : 0 });
        calBinaryMap.get('BTTS_YES')!.push({ prob: prediction.bttsProb, actual: m.fthg > 0 && m.ftag > 0 ? 1 : 0 });
        const normH = prediction.homeWinProb / pSum;
        const normD = prediction.drawProb / pSum;
        const normA = prediction.awayWinProb / pSum;
        calBinaryMap.get('HOME_WIN')!.push({ prob: normH, actual: m.ftr === 'H' ? 1 : 0 });
        calBinaryMap.get('AWAY_WIN')!.push({ prob: normA, actual: m.ftr === 'A' ? 1 : 0 });
        calBinaryMap.get('DOUBLE_CHANCE_1X')!.push({ prob: Math.min(0.99, normH + normD), actual: m.ftr !== 'A' ? 1 : 0 });
        calBinaryMap.get('DOUBLE_CHANCE_X2')!.push({ prob: Math.min(0.99, normD + normA), actual: m.ftr !== 'H' ? 1 : 0 });
        const mat = prediction.probabilityMatrix;
        if (mat && mat.length > 0) {
          let hOver25 = 0;
          let aOver25 = 0;
          for (let h = 0; h < mat.length; h++) {
            const row = mat[h];
            for (let a = 0; a < row.length; a++) {
              const p = row[a] || 0;
              if (h >= 3) hOver25 += p;
              if (a >= 3) aOver25 += p;
            }
          }
          calBinaryMap.get('HOME_UNDER_25')!.push({ prob: Math.max(0.01, Math.min(0.99, 1 - hOver25)), actual: m.fthg <= 2 ? 1 : 0 });
          calBinaryMap.get('AWAY_UNDER_25')!.push({ prob: Math.max(0.01, Math.min(0.99, 1 - aOver25)), actual: m.ftag <= 2 ? 1 : 0 });
        }

        processedSamples++;
        if (processedSamples % 12 === 0 || Date.now() - sliceStartMs >= 30) {
          hooks?.onProgress?.(processedSamples, totalSamplesTarget);
          await yieldToLoop();
          sliceStartMs = Date.now();
        }
      }
    }

    for (let idx = preCursor; idx < batchEnd; idx++) {
      const m = validSorted[idx];
      priorMatches.push(m);
      registerMatchToLeagueIndex(m);
    }
    preCursor = batchEnd;
  }

  validSorted.length = 0;
  priorMatches.length = 0;
  leaguePriorIndex.clear();
  causalRuleLookup = null;
  if (runtimeConstraints.isLowMemoryMode && typeof global.gc === 'function') {
    global.gc();
  }

  if (hooks?.shouldCancel?.() || calOneX2Samples.length < 40) return null;

  const profile = fitCalibrationProfileWithHoldout(
    calOneX2Samples,
    calBinaryMap,
    'live_platt_fit_platt_v2',
    'STATS_ONLY',
    0.25
  );
  calOneX2Samples.length = 0;
  calBinaryMap.clear();

  if (isSqliteEnabled()) {
    db.saveCalibrationProfile(profile);
  }
  return profile;
}

interface DedupMelbetRow {
  fixtureId: string;
  cleanId: string;
  league: string;
  leagueName: string;
  matchDate: string;
  homeTeam: string;
  awayTeam: string;
  homeScore: number;
  awayScore: number;
  marketOdds: ScrapedMarketOdds;
  predictedAtMs: number;
  isMbPrefix: boolean;
}

function collectDeduplicatedMelbetCalibrationRows(maxSamples: number): {
  sampled: DedupMelbetRow[];
  fullJsonStmt: any;
} {
  let upcomingOddsStmt: any = null;
  let oddsCacheStmt: any = null;
  let fullJsonStmt: any = null;
  try {
    upcomingOddsStmt = sqliteDb.prepare(
      `
      SELECT market_odds_json
      FROM upcoming_fixtures
      WHERE id IN (?, ?, ?, ?)
        OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?)
      LIMIT 1
      `
    );
  } catch {}
  try {
    oddsCacheStmt = sqliteDb.prepare(
      `
      SELECT odds_json
      FROM match_odds_cache
      WHERE fixture_id IN (?, ?, ?, ?, ?)
      LIMIT 1
      `
    );
  } catch {}
  try {
    fullJsonStmt = sqliteDb.prepare(
      `SELECT full_fixture_json FROM predictions WHERE fixture_id = ? LIMIT 1`
    );
  } catch {}

  const deduped: DedupMelbetRow[] = [];
  const cleanIdIndex = new Map<string, number>();
  const dateIndexBuckets = new Map<string, number[]>();

  const shouldReplace = (existing: DedupMelbetRow, next: DedupMelbetRow): boolean => {
    if (next.isMbPrefix !== existing.isMbPrefix) return next.isMbPrefix;
    return next.predictedAtMs > existing.predictedAtMs;
  };

  try {
    const iter = sqliteDb
      .prepare(
        `
        SELECT fixture_id, league, league_name, match_date, home_team, away_team,
               home_score, away_score, predicted_at
        FROM predictions
        WHERE home_score IS NOT NULL AND away_score IS NOT NULL
        ORDER BY match_date DESC, predicted_at DESC
      `
      )
      .iterate() as IterableIterator<{
        fixture_id: string;
        league: string;
        league_name: string;
        match_date: string;
        home_team: string;
        away_team: string;
        home_score: number | null;
        away_score: number | null;
        predicted_at: string | null;
      }>;

    // Limit raw SQL scan to at most 1800 newest settled rows so memory & deduplication stay instant
    const MAX_SCAN_ROWS = Math.max(maxSamples * 4, 1200);
    let scanned = 0;

    for (const r of iter) {
      if (scanned++ >= MAX_SCAN_ROWS && deduped.length >= maxSamples) break;
      const homeTeam = String(r.home_team || '').trim();
      const awayTeam = String(r.away_team || '').trim();
      if (!homeTeam || !awayTeam) continue;
      if (isSimulationLeague(r.league, r.league_name, undefined, undefined, undefined, homeTeam, awayTeam)) {
        continue;
      }

      const homeScore = Number(r.home_score);
      const awayScore = Number(r.away_score);
      if (!Number.isFinite(homeScore) || !Number.isFinite(awayScore)) continue;

      const fixtureId = String(r.fixture_id || '').trim();
      const cleanId = cleanFixtureId(fixtureId);
      const normDate = normalizeDateStr(r.match_date);

      let mo: ScrapedMarketOdds | undefined;
      if (upcomingOddsStmt) {
        try {
          const uRow = upcomingOddsStmt.get(
            fixtureId,
            cleanId,
            `fs_${cleanId}`,
            `mb_${cleanId}`,
            homeTeam,
            awayTeam,
            normDate
          ) as { market_odds_json?: string } | undefined;
          if (uRow?.market_odds_json) {
            const parsed = JSON.parse(uRow.market_odds_json) as ScrapedMarketOdds;
            if (parsed?.provider === 'MELBET') mo = parsed;
          }
        } catch {}
      }
      if (!mo && oddsCacheStmt) {
        try {
          const cRow = oddsCacheStmt.get(
            cleanId,
            fixtureId,
            `fs_${cleanId}`,
            `mb_${cleanId}`,
            `hist_${cleanId}`
          ) as { odds_json?: string } | undefined;
          if (cRow?.odds_json) {
            const parsed = JSON.parse(cRow.odds_json) as ScrapedMarketOdds;
            if (parsed?.provider === 'MELBET') mo = parsed;
          }
        } catch {}
      }
      if (!mo && fullJsonStmt) {
        try {
          const fRow = fullJsonStmt.get(fixtureId) as { full_fixture_json?: string | null } | undefined;
          if (fRow?.full_fixture_json) {
            const parsedFull = JSON.parse(fRow.full_fixture_json);
            if (parsedFull?.marketOdds?.provider === 'MELBET') {
              mo = parsedFull.marketOdds as ScrapedMarketOdds;
            }
          }
        } catch {}
      }
      if (!mo || mo.provider !== 'MELBET') continue;

      const cand: DedupMelbetRow = {
        fixtureId,
        cleanId,
        league: String(r.league || 'ALL'),
        leagueName: String(r.league_name || r.league || 'ALL'),
        matchDate: normDate,
        homeTeam,
        awayTeam,
        homeScore,
        awayScore,
        marketOdds: mo,
        predictedAtMs: r.predicted_at ? Date.parse(r.predicted_at) || 0 : 0,
        isMbPrefix: fixtureId.startsWith('mb_'),
      };

      // O(1) cleanId / same-date bucket lookup instead of O(N^2) full scan
      let matchIdx = cand.cleanId ? (cleanIdIndex.get(cand.cleanId) ?? -1) : -1;
      if (matchIdx === -1) {
        const sameDateIndices = dateIndexBuckets.get(cand.matchDate);
        if (sameDateIndices) {
          const candLeague = cleanStr(cand.leagueName || cand.league);
          for (let b = 0; b < sameDateIndices.length; b++) {
            const exIdx = sameDateIndices[b];
            const ex = deduped[exIdx];
            const crossSource = cand.isMbPrefix !== ex.isMbPrefix;
            const homeScoreVal = teamMatchScore(ex.homeTeam, cand.homeTeam);
            const awayScoreVal = teamMatchScore(ex.awayTeam, cand.awayTeam);
            if (crossSource) {
              if (homeScoreVal >= 82 && awayScoreVal >= 82) {
                matchIdx = exIdx;
                break;
              }
              if (
                ex.homeScore === cand.homeScore &&
                ex.awayScore === cand.awayScore &&
                homeScoreVal >= 72 &&
                awayScoreVal >= 72
              ) {
                matchIdx = exIdx;
                break;
              }
              continue;
            }
            const exLeague = cleanStr(ex.leagueName || ex.league);
            if (candLeague && exLeague && candLeague !== exLeague) continue;
            if (homeScoreVal >= 82 && awayScoreVal >= 82) {
              matchIdx = exIdx;
              break;
            }
          }
        }
      }

      if (matchIdx === -1) {
        const newIdx = deduped.length;
        deduped.push(cand);
        if (cand.cleanId) cleanIdIndex.set(cand.cleanId, newIdx);
        let bucket = dateIndexBuckets.get(cand.matchDate);
        if (!bucket) {
          bucket = [newIdx];
          dateIndexBuckets.set(cand.matchDate, bucket);
        } else {
          bucket.push(newIdx);
        }
      } else if (shouldReplace(deduped[matchIdx], cand)) {
        deduped[matchIdx] = cand;
        if (cand.cleanId) cleanIdIndex.set(cand.cleanId, matchIdx);
      }
    }
  } catch {
    return { sampled: [], fullJsonStmt };
  }

  cleanIdIndex.clear();
  dateIndexBuckets.clear();

  if (deduped.length < 60) {
    return { sampled: [], fullJsonStmt };
  }

  deduped.sort((a, b) => a.matchDate.localeCompare(b.matchDate));
  if (deduped.length <= maxSamples) {
    return { sampled: deduped, fullJsonStmt };
  }

  const sampled: DedupMelbetRow[] = [];
  const stride = deduped.length / maxSamples;
  for (let i = 0; i < maxSamples; i++) {
    sampled.push(deduped[Math.min(deduped.length - 1, Math.floor(i * stride))]);
  }
  deduped.length = 0;
  return { sampled, fullJsonStmt };
}

function buildSortedOddsCalHistory(allMatches: HistoricalMatch[]): {
  validSorted: HistoricalMatch[];
  validDates: string[];
  leagueLookupIndex: Map<string, HistoricalMatch[]>;
} {
  const validRaw: HistoricalMatch[] = [];
  const normArr: string[] = [];
  for (let i = 0; i < allMatches.length; i++) {
    const m = allMatches[i];
    if (!m || !m.matchDate || !Number.isFinite(m.fthg) || !Number.isFinite(m.ftag)) continue;
    validRaw.push(m);
    normArr.push(normalizeDateStr(m.matchDate));
  }
  const idxOrder = new Int32Array(validRaw.length);
  for (let i = 0; i < validRaw.length; i++) idxOrder[i] = i;
  idxOrder.sort((ia, ib) => (normArr[ia] < normArr[ib] ? -1 : normArr[ia] > normArr[ib] ? 1 : 0));

  const validSorted: HistoricalMatch[] = new Array(validRaw.length);
  const validDates: string[] = new Array(validRaw.length);
  const leagueLookupIndex = new Map<string, HistoricalMatch[]>();
  for (let i = 0; i < idxOrder.length; i++) {
    const m = validRaw[idxOrder[i]];
    validSorted[i] = m;
    validDates[i] = normArr[idxOrder[i]];
    const dKey = (m.div || '').trim().toLowerCase();
    const lKey = (m.leagueName || m.div || '').trim().toLowerCase();
    if (dKey) {
      let arr = leagueLookupIndex.get(dKey);
      if (!arr) {
        arr = [];
        leagueLookupIndex.set(dKey, arr);
      }
      arr.push(m);
    }
    if (lKey && lKey !== dKey) {
      let arr = leagueLookupIndex.get(lKey);
      if (!arr) {
        arr = [];
        leagueLookupIndex.set(lKey, arr);
      }
      arr.push(m);
    }
  }
  normArr.length = 0;
  validRaw.length = 0;
  return { validSorted, validDates, leagueLookupIndex };
}

function loadRowH2HForCalibration(row: DedupMelbetRow, fullJsonStmt: any): any {
  const cached = db.getPredictionMeasurement(row.fixtureId, row.homeTeam, row.awayTeam, {
    div: row.league,
    leagueName: row.leagueName,
  });
  if (cached) return cached;
  if (!fullJsonStmt) return null;
  try {
    const fRow = fullJsonStmt.get(row.fixtureId) as { full_fixture_json?: string | null } | undefined;
    if (fRow?.full_fixture_json) {
      const parsed = JSON.parse(fRow.full_fixture_json);
      return parsed?.measurements?.h2h || parsed?.h2h || null;
    }
  } catch {}
  return null;
}

/**
 * Fits a separate ODDS_ANCHORED CalibrationProfile causally over deduplicated
 * settled predictions carrying Melbet odds. Requires >= 60 unique settled rows.
 */
export function recalibrateOddsAnchoredLiveProfile(
  matchesOverride?: HistoricalMatch[]
): CalibrationProfile | null {
  if (!isSqliteEnabled()) return null;

  const maxSamples = runtimeConstraints.isLowMemoryMode ? 180 : 280;
  const { sampled, fullJsonStmt } = collectDeduplicatedMelbetCalibrationRows(maxSamples);
  if (sampled.length < 60) {
    return null;
  }

  const allMatches = matchesOverride ?? db.getAllHistoricalMatches();
  const { validSorted, validDates, leagueLookupIndex } = buildSortedOddsCalHistory(allMatches);

  const settings = db.getSettings() || DEFAULT_ENGINE_SETTINGS;
  const volLookup = buildLeagueVolatilityLookup(db.getAllLeagueVolatilities());
  const ruleLookup = buildLeagueRuleLookup(db.getAllLeagueRules());
  const volFn = (div?: string, leagueName?: string): number =>
    resolveLeagueVolatility(volLookup, div, leagueName).volatilityCoefficient;

  let historyCursor = 0;
  let lastEloCount = -999;
  let causalEloMap: Map<string, number> | undefined;

  const oneX2Samples: OneX2CalibrationSample[] = [];
  const binarySamplesMap = new Map<MarketKey, BinaryCalibrationSample[]>();
  const pushBin = (mk: MarketKey, prob: number, actual: 0 | 1) => {
    const arr = binarySamplesMap.get(mk) || [];
    arr.push({ prob, actual });
    binarySamplesMap.set(mk, arr);
  };

  for (let i = 0; i < sampled.length; i++) {
    const row = sampled[i];
    while (historyCursor < validSorted.length && validDates[historyCursor] < row.matchDate) {
      historyCursor++;
    }

    if (historyCursor > 0 && (!causalEloMap || historyCursor - lastEloCount >= 120)) {
      const refMs = Date.parse(`${row.matchDate}T12:00:00Z`);
      causalEloMap = ApexEngine.computeAugmentedEloRatings(
        validSorted,
        volFn,
        Number.isFinite(refMs) ? refMs : undefined,
        { beforeDateStr: row.matchDate }
      );
      lastEloCount = historyCursor;
    }

    const leagueHist =
      leagueLookupIndex.get(row.league.trim().toLowerCase()) ||
      leagueLookupIndex.get(row.leagueName.trim().toLowerCase()) ||
      validSorted;
    const resolvedVol = resolveLeagueVolatility(volLookup, row.league, row.leagueName);
    const activeRule = resolveLeagueRule(ruleLookup, row.league, row.leagueName);
    const rowH2H = loadRowH2HForCalibration(row, fullJsonStmt);

    const { prediction } = ApexEngine.predictMatch(
      row.homeTeam,
      row.awayTeam,
      leagueHist,
      settings,
      rowH2H,
      validSorted,
      undefined,
      null,
      causalEloMap,
      { ...row.marketOdds },
      {
        leagueId: resolvedVol.record?.league_id || row.league || 'DEFAULT',
        leagueName: resolvedVol.record?.league_name || row.leagueName || row.league,
        volatilityCoefficient: resolvedVol.volatilityCoefficient,
        temperatureAlpha: resolvedVol.temperatureAlpha,
        dixonColesRho: resolvedVol.dixonColesRho,
        isFallback: resolvedVol.isFallback,
        leagueRule: activeRule,
      },
      null,
      {
        calibrationProfile: null,
        beforeDate: row.matchDate,
        excludeFixtureId: row.fixtureId || undefined,
        leagueRule: activeRule,
        eloIsAlreadyCausal: true,
      }
    );

    const actual1X2: 'H' | 'D' | 'A' =
      row.homeScore > row.awayScore ? 'H' : row.homeScore < row.awayScore ? 'A' : 'D';
    oneX2Samples.push({
      pHome: prediction.homeWinProb,
      pDraw: prediction.drawProb,
      pAway: prediction.awayWinProb,
      actual: actual1X2,
    });

    const totalGoals = row.homeScore + row.awayScore;
    pushBin('OVER_15', prediction.over15Prob, totalGoals > 1.5 ? 1 : 0);
    pushBin('OVER_25', prediction.over25Prob, totalGoals > 2.5 ? 1 : 0);
    pushBin('OVER_35', prediction.over35Prob, totalGoals > 3.5 ? 1 : 0);
    pushBin('BTTS_YES', prediction.bttsProb, row.homeScore > 0 && row.awayScore > 0 ? 1 : 0);
    pushBin('DOUBLE_CHANCE_1X', Math.min(0.99, prediction.homeWinProb + prediction.drawProb), actual1X2 !== 'A' ? 1 : 0);
    pushBin('DOUBLE_CHANCE_X2', Math.min(0.99, prediction.drawProb + prediction.awayWinProb), actual1X2 !== 'H' ? 1 : 0);
    pushBin('HOME_WIN', prediction.homeWinProb, actual1X2 === 'H' ? 1 : 0);
    pushBin('AWAY_WIN', prediction.awayWinProb, actual1X2 === 'A' ? 1 : 0);
  }

  sampled.length = 0;
  validSorted.length = 0;
  validDates.length = 0;
  leagueLookupIndex.clear();
  causalEloMap = undefined;
  shrinkSqliteMemory(false);
  if (runtimeConstraints.isLowMemoryMode && typeof global.gc === 'function') {
    global.gc();
  }

  const profile = fitCalibrationProfileWithHoldout(
    oneX2Samples,
    binarySamplesMap,
    'live_platt_odds_anchored_v2',
    'ODDS_ANCHORED'
  );
  db.saveOddsAnchoredCalibrationProfile(profile);
  return profile;
}

export async function recalibrateOddsAnchoredLiveProfileAsync(
  matchesOverride?: HistoricalMatch[],
  hooks?: {
    onProgress?: (done: number, total: number) => void;
    shouldCancel?: () => boolean;
  }
): Promise<CalibrationProfile | null> {
  if (!isSqliteEnabled()) return null;

  const maxSamples = runtimeConstraints.isLowMemoryMode ? 180 : 280;
  const { sampled, fullJsonStmt } = collectDeduplicatedMelbetCalibrationRows(maxSamples);
  if (sampled.length < 60 || hooks?.shouldCancel?.()) {
    return null;
  }

  const yieldToLoop = () => new Promise<void>((r) => setImmediate(r));
  await yieldToLoop();

  const allMatches = matchesOverride ?? db.getAllHistoricalMatches();
  const { validSorted, validDates, leagueLookupIndex } = buildSortedOddsCalHistory(allMatches);
  await yieldToLoop();

  const settings = db.getSettings() || DEFAULT_ENGINE_SETTINGS;
  const volLookup = buildLeagueVolatilityLookup(db.getAllLeagueVolatilities());
  const ruleLookup = buildLeagueRuleLookup(db.getAllLeagueRules());
  const volFn = (div?: string, leagueName?: string): number =>
    resolveLeagueVolatility(volLookup, div, leagueName).volatilityCoefficient;

  let historyCursor = 0;
  let lastEloCount = -999;
  let causalEloMap: Map<string, number> | undefined;

  const oneX2Samples: OneX2CalibrationSample[] = [];
  const binarySamplesMap = new Map<MarketKey, BinaryCalibrationSample[]>();
  const pushBin = (mk: MarketKey, prob: number, actual: 0 | 1) => {
    const arr = binarySamplesMap.get(mk) || [];
    arr.push({ prob, actual });
    binarySamplesMap.set(mk, arr);
  };

  let sliceStartMs = Date.now();
  for (let i = 0; i < sampled.length; i++) {
    if (hooks?.shouldCancel?.()) break;
    const row = sampled[i];
    while (historyCursor < validSorted.length && validDates[historyCursor] < row.matchDate) {
      historyCursor++;
    }

    if (historyCursor > 0 && (!causalEloMap || historyCursor - lastEloCount >= 120)) {
      const refMs = Date.parse(`${row.matchDate}T12:00:00Z`);
      causalEloMap = ApexEngine.computeAugmentedEloRatings(
        validSorted,
        volFn,
        Number.isFinite(refMs) ? refMs : undefined,
        { beforeDateStr: row.matchDate }
      );
      lastEloCount = historyCursor;
      await yieldToLoop();
      sliceStartMs = Date.now();
    }

    const leagueHist =
      leagueLookupIndex.get(row.league.trim().toLowerCase()) ||
      leagueLookupIndex.get(row.leagueName.trim().toLowerCase()) ||
      validSorted;
    const resolvedVol = resolveLeagueVolatility(volLookup, row.league, row.leagueName);
    const activeRule = resolveLeagueRule(ruleLookup, row.league, row.leagueName);
    const rowH2H = loadRowH2HForCalibration(row, fullJsonStmt);

    const { prediction } = ApexEngine.predictMatch(
      row.homeTeam,
      row.awayTeam,
      leagueHist,
      settings,
      rowH2H,
      validSorted,
      undefined,
      null,
      causalEloMap,
      { ...row.marketOdds },
      {
        leagueId: resolvedVol.record?.league_id || row.league || 'DEFAULT',
        leagueName: resolvedVol.record?.league_name || row.leagueName || row.league,
        volatilityCoefficient: resolvedVol.volatilityCoefficient,
        temperatureAlpha: resolvedVol.temperatureAlpha,
        dixonColesRho: resolvedVol.dixonColesRho,
        isFallback: resolvedVol.isFallback,
        leagueRule: activeRule,
      },
      null,
      {
        calibrationProfile: null,
        beforeDate: row.matchDate,
        excludeFixtureId: row.fixtureId || undefined,
        leagueRule: activeRule,
        eloIsAlreadyCausal: true,
      }
    );

    const actual1X2: 'H' | 'D' | 'A' =
      row.homeScore > row.awayScore ? 'H' : row.homeScore < row.awayScore ? 'A' : 'D';
    oneX2Samples.push({
      pHome: prediction.homeWinProb,
      pDraw: prediction.drawProb,
      pAway: prediction.awayWinProb,
      actual: actual1X2,
    });

    const totalGoals = row.homeScore + row.awayScore;
    pushBin('OVER_15', prediction.over15Prob, totalGoals > 1.5 ? 1 : 0);
    pushBin('OVER_25', prediction.over25Prob, totalGoals > 2.5 ? 1 : 0);
    pushBin('OVER_35', prediction.over35Prob, totalGoals > 3.5 ? 1 : 0);
    pushBin('BTTS_YES', prediction.bttsProb, row.homeScore > 0 && row.awayScore > 0 ? 1 : 0);
    pushBin('DOUBLE_CHANCE_1X', Math.min(0.99, prediction.homeWinProb + prediction.drawProb), actual1X2 !== 'A' ? 1 : 0);
    pushBin('DOUBLE_CHANCE_X2', Math.min(0.99, prediction.drawProb + prediction.awayWinProb), actual1X2 !== 'H' ? 1 : 0);
    pushBin('HOME_WIN', prediction.homeWinProb, actual1X2 === 'H' ? 1 : 0);
    pushBin('AWAY_WIN', prediction.awayWinProb, actual1X2 === 'A' ? 1 : 0);

    if ((i + 1) % 8 === 0 || Date.now() - sliceStartMs >= 30) {
      hooks?.onProgress?.(i + 1, sampled.length);
      await yieldToLoop();
      sliceStartMs = Date.now();
    }
  }

  const totalCollected = oneX2Samples.length;
  sampled.length = 0;
  validSorted.length = 0;
  validDates.length = 0;
  leagueLookupIndex.clear();
  causalEloMap = undefined;
  shrinkSqliteMemory(false);
  if (runtimeConstraints.isLowMemoryMode && typeof global.gc === 'function') {
    global.gc();
  }

  if (hooks?.shouldCancel?.() || totalCollected < 60) {
    return null;
  }

  const profile = fitCalibrationProfileWithHoldout(
    oneX2Samples,
    binarySamplesMap,
    'live_platt_odds_anchored_v2',
    'ODDS_ANCHORED'
  );
  db.saveOddsAnchoredCalibrationProfile(profile);
  return profile;
}



