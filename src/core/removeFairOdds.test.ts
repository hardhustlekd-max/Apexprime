import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveMelbetOddsForDisplay } from './marketEvaluator.js';
import type { ScrapedMarketOdds } from './types.js';

// Fair-odds removal: no code path may synthesise odds as 1 / probability
// anymore. A market with no Melbet price has no display odd and no pick.

const melbetOdds = (overrides: Partial<ScrapedMarketOdds> = {}): ScrapedMarketOdds => ({
  provider: 'MELBET',
  fetchedAt: '2026-12-31T00:00:00.000Z',
  homeOdds: 2.1,
  drawOdds: 3.4,
  awayOdds: 3.8,
  over25Odds: 1.95,
  ...overrides,
});

test('remove fair odds: resolveMelbetOddsForDisplay returns the real Melbet odd', () => {
  const res = resolveMelbetOddsForDisplay('HOME_WIN', melbetOdds());
  assert.equal(res.isMelbet, true);
  assert.equal(res.odds, 2.1);
  const over = resolveMelbetOddsForDisplay('OVER_25', melbetOdds());
  assert.equal(over.isMelbet, true);
  assert.equal(over.odds, 1.95);
});

test('remove fair odds: no Melbet price means no odds at all — never 1 / prob', () => {
  // Prob 0.5 would have produced a fair odd of 2.00; prob 0.8 would have
  // produced 1.25. Both must now come back with no odds whatsoever.
  for (const odds of [
    melbetOdds({ homeOdds: undefined }),
    melbetOdds({ homeOdds: undefined, drawOdds: undefined, awayOdds: undefined }),
    undefined,
    null,
    { provider: 'OTHER', fetchedAt: '2026-12-31T00:00:00.000Z' } as unknown as ScrapedMarketOdds,
  ]) {
    const res = resolveMelbetOddsForDisplay('HOME_WIN', odds);
    assert.equal(res.isMelbet, false);
    assert.equal(res.odds, undefined);
  }
  // A market Melbet does not price, on a fixture that has other odds.
  const missing = resolveMelbetOddsForDisplay('OVER_35', melbetOdds());
  assert.equal(missing.isMelbet, false);
  assert.equal(missing.odds, undefined);
});

test('remove fair odds: v7 migration drops the fair_odds columns and featured-tip legs still save', async () => {
  // Seed a legacy database the way the app shipped it: both snapshot
  // tables carry a fair_odds column. Then run the real boot schema init
  // (DATA_DIR pointed at a temp dir) and check the columns are gone, the
  // version is v7, and a featured-tip leg still saves via the edited
  // positional INSERT (a miscount there would throw).
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const Database = (await import('better-sqlite3')).default;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-fair-odds-v7-'));
  try {
    const legacy = new Database(path.join(tmp, 'football_engine.db'));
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
        most_likely_outcome_json TEXT,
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
      CREATE TABLE featured_tip_legs (
        id TEXT PRIMARY KEY,
        batch_date TEXT NOT NULL,
        fixture_id TEXT NOT NULL,
        league TEXT,
        league_name TEXT,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        match_date TEXT NOT NULL,
        kick_off_time TEXT,
        timestamp INTEGER,
        market_key TEXT NOT NULL,
        market_name TEXT NOT NULL,
        model_prob REAL NOT NULL,
        melbet_odds REAL NOT NULL,
        fair_odds REAL NOT NULL,
        ev_edge REAL NOT NULL,
        kelly_fraction REAL NOT NULL DEFAULT 0,
        composite_score REAL NOT NULL DEFAULT 0,
        conviction_tier TEXT,
        conviction_score REAL,
        league_accuracy REAL,
        steam_delta REAL,
        tiers_json TEXT,
        status TEXT NOT NULL DEFAULT 'PENDING',
        home_score INTEGER,
        away_score INTEGER,
        snapshot_locked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        settled_at TEXT,
        UNIQUE(batch_date, fixture_id)
      );
      CREATE TABLE melbet_value_edge_recommendations (
        id TEXT PRIMARY KEY,
        fixture_id TEXT NOT NULL,
        league TEXT,
        league_name TEXT,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        match_date TEXT NOT NULL,
        kick_off_time TEXT,
        timestamp INTEGER,
        market_key TEXT NOT NULL,
        market_name TEXT NOT NULL,
        category TEXT,
        model_prob REAL NOT NULL,
        melbet_odds REAL NOT NULL,
        implied_prob REAL NOT NULL,
        fair_odds REAL NOT NULL,
        ev_edge REAL NOT NULL,
        min_ev_threshold REAL NOT NULL DEFAULT 0.03,
        kelly_fraction REAL NOT NULL DEFAULT 0,
        tier TEXT NOT NULL DEFAULT 'SLIGHT',
        conviction_tier TEXT,
        status TEXT NOT NULL DEFAULT 'PENDING',
        home_score INTEGER,
        away_score INTEGER,
        snapshot_locked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        settled_at TEXT,
        UNIQUE(fixture_id, market_key)
      );
      CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT);
    `);
    legacy.close();

    process.env.DATA_DIR = tmp;
    const { enableSqliteManually } = await import('./sqliteClient.js');
    enableSqliteManually({ persist: false });

    const db = new Database(path.join(tmp, 'football_engine.db'));
    try {
      for (const table of ['featured_tip_legs', 'melbet_value_edge_recommendations']) {
        const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        const names = new Set(cols.map((c) => c.name));
        assert.ok(!names.has('fair_odds'), `expected fair_odds to be gone from ${table}`);
        assert.ok(names.has('melbet_odds'), `expected melbet_odds to survive in ${table}`);
      }
      const version = db
        .prepare("SELECT value FROM app_settings WHERE key = 'schema_hygiene_version' LIMIT 1")
        .get() as { value: string };
      assert.equal(version.value, 'v7_20261231_remove_fair_odds');
    } finally {
      db.close();
    }

    // A featured-tip leg (no fairOdds field anymore) still saves, and the
    // stored row carries the real Melbet odd only.
    const { featuredTipsDb } = await import('./featuredTipsDb.js');
    featuredTipsDb.saveDailySnapshot(
      '2027-06-15',
      [
        {
          id: '2027-06-15_fx1',
          batchDate: '2027-06-15',
          fixtureId: 'fx1',
          league: 'E0',
          leagueName: 'Premier League',
          homeTeam: 'Alpha FC',
          awayTeam: 'Beta United',
          matchDate: '2027-06-15',
          kickOffTime: '19:00',
          marketKey: 'HOME_WIN',
          marketName: 'Alpha FC Win',
          modelProb: 0.55,
          melbetOdds: 2.1,
          evEdge: 0.155,
          kellyFraction: 0.05,
          compositeScore: 82,
          tiers: [],
          status: 'PENDING',
          snapshotLocked: false,
          createdAt: '2026-12-31T00:00:00.000Z',
        },
      ],
      []
    );
    const check = new Database(path.join(tmp, 'football_engine.db'));
    try {
      const row = check
        .prepare('SELECT melbet_odds AS melbetOdds, ev_edge AS evEdge FROM featured_tip_legs WHERE id = ?')
        .get('2027-06-15_fx1') as { melbetOdds: number; evEdge: number };
      assert.equal(row.melbetOdds, 2.1);
      assert.equal(row.evEdge, 0.155);
    } finally {
      check.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
