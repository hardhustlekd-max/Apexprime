import { useEffect, useRef } from 'react';
import { useOnlineStatus } from './useOnlineStatus.js';
import { useVisibilityPausedInterval } from '../core/workspacePersistence.js';

/**
 * KeepAwake poller — keeps the Railway server from sleeping while the app
 * is open. Railway Free sleeps after 5–10 min idle, so this pings the
 * lightest endpoint (GET /api/health: no DB work, no fixture load) every
 * 4 minutes while the tab is visible and online — 15 tiny pings/hour.
 *
 * Deliberately light: one in-flight request at a time, 8 s timeout, no
 * state updates per ping (failures are only counted in a ref), no fixture
 * refetch, no cache invalidation, no wake-gate trigger. The interval is
 * paused while the tab is hidden/frozen via useVisibilityPausedInterval.
 */
export const KEEP_AWAKE_INTERVAL_MS = 4 * 60 * 1000;
const KEEP_AWAKE_TIMEOUT_MS = 8_000;

export function useKeepAwakePoller(enabled: boolean): void {
  const isOnline = useOnlineStatus();
  const inFlightRef = useRef<AbortController | null>(null);
  const failuresRef = useRef(0);

  // Abort any in-flight ping on unmount so no timer/request outlives the app.
  useEffect(
    () => () => {
      inFlightRef.current?.abort();
      inFlightRef.current = null;
    },
    []
  );

  useVisibilityPausedInterval(
    () => {
      if (!isOnline || inFlightRef.current) return;
      const controller = new AbortController();
      inFlightRef.current = controller;
      const timer = setTimeout(() => controller.abort(), KEEP_AWAKE_TIMEOUT_MS);
      void fetch('/api/health', {
        method: 'GET',
        cache: 'no-store',
        credentials: 'include',
        signal: controller.signal,
      })
        .then((res) => {
          failuresRef.current = res.ok ? 0 : failuresRef.current + 1;
        })
        .catch(() => {
          failuresRef.current += 1;
        })
        .finally(() => {
          clearTimeout(timer);
          if (inFlightRef.current === controller) inFlightRef.current = null;
        });
    },
    KEEP_AWAKE_INTERVAL_MS,
    enabled && isOnline,
    { runOnVisible: false }
  );
}
