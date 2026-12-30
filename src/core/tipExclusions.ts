/**
 * Best-pick fix 3 — single source of truth for the markets that can never
 * be the headline ("most likely") pick.
 *
 * These two lists used to be duplicated: EXCLUDED_TIP_KEYS /
 * FRAGILE_BAND_KEYS in poissonMarkets.ts and MODEL_EXCLUDED_TIP_KEYS /
 * FRAGILE_ALL_FALLBACK_KEYS in marketEvaluator.ts. A change to one silently
 * diverged the engine pick from the history evaluator's pick. Both modules
 * now import from here; the old names survive as aliases in marketEvaluator.
 */
import type { MarketOption } from './types.js';

/** Markets excluded from the most-likely-outcome candidate pool entirely. */
export const EXCLUDED_TIP_KEYS = new Set<MarketOption['key']>([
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

/**
 * Fragile bands — high-variance markets (multi-goals, win-to-nil, clean
 * sheets, under-1.5 team lines, COMBO_X_*) that can appear in the market
 * list but must never be crowned the headline pick.
 */
export const FRAGILE_BAND_KEYS = new Set<MarketOption['key']>([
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
