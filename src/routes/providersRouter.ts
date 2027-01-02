import crypto from 'crypto';
import { Router } from 'express';
import { predictionsDb } from '../core/predictionsDb.js';
import { flashscoreScraperService } from '../services/flashscoreScraperService.js';
import { loggerService } from '../services/loggerService.js';
import { syncJobService } from '../services/syncJobService.js';
import { fixturesWorkerService } from '../services/fixturesWorkerService.js';
import { isSqliteEnabled } from '../core/sqliteClient.js';
import { requireAdmin, requireAuth } from '../core/auth.js';
import { getScrapingGateState, isScrapingEnabled } from '../core/scrapingGate.js';
import { invalidatePublicPerformanceCache } from '../services/publicMetricsService.js';
import { hydrationWorkerService } from '../services/hydrationWorkerService.js';

export const providersRouter = Router();
providersRouter.use(requireAuth);

providersRouter.get('/', (req, res) => {
  try {
    const flashscoreProvider = flashscoreScraperService.getProviderStatus();
    const melbetProvider = {
      id: 'MELBET',
      name: 'Melbet Upcoming & All-Markets Odds',
      type: 'REST' as const,
      status: isScrapingEnabled() ? ('ONLINE' as const) : ('STANDBY' as const),
      latencyMs: 0,
      description: 'Fetches all available real football upcoming fixtures from Melbet exclusively during manual Full Sync, plus pre-match/live decimal market odds.',
      features: ['Full Championship Discovery (Manual Full Sync)', 'Direct GameZip Odds', 'Correct Scores & Combo Markets', 'Opening/Closing Line Steam'],
    };
    res.json({
      success: true,
      activeProviderId: 'MELBET',
      scrapingBlocked: !isScrapingEnabled(),
      scrapingGate: getScrapingGateState(),
      providers: [melbetProvider, flashscoreProvider],
    });
  } catch (err: any) {
    console.error('[ProvidersRouter] Failed to list providers:', err?.message || err);
    res.status(500).json({ success: false, error: 'Failed to list providers' });
  }
});

providersRouter.get('/live-scores', async (req, res) => {
  try {
    const scrapingGate = getScrapingGateState();
    const { scores } = scrapingGate.enabled
      ? await fixturesWorkerService.getCachedLiveScores(false)
      : { scores: [] };
    const payload = JSON.stringify({
      success: true,
      provider: 'FLASHSCORE',
      scrapingBlocked: !scrapingGate.enabled,
      scrapingEnabled: scrapingGate.enabled,
      scrapingGate,
      scores: scores || [],
    });
    const etag = `"${crypto.createHash('md5').update(payload).digest('hex')}"`;

    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, no-cache');
    const clientEtag = req.headers['if-none-match'];
    if (clientEtag && (clientEtag === etag || clientEtag === `W/${etag}`)) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', 'application/json');
    return res.status(200).send(payload);
  } catch (err: any) {
    loggerService.addLog({
      level: 'ERROR',
      category: 'DATA_FETCH',
      source: 'ProvidersRouter',
      message: `Failed to get live scores: ${err?.message || 'Unknown error'}`,
    });
    res.status(500).json({
      success: false,
      provider: 'FLASHSCORE',
      scrapingBlocked: !isScrapingEnabled(),
      scrapingGate: getScrapingGateState(),
      scores: [],
      error: 'Failed to fetch live scores',
    });
  }
});

// ==========================================
// Async Job Runner Endpoints (Industry Standard)
// ==========================================

// Starts a detached background sync job and returns HTTP 202 immediately with Job ID
providersRouter.post('/sync/start', requireAdmin, (req, res) => {
  invalidatePublicPerformanceCache();
  try {
    if (!isSqliteEnabled()) {
      return res.status(409).json({
        success: false,
        sqliteBlocked: true,
        error: 'SQLite database is switched off. Enable SQLite DB manually before starting Full Data Sync.',
      });
    }
    if (!isScrapingEnabled()) {
      return res.status(409).json({
        success: false,
        scrapingBlocked: true,
        scrapingGate: getScrapingGateState(),
        error: 'Data scraping is switched off. Enable Data Scraping manually before starting Full Data Sync.',
      });
    }
    const resetDatabase = Boolean(req.body?.resetDatabase);
    const resetRawFeeds = Boolean(req.body?.resetRawFeeds);
    const autoCalculatePredictions =
      req.body?.autoCalculatePredictions !== undefined
        ? Boolean(req.body.autoCalculatePredictions)
        : true;
    const startFromStep =
      typeof req.body?.startFromStep === 'number' ? req.body.startFromStep : undefined;
    const job = syncJobService.startJob({
      resetDatabase,
      resetRawFeeds,
      autoCalculatePredictions,
      startFromStep,
    });
    res.status(202).json({
      success: true,
      jobId: job.id,
      job,
    });
  } catch (err: any) {
    const status = err?.message?.includes('currently running') ? 409 : 500;
    res.status(status).json({ success: false, error: err?.message || 'Failed to start sync job' });
  }
});

// Starts the daily incremental sync (U6, 2027-01-02) and returns HTTP
// 202 immediately with Job ID. The job reports syncMode
// 'incremental' — unless a full pass is due (last full sync >7 days
// old, a queued full pass, or no baseline), in which case a FULL pass
// runs instead and the returned job carries syncMode 'full'.
providersRouter.post('/sync/incremental', requireAdmin, (req, res) => {
  invalidatePublicPerformanceCache();
  try {
    if (!isSqliteEnabled()) {
      return res.status(409).json({
        success: false,
        sqliteBlocked: true,
        error: 'SQLite database is switched off. Enable SQLite DB manually before starting Incremental Sync.',
      });
    }
    if (!isScrapingEnabled()) {
      return res.status(409).json({
        success: false,
        scrapingBlocked: true,
        scrapingGate: getScrapingGateState(),
        error: 'Data scraping is switched off. Enable Data Scraping manually before starting Incremental Sync.',
      });
    }
    const job = syncJobService.startIncrementalJob();
    res.status(202).json({
      success: true,
      jobId: job.id,
      syncMode: job.syncMode || 'full',
      job,
    });
  } catch (err: any) {
    const status = err?.message?.includes('currently running') ? 409 : 500;
    res.status(status).json({ success: false, error: err?.message || 'Failed to start incremental sync job' });
  }
});

// Retrieves current state and progress for a specific job
providersRouter.get('/sync/status/:jobId', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  const job = syncJobService.getJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ success: false, notFound: true, error: 'Sync job not found' });
  }
  res.json({ success: true, job });
});

// Retrieves any currently active (running or pending) job
providersRouter.get('/sync/active', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  const job = syncJobService.getActiveJob();
  res.json({ success: true, job: job || null });
});

// Cancels a running sync job
providersRouter.post('/sync/cancel/:jobId', requireAdmin, (req, res) => {
  const cancelled = syncJobService.cancelJob(req.params.jobId);
  res.json({ success: cancelled });
});

// Dedicated Historical Data Scraper Endpoint
providersRouter.post('/flashscore/sync-history', requireAdmin, async (req, res) => {
  invalidatePublicPerformanceCache();
  try {
    if (!isSqliteEnabled()) {
      return res.status(409).json({
        success: false,
        sqliteBlocked: true,
        error: 'SQLite database is switched off. Enable SQLite DB manually before syncing history.',
      });
    }
    if (!isScrapingEnabled()) {
      return res.status(409).json({
        success: false,
        scrapingBlocked: true,
        scrapingGate: getScrapingGateState(),
        error: 'Data scraping is switched off. Enable Data Scraping manually before syncing history.',
      });
    }
    loggerService.addLog({
      level: 'INFO',
      category: 'SCRAPER',
      source: 'SyncHistoryOnly',
      message: 'Starting historical archive scraper execution...',
    });

    const syncRes = await flashscoreScraperService.syncHistoricalData(7, false, {
      skipUpcomingRefresh: true,
    });
    await predictionsDb.init();
    await predictionsDb.syncPendingPredictionResultsFromRemote(true);
    const histPredCount = predictionsDb.countHistoricalPredictions();

    loggerService.addLog({
      level: 'SUCCESS',
      category: 'SCRAPER',
      source: 'SyncHistoryOnly',
      message: `Historical scraper completed: ${syncRes.matchesCount} historical matches synchronized into database`,
    });

    res.json({
      success: true,
      message: `Synchronized ${syncRes.matchesCount} historical matches and reconciled ${histPredCount} completed predictions in database.`,
      count: syncRes.matchesCount,
    });
  } catch (err: any) {
    loggerService.addLog({
      level: 'ERROR',
      category: 'SCRAPER',
      source: 'SyncHistoryOnly',
      message: `Historical scraper error: ${err?.message}`,
    });
    console.error('[ProvidersRouter] Historical scraper error:', err);
    res.status(500).json({ success: false, error: 'Failed to sync historical data' });
  }
});

providersRouter.post('/hydration/start', requireAdmin, (req, res) => {
  try {
    if (!isSqliteEnabled()) {
      return res.status(409).json({
        success: false,
        sqliteBlocked: true,
        error: 'SQLite database is switched off. Enable SQLite DB manually before starting background hydration.',
      });
    }
    if (!isScrapingEnabled()) {
      return res.status(409).json({
        success: false,
        scrapingBlocked: true,
        scrapingGate: getScrapingGateState(),
        error: 'Data scraping is switched off. Enable Data Scraping manually before starting background hydration.',
      });
    }
    const forceRequeue = Boolean(req.body?.forceRequeue);
    const { enqueuedCount, summary } = hydrationWorkerService.enqueueMissingDataForUpcoming({ forceRequeue });
    hydrationWorkerService.start();
    const workerStatus = hydrationWorkerService.getStatus();
    return res.status(202).json({
      success: true,
      enqueuedCount,
      completeness: summary.report,
      topMissingLeagues: summary.topMissingLeagues,
      workerStatus,
    });
  } catch (err: any) {
    console.error('[ProvidersRouter] Failed to start background hydration worker:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to start background hydration worker',
    });
  }
});

providersRouter.post('/hydration/stop', requireAdmin, (_req, res) => {
  try {
    hydrationWorkerService.stop();
    return res.json({
      success: true,
      workerStatus: hydrationWorkerService.getStatus(),
    });
  } catch (err: any) {
    console.error('[ProvidersRouter] Failed to stop background hydration worker:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to stop background hydration worker',
    });
  }
});
