import fs from 'fs';
import os from 'os';

const RAILWAY_VOLUME_FREE_LIMIT_MB = 500;
const RAILWAY_FREE_RAM_LIMIT_MB = 505;
const DEFAULT_IDLE_OUTBOUND_THRESHOLD_MS = 4 * 60 * 1000;

function readCgroupMemoryLimitMB(): number | null {
  try {
    if (fs.existsSync('/sys/fs/cgroup/memory.max')) {
      const raw = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf-8').trim();
      if (raw && raw !== 'max') {
        const bytes = Number(raw);
        if (Number.isFinite(bytes) && bytes > 0 && bytes < 64 * 1024 * 1024 * 1024) {
          return Math.round(bytes / (1024 * 1024));
        }
      }
    }
    if (fs.existsSync('/sys/fs/cgroup/memory/memory.limit_in_bytes')) {
      const raw = fs.readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf-8').trim();
      const bytes = Number(raw);
      if (Number.isFinite(bytes) && bytes > 0 && bytes < 64 * 1024 * 1024 * 1024) {
        return Math.round(bytes / (1024 * 1024));
      }
    }
  } catch {}
  return null;
}

export const isRailwayEnvironment = Boolean(
  process.env.RAILWAY_ENVIRONMENT ||
    process.env.RAILWAY_SERVICE_ID ||
    process.env.RAILWAY_PROJECT_ID ||
    process.env.RAILWAY_VOLUME_MOUNT_PATH ||
    process.env.RAILWAY_PUBLIC_DOMAIN
);

const detectedCgroupLimitMB = readCgroupMemoryLimitMB();
const hostTotalMemMB = Math.round(os.totalmem() / (1024 * 1024));

export const isLowMemoryMode = Boolean(
  isRailwayEnvironment ||
    process.env.LOW_MEMORY_MODE === '1' ||
    (detectedCgroupLimitMB !== null && detectedCgroupLimitMB <= 768) ||
    hostTotalMemMB <= 768
);

export const runtimeConstraints = {
  isRailwayRuntime: isRailwayEnvironment,
  isLowMemoryMode,
  cgroupLimitMB: detectedCgroupLimitMB,
  freePlanRamLimitMB: RAILWAY_FREE_RAM_LIMIT_MB,
  freePlanVolumeLimitMB: RAILWAY_VOLUME_FREE_LIMIT_MB,
  sqlitePageCacheKB: isLowMemoryMode ? 12000 : 32000,
  authSqlitePageCacheKB: isLowMemoryMode ? 2000 : 4000,
  workerQueryCacheMax: isLowMemoryMode ? 12 : 48,
  workerLiveQueryCacheMax: isLowMemoryMode ? 6 : 24,
  workerChunkSize: isLowMemoryMode ? 25 : 40,
  scraperMaxConcurrency: isLowMemoryMode ? 3 : 6,
  loggerMaxEntries: isLowMemoryMode ? 200 : 400,
  idleCacheTrimMs: isLowMemoryMode ? 3 * 60 * 1000 : 10 * 60 * 1000,
  idleOutboundPauseMs: DEFAULT_IDLE_OUTBOUND_THRESHOLD_MS,
} as const;

let lastInboundActivityAt = Date.now();
let lastWakeHookAt = 0;
const wakeHooks = new Set<() => void>();

/**
 * Records real HTTP client activity (excluding health probes) so background
 * outbound polling yields cleanly for Railway Free serverless sleep.
 */
export function recordInboundActivity(): void {
  const now = Date.now();
  const wasIdle = now - lastInboundActivityAt >= runtimeConstraints.idleCacheTrimMs;
  lastInboundActivityAt = now;

  if (wasIdle && now - lastWakeHookAt >= 30_000) {
    lastWakeHookAt = now;
    for (const hook of wakeHooks) {
      try {
        hook();
      } catch {}
    }
  }
}

export function registerIdleWakeHook(hook: () => void): () => void {
  wakeHooks.add(hook);
  return () => wakeHooks.delete(hook);
}

export function getIdleMs(): number {
  return Math.max(0, Date.now() - lastInboundActivityAt);
}

/**
 * On Railway Free plan, containers go to sleep after 5–10 minutes without
 * outbound packets. Skipping background remote fetches once idle >= 4m ensures
 * the container sleeps cleanly and stops burning monthly Free compute credits.
 */
export function isAppIdleForOutbound(thresholdMs = runtimeConstraints.idleOutboundPauseMs): boolean {
  if (!isLowMemoryMode && !isRailwayEnvironment) return false;
  return getIdleMs() >= thresholdMs;
}

export interface RuntimeMemoryStats {
  rssMB: number;
  heapUsedMB: number;
  heapTotalMB: number;
  externalMB: number;
  cgroupLimitMB: number | null;
  ramBudgetMB: number;
  ramUsagePct: number;
  isRailwayRuntime: boolean;
  isLowMemoryMode: boolean;
  idleSeconds: number;
  sleepReady: boolean;
}

export function getRuntimeMemoryStats(): RuntimeMemoryStats {
  const mem = process.memoryUsage();
  const rssMB = Number((mem.rss / (1024 * 1024)).toFixed(1));
  const heapUsedMB = Number((mem.heapUsed / (1024 * 1024)).toFixed(1));
  const heapTotalMB = Number((mem.heapTotal / (1024 * 1024)).toFixed(1));
  const externalMB = Number((mem.external / (1024 * 1024)).toFixed(1));
  const ramBudgetMB = detectedCgroupLimitMB || RAILWAY_FREE_RAM_LIMIT_MB;
  const ramUsagePct = Number(Math.min(100, (rssMB / ramBudgetMB) * 100).toFixed(1));
  const idleSeconds = Math.round(getIdleMs() / 1000);

  return {
    rssMB,
    heapUsedMB,
    heapTotalMB,
    externalMB,
    cgroupLimitMB: detectedCgroupLimitMB,
    ramBudgetMB,
    ramUsagePct,
    isRailwayRuntime: isRailwayEnvironment,
    isLowMemoryMode,
    idleSeconds,
    sleepReady: isAppIdleForOutbound(),
  };
}
