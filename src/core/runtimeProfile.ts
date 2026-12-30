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
  ? Math.max(256, Math.min(380, effectiveRamMB))
  : Math.max(512, Math.min(2048, effectiveRamMB));

// Single heap-limit source of truth (perf/free-tier): HEAP_LIMIT_MB overrides,
// otherwise 320 MB in low-memory mode (Railway Free is a 512 MB container, so the
// heap must stay well under the container cap) and 512 MB otherwise. package.json
// `start` and the Dockerfile CMD both read this same env var — do not hard-code a
// second --max-old-space-size anywhere else.
const envHeapLimitMB = Number.parseInt(process.env.HEAP_LIMIT_MB || '', 10);
export const heapLimitMB =
  Number.isFinite(envHeapLimitMB) && envHeapLimitMB >= 128 && envHeapLimitMB <= 65536
    ? envHeapLimitMB
    : isLowMemoryMode
      ? 320
      : 512;

export const runtimeConstraints = {
  isRailwayRuntime,
  isLowMemoryMode,
  ramBudgetMB,
  heapLimitMB,
  loggerMaxEntries: isLowMemoryMode ? 50 : 150,
  idleCacheTrimMs: isLowMemoryMode ? 90 * 1000 : 3 * 60 * 1000,
  idlePauseBackgroundMs: isLowMemoryMode ? 4 * 60 * 1000 : 15 * 60 * 1000,
  pressureCheckIntervalMs: isLowMemoryMode ? 10_000 : 25_000,
  softTrimRssRatio: isLowMemoryMode ? 0.56 : 0.65,
  hardTrimRssRatio: isLowMemoryMode ? 0.68 : 0.78,
  criticalRssRatio: isLowMemoryMode ? 0.78 : 0.88,
  workerQueryCacheMax: isLowMemoryMode ? 4 : 32,
  workerHistoryQueryCacheMax: isLowMemoryMode ? 2 : 12,
  workerLiveQueryCacheMax: isLowMemoryMode ? 2 : 16,
  workerResponseCacheMaxBytes: isLowMemoryMode ? 2 * 1024 * 1024 : 24 * 1024 * 1024,
  workerMaxSingleEntryBytes: isLowMemoryMode ? 768 * 1024 : 8 * 1024 * 1024,
  // perf/free-tier: the universe is rebuilt from SQLite on every expiry, so a
  // 25s TTL in low-memory mode caused constant full rebuilds. 10 minutes matches
  // non-low-memory mode; freshness is still guarded by the signature check in
  // ServerEngine.getUnifiedHistoricalUniverse (any DB change invalidates it).
  historicalUniverseTtlMs: 10 * 60 * 1000,
  // Ingestion caps raised (skipped-matches fix): low-memory concurrency 1 -> 3
  // so the odds/H2H/standings lanes are not serialized to a single request.
  // The memory governor (soft/hard/critical RSS ratios + heap limit above)
  // is untouched and still sheds load under pressure.
  scraperMaxConcurrency: isLowMemoryMode ? 3 : 6,
  hydrationBatchLimit: isLowMemoryMode ? 3 : 6,
  sqlitePageCacheKB: isLowMemoryMode ? 3072 : 49152,
  sqliteMmapBytes: 0,
  sqliteTempStore: isLowMemoryMode ? 'FILE' : 'MEMORY',
  authSqlitePageCacheKB: isLowMemoryMode ? 256 : 2048,
  workerChunkSize: isLowMemoryMode ? 20 : 100,
  zlibMemLevel: isLowMemoryMode ? 2 : 7,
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

export function isMemoryPressured(level: 'soft' | 'hard' | 'critical' = 'hard'): boolean {
  const mem = process.memoryUsage();
  const rssMB = mem.rss / (1024 * 1024);
  const ratio =
    level === 'soft'
      ? runtimeConstraints.softTrimRssRatio
      : level === 'critical'
      ? runtimeConstraints.criticalRssRatio
      : runtimeConstraints.hardTrimRssRatio;
  return rssMB >= ramBudgetMB * ratio;
}
