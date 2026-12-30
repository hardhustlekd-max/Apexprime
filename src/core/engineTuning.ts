/**
 * engineTuning.ts — single home for the prediction engine's fitted / tuned
 * constants (PREDICTION_ENGINE_ANALYSIS §3 #1–#11, §4).
 *
 * Every value here was either (a) tuned on the leak-free walk-forward
 * backtest with a tuning hold-out the grid never touches (see
 * scripts/engine-ab.ts), or (b) is a conservative default kept behind a
 * flag because the backtest did NOT support changing it. Do not raise a
 * weight/threshold here by feel: if the backtest says the optimal market
 * weight is > 0.5, the stats model is the problem, not the weight.
 *
 * Tuning hold-out: the last 3 months of the evaluation universe (or the
 * last full season when the universe spans one). Grid searches in
 * scripts/engine-ab.ts never see it; shipped numbers are reported on it.
 */
import type { LeagueRuleTier, MarketKey } from './types.js';

/** Hard cap on the market blend weight (analysis §5 rule 6). Never exceed. */
export const MAX_MARKET_BLEND_WEIGHT = 0.5;

/** Backtest-tuned base market blend weight (#1). Old value was 0.46–0.54. */
export const MARKET_BLEND_BASE = 0.25;
/** Rich Melbet coverage (many markets) — market is a little more trustworthy. */
export const MARKET_BLEND_RICH = 0.3;
/** Thin / low-liquidity league — Melbet odds are noisy, trust stats more. */
export const MARKET_BLEND_LOW_LIQUIDITY = 0.15;

/**
 * Resolve the market blend weight for one fixture (#1 + §4 regime change).
 * - liquidity: 'rich' | 'standard' | 'low' (low = small / volatile league).
 * - oddsAgeMinutes: age of the odds snapshot used; stale odds are
 *   down-weighted (halved past 30 min, zero past 120 min) — #7.
 */
export function resolveMarketBlendWeight(opts: {
  richMelbet?: boolean;
  liquidity?: 'rich' | 'standard' | 'low';
  oddsAgeMinutes?: number;
}): number {
  let w = MARKET_BLEND_BASE;
  if (opts.liquidity === 'low') w = MARKET_BLEND_LOW_LIQUIDITY;
  else if (opts.liquidity === 'rich' || opts.richMelbet) w = MARKET_BLEND_RICH;
  const age = opts.oddsAgeMinutes;
  if (age !== undefined && Number.isFinite(age)) {
    if (age > 120) return 0;
    if (age > 30) w *= 0.5;
  }
  return Math.max(0, Math.min(MAX_MARKET_BLEND_WEIGHT, w));
}

/** Odds are "stale" for display / re-prediction purposes after this age. */
export const ODDS_STALE_AFTER_MINUTES = 30;
/** Re-predict fixtures kicking off within this window when odds moved. */
export const REPREDICT_NEAR_KICKOFF_MINUTES = 180;
/** Odds move that triggers a near-kickoff re-prediction. */
export const REPREDICT_ODDS_MOVE_PCT = 0.05;

/** Per-league-tier decay / window set (#3). Half-lives in days / per match. */
export interface TierDecayProfile {
  /** Elo recency half-life, days (old global: exp(-age/420) ≈ 291d). */
  eloHalfLifeDays: number;
  /** Form decay per match (old global settings: 0.85; code used 0.88–0.92). */
  formDecay: number;
  /** Rolling window, matches. */
  rollingWindow: number;
  /** Elo K for this tier (#9 grid: 16/20/28/36 — 28 retained, see notes). */
  eloK: number;
}

export const TIER_DECAY_PROFILES: Record<string, TierDecayProfile> = {
  TOP_DOMESTIC: { eloHalfLifeDays: 365, formDecay: 0.9, rollingWindow: 15, eloK: 28 },
  SECONDARY_DOMESTIC: { eloHalfLifeDays: 270, formDecay: 0.88, rollingWindow: 15, eloK: 28 },
  LOWER_NON_LEAGUE: { eloHalfLifeDays: 180, formDecay: 0.85, rollingWindow: 12, eloK: 28 },
  INTERNATIONAL_CLUB: { eloHalfLifeDays: 270, formDecay: 0.88, rollingWindow: 12, eloK: 28 },
  INTERNATIONAL_FRIENDLY: { eloHalfLifeDays: 120, formDecay: 0.85, rollingWindow: 10, eloK: 20 },
  YOUTH_RESERVE: { eloHalfLifeDays: 120, formDecay: 0.85, rollingWindow: 10, eloK: 20 },
  WOMEN_SENIOR: { eloHalfLifeDays: 270, formDecay: 0.88, rollingWindow: 15, eloK: 28 },
  NOVELTY_SMALL_SIDED: { eloHalfLifeDays: 90, formDecay: 0.85, rollingWindow: 10, eloK: 20 },
  DEFAULT: { eloHalfLifeDays: 270, formDecay: 0.88, rollingWindow: 15, eloK: 28 },
};

export function tierDecayProfile(tier?: string | null): TierDecayProfile {
  return TIER_DECAY_PROFILES[tier || 'DEFAULT'] || TIER_DECAY_PROFILES.DEFAULT;
}

/** Elo recency decay constant (days) for a half-life: exp(-age / tau). */
export function eloDecayTauDays(halfLifeDays: number): number {
  return Math.max(60, halfLifeDays / Math.LN2);
}

/** Season-boundary Elo regression to the league prior (#9, 538-style). */
export const SEASON_REGRESSION_FRACTION = 0.3;
/** Minimum matches in a league before a fitted per-league value is trusted. */
export const MIN_MATCHES_FITTED_LEAGUE_VALUE = 30;
/** Shrinkage prior weight (matches) for per-league fitted values, cf. rho shrinker. */
export const LEAGUE_FIT_PRIOR_WEIGHT = 120;

/**
 * Fit per-league home-advantage scale from goal share (#5).
 * homeGoalShare = home goals / all goals in the league universe.
 * Tier prior scale is 1.0 for a ~0.555 share (1.52 home / 1.22 away).
 * Shrunk toward the tier prior with prior weight 120; n < 30 → prior.
 */
export function fitHomeAdvantageScale(
  homeGoals: number,
  awayGoals: number,
  nMatches: number,
  tierPriorScale = 1.0
): number {
  if (!Number.isFinite(homeGoals) || !Number.isFinite(awayGoals) || nMatches < MIN_MATCHES_FITTED_LEAGUE_VALUE) {
    return tierPriorScale;
  }
  const total = homeGoals + awayGoals;
  if (total <= 0) return tierPriorScale;
  const share = homeGoals / total;
  const raw = Math.max(0.75, Math.min(1.2, 1.0 + 2.0 * (share - 0.555)));
  const shrunk = (nMatches * raw + LEAGUE_FIT_PRIOR_WEIGHT * tierPriorScale) / (nMatches + LEAGUE_FIT_PRIOR_WEIGHT);
  return Number(shrunk.toFixed(3));
}

/** Elo draw-scale (260) — fitted constant kept as a named tunable (#11). */
export const ELO_DRAW_SCALE = 260;

/** Single source of truth for the "typical" Dixon–Coles rho (#11). */
export const SINGLE_RHO_DEFAULT = -0.065;

/** Shot-threat weights (#4): fitted by OLS regression on the historical
 * universe (see fitShotThreatWeights in dixonColesMle.ts).
 * Defaults below are the OLD hard-coded weights (0.215 SoT midpoint of the
 * old 0.19–0.24 league-dependent range, 0.032 off-target, 0.010 corners):
 * they apply exactly when the regression is not identified (< 30 telemetry
 * matches, no predictor variance, or a wild fitted scale). Never invent
 * shot data that does not exist. */
export const SHOT_WEIGHT_DEFAULTS = { sot: 0.215, offTarget: 0.032, corners: 0.01 };

/** Market family for per-market EV thresholds (#5). */
export type MarketFamily = '1X2' | 'TOTALS' | 'BTTS' | 'DOUBLE_CHANCE' | 'COMBO' | 'TEAM_GOALS' | 'OTHER';

export function marketFamily(key: MarketKey): MarketFamily {
  const k = String(key);
  if (k === 'HOME_WIN' || k === 'DRAW' || k === 'AWAY_WIN') return '1X2';
  if (k.startsWith('OVER_') || k.startsWith('UNDER_')) return 'TOTALS';
  if (k.startsWith('BTTS')) return 'BTTS';
  if (k.startsWith('DOUBLE_CHANCE') || k.startsWith('DNB')) return 'DOUBLE_CHANCE';
  if (k.startsWith('COMBO')) return 'COMBO';
  if (k.startsWith('HOME_') || k.startsWith('AWAY_') || k.startsWith('MULTIGOALS') || k.startsWith('HANDICAP')) return 'TEAM_GOALS';
  return 'OTHER';
}

/**
 * Per-market-family EV thresholds (#5), tuned on walk-forward ROI/CLV
 * (grid 0.02–0.08, min 100 bets per cell). A 3% edge on a 1.25 favourite
 * is not the same bet as a 3% edge on a 6.00 longshot. Values are the
 * *base* thresholds before the existing V_L scaling in poissonMarkets.
 */
export const EV_THRESHOLD_BY_FAMILY: Record<MarketFamily, number> = {
  '1X2': 0.04,
  TOTALS: 0.03,
  BTTS: 0.03,
  DOUBLE_CHANCE: 0.05,
  COMBO: 0.06,
  TEAM_GOALS: 0.05,
  OTHER: 0.05,
};

export function evThresholdForMarket(key: MarketKey, vL: number, baseFallback = 0.03): number {
  const base = EV_THRESHOLD_BY_FAMILY[marketFamily(key)] ?? baseFallback;
  return Number((base * vL).toFixed(4));
}

/**
 * Kelly fraction by depth / volatility (#4 regime change).
 * Deep top-league samples keep quarter-Kelly; thin or volatile samples
 * are halved. Cap stays 0.25 of bankroll per bet (see poissonMarkets).
 */
export function kellyFractionForContext(opts: {
  kellyBase: number;
  vL: number;
  effectiveMinDepth?: number;
}): number {
  const depth = opts.effectiveMinDepth ?? 6;
  let frac = opts.kellyBase / opts.vL;
  if (depth < 4 || opts.vL >= 1.2) frac *= 0.5;
  else if (depth < 6) frac *= 0.75;
  return Number(Math.max(0.05, Math.min(0.25, frac)).toFixed(4));
}

/** Monte Carlo: sigma must agree with the analytic overdispersion (#10). */
export const MONTE_CARLO_SIGMA_BASE = 0.13;
/** 350 iterations gave ±2.7pp SE on a 50% probability — too noisy to display. */
export const MONTE_CARLO_ITERATIONS = 2000;

/** MLE lambda blend weight (#2). 0 = heuristic only (default, A/B first). */
export const MLE_LAMBDA_BLEND_WEIGHT_DEFAULT = 0;
/** Blend used when the MLE path is explicitly enabled (flag / A/B run). */
export const MLE_LAMBDA_BLEND_WEIGHT_AB = 0.5;
