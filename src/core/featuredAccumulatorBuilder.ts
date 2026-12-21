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
import { normalizeDateStr } from './dateUtils.js';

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
  if (tier === 'SAFE_SINGLE' || tier === 'SAFE_DOUBLE' || tier === 'SAFE_TREBLE') {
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
  minCombinedProb: number;
  kellyMultiplier: number;
  preferDistinctLeagues: boolean;
}

export const PRECISION_TIER_SPECS: AccumulatorTierSpec[] = [
  {
    tier: 'SAFE_SINGLE',
    regime: 'PRECISION_90',
    label: 'Single Banker (92%+)',
    targetMinOdds: 1.05,
    targetMaxOdds: 1.35,
    minLegs: 1,
    maxLegs: 1,
    minLegEffectiveProb: 0.92,
    minCombinedProb: 0.92,
    kellyMultiplier: 0.40,
    preferDistinctLeagues: true,
  },
  {
    tier: 'SAFE_DOUBLE',
    regime: 'PRECISION_90',
    label: 'Safe Double (90%+ Slip)',
    targetMinOdds: 1.10,
    targetMaxOdds: 1.80,
    minLegs: 2,
    maxLegs: 2,
    minLegEffectiveProb: 0.90,
    minCombinedProb: PRECISION_TARGET_SLIP_PROB,
    kellyMultiplier: 0.30,
    preferDistinctLeagues: true,
  },
  {
    tier: 'SAFE_TREBLE',
    regime: 'PRECISION_90',
    label: 'Precision Treble (90%+ Slip)',
    targetMinOdds: 1.15,
    targetMaxOdds: 2.20,
    minLegs: 3,
    maxLegs: 3,
    minLegEffectiveProb: 0.92,
    minCombinedProb: PRECISION_TARGET_SLIP_PROB,
    kellyMultiplier: 0.22,
    preferDistinctLeagues: true,
  },
];

// Default active specs point strictly to the 90%+ precision short-slip tiers.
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
  minLegEffectiveProb: number
): QualifiedMarketPick | null {
  let best: QualifiedMarketPick | null = null;
  let bestEff = -1;
  let bestTierScore = -1;
  let bestComp = -Infinity;

  for (const pick of candidate.qualifiedPicks) {
    const eff = getEffectiveProb(pick);
    if (eff < minLegEffectiveProb) continue;

    const mTier = pick.marketTier ?? classifyFeaturedMarketTier(pick.market.key);
    if (!mTier) continue;

    // For Tier B markets, require stricter leg floor >= 0.90 regardless of tier spec
    if (mTier === 'B' && eff < 0.90) continue;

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
  for (const candidate of pool) {
    const cleanId = cleanFixtureId(candidate.fixture.id);
    if (seenFixtures.has(cleanId)) continue;
    const pick = bestPickForPrecisionLeg(candidate, spec.minLegEffectiveProb);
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

  // Cap search window to top 20 safest legs (targetLegs is 2 or 3, so max C(20,3)=1140 combinations).
  const window = eligible.slice(0, 20);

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

    if (!solved || solved.length === 0) {
      const eligibleCount = unusedAll.filter((c) => bestPickForPrecisionLeg(c, spec.minLegEffectiveProb)).length;
      const unavailableReason =
        combinedPool.length === 0
          ? 'No upcoming verified fixtures passed the data-quality, proven-league, and Tier A/B safety gates.'
          : eligibleCount < spec.maxLegs
          ? `Only ${eligibleCount} unused safe fixture${eligibleCount === 1 ? '' : 's'} cleared the ${(spec.minLegEffectiveProb * 100).toFixed(0)}%+ leg floor (needs ${spec.maxLegs} distinct matches). Thresholds are never lowered.`
          : `Available safe legs cannot reach the ${(spec.minCombinedProb * 100).toFixed(0)}%+ combined slip probability target without lowering accuracy gates.`;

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
