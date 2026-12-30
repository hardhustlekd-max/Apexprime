import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldRunScheduledReconciliation } from './predictionsDb.js';

/**
 * Regression tests for "match reconciling (polling) is not implemented /
 * not working": the scheduler existed, but its tick almost never fired on
 * the Railway Free tier. It required scraping ON, skipped after 4 min idle
 * in low-memory mode (and /api/health keep-alive pings deliberately do NOT
 * reset the idle clock), and skipped at the soft 56% memory-trim threshold
 * the governor hovers around. On a quiet server all three were true at
 * once, so finished matches were never reconciled and placed bets never
 * settled. The new gate: SQLite on + candidates exist + memory below the
 * CRITICAL ratio. Scraping is not an input — local reconciliation needs no
 * scraping (the remote step no-ops itself when scraping is off) — and
 * idleness never blocks a tick, because matches finish while nobody is
 * watching.
 */

const base = {
  sqliteEnabled: true,
  rssMB: 100,
  ramBudgetMB: 300,
  criticalRssRatio: 0.78,
  hasCandidates: true,
};

test('runs when SQLite is on and candidates exist', () => {
  assert.deepEqual(shouldRunScheduledReconciliation(base), { run: true, reason: 'ok' });
});

test('does not run when SQLite is off', () => {
  assert.deepEqual(shouldRunScheduledReconciliation({ ...base, sqliteEnabled: false }), {
    run: false,
    reason: 'sqlite-off',
  });
});

test('does not run when there are no reconciliation candidates', () => {
  assert.deepEqual(shouldRunScheduledReconciliation({ ...base, hasCandidates: false }), {
    run: false,
    reason: 'no-candidates',
  });
});

test('runs at the old soft-trim memory level (60% of budget) — the starvation fix', () => {
  // Old tick skipped at >=56% of budget; the governor hovers there, so the
  // tick almost always skipped. Only critical pressure (78% low-memory)
  // may skip now.
  assert.deepEqual(
    shouldRunScheduledReconciliation({ ...base, rssMB: 180, ramBudgetMB: 300 }),
    { run: true, reason: 'ok' }
  );
});

test('runs just below critical memory pressure', () => {
  assert.deepEqual(
    shouldRunScheduledReconciliation({ ...base, rssMB: 233, ramBudgetMB: 300 }),
    { run: true, reason: 'ok' }
  );
});

test('does not run at or above critical memory pressure', () => {
  assert.deepEqual(
    shouldRunScheduledReconciliation({ ...base, rssMB: 234, ramBudgetMB: 300 }),
    { run: false, reason: 'memory-critical' }
  );
  assert.deepEqual(
    shouldRunScheduledReconciliation({ ...base, rssMB: 280, ramBudgetMB: 300 }),
    { run: false, reason: 'memory-critical' }
  );
});
