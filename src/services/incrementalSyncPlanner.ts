/**
 * U6 — INCREMENTAL DAILY SYNC (2027-01-02).
 *
 * Spec: FULL_SYNC_UNDER_10_MIN.md §2.6 (the steady-state daily model),
 * §3 (the floor), §4.2 (what is achievable).
 *
 * THE NUMBERS, STATED PLAINLY (do not present the incremental number
 * as the from-scratch number anywhere):
 * - Incremental daily sync ≈ 6–10 min (≈ 4–7 min if the VZip horizon
 *   proves 7 days). It is fast because the archive crawl, the full
 *   standings re-fetch, the full H2H prefetch and the full shots sweep
 *   are NOT in the daily job; they run weekly.
 * - From-scratch Full Sync ≈ 18–25 min even with everything in
 *   §2.1–§2.5 (U1–U5 + Groups 1–3). The floor is set by shots: the
 *   per-match df_st_1_ feed at 1 req/s cannot fit ~1,866 targets in
 *   10 minutes on any ordering or caching change.
 *
 * STEADY-STATE DAILY MODEL (the table this planner is built to hit),
 * ~1,200-fixture universe, warm DB, U1–U5 in place:
 * | Daily work | Requests | Host | Time |
 * | Discovery: 8 daily feeds + 8 history feeds | 16 | FS www | ~20 s |
 * | Melbet: 175 VZip harvest + GetChampZip beyond-horizon + tail
 * |   (~100 x 3) for days 5-7 new fixtures | ~650 | Melbet x2 | ~5-6 min |
 * | Flashscore: H2H new pairs only (~50-100) + shots yesterday's
 * |   finished only (~150) + live scores 2 | ~250 | FS www | ~5 min |
 * | Standings dirty-check (leagues that played) | ~100-200 | ninja | ~2-4 min, overlapped |
 * | ESPN TTLs (standings 24 h, history 7 d) | ~25-50 | ESPN | ~1 min |
 * | Stage 4: predictions for new/changed fixtures only | 0 net | — | ~1-2 min |
 * | Wall clock, lanes overlapped | | | ~6-10 min |
 *
 * HOW THE PLANNER WORKS. The Full Sync always starts from the full
 * universe. The incremental planner instead computes, per lane, the
 * changed set since the last SUCCESSFUL sync, from state that already
 * exists — no new tables, no new large in-memory structures (same
 * data, less per run):
 * - `upcoming_fixtures.updated_at` (bumped on every write,
 *   idx_upcoming_updated_at): fixtures touched since the baseline
 *   (getUpcomingFixtures({ updatedSince, includeTerminal: true }))
 *   are re-predicted — a write since baseline means something about
 *   the fixture changed, and re-predicting is safe over-fetch.
 * - Phase 3 delta tables/tombstones: `fixture_deletions` — a
 *   `__ALL__` wipe tombstone since the baseline invalidates the
 *   baseline entirely (fall back to the full pass); individual
 *   deletions are reported, never fetched.
 * - `sync_chunks` checkpoints with cursors: unchanged — the
 *   incremental lanes run through the same runChunkedLane/dbChunkStore
 *   machinery, so the inactivity reap and checkpoint resume still
 *   apply (the 90-min watchdog window is irrelevant for a 10-min job
 *   but the machinery is kept working for this path).
 * - `espn_sync_state_v1` per-league TTL state: unchanged — the ESPN
 *   lane already honours its TTLs (Q5); the incremental does not
 *   touch it.
 * - The hydration queue (missing-data tasks with priorities):
 *   unchanged — it stays the catch-up mechanism between
 *   incrementals; a failed odds fetch inside the planned subset is
 *   retried by hydration, not by re-running the whole sync.
 * - `lastSyncedAt` / last-successful-sync in app_settings
 *   (incremental_sync_state_v1): the baseline. A FAILED incremental
 *   NEVER updates it (recordSyncFailure), so the next run re-plans
 *   from the same baseline and over-fetches rather than losing data.
 *
 * SAFETY INVARIANT — WHEN IN DOUBT, FETCH. Over-fetching is safe,
 * under-fetching is a bug. Every classification rule below defaults
 * to including the fixture/league when its state is unknown:
 * missing odds, missing prediction, unparseable standings save,
 * missing finished-match record handling (see the standings rule),
 * any planner exception in the job (falls back to the full pass).
 *
 * MISS METRIC (from the Phase 1 counters). A "miss" is a fixture the
 * incremental skipped as unchanged that turns out to need data after
 * the run: it has no stored prediction. Predictions are required for
 * every upcoming fixture, so a skipped fixture without one is a
 * proven planner miss. Odds misses are deliberately NOT in this
 * metric: absence of Melbet odds is legitimate (not every fixture is
 * on Melbet), and odds staleness is already classified at plan time
 * by the Q4 TTL rule. Threshold 5%: at ~1,200 fixtures that is ~60
 * fixtures — above the noise of a few late odds postings or a feed
 * hiccup, but small enough to catch a systematic planner miss (e.g.
 * a league feed failing silently). The threshold is a judgement call
 * documented here, not a measured constant: no live incremental has
 * run yet, so the first runs should watch the recorded miss rate in
 * the job stats before trusting it blindly.
 */

import { db } from '../core/db.js';
import { cleanFixtureId } from '../core/types.js';
import { cleanStr } from '../core/leagueMapper.js';
import { melbetOddsService } from './melbetOddsService.js';

/** A full pass runs if the last full sync is older than this. */
export const INCREMENTAL_FULL_PASS_STALENESS_MS = 7 * 24 * 3600 * 1000;

/**
 * Miss-rate threshold — see the module header for the derivation.
 * Strictly greater-than: exactly 5% is at the threshold, not over it.
 */
export const INCREMENTAL_MISS_RATE_THRESHOLD = 0.05;

/** app_settings key for the incremental/full sync markers. */
export const INCREMENTAL_SYNC_STATE_KEY = 'incremental_sync_state_v1';

export interface IncrementalSyncState {
  lastSuccessfulSyncAtMs: number | null;
  lastFullSyncAtMs: number | null;
  /** Why a full pass is owed (failed incremental, miss-rate spike). Null when none is owed. */
  fullPassDueReason: string | null;
  lastIncrementalMissRate: number | null;
  lastIncrementalRunAtMs: number | null;
}

export interface IncrementalFixtureRef {
  id: string;
  league: string;
  leagueName?: string;
  homeTeam: string;
  awayTeam: string;
  matchDate: string;
  timestamp?: number;
  kickOffTime?: string;
  status?: string;
}

export interface IncrementalPreSyncSnapshot {
  /** Ids in upcoming_fixtures BEFORE discovery ran. */
  fixtureIds: Set<string>;
  /** Melbet odds fetch time per fixture id (0/absent = no cached odds). */
  oddsFetchedAtMs: Map<string, number>;
  /** Ids carrying a stored prediction BEFORE discovery ran. */
  hasPredictionIds: Set<string>;
  /** Fixtures touched in upcoming_fixtures since the baseline
   *  (updated_at > baseline, includeTerminal so finished/cancelled
   *  rows appear). Read BEFORE discovery: Stage 2 discovery rewrites
   *  every discovered fixture and bumps updated_at, so a
   *  post-discovery read would mark the whole universe "touched". */
  touched: IncrementalFixtureRef[];
  /** cleanStr-normalised team names with a finished match since baseline. */
  finishedTeamNames: Set<string>;
  deletedIds: string[];
  wipedSinceBaseline: boolean;
}

export interface IncrementalPlannerInput {
  /** ms epoch of the last SUCCESSFUL sync (any kind). Null = no baseline: fall back to full. */
  baselineAtMs: number | null;
  nowMs: number;
  /** The discovered universe (post-Stage-2 merge). */
  discovered: IncrementalFixtureRef[];
  preSync: IncrementalPreSyncSnapshot;
  /** Q4 TTL per fixture id (getOddsTtlMsForFixture). Absent = 6h default. */
  oddsTtlMsById: Map<string, number>;
  /** Fixtures touched in upcoming_fixtures since baseline (updated_at
   *  > baseline, includeTerminal so finished/cancelled rows appear). */
  touched: IncrementalFixtureRef[];
  deletedIds: string[];
  wipedSinceBaseline: boolean;
  /** Lower league code -> latest finished match_date (YYYY-MM-DD). */
  latestFinishedByLeague: Map<string, string>;
  /** Lower league code -> saved standings table state. */
  standingsSaved: Map<string, { savedAtMs: number | null; teamsCount: number }>;
  /** cleanStr-normalised team names with a finished match since baseline. */
  finishedTeamNames: Set<string>;
}

export interface IncrementalPlan {
  baselineAtMs: number;
  discoveredCount: number;
  newFixtureIds: string[];
  oddsFixtureIds: string[];
  h2hFixtureIds: string[];
  shotsFixtureIds: string[];
  predictFixtureIds: string[];
  dirtyLeagueCodes: string[];
  unchangedFixtureIds: string[];
  finishedFixtureIds: string[];
  deletedIds: string[];
  /** True when the incremental must not run (no baseline / wipe). */
  fallbackToFull: boolean;
  fallbackReason: string | null;
}

const TERMINAL_STATUSES = new Set(['FINISHED', 'FT', 'AET', 'AP', 'CANCELLED', 'CANCELED', 'POSTPONED', 'ABANDONED', 'SUSPENDED']);

const DEFAULT_ODDS_TTL_MS = 6 * 3600 * 1000;

function leagueKey(code: string | undefined): string {
  return String(code || '').toLowerCase().trim();
}

/** Odds fetch time for a fixture, trying the stored-id variants. */
function lookupOddsFetchedAt(map: Map<string, number>, id: string): number | null {
  const clean = cleanFixtureId(id);
  for (const cand of [id, clean, `fs_${clean}`, `mb_${clean}`, `hist_${clean}`]) {
    if (cand && map.has(cand)) return map.get(cand) as number;
  }
  return null;
}

function oddsStaleOrMissing(f: IncrementalFixtureRef, input: IncrementalPlannerInput): boolean {
  const fetchedAt = lookupOddsFetchedAt(input.preSync.oddsFetchedAtMs, f.id);
  if (fetchedAt === null) return true;
  const ttl = input.oddsTtlMsById.get(f.id) ?? DEFAULT_ODDS_TTL_MS;
  return input.nowMs - fetchedAt >= ttl;
}

/**
 * The pure planner. No DB reads, no network — every input is
 * materialised by buildIncrementalPlan below, so this is unit
 * testable on its own. Classification (when in doubt, fetch):
 * - new: discovered id not in the pre-sync snapshot.
 * - odds: new fixtures + fixtures whose Melbet odds are missing or
 *   stale per the Q4 TTL. Fresh-odds fixtures are skipped (their
 *   odds are already present and current).
 * - H2H: new pairs only (the prefetch itself still skips populated
 *   measurements, so a rematch pair costs nothing).
 * - shots: upcoming fixtures of teams with a finished match since
 *   baseline — yesterday's finished matches, via their teams. The
 *   shots lane's own per-team recent window still applies; scoping
 *   the input team set is what drops the target count.
 * - predict: new + odds-changed + fixtures with no stored prediction
 *   + shots-affected fixtures (fresh shots/H2H inputs change the
 *   prediction) + fixtures touched since baseline (updated_at bump).
 * - standings dirty (M3 derivation, refined for the incremental):
 *   a league is dirty iff it has no saved table, or a finished match
 *   on/after the day its table was saved (date granularity, as in
 *   M3). A league WITH a saved table and NO finished-match record at
 *   all is clean: standings can only change via finished matches, so
 *   nothing could have made its table stale. (M3's full-sync rule
 *   re-fetches such leagues — conservative for a full pass, needless
 *   for a daily incremental. Season-boundary changes like promotion
 *   are covered by the weekly full pass.) Only leagues in the
 *   discovered universe are considered; a league with no upcoming
 *   fixtures waits for the weekly full pass.
 * - unchanged: discovered minus predict (predict already covers
 *   new/odds/shots/touched/no-prediction). These fixtures get no
 *   odds fetch, no H2H prefetch, no shots input and no re-prediction.
 * - finished: touched rows with a terminal status — finished matches
 *   needing results (reconciliation/settlement, shots/H2H inputs).
 */
export function planIncrementalSync(input: IncrementalPlannerInput): IncrementalPlan {
  const empty: IncrementalPlan = {
    baselineAtMs: input.baselineAtMs ?? 0,
    discoveredCount: input.discovered.length,
    newFixtureIds: [],
    oddsFixtureIds: [],
    h2hFixtureIds: [],
    shotsFixtureIds: [],
    predictFixtureIds: [],
    dirtyLeagueCodes: [],
    unchangedFixtureIds: [],
    finishedFixtureIds: [],
    deletedIds: [...(input.deletedIds || [])],
    fallbackToFull: true,
    fallbackReason: null,
  };
  if (!input.baselineAtMs || !Number.isFinite(input.baselineAtMs) || input.baselineAtMs <= 0) {
    empty.fallbackReason = 'no last successful sync on record — the first run is a full pass';
    return empty;
  }
  if (input.wipedSinceBaseline) {
    empty.fallbackReason = 'a fixture wipe tombstone (__ALL__) landed since the last successful sync — the baseline is invalid';
    return empty;
  }

  const plan: IncrementalPlan = { ...empty, fallbackToFull: false, baselineAtMs: input.baselineAtMs };
  const discoveredIds = new Set<string>();
  const predict = new Set<string>();
  const odds = new Set<string>();
  const h2h = new Set<string>();
  const shots = new Set<string>();

  const touchedIds = new Set((input.touched || []).map((f) => f.id));
  const finishedIds: string[] = [];
  for (const t of input.touched || []) {
    if (TERMINAL_STATUSES.has(String(t.status || '').toUpperCase())) finishedIds.push(t.id);
  }
  plan.finishedFixtureIds = finishedIds;

  for (const f of input.discovered) {
    if (!f?.id) continue;
    discoveredIds.add(f.id);
    const isNew = !input.preSync.fixtureIds.has(f.id);
    const needsOdds = isNew || oddsStaleOrMissing(f, input);
    const noPrediction = !input.preSync.hasPredictionIds.has(f.id);
    const touchedSinceBaseline = touchedIds.has(f.id);
    const teamPlayed = input.finishedTeamNames.has(cleanStr(f.homeTeam || '')) || input.finishedTeamNames.has(cleanStr(f.awayTeam || ''));
    if (isNew) {
      plan.newFixtureIds.push(f.id);
      h2h.add(f.id);
    }
    if (needsOdds) odds.add(f.id);
    if (teamPlayed) shots.add(f.id);
    if (isNew || needsOdds || noPrediction || teamPlayed || touchedSinceBaseline) predict.add(f.id);
  }
  plan.oddsFixtureIds = [...odds];
  plan.h2hFixtureIds = [...h2h];
  plan.shotsFixtureIds = [...shots];
  plan.predictFixtureIds = [...predict];
  plan.unchangedFixtureIds = input.discovered
    .map((f) => f.id)
    .filter((id) => id && !predict.has(id));

  // Standings dirty-check, restricted to discovered leagues.
  const dirty = new Set<string>();
  const discoveredLeagues = new Set(input.discovered.map((f) => leagueKey(f.league)).filter(Boolean));
  for (const code of discoveredLeagues) {
    const saved = input.standingsSaved.get(code);
    if (!saved || !saved.savedAtMs || !Number.isFinite(saved.savedAtMs) || (saved.teamsCount || 0) <= 0) {
      dirty.add(code); // No saved table (or an unusable one): never skip on missing data.
      continue;
    }
    const latestFinished = input.latestFinishedByLeague.get(code);
    if (!latestFinished) continue; // Saved table + no finished matches anywhere: cannot be stale.
    const savedDay = new Date(saved.savedAtMs).toISOString().slice(0, 10);
    if (latestFinished >= savedDay) dirty.add(code);
  }
  plan.dirtyLeagueCodes = [...dirty].sort();
  return plan;
}

/**
 * Miss metric (Phase 1 counters). misses = skipped-as-unchanged
 * fixtures that have no stored prediction after the run; missRate =
 * misses / unchanged count (0 when nothing was skipped).
 */
export function computeIncrementalMissRate(
  unchangedFixtureIds: string[],
  missingPredictionIds: string[]
): { misses: number; missRate: number; exceedsThreshold: boolean } {
  const unchanged = unchangedFixtureIds || [];
  const missing = new Set(missingPredictionIds || []);
  let misses = 0;
  for (const id of unchanged) if (missing.has(id)) misses++;
  const missRate = unchanged.length > 0 ? misses / unchanged.length : 0;
  return { misses, missRate, exceedsThreshold: missRate > INCREMENTAL_MISS_RATE_THRESHOLD };
}

// ---------------------------------------------------------------------------
// Last-successful-sync state (app_settings, incremental_sync_state_v1).
// ---------------------------------------------------------------------------

export function getIncrementalSyncState(): IncrementalSyncState {
  const blank: IncrementalSyncState = {
    lastSuccessfulSyncAtMs: null,
    lastFullSyncAtMs: null,
    fullPassDueReason: null,
    lastIncrementalMissRate: null,
    lastIncrementalRunAtMs: null,
  };
  try {
    const raw = db.getAppSettingJson<Partial<IncrementalSyncState>>(INCREMENTAL_SYNC_STATE_KEY);
    if (!raw || typeof raw !== 'object') return blank;
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    return {
      lastSuccessfulSyncAtMs: num(raw.lastSuccessfulSyncAtMs),
      lastFullSyncAtMs: num(raw.lastFullSyncAtMs),
      fullPassDueReason: typeof raw.fullPassDueReason === 'string' && raw.fullPassDueReason ? raw.fullPassDueReason : null,
      lastIncrementalMissRate: num(raw.lastIncrementalMissRate),
      lastIncrementalRunAtMs: num(raw.lastIncrementalRunAtMs),
    };
  } catch {
    return blank;
  }
}

function saveIncrementalSyncState(state: IncrementalSyncState): IncrementalSyncState {
  try {
    db.setAppSettingJson(INCREMENTAL_SYNC_STATE_KEY, state);
  } catch {}
  return state;
}

/**
 * Record a SUCCESSFUL sync. Always moves last-successful-sync; a
 * full success also moves last-full-sync and clears any queued full
 * pass. An incremental success never claims to be a full sync. When
 * an incremental success carries a miss rate over the threshold, the
 * full pass is queued (the run itself still counts as successful —
 * its data is good; the queue only forces the next run to be full).
 */
export function recordSyncSuccess(
  kind: 'full' | 'incremental',
  nowMs: number,
  missRate?: number | null
): IncrementalSyncState {
  const state = getIncrementalSyncState();
  state.lastSuccessfulSyncAtMs = nowMs;
  if (kind === 'full') {
    state.lastFullSyncAtMs = nowMs;
    state.fullPassDueReason = null;
  } else {
    state.lastIncrementalRunAtMs = nowMs;
    if (typeof missRate === 'number' && Number.isFinite(missRate)) {
      state.lastIncrementalMissRate = missRate;
      if (missRate > INCREMENTAL_MISS_RATE_THRESHOLD) {
        state.fullPassDueReason = `incremental miss rate ${(missRate * 100).toFixed(1)}% exceeded the ${(INCREMENTAL_MISS_RATE_THRESHOLD * 100).toFixed(0)}% threshold`;
      }
    }
  }
  return saveIncrementalSyncState(state);
}

/**
 * Record a FAILED sync. NEVER touches last-successful-sync or
 * last-full-sync — a failed run must not move the baseline, or the
 * next incremental would plan from a sync that never happened and
 * silently skip what the failed run never fetched. A failed
 * incremental queues the full pass (the next startIncrementalJob
 * runs full instead); a failed full leaves the queue as it was.
 */
export function recordSyncFailure(
  kind: 'full' | 'incremental',
  reason: string,
  _nowMs: number
): IncrementalSyncState {
  const state = getIncrementalSyncState();
  if (kind === 'incremental') {
    state.fullPassDueReason = `incremental failed: ${reason}`;
  }
  return saveIncrementalSyncState(state);
}

/** Queue a full pass without touching any success marker. */
export function markFullPassDue(reason: string): IncrementalSyncState {
  const state = getIncrementalSyncState();
  state.fullPassDueReason = reason;
  return saveIncrementalSyncState(state);
}

/**
 * Decide which pass the next run should be. Full when: no full sync
 * on record, the last full sync is >7 days old, a full pass is
 * queued, or there is no successful sync at all (no baseline).
 * Otherwise incremental. The weekly schedule is this due-check at
 * incremental time — no separate scheduler service.
 */
export function decideSyncMode(
  state: IncrementalSyncState,
  nowMs: number
): { mode: 'full' | 'incremental'; reason: string } {
  if (!state.lastSuccessfulSyncAtMs) {
    return { mode: 'full', reason: 'no last successful sync on record — the first run is a full pass' };
  }
  if (!state.lastFullSyncAtMs) {
    return { mode: 'full', reason: 'no full sync on record — a full pass is owed' };
  }
  if (state.fullPassDueReason) {
    return { mode: 'full', reason: `full pass queued: ${state.fullPassDueReason}` };
  }
  if (nowMs - state.lastFullSyncAtMs > INCREMENTAL_FULL_PASS_STALENESS_MS) {
    return {
      mode: 'full',
      reason: `last full sync is ${Math.floor((nowMs - state.lastFullSyncAtMs) / (24 * 3600 * 1000))} days old (>7 days)`,
    };
  }
  return { mode: 'incremental', reason: 'last full sync is fresh; incremental since last successful sync' };
}

// ---------------------------------------------------------------------------
// DB-backed snapshot + plan assembly (called by SyncJobService).
// ---------------------------------------------------------------------------

function toRef(f: any): IncrementalFixtureRef {
  return {
    id: String(f.id || ''),
    league: String(f.league || ''),
    leagueName: f.leagueName ? String(f.leagueName) : undefined,
    homeTeam: String(f.homeTeam || ''),
    awayTeam: String(f.awayTeam || ''),
    matchDate: String(f.matchDate || ''),
    timestamp: typeof f.timestamp === 'number' ? f.timestamp : undefined,
    kickOffTime: f.kickOffTime ? String(f.kickOffTime) : undefined,
    status: f.status ? String(f.status) : undefined,
  };
}

/**
 * Capture the pre-discovery snapshot. MUST run before Stage 2
 * discovery rewrites upcoming_fixtures (every write bumps
 * updated_at, so a post-discovery snapshot could not tell new from
 * rewritten — and the touched-since-baseline set would be the whole
 * universe). Cheap: one unsorted fixture read + one odds-cache read
 * + one updated_since delta read, all already-bounded queries.
 * Fixtures written by the last successful sync itself carry
 * updated_at <= the baseline (the baseline is recorded at that
 * sync's completion), so they are correctly NOT "touched".
 */
export function capturePreSyncSnapshot(baselineAtMs: number | null): IncrementalPreSyncSnapshot {
  const fixtureIds = new Set<string>();
  const hasPredictionIds = new Set<string>();
  try {
    for (const f of db.getUpcomingFixturesForPrediction()) {
      if (!f?.id) continue;
      fixtureIds.add(String(f.id));
      if ((f as any)._hasExistingPrediction) hasPredictionIds.add(String(f.id));
    }
  } catch {}
  let oddsFetchedAtMs = new Map<string, number>();
  try {
    oddsFetchedAtMs = db.getMatchOddsFetchedAtMap([...fixtureIds]);
  } catch {}
  const touched: IncrementalFixtureRef[] = [];
  const finishedTeamNames = new Set<string>();
  const deletedIds: string[] = [];
  let wipedSinceBaseline = false;
  if (baselineAtMs && Number.isFinite(baselineAtMs) && baselineAtMs > 0) {
    try {
      const baselineIso = new Date(baselineAtMs).toISOString();
      const touchedRows = db.getUpcomingFixtures({ updatedSince: baselineIso, includeTerminal: true, skipSort: true });
      for (const row of touchedRows || []) {
        const ref = toRef(row);
        if (!ref.id) continue;
        touched.push(ref);
        if (TERMINAL_STATUSES.has(String(ref.status || '').toUpperCase())) {
          if (ref.homeTeam) finishedTeamNames.add(cleanStr(ref.homeTeam));
          if (ref.awayTeam) finishedTeamNames.add(cleanStr(ref.awayTeam));
        }
      }
    } catch {}
    try {
      const del = db.getFixtureDeletionsSince(baselineAtMs);
      deletedIds.push(...del.ids);
      wipedSinceBaseline = del.wiped;
    } catch {}
  }
  return { fixtureIds, oddsFetchedAtMs, hasPredictionIds, touched, finishedTeamNames, deletedIds, wipedSinceBaseline };
}

/**
 * Build the plan after Stage 2 discovery + history have landed.
 * Reads the post-discovery state (touched fixtures via updated_at,
 * tombstones, latest finished matches, saved standings tables) and
 * delegates classification to the pure planner. Throws nothing:
 * callers fall back to the full pass when this returns a
 * fallbackToFull plan.
 */
export function buildIncrementalPlan(
  baselineAtMs: number | null,
  preSync: IncrementalPreSyncSnapshot,
  discovered: Array<Record<string, any>>,
  nowMs: number
): IncrementalPlan {
  const discoveredRefs = (discovered || []).map(toRef).filter((f) => f.id);
  const baseInput: IncrementalPlannerInput = {
    baselineAtMs,
    nowMs,
    discovered: discoveredRefs,
    preSync,
    oddsTtlMsById: new Map(),
    // Pre-discovery state (see capturePreSyncSnapshot): the touched
    // set and tombstones were read before Stage 2 rewrote
    // upcoming_fixtures, so they still mean "since the baseline".
    touched: preSync.touched || [],
    deletedIds: preSync.deletedIds || [],
    wipedSinceBaseline: preSync.wipedSinceBaseline,
    latestFinishedByLeague: new Map(),
    standingsSaved: new Map(),
    finishedTeamNames: preSync.finishedTeamNames || new Set(),
  };
  if (!baselineAtMs) return planIncrementalSync(baseInput);
  try {
    for (const f of discoveredRefs) {
      try {
        baseInput.oddsTtlMsById.set(f.id, melbetOddsService.getOddsTtlMsForFixture(f));
      } catch {}
    }
  } catch {}
  // Post-discovery state only: the history feeds landed in Stage 2,
  // so the latest-finished map is read now (a league that played
  // yesterday is dirty even if it was clean at the baseline).
  try {
    baseInput.latestFinishedByLeague = db.getLatestFinishedMatchDateByLeague();
  } catch {}
  try {
    for (const r of db.getLeagueRegistryAll()) {
      const savedAtMs = r.lastStandingsSyncedAt ? Date.parse(r.lastStandingsSyncedAt) : NaN;
      baseInput.standingsSaved.set(leagueKey(r.leagueCode), {
        savedAtMs: Number.isFinite(savedAtMs) ? savedAtMs : null,
        teamsCount: Number(r.standingsTeamsCount || 0),
      });
    }
  } catch {}
  return planIncrementalSync(baseInput);
}
