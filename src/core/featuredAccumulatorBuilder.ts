import {
  AccumulatorTier,
  cleanFixtureId,
  FeaturedAccumulatorGroupDTO,
  FeaturedAccumulatorLegItem,
  Fixture,
  MarketOption,
} from './types.js';
import { normalizeDateStr } from './dateUtils.js';

export interface QualifiedMarketPick {
  market: MarketOption;
  odds: number;
  evEdge: number;
  fairOdds: number;
  impliedProb: number;
  kellyStakeFraction: number;
  compositeScore: number;
  steamDelta?: number;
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
}

export interface AccumulatorTierSpec {
  tier: AccumulatorTier;
  label: string;
  targetMinOdds: number;
  targetMaxOdds?: number;
  maxLegs: number;
  kellyMultiplier: number;
  softMaxMultiplier: number;
  hardMaxMultiplier: number;
  exactMaxBound: boolean;
}

export const FEATURED_TIER_SPECS: AccumulatorTierSpec[] = [
  {
    tier: 'LOW',
    label: 'Low Risk (1.80x – 3.50x)',
    targetMinOdds: 1.80,
    targetMaxOdds: 3.50,
    maxLegs: 6,
    kellyMultiplier: 0.35,
    softMaxMultiplier: 1.25,
    hardMaxMultiplier: 1.50,
    exactMaxBound: false,
  },
  {
    tier: 'MEDIUM',
    label: 'Medium Target (3.50x – 8.00x)',
    targetMinOdds: 3.50,
    targetMaxOdds: 8.00,
    maxLegs: 10,
    kellyMultiplier: 0.22,
    softMaxMultiplier: 1.25,
    hardMaxMultiplier: 1.50,
    exactMaxBound: false,
  },
  {
    tier: 'MEGA',
    label: 'Mega Value (8.00x – 50.00x)',
    targetMinOdds: 8.00,
    targetMaxOdds: 50.00,
    maxLegs: 16,
    kellyMultiplier: 0.12,
    softMaxMultiplier: 1.0,
    hardMaxMultiplier: 1.0,
    exactMaxBound: true,
  },
  {
    tier: 'MEGA_50_200',
    label: 'Mega 50–200x (50.00x – 200.00x)',
    targetMinOdds: 50.00,
    targetMaxOdds: 200.00,
    maxLegs: 22,
    kellyMultiplier: 0.08,
    softMaxMultiplier: 1.0,
    hardMaxMultiplier: 1.0,
    exactMaxBound: true,
  },
  {
    tier: 'MEGA_200_400',
    label: 'Mega 200–400x (200.00x – 400.00x)',
    targetMinOdds: 200.00,
    targetMaxOdds: 400.00,
    maxLegs: 28,
    kellyMultiplier: 0.06,
    softMaxMultiplier: 1.0,
    hardMaxMultiplier: 1.0,
    exactMaxBound: true,
  },
  {
    tier: 'MEGA_400_800',
    label: 'Mega 400–800x (400.00x – 800.00x)',
    targetMinOdds: 400.00,
    targetMaxOdds: 800.00,
    maxLegs: 34,
    kellyMultiplier: 0.05,
    softMaxMultiplier: 1.0,
    hardMaxMultiplier: 1.0,
    exactMaxBound: true,
  },
  {
    tier: 'MEGA_800_2000',
    label: 'Mega 800–2000x (800.00x – 2000.00x)',
    targetMinOdds: 800.00,
    targetMaxOdds: 2000.00,
    maxLegs: 40,
    kellyMultiplier: 0.04,
    softMaxMultiplier: 1.0,
    hardMaxMultiplier: 1.0,
    exactMaxBound: true,
  },
];

interface SelectedLegSlot {
  candidate: FeaturedCandidateFixture;
  pick: QualifiedMarketPick;
}

function computeProductOdds(slots: SelectedLegSlot[]): number {
  let prod = 1.0;
  for (const s of slots) {
    prod *= s.pick.odds;
  }
  return prod;
}

function pickBestTargetOddsInRange(
  candidate: FeaturedCandidateFixture,
  currentOdds: number,
  targetMin: number,
  targetMax: number
): QualifiedMarketPick | null {
  const idealMid = Math.sqrt(targetMin * targetMax);
  let bestPick: QualifiedMarketPick | null = null;
  let bestScore = -Infinity;

  for (const pick of candidate.qualifiedPicks) {
    const next = Number((currentOdds * pick.odds).toFixed(2));
    if (next >= targetMin && next <= targetMax) {
      const distPenalty = Math.abs(Math.log(next / idealMid)) * 5;
      const rankScore = pick.compositeScore - distPenalty;
      if (rankScore > bestScore) {
        bestScore = rankScore;
        bestPick = pick;
      }
    }
  }
  return bestPick;
}

function solveSlotsForPool(
  pool: FeaturedCandidateFixture[],
  spec: AccumulatorTierSpec,
  priorUseCounts?: Map<string, number>
): SelectedLegSlot[] | null {
  if (pool.length === 0) return null;

  const getPriorUse = (c: FeaturedCandidateFixture): number =>
    priorUseCounts?.get(c.fixture.id) ?? 0;

  const softMax =
    spec.targetMaxOdds !== undefined
      ? spec.targetMaxOdds * spec.softMaxMultiplier
      : undefined;
  const hardMax =
    spec.targetMaxOdds !== undefined
      ? spec.targetMaxOdds * spec.hardMaxMultiplier
      : undefined;

  const slots: SelectedLegSlot[] = [];
  const usedIds = new Set<string>();
  let runningOdds = 1.0;

  if (!spec.exactMaxBound) {
    while (slots.length < spec.maxLegs) {
      const remaining = pool
        .filter((c) => !usedIds.has(c.fixture.id))
        .sort((a, b) => getPriorUse(a) - getPriorUse(b));
      if (remaining.length === 0) break;

      const minAvailUse = getPriorUse(remaining[0]);
      const leastUsedRemaining = remaining.filter((c) => getPriorUse(c) === minAvailUse);

      let chosenCandidate: FeaturedCandidateFixture | undefined;
      let chosenPick: QualifiedMarketPick | undefined;

      if (softMax !== undefined) {
        chosenCandidate =
          leastUsedRemaining.find((c) => runningOdds * c.primaryPick.odds <= softMax) ||
          remaining.find((c) => runningOdds * c.primaryPick.odds <= softMax);
        if (chosenCandidate) {
          chosenPick = chosenCandidate.primaryPick;
        } else {
          chosenCandidate = leastUsedRemaining[0];
          chosenPick = chosenCandidate.primaryPick;
        }
      } else {
        chosenCandidate = leastUsedRemaining[0];
        chosenPick = chosenCandidate.primaryPick;
      }

      usedIds.add(chosenCandidate.fixture.id);
      slots.push({ candidate: chosenCandidate, pick: chosenPick });
      runningOdds *= chosenPick.odds;

      if (runningOdds >= spec.targetMinOdds) {
        if (softMax === undefined || runningOdds <= softMax) {
          break;
        }
      }
    }

    const finalOdds = Number(runningOdds.toFixed(2));
    const isMet =
      slots.length > 0 &&
      finalOdds >= spec.targetMinOdds &&
      (hardMax === undefined || finalOdds <= hardMax);
    return isMet ? slots : null;
  }

  // Exact target band solver [targetMinOdds, targetMaxOdds] (used for Mega 8-50x and 50-2000x bands)
  const targetMax = spec.targetMaxOdds!;

  // Compute remaining max achievable odds suffix estimate to decide when higher-odd >=60% picks are needed
  const getMaxOddsPick = (c: FeaturedCandidateFixture): QualifiedMarketPick => {
    let best = c.primaryPick;
    for (const p of c.qualifiedPicks) {
      if (p.odds > best.odds) best = p;
    }
    return best;
  };

  while (slots.length < spec.maxLegs) {
    if (runningOdds >= spec.targetMinOdds && runningOdds <= targetMax) {
      break;
    }
    const remaining = pool
      .filter((c) => !usedIds.has(c.fixture.id))
      .sort((a, b) => getPriorUse(a) - getPriorUse(b));
    if (remaining.length === 0) break;

    const minAvailUse = getPriorUse(remaining[0]);
    const leastUsedRemaining = remaining.filter((c) => getPriorUse(c) === minAvailUse);
    const higherUseRemaining = remaining.filter((c) => getPriorUse(c) > minAvailUse);

    // 1. Check if any remaining fixture can land directly inside [targetMinOdds, targetMax]
    // Always prioritize least-used fixtures first so matches are not repeated unnecessarily.
    let directWinner: { candidate: FeaturedCandidateFixture; pick: QualifiedMarketPick; score: number } | null = null;
    const directSearchOrder =
      leastUsedRemaining.length > 0 ? [leastUsedRemaining, higherUseRemaining] : [remaining];
    for (const bucket of directSearchOrder) {
      if (bucket.length === 0) continue;
      for (const c of bucket.slice(0, Math.min(bucket.length, 30))) {
        const hitPick = pickBestTargetOddsInRange(c, runningOdds, spec.targetMinOdds, targetMax);
        if (hitPick) {
          const hitScore = hitPick.compositeScore + (hitPick.market.key === c.primaryPick.market.key ? 8 : 0);
          if (!directWinner || hitScore > directWinner.score) {
            directWinner = { candidate: c, pick: hitPick, score: hitScore };
          }
        }
      }
      if (directWinner) break;
    }
    if (directWinner) {
      usedIds.add(directWinner.candidate.fixture.id);
      slots.push({ candidate: directWinner.candidate, pick: directWinner.pick });
      runningOdds = computeProductOdds(slots);
      break;
    }

    // 2. Estimate whether primary picks alone from remaining fixtures can reach targetMinOdds
    const legsLeftAllowed = spec.maxLegs - slots.length;
    const lookahead = remaining.slice(0, legsLeftAllowed);
    let primaryReachable = runningOdds;
    for (const c of lookahead) {
      primaryReachable *= c.primaryPick.odds;
      if (primaryReachable >= spec.targetMinOdds) break;
    }
    const needOddsBoost = primaryReachable < spec.targetMinOdds;
    const neededAvgMultiplier =
      lookahead.length > 0
        ? Math.pow(Math.max(1, spec.targetMinOdds / Math.max(1, runningOdds)), 1 / lookahead.length)
        : 1.3;

    let selectedCandidate: FeaturedCandidateFixture | undefined;
    let selectedPick: QualifiedMarketPick | undefined;

    for (const bucket of [leastUsedRemaining, higherUseRemaining]) {
      if (bucket.length === 0) continue;
      for (const c of bucket) {
        const safePicks = c.qualifiedPicks.filter(
          (p) => Number((runningOdds * p.odds).toFixed(2)) <= targetMax
        );
        if (safePicks.length === 0) continue;

        if (!needOddsBoost) {
          selectedCandidate = c;
          selectedPick = safePicks[0];
          break;
        }

        // Prefer a pick whose odds >= neededAvgMultiplier while keeping high compositeScore
        const pacePick =
          safePicks.find((p) => p.odds >= neededAvgMultiplier) ||
          safePicks.reduce((best, p) => (p.odds > best.odds ? p : best), safePicks[0]);

        if (!selectedCandidate || !selectedPick) {
          selectedCandidate = c;
          selectedPick = pacePick;
        }
        // If pacePick already beats or equals neededAvgMultiplier, take the highest compositeScore candidate immediately
        if (pacePick.odds >= neededAvgMultiplier) {
          selectedCandidate = c;
          selectedPick = pacePick;
          break;
        }
        // Otherwise keep scanning within the same use-count bucket for the candidate with highest maxOddsPick
        const maxPick = getMaxOddsPick(c);
        if (maxPick.odds > selectedPick.odds && Number((runningOdds * maxPick.odds).toFixed(2)) <= targetMax) {
          selectedCandidate = c;
          selectedPick = maxPick;
        }
      }
      if (selectedCandidate && selectedPick) break;
    }

    if (!selectedCandidate || !selectedPick) {
      break;
    }

    usedIds.add(selectedCandidate.fixture.id);
    slots.push({ candidate: selectedCandidate, pick: selectedPick });
    runningOdds = computeProductOdds(slots);
  }

  // Phase 2: If runningOdds < targetMinOdds, upgrade existing slots to higher-odd >=60% markets within targetMax
  let guard = 0;
  while (Number(runningOdds.toFixed(2)) < spec.targetMinOdds && guard < 80) {
    guard++;
    let bestUpgradeIdx = -1;
    let bestUpgradePick: QualifiedMarketPick | null = null;
    let bestUpgradeMetric = -Infinity;

    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      const baseWithout = runningOdds / slot.pick.odds;

      for (const alt of slot.candidate.qualifiedPicks) {
        if (alt.odds <= slot.pick.odds + 0.005) continue;
        const nextTotal = Number((baseWithout * alt.odds).toFixed(2));
        if (nextTotal > targetMax) continue;

        if (nextTotal >= spec.targetMinOdds) {
          const metric = 10000 + alt.compositeScore;
          if (metric > bestUpgradeMetric) {
            bestUpgradeMetric = metric;
            bestUpgradeIdx = i;
            bestUpgradePick = alt;
          }
        } else {
          const oddsRatio = alt.odds / slot.pick.odds;
          const scoreDrop = Math.max(0, slot.pick.compositeScore - alt.compositeScore);
          const metric = oddsRatio * 100 - scoreDrop * 2;
          if (metric > bestUpgradeMetric) {
            bestUpgradeMetric = metric;
            bestUpgradeIdx = i;
            bestUpgradePick = alt;
          }
        }
      }
    }

    if (bestUpgradeIdx === -1 || !bestUpgradePick) break;
    slots[bestUpgradeIdx] = {
      ...slots[bestUpgradeIdx],
      pick: bestUpgradePick,
    };
    runningOdds = computeProductOdds(slots);
  }

  // Phase 3: If still below targetMinOdds because adding any unused leg overshoots targetMax,
  // try replacing a low-odds slot with an unused higher-odds candidate or dropping 1 leg to make room.
  if (Number(runningOdds.toFixed(2)) < spec.targetMinOdds && slots.length > 0) {
    const unused = pool
      .filter((c) => !usedIds.has(c.fixture.id))
      .sort((a, b) => getPriorUse(a) - getPriorUse(b));
    let fitted = false;

    for (let dropIdx = slots.length - 1; dropIdx >= 0 && !fitted; dropIdx--) {
      const dropped = slots[dropIdx];
      const baseWithout = runningOdds / dropped.pick.odds;
      for (const extra of unused) {
        const hit = pickBestTargetOddsInRange(extra, baseWithout, spec.targetMinOdds, targetMax);
        if (hit) {
          slots.splice(dropIdx, 1, { candidate: extra, pick: hit });
          runningOdds = computeProductOdds(slots);
          fitted = true;
          break;
        }
      }
    }
  }

  const finalOdds = Number(runningOdds.toFixed(2));
  if (slots.length > 0 && finalOdds >= spec.targetMinOdds && finalOdds <= targetMax) {
    return slots;
  }
  return null;
}

export function buildFeaturedAccumulators(params: {
  batchDate: string;
  primaryPool: FeaturedCandidateFixture[];
  fullPool: FeaturedCandidateFixture[];
  specs?: AccumulatorTierSpec[];
}): {
  accumulators: FeaturedAccumulatorGroupDTO[];
  extraUsedCandidates: FeaturedCandidateFixture[];
} {
  const { batchDate, primaryPool, fullPool, specs = FEATURED_TIER_SPECS } = params;
  const primaryIds = new Set(primaryPool.map((c) => c.fixture.id));
  const extraUsedMap = new Map<string, FeaturedCandidateFixture>();

  // Order fullPool so primaryPool (today) fixtures come first while preserving overall compositeScore ordering
  const prioritizedFullPool = [
    ...primaryPool,
    ...fullPool.filter((c) => !primaryIds.has(c.fixture.id)),
  ];

  // Track fixture appearances across accumulator slips so matches are never repeated
  // across tiers when enough qualifying matches exist.
  const globalUseCounts = new Map<string, number>();

  const accumulators: FeaturedAccumulatorGroupDTO[] = specs.map((spec) => {
    const unusedPrimaryPool = primaryPool.filter((c) => !globalUseCounts.has(c.fixture.id));
    const unusedFullPool = prioritizedFullPool.filter((c) => !globalUseCounts.has(c.fixture.id));

    // Pass 1: Strictly non-repeated matches from primary (today/nearest) slate
    let solved = solveSlotsForPool(unusedPrimaryPool, spec);

    // Pass 2: Strictly non-repeated matches across all upcoming Top Winning matches
    if (!solved && unusedFullPool.length > unusedPrimaryPool.length) {
      solved = solveSlotsForPool(unusedFullPool, spec);
    }

    // Pass 3: Only if unused qualifying matches alone cannot satisfy this tier's odds band,
    // allow controlled fallback that still uses all remaining unused matches first and
    // spreads any unavoidable repeats across the least-used fixtures.
    if (!solved && prioritizedFullPool.length > 0 && globalUseCounts.size > 0) {
      const leastRepeatedFullPool = prioritizedFullPool.slice().sort((a, b) => {
        const useDiff =
          (globalUseCounts.get(a.fixture.id) ?? 0) - (globalUseCounts.get(b.fixture.id) ?? 0);
        if (useDiff !== 0) return useDiff;
        const aPrimary = primaryIds.has(a.fixture.id) ? 0 : 1;
        const bPrimary = primaryIds.has(b.fixture.id) ? 0 : 1;
        if (aPrimary !== bPrimary) return aPrimary - bPrimary;
        return 0;
      });
      solved = solveSlotsForPool(leastRepeatedFullPool, spec, globalUseCounts);
    }

    if (!solved || solved.length === 0) {
      const unavailableReason =
        prioritizedFullPool.length === 0
          ? 'No upcoming Melbet-priced fixtures in Top Winning leagues clear the strict 60.0%+ model probability filter.'
          : `Available Top Winning league 60%+ picks cannot land inside ${spec.targetMinOdds.toFixed(2)}x–${spec.targetMaxOdds?.toFixed(2) ?? '2000.00'}x target range on current slate.`;

      return {
        id: `${batchDate}_${spec.tier}`,
        batchDate,
        tier: spec.tier,
        label: spec.label,
        targetMinOdds: spec.targetMinOdds,
        targetMaxOdds: spec.targetMaxOdds,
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
      const fid = slot.candidate.fixture.id;
      globalUseCounts.set(fid, (globalUseCounts.get(fid) ?? 0) + 1);
      if (!primaryIds.has(fid)) {
        extraUsedMap.set(fid, slot.candidate);
      }
    }

    const legItems: FeaturedAccumulatorLegItem[] = solved.map(({ candidate, pick }) => {
      const f = candidate.fixture;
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
        status: 'PENDING',
        homeScore: null,
        awayScore: null,
      };
    });

    const totalOdds = Number(
      solved.reduce((acc, s) => acc * s.pick.odds, 1.0).toFixed(2)
    );
    const combinedProb = Number(
      solved.reduce((acc, s) => acc * s.pick.market.probability, 1.0).toFixed(4)
    );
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
      label: spec.label,
      targetMinOdds: spec.targetMinOdds,
      targetMaxOdds: spec.targetMaxOdds,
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
