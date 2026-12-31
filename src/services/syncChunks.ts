import { db } from '../core/db.js';
import type { Fixture } from '../core/types.js';

// Checkpointed, idempotent chunks for the Full Sync (2026-12-31,
// research recommendation #2 — "Split Full Sync into checkpointed,
// idempotent, prioritised chunks persisted in SQLite").
//
// WHY: at 1 req/s per host (per-host pacing, PER_HOST_PACING.md) a full
// ungated sync takes ~95-130 min against the 90-min watchdog, so it WILL
// be aborted and resumed. Stage-level resume (cap-351 fix: resume at the
// interrupted stage with a fresh clock) re-runs the whole interrupted
// stage from its start — a resumed odds lane re-fetches every fixture's
// odds (~20 min wasted). Chunk checkpoints fix that: a resumed job skips
// done chunks and continues at the next cursor, so a watchdog abort
// costs at most one in-flight chunk.
//
// DESIGN (research §2.1-2.3, adapted to this codebase):
// - Chunk = 20-50 fixtures, or a group of leagues where the lane is
//   naturally league-based (standings / backfill / ESPN). The chunk's
//   identity is its index in the lane's DETERMINISTICALLY sorted plan
//   plus the exact item-id list stored at plan time — a cursor, not
//   OFFSET: resume selects the next chunk by (priority, chunk_key),
//   never by row offset.
// - Chunk data + checkpoint are not literally one transaction (lane
//   functions write through their own upserts), so the guarantee rests
//   on IDEMPOTENT writes: every lane write is an upsert by natural key
//   (fixture id / (fixture, bookmaker, market) / league code). A crash
//   between the lane write and the checkpoint only means the in-flight
//   chunk is re-run, and re-running it is a no-op when nothing changed.
// - Priority: LIVE fixtures first, then today, then upcoming by kickoff
//   (live -> today -> upcoming -> standings -> H2H is the lane order;
//   inside a lane, chunks run in that same value order).
// - Dead-letter: a chunk that fails MAX_ATTEMPTS times goes dead and
//   the job continues with the next chunk. Dead is a retry-later state,
//   NOT a skip: the next job plans fresh chunks for the same items.
//   Nothing here is a gate — no chunk is ever skipped permanently, no
//   lane is truncated, no fixture is dropped because of chunking.
// - Heartbeat: while a chunk runs, its heartbeat (and the job's
//   lastUpdatedAt, via the onHeartbeat hook) is touched every 10 s, so
//   the 120 s inactivity timeout cannot fire on a long paced chunk.

export const SYNC_CHUNK_FIXTURE_SIZE = 25;
export const SYNC_CHUNK_LEAGUE_SIZE = 15;
export const SYNC_CHUNK_PREDICTION_SIZE = 50;
export const SYNC_CHUNK_MAX_ATTEMPTS = 3;
export const SYNC_CHUNK_STALE_CLAIM_MS = 10 * 60 * 1000; // a running chunk with no heartbeat for 10 min is reclaimable
export const SYNC_CHUNK_HEARTBEAT_MS = 10_000;
export const SYNC_CHUNK_RETRY_WAIT_CAP_MS = 120_000; // longest the runner waits for a failed chunk's backoff inside one run

export interface PlannedChunk<T = string> {
  chunkKey: string;
  priority: number;
  itemIds: string[];
  items: T[];
}

export type SyncChunkStatus = 'pending' | 'running' | 'done' | 'failed' | 'dead';

/** Backoff before a failed chunk may be claimed again: 30 s, 60 s, 120 s. */
export function chunkBackoffMs(attempts: number): number {
  const a = Math.max(1, Math.min(3, Math.floor(attempts) || 1));
  return 30_000 * 2 ** (a - 1);
}

function fixturePriorityKey(f: Fixture): string {
  // LIVE first (status), then earliest kickoff first (date + time), then id.
  // Dates are ISO yyyy-mm-dd so plain string order is chronological.
  const live = f.status === 'LIVE' ? '0' : '1';
  const date = String(f.matchDate || '9999-99-99').slice(0, 10);
  const time = String(f.kickOffTime || '99:99').slice(0, 5);
  return `${live}|${date}|${time}|${String(f.id || '')}`;
}

/** Deterministic value order for a lane's fixtures: live, then today, then upcoming by kickoff. */
export function sortFixturesBySyncPriority(fixtures: Fixture[]): Fixture[] {
  return [...fixtures].sort((a, b) => {
    const ka = fixturePriorityKey(a);
    const kb = fixturePriorityKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

function chunkKeyOf(lane: string, index: number): string {
  return `${lane}:${String(index).padStart(4, '0')}`;
}

function sliceIntoChunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Plan fixture chunks for a lane. Deterministic: the same fixture SET
 * (in any input order) yields the same chunk keys and item ids, so a
 * resumed job re-derives the same plan. If the set changed between runs
 * (a fixture kicked off, a new one arrived), a chunk whose stored
 * item-ids no longer match the plan is reset to pending and re-run —
 * safe, because lane writes are idempotent.
 */
export function planFixtureChunks(
  lane: string,
  fixtures: Fixture[],
  size: number = SYNC_CHUNK_FIXTURE_SIZE
): Array<PlannedChunk<Fixture>> {
  const sorted = sortFixturesBySyncPriority(fixtures.filter((f) => f?.id));
  return sliceIntoChunks(sorted, Math.max(1, size)).map((items, index) => ({
    chunkKey: chunkKeyOf(lane, index),
    priority: index,
    itemIds: items.map((f) => String(f.id)),
    items,
  }));
}

/** Plan league chunks for a lane (standings / backfill / ESPN). Codes are sorted so the plan is deterministic. */
export function planLeagueChunks(
  lane: string,
  leagueCodes: string[],
  size: number = SYNC_CHUNK_LEAGUE_SIZE
): Array<PlannedChunk<string>> {
  const codes = [...new Set(leagueCodes.map((c) => String(c || '').toLowerCase().trim()).filter(Boolean))].sort();
  return sliceIntoChunks(codes, Math.max(1, size)).map((items, index) => ({
    chunkKey: chunkKeyOf(lane, index),
    priority: index,
    itemIds: items,
    items,
  }));
}

export interface ChunkRow {
  chunkKey: string;
  status: string;
  priority: number;
  attempts: number;
  itemIds: string[];
}

export interface ChunkStore {
  upsertPlan(
    jobId: string,
    lane: string,
    chunks: Array<{ chunkKey: string; priority: number; itemIds: string[] }>
  ): void;
  getChunks(jobId: string, lane: string): ChunkRow[];
  getNextClaimable(jobId: string, lane: string, now: number, staleClaimMs: number): { chunkKey: string; itemIds: string[] } | null;
  claim(jobId: string, lane: string, chunkKey: string, now: number, staleClaimMs: number): boolean;
  heartbeat(jobId: string, lane: string, chunkKey: string, now: number): void;
  complete(jobId: string, lane: string, chunkKey: string, resultJson: string | null, now: number): void;
  fail(jobId: string, lane: string, chunkKey: string, error: string, now: number, maxAttempts: number, backoffMs: number): void;
  reset(jobId: string, lane: string, chunkKey: string, now: number): void;
  summary(jobId: string, lane: string): Record<string, number>;
}

/** The real store: FootballDB's sync_chunks table. */
export const dbChunkStore: ChunkStore = {
  upsertPlan: (jobId, lane, chunks) => db.upsertSyncChunkPlan(jobId, lane, chunks),
  getChunks: (jobId, lane) => db.getSyncChunks(jobId, lane),
  getNextClaimable: (jobId, lane, now, staleClaimMs) =>
    db.getNextClaimableSyncChunk(jobId, lane, now, staleClaimMs),
  claim: (jobId, lane, chunkKey, now, staleClaimMs) => db.claimSyncChunk(jobId, lane, chunkKey, now, staleClaimMs),
  heartbeat: (jobId, lane, chunkKey, now) => db.heartbeatSyncChunk(jobId, lane, chunkKey, now),
  complete: (jobId, lane, chunkKey, resultJson, now) => db.completeSyncChunk(jobId, lane, chunkKey, resultJson, now),
  fail: (jobId, lane, chunkKey, error, now, maxAttempts, backoffMs) =>
    db.failSyncChunk(jobId, lane, chunkKey, error, now, maxAttempts, backoffMs),
  reset: (jobId, lane, chunkKey, now) => db.resetSyncChunk(jobId, lane, chunkKey, now),
  summary: (jobId, lane) => db.getSyncChunkSummary(jobId, lane),
};

export interface RunChunkedLaneOptions<T> {
  store?: ChunkStore;
  shouldStop?: () => boolean;
  /** Called every heartbeat tick while a chunk runs (job heartbeat, progress). */
  onHeartbeat?: (chunkKey: string) => void;
  /** Called after each chunk completes (chunkKey, result, summary-so-far). */
  onChunkDone?: (chunkKey: string, result: T, summary: Record<string, number>) => void;
  /** Called when a chunk goes dead-letter (chunkKey, error, summary-so-far). */
  onChunkDead?: (chunkKey: string, error: string, summary: Record<string, number>) => void;
  maxAttempts?: number;
  now?: () => number;
  /** Sleep helper (tests inject a virtual one); defaults to real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Heartbeat interval ms (tests inject a short one); defaults to SYNC_CHUNK_HEARTBEAT_MS. */
  heartbeatMs?: number;
}

export interface RunChunkedLaneResult<T> {
  done: number;
  dead: number;
  failed: number;
  results: Array<{ chunkKey: string; result: T }>;
  deadChunks: Array<{ chunkKey: string; error: string }>;
  summary: Record<string, number>;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function sameIdSet(a: string[], b: string[]): boolean {
  return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
}

/**
 * Run a lane's planned chunks through the checkpoint store.
 *
 * - Persists the plan first (INSERT OR IGNORE — a resumed job keeps its
 *   existing rows, including done chunks).
 * - A done chunk is skipped only when its stored item-ids still match
 *   the plan. A done chunk whose item-ids drifted (fixture set changed
 *   since the plan was written) is reset to pending and re-run — safe,
 *   because lane writes are idempotent.
 * - Claims are atomic; a failed chunk is retried after its backoff
 *   (the runner waits for the earliest due backoff, capped at
 *   SYNC_CHUNK_RETRY_WAIT_CAP_MS, then sweeps again) up to
 *   maxAttempts, then dead-letters and the lane continues.
 * - While a chunk runs, a heartbeat fires every SYNC_CHUNK_HEARTBEAT_MS
 *   so the 120 s inactivity timeout sees progress on long paced chunks.
 * - If shouldStop() fires mid-chunk, the chunk is left 'running' with
 *   a stale-able heartbeat: the next run reclaims it. Nothing is marked
 *   failed or dead on abort — an abort is not a chunk failure.
 */
export async function runChunkedLane<T>(
  jobId: string,
  lane: string,
  planned: Array<PlannedChunk<any>>,
  runChunk: (chunk: PlannedChunk<any>) => Promise<T>,
  opts: RunChunkedLaneOptions<T> = {}
): Promise<RunChunkedLaneResult<T>> {
  const store = opts.store ?? dbChunkStore;
  const shouldStop = opts.shouldStop ?? (() => false);
  const nowFn = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? realSleep;
  const maxAttempts = opts.maxAttempts ?? SYNC_CHUNK_MAX_ATTEMPTS;
  const plannedByKey = new Map(planned.map((c) => [c.chunkKey, c]));

  store.upsertPlan(
    jobId,
    lane,
    planned.map((c) => ({ chunkKey: c.chunkKey, priority: c.priority, itemIds: c.itemIds }))
  );

  // Drifted done chunks (fixture set changed since the plan was
  // written) go back to pending so they are re-run, not skipped.
  for (const row of store.getChunks(jobId, lane)) {
    const plan = plannedByKey.get(row.chunkKey);
    if (!plan) continue;
    if (row.status === 'done' && !sameIdSet(row.itemIds, plan.itemIds)) {
      store.reset(jobId, lane, row.chunkKey, nowFn());
    }
  }

  const results: Array<{ chunkKey: string; result: T }> = [];
  const deadChunks: Array<{ chunkKey: string; error: string }> = [];

  for (;;) {
    if (shouldStop()) break;
    const next = store.getNextClaimable(jobId, lane, nowFn(), SYNC_CHUNK_STALE_CLAIM_MS);
    if (!next) {
      // Nothing claimable right now: either everything is done/dead, or
      // failed chunks are still inside their backoff. Wait for the
      // earliest due backoff (capped) and sweep again, so a failed
      // chunk gets its in-run retry instead of waiting for the next job.
      const rows = store.getChunks(jobId, lane);
      if (!rows.some((r) => r.status === 'failed')) break;
      const waited = await waitForRetryable(store, jobId, lane, nowFn, sleep, shouldStop);
      if (!waited) break;
      continue;
    }
    const plan = plannedByKey.get(next.chunkKey);
    if (!plan) {
      // Chunk in the store but not in this run's plan (fixture set
      // shrank): mark it done so the loop terminates — its items are
      // gone from the plan, so there is nothing to run for it.
      store.complete(jobId, lane, next.chunkKey, JSON.stringify({ skipped: 'not-in-plan' }), nowFn());
      continue;
    }
    if (!store.claim(jobId, lane, next.chunkKey, nowFn(), SYNC_CHUNK_STALE_CLAIM_MS)) continue;
    const outcome = await runOneChunk(store, jobId, lane, plan, runChunk, {
      shouldStop,
      onHeartbeat: opts.onHeartbeat,
      maxAttempts,
      nowFn,
      heartbeatMs: opts.heartbeatMs ?? SYNC_CHUNK_HEARTBEAT_MS,
    });
    if (outcome === 'aborted') break;
    if (outcome.status === 'done') {
      results.push({ chunkKey: next.chunkKey, result: outcome.result });
      if (opts.onChunkDone) opts.onChunkDone(next.chunkKey, outcome.result, store.summary(jobId, lane));
    } else if (outcome.status === 'dead') {
      deadChunks.push({ chunkKey: next.chunkKey, error: outcome.error });
      if (opts.onChunkDead) opts.onChunkDead(next.chunkKey, outcome.error, store.summary(jobId, lane));
    }
  }

  const summary = store.summary(jobId, lane);
  return {
    done: summary.done ?? 0,
    dead: summary.dead ?? 0,
    failed: summary.failed ?? 0,
    results,
    deadChunks,
    summary,
  };
}

async function waitForRetryable(
  store: ChunkStore,
  jobId: string,
  lane: string,
  nowFn: () => number,
  sleep: (ms: number) => Promise<void>,
  shouldStop: () => boolean
): Promise<boolean> {
  // Poll every 10 s until a failed chunk becomes claimable again, up to
  // the retry-wait cap. Returns false when the wait is exhausted or the
  // job stops, so the lane ends with failed chunks left for the next job.
  const deadline = nowFn() + SYNC_CHUNK_RETRY_WAIT_CAP_MS;
  for (;;) {
    if (shouldStop()) return false;
    if (nowFn() >= deadline) return false;
    const next = store.getNextClaimable(jobId, lane, nowFn(), SYNC_CHUNK_STALE_CLAIM_MS);
    if (next) return true;
    const rows = store.getChunks(jobId, lane);
    if (!rows.some((r) => r.status === 'failed')) return false;
    await sleep(10_000);
  }
}

type ChunkOutcome<T> =
  | 'aborted'
  | { status: 'done'; result: T }
  | { status: 'dead'; error: string }
  | { status: 'failed'; error: string };

async function runOneChunk<T>(
  store: ChunkStore,
  jobId: string,
  lane: string,
  plan: PlannedChunk<any>,
  runChunk: (chunk: PlannedChunk<any>) => Promise<T>,
  ctx: {
    shouldStop: () => boolean;
    onHeartbeat?: (chunkKey: string) => void;
    maxAttempts: number;
    nowFn: () => number;
    heartbeatMs: number;
  }
): Promise<ChunkOutcome<T>> {
  const heartbeatTimer = setInterval(() => {
    store.heartbeat(jobId, lane, plan.chunkKey, ctx.nowFn());
    if (ctx.onHeartbeat) ctx.onHeartbeat(plan.chunkKey);
  }, ctx.heartbeatMs);
  if (typeof (heartbeatTimer as any)?.unref === 'function') (heartbeatTimer as any).unref();
  try {
    const result = await runChunk(plan);
    if (ctx.shouldStop()) {
      // Job stopped mid-chunk: leave the chunk 'running' (heartbeat
      // goes stale) so the next run reclaims and re-runs it. Do NOT
      // mark it failed or dead — an abort is not a chunk failure.
      return 'aborted';
    }
    store.complete(jobId, lane, plan.chunkKey, JSON.stringify({ ok: true }), ctx.nowFn());
    return { status: 'done', result };
  } catch (err: any) {
    if (ctx.shouldStop()) return 'aborted';
    const message = String(err?.message || err || 'chunk failed');
    // attempts was incremented at claim time; fail() dead-letters at maxAttempts.
    const row = store.getChunks(jobId, lane).find((r) => r.chunkKey === plan.chunkKey);
    const attempts = row?.attempts ?? 1;
    store.fail(jobId, lane, plan.chunkKey, message, ctx.nowFn(), ctx.maxAttempts, chunkBackoffMs(attempts));
    const after = store.getChunks(jobId, lane).find((r) => r.chunkKey === plan.chunkKey);
    if (after?.status === 'dead') return { status: 'dead', error: message };
    return { status: 'failed', error: message };
  } finally {
    clearInterval(heartbeatTimer);
  }
}
