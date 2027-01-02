import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// FULL SYNC SPEED — GROUP 1 ORDERING ONLY (Q1 + Q2), 2027-01-02.
//
// Q1: the second odds pass only needs Lane A's result (the
// still-odds-less set), so it must start when Lane A ends and overlap
// Lane B — it currently waits for the whole Stage 3 join
// (syncJobService.ts, "Second odds pass, before Stage 4").
// Q2: ESPN runs on a different host (site.web.api.espn.com) with its
// own pacing budget, so it must run concurrently with Lane B's
// Flashscore sub-lanes instead of serially between standings and H2H.
//
// These tests FAIL before the fix and PASS after it. They use the same
// stubbed-job harness as syncStuckAfterStage3.test.ts (no live
// network): every lane is a timed stub, and the test records when each
// lane starts/ends relative to the others.
//
//   - Test 1 (Q1): the second odds pass must BEGIN before Lane B
//     completes (it starts when Lane A ends, while Lane B still runs).
//   - Test 2 (Q2): ESPN must still be running when H2H starts (it
//     overlaps the Flashscore sub-lanes instead of sitting between
//     standings and H2H).
//   - Test 3 (gate): Stage 4 must NOT start until the second odds
//     pass AND ESPN have both finished — the moved lanes still gate
//     Stage 4, and the per-lane counts must be unchanged vs the
//     pre-change behaviour on the same fixture set.
//
// DB_DIR and LOW_MEMORY_MODE must be set BEFORE any app module is
// imported (imports below are dynamic, and node:test runs this file in
// its own process). This file uses mock.module (espnSyncService) and
// therefore needs --experimental-test-module-mocks (see package.json).
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sync-ordering-q1q2-'));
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

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('Q1+Q2 ordering: second odds pass overlaps Lane B, ESPN overlaps H2H, Stage 4 waits for both', async (t) => {
  // Timings (ms) — chosen so the OLD serial order and the NEW
  // overlapped order are separated by >> the 300 ms assertion margin.
  // Note the standings stub is called once per league chunk
  // (planLeagueChunks over ~200 league codes), so its per-call delay
  // must stay small or standings alone dominates the timeline:
  //   OLD: Lane B = standings ~1.4s + ESPN 4000 + H2H 1200 + shots 1200
  //        (~7.8 s), then second pass 2400 ms.
  //   NEW: Lane B = standings ~1.4s + H2H 1200 + shots 1200 (~3.8 s),
  //        with ESPN 4000 ms and the second pass 2400 ms running
  //        concurrently from ~Lane A end.
  const STANDINGS_PER_CHUNK_MS = 100;
  const ESPN_MS = 4000;
  const H2H_MS = 1200;
  const SHOTS_MS = 1200;
  const PASS2_PER_ITEM_MS = 800;
  const MARGIN_MS = 300;

  const times: Record<string, number> = {};
  const mark = (name: string) => {
    times[name] = Date.now();
  };

  // Called once per league chunk (51 ESPN codes / 15 per chunk = 4
  // chunks); the lane sums counts across chunks, so only the first
  // call delays and reports the 7 standings / 11 history.
  let espnCalls = 0;
  mock.module('./espnSyncService.js', {
    namedExports: {
      syncEspnLeagues: async () => {
        espnCalls++;
        if (espnCalls === 1) mark('espnStart');
        await delay(espnCalls === 1 ? ESPN_MS : 0);
        mark('espnEnd');
        const first = espnCalls === 1;
        return {
          leaguesAttempted: first ? 2 : 0,
          standingsSaved: first ? 7 : 0,
          standingsSkippedFresh: 0,
          historyInserted: first ? 11 : 0,
          historySkippedFresh: 0,
          skippedUnavailable: 0,
          errors: [] as string[],
        };
      },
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
  // Called once per league chunk; the lane sums savedCount across
  // chunks, so only the first call reports the 5 saved tables.
  let standingsCalls = 0;
  fsService.syncAllCatalogStandings = async () => {
    standingsCalls++;
    if (standingsCalls === 1) mark('standingsStart');
    await delay(STANDINGS_PER_CHUNK_MS);
    mark('standingsEnd');
    const first = standingsCalls === 1;
    return {
      totalAttempted: first ? 5 : 0,
      savedCount: first ? 5 : 0,
      skippedFresh: 0,
      aborted: false,
      circuitBroken: false,
    };
  };
  fsService.prefetchH2HForUpcomingFixtures = async () => {
    mark('h2hStart');
    await delay(H2H_MS);
    mark('h2hEnd');
    return 3;
  };
  fsService.enrichHistoricalShotStatsForUpcomingTeams = async () => {
    mark('shotsStart');
    await delay(SHOTS_MS);
    mark('shotsEnd');
    return 2;
  };
  fsService.getLiveScores = async () => {
    // Last step of Lane B — its invocation marks Lane B as complete.
    mark('laneBEnd');
    return [];
  };

  let prefetchCalls = 0;
  let jobId = '';
  const origPrefetch = melbetService.prefetchOddsForUpcomingFixtures;
  t.after(() => {
    melbetService.prefetchOddsForUpcomingFixtures = origPrefetch;
  });
  melbetService.prefetchOddsForUpcomingFixtures = async (
    items: any[],
    _limit: any,
    _conc: any,
    onProgress: any,
    _opts: any
  ) => {
    prefetchCalls++;
    if (prefetchCalls === 1) {
      // Lane 1: fast, nothing captured — every fixture stays odds-less
      // so the second pass has work to do.
      mark('laneAEnd');
      if (typeof onProgress === 'function') {
        try {
          onProgress(0, items.length, 0);
        } catch {}
      }
      return 0;
    }
    // Second odds pass: slow, reports live progress per item.
    mark('pass2Start');
    for (let i = 1; i <= items.length; i++) {
      await delay(PASS2_PER_ITEM_MS);
      if (typeof onProgress === 'function') {
        try {
          onProgress(i, items.length, 1);
        } catch {}
      }
      if (svc.getJob(jobId)?.status !== 'RUNNING') break;
    }
    mark('pass2End');
    return 1;
  };

  // Poll the job: record when Stage 4 starts (stepIndex 4 / step 4
  // running), and snapshot the melbet-odds action text + oddsCount
  // during the second pass so the live-progress reporting is checked
  // in its NEW position (while Lane B still runs).
  let stage4StartAt = 0;
  const pass2Snapshots: Array<{ at: number; text: string; oddsCount: number }> = [];
  let polling = true;
  const poll = (async () => {
    while (polling) {
      const cur = svc.getJob(jobId);
      if (cur) {
        if (!stage4StartAt) {
          const step4 = (cur.steps || []).find((s: any) => s.stepIndex === 4);
          if (cur.stepIndex === 4 || step4?.status === 'running' || step4?.status === 'done') {
            stage4StartAt = Date.now();
          }
        }
        if (times.pass2Start && !times.pass2End) {
          const step3 = (cur.steps || []).find((s: any) => s.stepIndex === 3);
          const act = (step3?.actions || []).find((a: any) => a.id === 'melbet-odds');
          pass2Snapshots.push({
            at: Date.now(),
            text: String(act?.text || ''),
            oddsCount: Number(cur.oddsCount || 0),
          });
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
    if (stage4StartAt > 0) {
      // Stage 4 entry observed — that is all this test needs from the
      // real engine; cancel so the job ends promptly instead of
      // running Stage 4 predictions over the fixtures.
      svc.cancelJob(jobId);
    }
    if (cur && cur.status !== 'RUNNING' && cur.status !== 'PENDING') {
      final = cur;
      break;
    }
    await delay(100);
  }
  polling = false;
  await poll;

  assert.ok(final, 'job should have finished (cancelled after Stage 4 entry) within 60s');
  assert.ok(
    final.status === 'CANCELLED' || final.status === 'COMPLETED',
    `job should be CANCELLED or COMPLETED, got ${final.status}`
  );
  assert.ok(prefetchCalls >= 2, `second odds pass should have run (prefetch calls=${prefetchCalls})`);
  for (const k of ['laneAEnd', 'pass2Start', 'pass2End', 'espnStart', 'espnEnd', 'h2hStart', 'h2hEnd', 'laneBEnd']) {
    assert.ok(times[k] > 0, `timestamp ${k} should have been recorded (times=${JSON.stringify(times)})`);
  }

  // Q1: the second pass starts when Lane A ends — well before Lane B
  // completes. Before the fix it starts only after the Stage 3 join,
  // i.e. after laneBEnd.
  assert.ok(
    times.pass2Start + MARGIN_MS < times.laneBEnd,
    `Q1: second odds pass must start before Lane B completes (pass2Start=${times.pass2Start}, laneBEnd=${times.laneBEnd}) — before the fix it waits for the whole Stage 3 join`
  );
  // Q1 reporting in the new position: while the pass runs (and Lane B
  // is still going), the melbet-odds action must say "second pass"
  // and the odds count must climb.
  assert.ok(
    pass2Snapshots.some((s) => /second pass/i.test(s.text)),
    `Q1: job must report the second odds pass WHILE it runs in its new position — snapshots during the pass: ${JSON.stringify(
      pass2Snapshots.map((s) => s.text)
    )}`
  );
  assert.ok(
    pass2Snapshots.some((s) => s.oddsCount > 0),
    `Q1: oddsCount must climb during the second pass — snapshots: ${JSON.stringify(
      pass2Snapshots.map((s) => s.oddsCount)
    )}`
  );

  // Q2: ESPN must still be running when H2H starts — it overlaps
  // Lane B's Flashscore sub-lanes instead of sitting serially between
  // standings and H2H (where it ends before H2H starts).
  assert.ok(
    times.espnEnd > times.h2hStart + MARGIN_MS,
    `Q2: ESPN must still be running when H2H starts (espnEnd=${times.espnEnd}, h2hStart=${times.h2hStart}) — before the fix ESPN ends before H2H starts`
  );
  assert.ok(
    times.espnStart < times.h2hStart,
    `Q2: ESPN must start before H2H (espnStart=${times.espnStart}, h2hStart=${times.h2hStart})`
  );

  // Gate: Stage 4 must not start until BOTH moved lanes have
  // finished — the reordering must not let Stage 4 run on
  // half-enriched data.
  assert.ok(stage4StartAt > 0, 'Stage 4 entry should have been observed');
  assert.ok(
    stage4StartAt > times.pass2End,
    `Stage 4 must start only after the second odds pass finishes (stage4Start=${stage4StartAt}, pass2End=${times.pass2End})`
  );
  assert.ok(
    stage4StartAt > times.espnEnd,
    `Stage 4 must start only after ESPN finishes (stage4Start=${stage4StartAt}, espnEnd=${times.espnEnd})`
  );

  // Counts unchanged vs the pre-change behaviour on this fixture set:
  // lane 1 captured 0, second pass 1; standings 5 saved; H2H 3
  // hydrated; shots 2 enriched; ESPN 7 standings / 11 history.
  assert.equal(final.oddsCount, 1, `oddsCount must be 1 (lane 1: 0 + second pass: 1), got ${final.oddsCount}`);
  assert.equal(final.standingsCount, 5, `standingsCount must be 5, got ${final.standingsCount}`);
  assert.equal(final.h2hCount, 3, `h2hCount must be 3, got ${final.h2hCount}`);
  assert.equal(final.shotsCount, 2, `shotsCount must be 2, got ${final.shotsCount}`);
  const step3 = (final.steps || []).find((s: any) => s.stepIndex === 3);
  const espnAction = (step3?.actions || []).find((a: any) => a.id === 'espn');
  assert.ok(
    espnAction && /7 standings saved, 11 history matches/.test(String(espnAction.text || '')),
    `ESPN step action must report its counts (got: ${JSON.stringify(espnAction?.text)})`
  );
  const oddsAction = (step3?.actions || []).find((a: any) => a.id === 'melbet-odds');
  assert.ok(
    oddsAction && /second pass/i.test(String(oddsAction.text || '')),
    `melbet-odds action must end on the second-pass text (got: ${JSON.stringify(oddsAction?.text)})`
  );
});
