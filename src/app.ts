import express, { Express } from 'express';
import compression from 'compression';
import { toNodeHandler } from 'better-auth/node';
import { ACCOUNT_MANAGEMENT_ENABLED } from './core/accessConfig.js';
import { auth, ensureAuthSchemaReady } from './core/auth.js';
import { fixturesRouter } from './routes/fixturesRouter.js';
import { settingsRouter } from './routes/settingsRouter.js';
import { providersRouter } from './routes/providersRouter.js';
import { statsRouter } from './routes/statsRouter.js';
import { errorsRouter } from './routes/errorsRouter.js';
import { betsRouter } from './routes/betsRouter.js';
import { reconcileRouter } from './routes/reconcileRouter.js';
import { publicRouter } from './routes/publicRouter.js';
import { accountRouter } from './routes/accountRouter.js';
import { syncRouter } from './routes/syncRouter.js';
import {
  getPersistentStorageInfo,
  getPersistentVolumeUsage,
  probePersistentVolumeHealth,
} from './core/dataDir.js';
import { getRuntimeMemoryStats, recordInboundActivity, runtimeConstraints } from './core/runtimeProfile.js';
import { getBootReadinessSnapshot } from './core/bootReadiness.js';
import { isLoadDataEnabled, isSqliteEnabled, probeSqliteReadiness } from './core/sqliteClient.js';

const LARGE_PAYLOAD_PATHS = new Set([
  '/api/fixtures/history/export',
  '/api/fixtures/predictions/evaluate-imported',
  '/api/fixtures/predictions/backtest-compare',
  '/api/settings/browser-db-restore',
]);

function createApp(): Express {
  const app = express();
  app.set('trust proxy', 1);

  // Socket timeout guard to prevent hung connections behind reverse proxies
  app.use((req, res, next) => {
    req.setTimeout(120000, () => {
      if (!res.headersSent) {
        res.status(504).json({ success: false, error: 'Gateway timeout - server took too long to respond' });
      }
    });
    next();
  });

  app.use(
    compression({
      threshold: 1024,
      memLevel: runtimeConstraints.zlibMemLevel,
      level: runtimeConstraints.zlibLevel,
    })
  );

  // Record user/API traffic (ignore health probes) so background outbound tasks pause during idle for Railway sleep
  app.use((req, _res, next) => {
    if (req.path !== '/api/health' && req.path !== '/health') {
      recordInboundActivity();
    }
    next();
  });

  // Mount Better Auth handler BEFORE express.json/urlencoded so streams are not pre-consumed
  const authHandler = toNodeHandler(auth);
  const handleAuthRequest = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!ACCOUNT_MANAGEMENT_ENABLED) {
      if (req.path === '/get-session' || req.path.endsWith('/get-session')) {
        return res.json(null);
      }
      return res.status(403).json({
        success: false,
        accountManagementDisabled: true,
        error: 'Account management is currently disabled. Public access is enabled.',
      });
    }
    try {
      await ensureAuthSchemaReady();
      return await authHandler(req, res);
    } catch (err) {
      return next(err);
    }
  };
  app.all('/api/auth/*', handleAuthRequest);
  app.all('/auth/*', handleAuthRequest);

  const defaultJsonParser = express.json({ limit: '2mb' });
  const defaultUrlencodedParser = express.urlencoded({ extended: true, limit: '2mb' });

  app.use((req, res, next) => {
    const normalizedPath = req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
    if (LARGE_PAYLOAD_PATHS.has(normalizedPath)) {
      return next();
    }
    return defaultJsonParser(req, res, (err) => {
      if (err) return next(err);
      return defaultUrlencodedParser(req, res, next);
    });
  });

  const healthHandler = (_req: express.Request, res: express.Response) => {
    const storage = getPersistentStorageInfo();
    const boot = getBootReadinessSnapshot();
    const volumeHealth = probePersistentVolumeHealth();
    const sqliteHealth = probeSqliteReadiness();
    const isRailway = Boolean(runtimeConstraints.isRailwayRuntime || storage.isRailwayVolume);
    const liveLoadDataEnabled = isLoadDataEnabled();
    const liveSqliteEnabled = isSqliteEnabled();
    const effectiveVolumeReady = volumeHealth.ready;
    const effectiveSqliteReady = liveLoadDataEnabled && liveSqliteEnabled
      ? Boolean(sqliteHealth.enabled && sqliteHealth.initialized && sqliteHealth.readable)
      : !liveSqliteEnabled
      ? true
      : Boolean(sqliteHealth.initialized && sqliteHealth.readable);
    const isDegraded = boot.stage === 'degraded';
    const effectiveReady = isDegraded
      ? true
      : Boolean(boot.ready && effectiveVolumeReady && effectiveSqliteReady);
    const effectiveStage = !boot.ready
      ? boot.stage
      : isDegraded
      ? 'degraded'
      : !effectiveVolumeReady || (liveSqliteEnabled && !effectiveSqliteReady)
      ? 'database'
      : boot.stage;

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json({
      status: 'ok',
      engine: 'Poisson Football Prediction & Analytics Engine',
      timestamp: new Date().toISOString(),
      database: 'Local SQLite (better-sqlite3)',
      storageSource: storage.source,
      railwayVolumeMounted: storage.isRailwayVolume,
      volumeMounted: volumeHealth.mounted,
      volumeWritable: volumeHealth.writable,
      volumeReady: effectiveVolumeReady,
      isRailway,
      ready: effectiveReady,
      stage: effectiveStage,
      bootId: boot.bootId,
      authReady: boot.authReady,
      sqliteReady: effectiveSqliteReady,
      sqliteInitialized: sqliteHealth.initialized,
      sqliteDbExists: sqliteHealth.dbExists,
      sqliteReadable: sqliteHealth.readable,
      sqliteSizeBytes: sqliteHealth.sizeBytes,
      loadDataEnabled: liveLoadDataEnabled,
      boot: {
        ...boot,
        ready: effectiveReady,
        stage: effectiveStage,
        loadDataEnabled: liveLoadDataEnabled,
        volumeMounted: volumeHealth.mounted,
        volumeReady: effectiveVolumeReady,
        sqliteReady: effectiveSqliteReady,
        sqliteInitialized: sqliteHealth.initialized,
        sqliteDbExists: sqliteHealth.dbExists,
        sqliteSizeBytes: sqliteHealth.sizeBytes,
      },
      runtime: getRuntimeMemoryStats(),
      volume: getPersistentVolumeUsage(),
    });
  };

  app.get('/api/health', healthHandler);
  app.get('/health', healthHandler);

  // Mount public & account routers
  app.use('/api/public', publicRouter);
  app.use('/api/account', accountRouter);

  // Mount active API routers under /api/...
  app.use('/api/fixtures', fixturesRouter);
  app.use('/api/settings', settingsRouter);
  app.use('/api/providers', providersRouter);
  app.use('/api/stats', statsRouter);
  app.use('/api/errors', errorsRouter);
  app.use('/api/bets', betsRouter);
  app.use('/api/reconcile-now', reconcileRouter);
  app.use('/api/sync', syncRouter);

  // Express global error handler
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status =
      typeof err?.status === 'number' && err.status >= 400 && err.status < 600
        ? err.status
        : typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : 500;
    if (status >= 500) {
      console.error('[App Server Error]', err);
    }
    if (!res.headersSent) {
      res.status(status).json({
        success: false,
        error: status === 413 ? 'Request payload too large' : status < 500 ? err?.message || 'Bad request' : 'Internal server error',
      });
    }
  });

  return app;
}

export const app = createApp();
