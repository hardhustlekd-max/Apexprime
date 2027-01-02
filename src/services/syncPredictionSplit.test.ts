import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// FULL SYNC / PREDICTION SPLIT — DRAFT TESTS (not yet runnable in place).
//
// Design: ~/workspace/apexprime-review/split-draft/DESIGN.md (§3–§6).
// These tests are FAILING-FIRST: each one states in its header comment
// what current-code behaviour it must fail against, so the first run
// after copying this file into src/services/ (and adding it to the
// package.json test script) is meaningful. They were written by reading
// the code only — see tests/README.md for the assumptions that could not
// be verified from reading alone.
//
// Harness: the same stubbed-job harness as syncOrderingQ1Q2.test.ts /
// syncNegativeResultsQ3M1.test.ts / syncResume.test.ts (real temp DB via
// initSqliteSchema, no live network): dynamic imports after DB_DIR /
// LOW_MEMORY_MODE are set, service methods stubbed on the instances,
// jobs polled to a terminal status. No fake timers.
//
//   (a1) Full Sync completes with ZERO predictions calculated and a
//       data-only completion message (P2).
//   (a2) …and the prediction job auto-starts (P3).
//   (a3) Stage 4 finalize still runs its kept pieces (live-scores
//       commit, reconcile, checkpoint/index) and none of the moved
//       pieces; data counts unchanged (P2).
//   (b) The chunked-lane prediction job produces identical prediction
//       probabilities/counts to the old in-sync Stage 4 on the same
//       fixture set (probabilities/counts compared, never raw JSON —
//       DESIGN §2.3: predicted_at differs per run).
//   (c) An interrupted prediction job resumes from its checkpoints
//       instead of restarting (lane level, auto-resume gate, and
//       service level).
//   (d) A failed prediction job leaves the data sync COMPLETE and the
//       prediction status FAILED.
//   (e) The manual button path still works standalone, with and without
//       resetData (via startPredictionJob, the exact call the
//       POST /update-predictions route makes — settingsRouter.ts:648).
//   (f) A chained run predicts the same (ungated) fixture set as old
//       Stage 4: fixtures NOT on Melbet are included.
//
// DB_DIR and LOW_MEMORY_MODE must be set BEFORE any app module is
// imported (imports below are dynamic, and node:test runs this file in
// its own process). This file uses mock.module (espnSyncService) and
// therefore needs --experimental-test-module-mocks (see package.json).
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sync-pred-split-'));
process.env.DB_DIR = tmpDir;
process.env.LOW_MEMORY_MODE = '1';

// ESPN lane stubbed at module scope (same shape as the ordering test's
// per-test mock.module, registered here before any app module loads so
// every test in this file gets it).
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const dateStr = (offsetDays: number): string =>
  new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

let loaded: any = null;
async function loadApp() {
  if (loaded) return loaded;
  const sqliteClient: any = await import('../core/sqliteClient.js');
  sqliteClient.enableSqliteManually();
  // First access through the proxy initialises the real schema.
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const { db }: any = await import('../core/db.js');
  const { predictionsDb }: any = await import('../core/predictionsDb.js');
  const { ServerEngine }: any = await import('../core/serverEngine.js');
  const { syncJobService, shouldAutoResumeAfterWatchdog, buildResumedJobState }: any =
    await import('./syncJobService.js');
  const { flashscoreScraperService }: any = await import('./flashscoreScraperService.js');
  const { melbetOddsService }: any = await import('./melbetOddsService.js');
  const { hydrationWorkerService }: any = await import('./hydrationWorkerService.js');
  const { fixturesWorkerService }: any = await import('./fixturesWorkerService.js');
  const { leaguePerformanceDb }: any = await import('../core/leaguePerformanceDb.js');
  const { planFixtureChunks, runChunkedLane, dbChunkStore, SYNC_CHUNK_PREDICTION_SIZE }: any =
    await import('./syncChunks.js');
  const { MELBET_AVAILABILITY_SETTING_KEY }: any = await import('./melbetAvailability.js');
  const { enableScrapingManually }: any = await import('../core/scrapingGate.js');
  enableScrapingManually();
  loaded = {
    sqliteClient,
    db,
    predictionsDb,
    ServerEngine,
    syncJobService,
    shouldAutoResumeAfterWatchdog,
    buildResumedJobState,
    flashscoreScraperService,
    melbetOddsService,
    hydrationWorkerService,
    planFixtureChunks,
    runChunkedLane,
    dbChunkStore,
    SYNC_CHUNK_PREDICTION_SIZE,
    MELBET_AVAILABILITY_SETTING_KEY,
    fixturesWorkerService,
    leaguePerformanceDb,
  };
  return loaded;
}

// Same thin history the 70%-gate / odds-cap / M1 tests use: enough for
// the engine to run, thin enough that every fixture is a thin-data
// prediction.
const thinHistory: any[] = [
  { id: 'thin_1', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-01', homeTeam: 'Alpha FC', awayTeam: 'Gamma Town', fthg: 4, ftag: 0, ftr: 'H' },
  { id: 'thin_2', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-08', homeTeam: 'Beta United', awayTeam: 'Alpha FC', fthg: 0, ftag: 4, ftr: 'A' },
  { id: 'thin_3', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-15', homeTeam: 'Alpha FC', awayTeam: 'Delta City', fthg: 5, ftag: 1, ftr: 'H' },
  { id: 'thin_4', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-02', homeTeam: 'Beta United', awayTeam: 'Gamma Town', fthg: 0, ftag: 3, ftr: 'A' },
  { id: 'thin_5', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-09', homeTeam: 'Delta City', awayTeam: 'Beta United', fthg: 4, ftag: 1, ftr: 'A' },
  { id: 'thin_6', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-16', homeTeam: 'Beta United', awayTeam: 'Epsilon FC', fthg: 1, ftag: 4, ftr: 'A' },
];

const TEAM_POOL = [
  'Alpha FC', 'Beta United', 'Gamma Town', 'Delta City',
  'Epsilon FC', 'Zeta Rovers', 'Eta Athletic', 'Theta City',
];

function splitFixture(id: string, home: string, away: string, dateOffsetDays = 2): any {
  const d = dateStr(dateOffsetDays);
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

// n fixtures with distinct (teams, date) pairs so the engine cannot
// dedupe two rows as the same match.
function splitFixtures(prefix: string, n: number): any[] {
  const out: any[] = [];
  for (let i = 0; i < n; i++) {
    const home = TEAM_POOL[i % TEAM_POOL.length];
    const away = TEAM_POOL[(i + 3) % TEAM_POOL.length];
    out.push(splitFixture(`${prefix}_${String(i).padStart(2, '0')}`, home, away, 2 + (i % 10)));
  }
  return out;
}

function makeEngineResult(predicted: number): any {
  return {
    predictedCount: predicted,
    skippedCount: 0,
    melbetOddsCount: 0,
    highData90Count: 0,
    simplexNormalizedCount: 0,
    staleKeptCount: 0,
    thinDataPredictedCount: 0,
    skipReasons: { missingMetadata: 0, errors: 0, matchingMissCohort: 0, matchingMissNameVariant: 0 },
  };
}

// Poll a job until it leaves RUNNING/PENDING (or the deadline hits).
// Returns the last-seen record; throws on timeout.
async function waitForJob(svc: any, jobId: string, timeoutMs = 60_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let cur: any = null;
  while (Date.now() < deadline) {
    cur = svc.getJob(jobId);
    if (cur && cur.status !== 'RUNNING' && cur.status !== 'PENDING') return cur;
    await sleep(100);
  }
  throw new Error(
    `job ${jobId} did not reach a terminal status within ${timeoutMs}ms (last: ${JSON.stringify(cur?.status)})`
  );
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  label: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for: ${label}`);
}

function stopWorker(hydrationWorkerService: any): void {
  try {
    if (typeof hydrationWorkerService?.stop === 'function') hydrationWorkerService.stop();
  } catch {}
}

// P3: a completed sync now chains a PREDICTIONS job that outlives
// the test's sync assertions. Cancel any PREDICTIONS job left in the
// map before restoring stubs — otherwise the next test's startJob
// throws while one is active (and startPredictionJob would attach to
// it instead of starting a fresh job).
function cancelChainedJobs(svc: any): void {
  try {
    for (const j of (svc as any).jobs.values()) {
      if (j?.jobType === 'PREDICTIONS') {
        try { svc.cancelJob(j.id); } catch {}
      }
    }
  } catch {}
}

// --- Shared stub sets -------------------------------------------------------

// Full Sync lanes, copied from the syncOrderingQ1Q2.test.ts harness:
// every lane is a stub, so the sync runs end to end on the temp DB
// with no live network. Returns a restore function.
function stubFullSyncLanes(loadedApp: any, fixtures: any[]): () => void {
  const { flashscoreScraperService, melbetOddsService } = loadedApp;
  const orig: Array<[any, string, any]> = [];
  const replace = (obj: any, key: string, fn: any) => {
    orig.push([obj, key, obj[key]]);
    obj[key] = fn;
  };
  replace(melbetOddsService, 'scrapeUpcomingFixtures', async () => []);
  replace(flashscoreScraperService, 'syncUpcomingFlashscoreMatches', async () => ({
    count: fixtures.length,
    fixtures,
  }));
  replace(flashscoreScraperService, 'syncHistoricalData', async () => ({
    success: true,
    matchesCount: 0,
    message: 'stubbed',
  }));
  replace(flashscoreScraperService, 'syncHistoricalArchivesForUpcomingLeagues', async () => ({
    leaguesAttempted: 0,
    matchesInserted: 0,
  }));
  replace(flashscoreScraperService, 'syncAllCatalogStandings', async () => ({
    totalAttempted: 0,
    savedCount: 0,
    skippedFresh: 0,
    aborted: false,
    circuitBroken: false,
  }));
  replace(flashscoreScraperService, 'prefetchH2HForUpcomingFixtures', async () => 0);
  replace(flashscoreScraperService, 'enrichHistoricalShotStatsForUpcomingTeams', async () => 0);
  replace(flashscoreScraperService, 'getLiveScores', async () => []);
  replace(melbetOddsService, 'prefetchOddsForUpcomingFixtures', async () => 0);
  return () => {
    for (const [obj, key, fn] of orig) obj[key] = fn;
  };
}

// Prediction-job dependencies that would otherwise touch the network:
// Step 1 reconcile, Step 2 odds/H2H hydration, and the precompute step
// (DESIGN §6: volatilities/rules/calibration move into the prediction
// job). The precompute stubs are inert against current code (the
// prediction job does not call them yet) and load-bearing after the
// split. Returns a restore function.
function stubPredictionJobDeps(loadedApp: any): () => void {
  const { predictionsDb, ServerEngine, flashscoreScraperService, melbetOddsService } = loadedApp;
  const orig: Array<[any, string, any]> = [];
  const replace = (obj: any, key: string, fn: any) => {
    orig.push([obj, key, obj[key]]);
    obj[key] = fn;
  };
  replace(predictionsDb, 'reconcileAndSyncResults', async () => undefined);
  replace(melbetOddsService, 'prefetchOddsForUpcomingFixtures', async () => 0);
  replace(flashscoreScraperService, 'prefetchH2HForUpcomingFixtures', async () => 0);
  replace(ServerEngine, 'ensureVolatilitiesAndRulesFresh', () => ({
    allMatches: thinHistory,
    volatilityRecords: [],
    leagueRules: [],
  }));
  replace(ServerEngine, 'ensureCalibrationProfileFreshAsync', async () => null);
  return () => {
    for (const [obj, key, fn] of orig) obj[key] = fn;
  };
}

// Counting stub for ServerEngine.recalculateUpcomingFromDbInChunks.
// `calls` records every invocation: fixture ids, inner chunk size, and
// the options object (asserted on for alreadyClearedUpcoming).
// `onCall` (optional) runs inside the stub before it returns — tests
// use it to cancel a job mid-lane. Returns { calls, restore }.
function stubEngine(
  loadedApp: any,
  onCall?: (callNo: number, items: any[]) => void | Promise<void>
): { calls: any[]; restore: () => void } {
  const { ServerEngine } = loadedApp;
  const orig = ServerEngine.recalculateUpcomingFromDbInChunks;
  const calls: any[] = [];
  ServerEngine.recalculateUpcomingFromDbInChunks = async (
    items: any[],
    chunkSize: number,
    onProgress: any,
    options: any
  ) => {
    const callNo = calls.length + 1;
    calls.push({ ids: items.map((f: any) => String(f.id)), chunkSize, options: { ...(options || {}) } });
    if (onCall) await onCall(callNo, items);
    const res = makeEngineResult(items.length);
    if (typeof onProgress === 'function') {
      try {
        onProgress(items.length, items.length, res.predictedCount, 0);
      } catch {}
    }
    return res;
  };
  return { calls, restore: () => { ServerEngine.recalculateUpcomingFromDbInChunks = orig; } };
}

// Wrap syncJobService.startPredictionJob with a spy that records the
// options object of every call (the chain call in executeJob goes
// through this.startPredictionJob, so the spy sees it) and delegates.
// `onCall` (optional) runs synchronously inside the spy, before the
// real call — tests use it to snapshot counters at the exact instant
// the chain fires, which is the last moment the sync itself could
// have done anything (the chained job's own work starts after it).
function spyStartPredictionJob(svc: any, onCall?: (options: any) => void): { calls: any[]; restore: () => void } {
  const orig = svc.startPredictionJob.bind(svc);
  const calls: any[] = [];
  svc.startPredictionJob = (options: any) => {
    calls.push({ ...(options || {}) });
    if (onCall) onCall(options);
    return orig(options);
  };
  return { calls, restore: () => { svc.startPredictionJob = orig; } };
}

// ===========================================================================
// (a1) Full Sync completes with ZERO predictions calculated and a
//     data-only completion message. (P2 — Stage 4 removal.)
// ===========================================================================
// FAILS TODAY (pre-P2): executeJob still calculates predictions inline
// in Stage 4 (the engine stub IS called during the sync) and the
// merge-mode completion message says nothing about predictions at all.
test('(a1) Full Sync completes with zero predictions calculated and a data-only message', async () => {
  const app = await loadApp();
  const { syncJobService: svc, hydrationWorkerService } = app;
  const fixtures = splitFixtures('fs_split_a', 3);
  const restoreLanes = stubFullSyncLanes(app, fixtures);
  const restoreDeps = stubPredictionJobDeps(app);
  const { calls: engineCalls, restore: restoreEngine } = stubEngine(app);
  // Snapshot the engine-call count at the exact instant the chain
  // fires: the chain call is the last thing the sync does, so the
  // count then is exactly the sync's own engine work. (Polling for
  // COMPLETED and snapshotting after is racy — the chained job can
  // make its first engine call inside the poll gap.)
  let engineCallsAtChain = -1;
  const { calls: chainCalls, restore: restoreSpy } = spyStartPredictionJob(svc, () => {
    engineCallsAtChain = engineCalls.length;
  });
  try {
    const job = svc.startJob({});
    const final = await waitForJob(svc, job.id, 60_000);
    assert.equal(final.status, 'COMPLETED', `sync job should COMPLETE, got ${final.status}: ${final.error || ''}`);
    assert.equal(chainCalls.length, 1, `the sync must chain exactly one prediction job, got ${chainCalls.length}`);
    assert.equal(
      engineCallsAtChain,
      0,
      `sync job must calculate ZERO predictions inline (engine calls at chain time=${engineCallsAtChain}) — before the split Stage 4 calls the engine`
    );

    // The completion message is data-only: it says data is done and
    // predictions are pending/running separately, never that
    // predictions are up to date.
    const msg = String(final.message || '');
    assert.ok(/predict/i.test(msg), `sync completion message must mention predictions (got: ${JSON.stringify(msg)})`);
    assert.ok(
      !/predicted\b|up to date|up-to-date/i.test(msg),
      `sync completion message must not claim predictions are done/up to date (got: ${JSON.stringify(msg)})`
    );
    // The completion payload still carries the stored DB total
    // (re-read from engine stats), not a run count.
    const { predictionsDb: pdb } = app;
    assert.equal(
      final.predictionsCount,
      await pdb.countAsync('all'),
      'predictionsCount in the completion payload must be the stored DB total'
    );
  } finally {
    cancelChainedJobs(svc);
    restoreSpy();
    restoreEngine();
    restoreDeps();
    restoreLanes();
    stopWorker(hydrationWorkerService);
  }
});

// ===========================================================================
// (a2) …and auto-starts a PREDICTIONS job. (P3 — chaining.)
// ===========================================================================
// FAILS TODAY: no chained job is started (startPredictionJob is never
// called from the completion path). Stays skipped until P3 wires the
// chain call.
test('(a2) Full Sync auto-starts a PREDICTIONS job', async () => { // P3: un-skipped — chaining wired in the completion path
  const app = await loadApp();
  const { syncJobService: svc, hydrationWorkerService } = app;
  const fixtures = splitFixtures('fs_split_a2', 3);
  const restoreLanes = stubFullSyncLanes(app, fixtures);
  const restoreDeps = stubPredictionJobDeps(app);
  const { calls: engineCalls, restore: restoreEngine } = stubEngine(app);
  // Same chain-time snapshot as (a1): the chained job can make its
  // first engine call inside the gap between the sync completing and
  // the test observing it, so the end-of-test count cannot tell the
  // sync's work from the chained job's.
  let engineCallsAtChain = -1;
  const { calls: chainCalls, restore: restoreSpy } = spyStartPredictionJob(svc, () => {
    engineCallsAtChain = engineCalls.length;
  });
  let chainedJobId = '';
  try {
    const job = svc.startJob({});
    const final = await waitForJob(svc, job.id, 60_000);
    assert.equal(final.status, 'COMPLETED', `sync job should COMPLETE, got ${final.status}: ${final.error || ''}`);
    assert.equal(engineCallsAtChain, 0, 'the sync itself must calculate zero predictions');

    // The chained prediction job was started exactly once, as a chained
    // (ungated) run — DESIGN §4. The option name is still open
    // (chainFromSync vs ungated); accept either spelling here.
    await waitFor(() => chainCalls.length >= 1, 10_000, 'chained startPredictionJob call');
    assert.equal(chainCalls.length, 1, `exactly one chained prediction job should start, got ${chainCalls.length}`);
    const chainOpts = chainCalls[0];
    assert.equal(chainOpts.resetData, false, 'chained run must not reset prediction data');
    assert.ok(
      chainOpts.chainFromSync === true,
      `chained run must be marked as chained (options=${JSON.stringify(chainOpts)})`
    );

    // The chained job exists as its own job record and is running (or
    // already complete — the stubbed engine is instant). Resolve it
    // from the jobs map: the only PREDICTIONS job created during this
    // test.
    let predJob: any = null;
    for (const j of (svc as any).jobs.values()) {
      if (j.jobType === 'PREDICTIONS') predJob = j;
    }
    assert.ok(predJob, 'a PREDICTIONS job record must exist after the sync completes');
    chainedJobId = predJob.id;
    assert.ok(
      predJob.status === 'RUNNING' || predJob.status === 'COMPLETED',
      `chained prediction job should be RUNNING or COMPLETED, got ${predJob.status}`
    );
  } finally {
    if (chainedJobId) {
      try { svc.cancelJob(chainedJobId); } catch {}
    }
    restoreSpy();
    restoreEngine();
    restoreDeps();
    restoreLanes();
    stopWorker(hydrationWorkerService);
  }
});

// ===========================================================================
// (a3) Stage 4 finalize still runs its kept pieces: live-scores
//     commit, stale-match reconcile, SQLite checkpoint + index warmup —
//     and NOT the moved pieces (precompute, rankings, prediction lane,
//     featured-tips warmup). Data counts are unchanged. (P2.)
// ===========================================================================
// FAILS TODAY (pre-P2): the moved pieces still run in Stage 4 — the
// volatilities/calibration stubs, the rankings stub and the featured
// tips stub are all called, and the engine stub is called too.
test('(a3) Stage 4 finalize still commits live scores, reconciles and checkpoints — without the moved pieces', async () => {
  const app = await loadApp();
  const { syncJobService: svc, predictionsDb, ServerEngine, flashscoreScraperService, fixturesWorkerService, leaguePerformanceDb, hydrationWorkerService } = app;
  const fixtures = splitFixtures('fs_split_a3', 3);
  const restoreLanes = stubFullSyncLanes(app, fixtures);
  const { calls: engineCalls, restore: restoreEngine } = stubEngine(app);
  // Two live scores for two of the three fixtures (Stage 3 fetches
  // them; Stage 4 commits them).
  const liveScores = [
    { fixtureId: fixtures[0].id, league: 'E0', leagueName: 'Premier League', homeTeam: fixtures[0].homeTeam, awayTeam: fixtures[0].awayTeam, status: 'LIVE', minute: 63, homeScore: 1, awayScore: 0 },
    { fixtureId: fixtures[1].id, league: 'E0', leagueName: 'Premier League', homeTeam: fixtures[1].homeTeam, awayTeam: fixtures[1].awayTeam, status: 'LIVE', minute: 21, homeScore: 0, awayScore: 0 },
  ];
  const origLive = flashscoreScraperService.getLiveScores;
  flashscoreScraperService.getLiveScores = async () => liveScores;
  // Counting wrappers (call through) over the kept and moved pieces.
  const seen: Record<string, number> = { reconcile: 0, ensureIndex: 0, tips: 0, vol: 0, cal: 0, rankings: 0 };
  const wrap = (obj: any, key: string, name: string) => {
    const orig = obj[key];
    obj[key] = (...args: any[]) => { seen[name]++; return orig.apply(obj, args); };
    return () => { obj[key] = orig; };
  };
  const restores = [
    wrap(predictionsDb, 'reconcileStaleMatches', 'reconcile'),
    wrap(fixturesWorkerService, 'ensureIndexReady', 'ensureIndex'),
    wrap(fixturesWorkerService, 'getFeaturedHighConfidenceTips', 'tips'),
    wrap(ServerEngine, 'ensureVolatilitiesAndRulesFresh', 'vol'),
    wrap(ServerEngine, 'ensureCalibrationProfileFreshAsync', 'cal'),
    wrap(leaguePerformanceDb, 'recomputeAndPersistRankings', 'rankings'),
  ];
  // Snapshot the moved-pieces counters at the exact instant the chain
  // fires (see (a1)): the chained job runs the precompute/rankings/
  // tips/engine itself after the sync completes, so the end-of-test
  // counts cannot tell the sync's work from the chained job's.
  let movedAtChain: any = null;
  const { restore: restoreSpy } = spyStartPredictionJob(svc, () => {
    movedAtChain = { engine: engineCalls.length, ...seen };
  });
  try {
    const job = svc.startJob({});
    const final = await waitForJob(svc, job.id, 60_000);
    assert.equal(final.status, 'COMPLETED', `sync job should COMPLETE, got ${final.status}: ${final.error || ''}`);
    // Kept pieces ran (read at the end — they only grow).
    assert.ok(seen.reconcile >= 1, `Stage 4 must still reconcile stale matches (calls=${seen.reconcile})`);
    assert.ok(seen.ensureIndex >= 1, `Stage 4 must still warm the feed index (calls=${seen.ensureIndex})`);
    assert.equal(final.livePredictionsCount, 2, `live-scores commit must save both live rows (livePredictionsCount=${final.livePredictionsCount})`);
    // Moved pieces did NOT run in the sync (read at chain time).
    assert.ok(movedAtChain, 'the sync must have chained a prediction job');
    assert.equal(movedAtChain.engine, 0, 'the sync must not call the prediction engine');
    assert.equal(movedAtChain.vol, 0, 'volatilities precompute must not run in the sync any more (prediction job owns it)');
    assert.equal(movedAtChain.cal, 0, 'calibration precompute must not run in the sync any more (prediction job owns it)');
    assert.equal(movedAtChain.rankings, 0, 'league rankings must not run in the sync any more (prediction job owns them)');
    assert.equal(movedAtChain.tips, 0, 'featured-tips warmup must not run in the sync any more (prediction job warms after calc)');
    // Data counts unchanged vs the pre-split stubbed run.
    assert.equal(final.upcomingCount, 3, 'upcoming count must be unchanged by the split');
    assert.equal(final.oddsCount, 0, 'odds count must be unchanged by the split');
    assert.equal(final.standingsCount, 0, 'standings count must be unchanged by the split');
    assert.match(String(final.message || ''), /2 live/, 'completion message must carry the live count');
  } finally {
    cancelChainedJobs(svc);
    restoreSpy();
    for (const restore of restores) restore();
    flashscoreScraperService.getLiveScores = origLive;
    restoreEngine();
    restoreLanes();
    stopWorker(hydrationWorkerService);
    // The live-scores commit saved two LIVE rows into the shared temp
    // DB; later tests in this file enumerate the whole upcoming slate
    // (e.g. (c3) asserts every slate fixture was predicted), and LIVE
    // rows are correctly never predicted — so remove them again.
    try {
      app.sqliteClient.sqliteDb
        .prepare('DELETE FROM upcoming_fixtures WHERE id IN (?, ?)')
        .run(liveScores[0].fixtureId, liveScores[1].fixtureId);
    } catch {}
  }
});

// ===========================================================================
// (b) Chunked-lane prediction == old Stage 4 on the same fixture set.
// ===========================================================================
// FAILS TODAY: there is no chunked lane inside executePredictionJob —
// Step 3 is a single recalculateUpcomingFromDbInChunks(upcoming, 150)
// call with NO precomputed inputs and alreadyClearedUpcoming: true.
// The lane path this test exercises (planFixtureChunks 50 +
// runChunkedLane + per-chunk engine calls with Stage 4's options) does
// not exist in the prediction job yet, so the comparison has nothing to
// compare against; the test as written still runs the lane directly and
// will FAIL if the lane's per-fixture probabilities diverge from the
// direct call's. Compare probabilities/counts only, never raw stored
// JSON: predicted_at (and the 7-day aged-out rule / 2-year window)
// differ per run (DESIGN §2.3).
test('(b) chunked-lane prediction produces identical probabilities/counts to the old Stage 4 direct call', async () => {
  const app = await loadApp();
  const { ServerEngine, predictionsDb, flashscoreScraperService, planFixtureChunks, runChunkedLane, dbChunkStore, SYNC_CHUNK_PREDICTION_SIZE } = app;
  const origFetch = flashscoreScraperService.fetchFlashscoreFeed;
  flashscoreScraperService.fetchFlashscoreFeed = async () => null; // no remote H2H: deterministic, offline
  try {
    const fixtures = splitFixtures('fs_split_b', 60);
    const ids = fixtures.map((f: any) => f.id);
    const makeRunOpts = (): any => ({
      skipRemoteH2H: false, // as Stage 4 calls it
      alreadyClearedUpcoming: false,
      collectFixtures: false,
      shouldCancel: () => false,
      precomputedMatches: thinHistory,
      precomputedVolatilityRecords: [],
      precomputedLeagueRules: [],
      precomputedCalibrationProfile: null,
    });
    const snapshotProbs = (): Map<string, { h: number; d: number; a: number }> => {
      const stored = predictionsDb.getPredictionsByIds(ids);
      const out = new Map();
      for (const id of ids) {
        const p = stored.get(id)?.prediction;
        if (p) out.set(id, { h: p.homeWinProb, d: p.drawProb, a: p.awayWinProb });
      }
      return out;
    };

    // Baseline: the old Stage 4 shape — one direct engine call over the
    // whole slate with Stage 4's options (precomputed inputs, per-chunk
    // clearing semantics).
    const resA = await ServerEngine.recalculateUpcomingFromDbInChunks([...fixtures], 150, undefined, makeRunOpts());
    const probsA = snapshotProbs();
    assert.ok(resA.predictedCount > 0, 'baseline run must predict at least one fixture');
    assert.equal(
      probsA.size,
      resA.predictedCount,
      `stored predictions (${probsA.size}) must equal the baseline predicted count (${resA.predictedCount})`
    );

    // Clear between runs so run B writes fresh rows (upserts would
    // otherwise mask a divergence, and predicted_at differs anyway).
    await predictionsDb.clearPredictions('upcoming', 'split-test-b-clear');

    // Candidate: the split prediction job's lane — planFixtureChunks
    // (50) + runChunkedLane + the same per-chunk engine call.
    const planned = planFixtureChunks('predictions', [...fixtures], SYNC_CHUNK_PREDICTION_SIZE);
    assert.ok(planned.length >= 2, `60 fixtures at chunk size ${SYNC_CHUNK_PREDICTION_SIZE} must plan >= 2 chunks, got ${planned.length}`);
    let lanePredicted = 0;
    let laneSkipped = 0;
    const laneRes = await runChunkedLane(
      'pred_split_b_lane',
      'predictions',
      planned,
      async (chunk: any) => {
        const r = await ServerEngine.recalculateUpcomingFromDbInChunks(chunk.items, 150, undefined, makeRunOpts());
        lanePredicted += r.predictedCount;
        laneSkipped += r.skippedCount;
        return r;
      },
      { store: dbChunkStore }
    );
    assert.equal(laneRes.dead, 0, `no lane chunk may dead-letter (dead=${JSON.stringify(laneRes.deadChunks)})`);
    const probsB = snapshotProbs();

    assert.equal(lanePredicted, resA.predictedCount, `lane predicted count (${lanePredicted}) must equal baseline (${resA.predictedCount})`);
    assert.equal(laneSkipped, resA.skippedCount, `lane skipped count (${laneSkipped}) must equal baseline (${resA.skippedCount})`);
    assert.equal(probsB.size, probsA.size, `stored prediction counts must match (baseline ${probsA.size}, lane ${probsB.size})`);
    for (const [id, pa] of probsA) {
      const pb = probsB.get(id);
      assert.ok(pb, `lane run must store a prediction for ${id}`);
      assert.deepEqual(
        pb,
        pa,
        `probabilities for ${id} must be identical between the direct call and the chunked lane (baseline ${JSON.stringify(pa)}, lane ${JSON.stringify(pb)})`
      );
    }
  } finally {
    flashscoreScraperService.fetchFlashscoreFeed = origFetch;
  }
});

// ===========================================================================
// (c1) Lane level: an interrupted lane resumes from its checkpoints.
// ===========================================================================
// FAILS TODAY (as a prediction-job property): runChunkedLane itself
// already checkpoints — this level passes today and pins the mechanism
// the prediction job must reuse. It fails as a *prediction-job* test
// only in the sense that executePredictionJob does not call
// runChunkedLane at all yet (see (c3)); this test guards the store
// contract the resume depends on.
test('(c1) runChunkedLane resumes: done chunks are skipped on re-entry, the lane still completes', async () => {
  const app = await loadApp();
  const { planFixtureChunks, runChunkedLane, dbChunkStore } = app;
  const fixtures = splitFixtures('fs_split_c1', 6);
  const planned = planFixtureChunks('predictions', [...fixtures], 2); // 3 chunks of 2
  assert.equal(planned.length, 3, '6 fixtures at size 2 must plan 3 chunks');
  const jobId = 'pred_split_c1_lane';
  const executedIds: string[] = [];
  let stopAfterFirst = false;

  const runLane = async (stop: boolean) =>
    runChunkedLane(
      jobId,
      'predictions',
      planned,
      async (chunk: any) => {
        executedIds.push(...chunk.items.map((f: any) => String(f.id)));
        return { ok: true };
      },
      {
        store: dbChunkStore,
        shouldStop: () => stop && stopAfterFirst,
        onChunkDone: () => {
          stopAfterFirst = true;
        },
      }
    );

  // First run: stop after the first chunk completes.
  const res1 = await runLane(true);
  assert.equal(res1.done, 1, `first run must complete exactly 1 chunk before stopping, got ${res1.done}`);
  const firstChunkIds = [...executedIds];
  assert.equal(firstChunkIds.length, 2, 'first chunk must have executed 2 fixtures');

  // Second run: same jobId/lane/plan — the done chunk must be skipped.
  stopAfterFirst = false;
  const res2 = await runLane(false);
  assert.equal(res2.done, 3, `resumed run must end with all 3 chunks done, got ${res2.done}`);
  assert.equal(res2.dead, 0, 'no chunk may dead-letter on resume');
  const secondRunIds = executedIds.slice(firstChunkIds.length);
  assert.equal(secondRunIds.length, 4, 'resumed run must execute only the 4 remaining fixtures');
  for (const id of firstChunkIds) {
    assert.ok(!secondRunIds.includes(id), `done chunk fixture ${id} must NOT be re-executed on resume`);
  }
  assert.deepEqual(
    [...executedIds].sort(),
    fixtures.map((f: any) => f.id).sort(),
    'across both runs every fixture must be executed exactly once'
  );
});

// ===========================================================================
// (c2) Watchdog auto-resume gate: PREDICTIONS jobs become resumable.
// ===========================================================================
// FAILS TODAY: shouldAutoResumeAfterWatchdog is FULL-only by design —
// "prediction jobs have no chunk checkpoints — no auto-resume"
// (syncResume.test.ts). Once the prediction job has checkpoints (DESIGN
// §6), the gate must admit PREDICTIONS jobs on the same terms.
test('(c2) watchdog-aborted PREDICTIONS job is auto-resumable once checkpoints exist', async () => { // P4: un-skipped — checkpoints now exist (P1), gate admits PREDICTIONS
  const app = await loadApp();
  const { shouldAutoResumeAfterWatchdog } = app;
  const NOW = 1_767_000_000_000;
  const MIN = 60_000;
  const base: any = {
    id: 'pred-watchdog-1',
    status: 'FAILED',
    progress: 55,
    currentStep: 'Calculating predictions',
    stepIndex: 3,
    totalSteps: 3,
    matchesCount: 0,
    upcomingCount: 55,
    predictionsCount: 0,
    historicalPredictionsCount: 0,
    livePredictionsCount: 0,
    startTime: NOW - 80 * MIN,
    lastUpdatedAt: NOW - 80 * MIN,
    jobType: 'PREDICTIONS',
    timedOut: true,
    resumeCount: 0,
    options: {},
  };
  assert.equal(shouldAutoResumeAfterWatchdog(base, false), true);
  assert.equal(shouldAutoResumeAfterWatchdog({ ...base, jobType: 'FULL' }, false), true, 'FULL jobs stay resumable');
  assert.equal(shouldAutoResumeAfterWatchdog({ ...base, status: 'RUNNING' }, false), false);
  assert.equal(shouldAutoResumeAfterWatchdog({ ...base, timedOut: false }, false), false, 'an inactivity stall is not a max-duration abort');
  assert.equal(shouldAutoResumeAfterWatchdog({ ...base, resumeCount: 1 }, false), false, 'interrupted more than once fails, like the boot path');
  assert.equal(shouldAutoResumeAfterWatchdog(base, true), false, 'never resume over an active job');
  assert.equal(shouldAutoResumeAfterWatchdog(null, false), false);
});

// ===========================================================================
// (c3) Service level: an aborted prediction job resumes at the next
//     un-done chunk and completes without redoing done chunks.
// ===========================================================================
// FAILS TODAY: executePredictionJob has no chunk checkpoints at all —
// it is a single engine call, so there is no done-chunk state for a
// re-entry to skip, and a re-entry restarts from scratch (the boot
// path at syncJobService.ts:524 calls it unconditionally). After the
// split the same re-entry must skip done chunks (DESIGN §6).
//
// NOTE on the in-flight chunk: a chunk aborted mid-flight is left
// 'running' and is only reclaimable once its heartbeat is older than
// SYNC_CHUNK_STALE_CLAIM_MS (10 min). The in-process watchdog resume
// fires 5 s after the abort — inside that window — so this test resets
// non-done chunk rows via dbChunkStore.reset before re-entry, which is
// exactly the state a stale heartbeat produces. Whether the real resume
// path should do that reset itself is an open implementation question
// (see tests/README.md).
test('(c3) aborted prediction job resumes from checkpoints and completes without redoing done chunks', async () => {
  const app = await loadApp();
  const { syncJobService: svc, db, dbChunkStore, buildResumedJobState } = app;
  const fixtures = splitFixtures('fs_split_c3', 55);
  db.saveUpcomingFixturesSync(fixtures, { skipPredictionRecovery: true });
  const restoreDeps = stubPredictionJobDeps(app);
  // 2nd engine call sleeps 400 ms so the test can cancel mid-chunk-2
  // (chunk 1 already done) instead of racing the instant stub.
  const { calls: engineCalls, restore: restoreEngine } = stubEngine(app, async (callNo: number) => {
    if (callNo === 2) await sleep(400);
  });
  let jobId = '';
  try {
    const job = svc.startPredictionJob({ resetData: false });
    jobId = job.id;

    // Cancel as soon as the first chunk is checkpointed done.
    let cancelled = false;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const summary = dbChunkStore.summary(jobId, 'predictions');
      if ((summary.done || 0) >= 1) {
        svc.cancelJob(jobId);
        cancelled = true;
        break;
      }
      const cur = svc.getJob(jobId);
      if (cur && cur.status !== 'RUNNING' && cur.status !== 'PENDING') break;
      await sleep(10);
    }
    assert.ok(cancelled, 'the job should have checkpointed a first chunk to cancel against');
    const aborted = await waitForJob(svc, jobId, 30_000);
    assert.equal(aborted.status, 'CANCELLED', `aborted run should end CANCELLED, got ${aborted.status}`);

    const rows = dbChunkStore.getChunks(jobId, 'predictions');
    const doneRows = rows.filter((r: any) => r.status === 'done');
    assert.ok(doneRows.length >= 1, `at least one chunk must be checkpointed done (rows=${JSON.stringify(rows.map((r: any) => r.status))})`);
    const doneIds = new Set<string>(doneRows.flatMap((r: any) => r.itemIds));
    const callsRun1 = engineCalls.length;
    assert.ok(callsRun1 >= 1, 'the aborted run must have executed at least one chunk');

    // Fast-forward the stale-claim window for the in-flight chunk (see
    // the header note): reset every non-done row to pending.
    for (const r of rows) {
      if (r.status !== 'done') dbChunkStore.reset(jobId, 'predictions', r.chunkKey, Date.now());
    }

    // Re-enter exactly the way resumeInterruptedJobsOnBoot does: fresh
    // clock + fresh abort controller, same jobId (same sync_chunks
    // rows), resetData discarded (false).
    const saved = svc.getJob(jobId);
    const { job: resumedJob, options: nextOptions } = buildResumedJobState(saved, Date.now(), 0);
    (svc as any).jobs.set(resumedJob.id, resumedJob);
    (svc as any).abortControllers.set(resumedJob.id, new AbortController());
    (svc as any).persistJobState(resumedJob, true, nextOptions);
    await (svc as any).executePredictionJob(resumedJob.id, { resetData: false });

    const final = svc.getJob(jobId);
    assert.equal(final.status, 'COMPLETED', `resumed prediction job should COMPLETE, got ${final.status}: ${final.error || ''}`);
    const run2Calls = engineCalls.slice(callsRun1);
    assert.ok(run2Calls.length >= 1, 'the resumed run must execute the remaining chunk(s)');
    for (const call of run2Calls) {
      for (const id of call.ids) {
        assert.ok(!doneIds.has(id), `resumed run must NOT re-execute done-chunk fixture ${id}`);
      }
    }
    // Across both runs every slate fixture was predicted exactly once.
    const slateIds = new Set<string>(
      db.getUpcomingFixturesForPrediction().map((f: any) => String(f.id))
    );
    const allExecuted = new Set<string>(engineCalls.flatMap((c: any) => c.ids));
    for (const id of slateIds) {
      assert.ok(allExecuted.has(id), `fixture ${id} must have been predicted in one of the two runs`);
    }
  } finally {
    if (jobId) {
      try { svc.cancelJob(jobId); } catch {}
    }
    restoreEngine();
    restoreDeps();
  }
});

// ===========================================================================
// (c4) Watchdog level: a watchdog-aborted PREDICTIONS job auto-resumes
//     in-process and completes without redoing done chunks — and a
//     chained run resumes as chained, not as manual. (P4.)
// ===========================================================================
// FAILS TODAY (pre-P4): shouldAutoResumeAfterWatchdog is FULL-only,
// so failStaleJob never schedules a resume for a PREDICTIONS job —
// the job stays FAILED and the completion wait times out. Two more
// FULL-only assumptions would break the resume even with the gate
// open: resumeWatchdogAbortedJob returns early when scraping is off
// (a prediction job does not need scraping — the boot path gates
// only FULL jobs on it), and it re-enters executeJob unconditionally.
// A third trap: buildResumedJobState rebuilds options from the
// in-memory job, which carries no options — persisting that would
// wipe the chained run's chainFromSync/predictFixtureIds from the
// job row, so the resumed run would recover as manual. This test
// drives the real path (failStaleJob -> 5 s scheduleWatchdogResume
// timer -> resumeWatchdogAbortedJob -> executePredictionJob), with
// scraping OFF, and asserts the resumed run stayed chained.
test('(c4) watchdog-aborted chained PREDICTIONS job auto-resumes and completes without redoing done chunks', async () => {
  const app = await loadApp();
  const { syncJobService: svc, db, dbChunkStore, hydrationWorkerService } = app;
  const { disableScrapingManually, enableScrapingManually } = await import('../core/scrapingGate.js');
  const fixtures = splitFixtures('fs_split_c4', 55);
  db.saveUpcomingFixturesSync(fixtures, { skipPredictionRecovery: true });
  const restoreDeps = stubPredictionJobDeps(app);
  // 2nd engine call sleeps 400 ms so the test can watchdog-abort
  // mid-chunk-2 (chunk 1 already done) instead of racing the stub.
  const { calls: engineCalls, restore: restoreEngine } = stubEngine(app, async (callNo: number) => {
    if (callNo === 2) await sleep(400);
  });
  let jobId = '';
  try {
    const job = svc.startPredictionJob({ resetData: false, chainFromSync: true });
    jobId = job.id;

    // Abort by the 90-min watchdog (not a user cancel) as soon as
    // the first chunk is checkpointed done — via the real failStaleJob
    // entry point, so the 5 s scheduleWatchdogResume timer is armed.
    // Scraping is off for this test: a prediction job must not need
    // it to resume (the boot path gates only FULL jobs on scraping).
    disableScrapingManually();
    let aborted = false;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const summary = dbChunkStore.summary(jobId, 'predictions');
      if ((summary.done || 0) >= 1) {
        (svc as any).failStaleJob(svc.getJob(jobId), 'Job exceeded maximum runtime limit (5400s)', true);
        aborted = true;
        break;
      }
      const cur = svc.getJob(jobId);
      if (cur && cur.status !== 'RUNNING' && cur.status !== 'PENDING') break;
      await sleep(10);
    }
    assert.ok(aborted, 'the job should have checkpointed a first chunk to abort against');
    const failed = svc.getJob(jobId);
    assert.equal(failed.status, 'FAILED', `watchdog-aborted run should be FAILED, got ${failed.status}`);
    assert.equal(failed.timedOut, true, 'the abort must be a max-duration (timedOut) abort');

    const rows = dbChunkStore.getChunks(jobId, 'predictions');
    const doneRows = rows.filter((r: any) => r.status === 'done');
    assert.ok(doneRows.length >= 1, `at least one chunk must be checkpointed done (rows=${JSON.stringify(rows.map((r: any) => r.status))})`);
    const doneIds = new Set<string>(doneRows.flatMap((r: any) => r.itemIds));
    const callsRun1 = engineCalls.length;
    assert.ok(callsRun1 >= 1, 'the aborted run must have executed at least one chunk');

    // The in-process watchdog resume fires 5 s after the abort and
    // re-enters executePredictionJob with the same jobId — no manual
    // re-entry, no chunk reset by the test (the R8 reset inside the
    // resumed run reclaims the in-flight chunk itself). waitForJob
    // would return the FAILED row at once, so first wait for the job
    // to come back to RUNNING (the resume re-entry) — or straight to
    // COMPLETED if the stubbed resumed run is faster than the poll —
    // then wait for the terminal status.
    await waitFor(
      () => {
        const s = svc.getJob(jobId)?.status;
        return s === 'RUNNING' || s === 'COMPLETED';
      },
      15_000,
      'watchdog auto-resume re-entering the job as RUNNING'
    );
    const final = await waitForJob(svc, jobId, 30_000);
    assert.equal(final.status, 'COMPLETED', `resumed prediction job should COMPLETE, got ${final.status}: ${final.error || ''}`);
    const run2Calls = engineCalls.slice(callsRun1);
    assert.ok(run2Calls.length >= 1, 'the resumed run must execute the remaining chunk(s)');
    for (const call of run2Calls) {
      for (const id of call.ids) {
        assert.ok(!doneIds.has(id), `resumed run must NOT re-execute done-chunk fixture ${id}`);
      }
    }
    // The resumed run stayed chained: the persisted job options
    // still carry chainFromSync (the P1/P3 recovery pattern reads
    // them back from the row on re-entry).
    const persisted = db.getSyncJobById(jobId);
    assert.equal(persisted?.options?.chainFromSync, true, 'the resumed chained run must keep chainFromSync in the persisted job options');
    assert.equal(persisted?.options?.resetData, false, 'the resumed run must keep resetData=false');
    // Across both runs every slate fixture was predicted exactly once.
    const slateIds = new Set<string>(
      db.getUpcomingFixturesForPrediction().map((f: any) => String(f.id))
    );
    const allExecuted = new Set<string>(engineCalls.flatMap((c: any) => c.ids));
    for (const id of slateIds) {
      assert.ok(allExecuted.has(id), `fixture ${id} must have been predicted in one of the two runs`);
    }
  } finally {
    if (jobId) {
      try { svc.cancelJob(jobId); } catch {}
    }
    enableScrapingManually();
    restoreEngine();
    restoreDeps();
  }
});

// ===========================================================================
// (c5) Boot level: an interrupted PREDICTIONS job is resumed by
//     resumeInterruptedJobsOnBoot with its checkpoints — same jobId,
//     done chunks skipped, in-flight chunk reclaimed — and a chained
//     run resumes as chained. (P4 — DESIGN §6.)
// ===========================================================================
// The boot path already had a PREDICTIONS branch (re-enter
// executePredictionJob with { resetData: false }) and a FULL-only
// scraping gate, but before P1 it restarted from scratch: there were
// no chunk checkpoints to skip. This test drives the real boot entry
// point — a CANCELLED-then-flipped-back-to-RUNNING row, as a restart
// would leave it — with scraping OFF, and asserts the resumed run
// completes without redoing done chunks and keeps chainFromSync.
// The 90-min expiry (PREDICTION_JOB_MAX_DURATION_MS), the
// priorResumes >= 1 guard and the 24 h prune are the same guards the
// FULL path uses and are verified by code inspection (the row here is
// seconds old with resumeCount 0, so all three pass it through).
test('(c5) boot resume of an interrupted PREDICTIONS job skips done chunks and stays chained', async () => {
  const app = await loadApp();
  const { syncJobService: svc, db, dbChunkStore, hydrationWorkerService } = app;
  const { disableScrapingManually, enableScrapingManually } = await import('../core/scrapingGate.js');
  const fixtures = splitFixtures('fs_split_c5', 55);
  db.saveUpcomingFixturesSync(fixtures, { skipPredictionRecovery: true });
  const restoreDeps = stubPredictionJobDeps(app);
  // 2nd engine call sleeps 400 ms so the test can cancel mid-chunk-2
  // (chunk 1 already done) instead of racing the instant stub.
  const { calls: engineCalls, restore: restoreEngine } = stubEngine(app, async (callNo: number) => {
    if (callNo === 2) await sleep(400);
  });
  let jobId = '';
  try {
    const job = svc.startPredictionJob({ resetData: false, chainFromSync: true });
    jobId = job.id;

    // Interrupt the run after the first chunk is checkpointed done.
    let cancelled = false;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const summary = dbChunkStore.summary(jobId, 'predictions');
      if ((summary.done || 0) >= 1) {
        svc.cancelJob(jobId);
        cancelled = true;
        break;
      }
      const cur = svc.getJob(jobId);
      if (cur && cur.status !== 'RUNNING' && cur.status !== 'PENDING') break;
      await sleep(10);
    }
    assert.ok(cancelled, 'the job should have checkpointed a first chunk to cancel against');
    const aborted = await waitForJob(svc, jobId, 30_000);
    assert.equal(aborted.status, 'CANCELLED', `interrupted run should end CANCELLED, got ${aborted.status}`);

    const rows = dbChunkStore.getChunks(jobId, 'predictions');
    const doneRows = rows.filter((r: any) => r.status === 'done');
    assert.ok(doneRows.length >= 1, `at least one chunk must be checkpointed done (rows=${JSON.stringify(rows.map((r: any) => r.status))})`);
    const doneIds = new Set<string>(doneRows.flatMap((r: any) => r.itemIds));
    const callsRun1 = engineCalls.length;
    assert.ok(callsRun1 >= 1, 'the interrupted run must have executed at least one chunk');

    // Simulate the restart: the row goes back to RUNNING (as a
    // process restart would leave it) and the in-memory job is gone.
    // upsertSyncJob with no options COALESCE-preserves the stored
    // { resetData:false, chainFromSync:true } row.
    const inMemory = svc.getJob(jobId);
    db.upsertSyncJob({
      ...inMemory,
      status: 'RUNNING',
      currentStep: 'Calculating predictions',
      error: undefined,
      endTime: undefined,
      lastUpdatedAt: Date.now(),
    });
    (svc as any).jobs.delete(jobId);
    (svc as any).abortControllers.delete(jobId);
    // Scraping off: the boot path gates only FULL jobs on it, so a
    // PREDICTIONS job must still resume.
    disableScrapingManually();
    (svc as any).bootRecoveryChecked = false;
    const resumedCount = svc.resumeInterruptedJobsOnBoot();
    assert.equal(resumedCount, 1, `boot recovery must resume exactly the one interrupted job, got ${resumedCount}`);

    await waitFor(
      () => {
        const s = svc.getJob(jobId)?.status;
        return s === 'RUNNING' || s === 'COMPLETED';
      },
      15_000,
      'boot-resumed job re-entering as RUNNING'
    );
    const final = await waitForJob(svc, jobId, 30_000);
    assert.equal(final.status, 'COMPLETED', `boot-resumed prediction job should COMPLETE, got ${final.status}: ${final.error || ''}`);
    const run2Calls = engineCalls.slice(callsRun1);
    assert.ok(run2Calls.length >= 1, 'the resumed run must execute the remaining chunk(s)');
    for (const call of run2Calls) {
      for (const id of call.ids) {
        assert.ok(!doneIds.has(id), `resumed run must NOT re-execute done-chunk fixture ${id}`);
      }
    }
    const persisted = db.getSyncJobById(jobId);
    assert.equal(persisted?.options?.chainFromSync, true, 'the boot-resumed chained run must keep chainFromSync in the persisted job options');
    assert.equal(persisted?.options?.resetData, false, 'the boot-resumed run must keep resetData=false');
    const slateIds = new Set<string>(
      db.getUpcomingFixturesForPrediction().map((f: any) => String(f.id))
    );
    const allExecuted = new Set<string>(engineCalls.flatMap((c: any) => c.ids));
    for (const id of slateIds) {
      assert.ok(allExecuted.has(id), `fixture ${id} must have been predicted in one of the two runs`);
    }
  } finally {
    if (jobId) {
      try { svc.cancelJob(jobId); } catch {}
    }
    enableScrapingManually();
    restoreEngine();
    restoreDeps();
  }
});

// ===========================================================================
// (d) A failed prediction job leaves the data sync COMPLETE and the
//     prediction status FAILED.
// ===========================================================================
// FAILS TODAY: there is no chained prediction job at all, so there is
// nothing to fail and no FAILED prediction record — the test times out
// waiting for a PREDICTIONS job to appear. The failure is injected by
// arming a throwing slate query the moment the chain call fires (the
// spy sets the flag synchronously inside startPredictionJob, before
// the job's Step 1 runs), so the sync's own Stage 4 slate read —
// which happens before chaining — is unaffected.
test('(d) failed chained prediction job leaves the sync COMPLETE and prediction FAILED', async () => { // P3: un-skipped — chaining wired in the completion path
  const app = await loadApp();
  const { syncJobService: svc, db, hydrationWorkerService } = app;
  const fixtures = splitFixtures('fs_split_d', 3);
  const restoreLanes = stubFullSyncLanes(app, fixtures);
  const restoreDeps = stubPredictionJobDeps(app);
  const { calls: engineCalls, restore: restoreEngine } = stubEngine(app);
  const { calls: chainCalls, restore: restoreSpy } = spyStartPredictionJob(svc);
  let armFailure = false;
  const origSlate = db.getUpcomingFixturesForPrediction.bind(db);
  db.getUpcomingFixturesForPrediction = (...args: any[]) => {
    if (armFailure) throw new Error('split-test-d: slate query failed');
    return origSlate(...args);
  };
  // Arm the failure inside the chain call itself, before the chained
  // job's Step 1 runs.
  const chainSpyOrig = svc.startPredictionJob;
  svc.startPredictionJob = (options: any) => {
    armFailure = true;
    return chainSpyOrig(options);
  };
  let predJobId = '';
  try {
    const job = svc.startJob({});
    const final = await waitForJob(svc, job.id, 60_000);
    assert.equal(final.status, 'COMPLETED', `sync job should COMPLETE, got ${final.status}`);
    assert.equal(chainCalls.length, 1, 'the sync must chain exactly one prediction job');

    // The chained job id: the only PREDICTIONS job in the map.
    for (const j of (svc as any).jobs.values()) {
      if (j.jobType === 'PREDICTIONS') predJobId = j.id;
    }
    assert.ok(predJobId, 'a PREDICTIONS job record must exist after the sync completes');
    const predFinal = await waitForJob(svc, predJobId, 60_000);
    assert.equal(predFinal.status, 'FAILED', `chained prediction job should be FAILED, got ${predFinal.status}`);
    assert.ok(predFinal.error, 'failed prediction job must carry an error message');

    // The sync job is untouched by the prediction failure: still
    // COMPLETED, and its message never claimed predictions are done.
    const syncAfter = svc.getJob(job.id);
    assert.equal(syncAfter.status, 'COMPLETED', 'sync job must stay COMPLETED after the prediction job fails');
    assert.ok(
      !/predicted\b|up to date|up-to-date|successfully calculated/i.test(String(syncAfter.message || '')),
      `sync message must not claim predictions are up to date (got: ${JSON.stringify(syncAfter.message)})`
    );
    // Post-split the sync never calls the engine at all, and the
    // prediction job failed in its slate query, before any engine call.
    assert.equal(engineCalls.length, 0, 'no engine call should have happened in this run');
  } finally {
    svc.startPredictionJob = chainSpyOrig;
    db.getUpcomingFixturesForPrediction = origSlate;
    restoreSpy();
    restoreEngine();
    restoreDeps();
    restoreLanes();
    if (predJobId) {
      try { svc.cancelJob(predJobId); } catch {}
    }
    stopWorker(hydrationWorkerService);
  }
});

// ===========================================================================
// (e) Manual button path, standalone, with and without resetData.
// ===========================================================================
// Route-level note: POST /update-predictions (settingsRouter.ts:635-662)
// does exactly `syncJobService.startPredictionJob({ resetData:
// Boolean(req.body?.resetData) })` and returns 202 with the job. The
// HTTP layer itself (202/409, requireAdmin) is not exercised here —
// these tests assert on the job record and the options the service
// call produces, which is what the route hands through. The tests stub
// the engine so they assert on calls/options, not on real predictions.
//
// FAILS TODAY:
//   (e1) reset=true: the engine is called with alreadyClearedUpcoming:
//   true (the split's lane call passes false — DESIGN §6), so the
//   engine-options assertion fails.
//   (e2) reset=false: Step 2 wholesale-clears the upcoming slate
//   (clearPredictions('upcoming')) and the engine gets
//   alreadyClearedUpcoming: true — both assertions fail. DESIGN §6:
//   wholesale clear only when resetData=true AND the run is fresh.
test('(e1) manual Calculate with resetData=true clears all prediction data and starts a PREDICTIONS job', async () => {
  const app = await loadApp();
  const { syncJobService: svc, db, predictionsDb, ServerEngine, flashscoreScraperService } = app;
  const fixtures = splitFixtures('fs_split_e1', 6);
  const ids = fixtures.map((f: any) => f.id);
  db.saveUpcomingFixturesSync(fixtures, { skipPredictionRecovery: true });
  const origFetch = flashscoreScraperService.fetchFlashscoreFeed;
  flashscoreScraperService.fetchFlashscoreFeed = async () => null;
  // Seed real stored predictions first, so "clears" is observable.
  const seedOpts: any = {
    skipRemoteH2H: false,
    alreadyClearedUpcoming: false,
    collectFixtures: false,
    shouldCancel: () => false,
    precomputedMatches: thinHistory,
    precomputedVolatilityRecords: [],
    precomputedLeagueRules: [],
    precomputedCalibrationProfile: null,
  };
  await ServerEngine.recalculateUpcomingFromDbInChunks([...fixtures], 150, undefined, seedOpts);
  const seeded = predictionsDb.getPredictionsByIds(ids);
  // NOTE(P1 adaptation): getPredictionsByIds expands each stored row
  // to raw/clean + fs_ + mb_ map keys (3 entries per row here), so the
  // raw map size is 18, not 6 — count exact-id hits instead.
  assert.equal(ids.filter((id) => seeded.has(id)).length, 6, 'seed run must store 6 predictions before the reset test');

  const restoreDeps = stubPredictionJobDeps(app);
  const { calls: engineCalls, restore: restoreEngine } = stubEngine(app);
  const clearCalls: any[] = [];
  const origClear = predictionsDb.clearPredictions.bind(predictionsDb);
  predictionsDb.clearPredictions = async (...args: any[]) => {
    clearCalls.push(args);
    return origClear(...args);
  };
  const clearAllCalls: any[] = [];
  const origClearAll = db.clearAllPredictionData.bind(db);
  db.clearAllPredictionData = (...args: any[]) => {
    clearAllCalls.push(args);
    return origClearAll(...args);
  };
  let jobId = '';
  try {
    const job = svc.startPredictionJob({ resetData: true });
    jobId = job.id;
    // Idempotent attach: a second start while it runs returns the same job.
    const again = svc.startPredictionJob({ resetData: true });
    assert.equal(again.id, jobId, 'starting a second PREDICTIONS job while one runs must attach to the running job');
    const final = await waitForJob(svc, jobId, 60_000);
    assert.equal(final.status, 'COMPLETED', `manual reset job should COMPLETE, got ${final.status}: ${final.error || ''}`);
    assert.equal(final.jobType, 'PREDICTIONS');

    assert.ok(
      clearCalls.some((a: any[]) => a[0] === 'all'),
      `resetData=true must wholesale-clear ALL predictions (clearPredictions calls=${JSON.stringify(clearCalls)})`
    );
    assert.ok(clearAllCalls.length >= 1, 'resetData=true must clear all prediction data via db.clearAllPredictionData');
    const remaining = predictionsDb.getPredictionsByIds(ids);
    assert.equal(ids.filter((id) => remaining.has(id)).length, 0, 'no seeded prediction may survive a reset run');

    assert.ok(engineCalls.length >= 1, 'the reset run must still call the engine for the slate');
    assert.equal(
      engineCalls[0].options.alreadyClearedUpcoming,
      false,
      'post-split lane call uses per-chunk clearing (alreadyClearedUpcoming:false) even on a reset run — DESIGN §6'
    );
    const persisted = db.getSyncJobById(jobId);
    assert.equal(persisted?.options?.resetData, true, 'the persisted job record must carry resetData=true');
  } finally {
    if (jobId) {
      try { svc.cancelJob(jobId); } catch {}
    }
    predictionsDb.clearPredictions = origClear;
    db.clearAllPredictionData = origClearAll;
    restoreEngine();
    restoreDeps();
    flashscoreScraperService.fetchFlashscoreFeed = origFetch;
  }
});

test('(e2) manual Calculate with resetData=false keeps history, clears nothing wholesale, and uses per-chunk clearing', async () => {
  const app = await loadApp();
  const { syncJobService: svc, db, predictionsDb, ServerEngine, flashscoreScraperService } = app;
  const fixtures = splitFixtures('fs_split_e2', 6);
  const ids = fixtures.map((f: any) => f.id);
  db.saveUpcomingFixturesSync(fixtures, { skipPredictionRecovery: true });
  const origFetch = flashscoreScraperService.fetchFlashscoreFeed;
  flashscoreScraperService.fetchFlashscoreFeed = async () => null;
  const seedOpts: any = {
    skipRemoteH2H: false,
    alreadyClearedUpcoming: false,
    collectFixtures: false,
    shouldCancel: () => false,
    precomputedMatches: thinHistory,
    precomputedVolatilityRecords: [],
    precomputedLeagueRules: [],
    precomputedCalibrationProfile: null,
  };
  await ServerEngine.recalculateUpcomingFromDbInChunks([...fixtures], 150, undefined, seedOpts);
  const seeded = predictionsDb.getPredictionsByIds(ids);
  // NOTE(P1 adaptation): see (e1) — getPredictionsByIds returns 3 map
  // entries per stored row, so count exact-id hits, not raw map size.
  assert.equal(ids.filter((id) => seeded.has(id)).length, 6, 'seed run must store 6 predictions before the non-reset test');

  const restoreDeps = stubPredictionJobDeps(app);
  const { calls: engineCalls, restore: restoreEngine } = stubEngine(app);
  const clearCalls: any[] = [];
  const origClear = predictionsDb.clearPredictions.bind(predictionsDb);
  predictionsDb.clearPredictions = async (...args: any[]) => {
    clearCalls.push(args);
    return origClear(...args);
  };
  const clearAllCalls: any[] = [];
  const origClearAll = db.clearAllPredictionData.bind(db);
  db.clearAllPredictionData = (...args: any[]) => {
    clearAllCalls.push(args);
    return origClearAll(...args);
  };
  let jobId = '';
  try {
    const job = svc.startPredictionJob({ resetData: false });
    jobId = job.id;
    const final = await waitForJob(svc, jobId, 60_000);
    assert.equal(final.status, 'COMPLETED', `manual non-reset job should COMPLETE, got ${final.status}: ${final.error || ''}`);

    assert.equal(clearCalls.length, 0, `resetData=false must not wholesale-clear anything (clearPredictions calls=${JSON.stringify(clearCalls)}) — DESIGN §6: wholesale clear only for resetData=true fresh runs`);
    assert.equal(clearAllCalls.length, 0, 'resetData=false must not call db.clearAllPredictionData');
    const remaining = predictionsDb.getPredictionsByIds(ids);
    assert.equal(ids.filter((id) => remaining.has(id)).length, 6, 'seeded predictions must survive a non-reset run (per-chunk clearing only rewrites the slate)');

    assert.ok(engineCalls.length >= 1, 'the non-reset run must call the engine for the slate');
    assert.equal(
      engineCalls[0].options.alreadyClearedUpcoming,
      false,
      'non-reset run uses per-chunk clearing (alreadyClearedUpcoming:false)'
    );
    const persisted = db.getSyncJobById(jobId);
    assert.equal(persisted?.options?.resetData, false, 'the persisted job record must carry resetData=false');
  } finally {
    if (jobId) {
      try { svc.cancelJob(jobId); } catch {}
    }
    predictionsDb.clearPredictions = origClear;
    db.clearAllPredictionData = origClearAll;
    restoreEngine();
    restoreDeps();
    flashscoreScraperService.fetchFlashscoreFeed = origFetch;
  }
});

// ===========================================================================
// (f) Chained run predicts the same (ungated) slate as old Stage 4.
// ===========================================================================
// FAILS TODAY: startPredictionJob drops the unknown chain flags (it
// builds opts from resetData only) and the Melbet snapshot gate in
// Step 1 excludes the not-on-Melbet fixtures — the chained run would
// predict fewer fixtures than old Stage 4, the biggest correctness
// trap in the split (DESIGN §4).
//
// P1 chose the single option spelling `chainFromSync: true` (the
// draft accepted either `chainFromSync` or `ungated`; narrowed here).
// The manual control run proves the gate itself is live in this
// fixture set (same snapshot, no chain flags).
test('(f) chained prediction run includes fixtures NOT on Melbet; the manual run still gates them out', async () => {
  const app = await loadApp();
  const { syncJobService: svc, db, MELBET_AVAILABILITY_SETTING_KEY } = app;
  const onIds = [0, 1, 2].map((i) => `fs_split_f_on_${i}`);
  const offIds = [0, 1, 2].map((i) => `fs_split_f_off_${i}`);
  const fixtures = [
    ...onIds.map((id, i) => splitFixture(id, TEAM_POOL[i], TEAM_POOL[i + 3], 2)),
    ...offIds.map((id, i) => splitFixture(id, TEAM_POOL[i + 1], TEAM_POOL[(i + 4) % TEAM_POOL.length], 3)),
  ];
  db.saveUpcomingFixturesSync(fixtures, { skipPredictionRecovery: true });
  // Fresh snapshot that says exactly the three off-Melbet fixtures are
  // not on Melbet (by fixture id — see isFixtureGatedOutBySnapshot).
  const snapshot: any = {
    checkedAt: new Date().toISOString(),
    melbetHealthy: true,
    fallbackUsed: false,
    flashscoreUpcomingCount: 6,
    melbetAvailableCount: 3,
    melbetNotAvailableCount: 3,
    availableIds: onIds,
    notAvailableIds: offIds,
    notAvailableKeys: [],
    missReasons: {},
  };
  db.setAppSettingJson(MELBET_AVAILABILITY_SETTING_KEY, snapshot);

  const restoreDeps = stubPredictionJobDeps(app);
  const { calls: engineCalls, restore: restoreEngine } = stubEngine(app);
  const seenIds = () => new Set<string>(engineCalls.flatMap((c: any) => c.ids));
  let chainedId = '';
  let manualId = '';
  try {
    // Chained run: the single P1 option spelling (see header note).
    const chained = svc.startPredictionJob({ resetData: false, chainFromSync: true });
    chainedId = chained.id;
    const chainedFinal = await waitForJob(svc, chainedId, 60_000);
    assert.equal(chainedFinal.status, 'COMPLETED', `chained prediction job should COMPLETE, got ${chainedFinal.status}: ${chainedFinal.error || ''}`);
    const chainedSeen = seenIds();
    for (const id of offIds) {
      assert.ok(
        chainedSeen.has(id),
        `chained (ungated) run must predict not-on-Melbet fixture ${id} — old Stage 4 had no Melbet gate`
      );
    }
    for (const id of onIds) {
      assert.ok(chainedSeen.has(id), `chained run must predict on-Melbet fixture ${id}`);
    }
    assert.ok(
      !/not on Melbet excluded/i.test(String(chainedFinal.message || '')),
      `chained completion message must not report Melbet exclusions (got: ${JSON.stringify(chainedFinal.message)})`
    );

    // Manual control: same snapshot, no chain flags — the gate applies.
    engineCalls.length = 0;
    const manual = svc.startPredictionJob({ resetData: false });
    manualId = manual.id;
    const manualFinal = await waitForJob(svc, manualId, 60_000);
    assert.equal(manualFinal.status, 'COMPLETED', `manual prediction job should COMPLETE, got ${manualFinal.status}`);
    const manualSeen = seenIds();
    for (const id of offIds) {
      assert.ok(!manualSeen.has(id), `manual run must still gate out not-on-Melbet fixture ${id} (control proves the gate is live)`);
    }
    for (const id of onIds) {
      assert.ok(manualSeen.has(id), `manual run must predict on-Melbet fixture ${id}`);
    }
  } finally {
    if (chainedId) {
      try { svc.cancelJob(chainedId); } catch {}
    }
    if (manualId) {
      try { svc.cancelJob(manualId); } catch {}
    }
    restoreEngine();
    restoreDeps();
    // Leave a stale snapshot behind so later runs are ungated.
    db.setAppSettingJson(MELBET_AVAILABILITY_SETTING_KEY, {
      ...snapshot,
      checkedAt: new Date(Date.now() - 3 * 24 * 3600_000).toISOString(),
    });
  }
});

// ===========================================================================
// (g) P3 decision — incremental chaining: the chained run predicts
//     ONLY the incremental plan's fixture ids; unchanged fixtures are
//     untouched (byte-identical). Re-predicting the whole slate would
//     defeat the incremental sync's purpose.
// ===========================================================================
// FAILS TODAY (pre-P3): no chain call exists at all, so chainCalls
// stays empty; and without the predictFixtureIds threading the
// chained job would predict the whole unstarted slate.
test('(g) incremental chaining predicts ONLY the incremental plan fixture ids; unchanged fixtures untouched', async () => {
  const app = await loadApp();
  const { syncJobService: svc, db, sqliteClient, melbetOddsService, hydrationWorkerService } = app;
  const planner: any = await import('./incrementalSyncPlanner.js');
  const now = Date.now();
  // Baseline: a full sync 26h ago, so the next run is incremental
  // (same seeding shape as syncIncrementalU6.test.ts seedJobDb).
  planner.recordSyncSuccess('full', now - 26 * 3600_000);
  // e1: prediction + fresh odds (the unchanged control).
  // e2: prediction but NO odds (odds-changed -> predict).
  // n1: exists only in the discovery feed (new -> predict).
  const e1 = splitFixture('fs_split_g_e1', 'Alpha FC', 'Gamma Town', 2);
  const e2 = splitFixture('fs_split_g_e2', 'Beta United', 'Delta City', 3);
  const n1 = splitFixture('fs_split_g_n1', 'Epsilon FC', 'Zeta Rovers', 4);
  (e1 as any).prediction = { outcome: 'HOME', confidence: 0.6 };
  (e2 as any).prediction = { outcome: 'DRAW', confidence: 0.5 };
  db.saveUpcomingFixturesSync([e1, e2], { skipPredictionRecovery: true });
  db.saveMatchOddsCache('fs_split_g_e1', { provider: 'MELBET', homeOdds: 1.8, drawOdds: 3.6, awayOdds: 4.2 } as any);
  // Backdate the stored rows so the pre-sync snapshot does not see
  // them as "touched since baseline" (a real previous sync wrote its
  // fixtures before the baseline was recorded at its completion).
  sqliteClient.sqliteDb
    .prepare('UPDATE upcoming_fixtures SET updated_at = ? WHERE id IN (?, ?)')
    .run(new Date(now - 30 * 3600_000).toISOString(), 'fs_split_g_e1', 'fs_split_g_e2');
  const e1Before = sqliteClient.sqliteDb
    .prepare('SELECT prediction_json, market_odds_json, measurements_json, h2h_matches_json FROM upcoming_fixtures WHERE id = ?')
    .get('fs_split_g_e1');
  const discovered = [e1, e2, n1];
  const restoreLanes = stubFullSyncLanes(app, discovered);
  const restoreDeps = stubPredictionJobDeps(app);
  const { calls: engineCalls, restore: restoreEngine } = stubEngine(app);
  const { calls: chainCalls, restore: restoreSpy } = spyStartPredictionJob(svc);
  const origHarvest = melbetOddsService.harvestVzipOddsForFixtures;
  melbetOddsService.harvestVzipOddsForFixtures = async () => ({
    champsFetched: 0, champsFailed: 0, champsTruncated: 0,
    fixturesMatched: 0, fixturesMissed: 0, requests: 0,
  });
  let chainedJobId = '';
  try {
    const job = svc.startIncrementalJob();
    assert.equal(job.syncMode, 'incremental', 'the run must stay incremental (not downgraded to a full pass)');
    const final = await waitForJob(svc, job.id, 60_000);
    assert.equal(final.status, 'COMPLETED', `incremental sync should COMPLETE, got ${final.status}: ${final.error || ''}`);
    assert.deepEqual(
      [...(final.stats?.incrementalPlan?.unchangedFixtureIds || [])].sort(),
      ['fs_split_g_e1'],
      'the plan must treat e1 as the only unchanged fixture'
    );

    await waitFor(() => chainCalls.length >= 1, 10_000, 'chained startPredictionJob call');
    assert.equal(chainCalls.length, 1, `exactly one chained prediction job should start, got ${chainCalls.length}`);
    assert.deepEqual(
      [...(chainCalls[0].predictFixtureIds || [])].sort(),
      ['fs_split_g_e2', 'fs_split_g_n1'],
      `the chain must carry exactly the plan predict ids (new + odds-changed), got ${JSON.stringify(chainCalls[0].predictFixtureIds)}`
    );

    for (const j of (svc as any).jobs.values()) {
      if (j.jobType === 'PREDICTIONS') chainedJobId = j.id;
    }
    assert.ok(chainedJobId, 'a PREDICTIONS job record must exist after the incremental sync completes');
    const predFinal = await waitForJob(svc, chainedJobId, 60_000);
    assert.equal(predFinal.status, 'COMPLETED', `chained prediction job should COMPLETE, got ${predFinal.status}: ${predFinal.error || ''}`);
    const predictedIds = new Set<string>(engineCalls.flatMap((c: any) => c.ids));
    assert.deepEqual(
      [...predictedIds].sort(),
      ['fs_split_g_e2', 'fs_split_g_n1'],
      'the chained job must predict ONLY the plan ids — the whole unstarted slate (incl. e1 and other tests’ fixtures) must not be re-predicted'
    );
    const e1After = sqliteClient.sqliteDb
      .prepare('SELECT prediction_json, market_odds_json, measurements_json, h2h_matches_json FROM upcoming_fixtures WHERE id = ?')
      .get('fs_split_g_e1');
    assert.deepEqual(e1After, e1Before, 'the unchanged fixture e1 must be byte-identical after the chained run');
  } finally {
    if (chainedJobId) {
      try { svc.cancelJob(chainedJobId); } catch {}
    }
    melbetOddsService.harvestVzipOddsForFixtures = origHarvest;
    restoreSpy();
    restoreEngine();
    restoreDeps();
    restoreLanes();
    stopWorker(hydrationWorkerService);
  }
});

// ===========================================================================
// (h) P3: a data-only sync (autoCalculatePredictions=false) completes
//     WITHOUT chaining a prediction job.
// ===========================================================================
// FAILS TODAY (pre-P3): no chain call exists at all, so this passes
// vacuously before P3 — it pins the gate once chaining exists (a
// naive chain call that ignores the flag would start a job here).
test('(h) autoCalculatePredictions=false completes the sync WITHOUT chaining a prediction job', async () => {
  const app = await loadApp();
  const { syncJobService: svc, hydrationWorkerService } = app;
  const fixtures = splitFixtures('fs_split_h', 3);
  const restoreLanes = stubFullSyncLanes(app, fixtures);
  const restoreDeps = stubPredictionJobDeps(app);
  const { calls: engineCalls, restore: restoreEngine } = stubEngine(app);
  const { calls: chainCalls, restore: restoreSpy } = spyStartPredictionJob(svc);
  try {
    const job = svc.startJob({ autoCalculatePredictions: false });
    const final = await waitForJob(svc, job.id, 60_000);
    assert.equal(final.status, 'COMPLETED', `sync job should COMPLETE, got ${final.status}: ${final.error || ''}`);
    // The chain call (if any) happens synchronously in the completion
    // path, so by the time the job reads COMPLETED it has already
    // happened — but wait a beat to be certain no late chain appears.
    await sleep(500);
    assert.equal(chainCalls.length, 0, `a data-only sync must not chain a prediction job (calls=${JSON.stringify(chainCalls)})`);
    assert.equal(engineCalls.length, 0, 'no predictions may be calculated in a data-only sync');
    assert.ok(
      !/calculating predictions as a separate job/i.test(String(final.message || '')),
      `the completion message must not claim predictions are calculating when none were chained (got: ${JSON.stringify(final.message)})`
    );
  } finally {
    restoreSpy();
    restoreEngine();
    restoreDeps();
    restoreLanes();
    stopWorker(hydrationWorkerService);
  }
});

// ===========================================================================
// (i) P3: a throwing chain call must not fail the sync — chaining
//     never fails the sync (DESIGN §4).
// ===========================================================================
// FAILS TODAY (pre-P3): no chain call exists, so the stub is never
// invoked and the `threw` assertion fails.
test('(i) a throwing chain call does not fail the sync', async () => {
  const app = await loadApp();
  const { syncJobService: svc, hydrationWorkerService } = app;
  const fixtures = splitFixtures('fs_split_i', 3);
  const restoreLanes = stubFullSyncLanes(app, fixtures);
  const restoreDeps = stubPredictionJobDeps(app);
  const origStart = svc.startPredictionJob;
  let threw = false;
  svc.startPredictionJob = () => {
    threw = true;
    throw new Error('split-test-i: chain start failed');
  };
  // The jobs map retains terminal jobs from earlier tests, so compare
  // the PREDICTIONS id set before/after instead of an absolute count.
  const predIdsBefore = new Set(
    [...(svc as any).jobs.values()]
      .filter((j: any) => j.jobType === 'PREDICTIONS')
      .map((j: any) => j.id)
  );
  try {
    const job = svc.startJob({});
    const final = await waitForJob(svc, job.id, 60_000);
    assert.ok(threw, 'the chain call must have been attempted');
    assert.equal(final.status, 'COMPLETED', `sync must stay COMPLETED when chaining throws, got ${final.status}: ${final.error || ''}`);
    const newPredIds = [...(svc as any).jobs.values()]
      .filter((j: any) => j.jobType === 'PREDICTIONS')
      .map((j: any) => j.id)
      .filter((id: string) => !predIdsBefore.has(id));
    assert.deepEqual(newPredIds, [], 'no new PREDICTIONS job may exist when chaining throws');
  } finally {
    svc.startPredictionJob = origStart;
    restoreDeps();
    restoreLanes();
    stopWorker(hydrationWorkerService);
  }
});
