/**
 * fixtureDelta — pure helpers for Phase 3 delta sync (plan §4.2.3 / §5).
 *
 * The delta is driven off `upcoming_fixtures.updated_at` (ISO text, bumped
 * by every write path that changes the served fixture — see db.ts and
 * predictionsDb.ts). No I/O lives here so the whole decision can be unit
 * tested without a database.
 */
import { Fixture } from './types.js';

/** Fixture statuses that take a fixture out of the upcoming list. */
export const TERMINAL_FIXTURE_STATUSES = new Set([
  'FINISHED',
  'FT',
  'AET',
  'AP',
  'CANCELLED',
  'CANCELED',
  'POSTPONED',
  'ABANDONED',
  'SUSPENDED',
]);

/** Deltas older than this are not trustworthy — the client must full-fetch. */
export const DELTA_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Above this many changed rows a delta costs more than a full fetch. */
export const DELTA_MAX_ROWS = 500;

export function isTerminalFixtureStatus(status?: string | null): boolean {
  if (!status) return false;
  return TERMINAL_FIXTURE_STATUSES.has(String(status).toUpperCase());
}

/**
 * Parses the `since` query param. Accepts Unix-ms numbers (or numeric
 * strings) and ISO date strings. Returns the epoch-ms value, or null when
 * the value is missing/invalid.
 */
export function parseDeltaSince(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  }
  return null;
}

/** Converts a `since` epoch-ms value to the ISO text stored in updated_at. */
export function deltaSinceToIso(sinceMs: number): string {
  return new Date(sinceMs).toISOString();
}

export interface FixturesDeltaResponse {
  success: boolean;
  /** Fixtures still in the upcoming set that changed since `since`. */
  changed: Fixture[];
  /** Ids that left the upcoming set since `since` (finished/cancelled/deleted). */
  removedIds: string[];
  /** Server time at the moment the delta was computed — the next `since`. */
  serverTimestamp: number;
  /** True when the client must discard its cache and do a full fetch. */
  fullRefreshRecommended: boolean;
  /** Current count of upcoming fixtures matching the query filters. */
  totalCount: number;
}

/**
 * Splits freshly-read rows into `changed` (still upcoming) and `removedIds`
 * (terminal status), and merges in tombstoned deletions. Pure — the caller
 * supplies the rows and the tombstone ids.
 */
export function classifyFixtureDelta(
  rows: Fixture[],
  tombstonedIds: string[],
  serverTimestamp: number,
  totalCount: number,
  options?: { wipedSince?: boolean; maxRows?: number }
): FixturesDeltaResponse {
  const changed: Fixture[] = [];
  const removed = new Set<string>();
  for (const row of rows) {
    if (!row?.id) continue;
    if (isTerminalFixtureStatus(row.status)) removed.add(String(row.id));
    else changed.push(row);
  }
  for (const id of tombstonedIds) {
    if (id) removed.add(String(id));
  }
  const maxRows = options?.maxRows ?? DELTA_MAX_ROWS;
  const fullRefreshRecommended =
    Boolean(options?.wipedSince) || changed.length + removed.size > maxRows;
  return {
    success: true,
    changed: fullRefreshRecommended ? [] : changed,
    removedIds: fullRefreshRecommended ? [] : [...removed],
    serverTimestamp,
    fullRefreshRecommended,
    totalCount,
  };
}

/**
 * Applies a delta to the cached fixture list **in place by fixture id**:
 * changed rows replace their cached entry at the same position (scroll and
 * row identity survive), removed ids are dropped, genuinely new fixtures
 * are appended. The input list is never mutated, and the cached order is
 * preserved exactly (changed rows stay at their old position) so scroll
 * position and row identity survive the patch; the next full fetch
 * re-applies the server's sort order.
 */
export function applyFixtureDelta(
  cached: Fixture[],
  changed: Fixture[],
  removedIds: string[]
): Fixture[] {
  const removed = new Set(removedIds);
  const byId = new Map<string, Fixture>();
  for (const f of changed) {
    if (f?.id) byId.set(String(f.id), f);
  }
  const next: Fixture[] = [];
  const seen = new Set<string>();
  for (const f of cached) {
    const id = String(f?.id || '');
    if (!id || removed.has(id)) continue;
    const patch = byId.get(id);
    if (patch) {
      next.push(patch);
      seen.add(id);
    } else {
      next.push(f);
    }
  }
  for (const f of changed) {
    const id = String(f?.id || '');
    if (!id || removed.has(id) || seen.has(id)) continue;
    next.push(f);
    seen.add(id);
  }
  return next;
}

/**
 * Rebuilds the league-group index for a patched fixture list, preserving
 * the previous groups' order and popularity scores and dropping groups
 * that lost every fixture. Groups for newly-appearing leagues are appended.
 */
export function patchFixtureGroups<T extends { headerKey: string; fixtureIds: string[] }>(
  groups: T[],
  fixtures: Fixture[]
): T[] {
  const liveIds = new Set(fixtures.map((f) => String(f.id)));
  const next: T[] = [];
  const covered = new Set<string>();
  for (const g of groups) {
    const ids = (g.fixtureIds || []).filter((id) => liveIds.has(String(id)));
    if (ids.length === 0) continue;
    for (const id of ids) covered.add(String(id));
    next.push({ ...g, fixtureIds: ids });
  }
  const ungrouped = fixtures.filter((f) => !covered.has(String(f.id)));
  if (ungrouped.length > 0) {
    const byLeague = new Map<string, Fixture[]>();
    for (const f of ungrouped) {
      const key = `${f.league || f.leagueName || 'ALL'}_${f.stage || f.leagueName || f.league || ''}`;
      const list = byLeague.get(key) || [];
      list.push(f);
      byLeague.set(key, list);
    }
    for (const [headerKey, list] of byLeague) {
      const first = list[0];
      next.push({
        headerKey,
        leagueKey: first.league || first.leagueName || 'ALL',
        leagueName: first.leagueName || first.league || 'Other Competition',
        subDivision: first.stage || first.leagueName || first.league,
        popularityScore: 0,
        latestDateTime: 0,
        fixtureIds: list.map((f) => String(f.id)),
      } as unknown as T);
    }
  }
  return next;
}
