import {
  cleanStr,
  classifyLeagueTier,
  getCompetitionHomeAdvantageScale,
  getLeagueAliases,
} from './leagueMapper.js';
import { evaluateMarketOutcome } from './marketEvaluator.js';
import { fitHomeAdvantageScale } from './engineTuning.js';
import {
  Fixture,
  HistoricalMatch,
  LeagueRuleContext,
  LeagueRuleProfile,
  LeagueRuleTier,
  LeagueVolatilityRecord,
} from './types.js';

export const DEFAULT_DIXON_COLES_RHO = -0.065;

export interface DixonColesRhoCounters {
  n: number;
  sumH: number;
  sumA: number;
  c00: number;
  c10: number;
  c01: number;
  c11: number;
}

export function estimateEmpiricalDixonColesRhoFromCounters(
  counters: DixonColesRhoCounters,
  priorRho = DEFAULT_DIXON_COLES_RHO
): number {
  const { n, sumH, sumA, c00, c10, c01, c11 } = counters;
  if (n < 30) return priorRho;

  const lam = Math.max(0.5, Math.min(3.2, sumH / n));
  const mu = Math.max(0.4, Math.min(3.0, sumA / n));
  const p00 = Math.exp(-lam - mu);
  const p10 = lam * p00;
  const p01 = mu * p00;
  const p11 = lam * mu * p00;

  let bestRho = priorRho;
  let bestLL = -Infinity;

  for (let step = -18; step <= 6; step++) {
    const rho = Number((step * 0.01).toFixed(2));
    const tau00 = 1 - lam * mu * rho;
    const tau10 = 1 + mu * rho;
    const tau01 = 1 + lam * rho;
    const tau11 = 1 - rho;
    if (tau00 <= 0.05 || tau10 <= 0.05 || tau01 <= 0.05 || tau11 <= 0.05) continue;

    const z =
      1 +
      p00 * (tau00 - 1) +
      p10 * (tau10 - 1) +
      p01 * (tau01 - 1) +
      p11 * (tau11 - 1);
    if (z <= 0.05) continue;

    const ll =
      c00 * Math.log(tau00) +
      c10 * Math.log(tau10) +
      c01 * Math.log(tau01) +
      c11 * Math.log(tau11) -
      n * Math.log(z);

    if (ll > bestLL) {
      bestLL = ll;
      bestRho = rho;
    }
  }

  const shrunk = (n * bestRho + 120 * priorRho) / (n + 120);
  return Number(Math.max(-0.18, Math.min(0.06, shrunk)).toFixed(4));
}

export function estimateEmpiricalDixonColesRho(
  leagueMatches: Array<{ fthg: number; ftag: number }>,
  priorRho = DEFAULT_DIXON_COLES_RHO
): number {
  if (!leagueMatches || leagueMatches.length < 30) {
    return priorRho;
  }

  const counters: DixonColesRhoCounters = {
    n: 0,
    sumH: 0,
    sumA: 0,
    c00: 0,
    c10: 0,
    c01: 0,
    c11: 0,
  };

  for (const m of leagueMatches) {
    if (!Number.isFinite(m.fthg) || !Number.isFinite(m.ftag)) continue;
    counters.n++;
    counters.sumH += m.fthg;
    counters.sumA += m.ftag;
    if (m.fthg === 0 && m.ftag === 0) counters.c00++;
    else if (m.fthg === 1 && m.ftag === 0) counters.c10++;
    else if (m.fthg === 0 && m.ftag === 1) counters.c01++;
    else if (m.fthg === 1 && m.ftag === 1) counters.c11++;
  }

  return estimateEmpiricalDixonColesRhoFromCounters(counters, priorRho);
}

export interface TierRulePrior {
  tier: LeagueRuleTier;
  tierLabel: string;
  shortLabel: string;
  baselineAvgGoals: number;
  baselineDrawRate: number;
  baselineHomeWinRate: number;
  goalScale: number;
  homeAdvScale: number;
  oneX2Penalty: number;
  safeMarketBoost: number;
  minTeamDepth: number;
  minActionableProb: number;
  straight1X2MinProb: number;
  overUnderPenalty: number;
  overUnderMinProb: number;
  defaultNote: string;
}

export const TIER_RULE_PRIORS: Record<LeagueRuleTier, TierRulePrior> = {
  TOP_DOMESTIC: {
    tier: 'TOP_DOMESTIC',
    tierLabel: 'Top Domestic',
    shortLabel: 'Top Tier',
    baselineAvgGoals: 2.72,
    baselineDrawRate: 0.255,
    baselineHomeWinRate: 0.45,
    goalScale: 0.97,
    homeAdvScale: 1.0,
    oneX2Penalty: 0.03,
    safeMarketBoost: 0.012,
    minTeamDepth: 3,
    minActionableProb: 0.64,
    straight1X2MinProb: 0.6,
    overUnderPenalty: 0.005,
    overUnderMinProb: 0.62,
    defaultNote: 'Standard domestic prior with calibrated 1X2 safety margin',
  },
  SECONDARY_DOMESTIC: {
    tier: 'SECONDARY_DOMESTIC',
    tierLabel: 'Secondary Division',
    shortLabel: 'Tier 2',
    baselineAvgGoals: 2.55,
    baselineDrawRate: 0.275,
    baselineHomeWinRate: 0.435,
    goalScale: 0.95,
    homeAdvScale: 0.96,
    oneX2Penalty: 0.05,
    safeMarketBoost: 0.016,
    minTeamDepth: 3,
    minActionableProb: 0.66,
    straight1X2MinProb: 0.63,
    overUnderPenalty: 0.012,
    overUnderMinProb: 0.63,
    defaultNote: 'Higher draw variance · Double Chance & Over 1.5 preferred',
  },
  LOWER_NON_LEAGUE: {
    tier: 'LOWER_NON_LEAGUE',
    tierLabel: 'Lower / Non-League',
    shortLabel: 'Non-League',
    baselineAvgGoals: 2.60,
    baselineDrawRate: 0.27,
    baselineHomeWinRate: 0.425,
    goalScale: 0.92,
    homeAdvScale: 0.90,
    oneX2Penalty: 0.085,
    safeMarketBoost: 0.02,
    minTeamDepth: 4,
    minActionableProb: 0.70,
    straight1X2MinProb: 0.68,
    overUnderPenalty: 0.025,
    overUnderMinProb: 0.66,
    defaultNote: 'Semi-pro variance · strict Skip below 70% & depth ≥4',
  },
  CUP_QUALIFIER: {
    tier: 'CUP_QUALIFIER',
    tierLabel: 'Cup & Qualifier',
    shortLabel: 'Cup / Qual',
    baselineAvgGoals: 2.48,
    baselineDrawRate: 0.285,
    baselineHomeWinRate: 0.415,
    goalScale: 0.91,
    homeAdvScale: 0.74,
    oneX2Penalty: 0.09,
    safeMarketBoost: 0.022,
    minTeamDepth: 3,
    minActionableProb: 0.68,
    straight1X2MinProb: 0.66,
    overUnderPenalty: 0.02,
    overUnderMinProb: 0.65,
    defaultNote: 'Knockout/qualifier draw risk · dampened xG & HA (0.74×)',
  },
  INTERNATIONAL_FRIENDLY: {
    tier: 'INTERNATIONAL_FRIENDLY',
    tierLabel: 'Friendly',
    shortLabel: 'Friendly',
    baselineAvgGoals: 2.52,
    baselineDrawRate: 0.275,
    baselineHomeWinRate: 0.39,
    goalScale: 0.90,
    homeAdvScale: 0.5,
    oneX2Penalty: 0.10,
    safeMarketBoost: 0.018,
    minTeamDepth: 4,
    minActionableProb: 0.72,
    straight1X2MinProb: 0.70,
    overUnderPenalty: 0.03,
    overUnderMinProb: 0.68,
    defaultNote: 'Friendly rotation risk · halved HA (0.50×) & strict Skip <72%',
  },
  YOUTH_RESERVE: {
    tier: 'YOUTH_RESERVE',
    tierLabel: 'Youth & Reserve',
    shortLabel: 'Youth / Res',
    baselineAvgGoals: 2.85,
    baselineDrawRate: 0.245,
    baselineHomeWinRate: 0.43,
    goalScale: 0.94,
    homeAdvScale: 0.85,
    oneX2Penalty: 0.08,
    safeMarketBoost: 0.018,
    minTeamDepth: 4,
    minActionableProb: 0.70,
    straight1X2MinProb: 0.68,
    overUnderPenalty: 0.025,
    overUnderMinProb: 0.66,
    defaultNote: 'High-turnover youth/reserve squads · strict Skip <70% & depth ≥4',
  },
  WOMEN_SENIOR: {
    tier: 'WOMEN_SENIOR',
    tierLabel: 'Women Senior',
    shortLabel: 'Women',
    baselineAvgGoals: 2.75,
    baselineDrawRate: 0.22,
    baselineHomeWinRate: 0.445,
    goalScale: 0.95,
    homeAdvScale: 0.94,
    oneX2Penalty: 0.05,
    safeMarketBoost: 0.016,
    minTeamDepth: 3,
    minActionableProb: 0.66,
    straight1X2MinProb: 0.64,
    overUnderPenalty: 0.012,
    overUnderMinProb: 0.63,
    defaultNote: 'Women senior prior · calibrated goals & strict depth ≥3',
  },
  NOVELTY_SMALL_SIDED: {
    tier: 'NOVELTY_SMALL_SIDED',
    tierLabel: 'Small-Sided',
    shortLabel: 'Small-Sided',
    baselineAvgGoals: 4.5,
    baselineDrawRate: 0.16,
    baselineHomeWinRate: 0.45,
    goalScale: 1.0,
    homeAdvScale: 0.75,
    oneX2Penalty: 0.1,
    safeMarketBoost: 0.015,
    minTeamDepth: 5,
    minActionableProb: 0.74,
    straight1X2MinProb: 0.72,
    overUnderPenalty: 0.04,
    overUnderMinProb: 0.70,
    defaultNote: 'Novelty format · high variance, strict Skip <74%',
  },
};

const TOP_DOMESTIC_PATTERNS = [
  /\b(?:premier league|la liga|laliga|serie a|bundesliga|ligue 1|eredivisie|primeira liga|pro league|jupiler|premiership|super lig|süper lig|liga portugal|a-league|j1 league|k league 1|saudi pro league|liga mx)\b/i,
];
const TOP_DOMESTIC_CODES = new Set(['E0', 'SP1', 'I1', 'D1', 'F1', 'NL1', 'PO1', 'B1', 'SC0', 'T1', 'G1']);

const SECONDARY_DOMESTIC_PATTERNS = [
  /\b(?:championship|league one|league two|serie b|serie c|segunda|laliga2|2\. bundesliga|3\. liga|ligue 2|eerste divisie|liga portugal 2|challenge league|superette|2\. liga|j2 league|k league 2|primera b|nacional|b nacional|division 2|second division|2nd division|first division)\b/i,
];
const SECONDARY_DOMESTIC_CODES = new Set(['E1', 'E2', 'E3', 'SP2', 'I2', 'D2', 'F2', 'SC1', 'SC2', 'B2']);

const LOWER_NON_LEAGUE_PATTERNS = [
  /\b(?:national league|national championship|campeonato de portugal|isthmian|southern league|northern premier|npl|regional|oberliga|regionalliga|segunda\s+(?:federaci[oó]n|rfef)|tercera|serie d|national 2|national 3|liga 3|liga 4|liga alef|liga bet|liga nusantara|division 3|division 4|3\. division|4\. division|county|amateur|non-?league|nifl championship|division one|league two|nigeria nnl|sierra leone|bangladesh|sudan|republic\s+of\s+(?:the\s+)?congo|congo)\b/i,
];
const LOWER_NON_LEAGUE_CODES = new Set(['EC']);

const FRIENDLY_PATTERN = /\b(?:friendly|friendlies|club\s+friendly|international\s+friendly)\b/i;
const CUP_QUALIFIER_PATTERN =
  /\b(?:champions league|europa league|conference league|nations league|qualification|qualifiers|world cup|euro u|afcon|africa cup|asian cup|concacaf|copa america|libertadores|sudamericana|play\s*offs?|play-?in|preliminary|trophy|fa cup|efl cup|carabao|copa del rey|dfb pokal|coupe de france|coppa italia|copa |pokal|coupe|coppa|shield|super cup)\b/i;

export function classifyDetailedLeagueTier(
  league?: string | null,
  leagueName?: string | null,
  stage?: string | null
): LeagueRuleTier {
  const baseTier = classifyLeagueTier(league, leagueName, stage);
  if (baseTier === 'NOVELTY_SMALL_SIDED') return 'NOVELTY_SMALL_SIDED';
  if (baseTier === 'YOUTH_ACADEMY') return 'YOUTH_RESERVE';

  const codeUpper = String(league || '').trim().toUpperCase();
  const text = [league, leagueName, stage]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (FRIENDLY_PATTERN.test(text)) return 'INTERNATIONAL_FRIENDLY';
  if (baseTier === 'WOMEN_SENIOR') return 'WOMEN_SENIOR';
  if (
    CUP_QUALIFIER_PATTERN.test(text) ||
    ['UCL', 'UEL', 'UCOL', 'CDF', 'CDR', 'DFB', 'FAC', 'EFL', 'WCQ', 'ECQ', 'UNL'].includes(codeUpper)
  ) {
    return 'CUP_QUALIFIER';
  }
  if (LOWER_NON_LEAGUE_CODES.has(codeUpper) || LOWER_NON_LEAGUE_PATTERNS.some((p) => p.test(text))) {
    return 'LOWER_NON_LEAGUE';
  }
  if (SECONDARY_DOMESTIC_CODES.has(codeUpper) || SECONDARY_DOMESTIC_PATTERNS.some((p) => p.test(text))) {
    return 'SECONDARY_DOMESTIC';
  }
  if (TOP_DOMESTIC_CODES.has(codeUpper) || TOP_DOMESTIC_PATTERNS.some((p) => p.test(text))) {
    return 'TOP_DOMESTIC';
  }

  return 'SECONDARY_DOMESTIC';
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return (lo + hi) * 0.5;
  return Math.max(lo, Math.min(hi, v));
}

export function buildRuleFromTierPrior(
  leagueId: string,
  leagueName: string,
  stage?: string | null,
  updatedAt?: string
): LeagueRuleProfile {
  const tier = classifyDetailedLeagueTier(leagueId, leagueName, stage);
  const prior = TIER_RULE_PRIORS[tier];
  const compHaScale = getCompetitionHomeAdvantageScale(leagueId, leagueName, stage);
  const homeAdvScale = Number(Math.min(prior.homeAdvScale, compHaScale).toFixed(3));

  return {
    league_id: leagueId || leagueName || 'DEFAULT',
    league_name: leagueName || leagueId || 'DEFAULT',
    tier,
    tier_label: prior.tierLabel,
    source: 'TIER_PRIOR',
    sample_size: 0,
    settled_predictions_count: 0,
    goal_scale: prior.goalScale,
    home_adv_scale: homeAdvScale,
    avg_goals_per_match: prior.baselineAvgGoals,
    empirical_draw_rate: prior.baselineDrawRate,
    empirical_home_win_rate: prior.baselineHomeWinRate,
    one_x2_penalty: prior.oneX2Penalty,
    safe_market_boost: prior.safeMarketBoost,
    min_team_depth: prior.minTeamDepth,
    min_actionable_prob: prior.minActionableProb,
    straight_1x2_min_prob: prior.straight1X2MinProb,
    over_under_hit_rate: undefined,
    over_under_goal_bias: 0,
    over_under_penalty: prior.overUnderPenalty,
    over_under_min_prob: prior.overUnderMinProb,
    historical_hit_rate: undefined,
    dixon_coles_rho: DEFAULT_DIXON_COLES_RHO,
    volatility_coefficient: 1.0,
    rule_notes: [prior.defaultNote],
    updated_at: updatedAt,
  };
}

export function learnLeagueRules(
  matches: HistoricalMatch[],
  options?: {
    volatilityRecords?: LeagueVolatilityRecord[];
    settledPredictions?: Fixture[];
    minMatchesForEmpirical?: number;
  }
): LeagueRuleProfile[] {
  const minMatchesForEmpirical = options?.minMatchesForEmpirical ?? 12;
  const updatedAt = new Date().toISOString();

  // Map volatility telemetry by cleaned league id/name
  const volByKey = new Map<string, LeagueVolatilityRecord>();
  if (Array.isArray(options?.volatilityRecords)) {
    for (const vr of options.volatilityRecords) {
      const kId = cleanStr(vr.league_id);
      const kName = cleanStr(vr.league_name);
      if (kId) volByKey.set(kId, vr);
      if (kName) volByKey.set(kName, vr);
      for (const al of [...getLeagueAliases(vr.league_id), ...getLeagueAliases(vr.league_name)]) {
        const ak = cleanStr(al);
        if (ak && !volByKey.has(ak)) volByKey.set(ak, vr);
      }
    }
  }

  // Group settled prediction outcomes per league (for feedback calibration of hit rate & O/U bias)
  const OU_MARKET_KEYS = new Set([
    'OVER_15',
    'UNDER_15',
    'OVER_25',
    'UNDER_25',
    'OVER_35',
    'UNDER_35',
    'OVER_45',
    'UNDER_45',
  ]);
  const settledByLeague = new Map<
    string,
    {
      won: number;
      total: number;
      probSum: number;
      straight1X2Total: number;
      straight1X2Won: number;
      ouWon: number;
      ouTotal: number;
      ouProbSum: number;
      ouGoalBiasSum: number;
      ouGoalBiasCount: number;
    }
  >();
  if (Array.isArray(options?.settledPredictions)) {
    for (const f of options.settledPredictions) {
      if (f.status !== 'FINISHED' || !f.score) continue;
      const hG = Number(f.score.home);
      const aG = Number(f.score.away);
      if (!Number.isFinite(hG) || !Number.isFinite(aG)) continue;
      const lid = String(f.league || f.leagueName || 'DEFAULT').trim();
      const lName = String(f.leagueName || f.league || 'DEFAULT').trim();
      const keys = Array.from(new Set([cleanStr(lid), cleanStr(lName)].filter(Boolean)));
      const tip = f.mostLikelyOutcome || f.prediction?.mostLikelyOutcome;
      const hasPredXG =
        typeof f.prediction?.homeXG === 'number' &&
        Number.isFinite(f.prediction.homeXG) &&
        typeof f.prediction?.awayXG === 'number' &&
        Number.isFinite(f.prediction.awayXG);
      const goalBiasDelta = hasPredXG
        ? Number(f.prediction!.homeXG) + Number(f.prediction!.awayXG) - (hG + aG)
        : null;
      const out = tip?.marketKey ? evaluateMarketOutcome(tip.marketKey, hG, aG) : null;

      for (const k of keys) {
        const bucket = settledByLeague.get(k) || {
          won: 0,
          total: 0,
          probSum: 0,
          straight1X2Total: 0,
          straight1X2Won: 0,
          ouWon: 0,
          ouTotal: 0,
          ouProbSum: 0,
          ouGoalBiasSum: 0,
          ouGoalBiasCount: 0,
        };
        if (goalBiasDelta !== null) {
          bucket.ouGoalBiasSum += goalBiasDelta;
          bucket.ouGoalBiasCount++;
        }
        if (tip?.marketKey && (out === 'WON' || out === 'LOST')) {
          bucket.total++;
          if (out === 'WON') bucket.won++;
          bucket.probSum += Number(tip.probability || 0);
          if (tip.marketKey === 'HOME_WIN' || tip.marketKey === 'AWAY_WIN' || tip.marketKey === 'DRAW') {
            bucket.straight1X2Total++;
            if (out === 'WON') bucket.straight1X2Won++;
          }
          if (OU_MARKET_KEYS.has(tip.marketKey)) {
            bucket.ouTotal++;
            if (out === 'WON') bucket.ouWon++;
            bucket.ouProbSum += Number(tip.probability || 0);
          }
        }
        settledByLeague.set(k, bucket);
      }
    }
  }

  // Group historical matches by league
  const byLeague = new Map<
    string,
    {
      leagueId: string;
      leagueName: string;
      matches: HistoricalMatch[];
    }
  >();

  for (const m of matches || []) {
    if (!Number.isFinite(m.fthg) || !Number.isFinite(m.ftag)) continue;
    const lid = String(m.div || (m as any).leagueName || 'DEFAULT').trim() || 'DEFAULT';
    const lName = String((m as any).leagueName || m.div || lid).trim();
    const bucketKey = cleanStr(lid) || cleanStr(lName) || 'default';
    let entry = byLeague.get(bucketKey);
    if (!entry) {
      entry = { leagueId: lid, leagueName: lName, matches: [] };
      byLeague.set(bucketKey, entry);
    } else if (entry.leagueName === entry.leagueId && lName !== lid) {
      entry.leagueName = lName;
    }
    entry.matches.push(m);
  }

  // Also ensure leagues present in volatilityRecords or settledPredictions with 0 historical rows still get a learned/tier profile
  for (const vr of options?.volatilityRecords || []) {
    const bk = cleanStr(vr.league_id) || cleanStr(vr.league_name);
    if (bk && !byLeague.has(bk)) {
      byLeague.set(bk, {
        leagueId: vr.league_id,
        leagueName: vr.league_name,
        matches: [],
      });
    }
  }

  const profiles: LeagueRuleProfile[] = [];

  for (const [, group] of byLeague.entries()) {
    const { leagueId, leagueName, matches: lMatches } = group;
    const tier = classifyDetailedLeagueTier(leagueId, leagueName);
    const prior = TIER_RULE_PRIORS[tier];
    const n = lMatches.length;

    const volRec =
      volByKey.get(cleanStr(leagueId)) ||
      volByKey.get(cleanStr(leagueName));
    const vL = volRec && !volRec.is_fallback ? clamp(volRec.volatility_coefficient, 0.75, 1.35) : 1.0;

    let sumGoals = 0;
    let draws = 0;
    let homeWins = 0;
    let awayWins = 0;
    let homeGoalsSum = 0;
    let awayGoalsSum = 0;
    const totalGoalsList: number[] = [];
    for (const m of lMatches) {
      const tot = m.fthg + m.ftag;
      sumGoals += tot;
      homeGoalsSum += m.fthg;
      awayGoalsSum += m.ftag;
      totalGoalsList.push(tot);
      if (m.ftr === 'D') draws++;
      else if (m.ftr === 'H') homeWins++;
      else if (m.ftr === 'A') awayWins++;
    }

    const empiricalEligible = n >= minMatchesForEmpirical;
    const priorStrength = 28;
    const empWeight = empiricalEligible ? n / (n + priorStrength) : 0;

    const rawAvgGoals = n > 0 ? sumGoals / n : prior.baselineAvgGoals;
    const shrunkAvgGoals = empiricalEligible
      ? empWeight * rawAvgGoals + (1 - empWeight) * prior.baselineAvgGoals
      : prior.baselineAvgGoals;

    let totalGoalsVariance = 0;
    if (totalGoalsList.length >= 6) {
      for (const g of totalGoalsList) {
        totalGoalsVariance += (g - rawAvgGoals) ** 2;
      }
      totalGoalsVariance /= totalGoalsList.length;
    }
    const stdDevTotalGoals = totalGoalsList.length >= 6 ? Math.sqrt(totalGoalsVariance) : 1.55;
    const excessTotalStd = empiricalEligible ? Math.max(0, stdDevTotalGoals - 1.55) : 0;

    const rawDrawRate = n > 0 ? draws / n : prior.baselineDrawRate;
    const shrunkDrawRate = empiricalEligible
      ? empWeight * rawDrawRate + (1 - empWeight) * prior.baselineDrawRate
      : prior.baselineDrawRate;

    const rawHomeRate = n > 0 ? homeWins / n : prior.baselineHomeWinRate;
    const shrunkHomeRate = empiricalEligible
      ? empWeight * rawHomeRate + (1 - empWeight) * prior.baselineHomeWinRate
      : prior.baselineHomeWinRate;

    const rawAwayRate = n > 0 ? awayWins / n : 1 - prior.baselineHomeWinRate - prior.baselineDrawRate;
    const shrunkAwayRate = empiricalEligible
      ? empWeight * rawAwayRate + (1 - empWeight) * (1 - prior.baselineHomeWinRate - prior.baselineDrawRate)
      : 1 - prior.baselineHomeWinRate - prior.baselineDrawRate;

    // Goal scale provides only a small-sample tier prior adjustment that converges smoothly to 1.0
    // as empirical league matches accumulate (since ApexEngine already computes clean empirical league averages).
    const goalScale = Number(
      clamp(prior.goalScale * (1 - empWeight) + 1.0 * empWeight, 0.88, 1.06).toFixed(4)
    );
    void shrunkAvgGoals;

    // Home advantage scale blends prior with empirical (homeWinRate - awayWinRate) shrunk by empWeight
    const compHaCap = getCompetitionHomeAdvantageScale(leagueId, leagueName);
    const empHaSpread = shrunkHomeRate - shrunkAwayRate;
    const haEmpiricalRatio = clamp(0.75 + (empHaSpread / 0.16) * 0.25, 0.68, 1.08);
    const empiricalHaTarget = Math.min(compHaCap, prior.homeAdvScale * haEmpiricalRatio);
    const blendedHa = prior.homeAdvScale * (1 - empWeight * 0.5) + empiricalHaTarget * (empWeight * 0.5);
    // #5: also fit home advantage from the empirical home goal share
    // (n >= 30, shrunk toward the tier prior with prior weight 120) and
    // take the more conservative of the two fitted scales.
    const goalShareHa = fitHomeAdvantageScale(homeGoalsSum, awayGoalsSum, n, prior.homeAdvScale);
    const homeAdvScale = Number(
      clamp(Math.min(Math.min(blendedHa, goalShareHa), compHaCap), 0.4, 1.1).toFixed(4)
    );

    // Volatility + draw-rate + upset feedback tuning for hit rate & safe markets
    const excessDraw = Math.max(0, shrunkDrawRate - 0.26);
    const excessVol = Math.max(0, vL - 1.0);

    const settledStats =
      settledByLeague.get(cleanStr(leagueId)) || settledByLeague.get(cleanStr(leagueName));
    const settledCount = settledStats?.total ?? 0;
    const historicalHitRate =
      settledStats && settledStats.total > 0
        ? Number((settledStats.won / settledStats.total).toFixed(4))
        : undefined;
    const overUnderHitRate =
      settledStats && settledStats.ouTotal > 0
        ? Number((settledStats.ouWon / settledStats.ouTotal).toFixed(4))
        : undefined;
    const overUnderGoalBias =
      settledStats && settledStats.ouGoalBiasCount >= 3
        ? Number(
            clamp(
              (settledStats.ouGoalBiasSum / settledStats.ouGoalBiasCount) *
                (settledStats.ouGoalBiasCount / (settledStats.ouGoalBiasCount + 12)),
              -0.45,
              0.45
            ).toFixed(4)
          )
        : 0;

    // Empirical calibration penalty when settled hit-rate underperforms expected confidence
    let settledUnderperfPenalty = 0;
    if (settledStats && settledStats.total >= 3) {
      const avgPred = settledStats.probSum / settledStats.total;
      const actualHit = settledStats.won / settledStats.total;
      const gap = Math.max(0, avgPred - actualHit);
      const feedbackWeight = settledStats.total / (settledStats.total + 8);
      settledUnderperfPenalty = clamp(gap * 0.28 * feedbackWeight, 0, 0.055);
    }

    let ouUnderperfPenalty = 0;
    if (settledStats && settledStats.ouTotal >= 3) {
      const avgOuPred = settledStats.ouProbSum / settledStats.ouTotal;
      const actualOuHit = settledStats.ouWon / settledStats.ouTotal;
      const ouGap = Math.max(0, avgOuPred - actualOuHit);
      const ouFeedbackWeight = settledStats.ouTotal / (settledStats.ouTotal + 6);
      ouUnderperfPenalty = clamp(ouGap * 0.30 * ouFeedbackWeight, 0, 0.055);
    }

    const overUnderPenalty = Number(
      clamp(
        prior.overUnderPenalty + excessVol * 0.06 + excessTotalStd * 0.03 + ouUnderperfPenalty,
        0,
        0.08
      ).toFixed(4)
    );
    const overUnderMinProb = Number(
      clamp(
        prior.overUnderMinProb + excessVol * 0.08 + excessTotalStd * 0.03 + ouUnderperfPenalty * 0.75,
        0.60,
        0.76
      ).toFixed(4)
    );

    const oneX2Penalty = Number(
      clamp(
        prior.oneX2Penalty + excessDraw * 0.35 + excessVol * 0.14 + settledUnderperfPenalty,
        0.015,
        0.15
      ).toFixed(4)
    );

    const safeMarketBoost = Number(
      clamp(
        prior.safeMarketBoost + excessDraw * 0.08 + excessVol * 0.03 + settledUnderperfPenalty * 0.2,
        0.008,
        0.03
      ).toFixed(4)
    );

    const minTeamDepth = Math.min(
      6,
      Math.max(prior.minTeamDepth, vL >= 1.12 || excessDraw >= 0.05 ? prior.minTeamDepth + 1 : prior.minTeamDepth)
    );

    const minActionableProb = Number(
      clamp(
        prior.minActionableProb + excessVol * 0.11 + excessDraw * 0.15 + settledUnderperfPenalty * 0.65,
        0.64,
        0.76
      ).toFixed(4)
    );

    const straight1X2MinProb = Number(
      clamp(
        prior.straight1X2MinProb + excessDraw * 0.45 + excessVol * 0.16 + settledUnderperfPenalty * 0.7,
        0.58,
        0.75
      ).toFixed(4)
    );

    const rho =
      volRec?.dixon_coles_rho !== undefined && Number.isFinite(volRec.dixon_coles_rho)
        ? clamp(volRec.dixon_coles_rho, -0.14, 0.02)
        : n >= 30
        ? estimateEmpiricalDixonColesRho(lMatches, DEFAULT_DIXON_COLES_RHO)
        : DEFAULT_DIXON_COLES_RHO;

    const ruleNotes: string[] = [];
    if (empiricalEligible) {
      ruleNotes.push(`Learned from ${n} matches (${shrunkAvgGoals.toFixed(2)} g/m, ${(shrunkDrawRate * 100).toFixed(0)}% draws)`);
    } else {
      ruleNotes.push(prior.defaultNote);
    }
    if (goalScale <= 0.92) {
      ruleNotes.push(`xG scaled ×${goalScale.toFixed(2)} to curb goal inflation`);
    }
    if (shrunkDrawRate >= 0.285 || oneX2Penalty >= 0.075) {
      ruleNotes.push(`1X2 gated ≥${Math.round(straight1X2MinProb * 100)}% · Double Chance / O1.5 boosted`);
    }
    if (minActionableProb >= 0.66) {
      ruleNotes.push(`Strict Skip below ${Math.round(minActionableProb * 100)}% (min depth ${minTeamDepth})`);
    }
    if (settledStats && settledStats.ouTotal >= 3 && overUnderHitRate !== undefined) {
      ruleNotes.push(`O/U hit ${(overUnderHitRate * 100).toFixed(1)}% (${settledStats.ouWon}/${settledStats.ouTotal}) · min ${Math.round(overUnderMinProb * 100)}%`);
    }
    if (settledStats && settledStats.total >= 3 && historicalHitRate !== undefined) {
      ruleNotes.push(`History hit ${(historicalHitRate * 100).toFixed(1)}% (${settledStats.won}/${settledStats.total})`);
    }

    profiles.push({
      league_id: leagueId,
      league_name: leagueName,
      tier,
      tier_label: prior.tierLabel,
      source: empiricalEligible ? 'EMPIRICAL_BLENDED' : 'TIER_PRIOR',
      sample_size: n,
      settled_predictions_count: settledCount,
      goal_scale: goalScale,
      home_adv_scale: homeAdvScale,
      avg_goals_per_match: Number(shrunkAvgGoals.toFixed(3)),
      empirical_draw_rate: Number(shrunkDrawRate.toFixed(4)),
      empirical_home_win_rate: Number(shrunkHomeRate.toFixed(4)),
      one_x2_penalty: oneX2Penalty,
      safe_market_boost: safeMarketBoost,
      min_team_depth: minTeamDepth,
      min_actionable_prob: minActionableProb,
      straight_1x2_min_prob: straight1X2MinProb,
      over_under_hit_rate: overUnderHitRate,
      over_under_goal_bias: overUnderGoalBias,
      over_under_penalty: overUnderPenalty,
      over_under_min_prob: overUnderMinProb,
      historical_hit_rate: historicalHitRate,
      dixon_coles_rho: Number(rho.toFixed(4)),
      volatility_coefficient: Number(vL.toFixed(3)),
      rule_notes: ruleNotes.slice(0, 4),
      updated_at: updatedAt,
    });
  }

  profiles.sort(
    (a, b) =>
      b.sample_size - a.sample_size ||
      b.settled_predictions_count - a.settled_predictions_count ||
      a.league_name.localeCompare(b.league_name)
  );
  return profiles;
}

export interface LeagueRuleLookup {
  byKey: Map<string, LeagueRuleProfile>;
  all: LeagueRuleProfile[];
}

export function buildLeagueRuleLookup(records: LeagueRuleProfile[]): LeagueRuleLookup {
  const byKey = new Map<string, LeagueRuleProfile>();
  for (const r of records || []) {
    const keys = new Set<string>([
      cleanStr(r.league_id),
      cleanStr(r.league_name),
      ...getLeagueAliases(r.league_id).map(cleanStr),
      ...getLeagueAliases(r.league_name).map(cleanStr),
    ]);
    for (const k of keys) {
      if (!k) continue;
      const existing = byKey.get(k);
      if (!existing || r.sample_size > existing.sample_size) {
        byKey.set(k, r);
      }
    }
  }
  return { byKey, all: records || [] };
}

export function resolveLeagueRule(
  lookup: LeagueRuleLookup | null | undefined,
  leagueId?: string,
  leagueName?: string,
  stage?: string | null
): LeagueRuleProfile {
  if (lookup && lookup.byKey.size > 0) {
    const candidates = new Set<string>([
      cleanStr(leagueId || ''),
      cleanStr(leagueName || ''),
      ...(leagueId ? getLeagueAliases(leagueId).map(cleanStr) : []),
      ...(leagueName ? getLeagueAliases(leagueName).map(cleanStr) : []),
    ]);
    for (const c of candidates) {
      if (!c) continue;
      const found = lookup.byKey.get(c);
      if (found) return found;
    }
  }
  return buildRuleFromTierPrior(
    leagueId || leagueName || 'DEFAULT',
    leagueName || leagueId || 'DEFAULT',
    stage
  );
}

export function toLeagueRuleContext(profile: LeagueRuleProfile): LeagueRuleContext {
  return {
    leagueId: profile.league_id,
    leagueName: profile.league_name,
    tier: profile.tier,
    tierLabel: profile.tier_label,
    source: profile.source,
    sampleSize: profile.sample_size,
    settledPredictionsCount: profile.settled_predictions_count,
    goalScale: profile.goal_scale,
    homeAdvScale: profile.home_adv_scale,
    avgGoalsPerMatch: profile.avg_goals_per_match,
    empiricalDrawRate: profile.empirical_draw_rate,
    empiricalHomeWinRate: profile.empirical_home_win_rate,
    oneX2Penalty: profile.one_x2_penalty,
    safeMarketBoost: profile.safe_market_boost,
    minTeamDepth: profile.min_team_depth,
    minActionableProb: profile.min_actionable_prob,
    straight1X2MinProb: profile.straight_1x2_min_prob,
    overUnderHitRate: profile.over_under_hit_rate,
    overUnderGoalBias: profile.over_under_goal_bias,
    overUnderPenalty: profile.over_under_penalty,
    overUnderMinProb: profile.over_under_min_prob,
    historicalHitRate: profile.historical_hit_rate,
    dixonColesRho: profile.dixon_coles_rho,
    volatilityCoefficient: profile.volatility_coefficient,
    ruleNotes: profile.rule_notes || [],
  };
}

export function resolveTierRuleFallback(
  leagueId?: string,
  leagueName?: string,
  stage?: string | null
): LeagueRuleContext {
  return toLeagueRuleContext(
    buildRuleFromTierPrior(leagueId || leagueName || 'DEFAULT', leagueName || leagueId || 'DEFAULT', stage)
  );
}

export function formatLeagueRuleBadge(rule: LeagueRuleContext): {
  label: string;
  shortTag: string;
  title: string;
  variant: 'accent' | 'info' | 'warning' | 'neutral' | 'success';
} {
  const prior = TIER_RULE_PRIORS[rule.tier];
  const shortTier = prior?.shortLabel || rule.tierLabel;
  const isStrictGate = rule.minActionableProb >= 0.66 || rule.oneX2Penalty >= 0.07;
  const posture =
    rule.source === 'EMPIRICAL_BLENDED'
      ? isStrictGate
        ? `Learned · Safe`
        : `Learned`
      : isStrictGate
      ? `Safe Gate`
      : `Tier Prior`;

  const label = `${shortTier} · ${posture}`;
  const titleParts = [
    `${rule.tierLabel} (${rule.source === 'EMPIRICAL_BLENDED' ? `${rule.sampleSize} historical matches` : 'tier baseline prior'})`,
    `xG scale ${rule.goalScale.toFixed(2)}×`,
    `HA scale ${rule.homeAdvScale.toFixed(2)}×`,
    `1X2 gate ≥${Math.round(rule.straight1X2MinProb * 100)}%`,
    `Skip <${Math.round(rule.minActionableProb * 100)}%`,
  ];
  if (rule.historicalHitRate !== undefined && rule.settledPredictionsCount > 0) {
    titleParts.push(`History ${(rule.historicalHitRate * 100).toFixed(1)}% (${rule.settledPredictionsCount})`);
  }

  let variant: 'accent' | 'info' | 'warning' | 'neutral' | 'success' = 'neutral';
  if (rule.tier === 'INTERNATIONAL_FRIENDLY' || rule.tier === 'LOWER_NON_LEAGUE' || rule.tier === 'NOVELTY_SMALL_SIDED') {
    variant = 'warning';
  } else if (rule.tier === 'CUP_QUALIFIER' || rule.tier === 'YOUTH_RESERVE') {
    variant = 'info';
  } else if (rule.source === 'EMPIRICAL_BLENDED') {
    variant = 'accent';
  }

  return {
    label,
    shortTag: shortTier,
    title: titleParts.join(' · '),
    variant,
  };
}
