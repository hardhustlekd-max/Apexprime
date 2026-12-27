import test from 'node:test';
import assert from 'node:assert/strict';
import { ApexEngine } from './poisson.js';
import { HistoricalMatch } from './types.js';

function buildBalancedLeagueHistory(): HistoricalMatch[] {
  const teams = ['Alpha FC', 'Beta United', 'Gamma Town', 'Delta City', 'Epsilon Athletic', 'Zeta Rovers'];
  const matches: HistoricalMatch[] = [];
  let idx = 0;
  for (let round = 0; round < 8; round++) {
    for (let i = 0; i < teams.length; i++) {
      for (let j = i + 1; j < teams.length; j++) {
        idx++;
        const day = String((idx % 28) + 1).padStart(2, '0');
        const month = String(((Math.floor(idx / 28) % 6) + 1)).padStart(2, '0');
        // Realistic balanced football scorelines (~1.35 home / ~1.10 away, ~26% draws)
        const pattern = idx % 8;
        const [hs, as] =
          pattern === 0 ? [1, 1] :
          pattern === 1 ? [2, 1] :
          pattern === 2 ? [0, 0] :
          pattern === 3 ? [1, 0] :
          pattern === 4 ? [1, 2] :
          pattern === 5 ? [2, 0] :
          pattern === 6 ? [0, 1] :
          [2, 2];
        matches.push({
          id: `bal_${idx}`,
          div: 'TEST_LEAGUE',
          season: '2026',
          matchDate: `2026-${month}-${day}`,
          homeTeam: round % 2 === 0 ? teams[i] : teams[j],
          awayTeam: round % 2 === 0 ? teams[j] : teams[i],
          fthg: hs,
          ftag: as,
          ftr: hs > as ? 'H' : hs < as ? 'A' : 'D',
        });
      }
    }
  }
  return matches;
}

function buildHighScoringLeagueHistory(): HistoricalMatch[] {
  const teams = ['Blaze FC', 'Comet SC', 'Nova Town', 'Flare Utd'];
  const matches: HistoricalMatch[] = [];
  let idx = 0;
  for (let r = 0; r < 10; r++) {
    for (let i = 0; i < teams.length; i++) {
      for (let j = i + 1; j < teams.length; j++) {
        idx++;
        const day = String((idx % 28) + 1).padStart(2, '0');
        const month = String(((Math.floor(idx / 28) % 6) + 1)).padStart(2, '0');
        const hs = r % 2 === 0 ? (i === 0 ? 6 : 4) : 1;
        const as = r % 2 === 0 ? (j === 3 ? 3 : 2) : (j === 0 ? 6 : 4);
        matches.push({
          id: `hi_${idx}`,
          div: 'HIGH_SCORING',
          season: '2026',
          matchDate: `2026-${month}-${day}`,
          homeTeam: r % 2 === 0 ? teams[i] : teams[j],
          awayTeam: r % 2 === 0 ? teams[j] : teams[i],
          fthg: hs,
          ftag: as,
          ftr: hs > as ? 'H' : hs < as ? 'A' : 'D',
        });
      }
    }
  }
  return matches;
}

function sumMatrixMetrics(matrix: number[][]) {
  let total = 0;
  let homeWin = 0;
  let draw = 0;
  let awayWin = 0;
  let over15 = 0;
  let over25 = 0;
  let over35 = 0;
  let btts = 0;
  let homeXG = 0;
  let awayXG = 0;
  for (let h = 0; h < matrix.length; h++) {
    for (let a = 0; a < matrix[h].length; a++) {
      const p = matrix[h][a];
      total += p;
      homeXG += h * p;
      awayXG += a * p;
      if (h > a) homeWin += p;
      else if (h === a) draw += p;
      else awayWin += p;
      if (h + a > 1.5) over15 += p;
      if (h + a > 2.5) over25 += p;
      if (h + a > 3.5) over35 += p;
      if (h > 0 && a > 0) btts += p;
    }
  }
  return { total, homeWin, draw, awayWin, over15, over25, over35, btts, homeXG, awayXG };
}

test('predictMatch headline probabilities and expected goals match final normalized score matrix', () => {
  const history = buildBalancedLeagueHistory();
  const { prediction } = ApexEngine.predictMatch('Alpha FC', 'Beta United', history);
  const matrix = prediction.probabilityMatrix;
  assert.ok(Array.isArray(matrix) && matrix.length >= 10, `expected matrix >= 10x10, got ${matrix?.length}`);

  const m = sumMatrixMetrics(matrix);
  assert.ok(Math.abs(m.total - 1.0) < 1e-3, `matrix must sum to 1, got ${m.total}`);
  assert.ok(Math.abs(prediction.homeWinProb - m.homeWin) < 0.005);
  assert.ok(Math.abs(prediction.drawProb - m.draw) < 0.005);
  assert.ok(Math.abs(prediction.awayWinProb - m.awayWin) < 0.005);
  assert.ok(Math.abs(prediction.over15Prob - m.over15) < 0.005);
  assert.ok(Math.abs(prediction.over25Prob - m.over25) < 0.005);
  assert.ok(Math.abs(prediction.over35Prob - m.over35) < 0.005);
  assert.ok(Math.abs(prediction.bttsProb - m.btts) < 0.005);
  assert.ok(Math.abs(prediction.homeXG - m.homeXG) < 0.02);
  assert.ok(Math.abs(prediction.awayXG - m.awayXG) < 0.02);

  // Realistic balanced draw probability (no longer distorted down toward 0.20)
  assert.ok(prediction.drawProb >= 0.22 && prediction.drawProb <= 0.34, `unexpected drawProb ${prediction.drawProb}`);
  // Monotonic goal thresholds
  assert.ok(prediction.over15Prob >= prediction.over25Prob);
  assert.ok(prediction.over25Prob >= prediction.over35Prob);
});

test('predictMatch expands matrix dynamically to 12x12 for high-scoring fixtures to prevent tail clipping', () => {
  const history = buildHighScoringLeagueHistory();
  const { prediction } = ApexEngine.predictMatch('Blaze FC', 'Flare Utd', history);
  const matrix = prediction.probabilityMatrix;
  assert.equal(matrix.length, 12, `expected 12x12 matrix for high-xG fixture, got ${matrix.length}`);
  const m = sumMatrixMetrics(matrix);
  assert.ok(Math.abs(m.total - 1.0) < 1e-3, `12x12 matrix must normalize to 1, got ${m.total}`);
  assert.ok(prediction.over15Prob >= prediction.over25Prob && prediction.over25Prob >= prediction.over35Prob);
});

test('predictMatch reconciles Melbet odds consistently via power-devigged joint over-dispersed fit', () => {
  const history = buildBalancedLeagueHistory();
  const { prediction } = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    undefined,
    null,
    undefined,
    undefined,
    null,
    undefined,
    {
      provider: 'MELBET',
      homeOdds: 1.90,
      drawOdds: 3.55,
      awayOdds: 4.10,
      over25Odds: 1.92,
      under25Odds: 1.92,
      bttsYesOdds: 1.80,
      bttsNoOdds: 2.02,
      // Intentionally poisoned raw vig-inflated cached fields that must be ignored
      homeImpliedProb: 0.99,
      drawImpliedProb: 0.99,
      awayImpliedProb: 0.99,
      fetchedAt: new Date().toISOString(),
    }
  );
  const m = sumMatrixMetrics(prediction.probabilityMatrix);
  assert.ok(Math.abs(m.total - 1.0) < 1e-3);
  assert.ok(Math.abs(prediction.homeWinProb - m.homeWin) < 0.005);
  assert.ok(Math.abs(prediction.drawProb - m.draw) < 0.005);
  assert.ok(Math.abs(prediction.awayWinProb - m.awayWin) < 0.005);
  // Poisoned cached implied prob must NOT distort prediction toward 0.99
  assert.ok(prediction.homeWinProb < 0.65 && prediction.homeWinProb > 0.30, `got ${prediction.homeWinProb}`);
  assert.ok(prediction.over15Prob >= prediction.over25Prob && prediction.over25Prob >= prediction.over35Prob);
});

test('predictMatch with zero-copy causalFilter & eloIsAlreadyCausal matches explicit filtered history slice', () => {
  const fullHistory = buildBalancedLeagueHistory();
  const cutoffDate = '2026-04-10';
  const excludeId = 'bal_5';

  // Explicit causal filter reference slice
  const filteredSlice = fullHistory.filter((m) => m.matchDate < cutoffDate && m.id !== excludeId);
  const causalElo = ApexEngine.computeAugmentedEloRatings(filteredSlice);

  const refResult = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    filteredSlice,
    undefined,
    null,
    filteredSlice,
    undefined,
    null,
    causalElo,
    null,
    undefined,
    null,
    { calibrationProfile: null, beforeDate: cutoffDate, excludeFixtureId: excludeId }
  );

  // Zero-copy causalFilter + precomputed causal Elo on the full universe
  const optResult = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    fullHistory,
    undefined,
    null,
    fullHistory,
    undefined,
    null,
    causalElo,
    null,
    undefined,
    null,
    {
      calibrationProfile: null,
      beforeDate: cutoffDate,
      excludeFixtureId: excludeId,
      eloIsAlreadyCausal: true,
    }
  );

  assert.equal(optResult.prediction.homeWinProb, refResult.prediction.homeWinProb);
  assert.equal(optResult.prediction.drawProb, refResult.prediction.drawProb);
  assert.equal(optResult.prediction.awayWinProb, refResult.prediction.awayWinProb);
  assert.equal(optResult.prediction.over25Prob, refResult.prediction.over25Prob);
  assert.equal(optResult.prediction.bttsProb, refResult.prediction.bttsProb);
  assert.equal(optResult.prediction.homeXG, refResult.prediction.homeXG);
  assert.equal(optResult.prediction.awayXG, refResult.prediction.awayXG);

  const baseSlice = ApexEngine.getCleanTierBaselineAverages(filteredSlice, 'SENIOR_11V11');
  const baseCausal = ApexEngine.getCleanTierBaselineAverages(fullHistory, 'SENIOR_11V11', {
    beforeDateStr: cutoffDate,
    excludeCleanId: excludeId,
  });
  assert.ok(Math.abs(baseCausal.homeAvg - baseSlice.homeAvg) < 1e-12);
  assert.ok(Math.abs(baseCausal.awayAvg - baseSlice.awayAvg) < 1e-12);
});

