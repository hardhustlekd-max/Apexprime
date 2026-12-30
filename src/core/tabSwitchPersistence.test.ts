import test from 'node:test';
import assert from 'node:assert/strict';
import { ClientCache } from './clientCache.js';
import { EngineService } from '../services/engineService.js';

/**
 * Regression tests for "tab switching / navigation clears already-loaded
 * data, and the UI needs a refresh to load it again".
 *
 * One root cause was in the data layer, not the navigation: several
 * EngineService fetchers answered a transient sqliteBlocked gate with an
 * EMPTY payload (empty tips / empty bets / null standings), and the views
 * painted that empty payload over the data they already had. The gate
 * flips transiently (e.g. while it is still resolving after a reopen, or
 * while the server is waking), so the user came back to an empty tab and
 * had to refresh. Blocked responses must now return the cached data for
 * paint-first instead of an empty payload.
 */

const cachedTips = {
  success: true,
  regime: 'TOTAL_ODDS',
  count: 1,
  totalOdds: 2.5,
  tips: [
    {
      fixture: { id: 'fx-1', homeTeam: 'Home', awayTeam: 'Away' },
      market: { key: 'HOME_WIN', name: 'Home Win' },
      odds: 2.5,
      hasScrapedOdds: true,
      evEdge: 0.1,
      fairOdds: 2.2,
      impliedProb: 0.4,
      kellyStakeFraction: 0.05,
    },
  ],
  accumulators: [],
} as any;

const cachedBets = [
  {
    id: 'bet-1',
    stake: 100,
    totalOdds: 2.5,
    potentialWin: 250,
    currency: 'Birr',
    status: 'PENDING',
    selections: [],
    placedAt: new Date().toISOString(),
  },
] as any;

test('getFeaturedTips returns the cached accas (not an empty list) when Load Data is blocked', async () => {
  await ClientCache.setCachedFeaturedTips(cachedTips);
  EngineService.setClientLoadDataEnabled(false, true);
  try {
    const res = await EngineService.getFeaturedTips();
    assert.equal(res.sqliteBlocked, true);
    assert.equal(res.tips.length, 1);
    assert.equal(res.tips[0].fixture.id, 'fx-1');
  } finally {
    EngineService.setClientLoadDataEnabled(true, true);
  }
});

test('getFeaturedTips still returns an empty payload when blocked and nothing is cached', async () => {
  await ClientCache.clearScope('featured');
  EngineService.setClientLoadDataEnabled(false, true);
  try {
    const res = await EngineService.getFeaturedTips();
    assert.equal(res.sqliteBlocked, true);
    assert.equal(res.tips.length, 0);
  } finally {
    EngineService.setClientLoadDataEnabled(true, true);
  }
});

test('getBets returns the cached bets (not an empty list) when Load Data is blocked', async () => {
  ClientCache.setCachedBets(cachedBets);
  EngineService.setClientLoadDataEnabled(false, true);
  try {
    const bets = await EngineService.getBets();
    assert.equal(bets.length, 1);
    assert.equal(bets[0].id, 'bet-1');
  } finally {
    EngineService.setClientLoadDataEnabled(true, true);
  }
});

test('getBets still returns an empty list when blocked and nothing is cached', async () => {
  ClientCache.clearCachedBets();
  EngineService.setClientLoadDataEnabled(false, true);
  try {
    const bets = await EngineService.getBets();
    assert.deepEqual(bets, []);
  } finally {
    EngineService.setClientLoadDataEnabled(true, true);
  }
});
