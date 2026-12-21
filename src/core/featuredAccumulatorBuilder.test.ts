import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFeaturedAccumulators,
  classifyFeaturedMarketTier,
  computeConservativeEffectiveProb,
  FeaturedCandidateFixture,
  PRECISION_TIER_SPECS,
  QualifiedMarketPick,
} from './featuredAccumulatorBuilder.js';
import {
  applyMarketCalibration,
  buildMarketCalibrationFromRows,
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

test('classifyFeaturedMarketTier separates Tier A/B from quarantined markets', () => {
  assert.equal(classifyFeaturedMarketTier('DOUBLE_CHANCE_1X'), 'A');
  assert.equal(classifyFeaturedMarketTier('DOUBLE_CHANCE_X2'), 'A');
  assert.equal(classifyFeaturedMarketTier('HOME_UNDER_25'), 'A');
  assert.equal(classifyFeaturedMarketTier('AWAY_UNDER_25'), 'A');
  assert.equal(classifyFeaturedMarketTier('HOME_UNDER_15'), 'A');
  assert.equal(classifyFeaturedMarketTier('AWAY_UNDER_15'), 'A');
  assert.equal(classifyFeaturedMarketTier('UNDER_35'), 'B');
  assert.equal(classifyFeaturedMarketTier('HOME_WIN'), 'B');
  // Quarantined markets must return null
  assert.equal(classifyFeaturedMarketTier('OVER_15'), null);
  assert.equal(classifyFeaturedMarketTier('UNDER_45'), null);
  assert.equal(classifyFeaturedMarketTier('COMBO_1X_OVER_15'), null);
  assert.equal(classifyFeaturedMarketTier('BTTS_YES'), null);
  assert.equal(classifyFeaturedMarketTier('MULTIGOALS_1_3'), null);
});

test('computeConservativeEffectiveProb never exceeds calibrated probability', () => {
  const eff1 = computeConservativeEffectiveProb({ calibratedProb: 0.92, impliedProb: 0.96 });
  assert.equal(eff1, 0.92);

  const eff2 = computeConservativeEffectiveProb({ calibratedProb: 0.94, impliedProb: 0.88 });
  assert.ok(eff2 < 0.94 && eff2 > 0.88);
  assert.equal(eff2, Number((0.94 * 0.65 + 0.88 * 0.35).toFixed(4)));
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
});

test('buildFeaturedAccumulators enforces >=90% combined prob, zero overlap, and league diversification', () => {
  const pool: FeaturedCandidateFixture[] = [
    makeCandidate('m1', 'L1', [makePick('DOUBLE_CHANCE_1X', 0.98, 1.06)]),
    makeCandidate('m2', 'L1', [makePick('HOME_UNDER_25', 0.975, 1.07)]),
    makeCandidate('m3', 'L2', [makePick('AWAY_UNDER_25', 0.97, 1.08)]),
    makeCandidate('m4', 'L3', [makePick('DOUBLE_CHANCE_X2', 0.968, 1.08)]),
    makeCandidate('m5', 'L4', [makePick('DOUBLE_CHANCE_1X', 0.966, 1.09)]),
    makeCandidate('m6', 'L5', [makePick('AWAY_UNDER_25', 0.965, 1.09)]),
  ];

  const { accumulators } = buildFeaturedAccumulators({
    batchDate: '2026-12-21',
    primaryPool: pool,
    specs: PRECISION_TIER_SPECS,
  });

  const usedFixtures = new Set<string>();
  for (const acc of accumulators) {
    assert.equal(acc.available, true, `${acc.tier} should be available`);
    assert.ok(acc.combinedProb >= (acc.targetMinCombinedProb ?? 0.90), `${acc.tier} combinedProb=${acc.combinedProb}`);

    const leaguesInSlip = new Set<string>();
    for (const leg of acc.legs) {
      assert.ok(!usedFixtures.has(leg.fixtureId), `fixture ${leg.fixtureId} reused across slips`);
      usedFixtures.add(leg.fixtureId);
      assert.ok(!leaguesInSlip.has(leg.league), `league ${leg.league} duplicated in ${acc.tier}`);
      leaguesInSlip.add(leg.league);
    }
  }
});

test('buildFeaturedAccumulators withholds slips honestly on thin slates without lowering thresholds', () => {
  // Only two 0.91 legs: combined 0.91 * 0.91 = 0.8281 < 0.90!
  const thinPool: FeaturedCandidateFixture[] = [
    makeCandidate('t1', 'L1', [makePick('DOUBLE_CHANCE_1X', 0.91, 1.12)]),
    makeCandidate('t2', 'L2', [makePick('DOUBLE_CHANCE_X2', 0.91, 1.12)]),
  ];

  const { accumulators } = buildFeaturedAccumulators({
    batchDate: '2026-12-21',
    primaryPool: thinPool,
    specs: PRECISION_TIER_SPECS,
  });

  assert.equal(accumulators.find((a) => a.tier === 'SAFE_SINGLE')?.available, false);
  assert.equal(accumulators.find((a) => a.tier === 'SAFE_DOUBLE')?.available, false);
  assert.equal(accumulators.find((a) => a.tier === 'SAFE_TREBLE')?.available, false);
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
