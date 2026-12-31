import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HostRateLimiter,
  HostDeferredError,
  parseRetryAfter,
  fullJitterBackoffMs,
  HOST_PACING_INTERVAL_MS,
  BACKOFF_BASE_MS,
  BACKOFF_CAP_MS,
  RETRY_AFTER_DEFER_MS,
} from './hostRateLimiter.js';

// PER-HOST PACING (2026-12-31) — research report §1: fixed interval
// 1 req/s/host + 0–30% jitter (lengthens only), concurrency 2/host,
// full-jitter exponential backoff (base 1 s, cap 30 s, max 5 attempts),
// Retry-After honoured (seconds + HTTP-date; >600 s defers the job),
// a 429 pauses the WHOLE host. Tests use a virtual clock — no real
// sleeps, no network: fetch is fully stubbed.

function abortErr(): Error {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  return e;
}

interface Clock {
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  sleeps: number[];
  advanceToNext: () => boolean;
  advanceBy: (ms: number) => void;
  pending: () => number;
}

function createClock(): Clock {
  let nowMs = 0;
  const sleeps: number[] = [];
  const pending: Array<{ at: number; resolve: () => void; reject: (e: unknown) => void }> = [];
  const sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
    sleeps.push(ms);
    if (signal?.aborted) return Promise.reject(abortErr());
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const entry = { at: nowMs + ms, resolve, reject };
      const onAbort = () => {
        const idx = pending.indexOf(entry);
        if (idx >= 0) pending.splice(idx, 1);
        reject(abortErr());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const wrappedResolve = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      pending.push({ at: entry.at, resolve: wrappedResolve, reject });
    });
  };
  const advanceToNext = (): boolean => {
    if (pending.length === 0) return false;
    const nextAt = Math.min(...pending.map((p) => p.at));
    nowMs = nextAt;
    const due = pending.filter((p) => p.at <= nowMs);
    for (const p of due) {
      const idx = pending.indexOf(p);
      if (idx >= 0) pending.splice(idx, 1);
    }
    for (const p of due) p.resolve();
    return true;
  };
  const advanceBy = (ms: number): void => {
    nowMs += ms;
    const due = pending.filter((p) => p.at <= nowMs);
    for (const p of due) {
      const idx = pending.indexOf(p);
      if (idx >= 0) pending.splice(idx, 1);
    }
    for (const p of due) p.resolve();
  };
  return { now: () => nowMs, sleep, sleeps, advanceToNext, advanceBy, pending: () => pending.length };
}

/** Drive the virtual clock until `promise` settles (or fail loudly). */
async function runClocked<T>(promise: Promise<T>, clock: Clock): Promise<T> {
  let done = false;
  let value: T | undefined;
  let error: unknown;
  let hasError = false;
  promise.then(
    (v) => {
      done = true;
      value = v;
    },
    (e) => {
      done = true;
      hasError = true;
      error = e;
    }
  );
  let idle = 0;
  for (let i = 0; i < 5000 && !done; i++) {
    await Promise.resolve();
    await Promise.resolve();
    if (done) break;
    if (clock.advanceToNext()) {
      idle = 0;
      continue;
    }
    // No timers pending: the promise may still be mid-microtask-chain
    // (e.g. fetch resolved, backoff sleep not yet scheduled). Only fail
    // after sustained idleness, not on the first empty window.
    idle++;
    if (idle > 200) {
      throw new Error('deadlock: promise pending with no timers scheduled');
    }
  }
  assert.ok(done, 'promise did not settle with the virtual clock');
  if (hasError) throw error;
  return value as T;
}

/** Advance the virtual clock by small steps (NOT to the next timer):
 * used for "must not settle yet" assertions — jumping to the next timer
 * would fire the very sleep the test needs to stay pending. */
async function tick(clock: Clock, stepMs = 100, rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    await Promise.resolve();
    clock.advanceBy(stepMs);
    await Promise.resolve();
    await Promise.resolve();
  }
}

function track<T>(promise: Promise<T>): { settled: () => boolean; value: () => T | undefined; error: () => unknown } {
  let done = false;
  let value: T | undefined;
  let error: unknown;
  promise.then(
    (v) => {
      done = true;
      value = v;
    },
    (e) => {
      done = true;
      error = e;
    }
  );
  return { settled: () => done, value: () => value, error: () => error };
}

function okResponse(body = '{}'): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}

function statusResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response('', { status, headers });
}

test('parseRetryAfter: seconds, HTTP-date, invalid', () => {
  const now = Date.now();
  assert.equal(parseRetryAfter('120', now), 120_000);
  assert.equal(parseRetryAfter('0', now), 0);
  assert.equal(parseRetryAfter(null, now), null);
  assert.equal(parseRetryAfter('', now), null);
  assert.equal(parseRetryAfter('garbage', now), null);
  const date = new Date(now + 8000).toUTCString();
  const parsed = parseRetryAfter(date, now);
  assert.ok(parsed !== null && parsed >= 7000 && parsed <= 8000, `HTTP-date parsed to ${parsed}`);
  // A past date is already due, never negative.
  assert.equal(parseRetryAfter(new Date(now - 5000).toUTCString(), now), 0);
});

test('fullJitterBackoffMs: random(0, min(cap, base x 2^attempt))', () => {
  assert.equal(fullJitterBackoffMs(0, BACKOFF_BASE_MS, BACKOFF_CAP_MS, () => 1), 1000);
  assert.equal(fullJitterBackoffMs(1, BACKOFF_BASE_MS, BACKOFF_CAP_MS, () => 1), 2000);
  assert.equal(fullJitterBackoffMs(4, BACKOFF_BASE_MS, BACKOFF_CAP_MS, () => 1), 16000);
  assert.equal(fullJitterBackoffMs(10, BACKOFF_BASE_MS, BACKOFF_CAP_MS, () => 1), BACKOFF_CAP_MS);
  assert.equal(fullJitterBackoffMs(0, BACKOFF_BASE_MS, BACKOFF_CAP_MS, () => 0), 0);
  assert.equal(fullJitterBackoffMs(2, BACKOFF_BASE_MS, BACKOFF_CAP_MS, () => 0.5), 2000);
});

test('interval pacing: same-host request starts are spaced >= 1s apart', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 0 });
  const url = 'https://www.flashscore.com/x/feed/dc_1_1';

  const release1 = await runClocked(limiter.acquire(url), clock);
  assert.equal(clock.now(), 0, 'first acquire is immediate');
  const release2p = limiter.acquire(url);
  const t2 = track(release2p);
  await tick(clock); // 500ms of virtual time — still inside the 1s interval
  assert.equal(t2.settled(), false, 'second acquire must wait for the interval');
  assert.ok(clock.sleeps.includes(1000), `expected a 1000ms interval sleep, got ${clock.sleeps}`);
  const release2 = await runClocked(release2p, clock);
  assert.ok(clock.now() >= HOST_PACING_INTERVAL_MS, `second start at ${clock.now()}ms`);
  release1();
  release2();
});

test('jitter only lengthens the interval (random=1 -> 1300ms)', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 1 });
  const url = 'https://melbet.com/service-api/LineFeed/Get1x2_VZip';
  const release1 = await runClocked(limiter.acquire(url), clock);
  const release2 = await runClocked(limiter.acquire(url), clock);
  assert.equal(clock.now(), 1300, `interval with max jitter is 1300ms, got ${clock.now()}ms`);
  release1();
  release2();
});

test('different hosts are paced independently', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 0 });
  const a = await runClocked(limiter.acquire('https://www.flashscore.com/x/feed/a'), clock);
  const b = await runClocked(limiter.acquire('https://melbet.com/service-api/x'), clock);
  assert.equal(clock.now(), 0, 'second host does not wait on the first host');
  const c = await runClocked(limiter.acquire('https://site.api.espn.com/apis/x'), clock);
  assert.equal(clock.now(), 0, 'third host does not wait either');
  a();
  b();
  c();
});

test('concurrency 2 per host: third acquire waits for a release', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 0 });
  const url = 'https://www.flashscore.com/x/feed/dc_1_1';
  const r1 = await runClocked(limiter.acquire(url), clock);
  const r2 = await runClocked(limiter.acquire(url), clock);
  const third = track(limiter.acquire(url));
  await tick(clock, 100, 10); // 1000ms: interval passes, but no slot frees
  assert.equal(third.settled(), false, 'third acquire must wait while 2 are in flight');
  r1();
  const r3 = await runClocked(
    (async () => {
      // re-drive: the tracked promise is the same one
      while (!third.settled()) {
        await tick(clock, 100, 5);
      }
      return third.value()!;
    })(),
    clock
  );
  assert.ok(third.settled(), 'third acquire settles after a release');
  r2();
  r3();
});

test('backoff on 429: retries with increasing jittered delays, then succeeds', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 1 });
  const calls: number[] = [];
  let n = 0;
  const fetchImpl = async (): Promise<Response> => {
    calls.push(clock.now());
    n++;
    if (n <= 2) return statusResponse(429);
    return okResponse();
  };
  const res = await runClocked(
    limiter.pacedFetch('https://melbet.com/service-api/x', {}, { fetchImpl }),
    clock
  );
  assert.equal(res.status, 200);
  assert.equal(n, 3, 'fetched 3 times (2x 429 then 200)');
  // random=1: backoff(0)=1000, backoff(1)=2000 (pause + retry sleep share
  // the same value, so the clock advances by each backoff once).
  assert.ok(clock.sleeps.includes(1000), `sleeps should include 1000ms backoff: ${clock.sleeps}`);
  assert.ok(clock.sleeps.includes(2000), `sleeps should include 2000ms backoff: ${clock.sleeps}`);
  assert.ok(calls[1]! >= 1000 && calls[2]! >= 3000, `retry times ${calls}`);
});

test('max attempts respected: 503 fetched exactly maxAttempts times', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 1 });
  let n = 0;
  const fetchImpl = async (): Promise<Response> => {
    n++;
    return statusResponse(503);
  };
  const res = await runClocked(
    limiter.pacedFetch('https://www.flashscore.com/x/feed/a', {}, { fetchImpl, maxAttempts: 3 }),
    clock
  );
  assert.equal(res.status, 503, 'last 503 is returned after attempts are exhausted');
  assert.equal(n, 3, 'fetched exactly 3 times');
});

test('network errors are retried, then the last error is thrown', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 1 });
  let n = 0;
  const fetchImpl = async (): Promise<Response> => {
    n++;
    throw new Error('connection reset');
  };
  await assert.rejects(
    runClocked(limiter.pacedFetch('https://melbet.com/service-api/x', {}, { fetchImpl, maxAttempts: 3 }), clock),
    /connection reset/
  );
  assert.equal(n, 3, 'network error retried up to maxAttempts');
});

test('403 is a verdict, not a delay: returned immediately, no retry', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 1 });
  let n = 0;
  const fetchImpl = async (): Promise<Response> => {
    n++;
    return statusResponse(403);
  };
  const res = await runClocked(
    limiter.pacedFetch('https://site.api.espn.com/apis/x', {}, { fetchImpl }),
    clock
  );
  assert.equal(res.status, 403);
  assert.equal(n, 1, '403 fetched exactly once');
  assert.deepEqual(clock.sleeps, [], 'no backoff sleep for a 403');
});

test('Retry-After (seconds) is honoured: retry never earlier than it', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 1 });
  const calls: number[] = [];
  let n = 0;
  const fetchImpl = async (): Promise<Response> => {
    calls.push(clock.now());
    n++;
    if (n === 1) return statusResponse(429, { 'retry-after': '5' });
    return okResponse();
  };
  const res = await runClocked(
    limiter.pacedFetch('https://melbet.com/service-api/x', {}, { fetchImpl }),
    clock
  );
  assert.equal(res.status, 200);
  assert.equal(n, 2);
  assert.ok(calls[1]! >= 5000, `retry at ${calls[1]}ms must be >= Retry-After 5000ms`);
  assert.ok(clock.sleeps.includes(5000), `sleeps should include the 5000ms Retry-After: ${clock.sleeps}`);
});

test('Retry-After (HTTP-date) is honoured', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 1 });
  const calls: number[] = [];
  let n = 0;
  const fetchImpl = async (): Promise<Response> => {
    calls.push(clock.now());
    n++;
    if (n === 1) {
      return statusResponse(429, { 'retry-after': new Date(clock.now() + 8000).toUTCString() });
    }
    return okResponse();
  };
  const res = await runClocked(
    limiter.pacedFetch('https://www.flashscore.com/x/feed/a', {}, { fetchImpl }),
    clock
  );
  assert.equal(res.status, 200);
  assert.ok(calls[1]! >= 8000, `retry at ${calls[1]}ms must be >= HTTP-date Retry-After 8000ms`);
});

test('Retry-After > 600s defers: HostDeferredError, fetched once, host paused', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 1 });
  let n = 0;
  const fetchImpl = async (): Promise<Response> => {
    n++;
    return statusResponse(429, { 'retry-after': '601' });
  };
  const url = 'https://melbet.com/service-api/x';
  await assert.rejects(
    runClocked(limiter.pacedFetch(url, {}, { fetchImpl }), clock),
    (err: unknown) => err instanceof HostDeferredError && (err as HostDeferredError).host === 'melbet.com'
  );
  assert.equal(n, 1, 'deferred host is not retried in this run');
  assert.ok(
    limiter.getPauseRemainingMs(url) > RETRY_AFTER_DEFER_MS,
    `host stays paused past the defer threshold: ${limiter.getPauseRemainingMs(url)}ms`
  );
  // A later acquire on the same host also defers instead of sleeping.
  await assert.rejects(runClocked(limiter.acquire(url), clock), HostDeferredError);
});

test('a 429 pauses the WHOLE host: other requests to that host wait', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 1 });
  const url = 'https://www.flashscore.com/x/feed/a';
  const otherUrl = 'https://www.flashscore.com/x/feed/b';
  let n = 0;
  const fetchImpl = async (): Promise<Response> => {
    n++;
    if (n === 1) return statusResponse(429, { 'retry-after': '5' });
    return okResponse();
  };
  // First request 429s (pause 5s) then succeeds on retry.
  const first = limiter.pacedFetch(url, {}, { fetchImpl });
  await tick(clock); // 500ms in — the first request is still in backoff
  // A second request to the SAME host must not fire until the pause lifts.
  const callsBefore: number[] = [];
  const fetchImpl2 = async (): Promise<Response> => {
    callsBefore.push(clock.now());
    return okResponse();
  };
  const second = limiter.pacedFetch(otherUrl, {}, { fetchImpl: fetchImpl2 });
  const t2 = track(second);
  await tick(clock);
  assert.equal(t2.settled(), false, 'second request waits while the host is paused');
  assert.equal(callsBefore.length, 0, 'no fetch to the paused host yet');
  const res1 = await runClocked(first, clock);
  assert.equal(res1.status, 200);
  const res2 = await runClocked(second, clock);
  assert.equal(res2.status, 200);
  assert.ok(callsBefore[0]! >= 5000, `second request fired at ${callsBefore[0]}ms, after the 5s pause`);
  // A request to a DIFFERENT host is not paused by this host's 429.
  const other = await runClocked(
    limiter.pacedFetch('https://melbet.com/service-api/x', {}, { fetchImpl: fetchImpl2 }),
    clock
  );
  assert.equal(other.status, 200);
});

test('abort signal: a waiting acquire rejects instead of hanging', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 0 });
  const url = 'https://www.flashscore.com/x/feed/a';
  const r1 = await runClocked(limiter.acquire(url), clock);
  const controller = new AbortController();
  const waiting = track(limiter.acquire(url, controller.signal));
  await tick(clock); // 500ms — still inside the 1s interval
  assert.equal(waiting.settled(), false, 'second acquire waits for the interval');
  controller.abort();
  await tick(clock);
  assert.equal(waiting.settled(), true, 'abort settles the waiting acquire');
  assert.equal((waiting.error() as Error)?.name, 'AbortError');
  r1();
});

// SYNC STALL 120s (2026-12-31) — the first Full Sync after the 263158c
// push died at 137 s elapsed / 120 s inactive in Stage 2, lane-fs-sched,
// inside syncHistoricalData's archive crawl: 29 marquee leagues x (1
// archive page + up to 3 season pages) = ~116 paced requests to
// www.flashscore.com at ~1 req/s (plus 8 day feeds on the same host) =
// ~140 s of fetching with ZERO job progress/heartbeat updates, so the
// 120 s inactivity watchdog fired. The pacer must report activity — on
// every completed fetch AND at least every 10 s during a long wait — so
// a paced lane can never look stalled. These tests FAIL before the fix
// (setActivityListener does not exist yet).

test('activity listener: called when a paced fetch completes', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 0 });
  const calls: number[] = [];
  limiter.setActivityListener(() => calls.push(clock.now()));
  const res = await runClocked(
    limiter.pacedFetch('https://www.flashscore.com/x/feed/a', {}, { fetchImpl: async () => okResponse() }),
    clock
  );
  assert.equal(res.status, 200);
  assert.ok(calls.length >= 1, `activity listener should fire on a completed fetch, got ${calls.length} calls`);
});

test('activity listener: archive-crawl shape — 130 paced fetches take >120s of virtual time and the listener fires throughout', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 0 });
  const calls: number[] = [];
  limiter.setActivityListener(() => calls.push(clock.now()));
  const fetchImpl = async (): Promise<Response> => okResponse();
  for (let i = 0; i < 130; i++) {
    const res = await runClocked(
      limiter.pacedFetch('https://www.flashscore.com/x/feed/a', {}, { fetchImpl }),
      clock
    );
    assert.equal(res.status, 200);
  }
  // The crawl shape alone exceeds the 120 s inactivity window — that is
  // the live stall, reproduced in virtual time.
  assert.ok(clock.now() > 120_000, `130 paced fetches should take >120s virtual, took ${clock.now()}ms`);
  assert.ok(calls.length >= 130, `listener should fire per fetch, got ${calls.length} calls`);
  let maxGap = 0;
  for (let i = 1; i < calls.length; i++) maxGap = Math.max(maxGap, calls[i]! - calls[i - 1]!);
  assert.ok(maxGap <= 10_000, `activity ticks should be at most 10s apart, max gap ${maxGap}ms`);
});

test('activity listener: called at least every 10s during a long Retry-After wait', async () => {
  const clock = createClock();
  const limiter = new HostRateLimiter({ now: clock.now, sleep: clock.sleep, random: () => 0 });
  const calls: number[] = [];
  limiter.setActivityListener(() => calls.push(clock.now()));
  let n = 0;
  const fetchImpl = async (): Promise<Response> => {
    n++;
    if (n === 1) return statusResponse(429, { 'retry-after': '300' });
    return okResponse();
  };
  const res = await runClocked(
    limiter.pacedFetch('https://www.flashscore.com/x/feed/a', {}, { fetchImpl, maxAttempts: 2 }),
    clock
  );
  assert.equal(res.status, 200);
  assert.equal(n, 2, 'fetch retried once after the 300s Retry-After');
  assert.ok(calls.length > 1, `listener should fire repeatedly during a 300s wait, got ${calls.length} calls`);
  let maxGap = 0;
  for (let i = 1; i < calls.length; i++) maxGap = Math.max(maxGap, calls[i]! - calls[i - 1]!);
  assert.ok(maxGap <= 10_000, `activity ticks during a long wait must be at most 10s apart, max gap ${maxGap}ms`);
});
