import crypto from 'crypto';
import { db } from '../core/db.js';
import { isSqliteEnabled } from '../core/sqliteClient.js';
import {
  DEFAULT_ENGINE_SETTINGS,
  FavoriteLeagueEntry,
  Fixture,
  LeagueGroupDTO,
  MarketOption,
  ScrapedMarketOdds,
} from '../core/types.js';
import { ApexEngine } from '../core/poisson.js';
import { inferEffectiveMinDepthFromPrediction } from '../core/poissonMarkets.js';
import { resolveTierRuleFallback } from '../core/leagueRules.js';
import { computeTeamFormTrend } from '../core/formTrend.js';
import {
  CompetitionContext,
  getTeamJoinKey,
} from '../core/feedParser.js';
import {
  getFixtureSortableDateTime,
  getLeaguePopularityScore,
  sortFixturesByPopularityInPlace,
} from '../core/leaguePriority.js';
import {
  extractMelbetOddFromScraped,
  getHistoryMarketCategory,
  hasMinOddsFloorViolation,
  isDisallowedMarketKey,
  normalizeMarketKey,
  parseUpcomingMarketFilter,
  scoreOverUnderCandidate,
} from '../core/marketEvaluator.js';
import { isAboveMinRecommendationOdds } from '../core/oddsMath.js';
import { DEFAULT_POPULAR_MARKET_KEYS } from '../core/marketActivity.js';

export type SortByOption = 'DEFAULT' | 'PROB_DESC' | 'PROB_ASC' | 'HOME_DESC' | 'DRAW_DESC' | 'AWAY_DESC';
export type MarketFilterOption = string;

export interface WorkerQueryParams {
  league?: string;
  favoriteLeagues?: Array<string | FavoriteLeagueEntry>;
  dateFilter?: string;
  date?: string;
  startDate?: string;
  endDate?: string;
  search?: string;
  sortBy?: string;
  marketFilter?: string;
  popularMarkets?: string[];
  page?: number;
  pageSize?: number;
  forceRefresh?: boolean;
  /**
   * Internal perf/free-tier flag: when false, stale-while-revalidate is bypassed
   * and the query always builds fresh (used by background refreshes and boot
   * pre-warm). Defaults to true. Not set by routers.
   */
  serveStale?: boolean;
}

export interface WorkerIndexedRecord {
  slimFixture: Fixture;
  fullMarkets?: MarketOption[];
  marketOdds?: ScrapedMarketOdds;
  cleanId: string;
  teamPairKey?: string;
  sortableDateTime: number;
  searchBlob: string;
  isLiveInDb: boolean;
}

export interface CachedSerializedResponse {
  jsonPayload: string;
  etag: string;
  timestamp: number;
  resolvedDateFilter?: string;
  count?: number;
}

export function round1(val: number): number {
  const normalized = val > 1.0 ? val : val * 100;
  return Math.round(normalized * 10) / 10;
}

export function format1(val: number): string {
  return `${round1(val).toFixed(1)}%`;
}

export function normTeamKey(name?: string, comp?: CompetitionContext | string | null): string {
  return getTeamJoinKey(name, comp);
}

export function extractMelbetOddsServer(
  marketKey: string,
  marketOdds?: ScrapedMarketOdds
): number | null {
  return extractMelbetOddFromScraped(marketKey, marketOdds) ?? null;
}

export function satisfiesOddsStandard(marketKey: string, prob: number, marketOdds?: ScrapedMarketOdds): boolean {
  const melbet = extractMelbetOddsServer(marketKey, marketOdds);
  return isAboveMinRecommendationOdds(prob, melbet);
}

export function getFeaturedMarketCategory(key: MarketOption['key']): string {
  if (key === 'HOME_WIN' || key === 'DRAW' || key === 'AWAY_WIN') return '1X2';
  if (key.startsWith('DOUBLE_CHANCE_') || key.startsWith('DNB_')) return 'DOUBLE_CHANCE';
  if (key.startsWith('OVER_') || key.startsWith('UNDER_')) return 'OVER_UNDER';
  if (key.startsWith('BTTS_')) return 'BTTS';
  if (key.startsWith('COMBO_') || key === 'HOME_WIN_TO_NIL' || key === 'AWAY_WIN_TO_NIL') return 'COMBOS';
  if (key.startsWith('HOME_') || key.startsWith('AWAY_')) return 'TEAM_GOALS';
  return 'SPECIALS';
}

export const WORKER_TRIVIAL_EXTREME_KEYS = new Set<MarketOption['key']>([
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

export function getShortMarketLabel(key: MarketOption['key'], fallbackName?: string): string {
  switch (key) {
    case 'HOME_WIN': return '1';
    case 'DRAW': return 'X';
    case 'AWAY_WIN': return '2';
    case 'DOUBLE_CHANCE_1X': return '1X';
    case 'DOUBLE_CHANCE_X2': return 'X2';
    case 'DOUBLE_CHANCE_12': return '12';
    case 'DNB_HOME': return 'DNB 1';
    case 'DNB_AWAY': return 'DNB 2';
    case 'OVER_15': return 'O1.5';
    case 'UNDER_15': return 'U1.5';
    case 'OVER_25': return 'O2.5';
    case 'UNDER_25': return 'U2.5';
    case 'OVER_35': return 'O3.5';
    case 'UNDER_35': return 'U3.5';
    case 'OVER_45': return 'O4.5';
    case 'UNDER_45': return 'U4.5';
    case 'BTTS_YES': return 'GG';
    case 'BTTS_NO': return 'NG';
    case 'COMBO_1_OVER_15': return '1 & O1.5';
    case 'COMBO_2_OVER_15': return '2 & O1.5';
    case 'COMBO_1_OVER_25': return '1 & O2.5';
    case 'COMBO_2_OVER_25': return '2 & O2.5';
    case 'COMBO_1_OVER_35': return '1 & O3.5';
    case 'COMBO_2_OVER_35': return '2 & O3.5';
    case 'COMBO_1_UNDER_25': return '1 & U2.5';
    case 'COMBO_2_UNDER_25': return '2 & U2.5';
    case 'COMBO_1_UNDER_35': return '1 & U3.5';
    case 'COMBO_2_UNDER_35': return '2 & U3.5';
    case 'COMBO_X_UNDER_25': return 'X & U2.5';
    case 'COMBO_X_OVER_15': return 'X & O1.5';
    case 'COMBO_1_BTTS': return '1 & GG';
    case 'COMBO_2_BTTS': return '2 & GG';
    case 'COMBO_X_BTTS': return 'X & GG';
    case 'COMBO_1X_OVER_15': return '1X & O1.5';
    case 'COMBO_X2_OVER_15': return 'X2 & O1.5';
    case 'COMBO_12_OVER_15': return '12 & O1.5';
    case 'COMBO_1X_OVER_25': return '1X & O2.5';
    case 'COMBO_X2_OVER_25': return 'X2 & O2.5';
    case 'COMBO_12_OVER_25': return '12 & O2.5';
    case 'COMBO_1X_UNDER_25': return '1X & U2.5';
    case 'COMBO_X2_UNDER_25': return 'X2 & U2.5';
    case 'COMBO_1X_UNDER_35': return '1X & U3.5';
    case 'COMBO_X2_UNDER_35': return 'X2 & U3.5';
    case 'COMBO_12_UNDER_35': return '12 & U3.5';
    case 'COMBO_1X_BTTS': return '1X & GG';
    case 'COMBO_X2_BTTS': return 'X2 & GG';
    case 'COMBO_12_BTTS': return '12 & GG';
    case 'COMBO_BTTS_OVER_25': return 'GG & O2.5';
    case 'COMBO_BTTS_OVER_35': return 'GG & O3.5';
    case 'COMBO_BTTS_UNDER_35': return 'GG & U3.5';
    case 'COMBO_BTTS_NO_UNDER_25': return 'NG & U2.5';
    case 'HOME_WIN_TO_NIL': return '1 Nil';
    case 'AWAY_WIN_TO_NIL': return '2 Nil';
    case 'HOME_OVER_15': return 'H O1.5';
    case 'HOME_UNDER_15': return 'H U1.5';
    case 'HOME_OVER_25': return 'H O2.5';
    case 'AWAY_OVER_15': return 'A O1.5';
    case 'AWAY_UNDER_15': return 'A U1.5';
    case 'AWAY_OVER_25': return 'A O2.5';
    case 'HOME_CLEAN_SHEET': return 'H CS';
    case 'AWAY_CLEAN_SHEET': return 'A CS';
    case 'HANDICAP_HOME_MINUS_1': return 'H -1.5';
    case 'HANDICAP_AWAY_MINUS_1': return 'A -1.5';
    case 'MULTIGOALS_1_3': return '1-3 G';
    case 'MULTIGOALS_2_4': return '2-4 G';
    case 'MULTIGOALS_2_5': return '2-5 G';
    default:
      return fallbackName ? fallbackName.slice(0, 12) : String(key).slice(0, 12);
  }
}

export function mapMarketToPickType(
  key: MarketOption['key']
): NonNullable<Fixture['highestPick']>['type'] {
  if (key === 'HOME_WIN') return '1';
  if (key === 'DRAW') return 'X';
  if (key === 'AWAY_WIN') return '2';
  if (key === 'OVER_15' || key === 'OVER_25' || key === 'OVER_35' || key === 'OVER_45') return 'O2.5';
  if (key === 'UNDER_15' || key === 'UNDER_25' || key === 'UNDER_35' || key === 'UNDER_45') return 'U2.5';
  if (key === 'BTTS_YES') return 'BTTS_Y';
  if (key === 'BTTS_NO') return 'BTTS_N';
  if (key === 'DOUBLE_CHANCE_1X') return '1X';
  if (key === 'DOUBLE_CHANCE_X2') return 'X2';
  if (key.startsWith('COMBO_') || key === 'HOME_WIN_TO_NIL' || key === 'AWAY_WIN_TO_NIL') return 'COMBO';
  return 'MARKET';
}

export function computePrecomputedFields(
  f: Fixture,
  activeSettings?: any
): {
  authoritativePick?: Fixture['authoritativePick'];
  highestPick?: Fixture['highestPick'];
  comboPick?: Fixture['comboPick'];
  dcPick?: Fixture['dcPick'];
  probs?: Fixture['probs'];
  formTrend?: Fixture['formTrend'];
  popularityScore: number;
  slimPrediction?: Fixture['prediction'];
  resolvedMarkets?: MarketOption[];
  hasPrediction: boolean;
} {
  const popularityScore = getLeaguePopularityScore(f.league, f.leagueName, f.stage);
  const h2hMeas = f.measurements?.h2h || f.prediction?.measurements?.h2h;
  const homeTrend = computeTeamFormTrend(
    f.homeStats?.recentMatches || h2hMeas?.homeRecentMatches,
    f.homeStats?.recentForm
  );
  const awayTrend = computeTeamFormTrend(
    f.awayStats?.recentMatches || h2hMeas?.awayRecentMatches,
    f.awayStats?.recentForm
  );
  const formTrend: Fixture['formTrend'] =
    homeTrend || awayTrend
      ? {
          ...(homeTrend ? { home: homeTrend } : {}),
          ...(awayTrend ? { away: awayTrend } : {}),
        }
      : undefined;

  const pred = f.prediction;

  if (!pred) {
    return {
      popularityScore,
      formTrend,
      hasPrediction: false,
    };
  }

  const safeProb = (val: any): number => {
    const num = Number(val);
    return Number.isFinite(num) && num >= 0 ? num : 0;
  };
  const hw = safeProb(pred.homeWinProb);
  const dr = safeProb(pred.drawProb);
  const aw = safeProb(pred.awayWinProb);
  const o25 = safeProb(pred.over25Prob);
  const u25 = Math.max(0, 1 - o25);
  const bttsY = safeProb(pred.bttsProb);
  const bttsN = Math.max(0, 1 - bttsY);

  const oddsRef = f.marketOdds || pred?.marketOdds;
  const oneX2Candidates = [
    { key: 'HOME_WIN' as const, type: '1' as const, label: `${f.homeTeam} Win`, prob: hw },
    { key: 'DRAW' as const, type: 'X' as const, label: 'Draw', prob: dr },
    { key: 'AWAY_WIN' as const, type: '2' as const, label: `${f.awayTeam} Win`, prob: aw },
  ]
    .filter((c) => c.prob > 0 && satisfiesOddsStandard(c.key, c.prob, oddsRef))
    .sort((a, b) => b.prob - a.prob);

  const authCandidate = oneX2Candidates[0];
  const authoritativePick: Fixture['authoritativePick'] = authCandidate
    ? {
        key: authCandidate.key,
        type: authCandidate.type,
        label: authCandidate.label,
        shortLabel: authCandidate.type,
        probability: authCandidate.prob,
        probabilityPercent: round1(authCandidate.prob),
        probabilityFormatted: format1(authCandidate.prob),
      }
    : undefined;

  let resolvedMarkets: MarketOption[];
  let calcMostLikely = f.mostLikelyOutcome || pred.mostLikelyOutcome;
  if (calcMostLikely?.marketKey && isDisallowedMarketKey(calcMostLikely.marketKey)) {
    calcMostLikely = undefined;
  }

  const hasStoredCombos =
    Array.isArray(f.markets) && f.markets.some((m) => m.key.startsWith('COMBO_'));
  const hasStoredTotals =
    Array.isArray(f.markets) && f.markets.some((m) => m.key === 'OVER_25');
  const violatesMinOddsFloor = hasMinOddsFloorViolation({
    mostLikelyOutcome: calcMostLikely,
    bestValueBet: pred.bestValueBet,
    markets: f.markets,
    oddsRef,
  });

  let effectivePredBestValueBet = pred.bestValueBet;

  if (hasStoredCombos && hasStoredTotals && f.markets && !violatesMinOddsFloor) {
    resolvedMarkets = f.markets.filter((m) => !isDisallowedMarketKey(m.key) && m.key !== 'DOUBLE_CHANCE_12');
  } else {
    const resolvedSettings = activeSettings || db.getSettings() || DEFAULT_ENGINE_SETTINGS;
    const resolvedLeagueRule =
      pred.leagueRuleContext ||
      (isSqliteEnabled() ? db.getLeagueRule(f.league, f.leagueName) : null) ||
      resolveTierRuleFallback(f.league, f.leagueName, f.stage);
    const effectiveMinDepth = inferEffectiveMinDepthFromPrediction(pred, calcMostLikely);
    const calc = ApexEngine.calculateMarkets(
      pred,
      resolvedSettings,
      f.homeTeam,
      f.awayTeam,
      oddsRef,
      {
        effectiveMinDepth,
        leagueRule: resolvedLeagueRule,
      }
    );
    resolvedMarkets = (calc.markets || []).filter((m) => !isDisallowedMarketKey(m.key) && m.key !== 'DOUBLE_CHANCE_12');
    calcMostLikely = calc.mostLikelyOutcome;
    effectivePredBestValueBet = calc.bestValueBet;
  }

  if (calcMostLikely?.marketKey && (!satisfiesOddsStandard(calcMostLikely.marketKey, calcMostLikely.probability, oddsRef) || isDisallowedMarketKey(calcMostLikely.marketKey))) {
    calcMostLikely = undefined;
  }

  const marketCandidates = resolvedMarkets.filter((m) => !WORKER_TRIVIAL_EXTREME_KEYS.has(m.key) && !isDisallowedMarketKey(m.key) && satisfiesOddsStandard(m.key, m.probability, oddsRef));
  const validMarkets = resolvedMarkets.filter((m) => !isDisallowedMarketKey(m.key) && satisfiesOddsStandard(m.key, m.probability, oddsRef));
  const bestMarket = (marketCandidates.length > 0 ? marketCandidates : validMarkets)
    .slice()
    .sort((a, b) => b.probability - a.probability)[0];

  const useCalcMostLikely = Boolean(
    calcMostLikely?.marketKey &&
      !isDisallowedMarketKey(calcMostLikely.marketKey) &&
      !WORKER_TRIVIAL_EXTREME_KEYS.has(calcMostLikely.marketKey) &&
      satisfiesOddsStandard(calcMostLikely.marketKey, calcMostLikely.probability, oddsRef)
  );
  const mlMarketMatch = useCalcMostLikely
    ? resolvedMarkets.find((m) => m.key === calcMostLikely!.marketKey)
    : undefined;

  const selectedHighestKey = useCalcMostLikely
    ? calcMostLikely!.marketKey
    : bestMarket?.key;
  const selectedHighestProb = useCalcMostLikely
    ? (mlMarketMatch?.probability ?? calcMostLikely!.probability)
    : bestMarket?.probability;
  const selectedHighestLabel = useCalcMostLikely
    ? (mlMarketMatch?.name || calcMostLikely!.selection)
    : bestMarket?.name;

  const highestPercent = selectedHighestProb !== undefined ? round1(selectedHighestProb) : undefined;
  const highestPick: Fixture['highestPick'] =
    selectedHighestKey && selectedHighestProb !== undefined && selectedHighestLabel
      ? {
          key: selectedHighestKey,
          type: mapMarketToPickType(selectedHighestKey),
          label: selectedHighestLabel,
          shortLabel: getShortMarketLabel(selectedHighestKey, selectedHighestLabel),
          probability: selectedHighestProb,
          probabilityPercent: highestPercent!,
          probabilityFormatted: format1(selectedHighestProb),
        }
      : undefined;

  const bestCombo = resolvedMarkets
    .filter((m) => (m.key.startsWith('COMBO_') || m.key === 'HOME_WIN_TO_NIL' || m.key === 'AWAY_WIN_TO_NIL') && satisfiesOddsStandard(m.key, m.probability, oddsRef))
    .slice()
    .sort((a, b) => b.probability - a.probability)[0];

  const comboPick: Fixture['comboPick'] = bestCombo
    ? {
        key: bestCombo.key,
        label: bestCombo.name,
        shortLabel: getShortMarketLabel(bestCombo.key, bestCombo.name),
        probability: bestCombo.probability,
        probabilityPercent: round1(bestCombo.probability),
        probabilityFormatted: format1(bestCombo.probability),
      }
    : undefined;

  const bestDc = resolvedMarkets
    .filter(
      (m) =>
        (m.key === 'DOUBLE_CHANCE_1X' || m.key === 'DOUBLE_CHANCE_X2') &&
        satisfiesOddsStandard(m.key, m.probability, oddsRef)
    )
    .slice()
    .sort((a, b) => b.probability - a.probability)[0];

  const dcPick: Fixture['dcPick'] = bestDc
    ? {
        key: bestDc.key,
        label: bestDc.name,
        shortLabel: getShortMarketLabel(bestDc.key, bestDc.name),
        probability: bestDc.probability,
        probabilityPercent: round1(bestDc.probability),
        probabilityFormatted: format1(bestDc.probability),
      }
    : undefined;

  const over25Pct = round1(o25);
  const under25Pct = Number((100 - over25Pct).toFixed(1));
  const bttsYesPct = round1(bttsY);
  const bttsNoPct = Number((100 - bttsYesPct).toFixed(1));

  const over15Val = Number(pred.over15Prob ?? 0);
  const under15Val = Number((1 - over15Val).toFixed(4));
  const over35Val = Number(pred.over35Prob ?? 0);
  const under35Val = Number((1 - over35Val).toFixed(4));

  const tipProbOverUnderCandidates: number[] = [];
  if (over15Val > 0 && satisfiesOddsStandard('OVER_15', over15Val, oddsRef)) tipProbOverUnderCandidates.push(round1(over15Val));
  if (over15Val > 0 && satisfiesOddsStandard('UNDER_15', under15Val, oddsRef)) tipProbOverUnderCandidates.push(round1(under15Val));
  if (satisfiesOddsStandard('OVER_25', o25, oddsRef)) tipProbOverUnderCandidates.push(over25Pct);
  if (satisfiesOddsStandard('UNDER_25', u25, oddsRef)) tipProbOverUnderCandidates.push(under25Pct);
  if (over35Val > 0 && satisfiesOddsStandard('OVER_35', over35Val, oddsRef)) tipProbOverUnderCandidates.push(round1(over35Val));
  if (over35Val > 0 && satisfiesOddsStandard('UNDER_35', under35Val, oddsRef)) tipProbOverUnderCandidates.push(round1(under35Val));
  const tipProbBttsCandidates: number[] = [];
  if (satisfiesOddsStandard('BTTS_YES', bttsY, oddsRef)) tipProbBttsCandidates.push(bttsYesPct);
  if (satisfiesOddsStandard('BTTS_NO', bttsN, oddsRef)) tipProbBttsCandidates.push(bttsNoPct);

  const probs: Fixture['probs'] = {
    home: round1(hw),
    draw: round1(dr),
    away: round1(aw),
    over25: over25Pct,
    under25: under25Pct,
    bttsYes: bttsYesPct,
    bttsNo: bttsNoPct,
    tipProbMostLikely: highestPercent,
    tipProbOverUnder:
      tipProbOverUnderCandidates.length > 0 ? Math.max(...tipProbOverUnderCandidates) : undefined,
    tipProbBtts:
      tipProbBttsCandidates.length > 0 ? Math.max(...tipProbBttsCandidates) : undefined,
    tipProb1X2: authoritativePick?.probabilityPercent,
    tipProbCombo: comboPick?.probabilityPercent,
    tipProbDoubleChance: dcPick?.probabilityPercent,
  };

  // Best-pick fix 2: the value bet is no longer dropped when the MLO tier
  // is SKIP — it is judged by its own EV bar; the callout shows the SKIP
  // tier as the caveat instead.
  const sanitizedBestValueBet =
    effectivePredBestValueBet &&
    !isDisallowedMarketKey(effectivePredBestValueBet.key) &&
    !WORKER_TRIVIAL_EXTREME_KEYS.has(effectivePredBestValueBet.key) &&
    isAboveMinRecommendationOdds(effectivePredBestValueBet.probability, effectivePredBestValueBet.marketOdds)
      ? effectivePredBestValueBet
      : undefined;

  // Minimal prediction summary for list views (eliminates heavy 6x6 matrix, H2H, elo, stats blobs)
  const slimPrediction = {
    homeXG: pred.homeXG,
    awayXG: pred.awayXG,
    homeWinProb: pred.homeWinProb,
    drawProb: pred.drawProb,
    awayWinProb: pred.awayWinProb,
    over15Prob: pred.over15Prob,
    over25Prob: pred.over25Prob,
    over35Prob: pred.over35Prob,
    bttsProb: pred.bttsProb,
    mostLikelyOutcome: calcMostLikely,
    bestValueBet: sanitizedBestValueBet,
    calibrationApplied: pred.calibrationApplied,
    calibrationVersion: pred.calibrationVersion,
    volatilityContext: pred.volatilityContext
      ? {
          leagueId: pred.volatilityContext.leagueId,
          leagueName: pred.volatilityContext.leagueName,
          volatilityCoefficient: pred.volatilityContext.volatilityCoefficient,
          temperature: pred.volatilityContext.temperature,
          isFallback: pred.volatilityContext.isFallback,
        }
      : undefined,
  } as Fixture['prediction'];

  return {
    authoritativePick,
    highestPick,
    comboPick,
    dcPick,
    probs,
    formTrend,
    popularityScore,
    slimPrediction,
    resolvedMarkets,
    hasPrediction: true,
  };
}

export function buildSlimFixture(
  source: Fixture,
  timestamp?: number,
  activeSettings?: any
): { slimFixture: Fixture; computed: ReturnType<typeof computePrecomputedFields> } {
  const computed = computePrecomputedFields(source, activeSettings);
  const slimMarketOdds: ScrapedMarketOdds | undefined =
    source.marketOdds?.provider === 'MELBET'
      ? {
          provider: 'MELBET',
          fetchedAt: source.marketOdds.fetchedAt,
          homeOdds: source.marketOdds.homeOdds,
          drawOdds: source.marketOdds.drawOdds,
          awayOdds: source.marketOdds.awayOdds,
          dc1XOdds: source.marketOdds.dc1XOdds,
          dcX2Odds: source.marketOdds.dcX2Odds,
          over15Odds: source.marketOdds.over15Odds,
          under15Odds: source.marketOdds.under15Odds,
          over25Odds: source.marketOdds.over25Odds,
          under25Odds: source.marketOdds.under25Odds,
          over35Odds: source.marketOdds.over35Odds,
          under35Odds: source.marketOdds.under35Odds,
          over45Odds: source.marketOdds.over45Odds,
          under45Odds: source.marketOdds.under45Odds,
          bttsYesOdds: source.marketOdds.bttsYesOdds,
          bttsNoOdds: source.marketOdds.bttsNoOdds,
          ...(source.marketOdds.marketOddsByKey
            ? { marketOddsByKey: source.marketOdds.marketOddsByKey }
            : {}),
        }
      : undefined;

  const slimFixture: Fixture = {
    id: source.id,
    providerId: source.providerId || 'FLASHSCORE',
    league: source.league,
    leagueName: source.leagueName,
    matchDate: source.matchDate,
    kickOffTime: source.kickOffTime,
    timestamp: timestamp ?? source.timestamp,
    homeTeam: source.homeTeam,
    awayTeam: source.awayTeam,
    homeBadge: source.homeBadge,
    awayBadge: source.awayBadge,
    stage: source.stage,
    status: source.status,
    score: source.score,
    minute: source.minute,
    hasPrediction: computed.hasPrediction,
    prediction: computed.slimPrediction,
    mostLikelyOutcome: computed.slimPrediction?.mostLikelyOutcome,
    authoritativePick: computed.authoritativePick,
    highestPick: computed.highestPick,
    comboPick: computed.comboPick,
    dcPick: computed.dcPick,
    probs: computed.probs,
    ...(slimMarketOdds ? { marketOdds: slimMarketOdds } : {}),
    ...(computed.formTrend ? { formTrend: computed.formTrend } : {}),
    ...(typeof source.completenessScore === 'number' && Number.isFinite(source.completenessScore)
      ? { completenessScore: source.completenessScore }
      : {}),
    popularityScore: computed.popularityScore,
  };

  return { slimFixture, computed };
}

export function buildGroupsForFixtures(fixtures: Fixture[]): LeagueGroupDTO[] {
  const map = new Map<string, LeagueGroupDTO>();
  for (const f of fixtures) {
    const leagueKey = f.league || f.leagueName || 'ALL';
    const leagueName = f.leagueName || f.league || 'Other Competition';
    const subDivision = f.stage || f.leagueName || f.league;
    const headerKey = `${leagueKey}_${subDivision}`;
    const dt = getFixtureSortableDateTime(f);

    let group = map.get(headerKey);
    if (!group) {
      group = {
        leagueKey,
        leagueName,
        subDivision,
        headerKey,
        popularityScore: f.popularityScore ?? getLeaguePopularityScore(leagueKey, leagueName, f.stage),
        latestDateTime: dt,
        fixtureIds: [],
      };
      map.set(headerKey, group);
    }
    if (dt > group.latestDateTime) {
      group.latestDateTime = dt;
    }
    group.fixtureIds.push(f.id);
  }

  return Array.from(map.values()).sort((a, b) => {
    if (a.popularityScore !== b.popularityScore) return b.popularityScore - a.popularityScore;
    if (a.latestDateTime !== b.latestDateTime) return b.latestDateTime - a.latestDateTime;
    return (a.subDivision || a.leagueName).localeCompare(b.subDivision || b.leagueName);
  });
}

export function resolveMarketPickForMarkets(
  markets: MarketOption[] | undefined,
  marketFilter: string,
  popularMarkets?: string[],
  marketOdds?: ScrapedMarketOdds
): Fixture['activeMarketPick'] | null | undefined {
  const { category, specificMarket } = parseUpcomingMarketFilter(marketFilter);
  if (category === 'ALL' && specificMarket === 'AUTO') {
    return undefined;
  }

  if (!markets || markets.length === 0) {
    return null;
  }

  const validMarkets = markets.filter(
    (m) => !isDisallowedMarketKey(m.key) && satisfiesOddsStandard(m.key, m.probability, marketOdds)
  );
  if (validMarkets.length === 0) {
    return null;
  }
  const poolMarkets = validMarkets;

  let matched: MarketOption | undefined;

  if (specificMarket !== 'AUTO') {
    matched = poolMarkets.find((m) => normalizeMarketKey(m.key) === specificMarket);
  } else if (category === 'POPULAR') {
    const cleanPopular = (
      Array.isArray(popularMarkets) && popularMarkets.length > 0
        ? popularMarkets
        : [...DEFAULT_POPULAR_MARKET_KEYS]
    )
      .map((k) => normalizeMarketKey(k))
      .filter((k) => k && !isDisallowedMarketKey(k))
      .slice(0, 3);

    const priorityPool =
      cleanPopular.length > 0 ? cleanPopular : [...DEFAULT_POPULAR_MARKET_KEYS];

    const matchingMarkets = poolMarkets.filter((m) => {
      const normKey = normalizeMarketKey(m.key);
      return priorityPool.includes(normKey);
    });

    if (matchingMarkets.length > 0) {
      matched = matchingMarkets
        .slice()
        .sort((a, b) => {
          const rankA = priorityPool.indexOf(normalizeMarketKey(a.key));
          const rankB = priorityPool.indexOf(normalizeMarketKey(b.key));
          const bonusA = rankA === 0 ? 0.025 : rankA === 1 ? 0.012 : 0;
          const bonusB = rankB === 0 ? 0.025 : rankB === 1 ? 0.012 : 0;
          const scoreA = (a.probability || 0) + bonusA;
          const scoreB = (b.probability || 0) + bonusB;
          if (scoreB !== scoreA) return scoreB - scoreA;
          return rankA - rankB;
        })[0];
    } else {
      const fallbackPool = poolMarkets.filter(
        (m) => !WORKER_TRIVIAL_EXTREME_KEYS.has(m.key)
      );
      matched = (fallbackPool.length > 0 ? fallbackPool : poolMarkets)
        .slice()
        .sort((a, b) => b.probability - a.probability)[0];
    }
  } else if (category === 'DOUBLE_CHANCE') {
    const dcOnly = poolMarkets.filter((m) => m.key === 'DOUBLE_CHANCE_1X' || m.key === 'DOUBLE_CHANCE_X2');
    const pool =
      dcOnly.length > 0
        ? dcOnly
        : poolMarkets.filter((m) => getHistoryMarketCategory(m.key) === 'DOUBLE_CHANCE' && m.key !== 'DOUBLE_CHANCE_12');
    matched = pool.slice().sort((a, b) => b.probability - a.probability)[0];
  } else {
    const pool = poolMarkets.filter(
      (m) =>
        getHistoryMarketCategory(m.key) === category &&
        !WORKER_TRIVIAL_EXTREME_KEYS.has(m.key)
    );
    const resolvedPool =
      pool.length > 0
        ? pool
        : poolMarkets.filter((m) => getHistoryMarketCategory(m.key) === category);
    if (category === 'OVER_UNDER') {
      matched = resolvedPool
        .slice()
        .sort(
          (a, b) =>
            scoreOverUnderCandidate(b.key, b.probability, b.marketOdds, marketOdds) -
            scoreOverUnderCandidate(a.key, a.probability, a.marketOdds, marketOdds)
        )[0];
    } else {
      matched = resolvedPool.slice().sort((a, b) => b.probability - a.probability)[0];
    }
  }

  if (!matched) {
    return null;
  }

  return {
    key: matched.key,
    label: matched.name,
    shortLabel: getShortMarketLabel(matched.key, matched.name),
    probability: matched.probability,
    probabilityPercent: round1(matched.probability),
    probabilityFormatted: format1(matched.probability),
    category: getHistoryMarketCategory(matched.key),
  };
}

export function getTipProbForSort(f: Fixture, marketFilter: string): number {
  if (f.activeMarketPick) return f.activeMarketPick.probabilityPercent;
  if (!f.probs) return 0;
  if (marketFilter === 'COMBOS') return f.probs.tipProbCombo ?? f.comboPick?.probabilityPercent ?? 0;
  if (marketFilter === 'DOUBLE_CHANCE') return f.probs.tipProbDoubleChance ?? f.dcPick?.probabilityPercent ?? 0;
  if (marketFilter === 'OVER_UNDER') return f.probs.tipProbOverUnder ?? Math.max(f.probs.over25, f.probs.under25);
  if (marketFilter === 'BTTS') return f.probs.tipProbBtts ?? Math.max(f.probs.bttsYes, f.probs.bttsNo);
  if (marketFilter === '1X2') return f.probs.tipProb1X2 ?? (f.authoritativePick?.probabilityPercent ?? 0);
  return f.probs.tipProbMostLikely ?? (f.highestPick?.probabilityPercent ?? 0);
}

export function sortFixturesForQuery(fixtures: Fixture[], sortBy: string, marketFilter: string): Fixture[] {
  if (!sortBy || sortBy === 'DEFAULT') {
    return sortFixturesByPopularityInPlace(fixtures.slice());
  }

  return fixtures.slice().sort((a, b) => {
    if (sortBy === 'PROB_DESC') return getTipProbForSort(b, marketFilter) - getTipProbForSort(a, marketFilter);
    if (sortBy === 'PROB_ASC') return getTipProbForSort(a, marketFilter) - getTipProbForSort(b, marketFilter);
    if (sortBy === 'HOME_DESC') return (b.probs?.home ?? -1) - (a.probs?.home ?? -1);
    if (sortBy === 'DRAW_DESC') return (b.probs?.draw ?? -1) - (a.probs?.draw ?? -1);
    if (sortBy === 'AWAY_DESC') return (b.probs?.away ?? -1) - (a.probs?.away ?? -1);
    return 0;
  });
}

export function makeEtag(jsonPayload: string): string {
  const hash = crypto.createHash('md5').update(jsonPayload).digest('hex');
  return `"${hash}"`;
}
