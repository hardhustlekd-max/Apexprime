/**
 * Power-method vig removal solving sum_i (1 / odds_i)^k = 1.
 * Eliminates favorite-longshot bias compared to naive multiplicative normalization.
 */
export function powerDevigOdds(odds: number[]): number[] {
  if (!odds || odds.length === 0) return [];
  const raw = odds.map((o) => (Number.isFinite(o) && o > 1.01 ? 1 / o : 0));
  if (raw.some((p) => p <= 0)) {
    return odds.map(() => 0);
  }
  const sumRaw = raw.reduce((a, b) => a + b, 0);
  if (sumRaw <= 1.0001) {
    return raw.map((p) => Number((p / (sumRaw || 1)).toFixed(4)));
  }

  let lo = 0.5;
  let hi = 2.8;
  for (let iter = 0; iter < 26; iter++) {
    const mid = (lo + hi) * 0.5;
    let total = 0;
    for (let i = 0; i < raw.length; i++) {
      total += Math.pow(raw[i], mid);
    }
    if (total > 1.0) lo = mid;
    else hi = mid;
  }

  const k = (lo + hi) * 0.5;
  const powered = raw.map((p) => Math.pow(p, k));
  const pSum = powered.reduce((a, b) => a + b, 0) || 1;
  return powered.map((p) => Number((p / pSum).toFixed(4)));
}

export function powerDevig2Way(
  o1?: number,
  o2?: number
): [number | undefined, number | undefined] {
  if (!o1 || !o2 || o1 <= 1.01 || o2 <= 1.01) return [undefined, undefined];
  const [p1, p2] = powerDevigOdds([o1, o2]);
  return p1 > 0 && p2 > 0 ? [p1, p2] : [undefined, undefined];
}

export function powerDevig3Way(
  o1?: number,
  o2?: number,
  o3?: number
): [number | undefined, number | undefined, number | undefined] {
  if (!o1 || !o2 || !o3 || o1 <= 1.01 || o2 <= 1.01 || o3 <= 1.01) {
    return [undefined, undefined, undefined];
  }
  const [p1, p2, p3] = powerDevigOdds([o1, o2, o3]);
  return p1 > 0 && p2 > 0 && p3 > 0 ? [p1, p2, p3] : [undefined, undefined, undefined];
}

export const MIN_RECOMMENDATION_ODDS = 1.20;

export function resolveEffectiveRecommendationOdds(
  prob: number,
  marketOdds?: number | null
): number | undefined {
  if (typeof marketOdds === 'number' && Number.isFinite(marketOdds) && marketOdds > 1.01) {
    return marketOdds;
  }
  if (Number.isFinite(prob) && prob > 0 && prob < 1) {
    return 1 / prob;
  }
  return undefined;
}

export function isAboveMinRecommendationOdds(
  prob: number,
  marketOdds?: number | null
): boolean {
  const effective = resolveEffectiveRecommendationOdds(prob, marketOdds);
  if (effective === undefined || !Number.isFinite(effective)) return false;
  return Number(effective.toFixed(2)) > MIN_RECOMMENDATION_ODDS;
}

