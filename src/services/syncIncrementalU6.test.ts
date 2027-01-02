import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// FULL SYNC SPEED — PHASE 3, U6: INCREMENTAL DAILY SYNC.
//
// Spec: FULL_SYNC_UNDER_10_MIN.md §2.6 (steady-state daily model),
// §3 (the floor), §4.2 (what is achievable).
//
// The honest redefinition: a from-scratch Full Sync cannot reach 10
// minutes at 1 req/s/host (floor ~18-25 min even with U1-U5). A daily
// INCREMENTAL sync can — ~6-10 min daily (~4-7 min if the VZip horizon
// proves 7 days) — because the archive crawl, the full standings
// re-fetch, the full H2H prefetch and the full shots sweep are NOT in
// the daily job; they run weekly. The full pass stays available weekly
// and on demand and is NOT removed.
//
// What this change builds:
//   - a "since last successful sync" planner (new module
//     incrementalSyncPlanner.ts): per-lane changed sets computed from
//     state that already exists (upcoming_fixtures.updated_at via the
//     updatedSince delta query + idx_upcoming_updated_at,
//     fixture_deletions tombstones, sync_chunks checkpoints, the
//     hydration queue's missing-data tasks, espn_sync_state_v1 TTLs,
//     lastSyncedAt / last-successful-sync in app_settings);
//   - a staleness trigger: a full pass runs if the last full sync is
//     >7 days old, or if the incremental's miss rate spikes (>5% of
//     skipped fixtures turn out to need data — see the threshold
//     comment in the planner), or if a full pass is queued (e.g. after
//     a failed incremental). The weekly schedule is a due-check at
//     incremental time, reusing the existing job machinery — no new
//     scheduler service;
//   - progress reporting that distinguishes incremental from full
//     (distinct job syncMode, step titles, completion summary, stats);
//   - safety invariants: never silently skip a changed league/fixture
//     (when in doubt, fetch); a failed incremental queues the full pass
//     and NEVER updates last-successful-sync; unchanged fixtures'
//     stored rows are byte-identical after an incremental run.
//
// These tests FAIL before the fix and PASS after it. Same stubbed
// harness as the other sync files (real temp DB via initSqliteSchema,
// no live network). The job-level tests reuse the U4 stubbed-job
// harness. This file uses mock.module (espnSyncService) and therefore
// needs --experimental-test-module-mocks.
//
// DB_DIR and LOW_MEMORY_MODE must be set BEFORE any app module is
// imported.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sync-incremental-u6-'));
process.env.DB_DIR = tmpDir;
process.env.LOW_MEMORY_MODE = '1';

// Registered once, at file top level, before any app module is
// imported: mock.module throws if the same specifier is mocked twice
// in one file run, so the job tests share this registration.
mock.module('./espnSyncService.js', {
  namedExports: {
    syncEspnLeagues: async () => ({
      leaguesAttempted: 2,
      standingsSaved: 7,
      standingsSkippedFresh: 0,
      historyInserted: 11,
      historySkippedFresh: 0,
      skippedUnavailable: 0,
      errors: [] as string[],
    }),
  },
});

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DAY_MS = 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;

function dateStr(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

let loaded: any = null;
async function loadApp() {
  if (loaded) return loaded;
  const sqliteClient: any = await import('../core/sqliteClient.js');
  sqliteClient.enableSqliteManually();
  sqliteClient.sqliteDb.prepare('SELECT 1 AS ok').get();
  const { db }: any = await import('../core/db.js');
  const planner: any = await import('./incrementalSyncPlanner.js');
  const { flashscoreScraperService }: any = await import('./flashscoreScraperService.js');
  const { melbetOddsService }: any = await import('./melbetOddsService.js');
  const { enableScrapingManually }: any = await import('../core/scrapingGate.js');
  enableScrapingManually();
  loaded = { sqliteClient, db, planner, flashscoreScraperService, melbetOddsService };
  return loaded;
}

// ---------------------------------------------------------------------------
// Pure planner tests (no DB reads — the planner takes a materialised input).
// ---------------------------------------------------------------------------

function ref(id: string, league: string, home: string, away: string, matchDate: string, extra: any = {}) {
  return { id, league, leagueName: `${league} League`, homeTeam: home, awayTeam: away, matchDate, status: 'SCHEDULED', ...extra };
}

function baseInput(overrides: any = {}) {
  const NOW = Date.now();
  const BASE = NOW - DAY_MS;
  const yday = dateStr(-1);
  const e1 = ref('u6_e1', 'u6alpha', 'U6 Alpha Home One', 'U6 Alpha Away One', dateStr(2));
  const e2 = ref('u6_e2', 'u6alpha', 'U6 Alpha Home Two', 'U6 Alpha Away Two', dateStr(3));
  const e3 = ref('u6_e3', 'u6beta', 'U6 Beta Home', 'U6 Beta Away', dateStr(2));
  const n1 = ref('u6_n1', 'u6gamma', 'U6 Gamma Home One', 'U6 Gamma Away One', dateStr(4));
  const n2 = ref('u6_n2', 'u6gamma', 'U6 Gamma Home Two', 'U6 Gamma Away Two', dateStr(5));
  const fin = ref('u6_fin1', 'u6beta', 'U6 Beta Home', 'U6 Beta Away', yday, { status: 'FINISHED' });
  const input: any = {
    baselineAtMs: BASE,
    nowMs: NOW,
    discovered: [e1, e2, e3, n1, n2],
    preSync: {
      fixtureIds: new Set(['u6_e1', 'u6_e2', 'u6_e3']),
      // e1 + e3 hold fresh odds (fetched 1h ago, 6h TTL); e2 holds none.
      oddsFetchedAtMs: new Map([['u6_e1', NOW - HOUR_MS], ['u6_e3', NOW - HOUR_MS]]),
      hasPredictionIds: new Set(['u6_e1', 'u6_e2']),
    },
    oddsTtlMsById: new Map([['u6_e1', 6 * HOUR_MS], ['u6_e2', 6 * HOUR_MS], ['u6_e3', 6 * HOUR_MS], ['u6_n1', 6 * HOUR_MS], ['u6_n2', 6 * HOUR_MS]]),
    touched: [fin],
    deletedIds: [],
    wipedSinceBaseline: false,
    latestFinishedByLeague: new Map([['u6beta', yday]]),
    standingsSaved: new Map([
      ['u6alpha', { savedAtMs: NOW - 2 * HOUR_MS, teamsCount: 20 }],
      ['u6beta', { savedAtMs: NOW - 3 * DAY_MS, teamsCount: 20 }],
    ]),
    // e3's teams played (and finished) yesterday. Names are
    // cleanStr-normalised (non-alphanumerics become '_').
    finishedTeamNames: new Set(['u6_beta_home', 'u6_beta_away']),
    ...overrides,
  };
  return { input, NOW, BASE, e1, e2, e3, n1, n2, fin };
}

test('U6 planner: new fixtures are included everywhere; unchanged fixtures are skipped everywhere', async () => {
  const { planner } = await loadApp();
  const { input } = baseInput();
  const plan = planner.planIncrementalSync(input);
  assert.equal(plan.fallbackToFull, false, 'a warm baseline must plan incrementally');
  assert.deepEqual([...plan.newFixtureIds].sort(), ['u6_n1', 'u6_n2']);
  assert.deepEqual([...plan.oddsFixtureIds].sort(), ['u6_e2', 'u6_n1', 'u6_n2'], 'new + odds-missing fixtures need odds');
  assert.deepEqual([...plan.h2hFixtureIds].sort(), ['u6_n1', 'u6_n2'], 'H2H is for new pairs only');
  assert.deepEqual([...plan.predictFixtureIds].sort(), ['u6_e2', 'u6_e3', 'u6_n1', 'u6_n2'], 'new + odds-changed + no-prediction + shots-affected fixtures are re-predicted');
  assert.deepEqual([...plan.unchangedFixtureIds].sort(), ['u6_e1'], 'the fresh-odds, predicted, untouched fixture must be the only unchanged one');
});

test('U6 planner: a stale-odds fixture is included; a fresh-odds fixture is skipped', async () => {
  const { planner } = await loadApp();
  // Stale: e1's odds were fetched 7h ago against a 6h TTL.
  const stale = baseInput();
  stale.input.preSync.oddsFetchedAtMs.set('u6_e1', stale.NOW - 7 * HOUR_MS);
  const planStale = planner.planIncrementalSync(stale.input);
  assert.ok(planStale.oddsFixtureIds.includes('u6_e1'), 'stale odds must be re-fetched');
  assert.ok(planStale.predictFixtureIds.includes('u6_e1'), 'stale odds change the prediction inputs');
  assert.ok(!planStale.unchangedFixtureIds.includes('u6_e1'), 'a stale-odds fixture is not unchanged');
  // Fresh: e2 gains fresh odds (fetched 1h ago) — it has a prediction,
  // is untouched and its teams did not play, so it becomes unchanged.
  const fresh = baseInput();
  fresh.input.preSync.oddsFetchedAtMs.set('u6_e2', fresh.NOW - HOUR_MS);
  const planFresh = planner.planIncrementalSync(fresh.input);
  assert.ok(!planFresh.oddsFixtureIds.includes('u6_e2'), 'fresh odds must NOT be re-fetched');
  assert.deepEqual([...planFresh.unchangedFixtureIds].sort(), ['u6_e1', 'u6_e2']);
});

test('U6 planner: a finished match needing results is included (shots + predict + dirty league)', async () => {
  const { planner } = await loadApp();
  const { input } = baseInput();
  const plan = planner.planIncrementalSync(input);
  assert.deepEqual([...plan.finishedFixtureIds].sort(), ['u6_fin1']);
  assert.deepEqual([...plan.shotsFixtureIds].sort(), ['u6_e3'], 'shots run for the teams that finished yesterday, via their upcoming fixture');
  assert.ok(plan.predictFixtureIds.includes('u6_e3'), 'a fixture whose team gained fresh shots data is re-predicted');
  assert.deepEqual([...plan.dirtyLeagueCodes].sort(), ['u6beta', 'u6gamma'], 'the league with a finished match since its table was saved is dirty (u6gamma is dirty too — it has no saved table at all; see the next test)');
  assert.ok(!plan.dirtyLeagueCodes.includes('u6alpha'), 'the league with a fresh table and no finished match since is skipped');
});

test('U6 planner: a league with no saved standings table is dirty; a league with no finished matches at all is clean', async () => {
  const { planner } = await loadApp();
  // u6gamma (the new fixtures' league) has no saved table at all.
  const { input } = baseInput();
  const plan = planner.planIncrementalSync(input);
  assert.ok(plan.dirtyLeagueCodes.includes('u6gamma'), 'no saved table means dirty — never skip on missing data');
  // u6alpha has a saved table and no finished-match record anywhere:
  // standings can only change via finished matches, so there is
  // nothing that could have made its table stale.
  assert.ok(!plan.dirtyLeagueCodes.includes('u6alpha'), 'a saved table with no finished matches since cannot be stale');
});

test('U6 planner: no baseline falls back to the full pass; a wipe tombstone since baseline falls back too', async () => {
  const { planner } = await loadApp();
  const noBaseline = baseInput({ baselineAtMs: null });
  const p1 = planner.planIncrementalSync(noBaseline.input);
  assert.equal(p1.fallbackToFull, true, 'no last successful sync means there is nothing to be incremental against');
  assert.ok(p1.fallbackReason);
  const wiped = baseInput({ wipedSinceBaseline: true });
  const p2 = planner.planIncrementalSync(wiped.input);
  assert.equal(p2.fallbackToFull, true, 'a __ALL__ wipe tombstone invalidates the baseline');
  assert.ok(p2.fallbackReason);
});

test('U6 planner: a touched fixture (updated_at bumped since baseline) is re-predicted — when in doubt, fetch', async () => {
  const { planner } = await loadApp();
  const t = baseInput();
  // e1 was touched since baseline (e.g. hydration wrote to it) but its
  // odds are still fresh and it still has a prediction.
  t.input.touched.push(ref('u6_e1', 'u6alpha', 'U6 Alpha Home One', 'U6 Alpha Away One', dateStr(2)));
  const plan = planner.planIncrementalSync(t.input);
  assert.ok(plan.predictFixtureIds.includes('u6_e1'), 'a fixture written since baseline may have changed inputs — re-predict it');
  assert.ok(!plan.unchangedFixtureIds.includes('u6_e1'));
});

test('U6 planner: a deleted fixture is reported, not fetched', async () => {
  const { planner } = await loadApp();
  const d = baseInput({ deletedIds: ['u6_gone1'] });
  const plan = planner.planIncrementalSync(d.input);
  assert.deepEqual([...plan.deletedIds], ['u6_gone1']);
  assert.ok(!plan.predictFixtureIds.includes('u6_gone1'));
  assert.ok(!plan.oddsFixtureIds.includes('u6_gone1'));
});

// ---------------------------------------------------------------------------
// Miss rate + staleness trigger (pure).
// ---------------------------------------------------------------------------

test('U6 trigger: miss rate is misses over skipped fixtures; >5% queues a full pass', async () => {
  const { planner } = await loadApp();
  // 1 miss in 20 skipped = exactly 5% — at the threshold, not over it.
  const at = planner.computeIncrementalMissRate(Array.from({ length: 20 }, (_, i) => `s${i}`), ['s3']);
  assert.equal(at.misses, 1);
  assert.equal(at.missRate, 0.05);
  assert.equal(at.exceedsThreshold, false);
  const over = planner.computeIncrementalMissRate(Array.from({ length: 20 }, (_, i) => `s${i}`), ['s3', 's7']);
  assert.equal(over.missRate, 0.1);
  assert.equal(over.exceedsThreshold, true, '10% of skipped fixtures needing data is a systematic planner miss, not noise');
  const none = planner.computeIncrementalMissRate(['a', 'b'], []);
  assert.equal(none.missRate, 0);
  assert.equal(none.exceedsThreshold, false);
  assert.equal(planner.INCREMENTAL_MISS_RATE_THRESHOLD, 0.05);
});

test('U6 trigger: full pass when >7 days since the last full, when a full is queued, or when there is no baseline', async () => {
  const { planner } = await loadApp();
  const NOW = Date.now();
  const fresh: any = { lastSuccessfulSyncAtMs: NOW - HOUR_MS, lastFullSyncAtMs: NOW - DAY_MS, fullPassDueReason: null, lastIncrementalMissRate: null, lastIncrementalRunAtMs: NOW - HOUR_MS };
  assert.equal(planner.decideSyncMode(fresh, NOW).mode, 'incremental');
  const stale = { ...fresh, lastFullSyncAtMs: NOW - 8 * DAY_MS };
  const dStale = planner.decideSyncMode(stale, NOW);
  assert.equal(dStale.mode, 'full', 'a full sync >7 days old must trigger a full pass');
  assert.match(dStale.reason, /7 days/);
  const queued = { ...fresh, fullPassDueReason: 'incremental failed: boom' };
  assert.equal(planner.decideSyncMode(queued, NOW).mode, 'full');
  const never: any = { lastSuccessfulSyncAtMs: null, lastFullSyncAtMs: null, fullPassDueReason: null, lastIncrementalMissRate: null, lastIncrementalRunAtMs: null };
  assert.equal(planner.decideSyncMode(never, NOW).mode, 'full', 'no baseline at all means the first run is a full pass');
  const noFull = { ...fresh, lastFullSyncAtMs: null };
  assert.equal(planner.decideSyncMode(noFull, NOW).mode, 'full', 'a successful incremental without any full on record still owes a full pass');
});

// ---------------------------------------------------------------------------
// Last-successful-sync state (real temp DB via app_settings).
// ---------------------------------------------------------------------------

test('U6 state: a failed incremental NEVER updates last-successful-sync and queues the full pass', async () => {
  const { planner } = await loadApp();
  const t0 = Date.now() - 2 * DAY_MS;
  planner.recordSyncSuccess('full', t0);
  const t1 = Date.now() - DAY_MS;
  planner.recordSyncSuccess('incremental', t1);
  let s = planner.getIncrementalSyncState();
  assert.equal(s.lastSuccessfulSyncAtMs, t1);
  assert.equal(s.lastFullSyncAtMs, t0);
  assert.equal(s.fullPassDueReason, null);
  // The incremental fails.
  planner.recordSyncFailure('incremental', 'odds lane threw', Date.now());
  s = planner.getIncrementalSyncState();
  assert.equal(s.lastSuccessfulSyncAtMs, t1, 'a failed incremental must NOT move last-successful-sync');
  assert.equal(s.lastFullSyncAtMs, t0, 'a failed incremental must NOT move last-full-sync either');
  assert.ok(s.fullPassDueReason, 'a failed incremental must queue the full pass');
  assert.match(s.fullPassDueReason, /odds lane threw/);
  assert.equal(planner.decideSyncMode(s, Date.now()).mode, 'full', 'the queued full pass must be picked up by the next run');
  // A full success clears the queue and moves both markers.
  const t2 = Date.now();
  planner.recordSyncSuccess('full', t2);
  s = planner.getIncrementalSyncState();
  assert.equal(s.lastSuccessfulSyncAtMs, t2);
  assert.equal(s.lastFullSyncAtMs, t2);
  assert.equal(s.fullPassDueReason, null);
});

test('U6 state: an incremental success moves last-successful-sync only; a miss-rate spike queues a full pass', async () => {
  const { planner } = await loadApp();
  const t0 = Date.now() - 2 * DAY_MS;
  planner.recordSyncSuccess('full', t0);
  const t1 = Date.now();
  const s = planner.recordSyncSuccess('incremental', t1, 0.1);
  assert.equal(s.lastSuccessfulSyncAtMs, t1, 'a successful incremental DOES update last-successful-sync');
  assert.equal(s.lastFullSyncAtMs, t0, 'a successful incremental must NOT claim to be a full sync');
  assert.equal(s.lastIncrementalMissRate, 0.1);
  assert.ok(s.fullPassDueReason, 'a >5% miss rate must queue the full pass');
  assert.match(s.fullPassDueReason, /miss rate/);
});

// ---------------------------------------------------------------------------
// Convergence: incremental + full == full alone; unchanged rows identical.
// (Checked at planner/store-simulation level: the planner decides the
// sets; the store applies writes only to the planned sets.)
// ---------------------------------------------------------------------------

test('U6 convergence: incremental-then-full converges to full-alone, and unchanged rows are byte-identical after the incremental', async () => {
  const { planner } = await loadApp();
  const { input } = baseInput();
  const plan = planner.planIncrementalSync(input);
  // Fake store: one row per fixture, five stored-data columns.
  const makeStore = () => {
    const m = new Map<string, any>();
    for (const f of input.discovered) {
      m.set(f.id, { odds: `odds-v1-${f.id}`, prediction: `pred-v1-${f.id}`, standings: `stand-${f.league}-v1`, h2h: `h2h-v1-${f.id}`, shots: `shots-v1-${f.id}` });
    }
    return m;
  };
  const applyFull = (store: Map<string, any>) => {
    for (const [id, row] of store) {
      store.set(id, { odds: `odds-v2-${id}`, prediction: `pred-v2-${id}`, standings: `stand-v2`, h2h: `h2h-v2-${id}`, shots: `shots-v2-${id}` });
    }
  };
  const applyIncremental = (store: Map<string, any>) => {
    // Odds lane writes only odds fixtures; H2H only h2h fixtures;
    // shots only shots fixtures; Stage 4 only predict fixtures;
    // standings only dirty leagues.
    for (const id of plan.oddsFixtureIds) store.get(id).odds = `odds-v2-${id}`;
    for (const id of plan.h2hFixtureIds) store.get(id).h2h = `h2h-v2-${id}`;
    for (const id of plan.shotsFixtureIds) store.get(id).shots = `shots-v2-${id}`;
    for (const id of plan.predictFixtureIds) store.get(id).prediction = `pred-v2-${id}`;
    for (const f of input.discovered) {
      if (plan.dirtyLeagueCodes.includes(f.league)) store.get(f.id).standings = 'stand-v2';
    }
  };
  const fullAlone = makeStore();
  applyFull(fullAlone);
  const incrThenFull = makeStore();
  const beforeIncr = new Map([...incrThenFull.entries()].map(([k, v]) => [k, JSON.stringify(v)]));
  applyIncremental(incrThenFull);
  // Unchanged fixtures: byte-identical after the incremental alone.
  for (const id of plan.unchangedFixtureIds) {
    assert.equal(JSON.stringify(incrThenFull.get(id)), beforeIncr.get(id), `unchanged fixture ${id} must be byte-identical after the incremental`);
  }
  // Changed fixtures moved; then a full pass converges exactly.
  applyFull(incrThenFull);
  assert.deepEqual(
    [...incrThenFull.entries()].sort((a, b) => a[0].localeCompare(b[0])),
    [...fullAlone.entries()].sort((a, b) => a[0].localeCompare(b[0])),
    'incremental-then-full must converge to exactly the stored data of full-alone'
  );
});

// ---------------------------------------------------------------------------
// Job-level tests: the incremental run reports itself as incremental,
// scopes every lane to the planned subsets, leaves unchanged fixtures
// untouched, and on failure queues the full pass without moving
// last-successful-sync.
// ---------------------------------------------------------------------------

function jobFixture(id: string, league: string, home: string, away: string, matchDate: string) {
  return {
    id,
    flashscoreId: id,
    homeTeam: home,
    awayTeam: away,
    matchDate,
    kickOffTime: '18:00',
    timestamp: Math.floor(Date.parse(`${matchDate}T18:00:00.000Z`) / 1000),
    league,
    leagueName: `${league} League`,
    leagueUrl: `/football/testland/${league}/`,
    stage: `${league} League`,
    status: 'SCHEDULED',
  };
}

function seedJobDb(db: any, planner: any) {
  // Baseline: a full sync 26h ago, so the next run is incremental
  // (not stale — the >7d trigger must NOT fire here).
  const now = Date.now();
  planner.recordSyncSuccess('full', now - 26 * HOUR_MS);
  const d2 = dateStr(2);
  const d3 = dateStr(3);
  const d4 = dateStr(4);
  const d5 = dateStr(5);
  const yday = dateStr(-1);
  // Stored (pre-sync) fixtures: e1 fresh odds + prediction (the
  // unchanged control), e2 no odds + prediction, e3 fresh odds and
  // NO prediction. n1/n2 exist only in the stubbed discovery feed.
  const e1 = jobFixture('u6j_e1', 'u6jalpha', 'U6J Alpha Home One', 'U6J Alpha Away One', d2);
  const e2 = jobFixture('u6j_e2', 'u6jalpha', 'U6J Alpha Home Two', 'U6J Alpha Away Two', d3);
  const e3 = jobFixture('u6j_e3', 'u6jbeta', 'U6J Beta Home', 'U6J Beta Away', d2);
  (e1 as any).prediction = { outcome: 'HOME', confidence: 0.6 };
  (e2 as any).prediction = { outcome: 'DRAW', confidence: 0.5 };
  // The finished match: it WAS an upcoming fixture (seeded as such),
  // then finished — the daily feed / reconciliation marks it FINISHED
  // in upcoming_fixtures, which is how the planner sees it as a
  // touched terminal row (and its teams as finished-team names).
  const fin = jobFixture('u6j_fin1', 'u6jbeta', 'U6J Beta Home', 'U6J Beta Away', yday);
  db.saveUpcomingFixturesSync([e1, e2, e3, fin]);
  db.updateUpcomingFixtureStatuses([{ id: 'u6j_fin1', status: 'FINISHED', score: { home: 2, away: 1 } }]);
  db.saveMatchOddsCache('u6j_e1', { provider: 'MELBET', homeOdds: 1.8, drawOdds: 3.6, awayOdds: 4.2 } as any);
  db.saveMatchOddsCache('u6j_e3', { provider: 'MELBET', homeOdds: 2.1, drawOdds: 3.4, awayOdds: 3.3 } as any);
  // The seeds above write updated_at = now, which is AFTER the
  // 26h-ago baseline — but a real previous sync wrote its fixtures
  // before the baseline was recorded at its completion. Backdate the
  // stored rows to 30h ago so the pre-sync snapshot does not see
  // them as "touched since baseline".
  const { sqliteClient } = loaded;
  sqliteClient.sqliteDb
    .prepare('UPDATE upcoming_fixtures SET updated_at = ? WHERE id IN (?, ?, ?)')
    .run(new Date(now - 30 * HOUR_MS).toISOString(), 'u6j_e1', 'u6j_e2', 'u6j_e3');
  // Standings: u6jalpha saved 2h ago, 20 teams, no finished match
  // since (clean); u6jbeta saved 3 days ago with a finished match
  // yesterday (dirty); u6jgamma never saved (dirty).
  db.upsertLeagueRegistryBatch([
    { leagueKey: 'u6jalpha', leagueCode: 'u6jalpha', leagueName: 'U6J Alpha League', country: 'Testland', flashscoreUrl: '/football/testland/u6jalpha/', source: 'U6_TEST' },
    { leagueKey: 'u6jbeta', leagueCode: 'u6jbeta', leagueName: 'U6J Beta League', country: 'Testland', flashscoreUrl: '/football/testland/u6jbeta/', source: 'U6_TEST' },
  ]);
  sqliteClient.sqliteDb
    .prepare("UPDATE league_registry SET last_standings_synced_at = ?, standings_teams_count = 20 WHERE league_code = ?")
    .run(new Date(now - 2 * HOUR_MS).toISOString(), 'u6jalpha');
  sqliteClient.sqliteDb
    .prepare("UPDATE league_registry SET last_standings_synced_at = ?, standings_teams_count = 20 WHERE league_code = ?")
    .run(new Date(now - 3 * DAY_MS).toISOString(), 'u6jbeta');
  // Yesterday's finished match in u6jbeta, played by e3's teams.
  db.insertHistoricalMatches([
    { id: 'u6j_fin1', div: 'u6jbeta', leagueName: 'U6J Beta League', season: '2025/2026', matchDate: yday, homeTeam: 'U6J Beta Home', awayTeam: 'U6J Beta Away', fthg: 2, ftag: 1, ftr: 'H' },
  ]);
  const n1 = jobFixture('u6j_n1', 'u6jgamma', 'U6J Gamma Home One', 'U6J Gamma Away One', d4);
  const n2 = jobFixture('u6j_n2', 'u6jgamma', 'U6J Gamma Home Two', 'U6J Gamma Away Two', d5);
  const discovered = [e1, e2, e3, n1, n2];
  return { now, discovered, e1 };
}

async function runStubbedIncrementalJob(opts: { failAtCountHistorical?: boolean } = {}) {
  const { db, planner } = await loadApp();
  const sqliteClient: any = (await import('../core/sqliteClient.js')) as any;
  sqliteClient.enableSqliteManually();
  const svcMod: any = await import('./syncJobService.js');
  const fsMod: any = await import('./flashscoreScraperService.js');
  const melbetMod: any = await import('./melbetOddsService.js');
  const gateMod: any = await import('../core/scrapingGate.js');
  const serverEngineMod: any = await import('../core/serverEngine.js');
  const predictionsDbMod: any = await import('../core/predictionsDb.js');
  const leaguePerfMod: any = await import('../core/leaguePerformanceDb.js');
  const fixturesWorkerMod: any = await import('./fixturesWorkerService.js');
  const hydrationMod: any = await import('./hydrationWorkerService.js');
  gateMod.enableScrapingManually();

  const svc = svcMod.syncJobService;
  const fsService = fsMod.flashscoreScraperService;
  const melbetService = melbetMod.melbetOddsService;
  const ServerEngine = serverEngineMod.ServerEngine;
  const predictionsDb = predictionsDbMod.predictionsDb;

  const { now, discovered, e1 } = seedJobDb(db, planner);
  const e1Before = sqliteClient.sqliteDb
    .prepare('SELECT prediction_json, market_odds_json, measurements_json, h2h_matches_json FROM upcoming_fixtures WHERE id = ?')
    .get('u6j_e1');

  // Capture what each lane is actually asked to do.
  const seen: any = {
    harvestFixtureIds: null as string[] | null,
    oddsFixtureIds: null as string[] | null,
    h2hFixtureIds: null as string[] | null,
    shotsFixtureIds: null as string[] | null,
    standingsCodes: null as string[] | null,
    predictFixtureIds: null as string[] | null,
    backfillCalls: 0,
    histDataOpts: null as any,
  };
  const orig: any = {
    scrapeUpcoming: melbetService.scrapeUpcomingFixtures,
    syncUpcoming: fsService.syncUpcomingFlashscoreMatches,
    syncHist: fsService.syncHistoricalData,
    backfill: fsService.syncHistoricalArchivesForUpcomingLeagues,
    standings: fsService.syncAllCatalogStandings,
    prefetchH2H: fsService.prefetchH2HForUpcomingFixtures,
    shots: fsService.enrichHistoricalShotStatsForUpcomingTeams,
    live: fsService.getLiveScores,
    prefetchOdds: melbetService.prefetchOddsForUpcomingFixtures,
    harvest: melbetService.harvestVzipOddsForFixtures,
    ensureVol: ServerEngine.ensureVolatilitiesAndRulesFresh,
    ensureCal: ServerEngine.ensureCalibrationProfileFreshAsync,
    recalc: ServerEngine.recalculateUpcomingFromDbInChunks,
    reconcile: predictionsDb.reconcileStaleMatches,
    rankings: leaguePerfMod.leaguePerformanceDb.recomputeAndPersistRankings,
    ensureIndex: fixturesWorkerMod.fixturesWorkerService.ensureIndexReady,
    featured: fixturesWorkerMod.fixturesWorkerService.getFeaturedHighConfidenceTips,
    enqueueHyd: hydrationMod.hydrationWorkerService.enqueueMissingDataForUpcoming,
    startHyd: hydrationMod.hydrationWorkerService.start,
    countHistPred: predictionsDb.countHistoricalPredictions,
  };
  melbetService.scrapeUpcomingFixtures = async () => [];
  fsService.syncUpcomingFlashscoreMatches = async () => ({ count: discovered.length, fixtures: discovered });
  fsService.syncHistoricalData = async (_d: any, _c: any, o: any) => {
    seen.histDataOpts = o;
    return { success: true, matchesCount: 1, message: 'stubbed', archiveLeaguesCrawled: 0, archiveMatchesFound: 0, archiveMarkerSkipped: 0 };
  };
  fsService.syncHistoricalArchivesForUpcomingLeagues = async () => {
    seen.backfillCalls++;
    return { leaguesAttempted: 0, matchesInserted: 0, markerSkipped: 0 };
  };
  fsService.syncAllCatalogStandings = async (_cb: any, o: any) => {
    seen.standingsCodes = o?.onlyLeagueCodes ? [...o.onlyLeagueCodes].sort() : null;
    const n = seen.standingsCodes?.length || 0;
    return { totalAttempted: n, savedCount: n, skippedFresh: 0, aborted: false, circuitBroken: false };
  };
  fsService.prefetchH2HForUpcomingFixtures = async (fixtures: any[]) => {
    seen.h2hFixtureIds = fixtures.map((f: any) => f.id).sort();
    return fixtures.length;
  };
  fsService.enrichHistoricalShotStatsForUpcomingTeams = async (fixtures: any[]) => {
    seen.shotsFixtureIds = fixtures.map((f: any) => f.id).sort();
    return 0;
  };
  fsService.getLiveScores = async () => [];
  melbetService.prefetchOddsForUpcomingFixtures = async (fixtures: any[]) => {
    seen.oddsFixtureIds = fixtures.map((f: any) => f.id).sort();
    return 0;
  };
  melbetService.harvestVzipOddsForFixtures = async (fixtures: any[]) => {
    seen.harvestFixtureIds = fixtures.map((f: any) => f.id).sort();
    return { champsFetched: 0, champsFailed: 0, champsTruncated: 0, fixturesMatched: 0, fixturesMissed: fixtures.length, requests: 0 };
  };
  ServerEngine.ensureVolatilitiesAndRulesFresh = () => ({ allMatches: [], volatilityRecords: [], leagueRules: [] });
  ServerEngine.ensureCalibrationProfileFreshAsync = async () => null;
  ServerEngine.recalculateUpcomingFromDbInChunks = async (fixtures: any[]) => {
    seen.predictFixtureIds = fixtures.map((f: any) => f.id).sort();
    return { predictedCount: fixtures.length, skippedCount: 0, melbetOddsCount: 0, highData90Count: 0, simplexNormalizedCount: 0, staleKeptCount: 0, thinDataPredictedCount: 0, skipReasons: { missingMetadata: 0, errors: 0, matchingMissCohort: 0, matchingMissNameVariant: 0 }, timing: { engineCpuMs: 10, h2hWaitMs: 0, fixtures: fixtures.length } };
  };
  predictionsDb.reconcileStaleMatches = async () => {};
  leaguePerfMod.leaguePerformanceDb.recomputeAndPersistRankings = () => {};
  fixturesWorkerMod.fixturesWorkerService.ensureIndexReady = async () => {};
  fixturesWorkerMod.fixturesWorkerService.getFeaturedHighConfidenceTips = async () => [];
  hydrationMod.hydrationWorkerService.enqueueMissingDataForUpcoming = () => {};
  hydrationMod.hydrationWorkerService.start = () => {};
  if (opts.failAtCountHistorical) {
    predictionsDb.countHistoricalPredictions = () => {
      throw new Error('U6_TEST injected failure at countHistoricalPredictions');
    };
  }

  const stateBefore = planner.getIncrementalSyncState();
  const job = svc.startIncrementalJob();
  const jobId = job.id;
  const deadline = Date.now() + 60_000;
  let final: any = null;
  while (Date.now() < deadline) {
    const cur = svc.getJob(jobId);
    if (cur && cur.status !== 'RUNNING' && cur.status !== 'PENDING') {
      final = cur;
      break;
    }
    await delay(100);
  }
  // P3: a completed sync chains a PREDICTIONS job (10 ms delayed
  // start). Wait for it to finish BEFORE restoring the stubs and
  // reading e1After — otherwise the chained run would execute with
  // the real engine (network H2H) and e1After would only cover the
  // sync, not the chained run. A failed sync chains nothing.
  let chained: any = null;
  if (final && final.status === 'COMPLETED') {
    const chainDeadline = Date.now() + 60_000;
    while (Date.now() < chainDeadline) {
      chained = null;
      for (const j of (svc as any).jobs.values()) {
        if (j.jobType === 'PREDICTIONS') chained = j;
      }
      if (chained && chained.status !== 'RUNNING' && chained.status !== 'PENDING') break;
      await delay(50);
    }
    // If the chained job is still running at the deadline, cancel it
    // so it cannot leak into the next test with restored (real) stubs.
    if (chained && (chained.status === 'RUNNING' || chained.status === 'PENDING')) {
      try { svc.cancelJob(chained.id); } catch {}
    }
  }
  const e1After = sqliteClient.sqliteDb
    .prepare('SELECT prediction_json, market_odds_json, measurements_json, h2h_matches_json FROM upcoming_fixtures WHERE id = ?')
    .get('u6j_e1');
  const stateAfter = planner.getIncrementalSyncState();

  // Restore everything.
  melbetService.scrapeUpcomingFixtures = orig.scrapeUpcoming;
  fsService.syncUpcomingFlashscoreMatches = orig.syncUpcoming;
  fsService.syncHistoricalData = orig.syncHist;
  fsService.syncHistoricalArchivesForUpcomingLeagues = orig.backfill;
  fsService.syncAllCatalogStandings = orig.standings;
  fsService.prefetchH2HForUpcomingFixtures = orig.prefetchH2H;
  fsService.enrichHistoricalShotStatsForUpcomingTeams = orig.shots;
  fsService.getLiveScores = orig.live;
  melbetService.prefetchOddsForUpcomingFixtures = orig.prefetchOdds;
  melbetService.harvestVzipOddsForFixtures = orig.harvest;
  ServerEngine.ensureVolatilitiesAndRulesFresh = orig.ensureVol;
  ServerEngine.ensureCalibrationProfileFreshAsync = orig.ensureCal;
  ServerEngine.recalculateUpcomingFromDbInChunks = orig.recalc;
  predictionsDb.reconcileStaleMatches = orig.reconcile;
  leaguePerfMod.leaguePerformanceDb.recomputeAndPersistRankings = orig.rankings;
  fixturesWorkerMod.fixturesWorkerService.ensureIndexReady = orig.ensureIndex;
  fixturesWorkerMod.fixturesWorkerService.getFeaturedHighConfidenceTips = orig.featured;
  hydrationMod.hydrationWorkerService.enqueueMissingDataForUpcoming = orig.enqueueHyd;
  hydrationMod.hydrationWorkerService.start = orig.startHyd;
  predictionsDb.countHistoricalPredictions = orig.countHistPred;

  return { job, final, chained, seen, e1Before, e1After, stateBefore, stateAfter, svcMod };
}

test('U6 job: an incremental run reports itself as incremental and scopes every lane to the planned subsets', async () => {
  const { job, final, chained, seen, e1Before, e1After, stateBefore, stateAfter, svcMod } = await runStubbedIncrementalJob();
  assert.ok(final, 'the stubbed incremental job should finish within 60s');
  // OLD code: no startIncrementalJob / syncMode — this fails there.
  assert.equal(job.syncMode, 'incremental', 'the job record must say incremental, not full');
  assert.deepEqual(
    (job.steps || []).map((s: any) => s.title),
    svcMod.INCREMENTAL_SYNC_STEP_TITLES,
    'the overlay step titles must be the incremental ones, not the full-job ones'
  );
  assert.equal(final.status, 'COMPLETED', `the incremental job should complete (got ${final.status}: ${final.error || ''})`);
  assert.equal(final.syncMode, 'incremental');
  assert.match(final.message || '', /Incremental/, 'the completion summary must say incremental');
  assert.equal(final.stats?.syncMode, 'incremental', 'the persisted stats must record the mode for per-lane counter comparison');
  assert.ok(final.stats?.incrementalPlan, 'the persisted stats must carry the plan summary');
  assert.deepEqual([...(final.stats.incrementalPlan.unchangedFixtureIds || [])].sort(), ['u6j_e1']);
  // Lane scoping — the whole point of the incremental:
  assert.deepEqual(seen.harvestFixtureIds, ['u6j_e2', 'u6j_n1', 'u6j_n2'], 'the VZip harvest covers only the changed/new fixtures’ champs');
  assert.deepEqual(seen.oddsFixtureIds, ['u6j_e2', 'u6j_n1', 'u6j_n2'], 'the per-fixture odds lane sees only new + stale/missing-odds fixtures');
  assert.deepEqual(seen.h2hFixtureIds, ['u6j_n1', 'u6j_n2'], 'H2H prefetch sees only new pairs');
  assert.deepEqual(seen.shotsFixtureIds, ['u6j_e3'], 'shots sees only the fixture whose teams finished yesterday');
  assert.deepEqual(seen.standingsCodes, ['u6jbeta', 'u6jgamma'], 'standings sees only dirty leagues (u6jalpha is clean and must be skipped)');
  // P3: the data sync itself never calls the engine (Stage 4 is
  // finalize-only); the planned set is predicted by the chained
  // PREDICTIONS job, with exactly the plan's ids — the unchanged
  // fixture is never re-predicted. (seen.predictFixtureIds is
  // overwritten per engine call; the chained run makes exactly one
  // call for its 4-fixture lane chunk.)
  assert.ok(chained, 'a completed incremental sync must chain a PREDICTIONS job');
  assert.equal(chained.status, 'COMPLETED', `chained prediction job should COMPLETE, got ${chained.status}: ${chained.error || ''}`);
  assert.deepEqual(
    [...(seen.predictFixtureIds || [])].sort(),
    ['u6j_e2', 'u6j_e3', 'u6j_n1', 'u6j_n2'],
    'the chained prediction job must predict exactly the incremental plan ids'
  );
  assert.equal(seen.backfillCalls, 0, 'the archive backfill crawl is weekly-only — it must NOT run in the daily incremental');
  assert.equal(seen.histDataOpts?.skipArchive, true, 'the Stage 2 history call still skips the archive crawl');
  // The unchanged fixture's stored data is byte-identical — e1After
  // is read after the chained job finishes, so this covers the
  // chained run too (it must not touch the unchanged fixture).
  assert.deepEqual(e1After, e1Before, 'the unchanged fixture e1 must be byte-identical after the incremental run');
  // Success bookkeeping: last-successful moves, last-full does not.
  assert.ok(stateAfter.lastSuccessfulSyncAtMs && stateAfter.lastSuccessfulSyncAtMs > (stateBefore.lastSuccessfulSyncAtMs || 0), 'a successful incremental must update last-successful-sync');
  assert.equal(stateAfter.lastFullSyncAtMs, stateBefore.lastFullSyncAtMs, 'a successful incremental must NOT claim to be a full sync');
  // Per-lane counters are emitted in the same shape as a full run, so
  // the first incremental can be compared against the U6 model table.
  assert.ok(final.stats?.syncCounters, 'the job stats must carry the Phase 1 per-lane counters');
  assert.ok(Array.isArray(final.stats.syncCounters.vzip?.champs), 'the VZip counter shape must be present');
});

test('U6 job: a failed incremental queues the full pass and does NOT update last-successful-sync', async () => {
  const { final, stateBefore, stateAfter } = await runStubbedIncrementalJob({ failAtCountHistorical: true });
  assert.ok(final, 'the stubbed incremental job should finish within 60s');
  assert.equal(final.status, 'FAILED', `the injected failure must fail the job (got ${final.status})`);
  assert.equal(final.syncMode, 'incremental', 'even a failed job must report itself as incremental');
  assert.equal(
    stateAfter.lastSuccessfulSyncAtMs,
    stateBefore.lastSuccessfulSyncAtMs,
    'a failed incremental must NEVER update last-successful-sync'
  );
  assert.equal(stateAfter.lastFullSyncAtMs, stateBefore.lastFullSyncAtMs);
  assert.ok(stateAfter.fullPassDueReason, 'a failed incremental must queue the full pass');
  // The next incremental attempt must therefore run a full pass instead.
  const { planner } = await loadApp();
  assert.equal(planner.decideSyncMode(stateAfter, Date.now()).mode, 'full');
});

test('U6 job: startIncrementalJob runs a full pass instead when the last full sync is >7 days old', async () => {
  const { planner } = await loadApp();
  const svcMod: any = await import('./syncJobService.js');
  const svc = svcMod.syncJobService;
  // Seed: last full sync 8 days ago, incremental yesterday.
  planner.recordSyncSuccess('full', Date.now() - 8 * DAY_MS);
  planner.recordSyncSuccess('incremental', Date.now() - DAY_MS);
  // OLD code: no startIncrementalJob at all — this fails there.
  const job = svc.startIncrementalJob();
  try {
    assert.equal(job.syncMode, 'full', 'a >7-day-old full sync must make the next run a full pass, not an incremental');
    assert.deepEqual(
      (job.steps || []).map((s: any) => s.title),
      svcMod.FULL_SYNC_STEP_TITLES,
      'the full pass keeps the full step titles'
    );
  } finally {
    // The stubbed full job would run the real lanes — cancel it so it
    // cannot do live network work in the test run.
    try { svc.cancelJob(job.id); } catch {}
  }
});
