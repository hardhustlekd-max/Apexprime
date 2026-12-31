import { useEffect } from 'react';
import { useOnlineStatus } from './useOnlineStatus.js';

/**
 * KeepAwake poller — keeps the Railway server from sleeping while the app
 * is open. Railway Free sleeps after 5–10 min idle, so this pings the
 * lightest endpoint (GET /api/health: no DB work, no fixture load) every
 * 4 minutes while the app is open and online — 15 tiny pings/hour.
 *
 * Deliberately light: one in-flight request at a time, 8 s timeout, no
 * state updates per ping (failures are only counted in a ref), no fixture
 * refetch and no cache invalidation.
 *
 * The interval is deliberately NOT visibility-paused: the whole point of
 * this poller is to keep the server awake while the app is open, and a
 * Full Sync / prediction job runs on the server, detached from the tab.
 * Pausing on hide let Railway sleep the server 5–10 min after a focus
 * shift and kill the running job mid-flight. The shared
 * useVisibilityPausedInterval hook is correct for the live loop, but
 * fatal here — so this poller drives its own plain interval instead.
 * (Desktop browsers throttle background-tab timers to ~1/min, which still
 * beats the 5–10 min sleep window. A fully frozen mobile page cannot fetch
 * at all; that case is unfixable client-side.)
 */
export const KEEP_AWAKE_INTERVAL_MS = 4 * 60 * 1000;
const KEEP_AWAKE_TIMEOUT_MS = 8_000;

export interface KeepAwakePollerOptions {
  /** Current online state, read fresh on every tick. */
  isOnline: () => boolean;
  /** Ping interval. Defaults to KEEP_AWAKE_INTERVAL_MS. */
  intervalMs?: number;
  /** Fetch implementation (injected for tests). */
  fetchImpl?: typeof fetch;
  /** Per-ping timeout. Defaults to KEEP_AWAKE_TIMEOUT_MS. */
  timeoutMs?: number;
}

/**
 * Framework-free keep-awake loop: pings GET /api/health on a plain
 * interval that keeps running while the tab is hidden. Returns a stop
 * function that clears the interval and aborts any in-flight ping.
 */
export function runKeepAwakePoller(options: KeepAwakePollerOptions): () => void {
  const intervalMs = options.intervalMs ?? KEEP_AWAKE_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? KEEP_AWAKE_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  let inFlight: AbortController | null = null;
  let failures = 0;
  let stopped = false;

  const ping = () => {
    if (stopped || !options.isOnline() || inFlight) return;
    const controller = new AbortController();
    inFlight = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    void fetchImpl('/api/health', {
      method: 'GET',
      cache: 'no-store',
      credentials: 'include',
      signal: controller.signal,
    })
      .then((res) => {
        failures = res.ok ? 0 : failures + 1;
      })
      .catch(() => {
        failures += 1;
      })
      .finally(() => {
        clearTimeout(timer);
        if (inFlight === controller) inFlight = null;
      });
  };

  const id = setInterval(ping, intervalMs);
  return () => {
    stopped = true;
    clearInterval(id);
    inFlight?.abort();
    inFlight = null;
  };
}

export function useKeepAwakePoller(enabled: boolean): void {
  const isOnline = useOnlineStatus();

  // The effect re-runs when enabled/online changes, so the interval only
  // exists while the user has keep-awake on and the device is online —
  // turning it off in Settings stops the pings, hidden or not.
  useEffect(() => {
    if (!enabled || !isOnline) return;
    return runKeepAwakePoller({ isOnline: () => isOnline });
  }, [enabled, isOnline]);
}
