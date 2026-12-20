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
 * Competition-variance Monte Carlo match simulation.
 * Samples lambda_sim ~ Gamma(mu = lambda_pred, sigma = sigma_base * V_L) before Poisson scoreline realization.
 */
export function simulateMatchMonteCarlo(
  homeLambda: number,
  awayMu: number,
  volatilityCoefficient = 1.0,
  options?: {
    iterations?: number;
    sigmaBase?: number;
    seedKey?: string;
  }
): MonteCarloSimulationSummary {
  const vL = Math.max(0.75, Math.min(1.35, volatilityCoefficient || 1.0));
  const sigmaBase = Math.max(0.05, Math.min(0.6, options?.sigmaBase ?? 0.22));
  const sigmaEffective = Number((sigmaBase * vL).toFixed(4));
  const iterations = Math.max(50, Math.min(10000, Math.round(options?.iterations ?? 400)));
  const rng = createSeededRng(
    options?.seedKey || `${homeLambda.toFixed(3)}_${awayMu.toFixed(3)}_${vL.toFixed(3)}`
  );

  let homeWins = 0;
  let draws = 0;
  let awayWins = 0;
  let over25 = 0;
  let btts = 0;
  const hLambdas = new Array<number>(iterations);
  const aMus = new Array<number>(iterations);

  for (let i = 0; i < iterations; i++) {
    const hSimLambda = sampleGammaMeanStd(homeLambda, sigmaEffective, rng);
    const aSimMu = sampleGammaMeanStd(awayMu, sigmaEffective, rng);
    hLambdas[i] = hSimLambda;
    aMus[i] = aSimMu;

    const hg = samplePoisson(hSimLambda, rng);
    const ag = samplePoisson(aSimMu, rng);
    if (hg > ag) homeWins++;
    else if (hg === ag) draws++;
    else awayWins++;
    if (hg + ag >= 3) over25++;
    if (hg > 0 && ag > 0) btts++;
  }

  hLambdas.sort((a, b) => a - b);
  aMus.sort((a, b) => a - b);
  const pct = (arr: number[], q: number) =>
    Number(arr[Math.min(arr.length - 1, Math.max(0, Math.floor((arr.length - 1) * q)))].toFixed(2));

  return {
    iterations,
    sigmaEffective,
    homeWinProb: Number((homeWins / iterations).toFixed(3)),
    drawProb: Number((draws / iterations).toFixed(3)),
    awayWinProb: Number((awayWins / iterations).toFixed(3)),
    over25Prob: Number((over25 / iterations).toFixed(3)),
    bttsProb: Number((btts / iterations).toFixed(3)),
    homeGoalsP10: pct(hLambdas, 0.1),
    homeGoalsP50: pct(hLambdas, 0.5),
    homeGoalsP90: pct(hLambdas, 0.9),
    awayGoalsP10: pct(aMus, 0.1),
    awayGoalsP50: pct(aMus, 0.5),
    awayGoalsP90: pct(aMus, 0.9),
  };
}

/**
 * Monte Carlo season simulator using sigma_effective = sigma_base * V_L match variance shocks.
 */
export function simulateSeasonMonteCarlo(
  scheduledFixtures: Array<{ homeTeam: string; awayTeam: string; homeLambda: number; awayMu: number }>,
  volatilityCoefficient = 1.0,
  options?: {
    simulations?: number;
    sigmaBase?: number;
    seedKey?: string;
  }
): Array<{
  team: string;
  avgPoints: number;
  pointsStdDev: number;
  titleWinProb: number;
  top4Prob: number;
  bottom3Prob: number;
}> {
  const vL = Math.max(0.75, Math.min(1.35, volatilityCoefficient || 1.0));
  const sigmaBase = Math.max(0.05, Math.min(0.6, options?.sigmaBase ?? 0.22));
  const sigmaEff = sigmaBase * vL;
  const sims = Math.max(20, Math.min(2000, Math.round(options?.simulations ?? 250)));
  const rng = createSeededRng(options?.seedKey || `season_${vL.toFixed(3)}_${scheduledFixtures.length}`);

  const teamNamesSet = new Set<string>();
  for (const f of scheduledFixtures) {
    teamNamesSet.add(f.homeTeam);
    teamNamesSet.add(f.awayTeam);
  }
  const teams = Array.from(teamNamesSet);
  if (teams.length === 0) return [];

  const ptsSamples = new Map<string, number[]>(teams.map((t) => [t, []]));
  const titleCounts = new Map<string, number>(teams.map((t) => [t, 0]));
  const top4Counts = new Map<string, number>(teams.map((t) => [t, 0]));
  const bottom3Counts = new Map<string, number>(teams.map((t) => [t, 0]));

  for (let s = 0; s < sims; s++) {
    const tablePts = new Map<string, number>(teams.map((t) => [t, 0]));
    const tableGd = new Map<string, number>(teams.map((t) => [t, 0]));

    for (const f of scheduledFixtures) {
      const hLam = sampleGammaMeanStd(f.homeLambda, sigmaEff, rng);
      const aMu = sampleGammaMeanStd(f.awayMu, sigmaEff, rng);
      const hg = samplePoisson(hLam, rng);
      const ag = samplePoisson(aMu, rng);

      tableGd.set(f.homeTeam, (tableGd.get(f.homeTeam) || 0) + (hg - ag));
      tableGd.set(f.awayTeam, (tableGd.get(f.awayTeam) || 0) + (ag - hg));
      if (hg > ag) {
        tablePts.set(f.homeTeam, (tablePts.get(f.homeTeam) || 0) + 3);
      } else if (ag > hg) {
        tablePts.set(f.awayTeam, (tablePts.get(f.awayTeam) || 0) + 3);
      } else {
        tablePts.set(f.homeTeam, (tablePts.get(f.homeTeam) || 0) + 1);
        tablePts.set(f.awayTeam, (tablePts.get(f.awayTeam) || 0) + 1);
      }
    }

    const ranked = [...teams].sort((a, b) => {
      const pDiff = (tablePts.get(b) || 0) - (tablePts.get(a) || 0);
      if (pDiff !== 0) return pDiff;
      return (tableGd.get(b) || 0) - (tableGd.get(a) || 0);
    });

    ranked.forEach((team, idx) => {
      ptsSamples.get(team)!.push(tablePts.get(team) || 0);
      if (idx === 0) titleCounts.set(team, (titleCounts.get(team) || 0) + 1);
      if (idx < 4) top4Counts.set(team, (top4Counts.get(team) || 0) + 1);
      if (idx >= Math.max(0, ranked.length - 3)) bottom3Counts.set(team, (bottom3Counts.get(team) || 0) + 1);
    });
  }

  return teams
    .map((team) => {
      const arr = ptsSamples.get(team)!;
      const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
      const variance = arr.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / arr.length;
      return {
        team,
        avgPoints: Number(mean.toFixed(1)),
        pointsStdDev: Number(Math.sqrt(variance).toFixed(2)),
        titleWinProb: Number(((titleCounts.get(team) || 0) / sims).toFixed(3)),
        top4Prob: Number(((top4Counts.get(team) || 0) / sims).toFixed(3)),
        bottom3Prob: Number(((bottom3Counts.get(team) || 0) / sims).toFixed(3)),
      };
    })
    .sort((a, b) => b.avgPoints - a.avgPoints);
}
