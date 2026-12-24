import test from 'node:test';
import assert from 'node:assert/strict';
import { isMatchStarted } from './dateUtils.js';
import { getFixtureSortableDateTime } from './leaguePriority.js';
import { ApexEngine } from './poisson.js';
import { calculatePredictionMarkets, inferEffectiveMinDepthFromPrediction } from './poissonMarkets.js';
import {
  buildLeagueVolatilityLookup,
  computeLeagueVolatilities,
  DEFAULT_DIXON_COLES_RHO,
  estimateEmpiricalDixonColesRho,
  resolveLeagueVolatility,
} from './leagueVolatility.js';
import {
  buildLeagueRuleLookup,
  learnLeagueRules,
  resolveLeagueRule,
  toLeagueRuleContext,
} from './leagueRules.js';
import { DEFAULT_ENGINE_SETTINGS, HistoricalMatch, ScrapedMarketOdds } from './types.js';
import { runBacktestComparison } from './backtestComparison.js';
import { buildBacktestUploadPayload, compactBacktestExportPayload } from './backtestUpload.js';
import {
  CalibrationProfile,
  getCalibrationProfileForRegime,
  setActiveCalibrationProfile,
} from './calibration.js';

function createSampleHistory(leagueCode = 'E0', leagueName = 'Premier League', count = 48): HistoricalMatch[] {
  const teams = ['Alpha FC', 'Beta United', 'Gamma Town', 'Delta City', 'Epsilon FC', 'Zeta Athletic'];
  const matches: HistoricalMatch[] = [];
  for (let i = 0; i < count; i++) {
    const h = teams[i % teams.length];
    const a = teams[(i + 1 + Math.floor(i / teams.length)) % teams.length];
    const day = String((i % 28) + 1).padStart(2, '0');
    const month = String(((Math.floor(i / 28) % 6) + 1)).padStart(2, '0');
    const fthg = i % 3 === 0 ? 2 : i % 3 === 1 ? 1 : 0;
    const ftag = i % 4 === 0 ? 1 : 0;
    matches.push({
      id: `${leagueCode}_${i}`,
      div: leagueCode,
      leagueName,
      season: '2025/2026',
      matchDate: `2026-${month}-${day}`,
      homeTeam: h,
      awayTeam: h === a ? teams[(i + 2) % teams.length] : a,
      fthg,
      ftag,
      ftr: fthg > ftag ? 'H' : fthg < ftag ? 'A' : 'D',
    });
  }
  return matches;
}

test('isMatchStarted & getFixtureSortableDateTime handle kickoff timestamps and status transitions', () => {
  const nowMs = Date.UTC(2026, 4, 15, 14, 0, 0);

  // Unstarted scheduled match 2 hours in the future
  assert.equal(
    isMatchStarted(
      {
        status: 'SCHEDULED',
        matchDate: '2026-05-15',
        kickOffTime: '16:00',
      },
      nowMs
    ),
    false
  );

  // Kicked off 30 minutes ago by UTC date/time
  assert.equal(
    isMatchStarted(
      {
        status: 'TIMED',
        matchDate: '2026-05-15',
        kickOffTime: '13:30',
      },
      nowMs
    ),
    true
  );

  // Status / match_state guards override future times
  assert.equal(
    isMatchStarted(
      {
        status: 'LIVE',
        matchDate: '2026-05-15',
        kickOffTime: '18:00',
      },
      nowMs
    ),
    true
  );
  assert.equal(
    isMatchStarted(
      {
        status: 'SCHEDULED',
        match_state: 'completed',
        matchDate: '2026-05-16',
        kickOffTime: '18:00',
      },
      nowMs
    ),
    true
  );

  // Chronological sorting prioritizes scheduled HH:mm over non-clock status tokens on the same day
  const early = getFixtureSortableDateTime({ matchDate: '2026-05-15', kickOffTime: '12:00', status: 'SCHEDULED' });
  const late = getFixtureSortableDateTime({ matchDate: '2026-05-15', kickOffTime: '20:45', status: 'SCHEDULED' });
  const ft = getFixtureSortableDateTime({ matchDate: '2026-05-15', kickOffTime: 'FT', status: 'FINISHED' });
  assert.ok(early < late);
  assert.ok(ft < early);
});

test('calculatePredictionMarkets & inferEffectiveMinDepthFromPrediction filter disallowed markets and compute positive EV/Kelly', () => {
  const history = createSampleHistory('E0', 'Premier League', 60);
  const { prediction } = ApexEngine.predictMatch('Alpha FC', 'Beta United', history, DEFAULT_ENGINE_SETTINGS);

  const syntheticMelbetOdds: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: new Date().toISOString(),
    homeOdds: 2.35,
    drawOdds: 3.45,
    awayOdds: 3.10,
    dc1XOdds: 1.42,
    dcX2Odds: 1.65,
    over15Odds: 1.48,
    over25Odds: 2.15,
    under25Odds: 1.72,
    bttsYesOdds: 1.95,
    bttsNoOdds: 1.85,
  };

  const { markets, mostLikelyOutcome, bestValueBet } = calculatePredictionMarkets(
    { ...prediction, marketOdds: syntheticMelbetOdds },
    DEFAULT_ENGINE_SETTINGS,
    'Alpha FC',
    'Beta United',
    syntheticMelbetOdds,
    { effectiveMinDepth: 4 }
  );

  assert.ok(markets.length > 0, 'expected non-empty derived markets');
  assert.equal(markets.some((m) => m.key === 'OVER_05' || m.key === 'UNDER_05' || m.key === 'DOUBLE_CHANCE_12'), false);

  if (mostLikelyOutcome) {
    assert.notEqual(mostLikelyOutcome.marketKey, 'OVER_05');
    assert.notEqual(mostLikelyOutcome.marketKey, 'DOUBLE_CHANCE_12');
    assert.ok((mostLikelyOutcome.effectiveMinDepth ?? 0) >= 4);
  }

  const positiveEvMarkets = markets.filter((m) => m.isPositiveEV);
  for (const evm of positiveEvMarkets) {
    assert.ok((evm.evEdge ?? 0) > 0);
    assert.ok((evm.kellyStakeFraction ?? 0) >= 0 && (evm.kellyStakeFraction ?? 0) <= 0.25);
  }
  if (bestValueBet) {
    assert.ok(bestValueBet.evEdge > 0);
    assert.ok(bestValueBet.marketOdds >= 1.25);
  }

  const inferredDepth = inferEffectiveMinDepthFromPrediction(prediction, mostLikelyOutcome);
  assert.ok(typeof inferredDepth === 'number' && inferredDepth >= 4);
});

test('leagueVolatility calibrates V_L & empirical Dixon-Coles rho with safe fallbacks for thin leagues', () => {
  const thinMatches = Array.from({ length: 12 }, () => ({ fthg: 1, ftag: 1 }));
  assert.equal(estimateEmpiricalDixonColesRho(thinMatches, DEFAULT_DIXON_COLES_RHO), DEFAULT_DIXON_COLES_RHO);

  const richMatches = createSampleHistory('E0', 'Premier League', 60);
  const rho = estimateEmpiricalDixonColesRho(richMatches, DEFAULT_DIXON_COLES_RHO);
  assert.ok(rho >= -0.18 && rho <= 0.06, `expected rho in [-0.18, 0.06], got ${rho}`);

  const combined = [...richMatches, ...createSampleHistory('SMALL_CUP', 'Tiny Cup', 8)];
  const { records, globalLogLoss } = computeLeagueVolatilities(combined, { minMatchesForCalibration: 30 });
  assert.ok(records.length >= 2);
  assert.ok(globalLogLoss > 0 && Number.isFinite(globalLogLoss));

  const lookup = buildLeagueVolatilityLookup(records);
  const premierResolved = resolveLeagueVolatility(lookup, 'E0', 'Premier League');
  assert.equal(premierResolved.isFallback, false);
  assert.ok(premierResolved.volatilityCoefficient >= 0.75 && premierResolved.volatilityCoefficient <= 1.35);

  const thinResolved = resolveLeagueVolatility(lookup, 'SMALL_CUP', 'Tiny Cup');
  assert.equal(thinResolved.isFallback, true);
  assert.equal(thinResolved.volatilityCoefficient, 1.0);

  const unknownResolved = resolveLeagueVolatility(lookup, 'NONEXISTENT', 'Unknown League');
  assert.equal(unknownResolved.isFallback, true);
  assert.equal(unknownResolved.dixonColesRho, DEFAULT_DIXON_COLES_RHO);
});

test('learnLeagueRules & resolveLeagueRule produce empirical profiles and tier-prior fallbacks cleanly', () => {
  const history = createSampleHistory('E0', 'Premier League', 54);
  const { records: volatilityRecords } = computeLeagueVolatilities(history, { minMatchesForCalibration: 30 });
  const profiles = learnLeagueRules(history, { volatilityRecords, minMatchesForEmpirical: 12 });

  assert.ok(profiles.length >= 1);
  const e0Profile = profiles.find((p) => p.league_id === 'E0' || p.league_name === 'Premier League');
  assert.ok(e0Profile, 'expected learned profile for E0');
  assert.equal(e0Profile!.source, 'EMPIRICAL_BLENDED');

  const lookup = buildLeagueRuleLookup(profiles);
  const resolvedE0 = resolveLeagueRule(lookup, 'E0', 'Premier League');
  assert.equal(resolvedE0.source, 'EMPIRICAL_BLENDED');

  const friendlyFallback = resolveLeagueRule(lookup, 'INT_FRIENDLY', 'Club Friendly');
  assert.equal(friendlyFallback.source, 'TIER_PRIOR');
  assert.equal(friendlyFallback.tier, 'INTERNATIONAL_FRIENDLY');

  const ctx = toLeagueRuleContext(friendlyFallback);
  assert.equal(ctx.tier, 'INTERNATIONAL_FRIENDLY');
  assert.ok(ctx.minActionableProb >= 0.64 && ctx.straight1X2MinProb >= 0.58);
});

test('2-season H2H BTTS analysis deduplicates, enforces 730d & causality, and applies shrunk bounded adjustments', () => {
  const refMs = Date.UTC(2026, 11, 20);
  const scraped = [
    { date: '2026-09-10', homeTeam: 'Alpha FC', awayTeam: 'Beta United', score: '2-2', winner: 'DRAW' as const, competition: 'Premier League' },
    // Duplicate of historical match below (same date & score from Alpha perspective when reversed)
    { date: '2026-02-15', homeTeam: 'Beta United', awayTeam: 'Alpha FC', score: '1-3', winner: 'AWAY' as const, competition: 'Premier League' },
    // Future leakage relative to beforeDate 2026-12-01 (must be excluded)
    { date: '2026-12-05', homeTeam: 'Alpha FC', awayTeam: 'Beta United', score: '3-3', winner: 'DRAW' as const, competition: 'Premier League' },
    // Older than 2 seasons (730 days before 2026-12-20) — must be excluded
    { date: '2024-08-01', homeTeam: 'Alpha FC', awayTeam: 'Beta United', score: '0-0', winner: 'DRAW' as const, competition: 'Premier League' },
  ];
  const historical: HistoricalMatch[] = [
    {
      id: 'h_dup',
      div: 'E0',
      leagueName: 'Premier League',
      season: '2025/2026',
      matchDate: '2026-02-15',
      homeTeam: 'Beta United',
      awayTeam: 'Alpha FC',
      fthg: 1,
      ftag: 3,
      ftr: 'A',
    },
    {
      id: 'h_nobtts',
      div: 'E0',
      leagueName: 'Premier League',
      season: '2025/2026',
      matchDate: '2025-11-01',
      homeTeam: 'Alpha FC',
      awayTeam: 'Beta United',
      fthg: 2,
      ftag: 0,
      ftr: 'H',
    },
    // U21 cohort match — must NOT pollute senior H2H
    {
      id: 'h_u21',
      div: 'E0_U21',
      leagueName: 'Premier League 2 U21',
      season: '2025/2026',
      matchDate: '2026-05-01',
      homeTeam: 'Alpha FC U21',
      awayTeam: 'Beta United U21',
      fthg: 4,
      ftag: 4,
      ftr: 'D',
    },
  ];

  const analysis = ApexEngine.computeH2HBttsAnalysis('Alpha FC', 'Beta United', scraped, historical, {
    referenceMs: refMs,
    beforeDate: '2026-12-01',
    competitionContext: { div: 'E0', leagueName: 'Premier League' },
  });

  // Qualifying matches: 2026-09-10 (2-2, BTTS), 2026-02-15 (1-3, BTTS, deduped), 2025-11-01 (2-0, NO)
  assert.equal(analysis.bttsTotal, 3);
  assert.equal(analysis.bttsCount, 2);
  assert.equal(analysis.bttsRate, Number((2 / 3).toFixed(3)));
  assert.ok(analysis.weightedTotal > 0 && analysis.weightedTotal <= 3);

  // Default mode is display-only (weight=0) so small-sample H2H never perturbs calibrated BTTS
  const defaultNoOp = ApexEngine.applyShrunkH2HBttsAdjustment(0.45, { bttsTotal: 6, weightedBttsRate: 1.0, weightedTotal: 6 }, 0);
  assert.equal(defaultNoOp.delta, 0);
  assert.equal(defaultNoOp.adjustedProb, 0.45);

  // Explicit opt-in weight still enforces shrinkage, damping & max shift cap (±0.045)
  const noOp = ApexEngine.applyShrunkH2HBttsAdjustment(0.52, { bttsTotal: 0, weightedBttsRate: 0, weightedTotal: 0 }, 0, { weight: 1 });
  assert.equal(noOp.delta, 0);
  assert.equal(noOp.adjustedProb, 0.52);

  const extremeUp = ApexEngine.applyShrunkH2HBttsAdjustment(0.45, { bttsTotal: 6, weightedBttsRate: 1.0, weightedTotal: 6 }, 0, { weight: 1 });
  assert.equal(extremeUp.delta, 0.045);

  const moderateUp = ApexEngine.applyShrunkH2HBttsAdjustment(0.45, { bttsTotal: 4, weightedBttsRate: 0.55, weightedTotal: 4 }, 0, { weight: 1 });
  const dampedUp = ApexEngine.applyShrunkH2HBttsAdjustment(0.45, { bttsTotal: 4, weightedBttsRate: 0.55, weightedTotal: 4 }, 0.8, { weight: 1 });
  assert.ok(dampedUp.delta > 0 && dampedUp.delta < moderateUp.delta);

  const extremeDown = ApexEngine.applyShrunkH2HBttsAdjustment(0.65, { bttsTotal: 6, weightedBttsRate: 0.0, weightedTotal: 6 }, 0, { weight: 1 });
  assert.equal(extremeDown.delta, -0.045);

  // End-to-end predictMatch coherence: matrix BTTS matches prediction.bttsProb
  const baseHistory = createSampleHistory('E0', 'Premier League', 48);
  const { prediction } = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    baseHistory,
    DEFAULT_ENGINE_SETTINGS,
    {
      matchesCount: 4,
      homeWins: 1,
      draws: 2,
      awayWins: 1,
      homeGoalsAvg: 2.0,
      awayGoalsAvg: 2.0,
      h2hMultiplierHome: 1.0,
      h2hMultiplierAway: 1.0,
      recentH2H: [
        { date: '2026-10-10', homeTeam: 'Alpha FC', awayTeam: 'Beta United', score: '2-2', winner: 'DRAW' },
        { date: '2026-08-10', homeTeam: 'Beta United', awayTeam: 'Alpha FC', score: '3-2', winner: 'HOME' },
        { date: '2026-03-10', homeTeam: 'Alpha FC', awayTeam: 'Beta United', score: '1-1', winner: 'DRAW' },
        { date: '2025-12-10', homeTeam: 'Beta United', awayTeam: 'Alpha FC', score: '2-1', winner: 'HOME' },
      ],
    },
    baseHistory,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { beforeDate: '2026-12-20' }
  );

  const h2hOut = prediction.measurements?.h2h;
  assert.ok(h2hOut);
  assert.ok((h2hOut!.h2hBttsTotal ?? 0) >= 4);
  assert.ok((h2hOut!.h2hBttsCount ?? 0) >= 4);
  assert.ok(typeof h2hOut!.h2hBttsAdjustment === 'number');

  // Verify matrix BTTS sums match headline bttsProb within rounding tolerance
  let matBtts = 0;
  const mat = prediction.probabilityMatrix;
  for (let h = 1; h < mat.length; h++) {
    for (let a = 1; a < mat[h].length; a++) {
      matBtts += mat[h][a];
    }
  }
  assert.ok(Math.abs(matBtts - prediction.bttsProb) <= 0.005, `matrix BTTS ${matBtts} vs headline ${prediction.bttsProb}`);
});

test('runBacktestComparison re-runs latest engine causally and compares old export vs actual results', () => {
  const history = createSampleHistory('E0', 'Premier League', 48);
  const oldExportPayload = {
    format: 'APEX_FULL_HISTORY_EVALUATION',
    exportedAt: '2026-10-01T00:00:00.000Z',
    predictions: [
      {
        fixtureId: 'bt_1',
        league: 'E0',
        leagueName: 'Premier League',
        matchDate: '2026-08-10',
        homeTeam: 'Alpha FC',
        awayTeam: 'Beta United',
        homeScore: 2,
        awayScore: 1,
        homeWinProb: 0.25,
        drawProb: 0.25,
        awayWinProb: 0.50,
        bttsProb: 0.35,
        over15Prob: 0.55,
        over25Prob: 0.35,
        over35Prob: 0.20,
        tipKey: 'AWAY_WIN',
        tipName: 'Beta United Win',
        tipProb: 0.50,
      },
      {
        fixtureId: 'bt_2',
        league: 'E0',
        leagueName: 'Premier League',
        matchDate: '2026-08-12',
        homeTeam: 'Gamma Town',
        awayTeam: 'Delta City',
        homeScore: 1,
        awayScore: 1,
        homeWinProb: 0.45,
        drawProb: 0.30,
        awayWinProb: 0.25,
        bttsProb: 0.58,
        over15Prob: 0.72,
        over25Prob: 0.44,
        over35Prob: 0.24,
        tipKey: 'BTTS_YES',
        tipName: 'BTTS Yes',
        tipProb: 0.58,
      },
      {
        fixtureId: 'bt_pending',
        league: 'E0',
        leagueName: 'Premier League',
        matchDate: '2026-09-01',
        homeTeam: 'Epsilon FC',
        awayTeam: 'Zeta Athletic',
        homeWinProb: 0.40,
        drawProb: 0.30,
        awayWinProb: 0.30,
        bttsProb: 0.50,
        tipKey: 'HOME_WIN',
        tipName: 'Epsilon FC Win',
        tipProb: 0.40,
      },
    ],
  };

  const report = runBacktestComparison(oldExportPayload, {
    historicalMatchesOverride: history,
    settingsOverride: DEFAULT_ENGINE_SETTINGS,
    useCalibration: false,
    useMelbetOdds: false,
    sourceLabel: 'old_export_test.json',
  });

  assert.equal(report.success, true);
  assert.equal(report.sourceLabel, 'old_export_test.json');
  assert.equal(report.summary.comparedCount, 3);
  assert.equal(report.summary.settledCount, 2);
  assert.equal(report.summary.pendingCount, 1);
  assert.ok(['LATEST', 'OLD', 'TIE'].includes(report.summary.overallWinner));
  assert.ok(report.markets.some((m) => m.key === 'PRIMARY_PICK'));
  assert.ok(report.markets.some((m) => m.key === '1X2' && m.settledCount === 2));
  assert.ok(report.markets.some((m) => m.key === 'BTTS' && m.settledCount === 2));
  assert.ok(report.markets.some((m) => m.key === 'OVER_25' && m.settledCount === 2));
  assert.equal(
    report.summary.latestBetterCount +
      report.summary.oldBetterCount +
      report.summary.bothWonCount +
      report.summary.bothLostCount,
    report.summary.settledCount
  );

  // Invalid payload rejected cleanly
  const bad = runBacktestComparison({ invalid: true });
  assert.equal(bad.success, false);
  assert.ok(bad.error);
});

test('computeTeamScoringConsistencyAdjustment distinguishes steady vs streaky teams sharing the same goal mean', () => {
  const mkMatch = (idx: number, gf: number, ga: number, isHome: boolean) => ({
    date: `2026-10-${String(Math.max(1, 28 - idx)).padStart(2, '0')}`,
    opponent: `Opp ${idx}`,
    isHome,
    goalsFor: gf,
    goalsAgainst: ga,
    result: gf > ga ? ('W' as const) : gf < ga ? ('L' as const) : ('D' as const),
  });

  // Thin sample (< 6 matches) -> inactive no-op
  const thin = ApexEngine.computeTeamScoringConsistencyAdjustment(
    [mkMatch(0, 1, 1, true), mkMatch(1, 1, 1, false)],
    [mkMatch(0, 1, 1, false)],
    0.72,
    0.68,
    0
  );
  assert.equal(thin.active, false);
  assert.equal(thin.bttsDelta, 0);

  // Steady teams: 1.0 GF & 1.0 GA every single game (100% BTTS vs Poisson ~63.2%)
  const steadyHome = Array.from({ length: 12 }, (_, i) => mkMatch(i, 1, 1, i % 2 === 0));
  const steadyAway = Array.from({ length: 12 }, (_, i) => mkMatch(i, 1, 1, i % 2 === 1));
  const steadyAdj = ApexEngine.computeTeamScoringConsistencyAdjustment(steadyHome, steadyAway, 0.63, 0.63, 0);
  assert.equal(steadyAdj.active, true);
  assert.ok(steadyAdj.bttsDelta > 0 && steadyAdj.bttsDelta <= 0.045);

  // Streaky teams: same 1.0 GF & 1.0 GA mean, but mostly blanks (4-0, 0-4, 0-0, 0-0)
  const pattern = [
    [4, 0],
    [0, 4],
    [0, 0],
    [0, 0],
  ];
  const streakyHome = Array.from({ length: 12 }, (_, i) => mkMatch(i, pattern[i % 4][0], pattern[i % 4][1], i % 2 === 0));
  const streakyAway = Array.from({ length: 12 }, (_, i) => mkMatch(i, pattern[i % 4][0], pattern[i % 4][1], i % 2 === 1));
  const streakyAdj = ApexEngine.computeTeamScoringConsistencyAdjustment(streakyHome, streakyAway, 0.63, 0.63, 0);
  assert.equal(streakyAdj.active, true);
  assert.ok(streakyAdj.bttsDelta < 0 && streakyAdj.bttsDelta >= -0.045);

  // Odds-anchored regime damps the residual magnitude in the uncapped interior (7/10 scored, 11 goals)
  const mildGoals = [2, 1, 0, 2, 1, 0, 2, 1, 0, 2];
  const mildHome = mildGoals.map((g, i) => mkMatch(i, g, g, i % 2 === 0));
  const mildAway = mildGoals.map((g, i) => mkMatch(i, g, g, i % 2 === 1));
  const mildAdj = ApexEngine.computeTeamScoringConsistencyAdjustment(mildHome, mildAway, 0.67, 0.67, 0);
  const dampedMild = ApexEngine.computeTeamScoringConsistencyAdjustment(mildHome, mildAway, 0.67, 0.67, 0.54);
  assert.ok(dampedMild.bttsDelta > 0 && dampedMild.bttsDelta < mildAdj.bttsDelta);
});

test('paired devigged Melbet BTTS odds strongly anchor BTTS probability in logit space', () => {
  const history = createSampleHistory('E0', 'Premier League', 48);
  const statsRes = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    null,
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01' }
  );

  // Rich Melbet market with paired BTTS strongly favoring Yes (~0.72 devigged)
  const richOdds: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: '2026-07-01T00:00:00Z',
    homeOdds: 2.1,
    drawOdds: 3.4,
    awayOdds: 3.3,
    over15Odds: 1.18,
    under15Odds: 4.5,
    over25Odds: 1.62,
    under25Odds: 2.25,
    over35Odds: 2.55,
    under35Odds: 1.5,
    bttsYesOdds: 1.32,
    bttsNoOdds: 3.4,
  };

  const anchoredRes = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    richOdds,
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01' }
  );

  const pYesRaw = 1 / 1.32;
  const pNoRaw = 1 / 3.4;
  const pMktBtts = pYesRaw / (pYesRaw + pNoRaw);
  const distStats = Math.abs(statsRes.prediction.bttsProb - pMktBtts);
  const distAnchored = Math.abs(anchoredRes.prediction.bttsProb - pMktBtts);

  // Combined effective weight (~0.88 for rich Melbet) should pull the prediction within 20% of the gap
  assert.ok(distStats > 0.15, `Expected clear gap between stats BTTS and sharp market (${distStats})`);
  assert.ok(
    distAnchored < distStats * 0.25,
    `Expected sharp paired BTTS odds to close >75% of the gap (statsDist=${distStats.toFixed(4)}, anchoredDist=${distAnchored.toFixed(4)})`
  );
});

test('getCalibrationProfileForRegime keeps STATS_ONLY and ODDS_ANCHORED profiles isolated', () => {
  const statsProfile: CalibrationProfile = {
    version: 'stats_test_v1',
    fittedAt: '2026-12-20T00:00:00Z',
    sampleCount: 150,
    regime: 'STATS_ONLY',
    oneX2: { invTemp: 0.9, biasH: 0.02, biasD: -0.02, biasA: 0, n: 150 },
    binary: { BTTS_YES: { slope: 0.95, intercept: 0.03, n: 150 } },
  };
  const oddsProfile: CalibrationProfile = {
    version: 'odds_test_v1',
    fittedAt: '2026-12-20T00:00:00Z',
    sampleCount: 90,
    regime: 'ODDS_ANCHORED',
    oneX2: { invTemp: 1.0, biasH: 0, biasD: 0, biasA: 0, n: 90 },
    binary: { BTTS_YES: { slope: 1.04, intercept: -0.02, n: 90 } },
  };

  setActiveCalibrationProfile(null);
  try {
    // Only STATS_ONLY loaded -> ODDS_ANCHORED must NOT receive STATS_ONLY profile
    setActiveCalibrationProfile(statsProfile);
    assert.equal(getCalibrationProfileForRegime(statsProfile, 'STATS_ONLY')?.version, 'stats_test_v1');
    assert.equal(getCalibrationProfileForRegime(statsProfile, 'ODDS_ANCHORED'), null);

    // Load ODDS_ANCHORED too -> each regime resolves strictly to its own profile
    setActiveCalibrationProfile(oddsProfile);
    assert.equal(getCalibrationProfileForRegime(statsProfile, 'ODDS_ANCHORED')?.version, 'odds_test_v1');
    assert.equal(getCalibrationProfileForRegime(undefined, 'ODDS_ANCHORED')?.version, 'odds_test_v1');
    assert.equal(getCalibrationProfileForRegime(oddsProfile, 'STATS_ONLY')?.version, 'stats_test_v1');
    assert.equal(getCalibrationProfileForRegime(null, 'ODDS_ANCHORED'), null);
  } finally {
    setActiveCalibrationProfile(null);
  }
});

test('runBacktestComparison deduplicates mirror mb_/fs_ rows and keeps the richer record', () => {
  const history = createSampleHistory('E0', 'Premier League', 48);
  const payload = {
    exportedAt: '2026-07-02T00:00:00Z',
    predictions: [
      {
        fixtureId: 'fs_abc123',
        league: 'E0',
        leagueName: 'Premier League',
        matchDate: '2026-07-01',
        homeTeam: 'Alpha FC',
        awayTeam: 'Beta United',
        homeWinProb: 0.45,
        drawProb: 0.28,
        awayWinProb: 0.27,
        bttsProb: 0.52,
        over25Prob: 0.50,
        tipKey: 'HOME_WIN',
        status: 'PENDING',
      },
      {
        fixtureId: 'mb_abc123',
        league: 'E0',
        leagueName: 'Premier League',
        matchDate: '2026-07-01',
        homeTeam: 'Alpha FC',
        awayTeam: 'Beta United',
        homeWinProb: 0.48,
        drawProb: 0.27,
        awayWinProb: 0.25,
        bttsProb: 0.55,
        over25Prob: 0.53,
        tipKey: 'HOME_WIN',
        homeScore: 2,
        awayScore: 1,
        status: 'FINISHED',
      },
      {
        fixtureId: 'mb_xyz999',
        league: 'E0',
        leagueName: 'Premier League',
        matchDate: '2026-07-01',
        homeTeam: 'Gamma Town',
        awayTeam: 'Delta City',
        homeWinProb: 0.51,
        drawProb: 0.25,
        awayWinProb: 0.24,
        bttsProb: 0.49,
        over25Prob: 0.47,
        tipKey: 'HOME_WIN',
        homeScore: 1,
        awayScore: 0,
        status: 'FINISHED',
      },
    ],
  };

  const report = runBacktestComparison(payload, {
    historicalMatchesOverride: history,
    settingsOverride: DEFAULT_ENGINE_SETTINGS,
    useCalibration: false,
    useMelbetOdds: false,
  });

  assert.equal(report.success, true);
  assert.equal(report.summary.totalInFile, 3);
  assert.equal(report.summary.duplicatesRemovedCount, 1);
  assert.equal(report.summary.comparedCount, 2);
  assert.equal(report.summary.settledCount, 2);
  assert.ok(report.summary.verdictReason.includes('1 duplicate row removed'));
  // Richer mb_abc123 row kept over pending fs_abc123 row
  const kept = report.comparisons.find((c) => c.homeTeam === 'Alpha FC');
  assert.ok(kept);
  assert.equal(kept.fixtureId, 'mb_abc123');
  assert.equal(kept.actualHomeScore, 2);
  assert.equal(kept.actualAwayScore, 1);
});

test('paired devigged Melbet Over 2.5 / 3.5 odds reconcile Totals in logit space and keep matrix monotonic', () => {
  const history = createSampleHistory('E0', 'Premier League', 48);
  const statsRes = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    null,
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01' }
  );

  // Sharp high-scoring paired Totals odds
  const totalsOdds: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: '2026-07-01T00:00:00Z',
    homeOdds: 2.1,
    drawOdds: 3.5,
    awayOdds: 3.3,
    over15Odds: 1.16,
    under15Odds: 5.0,
    over25Odds: 1.50,
    under25Odds: 2.55,
    over35Odds: 2.25,
    under35Odds: 1.65,
    bttsYesOdds: 1.55,
    bttsNoOdds: 2.40,
  };

  const anchoredRes = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    totalsOdds,
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01' }
  );

  const pMktO25 = (1 / 1.50) / (1 / 1.50 + 1 / 2.55);
  const pMktO35 = (1 / 2.25) / (1 / 2.25 + 1 / 1.65);

  const o25DistStats = Math.abs(statsRes.prediction.over25Prob - pMktO25);
  const o25DistAnchored = Math.abs(anchoredRes.prediction.over25Prob - pMktO25);
  const o35DistStats = Math.abs(statsRes.prediction.over35Prob - pMktO35);
  const o35DistAnchored = Math.abs(anchoredRes.prediction.over35Prob - pMktO35);

  // Light Totals logit reconciliation should close >55% of the stats-vs-market gap (less aggressive than BTTS)
  assert.ok(
    o25DistAnchored < o25DistStats * 0.45,
    `Expected paired O2.5 odds to close >55% of gap (stats=${o25DistStats.toFixed(4)}, anchored=${o25DistAnchored.toFixed(4)})`
  );
  assert.ok(
    o35DistAnchored < o35DistStats * 0.45,
    `Expected paired O3.5 odds to close >55% of gap (stats=${o35DistStats.toFixed(4)}, anchored=${o35DistAnchored.toFixed(4)})`
  );
  assert.ok(
    anchoredRes.prediction.over15Prob >= anchoredRes.prediction.over25Prob &&
      anchoredRes.prediction.over25Prob >= anchoredRes.prediction.over35Prob
  );

  // Verify unconditional IPF matrix harmonization keeps matrix totals aligned
  const mat = anchoredRes.prediction.probabilityMatrix;
  let matO25 = 0;
  let matO35 = 0;
  for (let h = 0; h < mat.length; h++) {
    for (let a = 0; a < mat[h].length; a++) {
      if (h + a > 2.5) matO25 += mat[h][a];
      if (h + a > 3.5) matO35 += mat[h][a];
    }
  }
  assert.ok(
    Math.abs(matO25 - anchoredRes.prediction.over25Prob) < 0.015,
    `Matrix O2.5 (${matO25.toFixed(4)}) should match headline (${anchoredRes.prediction.over25Prob.toFixed(4)})`
  );
  assert.ok(
    Math.abs(matO35 - anchoredRes.prediction.over35Prob) < 0.015,
    `Matrix O3.5 (${matO35.toFixed(4)}) should match headline (${anchoredRes.prediction.over35Prob.toFixed(4)})`
  );
});

test('compactBacktestExportPayload slims heavy blobs, dedupes mirror rows, and preserves source counts', () => {
  const hugeBlob = 'x'.repeat(20_000);
  const raw = {
    exportedAt: '2026-12-20T00:00:00Z',
    predictions: [
      {
        fixtureId: 'fs_12345',
        league: 'E0',
        leagueName: 'Premier League',
        matchDate: '2026-07-01',
        homeTeam: 'Alpha FC',
        awayTeam: 'Beta United',
        homeWinProb: 0.45,
        drawProb: 0.25,
        awayWinProb: 0.30,
        bttsProb: 0.55,
        fullFixture: { junk: hugeBlob },
        scoreMatrix: Array.from({ length: 10 }, () => Array(10).fill(0.01)),
      },
      {
        fixtureId: 'mb_12345',
        league: 'E0',
        leagueName: 'Premier League',
        matchDate: '2026-07-01',
        homeTeam: 'Alpha FC',
        awayTeam: 'Beta United',
        homeScore: 2,
        awayScore: 1,
        homeWinProb: 0.45,
        drawProb: 0.25,
        awayWinProb: 0.30,
        bttsProb: 0.55,
        tipKey: 'HOME_WIN',
        tipProb: 0.45,
        marketOdds: {
          provider: 'MELBET',
          homeOdds: 2.1,
          drawOdds: 3.4,
          awayOdds: 3.5,
          bttsYesOdds: 1.72,
          bttsNoOdds: 2.05,
          rawPayload: hugeBlob,
        },
        measurements: {
          h2h: {
            recentH2H: [{ homeScore: 1, awayScore: 1, homeTeam: 'Alpha FC', awayTeam: 'Beta United', note: hugeBlob }],
            homeRecentMatches: [],
            awayRecentMatches: [],
          },
          debugDump: hugeBlob,
        },
        extraUnused: hugeBlob,
      },
    ],
  };

  const compacted = compactBacktestExportPayload(raw);
  assert.ok(compacted);
  assert.equal(compacted.sourceTotalInFile, 2);
  assert.equal(compacted.sourceDuplicatesRemovedCount, 1);
  assert.equal(compacted.sourceTruncatedCount, 0);
  assert.equal(compacted.predictions.length, 1);
  assert.equal(compacted.predictions[0].homeScore, 2);
  assert.equal(compacted.predictions[0].marketOdds?.provider, 'MELBET');
  assert.equal(compacted.predictions[0].marketOdds?.rawPayload, undefined);
  assert.equal(compacted.predictions[0].fullFixture, undefined);
  assert.equal(compacted.predictions[0].measurements?.debugDump, undefined);
  assert.ok(compacted.predictions[0].measurements?.h2h);

  // Byte budget strips embedded H2H cleanly if oversized
  const bundle = buildBacktestUploadPayload(compacted, 50, 2000);
  assert.equal(bundle.strippedH2H, true);
  assert.equal(bundle.payload.predictions[0].measurements, undefined);
  assert.ok(bundle.serializedBytes <= 2000);

  // runBacktestComparison keeps accurate source counts after client compaction
  const history = createSampleHistory('E0', 'Premier League', 48);
  const report = runBacktestComparison(
    {
      ...bundle.payload,
      sourceTotalInFile: 1200,
      sourceTruncatedCount: 950,
      sourceDuplicatesRemovedCount: 3,
    },
    { historicalMatchesOverride: history, useMelbetOdds: true, useCalibration: false, maxMatches: 50 }
  );
  assert.equal(report.success, true);
  assert.equal(report.summary.totalInFile, 1200);
  assert.equal(report.summary.truncatedCount, 950);
  assert.equal(report.summary.duplicatesRemovedCount, 3);
});

test('baseline engine profile matches omitted profile bit-for-bit and unknown IDs fall back safely', () => {
  const history = createSampleHistory('E0', 'Premier League', 48);
  const odds: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: '2026-07-01T00:00:00Z',
    homeOdds: 2.05,
    drawOdds: 3.45,
    awayOdds: 3.55,
    over15Odds: 1.24,
    under15Odds: 3.85,
    over25Odds: 1.78,
    under25Odds: 2.05,
    over35Odds: 2.85,
    under35Odds: 1.42,
    over45Odds: 5.2,
    under45Odds: 1.15,
    bttsYesOdds: 1.68,
    bttsNoOdds: 2.15,
  };

  const omitted = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    odds,
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01' }
  ).prediction;

  const explicitBaseline = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    odds,
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01', engineProfile: 'baseline' }
  ).prediction;

  const unknownFallback = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    odds,
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01', engineProfile: 'does_not_exist' as any }
  ).prediction;

  assert.equal(explicitBaseline.homeWinProb, omitted.homeWinProb);
  assert.equal(explicitBaseline.drawProb, omitted.drawProb);
  assert.equal(explicitBaseline.awayWinProb, omitted.awayWinProb);
  assert.equal(explicitBaseline.over15Prob, omitted.over15Prob);
  assert.equal(explicitBaseline.over25Prob, omitted.over25Prob);
  assert.equal(explicitBaseline.over35Prob, omitted.over35Prob);
  assert.equal(explicitBaseline.bttsProb, omitted.bttsProb);
  assert.equal(unknownFallback.over25Prob, omitted.over25Prob);
  assert.equal(unknownFallback.over35Prob, omitted.over35Prob);
});

test('non_btts_v2 lifts overdispersed goal tails, preserves invariants, and keeps BTTS tightly isolated', () => {
  const history = createSampleHistory('E0', 'Premier League', 48);
  const odds: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: '2026-07-01T00:00:00Z',
    homeOdds: 2.15,
    drawOdds: 3.4,
    awayOdds: 3.35,
    over15Odds: 1.24,
    under15Odds: 3.9,
    over25Odds: 1.82,
    under25Odds: 2.0,
    over35Odds: 2.85,
    under35Odds: 1.42,
    over45Odds: 4.9,
    under45Odds: 1.17,
    bttsYesOdds: 1.66,
    bttsNoOdds: 2.2,
  };

  const basePred = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    odds,
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01', engineProfile: 'baseline' }
  ).prediction;

  const v2Pred = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    odds,
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01', engineProfile: 'non_btts_v2' }
  ).prediction;

  // Monotonicity & normalization invariants
  assert.ok(v2Pred.over15Prob >= v2Pred.over25Prob && v2Pred.over25Prob >= v2Pred.over35Prob);
  let matSum = 0;
  for (const row of v2Pred.probabilityMatrix) {
    for (const p of row) matSum += p;
  }
  assert.ok(Math.abs(matSum - 1.0) < 0.015, `Expected normalized matrix sum ~1, got ${matSum}`);

  // Overdispersion + tail recalibration should shift O3.5 upward and O1.5 downward while keeping BTTS locked close
  assert.ok(
    v2Pred.over35Prob > basePred.over35Prob,
    `Expected v2 O3.5 (${v2Pred.over35Prob}) > baseline (${basePred.over35Prob})`
  );
  assert.ok(
    v2Pred.over15Prob < basePred.over15Prob,
    `Expected v2 O1.5 (${v2Pred.over15Prob}) < baseline (${basePred.over15Prob})`
  );
  assert.ok(
    Math.abs(v2Pred.bttsProb - basePred.bttsProb) <= 0.025,
    `Expected BTTS tightly isolated (base=${basePred.bttsProb}, v2=${v2Pred.bttsProb})`
  );

  // Backtest metadata stamping + invalid ID fallback
  const reportV2 = runBacktestComparison(
    {
      exportedAt: '2026-07-02T00:00:00Z',
      predictions: [
        {
          fixtureId: 'mb_prof1',
          league: 'E0',
          leagueName: 'Premier League',
          matchDate: '2026-07-01',
          homeTeam: 'Alpha FC',
          awayTeam: 'Beta United',
          homeScore: 2,
          awayScore: 2,
          homeWinProb: 0.45,
          drawProb: 0.25,
          awayWinProb: 0.30,
          over15Prob: 0.78,
          over25Prob: 0.55,
          over35Prob: 0.33,
          bttsProb: 0.56,
          tipKey: 'OVER_15',
          tipProb: 0.78,
          status: 'FINISHED',
        },
      ],
    },
    {
      historicalMatchesOverride: history,
      settingsOverride: DEFAULT_ENGINE_SETTINGS,
      useCalibration: false,
      useMelbetOdds: false,
      engineProfileId: 'non_btts_v2',
    }
  );
  assert.equal(reportV2.success, true);
  assert.equal(reportV2.options.engineProfileId, 'non_btts_v2');
  assert.equal(reportV2.summary.engineProfileId, 'non_btts_v2');
  assert.equal(reportV2.summary.engineProfileLabel, 'Non-BTTS v2 (Overdispersed Tails)');

  const reportFallback = runBacktestComparison(
    {
      predictions: [
        {
          fixtureId: 'mb_prof2',
          league: 'E0',
          matchDate: '2026-07-01',
          homeTeam: 'Alpha FC',
          awayTeam: 'Beta United',
          homeScore: 1,
          awayScore: 0,
          homeWinProb: 0.45,
          drawProb: 0.25,
          awayWinProb: 0.30,
          status: 'FINISHED',
        },
      ],
    },
    {
      historicalMatchesOverride: history,
      settingsOverride: DEFAULT_ENGINE_SETTINGS,
      useCalibration: false,
      useMelbetOdds: false,
      engineProfileId: 'invalid_profile',
    }
  );
  assert.equal(reportFallback.options.engineProfileId, 'baseline');
});

test('non_btts_v2 market ranking trims OVER_15 boost and guards uncorroborated DC_X2 without touching baseline', () => {
  const history = createSampleHistory('E0', 'Premier League', 48);
  const odds: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: '2026-07-01T00:00:00Z',
    homeOdds: 2.9,
    drawOdds: 3.3,
    awayOdds: 2.55,
    over15Odds: 1.32,
    under15Odds: 3.35,
    over25Odds: 2.02,
    under25Odds: 1.8,
    bttsYesOdds: 1.78,
    bttsNoOdds: 2.02,
  };
  const pred = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    odds,
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01', engineProfile: 'baseline' }
  ).prediction;

  // Slightly nudge prediction to create a clear OVER_15 vs alternative / uncorroborated DC_X2 test case
  const tunedPred = {
    ...pred,
    homeWinProb: 0.26,
    drawProb: 0.28,
    awayWinProb: 0.46,
    over15Prob: 0.74,
    over25Prob: 0.48,
    over35Prob: 0.24,
    homeXG: 1.18,
    awayXG: 1.36,
  };
  // Case 1: Baseline favors OVER_15 heavily; v2 trims its safe boost and lowers its conviction score
  const baseOver15 = ApexEngine.calculateMarkets(tunedPred, DEFAULT_ENGINE_SETTINGS, 'Alpha FC', 'Beta United', odds, {
    engineProfile: 'baseline',
    effectiveMinDepth: 6,
  });
  const v2Over15 = ApexEngine.calculateMarkets(tunedPred, DEFAULT_ENGINE_SETTINGS, 'Alpha FC', 'Beta United', odds, {
    engineProfile: 'non_btts_v2',
    effectiveMinDepth: 6,
  });
  assert.ok(baseOver15.mostLikelyOutcome && v2Over15.mostLikelyOutcome);
  assert.equal(baseOver15.mostLikelyOutcome.marketKey, 'OVER_15');
  assert.ok(
    (v2Over15.mostLikelyOutcome.convictionScore ?? 1) < (baseOver15.mostLikelyOutcome.convictionScore ?? 1) ||
      v2Over15.mostLikelyOutcome.marketKey !== 'OVER_15'
  );

  // Case 2: Clear DC_X2 pick exceeding fair market X2 (~0.665) receives v2's asymmetric haircut
  const x2Pred = {
    ...tunedPred,
    homeWinProb: 0.22,
    drawProb: 0.30,
    awayWinProb: 0.48,
    over15Prob: 0.62,
    over25Prob: 0.38,
    over35Prob: 0.19,
  };
  const baseX2 = ApexEngine.calculateMarkets(x2Pred, DEFAULT_ENGINE_SETTINGS, 'Alpha FC', 'Beta United', odds, {
    engineProfile: 'baseline',
    effectiveMinDepth: 6,
  });
  const v2X2 = ApexEngine.calculateMarkets(x2Pred, DEFAULT_ENGINE_SETTINGS, 'Alpha FC', 'Beta United', odds, {
    engineProfile: 'non_btts_v2',
    effectiveMinDepth: 6,
  });
  assert.ok(baseX2.mostLikelyOutcome && v2X2.mostLikelyOutcome);
  assert.equal(baseX2.mostLikelyOutcome.marketKey, 'DOUBLE_CHANCE_X2');
  assert.ok(
    (v2X2.mostLikelyOutcome.convictionScore ?? 1) < (baseX2.mostLikelyOutcome.convictionScore ?? 1) ||
      v2X2.mostLikelyOutcome.marketKey !== 'DOUBLE_CHANCE_X2'
  );
});
