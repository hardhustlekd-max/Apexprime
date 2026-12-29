import fs from 'fs';
import os from 'os';

const isRailwayRuntime = Boolean(
  process.env.RAILWAY_ENVIRONMENT ||
    process.env.RAILWAY_ENVIRONMENT_ID ||
    process.env.RAILWAY_SERVICE_ID ||
    process.env.RAILWAY_PROJECT_ID ||
    process.env.RAILWAY_PUBLIC_DOMAIN ||
    process.env.RAILWAY_STATIC_URL ||
    process.env.RAILWAY_REPLICA_ID ||
    process.env.RAILWAY_VOLUME_MOUNT_PATH ||
    process.env.RAILWAY_VOLUME_NAME ||
    process.env.RAILWAY_VOLUME_ID
);

function detectContainerMemoryLimitMB(): number | null {
  const envLimit = Number.parseInt(process.env.MEMORY_LIMIT_MB || '', 10);
  if (Number.isFinite(envLimit) && envLimit >= 128 && envLimit <= 65536) {
    return envLimit;
  }
  const cgroupPaths = [
    '/sys/fs/cgroup/memory.max', // cgroup v2
    '/sys/fs/cgroup/memory/memory.limit_in_bytes', // cgroup v1
  ];
  for (const p of cgroupPaths) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, 'utf8').trim();
      if (!raw || raw === 'max') continue;
      const bytes = Number(raw);
      // Ignore sentinel "unlimited" values (e.g. >= 64 TiB)
      if (Number.isFinite(bytes) && bytes >= 128 * 1024 * 1024 && bytes < 64 * 1024 * 1024 * 1024 * 1024) {
        return Math.round(bytes / (1024 * 1024));
      }
    } catch {}
  }
  return null;
}

const totalSystemRamMB = Math.round(os.totalmem() / (1024 * 1024));
const containerLimitMB = detectContainerMemoryLimitMB();
const effectiveRamMB = containerLimitMB ? Math.min(totalSystemRamMB, containerLimitMB) : totalSystemRamMB;

const envLowMem = process.env.LOW_MEMORY_MODE;
const isLowMemoryMode =
  envLowMem === '1' ||
  envLowMem === 'true' ||
  (envLowMem !== '0' && envLowMem !== 'false' && (isRailwayRuntime || effectiveRamMB <= 1024));

const ramBudgetMB = isLowMemoryMode
  ? Math.max(256, Math.min(512, effectiveRamMB))
  : Math.max(512, Math.min(2048, effectiveRamMB));

export const runtimeConstraints = {
  isRailwayRuntime,
  isLowMemoryMode,
  ramBudgetMB,
  loggerMaxEntries: isLowMemoryMode ? 80 : 300,
  idleCacheTrimMs: isLowMemoryMode ? 2 * 60 * 1000 : 3 * 60 * 1000,
  idlePauseBackgroundMs: isLowMemoryMode ? 5 * 60 * 1000 : 15 * 60 * 1000,
  pressureCheckIntervalMs: 45_000,
  softTrimRssRatio: isLowMemoryMode ? 0.6 : 0.65,
  hardTrimRssRatio: isLowMemoryMode ? 0.72 : 0.78,
  workerQueryCacheMax: isLowMemoryMode ? 6 : 32,
  workerHistoryQueryCacheMax: isLowMemoryMode ? 3 : 12,
  workerLiveQueryCacheMax: isLowMemoryMode ? 3 : 16,
  workerResponseCacheMaxBytes: isLowMemoryMode ? 4 * 1024 * 1024 : 24 * 1024 * 1024,
  workerMaxSingleEntryBytes: isLowMemoryMode ? 1.5 * 1024 * 1024 : 8 * 1024 * 1024,
  historicalUniverseTtlMs: isLowMemoryMode ? 60 * 1000 : 10 * 60 * 1000,
  scraperMaxConcurrency: isLowMemoryMode ? 1 : 6,
  hydrationBatchLimit: isLowMemoryMode ? 1 : 6,
  sqlitePageCacheKB: isLowMemoryMode ? 6144 : 49152,
  sqliteMmapBytes: 0,
  sqliteTempStore: isLowMemoryMode ? 'FILE' : 'MEMORY',
  authSqlitePageCacheKB: isLowMemoryMode ? 512 : 2048,
  workerChunkSize: isLowMemoryMode ? 30 : 100,
  zlibMemLevel: isLowMemoryMode ? 3 : 7,
  zlibLevel: isLowMemoryMode ? 4 : 6,
} as const;

let lastInboundActivityAt = Date.now();

export function recordInboundActivity(): void {
  lastInboundActivityAt = Date.now();
}

export function getIdleMs(): number {
  return Math.max(0, Date.now() - lastInboundActivityAt);
}

export function getRuntimeMemoryStats() {
  const mem = process.memoryUsage();
  const toMB = (bytes: number) => Number((bytes / (1024 * 1024)).toFixed(1));
  return {
    rssMB: toMB(mem.rss),
    heapUsedMB: toMB(mem.heapUsed),
    heapTotalMB: toMB(mem.heapTotal),
    externalMB: toMB(mem.external),
    ramBudgetMB,
    idleMs: getIdleMs(),
    isLowMemoryMode,
    isRailwayRuntime,
  };
}
