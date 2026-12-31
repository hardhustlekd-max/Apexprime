import test from 'node:test';
import assert from 'node:assert/strict';
import { pollBackgroundSyncJob } from './engineSyncHelpers.js';

// Focus-shift fix, part 2: the 120s inactivity-cancel clock must not fire
// while the tab is hidden. Background-tab polls are throttled to ~1/min by
// the browser, so hidden time must not count toward the stall cancel —
// mirroring how the connection-lost (TRANSIENT_ERROR) path already pauses
// the clock by resetting lastActivityAt.

type MutableDocumentStub = {
  hidden: boolean;
  visibilityState: string;
  addEventListener: () => void;
  removeEventListener: () => void;
};

const docStub: MutableDocumentStub = {
  hidden: false,
  visibilityState: 'visible',
  addEventListener: () => {},
  removeEventListener: () => {},
};

function installDocumentStub(): () => void {
  const prev = (globalThis as any).document;
  (globalThis as any).document = docStub;
  return () => {
    if (prev === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prev;
  };
}

function frozenJob() {
  return {
    id: 'job-focus-1',
    status: 'RUNNING',
    progress: 10,
    stepIndex: 1,
    totalSteps: 3,
    matchesCount: 0,
    upcomingCount: 0,
    predictionsCount: 0,
    historicalPredictionsCount: 0,
    livePredictionsCount: 0,
    startTime: Date.now(),
    // Fixed lastUpdatedAt + fixed progress/step: the signature never changes,
    // so the inactivity clock is the only thing that can cancel this job.
    lastUpdatedAt: 1000,
    currentStep: 'Syncing',
  };
}

function installFetchStub(job: ReturnType<typeof frozenJob>): () => void {
  const prevFetch = (globalThis as any).fetch;
  (globalThis as any).fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify({ success: true, job }),
  });
  return () => {
    (globalThis as any).fetch = prevFetch;
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('inactivity cancel fires while visible when progress is frozen', async () => {
  const restoreDoc = installDocumentStub();
  const restoreFetch = installFetchStub(frozenJob());
  docStub.hidden = false;
  docStub.visibilityState = 'visible';
  try {
    let cancelCalls = 0;
    const cancelFn = async () => {
      cancelCalls++;
      return true;
    };
    const result = await pollBackgroundSyncJob('job-focus-1', cancelFn, {
      pollIntervalMs: 10,
      inactivityTimeoutMs: 100,
      maxDurationMs: 60_000,
    });
    assert.equal(cancelCalls, 1);
    assert.match(result.error ?? '', /stalled/);
    assert.equal(result.success, false);
  } finally {
    restoreFetch();
    restoreDoc();
  }
});

test('inactivity cancel does NOT fire while the tab is hidden', async () => {
  const restoreDoc = installDocumentStub();
  const restoreFetch = installFetchStub(frozenJob());
  docStub.hidden = true;
  docStub.visibilityState = 'hidden';
  try {
    let cancelCalls = 0;
    const cancelFn = async () => {
      cancelCalls++;
      return true;
    };
    const controller = new AbortController();
    const done = pollBackgroundSyncJob('job-focus-1', cancelFn, {
      pollIntervalMs: 10,
      inactivityTimeoutMs: 100,
      maxDurationMs: 60_000,
      signal: controller.signal,
    });
    // 350ms hidden = 3.5x the 100ms inactivity budget: the old code cancels
    // here; the fix must not.
    await sleep(350);
    assert.equal(cancelCalls, 0, 'job must not be cancelled while the tab is hidden');
    controller.abort();
    const result = await done;
    assert.equal(result.cancelled, true);
    assert.equal(cancelCalls, 0);
  } finally {
    restoreFetch();
    restoreDoc();
  }
});

test('inactivity cancel resumes once the tab becomes visible again', async () => {
  const restoreDoc = installDocumentStub();
  const restoreFetch = installFetchStub(frozenJob());
  docStub.hidden = true;
  docStub.visibilityState = 'hidden';
  try {
    let cancelCalls = 0;
    const cancelFn = async () => {
      cancelCalls++;
      return true;
    };
    const promise = pollBackgroundSyncJob('job-focus-1', cancelFn, {
      pollIntervalMs: 10,
      inactivityTimeoutMs: 100,
      maxDurationMs: 60_000,
    });
    // Hidden for 250ms: no cancel must happen.
    await sleep(250);
    assert.equal(cancelCalls, 0);
    // Visible again with progress still frozen: the clock restarts and the
    // cancel must fire within ~100ms of visible time.
    docStub.hidden = false;
    docStub.visibilityState = 'visible';
    const result = await promise;
    assert.equal(cancelCalls, 1);
    assert.match(result.error ?? '', /stalled/);
  } finally {
    restoreFetch();
    restoreDoc();
  }
});
