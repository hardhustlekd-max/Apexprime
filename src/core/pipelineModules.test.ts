import test from 'node:test';
import assert from 'node:assert/strict';
import { isMatchStarted } from './dateUtils.js';
import { getFixtureSortableDateTime, getHydrationPriorityScore, sortFixturesForHydration } from './leaguePriority.js';
import { ApexEngine } from './poisson.js';
import { loggerService } from '../services/loggerService.js';
import { ServerEngine } from './serverEngine.js';
import { calculatePredictionMarkets, FRAGILE_BAND_KEYS, inferEffectiveMinDepthFromPrediction } from './poissonMarkets.js';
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
import { DEFAULT_ENGINE_SETTINGS, Fixture, HistoricalMatch, ScrapedMarketOdds } from './types.js';
import { evaluateFixtureForMarketFilter, scoreOverUnderCandidate } from './marketEvaluator.js';
import { runBacktestComparison } from './backtestComparison.js';
import { runRealModelWalkForwardBacktest } from './backtestEngine.js';
import { buildBacktestUploadPayload, compactBacktestExportPayload } from './backtestUpload.js';
import {
  BinaryCalibrationSample,
  CalibrationProfile,
  fitCalibrationProfileWithHoldout,
  getCalibrationProfileForRegime,
  OneX2CalibrationSample,
  setActiveCalibrationProfile,
} from './calibration.js';
import {
  applyManualLeagueRankingOverrides,
  countFilteredLiveScores,
  getCanonicalLeagueRankingsSummary,
  isLeagueRefMatch,
  matchesManualLeagueOverride,
  rankTopWinningLeagues,
  syncCatalogWithPersistedRankings,
} from './topWinningLeagues.js';
import {
  BACK_LAYER_PRIORITY,
  BackNavigationCoordinator,
  HistoryAdapter,
  NavViewSnapshot,
} from './mobileBackNavigation.js';
import {
  FULL_SYNC_STEP_TITLES,
  FULL_SYNC_MAX_DURATION_MS,
  JOB_INACTIVITY_TIMEOUT_MS,
} from '../services/syncJobService.js';
import { MelbetOddsService } from '../services/melbetOddsService.js';
import { isScrapingEnabled, setScrapingGateEnabled } from './scrapingGate.js';
import { diagnoseTeamHistoryMiss, getTeamHistoricalMatches } from './feedParser.js';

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

  // #1 (engineTuning): market blend tuned 0.54 -> 0.25-0.30, so paired BTTS
  // odds now close ~59% of the stats-vs-market gap instead of >75%.
  // The market still pulls the prediction, it no longer dominates it.
  assert.ok(distStats > 0.15, `Expected clear gap between stats BTTS and sharp market (${distStats})`);
  assert.ok(
    distAnchored < distStats * 0.6,
    `Expected sharp paired BTTS odds to close >40% of the gap (statsDist=${distStats.toFixed(4)}, anchoredDist=${distAnchored.toFixed(4)})`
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

  // #1 (engineTuning): market blend tuned 0.54 -> 0.25-0.30, so Totals logit
  // reconciliation now closes ~53% (O2.5) / ~38% (O3.5) of the stats-vs-market
  // gap, not >55%. The market still pulls the prediction, it no longer dominates it.
  assert.ok(
    o25DistAnchored < o25DistStats * 0.65,
    `Expected paired O2.5 odds to close >35% of gap (stats=${o25DistStats.toFixed(4)}, anchored=${o25DistAnchored.toFixed(4)})`
  );
  assert.ok(
    o35DistAnchored < o35DistStats * 0.65,
    `Expected paired O3.5 odds to close >35% of gap (stats=${o35DistStats.toFixed(4)}, anchored=${o35DistAnchored.toFixed(4)})`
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

test('symmetric log-space opponent scaling avoids Jensen upward drift on balanced noisy leagues', () => {
  // Construct a balanced league where every match averages 1.5 home + 1.0 away (2.50 total goals),
  // alternating high-scoring and low-scoring teams so raw defRatio/attRatio oscillate strongly around 1.0.
  const teams = ['Strong Attack', 'Leaky Defense', 'Stingy Defense', 'Weak Attack', 'Mid One', 'Mid Two'];
  const matches: HistoricalMatch[] = [];
  let idx = 0;
  for (let round = 0; round < 6; round++) {
    for (let i = 0; i < teams.length; i++) {
      for (let j = 0; j < teams.length; j++) {
        if (i === j) continue;
        // Symmetric extremes around mean 1.3 goals per team
        const isHighHome = i === 0 || j === 1;
        const isLowHome = i === 3 || j === 2;
        const fthg = isHighHome && !isLowHome ? 3 : isLowHome && !isHighHome ? 0 : 1;
        const isHighAway = j === 0 || i === 1;
        const isLowAway = j === 3 || i === 2;
        const ftag = isHighAway && !isLowAway ? 3 : isLowAway && !isHighAway ? 0 : 1;
        const month = String((Math.floor(idx / 28) % 6) + 1).padStart(2, '0');
        const day = String((idx % 28) + 1).padStart(2, '0');
        matches.push({
          id: `sym_${idx}`,
          div: 'SYM',
          leagueName: 'Symmetric Test League',
          season: '2025/2026',
          matchDate: `2026-${month}-${day}`,
          homeTeam: teams[i],
          awayTeam: teams[j],
          fthg,
          ftag,
          ftr: fthg > ftag ? 'H' : fthg < ftag ? 'A' : 'D',
        });
        idx++;
      }
    }
  }

  const empiricalTotalAvg =
    matches.reduce((sum, m) => sum + m.fthg + m.ftag, 0) / matches.length;

  let predSum = 0;
  let count = 0;
  for (let i = 0; i < teams.length; i++) {
    for (let j = 0; j < teams.length; j++) {
      if (i === j) continue;
      const { prediction } = ApexEngine.predictMatch(
        teams[i],
        teams[j],
        matches,
        DEFAULT_ENGINE_SETTINGS,
        null,
        matches,
        undefined,
        null,
        undefined,
        null,
        undefined,
        null,
        { calibrationProfile: null, beforeDate: '2026-12-01' }
      );
      predSum += (prediction.homeXG ?? 0) + (prediction.awayXG ?? 0);
      count++;
    }
  }
  const avgPredTotal = predSum / count;
  assert.ok(
    avgPredTotal <= empiricalTotalAvg * 1.06 && avgPredTotal >= empiricalTotalAvg * 0.90,
    `Expected average predicted total (${avgPredTotal.toFixed(3)}) close to empirical (${empiricalTotalAvg.toFixed(3)}) without Jensen upward drift`
  );
});

test('steamDeltaOver25 shifts O1.5/O2.5/O3.5 monotonically and paired OVER_45 pulls tail probabilities', () => {
  const history = createSampleHistory('E0', 'Premier League', 48);
  const baseOdds: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: '2026-07-01T00:00:00Z',
    homeOdds: 2.1,
    drawOdds: 3.4,
    awayOdds: 3.3,
    over15Odds: 1.25,
    under15Odds: 3.9,
    over25Odds: 1.85,
    under25Odds: 1.95,
    over35Odds: 3.1,
    under35Odds: 1.35,
    bttsYesOdds: 1.75,
    bttsNoOdds: 2.05,
  };

  const neutral = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    { ...baseOdds, steamDeltaOver25: 0 },
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01' }
  ).prediction;

  const steamUp = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    { ...baseOdds, steamDeltaOver25: 0.08 },
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01' }
  ).prediction;

  assert.ok(steamUp.over15Prob > neutral.over15Prob, 'expected steam up to raise O1.5');
  assert.ok(steamUp.over25Prob > neutral.over25Prob, 'expected steam up to raise O2.5');
  assert.ok(steamUp.over35Prob > neutral.over35Prob, 'expected steam up to raise O3.5');
  assert.ok(steamUp.over15Prob >= steamUp.over25Prob && steamUp.over25Prob >= steamUp.over35Prob);

  // Paired OVER_45 odds pulling tail higher vs lower
  const lowO45 = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    { ...baseOdds, over45Odds: 9.0, under45Odds: 1.05 },
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01' }
  ).prediction;

  const highO45 = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    { ...baseOdds, over45Odds: 3.1, under45Odds: 1.35 },
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01' }
  ).prediction;

  const sumOver45 = (mat: number[][]) => {
    let s = 0;
    for (let h = 0; h < mat.length; h++) {
      for (let a = 0; a < mat[h].length; a++) {
        if (h + a > 4.5) s += mat[h][a];
      }
    }
    return s;
  };
  assert.ok(
    sumOver45(highO45.probabilityMatrix) > sumOver45(lowO45.probabilityMatrix),
    'expected sharper OVER_45 odds to raise the 5+ goal tail'
  );
});

test('IPF keeps matrix O1.5, O2.5, and O3.5 aligned with headline probabilities under strong BTTS shifts', () => {
  const history = createSampleHistory('E0', 'Premier League', 48);
  const res = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    {
      provider: 'MELBET',
      fetchedAt: '2026-07-01T00:00:00Z',
      homeOdds: 2.05,
      drawOdds: 3.5,
      awayOdds: 3.45,
      over15Odds: 1.24,
      under15Odds: 4.0,
      over25Odds: 1.78,
      under25Odds: 2.05,
      over35Odds: 2.9,
      under35Odds: 1.42,
      bttsYesOdds: 1.30,
      bttsNoOdds: 3.5,
    },
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01' }
  ).prediction;

  const mat = res.probabilityMatrix;
  let matO15 = 0;
  let matO25 = 0;
  let matO35 = 0;
  for (let h = 0; h < mat.length; h++) {
    for (let a = 0; a < mat[h].length; a++) {
      if (h + a > 1.5) matO15 += mat[h][a];
      if (h + a > 2.5) matO25 += mat[h][a];
      if (h + a > 3.5) matO35 += mat[h][a];
    }
  }
  assert.ok(Math.abs(matO15 - res.over15Prob) < 0.015, `Matrix O1.5 ${matO15.toFixed(4)} vs headline ${res.over15Prob.toFixed(4)}`);
  assert.ok(Math.abs(matO25 - res.over25Prob) < 0.015, `Matrix O2.5 ${matO25.toFixed(4)} vs headline ${res.over25Prob.toFixed(4)}`);
  assert.ok(Math.abs(matO35 - res.over35Prob) < 0.015, `Matrix O3.5 ${matO35.toFixed(4)} vs headline ${res.over35Prob.toFixed(4)}`);
});

test('fitCalibrationProfileWithHoldout accepts helpful fits and reverts degraded markets to identity', () => {
  const n = 120;
  const oneX2: OneX2CalibrationSample[] = Array.from({ length: n }, (_, i) => ({
    pHome: 0.45,
    pDraw: 0.28,
    pAway: 0.27,
    actual: i % 3 === 0 ? 'H' : i % 3 === 1 ? 'D' : 'A',
  }));

  // Train slice strongly shifted upward (actual=1 ~85% when prob=0.50), holdout stays at 50% (well-calibrated) -> must revert to identity
  const degradedO25: BinaryCalibrationSample[] = Array.from({ length: n }, (_, i) => {
    const isTrain = i < 90;
    const actual: 0 | 1 = isTrain ? (i % 6 === 0 ? 0 : 1) : i % 2 === 0 ? 1 : 0;
    return { prob: 0.5, actual };
  });

  // Consistently miscalibrated across both train and holdout (actual=1 ~80% when prob=0.50) -> must accept recalibration
  const improvedO15: BinaryCalibrationSample[] = Array.from({ length: n }, (_, i) => ({
    prob: 0.5,
    actual: i % 5 === 0 ? 0 : 1,
  }));

  const map = new Map([
    ['OVER_25' as const, degradedO25],
    ['OVER_15' as const, improvedO15],
  ]);

  const profile = fitCalibrationProfileWithHoldout(oneX2, map, 'holdout_unit_v2', 'ODDS_ANCHORED', 0.25);
  assert.equal(profile.version, 'holdout_unit_v2');
  assert.equal(profile.binary.OVER_25?.slope, 1.0);
  assert.equal(profile.binary.OVER_25?.intercept, 0.0);
  assert.ok(
    (profile.binary.OVER_15?.intercept ?? 0) > 0.1,
    `Expected OVER_15 holdout-validated fit to shift upward, got ${JSON.stringify(profile.binary.OVER_15)}`
  );
});

test('runBacktestComparison deduplicates cross-prefix mb_/fs_ rows even with differing league names', () => {
  const history = createSampleHistory('E0', 'Premier League', 48);
  const payload = {
    exportedAt: '2026-07-02T00:00:00Z',
    predictions: [
      {
        fixtureId: 'fs_111111',
        league: 'kosovo_superleague',
        leagueName: 'Kosovo Superleague',
        matchDate: '2026-07-01',
        homeTeam: 'Alpha FC',
        awayTeam: 'Beta United',
        homeWinProb: 0.45,
        drawProb: 0.28,
        awayWinProb: 0.27,
        bttsProb: 0.52,
        over25Prob: 0.5,
        tipKey: 'HOME_WIN',
        status: 'PENDING',
      },
      {
        fixtureId: 'mb_999999',
        league: 'republic_of_kosovo_kosovo_superleague',
        leagueName: 'Republic of Kosovo. Kosovo Superleague',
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
    ],
  };

  const report = runBacktestComparison(payload, {
    historicalMatchesOverride: history,
    settingsOverride: DEFAULT_ENGINE_SETTINGS,
    useCalibration: false,
    useMelbetOdds: false,
  });

  assert.equal(report.success, true);
  assert.equal(report.summary.duplicatesRemovedCount, 1);
  assert.equal(report.summary.comparedCount, 1);
  assert.equal(report.comparisons[0].fixtureId, 'mb_999999');
});

test('OVER_15 primary-pick selection trims safe boost below 2.45 total xG', () => {
  const history = createSampleHistory('E0', 'Premier League', 48);
  const { prediction } = ApexEngine.predictMatch('Alpha FC', 'Beta United', history, DEFAULT_ENGINE_SETTINGS);

  // Build synthetic prediction right at 2.38 total xG with strong DOUBLE_CHANCE_1X vs OVER_15
  const syntheticPred = {
    ...prediction,
    homeXG: 1.48,
    awayXG: 0.90,
    homeWinProb: 0.54,
    drawProb: 0.24,
    awayWinProb: 0.22,
    over15Prob: 0.72,
    over25Prob: 0.46,
    over35Prob: 0.24,
    bttsProb: 0.48,
    xgBreakdown: prediction.xgBreakdown
      ? {
          ...prediction.xgBreakdown,
          homeRawXG: 1.48,
          awayRawXG: 0.90,
        }
      : undefined,
  };

  // Best-pick fix 1: the ranking assertion needs real Melbet odds — the
  // 1.20 floor now fails closed without them, so a no-odds call yields no
  // MLO at all. Odds below are ~fair for the synthetic probs, so the
  // ranking logic under test is unchanged.
  const agreeingOdds: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: '2026-07-01T00:00:00Z',
    homeOdds: 1.85,
    drawOdds: 4.17,
    awayOdds: 4.55,
    dc1XOdds: 1.28,
    dcX2Odds: 2.17,
    over15Odds: 1.39,
    under15Odds: 3.57,
    over25Odds: 2.17,
    under25Odds: 1.85,
    over35Odds: 4.17,
    under35Odds: 1.32,
    bttsYesOdds: 2.08,
    bttsNoOdds: 1.92,
  };

  const { mostLikelyOutcome } = calculatePredictionMarkets(
    syntheticPred,
    DEFAULT_ENGINE_SETTINGS,
    'Alpha FC',
    'Beta United',
    agreeingOdds,
    { effectiveMinDepth: 6 }
  );

  assert.ok(mostLikelyOutcome, 'expected a primary pick');
  assert.notEqual(
    mostLikelyOutcome!.marketKey,
    'OVER_15',
    `Expected DOUBLE_CHANCE_1X to beat OVER_15 at 2.38 xG after boost trim, got ${mostLikelyOutcome!.marketKey}`
  );
});

test('applyManualLeagueRankingOverrides supports manual add/remove while preserving mutual exclusivity and sequential ranks', () => {
  const autoRanked = rankTopWinningLeagues([
    { code: 'E0', name: 'Premier League', country: 'England', won: 18, lost: 4 },
    { code: 'SP1', name: 'La Liga', country: 'Spain', won: 14, lost: 5 },
    { code: 'F1', name: 'Ligue 1', country: 'France', won: 5, lost: 15 },
    { code: 'D2', name: '2. Bundesliga', country: 'Germany', won: 6, lost: 6 },
    { code: 'CUSTOM_L', name: 'Custom Cup', country: 'World', won: 0, lost: 0 },
  ]);

  const withOverrides = applyManualLeagueRankingOverrides(autoRanked, [
    // Manually remove auto-ranked Premier League from Top Winning
    {
      leagueKey: 'england::premier league',
      leagueCode: 'E0',
      leagueName: 'Premier League',
      country: 'England',
      tier: 'NEUTRAL',
      updatedAt: '2026-12-24T00:00:00Z',
    },
    // Manually move 2. Bundesliga into Most Losing
    {
      leagueKey: 'germany::2. bundesliga',
      leagueCode: 'D2',
      leagueName: '2. Bundesliga',
      country: 'Germany',
      tier: 'MOST_LOSING',
      updatedAt: '2026-12-24T00:00:00Z',
    },
    // Manually add zero-outcome Custom Cup to Top Winning
    {
      leagueKey: 'world::custom cup',
      leagueCode: 'CUSTOM_L',
      leagueName: 'Custom Cup',
      country: 'World',
      tier: 'TOP_WINNING',
      updatedAt: '2026-12-24T00:00:00Z',
    },
  ]);

  const pl = withOverrides.find((x) => x.code === 'E0')!;
  const laLiga = withOverrides.find((x) => x.code === 'SP1')!;
  const ligue1 = withOverrides.find((x) => x.code === 'F1')!;
  const bundes2 = withOverrides.find((x) => x.code === 'D2')!;
  const custom = withOverrides.find((x) => x.code === 'CUSTOM_L')!;

  assert.equal(pl.isTopWinning, false);
  assert.equal(pl.isMostLosing, false);
  assert.equal(pl.manualOverride, 'NEUTRAL');

  // Auto-ranked La Liga becomes Top #1; manually added Custom Cup becomes Top #2
  assert.equal(laLiga.isTopWinning, true);
  assert.equal(laLiga.topWinningRank, 1);
  assert.equal(custom.isTopWinning, true);
  assert.equal(custom.topWinningRank, 2);
  assert.equal(custom.manualOverride, 'TOP_WINNING');

  // Auto-ranked Ligue 1 stays Losing #1; manually added 2. Bundesliga becomes Losing #2
  assert.equal(ligue1.isMostLosing, true);
  assert.equal(ligue1.mostLosingRank, 1);
  assert.equal(bundes2.isMostLosing, true);
  assert.equal(bundes2.mostLosingRank, 2);
  assert.equal(bundes2.manualOverride, 'MOST_LOSING');

  // Strict mutual exclusivity across every league
  for (const row of withOverrides) {
    assert.equal(row.isTopWinning && row.isMostLosing, false);
  }
});

test('isLeagueRefMatch and matchesManualLeagueOverride prevent cross-country Premier League collisions while preserving code aliases', () => {
  const engPlRef = { code: 'E0', name: 'Premier League', country: 'England' };

  assert.equal(
    isLeagueRefMatch(engPlRef, 'england_premier_league', 'England: Premier League', 'England'),
    true
  );
  assert.equal(
    isLeagueRefMatch(engPlRef, 'ukraine_premier_league', 'Ukraine: Premier League', 'Ukraine'),
    false
  );
  assert.equal(
    isLeagueRefMatch(engPlRef, 'egypt_premier_league', 'Egypt. Premier League', 'Egypt'),
    false
  );
  assert.equal(
    isLeagueRefMatch(engPlRef, 'E1', 'England: Championship', 'England'),
    false
  );

  const manualOverride = {
    leagueKey: 'england::premier league',
    leagueCode: 'E0',
    leagueName: 'Premier League',
    country: 'England',
  };
  assert.equal(
    matchesManualLeagueOverride(manualOverride, 'england_premier_league', 'Premier League', 'England'),
    true
  );
  assert.equal(
    matchesManualLeagueOverride(manualOverride, 'ukraine_premier_league', 'Premier League', 'Ukraine'),
    false
  );
});

test('syncCatalogWithPersistedRankings strips removed flags, keeps country safety, and appends 0-match manual additions', () => {
  const baseCatalog = [
    {
      code: 'E0',
      name: 'Premier League',
      country: 'England',
      isTopWinning: true,
      topWinningRank: 1,
      historyWon: 12,
      historyLost: 4,
      historySettled: 16,
      historyWinRate: 75,
    },
    {
      code: 'ukraine_premier_league',
      name: 'Premier League',
      country: 'Ukraine',
      isTopWinning: false,
      isMostLosing: false,
    },
    {
      code: 'F1',
      name: 'Ligue 1',
      country: 'France',
      isMostLosing: true,
      mostLosingRank: 1,
      historyWon: 4,
      historyLost: 12,
      historySettled: 16,
      historyLossRate: 75,
    },
  ];

  const persistedRankings = {
    success: true,
    sqliteBlocked: false,
    totalLeagues: 3,
    topWinningCount: 1,
    mostLosingCount: 1,
    importedLeaguesCount: 0,
    manualOverridesCount: 2,
    rankings: [
      // England Premier League manually removed (NEUTRAL)
      {
        leagueKey: 'england::premier league',
        leagueCode: 'E0',
        leagueName: 'Premier League',
        country: 'England',
        dbWon: 12,
        dbLost: 4,
        dbVoid: 0,
        importedWon: 0,
        importedLost: 0,
        importedVoid: 0,
        totalWon: 12,
        totalLost: 4,
        totalVoid: 0,
        settledCount: 16,
        winRate: 75,
        lossRate: 25,
        wilsonScore: 0.58,
        lossWilsonScore: 0.14,
        isTopWinning: false,
        isMostLosing: false,
        manualOverride: 'NEUTRAL' as const,
        updatedAt: '2026-12-24T00:00:00Z',
      },
      // Manual 0-match league added to Top Winning (not in baseCatalog)
      {
        leagueKey: 'brazil::serie a',
        leagueCode: 'brazil_serie_a',
        leagueName: 'Serie A',
        country: 'Brazil',
        dbWon: 0,
        dbLost: 0,
        dbVoid: 0,
        importedWon: 0,
        importedLost: 0,
        importedVoid: 0,
        totalWon: 0,
        totalLost: 0,
        totalVoid: 0,
        settledCount: 0,
        winRate: 0,
        lossRate: 0,
        wilsonScore: 0,
        lossWilsonScore: 0,
        isTopWinning: true,
        topWinningRank: 1,
        isMostLosing: false,
        manualOverride: 'TOP_WINNING' as const,
        updatedAt: '2026-12-24T00:00:00Z',
      },
      // Ligue 1 remains Most Losing #1
      {
        leagueKey: 'france::ligue 1',
        leagueCode: 'F1',
        leagueName: 'Ligue 1',
        country: 'France',
        dbWon: 4,
        dbLost: 12,
        dbVoid: 0,
        importedWon: 0,
        importedLost: 0,
        importedVoid: 0,
        totalWon: 4,
        totalLost: 12,
        totalVoid: 0,
        settledCount: 16,
        winRate: 25,
        lossRate: 75,
        wilsonScore: 0.14,
        lossWilsonScore: 0.58,
        isTopWinning: false,
        isMostLosing: true,
        mostLosingRank: 1,
        updatedAt: '2026-12-24T00:00:00Z',
      },
    ],
  };

  const synced = syncCatalogWithPersistedRankings(baseCatalog, persistedRankings);
  const eng = synced.find((l) => l.code === 'E0')!;
  const ukr = synced.find((l) => l.code === 'ukraine_premier_league')!;
  const fra = synced.find((l) => l.code === 'F1')!;
  const bra = synced.find((l) => l.code === 'brazil_serie_a')!;

  assert.equal(eng.isTopWinning, false);
  assert.equal(eng.topWinningRank, undefined);
  assert.equal(eng.isMostLosing, false);
  assert.equal(ukr.isTopWinning, false);
  assert.equal(ukr.isMostLosing, false);
  assert.equal(fra.isMostLosing, true);
  assert.equal(fra.mostLosingRank, 1);
  assert.ok(bra, 'Expected 0-match manually added league to be appended to catalog');
  assert.equal(bra.isTopWinning, true);
  assert.equal(bra.topWinningRank, 1);
  assert.equal(bra.country, 'Brazil');
});

test('syncCatalogWithPersistedRankings and getCanonicalLeagueRankingsSummary preserve strict 1:1 rank counts even with catalog aliases', () => {
  const baseCatalog = [
    // Alias appearing BEFORE canonical code E0
    { code: 'england_premier_league', name: 'Premier League', country: 'England' },
    { code: 'E0', name: 'Premier League', country: 'England' },
    { code: 'europe_champions_league_league_phase', name: 'Champions League - League Phase', country: 'Europe' },
    { code: 'UCL', name: 'Champions League', country: 'Europe' },
    { code: 'F1', name: 'Ligue 1', country: 'France' },
    { code: 'france_ligue_1', name: 'Ligue 1', country: 'France' },
  ];

  const persistedRankings = {
    success: true,
    sqliteBlocked: false,
    totalLeagues: 3,
    topWinningCount: 2,
    mostLosingCount: 1,
    importedLeaguesCount: 0,
    manualOverridesCount: 0,
    rankings: [
      {
        leagueKey: 'england::premier league',
        leagueCode: 'E0',
        leagueName: 'Premier League',
        country: 'England',
        dbWon: 20,
        dbLost: 4,
        dbVoid: 0,
        importedWon: 0,
        importedLost: 0,
        importedVoid: 0,
        totalWon: 20,
        totalLost: 4,
        totalVoid: 0,
        settledCount: 24,
        winRate: 83.3,
        lossRate: 16.7,
        wilsonScore: 0.71,
        lossWilsonScore: 0.1,
        isTopWinning: true,
        topWinningRank: 1,
        isMostLosing: false,
        updatedAt: '2026-12-24T00:00:00Z',
      },
      {
        leagueKey: 'europe::champions league',
        leagueCode: 'UCL',
        leagueName: 'Champions League',
        country: 'Europe',
        dbWon: 14,
        dbLost: 4,
        dbVoid: 0,
        importedWon: 0,
        importedLost: 0,
        importedVoid: 0,
        totalWon: 14,
        totalLost: 4,
        totalVoid: 0,
        settledCount: 18,
        winRate: 77.8,
        lossRate: 22.2,
        wilsonScore: 0.63,
        lossWilsonScore: 0.14,
        isTopWinning: true,
        topWinningRank: 2,
        isMostLosing: false,
        updatedAt: '2026-12-24T00:00:00Z',
      },
      {
        leagueKey: 'france::ligue 1',
        leagueCode: 'F1',
        leagueName: 'Ligue 1',
        country: 'France',
        dbWon: 3,
        dbLost: 15,
        dbVoid: 0,
        importedWon: 0,
        importedLost: 0,
        importedVoid: 0,
        totalWon: 3,
        totalLost: 15,
        totalVoid: 0,
        settledCount: 18,
        winRate: 16.7,
        lossRate: 83.3,
        wilsonScore: 0.1,
        lossWilsonScore: 0.69,
        isTopWinning: false,
        isMostLosing: true,
        mostLosingRank: 1,
        updatedAt: '2026-12-24T00:00:00Z',
      },
    ],
  };

  const synced = syncCatalogWithPersistedRankings(baseCatalog, persistedRankings);
  const flaggedWinners = synced.filter((l) => l.isTopWinning);
  const flaggedLosers = synced.filter((l) => l.isMostLosing);

  assert.equal(flaggedWinners.length, 2, 'Expected exactly 2 Top Winning entries in synced catalog');
  assert.equal(flaggedLosers.length, 1, 'Expected exactly 1 Most Losing entry in synced catalog');
  assert.deepEqual(
    flaggedWinners.map((w) => w.code).sort(),
    ['E0', 'UCL'],
    'Canonical codes must claim Top Winning ranks before aliases'
  );
  assert.deepEqual(flaggedLosers.map((l) => l.code), ['F1']);

  const canonicalSummary = getCanonicalLeagueRankingsSummary(synced, persistedRankings);
  assert.equal(canonicalSummary.topWinningCount, 2);
  assert.equal(canonicalSummary.mostLosingCount, 1);
  assert.equal(canonicalSummary.topWinningRefs.length, 2);
  assert.equal(canonicalSummary.mostLosingRefs.length, 1);

  // Fallback when persistedRankings is blocked uses deduplicated synced catalog cleanly
  const blockedSummary = getCanonicalLeagueRankingsSummary(synced, {
    ...persistedRankings,
    sqliteBlocked: true,
  });
  assert.equal(blockedSummary.topWinningCount, 2);
  assert.equal(blockedSummary.mostLosingCount, 1);
});

test('countFilteredLiveScores mirrors server live filters across league scopes, volatile exclusion, and search', () => {
  const sampleLiveScores = [
    {
      fixtureId: 'fs_1',
      league: 'E0',
      leagueName: 'England: Premier League',
      homeTeam: 'Arsenal',
      awayTeam: 'Chelsea',
      homeScore: 1,
      awayScore: 0,
      minute: 42,
      status: 'FIRST_HALF' as const,
    },
    {
      fixtureId: 'fs_2',
      league: 'E1',
      leagueName: 'England: Championship',
      homeTeam: 'Leeds',
      awayTeam: 'Burnley',
      homeScore: 0,
      awayScore: 0,
      minute: 21,
      status: 'FIRST_HALF' as const,
    },
    {
      fixtureId: 'fs_3',
      league: 'F1',
      leagueName: 'France: Ligue 1',
      homeTeam: 'Lyon',
      awayTeam: 'Nice',
      homeScore: 2,
      awayScore: 1,
      minute: 67,
      status: 'SECOND_HALF' as const,
    },
    {
      fixtureId: 'fs_4',
      league: 'SIM_VFL',
      leagueName: 'Virtual Football League',
      homeTeam: 'Virt A',
      awayTeam: 'Virt B',
      homeScore: 1,
      awayScore: 1,
      minute: 30,
      status: 'FIRST_HALF' as const,
    },
  ];

  const topWinningRefs = [
    { code: 'E0', name: 'Premier League', country: 'England', won: 10, lost: 2, settled: 12, winRate: 83.3, topWinningRank: 1 },
  ];
  const mostLosingRefs = [
    { code: 'F1', name: 'Ligue 1', country: 'France', won: 2, lost: 10, settled: 12, lossRate: 83.3, mostLosingRank: 1 },
  ];
  const favorites = [{ code: 'F1', name: 'Ligue 1', country: 'France', addedAt: 1 }];

  // ALL includes E1 (volatile) and excludes SIM_VFL (simulation) -> 3 matches
  assert.equal(
    countFilteredLiveScores(sampleLiveScores, { selectedLeague: 'ALL' }),
    3
  );
  assert.equal(
    countFilteredLiveScores(sampleLiveScores, { selectedLeague: 'TOP_WINNING', topWinningRefs }),
    1
  );
  assert.equal(
    countFilteredLiveScores(sampleLiveScores, {
      selectedLeague: 'EXCLUDE_LOSING',
      mostLosingRefs,
    }),
    2
  );
  assert.equal(
    countFilteredLiveScores(sampleLiveScores, { selectedLeague: 'FAVORITES', favorites }),
    1
  );
  assert.equal(
    countFilteredLiveScores(sampleLiveScores, {
      selectedLeague: 'ALL',
      searchQuery: 'arsenal',
    }),
    1
  );
});

function createMockHistoryAdapter() {
  const stack: any[] = [null];
  let index = 0;
  let listener: ((event: { state?: any }) => void) | null = null;
  let pushCalls = 0;
  let backCalls = 0;
  const goDeltas: number[] = [];

  const adapter: HistoryAdapter = {
    getState: () => stack[index] ?? null,
    pushState: (state) => {
      pushCalls += 1;
      stack.splice(index + 1);
      stack.push(state);
      index = stack.length - 1;
    },
    back: () => {
      backCalls += 1;
      if (index > 0) {
        index -= 1;
        listener?.({ state: stack[index] });
      }
    },
    go: (delta: number) => {
      goDeltas.push(delta);
      const next = Math.max(0, Math.min(stack.length - 1, index + delta));
      if (next !== index) {
        index = next;
        listener?.({ state: stack[index] });
      }
    },
    addPopStateListener: (fn) => {
      listener = fn;
      return () => {
        if (listener === fn) listener = null;
      };
    },
  };

  return {
    adapter,
    simulateHardwareBack: () => {
      if (index > 0) {
        index -= 1;
        listener?.({ state: stack[index] });
        return true;
      }
      return false;
    },
    getIndex: () => index,
    getStackLength: () => stack.length,
    getCounts: () => ({ pushCalls, backCalls, goDeltas: [...goDeltas] }),
  };
}

test('BackNavigationCoordinator unwinds modals, stacked drawers, and tab/scope history top-to-bottom without closing root', () => {
  const mock = createMockHistoryAdapter();
  const coordinator = new BackNavigationCoordinator(mock.adapter, 'test_sess');
  const events: string[] = [];

  let currentView: NavViewSnapshot = { activeTab: 'FIXTURES', activeScope: 'UPCOMING' };
  coordinator.setRestoreViewHandler((snap) => {
    currentView = snap;
    events.push(`restore:${snap.activeTab}:${snap.activeScope}`);
  });

  // Switch UPCOMING -> LIVE, then FIXTURES -> HISTORY
  coordinator.pushViewHistory({ activeTab: 'FIXTURES', activeScope: 'UPCOMING' });
  currentView = { activeTab: 'FIXTURES', activeScope: 'LIVE' };
  coordinator.pushViewHistory({ activeTab: 'FIXTURES', activeScope: 'LIVE' });
  currentView = { activeTab: 'HISTORY', activeScope: 'LIVE' };

  // Open MatchDetailDrawer, then TeamProfileDrawer on top with 2 teams, then a Modal above all
  coordinator.registerOrUpdateLayer({
    id: 'match-detail',
    priority: BACK_LAYER_PRIORITY.DRAWER_DETAIL,
    onBack: () => {
      events.push('close:match-detail');
      coordinator.unregisterLayer('match-detail');
    },
  });
  coordinator.registerOrUpdateLayer({
    id: 'team-profile',
    priority: BACK_LAYER_PRIORITY.DRAWER_DETAIL_TOP,
    steps: 2,
    touch: true,
    onBack: () => {
      events.push('back:team-profile');
    },
  });
  coordinator.registerOrUpdateLayer({
    id: 'confirm-modal',
    priority: BACK_LAYER_PRIORITY.MODAL,
    onBack: () => {
      events.push('close:confirm-modal');
      coordinator.unregisterLayer('confirm-modal');
    },
  });
  coordinator.flushReconcile();

  assert.equal(mock.getIndex(), 6);

  // 1. Hardware Back closes ConfirmModal first
  assert.equal(mock.simulateHardwareBack(), true);
  coordinator.flushReconcile();
  assert.deepEqual(events.slice(-1), ['close:confirm-modal']);

  // 2. Hardware Back steps TeamProfileDrawer stack 2 -> 1
  assert.equal(mock.simulateHardwareBack(), true);
  coordinator.registerOrUpdateLayer({
    id: 'team-profile',
    priority: BACK_LAYER_PRIORITY.DRAWER_DETAIL_TOP,
    steps: 1,
    onBack: () => {
      events.push('close:team-profile');
      coordinator.unregisterLayer('team-profile');
    },
  });
  coordinator.flushReconcile();
  assert.deepEqual(events.slice(-1), ['back:team-profile']);

  // 3. Hardware Back closes TeamProfileDrawer (1 -> 0)
  assert.equal(mock.simulateHardwareBack(), true);
  coordinator.flushReconcile();
  assert.deepEqual(events.slice(-1), ['close:team-profile']);

  // 4. Hardware Back closes MatchDetailDrawer
  assert.equal(mock.simulateHardwareBack(), true);
  coordinator.flushReconcile();
  assert.deepEqual(events.slice(-1), ['close:match-detail']);

  // 5. Hardware Back restores FIXTURES:LIVE
  assert.equal(mock.simulateHardwareBack(), true);
  coordinator.flushReconcile();
  assert.deepEqual(currentView, { activeTab: 'FIXTURES', activeScope: 'LIVE' });

  // 6. Hardware Back restores FIXTURES:UPCOMING back to index 0 cleanly
  assert.equal(mock.simulateHardwareBack(), true);
  coordinator.flushReconcile();
  assert.deepEqual(currentView, { activeTab: 'FIXTURES', activeScope: 'UPCOMING' });
  assert.equal(mock.getIndex(), 0);

  coordinator.destroy();
});

test('BackNavigationCoordinator preserves history depth on synchronous modal swap and rewinds cleanly on programmatic multi-step close', () => {
  const mock = createMockHistoryAdapter();
  const coordinator = new BackNavigationCoordinator(mock.adapter, 'swap_sess');

  coordinator.registerOrUpdateLayer({
    id: 'filter-modal',
    priority: BACK_LAYER_PRIORITY.MODAL,
    onBack: () => coordinator.unregisterLayer('filter-modal'),
  });
  coordinator.flushReconcile();
  const countsAfterOpen = mock.getCounts();
  assert.equal(countsAfterOpen.pushCalls, 1);
  assert.equal(mock.getIndex(), 1);

  // Swap FilterModal -> LeagueSelectorModal without flushing in between
  coordinator.unregisterLayer('filter-modal');
  coordinator.registerOrUpdateLayer({
    id: 'league-modal',
    priority: BACK_LAYER_PRIORITY.MODAL,
    onBack: () => coordinator.unregisterLayer('league-modal'),
  });
  coordinator.flushReconcile();

  const countsAfterSwap = mock.getCounts();
  assert.equal(countsAfterSwap.pushCalls, 1, 'Swapping modals must not push duplicate history entries');
  assert.equal(countsAfterSwap.backCalls, 0, 'Swapping modals must not trigger history.back()');
  assert.equal(mock.getIndex(), 1);

  // Programmatically close LeagueModal via UI X button and open 3-step TeamProfileDrawer
  coordinator.unregisterLayer('league-modal');
  coordinator.flushReconcile();
  assert.equal(mock.getIndex(), 0);

  coordinator.registerOrUpdateLayer({
    id: 'team-profile',
    priority: BACK_LAYER_PRIORITY.DRAWER_DETAIL_TOP,
    steps: 3,
    onBack: () => {},
  });
  coordinator.flushReconcile();
  assert.equal(mock.getIndex(), 3);

  // Closing the 3-step drawer via UI X rewinds cleanly in one go(-3)
  coordinator.unregisterLayer('team-profile');
  coordinator.flushReconcile();
  assert.equal(mock.getIndex(), 0);
  assert.deepEqual(mock.getCounts().goDeltas, [-3]);
  assert.equal(coordinator.getSnapshotDebugState().pendingProgrammaticBacks, 0);

  coordinator.destroy();
});

test('Phase 1: OVER_UNDER scoring penalizes coin-flips and short-odds negative-EV traps', () => {
  const odds: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: '2026-07-01T00:00:00Z',
    over15Odds: 1.18,
    under15Odds: 4.5,
    over25Odds: 1.72,
    under25Odds: 2.12,
    over35Odds: 2.85,
    under35Odds: 1.42,
  };

  // Coin-flip 56% receives a material penalty below its raw 0.56 probability
  const coinFlipScore = scoreOverUnderCandidate('OVER_25', 0.56, 1.72, odds);
  assert.ok(coinFlipScore < 0.55, `Expected coin-flip penalty below 0.55, got ${coinFlipScore}`);

  // Short-odds negative-EV OVER_15 (0.72 * 1.18 = 0.85, vs market fair ~0.79) must lose to fair-value UNDER_35 (0.70 * 1.42 = 0.994)
  const badO15Score = scoreOverUnderCandidate('OVER_15', 0.72, 1.18, odds);
  const fairU35Score = scoreOverUnderCandidate('UNDER_35', 0.70, 1.42, odds);
  assert.ok(
    fairU35Score > badO15Score,
    `Expected fair UNDER_35 (${fairU35Score.toFixed(4)}) to outscore -EV OVER_15 (${badO15Score.toFixed(4)})`
  );

  // evaluateFixtureForMarketFilter respects EV/divergence quality over raw probability argmax
  const fixture = {
    id: 'fx_ou_gate',
    league: 'E0',
    leagueName: 'Premier League',
    homeTeam: 'Alpha FC',
    awayTeam: 'Beta United',
    matchDate: '2026-07-02',
    status: 'SCHEDULED',
    marketOdds: odds,
    prediction: {
      homeWinProb: 0.45,
      drawProb: 0.28,
      awayWinProb: 0.27,
      over15Prob: 0.72,
      over25Prob: 0.48,
      over35Prob: 0.30,
      bttsProb: 0.52,
      homeXG: 1.25,
      awayXG: 1.05,
      topCorrectScores: [],
      homeAttackStrength: 1.0,
      homeDefenseStrength: 1.0,
      awayAttackStrength: 1.0,
      awayDefenseStrength: 1.0,
      homeFormMultiplier: 1.0,
      awayFormMultiplier: 1.0,
      headToHeadAdvantage: 0,
      confidenceScore: 70,
    },
    markets: [
      { key: 'OVER_15', name: 'Over 1.5 Goals', category: 'OVER_UNDER', probability: 0.72, marketOdds: 1.18 },
      { key: 'UNDER_35', name: 'Under 3.5 Goals', category: 'OVER_UNDER', probability: 0.70, marketOdds: 1.42 },
    ],
  } as unknown as Fixture;

  const pick = evaluateFixtureForMarketFilter(fixture, 'OVER_UNDER', 'AUTO');
  assert.equal(pick.hasMatch, true);
  assert.equal(pick.pickKey, 'UNDER_35');

  // Primary market selector skips/downgrades coin-flip Totals vs fair 1X2
  const history = createSampleHistory('E0', 'Premier League', 48);
  const { prediction } = ApexEngine.predictMatch('Alpha FC', 'Beta United', history);
  const res = ApexEngine.calculateMarkets(
    { ...prediction, over15Prob: 0.58, over25Prob: 0.58, over35Prob: 0.45 },
    DEFAULT_ENGINE_SETTINGS,
    'Alpha FC',
    'Beta United',
    null
  );
  if (res.mostLikelyOutcome && ['OVER_15', 'OVER_25', 'UNDER_25'].includes(res.mostLikelyOutcome.marketKey)) {
    assert.ok(
      res.mostLikelyOutcome.convictionTier === 'SKIP' || res.mostLikelyOutcome.probability >= 0.60,
      'Actionable goal-total primary pick must clear 60% floor'
    );
  }
});

test('Phase 2: shot telemetry normalization keeps predicted total goals aligned with empirical league goal rate', () => {
  const teams = ['Shot A', 'Shot B', 'Shot C', 'Shot D', 'Shot E', 'Shot F'];
  const matches: HistoricalMatch[] = [];
  let idx = 0;
  for (let round = 0; round < 6; round++) {
    for (let i = 0; i < teams.length; i++) {
      for (let j = i + 1; j < teams.length; j++) {
        idx++;
        const day = String((idx % 28) + 1).padStart(2, '0');
        const month = String(((Math.floor(idx / 28) % 6) + 1)).padStart(2, '0');
        // Realistic ~2.60 goals/match league with typical 12 total shots / 4.5 SoT / 5 corners per team
        const fthg = idx % 3 === 0 ? 2 : 1;
        const ftag = idx % 2 === 0 ? 1 : 1;
        matches.push({
          id: `shot_${idx}`,
          div: 'SHOT_TEST',
          leagueName: 'Shot Normalized League',
          season: '2025/2026',
          matchDate: `2026-${month}-${day}`,
          homeTeam: round % 2 === 0 ? teams[i] : teams[j],
          awayTeam: round % 2 === 0 ? teams[j] : teams[i],
          fthg,
          ftag,
          ftr: fthg > ftag ? 'H' : fthg < ftag ? 'A' : 'D',
          hs: 12,
          asShots: 11,
          hst: 5,
          ast: 4,
          cornersHome: 5,
          cornersAway: 5,
        });
      }
    }
  }
  const empiricalAvg = matches.reduce((s, m) => s + m.fthg + m.ftag, 0) / matches.length;
  const { prediction } = ApexEngine.predictMatch('Shot A', 'Shot B', matches, DEFAULT_ENGINE_SETTINGS, null, matches);
  const predTotal = prediction.homeXG + prediction.awayXG;
  assert.ok(
    predTotal >= empiricalAvg * 0.88 && predTotal <= empiricalAvg * 1.12,
    `Shot-normalized predicted total (${predTotal.toFixed(2)}) must stay aligned with empirical league avg (${empiricalAvg.toFixed(2)})`
  );
});

test('Phase 3: single-side O/U odds anchor Totals, BTTS obeys <= Over1.5 feasibility, and holdout Platt works at 45+ samples', () => {
  const history = createSampleHistory('E0', 'Premier League', 48);
  const statsOnly = ApexEngine.predictMatch(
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
  ).prediction;

  // Single-side over25Odds (no under25Odds pair) still shifts over25Prob toward implied market line
  const singleSideO25 = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    {
      provider: 'MELBET',
      fetchedAt: '2026-07-01T00:00:00Z',
      homeOdds: 2.1,
      drawOdds: 3.4,
      awayOdds: 3.3,
      over25Odds: 1.42,
    },
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01' }
  ).prediction;
  assert.ok(
    singleSideO25.over25Prob > statsOnly.over25Prob + 0.08,
    `Single-side over25Odds=1.42 should raise over25Prob above stats (${statsOnly.over25Prob} -> ${singleSideO25.over25Prob})`
  );

  // Impossible BTTS > Over 1.5 market stress maintains physical probability ordering (BTTS <= Over 1.5)
  const extremeBtts = ApexEngine.predictMatch(
    'Alpha FC',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    {
      provider: 'MELBET',
      fetchedAt: '2026-07-01T00:00:00Z',
      homeOdds: 2.5,
      drawOdds: 3.1,
      awayOdds: 2.9,
      over15Odds: 1.58,
      under15Odds: 2.35,
      bttsYesOdds: 1.20,
      bttsNoOdds: 4.40,
    },
    undefined,
    null,
    { calibrationProfile: null, beforeDate: '2026-07-01' }
  ).prediction;
  assert.ok(
    extremeBtts.bttsProb <= extremeBtts.over15Prob + 0.01,
    `BTTS (${extremeBtts.bttsProb}) must obey Over1.5 feasibility ceiling (${extremeBtts.over15Prob})`
  );

  // Holdout calibration accepts helpful 45-sample market fits cleanly
  const oneX2Small: OneX2CalibrationSample[] = Array.from({ length: 45 }, (_, i) => ({
    pHome: 0.44,
    pDraw: 0.28,
    pAway: 0.28,
    actual: i % 3 === 0 ? 'H' : i % 3 === 1 ? 'D' : 'A',
  }));
  const goodO25Small: BinaryCalibrationSample[] = Array.from({ length: 45 }, (_, i) => ({
    prob: 0.50,
    actual: i % 5 === 0 ? 0 : 1,
  }));
  const smallProfile = fitCalibrationProfileWithHoldout(
    oneX2Small,
    new Map([['OVER_25' as const, goodO25Small]]),
    'small_holdout_v1',
    'STATS_ONLY',
    0.25
  );
  assert.ok(
    (smallProfile.binary.OVER_25?.intercept ?? 0) > 0.03,
    `Holdout validator should calibrate 45-sample consistent bias instead of returning identity, got ${JSON.stringify(smallProfile.binary.OVER_25)}`
  );
});

test('Phase 4: learnLeagueRules computes O/U penalties & goal bias and walk-forward reports all 6 O/U lines', () => {
  const history = createSampleHistory('OU_LG', 'Test O/U League', 60);
  const settledOuLosses: Fixture[] = Array.from({ length: 10 }, (_, i) => ({
    id: `set_ou_${i}`,
    providerId: `set_ou_${i}`,
    league: 'OU_LG',
    leagueName: 'Test O/U League',
    homeTeam: 'Alpha FC',
    awayTeam: 'Beta United',
    matchDate: `2026-07-${String(i + 1).padStart(2, '0')}`,
    kickOffTime: '15:00',
    status: 'FINISHED',
    score: { home: 1, away: 0 }, // 1 total goal
    prediction: {
      homeWinProb: 0.5,
      drawProb: 0.25,
      awayWinProb: 0.25,
      over15Prob: 0.78,
      over25Prob: 0.56,
      over35Prob: 0.34,
      bttsProb: 0.48,
      homeXG: 1.9,
      awayXG: 1.2, // pred total 3.1 vs actual 1.0 -> +2.1 bias
      topCorrectScores: [],
      homeAttackStrength: 1.1,
      homeDefenseStrength: 1.0,
      awayAttackStrength: 1.0,
      awayDefenseStrength: 1.0,
      homeFormMultiplier: 1.0,
      awayFormMultiplier: 1.0,
      headToHeadAdvantage: 0,
      confidenceScore: 76,
      probabilityMatrix: [],
    },
    mostLikelyOutcome: {
      marketKey: 'OVER_15',
      label: 'Over 1.5 Goals',
      selection: 'Over 1.5 Goals',
      commentary: 'Test O/U settlement fixture',
      probability: 0.78,
    },
  }));

  const learned = learnLeagueRules(history, { settledPredictions: settledOuLosses });
  const rule = resolveLeagueRule(buildLeagueRuleLookup(learned), 'OU_LG', 'Test O/U League');
  const ctx = toLeagueRuleContext(rule);

  assert.equal(rule.over_under_hit_rate, 0);
  assert.ok((rule.over_under_goal_bias ?? 0) > 0.15, `Expected positive O/U goal bias, got ${rule.over_under_goal_bias}`);
  assert.ok((ctx.overUnderMinProb ?? 0) >= 0.65, `Expected raised O/U minProb, got ${ctx.overUnderMinProb}`);
  assert.ok((ctx.overUnderPenalty ?? 0) > 0.02, `Expected O/U penalty for underperforming league, got ${ctx.overUnderPenalty}`);

  const report = runRealModelWalkForwardBacktest(history, {
    maxEvalMatches: 30,
    warmupFraction: 0.5,
    persist: false,
    useLeagueRules: true,
  });
  const ouKeys = (report.overUnderAudit?.lines || []).map((l) => l.marketKey);
  assert.deepEqual(ouKeys, ['OVER_15', 'UNDER_15', 'OVER_25', 'UNDER_25', 'OVER_35', 'UNDER_35']);
});

test('Option 3 Phase 1: STATS_ONLY capped <= MEDIUM, fragile bands excluded from primary outcome, Melbet divergence rejects to SKIP, and excludeSkip gates ALL/AUTO', () => {
  const history = createSampleHistory('E0', 'Premier League', 48);
  const { prediction } = ApexEngine.predictMatch('Alpha FC', 'Beta United', history);

  // 1. STATS_ONLY (no Melbet odds) gets no primary pick at all — best-pick
  // fix 1: the 1.20 floor fails closed without real odds, so a market with
  // no price can never be the MLO (and no value bet either).
  const statsOnlyRes = calculatePredictionMarkets(
    { ...prediction, over15Prob: 0.86, homeWinProb: 0.78, drawProb: 0.14, awayWinProb: 0.08 },
    DEFAULT_ENGINE_SETTINGS,
    'Alpha FC',
    'Beta United',
    null
  );
  assert.equal(statsOnlyRes.mostLikelyOutcome, undefined);
  assert.equal(statsOnlyRes.bestValueBet, undefined);

  // With agreeing Melbet odds the pick exists and still never selects a
  // fragile band.
  const statsOnlyOdds: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: '2026-07-01T00:00:00Z',
    homeOdds: 1.28,
    drawOdds: 7.14,
    awayOdds: 12.5,
    over15Odds: 1.16,
    under15Odds: 7.14,
    over25Odds: 2.0,
    under25Odds: 2.0,
    bttsYesOdds: 2.0,
    bttsNoOdds: 2.0,
  };
  const statsOnlyWithOdds = calculatePredictionMarkets(
    { ...prediction, over15Prob: 0.86, homeWinProb: 0.78, drawProb: 0.14, awayWinProb: 0.08 },
    DEFAULT_ENGINE_SETTINGS,
    'Alpha FC',
    'Beta United',
    statsOnlyOdds
  );
  assert.ok(statsOnlyWithOdds.mostLikelyOutcome);
  assert.ok(
    !FRAGILE_BAND_KEYS.has(statsOnlyWithOdds.mostLikelyOutcome!.marketKey),
    `Primary mostLikelyOutcome must not select fragile band ${statsOnlyWithOdds.mostLikelyOutcome!.marketKey}`
  );

  // 2. Wide Melbet divergence (> 0.05 on Totals / > 0.075 on 1X2) rejects convictionTier to SKIP
  const divergentOdds: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: '2026-07-01T00:00:00Z',
    homeOdds: 2.25,
    drawOdds: 3.30,
    awayOdds: 3.10,
    over15Odds: 2.05,
    under15Odds: 1.78,
  };
  const divergentRes = calculatePredictionMarkets(
    {
      ...prediction,
      homeWinProb: 0.72,
      drawProb: 0.10,
      awayWinProb: 0.18,
      over15Prob: 0.54,
      over25Prob: 0.32,
      over35Prob: 0.14,
      bttsProb: 0.28,
    },
    DEFAULT_ENGINE_SETTINGS,
    'Alpha FC',
    'Beta United',
    divergentOdds
  );
  // 1X2 DC/12 is excluded, Double Chance 1X is ~0.82 if included; ensure we test a fixture where selected market itself has divergent odds
  if (divergentRes.mostLikelyOutcome?.marketKey === 'DOUBLE_CHANCE_1X') {
    const resDirectDiv = calculatePredictionMarkets(
      {
        ...prediction,
        homeWinProb: 0.72,
        drawProb: 0.10,
        awayWinProb: 0.18,
        over15Prob: 0.54,
        over25Prob: 0.32,
        over35Prob: 0.14,
        bttsProb: 0.28,
      },
      DEFAULT_ENGINE_SETTINGS,
      'Alpha FC',
      'Beta United',
      {
        ...divergentOdds,
        marketOddsByKey: {
          DOUBLE_CHANCE_1X: 1.80,
          DOUBLE_CHANCE_12: 1.35,
          DOUBLE_CHANCE_X2: 2.10,
        },
      }
    );
    assert.equal(resDirectDiv.mostLikelyOutcome?.convictionTier, 'SKIP');
  } else {
    assert.equal(divergentRes.mostLikelyOutcome?.convictionTier, 'SKIP');
  }

  // 3. ServerEngine.calculateDataAvailability caps STATS_ONLY below 0.90 while anchored+H2H exceeds 0.90
  const baseFixture: Fixture = {
    id: 'qual_1',
    providerId: 'qual_1',
    league: 'E0',
    leagueName: 'Premier League',
    homeTeam: 'Alpha FC',
    awayTeam: 'Beta United',
    matchDate: '2026-07-10',
    kickOffTime: '15:00',
    status: 'SCHEDULED',
  };
  const statsAvail = ServerEngine.calculateDataAvailability(baseFixture, history, null, { quiet: true });
  assert.ok(statsAvail.score < 0.90, `STATS_ONLY dataAvailability (${statsAvail.score}) must stay < 0.90`);

  const anchoredAvail = ServerEngine.calculateDataAvailability(
    {
      ...baseFixture,
      marketOdds: {
        provider: 'MELBET',
        fetchedAt: '2026-07-01T00:00:00Z',
        homeOdds: 1.9,
        drawOdds: 3.4,
        awayOdds: 4.1,
      },
    },
    history,
    {
      matchesCount: 4,
      homeWins: 2,
      draws: 1,
      awayWins: 1,
      homeGoalsAvg: 1.5,
      awayGoalsAvg: 1.0,
      h2hMultiplierHome: 1.0,
      h2hMultiplierAway: 1.0,
      recentH2H: [],
    },
    { quiet: true }
  );
  assert.ok(anchoredAvail.score >= 0.90, `Odds-anchored + H2H dataAvailability (${anchoredAvail.score}) must reach >= 0.90`);

  // 4. evaluateFixtureForMarketFilter respects excludeSkip on ALL/AUTO
  const skipFixture: Fixture = {
    ...baseFixture,
    status: 'FINISHED',
    score: { home: 1, away: 0 },
    prediction,
    mostLikelyOutcome: {
      marketKey: 'HOME_WIN',
      selection: 'Alpha FC',
      commentary: 'Skipped coin-flip',
      probability: 0.54,
      convictionTier: 'SKIP',
    },
  };
  const defaultEval = evaluateFixtureForMarketFilter(skipFixture, 'ALL', 'AUTO', { excludeSkip: true });
  assert.equal(defaultEval.hasMatch, false);
  assert.equal(defaultEval.convictionTier, 'SKIP');

  const includedEval = evaluateFixtureForMarketFilter(skipFixture, 'ALL', 'AUTO', { excludeSkip: false });
  assert.equal(includedEval.hasMatch, true);
  assert.equal(includedEval.convictionTier, 'SKIP');
});

test('Option 3 Phase 5: hydration priority, abbreviated injury matching, totals-only odds reconciliation & volatility tail dampening', () => {
  // 1. Hydration priority ranks clean Tier-1 Melbet fixtures above unanchored / volatile / simulation fixtures
  const mkFix = (id: string, leagueName: string, hasOdds = false, stage?: string): Fixture => ({
    id,
    providerId: id,
    league: id,
    leagueName,
    stage,
    homeTeam: 'Alpha FC',
    awayTeam: 'Beta United',
    matchDate: '2026-07-12',
    kickOffTime: '15:00',
    status: 'SCHEDULED',
    marketOdds: hasOdds
      ? { provider: 'MELBET', fetchedAt: '2026-07-01T00:00:00Z', homeOdds: 1.9, drawOdds: 3.4, awayOdds: 4.1 }
      : undefined,
  });
  const sorted = sortFixturesForHydration([
    mkFix('sim_1', 'FIFA Esoccer 8 mins', true),
    mkFix('vol_1', 'EFL Championship', true),
    mkFix('unanch_1', 'England Premier League', false),
    mkFix('top_1', 'England Premier League', true),
  ]);
  assert.deepEqual(
    sorted.map((f) => f.id),
    ['top_1', 'unanch_1', 'vol_1', 'sim_1']
  );
  assert.ok(getHydrationPriorityScore(sorted[0]) > getHydrationPriorityScore(sorted[1]));
  assert.ok(getHydrationPriorityScore(sorted[1]) > getHydrationPriorityScore(sorted[2]));
  assert.ok(getHydrationPriorityScore(sorted[2]) > getHydrationPriorityScore(sorted[3]));

  // 2. Abbreviated side-label lineup injury parsing reduces tactical expected goals accurately
  const history = createSampleHistory('E0', 'Premier League', 48).map((m) => ({
    ...m,
    homeTeam: m.homeTeam === 'Alpha FC' ? 'Manchester Utd' : m.homeTeam,
    awayTeam: m.awayTeam === 'Alpha FC' ? 'Manchester Utd' : m.awayTeam,
  }));
  const cleanRes = ApexEngine.predictMatch('Manchester Utd', 'Beta United', history).prediction;
  const injuredRes = ApexEngine.predictMatch(
    'Manchester Utd',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    {
      information: [
        { category: 'Missing players', value: 'Man United: Bruno Fernandes (FW), Marcus Rashford (FW)' },
      ],
    }
  ).prediction;
  assert.ok(
    injuredRes.homeXG < cleanRes.homeXG,
    `Abbreviated Man United attacking absences should reduce homeXG (${cleanRes.homeXG} -> ${injuredRes.homeXG})`
  );

  // 3. Totals-only Melbet odds (no 1X2 odds) activate totalsOnlyMarketWeight logit reconciliation
  const totalsOnlyOdds: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: '2026-07-01T00:00:00Z',
    over25Odds: 1.38,
    under25Odds: 3.10,
  };
  const totalsAnchoredRes = ApexEngine.predictMatch(
    'Manchester Utd',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    totalsOnlyOdds
  ).prediction;
  assert.ok(
    totalsAnchoredRes.over25Prob > cleanRes.over25Prob + 0.08,
    `Totals-only Melbet odds should pull over25Prob upward (${cleanRes.over25Prob} -> ${totalsAnchoredRes.over25Prob})`
  );

  // 4. High league volatility V_L > 1.05 applies subtle temperature dampening > 1.0
  const volatileRes = ApexEngine.predictMatch(
    'Manchester Utd',
    'Beta United',
    history,
    DEFAULT_ENGINE_SETTINGS,
    null,
    history,
    undefined,
    null,
    undefined,
    null,
    { volatilityCoefficient: 1.25 }
  ).prediction;
  assert.ok(
    (volatileRes.volatilityContext?.temperature ?? 1) > 1.0,
    `Expected temperature > 1.0 for V_L=1.25, got ${volatileRes.volatilityContext?.temperature}`
  );
});

test('Full Data Sync pipeline ordering, timeout unification, and cup filtering are aligned', () => {
  // 4-stage parallel DAG contract
  assert.equal(FULL_SYNC_STEP_TITLES.length, 4);
  assert.equal(FULL_SYNC_STEP_TITLES[0], 'Prepare & Reconcile');
  assert.equal(FULL_SYNC_STEP_TITLES[1], 'Discover Schedules & History');
  assert.equal(FULL_SYNC_STEP_TITLES[2], 'Enrich Odds, Context & Standings');
  assert.equal(FULL_SYNC_STEP_TITLES[3], 'Calibrate, Predict & Index');

  // Unified timeout constants: 90-min safety watchdogs (were 16-min hard caps)
  assert.equal(FULL_SYNC_MAX_DURATION_MS, 90 * 60 * 1000);
  assert.equal(JOB_INACTIVITY_TIMEOUT_MS, 120 * 1000);

  // Cup/knockout tournament detector filters knockout competitions from HTML standings
  const isCupOrKnockout = (name: string, code: string): boolean => {
    const s = `${name} ${code}`.toLowerCase();
    return /\b(cup|copa|coppa|coupe|pokal|ta[cç]a|beker|trophy|shield|play-?offs?|knockout|qualification|friendly|friendlies)\b/i.test(s);
  };
  assert.equal(isCupOrKnockout('FA Cup', 'fa_cup'), true);
  assert.equal(isCupOrKnockout('Copa del Rey', 'copa_del_rey'), true);
  assert.equal(isCupOrKnockout('DFB Pokal', 'dfb_pokal'), true);
  assert.equal(isCupOrKnockout('Premier League', 'E0'), false);
  assert.equal(isCupOrKnockout('La Liga', 'SP1'), false);
  assert.equal(isCupOrKnockout('Serie A', 'I1'), false);
});

test('Melbet scraper uses GetChampZip primary, unions discovery, respects cooldowns, and propagates double failures', async () => {
  const svc = new MelbetOddsService();
  const prevScraping = isScrapingEnabled();
  const originalFetch = globalThis.fetch;
  setScrapingGateEnabled(true);

  const calls: string[] = [];
  const makeJsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });

  try {
    // 1. fetchAllChampionships unions GetChampsZip when sumGC < football.C and preserves CN metadata + GC-desc order.
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('GetSportsShortZip')) {
        return makeJsonResponse({
          Value: [
            {
              I: 1,
              N: 'Football',
              C: 100,
              L: [
                { LI: 10, L: 'England. Premier League', LE: 'England. Premier League', CN: 'England', GC: 20 },
                { LI: 11, L: 'FIFA Esoccer 8 mins', LE: 'FIFA Esoccer 8 mins', CN: 'Esports', GC: 50 },
              ],
            },
          ],
        });
      }
      if (url.includes('GetChampsZip')) {
        return makeJsonResponse({
          Value: [
            { LI: 10, L: 'England. Premier League', LE: 'England. Premier League', GC: 20 },
            { LI: 20, L: 'Spain. La Liga', LE: 'Spain. La Liga', CN: 'Spain', GC: 65 },
          ],
        });
      }
      return makeJsonResponse({}, 404);
    }) as typeof fetch;

    const discovery = await (svc as any).fetchAllChampionships();
    assert.equal(discovery.totalRaw, 3);
    assert.equal(discovery.expectedTotalGames, 100);
    assert.deepEqual(
      discovery.championships.map((c: any) => c.LI),
      [20, 10]
    );
    assert.equal(discovery.championships[1].CN, 'England');

    // Hydrating activeLeaguesCache from rawList performs zero additional HTTP requests.
    const callsBeforeHydrate = calls.length;
    const activeLeagues = (svc as any).hydrateActiveLeaguesFromRaw(discovery.rawList);
    assert.equal(calls.length, callsBeforeHydrate);
    assert.ok(activeLeagues.length >= 2);
    assert.equal(svc.hasActiveMelbetLeaguesLoaded(), true);

    // 2. fetchAllGamesForChampionship uses GetChampZip primary and returns >50 games without truncation.
    calls.length = 0;
    const bigGames = Array.from({ length: 65 }, (_, i) => ({
      I: 100000 + i,
      O1E: `Home ${i}`,
      O2E: `Away ${i}`,
      S: 1900000000 + i * 3600,
      SI: 1,
    }));
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('GetChampZip?champ=20')) {
        return makeJsonResponse({ Value: { L: 'Spain. La Liga', CN: 'Spain', G: bigGames } });
      }
      return makeJsonResponse({}, 404);
    }) as typeof fetch;
    const bigRes = await (svc as any).fetchAllGamesForChampionship({
      LI: 20,
      LE: 'Spain. La Liga',
      CN: 'Spain',
      GC: 65,
    });
    assert.equal(bigRes.usedChampZip, true);
    assert.equal(bigRes.truncated, false);
    assert.equal(bigRes.games.length, 65);
    assert.equal(bigRes.games[0].LE, 'Spain. La Liga');
    assert.ok(calls[0].includes('GetChampZip?champ=20'));

    // 3. Fallback to Get1x2_VZip when GetChampZip returns 500; throw when BOTH endpoints fail.
    (svc as any).originCooldownUntil = [0, 0];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('GetChampZip?champ=10')) {
        return makeJsonResponse({ error: 'boom' }, 500);
      }
      if (url.includes('Get1x2_VZip?sports=1&champs=10')) {
        return makeJsonResponse({
          Value: [{ I: 200001, O1E: 'Arsenal', O2E: 'Chelsea', S: 1900000000, SI: 1 }],
        });
      }
      return makeJsonResponse({}, 404);
    }) as typeof fetch;
    const fallbackRes = await (svc as any).fetchAllGamesForChampionship({
      LI: 10,
      LE: 'England. Premier League',
      CN: 'England',
      GC: 1,
    });
    assert.equal(fallbackRes.usedChampZip, false);
    assert.equal(fallbackRes.games.length, 1);

    // Double failure throws instead of silently returning 0 games.
    (svc as any).originCooldownUntil = [0, 0];
    await assert.rejects(
      () =>
        (svc as any).fetchAllGamesForChampionship({
          LI: 999,
          LE: 'Test League',
          CN: 'Test',
          GC: 5,
        }),
      /Failed to fetch championship 999/
    );

    // 4. HTTP 406 is treated as non-blocking (no cooldown or consecutive-block increment).
    (svc as any).originCooldownUntil = [0, 0];
    (svc as any).originHardBlockUntil = [0, 0];
    (svc as any).originConsecutiveBlocks = [0, 0];
    globalThis.fetch = (async () => makeJsonResponse({ error: 'not acceptable' }, 406)) as typeof fetch;
    const res406 = await (svc as any).fetchMelbetJsonDetailed('/service-api/LineFeed/GetChampZip?champ=1&lng=en');
    assert.equal(res406.ok, false);
    assert.equal(res406.status, 406);
    assert.equal(res406.rateLimited, false);
    assert.equal(res406.transient, false);
    assert.deepEqual((svc as any).originConsecutiveBlocks, [0, 0]);
    assert.deepEqual((svc as any).originCooldownUntil, [0, 0]);

    // 5. Healthy origin is used immediately when the other origin is in cooldown.
    calls.length = 0;
    (svc as any).preferredOriginIndex = 0;
    (svc as any).originCooldownUntil = [Date.now() + 60_000, 0];
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return makeJsonResponse({ Value: { G: [] } });
    }) as typeof fetch;
    const healthyRes = await (svc as any).fetchMelbetJsonDetailed('/service-api/LineFeed/GetChampZip?champ=1&lng=en');
    assert.equal(healthyRes.ok, true);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].startsWith('https://mel-bet.et/'));

    // 6. When all origins have a short cooldown, waits briefly and succeeds without escalating blocks.
    calls.length = 0;
    (svc as any).originConsecutiveBlocks = [1, 1];
    (svc as any).originCooldownUntil = [Date.now() + 40, Date.now() + 5000];
    const waitedRes = await (svc as any).fetchMelbetJsonDetailed('/service-api/LineFeed/GetChampZip?champ=1&lng=en');
    assert.equal(waitedRes.ok, true);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].startsWith('https://melbet.com/'));
    assert.equal((svc as any).originConsecutiveBlocks[0], 0);
  } finally {
    globalThis.fetch = originalFetch;
    setScrapingGateEnabled(prevScraping);
  }
});

test('loggerService records only ERROR entries for the error popup modal and drops terminal logs', () => {
  try {
    loggerService.clearErrors();
    assert.equal(loggerService.getErrors().length, 0);

    const info = loggerService.addLog({
      level: 'INFO',
      category: 'ENGINE',
      source: 'UnitTest',
      message: 'Info terminal log should be dropped',
    });
    const warn = loggerService.addLog({
      level: 'WARN',
      category: 'SCRAPER',
      source: 'UnitTest',
      message: 'Warn terminal log should be dropped',
    });
    const ok = loggerService.addLog({
      level: 'SUCCESS',
      category: 'DATABASE',
      source: 'UnitTest',
      message: 'Success terminal log should be dropped',
    });
    assert.equal(info.id, '');
    assert.equal(warn.id, '');
    assert.equal(ok.id, '');
    assert.equal(loggerService.getErrors().length, 0);

    const errEntry = loggerService.addLog({
      level: 'ERROR',
      category: 'DATABASE',
      source: 'UnitTest',
      message: 'Real app error should be recorded',
    });
    assert.ok(errEntry.id.startsWith('err_'));
    const errors = loggerService.getErrors();
    assert.equal(errors.length, 1);
    assert.equal(errors[0].level, 'ERROR');
    assert.equal(errors[0].message, 'Real app error should be recorded');

    loggerService.clearErrors();
    assert.equal(loggerService.getErrors().length, 0);
  } finally {
    loggerService.clearErrors();
  }
});






test('70% gate removed: thin-data fixtures (depth 0–5) are candidates for shrunk predictions, never skipped (Fix 6, gate removal)', () => {
  const thinHistory: HistoricalMatch[] = [
    { id: 'thin_1', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-01', homeTeam: 'Alpha FC', awayTeam: 'Gamma Town', fthg: 4, ftag: 0, ftr: 'H' },
    { id: 'thin_2', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-08', homeTeam: 'Beta United', awayTeam: 'Alpha FC', fthg: 0, ftag: 4, ftr: 'A' },
    { id: 'thin_3', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-15', homeTeam: 'Alpha FC', awayTeam: 'Delta City', fthg: 5, ftag: 1, ftr: 'H' },
    { id: 'thin_4', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-02', homeTeam: 'Beta United', awayTeam: 'Gamma Town', fthg: 0, ftag: 3, ftr: 'A' },
    { id: 'thin_5', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-09', homeTeam: 'Delta City', awayTeam: 'Beta United', fthg: 4, ftag: 1, ftr: 'H' },
    { id: 'thin_6', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-16', homeTeam: 'Beta United', awayTeam: 'Epsilon FC', fthg: 1, ftag: 4, ftr: 'A' },
  ];
  const baseFixture: Fixture = {
    id: 'thin_gate_1',
    providerId: 'thin_gate_1',
    league: 'E0',
    leagueName: 'Premier League',
    homeTeam: 'Alpha FC',
    awayTeam: 'Beta United',
    matchDate: '2026-07-10',
    kickOffTime: '15:00',
    status: 'SCHEDULED',
  };
  // The score is still measured (0.67 < 0.70, so isEligible stays false
  // as a reporting band) but nothing is gated on it anymore: the fixture
  // is a thin-data candidate and gets predicted shrunk, not skipped.
  const thin = ServerEngine.calculateDataAvailability(baseFixture, thinHistory, null, { quiet: true });
  assert.equal(thin.score, 0.67);
  assert.equal(thin.isEligible, false);
  assert.equal(thin.thinDataCandidate, true);
  assert.equal(thin.effectiveMinDepth, 3);

  // 70% gate removed: the old 0–1 hard floor is gone too — a team with
  // 0 matches and no standings rescue is now a thin-data candidate with
  // the strongest shrinkage (depth 0 → 0.6), not a never-predict.
  const floored = ServerEngine.calculateDataAvailability(
    { ...baseFixture, id: 'thin_gate_2', awayTeam: 'Nowhere Rovers' },
    thinHistory,
    null,
    { quiet: true }
  );
  assert.equal(floored.isEligible, false);
  assert.equal(floored.thinDataCandidate, true);
  assert.equal(floored.effectiveMinDepth, 0);
  assert.equal(ServerEngine.thinDataShrinkageForDepth(floored.effectiveMinDepth), 0.6);
  assert.equal(ServerEngine.thinDataShrinkageForDepth(1), 0.5);
  assert.equal(ServerEngine.thinDataShrinkageForDepth(3), 0.3);
  assert.equal(ServerEngine.thinDataShrinkageForDepth(5), 0.1);
  assert.equal(ServerEngine.thinDataShrinkageForDepth(6), 0);
  assert.equal(ServerEngine.thinDataShrinkageForDepth(undefined), 0);

  // Deep history stays a normal eligible fixture, not a candidate.
  const deepHistory = createSampleHistory('E0', 'Premier League', 60);
  const deep = ServerEngine.calculateDataAvailability(baseFixture, deepHistory, null, { quiet: true });
  assert.equal(deep.isEligible, true);
  assert.equal(deep.thinDataCandidate, false);
});

test('thin-data predictions are capped at LOW conviction and need 2x EV for a pick (Fix 6)', () => {
  const history = createSampleHistory('E0', 'Premier League', 60);
  const { prediction } = ApexEngine.predictMatch('Alpha FC', 'Beta United', history, DEFAULT_ENGINE_SETTINGS);
  const odds: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: new Date().toISOString(),
    homeOdds: 2.35,
    drawOdds: 3.45,
    awayOdds: 3.1,
    over15Odds: 1.48,
    over25Odds: 2.15,
    under25Odds: 1.72,
    bttsYesOdds: 1.95,
    bttsNoOdds: 1.85,
  };
  const uncapped = calculatePredictionMarkets(prediction, DEFAULT_ENGINE_SETTINGS, 'Alpha FC', 'Beta United', odds, {
    effectiveMinDepth: 4,
  });
  const capped = calculatePredictionMarkets(
    { ...prediction, thinDataShrunk: true },
    DEFAULT_ENGINE_SETTINGS,
    'Alpha FC',
    'Beta United',
    odds,
    { effectiveMinDepth: 4 }
  );
  // The cap never produces ELITE/HIGH/MEDIUM; an actionable uncapped
  // outcome becomes LOW, a SKIP stays SKIP.
  assert.ok(
    capped.mostLikelyOutcome?.convictionTier === 'LOW' || capped.mostLikelyOutcome?.convictionTier === 'SKIP',
    `capped tier should be LOW or SKIP, got ${capped.mostLikelyOutcome?.convictionTier}`
  );
  if (
    uncapped.mostLikelyOutcome &&
    ['ELITE', 'HIGH', 'MEDIUM'].includes(uncapped.mostLikelyOutcome.convictionTier || '')
  ) {
    assert.equal(capped.mostLikelyOutcome?.convictionTier, 'LOW');
  }
  // The doubled EV bar gates only the pick: the market list (probs, EV
  // flags, Kelly) is identical between the two runs.
  assert.deepEqual(capped.markets, uncapped.markets);
  // A pick that clears only the normal bar must not survive the thin bar.
  if (uncapped.bestValueBet && uncapped.bestValueBet.evEdge < 2 * (uncapped.bestValueBet.minEvRequired ?? 0)) {
    assert.equal(capped.bestValueBet, undefined);
  }
  if (capped.bestValueBet) {
    // A surviving thin-data pick clears the doubled EV bar it records
    // (minEvRequired is the doubled bar).
    assert.ok(capped.bestValueBet.minEvRequired !== undefined);
    assert.ok(capped.bestValueBet.evEdge >= (capped.bestValueBet.minEvRequired ?? 0));
  }
});

test('matching-miss diagnostic finds same-name history under another cohort without merging it (Fix 8)', () => {
  // Alpha FC's history is bucketed SENIOR; the fixture context below
  // classifies the same name as a youth side, so the normal lookup
  // returns 0 — the diagnostic must report the senior history as a
  // cohort mismatch, never as usable depth.
  const history: HistoricalMatch[] = [
    { id: 'mm_1', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-01', homeTeam: 'Alpha FC', awayTeam: 'Gamma Town', fthg: 2, ftag: 1, ftr: 'H' },
    { id: 'mm_2', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-08', homeTeam: 'Beta United', awayTeam: 'Alpha FC', fthg: 1, ftag: 1, ftr: 'D' },
  ];
  const youthCtx = { div: 'E0', leagueName: 'Premier League U21', stage: 'U21 League' };
  assert.equal(getTeamHistoricalMatches('Alpha FC', history, youthCtx).length, 0);
  const diag = diagnoseTeamHistoryMiss('Alpha FC', history, youthCtx);
  assert.ok(diag);
  assert.equal(diag.sameCohortDepth, 0);
  assert.ok(diag.cohortMismatches.length > 0, 'same-name senior history should be reported as a cohort mismatch');
  assert.equal(diag.cohortMismatches[0].rawName, 'Alpha FC');
  assert.equal(diag.cohortMismatches[0].matchCount, 2);
});
