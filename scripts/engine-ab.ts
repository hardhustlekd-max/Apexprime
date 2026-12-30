/**
 * engine-ab.ts — leak-free walk-forward A/B harness for the prediction
 * engine (PREDICTION_ENGINE_ANALYSIS §7).
 *
 * Why synthetic? The committed production DB holds 6 historical matches,
 * so the production walk-forward backtest reports 0 evaluated matches.
 * Until a real historical universe is hydrated, tuning is measured on a
 * SEEDED synthetic universe generated from an INDEPENDENT ground-truth
 * model (fixed team attack/defence strengths, home advantage, shared-tempo
 * overdispersion, Dixon–Coles rho -0.08) — never from ApexEngine itself.
 * The engine only ever sees matches strictly before each eval date.
 *
 * Market odds are simulated as a soft book: true (generator) probabilities
 * + log-odds noise, 6% overround; closing odds use smaller noise + 4%
 * overround. The engine is therefore measured against a book that is
 * usually right but sometimes wrong — the regime where a stats edge can
 * exist at all.
 *
 * Tuning hold-out: the last 3 months of the eval span. Grid searches below
 * only ever look at the tuning span; the chosen config is reported on the
 * hold-out separately. If hold-out RPS/log-loss does not improve, the
 * change is overfitting.
 *
 * Thin-data A/B (Fix 5 / Fix 6, skipped matches): runThinDataAB truncates
 * both teams of each eval fixture to their most recent 2–5 matches and
 * compares predictions with and without extra shrinkage toward the league
 * average, plus the 4–5/4–5 no-odds band the softened gate would newly
 * admit. See that function's header for the design and caveats.
 *
 * Usage: npx tsx scripts/engine-ab.ts [evalMatches] [outJsonPath]
 */
import { ApexEngine } from '../src/core/poisson.js';
import { DEFAULT_ENGINE_SETTINGS, EngineSettings, HistoricalMatch, ScrapedMarketOdds } from '../src/core/types.js';
import { computeRankedProbabilityScore } from '../src/core/leagueVolatility.js';
import { powerDevig3Way, shinDevig3Way } from '../src/core/oddsMath.js';
import { evaluateMarketOutcome } from '../src/core/marketEvaluator.js';
import * as fs from 'node:fs';

// ---------- seeded RNG ----------
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randn(rng: () => number): number {
  const u1 = Math.max(1e-9, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}
function poissonSample(lam: number, rng: () => number): number {
  const l = Math.max(0.01, lam);
  const L = Math.exp(-l);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= Math.max(1e-12, rng());
  } while (p > L && k < 15);
  return k - 1;
}
function gammaSample(mean: number, sigma: number, rng: () => number): number {
  // Gamma with given mean/std via Marsaglia-Tsang (shape >= 1 path; sigma small here).
  const shape = (mean * mean) / (sigma * sigma);
  const scale = (sigma * sigma) / mean;
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let attempt = 0; attempt < 16; attempt++) {
    const x = randn(rng);
    const vBase = 1 + c * x;
    if (vBase <= 0) continue;
    const v = vBase * vBase * vBase;
    const u = Math.max(1e-9, rng());
    if (u < 1 - 0.0331 * x * x * x * x) return Math.max(0.05, d * v * scale);
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return Math.max(0.05, d * v * scale);
  }
  return mean;
}

// ---------- ground-truth generator ----------
interface TrueTeam {
  name: string;
  att: number;
  def: number;
}
const RHO_TRUE = -0.08;
const HOME_LOG = 0.27;
const BASE_GOALS = 1.35;

function dcTau(h: number, a: number, lam: number, mu: number): number {
  if (h === 0 && a === 0) return Math.max(0.01, 1 - lam * mu * RHO_TRUE);
  if (h === 0 && a === 1) return Math.max(0.01, 1 + lam * RHO_TRUE);
  if (h === 1 && a === 0) return Math.max(0.01, 1 + mu * RHO_TRUE);
  if (h === 1 && a === 1) return Math.max(0.01, 1 - RHO_TRUE);
  return 1;
}

/** True 1X2 / totals / BTTS probabilities from the generator's DC matrix. */
function trueProbs(lam: number, mu: number) {
  let pH = 0, pD = 0, pA = 0, o15 = 0, o25 = 0, o35 = 0, btts = 0, tot = 0;
  for (let h = 0; h <= 8; h++) {
    for (let a = 0; a <= 8; a++) {
      const p =
        (Math.pow(lam, h) * Math.exp(-lam)) / fact(h) *
        ((Math.pow(mu, a) * Math.exp(-mu)) / fact(a)) *
        dcTau(h, a, lam, mu);
      tot += p;
      if (h > a) pH += p; else if (h === a) pD += p; else pA += p;
      if (h + a >= 2) o15 += p;
      if (h + a >= 3) o25 += p;
      if (h + a >= 4) o35 += p;
      if (h > 0 && a > 0) btts += p;
    }
  }
  return { pH: pH / tot, pD: pD / tot, pA: pA / tot, o15: o15 / tot, o25: o25 / tot, o35: o35 / tot, btts: btts / tot };
}
function fact(n: number): number {
  let f = 1;
  for (let i = 2; i <= n; i++) f *= i;
  return f;
}

interface GenMatch extends HistoricalMatch {
  trueLam: number;
  trueMu: number;
  true: ReturnType<typeof trueProbs>;
}

function generateUniverse(): GenMatch[] {
  const rng = mulberry32(20261230);
  const leagues = [
    { div: 'E0', name: 'Premier League', teams: 20 },
    { div: 'E3', name: 'League One', teams: 20 },
  ];
  const out: GenMatch[] = [];
  for (const lg of leagues) {
    const teams: TrueTeam[] = Array.from({ length: lg.teams }, (_, i) => ({
      name: `${lg.name} Team ${String.fromCharCode(65 + (i % 26))}${i >= 26 ? i : ''}`,
      att: randn(rng) * 0.28,
      def: randn(rng) * 0.28,
    }));
    // Season 2 strengths regress 30% to the mean (as the engine now assumes).
    const teams2 = teams.map((t) => ({
      name: t.name,
      att: t.att * 0.7 + randn(rng) * 0.15,
      def: t.def * 0.7 + randn(rng) * 0.15,
    }));
    const seasons = [
      { season: '2024/2025', start: new Date('2024-08-10T15:00:00Z'), teams },
      { season: '2025/2026', start: new Date('2025-08-09T15:00:00Z'), teams: teams2 },
    ];
    for (const s of seasons) {
      const teamList = s.teams;
      // Round-robin: each pair meets twice (home/away), spread over ~38 rounds.
      const fixtures: Array<{ h: TrueTeam; a: TrueTeam }> = [];
      for (let i = 0; i < teamList.length; i++) {
        for (let j = 0; j < teamList.length; j++) {
          if (i !== j) fixtures.push({ h: teamList[i], a: teamList[j] });
        }
      }
      // Shuffle deterministically, then date by round.
      for (let i = fixtures.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [fixtures[i], fixtures[j]] = [fixtures[j], fixtures[i]];
      }
      fixtures.forEach((fx, k) => {
        const date = new Date(s.start.getTime() + Math.floor(k / 10) * 7 * 86400000 + (k % 10) * 3600000);
        const lam = Math.exp(Math.log(BASE_GOALS) + fx.h.att + fx.a.def + HOME_LOG);
        const mu = Math.exp(Math.log(BASE_GOALS) + fx.a.att + fx.h.def);
        const tempo = gammaSample(1, 0.13, rng);
        const hg = poissonSample(lam * tempo, rng);
        const ag = poissonSample(mu * tempo, rng);
        const dateStr = date.toISOString().slice(0, 10);
        const hasShots = rng() < 0.6;
        out.push({
          id: `syn_${lg.div}_${s.season}_${k}`,
          div: lg.div,
          season: s.season,
          matchDate: dateStr,
          homeTeam: fx.h.name,
          awayTeam: fx.a.name,
          fthg: hg,
          ftag: ag,
          ftr: hg > ag ? 'H' : hg < ag ? 'A' : 'D',
          leagueName: lg.name,
          trueLam: lam,
          trueMu: mu,
          true: trueProbs(lam, mu),
          ...(hasShots
            ? {
                hs: 8 + poissonSample(5, rng),
                asShots: 8 + poissonSample(5, rng),
                hst: 2 + poissonSample(3, rng),
                ast: 2 + poissonSample(3, rng),
                cornersHome: poissonSample(5, rng),
                cornersAway: poissonSample(5, rng),
              }
            : {}),
        });
      });
    }
  }
  return out.sort((a, b) => a.matchDate.localeCompare(b.matchDate));
}

// ---------- simulated book ----------
function oddsFromProbs(probs: number[], rng: () => number, noiseSd: number, overround: number): number[] {
  const noisy = probs.map((p) => {
    const z = Math.log(p / (1 - p)) + randn(rng) * noiseSd;
    return 1 / (1 + Math.exp(-z));
  });
  const s = noisy.reduce((a, b) => a + b, 0) * overround;
  return noisy.map((p) => Number((s / p).toFixed(2)));
}

function marketOddsFor(m: GenMatch, rng: () => number): { open: ScrapedMarketOdds; close: ScrapedMarketOdds } {
  const t = m.true;
  const [hO, dO, aO] = oddsFromProbs([t.pH, t.pD, t.pA], rng, 0.08, 1.06);
  const [o25, u25] = oddsFromProbs([t.o25, 1 - t.o25], rng, 0.08, 1.06);
  const [o15, u15] = oddsFromProbs([t.o15, 1 - t.o15], rng, 0.08, 1.06);
  const [o35, u35] = oddsFromProbs([t.o35, 1 - t.o35], rng, 0.08, 1.06);
  const [bY, bN] = oddsFromProbs([t.btts, 1 - t.btts], rng, 0.08, 1.06);
  const [chO, cdO, caO] = oddsFromProbs([t.pH, t.pD, t.pA], rng, 0.03, 1.04);
  const [co25, cu25] = oddsFromProbs([t.o25, 1 - t.o25], rng, 0.03, 1.04);
  const [cbY, cbN] = oddsFromProbs([t.btts, 1 - t.btts], rng, 0.03, 1.04);
  const base: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: `${m.matchDate}T10:00:00Z`,
    oddsCapturedAt: `${m.matchDate}T10:00:00Z`,
    homeOdds: hO, drawOdds: dO, awayOdds: aO,
    over25Odds: o25, under25Odds: u25, over15Odds: o15, under15Odds: u15,
    over35Odds: o35, under35Odds: u35, bttsYesOdds: bY, bttsNoOdds: bN,
    openingHomeOdds: hO, openingDrawOdds: dO, openingAwayOdds: aO, openingOver25Odds: o25,
    marketOddsByKey: { HOME_WIN: hO, DRAW: dO, AWAY_WIN: aO, OVER_25: o25, UNDER_25: u25, OVER_15: o15, UNDER_15: u15, OVER_35: o35, UNDER_35: u35, BTTS_YES: bY, BTTS_NO: bN },
  };
  const close: ScrapedMarketOdds = {
    ...base,
    homeOdds: chO, drawOdds: cdO, awayOdds: caO, over25Odds: co25, under25Odds: cu25, bttsYesOdds: cbY, bttsNoOdds: cbN,
    marketOddsByKey: { HOME_WIN: chO, DRAW: cdO, AWAY_WIN: caO, OVER_25: co25, UNDER_25: cu25, BTTS_YES: cbY, BTTS_NO: cbN },
  };
  return { open: base, close };
}

// ---------- evaluation ----------
interface VariantResult {
  variant: string;
  n: number;
  rps: number;
  logLoss: number;
  brier: number;
  ece: number;
  statsRps: number;
  statsLogLoss: number;
  bestValueCount: number;
  bestValueRoiPct: number;
  bestValueClvBeatRate: number;
  blendedEvRoiPct: number;
  blendedEvCount: number;
  globalEvRoiPct: number;
  globalEvCount: number;
  holdout?: { n: number; rps: number; logLoss: number; bestValueRoiPct: number; bestValueCount: number };
  tuning?: { n: number; rps: number; logLoss: number };
}

function ece1x2(samples: Array<{ pH: number; pD: number; pA: number; actual: 'H' | 'D' | 'A' }>): number {
  const bins = Array.from({ length: 10 }, () => ({ n: 0, conf: 0, acc: 0 }));
  for (const s of samples) {
    const probs = [s.pH, s.pD, s.pA];
    const best = Math.max(...probs);
    const pick = probs.indexOf(best);
    const actualIdx = s.actual === 'H' ? 0 : s.actual === 'D' ? 1 : 2;
    const b = Math.min(9, Math.floor(best * 10));
    bins[b].n++;
    bins[b].conf += best;
    bins[b].acc += pick === actualIdx ? 1 : 0;
  }
  let e = 0;
  const n = samples.length || 1;
  for (const b of bins) if (b.n > 0) e += (b.n / n) * Math.abs(b.acc / b.n - b.conf / b.n);
  return Number(e.toFixed(4));
}

function runVariant(
  name: string,
  universe: GenMatch[],
  evalMatches: GenMatch[],
  settings: EngineSettings,
  holdoutStart: string
): VariantResult {
  const rng = mulberry32(777);
  const samples: Array<{ pH: number; pD: number; pA: number; actual: 'H' | 'D' | 'A' }> = [];
  const statsSamples: Array<{ pH: number; pD: number; pA: number; actual: 'H' | 'D' | 'A' }> = [];
  const holdoutSamples: Array<{ pH: number; pD: number; pA: number; actual: 'H' | 'D' | 'A' }> = [];
  const tuningSamples: Array<{ pH: number; pD: number; pA: number; actual: 'H' | 'D' | 'A' }> = [];
  let llSum = 0, brierSum = 0, sLlSum = 0;
  let bvCount = 0, bvProfit = 0, bvClvBeats = 0, bvClvN = 0;
  let blCount = 0, blProfit = 0;
  let glCount = 0, glProfit = 0;
  let hoBvCount = 0, hoBvProfit = 0;

  for (const m of evalMatches) {
    const prior = universe.filter((u) => u.matchDate < m.matchDate);
    const leagueHist = prior.filter((u) => u.div === m.div);
    const { open, close } = marketOddsFor(m, rng);
    const { prediction } = ApexEngine.predictMatch(
      m.homeTeam, m.awayTeam, leagueHist, settings, null, prior, undefined, null, undefined, open,
      { leagueId: m.div, leagueName: m.leagueName },
      null,
      { calibrationProfile: null, beforeDate: m.matchDate, excludeFixtureId: m.id }
    );
    const pSum = prediction.homeWinProb + prediction.drawProb + prediction.awayWinProb || 1;
    const pH = prediction.homeWinProb / pSum;
    const pD = prediction.drawProb / pSum;
    const pA = prediction.awayWinProb / pSum;
    const actual = m.ftr;
    const s = { pH, pD, pA, actual };
    samples.push(s);
    (m.matchDate >= holdoutStart ? holdoutSamples : tuningSamples).push(s);
    const pTrue = actual === 'H' ? pH : actual === 'D' ? pD : pA;
    llSum += -Math.log(Math.max(1e-6, pTrue));
    brierSum += (pH - (actual === 'H' ? 1 : 0)) ** 2 + (pD - (actual === 'D' ? 1 : 0)) ** 2 + (pA - (actual === 'A' ? 1 : 0)) ** 2;
    const spH = prediction.statsHomeWinProb ?? pH;
    const spD = prediction.statsDrawProb ?? pD;
    const spA = prediction.statsAwayWinProb ?? pA;
    const spSum = spH + spD + spA || 1;
    const qH = spH / spSum, qD = spD / spSum, qA = spA / spSum;
    statsSamples.push({ pH: qH, pD: qD, pA: qA, actual });
    const spTrue = actual === 'H' ? qH : actual === 'D' ? qD : qA;
    sLlSum += -Math.log(Math.max(1e-6, spTrue));

    // Value bets: stats-EV best value (production path) vs blended-EV counterfactual.
    const { bestValueBet } = ApexEngine.calculateMarkets(prediction, settings, m.homeTeam, m.awayTeam, open);
    const isHoldout = m.matchDate >= holdoutStart;
    if (bestValueBet) {
      const out = evaluateMarketOutcome(bestValueBet.key, m.fthg, m.ftag);
      if (out === 'WON' || out === 'LOST') {
        const profit = out === 'WON' ? (bestValueBet.marketOdds ?? 1) - 1 : -1;
        bvCount++;
        bvProfit += profit;
        if (isHoldout) { hoBvCount++; hoBvProfit += profit; }
        // CLV: did the taken odds beat the Shin closing fair odds?
        const closeOdds = close.marketOddsByKey?.[bestValueBet.key];
        if (closeOdds && closeOdds > 1.01 && (bestValueBet.marketOdds ?? 0) > 1.01) {
          bvClvN++;
          if ((bestValueBet.marketOdds ?? 0) > closeOdds) bvClvBeats++;
        }
      }
    }
    // #5 counterfactual: same stats-EV edges, but ONE global 0.03 x V_L
    // threshold instead of per-market-family thresholds.
    {
      const vL = prediction.volatilityContext?.volatilityCoefficient ?? 1.0;
      const globalMinEv = 0.03 * vL;
      const mkts = ApexEngine.calculateMarkets(prediction, settings, m.homeTeam, m.awayTeam, open).markets;
      let bestG: { key: string; odds: number; ev: number } | undefined;
      const EXCLUDED = new Set(['DOUBLE_CHANCE_12', 'DNB_HOME', 'DNB_AWAY', 'UNDER_45', 'OVER_45', 'HOME_UNDER_25', 'AWAY_UNDER_25', 'HOME_OVER_25', 'AWAY_OVER_25', 'HANDICAP_HOME_MINUS_1', 'HANDICAP_AWAY_MINUS_1']);
      for (const mk of mkts) {
        if (!mk.marketOdds || mk.marketOdds <= 1.01 || (mk.evEdge ?? -1) < globalMinEv || EXCLUDED.has(mk.key)) continue;
        if (!bestG || (mk.evEdge ?? 0) > bestG.ev) bestG = { key: mk.key, odds: mk.marketOdds, ev: mk.evEdge ?? 0 };
      }
      if (bestG) {
        const out = evaluateMarketOutcome(bestG.key, m.fthg, m.ftag);
        if (out === 'WON' || out === 'LOST') {
          glCount++;
          glProfit += out === 'WON' ? bestG.odds - 1 : -1;
        }
      }
    }
    // Blended-EV counterfactual: best EV computed from headline probs ONLY
    // (no stats-EV filter) — the old way of picking value bets.
    let bestBlended: { key: string; odds: number; ev: number } | undefined;
    const markets = ApexEngine.calculateMarkets(prediction, settings, m.homeTeam, m.awayTeam, open).markets;
    for (const mk of markets) {
      if (!mk.marketOdds || mk.marketOdds <= 1.01) continue;
      const evBlended = mk.probability * mk.marketOdds - 1;
      if (evBlended >= 0.03 && (!bestBlended || evBlended > bestBlended.ev)) {
        bestBlended = { key: mk.key, odds: mk.marketOdds, ev: evBlended };
      }
    }
    if (bestBlended) {
      const out = evaluateMarketOutcome(bestBlended.key, m.fthg, m.ftag);
      if (out === 'WON' || out === 'LOST') {
        blCount++;
        blProfit += out === 'WON' ? bestBlended.odds - 1 : -1;
      }
    }
  }

  const n = samples.length || 1;
  const rps = computeRankedProbabilityScore(samples.map((s) => ({ leagueId: 'x', leagueName: 'x', actual: s.actual, pHome: s.pH, pDraw: s.pD, pAway: s.pA })));
  const statsRps = computeRankedProbabilityScore(statsSamples.map((s) => ({ leagueId: 'x', leagueName: 'x', actual: s.actual, pHome: s.pH, pDraw: s.pD, pAway: s.pA })));
  const holdoutRps = holdoutSamples.length > 0
    ? computeRankedProbabilityScore(holdoutSamples.map((s) => ({ leagueId: 'x', leagueName: 'x', actual: s.actual, pHome: s.pH, pDraw: s.pD, pAway: s.pA })))
    : 0;
  const holdoutLl = holdoutSamples.length > 0
    ? holdoutSamples.reduce((sum, s) => sum - Math.log(Math.max(1e-6, s.actual === 'H' ? s.pH : s.actual === 'D' ? s.pD : s.pA)), 0) / holdoutSamples.length
    : 0;
  const tuningRps = tuningSamples.length > 0
    ? computeRankedProbabilityScore(tuningSamples.map((s) => ({ leagueId: 'x', leagueName: 'x', actual: s.actual, pHome: s.pH, pDraw: s.pD, pAway: s.pA })))
    : 0;
  const tuningLl = tuningSamples.length > 0
    ? tuningSamples.reduce((sum, s) => sum - Math.log(Math.max(1e-6, s.actual === 'H' ? s.pH : s.actual === 'D' ? s.pD : s.pA)), 0) / tuningSamples.length
    : 0;

  return {
    variant: name,
    n: samples.length,
    rps,
    logLoss: Number((llSum / n).toFixed(4)),
    brier: Number((brierSum / n).toFixed(4)),
    ece: ece1x2(samples),
    statsRps,
    statsLogLoss: Number((sLlSum / n).toFixed(4)),
    bestValueCount: bvCount,
    bestValueRoiPct: bvCount > 0 ? Number(((bvProfit / bvCount) * 100).toFixed(2)) : 0,
    bestValueClvBeatRate: bvClvN > 0 ? Number((bvClvBeats / bvClvN).toFixed(3)) : 0,
    blendedEvRoiPct: blCount > 0 ? Number(((blProfit / blCount) * 100).toFixed(2)) : 0,
    blendedEvCount: blCount,
    globalEvRoiPct: glCount > 0 ? Number(((glProfit / glCount) * 100).toFixed(2)) : 0,
    globalEvCount: glCount,
    holdout: { n: holdoutSamples.length, rps: holdoutRps, logLoss: Number(holdoutLl.toFixed(4)), bestValueRoiPct: hoBvCount > 0 ? Number(((hoBvProfit / hoBvCount) * 100).toFixed(2)) : 0, bestValueCount: hoBvCount },
    tuning: { n: tuningSamples.length, rps: tuningRps, logLoss: Number(tuningLl.toFixed(4)) },
  };
}

/** #6: Shin vs power de-vigging, scored against actual outcomes. */
function runDevigComparison(universe: GenMatch[], evalMatches: GenMatch[]) {
  const rng = mulberry32(4242);
  let n = 0;
  let shinBrier = 0, powBrier = 0, shinLl = 0, powLl = 0;
  let shinLongBrier = 0, powLongBrier = 0, longN = 0;
  for (const m of evalMatches) {
    const { open } = marketOddsFor(m, rng);
    const [sh, sd, sa] = shinDevig3Way(open.homeOdds, open.drawOdds, open.awayOdds);
    const [ph, pd, pa] = powerDevig3Way(open.homeOdds, open.drawOdds, open.awayOdds);
    if (!sh || !ph) continue;
    n++;
    const y = [m.ftr === 'H' ? 1 : 0, m.ftr === 'D' ? 1 : 0, m.ftr === 'A' ? 1 : 0];
    const sp = [sh, sd, sa], pp = [ph, pd, pa];
    shinBrier += sp.reduce((s, p, i) => s + (p - y[i]) ** 2, 0);
    powBrier += pp.reduce((s, p, i) => s + (p - y[i]) ** 2, 0);
    shinLl += -Math.log(Math.max(1e-6, sp[y.indexOf(1)]));
    powLl += -Math.log(Math.max(1e-6, pp[y.indexOf(1)]));
    // Longshot slice: matches where the longest odds are >= 4.00.
    if (Math.max(open.homeOdds ?? 0, open.drawOdds ?? 0, open.awayOdds ?? 0) >= 4) {
      longN++;
      shinLongBrier += sp.reduce((s, p, i) => s + (p - y[i]) ** 2, 0);
      powLongBrier += pp.reduce((s, p, i) => s + (p - y[i]) ** 2, 0);
    }
  }
  console.log(`DEVIG Shin vs power (n=${n}): Brier Shin=${(shinBrier / n).toFixed(4)} power=${(powBrier / n).toFixed(4)} | log-loss Shin=${(shinLl / n).toFixed(4)} power=${(powLl / n).toFixed(4)} | longshot Brier (n=${longN}) Shin=${longN ? (shinLongBrier / longN).toFixed(4) : '-'} power=${longN ? (powLongBrier / longN).toFixed(4) : '-'}`);
  return { n, shinBrier: shinBrier / n, powBrier: powBrier / n, shinLl: shinLl / n, powLl: powLl / n, longN, shinLongBrier: longN ? shinLongBrier / longN : 0, powLongBrier: longN ? powLongBrier / longN : 0 };
}

/**
 * Fix 5 / Fix 6 (skipped matches) — thin-data A/B.
 *
 * The production gate is a depth gate: teams with 2–5 matches of history
 * score 0.55–0.67 and are skipped unless odds/H2H/tactical context fills
 * the gap. This section measures, on the SAME seeded synthetic universe
 * (independent ground truth, leak-free causal priors), what happens if
 * those fixtures are predicted anyway:
 *
 *  - Thin prior: for each eval fixture, both teams are truncated to
 *    their most recent K matches (K cycles deterministically 2..5),
 *    every older match involving them is dropped — i.e. the DB only
 *    holds K matches for that team. All other teams keep full history,
 *    so the league baseline stays intact (it loses only the dropped
 *    thin-team matches, noted, not hidden).
 *  - Fix 6: T0 = engine as-is on the thin prior; T1 = T1 + extra
 *    shrinkage of attack/defence strengths toward the league average
 *    (thinDataShrinkage = (6 − minDepth) × 0.1), LOW-capped conviction
 *    and the doubled EV bar for a pick (the shipped calculateMarkets
 *    behaviour — the prediction carries thinDataShrunk, so the pick
 *    gating is measured, not assumed).
 *  - Fix 5: the 4–5/4–5 band with NO odds is the only pair the softened
 *    band (0.22 instead of 0.20) newly admits (0.67 → 0.71; with odds
 *    it already scores 0.80). So the Fix 5 comparison is that band,
 *    with odds (already eligible today, T0) vs without odds (newly
 *    admitted, stats-only): if the no-odds predictions are materially
 *    worse on RPS/log-loss, the softening is not supported.
 *  - No old-eligible no-odds baseline exists inside the thin set (with
 *    depths ≤ 5 and no odds, the old bands top out at 0.67), so the
 *    with-odds same-band comparison above is the honest control.
 *
 * All numbers here are SYNTHETIC (seeded generator, soft book) — the
 * local production DB has 6 historical matches and the production
 * walk-forward returns 0 evaluated matches. Treat RPS differences
 * < ~0.005 and ROI differences < ~10pp at these n as noise.
 */
function gateBand(depth: number, fix5: boolean): number {
  if (depth >= 6) return 0.25;
  if (fix5 && depth >= 4) return 0.22;
  if (depth >= 3) return 0.2;
  return 0.14; // valid (depth >= 2)
}

function gateScore(depthH: number, depthA: number, hasOdds: boolean, fix5: boolean): number {
  return Number((0.15 + gateBand(depthH, fix5) + gateBand(depthA, fix5) + 0.12 + (hasOdds ? 0.13 : 0)).toFixed(2));
}

function buildThinPrior(
  prior: GenMatch[],
  homeTeam: string,
  awayTeam: string,
  homeK: number,
  awayK: number
): GenMatch[] {
  const homeRecent = new Set(
    prior.filter((m) => m.homeTeam === homeTeam || m.awayTeam === homeTeam).slice(-homeK)
  );
  const awayRecent = new Set(
    prior.filter((m) => m.homeTeam === awayTeam || m.awayTeam === awayTeam).slice(-awayK)
  );
  return prior.filter((m) => {
    const involvesHome = m.homeTeam === homeTeam || m.awayTeam === homeTeam;
    const involvesAway = m.homeTeam === awayTeam || m.awayTeam === awayTeam;
    if (involvesHome && !homeRecent.has(m)) return false;
    if (involvesAway && !awayRecent.has(m)) return false;
    return true;
  });
}

interface ThinBucket {
  samples: Array<{ pH: number; pD: number; pA: number; actual: 'H' | 'D' | 'A' }>;
  holdoutSamples: Array<{ pH: number; pD: number; pA: number; actual: 'H' | 'D' | 'A' }>;
  bvCount: number;
  bvProfit: number;
  hoBvCount: number;
  hoBvProfit: number;
}

function thinBucketSummary(name: string, b: ThinBucket) {
  const n = b.samples.length || 1;
  const ll = b.samples.reduce(
    (s, x) => s - Math.log(Math.max(1e-6, x.actual === 'H' ? x.pH : x.actual === 'D' ? x.pD : x.pA)),
    0
  ) / n;
  const rps = computeRankedProbabilityScore(
    b.samples.map((s) => ({ leagueId: 'x', leagueName: 'x', actual: s.actual, pHome: s.pH, pDraw: s.pD, pAway: s.pA }))
  );
  const hoN = b.holdoutSamples.length || 1;
  const hoLl = b.holdoutSamples.reduce(
    (s, x) => s - Math.log(Math.max(1e-6, x.actual === 'H' ? x.pH : x.actual === 'D' ? x.pD : x.pA)),
    0
  ) / hoN;
  const hoRps = computeRankedProbabilityScore(
    b.holdoutSamples.map((s) => ({ leagueId: 'x', leagueName: 'x', actual: s.actual, pHome: s.pH, pDraw: s.pD, pAway: s.pA }))
  );
  return {
    variant: name,
    n: b.samples.length,
    rps,
    logLoss: Number(ll.toFixed(4)),
    bestValueCount: b.bvCount,
    bestValueRoiPct: b.bvCount > 0 ? Number(((b.bvProfit / b.bvCount) * 100).toFixed(2)) : 0,
    holdout: {
      n: b.holdoutSamples.length,
      rps: hoRps,
      logLoss: Number(hoLl.toFixed(4)),
      bestValueRoiPct: b.hoBvCount > 0 ? Number(((b.hoBvProfit / b.hoBvCount) * 100).toFixed(2)) : 0,
      bestValueCount: b.hoBvCount,
    },
  };
}

function runThinDataAB(
  universe: GenMatch[],
  evalMatches: GenMatch[],
  settings: EngineSettings,
  holdoutStart: string
) {
  const rng = mulberry32(777);
  const mkBucket = (): ThinBucket => ({ samples: [], holdoutSamples: [], bvCount: 0, bvProfit: 0, hoBvCount: 0, hoBvProfit: 0 });
  const t0 = mkBucket();
  const t1 = mkBucket();
  const f5withOdds = mkBucket();
  const f5noOdds = mkBucket();
  let newlyIncludedFix5 = 0;

  for (let k = 0; k < evalMatches.length; k++) {
    const m = evalMatches[k];
    const homeK = 2 + (k % 4);
    const awayK = 2 + ((k + 1) % 4);
    const prior = universe.filter((u) => u.matchDate < m.matchDate);
    const thinPrior = buildThinPrior(prior, m.homeTeam, m.awayTeam, homeK, awayK);
    const thinLeagueHist = thinPrior.filter((u) => u.div === m.div);
    const depthH = thinPrior.filter((u) => u.homeTeam === m.homeTeam || u.awayTeam === m.homeTeam).length;
    const depthA = thinPrior.filter((u) => u.homeTeam === m.awayTeam || u.awayTeam === m.awayTeam).length;
    const minDepth = Math.min(depthH, depthA);
    const isHoldout = m.matchDate >= holdoutStart;
    const { open } = marketOddsFor(m, rng);
    const opts = { calibrationProfile: null, beforeDate: m.matchDate, excludeFixtureId: m.id };

    const pushSample = (
      b: ThinBucket,
      pred: { homeWinProb: number; drawProb: number; awayWinProb: number },
      bestValueBet?: { key: string; marketOdds?: number }
    ) => {
      const pSum = pred.homeWinProb + pred.drawProb + pred.awayWinProb || 1;
      const s = {
        pH: pred.homeWinProb / pSum,
        pD: pred.drawProb / pSum,
        pA: pred.awayWinProb / pSum,
        actual: m.ftr,
      };
      b.samples.push(s);
      if (isHoldout) b.holdoutSamples.push(s);
      if (bestValueBet) {
        const out = evaluateMarketOutcome(bestValueBet.key, m.fthg, m.ftag);
        if (out === 'WON' || out === 'LOST') {
          const profit = out === 'WON' ? (bestValueBet.marketOdds ?? 1) - 1 : -1;
          b.bvCount++;
          b.bvProfit += profit;
          if (isHoldout) {
            b.hoBvCount++;
            b.hoBvProfit += profit;
          }
        }
      }
    };

    // Fix 6, T0: thin prior, engine as-is, with odds.
    const { prediction: pred0 } = ApexEngine.predictMatch(
      m.homeTeam, m.awayTeam, thinLeagueHist, settings, null, thinPrior, undefined, null, undefined, open,
      { leagueId: m.div, leagueName: m.leagueName }, null, opts
    );
    const bv0 = ApexEngine.calculateMarkets(pred0, settings, m.homeTeam, m.awayTeam, open).bestValueBet;
    pushSample(t0, pred0, bv0);

    // Fix 6, T1: thin prior + extra shrinkage toward the league average.
    const shrink = (6 - Math.min(5, Math.max(2, minDepth))) * 0.1;
    const { prediction: pred1 } = ApexEngine.predictMatch(
      m.homeTeam, m.awayTeam, thinLeagueHist, settings, null, thinPrior, undefined, null, undefined, open,
      { leagueId: m.div, leagueName: m.leagueName }, null, { ...opts, thinDataShrinkage: shrink }
    );
    const mkts1 = ApexEngine.calculateMarkets(pred1, settings, m.homeTeam, m.awayTeam, open);
    pushSample(t1, pred1, mkts1.bestValueBet);

    // Fix 5: the 4–5/4–5 band, no odds, is the only pair the softened
    // band newly admits (old 0.67 → new 0.71). Compare its stats-only
    // predictions against the same band with odds (already eligible).
    const oldNoOdds = gateScore(depthH, depthA, false, false);
    const newNoOdds = gateScore(depthH, depthA, false, true);
    if (oldNoOdds < 0.7 && newNoOdds >= 0.7) {
      newlyIncludedFix5++;
      pushSample(f5withOdds, pred0, bv0);
      const { prediction: predNoOdds } = ApexEngine.predictMatch(
        m.homeTeam, m.awayTeam, thinLeagueHist, settings, null, thinPrior, undefined, null, undefined, undefined,
        { leagueId: m.div, leagueName: m.leagueName }, null, opts
      );
      pushSample(f5noOdds, predNoOdds);
    }
  }

  const out = {
    thinOverallT0_noShrinkage: thinBucketSummary('T0_thin_no_shrinkage', t0),
    thinOverallT1_withShrinkage: thinBucketSummary('T1_thin_with_shrinkage', t1),
    fix5_newlyIncluded_withOdds: thinBucketSummary('F5_band_4_5_with_odds', f5withOdds),
    fix5_newlyIncluded_noOdds: thinBucketSummary('F5_band_4_5_no_odds', f5noOdds),
    fix5_newlyIncludedCount: newlyIncludedFix5,
  };
  console.log(`THIN-DATA AB (synthetic, n=${evalMatches.length} eval, depths cycle 2..5):`);
  console.log(`  T0 thin, no shrinkage : n=${out.thinOverallT0_noShrinkage.n} RPS=${out.thinOverallT0_noShrinkage.rps} LL=${out.thinOverallT0_noShrinkage.logLoss} | BV n=${out.thinOverallT0_noShrinkage.bestValueCount} ROI=${out.thinOverallT0_noShrinkage.bestValueRoiPct}% | holdout RPS=${out.thinOverallT0_noShrinkage.holdout.rps} LL=${out.thinOverallT0_noShrinkage.holdout.logLoss}`);
  console.log(`  T1 thin, +shrinkage   : n=${out.thinOverallT1_withShrinkage.n} RPS=${out.thinOverallT1_withShrinkage.rps} LL=${out.thinOverallT1_withShrinkage.logLoss} | BV n=${out.thinOverallT1_withShrinkage.bestValueCount} ROI=${out.thinOverallT1_withShrinkage.bestValueRoiPct}% | holdout RPS=${out.thinOverallT1_withShrinkage.holdout.rps} LL=${out.thinOverallT1_withShrinkage.holdout.logLoss}`);
  console.log(`  Fix5 newly admitted (4-5/4-5, no odds) n=${newlyIncludedFix5}: with-odds RPS=${out.fix5_newlyIncluded_withOdds.rps} LL=${out.fix5_newlyIncluded_withOdds.logLoss} | no-odds RPS=${out.fix5_newlyIncluded_noOdds.rps} LL=${out.fix5_newlyIncluded_noOdds.logLoss} | holdout no-odds RPS=${out.fix5_newlyIncluded_noOdds.holdout.rps} LL=${out.fix5_newlyIncluded_noOdds.holdout.logLoss}`);
  return out;
}

function main() {
  const evalArg = Number(process.argv[2] || 120);
  const outPath = process.argv[3];
  const universe = generateUniverse();
  const sorted = universe.slice().sort((a, b) => a.matchDate.localeCompare(b.matchDate));
  const warmup = Math.floor(sorted.length * 0.45);
  const candidates = sorted.slice(warmup);
  const maxEval = Math.max(25, Math.min(400, evalArg));
  const stride = candidates.length / maxEval;
  const evalMatches: GenMatch[] = [];
  for (let k = 0; k < maxEval && Math.floor(k * stride) < candidates.length; k++) {
    evalMatches.push(candidates[Math.floor(k * stride)]);
  }
  const lastDate = evalMatches[evalMatches.length - 1].matchDate;
  const hd = new Date(`${lastDate}T12:00:00Z`);
  hd.setUTCMonth(hd.getUTCMonth() - 3);
  const holdoutStart = hd.toISOString().slice(0, 10);
  console.log(`Universe ${universe.length} matches (${sorted[0].matchDate}..${lastDate}); warmup ${warmup}; eval ${evalMatches.length}; holdout from ${holdoutStart}`);

  const base: EngineSettings = { ...DEFAULT_ENGINE_SETTINGS };
  const variants: Array<[string, EngineSettings]> = [
    ['A_old_blend_0.50', { ...base, marketBlendWeightOverride: 0.5 }],
    ['B_new_defaults', { ...base }],
    ['B_old_shot_weights', { ...base, useFittedShotWeights: false }],
    ['C_B_plus_MLE', { ...base, useMleLambda: true, mleBlendWeight: 0.5 }],
    ['D_blend_0.15', { ...base, marketBlendWeightOverride: 0.15 }],
    ['D_blend_0.40', { ...base, marketBlendWeightOverride: 0.4 }],
    ['E_eloK_16', { ...base, eloK: 16 }],
    ['E_eloK_36', { ...base, eloK: 36 }],
    ['F_halfLife_90d', { ...base, eloHalfLifeDays: 90 }],
    ['F_halfLife_365d', { ...base, eloHalfLifeDays: 365 }],
  ];
  const devig = runDevigComparison(universe, evalMatches);
  const results: VariantResult[] = [];
  for (const [name, settings] of variants) {
    const t0 = Date.now();
    const r = runVariant(name, universe, evalMatches, settings, holdoutStart);
    console.log(`${name}: n=${r.n} RPS=${r.rps} LL=${r.logLoss} Brier=${r.brier} ECE=${r.ece} statsRPS=${r.statsRps} statsLL=${r.statsLogLoss} | BV n=${r.bestValueCount} ROI=${r.bestValueRoiPct}% CLVbeat=${r.bestValueClvBeatRate} | blendedEV n=${r.blendedEvCount} ROI=${r.blendedEvRoiPct}% | globalEV n=${r.globalEvCount} ROI=${r.globalEvRoiPct}% | holdout RPS=${r.holdout?.rps} LL=${r.holdout?.logLoss} BV_ROI=${r.holdout?.bestValueRoiPct}% (n=${r.holdout?.bestValueCount}) [${((Date.now() - t0) / 1000).toFixed(0)}s]`);
    results.push(r);
  }
  // Fix 5 / Fix 6 thin-data A/B (synthetic; see runThinDataAB header).
  const thinDataAB = runThinDataAB(universe, evalMatches, base, holdoutStart);
  if (outPath) {
    fs.writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), universeMatches: universe.length, evalMatches: evalMatches.length, holdoutStart, devig, results, thinDataAB }, null, 2));
    console.log(`Wrote ${outPath}`);
  }
}

main();
