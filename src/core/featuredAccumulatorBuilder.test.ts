import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTotalOddsAccumulators,
  jointProbabilityFromMatrix,
  classifyFeaturedMarketTier,
  computePickEfficiencyScore,
  getTierRegime,
  QualifiedPredictionPick,
  TOTAL_ODDS_CATEGORY_SPECS,
  TOTAL_ODDS_MIN_COMPLETENESS_SCORE,
  TOTAL_ODDS_MIN_MELBET_ODD,
  TOTAL_ODDS_MIN_PREDICTION_PROB,
  TotalOddsCandidateFixture,
} from './featuredAccumulatorBuilder.js';
import { getHistoryMarketCategory } from './marketEvaluator.js';
import { applyMarketCalibration, buildMarketCalibrationFromRows } from './featuredCalibration.js';
import { Fixture, MarketKey, TOTAL_ODDS_ACCUMULATOR_TIERS } from './types.js';

function makePick(
  marketKey: MarketKey,
  modelProb: number,
  melbetOdds: number
): QualifiedPredictionPick {
  const fairOdds = Number((1 / Math.max(0.01, modelProb)).toFixed(2));
  const impliedProb = Number((1 / Math.max(1.01, melbetOdds)).toFixed(4));
  const evEdge = Number((modelProb * melbetOdds - 1).toFixed(4));
  return {
    market: {
      key: marketKey,
      name: marketKey,
      probability: modelProb,
      marketOdds: melbetOdds,
      evEdge,
      isPositiveEV: evEdge > 0,
      isBanker: modelProb >= 0.90,
    },
    marketKey,
    marketCategory: getHistoryMarketCategory(marketKey),
    modelProb,
    melbetOdds,
    fairOdds,
    impliedProb,
    evEdge,
  };
}

function makeCandidate(
  id: string,
  league: string,
  picks: QualifiedPredictionPick[],
  completenessScore = 0.95
): TotalOddsCandidateFixture {
  const sortedPicks = picks
    .slice()
    .sort((a, b) => computePickEfficiencyScore(b) - computePickEfficiencyScore(a));
  const fixture: Fixture = {
    id,
    providerId: 'FLASHSCORE',
    league,
    leagueName: league,
    homeTeam: `Home ${id}`,
    awayTeam: `Away ${id}`,
    matchDate: '2026-12-22',
    kickOffTime: '18:00',
    status: 'SCHEDULED',
    completenessScore,
  };
  return {
    fixture,
    completenessScore,
    picks: sortedPicks,
    primaryPick: sortedPicks[0],
  };
}

test('TOTAL_ODDS_CATEGORY_SPECS covers all 8 required total-odds bands and only enforces >= 1.20 odds rule', () => {
  assert.deepEqual(
    TOTAL_ODDS_CATEGORY_SPECS.map((s) => [s.tier, s.targetMinOdds, s.targetMaxOdds ?? null, Boolean(s.minOddsExclusive)]),
    [
      ['ODDS_4_8', 4, 8, false],
      ['ODDS_8_20', 8, 20, false],
      ['ODDS_20_50', 20, 50, false],
      ['ODDS_50_100', 50, 100, false],
      ['ODDS_100_300', 100, 300, false],
      ['ODDS_300_600', 300, 600, false],
      ['ODDS_600_1200', 600, 1200, false],
      ['ODDS_1200_PLUS', 1200, null, true],
    ]
  );

  for (const tier of TOTAL_ODDS_ACCUMULATOR_TIERS) {
    assert.equal(getTierRegime(tier), 'TOTAL_ODDS');
  }
  assert.equal(TOTAL_ODDS_MIN_COMPLETENESS_SCORE, 0);
  assert.equal(TOTAL_ODDS_MIN_PREDICTION_PROB, 0);
  assert.equal(TOTAL_ODDS_MIN_MELBET_ODD, 1.20);
  assert.equal(classifyFeaturedMarketTier('DOUBLE_CHANCE_1X'), 'A');
});

test('allows all data completeness levels and probabilities while strictly enforcing >= 1.20 Melbet odds', () => {
  const candidates: TotalOddsCandidateFixture[] = [
    // Low completeness (0.45) and <= 70% probability (0.64) MUST now be allowed when Melbet odd >= 1.20
    makeCandidate('low_data_ok', 'L1', [makePick('HOME_WIN', 0.88, 1.85)], 0.45),
    makeCandidate('mid_prob_ok', 'L2', [makePick('OVER_25', 0.64, 1.90)], 0.60),
    // 1.19 odd MUST be rejected (< 1.20)
    makeCandidate('odd_119', 'L3', [makePick('OVER_15', 0.92, 1.19)], 0.96),
    // Exact 1.20 odd MUST be allowed
    makeCandidate('odd_120_ok', 'L4', [makePick('HOME_OVER_15', 0.82, 1.20)], 0.50),
  ];

  const { accumulators } = buildTotalOddsAccumulators({
    batchDate: '2026-12-22',
    candidates,
    specs: [TOTAL_ODDS_CATEGORY_SPECS[0]], // 4-8x
  });

  const acc = accumulators[0];
  assert.equal(acc.available, true);
  assert.ok(acc.totalOdds >= 4 && acc.totalOdds <= 8, `expected 4-8x, got ${acc.totalOdds}`);

  const pickedIds = new Set(acc.legs.map((l) => l.fixtureId));
  assert.equal(pickedIds.has('odd_119'), false, '1.19 odd must never be selected');
  assert.equal(pickedIds.has('low_data_ok'), true);
  assert.equal(pickedIds.has('mid_prob_ok'), true);
  assert.equal(pickedIds.has('odd_120_ok'), true);

  for (const leg of acc.legs) {
    assert.ok(leg.melbetOdds >= 1.20, `expected >=1.20 odd, got ${leg.melbetOdds}`);
  }
});

test('optimizes slip combined win probability using log-probability efficiency instead of naive raw prob', () => {
  // 7 low-odds picks at 0.76 @ 1.22 (4.02x combined, combinedProb = 0.76^7 = 14.6%)
  // vs 3 efficient picks at 0.72 @ 1.62 (4.25x combined, combinedProb = 0.72^3 = 37.3%)
  const bloatedLowOdds: TotalOddsCandidateFixture[] = Array.from({ length: 7 }, (_, i) =>
    makeCandidate(`bloat_${i + 1}`, `LeagueA_${i}`, [makePick('OVER_15', 0.76, 1.22)], 0.95)
  );
  const efficientPicks: TotalOddsCandidateFixture[] = Array.from({ length: 3 }, (_, i) =>
    makeCandidate(`eff_${i + 1}`, `LeagueB_${i}`, [makePick('HOME_WIN', 0.72, 1.62)], 0.95)
  );

  const { accumulators } = buildTotalOddsAccumulators({
    batchDate: '2026-12-22',
    candidates: [...bloatedLowOdds, ...efficientPicks],
    specs: [TOTAL_ODDS_CATEGORY_SPECS[0]], // 4-8x
  });

  const acc = accumulators[0];
  assert.equal(acc.available, true);
  assert.ok(acc.totalOdds >= 4 && acc.totalOdds <= 8, `got ${acc.totalOdds}`);
  assert.deepEqual(
    acc.legs.map((l) => l.fixtureId).sort(),
    ['eff_1', 'eff_2', 'eff_3']
  );
  assert.ok(acc.combinedProb > 0.35, `expected high combinedProb >35%, got ${acc.combinedProb}`);
});

test('builds all 8 total-odds categories with zero match repetition when sufficient distinct matches exist', () => {
  const allMarkets: MarketKey[] = [
    'HOME_WIN',
    'AWAY_WIN',
    'DOUBLE_CHANCE_1X',
    'DOUBLE_CHANCE_X2',
    'OVER_15',
    'OVER_25',
    'UNDER_35',
    'BTTS_YES',
    'HOME_OVER_15',
    'COMBO_1X_OVER_15',
    'MULTIGOALS_1_3',
    'HANDICAP_HOME_MINUS_1',
  ];

  // Create 85 distinct qualifying matches with odds ~1.50-1.95 so every category can use fresh distinct matches
  const candidates: TotalOddsCandidateFixture[] = Array.from({ length: 85 }, (_, i) => {
    const mk = allMarkets[i % allMarkets.length];
    const prob = Number((0.93 - (i % 18) * 0.01).toFixed(4));
    const odd = Number((1.65 + (i % 5) * 0.12).toFixed(2));
    return makeCandidate(`uniq_${i + 1}`, `League_${(i % 15) + 1}`, [makePick(mk, prob, odd)], 0.95);
  });

  const { accumulators } = buildTotalOddsAccumulators({
    batchDate: '2026-12-22',
    candidates,
  });

  assert.equal(accumulators.length, 8);

  const seenFixturesAcrossAllSlips = new Set<string>();
  for (let i = 0; i < accumulators.length; i++) {
    const acc = accumulators[i];
    const spec = TOTAL_ODDS_CATEGORY_SPECS[i];
    assert.equal(acc.available, true, `${acc.tier} should be available`);
    if (spec.minOddsExclusive) {
      assert.ok(acc.totalOdds > spec.targetMinOdds, `${acc.tier} expected >${spec.targetMinOdds}, got ${acc.totalOdds}`);
    } else {
      assert.ok(acc.totalOdds >= spec.targetMinOdds, `${acc.tier} expected >=${spec.targetMinOdds}, got ${acc.totalOdds}`);
    }
    if (spec.targetMaxOdds !== undefined) {
      assert.ok(acc.totalOdds <= spec.targetMaxOdds, `${acc.tier} expected <=${spec.targetMaxOdds}, got ${acc.totalOdds}`);
    }

    const insideSlipFixtures = new Set<string>();
    for (const leg of acc.legs) {
      assert.ok(!insideSlipFixtures.has(leg.fixtureId), `duplicate fixture ${leg.fixtureId} inside ${acc.tier}`);
      insideSlipFixtures.add(leg.fixtureId);
      assert.ok(
        !seenFixturesAcrossAllSlips.has(leg.fixtureId),
        `fixture ${leg.fixtureId} repeated in ${acc.tier} despite plenty of unused matches`
      );
      seenFixturesAcrossAllSlips.add(leg.fixtureId);
    }
  }
});

test('repeats matches across categories only when fewer unused matches exist, and never repeats the same market on a match', () => {
  const candidates: TotalOddsCandidateFixture[] = Array.from({ length: 6 }, (_, i) =>
    makeCandidate(
      `scarce_${i + 1}`,
      `League_${i + 1}`,
      [
        makePick('HOME_WIN', 0.90 - i * 0.01, 2.05),
        makePick('OVER_25', 0.85 - i * 0.01, 2.15),
        makePick('BTTS_YES', 0.80 - i * 0.01, 2.25),
        makePick('HANDICAP_HOME_MINUS_1', 0.75 - i * 0.01, 2.45),
      ],
      0.96
    )
  );

  const { accumulators } = buildTotalOddsAccumulators({
    batchDate: '2026-12-22',
    candidates,
    specs: [
      TOTAL_ODDS_CATEGORY_SPECS[0], // 4-8x
      TOTAL_ODDS_CATEGORY_SPECS[1], // 8-20x
      TOTAL_ODDS_CATEGORY_SPECS[2], // 20-50x
    ],
  });

  const slip1 = accumulators[0];
  const slip2 = accumulators[1];
  const slip3 = accumulators[2];

  assert.equal(slip1.available, true);
  assert.equal(slip2.available, true);
  assert.equal(slip3.available, true);

  const slip1Ids = new Set(slip1.legs.map((l) => l.fixtureId));
  const slip2Ids = new Set(slip2.legs.map((l) => l.fixtureId));
  for (const id of slip2Ids) {
    assert.equal(slip1Ids.has(id), false, `slip 2 should consume unused fixtures before repeating ${id}`);
  }

  const marketsUsedPerFixture = new Map<string, Set<string>>();
  const categoriesUsedPerFixture = new Map<string, Set<string>>();

  for (const acc of [slip1, slip2, slip3]) {
    for (const leg of acc.legs) {
      if (!marketsUsedPerFixture.has(leg.fixtureId)) {
        marketsUsedPerFixture.set(leg.fixtureId, new Set());
      }
      if (!categoriesUsedPerFixture.has(leg.fixtureId)) {
        categoriesUsedPerFixture.set(leg.fixtureId, new Set());
      }
      const mSet = marketsUsedPerFixture.get(leg.fixtureId)!;
      const cSet = categoriesUsedPerFixture.get(leg.fixtureId)!;

      assert.equal(
        mSet.has(leg.marketKey),
        false,
        `marketKey ${leg.marketKey} was repeated on match ${leg.fixtureId}`
      );
      mSet.add(leg.marketKey);

      const cat = getHistoryMarketCategory(String(leg.marketKey));
      assert.equal(
        cSet.has(cat),
        false,
        `marketCategory ${cat} was repeated on match ${leg.fixtureId}`
      );
      cSet.add(cat);
    }
  }
});

test('marks unreachable bands as unavailable on thin slates without relaxing >= 1.20 odds rule', () => {
  const thinCandidates: TotalOddsCandidateFixture[] = [
    makeCandidate('thin_1', 'L1', [makePick('DOUBLE_CHANCE_1X', 0.88, 1.35)], 0.94),
    makeCandidate('thin_2', 'L2', [makePick('OVER_15', 0.84, 1.40)], 0.93),
  ];

  const { accumulators } = buildTotalOddsAccumulators({
    batchDate: '2026-12-22',
    candidates: thinCandidates,
  });

  for (const acc of accumulators) {
    assert.equal(acc.available, false, `${acc.tier} should be unavailable for max odds 1.89`);
  }
});

test('market calibration shrinkage calibrates all markets and <50% bands asymmetrically', () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({
    homeScore: i < 38 ? 0 : 2,
    awayScore: i < 38 ? 1 : 0,
    markets: [
      { key: 'DOUBLE_CHANCE_X2', probability: 0.92 },
      { key: 'BTTS_YES', probability: 0.40 },
    ],
  }));
  const snap = buildMarketCalibrationFromRows(rows, { priorStrength: 25 });
  const calibratedDc = applyMarketCalibration(0.92, 'DOUBLE_CHANCE_X2', snap);
  assert.ok(calibratedDc < 0.85, `expected strong downward penalty, got ${calibratedDc}`);
  assert.ok(snap.buckets.has('BTTS_YES'), 'expected BTTS_YES bucket to be tracked');
  assert.ok(snap.bandBuckets.has('LT_50'), 'expected LT_50 band bucket to be tracked');
});

test('prefers high-accuracy engine predictions over coin-flip ~50% picks across bands and skips ODD/EVEN coin flips', () => {
  const highAccuracyFixtures: TotalOddsCandidateFixture[] = Array.from({ length: 4 }, (_, i) =>
    makeCandidate(
      `hi_${i + 1}`,
      `Premier_${i + 1}`,
      [
        makePick('HOME_WIN', 0.82 - i * 0.02, 1.55),
        makePick('OVER_15', 0.79 - i * 0.01, 1.60),
        makePick('COMBO_1X_OVER_15', 0.74 - i * 0.01, 1.72),
      ],
      0.95
    )
  );
  // Add many unused ~50% coin-flip fixtures + a literal GOALS_ODD market
  const coinFlipFixtures: TotalOddsCandidateFixture[] = Array.from({ length: 12 }, (_, i) =>
    makeCandidate(
      `flip_${i + 1}`,
      `TossUp_${i + 1}`,
      [
        makePick('GOALS_ODD' as MarketKey, 0.51, 1.95),
        makePick('BTTS_YES', 0.51, 2.02),
      ],
      0.70
    )
  );

  const { accumulators } = buildTotalOddsAccumulators({
    batchDate: '2026-12-22',
    candidates: [...coinFlipFixtures, ...highAccuracyFixtures],
    specs: [
      TOTAL_ODDS_CATEGORY_SPECS[0], // 4-8x
      TOTAL_ODDS_CATEGORY_SPECS[1], // 8-20x
    ],
  });

  for (const acc of accumulators) {
    assert.equal(acc.available, true, `${acc.tier} should build from high-accuracy picks`);
    for (const leg of acc.legs) {
      assert.notEqual(leg.marketKey, 'GOALS_ODD');
      assert.ok(
        leg.fixtureId.startsWith('hi_'),
        `expected high-accuracy fixture, got coin-flip ${leg.fixtureId} (${leg.marketKey} @ ${leg.modelProb})`
      );
      assert.ok(leg.modelProb >= 0.65, `expected high-accuracy prob >=0.65, got ${leg.modelProb}`);
    }
  }
});

test('computePickEfficiencyScore ranks ELITE/HIGH conviction and engine primary picks ahead of coin-flips', () => {
  const eliteHighAcc = computePickEfficiencyScore(
    { modelProb: 0.78, melbetOdds: 1.32 },
    { leagueAccuracy: 0.74, convictionTier: 'ELITE', completenessScore: 0.96, isMostLikely: true }
  );
  const coinFlip = computePickEfficiencyScore(
    { modelProb: 0.52, melbetOdds: 2.05 },
    { leagueAccuracy: 0.50, convictionTier: 'MEDIUM', completenessScore: 0.60, isMostLikely: false }
  );
  assert.ok(eliteHighAcc > coinFlip + 0.30, `expected strong separation, got ${eliteHighAcc} vs ${coinFlip}`);
});


test('same-fixture legs use exact joint probability from the matrix, not the product (#8)', () => {
  // Home wins concentrate in high-scoring games: HOME_WIN = 0.30,
  // OVER_2.5 = 0.45, joint = 0.20 — the product (0.135) understates it
  // by a third. Multiplying independent probabilities is wrong here.
  const matrix = [
    [0.3, 0.05, 0.0],
    [0.05, 0.1, 0.05],
    [0.05, 0.2, 0.2],
  ];
  const joint = jointProbabilityFromMatrix(matrix, ['HOME_WIN', 'OVER_25']);
  assert.ok(joint !== undefined);
  const homeWin = matrix.flatMap((row, h) => row.map((p, a) => (h > a ? p : 0))).reduce((a, b) => a + b, 0);
  const over25 = matrix.flatMap((row, h) => row.map((p, a) => (h + a >= 3 ? p : 0))).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(homeWin - 0.3) < 1e-9, `homeWin ${homeWin}`);
  assert.ok(Math.abs(over25 - 0.45) < 1e-9, `over25 ${over25}`);
  assert.ok(Math.abs((joint ?? 0) - 0.2) < 1e-9, `joint ${joint} should be 0.2, not product 0.135`);
  assert.ok(Math.abs(homeWin * over25 - 0.135) < 1e-9);
});

test('negative-EV slips are not published as available (#8)', () => {
  const candidates = [
    makeCandidate('neg_ev_1', 'L1', [makePick('OVER_15', 0.6, 1.6)], 0.95),
    makeCandidate('neg_ev_2', 'L2', [makePick('OVER_15', 0.6, 1.6)], 0.95),
    makeCandidate('neg_ev_3', 'L3', [makePick('OVER_15', 0.6, 1.6)], 0.95),
  ];
  const { accumulators } = buildTotalOddsAccumulators({
    batchDate: '2026-12-22',
    candidates,
    specs: [TOTAL_ODDS_CATEGORY_SPECS[0]],
  });
  const acc = accumulators[0];
  assert.equal(acc.available, false, '0.6 @ 1.60 legs are negative EV; slip must not be available');
  assert.ok(acc.slipEv !== undefined && acc.slipEv < 0);
  assert.ok(acc.unavailableReason?.includes('Negative slip EV'));
});
