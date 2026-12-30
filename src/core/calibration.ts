import { MarketKey } from './types.js';

export interface BinaryPlattParams {
  slope: number;
  intercept: number;
  n: number;
}

export interface OneX2CalibrationParams {
  invTemp: number;
  biasH: number;
  biasD: number;
  biasA: number;
  n: number;
}

export interface CalibrationProfile {
  version: string;
  fittedAt: string;
  sampleCount: number;
  regime?: 'ODDS_ANCHORED' | 'STATS_ONLY';
  oneX2: OneX2CalibrationParams;
  binary: Partial<Record<MarketKey, BinaryPlattParams>>;
  /**
   * #5 — per-tier × market Platt params, keyed `${tier}::${marketKey}`.
   * Only cells with >= 150 samples exist; everything else falls back to
   * the global binary profile (a per-league Platt on 40 samples is worse
   * than the global one). Fit with fitTierMarketPlatt.
   */
  tierMarket?: Partial<Record<string, BinaryPlattParams>>;
}

export interface OneX2CalibrationSample {
  pHome: number;
  pDraw: number;
  pAway: number;
  actual: 'H' | 'D' | 'A';
}

export interface BinaryCalibrationSample {
  prob: number;
  actual: 0 | 1;
}

let activeStatsOnlyCalibrationProfile: CalibrationProfile | null = null;
let activeOddsAnchoredCalibrationProfile: CalibrationProfile | null = null;

export function setActiveCalibrationProfile(profile: CalibrationProfile | null): void {
  if (!profile) {
    activeStatsOnlyCalibrationProfile = null;
    activeOddsAnchoredCalibrationProfile = null;
    return;
  }
  if (profile.regime === 'ODDS_ANCHORED') {
    activeOddsAnchoredCalibrationProfile = profile;
  } else {
    activeStatsOnlyCalibrationProfile = profile;
  }
}

export function getActiveCalibrationProfile(
  regime?: 'ODDS_ANCHORED' | 'STATS_ONLY'
): CalibrationProfile | null {
  if (regime === 'ODDS_ANCHORED') return activeOddsAnchoredCalibrationProfile;
  if (regime === 'STATS_ONLY') return activeStatsOnlyCalibrationProfile;
  return activeOddsAnchoredCalibrationProfile || activeStatsOnlyCalibrationProfile;
}

/**
 * Resolves the calibration profile strictly matching the prediction's data regime.
 * Prevents STATS_ONLY Platt distortions from being applied to Melbet-anchored predictions.
 */
export function getCalibrationProfileForRegime(
  explicitProfile: CalibrationProfile | null | undefined,
  regime: 'ODDS_ANCHORED' | 'STATS_ONLY'
): CalibrationProfile | null {
  if (explicitProfile === null) return null;
  if (explicitProfile !== undefined) {
    if (regime === 'ODDS_ANCHORED') {
      return explicitProfile.regime === 'ODDS_ANCHORED'
        ? explicitProfile
        : activeOddsAnchoredCalibrationProfile;
    }
    return !explicitProfile.regime || explicitProfile.regime === 'STATS_ONLY'
      ? explicitProfile
      : activeStatsOnlyCalibrationProfile;
  }
  return regime === 'ODDS_ANCHORED'
    ? activeOddsAnchoredCalibrationProfile
    : activeStatsOnlyCalibrationProfile;
}

function clampProb(p: number): number {
  if (!Number.isFinite(p)) return 0.5;
  return Math.max(1e-5, Math.min(1 - 1e-5, p));
}

function logit(p: number): number {
  const c = clampProb(p);
  return Math.log(c / (1 - c));
}

function sigmoid(z: number): number {
  if (z >= 0) {
    const ez = Math.exp(-z);
    return 1 / (1 + ez);
  }
  const ez = Math.exp(z);
  return ez / (1 + ez);
}

/**
 * Fits regularized Platt logistic calibration: p_cal = sigmoid(slope * logit(p) + intercept)
 * using damped Newton-Raphson with L2 shrinkage toward identity (slope=1, intercept=0).
 */
export function fitBinaryPlatt(
  samples: BinaryCalibrationSample[],
  minSamples = 60
): BinaryPlattParams {
  const n = samples.length;
  if (n < Math.min(20, minSamples)) {
    return { slope: 1.0, intercept: 0.0, n };
  }

  const zs = new Float64Array(n);
  const ys = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    zs[i] = logit(samples[i].prob);
    ys[i] = samples[i].actual;
  }

  // Stronger L2 shrinkage prevents small-sample over-inflation of totals & BTTS intercepts
  const lambdaA = 60 / n;
  const lambdaB = 150 / n;

  const evalLoss = (a: number, b: number): number => {
    let nll = 0;
    for (let i = 0; i < n; i++) {
      const p = clampProb(sigmoid(a * zs[i] + b));
      const y = ys[i];
      nll -= y * Math.log(p) + (1 - y) * Math.log(1 - p);
    }
    return nll / n + 0.5 * lambdaA * (a - 1) * (a - 1) + 0.5 * lambdaB * b * b;
  };

  let a = 1.0;
  let b = 0.0;
  let curLoss = evalLoss(a, b);
  const identityLoss = curLoss;

  for (let iter = 0; iter < 30; iter++) {
    let gA = lambdaA * (a - 1);
    let gB = lambdaB * b;
    let hAA = lambdaA;
    let hAB = 0;
    let hBB = lambdaB;

    for (let i = 0; i < n; i++) {
      const p = sigmoid(a * zs[i] + b);
      const diff = p - ys[i];
      const w = Math.max(1e-6, p * (1 - p));
      const z = zs[i];
      gA += (diff * z) / n;
      gB += diff / n;
      hAA += (w * z * z) / n;
      hAB += (w * z) / n;
      hBB += w / n;
    }

    const det = hAA * hBB - hAB * hAB;
    if (det <= 1e-12) break;

    const stepA = -(hBB * gA - hAB * gB) / det;
    const stepB = -(-hAB * gA + hAA * gB) / det;
    if (Math.abs(stepA) + Math.abs(stepB) < 1e-6) break;

    let alpha = 1.0;
    let accepted = false;
    while (alpha >= 0.05) {
      const candA = Math.max(0.75, Math.min(1.30, a + alpha * stepA));
      const candB = Math.max(-0.35, Math.min(0.35, b + alpha * stepB));
      const candLoss = evalLoss(candA, candB);
      if (candLoss < curLoss) {
        a = candA;
        b = candB;
        curLoss = candLoss;
        accepted = true;
        break;
      }
      alpha *= 0.5;
    }
    if (!accepted) break;
  }

  if (n < minSamples || curLoss >= identityLoss - 1e-4) {
    return { slope: 1.0, intercept: 0.0, n };
  }

  return {
    slope: Number(a.toFixed(4)),
    intercept: Number(b.toFixed(4)),
    n,
  };
}

/**
 * Fits regularized multiclass 1X2 logit calibration:
 * log_odds_k = invTemp * ln(p_k) + bias_k, with sum(bias_k) = 0.
 */
export function fitOneX2Calibration(
  samples: OneX2CalibrationSample[],
  minSamples = 80
): OneX2CalibrationParams {
  const n = samples.length;
  if (n < Math.min(30, minSamples)) {
    return { invTemp: 1.0, biasH: 0.0, biasD: 0.0, biasA: 0.0, n };
  }

  const logH = new Float64Array(n);
  const logD = new Float64Array(n);
  const logA = new Float64Array(n);
  const target = new Uint8Array(n); // 0=H, 1=D, 2=A

  for (let i = 0; i < n; i++) {
    const s = samples[i];
    const sum = (s.pHome + s.pDraw + s.pAway) || 1;
    logH[i] = Math.log(clampProb(s.pHome / sum));
    logD[i] = Math.log(clampProb(s.pDraw / sum));
    logA[i] = Math.log(clampProb(s.pAway / sum));
    target[i] = s.actual === 'H' ? 0 : s.actual === 'D' ? 1 : 2;
  }

  const lambdaT = 65 / n;
  const lambdaBias = 160 / n;

  const evalObj = (invTemp: number, biasH: number, biasD: number): { loss: number; gT: number; gH: number; gD: number } => {
    const biasA = -(biasH + biasD);
    let nll = 0;
    let gT = lambdaT * (invTemp - 1);
    let gH = lambdaBias * (biasH - biasA);
    let gD = lambdaBias * (biasD - biasA);

    for (let i = 0; i < n; i++) {
      const zH = invTemp * logH[i] + biasH;
      const zD = invTemp * logD[i] + biasD;
      const zA = invTemp * logA[i] + biasA;
      const maxZ = Math.max(zH, zD, zA);
      const eH = Math.exp(zH - maxZ);
      const eD = Math.exp(zD - maxZ);
      const eA = Math.exp(zA - maxZ);
      const denom = eH + eD + eA || 1;
      const pH = eH / denom;
      const pD = eD / denom;
      const pA = eA / denom;

      const t = target[i];
      const yH = t === 0 ? 1 : 0;
      const yD = t === 1 ? 1 : 0;
      const yA = t === 2 ? 1 : 0;

      const pTrue = t === 0 ? pH : t === 1 ? pD : pA;
      nll -= Math.log(Math.max(1e-6, pTrue));

      const dH = pH - yH;
      const dD = pD - yD;
      const dA = pA - yA;
      gT += (dH * logH[i] + dD * logD[i] + dA * logA[i]) / n;
      gH += (dH - dA) / n;
      gD += (dD - dA) / n;
    }

    const reg =
      0.5 * lambdaT * (invTemp - 1) * (invTemp - 1) +
      0.5 * lambdaBias * (biasH * biasH + biasD * biasD + biasA * biasA);

    return { loss: nll / n + reg, gT, gH, gD };
  };

  let invTemp = 1.0;
  let biasH = 0.0;
  let biasD = 0.0;
  let cur = evalObj(invTemp, biasH, biasD);
  const identityLoss = cur.loss;

  const clampParams = (t: number, bH: number, bD: number): [number, number, number] => {
    const ct = Math.max(0.78, Math.min(1.25, t));
    let cH = Math.max(-0.12, Math.min(0.12, bH));
    let cD = Math.max(-0.12, Math.min(0.12, bD));
    const cA = -(cH + cD);
    if (Math.abs(cA) > 0.12) {
      const scale = 0.12 / Math.abs(cA);
      cH *= scale;
      cD *= scale;
    }
    return [ct, cH, cD];
  };

  for (let iter = 0; iter < 80; iter++) {
    const gradNorm = Math.hypot(cur.gT, cur.gH, cur.gD);
    if (gradNorm < 1e-5) break;

    let stepSize = 1.2;
    let improved = false;
    while (stepSize >= 0.01) {
      const [candT, candH, candD] = clampParams(
        invTemp - stepSize * cur.gT,
        biasH - stepSize * cur.gH,
        biasD - stepSize * cur.gD
      );
      const next = evalObj(candT, candH, candD);
      if (next.loss < cur.loss - 1e-7) {
        invTemp = candT;
        biasH = candH;
        biasD = candD;
        cur = next;
        improved = true;
        break;
      }
      stepSize *= 0.5;
    }
    if (!improved) break;
  }

  if (n < minSamples || cur.loss >= identityLoss - 1e-4) {
    return { invTemp: 1.0, biasH: 0.0, biasD: 0.0, biasA: 0.0, n };
  }

  const biasA = -(biasH + biasD);
  return {
    invTemp: Number(invTemp.toFixed(4)),
    biasH: Number(biasH.toFixed(4)),
    biasD: Number(biasD.toFixed(4)),
    biasA: Number(biasA.toFixed(4)),
    n,
  };
}

export function fitCalibrationProfileFromSamples(
  oneX2Samples: OneX2CalibrationSample[],
  binarySamplesMap: Map<MarketKey, BinaryCalibrationSample[]>,
  version = 'phase5_causal_platt_v2',
  regime: 'ODDS_ANCHORED' | 'STATS_ONLY' = 'STATS_ONLY'
): CalibrationProfile {
  const oneX2 = fitOneX2Calibration(oneX2Samples);
  const binary: Partial<Record<MarketKey, BinaryPlattParams>> = {};
  const targetKeys: MarketKey[] = [
    'OVER_15',
    'OVER_25',
    'OVER_35',
    'BTTS_YES',
    'DOUBLE_CHANCE_1X',
    'DOUBLE_CHANCE_X2',
    'HOME_UNDER_25',
    'AWAY_UNDER_25',
    'HOME_WIN',
    'AWAY_WIN',
  ];

  for (const mk of targetKeys) {
    const list = binarySamplesMap.get(mk) || [];
    binary[mk] = fitBinaryPlatt(list);
  }

  return {
    version,
    fittedAt: new Date().toISOString(),
    sampleCount: oneX2Samples.length,
    regime,
    oneX2,
    binary,
  };
}

function evalBinaryLogLoss(samples: BinaryCalibrationSample[], params?: BinaryPlattParams): number {
  if (samples.length === 0) return 0;
  let total = 0;
  for (const s of samples) {
    const raw = clampProb(s.prob);
    const p =
      params && (Math.abs(params.slope - 1) >= 1e-4 || Math.abs(params.intercept) >= 1e-4)
        ? clampProb(sigmoid(params.slope * logit(raw) + params.intercept))
        : raw;
    total -= s.actual * Math.log(p) + (1 - s.actual) * Math.log(1 - p);
  }
  return total / samples.length;
}

function evalOneX2LogLoss(samples: OneX2CalibrationSample[], params?: OneX2CalibrationParams): number {
  if (samples.length === 0) return 0;
  let total = 0;
  for (const s of samples) {
    const sum = (s.pHome + s.pDraw + s.pAway) || 1;
    let pH = clampProb(s.pHome / sum);
    let pD = clampProb(s.pDraw / sum);
    let pA = clampProb(s.pAway / sum);
    if (
      params &&
      (Math.abs(params.invTemp - 1) >= 1e-4 ||
        Math.abs(params.biasH) >= 1e-4 ||
        Math.abs(params.biasD) >= 1e-4 ||
        Math.abs(params.biasA) >= 1e-4)
    ) {
      const zH = params.invTemp * Math.log(pH) + params.biasH;
      const zD = params.invTemp * Math.log(pD) + params.biasD;
      const zA = params.invTemp * Math.log(pA) + params.biasA;
      const maxZ = Math.max(zH, zD, zA);
      const eH = Math.exp(zH - maxZ);
      const eD = Math.exp(zD - maxZ);
      const eA = Math.exp(zA - maxZ);
      const denom = eH + eD + eA || 1;
      pH = eH / denom;
      pD = eD / denom;
      pA = eA / denom;
    }
    const pTrue = s.actual === 'H' ? pH : s.actual === 'D' ? pD : pA;
    total -= Math.log(Math.max(1e-6, pTrue));
  }
  return total / samples.length;
}

/**
 * Fits calibration parameters on the oldest 75% of chronologically ordered samples
 * and validates each market on the newest 25% holdout slice. Any market whose holdout
 * Log-Loss fails to improve over identity cleanly reverts to identity.
 */
export function fitCalibrationProfileWithHoldout(
  oneX2Samples: OneX2CalibrationSample[],
  binarySamplesMap: Map<MarketKey, BinaryCalibrationSample[]>,
  version = 'live_platt_odds_anchored_v2',
  regime: 'ODDS_ANCHORED' | 'STATS_ONLY' = 'ODDS_ANCHORED',
  holdoutFraction = 0.25
): CalibrationProfile {
  const nTotal = oneX2Samples.length;
  if (nTotal < 40) {
    return {
      version,
      fittedAt: new Date().toISOString(),
      sampleCount: nTotal,
      regime,
      oneX2: { invTemp: 1.0, biasH: 0.0, biasD: 0.0, biasA: 0.0, n: nTotal },
      binary: {},
    };
  }

  const minTrain = nTotal < 80 ? 28 : 60;
  const minVal = nTotal < 80 ? 12 : 20;
  const splitIdx = Math.max(minTrain, Math.min(nTotal - minVal, Math.floor(nTotal * (1 - holdoutFraction))));
  const oneX2Train = oneX2Samples.slice(0, splitIdx);
  const oneX2Val = oneX2Samples.slice(splitIdx);
  const candOneX2 = fitOneX2Calibration(oneX2Train, 25);
  const baseOneX2Loss = evalOneX2LogLoss(oneX2Val);
  const candOneX2Loss = evalOneX2LogLoss(oneX2Val, candOneX2);
  const acceptedOneX2: OneX2CalibrationParams =
    candOneX2Loss < baseOneX2Loss - 5e-4
      ? { ...candOneX2, n: nTotal }
      : { invTemp: 1.0, biasH: 0.0, biasD: 0.0, biasA: 0.0, n: nTotal };

  const binary: Partial<Record<MarketKey, BinaryPlattParams>> = {};
  const targetKeys: MarketKey[] = [
    'OVER_15',
    'OVER_25',
    'OVER_35',
    'BTTS_YES',
    'DOUBLE_CHANCE_1X',
    'DOUBLE_CHANCE_X2',
    'HOME_UNDER_25',
    'AWAY_UNDER_25',
    'HOME_WIN',
    'AWAY_WIN',
  ];

  for (const mk of targetKeys) {
    const list = binarySamplesMap.get(mk) || [];
    if (list.length < 40) {
      binary[mk] = { slope: 1.0, intercept: 0.0, n: list.length };
      continue;
    }
    const mkMinTrain = list.length < 80 ? 28 : 60;
    const mkMinVal = list.length < 80 ? 12 : 20;
    const mkSplit = Math.max(
      mkMinTrain,
      Math.min(list.length - mkMinVal, Math.floor(list.length * (1 - holdoutFraction)))
    );
    const train = list.slice(0, mkSplit);
    const val = list.slice(mkSplit);
    const cand = fitBinaryPlatt(train, 25);
    const baseLoss = evalBinaryLogLoss(val);
    const candLoss = evalBinaryLogLoss(val, cand);
    binary[mk] =
      candLoss < baseLoss - 5e-4
        ? { ...cand, n: list.length }
        : { slope: 1.0, intercept: 0.0, n: list.length };
  }

  return {
    version,
    fittedAt: new Date().toISOString(),
    sampleCount: nTotal,
    regime,
    oneX2: acceptedOneX2,
    binary,
  };
}

export function applyCalibrationToOneX2(
  pHome: number,
  pDraw: number,
  pAway: number,
  profile?: CalibrationProfile | null
): { homeWinProb: number; drawProb: number; awayWinProb: number } {
  const sum = (pHome + pDraw + pAway) || 1;
  const nH = clampProb(pHome / sum);
  const nD = clampProb(pDraw / sum);
  const nA = clampProb(pAway / sum);

  if (!profile?.oneX2) {
    return { homeWinProb: nH, drawProb: nD, awayWinProb: nA };
  }

  const { invTemp, biasH, biasD, biasA } = profile.oneX2;
  if (
    Math.abs(invTemp - 1) < 1e-4 &&
    Math.abs(biasH) < 1e-4 &&
    Math.abs(biasD) < 1e-4 &&
    Math.abs(biasA) < 1e-4
  ) {
    return { homeWinProb: nH, drawProb: nD, awayWinProb: nA };
  }

  const zH = invTemp * Math.log(nH) + biasH;
  const zD = invTemp * Math.log(nD) + biasD;
  const zA = invTemp * Math.log(nA) + biasA;
  const maxZ = Math.max(zH, zD, zA);
  const eH = Math.exp(zH - maxZ);
  const eD = Math.exp(zD - maxZ);
  const eA = Math.exp(zA - maxZ);
  const denom = eH + eD + eA || 1;

  return {
    homeWinProb: eH / denom,
    drawProb: eD / denom,
    awayWinProb: eA / denom,
  };
}

export function applyPlattCalibration(
  rawProb: number,
  marketKey: MarketKey,
  profile?: CalibrationProfile | null,
  /** #5: league tier — uses the tier×market cell when it exists, else global. */
  tier?: string | null
): number {
  const p = clampProb(rawProb);
  // #5: per-tier × market Platt with shrinkage to the global profile.
  const tierParams =
    tier && profile?.tierMarket ? profile.tierMarket[`${tier}::${marketKey}`] : undefined;
  const params = tierParams ?? profile?.binary?.[marketKey];
  if (!params) return p;
  if (Math.abs(params.slope - 1) < 1e-4 && Math.abs(params.intercept) < 1e-4) {
    return p;
  }
  const cal = sigmoid(params.slope * logit(p) + params.intercept);
  return Math.max(0.01, Math.min(0.99, cal));
}

/**
 * #5 — fit a per-tier × market Platt cell, shrunk toward the global fit.
 * Returns null when the cell has < 150 samples (fall back to global).
 * Shrinkage weight n / (n + 150) on slope/intercept toward the global params.
 */
export function fitTierMarketPlatt(
  samples: BinaryCalibrationSample[],
  globalParams: BinaryPlattParams | undefined,
  minSamples = 150
): BinaryPlattParams | null {
  const n = samples.length;
  if (n < minSamples) return null;
  const cell = fitBinaryPlatt(samples, minSamples);
  if (!globalParams) return cell;
  const w = n / (n + 150);
  return {
    slope: Number((w * cell.slope + (1 - w) * globalParams.slope).toFixed(4)),
    intercept: Number((w * cell.intercept + (1 - w) * globalParams.intercept).toFixed(4)),
    n,
  };
}
