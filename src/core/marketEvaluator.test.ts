import test from 'node:test';
import assert from 'node:assert/strict';
import { getFixtureProbabilityForFilter, matchesProbabilityRange } from './marketEvaluator.js';
import type { Fixture } from './types.js';

function makeFixture(overrides: Partial<Fixture> = {}): Fixture {
  return {
    id: 'test-1',
    providerId: 'MELBET',
    league: 'E0',
    leagueName: 'Premier League',
    homeTeam: 'Home FC',
    awayTeam: 'Away FC',
    matchDate: '2026-12-23',
    kickOffTime: '15:00',
    status: 'SCHEDULED',
    prediction: {
      homeWinProb: 0.55,
      drawProb: 0.25,
      awayWinProb: 0.20,
      over25Prob: 0.42,
      bttsProb: 0.48,
      homeXG: 1.5,
      awayXG: 0.9,
      expectedGoals: 2.4,
      expectedTotalGoals: 2.4,
    } as any,
    highestPick: {
      key: 'DOUBLE_CHANCE_1X',
      name: '1X',
      market: '1X',
      probability: 0.80,
      probabilityPercent: 80,
      probabilityFormatted: '80.0',
    } as any,
    ...overrides,
  };
}

test('getFixtureProbabilityForFilter prefers activeMarketPick probability for specific/category markets', () => {
  const fixture = makeFixture({
    activeMarketPick: {
      key: 'OVER_15',
      label: 'Over 1.5 Goals',
      shortLabel: 'O1.5',
      probability: 0.74,
      probabilityPercent: 74,
      probabilityFormatted: '74.0',
      category: 'OVER_UNDER',
    },
  });

  // Without this fix, OVER_UNDER would return hardcoded over25Prob (0.42) and fail GE_70
  const prob = getFixtureProbabilityForFilter(fixture, 'OVER_UNDER');
  assert.equal(prob, 0.74);
  assert.equal(matchesProbabilityRange(prob, 'GE_70'), true);
  assert.equal(matchesProbabilityRange(prob, 'GE_80'), false);
});

test('getFixtureProbabilityForFilter falls back to category/headline probabilities when activeMarketPick is absent', () => {
  const fixture = makeFixture();
  assert.equal(getFixtureProbabilityForFilter(fixture, 'OVER_UNDER'), 0.42);
  assert.equal(getFixtureProbabilityForFilter(fixture, 'BTTS'), 0.48);
  assert.equal(getFixtureProbabilityForFilter(fixture, '1X2'), 0.55);
  assert.equal(getFixtureProbabilityForFilter(fixture, 'DOUBLE_CHANCE'), 0.80);
  assert.equal(getFixtureProbabilityForFilter(fixture, 'MOST_LIKELY'), 0.80);
});
