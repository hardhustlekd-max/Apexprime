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
  loggerMaxEntries: isLowMemoryMode ? 150 : 400,
  idleCacheTrimMs: 3 * 60 * 1000,
  workerQueryCacheMax: isLowMemoryMode ? 24 : 64,
  workerLiveQueryCacheMax: isLowMemoryMode ? 12 : 24,
  scraperMaxConcurrency: isLowMemoryMode ? 4 : 6,
  sqlitePageCacheKB: isLowMemoryMode ? 32768 : 65536,
  sqliteMmapBytes: isLowMemoryMode ? 64 * 1024 * 1024 : 256 * 1024 * 1024,
  authSqlitePageCacheKB: isLowMemoryMode ? 2048 : 4096,
  workerChunkSize: isLowMemoryMode ? 40 : 100,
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
