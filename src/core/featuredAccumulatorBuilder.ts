import {
  AccumulatorRegime,
  AccumulatorTier,
  cleanFixtureId,
  FeaturedAccumulatorGroupDTO,
  FeaturedAccumulatorLegItem,
  FeaturedMarketTier,
  Fixture,
  MarketOption,
  ScrapedMarketOdds,
} from './types.js';
import { matchesResolvedDateFilter, normalizeDateStr, resolveDateFilter } from './dateUtils.js';
import { powerDevig2Way, powerDevig3Way, powerDevigOdds } from './oddsMath.js';

export const PRECISION_TARGET_SLIP_PROB = 0.90;
export const VALUE_PRECISION_DEFAULT_MIN_EV = 0.005;
export const VALUE_PRECISION_TIER_A_MIN_PROB = 0.70;
export const VALUE_PRECISION_TIER_B_MIN_PROB = 0.72;
export const PRECISION_MAX_CONSENSUS_GAP = 0.06;
export const VALUE_MAX_CONSENSUS_GAP_UPPER = 0.135;
export const VALUE_MAX_CONSENSUS_GAP_LOWER = -0.10;
export const ADVERSE_STEAM_REJECT_THRESHOLD = -0.035;
export const PRECISION_MIN_COMPLETENESS_SCORE = 0.80;
export const PRECISION_MIN_MELBET_ODD = 1.05;
export const PRECISION_MAX_MELBET_ODD = 2.50;
export const MAX_FIXTURE_REUSE_SLIPS = 2;
export const FALLBACK_SINGLE_SIDED_OVERROUND = 1.088;

export type FeaturedMarketFamily = 'DOUBLE_CHANCE' | 'TEAM_UNDER' | 'ONE_X_TWO' | 'TOTAL_UNDER' | 'TOTAL_OVER';

/**
 * Unified Tier A Anchor markets (aligned with fragile-market rules: HOME_UNDER_15 / AWAY_UNDER_15 removed).
 */
export const FEATURED_TIER_A_MARKETS = new Set<string>([
  'DOUBLE_CHANCE_1X',
  'DOUBLE_CHANCE_X2',
  'HOME_UNDER_25',
  'AWAY_UNDER_25',
]);

/**
 * Controlled Tier B Secondary markets.
 * Includes OVER_15 (strong empirical 70-85% hit rate).
 * Quarantined: HOME_UNDER_15, AWAY_UNDER_15, HOME_OVER_05, AWAY_OVER_05, OVER_25+, UNDER_45, COMBO_*, BTTS_*, MULTIGOALS_*, handicaps.
 */
export const FEATURED_TIER_B_MARKETS = new Set<string>([
  'UNDER_35',
  'OVER_15',
  'HOME_WIN',
  'AWAY_WIN',
]);

export function classifyFeaturedMarketTier(marketKey: string): FeaturedMarketTier | null {
  const key = String(marketKey || '').trim().toUpperCase();
  if (FEATURED_TIER_A_MARKETS.has(key)) return 'A';
  if (FEATURED_TIER_B_MARKETS.has(key)) return 'B';
  return null;
}

export function classifyMarketFamily(marketKey: string): FeaturedMarketFamily {
  const key = String(marketKey || '').trim().toUpperCase();
  if (key.startsWith('DOUBLE_CHANCE_')) return 'DOUBLE_CHANCE';
  if (key.startsWith('HOME_UNDER_') || key.startsWith('AWAY_UNDER_')) return 'TEAM_UNDER';
  if (key === 'HOME_WIN' || key === 'AWAY_WIN' || key === 'DRAW') return 'ONE_X_TWO';
  if (key.startsWith('OVER_')) return 'TOTAL_OVER';
  return 'TOTAL_UNDER';
}

export function getTierRegime(tier: AccumulatorTier): AccumulatorRegime {
  if (
    tier === 'SAFE_TREBLE' ||
    tier === 'FOLD_5' ||
    tier === 'FOLD_10' ||
    tier === 'FOLD_15' ||
    tier === 'FOLD_20'
  ) {
    return 'VALUE_PRECISION';
  }
  return 'LEGACY';
}

/**
 * Resolves power-devigged fair market probability (vig removed) and estimated bookmaker overround.
 * Eliminates the naive 1/odds circular bias that overstated leg probabilities by 3-8 pp.
 */
export function resolveDeviggedMarketProb(
  marketKey: string,
  melbetOdd: number,
  oddsObj?: ScrapedMarketOdds | null
): { fairProb: number; overround: number; devigSource: 'POWER_3WAY' | 'POWER_2WAY' | 'POWER_DC' | 'FALLBACK_DISCOUNT' } {
  const key = String(marketKey || '').trim().toUpperCase();
  const rawImp = melbetOdd > 1.01 ? 1 / melbetOdd : 0;
  if (rawImp <= 0) {
    return { fairProb: 0, overround: 1.0, devigSource: 'FALLBACK_DISCOUNT' };
  }

  const byKey = oddsObj?.marketOddsByKey;
  if (oddsObj) {
    const hO = byKey?.HOME_WIN ?? oddsObj.homeOdds;
    const dO = byKey?.DRAW ?? oddsObj.drawOdds;
    const aO = byKey?.AWAY_WIN ?? oddsObj.awayOdds;

    if ((key === 'HOME_WIN' || key === 'DRAW' || key === 'AWAY_WIN') && hO && dO && aO && hO > 1.01 && dO > 1.01 && aO > 1.01) {
      const [ph, pd, pa] = powerDevig3Way(hO, dO, aO);
      const ovr = 1 / hO + 1 / dO + 1 / aO;
      const fair = key === 'HOME_WIN' ? ph : key === 'DRAW' ? pd : pa;
      if (fair && fair > 0) {
        return { fairProb: Number(fair.toFixed(4)), overround: Number(ovr.toFixed(4)), devigSource: 'POWER_3WAY' };
      }
    }

    if (key === 'DOUBLE_CHANCE_1X' || key === 'DOUBLE_CHANCE_X2') {
      if (hO && dO && aO && hO > 1.01 && dO > 1.01 && aO > 1.01) {
        const [ph, pd, pa] = powerDevig3Way(hO, dO, aO);
        const ovr = 1 / hO + 1 / dO + 1 / aO;
        if (ph && pd && pa) {
          const fair = Math.min(0.985, key === 'DOUBLE_CHANCE_1X' ? ph + pd : pd + pa);
          return { fairProb: Number(fair.toFixed(4)), overround: Number(ovr.toFixed(4)), devigSource: 'POWER_3WAY' };
        }
      }
      const dc1X = byKey?.DOUBLE_CHANCE_1X ?? oddsObj.dc1XOdds;
      const dc12 = byKey?.DOUBLE_CHANCE_12 ?? oddsObj.dc12Odds;
      const dcX2 = byKey?.DOUBLE_CHANCE_X2 ?? oddsObj.dcX2Odds;
      if (dc1X && dc12 && dcX2 && dc1X > 1.01 && dc12 > 1.01 && dcX2 > 1.01) {
        const imps = [1 / dc1X, 1 / dc12, 1 / dcX2];
        const sumImp = imps[0] + imps[1] + imps[2];
        const ovr = sumImp / 2;
        // 3 double-chance prices cover each 1X2 outcome twice, so fair probabilities sum to 2.0
        let fairProbs: number[];
        if (Math.abs(sumImp - 2.0) < 1e-4) {
          fairProbs = imps;
        } else {
          let lo = sumImp > 2.0 ? 1.0 : 0.25;
          let hi = sumImp > 2.0 ? 6.0 : 1.0;
          for (let iter = 0; iter < 40; iter++) {
            const mid = (lo + hi) * 0.5;
            const s = Math.pow(imps[0], mid) + Math.pow(imps[1], mid) + Math.pow(imps[2], mid);
            if (s > 2.0) lo = mid;
            else hi = mid;
          }
          const k = (lo + hi) * 0.5;
          fairProbs = imps.map((p) => Math.pow(p, k));
        }
        const idx = key === 'DOUBLE_CHANCE_1X' ? 0 : 2;
        if (fairProbs[idx] > 0) {
          return {
            fairProb: Number(Math.min(0.985, Math.max(0.01, fairProbs[idx])).toFixed(4)),
            overround: Number(Math.max(1.0, ovr).toFixed(4)),
            devigSource: 'POWER_DC',
          };
        }
      }
    }

    const pairMap: Record<string, [number | undefined, number | undefined]> = {
      UNDER_35: [byKey?.UNDER_35 ?? oddsObj.under35Odds, byKey?.OVER_35 ?? oddsObj.over35Odds],
      OVER_35: [byKey?.OVER_35 ?? oddsObj.over35Odds, byKey?.UNDER_35 ?? oddsObj.under35Odds],
      UNDER_25: [byKey?.UNDER_25 ?? oddsObj.under25Odds, byKey?.OVER_25 ?? oddsObj.over25Odds],
      OVER_25: [byKey?.OVER_25 ?? oddsObj.over25Odds, byKey?.UNDER_25 ?? oddsObj.under25Odds],
      UNDER_15: [byKey?.UNDER_15 ?? oddsObj.under15Odds, byKey?.OVER_15 ?? oddsObj.over15Odds],
      OVER_15: [byKey?.OVER_15 ?? oddsObj.over15Odds, byKey?.UNDER_15 ?? oddsObj.under15Odds],
      HOME_UNDER_25: [byKey?.HOME_UNDER_25, byKey?.HOME_OVER_25],
      AWAY_UNDER_25: [byKey?.AWAY_UNDER_25, byKey?.AWAY_OVER_25],
      HOME_UNDER_15: [byKey?.HOME_UNDER_15, byKey?.HOME_OVER_15],
      AWAY_UNDER_15: [byKey?.AWAY_UNDER_15, byKey?.AWAY_OVER_15],
    };
    const pair = pairMap[key];
    if (pair && pair[0] && pair[1] && pair[0] > 1.01 && pair[1] > 1.01) {
      const [pTarget] = powerDevig2Way(pair[0], pair[1]);
      if (pTarget && pTarget > 0) {
        const ovr = 1 / pair[0] + 1 / pair[1];
        return { fairProb: Number(pTarget.toFixed(4)), overround: Number(ovr.toFixed(4)), devigSource: 'POWER_2WAY' };
      }
    }
  }

  // Fallback when opposing line is missing: conservative discount using empirical average overround
  const fairFallback = Math.max(0.01, Math.min(0.985, rawImp / FALLBACK_SINGLE_SIDED_OVERROUND));
  return {
    fairProb: Number(fairFallback.toFixed(4)),
    overround: FALLBACK_SINGLE_SIDED_OVERROUND,
    devigSource: 'FALLBACK_DISCOUNT',
  };
}

/**
 * Conservative effective probability blending calibrated model probability with power-devigged fair market probability.
 * Ensures slips never rely on overconfident model outliers that disagree sharply with true vig-free pricing.
 */
export function computeConservativeEffectiveProb(params: {
  calibratedProb: number;
  impliedProb: number;
  modelWeight?: number;
}): number {
  const { calibratedProb, impliedProb, modelWeight = 0.55 } = params;
  const clampedCal = Math.max(0, Math.min(0.999, calibratedProb));
  const clampedImp = Math.max(0, Math.min(0.999, impliedProb));
  const blended = clampedCal * modelWeight + clampedImp * (1 - modelWeight);
  return Number(Math.min(clampedCal, blended).toFixed(4));
}

/**
 * True compounded accumulator Kelly fraction:
 * f* = (p_combined * (totalOdds - 1) - (1 - p_combined)) / (totalOdds - 1)
 * Returns STRICTLY 0 whenever expected value <= 0 (no fake minimum floor staking).
 */
export function computeAccumulatorKellyStake(params: {
  combinedProb: number;
  totalOdds: number;
  kellyMultiplier: number;
  maxStakeCap: number;
}): number {
  const { combinedProb, totalOdds, kellyMultiplier, maxStakeCap } = params;
  if (!Number.isFinite(combinedProb) || !Number.isFinite(totalOdds) || combinedProb <= 0 || totalOdds <= 1.01) {
    return 0;
  }
  const b = totalOdds - 1;
  const ev = combinedProb * totalOdds - 1;
  if (ev <= 0) return 0;
  const fullKelly = (combinedProb * b - (1 - combinedProb)) / b;
  if (fullKelly <= 0) return 0;
  const scaled = fullKelly * kellyMultiplier;
  return Number(Math.min(maxStakeCap, Math.max(0, scaled)).toFixed(4));
}

export function getTierMaxStakeCap(legs: number): number {
  if (legs <= 3) return 0.03;
  if (legs <= 5) return 0.02;
  if (legs <= 10) return 0.01;
  return 0.005;
}

export interface QualifiedMarketPick {
  market: MarketOption;
  odds: number;
  evEdge: number;
  fairOdds: number;
  impliedProb: number;
  deviggedMarketProb?: number;
  rawModelProb?: number;
  overround?: number;
  kellyStakeFraction: number;
  compositeScore: number;
  steamDelta?: number;
  effectiveProb?: number;
  calibratedProb?: number;
  consensusGap?: number;
  marketTier?: FeaturedMarketTier;
}

export interface FeaturedCandidateFixture {
  fixture: Fixture;
  primaryPick: QualifiedMarketPick;
  qualifiedPicks: QualifiedMarketPick[];
  leagueAccuracy?: number;
  leagueSettledMatches?: number;
  leagueWonMatches?: number;
  isTopWinningLeague: boolean;
  topWinningRank?: number;
  isMostLosingLeague?: boolean;
  mostLosingRank?: number;
  leagueWinRate?: number;
  leagueLossRate?: number;
  completenessScore?: number;
}

export interface AccumulatorTierSpec {
  tier: AccumulatorTier;
  regime: AccumulatorRegime;
  label: string;
  targetMinOdds: number;
  targetMaxOdds?: number;
  minLegs: number;
  maxLegs: number;
  minLegEffectiveProb: number;
  maxLegEffectiveProb?: number;
  minLegOdds?: number;
  minLegOddsExclusive?: boolean;
  minCombinedProb: number;
  minEvEdge?: number;
  kellyMultiplier: number;
  preferDistinctLeagues: boolean;
}

export interface FeaturedProbFilterPreset {
  key: string;
  label: string;
  shortLabel: string;
  minProb: number;
  maxProb?: number;
  isDefaultPrecision: boolean;
  isStrict90?: boolean;
}

export const FEATURED_ACCA_PROB_RANGE_OPTIONS: FeaturedProbFilterPreset[] = [
  { key: 'VALUE_PRECISION_70_80', label: 'Value Precision · 70–80%+ (EV Default)', shortLabel: '70–80%+ EV', minProb: VALUE_PRECISION_TIER_A_MIN_PROB, isDefaultPrecision: true },
  { key: 'PRECISION_90', label: '90%+ Precision (Ultra-Strict)', shortLabel: '90%+ Precision', minProb: 0.85, isDefaultPrecision: false, isStrict90: true },
  { key: 'GE_90', label: '≥ 90% Leg Probability', shortLabel: '90%+', minProb: 0.90, isDefaultPrecision: false, isStrict90: true },
  { key: 'GE_85', label: '≥ 85% Leg Probability', shortLabel: '85%+', minProb: 0.85, isDefaultPrecision: false },
  { key: 'GE_80', label: '≥ 80% Leg Probability', shortLabel: '80%+', minProb: 0.80, isDefaultPrecision: false },
  { key: 'GE_75', label: '≥ 75% Leg Probability', shortLabel: '75%+', minProb: 0.75, isDefaultPrecision: false },
  { key: 'GE_70', label: '≥ 70% Leg Probability', shortLabel: '70%+', minProb: 0.70, isDefaultPrecision: false },
  { key: 'RANGE_70_80', label: '70% – 80% Probability Range', shortLabel: '70–80%', minProb: 0.70, maxProb: 0.80, isDefaultPrecision: false },
  { key: 'RANGE_70_90', label: '70% – 90% Probability Range', shortLabel: '70–90%', minProb: 0.70, maxProb: 0.90, isDefaultPrecision: false },
  { key: 'RANGE_50_70', label: '50% – 70% Probability Range', shortLabel: '50–70%', minProb: 0.50, maxProb: 0.70, isDefaultPrecision: false },
  { key: 'GE_60', label: '≥ 60% Leg Probability', shortLabel: '60%+', minProb: 0.60, isDefaultPrecision: false },
  { key: 'GE_50', label: '≥ 50% Leg Probability', shortLabel: '50%+', minProb: 0.50, isDefaultPrecision: false },
];

export interface FeaturedMinOddsPreset {
  key: string;
  label: string;
  shortLabel: string;
  minOdds: number;
  exclusive: boolean;
  isDefault: boolean;
}

export const FEATURED_ACCA_MIN_ODDS_OPTIONS: FeaturedMinOddsPreset[] = [
  { key: 'OVER_1_20', label: '> 1.20 Min Odd / Leg (Default)', shortLabel: '>1.20 Odd/Leg', minOdds: 1.20, exclusive: true, isDefault: true },
  { key: 'GE_1_20', label: '≥ 1.20 Min Odd / Leg', shortLabel: '≥1.20 Odd/Leg', minOdds: 1.20, exclusive: false, isDefault: false },
  { key: 'ALL', label: 'Any Safe Odds (≥ 1.05)', shortLabel: '1.05+ Odd/Leg', minOdds: 1.05, exclusive: false, isDefault: false },
  { key: 'GE_1_30', label: '≥ 1.30 Min Odd / Leg', shortLabel: '≥1.30 Odd/Leg', minOdds: 1.30, exclusive: false, isDefault: false },
  { key: 'GE_1_40', label: '≥ 1.40 Min Odd / Leg', shortLabel: '≥1.40 Odd/Leg', minOdds: 1.40, exclusive: false, isDefault: false },
  { key: 'GE_1_50', label: '≥ 1.50 Min Odd / Leg', shortLabel: '≥1.50 Odd/Leg', minOdds: 1.50, exclusive: false, isDefault: false },
];

export function resolveFeaturedMinOddsPreset(rawKey?: string | null): FeaturedMinOddsPreset {
  const normalized = String(rawKey || '').trim().toUpperCase();
  return (
    FEATURED_ACCA_MIN_ODDS_OPTIONS.find((opt) => opt.key === normalized) ||
    FEATURED_ACCA_MIN_ODDS_OPTIONS[0]
  );
}

export function matchesMinLegOddsConstraint(
  odds: number,
  minLegOdds?: number,
  exclusive = false
): boolean {
  if (!Number.isFinite(odds) || odds <= 1.0) return false;
  if (minLegOdds === undefined || !Number.isFinite(minLegOdds)) return true;
  return exclusive ? odds > minLegOdds + 1e-6 : odds >= minLegOdds - 1e-6;
}

export function resolveFeaturedProbFilterPreset(rawKey?: string | null): FeaturedProbFilterPreset {
  const normalized = String(rawKey || '').trim().toUpperCase();
  return (
    FEATURED_ACCA_PROB_RANGE_OPTIONS.find((opt) => opt.key === normalized) ||
    FEATURED_ACCA_PROB_RANGE_OPTIONS[0]
  );
}

export interface FeaturedDayRangePreset {
  key: string;
  label: string;
  shortLabel: string;
  days: number;
  isDefault: boolean;
}

export const FEATURED_ACCA_DAY_RANGE_OPTIONS: FeaturedDayRangePreset[] = [
  { key: 'TODAY', label: 'Today Only', shortLabel: 'Today', days: 1, isDefault: true },
  { key: 'DAYS_2', label: 'Next 2 Days', shortLabel: '2 Days', days: 2, isDefault: false },
  { key: 'DAYS_3', label: 'Next 3 Days', shortLabel: '3 Days', days: 3, isDefault: false },
  { key: 'DAYS_4', label: 'Next 4 Days', shortLabel: '4 Days', days: 4, isDefault: false },
  { key: 'DAYS_5', label: 'Next 5 Days', shortLabel: '5 Days', days: 5, isDefault: false },
  { key: 'DAYS_7', label: 'Next 7 Days', shortLabel: '7 Days', days: 7, isDefault: false },
];

export function resolveFeaturedDayRangePreset(rawKey?: string | null): FeaturedDayRangePreset {
  const normalized = String(rawKey || '').trim().toUpperCase();
  if (!normalized || normalized === 'TODAY' || normalized === '1' || normalized === '1D' || normalized === 'DAY_1' || normalized === 'DAYS_1') {
    return FEATURED_ACCA_DAY_RANGE_OPTIONS[0];
  }
  if (normalized === '2' || normalized === '2D' || normalized === 'NEXT_2_DAYS') {
    return FEATURED_ACCA_DAY_RANGE_OPTIONS[1];
  }
  if (normalized === '3' || normalized === '3D' || normalized === 'NEXT_3_DAYS') {
    return FEATURED_ACCA_DAY_RANGE_OPTIONS[2];
  }
  if (normalized === '4' || normalized === '4D' || normalized === 'NEXT_4_DAYS') {
    return FEATURED_ACCA_DAY_RANGE_OPTIONS[3];
  }
  if (normalized === '5' || normalized === '5D' || normalized === 'NEXT_5_DAYS') {
    return FEATURED_ACCA_DAY_RANGE_OPTIONS[4];
  }
  if (normalized === '7' || normalized === '7D' || normalized === 'NEXT_7_DAYS' || normalized === 'THIS_WEEK') {
    return FEATURED_ACCA_DAY_RANGE_OPTIONS[5];
  }
  return (
    FEATURED_ACCA_DAY_RANGE_OPTIONS.find((opt) => opt.key === normalized) ||
    FEATURED_ACCA_DAY_RANGE_OPTIONS[0]
  );
}

export function matchesFeaturedDayRange(
  fixture: { matchDate?: string; kickOffTime?: string; timestamp?: number },
  rawKey?: string | null,
  baseDate: Date = new Date()
): boolean {
  const preset = resolveFeaturedDayRangePreset(rawKey);
  const resolved = resolveDateFilter(preset.key, baseDate);
  return matchesResolvedDateFilter(fixture, resolved);
}

export const VALUE_PRECISION_TIER_SPECS: AccumulatorTierSpec[] = [
  {
    tier: 'SAFE_TREBLE',
    regime: 'VALUE_PRECISION',
    label: 'Value Treble (3 Legs)',
    targetMinOdds: 1.77,
    minLegs: 3,
    maxLegs: 3,
    minLegEffectiveProb: VALUE_PRECISION_TIER_A_MIN_PROB,
    minCombinedProb: Number((Math.pow(VALUE_PRECISION_TIER_A_MIN_PROB, 3) * 0.95).toFixed(6)),
    minEvEdge: VALUE_PRECISION_DEFAULT_MIN_EV,
    kellyMultiplier: 0.20,
    preferDistinctLeagues: true,
  },
  {
    tier: 'FOLD_5',
    regime: 'VALUE_PRECISION',
    label: 'Value 5-Fold (5 Legs)',
    targetMinOdds: 2.59,
    minLegs: 5,
    maxLegs: 5,
    minLegEffectiveProb: VALUE_PRECISION_TIER_A_MIN_PROB,
    minCombinedProb: Number((Math.pow(VALUE_PRECISION_TIER_A_MIN_PROB, 5) * 0.95).toFixed(6)),
    minEvEdge: VALUE_PRECISION_DEFAULT_MIN_EV,
    kellyMultiplier: 0.12,
    preferDistinctLeagues: true,
  },
  {
    tier: 'FOLD_10',
    regime: 'VALUE_PRECISION',
    label: 'Value 10-Fold (10 Legs)',
    targetMinOdds: 6.73,
    minLegs: 10,
    maxLegs: 10,
    minLegEffectiveProb: VALUE_PRECISION_TIER_A_MIN_PROB,
    minCombinedProb: Number((Math.pow(VALUE_PRECISION_TIER_A_MIN_PROB, 10) * 0.95).toFixed(6)),
    minEvEdge: VALUE_PRECISION_DEFAULT_MIN_EV,
    kellyMultiplier: 0.06,
    preferDistinctLeagues: true,
  },
  {
    tier: 'FOLD_15',
    regime: 'VALUE_PRECISION',
    label: 'Value 15-Fold (15 Legs)',
    targetMinOdds: 17.45,
    minLegs: 15,
    maxLegs: 15,
    minLegEffectiveProb: VALUE_PRECISION_TIER_A_MIN_PROB,
    minCombinedProb: Number((Math.pow(VALUE_PRECISION_TIER_A_MIN_PROB, 15) * 0.95).toFixed(6)),
    minEvEdge: VALUE_PRECISION_DEFAULT_MIN_EV,
    kellyMultiplier: 0.03,
    preferDistinctLeagues: true,
  },
  {
    tier: 'FOLD_20',
    regime: 'VALUE_PRECISION',
    label: 'Value 20-Fold (20 Legs)',
    targetMinOdds: 45.26,
    minLegs: 20,
    maxLegs: 20,
    minLegEffectiveProb: VALUE_PRECISION_TIER_A_MIN_PROB,
    minCombinedProb: Number((Math.pow(VALUE_PRECISION_TIER_A_MIN_PROB, 20) * 0.95).toFixed(6)),
    minEvEdge: VALUE_PRECISION_DEFAULT_MIN_EV,
    kellyMultiplier: 0.02,
    preferDistinctLeagues: true,
  },
];

export const PRECISION_TIER_SPECS: AccumulatorTierSpec[] = [
  {
    tier: 'SAFE_TREBLE',
    regime: 'PRECISION_90',
    label: 'Precision Treble (3 Legs)',
    targetMinOdds: 1.15,
    minLegs: 3,
    maxLegs: 3,
    minLegEffectiveProb: 0.92,
    minCombinedProb: PRECISION_TARGET_SLIP_PROB,
    kellyMultiplier: 0.20,
    preferDistinctLeagues: true,
  },
  {
    tier: 'FOLD_5',
    regime: 'PRECISION_90',
    label: 'Precision 5-Fold (5 Legs)',
    targetMinOdds: 1.28,
    minLegs: 5,
    maxLegs: 5,
    minLegEffectiveProb: 0.90,
    minCombinedProb: Number((Math.pow(0.90, 5) * 0.95).toFixed(6)),
    kellyMultiplier: 0.12,
    preferDistinctLeagues: true,
  },
  {
    tier: 'FOLD_10',
    regime: 'PRECISION_90',
    label: 'Precision 10-Fold (10 Legs)',
    targetMinOdds: 1.63,
    minLegs: 10,
    maxLegs: 10,
    minLegEffectiveProb: 0.90,
    minCombinedProb: Number((Math.pow(0.90, 10) * 0.95).toFixed(6)),
    kellyMultiplier: 0.06,
    preferDistinctLeagues: true,
  },
  {
    tier: 'FOLD_15',
    regime: 'PRECISION_90',
    label: 'Precision 15-Fold (15 Legs)',
    targetMinOdds: 2.08,
    minLegs: 15,
    maxLegs: 15,
    minLegEffectiveProb: 0.90,
    minCombinedProb: Number((Math.pow(0.90, 15) * 0.95).toFixed(6)),
    kellyMultiplier: 0.03,
    preferDistinctLeagues: true,
  },
  {
    tier: 'FOLD_20',
    regime: 'PRECISION_90',
    label: 'Precision 20-Fold (20 Legs)',
    targetMinOdds: 2.65,
    minLegs: 20,
    maxLegs: 20,
    minLegEffectiveProb: 0.90,
    minCombinedProb: Number((Math.pow(0.90, 20) * 0.95).toFixed(6)),
    kellyMultiplier: 0.02,
    preferDistinctLeagues: true,
  },
];

// Default active specs point to realistic 70-80%+ Value Precision slips at >1.20 odd/leg.
export const FEATURED_TIER_SPECS: AccumulatorTierSpec[] = VALUE_PRECISION_TIER_SPECS;

export function buildSpecsForProbabilityFilter(
  rawKey?: string | null,
  rawMinOddsKey?: string | null
): AccumulatorTierSpec[] {
  const preset = resolveFeaturedProbFilterPreset(rawKey);
  const oddsPreset = resolveFeaturedMinOddsPreset(rawMinOddsKey);
  const effectivePerLegMinOdd = oddsPreset.exclusive ? oddsPreset.minOdds + 0.01 : oddsPreset.minOdds;

  if (preset.key === 'VALUE_PRECISION_70_80') {
    return VALUE_PRECISION_TIER_SPECS.map((s) => ({
      ...s,
      minLegOdds: oddsPreset.minOdds,
      minLegOddsExclusive: oddsPreset.exclusive,
      targetMinOdds: Number(Math.max(1.15, Math.pow(effectivePerLegMinOdd, s.maxLegs)).toFixed(2)),
    }));
  }

  if (preset.key === 'PRECISION_90') {
    if (oddsPreset.key === 'ALL') {
      return PRECISION_TIER_SPECS;
    }
    return PRECISION_TIER_SPECS.map((s) => ({
      ...s,
      minLegOdds: oddsPreset.minOdds,
      minLegOddsExclusive: oddsPreset.exclusive,
      targetMinOdds: Number(Math.max(s.targetMinOdds, Math.pow(effectivePerLegMinOdd, s.maxLegs)).toFixed(2)),
    }));
  }

  const minLeg = preset.minProb;
  const maxLeg = preset.maxProb;
  const rangeTag = preset.shortLabel;

  const legConfigs: Array<{ tier: AccumulatorTier; name: string; legs: number; kelly: number }> = [
    { tier: 'SAFE_TREBLE', name: 'Treble (3 Legs)', legs: 3, kelly: 0.20 },
    { tier: 'FOLD_5', name: '5-Fold Acca', legs: 5, kelly: 0.12 },
    { tier: 'FOLD_10', name: '10-Fold Acca', legs: 10, kelly: 0.06 },
    { tier: 'FOLD_15', name: '15-Fold Acca', legs: 15, kelly: 0.03 },
    { tier: 'FOLD_20', name: '20-Fold Acca', legs: 20, kelly: 0.02 },
  ];

  return legConfigs.map(({ tier, name, legs, kelly }) => ({
    tier,
    regime: 'LEGACY',
    label: `${name} (${rangeTag})`,
    targetMinOdds: Number(Math.max(1.15, Math.pow(effectivePerLegMinOdd, legs)).toFixed(2)),
    minLegs: legs,
    maxLegs: legs,
    minLegEffectiveProb: minLeg,
    ...(maxLeg !== undefined ? { maxLegEffectiveProb: maxLeg } : {}),
    minLegOdds: oddsPreset.minOdds,
    minLegOddsExclusive: oddsPreset.exclusive,
    minCombinedProb: Number(Math.max(1e-8, Math.pow(minLeg, legs) * 0.95).toFixed(8)),
    kellyMultiplier: kelly,
    preferDistinctLeagues: true,
  }));
}

interface SelectedLegSlot {
  candidate: FeaturedCandidateFixture;
  pick: QualifiedMarketPick;
}

function getEffectiveProb(pick: QualifiedMarketPick): number {
  const val = pick.effectiveProb ?? pick.calibratedProb ?? pick.market.probability;
  return Number.isFinite(val) ? Math.max(0, Math.min(0.999, val)) : 0;
}

function getLeagueKey(fixture: Fixture): string {
  const raw = `${fixture.league || ''}::${fixture.leagueName || ''}`.trim().toLowerCase();
  return raw || 'unknown';
}

function getMaxPerMarketFamily(targetLegs: number): number {
  if (targetLegs <= 3) return 2;
  return Math.max(2, Math.ceil(targetLegs * 0.40));
}

function getMaxPerLeague(targetLegs: number): number {
  return targetLegs <= 3 ? 1 : 2;
}

function bestPickForLeg(
  candidate: FeaturedCandidateFixture,
  spec: AccumulatorTierSpec
): QualifiedMarketPick | null {
  let best: QualifiedMarketPick | null = null;
  let bestScore = -Infinity;

  const isValueMode = spec.regime === 'VALUE_PRECISION';
  const isStrict90 = spec.regime === 'PRECISION_90';

  for (const pick of candidate.qualifiedPicks) {
    if (!matchesMinLegOddsConstraint(pick.odds, spec.minLegOdds, spec.minLegOddsExclusive)) continue;

    const eff = getEffectiveProb(pick);
    const mTier = pick.marketTier ?? classifyFeaturedMarketTier(pick.market.key);
    if (!mTier) continue;

    const minFloor = isValueMode && mTier === 'B'
      ? Math.max(spec.minLegEffectiveProb, VALUE_PRECISION_TIER_B_MIN_PROB)
      : isStrict90 && mTier === 'B'
      ? Math.max(spec.minLegEffectiveProb, 0.90)
      : spec.minLegEffectiveProb;

    if (eff < minFloor) continue;
    if (spec.maxLegEffectiveProb !== undefined && eff > spec.maxLegEffectiveProb) continue;

    if (spec.minEvEdge !== undefined && pick.evEdge < spec.minEvEdge) continue;

    const rankScore = isStrict90
      ? eff * 1000 + (mTier === 'A' ? 20 : 0) + (pick.compositeScore ?? 0) * 0.1
      : (pick.compositeScore ?? 0) + (mTier === 'A' ? 6 : 0) + pick.evEdge * 200;

    if (rankScore > bestScore) {
      best = pick;
      bestScore = rankScore;
    }
  }

  return best;
}

function pickProductEffectiveProb(slots: SelectedLegSlot[]): number {
  let prod = 1.0;
  for (const s of slots) {
    prod *= getEffectiveProb(s.pick);
  }
  return prod;
}

function checkDiversityOk(slots: SelectedLegSlot[], targetLegs: number): boolean {
  const famCounts = new Map<FeaturedMarketFamily, number>();
  const lgCounts = new Map<string, number>();
  const maxFam = getMaxPerMarketFamily(targetLegs);
  const maxLg = getMaxPerLeague(targetLegs);
  for (const s of slots) {
    const fam = classifyMarketFamily(s.pick.market.key);
    const nextFam = (famCounts.get(fam) || 0) + 1;
    if (nextFam > maxFam) return false;
    famCounts.set(fam, nextFam);
    const lk = getLeagueKey(s.candidate.fixture);
    const nextLg = (lgCounts.get(lk) || 0) + 1;
    if (nextLg > maxLg) return false;
    lgCounts.set(lk, nextLg);
  }
  return true;
}

/**
 * Selects optimal risk-adjusted accumulator legs with hard market-family diversity,
 * league caps, and joint probability enforcement.
 */
function solvePrecisionSlots(
  pool: FeaturedCandidateFixture[],
  spec: AccumulatorTierSpec
): SelectedLegSlot[] | null {
  const targetLegs = spec.maxLegs;
  if (pool.length < targetLegs) return null;

  const eligible: SelectedLegSlot[] = [];
  const seenFixtures = new Set<string>();
  for (const candidate of pool) {
    const cleanId = cleanFixtureId(candidate.fixture.id);
    if (seenFixtures.has(cleanId)) continue;
    const pick = bestPickForLeg(candidate, spec);
    if (!pick) continue;
    seenFixtures.add(cleanId);
    eligible.push({ candidate, pick });
  }

  if (eligible.length < targetLegs) return null;

  // Sort by risk-adjusted composite score (EV + reliability + market tier) in VALUE_PRECISION,
  // or descending probability in ultra-strict PRECISION_90.
  eligible.sort((a, b) => {
    if (spec.regime === 'PRECISION_90') {
      const effDiff = getEffectiveProb(b.pick) - getEffectiveProb(a.pick);
      if (Math.abs(effDiff) > 0.0005) return effDiff;
    } else {
      const compDiff = (b.pick.compositeScore ?? 0) - (a.pick.compositeScore ?? 0);
      if (Math.abs(compDiff) > 0.05) return compDiff;
      const evDiff = (b.pick.evEdge ?? 0) - (a.pick.evEdge ?? 0);
      if (Math.abs(evDiff) > 0.0005) return evDiff;
    }
    const tierA = (a.pick.marketTier ?? classifyFeaturedMarketTier(a.pick.market.key)) === 'A' ? 2 : 1;
    const tierB = (b.pick.marketTier ?? classifyFeaturedMarketTier(b.pick.market.key)) === 'A' ? 2 : 1;
    if (tierB !== tierA) return tierB - tierA;
    return getEffectiveProb(b.pick) - getEffectiveProb(a.pick);
  });

  const maxPerFamily = getMaxPerMarketFamily(targetLegs);
  const maxPerLeague = getMaxPerLeague(targetLegs);

  // For 5, 10, 15, and 20-leg slips: deterministic diversity-first greedy selection in O(N)
  if (targetLegs >= 4) {
    const trySelect = (enforceFamilyCap: boolean, leagueCap: number): SelectedLegSlot[] | null => {
      const chosen: SelectedLegSlot[] = [];
      const chosenIds = new Set<string>();
      const famCounts = new Map<FeaturedMarketFamily, number>();
      const lgCounts = new Map<string, number>();

      // Pass A: strict distinct leagues first (1 per league)
      for (const slot of eligible) {
        if (chosen.length >= targetLegs) break;
        const cid = cleanFixtureId(slot.candidate.fixture.id);
        if (chosenIds.has(cid)) continue;
        const lk = getLeagueKey(slot.candidate.fixture);
        if ((lgCounts.get(lk) || 0) >= 1) continue;
        const fam = classifyMarketFamily(slot.pick.market.key);
        if (enforceFamilyCap && (famCounts.get(fam) || 0) >= maxPerFamily) continue;

        chosen.push(slot);
        chosenIds.add(cid);
        lgCounts.set(lk, (lgCounts.get(lk) || 0) + 1);
        famCounts.set(fam, (famCounts.get(fam) || 0) + 1);
      }

      // Pass B: allow up to `leagueCap` per league (e.g., max 2 on 10/15/20-fold) while honoring family cap
      if (chosen.length < targetLegs && leagueCap > 1) {
        for (const slot of eligible) {
          if (chosen.length >= targetLegs) break;
          const cid = cleanFixtureId(slot.candidate.fixture.id);
          if (chosenIds.has(cid)) continue;
          const lk = getLeagueKey(slot.candidate.fixture);
          if ((lgCounts.get(lk) || 0) >= leagueCap) continue;
          const fam = classifyMarketFamily(slot.pick.market.key);
          if (enforceFamilyCap && (famCounts.get(fam) || 0) >= maxPerFamily) continue;

          chosen.push(slot);
          chosenIds.add(cid);
          lgCounts.set(lk, (lgCounts.get(lk) || 0) + 1);
          famCounts.set(fam, (famCounts.get(fam) || 0) + 1);
        }
      }

      if (chosen.length === targetLegs && pickProductEffectiveProb(chosen) >= spec.minCombinedProb) {
        return chosen;
      }
      return null;
    };

    return trySelect(true, maxPerLeague);
  }

  // For 3-leg Trebles: exhaustive search across top 24 candidates optimizing joint score & diversity
  const window = eligible.slice(0, 24);
  const searchBest = (requireDistinctLeagues: boolean, enforceFamilyCap: boolean): SelectedLegSlot[] | null => {
    let bestCombo: SelectedLegSlot[] | null = null;
    let bestScore = -Infinity;
    const current: SelectedLegSlot[] = [];
    const lgCounts = new Map<string, number>();
    const famCounts = new Map<FeaturedMarketFamily, number>();

    const dfs = (startIdx: number, runningProb: number, runningScore: number) => {
      if (runningProb < spec.minCombinedProb) return;
      const needed = targetLegs - current.length;
      if (needed === 0) {
        const objective = spec.regime === 'PRECISION_90'
          ? runningProb * 1000 + runningScore * 0.01
          : runningScore + runningProb * 25;
        if (objective > bestScore) {
          bestScore = objective;
          bestCombo = current.slice();
        }
        return;
      }
      if (startIdx + needed > window.length) return;

      for (let i = startIdx; i <= window.length - needed; i++) {
        const slot = window[i];
        const lk = getLeagueKey(slot.candidate.fixture);
        if (requireDistinctLeagues && (lgCounts.get(lk) || 0) >= 1) continue;
        const fam = classifyMarketFamily(slot.pick.market.key);
        if (enforceFamilyCap && (famCounts.get(fam) || 0) >= maxPerFamily) continue;

        current.push(slot);
        lgCounts.set(lk, (lgCounts.get(lk) || 0) + 1);
        famCounts.set(fam, (famCounts.get(fam) || 0) + 1);
        dfs(i + 1, runningProb * getEffectiveProb(slot.pick), runningScore + (slot.pick.compositeScore ?? 0));
        current.pop();
        lgCounts.set(lk, (lgCounts.get(lk) || 1) - 1);
        famCounts.set(fam, (famCounts.get(fam) || 1) - 1);
      }
    };

    dfs(0, 1.0, 0);
    return bestCombo;
  };

  if (spec.preferDistinctLeagues) {
    const strictDiv = searchBest(true, true);
    if (strictDiv && checkDiversityOk(strictDiv, targetLegs)) return strictDiv;
  }
  return searchBest(false, true);
}

export function buildFeaturedAccumulators(params: {
  batchDate: string;
  primaryPool: FeaturedCandidateFixture[];
  fullPool?: FeaturedCandidateFixture[];
  specs?: AccumulatorTierSpec[];
  maxReusePerFixture?: number;
}): {
  accumulators: FeaturedAccumulatorGroupDTO[];
  extraUsedCandidates: FeaturedCandidateFixture[];
} {
  const {
    batchDate,
    primaryPool,
    fullPool = [],
    specs = VALUE_PRECISION_TIER_SPECS,
    maxReusePerFixture = MAX_FIXTURE_REUSE_SLIPS,
  } = params;
  const primaryIds = new Set(primaryPool.map((c) => cleanFixtureId(c.fixture.id)));
  const extraUsedMap = new Map<string, FeaturedCandidateFixture>();

  const combinedPool: FeaturedCandidateFixture[] = [];
  const seenInPool = new Set<string>();
  for (const c of [...primaryPool, ...fullPool]) {
    const cid = cleanFixtureId(c.fixture.id);
    if (seenInPool.has(cid)) continue;
    seenInPool.add(cid);
    combinedPool.push(c);
  }

  // Track global reuse across slips with a strict hard cap (default <= 2 slips per fixture)
  const globalReuseCount = new Map<string, number>();

  const accumulators: FeaturedAccumulatorGroupDTO[] = specs.map((spec) => {
    const getCount = (c: FeaturedCandidateFixture) => globalReuseCount.get(cleanFixtureId(c.fixture.id)) || 0;

    // Pass 1: Strictly unused primary-slate fixtures (0 prior appearances)
    const unusedPrimary = primaryPool.filter((c) => getCount(c) === 0);
    let solved = solvePrecisionSlots(unusedPrimary, spec);

    // Pass 2: Strictly unused combined verified pool (still 0 overlap across slips)
    if (!solved) {
      const unusedAll = combinedPool.filter((c) => getCount(c) === 0);
      if (unusedAll.length > unusedPrimary.length) {
        solved = solvePrecisionSlots(unusedAll, spec);
      }
    }

    // Pass 3: Capped reuse ONLY for fixtures used strictly fewer than `maxReusePerFixture` times
    // Preferring fixtures with lowest prior reuse count first.
    if (!solved && maxReusePerFixture > 1) {
      const reusablePool = combinedPool
        .filter((c) => getCount(c) < maxReusePerFixture)
        .sort((a, b) => getCount(a) - getCount(b));
      if (reusablePool.length >= spec.maxLegs) {
        solved = solvePrecisionSlots(reusablePool, spec);
      }
    }

    if (!solved || solved.length === 0) {
      const eligibleCount = combinedPool.filter((c) => bestPickForLeg(c, spec)).length;
      const rangeDesc =
        spec.maxLegEffectiveProb !== undefined
          ? `${(spec.minLegEffectiveProb * 100).toFixed(0)}%–${(spec.maxLegEffectiveProb * 100).toFixed(0)}%`
          : `${(spec.minLegEffectiveProb * 100).toFixed(0)}%+`;
      const oddDesc =
        spec.minLegOdds !== undefined && spec.minLegOdds > 1.05
          ? ` with ${spec.minLegOddsExclusive ? '>' : '≥'}${spec.minLegOdds.toFixed(2)} odd/leg`
          : '';
      const evDesc =
        spec.minEvEdge !== undefined && spec.minEvEdge > 0
          ? ` & ≥+${(spec.minEvEdge * 100).toFixed(1)}% EV`
          : '';
      const unavailableReason =
        combinedPool.length === 0
          ? `No upcoming verified fixtures passed the data-quality, volatility, steam, and Tier A/B safety gates${oddDesc}${evDesc}.`
          : eligibleCount < spec.maxLegs
          ? `Only ${eligibleCount} qualified fixture${eligibleCount === 1 ? '' : 's'} matched ${rangeDesc}${oddDesc}${evDesc} (needs ${spec.maxLegs} distinct matches).`
          : `Qualified legs could not meet market-family diversity (max ${getMaxPerMarketFamily(spec.maxLegs)}/family), league caps, or reuse cap (≤${maxReusePerFixture} slips/fixture).`;

      return {
        id: `${batchDate}_${spec.tier}`,
        batchDate,
        tier: spec.tier,
        regime: spec.regime,
        label: spec.label,
        targetMinOdds: spec.targetMinOdds,
        targetMaxOdds: spec.targetMaxOdds,
        targetMinCombinedProb: spec.minCombinedProb,
        available: false,
        unavailableReason,
        legCount: 0,
        totalOdds: 1.0,
        combinedProb: 0,
        avgLegProb: 0,
        slipEv: 0,
        avgEvEdge: 0,
        leagueCount: 0,
        marketFamilyCount: 0,
        marketMix: {},
        recommendedStakeFraction: 0,
        legs: [],
        status: 'PENDING',
        wonLegs: 0,
        lostLegs: 0,
        voidLegs: 0,
      };
    }

    for (const slot of solved) {
      const cid = cleanFixtureId(slot.candidate.fixture.id);
      globalReuseCount.set(cid, (globalReuseCount.get(cid) || 0) + 1);
      if (!primaryIds.has(cid)) {
        extraUsedMap.set(cid, slot.candidate);
      }
    }

    const marketMixMap: Record<string, number> = {};
    const leagueSet = new Set<string>();
    const famSet = new Set<FeaturedMarketFamily>();

    const legItems: FeaturedAccumulatorLegItem[] = solved.map(({ candidate, pick }) => {
      const f = candidate.fixture;
      const cid = cleanFixtureId(f.id);
      const effectiveProb = getEffectiveProb(pick);
      const marketTier = pick.marketTier ?? classifyFeaturedMarketTier(pick.market.key) ?? undefined;
      const fam = classifyMarketFamily(pick.market.key);
      marketMixMap[fam] = (marketMixMap[fam] || 0) + 1;
      famSet.add(fam);
      leagueSet.add(getLeagueKey(f));

      return {
        legId: `${batchDate}_${cid}`,
        fixtureId: f.id,
        homeTeam: f.homeTeam,
        awayTeam: f.awayTeam,
        league: f.league,
        leagueName: f.leagueName || f.league,
        matchDate: normalizeDateStr(f.matchDate),
        kickOffTime: f.kickOffTime || 'TBD',
        timestamp: f.timestamp,
        marketKey: pick.market.key,
        marketName: pick.market.name,
        modelProb: Number(pick.market.probability.toFixed(4)),
        rawModelProb: pick.rawModelProb !== undefined ? Number(pick.rawModelProb.toFixed(4)) : undefined,
        calibratedProb: pick.calibratedProb !== undefined ? Number(pick.calibratedProb.toFixed(4)) : undefined,
        deviggedMarketProb: pick.deviggedMarketProb !== undefined ? Number(pick.deviggedMarketProb.toFixed(4)) : undefined,
        overround: pick.overround !== undefined ? Number(pick.overround.toFixed(4)) : undefined,
        melbetOdds: Number(pick.odds.toFixed(2)),
        fairOdds: Number(pick.fairOdds.toFixed(2)),
        evEdge: Number(pick.evEdge.toFixed(4)),
        kellyFraction: Number(pick.kellyStakeFraction.toFixed(4)),
        compositeScore: Number((pick.compositeScore ?? 50).toFixed(2)),
        convictionTier: f.mostLikelyOutcome?.convictionTier || f.prediction?.mostLikelyOutcome?.convictionTier,
        leagueAccuracy: candidate.leagueAccuracy,
        steamDelta: pick.steamDelta,
        effectiveProb: Number(effectiveProb.toFixed(4)),
        consensusGap: pick.consensusGap !== undefined ? Number(pick.consensusGap.toFixed(4)) : undefined,
        completenessScore:
          candidate.completenessScore !== undefined
            ? Number(candidate.completenessScore.toFixed(3))
            : undefined,
        marketTier,
        reuseCount: globalReuseCount.get(cid) || 1,
        status: 'PENDING',
        homeScore: null,
        awayScore: null,
      };
    });

    const totalOdds = Number(solved.reduce((acc, s) => acc * s.pick.odds, 1.0).toFixed(2));
    const combinedProbRaw = pickProductEffectiveProb(solved);
    const combinedProb = Number(combinedProbRaw.toFixed(4));
    const avgLegProb = Number((solved.reduce((acc, s) => acc + getEffectiveProb(s.pick), 0) / solved.length).toFixed(4));
    const slipEv = Number((combinedProbRaw * totalOdds - 1).toFixed(4));
    const avgEvEdge = Number((solved.reduce((acc, s) => acc + s.pick.evEdge, 0) / solved.length).toFixed(4));

    const recommendedStakeFraction = computeAccumulatorKellyStake({
      combinedProb: combinedProbRaw,
      totalOdds,
      kellyMultiplier: spec.kellyMultiplier,
      maxStakeCap: getTierMaxStakeCap(solved.length),
    });

    return {
      id: `${batchDate}_${spec.tier}`,
      batchDate,
      tier: spec.tier,
      regime: spec.regime,
      label: spec.label,
      targetMinOdds: spec.targetMinOdds,
      targetMaxOdds: spec.targetMaxOdds,
      targetMinCombinedProb: spec.minCombinedProb,
      available: true,
      legCount: legItems.length,
      totalOdds,
      combinedProb,
      avgLegProb,
      slipEv,
      avgEvEdge,
      leagueCount: leagueSet.size,
      marketFamilyCount: famSet.size,
      marketMix: marketMixMap,
      recommendedStakeFraction,
      legs: legItems,
      status: 'PENDING',
      wonLegs: 0,
      lostLegs: 0,
      voidLegs: 0,
    };
  });

  return {
    accumulators,
    extraUsedCandidates: Array.from(extraUsedMap.values()),
  };
}
