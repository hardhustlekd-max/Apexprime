import { MonteCarloSimulationSummary } from './types.js';

function createSeededRng(seedStr: string): () => number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return () => {
    h += 0x6d2b79f5;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleStandardNormal(rng: () => number): number {
  const u1 = Math.max(1e-9, rng());
  const u2 = rng();
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

/**
 * Marsaglia-Tsang Gamma(shape, scale) sampler with mean = mu and std = sigma.
 */
function sampleGammaMeanStd(mu: number, sigma: number, rng: () => number): number {
  const safeMu = Math.max(0.05, mu);
  if (sigma <= 1e-4) return safeMu;
  const variance = sigma * sigma;
  const shape = (safeMu * safeMu) / variance;
  const scale = variance / safeMu;

  if (shape < 1) {
    const u = Math.max(1e-9, rng());
    return sampleGammaMeanStd((safeMu * (shape + 1)) / shape, sigma, rng) * Math.pow(u, 1 / shape);
  }

  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let attempt = 0; attempt < 16; attempt++) {
    const x = sampleStandardNormal(rng);
    const vBase = 1 + c * x;
    if (vBase <= 0) continue;
    const v = vBase * vBase * vBase;
    const u = Math.max(1e-9, rng());
    if (u < 1 - 0.0331 * x * x * x * x) return Math.max(0.05, d * v * scale);
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return Math.max(0.05, d * v * scale);
  }
  return safeMu;
}

function samplePoisson(lambda: number, rng: () => number): number {
  const l = Math.max(0.01, Math.min(12.0, lambda));
  const L = Math.exp(-l);
  let k = 0;
  let p = 1.0;
  do {
    k++;
    p *= Math.max(1e-12, rng());
  } while (p > L && k < 15);
  return k - 1;
}

/**
 * Competition-variance Monte Carlo match simulation (#10).
 *
 * The simulation now agrees with the analytic Dixon-Coles matrix by
 * construction:
 * - ONE shared Gamma tempo multiplier per iteration (the analytic matrix
 *   uses shared-tempo Gauss-Hermite integration; independent lambdas were
 *   a different, weaker model), with sigma = 0.13 * V_L matching the
 *   analytic overdispersion (was 0.22).
 * - Dixon-Coles tau correction applied as importance weights on the
 *   (0,0)/(0,1)/(1,0)/(1,1) cells, so MC 1X2 / O2.5 / BTTS probabilities
 *   match the matrix within Monte-Carlo error.
 * - Default iterations 2000 (350 gave +-2.7pp SE on a 50% probability).
 * P10-P90 goal ranges come from the simulated (shared-tempo) lambdas.
 */
export function simulateMatchMonteCarlo(
  homeLambda: number,
  awayMu: number,
  volatilityCoefficient = 1.0,
  options?: {
    iterations?: number;
    sigmaBase?: number;
    seedKey?: string;
    /** Dixon-Coles rho for the tau correction (default: fitted default). */
    rho?: number;
  }
): MonteCarloSimulationSummary {
  const vL = Math.max(0.75, Math.min(1.35, volatilityCoefficient || 1.0));
  const sigmaBase = Math.max(0.05, Math.min(0.6, options?.sigmaBase ?? 0.13));
  const sigmaEffective = Number((sigmaBase * vL).toFixed(4));
  const iterations = Math.max(50, Math.min(10000, Math.round(options?.iterations ?? 2000)));
  const rho = Number.isFinite(options?.rho) ? (options!.rho as number) : -0.065;
  const rng = createSeededRng(
    options?.seedKey || `${homeLambda.toFixed(3)}_${awayMu.toFixed(3)}_${vL.toFixed(3)}`
  );

  // DC tau for a realised scoreline, using the base lambdas (as in the matrix).
  const tau = (hg: number, ag: number): number => {
    if (hg === 0 && ag === 0) return Math.max(0.01, 1 - homeLambda * awayMu * rho);
    if (hg === 0 && ag === 1) return Math.max(0.01, 1 + homeLambda * rho);
    if (hg === 1 && ag === 0) return Math.max(0.01, 1 + awayMu * rho);
    if (hg === 1 && ag === 1) return Math.max(0.01, 1 - rho);
    return 1;
  };

  let wHomeWins = 0;
  let wDraws = 0;
  let wAwayWins = 0;
  let wOver25 = 0;
  let wBtts = 0;
  let wTotal = 0;
  const hLambdas = new Float64Array(iterations);
  const aMus = new Float64Array(iterations);

  for (let i = 0; i < iterations; i++) {
    // Shared tempo: one Gamma draw scales BOTH lambdas (correlated goals).
    const tempo = sampleGammaMeanStd(1.0, sigmaEffective, rng);
    const hSimLambda = Math.max(0.05, homeLambda * tempo);
    const aSimMu = Math.max(0.05, awayMu * tempo);
    hLambdas[i] = hSimLambda;
    aMus[i] = aSimMu;

    const hg = samplePoisson(hSimLambda, rng);
    const ag = samplePoisson(aSimMu, rng);
    const w = tau(hg, ag);
    wTotal += w;
    if (hg > ag) wHomeWins += w;
    else if (hg === ag) wDraws += w;
    else wAwayWins += w;
    if (hg + ag >= 3) wOver25 += w;
    if (hg > 0 && ag > 0) wBtts += w;
  }

  hLambdas.sort();
  aMus.sort();
  const lastIdx = iterations - 1;
  const pct = (arr: Float64Array, q: number) =>
    Number(arr[Math.min(lastIdx, Math.max(0, Math.floor(lastIdx * q)))].toFixed(2));

  return {
    iterations,
    sigmaEffective,
    homeWinProb: Number((wHomeWins / (wTotal || 1)).toFixed(3)),
    drawProb: Number((wDraws / (wTotal || 1)).toFixed(3)),
    awayWinProb: Number((wAwayWins / (wTotal || 1)).toFixed(3)),
    over25Prob: Number((wOver25 / (wTotal || 1)).toFixed(3)),
    bttsProb: Number((wBtts / (wTotal || 1)).toFixed(3)),
    homeGoalsP10: pct(hLambdas, 0.1),
    homeGoalsP50: pct(hLambdas, 0.5),
    homeGoalsP90: pct(hLambdas, 0.9),
    awayGoalsP10: pct(aMus, 0.1),
    awayGoalsP50: pct(aMus, 0.5),
    awayGoalsP90: pct(aMus, 0.9),
  };
}
