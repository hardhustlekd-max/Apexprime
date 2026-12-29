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
  loadDataEnabled?: boolean;
  railwayVolumeMounted?: boolean;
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
    const res = await fetch('/api/health', {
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

  const runWakeCheck = useCallback(async (forceShowIfUnreachable: boolean) => {
    if (confirmedNonRailwayRef.current || isPreviewOrLocalHost()) {
      setIsOverlayOpen(false);
      setIsServerReady(true);
      return;
    }
    if (checkInFlightRef.current) return;
    checkInFlightRef.current = true;

    const controller = new AbortController();
    abortRef.current = controller;

    let attempt = 0;
    let showedOverlay = false;

    const openOverlay = (stage: ServerWakeStage) => {
      showedOverlay = true;
      setWakeStage(stage);
      setIsServerReady(false);
      setIsOverlayOpen(true);
    };

    try {
      while (!controller.signal.aborted) {
        const health = await fetchHealthProbe(controller.signal);
        if (controller.signal.aborted) return;

        if (!health || health.status !== 'ok') {
          // Server is unreachable, 502/503/504, or still booting from Railway sleep
          if (forceShowIfUnreachable || attempt >= 0) {
            openOverlay('connecting');
          }
          const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
          attempt += 1;
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }

        // If backend explicitly reports this is NOT Railway, permanently disable overlay
        if (health.isRailway === false) {
          confirmedNonRailwayRef.current = true;
          setIsOverlayOpen(false);
          setIsServerReady(true);
          return;
        }

        // Health returned ok on Railway — check whether deferred DB/volume init finished
        if (health.ready !== true) {
          openOverlay(health.stage || 'database');
          const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
          attempt += 1;
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }

        // Server is FULLY awake & ready!
        const nextBootId = typeof health.bootId === 'string' && health.bootId ? health.bootId : null;
        const hadPreviousBoot = lastBootIdRef.current !== null;
        const isColdRestart = Boolean(
          nextBootId && hadPreviousBoot && lastBootIdRef.current !== nextBootId
        );
        lastBootIdRef.current = nextBootId;

        setIsServerReady(true);

        // If the overlay was shown OR Railway restarted on a brand-new bootId, reload data from volume
        if (showedOverlay || isColdRestart) {
          if (showedOverlay || isColdRestart) {
            setWakeStage('syncing');
            setIsOverlayOpen(true);
          }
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
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      checkInFlightRef.current = false;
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
