import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {
  pruneStaleFeedData,
  slimMatchOddsJson,
} from './sqliteClient.js';
import { getUniverseCutoffDate, getCurrentSeason } from './dateUtils.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE flashscore_scraped_matches (
      match_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      match_date TEXT NOT NULL,
      information_json TEXT,
      statistics_json TEXT
    );
    CREATE TABLE upcoming_fixtures (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'SCHEDULED',
      match_date TEXT NOT NULL,
      flashscore_id TEXT
    );
    CREATE TABLE predictions (
      fixture_id TEXT PRIMARY KEY,
      match_state TEXT DEFAULT 'upcoming'
    );
    CREATE TABLE match_odds_cache (
      fixture_id TEXT PRIMARY KEY,
      odds_json TEXT NOT NULL,
      fetched_at TEXT NOT NULL
    );
    CREATE TABLE prediction_measurements_cache (
      fixture_id TEXT PRIMARY KEY,
      h2h_json TEXT NOT NULL,
      calculated_at TEXT NOT NULL
    );
    CREATE TABLE fixture_deletions (
      id TEXT PRIMARY KEY,
      deleted_at INTEGER NOT NULL
    );
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT);
  `);
  return db;
}

const OLD_DATE = '2020-01-15';
const RECENT_DATE = new Date().toISOString().slice(0, 10);
const OLD_TS = '2020-01-15T10:00:00.000Z';
const RECENT_TS = new Date().toISOString();

const fullOdds = JSON.stringify({
  provider: 'MELBET',
  homeOdds: 1.8,
  drawOdds: 3.6,
  awayOdds: 4.5,
  over25Odds: 1.95,
  homeImpliedProb: 0.52,
  marketOddsByKey: { HOME_WIN: 1.8, OVER_25: 1.95 },
  correctScores: { '2-1': 8.5 },
  topCorrectScores: [{ score: '2-1', odds: 8.5, impliedProb: 0.11 }],
  openingHomeOdds: 1.9,
  openingDrawOdds: 3.5,
  openingAwayOdds: 4.2,
  closingHomeOdds: 1.75,
  steamDeltaHome: 0.03,
  oddsUpdatedAt: OLD_TS,
  oddsCapturedAt: OLD_TS,
});

describe('getUniverseCutoffDate', () => {
  it('is the previous-season 1 July or 2 years ago, whichever is earlier', () => {
    const seasonParts = getCurrentSeason().split('/');
    const prevStart = Number.parseInt(seasonParts[0], 10) - 1;
    const seasonCutoff = `${prevStart}-07-01`;
    const twoYearsAgo = new Date(Date.now() - 2 * 365 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    assert.equal(
      getUniverseCutoffDate(),
      seasonCutoff < twoYearsAgo ? seasonCutoff : twoYearsAgo
    );
  });
});

describe('slimMatchOddsJson', () => {
  it('keeps scalar/opening/closing odds and drops derived blobs + implied probs', () => {
    const slimmed = slimMatchOddsJson(fullOdds);
    assert.ok(slimmed);
    const parsed = JSON.parse(slimmed!) as Record<string, unknown>;
    assert.equal(parsed.provider, 'MELBET');
    assert.equal(parsed.homeOdds, 1.8);
    assert.equal(parsed.openingHomeOdds, 1.9);
    assert.equal(parsed.closingHomeOdds, 1.75);
    assert.equal(parsed.steamDeltaHome, 0.03);
    assert.equal(parsed.over25Odds, 1.95);
    assert.equal('marketOddsByKey' in parsed, false);
    assert.equal('correctScores' in parsed, false);
    assert.equal('topCorrectScores' in parsed, false);
    assert.equal('homeImpliedProb' in parsed, false);
  });

  it('returns the original JSON when nothing can be dropped', () => {
    const slim = JSON.stringify({ provider: 'MELBET', homeOdds: 1.8, openingHomeOdds: 1.9 });
    assert.equal(slimMatchOddsJson(slim), slim);
  });

  it('returns null for unparseable input (caller keeps the original)', () => {
    assert.equal(slimMatchOddsJson('not json'), null);
    assert.equal(slimMatchOddsJson('[1,2]'), null);
  });
});

describe('pruneStaleFeedData', () => {
  it('nulls blobs only for finished scraped matches older than the window', () => {
    const db = makeDb();
    const ins = db.prepare(
      'INSERT INTO flashscore_scraped_matches (match_id, status, match_date, information_json, statistics_json) VALUES (?, ?, ?, ?, ?)'
    );
    ins.run('old-fin', 'FINISHED', OLD_DATE, '[{"a":1}]', '[{"b":2}]');
    ins.run('new-fin', 'FINISHED', RECENT_DATE, '[{"a":1}]', '[{"b":2}]');
    ins.run('old-sched', 'SCHEDULED', OLD_DATE, '[{"a":1}]', '[{"b":2}]');

    const stats = pruneStaleFeedData(db);
    assert.equal(stats.scrapedBlobsNulled, 1);

    const rows = db
      .prepare('SELECT match_id, information_json, statistics_json FROM flashscore_scraped_matches ORDER BY match_id')
      .all() as Array<{ match_id: string; information_json: string | null; statistics_json: string | null }>;
    // Rows stay (scores/status are still used by settlement); only blobs go.
    assert.equal(rows.length, 3);
    assert.equal(rows.find((r) => r.match_id === 'old-fin')?.information_json, null);
    assert.equal(rows.find((r) => r.match_id === 'old-fin')?.statistics_json, null);
    assert.notEqual(rows.find((r) => r.match_id === 'new-fin')?.information_json, null);
    assert.notEqual(rows.find((r) => r.match_id === 'old-sched')?.information_json, null);
    db.close();
  });

  it('deletes stale terminal fixtures and records delta tombstones', () => {
    const db = makeDb();
    const ins = db.prepare('INSERT INTO upcoming_fixtures (id, status, match_date) VALUES (?, ?, ?)');
    ins.run('old-fin', 'FINISHED', OLD_DATE);
    ins.run('old-cancel', 'CANCELLED', OLD_DATE);
    ins.run('old-sched', 'SCHEDULED', OLD_DATE);
    ins.run('new-fin', 'FINISHED', RECENT_DATE);

    const stats = pruneStaleFeedData(db);
    assert.equal(stats.upcomingDeleted, 2);

    const remaining = db.prepare('SELECT id FROM upcoming_fixtures ORDER BY id').all() as Array<{ id: string }>;
    assert.deepEqual(remaining.map((r) => r.id), ['new-fin', 'old-sched']);
    const tombs = db.prepare('SELECT id FROM fixture_deletions ORDER BY id').all() as Array<{ id: string }>;
    assert.deepEqual(tombs.map((r) => r.id), ['old-cancel', 'old-fin']);
    db.close();
  });

  it('slims old odds rows but never touches live fixtures or recent rows', () => {
    const db = makeDb();
    db.prepare("INSERT INTO upcoming_fixtures (id, status, match_date) VALUES ('fs_live1', 'SCHEDULED', ?)").run(RECENT_DATE);
    const ins = db.prepare('INSERT INTO match_odds_cache (fixture_id, odds_json, fetched_at) VALUES (?, ?, ?)');
    ins.run('old1', fullOdds, OLD_TS);
    ins.run('live1', fullOdds, OLD_TS);
    ins.run('recent1', fullOdds, RECENT_TS);

    const stats = pruneStaleFeedData(db);
    assert.equal(stats.oddsSlimmed, 1);

    const old = db.prepare('SELECT odds_json FROM match_odds_cache WHERE fixture_id = ?').get('old1') as { odds_json: string };
    const oldParsed = JSON.parse(old.odds_json) as Record<string, unknown>;
    assert.equal(oldParsed.openingHomeOdds, 1.9);
    assert.equal('marketOddsByKey' in oldParsed, false);
    // Live fixture odds keep the full object (match detail still needs it).
    const live = db.prepare('SELECT odds_json FROM match_odds_cache WHERE fixture_id = ?').get('live1') as { odds_json: string };
    assert.equal(JSON.parse(live.odds_json).marketOddsByKey.HOME_WIN, 1.8);
    const recent = db.prepare('SELECT odds_json FROM match_odds_cache WHERE fixture_id = ?').get('recent1') as { odds_json: string };
    assert.equal(JSON.parse(recent.odds_json).marketOddsByKey.HOME_WIN, 1.8);
    db.close();
  });

  it('deletes old H2H measurements but keeps ones for live fixtures', () => {
    const db = makeDb();
    db.prepare("INSERT INTO upcoming_fixtures (id, status, match_date) VALUES ('fs_live1', 'LIVE', ?)").run(RECENT_DATE);
    const ins = db.prepare('INSERT INTO prediction_measurements_cache (fixture_id, h2h_json, calculated_at) VALUES (?, ?, ?)');
    ins.run('old1', '{"matchesCount":3}', OLD_TS);
    ins.run('live1', '{"matchesCount":3}', OLD_TS);
    ins.run('recent1', '{"matchesCount":3}', RECENT_TS);

    const stats = pruneStaleFeedData(db);
    assert.equal(stats.measurementsDeleted, 1);
    const remaining = db.prepare('SELECT fixture_id FROM prediction_measurements_cache ORDER BY fixture_id').all() as Array<{ fixture_id: string }>;
    assert.deepEqual(remaining.map((r) => r.fixture_id), ['live1', 'recent1']);
    db.close();
  });

  it('is idempotent — a second run changes nothing', () => {
    const db = makeDb();
    db.prepare("INSERT INTO flashscore_scraped_matches (match_id, status, match_date, information_json, statistics_json) VALUES ('old-fin', 'FINISHED', ?, '[{}]', '[{}]')").run(OLD_DATE);
    db.prepare("INSERT INTO upcoming_fixtures (id, status, match_date) VALUES ('old-fin', 'FINISHED', ?)").run(OLD_DATE);
    db.prepare('INSERT INTO match_odds_cache (fixture_id, odds_json, fetched_at) VALUES (?, ?, ?)').run('old1', fullOdds, OLD_TS);
    db.prepare('INSERT INTO prediction_measurements_cache (fixture_id, h2h_json, calculated_at) VALUES (?, ?, ?)').run('old1', '{}', OLD_TS);

    const first = pruneStaleFeedData(db);
    assert.ok(first.scrapedBlobsNulled + first.upcomingDeleted + first.oddsSlimmed + first.measurementsDeleted > 0);
    const second = pruneStaleFeedData(db);
    assert.deepEqual(second, {
      scrapedBlobsNulled: 0,
      upcomingDeleted: 0,
      oddsSlimmed: 0,
      measurementsDeleted: 0,
    });
    db.close();
  });
});
