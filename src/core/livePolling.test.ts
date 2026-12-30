import test from 'node:test';
import assert from 'node:assert/strict';
import { patchBetsWithLiveScores } from './liveBetPatch.js';
import { ClientCache } from './clientCache.js';
import type { LiveScore } from '../providers/types.js';
import type { SlipBet } from './types.js';

function makeBet(overrides: Partial<SlipBet['selections'][number]> = {}): SlipBet {
  return {
    id: 'bet-1',
    stake: 100,
    totalOdds: 2.5,
    potentialWin: 250,
    currency: 'Birr',
    status: 'PENDING',
    placedAt: '2026-12-30T10:00:00Z',
    selections: [
      {
        fixtureId: 'fx-1',
        homeTeam: 'Arsenal',
        awayTeam: 'Chelsea',
        leagueName: 'Premier League',
        marketKey: '1',
        marketName: 'Home',
        odds: 2.5,
        status: 'PENDING',
        matchStatus: 'LIVE',
        minute: 30,
        score: { home: 1, away: 0 },
        ...overrides,
      },
    ],
  };
}

function makeScore(overrides: Partial<LiveScore> = {}): LiveScore {
  return {
    fixtureId: 'fx-1',
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    homeScore: 1,
    awayScore: 0,
    minute: 30,
    status: 'FIRST_HALF',
    ...overrides,
  };
}

test('patchBetsWithLiveScores: patches score/minute in place, same ref when unchanged', () => {
  const bet = makeBet();
  const input = [bet];
  const { bets, finishedChanged } = patchBetsWithLiveScores(input, [makeScore()]);
  assert.equal(finishedChanged, false);
  assert.equal(bets, input); // same array ref — nothing changed
  assert.equal(bets[0], bet); // same bet ref

  const updated = patchBetsWithLiveScores(input, [makeScore({ minute: 31, homeScore: 2 })]);
  assert.equal(updated.finishedChanged, false);
  assert.notEqual(updated.bets, input);
  assert.equal(updated.bets[0].selections[0].minute, 31);
  assert.deepEqual(updated.bets[0].selections[0].score, { home: 2, away: 0 });
  assert.equal(updated.bets[0].selections[0].matchStatus, 'LIVE');
});

test('patchBetsWithLiveScores: LIVE -> FINISHED flags finishedChanged once', () => {
  const bet = makeBet();
  const { bets, finishedChanged } = patchBetsWithLiveScores([bet], [
    makeScore({ status: 'FINISHED', minute: 90, homeScore: 2, awayScore: 1 }),
  ]);
  assert.equal(finishedChanged, true);
  assert.equal(bets[0].selections[0].matchStatus, 'FINISHED');
  assert.deepEqual(bets[0].selections[0].score, { home: 2, away: 1 });

  // Applying the same finished score again changes nothing and does not re-flag.
  const again = patchBetsWithLiveScores(bets, [
    makeScore({ status: 'FINISHED', minute: 90, homeScore: 2, awayScore: 1 }),
  ]);
  assert.equal(again.finishedChanged, false);
  assert.equal(again.bets, bets);
});

test('patchBetsWithLiveScores: ignores scores for other fixtures and empty inputs', () => {
  const bet = makeBet();
  const { bets, finishedChanged } = patchBetsWithLiveScores([bet], [
    makeScore({ fixtureId: 'fx-9', homeScore: 5 }),
  ]);
  assert.equal(finishedChanged, false);
  assert.equal(bets[0], bet);
  assert.deepEqual(patchBetsWithLiveScores([], [makeScore()]).bets, []);
  assert.deepEqual(patchBetsWithLiveScores([bet], []).bets, [bet]);
});

test('restoreFromDexie: returns 0 and never throws without IndexedDB', async () => {
  // Node has no window/IndexedDB, so the restore is a no-op by design.
  assert.equal(await ClientCache.restoreFromDexie(), 0);
});
