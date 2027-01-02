import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// FULL SYNC SPEED — PHASE 2, U4: ONE ARCHIVE CRAWL + ARCHIVE NEGATIVE MARKERS.
//
// Spec: FULL_SYNC_UNDER_10_MIN.md §2.4 + FULL_SYNC_SPEED_ANALYSIS.md
// §3.3. Two wastes:
//   (a) syncHistoricalData crawls under-covered leagues with
//       threshold <60 historical matches, and the Stage 2d backfill
//       task crawls the same leagues with threshold <50 — the second
//       set is a strict subset of the first, crawled minutes later in
//       the same sync;
//   (b) leagues that can never reach the threshold (tiny leagues,
//       failing fetches) are re-crawled every sync forever — no
//       rotation, no escape.
//
// Fix (this change):
//   - a `skipArchive` option on syncHistoricalData; the Full Sync
//     call passes it (the backfill task covers the crawl), while the
//     standalone historical-sync caller keeps the <60 crawl;
//   - a per-league "archive attempted, 0 new matches" negative marker
//     (SQLite, 7-day TTL like M1/U2) consulted by the surviving
//     backfill crawl: a league whose crawl succeeded but found nothing
//     new to the DB is skipped until the TTL lapses or its historical
//     count grows (provable invalidation — new finished matches
//     landing in the DB since the mark). Markers are written ONLY on
//     a successful crawl that found nothing new — never on a failed
//     crawl (pagesOk === 0: every page fetch failed).
//
// "0 new" means new to the DB, not just new to this call: a league
// whose archive keeps returning the same already-stored matches is
// exactly the permanently-thin case the marker must catch, so the
// per-league new count is checked against historical_matches, not
// against the call-local seen set.
//
// These tests FAIL before the fix and PASS after it. Same stubbed
// harness as the other sync files (real temp DB via initSqliteSchema,
// no live network): scrapeLeagueArchive is stubbed on the service
// instance with a controlled { matches, pagesOk } result, and the
// daily history feeds are stubbed to null. The job-level test reuses
// the Q1Q2 stubbed-job harness to prove the Full Sync call passes
// skipArchive: true.
//
// DB_DIR and LOW_MEMORY_MODE must be set BEFORE any app module is
// imported. This file uses mock.module (espnSyncService) and therefore
// needs --experimental-test-module-mocks.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sync-archive-u4-'));
process.env.DB_DIR = tmpDir;
process.env.LOW_MEMORY_MODE = '1';

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function dateStr(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

const DAY_MS = 24 * 3600 * 1000;

let loaded: any = null;
async function loadApp() {
  if (loaded) return loaded;
  const sqliteClient: any = await import('../core/sqliteClient.js');
  sqliteClient.enableSqliteManually();
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const { db }: any = await import('../core/db.js');
  const { flashscoreScraperService }: any = await import('./flashscoreScraperService.js');
  const { melbetOddsService }: any = await import('./melbetOddsService.js');
  const { enableScrapingManually }: any = await import('../core/scrapingGate.js');
  enableScrapingManually();
  loaded = { sqliteClient, db, flashscoreScraperService, melbetOddsService };
  return loaded;
}

// League codes must be distinct stems (the DB's fuzzy team/league
// matcher cross-matches near-identical names) and must not be
// excluded/simulation leagues.
function seedLeague(db: any, code: string, name: string, histCount: number) {
  db.upsertLeagueRegistryBatch([
    {
      leagueKey: code,
      leagueCode: code,
      leagueName: name,
      country: 'Testland',
      flashscoreUrl: `/football/testland/${code}/`,
      source: 'U4_TEST',
    },
  ]);
  const rows = [];
  for (let i = 0; i < histCount; i++) {
    rows.push({
      id: `u4_${code}_hist_${i}`,
      div: code,
      leagueName: name,
      season: '2025/2026',
      matchDate: dateStr(-30 - i),
      homeTeam: `U4 ${code} Home ${i}`,
      awayTeam: `U4 ${code} Away ${i}`,
      fthg: 1,
      ftag: 0,
      ftr: 'H',
    });
  }
  if (rows.length > 0) db.insertHistoricalMatches(rows);
}

function backfillFixtures(code: string, name: string, n = 2): any[] {
  const d = dateStr(2);
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({
      id: `u4_fx_${code}_${i}`,
      flashscoreId: `u4_fx_${code}_${i}`,
      homeTeam: `U4 ${code} Home Fx${i}`,
      awayTeam: `U4 ${code} Away Fx${i}`,
      matchDate: d,
      kickOffTime: '18:00',
      timestamp: Math.floor(Date.parse(`${d}T18:00:00.000Z`) / 1000),
      league: code,
      leagueName: name,
      leagueUrl: `/football/testland/${code}/`,
      stage: name,
      status: 'SCHEDULED',
    });
  }
  return out;
}

function archiveMatch(code: string, suffix: string): any {
  return {
    id: `fs_hist_u4arc_${code}_${suffix}`,
    div: code,
    season: '2024/2025',
    matchDate: dateStr(-200),
    homeTeam: `U4 ${code} Arc Home ${suffix}`,
    awayTeam: `U4 ${code} Arc Away ${suffix}`,
    fthg: 2,
    ftag: 2,
    ftr: 'D',
  };
}

test('U4: backfill crawls a league once; a 0-new league is marked and skipped on the next sync', async () => {
  const { db, flashscoreScraperService } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origArchive = svc.scrapeLeagueArchive;
  // League A keeps finding NEW matches (different ids per call);
  // league B's archive returns nothing (successful crawl, pagesOk 1).
  const calls: Record<string, number> = {};
  svc.scrapeLeagueArchive = async (_path: string, code: string) => {
    calls[code] = (calls[code] || 0) + 1;
    if (code === 'u4alpha') {
      return { matches: [archiveMatch('u4alpha', `c${calls[code]}_1`), archiveMatch('u4alpha', `c${calls[code]}_2`)], pagesOk: 1 };
    }
    return { matches: [], pagesOk: 1 };
  };
  try {
    seedLeague(db, 'u4alpha', 'U4 Alpha League', 10);
    seedLeague(db, 'u4beta', 'U4 Beta League', 10);
    const fixtures = [...backfillFixtures('u4alpha', 'U4 Alpha League'), ...backfillFixtures('u4beta', 'U4 Beta League')];
    const r1 = await svc.syncHistoricalArchivesForUpcomingLeagues(fixtures, { minHistoricalThreshold: 50, maxSeasons: 2 });
    assert.equal(calls.u4alpha, 1, 'league A crawled on the first call');
    assert.equal(calls.u4beta, 1, 'league B crawled on the first call');
    assert.equal(r1.leaguesAttempted, 2);
    assert.equal(r1.matchesInserted, 2, 'league A found 2 new matches');
    assert.ok(db.getArchiveEmptyMarker('u4beta'), 'league B (0 new on a successful crawl) must be marked');
    assert.equal(db.getArchiveEmptyMarker('u4alpha'), null, 'league A found new matches and must not be marked');
    // Second call = the next sync: B is marker-skipped, A is crawled.
    const r2 = await svc.syncHistoricalArchivesForUpcomingLeagues(fixtures, { minHistoricalThreshold: 50, maxSeasons: 2 });
    // OLD code: B is crawled again (calls.u4beta === 2) and no marker
    // exists. These fail there.
    assert.equal(calls.u4alpha, 2, 'league A is crawled again (it keeps finding new matches)');
    assert.equal(calls.u4beta, 1, 'league B must NOT be re-crawled while marked');
    assert.equal(r2.markerSkipped, 1, 'the second call must count the marker skip');
    assert.equal(r2.matchesInserted, 2, 'league A found 2 more new matches');
    assert.equal(r2.leaguesAttempted, 1, 'only league A was attempted');
  } finally {
    svc.scrapeLeagueArchive = origArchive;
  }
});

test('U4: a failed crawl is NOT marked — the league is retried on the next sync', async () => {
  const { db, flashscoreScraperService } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origArchive = svc.scrapeLeagueArchive;
  let calls = 0;
  // pagesOk 0: every page fetch failed — proves nothing.
  svc.scrapeLeagueArchive = async () => {
    calls++;
    return { matches: [], pagesOk: 0 };
  };
  try {
    seedLeague(db, 'u4gamma', 'U4 Gamma League', 10);
    const fixtures = backfillFixtures('u4gamma', 'U4 Gamma League');
    await svc.syncHistoricalArchivesForUpcomingLeagues(fixtures, { minHistoricalThreshold: 50, maxSeasons: 2 });
    assert.equal(db.getArchiveEmptyMarker('u4gamma'), null, 'a failed crawl must never write a marker');
    await svc.syncHistoricalArchivesForUpcomingLeagues(fixtures, { minHistoricalThreshold: 50, maxSeasons: 2 });
    assert.equal(calls, 2, 'a failed crawl must be retried on the next sync');
  } finally {
    svc.scrapeLeagueArchive = origArchive;
  }
});

test('U4: a league whose archive returns only already-stored matches is marked (0 NEW, not 0 returned)', async () => {
  const { db, flashscoreScraperService } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origArchive = svc.scrapeLeagueArchive;
  let calls = 0;
  // The archive returns 2 matches — but both are already in the DB
  // (seeded as history above), so the crawl gained nothing.
  svc.scrapeLeagueArchive = async () => {
    calls++;
    return {
      matches: [
        { id: 'u4_u4delta_hist_0', div: 'u4delta', season: '2025/2026', matchDate: dateStr(-30), homeTeam: 'U4 u4delta Home 0', awayTeam: 'U4 u4delta Away 0', fthg: 1, ftag: 0, ftr: 'H' },
        { id: 'u4_u4delta_hist_1', div: 'u4delta', season: '2025/2026', matchDate: dateStr(-31), homeTeam: 'U4 u4delta Home 1', awayTeam: 'U4 u4delta Away 1', fthg: 1, ftag: 0, ftr: 'H' },
      ],
      pagesOk: 1,
    };
  };
  try {
    seedLeague(db, 'u4delta', 'U4 Delta League', 10);
    const fixtures = backfillFixtures('u4delta', 'U4 Delta League');
    const r1 = await svc.syncHistoricalArchivesForUpcomingLeagues(fixtures, { minHistoricalThreshold: 50, maxSeasons: 2 });
    assert.equal(calls, 1);
    assert.equal(r1.matchesInserted, 2, 'the call-level count still reports the returned matches (unchanged accounting)');
    assert.ok(db.getArchiveEmptyMarker('u4delta'), 'already-stored matches are 0 NEW — the league must be marked');
    const r2 = await svc.syncHistoricalArchivesForUpcomingLeagues(fixtures, { minHistoricalThreshold: 50, maxSeasons: 2 });
    assert.equal(calls, 1, 'the marked league must not be re-crawled');
    assert.equal(r2.markerSkipped, 1);
  } finally {
    svc.scrapeLeagueArchive = origArchive;
  }
});

test('U4: new finished matches in a marked league clear the marker and the league is crawled again', async () => {
  const { db, flashscoreScraperService } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origArchive = svc.scrapeLeagueArchive;
  let calls = 0;
  svc.scrapeLeagueArchive = async () => {
    calls++;
    return { matches: [], pagesOk: 1 };
  };
  try {
    seedLeague(db, 'u4epsilon', 'U4 Epsilon League', 10);
    const fixtures = backfillFixtures('u4epsilon', 'U4 Epsilon League');
    await svc.syncHistoricalArchivesForUpcomingLeagues(fixtures, { minHistoricalThreshold: 50, maxSeasons: 2 });
    assert.equal(calls, 1);
    assert.ok(db.getArchiveEmptyMarker('u4epsilon'), '0-new crawl must mark');
    // Five new finished matches land in the DB (daily feed) — the
    // league is still under the 50 threshold, but its history grew
    // since the mark, so the marker is stale and the crawl must run.
    db.insertHistoricalMatches(
      [0, 1, 2, 3, 4].map((i) => ({
        id: `u4_eps_new_${i}`,
        div: 'u4epsilon',
        leagueName: 'U4 Epsilon League',
        season: '2025/2026',
        matchDate: dateStr(-3),
        homeTeam: `U4 Epsilon New Home ${i}`,
        awayTeam: `U4 Epsilon New Away ${i}`,
        fthg: 2,
        ftag: 1,
        ftr: 'H',
      }))
    );
    const r = await svc.syncHistoricalArchivesForUpcomingLeagues(fixtures, { minHistoricalThreshold: 50, maxSeasons: 2 });
    // OLD code: no marker exists at all, so this passes trivially —
    // the assertion that matters is the re-crawl after growth, which
    // only the marker logic can distinguish from the skip case.
    assert.equal(calls, 2, 'history growth since the mark must trigger a re-crawl');
    assert.equal(r.markerSkipped, 0, 'nothing is marker-skipped after the invalidation');
    assert.ok(db.getArchiveEmptyMarker('u4epsilon'), 'the re-crawl found 0 new again, so it re-marks (with the new count)');
  } finally {
    svc.scrapeLeagueArchive = origArchive;
  }
});

test('U4: an expired marker is ignored and the league is crawled again', async () => {
  const { db, flashscoreScraperService } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origArchive = svc.scrapeLeagueArchive;
  let calls = 0;
  svc.scrapeLeagueArchive = async () => {
    calls++;
    return { matches: [], pagesOk: 1 };
  };
  try {
    seedLeague(db, 'u4zeta', 'U4 Zeta League', 10);
    // 8 days old: past the 7-day TTL.
    db.saveArchiveEmptyMarker('u4zeta', 10, Date.now() - 8 * DAY_MS);
    assert.equal(db.getArchiveEmptyMarker('u4zeta'), null, 'an expired marker must read as absent');
    const fixtures = backfillFixtures('u4zeta', 'U4 Zeta League');
    await svc.syncHistoricalArchivesForUpcomingLeagues(fixtures, { minHistoricalThreshold: 50, maxSeasons: 2 });
    assert.equal(calls, 1, 'an expired marker must not skip the crawl');
  } finally {
    svc.scrapeLeagueArchive = origArchive;
  }
});

test('U4: syncHistoricalData with skipArchive crawls nothing; without it the <60 crawl still runs', async () => {
  const { db, flashscoreScraperService, melbetOddsService } = await loadApp();
  const svc: any = flashscoreScraperService;
  const origArchive = svc.scrapeLeagueArchive;
  const origFeed = svc.fetchAndParseFeed;
  const origMelbetLeagues = melbetOddsService.getActiveMelbetLeagues;
  let archiveCalls = 0;
  svc.scrapeLeagueArchive = async () => {
    archiveCalls++;
    return { matches: [archiveMatch('u4theta', 's1')], pagesOk: 1 };
  };
  svc.fetchAndParseFeed = async () => null;
  melbetOddsService.getActiveMelbetLeagues = async () => [];
  try {
    seedLeague(db, 'u4theta', 'U4 Theta League', 10);
    // syncHistoricalData reads its archive targets from the stored
    // upcoming fixtures, not from the argument list.
    db.saveUpcomingFixturesSync(backfillFixtures('u4theta', 'U4 Theta League'));
    const baseOpts: any = { skipUpcomingRefresh: true, skipStandings: true, shouldStop: () => false };
    const skipped = await svc.syncHistoricalData(7, false, { ...baseOpts, skipArchive: true });
    // OLD code: no skipArchive option exists — the crawl runs and
    // these fail.
    assert.equal(archiveCalls, 0, 'skipArchive must crawl no league');
    assert.equal(skipped.archiveLeaguesCrawled, 0, 'skipArchive must report 0 leagues crawled');
    assert.equal(skipped.archiveMatchesFound, 0, 'skipArchive must report 0 matches found');
    const crawled = await svc.syncHistoricalData(7, false, baseOpts);
    assert.equal(archiveCalls, 1, 'without skipArchive the <60 crawl must still run');
    assert.equal(crawled.archiveLeaguesCrawled, 1);
    assert.equal(crawled.archiveMatchesFound, 1, 'the crawled league found 1 new match');
  } finally {
    svc.scrapeLeagueArchive = origArchive;
    svc.fetchAndParseFeed = origFeed;
    melbetOddsService.getActiveMelbetLeagues = origMelbetLeagues;
  }
});

test('U4: a Full Sync passes skipArchive to syncHistoricalData and still runs the backfill task', async () => {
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

  const d = dateStr(2);
  const fixtures = ['a', 'b', 'c'].map((suf) => ({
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
  const origScrapeUpcoming = melbetService.scrapeUpcomingFixtures;
  const origSyncUpcoming = fsService.syncUpcomingFlashscoreMatches;
  const origSyncHist = fsService.syncHistoricalData;
  const origBackfill = fsService.syncHistoricalArchivesForUpcomingLeagues;
  const origStandings = fsService.syncAllCatalogStandings;
  const origPrefetchH2H = fsService.prefetchH2HForUpcomingFixtures;
  const origShots = fsService.enrichHistoricalShotStatsForUpcomingTeams;
  const origLive = fsService.getLiveScores;
  const origPrefetchOdds = melbetService.prefetchOddsForUpcomingFixtures;
  // Record the options the Full Sync passes to syncHistoricalData,
  // and prove the backfill task still runs (it is the surviving crawl).
  let histDataOpts: any = null;
  let backfillCalls = 0;
  melbetService.scrapeUpcomingFixtures = async () => [];
  fsService.syncUpcomingFlashscoreMatches = async () => ({ count: fixtures.length, fixtures });
  fsService.syncHistoricalData = async (_days: any, _clear: any, opts: any) => {
    histDataOpts = opts;
    return { success: true, matchesCount: 0, message: 'stubbed', archiveLeaguesCrawled: 0, archiveMatchesFound: 0 };
  };
  fsService.syncHistoricalArchivesForUpcomingLeagues = async () => {
    backfillCalls++;
    return { leaguesAttempted: 2, matchesInserted: 5, markerSkipped: 0 };
  };
  fsService.syncAllCatalogStandings = async () => ({
    totalAttempted: 5,
    savedCount: 5,
    skippedFresh: 0,
    aborted: false,
    circuitBroken: false,
  });
  fsService.prefetchH2HForUpcomingFixtures = async () => 3;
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
  // OLD code: syncHistoricalData is called without skipArchive, so
  // its <60 crawl and the backfill <50 crawl both run. This fails
  // there (histDataOpts.skipArchive is undefined).
  assert.ok(histDataOpts, 'syncHistoricalData must have been called');
  assert.equal(histDataOpts.skipArchive, true, 'the Full Sync syncHistoricalData call must pass skipArchive: true');
  assert.ok(backfillCalls >= 1, `the backfill task must still run (calls=${backfillCalls})`);
});
