import Database from 'better-sqlite3';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { normalizeDateStr } from '../core/dateUtils.js';
import { db } from '../core/db.js';
import { computeTeamEloTrend } from '../core/eloTrend.js';
import { teamMatchScore } from '../core/feedParser.js';
import { computeTeamFormTrend } from '../core/formTrend.js';
import { getLeagueAliases, isSimulationLeague } from '../core/leagueMapper.js';
import { resolveTierRuleFallback, toLeagueRuleContext } from '../core/leagueRules.js';
import {
  EvaluatedMarketDetail,
  evaluateFixtureForMarketFilter,
  evaluateMarketOutcome,
  getGenericMarketLabel,
  getHistoryMarketCategory,
  HistoryMarketCategory,
  isDisallowedMarketKey,
  normalizeMarketKey,
} from '../core/marketEvaluator.js';
import { isAboveMinRecommendationOdds } from '../core/oddsMath.js';
import { predictionsDb } from '../core/predictionsDb.js';
import { runtimeConstraints } from '../core/runtimeProfile.js';
import { isSqliteEnabled, sqliteDb } from '../core/sqliteClient.js';
import {
  cleanFixtureId,
  ConvictionTier,
  CorrectScoreProb,
  DEFAULT_ENGINE_SETTINGS,
  DixonColesParams,
  EloRatingBreakdown,
  Fixture,
  HeadToHeadMatchRecord,
  HeadToHeadMeasurement,
  LeagueRuleContext,
  LeagueRuleProfile,
  LeagueStandingEntry,
  LeagueStandingTable,
  MarketOption,
  MonteCarloSimulationSummary,
  MostLikelyOutcome,
  ScrapedMarketOdds,
  StandingsPredictionContext,
  TacticalContextBreakdown,
  TeamEloTrendPoint,
  TeamFormMatch,
  TeamFormTrendSummary,
  TeamStandingsSnapshot,
  TeamStatsSummary,
  TeamStrengthBreakdown,
  ValueBetRecommendation,
  VolatilityCalibrationContext,
  XGBreakdown,
} from '../core/types.js';

export type HistoryExportFormat = 'json' | 'csv' | 'sqlite';
export type HistoryExportMode = 'database' | 'imported';
export type HistoryExportScope = 'filtered' | 'all';

export interface HistoryExportSelectionItem {
  fixtureId: string;
  pickKey?: string;
  pickName?: string;
  pickCategory?: string;
  pickProb?: number;
  outcomeState?: 'WON' | 'LOST' | 'VOID' | 'PENDING';
}

export interface HistoryExportImportedItem {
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
  homeXG?: number | null;
  awayXG?: number | null;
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
  markets?: MarketOption[];
  actualOutcome?: 'HOME_WIN' | 'DRAW' | 'AWAY_WIN' | null;
  isCorrect?: boolean | null;
  evaluationState?: 'WON' | 'LOST' | 'VOID' | 'PENDING';
  pickKey?: string;
  pickName?: string;
  pickCategory?: string;
  pickProb?: number;
  outcomeState?: 'WON' | 'LOST' | 'VOID' | 'PENDING';
}

export interface HistoryExportRequest {
  format: HistoryExportFormat;
  mode: HistoryExportMode;
  scope: HistoryExportScope;
  selections?: HistoryExportSelectionItem[];
  importedItems?: HistoryExportImportedItem[];
  importedFileName?: string;
  filterSummary?: {
    marketCategory?: string;
    specificMarket?: string;
    selectedLeague?: string;
    searchQuery?: string;
    dateFilter?: string;
    probFilter?: string;
    outcomeFilter?: string;
    sortMode?: string;
  };
}

export interface TeamTacticalProfileExport {
  styleName: string;
  intensityLabel: string;
  buildUpStyle: string;
  defensiveShape: string;
  keyStrength: string;
  vulnerability: string;
  formRecord?: string;
}

export interface FullTeamExportProfile {
  teamName: string;
  badge?: string | null;
  eloRating?: number | null;
  eloDifference?: number | null;
  eloTrend: TeamEloTrendPoint[];
  strengthRating?: number | null;
  formDominance?: number | null;
  tableMomentum?: number | null;
  shotEfficiency?: number | null;
  venueModifier?: number | null;
  avgRecentOpponentStrength?: number | null;
  relativeScheduleDifficulty?: number | null;
  scheduleAdjustmentFactor?: number | null;
  attackStrength?: number | null;
  defenseStrength?: number | null;
  formMultiplier?: number | null;
  homeAttack?: number | null;
  homeDefense?: number | null;
  awayAttack?: number | null;
  awayDefense?: number | null;
  formScore?: number | null;
  recentForm: ('W' | 'D' | 'L')[];
  formTrend: TeamFormTrendSummary | null;
  matchesPlayed: number;
  goalsScored: number;
  goalsConceded: number;
  avgGoalsScored: number;
  avgGoalsConceded: number;
  opponentAdjustedXG?: number | null;
  opponentAdjustedXGA?: number | null;
  standingsSnapshot: TeamStandingsSnapshot | null;
  standingsAttackAnchor?: number | null;
  standingsDefenseAnchor?: number | null;
  standingsMotivationMultiplier?: number | null;
  standingsXgDeltaPercent?: number | null;
  tacticalProfile: TeamTacticalProfileExport | null;
  restDays?: number | null;
  fatigueAdjustment?: number | null;
  missingCount?: number | null;
  recentMatches: TeamFormMatch[];
  statsSummary: TeamStatsSummary | null;
}

export interface EvaluatedMarketExport extends MarketOption {
  category: Exclude<HistoryMarketCategory, 'ALL'>;
  outcome: 'WON' | 'LOST' | 'VOID' | 'PENDING';
  isCorrect: boolean | null;
}

export interface FullHistoryExportMatch {
  id: string;
  fixtureId: string;
  providerId: string;
  league: string;
  leagueName: string;
  leagueUrl?: string | null;
  stage?: string | null;
  country?: string | null;
  matchDate: string;
  kickOffTime: string;
  timestamp?: number | null;
  status: string;
  homeTeam: string;
  awayTeam: string;
  homeBadge?: string | null;
  awayBadge?: string | null;
  homeScore: number | null;
  awayScore: number | null;
  regulationTime?: string | null;
  penalties?: string | null;
  actualOutcome: 'HOME_WIN' | 'DRAW' | 'AWAY_WIN' | null;
  homeXG: number | null;
  awayXG: number | null;
  homeWinProb: number;
  drawProb: number;
  awayWinProb: number;
  over15Prob: number | null;
  over25Prob: number | null;
  over35Prob: number | null;
  bttsProb: number | null;
  tipKey: string;
  tipName: string;
  tipProb: number;
  pickCategory: Exclude<HistoryMarketCategory, 'ALL'>;
  evaluationState: 'WON' | 'LOST' | 'VOID' | 'PENDING';
  isCorrect: boolean | null;
  convictionTier?: ConvictionTier | null;
  convictionScore?: number | null;
  effectiveMinDepth?: number | null;
  selectionReason?: string | null;
  mostLikelyOutcome: MostLikelyOutcome | null;
  homeTeamInfo: FullTeamExportProfile;
  awayTeamInfo: FullTeamExportProfile;
  h2h: {
    matchesCount: number;
    homeWins: number;
    draws: number;
    awayWins: number;
    homeGoalsAvg: number;
    awayGoalsAvg: number;
    h2hMultiplierHome: number;
    h2hMultiplierAway: number;
    recentH2H: HeadToHeadMatchRecord[];
  } | null;
  standingsContext: StandingsPredictionContext | null;
  modelBreakdown: {
    modelType?: string | null;
    calibrationApplied?: boolean | null;
    calibrationVersion?: string | null;
    dixonColesParams?: DixonColesParams | null;
    xgBreakdown?: XGBreakdown | null;
    teamStrength?: TeamStrengthBreakdown | null;
    eloRatings?: EloRatingBreakdown | null;
    tacticalContext?: TacticalContextBreakdown | null;
    volatilityContext?: VolatilityCalibrationContext | null;
    leagueRuleContext?: LeagueRuleContext | null;
    monteCarlo?: MonteCarloSimulationSummary | null;
    topCorrectScores?: CorrectScoreProb[];
    bestValueBet?: ValueBetRecommendation | null;
  };
  marketOdds: ScrapedMarketOdds | null;
  markets: EvaluatedMarketExport[];
  statistics: Array<{ category: string; homeValue?: string; awayValue?: string }>;
  information: Array<{ category: string; value: string }>;
}

export interface HistoryExportSummary {
  totalMatches: number;
  settledCount: number;
  wonCount: number;
  lostCount: number;
  voidCount: number;
  pendingCount: number;
  accuracyPct: number;
  avgConfidencePct: number;
  withStandingsCount: number;
  withMelbetOddsCount: number;
  withStatisticsCount: number;
}

export interface HydratedHistoryExport {
  formatVersion: string;
  mode: HistoryExportMode;
  scope: HistoryExportScope;
  exportedAt: string;
  importedFileName?: string;
  filterSummary?: HistoryExportRequest['filterSummary'];
  summary: HistoryExportSummary;
  predictions: FullHistoryExportMatch[];
}

interface UpcomingExtraCache {
  homeStats?: TeamStatsSummary;
  awayStats?: TeamStatsSummary;
  information?: Array<{ category: string; value: string }>;
  statistics?: Array<{ category: string; homeValue?: string; awayValue?: string }>;
  restDaysHome?: number;
  restDaysAway?: number;
  stage?: string;
  leagueUrl?: string;
  homeBadge?: string;
  awayBadge?: string;
}

interface LocalExportCaches {
  measurementsMap: Map<string, HeadToHeadMeasurement>;
  scrapedMap: Map<string, any>;
  oddsMap: Map<string, ScrapedMarketOdds>;
  standingsByAlias: Map<string, LeagueStandingTable>;
  leagueRulesByAlias: Map<string, LeagueRuleProfile>;
  upcomingExtrasMap: Map<string, UpcomingExtraCache>;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function buildFallbackTeamStats(teamName: string, recentMatches: TeamFormMatch[]): TeamStatsSummary {
  const goalsScored = recentMatches.reduce((acc, m) => acc + (m.goalsFor || 0), 0);
  const goalsConceded = recentMatches.reduce((acc, m) => acc + (m.goalsAgainst || 0), 0);
  const matchesPlayed = recentMatches.length;

  return {
    teamName,
    homeAttack: 1.0,
    homeDefense: 1.0,
    awayAttack: 1.0,
    awayDefense: 1.0,
    recentForm: recentMatches.map((m) => m.result).slice(0, 5),
    formScore: 1.0,
    matchesPlayed,
    goalsScored,
    goalsConceded,
    avgGoalsScored: matchesPlayed > 0 ? Number((goalsScored / matchesPlayed).toFixed(2)) : 0,
    avgGoalsConceded: matchesPlayed > 0 ? Number((goalsConceded / matchesPlayed).toFixed(2)) : 0,
    recentMatches,
  };
}

function extractMissingCountFromInfo(
  information: Array<{ category: string; value: string }> | undefined,
  teamName: string
): number | null {
  if (!Array.isArray(information) || information.length === 0 || !teamName) return null;
  let count = 0;
  let matchedSection = false;
  const lowerTeam = teamName.toLowerCase();

  for (const item of information) {
    const cat = String(item.category || '').toLowerCase();
    const val = String(item.value || '').trim();
    if (!cat.includes('missing') && !cat.includes('injur') && !cat.includes('suspend')) continue;
    if (cat.includes(lowerTeam) || val.toLowerCase().startsWith(lowerTeam)) {
      matchedSection = true;
      const numericMatch = val.match(/(\d+)\s*(?:player|missing|out|absent)/i);
      if (numericMatch) {
        count += Number(numericMatch[1]);
      } else if (val && !/^none$/i.test(val)) {
        count += val.split(',').filter((x) => x.trim().length > 0).length || 1;
      }
    }
  }
  return matchedSection ? count : null;
}

function findStandingsTableForFixture(
  league: string | undefined,
  leagueName: string | undefined,
  standingsByAlias: Map<string, LeagueStandingTable>
): LeagueStandingTable | null {
  const candidates = [
    ...(league ? [league, ...getLeagueAliases(league)] : []),
    ...(leagueName ? [leagueName, ...getLeagueAliases(leagueName)] : []),
  ];
  for (const cand of candidates) {
    const key = String(cand || '').trim().toLowerCase();
    if (!key) continue;
    const found = standingsByAlias.get(key);
    if (found) return found;
  }
  return null;
}

function findTeamStandingInfo(
  table: LeagueStandingTable | null,
  teamName: string
): { entry: LeagueStandingEntry; totalTeams: number; groupName?: string } | null {
  if (!table || !teamName) return null;
  const groups =
    Array.isArray(table.groups) && table.groups.length > 0
      ? table.groups
      : Array.isArray(table.table) && table.table.length > 0
      ? [{ name: 'Standings', table: table.table }]
      : [];

  let bestScore = 0;
  let bestRes: { entry: LeagueStandingEntry; totalTeams: number; groupName?: string } | null = null;
  for (const grp of groups) {
    for (const entry of grp.table) {
      const score = teamMatchScore(teamName, entry.teamName);
      if (score > bestScore) {
        bestScore = score;
        bestRes = {
          entry,
          totalTeams: grp.table.length,
          groupName: grp.name && grp.name !== 'Standings' ? grp.name : undefined,
        };
      }
    }
  }
  return bestScore >= 60 ? bestRes : null;
}

function buildSnapshotFromEntry(info: {
  entry: LeagueStandingEntry;
  totalTeams: number;
  groupName?: string;
}): TeamStandingsSnapshot | null {
  const { entry, totalTeams, groupName } = info;
  if (!entry || entry.played <= 0) return null;
  const played = Math.max(1, entry.played);
  const resolvedTotal = Math.max(entry.rank || 1, totalTeams || 1);
  return {
    rank: entry.rank,
    totalTeams: resolvedTotal,
    played,
    won: entry.won,
    drawn: entry.drawn,
    lost: entry.lost,
    goalsFor: entry.goalsFor,
    goalsAgainst: entry.goalsAgainst,
    goalDifference: entry.goalDifference,
    points: entry.points,
    ppg: Number((entry.points / played).toFixed(2)),
    gfPerGame: Number((entry.goalsFor / played).toFixed(2)),
    gaPerGame: Number((entry.goalsAgainst / played).toFixed(2)),
    gdPerGame: Number((entry.goalDifference / played).toFixed(2)),
    form: entry.form && entry.form.length > 0 ? entry.form.slice(0, 5) : undefined,
    zoneCode: entry.zoneCode,
    zoneLabel: entry.zoneLabel,
    groupName: groupName && groupName !== 'Standings' ? groupName : undefined,
    reliabilityWeight: Number((played / (played + 6)).toFixed(3)),
  };
}

function computeTableAvgGoalsPerGame(
  standingsTable: LeagueStandingTable | null,
  preferredGroupName?: string
): number {
  if (!standingsTable) return 1.35;
  let rows: LeagueStandingEntry[] = standingsTable.table || [];
  if (Array.isArray(standingsTable.groups) && standingsTable.groups.length > 0) {
    const matched = preferredGroupName
      ? standingsTable.groups.find((g) => g.name === preferredGroupName)
      : standingsTable.groups[0];
    if (matched && matched.table.length > 0) {
      rows = matched.table;
    }
  }
  let totalGF = 0;
  let totalPlayed = 0;
  for (const r of rows) {
    if (r.played > 0 && Number.isFinite(r.goalsFor)) {
      totalGF += r.goalsFor;
      totalPlayed += r.played;
    }
  }
  if (totalPlayed <= 0 || totalGF <= 0) return 1.35;
  return Number(Math.max(0.65, Math.min(2.5, totalGF / totalPlayed)).toFixed(2));
}

function classifyZoneTier(snap?: TeamStandingsSnapshot | null): 'TITLE' | 'PLAYOFF' | 'RELEGATION' | 'MIDTABLE' {
  if (!snap) return 'MIDTABLE';
  const z = (snap.zoneCode || '').toLowerCase();
  const lbl = (snap.zoneLabel || '').toLowerCase();
  if (z.startsWith('r') || lbl.includes('relegat')) return 'RELEGATION';
  if (
    z.startsWith('q') ||
    lbl.includes('champion') ||
    lbl.includes('promot') ||
    lbl.includes('title') ||
    lbl.includes('europa') ||
    lbl.includes('conference')
  ) {
    return 'TITLE';
  }
  if (z.startsWith('p') || lbl.includes('playoff') || lbl.includes('play-off')) return 'PLAYOFF';
  if (snap.totalTeams >= 10) {
    if (snap.rank <= Math.max(2, Math.round(snap.totalTeams * 0.2))) return 'TITLE';
    if (snap.rank >= snap.totalTeams - Math.max(2, Math.round(snap.totalTeams * 0.15)) + 1) return 'RELEGATION';
  }
  return 'MIDTABLE';
}

function computeFormPointsRate(form?: ('W' | 'D' | 'L')[]): number | null {
  if (!form || form.length === 0) return null;
  let pts = 0;
  for (const r of form) {
    if (r === 'W') pts += 3;
    else if (r === 'D') pts += 1;
  }
  return pts / (form.length * 3);
}

function formatRecentFormRecord(form?: ('W' | 'D' | 'L')[]): string | undefined {
  if (!form || form.length === 0) return undefined;
  let w = 0;
  let d = 0;
  let l = 0;
  for (const r of form) {
    if (r === 'W') w++;
    else if (r === 'D') d++;
    else l++;
  }
  return `${w}W-${d}D-${l}L`;
}

function deriveTeamTacticalProfile(params: {
  isHome: boolean;
  snap?: TeamStandingsSnapshot | null;
  tableAvg: number;
  attackPower: number;
  defensePower: number;
  teamXG?: number | null;
  recentForm?: ('W' | 'D' | 'L')[];
}): TeamTacticalProfileExport {
  const { isHome, snap, tableAvg, attackPower, defensePower, teamXG, recentForm } = params;

  if (snap) {
    const safeAvg = Math.max(0.65, tableAvg);
    const attackRatio = snap.gfPerGame / safeAvg;
    const defenseRatio = snap.gaPerGame / safeAvg;
    const rankPct = snap.totalTeams > 1 ? (snap.rank - 1) / (snap.totalTeams - 1) : 0.5;
    const formRate = computeFormPointsRate(snap.form || recentForm);
    const formBoost = formRate !== null ? (formRate - 0.5) * 14 : 0;
    const intensityScore = Math.round(
      Math.max(48, Math.min(96, 62 + (attackRatio - 1) * 24 + (1 - rankPct) * 16 + formBoost + (isHome ? 3 : 0)))
    );
    const formRecord = formatRecentFormRecord(snap.form || recentForm);
    const zoneTier = classifyZoneTier(snap);

    let styleName = 'Mid-Table Balance';
    let buildUpStyle = 'Mixed Progression';
    let defensiveShape = '4-2-3-1 Mid Block';

    if (rankPct <= 0.25 && attackRatio >= 1.18 && defenseRatio <= 0.95) {
      styleName = 'High-Press Control';
      buildUpStyle = 'Vertical Overloads';
      defensiveShape = '4-3-3 High Press';
    } else if (attackRatio >= 1.12 && defenseRatio >= 1.06) {
      styleName = 'Vertical Transition';
      buildUpStyle = 'Rapid Vertical';
      defensiveShape = '4-2-3-1 Transition';
    } else if (defenseRatio <= 0.85 && attackRatio < 1.12) {
      styleName = 'Defensive Control';
      buildUpStyle = 'Measured Counters';
      defensiveShape = '4-4-2 / 5-3-2 Block';
    } else if (rankPct >= 0.72 || zoneTier === 'RELEGATION' || (attackRatio < 0.86 && defenseRatio > 1.08)) {
      styleName = 'Low-Block Counter';
      buildUpStyle = 'Direct Long';
      defensiveShape = '5-4-1 Low Block';
    }

    const attackDiffPct = Math.round((attackRatio - 1) * 100);
    const defenseDiffPct = Math.round((1 - defenseRatio) * 100);

    const keyStrength =
      attackRatio >= 1.1 && attackRatio - 1 >= 1 - defenseRatio
        ? `${snap.gfPerGame.toFixed(2)} GF/M (${attackDiffPct >= 0 ? `+${attackDiffPct}%` : `${attackDiffPct}%`}) · ${snap.ppg.toFixed(2)} PPG`
        : defenseRatio <= 0.9
        ? `${snap.gaPerGame.toFixed(2)} GA/M (${defenseDiffPct}% tighter)`
        : snap.ppg >= 1.5
        ? `${snap.points} pts / ${snap.played} MP · ${snap.gdPerGame >= 0 ? '+' : ''}${snap.gdPerGame.toFixed(2)} GD/M`
        : `${snap.won}W-${snap.drawn}D-${snap.lost}L (${snap.played} MP)`;

    const vulnerability =
      defenseRatio >= 1.1
        ? `${snap.gaPerGame.toFixed(2)} GA/M vs ${safeAvg.toFixed(2)} avg`
        : attackRatio <= 0.88
        ? `${snap.gfPerGame.toFixed(2)} GF/M scoring`
        : formRate !== null && formRate < 0.35
        ? `Recent form: ${formRecord}`
        : `${snap.gdPerGame >= 0 ? '+' : ''}${snap.gdPerGame.toFixed(2)} GD/M`;

    return {
      styleName,
      intensityLabel: `Press ${intensityScore}/100`,
      buildUpStyle,
      defensiveShape,
      keyStrength,
      vulnerability,
      formRecord,
    };
  }

  const effectiveXG = teamXG ?? 1.25;
  const highAttack = attackPower >= 1.12 || effectiveXG >= 1.6;
  const tightDefense = defensePower <= 0.9;
  const intensityScore = Math.round(Math.max(50, Math.min(92, 66 + (attackPower - 1) * 28 + (1 - defensePower) * 18)));
  const formRecord = formatRecentFormRecord(recentForm);

  const styleName =
    highAttack && tightDefense
      ? 'Front-Foot Control'
      : highAttack
      ? 'Attacking Verticality'
      : tightDefense
      ? 'Compact Block'
      : 'Balanced Posture';

  return {
    styleName,
    intensityLabel: `Index ${intensityScore}/100`,
    buildUpStyle: highAttack ? 'Progressive Short' : 'Transition Support',
    defensiveShape: tightDefense ? 'Compact Low-Mid' : '4-2-3-1 Shape',
    keyStrength: `${attackPower.toFixed(2)} att · ${effectiveXG.toFixed(2)} xG`,
    vulnerability: `${defensePower.toFixed(2)} def index`,
    formRecord,
  };
}

function loadLocalExportCaches(fixtureIds: string[]): LocalExportCaches {
  const measurementsMap = db.getAllPredictionMeasurements();
  const scrapedList = db.getFlashscoreScrapedMatches(undefined, { includeJsonBlobs: true });
  const scrapedMap = new Map<string, any>();
  for (const s of scrapedList) {
    if (!s?.matchId) continue;
    const rawId = String(s.matchId);
    const clean = cleanFixtureId(rawId);
    scrapedMap.set(rawId, s);
    if (clean) {
      scrapedMap.set(clean, s);
      scrapedMap.set(`fs_${clean}`, s);
      scrapedMap.set(`mb_${clean}`, s);
    }
  }

  const oddsMap = db.getAllMatchOddsCache();

  const standingsByAlias = new Map<string, LeagueStandingTable>();
  for (const tbl of db.getAllLeagueStandingsTables()) {
    const keys = [
      tbl.leagueCode,
      tbl.leagueName,
      ...(tbl.leagueCode ? getLeagueAliases(tbl.leagueCode) : []),
      ...(tbl.leagueName ? getLeagueAliases(tbl.leagueName) : []),
    ];
    for (const k of keys) {
      const norm = String(k || '').trim().toLowerCase();
      if (norm && !standingsByAlias.has(norm)) {
        standingsByAlias.set(norm, tbl);
      }
    }
  }

  const leagueRulesByAlias = new Map<string, LeagueRuleProfile>();
  for (const rule of db.getAllLeagueRules()) {
    const keys = [
      rule.league_id,
      rule.league_name,
      ...(rule.league_id ? getLeagueAliases(rule.league_id) : []),
      ...(rule.league_name ? getLeagueAliases(rule.league_name) : []),
    ];
    for (const k of keys) {
      const norm = String(k || '').trim().toLowerCase();
      if (norm && !leagueRulesByAlias.has(norm)) {
        leagueRulesByAlias.set(norm, rule);
      }
    }
  }

  const upcomingExtrasMap = new Map<string, UpcomingExtraCache>();
  if (isSqliteEnabled() && fixtureIds.length > 0) {
    try {
      const candidateIds = new Set<string>();
      for (const rawId of fixtureIds) {
        if (!rawId) continue;
        const cId = cleanFixtureId(rawId);
        candidateIds.add(rawId);
        if (cId) {
          candidateIds.add(cId);
          candidateIds.add(`fs_${cId}`);
          candidateIds.add(`mb_${cId}`);
        }
      }
      const idList = Array.from(candidateIds);
      const CHUNK_SIZE = 400;
      for (let i = 0; i < idList.length; i += CHUNK_SIZE) {
        const chunk = idList.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = sqliteDb
          .prepare(
            `SELECT id, league_url, stage, home_badge, away_badge, rest_days_home, rest_days_away,
                    home_stats_json, away_stats_json, information_json, statistics_json
             FROM upcoming_fixtures
             WHERE id IN (${placeholders})`
          )
          .all(...chunk) as any[];
        for (const r of rows) {
          const entry: UpcomingExtraCache = {
            homeStats: safeJsonParse(r.home_stats_json, undefined),
            awayStats: safeJsonParse(r.away_stats_json, undefined),
            information: safeJsonParse(r.information_json, undefined),
            statistics: safeJsonParse(r.statistics_json, undefined),
            restDaysHome: r.rest_days_home !== null && r.rest_days_home !== undefined ? Number(r.rest_days_home) : undefined,
            restDaysAway: r.rest_days_away !== null && r.rest_days_away !== undefined ? Number(r.rest_days_away) : undefined,
            stage: r.stage ? String(r.stage) : undefined,
            leagueUrl: r.league_url ? String(r.league_url) : undefined,
            homeBadge: r.home_badge ? String(r.home_badge) : undefined,
            awayBadge: r.away_badge ? String(r.away_badge) : undefined,
          };
          const rawId = String(r.id);
          const clean = cleanFixtureId(rawId);
          upcomingExtrasMap.set(rawId, entry);
          if (clean) {
            upcomingExtrasMap.set(clean, entry);
            upcomingExtrasMap.set(`fs_${clean}`, entry);
            upcomingExtrasMap.set(`mb_${clean}`, entry);
          }
        }
      }
    } catch (err: any) {
      console.warn('[HistoryExport] Non-fatal error preloading upcoming_fixtures extras:', err?.message);
    }
  }

  return {
    measurementsMap,
    scrapedMap,
    oddsMap,
    standingsByAlias,
    leagueRulesByAlias,
    upcomingExtrasMap,
  };
}

function findCachedLeagueRule(
  league: string | undefined,
  leagueName: string | undefined,
  stage: string | undefined,
  leagueRulesByAlias: Map<string, LeagueRuleProfile>
): LeagueRuleContext {
  const candidates = [
    ...(league ? [league, ...getLeagueAliases(league)] : []),
    ...(leagueName ? [leagueName, ...getLeagueAliases(leagueName)] : []),
  ];
  for (const cand of candidates) {
    const norm = String(cand || '').trim().toLowerCase();
    if (!norm) continue;
    const matched = leagueRulesByAlias.get(norm);
    if (matched) return toLeagueRuleContext(matched);
  }
  return resolveTierRuleFallback(league, leagueName, stage);
}

function enrichFixtureIntoExportMatch(
  f: Fixture,
  caches: LocalExportCaches | null,
  selectionOverride?: HistoryExportSelectionItem
): FullHistoryExportMatch {
  const cleanId = cleanFixtureId(f.id);
  const upExtra = caches
    ? caches.upcomingExtrasMap.get(f.id) || caches.upcomingExtrasMap.get(cleanId) || caches.upcomingExtrasMap.get(`fs_${cleanId}`) || caches.upcomingExtrasMap.get(`mb_${cleanId}`)
    : undefined;
  const scraped = caches
    ? caches.scrapedMap.get(f.id) || caches.scrapedMap.get(cleanId) || caches.scrapedMap.get(`fs_${cleanId}`) || caches.scrapedMap.get(`mb_${cleanId}`)
    : undefined;
  const cachedMeas = caches
    ? caches.measurementsMap.get(f.id) || caches.measurementsMap.get(cleanId) || caches.measurementsMap.get(`fs_${cleanId}`) || caches.measurementsMap.get(`mb_${cleanId}`)
    : undefined;
  const cachedOdds = caches
    ? caches.oddsMap.get(cleanId) || caches.oddsMap.get(f.id) || caches.oddsMap.get(`mb_${cleanId}`)
    : undefined;

  const h2hMeas =
    f.measurements?.h2h ||
    f.prediction?.measurements?.h2h ||
    cachedMeas ||
    undefined;

  const recentMatchesHome = f.homeStats?.recentMatches || h2hMeas?.homeRecentMatches || [];
  const recentMatchesAway = f.awayStats?.recentMatches || h2hMeas?.awayRecentMatches || [];

  const homeStats: TeamStatsSummary | null =
    f.homeStats ||
    upExtra?.homeStats ||
    (recentMatchesHome.length > 0 ? buildFallbackTeamStats(f.homeTeam, recentMatchesHome) : null);

  const awayStats: TeamStatsSummary | null =
    f.awayStats ||
    upExtra?.awayStats ||
    (recentMatchesAway.length > 0 ? buildFallbackTeamStats(f.awayTeam, recentMatchesAway) : null);

  const statistics =
    (Array.isArray(f.statistics) && f.statistics.length > 0
      ? f.statistics
      : undefined) ||
    (Array.isArray(upExtra?.statistics) && upExtra.statistics.length > 0
      ? upExtra.statistics
      : undefined) ||
    (Array.isArray(scraped?.statistics) && scraped.statistics.length > 0
      ? scraped.statistics
      : []);

  const rawInfo =
    (Array.isArray(f.information) && f.information.length > 0
      ? f.information
      : undefined) ||
    (Array.isArray(upExtra?.information) && upExtra.information.length > 0
      ? upExtra.information
      : undefined) ||
    (Array.isArray(scraped?.information) && scraped.information.length > 0
      ? scraped.information
      : undefined);

  const statusUpper = String(f.status || 'SCHEDULED').toUpperCase();
  const hasScore =
    f.score?.home !== undefined &&
    f.score?.home !== null &&
    f.score?.away !== undefined &&
    f.score?.away !== null &&
    !isNaN(Number(f.score.home)) &&
    !isNaN(Number(f.score.away));
  const homeScore = hasScore ? Number(f.score!.home) : null;
  const awayScore = hasScore ? Number(f.score!.away) : null;

  const information =
    rawInfo && rawInfo.length > 0
      ? rawInfo
      : [
          { category: 'Match Date', value: normalizeDateStr(f.matchDate) },
          { category: 'Competition', value: f.leagueName || f.league || 'League' },
          {
            category: 'Status',
            value:
              statusUpper === 'FINISHED'
                ? 'Full Time'
                : statusUpper === 'LIVE'
                ? 'Live'
                : statusUpper,
          },
          ...(hasScore ? [{ category: 'Result', value: `${homeScore} - ${awayScore}` }] : []),
        ];

  const resolvedOdds: ScrapedMarketOdds | null =
    (f.marketOdds?.provider === 'MELBET' ? f.marketOdds : undefined) ||
    (f.prediction?.marketOdds?.provider === 'MELBET' ? f.prediction.marketOdds : undefined) ||
    (cachedOdds?.provider === 'MELBET' ? cachedOdds : null);

  const pred = f.prediction;
  const leagueRuleContext: LeagueRuleContext =
    pred?.leagueRuleContext ||
    (caches
      ? findCachedLeagueRule(f.league, f.leagueName, f.stage || upExtra?.stage || scraped?.stage, caches.leagueRulesByAlias)
      : resolveTierRuleFallback(f.league, f.leagueName, f.stage));

  // Standings context resolution (from prediction snapshot OR matched standings table)
  let standingsContext: StandingsPredictionContext | null = pred?.standingsContext || null;
  let homeSnap: TeamStandingsSnapshot | null = standingsContext?.home || null;
  let awaySnap: TeamStandingsSnapshot | null = standingsContext?.away || null;
  let tableAvg = standingsContext?.tableAvgGoalsPerGame || 1.35;

  if (caches && (!homeSnap || !awaySnap)) {
    const tbl = findStandingsTableForFixture(f.league, f.leagueName, caches.standingsByAlias);
    if (tbl) {
      const hInfo = !homeSnap ? findTeamStandingInfo(tbl, f.homeTeam) : null;
      const aInfo = !awaySnap ? findTeamStandingInfo(tbl, f.awayTeam) : null;
      if (hInfo) homeSnap = buildSnapshotFromEntry(hInfo);
      if (aInfo) awaySnap = buildSnapshotFromEntry(aInfo);
      const matchedGroup =
        homeSnap?.groupName && awaySnap?.groupName && homeSnap.groupName === awaySnap.groupName
          ? homeSnap.groupName
          : homeSnap?.groupName || awaySnap?.groupName || standingsContext?.groupName;
      tableAvg = computeTableAvgGoalsPerGame(tbl, matchedGroup);
      if (!standingsContext && (homeSnap || awaySnap)) {
        const safeAvg = Math.max(0.65, tableAvg);
        standingsContext = {
          leagueCode: tbl.leagueCode || f.league,
          leagueName: tbl.leagueName || f.leagueName,
          season: tbl.season,
          groupName: matchedGroup,
          home: homeSnap || undefined,
          away: awaySnap || undefined,
          tableAvgGoalsPerGame: tableAvg,
          attackAnchorHome: homeSnap ? Number(Math.max(0.55, Math.min(1.85, homeSnap.gfPerGame / safeAvg)).toFixed(2)) : 1.0,
          defenseAnchorHome: homeSnap ? Number(Math.max(0.55, Math.min(1.85, homeSnap.gaPerGame / safeAvg)).toFixed(2)) : 1.0,
          attackAnchorAway: awaySnap ? Number(Math.max(0.55, Math.min(1.85, awaySnap.gfPerGame / safeAvg)).toFixed(2)) : 1.0,
          defenseAnchorAway: awaySnap ? Number(Math.max(0.55, Math.min(1.85, awaySnap.gaPerGame / safeAvg)).toFixed(2)) : 1.0,
          motivationMultiplierHome: 1.0,
          motivationMultiplierAway: 1.0,
          rankDiff: homeSnap && awaySnap ? awaySnap.rank - homeSnap.rank : undefined,
          pointsDiff: homeSnap && awaySnap ? homeSnap.points - awaySnap.points : undefined,
          ppgDiff: homeSnap && awaySnap ? Number((homeSnap.ppg - awaySnap.ppg).toFixed(2)) : undefined,
        };
      }
    }
  }

  // Evaluate markets & resolve active pick
  const filterEval = evaluateFixtureForMarketFilter(f, 'ALL', 'AUTO');
  const rawMarkets =
    (Array.isArray(f.markets) && f.markets.length > 0 ? f.markets : [])
      .filter((m) => !isDisallowedMarketKey(m.key));

  // Merge market evaluation outcomes cleanly
  const evalByKey = new Map<string, EvaluatedMarketDetail>();
  for (const em of filterEval.allEvaluatedMarkets) {
    evalByKey.set(String(em.key), em);
  }

  const markets: EvaluatedMarketExport[] = rawMarkets.map((m) => {
    const key = String(m.key);
    const matched = evalByKey.get(key);
    const outcome: 'WON' | 'LOST' | 'VOID' | 'PENDING' = hasScore
      ? matched?.outcome || evaluateMarketOutcome(key, homeScore!, awayScore!)
      : 'PENDING';
    return {
      ...m,
      category: matched?.category || getHistoryMarketCategory(key),
      outcome,
      isCorrect: outcome === 'WON' ? true : outcome === 'LOST' ? false : null,
    };
  });

  // Fallback if fixture didn't carry f.markets array
  if (markets.length === 0 && filterEval.allEvaluatedMarkets.length > 0) {
    for (const em of filterEval.allEvaluatedMarkets) {
      const outcome: 'WON' | 'LOST' | 'VOID' | 'PENDING' = hasScore ? em.outcome : 'PENDING';
      markets.push({
        key: em.key as MarketOption['key'],
        name: em.name,
        probability: em.probability,
        isBanker: em.probability >= DEFAULT_ENGINE_SETTINGS.safeWinThreshold,
        category: em.category,
        outcome,
        isCorrect: outcome === 'WON' ? true : outcome === 'LOST' ? false : null,
      });
    }
  }

  const normalizedOverrideKey = selectionOverride?.pickKey ? normalizeMarketKey(selectionOverride.pickKey) : '';
  const defaultTipKey =
    normalizedOverrideKey ||
    filterEval.pickKey ||
    normalizeMarketKey(pred?.mostLikelyOutcome?.marketKey || f.mostLikelyOutcome?.marketKey || 'HOME_WIN') ||
    'HOME_WIN';
  const defaultTipProb =
    selectionOverride?.pickProb !== undefined && Number.isFinite(selectionOverride.pickProb)
      ? Number(selectionOverride.pickProb)
      : filterEval.topProb || pred?.mostLikelyOutcome?.probability || f.mostLikelyOutcome?.probability || 0;
  const defaultTipName =
    selectionOverride?.pickName ||
    filterEval.predictedLabel ||
    pred?.mostLikelyOutcome?.selection ||
    f.mostLikelyOutcome?.selection ||
    getGenericMarketLabel(defaultTipKey, f.homeTeam, f.awayTeam);
  const pickCategory =
    (selectionOverride?.pickCategory as Exclude<HistoryMarketCategory, 'ALL'>) ||
    filterEval.pickCategory ||
    getHistoryMarketCategory(defaultTipKey);

  let evaluationState: 'WON' | 'LOST' | 'VOID' | 'PENDING' = 'PENDING';
  if (selectionOverride?.outcomeState) {
    evaluationState = selectionOverride.outcomeState;
  } else if (hasScore) {
    evaluationState = evaluateMarketOutcome(defaultTipKey, homeScore!, awayScore!);
  }

  const isCorrect = evaluationState === 'WON' ? true : evaluationState === 'LOST' ? false : null;
  const actualOutcome: 'HOME_WIN' | 'DRAW' | 'AWAY_WIN' | null = hasScore
    ? homeScore! > awayScore!
      ? 'HOME_WIN'
      : awayScore! > homeScore!
      ? 'AWAY_WIN'
      : 'DRAW'
    : null;

  const volCoeff = pred?.volatilityContext?.volatilityCoefficient ?? leagueRuleContext.volatilityCoefficient ?? 1.0;

  const homeEloCurrent = pred?.eloRatings?.homeElo ?? homeStats?.eloRating ?? 1500;
  const awayEloCurrent = pred?.eloRatings?.awayElo ?? awayStats?.eloRating ?? 1500;
  const homeEloTrend =
    pred?.eloRatings?.homeEloTrend && pred.eloRatings.homeEloTrend.length > 0
      ? pred.eloRatings.homeEloTrend
      : computeTeamEloTrend(homeEloCurrent, homeStats?.recentMatches || recentMatchesHome, {
          limit: 5,
          volatilityCoefficient: volCoeff,
        });
  const awayEloTrend =
    pred?.eloRatings?.awayEloTrend && pred.eloRatings.awayEloTrend.length > 0
      ? pred.eloRatings.awayEloTrend
      : computeTeamEloTrend(awayEloCurrent, awayStats?.recentMatches || recentMatchesAway, {
          limit: 5,
          volatilityCoefficient: volCoeff,
        });

  const homeFormList = homeStats?.recentForm && homeStats.recentForm.length > 0
    ? homeStats.recentForm
    : (homeStats?.recentMatches || recentMatchesHome).map((m) => m.result).slice(0, 5);
  const awayFormList = awayStats?.recentForm && awayStats.recentForm.length > 0
    ? awayStats.recentForm
    : (awayStats?.recentMatches || recentMatchesAway).map((m) => m.result).slice(0, 5);

  const homeFormTrend = computeTeamFormTrend(homeStats?.recentMatches || recentMatchesHome, homeFormList) || null;
  const awayFormTrend = computeTeamFormTrend(awayStats?.recentMatches || recentMatchesAway, awayFormList) || null;

  const homeAttackPower = pred?.homeAttackStrength ?? homeStats?.homeAttack ?? 1.0;
  const homeDefensePower = pred?.homeDefenseStrength ?? homeStats?.homeDefense ?? 1.0;
  const awayAttackPower = pred?.awayAttackStrength ?? awayStats?.awayAttack ?? 1.0;
  const awayDefensePower = pred?.awayDefenseStrength ?? awayStats?.awayDefense ?? 1.0;

  const homeTacticalProfile = deriveTeamTacticalProfile({
    isHome: true,
    snap: homeSnap,
    tableAvg,
    attackPower: homeAttackPower,
    defensePower: homeDefensePower,
    teamXG: pred?.homeXG,
    recentForm: homeFormList,
  });

  const awayTacticalProfile = deriveTeamTacticalProfile({
    isHome: false,
    snap: awaySnap,
    tableAvg,
    attackPower: awayAttackPower,
    defensePower: awayDefensePower,
    teamXG: pred?.awayXG,
    recentForm: awayFormList,
  });

  const homeMissingCount = extractMissingCountFromInfo(information, f.homeTeam);
  const awayMissingCount = extractMissingCountFromInfo(information, f.awayTeam);

  const mlo = pred?.mostLikelyOutcome || f.mostLikelyOutcome || null;

  const homeTeamInfo: FullTeamExportProfile = {
    teamName: f.homeTeam,
    badge: f.homeBadge || upExtra?.homeBadge || scraped?.home?.image || null,
    eloRating: pred?.eloRatings?.homeElo ?? homeStats?.eloRating ?? null,
    eloDifference: pred?.eloRatings?.eloDifference ?? null,
    eloTrend: homeEloTrend,
    strengthRating: pred?.teamStrength?.homeStrengthRating ?? homeStats?.teamStrengthRating ?? null,
    formDominance: pred?.teamStrength?.formDominanceHome ?? null,
    tableMomentum: pred?.teamStrength?.tableMomentumHome ?? null,
    shotEfficiency: pred?.teamStrength?.shotEfficiencyHome ?? null,
    venueModifier: pred?.teamStrength?.venueModifierHome ?? null,
    avgRecentOpponentStrength:
      pred?.teamStrength?.avgRecentOpponentStrengthHome ??
      pred?.xgBreakdown?.avgRecentOpponentStrengthHome ??
      null,
    relativeScheduleDifficulty:
      pred?.teamStrength?.relativeScheduleDifficultyHome ??
      pred?.xgBreakdown?.relativeScheduleDifficultyHome ??
      null,
    scheduleAdjustmentFactor:
      pred?.teamStrength?.scheduleAdjustmentFactorHome ??
      pred?.xgBreakdown?.scheduleAdjustmentFactorHome ??
      null,
    attackStrength: pred?.homeAttackStrength ?? null,
    defenseStrength: pred?.homeDefenseStrength ?? null,
    formMultiplier: pred?.homeFormMultiplier ?? null,
    homeAttack: homeStats?.homeAttack ?? null,
    homeDefense: homeStats?.homeDefense ?? null,
    awayAttack: homeStats?.awayAttack ?? null,
    awayDefense: homeStats?.awayDefense ?? null,
    formScore: homeStats?.formScore ?? null,
    recentForm: homeFormList,
    formTrend: homeFormTrend,
    matchesPlayed: homeStats?.matchesPlayed ?? recentMatchesHome.length,
    goalsScored: homeStats?.goalsScored ?? recentMatchesHome.reduce((a, m) => a + (m.goalsFor || 0), 0),
    goalsConceded: homeStats?.goalsConceded ?? recentMatchesHome.reduce((a, m) => a + (m.goalsAgainst || 0), 0),
    avgGoalsScored: homeStats?.avgGoalsScored ?? 0,
    avgGoalsConceded: homeStats?.avgGoalsConceded ?? 0,
    opponentAdjustedXG: homeStats?.opponentAdjustedXG ?? pred?.xgBreakdown?.homeAdjustedXG ?? null,
    opponentAdjustedXGA: homeStats?.opponentAdjustedXGA ?? null,
    standingsSnapshot: homeSnap,
    standingsAttackAnchor: standingsContext?.attackAnchorHome ?? null,
    standingsDefenseAnchor: standingsContext?.defenseAnchorHome ?? null,
    standingsMotivationMultiplier: standingsContext?.motivationMultiplierHome ?? null,
    standingsXgDeltaPercent: standingsContext?.xgDeltaPercentHome ?? null,
    tacticalProfile: homeTacticalProfile,
    restDays: pred?.tacticalContext?.restDaysHome ?? f.restDaysHome ?? upExtra?.restDaysHome ?? null,
    fatigueAdjustment: pred?.tacticalContext?.fatigueAdjustmentHome ?? null,
    missingCount: homeMissingCount,
    recentMatches: homeStats?.recentMatches || recentMatchesHome,
    statsSummary: homeStats,
  };

  const awayTeamInfo: FullTeamExportProfile = {
    teamName: f.awayTeam,
    badge: f.awayBadge || upExtra?.awayBadge || scraped?.away?.image || null,
    eloRating: pred?.eloRatings?.awayElo ?? awayStats?.eloRating ?? null,
    eloDifference: pred?.eloRatings?.eloDifference !== undefined ? -pred.eloRatings.eloDifference : null,
    eloTrend: awayEloTrend,
    strengthRating: pred?.teamStrength?.awayStrengthRating ?? awayStats?.teamStrengthRating ?? null,
    formDominance: pred?.teamStrength?.formDominanceAway ?? null,
    tableMomentum: pred?.teamStrength?.tableMomentumAway ?? null,
    shotEfficiency: pred?.teamStrength?.shotEfficiencyAway ?? null,
    venueModifier: pred?.teamStrength?.venueModifierAway ?? null,
    avgRecentOpponentStrength:
      pred?.teamStrength?.avgRecentOpponentStrengthAway ??
      pred?.xgBreakdown?.avgRecentOpponentStrengthAway ??
      null,
    relativeScheduleDifficulty:
      pred?.teamStrength?.relativeScheduleDifficultyAway ??
      pred?.xgBreakdown?.relativeScheduleDifficultyAway ??
      null,
    scheduleAdjustmentFactor:
      pred?.teamStrength?.scheduleAdjustmentFactorAway ??
      pred?.xgBreakdown?.scheduleAdjustmentFactorAway ??
      null,
    attackStrength: pred?.awayAttackStrength ?? null,
    defenseStrength: pred?.awayDefenseStrength ?? null,
    formMultiplier: pred?.awayFormMultiplier ?? null,
    homeAttack: awayStats?.homeAttack ?? null,
    homeDefense: awayStats?.homeDefense ?? null,
    awayAttack: awayStats?.awayAttack ?? null,
    awayDefense: awayStats?.awayDefense ?? null,
    formScore: awayStats?.formScore ?? null,
    recentForm: awayFormList,
    formTrend: awayFormTrend,
    matchesPlayed: awayStats?.matchesPlayed ?? recentMatchesAway.length,
    goalsScored: awayStats?.goalsScored ?? recentMatchesAway.reduce((a, m) => a + (m.goalsFor || 0), 0),
    goalsConceded: awayStats?.goalsConceded ?? recentMatchesAway.reduce((a, m) => a + (m.goalsAgainst || 0), 0),
    avgGoalsScored: awayStats?.avgGoalsScored ?? 0,
    avgGoalsConceded: awayStats?.avgGoalsConceded ?? 0,
    opponentAdjustedXG: awayStats?.opponentAdjustedXG ?? pred?.xgBreakdown?.awayAdjustedXG ?? null,
    opponentAdjustedXGA: awayStats?.opponentAdjustedXGA ?? null,
    standingsSnapshot: awaySnap,
    standingsAttackAnchor: standingsContext?.attackAnchorAway ?? null,
    standingsDefenseAnchor: standingsContext?.defenseAnchorAway ?? null,
    standingsMotivationMultiplier: standingsContext?.motivationMultiplierAway ?? null,
    standingsXgDeltaPercent: standingsContext?.xgDeltaPercentAway ?? null,
    tacticalProfile: awayTacticalProfile,
    restDays: pred?.tacticalContext?.restDaysAway ?? f.restDaysAway ?? upExtra?.restDaysAway ?? null,
    fatigueAdjustment: pred?.tacticalContext?.fatigueAdjustmentAway ?? null,
    missingCount: awayMissingCount,
    recentMatches: awayStats?.recentMatches || recentMatchesAway,
    statsSummary: awayStats,
  };

  const recentH2H: HeadToHeadMatchRecord[] = h2hMeas?.recentH2H || (Array.isArray(f.h2hMatches) ? f.h2hMatches : []);
  const h2hSummary = h2hMeas
    ? {
        matchesCount: h2hMeas.matchesCount ?? recentH2H.length,
        homeWins: h2hMeas.homeWins ?? 0,
        draws: h2hMeas.draws ?? 0,
        awayWins: h2hMeas.awayWins ?? 0,
        homeGoalsAvg: Number((h2hMeas.homeGoalsAvg ?? 0).toFixed(2)),
        awayGoalsAvg: Number((h2hMeas.awayGoalsAvg ?? 0).toFixed(2)),
        h2hMultiplierHome: Number((h2hMeas.h2hMultiplierHome ?? 1.0).toFixed(3)),
        h2hMultiplierAway: Number((h2hMeas.h2hMultiplierAway ?? 1.0).toFixed(3)),
        recentH2H,
      }
    : recentH2H.length > 0
    ? {
        matchesCount: recentH2H.length,
        homeWins: recentH2H.filter((m) => m.winner === 'HOME').length,
        draws: recentH2H.filter((m) => m.winner === 'DRAW').length,
        awayWins: recentH2H.filter((m) => m.winner === 'AWAY').length,
        homeGoalsAvg: 0,
        awayGoalsAvg: 0,
        h2hMultiplierHome: 1.0,
        h2hMultiplierAway: 1.0,
        recentH2H,
      }
    : null;

  return {
    id: f.id,
    fixtureId: f.id,
    providerId: f.providerId || 'FLASHSCORE',
    league: f.league || f.leagueName || 'UNKNOWN',
    leagueName: f.leagueName || f.league || 'Unknown League',
    leagueUrl: f.leagueUrl || upExtra?.leagueUrl || null,
    stage: f.stage || upExtra?.stage || scraped?.stage || null,
    country: scraped?.country || null,
    matchDate: normalizeDateStr(f.matchDate),
    kickOffTime: f.kickOffTime || 'FT',
    timestamp: f.timestamp ?? null,
    status: statusUpper,
    homeTeam: f.homeTeam,
    awayTeam: f.awayTeam,
    homeBadge: f.homeBadge || upExtra?.homeBadge || scraped?.home?.image || null,
    awayBadge: f.awayBadge || upExtra?.awayBadge || scraped?.away?.image || null,
    homeScore,
    awayScore,
    regulationTime: f.resultDetails?.regulationTime || scraped?.regulationTime || null,
    penalties: f.resultDetails?.penalties || scraped?.penalties || null,
    actualOutcome,
    homeXG: pred?.homeXG !== undefined ? Number(pred.homeXG.toFixed(3)) : null,
    awayXG: pred?.awayXG !== undefined ? Number(pred.awayXG.toFixed(3)) : null,
    homeWinProb: Number((pred?.homeWinProb ?? 0).toFixed(4)),
    drawProb: Number((pred?.drawProb ?? 0).toFixed(4)),
    awayWinProb: Number((pred?.awayWinProb ?? 0).toFixed(4)),
    over15Prob: pred?.over15Prob !== undefined ? Number(pred.over15Prob.toFixed(4)) : null,
    over25Prob: pred?.over25Prob !== undefined ? Number(pred.over25Prob.toFixed(4)) : null,
    over35Prob: pred?.over35Prob !== undefined ? Number(pred.over35Prob.toFixed(4)) : null,
    bttsProb: pred?.bttsProb !== undefined ? Number(pred.bttsProb.toFixed(4)) : null,
    tipKey: defaultTipKey,
    tipName: defaultTipName,
    tipProb: Number(defaultTipProb.toFixed(4)),
    pickCategory,
    evaluationState,
    isCorrect,
    convictionTier: mlo?.convictionTier ?? null,
    convictionScore: mlo?.convictionScore ?? null,
    effectiveMinDepth: mlo?.effectiveMinDepth ?? null,
    selectionReason: mlo?.selectionReason ?? null,
    mostLikelyOutcome: mlo,
    homeTeamInfo,
    awayTeamInfo,
    h2h: h2hSummary,
    standingsContext,
    modelBreakdown: {
      modelType: pred?.modelType || null,
      calibrationApplied: pred?.calibrationApplied ?? null,
      calibrationVersion: pred?.calibrationVersion ?? null,
      dixonColesParams: pred?.dixonColesParams || null,
      xgBreakdown: pred?.xgBreakdown || null,
      teamStrength: pred?.teamStrength || null,
      eloRatings: pred?.eloRatings || null,
      tacticalContext: pred?.tacticalContext || null,
      volatilityContext: pred?.volatilityContext || null,
      leagueRuleContext,
      monteCarlo: pred?.monteCarlo || null,
      topCorrectScores: Array.isArray(pred?.topCorrectScores) ? pred!.topCorrectScores : [],
      bestValueBet:
        pred?.bestValueBet &&
        !isDisallowedMarketKey(pred.bestValueBet.key) &&
        isAboveMinRecommendationOdds(pred.bestValueBet.probability, pred.bestValueBet.marketOdds) &&
        mlo?.convictionTier !== 'SKIP'
          ? pred.bestValueBet
          : null,
    },
    marketOdds: resolvedOdds,
    markets,
    statistics,
    information,
  };
}

function buildSyntheticFixtureFromImportedItem(
  item: HistoryExportImportedItem,
  dbStored?: Fixture
): Fixture {
  if (dbStored) {
    const mergedScore =
      item.homeScore !== null &&
      item.homeScore !== undefined &&
      item.awayScore !== null &&
      item.awayScore !== undefined
        ? { home: Number(item.homeScore), away: Number(item.awayScore) }
        : dbStored.score;
    return {
      ...dbStored,
      status: (item.status as Fixture['status']) || dbStored.status,
      score: mergedScore,
      markets: Array.isArray(item.markets) && item.markets.length > 0 ? item.markets : dbStored.markets,
    };
  }

  const hw = Number(item.homeWinProb ?? 0);
  const dr = Number(item.drawProb ?? 0);
  const aw = Number(item.awayWinProb ?? 0);
  const hasScore =
    item.homeScore !== null &&
    item.homeScore !== undefined &&
    item.awayScore !== null &&
    item.awayScore !== undefined;

  return {
    id: item.fixtureId,
    providerId: 'FLASHSCORE',
    league: item.league || item.leagueName || 'UNKNOWN',
    leagueName: item.leagueName || item.league || 'Unknown League',
    matchDate: normalizeDateStr(item.matchDate),
    kickOffTime: item.kickOffTime || 'FT',
    homeTeam: item.homeTeam,
    awayTeam: item.awayTeam,
    status: ((item.status || (hasScore ? 'FINISHED' : 'SCHEDULED')).toUpperCase()) as Fixture['status'],
    score: hasScore ? { home: Number(item.homeScore), away: Number(item.awayScore) } : undefined,
    markets: Array.isArray(item.markets) ? item.markets : [],
    mostLikelyOutcome: item.tipKey
      ? {
          selection: item.tipName || item.tipKey,
          marketKey: normalizeMarketKey(item.tipKey) as MarketOption['key'],
          probability: Number(item.tipProb ?? 0),
          commentary: '',
        }
      : undefined,
    prediction: {
      homeXG: Number(item.homeXG ?? 1.25),
      awayXG: Number(item.awayXG ?? 1.05),
      homeWinProb: hw,
      drawProb: dr,
      awayWinProb: aw,
      over15Prob: Number(item.over15Prob ?? 0.65),
      over25Prob: Number(item.over25Prob ?? 0.45),
      over35Prob: Number(item.over35Prob ?? 0.22),
      bttsProb: Number(item.bttsProb ?? 0.48),
      topCorrectScores: [],
      homeAttackStrength: 1.0,
      homeDefenseStrength: 1.0,
      awayAttackStrength: 1.0,
      awayDefenseStrength: 1.0,
      homeFormMultiplier: 1.0,
      awayFormMultiplier: 1.0,
      probabilityMatrix: [],
    },
  };
}

export async function hydrateHistoryExportRecords(
  request: HistoryExportRequest
): Promise<HydratedHistoryExport> {
  const mode: HistoryExportMode = request.mode === 'imported' ? 'imported' : 'database';
  const scope: HistoryExportScope = request.scope === 'all' ? 'all' : 'filtered';
  const exportedAt = new Date().toISOString();

  let records: FullHistoryExportMatch[] = [];

  if (mode === 'database') {
    await db.init();
    await predictionsDb.init();

    const selections = Array.isArray(request.selections) ? request.selections : [];

    if (scope === 'filtered' && selections.length > 0) {
      const requestedIds = selections.map((s) => s.fixtureId).filter(Boolean);
      const predMap = predictionsDb.getPredictionsByIds(requestedIds);
      const caches = loadLocalExportCaches(requestedIds);

      for (const sel of selections) {
        const cleanId = cleanFixtureId(sel.fixtureId);
        const stored =
          predMap.get(sel.fixtureId) ||
          predMap.get(cleanId) ||
          predMap.get(`fs_${cleanId}`);
        if (!stored) continue;
        if (
          isSimulationLeague(
            stored.league,
            stored.leagueName,
            undefined,
            stored.leagueUrl,
            stored.stage,
            stored.homeTeam,
            stored.awayTeam
          )
        ) {
          continue;
        }
        records.push(enrichFixtureIntoExportMatch(stored, caches, sel));
      }
    } else if (scope === 'all') {
      const allHistorical = predictionsDb
        .getHistoricalPredictions({ limit: 0 })
        .filter(
          (f) =>
            f.prediction !== undefined &&
            f.status === 'FINISHED' &&
            f.score?.home !== undefined &&
            f.score?.away !== undefined &&
            !isSimulationLeague(
              f.league,
              f.leagueName,
              undefined,
              f.leagueUrl,
              f.stage,
              f.homeTeam,
              f.awayTeam
            )
        );

      const selMap = new Map<string, HistoryExportSelectionItem>();
      for (const sel of selections) {
        if (sel.fixtureId) selMap.set(sel.fixtureId, sel);
      }

      const caches = loadLocalExportCaches(allHistorical.map((f) => f.id));
      for (const stored of allHistorical) {
        records.push(enrichFixtureIntoExportMatch(stored, caches, selMap.get(stored.id)));
      }
    }
  } else {
    // Imported evaluation mode works whether SQLite is enabled or disabled!
    const importedItems = Array.isArray(request.importedItems) ? request.importedItems : [];
    const sqliteActive = isSqliteEnabled();
    let predMap = new Map<string, Fixture>();
    let caches: LocalExportCaches | null = null;

    if (sqliteActive && importedItems.length > 0) {
      await db.init();
      await predictionsDb.init();
      const ids = importedItems.map((i) => i.fixtureId).filter(Boolean);
      predMap = predictionsDb.getPredictionsByIds(ids);
      caches = loadLocalExportCaches(ids);
    }

    for (const item of importedItems) {
      const cleanId = cleanFixtureId(item.fixtureId);
      const dbStored = sqliteActive
        ? predMap.get(item.fixtureId) || predMap.get(cleanId) || predMap.get(`fs_${cleanId}`)
        : undefined;
      const synthetic = buildSyntheticFixtureFromImportedItem(item, dbStored);
      const selOverride: HistoryExportSelectionItem = {
        fixtureId: item.fixtureId,
        pickKey: item.pickKey || item.tipKey,
        pickName: item.pickName || item.tipName,
        pickCategory: item.pickCategory,
        pickProb: item.pickProb ?? item.tipProb,
        outcomeState: item.outcomeState || item.evaluationState,
      };
      records.push(enrichFixtureIntoExportMatch(synthetic, caches, selOverride));
    }
  }

  let wonCount = 0;
  let lostCount = 0;
  let voidCount = 0;
  let pendingCount = 0;
  let probSum = 0;
  let withStandingsCount = 0;
  let withMelbetOddsCount = 0;
  let withStatisticsCount = 0;

  for (const r of records) {
    if (r.evaluationState === 'WON') wonCount++;
    else if (r.evaluationState === 'LOST') lostCount++;
    else if (r.evaluationState === 'VOID') voidCount++;
    else pendingCount++;

    probSum += r.tipProb || 0;
    if (r.standingsContext || r.homeTeamInfo.standingsSnapshot || r.awayTeamInfo.standingsSnapshot) {
      withStandingsCount++;
    }
    if (r.marketOdds?.provider === 'MELBET') {
      withMelbetOddsCount++;
    }
    if (r.statistics && r.statistics.length > 0) {
      withStatisticsCount++;
    }
  }

  const settledCount = wonCount + lostCount;
  const accuracyPct = settledCount > 0 ? Number(((wonCount / settledCount) * 100).toFixed(1)) : 0;
  const avgConfidencePct = records.length > 0 ? Number(((probSum / records.length) * 100).toFixed(1)) : 0;

  return {
    formatVersion: '3.0',
    mode,
    scope,
    exportedAt,
    ...(request.importedFileName ? { importedFileName: request.importedFileName } : {}),
    ...(request.filterSummary ? { filterSummary: request.filterSummary } : {}),
    summary: {
      totalMatches: records.length,
      settledCount,
      wonCount,
      lostCount,
      voidCount,
      pendingCount,
      accuracyPct,
      avgConfidencePct,
      withStandingsCount,
      withMelbetOddsCount,
      withStatisticsCount,
    },
    predictions: records,
  };
}

export function buildHistoryJsonExport(hydrated: HydratedHistoryExport): string {
  const payload = {
    format: 'APEX_FULL_HISTORY_EVALUATION',
    version: hydrated.formatVersion,
    exportedAt: hydrated.exportedAt,
    mode: hydrated.mode,
    scope: hydrated.scope,
    ...(hydrated.importedFileName ? { importedFileName: hydrated.importedFileName } : {}),
    ...(hydrated.filterSummary ? { filterSummary: hydrated.filterSummary } : {}),
    count: hydrated.predictions.length,
    summary: hydrated.summary,
    predictions: hydrated.predictions,
  };
  return runtimeConstraints.isLowMemoryMode ? JSON.stringify(payload) : JSON.stringify(payload, null, 2);
}

/**
 * Neutralizes spreadsheet formula injection (CWE-1236) and safely RFC-4180 quotes CSV fields.
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = typeof value === 'object' ? JSON.stringify(value) : String(value);

  // Neutralize dangerous leading formula characters while keeping negative numbers intact
  const trimmedLeading = str.replace(/^ +/, '');
  const isNegativeNumeric = /^-?\d+(?:\.\d+)?$/.test(trimmedLeading);
  if (
    trimmedLeading.length > 0 &&
    (/^[=+@\t\r]/.test(trimmedLeading) || (trimmedLeading.startsWith('-') && !isNegativeNumeric))
  ) {
    str = `'${str}`;
  }

  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function summarizeRecentMatches(matches: TeamFormMatch[] | undefined): string {
  if (!Array.isArray(matches) || matches.length === 0) return '';
  return matches
    .slice(0, 5)
    .map((m) => `${m.date || ''} ${m.isHome ? 'vs' : '@'} ${m.opponent} (${m.goalsFor}-${m.goalsAgainst} ${m.result})`)
    .join(' | ');
}

function summarizeStatistics(stats: Array<{ category: string; homeValue?: string; awayValue?: string }> | undefined): string {
  if (!Array.isArray(stats) || stats.length === 0) return '';
  return stats.map((s) => `${s.category}: ${s.homeValue ?? '-'} / ${s.awayValue ?? '-'}`).join(' | ');
}

function summarizeInformation(info: Array<{ category: string; value: string }> | undefined): string {
  if (!Array.isArray(info) || info.length === 0) return '';
  return info.map((i) => `${i.category}: ${i.value}`).join(' | ');
}

function summarizeTopMarkets(markets: EvaluatedMarketExport[] | undefined): string {
  if (!Array.isArray(markets) || markets.length === 0) return '';
  return markets
    .slice()
    .sort((a, b) => b.probability - a.probability)
    .slice(0, 12)
    .map((m) => `${m.key}:${(m.probability * 100).toFixed(1)}%[${m.outcome}]`)
    .join(' | ');
}

export function buildHistoryCsvExport(hydrated: HydratedHistoryExport): string {
  const headers = [
    // Match Identity & Result
    'fixture_id',
    'match_date',
    'kick_off_time',
    'league_code',
    'league_name',
    'stage',
    'country',
    'status',
    'home_team',
    'away_team',
    'home_score',
    'away_score',
    'regulation_time',
    'penalties',
    'actual_outcome',
    // Active Evaluation Pick & Outcome
    'evaluated_pick_key',
    'evaluated_pick_name',
    'evaluated_pick_category',
    'evaluated_pick_prob_pct',
    'evaluation_state',
    'is_correct',
    'conviction_tier',
    'conviction_score',
    'selection_reason',
    // Model Core Probabilities & xG
    'home_xg',
    'away_xg',
    'home_win_prob_pct',
    'draw_prob_pct',
    'away_win_prob_pct',
    'over_15_prob_pct',
    'over_25_prob_pct',
    'over_35_prob_pct',
    'btts_prob_pct',
    'top_correct_score',
    'top_correct_score_prob_pct',
    // Melbet Odds & Best Value Bet
    'melbet_home_odds',
    'melbet_draw_odds',
    'melbet_away_odds',
    'melbet_over_25_odds',
    'melbet_btts_yes_odds',
    'best_value_market',
    'best_value_odds',
    'best_value_ev_pct',
    // Home Team Full Profile (from Match Details Modal)
    'home_elo',
    'home_strength_rating',
    'home_attack_strength',
    'home_defense_strength',
    'home_form_multiplier',
    'home_recent_form',
    'home_form_trend',
    'home_matches_played',
    'home_goals_scored',
    'home_goals_conceded',
    'home_avg_gf',
    'home_avg_ga',
    'home_adj_xg',
    'home_standings_rank',
    'home_standings_points',
    'home_standings_ppg',
    'home_standings_zone',
    'home_tactical_style',
    'home_tactical_intensity',
    'home_rest_days',
    'home_missing_count',
    'home_last5_matches',
    // Away Team Full Profile (from Match Details Modal)
    'away_elo',
    'away_strength_rating',
    'away_attack_strength',
    'away_defense_strength',
    'away_form_multiplier',
    'away_recent_form',
    'away_form_trend',
    'away_matches_played',
    'away_goals_scored',
    'away_goals_conceded',
    'away_avg_gf',
    'away_avg_ga',
    'away_adj_xg',
    'away_standings_rank',
    'away_standings_points',
    'away_standings_ppg',
    'away_standings_zone',
    'away_tactical_style',
    'away_tactical_intensity',
    'away_rest_days',
    'away_missing_count',
    'away_last5_matches',
    // H2H & Standings Context
    'h2h_matches_count',
    'h2h_home_wins',
    'h2h_draws',
    'h2h_away_wins',
    'h2h_home_goals_avg',
    'h2h_away_goals_avg',
    'standings_table_avg_gpg',
    // League Learning Rules
    'rule_tier',
    'rule_source',
    'rule_goal_scale',
    'rule_home_adv_scale',
    'rule_1x2_penalty',
    'rule_min_actionable_prob',
    'rule_straight_1x2_min_prob',
    'rule_volatility_coeff',
    // Match Statistics, Info & Evaluated Markets Summary
    'match_statistics_summary',
    'match_information_summary',
    'top_evaluated_markets',
  ];

  const lines: string[] = [headers.map(escapeCsvCell).join(',')];

  for (const m of hydrated.predictions) {
    const h = m.homeTeamInfo;
    const a = m.awayTeamInfo;
    const topCs = m.modelBreakdown.topCorrectScores?.[0];
    const bvb = m.modelBreakdown.bestValueBet;
    const rule = m.modelBreakdown.leagueRuleContext;

    const row = [
      m.fixtureId,
      m.matchDate,
      m.kickOffTime,
      m.league,
      m.leagueName,
      m.stage || '',
      m.country || '',
      m.status,
      m.homeTeam,
      m.awayTeam,
      m.homeScore,
      m.awayScore,
      m.regulationTime || '',
      m.penalties || '',
      m.actualOutcome || '',
      m.tipKey,
      m.tipName,
      m.pickCategory,
      Number((m.tipProb * 100).toFixed(1)),
      m.evaluationState,
      m.isCorrect === null ? '' : m.isCorrect ? 'TRUE' : 'FALSE',
      m.convictionTier || '',
      m.convictionScore ?? '',
      m.selectionReason || '',
      m.homeXG,
      m.awayXG,
      Number((m.homeWinProb * 100).toFixed(1)),
      Number((m.drawProb * 100).toFixed(1)),
      Number((m.awayWinProb * 100).toFixed(1)),
      m.over15Prob !== null ? Number((m.over15Prob * 100).toFixed(1)) : '',
      m.over25Prob !== null ? Number((m.over25Prob * 100).toFixed(1)) : '',
      m.over35Prob !== null ? Number((m.over35Prob * 100).toFixed(1)) : '',
      m.bttsProb !== null ? Number((m.bttsProb * 100).toFixed(1)) : '',
      topCs ? topCs.score : '',
      topCs ? Number((topCs.probability * 100).toFixed(1)) : '',
      m.marketOdds?.homeOdds ?? '',
      m.marketOdds?.drawOdds ?? '',
      m.marketOdds?.awayOdds ?? '',
      m.marketOdds?.over25Odds ?? '',
      m.marketOdds?.bttsYesOdds ?? '',
      bvb ? bvb.name : '',
      bvb ? bvb.marketOdds : '',
      bvb ? Number((bvb.evEdge * 100).toFixed(1)) : '',
      h.eloRating,
      h.strengthRating,
      h.attackStrength,
      h.defenseStrength,
      h.formMultiplier,
      h.recentForm.join(''),
      h.formTrend?.label || '',
      h.matchesPlayed,
      h.goalsScored,
      h.goalsConceded,
      h.avgGoalsScored,
      h.avgGoalsConceded,
      h.opponentAdjustedXG,
      h.standingsSnapshot?.rank ?? '',
      h.standingsSnapshot?.points ?? '',
      h.standingsSnapshot?.ppg ?? '',
      h.standingsSnapshot?.zoneLabel || h.standingsSnapshot?.zoneCode || '',
      h.tacticalProfile?.styleName || '',
      h.tacticalProfile?.intensityLabel || '',
      h.restDays,
      h.missingCount,
      summarizeRecentMatches(h.recentMatches),
      a.eloRating,
      a.strengthRating,
      a.attackStrength,
      a.defenseStrength,
      a.formMultiplier,
      a.recentForm.join(''),
      a.formTrend?.label || '',
      a.matchesPlayed,
      a.goalsScored,
      a.goalsConceded,
      a.avgGoalsScored,
      a.avgGoalsConceded,
      a.opponentAdjustedXG,
      a.standingsSnapshot?.rank ?? '',
      a.standingsSnapshot?.points ?? '',
      a.standingsSnapshot?.ppg ?? '',
      a.standingsSnapshot?.zoneLabel || a.standingsSnapshot?.zoneCode || '',
      a.tacticalProfile?.styleName || '',
      a.tacticalProfile?.intensityLabel || '',
      a.restDays,
      a.missingCount,
      summarizeRecentMatches(a.recentMatches),
      m.h2h?.matchesCount ?? '',
      m.h2h?.homeWins ?? '',
      m.h2h?.draws ?? '',
      m.h2h?.awayWins ?? '',
      m.h2h?.homeGoalsAvg ?? '',
      m.h2h?.awayGoalsAvg ?? '',
      m.standingsContext?.tableAvgGoalsPerGame ?? '',
      rule?.tier || '',
      rule?.source || '',
      rule?.goalScale ?? '',
      rule?.homeAdvScale ?? '',
      rule?.oneX2Penalty ?? '',
      rule?.minActionableProb ?? '',
      rule?.straight1X2MinProb ?? '',
      rule?.volatilityCoefficient ?? '',
      summarizeStatistics(m.statistics),
      summarizeInformation(m.information),
      summarizeTopMarkets(m.markets),
    ];

    lines.push(row.map(escapeCsvCell).join(','));
  }

  // UTF-8 BOM ensures clean Excel opening with international club characters
  return `\uFEFF${lines.join('\r\n')}`;
}

export interface HistorySqliteTempFileExport {
  tmpPath: string;
  sizeBytes: number;
  cleanup: () => void;
}

export function buildHistorySqliteTempFileExport(hydrated: HydratedHistoryExport): HistorySqliteTempFileExport {
  const realTmpDir = fs.realpathSync(os.tmpdir());
  const fileName = `apex_history_export_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.db`;
  const tmpPath = path.resolve(realTmpDir, fileName);
  if (!tmpPath.startsWith(realTmpDir + path.sep)) {
    throw new Error('Invalid temporary export path');
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const candidate of [tmpPath, `${tmpPath}-wal`, `${tmpPath}-shm`, `${tmpPath}-journal`]) {
      try {
        if (fs.existsSync(candidate)) {
          fs.unlinkSync(candidate);
        }
      } catch {}
    }
  };

  let exportDb: Database.Database | null = null;
  try {
    exportDb = new Database(tmpPath);
    // Single-file portable SQLite format without WAL sidecar dependency
    exportDb.pragma('journal_mode = DELETE');
    exportDb.pragma(`temp_store = ${runtimeConstraints.sqliteTempStore}`);
    exportDb.pragma('cache_size = -4096');
    exportDb.pragma('foreign_keys = ON');

    exportDb.exec(`
      CREATE TABLE export_metadata (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        format_version TEXT NOT NULL,
        mode TEXT NOT NULL,
        scope TEXT NOT NULL,
        exported_at TEXT NOT NULL,
        imported_file_name TEXT,
        filter_summary_json TEXT,
        total_matches INTEGER NOT NULL,
        settled_count INTEGER NOT NULL,
        won_count INTEGER NOT NULL,
        lost_count INTEGER NOT NULL,
        void_count INTEGER NOT NULL,
        pending_count INTEGER NOT NULL,
        accuracy_pct REAL NOT NULL,
        avg_confidence_pct REAL NOT NULL
      );

      CREATE TABLE matches (
        fixture_id TEXT PRIMARY KEY,
        provider_id TEXT,
        league TEXT,
        league_name TEXT,
        league_url TEXT,
        stage TEXT,
        country TEXT,
        match_date TEXT,
        kick_off_time TEXT,
        timestamp INTEGER,
        status TEXT,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        home_badge TEXT,
        away_badge TEXT,
        home_score INTEGER,
        away_score INTEGER,
        regulation_time TEXT,
        penalties TEXT,
        actual_outcome TEXT,
        home_xg REAL,
        away_xg REAL,
        home_win_prob REAL,
        draw_prob REAL,
        away_win_prob REAL,
        over_15_prob REAL,
        over_25_prob REAL,
        over_35_prob REAL,
        btts_prob REAL,
        tip_key TEXT,
        tip_name TEXT,
        tip_prob REAL,
        pick_category TEXT,
        evaluation_state TEXT,
        is_correct INTEGER,
        conviction_tier TEXT,
        conviction_score REAL,
        effective_min_depth INTEGER,
        selection_reason TEXT,
        model_type TEXT,
        calibration_applied INTEGER,
        calibration_version TEXT,
        dixon_coles_rho REAL,
        home_lambda REAL,
        away_mu REAL,
        melbet_home_odds REAL,
        melbet_draw_odds REAL,
        melbet_away_odds REAL,
        melbet_over25_odds REAL,
        melbet_btts_yes_odds REAL,
        best_value_key TEXT,
        best_value_name TEXT,
        best_value_odds REAL,
        best_value_ev REAL,
        standings_table_avg_gpg REAL,
        standings_rank_diff INTEGER,
        standings_points_diff INTEGER,
        standings_ppg_diff REAL,
        tactical_notes_json TEXT,
        monte_carlo_json TEXT,
        xg_breakdown_json TEXT,
        volatility_context_json TEXT,
        market_odds_json TEXT
      );

      CREATE TABLE team_profiles (
        fixture_id TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('HOME', 'AWAY')),
        team_name TEXT NOT NULL,
        badge TEXT,
        elo_rating REAL,
        elo_difference REAL,
        strength_rating REAL,
        form_dominance REAL,
        table_momentum REAL,
        shot_efficiency REAL,
        venue_modifier REAL,
        avg_recent_opponent_strength REAL,
        relative_schedule_difficulty REAL,
        schedule_adjustment_factor REAL,
        attack_strength REAL,
        defense_strength REAL,
        form_multiplier REAL,
        home_attack REAL,
        home_defense REAL,
        away_attack REAL,
        away_defense REAL,
        form_score REAL,
        recent_form TEXT,
        form_trend_direction TEXT,
        form_trend_label TEXT,
        form_trend_slope REAL,
        matches_played INTEGER,
        goals_scored INTEGER,
        goals_conceded INTEGER,
        avg_goals_scored REAL,
        avg_goals_conceded REAL,
        opponent_adjusted_xg REAL,
        opponent_adjusted_xga REAL,
        standings_rank INTEGER,
        standings_total_teams INTEGER,
        standings_played INTEGER,
        standings_won INTEGER,
        standings_drawn INTEGER,
        standings_lost INTEGER,
        standings_goals_for INTEGER,
        standings_goals_against INTEGER,
        standings_goal_diff INTEGER,
        standings_points INTEGER,
        standings_ppg REAL,
        standings_gf_per_game REAL,
        standings_ga_per_game REAL,
        standings_zone_code TEXT,
        standings_zone_label TEXT,
        standings_group_name TEXT,
        standings_attack_anchor REAL,
        standings_defense_anchor REAL,
        standings_motivation_multiplier REAL,
        standings_xg_delta_pct REAL,
        tactical_style TEXT,
        tactical_intensity TEXT,
        tactical_build_up TEXT,
        tactical_defensive_shape TEXT,
        tactical_key_strength TEXT,
        tactical_vulnerability TEXT,
        tactical_form_record TEXT,
        rest_days INTEGER,
        fatigue_adjustment REAL,
        missing_count INTEGER,
        elo_trend_json TEXT,
        PRIMARY KEY (fixture_id, side),
        FOREIGN KEY (fixture_id) REFERENCES matches(fixture_id) ON DELETE CASCADE
      );

      CREATE TABLE team_recent_matches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fixture_id TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('HOME', 'AWAY')),
        team_name TEXT NOT NULL,
        match_index INTEGER NOT NULL,
        match_date TEXT,
        opponent TEXT,
        is_home INTEGER,
        goals_for INTEGER,
        goals_against INTEGER,
        result TEXT,
        competition TEXT,
        shots_for INTEGER,
        shots_against INTEGER,
        shots_on_target_for INTEGER,
        shots_on_target_against INTEGER,
        opponent_strength REAL,
        opponent_elo REAL,
        opponent_rank INTEGER,
        FOREIGN KEY (fixture_id) REFERENCES matches(fixture_id) ON DELETE CASCADE
      );

      CREATE TABLE h2h_summaries (
        fixture_id TEXT PRIMARY KEY,
        matches_count INTEGER NOT NULL,
        home_wins INTEGER NOT NULL,
        draws INTEGER NOT NULL,
        away_wins INTEGER NOT NULL,
        home_goals_avg REAL,
        away_goals_avg REAL,
        h2h_multiplier_home REAL,
        h2h_multiplier_away REAL,
        FOREIGN KEY (fixture_id) REFERENCES matches(fixture_id) ON DELETE CASCADE
      );

      CREATE TABLE h2h_meetings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fixture_id TEXT NOT NULL,
        meeting_index INTEGER NOT NULL,
        match_date TEXT,
        home_team TEXT,
        away_team TEXT,
        score TEXT,
        winner TEXT,
        competition TEXT,
        FOREIGN KEY (fixture_id) REFERENCES matches(fixture_id) ON DELETE CASCADE
      );

      CREATE TABLE match_markets (
        fixture_id TEXT NOT NULL,
        market_key TEXT NOT NULL,
        market_name TEXT NOT NULL,
        category TEXT NOT NULL,
        probability REAL,
        is_banker INTEGER NOT NULL,
        is_most_likely INTEGER NOT NULL,
        market_odds REAL,
        ev_edge REAL,
        is_positive_ev INTEGER,
        kelly_stake_fraction REAL,
        outcome TEXT NOT NULL,
        is_correct INTEGER,
        PRIMARY KEY (fixture_id, market_key),
        FOREIGN KEY (fixture_id) REFERENCES matches(fixture_id) ON DELETE CASCADE
      );

      CREATE TABLE match_correct_scores (
        fixture_id TEXT NOT NULL,
        rank_index INTEGER NOT NULL,
        score TEXT NOT NULL,
        home_goals INTEGER NOT NULL,
        away_goals INTEGER NOT NULL,
        probability REAL NOT NULL,
        PRIMARY KEY (fixture_id, rank_index),
        FOREIGN KEY (fixture_id) REFERENCES matches(fixture_id) ON DELETE CASCADE
      );

      CREATE TABLE match_statistics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fixture_id TEXT NOT NULL,
        stat_index INTEGER NOT NULL,
        category TEXT NOT NULL,
        home_value TEXT,
        away_value TEXT,
        FOREIGN KEY (fixture_id) REFERENCES matches(fixture_id) ON DELETE CASCADE
      );

      CREATE TABLE match_information (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fixture_id TEXT NOT NULL,
        info_index INTEGER NOT NULL,
        category TEXT NOT NULL,
        value TEXT,
        FOREIGN KEY (fixture_id) REFERENCES matches(fixture_id) ON DELETE CASCADE
      );

      CREATE TABLE league_rules (
        fixture_id TEXT PRIMARY KEY,
        league_id TEXT,
        league_name TEXT,
        tier TEXT,
        tier_label TEXT,
        source TEXT,
        sample_size INTEGER,
        settled_predictions_count INTEGER,
        goal_scale REAL,
        home_adv_scale REAL,
        avg_goals_per_match REAL,
        empirical_draw_rate REAL,
        empirical_home_win_rate REAL,
        one_x2_penalty REAL,
        safe_market_boost REAL,
        min_team_depth INTEGER,
        min_actionable_prob REAL,
        straight_1x2_min_prob REAL,
        historical_hit_rate REAL,
        dixon_coles_rho REAL,
        volatility_coefficient REAL,
        rule_notes_json TEXT,
        FOREIGN KEY (fixture_id) REFERENCES matches(fixture_id) ON DELETE CASCADE
      );

      CREATE INDEX idx_matches_date ON matches(match_date DESC, kick_off_time DESC);
      CREATE INDEX idx_matches_league ON matches(league_name);
      CREATE INDEX idx_matches_eval_state ON matches(evaluation_state);
      CREATE INDEX idx_team_profiles_team ON team_profiles(team_name);
      CREATE INDEX idx_team_recent_fixture ON team_recent_matches(fixture_id, side);
      CREATE INDEX idx_match_markets_outcome ON match_markets(market_key, outcome);

      CREATE VIEW v_match_full_summary AS
      SELECT
        m.fixture_id,
        m.match_date,
        m.kick_off_time,
        m.league_name,
        m.home_team,
        m.away_team,
        m.home_score,
        m.away_score,
        m.tip_key,
        m.tip_name,
        m.tip_prob,
        m.evaluation_state,
        m.home_xg,
        m.away_xg,
        hp.elo_rating AS home_elo,
        hp.strength_rating AS home_strength,
        hp.standings_rank AS home_rank,
        hp.standings_ppg AS home_ppg,
        hp.tactical_style AS home_tactical_style,
        ap.elo_rating AS away_elo,
        ap.strength_rating AS away_strength,
        ap.standings_rank AS away_rank,
        ap.standings_ppg AS away_ppg,
        ap.tactical_style AS away_tactical_style,
        lr.tier AS league_rule_tier,
        lr.source AS league_rule_source
      FROM matches m
      LEFT JOIN team_profiles hp ON hp.fixture_id = m.fixture_id AND hp.side = 'HOME'
      LEFT JOIN team_profiles ap ON ap.fixture_id = m.fixture_id AND ap.side = 'AWAY'
      LEFT JOIN league_rules lr ON lr.fixture_id = m.fixture_id;
    `);

    const insertMetaStmt = exportDb.prepare(`
      INSERT INTO export_metadata (
        id, format_version, mode, scope, exported_at, imported_file_name, filter_summary_json,
        total_matches, settled_count, won_count, lost_count, void_count, pending_count,
        accuracy_pct, avg_confidence_pct
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertMatchStmt = exportDb.prepare(`
      INSERT INTO matches (
        fixture_id, provider_id, league, league_name, league_url, stage, country, match_date, kick_off_time,
        timestamp, status, home_team, away_team, home_badge, away_badge, home_score, away_score,
        regulation_time, penalties, actual_outcome, home_xg, away_xg, home_win_prob, draw_prob, away_win_prob,
        over_15_prob, over_25_prob, over_35_prob, btts_prob, tip_key, tip_name, tip_prob, pick_category,
        evaluation_state, is_correct, conviction_tier, conviction_score, effective_min_depth, selection_reason,
        model_type, calibration_applied, calibration_version, dixon_coles_rho, home_lambda, away_mu,
        melbet_home_odds, melbet_draw_odds, melbet_away_odds, melbet_over25_odds, melbet_btts_yes_odds,
        best_value_key, best_value_name, best_value_odds, best_value_ev,
        standings_table_avg_gpg, standings_rank_diff, standings_points_diff, standings_ppg_diff,
        tactical_notes_json, monte_carlo_json, xg_breakdown_json, volatility_context_json, market_odds_json
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
    `);

    const insertTeamProfileStmt = exportDb.prepare(`
      INSERT INTO team_profiles (
        fixture_id, side, team_name, badge, elo_rating, elo_difference, strength_rating,
        form_dominance, table_momentum, shot_efficiency, venue_modifier,
        avg_recent_opponent_strength, relative_schedule_difficulty, schedule_adjustment_factor,
        attack_strength, defense_strength, form_multiplier,
        home_attack, home_defense, away_attack, away_defense,
        form_score, recent_form, form_trend_direction, form_trend_label, form_trend_slope,
        matches_played, goals_scored, goals_conceded, avg_goals_scored, avg_goals_conceded,
        opponent_adjusted_xg, opponent_adjusted_xga,
        standings_rank, standings_total_teams, standings_played, standings_won, standings_drawn, standings_lost,
        standings_goals_for, standings_goals_against, standings_goal_diff, standings_points, standings_ppg,
        standings_gf_per_game, standings_ga_per_game, standings_zone_code, standings_zone_label, standings_group_name,
        standings_attack_anchor, standings_defense_anchor, standings_motivation_multiplier, standings_xg_delta_pct,
        tactical_style, tactical_intensity, tactical_build_up, tactical_defensive_shape,
        tactical_key_strength, tactical_vulnerability, tactical_form_record,
        rest_days, fatigue_adjustment, missing_count, elo_trend_json
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
    `);

    const insertRecentMatchStmt = exportDb.prepare(`
      INSERT INTO team_recent_matches (
        fixture_id, side, team_name, match_index, match_date, opponent, is_home,
        goals_for, goals_against, result, competition,
        shots_for, shots_against, shots_on_target_for, shots_on_target_against,
        opponent_strength, opponent_elo, opponent_rank
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertH2hSummaryStmt = exportDb.prepare(`
      INSERT INTO h2h_summaries (
        fixture_id, matches_count, home_wins, draws, away_wins,
        home_goals_avg, away_goals_avg, h2h_multiplier_home, h2h_multiplier_away
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertH2hMeetingStmt = exportDb.prepare(`
      INSERT INTO h2h_meetings (
        fixture_id, meeting_index, match_date, home_team, away_team, score, winner, competition
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertMarketStmt = exportDb.prepare(`
      INSERT OR REPLACE INTO match_markets (
        fixture_id, market_key, market_name, category, probability,
        is_banker, is_most_likely, market_odds, ev_edge, is_positive_ev,
        kelly_stake_fraction, outcome, is_correct
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertCorrectScoreStmt = exportDb.prepare(`
      INSERT INTO match_correct_scores (
        fixture_id, rank_index, score, home_goals, away_goals, probability
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);

    const insertStatisticStmt = exportDb.prepare(`
      INSERT INTO match_statistics (fixture_id, stat_index, category, home_value, away_value)
      VALUES (?, ?, ?, ?, ?)
    `);

    const insertInfoStmt = exportDb.prepare(`
      INSERT INTO match_information (fixture_id, info_index, category, value)
      VALUES (?, ?, ?, ?)
    `);

    const insertLeagueRuleStmt = exportDb.prepare(`
      INSERT INTO league_rules (
        fixture_id, league_id, league_name, tier, tier_label, source,
        sample_size, settled_predictions_count, goal_scale, home_adv_scale,
        avg_goals_per_match, empirical_draw_rate, empirical_home_win_rate,
        one_x2_penalty, safe_market_boost, min_team_depth,
        min_actionable_prob, straight_1x2_min_prob, historical_hit_rate,
        dixon_coles_rho, volatility_coefficient, rule_notes_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const runExportTx = exportDb.transaction(() => {
      const s = hydrated.summary;
      insertMetaStmt.run(
        hydrated.formatVersion,
        hydrated.mode,
        hydrated.scope,
        hydrated.exportedAt,
        hydrated.importedFileName ?? null,
        hydrated.filterSummary ? JSON.stringify(hydrated.filterSummary) : null,
        s.totalMatches,
        s.settledCount,
        s.wonCount,
        s.lostCount,
        s.voidCount,
        s.pendingCount,
        s.accuracyPct,
        s.avgConfidencePct
      );

      for (const m of hydrated.predictions) {
        const dc = m.modelBreakdown.dixonColesParams;
        const bvb = m.modelBreakdown.bestValueBet;
        const sc = m.standingsContext;

        insertMatchStmt.run(
          m.fixtureId,
          m.providerId,
          m.league,
          m.leagueName,
          m.leagueUrl ?? null,
          m.stage ?? null,
          m.country ?? null,
          m.matchDate,
          m.kickOffTime,
          m.timestamp ?? null,
          m.status,
          m.homeTeam,
          m.awayTeam,
          m.homeBadge ?? null,
          m.awayBadge ?? null,
          m.homeScore,
          m.awayScore,
          m.regulationTime ?? null,
          m.penalties ?? null,
          m.actualOutcome ?? null,
          m.homeXG,
          m.awayXG,
          m.homeWinProb,
          m.drawProb,
          m.awayWinProb,
          m.over15Prob,
          m.over25Prob,
          m.over35Prob,
          m.bttsProb,
          m.tipKey,
          m.tipName,
          m.tipProb,
          m.pickCategory,
          m.evaluationState,
          m.isCorrect === null ? null : m.isCorrect ? 1 : 0,
          m.convictionTier ?? null,
          m.convictionScore ?? null,
          m.effectiveMinDepth ?? null,
          m.selectionReason ?? null,
          m.modelBreakdown.modelType ?? null,
          m.modelBreakdown.calibrationApplied === null || m.modelBreakdown.calibrationApplied === undefined
            ? null
            : m.modelBreakdown.calibrationApplied
            ? 1
            : 0,
          m.modelBreakdown.calibrationVersion ?? null,
          dc?.rho ?? null,
          dc?.homeLambda ?? null,
          dc?.awayMu ?? null,
          m.marketOdds?.homeOdds ?? null,
          m.marketOdds?.drawOdds ?? null,
          m.marketOdds?.awayOdds ?? null,
          m.marketOdds?.over25Odds ?? null,
          m.marketOdds?.bttsYesOdds ?? null,
          bvb?.key ?? null,
          bvb?.name ?? null,
          bvb?.marketOdds ?? null,
          bvb?.evEdge ?? null,
          sc?.tableAvgGoalsPerGame ?? null,
          sc?.rankDiff ?? null,
          sc?.pointsDiff ?? null,
          sc?.ppgDiff ?? null,
          m.modelBreakdown.tacticalContext?.tacticalNotes
            ? JSON.stringify(m.modelBreakdown.tacticalContext.tacticalNotes)
            : null,
          m.modelBreakdown.monteCarlo ? JSON.stringify(m.modelBreakdown.monteCarlo) : null,
          m.modelBreakdown.xgBreakdown ? JSON.stringify(m.modelBreakdown.xgBreakdown) : null,
          m.modelBreakdown.volatilityContext ? JSON.stringify(m.modelBreakdown.volatilityContext) : null,
          m.marketOdds ? JSON.stringify(m.marketOdds) : null
        );

        const insertTeamSide = (side: 'HOME' | 'AWAY', team: FullTeamExportProfile) => {
          const snap = team.standingsSnapshot;
          insertTeamProfileStmt.run(
            m.fixtureId,
            side,
            team.teamName,
            team.badge ?? null,
            team.eloRating ?? null,
            team.eloDifference ?? null,
            team.strengthRating ?? null,
            team.formDominance ?? null,
            team.tableMomentum ?? null,
            team.shotEfficiency ?? null,
            team.venueModifier ?? null,
            team.avgRecentOpponentStrength ?? null,
            team.relativeScheduleDifficulty ?? null,
            team.scheduleAdjustmentFactor ?? null,
            team.attackStrength ?? null,
            team.defenseStrength ?? null,
            team.formMultiplier ?? null,
            team.homeAttack ?? null,
            team.homeDefense ?? null,
            team.awayAttack ?? null,
            team.awayDefense ?? null,
            team.formScore ?? null,
            team.recentForm.join(''),
            team.formTrend?.direction ?? null,
            team.formTrend?.label ?? null,
            team.formTrend?.slope ?? null,
            team.matchesPlayed,
            team.goalsScored,
            team.goalsConceded,
            team.avgGoalsScored,
            team.avgGoalsConceded,
            team.opponentAdjustedXG ?? null,
            team.opponentAdjustedXGA ?? null,
            snap?.rank ?? null,
            snap?.totalTeams ?? null,
            snap?.played ?? null,
            snap?.won ?? null,
            snap?.drawn ?? null,
            snap?.lost ?? null,
            snap?.goalsFor ?? null,
            snap?.goalsAgainst ?? null,
            snap?.goalDifference ?? null,
            snap?.points ?? null,
            snap?.ppg ?? null,
            snap?.gfPerGame ?? null,
            snap?.gaPerGame ?? null,
            snap?.zoneCode ?? null,
            snap?.zoneLabel ?? null,
            snap?.groupName ?? null,
            team.standingsAttackAnchor ?? null,
            team.standingsDefenseAnchor ?? null,
            team.standingsMotivationMultiplier ?? null,
            team.standingsXgDeltaPercent ?? null,
            team.tacticalProfile?.styleName ?? null,
            team.tacticalProfile?.intensityLabel ?? null,
            team.tacticalProfile?.buildUpStyle ?? null,
            team.tacticalProfile?.defensiveShape ?? null,
            team.tacticalProfile?.keyStrength ?? null,
            team.tacticalProfile?.vulnerability ?? null,
            team.tacticalProfile?.formRecord ?? null,
            team.restDays ?? null,
            team.fatigueAdjustment ?? null,
            team.missingCount ?? null,
            team.eloTrend.length > 0 ? JSON.stringify(team.eloTrend) : null
          );

          team.recentMatches.forEach((rm, idx) => {
            insertRecentMatchStmt.run(
              m.fixtureId,
              side,
              team.teamName,
              idx + 1,
              rm.date ?? null,
              rm.opponent ?? null,
              rm.isHome ? 1 : 0,
              rm.goalsFor ?? null,
              rm.goalsAgainst ?? null,
              rm.result ?? null,
              rm.competition ?? null,
              rm.shotsFor ?? null,
              rm.shotsAgainst ?? null,
              rm.shotsOnTargetFor ?? null,
              rm.shotsOnTargetAgainst ?? null,
              rm.opponentStrength ?? null,
              rm.opponentElo ?? null,
              rm.opponentRank ?? null
            );
          });
        };

        insertTeamSide('HOME', m.homeTeamInfo);
        insertTeamSide('AWAY', m.awayTeamInfo);

        if (m.h2h) {
          insertH2hSummaryStmt.run(
            m.fixtureId,
            m.h2h.matchesCount,
            m.h2h.homeWins,
            m.h2h.draws,
            m.h2h.awayWins,
            m.h2h.homeGoalsAvg,
            m.h2h.awayGoalsAvg,
            m.h2h.h2hMultiplierHome,
            m.h2h.h2hMultiplierAway
          );
          m.h2h.recentH2H.forEach((meeting, idx) => {
            insertH2hMeetingStmt.run(
              m.fixtureId,
              idx + 1,
              meeting.date ?? null,
              meeting.homeTeam ?? null,
              meeting.awayTeam ?? null,
              meeting.score ?? null,
              meeting.winner ?? null,
              meeting.competition ?? null
            );
          });
        }

        for (const mkt of m.markets) {
          insertMarketStmt.run(
            m.fixtureId,
            mkt.key,
            mkt.name,
            mkt.category,
            Number.isFinite(mkt.probability) ? mkt.probability : null,
            mkt.isBanker ? 1 : 0,
            mkt.isMostLikely ? 1 : 0,
            mkt.marketOdds ?? null,
            mkt.evEdge ?? null,
            mkt.isPositiveEV === undefined ? null : mkt.isPositiveEV ? 1 : 0,
            mkt.kellyStakeFraction ?? null,
            mkt.outcome,
            mkt.isCorrect === null ? null : mkt.isCorrect ? 1 : 0
          );
        }

        (m.modelBreakdown.topCorrectScores || []).forEach((cs, idx) => {
          insertCorrectScoreStmt.run(
            m.fixtureId,
            idx + 1,
            cs.score,
            cs.homeGoals,
            cs.awayGoals,
            cs.probability
          );
        });

        m.statistics.forEach((st, idx) => {
          insertStatisticStmt.run(
            m.fixtureId,
            idx + 1,
            st.category,
            st.homeValue ?? null,
            st.awayValue ?? null
          );
        });

        m.information.forEach((inf, idx) => {
          insertInfoStmt.run(
            m.fixtureId,
            idx + 1,
            inf.category,
            inf.value ?? null
          );
        });

        const rule = m.modelBreakdown.leagueRuleContext;
        if (rule) {
          insertLeagueRuleStmt.run(
            m.fixtureId,
            rule.leagueId,
            rule.leagueName,
            rule.tier,
            rule.tierLabel,
            rule.source,
            rule.sampleSize,
            rule.settledPredictionsCount,
            rule.goalScale,
            rule.homeAdvScale,
            rule.avgGoalsPerMatch,
            rule.empiricalDrawRate,
            rule.empiricalHomeWinRate,
            rule.oneX2Penalty,
            rule.safeMarketBoost,
            rule.minTeamDepth,
            rule.minActionableProb,
            rule.straight1X2MinProb,
            rule.historicalHitRate ?? null,
            rule.dixonColesRho,
            rule.volatilityCoefficient,
            JSON.stringify(rule.ruleNotes || [])
          );
        }
      }
    });

    runExportTx();
    exportDb.close();
    exportDb = null;

    const sizeBytes = fs.statSync(tmpPath).size;
    return { tmpPath, sizeBytes, cleanup };
  } catch (err) {
    if (exportDb) {
      try {
        exportDb.close();
      } catch {}
    }
    cleanup();
    throw err;
  }
}

export function buildHistorySqliteBufferExport(hydrated: HydratedHistoryExport): Buffer {
  const exported = buildHistorySqliteTempFileExport(hydrated);
  try {
    return fs.readFileSync(exported.tmpPath);
  } finally {
    exported.cleanup();
  }
}
