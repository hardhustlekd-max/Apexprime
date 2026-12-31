import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isKickedOffUnreconciledRow,
  selectBulkReconcileCandidates,
  splitIntoChunks,
  shouldStartBulkReconcileRun,
  BULK_RECONCILE_CHUNK_SIZE,
  type BulkReconcileRow,
} from './predictionsDb.js';

/**
 * Tests for the bulk "Reconcile now" feature: the 15-min scheduler barely
 * runs on Railway Free (server sleeps, gates block it), so a button
 * reconciles every kicked-off match at once. These tests pin down which
 * matches qualify as "kicked off and unreconciled", the chunking, and the
 * don't-run-twice guard — all pure, so they run without a database.
 */

const dayMs = 86_400_000;
const todayStr = new Date().toISOString().slice(0, 10);
const yesterdayStr = new Date(Date.now() - dayMs).toISOString().slice(0, 10);
const tomorrowStr = new Date(Date.now() + dayMs).toISOString().slice(0, 10);

function utcHhMm(msAgo: number): string {
  const d = new Date(Date.now() - msAgo);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function row(overrides: Partial<BulkReconcileRow>): BulkReconcileRow {
  return {
    fixture_id: 'fx1',
    status: 'SCHEDULED',
    match_state: 'upcoming',
    match_date: todayStr,
    kick_off_time: '12:00',
    home_score: null,
    away_score: null,
    ...overrides,
  };
}

test('selects a match finished yesterday with no scores', () => {
  assert.equal(
    isKickedOffUnreconciledRow(row({ match_date: yesterdayStr })),
    true
  );
});

test('selects a match kicked off 3h ago today with no scores', () => {
  assert.equal(
    isKickedOffUnreconciledRow(row({ kick_off_time: utcHhMm(3 * 60 * 60 * 1000) })),
    true
  );
});

test('does not select a match kicked off 30 min ago today', () => {
  assert.equal(
    isKickedOffUnreconciledRow(row({ kick_off_time: utcHhMm(30 * 60 * 1000) })),
    false
  );
});

test('does not select an upcoming match tomorrow', () => {
  assert.equal(
    isKickedOffUnreconciledRow(row({ match_date: tomorrowStr })),
    false
  );
});

test('does not select an already reconciled FINISHED match with scores', () => {
  assert.equal(
    isKickedOffUnreconciledRow(
      row({ status: 'FINISHED', match_state: 'completed', home_score: 2, away_score: 1 })
    ),
    false
  );
});

test('selects a FINISHED match still missing its scores', () => {
  assert.equal(isKickedOffUnreconciledRow(row({ status: 'FINISHED' })), true);
});

test('selects a LIVE match', () => {
  assert.equal(isKickedOffUnreconciledRow(row({ status: 'LIVE' })), true);
});

test('does not select POSTPONED or CANCELLED matches', () => {
  assert.equal(isKickedOffUnreconciledRow(row({ status: 'POSTPONED' })), false);
  assert.equal(isKickedOffUnreconciledRow(row({ status: 'CANCELLED' })), false);
});

test('selects a match with kick_off_time FT', () => {
  assert.equal(isKickedOffUnreconciledRow(row({ kick_off_time: 'FT' })), true);
});

test('selectBulkReconcileCandidates keeps only qualifying rows', () => {
  const rows = [
    row({ fixture_id: 'a', match_date: yesterdayStr }),
    row({ fixture_id: 'b', match_date: tomorrowStr }),
    row({ fixture_id: 'c', status: 'POSTPONED', match_date: yesterdayStr }),
    row({ fixture_id: 'd', status: 'LIVE' }),
  ];
  assert.deepEqual(
    selectBulkReconcileCandidates(rows).map((r) => r.fixture_id),
    ['a', 'd']
  );
});

test('splitIntoChunks bounds each chunk at the bulk chunk size', () => {
  const ids = Array.from({ length: 250 }, (_, i) => `fx${i}`);
  const chunks = splitIntoChunks(ids, BULK_RECONCILE_CHUNK_SIZE);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].length, 100);
  assert.equal(chunks[1].length, 100);
  assert.equal(chunks[2].length, 50);
  assert.deepEqual(chunks.flat(), ids);
});

test('splitIntoChunks handles an empty list and a single chunk', () => {
  assert.deepEqual(splitIntoChunks([], 100), []);
  assert.deepEqual(splitIntoChunks(['a'], 100), [['a']]);
});

test('start guard: starts when nothing runs and no sync job is active', () => {
  assert.deepEqual(
    shouldStartBulkReconcileRun({ existingRunStatus: null, syncJobActive: false }),
    { start: true, reason: 'ok' }
  );
  assert.deepEqual(
    shouldStartBulkReconcileRun({ existingRunStatus: 'completed', syncJobActive: false }),
    { start: true, reason: 'ok' }
  );
});

test('start guard: refuses a second run while one is in progress', () => {
  assert.deepEqual(
    shouldStartBulkReconcileRun({ existingRunStatus: 'running', syncJobActive: false }),
    { start: false, reason: 'already-running' }
  );
});

test('start guard: refuses while a Full Sync job is active', () => {
  assert.deepEqual(
    shouldStartBulkReconcileRun({ existingRunStatus: null, syncJobActive: true }),
    { start: false, reason: 'sync-job-running' }
  );
});
