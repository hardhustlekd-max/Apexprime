import React, { useEffect, useMemo, useState } from 'react';
import { Clock } from 'lucide-react';
import {
  cleanFixtureId,
  Fixture,
  HeadToHeadMeasurement,
  LeagueStandingTable,
  TeamFormMatch,
} from '../../core/types.js';
import { resolveFixtureAlignment } from '../../core/feedParser.js';
import { resolveDisplayCompetitionName } from '../../core/leagueMapper.js';
import {
  formatMatchDateTime,
  getFixtureKickoffMs,
  getUtcDateStr,
  normalizeDateStr,
} from '../../core/dateUtils.js';
import { useVisibilityPausedInterval } from '../../core/workspacePersistence.js';

export interface CachedMatchDetailEntry {
  detail: Fixture;
  h2h: HeadToHeadMeasurement | null;
  detailFetched?: boolean;
  h2hFetched?: boolean;
}

export const matchDetailMemoryCache = new Map<string, CachedMatchDetailEntry>();
export const matchStandingsMemoryCache = new Map<string, LeagueStandingTable>();

export function clearMatchDetailMemoryCache(): void {
  matchDetailMemoryCache.clear();
  matchStandingsMemoryCache.clear();
}

export function hasTeamFormData(h?: HeadToHeadMeasurement | null): boolean {
  return !!(
    h &&
    h.homeRecentMatches &&
    h.homeRecentMatches.length > 0 &&
    h.awayRecentMatches &&
    h.awayRecentMatches.length > 0
  );
}

export function hasCompleteTeamFormData(h?: HeadToHeadMeasurement | null): boolean {
  return !!(
    h &&
    (h.homeRecentMatches?.length ?? 0) >= 10 &&
    (h.awayRecentMatches?.length ?? 0) >= 10 &&
    (h.recentH2H?.length ?? 0) > 0
  );
}

export function hasAnyH2HData(h?: HeadToHeadMeasurement | null): boolean {
  return !!(
    h &&
    (h.matchesCount > 0 ||
      (h.homeRecentMatches && h.homeRecentMatches.length > 0) ||
      (h.awayRecentMatches && h.awayRecentMatches.length > 0) ||
      (h.recentH2H && h.recentH2H.length > 0))
  );
}

export function pickRicherH2H(
  primary?: HeadToHeadMeasurement | null,
  secondary?: HeadToHeadMeasurement | null
): HeadToHeadMeasurement | null {
  if (!hasAnyH2HData(primary)) return hasAnyH2HData(secondary) ? secondary! : null;
  if (!hasAnyH2HData(secondary)) return primary!;
  const p = primary!;
  const s = secondary!;
  const homeRecentMatches =
    (p.homeRecentMatches?.length ?? 0) >= (s.homeRecentMatches?.length ?? 0)
      ? p.homeRecentMatches
      : s.homeRecentMatches;
  const awayRecentMatches =
    (p.awayRecentMatches?.length ?? 0) >= (s.awayRecentMatches?.length ?? 0)
      ? p.awayRecentMatches
      : s.awayRecentMatches;
  const recentH2H =
    (p.recentH2H?.length ?? 0) >= (s.recentH2H?.length ?? 0) ? p.recentH2H : s.recentH2H;
  const useSecondaryStats = (p.matchesCount || 0) < (s.matchesCount || 0);
  return {
    ...(useSecondaryStats ? s : p),
    homeClub: p.homeClub || s.homeClub,
    awayClub: p.awayClub || s.awayClub,
    recentH2H,
    homeRecentMatches,
    awayRecentMatches,
  };
}

export function mergeRichFixture(
  base: Fixture,
  enriched?: Fixture | null,
  h2hOverride?: HeadToHeadMeasurement | null
): Fixture {
  const baseClean = cleanFixtureId(base.id);
  const enrichedClean = enriched?.id ? cleanFixtureId(enriched.id) : '';
  const isSameFixture = Boolean(
    enriched &&
      (enriched.id === base.id ||
        (baseClean && enrichedClean && baseClean === enrichedClean) ||
        (base.homeTeam &&
          base.awayTeam &&
          enriched.homeTeam &&
          enriched.awayTeam &&
          resolveFixtureAlignment(base.homeTeam, base.awayTeam, enriched.homeTeam, enriched.awayTeam).matched))
  );
  const useEnriched = isSameFixture ? enriched! : null;
  const baseH2H = base.measurements?.h2h || base.prediction?.measurements?.h2h || null;
  const enrichedH2H = useEnriched?.measurements?.h2h || useEnriched?.prediction?.measurements?.h2h || null;
  const mergedH2H = pickRicherH2H(h2hOverride, pickRicherH2H(enrichedH2H, baseH2H));

  return {
    ...base,
    ...(useEnriched || {}),
    id: base.id,
    status: base.status || useEnriched?.status || 'SCHEDULED',
    minute: base.minute !== undefined ? base.minute : useEnriched?.minute,
    score: base.score || useEnriched?.score,
    statistics: base.statistics?.length ? base.statistics : useEnriched?.statistics,
    information: base.information?.length ? base.information : useEnriched?.information,
    markets:
      (useEnriched?.markets?.length ?? 0) >= (base.markets?.length ?? 0)
        ? useEnriched?.markets || base.markets
        : base.markets,
    marketOdds:
      base.marketOdds?.provider === 'MELBET'
        ? base.marketOdds
        : useEnriched?.marketOdds?.provider === 'MELBET'
          ? useEnriched.marketOdds
          : base.marketOdds || useEnriched?.marketOdds,
    prediction:
      useEnriched?.prediction &&
      (!base.prediction ||
        (useEnriched.prediction.topCorrectScores?.length ?? 0) >=
          (base.prediction.topCorrectScores?.length ?? 0))
        ? useEnriched.prediction
        : base.prediction || useEnriched?.prediction,
    homeStats: useEnriched?.homeStats || base.homeStats,
    awayStats: useEnriched?.awayStats || base.awayStats,
    h2hMatches:
      (mergedH2H?.recentH2H?.length ? mergedH2H.recentH2H : undefined) ||
      (useEnriched?.h2hMatches?.length ? useEnriched.h2hMatches : undefined) ||
      base.h2hMatches,
    measurements: mergedH2H
      ? {
          ...(base.measurements || {}),
          ...(useEnriched?.measurements || {}),
          h2h: mergedH2H,
        }
      : useEnriched?.measurements || base.measurements,
  };
}

export function buildStandingsCacheKey(f: Fixture): string {
  const targetLeague = f.league || f.leagueName || 'ALL';
  return [
    targetLeague,
    f.leagueUrl || '',
    f.leagueName || '',
    f.homeTeam || '',
    f.awayTeam || '',
  ].join('|');
}

export type DetailTab = 'PREDICTIONS' | 'OVERVIEW' | 'H2H' | 'STATS' | 'TEAMS' | 'STANDINGS' | 'TACTICS';
export type MarketCategoryFilter =
  | 'ALL'
  | 'MAIN'
  | 'TOTALS'
  | 'COMBOS'
  | 'TEAM'
  | 'SPECIALS';
export type ComboSubFilter = 'ALL' | 'WIN_GOALS' | 'DC_GOALS' | 'BTTS_COMBOS';

export const MARKET_CATEGORY_META: Array<{ id: Exclude<MarketCategoryFilter, 'ALL'>; label: string }> = [
  { id: 'MAIN', label: 'Main' },
  { id: 'TOTALS', label: 'Totals' },
  { id: 'COMBOS', label: 'Combos' },
  { id: 'TEAM', label: 'Team Goals' },
  { id: 'SPECIALS', label: 'Specials' },
];

export const COMBO_SUBFILTER_META: Array<{ id: ComboSubFilter; label: string }> = [
  { id: 'ALL', label: 'All' },
  { id: 'WIN_GOALS', label: 'Win & Goals' },
  { id: 'DC_GOALS', label: 'DC & Goals' },
  { id: 'BTTS_COMBOS', label: 'BTTS Combos' },
];

export function getComboSubGroup(key: string): Exclude<ComboSubFilter, 'ALL'> {
  if (key.includes('BTTS')) return 'BTTS_COMBOS';
  if (key.startsWith('COMBO_1X_') || key.startsWith('COMBO_X2_') || key.startsWith('COMBO_12_')) return 'DC_GOALS';
  return 'WIN_GOALS';
}

export interface TeamLeagueGroup {
  competition: string;
  isCurrentLeague: boolean;
  matches: TeamFormMatch[];
  wins: number;
  draws: number;
  losses: number;
  goalsFor: number;
  goalsAgainst: number;
}

export function normalizeCompetitionTag(rawComp?: string | null): string {
  const raw = String(rawComp || '').trim();
  if (!raw) return 'Other Competitions';
  const low = raw.toLowerCase();
  if (low === 'league' || low === 'flashscore' || low === 'melbet' || low === 'unknown' || low === 'all') {
    return 'Other Competitions';
  }
  const resolved = resolveDisplayCompetitionName(raw, raw);
  return resolved === 'League' ? 'Other Competitions' : resolved;
}

export function isSameFixtureCompetition(
  competitionLabel: string,
  fixtureLeagueName?: string | null,
  fixtureLeagueCode?: string | null,
  fixtureStage?: string | null
): boolean {
  if (!competitionLabel || competitionLabel === 'Other Competitions') return false;
  const targetName = resolveDisplayCompetitionName(
    fixtureLeagueCode,
    fixtureLeagueName || fixtureStage
  ).toLowerCase();
  const compLow = competitionLabel.toLowerCase();
  if (!targetName || targetName === 'league') return false;
  if (compLow === targetName) return true;
  if (compLow.length >= 4 && targetName.length >= 4) {
    return targetName.includes(compLow) || compLow.includes(targetName);
  }
  return false;
}

export function groupRecentMatchesByLeague(
  matches: TeamFormMatch[],
  fixtureLeagueName?: string | null,
  fixtureLeagueCode?: string | null,
  fixtureStage?: string | null
): TeamLeagueGroup[] {
  const map = new Map<string, TeamLeagueGroup>();
  for (const m of matches) {
    const comp = normalizeCompetitionTag(m.competition);
    let group = map.get(comp);
    if (!group) {
      group = {
        competition: comp,
        isCurrentLeague: isSameFixtureCompetition(comp, fixtureLeagueName, fixtureLeagueCode, fixtureStage),
        matches: [],
        wins: 0,
        draws: 0,
        losses: 0,
        goalsFor: 0,
        goalsAgainst: 0,
      };
      map.set(comp, group);
    }
    group.matches.push(m);
    if (m.result === 'W') group.wins += 1;
    else if (m.result === 'D') group.draws += 1;
    else group.losses += 1;
    group.goalsFor += Number(m.goalsFor) || 0;
    group.goalsAgainst += Number(m.goalsAgainst) || 0;
  }

  return Array.from(map.values()).sort((a, b) => {
    if (a.isCurrentLeague !== b.isCurrentLeague) return a.isCurrentLeague ? -1 : 1;
    if (b.matches.length !== a.matches.length) return b.matches.length - a.matches.length;
    if (a.competition === 'Other Competitions') return 1;
    if (b.competition === 'Other Competitions') return -1;
    return a.competition.localeCompare(b.competition);
  });
}

export const MARKET_KEY_SORT_ORDER: Record<string, number> = {
  HOME_WIN: 1,
  DRAW: 2,
  AWAY_WIN: 3,
  BTTS_YES: 1,
  BTTS_NO: 2,
  DOUBLE_CHANCE_1X: 1,
  DOUBLE_CHANCE_12: 2,
  DOUBLE_CHANCE_X2: 3,
  DNB_HOME: 1,
  DNB_AWAY: 2,
  OVER_15: 1,
  UNDER_15: 2,
  OVER_25: 3,
  UNDER_25: 4,
  OVER_35: 5,
  UNDER_35: 6,
  OVER_45: 7,
  UNDER_45: 8,
  HOME_OVER_15: 1,
  HOME_UNDER_15: 2,
  HOME_OVER_25: 3,
  HOME_UNDER_25: 4,
  AWAY_OVER_15: 5,
  AWAY_UNDER_15: 6,
  AWAY_OVER_25: 7,
  AWAY_UNDER_25: 8,
  HOME_CLEAN_SHEET: 9,
  AWAY_CLEAN_SHEET: 10,
  HANDICAP_HOME_MINUS_1: 1,
  HANDICAP_AWAY_MINUS_1: 2,
  MULTIGOALS_1_3: 3,
  MULTIGOALS_2_4: 4,
  MULTIGOALS_2_5: 5,
};

export function getMarketSectionInfo(key: string): {
  sectionId: string;
  sectionTitle: string;
  sectionOrder: number;
  columnsClass: string;
  category: Exclude<MarketCategoryFilter, 'ALL'>;
} {
  if (key === 'HOME_WIN' || key === 'DRAW' || key === 'AWAY_WIN') {
    return { sectionId: '1x2', sectionTitle: '1X2', sectionOrder: 1, columnsClass: 'grid-cols-3', category: 'MAIN' };
  }
  if (key.startsWith('BTTS_')) {
    return { sectionId: 'btts', sectionTitle: 'Both Teams to Score', sectionOrder: 2, columnsClass: 'grid-cols-2', category: 'MAIN' };
  }
  if (key.startsWith('DOUBLE_CHANCE_')) {
    return { sectionId: 'double-chance', sectionTitle: 'Double Chance', sectionOrder: 3, columnsClass: 'grid-cols-2', category: 'MAIN' };
  }
  if (key.startsWith('DNB_')) {
    return { sectionId: 'dnb', sectionTitle: 'Draw No Bet', sectionOrder: 4, columnsClass: 'grid-cols-2', category: 'MAIN' };
  }
  if (key.startsWith('OVER_') || key.startsWith('UNDER_')) {
    return { sectionId: 'totals', sectionTitle: 'Goals Over/Under', sectionOrder: 5, columnsClass: 'grid-cols-2', category: 'TOTALS' };
  }
  if (key.startsWith('COMBO_') || key === 'HOME_WIN_TO_NIL' || key === 'AWAY_WIN_TO_NIL') {
    return { sectionId: 'combos', sectionTitle: 'Combos', sectionOrder: 6, columnsClass: 'grid-cols-1 sm:grid-cols-2', category: 'COMBOS' };
  }
  if (key.startsWith('HOME_') || key.startsWith('AWAY_')) {
    return { sectionId: 'team', sectionTitle: 'Team Goals & Clean Sheets', sectionOrder: 7, columnsClass: 'grid-cols-2', category: 'TEAM' };
  }
  if (key.startsWith('MULTIGOALS_')) {
    return { sectionId: 'specials-goals', sectionTitle: 'Multi-Goals', sectionOrder: 8, columnsClass: 'grid-cols-2', category: 'SPECIALS' };
  }
  return { sectionId: 'specials', sectionTitle: 'Handicaps & Specials', sectionOrder: 9, columnsClass: 'grid-cols-2', category: 'SPECIALS' };
}

export function formatSportsbookMarketLabel(key: string, fullName: string): string {
  switch (key) {
    case 'HOME_WIN': return '1';
    case 'DRAW': return 'X';
    case 'AWAY_WIN': return '2';
    case 'BTTS_YES': return 'Yes';
    case 'BTTS_NO': return 'No';
    case 'DOUBLE_CHANCE_1X': return '1X';
    case 'DOUBLE_CHANCE_12': return '12';
    case 'DOUBLE_CHANCE_X2': return 'X2';
    case 'DNB_HOME': return '1 (DNB)';
    case 'DNB_AWAY': return '2 (DNB)';
    case 'OVER_15': return 'Over 1.5';
    case 'UNDER_15': return 'Under 1.5';
    case 'OVER_25': return 'Over 2.5';
    case 'UNDER_25': return 'Under 2.5';
    case 'OVER_35': return 'Over 3.5';
    case 'UNDER_35': return 'Under 3.5';
    case 'OVER_45': return 'Over 4.5';
    case 'UNDER_45': return 'Under 4.5';
    case 'MULTIGOALS_1_3': return '1 - 3 Goals';
    case 'MULTIGOALS_2_4': return '2 - 4 Goals';
    case 'MULTIGOALS_2_5': return '2 - 5 Goals';
    default:
      return fullName.replace(/\s+Goals$/i, '').replace(/^Multi-Goals:\s*/i, '');
  }
}

export const MatchStartCountdown: React.FC<{
  matchDate: string;
  kickOffTime: string;
  timestamp?: number | string;
  status?: Fixture['status'];
}> = React.memo(({ matchDate, kickOffTime, timestamp, status }) => {
  const formatted = useMemo(
    () => formatMatchDateTime(matchDate, kickOffTime, timestamp),
    [matchDate, kickOffTime, timestamp]
  );

  const kickoffMs = useMemo(
    () => getFixtureKickoffMs({ matchDate, kickOffTime, timestamp }),
    [matchDate, kickOffTime, timestamp]
  );

  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const { isTodayMatch, remainingMs, shouldTick } = useMemo(() => {
    const nowDate = new Date(nowMs);
    const localTodayStr = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, '0')}-${String(nowDate.getDate()).padStart(2, '0')}`;
    const utcTodayStr = getUtcDateStr(0, nowDate);
    const todayMatch =
      formatted.dateStr === localTodayStr ||
      (Boolean(matchDate) && normalizeDateStr(matchDate) === utcTodayStr);

    const diffMs = kickoffMs !== null ? kickoffMs - nowMs : -1;
    const isTerminal =
      status === 'LIVE' ||
      status === 'FINISHED' ||
      status === 'POSTPONED' ||
      status === 'CANCELLED';

    return {
      isTodayMatch: todayMatch,
      remainingMs: diffMs,
      shouldTick: todayMatch && !isTerminal && kickoffMs !== null && diffMs > 0 && diffMs < 86_400_000,
    };
  }, [formatted.dateStr, kickoffMs, matchDate, nowMs, status]);

  useEffect(() => {
    setNowMs(Date.now());
  }, [matchDate, kickOffTime, timestamp]);

  useVisibilityPausedInterval(
    () => {
      setNowMs(Date.now());
    },
    1000,
    shouldTick
  );

  const countdownLabel = useMemo(() => {
    if (!isTodayMatch || kickoffMs === null) return null;
    if (remainingMs > 0 && remainingMs < 86_400_000) {
      const totalSec = Math.max(0, Math.floor(remainingMs / 1000));
      const hours = Math.floor(totalSec / 3600);
      const mins = Math.floor((totalSec % 3600) / 60);
      const secs = totalSec % 60;
      return hours > 0
        ? `${String(hours).padStart(2, '0')}h ${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`
        : `${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
    }
    return null;
  }, [isTodayMatch, kickoffMs, remainingMs]);

  const isScheduledAtKickoff =
    isTodayMatch &&
    kickoffMs !== null &&
    remainingMs <= 0 &&
    remainingMs > -10_800_000 &&
    status !== 'LIVE' &&
    status !== 'FINISHED' &&
    status !== 'POSTPONED' &&
    status !== 'CANCELLED';

  return (
    <div className="flex flex-col items-center mt-1 gap-1">
      <span className="text-2xs font-medium text-theme-sub uppercase tracking-[0.06em] tabular-nums">
        {formatted.timeStr}
      </span>
      {countdownLabel ? (
        <span
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-2xs font-semibold bg-theme-primary-subtle text-theme-primary border border-theme-accent tabular-nums whitespace-nowrap"
          title="Time until kickoff"
        >
          <Clock className="w-3 h-3 shrink-0" />
          <span>Starts in {countdownLabel}</span>
        </span>
      ) : isScheduledAtKickoff ? (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-2xs font-semibold bg-amber-500/12 text-theme-warning border border-amber-500/30 tabular-nums whitespace-nowrap">
          <Clock className="w-3 h-3 shrink-0" />
          <span>Kickoff</span>
        </span>
      ) : null}
    </div>
  );
});
