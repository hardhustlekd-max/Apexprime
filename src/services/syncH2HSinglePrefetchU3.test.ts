import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// FULL SYNC SPEED — PHASE 2, U3: H2H PREFETCH RUNS ONCE PER FULL SYNC.
//
// Spec: FULL_SYNC_UNDER_10_MIN.md §2.3 + FULL_SYNC_SPEED_ANALYSIS.md
// §3.1/§3.4. The report claims a whole-fleet H2H prefetch runs twice
// per sync — Step 2 hydrate (syncJobService.ts, the
// prefetchH2HForUpcomingFixtures(upcoming, 0, 8, …) call) before Stage
// 3 B2 repeats it in 25-fixture chunks — and proposes dropping the
// Step 2 pass.
//
// VERIFIED AGAINST CODE (2027-01-02): that Step 2 hydrate pass does
// NOT run on the Full Sync path at all. It lives in
// executePredictionJob (syncJobService.ts ~3454), the separate
// PREDICTIONS job started only from POST /api/settings/update-predictions
// (settingsRouter.ts:645) and on resume of an interrupted PREDICTIONS
// job. The Full Sync job (executeJob) never invokes it — its
// `autoCalculatePredictions` flag only gates whether Stage 4 runs
// predictions inline inside the Full Sync itself, and Stage 4's
// inline H2H is the serial per-fixture path (already cut by the M1
// never-met markers), not a whole-fleet prefetch. Within a Full Sync,
// the whole-fleet H2H prefetch runs exactly once: Stage 3 B2.
//
// Dropping the Step 2 pass would therefore save ZERO requests on a
// Full Sync and would remove the standalone PREDICTIONS job's ONLY
// bulk H2H prefetch — that job has no Stage 3 B2, so its Step 3
// prediction loop would fall back to fetching H2H serially per
// fixture (slower, not faster). The speculative local-derivation
// shrink (remote prefetch only for pairs with no DB history) is
// likewise NOT implemented here: the report lists it as an open
// question needing the Phase 1 withDbHistory counters first.
//
// So U3 lands as a regression guard, not a deletion:
//   (1) a stubbed Full Sync calls prefetchH2HForUpcomingFixtures
//       ONLY via Stage 3 B2 (25-fixture chunks, counters option) —
//       never a whole-fleet call at concurrency 8 with no options
//       (the prediction-job Step 2 shape) — and H2H populated
//       counts are unchanged;
//   (2) the scraping-off local fallback (allowLocalFallback) still
//       hydrates H2H from local SQLite with zero remote fetches.
//
// Test (1) PASSES on the old code too — the duplicate never existed
// on the Full Sync path. That is the finding, not a gap in the test:
// it locks in the correct behaviour so a future refactor cannot
// re-introduce a second whole-fleet pass. Test (2) guards the
// fallback the report says to keep.
//
// Same stubbed-job harness as syncOrderingQ1Q2.test.ts (no live
// network). DB_DIR and LOW_MEMORY_MODE must be set BEFORE any app
// module is imported. This file uses mock.module (espnSyncService)
// and therefore needs --experimental-test-module-mocks.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sync-h2h-u3-'));
process.env.DB_DIR = tmpDir;
process.env.LOW_MEMORY_MODE = '1';

const todayStr = () => new Date().toISOString().slice(0, 10);
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function dateStr(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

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

test('U3: a Full Sync runs the H2H prefetch once (Stage 3 B2 chunks only), H2H counts unchanged', async (t) => {
  mock.module('./espnSyncService.js', {
    namedExports: {
      syncEspnLeagues: async () => ({
        leaguesAttempted: 2,
        standingsSaved: 7,
        standingsSkippedFresh: 0,
        historyInserted: 11,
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
  const origScrapeUpcoming = melbetService.scrapeUpcomingFixtures;
  const origSyncUpcoming = fsService.syncUpcomingFlashscoreMatches;
  const origSyncHist = fsService.syncHistoricalData;
  const origBackfill = fsService.syncHistoricalArchivesForUpcomingLeagues;
  const origStandings = fsService.syncAllCatalogStandings;
  const origPrefetchH2H = fsService.prefetchH2HForUpcomingFixtures;
  const origShots = fsService.enrichHistoricalShotStatsForUpcomingTeams;
  const origLive = fsService.getLiveScores;
  const origPrefetchOdds = melbetService.prefetchOddsForUpcomingFixtures;
  melbetService.scrapeUpcomingFixtures = async () => [];
  fsService.syncUpcomingFlashscoreMatches = async () => ({ count: fixtures.length, fixtures });
  fsService.syncHistoricalData = async () => ({ success: true, matchesCount: 0, message: 'stubbed', archiveLeaguesCrawled: 0, archiveMatchesFound: 0 });
  fsService.syncHistoricalArchivesForUpcomingLeagues = async () => ({ leaguesAttempted: 0, matchesInserted: 0 });
  // Called once per league chunk; the lane sums savedCount across
  // chunks, so only the first call reports the 5 saved tables.
  let standingsCalls = 0;
  fsService.syncAllCatalogStandings = async () => {
    standingsCalls++;
    const first = standingsCalls === 1;
    return {
      totalAttempted: first ? 5 : 0,
      savedCount: first ? 5 : 0,
      skippedFresh: 0,
      aborted: false,
      circuitBroken: false,
    };
  };
  // Record every H2H prefetch call with its full shape: the Stage 3
  // B2 call is chunked (<=25 fixtures, counters option present); the
  // prediction-job Step 2 shape is whole-fleet at concurrency 8 with
  // NO options argument. Any call matching the latter shape inside a
  // Full Sync is the duplicate this test forbids.
  const h2hCalls: Array<{ items: number; concurrency: number; hasOptions: boolean; hasCounters: boolean }> = [];
  fsService.prefetchH2HForUpcomingFixtures = async (items: any[], _limit: any, conc: any, _stop: any, opts: any) => {
    h2hCalls.push({
      items: items.length,
      concurrency: conc,
      hasOptions: opts !== undefined && opts !== null,
      hasCounters: Boolean(opts?.counters),
    });
    return 3;
  };
  fsService.enrichHistoricalShotStatsForUpcomingTeams = async () => 2;
  fsService.getLiveScores = async () => [];
  melbetService.prefetchOddsForUpcomingFixtures = async () => 0;

  let jobId = '';
  let stage4StartAt = 0;
  let polling = true;
  const poll = (async () => {
    while (polling) {
      const cur = svc.getJob(jobId);
      if (cur && !stage4StartAt) {
        const step4 = (cur.steps || []).find((s: any) => s.stepIndex === 4);
        if (cur.stepIndex === 4 || step4?.status === 'running' || step4?.status === 'done') {
          stage4StartAt = Date.now();
        }
      }
      await delay(50);
    }
  })();

  const job = svc.startJob({});
  jobId = job.id;
  const deadline = Date.now() + 60_000;
  let final: any = null;
  while (Date.now() < deadline) {
    const cur = svc.getJob(jobId);
    if (stage4StartAt > 0) svc.cancelJob(jobId);
    if (cur && cur.status !== 'RUNNING' && cur.status !== 'PENDING') {
      final = cur;
      break;
    }
    await delay(100);
  }
  polling = false;
  await poll;
  // Restore the service stubs: test 2 in this file calls the REAL
  // prefetchH2HForUpcomingFixtures on the same service instance.
  melbetService.scrapeUpcomingFixtures = origScrapeUpcoming;
  fsService.syncUpcomingFlashscoreMatches = origSyncUpcoming;
  fsService.syncHistoricalData = origSyncHist;
  fsService.syncHistoricalArchivesForUpcomingLeagues = origBackfill;
  fsService.syncAllCatalogStandings = origStandings;
  fsService.prefetchH2HForUpcomingFixtures = origPrefetchH2H;
  fsService.enrichHistoricalShotStatsForUpcomingTeams = origShots;
  fsService.getLiveScores = origLive;
  melbetService.prefetchOddsForUpcomingFixtures = origPrefetchOdds;

  assert.ok(final, 'job should have finished (cancelled after Stage 4 entry) within 60s');
  assert.ok(stage4StartAt > 0, 'Stage 4 entry should have been observed');
  // 3 fixtures -> planFixtureChunks('h2h') makes exactly 1 chunk, so
  // Stage 3 B2 calls the prefetch exactly once, with that chunk.
  assert.equal(h2hCalls.length, 1, `H2H prefetch must run exactly once in a Full Sync (calls=${JSON.stringify(h2hCalls)})`);
  const only = h2hCalls[0];
  assert.ok(only.items <= 25, `the single call must be a 25-fixture chunk, not the whole fleet (items=${only.items})`);
  assert.ok(only.hasCounters, 'the single call must be the Stage 3 B2 call (counters option present)');
  assert.ok(!(!only.hasOptions && only.concurrency === 8 && only.items === fixtures.length),
    'no whole-fleet Step 2-shaped call (full fleet, concurrency 8, no options) may run in a Full Sync');
  // Counts unchanged vs the pre-change behaviour on this fixture set.
  assert.equal(final.h2hCount, 3, `h2hCount must be 3, got ${final.h2hCount}`);
  assert.equal(final.shotsCount, 2, `shotsCount must be 2, got ${final.shotsCount}`);
  assert.equal(final.standingsCount, 5, `standingsCount must be 5, got ${final.standingsCount}`);
});

test('U3: scraping-off local fallback still hydrates H2H from local SQLite with zero remote fetches', async () => {
  const sqliteClient: any = await import('../core/sqliteClient.js');
  sqliteClient.enableSqliteManually();
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const { db }: any = await import('../core/db.js');
  const { flashscoreScraperService }: any = await import('./flashscoreScraperService.js');
  const gateMod: any = await import('../core/scrapingGate.js');
  const svc: any = flashscoreScraperService;

  // Direct meetings in DB history for the pair, plus recent matches
  // for each side, so the local fallback has something to build.
  // Distinct names (no shared stem with any other test's teams — the
  // DB's fuzzy team matcher cross-matches near-identical names).
  db.insertHistoricalMatches([
    { id: 'u3_hist_1', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: dateStr(-10), homeTeam: 'Quarrybank FC', awayTeam: 'Fernleigh City', fthg: 2, ftag: 1, ftr: 'H' },
    { id: 'u3_hist_2', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: dateStr(-40), homeTeam: 'Fernleigh City', awayTeam: 'Quarrybank FC', fthg: 0, ftag: 0, ftr: 'D' },
    { id: 'u3_hist_3', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: dateStr(-5), homeTeam: 'Quarrybank FC', awayTeam: 'Kingsmead FC', fthg: 3, ftag: 0, ftr: 'H' },
    { id: 'u3_hist_4', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: dateStr(-6), homeTeam: 'Watford Vale', awayTeam: 'Fernleigh City', fthg: 1, ftag: 2, ftr: 'A' },
  ]);

  const origFetch = svc.fetchFlashscoreFeed;
  let remoteCalls = 0;
  svc.fetchFlashscoreFeed = async () => {
    remoteCalls++;
    throw new Error('remote fetch must not happen with scraping off');
  };
  // Ids with underscores resolve to no Flashscore id (and no scraped
  // row), so these fixtures take the local-only path.
  const d = dateStr(2);
  const fixtures = [
    {
      id: 'u3_nofs_1',
      homeTeam: 'Quarrybank FC',
      awayTeam: 'Fernleigh City',
      matchDate: d,
      kickOffTime: '18:00',
      timestamp: Math.floor(Date.parse(`${d}T18:00:00.000Z`) / 1000),
      league: 'E0',
      leagueName: 'Premier League',
      stage: 'Premier League',
      status: 'SCHEDULED',
    },
  ];
  gateMod.disableScrapingManually();
  try {
    const hydrated = await svc.prefetchH2HForUpcomingFixtures(fixtures, 0, 1, () => false, {
      allowLocalFallback: true,
    });
    assert.equal(remoteCalls, 0, 'the local fallback must make zero remote fetches');
    assert.equal(hydrated, 1, 'the local fallback must hydrate the pair from DB history');
    const stored = db.getPredictionMeasurement('u3_nofs_1', 'Quarrybank FC', 'Fernleigh City');
    assert.ok(stored, 'the locally built measurement must be persisted');
    assert.ok(stored.matchesCount >= 2, `the measurement must carry the direct meetings (matchesCount=${stored?.matchesCount})`);
  } finally {
    svc.fetchFlashscoreFeed = origFetch;
    gateMod.enableScrapingManually();
  }
});
