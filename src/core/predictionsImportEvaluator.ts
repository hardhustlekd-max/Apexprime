import {
  cleanFixtureId,
  DEFAULT_ENGINE_SETTINGS,
  EngineSettings,
  Fixture,
  MarketOption,
  PersistedLeaguePerformanceRecord,
  ScrapedMarketOdds,
} from './types.js';
import { isSimulationLeague } from './leagueMapper.js';
import { getRelativeDateStr, normalizeDateStr, normalizeTimeStr } from './dateUtils.js';
import { sqliteDb, isSqliteEnabled } from './sqliteClient.js';
import {
  evaluateMarketOutcome,
  extractMelbetOddFromScraped,
  normalizeMarketKey,
} from './marketEvaluator.js';
import { teamMatchScore } from './feedParser.js';
import { valueEdgeDb } from './valueEdgeDb.js';
import { ApexEngine } from './poisson.js';
import { inferEffectiveMinDepthFromPrediction } from './poissonMarkets.js';
import { resolveTierRuleFallback } from './leagueRules.js';
import { db } from './db.js';
import { leaguePerformanceDb } from './leaguePerformanceDb.js';

export function getPersistedEngineSettings(): EngineSettings {
  if (!isSqliteEnabled()) return DEFAULT_ENGINE_SETTINGS;
  try {
    const row = sqliteDb
      .prepare("SELECT value FROM app_settings WHERE key = 'engine_settings'")
      .get() as { value?: string } | undefined;
    if (row?.value) {
      return { ...DEFAULT_ENGINE_SETTINGS, ...JSON.parse(row.value) };
    }
  } catch {}
  return DEFAULT_ENGINE_SETTINGS;
}

export function parseMatchTimestampMs(matchDate: string, kickOffTime: string, fixture?: Fixture): number | null {
  if (fixture?.timestamp && fixture.timestamp > 0) {
    return fixture.timestamp > 1e11 ? fixture.timestamp : fixture.timestamp * 1000;
  }

  const normDate = normalizeDateStr(matchDate);
  const dateParts = normDate.split('-').map((p) => parseInt(p, 10));
  if (dateParts.length !== 3 || dateParts.some(isNaN)) return null;

  const normTime = normalizeTimeStr(kickOffTime);
  if (!normTime || !normTime.includes(':')) return null;

  const timeParts = normTime.split(':').map((p) => parseInt(p, 10));
  if (timeParts.length < 2 || isNaN(timeParts[0]) || isNaN(timeParts[1])) return null;

  return Date.UTC(dateParts[0], dateParts[1] - 1, dateParts[2], timeParts[0], timeParts[1]);
}

export function getUtcDayOffsetFromToday(matchDateStr: string, todayStr: string): number | null {
  const normMatch = normalizeDateStr(matchDateStr);
  const normToday = normalizeDateStr(todayStr);
  const mParts = normMatch.split('-').map((n) => parseInt(n, 10));
  const tParts = normToday.split('-').map((n) => parseInt(n, 10));
  if (mParts.length !== 3 || tParts.length !== 3 || mParts.some(isNaN) || tParts.some(isNaN)) {
    return null;
  }
  const mUtc = Date.UTC(mParts[0], mParts[1] - 1, mParts[2]);
  const tUtc = Date.UTC(tParts[0], tParts[1] - 1, tParts[2]);
  return Math.round((mUtc - tUtc) / 86_400_000);
}

export interface EvaluatedImportedPredictionsResult {
  success: boolean;
  error?: string;
  summary: {
    totalImported: number;
    evaluatedCount: number;
    pendingCount: number;
    wonCount: number;
    lostCount: number;
    voidCount: number;
    accuracy: number;
    homePicksCount: number;
    drawPicksCount: number;
    awayPicksCount: number;
  };
  evaluated: Array<{
    fixtureId: string;
    league: string;
    leagueName: string;
    matchDate: string;
    kickOffTime: string;
    homeTeam: string;
    awayTeam: string;
    status: string;
    homeScore: number | null;
    awayScore: number | null;
    homeXG: number | null;
    awayXG: number | null;
    homeWinProb: number;
    drawProb: number;
    awayWinProb: number;
    over15Prob?: number | null;
    over25Prob?: number | null;
    over35Prob?: number | null;
    bttsProb?: number | null;
    tipKey: string;
    tipName: string;
    tipProb: number;
    marketOdds?: ScrapedMarketOdds;
    markets?: Array<{ key: string; name: string; probability: number; isBanker?: boolean; marketOdds?: number }>;
    actualOutcome: 'HOME_WIN' | 'DRAW' | 'AWAY_WIN' | null;
    isCorrect: boolean | null;
    evaluationState: 'WON' | 'LOST' | 'VOID' | 'PENDING';
  }>;
  leagueRankings?: PersistedLeaguePerformanceRecord[];
  rankingsUpdated?: boolean;
}

export function evaluateImportedPredictionsPayload(
  importedPayload: any,
  onInvalidateAccuracies?: () => void
): EvaluatedImportedPredictionsResult {
  let rawList: any[] = [];
  if (Array.isArray(importedPayload)) {
    rawList = importedPayload;
  } else if (importedPayload && Array.isArray(importedPayload.predictions)) {
    rawList = importedPayload.predictions;
  } else if (importedPayload && Array.isArray(importedPayload.fixtures)) {
    rawList = importedPayload.fixtures;
  } else {
    return {
      success: false,
      error: 'Invalid JSON format: expected an array of predictions or an object with a "predictions" array.',
      summary: {
        totalImported: 0,
        evaluatedCount: 0,
        pendingCount: 0,
        wonCount: 0,
        lostCount: 0,
        voidCount: 0,
        accuracy: 0,
        homePicksCount: 0,
        drawPicksCount: 0,
        awayPicksCount: 0,
      },
      evaluated: [],
    };
  }

  if (rawList.length === 0) {
    return {
      success: false,
      error: 'JSON file contains 0 predictions.',
      summary: {
        totalImported: 0,
        evaluatedCount: 0,
        pendingCount: 0,
        wonCount: 0,
        lostCount: 0,
        voidCount: 0,
        accuracy: 0,
        homePicksCount: 0,
        drawPicksCount: 0,
        awayPicksCount: 0,
      },
      evaluated: [],
    };
  }

  const sqliteActive = isSqliteEnabled();

  // Prepare lookup statements against SQLite database to reconcile actual scores (only if SQLite is enabled)
  const predStmt = sqliteActive
    ? sqliteDb.prepare(`
        SELECT status, home_score, away_score, full_fixture_json
        FROM predictions
        WHERE (fixture_id = ? OR fixture_id = ?)
          OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?)
        LIMIT 1
      `)
    : null;

  const scrapedStmt = sqliteActive
    ? sqliteDb.prepare(`
        SELECT status, home_score, away_score
        FROM flashscore_scraped_matches
        WHERE (match_id = ? OR match_id = ?)
          OR (LOWER(home_name) = LOWER(?) AND LOWER(away_name) = LOWER(?) AND SUBSTR(match_date, 1, 10) = ?)
        LIMIT 1
      `)
    : null;

  const histStmt = sqliteActive
    ? sqliteDb.prepare(`
        SELECT fthg as home_score, ftag as away_score
        FROM historical_matches
        WHERE (id = ? OR id = ? OR id = ?)
          OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?)
        LIMIT 1
      `)
    : null;

  const upcomingStmt = sqliteActive
    ? sqliteDb.prepare(`
        SELECT status, score_json
        FROM upcoming_fixtures
        WHERE id IN (?, ?, ?, ?)
          OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?)
        LIMIT 1
      `)
    : null;

  const oddsCacheStmt = sqliteActive
    ? sqliteDb.prepare(`
        SELECT odds_json
        FROM match_odds_cache
        WHERE fixture_id IN (?, ?, ?, ?, ?)
        LIMIT 1
      `)
    : null;

  const upcomingOddsStmt = sqliteActive
    ? sqliteDb.prepare(`
        SELECT market_odds_json
        FROM upcoming_fixtures
        WHERE market_odds_json IS NOT NULL
          AND (
            id IN (?, ?, ?, ?)
            OR (LOWER(home_team) = LOWER(?) AND LOWER(away_team) = LOWER(?) AND match_date = ?)
          )
        LIMIT 1
      `)
    : null;

  let lazyNormalizedPool: Array<{
    date: string;
    home: string;
    away: string;
    homeScore: number;
    awayScore: number;
    status: string;
  }> | null = null;

  const findNormalizedScoreFallback = (
    hName: string,
    aName: string,
    mDate: string
  ): { homeScore: number; awayScore: number; status: string } | null => {
    if (!sqliteActive || !hName || !aName) return null;
    if (lazyNormalizedPool === null) {
      lazyNormalizedPool = [];
      try {
        const pRows = sqliteDb
          .prepare(`
            SELECT match_date, home_team, away_team, home_score, away_score, status
            FROM predictions
            WHERE home_score IS NOT NULL AND away_score IS NOT NULL AND UPPER(status) = 'FINISHED'
          `)
          .all() as any[];
        for (const r of pRows) {
          lazyNormalizedPool.push({
            date: normalizeDateStr(r.match_date || ''),
            home: r.home_team || '',
            away: r.away_team || '',
            homeScore: Number(r.home_score),
            awayScore: Number(r.away_score),
            status: 'FINISHED',
          });
        }
        const sRows = sqliteDb
          .prepare(`
            SELECT match_date, home_name, away_name, home_score, away_score, status
            FROM flashscore_scraped_matches
            WHERE home_score IS NOT NULL AND away_score IS NOT NULL AND UPPER(status) = 'FINISHED'
          `)
          .all() as any[];
        for (const r of sRows) {
          lazyNormalizedPool.push({
            date: normalizeDateStr(String(r.match_date || '').slice(0, 10)),
            home: r.home_name || '',
            away: r.away_name || '',
            homeScore: Number(r.home_score),
            awayScore: Number(r.away_score),
            status: 'FINISHED',
          });
        }
        const hRows = sqliteDb
          .prepare(`
            SELECT match_date, home_team, away_team, fthg, ftag
            FROM historical_matches
            WHERE fthg IS NOT NULL AND ftag IS NOT NULL
          `)
          .all() as any[];
        for (const r of hRows) {
          lazyNormalizedPool.push({
            date: normalizeDateStr(r.match_date || ''),
            home: r.home_team || '',
            away: r.away_team || '',
            homeScore: Number(r.fthg),
            awayScore: Number(r.ftag),
            status: 'FINISHED',
          });
        }
      } catch {
        lazyNormalizedPool = [];
      }
    }

    const targetMs = mDate ? Date.parse(`${mDate}T12:00:00Z`) : NaN;
    let bestMatch: { homeScore: number; awayScore: number; status: string; score: number } | null = null;
    for (const cand of lazyNormalizedPool) {
      if (Number.isFinite(targetMs) && cand.date) {
        const candMs = Date.parse(`${cand.date}T12:00:00Z`);
        if (Number.isFinite(candMs) && Math.abs(candMs - targetMs) > 86_400_000) continue;
      }
      const hScore = teamMatchScore(hName, cand.home);
      if (hScore < 80) continue;
      const aScore = teamMatchScore(aName, cand.away);
      if (aScore < 80) continue;
      const combined = hScore + aScore;
      if (!bestMatch || combined > bestMatch.score) {
        bestMatch = {
          homeScore: cand.homeScore,
          awayScore: cand.awayScore,
          status: cand.status,
          score: combined,
        };
      }
    }
    return bestMatch
      ? { homeScore: bestMatch.homeScore, awayScore: bestMatch.awayScore, status: bestMatch.status }
      : null;
  };

  let wonCount = 0;
  let lostCount = 0;
  let voidCount = 0;
  let pendingCount = 0;
  let homePicksCount = 0;
  let drawPicksCount = 0;
  let awayPicksCount = 0;

  const evaluated: any[] = [];

  for (const item of rawList) {
    const fixtureId = String(item.fixtureId || item.id || '').trim();
    const cleanId = cleanFixtureId(fixtureId);
    const homeTeam = String(item.homeTeam || item.home_team || '').trim();
    const awayTeam = String(item.awayTeam || item.away_team || '').trim();
    const matchDate = normalizeDateStr(item.matchDate || item.match_date || getRelativeDateStr(0));
    const kickOffTime = String(item.kickOffTime || item.kick_off_time || 'TBD').trim();
    const league = String(item.league || 'ALL');
    const leagueName = String(item.leagueName || item.league_name || league);

    if (isSimulationLeague(league, leagueName, undefined, item.leagueUrl, item.stage, homeTeam, awayTeam)) {
      continue;
    }

    // Probabilities
    const hw = Number(item.homeWinProb ?? item.home_win_prob ?? item.prediction?.homeWinProb ?? 0);
    const dr = Number(item.drawProb ?? item.draw_prob ?? item.prediction?.drawProb ?? 0);
    const aw = Number(item.awayWinProb ?? item.away_win_prob ?? item.prediction?.awayWinProb ?? 0);

    // Determine predicted choice (supports all markets & combo markets)
    let tipKey: string = 'HOME_WIN';
    let tipName = item.tipName || item.tip_name || '';
    let tipProb = Number(item.tipProb ?? item.tip_prob ?? 0);

    const rawKey = normalizeMarketKey(item.tipKey || item.tip_key || item.predictedTip || '');
    if (rawKey) {
      tipKey = rawKey;
    } else {
      // Fallback to highest 1X2 probability
      if (hw >= dr && hw >= aw) {
        tipKey = 'HOME_WIN';
      } else if (aw >= hw && aw >= dr) {
        tipKey = 'AWAY_WIN';
      } else {
        tipKey = 'DRAW';
      }
    }

    if (!tipName) {
      tipName = tipKey === 'HOME_WIN' ? `${homeTeam} Win` : tipKey === 'AWAY_WIN' ? `${awayTeam} Win` : tipKey === 'DRAW' ? 'Draw' : tipKey;
    }
    if (tipProb <= 0) {
      tipProb = tipKey === 'HOME_WIN' ? hw : tipKey === 'AWAY_WIN' ? aw : tipKey === 'DRAW' ? dr : tipProb;
    }

    if (tipKey === 'HOME_WIN') homePicksCount++;
    else if (tipKey === 'DRAW') drawPicksCount++;
    else if (tipKey === 'AWAY_WIN') awayPicksCount++;

    // Resolve optional full markets array & Melbet marketOdds from item, predictions table, or match_odds_cache
    let resolvedMarkets: MarketOption[] | undefined = Array.isArray(item.markets) && item.markets.length > 0 ? item.markets : undefined;
    let resolvedMarketOdds: ScrapedMarketOdds | undefined =
      item.marketOdds?.provider === 'MELBET'
        ? item.marketOdds
        : item.prediction?.marketOdds?.provider === 'MELBET'
        ? item.prediction.marketOdds
        : undefined;
    let resolvedPredRow: any = null;
    if (predStmt) {
      resolvedPredRow = predStmt.get(fixtureId, cleanId, homeTeam, awayTeam, matchDate) as any;
      if (resolvedPredRow?.full_fixture_json) {
        try {
          const parsedDbFix = JSON.parse(resolvedPredRow.full_fixture_json) as Fixture;
          if (!resolvedMarketOdds) {
            if (parsedDbFix.marketOdds?.provider === 'MELBET') {
              resolvedMarketOdds = parsedDbFix.marketOdds;
            } else if (parsedDbFix.prediction?.marketOdds?.provider === 'MELBET') {
              resolvedMarketOdds = parsedDbFix.prediction.marketOdds;
            }
          }
          if (!resolvedMarkets) {
            if (parsedDbFix.markets && parsedDbFix.markets.length > 0) {
              resolvedMarkets = parsedDbFix.markets.map((m) => ({
                key: m.key,
                name: m.name,
                probability: m.probability,
                isBanker: m.isBanker,
                ...(m.marketOdds ? { marketOdds: m.marketOdds } : {}),
              }));
            } else if (parsedDbFix.prediction) {
              resolvedMarkets = ApexEngine.calculateMarkets(
                parsedDbFix.prediction,
                getPersistedEngineSettings(),
                homeTeam || parsedDbFix.homeTeam,
                awayTeam || parsedDbFix.awayTeam,
                resolvedMarketOdds,
                {
                  effectiveMinDepth: inferEffectiveMinDepthFromPrediction(
                    parsedDbFix.prediction,
                    parsedDbFix.mostLikelyOutcome
                  ),
                  leagueRule:
                    parsedDbFix.prediction.leagueRuleContext ||
                    (isSqliteEnabled() ? db.getLeagueRule(parsedDbFix.league, parsedDbFix.leagueName) : null) ||
                    resolveTierRuleFallback(parsedDbFix.league, parsedDbFix.leagueName, parsedDbFix.stage),
                }
              ).markets.map((m) => ({
                key: m.key,
                name: m.name,
                probability: m.probability,
                isBanker: m.isBanker,
                ...(m.marketOdds ? { marketOdds: m.marketOdds } : {}),
              }));
            }
          }
        } catch {}
      }
    }
    if (!resolvedMarketOdds && oddsCacheStmt) {
      try {
        const cachedRow = oddsCacheStmt.get(
          cleanId,
          fixtureId,
          `fs_${cleanId}`,
          `hist_${cleanId}`,
          `fs_hist_${cleanId}`
        ) as { odds_json?: string } | undefined;
        if (cachedRow?.odds_json) {
          const parsedOdds = JSON.parse(cachedRow.odds_json) as ScrapedMarketOdds;
          if (parsedOdds?.provider === 'MELBET') {
            resolvedMarketOdds = parsedOdds;
          }
        }
      } catch {}
    }
    if (!resolvedMarketOdds && upcomingOddsStmt) {
      try {
        const upRow = upcomingOddsStmt.get(
          cleanId,
          fixtureId,
          `fs_${cleanId}`,
          `hist_${cleanId}`,
          homeTeam,
          awayTeam,
          matchDate
        ) as { market_odds_json?: string } | undefined;
        if (upRow?.market_odds_json) {
          const parsedOdds = JSON.parse(upRow.market_odds_json) as ScrapedMarketOdds;
          if (parsedOdds?.provider === 'MELBET') {
            resolvedMarketOdds = parsedOdds;
          }
        }
      } catch {}
    }
    if (resolvedMarkets && resolvedMarketOdds) {
      resolvedMarkets = resolvedMarkets.map((m) => {
        const odd = m.marketOdds ?? extractMelbetOddFromScraped(m.key, resolvedMarketOdds);
        return odd !== undefined ? { ...m, marketOdds: odd } : m;
      });
    }

    // Reconcile actual scores
    let finalHomeScore: number | null = null;
    let finalAwayScore: number | null = null;
    let matchStatus = String(item.status || 'SCHEDULED').toUpperCase();

    // Priority 1: Was a valid score already present in the uploaded file?
    const itemHomeScore = item.homeScore !== undefined ? item.homeScore : item.home_score;
    const itemAwayScore = item.awayScore !== undefined ? item.awayScore : item.away_score;
    if (
      itemHomeScore !== null &&
      itemHomeScore !== undefined &&
      itemAwayScore !== null &&
      itemAwayScore !== undefined &&
      !isNaN(Number(itemHomeScore)) &&
      !isNaN(Number(itemAwayScore))
    ) {
      finalHomeScore = Number(itemHomeScore);
      finalAwayScore = Number(itemAwayScore);
      matchStatus = 'FINISHED';
    }

    // Priority 2: Look up updated result in predictions DB
    if (resolvedPredRow && (finalHomeScore === null || finalAwayScore === null)) {
      if (resolvedPredRow.home_score !== null && resolvedPredRow.away_score !== null) {
        finalHomeScore = Number(resolvedPredRow.home_score);
        finalAwayScore = Number(resolvedPredRow.away_score);
        matchStatus = String(resolvedPredRow.status || 'FINISHED').toUpperCase();
      }
    }

    // Priority 3: Look up in flashscore_scraped_matches
    if (scrapedStmt && (finalHomeScore === null || finalAwayScore === null)) {
      const scrapedRow = scrapedStmt.get(fixtureId, cleanId, homeTeam, awayTeam, matchDate) as any;
      if (scrapedRow && scrapedRow.home_score !== null && scrapedRow.away_score !== null) {
        finalHomeScore = Number(scrapedRow.home_score);
        finalAwayScore = Number(scrapedRow.away_score);
        matchStatus = String(scrapedRow.status || 'FINISHED').toUpperCase();
      }
    }

    // Priority 4: Look up in historical_matches
    if (histStmt && (finalHomeScore === null || finalAwayScore === null)) {
      const histRow = histStmt.get(fixtureId, cleanId, `fs_hist_${cleanId}`, homeTeam, awayTeam, matchDate) as any;
      if (histRow && histRow.home_score !== null && histRow.away_score !== null) {
        finalHomeScore = Number(histRow.home_score);
        finalAwayScore = Number(histRow.away_score);
        matchStatus = 'FINISHED';
      }
    }

    // Priority 5: Look up in upcoming_fixtures
    if (upcomingStmt && (finalHomeScore === null || finalAwayScore === null)) {
      const upRow = upcomingStmt.get(
        fixtureId,
        cleanId,
        `fs_${cleanId}`,
        `mb_${cleanId}`,
        homeTeam,
        awayTeam,
        matchDate
      ) as any;
      if (upRow && upRow.score_json) {
        try {
          const parsed = JSON.parse(upRow.score_json);
          if (parsed?.home !== undefined && parsed?.away !== undefined) {
            finalHomeScore = Number(parsed.home);
            finalAwayScore = Number(parsed.away);
            matchStatus = String(upRow.status || 'FINISHED').toUpperCase();
          }
        } catch {}
      }
    }

    // Priority 6: Normalized team-name ±1d fallback across DB tables (handles diacritics & TZ date boundaries)
    if ((finalHomeScore === null || finalAwayScore === null) && homeTeam && awayTeam) {
      const normHit = findNormalizedScoreFallback(homeTeam, awayTeam, matchDate);
      if (normHit) {
        finalHomeScore = normHit.homeScore;
        finalAwayScore = normHit.awayScore;
        matchStatus = normHit.status;
      }
    }

    // Outcome & Evaluation
    let actualOutcome: 'HOME_WIN' | 'DRAW' | 'AWAY_WIN' | null = null;
    let isCorrect: boolean | null = null;
    let evaluationState: 'WON' | 'LOST' | 'VOID' | 'PENDING' = 'PENDING';

    if (finalHomeScore !== null && finalAwayScore !== null && !isNaN(finalHomeScore) && !isNaN(finalAwayScore)) {
      if (finalHomeScore > finalAwayScore) actualOutcome = 'HOME_WIN';
      else if (finalAwayScore > finalHomeScore) actualOutcome = 'AWAY_WIN';
      else actualOutcome = 'DRAW';

      const outcome = evaluateMarketOutcome(tipKey, finalHomeScore, finalAwayScore);
      if (outcome === 'WON') {
        isCorrect = true;
        evaluationState = 'WON';
        wonCount++;
      } else if (outcome === 'VOID') {
        isCorrect = null;
        evaluationState = 'VOID';
        voidCount++;
      } else {
        isCorrect = false;
        evaluationState = 'LOST';
        lostCount++;
      }
    } else {
      evaluationState = 'PENDING';
      pendingCount++;
    }

    evaluated.push({
      fixtureId: fixtureId || `import_${evaluated.length}`,
      league,
      leagueName,
      matchDate,
      kickOffTime,
      homeTeam: homeTeam || 'Home Team',
      awayTeam: awayTeam || 'Away Team',
      status: matchStatus,
      homeScore: finalHomeScore,
      awayScore: finalAwayScore,
      homeXG: item.homeXG !== undefined && item.homeXG !== null ? Number(item.homeXG) : item.home_xg !== undefined && item.home_xg !== null ? Number(item.home_xg) : null,
      awayXG: item.awayXG !== undefined && item.awayXG !== null ? Number(item.awayXG) : item.away_xg !== undefined && item.away_xg !== null ? Number(item.away_xg) : null,
      homeWinProb: Number(hw.toFixed(3)),
      drawProb: Number(dr.toFixed(3)),
      awayWinProb: Number(aw.toFixed(3)),
      over15Prob: item.over15Prob ?? item.over15_prob ?? null,
      over25Prob: item.over25Prob ?? item.over25_prob ?? null,
      over35Prob: item.over35Prob ?? item.over35_prob ?? null,
      bttsProb: item.bttsProb ?? item.btts_prob ?? null,
      tipKey,
      tipName,
      tipProb: Number(tipProb.toFixed(3)),
      ...(resolvedMarketOdds ? { marketOdds: resolvedMarketOdds } : {}),
      markets: resolvedMarkets,
      actualOutcome,
      isCorrect,
      evaluationState,
    });
  }

  const totalImported = evaluated.length;
  const evaluatedCount = wonCount + lostCount;
  const accuracy = evaluatedCount > 0 ? Number(((wonCount / evaluatedCount) * 100).toFixed(1)) : 0;

  let leagueRankings: PersistedLeaguePerformanceRecord[] | undefined;
  let rankingsUpdated = false;
  if (sqliteActive) {
    const hasSettledImported = evaluated.some(
      (item) =>
        item.evaluationState === 'WON' ||
        item.evaluationState === 'LOST' ||
        item.evaluationState === 'VOID'
    );
    if (hasSettledImported) {
      if (onInvalidateAccuracies) onInvalidateAccuracies();
      leagueRankings = leaguePerformanceDb.recordImportedOutcomes(evaluated);
      rankingsUpdated = true;
      try {
        valueEdgeDb.reconcileValueEdgeOutcomes();
      } catch {}
    } else {
      leagueRankings = leaguePerformanceDb.getPersistedRankings(true);
    }
  }

  return {
    success: true,
    summary: {
      totalImported,
      evaluatedCount,
      pendingCount,
      wonCount,
      lostCount,
      voidCount,
      accuracy,
      homePicksCount,
      drawPicksCount,
      awayPicksCount,
    },
    evaluated,
    ...(leagueRankings ? { leagueRankings, rankingsUpdated } : {}),
  };
}
