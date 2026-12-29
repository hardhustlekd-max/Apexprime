import { Router } from 'express';
import { requireAdmin, requireAuth } from '../core/auth.js';
import { db } from '../core/db.js';
import { predictionsDb } from '../core/predictionsDb.js';
import { getPersistentStorageInfo } from '../core/dataDir.js';
import { leaguePerformanceDb } from '../core/leaguePerformanceDb.js';
import { getSqliteDbStats, getSqliteGateState, isSqliteEnabled, registerDbMutationListener } from '../core/sqliteClient.js';
import { collectEngineStatsSummary } from '../services/syncJobService.js';
import {
  auditSettledPredictions,
  runRealModelWalkForwardBacktest,
} from '../core/backtestEngine.js';
import { ServerEngine } from '../core/serverEngine.js';
import { completenessService } from '../core/completenessService.js';
import { hydrationWorkerService } from '../services/hydrationWorkerService.js';
import { fixturesWorkerService } from '../services/fixturesWorkerService.js';

export const statsRouter = Router();
statsRouter.use(requireAuth);

// In-memory cache and in-flight promise to prevent concurrent event-loop freezes on calibration
let cachedCalibration: any = null;
let cachedCalibrationTime = 0;
const CALIBRATION_CACHE_TTL_MS = 60_000;
let inFlightCalibration: Promise<any> | null = null;
let isRefreshingLeagueRulesBg = false;

function scheduleBackgroundLeagueRulesRefresh(): void {
  if (isRefreshingLeagueRulesBg) return;
  isRefreshingLeagueRulesBg = true;
  setImmediate(() => {
    try {
      ServerEngine.refreshAndPersistLeagueRules();
      cachedCalibration = null;
      cachedCalibrationTime = 0;
    } catch (err: any) {
      console.warn('[StatsRouter] Background league rules computation notice:', err?.message);
    } finally {
      isRefreshingLeagueRulesBg = false;
    }
  });
}

registerDbMutationListener((domain) => {
  if (domain === 'all' || domain === 'metadata' || domain === 'history' || domain === 'predictions') {
    cachedCalibration = null;
    cachedCalibrationTime = 0;
  }
});

statsRouter.get('/', async (_req, res) => {
  try {
    if (!isSqliteEnabled()) {
      const gate = getSqliteGateState();
      return res.json({
        success: true,
        sqliteBlocked: true,
        sqliteGate: gate,
        stats: {
          totalMatches: 0,
          totalTeams: 0,
          dbSizeMB: getSqliteDbStats().sizeMB,
          sqliteStats: getSqliteDbStats(),
          rawFeedsCount: 0,
          upcomingCount: 0,
          predictionsCount: 0,
          upcomingPredictionsCount: 0,
          historicalCount: 0,
          historicalPredictionsCount: 0,
          leagues: [],
        },
      });
    }
    await db.init().catch(() => {});
    await predictionsDb.init().catch(() => {});
    const stats = await collectEngineStatsSummary();
    res.json({
      success: true,
      sqliteBlocked: false,
      sqliteGate: getSqliteGateState(),
      storage: getPersistentStorageInfo(),
      leaguePerformanceCount: leaguePerformanceDb.getPersistedRankings(false).length,
      stats,
    });
  } catch (err: any) {
    console.error('[StatsRouter] Failed to get stats:', err);
    res.status(500).json({ success: false, error: 'Failed to get stats' });
  }
});

statsRouter.get('/calibration', async (req, res) => {
  try {
    if (!isSqliteEnabled()) {
      return res.json({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        calibration: null,
      });
    }
    await db.init().catch(() => {});
    await predictionsDb.init().catch(() => {});

    const runWalkForward = req.query.runWalkForward === '1' || req.query.refresh === '1';
    const recomputeRules = req.query.recomputeRules === '1';
    const now = Date.now();

    // Fast path: Return cached calibration if fresh and not forced
    if (!runWalkForward && !recomputeRules && cachedCalibration && (now - cachedCalibrationTime < CALIBRATION_CACHE_TTL_MS)) {
      return res.json({
        success: true,
        sqliteBlocked: false,
        cached: true,
        calibration: cachedCalibration,
      });
    }

    // Coalesce concurrent requests into single calculation
    if (inFlightCalibration && !runWalkForward && !recomputeRules) {
      const coalesced = await inFlightCalibration;
      return res.json({
        success: true,
        sqliteBlocked: false,
        coalesced: true,
        calibration: coalesced,
      });
    }

    const computeCalibrationTask = async () => {
      const maxMatches = req.query.maxMatches ? Number(req.query.maxMatches) : 350;
      const modelVersion = typeof req.query.version === 'string' && req.query.version.trim()
        ? req.query.version.trim()
        : 'baseline_v1';

      // Audit up to 250 most recent settled predictions so event loop stays responsive (<15ms)
      const settledAudit = auditSettledPredictions({ limit: 250 });
      let latestWalkForward = db.getLatestModelBacktestReport('WALK_FORWARD_REAL');
      const includeBaselineComparison = req.query.compareBaseline === '1';

      if (runWalkForward) {
        const summary = runRealModelWalkForwardBacktest(undefined, {
          maxEvalMatches: Number.isFinite(maxMatches) ? maxMatches : 350,
          modelVersion,
          persist: true,
          includeBaselineComparison,
        });
        latestWalkForward = {
          id: `wf_${modelVersion}_latest`,
          scope: 'WALK_FORWARD_REAL',
          modelVersion,
          matchesEvaluated: summary.evaluatedMatches,
          summary,
          createdAt: summary.createdAt,
        };
      }

      let leagueRules = db.getAllLeagueRules();
      if (recomputeRules) {
        leagueRules = ServerEngine.refreshAndPersistLeagueRules();
      } else if (leagueRules.length === 0) {
        scheduleBackgroundLeagueRulesRefresh();
      }

      const history = db.getModelBacktestHistory(10);

      const payload = {
        settledAudit,
        latestWalkForward,
        history,
        leagueRules,
      };

      cachedCalibration = payload;
      cachedCalibrationTime = Date.now();
      return payload;
    };

    inFlightCalibration = computeCalibrationTask().finally(() => {
      inFlightCalibration = null;
    });

    const result = await inFlightCalibration;
    res.json({
      success: true,
      sqliteBlocked: false,
      calibration: result,
    });
  } catch (err: any) {
    console.error('[StatsRouter] Error computing calibration metrics:', err);
    if (cachedCalibration) {
      return res.json({
        success: true,
        degraded: true,
        calibration: cachedCalibration,
      });
    }
    res.status(500).json({ success: false, error: 'Failed to compute calibration metrics' });
  }
});

statsRouter.get('/league-rules', async (_req, res) => {
  try {
    if (!isSqliteEnabled()) {
      return res.json({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        leagueRules: [],
      });
    }
    await db.init().catch(() => {});
    await predictionsDb.init().catch(() => {});
    let leagueRules = db.getAllLeagueRules();
    if (leagueRules.length === 0) {
      scheduleBackgroundLeagueRulesRefresh();
    }
    res.json({
      success: true,
      sqliteBlocked: false,
      count: leagueRules.length,
      leagueRules,
    });
  } catch (err: any) {
    console.error('[StatsRouter] Failed to load league rules:', err);
    res.status(500).json({ success: false, error: 'Failed to load league rules' });
  }
});

statsRouter.post('/league-rules/recompute', requireAdmin, async (_req, res) => {
  try {
    if (!isSqliteEnabled()) {
      return res.json({
        success: false,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        leagueRules: [],
      });
    }
    await db.init().catch(() => {});
    await predictionsDb.init().catch(() => {});
    const leagueRules = ServerEngine.refreshAndPersistLeagueRules();
    // Invalidate cached calibration so fresh rules propagate
    cachedCalibration = null;
    cachedCalibrationTime = 0;
    res.json({
      success: true,
      sqliteBlocked: false,
      count: leagueRules.length,
      leagueRules,
    });
  } catch (err: any) {
    console.error('[StatsRouter] Failed to recompute league rules:', err);
    res.status(500).json({ success: false, error: 'Failed to recompute league rules' });
  }
});

statsRouter.get('/league-rankings', async (req, res) => {
  try {
    if (!isSqliteEnabled()) {
      return res.json(leaguePerformanceDb.getResponse());
    }
    await db.init().catch(() => {});
    await predictionsDb.init().catch(() => {});
    if (req.query.refresh === '1' || req.query.refresh === 'true') {
      leaguePerformanceDb.recomputeAndPersistRankings();
      fixturesWorkerService.invalidateLeaguePerformanceCaches();
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(leaguePerformanceDb.getResponse());
  } catch (err: any) {
    console.error('[StatsRouter] Failed to load league rankings:', err);
    res.status(500).json({ success: false, error: 'Failed to load league rankings' });
  }
});

statsRouter.post('/league-rankings/recompute', async (_req, res) => {
  try {
    if (!isSqliteEnabled()) {
      return res.json({
        ...leaguePerformanceDb.getResponse(),
        success: false,
        sqliteBlocked: true,
      });
    }
    await db.init().catch(() => {});
    await predictionsDb.init().catch(() => {});
    leaguePerformanceDb.recomputeAndPersistRankings();
    fixturesWorkerService.invalidateLeaguePerformanceCaches();
    res.setHeader('Cache-Control', 'no-store');
    res.json(leaguePerformanceDb.getResponse());
  } catch (err: any) {
    console.error('[StatsRouter] Failed to recompute league rankings:', err);
    res.status(500).json({ success: false, error: 'Failed to recompute league rankings' });
  }
});

statsRouter.post('/league-rankings/clear-imported', async (_req, res) => {
  try {
    if (!isSqliteEnabled()) {
      return res.json({
        ...leaguePerformanceDb.getResponse(),
        success: false,
        sqliteBlocked: true,
      });
    }
    await db.init().catch(() => {});
    await predictionsDb.init().catch(() => {});
    leaguePerformanceDb.clearImportedOutcomes();
    fixturesWorkerService.invalidateLeaguePerformanceCaches();
    res.setHeader('Cache-Control', 'no-store');
    res.json(leaguePerformanceDb.getResponse());
  } catch (err: any) {
    console.error('[StatsRouter] Failed to clear imported league outcomes:', err);
    res.status(500).json({ success: false, error: 'Failed to clear imported league outcomes' });
  }
});

statsRouter.post('/league-rankings/override', requireAdmin, async (req, res) => {
  try {
    if (!isSqliteEnabled()) {
      return res.json({
        ...leaguePerformanceDb.getResponse(),
        success: false,
        sqliteBlocked: true,
      });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const leagueName = typeof body.leagueName === 'string' ? body.leagueName.trim().slice(0, 120) : '';
    const leagueCode = typeof body.leagueCode === 'string' ? body.leagueCode.trim().slice(0, 120) : '';
    const country = typeof body.country === 'string' ? body.country.trim().slice(0, 80) : '';
    const tier = typeof body.tier === 'string' ? body.tier.trim().toUpperCase() : '';

    if (!leagueName) {
      return res.status(400).json({ success: false, error: 'League name is required.' });
    }
    if (tier !== 'TOP_WINNING' && tier !== 'MOST_LOSING' && tier !== 'NEUTRAL' && tier !== 'AUTO') {
      return res.status(400).json({ success: false, error: 'Invalid ranking tier override.' });
    }

    await db.init().catch(() => {});
    await predictionsDb.init().catch(() => {});
    leaguePerformanceDb.setManualOverride({
      leagueCode: leagueCode || leagueName,
      leagueName,
      country: country || undefined,
      tier,
    });
    fixturesWorkerService.invalidateLeaguePerformanceCaches();
    res.setHeader('Cache-Control', 'no-store');
    res.json(leaguePerformanceDb.getResponse());
  } catch (err: any) {
    console.error('[StatsRouter] Failed to update manual league ranking override:', err);
    res.status(500).json({ success: false, error: 'Failed to update league ranking override' });
  }
});

statsRouter.get('/completeness', async (req, res) => {
  try {
    if (!isSqliteEnabled()) {
      const emptySummary = completenessService.getCachedOrComputeSummary(0);
      return res.json({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        completeness: emptySummary.report,
        topMissingLeagues: [],
        queueStats: db.getHydrationQueueStats(),
        workerStatus: hydrationWorkerService.getStatus(),
      });
    }
    await db.init().catch(() => {});
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const summary = forceRefresh
      ? completenessService.evaluateFleetCompleteness({ persist: true, quiet: true })
      : completenessService.getCachedOrComputeSummary();
    const workerStatus = hydrationWorkerService.getStatus();

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      sqliteBlocked: false,
      completeness: summary.report,
      topMissingLeagues: summary.topMissingLeagues,
      queueStats: workerStatus.queueStats,
      workerStatus,
    });
  } catch (err: any) {
    console.error('[StatsRouter] Failed to evaluate data completeness:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to evaluate data completeness',
    });
  }
});

