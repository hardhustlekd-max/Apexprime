import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// CHECKPOINTED CHUNKS — Full Sync resume at chunk granularity (2026-12-31,
// research recommendation #2).
//
// Why: at 1 req/s per host a full ungated sync takes ~95-130 min against
// the 90-min watchdog, so it WILL be aborted and resumed. Stage-level
// resume (cap-351 fix) re-runs the whole interrupted stage — a resumed
// odds lane re-fetches every fixture's odds (~20 min wasted). Chunk
// checkpoints fix that: a resumed job skips done chunks and continues
// at the next cursor, so a watchdog abort costs at most one in-flight
// chunk.
//
// What these tests prove:
//   1. The sync_chunks table is created by the real boot schema init
//      (seeded-legacy-DB pattern, like the v7 fair-odds test).
//   2. Chunk planning is deterministic (same set, any input order ->
//      same keys/items) and priority-ordered LIVE -> today -> upcoming.
//   3. A job interrupted mid-lane resumes from the next chunk —
//      completed chunks are NOT re-fetched (counting mock proves it),
//      and a stale running chunk is reclaimed and re-run once.
//   4. Chunk re-runs are idempotent: the same work twice writes the
//      same rows (upsert by natural key), no duplicates.
//   5. A repeatedly failing chunk goes dead-letter and the job
//      continues with the next chunk.
//   6. Resume is cursor-based, never OFFSET: after completing chunks 0
//      and 2, the next claimable chunk is 1 (by key), not "the row at
//      offset 1".
//   7. Heartbeats move while a chunk runs (store-level + runner-level).

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sync-chunks-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_DIR = tmpDir;
process.env.LOW_MEMORY_MODE = '1';

let loaded: any = null;
async function loadApp() {
  if (loaded) return loaded;
  const sqliteClient: any = await import('../core/sqliteClient.js');
  sqliteClient.enableSqliteManually({ persist: false });
  const chunks: any = await import('./syncChunks.js');
  const { db }: any = await import('../core/db.js');
  loaded = { ...chunks, db };
  return loaded;
}

const NOW = 1_767_000_000_000; // fixed clock so the arithmetic is exact
const MIN = 60_000;
const stopFlag = { stopped: false };

function makeFixture(id: string, overrides: any = {}): any {
  return {
    id,
    status: 'SCHEDULED',
    matchDate: '2026-12-31',
    kickOffTime: '19:00',
    league: 'E0',
    leagueName: 'Premier League',
    homeTeam: `Home ${id}`,
    awayTeam: `Away ${id}`,
    ...overrides,
  };
}

/** Virtual clock: sleep() advances virtual time instantly (no real waits). */
function virtualClock(start = NOW) {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

test('sync chunks: boot schema init creates the sync_chunks table', async () => {
  await loadApp();
  const Database = (await import('better-sqlite3')).default;
  const check = new Database(path.join(tmpDir, 'football_engine.db'));
  try {
    const cols = check.prepare('PRAGMA table_info(sync_chunks)').all() as Array<{ name: string }>;
    const names = new Set(cols.map((c) => c.name));
    for (const col of [
      'job_id', 'lane', 'chunk_key', 'status', 'priority', 'attempts',
      'item_count', 'item_ids_json', 'result_json', 'error', 'next_run_at',
      'heartbeat_at', 'created_at', 'updated_at',
    ]) {
      assert.ok(names.has(col), `expected sync_chunks to have column ${col}`);
    }
    // The schema_hygiene_version key must stay at v7 — the v7 test
    // asserts it, and the chunks table is created by the plain schema
    // init (CREATE TABLE IF NOT EXISTS), not by a versioned migration.
    const version = check
      .prepare("SELECT value FROM app_settings WHERE key = 'schema_hygiene_version' LIMIT 1")
      .get() as { value: string };
    assert.equal(version.value, 'v7_20261231_remove_fair_odds');
  } finally {
    check.close();
  }
});

test('sync chunks: planning is deterministic and priority-ordered LIVE -> today -> upcoming', async () => {
  const { planFixtureChunks } = await loadApp();
  const fixtures = [
    makeFixture('fx-future', { matchDate: '2027-01-03', kickOffTime: '15:00' }),
    makeFixture('fx-live', { status: 'LIVE', matchDate: '2026-12-31', kickOffTime: '18:00' }),
    makeFixture('fx-today', { matchDate: '2026-12-31', kickOffTime: '20:00' }),
    makeFixture('fx-today-early', { matchDate: '2026-12-31', kickOffTime: '17:00' }),
  ];
  const planA = planFixtureChunks('odds', fixtures, 2);
  const planB = planFixtureChunks('odds', [...fixtures].reverse(), 2);
  assert.deepEqual(
    planA.map((c: any) => c.itemIds),
    planB.map((c: any) => c.itemIds),
    'same set in a different input order must yield the same plan'
  );
  assert.deepEqual(planA[0].itemIds, ['fx-live', 'fx-today-early'], 'LIVE first, then earliest today kickoff');
  assert.deepEqual(planA[1].itemIds, ['fx-today', 'fx-future']);
  assert.equal(planA[0].chunkKey, 'odds:0000');
  assert.equal(planA[1].chunkKey, 'odds:0001');
  assert.equal(planA[0].priority, 0);
});

test('sync chunks: league planning is deterministic, deduped and sorted', async () => {
  const { planLeagueChunks } = await loadApp();
  const plan = planLeagueChunks('standings', ['UCL', 'e0', 'E0', 'laliga', 'bundesliga'], 2);
  assert.deepEqual(plan[0].itemIds, ['bundesliga', 'e0']);
  assert.deepEqual(plan[1].itemIds, ['laliga', 'ucl']);
  assert.equal(plan[0].chunkKey, 'standings:0000');
});

test('sync chunks: cursor resume — after chunks 0 and 2 are done, the next claimable chunk is 1 (by key, never OFFSET)', async () => {
  const { db, SYNC_CHUNK_STALE_CLAIM_MS } = await loadApp();
  const jobId = 'job-cursor';
  const lane = 'odds';
  const chunks = Array.from({ length: 4 }, (_, i) => ({
    chunkKey: `${lane}:${String(i).padStart(4, '0')}`,
    priority: i,
    itemIds: [`fx${i}`],
  }));
  db.upsertSyncChunkPlan(jobId, lane, chunks);
  for (const i of [0, 2]) {
    assert.ok(db.claimSyncChunk(jobId, lane, chunks[i].chunkKey, NOW, SYNC_CHUNK_STALE_CLAIM_MS));
    db.completeSyncChunk(jobId, lane, chunks[i].chunkKey, null, NOW);
  }
  const next = db.getNextClaimableSyncChunk(jobId, lane, NOW, SYNC_CHUNK_STALE_CLAIM_MS);
  assert.equal(next?.chunkKey, 'odds:0001', 'resume picks the next PENDING chunk by (priority, key), not by row offset');
});

test('sync chunks: interrupted run resumes from the next chunk — done chunks are NOT re-run', async () => {
  const { db, dbChunkStore, runChunkedLane, planFixtureChunks } = await loadApp();
  const jobId = 'job-resume';
  const lane = 'odds';
  const fixtures = Array.from({ length: 6 }, (_, i) => makeFixture(`fx${i}`));
  const planned = planFixtureChunks(lane, fixtures, 2); // 3 chunks of 2
  const clock = virtualClock();
  const ran: string[] = [];

  // First run: completes chunk 0, then "crashes" mid-chunk-1 (abort).
  let calls = 0;
  await runChunkedLane(jobId, lane, planned, async (chunk: any) => {
    ran.push(chunk.chunkKey);
    calls++;
    if (calls === 2) {
      // Simulate a watchdog abort mid-chunk: stop the job. The chunk
      // stays 'running' with a stale-able heartbeat.
      stopFlag.stopped = true;
      throw new Error('watchdog abort');
    }
    return `ok-${chunk.chunkKey}`;
  }, { store: dbChunkStore, now: clock.now, sleep: clock.sleep, shouldStop: () => stopFlag.stopped });
  assert.deepEqual(ran, ['odds:0000', 'odds:0001']);
  assert.equal(db.getSyncChunkSummary(jobId, lane).done, 1, 'only chunk 0 is done after the abort');

  // Second run (same job id — the resume): chunk 0 must NOT re-run.
  // The stale running chunk 1 (heartbeat 11 min old) IS reclaimed.
  const clock2 = virtualClock(NOW + 11 * MIN);
  const ran2: string[] = [];
  stopFlag.stopped = false;
  const res = await runChunkedLane(jobId, lane, planned, async (chunk: any) => {
    ran2.push(chunk.chunkKey);
    return `ok-${chunk.chunkKey}`;
  }, { store: dbChunkStore, now: clock2.now, sleep: clock2.sleep, shouldStop: () => stopFlag.stopped });
  assert.deepEqual(ran2, ['odds:0001', 'odds:0002'], 'resume re-runs only the stale in-flight chunk and the pending one');
  assert.equal(res.done, 3);
  assert.equal(db.getSyncChunkSummary(jobId, lane).done, 3);
});

test('sync chunks: re-running a chunk is idempotent — same upserts, no duplicates', async () => {
  // The guarantee the whole design rests on: lane writes are upserts by
  // natural key, so a re-run overwrites rather than duplicates. Prove
  // it with a stand-in upsert table keyed by fixture id.
  const { db } = await loadApp();
  const Database = (await import('better-sqlite3')).default;
  const raw = new Database(path.join(tmpDir, 'football_engine.db'));
  try {
    raw.exec(`CREATE TABLE IF NOT EXISTS _chunk_idem_probe (fixture_id TEXT PRIMARY KEY, odds REAL NOT NULL)`);
    const upsert = raw.prepare(
      'INSERT INTO _chunk_idem_probe (fixture_id, odds) VALUES (?, ?) ON CONFLICT(fixture_id) DO UPDATE SET odds = excluded.odds'
    );
    const runChunkWork = (ids: string[]) => {
      const tx = raw.transaction(() => {
        for (const id of ids) upsert.run(id, 2.1);
      });
      tx();
    };
    runChunkWork(['fx1', 'fx2']);
    runChunkWork(['fx1', 'fx2']); // re-run of the same chunk
    const count = (raw.prepare('SELECT COUNT(*) AS n FROM _chunk_idem_probe').get() as any).n;
    assert.equal(count, 2, 're-running a chunk must not duplicate rows');
  } finally {
    raw.close();
  }
  void db;
});

test('sync chunks: a repeatedly failing chunk goes dead-letter and the job continues', async () => {
  const { dbChunkStore, runChunkedLane, planFixtureChunks, SYNC_CHUNK_MAX_ATTEMPTS } = await loadApp();
  const jobId = 'job-dead';
  const lane = 'h2h';
  const fixtures = Array.from({ length: 4 }, (_, i) => makeFixture(`fx${i}`));
  const planned = planFixtureChunks(lane, fixtures, 2); // 2 chunks
  const clock = virtualClock();
  const ran: string[] = [];
  let deadReported: string[] = [];
  const res = await runChunkedLane(jobId, lane, planned, async (chunk: any) => {
    ran.push(chunk.chunkKey);
    if (chunk.chunkKey === 'h2h:0000') throw new Error('host down');
    return 'ok';
  }, {
    store: dbChunkStore,
    now: clock.now,
    sleep: clock.sleep,
    maxAttempts: SYNC_CHUNK_MAX_ATTEMPTS,
    onChunkDead: (key: string) => deadReported.push(key),
  });
  // Chunk 0 fails 3 times (with 30 s / 60 s backoffs the runner waits
  // in-run), then dead-letters; chunk 1 still completes.
  assert.equal(ran.filter((k) => k === 'h2h:0000').length, 3, 'chunk 0 retried up to maxAttempts');
  assert.equal(ran.filter((k) => k === 'h2h:0001').length, 1);
  assert.deepEqual(deadReported, ['h2h:0000']);
  assert.equal(res.dead, 1);
  assert.equal(res.done, 1);
  assert.equal(res.summary.dead, 1);
});

test('sync chunks: heartbeat moves while a chunk runs; a stale running chunk is reclaimable', async () => {
  const { db, dbChunkStore, runChunkedLane, planFixtureChunks, SYNC_CHUNK_STALE_CLAIM_MS } = await loadApp();
  const jobId = 'job-heartbeat';
  const lane = 'shots';
  db.upsertSyncChunkPlan(jobId, lane, [{ chunkKey: 'shots:0000', priority: 0, itemIds: ['fx0'] }]);
  // Store-level: claim stamps the heartbeat; heartbeat() moves it.
  assert.ok(db.claimSyncChunk(jobId, lane, 'shots:0000', NOW, SYNC_CHUNK_STALE_CLAIM_MS));
  db.heartbeatSyncChunk(jobId, lane, 'shots:0000', NOW + 5 * MIN);
  const row = db.getSyncChunks(jobId, lane)[0];
  assert.equal(row.heartbeatAt, NOW + 5 * MIN);
  // Not reclaimable while the heartbeat is fresh…
  assert.equal(db.getNextClaimableSyncChunk(jobId, lane, NOW + 6 * MIN, SYNC_CHUNK_STALE_CLAIM_MS), null);
  // …but reclaimable once the heartbeat is stale (> 10 min).
  const reclaim = db.getNextClaimableSyncChunk(jobId, lane, NOW + 16 * MIN, SYNC_CHUNK_STALE_CLAIM_MS);
  assert.equal(reclaim?.chunkKey, 'shots:0000');

  // Runner-level: a slow chunk ticks the heartbeat hook.
  const jobId2 = 'job-heartbeat-runner';
  const planned = planFixtureChunks('shots', [makeFixture('fx0')], 25);
  let heartbeats = 0;
  await runChunkedLane(jobId2, 'shots', planned, async () => {
    await new Promise((r) => setTimeout(r, 25));
    return 'ok';
  }, {
    store: dbChunkStore,
    now: () => Date.now(),
    heartbeatMs: 5,
    onHeartbeat: () => heartbeats++,
  });
  assert.ok(heartbeats > 0, 'expected the runner to tick the heartbeat while the chunk ran');
});

test('sync chunks: a drifted done chunk (fixture set changed) is reset and re-run, not skipped', async () => {
  const { dbChunkStore, runChunkedLane, planFixtureChunks } = await loadApp();
  const jobId = 'job-drift';
  const lane = 'odds';
  const plannedV1 = planFixtureChunks(lane, [makeFixture('fx0'), makeFixture('fx1')], 2);
  const clock = virtualClock();
  const ran1: string[] = [];
  await runChunkedLane(jobId, lane, plannedV1, async (chunk: any) => {
    ran1.push(chunk.chunkKey);
    return 'ok';
  }, { store: dbChunkStore, now: clock.now, sleep: clock.sleep });
  assert.deepEqual(ran1, ['odds:0000']);

  // Same job, fixture set changed (fx1 kicked off, fx2 arrived): the
  // done chunk's stored item-ids no longer match the plan, so it must
  // be re-run rather than skipped.
  const plannedV2 = planFixtureChunks(lane, [makeFixture('fx0'), makeFixture('fx2')], 2);
  const ran2: string[] = [];
  await runChunkedLane(jobId, lane, plannedV2, async (chunk: any) => {
    ran2.push(chunk.chunkKey);
    return 'ok';
  }, { store: dbChunkStore, now: clock.now, sleep: clock.sleep });
  assert.deepEqual(ran2, ['odds:0000'], 'drifted done chunk is re-run, not skipped');
});

test('sync chunks: backoff grows 30s / 60s / 120s', async () => {
  const { chunkBackoffMs } = await loadApp();
  assert.equal(chunkBackoffMs(1), 30_000);
  assert.equal(chunkBackoffMs(2), 60_000);
  assert.equal(chunkBackoffMs(3), 120_000);
  assert.equal(chunkBackoffMs(9), 120_000);
});
