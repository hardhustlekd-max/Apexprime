import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// SYNC STALL 120s (2026-12-31) — the first Full Sync after the 263158c
// push died live at 137 s elapsed / 120 s inactive in Stage 2,
// lane-fs-sched, inside syncHistoricalData's archive crawl: 29 marquee
// leagues x (1 archive page + up to 3 season pages) = ~116 paced
// requests to www.flashscore.com at ~1 req/s (plus 8 day feeds on the
// same host) = ~140 s of fetching with ZERO job progress/heartbeat
// updates, so the 120 s inactivity watchdog fired. The pacer must tick
// the running job's heartbeat while it paces (per completed fetch + at
// least every 10 s during a long wait). This test FAILS before the fix:
// the job's lastUpdatedAt does not move during the paced crawl.
//
// DB_DIR and LOW_MEMORY_MODE must be set BEFORE any app module is
// imported (imports below are dynamic, and node:test runs this file in
// its own process).
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sync-stall-120s-'));
process.env.DB_DIR = tmpDir;
process.env.LOW_MEMORY_MODE = '1';

test('paced work inside Stage 2 ticks the running job heartbeat', async () => {
  const sqliteClient: any = await import('../core/sqliteClient.js');
  sqliteClient.enableSqliteManually();
  // First access through the proxy initialises the real schema.
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const svcMod: any = await import('./syncJobService.js');
  const fsMod: any = await import('./flashscoreScraperService.js');
  const melbetMod: any = await import('./melbetOddsService.js');
  const gateMod: any = await import('../core/scrapingGate.js');
  const limiterMod: any = await import('./hostRateLimiter.js');
  gateMod.enableScrapingManually();

  const svc = svcMod.syncJobService;
  const fsService = fsMod.flashscoreScraperService;
  const melbetService = melbetMod.melbetOddsService;

  // Stub both Stage 2 lanes: no real network except the paced stub fetches.
  melbetService.scrapeUpcomingFixtures = async () => [];
  fsService.syncUpcomingFlashscoreMatches = async () => ({ count: 0, fixtures: [] });

  let crawlBefore = 0;
  let crawlAfter = 0;
  let jobId = '';
  fsService.syncHistoricalData = async () => {
    const job = svc.getJob(jobId);
    crawlBefore = job?.lastUpdatedAt ?? 0;
    // Archive-crawl shape, shortened: 6 sequential paced fetches on one
    // host through the SHARED limiter (~5-6 s of real time at 1 req/s).
    const stubFetch = async () => new Response('{}', { status: 200 });
    for (let i = 0; i < 6; i++) {
      await limiterMod.pacedFetch('https://www.flashscore.com/x/feed/fake', {}, { fetchImpl: stubFetch });
    }
    crawlAfter = svc.getJob(jobId)?.lastUpdatedAt ?? 0;
    // Stop the job here so Stage 3 never does real network work.
    svc.cancelJob(jobId);
    return { success: true, matchesCount: 0, message: 'stubbed' };
  };

  const job = svc.startJob({});
  jobId = job.id;

  // Wait until the job is cancelled by the stub (or fails) — 30 s cap.
  const deadline = Date.now() + 30_000;
  let final: any = null;
  while (Date.now() < deadline) {
    const cur = svc.getJob(jobId);
    if (cur && cur.status !== 'RUNNING' && cur.status !== 'PENDING') {
      final = cur;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(final, 'job should have finished (cancelled by the stub) within 30s');
  assert.equal(
    final.status,
    'CANCELLED',
    `job should be CANCELLED by the stub, got ${final.status} (${final.error || ''})`
  );
  assert.ok(
    crawlAfter - crawlBefore >= 4000,
    `job heartbeat must move during ~5s of paced work (before=${crawlBefore} after=${crawlAfter} delta=${crawlAfter - crawlBefore}ms) — before the fix it does not move at all`
  );
});
