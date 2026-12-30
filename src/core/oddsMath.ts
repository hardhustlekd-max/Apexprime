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

/**
 * Shin de-vigging for 3-way markets (#6). Shin (1993) takes more margin
 * from longshots than the power method, correcting favourite–longshot bias.
 * Solves for z in sum_i p_i(z) = 1 with p_i = (sqrt(z^2 + 4(1-z)q_i^2) - z)
 * / (2(1-z)), q_i = 1/odds_i, by bisection on z in [0, 1). Falls back to
 * the power method when the solver does not converge. Keep the power
 * method for 2-way markets (Shin reduces to additive there).
 */
export function shinDevigOdds(odds: number[]): number[] {
  if (!odds || odds.length < 3) return powerDevigOdds(odds);
  const q = odds.map((o) => (Number.isFinite(o) && o > 1.01 ? 1 / o : 0));
  if (q.some((p) => p <= 0)) return odds.map(() => 0);
  const overround = q.reduce((a, b) => a + b, 0);
  if (overround <= 1.0001) return q.map((p) => Number((p / (overround || 1)).toFixed(4)));
  const shinAt = (z: number): number[] => {
    if (z >= 1) return q;
    const denom = 2 * (1 - z);
    return q.map((qi) => (Math.sqrt(z * z + 4 * (1 - z) * qi * qi) - z) / denom);
  };
  const sumAt = (z: number) => shinAt(z).reduce((a, b) => a + b, 0);
  let lo = 0;
  let hi = 0.999;
  if (sumAt(lo) < 1) return powerDevigOdds(odds);
  for (let iter = 0; iter < 60; iter++) {
    const mid = (lo + hi) * 0.5;
    if (sumAt(mid) > 1) lo = mid;
    else hi = mid;
  }
  const z = (lo + hi) * 0.5;
  const p = shinAt(z);
  const s = p.reduce((a, b) => a + b, 0) || 1;
  return p.map((v) => Number((v / s).toFixed(4)));
}

export function shinDevig3Way(
  o1?: number,
  o2?: number,
  o3?: number
): [number | undefined, number | undefined, number | undefined] {
  if (!o1 || !o2 || !o3 || o1 <= 1.01 || o2 <= 1.01 || o3 <= 1.01) {
    return [undefined, undefined, undefined];
  }
  const [p1, p2, p3] = shinDevigOdds([o1, o2, o3]);
  return p1 > 0 && p2 > 0 && p3 > 0 ? [p1, p2, p3] : [undefined, undefined, undefined];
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

/**
 * Best-pick fix 1 — the 1.20 odds floor FAILS CLOSED when no real Melbet
 * odds exist. It used to fall back to fair odds (1 / prob) via
 * resolveEffectiveRecommendationOdds, so the floor passed for any prob
 * < 0.833 on matches with no odds at all — and a market with no price
 * could become the MLO / highestPick and even enter the betslip at fair
 * odds. Fair odds are display-only ("Fair @X.XX"); they must never
 * qualify a market as a recommendation. Callers that need a display
 * odd still use resolveDisplayMarketOdds / resolveEffectiveRecommendationOdds.
 */
export function isAboveMinRecommendationOdds(
  prob: number,
  marketOdds?: number | null
): boolean {
  if (typeof marketOdds !== 'number' || !Number.isFinite(marketOdds) || marketOdds <= 1.01) {
    return false;
  }
  return Number(marketOdds.toFixed(2)) > MIN_RECOMMENDATION_ODDS;
}

