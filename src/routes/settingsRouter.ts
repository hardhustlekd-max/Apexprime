import { Router } from 'express';
import { AuthenticatedRequest, requireAdmin, requireAuth } from '../core/auth.js';
import { pruneAndCheckpointAuthDb, saveUserPreferences } from '../core/authDb.js';
import { db } from '../core/db.js';
import { predictionsDb } from '../core/predictionsDb.js';
import { DEFAULT_ENGINE_SETTINGS, EngineSettings } from '../core/types.js';
import { scraperCircuitBreaker } from '../services/flashscoreScraperService.js';
import {
  DB_PATH,
  disableLoadDataManually,
  enableLoadDataManually,
  getLoadDataGateState,
  getSqliteDbStats,
  getSqliteGateState,
  isLoadDataEnabled,
  isSqliteEnabled,
  runSqliteStorageMaintenance,
} from '../core/sqliteClient.js';
import { getPersistentStorageInfo, getPersistentVolumeUsage } from '../core/dataDir.js';
import { getRuntimeMemoryStats } from '../core/runtimeProfile.js';
import { getScrapingGateState } from '../core/scrapingGate.js';
import { flashscoreScraperService } from '../services/flashscoreScraperService.js';
import { syncJobService } from '../services/syncJobService.js';
import { fixturesWorkerService } from '../services/fixturesWorkerService.js';
import { loggerService } from '../services/loggerService.js';
import { ServerEngine } from '../core/serverEngine.js';
import { computeLeagueVolatilities } from '../core/leagueVolatility.js';
import { invalidatePublicPerformanceCache } from '../services/publicMetricsService.js';

export const settingsRouter = Router();
settingsRouter.use(requireAuth);

settingsRouter.get('/', (req, res) => {
  try {
    if (!isSqliteEnabled()) {
      return res.json({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        settings: DEFAULT_ENGINE_SETTINGS,
      });
    }
    const settings = db.getSettings();
    res.json({
      success: true,
      sqliteBlocked: false,
      settings: settings || DEFAULT_ENGINE_SETTINGS,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Failed to get settings' });
  }
});

const getStorageStatusHandler = (_req: any, res: any) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  const stats = getSqliteDbStats();
  const gate = getSqliteGateState();
  const scrapingGate = getScrapingGateState();
  const storageInfo = getPersistentStorageInfo();
  const volumeUsage = getPersistentVolumeUsage();
  const runtime = getRuntimeMemoryStats();
  const loadDataEnabled = gate.enabled && scrapingGate.enabled;
  res.json({
    success: true,
    loadDataEnabled,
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
        ? `Local SQLite (${stats.sizeMB} MB, WAL Mode)`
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

settingsRouter.post('/storage-compact', requireAdmin, (_req, res) => {
  try {
    pruneAndCheckpointAuthDb();
    const result = runSqliteStorageMaintenance({ vacuumIfTight: true, quiet: false });
    return res.json({
      success: true,
      ...result,
      runtime: getRuntimeMemoryStats(),
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: err?.message || 'Failed to compact persistent storage',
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
    res.status(500).json({
      success: false,
      error: err?.message || 'Failed to toggle Load Data state',
    });
  }
};

settingsRouter.post('/load-data-toggle', requireAdmin, toggleLoadDataHandler);
settingsRouter.post('/sqlite-toggle', requireAdmin, toggleLoadDataHandler);
settingsRouter.post('/scraping-toggle', requireAdmin, toggleLoadDataHandler);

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
    res.status(500).json({ success: false, error: err?.message || 'Failed to get scraper status' });
  }
});

settingsRouter.put('/', (req: AuthenticatedRequest, res) => {
  try {
    const updated: Partial<EngineSettings> = req.body || {};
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

    if (!isSqliteEnabled()) {
      return res.json({
        success: true,
        sqliteBlocked: true,
        settings: {
          ...DEFAULT_ENGINE_SETTINGS,
          ...updated,
        },
        message: 'Personal preferences saved.',
      });
    }

    const current = db.getSettings() || DEFAULT_ENGINE_SETTINGS;
    const newSettings: EngineSettings = {
      ...current,
      ...updated,
    };

    if (isAdmin) {
      db.saveSettings(newSettings);
      fixturesWorkerService.invalidate();
    }

    res.json({
      success: true,
      settings: newSettings,
      message: 'Engine settings updated successfully',
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Failed to update settings' });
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
    const status = err?.message?.includes('currently running') ? 409 : 500;
    res.status(status).json({ success: false, error: err?.message || 'Failed to update upcoming predictions' });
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
    return res.status(500).json({
      success: false,
      error: err?.message || 'Failed to retrieve league volatility calibration metrics',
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
    return res.status(500).json({
      success: false,
      error: err?.message || 'Failed to calibrate league volatility coefficients',
    });
  }
});
