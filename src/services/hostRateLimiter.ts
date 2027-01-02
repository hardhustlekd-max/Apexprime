/**
 * HOST RATE LIMITER — per-host pacing for all outbound scraping.
 *
 * Industry-standard stack (see research report
 * `~/workspace/research_notes/scraping-safety-industry-standards-20261231-1246/report.md`
 * §1 — Scrapy AutoThrottle, Proxynet, AWS full-jitter backoff, RFC 6585
 * (429), RFC 9110 §10.2.3 (Retry-After)):
 *
 *   - Fixed interval 1 request/second per hostname + 0–30% jitter that
 *     only LENGTHENS the interval, never shortens it.
 *   - Concurrency 2 per hostname (a delay alone is useless if N workers
 *     each obey it — one limiter per hostname, shared by all lanes).
 *   - Full-jitter exponential backoff on retryable failures:
 *     sleep = random(0, min(cap, base × 2^attempt)), base 1 s, cap 30 s,
 *     max 5 attempts. Retryable: 408, 429, 500, 502, 503, 504 + network
 *     errors. Never retry as if transient: 400, 401, 403, 422 — a 403 is
 *     a verdict, not a delay.
 *   - Retry-After honoured (delay-seconds or HTTP-date, never earlier
 *     than it). If it exceeds 600 s the job is DEFERRED instead of
 *     sleeping in the worker: HostDeferredError is thrown and the
 *     calling lane stops (its remaining work is retried on the next sync).
 *   - A 429 pauses the WHOLE host (every worker for that domain), not
 *     just the failed request.
 *   - Activity reporting: every granted slot, every released slot
 *     (fetch finished) and every <=10 s slice of a long wait fires the
 *     onActivity callback. The sync job registers its heartbeat there,
 *     so a long paced lane can never look stalled to the 120 s
 *     inactivity watchdog (SYNC STALL 120s, 2026-12-31).
 *
 * CRITICAL — pacing is a RATE, not a cap. Nothing is skipped, truncated
 * or dropped because of pacing: every fixture is still attempted, just
 * at a paced rate. The only early exit is a server-demanded deferral
 * (Retry-After > 600 s). If pacing makes a lane run past the 90-min job
 * watchdog, the job still aborts on the watchdog as before — the resume
 * mechanism (fresh clock, resume at the interrupted stage) is what
 * completes it.
 *
 * One instance per hostname, shared by all workers in the process:
 * the module-level `sharedHostRateLimiter` is what the scraping lanes
 * use. The class is exported so tests can build isolated instances with
 * a virtual clock (no real sleeps).
 */

export const HOST_PACING_INTERVAL_MS = 1000;
export const HOST_PACING_JITTER_MAX = 0.3; // +0–30%, lengthens only
export const HOST_MAX_CONCURRENCY = 2;
export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_CAP_MS = 30_000;
export const BACKOFF_MAX_ATTEMPTS = 5; // total attempts per request
export const RETRY_AFTER_DEFER_MS = 600_000; // >600 s → defer the job
/**
 * Long pacer waits are reported at least this often (10 s): a paced lane
 * that sleeps out a Retry-After / host pause / backoff must never look
 * stalled to the 120 s inactivity watchdog (see SYNC STALL 120s,
 * 2026-12-31 — Stage 2's archive crawl went 120 s silent and the job
 * was killed mid-crawl). 10 s is far inside the 120 s window and far
 * outside any real fetch cadence, so ticks are cheap.
 */
export const ACTIVITY_TICK_MS = 10_000;

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUSES.has(status);
}

export interface HostRequestStats {
  requests: number;
  rateLimited429: number;
}

/** Hostname for a URL; falls back to the raw string when unparseable. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/**
 * Parse a Retry-After header value (delay-seconds or HTTP-date) into a
 * millisecond delay from `nowMs`. Returns null when absent/invalid.
 * RFC 9110 §10.2.3 — never schedule a retry earlier than it.
 */
export function parseRetryAfter(value: string | null | undefined, nowMs = Date.now()): number | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  if (trimmed === '') return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0 && /^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.floor(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - nowMs);
  return null;
}

/** AWS full-jitter backoff: sleep = random(0, min(cap, base × 2^attempt)). */
export function fullJitterBackoffMs(
  attempt: number,
  baseMs = BACKOFF_BASE_MS,
  capMs = BACKOFF_CAP_MS,
  random: () => number = Math.random
): number {
  const ceiling = Math.min(capMs, baseMs * Math.pow(2, Math.max(0, attempt)));
  return random() * ceiling;
}

function abortError(): Error {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface HostRateLimiterOptions {
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  intervalMs?: number;
  jitterMax?: number;
  maxConcurrency?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  maxAttempts?: number;
  deferAfterMs?: number;
  /**
   * Fired on paced activity: every completed fetch attempt, every
   * granted slot, and at least every ACTIVITY_TICK_MS during a long
   * wait. The sync job registers its heartbeat here so a paced lane
   * can never look stalled. Must be cheap; a throwing listener is
   * swallowed and never breaks pacing.
   */
  onActivity?: () => void;
}

interface HostState {
  nextAllowedAt: number;
  inFlight: number;
  pausedUntil: number;
  waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }>;
}

/**
 * Thrown when a host demands a pause longer than RETRY_AFTER_DEFER_MS
 * (Retry-After > 600 s): the caller must defer the job/lane, not sleep
 * in the worker. Carries the host and the demanded pause so the caller
 * can log it and the next sync can retry after it lifts.
 */
export class HostDeferredError extends Error {
  readonly host: string;
  readonly retryAfterMs: number;
  constructor(host: string, retryAfterMs: number) {
    super(`Host ${host} deferred: Retry-After ${Math.round(retryAfterMs / 1000)}s exceeds the 600s defer threshold`);
    this.name = 'HostDeferredError';
    this.host = host;
    this.retryAfterMs = retryAfterMs;
  }
}

export type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

export class HostRateLimiter {
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly intervalMs: number;
  private readonly jitterMax: number;
  private readonly maxConcurrency: number;
  private readonly backoffBaseMs: number;
  private readonly backoffCapMs: number;
  readonly maxAttempts: number;
  private readonly deferAfterMs: number;
  private onActivity: (() => void) | null;
  private readonly hosts = new Map<string, HostState>();
  /**
   * PHASE 1 COUNTERS (2027-01-02): per-host request starts + 429
   * responses, for the sync log (FULL_SYNC_SPEED_ANALYSIS.md §9 item
   * 4). Counted here, at the one choke point every paced fetch goes
   * through: `acquire()` grants one slot per request start (a
   * pacedFetch retry re-acquires, so it counts as the new request it
   * is; Melbet's raw fetch acquires directly, so it counts too).
   * 429s are counted where a 429 response is observed — pacedFetch's
   * 429 branch, and noteRateLimited (Melbet's raw path, which calls
   * it on every 429). Counters only: no pacing change, no new
   * requests. Read via getRequestStats(); SyncJobService snapshots
   * and diffs per lane. Never reset implicitly — a snapshot/diff is
   * always relative, so other consumers are unaffected.
   */
  private readonly requestStats = new Map<string, HostRequestStats>();

  constructor(options: HostRateLimiterOptions = {}) {
    this.nowFn = options.now ?? Date.now;
    this.sleepFn = options.sleep ?? defaultSleep;
    this.randomFn = options.random ?? Math.random;
    this.intervalMs = options.intervalMs ?? HOST_PACING_INTERVAL_MS;
    this.jitterMax = options.jitterMax ?? HOST_PACING_JITTER_MAX;
    this.maxConcurrency = options.maxConcurrency ?? HOST_MAX_CONCURRENCY;
    this.backoffBaseMs = options.backoffBaseMs ?? BACKOFF_BASE_MS;
    this.backoffCapMs = options.backoffCapMs ?? BACKOFF_CAP_MS;
    this.maxAttempts = options.maxAttempts ?? BACKOFF_MAX_ATTEMPTS;
    this.deferAfterMs = options.deferAfterMs ?? RETRY_AFTER_DEFER_MS;
    this.onActivity = options.onActivity ?? null;
  }

  /**
   * Register (or clear with null) the activity callback — see the
   * onActivity option. The sync job installs its heartbeat here while
   * a job runs and clears it when the job ends.
   */
  setActivityListener(fn: (() => void) | null): void {
    this.onActivity = fn;
  }

  /** Fire the activity callback; a throwing listener never breaks pacing. */
  private notifyActivity(): void {
    const fn = this.onActivity;
    if (!fn) return;
    try {
      fn();
    } catch {
      // A heartbeat must never break pacing.
    }
  }

  /**
   * Sleep in slices of at most ACTIVITY_TICK_MS, reporting activity
   * after each slice — a long Retry-After / host-pause / backoff wait
   * ticks the job heartbeat every <=10 s instead of going silent for
   * minutes. Sleeps shorter than the tick stay a single sleep (the
   * existing sleep-duration assertions in the tests still hold).
   */
  private async sleepWithActivity(ms: number, signal?: AbortSignal): Promise<void> {
    let remaining = ms;
    while (remaining > 0) {
      throwIfAborted(signal);
      const chunk = Math.min(remaining, ACTIVITY_TICK_MS);
      await this.sleep(chunk, signal);
      remaining -= chunk;
      this.notifyActivity();
    }
  }

  private hostState(host: string): HostState {
    let state = this.hosts.get(host);
    if (!state) {
      state = { nextAllowedAt: 0, inFlight: 0, pausedUntil: 0, waiters: [] };
      this.hosts.set(host, state);
    }
    return state;
  }

  private now(): number {
    return this.nowFn();
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return this.sleepFn(ms, signal);
  }

  private backoffMs(attempt: number): number {
    return fullJitterBackoffMs(attempt, this.backoffBaseMs, this.backoffCapMs, this.randomFn);
  }

  /** Milliseconds remaining on this host's 429 pause (0 when not paused). */
  getPauseRemainingMs(url: string): number {
    const state = this.hosts.get(hostOf(url));
    if (!state) return 0;
    return Math.max(0, state.pausedUntil - this.now());
  }

  /** Pause a host until `untilMs` (whole-host pause — every worker). */
  pauseHost(url: string, untilMs: number): void {
    const state = this.hostState(hostOf(url));
    state.pausedUntil = Math.max(state.pausedUntil, untilMs);
  }

  /** Record a 429 on a host: pause it for `retryAfterMs` (or a backoff). */
  noteRateLimited(url: string, retryAfterMs?: number): void {
    const pauseMs = retryAfterMs ?? this.backoffMs(0);
    this.pauseHost(url, this.now() + pauseMs);
    // PHASE 1 COUNTERS: Melbet's raw fetch path observes its 429s
    // here (pacedFetch counts its own 429s in its 429 branch below,
    // so a response is never counted twice).
    this.record429(hostOf(url));
  }

  /** Per-host request/429 counters (PHASE 1, see requestStats). */
  private recordRequest(host: string): void {
    const s = this.requestStats.get(host) ?? { requests: 0, rateLimited429: 0 };
    s.requests += 1;
    this.requestStats.set(host, s);
  }

  private record429(host: string): void {
    const s = this.requestStats.get(host) ?? { requests: 0, rateLimited429: 0 };
    s.rateLimited429 += 1;
    this.requestStats.set(host, s);
  }

  /** Deep copy of the per-host request/429 counts so far. */
  getRequestStats(): Record<string, HostRequestStats> {
    const out: Record<string, HostRequestStats> = {};
    for (const [host, s] of this.requestStats) out[host] = { requests: s.requests, rateLimited429: s.rateLimited429 };
    return out;
  }

  /** Clear all per-host state (tests; also safe to call at job start). */
  reset(): void {
    this.hosts.clear();
  }

  /**
   * Wait for this host's turn, then reserve a concurrency slot.
   * Returns a release function the caller MUST call (in finally).
   * Throws HostDeferredError when the host is paused with more than
   * deferAfterMs remaining, and AbortError when `signal` aborts.
   */
  async acquire(url: string, signal?: AbortSignal): Promise<() => void> {
    const state = this.hostState(hostOf(url));

    // 1. Whole-host 429 pause: wait it out when short, defer when long.
    // The wait reports activity at least every ACTIVITY_TICK_MS so a
    // long server-demanded pause never looks like a stalled job.
    for (;;) {
      throwIfAborted(signal);
      const remaining = state.pausedUntil - this.now();
      if (remaining <= 0) break;
      if (remaining > this.deferAfterMs) {
        throw new HostDeferredError(hostOf(url), remaining);
      }
      await this.sleepWithActivity(remaining, signal);
    }

    // 2. Fixed-interval spacing: request STARTS are ≥ interval apart
    // per host (re-checked after each sleep — another acquirer may have
    // pushed nextAllowedAt further).
    for (;;) {
      throwIfAborted(signal);
      const delay = state.nextAllowedAt - this.now();
      if (delay <= 0) break;
      await this.sleepWithActivity(delay, signal);
    }

    // 3. Concurrency slot (max 2 in flight per host).
    for (;;) {
      throwIfAborted(signal);
      if (state.inFlight < this.maxConcurrency) break;
      await new Promise<void>((resolve, reject) => {
        const waiter = { resolve, reject };
        const onAbort = () => {
          const idx = state.waiters.indexOf(waiter);
          if (idx >= 0) state.waiters.splice(idx, 1);
          reject(abortError());
        };
        if (signal?.aborted) {
          reject(abortError());
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        state.waiters.push({
          resolve: () => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          },
          reject: (err: unknown) => {
            signal?.removeEventListener('abort', onAbort);
            reject(err);
          },
        });
      });
    }

    // Reserve the start slot NOW: spacing is measured between starts,
    // so a slow request does not let the next one start early.
    const startAt = this.now();
    state.nextAllowedAt =
      Math.max(state.nextAllowedAt, startAt) + this.intervalMs * (1 + this.randomFn() * this.jitterMax);
    state.inFlight += 1;
    // PHASE 1 COUNTERS: one granted slot = one request start.
    this.recordRequest(hostOf(url));
    // A granted slot is paced activity (a request is about to start).
    this.notifyActivity();

    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.inFlight -= 1;
      // Releasing the slot means the request finished — paced activity.
      // (Melbet's raw fetch goes through acquire/release directly, so
      // this is its fetch-completion tick.)
      this.notifyActivity();
      const next = state.waiters.shift();
      if (next) next.resolve();
    };
  }

  /**
   * One paced, retried fetch. Acquires a per-host slot per attempt,
   * retries retryable statuses / network errors with full-jitter
   * backoff, honours Retry-After, and pauses the whole host on 429.
   * Non-retryable responses (incl. 403) are returned as-is — the
   * caller decides. After the last attempt the last response is
   * returned (statuses) or the last error thrown (network). A
   * server-demanded pause > deferAfterMs throws HostDeferredError.
   */
  async pacedFetch(
    url: string,
    init: RequestInit = {},
    opts: { fetchImpl?: FetchImpl; maxAttempts?: number; signal?: AbortSignal } = {}
  ): Promise<Response> {
    const fetchImpl = opts.fetchImpl ?? fetch;
    const maxAttempts = opts.maxAttempts ?? this.maxAttempts;
    const signal = opts.signal ?? (init.signal as AbortSignal | undefined);
    let lastResponse: Response | null = null;
    let lastError: unknown = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      throwIfAborted(signal);
      const release = await this.acquire(url, signal);
      try {
        const res = await fetchImpl(url, init);
        lastResponse = res;
        if (res.status === 429) {
          // PHASE 1 COUNTERS: one 429 response observed on this host.
          this.record429(hostOf(url));
          const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'), this.now());
          if (retryAfterMs !== null && retryAfterMs > this.deferAfterMs) {
            this.pauseHost(url, this.now() + retryAfterMs);
            throw new HostDeferredError(hostOf(url), retryAfterMs);
          }
          // Pause the WHOLE host, then retry slower (never earlier than
          // Retry-After when the server gave one).
          this.pauseHost(url, this.now() + (retryAfterMs ?? this.backoffMs(attempt)));
          if (attempt + 1 < maxAttempts) {
            const waitMs = Math.max(retryAfterMs ?? 0, this.backoffMs(attempt));
            await this.sleepWithActivity(waitMs, signal);
            continue;
          }
          return res;
        }
        if (isRetryableStatus(res.status)) {
          if (attempt + 1 < maxAttempts) {
            await this.sleepWithActivity(this.backoffMs(attempt), signal);
            continue;
          }
          return res;
        }
        return res;
      } catch (err) {
        if (err instanceof HostDeferredError) throw err;
        // A caller timeout/abort is not a retryable failure: the signal
        // is already aborted, so a retry would throw immediately.
        throwIfAborted(signal);
        lastError = err;
        if (attempt + 1 < maxAttempts) {
          await this.sleepWithActivity(this.backoffMs(attempt), signal);
          continue;
        }
        throw err;
      } finally {
        release();
      }
    }

    if (lastResponse) return lastResponse;
    throw lastError ?? new Error(`pacedFetch failed for ${url}`);
  }
}

/**
 * The process-wide limiter every scraping lane shares — one limiter per
 * hostname, shared by all workers (Flashscore, Melbet, ESPN, shots,
 * live scores, hydration, standalone job).
 */
export const sharedHostRateLimiter = new HostRateLimiter();

/** pacedFetch against the shared process-wide limiter. */
export function pacedFetch(
  url: string,
  init: RequestInit = {},
  opts: { fetchImpl?: FetchImpl; maxAttempts?: number; signal?: AbortSignal } = {}
): Promise<Response> {
  return sharedHostRateLimiter.pacedFetch(url, init, opts);
}
