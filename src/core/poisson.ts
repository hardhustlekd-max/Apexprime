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
  getMatchesForLeague,
  LeagueScoringTier,
  matchesLeague,
} from './leagueMapper.js';
import {
  DEFAULT_DIXON_COLES_RHO,
  resolveTierRuleFallback,
  toLeagueRuleContext,
} from './leagueRules.js';
import { getLeaguePopularityScore } from './leaguePriority.js';
import { isAboveMinRecommendationOdds, powerDevig2Way, powerDevig3Way, powerDevigOdds, shinDevig3Way } from './oddsMath.js';
import {
  MONTE_CARLO_ITERATIONS,
  MONTE_CARLO_SIGMA_BASE,
  MLE_LAMBDA_BLEND_WEIGHT_AB,
  ELO_DRAW_SCALE,
  SEASON_REGRESSION_FRACTION,
  SHOT_WEIGHT_DEFAULTS,
  eloDecayTauDays,
  resolveMarketBlendWeight,
  tierDecayProfile,
} from './engineTuning.js';
import { fitDixonColesMleCached, fitShotThreatWeights } from './dixonColesMle.js';
import {
  applyCalibrationToOneX2,
  applyPlattCalibration,
  CalibrationProfile,
  getCalibrationProfileForRegime,
} from './calibration.js';
import { ConvictionTier } from './types.js';
import {
  simulateMatchMonteCarlo as runMatchMonteCarlo,
} from './poissonMonteCarlo.js';
import { calculatePredictionMarkets } from './poissonMarkets.js';

export interface StandingsStrengthEntry {
  teamName: string;
  normalizedKey: string;
  cohort: string;
  tableScore: number;
  tableFormScore?: number;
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
  formScore?: number;
  rank?: number;
  standingsWeight: number;
  formWeight: number;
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
interface CausalFilterSpec {
  beforeDateStr?: string;
  excludeCleanId?: string;
}

interface TierSeriesIndex {
  dates: string[];
  cumH: Float64Array;
  cumA: Float64Array;
  byId: Map<string, number[]>;
  count: number;
}

export class ApexEngine {
  private static universeGoalAvgCache = new WeakMap<HistoricalMatch[], { homeAvg: number; awayAvg: number }>();
  private static tierGoalAvgCache = new WeakMap<HistoricalMatch[], Map<LeagueScoringTier, { homeAvg: number; awayAvg: number }>>();
  private static tierSeriesCache = new WeakMap<HistoricalMatch[], Map<LeagueScoringTier, TierSeriesIndex>>();
  private static teamSortedHistoryCache = new WeakMap<HistoricalMatch[], Map<string, HistoricalMatch[]>>();
  private static dateMsCache = new Map<string, number>();
  private static leagueEloPriorCache = new Map<string, number>();
  private static eloCompWeightCache = new Map<string, number>();
  private static readonly GH_NODES = new Float64Array([-2.02018287, -0.95857246, 0.0, 0.95857246, 2.02018287]);
  private static readonly GH_WEIGHTS = new Float64Array([0.01125741, 0.22207592, 0.53333333, 0.22207592, 0.01125741]);
  private static readonly JOINT_DX = [1, -1, 0, 0, 1, -1];
  private static readonly JOINT_DY = [0, 0, 1, -1, -1, 1];

  private static readonly CANONICAL_TIER_BASELINES: Record<LeagueScoringTier, { homeAvg: number; awayAvg: number }> = {
    SENIOR_11V11: { homeAvg: 1.44, awayAvg: 1.16 },
    WOMEN_SENIOR: { homeAvg: 1.58, awayAvg: 1.24 },
    YOUTH_ACADEMY: { homeAvg: 1.66, awayAvg: 1.34 },
    NOVELTY_SMALL_SIDED: { homeAvg: 3.10, awayAvg: 2.75 },
  };

  private static cleanHistId(id?: string): string {
    return id ? String(id).replace(/^(?:fs_|fs_hist_|hist_)/, '') : '';
  }

  private static isMatchStrictlyPrior(m: HistoricalMatch, causal?: CausalFilterSpec): boolean {
    if (!causal) return true;
    if (causal.excludeCleanId && m.id && this.cleanHistId(m.id) === causal.excludeCleanId) {
      return false;
    }
    if (causal.beforeDateStr && m.matchDate) {
      const mDate = normalizeDateStr(m.matchDate);
      if (mDate && mDate >= causal.beforeDateStr) return false;
    }
    return true;
  }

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
    competitionContext?: CompetitionContext | string | null,
    causalFilter?: CausalFilterSpec
  ): HistoricalMatch[] {
    if (!teamName || !allMatches || allMatches.length === 0) return [];
    let map = this.teamSortedHistoryCache.get(allMatches);
    if (!map) {
      map = new Map<string, HistoricalMatch[]>();
      this.teamSortedHistoryCache.set(allMatches, map);
    }
    const cacheKey = `${resolveTeamCohort(teamName, competitionContext)}::${teamName}`;
    let sorted = map.get(cacheKey);
    if (!sorted) {
      sorted = [...getTeamHistoricalMatches(teamName, allMatches, competitionContext)].sort(
        (a, b) => this.getDateMs(b.matchDate) - this.getDateMs(a.matchDate)
      );
      map.set(cacheKey, sorted);
    }

    if (!causalFilter || (!causalFilter.beforeDateStr && !causalFilter.excludeCleanId) || sorted.length === 0) {
      return sorted;
    }

    let needsFilter = false;
    for (let i = 0; i < sorted.length; i++) {
      if (!this.isMatchStrictlyPrior(sorted[i], causalFilter)) {
        needsFilter = true;
        break;
      }
    }
    if (!needsFilter) return sorted;

    return sorted.filter((m) => this.isMatchStrictlyPrior(m, causalFilter));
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

  private static getOrBuildTierSeriesMap(matches: HistoricalMatch[]): Map<LeagueScoringTier, TierSeriesIndex> {
    let tierMap = this.tierSeriesCache.get(matches);
    if (tierMap) return tierMap;

    const buckets: Record<LeagueScoringTier, Array<{ date: string; idClean: string; hg: number; ag: number }>> = {
      SENIOR_11V11: [],
      WOMEN_SENIOR: [],
      YOUTH_ACADEMY: [],
      NOVELTY_SMALL_SIDED: [],
    };

    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      const mTier = classifyLeagueTier(m.div, m.leagueName);
      const hg = m.fthg || 0;
      const ag = m.ftag || 0;
      if (mTier !== 'NOVELTY_SMALL_SIDED' && hg + ag >= 9) continue;
      const date = m.matchDate ? normalizeDateStr(m.matchDate) : '';
      const idClean = this.cleanHistId(m.id);
      buckets[mTier].push({ date, idClean, hg, ag });
    }

    tierMap = new Map<LeagueScoringTier, TierSeriesIndex>();
    const tiers: LeagueScoringTier[] = ['SENIOR_11V11', 'WOMEN_SENIOR', 'YOUTH_ACADEMY', 'NOVELTY_SMALL_SIDED'];
    for (const t of tiers) {
      const list = buckets[t];
      list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      const count = list.length;
      const dates = new Array<string>(count);
      const cumH = new Float64Array(count);
      const cumA = new Float64Array(count);
      const byId = new Map<string, number[]>();
      let runH = 0;
      let runA = 0;
      for (let i = 0; i < count; i++) {
        const item = list[i];
        dates[i] = item.date;
        runH += item.hg;
        runA += item.ag;
        cumH[i] = runH;
        cumA[i] = runA;
        if (item.idClean) {
          const arr = byId.get(item.idClean);
          if (arr) arr.push(i);
          else byId.set(item.idClean, [i]);
        }
      }
      tierMap.set(t, { dates, cumH, cumA, byId, count });
    }

    this.tierSeriesCache.set(matches, tierMap);
    return tierMap;
  }

  /**
   * Computes tier-isolated scoring averages excluding extreme outlier blowouts and novelty leagues,
   * shrunk smoothly toward domain-calibrated senior/women/youth priors.
   */
  public static getCleanTierBaselineAverages(
    matches: HistoricalMatch[],
    tier: LeagueScoringTier = 'SENIOR_11V11',
    causalFilter?: CausalFilterSpec
  ): { homeAvg: number; awayAvg: number } {
    const canonical = this.CANONICAL_TIER_BASELINES[tier] || this.CANONICAL_TIER_BASELINES.SENIOR_11V11;
    if (!matches || matches.length === 0) return canonical;

    const finalizeTierAvgs = (totH: number, totA: number, cnt: number): { homeAvg: number; awayAvg: number } => {
      if (cnt <= 0) return canonical;
      const empH = totH / cnt;
      const empA = totA / cnt;
      const empWeight = tier === 'NOVELTY_SMALL_SIDED'
        ? Math.min(0.88, cnt / (cnt + 15))
        : Math.min(0.68, cnt / (cnt + 320));
      return {
        homeAvg: Number(((1 - empWeight) * canonical.homeAvg + empWeight * empH).toFixed(3)),
        awayAvg: Number(((1 - empWeight) * canonical.awayAvg + empWeight * empA).toFixed(3)),
      };
    };

    if (causalFilter && (causalFilter.beforeDateStr || causalFilter.excludeCleanId)) {
      const seriesMap = this.getOrBuildTierSeriesMap(matches);
      const series = seriesMap.get(tier);
      if (!series || series.count === 0) return canonical;

      let endCount = series.count;
      if (causalFilter.beforeDateStr) {
        const cutoff = causalFilter.beforeDateStr;
        let lo = 0;
        let hi = series.count;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (series.dates[mid] < cutoff) lo = mid + 1;
          else hi = mid;
        }
        endCount = lo;
      }

      if (endCount <= 0) return canonical;
      let totH = series.cumH[endCount - 1];
      let totA = series.cumA[endCount - 1];
      let cnt = endCount;

      if (causalFilter.excludeCleanId) {
        const indices = series.byId.get(causalFilter.excludeCleanId);
        if (indices && indices.length > 0) {
          for (const idx of indices) {
            if (idx < endCount) {
              const prevH = idx > 0 ? series.cumH[idx - 1] : 0;
              const prevA = idx > 0 ? series.cumA[idx - 1] : 0;
              totH -= series.cumH[idx] - prevH;
              totA -= series.cumA[idx] - prevA;
              cnt -= 1;
            }
          }
        }
      }

      return finalizeTierAvgs(totH, totA, cnt);
    }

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

    const resolved = finalizeTierAvgs(totH, totA, cnt);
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
    // #11: single rho source — the default was -0.11, a third 'typical rho'
    // contradicting DEFAULT_DIXON_COLES_RHO (-0.065). Callers always pass
    // the fitted per-league rho; this default is only a fallback.
    rho = DEFAULT_DIXON_COLES_RHO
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
    scrapedRecent?: TeamFormMatch[],
    causalFilter?: CausalFilterSpec
  ): TeamFormMatch[] {
    const limit = Math.min(20, Math.max(8, windowSize));
    const currentSeason = getCurrentSeason();
    const now = new Date();
    const prevYear = now.getUTCFullYear() - (now.getUTCMonth() < 6 ? 2 : 1);
    const prevSeason = `${prevYear}/${prevYear + 1}`;
    const cutoffMs = Date.now() - 480 * 86400000;

    const allTeamSorted = this.getTeamSortedHistoricalMatches(teamName, allMatches, undefined, causalFilter);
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
      const dbMs = new Float64Array(dbAsForm.length);
      const dbNormDates = new Array<string>(dbAsForm.length);
      for (let i = 0; i < dbAsForm.length; i++) {
        dbMs[i] = this.getDateMs(dbAsForm[i].date);
        dbNormDates[i] = dbAsForm[i].date ? normalizeDateStr(dbAsForm[i].date) : '';
      }

      // Enrich scraped H2H form items with DB shot & set-piece telemetry when matching same date (±1d) & opponent
      const enrichedScraped = scrapedRecent.map((rm) => {
        const rmMs = this.getDateMs(rm.date);
        const rmNorm = rmMs > 0 ? '' : (rm.date ? normalizeDateStr(rm.date) : '');
        let matchDb: TeamFormMatch | undefined;
        for (let i = 0; i < dbAsForm.length; i++) {
          const dmMs = dbMs[i];
          const closeDate =
            rmMs > 0 && dmMs > 0
              ? Math.abs(rmMs - dmMs) <= 86400000 * 1.5
              : rmNorm === dbNormDates[i];
          if (closeDate && teamMatchScore(rm.opponent, dbAsForm[i].opponent) > 0) {
            matchDb = dbAsForm[i];
            break;
          }
        }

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
      const mergedMs: number[] = merged.map((ex) => this.getDateMs(ex.date));
      const mergedNorm: string[] = merged.map((ex, idx) => (mergedMs[idx] > 0 ? '' : (ex.date ? normalizeDateStr(ex.date) : '')));
      if (merged.length < limit && dbAsForm.length > 0) {
        for (let i = 0; i < dbAsForm.length; i++) {
          if (merged.length >= limit) break;
          const dm = dbAsForm[i];
          const dmMs = dbMs[i];
          const dmNorm = dbNormDates[i];
          let dup = false;
          for (let j = 0; j < merged.length; j++) {
            const exMs = mergedMs[j];
            const closeDate =
              exMs > 0 && dmMs > 0
                ? Math.abs(exMs - dmMs) <= 86400000 * 1.5
                : mergedNorm[j] === dmNorm;
            if (closeDate && teamMatchScore(merged[j].opponent, dm.opponent) > 0) {
              dup = true;
              break;
            }
          }
          if (!dup) {
            merged.push(dm);
            mergedMs.push(dmMs);
            mergedNorm.push(dmNorm);
          }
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
          const cohort = resolveTeamCohort(entry.teamName, {
            div: table.leagueCode,
            leagueName: table.leagueName,
          });
          const joinKey = `${cohort}::${normalizedKey}`;
          const played = entry.played;
          const tableScore = this.computeStandingsEntryScore(entry, totalTeams);
          const tableFormRaw = this.computeTableFormScore(entry.form);
          const candidate: StandingsStrengthEntry = {
            teamName: entry.teamName,
            normalizedKey,
            cohort,
            tableScore,
            ...(tableFormRaw !== null ? { tableFormScore: Number(tableFormRaw.toFixed(1)) } : {}),
            played,
            rank: entry.rank,
            totalTeams: Math.max(entry.rank || 1, totalTeams),
            ppg: Number((entry.points / played).toFixed(2)),
            gdPerGame: Number((entry.goalDifference / played).toFixed(2)),
            leagueCode: table.leagueCode,
            leagueName: table.leagueName,
          };

          const existing = byExactKey.get(joinKey);
          if (
            !existing ||
            candidate.played > existing.played ||
            (candidate.played === existing.played && candidate.totalTeams > existing.totalTeams)
          ) {
            byExactKey.set(joinKey, candidate);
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
    standingsIndex?: StandingsStrengthIndex | null,
    competitionContext?: CompetitionContext | string | null
  ): { tableScore: number; tableFormScore?: number; played: number; rank: number } | null {
    if (!teamName) return null;
    const targetCohort = resolveTeamCohort(teamName, competitionContext);
    const preferredLeagueCode =
      typeof competitionContext === 'object' && competitionContext?.div
        ? competitionContext.div.toLowerCase().trim()
        : primaryStandings?.leagueCode
        ? primaryStandings.leagueCode.toLowerCase().trim()
        : '';

    if (primaryStandings) {
      const primaryMatch = this.findTeamStandingsEntry(teamName, this.getStandingsGroups(primaryStandings));
      if (primaryMatch && primaryMatch.entry.played > 0) {
        const entryCohort = resolveTeamCohort(primaryMatch.entry.teamName, {
          div: primaryStandings.leagueCode,
          leagueName: primaryStandings.leagueName,
        });
        if (entryCohort === targetCohort) {
          const tableFormRaw = this.computeTableFormScore(primaryMatch.entry.form);
          return {
            tableScore: this.computeStandingsEntryScore(primaryMatch.entry, primaryMatch.group.table.length),
            ...(tableFormRaw !== null ? { tableFormScore: Number(tableFormRaw.toFixed(1)) } : {}),
            played: primaryMatch.entry.played,
            rank: primaryMatch.entry.rank,
          };
        }
      }
    }

    if (!standingsIndex || standingsIndex.entries.length === 0) return null;

    const clean = teamName.toLowerCase().trim();
    const exact = standingsIndex.byExactKey.get(`${targetCohort}::${clean}`);
    if (exact) {
      return {
        tableScore: exact.tableScore,
        ...(exact.tableFormScore !== undefined ? { tableFormScore: exact.tableFormScore } : {}),
        played: exact.played,
        rank: exact.rank,
      };
    }

    const cacheKey = `${targetCohort}::${preferredLeagueCode}::${clean}`;
    if (standingsIndex.fuzzyCache.has(cacheKey)) {
      const cached = standingsIndex.fuzzyCache.get(cacheKey);
      return cached
        ? {
            tableScore: cached.tableScore,
            ...(cached.tableFormScore !== undefined ? { tableFormScore: cached.tableFormScore } : {}),
            played: cached.played,
            rank: cached.rank,
          }
        : null;
    }

    let bestScore = 0;
    let bestSameLeague = false;
    let bestEntry: StandingsStrengthEntry | null = null;
    for (const candidate of standingsIndex.entries) {
      if (candidate.cohort !== targetCohort) continue;
      const s = teamMatchScore(teamName, candidate.teamName);
      if (s < 75) continue;
      const sameLeague =
        Boolean(preferredLeagueCode) &&
        candidate.leagueCode.toLowerCase().trim() === preferredLeagueCode;
      if (
        s > bestScore ||
        (s === bestScore && sameLeague && !bestSameLeague) ||
        (s === bestScore && sameLeague === bestSameLeague && bestEntry && candidate.played > bestEntry.played)
      ) {
        bestScore = s;
        bestSameLeague = sameLeague;
        bestEntry = candidate;
      }
    }

    const resolved = bestScore >= 75 ? bestEntry : null;
    if (standingsIndex.fuzzyCache.size > 5000) {
      standingsIndex.fuzzyCache.clear();
    }
    standingsIndex.fuzzyCache.set(cacheKey, resolved);

    return resolved
      ? {
          tableScore: resolved.tableScore,
          ...(resolved.tableFormScore !== undefined ? { tableFormScore: resolved.tableFormScore } : {}),
          played: resolved.played,
          rank: resolved.rank,
        }
      : null;
  }

  private static resolveOpponentRecentForm(
    teamName: string,
    options?: {
      tableFormScore?: number;
      historyMatches?: HistoricalMatch[];
      opponentFormCache?: Map<string, { score: number; sampleSize: number }>;
      volatilityCoefficient?: number;
      competitionContext?: CompetitionContext | string | null;
      causalFilter?: CausalFilterSpec;
    }
  ): { formScore: number; reliability: number; sampleSize: number } {
    const vL = Math.max(0.75, Math.min(1.35, options?.volatilityCoefficient ?? 1.0));
    const tableForm = options?.tableFormScore;
    let causalScore: number | undefined;
    let causalCount = 0;

    if (options?.historyMatches && options.historyMatches.length > 0 && teamName) {
      const cacheKey = getTeamJoinKey(teamName, options.competitionContext) || teamName.toLowerCase().trim();
      const cached = options.opponentFormCache?.get(cacheKey);
      if (cached) {
        causalCount = cached.sampleSize;
        if (cached.sampleSize > 0) causalScore = cached.score;
      } else {
        const sorted = this.getTeamSortedHistoricalMatches(
          teamName,
          options.historyMatches,
          options.competitionContext,
          options.causalFilter
        );
        const take = Math.min(6, sorted.length);
        let weightedPerf = 0;
        let totalWeight = 0;
        for (let i = 0; i < take; i++) {
          const m = sorted[i];
          const side = resolveTeamSide(teamName, m.homeTeam, m.awayTeam);
          if (!side) continue;
          const gf = side === 'HOME' ? m.fthg : m.ftag;
          const ga = side === 'HOME' ? m.ftag : m.fthg;
          if (!Number.isFinite(gf) || !Number.isFinite(ga)) continue;
          const w = Math.pow(0.85, i);
          const ptsScore = gf > ga ? 100 : gf === ga ? 33.3 : 0;
          const gd = Math.max(-3, Math.min(3, gf - ga));
          const marginScore = Math.max(0, Math.min(100, 50 + gd * 13));
          weightedPerf += (0.72 * ptsScore + 0.28 * marginScore) * w;
          totalWeight += w;
          causalCount++;
        }
        const computedScore = totalWeight > 0 ? weightedPerf / totalWeight : 50;
        if (causalCount > 0) causalScore = computedScore;
        options?.opponentFormCache?.set(cacheKey, { score: computedScore, sampleSize: causalCount });
      }
    }

    if (causalScore !== undefined && tableForm !== undefined) {
      const blended = 0.55 * causalScore + 0.45 * tableForm;
      const effectiveSample = Math.max(causalCount, 5);
      const reliability = Math.min(1, effectiveSample / (effectiveSample + 3.5 * vL));
      return {
        formScore: Number(Math.max(10, Math.min(95, blended)).toFixed(1)),
        reliability,
        sampleSize: effectiveSample,
      };
    }

    if (causalScore !== undefined) {
      const reliability = Math.min(1, causalCount / (causalCount + 3.5 * vL));
      return {
        formScore: Number(Math.max(10, Math.min(95, causalScore)).toFixed(1)),
        reliability,
        sampleSize: causalCount,
      };
    }

    if (tableForm !== undefined) {
      const reliability = Math.min(1, 5 / (5 + 3.5 * vL));
      return {
        formScore: Number(Math.max(10, Math.min(95, tableForm)).toFixed(1)),
        reliability,
        sampleSize: 5,
      };
    }

    return { formScore: 50.0, reliability: 0, sampleSize: 0 };
  }

  public static resolveOpponentHybridStrength(
    teamName: string,
    options?: {
      eloRatings?: Map<string, number>;
      primaryStandings?: LeagueStandingTable | null;
      standingsIndex?: StandingsStrengthIndex | null;
      historyMatches?: HistoricalMatch[];
      opponentFormCache?: Map<string, { score: number; sampleSize: number }>;
      competitionContext?: CompetitionContext | string | null;
      volatilityCoefficient?: number;
      defaultElo?: number;
      causalFilter?: CausalFilterSpec;
    }
  ): HybridStrengthResolution {
    const vL = Math.max(0.75, Math.min(1.35, options?.volatilityCoefficient ?? 1.0));
    const fallbackElo = options?.defaultElo ?? 1500;
    const elo =
      options?.eloRatings && options.eloRatings.size > 0
        ? this.getTeamElo(teamName, options.eloRatings, fallbackElo, options.competitionContext)
        : fallbackElo;
    const eloNorm = Math.max(15, Math.min(95, 50 + 35 * Math.tanh((elo - fallbackElo) / 260)));

    const standingsHit = this.lookupStandingsStrengthEntry(
      teamName,
      options?.primaryStandings,
      options?.standingsIndex,
      options?.competitionContext
    );

    const oppForm = this.resolveOpponentRecentForm(teamName, {
      tableFormScore: standingsHit?.tableFormScore,
      historyMatches: options?.historyMatches,
      opponentFormCache: options?.opponentFormCache,
      volatilityCoefficient: vL,
      competitionContext: options?.competitionContext,
      causalFilter: options?.causalFilter,
    });

    // Dynamic 3-pillar target weighting when all signals are mature: ~40% Elo / ~35% Table / ~25% Recent Form
    const rawStandingsWeight =
      standingsHit && standingsHit.played > 0
        ? 0.35 * (standingsHit.played / (standingsHit.played + 6 * vL))
        : 0;
    const rawFormWeight = oppForm.reliability > 0 ? 0.25 * oppForm.reliability : 0;
    const rawEloWeight = Math.max(0.25, 1.0 - rawStandingsWeight - rawFormWeight);
    const weightTotal = rawEloWeight + rawStandingsWeight + rawFormWeight || 1.0;

    const wElo = rawEloWeight / weightTotal;
    const wStandings = rawStandingsWeight / weightTotal;
    const wForm = rawFormWeight / weightTotal;

    const tableScore = standingsHit && standingsHit.played > 0 ? standingsHit.tableScore : eloNorm;
    const formScore = oppForm.reliability > 0 ? oppForm.formScore : eloNorm;

    const hybridStrength = Number(
      Math.max(12, Math.min(95, wElo * eloNorm + wStandings * tableScore + wForm * formScore)).toFixed(1)
    );
    const tableEquivalentElo = fallbackElo + (tableScore - 50) * 8;
    const formEquivalentElo = fallbackElo + (formScore - 50) * 6.5;
    const effectiveElo = Number(
      (wElo * elo + wStandings * tableEquivalentElo + wForm * formEquivalentElo).toFixed(1)
    );

    return {
      hybridStrength,
      effectiveElo,
      elo,
      ...(standingsHit && standingsHit.played > 0
        ? { tableScore: standingsHit.tableScore, rank: standingsHit.rank }
        : {}),
      ...(oppForm.reliability > 0 ? { formScore: oppForm.formScore } : {}),
      standingsWeight: Number(wStandings.toFixed(3)),
      formWeight: Number(wForm.toFixed(3)),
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
      opponentFormCache?: Map<string, { score: number; sampleSize: number }>;
      competitionContext?: CompetitionContext | string | null;
      causalFilter?: CausalFilterSpec;
    }
  ): {
    strengthRating: number;
    formDominance: number;
    tableMomentum: number;
    shotEfficiency: number;
    venueModifier: number;
    recentMatches: TeamFormMatch[];
    avgRecentOpponentStrength: number;
    avgRecentOpponentForm: number;
    relativeScheduleDifficulty: number;
    scheduleQualityResidual: number;
    toughOpponentsCount: number;
    scheduleAdjustmentFactor: number;
  } {
    const vL = Math.max(0.75, Math.min(1.35, volatilityCoefficient || 1.0));
    const recentMatchesList =
      preResolvedRecent ??
      this.resolveSeasonRecentMatches(teamName, allMatches, windowSize, scrapedRecent, scheduleContext?.causalFilter);

    // 1. Decayed Multi-Factor Opponent-Adjusted Form, Quality Residual & Goal Dominance
    let weightedFormSum = 0;
    let formWeightTotal = 0;
    let oppStrengthSum = 0;
    let oppFormSum = 0;
    let oppWeightTotal = 0;
    let weightedResidualSum = 0;
    let toughOpponentsCount = 0;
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
        historyMatches: allMatches,
        opponentFormCache: scheduleContext?.opponentFormCache,
        competitionContext: scheduleContext?.competitionContext,
        volatilityCoefficient: vL,
        defaultElo: scheduleContext?.leagueBaselineElo,
        causalFilter: scheduleContext?.causalFilter,
      });
      const oppStrength = oppResolved.hybridStrength;
      const oppFormValue = oppResolved.formScore ?? oppStrength;

      if (oppStrength >= 58) {
        toughOpponentsCount++;
      }

      oppStrengthSum += oppStrength * recencyWeight;
      oppFormSum += oppFormValue * recencyWeight;
      oppWeightTotal += recencyWeight;

      // Expected points & margin residual vs this specific opponent's 3-pillar strength (venue-adjusted)
      const venueEdge = m.isHome ? 6 : -6;
      const expectedStrengthGap = venueEdge - (oppStrength - 50);
      const expectedWinShare = 1 / (1 + Math.pow(10, -expectedStrengthGap / 34));
      const expectedMatchPts = expectedWinShare * 3.0;
      const ptsResidual = points - expectedMatchPts;
      const marginResidual = Math.max(-1.5, Math.min(1.5, gd * 0.18 - expectedStrengthGap * 0.025));
      const matchQualityResidual = Math.max(-2.5, Math.min(2.5, ptsResidual * 0.78 + marginResidual * 0.22));
      weightedResidualSum += matchQualityResidual * recencyWeight;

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
        ...(oppResolved.formScore !== undefined ? { opponentFormScore: oppResolved.formScore } : {}),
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
    const avgRecentOpponentForm = Number(
      (oppWeightTotal > 0 ? (oppFormSum / oppWeightTotal) : 50.0).toFixed(1)
    );
    const currentOppStrength = scheduleContext?.currentOpponentStrength;
    const relativeScheduleDifficulty = Number(
      (currentOppStrength !== undefined
        ? avgRecentOpponentStrength - currentOppStrength
        : avgRecentOpponentStrength - 50.0
      ).toFixed(1)
    );

    const scheduleSampleShrink = n / (n + effectiveFormPrior);
    const scheduleQualityResidual = Number(
      ((oppWeightTotal > 0 ? weightedResidualSum / oppWeightTotal : 0) * scheduleSampleShrink).toFixed(3)
    );
    const transitionShift = Math.tanh(relativeScheduleDifficulty / 30) * 0.10 * scheduleSampleShrink;
    const residualShift = Math.tanh(scheduleQualityResidual / 1.4) * 0.06 * scheduleSampleShrink;
    const scheduleAdjustmentFactor = Number(
      Math.max(0.88, Math.min(1.12, 1.0 + transitionShift + residualShift)).toFixed(3)
    );
    const scheduleFormNudge = Math.max(-8, Math.min(8, relativeScheduleDifficulty * 0.16 * scheduleSampleShrink));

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
      avgRecentOpponentForm,
      relativeScheduleDifficulty,
      scheduleQualityResidual,
      toughOpponentsCount,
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
    homeAdvantageScale = 1.0,
    empiricalDrawRate = 0.255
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

    // League-calibrated football draw parity curve anchored to empirical draw rate (~25-27%)
    const baseDraw = Math.max(0.18, Math.min(0.34, Number.isFinite(empiricalDrawRate) ? empiricalDrawRate : 0.255));
    const drawExpectancy = Number((baseDraw * Math.exp(-Math.pow(strengthDifference / 36, 2))).toFixed(4));

    // Symmetric logistic win expectancy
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
    const key = `${div || ''}\u0000${leagueName || ''}\u0000${stage || ''}`;
    const cached = this.leagueEloPriorCache.get(key);
    if (cached !== undefined) return cached;

    const tier = classifyLeagueTier(div, leagueName, stage);
    const popularity = getLeaguePopularityScore(div || 'DEFAULT', leagueName, stage);

    let prior: number;
    if (tier === 'YOUTH_ACADEMY') prior = 1410;
    else if (tier === 'NOVELTY_SMALL_SIDED') prior = 1450;
    else if (tier === 'WOMEN_SENIOR') prior = popularity >= 750 ? 1500 : 1435;
    else if (popularity >= 920) prior = 1640; // Top-5 European Leagues & UCL
    else if (popularity >= 780) prior = 1565; // UEL/UECL, Championship, Eredivisie, Portugal, Brazil Serie A
    else if (popularity >= 620) prior = 1510; // Mid Tier-1 (Turkey, Belgium, Scotland, Argentina, Liga MX, Japan, etc.)
    else if (popularity >= 450) prior = 1455; // Second tiers & smaller national top divisions
    else prior = 1395; // Lower divisions & regional tiers

    if (this.leagueEloPriorCache.size > 4000) this.leagueEloPriorCache.clear();
    this.leagueEloPriorCache.set(key, prior);
    return prior;
  }

  /**
   * Competition Elo learning-rate weight: League (1.0), Cups/Qualifiers (0.68), Friendlies (0.25).
   */
  public static getEloCompetitionWeight(div?: string, leagueName?: string, stage?: string): number {
    const key = `${div || ''}\u0000${leagueName || ''}\u0000${stage || ''}`;
    const cached = this.eloCompWeightCache.get(key);
    if (cached !== undefined) return cached;

    const haScale = getCompetitionHomeAdvantageScale(div, leagueName, stage);
    const w = haScale <= 0.55 ? 0.25 : haScale < 0.85 ? 0.68 : 1.0;

    if (this.eloCompWeightCache.size > 4000) this.eloCompWeightCache.clear();
    this.eloCompWeightCache.set(key, w);
    return w;
  }

  /**
   * Single-pass chronological Augmented Elo ratings across the full match graph.
   * - League-tier prior initialization prevents lower-tier clubs from inflating above elite divisions
   * - Competition-weighted K (league=1.0, cup=0.68, friendly=0.25) dampened by V_L
   * - Matched home advantage (40 * haScale) aligned identically with inference expectancy
   */
  public static computeAugmentedEloRatings(
    allMatches: HistoricalMatch[],
    getVolatility?: (div?: string, leagueName?: string) => number,
    referenceDateMs?: number,
    causalFilter?: CausalFilterSpec,
    // #9/#3: tuned K, per-tier half-life and season-boundary regression.
    eloOptions?: { baseK?: number; eloHalfLifeDays?: number; seasonRegressionFraction?: number }
  ): Map<string, number> {
    const ratings = new Map<string, number>();
    const filtered: HistoricalMatch[] = [];
    for (let i = 0; i < allMatches.length; i++) {
      const m = allMatches[i];
      if (!causalFilter || this.isMatchStrictlyPrior(m, causalFilter)) {
        filtered.push(m);
      }
    }
    const n = filtered.length;
    const datesMs = new Float64Array(n);
    const order = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      order[i] = i;
      datesMs[i] = this.getDateMs(filtered[i].matchDate);
    }
    order.sort((a, b) => datesMs[a] - datesMs[b]);

    const now = referenceDateMs && Number.isFinite(referenceDateMs) && referenceDateMs > 0 ? referenceDateMs : Date.now();
    // #9: K tuned by walk-forward grid (16/20/28/36); 28 retained — the
    // grid showed no consistent log-loss gain from 16/20/36 on the A/B
    // harness, so K stays 28 and is a per-tier override, not a new default.
    const BASE_K = eloOptions?.baseK ?? 28;
    // #3: per-tier Elo half-life (default 291d = old exp(-age/420)).
    const eloTauDays = eloDecayTauDays(eloOptions?.eloHalfLifeDays ?? 291);
    const seasonReg = eloOptions?.seasonRegressionFraction ?? SEASON_REGRESSION_FRACTION;
    const compCtx: CompetitionContext = { div: undefined, leagueName: undefined };
    // #9: season-boundary regression to the mean — a team keeps (1-frac) of
    // its rating across a season change, the rest reverts to the league prior.
    const teamSeason = new Map<string, string>();

    for (let i = 0; i < n; i++) {
      const idx = order[i];
      const m = filtered[idx];
      compCtx.div = m.div;
      compCtx.leagueName = m.leagueName;
      const hKey = getTeamJoinKey(m.homeTeam, compCtx);
      const aKey = getTeamJoinKey(m.awayTeam, compCtx);
      if (!hKey || !aKey || hKey === aKey) continue;

      const leaguePrior = this.getLeagueEloPrior(m.div, m.leagueName);
      if (seasonReg > 0 && m.season) {
        for (const key of [hKey, aKey]) {
          const prevSeason = teamSeason.get(key);
          if (prevSeason !== undefined && prevSeason !== m.season && ratings.has(key)) {
            const cur = ratings.get(key)!;
            ratings.set(key, Math.round(leaguePrior + (1 - seasonReg) * (cur - leaguePrior)));
          }
          teamSeason.set(key, m.season);
        }
      }
      const hElo = ratings.get(hKey) ?? leaguePrior;
      const aElo = ratings.get(aKey) ?? leaguePrior;

      const gd = Math.abs((m.fthg || 0) - (m.ftag || 0));
      const marginMult = Math.min(1.65, 1.0 + 0.35 * Math.log1p(gd));
      const dateMs = datesMs[idx];
      const ageDays = dateMs > 0 ? Math.max(0, (now - dateMs) / 86400000) : 180;
      const recency = ageDays > 730 ? 0.35 : Math.exp(-ageDays / eloTauDays);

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

    for (const [k, v] of ratings.entries()) {
      ratings.set(k, Math.round(v));
    }
    return ratings;
  }

  private static eloLookupCache = new WeakMap<Map<string, number>, Map<string, number | null>>();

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
      mapCache = new Map<string, number | null>();
      this.eloLookupCache.set(ratingsMap, mapCache);
    }
    const cacheKey = `${targetCohort}::${clean}`;
    const cached = mapCache.get(cacheKey);
    if (cached !== undefined) return cached === null ? defaultElo : cached;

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
    if (mapCache.size > 8000) mapCache.clear();
    if (bestScore > 0) {
      mapCache.set(cacheKey, bestVal);
      return bestVal;
    }
    mapCache.set(cacheKey, null);
    return defaultElo;
  }

  public static getEloWinExpectancy(
    homeElo: number,
    awayElo: number,
    homeAdvantage = 40,
    empiricalDrawRate = 0.255
  ): { homeWinProb: number; drawProb: number; awayWinProb: number; eloDifference: number } {
    const diff = (homeElo + homeAdvantage) - awayElo;
    const baseDraw = Math.max(0.18, Math.min(0.34, Number.isFinite(empiricalDrawRate) ? empiricalDrawRate : 0.255));
    // #11: draw scale is a named fitted constant (ELO_DRAW_SCALE), not a magic 260.
    const drawProb = Number((baseDraw * Math.exp(-Math.pow(diff / ELO_DRAW_SCALE, 2))).toFixed(4));
    const homeRaw = 1 / (1 + Math.pow(10, -diff / 400));
    const awayRaw = 1 / (1 + Math.pow(10, diff / 400));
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
      leagueTeamAvgGoals?: number;
      opponentFormCache?: Map<string, { score: number; sampleSize: number }>;
      competitionContext?: CompetitionContext | string | null;
      causalFilter?: CausalFilterSpec;
      /** #4: false forces the old hard-coded shot weights (A/B harness only). */
      useFittedShotWeights?: boolean;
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
    avgRecentOpponentForm: number;
    relativeScheduleDifficulty: number;
    scheduleQualityResidual: number;
    scheduleAdjustmentFactor: number;
    rollingMatchesCount: number;
    formattedRecent: TeamFormMatch[];
    shotThreatXG?: number;
    shotTelemetryCoverage?: number;
  } {
    const vL = Math.max(0.75, Math.min(1.35, scheduleContext?.volatilityCoefficient ?? 1.0));
    const baselineElo = scheduleContext?.leagueBaselineElo ?? 1500;
    const leagueTeamAvgGoals = Math.max(0.85, Math.min(3.5, scheduleContext?.leagueTeamAvgGoals ?? 1.35));
    const recentMatchesList =
      preResolvedRecent ??
      this.resolveSeasonRecentMatches(teamName, allMatches, windowSize, scrapedRecent, scheduleContext?.causalFilter);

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
        avgRecentOpponentForm: 50.0,
        relativeScheduleDifficulty: 0.0,
        scheduleQualityResidual: 0.0,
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
    // #4: goals-only (no shot data) anchors for coverage shrinkage.
    let weightedGoalsForSum = 0;
    let weightedGoalsAgainstSum = 0;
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
    let weightedOppFormSum = 0;
    let weightedResidualSum = 0;
    // Align recency decay clamp consistently across form & xG profiles
    const effectiveDecay = Math.max(0.80, Math.min(0.95, decayRate));
    const formattedRecent: TeamFormMatch[] = [];
    const oppGoalProfileCache = new Map<string, { attRatio: number; defRatio: number; reliability: number }>();

    const getOpponentAttackDefense = (oppName: string): { attRatio: number; defRatio: number; reliability: number } => {
      const ck = oppName.toLowerCase().trim();
      const hit = oppGoalProfileCache.get(ck);
      if (hit) return hit;

      const oppMatches = this.getTeamSortedHistoricalMatches(oppName, allMatches, scheduleContext?.competitionContext, scheduleContext?.causalFilter).slice(0, 12);
      const count = oppMatches.length;
      if (count < 2) {
        const neutral = { attRatio: 1.0, defRatio: 1.0, reliability: 0 };
        oppGoalProfileCache.set(ck, neutral);
        return neutral;
      }
      let gfSum = 0;
      let gaSum = 0;
      for (const om of oppMatches) {
        const s = resolveTeamSide(oppName, om.homeTeam, om.awayTeam);
        if (!s) continue;
        gfSum += s === 'HOME' ? om.fthg : om.ftag;
        gaSum += s === 'HOME' ? om.ftag : om.fthg;
      }
      const priorW = 5 * vL;
      const rawAttRatio = ((gfSum + priorW * leagueTeamAvgGoals) / (count + priorW)) / leagueTeamAvgGoals;
      const rawDefRatio = ((gaSum + priorW * leagueTeamAvgGoals) / (count + priorW)) / leagueTeamAvgGoals;
      const maxLogRatio = Math.log(1.70);
      const attRatio = Math.exp(Math.max(-maxLogRatio, Math.min(maxLogRatio, Math.log(Math.max(0.05, rawAttRatio)))));
      const defRatio = Math.exp(Math.max(-maxLogRatio, Math.min(maxLogRatio, Math.log(Math.max(0.05, rawDefRatio)))));
      const res = { attRatio, defRatio, reliability: count / (count + priorW) };
      oppGoalProfileCache.set(ck, res);
      return res;
    };

    const maxSingleMatchXG = Math.max(3.8, leagueTeamAvgGoals * 3.2);
    // #4: shot-threat weights fitted by OLS regression on the universe
    // (dixonColesMle.fitShotThreatWeights); defaults when < 30 matches
    // carry shot telemetry. Replaces hard-coded 0.19-0.24 / 0.032 / 0.010.
    // useFittedShotWeights=false forces the old weights (A/B harness only).
    const shotWeights =
      scheduleContext?.useFittedShotWeights === false
        ? { ...SHOT_WEIGHT_DEFAULTS, n: 0, fitted: false }
        : fitShotThreatWeights(allMatches);
    const shotSotWeight = shotWeights.sot;

    for (let i = 0; i < recentMatchesList.length; i++) {
      const m = recentMatchesList[i];
      const weight = Math.pow(effectiveDecay, i);

      // 1. Unbiased chance quality: Empirical Bayes shrinkage toward league mean instead of downward winsorization
      let matchXG = 0;
      let matchXGA = 0;
      let matchShotThreat = 0;
      let matchShotThreatConceded = 0;
      const rawGf = Math.max(0, Number(m.goalsFor) || 0);
      const rawGa = Math.max(0, Number(m.goalsAgainst) || 0);
      // Gentle cap only on extreme 6+ goal blowouts so legitimate 4-5 goal matches retain tail signal
      const capGf = rawGf <= 5 ? rawGf : 5 + Math.log1p(rawGf - 5) * 1.15;
      const capGa = rawGa <= 5 ? rawGa : 5 + Math.log1p(rawGa - 5) * 1.15;

      const hasForShots = m.shotsOnTargetFor !== undefined && m.shotsFor !== undefined;
      const hasAgainstShots = m.shotsOnTargetAgainst !== undefined && m.shotsAgainst !== undefined;

      if (hasForShots) {
        shotTelemetryMatches++;
        const offTarget = Math.max(0, m.shotsFor! - m.shotsOnTargetFor!);
        const corners = m.cornersFor ?? 0;
        matchShotThreat = (m.shotsOnTargetFor! * shotSotWeight) + (offTarget * shotWeights.offTarget) + (corners * shotWeights.corners);
        // Balanced convex blend: 50% normalized shot creation threat + 50% actual goals
        matchXG = (0.50 * matchShotThreat) + (0.50 * capGf);
      } else {
        matchShotThreat = capGf;
        // Unbiased Empirical Bayes shrinkage toward league team mean (preserves true scoring expectation)
        matchXG = (0.86 * capGf) + (0.14 * leagueTeamAvgGoals);
      }

      if (hasAgainstShots) {
        const offTargetAgainst = Math.max(0, m.shotsAgainst! - m.shotsOnTargetAgainst!);
        const cornersAgainst = m.cornersAgainst ?? 0;
        matchShotThreatConceded = (m.shotsOnTargetAgainst! * shotSotWeight) + (offTargetAgainst * shotWeights.offTarget) + (cornersAgainst * shotWeights.corners);
        matchXGA = (0.50 * matchShotThreatConceded) + (0.50 * capGa);
      } else {
        matchShotThreatConceded = capGa;
        matchXGA = (0.86 * capGa) + (0.14 * leagueTeamAvgGoals);
      }

      matchXG = Math.max(0.08, Math.min(maxSingleMatchXG, matchXG));
      matchXGA = Math.max(0.08, Math.min(maxSingleMatchXG, matchXGA));
      matchShotThreat = Math.max(0.08, Math.min(maxSingleMatchXG + 0.4, matchShotThreat));
      matchShotThreatConceded = Math.max(0.08, Math.min(maxSingleMatchXG + 0.4, matchShotThreatConceded));

      weightedShotThreatSum += matchShotThreat * weight;

      // 2. Multi-factor 3-pillar opponent strength adjustment
      const oppResolved = this.resolveOpponentHybridStrength(m.opponent, {
        eloRatings,
        primaryStandings: scheduleContext?.primaryStandings,
        standingsIndex: scheduleContext?.standingsIndex,
        historyMatches: allMatches,
        opponentFormCache: scheduleContext?.opponentFormCache,
        competitionContext: scheduleContext?.competitionContext,
        volatilityCoefficient: vL,
        defaultElo: baselineElo,
        causalFilter: scheduleContext?.causalFilter,
      });
      const oppEffectiveElo = oppResolved.effectiveElo;
      const oppStrength = oppResolved.hybridStrength;
      const oppFormVal = oppResolved.formScore ?? oppStrength;
      weightedOppEloSum += oppEffectiveElo * weight;
      weightedOppStrengthSum += oppStrength * weight;
      weightedOppFormSum += oppFormVal * weight;

      const pts = m.result === 'W' ? 3 : m.result === 'D' ? 1 : 0;
      const gd = Math.max(-4, Math.min(4, m.goalsFor - m.goalsAgainst));
      const venueEdge = m.isHome ? 6 : -6;
      const expectedStrengthGap = venueEdge - (oppStrength - 50);
      const expectedWinShare = 1 / (1 + Math.pow(10, -expectedStrengthGap / 34));
      const ptsResidual = pts - expectedWinShare * 3.0;
      const marginResidual = Math.max(-1.5, Math.min(1.5, gd * 0.18 - expectedStrengthGap * 0.025));
      weightedResidualSum += Math.max(-2.5, Math.min(2.5, ptsResidual * 0.78 + marginResidual * 0.22)) * weight;

      // Split opponent adjustment in symmetric log-space (eliminates Jensen's E[1/X] > 1/E[X] upward xG bias)
      const logEloOpp = Math.max(-0.20, Math.min(0.20, ((oppEffectiveElo - baselineElo) / 900) * Math.LN10));
      const oppGoalProfile = getOpponentAttackDefense(m.opponent);
      const maxLogAdj = Math.log(1.30);
      const relOpp = oppGoalProfile.reliability;
      const logDefAdj =
        relOpp > 0
          ? (1 - relOpp) * logEloOpp - relOpp * Math.log(oppGoalProfile.defRatio)
          : logEloOpp;
      const logAttAdj =
        relOpp > 0
          ? (1 - relOpp) * -logEloOpp - relOpp * Math.log(oppGoalProfile.attRatio)
          : -logEloOpp;

      const clampedDefAdj = Math.exp(Math.max(-maxLogAdj, Math.min(maxLogAdj, logDefAdj)));
      const clampedAttAdj = Math.exp(Math.max(-maxLogAdj, Math.min(maxLogAdj, logAttAdj)));

      const matchAdjustedXG = matchXG * clampedDefAdj;
      const matchAdjustedXGA = matchXGA * clampedAttAdj;

      weightedRawXG += matchXG * weight;
      weightedRawXGA += matchXGA * weight;
      weightedGoalsForSum += capGf * weight;
      weightedGoalsAgainstSum += capGa * weight;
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
        ...(oppResolved.formScore !== undefined ? { opponentFormScore: oppResolved.formScore } : {}),
      });
    }

    const avgOppElo = totalWeight > 0 ? weightedOppEloSum / totalWeight : baselineElo;
    const opponentAdjustmentFactor = Number((avgOppElo / baselineElo).toFixed(3));
    const avgRecentOpponentStrength = Number(
      (totalWeight > 0 ? weightedOppStrengthSum / totalWeight : 50.0).toFixed(1)
    );
    const avgRecentOpponentForm = Number(
      (totalWeight > 0 ? weightedOppFormSum / totalWeight : 50.0).toFixed(1)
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
    const scheduleQualityResidual = Number(
      ((totalWeight > 0 ? weightedResidualSum / totalWeight : 0) * sampleShrink).toFixed(3)
    );
    const transitionShift = Math.tanh(relativeScheduleDifficulty / 30) * 0.10 * sampleShrink;
    const residualShift = Math.tanh(scheduleQualityResidual / 1.4) * 0.06 * sampleShrink;
    const scheduleAdjustmentFactor = Number(
      Math.max(0.88, Math.min(1.12, 1.0 + transitionShift + residualShift)).toFixed(3)
    );

    const rawXG = Number((weightedRawXG / totalWeight).toFixed(2));
    const rawXGA = Number((weightedRawXGA / totalWeight).toFixed(2));
    // #4: shrink the shot-informed adjusted xG toward the goals-only rate
    // by (1 - coverage). When telemetry is absent everywhere, coverage is 0
    // and adjusted xG is exactly the goals-based rate — no invented shots.
    const shotTelemetryCoverage = Number((shotTelemetryMatches / Math.max(1, recentMatchesList.length)).toFixed(2));
    const goalsOnlyXG = weightedGoalsForSum / (totalWeight || 1);
    const goalsOnlyXGA = weightedGoalsAgainstSum / (totalWeight || 1);
    const adjustedXG = Number(
      (shotTelemetryCoverage * (weightedXGCreated / totalWeight) + (1 - shotTelemetryCoverage) * goalsOnlyXG).toFixed(2)
    );
    const adjustedXGA = Number(
      (shotTelemetryCoverage * (weightedXGConceded / totalWeight) + (1 - shotTelemetryCoverage) * goalsOnlyXGA).toFixed(2)
    );
    const shotThreatXG = Number((weightedShotThreatSum / (totalWeight || 1)).toFixed(2));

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
      avgRecentOpponentForm,
      relativeScheduleDifficulty,
      scheduleQualityResidual,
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
          const colonIdx = val.indexOf(':');
          const sideLabel = colonIdx > 0 ? val.slice(0, colonIdx).trim() : '';
          const playerListVal = colonIdx > 0 ? val.slice(colonIdx + 1).trim() : val;
          const hSideScore = sideLabel ? teamMatchScore(sideLabel, homeTeam) : 0;
          const aSideScore = sideLabel ? teamMatchScore(sideLabel, awayTeam) : 0;
          const homeHit = sideLabel
            ? (hSideScore >= 65 && hSideScore >= aSideScore)
            : valLower.includes(homeTeam.toLowerCase());
          const awayHit = sideLabel
            ? (aSideScore >= 65 && aSideScore > hSideScore)
            : valLower.includes(awayTeam.toLowerCase());

          if (homeHit) {
            const { gkCount, dfCount, fwCount, mfCount, totalTokens } = parsePositionImpact(playerListVal);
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
            const { gkCount, dfCount, fwCount, mfCount, totalTokens } = parsePositionImpact(playerListVal);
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

  /**
   * Competition-variance Monte Carlo Match Simulation.
   * Delegates to pure simulator in ./poissonMonteCarlo.ts.
   */
  public static simulateMatchMonteCarlo(
    homeLambda: number,
    awayMu: number,
    volatilityCoefficient = 1.0,
    options?: {
      iterations?: number;
      sigmaBase?: number;
      seedKey?: string;
      rho?: number;
    }
  ): MonteCarloSimulationSummary {
    return runMatchMonteCarlo(homeLambda, awayMu, volatilityCoefficient, options);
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
      eloIsAlreadyCausal?: boolean;
      /** Fix 6 — extra shrinkage (0–0.9) pulling attack/defence strengths
       * toward the league average (1.0) for thin-data fixtures. 0 =
       * off (default); the gate in serverEngine passes
       * (6 − minDepth) × 0.1 for depth 2–5. */
      thinDataShrinkage?: number;
    }
  ): { prediction: PoissonPrediction; homeStats: TeamStatsSummary; awayStats: TeamStatsSummary } {
    const beforeDateStr = options?.beforeDate ? normalizeDateStr(options.beforeDate) : '';
    const beforeMs = beforeDateStr ? this.getDateMs(beforeDateStr) : 0;
    const excludeCleanId = options?.excludeFixtureId ? this.cleanHistId(options.excludeFixtureId) : '';
    const causalFilter: CausalFilterSpec | undefined =
      beforeDateStr || excludeCleanId
        ? {
            ...(beforeDateStr ? { beforeDateStr } : {}),
            ...(excludeCleanId ? { excludeCleanId } : {}),
          }
        : undefined;

    const rawHistoricalUniverse =
      allHistoricalMatches && allHistoricalMatches.length > 0
        ? allHistoricalMatches
        : leagueHistoricalMatches;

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

    // Resolve per-match league volatility during Elo rebuild so target fixture vL never contaminates other leagues
    const historicalVolLookup = (div?: string, lName?: string): number => {
      if (volatilityConfig?.leagueId && (matchesLeague(div, lName, volatilityConfig.leagueId) || (volatilityConfig.leagueName && matchesLeague(div, lName, volatilityConfig.leagueName)))) {
        return vL;
      }
      return 1.0;
    };

    // 1. Augmented Elo Ratings (avoid O(N log N) rebuild per fixture when precomputed eloRatingsMapOverride is valid/causal)
    const eloRefMs = beforeMs > 0 ? beforeMs : undefined;
    const eloOverrideIsCausal = Boolean(
      eloRatingsMapOverride &&
        (options?.eloIsAlreadyCausal ||
          !causalFilter ||
          !rawHistoricalUniverse.some((m) => !this.isMatchStrictlyPrior(m, causalFilter)))
    );
    // #3/#9: per-tier Elo options (K, half-life, season regression) — the
    // tier is known from league/stage before any Elo is computed.
    const eloTierProfile = tierDecayProfile(
      classifyLeagueTier(volatilityConfig?.leagueId, volatilityConfig?.leagueName, tacticalInput?.stage)
    );
    const eloOptions = {
      baseK: settings?.eloK ?? eloTierProfile.eloK,
      eloHalfLifeDays: settings?.eloHalfLifeDays ?? eloTierProfile.eloHalfLifeDays,
      seasonRegressionFraction: settings?.seasonRegressionFraction ?? SEASON_REGRESSION_FRACTION,
    };
    let eloRatingsMap = eloOverrideIsCausal
      ? eloRatingsMapOverride!
      : this.computeAugmentedEloRatings(rawHistoricalUniverse, historicalVolLookup, eloRefMs, causalFilter, eloOptions);
    let homeElo = this.getTeamElo(homeTeam, eloRatingsMap, leagueEloPrior, matchCompCtx);
    let awayElo = this.getTeamElo(awayTeam, eloRatingsMap, leagueEloPrior, matchCompCtx);
    const missingEloTeam = !eloRatingsMap.has(homeEloJoinKey) || !eloRatingsMap.has(awayEloJoinKey);
    if (
      causalH2H &&
      (!eloOverrideIsCausal || !eloRatingsMapOverride || missingEloTeam) &&
      ((causalH2H.homeRecentMatches && causalH2H.homeRecentMatches.length > 0) ||
        (causalH2H.awayRecentMatches && causalH2H.awayRecentMatches.length > 0))
    ) {
      if (eloOverrideIsCausal && eloRatingsMapOverride && missingEloTeam) {
        // Compute incremental Elo only on the fixture's causal H2H slice instead of re-sorting the full historical universe
        const localH2HMatches = this.augmentHistoricalMatchesWithH2H([], [
          { ...causalH2H, homeClub: causalH2H.homeClub || homeTeam, awayClub: causalH2H.awayClub || awayTeam },
        ]);
        if (localH2HMatches.length > 0) {
          const localEloMap = this.computeAugmentedEloRatings(localH2HMatches, historicalVolLookup, eloRefMs);
          if (!eloRatingsMap.has(homeEloJoinKey)) {
            homeElo = this.getTeamElo(homeTeam, localEloMap, homeElo, matchCompCtx);
          }
          if (!eloRatingsMap.has(awayEloJoinKey)) {
            awayElo = this.getTeamElo(awayTeam, localEloMap, awayElo, matchCompCtx);
          }
        }
      } else {
        const causalUniverseSlice = causalFilter
          ? rawHistoricalUniverse.filter((m) => this.isMatchStrictlyPrior(m, causalFilter))
          : rawHistoricalUniverse;
        const augmented = this.augmentHistoricalMatchesWithH2H(causalUniverseSlice, [
          { ...causalH2H, homeClub: causalH2H.homeClub || homeTeam, awayClub: causalH2H.awayClub || awayTeam },
        ]);
        eloRatingsMap = this.computeAugmentedEloRatings(augmented, historicalVolLookup, eloRefMs, causalFilter, eloOptions);
        homeElo = this.getTeamElo(homeTeam, eloRatingsMap, leagueEloPrior, matchCompCtx);
        awayElo = this.getTeamElo(awayTeam, eloRatingsMap, leagueEloPrior, matchCompCtx);
      }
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
    const empiricalLeagueDrawRate = Number.isFinite(activeLeagueRule.empiricalDrawRate)
      ? Math.max(0.18, Math.min(0.34, activeLeagueRule.empiricalDrawRate))
      : 0.255;
    const eloExpectancy = this.getEloWinExpectancy(homeElo, awayElo, homeAdvantageElo, empiricalLeagueDrawRate);

    // #3: per-tier decay / window (engineTuning.TIER_DECAY_PROFILES) replaces
    // the old global settings values (0.85 / 0.88 / 0.90 / 0.92 in four places).
    const tierDecay = tierDecayProfile(leagueTier);
    const rollingWindow = tierDecay.rollingWindow;
    const formDecay = settings?.formDecayRateOverride ?? tierDecay.formDecay;
    const csfUniverse = rawHistoricalUniverse.length > 0 ? rawHistoricalUniverse : leagueHistoricalMatches;

    // Ephemeral per-prediction-pass memo map for opponent recent form (zero resting RAM overhead)
    const opponentFormCache = new Map<string, { score: number; sampleSize: number }>();

    // Resolve current matchup opponents' 3-pillar strength (Elo + Standings + Recent Form)
    const homeTeamHybrid = this.resolveOpponentHybridStrength(homeTeam, {
      eloRatings: eloRatingsMap,
      primaryStandings: standings,
      standingsIndex: standingsStrengthIndex,
      historyMatches: csfUniverse,
      opponentFormCache,
      competitionContext: matchCompCtx,
      volatilityCoefficient: vL,
      defaultElo: leagueEloPrior,
      causalFilter,
    });
    const awayTeamHybrid = this.resolveOpponentHybridStrength(awayTeam, {
      eloRatings: eloRatingsMap,
      primaryStandings: standings,
      standingsIndex: standingsStrengthIndex,
      historyMatches: csfUniverse,
      opponentFormCache,
      competitionContext: matchCompCtx,
      volatilityCoefficient: vL,
      defaultElo: leagueEloPrior,
      causalFilter,
    });

    const homeSeasonRecent = this.resolveSeasonRecentMatches(
      homeTeam,
      csfUniverse,
      rollingWindow,
      causalH2H?.homeRecentMatches,
      causalFilter
    );
    const awaySeasonRecent = this.resolveSeasonRecentMatches(
      awayTeam,
      csfUniverse,
      rollingWindow,
      causalH2H?.awayRecentMatches,
      causalFilter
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
        opponentFormCache,
        competitionContext: matchCompCtx,
        causalFilter,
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
        opponentFormCache,
        competitionContext: matchCompCtx,
        causalFilter,
      }
    );

    const csfExpectancy = this.getTeamStrengthExpectancy(
      homeCSF,
      awayCSF,
      settings?.homeAdvantageFactor || 1.12,
      haScale,
      empiricalLeagueDrawRate
    );

    const priorLeagueAvgForXG = Math.max(0.9, Math.min(3.2, (activeLeagueRule.avgGoalsPerMatch || 2.7) * 0.5));

    // 2. Multi-Factor Opponent-Adjusted xG over 8-20 recent matches (aligned decay rate + unbiased league mean)
    const homeXGProfile = this.computeOpponentAdjustedXG(
      homeTeam,
      rawHistoricalUniverse,
      eloRatingsMap,
      rollingWindow,
      formDecay,
      causalH2H?.homeRecentMatches,
      homeSeasonRecent,
      {
        currentOpponentStrength: awayTeamHybrid.hybridStrength,
        primaryStandings: standings,
        standingsIndex: standingsStrengthIndex,
        volatilityCoefficient: vL,
        leagueBaselineElo: leagueEloPrior,
        leagueTeamAvgGoals: priorLeagueAvgForXG,
        opponentFormCache,
        competitionContext: matchCompCtx,
        causalFilter,
        useFittedShotWeights: settings?.useFittedShotWeights,
      }
    );

    const awayXGProfile = this.computeOpponentAdjustedXG(
      awayTeam,
      rawHistoricalUniverse,
      eloRatingsMap,
      rollingWindow,
      formDecay,
      causalH2H?.awayRecentMatches,
      awaySeasonRecent,
      {
        currentOpponentStrength: homeTeamHybrid.hybridStrength,
        primaryStandings: standings,
        standingsIndex: standingsStrengthIndex,
        volatilityCoefficient: vL,
        leagueBaselineElo: leagueEloPrior,
        leagueTeamAvgGoals: priorLeagueAvgForXG,
        opponentFormCache,
        competitionContext: matchCompCtx,
        useFittedShotWeights: settings?.useFittedShotWeights,
        causalFilter,
      }
    );

    // Balanced relative schedule transition multipliers strictly capped at [0.88, 1.12] (±12%)
    const appliedScheduleMultHome = Number(
      Math.max(
        0.88,
        Math.min(
          1.12,
          (1 + 0.65 * (homeXGProfile.scheduleAdjustmentFactor - 1)) *
            (1 - 0.35 * (awayXGProfile.scheduleAdjustmentFactor - 1))
        )
      ).toFixed(3)
    );
    const appliedScheduleMultAway = Number(
      Math.max(
        0.88,
        Math.min(
          1.12,
          (1 + 0.65 * (awayXGProfile.scheduleAdjustmentFactor - 1)) *
            (1 - 0.35 * (homeXGProfile.scheduleAdjustmentFactor - 1))
        )
      ).toFixed(3)
    );

    // Orthogonal 1X2 win-probability shift from Home vs Away quality-adjusted schedule residual (±4.5% max)
    const scheduleNetResidual = homeCSF.scheduleQualityResidual - awayCSF.scheduleQualityResidual;
    const scheduleStrengthWinDelta = Number(
      (Math.tanh(scheduleNetResidual / 1.6) * 0.045).toFixed(4)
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
      avgRecentOpponentFormHome: homeCSF.avgRecentOpponentForm,
      avgRecentOpponentFormAway: awayCSF.avgRecentOpponentForm,
      relativeScheduleDifficultyHome: homeCSF.relativeScheduleDifficulty,
      relativeScheduleDifficultyAway: awayCSF.relativeScheduleDifficulty,
      scheduleQualityResidualHome: homeCSF.scheduleQualityResidual,
      scheduleQualityResidualAway: awayCSF.scheduleQualityResidual,
      toughOpponentsCountHome: homeCSF.toughOpponentsCount,
      toughOpponentsCountAway: awayCSF.toughOpponentsCount,
      scheduleAdjustmentFactorHome: appliedScheduleMultHome,
      scheduleAdjustmentFactorAway: appliedScheduleMultAway,
      scheduleStrengthWinDelta,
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
      avgRecentOpponentFormHome: homeXGProfile.avgRecentOpponentForm,
      avgRecentOpponentFormAway: awayXGProfile.avgRecentOpponentForm,
      currentOpponentStrengthHome: awayTeamHybrid.hybridStrength,
      currentOpponentStrengthAway: homeTeamHybrid.hybridStrength,
      relativeScheduleDifficultyHome: homeXGProfile.relativeScheduleDifficulty,
      relativeScheduleDifficultyAway: awayXGProfile.relativeScheduleDifficulty,
      scheduleQualityResidualHome: homeXGProfile.scheduleQualityResidual,
      scheduleQualityResidualAway: awayXGProfile.scheduleQualityResidual,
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
      const sorted = this.getTeamSortedHistoricalMatches(teamName, rawHistoricalUniverse, matchCompCtx, causalFilter);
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
    const h2hSourceMatches = rawHistoricalUniverse.length > 0 ? rawHistoricalUniverse : leagueHistoricalMatches;
    let h2h = hasRealScrapedH2H
      ? causalH2H!
      : this.computeHeadToHead(homeTeam, awayTeam, h2hSourceMatches, matchCompCtx, causalFilter);

    const refNowMs = beforeMs > 0 ? beforeMs : Date.now();
    // Compute recency-weighted H2H multipliers with Bayesian sample shrinkage capped at [0.96, 1.04]
    // so direct H2H never double-counts form already captured in Elo and rolling xG
    let h2hMultiplierHome = Math.max(0.96, Math.min(1.04, h2h.h2hMultiplierHome ?? 1.0));
    let h2hMultiplierAway = Math.max(0.96, Math.min(1.04, h2h.h2hMultiplierAway ?? 1.0));
    if (h2h.recentH2H && h2h.recentH2H.length > 0) {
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
        const h2hSampleShrink = wTot / (wTot + 4.0);
        const swing = ((wDiff / wTot) * 0.032 + (wGoals / wTot) * 0.014) * h2hSampleShrink;
        h2hMultiplierHome = Number(Math.max(0.96, Math.min(1.04, 1.0 + swing)).toFixed(3));
        h2hMultiplierAway = Number(Math.max(0.96, Math.min(1.04, 1.0 - swing)).toFixed(3));
        if (h2hMultiplierHome !== h2h.h2hMultiplierHome || h2hMultiplierAway !== h2h.h2hMultiplierAway) {
          h2h = { ...h2h, h2hMultiplierHome, h2hMultiplierAway };
        }
      }
    }

    // 2-season (730d) deduplicated H2H BTTS analysis (merged from scraped recentH2H + historical DB)
    const h2hBttsAnalysis = this.computeH2HBttsAnalysis(
      homeTeam,
      awayTeam,
      h2h.recentH2H,
      h2hSourceMatches,
      {
        referenceMs: refNowMs,
        beforeDate: beforeDateStr || undefined,
        excludeCleanId: excludeCleanId || undefined,
        competitionContext: matchCompCtx,
      }
    );
    h2h = {
      ...h2h,
      h2hBttsCount: h2hBttsAnalysis.bttsCount,
      h2hBttsTotal: h2hBttsAnalysis.bttsTotal,
      h2hBttsRate: h2hBttsAnalysis.bttsRate,
    };

    const measurements: PredictionEngineMeasurements = {
      h2h,
    };

    // Tier-isolated clean league baseline scoring averages with Empirical Bayes shrinkage
    const tierPrior = this.getCleanTierBaselineAverages(rawHistoricalUniverse, leagueTier, causalFilter);
    const needsLeagueFilter = Boolean(
      volatilityConfig?.leagueId &&
      leagueHistoricalMatches.length > 250 &&
      rawHistoricalUniverse.length > 0 &&
      leagueHistoricalMatches === rawHistoricalUniverse
    );
    const scopedLeagueMatches = needsLeagueFilter
      ? getMatchesForLeague(leagueHistoricalMatches, volatilityConfig!.leagueId, volatilityConfig!.leagueName)
      : leagueHistoricalMatches;

    const LEAGUE_PRIOR_WEIGHT = 12 * vL;
    let sumLeagueH = 0;
    let sumLeagueA = 0;
    let mLeague = 0;
    for (let i = 0; i < scopedLeagueMatches.length; i++) {
      const m = scopedLeagueMatches[i];
      if (causalFilter && !this.isMatchStrictlyPrior(m, causalFilter)) continue;
      const hg = m.fthg || 0;
      const ag = m.ftag || 0;
      if (leagueTier !== 'NOVELTY_SMALL_SIDED' && hg + ag >= 9) continue;
      sumLeagueH += hg;
      sumLeagueA += ag;
      mLeague++;
    }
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
      const tableEnvWeight = Math.min(0.32, (avgPlayed / (avgPlayed + 14)) * 0.36);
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

    // Residual Elo rate factor: shrinks smoothly as rolling sample depth grows so Elo is never double-counted on top of opponent-adjusted xG
    const eloPureDiff = homeElo - awayElo;
    const minXgDepth = Math.min(homeXGProfile.rollingMatchesCount, awayXGProfile.rollingMatchesCount);
    const eloResidualWeight = Math.max(0.12, 1.0 - minXgDepth / 15);
    const eloMultiplierHome = Math.max(0.84, Math.min(1.20, Math.pow(10, (eloPureDiff * eloResidualWeight) / 1800)));
    const eloMultiplierAway = Math.max(0.84, Math.min(1.20, Math.pow(10, (-eloPureDiff * eloResidualWeight) / 1800)));

    // User setting offset only (venue ratios are already empirically split in leagueHomeAvg/AwayAvg & venue attack/def)
    const userHomeDelta = ((settings?.homeAdvantageFactor ?? 1.12) - 1.12) * 0.45;
    const effectiveHomeAdvantage = Number(Math.max(0.94, Math.min(1.06, 1.0 + userHomeDelta)).toFixed(3));
    const effectiveAwayBaseline = Number(Math.max(0.94, Math.min(1.06, 1.0 - userHomeDelta * 0.5)).toFixed(3));

    const POWER_EXPONENT = 0.90;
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

    // Standings Attack & Defense Anchoring (season GF/MP and GA/MP relative to table/group average; capped to avoid overpowering recent xG)
    let attackAnchorHome = 1.0;
    let defenseAnchorHome = 1.0;
    let attackAnchorAway = 1.0;
    let defenseAnchorAway = 1.0;

    if (homeSnap && homeGroupAvg > 0) {
      attackAnchorHome = Number(Math.max(0.55, Math.min(1.85, homeSnap.gfPerGame / homeGroupAvg)).toFixed(3));
      defenseAnchorHome = Number(Math.max(0.55, Math.min(1.85, homeSnap.gaPerGame / homeGroupAvg)).toFixed(3));
      const hTableBlend = 0.34 * homeSnap.reliabilityWeight;
      homeAttackPower = (1 - hTableBlend) * homeAttackPower + hTableBlend * attackAnchorHome;
      homeDefensePower = (1 - hTableBlend) * homeDefensePower + hTableBlend * defenseAnchorHome;
    }

    if (awaySnap && awayGroupAvg > 0) {
      attackAnchorAway = Number(Math.max(0.55, Math.min(1.85, awaySnap.gfPerGame / awayGroupAvg)).toFixed(3));
      defenseAnchorAway = Number(Math.max(0.55, Math.min(1.85, awaySnap.gaPerGame / awayGroupAvg)).toFixed(3));
      const aTableBlend = 0.34 * awaySnap.reliabilityWeight;
      awayAttackPower = (1 - aTableBlend) * awayAttackPower + aTableBlend * attackAnchorAway;
      awayDefensePower = (1 - aTableBlend) * awayDefensePower + aTableBlend * defenseAnchorAway;
    }

    // Fix 6 (skipped matches) — thin-data extra shrinkage. The powers
    // above already carry Empirical Bayes shrinkage toward the league
    // average (hShrink/aShrink, prior weight 8·V_L); for teams with only
    // 2–5 matches of history that is not enough, so pull the
    // attack/defence strengths a further (6 − minDepth) × 10% toward 1.0
    // (league average) before λ/μ are formed. Elo, H2H and schedule
    // multipliers are left untouched: Elo already regresses unknown
    // teams to the league prior, and the H2H multipliers are bounded
    // ±4% with their own Bayesian shrinkage.
    const thinDataShrinkage = Math.max(0, Math.min(0.9, options?.thinDataShrinkage ?? 0));
    if (thinDataShrinkage > 0) {
      const keep = 1 - thinDataShrinkage;
      homeAttackPower = 1 + (homeAttackPower - 1) * keep;
      homeDefensePower = 1 + (homeDefensePower - 1) * keep;
      awayAttackPower = 1 + (awayAttackPower - 1) * keep;
      awayDefensePower = 1 + (awayDefensePower - 1) * keep;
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

    // Apply small-sample League Rule goal scaling that converges smoothly to 1.0 as empirical
    // league matches and standings samples accumulate, plus settled O/U goal-bias damping.
    const empGoalSampleShare = mLeague / (mLeague + 18);
    const hasSolidStandingsEnv = Boolean(homeSnap && awaySnap && homeSnap.played >= 6 && awaySnap.played >= 6);
    const rawTaperedGoalScale =
      activeLeagueRule.goalScale * (1 - empGoalSampleShare) + 1.0 * empGoalSampleShare;
    const ouGoalBias = Number.isFinite(activeLeagueRule.overUnderGoalBias)
      ? Number(activeLeagueRule.overUnderGoalBias)
      : 0;
    const ouBiasCounterMult =
      Math.abs(ouGoalBias) > 0.02
        ? Math.exp(Math.max(-0.08, Math.min(0.08, -ouGoalBias * 0.35)))
        : 1.0;
    const taperedRuleGoalScale =
      (hasSolidStandingsEnv
        ? 1.0 + (rawTaperedGoalScale - 1.0) * 0.35
        : rawTaperedGoalScale) * ouBiasCounterMult;
    homeLambda *= taperedRuleGoalScale;
    awayMu *= taperedRuleGoalScale;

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

    // Resolve Dixon-Coles rho & overdispersion parameters FIRST so the joint market optimizer
    // fits (lambda_mkt, mu_mkt) using the EXACT same bivariate model as prediction output.
    const baseRho =
      volatilityConfig?.dixonColesRho !== undefined && Number.isFinite(volatilityConfig.dixonColesRho)
        ? Math.max(-0.18, Math.min(0.06, volatilityConfig.dixonColesRho))
        : Number.isFinite(activeLeagueRule.dixonColesRho)
        ? Math.max(-0.18, Math.min(0.06, activeLeagueRule.dixonColesRho))
        : DEFAULT_DIXON_COLES_RHO;
    const isStakesTense = motivation.homeMult > 1.02 || motivation.awayMult > 1.02 || (motivation.notes && motivation.notes.length > 0);
    // #11: ad-hoc rho shifts REMOVED — they double-adjust on top of a fitted
    // per-league rho. Reintroduce only if the walk-forward backtest shows
    // a draw log-loss improvement (it did not on the A/B harness).
    void isStakesTense;
    const RHO = Math.max(-0.18, Math.min(0.06, baseRho));
    const sigmaDisp = Math.max(0.08, Math.min(0.20, 0.13 * vL));
    const GH_NODES = ApexEngine.GH_NODES;
    const GH_WEIGHTS = ApexEngine.GH_WEIGHTS;
    const GH_SQRT2_SIGMA = Math.SQRT2 * sigmaDisp;
    const meanShift = -0.5 * sigmaDisp * sigmaDisp;
    const ghMults = new Float64Array(5);
    for (let k = 0; k < 5; k++) {
      ghMults[k] = Math.exp(GH_SQRT2_SIGMA * GH_NODES[k] + meanShift);
    }
    const hPoisBuf = new Float64Array(12);
    const aPoisBuf = new Float64Array(12);

    // Overdispersion-aware total-goal inversion matching the shared-tempo Gauss-Hermite matrix
    const solveOverdispersedOverK = (targetOverProb: number, kThreshold: number): number | undefined => {
      if (!Number.isFinite(targetOverProb) || targetOverProb <= 0.01 || targetOverProb >= 0.99) {
        return undefined;
      }
      const targetUnder = 1 - targetOverProb;
      let lo = 0.35;
      let hi = 6.0;
      for (let iter = 0; iter < 14; iter++) {
        const mid = (lo + hi) * 0.5;
        let cdf = 0;
        for (let k = 0; k < 5; k++) {
          const effTotal = mid * ghMults[k];
          let nodeCdf = 0;
          let term = Math.exp(-effTotal);
          for (let i = 0; i <= kThreshold; i++) {
            nodeCdf += term;
            term *= effTotal / (i + 1);
          }
          cdf += GH_WEIGHTS[k] * nodeCdf;
        }
        if (cdf > targetUnder) lo = mid;
        else hi = mid;
      }
      return (lo + hi) * 0.5;
    };

    const fillPoissonArray = (rate: number, out: Float64Array, maxG: number) => {
      if (rate <= 0) {
        out[0] = 1;
        for (let g = 1; g <= maxG; g++) out[g] = 0;
        return;
      }
      let p = Math.exp(-rate);
      for (let g = 0; g <= maxG; g++) {
        out[g] = p;
        p *= rate / (g + 1);
      }
    };

    const buildOverdispersedDCMatrix = (lam: number, mu: number, maxGoals: number): number[][] => {
      // Joint shared-tempo Gauss-Hermite integration preserves positive match-level
      // scoring covariance between Home and Away instead of independently inflating P(0).
      const mat: number[][] = Array.from({ length: maxGoals + 1 }, () =>
        new Array<number>(maxGoals + 1).fill(0)
      );

      for (let k = 0; k < 5; k++) {
        const mult = ghMults[k];
        const w = GH_WEIGHTS[k];
        const lamK = lam * mult;
        const muK = mu * mult;
        fillPoissonArray(lamK, hPoisBuf, maxGoals);
        fillPoissonArray(muK, aPoisBuf, maxGoals);

        const tau00 = Math.max(0.01, 1 - lamK * muK * RHO);
        const tau01 = Math.max(0.01, 1 + lamK * RHO);
        const tau10 = Math.max(0.01, 1 + muK * RHO);
        const tau11 = Math.max(0.01, 1 - RHO);

        for (let h = 0; h <= maxGoals; h++) {
          const row = mat[h];
          const wPh = w * hPoisBuf[h];
          if (h === 0) {
            row[0] += wPh * aPoisBuf[0] * tau00;
            row[1] += wPh * aPoisBuf[1] * tau01;
            for (let a = 2; a <= maxGoals; a++) row[a] += wPh * aPoisBuf[a];
          } else if (h === 1) {
            row[0] += wPh * aPoisBuf[0] * tau10;
            row[1] += wPh * aPoisBuf[1] * tau11;
            for (let a = 2; a <= maxGoals; a++) row[a] += wPh * aPoisBuf[a];
          } else {
            for (let a = 0; a <= maxGoals; a++) {
              row[a] += wPh * aPoisBuf[a];
            }
          }
        }
      }

      let s = 0;
      for (let h = 0; h <= maxGoals; h++) {
        const row = mat[h];
        for (let a = 0; a <= maxGoals; a++) {
          s += row[a];
        }
      }
      const inv = 1 / (s || 1);
      for (let h = 0; h <= maxGoals; h++) {
        const row = mat[h];
        for (let a = 0; a <= maxGoals; a++) {
          row[a] *= inv;
        }
      }
      return mat;
    };

    const klBinary = (target: number, model: number): number => {
      const t = Math.max(1e-5, Math.min(1 - 1e-5, target));
      const p = Math.max(1e-5, Math.min(1 - 1e-5, model));
      return t * Math.log(t / p) + (1 - t) * Math.log((1 - t) / (1 - p));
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
        o45?: number;
        btts?: number;
        homeCs?: number;
        awayCs?: number;
      }
    ): number => {
      const fitMaxGoals = Math.max(lam, mu) > 2.0 ? 11 : 9;
      let pH = 0, pD = 0, pA = 0, o15 = 0, o25 = 0, o35 = 0, o45 = 0, btts = 0, hCs = 0, aCs = 0, totalS = 0;

      for (let k = 0; k < 5; k++) {
        const mult = ghMults[k];
        const w = GH_WEIGHTS[k];
        const lamK = lam * mult;
        const muK = mu * mult;
        fillPoissonArray(lamK, hPoisBuf, fitMaxGoals);
        fillPoissonArray(muK, aPoisBuf, fitMaxGoals);

        const tau00 = Math.max(0.01, 1 - lamK * muK * RHO);
        const tau01 = Math.max(0.01, 1 + lamK * RHO);
        const tau10 = Math.max(0.01, 1 + muK * RHO);
        const tau11 = Math.max(0.01, 1 - RHO);

        for (let hg = 0; hg <= fitMaxGoals; hg++) {
          const wPh = w * hPoisBuf[hg];
          for (let ag = 0; ag <= fitMaxGoals; ag++) {
            let p = wPh * aPoisBuf[ag];
            if (hg <= 1 && ag <= 1) {
              p *= hg === 0 ? (ag === 0 ? tau00 : tau01) : (ag === 0 ? tau10 : tau11);
            }
            totalS += p;
            if (hg > ag) pH += p;
            else if (hg === ag) pD += p;
            else pA += p;
            const tot = hg + ag;
            if (tot > 1) o15 += p;
            if (tot > 2) o25 += p;
            if (tot > 3) o35 += p;
            if (tot > 4) o45 += p;
            if (hg > 0 && ag > 0) btts += p;
            if (ag === 0) hCs += p;
            if (hg === 0) aCs += p;
          }
        }
      }

      const inv = 1 / (totalS || 1);
      pH *= inv; pD *= inv; pA *= inv;
      o15 *= inv; o25 *= inv; o35 *= inv; o45 *= inv;
      btts *= inv; hCs *= inv; aCs *= inv;

      // Weighted KL divergence (proper scoring rule) properly weights tail odds
      // and avoids squared-error underfitting on extreme BTTS / Totals lines.
      let loss = 0;
      if (targets.h !== undefined && targets.d !== undefined && targets.a !== undefined) {
        const tSum = targets.h + targets.d + targets.a || 1;
        const mSum = pH + pD + pA || 1;
        const tH = Math.max(1e-5, targets.h / tSum);
        const tD = Math.max(1e-5, targets.d / tSum);
        const tA = Math.max(1e-5, targets.a / tSum);
        loss +=
          2.2 *
          (tH * Math.log(tH / Math.max(1e-5, pH / mSum)) +
            tD * Math.log(tD / Math.max(1e-5, pD / mSum)) +
            tA * Math.log(tA / Math.max(1e-5, pA / mSum)));
      } else {
        if (targets.h !== undefined) loss += 1.1 * klBinary(targets.h, pH);
        if (targets.d !== undefined) loss += 0.9 * klBinary(targets.d, pD);
        if (targets.a !== undefined) loss += 1.1 * klBinary(targets.a, pA);
      }
      if (targets.o25 !== undefined) loss += 1.8 * klBinary(targets.o25, o25);
      if (targets.o15 !== undefined) loss += 0.9 * klBinary(targets.o15, o15);
      if (targets.o35 !== undefined) loss += 0.9 * klBinary(targets.o35, o35);
      if (targets.o45 !== undefined) loss += 0.5 * klBinary(targets.o45, o45);
      if (targets.btts !== undefined) loss += 1.6 * klBinary(targets.btts, btts);
      if (targets.homeCs !== undefined) loss += 0.7 * klBinary(targets.homeCs, hCs);
      if (targets.awayCs !== undefined) loss += 0.7 * klBinary(targets.awayCs, aCs);
      return loss;
    };

    // #2: parallel Dixon–Coles MLE lambda source (flag-gated — A/B only,
    // default off). Blends in log space at <= 0.5; the heuristic stack is
    // the default and the fallback for thin leagues (< 30 matches).
    let mleHomeLambda: number | undefined;
    let mleAwayMu: number | undefined;
    if (settings?.useMleLambda) {
      const mleSource =
        leagueHistoricalMatches && leagueHistoricalMatches.length >= 30
          ? leagueHistoricalMatches
          : rawHistoricalUniverse;
      const mleUniverse = causalFilter
        ? mleSource.filter((m) => this.isMatchStrictlyPrior(m, causalFilter))
        : mleSource;
      const mleLastDate = mleUniverse.length > 0 ? mleUniverse[mleUniverse.length - 1]?.matchDate : '';
      const mleModel = fitDixonColesMleCached(
        mleUniverse,
        `${volatilityConfig?.leagueId || 'DEFAULT'}|${beforeDateStr}|${mleUniverse.length}|${mleLastDate}`,
        { referenceMs: beforeMs > 0 ? beforeMs : undefined }
      );
      if (mleModel) {
        const mle = mleModel.lambdaFor(homeTeam, awayTeam);
        mleHomeLambda = Number(mle.lambda.toFixed(3));
        mleAwayMu = Number(mle.mu.toFixed(3));
        const wMle = Math.max(0, Math.min(0.5, settings.mleBlendWeight ?? MLE_LAMBDA_BLEND_WEIGHT_AB));
        if (wMle > 0) {
          homeLambda = Math.exp((1 - wMle) * Math.log(homeLambda) + wMle * Math.log(mle.lambda));
          awayMu = Math.exp((1 - wMle) * Math.log(awayMu) + wMle * Math.log(mle.mu));
        }
      }
    }

    // #1: stats-only lambdas, captured BEFORE any market blending. The
    // stats-only scoreline matrix (and p_stats) is built from these below.
    const statsHomeLambda = homeLambda;
    const statsAwayMu = awayMu;

    let marketOddsWeight = 0;
    let totalsOnlyMarketWeight = 0;
    let mktHomeProb = 0;
    let mktDrawProb = 0;
    let mktAwayProb = 0;
    let mktOver15Prob: number | undefined;
    let mktOver25Prob: number | undefined;
    let mktOver35Prob: number | undefined;
    let mktBttsYesProb: number | undefined;
    let hasPairedOver15 = false;
    let hasPairedOver25 = false;
    let hasPairedOver35 = false;
    let hasPairedBtts = false;

    if (marketOdds) {
      const byKey = marketOdds.marketOddsByKey;

      // Always prefer freshly power-devigged live odds over potentially vig-inflated cached implied probabilities
      let rawH: number | undefined;
      let rawD: number | undefined;
      let rawA: number | undefined;

      const hOdd = byKey?.HOME_WIN ?? marketOdds.homeOdds;
      const dOdd = byKey?.DRAW ?? marketOdds.drawOdds;
      const aOdd = byKey?.AWAY_WIN ?? marketOdds.awayOdds;
      if (hOdd && dOdd && aOdd && hOdd > 1.01 && dOdd > 1.01 && aOdd > 1.01) {
        // #6: Shin de-vigging for 1X2 (power method kept for 2-way markets).
        const [ph, pd, pa] = shinDevig3Way(hOdd, dOdd, aOdd);
        rawH = ph;
        rawD = pd;
        rawA = pa;
      } else if (byKey?.DOUBLE_CHANCE_1X && byKey?.DOUBLE_CHANCE_12 && byKey?.DOUBLE_CHANCE_X2) {
        const devigDc = powerDevigOdds([byKey.DOUBLE_CHANCE_1X, byKey.DOUBLE_CHANCE_12, byKey.DOUBLE_CHANCE_X2]);
        if (devigDc.every((v) => v > 0)) {
          const p1X = Math.min(0.98, devigDc[0] * 2);
          const pX2 = Math.min(0.98, devigDc[2] * 2);
          const estH = Math.max(0.02, 1 - pX2);
          const estA = Math.max(0.02, 1 - p1X);
          const estD = Math.max(0.05, 1 - estH - estA);
          const s = estH + estD + estA;
          rawH = estH / s;
          rawD = estD / s;
          rawA = estA / s;
        }
      } else if (
        marketOdds.homeImpliedProb !== undefined &&
        marketOdds.drawImpliedProb !== undefined &&
        marketOdds.awayImpliedProb !== undefined
      ) {
        const impSum = marketOdds.homeImpliedProb + marketOdds.drawImpliedProb + marketOdds.awayImpliedProb;
        if (impSum > 0) {
          rawH = marketOdds.homeImpliedProb / impSum;
          rawD = marketOdds.drawImpliedProb / impSum;
          rawA = marketOdds.awayImpliedProb / impSum;
        }
      }

      const o15Odd = byKey?.OVER_15 ?? marketOdds.over15Odds;
      const u15Odd = byKey?.UNDER_15 ?? marketOdds.under15Odds;
      const o25Odd = byKey?.OVER_25 ?? marketOdds.over25Odds;
      const u25Odd = byKey?.UNDER_25 ?? marketOdds.under25Odds;
      const o35Odd = byKey?.OVER_35 ?? marketOdds.over35Odds;
      const u35Odd = byKey?.UNDER_35 ?? marketOdds.under35Odds;
      const o45Odd = byKey?.OVER_45 ?? marketOdds.over45Odds;
      const u45Odd = byKey?.UNDER_45 ?? marketOdds.under45Odds;
      const [pO15] = powerDevig2Way(o15Odd, u15Odd);
      const [pO25] = powerDevig2Way(o25Odd, u25Odd);
      const [pO35] = powerDevig2Way(o35Odd, u35Odd);
      const [pO45] = powerDevig2Way(o45Odd, u45Odd);
      const [pBtts] = powerDevig2Way(byKey?.BTTS_YES ?? marketOdds.bttsYesOdds, byKey?.BTTS_NO ?? marketOdds.bttsNoOdds);
      hasPairedOver15 = pO15 !== undefined && pO15 > 0.01 && pO15 < 0.99;
      hasPairedOver25 = pO25 !== undefined && pO25 > 0.01 && pO25 < 0.99;
      hasPairedOver35 = pO35 !== undefined && pO35 > 0.01 && pO35 < 0.99;
      hasPairedBtts = pBtts !== undefined && pBtts > 0.01 && pBtts < 0.99;

      const estimateSingleSideOverProb = (
        overOdd?: number,
        underOdd?: number,
        rawImp?: number
      ): number | undefined => {
        if (overOdd !== undefined && Number.isFinite(overOdd) && overOdd > 1.01) {
          return Math.max(0.02, Math.min(0.98, Math.pow(1 / overOdd, 1.07)));
        }
        if (underOdd !== undefined && Number.isFinite(underOdd) && underOdd > 1.01) {
          return Math.max(0.02, Math.min(0.98, 1 - Math.pow(1 / underOdd, 1.07)));
        }
        if (rawImp !== undefined && Number.isFinite(rawImp) && rawImp > 0.01 && rawImp < 0.99) {
          return Math.max(0.02, Math.min(0.98, Math.pow(rawImp, 1.07)));
        }
        return undefined;
      };

      mktOver15Prob = pO15 ?? estimateSingleSideOverProb(o15Odd, u15Odd, marketOdds.over15ImpliedProb);
      mktOver25Prob = pO25 ?? estimateSingleSideOverProb(o25Odd, u25Odd, marketOdds.over25ImpliedProb);
      mktOver35Prob = pO35 ?? estimateSingleSideOverProb(o35Odd, u35Odd, marketOdds.over35ImpliedProb);
      const mktOver45Prob = pO45;
      mktBttsYesProb = pBtts ?? (marketOdds.bttsYesImpliedProb ? marketOdds.bttsYesImpliedProb / 1.085 : undefined);
      if (
        mktOver15Prob !== undefined ||
        mktOver25Prob !== undefined ||
        mktOver35Prob !== undefined ||
        mktBttsYesProb !== undefined
      ) {
        // #1: totals-only blend scaled down in line with the tuned 1X2 weight
        // (was 0.44 / 0.34 when the 1X2 weight was 0.46–0.54).
        totalsOnlyMarketWeight = hasPairedOver25 || hasPairedBtts ? 0.3 : 0.22;
      }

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
          // #1: backtest-tuned market blend (was 0.54 / 0.46). Capped at 0.5
          // in resolveMarketBlendWeight; stale odds are down-weighted (#7).
          // An explicit settings override (A/B harness) wins over the tuned default.
          const oddsAgeMinutes = (() => {
            const stamp = marketOdds.oddsCapturedAt || marketOdds.fetchedAt || marketOdds.oddsUpdatedAt;
            if (!stamp) return marketOdds.oddsAgeMinutes;
            const refMs = beforeMs > 0 ? beforeMs : Date.now();
            const age = (refMs - Date.parse(stamp)) / 60000;
            return Number.isFinite(age) && age >= 0 ? age : marketOdds.oddsAgeMinutes;
          })();
          const lowLiquidityLeague =
            activeLeagueRule.tier === 'LOWER_NON_LEAGUE' ||
            activeLeagueRule.tier === 'YOUTH_RESERVE' ||
            activeLeagueRule.tier === 'NOVELTY_SMALL_SIDED' ||
            activeLeagueRule.tier === 'INTERNATIONAL_FRIENDLY';
          marketOddsWeight =
            settings?.marketBlendWeightOverride !== undefined
              ? Math.max(0, Math.min(0.5, settings.marketBlendWeightOverride))
              : resolveMarketBlendWeight({
                  richMelbet: isRichMelbet,
                  liquidity: lowLiquidityLeague ? 'low' : isRichMelbet ? 'rich' : 'standard',
                  oddsAgeMinutes,
                });

          const mktRatio = Math.max(
            0.22,
            Math.min(4.5, Math.sqrt(Math.max(0.02, mktHomeProb) / Math.max(0.02, mktAwayProb)))
          );

          let totalWeightSum = 0;
          let totalGoalWeightedSum = 0;
          const addLineEstimate = (prob: number | undefined, k: number, w: number) => {
            if (prob === undefined) return;
            const est = solveOverdispersedOverK(prob, k) ?? solvePoissonOverK(prob, k);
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
              ? Math.max(1.25, Math.min(5.2, totalGoalWeightedSum / totalWeightSum))
              : homeLambda + awayMu;

          let mktLambda = (totalGoalsBase * mktRatio) / (1 + mktRatio);
          let mktMu = totalGoalsBase - mktLambda;

          // Power-devigged Clean Sheet anchors when available (conservative empirical overround divisor if unpaired)
          let pAwayCS: number | undefined;
          let pHomeCS: number | undefined;
          if (byKey) {
            if (byKey.AWAY_CLEAN_SHEET && byKey.AWAY_CLEAN_SHEET > 1.01) {
              pAwayCS = byKey.HOME_OVER_05 && byKey.HOME_OVER_05 > 1.01
                ? powerDevig2Way(byKey.AWAY_CLEAN_SHEET, byKey.HOME_OVER_05)[0]
                : Math.min(0.85, Math.max(0.03, (1 / byKey.AWAY_CLEAN_SHEET) / 1.088));
            }
            if (byKey.HOME_CLEAN_SHEET && byKey.HOME_CLEAN_SHEET > 1.01) {
              pHomeCS = byKey.AWAY_OVER_05 && byKey.AWAY_OVER_05 > 1.01
                ? powerDevig2Way(byKey.HOME_CLEAN_SHEET, byKey.AWAY_OVER_05)[0]
                : Math.min(0.85, Math.max(0.03, (1 / byKey.HOME_CLEAN_SHEET) / 1.088));
            }
          }

          const sh = marketOdds.steamDeltaHome ?? 0;
          const so = marketOdds.steamDeltaOver25 ?? 0;
          let targetH = mktHomeProb;
          let targetD = mktDrawProb;
          let targetA = mktAwayProb;
          let targetO15 = mktOver15Prob;
          let targetO25 = mktOver25Prob;
          let targetO35 = mktOver35Prob;
          if (Math.abs(sh) >= 0.02) {
            targetH = Math.min(0.95, Math.max(0.02, mktHomeProb + sh * 0.35));
            targetA = Math.min(0.95, Math.max(0.02, mktAwayProb - sh * 0.35));
            // Enforce strict 1X2 probability simplex after steam adjustment
            const targetSum = targetH + targetD + targetA || 1;
            targetH /= targetSum;
            targetD /= targetSum;
            targetA /= targetSum;
          }
          if (Math.abs(so) >= 0.02 && targetO25 !== undefined) {
            // Propagate Totals steam coherently in logit space across O1.5, O2.5, and O3.5
            const clampLogitP = (p: number) => Math.max(0.02, Math.min(0.98, p));
            const baseO25 = clampLogitP(targetO25);
            const shiftedO25 = clampLogitP(targetO25 + so * 0.35);
            const dz =
              Math.log(shiftedO25 / (1 - shiftedO25)) - Math.log(baseO25 / (1 - baseO25));
            const applyDz = (p: number, scale: number) => {
              const c = clampLogitP(p);
              const z = Math.log(c / (1 - c)) + dz * scale;
              return Math.max(0.02, Math.min(0.98, 1 / (1 + Math.exp(-z))));
            };
            targetO25 = shiftedO25;
            if (targetO15 !== undefined) targetO15 = Math.max(targetO25, applyDz(targetO15, 0.75));
            if (targetO35 !== undefined) targetO35 = Math.min(targetO25, applyDz(targetO35, 0.85));
          }

          // Joint 2D coordinate refinement of (mktLambda, mktMu) inside the exact over-dispersed Dixon-Coles matrix
          const jointTargets = {
            h: targetH,
            d: targetD,
            a: targetA,
            o15: targetO15,
            o25: targetO25,
            o35: targetO35,
            o45: mktOver45Prob,
            btts: mktBttsYesProb,
            homeCs: pHomeCS,
            awayCs: pAwayCS,
          };
          let bestLoss = evalJointMarketLoss(mktLambda, mktMu, jointTargets);
          let step = 0.14;
          const dxArr = ApexEngine.JOINT_DX;
          const dyArr = ApexEngine.JOINT_DY;
          for (let round = 0; round < 6; round++) {
            let improved = false;
            for (let dIdx = 0; dIdx < 6; dIdx++) {
              const candL = Math.max(0.22, Math.min(4.4, mktLambda + dxArr[dIdx] * step));
              const candM = Math.max(0.22, Math.min(4.4, mktMu + dyArr[dIdx] * step));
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

          // Store market-fitted parameters for log-linear matrix pooling & geometric rate blend
          const statsLam = Math.max(0.20, Math.min(4.5, homeLambda));
          const statsMu = Math.max(0.20, Math.min(4.5, awayMu));
          const blendedMktLam = Math.max(0.20, Math.min(4.5, mktLambda));
          const blendedMktMu = Math.max(0.20, Math.min(4.5, mktMu));

          // Geometric (log-rate) expectation blend preserves multiplicative attack/defense ratios
          homeLambda = Math.exp((1 - marketOddsWeight) * Math.log(statsLam) + marketOddsWeight * Math.log(blendedMktLam));
          awayMu = Math.exp((1 - marketOddsWeight) * Math.log(statsMu) + marketOddsWeight * Math.log(blendedMktMu));
          (marketOdds as any).__statsLam = statsLam;
          (marketOdds as any).__statsMu = statsMu;
          (marketOdds as any).__mktLam = blendedMktLam;
          (marketOdds as any).__mktMu = blendedMktMu;
        }
      }
    }

    // Realistic bounds check
    homeLambda = Math.max(0.20, Math.min(4.5, homeLambda));
    awayMu = Math.max(0.20, Math.min(4.5, awayMu));

    // 6. Dynamic Over-Dispersed Bivariate Dixon-Coles Score Matrix (expands to 12x12 for high-lambda matches to eliminate tail clipping)
    const statsLamForMat = (marketOdds as any)?.__statsLam as number | undefined;
    const statsMuForMat = (marketOdds as any)?.__statsMu as number | undefined;
    const mktLamForMat = (marketOdds as any)?.__mktLam as number | undefined;
    const mktMuForMat = (marketOdds as any)?.__mktMu as number | undefined;
    if (marketOdds && statsLamForMat !== undefined) {
      delete (marketOdds as any).__statsLam;
      delete (marketOdds as any).__statsMu;
      delete (marketOdds as any).__mktLam;
      delete (marketOdds as any).__mktMu;
    }

    const maxRateForGrid = Math.max(homeLambda, awayMu, mktLamForMat ?? 0, mktMuForMat ?? 0);
    const MAX_GOALS = maxRateForGrid > 2.2 || sigmaDisp > 0.19 ? 11 : 9;
    let matrix: number[][];
    if (
      marketOddsWeight > 0 &&
      statsLamForMat !== undefined &&
      statsMuForMat !== undefined &&
      mktLamForMat !== undefined &&
      mktMuForMat !== undefined
    ) {
      // Log-linear (logit-space) pooling of the stats-model and market-fitted score distributions
      const statsMat = buildOverdispersedDCMatrix(statsLamForMat, statsMuForMat, MAX_GOALS);
      const mktMat = buildOverdispersedDCMatrix(mktLamForMat, mktMuForMat, MAX_GOALS);
      matrix = new Array(MAX_GOALS + 1);
      const wMkt = marketOddsWeight;
      const wStats = 1 - wMkt;
      for (let h = 0; h <= MAX_GOALS; h++) {
        const row = new Array<number>(MAX_GOALS + 1);
        matrix[h] = row;
        for (let a = 0; a <= MAX_GOALS; a++) {
          const pS = Math.max(1e-12, statsMat[h][a]);
          const pM = Math.max(1e-12, mktMat[h][a]);
          row[a] = Math.pow(pS, wStats) * Math.pow(pM, wMkt);
        }
      }
    } else {
      matrix = buildOverdispersedDCMatrix(homeLambda, awayMu, MAX_GOALS);
    }

    let sumTotalProb = 0;
    for (let h = 0; h <= MAX_GOALS; h++) {
      for (let a = 0; a <= MAX_GOALS; a++) {
        sumTotalProb += matrix[h][a];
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

    // Single-source-of-truth: Elo, Standings, Schedule, Tactical, and Market Odds are already embedded in (λ, μ).
    // Apply subtle tail temperature dampening ONLY on volatile competitions (V_L > 1.05) so extreme probabilities stay calibrated.
    const volatilityTailTemp = vL > 1.05 ? Math.min(1.20, Math.pow(vL, 0.30 * alpha)) : 1.0;
    let finalHomeWin = homeWinProbRaw;
    let finalDraw = drawProbRaw;
    let finalAwayWin = awayWinProbRaw;
    if (volatilityTailTemp > 1.001) {
      const invT = 1 / volatilityTailTemp;
      finalHomeWin = Math.pow(Math.max(1e-6, finalHomeWin), invT);
      finalDraw = Math.pow(Math.max(1e-6, finalDraw), invT);
      finalAwayWin = Math.pow(Math.max(1e-6, finalAwayWin), invT);
    }

    const sum1X2 = finalHomeWin + finalDraw + finalAwayWin || 1.0;
    finalHomeWin /= sum1X2;
    finalDraw /= sum1X2;
    finalAwayWin /= sum1X2;

    // Point D: Competition-variance Monte Carlo Match Simulation (sigma = sigma_base * V_L)
    // #10: sigma now matches the analytic overdispersion (0.13 * V_L, was
    // 0.22) and iterations are 2000 (350 gave ±2.7pp SE on a 50% prob).
    const sigmaBase = settings?.monteCarloSigmaBase ?? MONTE_CARLO_SIGMA_BASE;
    const monteCarlo = this.simulateMatchMonteCarlo(homeLambda, awayMu, vL, {
      iterations: MONTE_CARLO_ITERATIONS,
      sigmaBase,
      seedKey: `${homeTeam}_${awayTeam}_${volatilityConfig?.leagueId || ''}`,
      rho: RHO,
    });

    const minEvBase = settings?.minEvBase ?? 0.03;
    const kellyBase = settings?.kellyBaseFraction ?? 0.25;
    const volatilityContext: VolatilityCalibrationContext = {
      leagueId: volatilityConfig?.leagueId || standings?.leagueCode || 'DEFAULT',
      leagueName: volatilityConfig?.leagueName || standings?.leagueName,
      volatilityCoefficient: Number(vL.toFixed(3)),
      temperatureAlpha: Number(alpha.toFixed(3)),
      temperature: Number(volatilityTailTemp.toFixed(3)),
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
      rawHistoricalUniverse,
      settings?.rollingMatchWindow || 15,
      settings?.formDecayRate || 0.85,
      homeCSF.recentMatches.length > 0 ? homeCSF.recentMatches : realScrapedH2H?.homeRecentMatches,
      causalFilter
    );
    homeStats.teamStrengthRating = homeCSF.strengthRating;
    homeStats.eloRating = homeElo;
    homeStats.opponentAdjustedXG = homeXGProfile.adjustedXG;
    homeStats.opponentAdjustedXGA = homeXGProfile.adjustedXGA;

    const awayStats = this.computeTeamStats(
      awayTeam,
      rawHistoricalUniverse,
      settings?.rollingMatchWindow || 15,
      settings?.formDecayRate || 0.85,
      awayCSF.recentMatches.length > 0 ? awayCSF.recentMatches : realScrapedH2H?.awayRecentMatches,
      causalFilter
    );
    awayStats.teamStrengthRating = awayCSF.strengthRating;
    awayStats.eloRating = awayElo;
    awayStats.opponentAdjustedXG = awayXGProfile.adjustedXG;
    awayStats.opponentAdjustedXGA = awayXGProfile.adjustedXGA;

    // Apply out-of-sample Platt/logit calibration strictly matching the prediction's regime
    // (never warp Melbet-anchored predictions with STATS_ONLY Platt distortions).
    const effectiveTotalsMarketWeight = marketOddsWeight > 0 ? marketOddsWeight : totalsOnlyMarketWeight;
    const predictionRegime: 'ODDS_ANCHORED' | 'STATS_ONLY' =
      effectiveTotalsMarketWeight > 0 ? 'ODDS_ANCHORED' : 'STATS_ONLY';
    const resolvedCalProfile = getCalibrationProfileForRegime(
      options?.calibrationProfile,
      predictionRegime
    );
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

    // Market odds are NOT re-blended here because log-linear pooling already combined
    // stats and market score distributions coherently across 1X2 + O/U + BTTS + Clean Sheets.
    let calibratedOver15 = over15ProbRaw;
    let calibratedOver25 = over25ProbRaw;
    let calibratedOver35 = over35ProbRaw;
    let calibratedBtts = Math.max(0.01, Math.min(0.99, bttsProbRaw));

    if (volatilityTailTemp > 1.001) {
      const temperBin = (p: number): number => {
        const c = Math.max(0.01, Math.min(0.99, p));
        const z = Math.log(c / (1 - c)) / volatilityTailTemp;
        return Math.max(0.01, Math.min(0.99, 1 / (1 + Math.exp(-z))));
      };
      calibratedOver15 = temperBin(calibratedOver15);
      calibratedOver25 = temperBin(calibratedOver25);
      calibratedOver35 = temperBin(calibratedOver35);
      calibratedBtts = temperBin(calibratedBtts);
    }

    // Phase 3: Strong logit-space reconciliation against Melbet Totals & BTTS odds
    // (works even when only Totals/BTTS Melbet odds exist without full 1X2 odds).
    if (effectiveTotalsMarketWeight > 0) {
      const clampP = (p: number) => Math.max(0.01, Math.min(0.99, p));
      const blendLogit = (pModel: number, pMarket: number, w: number) => {
        const pm = clampP(pModel);
        const pk = clampP(pMarket);
        const z = (1 - w) * Math.log(pm / (1 - pm)) + w * Math.log(pk / (1 - pk));
        return clampP(1 / (1 + Math.exp(-z)));
      };

      if (mktOver15Prob !== undefined) {
        const wO15 = hasPairedOver15
          ? Math.min(0.4, Math.max(0.25, effectiveTotalsMarketWeight * 0.98))
          : Math.min(0.34, effectiveTotalsMarketWeight * 0.58);
        calibratedOver15 = blendLogit(calibratedOver15, mktOver15Prob, wO15);
      }
      if (mktOver25Prob !== undefined) {
        const wO25 = hasPairedOver25
          ? Math.min(0.45, Math.max(0.3, effectiveTotalsMarketWeight * 1.15))
          : Math.min(0.38, effectiveTotalsMarketWeight * 0.65);
        calibratedOver25 = blendLogit(calibratedOver25, mktOver25Prob, wO25);
      }
      if (mktOver35Prob !== undefined) {
        const wO35 = hasPairedOver35
          ? Math.min(0.42, Math.max(0.28, effectiveTotalsMarketWeight * 1.08))
          : Math.min(0.36, effectiveTotalsMarketWeight * 0.62);
        calibratedOver35 = blendLogit(calibratedOver35, mktOver35Prob, wO35);
      }
      if (hasPairedBtts && mktBttsYesProb !== undefined) {
        const wBtts = Math.min(0.5, Math.max(0.35, effectiveTotalsMarketWeight * 1.38));
        calibratedBtts = blendLogit(calibratedBtts, mktBttsYesProb, wBtts);
      }

      // Preserve monotonic Totals ordering before downstream consistency/Platt stages
      calibratedOver15 = clampP(calibratedOver15);
      calibratedOver25 = Math.max(0.01, Math.min(calibratedOver15, calibratedOver25));
      calibratedOver35 = Math.max(0.01, Math.min(calibratedOver25, calibratedOver35));
    }

    // Phase 2: Team-level venue-aware scoring/clean-sheet consistency residual
    // captures blanking vs. steady-scoring teams with identical Poisson goal means.
    let pHomeScoresRaw = 0;
    let pAwayScoresRaw = 0;
    for (let h = 0; h <= MAX_GOALS; h++) {
      for (let a = 0; a <= MAX_GOALS; a++) {
        if (h > 0) pHomeScoresRaw += matrix[h][a];
        if (a > 0) pAwayScoresRaw += matrix[h][a];
      }
    }
    const consistencyOddsWeight = hasPairedBtts
      ? Math.min(1, marketOddsWeight * 1.35)
      : marketOddsWeight;
    const consistencyAdj = this.computeTeamScoringConsistencyAdjustment(
      homeSeasonRecent,
      awaySeasonRecent,
      pHomeScoresRaw,
      pAwayScoresRaw,
      consistencyOddsWeight
    );
    calibratedBtts = Math.max(0.01, Math.min(0.99, calibratedBtts + consistencyAdj.bttsDelta));

    if (resolvedCalProfile) {
      // #5: per-tier × market Platt when the cell exists (>=150 samples),
      // otherwise the global binary profile (see calibration.ts).
      calibratedOver15 = applyPlattCalibration(calibratedOver15, 'OVER_15', resolvedCalProfile, leagueTier);
      calibratedOver25 = applyPlattCalibration(calibratedOver25, 'OVER_25', resolvedCalProfile, leagueTier);
      calibratedOver35 = applyPlattCalibration(calibratedOver35, 'OVER_35', resolvedCalProfile, leagueTier);
      calibratedBtts = applyPlattCalibration(calibratedBtts, 'BTTS_YES', resolvedCalProfile, leagueTier);
      calibrationApplied = true;
    }

    // H2H BTTS post-shift is disabled by default (weight=0) because small 2-season H2H
    // samples add variance and degraded BTTS Brier/Log-Loss in backtest comparison.
    // The 2-season H2H BTTS stats remain attached to measurements.h2h as informational context.
    const h2hBttsAdj = this.applyShrunkH2HBttsAdjustment(
      calibratedBtts,
      h2hBttsAnalysis,
      marketOddsWeight
    );
    calibratedBtts = h2hBttsAdj.adjustedProb;
    if (measurements.h2h) {
      measurements.h2h = {
        ...measurements.h2h,
        h2hBttsAdjustment: h2hBttsAdj.delta,
      };
    }

    // Enforce monotonic threshold invariant (Over 1.5 >= Over 2.5 >= Over 3.5) and
    // BTTS feasibility (P(BTTS Yes) <= P(Over 1.5) because both teams scoring guarantees >= 2 goals).
    calibratedOver15 = Math.max(0.01, Math.min(0.99, calibratedOver15));
    calibratedOver25 = Math.max(0.01, Math.min(calibratedOver15, calibratedOver25));
    calibratedOver35 = Math.max(0.01, Math.min(calibratedOver25, calibratedOver35));
    calibratedBtts = Math.max(
      0.01,
      Math.min(0.99, Math.min(calibratedBtts, Math.max(0.01, calibratedOver15 - 1e-4)))
    );

    // Convergent Damped Iterative Proportional Fitting (IPF) Score Matrix Harmonization:
    // Step bounds [0.60, 1.65] + exponent 0.85 + 48 iterations converge Totals + 1X2 + BTTS cleanly.
    const needsHarmonization =
      (calibrationApplied &&
        (Math.abs(finalHomeWin - homeWinProbRaw) > 5e-4 ||
          Math.abs(finalDraw - drawProbRaw) > 5e-4)) ||
      Math.abs(calibratedOver15 - over15ProbRaw) > 5e-4 ||
      Math.abs(calibratedOver25 - over25ProbRaw) > 5e-4 ||
      Math.abs(calibratedOver35 - over35ProbRaw) > 5e-4 ||
      Math.abs(calibratedBtts - bttsProbRaw) > 5e-4;

    if (needsHarmonization) {
      const bandTargets = [
        Math.max(1e-4, 1 - calibratedOver15),
        Math.max(1e-4, calibratedOver15 - calibratedOver25),
        Math.max(1e-4, calibratedOver25 - calibratedOver35),
        Math.max(1e-4, calibratedOver35),
      ];
      const bttsTargetYes = calibratedBtts;
      const bttsTargetNo = Math.max(1e-4, 1 - calibratedBtts);
      const damp = (ratio: number) => Math.pow(Math.max(0.60, Math.min(1.65, ratio)), 0.85);

      const bandSums = new Float64Array(4);
      const bandFactors = new Float64Array(4);

      for (let iter = 0; iter < 48; iter++) {
        // Pass A: Harmonize 1X2 partitions
        let sumH = 0, sumD = 0, sumA = 0;
        for (let h = 0; h <= MAX_GOALS; h++) {
          const row = matrix[h];
          for (let a = 0; a <= MAX_GOALS; a++) {
            const p = row[a];
            if (h > a) sumH += p;
            else if (h === a) sumD += p;
            else sumA += p;
          }
        }
        const fH = sumH > 1e-7 ? damp(finalHomeWin / sumH) : 1;
        const fD = sumD > 1e-7 ? damp(finalDraw / sumD) : 1;
        const fA = sumA > 1e-7 ? damp(finalAwayWin / sumA) : 1;
        for (let h = 0; h <= MAX_GOALS; h++) {
          const row = matrix[h];
          for (let a = 0; a <= MAX_GOALS; a++) {
            row[a] *= h > a ? fH : h === a ? fD : fA;
          }
        }

        // Pass B: Harmonize disjoint goal-total bands (0-1, 2, 3, 4+)
        bandSums[0] = 0; bandSums[1] = 0; bandSums[2] = 0; bandSums[3] = 0;
        for (let h = 0; h <= MAX_GOALS; h++) {
          const row = matrix[h];
          for (let a = 0; a <= MAX_GOALS; a++) {
            const tot = h + a;
            const b = tot <= 1 ? 0 : tot === 2 ? 1 : tot === 3 ? 2 : 3;
            bandSums[b] += row[a];
          }
        }
        for (let b = 0; b < 4; b++) {
          bandFactors[b] = bandSums[b] > 1e-7 ? damp(bandTargets[b] / bandSums[b]) : 1;
        }
        for (let h = 0; h <= MAX_GOALS; h++) {
          const row = matrix[h];
          for (let a = 0; a <= MAX_GOALS; a++) {
            const tot = h + a;
            const b = tot <= 1 ? 0 : tot === 2 ? 1 : tot === 3 ? 2 : 3;
            row[a] *= bandFactors[b];
          }
        }

        // Pass C: Harmonize BTTS Yes / No partitions
        let sumBYes = 0, sumBNo = 0;
        for (let h = 0; h <= MAX_GOALS; h++) {
          const row = matrix[h];
          for (let a = 0; a <= MAX_GOALS; a++) {
            if (h > 0 && a > 0) sumBYes += row[a];
            else sumBNo += row[a];
          }
        }
        const fBYes = sumBYes > 1e-7 ? damp(bttsTargetYes / sumBYes) : 1;
        const fBNo = sumBNo > 1e-7 ? damp(bttsTargetNo / sumBNo) : 1;
        for (let h = 0; h <= MAX_GOALS; h++) {
          const row = matrix[h];
          for (let a = 0; a <= MAX_GOALS; a++) {
            row[a] *= h > 0 && a > 0 ? fBYes : fBNo;
          }
        }

        // Check simultaneous marginal convergence across 1X2, ALL Totals lines (O1.5/O2.5/O3.5), and BTTS
        let cH = 0, cD = 0, cO15 = 0, cO25 = 0, cO35 = 0, cB = 0, cTot = 0;
        for (let h = 0; h <= MAX_GOALS; h++) {
          const row = matrix[h];
          for (let a = 0; a <= MAX_GOALS; a++) {
            const p = row[a];
            cTot += p;
            if (h > a) cH += p;
            else if (h === a) cD += p;
            const tot = h + a;
            if (tot > 1) cO15 += p;
            if (tot > 2) cO25 += p;
            if (tot > 3) cO35 += p;
            if (h > 0 && a > 0) cB += p;
          }
        }
        const inv = 1 / (cTot || 1);
        const maxErr = Math.max(
          Math.abs(cH * inv - finalHomeWin),
          Math.abs(cD * inv - finalDraw),
          Math.abs(cO15 * inv - calibratedOver15),
          Math.abs(cO25 * inv - calibratedOver25),
          Math.abs(cO35 * inv - calibratedOver35),
          Math.abs(cB * inv - bttsTargetYes)
        );
        if (maxErr < 1e-5) break;
      }
    }

    // Final normalization & Single Source of Truth: recompute ALL exported headline metrics & xG strictly FROM matrix
    let normSum = 0;
    for (let h = 0; h <= MAX_GOALS; h++) {
      for (let a = 0; a <= MAX_GOALS; a++) {
        normSum += matrix[h][a];
      }
    }
    const scoresList: CorrectScoreProb[] = [];
    let matHomeWin = 0;
    let matDraw = 0;
    let matAwayWin = 0;
    let matOver15 = 0;
    let matOver25 = 0;
    let matOver35 = 0;
    let matBtts = 0;
    let matHomeXG = 0;
    let matAwayXG = 0;

    for (let h = 0; h <= MAX_GOALS; h++) {
      for (let a = 0; a <= MAX_GOALS; a++) {
        const pNorm = matrix[h][a] / (normSum || 1.0);
        matrix[h][a] = Number(pNorm.toFixed(4));
        matHomeXG += h * pNorm;
        matAwayXG += a * pNorm;
        if (h > a) matHomeWin += pNorm;
        else if (h === a) matDraw += pNorm;
        else matAwayWin += pNorm;
        const tot = h + a;
        if (tot > 1.5) matOver15 += pNorm;
        if (tot > 2.5) matOver25 += pNorm;
        if (tot > 3.5) matOver35 += pNorm;
        if (h > 0 && a > 0) matBtts += pNorm;

        scoresList.push({
          homeGoals: h,
          awayGoals: a,
          score: `${h}-${a}`,
          probability: Number(pNorm.toFixed(4)),
        });
      }
    }
    // #1: stats-only probabilities from the stats-only scoreline matrix
    // (no market blend, no Platt, no IPF). These — not the blended headline
    // probabilities — are the basis for EV, best value and CLV downstream.
    const statsMatRaw = buildOverdispersedDCMatrix(statsHomeLambda, statsAwayMu, MAX_GOALS);
    let statsMatSum = 0;
    for (let h = 0; h <= MAX_GOALS; h++) for (let a = 0; a <= MAX_GOALS; a++) statsMatSum += statsMatRaw[h][a];
    let statsHomeWin = 0, statsDraw = 0, statsAwayWin = 0, statsOver15 = 0, statsOver25 = 0, statsOver35 = 0, statsBtts = 0;
    const statsMatrix: number[][] = [];
    for (let h = 0; h <= MAX_GOALS; h++) {
      const row: number[] = [];
      for (let a = 0; a <= MAX_GOALS; a++) {
        const pN = statsMatRaw[h][a] / (statsMatSum || 1);
        row.push(Number(pN.toFixed(4)));
        if (h > a) statsHomeWin += pN; else if (h === a) statsDraw += pN; else statsAwayWin += pN;
        const tot = h + a;
        if (tot > 1.5) statsOver15 += pN;
        if (tot > 2.5) statsOver25 += pN;
        if (tot > 3.5) statsOver35 += pN;
        if (h > 0 && a > 0) statsBtts += pN;
      }
      statsMatrix.push(row);
    }

    scoresList.sort((a, b) => b.probability - a.probability);
    const topCorrectScores = scoresList.slice(0, 5);

    const prediction: PoissonPrediction = {
      homeXG: Number(matHomeXG.toFixed(2)),
      awayXG: Number(matAwayXG.toFixed(2)),
      homeWinProb: Number(matHomeWin.toFixed(3)),
      drawProb: Number(matDraw.toFixed(3)),
      awayWinProb: Number(matAwayWin.toFixed(3)),
      over15Prob: Number(matOver15.toFixed(3)),
      over25Prob: Number(matOver25.toFixed(3)),
      over35Prob: Number(matOver35.toFixed(3)),
      bttsProb: Number(matBtts.toFixed(3)),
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
      // #1 stats-only probabilities (EV / value / CLV use these).
      statsHomeWinProb: Number(statsHomeWin.toFixed(3)),
      statsDrawProb: Number(statsDraw.toFixed(3)),
      statsAwayWinProb: Number(statsAwayWin.toFixed(3)),
      statsOver15Prob: Number(statsOver15.toFixed(3)),
      statsOver25Prob: Number(statsOver25.toFixed(3)),
      statsOver35Prob: Number(statsOver35.toFixed(3)),
      statsBttsProb: Number(statsBtts.toFixed(3)),
      statsProbabilityMatrix: statsMatrix,
      marketBlendWeight: Number(marketOddsWeight.toFixed(3)),
      oddsCapturedAt: marketOdds?.oddsCapturedAt || marketOdds?.fetchedAt,
      oddsAgeMinutes: marketOdds?.oddsAgeMinutes,
      // #2: MLE lambda when the parallel source ran (flag-gated).
      mleHomeLambda,
      mleAwayMu,
      // Fix 6: mark thin-data predictions so calculateMarkets caps the
      // conviction at LOW, doubles the EV bar for a pick, and downstream
      // consumers (featured accumulators) can exclude them.
      thinDataShrunk: thinDataShrinkage > 0 ? true : undefined,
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
    return calculatePredictionMarkets(prediction, settings, homeTeam, awayTeam, marketOddsOverride, options);
  }

  // =========================================================================
  // BACKWARD-COMPATIBLE STATS HELPERS
  // =========================================================================

  public static computeTeamStats(
    teamName: string,
    allMatches: HistoricalMatch[],
    windowLimit = 8,
    formDecayRate = 0.88,
    scrapedRecentMatches?: TeamFormMatch[],
    causalFilter?: CausalFilterSpec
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
      const teamMatches = this.getTeamSortedHistoricalMatches(teamName, allMatches, undefined, causalFilter)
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
    competitionContext?: CompetitionContext | string | null,
    causalFilter?: CausalFilterSpec
  ): HeadToHeadMeasurement {
    const nowMs = Date.now();
    const twoYearsAgoTime = nowMs - 730 * 24 * 60 * 60 * 1000;
    const homeCohort = resolveTeamCohort(homeTeam, competitionContext);
    const awayCohort = resolveTeamCohort(awayTeam, competitionContext);

    const homeHist = getTeamHistoricalMatches(homeTeam, allMatches, competitionContext);
    const awayHist = homeHist.length > 0 ? getTeamHistoricalMatches(awayTeam, allMatches, competitionContext) : [];

    const h2hEntries: Array<{ match: HistoricalMatch; isHomeFixture: boolean; dateMs: number }> = [];
    if (homeHist.length > 0 && awayHist.length > 0) {
      const awaySet = new Set(awayHist);
      for (let i = 0; i < homeHist.length; i++) {
        const m = homeHist[i];
        if (!awaySet.has(m)) continue;
        if (causalFilter && !this.isMatchStrictlyPrior(m, causalFilter)) continue;
        const alignment = resolveFixtureAlignment(homeTeam, awayTeam, m.homeTeam, m.awayTeam);
        if (!alignment.matched) continue;
        const mHome = alignment.isHomeFixture ? m.homeTeam : m.awayTeam;
        const mAway = alignment.isHomeFixture ? m.awayTeam : m.homeTeam;
        const mComp: CompetitionContext = { div: m.div, leagueName: m.leagueName };
        if (
          resolveTeamCohort(mHome, mComp) !== homeCohort ||
          resolveTeamCohort(mAway, mComp) !== awayCohort
        ) {
          continue;
        }
        const mTime = m.matchDate ? this.getDateMs(m.matchDate) : 0;
        if (mTime > 0 && mTime < twoYearsAgoTime) continue;
        h2hEntries.push({ match: m, isHomeFixture: alignment.isHomeFixture, dateMs: mTime });
      }
      if (h2hEntries.length > 1) {
        h2hEntries.sort((a, b) => b.dateMs - a.dateMs);
      }
    }

    let homeWins = 0;
    let draws = 0;
    let awayWins = 0;
    let homeGoalsTotal = 0;
    let awayGoalsTotal = 0;
    let bttsCount = 0;
    let weightedWinDiff = 0;
    let weightedGoalDiff = 0;
    let weightTotal = 0;
    const recentH2H: HeadToHeadMatchRecord[] = [];

    for (let i = 0; i < h2hEntries.length; i++) {
      const { match: m, isHomeFixture, dateMs: dMs } = h2hEntries[i];
      const hGoals = isHomeFixture ? m.fthg : m.ftag;
      const aGoals = isHomeFixture ? m.ftag : m.fthg;
      homeGoalsTotal += hGoals;
      awayGoalsTotal += aGoals;
      if (hGoals > 0 && aGoals > 0) bttsCount++;

      if (hGoals > aGoals) homeWins++;
      else if (aGoals > hGoals) awayWins++;
      else draws++;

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

    const matchesCount = h2hEntries.length;
    const homeGoalsAvg = matchesCount > 0 ? Number((homeGoalsTotal / matchesCount).toFixed(2)) : 0;
    const awayGoalsAvg = matchesCount > 0 ? Number((awayGoalsTotal / matchesCount).toFixed(2)) : 0;
    const bttsRate = matchesCount > 0 ? Number((bttsCount / matchesCount).toFixed(3)) : 0;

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
      h2hBttsCount: bttsCount,
      h2hBttsTotal: matchesCount,
      h2hBttsRate: bttsRate,
      recentH2H,
    };
  }

  /**
   * Analyses direct H2H matches from the last 2 seasons (730 days) across both
   * scraped recentH2H records and historical matches (deduplicated, cohort-isolated,
   * and strictly causal when beforeDate is provided) to measure whether both teams scored.
   */
  public static computeH2HBttsAnalysis(
    homeTeam: string,
    awayTeam: string,
    scrapedRecentH2H: HeadToHeadMatchRecord[] | undefined,
    historicalMatches: HistoricalMatch[],
    options?: {
      referenceMs?: number;
      beforeDate?: string;
      excludeCleanId?: string;
      competitionContext?: CompetitionContext | string | null;
    }
  ): {
    bttsCount: number;
    bttsTotal: number;
    bttsRate: number;
    weightedBttsRate: number;
    weightedTotal: number;
  } {
    const refNowMs = options?.referenceMs && options.referenceMs > 0 ? options.referenceMs : Date.now();
    const twoYearsAgoMs = refNowMs - 730 * 24 * 60 * 60 * 1000;
    const beforeDateStr = options?.beforeDate ? normalizeDateStr(options.beforeDate) : '';
    const excludeCleanId = options?.excludeCleanId || '';
    const compCtx = options?.competitionContext;
    const homeCohort = resolveTeamCohort(homeTeam, compCtx);
    const awayCohort = resolveTeamCohort(awayTeam, compCtx);

    const seen = new Set<string>();
    let bttsCount = 0;
    let bttsTotal = 0;
    let weightedBtts = 0;
    let weightedTotal = 0;

    const recordMatch = (
      dateRaw: string | undefined,
      matchHome: string,
      matchAway: string,
      homeGoals: number,
      awayGoals: number,
      mComp?: CompetitionContext | string | null
    ) => {
      if (!Number.isFinite(homeGoals) || !Number.isFinite(awayGoals)) return;
      if (homeGoals < 0 || awayGoals < 0) return;

      const dStr = dateRaw ? normalizeDateStr(dateRaw) : '';
      if (beforeDateStr && dStr && dStr >= beforeDateStr) return;

      const dMs = dStr ? this.getDateMs(dStr) : 0;
      if (dMs > 0) {
        if (dMs < twoYearsAgoMs) return;
        if (dMs > refNowMs + 86400000) return;
      }

      const alignment = resolveFixtureAlignment(homeTeam, awayTeam, matchHome, matchAway);
      if (!alignment.matched) return;

      if (mComp) {
        const alignedHome = alignment.isHomeFixture ? matchHome : matchAway;
        const alignedAway = alignment.isHomeFixture ? matchAway : matchHome;
        if (
          resolveTeamCohort(alignedHome, mComp) !== homeCohort ||
          resolveTeamCohort(alignedAway, mComp) !== awayCohort
        ) {
          return;
        }
      }

      const hg = alignment.isHomeFixture ? homeGoals : awayGoals;
      const ag = alignment.isHomeFixture ? awayGoals : homeGoals;
      const dedupeKey = `${dStr || 'nodate'}|${hg}-${ag}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);

      const ageYears = dMs > 0 ? Math.max(0, (refNowMs - dMs) / (365 * 86400000)) : 1.0;
      const wt = Math.exp(-ageYears * 0.45);
      const isBtts = hg > 0 && ag > 0 ? 1 : 0;

      bttsCount += isBtts;
      bttsTotal += 1;
      weightedBtts += isBtts * wt;
      weightedTotal += wt;
    };

    if (Array.isArray(scrapedRecentH2H)) {
      for (const r of scrapedRecentH2H) {
        const parts = (r.score || '').split('-');
        if (parts.length !== 2) continue;
        const g1 = parseInt(parts[0], 10);
        const g2 = parseInt(parts[1], 10);
        if (isNaN(g1) || isNaN(g2)) continue;
        const mComp = r.competition ? { leagueName: r.competition } : undefined;
        recordMatch(r.date, r.homeTeam, r.awayTeam, g1, g2, mComp);
      }
    }

    if (historicalMatches.length > 0) {
      const homeCandidates = getTeamHistoricalMatches(homeTeam, historicalMatches, compCtx);
      if (homeCandidates.length > 0) {
        const awayCandidates = getTeamHistoricalMatches(awayTeam, historicalMatches, compCtx);
        if (awayCandidates.length > 0) {
          const awaySet = new Set(awayCandidates);
          for (let i = 0; i < homeCandidates.length; i++) {
            const m = homeCandidates[i];
            if (!awaySet.has(m)) continue;
            if (excludeCleanId && m.id && this.cleanHistId(m.id) === excludeCleanId) continue;
            recordMatch(m.matchDate, m.homeTeam, m.awayTeam, m.fthg, m.ftag, {
              div: m.div,
              leagueName: m.leagueName,
            });
          }
        }
      }
    }

    return {
      bttsCount,
      bttsTotal,
      bttsRate: bttsTotal > 0 ? Number((bttsCount / bttsTotal).toFixed(3)) : 0,
      weightedBttsRate: weightedTotal > 0 ? weightedBtts / weightedTotal : 0,
      weightedTotal,
    };
  }

  /**
   * Applies an optional shrunk Beta-Bernoulli posterior shift from 2-season H2H BTTS
   * history onto the baseline model BTTS probability.
   * Defaults to weight=0 (display-only) after out-of-sample backtest comparison showed
   * small-sample H2H BTTS adjustments degraded BTTS log-loss/Brier score.
   */
  public static applyShrunkH2HBttsAdjustment(
    baseBttsProb: number,
    analysis: { bttsTotal: number; weightedBttsRate: number; weightedTotal: number },
    marketOddsWeight = 0,
    options?: { weight?: number }
  ): { adjustedProb: number; delta: number } {
    const safeBase = Math.max(0.01, Math.min(0.99, baseBttsProb));
    const weight = Math.max(0, Math.min(1, options?.weight ?? 0));
    if (weight <= 0 || analysis.bttsTotal <= 0 || analysis.weightedTotal <= 0) {
      return { adjustedProb: safeBase, delta: 0 };
    }
    const PRIOR_STRENGTH = 8.0;
    const MAX_SHIFT = 0.045;
    const shrink = analysis.weightedTotal / (analysis.weightedTotal + PRIOR_STRENGTH);
    const regimeScale = 1 - Math.max(0, Math.min(1, marketOddsWeight)) * 0.5;
    const rawDelta = (analysis.weightedBttsRate - safeBase) * shrink * regimeScale * weight;
    const clampedDelta = Math.max(-MAX_SHIFT, Math.min(MAX_SHIFT, rawDelta));
    const adjustedProb = Math.max(0.01, Math.min(0.99, safeBase + clampedDelta));
    return {
      adjustedProb,
      delta: Number((adjustedProb - safeBase).toFixed(4)),
    };
  }

  /**
   * Computes a heavily shrunk team-level scoring & conceding consistency BTTS residual.
   * Distinguishes steady-scoring teams (high P(GF>0)) from streaky/blank-prone teams
   * sharing the exact same Poisson goal mean, using venue-aware recency-weighted form.
   */
  public static computeTeamScoringConsistencyAdjustment(
    homeRecent: TeamFormMatch[] | undefined,
    awayRecent: TeamFormMatch[] | undefined,
    pHomeScoresBase: number,
    pAwayScoresBase: number,
    marketOddsWeight = 0
  ): {
    bttsDelta: number;
    homeScoresDelta: number;
    awayScoresDelta: number;
    active: boolean;
  } {
    const summarizeTeam = (matches: TeamFormMatch[] | undefined, targetIsHome: boolean) => {
      if (!Array.isArray(matches) || matches.length < 6) {
        return { n: 0, wTot: 0, scoringResidual: 0, concedingResidual: 0 };
      }
      let n = 0;
      let wTot = 0;
      let wGf = 0;
      let wGa = 0;
      let wScored = 0;
      let wConceded = 0;

      const limit = Math.min(matches.length, 24);
      for (let i = 0; i < limit; i++) {
        const m = matches[i];
        if (!m || !Number.isFinite(m.goalsFor) || !Number.isFinite(m.goalsAgainst)) continue;
        const venueMult = m.isHome === targetIsHome ? 1.35 : 0.9;
        const wt = Math.exp(-i * 0.06) * venueMult;
        n++;
        wTot += wt;
        wGf += m.goalsFor * wt;
        wGa += m.goalsAgainst * wt;
        wScored += (m.goalsFor > 0 ? 1 : 0) * wt;
        wConceded += (m.goalsAgainst > 0 ? 1 : 0) * wt;
      }

      if (n < 6 || wTot <= 0) {
        return { n, wTot, scoringResidual: 0, concedingResidual: 0 };
      }
      const meanGf = Math.max(0.05, wGf / wTot);
      const meanGa = Math.max(0.05, wGa / wTot);
      const empScored = wScored / wTot;
      const empConceded = wConceded / wTot;
      const poisScored = 1 - Math.exp(-meanGf);
      const poisConceded = 1 - Math.exp(-meanGa);
      return {
        n,
        wTot,
        scoringResidual: empScored - poisScored,
        concedingResidual: empConceded - poisConceded,
      };
    };

    const hSum = summarizeTeam(homeRecent, true);
    const aSum = summarizeTeam(awayRecent, false);
    if (hSum.n < 6 || aSum.n < 6) {
      return { bttsDelta: 0, homeScoresDelta: 0, awayScoresDelta: 0, active: false };
    }

    const PRIOR_N = 14.0;
    const MAX_TEAM_DELTA = 0.03;
    const hShrink = hSum.wTot / (hSum.wTot + PRIOR_N);
    const aShrink = aSum.wTot / (aSum.wTot + PRIOR_N);
    const regimeScale = 1 - Math.max(0, Math.min(1, marketOddsWeight)) * 0.55;

    const rawHomeDelta =
      (0.55 * hSum.scoringResidual * hShrink + 0.45 * aSum.concedingResidual * aShrink) *
      regimeScale;
    const rawAwayDelta =
      (0.55 * aSum.scoringResidual * aShrink + 0.45 * hSum.concedingResidual * hShrink) *
      regimeScale;

    const homeScoresDelta = Math.max(-MAX_TEAM_DELTA, Math.min(MAX_TEAM_DELTA, rawHomeDelta));
    const awayScoresDelta = Math.max(-MAX_TEAM_DELTA, Math.min(MAX_TEAM_DELTA, rawAwayDelta));

    const safeH = Math.max(0.05, Math.min(0.99, pHomeScoresBase));
    const safeA = Math.max(0.05, Math.min(0.99, pAwayScoresBase));
    const rawBttsDelta = homeScoresDelta * safeA + awayScoresDelta * safeH;
    const bttsDelta = Math.max(-0.045, Math.min(0.045, rawBttsDelta));

    return {
      bttsDelta: Number(bttsDelta.toFixed(4)),
      homeScoresDelta: Number(homeScoresDelta.toFixed(4)),
      awayScoresDelta: Number(awayScoresDelta.toFixed(4)),
      active: Math.abs(bttsDelta) > 1e-4,
    };
  }
}
