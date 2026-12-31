import test from 'node:test';
import assert from 'node:assert/strict';
import { isAboveMinRecommendationOdds } from './oddsMath.js';
import { ApexEngine } from './poisson.js';
import { calculatePredictionMarkets } from './poissonMarkets.js';
import {
  evaluateFixtureForMarketFilter,
  FRAGILE_ALL_FALLBACK_KEYS,
  hasMinOddsFloorViolation,
  MODEL_EXCLUDED_TIP_KEYS,
} from './marketEvaluator.js';
import { EXCLUDED_TIP_KEYS, FRAGILE_BAND_KEYS } from './tipExclusions.js';
import { DEFAULT_ENGINE_SETTINGS, Fixture, HistoricalMatch, ScrapedMarketOdds } from './types.js';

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

const basePrediction = () => {
  const history = createSampleHistory('E0', 'Premier League', 48);
  return ApexEngine.predictMatch('Alpha FC', 'Beta United', history, DEFAULT_ENGINE_SETTINGS).prediction;
};

// --- Fix 1: the 1.20 odds floor fails closed without real Melbet odds ---

test('best-pick fix 1: isAboveMinRecommendationOdds fails closed without real odds', () => {
  // No odds at all: no fallback exists anymore, so the floor fails.
  assert.equal(isAboveMinRecommendationOdds(0.7), false);
  assert.equal(isAboveMinRecommendationOdds(0.7, undefined), false);
  assert.equal(isAboveMinRecommendationOdds(0.7, null), false);
  // Real odds above the floor pass; at/below it fail.
  assert.equal(isAboveMinRecommendationOdds(0.7, 1.5), true);
  assert.equal(isAboveMinRecommendationOdds(0.7, 1.21), true);
  assert.equal(isAboveMinRecommendationOdds(0.7, 1.2), false);
  assert.equal(isAboveMinRecommendationOdds(0.7, 1.15), false);
  // A short price is not rescued by a high probability.
  assert.equal(isAboveMinRecommendationOdds(0.85, 1.1), false);
});

test('best-pick fix 1: a market with no Melbet odds can never be the MLO or the value bet', () => {
  const res = calculatePredictionMarkets(
    basePrediction(),
    DEFAULT_ENGINE_SETTINGS,
    'Alpha FC',
    'Beta United',
    null
  );
  assert.equal(res.mostLikelyOutcome, undefined);
  assert.equal(res.bestValueBet, undefined);
});

test('best-pick fix 1: the same prediction WITH Melbet odds produces an MLO', () => {
  const odds: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: '2026-07-01T00:00:00Z',
    homeOdds: 1.9,
    drawOdds: 3.4,
    awayOdds: 4.1,
    dc1XOdds: 1.22,
    dcX2Odds: 1.85,
    over15Odds: 1.25,
    under15Odds: 4.0,
    over25Odds: 1.95,
    under25Odds: 1.85,
    over35Odds: 3.1,
    under35Odds: 1.35,
    bttsYesOdds: 1.85,
    bttsNoOdds: 1.95,
  };
  const res = calculatePredictionMarkets(
    basePrediction(),
    DEFAULT_ENGINE_SETTINGS,
    'Alpha FC',
    'Beta United',
    odds
  );
  assert.ok(res.mostLikelyOutcome, 'expected an MLO once real odds exist');
});

test('best-pick fix 1: hasMinOddsFloorViolation flags an MLO with no odds', () => {
  assert.equal(
    hasMinOddsFloorViolation({
      mostLikelyOutcome: { marketKey: 'HOME_WIN', probability: 0.7 },
      markets: [],
      oddsRef: null,
    }),
    true
  );
  assert.equal(
    hasMinOddsFloorViolation({
      mostLikelyOutcome: { marketKey: 'HOME_WIN', probability: 0.7 },
      markets: [],
      oddsRef: {
        provider: 'MELBET',
        fetchedAt: '2026-07-01T00:00:00Z',
        homeOdds: 1.5,
      },
    }),
    false
  );
});

// --- Fix 2: a SKIP verdict no longer deletes the value bet ---

test('best-pick fix 2: a SKIP-verdict match still yields a bestValueBet', () => {
  // Every pool market sits below its conviction gate (1X2 < 0.60, totals
  // < 0.62, BTTS < 0.55 coin-flip, DC < 0.64 actionable floor), so the MLO
  // grades SKIP — while Over 2.5 at 2.20 clears its EV bar (0.56 x 2.20 - 1).
  const odds: ScrapedMarketOdds = {
    provider: 'MELBET',
    fetchedAt: '2026-07-01T00:00:00Z',
    homeOdds: 2.5,
    drawOdds: 5.0,
    awayOdds: 2.5,
    dc1XOdds: 1.67,
    dcX2Odds: 1.67,
    over15Odds: 1.72,
    under15Odds: 2.38,
    over25Odds: 2.2,
    under25Odds: 1.79,
    over35Odds: 2.22,
    under35Odds: 1.82,
    bttsYesOdds: 2.0,
    bttsNoOdds: 2.0,
  };
  const res = calculatePredictionMarkets(
    {
      ...basePrediction(),
      homeWinProb: 0.4,
      drawProb: 0.2,
      awayWinProb: 0.4,
      over15Prob: 0.58,
      over25Prob: 0.56,
      over35Prob: 0.45,
      bttsProb: 0.5,
      homeXG: 1.0,
      awayXG: 1.0,
    },
    DEFAULT_ENGINE_SETTINGS,
    'Alpha FC',
    'Beta United',
    odds,
    { effectiveMinDepth: 6 }
  );
  assert.ok(res.mostLikelyOutcome, 'expected an MLO to grade');
  assert.equal(res.mostLikelyOutcome!.convictionTier, 'SKIP');
  assert.ok(res.bestValueBet, 'SKIP must not delete the value bet');
  // The exact winning market is decided by stats-EV from the stats matrix,
  // not by the headline probs above — assert the properties that matter:
  // a real Melbet price and a positive EV edge.
  assert.ok(res.bestValueBet!.evEdge > 0, `expected positive EV, got ${res.bestValueBet!.evEdge}`);
  assert.ok(res.bestValueBet!.marketOdds > 1.2, `expected real Melbet odds, got ${res.bestValueBet!.marketOdds}`);
});

// --- Fix 3: one canonical pick per surface ---

test('best-pick fix 3: history evaluation honours the MLO only — no max-prob fallback on ALL/AUTO', () => {
  const prediction = basePrediction();
  const baseFixture: Fixture = {
    id: 'bp_fix3_1',
    providerId: 'bp_fix3_1',
    league: 'E0',
    leagueName: 'Premier League',
    homeTeam: 'Alpha FC',
    awayTeam: 'Beta United',
    matchDate: '2026-07-10',
    kickOffTime: '15:00',
    status: 'SCHEDULED',
    prediction,
    mostLikelyOutcome: {
      marketKey: 'HOME_WIN',
      selection: 'Alpha FC',
      commentary: 'Model pick',
      probability: 0.7,
      convictionTier: 'MEDIUM',
    },
  } as unknown as Fixture;

  // Unsettled + no Melbet odds: the MLO cannot be honoured, and the old
  // max-probability fallback must NOT invent a pick to evaluate.
  const unsettled = evaluateFixtureForMarketFilter(baseFixture, 'ALL', 'AUTO');
  assert.equal(unsettled.hasMatch, false);

  // Control: the same fixture settled honours the MLO (settled records
  // bypass the odds floor) and evaluates it as the pick.
  const settled = evaluateFixtureForMarketFilter(
    { ...baseFixture, status: 'FINISHED', score: { home: 2, away: 0 } },
    'ALL',
    'AUTO'
  );
  assert.equal(settled.hasMatch, true);
  assert.equal(settled.pickKey, 'HOME_WIN');
  assert.equal(settled.isCorrect, true);
});

test('best-pick fix 3: tip exclusion lists are a single source of truth', () => {
  assert.equal(MODEL_EXCLUDED_TIP_KEYS, EXCLUDED_TIP_KEYS as unknown as Set<string>);
  assert.equal(FRAGILE_ALL_FALLBACK_KEYS, FRAGILE_BAND_KEYS as unknown as Set<string>);
  assert.equal(EXCLUDED_TIP_KEYS.size, 11);
  assert.equal(FRAGILE_BAND_KEYS.size, 12);
  assert.ok(EXCLUDED_TIP_KEYS.has('DOUBLE_CHANCE_12'));
  assert.ok(FRAGILE_BAND_KEYS.has('MULTIGOALS_1_3'));
});

test('best-pick fix 3: v6 migration renames best_value_market_json and preserves the stored MLO', async () => {
  // Build a legacy database the way the app shipped it: the MLO stored in
  // the misnamed best_value_market_json column. Then run the real boot
  // schema init against it (DATA_DIR pointed at a temp dir) and check the
  // column is renamed, the value survives, and the legacy column is gone.
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const Database = (await import('better-sqlite3')).default;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-bestpick-v6-'));
  try {
    const legacy = new Database(path.join(tmp, 'football_engine.db'));
    // Legacy upcoming_fixtures exactly as the app shipped it (full column
    // set, so the earlier migration steps find every column they expect),
    // except the MLO lives in the misnamed best_value_market_json column.
    legacy.exec(`
      CREATE TABLE upcoming_fixtures (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL DEFAULT 'FLASHSCORE',
        league TEXT NOT NULL,
        league_name TEXT NOT NULL,
        match_date TEXT NOT NULL,
        kick_off_time TEXT NOT NULL,
        timestamp INTEGER,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        home_badge TEXT,
        away_badge TEXT,
        stage TEXT,
        rest_days_home INTEGER,
        rest_days_away INTEGER,
        status TEXT NOT NULL DEFAULT 'SCHEDULED',
        score_json TEXT,
        prediction_json TEXT,
        markets_json TEXT,
        best_value_market_json TEXT,
        home_stats_json TEXT,
        away_stats_json TEXT,
        measurements_json TEXT,
        h2h_matches_json TEXT,
        information_json TEXT,
        statistics_json TEXT,
        market_odds_json TEXT,
        feed_path TEXT,
        league_url TEXT,
        flashscore_id TEXT,
        completeness_score REAL,
        missing_pillars_json TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO upcoming_fixtures (id, league, league_name, match_date, kick_off_time, home_team, away_team, best_value_market_json, updated_at)
      VALUES ('fx_v6', 'E0', 'Premier League', '2026-12-31', '15:00', 'Alpha FC', 'Beta United',
        '{"marketKey":"HOME_WIN","selection":"Alpha FC","probability":0.7}', '2026-12-30T00:00:00.000Z');
    `);
    legacy.close();

    process.env.DATA_DIR = tmp;
    const { enableSqliteManually } = await import('./sqliteClient.js');
    // Enable the Load Data gate (in-memory only, no persist) — this runs
    // the real boot schema init, including the v6 migration.
    enableSqliteManually({ persist: false });

    const db = new Database(path.join(tmp, 'football_engine.db'));
    try {
      const cols = db.prepare('PRAGMA table_info(upcoming_fixtures)').all() as Array<{ name: string }>;
      const names = new Set(cols.map((c) => c.name));
      assert.ok(names.has('most_likely_outcome_json'), 'expected the renamed column to exist');
      assert.ok(!names.has('best_value_market_json'), 'expected the legacy column to be gone');
      const row = db
        .prepare('SELECT most_likely_outcome_json AS v FROM upcoming_fixtures WHERE id = ?')
        .get('fx_v6') as { v: string };
      assert.equal(
        row.v,
        '{"marketKey":"HOME_WIN","selection":"Alpha FC","probability":0.7}',
        'stored MLO value must survive the rename'
      );
      const version = db
        .prepare("SELECT value FROM app_settings WHERE key = 'schema_hygiene_version' LIMIT 1")
        .get() as { value: string };
      // Boot runs every migration in order, so the version ends at the
      // latest one (v7, which drops the fair_odds columns); the v6 rename
      // assertions above are what prove this migration ran.
      assert.equal(version.value, 'v7_20261231_remove_fair_odds');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
