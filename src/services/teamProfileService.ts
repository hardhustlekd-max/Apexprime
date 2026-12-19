import { sqliteDb, isSqliteEnabled } from '../core/sqliteClient.js';
import { db } from '../core/db.js';
import {
  CompetitionContext,
  resolveTeamCohort,
  teamMatchScore,
} from '../core/feedParser.js';
import { resolveDisplayCompetitionName } from '../core/leagueMapper.js';
import { isSimulationLeague } from '../core/simulationLeagues.js';
import { ApexEngine } from '../core/poisson.js';
import { computeTeamEloTrend } from '../core/eloTrend.js';
import { computeTeamFormTrend } from '../core/formTrend.js';
import { normalizeDateStr } from '../core/dateUtils.js';
import {
  Fixture,
  LeagueStandingEntry,
  LeagueStandingTable,
  MarketOption,
  PoissonPrediction,
  TeamFormMatch,
  TeamProfileCompetitionBreakdown,
  TeamProfileDTO,
  TeamProfileMatchRecord,
  TeamProfileModelRecord,
  TeamProfileSplitsStats,
  TeamProfileStandingAppearance,
  ValueEdgeTier,
} from '../core/types.js';

export interface GetTeamProfileParams {
  name: string;
  leagueCode?: string;
  leagueName?: string;
  fixtureId?: string;
  badge?: string;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function extractQueryTokens(name: string): string[] {
  const stop = new Set([
    'fc', 'cf', 'sc', 'ac', 'fk', 'sk', 'sv', 'vfb', 'fsv', 'rb', 'bsc', 'tsg', 'vfl',
    'as', 'ss', 'us', 'cd', 'ud', 'sd', 'rc', 'ca', 'cp', 'afc', 'cs', 'de', 'da', 'do',
    'del', 'la', 'le', 'al', 'el', 'of', 'the', 'club', 'city', 'united', 'town', 'real',
    'inter', 'sporting', 'atletico', 'athletic', 'dynamo', 'dinamo',
  ]);
  const words = name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3 && !stop.has(w));
  if (words.length > 0) return Array.from(new Set(words)).slice(0, 3);
  const rawWords = name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2);
  return Array.from(new Set(rawWords)).slice(0, 3);
}

function buildTokenLikeClause(
  colA: string,
  colB: string,
  tokens: string[]
): { clause: string; params: string[] } {
  const parts: string[] = [];
  const params: string[] = [];
  for (const t of tokens) {
    const pat = `%${t}%`;
    parts.push(`LOWER(${colA}) LIKE ?`, `LOWER(${colB}) LIKE ?`);
    params.push(pat, pat);
  }
  if (parts.length === 0) {
    return { clause: '1=0', params: [] };
  }
  return { clause: parts.join(' OR '), params };
}

function parseStatNumber(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const cleaned = val.replace('%', '').trim();
    const num = Number(cleaned);
    if (Number.isFinite(num)) return num;
  }
  return undefined;
}

function extractScrapedStats(
  statsJson: string | null | undefined,
  isHome: boolean
): {
  shotsFor?: number;
  shotsAgainst?: number;
  shotsOnTargetFor?: number;
  shotsOnTargetAgainst?: number;
  cornersFor?: number;
  cornersAgainst?: number;
  possessionPct?: number;
} {
  const parsed = safeJsonParse<any[]>(statsJson, []);
  if (!Array.isArray(parsed) || parsed.length === 0) return {};

  const out: {
    shotsFor?: number;
    shotsAgainst?: number;
    shotsOnTargetFor?: number;
    shotsOnTargetAgainst?: number;
    cornersFor?: number;
    cornersAgainst?: number;
    possessionPct?: number;
  } = {};

  for (const groupOrItem of parsed) {
    const items: any[] = Array.isArray(groupOrItem?.statistics)
      ? groupOrItem.statistics
      : [groupOrItem];

    for (const item of items) {
      const label = String(item?.type || item?.name || item?.label || '').toLowerCase();
      if (!label) continue;
      const homeRaw = item?.home ?? item?.homeValue ?? item?.valueHome;
      const awayRaw = item?.away ?? item?.awayValue ?? item?.valueAway;
      const hVal = parseStatNumber(homeRaw);
      const aVal = parseStatNumber(awayRaw);
      if (hVal === undefined || aVal === undefined) continue;

      const mine = isHome ? hVal : aVal;
      const opp = isHome ? aVal : hVal;

      if (label.includes('total shots') || label === 'shots' || label === 'goal attempts') {
        if (out.shotsFor === undefined) {
          out.shotsFor = mine;
          out.shotsAgainst = opp;
        }
      } else if (label.includes('shots on target') || label.includes('shots on goal')) {
        if (out.shotsOnTargetFor === undefined) {
          out.shotsOnTargetFor = mine;
          out.shotsOnTargetAgainst = opp;
        }
      } else if (label.includes('corner')) {
        if (out.cornersFor === undefined) {
          out.cornersFor = mine;
          out.cornersAgainst = opp;
        }
      } else if (label.includes('possession')) {
        if (out.possessionPct === undefined) {
          out.possessionPct = mine;
        }
      }
    }
  }
  return out;
}

function computeSplitsFromMatches(matches: TeamProfileMatchRecord[]): TeamProfileSplitsStats {
  const n = matches.length;
  if (n === 0) {
    return {
      matchesPlayed: 0,
      wins: 0,
      draws: 0,
      losses: 0,
      winRatePct: 0,
      drawRatePct: 0,
      lossRatePct: 0,
      points: 0,
      ppg: 0,
      goalsFor: 0,
      goalsAgainst: 0,
      goalDiff: 0,
      avgGoalsFor: 0,
      avgGoalsAgainst: 0,
      cleanSheets: 0,
      cleanSheetPct: 0,
      failedToScore: 0,
      failedToScorePct: 0,
      bttsCount: 0,
      bttsPct: 0,
      over15Pct: 0,
      over25Pct: 0,
      over35Pct: 0,
      statsSampleCount: 0,
    };
  }

  let wins = 0;
  let draws = 0;
  let losses = 0;
  let gf = 0;
  let ga = 0;
  let cleanSheets = 0;
  let failedToScore = 0;
  let bttsCount = 0;
  let over15 = 0;
  let over25 = 0;
  let over35 = 0;

  let shotsForSum = 0;
  let shotsAgainstSum = 0;
  let shotsSample = 0;
  let sotForSum = 0;
  let sotAgainstSum = 0;
  let sotSample = 0;
  let cornersForSum = 0;
  let cornersAgainstSum = 0;
  let cornersSample = 0;
  let possSum = 0;
  let possSample = 0;

  for (const m of matches) {
    if (m.result === 'W') wins += 1;
    else if (m.result === 'D') draws += 1;
    else losses += 1;

    gf += m.goalsFor;
    ga += m.goalsAgainst;
    if (m.goalsAgainst === 0) cleanSheets += 1;
    if (m.goalsFor === 0) failedToScore += 1;
    if (m.goalsFor > 0 && m.goalsAgainst > 0) bttsCount += 1;

    const totalGoals = m.goalsFor + m.goalsAgainst;
    if (totalGoals >= 2) over15 += 1;
    if (totalGoals >= 3) over25 += 1;
    if (totalGoals >= 4) over35 += 1;

    if (m.shotsFor !== undefined && m.shotsAgainst !== undefined) {
      shotsForSum += m.shotsFor;
      shotsAgainstSum += m.shotsAgainst;
      shotsSample += 1;
    }
    if (m.shotsOnTargetFor !== undefined && m.shotsOnTargetAgainst !== undefined) {
      sotForSum += m.shotsOnTargetFor;
      sotAgainstSum += m.shotsOnTargetAgainst;
      sotSample += 1;
    }
    if (m.cornersFor !== undefined && m.cornersAgainst !== undefined) {
      cornersForSum += m.cornersFor;
      cornersAgainstSum += m.cornersAgainst;
      cornersSample += 1;
    }
    if (m.possessionPct !== undefined) {
      possSum += m.possessionPct;
      possSample += 1;
    }
  }

  const points = wins * 3 + draws;
  const statsSampleCount = Math.max(shotsSample, sotSample, cornersSample, possSample);

  return {
    matchesPlayed: n,
    wins,
    draws,
    losses,
    winRatePct: Number(((wins / n) * 100).toFixed(1)),
    drawRatePct: Number(((draws / n) * 100).toFixed(1)),
    lossRatePct: Number(((losses / n) * 100).toFixed(1)),
    points,
    ppg: Number((points / n).toFixed(2)),
    goalsFor: gf,
    goalsAgainst: ga,
    goalDiff: gf - ga,
    avgGoalsFor: Number((gf / n).toFixed(2)),
    avgGoalsAgainst: Number((ga / n).toFixed(2)),
    cleanSheets,
    cleanSheetPct: Number(((cleanSheets / n) * 100).toFixed(1)),
    failedToScore,
    failedToScorePct: Number(((failedToScore / n) * 100).toFixed(1)),
    bttsCount,
    bttsPct: Number(((bttsCount / n) * 100).toFixed(1)),
    over15Pct: Number(((over15 / n) * 100).toFixed(1)),
    over25Pct: Number(((over25 / n) * 100).toFixed(1)),
    over35Pct: Number(((over35 / n) * 100).toFixed(1)),
    ...(shotsSample > 0
      ? {
          avgShotsFor: Number((shotsForSum / shotsSample).toFixed(1)),
          avgShotsAgainst: Number((shotsAgainstSum / shotsSample).toFixed(1)),
        }
      : {}),
    ...(sotSample > 0
      ? {
          avgShotsOnTargetFor: Number((sotForSum / sotSample).toFixed(1)),
          avgShotsOnTargetAgainst: Number((sotAgainstSum / sotSample).toFixed(1)),
        }
      : {}),
    ...(cornersSample > 0
      ? {
          avgCornersFor: Number((cornersForSum / cornersSample).toFixed(1)),
          avgCornersAgainst: Number((cornersAgainstSum / cornersSample).toFixed(1)),
        }
      : {}),
    ...(possSample > 0
      ? {
          avgPossessionPct: Number((possSum / possSample).toFixed(1)),
        }
      : {}),
    statsSampleCount,
  };
}

function evaluateTipOutcome(
  tipKey: string | undefined,
  tipName: string | undefined,
  homeScore: number,
  awayScore: number
): 'WON' | 'LOST' | 'VOID' {
  const k = String(tipKey || '').toUpperCase();
  const n = String(tipName || '').toLowerCase();
  const total = homeScore + awayScore;
  if (k === 'HOME_WIN' || k === '1') return homeScore > awayScore ? 'WON' : 'LOST';
  if (k === 'DRAW' || k === 'X') return homeScore === awayScore ? 'WON' : 'LOST';
  if (k === 'AWAY_WIN' || k === '2') return awayScore > homeScore ? 'WON' : 'LOST';
  if (k === 'DOUBLE_CHANCE_1X' || k === '1X') return homeScore >= awayScore ? 'WON' : 'LOST';
  if (k === 'DOUBLE_CHANCE_X2' || k === 'X2') return awayScore >= homeScore ? 'WON' : 'LOST';
  if (k === 'DOUBLE_CHANCE_12' || k === '12') return homeScore !== awayScore ? 'WON' : 'LOST';
  if (k === 'BTTS_YES' || n.includes('btts yes') || n.includes('both teams to score: yes')) {
    return homeScore > 0 && awayScore > 0 ? 'WON' : 'LOST';
  }
  if (k === 'BTTS_NO' || n.includes('btts no')) {
    return homeScore === 0 || awayScore === 0 ? 'WON' : 'LOST';
  }
  if (k === 'OVER_15' || n.includes('over 1.5')) return total > 1.5 ? 'WON' : 'LOST';
  if (k === 'OVER_25' || n.includes('over 2.5')) return total > 2.5 ? 'WON' : 'LOST';
  if (k === 'UNDER_25' || n.includes('under 2.5')) return total < 2.5 ? 'WON' : 'LOST';
  if (k === 'OVER_35' || n.includes('over 3.5')) return total > 3.5 ? 'WON' : 'LOST';
  return 'VOID';
}

export function getTeamFullProfile(params: GetTeamProfileParams): TeamProfileDTO | null {
  if (!isSqliteEnabled()) return null;
  const rawName = (params.name || '').trim();
  if (!rawName) return null;

  const compCtxHint: CompetitionContext | undefined =
    params.leagueCode || params.leagueName
      ? { div: params.leagueCode, leagueName: params.leagueName }
      : undefined;
  const targetCohort = resolveTeamCohort(rawName, compCtxHint);
  const lowerName = rawName.toLowerCase();
  const tokens = extractQueryTokens(rawName);

  const matchesTeam = (
    homeTeam: string,
    awayTeam: string,
    comp?: CompetitionContext | string | null
  ): { isHome: boolean; matchedName: string; score: number } | null => {
    const hScore = teamMatchScore(rawName, homeTeam);
    const aScore = teamMatchScore(rawName, awayTeam);
    if (hScore < 75 && aScore < 75) return null;
    const isHome = hScore >= aScore;
    const matchedName = (isHome ? homeTeam : awayTeam).trim();
    if (resolveTeamCohort(matchedName, comp) !== targetCohort) return null;
    return { isHome, matchedName, score: Math.max(hScore, aScore) };
  };

  // 1. Collect candidate badges, aliases, competitions, liveAndUpcoming fixtures & cached model stats
  let canonicalName = rawName;
  let canonicalScore = 0;
  let badge = params.badge || undefined;
  let primaryLeagueCode = params.leagueCode || undefined;
  let primaryLeagueName = params.leagueName || undefined;
  let primaryLeagueVolCoeff = 1.0;
  let country: string | undefined = undefined;
  let restDays: number | undefined = undefined;
  let cachedEloRating: number | undefined = undefined;
  let attackStrength = 1.0;
  let defenseStrength = 1.0;
  let homeAttackStrength: number | undefined = undefined;
  let homeDefenseStrength: number | undefined = undefined;
  let awayAttackStrength: number | undefined = undefined;
  let awayDefenseStrength: number | undefined = undefined;

  const aliasSet = new Set<string>([rawName]);
  const competitionSet = new Set<string>();
  const liveAndUpcoming: Fixture[] = [];
  const seenUpcomingIds = new Set<string>();

  const updateCanonical = (candidate: string, score: number, newBadge?: string | null) => {
    const clean = candidate.trim();
    if (!clean) return;
    aliasSet.add(clean);
    if (!badge && newBadge && newBadge.trim()) {
      badge = newBadge.trim();
    }
    if (score > canonicalScore || (score === canonicalScore && clean.length > canonicalName.length)) {
      canonicalScore = score;
      canonicalName = clean;
    }
  };

  // 1A. Scoped query on upcoming_fixtures
  try {
    const like = buildTokenLikeClause('home_team', 'away_team', tokens);
    const rows = sqliteDb
      .prepare(
        `SELECT id, league, league_name, match_date, kick_off_time, timestamp,
                home_team, away_team, home_badge, away_badge, stage,
                rest_days_home, rest_days_away, status, score_json,
                prediction_json, best_value_market_json, feed_path, league_url, flashscore_id
         FROM upcoming_fixtures
         WHERE (LOWER(home_team) = ? OR LOWER(away_team) = ? OR ${like.clause})
         ORDER BY match_date ASC, kick_off_time ASC
         LIMIT 60`
      )
      .all(lowerName, lowerName, ...like.params) as any[];

    for (const r of rows) {
      const hTeam = String(r.home_team || '').trim();
      const aTeam = String(r.away_team || '').trim();
      const lCode = String(r.league || r.league_name || '').trim();
      const lName = resolveDisplayCompetitionName(r.league, r.league_name);
      if (isSimulationLeague(lCode, lName, undefined, r.league_url, r.stage, hTeam, aTeam)) continue;

      const m = matchesTeam(hTeam, aTeam, { div: lCode, leagueName: lName, stage: r.stage });
      if (!m) continue;

      updateCanonical(m.matchedName, m.score, m.isHome ? r.home_badge : r.away_badge);
      if (lName) competitionSet.add(lName);
      if (!primaryLeagueCode && lCode) primaryLeagueCode = lCode;
      if (!primaryLeagueName && lName) primaryLeagueName = lName;

      const pred = safeJsonParse<PoissonPrediction | undefined>(r.prediction_json, undefined);
      if (pred) {
        const teamElo = m.isHome ? pred.eloRatings?.homeElo : pred.eloRatings?.awayElo;
        if (cachedEloRating === undefined && typeof teamElo === 'number' && teamElo > 0) {
          cachedEloRating = Math.round(teamElo);
        }
        const att = m.isHome ? pred.homeAttackStrength : pred.awayAttackStrength;
        const def = m.isHome ? pred.homeDefenseStrength : pred.awayDefenseStrength;
        if (typeof att === 'number' && Number.isFinite(att)) attackStrength = Number(att.toFixed(2));
        if (typeof def === 'number' && Number.isFinite(def)) defenseStrength = Number(def.toFixed(2));
        if (pred.volatilityContext?.volatilityCoefficient) {
          primaryLeagueVolCoeff = pred.volatilityContext.volatilityCoefficient;
        }
      }

      const rd = m.isHome ? r.rest_days_home : r.rest_days_away;
      if (restDays === undefined && typeof rd === 'number' && Number.isFinite(rd)) {
        restDays = rd;
      }

      const status = String(r.status || 'SCHEDULED').toUpperCase() as Fixture['status'];
      const id = String(r.id);
      if (status !== 'FINISHED' && !seenUpcomingIds.has(id)) {
        seenUpcomingIds.add(id);
        const score = safeJsonParse<{ home: number; away: number } | undefined>(r.score_json, undefined);
        liveAndUpcoming.push({
          id,
          providerId: 'FLASHSCORE',
          league: lCode,
          leagueName: lName,
          matchDate: normalizeDateStr(String(r.match_date || '')),
          kickOffTime: String(r.kick_off_time || 'TBD'),
          timestamp: typeof r.timestamp === 'number' ? r.timestamp : undefined,
          homeTeam: hTeam,
          awayTeam: aTeam,
          homeBadge: r.home_badge || undefined,
          awayBadge: r.away_badge || undefined,
          stage: r.stage || undefined,
          status,
          score,
          prediction: pred,
          mostLikelyOutcome: pred?.mostLikelyOutcome,
          leagueUrl: r.league_url || undefined,
          flashscoreId: r.flashscore_id || undefined,
        });
      }
    }
  } catch (err: any) {
    console.warn('[TeamProfileService] Error querying upcoming_fixtures:', err?.message);
  }

  // 2. Scoped query on predictions (also gives us historical model track record + badges + Elo)
  interface PredRowSummary {
    fixtureId: string;
    leagueCode: string;
    leagueName: string;
    matchDate: string;
    kickOffTime: string;
    isHome: boolean;
    homeTeam: string;
    awayTeam: string;
    status: string;
    homeScore: number | null;
    awayScore: number | null;
    homeXg: number | null;
    awayXg: number | null;
    over25Prob: number | null;
    bttsProb: number | null;
    tipKey: string | null;
    tipName: string | null;
    tipProb: number | null;
  }

  const teamPredRows: PredRowSummary[] = [];
  const predByMatchKey = new Map<string, PredRowSummary>();

  try {
    const like = buildTokenLikeClause('home_team', 'away_team', tokens);
    const pRows = sqliteDb
      .prepare(
        `SELECT fixture_id, league, league_name, stage, match_date, kick_off_time, timestamp,
                home_team, away_team, home_badge, away_badge, status, match_state,
                home_score, away_score, home_xg, away_xg,
                home_win_prob, draw_prob, away_win_prob, over25_prob, btts_prob,
                tip_key, tip_name, tip_prob
         FROM predictions
         WHERE (LOWER(home_team) = ? OR LOWER(away_team) = ? OR ${like.clause})
         ORDER BY match_date DESC, kick_off_time DESC
         LIMIT 120`
      )
      .all(lowerName, lowerName, ...like.params) as any[];

    for (const r of pRows) {
      const hTeam = String(r.home_team || '').trim();
      const aTeam = String(r.away_team || '').trim();
      const lCode = String(r.league || r.league_name || '').trim();
      const lName = resolveDisplayCompetitionName(r.league, r.league_name);
      if (isSimulationLeague(lCode, lName, undefined, undefined, r.stage, hTeam, aTeam)) continue;

      const m = matchesTeam(hTeam, aTeam, { div: lCode, leagueName: lName, stage: r.stage });
      if (!m) continue;

      updateCanonical(m.matchedName, m.score, m.isHome ? r.home_badge : r.away_badge);
      if (lName) competitionSet.add(lName);
      if (!primaryLeagueCode && lCode) primaryLeagueCode = lCode;
      if (!primaryLeagueName && lName) primaryLeagueName = lName;

      const mDate = normalizeDateStr(String(r.match_date || '').slice(0, 10));
      const statusUpper = String(r.status || '').toUpperCase();
      const isFinished = statusUpper === 'FINISHED' || r.match_state === 'completed';

      const summary: PredRowSummary = {
        fixtureId: String(r.fixture_id),
        leagueCode: lCode,
        leagueName: lName,
        matchDate: mDate,
        kickOffTime: String(r.kick_off_time || ''),
        isHome: m.isHome,
        homeTeam: hTeam,
        awayTeam: aTeam,
        status: statusUpper,
        homeScore: typeof r.home_score === 'number' ? r.home_score : null,
        awayScore: typeof r.away_score === 'number' ? r.away_score : null,
        homeXg: typeof r.home_xg === 'number' ? r.home_xg : null,
        awayXg: typeof r.away_xg === 'number' ? r.away_xg : null,
        over25Prob: typeof r.over25_prob === 'number' ? r.over25_prob : null,
        bttsProb: typeof r.btts_prob === 'number' ? r.btts_prob : null,
        tipKey: r.tip_key || null,
        tipName: r.tip_name || null,
        tipProb: typeof r.tip_prob === 'number' ? r.tip_prob : null,
      };
      teamPredRows.push(summary);

      const key = `${mDate}::${hTeam.toLowerCase()}::${aTeam.toLowerCase()}`;
      if (!predByMatchKey.has(key)) {
        predByMatchKey.set(key, summary);
      }

      // If this prediction is upcoming/live and wasn't in upcoming_fixtures yet, include it
      const fId = String(r.fixture_id);
      if (!isFinished && statusUpper !== 'CANCELLED' && statusUpper !== 'POSTPONED' && !seenUpcomingIds.has(fId)) {
        seenUpcomingIds.add(fId);
        liveAndUpcoming.push({
          id: fId,
          providerId: 'FLASHSCORE',
          league: lCode,
          leagueName: lName,
          matchDate: mDate,
          kickOffTime: String(r.kick_off_time || 'TBD'),
          timestamp: typeof r.timestamp === 'number' ? r.timestamp : undefined,
          homeTeam: hTeam,
          awayTeam: aTeam,
          homeBadge: r.home_badge || undefined,
          awayBadge: r.away_badge || undefined,
          stage: r.stage || undefined,
          status: (statusUpper || 'SCHEDULED') as Fixture['status'],
          score:
            summary.homeScore !== null && summary.awayScore !== null
              ? { home: summary.homeScore, away: summary.awayScore }
              : undefined,
          prediction: {
            homeWinProb: Number(r.home_win_prob || 0),
            drawProb: Number(r.draw_prob || 0),
            awayWinProb: Number(r.away_win_prob || 0),
            homeXG: Number(r.home_xg || 0),
            awayXG: Number(r.away_xg || 0),
            over15Prob: 0,
            over25Prob: Number(r.over25_prob || 0),
            over35Prob: 0,
            bttsProb: Number(r.btts_prob || 0),
            homeAttackStrength: 1,
            homeDefenseStrength: 1,
            awayAttackStrength: 1,
            awayDefenseStrength: 1,
            homeFormMultiplier: 1,
            awayFormMultiplier: 1,
            topCorrectScores: [],
            probabilityMatrix: [],
            mostLikelyOutcome: {
              marketKey: String(r.tip_key || 'HOME_WIN') as MarketOption['key'],
              selection: String(r.tip_name || 'Pick'),
              probability: Number(r.tip_prob || 0),
              commentary: '',
            },
          },
        });
      }
    }
  } catch (err: any) {
    console.warn('[TeamProfileService] Error querying predictions:', err?.message);
  }

  // 3. League Standings across all tables
  const allStandingsTables = db.getAllLeagueStandingsTables();
  const standingsAppearances: TeamProfileStandingAppearance[] = [];
  const standingRankLookup = new Map<string, number>();

  for (const tableObj of allStandingsTables) {
    if (!tableObj || !Array.isArray(tableObj.table)) continue;
    const compCtx: CompetitionContext = {
      div: tableObj.leagueCode,
      leagueName: tableObj.leagueName,
    };

    // Populate opponent rank lookup within matched league context if relevant
    const scanTable = (entries: LeagueStandingEntry[], groupName?: string, totalTeamsOverride?: number, subTable?: LeagueStandingTable) => {
      for (const row of entries) {
        const s = teamMatchScore(rawName, row.teamName);
        if (s >= 82 && resolveTeamCohort(row.teamName, compCtx) === targetCohort) {
          updateCanonical(row.teamName, s, row.badge);
          if (tableObj.country && !country) country = tableObj.country;
          if (!primaryLeagueCode) primaryLeagueCode = tableObj.leagueCode;
          if (!primaryLeagueName) primaryLeagueName = tableObj.leagueName;
          competitionSet.add(tableObj.leagueName);

          const totalTeams = totalTeamsOverride || entries.length;
          standingsAppearances.push({
            leagueCode: tableObj.leagueCode,
            leagueName: tableObj.leagueName,
            country: tableObj.country || 'International',
            season: tableObj.season,
            groupName,
            rank: row.rank,
            totalTeams,
            played: row.played,
            won: row.won,
            drawn: row.drawn,
            lost: row.lost,
            goalsFor: row.goalsFor,
            goalsAgainst: row.goalsAgainst,
            goalDifference: row.goalDifference,
            points: row.points,
            ppg: row.played > 0 ? Number((row.points / row.played).toFixed(2)) : 0,
            form: row.form,
            zoneCode: row.zoneCode,
            zoneLabel: row.zoneLabel,
            table: subTable || tableObj,
          });
        } else {
          standingRankLookup.set(row.teamName.toLowerCase(), row.rank);
        }
      }
    };

    if (Array.isArray(tableObj.groups) && tableObj.groups.length > 0) {
      for (const grp of tableObj.groups) {
        const grpTable: LeagueStandingTable = {
          ...tableObj,
          table: grp.table,
          groups: undefined,
        };
        scanTable(grp.table, grp.name, grp.table.length, grpTable);
      }
    } else {
      scanTable(tableObj.table);
    }
  }

  // Deduplicate standings appearances by leagueCode + groupName
  const seenStandingKeys = new Set<string>();
  const uniqueStandings = standingsAppearances.filter((s) => {
    const key = `${s.leagueCode}::${s.groupName || 'MAIN'}`;
    if (seenStandingKeys.has(key)) return false;
    seenStandingKeys.add(key);
    return true;
  });

  // 4. Historical matches & scraped match telemetry (up to 35 recent matches)
  const rawHistMatches = db.getTeamHistoricalMatches(canonicalName, 35, compCtxHint);

  // Also grab scraped match telemetry & images for this team in a single bounded query
  const scrapedMetaMap = new Map<
    string,
    {
      matchId: string;
      badge?: string;
      country?: string;
      stats: ReturnType<typeof extractScrapedStats>;
    }
  >();

  try {
    const like = buildTokenLikeClause('home_name', 'away_name', tokens);
    const fsRows = sqliteDb
      .prepare(
        `SELECT match_id, stage, status, match_date, country, league_name,
                home_name, home_image, away_name, away_image,
                home_score, away_score, statistics_json
         FROM flashscore_scraped_matches
         WHERE (LOWER(home_name) = ? OR LOWER(away_name) = ? OR ${like.clause})
         ORDER BY match_date DESC
         LIMIT 50`
      )
      .all(lowerName, lowerName, ...like.params) as any[];

    for (const fs of fsRows) {
      const hName = String(fs.home_name || '').trim();
      const aName = String(fs.away_name || '').trim();
      const lName = resolveDisplayCompetitionName(fs.stage, fs.league_name);
      if (isSimulationLeague(undefined, lName, fs.country, undefined, fs.stage, hName, aName)) continue;
      const m = matchesTeam(hName, aName, { leagueName: lName, stage: fs.stage });
      if (!m) continue;

      updateCanonical(m.matchedName, m.score, m.isHome ? fs.home_image : fs.away_image);
      if (!country && fs.country && String(fs.country).toLowerCase() !== 'world') {
        country = String(fs.country);
      }
      const mDate = normalizeDateStr(String(fs.match_date || '').slice(0, 10));
      const key = `${mDate}::${hName.toLowerCase()}::${aName.toLowerCase()}`;
      scrapedMetaMap.set(key, {
        matchId: String(fs.match_id),
        badge: (m.isHome ? fs.home_image : fs.away_image) || undefined,
        country: fs.country || undefined,
        stats: extractScrapedStats(fs.statistics_json, m.isHome),
      });
    }
  } catch (err: any) {
    console.warn('[TeamProfileService] Error querying flashscore_scraped_matches:', err?.message);
  }

  const recentMatches: TeamProfileMatchRecord[] = [];
  const seenRecentKeys = new Set<string>();

  for (const hm of rawHistMatches) {
    const comp = resolveDisplayCompetitionName(hm.div, hm.leagueName);
    const m = matchesTeam(hm.homeTeam, hm.awayTeam, { div: hm.div, leagueName: comp });
    if (!m) continue;

    updateCanonical(m.matchedName, m.score);
    if (comp) competitionSet.add(comp);
    if (!primaryLeagueCode && hm.div) primaryLeagueCode = hm.div;
    if (!primaryLeagueName && comp) primaryLeagueName = comp;

    const mDate = normalizeDateStr(hm.matchDate);
    const dedupKey = `${mDate}::${hm.homeTeam.trim().toLowerCase()}::${hm.awayTeam.trim().toLowerCase()}`;
    if (seenRecentKeys.has(dedupKey)) continue;
    seenRecentKeys.add(dedupKey);

    const gf = m.isHome ? hm.fthg : hm.ftag;
    const ga = m.isHome ? hm.ftag : hm.fthg;
    const result: 'W' | 'D' | 'L' = gf > ga ? 'W' : gf < ga ? 'L' : 'D';
    const opponent = m.isHome ? hm.awayTeam.trim() : hm.homeTeam.trim();
    const scraped = scrapedMetaMap.get(dedupKey);
    const matchedPred = predByMatchKey.get(dedupKey);

    const shotsFor =
      m.isHome
        ? hm.hs ?? scraped?.stats.shotsFor
        : hm.asShots ?? scraped?.stats.shotsFor;
    const shotsAgainst =
      m.isHome
        ? hm.asShots ?? scraped?.stats.shotsAgainst
        : hm.hs ?? scraped?.stats.shotsAgainst;
    const shotsOnTargetFor =
      m.isHome
        ? hm.hst ?? scraped?.stats.shotsOnTargetFor
        : hm.ast ?? scraped?.stats.shotsOnTargetFor;
    const shotsOnTargetAgainst =
      m.isHome
        ? hm.ast ?? scraped?.stats.shotsOnTargetAgainst
        : hm.hst ?? scraped?.stats.shotsOnTargetAgainst;

    let outcomeState: 'WON' | 'LOST' | 'VOID' | undefined = undefined;
    if (matchedPred && matchedPred.tipKey) {
      outcomeState = evaluateTipOutcome(matchedPred.tipKey, matchedPred.tipName || undefined, hm.fthg, hm.ftag);
    }

    recentMatches.push({
      id: hm.id,
      fixtureId: matchedPred?.fixtureId || scraped?.matchId || undefined,
      date: mDate,
      kickOffTime: matchedPred?.kickOffTime || undefined,
      competition: comp || hm.div,
      leagueCode: hm.div,
      isHome: m.isHome,
      homeTeam: hm.homeTeam.trim(),
      awayTeam: hm.awayTeam.trim(),
      opponent,
      homeScore: hm.fthg,
      awayScore: hm.ftag,
      goalsFor: gf,
      goalsAgainst: ga,
      result,
      htHomeScore: hm.hthg,
      htAwayScore: hm.htag,
      shotsFor,
      shotsAgainst,
      shotsOnTargetFor,
      shotsOnTargetAgainst,
      cornersFor: scraped?.stats.cornersFor,
      cornersAgainst: scraped?.stats.cornersAgainst,
      possessionPct: scraped?.stats.possessionPct,
      prediction: matchedPred?.tipName
        ? {
            tipName: matchedPred.tipName,
            tipProb: Number(matchedPred.tipProb || 0),
            outcomeState,
            homeXG: matchedPred.homeXg ?? undefined,
            awayXG: matchedPred.awayXg ?? undefined,
          }
        : undefined,
    });
  }

  recentMatches.sort((a, b) => normalizeDateStr(b.date).localeCompare(normalizeDateStr(a.date)));

  // 5. Splits & Competition Breakdown
  const overallSplits = computeSplitsFromMatches(recentMatches);
  const homeSplits = computeSplitsFromMatches(recentMatches.filter((m) => m.isHome));
  const awaySplits = computeSplitsFromMatches(recentMatches.filter((m) => !m.isHome));

  const compAgg = new Map<string, TeamProfileCompetitionBreakdown>();
  for (const m of recentMatches) {
    const key = m.competition || m.leagueCode || 'Other';
    const existing = compAgg.get(key) || {
      leagueCode: m.leagueCode || key,
      leagueName: key,
      matchesPlayed: 0,
      wins: 0,
      draws: 0,
      losses: 0,
      goalsFor: 0,
      goalsAgainst: 0,
      ppg: 0,
    };
    existing.matchesPlayed += 1;
    if (m.result === 'W') existing.wins += 1;
    else if (m.result === 'D') existing.draws += 1;
    else existing.losses += 1;
    existing.goalsFor += m.goalsFor;
    existing.goalsAgainst += m.goalsAgainst;
    const pts = existing.wins * 3 + existing.draws;
    existing.ppg = Number((pts / existing.matchesPlayed).toFixed(2));
    compAgg.set(key, existing);
  }
  const competitionsBreakdown = Array.from(compAgg.values()).sort(
    (a, b) => b.matchesPlayed - a.matchesPlayed || b.ppg - a.ppg
  );

  // 6. Compute Elo fallback + Elo Trend + Form Trend + Strength splits
  const baseLeaguePrior = ApexEngine.getLeagueEloPrior(primaryLeagueCode, primaryLeagueName);
  let resolvedElo = cachedEloRating;
  if (resolvedElo === undefined) {
    // Reconstruct approximate rating from standings PPG and recent matches against prior
    const mainStanding = uniqueStandings[0];
    if (mainStanding && mainStanding.totalTeams > 2) {
      const rankNorm = 1 - (mainStanding.rank - 1) / Math.max(1, mainStanding.totalTeams - 1);
      resolvedElo = Math.round(baseLeaguePrior + (rankNorm - 0.5) * 240);
    } else if (recentMatches.length > 0) {
      const net = overallSplits.wins * 14 - overallSplits.losses * 14 + (overallSplits.goalDiff * 2);
      resolvedElo = Math.round(baseLeaguePrior + Math.max(-220, Math.min(260, net)));
    } else {
      resolvedElo = Math.round(baseLeaguePrior);
    }
  }

  const formMatchInputs: TeamFormMatch[] = recentMatches.slice(0, 10).map((m) => ({
    date: m.date,
    opponent: m.opponent,
    isHome: m.isHome,
    goalsFor: m.goalsFor,
    goalsAgainst: m.goalsAgainst,
    result: m.result,
    opponentRank: standingRankLookup.get(m.opponent.toLowerCase()),
  }));

  const eloTrend = computeTeamEloTrend(resolvedElo, formMatchInputs, {
    limit: 8,
    volatilityCoefficient: primaryLeagueVolCoeff,
  });

  // Backfill opponentElo onto recentMatches from eloTrend
  const eloByMatchKey = new Map<string, number>();
  for (const pt of eloTrend) {
    eloByMatchKey.set(`${pt.date}::${pt.opponent.toLowerCase()}`, pt.opponentElo);
  }
  for (const m of recentMatches) {
    const oppElo = eloByMatchKey.get(`${m.date}::${m.opponent.toLowerCase()}`);
    if (oppElo) m.opponentElo = oppElo;
  }

  const formTrend = computeTeamFormTrend(formMatchInputs, recentMatches.slice(0, 5).map((m) => m.result));

  // Attack / defense strength ratios relative to standard 1.35 goals benchmark if not directly from upcoming pred
  if (homeSplits.matchesPlayed >= 2) {
    homeAttackStrength = Number((Math.max(0.45, Math.min(2.2, (homeSplits.avgGoalsFor + 0.35) / 1.75))).toFixed(2));
    homeDefenseStrength = Number((Math.max(0.45, Math.min(2.2, (homeSplits.avgGoalsAgainst + 0.35) / 1.45))).toFixed(2));
  }
  if (awaySplits.matchesPlayed >= 2) {
    awayAttackStrength = Number((Math.max(0.45, Math.min(2.2, (awaySplits.avgGoalsFor + 0.3) / 1.45))).toFixed(2));
    awayDefenseStrength = Number((Math.max(0.45, Math.min(2.2, (awaySplits.avgGoalsAgainst + 0.35) / 1.65))).toFixed(2));
  }
  if (attackStrength === 1.0 && overallSplits.matchesPlayed >= 2) {
    attackStrength = Number((Math.max(0.45, Math.min(2.2, (overallSplits.avgGoalsFor + 0.35) / 1.65))).toFixed(2));
    defenseStrength = Number((Math.max(0.45, Math.min(2.2, (overallSplits.avgGoalsAgainst + 0.35) / 1.55))).toFixed(2));
  }

  // 7. Model Track Record & Value Edges & User Bets involving this team
  let settledCount = 0;
  let wonCount = 0;
  let lostCount = 0;
  let voidCount = 0;
  let homePickSettled = 0;
  let homePickWon = 0;
  let awayPickSettled = 0;
  let awayPickWon = 0;
  let bttsSettled = 0;
  let bttsWon = 0;
  let ou25Settled = 0;
  let ou25Won = 0;

  for (const p of teamPredRows) {
    if (p.status !== 'FINISHED' || p.homeScore === null || p.awayScore === null) continue;
    settledCount += 1;
    const outcome = evaluateTipOutcome(p.tipKey || undefined, p.tipName || undefined, p.homeScore, p.awayScore);
    if (outcome === 'WON') wonCount += 1;
    else if (outcome === 'LOST') lostCount += 1;
    else voidCount += 1;

    if (p.tipKey === 'HOME_WIN' || p.tipKey === '1') {
      homePickSettled += 1;
      if (outcome === 'WON') homePickWon += 1;
    } else if (p.tipKey === 'AWAY_WIN' || p.tipKey === '2') {
      awayPickSettled += 1;
      if (outcome === 'WON') awayPickWon += 1;
    }

    if (p.bttsProb !== null && p.bttsProb >= 0.55) {
      bttsSettled += 1;
      if (p.homeScore > 0 && p.awayScore > 0) bttsWon += 1;
    }
    if (p.over25Prob !== null && p.over25Prob >= 0.55) {
      ou25Settled += 1;
      if (p.homeScore + p.awayScore >= 3) ou25Won += 1;
    }
  }

  const activeValueEdges: TeamProfileModelRecord['activeValueEdges'] = [];
  try {
    const like = buildTokenLikeClause('home_team', 'away_team', tokens);
    const edgeRows = sqliteDb
      .prepare(
        `SELECT id, fixture_id, home_team, away_team, match_date, kick_off_time,
                market_name, melbet_odds, fair_odds, ev_edge, model_prob, tier, status,
                league, league_name
         FROM melbet_value_edge_recommendations
         WHERE status = 'PENDING'
           AND (LOWER(home_team) = ? OR LOWER(away_team) = ? OR ${like.clause})
         ORDER BY ev_edge DESC
         LIMIT 12`
      )
      .all(lowerName, lowerName, ...like.params) as any[];

    for (const er of edgeRows) {
      const m = matchesTeam(String(er.home_team || ''), String(er.away_team || ''), {
        div: er.league,
        leagueName: er.league_name,
      });
      if (!m) continue;
      activeValueEdges.push({
        id: String(er.id),
        fixtureId: String(er.fixture_id),
        opponent: m.isHome ? String(er.away_team) : String(er.home_team),
        isHome: m.isHome,
        matchDate: normalizeDateStr(String(er.match_date || '')),
        kickOffTime: String(er.kick_off_time || 'TBD'),
        marketName: String(er.market_name || ''),
        melbetOdds: Number(er.melbet_odds || 0),
        fairOdds: Number(er.fair_odds || 0),
        evEdge: Number(er.ev_edge || 0),
        modelProb: Number(er.model_prob || 0),
        tier: (String(er.tier || 'SLIGHT') as ValueEdgeTier),
      });
    }
  } catch {
    // Non-fatal
  }

  let userBetCount = 0;
  try {
    const likePat = `%${canonicalName.toLowerCase()}%`;
    const altPat = `%${lowerName}%`;
    const betRows = sqliteDb
      .prepare(
        `SELECT id, selections_json
         FROM bets
         WHERE LOWER(selections_json) LIKE ? OR LOWER(selections_json) LIKE ?
         ORDER BY placed_at DESC
         LIMIT 40`
      )
      .all(likePat, altPat) as any[];
    for (const br of betRows) {
      const sels = safeJsonParse<any[]>(br.selections_json, []);
      if (
        Array.isArray(sels) &&
        sels.some((s) => matchesTeam(String(s.homeTeam || ''), String(s.awayTeam || '')) !== null)
      ) {
        userBetCount += 1;
      }
    }
  } catch {
    // Non-fatal
  }

  liveAndUpcoming.sort((a, b) => {
    const aLive = a.status === 'LIVE' ? 0 : 1;
    const bLive = b.status === 'LIVE' ? 0 : 1;
    if (aLive !== bLive) return aLive - bLive;
    return `${a.matchDate} ${a.kickOffTime}`.localeCompare(`${b.matchDate} ${b.kickOffTime}`);
  });

  // If no data at all found across the entire SQLite DB, still return a clean profile object
  // (or null if we want to tell the UI nothing matched; returning a structured profile lets the
  // user still see identity + helpful empty states).
  return {
    teamName: canonicalName,
    aliases: Array.from(aliasSet).filter((a) => a.toLowerCase() !== canonicalName.toLowerCase()),
    badge,
    cohort: targetCohort,
    primaryLeagueCode,
    primaryLeagueName,
    country,
    competitions: Array.from(competitionSet),
    eloRating: resolvedElo,
    eloTrend,
    formTrend,
    attackStrength,
    defenseStrength,
    homeAttackStrength,
    homeDefenseStrength,
    awayAttackStrength,
    awayDefenseStrength,
    restDays,
    lastMatchDate: recentMatches[0]?.date,
    standings: uniqueStandings,
    splits: {
      overall: overallSplits,
      home: homeSplits,
      away: awaySplits,
    },
    competitionsBreakdown,
    liveAndUpcoming,
    recentMatches,
    modelTrackRecord: {
      totalTracked: teamPredRows.length,
      settledCount,
      wonCount,
      lostCount,
      voidCount,
      primaryHitRatePct:
        wonCount + lostCount > 0
          ? Number(((wonCount / (wonCount + lostCount)) * 100).toFixed(1))
          : 0,
      homePickSettled,
      homePickWon,
      awayPickSettled,
      awayPickWon,
      bttsSettled,
      bttsWon,
      ou25Settled,
      ou25Won,
      activeValueEdges,
      userBetCount,
    },
    generatedAt: new Date().toISOString(),
  };
}
