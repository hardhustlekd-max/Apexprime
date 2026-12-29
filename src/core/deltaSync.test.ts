import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { ensureDeltaSyncSchema, isSqliteMalformedError, verifyDbIntegrityQuick } from './sqliteClient.js';
import { generateUuid } from './localDb.js';

describe('delta-sync schema & UUID utilities', () => {
  it('migrates synced tables with updated_at/sync_updated_at and deleted_at idempotently', () => {
    const mem = new Database(':memory:');
    mem.exec(`
      CREATE TABLE bets (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        stake REAL NOT NULL,
        total_odds REAL NOT NULL,
        potential_win REAL NOT NULL,
        currency TEXT NOT NULL DEFAULT 'Birr',
        status TEXT NOT NULL DEFAULT 'PENDING',
        selections_json TEXT NOT NULL,
        placed_at TEXT NOT NULL,
        evaluated_at TEXT
      );
      CREATE TABLE app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE league_standings (
        league_code TEXT PRIMARY KEY,
        league_name TEXT NOT NULL,
        standings_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO bets VALUES ('b1', 'u1', 100, 2.0, 200, 'Birr', 'PENDING', '[]', '2026-01-01T00:00:00Z', NULL);
      INSERT INTO app_settings VALUES ('engine_settings', '{}');
      INSERT INTO league_standings VALUES ('E0', 'Premier League', '[]', '2026-01-02T00:00:00Z');
    `);

    ensureDeltaSyncSchema(mem);
    // Second run must be a safe no-op
    ensureDeltaSyncSchema(mem);

    const betCols = (mem.prepare('PRAGMA table_info(bets)').all() as any[]).map((c) => c.name);
    assert.ok(betCols.includes('updated_at'));
    assert.ok(betCols.includes('deleted_at'));

    const settingsCols = (mem.prepare('PRAGMA table_info(app_settings)').all() as any[]).map((c) => c.name);
    assert.ok(settingsCols.includes('updated_at'));
    assert.ok(settingsCols.includes('deleted_at'));

    const standingCols = (mem.prepare('PRAGMA table_info(league_standings)').all() as any[]).map((c) => c.name);
    assert.ok(standingCols.includes('sync_updated_at'));
    assert.ok(standingCols.includes('deleted_at'));

    const betRow = mem.prepare('SELECT updated_at, deleted_at FROM bets WHERE id = ?').get('b1') as any;
    assert.ok(typeof betRow.updated_at === 'number' && betRow.updated_at > 0);
    assert.equal(betRow.deleted_at, null);

    const standingRow = mem.prepare('SELECT updated_at, sync_updated_at, deleted_at FROM league_standings WHERE league_code = ?').get('E0') as any;
    assert.equal(standingRow.updated_at, '2026-01-02T00:00:00Z');
    assert.ok(typeof standingRow.sync_updated_at === 'number' && standingRow.sync_updated_at > 0);
    assert.equal(standingRow.deleted_at, null);

    // Verify soft delete hides row from active queries while preserving delta tombstone
    const delTs = Date.now() + 1000;
    mem.prepare('UPDATE bets SET deleted_at = ?, updated_at = ? WHERE id = ?').run(delTs, delTs, 'b1');
    const activeCount = (mem.prepare('SELECT COUNT(*) AS cnt FROM bets WHERE deleted_at IS NULL').get() as any).cnt;
    const deltaCount = (mem.prepare('SELECT COUNT(*) AS cnt FROM bets WHERE updated_at > ? OR deleted_at > ?').get(delTs - 1, delTs - 1) as any).cnt;
    assert.equal(activeCount, 0);
    assert.equal(deltaCount, 1);

    assert.equal(verifyDbIntegrityQuick(mem), true);
    mem.close();
    assert.equal(verifyDbIntegrityQuick(mem), false);
  });

  it('preserves updated_at timestamps on bet updates for delta sync propagation', () => {
    const mem = new Database(':memory:');
    mem.exec(`
      CREATE TABLE bets (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'PENDING',
        total_odds REAL NOT NULL,
        potential_win REAL NOT NULL,
        selections_json TEXT NOT NULL,
        placed_at TEXT NOT NULL,
        evaluated_at TEXT,
        updated_at INTEGER,
        deleted_at INTEGER
      );
      INSERT INTO bets (id, status, total_odds, potential_win, selections_json, placed_at, evaluated_at, updated_at)
      VALUES ('bet_test_1', 'PENDING', 2.5, 250, '[]', '2026-01-01T00:00:00Z', NULL, 1000);
    `);

    const beforeRow = mem.prepare('SELECT updated_at FROM bets WHERE id = ?').get('bet_test_1') as any;
    assert.equal(beforeRow.updated_at, 1000);

    const nowMs = 1750000000000;
    const nowIso = new Date(nowMs).toISOString();
    mem.prepare(
      'UPDATE bets SET status = ?, total_odds = ?, potential_win = ?, selections_json = ?, evaluated_at = ?, updated_at = ? WHERE id = ?'
    ).run('WON', 2.5, 250, '[]', nowIso, nowMs, 'bet_test_1');

    const afterRow = mem.prepare('SELECT status, updated_at, evaluated_at FROM bets WHERE id = ?').get('bet_test_1') as any;
    assert.equal(afterRow.status, 'WON');
    assert.equal(afterRow.updated_at, nowMs);
    assert.equal(afterRow.evaluated_at, nowIso);

    // Ensure delta queries locate the updated bet
    const changed = mem.prepare('SELECT id FROM bets WHERE updated_at > ?').all(1000) as any[];
    assert.equal(changed.length, 1);
    assert.equal(changed[0].id, 'bet_test_1');
    mem.close();
  });

  it('detects SQLite corruption/malformed errors accurately', () => {
    assert.equal(isSqliteMalformedError(new Error('database disk image is malformed')), true);
    assert.equal(isSqliteMalformedError({ code: 'SQLITE_CORRUPT_INDEX', message: 'idx failure' }), true);
    assert.equal(isSqliteMalformedError({ code: 'SQLITE_NOTADB', message: 'file is not a database' }), true);
    assert.equal(isSqliteMalformedError(new Error('SQLITE_BUSY: database is locked')), false);
  });

  it('generates unique client UUIDs', () => {
    const a = generateUuid();
    const b = generateUuid();
    assert.notEqual(a, b);
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });
});
