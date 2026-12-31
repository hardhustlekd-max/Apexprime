import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ODDS CAP 347 — reproduction (2026-12-31), and ODDS GATE REMOVAL
// (2026-12-31, same day).
// User report (live): Melbet odds scraping caps at ~347 odds, and a Full
// Sync predicts only ~347 of 1,116 upcoming matches, while standalone
// "Calculate Predictions" predicts all 1,116. The two 347s match because
// both Full Sync steps budget time as N x a small per-fixture allowance
// (400 ms/fixture for the odds lane, 600 ms/fixture for Stage 4) while the
// real per-fixture cost is ~1.2-2.3 s:
//   - odds lane: 1,002 x 400 ms = ~400 s wall clock, at effective
//     concurrency 2 in low-memory mode and ~2.3 s per per-fixture
//     GetGameZip fallback (the Melbet top-listing fast-ingest covers only
//     today's games — verified live 2026-12-31: the Get1x2_VZip top
//     listing returned ~50 games, all kicking off 11:00-17:00 UTC that
//     day, none on Jan 1-4; GetChampZip carries no odds at all) ->
//     2 x 400 / 2.3 ~= 348 fixtures.
//   - Stage 4: max(300 s, 1,002 x 600 ms) = ~601 s, while every fixture
//     without a populated cached H2H measurement costs one SEQUENTIAL
//     inline remote Flashscore fetch (serverEngine.ts, skipRemoteH2H:
//     false) — and empty/never-met H2H is never persisted, so the same
//     pairs are re-fetched every run -> 601 / ~1.7 ~= 353 fixtures.
// Both truncate at ~1/3 of the set. The standalone job uses the same
// engine/prefetch code but with ~89-min (predictions) / 10-min (odds)
// budgets and no parallel Stage 3 load, so it completes.
//
// FIRST FIX (syncJobService.ts, commit 7d3c9b0): both Full Sync budgets
// also took the remaining 90-min job watchdog (minus a reserve for the
// later stages) when that was larger, and the per-fixture allowances were
// calibrated to the measured costs (odds lane 400 ms -> 2,000 ms/fixture;
// Stage 4 reserve 105 s flat -> N x 2 s).
//
// WHY IT WAS STILL ~346: the odds-lane budget was still
// min(N x 2,000 ms, remaining watchdog - Stage 4 reserve), and the
// reserve was max(105 s, N x 2,000 ms) = ~2,004 s for N = 1,002. Once
// the earlier stages had eaten ~50 min of the 90-min watchdog, the
// remaining-watchdog term bound: 5,400 - 3,000 - 2,004 = 396 s ->
// 2 x 396 / 2.3 ~= 344 fixtures. Elapsed ~50 min at the odds lane is
// reachable (Stage 1 up to 4 min + discovery up to 15.2 min + alignment
// 2 min + backfill up to 25 min, and job.startTime is set at job
// creation). The first fix only moved the binding constraint from the
// N x 400 ms term to the remaining-watchdog term. (Separately, the live
// 346 reading at 14:18 EAT came ~6 min after the 7d3c9b0 push at 14:12
// EAT, before a Railway deploy + Full Sync could possibly have run the
// new code — so that reading was the old code. But the formula could
// produce the same number, which is why the gate was removed instead
// of re-tuned.)
//
// GATE REMOVAL (syncJobService.ts): the Full Sync odds lane and the
// second odds pass no longer have any budget of their own — no lane
// timeout, no scope deadline. The prefetch runs until every
// Melbet-available fixture has been attempted and stops only on job
// termination (the 90-min watchdog abort, user cancel, scraping/SQLite
// off) or its own rate-limit breaker / origin cooling. The 90-min
// watchdog and the memory governor stay the safety net. The two
// behavioural tests below run the Full Sync regimes with NO deadline
// and assert the full set completes; the arithmetic test pins Stage 4
// (which keeps its budget — it is not the odds gate).
//
// These tests run the REAL recalculateUpcomingFromDbInChunks and the REAL
// prefetchOddsForUpcomingFixtures against a fresh temp DB (real schema via
// initSqliteSchema), with stubbed network that reproduces the production
// per-fixture costs (slow empty H2H fetch; today-only top listing + slow
// per-fixture GetGameZip). At small N the binding term of each production
// budget formula is used (the 300 s floor is irrelevant at production
// N ~= 1,000, where N x 600 ms = ~601 s > 300 s), so the test exercises
// the same truncation at small scale.
//
// These tests run the REAL recalculateUpcomingFromDbInChunks and the REAL
// prefetchOddsForUpcomingFixtures against a fresh temp DB (real schema via
// initSqliteSchema), with stubbed network that reproduces the production
// per-fixture costs (slow empty H2H fetch; today-only top listing + slow
// per-fixture GetGameZip). At small N the binding term of each production
// budget formula is used (the 300 s floor is irrelevant at production
// N ~= 1,000, where N x 600 ms = ~601 s > 300 s), so the test exercises
// the same truncation at small scale.
//
// DB_DIR and LOW_MEMORY_MODE must be set BEFORE any app module is
// imported (imports below are dynamic, and node:test runs this file in
// its own process). LOW_MEMORY_MODE=1 reproduces Railway Free: the odds
// prefetch JSON concurrency cap is 2 and the engine chunk size is 20.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-odds-cap-347-'));
process.env.DB_DIR = tmpDir;
process.env.LOW_MEMORY_MODE = '1';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
  const { flashscoreScraperService }: any = await import('./flashscoreScraperService.js');
  const { melbetOddsService }: any = await import('./melbetOddsService.js');
  const { enableScrapingManually }: any = await import('../core/scrapingGate.js');
  const {
    computeFullSyncStage4TimeoutMs,
  }: any = await import('./syncJobService.js');
  enableScrapingManually();
  loaded = { sqliteClient, db, predictionsDb, ServerEngine, flashscoreScraperService, melbetOddsService, computeFullSyncStage4TimeoutMs };
  return loaded;
}

// Same thin history the 70%-gate test uses: enough for the engine to run,
// thin enough that every fixture is a thin-data prediction.
const thinHistory: any[] = [
  { id: 'thin_1', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-01', homeTeam: 'Alpha FC', awayTeam: 'Gamma Town', fthg: 4, ftag: 0, ftr: 'H' },
  { id: 'thin_2', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-08', homeTeam: 'Beta United', awayTeam: 'Alpha FC', fthg: 0, ftag: 4, ftr: 'A' },
  { id: 'thin_3', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-15', homeTeam: 'Alpha FC', awayTeam: 'Delta City', fthg: 5, ftag: 1, ftr: 'H' },
  { id: 'thin_4', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-02', homeTeam: 'Beta United', awayTeam: 'Gamma Town', fthg: 0, ftag: 3, ftr: 'A' },
  { id: 'thin_5', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-09', homeTeam: 'Delta City', awayTeam: 'Beta United', fthg: 4, ftag: 1, ftr: 'H' },
  { id: 'thin_6', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-16', homeTeam: 'Beta United', awayTeam: 'Epsilon FC', fthg: 1, ftag: 4, ftr: 'A' },
];

const TEAMS = ['Alpha FC', 'Beta United', 'Gamma Town', 'Delta City', 'Epsilon FC', 'Zeta Rovers'];

function dateStr(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function makePredictionFixtures(prefix: string, n: number): any[] {
  const out: any[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      id: `${prefix}_${i + 1}`,
      providerId: `${prefix}_${i + 1}`,
      league: 'E0',
      leagueName: 'Premier League',
      homeTeam: TEAMS[i % TEAMS.length],
      awayTeam: TEAMS[(i + 1) % TEAMS.length],
      matchDate: dateStr(1 + (i % 5)),
      kickOffTime: `${15 + (i % 5)}:00`,
      status: 'SCHEDULED',
    });
  }
  return out;
}

/** Mirrors runStepWithTimeout (syncJobService.ts): a Promise race — on
 * timeout the underlying work is NOT cancelled and keeps saving chunks
 * in the background, exactly like the production step timeout. */
function withBudget<T>(
  promise: Promise<T>,
  budgetMs: number
): Promise<{ timedOut: boolean; result?: T; error?: unknown }> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timedOut: true }), budgetMs);
    promise.then(
      (result) => {
        clearTimeout(timer);
        resolve({ timedOut: false, result });
      },
      (error) => {
        clearTimeout(timer);
        resolve({ timedOut: false, error });
      }
    );
  });
}

test('cap-347: Full Sync Stage 4 budget truncates predictions, standalone budget completes them', async () => {
  const { ServerEngine, predictionsDb, flashscoreScraperService, computeFullSyncStage4TimeoutMs } = await loadApp();
  const N = 30;
  // Production per-fixture cost in Stage 4: one sequential inline remote
  // H2H fetch per fixture without a populated cached measurement (~1.7 s
  // live on Railway Free). The stub reproduces it at 1.2 s and returns an
  // empty (never-met) measurement — which the engine, like production,
  // never persists, so every fixture pays the fetch every run.
  const H2H_FETCH_MS = 1200;
  const emptyH2H = {
    parserVersion: 4,
    matchesCount: 0,
    homeWins: 0,
    draws: 0,
    awayWins: 0,
    homeGoalsAvg: 0,
    awayGoalsAvg: 0,
    h2hMultiplierHome: 1,
    h2hMultiplierAway: 1,
    recentH2H: [],
    homeClub: '',
    awayClub: '',
    homeRecentMatches: [],
    awayRecentMatches: [],
  };
  const origGetH2H = flashscoreScraperService.getMatchHeadToHead.bind(flashscoreScraperService);
  flashscoreScraperService.getMatchHeadToHead = async () => {
    await sleep(H2H_FETCH_MS);
    return { ...emptyH2H };
  };
  try {
    const countStored = (ids: string[]) => {
      const stored = predictionsDb.getPredictionsByIds(ids);
      let n = 0;
      for (const id of ids) if (stored.get(id)?.prediction) n++;
      return n;
    };

    // --- Full Sync Stage 4 regime ---
    // syncJobService.ts Stage 4 budget, via the REAL helper
    // (computeFullSyncStage4TimeoutMs): the largest of the floor, the
    // old N x 600 term, and the remaining 90-min watchdog minus a
    // completion reserve. Before the fix this was just
    // Math.max(300_000, N * 600) — at production N ~= 1,002 the N * 600
    // term bound (~601 s) and the run stored only ~1/3 of the set; with
    // the fixed budget the same run must complete. (The reproduction
    // run against the old formula stored 10/30 at the timeout.)
    const fullSyncFixtures = makePredictionFixtures('fs_cap347_pred', N);
    const fullSyncIds = fullSyncFixtures.map((f: any) => f.id);
    let cancelled = false;
    const fullSyncRun = ServerEngine.recalculateUpcomingFromDbInChunks(
      fullSyncFixtures,
      10, // small chunk size so chunk saves are observable at small N
      undefined,
      {
        skipRemoteH2H: false, // as Stage 4 calls it
        alreadyClearedUpcoming: false,
        collectFixtures: false,
        shouldCancel: () => cancelled,
        precomputedMatches: thinHistory,
        precomputedVolatilityRecords: [],
        precomputedLeagueRules: [],
        precomputedCalibrationProfile: null,
      }
    );
    const fullSyncBudgetMs = computeFullSyncStage4TimeoutMs(N, Date.now());
    const fullSyncRace = await withBudget(fullSyncRun, fullSyncBudgetMs);
    assert.equal(fullSyncRace.timedOut, false, 'Full Sync Stage 4 step must finish inside its fixed budget');
    assert.equal(fullSyncRace.error, undefined);
    const fullSyncStoredAtTimeout = countStored(fullSyncIds);

    // --- Standalone Calculate Predictions regime ---
    // predictionJobs.ts: prediction step timeout is
    // PREDICTION_JOB_MAX_DURATION_MS - 60_000 (~89 min). The test stands
    // in a generous budget that certainly covers N x 1.2 s, proving the
    // same code completes when the budget is not the binding constraint.
    const standaloneFixtures = makePredictionFixtures('fs_cap347_pred_b', N);
    const standaloneIds = standaloneFixtures.map((f: any) => f.id);
    const standaloneRun = ServerEngine.recalculateUpcomingFromDbInChunks(
      standaloneFixtures,
      10,
      undefined,
      {
        skipRemoteH2H: false, // standalone uses the same flag
        alreadyClearedUpcoming: true,
        collectFixtures: false,
        precomputedMatches: thinHistory,
        precomputedVolatilityRecords: [],
        precomputedLeagueRules: [],
        precomputedCalibrationProfile: null,
      }
    );
    const standaloneRace = await withBudget(standaloneRun, 180_000);
    assert.equal(standaloneRace.timedOut, false, 'standalone run must finish inside its generous budget');
    assert.equal(standaloneRace.error, undefined);
    const standaloneStored = countStored(standaloneIds);

    // The requirement: Full Sync must predict the same set as standalone.
    assert.equal(standaloneStored, N, 'standalone predicts all fixtures');
    assert.equal(
      fullSyncStoredAtTimeout,
      N,
      `Full Sync Stage 4 must predict all ${N} fixtures like standalone, but only ${fullSyncStoredAtTimeout} were stored under its budget`
    );
  } finally {
    flashscoreScraperService.getMatchHeadToHead = origGetH2H;
  }
});

test('cap-347: Full Sync odds lane fetches odds for ALL fixtures (no gate), like standalone', async () => {
  const { db, melbetOddsService } = await loadApp();
  const N = 24;
  // Production per-fixture cost of the GetGameZip fallback: ~2.3 s live
  // (large countevents=2500 JSON, parsed on a loaded 1 vCPU). The stub
  // reproduces it at 2.3 s and returns real Melbet odds.
  const GAME_ZIP_MS = 2300;
  const stubOdds = {
    provider: 'MELBET',
    fetchedAt: new Date().toISOString(),
    homeOdds: 1.9,
    drawOdds: 3.5,
    awayOdds: 4.2,
    marketOddsByKey: { HOME_WIN: 1.9, DRAW: 3.5, AWAY_WIN: 4.2 },
  };
  const makeOddsFixtures = (prefix: string) => {
    const out: any[] = [];
    for (let i = 0; i < N; i++) {
      const gameId = 9000001 + i;
      out.push({
        id: `mb_${gameId}`,
        providerId: 'MELBET',
        league: 'E0',
        leagueName: 'Premier League',
        // UNIQUE team pair per fixture: the fast-ingest team-key lookup
        // (home::away, no date) would otherwise match a top-listing game
        // to every later fixture between the same teams, overstating
        // fast-ingest coverage. (That date-blind team-key match is a
        // separate correctness wart, not the cap under test.)
        homeTeam: `Home ${prefix} ${i + 1}`,
        awayTeam: `Away ${prefix} ${i + 1}`,
        matchDate: dateStr(1 + (i % 4)),
        kickOffTime: `${15 + (i % 5)}:00`,
        timestamp: Math.floor(Date.parse(`${dateStr(1 + (i % 4))}T${15 + (i % 5)}:00:00Z`) / 1000),
        status: 'SCHEDULED',
      });
    }
    return out;
  };
  // The Melbet top listing covers only today's games (verified live
  // 2026-12-31: ~50 games, all kicking off 11:00-17:00 UTC that day).
  // Only the first 3 fixtures are in it; the other 21 must go through
  // the slow per-fixture GetGameZip fallback.
  const topListingGames = (fixtures: any[]) =>
    fixtures.slice(0, 3).map((f: any) => ({
      I: Number(f.id.replace('mb_', '')),
      O1: f.homeTeam,
      O2: f.awayTeam,
      S: Math.floor(Date.now() / 1000) + 7200,
      E: [
        { T: 1, C: 1.9, CV: '1.9', G: 1 },
        { T: 3, C: 3.5, CV: '3.5', G: 1 },
        { T: 2, C: 4.2, CV: '4.2', G: 1 },
      ],
    }));

  const origTopListing = (melbetOddsService as any).getTopListingGames.bind(melbetOddsService);
  const origFetchMatchOdds = melbetOddsService.fetchMatchOdds.bind(melbetOddsService);
  (melbetOddsService as any).getTopListingGames = async () => topListingGames(currentFixtures);
  melbetOddsService.fetchMatchOdds = async () => {
    await sleep(GAME_ZIP_MS);
    return { ...stubOdds, fetchedAt: new Date().toISOString() };
  };
  let currentFixtures: any[] = [];
  try {
    const countOdds = (ids: string[]) => db.getMelbetOddsFixtureIds(ids).size;

    // --- Full Sync odds lane regime (NO gate any more) ---
    // syncJobService.ts Stage 3 odds lane: no lane timeout, no scope
    // deadline — the prefetch runs until every candidate is attempted
    // and stops only on job termination or its own rate-limit breaker.
    // Before the gate removal this regime used the REAL budget helper
    // (computeFullSyncOddsLaneTimeoutMs): at production N ~= 1,002 the
    // old N x 400 ms formula stored 13/24 here, and the 7d3c9b0 formula
    // still stored only ~344/1,002 when the lane started ~50 min into
    // the job (remaining watchdog - Stage 4 reserve = 396 s). The
    // requirement: odds coverage must match availability, whatever
    // time has elapsed since the job started.
    currentFixtures = makeOddsFixtures('mb_cap347');
    const fullSyncIds = currentFixtures.map((f: any) => f.id);
    const fullSyncFetched = await melbetOddsService.prefetchOddsForUpcomingFixtures(
      currentFixtures,
      0,
      3,
      undefined,
      {
        skipPredictionSync: true,
        shouldStop: () => false,
      }
    );
    const fullSyncOddsStored = countOdds(fullSyncIds);

    // --- Full Sync odds lane, late-start variant ---
    // The job "started" 50 min ago. Before the gate removal this is
    // exactly when the remaining-watchdog term bound the lane to ~396 s
    // (~344/1,002 odds). With no gate there is no budget to compute, so
    // a late start changes nothing: the lane still completes.
    currentFixtures = makeOddsFixtures('mb_cap347_late');
    currentFixtures.forEach((f: any, i: number) => {
      f.id = `mb_${9200001 + i}`;
    });
    const lateIds = currentFixtures.map((f: any) => f.id);
    const lateFetched = await melbetOddsService.prefetchOddsForUpcomingFixtures(
      currentFixtures,
      0,
      3,
      undefined,
      {
        skipPredictionSync: true,
        shouldStop: () => false,
      }
    );
    const lateOddsStored = countOdds(lateIds);

    // --- Standalone Calculate Predictions regime ---
    // predictionJobs.ts odds hydration: 10-min timeout, no scope
    // deadline, same prefetch. Stand in a generous budget that covers
    // N x 2.3 s at concurrency 2.
    currentFixtures = makeOddsFixtures('mb_cap347_b');
    // Fresh game ids so no odds are cached from the first run.
    currentFixtures.forEach((f: any, i: number) => {
      f.id = `mb_${9100001 + i}`;
    });
    const standaloneIds = currentFixtures.map((f: any) => f.id);
    const standaloneFetched = await melbetOddsService.prefetchOddsForUpcomingFixtures(
      currentFixtures,
      0,
      6,
      undefined,
      { skipPredictionSync: true }
    );
    const standaloneOddsStored = countOdds(standaloneIds);

    // The requirement: odds coverage must match availability.
    assert.equal(standaloneFetched, N, 'standalone fetches odds for all fixtures');
    assert.equal(standaloneOddsStored, N, 'standalone stores odds for all fixtures');
    assert.equal(
      fullSyncOddsStored,
      N,
      `Full Sync odds lane must fetch odds for all ${N} Melbet-available fixtures like standalone, but only ${fullSyncOddsStored} were stored`
    );
    assert.equal(
      lateFetched,
      N,
      `Full Sync odds lane starting 50 min into the job must still fetch odds for all ${N} fixtures (no gate), but only ${lateFetched} were fetched`
    );
    assert.equal(
      lateOddsStored,
      N,
      `Full Sync odds lane starting 50 min into the job must still store odds for all ${N} fixtures (no gate), but only ${lateOddsStored} were stored`
    );
  } finally {
    (melbetOddsService as any).getTopListingGames = origTopListing;
    melbetOddsService.fetchMatchOdds = origFetchMatchOdds;
  }
});

test('cap-347: Stage 4 budget covers a production-scale set at measured per-fixture costs', async () => {
  const { computeFullSyncStage4TimeoutMs } = await loadApp();
  // Live scale on 2026-12-31: 1,002 Melbet-available of 1,116 upcoming.
  const N = 1002;
  const jobStartMs = Date.now();

  // Stage 4: every fixture without cached H2H costs one sequential
  // inline remote fetch, ~1.7 s live. The budget must cover N x 1.7 s.
  const stage4Fresh = computeFullSyncStage4TimeoutMs(N, jobStartMs, jobStartMs);
  assert.ok(
    stage4Fresh >= N * 1700,
    `Stage 4 budget ${stage4Fresh} ms must cover ${N} fixtures at ~1.7 s each`
  );

  // A sync whose Stage 2 took 15 min (typical) must still leave Stage 4
  // enough room inside the 90-min watchdog.
  const lateNowMs = jobStartMs + 15 * 60_000;
  const stage4Late = computeFullSyncStage4TimeoutMs(N, jobStartMs, lateNowMs);
  assert.ok(stage4Late >= N * 1700, `late Stage 4 budget ${stage4Late} ms must still cover ${N} x 1.7 s`);

  // Regression guard: the old formula fails this same assertion
  // (601 s < 1,703 s).
  assert.ok(Math.max(300_000, N * 600) < N * 1700, 'sanity: old Stage 4 formula is the truncating one');

  // The odds lane has NO budget any more (gate removed 2026-12-31), so
  // there is no odds-lane helper to pin here — the behavioural test
  // above proves the lane completes all fixtures with no deadline, at
  // any job age. (The old odds-lane formula, N x 400 ms, covered only
  // 2 x 400 / 2.3 ~= 348 of 1,002; the 7d3c9b0 formula still covered
  // only ~344 when the lane started ~50 min into the job.)
});

test('cap-347-still: no odds-lane budget exists any more (gate removed)', async () => {
  // Regression guard for the gate removal: the odds-lane budget helper
  // and the Stage 4 reserve it depended on must not exist — if either
  // is reintroduced, the lane can truncate again. (The 7d3c9b0 formula
  // still capped odds at ~344/1,002 when the lane started ~50 min into
  // the job: 5,400 - 3,000 elapsed - 2,004 reserve = 396 s ->
  // 2 x 396 / 2.3 ~= 344 fixtures — proven by the reproduction test
  // that failed before the removal, commit b9d0646.) The behavioural
  // test above proves the lane completes all fixtures with no deadline
  // at any job age.
  const syncJobService: any = await import('./syncJobService.js');
  assert.equal(
    syncJobService.computeFullSyncOddsLaneTimeoutMs,
    undefined,
    'computeFullSyncOddsLaneTimeoutMs must not exist — the odds lane has no budget'
  );
  assert.equal(
    syncJobService.fullSyncStage4ReserveMs,
    undefined,
    'fullSyncStage4ReserveMs must not exist — it only fed the odds-lane budget'
  );
});
