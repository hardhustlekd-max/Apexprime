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
//       startTime, so the 90-min watchdog and the inactivity reap are
//       measured from before the restart. Past 90 min the watchdog
//       reaps the resumed job outright. (A job interrupted twice is
//       failed by the priorResumes >= 1 guard instead of resuming at
//       all.) — When this was written, the stale clock also collapsed
//       the Stage 4 budget (computeFullSyncStage4TimeoutMs) to the
//       N x 600 ms floor (~601 s for N = 1,005 -> ~353 predictions at
//       ~1.7 s/fixture — the ~351). That budget was removed on
//       2026-12-31, so the stale clock can no longer collapse Stage 4;
//       the fresh-clock fix still matters for the watchdog itself.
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
    shouldAutoResumeAfterWatchdog: mod.shouldAutoResumeAfterWatchdog,
    syncJobService: mod.syncJobService,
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

test('cap-351: no Stage 4 budget exists any more (a stale clock cannot collapse it)', async () => {
  // The stale-clock mechanism, as proven when this test was written:
  // a job 80 min old when Stage 4 ran got a budget of only ~601 s
  // (the N x 600 ms floor), covering ~354 of 1,005 fixtures at ~1.7 s
  // each — the ~351. The Stage 4 budget (computeFullSyncStage4TimeoutMs)
  // was removed on 2026-12-31, so a stale clock can no longer collapse
  // Stage 4 at all; the fresh-clock fix still matters because the
  // resumed job's 90-min watchdog is measured from the resume time.
  const syncJobService: any = await import('./syncJobService.js');
  assert.equal(
    syncJobService.computeFullSyncStage4TimeoutMs,
    undefined,
    'computeFullSyncStage4TimeoutMs must not exist — Stage 4 has no budget any more'
  );
  const { buildResumedJobState } = await loadApp();
  const saved = makeSavedJob({ startTime: NOW - 80 * MIN });
  const { job } = buildResumedJobState(saved, NOW, 0);
  assert.equal(job.startTime, NOW, 'resumed job keeps a fresh startTime for the watchdog');
});

// CHECKPOINTED CHUNKS (2026-12-31): a paced Full Sync takes ~95-130 min
// against the 90-min watchdog, so it WILL be aborted mid-run. Boot
// recovery only resumes jobs interrupted by a restart — a watchdog
// abort while the process is alive leaves the job FAILED, and there is
// no automatic Full Sync trigger anywhere (providersRouter is the only
// startJob caller), so without an in-process auto-resume the next
// manual sync would start a NEW job and re-run everything from
// scratch, checkpoints included. The watchdog therefore auto-resumes a
// max-duration-aborted FULL or PREDICTIONS job exactly once, with a
// fresh clock, so the resumed run skips done chunks. Inactivity stalls never
// auto-resume: a stalled job is genuinely stuck.

test('checkpointed chunks: watchdog auto-resume decision — only FAILED + timedOut + FULL/PREDICTIONS + first abort + no active job', async () => {
  const { shouldAutoResumeAfterWatchdog } = await loadApp();
  const base = { ...makeSavedJob({}), status: 'FAILED', timedOut: true, resumeCount: 0, jobType: 'FULL' };
  assert.equal(shouldAutoResumeAfterWatchdog(base, false), true);
  assert.equal(shouldAutoResumeAfterWatchdog({ ...base, jobType: 'PREDICTIONS' }, false), true, 'P4: prediction jobs have chunk checkpoints since P1 — auto-resume on the same terms as FULL');
  assert.equal(shouldAutoResumeAfterWatchdog({ ...base, status: 'RUNNING' }, false), false);
  assert.equal(shouldAutoResumeAfterWatchdog({ ...base, timedOut: false }, false), false, 'an inactivity stall is not a max-duration abort');
  assert.equal(shouldAutoResumeAfterWatchdog({ ...base, resumeCount: 1 }, false), false, 'interrupted more than once fails, like the boot path');
  assert.equal(shouldAutoResumeAfterWatchdog(base, true), false, 'never resume over an active job');
  assert.equal(shouldAutoResumeAfterWatchdog(null, false), false);
});

test('checkpointed chunks: failStaleJob schedules a resume only for a max-duration abort, never for an inactivity stall', async () => {
  const { syncJobService } = await loadApp();
  const scheduled: string[] = [];
  const origSchedule = syncJobService.scheduleWatchdogResume;
  syncJobService.scheduleWatchdogResume = (id: string) => {
    scheduled.push(id);
  };
  try {
    const job: any = { ...makeSavedJob({}), id: 'job-watchdog-1', status: 'RUNNING', jobType: 'FULL', resumeCount: 0 };
    syncJobService.jobs.set(job.id, job);
    syncJobService.failStaleJob(job, 'Job exceeded maximum runtime limit (5400s)', true);
    assert.deepEqual(scheduled, ['job-watchdog-1']);
    assert.equal(job.status, 'FAILED');
    assert.equal(job.timedOut, true);

    const stalled: any = { ...makeSavedJob({}), id: 'job-stall-1', status: 'RUNNING', jobType: 'FULL', resumeCount: 0 };
    syncJobService.jobs.set(stalled.id, stalled);
    syncJobService.failStaleJob(stalled, 'Job stalled with no progress update for 130s', false);
    assert.deepEqual(scheduled, ['job-watchdog-1'], 'an inactivity stall must not schedule a resume');
  } finally {
    syncJobService.scheduleWatchdogResume = origSchedule;
  }
});

test('checkpointed chunks: watchdog-aborted FULL job resumes in-process with a fresh clock (executeJob stubbed)', async () => {
  const { syncJobService } = await loadApp();
  const { enableScrapingManually, disableScrapingManually } = await import('../core/scrapingGate.js');
  enableScrapingManually();
  const executed: string[] = [];
  const origExecute = syncJobService.executeJob;
  syncJobService.executeJob = async (id: string) => {
    executed.push(id);
  };
  try {
    const job: any = {
      ...makeSavedJob({}),
      id: 'job-watchdog-2',
      status: 'FAILED',
      timedOut: true,
      jobType: 'FULL',
      resumeCount: 0,
      startTime: NOW - 95 * MIN, // original start is > 90 min old — the boot expiry check would fail this job; the in-process resume must NOT apply it
      lastUpdatedAt: NOW - 95 * MIN,
    };
    syncJobService.jobs.set(job.id, job);
    const resumed = await syncJobService.resumeWatchdogAbortedJob(job.id);
    assert.equal(resumed, true);
    const after = syncJobService.jobs.get(job.id);
    assert.equal(after.status, 'RUNNING');
    assert.equal(after.resumeCount, 1);
    const realNow = Date.now();
    assert.ok(
      after.startTime >= realNow - 5000 && after.startTime <= realNow + 1000,
      'resumed job gets a fresh startTime (the resume time) for the watchdog'
    );
    assert.ok(after.startTime > NOW, 'fresh startTime is after the original (pre-restart) start');
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(executed, ['job-watchdog-2'], 'the resumed job re-enters executeJob at the interrupted stage');

    // Second watchdog abort of the same job must NOT auto-resume again.
    const again = await syncJobService.resumeWatchdogAbortedJob(job.id);
    assert.equal(again, false, 'a job resumed once already must not auto-resume a second time');
  } finally {
    syncJobService.executeJob = origExecute;
    disableScrapingManually();
  }
});
