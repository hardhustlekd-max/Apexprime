import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// FULL SYNC SPEED — PHASE 2, U2: SHOTS NEGATIVE MARKERS + CROSS-CHUNK DEDUP.
//
// Spec: FULL_SYNC_UNDER_10_MIN.md §2.2 + FULL_SYNC_SPEED_ANALYSIS.md
// §3.5. Shots is the largest Flashscore lane (~1,866 df_st_1_ feeds
// live Dec 31). Two wastes, both measured by the Phase 1 counters but
// never acted on:
//   (a) a match whose feed is empty/not_found stays "missing shots"
//       and is re-targeted in every later chunk and every sync — the
//       outcome is only counted, never persisted;
//   (b) no cross-chunk dedup: a missing-shots match shared by two
//       chunks' teams is fetched twice in one sync.
//
// Fix (this change): persist empty/not_found shot feeds as SQLite
// negative markers (same pattern as the M1 h2h_never_met_markers:
// match key, marked_at, 7-day TTL, lazy expiry on read, invalidation
// when the match's shot data later appears), filter marked targets
// before the worker pool runs, and skip (not re-fetch) a target id
// already seen in an earlier chunk call of the same sync via a
// per-sync seen set passed down the lane.
//
// Markers are written ONLY on a successful empty/not_found feed —
// never on network_error/blocked/aborted (a failure proves nothing).
//
// These tests FAIL before the fix and PASS after it. Same stubbed
// harness as syncCountersPhase1.test.ts (real temp DB via
// initSqliteSchema, no live network): the df_st_1_ feed fetch is
// stubbed on the service instance, and the counters object is the
// Phase 1 one shared across the sync's chunk calls.
//
// DB_DIR and LOW_MEMORY_MODE must be set BEFORE any app module is
// imported (imports below are dynamic, and node:test runs this file in
// its own process). LOW_MEMORY_MODE=1 reproduces Railway Free.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sync-shots-u2-'));
process.env.DB_DIR = tmpDir;
process.env.LOW_MEMORY_MODE = '1';

let loaded: any = null;
async function loadApp() {
  if (loaded) return loaded;
  const sqliteClient: any = await import('../core/sqliteClient.js');
  sqliteClient.enableSqliteManually();
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const { db }: any = await import('../core/db.js');
  const { flashscoreScraperService }: any = await import('./flashscoreScraperService.js');
  const countersMod: any = await import('./syncCounters.js');
  const { enableScrapingManually }: any = await import('../core/scrapingGate.js');
  enableScrapingManually();
  loaded = { sqliteClient, db, flashscoreScraperService, countersMod };
  return loaded;
}

function dateStr(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

const DAY_MS = 24 * 3600 * 1000;

function upcomingFixture(id: string, home: string, away: string): any {
  const d = dateStr(2);
  return {
    id,
    flashscoreId: id,
    homeTeam: home,
    awayTeam: away,
    matchDate: d,
    kickOffTime: '18:00',
    timestamp: Math.floor(Date.parse(`${d}T18:00:00.000Z`) / 1000),
    league: 'E0',
    leagueName: 'Premier League',
    stage: 'Premier League',
    status: 'SCHEDULED',
  };
}

// One finished match missing shots, involving Riverside Athletic.
// (Team names must not contain fake-match words — e.g. "Shot" trips
// the specials filter in isSpecialOrFakeMatch.)
function seedMissingShotsMatch(db: any, id = 'fs_hist_sh000001', home = 'Riverside Athletic', away = 'Harbour Town') {
  db.insertHistoricalMatches([
    { id, div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: dateStr(-2), homeTeam: home, awayTeam: away, fthg: 2, ftag: 1, ftr: 'H' },
  ]);
}

const OK_STATS = {
  data: {
    statistics: [{ category: 'Shots', homeValue: '12', awayValue: '8' }],
    hs: 12,
    asShots: 8,
    hst: 5,
    ast: 3,
  },
  status: 'ok' as const,
};

test('U2: empty shot feed marks the match; the next chunk and the next sync do not re-fetch it', async () => {
  const { db, flashscoreScraperService, countersMod } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origStats = svc.fetchMatchStatisticsFeedWithStatus;
  let fetchCalls = 0;
  svc.fetchMatchStatisticsFeedWithStatus = async () => {
    fetchCalls++;
    return { data: null, status: 'empty' };
  };
  try {
    seedMissingShotsMatch(db);
    const counters = countersMod.createSyncCounters();
    const opts: any = { fixtureWindowLimit: 0, shouldStop: () => false, disableCircuitBreaker: true, noTargetLimit: true, counters };
    // Two chunks whose team sets both contain Riverside Athletic, so
    // the same missing-shots match is targeted once per chunk.
    const chunkA = [upcomingFixture('fs_C1a00005', 'Riverside Athletic', 'Kingsmead FC')];
    const chunkB = [upcomingFixture('fs_C1a00006', 'Watford Vale', 'Riverside Athletic')];
    const nA = await svc.enrichHistoricalShotStatsForUpcomingTeams(chunkA, 0, 6, opts);
    const nB = await svc.enrichHistoricalShotStatsForUpcomingTeams(chunkB, 0, 6, opts);
    assert.equal(nA, 0, 'empty feeds enrich nothing');
    assert.equal(nB, 0);
    // OLD code: the empty outcome is only counted — the match is
    // fetched once per chunk and no marker exists. These fail there.
    assert.equal(fetchCalls, 1, 'the empty feed must be fetched once, not once per chunk');
    assert.equal(counters.shots.empty, 1, 'only one empty fetch happened');
    assert.equal(counters.shots.targets, 1, 'the marked target never reaches the second chunk worker');
    assert.equal(counters.shots.markerSkipped, 1, 'the second chunk must skip the marked target');
    assert.ok(db.getEmptyShotsMarker('sh000001'), 'an empty feed must write a marker');
    // A fresh counters object = the next sync: still no re-fetch.
    const nextSync = countersMod.createSyncCounters();
    const opts2: any = { fixtureWindowLimit: 0, shouldStop: () => false, disableCircuitBreaker: true, noTargetLimit: true, counters: nextSync };
    await svc.enrichHistoricalShotStatsForUpcomingTeams(chunkA, 0, 6, opts2);
    assert.equal(fetchCalls, 1, 'the next sync must not re-fetch a marked match');
    assert.equal(nextSync.shots.markerSkipped, 1, 'the next sync must count the marker skip');
    assert.equal(nextSync.shots.empty, 0, 'no empty fetch on the next sync');
  } finally {
    svc.fetchMatchStatisticsFeedWithStatus = origStats;
  }
});

test('U2: not_found shot feed marks the match too', async () => {
  const { db, flashscoreScraperService, countersMod } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origStats = svc.fetchMatchStatisticsFeedWithStatus;
  let fetchCalls = 0;
  svc.fetchMatchStatisticsFeedWithStatus = async () => {
    fetchCalls++;
    return { data: null, status: 'not_found' };
  };
  try {
    seedMissingShotsMatch(db, 'fs_hist_sh000002', 'Millbrook Rovers', 'Cedar Falls');
    const counters = countersMod.createSyncCounters();
    const opts: any = { fixtureWindowLimit: 0, shouldStop: () => false, disableCircuitBreaker: true, noTargetLimit: true, counters };
    const chunk = [upcomingFixture('fs_C1a00007', 'Millbrook Rovers', 'Cedar Falls')];
    await svc.enrichHistoricalShotStatsForUpcomingTeams(chunk, 0, 6, opts);
    await svc.enrichHistoricalShotStatsForUpcomingTeams(chunk, 0, 6, opts);
    assert.equal(fetchCalls, 1, 'a 404 feed must be fetched once, then marked');
    assert.equal(counters.shots.notFound, 1);
    assert.equal(counters.shots.markerSkipped, 1);
    assert.ok(db.getEmptyShotsMarker('sh000002'), 'a not_found feed must write a marker');
  } finally {
    svc.fetchMatchStatisticsFeedWithStatus = origStats;
  }
});

test('U2: a failed feed does NOT mark — the next chunk re-fetches it', async () => {
  const { db, flashscoreScraperService, countersMod } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origStats = svc.fetchMatchStatisticsFeedWithStatus;
  let fetchCalls = 0;
  svc.fetchMatchStatisticsFeedWithStatus = async () => {
    fetchCalls++;
    return { data: null, status: 'network_error' };
  };
  try {
    seedMissingShotsMatch(db, 'fs_hist_sh000003', 'Oakendale City', 'Pinehurst Town');
    const counters = countersMod.createSyncCounters();
    const opts: any = { fixtureWindowLimit: 0, shouldStop: () => false, disableCircuitBreaker: true, noTargetLimit: true, counters };
    const chunk = [upcomingFixture('fs_C1a00008', 'Oakendale City', 'Pinehurst Town')];
    // No shared seen set across these two calls on purpose: a failure
    // proves nothing, so even the dedup must not hide the retry — the
    // marker is the only thing that may skip a target, and a failure
    // never writes one. (The dedup test below covers the shared-set
    // case, where a failed target IS skipped within one sync.)
    await svc.enrichHistoricalShotStatsForUpcomingTeams(chunk, 0, 6, opts);
    assert.equal(db.getEmptyShotsMarker('sh000003'), null, 'a failed feed must never write a marker');
    const counters2 = countersMod.createSyncCounters();
    const opts2: any = { fixtureWindowLimit: 0, shouldStop: () => false, disableCircuitBreaker: true, noTargetLimit: true, counters: counters2 };
    await svc.enrichHistoricalShotStatsForUpcomingTeams(chunk, 0, 6, opts2);
    assert.equal(fetchCalls, 2, 'a failed feed must be retried on the next sync');
    assert.equal(counters2.shots.markerSkipped, 0);
  } finally {
    svc.fetchMatchStatisticsFeedWithStatus = origStats;
  }
});

test('U2: same target in two chunks of one sync fetches once (dedup for unmarked targets)', async () => {
  const { db, flashscoreScraperService, countersMod } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origStats = svc.fetchMatchStatisticsFeedWithStatus;
  let fetchCalls = 0;
  // network_error: no marker is written, so only the per-sync seen
  // set can stop the second chunk re-fetching this target.
  svc.fetchMatchStatisticsFeedWithStatus = async () => {
    fetchCalls++;
    return { data: null, status: 'network_error' };
  };
  try {
    seedMissingShotsMatch(db, 'fs_hist_sh000004', 'Brookfield United', 'Quarrybank FC');
    const counters = countersMod.createSyncCounters();
    const opts: any = { fixtureWindowLimit: 0, shouldStop: () => false, disableCircuitBreaker: true, noTargetLimit: true, counters };
    const chunkA = [upcomingFixture('fs_C1a00009', 'Brookfield United', 'Kingsmead FC')];
    const chunkB = [upcomingFixture('fs_C1a00010', 'Watford Vale', 'Brookfield United')];
    const nA = await svc.enrichHistoricalShotStatsForUpcomingTeams(chunkA, 0, 6, opts);
    const nB = await svc.enrichHistoricalShotStatsForUpcomingTeams(chunkB, 0, 6, opts);
    assert.equal(nA, 0);
    assert.equal(nB, 0);
    // OLD code: the target is fetched in both chunks (duplicates only
    // counted, never skipped). These fail there.
    assert.equal(fetchCalls, 1, 'the same target must be fetched once per sync');
    assert.equal(counters.shots.targets, 2, 'the target was attempted in both chunks');
    assert.equal(counters.shots.duplicates, 1, 'the second attempt is a cross-chunk duplicate');
    assert.equal(counters.shots.markerSkipped, 0, 'a failure writes no marker, so nothing is marker-skipped');
    assert.equal(db.getEmptyShotsMarker('sh000004'), null, 'a failed feed must never write a marker');
  } finally {
    svc.fetchMatchStatisticsFeedWithStatus = origStats;
  }
});

test('U2: shot data appearing later clears the marker and the match is fetched again', async () => {
  const { db, flashscoreScraperService, countersMod } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origStats = svc.fetchMatchStatisticsFeedWithStatus;
  let fetchCalls = 0;
  let feedMode: 'empty' | 'ok' = 'empty';
  svc.fetchMatchStatisticsFeedWithStatus = async () => {
    fetchCalls++;
    return feedMode === 'empty' ? { data: null, status: 'empty' } : OK_STATS;
  };
  try {
    seedMissingShotsMatch(db, 'fs_hist_sh000005', 'Ashford Town', 'Elmwood Rovers');
    const counters = countersMod.createSyncCounters();
    const opts: any = { fixtureWindowLimit: 0, shouldStop: () => false, disableCircuitBreaker: true, noTargetLimit: true, counters };
    const chunk = [upcomingFixture('fs_C1a00011', 'Ashford Town', 'Elmwood Rovers')];
    await svc.enrichHistoricalShotStatsForUpcomingTeams(chunk, 0, 6, opts);
    assert.equal(fetchCalls, 1);
    assert.ok(db.getEmptyShotsMarker('sh000005'), 'empty feed must mark');
    // Shot data lands for the match through another writer (e.g. the
    // daily feed): the marker must be cleared by the write path.
    const updated = db.updateHistoricalAndScrapedShotStatsBatch([
      { matchId: 'sh000005', hs: 11, asShots: 7, hst: 4, ast: 2, statistics: [{ category: 'Shots', homeValue: '11', awayValue: '7' }] },
    ]);
    assert.ok(updated > 0, 'the shot write must land');
    assert.equal(db.getEmptyShotsMarker('sh000005'), null, 'shot data appearing must clear the marker');
    // The row now has shots, so it is no longer a target at all. To
    // prove the cleared marker permits a re-fetch, simulate a
    // re-import that dropped the shots again (row back to missing):
    // with the marker gone the lane must fetch it.
    const sqliteClientMod: any = await import('../core/sqliteClient.js');
    sqliteClientMod.sqliteDb.prepare(`UPDATE historical_matches SET hs = NULL, as_shots = NULL, hst = NULL, ast = NULL WHERE id = 'fs_hist_sh000005'`).run();
    feedMode = 'ok';
    const counters2 = countersMod.createSyncCounters();
    const opts2: any = { fixtureWindowLimit: 0, shouldStop: () => false, disableCircuitBreaker: true, noTargetLimit: true, counters: counters2 };
    const n = await svc.enrichHistoricalShotStatsForUpcomingTeams(chunk, 0, 6, opts2);
    assert.equal(fetchCalls, 2, 'after the marker clears, the match must be fetched again');
    assert.equal(n, 1, 'the re-fetch must enrich the match');
    assert.equal(counters2.shots.enriched, 1);
    assert.equal(counters2.shots.markerSkipped, 0);
  } finally {
    svc.fetchMatchStatisticsFeedWithStatus = origStats;
  }
});

test('U2: an expired marker is ignored and the match is re-fetched', async () => {
  const { db, flashscoreScraperService, countersMod } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origStats = svc.fetchMatchStatisticsFeedWithStatus;
  let fetchCalls = 0;
  svc.fetchMatchStatisticsFeedWithStatus = async () => {
    fetchCalls++;
    return { data: null, status: 'empty' };
  };
  try {
    seedMissingShotsMatch(db, 'fs_hist_sh000006', 'Willowdale FC', 'Maplewood Town');
    // 8 days old: past the 7-day TTL.
    db.saveEmptyShotsMarker('sh000006', Date.now() - 8 * DAY_MS);
    assert.equal(db.getEmptyShotsMarker('sh000006'), null, 'an expired marker must read as absent');
    const counters = countersMod.createSyncCounters();
    const opts: any = { fixtureWindowLimit: 0, shouldStop: () => false, disableCircuitBreaker: true, noTargetLimit: true, counters };
    const chunk = [upcomingFixture('fs_C1a00012', 'Willowdale FC', 'Maplewood Town')];
    await svc.enrichHistoricalShotStatsForUpcomingTeams(chunk, 0, 6, opts);
    assert.equal(fetchCalls, 1, 'an expired marker must not skip the fetch');
    assert.equal(counters.shots.markerSkipped, 0);
    assert.equal(counters.shots.empty, 1);
    assert.ok(db.getEmptyShotsMarker('sh000006'), 'the re-fetch re-marks the match');
  } finally {
    svc.fetchMatchStatisticsFeedWithStatus = origStats;
  }
});

test('U2: enriched counts unchanged — a populated feed still enriches, and is never marked', async () => {
  const { db, flashscoreScraperService, countersMod } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origStats = svc.fetchMatchStatisticsFeedWithStatus;
  let fetchCalls = 0;
  svc.fetchMatchStatisticsFeedWithStatus = async (matchId: string) => {
    fetchCalls++;
    // sh000007 populates; sh000008 is empty.
    return String(matchId).includes('sh000007') ? OK_STATS : { data: null, status: 'empty' };
  };
  try {
    seedMissingShotsMatch(db, 'fs_hist_sh000007', 'Fernleigh City', 'Birchwood FC');
    seedMissingShotsMatch(db, 'fs_hist_sh000008', 'Heathfield Town', 'Larkspur Rovers');
    const counters = countersMod.createSyncCounters();
    const opts: any = { fixtureWindowLimit: 0, shouldStop: () => false, disableCircuitBreaker: true, noTargetLimit: true, counters };
    // One chunk whose teams cover both matches.
    const chunk = [
      upcomingFixture('fs_C1a00013', 'Fernleigh City', 'Kingsmead FC'),
      upcomingFixture('fs_C1a00014', 'Heathfield Town', 'Larkspur Rovers'),
    ];
    const n = await svc.enrichHistoricalShotStatsForUpcomingTeams(chunk, 0, 6, opts);
    assert.equal(n, 1, 'exactly the populated feed must enrich');
    assert.equal(fetchCalls, 2, 'both targets are fetched once');
    assert.equal(counters.shots.enriched, 1, 'enriched count unchanged by the marker change');
    assert.equal(counters.shots.empty, 1);
    assert.equal(db.getEmptyShotsMarker('sh000007'), null, 'a populated feed must never be marked');
    assert.ok(db.getEmptyShotsMarker('sh000008'), 'the empty feed must be marked');
    // Second call: the enriched match has shots now (not a target),
    // the empty one is marker-skipped — zero fetches, enriched 0.
    const counters2 = countersMod.createSyncCounters();
    const opts2: any = { fixtureWindowLimit: 0, shouldStop: () => false, disableCircuitBreaker: true, noTargetLimit: true, counters: counters2 };
    const n2 = await svc.enrichHistoricalShotStatsForUpcomingTeams(chunk, 0, 6, opts2);
    assert.equal(n2, 0);
    assert.equal(fetchCalls, 2, 'no re-fetch on the second call');
    assert.equal(counters2.shots.markerSkipped, 1, 'only the empty match is marker-skipped');
  } finally {
    svc.fetchMatchStatisticsFeedWithStatus = origStats;
  }
});
