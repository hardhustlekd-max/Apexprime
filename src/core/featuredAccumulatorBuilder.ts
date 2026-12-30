import {
  AccumulatorRegime,
  AccumulatorTier,
  cleanFixtureId,
  FeaturedAccumulatorGroupDTO,
  FeaturedAccumulatorLegItem,
  FeaturedMarketTier,
  Fixture,
  MarketOption,
  TOTAL_ODDS_ACCUMULATOR_TIERS,
} from './types.js';
import { normalizeDateStr } from './dateUtils.js';
import { getHistoryMarketCategory, isCoinFlipMarketKey, normalizeMarketKey } from './marketEvaluator.js';
import { deriveMarketProbabilitiesFromMatrix } from './poissonMarkets.js';
import type { MarketKey, PoissonPrediction } from './types.js';

// Only the >= 1.20 Melbet odds rule is enforced; all data-completeness and probability thresholds are removed.
export const TOTAL_ODDS_MIN_COMPLETENESS_SCORE = 0;
export const TOTAL_ODDS_MIN_PREDICTION_PROB = 0;
export const TOTAL_ODDS_MIN_MELBET_ODD = 1.20;

// Compatibility exports used by empirical calibration utilities
export const PRECISION_MIN_COMPLETENESS_SCORE = TOTAL_ODDS_MIN_COMPLETENESS_SCORE;

export function classifyFeaturedMarketTier(marketKey: string): FeaturedMarketTier | null {
  const key = String(marketKey || '').trim().toUpperCase();
  if (
    key === 'DOUBLE_CHANCE_1X' ||
    key === 'DOUBLE_CHANCE_X2' ||
    key === 'HOME_UNDER_25' ||
    key === 'AWAY_UNDER_25'
  ) {
    return 'A';
  }
  if (key === 'UNDER_35' || key === 'OVER_15' || key === 'HOME_WIN' || key === 'AWAY_WIN') {
    return 'B';
  }
  return null;
}

export function getTierRegime(tier: AccumulatorTier): AccumulatorRegime {
  if ((TOTAL_ODDS_ACCUMULATOR_TIERS as string[]).includes(tier)) {
    return 'TOTAL_ODDS';
  }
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

export interface TotalOddsCategorySpec {
  tier: AccumulatorTier;
  regime: 'TOTAL_ODDS';
  label: string;
  shortLabel: string;
  targetMinOdds: number;
  targetMaxOdds?: number;
  minOddsExclusive?: boolean;
  /** #8 regime: combined-probability floor for the band (lottery slips need a floor, not just odds). */
  targetMinCombinedProb?: number;
}

/**
 * #8 — same-fixture leg correlation. A scoreline cell (h, a) satisfies a
 * market leg iff the leg's outcome holds for that scoreline. Returns
 * `undefined` for legs whose joint probability cannot be read off the
 * scoreline matrix (DNB — stake returned on a draw — and any key this
 * function does not know); callers fall back to the product for those.
 */
export function legCellSatisfies(marketKey: string, h: number, a: number): boolean | undefined {
  const key = String(marketKey || '').trim().toUpperCase();
  const tot = h + a;
  const btts = h > 0 && a > 0;
  switch (key) {
    case 'HOME_WIN': return h > a;
    case 'DRAW': return h === a;
    case 'AWAY_WIN': return a > h;
    case 'DOUBLE_CHANCE_1X': return h >= a;
    case 'DOUBLE_CHANCE_X2': return a >= h;
    case 'DOUBLE_CHANCE_12': return h !== a;
    case 'OVER_15': return tot >= 2;
    case 'UNDER_15': return tot <= 1;
    case 'OVER_25': return tot >= 3;
    case 'UNDER_25': return tot <= 2;
    case 'OVER_35': return tot >= 4;
    case 'UNDER_35': return tot <= 3;
    case 'OVER_45': return tot >= 5;
    case 'UNDER_45': return tot <= 4;
    case 'BTTS_YES': return btts;
    case 'BTTS_NO': return !btts;
    case 'HOME_OVER_15': return h >= 2;
    case 'HOME_UNDER_15': return h <= 1;
    case 'HOME_OVER_25': return h >= 3;
    case 'HOME_UNDER_25': return h <= 2;
    case 'AWAY_OVER_15': return a >= 2;
    case 'AWAY_UNDER_15': return a <= 1;
    case 'AWAY_OVER_25': return a >= 3;
    case 'AWAY_UNDER_25': return a <= 2;
    case 'HOME_CLEAN_SHEET': return a === 0;
    case 'AWAY_CLEAN_SHEET': return h === 0;
    case 'HOME_WIN_TO_NIL': return h > a && a === 0;
    case 'AWAY_WIN_TO_NIL': return a > h && h === 0;
    case 'HANDICAP_HOME_MINUS_1': return h - a >= 2;
    case 'HANDICAP_AWAY_MINUS_1': return a - h >= 2;
    case 'MULTIGOALS_1_3': return tot >= 1 && tot <= 3;
    case 'MULTIGOALS_2_4': return tot >= 2 && tot <= 4;
    case 'MULTIGOALS_2_5': return tot >= 2 && tot <= 5;
    default: break;
  }
  // COMBO_* : result part + totals/BTTS part, e.g. COMBO_1X_OVER_25,
  // COMBO_BTTS_OVER_35, COMBO_12_BTTS.
  if (key.startsWith('COMBO_')) {
    const rest = key.slice('COMBO_'.length);
    const resultPart =
      rest.startsWith('1X_') ? '1X' : rest.startsWith('X2_') ? 'X2' : rest.startsWith('12_') ? '12' :
      rest.startsWith('1_') ? '1' : rest.startsWith('2_') ? '2' : rest.startsWith('X_') ? 'X' :
      rest === 'BTTS' ? null : null;
    const tail = resultPart ? rest.slice(resultPart.length + 1) : rest;
    const resultOk =
      resultPart === null ? true :
      resultPart === '1' ? h > a : resultPart === '2' ? a > h : resultPart === 'X' ? h === a :
      resultPart === '1X' ? h >= a : resultPart === 'X2' ? a >= h : h !== a;
    if (!resultOk) return false;
    if (tail === '' || tail === 'BTTS') return tail === 'BTTS' ? btts : true;
    return legCellSatisfies(tail, h, a);
  }
  return undefined;
}

/**
 * Exact joint probability of several legs from the SAME fixture, summed
 * over the scoreline matrix (#8). Cross-fixture legs stay independent
 * (product). Returns undefined when any leg is not matrix-readable.
 */
export function jointProbabilityFromMatrix(
  matrix: number[][] | undefined | null,
  marketKeys: string[]
): number | undefined {
  if (!matrix || !Array.isArray(matrix) || matrix.length === 0) return undefined;
  let sum = 0;
  for (let h = 0; h < matrix.length; h++) {
    if (!Array.isArray(matrix[h])) continue;
    for (let a = 0; a < matrix[h].length; a++) {
      const p = matrix[h][a] || 0;
      if (p <= 0) continue;
      let ok = true;
      for (const k of marketKeys) {
        const s = legCellSatisfies(k, h, a);
        if (s === undefined) return undefined;
        if (!s) { ok = false; break; }
      }
      if (ok) sum += p;
    }
  }
  return Number(Math.max(0, Math.min(1, sum)).toFixed(6));
}

/** Stats-only view of a fixture's prediction (#1) for acca probabilities. */
function statsViewOf(pred: PoissonPrediction | undefined): PoissonPrediction | null {
  if (!pred || pred.statsHomeWinProb === undefined) return null;
  return {
    ...pred,
    homeWinProb: pred.statsHomeWinProb,
    drawProb: pred.statsDrawProb ?? pred.drawProb,
    awayWinProb: pred.statsAwayWinProb ?? pred.awayWinProb,
    over15Prob: pred.statsOver15Prob ?? pred.over15Prob,
    over25Prob: pred.statsOver25Prob ?? pred.over25Prob,
    over35Prob: pred.statsOver35Prob ?? pred.over35Prob,
    bttsProb: pred.statsBttsProb ?? pred.bttsProb,
    probabilityMatrix: pred.statsProbabilityMatrix ?? pred.probabilityMatrix,
  };
}

export const TOTAL_ODDS_CATEGORY_SPECS: TotalOddsCategorySpec[] = [
  {
    tier: 'ODDS_4_8',
    regime: 'TOTAL_ODDS',
    label: '4 – 8x Odds',
    shortLabel: '4–8x',
    targetMinOdds: 4,
    targetMaxOdds: 8,
    targetMinCombinedProb: 0.05,
  },
  {
    tier: 'ODDS_8_20',
    regime: 'TOTAL_ODDS',
    label: '8 – 20x Odds',
    shortLabel: '8–20x',
    targetMinOdds: 8,
    targetMaxOdds: 20,
    targetMinCombinedProb: 0.02,
  },
  {
    tier: 'ODDS_20_50',
    regime: 'TOTAL_ODDS',
    label: '20 – 50x Odds',
    shortLabel: '20–50x',
    targetMinOdds: 20,
    targetMaxOdds: 50,
    targetMinCombinedProb: 0.008,
  },
  {
    tier: 'ODDS_50_100',
    regime: 'TOTAL_ODDS',
    label: '50 – 100x Odds',
    shortLabel: '50–100x',
    targetMinOdds: 50,
    targetMaxOdds: 100,
    targetMinCombinedProb: 0.003,
  },
  {
    tier: 'ODDS_100_300',
    regime: 'TOTAL_ODDS',
    label: '100 – 300x Odds',
    shortLabel: '100–300x',
    targetMinOdds: 100,
    targetMaxOdds: 300,
    targetMinCombinedProb: 0.001,
  },
  {
    tier: 'ODDS_300_600',
    regime: 'TOTAL_ODDS',
    label: '300 – 600x Odds',
    shortLabel: '300–600x',
    targetMinOdds: 300,
    targetMaxOdds: 600,
    targetMinCombinedProb: 0.0005,
  },
  {
    tier: 'ODDS_600_1200',
    regime: 'TOTAL_ODDS',
    label: '600 – 1200x Odds',
    shortLabel: '600–1200x',
    targetMinOdds: 600,
    targetMaxOdds: 1200,
    targetMinCombinedProb: 0.0002,
  },
  {
    tier: 'ODDS_1200_PLUS',
    regime: 'TOTAL_ODDS',
    label: '1200x+ Odds',
    shortLabel: '1200x+',
    targetMinOdds: 1200,
    minOddsExclusive: true,
    targetMinCombinedProb: 0.0001,
  },
];

export interface QualifiedPredictionPick {
  market: MarketOption;
  marketKey: string;
  marketCategory: string;
  modelProb: number;
  melbetOdds: number;
  fairOdds: number;
  impliedProb: number;
  evEdge: number;
}

export interface TotalOddsCandidateFixture {
  fixture: Fixture;
  completenessScore: number;
  picks: QualifiedPredictionPick[];
  primaryPick: QualifiedPredictionPick;
  leagueAccuracy?: number;
  convictionTier?: string;
  mostLikelyMarketKey?: string;
}

export interface WisePickScoreContext {
  leagueAccuracy?: number;
  convictionTier?: string;
  completenessScore?: number;
  isMostLikely?: boolean;
}

interface CandidateSlot {
  candidate: TotalOddsCandidateFixture;
  pick: QualifiedPredictionPick;
  cid: string;
  leagueKey: string;
  priorUses: number;
  isSeenCategory: boolean;
  slotScore: number;
}

/**
 * Ranks a >= 1.20 pick using wise prediction-engine scoring for high accuracy picks:
 * - Engine prediction probability is the primary backbone
 * - Engine signals (conviction tier, data completeness, proven league accuracy, primary outcome match)
 *   guide close rankings without hard cutoffs
 * - Positive-EV value relative to Melbet odds breaks ties cleanly
 * - Toss-up / coin-flip probabilities (<62%, especially <=55%) are steeply penalized so
 *   high-accuracy predictions always beat ~50% coin-flips
 */
export function computePickEfficiencyScore(
  pick: Pick<QualifiedPredictionPick, 'modelProb' | 'melbetOdds'> & { market?: { isMostLikely?: boolean } },
  contextOrLeagueAccuracy?: number | WisePickScoreContext
): number {
  const ctx: WisePickScoreContext =
    typeof contextOrLeagueAccuracy === 'number'
      ? { leagueAccuracy: contextOrLeagueAccuracy }
      : contextOrLeagueAccuracy || {};

  const p = Math.max(0.01, Math.min(0.995, Number(pick.modelProb) || 0.01));
  const o = Math.max(TOTAL_ODDS_MIN_MELBET_ODD, Number(pick.melbetOdds) || TOTAL_ODDS_MIN_MELBET_ODD);
  const ev = p * o - 1;
  const clampedEv = Math.max(-0.08, Math.min(0.10, ev));

  let coinFlipPenalty = 0;
  if (p < 0.62) {
    coinFlipPenalty += 0.35 * (0.62 - p);
  }
  if (p <= 0.55) {
    coinFlipPenalty += 0.12;
  }

  const isMostLikelyBonus = Boolean(ctx.isMostLikely ?? pick.market?.isMostLikely) ? 0.025 : 0;

  let convictionBonus = 0;
  if (ctx.convictionTier === 'ELITE') convictionBonus = 0.035;
  else if (ctx.convictionTier === 'HIGH') convictionBonus = 0.02;
  else if (ctx.convictionTier === 'SKIP') convictionBonus = -0.015;

  const dataBonus =
    ctx.completenessScore !== undefined && Number.isFinite(ctx.completenessScore)
      ? Math.max(-0.015, Math.min(0.015, 0.03 * (ctx.completenessScore - 0.5)))
      : 0;

  const leagueBonus =
    ctx.leagueAccuracy !== undefined && Number.isFinite(ctx.leagueAccuracy)
      ? Math.max(-0.03, Math.min(0.025, 0.06 * (ctx.leagueAccuracy - 0.58)))
      : 0;

  return Number(
    (
      p +
      0.20 * clampedEv +
      isMostLikelyBonus +
      convictionBonus +
      dataBonus +
      leagueBonus -
      coinFlipPenalty
    ).toFixed(6)
  );
}

function roundOdds(val: number): number {
  return Number(val.toFixed(2));
}

function matchesTargetBand(totalOdds: number, spec: TotalOddsCategorySpec): boolean {
  const rounded = roundOdds(totalOdds);
  if (spec.minOddsExclusive) {
    if (rounded <= spec.targetMinOdds) return false;
  } else if (rounded < spec.targetMinOdds) {
    return false;
  }
  if (spec.targetMaxOdds !== undefined && rounded > spec.targetMaxOdds) {
    return false;
  }
  return true;
}

function canReachLowerBound(prod: number, spec: TotalOddsCategorySpec): boolean {
  const rounded = roundOdds(prod);
  return spec.minOddsExclusive ? rounded > spec.targetMinOdds : rounded >= spec.targetMinOdds;
}

function withinUpperBound(prod: number, spec: TotalOddsCategorySpec): boolean {
  if (spec.targetMaxOdds === undefined) return true;
  return roundOdds(prod) <= spec.targetMaxOdds;
}

function getCandidateWiseScore(
  candidate: TotalOddsCandidateFixture,
  pick: QualifiedPredictionPick
): number {
  const normKey = normalizeMarketKey(pick.marketKey || pick.market.key);
  const isMl =
    Boolean(pick.market?.isMostLikely) ||
    Boolean(candidate.mostLikelyMarketKey && normalizeMarketKey(candidate.mostLikelyMarketKey) === normKey);
  return computePickEfficiencyScore(pick, {
    leagueAccuracy: candidate.leagueAccuracy,
    convictionTier:
      candidate.convictionTier ??
      candidate.fixture.mostLikelyOutcome?.convictionTier ??
      candidate.fixture.prediction?.mostLikelyOutcome?.convictionTier,
    completenessScore: candidate.completenessScore,
    isMostLikely: isMl,
  });
}

function scoreSlotForBand(
  candidate: TotalOddsCandidateFixture,
  pick: QualifiedPredictionPick,
  spec: TotalOddsCategorySpec
): number {
  let score = getCandidateWiseScore(candidate, pick);

  // Gentle band-odds affinity ONLY for strong predictions (>= 65%) so 4-8x / 8-20x
  // preserve higher-odds strong predictions for 100x+ bands without promoting coin flips.
  if (spec.targetMaxOdds !== undefined && spec.targetMaxOdds <= 20) {
    if (pick.melbetOdds <= 1.65 && pick.modelProb >= 0.68) score += 0.012;
  } else if (spec.targetMinOdds >= 100) {
    if (pick.melbetOdds >= 1.45 && pick.modelProb >= 0.65) score += 0.015;
  }

  return score;
}

function buildOrderedSlots(params: {
  candidates: TotalOddsCandidateFixture[];
  spec: TotalOddsCategorySpec;
  fixtureUseCount: Map<string, number>;
  usedMarketsByFixture: Map<string, Set<string>>;
  usedCategoriesByFixture: Map<string, Set<string>>;
  includeRepeatedFixtures: boolean;
  allowSeenMarketCategory: boolean;
  minModelProb?: number;
}): CandidateSlot[] {
  const {
    candidates,
    spec,
    fixtureUseCount,
    usedMarketsByFixture,
    usedCategoriesByFixture,
    includeRepeatedFixtures,
    allowSeenMarketCategory,
    minModelProb = 0,
  } = params;

  const slots: CandidateSlot[] = [];

  for (const candidate of candidates) {
    const cid = cleanFixtureId(candidate.fixture.id);
    const priorUses = fixtureUseCount.get(cid) || 0;
    if (!includeRepeatedFixtures && priorUses > 0) continue;

    const usedKeys = usedMarketsByFixture.get(cid);
    const usedCats = usedCategoriesByFixture.get(cid);
    const leagueKey = (candidate.fixture.leagueName || candidate.fixture.league || 'other').toLowerCase();

    for (const pick of candidate.picks) {
      // STRICT RULE KEPT: >= 1.20 Melbet odds; minModelProb is only used as a tiered pass preference.
      if (
        !Number.isFinite(pick.modelProb) ||
        pick.modelProb <= 0 ||
        pick.modelProb >= 1.0 ||
        pick.modelProb < minModelProb - 1e-6 ||
        !Number.isFinite(pick.melbetOdds) ||
        pick.melbetOdds < TOTAL_ODDS_MIN_MELBET_ODD - 1e-6
      ) {
        continue;
      }

      const normKey = normalizeMarketKey(pick.marketKey || pick.market.key);
      if (isCoinFlipMarketKey(normKey)) continue;
      if (usedKeys?.has(normKey)) continue;

      const cat = pick.marketCategory || getHistoryMarketCategory(normKey);
      const isSeenCategory = Boolean(priorUses > 0 && usedCats?.has(cat));
      if (isSeenCategory && !allowSeenMarketCategory) continue;

      slots.push({
        candidate,
        pick,
        cid,
        leagueKey,
        priorUses,
        isSeenCategory,
        slotScore: scoreSlotForBand(candidate, pick, spec),
      });
    }
  }

  slots.sort((a, b) => {
    const aReused = a.priorUses > 0 ? 1 : 0;
    const bReused = b.priorUses > 0 ? 1 : 0;
    if (aReused !== bReused) return aReused - bReused;

    if (a.isSeenCategory !== b.isSeenCategory) {
      return a.isSeenCategory ? 1 : -1;
    }

    if (a.priorUses !== b.priorUses) return a.priorUses - b.priorUses;

    const scoreDiff = b.slotScore - a.slotScore;
    if (Math.abs(scoreDiff) > 1e-6) return scoreDiff;

    const probDiff = b.pick.modelProb - a.pick.modelProb;
    if (Math.abs(probDiff) > 1e-6) return probDiff;

    if (Math.abs(b.pick.melbetOdds - a.pick.melbetOdds) > 1e-6) {
      return b.pick.melbetOdds - a.pick.melbetOdds;
    }

    return a.cid.localeCompare(b.cid);
  });

  return slots;
}

function computeSlipObjective(chosen: CandidateSlot[]): number {
  if (chosen.length === 0) return -Infinity;
  let sumWise = 0;
  let logProb = 0;
  const leagueCounts = new Map<string, number>();
  for (const s of chosen) {
    sumWise += getCandidateWiseScore(s.candidate, s.pick);
    logProb += Math.log(Math.max(1e-6, s.pick.modelProb));
    leagueCounts.set(s.leagueKey, (leagueCounts.get(s.leagueKey) || 0) + 1);
  }
  let excessLeagueLegs = 0;
  for (const count of leagueCounts.values()) {
    if (count > 2) excessLeagueLegs += count - 2;
  }
  const avgWise = sumWise / chosen.length;
  // Prioritize wise per-leg prediction strength while rewarding higher combined slip win probability & league diversity
  return avgWise + 0.15 * logProb - 0.03 * excessLeagueLegs;
}

function selectSearchSlots(slots: CandidateSlot[], maxPerFixture = 3, maxTotal = 120): CandidateSlot[] {
  const perFixtureCount = new Map<string, number>();
  const picked: CandidateSlot[] = [];
  for (const s of slots) {
    const c = perFixtureCount.get(s.cid) || 0;
    if (c >= maxPerFixture) continue;
    perFixtureCount.set(s.cid, c + 1);
    picked.push(s);
    if (picked.length >= maxTotal) break;
  }
  return picked;
}

function findSlotsForBand(
  slots: CandidateSlot[],
  spec: TotalOddsCategorySpec
): CandidateSlot[] | null {
  if (slots.length === 0) return null;

  // Quick upper-bound feasibility check across distinct matches (max odd per distinct match)
  const maxOddByFixture = new Map<string, number>();
  for (const slot of slots) {
    const prev = maxOddByFixture.get(slot.cid) ?? 1.0;
    if (slot.pick.melbetOdds > prev) {
      maxOddByFixture.set(slot.cid, slot.pick.melbetOdds);
    }
  }
  let maxPossibleProduct = 1.0;
  for (const odd of maxOddByFixture.values()) {
    maxPossibleProduct *= odd;
    if (maxPossibleProduct > (spec.targetMaxOdds ?? spec.targetMinOdds) * 100) break;
  }
  if (!canReachLowerBound(maxPossibleProduct, spec)) {
    return null;
  }

  // Pass A: Efficiency-first greedy scan across distinct matches
  const greedyChosen: CandidateSlot[] = [];
  const greedyCids = new Set<string>();
  let greedyProduct = 1.0;

  for (const slot of slots) {
    if (greedyCids.has(slot.cid)) continue;
    const nextProduct = greedyProduct * slot.pick.melbetOdds;
    if (!withinUpperBound(nextProduct, spec)) continue;

    greedyChosen.push(slot);
    greedyCids.add(slot.cid);
    greedyProduct = nextProduct;

    if (matchesTargetBand(greedyProduct, spec)) {
      break;
    }
  }

  // For unbounded upper target (1200x+), upgrade chosen legs to higher-odds >=1.20 picks
  // on the same matches and/or append remaining matches if greedy stopped short.
  if (spec.targetMaxOdds === undefined) {
    if (matchesTargetBand(greedyProduct, spec)) {
      return greedyChosen;
    }
    if (greedyChosen.length > 0) {
      const upgraded = greedyChosen.slice();
      let upProduct = greedyProduct;
      for (let i = upgraded.length - 1; i >= 0 && !matchesTargetBand(upProduct, spec); i--) {
        const current = upgraded[i];
        const altSlots = slots
          .filter((s) => s.cid === current.cid && s.pick.melbetOdds > current.pick.melbetOdds)
          .sort((a, b) => b.pick.melbetOdds - a.pick.melbetOdds);
        if (altSlots.length > 0) {
          const bestAlt = altSlots[0];
          upProduct = (upProduct / current.pick.melbetOdds) * bestAlt.pick.melbetOdds;
          upgraded[i] = bestAlt;
        }
      }
      if (matchesTargetBand(upProduct, spec)) {
        return upgraded;
      }
    }
    return null;
  }

  // Seed bestSolution with Pass A if it already landed inside [targetMinOdds, targetMaxOdds],
  // then run bounded branch-and-bound DFS maximizing slip combined probability & diversity.
  let bestSolution: CandidateSlot[] | null = matchesTargetBand(greedyProduct, spec)
    ? greedyChosen.slice()
    : null;
  let bestScore = bestSolution ? computeSlipObjective(bestSolution) : -Infinity;

  const searchSlots = selectSearchSlots(slots, 3, 120);
  const distinctMaxAfter: number[] = new Array(searchSlots.length + 1).fill(1.0);
  const slotWiseScores: number[] = searchSlots.map((s) =>
    getCandidateWiseScore(s.candidate, s.pick)
  );
  const suffixMaxWise: number[] = new Array(searchSlots.length + 1).fill(-Infinity);

  for (let i = searchSlots.length - 1; i >= 0; i--) {
    suffixMaxWise[i] = Math.max(slotWiseScores[i], suffixMaxWise[i + 1]);
    const maxMap = new Map<string, number>();
    for (let j = i; j < searchSlots.length; j++) {
      const cid = searchSlots[j].cid;
      const cur = maxMap.get(cid) ?? 1.0;
      if (searchSlots[j].pick.melbetOdds > cur) {
        maxMap.set(cid, searchSlots[j].pick.melbetOdds);
      }
    }
    let prod = 1.0;
    for (const v of maxMap.values()) {
      prod *= v;
      if (prod > spec.targetMaxOdds * 2) break;
    }
    distinctMaxAfter[i] = prod;
  }

  const chosen: CandidateSlot[] = [];
  const chosenCids = new Set<string>();
  let steps = 0;
  const MAX_STEPS = bestSolution ? 8_000 : 24_000;

  const dfs = (idx: number, currentProd: number, currentLogProb: number, currentSumWise: number) => {
    if (steps >= MAX_STEPS) return;
    steps++;

    if (matchesTargetBand(currentProd, spec)) {
      const obj = computeSlipObjective(chosen);
      if (obj > bestScore) {
        bestScore = obj;
        bestSolution = chosen.slice();
      }
      return;
    }
    if (idx >= searchSlots.length) return;
    if (!canReachLowerBound(currentProd * distinctMaxAfter[idx], spec)) return;

    if (bestSolution) {
      const curAvg = chosen.length > 0 ? currentSumWise / chosen.length : suffixMaxWise[idx];
      const maxPossibleAvg = Math.max(curAvg, suffixMaxWise[idx]);
      if (maxPossibleAvg + 0.15 * currentLogProb <= bestScore) return;
    }

    const slot = searchSlots[idx];
    if (!chosenCids.has(slot.cid)) {
      const nextProd = currentProd * slot.pick.melbetOdds;
      if (withinUpperBound(nextProd, spec)) {
        chosen.push(slot);
        chosenCids.add(slot.cid);
        dfs(
          idx + 1,
          nextProd,
          currentLogProb + Math.log(Math.max(1e-6, slot.pick.modelProb)),
          currentSumWise + slotWiseScores[idx]
        );
        chosen.pop();
        chosenCids.delete(slot.cid);
      }
    }
    if (steps < MAX_STEPS) {
      dfs(idx + 1, currentProd, currentLogProb, currentSumWise);
    }
  };

  dfs(0, 1.0, 0, 0);
  return bestSolution;
}

export function buildTotalOddsAccumulators(params: {
  batchDate: string;
  candidates: TotalOddsCandidateFixture[];
  specs?: TotalOddsCategorySpec[];
}): {
  accumulators: FeaturedAccumulatorGroupDTO[];
} {
  const {
    batchDate,
    candidates,
    specs = TOTAL_ODDS_CATEGORY_SPECS,
  } = params;

  const fixtureUseCount = new Map<string, number>();
  const usedMarketsByFixture = new Map<string, Set<string>>();
  const usedCategoriesByFixture = new Map<string, Set<string>>();

  const accumulators: FeaturedAccumulatorGroupDTO[] = specs.map((spec) => {
    // Tiered wise-prediction search so high-accuracy predictions (>=65%) are exhausted
    // (including unseen alternate market categories) BEFORE touching <=58% toss-up / coin-flip picks.
    const searchPasses: Array<{
      includeRepeatedFixtures: boolean;
      allowSeenMarketCategory: boolean;
      minModelProb: number;
    }> = [
      // 1A: Unused fixtures with high-accuracy predictions (>=65%)
      { includeRepeatedFixtures: false, allowSeenMarketCategory: false, minModelProb: 0.65 },
      // 1B: Unseen market category on high-accuracy predictions (>=65%)
      { includeRepeatedFixtures: true, allowSeenMarketCategory: false, minModelProb: 0.65 },
      // 1C: Unused fixtures with solid lean predictions (>=58%)
      { includeRepeatedFixtures: false, allowSeenMarketCategory: false, minModelProb: 0.58 },
      // 2: Unseen market category with solid lean predictions (>=58%)
      { includeRepeatedFixtures: true, allowSeenMarketCategory: false, minModelProb: 0.58 },
      // 3: Remaining unused >=1.20 fixtures (only when high-accuracy pool cannot reach band)
      { includeRepeatedFixtures: false, allowSeenMarketCategory: false, minModelProb: 0 },
      // 4: Remaining unseen market categories across >=1.20 picks
      { includeRepeatedFixtures: true, allowSeenMarketCategory: false, minModelProb: 0 },
      // 5: Final fallback allowing seen categories (still never repeating exact marketKey)
      { includeRepeatedFixtures: true, allowSeenMarketCategory: true, minModelProb: 0 },
    ];

    let solved: CandidateSlot[] | null = null;
    for (const pass of searchPasses) {
      solved = findSlotsForBand(
        buildOrderedSlots({
          candidates,
          spec,
          fixtureUseCount,
          usedMarketsByFixture,
          usedCategoriesByFixture,
          includeRepeatedFixtures: pass.includeRepeatedFixtures,
          allowSeenMarketCategory: pass.allowSeenMarketCategory,
          minModelProb: pass.minModelProb,
        }),
        spec
      );
      if (solved && solved.length > 0) break;
    }

    if (!solved || solved.length === 0) {
      const bandLabel = spec.targetMaxOdds
        ? `${spec.targetMinOdds}–${spec.targetMaxOdds}x`
        : `>${spec.targetMinOdds}x`;
      const unavailableReason =
        candidates.length === 0
          ? 'No upcoming predictions today have ≥1.20 Melbet odds.'
          : `Available qualifying predictions today cannot reach the ${bandLabel} total-odds band without duplicating match & market picks.`;

      return {
        id: `${batchDate}_${spec.tier}`,
        batchDate,
        tier: spec.tier,
        regime: spec.regime,
        label: spec.label,
        targetMinOdds: spec.targetMinOdds,
        targetMaxOdds: spec.targetMaxOdds,
        targetMinCombinedProb: spec.targetMinCombinedProb,
        available: false,
        unavailableReason,
        legCount: 0,
        totalOdds: 1.0,
        combinedProb: 0,
        avgLegProb: 0,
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
      const cid = slot.cid;
      fixtureUseCount.set(cid, (fixtureUseCount.get(cid) || 0) + 1);
      if (!usedMarketsByFixture.has(cid)) {
        usedMarketsByFixture.set(cid, new Set());
      }
      usedMarketsByFixture.get(cid)!.add(normalizeMarketKey(slot.pick.marketKey || slot.pick.market.key));

      if (!usedCategoriesByFixture.has(cid)) {
        usedCategoriesByFixture.set(cid, new Set());
      }
      usedCategoriesByFixture.get(cid)!.add(slot.pick.marketCategory);
    }

    // Order legs inside the slip by highest engine prediction percentage first
    const orderedSolved = solved.slice().sort((a, b) => {
      if (Math.abs(b.pick.modelProb - a.pick.modelProb) > 1e-6) {
        return b.pick.modelProb - a.pick.modelProb;
      }
      return b.pick.melbetOdds - a.pick.melbetOdds;
    });

    const marketMix: Record<string, number> = {};
    const leagueSet = new Set<string>();
    const categorySet = new Set<string>();

    const legs: FeaturedAccumulatorLegItem[] = orderedSolved.map(({ candidate, pick, cid }) => {
      const f = candidate.fixture;
      const cat = pick.marketCategory;
      marketMix[cat] = (marketMix[cat] || 0) + 1;
      categorySet.add(cat);
      leagueSet.add((f.leagueName || f.league || 'Other').toLowerCase());

      return {
        legId: `${batchDate}_${cid}_${normalizeMarketKey(pick.marketKey)}`,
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
        modelProb: Number(pick.modelProb.toFixed(4)),
        melbetOdds: Number(pick.melbetOdds.toFixed(2)),
        fairOdds: Number(pick.fairOdds.toFixed(2)),
        evEdge: Number(pick.evEdge.toFixed(4)),
        kellyFraction: 0,
        compositeScore: Number((pick.modelProb * 100).toFixed(2)),
        convictionTier: f.mostLikelyOutcome?.convictionTier || f.prediction?.mostLikelyOutcome?.convictionTier,
        leagueAccuracy: candidate.leagueAccuracy,
        effectiveProb: Number(pick.modelProb.toFixed(4)),
        completenessScore: Number(candidate.completenessScore.toFixed(3)),
        reuseCount: fixtureUseCount.get(cid) || 1,
        status: 'PENDING',
        homeScore: null,
        awayScore: null,
      };
    });

    const totalOddsRaw = orderedSolved.reduce((acc, s) => acc * s.pick.melbetOdds, 1.0);
    const totalOdds = Number(totalOddsRaw.toFixed(2));
    // #8: same-fixture legs are priced jointly from the scoreline matrix,
    // not multiplied as if independent. #1: leg probabilities for EV use
    // the stats-only view when the fixture has one (else the headline prob).
    const statsDerivedByFixture = new Map<string, Partial<Record<MarketKey, number>>>();
    const statsMatrixByFixture = new Map<string, number[][]>();
    for (const s of orderedSolved) {
      const pred = s.candidate.fixture.prediction;
      const sv = statsViewOf(pred);
      if (sv && !statsDerivedByFixture.has(s.cid)) {
        statsDerivedByFixture.set(s.cid, deriveMarketProbabilitiesFromMatrix(sv));
        statsMatrixByFixture.set(s.cid, sv.probabilityMatrix);
      }
    }
    const legStatsProb = (s: CandidateSlot): number =>
      statsDerivedByFixture.get(s.cid)?.[s.pick.marketKey as MarketKey] ?? s.pick.modelProb;
    const legsByFixture = new Map<string, CandidateSlot[]>();
    for (const s of orderedSolved) {
      const g = legsByFixture.get(s.cid) || [];
      g.push(s);
      legsByFixture.set(s.cid, g);
    }
    let combinedProbRaw = 1;
    for (const [cid, group] of legsByFixture) {
      if (group.length === 1) {
        combinedProbRaw *= legStatsProb(group[0]);
        continue;
      }
      const keys = group.map((g) => g.pick.marketKey);
      const mat =
        statsMatrixByFixture.get(cid) ??
        group[0].candidate.fixture.prediction?.probabilityMatrix;
      const joint = jointProbabilityFromMatrix(mat, keys);
      combinedProbRaw *= joint ?? group.reduce((acc, g) => acc * legStatsProb(g), 1);
    }
    const combinedProb = Number(combinedProbRaw.toFixed(6));
    const avgLegProb = Number(
      (orderedSolved.reduce((acc, s) => acc + s.pick.modelProb, 0) / orderedSolved.length).toFixed(4)
    );
    const slipEv = Number((combinedProbRaw * totalOddsRaw - 1).toFixed(4));
    const avgEvEdge = Number(
      (orderedSolved.reduce((acc, s) => acc + s.pick.evEdge, 0) / orderedSolved.length).toFixed(4)
    );
    // #8 regime: a slip is only published when it is positive-EV and clears
    // the band's combined-probability floor. High-odds bands are lottery
    // tickets; a negative-EV slip is not published as a featured pick.
    const belowProbFloor =
      spec.targetMinCombinedProb !== undefined && combinedProbRaw < spec.targetMinCombinedProb;
    const slipAvailable = slipEv > 0 && !belowProbFloor;
    const slipUnavailableReason = !slipAvailable
      ? belowProbFloor
        ? `Combined probability ${(combinedProbRaw * 100).toFixed(3)}% below ${spec.label} floor ${(spec.targetMinCombinedProb! * 100).toFixed(3)}%.`
        : `Negative slip EV (${slipEv}) — not published as a value slip.`
      : undefined;
    // Fractional Kelly on the slip (quarter-Kelly, capped at 5% of bankroll:
    // slips are high-variance). Was 0 with no stake guidance.
    const slipB = totalOddsRaw - 1;
    const slipFullKelly = slipB > 0 ? Math.max(0, (combinedProbRaw * slipB - (1 - combinedProbRaw)) / slipB) : 0;
    const recommendedStakeFraction = slipAvailable
      ? Number(Math.min(0.05, 0.25 * slipFullKelly).toFixed(4))
      : 0;

    return {
      id: `${batchDate}_${spec.tier}`,
      batchDate,
      tier: spec.tier,
      regime: spec.regime,
      label: spec.label,
      targetMinOdds: spec.targetMinOdds,
      targetMaxOdds: spec.targetMaxOdds,
      targetMinCombinedProb: spec.targetMinCombinedProb,
      available: slipAvailable,
      unavailableReason: slipUnavailableReason,
      legCount: legs.length,
      totalOdds,
      combinedProb,
      avgLegProb,
      slipEv,
      avgEvEdge,
      leagueCount: leagueSet.size,
      marketFamilyCount: categorySet.size,
      marketMix,
      recommendedStakeFraction,
      legs,
      status: 'PENDING',
      wonLegs: 0,
      lostLegs: 0,
      voidLegs: 0,
    };
  });

  return { accumulators };
}
