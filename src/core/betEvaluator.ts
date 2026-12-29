import { BetSelection, cleanFixtureId, Fixture, SlipBet } from './types.js';
import { normalizeDateStr } from './dateUtils.js';
import { CompetitionContext, getTeamJoinKey } from './feedParser.js';
import { resolveDisplayCompetitionName } from './leagueMapper.js';
import { safeJsonParse } from './safeJson.js';
import { notifyDbMutation, sqliteDb } from './sqliteClient.js';
import { extractTeamQueryTokens } from './dbRowMappers.js';

export interface LiveScoreOverride {
  fixtureId: string;
  homeScore?: number;
  awayScore?: number;
  minute?: number;
  status?: string;
  homeTeam?: string;
  awayTeam?: string;
  matchDate?: string;
}

type ScoreMapEntry = {
  home?: number;
  away?: number;
  isFinished: boolean;
  matchStatus: 'SCHEDULED' | 'LIVE' | 'FINISHED' | 'CANCELLED' | 'POSTPONED';
  minute?: number;
};

export function evaluateBetSelection(sel: BetSelection, hs: number, as: number): 'WON' | 'LOST' | 'VOID' | null {
  if (isNaN(hs) || isNaN(as)) return null;
  const key = (sel.marketKey || '').toUpperCase().trim();
  const tot = hs + as;
  const csMatch = /^CORRECT_SCORE_(\d+)_(\d+)$/.exec(key);
  if (csMatch) {
    return hs === Number(csMatch[1]) && as === Number(csMatch[2]) ? 'WON' : 'LOST';
  }
  switch (key) {
    case 'HOME_WIN': return hs > as ? 'WON' : 'LOST';
    case 'AWAY_WIN': return as > hs ? 'WON' : 'LOST';
    case 'DRAW': return hs === as ? 'WON' : 'LOST';
    case 'DOUBLE_CHANCE_1X': return hs >= as ? 'WON' : 'LOST';
    case 'DOUBLE_CHANCE_X2': return as >= hs ? 'WON' : 'LOST';
    case 'DOUBLE_CHANCE_12': return hs !== as ? 'WON' : 'LOST';
    case 'DNB_HOME': return hs === as ? 'VOID' : hs > as ? 'WON' : 'LOST';
    case 'DNB_AWAY': return hs === as ? 'VOID' : as > hs ? 'WON' : 'LOST';
    case 'OVER_05': return tot >= 1 ? 'WON' : 'LOST';
    case 'UNDER_05': return tot === 0 ? 'WON' : 'LOST';
    case 'OVER_15': return tot >= 2 ? 'WON' : 'LOST';
    case 'UNDER_15': return tot <= 1 ? 'WON' : 'LOST';
    case 'OVER_25': return tot >= 3 ? 'WON' : 'LOST';
    case 'UNDER_25': return tot <= 2 ? 'WON' : 'LOST';
    case 'OVER_35': return tot >= 4 ? 'WON' : 'LOST';
    case 'UNDER_35': return tot <= 3 ? 'WON' : 'LOST';
    case 'OVER_45': return tot >= 5 ? 'WON' : 'LOST';
    case 'UNDER_45': return tot <= 4 ? 'WON' : 'LOST';
    case 'BTTS_YES': return hs > 0 && as > 0 ? 'WON' : 'LOST';
    case 'BTTS_NO': return hs === 0 || as === 0 ? 'WON' : 'LOST';
    case 'COMBO_1_OVER_15': return hs > as && tot >= 2 ? 'WON' : 'LOST';
    case 'COMBO_2_OVER_15': return as > hs && tot >= 2 ? 'WON' : 'LOST';
    case 'COMBO_1_OVER_25': return hs > as && tot >= 3 ? 'WON' : 'LOST';
    case 'COMBO_2_OVER_25': return as > hs && tot >= 3 ? 'WON' : 'LOST';
    case 'COMBO_1_OVER_35': return hs > as && tot >= 4 ? 'WON' : 'LOST';
    case 'COMBO_2_OVER_35': return as > hs && tot >= 4 ? 'WON' : 'LOST';
    case 'COMBO_1_UNDER_25': return hs > as && tot <= 2 ? 'WON' : 'LOST';
    case 'COMBO_2_UNDER_25': return as > hs && tot <= 2 ? 'WON' : 'LOST';
    case 'COMBO_1_UNDER_35': return hs > as && tot <= 3 ? 'WON' : 'LOST';
    case 'COMBO_2_UNDER_35': return as > hs && tot <= 3 ? 'WON' : 'LOST';
    case 'COMBO_X_UNDER_25': return hs === as && tot <= 2 ? 'WON' : 'LOST';
    case 'COMBO_X_OVER_15': return hs === as && tot >= 2 ? 'WON' : 'LOST';
    case 'COMBO_X_BTTS': return hs === as && hs > 0 && as > 0 ? 'WON' : 'LOST';
    case 'COMBO_1X_OVER_15': return hs >= as && tot >= 2 ? 'WON' : 'LOST';
    case 'COMBO_X2_OVER_15': return as >= hs && tot >= 2 ? 'WON' : 'LOST';
    case 'COMBO_12_OVER_15': return hs !== as && tot >= 2 ? 'WON' : 'LOST';
    case 'COMBO_1X_OVER_25': return hs >= as && tot >= 3 ? 'WON' : 'LOST';
    case 'COMBO_X2_OVER_25': return as >= hs && tot >= 3 ? 'WON' : 'LOST';
    case 'COMBO_12_OVER_25': return hs !== as && tot >= 3 ? 'WON' : 'LOST';
    case 'COMBO_1X_UNDER_25': return hs >= as && tot <= 2 ? 'WON' : 'LOST';
    case 'COMBO_X2_UNDER_25': return as >= hs && tot <= 2 ? 'WON' : 'LOST';
    case 'COMBO_1X_UNDER_35': return hs >= as && tot <= 3 ? 'WON' : 'LOST';
    case 'COMBO_X2_UNDER_35': return as >= hs && tot <= 3 ? 'WON' : 'LOST';
    case 'COMBO_12_UNDER_35': return hs !== as && tot <= 3 ? 'WON' : 'LOST';
    case 'COMBO_1X_BTTS': return hs >= as && hs > 0 && as > 0 ? 'WON' : 'LOST';
    case 'COMBO_X2_BTTS': return as >= hs && hs > 0 && as > 0 ? 'WON' : 'LOST';
    case 'COMBO_12_BTTS': return hs !== as && hs > 0 && as > 0 ? 'WON' : 'LOST';
    case 'COMBO_BTTS_OVER_25': return hs > 0 && as > 0 && tot >= 3 ? 'WON' : 'LOST';
    case 'COMBO_BTTS_OVER_35': return hs > 0 && as > 0 && tot >= 4 ? 'WON' : 'LOST';
    case 'COMBO_BTTS_UNDER_35': return hs > 0 && as > 0 && tot <= 3 ? 'WON' : 'LOST';
    case 'COMBO_BTTS_NO_UNDER_25': return (hs === 0 || as === 0) && tot <= 2 ? 'WON' : 'LOST';
    case 'COMBO_1_BTTS': return hs > as && hs > 0 && as > 0 ? 'WON' : 'LOST';
    case 'COMBO_2_BTTS': return as > hs && hs > 0 && as > 0 ? 'WON' : 'LOST';
    case 'HOME_OVER_05': return hs >= 1 ? 'WON' : 'LOST';
    case 'HOME_UNDER_05': return hs === 0 ? 'WON' : 'LOST';
    case 'HOME_OVER_15': return hs >= 2 ? 'WON' : 'LOST';
    case 'HOME_UNDER_15': return hs <= 1 ? 'WON' : 'LOST';
    case 'HOME_OVER_25': return hs >= 3 ? 'WON' : 'LOST';
    case 'HOME_UNDER_25': return hs <= 2 ? 'WON' : 'LOST';
    case 'AWAY_OVER_05': return as >= 1 ? 'WON' : 'LOST';
    case 'AWAY_UNDER_05': return as === 0 ? 'WON' : 'LOST';
    case 'AWAY_OVER_15': return as >= 2 ? 'WON' : 'LOST';
    case 'AWAY_UNDER_15': return as <= 1 ? 'WON' : 'LOST';
    case 'AWAY_OVER_25': return as >= 3 ? 'WON' : 'LOST';
    case 'AWAY_UNDER_25': return as <= 2 ? 'WON' : 'LOST';
    case 'HOME_CLEAN_SHEET': return as === 0 ? 'WON' : 'LOST';
    case 'AWAY_CLEAN_SHEET': return hs === 0 ? 'WON' : 'LOST';
    case 'HOME_WIN_TO_NIL': return hs > as && as === 0 ? 'WON' : 'LOST';
    case 'AWAY_WIN_TO_NIL': return as > hs && hs === 0 ? 'WON' : 'LOST';
    case 'HANDICAP_HOME_MINUS_1': return (hs - as) >= 2 ? 'WON' : 'LOST';
    case 'HANDICAP_AWAY_MINUS_1': return (as - hs) >= 2 ? 'WON' : 'LOST';
    case 'MULTIGOALS_1_3': return tot >= 1 && tot <= 3 ? 'WON' : 'LOST';
    case 'MULTIGOALS_2_4': return tot >= 2 && tot <= 4 ? 'WON' : 'LOST';
    case 'MULTIGOALS_2_5': return tot >= 2 && tot <= 5 ? 'WON' : 'LOST';
    case 'GOALS_ODD':
    case 'GOALS_EVEN':
      return 'VOID';
    default:
      return null;
  }
}

export function evaluateBetSlips(
  allBets: SlipBet[],
  liveScoresOverride?: LiveScoreOverride[]
): void {
  const isTerminalMatchStatus = (st?: string) =>
    st === 'FINISHED' || st === 'CANCELLED' || st === 'POSTPONED';

  const betsToCheck = allBets.filter((b) => {
    if (b.status === 'PENDING') return true;
    return (b.selections || []).some(
      (s) =>
        (s.status || 'PENDING') === 'PENDING' ||
        !s.score ||
        typeof s.score.home !== 'number' ||
        typeof s.score.away !== 'number' ||
        !isTerminalMatchStatus(s.matchStatus)
    );
  });
  if (betsToCheck.length === 0) return;

  const normTeam = (name?: string, comp?: CompetitionContext | string | null): string =>
    getTeamJoinKey(name, comp);

  const parseDateMs = (dateStr?: string, timestamp?: number): number => {
    if (timestamp && Number.isFinite(timestamp) && timestamp > 0) {
      return timestamp > 1e12 ? timestamp : timestamp * 1000;
    }
    if (!dateStr) return 0;
    const norm = normalizeDateStr(String(dateStr).slice(0, 10));
    const ms = Date.parse(norm);
    return Number.isFinite(ms) ? ms : 0;
  };

  const scoreMap = new Map<string, ScoreMapEntry>();
  const teamPairIndex = new Map<string, Array<{ dateMs: number; entry: ScoreMapEntry }>>();

  const registerScoreEntry = (
    keys: Array<string | undefined | null>,
    entry: ScoreMapEntry,
    homeTeam?: string,
    awayTeam?: string,
    matchDate?: string,
    timestamp?: number,
    comp?: CompetitionContext | string | null
  ) => {
    for (const rawKey of keys) {
      if (!rawKey) continue;
      const k = String(rawKey).trim();
      if (!k) continue;
      const clean = cleanFixtureId(k);
      for (const candidateKey of [k, clean, clean ? `fs_${clean}` : '']) {
        if (!candidateKey) continue;
        const prev = scoreMap.get(candidateKey);
        if (!prev || (!prev.isFinished && (entry.isFinished || entry.matchStatus === 'LIVE')) || entry.isFinished) {
          scoreMap.set(candidateKey, entry);
        }
      }
    }

    const hNorm = normTeam(homeTeam, comp);
    const aNorm = normTeam(awayTeam, comp);
    if (hNorm && aNorm) {
      const pairKey = `${hNorm}__${aNorm}`;
      const dateMs = parseDateMs(matchDate, timestamp);
      let bucket = teamPairIndex.get(pairKey);
      if (!bucket) {
        bucket = [];
        teamPairIndex.set(pairKey, bucket);
      }
      const existingIdx = bucket.findIndex((b) => Math.abs(b.dateMs - dateMs) <= 86_400_000);
      if (existingIdx >= 0) {
        const prev = bucket[existingIdx].entry;
        if ((!prev.isFinished && (entry.isFinished || entry.matchStatus === 'LIVE')) || entry.isFinished) {
          bucket[existingIdx] = { dateMs: dateMs || bucket[existingIdx].dateMs, entry };
        }
      } else {
        bucket.push({ dateMs, entry });
      }
    }
  };

  // Build targeted lookup sets from only the bets we need to reconcile
  const targetIds = new Set<string>();
  const targetTeamTokens = new Set<string>();
  let minDateMs = Infinity;
  let maxDateMs = -Infinity;
  let hasMissingDate = false;
  for (const bet of betsToCheck) {
    for (const s of bet.selections || []) {
      if (s.fixtureId) {
        const raw = String(s.fixtureId).trim();
        const clean = cleanFixtureId(raw);
        if (raw) targetIds.add(raw);
        if (clean) {
          targetIds.add(clean);
          targetIds.add(`fs_${clean}`);
          targetIds.add(`mb_${clean}`);
          targetIds.add(`hist_${clean}`);
          targetIds.add(`scraped_${clean}`);
        }
      }
      for (const tok of extractTeamQueryTokens(s.homeTeam)) targetTeamTokens.add(tok);
      for (const tok of extractTeamQueryTokens(s.awayTeam)) targetTeamTokens.add(tok);
      const ms = parseDateMs(s.matchDate);
      if (ms > 0) {
        if (ms < minDateMs) minDateMs = ms;
        if (ms > maxDateMs) maxDateMs = ms;
      } else {
        hasMissingDate = true;
      }
    }
  }
  const useDateWindow = !hasMissingDate && Number.isFinite(minDateMs) && Number.isFinite(maxDateMs);
  const winStart = useDateWindow ? new Date(minDateMs - 4 * 86_400_000).toISOString().slice(0, 10) : '';
  const winEnd = useDateWindow ? new Date(maxDateMs + 4 * 86_400_000).toISOString().slice(0, 10) : '';
  const idList = Array.from(targetIds);
  const tokenList = Array.from(targetTeamTokens).slice(0, 24);
  const queryChunkedByIds = <T>(
    buildSql: (placeholders: string) => string,
    extraParams: any[] = []
  ): T[] => {
    if (idList.length === 0) return [];
    const out: T[] = [];
    const CHUNK = 350;
    for (let i = 0; i < idList.length; i += CHUNK) {
      const chunk = idList.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = sqliteDb.prepare(buildSql(placeholders)).all(...chunk, ...extraParams) as T[];
      out.push(...rows);
    }
    return out;
  };
  const buildTokenFilter = (colA: string, colB: string): { clause: string; params: string[] } | null => {
    if (tokenList.length === 0) return null;
    const parts: string[] = [];
    const params: string[] = [];
    for (const tok of tokenList) {
      const pat = `%${tok}%`;
      parts.push(`LOWER(${colA}) LIKE ?`, `LOWER(${colB}) LIKE ?`);
      params.push(pat, pat);
    }
    return { clause: `(${parts.join(' OR ')})`, params };
  };
  const dateSql = useDateWindow ? ' AND match_date >= ? AND match_date <= ?' : '';
  const dateParams = useDateWindow ? [winStart, winEnd] : [];

  // 1. historical_matches
  const histById = queryChunkedByIds<any>(
    (ph) => `SELECT id, div, match_date, home_team, away_team, fthg, ftag FROM historical_matches WHERE fthg IS NOT NULL AND ftag IS NOT NULL AND id IN (${ph})`
  );
  const histSeen = new Set<string>(histById.map((r) => String(r.id)));
  const histTok = buildTokenFilter('home_team', 'away_team');
  const histByTeam = histTok
    ? (sqliteDb
        .prepare(
          `SELECT id, div, match_date, home_team, away_team, fthg, ftag FROM historical_matches
           WHERE fthg IS NOT NULL AND ftag IS NOT NULL AND ${histTok.clause}${dateSql}
           ORDER BY match_date DESC LIMIT 500`
        )
        .all(...histTok.params, ...dateParams) as any[])
    : [];
  for (const r of [...histById, ...histByTeam.filter((x) => !histSeen.has(String(x.id)))]) {
    registerScoreEntry(
      [r.id],
      { home: Number(r.fthg), away: Number(r.ftag), isFinished: true, matchStatus: 'FINISHED' },
      r.home_team,
      r.away_team,
      r.match_date,
      undefined,
      { div: r.div, leagueName: resolveDisplayCompetitionName(r.div) }
    );
  }

  // 2. upcoming_fixtures
  const upById = queryChunkedByIds<any>(
    (ph) => `SELECT id, league, league_name, stage, match_date, timestamp, home_team, away_team, status, score_json FROM upcoming_fixtures WHERE (score_json IS NOT NULL OR status IN ('LIVE', 'FINISHED', 'CANCELLED', 'POSTPONED')) AND id IN (${ph})`
  );
  const upSeen = new Set<string>(upById.map((r) => String(r.id)));
  const upTok = buildTokenFilter('home_team', 'away_team');
  const upByTeam = upTok
    ? (sqliteDb
        .prepare(
          `SELECT id, league, league_name, stage, match_date, timestamp, home_team, away_team, status, score_json FROM upcoming_fixtures
           WHERE (score_json IS NOT NULL OR status IN ('LIVE', 'FINISHED', 'CANCELLED', 'POSTPONED')) AND ${upTok.clause}${dateSql}
           ORDER BY match_date DESC LIMIT 500`
        )
        .all(...upTok.params, ...dateParams) as any[])
    : [];
  for (const r of [...upById, ...upByTeam.filter((x) => !upSeen.has(String(x.id)))]) {
    const rawStatus = String(r.status || '').toUpperCase();
    const isFin = rawStatus === 'FINISHED' || rawStatus === 'FT' || ['3', '10', '11', '47', '48', '49'].includes(rawStatus);
    const isCanc = rawStatus === 'CANCELLED' || ['5', '36'].includes(rawStatus);
    const isPostp = rawStatus === 'POSTPONED' || ['4', '6', '37', '38'].includes(rawStatus);
    const isLive = rawStatus === 'LIVE' || rawStatus === '2';
    const parsedScore = safeJsonParse<{ home?: number; away?: number } | null>(r.score_json, null);
    const hasScore = Boolean(parsedScore && typeof parsedScore.home === 'number' && typeof parsedScore.away === 'number');
    if (!hasScore && !isCanc && !isPostp && !isLive) continue;

    registerScoreEntry(
      [r.id],
      {
        home: hasScore ? Number(parsedScore!.home) : undefined,
        away: hasScore ? Number(parsedScore!.away) : undefined,
        isFinished: isFin,
        matchStatus: isFin ? 'FINISHED' : isCanc ? 'CANCELLED' : isPostp ? 'POSTPONED' : isLive ? 'LIVE' : 'SCHEDULED',
      },
      r.home_team,
      r.away_team,
      r.match_date,
      r.timestamp ? Number(r.timestamp) : undefined,
      { div: r.league, leagueName: r.league_name, stage: r.stage }
    );
  }

  // 3. predictions
  const predById = queryChunkedByIds<any>(
    (ph) => `SELECT fixture_id, league, league_name, match_date, home_team, away_team, home_score, away_score, status, match_state FROM predictions WHERE ((home_score IS NOT NULL AND away_score IS NOT NULL) OR UPPER(status) IN ('LIVE', 'FINISHED', 'CANCELLED', 'POSTPONED') OR LOWER(match_state) = 'completed') AND fixture_id IN (${ph})`
  );
  const predSeen = new Set<string>(predById.map((r) => String(r.fixture_id)));
  const predTok = buildTokenFilter('home_team', 'away_team');
  const predByTeam = predTok
    ? (sqliteDb
        .prepare(
          `SELECT fixture_id, league, league_name, match_date, home_team, away_team, home_score, away_score, status, match_state FROM predictions
           WHERE ((home_score IS NOT NULL AND away_score IS NOT NULL) OR UPPER(status) IN ('LIVE', 'FINISHED', 'CANCELLED', 'POSTPONED') OR LOWER(match_state) = 'completed') AND ${predTok.clause}${dateSql}
           ORDER BY match_date DESC LIMIT 500`
        )
        .all(...predTok.params, ...dateParams) as any[])
    : [];
  const predRows = [...predById, ...predByTeam.filter((x) => !predSeen.has(String(x.fixture_id)))];
  const missingScorePredIds = predRows
    .filter((r) => r.home_score === null || r.home_score === undefined || r.away_score === null || r.away_score === undefined)
    .map((r) => String(r.fixture_id));
  const fallbackPredScores = new Map<string, { home: number; away: number }>();
  if (missingScorePredIds.length > 0) {
    for (let i = 0; i < missingScorePredIds.length; i += 200) {
      const chunk = missingScorePredIds.slice(i, i + 200);
      const ph = chunk.map(() => '?').join(', ');
      const blobRows = sqliteDb
        .prepare(`SELECT fixture_id, full_fixture_json FROM predictions WHERE fixture_id IN (${ph}) AND full_fixture_json IS NOT NULL`)
        .all(...chunk) as Array<{ fixture_id: string; full_fixture_json: string }>;
      for (const br of blobRows) {
        const parsedFix = safeJsonParse<Fixture | null>(br.full_fixture_json, null);
        if (parsedFix?.score && typeof parsedFix.score.home === 'number' && typeof parsedFix.score.away === 'number') {
          fallbackPredScores.set(String(br.fixture_id), { home: parsedFix.score.home, away: parsedFix.score.away });
        }
      }
    }
  }
  for (const r of predRows) {
    const rawStatus = String(r.status || '').toUpperCase();
    const isCompleted = String(r.match_state || '').toLowerCase() === 'completed';
    const isFin = rawStatus === 'FINISHED' || rawStatus === 'FT' || ['3', '10', '11', '47', '48', '49'].includes(rawStatus) || isCompleted;
    const isCanc = rawStatus === 'CANCELLED' || ['5', '36'].includes(rawStatus);
    const isPostp = rawStatus === 'POSTPONED' || ['4', '6', '37', '38'].includes(rawStatus);
    const isLive = !isFin && (rawStatus === 'LIVE' || rawStatus === '2');

    let hScore = r.home_score !== null && r.home_score !== undefined ? Number(r.home_score) : undefined;
    let aScore = r.away_score !== null && r.away_score !== undefined ? Number(r.away_score) : undefined;
    if (hScore === undefined || aScore === undefined) {
      const fb = fallbackPredScores.get(String(r.fixture_id));
      if (fb) {
        hScore = fb.home;
        aScore = fb.away;
      }
    }
    const hasScore = typeof hScore === 'number' && !Number.isNaN(hScore) && typeof aScore === 'number' && !Number.isNaN(aScore);
    if (!hasScore && !isCanc && !isPostp && !isLive) continue;

    registerScoreEntry(
      [r.fixture_id],
      {
        home: hasScore ? hScore : undefined,
        away: hasScore ? aScore : undefined,
        isFinished: isFin,
        matchStatus: isFin ? 'FINISHED' : isCanc ? 'CANCELLED' : isPostp ? 'POSTPONED' : isLive ? 'LIVE' : 'SCHEDULED',
      },
      r.home_team,
      r.away_team,
      r.match_date,
      undefined,
      { div: r.league, leagueName: r.league_name }
    );
  }

  // 4. flashscore_scraped_matches
  const scrapById = queryChunkedByIds<any>(
    (ph) => `SELECT match_id, stage, league_name, match_date, home_name, away_name, home_score, away_score, status FROM flashscore_scraped_matches WHERE ((home_score IS NOT NULL AND away_score IS NOT NULL) OR UPPER(status) IN ('LIVE', 'FINISHED', 'CANCELLED', 'POSTPONED')) AND match_id IN (${ph})`
  );
  const scrapSeen = new Set<string>(scrapById.map((r) => String(r.match_id)));
  const scrapTok = buildTokenFilter('home_name', 'away_name');
  const scrapByTeam = scrapTok
    ? (sqliteDb
        .prepare(
          `SELECT match_id, stage, league_name, match_date, home_name, away_name, home_score, away_score, status FROM flashscore_scraped_matches
           WHERE ((home_score IS NOT NULL AND away_score IS NOT NULL) OR UPPER(status) IN ('LIVE', 'FINISHED', 'CANCELLED', 'POSTPONED')) AND ${scrapTok.clause}${dateSql}
           ORDER BY match_date DESC LIMIT 500`
        )
        .all(...scrapTok.params, ...dateParams) as any[])
    : [];
  for (const r of [...scrapById, ...scrapByTeam.filter((x) => !scrapSeen.has(String(x.match_id)))]) {
    const rawStatus = String(r.status || '').toUpperCase();
    const isFin = rawStatus === 'FINISHED' || rawStatus === 'FT' || ['3', '10', '11', '47', '48', '49'].includes(rawStatus);
    const isCanc = rawStatus === 'CANCELLED' || ['5', '36'].includes(rawStatus);
    const isPostp = rawStatus === 'POSTPONED' || ['4', '6', '37', '38'].includes(rawStatus);
    const isLive = !isFin && (rawStatus === 'LIVE' || rawStatus === '2');
    const hasScore = r.home_score !== null && r.away_score !== null;
    if (!hasScore && !isCanc && !isPostp && !isLive) continue;

    registerScoreEntry(
      [r.match_id],
      {
        home: hasScore ? Number(r.home_score) : undefined,
        away: hasScore ? Number(r.away_score) : undefined,
        isFinished: isFin,
        matchStatus: isFin ? 'FINISHED' : isCanc ? 'CANCELLED' : isPostp ? 'POSTPONED' : isLive ? 'LIVE' : 'SCHEDULED',
      },
      r.home_name,
      r.away_name,
      r.match_date,
      undefined,
      { leagueName: r.league_name, stage: r.stage }
    );
  }

  // 5. Overlay liveScoresOverride
  if (Array.isArray(liveScoresOverride)) {
    for (const ls of liveScoresOverride) {
      if (!ls.fixtureId) continue;
      const cleanId = cleanFixtureId(ls.fixtureId);
      const rawStatus = String(ls.status || 'LIVE').toUpperCase();
      const isFin = rawStatus === 'FINISHED' || rawStatus === 'FT' || ['3', '10', '11', '47', '48', '49'].includes(rawStatus);
      const isCanc = rawStatus === 'CANCELLED' || ['5', '36'].includes(rawStatus);
      const isPostp = rawStatus === 'POSTPONED' || ['4', '6', '37', '38'].includes(rawStatus);
      const hasScore = typeof ls.homeScore === 'number' && !Number.isNaN(ls.homeScore) && typeof ls.awayScore === 'number' && !Number.isNaN(ls.awayScore);

      const existing = scoreMap.get(cleanId) || scoreMap.get(ls.fixtureId);
      if (!existing || !existing.isFinished || isFin || isCanc || isPostp) {
        registerScoreEntry(
          [ls.fixtureId, cleanId],
          {
            home: hasScore ? Number(ls.homeScore) : existing?.home,
            away: hasScore ? Number(ls.awayScore) : existing?.away,
            isFinished: isFin,
            matchStatus: isFin ? 'FINISHED' : isCanc ? 'CANCELLED' : isPostp ? 'POSTPONED' : 'LIVE',
            minute: !isFin && !isCanc && !isPostp && typeof ls.minute === 'number' ? ls.minute : undefined,
          },
          ls.homeTeam,
          ls.awayTeam,
          ls.matchDate
        );
      }
    }
  }

  const resolveScoreForSelection = (sel: BetSelection): ScoreMapEntry | undefined => {
    const cleanId = cleanFixtureId(sel.fixtureId);
    const directHit =
      scoreMap.get(cleanId) ||
      scoreMap.get(String(sel.fixtureId)) ||
      scoreMap.get(`fs_${cleanId}`);
    if (directHit && directHit.isFinished && typeof directHit.home === 'number' && typeof directHit.away === 'number') {
      return directHit;
    }

    const selComp: CompetitionContext = { leagueName: sel.leagueName };
    const hNorm = normTeam(sel.homeTeam, selComp);
    const aNorm = normTeam(sel.awayTeam, selComp);
    if (hNorm && aNorm) {
      const bucket = teamPairIndex.get(`${hNorm}__${aNorm}`);
      if (bucket && bucket.length > 0) {
        const selMs = parseDateMs(sel.matchDate, sel.timestamp);
        const candidates = selMs > 0
          ? bucket.filter((b) => b.dateMs === 0 || Math.abs(b.dateMs - selMs) <= 2 * 86_400_000)
          : bucket;
        const best = candidates.find((c) => c.entry.isFinished) || candidates[0];
        if (best && (!directHit || (!directHit.isFinished && best.entry.isFinished) || (typeof directHit.home !== 'number' && typeof best.entry.home === 'number'))) {
          return best.entry;
        }
      }
    }

    return directHit;
  };

  const updateStmt = sqliteDb.prepare(
    'UPDATE bets SET status = ?, total_odds = ?, potential_win = ?, selections_json = ?, evaluated_at = ?, updated_at = ? WHERE id = ?'
  );

  let updatedBetsCount = 0;

  const evalTx = sqliteDb.transaction((betsList: SlipBet[]) => {
    const now = new Date().toISOString();
    const nowMs = Date.now();
    for (const bet of betsList) {
      if (!Array.isArray(bet.selections) || bet.selections.length === 0) {
        continue;
      }

      const prevStatus = bet.status;
      const prevTotalOdds = bet.totalOdds;
      const prevPotentialWin = bet.potentialWin;
      const prevEvaluatedAt = bet.evaluatedAt || null;
      const prevSelectionsJson = JSON.stringify(bet.selections);

      let anyLost = false;
      let anyWon = false;
      let allEvaluated = true;
      let effectiveTotalOdds = 1;

      for (const sel of bet.selections) {
        const scoreInfo = resolveScoreForSelection(sel);

        if (!scoreInfo) {
          sel.status = sel.status || 'PENDING';
          sel.matchStatus = sel.matchStatus || 'SCHEDULED';
          if (sel.status === 'PENDING') {
            allEvaluated = false;
          } else if (sel.status === 'LOST') {
            anyLost = true;
          } else if (sel.status === 'WON') {
            anyWon = true;
          }
          effectiveTotalOdds *= sel.status === 'VOID' ? 1 : (Number(sel.odds) || 1);
          continue;
        }

        sel.matchStatus = scoreInfo.matchStatus;
        sel.minute = scoreInfo.matchStatus === 'LIVE' ? scoreInfo.minute : undefined;
        if (typeof scoreInfo.home === 'number' && typeof scoreInfo.away === 'number') {
          sel.score = { home: scoreInfo.home, away: scoreInfo.away };
        }

        if (scoreInfo.matchStatus === 'CANCELLED') {
          sel.status = 'VOID';
          effectiveTotalOdds *= 1;
          continue;
        }

        if (!scoreInfo.isFinished || typeof scoreInfo.home !== 'number' || typeof scoreInfo.away !== 'number') {
          if (!sel.status || sel.status === 'PENDING') {
            sel.status = 'PENDING';
            allEvaluated = false;
          } else if (sel.status === 'LOST') {
            anyLost = true;
          } else if (sel.status === 'WON') {
            anyWon = true;
          }
          effectiveTotalOdds *= sel.status === 'VOID' ? 1 : (Number(sel.odds) || 1);
          continue;
        }

        const res = evaluateBetSelection(sel, scoreInfo.home, scoreInfo.away);
        if (res === null) {
          if (!sel.status || sel.status === 'PENDING') {
            sel.status = 'PENDING';
            allEvaluated = false;
          } else if (sel.status === 'LOST') {
            anyLost = true;
          } else if (sel.status === 'WON') {
            anyWon = true;
          }
          effectiveTotalOdds *= sel.status === 'VOID' ? 1 : (Number(sel.odds) || 1);
        } else if (res === 'LOST') {
          sel.status = 'LOST';
          anyLost = true;
          effectiveTotalOdds *= Number(sel.odds) || 1;
        } else if (res === 'VOID') {
          sel.status = 'VOID';
          effectiveTotalOdds *= 1;
        } else {
          sel.status = 'WON';
          anyWon = true;
          effectiveTotalOdds *= Number(sel.odds) || 1;
        }
      }

      const nextSelectionsJson = JSON.stringify(bet.selections);
      const updatedTotalOdds = Number(effectiveTotalOdds.toFixed(2));
      const updatedPotentialWin = Number((bet.stake * updatedTotalOdds).toFixed(2));

      let nextStatus: 'PENDING' | 'WON' | 'LOST' | 'VOID' = bet.status || 'PENDING';
      let nextTotalOdds = bet.totalOdds;
      let nextPotentialWin = bet.potentialWin;
      let nextEvaluatedAt = prevEvaluatedAt;

      if (bet.status === 'LOST' || anyLost) {
        nextStatus = 'LOST';
        nextEvaluatedAt = prevEvaluatedAt || now;
      } else if (allEvaluated) {
        nextStatus = anyWon ? 'WON' : 'VOID';
        nextTotalOdds = updatedTotalOdds;
        nextPotentialWin = updatedPotentialWin;
        nextEvaluatedAt = prevEvaluatedAt || now;
      } else {
        nextStatus = 'PENDING';
        nextTotalOdds = updatedTotalOdds;
        nextPotentialWin = updatedPotentialWin;
      }

      if (
        nextStatus !== prevStatus ||
        nextTotalOdds !== prevTotalOdds ||
        nextPotentialWin !== prevPotentialWin ||
        nextSelectionsJson !== prevSelectionsJson ||
        nextEvaluatedAt !== prevEvaluatedAt
      ) {
        bet.status = nextStatus;
        bet.totalOdds = nextTotalOdds;
        bet.potentialWin = nextPotentialWin;
        bet.evaluatedAt = nextEvaluatedAt || undefined;
        updateStmt.run(
          nextStatus,
          nextTotalOdds,
          nextPotentialWin,
          nextSelectionsJson,
          nextEvaluatedAt,
          nowMs,
          bet.id
        );
        updatedBetsCount++;
      }
    }
  });

  evalTx(betsToCheck);
  if (updatedBetsCount > 0) {
    notifyDbMutation('bets');
  }
}
