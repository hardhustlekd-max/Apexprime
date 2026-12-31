import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 70% gate removal (2026-12-31): no match is skipped from prediction
// because of its data-availability score or the old 0–1 hard floor.
// Every upcoming fixture with usable team names gets a prediction;
// fixtures below the former 0.70 bar (depth 0–5) get extra shrinkage
// toward the league average, a LOW conviction cap, and a doubled EV bar.
// The only fixtures still skipped are ones with no usable team names.
//
// DB_DIR must be set BEFORE any app module is imported (imports below are
// dynamic, and node:test runs this file in its own process). The Stage 4
// test runs the REAL recalculateUpcomingFromDbInChunks against a fresh
// temp DB (real schema via initSqliteSchema) with precomputed empty
// volatility/rules/calibration so no network or history rebuild is needed.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-no70gate-'));
process.env.DB_DIR = tmpDir;

let loaded: any = null;
async function loadApp() {
  if (loaded) return loaded;
  const sqliteClient: any = await import('./sqliteClient.js');
  sqliteClient.enableSqliteManually();
  // First access through the proxy initialises the real schema.
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const { ServerEngine }: any = await import('./serverEngine.js');
  const { ApexEngine }: any = await import('./poisson.js');
  const { calculatePredictionMarkets }: any = await import('./poissonMarkets.js');
  const { DEFAULT_ENGINE_SETTINGS }: any = await import('./types.js');
  const { predictionsDb }: any = await import('./predictionsDb.js');
  const { db }: any = await import('./db.js');
  loaded = { sqliteClient, ServerEngine, ApexEngine, calculatePredictionMarkets, DEFAULT_ENGINE_SETTINGS, predictionsDb, db };
  return loaded;
}

const thinHistory: any[] = [
  { id: 'thin_1', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-01', homeTeam: 'Alpha FC', awayTeam: 'Gamma Town', fthg: 4, ftag: 0, ftr: 'H' },
  { id: 'thin_2', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-08', homeTeam: 'Beta United', awayTeam: 'Alpha FC', fthg: 0, ftag: 4, ftr: 'A' },
  { id: 'thin_3', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-15', homeTeam: 'Alpha FC', awayTeam: 'Delta City', fthg: 5, ftag: 1, ftr: 'H' },
  { id: 'thin_4', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-02', homeTeam: 'Beta United', awayTeam: 'Gamma Town', fthg: 0, ftag: 3, ftr: 'A' },
  { id: 'thin_5', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-09', homeTeam: 'Delta City', awayTeam: 'Beta United', fthg: 4, ftag: 1, ftr: 'H' },
  { id: 'thin_6', div: 'E0', leagueName: 'Premier League', season: '2025/2026', matchDate: '2026-06-16', homeTeam: 'Beta United', awayTeam: 'Epsilon FC', fthg: 1, ftag: 4, ftr: 'A' },
];

function createSampleHistory(div: string, leagueName: string, n: number): any[] {
  const out: any[] = [];
  const teams = ['Alpha FC', 'Beta United', 'Gamma Town', 'Delta City', 'Epsilon FC', 'Zeta Rovers'];
  for (let i = 0; i < n; i++) {
    const home = teams[i % teams.length];
    const away = teams[(i + 1) % teams.length];
    out.push({
      id: `hist_${i}`,
      div,
      leagueName,
      season: '2025/2026',
      matchDate: `2026-0${1 + (i % 6)}-${String(1 + (i % 28)).padStart(2, '0')}`,
      homeTeam: home,
      awayTeam: away,
      fthg: 1 + (i % 3),
      ftag: i % 2,
      ftr: i % 3 === 0 ? 'H' : i % 3 === 1 ? 'D' : 'A',
    });
  }
  return out;
}

test('no-70%-gate: below-0.70 and 0-depth fixtures are thin-data candidates, not skips', async () => {
  const { ServerEngine } = await loadApp();
  const baseFixture: any = {
    id: 'nogate_1',
    providerId: 'nogate_1',
    league: 'E0',
    leagueName: 'Premier League',
    homeTeam: 'Alpha FC',
    awayTeam: 'Beta United',
    matchDate: '2026-07-10',
    kickOffTime: '15:00',
    status: 'SCHEDULED',
  };
  // 0.15 + 0.20 + 0.20 + 0.12 = 0.67 — below the former 0.70 bar.
  const thin = ServerEngine.calculateDataAvailability(baseFixture, thinHistory, null, { quiet: true });
  assert.equal(thin.score, 0.67);
  assert.equal(thin.isEligible, false); // measurement kept, as a score band
  assert.equal(thin.thinDataCandidate, true);

  // 0-depth team: the old hard floor. Now a thin-data candidate with
  // the strongest shrinkage.
  const floored = ServerEngine.calculateDataAvailability(
    { ...baseFixture, id: 'nogate_2', awayTeam: 'Nowhere Rovers' },
    thinHistory,
    null,
    { quiet: true }
  );
  assert.equal(floored.effectiveMinDepth, 0);
  assert.equal(floored.thinDataCandidate, true);
  assert.equal(ServerEngine.thinDataShrinkageForDepth(floored.effectiveMinDepth), 0.6);

  // Deep history: still above the bar, not a thin-data candidate.
  const deep = ServerEngine.calculateDataAvailability(baseFixture, createSampleHistory('E0', 'Premier League', 60), null, { quiet: true });
  assert.equal(deep.isEligible, true);
  assert.equal(deep.thinDataCandidate, false);
});

test('no-70%-gate: a 0-depth thin prediction lands on LOW conviction, not SKIP', async () => {
  const { ApexEngine, calculatePredictionMarkets, DEFAULT_ENGINE_SETTINGS } = await loadApp();
  const history = createSampleHistory('E0', 'Premier League', 60);
  const { prediction } = ApexEngine.predictMatch('Alpha FC', 'Beta United', history, DEFAULT_ENGINE_SETTINGS);
  const odds: any = {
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
  // Same probabilities, but marked thin-data at depth 0: the old depth
  // gate would have forced SKIP; now it reaches LOW.
  const thinZeroDepth = calculatePredictionMarkets(
    { ...prediction, thinDataShrunk: true },
    DEFAULT_ENGINE_SETTINGS,
    'Alpha FC',
    'Beta United',
    odds,
    { effectiveMinDepth: 0 }
  );
  assert.ok(thinZeroDepth.mostLikelyOutcome, 'a 0-depth thin fixture still has a most-likely outcome');
  if (uncapped.mostLikelyOutcome && ['ELITE', 'HIGH', 'MEDIUM'].includes(uncapped.mostLikelyOutcome.convictionTier || '')) {
    assert.equal(thinZeroDepth.mostLikelyOutcome?.convictionTier, 'LOW');
  } else {
    assert.ok(
      ['LOW', 'SKIP'].includes(thinZeroDepth.mostLikelyOutcome?.convictionTier || ''),
      `thin 0-depth tier should be LOW or SKIP, got ${thinZeroDepth.mostLikelyOutcome?.convictionTier}`
    );
  }
  // And the thin 2x EV bar still applies at depth 0.
  if (thinZeroDepth.bestValueBet) {
    assert.ok(thinZeroDepth.bestValueBet.evEdge >= (thinZeroDepth.bestValueBet.minEvRequired ?? 0));
  }
});

test('no-70%-gate: Stage 4 predicts below-70% and 0-depth fixtures, skips only the nameless one', async () => {
  const { ServerEngine, predictionsDb } = await loadApp();
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const fixtures: any[] = [
    {
      id: 'fs_nogate_zero',
      providerId: 'fs_nogate_zero',
      league: 'E0',
      leagueName: 'Premier League',
      homeTeam: 'Nowhere Rovers',
      awayTeam: 'Neverheard Town',
      matchDate: tomorrow,
      kickOffTime: '15:00',
      status: 'SCHEDULED',
      // Real Melbet odds: without them there is (correctly, since the
      // fair-odds removal) no most-likely pick at all — probabilities
      // only. With them, the 0-depth pick must land on LOW. The Over 1.5
      // price (1.22) agrees with the model — a disagreeing price would
      // (correctly) yield SKIP on market divergence instead.
      marketOdds: {
        provider: 'MELBET',
        fetchedAt: new Date().toISOString(),
        homeOdds: 2.1,
        drawOdds: 3.4,
        awayOdds: 3.8,
        over15Odds: 1.22,
        over25Odds: 1.95,
        under25Odds: 1.85,
        bttsYesOdds: 1.9,
        bttsNoOdds: 1.9,
      },
    },
    {
      id: 'fs_nogate_thin',
      providerId: 'fs_nogate_thin',
      league: 'E0',
      leagueName: 'Premier League',
      homeTeam: 'Alpha FC',
      awayTeam: 'Beta United',
      matchDate: tomorrow,
      kickOffTime: '17:30',
      status: 'SCHEDULED',
    },
    {
      id: 'fs_nogate_nameless',
      providerId: 'fs_nogate_nameless',
      league: 'E0',
      leagueName: 'Premier League',
      homeTeam: '',
      awayTeam: 'Beta United',
      matchDate: tomorrow,
      kickOffTime: '20:00',
      status: 'SCHEDULED',
    },
  ];
  const res = await ServerEngine.recalculateUpcomingFromDbInChunks(fixtures, 150, undefined, {
    skipRemoteH2H: true,
    collectFixtures: true,
    precomputedMatches: thinHistory,
    precomputedVolatilityRecords: [],
    precomputedLeagueRules: [],
    precomputedCalibrationProfile: null,
  });
  // Both thin fixtures predicted (0-depth shrunk 0.6, depth-3 shrunk 0.3).
  // The nameless fixture never reaches the loop: isHardExcludedMatch /
  // isSpecialOrFakeMatch drops rows with no team name upstream (a
  // pre-existing fake/TBD exclusion, not the 70% gate), so it is not
  // counted as skipped either — it simply is not a match.
  assert.equal(res.predictedCount, 2);
  assert.equal(res.skippedCount, 0);
  assert.equal(res.thinDataPredictedCount, 2);
  assert.equal(res.skipReasons.missingMetadata, 0);
  assert.equal(res.skipReasons.errors, 0);
  assert.ok(!res.fixtures.some((f: any) => f.id === 'fs_nogate_nameless'));
  const stored = predictionsDb.getPredictionsByIds(['fs_nogate_zero', 'fs_nogate_thin', 'fs_nogate_nameless']);
  assert.ok(stored.get('fs_nogate_zero')?.prediction, '0-depth fixture has a stored prediction');
  assert.ok(stored.get('fs_nogate_thin')?.prediction, 'below-70% fixture has a stored prediction');
  assert.equal(stored.get('fs_nogate_nameless'), undefined);
  // The 0-depth prediction is shrunk toward the league average.
  assert.equal(stored.get('fs_nogate_zero')?.prediction?.thinDataShrunk, true);
  assert.equal(stored.get('fs_nogate_zero')?.prediction?.mostLikelyOutcome?.convictionTier, 'LOW');
});
