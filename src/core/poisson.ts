import {
  HistoricalMatch,
  PoissonPrediction,
  CorrectScoreProb,
  TeamStatsSummary,
  TeamFormMatch,
  MarketOption,
  EngineSettings,
  HeadToHeadMeasurement,
  HeadToHeadMatchRecord,
  PredictionEngineMeasurements,
  EloRatingBreakdown,
  TeamStrengthBreakdown,
  LeagueStandingTable,
  LeagueStandingEntry,
  LeagueStandingGroup,
  TeamStandingsSnapshot,
  StandingsPredictionContext,
  XGBreakdown,
  TacticalContextBreakdown,
  MostLikelyOutcome,
  DixonColesParams,
  MatchTacticalContextInput,
  ScrapedMarketOdds,
  VolatilityCalibrationContext,
  MonteCarloSimulationSummary,
  ValueBetRecommendation,
  LeagueRuleContext,
  LeagueRuleProfile,
} from './types.js';
import { getCurrentSeason, normalizeDateStr } from './dateUtils.js';
import {
  CompetitionContext,
  getTeamJoinKey,
  resolveTeamSide,
  resolveFixtureAlignment,
  resolveTeamCohort,
  teamMatchScore,
  getTeamHistoricalMatches,
} from './feedParser.js';
import { computeTeamEloTrend } from './eloTrend.js';
import {
  classifyLeagueTier,
  getCompetitionHomeAdvantageScale,
  LeagueScoringTier,
  matchesLeague,
} from './leagueMapper.js';
import {
  DEFAULT_DIXON_COLES_RHO,
  resolveTierRuleFallback,
  toLeagueRuleContext,
} from './leagueRules.js';
import { getLeaguePopularityScore } from './leaguePriority.js';
import { isAboveMinRecommendationOdds, powerDevig2Way, powerDevig3Way, powerDevigOdds } from './oddsMath.js';
import {
  applyCalibrationToOneX2,
  applyPlattCalibration,
  CalibrationProfile,
  getActiveCalibrationProfile,
} from './calibration.js';
import { ConvictionTier } from './types.js';

export interface StandingsStrengthEntry {
  teamName: string;
  normalizedKey: string;
  tableScore: number;
  played: number;
  rank: number;
  totalTeams: number;
  ppg: number;
  gdPerGame: number;
  leagueCode: string;
  leagueName: string;
}

export interface StandingsStrengthIndex {
  byExactKey: Map<string, StandingsStrengthEntry>;
  entries: StandingsStrengthEntry[];
  fuzzyCache: Map<string, StandingsStrengthEntry | null>;
}

export interface HybridStrengthResolution {
  hybridStrength: number;
  effectiveElo: number;
  elo: number;
  tableScore?: number;
  rank?: number;
  standingsWeight: number;
}

/**
 * Evidence-Based Prediction Engine
 * Implements:
 * 1. Composite Team Strength & Form Momentum (CSF) Index (Replaces Elo)
 * 2. Augmented Elo Rating Model in Football + Home Advantage
 * 3. Hybrid Elo + Standings Recent Opponent Strength & Relative Schedule Difficulty
 * 4. Tactical Context & Team News (rest days, fatigue, absences, motivation)
 * 5. Bivariate Dixon-Coles Goal Model with low-scoring correlation correction
 * 6. Value Betting: distinguishing most likely outcome from profitable (+EV) bet
 */
export class ApexEngine {
  private static universeGoalAvgCache = new WeakMap<HistoricalMatch[], { homeAvg: number; awayAvg: number }>();
  private static tierGoalAvgCache = new WeakMap<HistoricalMatch[], Map<LeagueScoringTier, { homeAvg: number; awayAvg: number }>>();
  private static teamSortedHistoryCache = new WeakMap<HistoricalMatch[], Map<string, HistoricalMatch[]>>();
  private static dateMsCache = new Map<string, number>();

  private static readonly CANONICAL_TIER_BASELINES: Record<LeagueScoringTier, { homeAvg: number; awayAvg: number }> = {
    SENIOR_11V11: { homeAvg: 1.44, awayAvg: 1.16 },
    WOMEN_SENIOR: { homeAvg: 1.58, awayAvg: 1.24 },
    YOUTH_ACADEMY: { homeAvg: 1.66, awayAvg: 1.34 },
    NOVELTY_SMALL_SIDED: { homeAvg: 3.10, awayAvg: 2.75 },
  };

  private static getDateMs(dateStr?: string): number {
    if (!dateStr) return 0;
    const cached = this.dateMsCache.get(dateStr);
    if (cached !== undefined) return cached;

    let ms = 0;
    if (dateStr.length === 10 && dateStr.charCodeAt(4) === 45 && dateStr.charCodeAt(7) === 45) {
      const y = Number(dateStr.slice(0, 4));
      const m = Number(dateStr.slice(5, 7));
      const d = Number(dateStr.slice(8, 10));
      if (!isNaN(y) && !isNaN(m) && !isNaN(d)) {
        ms = Date.UTC(y, m - 1, d);
      }
    } else {
      const parsed = new Date(dateStr).getTime();
      if (!isNaN(parsed)) ms = parsed;
    }

    if (this.dateMsCache.size > 10000) {
      this.dateMsCache.clear();
    }
    this.dateMsCache.set(dateStr, ms);
    return ms;
  }

  private static getTeamSortedHistoricalMatches(
    teamName: string,
    allMatches: HistoricalMatch[],
    competitionContext?: CompetitionContext | string | null
  ): HistoricalMatch[] {
    if (!teamName || !allMatches || allMatches.length === 0) return [];
    let map = this.teamSortedHistoryCache.get(allMatches);
    if (!map) {
      map = new Map<string, HistoricalMatch[]>();
      this.teamSortedHistoryCache.set(allMatches, map);
    }
    const cacheKey = `${resolveTeamCohort(teamName, competitionContext)}::${teamName}`;
    const cached = map.get(cacheKey);
    if (cached) return cached;

    const sorted = [...getTeamHistoricalMatches(teamName, allMatches, competitionContext)].sort(
      (a, b) => this.getDateMs(b.matchDate) - this.getDateMs(a.matchDate)
    );
    map.set(cacheKey, sorted);
    return sorted;
  }

  private static getUniverseGoalAverages(matches: HistoricalMatch[]): { homeAvg: number; awayAvg: number } {
    let cached = this.universeGoalAvgCache.get(matches);
    if (cached) return cached;
    let totH = 0;
    let totA = 0;
    for (const m of matches) {
      totH += m.fthg || 0;
      totA += m.ftag || 0;
    }
    const len = matches.length || 1;
    cached = {
      homeAvg: totH / len,
      awayAvg: totA / len,
    };
    this.universeGoalAvgCache.set(matches, cached);
    return cached;
  }

  /**
   * Computes tier-isolated scoring averages excluding extreme outlier blowouts and novelty leagues,
   * shrunk smoothly toward domain-calibrated senior/women/youth priors.
   */
  public static getCleanTierBaselineAverages(
    matches: HistoricalMatch[],
    tier: LeagueScoringTier = 'SENIOR_11V11'
  ): { homeAvg: number; awayAvg: number } {
    const canonical = this.CANONICAL_TIER_BASELINES[tier] || this.CANONICAL_TIER_BASELINES.SENIOR_11V11;
    if (!matches || matches.length === 0) return canonical;

    let tierMap = this.tierGoalAvgCache.get(matches);
    if (!tierMap) {
      tierMap = new Map<LeagueScoringTier, { homeAvg: number; awayAvg: number }>();
      this.tierGoalAvgCache.set(matches, tierMap);
    }
    const cached = tierMap.get(tier);
    if (cached) return cached;

    let totH = 0;
    let totA = 0;
    let cnt = 0;
    for (const m of matches) {
      const mTier = classifyLeagueTier(m.div, m.leagueName);
      if (mTier !== tier) continue;
      const hg = m.fthg || 0;
      const ag = m.ftag || 0;
      if (tier !== 'NOVELTY_SMALL_SIDED' && hg + ag >= 9) continue;
      totH += hg;
      totA += ag;
      cnt++;
    }

    let resolved = canonical;
    if (cnt > 0) {
      const empH = totH / cnt;
      const empA = totA / cnt;
      // Blend empirical tier baseline with canonical prior (stronger weight as dataset grows)
      const empWeight = tier === 'NOVELTY_SMALL_SIDED'
        ? Math.min(0.88, cnt / (cnt + 15))
        : Math.min(0.68, cnt / (cnt + 320));
      resolved = {
        homeAvg: Number(((1 - empWeight) * canonical.homeAvg + empWeight * empH).toFixed(3)),
        awayAvg: Number(((1 - empWeight) * canonical.awayAvg + empWeight * empA).toFixed(3)),
      };
    }

    tierMap.set(tier, resolved);
    return resolved;
  }

  /**
   * Factorial calculation with memoization
   */
  private static factorialCache: number[] = [1, 1, 2, 6, 24, 120, 720, 5040, 40320, 362880, 3628800];
  private static factorial(n: number): number {
    if (n < 0) return 1;
    if (this.factorialCache[n] !== undefined) return this.factorialCache[n];
    let res = this.factorialCache[this.factorialCache.length - 1];
    for (let i = this.factorialCache.length; i <= n; i++) {
      res *= i;
      this.factorialCache[i] = res;
    }
    return res;
  }

  /**
   * Poisson Probability Mass Function: P(k; λ) = (λ^k * e^-λ) / k!
   */
  public static poissonProb(k: number, lambda: number): number {
    if (lambda <= 0) return k === 0 ? 1 : 0;
    return (Math.pow(lambda, k) * Math.exp(-lambda)) / this.factorial(k);
  }

  /**
   * Dixon-Coles Low-Scoring Correlation Factor τ(x, y; λ, μ, ρ)
   * Dixon & Coles (1997) "Modelling Association Football Scores"
   * Corrects the standard Poisson underestimation of low-scoring results and draws.
   * Parameter ρ typically ranges between -0.09 and -0.13 in top flight leagues.
   */
  public static dixonColesTau(
    x: number,
    y: number,
    lambda: number,
    mu: number,
    rho = -0.11
  ): number {
    if (x === 0 && y === 0) {
      return Math.max(0.01, 1 - (lambda * mu * rho));
    }
    if (x === 0 && y === 1) {
      return Math.max(0.01, 1 + (lambda * rho));
    }
    if (x === 1 && y === 0) {
      return Math.max(0.01, 1 + (mu * rho));
    }
    if (x === 1 && y === 1) {
      return Math.max(0.01, 1 - rho);
    }
    return 1.0;
  }

  private static resolveSeasonRecentMatches(
    teamName: string,
    allMatches: HistoricalMatch[],
    windowSize = 15,
    scrapedRecent?: TeamFormMatch[]
  ): TeamFormMatch[] {
    const limit = Math.min(20, Math.max(8, windowSize));
    const currentSeason = getCurrentSeason();
    const now = new Date();
    const prevYear = now.getUTCFullYear() - (now.getUTCMonth() < 6 ? 2 : 1);
    const prevSeason = `${prevYear}/${prevYear + 1}`;
    const cutoffMs = Date.now() - 480 * 86400000;

    const allTeamSorted = this.getTeamSortedHistoricalMatches(teamName, allMatches);
    const dbRecentPool = allTeamSorted.filter((m) => {
      if (m.season === currentSeason || m.season === prevSeason) return true;
      const ms = this.getDateMs(m.matchDate);
      return ms > 0 && ms >= cutoffMs;
    });

    const dbAsForm: TeamFormMatch[] = [];
    for (const m of dbRecentPool) {
      const side = resolveTeamSide(teamName, m.homeTeam, m.awayTeam);
      if (!side) continue;
      const isHome = side === 'HOME';
      const gf = isHome ? m.fthg : m.ftag;
      const ga = isHome ? m.ftag : m.fthg;
      const res: 'W' | 'D' | 'L' = gf > ga ? 'W' : ga > gf ? 'L' : 'D';
      dbAsForm.push({
        date: m.matchDate,
        opponent: isHome ? m.awayTeam : m.homeTeam,
        isHome,
        goalsFor: gf,
        goalsAgainst: ga,
        result: res,
        competition: m.div,
        shotsFor: isHome ? m.hs : m.asShots,
        shotsAgainst: isHome ? m.asShots : m.hs,
        shotsOnTargetFor: isHome ? m.hst : m.ast,
        shotsOnTargetAgainst: isHome ? m.ast : m.hst,
        cornersFor: isHome ? m.cornersHome : m.cornersAway,
        cornersAgainst: isHome ? m.cornersAway : m.cornersHome,
        possessionFor: isHome ? m.possessionHome : m.possessionAway,
        possessionAgainst: isHome ? m.possessionAway : m.possessionHome,
      });
    }

    if (scrapedRecent && scrapedRecent.length > 0) {
      // Enrich scraped H2H form items with DB shot & set-piece telemetry when matching same date (±1d) & opponent
      const enrichedScraped = scrapedRecent.map((rm) => {
        const rmMs = this.getDateMs(rm.date);
        const matchDb = dbAsForm.find((dm) => {
          const dmMs = this.getDateMs(dm.date);
          const closeDate =
            rmMs > 0 && dmMs > 0
              ? Math.abs(rmMs - dmMs) <= 86400000 * 1.5
              : normalizeDateStr(rm.date) === normalizeDateStr(dm.date);
          return closeDate && teamMatchScore(rm.opponent, dm.opponent) > 0;
        });

        if (!matchDb) return rm;
        return {
          ...rm,
          shotsFor: rm.shotsFor ?? matchDb.shotsFor,
          shotsAgainst: rm.shotsAgainst ?? matchDb.shotsAgainst,
          shotsOnTargetFor: rm.shotsOnTargetFor ?? matchDb.shotsOnTargetFor,
          shotsOnTargetAgainst: rm.shotsOnTargetAgainst ?? matchDb.shotsOnTargetAgainst,
          cornersFor: rm.cornersFor ?? matchDb.cornersFor,
          cornersAgainst: rm.cornersAgainst ?? matchDb.cornersAgainst,
          possessionFor: rm.possessionFor ?? matchDb.possessionFor,
          possessionAgainst: rm.possessionAgainst ?? matchDb.possessionAgainst,
        };
      });

      // Supplement from DB if scrapedRecent has fewer items than limit (dedup by date + opponent)
      const merged = [...enrichedScraped];
      if (merged.length < limit && dbAsForm.length > 0) {
        for (const dm of dbAsForm) {
          if (merged.length >= limit) break;
          const dmMs = this.getDateMs(dm.date);
          const dup = merged.some((ex) => {
            const exMs = this.getDateMs(ex.date);
            const closeDate =
              exMs > 0 && dmMs > 0
                ? Math.abs(exMs - dmMs) <= 86400000 * 1.5
                : normalizeDateStr(ex.date) === normalizeDateStr(dm.date);
            return closeDate && teamMatchScore(ex.opponent, dm.opponent) > 0;
          });
          if (!dup) merged.push(dm);
        }
      }

      return merged
        .sort((a, b) => this.getDateMs(b.date) - this.getDateMs(a.date))
        .slice(0, limit);
    }

    return dbAsForm.slice(0, limit);
  }

  private static getStandingsGroups(standings?: LeagueStandingTable | null): LeagueStandingGroup[] {
    if (!standings) return [];
    if (Array.isArray(standings.groups) && standings.groups.length > 0) {
      return standings.groups.filter((g) => Array.isArray(g.table) && g.table.length > 0);
    }
    if (Array.isArray(standings.table) && standings.table.length > 0) {
      return [{ name: 'Standings', table: standings.table }];
    }
    return [];
  }

  private static findTeamStandingsEntry(
    teamName: string,
    groups: LeagueStandingGroup[]
  ): { entry: LeagueStandingEntry; group: LeagueStandingGroup } | null {
    if (!teamName || groups.length === 0) return null;
    let bestScore = 0;
    let bestEntry: LeagueStandingEntry | null = null;
    let bestGroup: LeagueStandingGroup | null = null;

    for (const group of groups) {
      for (const e of group.table) {
        const s = teamMatchScore(teamName, e.teamName);
        if (s > bestScore) {
          bestScore = s;
          bestEntry = e;
          bestGroup = group;
        }
      }
    }

    if (!bestEntry || !bestGroup || bestScore <= 0 || bestEntry.played <= 0) {
      return null;
    }

    return { entry: bestEntry, group: bestGroup };
  }

  public static findMatchedStandingsPair(
    homeTeam: string,
    awayTeam: string,
    standings?: LeagueStandingTable | null
  ): {
    homeMatch: { entry: LeagueStandingEntry; group: LeagueStandingGroup } | null;
    awayMatch: { entry: LeagueStandingEntry; group: LeagueStandingGroup } | null;
  } {
    const groups = this.getStandingsGroups(standings);
    if (groups.length === 0) {
      return { homeMatch: null, awayMatch: null };
    }

    let bestPairScore = 0;
    let sameGroupPair: {
      homeMatch: { entry: LeagueStandingEntry; group: LeagueStandingGroup };
      awayMatch: { entry: LeagueStandingEntry; group: LeagueStandingGroup };
    } | null = null;

    for (const group of groups) {
      let bestHScore = 0;
      let bestHEntry: LeagueStandingEntry | null = null;
      let bestAScore = 0;
      let bestAEntry: LeagueStandingEntry | null = null;

      for (const e of group.table) {
        const hs = teamMatchScore(homeTeam, e.teamName);
        if (hs > bestHScore) {
          bestHScore = hs;
          bestHEntry = e;
        }
        const as = teamMatchScore(awayTeam, e.teamName);
        if (as > bestAScore) {
          bestAScore = as;
          bestAEntry = e;
        }
      }

      if (
        bestHEntry &&
        bestAEntry &&
        bestHScore > 0 &&
        bestAScore > 0 &&
        bestHEntry.played > 0 &&
        bestAEntry.played > 0 &&
        bestHEntry.teamName !== bestAEntry.teamName
      ) {
        const combined = bestHScore + bestAScore;
        if (combined > bestPairScore) {
          bestPairScore = combined;
          sameGroupPair = {
            homeMatch: { entry: bestHEntry, group },
            awayMatch: { entry: bestAEntry, group },
          };
        }
      }
    }

    if (sameGroupPair) {
      return sameGroupPair;
    }

    return {
      homeMatch: this.findTeamStandingsEntry(homeTeam, groups),
      awayMatch: this.findTeamStandingsEntry(awayTeam, groups),
    };
  }

  private static computeGroupAvgGoalsPerGame(rows: LeagueStandingEntry[]): number {
    let totalGF = 0;
    let totalPlayed = 0;
    for (const r of rows) {
      if (r.played > 0 && Number.isFinite(r.goalsFor)) {
        totalGF += r.goalsFor;
        totalPlayed += r.played;
      }
    }
    if (totalPlayed <= 0 || totalGF <= 0) return 0;
    return Math.max(0.65, Math.min(2.50, totalGF / totalPlayed));
  }

  private static buildTeamStandingsSnapshot(
    entry: LeagueStandingEntry,
    group: LeagueStandingGroup,
    volatilityCoefficient = 1.0
  ): TeamStandingsSnapshot {
    const played = Math.max(1, entry.played);
    const totalTeams = Math.max(entry.rank || 1, group.table.length);
    const vL = Math.max(0.75, Math.min(1.35, volatilityCoefficient || 1.0));
    const priorWeight = 6 * vL;
    const reliabilityWeight = Number((played / (played + priorWeight)).toFixed(3));
    return {
      rank: entry.rank,
      totalTeams,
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
      groupName: group.name && group.name !== 'Standings' ? group.name : undefined,
      reliabilityWeight,
    };
  }

  private static computeTableFormScore(form?: ('W' | 'D' | 'L')[]): number | null {
    if (!form || form.length === 0) return null;
    let weightedPts = 0;
    let maxWeightedPts = 0;
    for (let i = 0; i < form.length; i++) {
      const w = Math.pow(0.85, i);
      const pts = form[i] === 'W' ? 3 : form[i] === 'D' ? 1 : 0;
      weightedPts += pts * w;
      maxWeightedPts += 3 * w;
    }
    if (maxWeightedPts <= 0) return null;
    return Math.max(0, Math.min(100, (weightedPts / maxWeightedPts) * 100));
  }

  private static computeStandingsEntryScore(
    entry: LeagueStandingEntry,
    totalTeamsInput: number
  ): number {
    const played = Math.max(1, entry.played);
    const totalTeams = Math.max(entry.rank || 1, totalTeamsInput || 1);
    const rankScore =
      totalTeams > 1
        ? Math.max(0, Math.min(100, ((totalTeams - entry.rank) / (totalTeams - 1)) * 100))
        : 50.0;
    const ppg = entry.points / played;
    const ppgScore = Math.max(0, Math.min(100, (ppg / 3.0) * 100));
    const gdPerGame = entry.goalDifference / played;
    const gdScore = Math.max(0, Math.min(100, 50 + gdPerGame * 20));
    return Number(Math.max(10, Math.min(95, 0.40 * ppgScore + 0.35 * rankScore + 0.25 * gdScore)).toFixed(2));
  }

  public static buildStandingsStrengthIndex(tables: LeagueStandingTable[]): StandingsStrengthIndex {
    const byExactKey = new Map<string, StandingsStrengthEntry>();

    for (const table of tables || []) {
      const groups = this.getStandingsGroups(table);
      for (const group of groups) {
        const totalTeams = group.table.length;
        for (const entry of group.table) {
          if (!entry.teamName || entry.played <= 0) continue;
          const normalizedKey = entry.teamName.toLowerCase().trim();
          if (!normalizedKey) continue;
          const played = entry.played;
          const tableScore = this.computeStandingsEntryScore(entry, totalTeams);
          const candidate: StandingsStrengthEntry = {
            teamName: entry.teamName,
            normalizedKey,
            tableScore,
            played,
            rank: entry.rank,
            totalTeams: Math.max(entry.rank || 1, totalTeams),
            ppg: Number((entry.points / played).toFixed(2)),
            gdPerGame: Number((entry.goalDifference / played).toFixed(2)),
            leagueCode: table.leagueCode,
            leagueName: table.leagueName,
          };

          const existing = byExactKey.get(normalizedKey);
          if (
            !existing ||
            candidate.played > existing.played ||
            (candidate.played === existing.played && candidate.totalTeams > existing.totalTeams)
          ) {
            byExactKey.set(normalizedKey, candidate);
          }
        }
      }
    }

    return {
      byExactKey,
      entries: Array.from(byExactKey.values()),
      fuzzyCache: new Map<string, StandingsStrengthEntry | null>(),
    };
  }

  private static lookupStandingsStrengthEntry(
    teamName: string,
    primaryStandings?: LeagueStandingTable | null,
    standingsIndex?: StandingsStrengthIndex | null
  ): { tableScore: number; played: number; rank: number } | null {
    if (!teamName) return null;

    if (primaryStandings) {
      const primaryMatch = this.findTeamStandingsEntry(teamName, this.getStandingsGroups(primaryStandings));
      if (primaryMatch && primaryMatch.entry.played > 0) {
        return {
          tableScore: this.computeStandingsEntryScore(primaryMatch.entry, primaryMatch.group.table.length),
          played: primaryMatch.entry.played,
          rank: primaryMatch.entry.rank,
        };
      }
    }

    if (!standingsIndex || standingsIndex.entries.length === 0) return null;

    const clean = teamName.toLowerCase().trim();
    const exact = standingsIndex.byExactKey.get(clean);
    if (exact) {
      return { tableScore: exact.tableScore, played: exact.played, rank: exact.rank };
    }

    if (standingsIndex.fuzzyCache.has(clean)) {
      const cached = standingsIndex.fuzzyCache.get(clean);
      return cached ? { tableScore: cached.tableScore, played: cached.played, rank: cached.rank } : null;
    }

    let bestScore = 0;
    let bestEntry: StandingsStrengthEntry | null = null;
    for (const candidate of standingsIndex.entries) {
      const s = teamMatchScore(teamName, candidate.teamName);
      if (s > bestScore || (s > 0 && s === bestScore && bestEntry && candidate.played > bestEntry.played)) {
        bestScore = s;
        bestEntry = candidate;
      }
    }

    const resolved = bestScore > 0 ? bestEntry : null;
    if (standingsIndex.fuzzyCache.size > 5000) {
      standingsIndex.fuzzyCache.clear();
    }
    standingsIndex.fuzzyCache.set(clean, resolved);

    return resolved ? { tableScore: resolved.tableScore, played: resolved.played, rank: resolved.rank } : null;
  }

  public static resolveOpponentHybridStrength(
    teamName: string,
    options?: {
      eloRatings?: Map<string, number>;
      primaryStandings?: LeagueStandingTable | null;
      standingsIndex?: StandingsStrengthIndex | null;
      volatilityCoefficient?: number;
      defaultElo?: number;
    }
  ): HybridStrengthResolution {
    const vL = Math.max(0.75, Math.min(1.35, options?.volatilityCoefficient ?? 1.0));
    const fallbackElo = options?.defaultElo ?? 1500;
    const elo =
      options?.eloRatings && options.eloRatings.size > 0
        ? this.getTeamElo(teamName, options.eloRatings, fallbackElo)
        : fallbackElo;
    const eloNorm = Math.max(15, Math.min(95, 50 + 35 * Math.tanh((elo - fallbackElo) / 260)));

    const standingsHit = this.lookupStandingsStrengthEntry(
      teamName,
      options?.primaryStandings,
      options?.standingsIndex
    );

    if (standingsHit && standingsHit.played > 0) {
      const standingsWeight = 0.50 * (standingsHit.played / (standingsHit.played + 6 * vL));
      const hybridStrength = Number(
        ((1 - standingsWeight) * eloNorm + standingsWeight * standingsHit.tableScore).toFixed(1)
      );
      const tableEquivalentElo = fallbackElo + (standingsHit.tableScore - 50) * 8;
      const effectiveElo = Number(
        ((1 - standingsWeight) * elo + standingsWeight * tableEquivalentElo).toFixed(1)
      );
      return {
        hybridStrength,
        effectiveElo,
        elo,
        tableScore: standingsHit.tableScore,
        rank: standingsHit.rank,
        standingsWeight: Number(standingsWeight.toFixed(3)),
      };
    }

    return {
      hybridStrength: Number(eloNorm.toFixed(1)),
      effectiveElo: elo,
      elo,
      standingsWeight: 0,
    };
  }

  private static classifyZoneStakes(
    snap?: TeamStandingsSnapshot
  ): 'TITLE_OR_QUALIFICATION' | 'PLAYOFF' | 'RELEGATION' | 'NONE' {
    if (!snap || snap.played < 15) return 'NONE';
    const z = (snap.zoneCode || '').toLowerCase();
    const lbl = (snap.zoneLabel || '').toLowerCase();

    if (z.startsWith('r') || lbl.includes('relegat')) {
      return 'RELEGATION';
    }
    if (
      z.startsWith('q') ||
      lbl.includes('champion') ||
      lbl.includes('promot') ||
      lbl.includes('title') ||
      lbl.includes('europa') ||
      lbl.includes('conference')
    ) {
      return 'TITLE_OR_QUALIFICATION';
    }
    if (z.startsWith('p') || lbl.includes('playoff') || lbl.includes('play-off')) {
      return 'PLAYOFF';
    }

    if (snap.totalTeams >= 12 && snap.played >= 20) {
      if (snap.rank <= 3) return 'TITLE_OR_QUALIFICATION';
      if (snap.rank >= snap.totalTeams - 2) return 'RELEGATION';
    }

    return 'NONE';
  }

  private static computeZoneStakesMotivation(
    homeTeam: string,
    awayTeam: string,
    homeSnap?: TeamStandingsSnapshot,
    awaySnap?: TeamStandingsSnapshot
  ): {
    homeMult: number;
    awayMult: number;
    notes: string[];
  } {
    const homeStakes = this.classifyZoneStakes(homeSnap);
    const awayStakes = this.classifyZoneStakes(awaySnap);
    const notes: string[] = [];

    const formatZoneName = (stakes: ReturnType<typeof ApexEngine.classifyZoneStakes>, snap?: TeamStandingsSnapshot) => {
      if (snap?.zoneLabel) return snap.zoneLabel;
      if (stakes === 'RELEGATION') return 'relegation battle';
      if (stakes === 'PLAYOFF') return 'playoff race';
      return 'top qualification race';
    };

    let homeMult = 1.0;
    let awayMult = 1.0;

    if (homeStakes !== 'NONE' && awayStakes === 'NONE' && homeSnap) {
      homeMult = 1.03;
      awayMult = 0.985;
      notes.push(`${homeTeam} (#${homeSnap.rank}/${homeSnap.totalTeams}) motivated for ${formatZoneName(homeStakes, homeSnap)}`);
    } else if (awayStakes !== 'NONE' && homeStakes === 'NONE' && awaySnap) {
      awayMult = 1.03;
      homeMult = 0.985;
      notes.push(`${awayTeam} (#${awaySnap.rank}/${awaySnap.totalTeams}) motivated for ${formatZoneName(awayStakes, awaySnap)}`);
    } else if (homeStakes !== 'NONE' && awayStakes !== 'NONE' && homeSnap && awaySnap) {
      homeMult = 1.015;
      awayMult = 1.015;
      notes.push(`High-stakes clash: #${homeSnap.rank} ${homeTeam} vs #${awaySnap.rank} ${awayTeam}`);
    }

    return {
      homeMult: Math.max(0.96, Math.min(1.04, Number(homeMult.toFixed(3)))),
      awayMult: Math.max(0.96, Math.min(1.04, Number(awayMult.toFixed(3)))),
      notes,
    };
  }

  // =========================================================================
  // PILLAR 1: COMPOSITE TEAM STRENGTH & FORM MOMENTUM (CSF) INDEX
  // Replaces legacy Elo rating with empirical multi-factor model
  // =========================================================================

  /**
   * Computes the Composite Team Strength & Form Momentum (CSF) Profile:
   * 1. Decayed Goal & Form Dominance (45%): Recency-weighted goal supremacy over 8-10 matches
   * 2. League Standings & Table Momentum (30%): PPG velocity, rank position, goal difference
   * 3. Attacking & Defensive Shot Efficiency (25%): Clinical finishing and defensive resistance per SOT
   * 4. Dynamic Home/Away venue performance splits
   */
  public static computeTeamStrengthProfile(
    teamName: string,
    allMatches: HistoricalMatch[],
    standings?: LeagueStandingTable | null,
    isHomeVenue = true,
    windowSize = 15,
    decayRate = 0.90,
    scrapedRecent?: TeamFormMatch[],
    eloRatings?: Map<string, number>,
    preResolvedRecent?: TeamFormMatch[],
    volatilityCoefficient = 1.0,
    scheduleContext?: {
      currentOpponentStrength?: number;
      standingsIndex?: StandingsStrengthIndex | null;
      leagueBaselineElo?: number;
    }
  ): {
    strengthRating: number;
    formDominance: number;
    tableMomentum: number;
    shotEfficiency: number;
    venueModifier: number;
    recentMatches: TeamFormMatch[];
    avgRecentOpponentStrength: number;
    relativeScheduleDifficulty: number;
    scheduleAdjustmentFactor: number;
  } {
    const vL = Math.max(0.75, Math.min(1.35, volatilityCoefficient || 1.0));
    const recentMatchesList =
      preResolvedRecent ??
      this.resolveSeasonRecentMatches(teamName, allMatches, windowSize, scrapedRecent);

    // 1. Decayed Hybrid Opponent-Adjusted Form & Goal Dominance
    let weightedFormSum = 0;
    let formWeightTotal = 0;
    let oppStrengthSum = 0;
    let oppWeightTotal = 0;
    let venueMatchesCount = 0;
    let venueSuccessCount = 0;
    const enrichedRecentMatches: TeamFormMatch[] = [];

    for (let i = 0; i < recentMatchesList.length; i++) {
      const m = recentMatchesList[i];
      const recencyWeight = Math.pow(decayRate, i);
      let baseWeight = recencyWeight;

      if (m.isHome === isHomeVenue) {
        baseWeight *= 1.10;
        venueMatchesCount++;
        if (m.result === 'W') venueSuccessCount += 1.0;
        else if (m.result === 'D') venueSuccessCount += 0.45;
      }

      const points = m.result === 'W' ? 3 : m.result === 'D' ? 1 : 0;
      const resultFactor = (points / 3.0) * 100;

      const gd = Math.max(-4, Math.min(4, m.goalsFor - m.goalsAgainst));
      const marginFactor = Math.max(0, Math.min(100, 50 + (gd * 11.5)));

      const oppResolved = this.resolveOpponentHybridStrength(m.opponent, {
        eloRatings,
        primaryStandings: standings,
        standingsIndex: scheduleContext?.standingsIndex,
        volatilityCoefficient: vL,
        defaultElo: scheduleContext?.leagueBaselineElo,
      });
      const oppStrength = oppResolved.hybridStrength;

      oppStrengthSum += oppStrength * recencyWeight;
      oppWeightTotal += recencyWeight;

      let oppQualityBonus = (oppStrength - 50) * 0.55;
      if (m.result === 'W' && oppStrength > 52) {
        oppQualityBonus += Math.min(5, (oppStrength - 52) * 0.18);
      } else if (m.result === 'D' && oppStrength > 56) {
        oppQualityBonus += Math.min(3.5, (oppStrength - 56) * 0.14);
      } else if (m.result === 'L' && oppStrength < 48) {
        oppQualityBonus -= Math.min(5, (48 - oppStrength) * 0.18);
      }
      const oppPerfBonus = Math.max(-18, Math.min(18, oppQualityBonus));

      const matchDominance = Math.max(0, Math.min(100, (0.62 * resultFactor) + (0.38 * marginFactor) + oppPerfBonus));
      weightedFormSum += matchDominance * baseWeight;
      formWeightTotal += baseWeight;

      enrichedRecentMatches.push({
        ...m,
        opponentStrength: oppResolved.hybridStrength,
        opponentElo: Math.round(oppResolved.effectiveElo),
        ...(oppResolved.rank !== undefined ? { opponentRank: oppResolved.rank } : {}),
      });
    }

    // Point B: Early-Season Prior Shrinkage — scale Bayesian prior weight by V_L:
    // Metric_adj = (n * Metric_curr + W_prior * V_L * Metric_prior) / (n + W_prior * V_L)
    const n = recentMatchesList.length;
    const effectiveFormPrior = 5 * vL;
    const rawFormDominance = formWeightTotal > 0 ? (weightedFormSum / formWeightTotal) : 50.0;
    const avgRecentOpponentStrength = Number(
      (oppWeightTotal > 0 ? (oppStrengthSum / oppWeightTotal) : 50.0).toFixed(1)
    );
    const currentOppStrength = scheduleContext?.currentOpponentStrength;
    const relativeScheduleDifficulty = Number(
      (currentOppStrength !== undefined
        ? avgRecentOpponentStrength - currentOppStrength
        : avgRecentOpponentStrength - 50.0
      ).toFixed(1)
    );

    const scheduleSampleShrink = n / (n + effectiveFormPrior);
    const rawScheduleShift = Math.tanh(relativeScheduleDifficulty / 28) * 0.15 * scheduleSampleShrink;
    const scheduleAdjustmentFactor = Number(
      Math.max(0.85, Math.min(1.15, 1.0 + rawScheduleShift)).toFixed(3)
    );
    const scheduleFormNudge = Math.max(-8, Math.min(8, relativeScheduleDifficulty * 0.18 * scheduleSampleShrink));

    const shrunkFormDominance =
      ((n * rawFormDominance) + (effectiveFormPrior * 50.0)) / (n + effectiveFormPrior);
    const formDominance = Number(
      Math.max(0, Math.min(100, shrunkFormDominance + scheduleFormNudge)).toFixed(1)
    );
    const sampleShrink = n / (n + effectiveFormPrior);

    // 2. League Standings & Table Momentum (group-scoped & V_L-adjusted sample-size weighted)
    let hasStandingsEntry = false;
    let standingsReliability = 0;
    let tableMomentum = formDominance;
    const groups = this.getStandingsGroups(standings);
    const matched = this.findTeamStandingsEntry(teamName, groups);

    if (matched) {
      const snap = this.buildTeamStandingsSnapshot(matched.entry, matched.group, vL);
      hasStandingsEntry = true;
      standingsReliability = snap.reliabilityWeight;

      const rankScore =
        snap.totalTeams > 1
          ? Math.max(0, Math.min(100, ((snap.totalTeams - snap.rank) / (snap.totalTeams - 1)) * 100))
          : 50.0;
      const ppgScore = Math.max(0, Math.min(100, (snap.ppg / 3.0) * 100));
      const gdScore = Math.max(0, Math.min(100, 50 + snap.gdPerGame * 20));
      const tableFormScore = this.computeTableFormScore(snap.form);

      const rawMomentum =
        tableFormScore !== null
          ? (0.35 * ppgScore) + (0.30 * rankScore) + (0.20 * gdScore) + (0.15 * tableFormScore)
          : (0.42 * ppgScore) + (0.33 * rankScore) + (0.25 * gdScore);

      // Smoothly shrink early-season table momentum toward match form prior with W_prior * V_L
      tableMomentum = Number(
        (formDominance + (rawMomentum - formDominance) * standingsReliability).toFixed(1)
      );
    }

    // 3. Attacking & Defensive Shot Efficiency (shrunk toward 50 with prior W_prior * V_L)
    let totalSotFor = 0;
    let totalGoalsFor = 0;
    let totalSotAgainst = 0;
    let totalGoalsAgainst = 0;

    for (const m of recentMatchesList) {
      if (m.shotsOnTargetFor !== undefined) {
        totalSotFor += m.shotsOnTargetFor;
      }
      if (m.shotsOnTargetAgainst !== undefined) {
        totalSotAgainst += m.shotsOnTargetAgainst;
      }
      totalGoalsFor += m.goalsFor;
      totalGoalsAgainst += m.goalsAgainst;
    }

    let shotEfficiency = 50.0;
    if (totalSotFor > 0 || totalSotAgainst > 0) {
      const sotShare = (totalSotFor / Math.max(1, totalSotFor + totalSotAgainst)) * 100;
      const attackConversion = totalGoalsFor / Math.max(1, totalSotFor);
      const attackScore = Math.max(15, Math.min(90, (attackConversion / 0.35) * 50));
      const defConversion = totalGoalsAgainst / Math.max(1, totalSotAgainst);
      const defScore = Math.max(15, Math.min(90, 100 - (defConversion / 0.35) * 50));

      const rawShotEff = (0.40 * sotShare) + (0.35 * attackScore) + (0.25 * defScore);
      shotEfficiency = Number((50.0 + (rawShotEff - 50.0) * sampleShrink).toFixed(1));
    } else if (n > 0) {
      const avgNetGoals = (totalGoalsFor - totalGoalsAgainst) / n;
      const rawEff = Math.max(20, Math.min(80, 50 + (avgNetGoals * 14)));
      shotEfficiency = Number((50.0 + (rawEff - 50.0) * sampleShrink).toFixed(1));
    }

    // 4. Symmetric, Shrunk Venue Modifier around 1.00 (prior scaled by V_L)
    const venueShrink = venueMatchesCount / (venueMatchesCount + 6 * vL);
    let venueModifier = 1.0;
    if (isHomeVenue) {
      const homeRate = venueMatchesCount > 0 ? (venueSuccessCount / venueMatchesCount) : 0.45;
      venueModifier = Number(Math.max(0.95, Math.min(1.06, 1.0 + ((homeRate - 0.45) * 0.14 * venueShrink))).toFixed(3));
    } else {
      const awayRate = venueMatchesCount > 0 ? (venueSuccessCount / venueMatchesCount) : 0.35;
      venueModifier = Number(Math.max(0.94, Math.min(1.06, 1.0 + ((awayRate - 0.35) * 0.14 * venueShrink))).toFixed(3));
    }

    // 5. Composite Team Strength Rating (TSR)
    const tableWeight = hasStandingsEntry ? 0.25 * standingsReliability : 0;
    const formWeight = 0.75 - tableWeight;
    const rawStrength = (formWeight * formDominance) + (tableWeight * tableMomentum) + (0.25 * shotEfficiency);
    const strengthRating = Number(Math.max(15.0, Math.min(90.0, rawStrength)).toFixed(1));

    return {
      strengthRating,
      formDominance,
      tableMomentum,
      shotEfficiency,
      venueModifier,
      recentMatches: enrichedRecentMatches,
      avgRecentOpponentStrength,
      relativeScheduleDifficulty,
      scheduleAdjustmentFactor,
    };
  }

  /**
   * Derives 1X2 win expectancy and strength difference from CSF profiles
   */
  public static getTeamStrengthExpectancy(
    homeProfile: { strengthRating: number; venueModifier: number },
    awayProfile: { strengthRating: number; venueModifier: number },
    homeAdvantageSetting = 1.12,
    homeAdvantageScale = 1.0
  ): {
    homeWinExpectancy: number;
    drawExpectancy: number;
    awayWinExpectancy: number;
    strengthDifference: number;
  } {
    const venueHome = homeProfile.strengthRating * (homeProfile.venueModifier || 1.0);
    const venueAway = awayProfile.strengthRating * (awayProfile.venueModifier || 1.0);
    const rawDiff = homeProfile.strengthRating - awayProfile.strengthRating;
    const dynamicHomeBonus = Math.max(
      0.3,
      Math.min(2.6, (homeAdvantageSetting - 1.0) * 18 * homeAdvantageScale * (1 / (1 + Math.exp(-(rawDiff + 4) / 18))))
    );
    const strengthDifference = Number((venueHome + dynamicHomeBonus - venueAway).toFixed(1));

    // Calibrated football draw parity curve aligned with ~19.5-20.5% empirical draw rate
    const drawExpectancy = Number((0.202 * Math.exp(-Math.pow(strengthDifference / 36, 2))).toFixed(4));

    // Calibrated logistic win expectancy
    const homeRaw = 1 / (1 + Math.pow(10, -strengthDifference / 48));
    const awayRaw = 1 / (1 + Math.pow(10, strengthDifference / 48));
    const sumRaw = homeRaw + awayRaw || 1.0;

    const remaining = Math.max(0.10, 1.0 - drawExpectancy);
    const homeWinExpectancy = Number(((homeRaw / sumRaw) * remaining).toFixed(4));
    const awayWinExpectancy = Number(((awayRaw / sumRaw) * remaining).toFixed(4));

    const total = homeWinExpectancy + drawExpectancy + awayWinExpectancy;
    return {
      homeWinExpectancy: Number((homeWinExpectancy / total).toFixed(4)),
      drawExpectancy: Number((drawExpectancy / total).toFixed(4)),
      awayWinExpectancy: Number((awayWinExpectancy / total).toFixed(4)),
      strengthDifference,
    };
  }

  /**
   * Augments base historical matches with deduplicated team form & H2H records
   * so Elo ratings cover international, cross-league, and non-cached clubs accurately.
   */
  public static augmentHistoricalMatchesWithH2H(
    baseMatches: HistoricalMatch[],
    h2hEntries: Iterable<HeadToHeadMeasurement>
  ): HistoricalMatch[] {
    const seen = new Set<string>();
    const out: HistoricalMatch[] = [];

    const addMatch = (m: HistoricalMatch) => {
      const t1 = (m.homeTeam || '').toLowerCase().trim();
      const t2 = (m.awayTeam || '').toLowerCase().trim();
      if (!t1 || !t2 || t1 === t2) return;
      const dateKey = (m.matchDate || '').slice(0, 10);
      const key = `${dateKey}__${t1}__${t2}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(m);
    };

    for (const m of baseMatches) {
      addMatch(m);
    }

    for (const h of h2hEntries) {
      if (!h) continue;
      if (h.homeClub && Array.isArray(h.homeRecentMatches)) {
        for (const rm of h.homeRecentMatches) {
          const homeTeam = rm.isHome ? h.homeClub : rm.opponent;
          const awayTeam = rm.isHome ? rm.opponent : h.homeClub;
          const fthg = rm.isHome ? rm.goalsFor : rm.goalsAgainst;
          const ftag = rm.isHome ? rm.goalsAgainst : rm.goalsFor;
          addMatch({
            id: `h2h_${rm.date}_${homeTeam}_${awayTeam}`,
            div: rm.competition || 'INT',
            season: getCurrentSeason(),
            matchDate: rm.date,
            homeTeam,
            awayTeam,
            fthg,
            ftag,
            ftr: fthg > ftag ? 'H' : fthg < ftag ? 'A' : 'D',
          });
        }
      }
      if (h.awayClub && Array.isArray(h.awayRecentMatches)) {
        for (const rm of h.awayRecentMatches) {
          const homeTeam = rm.isHome ? h.awayClub : rm.opponent;
          const awayTeam = rm.isHome ? rm.opponent : h.awayClub;
          const fthg = rm.isHome ? rm.goalsFor : rm.goalsAgainst;
          const ftag = rm.isHome ? rm.goalsAgainst : rm.goalsFor;
          addMatch({
            id: `h2h_${rm.date}_${homeTeam}_${awayTeam}`,
            div: rm.competition || 'INT',
            season: getCurrentSeason(),
            matchDate: rm.date,
            homeTeam,
            awayTeam,
            fthg,
            ftag,
            ftr: fthg > ftag ? 'H' : fthg < ftag ? 'A' : 'D',
          });
        }
      }
      if (Array.isArray(h.recentH2H)) {
        for (const r of h.recentH2H) {
          const parts = (r.score || '').split('-');
          if (parts.length !== 2) continue;
          const hg = parseInt(parts[0], 10);
          const ag = parseInt(parts[1], 10);
          if (isNaN(hg) || isNaN(ag)) continue;
          addMatch({
            id: `h2h_${r.date}_${r.homeTeam}_${r.awayTeam}`,
            div: r.competition || 'INT',
            season: getCurrentSeason(),
            matchDate: r.date,
            homeTeam: r.homeTeam,
            awayTeam: r.awayTeam,
            fthg: hg,
            ftag: ag,
            ftr: hg > ag ? 'H' : hg < ag ? 'A' : 'D',
          });
        }
      }
    }

    return out;
  }

  /**
   * League-tier Elo prior anchor separating elite divisions, 2nd tiers, regional leagues, women's, and youth.
   */
  public static getLeagueEloPrior(div?: string, leagueName?: string, stage?: string): number {
    const tier = classifyLeagueTier(div, leagueName, stage);
    const popularity = getLeaguePopularityScore(div || 'DEFAULT', leagueName, stage);

    if (tier === 'YOUTH_ACADEMY') return 1410;
    if (tier === 'NOVELTY_SMALL_SIDED') return 1450;
    if (tier === 'WOMEN_SENIOR') {
      return popularity >= 750 ? 1500 : 1435;
    }

    if (popularity >= 920) return 1640; // Top-5 European Leagues & UCL
    if (popularity >= 780) return 1565; // UEL/UECL, Championship, Eredivisie, Portugal, Brazil Serie A
    if (popularity >= 620) return 1510; // Mid Tier-1 (Turkey, Belgium, Scotland, Argentina, Liga MX, Japan, etc.)
    if (popularity >= 450) return 1455; // Second tiers & smaller national top divisions
    return 1395; // Lower divisions & regional tiers
  }

  /**
   * Competition Elo learning-rate weight: League (1.0), Cups/Qualifiers (0.68), Friendlies (0.25).
   */
  public static getEloCompetitionWeight(div?: string, leagueName?: string, stage?: string): number {
    const haScale = getCompetitionHomeAdvantageScale(div, leagueName, stage);
    if (haScale <= 0.55) return 0.25;
    if (haScale < 0.85) return 0.68;
    return 1.0;
  }

  /**
   * Single-pass chronological Augmented Elo ratings across the full match graph.
   * - League-tier prior initialization prevents lower-tier clubs from inflating above elite divisions
   * - Competition-weighted K (league=1.0, cup=0.68, friendly=0.25) dampened by V_L
   * - Matched home advantage (40 * haScale) aligned identically with inference expectancy
   */
  public static computeAugmentedEloRatings(
    allMatches: HistoricalMatch[],
    getVolatility?: (div?: string, leagueName?: string) => number
  ): Map<string, number> {
    const ratings = new Map<string, number>();
    const sorted = [...allMatches].sort(
      (a, b) => this.getDateMs(a.matchDate) - this.getDateMs(b.matchDate)
    );
    const now = Date.now();
    const BASE_K = 28;

    for (let i = 0; i < sorted.length; i++) {
      const m = sorted[i];
      const compCtx: CompetitionContext = { div: m.div, leagueName: m.leagueName };
      const hKey = getTeamJoinKey(m.homeTeam, compCtx);
      const aKey = getTeamJoinKey(m.awayTeam, compCtx);
      if (!hKey || !aKey || hKey === aKey) continue;

      const leaguePrior = this.getLeagueEloPrior(m.div, m.leagueName);
      const hElo = ratings.get(hKey) ?? leaguePrior;
      const aElo = ratings.get(aKey) ?? leaguePrior;

      const gd = Math.abs((m.fthg || 0) - (m.ftag || 0));
      const marginMult = Math.min(1.65, 1.0 + 0.35 * Math.log1p(gd));
      const dateMs = this.getDateMs(m.matchDate);
      const ageDays = dateMs > 0 ? Math.max(0, (now - dateMs) / 86400000) : 180;
      const recency = ageDays > 730 ? 0.35 : Math.exp(-ageDays / 420);

      const rawVl = getVolatility ? getVolatility(m.div, m.leagueName) : 1.0;
      const volatility = Math.max(0.75, Math.min(1.35, Number.isFinite(rawVl) ? rawVl : 1.0));
      const compWeight = this.getEloCompetitionWeight(m.div, m.leagueName);
      const haScale = getCompetitionHomeAdvantageScale(m.div, m.leagueName);
      const matchHA = 40 * haScale;

      const effectiveK = (BASE_K * compWeight) / volatility;
      const expHome = 1 / (1 + Math.pow(10, (aElo - (hElo + matchHA)) / 400));
      const actualHome = m.ftr === 'H' ? 1.0 : m.ftr === 'D' ? 0.5 : 0.0;
      const delta = effectiveK * marginMult * recency * (actualHome - expHome);

      ratings.set(hKey, hElo + delta);
      ratings.set(aKey, aElo - delta);
    }

    const rounded = new Map<string, number>();
    for (const [k, v] of ratings.entries()) {
      rounded.set(k, Math.round(v));
    }
    return rounded;
  }

  private static eloLookupCache = new WeakMap<Map<string, number>, Map<string, number>>();

  public static getTeamElo(
    teamName: string,
    ratingsMap: Map<string, number>,
    defaultElo = 1500,
    competitionContext?: CompetitionContext | string | null
  ): number {
    const clean = teamName.toLowerCase().trim();
    const targetCohort = resolveTeamCohort(teamName, competitionContext);
    const joinKey = getTeamJoinKey(teamName, competitionContext);
    if (joinKey && ratingsMap.has(joinKey)) return ratingsMap.get(joinKey)!;
    if (ratingsMap.has(clean)) return ratingsMap.get(clean)!;

    let mapCache = this.eloLookupCache.get(ratingsMap);
    if (!mapCache) {
      mapCache = new Map<string, number>();
      this.eloLookupCache.set(ratingsMap, mapCache);
    }
    const cacheKey = `${targetCohort}::${clean}`;
    if (mapCache.has(cacheKey)) return mapCache.get(cacheKey)!;

    let bestScore = 0;
    let bestVal = defaultElo;
    for (const [key, val] of ratingsMap.entries()) {
      const sepIdx = key.indexOf('::');
      const entryCohort = sepIdx >= 0 ? key.slice(0, sepIdx) : undefined;
      const entryName = sepIdx >= 0 ? key.slice(sepIdx + 2) : key;
      if (entryCohort && entryCohort !== targetCohort) continue;
      if (!entryCohort && resolveTeamCohort(entryName) !== targetCohort) continue;
      const s = teamMatchScore(clean, entryName);
      if (s > bestScore) {
        bestScore = s;
        bestVal = val;
      }
    }
    if (bestScore > 0) {
      mapCache.set(cacheKey, bestVal);
      return bestVal;
    }
    return defaultElo;
  }

  public static getEloWinExpectancy(
    homeElo: number,
    awayElo: number,
    homeAdvantage = 40
  ): { homeWinProb: number; drawProb: number; awayWinProb: number; eloDifference: number } {
    const diff = (homeElo + homeAdvantage) - awayElo;
    const drawProb = Number((0.205 * Math.exp(-Math.pow(diff / 260, 2))).toFixed(4));
    const homeRaw = 1 / (1 + Math.pow(10, -(diff - 10) / 400));
    const awayRaw = 1 / (1 + Math.pow(10, (diff + 10) / 400));
    const remaining = Math.max(0.1, 1 - drawProb);
    const sumRaw = homeRaw + awayRaw || 1.0;
    const homeWinProb = Number(((homeRaw / sumRaw) * remaining).toFixed(4));
    const awayWinProb = Number(((awayRaw / sumRaw) * remaining).toFixed(4));
    const total = homeWinProb + drawProb + awayWinProb;
    return {
      homeWinProb: Number((homeWinProb / total).toFixed(4)),
      drawProb: Number((drawProb / total).toFixed(4)),
      awayWinProb: Number((awayWinProb / total).toFixed(4)),
      eloDifference: diff,
    };
  }

  // =========================================================================
  // PILLAR 1: EXPECTED GOALS (xG) + RECENT PERFORMANCE (5-10 MATCHES)
  // =========================================================================

  /**
   * Evaluates the quality of chances created and conceded over the last 5-10 matches,
   * adjusted for opponent strength (avoiding reliance solely on wins/losses).
   *
   * Chance Quality Formulation:
   * - If shots on target and shots are present:
   *     xG = (Shots on Target * 0.31) + ((Shots - SoT) * 0.06)
   * - If only final scores exist:
   *     xG = (Goals * 0.72) + 0.35
   *
   * Opponent Strength Adjustment:
   * - Chances created against high-defense teams get boosted.
   * - Chances conceded against weak attacks indicate elevated defensive vulnerability.
   */
  public static computeOpponentAdjustedXG(
    teamName: string,
    allMatches: HistoricalMatch[],
    eloRatings: Map<string, number>,
    windowSize = 15,
    decayRate = 0.92,
    scrapedRecent?: TeamFormMatch[],
    preResolvedRecent?: TeamFormMatch[],
    scheduleContext?: {
      currentOpponentStrength?: number;
      primaryStandings?: LeagueStandingTable | null;
      standingsIndex?: StandingsStrengthIndex | null;
      volatilityCoefficient?: number;
      leagueBaselineElo?: number;
    }
  ): {
    rawXG: number;
    rawXGA: number;
    adjustedXG: number;
    adjustedXGA: number;
    homeAdjustedXG: number;
    homeAdjustedXGA: number;
    homeMatchesCount: number;
    awayAdjustedXG: number;
    awayAdjustedXGA: number;
    awayMatchesCount: number;
    opponentAdjustmentFactor: number;
    avgRecentOpponentStrength: number;
    relativeScheduleDifficulty: number;
    scheduleAdjustmentFactor: number;
    rollingMatchesCount: number;
    formattedRecent: TeamFormMatch[];
    shotThreatXG?: number;
    shotTelemetryCoverage?: number;
  } {
    const vL = Math.max(0.75, Math.min(1.35, scheduleContext?.volatilityCoefficient ?? 1.0));
    const baselineElo = scheduleContext?.leagueBaselineElo ?? 1500;
    const recentMatchesList =
      preResolvedRecent ??
      this.resolveSeasonRecentMatches(teamName, allMatches, windowSize, scrapedRecent);

    if (recentMatchesList.length === 0) {
      return {
        rawXG: 0.0,
        rawXGA: 0.0,
        adjustedXG: 0.0,
        adjustedXGA: 0.0,
        homeAdjustedXG: 0.0,
        homeAdjustedXGA: 0.0,
        homeMatchesCount: 0,
        awayAdjustedXG: 0.0,
        awayAdjustedXGA: 0.0,
        awayMatchesCount: 0,
        opponentAdjustmentFactor: 1.0,
        avgRecentOpponentStrength: 50.0,
        relativeScheduleDifficulty: 0.0,
        scheduleAdjustmentFactor: 1.0,
        rollingMatchesCount: 0,
        formattedRecent: [],
        shotThreatXG: 0.0,
        shotTelemetryCoverage: 0.0,
      };
    }

    let weightedXGCreated = 0;
    let weightedXGConceded = 0;
    let weightedRawXG = 0;
    let weightedRawXGA = 0;
    let weightedShotThreatSum = 0;
    let shotTelemetryMatches = 0;
    let totalWeight = 0;
    let homeWeightSum = 0;
    let homeXGCreatedSum = 0;
    let homeXGConcededSum = 0;
    let homeMatchesCount = 0;
    let awayWeightSum = 0;
    let awayXGCreatedSum = 0;
    let awayXGConcededSum = 0;
    let awayMatchesCount = 0;
    let weightedOppEloSum = 0;
    let weightedOppStrengthSum = 0;
    const effectiveDecay = Math.max(0.88, Math.min(0.95, decayRate));
    const formattedRecent: TeamFormMatch[] = [];

    for (let i = 0; i < recentMatchesList.length; i++) {
      const m = recentMatchesList[i];
      const weight = Math.pow(effectiveDecay, i);

      // 1. Chance quality calculation with Bayesian shot-threat proxy + scoreline anchor
      let matchXG = 0;
      let matchXGA = 0;
      let matchShotThreat = 0;
      let matchShotThreatConceded = 0;
      const winGf = m.goalsFor <= 3 ? m.goalsFor : 3 + Math.log1p(m.goalsFor - 3) * 0.85;
      const winGa = m.goalsAgainst <= 3 ? m.goalsAgainst : 3 + Math.log1p(m.goalsAgainst - 3) * 0.85;

      const hasForShots = m.shotsOnTargetFor !== undefined && m.shotsFor !== undefined;
      const hasAgainstShots = m.shotsOnTargetAgainst !== undefined && m.shotsAgainst !== undefined;

      if (hasForShots) {
        shotTelemetryMatches++;
        const offTarget = Math.max(0, m.shotsFor! - m.shotsOnTargetFor!);
        const corners = m.cornersFor ?? 0;
        matchShotThreat = (m.shotsOnTargetFor! * 0.31) + (offTarget * 0.055) + (corners * 0.02);
        // Convex blend: 65% shot creation threat + 35% winsorized scoreline
        matchXG = (0.65 * matchShotThreat) + (0.35 * winGf);
      } else {
        matchShotThreat = winGf;
        matchXG = (winGf * 0.88) + 0.12;
      }

      if (hasAgainstShots) {
        const offTargetAgainst = Math.max(0, m.shotsAgainst! - m.shotsOnTargetAgainst!);
        const cornersAgainst = m.cornersAgainst ?? 0;
        matchShotThreatConceded = (m.shotsOnTargetAgainst! * 0.31) + (offTargetAgainst * 0.055) + (cornersAgainst * 0.02);
        // Convex blend for defensive concession
        matchXGA = (0.65 * matchShotThreatConceded) + (0.35 * winGa);
      } else {
        matchShotThreatConceded = winGa;
        matchXGA = (winGa * 0.88) + 0.12;
      }

      // Bound single-match extremes cleanly (winsorized ceiling prevents freak 6-0 outliers from dominating form)
      matchXG = Math.max(0.12, Math.min(3.15, matchXG));
      matchXGA = Math.max(0.12, Math.min(3.15, matchXGA));
      matchShotThreat = Math.max(0.12, Math.min(3.50, matchShotThreat));
      matchShotThreatConceded = Math.max(0.12, Math.min(3.50, matchShotThreatConceded));

      weightedShotThreatSum += matchShotThreat * weight;

      // 2. Hybrid opponent strength adjustment relative to league Elo baseline
      const oppResolved = this.resolveOpponentHybridStrength(m.opponent, {
        eloRatings,
        primaryStandings: scheduleContext?.primaryStandings,
        standingsIndex: scheduleContext?.standingsIndex,
        volatilityCoefficient: vL,
        defaultElo: baselineElo,
      });
      const oppEffectiveElo = oppResolved.effectiveElo;
      weightedOppEloSum += oppEffectiveElo * weight;
      weightedOppStrengthSum += oppResolved.hybridStrength * weight;

      const oppFactor = Math.max(0.78, Math.min(1.28, Math.pow(10, (oppEffectiveElo - baselineElo) / 700)));

      const matchAdjustedXG = matchXG * oppFactor;
      const matchAdjustedXGA = matchXGA * (1 / oppFactor);

      weightedRawXG += matchXG * weight;
      weightedRawXGA += matchXGA * weight;
      weightedXGCreated += matchAdjustedXG * weight;
      weightedXGConceded += matchAdjustedXGA * weight;
      totalWeight += weight;

      if (m.isHome) {
        homeWeightSum += weight;
        homeXGCreatedSum += matchAdjustedXG * weight;
        homeXGConcededSum += matchAdjustedXGA * weight;
        homeMatchesCount++;
      } else {
        awayWeightSum += weight;
        awayXGCreatedSum += matchAdjustedXG * weight;
        awayXGConcededSum += matchAdjustedXGA * weight;
        awayMatchesCount++;
      }

      formattedRecent.push({
        ...m,
        shotThreatXG: Number(matchShotThreat.toFixed(2)),
        shotThreatXGA: Number(matchShotThreatConceded.toFixed(2)),
        opponentStrength: oppResolved.hybridStrength,
        opponentElo: Math.round(oppEffectiveElo),
        ...(oppResolved.rank !== undefined ? { opponentRank: oppResolved.rank } : {}),
      });
    }

    const avgOppElo = totalWeight > 0 ? weightedOppEloSum / totalWeight : baselineElo;
    const opponentAdjustmentFactor = Number((avgOppElo / baselineElo).toFixed(3));
    const avgRecentOpponentStrength = Number(
      (totalWeight > 0 ? weightedOppStrengthSum / totalWeight : 50.0).toFixed(1)
    );
    const currentOppStrength = scheduleContext?.currentOpponentStrength;
    const relativeScheduleDifficulty = Number(
      (currentOppStrength !== undefined
        ? avgRecentOpponentStrength - currentOppStrength
        : avgRecentOpponentStrength - 50.0
      ).toFixed(1)
    );
    const n = recentMatchesList.length;
    const sampleShrink = n / (n + 5 * vL);
    const rawScheduleShift = Math.tanh(relativeScheduleDifficulty / 28) * 0.15 * sampleShrink;
    const scheduleAdjustmentFactor = Number(
      Math.max(0.85, Math.min(1.15, 1.0 + rawScheduleShift)).toFixed(3)
    );

    const rawXG = Number((weightedRawXG / totalWeight).toFixed(2));
    const rawXGA = Number((weightedRawXGA / totalWeight).toFixed(2));
    const adjustedXG = Number((weightedXGCreated / totalWeight).toFixed(2));
    const adjustedXGA = Number((weightedXGConceded / totalWeight).toFixed(2));
    const shotThreatXG = Number((weightedShotThreatSum / (totalWeight || 1)).toFixed(2));
    const shotTelemetryCoverage = Number((shotTelemetryMatches / Math.max(1, recentMatchesList.length)).toFixed(2));

    return {
      rawXG,
      rawXGA,
      adjustedXG,
      adjustedXGA,
      homeAdjustedXG: homeWeightSum > 0 ? Number((homeXGCreatedSum / homeWeightSum).toFixed(2)) : adjustedXG,
      homeAdjustedXGA: homeWeightSum > 0 ? Number((homeXGConcededSum / homeWeightSum).toFixed(2)) : adjustedXGA,
      homeMatchesCount,
      awayAdjustedXG: awayWeightSum > 0 ? Number((awayXGCreatedSum / awayWeightSum).toFixed(2)) : adjustedXG,
      awayAdjustedXGA: awayWeightSum > 0 ? Number((awayXGConcededSum / awayWeightSum).toFixed(2)) : adjustedXGA,
      awayMatchesCount,
      opponentAdjustmentFactor,
      avgRecentOpponentStrength,
      relativeScheduleDifficulty,
      scheduleAdjustmentFactor,
      rollingMatchesCount: recentMatchesList.length,
      formattedRecent,
      shotThreatXG,
      shotTelemetryCoverage,
    };
  }

  // =========================================================================
  // PILLAR 3: TEAM NEWS AND TACTICAL CONTEXT
  // =========================================================================

  /**
   * Evaluates team news, rest days, injuries, suspensions, and tactical motivation.
   * As specified by evidence-based research:
   * "Use these as adjustments, not as reasons to ignore the statistical evidence."
   * Applies bounded adjustments within [0.90, 1.10].
   */
  public static computeTacticalAdjustments(
    homeTeam: string,
    awayTeam: string,
    context?: MatchTacticalContextInput
  ): TacticalContextBreakdown {
    const restHome = context?.restDaysHome;
    const restAway = context?.restDaysAway;
    const restDiff = (restHome !== undefined && restAway !== undefined) ? (restHome - restAway) : 0;

    let fatigueHome = 1.0;
    let fatigueAway = 1.0;
    let attackDeflatorHome = 1.0;
    let defenseDeflatorHome = 1.0;
    let attackDeflatorAway = 1.0;
    let defenseDeflatorAway = 1.0;
    const tacticalNotes: string[] = [];

    // 1. Dynamic non-linear rest days & recovery curve
    if (restHome !== undefined) {
      if (restHome <= 2) {
        fatigueHome *= 0.91;
        tacticalNotes.push(`${homeTeam} acute turnaround (${restHome}d rest)`);
      } else if (restHome === 3) {
        fatigueHome *= 0.95;
        tacticalNotes.push(`${homeTeam} short turnaround (${restHome}d rest)`);
      } else if (restHome >= 7 && restHome <= 10) {
        fatigueHome *= 1.02;
      } else if (restHome >= 14) {
        fatigueHome *= 0.97;
        tacticalNotes.push(`${homeTeam} layoff rhythm decay (${restHome}d rest)`);
      }
    }

    if (restAway !== undefined) {
      if (restAway <= 2) {
        fatigueAway *= 0.91;
        tacticalNotes.push(`${awayTeam} acute turnaround (${restAway}d rest)`);
      } else if (restAway === 3) {
        fatigueAway *= 0.95;
        tacticalNotes.push(`${awayTeam} short turnaround (${restAway}d rest)`);
      } else if (restAway >= 7 && restAway <= 10) {
        fatigueAway *= 1.02;
      } else if (restAway >= 14) {
        fatigueAway *= 0.97;
        tacticalNotes.push(`${awayTeam} layoff rhythm decay (${restAway}d rest)`);
      }
    }

    // 2. Schedule congestion detection from recent fixture dates (e.g. 3+ matches in 10 days)
    const checkCongestion = (teamName: string, recent?: TeamFormMatch[]) => {
      if (!recent || recent.length < 3) return false;
      const sortedDates = recent
        .map((m) => this.getDateMs(m.date))
        .filter((ms) => ms > 0)
        .sort((a, b) => b - a);
      if (sortedDates.length >= 3) {
        const spanDays = (sortedDates[0] - sortedDates[2]) / 86400000;
        if (spanDays <= 10.5) {
          return true;
        }
      }
      return false;
    };

    if (checkCongestion(homeTeam, context?.recentMatchesHome)) {
      fatigueHome *= 0.95;
      tacticalNotes.push(`${homeTeam} schedule congestion (3 matches in ≤10d)`);
    }
    if (checkCongestion(awayTeam, context?.recentMatchesAway)) {
      fatigueAway *= 0.95;
      tacticalNotes.push(`${awayTeam} schedule congestion (3 matches in ≤10d)`);
    }

    // 3. Position-weighted lineup depletion modeling
    const parsePositionImpact = (rawText: string) => {
      const lower = rawText.toLowerCase();
      let gkCount = 0;
      let dfCount = 0;
      let fwCount = 0;
      let mfCount = 0;
      const tokens = lower.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
      for (const tok of tokens) {
        if (tok.includes('goalkeeper') || tok.includes('(gk)') || tok.includes('(g)') || tok.includes(' keeper')) {
          gkCount++;
        } else if (tok.includes('defender') || tok.includes('centre-back') || tok.includes('center back') || tok.includes('(cb)') || tok.includes('(d)') || tok.includes('full back')) {
          dfCount++;
        } else if (tok.includes('striker') || tok.includes('forward') || tok.includes('(fw)') || tok.includes('(f)') || tok.includes('winger') || tok.includes('top scorer')) {
          fwCount++;
        } else if (tok.includes('midfielder') || tok.includes('(mf)') || tok.includes('(m)') || tok.includes('playmaker')) {
          mfCount++;
        }
      }
      return { gkCount, dfCount, fwCount, mfCount, totalTokens: tokens.length };
    };

    let homeInjuriesDetailed = false;
    let awayInjuriesDetailed = false;

    if (context?.information && context.information.length > 0) {
      for (const item of context.information) {
        const cat = item.category?.toLowerCase() || '';
        const val = item.value || '';
        const valLower = val.toLowerCase();

        if (cat.includes('missing') || cat.includes('injury') || cat.includes('suspension')) {
          const homeHit = valLower.includes(homeTeam.toLowerCase());
          const awayHit = valLower.includes(awayTeam.toLowerCase());

          if (homeHit) {
            const { gkCount, dfCount, fwCount, mfCount, totalTokens } = parsePositionImpact(val);
            if (gkCount > 0 || dfCount > 0 || fwCount > 0 || mfCount > 0) {
              homeInjuriesDetailed = true;
              if (gkCount > 0) {
                defenseDeflatorHome *= Math.min(1.15, 1.0 + gkCount * 0.10);
                tacticalNotes.push(`${homeTeam} missing primary goalkeeper`);
              }
              if (dfCount > 0) {
                defenseDeflatorHome *= Math.min(1.14, 1.0 + dfCount * 0.05);
                tacticalNotes.push(`${homeTeam} defensive line absences (${dfCount})`);
              }
              if (fwCount > 0) {
                attackDeflatorHome *= Math.max(0.85, 1.0 - fwCount * 0.08);
                tacticalNotes.push(`${homeTeam} key attacking absences (${fwCount})`);
              }
              if (mfCount > 0) {
                attackDeflatorHome *= Math.max(0.92, 1.0 - mfCount * 0.04);
                defenseDeflatorHome *= Math.min(1.08, 1.0 + mfCount * 0.03);
              }
            } else if (!homeInjuriesDetailed) {
              const count = Math.max(1, totalTokens);
              attackDeflatorHome *= Math.max(0.88, 1.0 - count * 0.02);
              defenseDeflatorHome *= Math.min(1.12, 1.0 + count * 0.02);
              tacticalNotes.push(`${homeTeam} squad absences (${count} listed)`);
              homeInjuriesDetailed = true;
            }
          }

          if (awayHit) {
            const { gkCount, dfCount, fwCount, mfCount, totalTokens } = parsePositionImpact(val);
            if (gkCount > 0 || dfCount > 0 || fwCount > 0 || mfCount > 0) {
              awayInjuriesDetailed = true;
              if (gkCount > 0) {
                defenseDeflatorAway *= Math.min(1.15, 1.0 + gkCount * 0.10);
                tacticalNotes.push(`${awayTeam} missing primary goalkeeper`);
              }
              if (dfCount > 0) {
                defenseDeflatorAway *= Math.min(1.14, 1.0 + dfCount * 0.05);
                tacticalNotes.push(`${awayTeam} defensive line absences (${dfCount})`);
              }
              if (fwCount > 0) {
                attackDeflatorAway *= Math.max(0.85, 1.0 - fwCount * 0.08);
                tacticalNotes.push(`${awayTeam} key attacking absences (${fwCount})`);
              }
              if (mfCount > 0) {
                attackDeflatorAway *= Math.max(0.92, 1.0 - mfCount * 0.04);
                defenseDeflatorAway *= Math.min(1.08, 1.0 + mfCount * 0.03);
              }
            } else if (!awayInjuriesDetailed) {
              const count = Math.max(1, totalTokens);
              attackDeflatorAway *= Math.max(0.88, 1.0 - count * 0.02);
              defenseDeflatorAway *= Math.min(1.12, 1.0 + count * 0.02);
              tacticalNotes.push(`${awayTeam} squad absences (${count} listed)`);
              awayInjuriesDetailed = true;
            }
          }
        }

        if (cat.includes('referee') || cat.includes('venue')) {
          tacticalNotes.push(`${item.category}: ${item.value}`);
        }
      }
    }

    // Generic structured count fallback if detailed text parsing didn't trigger
    if (!homeInjuriesDetailed && typeof context?.homeMissingCount === 'number' && context.homeMissingCount > 0) {
      attackDeflatorHome *= Math.max(0.88, 1.0 - context.homeMissingCount * 0.02);
      defenseDeflatorHome *= Math.min(1.12, 1.0 + context.homeMissingCount * 0.02);
      tacticalNotes.push(`${homeTeam} missing ${context.homeMissingCount} squad player(s)`);
    }
    if (!awayInjuriesDetailed && typeof context?.awayMissingCount === 'number' && context.awayMissingCount > 0) {
      attackDeflatorAway *= Math.max(0.88, 1.0 - context.awayMissingCount * 0.02);
      defenseDeflatorAway *= Math.min(1.12, 1.0 + context.awayMissingCount * 0.02);
      tacticalNotes.push(`${awayTeam} missing ${context.awayMissingCount} squad player(s)`);
    }

    // Bounded adjustments within safe ranges
    fatigueHome = Math.max(0.86, Math.min(1.10, Number(fatigueHome.toFixed(3))));
    fatigueAway = Math.max(0.86, Math.min(1.10, Number(fatigueAway.toFixed(3))));
    attackDeflatorHome = Math.max(0.84, Math.min(1.05, Number(attackDeflatorHome.toFixed(3))));
    defenseDeflatorHome = Math.max(0.95, Math.min(1.18, Number(defenseDeflatorHome.toFixed(3))));
    attackDeflatorAway = Math.max(0.84, Math.min(1.05, Number(attackDeflatorAway.toFixed(3))));
    defenseDeflatorAway = Math.max(0.95, Math.min(1.18, Number(defenseDeflatorAway.toFixed(3))));

    return {
      restDaysHome: restHome,
      restDaysAway: restAway,
      restDifferential: restDiff,
      fatigueAdjustmentHome: fatigueHome,
      fatigueAdjustmentAway: fatigueAway,
      attackDeflatorHome,
      defenseDeflatorHome,
      attackDeflatorAway,
      defenseDeflatorAway,
      dynamicFatigueHome: fatigueHome,
      dynamicFatigueAway: fatigueAway,
      tacticalNotes,
    };
  }

  // =========================================================================
  // VOLATILITY CALIBRATION HELPERS (POINTS C & D)
  // =========================================================================

  /**
   * Point C: Post-Processing Probability Calibration (Temperature Scaling)
   * P_calibrated_i = exp(log(P_raw_i) / T) / sum_j exp(log(P_raw_j) / T), where T = V_L ^ alpha
   */
  public static applyTemperatureScaling(
    homeWinRaw: number,
    drawRaw: number,
    awayWinRaw: number,
    volatilityCoefficient = 1.0,
    alpha = 1.0
  ): {
    homeWinProb: number;
    drawProb: number;
    awayWinProb: number;
    temperature: number;
  } {
    const vL = Math.max(0.75, Math.min(1.35, Number.isFinite(volatilityCoefficient) ? volatilityCoefficient : 1.0));
    const safeAlpha = Math.max(0.5, Math.min(1.5, Number.isFinite(alpha) ? alpha : 1.0));
    const temperature = Math.pow(vL, safeAlpha);

    const eps = 1e-6;
    const raw = [
      Math.max(eps, homeWinRaw),
      Math.max(eps, drawRaw),
      Math.max(eps, awayWinRaw),
    ];
    const scaledLogits = raw.map((p) => Math.log(p) / temperature);
    const maxLogit = Math.max(scaledLogits[0], scaledLogits[1], scaledLogits[2]);
    const exps = scaledLogits.map((l) => Math.exp(l - maxLogit));
    const sumExp = exps[0] + exps[1] + exps[2] || 1.0;

    return {
      homeWinProb: exps[0] / sumExp,
      drawProb: exps[1] / sumExp,
      awayWinProb: exps[2] / sumExp,
      temperature: Number(temperature.toFixed(4)),
    };
  }

  private static createSeededRng(seedStr: string): () => number {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < seedStr.length; i++) {
      h ^= seedStr.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return () => {
      h += 0x6d2b79f5;
      let t = Math.imul(h ^ (h >>> 15), 1 | h);
      t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  private static sampleStandardNormal(rng: () => number): number {
    const u1 = Math.max(1e-9, rng());
    const u2 = rng();
    return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  }

  /**
   * Marsaglia-Tsang Gamma(shape, scale) sampler with mean = mu and std = sigma
   */
  private static sampleGammaMeanStd(mu: number, sigma: number, rng: () => number): number {
    const safeMu = Math.max(0.05, mu);
    if (sigma <= 1e-4) return safeMu;
    const variance = sigma * sigma;
    const shape = (safeMu * safeMu) / variance;
    const scale = variance / safeMu;

    if (shape < 1) {
      const u = Math.max(1e-9, rng());
      return this.sampleGammaMeanStd(safeMu * (shape + 1) / shape, sigma, rng) * Math.pow(u, 1 / shape);
    }

    const d = shape - 1 / 3;
    const c = 1 / Math.sqrt(9 * d);
    for (let attempt = 0; attempt < 16; attempt++) {
      const x = this.sampleStandardNormal(rng);
      const vBase = 1 + c * x;
      if (vBase <= 0) continue;
      const v = vBase * vBase * vBase;
      const u = Math.max(1e-9, rng());
      if (u < 1 - 0.0331 * x * x * x * x) return Math.max(0.05, d * v * scale);
      if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return Math.max(0.05, d * v * scale);
    }
    return safeMu;
  }

  private static samplePoisson(lambda: number, rng: () => number): number {
    const l = Math.max(0.01, Math.min(12.0, lambda));
    const L = Math.exp(-l);
    let k = 0;
    let p = 1.0;
    do {
      k++;
      p *= Math.max(1e-12, rng());
    } while (p > L && k < 15);
    return k - 1;
  }

  /**
   * Point D: Competition-variance Monte Carlo Match Simulation.
   * Samples λ_sim ~ Gamma(μ = λ_pred, σ = σ_base * V_L) before Poisson scoreline realization.
   */
  public static simulateMatchMonteCarlo(
    homeLambda: number,
    awayMu: number,
    volatilityCoefficient = 1.0,
    options?: {
      iterations?: number;
      sigmaBase?: number;
      seedKey?: string;
    }
  ): MonteCarloSimulationSummary {
    const vL = Math.max(0.75, Math.min(1.35, volatilityCoefficient || 1.0));
    const sigmaBase = Math.max(0.05, Math.min(0.6, options?.sigmaBase ?? 0.22));
    const sigmaEffective = Number((sigmaBase * vL).toFixed(4));
    const iterations = Math.max(50, Math.min(10000, Math.round(options?.iterations ?? 400)));
    const rng = this.createSeededRng(
      options?.seedKey || `${homeLambda.toFixed(3)}_${awayMu.toFixed(3)}_${vL.toFixed(3)}`
    );

    let homeWins = 0;
    let draws = 0;
    let awayWins = 0;
    let over25 = 0;
    let btts = 0;
    const hLambdas = new Array<number>(iterations);
    const aMus = new Array<number>(iterations);

    for (let i = 0; i < iterations; i++) {
      const hSimLambda = this.sampleGammaMeanStd(homeLambda, sigmaEffective, rng);
      const aSimMu = this.sampleGammaMeanStd(awayMu, sigmaEffective, rng);
      hLambdas[i] = hSimLambda;
      aMus[i] = aSimMu;

      const hg = this.samplePoisson(hSimLambda, rng);
      const ag = this.samplePoisson(aSimMu, rng);
      if (hg > ag) homeWins++;
      else if (hg === ag) draws++;
      else awayWins++;
      if (hg + ag >= 3) over25++;
      if (hg > 0 && ag > 0) btts++;
    }

    hLambdas.sort((a, b) => a - b);
    aMus.sort((a, b) => a - b);
    const pct = (arr: number[], q: number) =>
      Number(arr[Math.min(arr.length - 1, Math.max(0, Math.floor((arr.length - 1) * q)))].toFixed(2));

    return {
      iterations,
      sigmaEffective,
      homeWinProb: Number((homeWins / iterations).toFixed(3)),
      drawProb: Number((draws / iterations).toFixed(3)),
      awayWinProb: Number((awayWins / iterations).toFixed(3)),
      over25Prob: Number((over25 / iterations).toFixed(3)),
      bttsProb: Number((btts / iterations).toFixed(3)),
      homeGoalsP10: pct(hLambdas, 0.1),
      homeGoalsP50: pct(hLambdas, 0.5),
      homeGoalsP90: pct(hLambdas, 0.9),
      awayGoalsP10: pct(aMus, 0.1),
      awayGoalsP50: pct(aMus, 0.5),
      awayGoalsP90: pct(aMus, 0.9),
    };
  }

  /**
   * Point D: Monte Carlo Season Simulator using σ_effective = σ_base * V_L match variance shocks.
   */
  public static simulateSeasonMonteCarlo(
    scheduledFixtures: Array<{ homeTeam: string; awayTeam: string; homeLambda: number; awayMu: number }>,
    volatilityCoefficient = 1.0,
    options?: {
      simulations?: number;
      sigmaBase?: number;
      seedKey?: string;
    }
  ): Array<{
    team: string;
    avgPoints: number;
    pointsStdDev: number;
    titleWinProb: number;
    top4Prob: number;
    bottom3Prob: number;
  }> {
    const vL = Math.max(0.75, Math.min(1.35, volatilityCoefficient || 1.0));
    const sigmaBase = Math.max(0.05, Math.min(0.6, options?.sigmaBase ?? 0.22));
    const sigmaEff = sigmaBase * vL;
    const sims = Math.max(20, Math.min(2000, Math.round(options?.simulations ?? 250)));
    const rng = this.createSeededRng(options?.seedKey || `season_${vL.toFixed(3)}_${scheduledFixtures.length}`);

    const teamNamesSet = new Set<string>();
    for (const f of scheduledFixtures) {
      teamNamesSet.add(f.homeTeam);
      teamNamesSet.add(f.awayTeam);
    }
    const teams = Array.from(teamNamesSet);
    if (teams.length === 0) return [];

    const ptsSamples = new Map<string, number[]>(teams.map((t) => [t, []]));
    const titleCounts = new Map<string, number>(teams.map((t) => [t, 0]));
    const top4Counts = new Map<string, number>(teams.map((t) => [t, 0]));
    const bottom3Counts = new Map<string, number>(teams.map((t) => [t, 0]));

    for (let s = 0; s < sims; s++) {
      const tablePts = new Map<string, number>(teams.map((t) => [t, 0]));
      const tableGd = new Map<string, number>(teams.map((t) => [t, 0]));

      for (const f of scheduledFixtures) {
        const hLam = this.sampleGammaMeanStd(f.homeLambda, sigmaEff, rng);
        const aMu = this.sampleGammaMeanStd(f.awayMu, sigmaEff, rng);
        const hg = this.samplePoisson(hLam, rng);
        const ag = this.samplePoisson(aMu, rng);

        tableGd.set(f.homeTeam, (tableGd.get(f.homeTeam) || 0) + (hg - ag));
        tableGd.set(f.awayTeam, (tableGd.get(f.awayTeam) || 0) + (ag - hg));
        if (hg > ag) {
          tablePts.set(f.homeTeam, (tablePts.get(f.homeTeam) || 0) + 3);
        } else if (ag > hg) {
          tablePts.set(f.awayTeam, (tablePts.get(f.awayTeam) || 0) + 3);
        } else {
          tablePts.set(f.homeTeam, (tablePts.get(f.homeTeam) || 0) + 1);
          tablePts.set(f.awayTeam, (tablePts.get(f.awayTeam) || 0) + 1);
        }
      }

      const ranked = [...teams].sort((a, b) => {
        const pDiff = (tablePts.get(b) || 0) - (tablePts.get(a) || 0);
        if (pDiff !== 0) return pDiff;
        return (tableGd.get(b) || 0) - (tableGd.get(a) || 0);
      });

      ranked.forEach((team, idx) => {
        ptsSamples.get(team)!.push(tablePts.get(team) || 0);
        if (idx === 0) titleCounts.set(team, (titleCounts.get(team) || 0) + 1);
        if (idx < 4) top4Counts.set(team, (top4Counts.get(team) || 0) + 1);
        if (idx >= Math.max(0, ranked.length - 3)) bottom3Counts.set(team, (bottom3Counts.get(team) || 0) + 1);
      });
    }

    return teams
      .map((team) => {
        const arr = ptsSamples.get(team)!;
        const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
        const variance = arr.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / arr.length;
        return {
          team,
          avgPoints: Number(mean.toFixed(1)),
          pointsStdDev: Number(Math.sqrt(variance).toFixed(2)),
          titleWinProb: Number(((titleCounts.get(team) || 0) / sims).toFixed(3)),
          top4Prob: Number(((top4Counts.get(team) || 0) / sims).toFixed(3)),
          bottom3Prob: Number(((bottom3Counts.get(team) || 0) / sims).toFixed(3)),
        };
      })
      .sort((a, b) => b.avgPoints - a.avgPoints);
  }

  // =========================================================================
  // PILLAR 4: BIVARIATE DIXON-COLES GOAL MODEL & PROBABILITY CALCULATION
  // =========================================================================

  /**
   * Generates a complete match probability prediction using the full Evidence-Based framework:
   * - Opponent-adjusted xG created/conceded over 5-10 matches
   * - Augmented Elo Ratings dampened by League Volatility Coefficient (K / V_L)
   * - Early-season prior shrinkage scaled by V_L
   * - Tactical context & rest day adjustments
   * - Bivariate Dixon-Coles goal model with low-scoring correlation correction (ρ = -0.11)
   * - Post-processing Temperature Scaling (T = V_L ^ α)
   * - Monte Carlo variance simulation (σ = σ_base * V_L)
   */
  public static predictMatch(
    homeTeam: string,
    awayTeam: string,
    leagueHistoricalMatches: HistoricalMatch[] = [],
    settings?: EngineSettings,
    realScrapedH2H?: HeadToHeadMeasurement | null,
    allHistoricalMatches?: HistoricalMatch[],
    tacticalInput?: MatchTacticalContextInput,
    standings?: LeagueStandingTable | null,
    eloRatingsMapOverride?: Map<string, number>,
    marketOdds?: ScrapedMarketOdds | null,
    volatilityConfig?: {
      leagueId?: string;
      leagueName?: string;
      volatilityCoefficient?: number;
      temperatureAlpha?: number;
      dixonColesRho?: number;
      isFallback?: boolean;
      leagueRule?: LeagueRuleProfile | LeagueRuleContext | null;
    },
    standingsStrengthIndex?: StandingsStrengthIndex | null,
    options?: {
      calibrationProfile?: CalibrationProfile | null;
      effectiveMinDepth?: number;
      beforeDate?: string;
      excludeFixtureId?: string;
      leagueRule?: LeagueRuleProfile | LeagueRuleContext | null;
    }
  ): { prediction: PoissonPrediction; homeStats: TeamStatsSummary; awayStats: TeamStatsSummary } {
    const beforeDateStr = options?.beforeDate ? normalizeDateStr(options.beforeDate) : '';
    const beforeMs = beforeDateStr ? this.getDateMs(beforeDateStr) : 0;
    const excludeCleanId = options?.excludeFixtureId
      ? String(options.excludeFixtureId).replace(/^(?:fs_|fs_hist_|hist_)/, '')
      : '';

    const isMatchStrictlyPrior = (m: HistoricalMatch): boolean => {
      if (excludeCleanId && m.id) {
        const cleanM = String(m.id).replace(/^(?:fs_|fs_hist_|hist_)/, '');
        if (cleanM === excludeCleanId) return false;
      }
      if (beforeDateStr && m.matchDate) {
        const mDate = normalizeDateStr(m.matchDate);
        if (mDate && mDate >= beforeDateStr) return false;
      }
      return true;
    };

    const rawHistoricalUniverse =
      allHistoricalMatches && allHistoricalMatches.length > 0
        ? allHistoricalMatches
        : leagueHistoricalMatches;

    let universeWasFiltered = false;
    let historicalUniverse = rawHistoricalUniverse;
    if ((beforeDateStr || excludeCleanId) && rawHistoricalUniverse.some((m) => !isMatchStrictlyPrior(m))) {
      historicalUniverse = rawHistoricalUniverse.filter(isMatchStrictlyPrior);
      universeWasFiltered = true;
    }

    let causalLeagueMatches = leagueHistoricalMatches;
    if ((beforeDateStr || excludeCleanId) && leagueHistoricalMatches.some((m) => !isMatchStrictlyPrior(m))) {
      causalLeagueMatches = leagueHistoricalMatches.filter(isMatchStrictlyPrior);
    }

    let causalH2H = realScrapedH2H;
    if (beforeDateStr && realScrapedH2H) {
      const hasFutureHome = realScrapedH2H.homeRecentMatches?.some((rm) => {
        const d = rm.date ? normalizeDateStr(rm.date) : '';
        return Boolean(d && d >= beforeDateStr);
      });
      const hasFutureAway = realScrapedH2H.awayRecentMatches?.some((rm) => {
        const d = rm.date ? normalizeDateStr(rm.date) : '';
        return Boolean(d && d >= beforeDateStr);
      });
      const hasFutureH2H = realScrapedH2H.recentH2H?.some((rm) => {
        const d = rm.date ? normalizeDateStr(rm.date) : '';
        return Boolean(d && d >= beforeDateStr);
      });
      if (hasFutureHome || hasFutureAway || hasFutureH2H) {
        causalH2H = {
          ...realScrapedH2H,
          homeRecentMatches: realScrapedH2H.homeRecentMatches?.filter((rm) => {
            const d = rm.date ? normalizeDateStr(rm.date) : '';
            return !d || d < beforeDateStr;
          }),
          awayRecentMatches: realScrapedH2H.awayRecentMatches?.filter((rm) => {
            const d = rm.date ? normalizeDateStr(rm.date) : '';
            return !d || d < beforeDateStr;
          }),
          recentH2H: realScrapedH2H.recentH2H?.filter((rm) => {
            const d = rm.date ? normalizeDateStr(rm.date) : '';
            return !d || d < beforeDateStr;
          }),
        };
      }
    }

    const vL = Math.max(
      0.75,
      Math.min(1.35, Number.isFinite(volatilityConfig?.volatilityCoefficient) ? volatilityConfig!.volatilityCoefficient! : 1.0)
    );
    const alpha = Math.max(
      0.5,
      Math.min(1.5, Number.isFinite(volatilityConfig?.temperatureAlpha ?? settings?.volatilityTemperatureAlpha)
        ? (volatilityConfig?.temperatureAlpha ?? settings?.volatilityTemperatureAlpha ?? 1.0)
        : 1.0)
    );

    const leagueEloPrior = this.getLeagueEloPrior(
      volatilityConfig?.leagueId,
      volatilityConfig?.leagueName,
      tacticalInput?.stage
    );

    const matchCompCtx: CompetitionContext = {
      div: volatilityConfig?.leagueId || standings?.leagueCode,
      leagueName: volatilityConfig?.leagueName || standings?.leagueName,
      stage: tacticalInput?.stage,
    };
    const homeEloJoinKey = getTeamJoinKey(homeTeam, matchCompCtx);
    const awayEloJoinKey = getTeamJoinKey(awayTeam, matchCompCtx);

    // 1. Augmented Elo Ratings (recompute if causal filter stripped future matches, or augment with causalH2H if override lacks either team)
    let eloRatingsMap =
      !universeWasFiltered && eloRatingsMapOverride
        ? eloRatingsMapOverride
        : this.computeAugmentedEloRatings(historicalUniverse, () => vL);
    let homeElo = this.getTeamElo(homeTeam, eloRatingsMap, leagueEloPrior, matchCompCtx);
    let awayElo = this.getTeamElo(awayTeam, eloRatingsMap, leagueEloPrior, matchCompCtx);
    if (
      causalH2H &&
      (universeWasFiltered || !eloRatingsMapOverride || !eloRatingsMap.has(homeEloJoinKey) || !eloRatingsMap.has(awayEloJoinKey)) &&
      ((causalH2H.homeRecentMatches && causalH2H.homeRecentMatches.length > 0) ||
        (causalH2H.awayRecentMatches && causalH2H.awayRecentMatches.length > 0))
    ) {
      const augmented = this.augmentHistoricalMatchesWithH2H(historicalUniverse, [
        { ...causalH2H, homeClub: causalH2H.homeClub || homeTeam, awayClub: causalH2H.awayClub || awayTeam },
      ]);
      eloRatingsMap = this.computeAugmentedEloRatings(augmented, () => vL);
      homeElo = this.getTeamElo(homeTeam, eloRatingsMap, leagueEloPrior, matchCompCtx);
      awayElo = this.getTeamElo(awayTeam, eloRatingsMap, leagueEloPrior, matchCompCtx);
    }

    const rawRuleInput = options?.leagueRule ?? volatilityConfig?.leagueRule;
    const activeLeagueRule: LeagueRuleContext = rawRuleInput
      ? 'league_id' in rawRuleInput
        ? toLeagueRuleContext(rawRuleInput)
        : rawRuleInput
      : resolveTierRuleFallback(
          volatilityConfig?.leagueId || standings?.leagueCode,
          volatilityConfig?.leagueName || standings?.leagueName,
          tacticalInput?.stage
        );

    const leagueTier = classifyLeagueTier(
      volatilityConfig?.leagueId,
      volatilityConfig?.leagueName,
      tacticalInput?.stage
    );
    const baseHaScale = getCompetitionHomeAdvantageScale(
      volatilityConfig?.leagueId,
      volatilityConfig?.leagueName,
      tacticalInput?.stage
    );
    const haScale = Math.max(0.4, Math.min(baseHaScale, activeLeagueRule.homeAdvScale));
    const eloDiffRaw = homeElo - awayElo;
    // Dynamic Home Advantage calibrated strictly once and aligned with computeAugmentedEloRatings (40 * haScale)
    const homeAdvantageElo = Math.max(
      12,
      Math.min(48, Math.round((40 + Math.max(-8, Math.min(8, eloDiffRaw * 0.04))) * haScale))
    );
    const eloExpectancy = this.getEloWinExpectancy(homeElo, awayElo, homeAdvantageElo);

    const rollingWindow = settings?.rollingMatchWindow || 15;
    const formDecay = settings?.formDecayRate || 0.90;
    const csfUniverse = historicalUniverse.length > 0 ? historicalUniverse : causalLeagueMatches;

    // Resolve current matchup opponents' hybrid strength (Elo + Standings)
    const homeTeamHybrid = this.resolveOpponentHybridStrength(homeTeam, {
      eloRatings: eloRatingsMap,
      primaryStandings: standings,
      standingsIndex: standingsStrengthIndex,
      volatilityCoefficient: vL,
      defaultElo: leagueEloPrior,
    });
    const awayTeamHybrid = this.resolveOpponentHybridStrength(awayTeam, {
      eloRatings: eloRatingsMap,
      primaryStandings: standings,
      standingsIndex: standingsStrengthIndex,
      volatilityCoefficient: vL,
      defaultElo: leagueEloPrior,
    });

    const homeSeasonRecent = this.resolveSeasonRecentMatches(
      homeTeam,
      csfUniverse,
      rollingWindow,
      causalH2H?.homeRecentMatches
    );
    const awaySeasonRecent = this.resolveSeasonRecentMatches(
      awayTeam,
      csfUniverse,
      rollingWindow,
      causalH2H?.awayRecentMatches
    );

    const homeCSF = this.computeTeamStrengthProfile(
      homeTeam,
      csfUniverse,
      standings,
      true,
      rollingWindow,
      formDecay,
      causalH2H?.homeRecentMatches,
      eloRatingsMap,
      homeSeasonRecent,
      vL,
      {
        currentOpponentStrength: awayTeamHybrid.hybridStrength,
        standingsIndex: standingsStrengthIndex,
        leagueBaselineElo: leagueEloPrior,
      }
    );

    const awayCSF = this.computeTeamStrengthProfile(
      awayTeam,
      csfUniverse,
      standings,
      false,
      rollingWindow,
      formDecay,
      causalH2H?.awayRecentMatches,
      eloRatingsMap,
      awaySeasonRecent,
      vL,
      {
        currentOpponentStrength: homeTeamHybrid.hybridStrength,
        standingsIndex: standingsStrengthIndex,
        leagueBaselineElo: leagueEloPrior,
      }
    );

    const csfExpectancy = this.getTeamStrengthExpectancy(
      homeCSF,
      awayCSF,
      settings?.homeAdvantageFactor || 1.12,
      haScale
    );

    // 2. Hybrid Opponent-Adjusted xG over 8-20 recent matches
    const homeXGProfile = this.computeOpponentAdjustedXG(
      homeTeam,
      historicalUniverse,
      eloRatingsMap,
      rollingWindow,
      0.92,
      causalH2H?.homeRecentMatches,
      homeSeasonRecent,
      {
        currentOpponentStrength: awayTeamHybrid.hybridStrength,
        primaryStandings: standings,
        standingsIndex: standingsStrengthIndex,
        volatilityCoefficient: vL,
        leagueBaselineElo: leagueEloPrior,
      }
    );

    const awayXGProfile = this.computeOpponentAdjustedXG(
      awayTeam,
      historicalUniverse,
      eloRatingsMap,
      rollingWindow,
      0.92,
      causalH2H?.awayRecentMatches,
      awaySeasonRecent,
      {
        currentOpponentStrength: homeTeamHybrid.hybridStrength,
        primaryStandings: standings,
        standingsIndex: standingsStrengthIndex,
        volatilityCoefficient: vL,
        leagueBaselineElo: leagueEloPrior,
      }
    );

    // Relative schedule transition multipliers strictly capped at [0.85, 1.15] (±15%)
    const appliedScheduleMultHome = Number(
      Math.max(
        0.85,
        Math.min(
          1.15,
          (1 + 0.65 * (homeXGProfile.scheduleAdjustmentFactor - 1)) *
            (1 - 0.35 * (awayXGProfile.scheduleAdjustmentFactor - 1))
        )
      ).toFixed(3)
    );
    const appliedScheduleMultAway = Number(
      Math.max(
        0.85,
        Math.min(
          1.15,
          (1 + 0.65 * (awayXGProfile.scheduleAdjustmentFactor - 1)) *
            (1 - 0.35 * (homeXGProfile.scheduleAdjustmentFactor - 1))
        )
      ).toFixed(3)
    );

    const teamStrength: TeamStrengthBreakdown = {
      homeStrengthRating: homeCSF.strengthRating,
      awayStrengthRating: awayCSF.strengthRating,
      formDominanceHome: homeCSF.formDominance,
      formDominanceAway: awayCSF.formDominance,
      tableMomentumHome: homeCSF.tableMomentum,
      tableMomentumAway: awayCSF.tableMomentum,
      shotEfficiencyHome: homeCSF.shotEfficiency,
      shotEfficiencyAway: awayCSF.shotEfficiency,
      venueModifierHome: homeCSF.venueModifier,
      venueModifierAway: awayCSF.venueModifier,
      strengthDifference: csfExpectancy.strengthDifference,
      homeWinExpectancy: csfExpectancy.homeWinExpectancy,
      drawExpectancy: csfExpectancy.drawExpectancy,
      awayWinExpectancy: csfExpectancy.awayWinExpectancy,
      avgRecentOpponentStrengthHome: homeCSF.avgRecentOpponentStrength,
      avgRecentOpponentStrengthAway: awayCSF.avgRecentOpponentStrength,
      relativeScheduleDifficultyHome: homeCSF.relativeScheduleDifficulty,
      relativeScheduleDifficultyAway: awayCSF.relativeScheduleDifficulty,
      scheduleAdjustmentFactorHome: appliedScheduleMultHome,
      scheduleAdjustmentFactorAway: appliedScheduleMultAway,
    };

    const homeEloTrend = computeTeamEloTrend(homeElo, homeCSF.recentMatches, {
      limit: 5,
      volatilityCoefficient: vL,
    });
    const awayEloTrend = computeTeamEloTrend(awayElo, awayCSF.recentMatches, {
      limit: 5,
      volatilityCoefficient: vL,
    });

    const eloBreakdown: EloRatingBreakdown = {
      homeElo,
      awayElo,
      eloDifference: eloExpectancy.eloDifference,
      homeAdvantageElo,
      homeWinProbElo: eloExpectancy.homeWinProb,
      drawProbElo: eloExpectancy.drawProb,
      awayWinProbElo: eloExpectancy.awayWinProb,
      homeEloTrend,
      awayEloTrend,
    };

    const xgBreakdown: XGBreakdown = {
      homeRawXG: homeXGProfile.rawXG,
      homeAdjustedXG: homeXGProfile.adjustedXG,
      awayRawXG: awayXGProfile.rawXG,
      awayAdjustedXG: awayXGProfile.adjustedXG,
      opponentAdjustmentFactorHome: homeXGProfile.opponentAdjustmentFactor,
      opponentAdjustmentFactorAway: awayXGProfile.opponentAdjustmentFactor,
      homeRollingMatchesEvaluated: homeXGProfile.rollingMatchesCount,
      awayRollingMatchesEvaluated: awayXGProfile.rollingMatchesCount,
      avgRecentOpponentStrengthHome: homeXGProfile.avgRecentOpponentStrength,
      avgRecentOpponentStrengthAway: awayXGProfile.avgRecentOpponentStrength,
      currentOpponentStrengthHome: awayTeamHybrid.hybridStrength,
      currentOpponentStrengthAway: homeTeamHybrid.hybridStrength,
      relativeScheduleDifficultyHome: homeXGProfile.relativeScheduleDifficulty,
      relativeScheduleDifficultyAway: awayXGProfile.relativeScheduleDifficulty,
      scheduleAdjustmentFactorHome: appliedScheduleMultHome,
      scheduleAdjustmentFactorAway: appliedScheduleMultAway,
      shotThreatXGHome: homeXGProfile.shotThreatXG,
      shotThreatXGAway: awayXGProfile.shotThreatXG,
      shotTelemetryCoverageHome: homeXGProfile.shotTelemetryCoverage,
      shotTelemetryCoverageAway: awayXGProfile.shotTelemetryCoverage,
    };

    // 3. Team News & Tactical Context + Group-Scoped League Standings Context
    const baseTacticalContext = this.computeTacticalAdjustments(homeTeam, awayTeam, tacticalInput);
    const { homeMatch: homeStandingsMatch, awayMatch: awayStandingsMatch } = this.findMatchedStandingsPair(
      homeTeam,
      awayTeam,
      standings
    );
    const homeSnap = homeStandingsMatch
      ? this.buildTeamStandingsSnapshot(homeStandingsMatch.entry, homeStandingsMatch.group, vL)
      : undefined;
    const awaySnap = awayStandingsMatch
      ? this.buildTeamStandingsSnapshot(awayStandingsMatch.entry, awayStandingsMatch.group, vL)
      : undefined;

    const computeHtDominanceMultiplier = (teamName: string): number => {
      const sorted = this.getTeamSortedHistoricalMatches(teamName, historicalUniverse, matchCompCtx);
      let htDiffSum = 0;
      let htCount = 0;
      for (const m of sorted) {
        if (htCount >= 10) break;
        if (typeof m.hthg !== 'number' || typeof m.htag !== 'number') continue;
        const side = resolveTeamSide(teamName, m.homeTeam, m.awayTeam);
        if (!side) continue;
        const htFor = side === 'HOME' ? m.hthg : m.htag;
        const htAgainst = side === 'HOME' ? m.htag : m.hthg;
        htDiffSum += Math.max(-2, Math.min(2, htFor - htAgainst));
        htCount++;
      }
      if (htCount < 4) return 1.0;
      const avgHtDiff = htDiffSum / htCount;
      return Math.max(0.97, Math.min(1.03, 1.0 + avgHtDiff * 0.025));
    };

    const htMultHome = computeHtDominanceMultiplier(homeTeam);
    const htMultAway = computeHtDominanceMultiplier(awayTeam);
    const motivation = this.computeZoneStakesMotivation(homeTeam, awayTeam, homeSnap, awaySnap);
    const tacticalNotes = [...baseTacticalContext.tacticalNotes, ...motivation.notes];

    let steamSignal: TacticalContextBreakdown['steamSignal'] | undefined;
    if (marketOdds) {
      const sh = marketOdds.steamDeltaHome ?? 0;
      const so = marketOdds.steamDeltaOver25 ?? 0;
      const absSh = Math.abs(sh);
      const absSo = Math.abs(so);
      if (absSh >= 0.02 || absSo >= 0.02) {
        if (absSh >= absSo) {
          const dir = sh > 0 ? ('HOME' as const) : ('AWAY' as const);
          const favoredTeam = sh > 0 ? homeTeam : awayTeam;
          const modelFavorsSame = (sh > 0 && homeElo >= awayElo) || (sh < 0 && awayElo >= homeElo);
          steamSignal = {
            direction: dir,
            magnitude: absSh,
            description: `${favoredTeam} backed by sharp line steam (+${(absSh * 100).toFixed(1)}%)`,
            isConfirmedEdge: modelFavorsSame,
          };
          tacticalNotes.push(`Market steam toward ${favoredTeam} (${(absSh * 100).toFixed(1)}% implied move)`);
        } else {
          const dir = so > 0 ? ('OVER' as const) : ('UNDER' as const);
          steamSignal = {
            direction: dir,
            magnitude: absSo,
            description: `Market steaming toward ${dir === 'OVER' ? 'Over 2.5' : 'Under 2.5'} (+${(absSo * 100).toFixed(1)}%)`,
            isConfirmedEdge: true,
          };
          tacticalNotes.push(`Totals steam toward ${dir === 'OVER' ? 'Over 2.5' : 'Under 2.5'} (${(absSo * 100).toFixed(1)}% move)`);
        }
      }
    }

    const tacticalContext: TacticalContextBreakdown = {
      ...baseTacticalContext,
      fatigueAdjustmentHome: Math.max(
        0.86,
        Math.min(1.12, Number((baseTacticalContext.fatigueAdjustmentHome * motivation.homeMult * htMultHome).toFixed(3)))
      ),
      fatigueAdjustmentAway: Math.max(
        0.86,
        Math.min(1.12, Number((baseTacticalContext.fatigueAdjustmentAway * motivation.awayMult * htMultAway).toFixed(3)))
      ),
      steamSignal,
      tacticalNotes,
    };

    // 4. Head to Head record directly from scraper feed or historical records (recency-weighted)
    const hasRealScrapedH2H = Boolean(
      causalH2H &&
      (causalH2H.matchesCount > 0 ||
        (causalH2H.homeRecentMatches && causalH2H.homeRecentMatches.length > 0) ||
        (causalH2H.awayRecentMatches && causalH2H.awayRecentMatches.length > 0) ||
        (causalH2H.recentH2H && causalH2H.recentH2H.length > 0))
    );
    let h2h = hasRealScrapedH2H
      ? causalH2H!
      : this.computeHeadToHead(homeTeam, awayTeam, historicalUniverse.length > 0 ? historicalUniverse : causalLeagueMatches);

    // Compute recency-weighted H2H multipliers capped strictly at [0.94, 1.06] (±6% max)
    let h2hMultiplierHome = Math.max(0.94, Math.min(1.06, h2h.h2hMultiplierHome ?? 1.0));
    let h2hMultiplierAway = Math.max(0.94, Math.min(1.06, h2h.h2hMultiplierAway ?? 1.0));
    if (h2h.recentH2H && h2h.recentH2H.length > 0) {
      const refNowMs = beforeMs > 0 ? beforeMs : Date.now();
      let wDiff = 0;
      let wGoals = 0;
      let wTot = 0;
      for (const r of h2h.recentH2H) {
        const parts = (r.score || '').split('-');
        if (parts.length !== 2) continue;
        const g1 = parseInt(parts[0], 10);
        const g2 = parseInt(parts[1], 10);
        if (isNaN(g1) || isNaN(g2)) continue;
        const align = resolveFixtureAlignment(homeTeam, awayTeam, r.homeTeam, r.awayTeam);
        const isHMatch = align.matched ? align.isHomeFixture : teamMatchScore(homeTeam, r.homeTeam) >= teamMatchScore(homeTeam, r.awayTeam);
        const hg = isHMatch ? g1 : g2;
        const ag = isHMatch ? g2 : g1;
        const dMs = this.getDateMs(r.date);
        const ageYears = dMs > 0 ? Math.max(0, (refNowMs - dMs) / (365 * 86400000)) : 1.0;
        const wt = Math.exp(-ageYears * 0.45);
        wDiff += (hg > ag ? 1 : hg < ag ? -1 : 0) * wt;
        wGoals += (hg - ag) * wt;
        wTot += wt;
      }
      if (wTot > 0) {
        // Capped to ±6% max swing to prevent historical anomalies from overpowering current team quality
        const swing = (wDiff / wTot) * 0.04 + (wGoals / wTot) * 0.02;
        h2hMultiplierHome = Number(Math.max(0.94, Math.min(1.06, 1.0 + swing)).toFixed(3));
        h2hMultiplierAway = Number(Math.max(0.94, Math.min(1.06, 1.0 - swing)).toFixed(3));
        if (h2hMultiplierHome !== h2h.h2hMultiplierHome || h2hMultiplierAway !== h2h.h2hMultiplierAway) {
          h2h = { ...h2h, h2hMultiplierHome, h2hMultiplierAway };
        }
      }
    }

    const measurements: PredictionEngineMeasurements = {
      h2h,
    };

    // Tier-isolated clean league baseline scoring averages with Empirical Bayes shrinkage
    const tierPrior = this.getCleanTierBaselineAverages(historicalUniverse, leagueTier);
    let leagueMatchesOnly = causalLeagueMatches;
    if (
      volatilityConfig?.leagueId &&
      causalLeagueMatches.length > 250 &&
      historicalUniverse.length > 0 &&
      causalLeagueMatches === historicalUniverse
    ) {
      leagueMatchesOnly = causalLeagueMatches.filter(
        (m) =>
          matchesLeague(m.div, (m as any).leagueName, volatilityConfig.leagueId) ||
          (volatilityConfig.leagueName && matchesLeague(m.div, (m as any).leagueName, volatilityConfig.leagueName))
      );
    }
    const cleanLeagueSample = leagueTier === 'NOVELTY_SMALL_SIDED'
      ? leagueMatchesOnly
      : leagueMatchesOnly.filter((m) => (m.fthg || 0) + (m.ftag || 0) < 9);

    const LEAGUE_PRIOR_WEIGHT = 12 * vL;
    let sumLeagueH = 0;
    let sumLeagueA = 0;
    for (const m of cleanLeagueSample) {
      sumLeagueH += m.fthg || 0;
      sumLeagueA += m.ftag || 0;
    }
    const mLeague = cleanLeagueSample.length;
    let leagueHomeAvg = (sumLeagueH + LEAGUE_PRIOR_WEIGHT * tierPrior.homeAvg) / (mLeague + LEAGUE_PRIOR_WEIGHT);
    let leagueAwayAvg = (sumLeagueA + LEAGUE_PRIOR_WEIGHT * tierPrior.awayAvg) / (mLeague + LEAGUE_PRIOR_WEIGHT);

    if (leagueTier !== 'NOVELTY_SMALL_SIDED') {
      leagueHomeAvg = Math.max(1.05, Math.min(2.25, leagueHomeAvg));
      leagueAwayAvg = Math.max(0.85, Math.min(1.95, leagueAwayAvg));
    } else {
      leagueHomeAvg = Math.max(1.40, Math.min(4.00, leagueHomeAvg));
      leagueAwayAvg = Math.max(1.20, Math.min(3.80, leagueAwayAvg));
    }

    // Dampen home/away scoring asymmetry by competition format (e.g. cups, qualifiers, friendlies)
    const rawLeagueTeamAvg = (leagueHomeAvg + leagueAwayAvg) * 0.5;
    const rawHalfSpread = (leagueHomeAvg - leagueAwayAvg) * 0.5 * haScale;
    leagueHomeAvg = rawLeagueTeamAvg + rawHalfSpread;
    leagueAwayAvg = rawLeagueTeamAvg - rawHalfSpread;

    // Standings season scoring-environment anchor (keeps total league goal scale current)
    const homeGroupAvg = homeStandingsMatch ? this.computeGroupAvgGoalsPerGame(homeStandingsMatch.group.table) : 0;
    const awayGroupAvg = awayStandingsMatch ? this.computeGroupAvgGoalsPerGame(awayStandingsMatch.group.table) : 0;
    const activeGroupAvg =
      homeGroupAvg > 0 && awayGroupAvg > 0
        ? (homeGroupAvg + awayGroupAvg) * 0.5
        : homeGroupAvg || awayGroupAvg;
    if (activeGroupAvg > 0 && homeSnap && awaySnap) {
      const avgPlayed = Math.min(homeSnap.played, awaySnap.played);
      const tableEnvWeight = Math.min(0.45, (avgPlayed / (avgPlayed + 12)) * 0.50);
      const homeShare = leagueHomeAvg / Math.max(0.1, leagueHomeAvg + leagueAwayAvg);
      const targetTotal = 2 * activeGroupAvg;
      const blendedTotal = (1 - tableEnvWeight) * (leagueHomeAvg + leagueAwayAvg) + tableEnvWeight * targetTotal;
      leagueHomeAvg = blendedTotal * homeShare;
      leagueAwayAvg = blendedTotal * (1 - homeShare);
    }

    const leagueTeamAvg = (leagueHomeAvg + leagueAwayAvg) * 0.5;

    // 5. Venue-Split Dixon-Coles Expected Goals (λ and μ) with Empirical Bayes Shrinkage
    // Separates Home-at-Home & Away-at-Away scoring rates shrunk smoothly toward unified team form & league prior
    const effectiveGoalPriorWeight = 8 * vL;
    const venuePriorWeight = 4.5 * vL;
    const hShrink = homeXGProfile.rollingMatchesCount / (homeXGProfile.rollingMatchesCount + effectiveGoalPriorWeight);
    const aShrink = awayXGProfile.rollingMatchesCount / (awayXGProfile.rollingMatchesCount + effectiveGoalPriorWeight);

    const hVenueWeight = homeXGProfile.homeMatchesCount / (homeXGProfile.homeMatchesCount + venuePriorWeight);
    const aVenueWeight = awayXGProfile.awayMatchesCount / (awayXGProfile.awayMatchesCount + venuePriorWeight);

    const homeAttGeneral = homeXGProfile.rollingMatchesCount > 0 ? homeXGProfile.adjustedXG / leagueTeamAvg : 1.0;
    const homeAttVenue = homeXGProfile.homeMatchesCount > 0 ? homeXGProfile.homeAdjustedXG / leagueHomeAvg : homeAttGeneral;
    const homeDefGeneral = homeXGProfile.rollingMatchesCount > 0 ? homeXGProfile.adjustedXGA / leagueTeamAvg : 1.0;
    const homeDefVenue = homeXGProfile.homeMatchesCount > 0 ? homeXGProfile.homeAdjustedXGA / leagueAwayAvg : homeDefGeneral;

    const awayAttGeneral = awayXGProfile.rollingMatchesCount > 0 ? awayXGProfile.adjustedXG / leagueTeamAvg : 1.0;
    const awayAttVenue = awayXGProfile.awayMatchesCount > 0 ? awayXGProfile.awayAdjustedXG / leagueAwayAvg : awayAttGeneral;
    const awayDefGeneral = awayXGProfile.rollingMatchesCount > 0 ? awayXGProfile.adjustedXGA / leagueTeamAvg : 1.0;
    const awayDefVenue = awayXGProfile.awayMatchesCount > 0 ? awayXGProfile.awayAdjustedXGA / leagueHomeAvg : awayDefGeneral;

    let homeAttackPower = 1.0 + (((1 - hVenueWeight) * homeAttGeneral + hVenueWeight * homeAttVenue) - 1.0) * hShrink;
    let homeDefensePower = 1.0 + (((1 - hVenueWeight) * homeDefGeneral + hVenueWeight * homeDefVenue) - 1.0) * hShrink;
    let awayAttackPower = 1.0 + (((1 - aVenueWeight) * awayAttGeneral + aVenueWeight * awayAttVenue) - 1.0) * aShrink;
    let awayDefensePower = 1.0 + (((1 - aVenueWeight) * awayDefGeneral + aVenueWeight * awayDefVenue) - 1.0) * aShrink;

    // Elo rate factor (calibrated for single-pass tier-anchored Elo)
    const eloPureDiff = homeElo - awayElo;
    const eloMultiplierHome = Math.max(0.68, Math.min(1.48, Math.pow(10, eloPureDiff / 1150)));
    const eloMultiplierAway = Math.max(0.68, Math.min(1.48, Math.pow(10, -eloPureDiff / 1150)));

    // User setting offset only (venue ratios are already empirically split in leagueHomeAvg/AwayAvg & venue attack/def)
    const userHomeDelta = ((settings?.homeAdvantageFactor ?? 1.12) - 1.12) * 0.45;
    const effectiveHomeAdvantage = Number(Math.max(0.94, Math.min(1.06, 1.0 + userHomeDelta)).toFixed(3));
    const effectiveAwayBaseline = Number(Math.max(0.94, Math.min(1.06, 1.0 - userHomeDelta * 0.5)).toFixed(3));

    const POWER_EXPONENT = 0.88;
    const preStandingsHomeLambda =
      leagueHomeAvg *
      Math.pow(Math.max(0.25, homeAttackPower * awayDefensePower), POWER_EXPONENT) *
      effectiveHomeAdvantage *
      eloMultiplierHome *
      appliedScheduleMultHome *
      baseTacticalContext.fatigueAdjustmentHome *
      (baseTacticalContext.attackDeflatorHome ?? 1.0) *
      (baseTacticalContext.defenseDeflatorAway ?? 1.0) *
      h2hMultiplierHome;

    const preStandingsAwayMu =
      leagueAwayAvg *
      Math.pow(Math.max(0.25, awayAttackPower * homeDefensePower), POWER_EXPONENT) *
      effectiveAwayBaseline *
      eloMultiplierAway *
      appliedScheduleMultAway *
      baseTacticalContext.fatigueAdjustmentAway *
      (baseTacticalContext.attackDeflatorAway ?? 1.0) *
      (baseTacticalContext.defenseDeflatorHome ?? 1.0) *
      h2hMultiplierAway;

    // Standings Attack & Defense Anchoring (season GF/MP and GA/MP relative to table/group average)
    let attackAnchorHome = 1.0;
    let defenseAnchorHome = 1.0;
    let attackAnchorAway = 1.0;
    let defenseAnchorAway = 1.0;

    if (homeSnap && homeGroupAvg > 0) {
      attackAnchorHome = Number(Math.max(0.55, Math.min(1.85, homeSnap.gfPerGame / homeGroupAvg)).toFixed(3));
      defenseAnchorHome = Number(Math.max(0.55, Math.min(1.85, homeSnap.gaPerGame / homeGroupAvg)).toFixed(3));
      const hTableBlend = 0.55 * homeSnap.reliabilityWeight;
      homeAttackPower = (1 - hTableBlend) * homeAttackPower + hTableBlend * attackAnchorHome;
      homeDefensePower = (1 - hTableBlend) * homeDefensePower + hTableBlend * defenseAnchorHome;
    }

    if (awaySnap && awayGroupAvg > 0) {
      attackAnchorAway = Number(Math.max(0.55, Math.min(1.85, awaySnap.gfPerGame / awayGroupAvg)).toFixed(3));
      defenseAnchorAway = Number(Math.max(0.55, Math.min(1.85, awaySnap.gaPerGame / awayGroupAvg)).toFixed(3));
      const aTableBlend = 0.55 * awaySnap.reliabilityWeight;
      awayAttackPower = (1 - aTableBlend) * awayAttackPower + aTableBlend * attackAnchorAway;
      awayDefensePower = (1 - aTableBlend) * awayDefensePower + aTableBlend * defenseAnchorAway;
    }

    const homeCombinedPower = Math.pow(Math.max(0.25, homeAttackPower * awayDefensePower), POWER_EXPONENT);
    const awayCombinedPower = Math.pow(Math.max(0.25, awayAttackPower * homeDefensePower), POWER_EXPONENT);

    let homeLambda =
      leagueHomeAvg *
      homeCombinedPower *
      effectiveHomeAdvantage *
      eloMultiplierHome *
      appliedScheduleMultHome *
      tacticalContext.fatigueAdjustmentHome *
      (tacticalContext.attackDeflatorHome ?? 1.0) *
      (tacticalContext.defenseDeflatorAway ?? 1.0) *
      h2hMultiplierHome;

    let awayMu =
      leagueAwayAvg *
      awayCombinedPower *
      effectiveAwayBaseline *
      eloMultiplierAway *
      appliedScheduleMultAway *
      tacticalContext.fatigueAdjustmentAway *
      (tacticalContext.attackDeflatorAway ?? 1.0) *
      (tacticalContext.defenseDeflatorHome ?? 1.0) *
      h2hMultiplierAway;

    const standingsContext: StandingsPredictionContext | undefined =
      standings && (homeSnap || awaySnap)
        ? {
            leagueCode: standings.leagueCode,
            leagueName: standings.leagueName,
            season: standings.season,
            groupName:
              homeSnap?.groupName && awaySnap?.groupName && homeSnap.groupName === awaySnap.groupName
                ? homeSnap.groupName
                : homeSnap?.groupName || awaySnap?.groupName,
            home: homeSnap,
            away: awaySnap,
            tableAvgGoalsPerGame: Number(
              ((homeGroupAvg || awayGroupAvg || (leagueHomeAvg + leagueAwayAvg) / 2)).toFixed(2)
            ),
            attackAnchorHome,
            defenseAnchorHome,
            attackAnchorAway,
            defenseAnchorAway,
            motivationMultiplierHome: motivation.homeMult,
            motivationMultiplierAway: motivation.awayMult,
            xgDeltaPercentHome:
              preStandingsHomeLambda > 0
                ? Number((((homeLambda - preStandingsHomeLambda) / preStandingsHomeLambda) * 100).toFixed(1))
                : undefined,
            xgDeltaPercentAway:
              preStandingsAwayMu > 0
                ? Number((((awayMu - preStandingsAwayMu) / preStandingsAwayMu) * 100).toFixed(1))
                : undefined,
            rankDiff: homeSnap && awaySnap ? Math.abs(homeSnap.rank - awaySnap.rank) : undefined,
            pointsDiff: homeSnap && awaySnap ? Math.abs(homeSnap.points - awaySnap.points) : undefined,
            ppgDiff:
              homeSnap && awaySnap
                ? Number(Math.abs((homeSnap.ppg ?? 0) - (awaySnap.ppg ?? 0)).toFixed(2))
                : undefined,
          }
        : undefined;

    // Apply Bayesian-learned League Rule goal scaling (tapered smoothly as empirical league matches grow
    // so cleanLeagueSample averaging isn't double-counted) plus a runaway-xG ceiling curb to eliminate 3.1-3.4 inflation.
    const empGoalSampleShare = mLeague / (mLeague + 35);
    const taperedRuleGoalScale =
      activeLeagueRule.goalScale * (1 - empGoalSampleShare * 0.45) + 1.0 * (empGoalSampleShare * 0.45);
    homeLambda *= taperedRuleGoalScale;
    awayMu *= taperedRuleGoalScale;

    if (leagueTier !== 'NOVELTY_SMALL_SIDED') {
      const projectedTotal = homeLambda + awayMu;
      const ceilingAnchor = Math.max(2.22, activeLeagueRule.avgGoalsPerMatch * 1.10);
      if (projectedTotal > ceilingAnchor) {
        const excess = projectedTotal - ceilingAnchor;
        const dampedTotal = ceilingAnchor + excess * 0.48;
        const dampRatio = dampedTotal / projectedTotal;
        homeLambda *= dampRatio;
        awayMu *= dampRatio;
      }
    }

    // Coherent Market Odds Calibration (Power/Shin de-vigging + joint 2D optimization over (lambda_mkt, mu_mkt)):
    // Eliminates favorite-longshot bias and fits 1X2 + multi-line Totals + BTTS + Clean Sheets simultaneously.
    const solvePoissonOverK = (targetOverProb: number, kThreshold: number): number | undefined => {
      if (!Number.isFinite(targetOverProb) || targetOverProb <= 0.01 || targetOverProb >= 0.99) {
        return undefined;
      }
      const targetUnder = 1 - targetOverProb;
      let lo = 0.35;
      let hi = 6.0;
      for (let iter = 0; iter < 14; iter++) {
        const mid = (lo + hi) * 0.5;
        let cdf = 0;
        let term = Math.exp(-mid);
        for (let i = 0; i <= kThreshold; i++) {
          cdf += term;
          term *= mid / (i + 1);
        }
        if (cdf > targetUnder) lo = mid;
        else hi = mid;
      }
      return (lo + hi) * 0.5;
    };

    const evalJointMarketLoss = (
      lam: number,
      mu: number,
      targets: {
        h?: number;
        d?: number;
        a?: number;
        o15?: number;
        o25?: number;
        o35?: number;
        btts?: number;
        homeCs?: number;
        awayCs?: number;
      }
    ): number => {
      const pHArr = new Array<number>(8);
      const pAArr = new Array<number>(8);
      let termH = Math.exp(-lam);
      let termA = Math.exp(-mu);
      for (let g = 0; g < 8; g++) {
        pHArr[g] = termH;
        pAArr[g] = termA;
        termH *= lam / (g + 1);
        termA *= mu / (g + 1);
      }
      let pH = 0, pD = 0, pA = 0, o15 = 0, o25 = 0, o35 = 0, btts = 0, hCs = 0, aCs = 0, sumP = 0;
      for (let hg = 0; hg < 8; hg++) {
        for (let ag = 0; ag < 8; ag++) {
          const p = pHArr[hg] * pAArr[ag];
          sumP += p;
          if (hg > ag) pH += p;
          else if (hg === ag) pD += p;
          else pA += p;
          const tot = hg + ag;
          if (tot > 1) o15 += p;
          if (tot > 2) o25 += p;
          if (tot > 3) o35 += p;
          if (hg > 0 && ag > 0) btts += p;
          if (ag === 0) hCs += p;
          if (hg === 0) aCs += p;
        }
      }
      const norm = sumP || 1;
      pH /= norm; pD /= norm; pA /= norm;
      o15 /= norm; o25 /= norm; o35 /= norm; btts /= norm; hCs /= norm; aCs /= norm;

      let loss = 0;
      if (targets.h !== undefined) loss += 2.2 * (pH - targets.h) ** 2;
      if (targets.d !== undefined) loss += 1.4 * (pD - targets.d) ** 2;
      if (targets.a !== undefined) loss += 2.2 * (pA - targets.a) ** 2;
      if (targets.o25 !== undefined) loss += 1.8 * (o25 - targets.o25) ** 2;
      if (targets.o15 !== undefined) loss += 0.9 * (o15 - targets.o15) ** 2;
      if (targets.o35 !== undefined) loss += 0.9 * (o35 - targets.o35) ** 2;
      if (targets.btts !== undefined) loss += 1.2 * (btts - targets.btts) ** 2;
      if (targets.homeCs !== undefined) loss += 0.7 * (hCs - targets.homeCs) ** 2;
      if (targets.awayCs !== undefined) loss += 0.7 * (aCs - targets.awayCs) ** 2;
      return loss;
    };

    let marketOddsWeight = 0;
    let mktHomeProb = 0;
    let mktDrawProb = 0;
    let mktAwayProb = 0;
    let mktOver15Prob: number | undefined;
    let mktOver25Prob: number | undefined;
    let mktOver35Prob: number | undefined;
    let mktBttsYesProb: number | undefined;

    if (marketOdds) {
      const byKey = marketOdds.marketOddsByKey;

      let rawH = marketOdds.homeImpliedProb;
      let rawD = marketOdds.drawImpliedProb;
      let rawA = marketOdds.awayImpliedProb;

      if ((rawH === undefined || rawD === undefined || rawA === undefined) && byKey) {
        if (byKey.HOME_WIN && byKey.DRAW && byKey.AWAY_WIN) {
          const [ph, pd, pa] = powerDevig3Way(byKey.HOME_WIN, byKey.DRAW, byKey.AWAY_WIN);
          rawH = ph;
          rawD = pd;
          rawA = pa;
        } else if (byKey.DOUBLE_CHANCE_1X && byKey.DOUBLE_CHANCE_12 && byKey.DOUBLE_CHANCE_X2) {
          const devigDc = powerDevigOdds([byKey.DOUBLE_CHANCE_1X, byKey.DOUBLE_CHANCE_12, byKey.DOUBLE_CHANCE_X2]);
          if (devigDc.every((v) => v > 0)) {
            const n1X = Math.min(0.98, devigDc[0] * 2);
            const nX2 = Math.min(0.98, devigDc[2] * 2);
            rawH = Math.max(0.02, 1 - nX2);
            rawA = Math.max(0.02, 1 - n1X);
            rawD = Math.max(0.05, 1 - rawH - rawA);
          }
        }
      }

      const [pO15] = powerDevig2Way(byKey?.OVER_15 ?? marketOdds.over15Odds, byKey?.UNDER_15 ?? marketOdds.under15Odds);
      const [pO25] = powerDevig2Way(byKey?.OVER_25 ?? marketOdds.over25Odds, byKey?.UNDER_25 ?? marketOdds.under25Odds);
      const [pO35] = powerDevig2Way(byKey?.OVER_35 ?? marketOdds.over35Odds, byKey?.UNDER_35 ?? marketOdds.under35Odds);
      const [pO45] = powerDevig2Way(byKey?.OVER_45 ?? marketOdds.over45Odds, byKey?.UNDER_45 ?? marketOdds.under45Odds);
      const [pBtts] = powerDevig2Way(byKey?.BTTS_YES ?? marketOdds.bttsYesOdds, byKey?.BTTS_NO ?? marketOdds.bttsNoOdds);

      mktOver15Prob = marketOdds.over15ImpliedProb ?? pO15;
      mktOver25Prob = marketOdds.over25ImpliedProb ?? pO25;
      mktOver35Prob = marketOdds.over35ImpliedProb ?? pO35;
      const mktOver45Prob = pO45;
      mktBttsYesProb = marketOdds.bttsYesImpliedProb ?? pBtts;

      if (
        rawH !== undefined &&
        rawD !== undefined &&
        rawA !== undefined &&
        rawH > 0 &&
        rawA > 0
      ) {
        const mSum = rawH + rawD + rawA;
        if (mSum > 0) {
          mktHomeProb = rawH / mSum;
          mktDrawProb = rawD / mSum;
          mktAwayProb = rawA / mSum;

          const melbetMarketsCount = byKey ? Object.keys(byKey).length : 0;
          const isRichMelbet =
            melbetMarketsCount >= 12 || (mktOver25Prob !== undefined && mktBttsYesProb !== undefined);
          const steamStrength = Math.max(
            Math.abs(marketOdds.steamDeltaHome ?? 0),
            Math.abs(marketOdds.steamDeltaOver25 ?? 0)
          );
          const steamBonus = steamStrength >= 0.025 ? Math.min(0.07, steamStrength * 1.4) : 0;
          marketOddsWeight = Math.min(0.62, (isRichMelbet ? 0.55 : 0.48) + steamBonus);

          const mktRatio = Math.max(
            0.22,
            Math.min(4.5, Math.pow(Math.max(0.02, mktHomeProb) / Math.max(0.02, mktAwayProb), 1 / 1.45))
          );

          let totalWeightSum = 0;
          let totalGoalWeightedSum = 0;
          const addLineEstimate = (prob: number | undefined, k: number, w: number) => {
            if (prob === undefined) return;
            const est = solvePoissonOverK(prob, k);
            if (est !== undefined && Number.isFinite(est)) {
              totalGoalWeightedSum += est * w;
              totalWeightSum += w;
            }
          };
          addLineEstimate(mktOver25Prob, 2, 1.5);
          addLineEstimate(mktOver15Prob, 1, 1.0);
          addLineEstimate(mktOver35Prob, 3, 1.0);
          addLineEstimate(mktOver45Prob, 4, 0.5);

          const totalGoalsBase =
            totalWeightSum > 0
              ? Math.max(1.25, Math.min(4.6, totalGoalWeightedSum / totalWeightSum))
              : homeLambda + awayMu;

          let mktLambda = (totalGoalsBase * mktRatio) / (1 + mktRatio);
          let mktMu = totalGoalsBase - mktLambda;

          // Power-devigged Clean Sheet anchors when available
          let pAwayCS: number | undefined;
          let pHomeCS: number | undefined;
          if (byKey) {
            if (byKey.AWAY_CLEAN_SHEET && byKey.AWAY_CLEAN_SHEET > 1.01) {
              const pCompl = byKey.HOME_OVER_05 && byKey.HOME_OVER_05 > 1.01
                ? powerDevig2Way(byKey.AWAY_CLEAN_SHEET, byKey.HOME_OVER_05)[0]
                : Math.min(0.85, Math.max(0.03, Math.pow(1 / byKey.AWAY_CLEAN_SHEET, 1.06)));
              pAwayCS = pCompl;
            }
            if (byKey.HOME_CLEAN_SHEET && byKey.HOME_CLEAN_SHEET > 1.01) {
              const pCompl = byKey.AWAY_OVER_05 && byKey.AWAY_OVER_05 > 1.01
                ? powerDevig2Way(byKey.HOME_CLEAN_SHEET, byKey.AWAY_OVER_05)[0]
                : Math.min(0.85, Math.max(0.03, Math.pow(1 / byKey.HOME_CLEAN_SHEET, 1.06)));
              pHomeCS = pCompl;
            }
          }

          const sh = marketOdds.steamDeltaHome ?? 0;
          const so = marketOdds.steamDeltaOver25 ?? 0;
          let targetH = mktHomeProb;
          let targetA = mktAwayProb;
          let targetO25 = mktOver25Prob;
          if (Math.abs(sh) >= 0.02) {
            targetH = Math.min(0.95, Math.max(0.03, mktHomeProb + sh * 0.40));
            targetA = Math.min(0.95, Math.max(0.03, mktAwayProb - sh * 0.40));
          }
          if (Math.abs(so) >= 0.02 && targetO25 !== undefined) {
            targetO25 = Math.min(0.95, Math.max(0.03, targetO25 + so * 0.40));
          }

          // Joint 2D coordinate refinement of (mktLambda, mktMu) across all available markets
          const jointTargets = {
            h: targetH,
            d: mktDrawProb,
            a: targetA,
            o15: mktOver15Prob,
            o25: targetO25,
            o35: mktOver35Prob,
            btts: mktBttsYesProb,
            homeCs: pHomeCS,
            awayCs: pAwayCS,
          };
          let bestLoss = evalJointMarketLoss(mktLambda, mktMu, jointTargets);
          let step = 0.14;
          for (let round = 0; round < 5; round++) {
            let improved = false;
            const deltas = [
              [step, 0],
              [-step, 0],
              [0, step],
              [0, -step],
              [step, -step],
              [-step, step],
            ];
            for (const [dl, dm] of deltas) {
              const candL = Math.max(0.25, Math.min(4.0, mktLambda + dl));
              const candM = Math.max(0.25, Math.min(4.0, mktMu + dm));
              const candLoss = evalJointMarketLoss(candL, candM, jointTargets);
              if (candLoss < bestLoss - 1e-6) {
                bestLoss = candLoss;
                mktLambda = candL;
                mktMu = candM;
                improved = true;
              }
            }
            if (!improved) step *= 0.55;
          }

          homeLambda = (1 - marketOddsWeight) * homeLambda + marketOddsWeight * mktLambda;
          awayMu = (1 - marketOddsWeight) * awayMu + marketOddsWeight * mktMu;
        }
      }
    }

    // Realistic bounds check
    homeLambda = Math.max(0.22, Math.min(4.2, homeLambda));
    awayMu = Math.max(0.22, Math.min(4.2, awayMu));

    // 6. Over-Dispersed 9x9 Bivariate Dixon-Coles Score Matrix (Gauss-Hermite LogNormal-Poisson Mixture + Low-Score Correlation)
    // Balanced LogNormal dispersion sigmaDisp=0.20*vL prevents draw/0-0 over-inflation while capturing team scoring variance
    const MAX_GOALS = 8;
    const baseRho =
      volatilityConfig?.dixonColesRho !== undefined && Number.isFinite(volatilityConfig.dixonColesRho)
        ? Math.max(-0.14, Math.min(0.02, volatilityConfig.dixonColesRho))
        : Number.isFinite(activeLeagueRule.dixonColesRho)
        ? Math.max(-0.14, Math.min(0.02, activeLeagueRule.dixonColesRho))
        : DEFAULT_DIXON_COLES_RHO;

    // Dynamically adapt Dixon-Coles rho based on match stakes and league tempo:
    // Derbies, relegation clashes, and tight low-scoring leagues get higher mutual score suppression.
    const isStakesTense = motivation.homeMult > 1.02 || motivation.awayMult > 1.02 || (motivation.notes && motivation.notes.length > 0);
    const stakesRhoShift = isStakesTense ? -0.02 : 0;
    const tempoRhoShift = Math.max(-0.025, Math.min(0.035, (leagueTeamAvg - 1.30) * 0.04));
    const RHO = Math.max(-0.16, Math.min(-0.03, baseRho + stakesRhoShift + tempoRhoShift));
    const sigmaDisp = Math.max(0.14, Math.min(0.28, 0.20 * vL));
    const GH_NODES = [-2.02018287, -0.95857246, 0.0, 0.95857246, 2.02018287];
    const GH_WEIGHTS = [0.01125741, 0.22207592, 0.53333333, 0.22207592, 0.01125741]; // w_k / sqrt(pi), sum = 1.0
    const GH_SQRT2_SIGMA = Math.SQRT2 * sigmaDisp;
    const meanShift = -0.5 * sigmaDisp * sigmaDisp;

    const homeMarginalPoisson = new Array<number>(MAX_GOALS + 1).fill(0);
    const awayMarginalPoisson = new Array<number>(MAX_GOALS + 1).fill(0);
    for (let k = 0; k < GH_NODES.length; k++) {
      const mult = Math.exp(GH_SQRT2_SIGMA * GH_NODES[k] + meanShift);
      const w = GH_WEIGHTS[k];
      const lamK = homeLambda * mult;
      const muK = awayMu * mult;
      for (let g = 0; g <= MAX_GOALS; g++) {
        homeMarginalPoisson[g] += w * this.poissonProb(g, lamK);
        awayMarginalPoisson[g] += w * this.poissonProb(g, muK);
      }
    }

    const matrix: number[][] = [];
    let sumTotalProb = 0;

    for (let h = 0; h <= MAX_GOALS; h++) {
      const row: number[] = new Array(MAX_GOALS + 1);
      matrix[h] = row;
      const pH = homeMarginalPoisson[h];
      for (let a = 0; a <= MAX_GOALS; a++) {
        const tau = this.dixonColesTau(h, a, homeLambda, awayMu, RHO);
        const pJoint = pH * awayMarginalPoisson[a] * tau;
        row[a] = pJoint;
        sumTotalProb += pJoint;
      }
    }

    let homeWinProbRaw = 0;
    let drawProbRaw = 0;
    let awayWinProbRaw = 0;
    let over15ProbRaw = 0;
    let over25ProbRaw = 0;
    let over35ProbRaw = 0;
    let bttsProbRaw = 0;

    for (let h = 0; h <= MAX_GOALS; h++) {
      for (let a = 0; a <= MAX_GOALS; a++) {
        const normalizedProb = matrix[h][a] / (sumTotalProb || 1.0);
        matrix[h][a] = normalizedProb;

        if (h > a) homeWinProbRaw += normalizedProb;
        else if (h === a) drawProbRaw += normalizedProb;
        else awayWinProbRaw += normalizedProb;

        const totalGoals = h + a;
        if (totalGoals > 1.5) over15ProbRaw += normalizedProb;
        if (totalGoals > 2.5) over25ProbRaw += normalizedProb;
        if (totalGoals > 3.5) over35ProbRaw += normalizedProb;
        if (h > 0 && a > 0) bttsProbRaw += normalizedProb;
      }
    }

    // Coherent blend: Dixon-Coles primary (80-86%) + Elo + CSF (already embedded in λ/μ via Elo & Standings)
    // Market odds are NOT double-counted here because λ/μ already incorporate calibrated market goal expectations.
    const avgStandingsRel =
      homeSnap && awaySnap ? (homeSnap.reliabilityWeight + awaySnap.reliabilityWeight) / 2 : 0;
    const csfWeight = avgStandingsRel >= 0.4 ? 0.12 : 0.06;
    const eloWeight = 0.08;
    const dcWeight = 1.0 - eloWeight - csfWeight;

    let finalHomeWin = (dcWeight * homeWinProbRaw) + (eloWeight * eloExpectancy.homeWinProb) + (csfWeight * csfExpectancy.homeWinExpectancy);
    let finalDraw = (dcWeight * drawProbRaw) + (eloWeight * eloExpectancy.drawProb) + (csfWeight * csfExpectancy.drawExpectancy);
    let finalAwayWin = (dcWeight * awayWinProbRaw) + (eloWeight * eloExpectancy.awayWinProb) + (csfWeight * csfExpectancy.awayWinExpectancy);

    const sum1X2 = finalHomeWin + finalDraw + finalAwayWin || 1.0;
    finalHomeWin /= sum1X2;
    finalDraw /= sum1X2;
    finalAwayWin /= sum1X2;

    // Point C: Post-Processing Probability Calibration (Temperature Scaling T = V_L ^ alpha)
    const calibrated1X2 = this.applyTemperatureScaling(finalHomeWin, finalDraw, finalAwayWin, vL, alpha);
    finalHomeWin = calibrated1X2.homeWinProb;
    finalDraw = calibrated1X2.drawProb;
    finalAwayWin = calibrated1X2.awayWinProb;

    // Point D: Competition-variance Monte Carlo Match Simulation (sigma = sigma_base * V_L)
    const sigmaBase = settings?.monteCarloSigmaBase ?? 0.22;
    const monteCarlo = this.simulateMatchMonteCarlo(homeLambda, awayMu, vL, {
      iterations: 350,
      sigmaBase,
      seedKey: `${homeTeam}_${awayTeam}_${volatilityConfig?.leagueId || ''}`,
    });

    const minEvBase = settings?.minEvBase ?? 0.03;
    const kellyBase = settings?.kellyBaseFraction ?? 0.25;
    const volatilityContext: VolatilityCalibrationContext = {
      leagueId: volatilityConfig?.leagueId || standings?.leagueCode || 'DEFAULT',
      leagueName: volatilityConfig?.leagueName || standings?.leagueName,
      volatilityCoefficient: Number(vL.toFixed(3)),
      temperatureAlpha: Number(alpha.toFixed(3)),
      temperature: calibrated1X2.temperature,
      effectiveEloKs: [Number((28 / vL).toFixed(2))],
      effectivePriorWeight: Number(effectiveGoalPriorWeight.toFixed(2)),
      monteCarloSigma: monteCarlo.sigmaEffective,
      minEvThreshold: Number((minEvBase * vL).toFixed(4)),
      kellyFraction: Number((kellyBase / vL).toFixed(4)),
      dixonColesRho: Number(RHO.toFixed(4)),
      isFallback: volatilityConfig?.isFallback ?? (vL === 1.0 && !volatilityConfig?.leagueId),
    };

    const dixonColesParams: DixonColesParams = {
      rho: RHO,
      homeLambda: Number(homeLambda.toFixed(2)),
      awayMu: Number(awayMu.toFixed(2)),
      tau00: Number(this.dixonColesTau(0, 0, homeLambda, awayMu, RHO).toFixed(3)),
      tau10: Number(this.dixonColesTau(1, 0, homeLambda, awayMu, RHO).toFixed(3)),
      tau01: Number(this.dixonColesTau(0, 1, homeLambda, awayMu, RHO).toFixed(3)),
      tau11: Number(this.dixonColesTau(1, 1, homeLambda, awayMu, RHO).toFixed(3)),
    };

    const homeStats = this.computeTeamStats(
      homeTeam,
      historicalUniverse,
      settings?.rollingMatchWindow || 15,
      settings?.formDecayRate || 0.85,
      homeCSF.recentMatches.length > 0 ? homeCSF.recentMatches : realScrapedH2H?.homeRecentMatches
    );
    homeStats.teamStrengthRating = homeCSF.strengthRating;
    homeStats.eloRating = homeElo;
    homeStats.opponentAdjustedXG = homeXGProfile.adjustedXG;
    homeStats.opponentAdjustedXGA = homeXGProfile.adjustedXGA;

    const awayStats = this.computeTeamStats(
      awayTeam,
      historicalUniverse,
      settings?.rollingMatchWindow || 15,
      settings?.formDecayRate || 0.85,
      awayCSF.recentMatches.length > 0 ? awayCSF.recentMatches : realScrapedH2H?.awayRecentMatches
    );
    awayStats.teamStrengthRating = awayCSF.strengthRating;
    awayStats.eloRating = awayElo;
    awayStats.opponentAdjustedXG = awayXGProfile.adjustedXG;
    awayStats.opponentAdjustedXGA = awayXGProfile.adjustedXGA;

    // Apply out-of-sample Platt/logit calibration before IPF harmonization so marginals & combos remain 100% coherent
    const resolvedCalProfile =
      options?.calibrationProfile === undefined
        ? getActiveCalibrationProfile()
        : options.calibrationProfile;
    let calibrationApplied = false;

    if (resolvedCalProfile) {
      const calOneX2 = applyCalibrationToOneX2(
        finalHomeWin,
        finalDraw,
        finalAwayWin,
        resolvedCalProfile
      );
      finalHomeWin = calOneX2.homeWinProb;
      finalDraw = calOneX2.drawProb;
      finalAwayWin = calOneX2.awayWinProb;
      calibrationApplied = true;
    }

    // Re-anchor 1X2 gently against sharp divergence from live devigged market odds (prevents uncalibrated minor-league Elo from inverting heavy favorites)
    if (marketOddsWeight > 0 && mktHomeProb > 0 && mktAwayProb > 0) {
      const maxDiv = Math.max(
        Math.abs(finalHomeWin - mktHomeProb),
        Math.abs(finalDraw - mktDrawProb),
        Math.abs(finalAwayWin - mktAwayProb)
      );
      if (maxDiv > 0.12) {
        const mktAnchorW = Math.min(0.48, (maxDiv - 0.10) * 1.15);
        finalHomeWin = (1 - mktAnchorW) * finalHomeWin + mktAnchorW * mktHomeProb;
        finalDraw = (1 - mktAnchorW) * finalDraw + mktAnchorW * mktDrawProb;
        finalAwayWin = (1 - mktAnchorW) * finalAwayWin + mktAnchorW * mktAwayProb;
        const renorm = finalHomeWin + finalDraw + finalAwayWin || 1;
        finalHomeWin /= renorm;
        finalDraw /= renorm;
        finalAwayWin /= renorm;
      }
    }

    // Calibrate Over/Under and BTTS probabilities smoothly toward vig-removed Melbet/market lines
    // while retaining statistical model independence for +EV edge discovery.
    const goalProbBlend = marketOddsWeight > 0 ? Math.min(0.38, marketOddsWeight * 0.58) : 0;
    let calibratedOver15 =
      goalProbBlend > 0 && mktOver15Prob !== undefined
        ? (1 - goalProbBlend) * over15ProbRaw + goalProbBlend * mktOver15Prob
        : over15ProbRaw;
    let calibratedOver25 =
      goalProbBlend > 0 && mktOver25Prob !== undefined
        ? (1 - goalProbBlend) * over25ProbRaw + goalProbBlend * mktOver25Prob
        : over25ProbRaw;
    let calibratedOver35 =
      goalProbBlend > 0 && mktOver35Prob !== undefined
        ? (1 - goalProbBlend) * over35ProbRaw + goalProbBlend * mktOver35Prob
        : over35ProbRaw;
    let calibratedBtts = Math.max(
      0.01,
      Math.min(
        0.99,
        goalProbBlend > 0 && mktBttsYesProb !== undefined
          ? (1 - goalProbBlend) * bttsProbRaw + goalProbBlend * mktBttsYesProb
          : bttsProbRaw
      )
    );

    if (resolvedCalProfile) {
      calibratedOver15 = applyPlattCalibration(calibratedOver15, 'OVER_15', resolvedCalProfile);
      calibratedOver25 = applyPlattCalibration(calibratedOver25, 'OVER_25', resolvedCalProfile);
      calibratedOver35 = applyPlattCalibration(calibratedOver35, 'OVER_35', resolvedCalProfile);
      calibratedBtts = applyPlattCalibration(calibratedBtts, 'BTTS_YES', resolvedCalProfile);
      calibrationApplied = true;
    }

    // Enforce monotonic threshold invariant: Over 1.5 >= Over 2.5 >= Over 3.5
    calibratedOver15 = Math.max(0.01, Math.min(0.99, calibratedOver15));
    calibratedOver25 = Math.max(0.01, Math.min(calibratedOver15, calibratedOver25));
    calibratedOver35 = Math.max(0.01, Math.min(calibratedOver25, calibratedOver35));

    // Iterative Proportional Fitting (IPF) Score Matrix Harmonization:
    // Rescales the 9x9 scoreline grid so its margins match exact calibrated 1X2, Goal Bands, and BTTS
    // ensuring 0.0% divergence for all Combos, Team Goals, Handicaps, Multi-Goals, and Correct Scores.
    const bandTargets = [
      Math.max(1e-4, 1 - calibratedOver15),
      Math.max(1e-4, calibratedOver15 - calibratedOver25),
      Math.max(1e-4, calibratedOver25 - calibratedOver35),
      Math.max(1e-4, calibratedOver35),
    ];
    const bttsTargetYes = calibratedBtts;
    const bttsTargetNo = Math.max(1e-4, 1 - calibratedBtts);

    for (let iter = 0; iter < 10; iter++) {
      // Pass A: Harmonize 1X2 partitions
      let sumH = 0, sumD = 0, sumA = 0;
      for (let h = 0; h <= MAX_GOALS; h++) {
        for (let a = 0; a <= MAX_GOALS; a++) {
          const p = matrix[h][a];
          if (h > a) sumH += p;
          else if (h === a) sumD += p;
          else sumA += p;
        }
      }
      const fH = sumH > 1e-6 ? Math.max(0.2, Math.min(5.0, finalHomeWin / sumH)) : 1;
      const fD = sumD > 1e-6 ? Math.max(0.2, Math.min(5.0, finalDraw / sumD)) : 1;
      const fA = sumA > 1e-6 ? Math.max(0.2, Math.min(5.0, finalAwayWin / sumA)) : 1;
      for (let h = 0; h <= MAX_GOALS; h++) {
        for (let a = 0; a <= MAX_GOALS; a++) {
          matrix[h][a] *= h > a ? fH : h === a ? fD : fA;
        }
      }

      // Pass B: Harmonize disjoint goal-total bands (0-1, 2, 3, 4+)
      const bandSums = [0, 0, 0, 0];
      for (let h = 0; h <= MAX_GOALS; h++) {
        for (let a = 0; a <= MAX_GOALS; a++) {
          const tot = h + a;
          const b = tot <= 1 ? 0 : tot === 2 ? 1 : tot === 3 ? 2 : 3;
          bandSums[b] += matrix[h][a];
        }
      }
      const bandFactors = bandSums.map((s, idx) =>
        s > 1e-6 ? Math.max(0.2, Math.min(5.0, bandTargets[idx] / s)) : 1
      );
      for (let h = 0; h <= MAX_GOALS; h++) {
        for (let a = 0; a <= MAX_GOALS; a++) {
          const tot = h + a;
          const b = tot <= 1 ? 0 : tot === 2 ? 1 : tot === 3 ? 2 : 3;
          matrix[h][a] *= bandFactors[b];
        }
      }

      // Pass C: Harmonize BTTS Yes / No partitions
      let sumBYes = 0, sumBNo = 0;
      for (let h = 0; h <= MAX_GOALS; h++) {
        for (let a = 0; a <= MAX_GOALS; a++) {
          if (h > 0 && a > 0) sumBYes += matrix[h][a];
          else sumBNo += matrix[h][a];
        }
      }
      const fBYes = sumBYes > 1e-6 ? Math.max(0.2, Math.min(5.0, bttsTargetYes / sumBYes)) : 1;
      const fBNo = sumBNo > 1e-6 ? Math.max(0.2, Math.min(5.0, bttsTargetNo / sumBNo)) : 1;
      for (let h = 0; h <= MAX_GOALS; h++) {
        for (let a = 0; a <= MAX_GOALS; a++) {
          matrix[h][a] *= h > 0 && a > 0 ? fBYes : fBNo;
        }
      }
    }

    // Final normalization & regenerate coherent topCorrectScores from harmonized matrix
    let normSum = 0;
    for (let h = 0; h <= MAX_GOALS; h++) {
      for (let a = 0; a <= MAX_GOALS; a++) {
        normSum += matrix[h][a];
      }
    }
    const scoresList: CorrectScoreProb[] = [];
    for (let h = 0; h <= MAX_GOALS; h++) {
      for (let a = 0; a <= MAX_GOALS; a++) {
        const pNorm = matrix[h][a] / (normSum || 1.0);
        matrix[h][a] = Number(pNorm.toFixed(4));
        scoresList.push({
          homeGoals: h,
          awayGoals: a,
          score: `${h}-${a}`,
          probability: Number(pNorm.toFixed(4)),
        });
      }
    }
    scoresList.sort((a, b) => b.probability - a.probability);
    const topCorrectScores = scoresList.slice(0, 5);

    const prediction: PoissonPrediction = {
      homeXG: Number(homeLambda.toFixed(2)),
      awayXG: Number(awayMu.toFixed(2)),
      homeWinProb: Number(finalHomeWin.toFixed(3)),
      drawProb: Number(finalDraw.toFixed(3)),
      awayWinProb: Number(finalAwayWin.toFixed(3)),
      over15Prob: Number(calibratedOver15.toFixed(3)),
      over25Prob: Number(calibratedOver25.toFixed(3)),
      over35Prob: Number(calibratedOver35.toFixed(3)),
      bttsProb: Number(calibratedBtts.toFixed(3)),
      topCorrectScores,
      homeAttackStrength: Number(homeAttackPower.toFixed(2)),
      homeDefenseStrength: Number(homeDefensePower.toFixed(2)),
      awayAttackStrength: Number(awayAttackPower.toFixed(2)),
      awayDefenseStrength: Number(awayDefensePower.toFixed(2)),
      homeFormMultiplier: Number(tacticalContext.fatigueAdjustmentHome.toFixed(2)),
      awayFormMultiplier: Number(tacticalContext.fatigueAdjustmentAway.toFixed(2)),
      probabilityMatrix: matrix,
      measurements,
      modelType: 'DIXON_COLES_EVIDENCE_BASED',
      teamStrength,
      eloRatings: eloBreakdown,
      xgBreakdown,
      tacticalContext,
      standingsContext,
      dixonColesParams,
      marketOdds: marketOdds || undefined,
      volatilityContext,
      leagueRuleContext: activeLeagueRule,
      monteCarlo,
      calibrationApplied,
      calibrationVersion: resolvedCalProfile?.version,
    };

    return { prediction, homeStats, awayStats };
  }

  // =========================================================================
  // PILLAR 5: VALUE BETTING & MOST LIKELY OUTCOME VS PROFITABLE BET
  // =========================================================================

  /**
   * Distinguishes between:
   * 1. The MOST LIKELY outcome (highest estimated probability)
   * 2. A PROFITABLE bet (+EV positive expected value edge over bookmaker odds)
   *
   * As emphasized by football prediction literature:
   * "A team can be the most likely winner and still be a poor bet if the odds are too low."
   */
  /**
   * Refactored to remove all odds-related calculations.
   * Focuses strictly on market probabilities and identifying "Banker" status.
   */
  public static calculateMarkets(
    prediction: PoissonPrediction,
    settings: EngineSettings,
    homeTeam: string,
    awayTeam: string,
    marketOddsOverride?: ScrapedMarketOdds | null,
    options?: {
      effectiveMinDepth?: number;
      leagueRule?: LeagueRuleProfile | LeagueRuleContext | null;
    }
  ): {
    markets: MarketOption[];
    mostLikelyOutcome?: MostLikelyOutcome;
    bestValueBet?: ValueBetRecommendation;
  } {
    const markets: MarketOption[] = [];

    // Point E: Downstream Risk & Staking Filter scaled by V_L
    const vL = Math.max(
      0.75,
      Math.min(1.35, prediction.volatilityContext?.volatilityCoefficient ?? 1.0)
    );
    const minEvBase = settings?.minEvBase ?? 0.03;
    const kellyBase = settings?.kellyBaseFraction ?? 0.25;
    const minEvEffective = Number((minEvBase * vL).toFixed(4));
    const kellyFractionEffective = Number((kellyBase / vL).toFixed(4));

    const oddsObj = marketOddsOverride || prediction.marketOdds;
    const lookupMarketDecimalOdds = (key: MarketOption['key']): number | undefined => {
      if (!oddsObj) return undefined;
      const mapped = oddsObj.marketOddsByKey?.[key];
      if (mapped !== undefined && mapped > 1.01) return mapped;
      switch (key) {
        case 'HOME_WIN': return oddsObj.homeOdds;
        case 'DRAW': return oddsObj.drawOdds;
        case 'AWAY_WIN': return oddsObj.awayOdds;
        case 'DOUBLE_CHANCE_1X': return oddsObj.dc1XOdds;
        case 'DOUBLE_CHANCE_X2': return oddsObj.dcX2Odds;
        case 'DNB_HOME': return oddsObj.dnbHomeOdds;
        case 'DNB_AWAY': return oddsObj.dnbAwayOdds;
        case 'OVER_15': return oddsObj.over15Odds;
        case 'UNDER_15': return oddsObj.under15Odds;
        case 'OVER_25': return oddsObj.over25Odds;
        case 'UNDER_25': return oddsObj.under25Odds;
        case 'OVER_35': return oddsObj.over35Odds;
        case 'UNDER_35': return oddsObj.under35Odds;
        case 'OVER_45': return oddsObj.over45Odds;
        case 'UNDER_45': return oddsObj.under45Odds;
        case 'BTTS_YES': return oddsObj.bttsYesOdds;
        case 'BTTS_NO': return oddsObj.bttsNoOdds;
        default: return undefined;
      }
    };

    const EXCLUDED_TIP_KEYS = new Set<MarketOption['key']>([
      'DOUBLE_CHANCE_12',
      'DNB_HOME',
      'DNB_AWAY',
      'UNDER_45',
      'OVER_45',
      'HOME_UNDER_25',
      'AWAY_UNDER_25',
      'HOME_OVER_25',
      'AWAY_OVER_25',
      'HANDICAP_HOME_MINUS_1',
      'HANDICAP_AWAY_MINUS_1',
    ]);

    let bestValueBet: ValueBetRecommendation | undefined;

    const addMarket = (
      key: MarketOption['key'],
      name: string,
      prob: number
    ) => {
      const upperKey = String(key || '').trim().toUpperCase();
      if (
        /(?:^|_)05(?:_|$)/.test(upperKey) ||
        upperKey === 'GOALS_ODD' ||
        upperKey === 'GOALS_EVEN' ||
        upperKey === 'ODD_EVEN'
      ) {
        return;
      }

      const isBanker = prob >= (settings.safeWinThreshold || 0.70);
      const decOdds = lookupMarketDecimalOdds(key);
      const passesMinOdds = isAboveMinRecommendationOdds(prob, decOdds);
      let evEdge: number | undefined;
      let isPositiveEV: boolean | undefined;
      let kellyStakeFraction: number | undefined;

      if (decOdds && decOdds > 1.01) {
        evEdge = Number((prob * decOdds - 1).toFixed(4));
        isPositiveEV = passesMinOdds && evEdge >= minEvEffective;
        const b = decOdds - 1;
        const fullKelly = Math.max(0, (prob * b - (1 - prob)) / b);
        kellyStakeFraction = isPositiveEV
          ? Number(Math.min(0.25, fullKelly * kellyFractionEffective).toFixed(4))
          : 0;

        const isTwoWayNonCombo =
          upperKey.startsWith('OVER_') ||
          upperKey.startsWith('UNDER_') ||
          upperKey.startsWith('BTTS_') ||
          upperKey.startsWith('DOUBLE_CHANCE_') ||
          upperKey.startsWith('HOME_') ||
          upperKey.startsWith('AWAY_') ||
          upperKey.startsWith('MULTIGOALS_');
        const passesCoinFlipFloor = isTwoWayNonCombo ? prob >= 0.55 : prob >= 0.45;

        if (
          isPositiveEV &&
          passesMinOdds &&
          !EXCLUDED_TIP_KEYS.has(key) &&
          passesCoinFlipFloor &&
          (!bestValueBet || evEdge > bestValueBet.evEdge)
        ) {
          bestValueBet = {
            key,
            name,
            probability: prob,
            marketOdds: decOdds,
            evEdge,
            minEvRequired: minEvEffective,
            kellyFraction: kellyStakeFraction,
          };
        }
      }

      markets.push({
        key,
        name,
        probability: prob,
        isBanker,
        marketOdds: decOdds && decOdds > 1.01 ? decOdds : undefined,
        evEdge,
        minEvThreshold: decOdds && decOdds > 1.01 ? minEvEffective : undefined,
        isPositiveEV,
        kellyStakeFraction,
      });
    };

    // 1X2 Match Outcomes
    addMarket('HOME_WIN', `${homeTeam} to Win`, prediction.homeWinProb);
    addMarket('DRAW', 'Draw', prediction.drawProb);
    addMarket('AWAY_WIN', `${awayTeam} to Win`, prediction.awayWinProb);

    // Double Chance
    const dc1XProb = Number(Math.min(0.99, prediction.homeWinProb + prediction.drawProb).toFixed(3));
    addMarket('DOUBLE_CHANCE_1X', `${homeTeam} or Draw (1X)`, dc1XProb);

    const dcX2Prob = Number(Math.min(0.99, prediction.awayWinProb + prediction.drawProb).toFixed(3));
    addMarket('DOUBLE_CHANCE_X2', `Draw or ${awayTeam} (X2)`, dcX2Prob);

    const dc12Prob = Number(Math.min(0.99, prediction.homeWinProb + prediction.awayWinProb).toFixed(3));

    // Draw No Bet (DNB)
    const dnbSum = prediction.homeWinProb + prediction.awayWinProb || 1.0;
    const dnbHomeProb = Number((prediction.homeWinProb / dnbSum).toFixed(3));
    const dnbAwayProb = Number((prediction.awayWinProb / dnbSum).toFixed(3));
    addMarket('DNB_HOME', `Draw No Bet - ${homeTeam}`, dnbHomeProb);
    addMarket('DNB_AWAY', `Draw No Bet - ${awayTeam}`, dnbAwayProb);

    // Derive exact goal & combo probabilities from Poisson probabilityMatrix
    const over15 = prediction.over15Prob ?? 0.75;
    const over35 = prediction.over35Prob ?? 0.25;
    const mat = prediction.probabilityMatrix;

    let over05 = 0;
    let over45 = 0;
    let homeOver05 = 0, homeOver15 = 0, homeOver25 = 0;
    let awayOver05 = 0, awayOver15 = 0, awayOver25 = 0;
    let homeCleanSheet = 0, awayCleanSheet = 0;
    let homeWinToNil = 0, awayWinToNil = 0;
    let hMinus1 = 0, aMinus1 = 0;
    let mg13 = 0, mg24 = 0, mg25 = 0;
    let c1O15 = 0, c2O15 = 0, c1O25 = 0, c2O25 = 0, c1O35 = 0, c2O35 = 0;
    let c1U25 = 0, c2U25 = 0, c1U35 = 0, c2U35 = 0;
    let cXU25 = 0, cXO15 = 0, cXBtts = 0;
    let c1XO15 = 0, cX2O15 = 0, c12O15 = 0;
    let c1XO25 = 0, cX2O25 = 0, c12O25 = 0;
    let c1XU25 = 0, cX2U25 = 0, c1XU35 = 0, cX2U35 = 0, c12U35 = 0;
    let c1XBtts = 0, cX2Btts = 0, c12Btts = 0;
    let cBttsO25 = 0, cBttsO35 = 0, cBttsU35 = 0, cBttsNoU25 = 0;
    let c1Btts = 0, c2Btts = 0;

    if (mat && Array.isArray(mat) && mat.length > 0) {
      for (let h = 0; h < mat.length; h++) {
        if (!Array.isArray(mat[h])) continue;
        for (let a = 0; a < mat[h].length; a++) {
          const p = mat[h][a] || 0;
          const tot = h + a;
          const bothScored = h > 0 && a > 0;
          if (tot >= 1) over05 += p;
          if (tot >= 5) over45 += p;
          if (h >= 1) homeOver05 += p;
          if (h >= 2) homeOver15 += p;
          if (h >= 3) homeOver25 += p;
          if (a >= 1) awayOver05 += p;
          if (a >= 2) awayOver15 += p;
          if (a >= 3) awayOver25 += p;
          if (a === 0) homeCleanSheet += p;
          if (h === 0) awayCleanSheet += p;
          if (h > a && a === 0) homeWinToNil += p;
          if (a > h && h === 0) awayWinToNil += p;
          if (h - a >= 2) hMinus1 += p;
          if (a - h >= 2) aMinus1 += p;
          if (tot >= 1 && tot <= 3) mg13 += p;
          if (tot >= 2 && tot <= 4) mg24 += p;
          if (tot >= 2 && tot <= 5) mg25 += p;

          if (h > a && tot >= 2) c1O15 += p;
          if (a > h && tot >= 2) c2O15 += p;
          if (h > a && tot >= 3) c1O25 += p;
          if (a > h && tot >= 3) c2O25 += p;
          if (h > a && tot >= 4) c1O35 += p;
          if (a > h && tot >= 4) c2O35 += p;
          if (h > a && tot <= 2) c1U25 += p;
          if (a > h && tot <= 2) c2U25 += p;
          if (h > a && tot <= 3) c1U35 += p;
          if (a > h && tot <= 3) c2U35 += p;
          if (h === a && tot <= 2) cXU25 += p;
          if (h === a && tot >= 2) cXO15 += p;
          if (h === a && bothScored) cXBtts += p;

          if (h >= a && tot >= 2) c1XO15 += p;
          if (a >= h && tot >= 2) cX2O15 += p;
          if (h !== a && tot >= 2) c12O15 += p;
          if (h >= a && tot >= 3) c1XO25 += p;
          if (a >= h && tot >= 3) cX2O25 += p;
          if (h !== a && tot >= 3) c12O25 += p;
          if (h >= a && tot <= 2) c1XU25 += p;
          if (a >= h && tot <= 2) cX2U25 += p;
          if (h >= a && tot <= 3) c1XU35 += p;
          if (a >= h && tot <= 3) cX2U35 += p;
          if (h !== a && tot <= 3) c12U35 += p;
          if (h >= a && bothScored) c1XBtts += p;
          if (a >= h && bothScored) cX2Btts += p;
          if (h !== a && bothScored) c12Btts += p;

          if (bothScored && tot >= 3) cBttsO25 += p;
          if (bothScored && tot >= 4) cBttsO35 += p;
          if (bothScored && tot <= 3) cBttsU35 += p;
          if (!bothScored && tot <= 2) cBttsNoU25 += p;
          if (h > a && bothScored) c1Btts += p;
          if (a > h && bothScored) c2Btts += p;
        }
      }
    } else {
      over05 = Math.min(0.97, Math.max(over15, 0.88));
      over45 = Math.max(0.05, over35 * 0.4);
      homeOver05 = Math.min(0.95, prediction.homeWinProb + prediction.drawProb * 0.6);
      homeOver15 = Math.max(0.15, prediction.homeWinProb * 0.7);
      homeOver25 = Math.max(0.05, homeOver15 * 0.45);
      awayOver05 = Math.min(0.90, prediction.awayWinProb + prediction.drawProb * 0.5);
      awayOver15 = Math.max(0.10, prediction.awayWinProb * 0.6);
      awayOver25 = Math.max(0.03, awayOver15 * 0.4);
      homeCleanSheet = Number((1 - awayOver05).toFixed(3));
      awayCleanSheet = Number((1 - homeOver05).toFixed(3));
      homeWinToNil = Math.max(0.05, prediction.homeWinProb * 0.35);
      awayWinToNil = Math.max(0.03, prediction.awayWinProb * 0.35);
      hMinus1 = Math.max(0.05, prediction.homeWinProb * 0.45);
      aMinus1 = Math.max(0.03, prediction.awayWinProb * 0.4);
      mg13 = 0.72;
      mg24 = 0.60;
      mg25 = 0.68;
      c1O15 = Number((prediction.homeWinProb * 0.78).toFixed(3));
      c2O15 = Number((prediction.awayWinProb * 0.75).toFixed(3));
      c1O25 = Number((prediction.homeWinProb * prediction.over25Prob).toFixed(3));
      c2O25 = Number((prediction.awayWinProb * prediction.over25Prob).toFixed(3));
      c1O35 = Number((prediction.homeWinProb * over35).toFixed(3));
      c2O35 = Number((prediction.awayWinProb * over35).toFixed(3));
      c1U25 = Number((prediction.homeWinProb * (1 - prediction.over25Prob)).toFixed(3));
      c2U25 = Number((prediction.awayWinProb * (1 - prediction.over25Prob)).toFixed(3));
      c1U35 = Number((prediction.homeWinProb * (1 - over35)).toFixed(3));
      c2U35 = Number((prediction.awayWinProb * (1 - over35)).toFixed(3));
      cXU25 = Number((prediction.drawProb * 0.75).toFixed(3));
      cXO15 = Number((prediction.drawProb * 0.65).toFixed(3));
      cXBtts = Number((prediction.drawProb * 0.65).toFixed(3));
      c1XO15 = Number((dc1XProb * over15).toFixed(3));
      cX2O15 = Number((dcX2Prob * over15).toFixed(3));
      c12O15 = Number((dc12Prob * over15).toFixed(3));
      c1XO25 = Number((dc1XProb * prediction.over25Prob).toFixed(3));
      cX2O25 = Number((dcX2Prob * prediction.over25Prob).toFixed(3));
      c12O25 = Number((dc12Prob * prediction.over25Prob).toFixed(3));
      c1XU25 = Number((dc1XProb * (1 - prediction.over25Prob)).toFixed(3));
      cX2U25 = Number((dcX2Prob * (1 - prediction.over25Prob)).toFixed(3));
      c1XU35 = Number((dc1XProb * (1 - over35)).toFixed(3));
      cX2U35 = Number((dcX2Prob * (1 - over35)).toFixed(3));
      c12U35 = Number((dc12Prob * (1 - over35)).toFixed(3));
      c1XBtts = Number((dc1XProb * prediction.bttsProb).toFixed(3));
      cX2Btts = Number((dcX2Prob * prediction.bttsProb).toFixed(3));
      c12Btts = Number((dc12Prob * prediction.bttsProb).toFixed(3));
      cBttsO25 = Number((prediction.bttsProb * 0.82).toFixed(3));
      cBttsO35 = Number((prediction.bttsProb * over35).toFixed(3));
      cBttsU35 = Number((prediction.bttsProb * (1 - over35)).toFixed(3));
      cBttsNoU25 = Number(((1 - prediction.bttsProb) * (1 - prediction.over25Prob)).toFixed(3));
      c1Btts = Number((prediction.homeWinProb * prediction.bttsProb).toFixed(3));
      c2Btts = Number((prediction.awayWinProb * prediction.bttsProb).toFixed(3));
    }

    const r3 = (v: number) => Number(Math.max(0.001, Math.min(0.999, v)).toFixed(3));

    // Over / Under Goal Totals (excluding 0.5 goals line)
    addMarket('OVER_15', 'Over 1.5 Goals', r3(over15));
    addMarket('UNDER_15', 'Under 1.5 Goals', r3(1 - over15));
    addMarket('OVER_25', 'Over 2.5 Goals', r3(prediction.over25Prob));
    addMarket('UNDER_25', 'Under 2.5 Goals', r3(1 - prediction.over25Prob));
    addMarket('OVER_35', 'Over 3.5 Goals', r3(over35));
    addMarket('UNDER_35', 'Under 3.5 Goals', r3(1 - over35));
    addMarket('OVER_45', 'Over 4.5 Goals', r3(over45));
    addMarket('UNDER_45', 'Under 4.5 Goals', r3(1 - over45));

    // Both Teams to Score
    addMarket('BTTS_YES', 'Both Teams to Score (Yes)', prediction.bttsProb);
    addMarket('BTTS_NO', 'Both Teams to Score (No)', r3(1 - prediction.bttsProb));

    // Match Result & Goals Combos
    addMarket('COMBO_1_OVER_15', `${homeTeam} Win & Over 1.5 Goals`, r3(c1O15));
    addMarket('COMBO_2_OVER_15', `${awayTeam} Win & Over 1.5 Goals`, r3(c2O15));
    addMarket('COMBO_1_OVER_25', `${homeTeam} Win & Over 2.5 Goals`, r3(c1O25));
    addMarket('COMBO_2_OVER_25', `${awayTeam} Win & Over 2.5 Goals`, r3(c2O25));
    addMarket('COMBO_1_OVER_35', `${homeTeam} Win & Over 3.5 Goals`, r3(c1O35));
    addMarket('COMBO_2_OVER_35', `${awayTeam} Win & Over 3.5 Goals`, r3(c2O35));
    addMarket('COMBO_1_UNDER_25', `${homeTeam} Win & Under 2.5 Goals`, r3(c1U25));
    addMarket('COMBO_2_UNDER_25', `${awayTeam} Win & Under 2.5 Goals`, r3(c2U25));
    addMarket('COMBO_1_UNDER_35', `${homeTeam} Win & Under 3.5 Goals`, r3(c1U35));
    addMarket('COMBO_2_UNDER_35', `${awayTeam} Win & Under 3.5 Goals`, r3(c2U35));
    addMarket('COMBO_X_UNDER_25', 'Draw & Under 2.5 Goals', r3(cXU25));
    addMarket('COMBO_X_OVER_15', 'Draw & Over 1.5 Goals', r3(cXO15));
    addMarket('COMBO_1_BTTS', `${homeTeam} Win & BTTS Yes`, r3(c1Btts));
    addMarket('COMBO_2_BTTS', `${awayTeam} Win & BTTS Yes`, r3(c2Btts));
    addMarket('COMBO_X_BTTS', 'Draw & BTTS Yes', r3(cXBtts));
    addMarket('COMBO_1X_OVER_15', `1X & Over 1.5 Goals`, r3(c1XO15));
    addMarket('COMBO_X2_OVER_15', `X2 & Over 1.5 Goals`, r3(cX2O15));
    addMarket('COMBO_12_OVER_15', `12 & Over 1.5 Goals`, r3(c12O15));
    addMarket('COMBO_1X_OVER_25', `1X & Over 2.5 Goals`, r3(c1XO25));
    addMarket('COMBO_X2_OVER_25', `X2 & Over 2.5 Goals`, r3(cX2O25));
    addMarket('COMBO_12_OVER_25', `12 & Over 2.5 Goals`, r3(c12O25));
    addMarket('COMBO_1X_UNDER_25', `1X & Under 2.5 Goals`, r3(c1XU25));
    addMarket('COMBO_X2_UNDER_25', `X2 & Under 2.5 Goals`, r3(cX2U25));
    addMarket('COMBO_1X_UNDER_35', `1X & Under 3.5 Goals`, r3(c1XU35));
    addMarket('COMBO_X2_UNDER_35', `X2 & Under 3.5 Goals`, r3(cX2U35));
    addMarket('COMBO_12_UNDER_35', `12 & Under 3.5 Goals`, r3(c12U35));
    addMarket('COMBO_1X_BTTS', `1X & BTTS Yes`, r3(c1XBtts));
    addMarket('COMBO_X2_BTTS', `X2 & BTTS Yes`, r3(cX2Btts));
    addMarket('COMBO_12_BTTS', `12 & BTTS Yes`, r3(c12Btts));
    addMarket('COMBO_BTTS_OVER_25', 'BTTS Yes & Over 2.5 Goals', r3(cBttsO25));
    addMarket('COMBO_BTTS_OVER_35', 'BTTS Yes & Over 3.5 Goals', r3(cBttsO35));
    addMarket('COMBO_BTTS_UNDER_35', 'BTTS Yes & Under 3.5 Goals', r3(cBttsU35));
    addMarket('COMBO_BTTS_NO_UNDER_25', 'BTTS No & Under 2.5 Goals', r3(cBttsNoU25));

    // Team Goals & Clean Sheets (excluding 0.5 goals lines)
    addMarket('HOME_OVER_15', `${homeTeam} Over 1.5 Goals`, r3(homeOver15));
    addMarket('HOME_UNDER_15', `${homeTeam} Under 1.5 Goals`, r3(1 - homeOver15));
    addMarket('HOME_OVER_25', `${homeTeam} Over 2.5 Goals`, r3(homeOver25));
    addMarket('HOME_UNDER_25', `${homeTeam} Under 2.5 Goals`, r3(1 - homeOver25));

    addMarket('AWAY_OVER_15', `${awayTeam} Over 1.5 Goals`, r3(awayOver15));
    addMarket('AWAY_UNDER_15', `${awayTeam} Under 1.5 Goals`, r3(1 - awayOver15));
    addMarket('AWAY_OVER_25', `${awayTeam} Over 2.5 Goals`, r3(awayOver25));
    addMarket('AWAY_UNDER_25', `${awayTeam} Under 2.5 Goals`, r3(1 - awayOver25));

    addMarket('HOME_CLEAN_SHEET', `${homeTeam} Clean Sheet (Yes)`, r3(homeCleanSheet));
    addMarket('AWAY_CLEAN_SHEET', `${awayTeam} Clean Sheet (Yes)`, r3(awayCleanSheet));

    addMarket('HOME_WIN_TO_NIL', `${homeTeam} Win to Nil`, r3(homeWinToNil));
    addMarket('AWAY_WIN_TO_NIL', `${awayTeam} Win to Nil`, r3(awayWinToNil));
    addMarket('HANDICAP_HOME_MINUS_1', `${homeTeam} (-1.5) Handicap`, r3(hMinus1));
    addMarket('HANDICAP_AWAY_MINUS_1', `${awayTeam} (-1.5) Handicap`, r3(aMinus1));

    // Multi-Goals Specials
    addMarket('MULTIGOALS_1_3', 'Multi-Goals: 1 - 3 Goals', r3(mg13));
    addMarket('MULTIGOALS_2_4', 'Multi-Goals: 2 - 4 Goals', r3(mg24));
    addMarket('MULTIGOALS_2_5', 'Multi-Goals: 2 - 5 Goals', r3(mg25));

    // Identify MOST LIKELY Outcome with conviction & abstention gating:
    // Exclude trivial extreme goal lines, DNB void-prone picks,
    // double chance 12, fragile team unders / clean sheets, and any 0.5 lines from leading tip selection.
    const FRAGILE_BAND_KEYS = new Set<MarketOption['key']>([
      'MULTIGOALS_1_3',
      'MULTIGOALS_2_4',
      'MULTIGOALS_2_5',
      'HOME_WIN_TO_NIL',
      'AWAY_WIN_TO_NIL',
      'HOME_UNDER_15',
      'AWAY_UNDER_15',
      'HOME_CLEAN_SHEET',
      'AWAY_CLEAN_SHEET',
      'COMBO_X_UNDER_25',
      'COMBO_X_OVER_15',
      'COMBO_X_BTTS',
    ]);

    const outcomeCandidates = markets.filter(
      (m) =>
        !EXCLUDED_TIP_KEYS.has(m.key) &&
        !/(?:^|_)05(?:_|$)/.test(String(m.key).toUpperCase()) &&
        isAboveMinRecommendationOdds(m.probability, m.marketOdds)
    );

    const hasXgMatchCounts =
      prediction.xgBreakdown?.homeRollingMatchesEvaluated !== undefined &&
      prediction.xgBreakdown?.awayRollingMatchesEvaluated !== undefined;
    const h2hRecentMin = Math.min(
      prediction.measurements?.h2h?.homeRecentMatches?.length ?? 0,
      prediction.measurements?.h2h?.awayRecentMatches?.length ?? 0
    );
    const actualRollingMinDepth = hasXgMatchCounts
      ? Math.min(
          prediction.xgBreakdown!.homeRollingMatchesEvaluated!,
          prediction.xgBreakdown!.awayRollingMatchesEvaluated!
        )
      : h2hRecentMin;
    const inferredMinDepth =
      options?.effectiveMinDepth !== undefined
        ? hasXgMatchCounts
          ? Math.min(options.effectiveMinDepth, actualRollingMinDepth)
          : options.effectiveMinDepth
        : actualRollingMinDepth;

    const hasStandings = Boolean(prediction.standingsContext?.home && prediction.standingsContext?.away);
    const hasMarketOdds = Boolean(oddsObj);
    const hasH2H = Boolean(prediction.measurements?.h2h && prediction.measurements.h2h.matchesCount > 0);
    const hasCorroboration = hasStandings || hasMarketOdds || hasH2H;

    const rawCalcRule = options?.leagueRule;
    const activeRule: LeagueRuleContext = rawCalcRule
      ? 'league_id' in rawCalcRule
        ? toLeagueRuleContext(rawCalcRule)
        : rawCalcRule
      : prediction.leagueRuleContext ||
        resolveTierRuleFallback(
          prediction.volatilityContext?.leagueId || prediction.standingsContext?.leagueCode,
          prediction.volatilityContext?.leagueName || prediction.standingsContext?.leagueName
        );

    const deviggedMarketProb = (key: MarketOption['key']): number | undefined => {
      if (!oddsObj) return undefined;
      const directOdds = lookupMarketDecimalOdds(key);
      if (!directOdds || directOdds <= 1.01) return undefined;

      const byKey = oddsObj.marketOddsByKey;
      const hO = byKey?.HOME_WIN ?? oddsObj.homeOdds;
      const dO = byKey?.DRAW ?? oddsObj.drawOdds;
      const aO = byKey?.AWAY_WIN ?? oddsObj.awayOdds;
      if ((key === 'HOME_WIN' || key === 'DRAW' || key === 'AWAY_WIN') && hO && dO && aO && hO > 1.01 && dO > 1.01 && aO > 1.01) {
        const [ph, pd, pa] = powerDevig3Way(hO, dO, aO);
        return key === 'HOME_WIN' ? ph : key === 'DRAW' ? pd : pa;
      }
      if (key === 'DOUBLE_CHANCE_1X' || key === 'DOUBLE_CHANCE_X2') {
        if (hO && dO && aO && hO > 1.01 && dO > 1.01 && aO > 1.01) {
          const [ph, pd, pa] = powerDevig3Way(hO, dO, aO);
          return key === 'DOUBLE_CHANCE_1X' ? Math.min(0.98, ph + pd) : Math.min(0.98, pd + pa);
        }
        const dc1X = byKey?.DOUBLE_CHANCE_1X ?? oddsObj.dc1XOdds;
        const dc12 = byKey?.DOUBLE_CHANCE_12 ?? oddsObj.dc12Odds;
        const dcX2 = byKey?.DOUBLE_CHANCE_X2 ?? oddsObj.dcX2Odds;
        if (dc1X && dc12 && dcX2 && dc1X > 1.01 && dc12 > 1.01 && dcX2 > 1.01) {
          const [p1X, , pX2] = powerDevigOdds([dc1X, dc12, dcX2]);
          return key === 'DOUBLE_CHANCE_1X' ? Math.min(0.98, p1X * 2) : Math.min(0.98, pX2 * 2);
        }
      }
      const pairComplement: Partial<Record<MarketOption['key'], MarketOption['key']>> = {
        OVER_15: 'UNDER_15',
        UNDER_15: 'OVER_15',
        OVER_25: 'UNDER_25',
        UNDER_25: 'OVER_25',
        OVER_35: 'UNDER_35',
        UNDER_35: 'OVER_35',
        OVER_45: 'UNDER_45',
        UNDER_45: 'OVER_45',
        BTTS_YES: 'BTTS_NO',
        BTTS_NO: 'BTTS_YES',
        HOME_OVER_15: 'HOME_UNDER_15',
        HOME_UNDER_15: 'HOME_OVER_15',
        AWAY_OVER_15: 'AWAY_UNDER_15',
        AWAY_UNDER_15: 'AWAY_OVER_15',
      };
      const compKey = pairComplement[key];
      const compOdds = compKey ? lookupMarketDecimalOdds(compKey) : undefined;
      if (compOdds && compOdds > 1.01) {
        return powerDevig2Way(directOdds, compOdds)[0];
      }
      return Math.min(0.96, Math.max(0.04, Math.pow(1 / directOdds, 1.06)));
    };

    const predTotalXG = (prediction.homeXG || 0) + (prediction.awayXG || 0);
    const computeRecentConcededAvg = (recent?: Array<{ goalsAgainst?: number }>): number => {
      if (!recent || recent.length === 0) return 0;
      let sum = 0;
      for (const m of recent) sum += Number(m.goalsAgainst ?? 0);
      return sum / recent.length;
    };
    const homeRawConcededAvg = computeRecentConcededAvg(prediction.measurements?.h2h?.homeRecentMatches);
    const awayRawConcededAvg = computeRecentConcededAvg(prediction.measurements?.h2h?.awayRecentMatches);
    const hasLeakyDefenseSignal =
      homeRawConcededAvg >= 1.35 ||
      awayRawConcededAvg >= 1.35 ||
      (prediction.homeDefenseStrength ?? 0) >= 1.30 ||
      (prediction.awayDefenseStrength ?? 0) >= 1.30;

    const scoreCandidateTip = (m: MarketOption): number => {
      let score = m.probability;
      // Penalize fragile narrow-band and team-under / clean-sheet markets relative to core outcomes
      if (FRAGILE_BAND_KEYS.has(m.key)) {
        score -= 0.055;
      }

      const isStraight1X2 = m.key === 'HOME_WIN' || m.key === 'AWAY_WIN' || m.key === 'DRAW';
      const isDoubleChance = m.key === 'DOUBLE_CHANCE_1X' || m.key === 'DOUBLE_CHANCE_X2';

      if (isStraight1X2) {
        score -= activeRule.oneX2Penalty;
        if (m.probability < activeRule.straight1X2MinProb) {
          score -= 0.085;
        }
      } else if (isDoubleChance) {
        score += activeRule.safeMarketBoost;
      } else if (m.key === 'OVER_15') {
        if (predTotalXG >= 2.30) {
          score += activeRule.safeMarketBoost * 0.85;
        }
        if (predTotalXG < 2.35) {
          score -= Math.min(0.05, (2.35 - predTotalXG) * 0.06);
        }
        if (
          prediction.xgBreakdown &&
          Math.min(prediction.xgBreakdown.homeRawXG, prediction.xgBreakdown.awayRawXG) < 0.65
        ) {
          score -= 0.025;
        }
      } else if (m.key === 'UNDER_35') {
        if (predTotalXG > 2.25) {
          score -= Math.min(0.06, (predTotalXG - 2.25) * 0.075);
        }
        if (hasLeakyDefenseSignal) {
          score -= 0.025;
        }
      }

      // Low-odds variance trap penalty on totals/team-unders (< 1.22 pays thin return for sudden red-card/goal variance)
      if (
        m.marketOdds &&
        m.marketOdds > 1.01 &&
        m.marketOdds < 1.22 &&
        (m.key === 'UNDER_35' || m.key === 'OVER_15' || m.key === 'HOME_UNDER_15' || m.key === 'AWAY_UNDER_15')
      ) {
        score -= m.marketOdds < 1.15 ? 0.075 : m.marketOdds < 1.18 ? 0.055 : 0.032;
      }

      // Volatility & thin-data risk adjustment based on real rolling match depth
      score -= Math.max(0, vL - 1.0) * 0.055;
      if (inferredMinDepth < activeRule.minTeamDepth) {
        score -= (activeRule.minTeamDepth - inferredMinDepth) * 0.03;
      }
      if (inferredMinDepth <= 1) {
        score -= 0.09;
      } else if (inferredMinDepth === 2) {
        score -= hasCorroboration ? 0.025 : 0.04;
      } else if (inferredMinDepth === 3) {
        score -= hasCorroboration ? 0.006 : 0.015;
      } else if (inferredMinDepth >= 6) {
        score += 0.01;
      }

      // Market alignment vs disagreement penalty using vig-removed implied probabilities
      const deviggedProb = deviggedMarketProb(m.key);
      if (deviggedProb !== undefined) {
        const divGap = m.probability - deviggedProb;
        if (divGap > 0.07) {
          score -= Math.min(0.18, (divGap - 0.07) * 0.8);
        } else if (divGap >= -0.04 && divGap <= 0.05) {
          score += 0.01;
        }
      }
      return score;
    };

    const fallbackQualifyingMarkets =
      outcomeCandidates.length > 0
        ? outcomeCandidates
        : markets
            .filter((m) => isAboveMinRecommendationOdds(m.probability, m.marketOdds))
            .slice()
            .sort((a, b) => b.probability - a.probability);

    let mostLikelyMarket = fallbackQualifyingMarkets[0];
    let bestConvictionScore = mostLikelyMarket ? scoreCandidateTip(mostLikelyMarket) : 0;
    for (const m of fallbackQualifyingMarkets) {
      const s = scoreCandidateTip(m);
      if (s > bestConvictionScore || (Math.abs(s - bestConvictionScore) < 1e-6 && m.probability > (mostLikelyMarket?.probability || 0))) {
        mostLikelyMarket = m;
        bestConvictionScore = s;
      }
    }

    let mostLikelyOutcome: MostLikelyOutcome | undefined;
    if (mostLikelyMarket) {
      const p = mostLikelyMarket.probability;
      const clampedScore = Number(Math.max(0, Math.min(0.99, bestConvictionScore)).toFixed(3));
      const minMediumProb = Math.max(0.64, activeRule.minActionableProb);
      const minSkipFloor = Number(Math.max(0.58, minMediumProb - 0.04).toFixed(3));
      const selectedIsStraight1X2 =
        mostLikelyMarket.key === 'HOME_WIN' ||
        mostLikelyMarket.key === 'AWAY_WIN' ||
        mostLikelyMarket.key === 'DRAW';
      const fails1X2Gate = selectedIsStraight1X2 && p < activeRule.straight1X2MinProb;
      const failsDepthGate =
        inferredMinDepth < 2 ||
        (!hasCorroboration && inferredMinDepth < activeRule.minTeamDepth) ||
        (selectedIsStraight1X2 && inferredMinDepth < activeRule.minTeamDepth);

      const selectedDeviggedProb = deviggedMarketProb(mostLikelyMarket.key);
      const marketDivergenceGap =
        selectedDeviggedProb !== undefined ? p - selectedDeviggedProb : 0;
      const failsMarketDivergenceGate =
        selectedDeviggedProb !== undefined &&
        (marketDivergenceGap > 0.13 || (selectedDeviggedProb < 0.58 && p >= 0.68));

      const failsCoinFlipFloor = p < 0.55;

      const isHighVarianceTier =
        activeRule.tier === 'INTERNATIONAL_FRIENDLY' ||
        activeRule.tier === 'YOUTH_RESERVE' ||
        activeRule.tier === 'NOVELTY_SMALL_SIDED' ||
        (activeRule.tier === 'LOWER_NON_LEAGUE' && activeRule.source === 'TIER_PRIOR');

      const isTotalsOrTeamUnder =
        mostLikelyMarket.key === 'OVER_15' ||
        mostLikelyMarket.key === 'UNDER_35' ||
        mostLikelyMarket.key === 'HOME_UNDER_15' ||
        mostLikelyMarket.key === 'AWAY_UNDER_15';
      const hasNegativeEvAtShortOdds =
        mostLikelyMarket.marketOdds !== undefined &&
        mostLikelyMarket.marketOdds > 1.01 &&
        mostLikelyMarket.marketOdds < 1.25 &&
        p * mostLikelyMarket.marketOdds < 0.985;

      const isFragileForElite =
        FRAGILE_BAND_KEYS.has(mostLikelyMarket.key) ||
        hasNegativeEvAtShortOdds ||
        (mostLikelyMarket.marketOdds !== undefined &&
          mostLikelyMarket.marketOdds > 1.01 &&
          mostLikelyMarket.marketOdds < (isTotalsOrTeamUnder ? 1.20 : 1.16));

      const passesMarketForElite =
        selectedDeviggedProb !== undefined
          ? selectedDeviggedProb >= 0.72 && marketDivergenceGap <= 0.10
          : p >= Math.max(0.80, minMediumProb + 0.12) && inferredMinDepth >= Math.max(4, activeRule.minTeamDepth);
      const passesMarketForHigh =
        selectedDeviggedProb === undefined ||
        (selectedDeviggedProb >= 0.64 && marketDivergenceGap <= 0.12);

      let convictionTier: ConvictionTier;
      let selectionReason: string;

      if (failsCoinFlipFloor || fails1X2Gate || failsDepthGate || failsMarketDivergenceGate) {
        convictionTier = 'SKIP';
        selectionReason = failsCoinFlipFloor
          ? `Coin-flip probability (${(p * 100).toFixed(1)}% < 55%); Skip advised`
          : failsMarketDivergenceGate
          ? `Extreme model vs Melbet divergence (${(p * 100).toFixed(1)}% vs ${(selectedDeviggedProb! * 100).toFixed(1)}% fair market); Skip advised`
          : fails1X2Gate
          ? `1X2 pick (${(p * 100).toFixed(1)}%) below ${activeRule.tierLabel} ${Math.round(activeRule.straight1X2MinProb * 100)}% 1X2 gate; Skip advised`
          : `Insufficient real match history (depth=${inferredMinDepth}, required ≥${activeRule.minTeamDepth}); Skip advised`;
      } else if (
        inferredMinDepth >= Math.max(3, activeRule.minTeamDepth) &&
        !isHighVarianceTier &&
        !isFragileForElite &&
        passesMarketForElite &&
        p >= Math.max(0.80, minMediumProb + 0.12) &&
        clampedScore >= 0.74 &&
        vL <= 1.15
      ) {
        convictionTier = 'ELITE';
        selectionReason = `High-confidence ${(p * 100).toFixed(1)}% calibrated probability (${activeRule.tierLabel}, depth=${inferredMinDepth}, V_L=${vL.toFixed(2)})`;
      } else if (
        inferredMinDepth >= 3 &&
        passesMarketForHigh &&
        !(activeRule.tier === 'INTERNATIONAL_FRIENDLY' && inferredMinDepth < 5) &&
        p >= Math.max(0.73, minMediumProb + 0.05) &&
        clampedScore >= 0.68
      ) {
        convictionTier = 'HIGH';
        selectionReason = `Strong ${(p * 100).toFixed(1)}% calibrated edge (${activeRule.tierLabel}, depth=${inferredMinDepth})`;
      } else if (inferredMinDepth >= 2 && p >= minMediumProb && clampedScore >= minSkipFloor) {
        convictionTier = 'MEDIUM';
        selectionReason = `Actionable ${(p * 100).toFixed(1)}% edge clearing ${activeRule.tierLabel} ≥${Math.round(minMediumProb * 100)}% floor`;
      } else {
        convictionTier = 'SKIP';
        selectionReason = `Below ${activeRule.tierLabel} ≥${Math.round(minMediumProb * 100)}% floor (${(p * 100).toFixed(1)}%, depth=${inferredMinDepth}); Skip advised`;
      }

      if (convictionTier === 'SKIP') {
        bestValueBet = undefined;
      }

      const commentary = `${mostLikelyMarket.name} is the most likely outcome with a ${(p * 100).toFixed(1)}% probability [${convictionTier} conviction].`;

      mostLikelyOutcome = {
        selection: mostLikelyMarket.name,
        marketKey: mostLikelyMarket.key,
        probability: p,
        commentary,
        convictionTier,
        convictionScore: clampedScore,
        effectiveMinDepth: inferredMinDepth,
        selectionReason,
      };

      mostLikelyMarket.isMostLikely = true;
    }

    return {
      markets,
      mostLikelyOutcome,
      bestValueBet,
    };
  }

  // =========================================================================
  // BACKWARD-COMPATIBLE STATS HELPERS
  // =========================================================================

  public static computeTeamStats(
    teamName: string,
    allMatches: HistoricalMatch[],
    windowLimit = 8,
    formDecayRate = 0.88,
    scrapedRecentMatches?: TeamFormMatch[]
  ): TeamStatsSummary {
    let formList: ('W' | 'D' | 'L')[] = [];
    let formattedRecent: TeamFormMatch[] = [];
    let homeMatchesCount = 0;
    let awayMatchesCount = 0;
    let homeGoalsScored = 0;
    let homeGoalsConceded = 0;
    let awayGoalsScored = 0;
    let awayGoalsConceded = 0;

    if (scrapedRecentMatches && scrapedRecentMatches.length > 0) {
      formattedRecent = [...scrapedRecentMatches]
        .sort((a, b) => normalizeDateStr(b.date).localeCompare(normalizeDateStr(a.date)))
        .slice(0, Math.min(10, Math.max(5, windowLimit)));
      for (const m of formattedRecent) {
        formList.push(m.result);
        if (m.isHome) {
          homeMatchesCount++;
          homeGoalsScored += m.goalsFor;
          homeGoalsConceded += m.goalsAgainst;
        } else {
          awayMatchesCount++;
          awayGoalsScored += m.goalsFor;
          awayGoalsConceded += m.goalsAgainst;
        }
      }
    } else {
      const teamMatches = this.getTeamSortedHistoricalMatches(teamName, allMatches)
        .slice(0, Math.min(10, Math.max(5, windowLimit)));

      for (const m of teamMatches) {
        const side = resolveTeamSide(teamName, m.homeTeam, m.awayTeam);
        if (!side) continue;
        const isHome = side === 'HOME';
        const gf = isHome ? m.fthg : m.ftag;
        const ga = isHome ? m.ftag : m.fthg;
        const res: 'W' | 'D' | 'L' = gf > ga ? 'W' : ga > gf ? 'L' : 'D';

        formList.push(res);
        formattedRecent.push({
          date: m.matchDate,
          opponent: isHome ? m.awayTeam : m.homeTeam,
          isHome,
          goalsFor: gf,
          goalsAgainst: ga,
          result: res,
          competition: m.div,
          shotsFor: isHome ? m.hs : m.asShots,
          shotsAgainst: isHome ? m.asShots : m.hs,
          shotsOnTargetFor: isHome ? m.hst : m.ast,
          shotsOnTargetAgainst: isHome ? m.ast : m.hst,
        });

        if (isHome) {
          homeMatchesCount++;
          homeGoalsScored += gf;
          homeGoalsConceded += ga;
        } else {
          awayMatchesCount++;
          awayGoalsScored += gf;
          awayGoalsConceded += ga;
        }
      }
    }

    let leagueHomeAvg = 1.52;
    let leagueAwayAvg = 1.22;
    if (allMatches.length > 0) {
      const avgs = this.getUniverseGoalAverages(allMatches);
      leagueHomeAvg = avgs.homeAvg || 1.52;
      leagueAwayAvg = avgs.awayAvg || 1.22;
    }

    const homeAttack = homeMatchesCount > 0 ? (homeGoalsScored / homeMatchesCount) / leagueHomeAvg : 1.0;
    const homeDefense = homeMatchesCount > 0 ? (homeGoalsConceded / homeMatchesCount) / leagueAwayAvg : 1.0;
    const awayAttack = awayMatchesCount > 0 ? (awayGoalsScored / awayMatchesCount) / leagueAwayAvg : 1.0;
    const awayDefense = awayMatchesCount > 0 ? (awayGoalsConceded / awayMatchesCount) / leagueHomeAvg : 1.0;

    const last5 = formList.slice(0, 5);
    let weightedFormPoints = 0;
    let totalWeight = 0;
    for (let i = 0; i < last5.length; i++) {
      const weight = Math.pow(formDecayRate, i);
      const points = last5[i] === 'W' ? 3 : last5[i] === 'D' ? 1 : 0;
      weightedFormPoints += points * weight;
      totalWeight += 3 * weight;
    }

    const formRatio = totalWeight > 0 ? weightedFormPoints / totalWeight : 0.5;
    const formScore = Number((0.88 + formRatio * 0.27).toFixed(3));

    const totalGoalsScored = homeGoalsScored + awayGoalsScored;
    const totalGoalsConceded = homeGoalsConceded + awayGoalsConceded;
    const matchesPlayed = formattedRecent.length;

    return {
      teamName,
      homeAttack: Number(Math.max(0.4, Math.min(2.5, homeAttack)).toFixed(3)),
      homeDefense: Number(Math.max(0.4, Math.min(2.5, homeDefense)).toFixed(3)),
      awayAttack: Number(Math.max(0.4, Math.min(2.5, awayAttack)).toFixed(3)),
      awayDefense: Number(Math.max(0.4, Math.min(2.5, awayDefense)).toFixed(3)),
      recentForm: formList.slice(0, 5),
      formScore,
      matchesPlayed,
      goalsScored: totalGoalsScored,
      goalsConceded: totalGoalsConceded,
      avgGoalsScored: matchesPlayed > 0 ? Number((totalGoalsScored / matchesPlayed).toFixed(2)) : 0,
      avgGoalsConceded: matchesPlayed > 0 ? Number((totalGoalsConceded / matchesPlayed).toFixed(2)) : 0,
      recentMatches: formattedRecent,
    };
  }

  public static computeHeadToHead(
    homeTeam: string,
    awayTeam: string,
    allMatches: HistoricalMatch[],
    competitionContext?: CompetitionContext | string | null
  ): HeadToHeadMeasurement {
    const twoYearsAgoTime = Date.now() - (730 * 24 * 60 * 60 * 1000);
    const homeCohort = resolveTeamCohort(homeTeam, competitionContext);
    const awayCohort = resolveTeamCohort(awayTeam, competitionContext);

    const h2hMatches = getTeamHistoricalMatches(homeTeam, allMatches, competitionContext)
      .filter((m) => {
        const alignment = resolveFixtureAlignment(homeTeam, awayTeam, m.homeTeam, m.awayTeam);
        if (!alignment.matched) return false;
        const mHome = alignment.isHomeFixture ? m.homeTeam : m.awayTeam;
        const mAway = alignment.isHomeFixture ? m.awayTeam : m.homeTeam;
        const mComp: CompetitionContext = { div: m.div, leagueName: m.leagueName };
        if (
          resolveTeamCohort(mHome, mComp) !== homeCohort ||
          resolveTeamCohort(mAway, mComp) !== awayCohort
        ) {
          return false;
        }
        if (!m.matchDate) return true;
        const mTime = new Date(m.matchDate).getTime();
        return isNaN(mTime) || mTime >= twoYearsAgoTime;
      })
      .sort((a, b) => normalizeDateStr(b.matchDate).localeCompare(normalizeDateStr(a.matchDate)));

    let homeWins = 0;
    let draws = 0;
    let awayWins = 0;
    let homeGoalsTotal = 0;
    let awayGoalsTotal = 0;
    let weightedWinDiff = 0;
    let weightedGoalDiff = 0;
    let weightTotal = 0;
    const nowMs = Date.now();
    const recentH2H: HeadToHeadMatchRecord[] = [];

    for (const m of h2hMatches) {
      const { isHomeFixture } = resolveFixtureAlignment(homeTeam, awayTeam, m.homeTeam, m.awayTeam);
      const hGoals = isHomeFixture ? m.fthg : m.ftag;
      const aGoals = isHomeFixture ? m.ftag : m.fthg;
      homeGoalsTotal += hGoals;
      awayGoalsTotal += aGoals;

      if (hGoals > aGoals) homeWins++;
      else if (aGoals > hGoals) awayWins++;
      else draws++;

      const dMs = this.getDateMs(m.matchDate);
      const ageYears = dMs > 0 ? Math.max(0, (nowMs - dMs) / (365 * 86400000)) : 1.0;
      const wt = Math.exp(-ageYears * 0.45);
      weightedWinDiff += (hGoals > aGoals ? 1 : aGoals > hGoals ? -1 : 0) * wt;
      weightedGoalDiff += (hGoals - aGoals) * wt;
      weightTotal += wt;

      if (recentH2H.length < 5) {
        recentH2H.push({
          date: normalizeDateStr(m.matchDate),
          homeTeam: m.homeTeam,
          awayTeam: m.awayTeam,
          score: `${m.fthg}-${m.ftag}`,
          winner: m.fthg > m.ftag ? 'HOME' : m.ftag > m.fthg ? 'AWAY' : 'DRAW',
          competition: m.div,
        });
      }
    }

    const matchesCount = h2hMatches.length;
    const homeGoalsAvg = matchesCount > 0 ? Number((homeGoalsTotal / matchesCount).toFixed(2)) : 0;
    const awayGoalsAvg = matchesCount > 0 ? Number((awayGoalsTotal / matchesCount).toFixed(2)) : 0;

    let h2hMultiplierHome = 1.0;
    let h2hMultiplierAway = 1.0;

    if (matchesCount > 0 && weightTotal > 0) {
      const swing = (weightedWinDiff / weightTotal) * 0.04 + (weightedGoalDiff / weightTotal) * 0.02;
      h2hMultiplierHome = Number(Math.max(0.94, Math.min(1.06, 1.0 + swing)).toFixed(3));
      h2hMultiplierAway = Number(Math.max(0.94, Math.min(1.06, 1.0 - swing)).toFixed(3));
    }

    return {
      matchesCount,
      homeWins,
      draws,
      awayWins,
      homeGoalsAvg,
      awayGoalsAvg,
      h2hMultiplierHome,
      h2hMultiplierAway,
      recentH2H,
    };
  }
}
