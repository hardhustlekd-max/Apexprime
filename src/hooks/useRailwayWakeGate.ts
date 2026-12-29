import { useCallback, useEffect, useRef, useState } from 'react';
import type { ServerWakeStage } from '../components/ui/ServerWakeOverlay.js';

export const SERVER_WAKE_EVENT = 'apex:server-wake-needed';

interface HealthPayload {
  status?: string;
  isRailway?: boolean;
  ready?: boolean;
  stage?: ServerWakeStage;
  bootId?: string;
  sqliteReady?: boolean;
  sqliteInitialized?: boolean;
  sqliteReadable?: boolean;
  sqliteDbExists?: boolean;
  loadDataEnabled?: boolean;
  railwayVolumeMounted?: boolean;
  volumeMounted?: boolean;
  volumeWritable?: boolean;
  volumeReady?: boolean;
}

/**
 * Returns true on AI Studio preview, Cloud Run preview URLs, and localhost/dev hosts
 * so the Railway wake overlay modal never appears during preview or local development.
 */
export function isPreviewOrLocalHost(): boolean {
  if (typeof window === 'undefined') return true;
  const host = window.location.hostname.toLowerCase();
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '[::1]' ||
    host.endsWith('.local') ||
    host.endsWith('.run.app') ||
    host.endsWith('.googleusercontent.com') ||
    host.endsWith('.webcontainer.io') ||
    host.includes('aistudio')
  ) {
    return true;
  }
  return false;
}

/**
 * Returns true on known Railway hosted domains.
 */
export function isRailwayHost(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname.toLowerCase();
  return host.endsWith('.up.railway.app') || host.endsWith('.railway.app');
}

export function notifyServerWakeNeeded(): void {
  if (typeof window === 'undefined') return;
  if (isPreviewOrLocalHost()) return;
  window.dispatchEvent(new CustomEvent(SERVER_WAKE_EVENT));
}

async function fetchHealthProbe(signal: AbortSignal): Promise<HealthPayload | null> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  signal.addEventListener('abort', onParentAbort, { once: true });
  const timeoutId = setTimeout(() => controller.abort(), 5000);

  try {
    const res = await fetch(`/api/health?_t=${Date.now()}`, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'omit',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return null;
    const data = (await res.json()) as HealthPayload;
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
    signal.removeEventListener('abort', onParentAbort);
  }
}

function getPendingStage(health: HealthPayload): ServerWakeStage | null {
  if (health.stage === 'degraded') {
    return null;
  }
  if (health.ready !== true) {
    return health.stage || 'database';
  }
  const expectsRailwayVolume = Boolean(health.railwayVolumeMounted || health.isRailway);
  if (expectsRailwayVolume && health.volumeReady === false) {
    return 'database';
  }
  if (health.loadDataEnabled === true) {
    if (
      health.sqliteReady === false ||
      health.sqliteInitialized === false ||
      health.sqliteReadable === false
    ) {
      return 'database';
    }
  }
  return null;
}

export interface UseRailwayWakeGateOptions {
  /**
   * Called after the server finishes waking up on Railway with a fresh cold boot
   * (either initial wake or every time the server restarts after sleeping).
   */
  onServerWoke: (ctx: { isColdRestart: boolean; health: HealthPayload }) => Promise<void> | void;
}

export interface UseRailwayWakeGateResult {
  isRailwayWakeOverlayOpen: boolean;
  wakeStage: ServerWakeStage;
  elapsedSeconds: number;
  isServerReady: boolean;
  retryWakeCheck: () => void;
}

const BACKOFF_MS = [700, 1000, 1400, 1900, 2500];
const SLOW_WAKE_OVERLAY_DELAY_MS = 350;

export function useRailwayWakeGate({
  onServerWoke,
}: UseRailwayWakeGateOptions): UseRailwayWakeGateResult {
  const isPreview = isPreviewOrLocalHost();
  const [isOverlayOpen, setIsOverlayOpen] = useState<boolean>(false);
  const [wakeStage, setWakeStage] = useState<ServerWakeStage>('connecting');
  const [elapsedSeconds, setElapsedSeconds] = useState<number>(0);
  const [isServerReady, setIsServerReady] = useState<boolean>(() => isPreview);

  const onServerWokeRef = useRef(onServerWoke);
  onServerWokeRef.current = onServerWoke;

  const lastBootIdRef = useRef<string | null>(null);
  const confirmedNonRailwayRef = useRef<boolean>(isPreview);
  const checkInFlightRef = useRef<boolean>(false);
  const recheckQueuedRef = useRef<boolean>(false);
  const abortRef = useRef<AbortController | null>(null);
  const wakeStartedAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (!isOverlayOpen) {
      wakeStartedAtRef.current = null;
      setElapsedSeconds(0);
      return;
    }
    if (wakeStartedAtRef.current === null) {
      wakeStartedAtRef.current = Date.now();
    }
    const timer = window.setInterval(() => {
      if (wakeStartedAtRef.current !== null) {
        setElapsedSeconds(Math.max(0, Math.floor((Date.now() - wakeStartedAtRef.current) / 1000)));
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isOverlayOpen]);

  const runWakeCheck = useCallback(async (forceShowImmediately: boolean) => {
    if (confirmedNonRailwayRef.current || isPreviewOrLocalHost()) {
      setIsOverlayOpen(false);
      setIsServerReady(true);
      return;
    }
    if (checkInFlightRef.current) {
      recheckQueuedRef.current = true;
      return;
    }
    checkInFlightRef.current = true;

    const controller = new AbortController();
    abortRef.current = controller;

    let attempt = 0;
    let showedOverlay = false;
    let slowRevealTimer: number | null = null;

    const clearSlowRevealTimer = () => {
      if (slowRevealTimer !== null) {
        window.clearTimeout(slowRevealTimer);
        slowRevealTimer = null;
      }
    };

    const openOverlay = (stage: ServerWakeStage) => {
      clearSlowRevealTimer();
      showedOverlay = true;
      setWakeStage(stage);
      setIsServerReady(false);
      setIsOverlayOpen(true);
    };

    if (forceShowImmediately) {
      // Reveal overlay promptly if /api/health takes >350ms (e.g. Railway sleeping/waking)
      // while avoiding any flash when the server is already awake and responds instantly.
      slowRevealTimer = window.setTimeout(() => {
        if (!controller.signal.aborted) {
          openOverlay('connecting');
        }
      }, SLOW_WAKE_OVERLAY_DELAY_MS);
    }

    try {
      while (!controller.signal.aborted) {
        const health = await fetchHealthProbe(controller.signal);
        if (controller.signal.aborted) return;

        if (!health || health.status !== 'ok') {
          openOverlay('connecting');
          const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
          attempt += 1;
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }

        // Only permanently disable on explicit non-Railway backends with no Railway volume or domain
        const isBackendRailway = Boolean(
          health.isRailway === true || health.railwayVolumeMounted === true || isRailwayHost()
        );
        if (!isBackendRailway) {
          clearSlowRevealTimer();
          confirmedNonRailwayRef.current = true;
          setIsOverlayOpen(false);
          setIsServerReady(true);
          return;
        }

        // Verify server boot, persistent volume mount, and SQLite DB readiness
        const pendingStage = getPendingStage(health);
        if (pendingStage !== null) {
          openOverlay(pendingStage);
          const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
          attempt += 1;
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }

        // Server AND Railway volume database are awake & ready!
        clearSlowRevealTimer();
        const nextBootId = typeof health.bootId === 'string' && health.bootId ? health.bootId : null;
        const hadPreviousBoot = lastBootIdRef.current !== null;
        const isColdRestart = Boolean(
          nextBootId && hadPreviousBoot && lastBootIdRef.current !== nextBootId
        );
        lastBootIdRef.current = nextBootId;

        setIsServerReady(true);

        if (showedOverlay || isColdRestart) {
          setWakeStage('syncing');
          setIsOverlayOpen(true);
          try {
            await onServerWokeRef.current({ isColdRestart, health });
          } catch {
            // Do not trap user behind the overlay if a downstream refresh encounters a transient issue
          }
        }

        setWakeStage('ready');
        setIsOverlayOpen(false);
        return;
      }
    } finally {
      clearSlowRevealTimer();
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      checkInFlightRef.current = false;
      if (recheckQueuedRef.current && !controller.signal.aborted) {
        recheckQueuedRef.current = false;
        void runWakeCheck(false);
      } else {
        recheckQueuedRef.current = false;
      }
    }
  }, []);

  // Initial check on app mount (no-op on AI Studio preview / localhost)
  useEffect(() => {
    if (isPreviewOrLocalHost()) return;
    void runWakeCheck(true);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void runWakeCheck(false);
      }
    };
    const handleOnline = () => {
      void runWakeCheck(false);
    };
    const handleWakeEvent = () => {
      void runWakeCheck(true);
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);
    window.addEventListener(SERVER_WAKE_EVENT, handleWakeEvent);

    return () => {
      abortRef.current?.abort();
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener(SERVER_WAKE_EVENT, handleWakeEvent);
    };
  }, [runWakeCheck]);

  const retryWakeCheck = useCallback(() => {
    if (checkInFlightRef.current) return;
    void runWakeCheck(true);
  }, [runWakeCheck]);

  return {
    isRailwayWakeOverlayOpen: !isPreview && isOverlayOpen,
    wakeStage,
    elapsedSeconds,
    isServerReady,
    retryWakeCheck,
  };
}
