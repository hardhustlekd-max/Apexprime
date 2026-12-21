import {
  AccumulatorRegime,
  AccumulatorTier,
  cleanFixtureId,
  FeaturedAccumulatorGroupDTO,
  FeaturedAccumulatorLegItem,
  FeaturedMarketTier,
  Fixture,
  MarketOption,
} from './types.js';
import { matchesResolvedDateFilter, normalizeDateStr, resolveDateFilter } from './dateUtils.js';

export const PRECISION_TARGET_SLIP_PROB = 0.90;
export const PRECISION_MAX_CONSENSUS_GAP = 0.06;
export const PRECISION_MIN_COMPLETENESS_SCORE = 0.85;
export const PRECISION_MIN_MELBET_ODD = 1.05;
export const PRECISION_MAX_MELBET_ODD = 2.50;

/**
 * Empirically verified Tier A Anchor markets (91%–98% realized accuracy at >=85% model probability).
 */
export const FEATURED_TIER_A_MARKETS = new Set<string>([
  'DOUBLE_CHANCE_1X',
  'DOUBLE_CHANCE_X2',
  'HOME_UNDER_25',
  'AWAY_UNDER_25',
  'HOME_UNDER_15',
  'AWAY_UNDER_15',
]);

/**
 * Conditional Tier B Safe markets (allowed only at higher probability thresholds >= 0.90).
 * Quarantined markets (OVER_15, UNDER_45, COMBO_*, BTTS_*, MULTIGOALS_*, handicaps) are excluded.
 */
export const FEATURED_TIER_B_MARKETS = new Set<string>([
  'UNDER_35',
  'HOME_WIN',
  'AWAY_WIN',
  'HOME_OVER_05',
  'AWAY_OVER_05',
]);

export function classifyFeaturedMarketTier(marketKey: string): FeaturedMarketTier | null {
  const key = String(marketKey || '').trim().toUpperCase();
  if (FEATURED_TIER_A_MARKETS.has(key)) return 'A';
  if (FEATURED_TIER_B_MARKETS.has(key)) return 'B';
  return null;
}

export function getTierRegime(tier: AccumulatorTier): AccumulatorRegime {
  if (
    tier === 'SAFE_TREBLE' ||
    tier === 'FOLD_5' ||
    tier === 'FOLD_10' ||
    tier === 'FOLD_15' ||
    tier === 'FOLD_20'
  ) {
    return 'PRECISION_90';
  }
  return 'LEGACY';
}

/**
 * Conservative effective probability combining calibrated model probability and market implied probability.
 * Ensures slips never rely on overconfident model outliers that disagree sharply with Melbet pricing.
 */
export function computeConservativeEffectiveProb(params: {
  calibratedProb: number;
  impliedProb: number;
  modelWeight?: number;
}): number {
  const { calibratedProb, impliedProb, modelWeight = 0.65 } = params;
  const clampedCal = Math.max(0, Math.min(0.999, calibratedProb));
  const clampedImp = Math.max(0, Math.min(0.999, impliedProb));
  // Normalize mild overround effect only implicitly via conservative min()
  const blended = clampedCal * modelWeight + clampedImp * (1 - modelWeight);
  return Number(Math.min(clampedCal, blended).toFixed(4));
}

export interface QualifiedMarketPick {
  market: MarketOption;
  odds: number;
  evEdge: number;
  fairOdds: number;
  impliedProb: number;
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
}

export const FEATURED_ACCA_PROB_RANGE_OPTIONS: FeaturedProbFilterPreset[] = [
  { key: 'PRECISION_90', label: '90%+ Precision (Strict Default)', shortLabel: '90%+ Precision', minProb: 0.85, isDefaultPrecision: true },
  { key: 'GE_90', label: '≥ 90% Leg Probability', shortLabel: '90%+', minProb: 0.90, isDefaultPrecision: false },
  { key: 'GE_85', label: '≥ 85% Leg Probability', shortLabel: '85%+', minProb: 0.85, isDefaultPrecision: false },
  { key: 'GE_80', label: '≥ 80% Leg Probability', shortLabel: '80%+', minProb: 0.80, isDefaultPrecision: false },
  { key: 'GE_75', label: '≥ 75% Leg Probability', shortLabel: '75%+', minProb: 0.75, isDefaultPrecision: false },
  { key: 'GE_70', label: '≥ 70% Leg Probability', shortLabel: '70%+', minProb: 0.70, isDefaultPrecision: false },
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

export function buildSpecsForProbabilityFilter(
  rawKey?: string | null,
  rawMinOddsKey?: string | null
): AccumulatorTierSpec[] {
  const preset = resolveFeaturedProbFilterPreset(rawKey);
  const oddsPreset = resolveFeaturedMinOddsPreset(rawMinOddsKey);
  const effectivePerLegMinOdd = oddsPreset.exclusive ? oddsPreset.minOdds + 0.01 : oddsPreset.minOdds;

  if (preset.isDefaultPrecision) {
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
    { tier: 'SAFE_TREBLE', name: 'Treble (3 Legs)', legs: 3, kelly: 0.22 },
    { tier: 'FOLD_5', name: '5-Fold Acca', legs: 5, kelly: 0.16 },
    { tier: 'FOLD_10', name: '10-Fold Acca', legs: 10, kelly: 0.10 },
    { tier: 'FOLD_15', name: '15-Fold Acca', legs: 15, kelly: 0.06 },
    { tier: 'FOLD_20', name: '20-Fold Acca', legs: 20, kelly: 0.04 },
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
    kellyMultiplier: 0.22,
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
    kellyMultiplier: 0.16,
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
    kellyMultiplier: 0.10,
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
    kellyMultiplier: 0.06,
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
    kellyMultiplier: 0.04,
    preferDistinctLeagues: true,
  },
];

// Default active specs point strictly to 3, 5, 10, 15, and 20 leg precision tiers.
export const FEATURED_TIER_SPECS: AccumulatorTierSpec[] = PRECISION_TIER_SPECS;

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

function bestPickForPrecisionLeg(
  candidate: FeaturedCandidateFixture,
  minLegEffectiveProb: number,
  maxLegEffectiveProb?: number,
  enforceStrictTierBFloor = true,
  minLegOdds?: number,
  minLegOddsExclusive = false
): QualifiedMarketPick | null {
  let best: QualifiedMarketPick | null = null;
  let bestEff = -1;
  let bestTierScore = -1;
  let bestComp = -Infinity;

  for (const pick of candidate.qualifiedPicks) {
    if (!matchesMinLegOddsConstraint(pick.odds, minLegOdds, minLegOddsExclusive)) continue;

    const eff = getEffectiveProb(pick);
    if (eff < minLegEffectiveProb) continue;
    if (maxLegEffectiveProb !== undefined && eff > maxLegEffectiveProb) continue;

    const mTier = pick.marketTier ?? classifyFeaturedMarketTier(pick.market.key);
    if (!mTier) continue;

    // For Tier B markets, require stricter leg floor >= 0.90 in strict PRECISION_90 mode
    if (enforceStrictTierBFloor && mTier === 'B' && eff < 0.90) continue;

    const tierScore = mTier === 'A' ? 2 : 1;
    if (
      eff > bestEff + 0.0005 ||
      (Math.abs(eff - bestEff) <= 0.0005 &&
        (tierScore > bestTierScore ||
          (tierScore === bestTierScore && (pick.compositeScore ?? 0) > bestComp)))
    ) {
      best = pick;
      bestEff = eff;
      bestTierScore = tierScore;
      bestComp = pick.compositeScore ?? 0;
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

function hasDistinctLeagues(slots: SelectedLegSlot[]): boolean {
  const seen = new Set<string>();
  for (const s of slots) {
    const lk = getLeagueKey(s.candidate.fixture);
    if (seen.has(lk)) return false;
    seen.add(lk);
  }
  return true;
}

/**
 * Selects the highest joint-probability combination of exact size `targetLegs` that satisfies
 * `combinedEffectiveProb >= spec.minCombinedProb`.
 * Strongly prefers distinct leagues across legs when a valid diversified combination exists.
 */
function solvePrecisionSlots(
  pool: FeaturedCandidateFixture[],
  spec: AccumulatorTierSpec
): SelectedLegSlot[] | null {
  const targetLegs = spec.maxLegs;
  if (pool.length < targetLegs) return null;

  const eligible: SelectedLegSlot[] = [];
  const seenFixtures = new Set<string>();
  const enforceStrictTierBFloor = spec.regime === 'PRECISION_90';
  for (const candidate of pool) {
    const cleanId = cleanFixtureId(candidate.fixture.id);
    if (seenFixtures.has(cleanId)) continue;
    const pick = bestPickForPrecisionLeg(
      candidate,
      spec.minLegEffectiveProb,
      spec.maxLegEffectiveProb,
      enforceStrictTierBFloor,
      spec.minLegOdds,
      spec.minLegOddsExclusive
    );
    if (!pick) continue;
    seenFixtures.add(cleanId);
    eligible.push({ candidate, pick });
  }

  if (eligible.length < targetLegs) return null;

  eligible.sort((a, b) => {
    const effDiff = getEffectiveProb(b.pick) - getEffectiveProb(a.pick);
    if (Math.abs(effDiff) > 0.0005) return effDiff;
    const tierA = (a.pick.marketTier ?? classifyFeaturedMarketTier(a.pick.market.key)) === 'A' ? 2 : 1;
    const tierB = (b.pick.marketTier ?? classifyFeaturedMarketTier(b.pick.market.key)) === 'A' ? 2 : 1;
    if (tierB !== tierA) return tierB - tierA;
    return (b.pick.compositeScore ?? 0) - (a.pick.compositeScore ?? 0);
  });

  if (targetLegs === 1) {
    const top = eligible[0];
    if (getEffectiveProb(top.pick) >= spec.minCombinedProb) {
      return [top];
    }
    return null;
  }

  // For 5, 10, 15, and 20-leg accumulators, use deterministic league-diversified selection in O(N).
  if (targetLegs >= 4) {
    const chosen: SelectedLegSlot[] = [];
    const chosenFixtureIds = new Set<string>();
    const usedLeagues = new Set<string>();

    if (spec.preferDistinctLeagues) {
      for (const slot of eligible) {
        if (chosen.length >= targetLegs) break;
        const lk = getLeagueKey(slot.candidate.fixture);
        if (usedLeagues.has(lk)) continue;
        usedLeagues.add(lk);
        chosen.push(slot);
        chosenFixtureIds.add(cleanFixtureId(slot.candidate.fixture.id));
      }
    }

    if (chosen.length < targetLegs) {
      for (const slot of eligible) {
        if (chosen.length >= targetLegs) break;
        const cid = cleanFixtureId(slot.candidate.fixture.id);
        if (chosenFixtureIds.has(cid)) continue;
        chosen.push(slot);
        chosenFixtureIds.add(cid);
      }
    }

    if (chosen.length === targetLegs && pickProductEffectiveProb(chosen) >= spec.minCombinedProb) {
      return chosen;
    }
    return null;
  }

  // For 2- or 3-leg slips, search top 24 safest legs exhaustively for optimal joint probability & league diversity.
  const window = eligible.slice(0, 24);

  const searchBest = (requireDistinctLeagues: boolean): SelectedLegSlot[] | null => {
    let bestCombo: SelectedLegSlot[] | null = null;
    let bestProb = -1;
    let bestCompSum = -Infinity;

    const current: SelectedLegSlot[] = [];
    const usedLeagues = new Set<string>();

    const dfs = (startIdx: number, runningProb: number) => {
      if (runningProb < spec.minCombinedProb) {
        return; // Pruning: multiplying by probabilities <= 1 can only decrease runningProb
      }
      const needed = targetLegs - current.length;
      if (needed === 0) {
        const compSum = current.reduce((sum, s) => sum + (s.pick.compositeScore ?? 0), 0);
        if (
          runningProb > bestProb + 0.0001 ||
          (Math.abs(runningProb - bestProb) <= 0.0001 && compSum > bestCompSum)
        ) {
          bestProb = runningProb;
          bestCompSum = compSum;
          bestCombo = current.slice();
        }
        return;
      }

      // Upper-bound prune using top `needed` remaining legs (window is sorted desc by effectiveProb)
      if (startIdx + needed > window.length) return;
      let upperBound = runningProb;
      for (let k = 0; k < needed; k++) {
        upperBound *= getEffectiveProb(window[startIdx + k].pick);
      }
      if (upperBound < spec.minCombinedProb) return;

      for (let i = startIdx; i <= window.length - needed; i++) {
        const slot = window[i];
        const lk = getLeagueKey(slot.candidate.fixture);
        if (requireDistinctLeagues && usedLeagues.has(lk)) continue;

        current.push(slot);
        if (requireDistinctLeagues) usedLeagues.add(lk);
        dfs(i + 1, runningProb * getEffectiveProb(slot.pick));
        current.pop();
        if (requireDistinctLeagues) usedLeagues.delete(lk);

        // Because window is strictly sorted descending by effectiveProb, once a valid combo
        // is found using the earliest diversified slots, we still allow ties within small tolerance
        if (bestCombo && runningProb * getEffectiveProb(slot.pick) < bestProb - 0.005) {
          break;
        }
      }
    };

    dfs(0, 1.0);
    return bestCombo;
  };

  if (spec.preferDistinctLeagues) {
    const diversified = searchBest(true);
    if (diversified && hasDistinctLeagues(diversified)) {
      return diversified;
    }
  }

  return searchBest(false);
}

export function buildFeaturedAccumulators(params: {
  batchDate: string;
  primaryPool: FeaturedCandidateFixture[];
  fullPool?: FeaturedCandidateFixture[];
  specs?: AccumulatorTierSpec[];
}): {
  accumulators: FeaturedAccumulatorGroupDTO[];
  extraUsedCandidates: FeaturedCandidateFixture[];
} {
  const { batchDate, primaryPool, fullPool = [], specs = PRECISION_TIER_SPECS } = params;
  const primaryIds = new Set(primaryPool.map((c) => cleanFixtureId(c.fixture.id)));
  const extraUsedMap = new Map<string, FeaturedCandidateFixture>();

  // Combine primary (today/nearest) slate first, then any additional verified slate fixtures
  const combinedPool: FeaturedCandidateFixture[] = [];
  const seenInPool = new Set<string>();
  for (const c of [...primaryPool, ...fullPool]) {
    const cid = cleanFixtureId(c.fixture.id);
    if (seenInPool.has(cid)) continue;
    seenInPool.add(cid);
    combinedPool.push(c);
  }

  // Strictly non-overlapping across active precision slips: once a fixture is used in a higher-confidence
  // slip, it is excluded from subsequent slips so every slip represents independent risk.
  const usedFixtureIds = new Set<string>();

  const accumulators: FeaturedAccumulatorGroupDTO[] = specs.map((spec) => {
    const unusedPrimary = primaryPool.filter((c) => !usedFixtureIds.has(cleanFixtureId(c.fixture.id)));
    const unusedAll = combinedPool.filter((c) => !usedFixtureIds.has(cleanFixtureId(c.fixture.id)));

    // Pass 1: Solve strictly from unused primary-slate fixtures
    let solved = solvePrecisionSlots(unusedPrimary, spec);

    // Pass 2: If primary slate is thin, check remaining unused verified fixtures (still zero overlap)
    if (!solved && unusedAll.length > unusedPrimary.length) {
      solved = solvePrecisionSlots(unusedAll, spec);
    }

    // Pass 3: If remaining unused pool has fewer than spec.maxLegs (e.g. 15-fold or 20-fold on mid-size slates),
    // allow independent slip construction across the full qualified pool (still distinct matches inside the slip).
    if (!solved && combinedPool.length >= spec.maxLegs) {
      solved = solvePrecisionSlots(combinedPool, spec);
    }

    if (!solved || solved.length === 0) {
      const eligibleCount = combinedPool.filter((c) =>
        bestPickForPrecisionLeg(
          c,
          spec.minLegEffectiveProb,
          spec.maxLegEffectiveProb,
          spec.regime === 'PRECISION_90',
          spec.minLegOdds,
          spec.minLegOddsExclusive
        )
      ).length;
      const rangeDesc =
        spec.maxLegEffectiveProb !== undefined
          ? `${(spec.minLegEffectiveProb * 100).toFixed(0)}%–${(spec.maxLegEffectiveProb * 100).toFixed(0)}%`
          : `${(spec.minLegEffectiveProb * 100).toFixed(0)}%+`;
      const oddDesc =
        spec.minLegOdds !== undefined && spec.minLegOdds > 1.05
          ? ` with ${spec.minLegOddsExclusive ? '>' : '≥'}${spec.minLegOdds.toFixed(2)} odd/leg`
          : '';
      const unavailableReason =
        combinedPool.length === 0
          ? spec.regime === 'PRECISION_90'
            ? `No upcoming verified fixtures passed the data-quality, proven-league, and Tier A/B safety gates${oddDesc}.`
            : `No upcoming fixtures matched the ${rangeDesc} probability range${oddDesc}.`
          : eligibleCount < spec.maxLegs
          ? `Only ${eligibleCount} qualified fixture${eligibleCount === 1 ? '' : 's'} matched ${rangeDesc}${oddDesc} (needs ${spec.maxLegs} distinct matches).`
          : `Available legs cannot reach the ${(spec.minCombinedProb * 100).toFixed(2)}%+ combined slip probability target.`;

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
        avgEvEdge: 0,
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
      usedFixtureIds.add(cid);
      if (!primaryIds.has(cid)) {
        extraUsedMap.set(cid, slot.candidate);
      }
    }

    const legItems: FeaturedAccumulatorLegItem[] = solved.map(({ candidate, pick }) => {
      const f = candidate.fixture;
      const effectiveProb = getEffectiveProb(pick);
      const marketTier = pick.marketTier ?? classifyFeaturedMarketTier(pick.market.key) ?? undefined;
      return {
        legId: `${batchDate}_${cleanFixtureId(f.id)}`,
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
        status: 'PENDING',
        homeScore: null,
        awayScore: null,
      };
    });

    const totalOdds = Number(
      solved.reduce((acc, s) => acc * s.pick.odds, 1.0).toFixed(2)
    );
    const combinedProb = Number(pickProductEffectiveProb(solved).toFixed(4));
    const avgEvEdge = Number(
      (solved.reduce((acc, s) => acc + s.pick.evEdge, 0) / solved.length).toFixed(4)
    );
    const avgKelly =
      solved.reduce((acc, s) => acc + s.pick.kellyStakeFraction, 0) / solved.length;
    const recommendedStakeFraction = Number(
      Math.min(0.10, Math.max(0.0025, avgKelly * spec.kellyMultiplier)).toFixed(4)
    );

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
      avgEvEdge,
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
