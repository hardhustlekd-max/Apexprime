import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {
  applyFixtureDelta,
  classifyFixtureDelta,
  deltaSinceToIso,
  DELTA_MAX_AGE_MS,
  isTerminalFixtureStatus,
  parseDeltaSince,
  patchFixtureGroups,
} from './fixtureDelta.js';
import { ApexLocalDB, FIXTURE_SNAPSHOT_MAX_ROWS } from './localDb.js';
import type { Fixture } from './types.js';

const fx = (id: string, overrides: Partial<Fixture> = {}): Fixture =>
  ({
    id,
    providerId: 'FLASHSCORE',
    league: 'E0',
    leagueName: 'Premier League',
    matchDate: '2026-12-31',
    kickOffTime: '15:00',
    homeTeam: 'Home',
    awayTeam: 'Away',
    status: 'SCHEDULED',
    ...overrides,
  }) as Fixture;

describe('parseDeltaSince', () => {
  it('accepts Unix-ms numbers and numeric strings', () => {
    assert.equal(parseDeltaSince(1767000000000), 1767000000000);
    assert.equal(parseDeltaSince('1767000000000'), 1767000000000);
  });

  it('accepts ISO date strings', () => {
    assert.equal(parseDeltaSince('2026-12-30T10:00:00.000Z'), Date.parse('2026-12-30T10:00:00.000Z'));
  });

  it('rejects missing, negative and unparseable values', () => {
    assert.equal(parseDeltaSince(undefined), null);
    assert.equal(parseDeltaSince(''), null);
    assert.equal(parseDeltaSince('not-a-date'), null);
    assert.equal(parseDeltaSince(-5), null);
    assert.equal(parseDeltaSince(Number.NaN), null);
  });

  it('round-trips through the ISO text stored in updated_at', () => {
    const since = 1767000000000;
    assert.equal(deltaSinceToIso(since), new Date(since).toISOString());
    assert.equal(Date.parse(deltaSinceToIso(since)), since);
  });
});

describe('classifyFixtureDelta', () => {
  it('returns changed-only fixtures and terminal rows as removedIds', () => {
    const res = classifyFixtureDelta(
      [
        fx('a', { status: 'SCHEDULED' }),
        fx('b', { status: 'FINISHED', score: { home: 2, away: 1 } }),
        fx('c', { status: 'CANCELLED' }),
      ],
      [],
      1767000001000,
      42
    );
    assert.equal(res.success, true);
    assert.deepEqual(res.changed.map((f) => f.id), ['a']);
    assert.deepEqual([...res.removedIds].sort(), ['b', 'c']);
    assert.equal(res.serverTimestamp, 1767000001000);
    assert.equal(res.fullRefreshRecommended, false);
    assert.equal(res.totalCount, 42);
  });

  it('merges tombstoned deletions into removedIds', () => {
    const res = classifyFixtureDelta([fx('a')], ['gone-1', 'gone-2'], 1000, 1);
    assert.deepEqual([...res.removedIds].sort(), ['gone-1', 'gone-2']);
    assert.deepEqual(res.changed.map((f) => f.id), ['a']);
  });

  it('recommends a full refresh after a wipe or an oversized delta', () => {
    const wiped = classifyFixtureDelta([fx('a')], [], 1000, 1, { wipedSince: true });
    assert.equal(wiped.fullRefreshRecommended, true);
    assert.deepEqual(wiped.changed, []);
    assert.deepEqual(wiped.removedIds, []);

    const huge = classifyFixtureDelta(
      Array.from({ length: 501 }, (_, i) => fx(`f${i}`)),
      [],
      1000,
      501,
      { maxRows: 500 }
    );
    assert.equal(huge.fullRefreshRecommended, true);
    assert.deepEqual(huge.changed, []);
  });

  it('treats terminal statuses case-insensitively', () => {
    assert.equal(isTerminalFixtureStatus('finished'), true);
    assert.equal(isTerminalFixtureStatus('SCHEDULED'), false);
    assert.equal(isTerminalFixtureStatus(undefined), false);
  });
});

describe('applyFixtureDelta (in-place patching)', () => {
  it('replaces changed fixtures at their old position, preserves order and scroll identity', () => {
    const cached = [fx('a'), fx('b'), fx('c')];
    const changed = [fx('b', { status: 'LIVE', score: { home: 1, away: 0 } })];
    const next = applyFixtureDelta(cached, changed, []);
    assert.deepEqual(next.map((f) => f.id), ['a', 'b', 'c']);
    assert.equal(next[1].status, 'LIVE');
    assert.deepEqual(next[1].score, { home: 1, away: 0 });
    assert.equal(next[0], cached[0]);
    assert.equal(next[2], cached[2]);
    // Input is never mutated
    assert.equal(cached[1].status, 'SCHEDULED');
  });

  it('drops removed ids and appends genuinely new fixtures', () => {
    const cached = [fx('a'), fx('b'), fx('c')];
    const next = applyFixtureDelta(cached, [fx('d')], ['b']);
    assert.deepEqual(next.map((f) => f.id), ['a', 'c', 'd']);
  });

  it('removal wins over a change for the same id', () => {
    const cached = [fx('a'), fx('b')];
    const next = applyFixtureDelta(cached, [fx('b', { status: 'LIVE' })], ['b']);
    assert.deepEqual(next.map((f) => f.id), ['a']);
  });

  it('is a no-op for an empty delta', () => {
    const cached = [fx('a'), fx('b')];
    const next = applyFixtureDelta(cached, [], []);
    assert.deepEqual(next.map((f) => f.id), ['a', 'b']);
  });
});

describe('patchFixtureGroups', () => {
  it('drops groups that lost every fixture and keeps the rest in order', () => {
    const groups = [
      { headerKey: 'E0_x', leagueKey: 'E0', leagueName: 'Premier League', fixtureIds: ['a', 'b'] },
      { headerKey: 'S1_x', leagueKey: 'S1', leagueName: 'La Liga', fixtureIds: ['c'] },
    ];
    const next = patchFixtureGroups(groups, [fx('a'), fx('d', { league: 'I1', leagueName: 'Serie A' })]);
    assert.deepEqual(next.map((g) => g.headerKey), ['E0_x', 'I1_Serie A']);
    assert.deepEqual(next[0].fixtureIds, ['a']);
    assert.deepEqual(next[1].fixtureIds, ['d']);
  });
});

describe('delta SQL semantics on an in-memory database', () => {
  it('updated_at ISO-text comparison returns only rows changed since `since`, including terminal rows', () => {
    const mem = new Database(':memory:');
    mem.exec(`
      CREATE TABLE upcoming_fixtures (
        id TEXT PRIMARY KEY, league TEXT, league_name TEXT, match_date TEXT,
        kick_off_time TEXT, home_team TEXT, away_team TEXT,
        status TEXT NOT NULL DEFAULT 'SCHEDULED', updated_at TEXT NOT NULL
      );
      CREATE TABLE fixture_deletions (id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
      INSERT INTO upcoming_fixtures VALUES
        ('old', 'E0', 'Premier League', '2026-12-31', '15:00', 'H1', 'A1', 'SCHEDULED', '2026-12-30T08:00:00.000Z'),
        ('new', 'E0', 'Premier League', '2026-12-31', '17:30', 'H2', 'A2', 'SCHEDULED', '2026-12-30T11:00:00.000Z'),
        ('fin', 'E0', 'Premier League', '2026-12-30', '20:00', 'H3', 'A3', 'FINISHED', '2026-12-30T10:30:00.000Z');
      INSERT INTO fixture_deletions VALUES ('deleted-1', 1798624801000);
    `);
    const since = Date.parse('2026-12-30T10:00:00.000Z');
    const sinceIso = deltaSinceToIso(since);
    // Same predicate the delta service relies on (updated_at > since, ISO text).
    const rows = mem
      .prepare('SELECT id, status FROM upcoming_fixtures WHERE updated_at > ? ORDER BY id')
      .all(sinceIso) as Array<{ id: string; status: string }>;
    assert.deepEqual(rows.map((r) => r.id), ['fin', 'new']);

    const tombstones = mem
      .prepare('SELECT id FROM fixture_deletions WHERE deleted_at > ?')
      .all(since) as Array<{ id: string }>;
    const res = classifyFixtureDelta(
      rows.map((r) => fx(r.id, { status: r.status as Fixture['status'] })),
      tombstones.map((t) => t.id),
      since + 1000,
      3
    );
    assert.deepEqual(res.changed.map((f) => f.id), ['new']);
    assert.deepEqual([...res.removedIds].sort(), ['deleted-1', 'fin']);
    assert.equal(res.fullRefreshRecommended, false);
    mem.close();
  });

  it('a wipe sentinel newer than `since` forces a full refresh', () => {
    const mem = new Database(':memory:');
    mem.exec(`
      CREATE TABLE fixture_deletions (id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
      INSERT INTO fixture_deletions VALUES ('__ALL__', 1798624801000);
    `);
    const since = Date.parse('2026-12-30T10:00:00.000Z');
    const wipe = mem
      .prepare("SELECT 1 AS found FROM fixture_deletions WHERE id = '__ALL__' AND deleted_at > ?")
      .get(since) as { found?: number } | undefined;
    assert.equal(Boolean(wipe?.found), true);
    const res = classifyFixtureDelta([fx('a')], [], since + 1000, 0, { wipedSince: true });
    assert.equal(res.fullRefreshRecommended, true);
    mem.close();
  });
});

describe('Dexie v3 upgrade path (fixture_snapshots)', () => {
  it('declares versions 1-3, keeps every v1/v2 store, and adds fixture_snapshots', () => {
    const db = new ApexLocalDB();
    // Dexie exposes the declared versions without opening the database,
    // so this runs in Node with no IndexedDB present. `_versions` is
    // Dexie's internal list (versions 1, 2 and 3 must all be declared so
    // an existing install upgrades through them in order).
    const declared = (db as any)._versions.map((v: any) => v._cfg.version);
    assert.deepEqual(declared, [1, 2, 3]);
    assert.equal(db.verno, 3);
    // The v1 stores must be byte-identical in every version's schema, so
    // the v2/v3 upgrades only ADD tables and never rewrite existing ones.
    const schemas = (db as any)._versions.map((v: any) => v._cfg.dbschema);
    const stable = (s: unknown) => JSON.stringify(s);
    assert.equal(stable(schemas[0].bets), stable(schemas[1].bets));
    assert.equal(stable(schemas[1].bets), stable(schemas[2].bets));
    assert.equal(stable(schemas[0].league_standings), stable(schemas[2].league_standings));
    assert.ok('fixture_snapshots' in schemas[2]);
    const names = db.tables.map((t: any) => t.name);
    for (const expected of [
      'bets',
      'app_settings',
      'user_preferences',
      'featured_tip_legs',
      'featured_accumulators',
      'league_standings',
      'league_performance_rankings',
      'sync_outbox',
      'sync_meta',
      'cached_payloads',
      'fixture_snapshots',
    ]) {
      assert.ok(names.includes(expected), `missing table ${expected}`);
    }
    const snaps = db.table('fixture_snapshots');
    assert.equal(snaps.schema.primKey.name, 'key');
    assert.ok(snaps.schema.indexes.map((i: any) => i.name).includes('updated_at'));
    assert.equal(FIXTURE_SNAPSHOT_MAX_ROWS, 8);
    assert.ok(DELTA_MAX_AGE_MS > 0);
  });
});
