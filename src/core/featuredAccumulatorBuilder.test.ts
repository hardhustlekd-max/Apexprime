import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTotalOddsAccumulators,
  classifyFeaturedMarketTier,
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
  const sortedPicks = picks.slice().sort((a, b) => b.modelProb - a.modelProb);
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

test('TOTAL_ODDS_CATEGORY_SPECS covers all 8 required total-odds bands and regimes', () => {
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
  assert.equal(TOTAL_ODDS_MIN_COMPLETENESS_SCORE, 0.90);
  assert.equal(TOTAL_ODDS_MIN_PREDICTION_PROB, 0.70);
  assert.equal(TOTAL_ODDS_MIN_MELBET_ODD, 1.20);
  assert.equal(classifyFeaturedMarketTier('DOUBLE_CHANCE_1X'), 'A');
});

test('enforces >90% data completeness, >70% model prob, and >=1.20 Melbet odds gates strictly', () => {
  const candidates: TotalOddsCandidateFixture[] = [
    // Exact 0.90 completeness MUST be rejected (strictly > 90% required)
    makeCandidate('exact_90_data', 'L1', [makePick('HOME_WIN', 0.88, 1.85)], 0.90),
    // Below 0.90 completeness MUST be rejected
    makeCandidate('low_data', 'L2', [makePick('BTTS_YES', 0.85, 1.80)], 0.88),
    // Exact 0.70 modelProb MUST be rejected (strictly > 70% required)
    makeCandidate('exact_70_prob', 'L3', [makePick('OVER_25', 0.70, 1.90)], 0.96),
    // 1.19 odd MUST be rejected (< 1.20)
    makeCandidate('odd_119', 'L4', [makePick('OVER_15', 0.92, 1.19)], 0.96),
    // Valid picks across all diverse market types, including exact 1.20 odd and >0.70 prob
    makeCandidate('valid_1', 'L5', [makePick('COMBO_1X_OVER_15', 0.86, 1.55)], 0.95),
    makeCandidate('valid_2', 'L6', [makePick('BTTS_YES', 0.84, 1.75)], 0.94),
    makeCandidate('valid_3', 'L7', [makePick('MULTIGOALS_1_3', 0.82, 1.45)], 0.92),
    makeCandidate('valid_4', 'L8', [makePick('HOME_OVER_15', 0.78, 1.20)], 0.91),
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
  assert.equal(pickedIds.has('exact_90_data'), false);
  assert.equal(pickedIds.has('low_data'), false);
  assert.equal(pickedIds.has('exact_70_prob'), false);
  assert.equal(pickedIds.has('odd_119'), false);

  for (const leg of acc.legs) {
    assert.ok(leg.modelProb > 0.70, `expected >70% prob, got ${leg.modelProb}`);
    assert.ok(leg.melbetOdds >= 1.20, `expected >=1.20 odd, got ${leg.melbetOdds}`);
  }
});

test('allows all market types and prioritizes highest prediction percentage in each accumulator', () => {
  const candidates: TotalOddsCandidateFixture[] = [
    makeCandidate('m_low_prob', 'L1', [makePick('BTTS_YES', 0.72, 2.20)], 0.96),
    makeCandidate('m_mid_prob', 'L2', [makePick('OVER_25', 0.81, 2.10)], 0.96),
    makeCandidate('m_top_prob_a', 'L3', [makePick('COMBO_1X_OVER_15', 0.94, 2.05)], 0.96),
    makeCandidate('m_top_prob_b', 'L4', [makePick('HANDICAP_HOME_MINUS_1', 0.91, 2.15)], 0.96),
    makeCandidate('m_top_prob_c', 'L5', [makePick('HOME_OVER_15', 0.88, 1.40)], 0.96),
  ];

  const { accumulators } = buildTotalOddsAccumulators({
    batchDate: '2026-12-22',
    candidates,
    specs: [TOTAL_ODDS_CATEGORY_SPECS[0]], // 4-8x
  });

  const acc = accumulators[0];
  assert.equal(acc.available, true);
  assert.ok(acc.totalOdds >= 4 && acc.totalOdds <= 8, `got ${acc.totalOdds}`);
  // Highest probability matches (0.94 and 0.91 -> 2.05 * 2.15 = 4.41x) must be picked ahead of 0.81/0.72
  assert.deepEqual(
    acc.legs.map((l) => l.fixtureId),
    ['m_top_prob_a', 'm_top_prob_b']
  );
  assert.ok(acc.legs[0].modelProb >= acc.legs[1].modelProb);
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
  // Only 6 distinct matches, each with multiple distinct qualifying market categories.
  // Building 4-8x, 8-20x, and 20-50x forces cross-category reuse once unused matches run out.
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
      TOTAL_ODDS_CATEGORY_SPECS[0], // 4-8x (uses 2 matches: ~4.20x)
      TOTAL_ODDS_CATEGORY_SPECS[1], // 8-20x (uses remaining 4 unused matches first: ~17.6x)
      TOTAL_ODDS_CATEGORY_SPECS[2], // 20-50x (0 unused left -> must repeat matches with DIFFERENT market types)
    ],
  });

  const slip1 = accumulators[0];
  const slip2 = accumulators[1];
  const slip3 = accumulators[2];

  assert.equal(slip1.available, true);
  assert.equal(slip2.available, true);
  assert.equal(slip3.available, true);

  // Slip 1 + Slip 2 together use distinct matches first (zero overlap between slip 1 and slip 2)
  const slip1Ids = new Set(slip1.legs.map((l) => l.fixtureId));
  const slip2Ids = new Set(slip2.legs.map((l) => l.fixtureId));
  for (const id of slip2Ids) {
    assert.equal(slip1Ids.has(id), false, `slip 2 should consume unused fixtures before repeating ${id}`);
  }

  // Across ALL slips, no fixture may ever have the same marketKey OR marketCategory repeated if unseen categories exist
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

test('marks unreachable bands as unavailable on thin slates without relaxing odds/prob/data rules', () => {
  const thinCandidates: TotalOddsCandidateFixture[] = [
    makeCandidate('thin_1', 'L1', [makePick('DOUBLE_CHANCE_1X', 0.88, 1.35)], 0.94),
    makeCandidate('thin_2', 'L2', [makePick('OVER_15', 0.84, 1.40)], 0.93),
  ];

  const { accumulators } = buildTotalOddsAccumulators({
    batchDate: '2026-12-22',
    candidates: thinCandidates,
  });

  // Max possible total odds is 1.35 * 1.40 = 1.89 < 4.0, so every category must report available=false
  for (const acc of accumulators) {
    assert.equal(acc.available, false, `${acc.tier} should be unavailable for max odds 1.89`);
  }
});

test('market calibration shrinkage penalizes overconfident markets asymmetrically', () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({
    homeScore: i < 38 ? 0 : 2,
    awayScore: i < 38 ? 1 : 0,
    markets: [{ key: 'DOUBLE_CHANCE_X2', probability: 0.92 }],
  }));
  const snap = buildMarketCalibrationFromRows(rows, { priorStrength: 25 });
  const calibrated = applyMarketCalibration(0.92, 'DOUBLE_CHANCE_X2', snap);
  assert.ok(calibrated < 0.85, `expected strong downward penalty, got ${calibrated}`);
});
