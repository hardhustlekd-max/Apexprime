import {
  ConvictionTier,
  EngineSettings,
  LeagueRuleContext,
  LeagueRuleProfile,
  MarketOption,
  MostLikelyOutcome,
  PoissonPrediction,
  ScrapedMarketOdds,
  ValueBetRecommendation,
} from './types.js';
import { resolveTierRuleFallback, toLeagueRuleContext } from './leagueRules.js';
import { isAboveMinRecommendationOdds, powerDevig2Way, powerDevig3Way, powerDevigOdds, shinDevig3Way } from './oddsMath.js';
import { evThresholdForMarket, kellyFractionForContext } from './engineTuning.js';
// Best-pick fix 3: single source of truth for tip exclusions (was duplicated
// with marketEvaluator's MODEL_EXCLUDED_TIP_KEYS / FRAGILE_ALL_FALLBACK_KEYS).
import { EXCLUDED_TIP_KEYS, FRAGILE_BAND_KEYS } from './tipExclusions.js';

export { EXCLUDED_TIP_KEYS, FRAGILE_BAND_KEYS };

/**
 * Fix 6 (skipped matches) — thin-data predictions (both teams depth 2–5,
 * strengths shrunk toward the league average) get no pick unless the
 * stats-EV edge clears this multiple of the normal per-market EV bar.
 * The prediction itself is still shown, capped at LOW conviction.
 */
export const THIN_DATA_EV_MULTIPLIER = 2;

const PAIR_COMPLEMENT: Partial<Record<MarketOption['key'], MarketOption['key']>> = {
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

function lookupMarketDecimalOdds(
  oddsObj: ScrapedMarketOdds | null | undefined,
  key: MarketOption['key']
): number | undefined {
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
}

function computeRecentConcededAvg(recent?: Array<{ goalsAgainst?: number }>): number {
  if (!recent || recent.length === 0) return 0;
  let sum = 0;
  for (const m of recent) sum += Number(m.goalsAgainst ?? 0);
  return sum / recent.length;
}

/**
 * Derives consistent effectiveMinDepth across stored prediction payloads so callers
 * outside ServerEngine do not silently degrade or mismatch depth gating.
 */
export function inferEffectiveMinDepthFromPrediction(
  prediction: PoissonPrediction,
  fallbackMostLikely?: { effectiveMinDepth?: number }
): number | undefined {
  const stored = fallbackMostLikely?.effectiveMinDepth ?? prediction.mostLikelyOutcome?.effectiveMinDepth;
  const hasXgCounts =
    prediction.xgBreakdown?.homeRollingMatchesEvaluated !== undefined &&
    prediction.xgBreakdown?.awayRollingMatchesEvaluated !== undefined;
  const h2hRecentMin = Math.min(
    prediction.measurements?.h2h?.homeRecentMatches?.length ?? 0,
    prediction.measurements?.h2h?.awayRecentMatches?.length ?? 0
  );
  const standingsPlayedMin = Math.min(
    prediction.standingsContext?.home?.played ?? 0,
    prediction.standingsContext?.away?.played ?? 0
  );
  const actualRolling = hasXgCounts
    ? Math.min(
        prediction.xgBreakdown!.homeRollingMatchesEvaluated!,
        prediction.xgBreakdown!.awayRollingMatchesEvaluated!
      )
    : h2hRecentMin;
  const observed = Math.max(actualRolling, standingsPlayedMin >= 2 ? standingsPlayedMin : 0);
  if (stored !== undefined) return Math.max(stored, observed);
  return observed > 0 ? observed : undefined;
}

/**
 * Derives every matrix-based market probability from ONE scoreline matrix
 * + 1X2/totals marginals (#1). Used twice by calculatePredictionMarkets:
 * once for the headline (blended) prediction for display, and once for the
 * stats-only view so EV / Kelly / best value are computed from p_stats.
 * The two calls share this exact code path so the stats view cannot drift.
 */
export function deriveMarketProbabilitiesFromMatrix(pred: PoissonPrediction): Partial<Record<MarketOption['key'], number>> {
  const r3 = (v: number) => Number(Math.max(0.001, Math.min(0.999, v)).toFixed(3));
  const over15 = pred.over15Prob ?? 0.75;
  const over35 = pred.over35Prob ?? 0.25;
  const mat = pred.probabilityMatrix;
  const dc1XProb = Number(Math.min(0.99, pred.homeWinProb + pred.drawProb).toFixed(3));
  const dcX2Prob = Number(Math.min(0.99, pred.awayWinProb + pred.drawProb).toFixed(3));
  const dc12Prob = Number(Math.min(0.99, pred.homeWinProb + pred.awayWinProb).toFixed(3));
  const dnbSum = pred.homeWinProb + pred.awayWinProb || 1.0;
  const dnbHomeProb = Number((pred.homeWinProb / dnbSum).toFixed(3));
  const dnbAwayProb = Number((pred.awayWinProb / dnbSum).toFixed(3));
  void dnbHomeProb;
  void dnbAwayProb;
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
      over45 = Math.max(0.05, over35 * 0.4);
      homeOver05 = Math.min(0.95, pred.homeWinProb + pred.drawProb * 0.6);
      homeOver15 = Math.max(0.15, pred.homeWinProb * 0.7);
      homeOver25 = Math.max(0.05, homeOver15 * 0.45);
      awayOver05 = Math.min(0.90, pred.awayWinProb + pred.drawProb * 0.5);
      awayOver15 = Math.max(0.10, pred.awayWinProb * 0.6);
      awayOver25 = Math.max(0.03, awayOver15 * 0.4);
      homeCleanSheet = Number((1 - awayOver05).toFixed(3));
      awayCleanSheet = Number((1 - homeOver05).toFixed(3));
      homeWinToNil = Math.max(0.05, pred.homeWinProb * 0.35);
      awayWinToNil = Math.max(0.03, pred.awayWinProb * 0.35);
      hMinus1 = Math.max(0.05, pred.homeWinProb * 0.45);
      aMinus1 = Math.max(0.03, pred.awayWinProb * 0.4);
      mg13 = 0.72;
      mg24 = 0.60;
      mg25 = 0.68;
      c1O15 = Number((pred.homeWinProb * 0.78).toFixed(3));
      c2O15 = Number((pred.awayWinProb * 0.75).toFixed(3));
      c1O25 = Number((pred.homeWinProb * pred.over25Prob).toFixed(3));
      c2O25 = Number((pred.awayWinProb * pred.over25Prob).toFixed(3));
      c1O35 = Number((pred.homeWinProb * over35).toFixed(3));
      c2O35 = Number((pred.awayWinProb * over35).toFixed(3));
      c1U25 = Number((pred.homeWinProb * (1 - pred.over25Prob)).toFixed(3));
      c2U25 = Number((pred.awayWinProb * (1 - pred.over25Prob)).toFixed(3));
      c1U35 = Number((pred.homeWinProb * (1 - over35)).toFixed(3));
      c2U35 = Number((pred.awayWinProb * (1 - over35)).toFixed(3));
      cXU25 = Number((pred.drawProb * 0.75).toFixed(3));
      cXO15 = Number((pred.drawProb * 0.65).toFixed(3));
      cXBtts = Number((pred.drawProb * 0.65).toFixed(3));
      c1XO15 = Number((dc1XProb * over15).toFixed(3));
      cX2O15 = Number((dcX2Prob * over15).toFixed(3));
      c12O15 = Number((dc12Prob * over15).toFixed(3));
      c1XO25 = Number((dc1XProb * pred.over25Prob).toFixed(3));
      cX2O25 = Number((dcX2Prob * pred.over25Prob).toFixed(3));
      c12O25 = Number((dc12Prob * pred.over25Prob).toFixed(3));
      c1XU25 = Number((dc1XProb * (1 - pred.over25Prob)).toFixed(3));
      cX2U25 = Number((dcX2Prob * (1 - pred.over25Prob)).toFixed(3));
      c1XU35 = Number((dc1XProb * (1 - over35)).toFixed(3));
      cX2U35 = Number((dcX2Prob * (1 - over35)).toFixed(3));
      c12U35 = Number((dc12Prob * (1 - over35)).toFixed(3));
      c1XBtts = Number((dc1XProb * pred.bttsProb).toFixed(3));
      cX2Btts = Number((dcX2Prob * pred.bttsProb).toFixed(3));
      c12Btts = Number((dc12Prob * pred.bttsProb).toFixed(3));
      cBttsO25 = Number((pred.bttsProb * 0.82).toFixed(3));
      cBttsO35 = Number((pred.bttsProb * over35).toFixed(3));
      cBttsU35 = Number((pred.bttsProb * (1 - over35)).toFixed(3));
      cBttsNoU25 = Number(((1 - pred.bttsProb) * (1 - pred.over25Prob)).toFixed(3));
      c1Btts = Number((pred.homeWinProb * pred.bttsProb).toFixed(3));
      c2Btts = Number((pred.awayWinProb * pred.bttsProb).toFixed(3));
    }


  const out: Partial<Record<MarketOption['key'], number>> = {
    HOME_WIN: r3(pred.homeWinProb),
    DRAW: r3(pred.drawProb),
    AWAY_WIN: r3(pred.awayWinProb),
    DOUBLE_CHANCE_1X: r3(dc1XProb),
    DOUBLE_CHANCE_X2: r3(dcX2Prob),
    DOUBLE_CHANCE_12: r3(dc12Prob),
    DNB_HOME: r3(dnbHomeProb),
    DNB_AWAY: r3(dnbAwayProb),
    OVER_15: r3(over15),
    UNDER_15: r3(1 - over15),
    OVER_25: r3(pred.over25Prob),
    UNDER_25: r3(1 - pred.over25Prob),
    OVER_35: r3(over35),
    UNDER_35: r3(1 - over35),
    OVER_45: r3(over45),
    UNDER_45: r3(1 - over45),
    BTTS_YES: r3(pred.bttsProb),
    BTTS_NO: r3(1 - pred.bttsProb),
    COMBO_1_OVER_15: r3(c1O15), COMBO_2_OVER_15: r3(c2O15),
    COMBO_1_OVER_25: r3(c1O25), COMBO_2_OVER_25: r3(c2O25),
    COMBO_1_OVER_35: r3(c1O35), COMBO_2_OVER_35: r3(c2O35),
    COMBO_1_UNDER_25: r3(c1U25), COMBO_2_UNDER_25: r3(c2U25),
    COMBO_1_UNDER_35: r3(c1U35), COMBO_2_UNDER_35: r3(c2U35),
    COMBO_X_UNDER_25: r3(cXU25), COMBO_X_OVER_15: r3(cXO15), COMBO_X_BTTS: r3(cXBtts),
    COMBO_1_BTTS: r3(c1Btts), COMBO_2_BTTS: r3(c2Btts),
    COMBO_1X_OVER_15: r3(c1XO15), COMBO_X2_OVER_15: r3(cX2O15), COMBO_12_OVER_15: r3(c12O15),
    COMBO_1X_OVER_25: r3(c1XO25), COMBO_X2_OVER_25: r3(cX2O25), COMBO_12_OVER_25: r3(c12O25),
    COMBO_1X_UNDER_25: r3(c1XU25), COMBO_X2_UNDER_25: r3(cX2U25),
    COMBO_1X_UNDER_35: r3(c1XU35), COMBO_X2_UNDER_35: r3(cX2U35), COMBO_12_UNDER_35: r3(c12U35),
    COMBO_1X_BTTS: r3(c1XBtts), COMBO_X2_BTTS: r3(cX2Btts), COMBO_12_BTTS: r3(c12Btts),
    COMBO_BTTS_OVER_25: r3(cBttsO25), COMBO_BTTS_OVER_35: r3(cBttsO35),
    COMBO_BTTS_UNDER_35: r3(cBttsU35), COMBO_BTTS_NO_UNDER_25: r3(cBttsNoU25),
    HOME_OVER_15: r3(homeOver15), HOME_UNDER_15: r3(1 - homeOver15),
    HOME_OVER_25: r3(homeOver25), HOME_UNDER_25: r3(1 - homeOver25),
    AWAY_OVER_15: r3(awayOver15), AWAY_UNDER_15: r3(1 - awayOver15),
    AWAY_OVER_25: r3(awayOver25), AWAY_UNDER_25: r3(1 - awayOver25),
    HOME_CLEAN_SHEET: r3(homeCleanSheet), AWAY_CLEAN_SHEET: r3(awayCleanSheet),
    HOME_WIN_TO_NIL: r3(homeWinToNil), AWAY_WIN_TO_NIL: r3(awayWinToNil),
    HANDICAP_HOME_MINUS_1: r3(hMinus1), HANDICAP_AWAY_MINUS_1: r3(aMinus1),
    MULTIGOALS_1_3: r3(mg13), MULTIGOALS_2_4: r3(mg24), MULTIGOALS_2_5: r3(mg25),
  };
  return out;
}


/**
 * Computes all derived betting market probabilities, EV edges, Kelly stakes,
 * and conviction-gated most likely outcome from a Poisson prediction.
 */
export function calculatePredictionMarkets(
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

  // Fix 6 — thin-data predictions are marked on the prediction by
  // predictMatch (thinDataShrunk). They are capped at LOW conviction
  // below and need THIN_DATA_EV_MULTIPLIER × the normal EV bar for a
  // pick; they must never enter featured accumulators (LOW earns no
  // conviction bonus there, and the fixturesWorker acca gate must skip
  // LOW-tier legs — see the Fix 6 report note).
  const isThinData = prediction.thinDataShrunk === true;

  // Downstream Risk & Staking Filter scaled by V_L
  const vL = Math.max(
    0.75,
    Math.min(1.35, prediction.volatilityContext?.volatilityCoefficient ?? 1.0)
  );
  const minEvBase = settings?.minEvBase ?? 0.03;
  const kellyBase = settings?.kellyBaseFraction ?? 0.25;
  // #5: per-market-family EV thresholds replace the single global
  // minEvEffective (computed per key inside addMarket). #1: EV is computed
  // from p_stats, never from the blended headline probability.
  const oddsObj = marketOddsOverride || prediction.marketOdds;
  let bestValueBet: ValueBetRecommendation | undefined;

  // #1: stats-only view of this prediction, derived through the exact same
  // matrix code path as the headline markets (deriveMarketProbabilitiesFromMatrix).
  const statsView: PoissonPrediction | null =
    prediction.statsHomeWinProb !== undefined
      ? {
          ...prediction,
          homeWinProb: prediction.statsHomeWinProb,
          drawProb: prediction.statsDrawProb ?? prediction.drawProb,
          awayWinProb: prediction.statsAwayWinProb ?? prediction.awayWinProb,
          over15Prob: prediction.statsOver15Prob ?? prediction.over15Prob,
          over25Prob: prediction.statsOver25Prob ?? prediction.over25Prob,
          over35Prob: prediction.statsOver35Prob ?? prediction.over35Prob,
          bttsProb: prediction.statsBttsProb ?? prediction.bttsProb,
          probabilityMatrix: prediction.statsProbabilityMatrix ?? prediction.probabilityMatrix,
        }
      : null;
  const statsDerived = statsView ? deriveMarketProbabilitiesFromMatrix(statsView) : null;

  // Depth estimate for Kelly scaling (#4 regime change); the fuller
  // inferredMinDepth is computed below for conviction gating.
  const depthEstimate = (): number => {
    const hasXg =
      prediction.xgBreakdown?.homeRollingMatchesEvaluated !== undefined &&
      prediction.xgBreakdown?.awayRollingMatchesEvaluated !== undefined;
    const rolling = hasXg
      ? Math.min(
          prediction.xgBreakdown!.homeRollingMatchesEvaluated!,
          prediction.xgBreakdown!.awayRollingMatchesEvaluated!
        )
      : Math.min(
          prediction.measurements?.h2h?.homeRecentMatches?.length ?? 0,
          prediction.measurements?.h2h?.awayRecentMatches?.length ?? 0
        );
    const played = Math.min(
      prediction.standingsContext?.home?.played ?? 0,
      prediction.standingsContext?.away?.played ?? 0
    );
    return Math.max(rolling, played >= 2 ? played : 0);
  };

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
    const decOdds = lookupMarketDecimalOdds(oddsObj, key);
    const passesMinOdds = isAboveMinRecommendationOdds(prob, decOdds);
    let evEdge: number | undefined;
    let isPositiveEV: boolean | undefined;
    let kellyStakeFraction: number | undefined;

    if (decOdds && decOdds > 1.01) {
      // #1: EV from p_stats (statsDerived), not the blended headline prob.
      // #5: per-market-family EV threshold instead of one global 3% × V_L.
      const evProb = statsDerived?.[key] ?? prob;
      const minEvForKey = evThresholdForMarket(key, vL, minEvBase);
      evEdge = Number((evProb * decOdds - 1).toFixed(4));
      isPositiveEV = passesMinOdds && evEdge >= minEvForKey;
      const b = decOdds - 1;
      const fullKelly = Math.max(0, (evProb * b - (1 - evProb)) / b);
      const kellyFrac = kellyFractionForContext({ kellyBase, vL, effectiveMinDepth: depthEstimate() });
      kellyStakeFraction = isPositiveEV
        ? Number(Math.min(0.25, fullKelly * kellyFrac).toFixed(4))
        : 0;

      const isTwoWayNonCombo =
        upperKey.startsWith('OVER_') ||
        upperKey.startsWith('UNDER_') ||
        upperKey.startsWith('BTTS_') ||
        upperKey.startsWith('DOUBLE_CHANCE_') ||
        upperKey.startsWith('HOME_') ||
        upperKey.startsWith('AWAY_') ||
        upperKey.startsWith('MULTIGOALS_');
      const passesCoinFlipFloor = isTwoWayNonCombo ? evProb >= 0.55 : evProb >= 0.45;

      if (
        isPositiveEV &&
        passesMinOdds &&
        !EXCLUDED_TIP_KEYS.has(key) &&
        passesCoinFlipFloor &&
        // Fix 6: thin-data picks need 2× the normal EV bar.
        (!isThinData || evEdge >= minEvForKey * THIN_DATA_EV_MULTIPLIER) &&
        (!bestValueBet || evEdge > bestValueBet.evEdge)
      ) {
        bestValueBet = {
          key,
          name,
          probability: evProb,
          marketOdds: decOdds,
          evEdge,
          minEvRequired: isThinData ? Number((minEvForKey * THIN_DATA_EV_MULTIPLIER).toFixed(4)) : minEvForKey,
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
      minEvThreshold: decOdds && decOdds > 1.01 ? evThresholdForMarket(key, vL, minEvBase) : undefined,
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

  const outcomeCandidates = markets.filter(
    (m) =>
      !EXCLUDED_TIP_KEYS.has(m.key) &&
      !FRAGILE_BAND_KEYS.has(m.key) &&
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
  const standingsPlayedMin = Math.min(
    prediction.standingsContext?.home?.played ?? 0,
    prediction.standingsContext?.away?.played ?? 0
  );
  const actualRollingMinDepth = hasXgMatchCounts
    ? Math.min(
        prediction.xgBreakdown!.homeRollingMatchesEvaluated!,
        prediction.xgBreakdown!.awayRollingMatchesEvaluated!
      )
    : h2hRecentMin;
  const effectiveObservedDepth = Math.max(actualRollingMinDepth, standingsPlayedMin >= 2 ? standingsPlayedMin : 0);
  const storedEffectiveDepth = prediction.mostLikelyOutcome?.effectiveMinDepth;
  const inferredMinDepth =
    options?.effectiveMinDepth !== undefined
      ? hasXgMatchCounts
        ? Math.min(options.effectiveMinDepth, Math.max(actualRollingMinDepth, standingsPlayedMin >= 2 ? standingsPlayedMin : 0))
        : options.effectiveMinDepth
      : storedEffectiveDepth !== undefined
      ? Math.max(storedEffectiveDepth, effectiveObservedDepth)
      : effectiveObservedDepth;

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
    const directOdds = lookupMarketDecimalOdds(oddsObj, key);
    if (!directOdds || directOdds <= 1.01) return undefined;

    const byKey = oddsObj.marketOddsByKey;
    const hO = byKey?.HOME_WIN ?? oddsObj.homeOdds;
    const dO = byKey?.DRAW ?? oddsObj.drawOdds;
    const aO = byKey?.AWAY_WIN ?? oddsObj.awayOdds;
    if ((key === 'HOME_WIN' || key === 'DRAW' || key === 'AWAY_WIN') && hO && dO && aO && hO > 1.01 && dO > 1.01 && aO > 1.01) {
      // #6: Shin de-vigging for 1X2.
      const [ph, pd, pa] = shinDevig3Way(hO, dO, aO);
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
    const compKey = PAIR_COMPLEMENT[key];
    const compOdds = compKey ? lookupMarketDecimalOdds(oddsObj, compKey) : undefined;
    if (compOdds && compOdds > 1.01) {
      return powerDevig2Way(directOdds, compOdds)[0];
    }
    return Math.min(0.96, Math.max(0.04, Math.pow(1 / directOdds, 1.06)));
  };

  const predTotalXG = (prediction.homeXG || 0) + (prediction.awayXG || 0);
  const homeRawConcededAvg = computeRecentConcededAvg(prediction.measurements?.h2h?.homeRecentMatches);
  const awayRawConcededAvg = computeRecentConcededAvg(prediction.measurements?.h2h?.awayRecentMatches);
  const hasLeakyDefenseSignal =
    homeRawConcededAvg >= 1.35 ||
    awayRawConcededAvg >= 1.35 ||
    (prediction.homeDefenseStrength ?? 0) >= 1.30 ||
    (prediction.awayDefenseStrength ?? 0) >= 1.30;

  const GOAL_TOTAL_KEYS = new Set<MarketOption['key']>([
    'OVER_15',
    'UNDER_15',
    'OVER_25',
    'UNDER_25',
    'OVER_35',
    'UNDER_35',
  ]);
  const isHighVarianceTier =
    activeRule.tier === 'INTERNATIONAL_FRIENDLY' ||
    activeRule.tier === 'YOUTH_RESERVE' ||
    activeRule.tier === 'NOVELTY_SMALL_SIDED' ||
    (activeRule.tier === 'LOWER_NON_LEAGUE' && activeRule.source === 'TIER_PRIOR');

  const scoreCandidateTip = (m: MarketOption): number => {
    let score = m.probability;
    if (FRAGILE_BAND_KEYS.has(m.key)) {
      score -= 0.055;
    }

    const isStraight1X2 = m.key === 'HOME_WIN' || m.key === 'AWAY_WIN' || m.key === 'DRAW';
    const isDoubleChance = m.key === 'DOUBLE_CHANCE_1X' || m.key === 'DOUBLE_CHANCE_X2';
    const isGoalTotal = GOAL_TOTAL_KEYS.has(m.key);

    if (isStraight1X2) {
      score -= activeRule.oneX2Penalty;
      if (m.probability < activeRule.straight1X2MinProb) {
        score -= 0.085;
      }
    } else if (isDoubleChance) {
      score += activeRule.safeMarketBoost;
    } else if (m.key === 'OVER_15') {
      if (predTotalXG < 2.40) {
        score -= Math.min(0.055, (2.40 - predTotalXG) * 0.065);
      }
      if (
        prediction.xgBreakdown &&
        Math.min(prediction.xgBreakdown.homeRawXG, prediction.xgBreakdown.awayRawXG) < 0.65
      ) {
        score -= 0.025;
      }
      if (vL >= 1.12) {
        score -= 0.015;
      }
    } else if (m.key === 'UNDER_35') {
      if (predTotalXG > 2.25) {
        score -= Math.min(0.065, (predTotalXG - 2.25) * 0.08);
      }
      if (hasLeakyDefenseSignal) {
        score -= 0.03;
      }
      if (isHighVarianceTier) {
        score -= 0.025;
      }
    }

    if (isGoalTotal) {
      if (activeRule.overUnderPenalty && activeRule.overUnderPenalty > 0) {
        score -= activeRule.overUnderPenalty;
      }
      if (m.probability < 0.60) {
        score -= (0.60 - m.probability) * 0.35;
      }
      if (m.marketOdds && m.marketOdds > 1.01) {
        const expectedReturn = m.probability * m.marketOdds;
        if (m.marketOdds < 1.30 && expectedReturn < 0.99) {
          score -= 0.045;
        } else if (expectedReturn < 0.975) {
          score -= 0.035;
        }
      }
    }

    if (
      m.marketOdds &&
      m.marketOdds > 1.01 &&
      m.marketOdds < 1.24 &&
      (m.key === 'UNDER_35' || m.key === 'OVER_15' || m.key === 'HOME_UNDER_15' || m.key === 'AWAY_UNDER_15')
    ) {
      score -= m.marketOdds < 1.15 ? 0.085 : m.marketOdds < 1.19 ? 0.065 : 0.042;
    }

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

    const deviggedProb = deviggedMarketProb(m.key);
    if (deviggedProb !== undefined) {
      const divGap = m.probability - deviggedProb;
      if (isGoalTotal) {
        if (divGap > 0.035) {
          score -= Math.min(0.22, (divGap - 0.035) * 1.2);
        } else if (Math.abs(divGap) <= 0.025) {
          score += 0.008;
        }
      } else if (divGap > 0.07) {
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
    const selectedIsGoalTotal = GOAL_TOTAL_KEYS.has(mostLikelyMarket.key);
    const fails1X2Gate = selectedIsStraight1X2 && p < activeRule.straight1X2MinProb;
    const leagueOuMinProb = selectedIsGoalTotal
      ? Math.max(0.60, activeRule.overUnderMinProb ?? 0.62)
      : 0;
    const failsOuGate = selectedIsGoalTotal && p < leagueOuMinProb;
    const failsDepthGate =
      // 70% gate removed (2026-12-31): thin-data fixtures (depth 0–5,
      // shrunk toward the league average) are predicted, not skipped,
      // so the depth gate must not force them to SKIP here — the
      // thin-data cap below demotes them to LOW instead.
      !isThinData &&
      (inferredMinDepth < 2 ||
        (!hasCorroboration && inferredMinDepth < activeRule.minTeamDepth) ||
        (selectedIsStraight1X2 && inferredMinDepth < activeRule.minTeamDepth));

    const selectedDeviggedProb = deviggedMarketProb(mostLikelyMarket.key);
    const marketDivergenceGap =
      selectedDeviggedProb !== undefined ? p - selectedDeviggedProb : 0;
    const maxAllowedDivGap = selectedIsGoalTotal ? 0.05 : 0.075;
    const failsMarketDivergenceGate =
      selectedDeviggedProb !== undefined &&
      (marketDivergenceGap > maxAllowedDivGap ||
        (selectedDeviggedProb < (selectedIsGoalTotal ? 0.62 : 0.60) &&
          p >= 0.66));

    const failsCoinFlipFloor = p < (selectedIsGoalTotal ? 0.60 : 0.55);

    const isTotalsOrTeamUnder =
      mostLikelyMarket.key === 'OVER_15' ||
      mostLikelyMarket.key === 'UNDER_35' ||
      mostLikelyMarket.key === 'HOME_UNDER_15' ||
      mostLikelyMarket.key === 'AWAY_UNDER_15';
    const hasNegativeEvAtShortOdds =
      mostLikelyMarket.marketOdds !== undefined &&
      mostLikelyMarket.marketOdds > 1.01 &&
      mostLikelyMarket.marketOdds < 1.28 &&
      p * mostLikelyMarket.marketOdds < 0.988;
    const failsShortTotalsNegativeEv =
      selectedIsGoalTotal &&
      mostLikelyMarket.marketOdds !== undefined &&
      mostLikelyMarket.marketOdds > 1.01 &&
      mostLikelyMarket.marketOdds < 1.26 &&
      p * mostLikelyMarket.marketOdds < 0.985;

    const isFragileForElite =
      FRAGILE_BAND_KEYS.has(mostLikelyMarket.key) ||
      hasNegativeEvAtShortOdds ||
      (mostLikelyMarket.marketOdds !== undefined &&
        mostLikelyMarket.marketOdds > 1.01 &&
        mostLikelyMarket.marketOdds < (isTotalsOrTeamUnder ? 1.24 : 1.16));

    // Unanchored STATS_ONLY predictions (no Melbet odds corroboration) cannot reach HIGH/ELITE conviction
    const passesMarketForElite =
      selectedDeviggedProb !== undefined &&
      selectedDeviggedProb >= 0.72 &&
      marketDivergenceGap <= (selectedIsGoalTotal ? 0.04 : 0.065) &&
      inferredMinDepth >= Math.max(4, activeRule.minTeamDepth);
    const passesMarketForHigh =
      selectedDeviggedProb !== undefined &&
      selectedDeviggedProb >= 0.64 &&
      marketDivergenceGap <= (selectedIsGoalTotal ? 0.05 : 0.075) &&
      inferredMinDepth >= Math.max(4, activeRule.minTeamDepth);

    let convictionTier: ConvictionTier;
    let selectionReason: string;

    if (
      failsCoinFlipFloor ||
      fails1X2Gate ||
      failsOuGate ||
      failsDepthGate ||
      failsMarketDivergenceGate ||
      failsShortTotalsNegativeEv
    ) {
      convictionTier = 'SKIP';
      selectionReason = failsCoinFlipFloor
        ? `Low-confidence probability (${(p * 100).toFixed(1)}% < ${selectedIsGoalTotal ? 60 : 55}%); Skip advised`
        : failsMarketDivergenceGate
        ? `Extreme model vs Melbet divergence (${(p * 100).toFixed(1)}% vs ${(selectedDeviggedProb! * 100).toFixed(1)}% fair market); Skip advised`
        : failsShortTotalsNegativeEv
        ? `Short-odds Totals negative EV (${mostLikelyMarket.marketOdds?.toFixed(2)} @ ${(p * 100).toFixed(1)}%); Skip advised`
        : failsOuGate
        ? `O/U pick (${(p * 100).toFixed(1)}%) below ${activeRule.tierLabel} ${Math.round(leagueOuMinProb * 100)}% O/U gate; Skip advised`
        : fails1X2Gate
        ? `1X2 pick (${(p * 100).toFixed(1)}%) below ${activeRule.tierLabel} ${Math.round(activeRule.straight1X2MinProb * 100)}% 1X2 gate; Skip advised`
        : `Insufficient real match history (depth=${inferredMinDepth}, required >=${activeRule.minTeamDepth}); Skip advised`;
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
    } else if (
      (inferredMinDepth >= 2 || isThinData) &&
      p >= minMediumProb &&
      // 70% gate removed (2026-12-31): thin-data fixtures are predicted,
      // not skipped, so the score floor must not keep them at SKIP — the
      // score is low precisely because the data is thin (depth penalties
      // already drag it down), and the thin-data safeguards are the LOW
      // cap below plus the doubled EV bar, not this floor. The probability
      // floor and all the other gates above still apply.
      (clampedScore >= minSkipFloor || isThinData)
    ) {
      convictionTier = 'MEDIUM';
      selectionReason = `Actionable ${(p * 100).toFixed(1)}% edge clearing ${activeRule.tierLabel} >=${Math.round(minMediumProb * 100)}% floor`;
    } else {
      convictionTier = 'SKIP';
      selectionReason = `Below ${activeRule.tierLabel} >=${Math.round(minMediumProb * 100)}% floor (${(p * 100).toFixed(1)}%, depth=${inferredMinDepth}); Skip advised`;
    }

    // Fix 6: thin-data predictions never stay ELITE/HIGH/MEDIUM — the
    // MEDIUM slot above is reachable on probability/score merit even at
    // depth 0–1, but the cap demotes it to LOW here. SKIP stays SKIP
    // (no pick either way) when the probability or score floor fails.
    if (isThinData && convictionTier !== 'SKIP') {
      convictionTier = 'LOW';
      selectionReason = `Thin-data prediction (depth=${inferredMinDepth}, strengths shrunk to league avg); low confidence`;
    }

    // Best-pick fix 2: a SKIP verdict on the probability pick no longer
    // deletes the value pick. The two are judged by different rules
    // (conviction gates vs stats-EV); hiding the best-EV market exactly
    // when the favourite is least certain was the opposite of useful.
    // Surfaces show the value pick with the SKIP tier as the caveat.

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
