import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Regression tests: "betslips — all bets not reconciled".
// Root cause (proven by the three BUG tests below): settlement only ever
// ran as a side effect of a reconcile pass UPDATING a prediction row —
// reconcileStaleMatches settled only when updatedCount > 0, and the bulk
// run never called evaluateBets() itself. So a PENDING bet on a finished
// match stayed PENDING forever when (a) its predictions row was already
// FINISHED+scored, (b) only the repair step ran, or (c) the match had no
// predictions row at all — even though the finished score was in the
// tables and evaluateBets() would have settled it instantly.
// Runs the REAL db + predictionsDb singletons against a fresh temp DB
// (real schema via initSqliteSchema), seeding rows exactly the way the app
// stores them, then runs the REAL settle paths and checks whether the bet
// flips PENDING -> WON. No network: scraping stays off, so the remote
// phase of the bulk run is skipped (local-only), like a server with
// Load Data on but no feed fetch in this window.
//
// DB_DIR must be set BEFORE any app module is imported (imports below are
// dynamic, and node:test runs this file in its own process).
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-betslip-repro-'));
process.env.DB_DIR = tmpDir;

const dayMs = 86_400_000;
const yesterdayStr = new Date(Date.now() - dayMs).toISOString().slice(0, 10);

let seq = 0;
function nextIds() {
  seq += 1;
  return { n: seq, fid: `fs_2000${seq}`, rawId: `2000${seq}`, betId: `bet-repro-${seq}` };
}

async function loadApp() {
  const sqliteClient: any = await import('./sqliteClient.js');
  sqliteClient.enableSqliteManually();
  // First access through the proxy initialises the real schema.
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const { db }: any = await import('./db.js');
  const { predictionsDb }: any = await import('./predictionsDb.js');
  return { sqliteDb: sqliteClient.sqliteDb, db, predictionsDb };
}

function seedMatch(sqliteDb: any, ids: { n: number; fid: string; rawId: string; betId: string }, opts?: {
  predictionFinishedScored?: boolean;
  predictionInconsistentState?: boolean;
  withPredictionRow?: boolean;
}) {
  const withPredictionRow = opts?.withPredictionRow !== false;
  const fixtureJson = JSON.stringify({
    id: ids.fid,
    providerId: 'FLASHSCORE',
    league: 'E0',
    leagueName: 'England: Premier League',
    matchDate: yesterdayStr,
    kickOffTime: '19:00',
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    status: 'SCHEDULED',
  });
  if (withPredictionRow) {
    const finishedScored = opts?.predictionFinishedScored === true;
    const inconsistent = opts?.predictionInconsistentState === true;
    sqliteDb
      .prepare(
        `INSERT INTO predictions
         (fixture_id, league, league_name, match_date, kick_off_time, status, match_state,
          home_team, away_team, home_score, away_score, full_fixture_json, predicted_at)
         VALUES (?, 'E0', 'England: Premier League', ?, ?, ?, ?, 'Arsenal', 'Chelsea', ?, ?, ?, ?)`
      )
      .run(
        ids.fid,
        yesterdayStr,
        // Consistent FINISHED row: kick_off_time 'FT'. Inconsistent-state
        // row: scores + FINISHED status but kick_off_time still '19:00'
        // and match_state still 'upcoming' (what a row looks like before
        // the repair step runs).
        finishedScored ? 'FT' : '19:00',
        finishedScored || inconsistent ? 'FINISHED' : 'SCHEDULED',
        finishedScored ? 'completed' : 'upcoming',
        finishedScored || inconsistent ? 2 : null,
        finishedScored || inconsistent ? 1 : null,
        fixtureJson,
        new Date().toISOString()
      );
  }
  sqliteDb
    .prepare(
      `INSERT INTO upcoming_fixtures
       (id, league, league_name, match_date, kick_off_time, home_team, away_team, status, score_json, updated_at)
       VALUES (?, 'E0', 'England: Premier League', ?, '19:00', 'Arsenal', 'Chelsea', 'SCHEDULED', NULL, ?)`
    )
    .run(ids.fid, yesterdayStr, new Date().toISOString());
}

/** Finish the match the way the Flashscore daily feed does. */
function finishMatch(sqliteDb: any, ids: { fid: string; rawId: string }) {
  sqliteDb
    .prepare(
      `INSERT INTO flashscore_scraped_matches
       (match_id, stage, status, match_date, league_name, home_name, away_name, home_score, away_score, scraped_at)
       VALUES (?, 'England: Premier League', 'FINISHED', ?, 'England: Premier League', 'Arsenal', 'Chelsea', 2, 1, ?)`
    )
    .run(ids.rawId, yesterdayStr, new Date().toISOString());
  sqliteDb
    .prepare(
      `INSERT INTO historical_matches
       (id, div, season, match_date, home_team, away_team, fthg, ftag, ftr)
       VALUES (?, 'E0', '2025/2026', ?, 'Arsenal', 'Chelsea', 2, 1, 'H')`
    )
    .run(`fs_hist_${ids.rawId}`, yesterdayStr);
  sqliteDb
    .prepare(
      `UPDATE upcoming_fixtures SET status = 'FINISHED', kick_off_time = 'FT', score_json = ? WHERE id = ?`
    )
    .run(JSON.stringify({ home: 2, away: 1 }), ids.fid);
}

function placeBet(db: any, ids: { betId: string; fid: string }) {
  db.saveBet({
    id: ids.betId,
    stake: 100,
    totalOdds: 1.8,
    potentialWin: 180,
    currency: 'Birr',
    status: 'PENDING',
    selections: [
      {
        fixtureId: ids.fid,
        homeTeam: 'Arsenal',
        awayTeam: 'Chelsea',
        leagueName: 'England: Premier League',
        marketKey: 'HOME_WIN',
        marketName: 'Home Win',
        odds: 1.8,
        isMelbet: true,
        matchDate: yesterdayStr,
        kickOffTime: '19:00',
      },
    ],
    placedAt: new Date().toISOString(),
  });
}

function betStatus(sqliteDb: any, betId: string): string {
  const row = sqliteDb.prepare('SELECT status FROM bets WHERE id = ?').get(betId) as any;
  return String(row?.status || 'MISSING');
}

async function waitForBulkDone(predictionsDb: any, timeoutMs = 15000): Promise<any> {
  const started = Date.now();
  for (;;) {
    const run = predictionsDb.getBulkReconcileStatus();
    if (!run || run.status !== 'running') return run ?? null;
    if (Date.now() - started > timeoutMs) throw new Error('bulk run did not finish in time');
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('control — db.evaluateBets() settles a finished bet directly', async () => {
  const { sqliteDb, db } = await loadApp();
  const ids = nextIds();
  seedMatch(sqliteDb, ids);
  placeBet(db, ids);
  finishMatch(sqliteDb, ids);
  assert.equal(betStatus(sqliteDb, ids.betId), 'PENDING');
  db.evaluateBets();
  assert.equal(betStatus(sqliteDb, ids.betId), 'WON');
});

test('reconcileStaleMatches(true) settles a finished bet', async () => {
  const { sqliteDb, db, predictionsDb } = await loadApp();
  const ids = nextIds();
  seedMatch(sqliteDb, ids);
  placeBet(db, ids);
  finishMatch(sqliteDb, ids);
  const updated = await predictionsDb.reconcileStaleMatches(true);
  assert.ok(updated > 0, `expected reconcile to update rows, got ${updated}`);
  assert.equal(betStatus(sqliteDb, ids.betId), 'WON');
});

test('bulk Reconcile-now settles a finished bet', async () => {
  const { sqliteDb, db, predictionsDb } = await loadApp();
  const ids = nextIds();
  seedMatch(sqliteDb, ids);
  placeBet(db, ids);
  finishMatch(sqliteDb, ids);
  predictionsDb.startBulkReconciliation();
  const run = await waitForBulkDone(predictionsDb);
  assert.equal(run?.status, 'completed');
  assert.equal(betStatus(sqliteDb, ids.betId), 'WON');
});

test('regression — bulk Reconcile-now settles nothing when predictions are already FINISHED+scored but the bet was never settled', async () => {
  const { sqliteDb, db, predictionsDb } = await loadApp();
  const ids = nextIds();
  // The predictions row already carries the finished score (as after any
  // reconcile pass that updated predictions), but the bet was never
  // settled — e.g. the settle call was skipped, or the server restarted
  // between the update and the settle.
  seedMatch(sqliteDb, ids, { predictionFinishedScored: true });
  placeBet(db, ids);
  finishMatch(sqliteDb, ids);
  assert.equal(betStatus(sqliteDb, ids.betId), 'PENDING');
  predictionsDb.startBulkReconciliation();
  const run = await waitForBulkDone(predictionsDb);
  assert.equal(run?.status, 'completed');
  // Desired: the finished score is in the tables, so the bet must settle.
  assert.equal(betStatus(sqliteDb, ids.betId), 'WON');
});

test('regression — reconcileStaleMatches repair-only pass never settles', async () => {
  const { sqliteDb, db, predictionsDb } = await loadApp();
  const ids = nextIds();
  // Scores + FINISHED status, but match_state/kick_off_time not yet
  // repaired: the repair step updates the row, then the function returns
  // early (pendingRows empty) without settling.
  seedMatch(sqliteDb, ids, { predictionInconsistentState: true });
  placeBet(db, ids);
  finishMatch(sqliteDb, ids);
  const updated = await predictionsDb.reconcileStaleMatches(true);
  assert.ok(updated > 0, `expected the repair step to update rows, got ${updated}`);
  assert.equal(betStatus(sqliteDb, ids.betId), 'WON');
});

test('regression — bulk Reconcile-now settles nothing for a finished match with no predictions row', async () => {
  const { sqliteDb, db, predictionsDb } = await loadApp();
  const ids = nextIds();
  // No predictions row at all (match never predicted / prediction deleted),
  // but the finished score is in upcoming_fixtures + scraped tables.
  seedMatch(sqliteDb, ids, { withPredictionRow: false });
  placeBet(db, ids);
  finishMatch(sqliteDb, ids);
  predictionsDb.startBulkReconciliation();
  const run = await waitForBulkDone(predictionsDb);
  assert.equal(run?.status, 'completed');
  assert.equal(betStatus(sqliteDb, ids.betId), 'WON');
});

test('control — evaluateBets settles a finished bet with no predictions row', async () => {
  const { sqliteDb, db } = await loadApp();
  const ids = nextIds();
  seedMatch(sqliteDb, ids, { withPredictionRow: false });
  placeBet(db, ids);
  finishMatch(sqliteDb, ids);
  db.evaluateBets();
  assert.equal(betStatus(sqliteDb, ids.betId), 'WON');
});
