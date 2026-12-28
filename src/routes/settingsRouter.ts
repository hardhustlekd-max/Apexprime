import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { Readable, Transform } from 'stream';
import express, { Router } from 'express';
import { AuthenticatedRequest, requireAdmin, requireAuth } from '../core/auth.js';
import { pruneAndCheckpointAuthDb, resetAuthDbToDefaults, saveUserPreferences } from '../core/authDb.js';
import { setActiveCalibrationProfile } from '../core/calibration.js';
import { db } from '../core/db.js';
import { leaguePerformanceDb } from '../core/leaguePerformanceDb.js';
import { predictionsDb } from '../core/predictionsDb.js';
import { DEFAULT_ENGINE_SETTINGS, EngineSettings } from '../core/types.js';
import { scraperCircuitBreaker } from '../services/flashscoreScraperService.js';
import {
  DATA_DIR,
  DB_PATH,
  createConsistentSqliteSnapshot,
  disableLoadDataManually,
  enableLoadDataManually,
  factoryResetSqliteDb,
  getAutoOptimizeDbEnabled,
  getDatabaseStorageReport,
  getLoadDataGateState,
  getSqliteDbStats,
  getSqliteGateState,
  isLoadDataEnabled,
  isSqliteEnabled,
  persistLoggingGateFile,
  readPersistedLoggingGate,
  replaceSqliteDbFromFile,
  runSqliteStorageMaintenance,
  setAutoOptimizeDbEnabled,
} from '../core/sqliteClient.js';
import { getPersistentStorageInfo, getPersistentVolumeUsage } from '../core/dataDir.js';
import { getRuntimeMemoryStats, runtimeConstraints } from '../core/runtimeProfile.js';
import { getScrapingGateState } from '../core/scrapingGate.js';
import { flashscoreScraperService } from '../services/flashscoreScraperService.js';
import { melbetOddsService } from '../services/melbetOddsService.js';
import { syncJobService } from '../services/syncJobService.js';
import { fixturesWorkerService } from '../services/fixturesWorkerService.js';
import { loggerService } from '../services/loggerService.js';
import { ServerEngine } from '../core/serverEngine.js';
import { computeLeagueVolatilities } from '../core/leagueVolatility.js';
import { invalidatePublicPerformanceCache } from '../services/publicMetricsService.js';
import { hydrationWorkerService } from '../services/hydrationWorkerService.js';
import { completenessService } from '../core/completenessService.js';

export const settingsRouter = Router();
settingsRouter.use(requireAuth);

settingsRouter.get('/', (req, res) => {
  try {
    const loggingGate = readPersistedLoggingGate();
    if (!isSqliteEnabled()) {
      return res.json({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        autoLoggingEnvForced: loggingGate.envForced,
        settings: {
          ...DEFAULT_ENGINE_SETTINGS,
          disableAutoLogging: loggingGate.disableAutoLogging,
        },
      });
    }
    const settings = db.getSettings() || DEFAULT_ENGINE_SETTINGS;
    res.json({
      success: true,
      sqliteBlocked: false,
      autoLoggingEnvForced: loggingGate.envForced,
      settings: {
        ...settings,
        disableAutoLogging: loggingGate.envForced
          ? true
          : (settings.disableAutoLogging ?? loggingGate.disableAutoLogging),
      },
    });
  } catch (err: any) {
    console.error('[SettingsRouter] Failed to get settings:', err);
    res.status(500).json({ success: false, error: 'Failed to get settings' });
  }
});

const getStorageStatusHandler = (_req: any, res: any) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  const stats = getSqliteDbStats();
  const gate = getSqliteGateState();
  const scrapingGate = getScrapingGateState();
  const loggingGate = readPersistedLoggingGate();
  const storageInfo = getPersistentStorageInfo();
  const volumeUsage = getPersistentVolumeUsage();
  const runtime = getRuntimeMemoryStats();
  const loadDataEnabled = gate.enabled && scrapingGate.enabled;
  res.json({
    success: true,
    loadDataEnabled,
    autoLoggingDisabled: loggerService.isAutoLoggingDisabled(),
    autoLoggingEnvForced: loggingGate.envForced,
    sqliteGate: gate,
    scrapingGate,
    storage: storageInfo,
    volumeUsage,
    runtime,
    storageEngine: {
      status: gate.enabled ? (gate.initialized ? 'ONLINE' : 'STANDBY') : 'BLOCKED',
      mode: gate.enabled ? 'LOCAL_SQLITE_WAL' : 'MANUAL_SWITCH_REQUIRED',
      isDevPreview: gate.isDevPreview,
      enabled: gate.enabled,
      initialized: gate.initialized,
      dbExists: gate.dbExists,
      blockedReason: gate.blockedReason,
      dbPath: stats.path,
      storageSource: storageInfo.source,
      railwayVolumeMounted: storageInfo.isRailwayVolume,
      volumeLimitMB: volumeUsage.volumeLimitMB,
      volumeUsagePct: volumeUsage.usagePct,
      sizeMB: stats.sizeMB,
      sizeBytes: stats.sizeBytes,
      journalMode: stats.journalMode,
      tableCounts: stats.tableCounts,
    },
    footballDb: {
      configured: gate.dbExists,
      status: gate.enabled ? 'CONNECTED' : 'BLOCKED',
      url: gate.enabled
        ? `Local SQLite (${stats.sizeMB} MB, ${stats.journalMode} Mode)`
        : gate.dbExists
        ? `Blocked (${stats.sizeMB} MB on disk — Load Data Off)`
        : 'Not initialized (No DB file on preview)',
      latencyMs: gate.enabled ? 1 : 0,
      sizeMB: stats.sizeMB,
    },
    predictionsDb: {
      configured: gate.dbExists,
      status: gate.enabled ? 'CONNECTED' : 'BLOCKED',
      url: gate.enabled
        ? `${DB_PATH} (${stats.tableCounts['predictions'] || 0} predictions)`
        : 'Load Data switched off',
      latencyMs: gate.enabled ? 1 : 0,
    },
  });
};

settingsRouter.get('/storage-status', getStorageStatusHandler);

settingsRouter.get('/browser-db-export', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  try {
    if (!fs.existsSync(DB_PATH)) {
      return res.status(404).json({ success: false, error: 'No SQLite database exists on the server to export.' });
    }
    const tempSnapshot = path.join(
      DATA_DIR,
      `.browser_export_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.db`
    );
    await createConsistentSqliteSnapshot(tempSnapshot);

    let stats: any = { sizeBytes: 0, tableCounts: {} };
    try {
      stats = getSqliteDbStats();
    } catch {}

    const fileSizeBytes = fs.existsSync(tempSnapshot) ? fs.statSync(tempSnapshot).size : (stats.sizeBytes || 0);
    if (fileSizeBytes === 0) {
      try { if (fs.existsSync(tempSnapshot)) fs.unlinkSync(tempSnapshot); } catch {}
      return res.status(500).json({ success: false, error: 'Generated database export snapshot is empty.' });
    }

    const isDownload = req.query.download === '1' || req.query.download === 'true';

    res.setHeader('x-db-size', String(fileSizeBytes));
    res.setHeader('x-table-counts', JSON.stringify(stats.tableCounts || {}));
    res.setHeader('x-updated-at', new Date().toISOString());
    res.setHeader('Access-Control-Expose-Headers', 'x-db-size, x-table-counts, x-updated-at');

    if (isDownload) {
      res.setHeader('Content-Disposition', 'attachment; filename="football_engine.db"');
    }
    res.setHeader('Content-Type', 'application/x-sqlite3');
    res.setHeader('Content-Length', String(fileSizeBytes));

    const stream = fs.createReadStream(tempSnapshot);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      try {
        stream.destroy();
      } catch {}
      try {
        if (fs.existsSync(tempSnapshot)) fs.unlinkSync(tempSnapshot);
      } catch {}
    };

    stream.on('error', (streamErr) => {
      cleanup();
      console.error('[BrowserDbExport] Stream error:', streamErr);
      if (!res.headersSent) {
        res.status(500).json({ success: false, error: 'Failed to stream database snapshot' });
      }
    });

    res.on('finish', cleanup);
    res.on('close', cleanup);

    stream.pipe(res);
  } catch (err: any) {
    console.error('[BrowserDbExport] Export error:', err);
    res.status(500).json({ success: false, error: 'Failed to export database snapshot' });
  }
});

const MAX_DB_RESTORE_BYTES = 100 * 1024 * 1024;
const restoreLegacyJsonParser = express.json({ limit: runtimeConstraints.isLowMemoryMode ? '10mb' : '24mb' });

function streamRequestToTempSqliteFile(
  req: express.Request,
  destPath: string,
  forceGzip: boolean
): Promise<number> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let rawBytes = 0;
    let outBytes = 0;
    let headerChecked = false;
    let gunzip: zlib.Gunzip | null = null;
    const writeStream = fs.createWriteStream(destPath);

    const fail = (err: Error & { statusCode?: number }) => {
      if (settled) return;
      settled = true;
      try {
        if (gunzip) gunzip.destroy();
      } catch {}
      try {
        writeStream.destroy();
      } catch {}
      try {
        req.unpipe();
      } catch {}
      reject(err);
    };

    const byteLimitTransform = new Transform({
      transform(chunk, _enc, cb) {
        outBytes += chunk.length;
        if (outBytes > MAX_DB_RESTORE_BYTES) {
          const err = new Error('Uploaded database exceeds maximum allowed size (100 MB).') as Error & {
            statusCode?: number;
          };
          err.statusCode = 413;
          return cb(err);
        }
        return cb(null, chunk);
      },
    });

    byteLimitTransform.on('error', fail);
    writeStream.on('error', fail);
    writeStream.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve(outBytes);
    });
    byteLimitTransform.pipe(writeStream);

    const attachGunzip = () => {
      if (gunzip) return gunzip;
      gunzip = zlib.createGunzip();
      gunzip.on('error', () => {
        const err = new Error('Invalid gzip-compressed database upload.') as Error & { statusCode?: number };
        err.statusCode = 400;
        fail(err);
      });
      gunzip.pipe(byteLimitTransform);
      return gunzip;
    };

    let target: NodeJS.WritableStream = byteLimitTransform;
    if (forceGzip) {
      headerChecked = true;
      target = attachGunzip();
    }

    let firstChunkBuffer: Buffer | null = null;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      rawBytes += chunk.length;
      if (rawBytes > MAX_DB_RESTORE_BYTES) {
        const err = new Error('Uploaded database payload exceeds maximum allowed size (100 MB).') as Error & {
          statusCode?: number;
        };
        err.statusCode = 413;
        req.resume();
        return fail(err);
      }

      if (!headerChecked) {
        firstChunkBuffer = firstChunkBuffer ? Buffer.concat([firstChunkBuffer, chunk]) : chunk;
        if (firstChunkBuffer.length < 2) {
          return;
        }
        headerChecked = true;
        const isGzip = firstChunkBuffer[0] === 0x1f && firstChunkBuffer[1] === 0x8b;
        target = isGzip ? attachGunzip() : byteLimitTransform;
        if (!target.write(firstChunkBuffer)) {
          req.pause();
          target.once('drain', () => req.resume());
        }
        firstChunkBuffer = null;
        return;
      }

      if (!target.write(chunk)) {
        req.pause();
        target.once('drain', () => req.resume());
      }
    });

    req.on('end', () => {
      if (settled) return;
      if (firstChunkBuffer && firstChunkBuffer.length > 0) {
        target.write(firstChunkBuffer);
        firstChunkBuffer = null;
      }
      target.end();
    });

    req.on('error', (err) => fail(err));
    req.on('aborted', () => fail(new Error('Upload aborted before completion.')));
  });
}

function validateSqliteFileHeader(filePath: string): { valid: boolean; sizeBytes: number } {
  const sizeBytes = fs.statSync(filePath).size;
  if (sizeBytes < 100) return { valid: false, sizeBytes };
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, header, 0, 16, 0);
    if (bytesRead < 15) return { valid: false, sizeBytes };
    const magic = header.subarray(0, 15).toString('utf-8');
    return { valid: magic.startsWith('SQLite format 3'), sizeBytes };
  } finally {
    fs.closeSync(fd);
  }
}

settingsRouter.post(
  '/browser-db-restore',
  requireAdmin,
  (req, res, next) => {
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (contentType.includes('application/json')) {
      return restoreLegacyJsonParser(req, res, next);
    }
    return next();
  },
  async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    let tempRestorePath = '';
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      tempRestorePath = path.join(DATA_DIR, `.browser_restore_${Date.now()}.db`);

      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (contentType.includes('application/json')) {
        let fileBuffer: Buffer | null = null;
        if (req.body?.data && typeof req.body.data === 'string') {
          fileBuffer = Buffer.from(req.body.data, 'base64');
        }
        if (!fileBuffer || fileBuffer.length < 100) {
          return res.status(400).json({
            success: false,
            error: 'Invalid or empty database payload received from browser.',
          });
        }
        if (fileBuffer[0] === 0x1f && fileBuffer[1] === 0x8b) {
          await new Promise<void>((resolve, reject) => {
            let settled = false;
            let outBytes = 0;
            const fail = (err: Error & { statusCode?: number }) => {
              if (settled) return;
              settled = true;
              try { gunzip.destroy(); } catch {}
              try { writeStream.destroy(); } catch {}
              reject(err);
            };
            const src = Readable.from([fileBuffer!]);
            const gunzip = zlib.createGunzip();
            const limiter = new Transform({
              transform(chunk, _enc, cb) {
                outBytes += chunk.length;
                if (outBytes > MAX_DB_RESTORE_BYTES) {
                  const err = new Error('Uploaded database exceeds maximum allowed size (100 MB).') as Error & {
                    statusCode?: number;
                  };
                  err.statusCode = 413;
                  return cb(err);
                }
                return cb(null, chunk);
              },
            });
            const writeStream = fs.createWriteStream(tempRestorePath);
            gunzip.on('error', () => {
              const err = new Error('Invalid gzip-compressed database upload.') as Error & { statusCode?: number };
              err.statusCode = 400;
              fail(err);
            });
            limiter.on('error', fail);
            writeStream.on('error', fail);
            writeStream.on('finish', () => {
              if (!settled) {
                settled = true;
                resolve();
              }
            });
            src.pipe(gunzip).pipe(limiter).pipe(writeStream);
          });
        } else {
          fs.writeFileSync(tempRestorePath, fileBuffer);
        }
        fileBuffer = null;
      } else {
        const forceGzip = contentType.includes('application/gzip');
        await streamRequestToTempSqliteFile(req, tempRestorePath, forceGzip);
      }

      const { valid, sizeBytes } = validateSqliteFileHeader(tempRestorePath);
      if (sizeBytes < 100) {
        return res.status(400).json({
          success: false,
          error: 'Invalid or empty database payload received from browser.',
        });
      }
      if (!valid) {
        return res.status(400).json({
          success: false,
          error: 'Uploaded file is not a valid SQLite database (header mismatch).',
        });
      }

      const restoreResult = await replaceSqliteDbFromFile(tempRestorePath);
      await db.init();
      await predictionsDb.init().catch(() => {});
      leaguePerformanceDb.recomputeAndPersistRankings();
      fixturesWorkerService.invalidate();
      await fixturesWorkerService.ensureIndexReady(true).catch(() => {});
      flashscoreScraperService.clearCaches();
      invalidatePublicPerformanceCache();

      loggerService.addLog({
        level: 'SUCCESS',
        category: 'DATABASE',
        source: 'BrowserDbSync',
        message: `Restored SQLite database from browser storage (${(restoreResult.sizeBytes / (1024 * 1024)).toFixed(2)} MB, ${restoreResult.tableCounts['predictions'] || 0} predictions)`,
      });

      return res.json({
        success: true,
        message: 'Database successfully restored from browser storage.',
        stats: getSqliteDbStats(),
        gate: getLoadDataGateState(),
      });
    } catch (err: any) {
      console.error('[BrowserDbRestore] Error:', err);
      const status = typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : 500;
      return res.status(status).json({
        success: false,
        error: err?.message || 'Failed to restore database from browser storage',
      });
    } finally {
      if (tempRestorePath && fs.existsSync(tempRestorePath)) {
        try {
          fs.unlinkSync(tempRestorePath);
        } catch {}
      }
    }
  }
);

settingsRouter.get('/storage-stats', requireAdmin, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    return res.json({
      success: true,
      report: getDatabaseStorageReport(),
      runtime: getRuntimeMemoryStats(),
    });
  } catch (err: any) {
    console.error('[SettingsRouter] Failed to read storage report:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to read database storage report',
    });
  }
});

settingsRouter.post('/storage-auto-optimize', requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    const enabled = Boolean(req.body?.enabled);
    setAutoOptimizeDbEnabled(enabled);
    return res.json({
      success: true,
      autoOptimizeEnabled: getAutoOptimizeDbEnabled(),
      report: getDatabaseStorageReport(),
    });
  } catch (err: any) {
    console.error('[SettingsRouter] Failed to update auto-optimize setting:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to update auto-optimize setting',
    });
  }
});

settingsRouter.post('/storage-compact', requireAdmin, (req, res) => {
  try {
    pruneAndCheckpointAuthDb();
    const forceVacuum = Boolean(req.body?.forceVacuum);
    const result = runSqliteStorageMaintenance({
      preserveAllData: true,
      vacuumIfTight: true,
      forceVacuum,
      quiet: false,
    });
    return res.json({
      success: true,
      ...result,
      report: getDatabaseStorageReport(),
      runtime: getRuntimeMemoryStats(),
    });
  } catch (err: any) {
    console.error('[SettingsRouter] Failed to optimize persistent storage:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to optimize persistent storage',
    });
  }
});

const toggleLoadDataHandler = async (req: any, res: any) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  try {
    const requestedEnabled = Boolean(req.body?.enabled);

    if (requestedEnabled) {
      const gateBefore = getSqliteGateState();
      enableLoadDataManually();
      await db.init();
      db.purgeSimulationLeagues();
      await predictionsDb.init().catch(() => {});
      await fixturesWorkerService.ensureIndexReady(true).catch(() => {});
      flashscoreScraperService.clearCaches();
      fixturesWorkerService.clearLiveCache();
      ServerEngine.scheduleCalibrationBootstrapIfNeeded();
      syncJobService.resumeInterruptedJobsOnBoot();
      hydrationWorkerService.resumeIfPending();

      const merged = getLoadDataGateState();
      const stats = getSqliteDbStats();
      invalidatePublicPerformanceCache();

      loggerService.addLog({
        level: 'SUCCESS',
        category: 'DATABASE',
        source: 'LoadDataGate',
        message: gateBefore.dbExists
          ? `Load Data switched ON (${stats.sizeMB} MB loaded from ${DB_PATH}; live scraping enabled)`
          : `Load Data switched ON and SQLite initialized at ${DB_PATH}`,
      });

      return res.json({
        success: true,
        loadDataEnabled: merged.enabled,
        sqliteGate: merged.sqliteGate,
        scrapingGate: merged.scrapingGate,
        stats,
        message: merged.sqliteGate.dbExists
          ? 'Load Data switched ON.'
          : 'Load Data switched ON and SQLite initialized.',
      });
    } else {
      const activeJob = syncJobService.getActiveJob();
      if (activeJob && (activeJob.status === 'RUNNING' || activeJob.status === 'PENDING')) {
        return res.status(409).json({
          success: false,
          error: 'Cannot switch off Load Data while a sync or prediction job is running.',
        });
      }

      const merged = disableLoadDataManually();
      hydrationWorkerService.stop();
      completenessService.invalidateCache();
      invalidatePublicPerformanceCache();
      predictionsDb.stopAutoReconciliationScheduler();
      fixturesWorkerService.invalidate();
      flashscoreScraperService.clearCaches();
      fixturesWorkerService.clearLiveCache();

      loggerService.addLog({
        level: 'INFO',
        category: 'DATABASE',
        source: 'LoadDataGate',
        message: 'Load Data switched OFF (SQLite closed & scraping blocked).',
      });

      return res.json({
        success: true,
        loadDataEnabled: merged.enabled,
        sqliteGate: merged.sqliteGate,
        scrapingGate: merged.scrapingGate,
        stats: getSqliteDbStats(),
        message: 'Load Data switched OFF.',
      });
    }
  } catch (err: any) {
    console.error('[SettingsRouter] Failed to toggle Load Data state:', err);
    res.status(500).json({
      success: false,
      error: 'Failed to toggle Load Data state',
    });
  }
};

settingsRouter.post('/load-data-toggle', requireAdmin, toggleLoadDataHandler);

settingsRouter.get('/scraper-status', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  try {
    const circuitStatus = scraperCircuitBreaker ? scraperCircuitBreaker.getStatus() : { state: 'CLOSED', failureCount: 0 };
    const rawFeedsCount = isSqliteEnabled() ? db.getRawFeedsCount() : 0;
    const scrapingGate = getScrapingGateState();
    const sqliteGate = getSqliteGateState();
    const loadDataEnabled = isLoadDataEnabled();
    const mirrorStatus = scrapingGate.enabled ? 'ONLINE' : 'BLOCKED · OFF';
    res.json({
      success: true,
      enabled: loadDataEnabled,
      loadDataEnabled,
      sqliteGate,
      scrapingGate,
      circuit: circuitStatus,
      rawFeedsCount,
      mirrors: [
        { name: 'Primary Flashscore Feed', url: 'https://www.flashscore.com/x/feed', status: mirrorStatus },
        { name: 'Ninja CDN English Primary', url: 'https://2.flashscore.ninja/2/x/feed', status: mirrorStatus },
        { name: 'Ninja CDN English Mirror 1', url: 'https://1.flashscore.ninja/2/x/feed', status: mirrorStatus },
        { name: 'Flashscore UK Mirror', url: 'https://www.flashscore.co.uk/x/feed', status: mirrorStatus },
        { name: 'Flashscore Global Mirror', url: 'https://www.flashscore.in/x/feed', status: mirrorStatus },
      ],
    });
  } catch (err: any) {
    console.error('[SettingsRouter] Failed to get scraper status:', err);
    res.status(500).json({ success: false, error: 'Failed to get scraper status' });
  }
});

settingsRouter.put('/', (req: AuthenticatedRequest, res) => {
  try {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ success: false, error: 'Settings payload must be a JSON object.' });
    }
    const updated: Partial<EngineSettings> = {};
    for (const [key, value] of Object.entries(req.body)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      (updated as Record<string, unknown>)[key] = value;
    }
    if (updated.favoriteLeagues !== undefined) {
      if (!Array.isArray(updated.favoriteLeagues)) {
        return res.status(400).json({ success: false, error: 'favoriteLeagues must be an array.' });
      }
      updated.favoriteLeagues = updated.favoriteLeagues.slice(0, 200);
    }
    if (updated.disableAutoLogging !== undefined && typeof updated.disableAutoLogging !== 'boolean') {
      return res.status(400).json({ success: false, error: 'disableAutoLogging must be a boolean.' });
    }
    const isAdmin = String(req.authUser?.role || 'user').toLowerCase() === 'admin';

    // Always persist personal preferences per user in authDb
    if (updated.colorTheme !== undefined || updated.favoriteLeagues !== undefined) {
      saveUserPreferences(req.authUser!.id, {
        colorTheme: typeof updated.colorTheme === 'string' ? updated.colorTheme : undefined,
        favoriteLeagues: Array.isArray(updated.favoriteLeagues) ? updated.favoriteLeagues : undefined,
      });
    }

    const updatedKeys = Object.keys(updated).filter((k) => k !== 'colorTheme' && k !== 'favoriteLeagues');
    if (updatedKeys.length > 0 && !isAdmin) {
      return res.status(403).json({
        success: false,
        adminRequired: true,
        error: 'Only administrators can modify global engine parameters.',
      });
    }

    const loggingGate = readPersistedLoggingGate();
    if (updated.disableAutoLogging === false && loggingGate.envForced) {
      return res.status(409).json({
        success: false,
        envForced: true,
        autoLoggingDisabled: true,
        error: 'Auto logging is locked off by DISABLE_AUTO_LOGGING environment variable or CLI flag.',
      });
    }

    if (!isSqliteEnabled()) {
      let nextDisabled = loggingGate.disableAutoLogging;
      if (isAdmin && updated.disableAutoLogging !== undefined) {
        nextDisabled = loggingGate.envForced ? true : updated.disableAutoLogging;
        if (!loggingGate.envForced) {
          persistLoggingGateFile(updated.disableAutoLogging);
        }
        loggerService.setAutoLoggingDisabled(nextDisabled);
      }
      return res.json({
        success: true,
        sqliteBlocked: true,
        autoLoggingEnvForced: loggingGate.envForced,
        settings: {
          ...DEFAULT_ENGINE_SETTINGS,
          ...updated,
          disableAutoLogging: nextDisabled,
        },
        message:
          updated.disableAutoLogging !== undefined
            ? nextDisabled
              ? 'Auto terminal logging disabled (blocked completely).'
              : 'Auto terminal logging re-enabled.'
            : 'Personal preferences saved.',
      });
    }

    const current = db.getSettings() || DEFAULT_ENGINE_SETTINGS;
    const newSettings: EngineSettings = {
      ...current,
      ...updated,
      disableAutoLogging: loggingGate.envForced
        ? true
        : (updated.disableAutoLogging ?? current.disableAutoLogging ?? loggingGate.disableAutoLogging),
    };

    if (isAdmin) {
      db.saveSettings(newSettings);
      const nonLoggingKeysChanged = updatedKeys.some((k) => k !== 'disableAutoLogging');
      if (nonLoggingKeysChanged) {
        fixturesWorkerService.invalidate();
      }
    }

    res.json({
      success: true,
      autoLoggingEnvForced: loggingGate.envForced,
      settings: newSettings,
      message: 'Engine settings updated successfully',
    });
  } catch (err: any) {
    console.error('[SettingsRouter] Failed to update settings:', err);
    res.status(500).json({ success: false, error: 'Failed to update settings' });
  }
});

settingsRouter.post('/update-predictions', requireAdmin, async (req, res) => {
  try {
    if (!isSqliteEnabled()) {
      return res.status(409).json({
        success: false,
        sqliteBlocked: true,
        error: 'Load Data is switched off. Enable Load Data before calculating predictions.',
      });
    }
    const resetData = Boolean(req.body?.resetData);
    const job = syncJobService.startPredictionJob({ resetData });
    invalidatePublicPerformanceCache();
    res.status(202).json({
      success: true,
      jobId: job.id,
      job,
      message: 'Prediction recalculation background job started',
    });
  } catch (err: any) {
    console.error('Error updating predictions:', err);
    const isConflict = Boolean(err?.message?.includes('currently running'));
    res.status(isConflict ? 409 : 500).json({
      success: false,
      error: isConflict ? 'A prediction recalculation job is currently running.' : 'Failed to update upcoming predictions',
    });
  }
});

settingsRouter.get('/volatility', async (_req, res) => {
  try {
    if (!isSqliteEnabled()) {
      return res.json({
        success: true,
        sqliteBlocked: true,
        leagues: [],
      });
    }
    await db.init();
    const leagues = db.getAllLeagueVolatilities();
    return res.json({
      success: true,
      sqliteBlocked: false,
      leagues,
    });
  } catch (err: any) {
    console.error('[SettingsRouter] Failed to retrieve league volatility metrics:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to retrieve league volatility calibration metrics',
    });
  }
});

settingsRouter.post('/volatility/calibrate', requireAdmin, async (_req, res) => {
  try {
    if (!isSqliteEnabled()) {
      return res.status(409).json({
        success: false,
        sqliteBlocked: true,
        error: 'SQLite database is switched off. Enable SQLite DB manually before calibrating league volatility.',
      });
    }
    await db.init();
    const settings = db.getSettings() || DEFAULT_ENGINE_SETTINGS;
    const matches = ServerEngine.getUnifiedHistoricalUniverse();
    const { records, globalLogLoss } = computeLeagueVolatilities(matches, {
      temperatureAlpha: settings.volatilityTemperatureAlpha ?? 1.0,
    });

    if (records.length > 0) {
      db.saveLeagueVolatilitiesBatch(records);
    }
    const saved = db.getAllLeagueVolatilities();
    const calibratedCount = saved.filter((r) => !r.is_fallback).length;
    const fallbackCount = saved.filter((r) => r.is_fallback).length;

    loggerService.addLog({
      level: 'SUCCESS',
      category: 'PREDICTION',
      source: 'VolatilityCalibrator',
      message: `Calibrated League Volatility (V_L) across ${saved.length} competitions (${calibratedCount} calibrated >=100 matches, ${fallbackCount} neutral fallback V_L=1.00, LL_global=${globalLogLoss.toFixed(4)})`,
    });

    return res.json({
      success: true,
      globalLogLoss,
      totalLeagues: saved.length,
      calibratedCount,
      fallbackCount,
      leagues: saved,
    });
  } catch (err: any) {
    console.error('[SettingsRouter] Failed to calibrate league volatility:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to calibrate league volatility coefficients',
    });
  }
});

settingsRouter.post('/clear-all-data', requireAdmin, async (_req, res) => {
  try {
    syncJobService.cancelAllActiveJobs();
    hydrationWorkerService.stop();
    predictionsDb.stopAutoReconciliationScheduler();

    setActiveCalibrationProfile(null);
    completenessService.invalidateCache();
    flashscoreScraperService.clearCaches();
    melbetOddsService.trimIdleCaches();
    fixturesWorkerService.clearLiveCache();
    fixturesWorkerService.invalidate();
    invalidatePublicPerformanceCache();

    resetAuthDbToDefaults();
    const resetResult = factoryResetSqliteDb();

    await db.init();
    await predictionsDb.init().catch(() => {});
    fixturesWorkerService.invalidate();
    loggerService.clearLogs();

    return res.json({
      success: true,
      deletedFiles: resetResult.deletedFiles,
      stats: resetResult.stats,
      gate: getLoadDataGateState(),
      message: 'Factory reset complete: Railway volume database reset to defaults and all server caches cleared.',
    });
  } catch (err: any) {
    console.error('[SettingsRouter] Failed to clear volume data:', err);
    return res.status(500).json({ success: false, error: 'Failed to clear Railway volume data' });
  }
});
