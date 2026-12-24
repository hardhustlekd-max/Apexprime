import {
  BacktestComparisonReport,
  BacktestComparisonWinner,
  BacktestMarketComparisonSummary,
  BacktestMatchComparisonItem,
  BacktestMatchVerdict,
  cleanFixtureId,
  EngineSettings,
  Fixture,
  HeadToHeadMeasurement,
  HistoricalMatch,
  ScrapedMarketOdds,
} from './types.js';
import { getRelativeDateStr, normalizeDateStr } from './dateUtils.js';
import { cleanStr, isSimulationLeague } from './leagueMapper.js';
import { teamMatchScore } from './feedParser.js';
import { evaluateMarketOutcome, normalizeMarketKey } from './marketEvaluator.js';
import { ApexEngine } from './poisson.js';
import { sqliteDb, isSqliteEnabled } from './sqliteClient.js';
import { db } from './db.js';
import { getActiveCalibrationProfile, setActiveCalibrationProfile } from './calibration.js';
import { buildLeagueVolatilityLookup, resolveLeagueVolatility } from './leagueVolatility.js';
import { buildLeagueRuleLookup, resolveLeagueRule } from './leagueRules.js';
import { getPersistedEngineSettings } from './predictionsImportEvaluator.js';
import { recalibrateOddsAnchoredLiveProfile } from './backtestEngine.js';
import {
  EngineProfileId,
  normalizeEngineProfileId,
  resolveEngineProfile,
} from './engineProfiles.js';

export interface BacktestComparisonOptions {
  useMelbetOdds?: boolean;
  useCalibration?: boolean;
  maxMatches?: number;
  sourceLabel?: string;
  engineProfileId?: EngineProfileId | string;
  historicalMatchesOverride?: HistoricalMatch[];
  settingsOverride?: EngineSettings;
}

const PROB_EPS = 1e-4;
const BRIER_TIE_EPS = 0.0005;

function clampProb(p: number): number {
  if (!Number.isFinite(p)) return 0.5;
  return Math.max(PROB_EPS, Math.min(1 - PROB_EPS, p));
}

function binaryLogLoss(prob: number, actual: 0 | 1): number {
  const p = clampProb(prob);
  return -(actual * Math.log(p) + (1 - actual) * Math.log(1 - p));
}

function binaryBrier(prob: number, actual: 0 | 1): number {
  const p = Math.max(0, Math.min(1, Number.isFinite(prob) ? prob : 0.5));
  const diff = p - actual;
  return diff * diff;
}

function multiClassLogLoss(pH: number, pD: number, pA: number, actual: 'HOME_WIN' | 'DRAW' | 'AWAY_WIN'): number {
  const sum = pH + pD + pA || 1;
  const target = actual === 'HOME_WIN' ? pH / sum : actual === 'DRAW' ? pD / sum : pA / sum;
  return -Math.log(Math.max(1e-6, Math.min(1, target)));
}

function multiClassBrier(pH: number, pD: number, pA: number, actual: 'HOME_WIN' | 'DRAW' | 'AWAY_WIN'): number {
  const sum = pH + pD + pA || 1;
  const nH = pH / sum;
  const nD = pD / sum;
  const nA = pA / sum;
  const yH = actual === 'HOME_WIN' ? 1 : 0;
  const yD = actual === 'DRAW' ? 1 : 0;
  const yA = actual === 'AWAY_WIN' ? 1 : 0;
  return (nH - yH) ** 2 + (nD - yD) ** 2 + (nA - yA) ** 2;
}

function pickFrom1X2(pH: number, pD: number, pA: number): 'HOME_WIN' | 'DRAW' | 'AWAY_WIN' {
  if (pH >= pD && pH >= pA) return 'HOME_WIN';
  if (pA >= pH && pA >= pD) return 'AWAY_WIN';
  return 'DRAW';
}

function toNonNegInt(val: unknown): number | undefined {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.floor(n);
}

function extractRawListFromPayload(payload: any): {
  list: any[];
  exportedAt?: string;
  fileLabel?: string;
  sourceTotalInFile?: number;
  sourceTruncatedCount?: number;
  sourceDuplicatesRemovedCount?: number;
} | null {
  if (Array.isArray(payload)) {
    return { list: payload };
  }
  if (payload && typeof payload === 'object') {
    const exportedAt = typeof payload.exportedAt === 'string' ? payload.exportedAt : undefined;
    const fileLabel = typeof payload.importedFileName === 'string' ? payload.importedFileName : undefined;
    const sourceTotalInFile = toNonNegInt(payload.sourceTotalInFile);
    const sourceTruncatedCount = toNonNegInt(payload.sourceTruncatedCount);
    const sourceDuplicatesRemovedCount = toNonNegInt(payload.sourceDuplicatesRemovedCount);
    if (Array.isArray(payload.predictions)) {
      return { list: payload.predictions, exportedAt, fileLabel, sourceTotalInFile, sourceTruncatedCount, sourceDuplicatesRemovedCount };
    }
    if (Array.isArray(payload.fixtures)) {
      return { list: payload.fixtures, exportedAt, fileLabel, sourceTotalInFile, sourceTruncatedCount, sourceDuplicatesRemovedCount };
    }
    if (Array.isArray(payload.evaluated)) {
      return { list: payload.evaluated, exportedAt, fileLabel, sourceTotalInFile, sourceTruncatedCount, sourceDuplicatesRemovedCount };
    }
  }
  return null;
}

function extractNumberOrNull(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function normalizeProbValue(val: unknown): number | null {
  const n = extractNumberOrNull(val);
  if (n === null) return null;
  if (n > 1.001 && n <= 100) return n / 100;
  return Math.max(0, Math.min(1, n));
}

function resolveBinaryWinnerByBrier(oldBrier: number, latestBrier: number): BacktestComparisonWinner {
  const diff = oldBrier - latestBrier;
  if (diff > BRIER_TIE_EPS) return 'LATEST';
  if (diff < -BRIER_TIE_EPS) return 'OLD';
  return 'TIE';
}

function resolveH2HFromItem(item: any): HeadToHeadMeasurement | null {
  const cand = item?.measurements?.h2h || item?.prediction?.measurements?.h2h || item?.h2h;
  if (!cand || typeof cand !== 'object') return null;
  const hasAny =
    (Array.isArray(cand.recentH2H) && cand.recentH2H.length > 0) ||
    (Array.isArray(cand.homeRecentMatches) && cand.homeRecentMatches.length > 0) ||
    (Array.isArray(cand.awayRecentMatches) && cand.awayRecentMatches.length > 0);
  return hasAny ? (cand as HeadToHeadMeasurement) : null;
}

function extractProbForMarketFromPrediction(
  marketKey: string,
  prediction: ReturnType<typeof ApexEngine.predictMatch>['prediction'],
  markets: Array<{ key: string; probability: number }>
): number | null {
  const normKey = normalizeMarketKey(marketKey);
  if (!normKey) return null;
  const hit = markets.find((m) => normalizeMarketKey(m.key) === normKey);
  if (hit && Number.isFinite(hit.probability)) return hit.probability;
  switch (normKey) {
    case 'HOME_WIN':
      return prediction.homeWinProb;
    case 'DRAW':
      return prediction.drawProb;
    case 'AWAY_WIN':
      return prediction.awayWinProb;
    case 'DOUBLE_CHANCE_1X':
      return Math.min(0.99, prediction.homeWinProb + prediction.drawProb);
    case 'DOUBLE_CHANCE_X2':
      return Math.min(0.99, prediction.drawProb + prediction.awayWinProb);
    case 'DOUBLE_CHANCE_12':
      return Math.min(0.99, prediction.homeWinProb + prediction.awayWinProb);
    case 'OVER_15':
      return prediction.over15Prob;
    case 'UNDER_15':
      return 1 - prediction.over15Prob;
    case 'OVER_25':
      return prediction.over25Prob;
    case 'UNDER_25':
      return 1 - prediction.over25Prob;
    case 'OVER_35':
      return prediction.over35Prob;
    case 'UNDER_35':
      return 1 - prediction.over35Prob;
    case 'BTTS_YES':
      return prediction.bttsProb;
    case 'BTTS_NO':
      return 1 - prediction.bttsProb;
    default:
      return null;
  }
}

export function runBacktestComparison(
  payload: any,
  options?: BacktestComparisonOptions
): BacktestComparisonReport {
  const startedAt = Date.now();
  const useMelbetOdds = options?.useMelbetOdds !== false;
  const useCalibration = options?.useCalibration !== false;
  const maxMatches = Math.max(10, Math.min(500, Math.floor(options?.maxMatches ?? 250)));
  const sourceLabel = options?.sourceLabel || 'Uploaded Prediction Export';
  const engineProfile = resolveEngineProfile(normalizeEngineProfileId(options?.engineProfileId));

  const extracted = extractRawListFromPayload(payload);
  if (!extracted || extracted.list.length === 0) {
    return {
      success: false,
      error: 'Invalid JSON format or empty file: expected an array or object containing "predictions", "fixtures", or "evaluated".',
      ranAt: new Date().toISOString(),
      sourceLabel,
      options: {
        useMelbetOdds,
        useCalibration,
        maxMatches,
        engineProfileId: engineProfile.id,
        engineProfileLabel: engineProfile.label,
      },
      summary: {
        totalInFile: 0,
        comparedCount: 0,
        truncatedCount: 0,
        duplicatesRemovedCount: 0,
        settledCount: 0,
        pendingCount: 0,
        voidCount: 0,
        oldWonCount: 0,
        oldLostCount: 0,
        latestWonCount: 0,
        latestLostCount: 0,
        oldAccuracyPct: 0,
        latestAccuracyPct: 0,
        accuracyDeltaPct: 0,
        latestBetterCount: 0,
        oldBetterCount: 0,
        bothWonCount: 0,
        bothLostCount: 0,
        pickChangedCount: 0,
        samePickCount: 0,
        h2hBttsActiveCount: 0,
        overallWinner: 'TIE',
        verdictReason: 'No valid predictions were found in the uploaded file.',
        elapsedMs: Date.now() - startedAt,
      },
      markets: [],
      comparisons: [],
    };
  }

  const sqliteActive = isSqliteEnabled();
  const settings = options?.settingsOverride ?? getPersistedEngineSettings();
  const calibrationProfile = useCalibration
    ? (sqliteActive ? db.getCalibrationProfile() : null) || getActiveCalibrationProfile('STATS_ONLY')
    : null;
  let oddsAnchoredProfile = useCalibration
    ? (sqliteActive ? db.getOddsAnchoredCalibrationProfile() : null) || getActiveCalibrationProfile('ODDS_ANCHORED')
    : null;
  if (calibrationProfile) {
    setActiveCalibrationProfile(calibrationProfile);
  }
  if (oddsAnchoredProfile) {
    setActiveCalibrationProfile(oddsAnchoredProfile);
  }

  const volLookup = sqliteActive ? buildLeagueVolatilityLookup(db.getAllLeagueVolatilities()) : buildLeagueVolatilityLookup([]);
  const ruleLookup = sqliteActive ? buildLeagueRuleLookup(db.getAllLeagueRules()) : buildLeagueRuleLookup([]);

  // Load full historical universe once, sorted chronologically ascending for fast monotonic causal slicing
  const rawHistory = options?.historicalMatchesOverride ?? (sqliteActive ? db.getAllHistoricalMatches() : []);
  const sortedHistory = rawHistory
    .filter((m) => m && m.matchDate && Number.isFinite(m.fthg) && Number.isFinite(m.ftag))
    .map((m) => ({ match: m, normDate: normalizeDateStr(m.matchDate) }))
    .sort((a, b) => a.normDate.localeCompare(b.normDate));

  // Auto-fit ODDS_ANCHORED calibration profile on first run if SQLite has >= 60 settled Melbet predictions
  if (useCalibration && sqliteActive && !oddsAnchoredProfile && !options?.historicalMatchesOverride) {
    try {
      const fitted = recalibrateOddsAnchoredLiveProfile(rawHistory);
      if (fitted) {
        oddsAnchoredProfile = fitted;
        setActiveCalibrationProfile(fitted);
      }
    } catch {}
  }

  const activeCalibrationLabel =
    useMelbetOdds && oddsAnchoredProfile
      ? calibrationProfile
        ? `${oddsAnchoredProfile.version} + ${calibrationProfile.version}`
        : oddsAnchoredProfile.version
      : calibrationProfile?.version;

  // Pre-prepare SQLite statements for score & odds reconciliation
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
        SELECT status, score_json, market_odds_json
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

  // Lazy normalized fallback pool for reconciling scores across diacritics / ±1d boundaries
  let lazyPool: Array<{ date: string; home: string; away: string; homeScore: number; awayScore: number }> | null = null;
  const findNormalizedScore = (hName: string, aName: string, mDate: string) => {
    if (!hName || !aName) return null;
    if (lazyPool === null) {
      lazyPool = sortedHistory.map((h) => ({
        date: h.normDate,
        home: h.match.homeTeam,
        away: h.match.awayTeam,
        homeScore: h.match.fthg,
        awayScore: h.match.ftag,
      }));
    }
    const targetMs = mDate ? Date.parse(`${mDate}T12:00:00Z`) : NaN;
    let best: { homeScore: number; awayScore: number; score: number } | null = null;
    for (const cand of lazyPool) {
      if (Number.isFinite(targetMs) && cand.date) {
        const candMs = Date.parse(`${cand.date}T12:00:00Z`);
        if (Number.isFinite(candMs) && Math.abs(candMs - targetMs) > 86_400_000) continue;
      }
      const hs = teamMatchScore(hName, cand.home);
      if (hs < 80) continue;
      const as = teamMatchScore(aName, cand.away);
      if (as < 80) continue;
      const combined = hs + as;
      if (!best || combined > best.score) {
        best = { homeScore: cand.homeScore, awayScore: cand.awayScore, score: combined };
      }
    }
    return best ? { homeScore: best.homeScore, awayScore: best.awayScore } : null;
  };

  // Pre-filter non-simulation records & cap at maxMatches
  const candidateItems: Array<{ raw: any; normDate: string }> = [];
  for (const item of extracted.list) {
    if (!item || typeof item !== 'object') continue;
    const homeTeam = String(item.homeTeam || item.home_team || '').trim();
    const awayTeam = String(item.awayTeam || item.away_team || '').trim();
    if (!homeTeam || !awayTeam) continue;
    const league = String(item.league || 'ALL');
    const leagueName = String(item.leagueName || item.league_name || league);
    if (isSimulationLeague(league, leagueName, undefined, item.leagueUrl, item.stage, homeTeam, awayTeam)) {
      continue;
    }
    const normDate = normalizeDateStr(item.matchDate || item.match_date || getRelativeDateStr(0));
    candidateItems.push({ raw: item, normDate });
  }

  // Deduplicate mirror fixtures (e.g. mb_ vs fs_ rows representing the same match),
  // keeping the richer row (settled score > Melbet odds > mb_ prefix > newer timestamp).
  const candidateMeta = candidateItems.map((entry) => {
    const raw = entry.raw;
    const fixtureId = String(raw.fixtureId || raw.id || '').trim();
    const cleanId = cleanFixtureId(fixtureId);
    const homeTeam = String(raw.homeTeam || raw.home_team || '').trim();
    const awayTeam = String(raw.awayTeam || raw.away_team || '').trim();
    const league = cleanStr(String(raw.leagueName || raw.league_name || raw.league || ''));
    const hScoreRaw = raw.actualScore?.home ?? raw.homeScore ?? raw.home_score;
    const aScoreRaw = raw.actualScore?.away ?? raw.awayScore ?? raw.away_score;
    const hasScore =
      hScoreRaw !== null &&
      hScoreRaw !== undefined &&
      hScoreRaw !== '' &&
      aScoreRaw !== null &&
      aScoreRaw !== undefined &&
      aScoreRaw !== '' &&
      Number.isFinite(Number(hScoreRaw)) &&
      Number.isFinite(Number(aScoreRaw));
    const hasMelbetOdds =
      raw?.marketOdds?.provider === 'MELBET' ||
      raw?.full_fixture_json?.marketOdds?.provider === 'MELBET' ||
      raw?.fullFixture?.marketOdds?.provider === 'MELBET';
    const isMbPrefix = fixtureId.startsWith('mb_');
    const predictedAtRaw = raw.predictedAt || raw.predicted_at || raw.timestamp || '';
    const predictedAtMs =
      typeof predictedAtRaw === 'number'
        ? predictedAtRaw
        : predictedAtRaw
        ? Date.parse(String(predictedAtRaw)) || 0
        : 0;
    return {
      ...entry,
      cleanId,
      homeTeam,
      awayTeam,
      league,
      hasScore,
      hasMelbetOdds,
      isMbPrefix,
      predictedAtMs,
    };
  });

  const isRicherRow = (existing: (typeof candidateMeta)[number], next: (typeof candidateMeta)[number]): boolean => {
    if (next.hasScore !== existing.hasScore) return next.hasScore;
    if (next.hasMelbetOdds !== existing.hasMelbetOdds) return next.hasMelbetOdds;
    if (next.isMbPrefix !== existing.isMbPrefix) return next.isMbPrefix;
    return next.predictedAtMs > existing.predictedAtMs;
  };

  const dedupedItems: typeof candidateMeta = [];
  let duplicatesRemovedCount = 0;
  for (const cand of candidateMeta) {
    const dupIdx = dedupedItems.findIndex((ex) => {
      if (cand.cleanId && ex.cleanId && cand.cleanId === ex.cleanId) return true;
      if (ex.normDate !== cand.normDate) return false;
      if (cand.league && ex.league && cand.league !== ex.league) return false;
      return teamMatchScore(ex.homeTeam, cand.homeTeam) >= 82 && teamMatchScore(ex.awayTeam, cand.awayTeam) >= 82;
    });
    if (dupIdx === -1) {
      dedupedItems.push(cand);
    } else {
      duplicatesRemovedCount++;
      if (isRicherRow(dedupedItems[dupIdx], cand)) {
        dedupedItems[dupIdx] = cand;
      }
    }
  }

  duplicatesRemovedCount += extracted.sourceDuplicatesRemovedCount ?? 0;
  const totalInFile = Math.max(candidateItems.length, extracted.sourceTotalInFile ?? 0);
  // Prioritize most recent matches when truncating, then sort chronologically ascending for causal Elo reuse
  const sortedNewestFirst = dedupedItems.sort((a, b) => b.normDate.localeCompare(a.normDate));
  const selected = sortedNewestFirst.slice(0, maxMatches).sort((a, b) => a.normDate.localeCompare(b.normDate));
  const truncatedCount = Math.max(0, dedupedItems.length - selected.length) + (extracted.sourceTruncatedCount ?? 0);

  // Build monotonic causal prior history cursor + league index
  const priorMatches: HistoricalMatch[] = [];
  const leaguePriorIndex = new Map<string, HistoricalMatch[]>();
  let historyCursor = 0;
  let lastEloDate = '';
  let lastEloCount = -1;
  let causalEloMap: Map<string, number> | undefined;

  const volFn = (div?: string, leagueName?: string): number =>
    resolveLeagueVolatility(volLookup, div, leagueName).volatilityCoefficient;

  // Accumulators for market comparisons
  let oldWonCount = 0;
  let oldLostCount = 0;
  let latestWonCount = 0;
  let latestLostCount = 0;
  let latestBetterCount = 0;
  let oldBetterCount = 0;
  let bothWonCount = 0;
  let bothLostCount = 0;
  let pickChangedCount = 0;
  let samePickCount = 0;
  let pendingCount = 0;
  let voidCount = 0;
  let h2hBttsActiveCount = 0;

  const primaryAcc = { n: 0, oldHits: 0, newHits: 0, oldBrier: 0, newBrier: 0, oldLL: 0, newLL: 0 };
  const oneX2Acc = { n: 0, oldHits: 0, newHits: 0, oldBrier: 0, newBrier: 0, oldLL: 0, newLL: 0 };
  const bttsAcc = { n: 0, oldHits: 0, newHits: 0, oldBrier: 0, newBrier: 0, oldLL: 0, newLL: 0 };
  const o15Acc = { n: 0, oldHits: 0, newHits: 0, oldBrier: 0, newBrier: 0, oldLL: 0, newLL: 0 };
  const o25Acc = { n: 0, oldHits: 0, newHits: 0, oldBrier: 0, newBrier: 0, oldLL: 0, newLL: 0 };
  const o35Acc = { n: 0, oldHits: 0, newHits: 0, oldBrier: 0, newBrier: 0, oldLL: 0, newLL: 0 };

  const comparisons: BacktestMatchComparisonItem[] = [];

  for (const { raw: item, normDate: matchDate } of selected) {
    // Advance causal history cursor strictly before matchDate
    while (historyCursor < sortedHistory.length && sortedHistory[historyCursor].normDate < matchDate) {
      const m = sortedHistory[historyCursor].match;
      priorMatches.push(m);
      const dKey = (m.div || '').trim().toLowerCase();
      const lKey = (m.leagueName || m.div || '').trim().toLowerCase();
      if (dKey) {
        const arr = leaguePriorIndex.get(dKey) || [];
        arr.push(m);
        leaguePriorIndex.set(dKey, arr);
      }
      if (lKey && lKey !== dKey) {
        const arr = leaguePriorIndex.get(lKey) || [];
        arr.push(m);
        leaguePriorIndex.set(lKey, arr);
      }
      historyCursor++;
    }

    if (priorMatches.length > 0 && (matchDate !== lastEloDate || priorMatches.length - lastEloCount >= 60)) {
      const refMs = Date.parse(`${matchDate}T12:00:00Z`);
      causalEloMap = ApexEngine.computeAugmentedEloRatings(
        priorMatches,
        volFn,
        Number.isFinite(refMs) ? refMs : undefined
      );
      lastEloDate = matchDate;
      lastEloCount = priorMatches.length;
    }

    const fixtureId = String(item.fixtureId || item.id || '').trim();
    const cleanId = cleanFixtureId(fixtureId);
    const homeTeam = String(item.homeTeam || item.home_team || '').trim();
    const awayTeam = String(item.awayTeam || item.away_team || '').trim();
    const kickOffTime = String(item.kickOffTime || item.kick_off_time || 'TBD').trim();
    const league = String(item.league || 'ALL');
    const leagueName = String(item.leagueName || item.league_name || league);

    // Extract OLD exported prediction probabilities
    const oldHomeWinProb = normalizeProbValue(item.homeWinProb ?? item.home_win_prob ?? item.prediction?.homeWinProb) ?? 0;
    const oldDrawProb = normalizeProbValue(item.drawProb ?? item.draw_prob ?? item.prediction?.drawProb) ?? 0;
    const oldAwayWinProb = normalizeProbValue(item.awayWinProb ?? item.away_win_prob ?? item.prediction?.awayWinProb) ?? 0;
    const oldBttsProb = normalizeProbValue(item.bttsProb ?? item.btts_prob ?? item.prediction?.bttsProb);
    const oldOver15Prob = normalizeProbValue(item.over15Prob ?? item.over15_prob ?? item.prediction?.over15Prob);
    const oldOver25Prob = normalizeProbValue(item.over25Prob ?? item.over25_prob ?? item.prediction?.over25Prob);
    const oldOver35Prob = normalizeProbValue(item.over35Prob ?? item.over35_prob ?? item.prediction?.over35Prob);
    const oldHomeXG = extractNumberOrNull(item.homeXG ?? item.home_xg ?? item.prediction?.homeXG);
    const oldAwayXG = extractNumberOrNull(item.awayXG ?? item.away_xg ?? item.prediction?.awayXG);

    const rawOldKey = normalizeMarketKey(item.tipKey || item.tip_key || item.predictedTip || '');
    const oldTipKey = rawOldKey || pickFrom1X2(oldHomeWinProb, oldDrawProb, oldAwayWinProb);
    const oldTipName =
      String(item.tipName || item.tip_name || '').trim() ||
      (oldTipKey === 'HOME_WIN'
        ? `${homeTeam} Win`
        : oldTipKey === 'AWAY_WIN'
        ? `${awayTeam} Win`
        : oldTipKey === 'DRAW'
        ? 'Draw'
        : oldTipKey);
    let oldTipProb = normalizeProbValue(item.tipProb ?? item.tip_prob) ?? 0;
    if (oldTipProb <= 0) {
      oldTipProb =
        oldTipKey === 'HOME_WIN'
          ? oldHomeWinProb
          : oldTipKey === 'AWAY_WIN'
          ? oldAwayWinProb
          : oldTipKey === 'DRAW'
          ? oldDrawProb
          : oldTipKey === 'BTTS_YES' && oldBttsProb !== null
          ? oldBttsProb
          : oldTipKey === 'BTTS_NO' && oldBttsProb !== null
          ? 1 - oldBttsProb
          : oldTipKey === 'OVER_25' && oldOver25Prob !== null
          ? oldOver25Prob
          : oldTipKey === 'UNDER_25' && oldOver25Prob !== null
          ? 1 - oldOver25Prob
          : 0.5;
    }

    // Reconcile actual score & optional Melbet odds
    let actualHomeScore: number | null = extractNumberOrNull(item.homeScore ?? item.home_score ?? item.score?.home);
    let actualAwayScore: number | null = extractNumberOrNull(item.awayScore ?? item.away_score ?? item.score?.away);
    let matchStatus = actualHomeScore !== null && actualAwayScore !== null ? 'FINISHED' : String(item.status || 'SCHEDULED').toUpperCase();

    let resolvedMarketOdds: ScrapedMarketOdds | null =
      item.marketOdds?.provider === 'MELBET'
        ? (item.marketOdds as ScrapedMarketOdds)
        : item.prediction?.marketOdds?.provider === 'MELBET'
        ? (item.prediction.marketOdds as ScrapedMarketOdds)
        : null;

    if (predStmt) {
      const pRow = predStmt.get(fixtureId, cleanId, homeTeam, awayTeam, matchDate) as any;
      if (pRow) {
        if ((actualHomeScore === null || actualAwayScore === null) && pRow.home_score !== null && pRow.away_score !== null) {
          actualHomeScore = Number(pRow.home_score);
          actualAwayScore = Number(pRow.away_score);
          matchStatus = String(pRow.status || 'FINISHED').toUpperCase();
        }
        if (!resolvedMarketOdds && pRow.full_fixture_json) {
          try {
            const parsed = JSON.parse(pRow.full_fixture_json) as Fixture;
            if (parsed.marketOdds?.provider === 'MELBET') resolvedMarketOdds = parsed.marketOdds;
            else if (parsed.prediction?.marketOdds?.provider === 'MELBET') resolvedMarketOdds = parsed.prediction.marketOdds;
          } catch {}
        }
      }
    }
    if (scrapedStmt && (actualHomeScore === null || actualAwayScore === null)) {
      const sRow = scrapedStmt.get(fixtureId, cleanId, homeTeam, awayTeam, matchDate) as any;
      if (sRow && sRow.home_score !== null && sRow.away_score !== null) {
        actualHomeScore = Number(sRow.home_score);
        actualAwayScore = Number(sRow.away_score);
        matchStatus = String(sRow.status || 'FINISHED').toUpperCase();
      }
    }
    if (histStmt && (actualHomeScore === null || actualAwayScore === null)) {
      const hRow = histStmt.get(fixtureId, cleanId, `fs_hist_${cleanId}`, homeTeam, awayTeam, matchDate) as any;
      if (hRow && hRow.home_score !== null && hRow.away_score !== null) {
        actualHomeScore = Number(hRow.home_score);
        actualAwayScore = Number(hRow.away_score);
        matchStatus = 'FINISHED';
      }
    }
    if (upcomingStmt && (actualHomeScore === null || actualAwayScore === null || !resolvedMarketOdds)) {
      const uRow = upcomingStmt.get(fixtureId, cleanId, `fs_${cleanId}`, `mb_${cleanId}`, homeTeam, awayTeam, matchDate) as any;
      if (uRow) {
        if ((actualHomeScore === null || actualAwayScore === null) && uRow.score_json) {
          try {
            const sc = JSON.parse(uRow.score_json);
            if (sc?.home !== undefined && sc?.away !== undefined) {
              actualHomeScore = Number(sc.home);
              actualAwayScore = Number(sc.away);
              matchStatus = String(uRow.status || 'FINISHED').toUpperCase();
            }
          } catch {}
        }
        if (!resolvedMarketOdds && uRow.market_odds_json) {
          try {
            const mo = JSON.parse(uRow.market_odds_json) as ScrapedMarketOdds;
            if (mo?.provider === 'MELBET') resolvedMarketOdds = mo;
          } catch {}
        }
      }
    }
    if (!resolvedMarketOdds && oddsCacheStmt) {
      try {
        const cRow = oddsCacheStmt.get(cleanId, fixtureId, `fs_${cleanId}`, `hist_${cleanId}`, `fs_hist_${cleanId}`) as any;
        if (cRow?.odds_json) {
          const parsed = JSON.parse(cRow.odds_json) as ScrapedMarketOdds;
          if (parsed?.provider === 'MELBET') resolvedMarketOdds = parsed;
        }
      } catch {}
    }
    if ((actualHomeScore === null || actualAwayScore === null) && homeTeam && awayTeam) {
      const normHit = findNormalizedScore(homeTeam, awayTeam, matchDate);
      if (normHit) {
        actualHomeScore = normHit.homeScore;
        actualAwayScore = normHit.awayScore;
        matchStatus = 'FINISHED';
      }
    }

    // Look up cached H2H from file or DB (strictly filtered causally inside predictMatch via beforeDate)
    let h2hInput: HeadToHeadMeasurement | null = resolveH2HFromItem(item);
    if (!h2hInput && sqliteActive) {
      try {
        h2hInput = db.getPredictionMeasurement(fixtureId, homeTeam, awayTeam, {
          div: league,
          leagueName,
        });
      } catch {
        h2hInput = null;
      }
    }

    const leagueHist =
      leaguePriorIndex.get(league.trim().toLowerCase()) ||
      leaguePriorIndex.get(leagueName.trim().toLowerCase()) ||
      priorMatches;
    const resolvedVol = resolveLeagueVolatility(volLookup, league, leagueName);
    const activeRule = resolveLeagueRule(ruleLookup, league, leagueName);
    const oddsForEngine = useMelbetOdds ? resolvedMarketOdds : null;

    // Re-run LATEST prediction engine causally (< matchDate)
    const { prediction: latestPred } = ApexEngine.predictMatch(
      homeTeam,
      awayTeam,
      leagueHist,
      settings,
      h2hInput,
      priorMatches,
      undefined,
      null,
      causalEloMap,
      oddsForEngine,
      {
        leagueId: resolvedVol.record?.league_id || league || 'DEFAULT',
        leagueName: resolvedVol.record?.league_name || leagueName || league,
        volatilityCoefficient: resolvedVol.volatilityCoefficient,
        temperatureAlpha: resolvedVol.temperatureAlpha,
        dixonColesRho: resolvedVol.dixonColesRho,
        isFallback: resolvedVol.isFallback,
        leagueRule: activeRule,
      },
      null,
      {
        calibrationProfile: useCalibration ? (calibrationProfile ?? undefined) : null,
        beforeDate: matchDate,
        excludeFixtureId: fixtureId || undefined,
        leagueRule: activeRule,
        engineProfile,
      }
    );

    const { markets: latestMarkets, mostLikelyOutcome } = ApexEngine.calculateMarkets(
      latestPred,
      settings,
      homeTeam,
      awayTeam,
      oddsForEngine,
      {
        leagueRule: activeRule,
        engineProfile,
        calibrationProfile: useCalibration ? (calibrationProfile ?? undefined) : null,
      }
    );

    const latestTipKey =
      normalizeMarketKey(mostLikelyOutcome?.marketKey || '') ||
      pickFrom1X2(latestPred.homeWinProb, latestPred.drawProb, latestPred.awayWinProb);
    const latestTipName =
      mostLikelyOutcome?.selection ||
      (latestTipKey === 'HOME_WIN'
        ? `${homeTeam} Win`
        : latestTipKey === 'AWAY_WIN'
        ? `${awayTeam} Win`
        : latestTipKey === 'DRAW'
        ? 'Draw'
        : latestTipKey);
    const latestTipProb =
      mostLikelyOutcome?.probability ??
      extractProbForMarketFromPrediction(latestTipKey, latestPred, latestMarkets) ??
      Math.max(latestPred.homeWinProb, latestPred.drawProb, latestPred.awayWinProb);

    const latestProbForOldPick = extractProbForMarketFromPrediction(oldTipKey, latestPred, latestMarkets);
    const probDeltaForOldPick =
      latestProbForOldPick !== null ? Number((latestProbForOldPick - oldTipProb).toFixed(4)) : null;

    const pickChanged = normalizeMarketKey(oldTipKey) !== normalizeMarketKey(latestTipKey);
    if (pickChanged) pickChangedCount++;
    else samePickCount++;

    const h2hOut = latestPred.measurements?.h2h;
    if ((h2hOut?.h2hBttsTotal ?? 0) > 0) h2hBttsActiveCount++;

    // Evaluate both predictions against actual score
    let actualOutcome: 'HOME_WIN' | 'DRAW' | 'AWAY_WIN' | null = null;
    let oldOutcome: 'WON' | 'LOST' | 'VOID' | 'PENDING' = 'PENDING';
    let latestOutcome: 'WON' | 'LOST' | 'VOID' | 'PENDING' = 'PENDING';
    let verdict: BacktestMatchVerdict = 'PENDING';

    if (actualHomeScore !== null && actualAwayScore !== null) {
      actualOutcome =
        actualHomeScore > actualAwayScore
          ? 'HOME_WIN'
          : actualAwayScore > actualHomeScore
          ? 'AWAY_WIN'
          : 'DRAW';

      oldOutcome = evaluateMarketOutcome(oldTipKey, actualHomeScore, actualAwayScore);
      latestOutcome = evaluateMarketOutcome(latestTipKey, actualHomeScore, actualAwayScore);

      if (oldOutcome === 'VOID' || latestOutcome === 'VOID') {
        voidCount++;
        verdict = 'VOID';
      } else {
        const oldWin = oldOutcome === 'WON';
        const latestWin = latestOutcome === 'WON';
        if (oldWin) oldWonCount++;
        else oldLostCount++;
        if (latestWin) latestWonCount++;
        else latestLostCount++;

        if (latestWin && !oldWin) {
          verdict = 'LATEST_BETTER';
          latestBetterCount++;
        } else if (oldWin && !latestWin) {
          verdict = 'OLD_BETTER';
          oldBetterCount++;
        } else if (oldWin && latestWin) {
          verdict = 'BOTH_WON';
          bothWonCount++;
        } else {
          verdict = 'BOTH_LOST';
          bothLostCount++;
        }

        // Accumulate Primary Pick metrics (comparing each engine's chosen pick vs actual)
        primaryAcc.n++;
        primaryAcc.oldHits += oldWin ? 1 : 0;
        primaryAcc.newHits += latestWin ? 1 : 0;
        primaryAcc.oldBrier += binaryBrier(oldTipProb, oldWin ? 1 : 0);
        primaryAcc.newBrier += binaryBrier(latestTipProb, latestWin ? 1 : 0);
        primaryAcc.oldLL += binaryLogLoss(oldTipProb, oldWin ? 1 : 0);
        primaryAcc.newLL += binaryLogLoss(latestTipProb, latestWin ? 1 : 0);

        // Accumulate 1X2 metrics
        const hasOld1X2 = oldHomeWinProb + oldDrawProb + oldAwayWinProb > 0.2;
        if (hasOld1X2) {
          const old1X2Pick = pickFrom1X2(oldHomeWinProb, oldDrawProb, oldAwayWinProb);
          const new1X2Pick = pickFrom1X2(latestPred.homeWinProb, latestPred.drawProb, latestPred.awayWinProb);
          oneX2Acc.n++;
          oneX2Acc.oldHits += old1X2Pick === actualOutcome ? 1 : 0;
          oneX2Acc.newHits += new1X2Pick === actualOutcome ? 1 : 0;
          oneX2Acc.oldBrier += multiClassBrier(oldHomeWinProb, oldDrawProb, oldAwayWinProb, actualOutcome);
          oneX2Acc.newBrier += multiClassBrier(
            latestPred.homeWinProb,
            latestPred.drawProb,
            latestPred.awayWinProb,
            actualOutcome
          );
          oneX2Acc.oldLL += multiClassLogLoss(oldHomeWinProb, oldDrawProb, oldAwayWinProb, actualOutcome);
          oneX2Acc.newLL += multiClassLogLoss(
            latestPred.homeWinProb,
            latestPred.drawProb,
            latestPred.awayWinProb,
            actualOutcome
          );
        }

        const totalGoals = actualHomeScore + actualAwayScore;
        const actualBtts: 0 | 1 = actualHomeScore > 0 && actualAwayScore > 0 ? 1 : 0;
        if (oldBttsProb !== null) {
          bttsAcc.n++;
          bttsAcc.oldHits += (oldBttsProb >= 0.5 ? 1 : 0) === actualBtts ? 1 : 0;
          bttsAcc.newHits += (latestPred.bttsProb >= 0.5 ? 1 : 0) === actualBtts ? 1 : 0;
          bttsAcc.oldBrier += binaryBrier(oldBttsProb, actualBtts);
          bttsAcc.newBrier += binaryBrier(latestPred.bttsProb, actualBtts);
          bttsAcc.oldLL += binaryLogLoss(oldBttsProb, actualBtts);
          bttsAcc.newLL += binaryLogLoss(latestPred.bttsProb, actualBtts);
        }
        const actualO15: 0 | 1 = totalGoals >= 2 ? 1 : 0;
        if (oldOver15Prob !== null) {
          o15Acc.n++;
          o15Acc.oldHits += (oldOver15Prob >= 0.5 ? 1 : 0) === actualO15 ? 1 : 0;
          o15Acc.newHits += (latestPred.over15Prob >= 0.5 ? 1 : 0) === actualO15 ? 1 : 0;
          o15Acc.oldBrier += binaryBrier(oldOver15Prob, actualO15);
          o15Acc.newBrier += binaryBrier(latestPred.over15Prob, actualO15);
          o15Acc.oldLL += binaryLogLoss(oldOver15Prob, actualO15);
          o15Acc.newLL += binaryLogLoss(latestPred.over15Prob, actualO15);
        }
        const actualO25: 0 | 1 = totalGoals >= 3 ? 1 : 0;
        if (oldOver25Prob !== null) {
          o25Acc.n++;
          o25Acc.oldHits += (oldOver25Prob >= 0.5 ? 1 : 0) === actualO25 ? 1 : 0;
          o25Acc.newHits += (latestPred.over25Prob >= 0.5 ? 1 : 0) === actualO25 ? 1 : 0;
          o25Acc.oldBrier += binaryBrier(oldOver25Prob, actualO25);
          o25Acc.newBrier += binaryBrier(latestPred.over25Prob, actualO25);
          o25Acc.oldLL += binaryLogLoss(oldOver25Prob, actualO25);
          o25Acc.newLL += binaryLogLoss(latestPred.over25Prob, actualO25);
        }
        const actualO35: 0 | 1 = totalGoals >= 4 ? 1 : 0;
        if (oldOver35Prob !== null) {
          o35Acc.n++;
          o35Acc.oldHits += (oldOver35Prob >= 0.5 ? 1 : 0) === actualO35 ? 1 : 0;
          o35Acc.newHits += (latestPred.over35Prob >= 0.5 ? 1 : 0) === actualO35 ? 1 : 0;
          o35Acc.oldBrier += binaryBrier(oldOver35Prob, actualO35);
          o35Acc.newBrier += binaryBrier(latestPred.over35Prob, actualO35);
          o35Acc.oldLL += binaryLogLoss(oldOver35Prob, actualO35);
          o35Acc.newLL += binaryLogLoss(latestPred.over35Prob, actualO35);
        }
      }
    } else {
      pendingCount++;
    }

    comparisons.push({
      fixtureId: fixtureId || `cmp_${comparisons.length}`,
      league,
      leagueName,
      matchDate,
      kickOffTime,
      homeTeam,
      awayTeam,
      status: matchStatus,
      actualHomeScore,
      actualAwayScore,
      actualOutcome,
      oldTipKey,
      oldTipName,
      oldTipProb: Number(oldTipProb.toFixed(3)),
      oldOutcome,
      latestTipKey,
      latestTipName,
      latestTipProb: Number(latestTipProb.toFixed(3)),
      latestOutcome,
      latestProbForOldPick: latestProbForOldPick !== null ? Number(latestProbForOldPick.toFixed(3)) : null,
      probDeltaForOldPick,
      pickChanged,
      oldHomeWinProb: Number(oldHomeWinProb.toFixed(3)),
      oldDrawProb: Number(oldDrawProb.toFixed(3)),
      oldAwayWinProb: Number(oldAwayWinProb.toFixed(3)),
      latestHomeWinProb: Number(latestPred.homeWinProb.toFixed(3)),
      latestDrawProb: Number(latestPred.drawProb.toFixed(3)),
      latestAwayWinProb: Number(latestPred.awayWinProb.toFixed(3)),
      oldBttsProb: oldBttsProb !== null ? Number(oldBttsProb.toFixed(3)) : null,
      latestBttsProb: Number(latestPred.bttsProb.toFixed(3)),
      bttsDelta: oldBttsProb !== null ? Number((latestPred.bttsProb - oldBttsProb).toFixed(4)) : null,
      oldOver15Prob: oldOver15Prob !== null ? Number(oldOver15Prob.toFixed(3)) : null,
      latestOver15Prob: Number(latestPred.over15Prob.toFixed(3)),
      oldOver25Prob: oldOver25Prob !== null ? Number(oldOver25Prob.toFixed(3)) : null,
      latestOver25Prob: Number(latestPred.over25Prob.toFixed(3)),
      oldOver35Prob: oldOver35Prob !== null ? Number(oldOver35Prob.toFixed(3)) : null,
      latestOver35Prob: Number(latestPred.over35Prob.toFixed(3)),
      oldHomeXG: oldHomeXG !== null ? Number(oldHomeXG.toFixed(2)) : null,
      oldAwayXG: oldAwayXG !== null ? Number(oldAwayXG.toFixed(2)) : null,
      latestHomeXG: Number(latestPred.homeXG.toFixed(2)),
      latestAwayXG: Number(latestPred.awayXG.toFixed(2)),
      h2hBttsCount: h2hOut?.h2hBttsCount,
      h2hBttsTotal: h2hOut?.h2hBttsTotal,
      h2hBttsRate: h2hOut?.h2hBttsRate,
      h2hBttsAdjustment: h2hOut?.h2hBttsAdjustment,
      usedMelbetOdds: Boolean(oddsForEngine),
      usedHistoricalCount: priorMatches.length,
      verdict,
    });
  }

  // Return newest matches first in the UI table
  comparisons.sort((a, b) => b.matchDate.localeCompare(a.matchDate));

  const buildMarketRow = (
    key: BacktestMarketComparisonSummary['key'],
    label: string,
    acc: typeof primaryAcc,
    preferAccuracyFirst = false
  ): BacktestMarketComparisonSummary => {
    const oldAcc = acc.n > 0 ? Number(((acc.oldHits / acc.n) * 100).toFixed(1)) : 0;
    const newAcc = acc.n > 0 ? Number(((acc.newHits / acc.n) * 100).toFixed(1)) : 0;
    const oldBrier = acc.n > 0 ? Number((acc.oldBrier / acc.n).toFixed(4)) : 0;
    const newBrier = acc.n > 0 ? Number((acc.newBrier / acc.n).toFixed(4)) : 0;
    const oldLL = acc.n > 0 ? Number((acc.oldLL / acc.n).toFixed(4)) : 0;
    const newLL = acc.n > 0 ? Number((acc.newLL / acc.n).toFixed(4)) : 0;

    let winner: BacktestComparisonWinner = 'TIE';
    if (acc.n > 0) {
      if (preferAccuracyFirst && Math.abs(newAcc - oldAcc) >= 0.1) {
        winner = newAcc > oldAcc ? 'LATEST' : 'OLD';
      } else {
        winner = resolveBinaryWinnerByBrier(oldBrier, newBrier);
      }
    }

    return {
      key,
      label,
      settledCount: acc.n,
      oldAccuracyPct: oldAcc,
      latestAccuracyPct: newAcc,
      accuracyDeltaPct: Number((newAcc - oldAcc).toFixed(1)),
      oldBrier,
      latestBrier: newBrier,
      brierDelta: Number((newBrier - oldBrier).toFixed(4)),
      oldLogLoss: oldLL,
      latestLogLoss: newLL,
      logLossDelta: Number((newLL - oldLL).toFixed(4)),
      winner,
    };
  };

  const markets: BacktestMarketComparisonSummary[] = [
    buildMarketRow('PRIMARY_PICK', 'Primary Pick', primaryAcc, true),
    buildMarketRow('1X2', '1X2 Result', oneX2Acc),
    buildMarketRow('BTTS', 'Both Teams Score', bttsAcc),
    buildMarketRow('OVER_25', 'Over / Under 2.5', o25Acc),
    buildMarketRow('OVER_15', 'Over / Under 1.5', o15Acc),
    buildMarketRow('OVER_35', 'Over / Under 3.5', o35Acc),
  ].filter((m) => m.settledCount > 0 || m.key === 'PRIMARY_PICK' || m.key === '1X2' || m.key === 'BTTS');

  const settledCount = oldWonCount + oldLostCount;
  const oldAccuracyPct = settledCount > 0 ? Number(((oldWonCount / settledCount) * 100).toFixed(1)) : 0;
  const latestAccuracyPct = settledCount > 0 ? Number(((latestWonCount / settledCount) * 100).toFixed(1)) : 0;
  const accuracyDeltaPct = Number((latestAccuracyPct - oldAccuracyPct).toFixed(1));

  // Determine overall winner transparently across settled matches
  let overallWinner: BacktestComparisonWinner = 'TIE';
  let verdictReason = 'No settled matches available yet to judge which version performed better.';
  if (settledCount > 0) {
    const coreMarkets = markets.filter(
      (m) => m.settledCount > 0 && ['PRIMARY_PICK', '1X2', 'BTTS', 'OVER_25'].includes(m.key)
    );
    const latestWins = coreMarkets.filter((m) => m.winner === 'LATEST').length;
    const oldWins = coreMarkets.filter((m) => m.winner === 'OLD').length;
    const oneX2Row = markets.find((m) => m.key === '1X2');
    const bttsRow = markets.find((m) => m.key === 'BTTS');

    if (latestWins > oldWins || (latestWins === oldWins && accuracyDeltaPct > 0.1)) {
      overallWinner = 'LATEST';
      verdictReason = `Latest engine beat the old export on ${latestWins}/${coreMarkets.length} core markets (${accuracyDeltaPct >= 0 ? '+' : ''}${accuracyDeltaPct}% primary pick accuracy, ${latestBetterCount} newly won vs ${oldBetterCount} regressed${bttsRow && bttsRow.settledCount > 0 ? `, BTTS Brier ${bttsRow.brierDelta <= 0 ? '' : '+'}${bttsRow.brierDelta.toFixed(4)}` : ''}).`;
    } else if (oldWins > latestWins || (latestWins === oldWins && accuracyDeltaPct < -0.1)) {
      overallWinner = 'OLD';
      verdictReason = `Old export outperformed the latest re-run on ${oldWins}/${coreMarkets.length} core markets (${accuracyDeltaPct}% primary pick accuracy, ${oldBetterCount} old-only wins vs ${latestBetterCount} latest-only wins${oneX2Row && oneX2Row.settledCount > 0 ? `, 1X2 Brier ${oneX2Row.brierDelta <= 0 ? '' : '+'}${oneX2Row.brierDelta.toFixed(4)}` : ''}).`;
    } else {
      overallWinner = 'TIE';
      verdictReason = `Both versions performed evenly across ${settledCount} settled matches (${latestAccuracyPct}% vs ${oldAccuracyPct}% primary pick accuracy, ${latestBetterCount} latest-only wins vs ${oldBetterCount} old-only wins).`;
    }
  }

  if (duplicatesRemovedCount > 0) {
    verdictReason = `${verdictReason} (${duplicatesRemovedCount} duplicate row${duplicatesRemovedCount === 1 ? '' : 's'} removed)`;
  }

  return {
    success: true,
    ranAt: new Date().toISOString(),
    sourceLabel: extracted.fileLabel || sourceLabel,
    sourceExportedAt: extracted.exportedAt,
    options: {
      useMelbetOdds,
      useCalibration,
      maxMatches,
      engineProfileId: engineProfile.id,
      engineProfileLabel: engineProfile.label,
    },
    summary: {
      totalInFile,
      comparedCount: comparisons.length,
      truncatedCount,
      duplicatesRemovedCount,
      settledCount,
      pendingCount,
      voidCount,
      oldWonCount,
      oldLostCount,
      latestWonCount,
      latestLostCount,
      oldAccuracyPct,
      latestAccuracyPct,
      accuracyDeltaPct,
      latestBetterCount,
      oldBetterCount,
      bothWonCount,
      bothLostCount,
      pickChangedCount,
      samePickCount,
      h2hBttsActiveCount,
      overallWinner,
      verdictReason,
      calibrationVersion: activeCalibrationLabel,
      engineProfileId: engineProfile.id,
      engineProfileLabel: engineProfile.label,
      elapsedMs: Date.now() - startedAt,
    },
    markets,
    comparisons,
  };
}
