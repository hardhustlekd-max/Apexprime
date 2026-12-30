/**
 * dixonColesMle.ts — proper Dixon–Coles maximum-likelihood fitting (#2, #4).
 *
 * Two fitted pieces that the heuristic engine previously hard-coded:
 *
 * 1. `fitDixonColesMle` — Poisson GLM (log λ = attack_home + defence_away
 *    + home; log μ = attack_away + defence_home) fitted jointly by Adam
 *    gradient ascent on time-decayed historical scores, ridge-shrunk
 *    toward league means. This is the Dixon & Coles (1997) / Maher (1982)
 *    method. It runs as a PARALLEL lambda source: predictMatch blends it
 *    in log space only when `settings.useMleLambda` is set (A/B harness
 *    first). The heuristic stack stays the default and the fallback for
 *    leagues with < 30 matches. Rho is NOT re-fitted here — the existing
 *    per-league grid-MLE rho (leagueRules) is applied on the fitted λ/μ.
 *
 * 2. `fitShotThreatWeights` — OLS regression of goals on (shots on target,
 *    off-target shots, corners) on the historical universe, replacing the
 *    hard-coded 0.19–0.24 / 0.032 / 0.010 shot-threat weights (#4).
 *    Returns the defaults when < 30 matches carry shot telemetry.
 *    No shot data is ever invented: with no telemetry the weights are
 *    unused and the goals-based fallback applies.
 */
import type { HistoricalMatch } from './types.js';
import { SHOT_WEIGHT_DEFAULTS } from './engineTuning.js';

export interface DixonColesMleModel {
  attack: Map<string, number>;
  defence: Map<string, number>;
  /** Fitted home-advantage in log-goals. */
  homeAdvLog: number;
  leagueAvgGoals: number;
  nMatches: number;
  /** log λ / log μ for one fixture from the fitted parameters. */
  lambdaFor: (homeTeam: string, awayTeam: string) => { lambda: number; mu: number };
}

function teamKey(name: string): string {
  return name.toLowerCase().trim();
}

export function fitDixonColesMle(
  matches: HistoricalMatch[],
  opts?: {
    /** Time-decay half-life in days (default 180, Dixon–Coles ξ ≈ 0.005/day). */
    halfLifeDays?: number;
    /** Ridge strength toward league means (default 2.0). */
    ridge?: number;
    /** Adam iterations (default 250). */
    iterations?: number;
    /** Reference date for decay weights (default: latest match date). */
    referenceMs?: number;
  }
): DixonColesMleModel | null {
  const usable = (matches || []).filter(
    (m) => m.homeTeam && m.awayTeam && Number.isFinite(m.fthg) && Number.isFinite(m.ftag)
  );
  if (usable.length < 30) return null;

  const halfLife = opts?.halfLifeDays ?? 180;
  const ridge = opts?.ridge ?? 2.0;
  const iterations = opts?.iterations ?? 250;
  const refMs =
    opts?.referenceMs ??
    (Math.max(...usable.map((m) => Date.parse(m.matchDate) || 0), 0) || Date.now());

  const teams = new Map<string, number>();
  const idx = (name: string): number => {
    const k = teamKey(name);
    let i = teams.get(k);
    if (i === undefined) {
      i = teams.size;
      teams.set(k, i);
    }
    return i;
  };
  const rows = usable.map((m) => {
    const ageDays = Math.max(0, (refMs - (Date.parse(m.matchDate) || refMs)) / 86400000);
    return {
      h: idx(m.homeTeam),
      a: idx(m.awayTeam),
      yh: m.fthg,
      ya: m.ftag,
      w: Math.exp(-ageDays * Math.LN2 / halfLife),
    };
  });
  const t = teams.size;
  const totalGoals = usable.reduce((s, m) => s + m.fthg + m.ftag, 0);
  const leagueAvgGoals = totalGoals / (2 * usable.length);
  const logBase = Math.log(Math.max(0.5, leagueAvgGoals));

  // params: attack[t], defence[t], homeAdvLog. Init at league mean.
  const att = new Float64Array(t);
  const def = new Float64Array(t);
  let home = 0.27; // ~ log(1.52/1.22) home goal advantage
  const mAtt = new Float64Array(t);
  const vAtt = new Float64Array(t);
  const mDef = new Float64Array(t);
  const vDef = new Float64Array(t);
  let mHome = 0;
  let vHome = 0;
  const b1 = 0.9;
  const b2 = 0.999;
  const eps = 1e-8;
  const lr = 0.05;

  for (let iter = 1; iter <= iterations; iter++) {
    const gAtt = new Float64Array(t);
    const gDef = new Float64Array(t);
    let gHome = 0;
    for (const r of rows) {
      const lam = Math.exp(Math.max(-2, Math.min(2, logBase + att[r.h] + def[r.a] + home)));
      const mu = Math.exp(Math.max(-2, Math.min(2, logBase + att[r.a] + def[r.h])));
      const w = r.w;
      const dLam = (r.yh - lam) * w;
      const dMu = (r.ya - mu) * w;
      gAtt[r.h] += dLam;
      gDef[r.a] += dLam;
      gAtt[r.a] += dMu;
      gDef[r.h] += dMu;
      gHome += dLam;
    }
    // Ridge toward 0 (league mean) + Adam step. Centre attack/defence
    // every 50 iterations to keep the model identified (sum-to-zero).
    for (let i = 0; i < t; i++) {
      const ga = gAtt[i] / usable.length - ridge * att[i];
      const gd = gDef[i] / usable.length - ridge * def[i];
      mAtt[i] = b1 * mAtt[i] + (1 - b1) * ga;
      vAtt[i] = b2 * vAtt[i] + (1 - b2) * ga * ga;
      mDef[i] = b1 * mDef[i] + (1 - b1) * gd;
      vDef[i] = b2 * vDef[i] + (1 - b2) * gd * gd;
      const mHatA = mAtt[i] / (1 - Math.pow(b1, iter));
      const vHatA = vAtt[i] / (1 - Math.pow(b2, iter));
      const mHatD = mDef[i] / (1 - Math.pow(b1, iter));
      const vHatD = vDef[i] / (1 - Math.pow(b2, iter));
      att[i] += lr * mHatA / (Math.sqrt(vHatA) + eps);
      def[i] += lr * mHatD / (Math.sqrt(vHatD) + eps);
      att[i] = Math.max(-1.2, Math.min(1.2, att[i]));
      def[i] = Math.max(-1.2, Math.min(1.2, def[i]));
    }
    const gh = gHome / usable.length - ridge * 0.1 * home;
    mHome = b1 * mHome + (1 - b1) * gh;
    vHome = b2 * vHome + (1 - b2) * gh * gh;
    home += lr * (mHome / (1 - Math.pow(b1, iter))) / (Math.sqrt(vHome / (1 - Math.pow(b2, iter))) + eps);
    home = Math.max(-0.2, Math.min(0.8, home));
    if (iter % 50 === 0) {
      let ma = 0;
      let md = 0;
      for (let i = 0; i < t; i++) {
        ma += att[i];
        md += def[i];
      }
      ma /= t;
      md /= t;
      for (let i = 0; i < t; i++) {
        att[i] -= ma;
        def[i] -= md;
      }
    }
  }

  const attack = new Map<string, number>();
  const defence = new Map<string, number>();
  for (const [name, i] of teams) {
    attack.set(name, Number(att[i].toFixed(4)));
    defence.set(name, Number(def[i].toFixed(4)));
  }
  const lambdaFor = (homeTeam: string, awayTeam: string) => {
    const ah = attack.get(teamKey(homeTeam)) ?? 0;
    const da = defence.get(teamKey(awayTeam)) ?? 0;
    const aa = attack.get(teamKey(awayTeam)) ?? 0;
    const dh = defence.get(teamKey(homeTeam)) ?? 0;
    const lambda = Math.max(0.2, Math.min(4.5, Math.exp(logBase + ah + da + home)));
    const mu = Math.max(0.2, Math.min(4.5, Math.exp(logBase + aa + dh)));
    return { lambda, mu };
  };
  return { attack, defence, homeAdvLog: Number(home.toFixed(4)), leagueAvgGoals: Number(leagueAvgGoals.toFixed(3)), nMatches: usable.length, lambdaFor };
}

/** Memoised MLE fit, keyed by league + causal cutoff + universe fingerprint. */
const mleCache = new Map<string, DixonColesMleModel | null>();
export function fitDixonColesMleCached(
  matches: HistoricalMatch[],
  cacheKey: string,
  opts?: Parameters<typeof fitDixonColesMle>[1]
): DixonColesMleModel | null {
  const hit = mleCache.get(cacheKey);
  if (hit !== undefined) return hit;
  const model = fitDixonColesMle(matches, opts);
  if (mleCache.size > 64) mleCache.clear();
  mleCache.set(cacheKey, model);
  return model;
}

export interface ShotThreatWeights {
  sot: number;
  offTarget: number;
  corners: number;
  n: number;
  fitted: boolean;
}

/**
 * OLS regression of goals on (SoT, off-target shots, corners), fitted
 * THROUGH THE ORIGIN (no intercept — the engine's shot-threat formula has
 * none, so the weights transfer directly), ridge-regularised, solved by
 * 3x3 Gaussian elimination. Two rows per match (home attack, away attack).
 * Clamped to sane ranges. Returns the defaults when the weights are not
 * identified: < 30 telemetry rows, near-zero predictor variance (constant
 * shot counts cannot identify separate weights), or a fitted shot-threat
 * scale wildly off the goals scale.
 */
export function fitShotThreatWeights(matches: HistoricalMatch[]): ShotThreatWeights {
  const rows: Array<[number, number, number, number]> = [];
  for (const m of matches || []) {
    if (Number.isFinite(m.hst) && Number.isFinite(m.hs) && Number.isFinite(m.fthg)) {
      rows.push([m.hst!, Math.max(0, (m.hs ?? 0) - (m.hst ?? 0)), m.cornersHome ?? 0, m.fthg]);
    }
    if (Number.isFinite(m.ast) && Number.isFinite(m.asShots) && Number.isFinite(m.ftag)) {
      rows.push([m.ast!, Math.max(0, (m.asShots ?? 0) - (m.ast ?? 0)), m.cornersAway ?? 0, m.ftag]);
    }
  }
  const n = rows.length;
  if (n < 30) return { ...SHOT_WEIGHT_DEFAULTS, n, fitted: false };
  // Identification guard: each predictor needs real variation, otherwise
  // the separate weights are arbitrary (e.g. every match 12 shots / 5 SoT).
  for (let c = 0; c < 3; c++) {
    const mean = rows.reduce((s, r) => s + r[c], 0) / n;
    const sd = Math.sqrt(rows.reduce((s, r) => s + (r[c] - mean) ** 2, 0) / n);
    if (sd < 0.5) return { ...SHOT_WEIGHT_DEFAULTS, n, fitted: false };
  }
  // Design: [sot, off, corners] through the origin; ridge 1.0.
  const XtX: number[][] = Array.from({ length: 3 }, () => [0, 0, 0]);
  const Xty = [0, 0, 0];
  for (const [sot, off, cor, y] of rows) {
    const x = [sot, off, cor];
    for (let i = 0; i < 3; i++) {
      Xty[i] += x[i] * y;
      for (let j = 0; j < 3; j++) XtX[i][j] += x[i] * x[j];
    }
  }
  for (let i = 0; i < 3; i++) XtX[i][i] += 1.0;
  // Gaussian elimination.
  const A = XtX.map((r, i) => [...r, Xty[i]]);
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    [A[col], A[piv]] = [A[piv], A[col]];
    if (Math.abs(A[col][col]) < 1e-9) return { ...SHOT_WEIGHT_DEFAULTS, n, fitted: false };
    for (let r = col + 1; r < 3; r++) {
      const f = A[r][col] / A[col][col];
      for (let c = col; c < 4; c++) A[r][c] -= f * A[col][c];
    }
  }
  const beta = [0, 0, 0];
  for (let i = 2; i >= 0; i--) {
    let s = A[i][3];
    for (let j = i + 1; j < 3; j++) s -= A[i][j] * beta[j];
    beta[i] = s / A[i][i];
  }
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  const fitted = {
    sot: Number(clamp(beta[0], 0.1, 0.4).toFixed(3)),
    offTarget: Number(clamp(beta[1], 0.0, 0.08).toFixed(3)),
    corners: Number(clamp(beta[2], 0.0, 0.03).toFixed(3)),
    n,
    fitted: true,
  };
  // Scale sanity: fitted shot-threat must stay on the goals scale.
  const meanGoals = rows.reduce((s, r) => s + r[3], 0) / n;
  const meanThreat =
    rows.reduce((s, r) => s + r[0] * fitted.sot + r[1] * fitted.offTarget + r[2] * fitted.corners, 0) / n;
  if (meanGoals <= 0 || meanThreat / meanGoals < 0.7 || meanThreat / meanGoals > 1.4) {
    return { ...SHOT_WEIGHT_DEFAULTS, n, fitted: false };
  }
  return fitted;
}
