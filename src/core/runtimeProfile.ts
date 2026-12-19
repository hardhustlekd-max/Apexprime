import os from 'os';

const isRailwayRuntime = Boolean(
  process.env.RAILWAY_ENVIRONMENT ||
    process.env.RAILWAY_ENVIRONMENT_ID ||
    process.env.RAILWAY_SERVICE_ID ||
    process.env.RAILWAY_PROJECT_ID ||
    process.env.RAILWAY_PUBLIC_DOMAIN
);

const totalSystemRamMB = Math.round(os.totalmem() / (1024 * 1024));
const envLowMem = process.env.LOW_MEMORY_MODE;
const isLowMemoryMode =
  envLowMem === '1' ||
  envLowMem === 'true' ||
  (envLowMem !== '0' && envLowMem !== 'false' && (isRailwayRuntime || totalSystemRamMB <= 1024));

const ramBudgetMB = isLowMemoryMode ? 512 : Math.max(512, Math.min(2048, totalSystemRamMB));

export const runtimeConstraints = {
  isRailwayRuntime,
  isLowMemoryMode,
  ramBudgetMB,
  loggerMaxEntries: isLowMemoryMode ? 100 : 300,
  idleCacheTrimMs: 3 * 60 * 1000,
  pressureCheckIntervalMs: 45_000,
  softTrimRssRatio: 0.65,
  hardTrimRssRatio: 0.78,
  workerQueryCacheMax: isLowMemoryMode ? 8 : 32,
  workerHistoryQueryCacheMax: isLowMemoryMode ? 4 : 12,
  workerLiveQueryCacheMax: isLowMemoryMode ? 4 : 16,
  workerResponseCacheMaxBytes: isLowMemoryMode ? 6 * 1024 * 1024 : 24 * 1024 * 1024,
  workerMaxSingleEntryBytes: isLowMemoryMode ? 2 * 1024 * 1024 : 8 * 1024 * 1024,
  historicalUniverseTtlMs: isLowMemoryMode ? 2 * 60 * 1000 : 10 * 60 * 1000,
  scraperMaxConcurrency: isLowMemoryMode ? 2 : 6,
  hydrationBatchLimit: isLowMemoryMode ? 2 : 6,
  sqlitePageCacheKB: isLowMemoryMode ? 12288 : 49152,
  sqliteMmapBytes: isLowMemoryMode ? 0 : 64 * 1024 * 1024,
  sqliteTempStore: isLowMemoryMode ? 'FILE' : 'MEMORY',
  authSqlitePageCacheKB: isLowMemoryMode ? 1024 : 2048,
  workerChunkSize: isLowMemoryMode ? 40 : 100,
  zlibMemLevel: isLowMemoryMode ? 4 : 7,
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
