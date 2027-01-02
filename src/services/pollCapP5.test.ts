import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// P5 (2027-01-02): the client poll cap for PREDICTIONS jobs was 16 min
// while the server watchdog allows 90 min — a long prediction job was
// cancelled client-side (pollBackgroundSyncJob cancels on maxDuration)
// while still healthy server-side. These tests pin the cap to the
// server watchdog through the shared SYNC_POLL_DEFAULTS and prove the
// manual Calculate path actually passes it to the poller.
//
// DB_DIR must be set BEFORE syncJobService is imported (node:test runs
// this file in its own process); the parity test's dynamic import below
// follows the syncPredictionSplit.test.ts pattern.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-poll-cap-p5-'));
process.env.DB_DIR = tmpDir;

import { EngineService } from './engineService.js';
import { SYNC_POLL_DEFAULTS } from './engineSyncHelpers.js';

function installFetchStub(): () => void {
  const prevFetch = (globalThis as any).fetch;
  (globalThis as any).fetch = async (url: string) => {
    if (String(url).includes('/api/settings/update-predictions')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () =>
          JSON.stringify({
            success: true,
            jobId: 'pred_p5_test',
            job: {
              id: 'pred_p5_test',
              status: 'RUNNING',
              jobType: 'PREDICTIONS',
              progress: 5,
              stepIndex: 1,
              totalSteps: 3,
            },
          }),
      };
    }
    throw new Error(`unexpected fetch in poll-cap test: ${url}`);
  };
  return () => {
    (globalThis as any).fetch = prevFetch;
  };
}

test('P5: updateUpcomingPredictions polls with the 90-min server watchdog cap', async () => {
  const restoreFetch = installFetchStub();
  const origPoll = EngineService.pollBackgroundJob;
  let captured: any = null;
  (EngineService as any).pollBackgroundJob = async (_jobId: string, options: any) => {
    captured = options;
    return {
      success: true,
      job: {
        matchesCount: 3,
        skippedCount: 0,
        predictionsCount: 3,
        upcomingCount: 3,
        message: 'ok',
      },
    };
  };
  try {
    const res = await EngineService.updateUpcomingPredictions(undefined, undefined, { resetData: false });
    assert.equal(res.success, true);
    assert.ok(captured, 'expected pollBackgroundJob to be called');
    // The cap must be the shared 90-min constant, not the old 16-min literal.
    assert.equal(captured.maxDurationMs, SYNC_POLL_DEFAULTS.PREDICTIONS_MAX_DURATION_MS);
    assert.equal(captured.maxDurationMs, 90 * 60 * 1000);
    // The ~150 s inactivity timeout stays the dead-job detector.
    assert.equal(captured.inactivityTimeoutMs, 150_000);
  } finally {
    (EngineService as any).pollBackgroundJob = origPoll;
    restoreFetch();
  }
});

test('P5: client poll defaults match the server watchdogs', async () => {
  const { PREDICTION_JOB_MAX_DURATION_MS, FULL_SYNC_MAX_DURATION_MS }: any =
    await import('./syncJobService.js');
  assert.equal(SYNC_POLL_DEFAULTS.PREDICTIONS_MAX_DURATION_MS, PREDICTION_JOB_MAX_DURATION_MS);
  assert.equal(SYNC_POLL_DEFAULTS.FULL_SYNC_MAX_DURATION_MS, FULL_SYNC_MAX_DURATION_MS);
});
