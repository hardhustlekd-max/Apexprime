import { loggerService } from './src/services/loggerService.js';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { app } from './src/app.js';
import { ACCOUNT_MANAGEMENT_ENABLED } from './src/core/accessConfig.js';
import { ensureAuthSchemaReady } from './src/core/auth.js';
import { authDb, closeAuthDb, pruneAndCheckpointAuthDb } from './src/core/authDb.js';
import { getPersistentStorageInfo, probePersistentVolumeHealth, logPersistentStorageSummary } from './src/core/dataDir.js';
import { getRuntimeMemoryStats, getIdleMs, runtimeConstraints } from './src/core/runtimeProfile.js';
import { updateBootReadiness } from './src/core/bootReadiness.js';
import {
  closeSqliteDb,
  getSqliteGateState,
  isSqliteEnabled,
  probeSqliteReadiness,
  restoreLoadDataGateIfPersisted,
  shrinkSqliteMemory,
} from './src/core/sqliteClient.js';
import { db } from './src/core/db.js';
import { predictionsDb } from './src/core/predictionsDb.js';
import { ServerEngine } from './src/core/serverEngine.js';
import { fixturesWorkerService } from './src/services/fixturesWorkerService.js';
import { flashscoreScraperService } from './src/services/flashscoreScraperService.js';
import { melbetOddsService } from './src/services/melbetOddsService.js';
import { hydrationWorkerService } from './src/services/hydrationWorkerService.js';
import { completenessService } from './src/core/completenessService.js';
import { syncJobService } from './src/services/syncJobService.js';

// Top-level crash guards: log unhandled rejections, and fail fast on uncaught exceptions so a
// corrupted runtime state cannot spin indefinitely burning container resources.
process.on('uncaughtException', (err) => {
  console.error('[Fatal UncaughtException]', err);
  setTimeout(() => process.exit(1), 500).unref();
});

process.on('unhandledRejection', (reason) => {
  console.error('[UnhandledRejection Guard]', reason);
});

// Enforce HMR disabled in AI Studio dev server environment to prevent WebSocket errors
process.env.DISABLE_HMR = 'true';

function resolveServerPort(isRailwayEnv: boolean): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--port=')) {
      const val = Number.parseInt(arg.slice('--port='.length), 10);
      if (Number.isFinite(val) && val > 0) return val;
    } else if ((arg === '--port' || arg === '-p') && i + 1 < args.length) {
      const val = Number.parseInt(args[i + 1], 10);
      if (Number.isFinite(val) && val > 0) return val;
    }
  }

  const parsedPort = Number.parseInt(process.env.PORT ?? '', 10);
  const nginxPort = Number.parseInt(process.env.NGINX_PORT ?? '', 10);
  const defaultAppPort = Number.parseInt(process.env.DEFAULT_APP_PORT ?? '', 10);
  const fallbackPort = Number.isFinite(defaultAppPort) && defaultAppPort > 0 ? defaultAppPort : 3000;

  if (
    process.env.NODE_ENV !== 'production' &&
    !isRailwayEnv &&
    Number.isFinite(nginxPort) &&
    parsedPort === nginxPort
  ) {
    return fallbackPort;
  }

  return Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : fallbackPort;
}

const yieldEventLoop = (ms = 25): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function startServer() {
  loggerService.setMaxLogs(runtimeConstraints.loggerMaxEntries);

  const distPath = path.join(process.cwd(), 'dist');
  const distIndexPath = path.join(distPath, 'index.html');
  const isRailwayEnv = Boolean(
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
  const PORT = resolveServerPort(isRailwayEnv);

  const storageInfo = getPersistentStorageInfo();
  const initialVolumeProbe = probePersistentVolumeHealth();
  // Startup guard log: dir, source, volume mount verification, DB path,
  // whether the DB exists and its size — everything needed to diagnose a
  // "data lost on deploy" report from logs alone. On Railway with no volume
  // mounted, dataDir resolution already threw above and the process never
  // reaches this line.
  logPersistentStorageSummary();
  console.log(
    `[Storage] Persistent directory resolved: ${storageInfo.dataDir} (source=${storageInfo.source}, railwayVolume=${storageInfo.isRailwayVolume}, mountPoint=${String(storageInfo.isMountPoint)}, mounted=${initialVolumeProbe.mounted}, dbExists=${initialVolumeProbe.dbExists})`
  );

  // Restore persisted Load Data flags synchronously (deferring schema checks) so app.listen binds immediately for healthchecks
  let restored = { enabled: false, sqliteGate: { enabled: false }, scrapingGate: { enabled: false } } as ReturnType<
    typeof restoreLoadDataGateIfPersisted
  >;
  try {
    restored = restoreLoadDataGateIfPersisted({ deferSchemaInit: true });
  } catch (err: any) {
    console.warn('[Server] Gate restore notice:', err?.message || err);
  }
  updateBootReadiness({
    stage: 'starting',
    loadDataEnabled: Boolean(restored.enabled),
    authReady: !ACCOUNT_MANAGEMENT_ENABLED,
    volumeMounted: initialVolumeProbe.mounted,
    volumeReady: initialVolumeProbe.ready,
    sqliteDbExists: initialVolumeProbe.dbExists,
    sqliteSizeBytes: initialVolumeProbe.dbSizeBytes,
  });

  const isProdEnv = process.env.NODE_ENV === 'production' || (isRailwayEnv && fs.existsSync(distIndexPath));

  const mountStaticProduction = () => {
    if (!fs.existsSync(distIndexPath)) {
      throw new Error(`Production frontend bundle missing at ${distIndexPath}. Run "npm run build" first.`);
    }
    const assetsPath = path.join(distPath, 'assets');
    if (fs.existsSync(assetsPath)) {
      app.use('/assets', express.static(assetsPath, { maxAge: '7d', immutable: true }));
    }
    app.use(
      express.static(distPath, {
        maxAge: '1h',
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('index.html') || filePath.endsWith('sw.js')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          }
        },
      })
    );
    app.use('/api', (_req, res) => {
      res.status(404).json({ error: 'API endpoint not found' });
    });
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(distIndexPath);
    });
  };

  // Start Vite dev middleware asynchronously BEFORE listening, without blocking app.listen(PORT)
  // so '/api/health' responds immediately while page requests cleanly await Vite readiness.
  if (!isProdEnv) {
    let viteMiddlewares: express.RequestHandler | null = null;
    let fallbackStaticReady = false;
    const viteInitPromise = import('vite')
      .then(({ createServer: createViteServer }) =>
        createViteServer({
          server: {
            middlewareMode: true,
            hmr: false,
            ws: false,
            watch: null,
          },
          appType: 'spa',
        })
      )
      .then((vite) => {
        viteMiddlewares = vite.middlewares;
        return vite;
      })
      .catch((err) => {
        if (fs.existsSync(distIndexPath)) {
          console.warn('[Server] Vite dev middleware unavailable; falling back to static build in dist/.');
          fallbackStaticReady = true;
          mountStaticProduction();
          return null;
        }
        console.error('[Server] Failed to initialize Vite dev middleware:', err);
        throw err;
      });

    app.use((req, res, next) => {
      if (req.path.startsWith('/api/') || req.path === '/api' || req.path === '/health') {
        return next();
      }
      if (viteMiddlewares) {
        return viteMiddlewares(req, res, next);
      }
      if (fallbackStaticReady) {
        return next();
      }
      viteInitPromise
        .then(() => {
          if (viteMiddlewares) {
            viteMiddlewares(req, res, next);
          } else {
            next();
          }
        })
        .catch(next);
    });
  } else {
    mountStaticProduction();
  }

  // Bind and listen on PORT immediately so reverse proxies (Cloud Run, Railway, Envoy)
  // receive immediate TCP connections and instant 200 OK /api/health responses.
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Football Prediction Engine server running on http://0.0.0.0:${PORT}`);
    // perf/free-tier: log the real memory position at boot (configured heap limit
    // from HEAP_LIMIT_MB, RSS/heap actually in use, and the runtime budget) so
    // Railway Free-tier pressure is visible in logs instead of guessed at.
    const bootMem = getRuntimeMemoryStats();
    console.log(
      `[Perf] boot memory: rss=${bootMem.rssMB}MB heapUsed=${bootMem.heapUsedMB}MB heapTotal=${bootMem.heapTotalMB}MB heapLimit=${runtimeConstraints.heapLimitMB}MB ramBudget=${bootMem.ramBudgetMB}MB lowMemory=${bootMem.isLowMemoryMode}`
    );
  });

  // Prevent 502 Bad Gateway races behind Railway / Envoy load balancers (60s proxy keep-alive)
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 60000;

  // Pressure-aware + idle memory governor: releases transient caches during idle periods
  // OR whenever RSS crosses soft (65%) / hard (78%) budget thresholds even under active polling.
  let lastIdleTrimmedAt = 0;
  let lastPressureTrimAt = 0;
  let lastAuthPruneAt = 0;
  // perf/free-tier: on soft pressure, trim only cheap scraper/response caches
  // first (Melbet listing/search, SQLite page cache, auth prune, GC). The
  // expensive prediction indexes (historical universe + fixture index) are only
  // dropped on hard/critical pressure or idle, so a busy-but-not-critical server
  // stops rebuilding its model on every governor tick.
  const runMemoryTrim = (
    aggressive: boolean,
    includeFixturesIndex = aggressive,
    includePredictionIndexes = true
  ) => {
    const now = Date.now();
    melbetOddsService.trimIdleCaches(aggressive);
    if (includePredictionIndexes) {
      ServerEngine.invalidateHistoricalUniverseCache();
    }
    predictionsDb.trimMemoryCache();
    completenessService.invalidateCache();
    shrinkSqliteMemory(aggressive);
    try {
      authDb.pragma('shrink_memory');
    } catch {}
    if (includeFixturesIndex) {
      fixturesWorkerService.trimIdleMemory();
      syncJobService.trimCompletedJobs(aggressive ? 0 : 1);
      flashscoreScraperService.clearCaches();
    }
    if (aggressive || now - lastAuthPruneAt >= 20 * 60_000) {
      lastAuthPruneAt = now;
      pruneAndCheckpointAuthDb();
    }
    if ((aggressive || runtimeConstraints.isLowMemoryMode) && typeof global.gc === 'function') {
      try {
        global.gc();
      } catch {}
    }
  };

  const memoryGovernor = setInterval(() => {
    const now = Date.now();
    const idleMs = getIdleMs();
    const mem = getRuntimeMemoryStats();
    const isCriticalPressure = mem.rssMB >= mem.ramBudgetMB * runtimeConstraints.criticalRssRatio;
    const isHardPressure = mem.rssMB >= mem.ramBudgetMB * runtimeConstraints.hardTrimRssRatio;
    const isSoftPressure = mem.rssMB >= mem.ramBudgetMB * runtimeConstraints.softTrimRssRatio;

    if (isCriticalPressure && now - lastPressureTrimAt >= 8_000) {
      lastPressureTrimAt = now;
      runMemoryTrim(true, true);
      return;
    }

    if (isHardPressure && now - lastPressureTrimAt >= 15_000) {
      lastPressureTrimAt = now;
      runMemoryTrim(true, true);
      return;
    }

    if (isSoftPressure && now - lastPressureTrimAt >= 30_000) {
      lastPressureTrimAt = now;
      // perf/free-tier: soft pressure trims scraper/response caches only —
      // prediction indexes survive (see runMemoryTrim).
      runMemoryTrim(false, false, false);
      return;
    }

    if (idleMs >= runtimeConstraints.idleCacheTrimMs && now - lastIdleTrimmedAt >= runtimeConstraints.idleCacheTrimMs) {
      lastIdleTrimmedAt = now;
      runMemoryTrim(runtimeConstraints.isLowMemoryMode, true);
    }
  }, runtimeConstraints.pressureCheckIntervalMs);
  if (typeof memoryGovernor.unref === 'function') {
    memoryGovernor.unref();
  }

  // Defer SQLite schema checks, DB init, and auth migrations until after server is listening,
  // yielding between synchronous better-sqlite3 steps so HTTP health/root probes stay sub-10ms.
  // perf/free-tier: was 20s in low-memory mode, which left the app unusable for
  // 20s after every Railway sleep/wake. 4s everywhere — DB init already yields
  // between synchronous steps, so the delay buys nothing.
  const bootstrapDelayMs = 4000;
  setTimeout(() => {
    void (async () => {
      let bootError: string | null = null;
      try {
        if (ACCOUNT_MANAGEMENT_ENABLED) {
          updateBootReadiness({ stage: 'auth' });
          await ensureAuthSchemaReady().catch((err) => {
            bootError = bootError || String(err?.message || err).slice(0, 140);
            console.warn('[AuthDB] Startup migration notice:', err?.message || err);
          });
          updateBootReadiness({ authReady: true });
          await yieldEventLoop();
        } else {
          updateBootReadiness({ authReady: true });
        }

        if (restored.enabled) {
          updateBootReadiness({ stage: 'database', loadDataEnabled: true });

          // Wait briefly on Railway if the persistent volume is still attaching after sleep/restart
          let volumeProbe = probePersistentVolumeHealth();
          if (isRailwayEnv && storageInfo.isRailwayVolume && !volumeProbe.ready) {
            for (let waitAttempt = 0; waitAttempt < 12; waitAttempt++) {
              updateBootReadiness({
                stage: 'database',
                ready: false,
                volumeMounted: volumeProbe.mounted,
                volumeReady: volumeProbe.ready,
                sqliteDbExists: volumeProbe.dbExists,
                sqliteSizeBytes: volumeProbe.dbSizeBytes,
              });
              await yieldEventLoop(1000);
              volumeProbe = probePersistentVolumeHealth();
              if (volumeProbe.ready) break;
            }
          }
          updateBootReadiness({
            volumeMounted: volumeProbe.mounted,
            volumeReady: volumeProbe.ready,
            sqliteDbExists: volumeProbe.dbExists,
            sqliteSizeBytes: volumeProbe.dbSizeBytes,
          });
          if (!volumeProbe.ready) {
            bootError = bootError || 'Persistent volume is not mounted or writable yet.';
          }

          await db.init().catch((err) => {
            bootError = bootError || String(err?.message || err).slice(0, 140);
            console.warn('[SQLite] Deferred db.init notice:', err?.message || err);
          });
          await yieldEventLoop();
          await predictionsDb.init().catch((err) => {
            bootError = bootError || String(err?.message || err).slice(0, 140);
            console.warn('[SQLite] Deferred predictionsDb.init notice:', err?.message || err);
          });
          await yieldEventLoop();
          const sqliteProbe = probeSqliteReadiness();
          const sqliteReady = Boolean(
            isSqliteEnabled() && sqliteProbe.initialized && sqliteProbe.readable
          );
          if (!sqliteReady && sqliteProbe.error) {
            bootError = bootError || sqliteProbe.error;
          }
          updateBootReadiness({
            sqliteReady,
            sqliteInitialized: sqliteProbe.initialized,
            sqliteDbExists: sqliteProbe.dbExists,
            sqliteSizeBytes: sqliteProbe.sizeBytes,
            volumeMounted: volumeProbe.mounted,
            volumeReady: volumeProbe.ready,
          });

          if (!runtimeConstraints.isLowMemoryMode) {
            updateBootReadiness({ stage: 'warming' });
            await Promise.race([
              fixturesWorkerService.prewarmCachesOnBoot().catch((err) => {
                console.warn('[FixturesWorker] Boot pre-warm error:', err?.message || err);
              }),
              yieldEventLoop(8000),
            ]);
            await yieldEventLoop();
          } else {
            // perf/free-tier: small background pre-warm for today's fixtures only,
            // fire-and-forget and time-boxed to 8s, so the first request after a
            // cold start does not pay the full index build. The full pre-warm
            // (leagues catalog + featured tips) is still skipped in low-memory
            // mode; those load lazily on demand.
            console.log("[FixturesWorker] Low-memory mode: background pre-warm for today's fixtures only.");
            void Promise.race([
              fixturesWorkerService.prewarmTodayCachesOnBoot().catch((err) => {
                console.warn('[FixturesWorker] Boot pre-warm error:', err?.message || err);
              }),
              yieldEventLoop(8000),
            ]);
          }
          const finalVolumeProbe = probePersistentVolumeHealth();
          const finalSqliteProbe = probeSqliteReadiness();
          const finalSqliteReady = Boolean(
            isSqliteEnabled() && finalSqliteProbe.initialized && finalSqliteProbe.readable
          );
          updateBootReadiness({
            ready: true,
            stage: bootError || !finalVolumeProbe.ready || !finalSqliteReady ? 'degraded' : 'ready',
            sqliteReady: finalSqliteReady,
            sqliteInitialized: finalSqliteProbe.initialized,
            sqliteDbExists: finalSqliteProbe.dbExists,
            sqliteSizeBytes: finalSqliteProbe.sizeBytes,
            volumeMounted: finalVolumeProbe.mounted,
            volumeReady: finalVolumeProbe.ready,
            bootError,
          });
          pruneAndCheckpointAuthDb();
          lastAuthPruneAt = Date.now();
          await yieldEventLoop();
          setTimeout(() => {
            const mem = getRuntimeMemoryStats();
            const hasMemoryHeadroom = mem.rssMB < mem.ramBudgetMB * runtimeConstraints.softTrimRssRatio;
            if (!runtimeConstraints.isLowMemoryMode && hasMemoryHeadroom) {
              ServerEngine.scheduleCalibrationBootstrapIfNeeded();
            }
            syncJobService.resumeInterruptedJobsOnBoot();
            if (hasMemoryHeadroom) {
              hydrationWorkerService.resumeIfPending();
            }
          }, bootstrapDelayMs).unref?.();
          console.log(
            `[SQLite] Active primary SQLite storage initialized (sqlite=${restored.sqliteGate.enabled}, scraping=${restored.scrapingGate.enabled}).`
          );
        } else {
          updateBootReadiness({
            ready: true,
            stage: bootError ? 'degraded' : 'ready',
            sqliteReady: false,
            loadDataEnabled: false,
            bootError,
          });
          pruneAndCheckpointAuthDb();
          const gate = getSqliteGateState();
          console.log(
            `[SQLite] Startup initialization paused (enabled=${gate.enabled}, dbExists=${gate.dbExists}). Waiting for manual switch.`
          );
        }
      } catch (err: any) {
        updateBootReadiness({
          ready: true,
          stage: 'degraded',
          bootError: String(err?.message || err).slice(0, 140),
        });
        console.warn('[Server] Deferred startup notice:', err?.message || err);
      }
    })();
  }, 400).unref?.();

  // Shutdown handler: prevent background async work from re-opening SQLite after closing
  let shuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Server] Received ${signal}; checkpointing SQLite & closing server cleanly...`);
    clearInterval(memoryGovernor);
    try {
      hydrationWorkerService.stop();
    } catch {}
    try {
      closeSqliteDb({ forShutdown: true });
    } catch {}
    try {
      closeAuthDb();
    } catch {}
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2500).unref();
  };

  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGHUP', () => gracefulShutdown('SIGHUP'));
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
