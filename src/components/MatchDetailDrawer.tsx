import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Clock, History, Target, Trophy, Copy, Check, ShieldCheck, TrendingUp } from 'lucide-react';
import { cleanFixtureId, Fixture, HeadToHeadMeasurement, LeagueStandingEntry, LeagueStandingTable, MarketOption, BetSelection, TeamFormMatch } from '../core/types.js';
import { TacticalAnalysis } from './TacticalAnalysis.js';
import { parseDynamicStatistics, StatCategoryGroup } from '../core/statisticsParser.js';
import { EngineService } from '../services/engineService.js';
import { LeagueStandings } from './LeagueStandings.js';
import { getProbValue } from '../core/formatters.js';
import { teamMatchScore, resolveFixtureAlignment, resolveTeamSide } from '../core/feedParser.js';
import { resolveDisplayCompetitionName } from '../core/leagueMapper.js';
import { formatMatchDateTime, getFixtureKickoffMs, getUtcDateStr, normalizeDateStr } from '../core/dateUtils.js';
import {
  usePersistedState,
  useRestoredContainerScroll,
  useVisibilityPausedInterval,
} from '../core/workspacePersistence.js';
import {
  isLeagueFavorited,
  toggleFavoriteLeague,
  useFavoriteLeagues,
} from '../core/favoriteLeagues.js';
import { isDisallowedMarketKey, resolveDisplayMarketOdds } from '../core/marketEvaluator.js';
import { isAboveMinRecommendationOdds } from '../core/oddsMath.js';
import {
  Badge,
  Card,
  EmptyState,
  FavoriteStarButton,
  SectionHeader,
  SegmentedTabs,
  SegmentedTabItem,
  StatTile,
  TeamAvatar,
  TeamName,
} from './ui/index.js';
import {
  formatLeagueRuleBadge,
  resolveTierRuleFallback,
} from '../core/leagueRules.js';
import { EloTrendChartCard } from './EloTrendChartCard.js';
import { computeTeamEloTrend } from '../core/eloTrend.js';

export interface MatchDetailViewProps {
  fixture: Fixture | null;
  onClose?: () => void;
  isPanel?: boolean;
  onAddSelection?: (selection: BetSelection) => void;
  selectedSelections?: BetSelection[];
  isLoadDataEnabled?: boolean;
}

interface CachedMatchDetailEntry {
  detail: Fixture;
  h2h: HeadToHeadMeasurement | null;
  detailFetched?: boolean;
  h2hFetched?: boolean;
}

const matchDetailMemoryCache = new Map<string, CachedMatchDetailEntry>();
const matchStandingsMemoryCache = new Map<string, LeagueStandingTable>();

export function clearMatchDetailMemoryCache(): void {
  matchDetailMemoryCache.clear();
  matchStandingsMemoryCache.clear();
}

function hasTeamFormData(h?: HeadToHeadMeasurement | null): boolean {
  return !!(
    h &&
    h.homeRecentMatches &&
    h.homeRecentMatches.length > 0 &&
    h.awayRecentMatches &&
    h.awayRecentMatches.length > 0
  );
}

function hasCompleteTeamFormData(h?: HeadToHeadMeasurement | null): boolean {
  return !!(
    h &&
    (h.homeRecentMatches?.length ?? 0) >= 10 &&
    (h.awayRecentMatches?.length ?? 0) >= 10 &&
    (h.recentH2H?.length ?? 0) > 0
  );
}

function hasAnyH2HData(h?: HeadToHeadMeasurement | null): boolean {
  return !!(
    h &&
    (h.matchesCount > 0 ||
      (h.homeRecentMatches && h.homeRecentMatches.length > 0) ||
      (h.awayRecentMatches && h.awayRecentMatches.length > 0) ||
      (h.recentH2H && h.recentH2H.length > 0))
  );
}

function pickRicherH2H(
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

function mergeRichFixture(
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

function buildStandingsCacheKey(f: Fixture): string {
  const targetLeague = f.league || f.leagueName || 'ALL';
  return [
    targetLeague,
    f.leagueUrl || '',
    f.leagueName || '',
    f.homeTeam || '',
    f.awayTeam || '',
  ].join('|');
}

type DetailTab = 'PREDICTIONS' | 'OVERVIEW' | 'H2H' | 'STATS' | 'TEAMS' | 'STANDINGS' | 'TACTICS';
type MarketCategoryFilter =
  | 'ALL'
  | 'MAIN'
  | 'TOTALS'
  | 'COMBOS'
  | 'TEAM'
  | 'SPECIALS';
type ComboSubFilter = 'ALL' | 'WIN_GOALS' | 'DC_GOALS' | 'BTTS_COMBOS';

const MARKET_CATEGORY_META: Array<{ id: Exclude<MarketCategoryFilter, 'ALL'>; label: string }> = [
  { id: 'MAIN', label: 'Main' },
  { id: 'TOTALS', label: 'Totals' },
  { id: 'COMBOS', label: 'Combos' },
  { id: 'TEAM', label: 'Team Goals' },
  { id: 'SPECIALS', label: 'Specials' },
];

const COMBO_SUBFILTER_META: Array<{ id: ComboSubFilter; label: string }> = [
  { id: 'ALL', label: 'All' },
  { id: 'WIN_GOALS', label: 'Win & Goals' },
  { id: 'DC_GOALS', label: 'DC & Goals' },
  { id: 'BTTS_COMBOS', label: 'BTTS Combos' },
];

function getComboSubGroup(key: string): Exclude<ComboSubFilter, 'ALL'> {
  if (key.includes('BTTS')) return 'BTTS_COMBOS';
  if (key.startsWith('COMBO_1X_') || key.startsWith('COMBO_X2_') || key.startsWith('COMBO_12_')) return 'DC_GOALS';
  return 'WIN_GOALS';
}

interface TeamLeagueGroup {
  competition: string;
  isCurrentLeague: boolean;
  matches: TeamFormMatch[];
  wins: number;
  draws: number;
  losses: number;
  goalsFor: number;
  goalsAgainst: number;
}

function normalizeCompetitionTag(rawComp?: string | null): string {
  const raw = String(rawComp || '').trim();
  if (!raw) return 'Other Competitions';
  const low = raw.toLowerCase();
  if (low === 'league' || low === 'flashscore' || low === 'melbet' || low === 'unknown' || low === 'all') {
    return 'Other Competitions';
  }
  const resolved = resolveDisplayCompetitionName(raw, raw);
  return resolved === 'League' ? 'Other Competitions' : resolved;
}

function isSameFixtureCompetition(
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

function groupRecentMatchesByLeague(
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

const MARKET_KEY_SORT_ORDER: Record<string, number> = {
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

function getMarketSectionInfo(key: string): {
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

function formatSportsbookMarketLabel(key: string, fullName: string): string {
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

const MatchStartCountdown: React.FC<{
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

export const MatchDetailView: React.FC<MatchDetailViewProps> = React.memo(({
  fixture,
  onClose,
  isPanel = false,
  onAddSelection,
  selectedSelections = [],
  isLoadDataEnabled = true,
}) => {
  const safeFixture = useMemo(() => {
    if (!fixture) return null;
    return fixture;
  }, [fixture]);

  if (!fixture || !safeFixture) {
    if (isPanel) {
      return (
        <div className="h-full w-full flex flex-col items-center justify-center p-6 text-center text-theme-sub bg-transparent select-none">
          <Target className="w-5 h-5 text-theme-primary mb-2" />
          <h4 className="font-semibold text-lg text-theme-main tracking-[-0.015em]">Select a Match</h4>
        </div>
      );
    }
    return null;
  }

  return (
    <MatchDetailDrawerContent
      fixture={safeFixture}
      onClose={onClose}
      isPanel={isPanel}
      onAddSelection={onAddSelection}
      selectedSelections={selectedSelections}
      isLoadDataEnabled={isLoadDataEnabled}
    />
  );
});

export const MatchDetailDrawer: React.FC<{
  fixture: Fixture | null;
  onClose: () => void;
  onAddSelection?: (selection: BetSelection) => void;
  selectedSelections?: BetSelection[];
  isLoadDataEnabled?: boolean;
  zIndex?: number;
  isTopLayer?: boolean;
}> = React.memo(({
  fixture,
  onClose,
  onAddSelection,
  selectedSelections = [],
  isLoadDataEnabled = true,
  zIndex = 100,
  isTopLayer = true,
}) => {
  const lastFixtureRef = React.useRef(fixture);
  useEffect(() => {
    if (fixture) lastFixtureRef.current = fixture;
  }, [fixture]);

  useEffect(() => {
    if (!fixture) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isTopLayer) onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [fixture, onClose, isTopLayer]);

  const displayFixture = fixture || lastFixtureRef.current;
  if (!displayFixture) return null;

  const drawerNode = (
    <div
      style={{ zIndex }}
      className="fixed inset-0 flex items-center justify-center sm:p-4 pointer-events-auto"
    >
      <div
        className="absolute inset-0 bg-theme-overlay cursor-pointer popup-backdrop-enter"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${displayFixture.homeTeam} vs ${displayFixture.awayTeam} details`}
        className="relative z-10 w-full h-[100dvh] sm:h-auto sm:max-h-[88dvh] sm:max-w-2xl rounded-none sm:rounded-3xl sm:border sm:border-theme-subdued sm:shadow-theme-md bg-theme-glass flex flex-col overflow-hidden pointer-events-auto sheet-slide-enter"
      >
        <MatchDetailView
          fixture={displayFixture}
          onClose={onClose}
          isPanel={false}
          onAddSelection={onAddSelection}
          selectedSelections={selectedSelections}
          isLoadDataEnabled={isLoadDataEnabled}
        />
      </div>
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(drawerNode, document.body);
  }
  return drawerNode;
});

const MatchDetailDrawerContent: React.FC<{
  fixture: Fixture;
  onClose?: () => void;
  isPanel?: boolean;
  onAddSelection?: (selection: BetSelection) => void;
  selectedSelections?: BetSelection[];
  isLoadDataEnabled?: boolean;
}> = ({
  fixture,
  onClose,
  isPanel = false,
  onAddSelection,
  selectedSelections = [],
  isLoadDataEnabled = true,
}) => {
  const handleAddBet = (marketKey: string, marketName: string, odds?: number) => {
    if (!odds || odds <= 1.0) return;
    onAddSelection?.({
      fixtureId: fixture.id,
      homeTeam: fixture.homeTeam,
      awayTeam: fixture.awayTeam,
      leagueName: fixture.leagueName,
      marketKey,
      marketName,
      odds,
      matchDate: fixture.matchDate,
      kickOffTime: fixture.kickOffTime,
      timestamp: fixture.timestamp,
      score: fixture.score,
    });
  };

  const favorites = useFavoriteLeagues();
  const isSel = (marketKey: string) =>
    selectedSelections.some((s) => s.fixtureId === fixture.id && s.marketKey === marketKey);
  const [activeTab, setActiveTab] = usePersistedState<DetailTab>('matchDetail.activeTab', 'PREDICTIONS');
  const [statFilterGroup] = useState<StatCategoryGroup>('ALL');
  const [marketCategoryFilter, setMarketCategoryFilter] = usePersistedState<MarketCategoryFilter>(
    'matchDetail.marketCategoryFilter',
    'ALL'
  );
  const [collapsedMarketSections, setCollapsedMarketSections] = usePersistedState<Record<string, boolean>>(
    'matchDetail.collapsedMarketSections',
    {}
  );
  const [comboSubFilter, setComboSubFilter] = usePersistedState<ComboSubFilter>(
    'matchDetail.comboSubFilter',
    'ALL'
  );
  const [teamMatchesViewMode, setTeamMatchesViewMode] = usePersistedState<'LIST' | 'BY_LEAGUE'>(
    'matchDetail.teamMatchesViewMode',
    'LIST'
  );
  const [homeTeamLeagueFilter, setHomeTeamLeagueFilter] = useState<string>('ALL');
  const [awayTeamLeagueFilter, setAwayTeamLeagueFilter] = useState<string>('ALL');
  const [h2hLeagueFilter, setH2HLeagueFilter] = useState<string>('ALL');
  const detailScrollRef = useRef<HTMLDivElement>(null);
  useRestoredContainerScroll(
    isPanel ? 'matchDetailPanel' : 'matchDetailMobile',
    detailScrollRef,
    true
  );

  const cachedEntry = fixture.id ? matchDetailMemoryCache.get(fixture.id) : undefined;
  const initialMergedFixture = mergeRichFixture(fixture, cachedEntry?.detail, cachedEntry?.h2h);
  const initialStandingsKey = buildStandingsCacheKey(initialMergedFixture);
  const initialCachedStandings = matchStandingsMemoryCache.get(initialStandingsKey) || null;

  const [enrichedFixture, setEnrichedFixture] = useState<Fixture>(initialMergedFixture);
  const [, setIsParsing] = useState<boolean>(false);

  const getOddsForMarket = useCallback(
    (marketKey: string, probability: number): { odds: number; isMelbet: boolean } =>
      resolveDisplayMarketOdds(marketKey, probability, enrichedFixture.marketOdds),
    [enrichedFixture.marketOdds]
  );

  const initialH2H = pickRicherH2H(
    cachedEntry?.h2h,
    initialMergedFixture.measurements?.h2h || initialMergedFixture.prediction?.measurements?.h2h || null
  );

  const hasInitialAnyH2H = hasAnyH2HData(initialH2H);
  const hasInitialTeamForm = hasTeamFormData(initialH2H);

  const [scrapedH2H, setScrapedH2H] = useState<HeadToHeadMeasurement | null>(hasInitialAnyH2H ? initialH2H : null);
  const [isLoadingH2H, setIsLoadingH2H] = useState<boolean>(isLoadDataEnabled && !hasInitialTeamForm && !cachedEntry?.h2hFetched);
  const [standingsTable, setStandingsTable] = useState<LeagueStandingTable | null>(initialCachedStandings);
  const [isLoadingStandings, setIsLoadingStandings] = useState<boolean>(isLoadDataEnabled && !initialCachedStandings);
  const [copiedKey, setCopiedKey] = useState<'HOME' | 'AWAY' | 'MATCHUP' | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enrichedFixtureRef = useRef<Fixture>(enrichedFixture);
  enrichedFixtureRef.current = enrichedFixture;
  const scrapedH2HRef = useRef<HeadToHeadMeasurement | null>(scrapedH2H);
  scrapedH2HRef.current = scrapedH2H;

  const prevFixtureIdRef = useRef<string>(fixture.id);
  useEffect(() => {
    setCopiedKey(null);
    if (prevFixtureIdRef.current !== fixture.id) {
      prevFixtureIdRef.current = fixture.id;
      setMarketCategoryFilter('ALL');
      setCollapsedMarketSections({});
      setComboSubFilter('ALL');
      setHomeTeamLeagueFilter('ALL');
      setAwayTeamLeagueFilter('ALL');
      setH2HLeagueFilter('ALL');
    }
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, [fixture.id, setMarketCategoryFilter, setCollapsedMarketSections, setComboSubFilter]);

  const handleCopyText = useCallback(async (text: string, key: 'HOME' | 'AWAY' | 'MATCHUP') => {
    const value = text.trim();
    if (!value) return;
    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value);
        copied = true;
      }
    } catch {
      copied = false;
    }

    if (!copied && typeof document !== 'undefined') {
      try {
        const ta = document.createElement('textarea');
        ta.value = value;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {}
    }

    if (copied) {
      setCopiedKey(key);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1500);
    }
  }, []);

  useEffect(() => {
    let isCancelled = false;

    const cached = fixture.id ? matchDetailMemoryCache.get(fixture.id) : undefined;
    const activeSameIdDetail =
      enrichedFixtureRef.current?.id === fixture.id ? enrichedFixtureRef.current : null;
    const activeSameIdH2H =
      enrichedFixtureRef.current?.id === fixture.id ? scrapedH2HRef.current : null;

    const baseline = mergeRichFixture(
      fixture,
      cached?.detail || activeSameIdDetail,
      pickRicherH2H(cached?.h2h, activeSameIdH2H)
    );
    const baselineH2H = pickRicherH2H(
      pickRicherH2H(cached?.h2h, activeSameIdH2H),
      baseline.measurements?.h2h || baseline.prediction?.measurements?.h2h || null
    );

    const hasAnyInitial = hasAnyH2HData(baselineH2H);
    const hasTeamForm = hasTeamFormData(baselineH2H);
    const hasCompleteForm = hasCompleteTeamFormData(baselineH2H);

    setEnrichedFixture(baseline);
    setScrapedH2H(hasAnyInitial ? baselineH2H : null);
    setIsLoadingH2H(isLoadDataEnabled && !hasTeamForm && !cached?.h2hFetched);

    if (!isLoadDataEnabled || !fixture.id) {
      setIsParsing(false);
      setIsLoadingH2H(false);
      return;
    }

    const needsDetailFetch =
      !cached?.detailFetched &&
      (!baseline.statistics?.length ||
        !baseline.information?.length ||
        !baseline.prediction ||
        !baseline.markets?.length ||
        !baseline.prediction?.topCorrectScores?.length ||
        !baseline.marketOdds ||
        baseline.marketOdds.provider !== 'MELBET');

    const needsH2HFetch = !hasCompleteForm && !cached?.h2hFetched;

    if (!needsDetailFetch && !needsH2HFetch) {
      setIsParsing(false);
      setIsLoadingH2H(false);
      matchDetailMemoryCache.set(fixture.id, {
        detail: baseline,
        h2h: baselineH2H,
        detailFetched: cached?.detailFetched ?? true,
        h2hFetched: cached?.h2hFetched ?? true,
      });
      return;
    }

    async function loadDetailsAndH2H() {
      const detailTask = needsDetailFetch
        ? (async () => {
            setIsParsing(true);
            try {
              const detail = await EngineService.getMatchDetail(fixture.id);
              if (!isCancelled) {
                const existing = matchDetailMemoryCache.get(fixture.id);
                if (detail) {
                  const detailH2H = detail.measurements?.h2h || detail.prediction?.measurements?.h2h;
                  const nextMerged = mergeRichFixture(
                    enrichedFixtureRef.current?.id === fixture.id ? enrichedFixtureRef.current : baseline,
                    detail,
                    detailH2H
                  );
                  const nextH2H = pickRicherH2H(detailH2H, existing?.h2h || scrapedH2HRef.current);
                  matchDetailMemoryCache.set(fixture.id, {
                    detail: nextMerged,
                    h2h: nextH2H,
                    detailFetched: true,
                    h2hFetched: existing?.h2hFetched,
                  });
                  setEnrichedFixture(nextMerged);
                  if (hasAnyH2HData(nextH2H)) {
                    setScrapedH2H((prev) => pickRicherH2H(prev, nextH2H));
                    if (hasTeamFormData(nextH2H)) {
                      setIsLoadingH2H(false);
                    }
                  }
                } else {
                  matchDetailMemoryCache.set(fixture.id, {
                    detail: existing?.detail || baseline,
                    h2h: existing?.h2h || baselineH2H,
                    detailFetched: true,
                    h2hFetched: existing?.h2hFetched,
                  });
                }
              }
            } catch (err) {
              console.warn('[MatchDetail] Detail fetch failed:', err);
            } finally {
              if (!isCancelled) setIsParsing(false);
            }
          })()
        : Promise.resolve();

      const h2hTask = needsH2HFetch
        ? (async () => {
            try {
              const data = await EngineService.getMatchHeadToHead(
                fixture.id,
                fixture.homeTeam,
                fixture.awayTeam
              );
              if (!isCancelled) {
                const existing = matchDetailMemoryCache.get(fixture.id);
                if (hasAnyH2HData(data)) {
                  const merged = pickRicherH2H(
                    data,
                    existing?.h2h ||
                      (enrichedFixtureRef.current?.id === fixture.id
                        ? enrichedFixtureRef.current.measurements?.h2h
                        : baselineH2H)
                  );
                  const nextDetail = mergeRichFixture(
                    enrichedFixtureRef.current?.id === fixture.id ? enrichedFixtureRef.current : baseline,
                    existing?.detail,
                    merged
                  );
                  matchDetailMemoryCache.set(fixture.id, {
                    detail: nextDetail,
                    h2h: merged,
                    detailFetched: existing?.detailFetched,
                    h2hFetched: true,
                  });
                  setScrapedH2H((prev) => pickRicherH2H(data, prev));
                  setEnrichedFixture(nextDetail);
                } else {
                  matchDetailMemoryCache.set(fixture.id, {
                    detail: existing?.detail || baseline,
                    h2h: existing?.h2h || baselineH2H,
                    detailFetched: existing?.detailFetched,
                    h2hFetched: true,
                  });
                }
              }
            } catch (err) {
              console.warn('Unable to load live H2H:', err);
            } finally {
              if (!isCancelled) {
                setIsLoadingH2H(false);
              }
            }
          })()
        : Promise.resolve();

      await Promise.allSettled([detailTask, h2hTask]);
      if (!isCancelled) {
        setIsLoadingH2H(false);
      }
    }

    void loadDetailsAndH2H();

    return () => {
      isCancelled = true;
    };
  }, [isLoadDataEnabled, fixture.id, fixture.homeTeam, fixture.awayTeam]);

  // Synchronize live status, score, minute, and prediction updates from parent fixture updates
  useEffect(() => {
    setEnrichedFixture((prev) => {
      const statusChanged = fixture.status && fixture.status !== prev.status;
      const minuteChanged = fixture.minute !== undefined && fixture.minute !== prev.minute;
      const scoreChanged =
        fixture.score &&
        (fixture.score.home !== prev.score?.home || fixture.score.away !== prev.score?.away);
      const predArrived = Boolean(fixture.prediction && !prev.prediction);
      const marketsArrived = Boolean((fixture.markets?.length ?? 0) > (prev.markets?.length ?? 0));
      const oddsArrived = Boolean(fixture.marketOdds?.provider === 'MELBET' && prev.marketOdds?.provider !== 'MELBET');

      if (!statusChanged && !minuteChanged && !scoreChanged && !predArrived && !marketsArrived && !oddsArrived) {
        return prev;
      }

      const next = {
        ...prev,
        status: fixture.status || prev.status,
        minute: fixture.minute !== undefined ? fixture.minute : prev.minute,
        score: fixture.score || prev.score,
        prediction: prev.prediction || fixture.prediction,
        mostLikelyOutcome: prev.mostLikelyOutcome || fixture.mostLikelyOutcome,
        markets: (prev.markets?.length ?? 0) >= (fixture.markets?.length ?? 0) ? prev.markets : fixture.markets,
        marketOdds: prev.marketOdds?.provider === 'MELBET' ? prev.marketOdds : fixture.marketOdds || prev.marketOdds,
      };
      if (next.id) {
        const existing = matchDetailMemoryCache.get(next.id);
        if (existing) {
          matchDetailMemoryCache.set(next.id, { ...existing, detail: next });
        }
      }
      return next;
    });
  }, [fixture.status, fixture.minute, fixture.score?.home, fixture.score?.away, fixture.prediction, fixture.markets, fixture.marketOdds]);

  const lastStandingsReqKeyRef = useRef<string>('');

  useEffect(() => {
    if (!isLoadDataEnabled) {
      lastStandingsReqKeyRef.current = '';
      setStandingsTable(null);
      setIsLoadingStandings(false);
      return;
    }

    const targetLeague = enrichedFixture.league || enrichedFixture.leagueName || 'ALL';
    const standingsCacheKey = buildStandingsCacheKey(enrichedFixture);
    const reqKey = `${fixture.id}|${standingsCacheKey}`;

    const cachedStandings = matchStandingsMemoryCache.get(standingsCacheKey);
    if (cachedStandings) {
      lastStandingsReqKeyRef.current = reqKey;
      setStandingsTable(cachedStandings);
      setIsLoadingStandings(false);
      return;
    }

    if (lastStandingsReqKeyRef.current === reqKey) {
      return;
    }
    lastStandingsReqKeyRef.current = reqKey;

    let isCancelled = false;

    async function loadFixtureStandings() {
      try {
        setIsLoadingStandings(true);
        const data = await EngineService.getLeagueStandings(targetLeague, {
          leagueUrl: enrichedFixture.leagueUrl,
          leagueName: enrichedFixture.leagueName,
          homeTeam: enrichedFixture.homeTeam,
          awayTeam: enrichedFixture.awayTeam,
        });
        if (!isCancelled) {
          const validData = data && Array.isArray(data.table) && data.table.length > 0 ? data : null;
          if (validData) {
            matchStandingsMemoryCache.set(standingsCacheKey, validData);
          }
          setStandingsTable(validData);
        }
      } catch {
        if (!isCancelled) {
          setStandingsTable(null);
        }
      } finally {
        if (!isCancelled) {
          setIsLoadingStandings(false);
        }
      }
    }

    void loadFixtureStandings();

    return () => {
      isCancelled = true;
    };
  }, [
    isLoadDataEnabled,
    fixture.id,
    enrichedFixture.league,
    enrichedFixture.leagueUrl,
    enrichedFixture.leagueName,
    enrichedFixture.homeTeam,
    enrichedFixture.awayTeam,
  ]);

  const currentFixture = enrichedFixture;
  const pred = currentFixture.prediction || null;
  const homeStats = currentFixture.homeStats;
  const awayStats = currentFixture.awayStats;

  const { homeStandingInfo, awayStandingInfo } = useMemo(() => {
    const empty = {
      homeStandingInfo: null as { entry: LeagueStandingEntry; totalTeams: number; groupName?: string } | null,
      awayStandingInfo: null as { entry: LeagueStandingEntry; totalTeams: number; groupName?: string } | null,
    };
    if (!standingsTable) return empty;
    const groups =
      Array.isArray(standingsTable.groups) && standingsTable.groups.length > 0
        ? standingsTable.groups
        : Array.isArray(standingsTable.table) && standingsTable.table.length > 0
        ? [{ name: 'Standings', table: standingsTable.table }]
        : [];
    if (groups.length === 0) return empty;

    const findTeam = (teamName: string) => {
      let bestScore = 0;
      let bestRes: { entry: LeagueStandingEntry; totalTeams: number; groupName?: string } | null = null;
      for (const grp of groups) {
        for (const e of grp.table) {
          const s = teamMatchScore(teamName, e.teamName);
          if (s > bestScore) {
            bestScore = s;
            bestRes = {
              entry: e,
              totalTeams: grp.table.length,
              groupName: grp.name && grp.name !== 'Standings' ? grp.name : undefined,
            };
          }
        }
      }
      return bestScore > 0 ? bestRes : null;
    };

    return {
      homeStandingInfo: findTeam(fixture.homeTeam),
      awayStandingInfo: findTeam(fixture.awayTeam),
    };
  }, [standingsTable, fixture.homeTeam, fixture.awayTeam]);

  const allMarketsList = useMemo(() => {
    if (!currentFixture.markets || currentFixture.markets.length === 0) return [];
    const dedupedByKey = new Map<string, MarketOption>();
    for (const market of currentFixture.markets) {
      if (isDisallowedMarketKey(market.key) || market.key === 'DOUBLE_CHANCE_12') continue;
      const existing = dedupedByKey.get(market.key);
      if (!existing || market.probability > existing.probability) {
        dedupedByKey.set(market.key, market);
      }
    }
    return Array.from(dedupedByKey.values()).map((market) => {
      const info = getMarketSectionInfo(market.key);
      return {
        groupName: info.sectionTitle,
        ...info,
        ...market,
      };
    });
  }, [currentFixture.markets]);

  const availableMarketTabs = useMemo<SegmentedTabItem<MarketCategoryFilter>[]>(() => {
    const counts: Record<Exclude<MarketCategoryFilter, 'ALL'>, number> = {
      MAIN: 0,
      TOTALS: 0,
      COMBOS: 0,
      TEAM: 0,
      SPECIALS: 0,
    };

    for (const m of allMarketsList) {
      counts[m.category] += 1;
    }
    if (pred?.topCorrectScores && pred.topCorrectScores.length > 0) {
      counts.SPECIALS += Math.min(6, pred.topCorrectScores.length);
    }

    const totalCount =
      allMarketsList.length + (pred?.topCorrectScores ? Math.min(6, pred.topCorrectScores.length) : 0);

    const tabs: SegmentedTabItem<MarketCategoryFilter>[] = [
      { id: 'ALL', label: 'All', count: totalCount },
    ];

    for (const meta of MARKET_CATEGORY_META) {
      if (counts[meta.id] > 0) {
        tabs.push({
          id: meta.id,
          label: meta.label,
          count: counts[meta.id],
        });
      }
    }

    return tabs;
  }, [allMarketsList, pred?.topCorrectScores]);

  useEffect(() => {
    if (marketCategoryFilter !== 'ALL' && !availableMarketTabs.some((t) => t.id === marketCategoryFilter)) {
      setMarketCategoryFilter('ALL');
    }
  }, [availableMarketTabs, marketCategoryFilter]);

  const bestMarketsPerGroup = useMemo(() => {
    if (allMarketsList.length === 0) return [];
    const groups: Record<string, (typeof allMarketsList)[number]> = {};
    allMarketsList.forEach((market) => {
      if (['UNDER_45', 'HOME_UNDER_25', 'AWAY_UNDER_25'].includes(market.key)) {
        return;
      }
      let group = '';
      if (['HOME_WIN', 'DRAW', 'AWAY_WIN'].includes(market.key)) group = '1X2';
      else if (market.key.startsWith('DOUBLE_CHANCE')) group = 'Double Chance';
      else if (market.key.startsWith('DNB')) group = 'Draw No Bet';
      else if (['OVER_25', 'UNDER_25'].includes(market.key)) group = 'Goals O/U 2.5';
      else if (market.key.startsWith('BTTS')) group = 'BTTS';
      else if (market.category === 'COMBOS') group = 'Combos';
      else if (market.key === 'HOME_OVER_15' || market.key === 'AWAY_OVER_15' || market.key === 'HOME_CLEAN_SHEET' || market.key === 'AWAY_CLEAN_SHEET') group = 'Team Markets';
      else if (market.key === 'MULTIGOALS_1_3' || market.key === 'MULTIGOALS_2_4') group = 'Multi-Goals';
      if (group && (!groups[group] || market.probability > groups[group].probability)) {
        groups[group] = market;
      }
    });
    return Object.entries(groups).map(([groupName, market]) => ({ ...market, groupName }));
  }, [allMarketsList]);

  const recommendedPick = useMemo(() => {
    const passesDetailMinOdds = (key: string, probability: number, marketOdds?: number) => {
      const { odds, isMelbet } = getOddsForMarket(key, probability);
      return isAboveMinRecommendationOdds(probability, isMelbet ? odds : marketOdds);
    };

    if (
      currentFixture.highestPick?.key &&
      passesDetailMinOdds(currentFixture.highestPick.key, currentFixture.highestPick.probability)
    ) {
      const ml = currentFixture.mostLikelyOutcome || pred?.mostLikelyOutcome;
      return {
        key: currentFixture.highestPick.key,
        label: currentFixture.highestPick.label,
        probability: currentFixture.highestPick.probability,
        probabilityPercent: currentFixture.highestPick.probabilityPercent,
        probabilityFormatted: currentFixture.highestPick.probabilityFormatted,
        convictionTier: ml?.convictionTier,
        convictionScore: ml?.convictionScore,
        selectionReason: ml?.selectionReason,
      };
    }
    const ml = currentFixture.mostLikelyOutcome || pred?.mostLikelyOutcome;
    if (ml?.marketKey && !isDisallowedMarketKey(ml.marketKey)) {
      const matchedMarket = allMarketsList.find((m) => m.key === ml.marketKey);
      const resolvedProb = matchedMarket?.probability ?? ml.probability;
      if (passesDetailMinOdds(ml.marketKey, resolvedProb, matchedMarket?.marketOdds)) {
        const pct = getProbValue(resolvedProb, 1);
        return {
          key: ml.marketKey,
          label: matchedMarket?.name || ml.selection,
          probability: resolvedProb,
          probabilityPercent: pct,
          probabilityFormatted: `${pct.toFixed(1)}%`,
          convictionTier: ml.convictionTier,
          convictionScore: ml.convictionScore,
          selectionReason: ml.selectionReason,
        };
      }
    }
    if (bestMarketsPerGroup.length > 0) {
      const sorted = bestMarketsPerGroup
        .filter((m) => passesDetailMinOdds(m.key, m.probability, m.marketOdds))
        .slice()
        .sort((a, b) => b.probability - a.probability);
      const top = sorted[0];
      if (top) {
        const pct = getProbValue(top.probability, 1);
        return {
          key: top.key,
          label: top.name,
          probability: top.probability,
          probabilityPercent: pct,
          probabilityFormatted: `${pct.toFixed(1)}%`,
          convictionTier: undefined,
          convictionScore: undefined,
          selectionReason: undefined,
        };
      }
    }
    if (
      currentFixture.authoritativePick &&
      passesDetailMinOdds(currentFixture.authoritativePick.key, currentFixture.authoritativePick.probability)
    ) {
      return {
        ...currentFixture.authoritativePick,
        convictionTier: undefined,
        convictionScore: undefined,
        selectionReason: undefined,
      };
    }
    return null;
  }, [bestMarketsPerGroup, currentFixture.mostLikelyOutcome, pred?.mostLikelyOutcome, currentFixture.highestPick, currentFixture.authoritativePick, allMarketsList, getOddsForMarket]);

  const rawH2H: HeadToHeadMeasurement = useMemo(() => (
    scrapedH2H ||
    enrichedFixture.measurements?.h2h ||
    pred?.measurements?.h2h || {
      matchesCount: enrichedFixture.h2hMatches?.length || 0,
      homeWins: 0,
      draws: 0,
      awayWins: 0,
      homeGoalsAvg: 0,
      awayGoalsAvg: 0,
      h2hMultiplierHome: 1.0,
      h2hMultiplierAway: 1.0,
      recentH2H: enrichedFixture.h2hMatches || [],
      homeClub: fixture.homeTeam,
      awayClub: fixture.awayTeam,
      homeRecentMatches: [],
      awayRecentMatches: [],
    }
  ), [scrapedH2H, enrichedFixture.measurements?.h2h, enrichedFixture.h2hMatches, pred?.measurements?.h2h, fixture.homeTeam, fixture.awayTeam]);

  const isSwappedH2H = useMemo(() => {
    if (!rawH2H.homeClub && !rawH2H.awayClub) return false;
    if (rawH2H.homeClub && rawH2H.awayClub) {
      const alignment = resolveFixtureAlignment(fixture.homeTeam, fixture.awayTeam, rawH2H.homeClub, rawH2H.awayClub);
      if (alignment.matched) return !alignment.isHomeFixture;
    }
    if (rawH2H.homeClub) {
      return resolveTeamSide(rawH2H.homeClub, fixture.homeTeam, fixture.awayTeam) === 'AWAY';
    }
    if (rawH2H.awayClub) {
      return resolveTeamSide(rawH2H.awayClub, fixture.homeTeam, fixture.awayTeam) === 'HOME';
    }
    return false;
  }, [rawH2H.homeClub, rawH2H.awayClub, fixture.homeTeam, fixture.awayTeam]);

  const h2h: HeadToHeadMeasurement = useMemo(() => {
    if (!isSwappedH2H) return rawH2H;
    return {
      ...rawH2H,
      homeClub: rawH2H.awayClub || fixture.homeTeam,
      awayClub: rawH2H.homeClub || fixture.awayTeam,
      homeWins: rawH2H.awayWins,
      awayWins: rawH2H.homeWins,
      homeGoalsAvg: rawH2H.awayGoalsAvg,
      awayGoalsAvg: rawH2H.homeGoalsAvg,
      h2hMultiplierHome: rawH2H.h2hMultiplierAway,
      h2hMultiplierAway: rawH2H.h2hMultiplierHome,
      homeRecentMatches: rawH2H.awayRecentMatches || [],
      awayRecentMatches: rawH2H.homeRecentMatches || [],
    };
  }, [rawH2H, isSwappedH2H, fixture.homeTeam, fixture.awayTeam]);

  const homeRecentMatchesList = useMemo(() => {
    const fromH2H = h2h.homeRecentMatches || [];
    const fromStats = homeStats?.recentMatches || [];
    return fromH2H.length >= fromStats.length ? fromH2H : fromStats;
  }, [h2h.homeRecentMatches, homeStats?.recentMatches]);

  const awayRecentMatchesList = useMemo(() => {
    const fromH2H = h2h.awayRecentMatches || [];
    const fromStats = awayStats?.recentMatches || [];
    return fromH2H.length >= fromStats.length ? fromH2H : fromStats;
  }, [h2h.awayRecentMatches, awayStats?.recentMatches]);

  const resolvedHomeElo = pred?.eloRatings?.homeElo ?? homeStats?.eloRating ?? 1500;
  const resolvedAwayElo = pred?.eloRatings?.awayElo ?? awayStats?.eloRating ?? 1500;

  const homeEloTrend = useMemo(() => {
    if (pred?.eloRatings?.homeEloTrend && pred.eloRatings.homeEloTrend.length > 0) {
      return pred.eloRatings.homeEloTrend;
    }
    const sourceMatches = homeRecentMatchesList.length > 0 ? homeRecentMatchesList : homeStats?.recentMatches;
    return computeTeamEloTrend(resolvedHomeElo, sourceMatches, {
      limit: 5,
      volatilityCoefficient: pred?.volatilityContext?.volatilityCoefficient ?? 1.0,
    });
  }, [
    pred?.eloRatings?.homeEloTrend,
    pred?.volatilityContext?.volatilityCoefficient,
    resolvedHomeElo,
    homeRecentMatchesList,
    homeStats?.recentMatches,
  ]);

  const awayEloTrend = useMemo(() => {
    if (pred?.eloRatings?.awayEloTrend && pred.eloRatings.awayEloTrend.length > 0) {
      return pred.eloRatings.awayEloTrend;
    }
    const sourceMatches = awayRecentMatchesList.length > 0 ? awayRecentMatchesList : awayStats?.recentMatches;
    return computeTeamEloTrend(resolvedAwayElo, sourceMatches, {
      limit: 5,
      volatilityCoefficient: pred?.volatilityContext?.volatilityCoefficient ?? 1.0,
    });
  }, [
    pred?.eloRatings?.awayEloTrend,
    pred?.volatilityContext?.volatilityCoefficient,
    resolvedAwayElo,
    awayRecentMatchesList,
    awayStats?.recentMatches,
  ]);

  const homeRecentFormList = useMemo(() => {
    if (homeRecentMatchesList.length > 0) {
      return homeRecentMatchesList.map((m) => m.result);
    }
    return homeStats?.recentForm || [];
  }, [homeRecentMatchesList, homeStats?.recentForm]);

  const awayRecentFormList = useMemo(() => {
    if (awayRecentMatchesList.length > 0) {
      return awayRecentMatchesList.map((m) => m.result);
    }
    return awayStats?.recentForm || [];
  }, [awayRecentMatchesList, awayStats?.recentForm]);

  const homeGoalsScored = useMemo(() => {
    return homeRecentMatchesList.reduce((acc, m) => acc + m.goalsFor, 0);
  }, [homeRecentMatchesList]);

  const homeGoalsConceded = useMemo(() => {
    return homeRecentMatchesList.reduce((acc, m) => acc + m.goalsAgainst, 0);
  }, [homeRecentMatchesList]);

  const awayGoalsScored = useMemo(() => {
    return awayRecentMatchesList.reduce((acc, m) => acc + m.goalsFor, 0);
  }, [awayRecentMatchesList]);

  const awayGoalsConceded = useMemo(() => {
    return awayRecentMatchesList.reduce((acc, m) => acc + m.goalsAgainst, 0);
  }, [awayRecentMatchesList]);

  const rawStatistics = useMemo(() => {
    return enrichedFixture.statistics || fixture.statistics || [];
  }, [enrichedFixture.statistics, fixture.statistics]);

  const parsedStatsSummary = useMemo(() => {
    return parseDynamicStatistics(rawStatistics);
  }, [rawStatistics]);

  const _filteredStatItems = useMemo(() => {
    if (statFilterGroup === 'ALL') return parsedStatsSummary.items;
    return parsedStatsSummary.items.filter((item) => item.group === statFilterGroup);
  }, [parsedStatsSummary, statFilterGroup]);

  void _filteredStatItems;

  const homeWinPct = pred ? getProbValue(pred.homeWinProb, 1) : 0;
  const drawPct = pred ? getProbValue(pred.drawProb, 1) : 0;
  const awayWinPct = pred ? getProbValue(pred.awayWinProb, 1) : 0;
  const over25Pct = pred ? getProbValue(pred.over25Prob, 1) : 0;
  const bttsPct = pred ? getProbValue(pred.bttsProb, 1) : 0;

  const tabItems = [
    { id: 'PREDICTIONS' as DetailTab, label: 'Preds' },
    { id: 'OVERVIEW' as DetailTab, label: 'Overview' },
    { id: 'H2H' as DetailTab, label: 'H2H' },
    { id: 'TEAMS' as DetailTab, label: 'Teams' },
    { id: 'STANDINGS' as DetailTab, label: 'Table' },
    { id: 'TACTICS' as DetailTab, label: 'Tactics' },
  ];

  const panelContainer = (
    <div className="bg-transparent text-theme-main flex flex-col overflow-hidden select-none h-full w-full rounded-none font-sans">
      {/* Flat Minimal Header Band */}
      <div
        className={`bg-theme-card-elevated border-b border-theme-subdued px-3 sm:px-3.5 pb-1.5 shrink-0 ${
          isPanel ? 'pt-1.5' : 'pt-[calc(env(safe-area-inset-top)+0.25rem)] sm:pt-2'
        }`}
      >
        <div className={!isPanel ? 'max-w-2xl mx-auto w-full' : ''}>
        <div className="min-h-[2rem] flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="w-8 h-8 -ml-1 rounded-xl hover:bg-theme-subtle text-theme-main transition-colors cursor-pointer flex items-center justify-center shrink-0 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                aria-label="Back to matches"
                title="Back"
              >
                <ArrowLeft className="w-4 h-4 stroke-[2.25]" />
              </button>
            )}
            <div className="flex items-center gap-1.5 min-w-0 flex-nowrap overflow-x-auto no-scrollbar text-xs text-theme-sub">
              <span className="font-medium text-theme-main truncate whitespace-nowrap">
                {fixture.stage || fixture.leagueName}
              </span>
              <span aria-hidden="true" className="text-theme-dim shrink-0">·</span>
              <span className="tabular-nums font-normal text-theme-sub shrink-0">
                {formatMatchDateTime(fixture.matchDate, fixture.kickOffTime, fixture.timestamp).dateStr}
              </span>
            </div>
            <FavoriteStarButton
              size="xs"
              isFavorite={isLeagueFavorited(
                fixture.league,
                fixture.leagueName || fixture.stage,
                favorites
              )}
              label={fixture.leagueName || fixture.stage}
              onToggle={() =>
                toggleFavoriteLeague({
                  code: fixture.league,
                  name: fixture.leagueName || fixture.stage,
                })
              }
            />
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {(pred?.standingsContext?.home || pred?.standingsContext?.away) && (
              <Badge
                variant="default"
                size="xs"
                title={`${pred.standingsContext.groupName ? `${pred.standingsContext.groupName} · ` : ''}${fixture.homeTeam}: ${pred.standingsContext.home ? `#${pred.standingsContext.home.rank}/${pred.standingsContext.home.totalTeams} (${pred.standingsContext.home.ppg.toFixed(2)} ppg)` : '-'} vs ${fixture.awayTeam}: ${pred.standingsContext.away ? `#${pred.standingsContext.away.rank}/${pred.standingsContext.away.totalTeams} (${pred.standingsContext.away.ppg.toFixed(2)} ppg)` : '-'}`}
              >
                <span>
                  {pred.standingsContext.home ? `#${pred.standingsContext.home.rank}` : '#-'}
                  {' vs '}
                  {pred.standingsContext.away ? `#${pred.standingsContext.away.rank}` : '#-'}
                </span>
              </Badge>
            )}
            <button
              type="button"
              onClick={() => void handleCopyText(`${fixture.homeTeam} vs ${fixture.awayTeam}`, 'MATCHUP')}
              title={`Copy "${fixture.homeTeam} vs ${fixture.awayTeam}"`}
              aria-label="Copy both team names"
              className="w-7 h-7 rounded-lg hover:bg-theme-subtle text-theme-sub hover:text-theme-main transition-colors cursor-pointer flex items-center justify-center shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
            >
              {copiedKey === 'MATCHUP' ? (
                <Check className="w-3.5 h-3.5 text-theme-success stroke-[2.25]" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
            </button>
          </div>
        </div>

        {/* Hero Scoreboard (unboxed directly inside header band) */}
        <div className="mt-1 py-0.5 flex items-center justify-between gap-2">
          <div className="flex flex-col items-center gap-0.5 min-w-0 flex-1">
            <TeamAvatar src={fixture.homeBadge} name={fixture.homeTeam} size="sm" />
            <div className="inline-flex items-center justify-center gap-1 max-w-full min-w-0">
              <TeamName
                name={fixture.homeTeam}
                badge={fixture.homeBadge}
                leagueCode={fixture.league}
                leagueName={fixture.leagueName || fixture.stage}
                fixtureId={fixture.id}
                className="text-sm sm:text-base font-semibold text-theme-main truncate tracking-[-0.01em]"
              />
              <button
                type="button"
                onClick={() => void handleCopyText(fixture.homeTeam, 'HOME')}
                title={`Copy ${fixture.homeTeam}`}
                aria-label={`Copy ${fixture.homeTeam}`}
                className="w-[1.125rem] h-[1.125rem] rounded-md text-theme-dim hover:text-theme-main hover:bg-theme-subtle transition-colors cursor-pointer inline-flex items-center justify-center shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
              >
                {copiedKey === 'HOME' ? (
                  <Check className="w-3 h-3 text-theme-success stroke-[2.25]" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
              </button>
            </div>
            {pred && (
              <span className="text-xs font-semibold tabular-nums text-theme-primary">
                {homeWinPct}%
              </span>
            )}
          </div>

          <div className="flex flex-col items-center shrink-0 px-1.5">
            <span className={`text-lg sm:text-xl leading-none font-bold tabular-nums tracking-[-0.025em] ${
              (currentFixture.status || fixture.status) === 'LIVE' ? 'text-theme-live' : 'text-theme-main'
            }`}>
              {(currentFixture.score || fixture.score) ? `${(currentFixture.score || fixture.score)!.home} - ${(currentFixture.score || fixture.score)!.away}` : 'VS'}
            </span>
            {(currentFixture.status || fixture.status) === 'LIVE' ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-bold bg-rose-500/15 text-theme-danger mt-1 tabular-nums whitespace-nowrap">
                <span className="w-1.5 h-1.5 rounded-full bg-theme-live animate-pulse" />
                <span>{(currentFixture.minute ?? fixture.minute) ? `${currentFixture.minute ?? fixture.minute}'` : 'LIVE'}</span>
              </span>
            ) : (currentFixture.status || fixture.status) === 'FINISHED' ? (
              <span className="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-bold bg-emerald-500/12 text-theme-success mt-1 tabular-nums whitespace-nowrap">
                FT
              </span>
            ) : (currentFixture.status || fixture.status) === 'POSTPONED' ? (
              <span className="inline-flex items-center px-2 py-0.5 rounded-md text-2xs font-semibold bg-amber-500/12 text-theme-warning mt-1 uppercase tracking-[0.04em] whitespace-nowrap">
                Postponed
              </span>
            ) : (currentFixture.status || fixture.status) === 'CANCELLED' ? (
              <span className="inline-flex items-center px-2 py-0.5 rounded-md text-2xs font-semibold bg-rose-500/12 text-theme-danger mt-1 uppercase tracking-[0.04em] whitespace-nowrap">
                Cancelled
              </span>
            ) : (
              <MatchStartCountdown
                matchDate={currentFixture.matchDate || fixture.matchDate}
                kickOffTime={currentFixture.kickOffTime || fixture.kickOffTime}
                timestamp={currentFixture.timestamp ?? fixture.timestamp}
                status={currentFixture.status || fixture.status}
              />
            )}
          </div>

          <div className="flex flex-col items-center gap-0.5 min-w-0 flex-1">
            <TeamAvatar src={fixture.awayBadge} name={fixture.awayTeam} size="sm" />
            <div className="inline-flex items-center justify-center gap-1 max-w-full min-w-0">
              <TeamName
                name={fixture.awayTeam}
                badge={fixture.awayBadge}
                leagueCode={fixture.league}
                leagueName={fixture.leagueName || fixture.stage}
                fixtureId={fixture.id}
                className="text-sm sm:text-base font-semibold text-theme-main truncate tracking-[-0.01em]"
              />
              <button
                type="button"
                onClick={() => void handleCopyText(fixture.awayTeam, 'AWAY')}
                title={`Copy ${fixture.awayTeam}`}
                aria-label={`Copy ${fixture.awayTeam}`}
                className="w-[1.125rem] h-[1.125rem] rounded-md text-theme-dim hover:text-theme-main hover:bg-theme-subtle transition-colors cursor-pointer inline-flex items-center justify-center shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
              >
                {copiedKey === 'AWAY' ? (
                  <Check className="w-3 h-3 text-theme-success stroke-[2.25]" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
              </button>
            </div>
            {pred && (
              <span className="text-xs font-semibold tabular-nums text-theme-info">
                {awayWinPct}%
              </span>
            )}
          </div>
        </div>

        <div className="mt-1">
          <SegmentedTabs<DetailTab>
            items={tabItems}
            value={activeTab}
            onChange={(val) => setActiveTab(val)}
            variant="subtle"
            size="xs"
            fullWidth
            ariaLabel="Match inspection tabs"
          />
        </div>
        </div>
      </div>

      {/* Scrollable Content Body */}
      <div
        ref={detailScrollRef}
        className={`overflow-y-auto overscroll-contain flex-1 min-h-0 min-w-0 ${
          isPanel ? 'p-2.5' : 'p-2.5 sm:p-3.5 pb-[calc(env(safe-area-inset-bottom)+1rem)]'
        }`}
      >
        <div className={!isPanel ? 'max-w-2xl mx-auto w-full space-y-2.5' : 'space-y-2.5'}>
        {/* TAB 1: OVERVIEW */}
        {activeTab === 'OVERVIEW' && (
          <div className="space-y-2.5">
            {pred ? (
              <>
                {(() => {
                  const homeXgNum = Number(pred.homeXG ?? 0);
                  const awayXgNum = Number(pred.awayXG ?? 0);
                  const totalXg =
                    Number.isFinite(homeXgNum) && Number.isFinite(awayXgNum) ? homeXgNum + awayXgNum : 0;
                  const homeXgShare = totalXg > 0 ? Math.max(8, Math.min(92, (homeXgNum / totalXg) * 100)) : 50;

                  const totalProb = homeWinPct + drawPct + awayWinPct;
                  const homeBarPct = totalProb > 0 ? (homeWinPct / totalProb) * 100 : 33.3;
                  const drawBarPct = totalProb > 0 ? (drawPct / totalProb) * 100 : 33.4;
                  const awayBarPct = totalProb > 0 ? Math.max(0, 100 - homeBarPct - drawBarPct) : 33.3;

                  const topScores = pred.topCorrectScores ? pred.topCorrectScores.slice(0, 3) : [];
                  const topScoresGridCls =
                    topScores.length === 1 ? 'grid-cols-1' : topScores.length === 2 ? 'grid-cols-2' : 'grid-cols-3';

                  const homeStrengthVal = pred.teamStrength?.homeStrengthRating ?? null;
                  const awayStrengthVal = pred.teamStrength?.awayStrengthRating ?? null;
                  const strengthSum =
                    homeStrengthVal !== null && awayStrengthVal !== null ? homeStrengthVal + awayStrengthVal : 0;
                  const homeStrengthShare =
                    strengthSum > 0 ? Math.max(10, Math.min(90, (homeStrengthVal! / strengthSum) * 100)) : 50;

                  const homeEloVal = pred.eloRatings?.homeElo ?? null;
                  const awayEloVal = pred.eloRatings?.awayElo ?? null;
                  const eloDiff = homeEloVal !== null && awayEloVal !== null ? Math.round(homeEloVal - awayEloVal) : 0;
                  const eloShare =
                    homeEloVal !== null && awayEloVal !== null
                      ? Math.max(15, Math.min(85, 50 + (homeEloVal - awayEloVal) / 16))
                      : 50;

                  const restDiff = pred.tacticalContext
                    ? pred.tacticalContext.restDaysHome - pred.tacticalContext.restDaysAway
                    : 0;

                  return (
                    <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden">
                      <div className="min-h-[2.25rem] px-3 pt-2.5 pb-2 flex items-center border-b border-[var(--border-subdued)]">
                        <SectionHeader
                          title="Projections"
                          icon={<Target className="w-3.5 h-3.5" />}
                          size="sm"
                          className="w-full"
                          action={
                            totalXg > 0 ? (
                              <span className="text-xs font-medium tabular-nums text-theme-dim">
                                Total {totalXg.toFixed(2)} xG
                              </span>
                            ) : undefined
                          }
                        />
                      </div>

                      {/* Visual Summary: Expected Goals Duel & 1X2 Probability Distribution */}
                      <div className="px-3 py-2.5 space-y-3">
                        <div className="space-y-1.5">
                          <div className="flex items-baseline justify-between gap-2 tabular-nums">
                            <div className="flex items-baseline gap-1.5 min-w-0">
                              <span className="text-base font-bold text-theme-primary tracking-[-0.015em]">
                                {pred?.homeXG ?? '-'}
                              </span>
                              <span className="text-xs font-medium text-theme-dim truncate">Home xG</span>
                            </div>
                            <span className="text-2xs font-medium text-theme-dim uppercase tracking-[0.06em] shrink-0">
                              Expected Goals
                            </span>
                            <div className="flex items-baseline gap-1.5 min-w-0 justify-end">
                              <span className="text-xs font-medium text-theme-dim truncate">Away xG</span>
                              <span className="text-base font-bold text-theme-info tracking-[-0.015em]">
                                {pred?.awayXG ?? '-'}
                              </span>
                            </div>
                          </div>
                          <div className="h-1.5 w-full rounded-full bg-theme-subtle overflow-hidden flex gap-px">
                            <div
                              className="h-full bg-theme-primary transition-[width] duration-200"
                              style={{ width: `${homeXgShare}%` }}
                            />
                            <div
                              className="h-full bg-[var(--status-info)] transition-[width] duration-200"
                              style={{ width: `${100 - homeXgShare}%` }}
                            />
                          </div>
                        </div>

                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                            <span className="font-semibold text-theme-primary">
                              1 · {homeWinPct}%
                            </span>
                            <span className="font-semibold text-theme-warning">
                              X · {drawPct}%
                            </span>
                            <span className="font-semibold text-theme-info">
                              2 · {awayWinPct}%
                            </span>
                          </div>
                          <div className="h-2 w-full rounded-full bg-theme-subtle overflow-hidden flex gap-0.5">
                            <div
                              className="h-full bg-theme-primary transition-[width] duration-200"
                              style={{ width: `${homeBarPct}%` }}
                            />
                            <div
                              className="h-full bg-theme-warning transition-[width] duration-200"
                              style={{ width: `${drawBarPct}%` }}
                            />
                            <div
                              className="h-full bg-[var(--status-info)] transition-[width] duration-200"
                              style={{ width: `${awayBarPct}%` }}
                            />
                          </div>
                          <div className="flex items-center justify-between gap-2 text-xs text-theme-sub tabular-nums pt-0.5">
                            <span>
                              Over 2.5 <span className="font-semibold text-theme-main">{over25Pct}%</span>
                            </span>
                            <span>
                              BTTS <span className="font-semibold text-theme-main">{bttsPct}%</span>
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* Top Likely Scorelines Strip */}
                      {topScores.length > 0 && (
                        <div className="border-t border-[var(--border-subdued)]">
                          <div className="px-3 pt-2 pb-1 flex items-center justify-between gap-2">
                            <span className="text-2xs font-semibold uppercase tracking-[0.06em] text-theme-dim">
                              Top Projected Scores
                            </span>
                            <button
                              type="button"
                              onClick={() => setActiveTab('PREDICTIONS')}
                              className="text-xs font-medium text-theme-primary hover:underline cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent rounded-md"
                            >
                              All Markets
                            </button>
                          </div>
                          <div className={`grid ${topScoresGridCls} divide-x divide-[var(--border-subdued)] border-t border-[var(--border-subdued)]`}>
                            {topScores.map((cs) => {
                              const csKey = `CORRECT_SCORE_${cs.homeGoals}_${cs.awayGoals}`;
                              const { odds: csOdds, isMelbet: isCsMelbet } = getOddsForMarket(csKey, cs.probability);
                              const selected = isSel(csKey);
                              return (
                                <button
                                  key={csKey}
                                  type="button"
                                  onClick={() => handleAddBet(csKey, `Correct Score ${cs.score}`, csOdds)}
                                  title={
                                    isCsMelbet
                                      ? `Melbet odd for ${cs.score}: ${csOdds.toFixed(2)}`
                                      : `Model fair odd for ${cs.score}: ${csOdds.toFixed(2)} (Melbet odd unavailable)`
                                  }
                                  className={`px-2 py-2 flex flex-col items-center justify-center gap-0.5 transition-colors cursor-pointer tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent ${
                                    selected
                                      ? 'bg-theme-primary-subtle text-theme-primary'
                                      : 'hover:bg-theme-subtle text-theme-main'
                                  }`}
                                >
                                  <span className="text-sm font-bold leading-tight">{cs.score}</span>
                                  <span className="text-xs text-theme-dim leading-tight">
                                    {getProbValue(cs.probability, 1)}% · {isCsMelbet ? 'Melbet' : 'Fair'} @{csOdds.toFixed(2)}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* Comparative Model Signals */}
                      <div className="border-t border-[var(--border-subdued)] divide-y divide-[var(--border-subdued)] text-xs sm:text-sm tabular-nums">
                        {pred?.teamStrength ? (
                          <div className="px-3 py-2 space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-theme-sub font-normal">Team Strength Index</span>
                              <div className="font-semibold text-theme-main shrink-0">
                                <span className="text-theme-primary">{pred.teamStrength.homeStrengthRating}</span>
                                <span aria-hidden="true" className="text-theme-dim px-1.5 font-normal">vs</span>
                                <span className="text-theme-info">{pred.teamStrength.awayStrengthRating}</span>
                              </div>
                            </div>
                            <div className="h-1 w-full rounded-full bg-theme-subtle overflow-hidden flex gap-px">
                              <div
                                className="h-full bg-theme-primary"
                                style={{ width: `${homeStrengthShare}%` }}
                              />
                              <div
                                className="h-full bg-[var(--status-info)]"
                                style={{ width: `${100 - homeStrengthShare}%` }}
                              />
                            </div>
                          </div>
                        ) : pred?.eloRatings ? (
                          <div className="px-3 py-2 space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-theme-sub font-normal">
                                Elo Ratings{eloDiff !== 0 ? ` · ${eloDiff > 0 ? `+${eloDiff} Home` : `+${Math.abs(eloDiff)} Away`}` : ''}
                              </span>
                              <div className="font-semibold text-theme-main shrink-0">
                                <span className="text-theme-primary">{pred.eloRatings.homeElo}</span>
                                <span aria-hidden="true" className="text-theme-dim px-1.5 font-normal">vs</span>
                                <span className="text-theme-info">{pred.eloRatings.awayElo}</span>
                              </div>
                            </div>
                            <div className="h-1 w-full rounded-full bg-theme-subtle overflow-hidden flex gap-px">
                              <div
                                className="h-full bg-theme-primary"
                                style={{ width: `${eloShare}%` }}
                              />
                              <div
                                className="h-full bg-[var(--status-info)]"
                                style={{ width: `${100 - eloShare}%` }}
                              />
                            </div>
                          </div>
                        ) : null}

                        {(() => {
                          const activeLeagueRule =
                            pred?.leagueRuleContext ||
                            resolveTierRuleFallback(
                              fixture.league,
                              fixture.leagueName,
                              fixture.stage
                            );
                          const ruleBadge = formatLeagueRuleBadge(activeLeagueRule);
                          const ruleBadgeVariant =
                            ruleBadge.variant === 'neutral' ? 'default' : ruleBadge.variant;

                          return (
                            <div className="px-3 py-2 space-y-1.5">
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <span className="text-theme-sub font-normal">Learned League Rules</span>
                                <div className="flex items-center gap-1.5 shrink-0">
                                  <Badge variant={ruleBadgeVariant} size="xs" title={ruleBadge.title}>
                                    {activeLeagueRule.tierLabel}
                                  </Badge>
                                  <span className="text-xs font-medium text-theme-dim tabular-nums">
                                    {activeLeagueRule.source === 'EMPIRICAL_BLENDED'
                                      ? `Empirical · N=${activeLeagueRule.sampleSize}`
                                      : 'Tier Prior'}
                                  </span>
                                </div>
                              </div>
                              <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-3 gap-y-1 text-xs tabular-nums">
                                <div className="flex items-center justify-between gap-1">
                                  <span className="text-theme-dim">xG / HA Scale</span>
                                  <span className="font-semibold text-theme-main">
                                    {activeLeagueRule.goalScale.toFixed(2)}× / {activeLeagueRule.homeAdvScale.toFixed(2)}×
                                  </span>
                                </div>
                                <div className="flex items-center justify-between gap-1">
                                  <span className="text-theme-dim">Draw % · ρ</span>
                                  <span className="font-semibold text-theme-main">
                                    {(activeLeagueRule.empiricalDrawRate * 100).toFixed(0)}% · {activeLeagueRule.dixonColesRho.toFixed(2)}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between gap-1">
                                  <span className="text-theme-dim">1X2 Pen / Safe</span>
                                  <span className="font-semibold text-theme-main">
                                    -{(activeLeagueRule.oneX2Penalty * 100).toFixed(1)}% / +{(activeLeagueRule.safeMarketBoost * 100).toFixed(1)}%
                                  </span>
                                </div>
                                <div className="flex items-center justify-between gap-1">
                                  <span className="text-theme-dim">1X2 Gate</span>
                                  <span className="font-semibold text-theme-primary">
                                    ≥{Math.round(activeLeagueRule.straight1X2MinProb * 100)}%
                                  </span>
                                </div>
                                <div className="flex items-center justify-between gap-1">
                                  <span className="text-theme-dim">Skip Floor</span>
                                  <span className="font-semibold text-theme-warning">
                                    &lt;{Math.round(activeLeagueRule.minActionableProb * 100)}% · D≥{activeLeagueRule.minTeamDepth}
                                  </span>
                                </div>
                                {activeLeagueRule.historicalHitRate !== undefined &&
                                  activeLeagueRule.settledPredictionsCount > 0 && (
                                    <div className="flex items-center justify-between gap-1">
                                      <span className="text-theme-dim">History Hit</span>
                                      <span className="font-semibold text-theme-success">
                                        {(activeLeagueRule.historicalHitRate * 100).toFixed(1)}% ({activeLeagueRule.settledPredictionsCount})
                                      </span>
                                    </div>
                                  )}
                              </div>
                              {activeLeagueRule.ruleNotes && activeLeagueRule.ruleNotes.length > 0 && (
                                <div className="text-2xs text-theme-dim leading-snug pt-0.5">
                                  {activeLeagueRule.ruleNotes.slice(0, 2).join(' · ')}
                                </div>
                              )}
                            </div>
                          );
                        })()}

                        {pred?.tacticalContext && (
                          <div className="min-h-[2rem] px-3 py-1.5 flex items-center justify-between flex-wrap gap-x-2 gap-y-0.5">
                            <span className="text-theme-sub font-normal">Rest Days</span>
                            <div className="font-semibold text-theme-main shrink-0">
                              <span className={restDiff > 0 ? 'text-theme-primary' : ''}>
                                {pred.tacticalContext.restDaysHome}d
                              </span>
                              <span aria-hidden="true" className="text-theme-dim px-1.5 font-normal">vs</span>
                              <span className={restDiff < 0 ? 'text-theme-info' : ''}>
                                {pred.tacticalContext.restDaysAway}d
                              </span>
                              {restDiff !== 0 && (
                                <span className="text-xs font-normal text-theme-dim pl-1.5">
                                  ({restDiff > 0 ? `+${restDiff}d Home` : `+${Math.abs(restDiff)}d Away`})
                                </span>
                              )}
                            </div>
                          </div>
                        )}

                        {pred?.xgBreakdown?.shotThreatXGHome !== undefined && (
                          <div className="min-h-[2rem] px-3 py-1.5 flex items-center justify-between flex-wrap gap-x-2 gap-y-0.5">
                            <span className="text-theme-sub font-normal">Shot-Threat xG</span>
                            <div className="font-semibold text-theme-main shrink-0">
                              <span className="text-theme-primary">
                                {pred.xgBreakdown.shotThreatXGHome.toFixed(2)}
                              </span>
                              <span aria-hidden="true" className="text-theme-dim px-1.5 font-normal">vs</span>
                              <span className="text-theme-info">
                                {pred.xgBreakdown.shotThreatXGAway?.toFixed(2) ?? '0.00'}
                              </span>
                              {pred.xgBreakdown.shotTelemetryCoverageHome !== undefined && pred.xgBreakdown.shotTelemetryCoverageHome > 0 && (
                                <span className="text-xs font-normal text-theme-dim pl-1.5">
                                  ({Math.round(pred.xgBreakdown.shotTelemetryCoverageHome * 100)}% shots verified)
                                </span>
                              )}
                            </div>
                          </div>
                        )}

                        {pred?.tacticalContext &&
                          ((pred.tacticalContext.defenseDeflatorHome && pred.tacticalContext.defenseDeflatorHome > 1.02) ||
                           (pred.tacticalContext.defenseDeflatorAway && pred.tacticalContext.defenseDeflatorAway > 1.02) ||
                           (pred.tacticalContext.attackDeflatorHome && pred.tacticalContext.attackDeflatorHome < 0.98) ||
                           (pred.tacticalContext.attackDeflatorAway && pred.tacticalContext.attackDeflatorAway < 0.98)) && (
                          <div className="min-h-[2rem] px-3 py-1.5 flex items-center justify-between flex-wrap gap-x-2 gap-y-0.5">
                            <span className="text-theme-sub font-normal">Squad Depletion Impact</span>
                            <div className="font-semibold text-theme-main shrink-0 text-xs">
                              {pred.tacticalContext.defenseDeflatorHome && pred.tacticalContext.defenseDeflatorHome > 1.02 && (
                                <span className="text-amber-500 mr-2">
                                  Home Def +{Math.round((pred.tacticalContext.defenseDeflatorHome - 1) * 100)}% GA
                                </span>
                              )}
                              {pred.tacticalContext.defenseDeflatorAway && pred.tacticalContext.defenseDeflatorAway > 1.02 && (
                                <span className="text-amber-500">
                                  Away Def +{Math.round((pred.tacticalContext.defenseDeflatorAway - 1) * 100)}% GA
                                </span>
                              )}
                            </div>
                          </div>
                        )}

                        {pred?.tacticalContext?.steamSignal && (
                          <div className="min-h-[2rem] px-3 py-1.5 flex items-center justify-between flex-wrap gap-x-2 gap-y-0.5">
                            <span className="text-theme-sub font-normal">Sharp Money Flow</span>
                            <span className={`text-xs font-semibold ${pred.tacticalContext.steamSignal.isConfirmedEdge ? 'text-theme-primary' : 'text-amber-500'}`}>
                              {pred.tacticalContext.steamSignal.description}
                            </span>
                          </div>
                        )}

                        {pred?.monteCarlo && (
                          <div className="min-h-[2rem] px-3 py-1.5 flex items-center justify-between flex-wrap gap-x-2 gap-y-0.5">
                            <span className="text-theme-sub font-normal">Monte Carlo xG (P10–P90)</span>
                            <div className="font-semibold text-theme-main shrink-0">
                              <span className="text-theme-primary">
                                {pred.monteCarlo.homeGoalsP10.toFixed(2)}–{pred.monteCarlo.homeGoalsP90.toFixed(2)}
                              </span>
                              <span aria-hidden="true" className="text-theme-dim px-1.5 font-normal">vs</span>
                              <span className="text-theme-info">
                                {pred.monteCarlo.awayGoalsP10.toFixed(2)}–{pred.monteCarlo.awayGoalsP90.toFixed(2)}
                              </span>
                            </div>
                          </div>
                        )}

                        {pred?.volatilityContext && (
                          <div className="min-h-[2rem] px-3 py-1.5 flex items-center justify-between flex-wrap gap-x-2 gap-y-0.5">
                            <span className="text-theme-sub font-normal">League Volatility (V_L / T)</span>
                            <div className="font-semibold text-theme-main shrink-0">
                              <span className="text-theme-primary">
                                V_L {pred.volatilityContext.volatilityCoefficient.toFixed(2)}
                              </span>
                              <span aria-hidden="true" className="text-theme-dim px-1.5 font-normal">·</span>
                              <span>T {pred.volatilityContext.temperature.toFixed(2)}</span>
                              {pred.volatilityContext.isFallback && (
                                <span className="text-theme-dim font-normal text-xs pl-1.5">(Fallback)</span>
                              )}
                            </div>
                          </div>
                        )}

                        {pred?.tacticalContext?.tacticalNotes && pred.tacticalContext.tacticalNotes.length > 0 && (
                          <div className="px-3 py-2 space-y-1">
                            <span className="text-theme-sub font-normal block">Tactical Signals</span>
                            <div className="space-y-0.5 text-xs text-theme-main">
                              {pred.tacticalContext.tacticalNotes.slice(0, 3).map((note, idx) => (
                                <div key={idx} className="leading-snug">
                                  · {note}
                                </div>
                              ))}
                            </div>
                          </div>
                        )}

                        {pred?.calibrationApplied && (
                          <div className="min-h-[2rem] px-3 py-1.5 flex items-center justify-between gap-2">
                            <span className="text-theme-sub font-normal">Probability Calibration</span>
                            <span className="inline-flex items-center gap-1 font-semibold text-theme-success shrink-0 text-xs">
                              <ShieldCheck className="w-3.5 h-3.5" />
                              <span>Calibrated (Platt + IPF)</span>
                            </span>
                          </div>
                        )}
                      </div>
                    </Card>
                  );
                })()}

                <EloTrendChartCard
                  homeTeam={fixture.homeTeam}
                  awayTeam={fixture.awayTeam}
                  homeElo={Math.round(resolvedHomeElo)}
                  awayElo={Math.round(resolvedAwayElo)}
                  homeTrend={homeEloTrend}
                  awayTrend={awayEloTrend}
                  isLoading={isLoadingH2H}
                />

                {enrichedFixture.marketOdds?.provider === 'MELBET' && (
                  <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden">
                    <div className="min-h-[2.125rem] px-3 pt-2.5 pb-1.5 flex items-center">
                      <SectionHeader
                        title="Melbet Market Odds"
                        size="sm"
                        className="w-full"
                        action={
                          enrichedFixture.marketOdds.marketOddsByKey ? (
                            <span className="text-xs font-normal tabular-nums text-theme-dim">
                              {Object.keys(enrichedFixture.marketOdds.marketOddsByKey).length} markets
                            </span>
                          ) : undefined
                        }
                      />
                    </div>
                    <div className="px-2.5 pb-2.5 space-y-1.5">
                      <div className="grid grid-cols-3 gap-1.5 text-center tabular-nums">
                        <div
                          role="button"
                          tabIndex={0}
                          onClick={() => handleAddBet('HOME_WIN', `Home Win (${fixture.homeTeam})`, enrichedFixture.marketOdds?.homeOdds)}
                          className={`min-h-[3.625rem] py-2 px-2 rounded-xl flex flex-col justify-center transition-colors ${
                            isSel('HOME_WIN')
                              ? 'bg-theme-primary-subtle ring-1 ring-[var(--accent-default)] cursor-pointer'
                              : 'bg-theme-subtle hover:bg-theme-primary/15 border border-theme-subdued cursor-pointer'
                          }`}
                        >
                          <span className="text-xs font-medium text-theme-sub block">1 (Home)</span>
                          <span className="text-lg font-bold text-theme-primary block mt-0.5 tracking-[-0.015em]">
                            {enrichedFixture.marketOdds.homeOdds ? enrichedFixture.marketOdds.homeOdds.toFixed(2) : '-'}
                          </span>
                          <span className="text-xs font-normal text-theme-dim block">
                            {enrichedFixture.marketOdds.homeImpliedProb !== undefined
                              ? `${(enrichedFixture.marketOdds.homeImpliedProb * 100).toFixed(1)}%`
                              : '-'}
                          </span>
                        </div>
                        <div
                          role="button"
                          tabIndex={0}
                          onClick={() => handleAddBet('DRAW', 'Draw (X)', enrichedFixture.marketOdds?.drawOdds)}
                          className={`min-h-[3.625rem] py-2 px-2 rounded-xl flex flex-col justify-center transition-colors ${
                            isSel('DRAW')
                              ? 'bg-theme-primary-subtle ring-1 ring-[var(--accent-default)] cursor-pointer'
                              : 'bg-theme-subtle hover:bg-theme-primary/15 border border-theme-subdued cursor-pointer'
                          }`}
                        >
                          <span className="text-xs font-medium text-theme-sub block">X (Draw)</span>
                          <span className="text-lg font-bold text-theme-warning block mt-0.5 tracking-[-0.015em]">
                            {enrichedFixture.marketOdds.drawOdds ? enrichedFixture.marketOdds.drawOdds.toFixed(2) : '-'}
                          </span>
                          <span className="text-xs font-normal text-theme-dim block">
                            {enrichedFixture.marketOdds.drawImpliedProb !== undefined
                              ? `${(enrichedFixture.marketOdds.drawImpliedProb * 100).toFixed(1)}%`
                              : '-'}
                          </span>
                        </div>
                        <div
                          role="button"
                          tabIndex={0}
                          onClick={() => handleAddBet('AWAY_WIN', `Away Win (${fixture.awayTeam})`, enrichedFixture.marketOdds?.awayOdds)}
                          className={`min-h-[3.625rem] py-2 px-2 rounded-xl flex flex-col justify-center transition-colors ${
                            isSel('AWAY_WIN')
                              ? 'bg-theme-primary-subtle ring-1 ring-[var(--accent-default)] cursor-pointer'
                              : 'bg-theme-subtle hover:bg-theme-primary/15 border border-theme-subdued cursor-pointer'
                          }`}
                        >
                          <span className="text-xs font-medium text-theme-sub block">2 (Away)</span>
                          <span className="text-lg font-bold text-theme-info block mt-0.5 tracking-[-0.015em]">
                            {enrichedFixture.marketOdds.awayOdds ? enrichedFixture.marketOdds.awayOdds.toFixed(2) : '-'}
                          </span>
                          <span className="text-xs font-normal text-theme-dim block">
                            {enrichedFixture.marketOdds.awayImpliedProb !== undefined
                              ? `${(enrichedFixture.marketOdds.awayImpliedProb * 100).toFixed(1)}%`
                              : '-'}
                          </span>
                        </div>
                      </div>
                      {(enrichedFixture.marketOdds.dc1XOdds || enrichedFixture.marketOdds.dcX2Odds) && (
                        <div className="grid grid-cols-2 gap-1.5 text-center text-xs tabular-nums">
                          {([
                            { key: 'DOUBLE_CHANCE_1X', label: '1X', val: enrichedFixture.marketOdds.dc1XOdds, name: `1X (${fixture.homeTeam} or Draw)` },
                            { key: 'DOUBLE_CHANCE_X2', label: 'X2', val: enrichedFixture.marketOdds.dcX2Odds, name: `X2 (Draw or ${fixture.awayTeam})` },
                          ]).map((dc) => (
                            <button
                              key={dc.key}
                              type="button"
                              disabled={!dc.val || dc.val <= 1}
                              onClick={() => dc.val && handleAddBet(dc.key, dc.name, dc.val)}
                              className={`min-h-[2.125rem] px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-1.5 transition-colors ${
                                !dc.val || dc.val <= 1
                                  ? 'bg-theme-subtle border border-theme-subdued opacity-50 cursor-not-allowed'
                                  : isSel(dc.key)
                                  ? 'bg-theme-primary-subtle text-theme-primary cursor-pointer'
                                  : 'bg-theme-subtle hover:bg-theme-primary/15 border border-theme-subdued cursor-pointer'
                              }`}
                            >
                              <span className="text-theme-sub font-medium">{dc.label}</span>
                              <span className="font-bold text-theme-main">{dc.val ? dc.val.toFixed(2) : '-'}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      {(enrichedFixture.marketOdds.over25Odds ||
                        enrichedFixture.marketOdds.under25Odds ||
                        enrichedFixture.marketOdds.bttsYesOdds ||
                        enrichedFixture.marketOdds.bttsNoOdds) && (
                        <div className="grid grid-cols-2 gap-1.5 text-xs tabular-nums">
                          {([
                            { key: 'OVER_25', label: 'Over 2.5', val: enrichedFixture.marketOdds.over25Odds, name: 'Over 2.5 Goals' },
                            { key: 'UNDER_25', label: 'Under 2.5', val: enrichedFixture.marketOdds.under25Odds, name: 'Under 2.5 Goals' },
                            { key: 'BTTS_YES', label: 'BTTS Yes', val: enrichedFixture.marketOdds.bttsYesOdds, name: 'Both Teams to Score (Yes)' },
                            { key: 'BTTS_NO', label: 'BTTS No', val: enrichedFixture.marketOdds.bttsNoOdds, name: 'Both Teams to Score (No)' },
                          ])
                            .filter((item) => item.val && item.val > 1)
                            .map((item) => (
                              <button
                                key={item.key}
                                type="button"
                                onClick={() => item.val && handleAddBet(item.key, item.name, item.val)}
                                className={`min-h-[2.125rem] px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-1.5 cursor-pointer transition-colors ${
                                  isSel(item.key)
                                    ? 'bg-theme-primary-subtle text-theme-primary'
                                    : 'bg-theme-subtle hover:bg-theme-primary/15 border border-theme-subdued'
                                }`}
                              >
                                <span className="text-theme-sub font-medium">{item.label}</span>
                                <span className="font-bold text-theme-main">{item.val!.toFixed(2)}</span>
                              </button>
                            ))}
                        </div>
                      )}
                      {((enrichedFixture.marketOdds.steamDeltaHome !== undefined &&
                        Math.abs(enrichedFixture.marketOdds.steamDeltaHome) >= 0.015) ||
                        (enrichedFixture.marketOdds.steamDeltaOver25 !== undefined &&
                          Math.abs(enrichedFixture.marketOdds.steamDeltaOver25) >= 0.015)) && (
                        <div className="pt-1 border-t border-[var(--border-subdued)] flex items-center justify-between gap-2 flex-wrap text-xs tabular-nums text-theme-sub">
                          <span className="inline-flex items-center gap-1 font-medium">
                            <TrendingUp className="w-3.5 h-3.5 text-theme-primary" />
                            <span>Line Steam</span>
                          </span>
                          <div className="flex items-center gap-2 font-semibold text-theme-main">
                            {enrichedFixture.marketOdds.steamDeltaHome !== undefined &&
                              Math.abs(enrichedFixture.marketOdds.steamDeltaHome) >= 0.015 && (
                                <span>
                                  {enrichedFixture.marketOdds.steamDeltaHome > 0 ? 'Home' : 'Away'} +
                                  {(Math.abs(enrichedFixture.marketOdds.steamDeltaHome) * 100).toFixed(1)}%
                                </span>
                              )}
                            {enrichedFixture.marketOdds.steamDeltaOver25 !== undefined &&
                              Math.abs(enrichedFixture.marketOdds.steamDeltaOver25) >= 0.015 && (
                                <span>
                                  {enrichedFixture.marketOdds.steamDeltaOver25 > 0 ? 'O2.5' : 'U2.5'} +
                                  {(Math.abs(enrichedFixture.marketOdds.steamDeltaOver25) * 100).toFixed(1)}%
                                </span>
                              )}
                          </div>
                        </div>
                      )}
                    </div>
                  </Card>
                )}
              </>
            ) : (isLoadingH2H || homeEloTrend.length > 0 || awayEloTrend.length > 0) ? (
              <EloTrendChartCard
                homeTeam={fixture.homeTeam}
                awayTeam={fixture.awayTeam}
                homeElo={Math.round(resolvedHomeElo)}
                awayElo={Math.round(resolvedAwayElo)}
                homeTrend={homeEloTrend}
                awayTrend={awayEloTrend}
                isLoading={isLoadingH2H}
              />
            ) : !homeStandingInfo && !awayStandingInfo ? (
              <EmptyState
                icon={<Target className="w-5 h-5" />}
                title="No projections found"
                minHeight="min-h-[8.75rem]"
                className="bg-theme-card-elevated"
              />
            ) : null}

            {(homeStandingInfo || awayStandingInfo) && standingsTable && (
              <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden">
                <div className="min-h-[2.125rem] px-3 pt-2.5 pb-1.5 flex items-center justify-between gap-2">
                  <SectionHeader
                    title="League Standings"
                    icon={<Trophy className="w-3.5 h-3.5" />}
                    size="sm"
                  />
                  <button
                    type="button"
                    onClick={() => setActiveTab('STANDINGS')}
                    className="text-xs font-semibold text-theme-primary hover:underline cursor-pointer shrink-0 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent rounded-md"
                  >
                    Full Table
                  </button>
                </div>

                <div className={`px-2.5 pb-2.5 grid gap-2 ${isPanel ? 'grid-cols-1' : 'grid-cols-1 sm:grid-cols-2'}`}>
                  {[
                    {
                      key: 'HOME',
                      teamName: fixture.homeTeam,
                      info: homeStandingInfo,
                      accentClass: 'text-theme-primary',
                      winBgClass: 'bg-theme-primary text-theme-primary-text',
                    },
                    {
                      key: 'AWAY',
                      teamName: fixture.awayTeam,
                      info: awayStandingInfo,
                      accentClass: 'text-theme-info',
                      winBgClass: 'bg-[var(--status-info)] text-white',
                    },
                  ].map((side) => (
                    <div key={side.key} className="p-2.5 rounded-xl bg-theme-card space-y-1.5 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <TeamName
                          name={side.teamName}
                          leagueCode={fixture.league}
                          leagueName={fixture.leagueName || fixture.stage}
                          className="text-sm font-semibold text-theme-main truncate"
                        />
                        {side.info ? (
                          <span className={`text-sm font-bold tabular-nums shrink-0 ${side.accentClass}`}>
                            #{side.info.entry.rank} / {side.info.totalTeams}
                          </span>
                        ) : (
                          <span className="text-xs text-theme-dim shrink-0">Not ranked</span>
                        )}
                      </div>

                      {side.info && (
                        <>
                          <div className="flex items-center justify-between text-xs text-theme-sub tabular-nums">
                            <span>
                              {side.info.entry.played} MP · {side.info.entry.won}-{side.info.entry.drawn}-{side.info.entry.lost}
                            </span>
                            <span className="font-semibold text-theme-main">
                              {side.info.entry.points} PTS ({side.info.entry.played > 0 ? (side.info.entry.points / side.info.entry.played).toFixed(2) : '0.00'})
                            </span>
                          </div>

                          <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                            <span className="text-theme-sub">
                              GF {side.info.entry.goalsFor} · GA {side.info.entry.goalsAgainst} · GD{' '}
                              <span className="font-medium text-theme-main">
                                {side.info.entry.goalDifference > 0
                                  ? `+${side.info.entry.goalDifference}`
                                  : side.info.entry.goalDifference}
                              </span>
                            </span>

                            {side.info.entry.form && side.info.entry.form.length > 0 && (
                              <div className="inline-flex items-center gap-0.5 shrink-0">
                                {side.info.entry.form.slice(0, 5).map((r, idx) => (
                                  <span
                                    key={idx}
                                    className={`w-[1rem] h-[1rem] rounded-full inline-flex items-center justify-center text-2xs leading-none font-bold ${
                                      r === 'W'
                                        ? side.winBgClass
                                        : r === 'D'
                                        ? 'bg-amber-400 text-slate-950'
                                        : 'bg-theme-live text-white'
                                    }`}
                                  >
                                    {r}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              </Card>
            )}
          </div>
        )}

        {/* TAB 2: HEAD TO HEAD */}
        {activeTab === 'H2H' && (() => {
          const allH2HEncounters = h2h.recentH2H || [];
          const h2hCompCounts = new Map<string, number>();
          for (const enc of allH2HEncounters) {
            const label = normalizeCompetitionTag(enc.competition);
            h2hCompCounts.set(label, (h2hCompCounts.get(label) || 0) + 1);
          }
          const h2hCompList = Array.from(h2hCompCounts.entries())
            .sort((a, b) => {
              const aCurr = isSameFixtureCompetition(a[0], fixture.leagueName, fixture.league, fixture.stage);
              const bCurr = isSameFixtureCompetition(b[0], fixture.leagueName, fixture.league, fixture.stage);
              if (aCurr !== bCurr) return aCurr ? -1 : 1;
              if (b[1] !== a[1]) return b[1] - a[1];
              return a[0].localeCompare(b[0]);
            });
          const activeH2HFilter =
            h2hLeagueFilter !== 'ALL' && h2hCompCounts.has(h2hLeagueFilter)
              ? h2hLeagueFilter
              : 'ALL';
          const visibleH2HEncounters =
            activeH2HFilter === 'ALL'
              ? allH2HEncounters
              : allH2HEncounters.filter(
                  (enc) => normalizeCompetitionTag(enc.competition) === activeH2HFilter
                );

          let displayHomeWins = h2h.homeWins;
          let displayDraws = h2h.draws;
          let displayAwayWins = h2h.awayWins;
          let displayHomeAvg = h2h.homeGoalsAvg;
          let displayAwayAvg = h2h.awayGoalsAvg;

          if (activeH2HFilter !== 'ALL' && visibleH2HEncounters.length > 0) {
            let hw = 0;
            let dr = 0;
            let aw = 0;
            let hg = 0;
            let ag = 0;
            for (const enc of visibleH2HEncounters) {
              const parts = String(enc.score || '').split(/[-:]/).map((s) => parseInt(s.trim(), 10));
              const sHome = Number.isFinite(parts[0]) ? parts[0] : 0;
              const sAway = Number.isFinite(parts[1]) ? parts[1] : 0;
              const alignment = resolveFixtureAlignment(
                fixture.homeTeam,
                fixture.awayTeam,
                enc.homeTeam,
                enc.awayTeam
              );
              const encHomeMatchesFixtureHome = alignment.matched ? alignment.isHomeFixture : true;
              const fixHomeGoals = encHomeMatchesFixtureHome ? sHome : sAway;
              const fixAwayGoals = encHomeMatchesFixtureHome ? sAway : sHome;
              hg += fixHomeGoals;
              ag += fixAwayGoals;
              if (fixHomeGoals > fixAwayGoals) hw += 1;
              else if (fixAwayGoals > fixHomeGoals) aw += 1;
              else dr += 1;
            }
            displayHomeWins = hw;
            displayDraws = dr;
            displayAwayWins = aw;
            displayHomeAvg = Number((hg / visibleH2HEncounters.length).toFixed(2));
            displayAwayAvg = Number((ag / visibleH2HEncounters.length).toFixed(2));
          }

          return (
            <div className="space-y-2.5">
              <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden">
                <div className="min-h-[2.125rem] px-3 pt-2.5 pb-1.5 flex items-center justify-between gap-2">
                  <SectionHeader
                    title="Head to Head"
                    icon={<History className="w-3.5 h-3.5" />}
                    size="sm"
                    className="w-full"
                  />
                  {activeH2HFilter !== 'ALL' && (
                    <span className="text-2xs font-medium text-theme-primary shrink-0 truncate max-w-[9rem]">
                      {activeH2HFilter}
                    </span>
                  )}
                </div>

                {isLoadingH2H ? (
                  <div className="px-2.5 pb-2 grid grid-cols-3 gap-1.5 text-center tabular-nums">
                    {[0, 1, 2].map((i) => (
                      <div key={i} className="p-2.5 rounded-xl bg-theme-card animate-pulse">
                        <div className="h-3 w-12 mx-auto bg-theme-subtle rounded-md" />
                        <div className="h-5 w-6 mx-auto bg-theme-subtle rounded-md mt-1.5" />
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="px-2.5 pb-2 grid grid-cols-3 gap-1.5">
                    <StatTile label={`${fixture.homeTeam}`} value={displayHomeWins} tone="accent" surface="card" />
                    <StatTile label="Draws" value={displayDraws} tone="warning" surface="card" />
                    <StatTile label={`${fixture.awayTeam}`} value={displayAwayWins} tone="info" surface="card" />
                  </div>
                )}

                {!isLoadingH2H && (
                  <div className="px-3 pb-2.5 pt-0.5 space-y-1 text-sm tabular-nums">
                    <div className="min-h-[1.75rem] flex items-center justify-between">
                      <span className="text-theme-sub font-normal">Goal Average</span>
                      <span className="font-semibold text-theme-main">
                        {displayHomeAvg} vs {displayAwayAvg}
                      </span>
                    </div>

                    <div className="min-h-[1.75rem] flex items-center justify-between">
                      <span className="text-theme-sub font-normal">H2H Factor</span>
                      <span className="font-semibold text-theme-primary">
                        x{h2h.h2hMultiplierHome} vs x{h2h.h2hMultiplierAway}
                      </span>
                    </div>
                  </div>
                )}
              </Card>

              <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden">
                <div className="min-h-[2.125rem] px-3 pt-2.5 pb-1.5 flex items-center justify-between gap-2">
                  <SectionHeader title="Past Meetings" size="sm" className="w-full" />
                  {allH2HEncounters.length > 0 && (
                    <span className="text-2xs tabular-nums text-theme-dim shrink-0">
                      {visibleH2HEncounters.length} matches
                    </span>
                  )}
                </div>

                {!isLoadingH2H && h2hCompList.length > 1 && (
                  <div className="px-3 pb-2 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
                    <button
                      type="button"
                      onClick={() => setH2HLeagueFilter('ALL')}
                      className={`px-2 py-1 rounded-lg text-2xs font-medium whitespace-nowrap transition-colors cursor-pointer shrink-0 ${
                        activeH2HFilter === 'ALL'
                          ? 'bg-theme-primary text-theme-primary-text'
                          : 'bg-theme-card text-theme-sub hover:bg-theme-subtle hover:text-theme-main border border-theme-subdued'
                      }`}
                    >
                      All ({allH2HEncounters.length})
                    </button>
                    {h2hCompList.map(([compName, count]) => {
                      const active = activeH2HFilter === compName;
                      return (
                        <button
                          key={compName}
                          type="button"
                          onClick={() => setH2HLeagueFilter(compName)}
                          className={`px-2 py-1 rounded-lg text-2xs font-medium whitespace-nowrap transition-colors cursor-pointer shrink-0 ${
                            active
                              ? 'bg-theme-primary text-theme-primary-text'
                              : 'bg-theme-card text-theme-sub hover:bg-theme-subtle hover:text-theme-main border border-theme-subdued'
                          }`}
                        >
                          {compName} ({count})
                        </button>
                      );
                    })}
                  </div>
                )}

                {isLoadingH2H ? (
                  <div className="p-3 space-y-1.5">
                    {[1, 2, 3, 4, 5].map((i) => (
                      <div key={i} className="h-8 w-full rounded-lg bg-theme-card animate-pulse" />
                    ))}
                  </div>
                ) : visibleH2HEncounters.length > 0 ? (
                  <div className="divide-y divide-[var(--border-subdued)] tabular-nums text-sm pb-1">
                    {visibleH2HEncounters.map((enc, idx) => {
                      const winningTeam =
                        enc.winner === 'HOME' ? enc.homeTeam : enc.winner === 'AWAY' ? enc.awayTeam : null;
                      const winHomeScore = winningTeam ? teamMatchScore(winningTeam, fixture.homeTeam) : 0;
                      const winAwayScore = winningTeam ? teamMatchScore(winningTeam, fixture.awayTeam) : 0;
                      const isHomeWinner = winHomeScore > 0 && winHomeScore >= winAwayScore;
                      const isAwayWinner = winAwayScore > 0 && winAwayScore > winHomeScore;
                      const compLabel = normalizeCompetitionTag(enc.competition);

                      return (
                        <div
                          key={idx}
                          className="min-h-[2.375rem] px-3 py-1.5 flex items-center justify-between gap-2 min-w-0"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-xs font-normal text-theme-sub shrink-0">{enc.date}</span>
                              <span className="font-medium text-theme-main truncate text-sm">
                                <TeamName
                                  name={enc.homeTeam}
                                  leagueName={compLabel !== 'Other Competitions' ? compLabel : fixture.leagueName}
                                />{' '}
                                <span className="text-theme-sub font-normal">vs</span>{' '}
                                <TeamName
                                  name={enc.awayTeam}
                                  leagueName={compLabel !== 'Other Competitions' ? compLabel : fixture.leagueName}
                                />
                              </span>
                            </div>
                            {compLabel !== 'Other Competitions' && (
                              <div className="text-[11px] text-theme-dim truncate mt-0.5">
                                {compLabel}
                              </div>
                            )}
                          </div>

                          <div className="shrink-0">
                            <span
                              className={`min-w-[2.375rem] h-[1.3125rem] inline-flex items-center justify-center px-2 rounded-md text-xs font-bold leading-none ${
                                isHomeWinner
                                  ? 'bg-theme-primary-subtle text-theme-primary'
                                  : isAwayWinner
                                  ? 'bg-sky-500/12 text-theme-info'
                                  : 'bg-amber-500/12 text-theme-warning'
                              }`}
                            >
                              {enc.score}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="py-5 text-center text-sm text-theme-sub">No H2H records found</div>
                )}
              </Card>
            </div>
          );
        })()}

        {/* TAB 3: TEAMS & FORM */}
        {activeTab === 'TEAMS' && (
          <div className="space-y-2.5">
            {(homeRecentMatchesList.length > 0 || awayRecentMatchesList.length > 0) && (
              <div className="flex items-center justify-between gap-2 px-1">
                <span className="text-xs font-medium text-theme-sub">
                  Recent Matches View
                </span>
                <div className="inline-flex items-center rounded-lg bg-theme-card border border-theme-subdued p-0.5 gap-0.5">
                  <button
                    type="button"
                    onClick={() => setTeamMatchesViewMode('LIST')}
                    className={`px-2.5 py-1 rounded-md text-2xs font-semibold transition-colors cursor-pointer ${
                      teamMatchesViewMode === 'LIST'
                        ? 'bg-theme-primary text-theme-primary-text'
                        : 'text-theme-sub hover:text-theme-main'
                    }`}
                  >
                    Recent 10
                  </button>
                  <button
                    type="button"
                    onClick={() => setTeamMatchesViewMode('BY_LEAGUE')}
                    className={`px-2.5 py-1 rounded-md text-2xs font-semibold transition-colors cursor-pointer ${
                      teamMatchesViewMode === 'BY_LEAGUE'
                        ? 'bg-theme-primary text-theme-primary-text'
                        : 'text-theme-sub hover:text-theme-main'
                    }`}
                  >
                    By League
                  </button>
                </div>
              </div>
            )}

            <div className={`grid gap-2.5 ${isPanel ? 'grid-cols-1' : 'grid-cols-1 md:grid-cols-2'}`}>
              {[
                {
                  teamName: fixture.homeTeam,
                  sideLabel: 'Home Form',
                  recentForm: homeRecentFormList,
                  recentMatches: homeRecentMatchesList,
                  attackStrength: pred?.homeAttackStrength ?? 1.0,
                  defenseStrength: pred?.homeDefenseStrength ?? 1.0,
                  goalsScored: homeGoalsScored,
                  goalsConceded: homeGoalsConceded,
                  hasStats: Boolean(homeStats),
                  tone: 'accent' as const,
                  winBgClass: 'bg-theme-primary text-theme-primary-text',
                  leagueFilter: homeTeamLeagueFilter,
                  setLeagueFilter: setHomeTeamLeagueFilter,
                },
                {
                  teamName: fixture.awayTeam,
                  sideLabel: 'Away Form',
                  recentForm: awayRecentFormList,
                  recentMatches: awayRecentMatchesList,
                  attackStrength: pred?.awayAttackStrength ?? 1.0,
                  defenseStrength: pred?.awayDefenseStrength ?? 1.0,
                  goalsScored: awayGoalsScored,
                  goalsConceded: awayGoalsConceded,
                  hasStats: Boolean(awayStats),
                  tone: 'info' as const,
                  winBgClass: 'bg-[var(--status-info)] text-white',
                  leagueFilter: awayTeamLeagueFilter,
                  setLeagueFilter: setAwayTeamLeagueFilter,
                },
              ].map((side) => {
                const leagueGroups = groupRecentMatchesByLeague(
                  side.recentMatches,
                  fixture.leagueName,
                  fixture.league,
                  fixture.stage
                );
                const activeGroup =
                  side.leagueFilter !== 'ALL'
                    ? leagueGroups.find((g) => g.competition === side.leagueFilter) || null
                    : null;
                const visibleMatches = activeGroup
                  ? activeGroup.matches
                  : side.recentMatches.slice(0, 10);
                const displayedForm = activeGroup
                  ? activeGroup.matches.slice(0, 10).map((m) => m.result)
                  : side.recentForm.slice(0, 10);
                const displayedScored = activeGroup
                  ? activeGroup.goalsFor
                  : visibleMatches.reduce((acc, m) => acc + (Number(m.goalsFor) || 0), 0);
                const displayedConceded = activeGroup
                  ? activeGroup.goalsAgainst
                  : visibleMatches.reduce((acc, m) => acc + (Number(m.goalsAgainst) || 0), 0);

                return (
                  <Card key={side.sideLabel} surface="elevated" padding="none" radius="2xl" className="overflow-hidden min-w-0">
                    <div className="min-h-[2.125rem] px-3 pt-2.5 pb-1.5 flex items-center justify-between gap-2">
                      <TeamName
                        name={side.teamName}
                        leagueCode={fixture.league}
                        leagueName={fixture.leagueName || fixture.stage}
                        className="font-semibold text-base text-theme-main truncate block tracking-[-0.01em]"
                      />
                      <span className="text-2xs text-theme-sub uppercase tracking-[0.06em] font-medium shrink-0">{side.sideLabel}</span>
                    </div>

                    {displayedForm.length > 0 && (
                      <div className="px-3 pb-2 space-y-1 min-w-0">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-theme-sub font-medium">
                            {activeGroup ? `${activeGroup.competition} Form` : 'Form Guide'}
                          </span>
                          <span className="tabular-nums font-normal text-theme-dim">
                            Last {Math.min(10, displayedForm.length)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1 tabular-nums">
                          {displayedForm.map((r, i) => (
                            <span
                              key={i}
                              className={`w-[1.1875rem] h-[1.1875rem] rounded-full text-2xs leading-none font-bold flex items-center justify-center shrink-0 ${
                                r === 'W'
                                  ? side.winBgClass
                                  : r === 'D'
                                  ? 'bg-amber-400 text-slate-950'
                                  : 'bg-theme-live text-white'
                              }`}
                            >
                              {r}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className="px-2.5 pb-2 grid grid-cols-2 gap-1.5">
                      <StatTile label="Attack" value={side.attackStrength} tone={side.tone} surface="card" />
                      <StatTile label="Defense" value={side.defenseStrength} tone={side.tone} surface="card" />
                    </div>

                    {(side.recentMatches.length > 0 || side.hasStats) && (
                      <div className="min-h-[1.875rem] px-3 py-1 flex items-center justify-between tabular-nums text-sm">
                        <span className="text-theme-sub font-normal">
                          {activeGroup ? 'League Goals' : 'Total Goals (Last 10)'}
                        </span>
                        <span className="font-semibold text-theme-main">
                          {side.recentMatches.length > 0 ? displayedScored : side.goalsScored} scored · {side.recentMatches.length > 0 ? displayedConceded : side.goalsConceded} conceded
                        </span>
                      </div>
                    )}

                    {isLoadingH2H && side.recentMatches.length === 0 ? (
                      <div className="p-3 space-y-1.5">
                        {[1, 2, 3, 4, 5].map((i) => (
                          <div key={i} className="h-7 w-full rounded-lg bg-theme-card animate-pulse" />
                        ))}
                      </div>
                    ) : side.recentMatches.length > 0 ? (
                      <div className="pt-1 pb-1">
                        <div className="min-h-[1.875rem] px-3 py-1 flex items-center justify-between gap-2">
                          <SectionHeader
                            title={teamMatchesViewMode === 'BY_LEAGUE' ? 'Matches by League' : 'Recent Matches'}
                            size="sm"
                            className="w-full"
                          />
                          <span className="text-2xs tabular-nums text-theme-dim shrink-0">
                            {teamMatchesViewMode === 'BY_LEAGUE'
                              ? `${leagueGroups.length} ${leagueGroups.length === 1 ? 'league' : 'leagues'}`
                              : `${visibleMatches.length} of ${side.recentMatches.length}`}
                          </span>
                        </div>

                        {teamMatchesViewMode === 'LIST' && leagueGroups.length > 1 && (
                          <div className="px-3 pb-2 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
                            <button
                              type="button"
                              onClick={() => side.setLeagueFilter('ALL')}
                              className={`px-2 py-1 rounded-lg text-2xs font-medium whitespace-nowrap transition-colors cursor-pointer shrink-0 ${
                                !activeGroup
                                  ? 'bg-theme-primary text-theme-primary-text'
                                  : 'bg-theme-card text-theme-sub hover:bg-theme-subtle hover:text-theme-main border border-theme-subdued'
                              }`}
                            >
                              All ({Math.min(10, side.recentMatches.length)})
                            </button>
                            {leagueGroups.map((g) => {
                              const isSelected = activeGroup?.competition === g.competition;
                              return (
                                <button
                                  key={g.competition}
                                  type="button"
                                  onClick={() => side.setLeagueFilter(g.competition)}
                                  className={`px-2 py-1 rounded-lg text-2xs font-medium whitespace-nowrap transition-colors cursor-pointer shrink-0 ${
                                    isSelected
                                      ? 'bg-theme-primary text-theme-primary-text'
                                      : 'bg-theme-card text-theme-sub hover:bg-theme-subtle hover:text-theme-main border border-theme-subdued'
                                  }`}
                                >
                                  {g.competition} ({g.matches.length})
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {teamMatchesViewMode === 'BY_LEAGUE' ? (
                          <div className="space-y-2 px-2.5 pb-1.5">
                            {leagueGroups.map((group) => (
                              <div
                                key={group.competition}
                                className="rounded-xl bg-theme-card border border-theme-subdued overflow-hidden"
                              >
                                <div className="px-2.5 py-1.5 bg-theme-subtle/50 border-b border-theme-subdued flex items-center justify-between gap-2 min-w-0">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span className="text-xs font-semibold text-theme-main truncate">
                                      {group.competition}
                                    </span>
                                    {group.isCurrentLeague && (
                                      <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-theme-primary-subtle text-theme-primary shrink-0">
                                        Current
                                      </span>
                                    )}
                                  </div>
                                  <span className="text-[11px] tabular-nums text-theme-sub shrink-0">
                                    {group.wins}W-{group.draws}D-{group.losses}L · {group.goalsFor}:{group.goalsAgainst}
                                  </span>
                                </div>
                                <div className="divide-y divide-[var(--border-subdued)] tabular-nums text-sm">
                                  {group.matches.map((m, idx) => (
                                    <div key={idx} className="min-h-[2rem] px-2.5 py-1.5 flex items-center justify-between gap-2">
                                      <div className="flex items-center gap-1.5 min-w-0 flex-1">
                                        <span className="text-xs font-normal text-theme-dim shrink-0">{m.date}</span>
                                        <span
                                          className={`w-[0.875rem] text-center text-2xs font-semibold shrink-0 ${
                                            m.isHome ? 'text-theme-main' : 'text-theme-sub'
                                          }`}
                                        >
                                          {m.isHome ? 'H' : 'A'}
                                        </span>
                                        <span className="font-medium text-theme-main truncate">
                                          vs{' '}
                                          <TeamName
                                            name={m.opponent}
                                            leagueName={group.competition}
                                          />
                                        </span>
                                      </div>

                                      <div className="flex items-center gap-1.5 shrink-0">
                                        <span className="font-semibold text-theme-main">
                                          {m.goalsFor}-{m.goalsAgainst}
                                        </span>
                                        <span
                                          className={`w-[1.125rem] h-[1.125rem] rounded-full flex items-center justify-center text-2xs leading-none font-bold shrink-0 ${
                                            m.result === 'W'
                                              ? side.winBgClass
                                              : m.result === 'D'
                                              ? 'bg-amber-400 text-slate-950'
                                              : 'bg-theme-live text-white'
                                          }`}
                                        >
                                          {m.result}
                                        </span>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="divide-y divide-[var(--border-subdued)] tabular-nums text-sm">
                            {visibleMatches.map((m, idx) => {
                              const compTag = normalizeCompetitionTag(m.competition);
                              return (
                                <div key={idx} className="min-h-[2.25rem] px-3 py-1.5 flex items-center justify-between gap-2">
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1.5 min-w-0">
                                      <span className="text-xs font-normal text-theme-dim shrink-0">{m.date}</span>
                                      <span
                                        className={`w-[0.875rem] text-center text-2xs font-semibold shrink-0 ${
                                          m.isHome ? 'text-theme-main' : 'text-theme-sub'
                                        }`}
                                      >
                                        {m.isHome ? 'H' : 'A'}
                                      </span>
                                      <span className="font-medium text-theme-main truncate">
                                        vs{' '}
                                        <TeamName
                                          name={m.opponent}
                                          leagueName={compTag !== 'Other Competitions' ? compTag : fixture.leagueName}
                                        />
                                      </span>
                                    </div>
                                    {compTag !== 'Other Competitions' && (
                                      <div className="text-[11px] text-theme-dim truncate mt-0.5">
                                        {compTag}
                                      </div>
                                    )}
                                  </div>

                                  <div className="flex items-center gap-1.5 shrink-0">
                                    <span className="font-semibold text-theme-main">
                                      {m.goalsFor}-{m.goalsAgainst}
                                    </span>
                                    <span
                                      className={`w-[1.125rem] h-[1.125rem] rounded-full flex items-center justify-center text-2xs leading-none font-bold shrink-0 ${
                                        m.result === 'W'
                                          ? side.winBgClass
                                          : m.result === 'D'
                                          ? 'bg-amber-400 text-slate-950'
                                          : 'bg-theme-live text-white'
                                      }`}
                                    >
                                      {m.result}
                                    </span>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="py-5 text-center text-sm text-theme-sub">No recent matches found</div>
                    )}
                  </Card>
                );
              })}
            </div>
          </div>
        )}

        {/* TAB 5: PREDICTIONS */}
        {activeTab === 'PREDICTIONS' && (() => {
          type MarketTileItem = {
            key: string;
            shortLabel: string;
            fullName: string;
            probability: number;
            odds: number;
            isMelbetOdds: boolean;
            isSelected: boolean;
          };

          type MarketSectionGroup = {
            sectionId: string;
            sectionTitle: string;
            sectionOrder: number;
            columnsClass: string;
            category: Exclude<MarketCategoryFilter, 'ALL'>;
            items: MarketTileItem[];
          };

          const sectionMap = new Map<string, MarketSectionGroup>();

          for (const market of allMarketsList) {
            if (marketCategoryFilter !== 'ALL' && market.category !== marketCategoryFilter) {
              continue;
            }
            const { odds: betOdds, isMelbet } = getOddsForMarket(market.key, market.probability);
            const tile: MarketTileItem = {
              key: market.key,
              shortLabel: formatSportsbookMarketLabel(market.key, market.name),
              fullName: market.name,
              probability: market.probability,
              odds: betOdds,
              isMelbetOdds: isMelbet,
              isSelected: isSel(market.key),
            };
            const existing = sectionMap.get(market.sectionId);
            if (existing) {
              existing.items.push(tile);
            } else {
              sectionMap.set(market.sectionId, {
                sectionId: market.sectionId,
                sectionTitle: market.sectionTitle,
                sectionOrder: market.sectionOrder,
                columnsClass: market.columnsClass,
                category: market.category,
                items: [tile],
              });
            }
          }

          if (
            pred?.topCorrectScores &&
            pred.topCorrectScores.length > 0 &&
            (marketCategoryFilter === 'ALL' || marketCategoryFilter === 'SPECIALS')
          ) {
            sectionMap.set('correct-score', {
              sectionId: 'correct-score',
              sectionTitle: 'Correct Score',
              sectionOrder: 10,
              columnsClass: isPanel ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-3',
              category: 'SPECIALS',
              items: pred.topCorrectScores.slice(0, 6).map((cs) => {
                const csKey = `CORRECT_SCORE_${cs.homeGoals}_${cs.awayGoals}`;
                const { odds: csOdds, isMelbet } = getOddsForMarket(csKey, cs.probability);
                return {
                  key: csKey,
                  shortLabel: cs.score,
                  fullName: `Correct Score ${cs.score}`,
                  probability: cs.probability,
                  odds: csOdds,
                  isMelbetOdds: isMelbet,
                  isSelected: isSel(csKey),
                };
              }),
            });
          }

          const sections = Array.from(sectionMap.values())
            .sort((a, b) => a.sectionOrder - b.sectionOrder)
            .map((section) => {
              if (section.sectionId === 'combos') {
                const sortedCombos = section.items.slice().sort((a, b) => b.probability - a.probability);
                return { ...section, items: sortedCombos };
              }
              const sorted = section.items.slice().sort((a, b) => {
                const orderA = MARKET_KEY_SORT_ORDER[a.key] ?? 999;
                const orderB = MARKET_KEY_SORT_ORDER[b.key] ?? 999;
                if (orderA !== orderB) return orderA - orderB;
                return b.probability - a.probability;
              });
              return { ...section, items: sorted };
            });

          const toggleSection = (sectionId: string) => {
            setCollapsedMarketSections((prev) => ({
              ...prev,
              [sectionId]: !prev[sectionId],
            }));
          };

          const getProbTextClass = (prob: number, selected: boolean) => {
            if (selected) return 'text-theme-primary-text/90';
            if (prob >= 0.65) return 'text-theme-success';
            if (prob >= 0.5) return 'text-theme-info';
            if (prob >= 0.35) return 'text-theme-warning';
            return 'text-theme-dim';
          };

          return (
            <div className="space-y-2.5">
              {/* Top Model Recommendation or Non-Actionable Skip Notice */}
              {recommendedPick && (() => {
                const authKey = recommendedPick.key;
                const { odds: authOdds, isMelbet: isAuthMelbet } = getOddsForMarket(authKey, recommendedPick.probability);
                const isAuthSelected = isSel(authKey);
                const tier = recommendedPick.convictionTier;
                const isSkipSpot = tier === 'SKIP' || recommendedPick.probability < 0.55;

                if (isSkipSpot) {
                  return (
                    <div
                      aria-label={`Skip recommended — ${recommendedPick.selectionReason || 'No actionable edge / coin-flip risk'}`}
                      className="w-full rounded-2xl px-3.5 py-2.5 text-left flex items-center justify-between gap-3 bg-theme-subtle text-theme-main border border-theme-subdued"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-2xs font-bold uppercase tracking-[0.06em] text-theme-sub">
                            Skip · No Actionable Edge
                          </span>
                          {pred?.calibrationApplied && (
                            <>
                              <span aria-hidden="true" className="text-theme-dim text-2xs">·</span>
                              <span className="inline-flex items-center gap-0.5 text-2xs font-medium text-theme-success">
                                <ShieldCheck className="w-3 h-3" />
                                <span>Calibrated</span>
                              </span>
                            </>
                          )}
                        </div>
                        <div className="text-sm font-semibold text-theme-main mt-0.5">
                          No Bet Recommended (Coin-Flip / Thin Edge)
                        </div>
                        {recommendedPick.selectionReason && (
                          <p className="text-xs leading-snug mt-0.5 text-theme-sub line-clamp-2">
                            {recommendedPick.selectionReason}
                          </p>
                        )}
                      </div>
                      <span className="px-2 py-1 rounded-lg bg-theme-card border border-theme-subdued text-2xs font-bold uppercase tracking-wider text-theme-sub shrink-0">
                        SKIP
                      </span>
                    </div>
                  );
                }

                const tierLabel =
                  tier === 'ELITE'
                    ? 'Elite Conviction'
                    : tier === 'HIGH'
                    ? 'High Conviction'
                    : tier === 'MEDIUM'
                    ? 'Moderate'
                    : null;
                const tierCls = isAuthSelected
                  ? 'text-theme-primary-text/90'
                  : tier === 'ELITE'
                  ? 'text-theme-primary'
                  : tier === 'HIGH'
                  ? 'text-theme-success'
                  : 'text-theme-warning';

                return (
                  <button
                    type="button"
                    onClick={() => handleAddBet(authKey, recommendedPick.label, authOdds)}
                    aria-pressed={isAuthSelected}
                    aria-label={`${recommendedPick.label} — ${recommendedPick.probabilityFormatted}, odds ${authOdds.toFixed(2)}${isAuthSelected ? ' (Selected in Bet Slip)' : ''}`}
                    className={`w-full rounded-2xl px-3.5 py-2.5 text-left transition-[background-color,border-color,color,transform] duration-150 cursor-pointer flex items-center justify-between gap-3 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                      isAuthSelected
                        ? 'bg-theme-primary text-theme-primary-text'
                        : 'bg-theme-card-elevated hover:bg-theme-subtle text-theme-main border border-theme-subdued'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span
                          className={`text-2xs font-bold uppercase tracking-[0.06em] ${
                            isAuthSelected ? 'text-theme-primary-text/90' : 'text-theme-primary'
                          }`}
                        >
                          Model Recommendation
                        </span>
                        {tierLabel && (
                          <>
                            <span aria-hidden="true" className={isAuthSelected ? 'text-theme-primary-text/50 text-2xs' : 'text-theme-dim text-2xs'}>·</span>
                            <span className={`text-2xs font-semibold uppercase tracking-[0.05em] ${tierCls}`}>
                              {tierLabel}
                            </span>
                          </>
                        )}
                        {pred?.calibrationApplied && (
                          <>
                            <span aria-hidden="true" className={isAuthSelected ? 'text-theme-primary-text/50 text-2xs' : 'text-theme-dim text-2xs'}>·</span>
                            <span
                              className={`inline-flex items-center gap-0.5 text-2xs font-medium ${
                                isAuthSelected ? 'text-theme-primary-text/85' : 'text-theme-success'
                              }`}
                            >
                              <ShieldCheck className="w-3 h-3" />
                              <span>Calibrated</span>
                            </span>
                          </>
                        )}
                      </div>
                      <div className="text-base font-bold tracking-[-0.01em] truncate mt-0.5">
                        {recommendedPick.label}
                      </div>
                      {recommendedPick.selectionReason && (
                        <p
                          className={`text-xs leading-snug mt-0.5 line-clamp-2 ${
                            isAuthSelected ? 'text-theme-primary-text/80' : 'text-theme-sub'
                          }`}
                        >
                          {recommendedPick.selectionReason}
                        </p>
                      )}
                    </div>

                    <div
                      className="text-right tabular-nums shrink-0 leading-tight"
                      title={
                        isAuthMelbet
                          ? `Melbet odd: ${authOdds.toFixed(2)}`
                          : `Model fair odd: ${authOdds.toFixed(2)} (Melbet odd unavailable)`
                      }
                    >
                      <span
                        className={`block text-base font-bold ${
                          isAuthSelected ? 'text-theme-primary-text' : 'text-theme-primary'
                        }`}
                      >
                        {authOdds.toFixed(2)}
                      </span>
                      <span
                        className={`block text-xs font-semibold mt-0.5 ${getProbTextClass(recommendedPick.probability, isAuthSelected)}`}
                      >
                        <span className="opacity-80 font-medium">{isAuthMelbet ? 'Melbet' : 'Fair'}</span> · {recommendedPick.probabilityFormatted}
                      </span>
                    </div>
                  </button>
                );
              })()}

              {/* Best Melbet Value Edge Callout */}
              {pred?.bestValueBet &&
                pred.bestValueBet.evEdge > 0 &&
                !isDisallowedMarketKey(pred.bestValueBet.key) &&
                isAboveMinRecommendationOdds(pred.bestValueBet.probability, pred.bestValueBet.marketOdds) &&
                recommendedPick?.convictionTier !== 'SKIP' && (() => {
                const vb = pred.bestValueBet;
                const isVbSelected = isSel(vb.key);
                const evPct = (vb.evEdge * 100).toFixed(1);
                const kellyPct = (vb.kellyFraction * 100).toFixed(1);
                const probPct = (vb.probability * 100).toFixed(1);
                return (
                  <button
                    type="button"
                    onClick={() => handleAddBet(vb.key, vb.name, vb.marketOdds)}
                    aria-pressed={isVbSelected}
                    className={`w-full rounded-2xl px-3.5 py-2 text-left transition-[background-color,border-color,color,transform] duration-150 cursor-pointer flex items-center justify-between gap-3 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                      isVbSelected
                        ? 'bg-theme-primary text-theme-primary-text'
                        : 'bg-theme-card hover:bg-theme-subtle text-theme-main border border-theme-subdued'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap tabular-nums">
                        <span
                          className={`text-2xs font-bold uppercase tracking-[0.06em] ${
                            isVbSelected ? 'text-theme-primary-text/90' : 'text-theme-success'
                          }`}
                        >
                          Melbet Value Edge (+{evPct}% EV)
                        </span>
                        {vb.kellyFraction > 0 && (
                          <>
                            <span aria-hidden="true" className={isVbSelected ? 'text-theme-primary-text/50 text-2xs' : 'text-theme-dim text-2xs'}>·</span>
                            <span className={`text-2xs font-medium ${isVbSelected ? 'text-theme-primary-text/80' : 'text-theme-sub'}`}>
                              Kelly {kellyPct}%
                            </span>
                          </>
                        )}
                      </div>
                      <div className="text-sm font-semibold truncate mt-0.5">
                        {vb.name}
                      </div>
                    </div>

                    <div className="text-right tabular-nums shrink-0 leading-tight">
                      <span
                        className={`block text-sm font-bold ${
                          isVbSelected ? 'text-theme-primary-text' : 'text-theme-primary'
                        }`}
                      >
                        @{vb.marketOdds.toFixed(2)}
                      </span>
                      <span
                        className={`block text-2xs font-semibold mt-0.5 ${
                          isVbSelected ? 'text-theme-primary-text/90' : 'text-theme-sub'
                        }`}
                      >
                        {probPct}% model
                      </span>
                    </div>
                  </button>
                );
              })()}

              {/* Sportsbook Grouped Market Predictions Container */}
              <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden">
                {/* Top Horizontal Underline Filter Bar */}
                {availableMarketTabs.length > 1 && (
                  <div
                    role="tablist"
                    aria-label="Filter match predictions by market"
                    className="px-2 flex items-center gap-1 overflow-x-auto no-scrollbar bg-theme-subtle border-b border-theme-subdued"
                  >
                    {availableMarketTabs.map((tab) => {
                      const isActive = marketCategoryFilter === tab.id;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={isActive}
                          onClick={() => {
                            setMarketCategoryFilter(tab.id);
                            if (tab.id === 'COMBOS') {
                              setComboSubFilter('ALL');
                            }
                          }}
                          className={`relative min-h-[2.25rem] px-2.5 text-xs font-bold uppercase tracking-[0.05em] whitespace-nowrap shrink-0 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent ${
                            isActive
                              ? 'text-theme-primary'
                              : 'text-theme-sub hover:text-theme-main'
                          }`}
                        >
                          <span>{tab.label}</span>
                          {isActive && (
                            <span
                              aria-hidden="true"
                              className="absolute inset-x-2 bottom-0 h-[2px] rounded-full bg-theme-primary"
                            />
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* Collapsible Market Sections */}
                {sections.length === 0 ? (
                  <div className="py-6 text-center text-sm text-theme-sub">No predictions found</div>
                ) : (
                  <div className="divide-y divide-[var(--border-subdued)]">
                    {sections.map((section) => {
                      const isCollapsed = Boolean(collapsedMarketSections[section.sectionId]);
                      const isCombosSection = section.sectionId === 'combos';
                      const visibleItems =
                        isCombosSection && comboSubFilter !== 'ALL'
                          ? section.items.filter((item) => getComboSubGroup(item.key) === comboSubFilter)
                          : section.items;

                      return (
                        <section key={section.sectionId} aria-labelledby={`section-heading-${section.sectionId}`}>
                          <button
                            id={`section-heading-${section.sectionId}`}
                            type="button"
                            onClick={() => toggleSection(section.sectionId)}
                            aria-expanded={!isCollapsed}
                            aria-controls={`section-body-${section.sectionId}`}
                            className="w-full min-h-[2.25rem] px-3 py-1.5 flex items-center justify-between gap-2 text-left hover:bg-theme-subtle transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="text-xs font-bold uppercase tracking-[0.04em] text-theme-main truncate">
                                {section.sectionTitle}
                              </span>
                            </div>
                          </button>

                          <div
                            id={`section-body-${section.sectionId}`}
                            data-open={!isCollapsed ? 'true' : 'false'}
                            aria-hidden={isCollapsed}
                            className="accordion-grid"
                          >
                            <div className="accordion-inner">
                              {isCombosSection && section.items.length > 0 && (
                                <div className="px-3 pb-2 flex items-center gap-1 overflow-x-auto no-scrollbar">
                                  <div className="flex items-center gap-1 p-0.5 bg-theme-subtle border border-theme-subdued rounded-lg">
                                    {COMBO_SUBFILTER_META.map((sub) => {
                                      const subCount =
                                        sub.id === 'ALL'
                                          ? section.items.length
                                          : section.items.filter((c) => getComboSubGroup(c.key) === sub.id).length;
                                      if (sub.id !== 'ALL' && subCount === 0) return null;
                                      const isSubActive = comboSubFilter === sub.id;
                                      return (
                                        <button
                                          key={sub.id}
                                          type="button"
                                          onClick={() => setComboSubFilter(sub.id)}
                                          className={`h-[1.5rem] px-2.5 rounded-md text-2xs font-semibold whitespace-nowrap transition-colors cursor-pointer shrink-0 ${
                                            isSubActive
                                              ? 'bg-theme-primary text-theme-primary-text'
                                              : 'text-theme-sub hover:text-theme-main'
                                          }`}
                                        >
                                          {sub.label} ({subCount})
                                        </button>
                                      );
                                    })}
                                  </div>
                                </div>
                              )}

                              <div className={`px-3 pb-3 pt-0.5 grid gap-1.5 ${isPanel && isCombosSection ? 'grid-cols-1' : section.columnsClass}`}>
                                {visibleItems.map((item) => {
                                  const probPct = (item.probability * 100).toFixed(1);
                                  return (
                                    <button
                                      key={item.key}
                                      type="button"
                                      onClick={() => handleAddBet(item.key, item.fullName, item.odds)}
                                      aria-pressed={item.isSelected}
                                      title={
                                        item.isMelbetOdds
                                          ? `${item.fullName} — Melbet odd: ${item.odds.toFixed(2)}`
                                          : `${item.fullName} — Model fair odd: ${item.odds.toFixed(2)} (Melbet unavailable)`
                                      }
                                      aria-label={`${item.fullName} — ${probPct}% probability, ${item.isMelbetOdds ? 'Melbet' : 'Fair'} odds ${item.odds.toFixed(2)}${item.isSelected ? ' (Selected)' : ''}`}
                                      className={`min-h-[2.375rem] px-2.5 py-1.5 rounded-xl transition-[background-color,border-color,color,transform] duration-150 cursor-pointer flex items-center justify-between gap-2 text-left active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                                        item.isSelected
                                          ? 'bg-theme-primary text-theme-primary-text'
                                          : 'bg-theme-subtle hover:bg-theme-primary/15 border border-theme-subdued text-theme-main'
                                      }`}
                                    >
                                      <div className="min-w-0 flex items-center">
                                        <span className="text-sm font-semibold truncate">
                                          {item.shortLabel}
                                        </span>
                                      </div>

                                      <div className="text-right tabular-nums shrink-0 leading-tight">
                                        <span
                                          className={`block text-sm font-bold ${
                                            item.isSelected ? 'text-theme-primary-text' : 'text-theme-primary'
                                          }`}
                                        >
                                          {item.odds.toFixed(2)}
                                        </span>
                                        <span
                                          className={`block text-2xs font-semibold mt-0.5 ${getProbTextClass(item.probability, item.isSelected)}`}
                                        >
                                          <span className="opacity-80 font-medium">{item.isMelbetOdds ? 'Melbet' : 'Fair'}</span> · {probPct}%
                                        </span>
                                      </div>
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          </div>
                        </section>
                      );
                    })}
                  </div>
                )}
              </Card>
            </div>
          );
        })()}

        {/* TAB 6: STANDINGS */}
        {activeTab === 'STANDINGS' && (
          <div className="space-y-2.5">
            <LeagueStandings
              initialLeague={currentFixture.league || currentFixture.leagueName}
              leagueContext={{
                leagueUrl: currentFixture.leagueUrl,
                leagueName: currentFixture.leagueName,
              }}
              preloadedStandings={standingsTable}
              isLoadingPreloaded={isLoadingStandings}
              highlightTeams={{ homeTeam: currentFixture.homeTeam, awayTeam: currentFixture.awayTeam }}
              compact
              isLoadDataEnabled={isLoadDataEnabled}
            />
          </div>
        )}

        {/* TAB 7: TACTICS */}
        {activeTab === 'TACTICS' && (
          <div className="space-y-2.5">
            <TacticalAnalysis
              fixture={enrichedFixture}
              standingsTable={standingsTable}
              homeStanding={homeStandingInfo}
              awayStanding={awayStandingInfo}
              isLoadingStandings={isLoadingStandings}
              compact={isPanel}
            />
          </div>
        )}
        </div>
      </div>
    </div>
  );

  return panelContainer;
};
