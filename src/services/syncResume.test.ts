import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ODDS CAP 351 — the STILL-capped Full Sync (2026-12-31, third round on the
// same symptom: ~347, then ~346, now 351 odds AND 351 predictions).
//
// Live facts first (2026-12-31 11:46 UTC / 14:46 EAT, read from
// /api/stats/completeness + /api/stats/ + /api/health):
//   - totalUpcoming 1,118, melbetAvailableCount 1,005 (availability is NOT
//     the cap), match_odds_cache 346 rows, melbetOddsPct 30.5%,
//     predictions 480, boot 11:33:47 UTC (the 1d95d4a deploy).
//   - /api/providers/sync/active returned { job: null } at 11:47 UTC.
//   - The 351/351 reading at 11:46 came 13 minutes after the deploy boot:
//     no Full Sync under the new (gate-removed) code could have finished
//     by then — a Full Sync needs 30-90 min. The numbers are the result
//     of an older / interrupted sync, and the browser cache served the
//     same 11:46 snapshot on every re-read, so movement could not be
//     confirmed live. What CAN be proven in code is why an interrupted
//     sync can never finish afterwards — and that is the shared
//     bottleneck for BOTH 351s:
//
// A Full Sync interrupted by a deploy/restart (which happens on EVERY
// Railway deploy — and 7d3c9b0 and 1d95d4a landed 21 minutes apart) is
// resumed by resumeInterruptedJobsOnBoot() with TWO defects:
//   (1) STAGE 3 IS SKIPPED ON RESUME. The resume-step mapping advances
//       an interruption in Stage 3 (enrichment: the odds lane + the
//       second odds pass + standings/backfill/H2H/ESPN) straight to
//       Stage 4, so the resumed job NEVER re-runs the odds lane. Odds
//       freeze at the pre-interruption count (~346-351, produced by the
//       pre-fix budget caps) for that sync cycle.
//   (2) STALE startTime IS KEPT. The resumed job keeps the ORIGINAL
//       startTime, so the 90-min watchdog, the Stage 4 budget
//       (computeFullSyncStage4TimeoutMs) and the inactivity reap are all
//       measured from before the restart. Once a job is >= ~75 min old
//       when Stage 4 runs, its budget collapses to the N x 600 ms floor
//       (~601 s for N = 1,005) -> 601 / ~1.7 s per fixture ~= 353
//       predictions — the ~351. Past 90 min the watchdog reaps the
//       resumed job outright. (A job interrupted twice is failed by the
//       priorResumes >= 1 guard instead of resuming at all.)
//
// The fix (syncJobService.ts): resume at the interrupted stage (Stage 3
// re-runs — its sub-steps are freshness/cursor-guarded, and the odds
// prefetch already skips fixtures with fresh cached odds, so the re-run
// only fetches what is missing), and reset startTime to the resume time
// so the resumed run gets a fresh 90-min clock. The priorResumes >= 1
// guard stays: a twice-interrupted job still fails rather than looping.
//
// DB_DIR and LOW_MEMORY_MODE must be set BEFORE any app module is
// imported (imports below are dynamic, and node:test runs this file in
// its own process).
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sync-resume-351-'));
process.env.DB_DIR = tmpDir;
process.env.LOW_MEMORY_MODE = '1';

let loaded: any = null;
async function loadApp() {
  if (loaded) return loaded;
  const mod: any = await import('./syncJobService.js');
  loaded = {
    resolveResumeStep: mod.resolveResumeStep,
    buildResumedJobState: mod.buildResumedJobState,
    computeFullSyncStage4TimeoutMs: mod.computeFullSyncStage4TimeoutMs,
  };
  return loaded;
}

const NOW = 1_767_000_000_000; // fixed clock so the arithmetic is exact
const MIN = 60_000;

function makeSavedJob(overrides: any = {}): any {
  return {
    id: 'job-1',
    status: 'RUNNING',
    progress: 55,
    currentStep: 'Stage 3',
    stepIndex: 3,
    totalSteps: 4,
    matchesCount: 0,
    upcomingCount: 1005,
    predictionsCount: 0,
    historicalPredictionsCount: 0,
    livePredictionsCount: 0,
    startTime: NOW - 80 * MIN,
    lastUpdatedAt: NOW - 80 * MIN,
    jobType: 'FULL',
    options: {},
    ...overrides,
  };
}

test('cap-351: a job interrupted in Stage 3 resumes AT Stage 3, not Stage 4', async () => {
  const { resolveResumeStep } = await loadApp();
  assert.equal(resolveResumeStep(3, 4), 3);
});

test('cap-351: resume-step mapping is otherwise unchanged (incl. legacy 8-step jobs)', async () => {
  const { resolveResumeStep } = await loadApp();
  assert.equal(resolveResumeStep(1, 4), 1);
  assert.equal(resolveResumeStep(2, 4), 2);
  assert.equal(resolveResumeStep(4, 4), 4);
  // Legacy 8-step jobs: rawStep 7-8 -> 4, 5-6 -> 3, 3-4 -> 2, 1-2 -> 1.
  assert.equal(resolveResumeStep(7, 8), 4);
  assert.equal(resolveResumeStep(8, 8), 4);
  assert.equal(resolveResumeStep(5, 8), 3);
  assert.equal(resolveResumeStep(6, 8), 3);
  assert.equal(resolveResumeStep(3, 8), 2);
  assert.equal(resolveResumeStep(1, 8), 1);
});

test('cap-351: a resumed job gets a FRESH startTime (the resume time), not the original', async () => {
  const { buildResumedJobState } = await loadApp();
  const saved = makeSavedJob({ startTime: NOW - 80 * MIN });
  const { job, step, options } = buildResumedJobState(saved, NOW, 0);
  assert.equal(job.startTime, NOW);
  assert.equal(job.status, 'RUNNING');
  assert.equal(job.resumeCount, 1);
  assert.equal(step, 3);
  assert.equal(options._resumeCount, 1);
});

test('cap-351: stale-clock Stage 4 budget collapses to the ~601 s floor (~351 predictions)', async () => {
  const { computeFullSyncStage4TimeoutMs } = await loadApp();
  // Job 80 min old when Stage 4 runs: remaining watchdog (5,400 - 4,800
  // - 300 reserve) = 300 s < N x 600 ms = 603 s, so the floor binds.
  const staleBudget = computeFullSyncStage4TimeoutMs(1005, NOW - 80 * MIN, NOW);
  assert.equal(staleBudget, 603_000);
  // At the measured ~1.7 s per fixture (sequential inline H2H fetch),
  // 603 s covers only ~354 fixtures of 1,005 — the ~351.
  assert.ok(Math.round(staleBudget / 1700) >= 350 && Math.round(staleBudget / 1700) <= 360);
  // With a FRESH clock (the fix: startTime reset on resume) the same call
  // gives the remaining watchdog minus reserve (~85 min) — the full set.
  const freshBudget = computeFullSyncStage4TimeoutMs(1005, NOW, NOW);
  assert.equal(freshBudget, 5_100_000);
  assert.ok(Math.round(freshBudget / 1700) > 1005);
});
