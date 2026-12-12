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

  // Synchronously restore persisted Load Data gate flags before listening so early
  // /api/settings/storage-status requests immediately reflect the persisted ON/OFF state.
  let restored = { enabled: false, sqliteGate: { enabled: false }, scrapingGate: { enabled: false } } as ReturnType<typeof restoreLoadDataGateIfPersisted>;
  try {
    restored = restoreLoadDataGateIfPersisted();
  } catch (err: any) {
    console.warn('[Server] Gate restore notice:', err?.message || err);
  }

  // Bind and listen on PORT immediately so reverse proxies (Cloud Run, Railway, Envoy)
  // receive immediate TCP connections rather than ECONNREFUSED 502 Bad Gateway while subsystems initialize
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Football Prediction Engine server running on http://0.0.0.0:${PORT}`);
  });

  // Prevent 502 Bad Gateway races behind Railway / Envoy load balancers (60s proxy keep-alive)
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 60000;

  // Ensure Better Auth tables & migrations are ready when account management is enabled
  if (ACCOUNT_MANAGEMENT_ENABLED) {
    await ensureAuthSchemaReady().catch((err) => {
      console.warn('[AuthDB] Startup migration notice:', err?.message || err);
    });
  }

  const bootstrapDelayMs = runtimeConstraints.isLowMemoryMode ? 12000 : 4000;

  // Asynchronously finish initializing DB tables and background calibration without delaying port listening
  if (restored.enabled) {
    await db.init().catch(() => {});
    await predictionsDb.init().catch(() => {});
    pruneAndCheckpointAuthDb();
    runSqliteStorageMaintenance({ quiet: true, vacuumIfTight: runtimeConstraints.isLowMemoryMode });
    // Defer bootstrap calibration so waking requests & healthchecks stay instant on 1 vCPU
    setTimeout(() => {
      ServerEngine.scheduleCalibrationBootstrapIfNeeded();
    }, bootstrapDelayMs);
    console.log(
      `[SQLite] Restored persisted Load Data state (sqlite=${restored.sqliteGate.enabled}, scraping=${restored.scrapingGate.enabled}).`
    );
  } else {
    pruneAndCheckpointAuthDb();
    const gate = getSqliteGateState();
    console.log(
      `[SQLite] Startup initialization blocked (enabled=${gate.enabled}, dbExists=${gate.dbExists}). Waiting for manual switch.`
    );
  }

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

  const distPath = path.join(process.cwd(), 'dist');
  const distIndexPath = path.join(distPath, 'index.html');
  const isProdEnv = process.env.NODE_ENV === 'production';

  // Vite integration: development middleware when Vite is available in non-production, otherwise static production serving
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

  let shuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Server] Received ${signal}; checkpointing SQLite & closing server cleanly...`);
    clearInterval(idleHousekeeper);
    try {
      closeSqliteDb();
    } catch {}
    try {
      closeAuthDb();
    } catch {}
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };

  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
