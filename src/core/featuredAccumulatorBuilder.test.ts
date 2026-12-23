import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFeaturedAccumulators,
  buildSpecsForProbabilityFilter,
  classifyFeaturedMarketTier,
  classifyMarketFamily,
  computeAccumulatorKellyStake,
  computeConservativeEffectiveProb,
  FEATURED_ACCA_DAY_RANGE_OPTIONS,
  FeaturedCandidateFixture,
  getTierMaxStakeCap,
  matchesFeaturedDayRange,
  MAX_FIXTURE_REUSE_SLIPS,
  PRECISION_TIER_SPECS,
  QualifiedMarketPick,
  resolveDeviggedMarketProb,
  resolveFeaturedDayRangePreset,
  resolveFeaturedProbFilterPreset,
  VALUE_MAX_CONSENSUS_GAP_UPPER,
  VALUE_PRECISION_DEFAULT_MIN_EV,
  VALUE_PRECISION_TIER_A_MIN_PROB,
  VALUE_PRECISION_TIER_SPECS,
} from './featuredAccumulatorBuilder.js';
import { getUtcDateStr } from './dateUtils.js';
import {
  applyMarketCalibration,
  buildMarketCalibrationFromRows,
  classifyFeaturedLeagueTier,
  evaluateFeaturedLeagueEligibility,
  passesFeaturedDataQualityGate,
} from './featuredCalibration.js';
import { Fixture, MarketKey } from './types.js';

function makePick(
  marketKey: MarketKey,
  effectiveProb: number,
  odds: number,
  opts?: { consensusGap?: number; compositeScore?: number }
): QualifiedMarketPick {
  const mTier = classifyFeaturedMarketTier(marketKey) ?? undefined;
  return {
    market: {
      key: marketKey,
      name: marketKey,
      probability: effectiveProb,
      isBanker: effectiveProb >= 0.90,
    },
    odds,
    evEdge: Number((effectiveProb * odds - 1).toFixed(4)),
    fairOdds: Number((1 / effectiveProb).toFixed(2)),
    impliedProb: Number((1 / odds).toFixed(4)),
    kellyStakeFraction: 0.02,
    compositeScore: opts?.compositeScore ?? 85,
    effectiveProb,
    calibratedProb: effectiveProb,
    consensusGap: opts?.consensusGap ?? 0.01,
    marketTier: mTier,
  };
}

function makeCandidate(
  id: string,
  league: string,
  picks: QualifiedMarketPick[],
  completenessScore = 0.95
): FeaturedCandidateFixture {
  const fixture: Fixture = {
    id,
    providerId: 'FLASHSCORE',
    league,
    leagueName: league,
    homeTeam: `Home ${id}`,
    awayTeam: `Away ${id}`,
    matchDate: '2026-12-21',
    kickOffTime: '18:00',
    status: 'SCHEDULED',
    completenessScore,
  };
  return {
    fixture,
    primaryPick: picks[0],
    qualifiedPicks: picks,
    leagueAccuracy: 80,
    leagueSettledMatches: 20,
    leagueWonMatches: 16,
    isTopWinningLeague: true,
    completenessScore,
  };
}

test('classifyFeaturedMarketTier separates Tier A/B from quarantined fragile markets', () => {
  assert.equal(classifyFeaturedMarketTier('DOUBLE_CHANCE_1X'), 'A');
  assert.equal(classifyFeaturedMarketTier('DOUBLE_CHANCE_X2'), 'A');
  assert.equal(classifyFeaturedMarketTier('HOME_UNDER_25'), 'A');
  assert.equal(classifyFeaturedMarketTier('AWAY_UNDER_25'), 'A');
  assert.equal(classifyFeaturedMarketTier('UNDER_35'), 'B');
  assert.equal(classifyFeaturedMarketTier('OVER_15'), 'B');
  assert.equal(classifyMarketFamily('OVER_15'), 'TOTAL_OVER');
  assert.equal(classifyFeaturedMarketTier('HOME_WIN'), 'B');
  assert.equal(classifyFeaturedMarketTier('AWAY_WIN'), 'B');
  // Quarantined fragile markets must return null
  assert.equal(classifyFeaturedMarketTier('HOME_UNDER_15'), null);
  assert.equal(classifyFeaturedMarketTier('AWAY_UNDER_15'), null);
  assert.equal(classifyFeaturedMarketTier('HOME_OVER_05'), null);
  assert.equal(classifyFeaturedMarketTier('AWAY_OVER_05'), null);
  assert.equal(classifyFeaturedMarketTier('OVER_25'), null);
  assert.equal(classifyFeaturedMarketTier('UNDER_45'), null);
  assert.equal(classifyFeaturedMarketTier('COMBO_1X_OVER_15'), null);
  assert.equal(classifyFeaturedMarketTier('BTTS_YES'), null);
  assert.equal(classifyFeaturedMarketTier('MULTIGOALS_1_3'), null);
});

test('computeConservativeEffectiveProb never exceeds calibrated probability and uses 0.55 weight', () => {
  const eff1 = computeConservativeEffectiveProb({ calibratedProb: 0.92, impliedProb: 0.96 });
  assert.equal(eff1, 0.92);

  const eff2 = computeConservativeEffectiveProb({ calibratedProb: 0.94, impliedProb: 0.88 });
  assert.ok(eff2 < 0.94 && eff2 > 0.88);
  assert.equal(eff2, Number((0.94 * 0.55 + 0.88 * 0.45).toFixed(4)));
});

test('evaluateFeaturedLeagueEligibility rejects unproven and losing leagues strictly', () => {
  // Unproven league (< 10 settled) must be rejected
  assert.equal(
    evaluateFeaturedLeagueEligibility({ perfSettled: 5, perfWinRate: 100, perfIsTopWinning: true }),
    false
  );
  // Losing league must be rejected
  assert.equal(
    evaluateFeaturedLeagueEligibility({ perfSettled: 20, perfWinRate: 48, isMostLosing: true }),
    false
  );
  // Volatile or simulation league must be rejected
  assert.equal(
    evaluateFeaturedLeagueEligibility({ perfSettled: 30, perfWinRate: 85, isVolatile: true }),
    false
  );
  // Proven winning league must pass
  assert.equal(
    evaluateFeaturedLeagueEligibility({ perfSettled: 15, perfWinRate: 73.3, perfIsTopWinning: true }),
    true
  );
  assert.equal(
    evaluateFeaturedLeagueEligibility({ accSettled: 12, accRate: 75 }),
    true
  );
});

test('classifyFeaturedLeagueTier separates PROVEN, CLEAN_UNPROVEN, and REJECTED leagues without single-loss bans', () => {
  // Single-match loss must NOT blacklist clean leagues like Premier League in VALUE_PRECISION
  assert.equal(
    classifyFeaturedLeagueTier({ perfSettled: 1, perfWinRate: 0, isMostLosing: true }),
    'CLEAN_UNPROVEN'
  );
  // Fresh league with no history is CLEAN_UNPROVEN (allowed with extra EV buffer)
  assert.equal(
    classifyFeaturedLeagueTier({ perfSettled: 0, perfWinRate: 0 }),
    'CLEAN_UNPROVEN'
  );
  // Proven losing sample, volatile, or simulation must always be REJECTED
  assert.equal(
    classifyFeaturedLeagueTier({ perfSettled: 6, perfWinRate: 45, isMostLosing: true }),
    'REJECTED'
  );
  assert.equal(
    classifyFeaturedLeagueTier({ perfSettled: 3, perfWinRate: 33.3 }),
    'REJECTED'
  );
  assert.equal(
    classifyFeaturedLeagueTier({ perfSettled: 20, perfWinRate: 80, isVolatile: true }),
    'REJECTED'
  );
  assert.equal(
    classifyFeaturedLeagueTier({ perfSettled: 20, perfWinRate: 80, isSimulation: true }),
    'REJECTED'
  );
  // Empirically winning leagues are PROVEN (highest ranking priority)
  assert.equal(
    classifyFeaturedLeagueTier({ perfSettled: 8, perfWinRate: 62.5 }),
    'PROVEN'
  );
  assert.equal(
    classifyFeaturedLeagueTier({ perfSettled: 5, perfWinRate: 80 }),
    'PROVEN'
  );
  assert.equal(
    classifyFeaturedLeagueTier({ accSettled: 8, accRate: 70 }),
    'PROVEN'
  );
});

test('VALUE_PRECISION honestly admits genuine +EV 70-80% legs against typical ~8.3% bookmaker overround', () => {
  assert.equal(VALUE_PRECISION_TIER_A_MIN_PROB, 0.70);
  // Example: odd 1.44 with ~8.3% overround -> fair prob ~0.642, calibrated model 0.738 (gap +0.096 <= 0.11)
  const melbetOdd = 1.44;
  const fairProb = 0.642;
  const calibratedProb = 0.738;
  const gap = calibratedProb - fairProb;
  assert.ok(gap <= VALUE_MAX_CONSENSUS_GAP_UPPER);
  const eff = computeConservativeEffectiveProb({
    calibratedProb,
    impliedProb: fairProb,
    modelWeight: 0.72,
  });
  const ev = eff * melbetOdd - 1;
  assert.ok(eff >= VALUE_PRECISION_TIER_A_MIN_PROB, `expected eff >= 0.70, got ${eff}`);
  assert.ok(ev >= VALUE_PRECISION_DEFAULT_MIN_EV, `expected positive EV >= ${VALUE_PRECISION_DEFAULT_MIN_EV}, got ${ev}`);

  // Wild outlier gap still gets rejected cleanly
  assert.ok(0.82 - fairProb > VALUE_MAX_CONSENSUS_GAP_UPPER);
});

test('passesFeaturedDataQualityGate enforces completeness, volatility, and conviction', () => {
  assert.equal(
    passesFeaturedDataQualityGate({
      hasPrediction: true,
      marketsCount: 10,
      convictionTier: 'HIGH',
      volatilityCoefficient: 1.0,
      completenessScore: 0.90,
    }),
    true
  );
  assert.equal(
    passesFeaturedDataQualityGate({
      hasPrediction: true,
      marketsCount: 10,
      convictionTier: 'HIGH',
      volatilityCoefficient: 1.0,
      completenessScore: 0.70,
    }),
    false
  );
  assert.equal(
    passesFeaturedDataQualityGate({
      hasPrediction: true,
      marketsCount: 10,
      convictionTier: 'SKIP',
      volatilityCoefficient: 1.0,
      completenessScore: 0.95,
    }),
    false
  );
  assert.equal(
    passesFeaturedDataQualityGate({
      hasPrediction: true,
      marketsCount: 10,
      convictionTier: 'ELITE',
      volatilityCoefficient: 1.25,
      completenessScore: 0.95,
    }),
    false
  );
  assert.equal(
    passesFeaturedDataQualityGate({
      hasPrediction: true,
      marketsCount: 10,
      convictionTier: 'HIGH',
      volatilityCoefficient: 1.0,
      completenessScore: undefined,
    }),
    false
  );
});

test('buildFeaturedAccumulators enforces precision tiers (3, 5, 10, 15, 20 legs) with zero Single/Double and league diversification', () => {
  assert.deepEqual(
    PRECISION_TIER_SPECS.map((s) => s.tier),
    ['SAFE_TREBLE', 'FOLD_5', 'FOLD_10', 'FOLD_15', 'FOLD_20']
  );

  const diversifiedMarkets: MarketKey[] = ['DOUBLE_CHANCE_1X', 'DOUBLE_CHANCE_X2', 'HOME_UNDER_25', 'AWAY_UNDER_25', 'UNDER_35', 'HOME_WIN', 'AWAY_WIN'];
  const pool: FeaturedCandidateFixture[] = Array.from({ length: 55 }, (_, i) =>
    makeCandidate(
      `m${i + 1}`,
      `L${(i % 25) + 1}`,
      [makePick(diversifiedMarkets[i % diversifiedMarkets.length], 0.975 - i * 0.0005, 1.07)],
      0.95
    )
  );

  const { accumulators } = buildFeaturedAccumulators({
    batchDate: '2026-12-21',
    primaryPool: pool,
    specs: PRECISION_TIER_SPECS,
  });

  assert.equal(accumulators.some((a) => a.tier === 'SAFE_SINGLE' || a.tier === 'SAFE_DOUBLE'), false);

  const usedFixtures = new Set<string>();
  const expectedLegs = [3, 5, 10, 15, 20];
  accumulators.forEach((acc, idx) => {
    assert.equal(acc.available, true, `${acc.tier} should be available`);
    assert.equal(acc.legCount, expectedLegs[idx]);
    assert.ok(acc.combinedProb >= (acc.targetMinCombinedProb ?? 0), `${acc.tier} combinedProb=${acc.combinedProb}`);

    const slipFixtures = new Set<string>();
    const leaguesInSlip = new Set<string>();
    for (const leg of acc.legs) {
      assert.ok(!slipFixtures.has(leg.fixtureId), `duplicate fixture ${leg.fixtureId} inside ${acc.tier}`);
      slipFixtures.add(leg.fixtureId);
      assert.ok(!usedFixtures.has(leg.fixtureId), `fixture ${leg.fixtureId} reused across slips on 55-match slate`);
      usedFixtures.add(leg.fixtureId);
      leaguesInSlip.add(leg.league);
    }
    assert.ok(leaguesInSlip.size >= Math.min(acc.legCount, 20));
  });
});

test('buildFeaturedAccumulators withholds slips honestly on thin slates without lowering thresholds', () => {
  const thinPool: FeaturedCandidateFixture[] = [
    makeCandidate('t1', 'L1', [makePick('DOUBLE_CHANCE_1X', 0.91, 1.12)]),
    makeCandidate('t2', 'L2', [makePick('DOUBLE_CHANCE_X2', 0.91, 1.12)]),
  ];

  const { accumulators } = buildFeaturedAccumulators({
    batchDate: '2026-12-21',
    primaryPool: thinPool,
    specs: PRECISION_TIER_SPECS,
  });

  for (const tier of ['SAFE_TREBLE', 'FOLD_5', 'FOLD_10', 'FOLD_15', 'FOLD_20'] as const) {
    assert.equal(accumulators.find((a) => a.tier === tier)?.available, false);
  }
});

test('market calibration shrinkage penalizes overconfident markets asymmetrically', () => {
  // Simulate 50 matches where DOUBLE_CHANCE_X2 predicted 0.92 but only won 76% (38/50)
  const rows = Array.from({ length: 50 }, (_, i) => ({
    homeScore: i < 38 ? 0 : 2,
    awayScore: i < 38 ? 1 : 0,
    markets: [{ key: 'DOUBLE_CHANCE_X2', probability: 0.92 }],
  }));
  const snap = buildMarketCalibrationFromRows(rows, { priorStrength: 25 });
  const calibrated = applyMarketCalibration(0.92, 'DOUBLE_CHANCE_X2', snap);
  assert.ok(calibrated < 0.85, `expected strong downward penalty, got ${calibrated}`);

  // Simulate 50 matches where DOUBLE_CHANCE_1X predicted 0.88 and won 100% — upward credit capped at +2pp
  const rowsPos = Array.from({ length: 50 }, () => ({
    homeScore: 2,
    awayScore: 0,
    markets: [{ key: 'DOUBLE_CHANCE_1X', probability: 0.88 }],
  }));
  const snapPos = buildMarketCalibrationFromRows(rowsPos, { priorStrength: 25 });
  const calPos = applyMarketCalibration(0.88, 'DOUBLE_CHANCE_1X', snapPos);
  assert.ok(calPos <= 0.9001, `expected upward cap at +2pp, got ${calPos}`);
});

test('buildSpecsForProbabilityFilter builds 3, 5, 10, 15, and 20-leg slips respecting upper bounds and Tier B markets', () => {
  const specs = buildSpecsForProbabilityFilter('RANGE_70_90');
  assert.deepEqual(
    specs.map((s) => [s.tier, s.maxLegs]),
    [
      ['SAFE_TREBLE', 3],
      ['FOLD_5', 5],
      ['FOLD_10', 10],
      ['FOLD_15', 15],
      ['FOLD_20', 20],
    ]
  );
  assert.equal(specs[0].minLegEffectiveProb, 0.70);
  assert.equal(specs[0].maxLegEffectiveProb, 0.90);

  const diversifiedRangeMarkets: MarketKey[] = ['HOME_WIN', 'DOUBLE_CHANCE_1X', 'HOME_UNDER_25', 'UNDER_35'];
  const pool: FeaturedCandidateFixture[] = [
    // 40 fixtures across 4 distinct market families (10 per family) to test all 5 tiers under strict diversity & reuse caps
    ...Array.from({ length: 40 }, (_, i) =>
      makeCandidate(
        `r${i + 1}`,
        `L${i + 1}`,
        [makePick(diversifiedRangeMarkets[i % diversifiedRangeMarkets.length], Number((0.83 - i * 0.002).toFixed(4)), 1.24)]
      )
    ),
    // Above upper bound (0.95 > 0.90) must be excluded in RANGE_70_90!
    makeCandidate('too_high', 'L99', [makePick('DOUBLE_CHANCE_1X', 0.95, 1.06)]),
    // Below lower bound (0.62 < 0.70) must be excluded in RANGE_70_90!
    makeCandidate('too_low', 'L98', [makePick('HOME_WIN', 0.62, 1.65)]),
  ];

  const { accumulators } = buildFeaturedAccumulators({
    batchDate: '2026-12-21',
    primaryPool: pool,
    specs,
  });

  for (const acc of accumulators) {
    assert.equal(acc.available, true, `expected ${acc.tier} available under RANGE_70_90`);
    const slipIds = new Set<string>();
    for (const leg of acc.legs) {
      assert.ok(leg.effectiveProb! >= 0.70 && leg.effectiveProb! <= 0.90, `leg prob ${leg.effectiveProb} out of 70-90%`);
      assert.ok(leg.melbetOdds > 1.20, `expected leg odd > 1.20, got ${leg.melbetOdds}`);
      assert.notEqual(leg.fixtureId, 'too_high');
      assert.notEqual(leg.fixtureId, 'too_low');
      assert.ok(!slipIds.has(leg.fixtureId), `duplicate leg inside ${acc.tier}`);
      slipIds.add(leg.fixtureId);
    }
  }
});

test('buildSpecsForProbabilityFilter enforces strict >1.20 min leg odds by default while keeping probability bounds', () => {
  const specs = buildSpecsForProbabilityFilter('GE_75'); // defaults to OVER_1_20 (> 1.20)
  assert.equal(specs[0].minLegEffectiveProb, 0.75);
  assert.equal(specs[0].minLegOdds, 1.20);
  assert.equal(specs[0].minLegOddsExclusive, true);

  const pool: FeaturedCandidateFixture[] = [
    // Exact 1.20 and below must be strictly excluded under OVER_1_20 even if probability is higher
    makeCandidate('exact_120', 'LEx1', [makePick('DOUBLE_CHANCE_1X', 0.88, 1.20)]),
    makeCandidate('low_118', 'LEx2', [makePick('DOUBLE_CHANCE_X2', 0.89, 1.18)]),
    // Odds > 1.20 with prob < 0.75 must be excluded by probability gate
    makeCandidate('low_prob', 'LEx3', [makePick('HOME_WIN', 0.72, 1.35)]),
    // 40 qualified legs (> 1.20 AND >= 75% prob) across 4 distinct market families
    ...Array.from({ length: 40 }, (_, i) => {
      const mks: MarketKey[] = ['HOME_UNDER_25', 'DOUBLE_CHANCE_1X', 'UNDER_35', 'HOME_WIN'];
      return makeCandidate(`ok${i + 1}`, `L${i + 1}`, [
        makePick(mks[i % mks.length], Number((0.83 - i * 0.0015).toFixed(4)), Number((1.22 + i * 0.005).toFixed(2))),
      ]);
    }),
  ];

  const { accumulators } = buildFeaturedAccumulators({
    batchDate: '2026-12-21',
    primaryPool: pool,
    specs,
  });

  for (const acc of accumulators) {
    assert.equal(acc.available, true, `expected ${acc.tier} available under GE_75 + OVER_1_20`);
    for (const leg of acc.legs) {
      assert.ok(leg.melbetOdds > 1.20, `expected leg odd > 1.20, got ${leg.melbetOdds}`);
      assert.ok((leg.effectiveProb ?? leg.modelProb) >= 0.75, `expected leg prob >= 75%, got ${leg.effectiveProb}`);
      assert.notEqual(leg.fixtureId, 'exact_120');
      assert.notEqual(leg.fixtureId, 'low_118');
      assert.notEqual(leg.fixtureId, 'low_prob');
    }
  }
});

test('FEATURED_ACCA_DAY_RANGE_OPTIONS supports Today, 2, 3, 4, 5, and 7 day windows accurately', () => {
  assert.deepEqual(
    FEATURED_ACCA_DAY_RANGE_OPTIONS.map((o) => [o.key, o.days]),
    [
      ['TODAY', 1],
      ['DAYS_2', 2],
      ['DAYS_3', 3],
      ['DAYS_4', 4],
      ['DAYS_5', 5],
      ['DAYS_7', 7],
    ]
  );

  assert.equal(resolveFeaturedDayRangePreset(undefined).key, 'TODAY');
  assert.equal(resolveFeaturedDayRangePreset('DAYS_4').days, 4);
  assert.equal(resolveFeaturedDayRangePreset('DAYS_5').days, 5);
  assert.equal(resolveFeaturedDayRangePreset('7D').key, 'DAYS_7');

  const base = new Date('2026-12-21T10:00:00Z');
  const d0 = { matchDate: getUtcDateStr(0, base), kickOffTime: '18:00' };
  const d1 = { matchDate: getUtcDateStr(1, base), kickOffTime: '18:00' };
  const d2 = { matchDate: getUtcDateStr(2, base), kickOffTime: '18:00' };
  const d3 = { matchDate: getUtcDateStr(3, base), kickOffTime: '18:00' };
  const d4 = { matchDate: getUtcDateStr(4, base), kickOffTime: '18:00' };
  const d6 = { matchDate: getUtcDateStr(6, base), kickOffTime: '18:00' };
  const d7 = { matchDate: getUtcDateStr(7, base), kickOffTime: '18:00' };

  assert.equal(matchesFeaturedDayRange(d0, 'TODAY', base), true);
  assert.equal(matchesFeaturedDayRange(d1, 'TODAY', base), false);

  assert.equal(matchesFeaturedDayRange(d1, 'DAYS_2', base), true);
  assert.equal(matchesFeaturedDayRange(d2, 'DAYS_2', base), false);

  assert.equal(matchesFeaturedDayRange(d2, 'DAYS_3', base), true);
  assert.equal(matchesFeaturedDayRange(d3, 'DAYS_3', base), false);

  assert.equal(matchesFeaturedDayRange(d3, 'DAYS_4', base), true);
  assert.equal(matchesFeaturedDayRange(d4, 'DAYS_4', base), false);

  assert.equal(matchesFeaturedDayRange(d4, 'DAYS_5', base), true);
  assert.equal(matchesFeaturedDayRange(d6, 'DAYS_5', base), false);

  assert.equal(matchesFeaturedDayRange(d6, 'DAYS_7', base), true);
  assert.equal(matchesFeaturedDayRange(d7, 'DAYS_7', base), false);
});


test('GE_1_20 accepts @1.20 odds inclusively while rejecting @1.19', () => {
  const specs = buildSpecsForProbabilityFilter('GE_80', 'GE_1_20');
  const pool: FeaturedCandidateFixture[] = [
    makeCandidate('below_119', 'L1', [makePick('DOUBLE_CHANCE_1X', 0.85, 1.19)]),
    makeCandidate('exact_120_a', 'L2', [makePick('DOUBLE_CHANCE_X2', 0.83, 1.20)]),
    makeCandidate('exact_120_b', 'L3', [makePick('HOME_UNDER_25', 0.82, 1.20)]),
    makeCandidate('above_122', 'L4', [makePick('AWAY_UNDER_25', 0.81, 1.22)]),
  ];

  const { accumulators } = buildFeaturedAccumulators({
    batchDate: '2026-12-21',
    primaryPool: pool,
    specs,
  });

  const treble = accumulators.find((a) => a.tier === 'SAFE_TREBLE');
  assert.equal(treble?.available, true);
  assert.equal(treble?.legs.length, 3);
  assert.equal(treble?.legs.some((l) => l.fixtureId === 'below_119'), false);
  assert.equal(treble?.legs.some((l) => l.fixtureId === 'exact_120_a' && l.melbetOdds === 1.20), true);
});

test('resolveDeviggedMarketProb removes overround via power method across 3-way, 2-way, DC, and fallback', () => {
  const fetchedAt = new Date().toISOString();
  const threeWay = resolveDeviggedMarketProb('HOME_WIN', 1.85, {
    provider: 'MELBET',
    homeOdds: 1.85,
    drawOdds: 3.60,
    awayOdds: 4.20,
    fetchedAt,
  });
  assert.equal(threeWay.devigSource, 'POWER_3WAY');
  assert.ok(threeWay.overround > 1.04);
  assert.ok(threeWay.fairProb < 1 / 1.85);

  const twoWay = resolveDeviggedMarketProb('UNDER_35', 1.35, {
    provider: 'MELBET',
    under35Odds: 1.35,
    over35Odds: 3.20,
    fetchedAt,
  });
  assert.equal(twoWay.devigSource, 'POWER_2WAY');
  assert.ok(twoWay.fairProb < 1 / 1.35);

  const dc = resolveDeviggedMarketProb('DOUBLE_CHANCE_1X', 1.25, {
    provider: 'MELBET',
    dc1XOdds: 1.25,
    dc12Odds: 1.30,
    dcX2Odds: 2.00,
    fetchedAt,
  });
  assert.equal(dc.devigSource, 'POWER_DC');
  assert.ok(dc.fairProb > 0.65 && dc.fairProb < 0.85, `unexpected dc fairProb ${dc.fairProb}`);
  assert.ok(dc.fairProb < 1 / 1.25, `expected dc fairProb below raw implied 0.80, got ${dc.fairProb}`);

  const fallback = resolveDeviggedMarketProb('HOME_UNDER_25', 1.30, null);
  assert.equal(fallback.devigSource, 'FALLBACK_DISCOUNT');
  assert.ok(fallback.fairProb < 1 / 1.30);
});

test('computeAccumulatorKellyStake returns strictly 0 on EV <= 0 and honors tier caps', () => {
  assert.equal(
    computeAccumulatorKellyStake({
      combinedProb: 0.50,
      totalOdds: 1.95,
      kellyMultiplier: 0.25,
      maxStakeCap: 0.03,
    }),
    0
  );
  assert.equal(
    computeAccumulatorKellyStake({
      combinedProb: 0.50,
      totalOdds: 2.00,
      kellyMultiplier: 0.25,
      maxStakeCap: 0.03,
    }),
    0
  );
  const pos = computeAccumulatorKellyStake({
    combinedProb: 0.60,
    totalOdds: 2.00,
    kellyMultiplier: 0.25,
    maxStakeCap: getTierMaxStakeCap(3),
  });
  assert.ok(pos > 0 && pos <= 0.03);
  assert.equal(getTierMaxStakeCap(5), 0.02);
  assert.equal(getTierMaxStakeCap(10), 0.01);
  assert.equal(getTierMaxStakeCap(15), 0.005);
  assert.equal(getTierMaxStakeCap(20), 0.005);
});

test('VALUE_PRECISION_70_80 is default preset and enforces market-family (<=40%) and reuse (<=2) caps', () => {
  assert.equal(resolveFeaturedProbFilterPreset(undefined).key, 'VALUE_PRECISION_70_80');
  assert.equal(resolveFeaturedProbFilterPreset('').isDefaultPrecision, true);
  assert.equal(VALUE_PRECISION_TIER_SPECS[0].regime, 'VALUE_PRECISION');

  const markets: MarketKey[] = ['DOUBLE_CHANCE_1X', 'HOME_UNDER_25', 'UNDER_35', 'HOME_WIN', 'AWAY_WIN'];
  const pool: FeaturedCandidateFixture[] = Array.from({ length: 24 }, (_, i) =>
    makeCandidate(`v${i + 1}`, `L${i + 1}`, [
      makePick(markets[i % markets.length], Number((0.80 - i * 0.001).toFixed(4)), 1.32),
    ])
  );

  const { accumulators } = buildFeaturedAccumulators({
    batchDate: '2026-12-22',
    primaryPool: pool,
    specs: VALUE_PRECISION_TIER_SPECS,
  });

  const fixtureUseCounts = new Map<string, number>();
  for (const acc of accumulators) {
    if (!acc.available) continue;
    const famCounts = new Map<string, number>();
    const famCap = acc.legCount <= 3 ? 2 : Math.ceil(acc.legCount * 0.40);
    for (const leg of acc.legs) {
      fixtureUseCounts.set(leg.fixtureId, (fixtureUseCounts.get(leg.fixtureId) ?? 0) + 1);
      const fam = classifyMarketFamily(String(leg.marketKey));
      famCounts.set(fam, (famCounts.get(fam) ?? 0) + 1);
    }
    for (const count of famCounts.values()) {
      assert.ok(count <= famCap, `market family cap violated in ${acc.tier}: ${count} > ${famCap}`);
    }
    assert.ok(acc.avgLegProb !== undefined && acc.avgLegProb >= VALUE_PRECISION_TIER_A_MIN_PROB);
    assert.ok(acc.slipEv !== undefined && acc.slipEv > 0);
    assert.ok((acc.marketFamilyCount ?? 0) >= 2);
  }
  for (const count of fixtureUseCounts.values()) {
    assert.ok(count <= MAX_FIXTURE_REUSE_SLIPS, `fixture reused ${count} times (> ${MAX_FIXTURE_REUSE_SLIPS})`);
  }
});

test('full-band hierarchical calibration shrinks overconfident 70-84% predictions', () => {
  const rows = Array.from({ length: 60 }, (_, i) => ({
    homeScore: i < 39 ? 1 : 0, // 65% actual win rate
    awayScore: i < 39 ? 0 : 2,
    markets: [{ key: 'HOME_WIN', probability: 0.78 }],
  }));
  const snap = buildMarketCalibrationFromRows(rows, { priorStrength: 25 });
  assert.ok(snap.overallBrierScore !== undefined && snap.overallBrierScore > 0);
  const calibrated = applyMarketCalibration(0.78, 'HOME_WIN', snap);
  assert.ok(calibrated < 0.75, `expected full-band shrinkage below 0.75, got ${calibrated}`);
});



