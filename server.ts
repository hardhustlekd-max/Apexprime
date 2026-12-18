import express from 'express';
import fs from 'fs';
import path from 'path';
import { app } from './src/app.js';
import { ACCOUNT_MANAGEMENT_ENABLED } from './src/core/accessConfig.js';
import { ensureAuthSchemaReady } from './src/core/auth.js';
import { closeAuthDb, pruneAndCheckpointAuthDb } from './src/core/authDb.js';
import { getPersistentStorageInfo } from './src/core/dataDir.js';
import { getRuntimeMemoryStats, getIdleMs, runtimeConstraints } from './src/core/runtimeProfile.js';
import {
  closeSqliteDb,
  getSqliteGateState,
  isSqliteEnabled,
  restoreLoadDataGateIfPersisted,
  runSqliteStorageMaintenance,
} from './src/core/sqliteClient.js';
import { db } from './src/core/db.js';
import { predictionsDb } from './src/core/predictionsDb.js';
import { ServerEngine } from './src/core/serverEngine.js';
import { fixturesWorkerService } from './src/services/fixturesWorkerService.js';
import { loggerService } from './src/services/loggerService.js';
import { melbetOddsService } from './src/services/melbetOddsService.js';
import { hydrationWorkerService } from './src/services/hydrationWorkerService.js';
import { syncJobService } from './src/services/syncJobService.js';

// Top-level crash guards: Prevent unhandled rejections or uncaught exceptions from abruptly terminating the container
process.on('uncaughtException', (err) => {
  console.error('[Fatal UncaughtException Guard]', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Fatal UnhandledRejection Guard]', reason);
});

// Enforce HMR disabled in AI Studio dev server environment to prevent WebSocket errors
process.env.DISABLE_HMR = 'true';

async function startServer() {
  loggerService.setMaxLogs(runtimeConstraints.loggerMaxEntries);
  const parsedPort = Number.parseInt(process.env.PORT ?? '', 10);
  const PORT = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3000;

  const storageInfo = getPersistentStorageInfo();
  console.log(
    `[Storage] Persistent directory resolved: ${storageInfo.dataDir} (source=${storageInfo.source}, railwayVolume=${storageInfo.isRailwayVolume})`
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

  const distPath = path.join(process.cwd(), 'dist');
  const distIndexPath = path.join(distPath, 'index.html');
  const isRailwayEnv = Boolean(
    process.env.RAILWAY_ENVIRONMENT ||
      process.env.RAILWAY_ENVIRONMENT_ID ||
      process.env.RAILWAY_SERVICE_ID
  );
  const isProdEnv = process.env.NODE_ENV === 'production' || (isRailwayEnv && fs.existsSync(distIndexPath));

  // Register Vite dev middleware or production static asset serving BEFORE listening
  // so neither '/' nor '/api/health' ever 404s while DB subsystems initialize.
  let useViteDevMiddleware = !isProdEnv;
  if (useViteDevMiddleware) {
    try {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: {
          middlewareMode: true,
          hmr: false,
          watch: null,
        },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } catch (err) {
      if (fs.existsSync(distIndexPath)) {
        console.warn('[Server] Vite dev dependency unavailable; serving static production build from dist/.');
        useViteDevMiddleware = false;
      } else {
        throw err;
      }
    }
  }

  if (!useViteDevMiddleware) {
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
  }

  // Bind and listen on PORT immediately so reverse proxies (Cloud Run, Railway, Envoy)
  // receive immediate TCP connections and instant 200 OK /api/health responses.
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Football Prediction Engine server running on http://0.0.0.0:${PORT}`);
  });

  // Prevent 502 Bad Gateway races behind Railway / Envoy load balancers (60s proxy keep-alive)
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 60000;

  // Zero-outbound idle memory & storage housekeeper: frees transient RAM caches after 3m of inactivity
  let lastIdleTrimmedAt = 0;
  const idleHousekeeper = setInterval(() => {
    const idleMs = getIdleMs();
    if (idleMs >= runtimeConstraints.idleCacheTrimMs && Date.now() - lastIdleTrimmedAt >= runtimeConstraints.idleCacheTrimMs) {
      lastIdleTrimmedAt = Date.now();
      fixturesWorkerService.trimIdleMemory();
      melbetOddsService.trimIdleCaches();
      pruneAndCheckpointAuthDb();
      if (isSqliteEnabled()) {
        runSqliteStorageMaintenance({ quiet: true, vacuumIfTight: false });
      }
      const mem = getRuntimeMemoryStats();
      if (mem.rssMB > mem.ramBudgetMB * 0.72 && typeof global.gc === 'function') {
        try {
          global.gc();
        } catch {}
      }
    }
  }, 90_000);
  if (typeof idleHousekeeper.unref === 'function') {
    idleHousekeeper.unref();
  }

  // Defer SQLite schema checks, DB init, and auth migrations until after server is listening
  const bootstrapDelayMs = runtimeConstraints.isLowMemoryMode ? 12000 : 4000;
  setImmediate(() => {
    void (async () => {
      try {
        if (ACCOUNT_MANAGEMENT_ENABLED) {
          await ensureAuthSchemaReady().catch((err) => {
            console.warn('[AuthDB] Startup migration notice:', err?.message || err);
          });
        }

        if (restored.enabled) {
          await db.init().catch((err) => {
            console.warn('[SQLite] Deferred db.init notice:', err?.message || err);
          });
          await predictionsDb.init().catch((err) => {
            console.warn('[SQLite] Deferred predictionsDb.init notice:', err?.message || err);
          });
          void fixturesWorkerService.prewarmCachesOnBoot().catch((err) => {
            console.warn('[FixturesWorker] Boot pre-warm error:', err?.message || err);
          });
          pruneAndCheckpointAuthDb();
          runSqliteStorageMaintenance({ quiet: true, vacuumIfTight: false });
          setTimeout(() => {
            ServerEngine.scheduleCalibrationBootstrapIfNeeded();
            syncJobService.resumeInterruptedJobsOnBoot();
            hydrationWorkerService.resumeIfPending();
          }, bootstrapDelayMs);
          console.log(
            `[SQLite] Active primary SQLite storage initialized (sqlite=${restored.sqliteGate.enabled}, scraping=${restored.scrapingGate.enabled}).`
          );
        } else {
          pruneAndCheckpointAuthDb();
          const gate = getSqliteGateState();
          console.log(
            `[SQLite] Startup initialization paused (enabled=${gate.enabled}, dbExists=${gate.dbExists}). Waiting for manual switch.`
          );
        }
      } catch (err: any) {
        console.warn('[Server] Deferred startup notice:', err?.message || err);
      }
    })();
  });

  // Shutdown handler: prevent background async work from re-opening SQLite after closing
  let shuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Server] Received ${signal}; checkpointing SQLite & closing server cleanly...`);
    clearInterval(idleHousekeeper);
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
