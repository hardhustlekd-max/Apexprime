import {
  FeaturedTipsEvaluationResponse,
  ValueEdgeEvaluationResponse,
} from '../core/types.js';
import { loggerService } from './loggerService.js';
import { buildClientAuthHeaders, clearInMemoryAuthToken } from '../lib/authClient.js';

export const ACTIVE_SYNC_JOB_STORAGE_KEY = 'apex_active_sync_job_id';

export function buildBlockedFeaturedTipsEvaluation(): FeaturedTipsEvaluationResponse {
  return {
    success: false,
    sqliteBlocked: true,
    summary: {
      totalLegs: 0,
      settledLegs: 0,
      wonLegs: 0,
      lostLegs: 0,
      voidLegs: 0,
      pendingLegs: 0,
      legHitRate: 0,
      avgLegModelProb: 0,
      avgLegOdds: 0,
      legFlatRoiPct: 0,
      totalSlips: 0,
      settledSlips: 0,
      wonSlips: 0,
      lostSlips: 0,
      voidSlips: 0,
      pendingSlips: 0,
      slipWinRate: 0,
      slipFlatRoiPct: 0,
      byTier: {
        ODDS_4_8: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        ODDS_8_20: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        ODDS_20_50: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        ODDS_50_100: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        ODDS_100_300: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        ODDS_300_600: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        ODDS_600_1200: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        ODDS_1200_PLUS: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        SAFE_TREBLE: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        FOLD_5: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        FOLD_10: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        FOLD_15: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        FOLD_20: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        SAFE_SINGLE: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        SAFE_DOUBLE: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        LOW: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        MEDIUM: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        MEGA: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        MEGA_50_200: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        MEGA_200_400: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        MEGA_400_800: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        MEGA_800_2000: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
      },
      byRegime: {
        TOTAL_ODDS: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        VALUE_PRECISION: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        PRECISION_90: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
        LEGACY: { total: 0, settled: 0, won: 0, lost: 0, voidCount: 0, pending: 0, winRate: 0, flatRoiPct: 0, avgTotalOdds: 0 },
      },
    },
    accumulators: [],
    legs: [],
  };
}

export function buildBlockedValueEdgeEvaluation(): ValueEdgeEvaluationResponse {
  const emptyTier = {
    total: 0,
    settled: 0,
    won: 0,
    lost: 0,
    voidCount: 0,
    pending: 0,
    winRate: 0,
    flatRoiPct: 0,
    avgEvEdge: 0,
    avgOdds: 0,
  };
  return {
    success: false,
    sqliteBlocked: true,
    summary: {
      totalPicks: 0,
      settledPicks: 0,
      wonPicks: 0,
      lostPicks: 0,
      voidPicks: 0,
      pendingPicks: 0,
      hitRate: 0,
      avgModelProb: 0,
      avgMelbetOdds: 0,
      avgEvEdge: 0,
      flatRoiPct: 0,
      totalProfitUnits: 0,
      byTier: {
        STRONG: { ...emptyTier },
        MODERATE: { ...emptyTier },
        SLIGHT: { ...emptyTier },
      },
      byCategory: [],
    },
    recommendations: [],
  };
}

export function persistActiveJobId(jobId: string | null): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    if (jobId && jobId.trim()) {
      window.localStorage.setItem(ACTIVE_SYNC_JOB_STORAGE_KEY, jobId.trim());
    } else {
      window.localStorage.removeItem(ACTIVE_SYNC_JOB_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private-browsing errors
  }
}

export function getPersistedActiveJobId(): string | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const val = window.localStorage.getItem(ACTIVE_SYNC_JOB_STORAGE_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export type SyncJobFetchResult =
  | { kind: 'OK'; job: any | null }
  | { kind: 'NOT_FOUND' }
  | { kind: 'AUTH_ERROR'; status: number }
  | { kind: 'ABORTED' }
  | { kind: 'TRANSIENT_ERROR'; status?: number; offline: boolean; error: string };

export async function fetchSyncJobEndpoint(
  url: string,
  callerSignal?: AbortSignal
): Promise<SyncJobFetchResult> {
  if (callerSignal?.aborted) {
    return { kind: 'ABORTED' };
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { kind: 'TRANSIENT_ERROR', offline: true, error: 'Browser is offline' };
  }

  const reqController = new AbortController();
  const timeoutId = setTimeout(() => reqController.abort(), 12_000);
  let onCallerAbort: (() => void) | null = null;
  if (callerSignal) {
    onCallerAbort = () => reqController.abort();
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    const fetchHeaders = buildClientAuthHeaders();
    fetchHeaders['Accept'] = 'application/json';

    const res = await fetch(url, {
      cache: 'no-store',
      credentials: 'include',
      headers: fetchHeaders,
      signal: reqController.signal,
    });

    const contentType = res.headers.get('content-type') || '';

    if (
      res.status === 502 ||
      res.status === 503 ||
      res.status === 504 ||
      res.status === 520 ||
      res.status === 521 ||
      res.status === 522 ||
      res.status === 524 ||
      res.status === 429
    ) {
      return {
        kind: 'TRANSIENT_ERROR',
        status: res.status,
        offline: false,
        error: `Server temporarily unavailable (HTTP ${res.status})`,
      };
    }

    if (res.status === 401 || res.status === 403) {
      if (res.status === 401) clearInMemoryAuthToken();
      return { kind: 'AUTH_ERROR', status: res.status };
    }

    const text = await res.text().catch(() => '');
    const isHtml = contentType.includes('text/html') || text.trim().startsWith('<');

    if (res.status === 404) {
      if (!isHtml && text) {
        try {
          const parsed404 = JSON.parse(text);
          if (parsed404 && (parsed404.notFound === true || parsed404.error === 'Sync job not found' || parsed404.success === false)) {
            return { kind: 'NOT_FOUND' };
          }
        } catch {}
      }
      return {
        kind: 'TRANSIENT_ERROR',
        status: 404,
        offline: false,
        error: 'Endpoint temporarily unavailable while server reconnects',
      };
    }

    if (!res.ok) {
      return {
        kind: 'TRANSIENT_ERROR',
        status: res.status,
        offline: false,
        error: `HTTP ${res.status}`,
      };
    }

    if (!text || text.trim() === '' || isHtml) {
      return {
        kind: 'TRANSIENT_ERROR',
        status: res.status,
        offline: false,
        error: 'Waiting for valid JSON job response',
      };
    }

    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.success) {
        return { kind: 'OK', job: parsed.job ?? null };
      }
      return { kind: 'NOT_FOUND' };
    } catch {
      return {
        kind: 'TRANSIENT_ERROR',
        status: res.status,
        offline: false,
        error: 'Malformed JSON response while reconnecting',
      };
    }
  } catch (err: any) {
    if (callerSignal?.aborted) {
      return { kind: 'ABORTED' };
    }
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    return {
      kind: 'TRANSIENT_ERROR',
      offline: isOffline,
      error: err?.message || (isOffline ? 'Network connection offline' : 'Connection lost'),
    };
  } finally {
    clearTimeout(timeoutId);
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
}

export function waitForPollOrReconnect(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      if (typeof window !== 'undefined' && onOnline) {
        window.removeEventListener('online', onOnline);
      }
      if (typeof document !== 'undefined' && onVisible) {
        document.removeEventListener('visibilitychange', onVisible);
      }
      resolve();
    };

    const timer = setTimeout(done, delayMs);
    const onAbort = signal ? () => done() : null;
    if (signal && onAbort) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const onOnline = typeof window !== 'undefined' ? () => done() : null;
    if (typeof window !== 'undefined' && onOnline) {
      window.addEventListener('online', onOnline, { once: true });
    }
    const onVisible =
      typeof document !== 'undefined'
        ? () => {
            if (document.visibilityState === 'visible') done();
          }
        : null;
    if (typeof document !== 'undefined' && onVisible) {
      document.addEventListener('visibilitychange', onVisible);
    }
  });
}

export const SYNC_POLL_DEFAULTS = {
  INACTIVITY_TIMEOUT_MS: 120_000,
  // 90-min safety watchdogs (were 16/18-min hard caps): the client-side poller
  // gives up and cancels a runaway job after this long; they no longer cut off
  // healthy long syncs. Keep in step with FULL_SYNC_MAX_DURATION_MS /
  // PREDICTION_JOB_MAX_DURATION_MS in syncJobService.ts.
  FULL_SYNC_MAX_DURATION_MS: 90 * 60 * 1000,
  PREDICTIONS_MAX_DURATION_MS: 90 * 60 * 1000,
};

export async function pollBackgroundSyncJob(
  jobId: string,
  cancelSyncJobFn: (jobId: string) => Promise<boolean>,
  options?: {
    onProgress?: (job: any) => void;
    signal?: AbortSignal;
    pollIntervalMs?: number;
    inactivityTimeoutMs?: number;
    maxDurationMs?: number;
    initialJob?: any;
  }
): Promise<{ success: boolean; job?: any; error?: string; cancelled?: boolean }> {
  const pollIntervalMs = options?.pollIntervalMs ?? 800;
  const inactivityTimeoutMs = options?.inactivityTimeoutMs ?? SYNC_POLL_DEFAULTS.INACTIVITY_TIMEOUT_MS;
  const maxDurationMs = options?.maxDurationMs ?? SYNC_POLL_DEFAULTS.FULL_SYNC_MAX_DURATION_MS;

  persistActiveJobId(jobId);

  let lastKnownJob: any | null = options?.initialJob ?? null;
  let lastActivityAt = Date.now();
  let connectedElapsedMs = 0;
  let lastConnectedCheckAt = Date.now();
  let lastSignature = '';
  let consecutiveNotFound = 0;
  let consecutiveAuthErrors = 0;
  let reconnectAttempt = 0;
  let nextDelayMs = pollIntervalMs;

  while (true) {
    if (options?.signal?.aborted) {
      return { success: false, cancelled: true, error: 'Process cancelled by user.' };
    }

    await waitForPollOrReconnect(nextDelayMs, options?.signal);

    if (options?.signal?.aborted) {
      return { success: false, cancelled: true, error: 'Process cancelled by user.' };
    }

    const now = Date.now();
    let statusRes = await fetchSyncJobEndpoint(
      `/api/providers/sync/status/${encodeURIComponent(jobId)}`,
      options?.signal
    );

    if (statusRes.kind === 'ABORTED' || options?.signal?.aborted) {
      return { success: false, cancelled: true, error: 'Process cancelled by user.' };
    }

    // If explicit JSON 404, verify against /active endpoint in case job state is transitioning
    if (statusRes.kind === 'NOT_FOUND') {
      const activeRes = await fetchSyncJobEndpoint('/api/providers/sync/active', options?.signal);
      if (activeRes.kind === 'ABORTED') {
        return { success: false, cancelled: true, error: 'Process cancelled by user.' };
      }
      if (activeRes.kind === 'TRANSIENT_ERROR') {
        statusRes = activeRes;
      } else if (activeRes.kind === 'OK' && activeRes.job && activeRes.job.id === jobId) {
        statusRes = { kind: 'OK', job: activeRes.job };
      }
    }

    if (statusRes.kind === 'TRANSIENT_ERROR') {
      reconnectAttempt++;
      consecutiveAuthErrors = 0;
      // Pause stall & elapsed duration clocks while connection is lost so recovery never kills healthy jobs
      lastActivityAt = now;
      lastConnectedCheckAt = now;
      nextDelayMs = Math.min(8000, Math.round(pollIntervalMs * Math.pow(1.45, Math.min(reconnectAttempt, 6))));

      if (options?.onProgress) {
        const base = lastKnownJob || {
          id: jobId,
          status: 'RUNNING',
          progress: 10,
          stepIndex: 1,
          totalSteps: 3,
          matchesCount: 0,
          upcomingCount: 0,
          predictionsCount: 0,
          historicalPredictionsCount: 0,
          livePredictionsCount: 0,
          startTime: now,
          lastUpdatedAt: now,
          currentStep: 'Waiting to reconnect to background server job...',
        };
        options.onProgress({
          ...base,
          connectionLost: true,
          offline: statusRes.offline,
          reconnectAttempt,
          connectionStatusMessage: statusRes.offline
            ? 'Data connection lost — waiting to reconnect to background server job...'
            : `Connection interrupted — reconnecting to server job (attempt ${reconnectAttempt})...`,
        });
      }
      continue;
    }

    if (statusRes.kind === 'AUTH_ERROR') {
      consecutiveAuthErrors++;
      lastActivityAt = now;
      lastConnectedCheckAt = now;
      nextDelayMs = Math.min(5000, pollIntervalMs * 2);
      if (consecutiveAuthErrors >= 4) {
        persistActiveJobId(null);
        return { success: false, error: 'Session expired while monitoring background job.' };
      }
      continue;
    }

    consecutiveAuthErrors = 0;

    if (statusRes.kind === 'NOT_FOUND') {
      consecutiveNotFound++;
      lastConnectedCheckAt = now;
      nextDelayMs = Math.min(2000, pollIntervalMs * 1.5);
      if (consecutiveNotFound >= 10) {
        persistActiveJobId(null);
        const msg = 'Background job state could not be found on server (server may have restarted or job expired).';
        loggerService.addLog({
          level: 'ERROR',
          category: 'DATA_FETCH',
          source: 'EngineService',
          message: msg,
          details: { jobId, consecutiveNotFound },
        });
        return { success: false, error: msg };
      }
      continue;
    }

    // Reachable OK response from server
    const wasDisconnected = reconnectAttempt > 0;
    reconnectAttempt = 0;
    consecutiveNotFound = 0;
    nextDelayMs = pollIntervalMs;

    const job = statusRes.job;
    if (!job) {
      consecutiveNotFound++;
      continue;
    }

    const cleanJob = {
      ...job,
      connectionLost: false,
      offline: false,
      reconnectAttempt: 0,
      connectionStatusMessage: undefined,
    };
    lastKnownJob = cleanJob;

    if (wasDisconnected) {
      lastActivityAt = now;
      lastConnectedCheckAt = now;
    } else {
      connectedElapsedMs += Math.max(0, now - lastConnectedCheckAt);
      lastConnectedCheckAt = now;
    }

    const sig = `${cleanJob.status}|${cleanJob.progress}|${cleanJob.stepIndex}|${cleanJob.matchesCount}|${cleanJob.currentStep}|${cleanJob.lastUpdatedAt || ''}`;
    if (typeof document !== 'undefined' && document.hidden) {
      // Pause the inactivity clock while the tab is hidden — same pattern
      // as the connection-lost path above, which resets lastActivityAt
      // while the connection is down. Background-tab polls are throttled
      // to ~1/min by the browser, so hidden time must not count toward
      // the 120s stall cancel or a healthy-but-quiet job would be
      // cancelled by a throttled poller. The clock restarts from the first
      // visible poll, so the cancel still fires normally while visible.
      lastActivityAt = now;
    }
    if (sig !== lastSignature) {
      lastSignature = sig;
      lastActivityAt = now;
    } else if (
      now - lastActivityAt > inactivityTimeoutMs &&
      (cleanJob.status === 'RUNNING' || cleanJob.status === 'PENDING')
    ) {
      await cancelSyncJobFn(jobId).catch(() => false);
      persistActiveJobId(null);
      const msg = `Background job stalled with no progress update for ${Math.round(inactivityTimeoutMs / 1000)}s.`;
      loggerService.addLog({
        level: 'ERROR',
        category: 'ENGINE',
        source: 'EngineService',
        message: msg,
        details: { jobId, lastStep: cleanJob.currentStep, progress: cleanJob.progress },
      });
      return { success: false, job: cleanJob, error: msg };
    }

    if (
      connectedElapsedMs > maxDurationMs &&
      (cleanJob.status === 'RUNNING' || cleanJob.status === 'PENDING')
    ) {
      await cancelSyncJobFn(jobId).catch(() => false);
      persistActiveJobId(null);
      const msg = `Background job timed out after ${Math.round(maxDurationMs / 1000)}s.`;
      loggerService.addLog({
        level: 'ERROR',
        category: 'ENGINE',
        source: 'EngineService',
        message: msg,
        details: { jobId, elapsedMs: connectedElapsedMs },
      });
      return { success: false, job: cleanJob, error: msg };
    }

    if (options?.onProgress) {
      options.onProgress(cleanJob);
    }

    if (cleanJob.status === 'COMPLETED') {
      persistActiveJobId(null);
      return { success: true, job: cleanJob };
    }

    if (cleanJob.status === 'CANCELLED') {
      persistActiveJobId(null);
      return { success: false, job: cleanJob, cancelled: true, error: cleanJob.error || 'Process cancelled by user.' };
    }

    if (cleanJob.status === 'FAILED') {
      persistActiveJobId(null);
      return { success: false, job: cleanJob, error: cleanJob.error || 'Background process failed.' };
    }
  }
}
