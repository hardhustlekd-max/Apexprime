import {
  Fixture,
  LeagueRuleProfile,
  MarketOption,
  ScrapedMarketOdds,
} from '../../core/types.js';
import {
  EvaluatedMarketDetail,
  HistoryMarketCategory,
  HISTORY_MARKET_CATEGORIES,
  MarketOutcomeState,
  evaluateFixtureForMarketFilter,
  evaluateMarketOutcome,
  getGenericMarketLabel,
  getHistoryMarketCategory,
  isDisallowedMarketKey,
  normalizeMarketKey,
  resolveMelbetMarketOdds,
} from '../../core/marketEvaluator.js';

export interface EvaluatedImportItem {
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
  marketOdds?: ScrapedMarketOdds;
  markets?: MarketOption[];
  actualOutcome: 'HOME_WIN' | 'DRAW' | 'AWAY_WIN' | null;
  isCorrect: boolean | null;
  evaluationState: 'WON' | 'LOST' | 'VOID' | 'PENDING';
}

export interface ImportedEvaluationData {
  fileName: string;
  summary: {
    totalImported: number;
    evaluatedCount: number;
    pendingCount: number;
    wonCount: number;
    lostCount: number;
    voidCount?: number;
    accuracy: number;
    homePicksCount: number;
    drawPicksCount: number;
    awayPicksCount: number;
  };
  evaluated: EvaluatedImportItem[];
}

export interface EvaluatedRowModel {
  rowKey: string;
  fixtureId: string;
  fixture?: Fixture;
  homeTeam: string;
  awayTeam: string;
  leagueKey: string;
  leagueCode?: string;
  leagueLabel: string;
  matchDate: string;
  kickOffTime: string;
  status: string;
  homeScore: number | null;
  awayScore: number | null;
  homeXG?: number | null;
  awayXG?: number | null;
  pickKey: string;
  predictedLabel: string;
  pickCategory: Exclude<HistoryMarketCategory, 'ALL'>;
  topProb: number;
  melbetOdds?: number;
  convictionTier?: string;
  outcomeState: 'WON' | 'LOST' | 'VOID' | 'PENDING';
  allEvaluatedMarkets: EvaluatedMarketDetail[];
  hasPendingScore: boolean;
}

export const CATEGORY_LABEL_MAP: Record<HistoryMarketCategory, string> = Object.fromEntries(
  HISTORY_MARKET_CATEGORIES.map((c) => [c.id, c.label])
) as Record<HistoryMarketCategory, string>;

export const COMPACT_CATEGORY_LABELS: Record<HistoryMarketCategory, string> = {
  ALL: 'All',
  COMBOS: 'Combos',
  '1X2': '1X2',
  OVER_UNDER: 'Over / Under',
  DOUBLE_CHANCE: 'DC / DNB',
  BTTS: 'BTTS',
  TEAM_GOALS: 'Team',
  SPECIALS: 'Specials',
};

export const PROB_RANGE_OPTIONS = [
  { value: 'ALL', label: 'All Probabilities' },
  { value: '75_PLUS', label: '≥ 75% High Confidence' },
  { value: '65_75', label: '65% – 75% Moderate-High' },
  { value: '55_65', label: '55% – 65% Balanced' },
  { value: 'UNDER_55', label: '< 55% Low / Toss-up' },
];

export function matchesProbabilityRange(prob: number, range: string): boolean {
  if (range === 'ALL') return true;
  const normalized = prob > 1.0 ? prob / 100 : prob;
  if (range === '75_PLUS') return normalized >= 0.75;
  if (range === '65_75') return normalized >= 0.65 && normalized < 0.75;
  if (range === '55_65') return normalized >= 0.55 && normalized < 0.65;
  if (range === 'UNDER_55') return normalized < 0.55;
  return true;
}

export function buildSyntheticFixtureFromImport(item: EvaluatedImportItem): Fixture {
  const hw = Number(item.homeWinProb ?? 0);
  const dr = Number(item.drawProb ?? 0);
  const aw = Number(item.awayWinProb ?? 0);
  const hasScore =
    item.homeScore !== null &&
    item.homeScore !== undefined &&
    item.awayScore !== null &&
    item.awayScore !== undefined;

  const hasAnyPredictionProb =
    hw > 0 ||
    dr > 0 ||
    aw > 0 ||
    (item.over15Prob !== null && item.over15Prob !== undefined) ||
    (item.over25Prob !== null && item.over25Prob !== undefined) ||
    (item.bttsProb !== null && item.bttsProb !== undefined);

  const cleanImportedMarkets = Array.isArray(item.markets)
    ? item.markets.filter((m) => !isDisallowedMarketKey(m.key))
    : undefined;

  return {
    id: item.fixtureId,
    providerId: item.fixtureId,
    league: item.league,
    leagueName: item.leagueName || item.league,
    matchDate: item.matchDate,
    kickOffTime: item.kickOffTime,
    homeTeam: item.homeTeam,
    awayTeam: item.awayTeam,
    status: hasScore ? 'FINISHED' : ((String(item.status || 'SCHEDULED').toUpperCase() as Fixture['status']) || 'SCHEDULED'),
    score: hasScore
      ? { home: Number(item.homeScore), away: Number(item.awayScore) }
      : undefined,
    marketOdds: item.marketOdds?.provider === 'MELBET' ? item.marketOdds : undefined,
    markets: cleanImportedMarkets,
    prediction: hasAnyPredictionProb
      ? {
          homeXG: Number(item.homeXG ?? 1.25),
          awayXG: Number(item.awayXG ?? 1.05),
          homeWinProb: hw,
          drawProb: dr,
          awayWinProb: aw,
          over15Prob: Number(item.over15Prob ?? 0),
          over25Prob: Number(item.over25Prob ?? 0),
          over35Prob: Number(item.over35Prob ?? 0),
          bttsProb: Number(item.bttsProb ?? 0),
          topCorrectScores: [],
          homeAttackStrength: 1,
          homeDefenseStrength: 1,
          awayAttackStrength: 1,
          awayDefenseStrength: 1,
          homeFormMultiplier: 1,
          awayFormMultiplier: 1,
          probabilityMatrix: [],
        }
      : undefined,
  };
}

export function evaluateImportItemForFilter(
  item: EvaluatedImportItem,
  idx: number,
  category: HistoryMarketCategory,
  specificMarketKey: string
): EvaluatedRowModel | null {
  const hasScore =
    item.homeScore !== null &&
    item.homeScore !== undefined &&
    item.awayScore !== null &&
    item.awayScore !== undefined;
  const hG = hasScore ? Number(item.homeScore) : 0;
  const aG = hasScore ? Number(item.awayScore) : 0;

  const syntheticFixture = buildSyntheticFixtureFromImport(item);
  const marketEval = evaluateFixtureForMarketFilter(
    syntheticFixture,
    category,
    specificMarketKey
  );

  // Use imported pick as baseline when category is ALL & AUTO and item carried an explicit pick
  const normalizedImportedTip = normalizeMarketKey(item.tipKey);
  const importedTipCategory = getHistoryMarketCategory(normalizedImportedTip);

  let pickKey = marketEval.pickKey;
  let predictedLabel = marketEval.predictedLabel;
  let pickCategory = marketEval.pickCategory;
  let topProb = marketEval.topProb;
  let melbetOdds = marketEval.melbetOdds;
  let outcomeState: 'WON' | 'LOST' | 'VOID' | 'PENDING' = 'PENDING';
  let allEvaluatedMarkets = marketEval.allEvaluatedMarkets;

  if (allEvaluatedMarkets.length === 0 && normalizedImportedTip) {
    const importedOutcome: MarketOutcomeState | 'PENDING' = hasScore
      ? evaluateMarketOutcome(normalizedImportedTip, hG, aG)
      : 'PENDING';
    const importedOdd = resolveMelbetMarketOdds(syntheticFixture, normalizedImportedTip);
    const fallbackMarket: EvaluatedMarketDetail = {
      key: normalizedImportedTip,
      name:
        item.tipName ||
        getGenericMarketLabel(normalizedImportedTip, item.homeTeam, item.awayTeam),
      category: importedTipCategory,
      probability: Number(item.tipProb ?? 0),
      ...(importedOdd !== undefined ? { marketOdds: importedOdd } : {}),
      outcome: importedOutcome,
      isCorrect: importedOutcome === 'WON',
    };
    allEvaluatedMarkets = [fallbackMarket];

    if (specificMarketKey !== 'AUTO') {
      if (normalizeMarketKey(specificMarketKey) !== normalizedImportedTip) {
        return null;
      }
    } else if (category !== 'ALL' && importedTipCategory !== category) {
      return null;
    }

    pickKey = normalizedImportedTip;
    predictedLabel = fallbackMarket.name;
    pickCategory = importedTipCategory;
    topProb = fallbackMarket.probability;
    melbetOdds = importedOdd;
    outcomeState = importedOutcome;
  } else if (category === 'ALL' && specificMarketKey === 'AUTO' && normalizedImportedTip) {
    // Respect explicit imported pick when viewing All Markets / Best Pick, while keeping allEvaluatedMarkets populated
    const matchedInMarkets = allEvaluatedMarkets.find((m) => m.key === normalizedImportedTip);
    const importedOutcome: MarketOutcomeState | 'PENDING' = hasScore
      ? evaluateMarketOutcome(normalizedImportedTip, hG, aG)
      : 'PENDING';
    pickKey = normalizedImportedTip;
    predictedLabel =
      item.tipName ||
      matchedInMarkets?.name ||
      getGenericMarketLabel(normalizedImportedTip, item.homeTeam, item.awayTeam);
    pickCategory = importedTipCategory;
    topProb = Number(item.tipProb || matchedInMarkets?.probability || marketEval.topProb || 0);
    melbetOdds = matchedInMarkets?.marketOdds ?? resolveMelbetMarketOdds(syntheticFixture, normalizedImportedTip);
    outcomeState = importedOutcome;
  } else {
    if (!marketEval.hasMatch) {
      return null;
    }
    outcomeState = hasScore ? marketEval.outcome : 'PENDING';
  }

  const rawLeagueLabel = String(item.leagueName || item.league || 'Unknown League').trim();
  const leagueKey = rawLeagueLabel.toLowerCase();

  return {
    rowKey: `${item.fixtureId}_${idx}`,
    fixtureId: item.fixtureId,
    homeTeam: item.homeTeam,
    awayTeam: item.awayTeam,
    leagueKey,
    leagueCode: item.league,
    leagueLabel: rawLeagueLabel,
    matchDate: item.matchDate,
    kickOffTime: item.kickOffTime || 'TBD',
    status: item.status,
    homeScore: hasScore ? hG : null,
    awayScore: hasScore ? aG : null,
    homeXG: item.homeXG,
    awayXG: item.awayXG,
    pickKey,
    predictedLabel,
    pickCategory,
    topProb,
    ...(melbetOdds !== undefined ? { melbetOdds } : {}),
    outcomeState,
    allEvaluatedMarkets,
    hasPendingScore: !hasScore,
  };
}

export function parseCalibrationTelemetry(calib: any): {
  rules: LeagueRuleProfile[];
  impact: {
    baselineTipHitRate: number;
    ruleTipHitRate: number;
    tipHitDeltaPct: number;
    baselineActionableCount: number;
    ruleActionableCount: number;
    baselineActionableHitRate: number;
    ruleActionableHitRate: number;
    baselineOneX2LogLoss: number;
    ruleOneX2LogLoss: number;
    baselineEce: number;
    ruleEce: number;
  } | null;
  telemetry: {
    settledCount: number;
    overallHitRate: number;
    gatedActionableHitRate: number;
    gatedActionableCount: number;
    wfEce?: number;
    wfTipHit?: number;
    clvSampleCount?: number;
    avgHomeClvPct?: number;
    beatClosingLineRate?: number;
    tipWithOddsCount?: number;
    tipFlatRoiPct?: number;
    bestValueCount?: number;
    bestValueFlatRoiPct?: number;
  } | null;
} {
  if (!calib) return { rules: [], impact: null, telemetry: null };
  const audit = calib.settledAudit;
  const wf = calib.latestWalkForward?.summary;
  const rules = Array.isArray(calib.leagueRules) ? calib.leagueRules : [];
  const impact = wf?.leagueRulesImpact || null;
  let telemetry = null;
  if (audit || wf) {
    const vClv = audit?.valueAndClv;
    telemetry = {
      settledCount: audit?.totalSettled ?? audit?.settledCount ?? 0,
      overallHitRate: audit?.tipPerformance?.overallHitRate ?? audit?.overallHitRate ?? 0,
      gatedActionableHitRate:
        audit?.tipPerformance?.gatedTipPerformance?.actionableHitRate ??
        audit?.gatedActionableHitRate ??
        0,
      gatedActionableCount:
        audit?.tipPerformance?.gatedTipPerformance?.actionableCount ??
        audit?.gatedActionableCount ??
        0,
      wfEce: wf?.oneX2?.ece,
      wfTipHit: wf?.tipPerformance?.overallHitRate ?? wf?.tipMarket?.hitRate,
      clvSampleCount: vClv?.clvSampleCount,
      avgHomeClvPct: vClv?.avgHomeClvPct,
      beatClosingLineRate: vClv?.beatClosingLineRate,
      tipWithOddsCount: vClv?.tipWithOddsCount,
      tipFlatRoiPct: vClv?.tipFlatRoiPct,
      bestValueCount: vClv?.bestValueCount,
      bestValueFlatRoiPct: vClv?.bestValueFlatRoiPct,
    };
  }
  return { rules, impact, telemetry };
}
