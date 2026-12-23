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
  assert.ok(rho >= -0.14 && rho <= 0.02, `expected rho in [-0.14, 0.02], got ${rho}`);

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
