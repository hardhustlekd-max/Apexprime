import { HistoryMarketCategory } from './marketEvaluator.js';

export type RangeScope = 'ACTIONABLE' | 'HIGH_CONFIDENCE' | 'FULL';
export type BinWidth = '10' | '5';
export type PredictionScope = 'ALL_GENERAL' | 'TOP_RECOMMENDED';

export interface CalibrationPredictionInput {
  marketCategory: Exclude<HistoryMarketCategory, 'ALL'>;
  probability: number;
  melbetOdds?: number;
  outcome: 'WON' | 'LOST' | 'VOID';
}

export interface CategoryBucketStats {
  count: number;
  won: number;
  lost: number;
  hitRate: number;
}

export interface ComputedCalibrationBucket<T extends CalibrationPredictionInput = CalibrationPredictionInput> {
  id: string;
  minProb: number;
  maxProb: number;
  rangeLabel: string;
  shortLabel: string;
  sampleCount: number;
  wonCount: number;
  lostCount: number;
  voidCount: number;
  settledCount: number;
  actualHitRate: number;
  avgPredictedProb: number;
  calibrationDelta: number;
  calibrationTone: 'success' | 'accent' | 'warning' | 'danger' | 'default';
  statusLabel: string;
  shortStatusLabel: string;
  oddsSampleCount: number;
  avgOdds: number;
  flatProfitUnits: number;
  flatRoiPct: number;
  predictions: T[];
  byCategory: Record<Exclude<HistoryMarketCategory, 'ALL'>, CategoryBucketStats>;
}

export interface MacroCalibrationStats {
  totalPreds: number;
  totalWon: number;
  totalLost: number;
  totalSettled: number;
  overallHitRate: number;
  actionablePreds: number;
  actionableWon: number;
  actionableSettled: number;
  actionableHitRate: number;
  highConfPreds: number;
  highConfWon: number;
  highConfSettled: number;
  highConfHitRate: number;
  ecePct: number;
  brierScore: number;
  hasOddsData: boolean;
  bestCalibratedBand: string | null;
  bestCalibratedDelta: number | null;
  largestBand: string | null;
  largestBandCount: number;
}

export const CALIBRATION_CATEGORIES: Array<Exclude<HistoryMarketCategory, 'ALL'>> = [
  '1X2',
  'DOUBLE_CHANCE',
  'OVER_UNDER',
  'BTTS',
  'COMBOS',
  'TEAM_GOALS',
  'SPECIALS',
];

export function buildBucketDefinitions(
  binWidth: BinWidth,
  rangeScope: RangeScope
): Array<{ min: number; max: number; label: string; shortLabel: string }> {
  const stepPct = binWidth === '5' ? 5 : 10;
  const raw: Array<{ min: number; max: number; label: string; shortLabel: string }> = [];

  for (let maxPct = 100; maxPct > 0; maxPct -= stepPct) {
    const minPct = Math.max(0, maxPct - stepPct);
    const min = minPct / 100;
    const max = maxPct / 100;
    const upperLabel = maxPct === 100 ? '100%' : `${(maxPct - 0.1).toFixed(1)}%`;
    raw.push({
      min,
      max,
      label: `${minPct}–${upperLabel}`,
      shortLabel: `${minPct}–${maxPct}%`,
    });
  }

  return raw.filter((b) => {
    if (rangeScope === 'ACTIONABLE') return b.min >= 0.5;
    if (rangeScope === 'HIGH_CONFIDENCE') return b.min >= 0.7;
    return true;
  });
}

export function evaluateCalibrationStatus(
  settledCount: number,
  calibrationDelta: number
): {
  tone: 'success' | 'accent' | 'warning' | 'danger' | 'default';
  statusLabel: string;
  shortStatusLabel: string;
} {
  if (settledCount < 5) {
    return {
      tone: 'default',
      statusLabel: 'Insufficient sample',
      shortStatusLabel: 'Low sample',
    };
  }

  const absDelta = Math.abs(calibrationDelta);
  if (absDelta <= 3.0) {
    return {
      tone: 'success',
      statusLabel: 'Well calibrated',
      shortStatusLabel: 'Spot on',
    };
  }
  if (calibrationDelta > 3.0) {
    return {
      tone: 'accent',
      statusLabel: `Above target (+${calibrationDelta.toFixed(1)}%)`,
      shortStatusLabel: 'Above target',
    };
  }
  return {
    tone: calibrationDelta < -7.0 ? 'danger' : 'warning',
    statusLabel: `Below target (${calibrationDelta.toFixed(1)}%)`,
    shortStatusLabel: 'Below target',
  };
}

export function computeCalibrationBuckets<T extends CalibrationPredictionInput>(
  predictions: T[],
  binWidth: BinWidth,
  rangeScope: RangeScope
): ComputedCalibrationBucket<T>[] {
  const defs = buildBucketDefinitions(binWidth, rangeScope);
  const stepPct = binWidth === '5' ? 5 : 10;

  // Map bucket index by min percentage for O(1) placement
  const defIndexByMinPct = new Map<number, number>();
  const bucketState = defs.map((def, idx) => {
    defIndexByMinPct.set(Math.round(def.min * 100), idx);
    const byCat = {} as Record<Exclude<HistoryMarketCategory, 'ALL'>, CategoryBucketStats>;
    for (const cat of CALIBRATION_CATEGORIES) {
      byCat[cat] = { count: 0, won: 0, lost: 0, hitRate: 0 };
    }
    return {
      def,
      items: [] as T[],
      won: 0,
      lost: 0,
      voidCount: 0,
      sumProb: 0,
      oddsCount: 0,
      sumOdds: 0,
      profit: 0,
      byCat,
    };
  });

  for (const p of predictions) {
    if (!Number.isFinite(p.probability)) continue;
    const clampedPct = Math.min(100, Math.max(0, p.probability * 100));
    const bucketMinPct =
      clampedPct >= 100 ? 100 - stepPct : Math.floor(clampedPct / stepPct) * stepPct;
    const idx = defIndexByMinPct.get(bucketMinPct);
    if (idx === undefined) continue;

    const slot = bucketState[idx];
    slot.items.push(p);
    slot.sumProb += p.probability;

    if (p.outcome === 'WON') slot.won += 1;
    else if (p.outcome === 'LOST') slot.lost += 1;
    else if (p.outcome === 'VOID') slot.voidCount += 1;

    if (p.melbetOdds && p.melbetOdds > 1.0) {
      slot.oddsCount += 1;
      slot.sumOdds += p.melbetOdds;
      if (p.outcome === 'WON') slot.profit += p.melbetOdds - 1;
      else if (p.outcome === 'LOST') slot.profit -= 1;
    }

    const catSlot = slot.byCat[p.marketCategory];
    if (catSlot) {
      catSlot.count += 1;
      if (p.outcome === 'WON') catSlot.won += 1;
      else if (p.outcome === 'LOST') catSlot.lost += 1;
    }
  }

  return bucketState.map((s) => {
    for (const cat of CALIBRATION_CATEGORIES) {
      const catSlot = s.byCat[cat];
      const settledCat = catSlot.won + catSlot.lost;
      catSlot.hitRate = settledCat > 0 ? (catSlot.won / settledCat) * 100 : 0;
    }

    const settledCount = s.won + s.lost;
    const actualHitRate = settledCount > 0 ? (s.won / settledCount) * 100 : 0;
    const avgPredictedProb =
      s.items.length > 0 ? (s.sumProb / s.items.length) * 100 : ((s.def.min + s.def.max) / 2) * 100;
    const calibrationDelta = actualHitRate - avgPredictedProb;
    const { tone, statusLabel, shortStatusLabel } = evaluateCalibrationStatus(
      settledCount,
      calibrationDelta
    );

    return {
      id: `bucket_${Math.round(s.def.min * 100)}_${Math.round(s.def.max * 100)}`,
      minProb: s.def.min,
      maxProb: s.def.max,
      rangeLabel: s.def.label,
      shortLabel: s.def.shortLabel,
      sampleCount: s.items.length,
      wonCount: s.won,
      lostCount: s.lost,
      voidCount: s.voidCount,
      settledCount,
      actualHitRate,
      avgPredictedProb,
      calibrationDelta,
      calibrationTone: tone,
      statusLabel,
      shortStatusLabel,
      oddsSampleCount: s.oddsCount,
      avgOdds: s.oddsCount > 0 ? s.sumOdds / s.oddsCount : 0,
      flatProfitUnits: s.profit,
      flatRoiPct: s.oddsCount > 0 ? (s.profit / s.oddsCount) * 100 : 0,
      predictions: s.items,
      byCategory: s.byCat,
    };
  });
}

export function computeMacroCalibrationStats<T extends CalibrationPredictionInput>(
  buckets: ComputedCalibrationBucket<T>[]
): MacroCalibrationStats {
  let totalPreds = 0;
  let totalWon = 0;
  let totalLost = 0;
  let totalSettled = 0;
  let sumEce = 0;
  let totalEceWeight = 0;
  let brierSum = 0;
  let brierCount = 0;
  let hasOddsData = false;

  let actionablePreds = 0;
  let actionableWon = 0;
  let actionableSettled = 0;

  let highConfPreds = 0;
  let highConfWon = 0;
  let highConfSettled = 0;

  let bestCalibratedBand: string | null = null;
  let bestCalibratedDelta: number | null = null;
  let bestAbsDelta = Infinity;
  let largestBand: string | null = null;
  let largestBandCount = 0;

  for (const b of buckets) {
    totalPreds += b.sampleCount;
    totalWon += b.wonCount;
    totalLost += b.lostCount;
    totalSettled += b.settledCount;
    if (b.oddsSampleCount > 0) hasOddsData = true;

    if (b.settledCount > 0) {
      sumEce += Math.abs(b.actualHitRate - b.avgPredictedProb) * b.settledCount;
      totalEceWeight += b.settledCount;
    }

    if (b.settledCount >= 5) {
      const absDelta = Math.abs(b.calibrationDelta);
      if (absDelta < bestAbsDelta) {
        bestAbsDelta = absDelta;
        bestCalibratedBand = b.rangeLabel;
        bestCalibratedDelta = b.calibrationDelta;
      }
    }

    if (b.sampleCount > largestBandCount) {
      largestBandCount = b.sampleCount;
      largestBand = b.rangeLabel;
    }

    for (const p of b.predictions) {
      if (p.outcome === 'WON' || p.outcome === 'LOST') {
        const y = p.outcome === 'WON' ? 1 : 0;
        brierSum += (p.probability - y) ** 2;
        brierCount += 1;
      }
    }

    if (b.minProb >= 0.5) {
      actionablePreds += b.sampleCount;
      actionableWon += b.wonCount;
      actionableSettled += b.settledCount;
    }

    if (b.minProb >= 0.7) {
      highConfPreds += b.sampleCount;
      highConfWon += b.wonCount;
      highConfSettled += b.settledCount;
    }
  }

  return {
    totalPreds,
    totalWon,
    totalLost,
    totalSettled,
    overallHitRate: totalSettled > 0 ? (totalWon / totalSettled) * 100 : 0,
    actionablePreds,
    actionableWon,
    actionableSettled,
    actionableHitRate: actionableSettled > 0 ? (actionableWon / actionableSettled) * 100 : 0,
    highConfPreds,
    highConfWon,
    highConfSettled,
    highConfHitRate: highConfSettled > 0 ? (highConfWon / highConfSettled) * 100 : 0,
    ecePct: totalEceWeight > 0 ? sumEce / totalEceWeight : 0,
    brierScore: brierCount > 0 ? brierSum / brierCount : 0,
    hasOddsData,
    bestCalibratedBand,
    bestCalibratedDelta,
    largestBand,
    largestBandCount,
  };
}
