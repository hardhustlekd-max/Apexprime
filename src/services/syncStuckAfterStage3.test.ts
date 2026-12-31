import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// SYNC STUCK AFTER STAGE 3 (2026-12-31) — the Full Sync looks frozen
// once Stage 3 completes and never visibly moves to Stage 4.
//
// Live (2026-12-31 16:05 UTC): FULL job sync_1798727923461_j6dih
// RUNNING at 87 min elapsed, progress frozen at 82, every Stage 3
// lane action 'done' (Melbet odds 1,374 captured, standings 138,
// ESPN 0, H2H 1,318, shots 1,866), step 4 'pending', predictions 0,
// heartbeat fresh (lastUpdatedAt current). The job was NOT deadlocked
// — it was inside the Melbet SECOND ODDS PASS, the retry of the ~355
// fixtures lane 1 failed to capture, which runs between the last
// Stage 3 lane and setStepStatus(3, 'done') / Stage 4 entry
// (syncJobService.ts, "Second odds pass, before Stage 4").
//
// Root cause, two coupled defects in that pass:
//  (a) INVISIBLE: unlike lane 1, the second-pass chunk function
//      passes NO onProgress callback to prefetchOddsForUpcomingFixtures
//      (4th arg `undefined`), updates no step action and no odds count
//      until the pass fully completes — so the UI freezes at 82% with
//      every Stage 3 action already 'done' for the whole pass.
//  (b) SLOW: each still-missing fixture re-pays the full Melbet
//      resolve cost (top listing + up to 3 Web_SearchZip searches +
//      GetGameZip attempts) at paced rates (~2-3 req/s effective),
//      even for fixtures lane 1 already proved absent from Melbet —
//      forceRefresh bypasses the negative game-match cache, so lane 1's
//      "not on Melbet" conclusions are re-proved at full cost. The
//      pass takes ~10-15+ min (longer under 429s) and the 90-min
//      watchdog can abort the job mid-pass.
//
// These tests FAIL before the fix and PASS after it.
//  - Test 1 (job-level): during a slow stubbed second pass, the job
//    must report the pass live (step-action text + oddsCount move).
//  - Test 2 (unit): a fixture lane 1 proved absent must NOT be
//    re-searched in the second pass — resolve returns null with zero
//    fetches when the negative entry was written during this job.
//  - Test 3 (threading): the same fast-fail must hold through
//    prefetchOddsForUpcomingFixtures (the option reaches resolve).
//
// DB_DIR and LOW_MEMORY_MODE must be set BEFORE any app module is
// imported (imports below are dynamic, and node:test runs this file in
// its own process). This file uses mock.module (espnSyncService) and
// therefore needs --experimental-test-module-mocks (see package.json).
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sync-stuck-stage3-'));
process.env.DB_DIR = tmpDir;
process.env.LOW_MEMORY_MODE = '1';

const todayStr = () => new Date().toISOString().slice(0, 10);

function testFixtures(): any[] {
  const d = todayStr();
  return ['a', 'b', 'c'].map((suf) => ({
    id: `fs_test_${suf}`,
    flashscoreId: `fs_test_${suf}`,
    homeTeam: `Test Home ${suf.toUpperCase()}`,
    awayTeam: `Test Away ${suf.toUpperCase()}`,
    matchDate: d,
    kickOffTime: '18:00',
    timestamp: Math.floor(Date.parse(`${d}T18:00:00.000Z`) / 1000),
    league: 'test_league',
    leagueName: 'Test League',
    stage: 'Test League',
    status: 'SCHEDULED',
  }));
}

test('second odds pass reports progress while it runs (no frozen 82%)', async (t) => {
  mock.module('./espnSyncService.js', {
    namedExports: {
      syncEspnLeagues: async () => ({
        leaguesAttempted: 0,
        standingsSaved: 0,
        standingsSkippedFresh: 0,
        historyInserted: 0,
        historySkippedFresh: 0,
        skippedUnavailable: 0,
        errors: [] as string[],
      }),
    },
  });
  const sqliteClient: any = await import('../core/sqliteClient.js');
  sqliteClient.enableSqliteManually();
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const svcMod: any = await import('./syncJobService.js');
  const fsMod: any = await import('./flashscoreScraperService.js');
  const melbetMod: any = await import('./melbetOddsService.js');
  const gateMod: any = await import('../core/scrapingGate.js');
  gateMod.enableScrapingManually();

  const svc = svcMod.syncJobService;
  const fsService = fsMod.flashscoreScraperService;
  const melbetService = melbetMod.melbetOddsService;

  const fixtures = testFixtures();
  melbetService.scrapeUpcomingFixtures = async () => [];
  fsService.syncUpcomingFlashscoreMatches = async () => ({ count: fixtures.length, fixtures });
  fsService.syncHistoricalData = async () => ({ success: true, matchesCount: 0, message: 'stubbed' });
  fsService.syncHistoricalArchivesForUpcomingLeagues = async () => ({ leaguesAttempted: 0, matchesInserted: 0 });
  fsService.syncAllCatalogStandings = async () => ({
    totalAttempted: 0, savedCount: 0, skippedFresh: 0, aborted: false, circuitBroken: false,
  });
  fsService.prefetchH2HForUpcomingFixtures = async () => 0;
  fsService.enrichHistoricalShotStatsForUpcomingTeams = async () => 0;
  fsService.getLiveScores = async () => [];

  // The prefetch stub: call 1 is lane 1 (fast, nothing captured);
  // call 2 is the second odds pass (slow, ~3 s) and invokes
  // onProgress IF the caller passed one, then cancels the job so
  // Stage 4 never does real engine work.
  let prefetchCalls = 0;
  let secondPassStartAt = 0;
  let secondPassEndAt = 0;
  let jobId = '';
  // The stub replaces the real prefetch for this test only — restore it
  // afterwards, or later tests in this file would call the stub.
  const origPrefetch = melbetService.prefetchOddsForUpcomingFixtures;
  t.after(() => { melbetService.prefetchOddsForUpcomingFixtures = origPrefetch; });
  melbetService.prefetchOddsForUpcomingFixtures = async (
    items: any[], _limit: any, _conc: any, onProgress: any, _opts: any
  ) => {
    prefetchCalls++;
    if (prefetchCalls === 1) {
      if (typeof onProgress === 'function') {
        try { onProgress(0, items.length, 0); } catch {}
      }
      return 0;
    }
    secondPassStartAt = Date.now();
    for (let i = 1; i <= items.length; i++) {
      await new Promise((r) => setTimeout(r, 900));
      if (typeof onProgress === 'function') {
        try { onProgress(i, items.length, 1); } catch {}
      }
      if (svc.getJob(jobId)?.status !== 'RUNNING') break;
    }
    secondPassEndAt = Date.now();
    svc.cancelJob(jobId);
    return 1;
  };

  // Poll the job's step-3 'melbet-odds' action text + oddsCount while
  // the job runs, so we can tell whether the second pass reported
  // anything DURING the pass (the done text written after the pass
  // does not count — it arrives after the user already waited).
  const snapshots: Array<{ at: number; text: string; oddsCount: number }> = [];
  let polling = true;
  const poll = (async () => {
    while (polling) {
      const cur = svc.getJob(jobId);
      if (cur) {
        const step3 = (cur.steps || []).find((s: any) => s.stepIndex === 3);
        const act = (step3?.actions || []).find((a: any) => a.id === 'melbet-odds');
        snapshots.push({ at: Date.now(), text: String(act?.text || ''), oddsCount: Number(cur.oddsCount || 0) });
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  })();

  const job = svc.startJob({});
  jobId = job.id;
  const deadline = Date.now() + 60_000;
  let final: any = null;
  while (Date.now() < deadline) {
    const cur = svc.getJob(jobId);
    if (cur && cur.status !== 'RUNNING' && cur.status !== 'PENDING') {
      final = cur;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  polling = false;
  await poll;
  assert.ok(final, 'job should have finished (cancelled by the stub) within 60s');
  assert.equal(final.status, 'CANCELLED', `job should be CANCELLED by the stub, got ${final.status}`);
  assert.ok(prefetchCalls >= 2, `second odds pass should have run (prefetch calls=${prefetchCalls})`);
  const duringPass = snapshots.filter(
    (s) => secondPassStartAt > 0 && s.at >= secondPassStartAt && s.at <= secondPassEndAt
  );
  assert.ok(
    duringPass.length > 0,
    'poller should have sampled snapshots during the second pass'
  );
  const sawSecondPassText = duringPass.some((s) => /second pass/i.test(s.text));
  assert.ok(
    sawSecondPassText,
    `job must report the second odds pass WHILE it runs — snapshots during the pass: ${JSON.stringify(
      duringPass.map((s) => s.text)
    )} — before the fix the action stays on the lane-1 text and the job looks frozen at 82%`
  );
  const sawOddsClimb = duringPass.some((s) => s.oddsCount > 0);
  assert.ok(
    sawOddsClimb,
    `oddsCount must climb during the second pass (live capture count) — snapshots: ${JSON.stringify(
      duringPass.map((s) => s.oddsCount)
    )}`
  );
});

test('second pass does not re-search fixtures lane 1 proved absent (negative game-match cache)', async () => {
  const sqliteClient: any = await import('../core/sqliteClient.js');
  sqliteClient.enableSqliteManually();
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const melbetMod: any = await import('./melbetOddsService.js');
  const gateMod: any = await import('../core/scrapingGate.js');
  gateMod.enableScrapingManually();
  const melbetService = melbetMod.melbetOddsService;

  // Count every Melbet fetch; the stub returns empty listings/searches
  // (the fixture is not on Melbet).
  const origFetch = globalThis.fetch;
  let fetchCount = 0;
  let searchFetchCount = 0;
  (globalThis as any).fetch = async (url: any, _init: any) => {
    fetchCount++;
    if (String(url).includes('Web_SearchZip')) searchFetchCount++;
    return {
      ok: true,
      status: 200,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
      json: async () => ({ Value: [] }),
    } as any;
  };
  try {
    const fixture = {
      id: 'fs_test_neg1',
      homeTeam: 'Test Home Neg',
      awayTeam: 'Test Away Neg',
      matchDate: '2027-06-15',
      kickOffTime: '18:00',
      timestamp: Math.floor(Date.parse('2027-06-15T18:00:00.000Z') / 1000),
      league: 'test_league',
      leagueName: 'Test League',
      status: 'SCHEDULED',
    };
    const jobStartMs = Date.now() - 60_000;

    // Lane 1: forceRefresh, no horizon — the fixture is searched and
    // proven absent (negative game-match entry cached).
    const r1 = await melbetService.fetchMatchOdds(fixture.id, {
      homeTeam: fixture.homeTeam,
      awayTeam: fixture.awayTeam,
      matchDate: fixture.matchDate,
      kickOffTime: fixture.kickOffTime,
      timestamp: fixture.timestamp,
      leagueName: fixture.leagueName,
      status: fixture.status,
      forceRefresh: true,
    });
    assert.equal(r1, null, 'fixture is not on Melbet, so no odds are returned');
    assert.ok(fetchCount > 0, 'lane 1 must actually search Melbet (sanity)');
    assert.ok(searchFetchCount > 0, 'lane 1 must run Web_SearchZip queries (sanity)');

    // Simulate the search/listing caches expiring before the second
    // pass (5-min TTLs) — but the game-match negative entry stays.
    (melbetService as any).searchCache?.clear?.();
    (melbetService as any).listingCache = null;
    const fetchesBeforeSecond = fetchCount;
    const searchesBeforeSecond = searchFetchCount;

    // Second pass: same forceRefresh, but the negative entry was
    // written during this job — resolve must fail fast with ZERO
    // fetches instead of re-paying the searches.
    const r2 = await melbetService.fetchMatchOdds(fixture.id, {
      homeTeam: fixture.homeTeam,
      awayTeam: fixture.awayTeam,
      matchDate: fixture.matchDate,
      kickOffTime: fixture.kickOffTime,
      timestamp: fixture.timestamp,
      leagueName: fixture.leagueName,
      status: fixture.status,
      forceRefresh: true,
      honorNegativeGameCacheSinceMs: jobStartMs,
    });
    assert.equal(r2, null, 'still no odds — but the resolve must fail fast, not re-search');
    assert.equal(
      fetchCount,
      fetchesBeforeSecond,
      `second pass must not re-fetch a fixture lane 1 proved absent (fetches ${fetchesBeforeSecond} -> ${fetchCount}) — before the fix it re-runs the searches`
    );
    assert.equal(
      searchFetchCount,
      searchesBeforeSecond,
      'second pass must run zero Web_SearchZip queries for a known-absent fixture'
    );
  } finally {
    (globalThis as any).fetch = origFetch;
  }
});

test('prefetch threads the negative-cache horizon to resolve (no re-search in second pass)', async () => {
  const sqliteClient: any = await import('../core/sqliteClient.js');
  sqliteClient.enableSqliteManually();
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const melbetMod: any = await import('./melbetOddsService.js');
  const gateMod: any = await import('../core/scrapingGate.js');
  gateMod.enableScrapingManually();
  const melbetService = melbetMod.melbetOddsService;

  const origFetch = globalThis.fetch;
  let searchFetchCount = 0;
  (globalThis as any).fetch = async (url: any, _init: any) => {
    if (String(url).includes('Web_SearchZip')) searchFetchCount++;
    return {
      ok: true,
      status: 200,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
      json: async () => ({ Value: [] }),
    } as any;
  };
  try {
    const fixture: any = {
      id: 'fs_test_neg2',
      homeTeam: 'Test Home Neg2',
      awayTeam: 'Test Away Neg2',
      matchDate: '2027-06-15',
      kickOffTime: '18:00',
      timestamp: Math.floor(Date.parse('2027-06-15T18:00:00.000Z') / 1000),
      league: 'test_league',
      leagueName: 'Test League',
      status: 'SCHEDULED',
    };
    const jobStartMs = Date.now() - 60_000;

    // Lane 1 shape: ungated prefetch, no horizon — searches run.
    const c1 = await melbetService.prefetchOddsForUpcomingFixtures([fixture], 0, 3, undefined, {
      ungated: true,
      skipPredictionSync: true,
      shouldStop: () => false,
    });
    assert.equal(c1, 0, 'no odds on Melbet for this fixture');
    assert.ok(searchFetchCount > 0, 'lane 1 must run Web_SearchZip queries (sanity)');
    const searchesAfterLane1 = searchFetchCount;

    // Caches expire; second pass carries the horizon.
    (melbetService as any).searchCache?.clear?.();
    (melbetService as any).listingCache = null;
    const c2 = await melbetService.prefetchOddsForUpcomingFixtures([fixture], 0, 3, undefined, {
      ungated: true,
      skipPredictionSync: true,
      shouldStop: () => false,
      honorNegativeGameCacheSinceMs: jobStartMs,
    });
    assert.equal(c2, 0, 'still no odds');
    assert.equal(
      searchFetchCount,
      searchesAfterLane1,
      `second-pass prefetch must run zero Web_SearchZip queries for a known-absent fixture (searches ${searchesAfterLane1} -> ${searchFetchCount})`
    );
  } finally {
    (globalThis as any).fetch = origFetch;
  }
});
