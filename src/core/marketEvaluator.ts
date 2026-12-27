import {
  DEFAULT_ENGINE_SETTINGS,
  Fixture,
  MarketKey,
  MarketOption,
  ScrapedMarketOdds,
} from './types.js';
import { ApexEngine } from './poisson.js';
import { isAboveMinRecommendationOdds, powerDevig2Way } from './oddsMath.js';

export type HistoryMarketCategory =
  | 'ALL'
  | 'COMBOS'
  | '1X2'
  | 'DOUBLE_CHANCE'
  | 'OVER_UNDER'
  | 'BTTS'
  | 'TEAM_GOALS'
  | 'SPECIALS';

export type MarketOutcomeState = 'WON' | 'LOST' | 'VOID';

export const HISTORY_MARKET_CATEGORIES: Array<{
  id: HistoryMarketCategory;
  label: string;
}> = [
  { id: 'ALL', label: 'All Markets' },
  { id: 'COMBOS', label: 'Combos' },
  { id: '1X2', label: '1X2' },
  { id: 'DOUBLE_CHANCE', label: 'Double Chance' },
  { id: 'OVER_UNDER', label: 'Over / Under' },
  { id: 'BTTS', label: 'BTTS' },
  { id: 'TEAM_GOALS', label: 'Team Goals' },
  { id: 'SPECIALS', label: 'Specials' },
];

export const TRIVIAL_EXTREME_LINES = new Set<string>([
  'UNDER_45',
  'HOME_UNDER_25',
  'AWAY_UNDER_25',
]);

export const MODEL_EXCLUDED_TIP_KEYS = new Set<string>([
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

export const FRAGILE_ALL_FALLBACK_KEYS = new Set<string>([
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

export function isZeroFiveGoalsKey(rawKey?: string | null): boolean {
  const k = String(rawKey || '').trim().toUpperCase();
  if (!k) return false;
  return (
    k === 'OVER_05' ||
    k === 'UNDER_05' ||
    k === 'HOME_OVER_05' ||
    k === 'HOME_UNDER_05' ||
    k === 'AWAY_OVER_05' ||
    k === 'AWAY_UNDER_05' ||
    /(?:^|_)05(?:_|$)/.test(k)
  );
}

export function isCoinFlipMarketKey(rawKey?: string | null): boolean {
  const k = String(rawKey || '').trim().toUpperCase();
  if (!k) return false;
  return (
    k === 'GOALS_ODD' ||
    k === 'GOALS_EVEN' ||
    k === 'ODD_EVEN' ||
    k === 'TOTAL_GOALS_ODD' ||
    k === 'TOTAL_GOALS_EVEN'
  );
}

export function isDisallowedMarketKey(rawKey?: string | null): boolean {
  return isZeroFiveGoalsKey(rawKey) || isCoinFlipMarketKey(rawKey);
}

export const SPECIFIC_MARKET_OPTIONS_BY_CATEGORY: Record<
  Exclude<HistoryMarketCategory, 'ALL'>,
  Array<{ key: string; label: string }>
> = {
  COMBOS: [
    { key: 'COMBO_1X_OVER_15', label: '1X & Over 1.5 Goals' },
    { key: 'COMBO_X2_OVER_15', label: 'X2 & Over 1.5 Goals' },
    { key: 'COMBO_12_OVER_15', label: '12 & Over 1.5 Goals' },
    { key: 'COMBO_1X_OVER_25', label: '1X & Over 2.5 Goals' },
    { key: 'COMBO_X2_OVER_25', label: 'X2 & Over 2.5 Goals' },
    { key: 'COMBO_12_OVER_25', label: '12 & Over 2.5 Goals' },
    { key: 'COMBO_1X_UNDER_25', label: '1X & Under 2.5 Goals' },
    { key: 'COMBO_X2_UNDER_25', label: 'X2 & Under 2.5 Goals' },
    { key: 'COMBO_1X_UNDER_35', label: '1X & Under 3.5 Goals' },
    { key: 'COMBO_X2_UNDER_35', label: 'X2 & Under 3.5 Goals' },
    { key: 'COMBO_12_UNDER_35', label: '12 & Under 3.5 Goals' },
    { key: 'COMBO_1_OVER_15', label: 'Home Win & Over 1.5' },
    { key: 'COMBO_2_OVER_15', label: 'Away Win & Over 1.5' },
    { key: 'COMBO_1_OVER_25', label: 'Home Win & Over 2.5' },
    { key: 'COMBO_2_OVER_25', label: 'Away Win & Over 2.5' },
    { key: 'COMBO_1_OVER_35', label: 'Home Win & Over 3.5' },
    { key: 'COMBO_2_OVER_35', label: 'Away Win & Over 3.5' },
    { key: 'COMBO_1_UNDER_25', label: 'Home Win & Under 2.5' },
    { key: 'COMBO_2_UNDER_25', label: 'Away Win & Under 2.5' },
    { key: 'COMBO_1_UNDER_35', label: 'Home Win & Under 3.5' },
    { key: 'COMBO_2_UNDER_35', label: 'Away Win & Under 3.5' },
    { key: 'COMBO_X_UNDER_25', label: 'Draw & Under 2.5' },
    { key: 'COMBO_X_OVER_15', label: 'Draw & Over 1.5' },
    { key: 'COMBO_1_BTTS', label: 'Home Win & BTTS Yes' },
    { key: 'COMBO_2_BTTS', label: 'Away Win & BTTS Yes' },
    { key: 'COMBO_X_BTTS', label: 'Draw & BTTS Yes' },
    { key: 'COMBO_1X_BTTS', label: '1X & BTTS Yes' },
    { key: 'COMBO_X2_BTTS', label: 'X2 & BTTS Yes' },
    { key: 'COMBO_12_BTTS', label: '12 & BTTS Yes' },
    { key: 'COMBO_BTTS_OVER_25', label: 'BTTS Yes & Over 2.5' },
    { key: 'COMBO_BTTS_OVER_35', label: 'BTTS Yes & Over 3.5' },
    { key: 'COMBO_BTTS_UNDER_35', label: 'BTTS Yes & Under 3.5' },
    { key: 'COMBO_BTTS_NO_UNDER_25', label: 'BTTS No & Under 2.5' },
    { key: 'HOME_WIN_TO_NIL', label: 'Home Win to Nil' },
    { key: 'AWAY_WIN_TO_NIL', label: 'Away Win to Nil' },
  ],
  '1X2': [
    { key: 'HOME_WIN', label: 'Home Win (1)' },
    { key: 'DRAW', label: 'Draw (X)' },
    { key: 'AWAY_WIN', label: 'Away Win (2)' },
  ],
  DOUBLE_CHANCE: [
    { key: 'DOUBLE_CHANCE_1X', label: 'Home or Draw (1X)' },
    { key: 'DOUBLE_CHANCE_X2', label: 'Draw or Away (X2)' },
    { key: 'DNB_HOME', label: 'Draw No Bet - Home' },
    { key: 'DNB_AWAY', label: 'Draw No Bet - Away' },
  ],
  OVER_UNDER: [
    { key: 'OVER_15', label: 'Over 1.5 Goals' },
    { key: 'UNDER_15', label: 'Under 1.5 Goals' },
    { key: 'OVER_25', label: 'Over 2.5 Goals' },
    { key: 'UNDER_25', label: 'Under 2.5 Goals' },
    { key: 'OVER_35', label: 'Over 3.5 Goals' },
    { key: 'UNDER_35', label: 'Under 3.5 Goals' },
    { key: 'OVER_45', label: 'Over 4.5 Goals' },
    { key: 'UNDER_45', label: 'Under 4.5 Goals' },
  ],
  BTTS: [
    { key: 'BTTS_YES', label: 'Both Teams to Score (Yes)' },
    { key: 'BTTS_NO', label: 'Both Teams to Score (No)' },
  ],
  TEAM_GOALS: [
    { key: 'HOME_OVER_15', label: 'Home Over 1.5 Goals' },
    { key: 'HOME_UNDER_15', label: 'Home Under 1.5 Goals' },
    { key: 'HOME_OVER_25', label: 'Home Over 2.5 Goals' },
    { key: 'HOME_UNDER_25', label: 'Home Under 2.5 Goals' },
    { key: 'AWAY_OVER_15', label: 'Away Over 1.5 Goals' },
    { key: 'AWAY_UNDER_15', label: 'Away Under 1.5 Goals' },
    { key: 'AWAY_OVER_25', label: 'Away Over 2.5 Goals' },
    { key: 'AWAY_UNDER_25', label: 'Away Under 2.5 Goals' },
    { key: 'HOME_CLEAN_SHEET', label: 'Home Clean Sheet' },
    { key: 'AWAY_CLEAN_SHEET', label: 'Away Clean Sheet' },
  ],
  SPECIALS: [
    { key: 'HANDICAP_HOME_MINUS_1', label: 'Home (-1.5) Handicap' },
    { key: 'HANDICAP_AWAY_MINUS_1', label: 'Away (-1.5) Handicap' },
    { key: 'MULTIGOALS_1_3', label: 'Multi-Goals: 1 - 3' },
    { key: 'MULTIGOALS_2_4', label: 'Multi-Goals: 2 - 4' },
    { key: 'MULTIGOALS_2_5', label: 'Multi-Goals: 2 - 5' },
  ],
};

export function normalizeMarketKey(rawKey?: string | null): string {
  const k = String(rawKey || '').trim().toUpperCase();
  if (k === 'HOME' || k === '1') return 'HOME_WIN';
  if (k === 'AWAY' || k === '2') return 'AWAY_WIN';
  if (k === 'X') return 'DRAW';
  if (k === '1X') return 'DOUBLE_CHANCE_1X';
  if (k === 'X2') return 'DOUBLE_CHANCE_X2';
  if (k === '12') return 'DOUBLE_CHANCE_12';
  if (k === 'BTTS') return 'BTTS_YES';
  return k;
}

export function extractMelbetOddFromScraped(
  marketKey: string,
  odds?: ScrapedMarketOdds | null
): number | undefined {
  if (!odds || odds.provider !== 'MELBET') return undefined;

  const rawKey = String(marketKey || '').trim().toUpperCase();
  const normKey = normalizeMarketKey(rawKey);
  const byKey = odds.marketOddsByKey as Record<string, number | undefined> | undefined;
  const mapped = byKey?.[normKey] ?? byKey?.[rawKey];
  if (typeof mapped === 'number' && Number.isFinite(mapped) && mapped > 1.01 && mapped <= 100) {
    return Number(mapped.toFixed(2));
  }

  let val: number | undefined;
  switch (normKey) {
    case 'HOME_WIN':
      val = odds.homeOdds;
      break;
    case 'DRAW':
      val = odds.drawOdds;
      break;
    case 'AWAY_WIN':
      val = odds.awayOdds;
      break;
    case 'DOUBLE_CHANCE_1X':
      val = odds.dc1XOdds;
      break;
    case 'DOUBLE_CHANCE_12':
      val = odds.dc12Odds;
      break;
    case 'DOUBLE_CHANCE_X2':
      val = odds.dcX2Odds;
      break;
    case 'DNB_HOME':
      val = odds.dnbHomeOdds;
      break;
    case 'DNB_AWAY':
      val = odds.dnbAwayOdds;
      break;
    case 'OVER_15':
      val = odds.over15Odds;
      break;
    case 'UNDER_15':
      val = odds.under15Odds;
      break;
    case 'OVER_25':
      val = odds.over25Odds;
      break;
    case 'UNDER_25':
      val = odds.under25Odds;
      break;
    case 'OVER_35':
      val = odds.over35Odds;
      break;
    case 'UNDER_35':
      val = odds.under35Odds;
      break;
    case 'OVER_45':
      val = odds.over45Odds;
      break;
    case 'UNDER_45':
      val = odds.under45Odds;
      break;
    case 'BTTS_YES':
      val = odds.bttsYesOdds;
      break;
    case 'BTTS_NO':
      val = odds.bttsNoOdds;
      break;
    default: {
      const csMatch = /^CORRECT_SCORE_(\d+)_(\d+)$/.exec(normKey);
      if (csMatch) {
        const dash = `${csMatch[1]}-${csMatch[2]}`;
        const colon = `${csMatch[1]}:${csMatch[2]}`;
        val =
          odds.correctScores?.[dash] ??
          odds.correctScores?.[colon] ??
          odds.topCorrectScores?.find((c) => c.score === colon || c.score === dash)?.odds;
      }
      break;
    }
  }

  if (typeof val === 'number' && Number.isFinite(val) && val > 1.01 && val <= 100) {
    return Number(val.toFixed(2));
  }
  return undefined;
}

export function resolveMelbetMarketOdds(
  fixture: Pick<Fixture, 'marketOdds' | 'prediction' | 'markets'> | undefined | null,
  marketKey: string
): number | undefined {
  if (!fixture || !marketKey) return undefined;
  const normKey = normalizeMarketKey(marketKey);

  const oddsSources = [fixture.marketOdds, fixture.prediction?.marketOdds];
  for (const src of oddsSources) {
    const found = extractMelbetOddFromScraped(normKey, src);
    if (found !== undefined) return found;
  }

  const hasNonMelbetProvider = Boolean(
    (fixture.marketOdds && fixture.marketOdds.provider !== 'MELBET') ||
      (fixture.prediction?.marketOdds && fixture.prediction.marketOdds.provider !== 'MELBET')
  );
  if (!hasNonMelbetProvider && Array.isArray(fixture.markets)) {
    const matched = fixture.markets.find((m) => normalizeMarketKey(m.key) === normKey);
    if (
      matched &&
      typeof matched.marketOdds === 'number' &&
      Number.isFinite(matched.marketOdds) &&
      matched.marketOdds > 1.01 &&
      matched.marketOdds <= 100
    ) {
      return Number(matched.marketOdds.toFixed(2));
    }
  }

  return undefined;
}

export function getHistoryMarketCategory(key: string): Exclude<HistoryMarketCategory, 'ALL'> {
  const k = normalizeMarketKey(key);
  if (k === 'HOME_WIN' || k === 'DRAW' || k === 'AWAY_WIN') return '1X2';
  if (k.startsWith('DOUBLE_CHANCE_') || k.startsWith('DNB_')) return 'DOUBLE_CHANCE';
  if (k.startsWith('OVER_') || k.startsWith('UNDER_')) return 'OVER_UNDER';
  if (k.startsWith('BTTS_')) return 'BTTS';
  if (k.startsWith('COMBO_') || k === 'HOME_WIN_TO_NIL' || k === 'AWAY_WIN_TO_NIL') return 'COMBOS';
  if (k.startsWith('HOME_') || k.startsWith('AWAY_')) return 'TEAM_GOALS';
  return 'SPECIALS';
}

export type UpcomingMarketCategoryKey =
  | 'MOST_LIKELY'
  | 'POPULAR'
  | Exclude<HistoryMarketCategory, 'ALL'>;

export const UPCOMING_MARKET_CATEGORIES: Array<{
  key: UpcomingMarketCategoryKey;
  label: string;
}> = [
  { key: 'MOST_LIKELY', label: 'Most Likely (All Markets)' },
  { key: 'POPULAR', label: 'Popular (Top 3 Markets)' },
  { key: 'COMBOS', label: 'Combo Bet Markets' },
  { key: '1X2', label: '1X2 Match Winner' },
  { key: 'DOUBLE_CHANCE', label: 'Double Chance & DNB' },
  { key: 'OVER_UNDER', label: 'Over / Under Goals' },
  { key: 'BTTS', label: 'Both Teams to Score' },
  { key: 'TEAM_GOALS', label: 'Team Goals & Clean Sheets' },
  { key: 'SPECIALS', label: 'Specials (Handicaps & Multi-Goals)' },
];

const UPCOMING_CATEGORY_KEYS = new Set<string>(UPCOMING_MARKET_CATEGORIES.map((c) => c.key));

export function parseUpcomingMarketFilter(rawFilter?: string | null): {
  category: HistoryMarketCategory | 'POPULAR';
  specificMarket: string;
} {
  const normalized = String(rawFilter || 'MOST_LIKELY').trim().toUpperCase();
  if (!normalized || normalized === 'MOST_LIKELY' || normalized === 'ALL') {
    return { category: 'ALL', specificMarket: 'AUTO' };
  }
  if (normalized === 'POPULAR') {
    return { category: 'POPULAR', specificMarket: 'AUTO' };
  }
  if (UPCOMING_CATEGORY_KEYS.has(normalized)) {
    return {
      category: normalized as Exclude<HistoryMarketCategory, 'ALL'>,
      specificMarket: 'AUTO',
    };
  }
  const canonicalKey = normalizeMarketKey(normalized);
  return {
    category: getHistoryMarketCategory(canonicalKey),
    specificMarket: canonicalKey,
  };
}

export function getUpcomingMarketFilterDisplayLabel(rawFilter?: string | null): string {
  const normalized = String(rawFilter || 'MOST_LIKELY').trim().toUpperCase();
  const catMatch = UPCOMING_MARKET_CATEGORIES.find((c) => c.key === normalized);
  if (catMatch) return catMatch.label;
  const canonicalKey = normalizeMarketKey(normalized);
  for (const cat of Object.keys(SPECIFIC_MARKET_OPTIONS_BY_CATEGORY) as Array<
    Exclude<HistoryMarketCategory, 'ALL'>
  >) {
    const found = SPECIFIC_MARKET_OPTIONS_BY_CATEGORY[cat].find((m) => m.key === canonicalKey);
    if (found) return found.label;
  }
  return normalized || 'Most Likely (All Markets)';
}

export function evaluateMarketOutcome(
  rawMarketKey: string,
  hG: number,
  aG: number
): MarketOutcomeState {
  const k = normalizeMarketKey(rawMarketKey);
  if (isCoinFlipMarketKey(k)) {
    return 'VOID';
  }
  const totalGoals = hG + aG;
  const bothScored = hG > 0 && aG > 0;

  const csMatch = /^CORRECT_SCORE_(\d+)_(\d+)$/.exec(k);
  if (csMatch) {
    return hG === Number(csMatch[1]) && aG === Number(csMatch[2]) ? 'WON' : 'LOST';
  }

  switch (k) {
    case 'HOME_WIN':
      return hG > aG ? 'WON' : 'LOST';
    case 'AWAY_WIN':
      return aG > hG ? 'WON' : 'LOST';
    case 'DRAW':
      return hG === aG ? 'WON' : 'LOST';

    case 'DOUBLE_CHANCE_1X':
      return hG >= aG ? 'WON' : 'LOST';
    case 'DOUBLE_CHANCE_X2':
      return aG >= hG ? 'WON' : 'LOST';
    case 'DOUBLE_CHANCE_12':
      return hG !== aG ? 'WON' : 'LOST';

    case 'DNB_HOME':
      return hG === aG ? 'VOID' : hG > aG ? 'WON' : 'LOST';
    case 'DNB_AWAY':
      return hG === aG ? 'VOID' : aG > hG ? 'WON' : 'LOST';

    case 'OVER_05':
      return totalGoals >= 1 ? 'WON' : 'LOST';
    case 'UNDER_05':
      return totalGoals === 0 ? 'WON' : 'LOST';
    case 'OVER_15':
      return totalGoals >= 2 ? 'WON' : 'LOST';
    case 'UNDER_15':
      return totalGoals <= 1 ? 'WON' : 'LOST';
    case 'OVER_25':
      return totalGoals >= 3 ? 'WON' : 'LOST';
    case 'UNDER_25':
      return totalGoals <= 2 ? 'WON' : 'LOST';
    case 'OVER_35':
      return totalGoals >= 4 ? 'WON' : 'LOST';
    case 'UNDER_35':
      return totalGoals <= 3 ? 'WON' : 'LOST';
    case 'OVER_45':
      return totalGoals >= 5 ? 'WON' : 'LOST';
    case 'UNDER_45':
      return totalGoals <= 4 ? 'WON' : 'LOST';

    case 'BTTS_YES':
      return bothScored ? 'WON' : 'LOST';
    case 'BTTS_NO':
      return !bothScored ? 'WON' : 'LOST';

    case 'COMBO_1_OVER_15':
      return hG > aG && totalGoals >= 2 ? 'WON' : 'LOST';
    case 'COMBO_2_OVER_15':
      return aG > hG && totalGoals >= 2 ? 'WON' : 'LOST';
    case 'COMBO_1_OVER_25':
      return hG > aG && totalGoals >= 3 ? 'WON' : 'LOST';
    case 'COMBO_2_OVER_25':
      return aG > hG && totalGoals >= 3 ? 'WON' : 'LOST';
    case 'COMBO_1_OVER_35':
      return hG > aG && totalGoals >= 4 ? 'WON' : 'LOST';
    case 'COMBO_2_OVER_35':
      return aG > hG && totalGoals >= 4 ? 'WON' : 'LOST';
    case 'COMBO_1_UNDER_25':
      return hG > aG && totalGoals <= 2 ? 'WON' : 'LOST';
    case 'COMBO_2_UNDER_25':
      return aG > hG && totalGoals <= 2 ? 'WON' : 'LOST';
    case 'COMBO_1_UNDER_35':
      return hG > aG && totalGoals <= 3 ? 'WON' : 'LOST';
    case 'COMBO_2_UNDER_35':
      return aG > hG && totalGoals <= 3 ? 'WON' : 'LOST';
    case 'COMBO_X_UNDER_25':
      return hG === aG && totalGoals <= 2 ? 'WON' : 'LOST';
    case 'COMBO_X_OVER_15':
      return hG === aG && totalGoals >= 2 ? 'WON' : 'LOST';
    case 'COMBO_X_BTTS':
      return hG === aG && bothScored ? 'WON' : 'LOST';
    case 'COMBO_1_BTTS':
      return hG > aG && bothScored ? 'WON' : 'LOST';
    case 'COMBO_2_BTTS':
      return aG > hG && bothScored ? 'WON' : 'LOST';
    case 'COMBO_1X_OVER_15':
      return hG >= aG && totalGoals >= 2 ? 'WON' : 'LOST';
    case 'COMBO_X2_OVER_15':
      return aG >= hG && totalGoals >= 2 ? 'WON' : 'LOST';
    case 'COMBO_12_OVER_15':
      return hG !== aG && totalGoals >= 2 ? 'WON' : 'LOST';
    case 'COMBO_1X_OVER_25':
      return hG >= aG && totalGoals >= 3 ? 'WON' : 'LOST';
    case 'COMBO_X2_OVER_25':
      return aG >= hG && totalGoals >= 3 ? 'WON' : 'LOST';
    case 'COMBO_12_OVER_25':
      return hG !== aG && totalGoals >= 3 ? 'WON' : 'LOST';
    case 'COMBO_1X_UNDER_25':
      return hG >= aG && totalGoals <= 2 ? 'WON' : 'LOST';
    case 'COMBO_X2_UNDER_25':
      return aG >= hG && totalGoals <= 2 ? 'WON' : 'LOST';
    case 'COMBO_1X_UNDER_35':
      return hG >= aG && totalGoals <= 3 ? 'WON' : 'LOST';
    case 'COMBO_X2_UNDER_35':
      return aG >= hG && totalGoals <= 3 ? 'WON' : 'LOST';
    case 'COMBO_12_UNDER_35':
      return hG !== aG && totalGoals <= 3 ? 'WON' : 'LOST';
    case 'COMBO_1X_BTTS':
      return hG >= aG && bothScored ? 'WON' : 'LOST';
    case 'COMBO_X2_BTTS':
      return aG >= hG && bothScored ? 'WON' : 'LOST';
    case 'COMBO_12_BTTS':
      return hG !== aG && bothScored ? 'WON' : 'LOST';
    case 'COMBO_BTTS_OVER_25':
      return bothScored && totalGoals >= 3 ? 'WON' : 'LOST';
    case 'COMBO_BTTS_OVER_35':
      return bothScored && totalGoals >= 4 ? 'WON' : 'LOST';
    case 'COMBO_BTTS_UNDER_35':
      return bothScored && totalGoals <= 3 ? 'WON' : 'LOST';
    case 'COMBO_BTTS_NO_UNDER_25':
      return !bothScored && totalGoals <= 2 ? 'WON' : 'LOST';

    case 'HOME_OVER_05':
      return hG >= 1 ? 'WON' : 'LOST';
    case 'HOME_UNDER_05':
      return hG === 0 ? 'WON' : 'LOST';
    case 'HOME_OVER_15':
      return hG >= 2 ? 'WON' : 'LOST';
    case 'HOME_UNDER_15':
      return hG <= 1 ? 'WON' : 'LOST';
    case 'HOME_OVER_25':
      return hG >= 3 ? 'WON' : 'LOST';
    case 'HOME_UNDER_25':
      return hG <= 2 ? 'WON' : 'LOST';

    case 'AWAY_OVER_05':
      return aG >= 1 ? 'WON' : 'LOST';
    case 'AWAY_UNDER_05':
      return aG === 0 ? 'WON' : 'LOST';
    case 'AWAY_OVER_15':
      return aG >= 2 ? 'WON' : 'LOST';
    case 'AWAY_UNDER_15':
      return aG <= 1 ? 'WON' : 'LOST';
    case 'AWAY_OVER_25':
      return aG >= 3 ? 'WON' : 'LOST';
    case 'AWAY_UNDER_25':
      return aG <= 2 ? 'WON' : 'LOST';

    case 'HOME_CLEAN_SHEET':
      return aG === 0 ? 'WON' : 'LOST';
    case 'AWAY_CLEAN_SHEET':
      return hG === 0 ? 'WON' : 'LOST';

    case 'HOME_WIN_TO_NIL':
      return hG > aG && aG === 0 ? 'WON' : 'LOST';
    case 'AWAY_WIN_TO_NIL':
      return aG > hG && hG === 0 ? 'WON' : 'LOST';
    case 'HANDICAP_HOME_MINUS_1':
      return hG - aG >= 2 ? 'WON' : 'LOST';
    case 'HANDICAP_AWAY_MINUS_1':
      return aG - hG >= 2 ? 'WON' : 'LOST';

    case 'MULTIGOALS_1_3':
      return totalGoals >= 1 && totalGoals <= 3 ? 'WON' : 'LOST';
    case 'MULTIGOALS_2_4':
      return totalGoals >= 2 && totalGoals <= 4 ? 'WON' : 'LOST';
    case 'MULTIGOALS_2_5':
      return totalGoals >= 2 && totalGoals <= 5 ? 'WON' : 'LOST';

    default:
      return 'LOST';
  }
}

export function getGenericMarketLabel(key: string, homeTeam = 'Home', awayTeam = 'Away'): string {
  const k = normalizeMarketKey(key);
  for (const cat of Object.keys(SPECIFIC_MARKET_OPTIONS_BY_CATEGORY) as Array<
    Exclude<HistoryMarketCategory, 'ALL'>
  >) {
    const found = SPECIFIC_MARKET_OPTIONS_BY_CATEGORY[cat].find((m) => m.key === k);
    if (found) {
      return found.label
        .replace(/^Home\b/, homeTeam)
        .replace(/^Away\b/, awayTeam);
    }
  }
  return k;
}

export function getFixtureMarketsForEvaluation(f: Fixture): MarketOption[] {
  const hasStoredTotals = Boolean(f.markets?.some((m) => m.key === 'OVER_25'));
  const hasStoredCombos = Boolean(f.markets?.some((m) => String(m.key || '').startsWith('COMBO_')));
  if (f.markets && f.markets.length > 0 && hasStoredTotals && hasStoredCombos) {
    return f.markets.filter((m) => !isDisallowedMarketKey(m.key) && normalizeMarketKey(m.key) !== 'DOUBLE_CHANCE_12');
  }
  if (f.prediction) {
    try {
      const oddsRef = f.marketOdds || f.prediction.marketOdds;
      const calc = ApexEngine.calculateMarkets(
        f.prediction,
        DEFAULT_ENGINE_SETTINGS,
        f.homeTeam,
        f.awayTeam,
        oddsRef,
        {
          effectiveMinDepth:
            f.mostLikelyOutcome?.effectiveMinDepth ?? f.prediction.mostLikelyOutcome?.effectiveMinDepth,
          leagueRule: f.prediction.leagueRuleContext,
        }
      );
      return (calc.markets || []).filter(
        (m) => !isDisallowedMarketKey(m.key) && normalizeMarketKey(m.key) !== 'DOUBLE_CHANCE_12'
      );
    } catch {
      const p = f.prediction;
      const hw = Number(p.homeWinProb ?? 0);
      const dr = Number(p.drawProb ?? 0);
      const aw = Number(p.awayWinProb ?? 0);
      const fallback: MarketOption[] = [
        { key: 'HOME_WIN', name: `${f.homeTeam} to Win`, probability: hw, isBanker: hw >= 0.72 },
        { key: 'DRAW', name: 'Draw', probability: dr, isBanker: dr >= 0.72 },
        { key: 'AWAY_WIN', name: `${f.awayTeam} to Win`, probability: aw, isBanker: aw >= 0.72 },
        { key: 'DOUBLE_CHANCE_1X', name: `${f.homeTeam} or Draw (1X)`, probability: Math.min(0.99, hw + dr), isBanker: hw + dr >= 0.72 },
        { key: 'DOUBLE_CHANCE_X2', name: `Draw or ${f.awayTeam} (X2)`, probability: Math.min(0.99, aw + dr), isBanker: aw + dr >= 0.72 },
      ];
      if (p.over25Prob !== undefined && p.over25Prob !== null && Number.isFinite(Number(p.over25Prob))) {
        const o25 = Number(p.over25Prob);
        fallback.push(
          { key: 'OVER_25', name: 'Over 2.5 Goals', probability: o25, isBanker: o25 >= 0.72 },
          { key: 'UNDER_25', name: 'Under 2.5 Goals', probability: Math.max(0, 1 - o25), isBanker: 1 - o25 >= 0.72 }
        );
      }
      if (p.bttsProb !== undefined && p.bttsProb !== null && Number.isFinite(Number(p.bttsProb))) {
        const btts = Number(p.bttsProb);
        fallback.push(
          { key: 'BTTS_YES', name: 'Both Teams to Score (Yes)', probability: btts, isBanker: btts >= 0.72 },
          { key: 'BTTS_NO', name: 'Both Teams to Score (No)', probability: Math.max(0, 1 - btts), isBanker: 1 - btts >= 0.72 }
        );
      }
      return fallback;
    }
  }
  if (f.markets && f.markets.length > 0) {
    return f.markets.filter((m) => !isDisallowedMarketKey(m.key) && normalizeMarketKey(m.key) !== 'DOUBLE_CHANCE_12');
  }
  return [];
}

export interface EvaluatedMarketDetail {
  key: MarketKey | string;
  name: string;
  category: Exclude<HistoryMarketCategory, 'ALL'>;
  probability: number;
  marketOdds?: number;
  outcome: MarketOutcomeState | 'PENDING';
  isCorrect: boolean;
}

export interface FixtureEvaluationResult {
  hasMatch: boolean;
  hasScore: boolean;
  hG: number;
  aG: number;
  pickKey: string;
  predictedLabel: string;
  pickCategory: Exclude<HistoryMarketCategory, 'ALL'>;
  topProb: number;
  melbetOdds?: number;
  convictionTier?: string;
  outcome: MarketOutcomeState | 'PENDING';
  isCorrect: boolean;
  allEvaluatedMarkets: EvaluatedMarketDetail[];
}

export function evaluateFixtureForMarketFilter(
  f: Fixture,
  category: HistoryMarketCategory = 'ALL',
  specificMarketKey = 'AUTO',
  options?: { excludeSkip?: boolean }
): FixtureEvaluationResult {
  const hasScore =
    f.score?.home !== undefined &&
    f.score?.home !== null &&
    f.score?.away !== undefined &&
    f.score?.away !== null &&
    Number.isFinite(Number(f.score.home)) &&
    Number.isFinite(Number(f.score.away));
  const hG = hasScore ? Number(f.score!.home) : 0;
  const aG = hasScore ? Number(f.score!.away) : 0;
  const markets = getFixtureMarketsForEvaluation(f);

  const allEvaluatedMarkets: EvaluatedMarketDetail[] = markets.map((m) => {
    const normKey = normalizeMarketKey(m.key);
    const outcome: MarketOutcomeState | 'PENDING' = hasScore
      ? evaluateMarketOutcome(normKey, hG, aG)
      : 'PENDING';
    const marketOdds =
      (typeof m.marketOdds === 'number' && Number.isFinite(m.marketOdds) && m.marketOdds > 1.01
        ? Number(m.marketOdds.toFixed(2))
        : undefined) ?? resolveMelbetMarketOdds(f, normKey);
    return {
      key: normKey,
      name: m.name,
      category: getHistoryMarketCategory(normKey),
      probability: Number(m.probability ?? 0),
      ...(marketOdds !== undefined ? { marketOdds } : {}),
      outcome,
      isCorrect: outcome === 'WON',
    };
  });

  const isSettledRecord = hasScore && String(f.status || '').toUpperCase() === 'FINISHED';
  const authoritativeTip = f.mostLikelyOutcome || f.prediction?.mostLikelyOutcome;
  const convictionTier = authoritativeTip?.convictionTier;
  const authKey = authoritativeTip?.marketKey ? normalizeMarketKey(authoritativeTip.marketKey) : '';
  const authProb = Number(authoritativeTip?.probability ?? 0);
  const authOdd = authKey ? resolveMelbetMarketOdds(f, authKey) : undefined;
  const passesAuthOdds = isSettledRecord || isAboveMinRecommendationOdds(authProb, authOdd);
  const isSkipPrimary = convictionTier === 'SKIP';

  if (
    options?.excludeSkip &&
    isSkipPrimary &&
    category === 'ALL' &&
    (!specificMarketKey || specificMarketKey === 'AUTO')
  ) {
    return {
      hasMatch: false,
      hasScore,
      hG,
      aG,
      pickKey: authKey || 'SKIP',
      predictedLabel: authoritativeTip?.selection || 'Skipped (Low Conviction)',
      pickCategory: authKey ? getHistoryMarketCategory(authKey) : '1X2',
      topProb: authProb,
      ...(authOdd !== undefined ? { melbetOdds: authOdd } : {}),
      convictionTier,
      outcome: 'VOID',
      isCorrect: false,
      allEvaluatedMarkets,
    };
  }

  const canHonorAuthoritativeTip = Boolean(
    authKey &&
      !MODEL_EXCLUDED_TIP_KEYS.has(authKey) &&
      !isDisallowedMarketKey(authKey) &&
      passesAuthOdds
  );

  if (allEvaluatedMarkets.length === 0) {
    if (category === 'ALL' && (!specificMarketKey || specificMarketKey === 'AUTO') && canHonorAuthoritativeTip && authoritativeTip) {
      const outcome: MarketOutcomeState | 'PENDING' = hasScore
        ? evaluateMarketOutcome(authKey, hG, aG)
        : 'PENDING';
      const detail: EvaluatedMarketDetail = {
        key: authKey,
        name: authoritativeTip.selection || getGenericMarketLabel(authKey, f.homeTeam, f.awayTeam),
        category: getHistoryMarketCategory(authKey),
        probability: authProb,
        ...(authOdd !== undefined ? { marketOdds: authOdd } : {}),
        outcome,
        isCorrect: outcome === 'WON',
      };
      return {
        hasMatch: true,
        hasScore,
        hG,
        aG,
        pickKey: authKey,
        predictedLabel: detail.name,
        pickCategory: detail.category,
        topProb: detail.probability,
        ...(authOdd !== undefined ? { melbetOdds: authOdd } : {}),
        ...(convictionTier ? { convictionTier } : {}),
        outcome,
        isCorrect: outcome === 'WON',
        allEvaluatedMarkets: [detail],
      };
    }

    return {
      hasMatch: false,
      hasScore,
      hG,
      aG,
      pickKey: 'N/A',
      predictedLabel: 'N/A',
      pickCategory: '1X2',
      topProb: 0,
      ...(convictionTier ? { convictionTier } : {}),
      outcome: hasScore ? 'LOST' : 'PENDING',
      isCorrect: false,
      allEvaluatedMarkets: [],
    };
  }

  let selected: EvaluatedMarketDetail | undefined;

  if (specificMarketKey && specificMarketKey !== 'AUTO') {
    const targetKey = normalizeMarketKey(specificMarketKey);
    selected = allEvaluatedMarkets.find((m) => m.key === targetKey);
  } else if (category === 'ALL') {
    if (canHonorAuthoritativeTip && authoritativeTip) {
      selected = allEvaluatedMarkets.find((m) => m.key === authKey);
      if (selected && !isSettledRecord && !isAboveMinRecommendationOdds(selected.probability, selected.marketOdds)) {
        selected = undefined;
      }
      if (!selected && (isSettledRecord || isAboveMinRecommendationOdds(authProb, authOdd))) {
        const outcome: MarketOutcomeState | 'PENDING' = hasScore
          ? evaluateMarketOutcome(authKey, hG, aG)
          : 'PENDING';
        selected = {
          key: authKey,
          name: authoritativeTip.selection || getGenericMarketLabel(authKey, f.homeTeam, f.awayTeam),
          category: getHistoryMarketCategory(authKey),
          probability: authProb,
          ...(authOdd !== undefined ? { marketOdds: authOdd } : {}),
          outcome,
          isCorrect: outcome === 'WON',
        };
      }
    }

    if (!selected) {
      let pool = allEvaluatedMarkets.filter(
        (m) =>
          !MODEL_EXCLUDED_TIP_KEYS.has(String(m.key)) &&
          !FRAGILE_ALL_FALLBACK_KEYS.has(String(m.key)) &&
          !isDisallowedMarketKey(String(m.key)) &&
          isAboveMinRecommendationOdds(m.probability, m.marketOdds)
      );
      if (pool.length === 0) {
        pool = allEvaluatedMarkets.filter(
          (m) =>
            !TRIVIAL_EXTREME_LINES.has(String(m.key)) &&
            !FRAGILE_ALL_FALLBACK_KEYS.has(String(m.key)) &&
            !isDisallowedMarketKey(String(m.key)) &&
            isAboveMinRecommendationOdds(m.probability, m.marketOdds)
        );
      }
      if (pool.length === 0) {
        pool = allEvaluatedMarkets.filter(
          (m) =>
            !isDisallowedMarketKey(String(m.key)) &&
            isAboveMinRecommendationOdds(m.probability, m.marketOdds)
        );
      }
      if (pool.length > 0) {
        selected = pool.reduce((best, cur) =>
          cur.probability > best.probability ? cur : best
        );
      }
    }
  } else if (category === 'DOUBLE_CHANCE') {
    const dcCore = allEvaluatedMarkets.filter(
      (m) =>
        (m.key === 'DOUBLE_CHANCE_1X' || m.key === 'DOUBLE_CHANCE_X2') &&
        isAboveMinRecommendationOdds(m.probability, m.marketOdds)
    );
    const pool =
      dcCore.length > 0
        ? dcCore
        : allEvaluatedMarkets.filter(
            (m) =>
              m.category === 'DOUBLE_CHANCE' &&
              m.key !== 'DOUBLE_CHANCE_12' &&
              isAboveMinRecommendationOdds(m.probability, m.marketOdds)
          );
    if (pool.length > 0) {
      selected = pool.reduce((best, cur) =>
        cur.probability > best.probability ? cur : best
      );
    }
  } else {
    const cleanPool = allEvaluatedMarkets.filter(
      (m) =>
        m.category === category &&
        !MODEL_EXCLUDED_TIP_KEYS.has(String(m.key)) &&
        !isDisallowedMarketKey(String(m.key)) &&
        isAboveMinRecommendationOdds(m.probability, m.marketOdds)
    );
    const pool =
      cleanPool.length > 0
        ? cleanPool
        : allEvaluatedMarkets.filter(
            (m) =>
              m.category === category &&
              !isDisallowedMarketKey(String(m.key)) &&
              isAboveMinRecommendationOdds(m.probability, m.marketOdds)
          );

    if (pool.length > 0) {
      if (category === 'OVER_UNDER') {
        const oddsRef = f.marketOdds || f.prediction?.marketOdds;
        selected = pool.reduce((best, cur) =>
          scoreOverUnderCandidate(String(cur.key), cur.probability, cur.marketOdds, oddsRef) >
          scoreOverUnderCandidate(String(best.key), best.probability, best.marketOdds, oddsRef)
            ? cur
            : best
        );
      } else {
        selected = pool.reduce((best, cur) =>
          cur.probability > best.probability ? cur : best
        );
      }
    }
  }

  if (!selected) {
    return {
      hasMatch: false,
      hasScore,
      hG,
      aG,
      pickKey: specificMarketKey || 'N/A',
      predictedLabel: getGenericMarketLabel(specificMarketKey, f.homeTeam, f.awayTeam),
      pickCategory: category === 'ALL' ? '1X2' : category,
      topProb: 0,
      outcome: hasScore ? 'LOST' : 'PENDING',
      isCorrect: false,
      allEvaluatedMarkets,
    };
  }

  const resolvedSelectedOdd = selected.marketOdds ?? resolveMelbetMarketOdds(f, String(selected.key));

  return {
    hasMatch: true,
    hasScore,
    hG,
    aG,
    pickKey: String(selected.key),
    predictedLabel: selected.name,
    pickCategory: selected.category,
    topProb: selected.probability,
    ...(resolvedSelectedOdd !== undefined ? { melbetOdds: resolvedSelectedOdd } : {}),
    ...(convictionTier ? { convictionTier } : {}),
    outcome: selected.outcome,
    isCorrect: selected.isCorrect,
    allEvaluatedMarkets,
  };
}

export function resolveDisplayMarketOdds(
  marketKey: string,
  probability: number,
  marketOdds?: ScrapedMarketOdds | null
): { odds: number; isMelbet: boolean } {
  const melbetOdd = extractMelbetOddFromScraped(marketKey, marketOdds);
  if (melbetOdd !== undefined && melbetOdd > 1.01) {
    return { odds: melbetOdd, isMelbet: true };
  }
  const rawFair = probability > 0 ? 1 / probability : 1.5;
  const clampedFair = Math.max(1.02, Math.min(50, rawFair));
  return { odds: Number(clampedFair.toFixed(2)), isMelbet: false };
}

const OU_COMPLEMENT_MAP: Record<string, string> = {
  OVER_15: 'UNDER_15',
  UNDER_15: 'OVER_15',
  OVER_25: 'UNDER_25',
  UNDER_25: 'OVER_25',
  OVER_35: 'UNDER_35',
  UNDER_35: 'OVER_35',
  OVER_45: 'UNDER_45',
  UNDER_45: 'OVER_45',
};

export function scoreOverUnderCandidate(
  key: string,
  probability: number,
  marketOdds?: number,
  oddsRef?: ScrapedMarketOdds | null
): number {
  const normKey = normalizeMarketKey(key);
  let score = probability;
  if (probability < 0.60) {
    score -= (0.60 - probability) * 0.45;
  }

  const decOdds =
    marketOdds && marketOdds > 1.01
      ? marketOdds
      : extractMelbetOddFromScraped(normKey, oddsRef);

  if (decOdds && decOdds > 1.01) {
    const compKey = OU_COMPLEMENT_MAP[normKey];
    const compOdds = compKey ? extractMelbetOddFromScraped(compKey, oddsRef) : undefined;
    const deviggedProb =
      compOdds && compOdds > 1.01
        ? powerDevig2Way(decOdds, compOdds)[0]
        : Math.min(0.96, Math.max(0.04, Math.pow(1 / decOdds, 1.06)));

    const divGap = probability - deviggedProb;
    if (divGap > 0.035) {
      score -= Math.min(0.22, (divGap - 0.035) * 1.15);
    } else if (Math.abs(divGap) <= 0.025) {
      score += 0.008;
    }

    const expectedReturn = probability * decOdds;
    if (decOdds < 1.28) {
      score -= (1.28 - decOdds) * 0.30;
      if (expectedReturn < 0.99) {
        score -= 0.045;
      }
    } else if (expectedReturn < 0.975) {
      score -= 0.03;
    }
  }
  return score;
}

export function resolvePickMarketKey(
  pick: { key?: string | null; type?: string | null } | null | undefined,
  marketFilter = 'MOST_LIKELY'
): string {
  if (!pick) return 'HOME_WIN';
  if (pick.key) return pick.key;
  switch (pick.type) {
    case '1':
      return 'HOME_WIN';
    case 'X':
      return 'DRAW';
    case '2':
      return 'AWAY_WIN';
    case 'O2.5':
      return 'OVER_25';
    case 'U2.5':
      return 'UNDER_25';
    case 'BTTS_Y':
      return 'BTTS_YES';
    case 'BTTS_N':
      return 'BTTS_NO';
    case '1X':
      return 'DOUBLE_CHANCE_1X';
    case 'X2':
      return 'DOUBLE_CHANCE_X2';
    default:
      return marketFilter === '1X2' ? 'HOME_WIN' : 'OVER_25';
  }
}

export function hasMinOddsFloorViolation(params: {
  mostLikelyOutcome?: { marketKey?: string | null; probability?: number | null } | null;
  bestValueBet?: { probability?: number | null; marketOdds?: number | null } | null;
  markets?: Array<{
    key: string;
    probability: number;
    marketOdds?: number;
    isMostLikely?: boolean;
    isPositiveEV?: boolean;
  }> | null;
  oddsRef?: ScrapedMarketOdds | null;
  fallbackTipKey?: string | null;
  fallbackTipProb?: number | null;
}): boolean {
  const { mostLikelyOutcome, bestValueBet, markets, oddsRef, fallbackTipKey, fallbackTipProb } = params;
  const mloKey = mostLikelyOutcome?.marketKey || fallbackTipKey || '';
  const mloProb = Number(mostLikelyOutcome?.probability ?? fallbackTipProb ?? 0);
  if (mloKey) {
    const mloOdd =
      extractMelbetOddFromScraped(mloKey, oddsRef) ??
      markets?.find((m) => m.key === mloKey)?.marketOdds;
    if (!isAboveMinRecommendationOdds(mloProb, mloOdd)) {
      return true;
    }
  }
  if (
    bestValueBet &&
    !isAboveMinRecommendationOdds(Number(bestValueBet.probability ?? 0), bestValueBet.marketOdds)
  ) {
    return true;
  }
  if (
    Array.isArray(markets) &&
    markets.some(
      (m) =>
        (m.isMostLikely || m.isPositiveEV) &&
        !isAboveMinRecommendationOdds(
          m.probability,
          extractMelbetOddFromScraped(m.key, oddsRef) ?? m.marketOdds
        )
    )
  ) {
    return true;
  }
  return false;
}

export type ProbabilityRangeFilter =
  | 'ALL'
  | 'GE_50'
  | 'GE_60'
  | 'GE_70'
  | 'GE_80'
  | 'GE_90'
  | 'RANGE_50_70'
  | 'RANGE_70_90'
  | 'RANGE_90_100';

export const PROBABILITY_RANGE_OPTIONS: Array<{ key: ProbabilityRangeFilter; label: string }> = [
  { key: 'ALL', label: 'Any Probability Range' },
  { key: 'GE_50', label: '≥ 50% Probability' },
  { key: 'GE_60', label: '≥ 60% Probability' },
  { key: 'GE_70', label: '≥ 70% Probability' },
  { key: 'GE_80', label: '≥ 80% Probability' },
  { key: 'GE_90', label: '≥ 90% Probability' },
  { key: 'RANGE_50_70', label: '50% – 70% Range' },
  { key: 'RANGE_70_90', label: '70% – 90% Range' },
  { key: 'RANGE_90_100', label: '90% – 100% Range' },
];

export function matchesProbabilityRange(probability: number, range: string | undefined | null): boolean {
  if (!range || range === 'ALL') return true;
  const p = probability > 1 ? probability : probability * 100;
  switch (range) {
    case 'GE_50':
      return p >= 50;
    case 'GE_60':
      return p >= 60;
    case 'GE_70':
      return p >= 70;
    case 'GE_80':
      return p >= 80;
    case 'GE_90':
      return p >= 90;
    case 'RANGE_50_70':
      return p >= 50 && p < 70;
    case 'RANGE_70_90':
      return p >= 70 && p < 90;
    case 'RANGE_90_100':
      return p >= 90;
    default:
      return true;
  }
}

export function getFixtureProbabilityForFilter(fixture: Fixture, marketFilter?: string): number {
  if (
    fixture.activeMarketPick &&
    typeof fixture.activeMarketPick.probability === 'number' &&
    Number.isFinite(fixture.activeMarketPick.probability)
  ) {
    return fixture.activeMarketPick.probability;
  }
  if (!fixture.prediction) return 0;
  const p = fixture.prediction;
  if (marketFilter === 'OVER_UNDER') {
    return p.over25Prob ?? 0;
  }
  if (marketFilter === 'BTTS') {
    return p.bttsProb ?? 0;
  }
  if (marketFilter === 'DOUBLE_CHANCE') {
    return Math.max(p.homeWinProb + p.drawProb, p.awayWinProb + p.drawProb);
  }
  if (marketFilter === '1X2') {
    return Math.max(p.homeWinProb, p.drawProb, p.awayWinProb);
  }
  return fixture.highestPick?.probability ?? Math.max(p.homeWinProb, p.drawProb, p.awayWinProb);
}


