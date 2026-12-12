import express from 'express';
import fs from 'fs';
import path from 'path';
import { app } from './src/app.js';
import { ensureAuthSchemaReady } from './src/core/auth.js';
import { RESOLVED_DATA_DIR } from './src/core/dataDir.js';
import { getSqliteGateState, restoreLoadDataGateIfPersisted } from './src/core/sqliteClient.js';
import { db } from './src/core/db.js';
import { predictionsDb } from './src/core/predictionsDb.js';
import { ServerEngine } from './src/core/serverEngine.js';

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
  const parsedPort = Number.parseInt(process.env.PORT ?? '', 10);
  const PORT = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3000;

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

  // Ensure Better Auth tables & migrations are ready
  await ensureAuthSchemaReady().catch((err) => {
    console.warn('[AuthDB] Startup migration notice:', err?.message || err);
  });

  if (process.env.NODE_ENV === 'production' && RESOLVED_DATA_DIR.source === 'LOCAL_DATA') {
    console.warn(
      '[Storage] Running in production without RAILWAY_VOLUME_MOUNT_PATH, DB_DIR, or DATA_DIR. Attach a Railway Volume to persist registered accounts and SQLite data across redeploys.'
    );
  } else {
    console.log(`[Storage] Persistent data directory: ${RESOLVED_DATA_DIR.dir} (${RESOLVED_DATA_DIR.source})`);
  }

  // Asynchronously finish initializing DB tables and background calibration without delaying port listening
  if (restored.enabled) {
    await db.init().catch(() => {});
    await predictionsDb.init().catch(() => {});
    // Defer bootstrap calibration to prevent event loop blocking during server startup
    setTimeout(() => {
      ServerEngine.scheduleCalibrationBootstrapIfNeeded();
    }, 4000);
    console.log(
      `[SQLite] Restored persisted Load Data state (sqlite=${restored.sqliteGate.enabled}, scraping=${restored.scrapingGate.enabled}).`
    );
  } else {
    const gate = getSqliteGateState();
    console.log(
      `[SQLite] Startup initialization blocked (enabled=${gate.enabled}, dbExists=${gate.dbExists}). Waiting for manual switch.`
    );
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
    app.use(express.static(distPath));
    app.use('/api', (_req, res) => {
      res.status(404).json({ error: 'API endpoint not found' });
    });
    app.get('*', (_req, res) => {
      res.sendFile(distIndexPath);
    });
  }
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
