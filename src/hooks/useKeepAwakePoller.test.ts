import test from 'node:test';
import assert from 'node:assert/strict';
import { runKeepAwakePoller, KEEP_AWAKE_INTERVAL_MS } from './useKeepAwakePoller.js';

// Focus-shift fix, part 1: the keep-awake poller must keep pinging
// /api/health while the tab is hidden, so Railway Free does not sleep the
// server mid-sync 5–10 min after focus shifts. The poller is driven by a
// plain interval (runKeepAwakePoller), deliberately NOT by
// useVisibilityPausedInterval — that shared hook destroys its interval on
// hide, which is correct for the live loop but fatal for a keep-awake ping.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function installHiddenDocument(): () => void {
  const prev = (globalThis as any).document;
  (globalThis as any).document = {
    hidden: true,
    visibilityState: 'hidden',
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return () => {
    if (prev === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prev;
  };
}

test('keep-awake interval is 4 minutes', () => {
  assert.equal(KEEP_AWAKE_INTERVAL_MS, 4 * 60 * 1000);
});

test('poller still pings while the tab is hidden', async () => {
  const restoreDoc = installHiddenDocument();
  try {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return { ok: true } as any;
    };
    const stop = runKeepAwakePoller({
      isOnline: () => true,
      intervalMs: 15,
      timeoutMs: 1000,
      fetchImpl: fetchImpl as any,
    });
    await sleep(75);
    stop();
    assert.ok(calls >= 2, `expected pings while hidden, got ${calls}`);
  } finally {
    restoreDoc();
  }
});

test('poller does not ping while offline', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return { ok: true } as any;
  };
  const stop = runKeepAwakePoller({
    isOnline: () => false,
    intervalMs: 15,
    timeoutMs: 1000,
    fetchImpl: fetchImpl as any,
  });
  await sleep(60);
  stop();
  assert.equal(calls, 0);
});

test('poller never has more than one ping in flight', async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetchImpl = async () => {
    calls++;
    await gate;
    return { ok: true } as any;
  };
  const stop = runKeepAwakePoller({
    isOnline: () => true,
    intervalMs: 15,
    timeoutMs: 5000,
    fetchImpl: fetchImpl as any,
  });
  // First ping starts and never resolves; ticks at 15/30/45ms must be skipped.
  await sleep(60);
  assert.equal(calls, 1, 'only one ping may be in flight at a time');
  release();
  await sleep(30);
  stop();
});

test('stop() halts the interval and aborts any in-flight ping', async () => {
  let calls = 0;
  let aborted = false;
  const fetchImpl = async (_url: string, init?: { signal?: AbortSignal }) => {
    calls++;
    init?.signal?.addEventListener('abort', () => {
      aborted = true;
    });
    await sleep(200);
    return { ok: true } as any;
  };
  const stop = runKeepAwakePoller({
    isOnline: () => true,
    intervalMs: 15,
    timeoutMs: 5000,
    fetchImpl: fetchImpl as any,
  });
  await sleep(30);
  assert.equal(calls, 1);
  stop();
  assert.equal(aborted, true);
  await sleep(50);
  assert.equal(calls, 1, 'no further pings after stop()');
});
