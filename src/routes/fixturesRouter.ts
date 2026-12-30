import fs from 'fs';
import express, { Router } from 'express';
import { requireAuth } from '../core/auth.js';
import { db } from '../core/db.js';
import { predictionsDb } from '../core/predictionsDb.js';
import { runtimeConstraints } from '../core/runtimeProfile.js';
import { getSqliteGateState, isSqliteEnabled, sqliteDb } from '../core/sqliteClient.js';
import { getScrapingGateState, isScrapingEnabled } from '../core/scrapingGate.js';
import { cleanFixtureId, HeadToHeadMeasurement } from '../core/types.js';
import { runBacktestComparison } from '../core/backtestComparison.js';
import { flashscoreScraperService } from '../services/flashscoreScraperService.js';
import { loggerService } from '../services/loggerService.js';
import { OnDemandParser } from '../core/onDemandParser.js';
import { isPopulatedH2HMeasurement, mergeH2HMeasurements } from '../core/feedParser.js';
import { fixturesWorkerService } from '../services/fixturesWorkerService.js';
import { DELTA_MAX_AGE_MS, parseDeltaSince } from '../core/fixtureDelta.js';
import { getMatchDetailById } from '../services/matchDetailService.js';
import { getTeamFullProfile } from '../services/teamProfileService.js';
import {
  buildHistoryCsvExport,
  buildHistoryJsonExport,
  buildHistorySqliteTempFileExport,
  HistoryExportFormat,
  HistoryExportMode,
  HistoryExportScope,
  hydrateHistoryExportRecords,
} from '../services/historyExportService.js';

export const fixturesRouter = Router();
fixturesRouter.use(requireAuth);

const largeJsonParser = express.json({ limit: runtimeConstraints.isLowMemoryMode ? '6mb' : '16mb' });
const backtestJsonParser = express.json({ limit: runtimeConstraints.isLowMemoryMode ? '8mb' : '20mb' });

function isEtagMatch(clientEtag: string | undefined, serverEtag: string): boolean {
  if (!clientEtag) return false;
  return clientEtag === serverEtag || clientEtag === `W/${serverEtag}`;
}

function parseFavoriteLeaguesParam(raw: unknown): any[] | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

fixturesRouter.get('/', async (req, res) => {
  try {
    const leagueFilter = req.query.league as string | undefined;
    const favoriteLeagues = parseFavoriteLeaguesParam(req.query.favLeagues);
    const dateFilter = req.query.dateFilter as string | undefined;
    const dateParam = req.query.date as string | undefined;
    const startDate = req.query.startDate as string | undefined;
    const endDate = req.query.endDate as string | undefined;
    const search = req.query.search as string | undefined;
    const sortBy = req.query.sortBy as string | undefined;
    const marketFilter = req.query.marketFilter as string | undefined;
    const popularMarketsRaw = typeof req.query.popularMarkets === 'string' ? req.query.popularMarkets : undefined;
    const popularMarkets = popularMarketsRaw
      ? popularMarketsRaw.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 3)
      : undefined;
    const rawPage = req.query.page !== undefined ? parseInt(String(req.query.page), 10) : undefined;
    const rawPageSize = req.query.pageSize !== undefined ? parseInt(String(req.query.pageSize), 10) : undefined;
    const page = rawPage !== undefined && Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : undefined;
    const pageSize = rawPageSize !== undefined && Number.isFinite(rawPageSize) && rawPageSize >= 1 ? Math.min(250, rawPageSize) : undefined;
    const forceRefresh = req.query.force === '1' || req.query.force === 'true';

    // Phase 2 (§4.2.1): signature-only answer — one map lookup, no payload build.
    if (req.query.signature === '1' && !forceRefresh) {
      const sig = fixturesWorkerService.getFixturesSignature({
        league: leagueFilter,
        favoriteLeagues,
        date: dateParam,
        dateFilter,
        startDate,
        endDate,
        search,
        sortBy,
        marketFilter,
        popularMarkets,
        page,
        pageSize,
      });
      return res.status(200).json({
        success: true,
        signature: sig.signature,
        count: sig.count,
        resolvedDateFilter: sig.resolvedDateFilter,
        serverTimestamp: sig.serverTimestamp,
      });
    }

    // Phase 1 (§1.6): cheap 304 — compare the client's ETag against the last
    // good payload's ETag BEFORE building a new payload, so a tab-switch
    // revalidation costs one map lookup instead of a full query/build.
    if (!forceRefresh && req.headers['if-none-match']) {
      const sig = fixturesWorkerService.getFixturesSignature({
        league: leagueFilter,
        favoriteLeagues,
        date: dateParam,
        dateFilter,
        startDate,
        endDate,
        search,
        sortBy,
        marketFilter,
        popularMarkets,
        page,
        pageSize,
      });
      if (sig.signature && isEtagMatch(req.headers['if-none-match'], sig.signature)) {
        res.setHeader('ETag', sig.signature);
        res.setHeader('Cache-Control', 'private, no-cache, stale-while-revalidate=60');
        return res.status(304).end();
      }
    }

    const result = await fixturesWorkerService.queryUpcomingFixtures({
      league: leagueFilter,
      favoriteLeagues,
      date: dateParam,
      dateFilter,
      startDate,
      endDate,
      search,
      sortBy,
      marketFilter,
      popularMarkets,
      page,
      pageSize,
      forceRefresh,
    });

    res.setHeader('ETag', result.etag);
    res.setHeader('Cache-Control', 'private, no-cache, stale-while-revalidate=60');

    if (isEtagMatch(req.headers['if-none-match'], result.etag)) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', 'application/json');
    return res.status(200).send(result.jsonPayload);
  } catch (err: any) {
    loggerService.addLog({
      level: 'ERROR',
      category: 'DATA_FETCH',
      source: 'FixturesRouter',
      message: `Error fetching fixtures: ${err?.message}`,
    });
    console.error('[FixturesRouter] Error fetching fixtures:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch predictions' });
  }
});

fixturesRouter.get('/delta', async (req, res) => {
  try {
    // Phase 3 (§4.2.3): only fixtures changed since `since` (Unix ms or
    // ISO). The client patches them into its cached list in place by
    // fixture id instead of refetching the full payload. Registered before
    // `/:id` so "delta" is not treated as a fixture id.
    const since = parseDeltaSince(req.query.since);
    if (since === null) {
      return res.status(400).json({
        success: false,
        error: 'Missing or invalid since parameter (Unix ms or ISO date required).',
      });
    }
    if (Date.now() - since > DELTA_MAX_AGE_MS) {
      // Baseline too old to trust — tell the client to full-fetch.
      return res.status(200).json({
        success: true,
        changed: [],
        removedIds: [],
        serverTimestamp: Date.now(),
        fullRefreshRecommended: true,
        totalCount: 0,
      });
    }
    const leagueFilter = req.query.league as string | undefined;
    const favoriteLeagues = parseFavoriteLeaguesParam(req.query.favLeagues);
    const dateFilter = req.query.dateFilter as string | undefined;
    const dateParam = req.query.date as string | undefined;
    const startDate = req.query.startDate as string | undefined;
    const endDate = req.query.endDate as string | undefined;
    const search = req.query.search as string | undefined;
    const sortBy = req.query.sortBy as string | undefined;
    const marketFilter = req.query.marketFilter as string | undefined;
    const popularMarketsRaw = typeof req.query.popularMarkets === 'string' ? req.query.popularMarkets : undefined;
    const popularMarkets = popularMarketsRaw
      ? popularMarketsRaw.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 3)
      : undefined;

    const delta = fixturesWorkerService.queryFixturesDelta({
      since,
      league: leagueFilter,
      favoriteLeagues,
      date: dateParam,
      dateFilter,
      startDate,
      endDate,
      search,
      sortBy,
      marketFilter,
      popularMarkets,
    });
    res.setHeader('Cache-Control', 'private, no-cache');
    return res.status(200).json(delta);
  } catch (err: any) {
    console.error('[FixturesRouter] Error computing fixtures delta:', err);
    res.status(500).json({ success: false, error: 'Failed to compute fixtures delta' });
  }
});

fixturesRouter.get('/leagues', async (_req, res) => {
  try {
    const catalog = await fixturesWorkerService.getSortedLeaguesCatalog();
    res.setHeader('ETag', catalog.etag);
    res.setHeader('Cache-Control', 'private, no-cache');

    if (isEtagMatch(_req.headers['if-none-match'], catalog.etag)) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', 'application/json');
    return res.status(200).send(catalog.jsonPayload);
  } catch (err: any) {
    console.error('[FixturesRouter] Error loading leagues catalog:', err);
    res.status(500).json({ success: false, error: 'Failed to load leagues catalog' });
  }
});

fixturesRouter.get('/featured-tips', async (req, res) => {
  try {
    const forceRefresh = req.query.force === '1' || req.query.force === 'true';
    const probRange = typeof req.query.probRange === 'string' ? req.query.probRange : undefined;
    const minOdds = typeof req.query.minOdds === 'string' ? req.query.minOdds : undefined;
    const dayRange = typeof req.query.dayRange === 'string' ? req.query.dayRange : undefined;
    const result = await fixturesWorkerService.getFeaturedHighConfidenceTips(forceRefresh, probRange, minOdds, dayRange);

    res.setHeader('ETag', result.etag);
    res.setHeader('Cache-Control', 'private, no-cache, stale-while-revalidate=60');

    if (isEtagMatch(req.headers['if-none-match'], result.etag)) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', 'application/json');
    return res.status(200).send(result.jsonPayload);
  } catch (err: any) {
    console.error('[FixturesRouter] Error loading featured tips:', err);
    res.status(500).json({ success: false, error: 'Failed to load featured tips' });
  }
});

fixturesRouter.get('/featured-tips/evaluation', async (req, res) => {
  try {
    const forceRefresh = req.query.force === '1' || req.query.force === 'true';
    const result = await fixturesWorkerService.getFeaturedTipsEvaluation(forceRefresh);

    res.setHeader('ETag', result.etag);
    res.setHeader('Cache-Control', 'private, no-cache');

    if (isEtagMatch(req.headers['if-none-match'], result.etag)) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', 'application/json');
    return res.status(200).send(result.jsonPayload);
  } catch (err: any) {
    console.error('[FixturesRouter] Error loading featured tips evaluation:', err);
    res.status(500).json({
      success: false,
      error: 'Failed to load featured tips evaluation',
    });
  }
});

fixturesRouter.get('/value-bets/evaluation', async (req, res) => {
  try {
    const forceRefresh = req.query.force === '1' || req.query.force === 'true';

    const result = await fixturesWorkerService.getValueEdgeEvaluation(forceRefresh);

    res.setHeader('ETag', result.etag);
    res.setHeader('Cache-Control', 'private, no-cache');

    if (isEtagMatch(req.headers['if-none-match'], result.etag)) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', 'application/json');
    return res.status(200).send(result.jsonPayload);
  } catch (err: any) {
    console.error('[FixturesRouter] Error loading value edge evaluation:', err);
    res.status(500).json({
      success: false,
      error: 'Failed to load value edge evaluation',
    });
  }
});

fixturesRouter.post('/value-bets/reconcile', async (_req, res) => {
  try {
    const result = await fixturesWorkerService.reconcileValueEdgeEvaluation();
    return res.status(200).json({ success: true, ...result });
  } catch (err: any) {
    console.error('[FixturesRouter] Error reconciling value edge outcomes:', err);
    res.status(500).json({
      success: false,
      error: 'Failed to reconcile value edge outcomes',
    });
  }
});

fixturesRouter.get('/live', async (req, res) => {
  try {
    const league = req.query.league as string | undefined;
    const favoriteLeagues = parseFavoriteLeaguesParam(req.query.favLeagues);
    const search = req.query.search as string | undefined;
    const sortBy = req.query.sortBy as string | undefined;
    const marketFilter = req.query.marketFilter as string | undefined;
    const popularMarketsRaw = typeof req.query.popularMarkets === 'string' ? req.query.popularMarkets : undefined;
    const popularMarkets = popularMarketsRaw
      ? popularMarketsRaw.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 3)
      : undefined;
    const parsedLimit = parseInt((req.query.limit as string) || '200', 10);
    const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(500, parsedLimit)) : 200;

    const result = await fixturesWorkerService.queryLiveFixtures({
      league,
      favoriteLeagues,
      search,
      sortBy,
      marketFilter,
      popularMarkets,
      limit,
    });

    res.setHeader('ETag', result.etag);
    res.setHeader('Cache-Control', 'private, no-cache');

    if (isEtagMatch(req.headers['if-none-match'], result.etag)) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', 'application/json');
    return res.status(200).send(result.jsonPayload);
  } catch (err: any) {
    console.error('Error fetching live predictions from predictions db:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch live predictions' });
  }
});

fixturesRouter.get('/history', async (req, res) => {
  try {
    const league = req.query.league as string | undefined;
    const favoriteLeagues = parseFavoriteLeaguesParam(req.query.favLeagues);
    const search = req.query.search as string | undefined;
    const sortBy = req.query.sortBy as string | undefined;
    const marketFilter = req.query.marketFilter as string | undefined;
    const popularMarketsRaw = typeof req.query.popularMarkets === 'string' ? req.query.popularMarkets : undefined;
    const popularMarkets = popularMarketsRaw
      ? popularMarketsRaw.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 3)
      : undefined;
    const dateFilter = req.query.dateFilter as string | undefined;
    const rawLimit = req.query.limit;
    const parsedLimit = rawLimit !== undefined ? parseInt(String(rawLimit), 10) : 300;
    const limit = !isNaN(parsedLimit) && parsedLimit >= 0 ? parsedLimit : 300;
    const rawPage = req.query.page !== undefined ? parseInt(String(req.query.page), 10) : undefined;
    const rawPageSize = req.query.pageSize !== undefined ? parseInt(String(req.query.pageSize), 10) : undefined;
    const page = rawPage !== undefined && Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : undefined;
    const pageSize = rawPageSize !== undefined && Number.isFinite(rawPageSize) && rawPageSize >= 1 ? Math.min(200, rawPageSize) : undefined;
    const forceRefresh = req.query.refresh === 'true' || req.query.refresh === '1';

    const result = await fixturesWorkerService.queryHistoryFixtures({
      league,
      favoriteLeagues,
      search,
      sortBy,
      marketFilter,
      popularMarkets,
      dateFilter,
      limit,
      page,
      pageSize,
      forceRefresh,
    });

    res.setHeader('ETag', result.etag);
    res.setHeader('Cache-Control', 'private, no-cache');
    if (isEtagMatch(req.headers['if-none-match'], result.etag)) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', 'application/json');
    return res.status(200).send(result.jsonPayload);
  } catch (err: any) {
    console.error('Error fetching historical matches from predictions db:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch history' });
  }
});

fixturesRouter.post('/history/export', largeJsonParser, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawFormat = typeof body.format === 'string' ? body.format.trim().toLowerCase() : 'json';
    if (rawFormat !== 'json' && rawFormat !== 'csv' && rawFormat !== 'sqlite') {
      return res.status(400).json({
        success: false,
        error: 'Unsupported export format. Allowed formats: json, csv, sqlite.',
      });
    }
    const format: HistoryExportFormat = rawFormat;

    const rawMode = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : 'database';
    if (rawMode !== 'database' && rawMode !== 'imported') {
      return res.status(400).json({
        success: false,
        error: 'Unsupported export mode. Allowed modes: database, imported.',
      });
    }
    const mode: HistoryExportMode = rawMode;

    const rawScope = typeof body.scope === 'string' ? body.scope.trim().toLowerCase() : 'filtered';
    if (rawScope !== 'filtered' && rawScope !== 'all') {
      return res.status(400).json({
        success: false,
        error: 'Unsupported export scope. Allowed scopes: filtered, all.',
      });
    }
    const scope: HistoryExportScope = rawScope;

    if (mode === 'database' && !isSqliteEnabled()) {
      return res.status(409).json({
        success: false,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        error: 'Load Data (SQLite DB) is turned off. Turn on Load Data to export database prediction history.',
      });
    }

    const selections = Array.isArray(body.selections)
      ? body.selections.filter((s: any) => s && typeof s.fixtureId === 'string' && s.fixtureId.trim().length > 0)
      : undefined;
    const importedItems = Array.isArray(body.importedItems) ? body.importedItems : undefined;

    if (mode === 'imported' && (!importedItems || importedItems.length === 0)) {
      return res.status(400).json({
        success: false,
        error: 'No imported evaluation rows provided to export.',
      });
    }

    if (mode === 'database' && scope === 'filtered' && (!selections || selections.length === 0)) {
      return res.status(400).json({
        success: false,
        error: 'No filtered matches selected for export.',
      });
    }

    const hydrated = await hydrateHistoryExportRecords({
      format,
      mode,
      scope,
      selections,
      importedItems,
      importedFileName: typeof body.importedFileName === 'string' ? body.importedFileName.slice(0, 180) : undefined,
      filterSummary: body.filterSummary && typeof body.filterSummary === 'object' ? body.filterSummary : undefined,
    });

    if (hydrated.predictions.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'No matching historical records found to export.',
      });
    }

    const dateStamp = new Date().toISOString().slice(0, 10);
    const modePrefix = mode === 'imported' ? 'imported_evaluation' : 'history_evaluation';
    const scopeSuffix = scope === 'all' ? 'all' : 'filtered';

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Export-Count', String(hydrated.predictions.length));
    res.setHeader('X-Export-Format', format);

    if (format === 'json') {
      const jsonText = buildHistoryJsonExport(hydrated);
      const filename = `apex_${modePrefix}_${scopeSuffix}_${dateStamp}.json`;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.status(200).send(jsonText);
    }

    if (format === 'csv') {
      const csvText = buildHistoryCsvExport(hydrated);
      const filename = `apex_${modePrefix}_${scopeSuffix}_${dateStamp}.csv`;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.status(200).send(csvText);
    }

    const sqliteExport = buildHistorySqliteTempFileExport(hydrated);
    const filename = `apex_${modePrefix}_${scopeSuffix}_${dateStamp}.db`;
    res.setHeader('Content-Type', 'application/vnd.sqlite3');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(sqliteExport.sizeBytes));

    const stream = fs.createReadStream(sqliteExport.tmpPath);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      try {
        stream.destroy();
      } catch {}
      sqliteExport.cleanup();
    };

    stream.on('error', (streamErr) => {
      cleanup();
      console.error('Error streaming SQLite history export:', streamErr);
      if (!res.headersSent) {
        res.status(500).json({ success: false, error: 'Failed to stream SQLite export' });
      }
    });

    res.on('finish', cleanup);
    res.on('close', cleanup);
    return stream.pipe(res);
  } catch (err: any) {
    console.error('Error exporting historical prediction evaluation:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to export historical prediction evaluation',
    });
  }
});

fixturesRouter.get('/predictions/export', async (req, res) => {
  try {
    if (!isSqliteEnabled()) {
      return res.status(409).json({
        success: false,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        error: 'SQLite database is switched off. Enable SQLite DB manually before exporting predictions.',
      });
    }
    await db.init();
    await predictionsDb.init();
    const sortByProb = req.query.sortByProb as 'desc' | 'asc' | undefined;
    const payload = predictionsDb.export1X2Predictions(sortByProb);

    if (req.query.download === '1' || req.query.download === 'true') {
      const filename = `apex_1x2_predictions_${new Date().toISOString().slice(0, 10)}.json`;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(JSON.stringify(payload, null, 2));
    }

    res.json({
      success: true,
      ...payload,
    });
  } catch (err: any) {
    console.error('Error exporting predictions:', err);
    res.status(500).json({ success: false, error: 'Failed to export predictions' });
  }
});

fixturesRouter.post('/predictions/evaluate-imported', largeJsonParser, async (req, res) => {
  try {
    if (!isSqliteEnabled()) {
      return res.status(409).json({
        success: false,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        error: 'SQLite database is switched off. Enable SQLite DB manually before evaluating imported predictions.',
      });
    }
    await db.init();
    await predictionsDb.init();
    const result = predictionsDb.evaluateImportedPredictions(req.body);
    if (result.success) {
      fixturesWorkerService.invalidate();
    }
    res.json(result);
  } catch (err: any) {
    console.error('Error evaluating imported predictions:', err);
    res.status(500).json({ success: false, error: 'Failed to evaluate imported predictions' });
  }
});

fixturesRouter.post('/predictions/backtest-compare', backtestJsonParser, async (req, res) => {
  try {
    if (!isSqliteEnabled()) {
      return res.status(409).json({
        success: false,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        error: 'SQLite database is switched off. Enable SQLite DB manually before running backtest comparison.',
      });
    }
    await db.init();
    await predictionsDb.init();

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const maxMatchesRaw = Number(body.maxMatches ?? 250);
    const maxMatches = Number.isFinite(maxMatchesRaw)
      ? Math.max(10, Math.min(500, Math.floor(maxMatchesRaw)))
      : 250;
    const useMelbetOdds = body.useMelbetOdds !== false;
    const useCalibration = body.useCalibration !== false;
    const sourceLabel =
      typeof body.sourceLabel === 'string' && body.sourceLabel.trim()
        ? body.sourceLabel.trim().slice(0, 140)
        : undefined;

    let payloadToCompare: any = body.payload !== undefined ? body.payload : body;
    let effectiveLabel = sourceLabel || 'Uploaded Prediction Export';

    if (body.useSavedHistory === true) {
      effectiveLabel = 'Saved Prediction History (DB)';
      const rows = sqliteDb
        .prepare(`
          SELECT fixture_id, league, league_name, match_date, kick_off_time,
                 home_team, away_team, status, home_score, away_score,
                 home_xg, away_xg, home_win_prob, draw_prob, away_win_prob,
                 over15_prob, over25_prob, over35_prob, btts_prob,
                 tip_key, tip_name, tip_prob, full_fixture_json
          FROM predictions
          WHERE UPPER(status) = 'FINISHED'
            AND home_score IS NOT NULL
            AND away_score IS NOT NULL
          ORDER BY match_date DESC, kick_off_time DESC
          LIMIT ?
        `)
        .all(maxMatches) as any[];

      payloadToCompare = {
        exportedAt: new Date().toISOString(),
        predictions: rows.map((r) => {
          let fullFix: any = null;
          if (r.full_fixture_json) {
            try {
              fullFix = JSON.parse(r.full_fixture_json);
            } catch {}
          }
          return {
            fixtureId: r.fixture_id,
            league: r.league,
            leagueName: r.league_name,
            matchDate: r.match_date,
            kickOffTime: r.kick_off_time,
            homeTeam: r.home_team,
            awayTeam: r.away_team,
            status: r.status,
            homeScore: r.home_score,
            awayScore: r.away_score,
            homeXG: r.home_xg,
            awayXG: r.away_xg,
            homeWinProb: r.home_win_prob,
            drawProb: r.draw_prob,
            awayWinProb: r.away_win_prob,
            over15Prob: r.over15_prob,
            over25Prob: r.over25_prob,
            over35Prob: r.over35_prob,
            bttsProb: r.btts_prob,
            tipKey: r.tip_key,
            tipName: r.tip_name,
            tipProb: r.tip_prob,
            marketOdds: fullFix?.marketOdds || fullFix?.prediction?.marketOdds,
            measurements: fullFix?.measurements || fullFix?.prediction?.measurements,
          };
        }),
      };
    }

    const report = runBacktestComparison(payloadToCompare, {
      useMelbetOdds,
      useCalibration,
      maxMatches,
      sourceLabel: effectiveLabel,
    });
    res.setHeader('Cache-Control', 'no-store');
    return res.status(report.success ? 200 : 400).json(report);
  } catch (err: any) {
    console.error('Error running backtest comparison:', err);
    return res.status(500).json({
      success: false,
      error: err?.message || 'Failed to run backtest comparison.',
    });
  }
});

fixturesRouter.get('/standings/catalog', async (req, res) => {
  try {
    const catalog = await fixturesWorkerService.getStandingsCatalog();
    res.setHeader('ETag', catalog.etag);
    res.setHeader('Cache-Control', 'private, no-cache');

    if (isEtagMatch(req.headers['if-none-match'], catalog.etag)) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', 'application/json');
    return res.status(200).send(catalog.jsonPayload);
  } catch (err: any) {
    console.error('Error loading standings catalog:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch standings catalog' });
  }
});

fixturesRouter.get('/standings/:league', async (req, res) => {
  try {
    const league = req.params.league || 'england_premier_league';
    const leagueUrl = typeof req.query.leagueUrl === 'string' ? req.query.leagueUrl : undefined;
    const leagueName = typeof req.query.leagueName === 'string' ? req.query.leagueName : undefined;
    const homeTeam = typeof req.query.homeTeam === 'string' ? req.query.homeTeam : undefined;
    const awayTeam = typeof req.query.awayTeam === 'string' ? req.query.awayTeam : undefined;
    if (!isSqliteEnabled()) {
      return res.json({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        scrapingBlocked: !isScrapingEnabled(),
        scrapingGate: getScrapingGateState(),
        league,
        standings: {
          leagueCode: league,
          leagueName: leagueName || league.replace(/_/g, ' ').toUpperCase(),
          country: 'LEAGUE',
          season: '',
          updatedAt: '',
          source: 'FLASHSCORE_SCRAPED',
          table: [],
          groups: [],
        },
      });
    }
    const standings = await flashscoreScraperService.getLeagueStandings(league, {
      leagueUrl,
      leagueName,
      homeTeam,
      awayTeam,
    });
    res.json({
      success: true,
      scrapingBlocked: !isScrapingEnabled(),
      scrapingGate: getScrapingGateState(),
      league,
      standings,
    });
  } catch (err: any) {
    console.error('Error fetching league standings:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch league standings' });
  }
});

fixturesRouter.get('/:id/h2h', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSqliteEnabled()) {
      return res.json({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        scrapingBlocked: !isScrapingEnabled(),
        scrapingGate: getScrapingGateState(),
        h2h: null,
      });
    }
    await db.init();
    await predictionsDb.init();
    const fixtureId = req.params.id;
    let homeTeam = req.query.home as string | undefined;
    let awayTeam = req.query.away as string | undefined;
    const cleanId = cleanFixtureId(fixtureId);

    // If home or away team not provided in query params, resolve across all DB tables (including paired IDs)
    if (!homeTeam || !awayTeam) {
      const pairedIds = db.findPairedFixtureIds(fixtureId);
      const predMap = predictionsDb.getPredictionsByIds([fixtureId, cleanId, ...pairedIds]);
      const storedPred =
        predMap.get(fixtureId) ||
        predMap.get(cleanId) ||
        Array.from(predMap.values()).find((p) => Boolean(p?.homeTeam && p?.awayTeam)) ||
        null;
      const stored =
        storedPred ||
        db.getFixtureById(fixtureId) ||
        db.getFixtureById(cleanId);
      if (stored) {
        homeTeam = homeTeam || stored.homeTeam;
        awayTeam = awayTeam || stored.awayTeam;
      } else {
        const scraped = db.getFlashscoreScrapedMatchById(fixtureId) || db.getFlashscoreScrapedMatchById(cleanId);
        if (scraped) {
          homeTeam = homeTeam || scraped.home?.name;
          awayTeam = awayTeam || scraped.away?.name;
        } else {
          const hist = db.getHistoricalMatchById(fixtureId) || db.getHistoricalMatchById(cleanId);
          if (hist) {
            homeTeam = homeTeam || hist.homeTeam;
            awayTeam = awayTeam || hist.awayTeam;
          }
        }
      }
    }

    const dbBaseline = db.getPredictionMeasurement(fixtureId, homeTeam, awayTeam);
    let h2h: HeadToHeadMeasurement | null = null;
    try {
      h2h = await flashscoreScraperService.getMatchHeadToHead(fixtureId, homeTeam, awayTeam);
    } catch {
      h2h = null;
    }
    if (
      !isPopulatedH2HMeasurement(h2h) ||
      (h2h?.homeRecentMatches?.length ?? 0) < 10 ||
      (h2h?.awayRecentMatches?.length ?? 0) < 10 ||
      (h2h?.recentH2H?.length ?? 0) === 0
    ) {
      const onDemand = await OnDemandParser.getParsedH2H(fixtureId, homeTeam, awayTeam);
      h2h = mergeH2HMeasurements(h2h, onDemand, homeTeam, awayTeam);
    }
    h2h = mergeH2HMeasurements(h2h, dbBaseline, homeTeam, awayTeam);
    res.json({
      success: true,
      scrapingBlocked: !isScrapingEnabled(),
      scrapingGate: getScrapingGateState(),
      h2h,
    });
  } catch (err: any) {
    console.error('Error fetching fixture H2H:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch H2H' });
  }
});

fixturesRouter.get('/teams/suggest', async (req, res) => {
  try {
    const q = typeof req.query.q === 'string'
      ? req.query.q
      : typeof req.query.search === 'string'
      ? req.query.search
      : '';
    const rawLimit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 8;
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, rawLimit)) : 8;

    const result = await fixturesWorkerService.suggestTeams(q, limit);
    res.setHeader('ETag', result.etag);
    res.setHeader('Cache-Control', 'private, no-cache');

    if (isEtagMatch(req.headers['if-none-match'], result.etag)) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', 'application/json');
    return res.status(200).send(result.jsonPayload);
  } catch (err: any) {
    console.error('Error suggesting teams:', err);
    res.status(500).json({ success: false, error: 'Failed to suggest teams' });
  }
});

fixturesRouter.get('/teams/profile', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSqliteEnabled()) {
      return res.json({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        profile: null,
      });
    }

    const name = typeof req.query.name === 'string' ? req.query.name.trim() : '';
    if (!name || name.length > 120) {
      return res.status(400).json({
        success: false,
        profile: null,
        error: !name ? 'Team name is required' : 'Team name is too long',
      });
    }

    const leagueCode = typeof req.query.leagueCode === 'string' ? req.query.leagueCode.trim() : undefined;
    const leagueName = typeof req.query.leagueName === 'string' ? req.query.leagueName.trim() : undefined;
    const fixtureId = typeof req.query.fixtureId === 'string' ? req.query.fixtureId.trim() : undefined;
    const badge = typeof req.query.badge === 'string' ? req.query.badge.trim() : undefined;

    const profile = await getTeamFullProfile({
      name,
      leagueCode,
      leagueName,
      fixtureId,
      badge,
    });

    return res.json({
      success: true,
      profile,
    });
  } catch (err: any) {
    console.error('Error fetching team profile:', err);
    res.status(500).json({
      success: false,
      profile: null,
      error: 'Failed to fetch team profile',
    });
  }
});

fixturesRouter.get('/:id', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSqliteEnabled()) {
      return res.json({
        success: true,
        sqliteBlocked: true,
        sqliteGate: getSqliteGateState(),
        fixture: null,
      });
    }
    const fixture = await getMatchDetailById(req.params.id);
    if (!fixture) {
      return res.status(404).json({ success: false, error: 'Fixture not found in database' });
    }
    return res.json({ success: true, fixture });
  } catch (err: any) {
    loggerService.addLog({
      level: 'ERROR',
      category: 'DATA_FETCH',
      source: 'MatchDetail',
      message: `Error fetching fixture detail for ${req.params.id}: ${err?.message}`,
    });
    console.error('Error fetching fixture detail:', err);
    res.status(500).json({ success: false, error: 'Failed to fetch fixture detail' });
  }
});
