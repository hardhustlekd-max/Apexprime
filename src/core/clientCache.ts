import {
  EngineSettings,
  FixturesQueryResponse,
  FeaturedTipsResponse,
  FeaturedTipsEvaluationResponse,
  Fixture,
  LeagueStandingTable,
  LiveFixturesResponse,
  LeagueOptionDTO,
  LeaguePerformanceRankingsResponse,
  SlipBet,
  StandingsCatalogItem,
  ValueEdgeEvaluationResponse,
} from './types.js';
import { LiveScore } from '../providers/types.js';
import { patchFixtureGroups } from './fixtureDelta.js';

const KNOWN_APP_INDEXED_DBS = [
  'football_engine_sqlite_backup',
  'football_engine_cache',
  'keyval-store',
];

const SESSION_SLOT_KEYS = {
  fixtures: 'apex_ui_slot_fixtures_v1',
  featuredTips: 'apex_ui_slot_featured_tips_v1',
  leagues: 'apex_ui_slot_leagues_v1',
  bets: 'apex_ui_slot_bets_v1',
  standingsCatalog: 'apex_ui_slot_standings_catalog_v1',
  standingsTable: 'apex_ui_slot_standings_table_v1',
  featuredTipsEval: 'apex_ui_slot_featured_eval_v1',
  valueEdgeEval: 'apex_ui_slot_value_eval_v1',
  leagueRankings: 'apex_ui_slot_league_rankings_v1',
  history: 'apex_ui_slot_history_v1',
  calibration: 'apex_ui_slot_calibration_v1',
} as const;

const sessionWriteTimers = new Map<string, ReturnType<typeof setTimeout>>();

function readSessionSlot<T>(slotKey: string): T | null {
  if (typeof window === 'undefined' || !window.sessionStorage) return null;
  try {
    const raw = window.sessionStorage.getItem(slotKey);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function scheduleSessionSlotWrite(slotKey: string, payload: unknown, maxChars = 650_000): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  const existing = sessionWriteTimers.get(slotKey);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    sessionWriteTimers.delete(slotKey);
    try {
      const serialized = JSON.stringify(payload);
      if (serialized.length <= maxChars) {
        window.sessionStorage.setItem(slotKey, serialized);
      }
    } catch {
      // Ignore sessionStorage quota errors safely
    }
  }, 0);
  sessionWriteTimers.set(slotKey, timer);
}

const MAX_MULTI_SLOTS = 3;

function multiSlotKey(slotKey: string): string {
  return `${slotKey}_multi_v1`;
}

function readMultiSlot<T>(slotKey: string): Array<{ key: string; entry: CacheEntry<T> }> {
  if (typeof window === 'undefined' || !window.sessionStorage) return [];
  try {
    const raw = window.sessionStorage.getItem(multiSlotKey(slotKey));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Array<{ key: string; entry: CacheEntry<T> }>;
    return Array.isArray(parsed) ? parsed.filter((e) => e?.key && e?.entry?.data) : [];
  } catch {
    return [];
  }
}

function writeMultiSlot<T>(slotKey: string, key: string, entry: CacheEntry<T>, maxChars = 650_000): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    const slots = readMultiSlot<T>(slotKey).filter((s) => s.key !== key);
    slots.unshift({ key, entry });
    const kept = slots.slice(0, MAX_MULTI_SLOTS);
    const serialized = JSON.stringify(kept);
    if (serialized.length <= maxChars) {
      window.sessionStorage.setItem(multiSlotKey(slotKey), serialized);
    }
  } catch {}
}

function clearMultiSlot(slotKey: string): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.removeItem(multiSlotKey(slotKey));
  } catch {}
}

function clearAllSessionSlots(): void {
  for (const timer of sessionWriteTimers.values()) {
    clearTimeout(timer);
  }
  sessionWriteTimers.clear();
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    for (const key of Object.values(SESSION_SLOT_KEYS)) {
      window.sessionStorage.removeItem(key);
      clearMultiSlot(key);
    }
  } catch {}
}

/**
 * Cross-close persistence (IndexedDB via Dexie).
 *
 * sessionStorage is per-tab and is discarded when the app/tab is closed, so
 * it cannot be the reopen cache. These payloads are also written to the
 * `cached_payloads` Dexie table, which survives close/reopen, and are
 * restored into the RAM maps by `ClientCache.restoreFromDexie()` before the
 * first paint (see main.tsx). Writes are fire-and-forget, size-capped and
 * never throw — a failed persist must never break a paint or a fetch.
 * Live scores are deliberately NOT persisted: they are minutes-old by
 * definition and are re-polled by the single live loop.
 */
const DEXIE_PAYLOAD_MAX_CHARS = 600_000;
const DEXIE_PAYLOAD_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEXIE_PAYLOAD_MAX_ROWS = 16;

function persistPayloadToDexie(key: string, payload: unknown): void {
  if (typeof window === 'undefined' || !window.indexedDB) return;
  void (async () => {
    try {
      const serialized = JSON.stringify(payload);
      if (serialized.length > DEXIE_PAYLOAD_MAX_CHARS) return;
      const { localDb } = await import('./localDb.js');
      await localDb.cached_payloads.put({ key, payload, updated_at: Date.now() });
      const count = await localDb.cached_payloads.count();
      if (count > DEXIE_PAYLOAD_MAX_ROWS) {
        const oldest = await localDb.cached_payloads.orderBy('updated_at').limit(count - DEXIE_PAYLOAD_MAX_ROWS).keys();
        await localDb.cached_payloads.bulkDelete(oldest as string[]);
      }
    } catch {}
  })();
}

async function deleteDexiePayloads(prefixes: string[]): Promise<void> {
  if (typeof window === 'undefined' || !window.indexedDB) return;
  try {
    const { localDb } = await import('./localDb.js');
    if (prefixes.length === 0) {
      await localDb.cached_payloads.clear();
      // Phase 3: fixture snapshots are per-query fixtures payloads too.
      await localDb.fixture_snapshots.clear().catch(() => {});
      return;
    }
    await Promise.all(
      prefixes.map((prefix) =>
        localDb.cached_payloads.where('key').startsWith(prefix).delete()
      )
    );
    if (prefixes.some((p) => p === 'fixtures' || p.startsWith('fixtures:'))) {
      await localDb.fixture_snapshots.clear().catch(() => {});
    }
  } catch {}
}

function compactFixtureForSession(f: Fixture): Fixture {
  if (!f.prediction) return f;
  const p = f.prediction;
  return {
    ...f,
    prediction: {
      ...p,
      probabilityMatrix: [],
      topCorrectScores: Array.isArray(p.topCorrectScores) ? p.topCorrectScores.slice(0, 3) : [],
    },
  };
}

function compactFixturesResponseForSession(data: FixturesQueryResponse): FixturesQueryResponse {
  const sliced = Array.isArray(data.fixtures)
    ? data.fixtures.slice(0, 180).map(compactFixtureForSession)
    : [];
  return {
    ...data,
    fixtures: sliced,
  };
}

function deleteIndexedDbByName(name: string): Promise<void> {
  if (typeof window === 'undefined' || !window.indexedDB || !name) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 1500);
    try {
      const req = window.indexedDB.deleteDatabase(name);
      req.onsuccess = done;
      req.onerror = done;
      req.onblocked = done;
    } catch {
      done();
    }
  });
}

export async function wipeAllBrowserIndexedDbs(): Promise<void> {
  if (typeof window === 'undefined' || !window.indexedDB) return;

  const names = new Set<string>(KNOWN_APP_INDEXED_DBS);
  if (typeof window.indexedDB.databases === 'function') {
    try {
      const dbs = await window.indexedDB.databases();
      for (const dbInfo of dbs) {
        if (dbInfo.name && !dbInfo.name.startsWith('workbox-')) {
          names.add(dbInfo.name);
        }
      }
    } catch {}
  }

  await Promise.all(Array.from(names).map((name) => deleteIndexedDbByName(name)));
}

export interface CacheEntry<T> {
  data: T;
  etag?: string;
  timestamp: number;
  /** Set by markStale(): entry is usable but must be revalidated in background. */
  stale?: boolean;
}

export type CacheStatus = 'fresh' | 'stale' | 'expired';
export type CacheScope =
  | 'fixtures' | 'live' | 'featured' | 'standings' | 'history'
  | 'bets' | 'settings' | 'leagues' | 'rankings' | 'all';

/** Phase 1/2 (UI caching plan §2.1): per-data fresh/stale windows.
 * Fresh = return cached, no request at all. Stale = paint cached, revalidate
 * in background. Expired = fetch (paint cached underneath if any exists). */
export const CACHE_POLICIES: Record<string, { freshMs: number; staleMs: number }> = {
  fixtures: { freshMs: 5 * 60_000, staleMs: 10 * 60_000 },
  fixturesLive: { freshMs: 30_000, staleMs: 2 * 60_000 },
  live: { freshMs: 10_000, staleMs: 30_000 },
  featured: { freshMs: 10 * 60_000, staleMs: 30 * 60_000 },
  standings: { freshMs: 15 * 60_000, staleMs: 60 * 60_000 },
  rankings: { freshMs: 15 * 60_000, staleMs: 60 * 60_000 },
  bets: { freshMs: 60_000, staleMs: 60_000 }, // Phase 3: Dexie is the source of truth; a background delta pull runs at most once a minute
  history: { freshMs: 10 * 60_000, staleMs: 60 * 60_000 },
  settings: { freshMs: 5 * 60_000, staleMs: 30 * 60_000 },
  leagues: { freshMs: 15 * 60_000, staleMs: 60 * 60_000 },
  teamProfile: { freshMs: 90_000, staleMs: 5 * 60_000 },
};

export function getCacheStatus(
  entry: CacheEntry<any> | null | undefined,
  policyKey: string
): CacheStatus {
  if (!entry?.data) return 'expired';
  if (entry.stale) return 'stale';
  const policy = CACHE_POLICIES[policyKey] || CACHE_POLICIES.fixtures;
  const age = Date.now() - entry.timestamp;
  if (age < policy.freshMs) return 'fresh';
  if (age < policy.staleMs) return 'stale';
  return 'expired';
}

const MAX_QUERY_CACHE_ENTRIES = 16;
const MAX_LIVE_CACHE_ENTRIES = 8;
const MAX_GENERIC_CACHE_ENTRIES = 16;
const MAX_STANDINGS_CACHE_ENTRIES = 12;

function lruGet<T>(map: Map<string, CacheEntry<T>>, key: string): CacheEntry<T> | null {
  const entry = map.get(key);
  if (!entry) return null;
  // Refresh insertion order for true LRU eviction
  map.delete(key);
  map.set(key, entry);
  return entry;
}

function lruSet<T>(
  map: Map<string, CacheEntry<T>>,
  key: string,
  entry: CacheEntry<T>,
  maxEntries: number
): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, entry);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

/**
 * Bounded LRU RAM cache backed by lightweight non-blocking sessionStorage slots
 * enabling instant tab/filter switches, zero-flash page refreshes, and HTTP 304 ETag revalidation.
 */
export class ClientCache {
  private static queryCache = new Map<string, CacheEntry<FixturesQueryResponse>>();
  private static liveFixturesCache = new Map<string, CacheEntry<LiveFixturesResponse>>();
  private static genericCache = new Map<string, CacheEntry<any>>();
  private static standingsTableCache = new Map<string, CacheEntry<LeagueStandingTable>>();

  private static fullUpcomingSnapshot: CacheEntry<FixturesQueryResponse> | null = null;
  private static featuredTipsCache: CacheEntry<FeaturedTipsResponse> | null = null;
  private static featuredTipsEvalCache: CacheEntry<FeaturedTipsEvaluationResponse> | null = null;
  private static valueEdgeEvalCache: CacheEntry<ValueEdgeEvaluationResponse> | null = null;
  private static liveScoresCache: CacheEntry<LiveScore[]> | null = null;
  private static leaguesCache: CacheEntry<LeagueOptionDTO[]> | null = null;
  private static leagueRankingsCache: CacheEntry<LeaguePerformanceRankingsResponse> | null = null;
  private static standingsCatalogCache: CacheEntry<{ syncedCount: number; leagues: StandingsCatalogItem[] }> | null = null;
  private static betsCache: CacheEntry<SlipBet[]> | null = null;
  private static importedEvaluationCache: CacheEntry<any> | null = null;
  private static settingsCache: EngineSettings | null = null;
  private static calibrationStatsCache: CacheEntry<any> | null = null;

  public static trimMemoryCache(): void {
    while (this.queryCache.size > 6) {
      const oldestKey = this.queryCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.queryCache.delete(oldestKey);
    }
    while (this.liveFixturesCache.size > 3) {
      const oldestKey = this.liveFixturesCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.liveFixturesCache.delete(oldestKey);
    }
    while (this.genericCache.size > 6) {
      const oldestKey = this.genericCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.genericCache.delete(oldestKey);
    }
    while (this.standingsTableCache.size > 6) {
      const oldestKey = this.standingsTableCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.standingsTableCache.delete(oldestKey);
    }
    this.fullUpcomingSnapshot = null;
  }

  /**
   * Restore the cross-close cache from Dexie into the RAM maps. Call once
   * before the first paint (main.tsx). Returns how many payloads were
   * restored. Never throws — on any IndexedDB failure it returns 0 and the
   * app falls back to a server fetch.
   */
  public static async restoreFromDexie(): Promise<number> {
    if (typeof window === 'undefined' || !window.indexedDB) return 0;
    try {
      const { localDb } = await import('./localDb.js');
      const rows = await localDb.cached_payloads.toArray();
      const now = Date.now();
      let restored = 0;
      for (const row of rows) {
        const entry = row.payload as CacheEntry<any> | null;
        if (!entry?.data || now - (row.updated_at || 0) > DEXIE_PAYLOAD_MAX_AGE_MS) {
          void localDb.cached_payloads.delete(row.key).catch(() => {});
          continue;
        }
        const key = row.key;
        if (key.startsWith('fixtures:')) {
          lruSet(this.queryCache, key.slice('fixtures:'.length), entry, MAX_QUERY_CACHE_ENTRIES);
        } else if (key.startsWith('history:')) {
          lruSet(this.genericCache, key.slice('history:'.length), entry, MAX_GENERIC_CACHE_ENTRIES);
        } else if (key === 'featured') {
          this.featuredTipsCache = entry;
        } else if (key === 'leagues') {
          this.leaguesCache = entry;
        } else if (key.startsWith('standings:')) {
          lruSet(this.standingsTableCache, key.slice('standings:'.length), entry, MAX_STANDINGS_CACHE_ENTRIES);
        } else if (key === 'standingsCatalog') {
          this.standingsCatalogCache = entry;
        } else if (key === 'rankings') {
          this.leagueRankingsCache = entry;
        } else if (key === 'bets') {
          this.betsCache = entry;
        } else {
          continue;
        }
        restored += 1;
      }
      // Phase 3: fixture_snapshots (Dexie v3) is the reload fallback for
      // query keys that have no cached_payloads entry left. Snapshots store
      // fixtures only, so groups are rebuilt from the fixture list.
      try {
        const snaps = await localDb.fixture_snapshots.toArray();
        for (const snap of snaps) {
          if (!Array.isArray(snap.fixtures) || snap.fixtures.length === 0) continue;
          if (now - (snap.updated_at || 0) > DEXIE_PAYLOAD_MAX_AGE_MS) {
            void localDb.fixture_snapshots.delete(snap.key).catch(() => {});
            continue;
          }
          if (this.queryCache.has(snap.key)) continue;
          const fixtures = snap.fixtures as Fixture[];
          const entry: CacheEntry<FixturesQueryResponse> = {
            data: {
              success: true,
              provider: 'FLASHSCORE',
              count: fixtures.length,
              totalDatabaseCount: fixtures.length,
              resolvedDateFilter: 'TODAY',
              fixtures,
              groups: patchFixtureGroups([], fixtures),
            },
            timestamp: snap.updated_at,
          };
          lruSet(this.queryCache, snap.key, entry, MAX_QUERY_CACHE_ENTRIES);
          restored += 1;
        }
      } catch {}
      return restored;
    } catch {
      return 0;
    }
  }

  public static getEntrySync<T>(key: string): CacheEntry<T> | null {
    const hit = lruGet(this.genericCache, key) as CacheEntry<T> | null;
    if (hit) return hit;
    if (key.startsWith('history_v2_ALL_')) {
      const saved = readSessionSlot<{ key: string; entry: CacheEntry<T> }>(SESSION_SLOT_KEYS.history);
      if (saved && saved.key === key && saved.entry?.data) {
        lruSet(this.genericCache, key, saved.entry, MAX_GENERIC_CACHE_ENTRIES);
        return saved.entry;
      }
      const multi = readMultiSlot<T>(SESSION_SLOT_KEYS.history).find((s) => s.key === key);
      if (multi?.entry?.data) {
        lruSet(this.genericCache, key, multi.entry, MAX_GENERIC_CACHE_ENTRIES);
        return multi.entry;
      }
    }
    return null;
  }

  public static async getEntry<T>(key: string): Promise<CacheEntry<T> | null> {
    return this.getEntrySync<T>(key);
  }

  public static async setEntry<T>(key: string, data: T, etag?: string): Promise<void> {
    const entry: CacheEntry<T> = { data, etag, timestamp: Date.now() };
    lruSet(this.genericCache, key, entry, MAX_GENERIC_CACHE_ENTRIES);
    if (key.startsWith('history_v2_ALL_') && data && typeof data === 'object') {
      const histData = data as { matches?: Fixture[]; groups?: any[]; summary?: any };
      if (Array.isArray(histData.matches)) {
        const histEntry = {
          etag,
          timestamp: entry.timestamp,
          data: {
            ...histData,
            matches: histData.matches.slice(0, 120).map(compactFixtureForSession),
          },
        };
        scheduleSessionSlotWrite(SESSION_SLOT_KEYS.history, { key, entry: histEntry }, 600_000);
        writeMultiSlot(SESSION_SLOT_KEYS.history, key, histEntry, 600_000);
        persistPayloadToDexie(`history:${key}`, histEntry);
      }
    }
  }

  public static async removeEntry(key: string): Promise<void> {
    this.genericCache.delete(key);
  }

  public static getCachedQueryResponseSync(key: string): CacheEntry<FixturesQueryResponse> | null {
    const ramHit = lruGet(this.queryCache, key);
    if (ramHit) return ramHit;
    const saved = readSessionSlot<{ key: string; entry: CacheEntry<FixturesQueryResponse> }>(
      SESSION_SLOT_KEYS.fixtures
    );
    if (saved && saved.key === key && saved.entry?.data) {
      lruSet(this.queryCache, key, saved.entry, MAX_QUERY_CACHE_ENTRIES);
      return saved.entry;
    }
    const multi = readMultiSlot<FixturesQueryResponse>(SESSION_SLOT_KEYS.fixtures).find(
      (s) => s.key === key
    );
    if (multi?.entry?.data) {
      lruSet(this.queryCache, key, multi.entry, MAX_QUERY_CACHE_ENTRIES);
      return multi.entry;
    }
    return null;
  }

  public static async getCachedQueryResponse(key: string): Promise<CacheEntry<FixturesQueryResponse> | null> {
    return this.getCachedQueryResponseSync(key);
  }

  public static async setCachedQueryResponse(
    key: string,
    data: FixturesQueryResponse,
    etag?: string,
    timestamp?: number
  ): Promise<void> {
    // Phase 3: a delta-patched entry is stamped with the delta's
    // serverTimestamp (not Date.now()) so the next delta's `since` is
    // exact even when the client clock is skewed.
    const entry: CacheEntry<FixturesQueryResponse> = {
      data,
      etag,
      timestamp: typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : Date.now(),
    };
    lruSet(this.queryCache, key, entry, MAX_QUERY_CACHE_ENTRIES);
    if (data.success && Array.isArray(data.fixtures)) {
      const compactEntry = {
        etag,
        timestamp: entry.timestamp,
        data: compactFixturesResponseForSession(data),
      };
      scheduleSessionSlotWrite(SESSION_SLOT_KEYS.fixtures, { key, entry: compactEntry }, 650_000);
      writeMultiSlot(SESSION_SLOT_KEYS.fixtures, key, compactEntry);
      persistPayloadToDexie(`fixtures:${key}`, compactEntry);
      // Phase 3: the same compacted list also lands in the dedicated
      // fixture_snapshots table (Dexie v3) as the reload fallback.
      void (async () => {
        try {
          const { saveFixtureSnapshot } = await import('./localDb.js');
          await saveFixtureSnapshot(key, compactEntry.data.fixtures || []);
        } catch {}
      })();
    }
  }

  public static getCachedFullUpcomingSnapshotSync(): CacheEntry<FixturesQueryResponse> | null {
    return this.fullUpcomingSnapshot;
  }

  public static async getCachedFullUpcomingSnapshot(): Promise<CacheEntry<FixturesQueryResponse> | null> {
    return this.fullUpcomingSnapshot;
  }

  public static async setCachedFullUpcomingSnapshot(
    data: FixturesQueryResponse,
    etag?: string
  ): Promise<void> {
    this.fullUpcomingSnapshot = { data, etag, timestamp: Date.now() };
  }

  public static getCachedFeaturedTipsSync(): CacheEntry<FeaturedTipsResponse> | null {
    if (this.featuredTipsCache) return this.featuredTipsCache;
    const saved = readSessionSlot<CacheEntry<FeaturedTipsResponse>>(SESSION_SLOT_KEYS.featuredTips);
    if (saved?.data) {
      this.featuredTipsCache = saved;
      return saved;
    }
    return null;
  }

  public static async getCachedFeaturedTips(): Promise<CacheEntry<FeaturedTipsResponse> | null> {
    return this.getCachedFeaturedTipsSync();
  }

  public static async setCachedFeaturedTips(data: FeaturedTipsResponse, etag?: string): Promise<void> {
    const entry: CacheEntry<FeaturedTipsResponse> = { data, etag, timestamp: Date.now() };
    this.featuredTipsCache = entry;
    if (data.success && Array.isArray(data.tips)) {
      const compacted = {
        ...entry,
        data: {
          ...data,
          tips: data.tips.map((t) => ({
            ...t,
            fixture: compactFixtureForSession(t.fixture),
          })),
        },
      };
      scheduleSessionSlotWrite(SESSION_SLOT_KEYS.featuredTips, compacted, 550_000);
      persistPayloadToDexie('featured', compacted);
    }
  }

  public static getCachedLiveFixturesSync(key: string): CacheEntry<LiveFixturesResponse> | null {
    return lruGet(this.liveFixturesCache, key);
  }

  public static async getCachedLiveFixtures(key: string): Promise<CacheEntry<LiveFixturesResponse> | null> {
    return lruGet(this.liveFixturesCache, key);
  }

  public static async setCachedLiveFixtures(
    key: string,
    data: LiveFixturesResponse,
    etag?: string
  ): Promise<void> {
    lruSet(
      this.liveFixturesCache,
      key,
      { data, etag, timestamp: Date.now() },
      MAX_LIVE_CACHE_ENTRIES
    );
  }

  public static getCachedLiveScoresSync(): CacheEntry<LiveScore[]> | null {
    return this.liveScoresCache;
  }

  public static async getCachedLiveScores(): Promise<CacheEntry<LiveScore[]> | null> {
    return this.liveScoresCache;
  }

  public static async setCachedLiveScores(data: LiveScore[], etag?: string): Promise<void> {
    this.liveScoresCache = { data, etag, timestamp: Date.now() };
  }

  public static getCachedLeaguesSync(): CacheEntry<LeagueOptionDTO[]> | null {
    if (this.leaguesCache) return this.leaguesCache;
    const saved = readSessionSlot<CacheEntry<LeagueOptionDTO[]>>(SESSION_SLOT_KEYS.leagues);
    if (saved?.data) {
      this.leaguesCache = saved;
      return saved;
    }
    return null;
  }

  public static async getCachedLeagues(): Promise<CacheEntry<LeagueOptionDTO[]> | null> {
    return this.getCachedLeaguesSync();
  }

  public static async setCachedLeagues(data: LeagueOptionDTO[], etag?: string): Promise<void> {
    const entry: CacheEntry<LeagueOptionDTO[]> = { data, etag, timestamp: Date.now() };
    this.leaguesCache = entry;
    scheduleSessionSlotWrite(SESSION_SLOT_KEYS.leagues, entry, 250_000);
    persistPayloadToDexie('leagues', entry);
  }

  public static getCachedLeaguePerformanceRankingsSync(): CacheEntry<LeaguePerformanceRankingsResponse> | null {
    if (this.leagueRankingsCache) return this.leagueRankingsCache;
    const saved = readSessionSlot<CacheEntry<LeaguePerformanceRankingsResponse>>(SESSION_SLOT_KEYS.leagueRankings);
    if (saved?.data) {
      this.leagueRankingsCache = saved;
      return saved;
    }
    return null;
  }

  public static async getCachedLeaguePerformanceRankings(): Promise<CacheEntry<LeaguePerformanceRankingsResponse> | null> {
    return this.getCachedLeaguePerformanceRankingsSync();
  }

  public static async setCachedLeaguePerformanceRankings(
    data: LeaguePerformanceRankingsResponse,
    etag?: string
  ): Promise<void> {
    const entry: CacheEntry<LeaguePerformanceRankingsResponse> = { data, etag, timestamp: Date.now() };
    this.leagueRankingsCache = entry;
    scheduleSessionSlotWrite(SESSION_SLOT_KEYS.leagueRankings, entry, 250_000);
    persistPayloadToDexie('rankings', entry);
  }

  public static getCachedStandingsCatalogSync(): CacheEntry<{ syncedCount: number; leagues: StandingsCatalogItem[] }> | null {
    if (this.standingsCatalogCache) return this.standingsCatalogCache;
    const saved = readSessionSlot<CacheEntry<{ syncedCount: number; leagues: StandingsCatalogItem[] }>>(
      SESSION_SLOT_KEYS.standingsCatalog
    );
    if (saved?.data) {
      this.standingsCatalogCache = saved;
      return saved;
    }
    return null;
  }

  public static setCachedStandingsCatalog(
    data: { syncedCount: number; leagues: StandingsCatalogItem[] },
    etag?: string
  ): void {
    const entry = { data, etag, timestamp: Date.now() };
    this.standingsCatalogCache = entry;
    scheduleSessionSlotWrite(SESSION_SLOT_KEYS.standingsCatalog, entry, 250_000);
    persistPayloadToDexie('standingsCatalog', entry);
  }

  public static getCachedLeagueStandingsSync(key: string): CacheEntry<LeagueStandingTable> | null {
    const ramHit = lruGet(this.standingsTableCache, key);
    if (ramHit) return ramHit;
    const saved = readSessionSlot<{ key: string; entry: CacheEntry<LeagueStandingTable> }>(
      SESSION_SLOT_KEYS.standingsTable
    );
    if (saved && saved.key === key && saved.entry?.data) {
      lruSet(this.standingsTableCache, key, saved.entry, MAX_STANDINGS_CACHE_ENTRIES);
      return saved.entry;
    }
    const multi = readMultiSlot<LeagueStandingTable>(SESSION_SLOT_KEYS.standingsTable).find(
      (s) => s.key === key
    );
    if (multi?.entry?.data) {
      lruSet(this.standingsTableCache, key, multi.entry, MAX_STANDINGS_CACHE_ENTRIES);
      return multi.entry;
    }
    return null;
  }

  public static setCachedLeagueStandings(key: string, data: LeagueStandingTable, etag?: string): void {
    const entry: CacheEntry<LeagueStandingTable> = { data, etag, timestamp: Date.now() };
    lruSet(this.standingsTableCache, key, entry, MAX_STANDINGS_CACHE_ENTRIES);
    scheduleSessionSlotWrite(SESSION_SLOT_KEYS.standingsTable, { key, entry }, 300_000);
    writeMultiSlot(SESSION_SLOT_KEYS.standingsTable, key, entry, 300_000);
    persistPayloadToDexie(`standings:${key}`, entry);
  }

  public static getCachedBetsSync(): CacheEntry<SlipBet[]> | null {
    if (this.betsCache) return this.betsCache;
    const saved = readSessionSlot<CacheEntry<SlipBet[]>>(SESSION_SLOT_KEYS.bets);
    if (saved?.data) {
      this.betsCache = saved;
      return saved;
    }
    return null;
  }

  public static setCachedBets(data: SlipBet[], etag?: string): void {
    const entry: CacheEntry<SlipBet[]> = { data, etag, timestamp: Date.now() };
    this.betsCache = entry;
    scheduleSessionSlotWrite(SESSION_SLOT_KEYS.bets, entry, 250_000);
    persistPayloadToDexie('bets', entry);
  }

  public static clearCachedBets(): void {
    this.betsCache = null;
    const existing = sessionWriteTimers.get(SESSION_SLOT_KEYS.bets);
    if (existing) {
      clearTimeout(existing);
      sessionWriteTimers.delete(SESSION_SLOT_KEYS.bets);
    }
    if (typeof window !== 'undefined' && window.sessionStorage) {
      try {
        window.sessionStorage.removeItem(SESSION_SLOT_KEYS.bets);
      } catch {}
    }
  }

  public static getCachedFeaturedTipsEvaluationSync(): CacheEntry<FeaturedTipsEvaluationResponse> | null {
    if (this.featuredTipsEvalCache) return this.featuredTipsEvalCache;
    const saved = readSessionSlot<CacheEntry<FeaturedTipsEvaluationResponse>>(SESSION_SLOT_KEYS.featuredTipsEval);
    if (saved?.data) {
      this.featuredTipsEvalCache = saved;
      return saved;
    }
    return null;
  }

  public static async getCachedFeaturedTipsEvaluation(): Promise<CacheEntry<FeaturedTipsEvaluationResponse> | null> {
    return this.getCachedFeaturedTipsEvaluationSync();
  }

  public static async setCachedFeaturedTipsEvaluation(
    data: FeaturedTipsEvaluationResponse,
    etag?: string
  ): Promise<void> {
    const entry: CacheEntry<FeaturedTipsEvaluationResponse> = { data, etag, timestamp: Date.now() };
    this.featuredTipsEvalCache = entry;
    scheduleSessionSlotWrite(SESSION_SLOT_KEYS.featuredTipsEval, entry, 400_000);
  }

  public static getCachedValueEdgeEvaluationSync(): CacheEntry<ValueEdgeEvaluationResponse> | null {
    if (this.valueEdgeEvalCache) return this.valueEdgeEvalCache;
    const saved = readSessionSlot<CacheEntry<ValueEdgeEvaluationResponse>>(SESSION_SLOT_KEYS.valueEdgeEval);
    if (saved?.data) {
      this.valueEdgeEvalCache = saved;
      return saved;
    }
    return null;
  }

  public static async getCachedValueEdgeEvaluation(): Promise<CacheEntry<ValueEdgeEvaluationResponse> | null> {
    return this.getCachedValueEdgeEvaluationSync();
  }

  public static async setCachedValueEdgeEvaluation(
    data: ValueEdgeEvaluationResponse,
    etag?: string
  ): Promise<void> {
    const entry: CacheEntry<ValueEdgeEvaluationResponse> = { data, etag, timestamp: Date.now() };
    this.valueEdgeEvalCache = entry;
    scheduleSessionSlotWrite(SESSION_SLOT_KEYS.valueEdgeEval, entry, 400_000);
  }

  public static getCachedImportedEvaluationSync<T = any>(): CacheEntry<T> | null {
    return this.importedEvaluationCache as CacheEntry<T> | null;
  }

  public static async getCachedImportedEvaluation<T = any>(): Promise<CacheEntry<T> | null> {
    return this.importedEvaluationCache as CacheEntry<T> | null;
  }

  public static async setCachedImportedEvaluation<T = any>(data: T): Promise<void> {
    this.importedEvaluationCache = { data, timestamp: Date.now() };
  }

  public static async clearCachedImportedEvaluation(): Promise<void> {
    this.importedEvaluationCache = null;
  }

  public static getCachedSettingsSync(): EngineSettings | null {
    return this.settingsCache;
  }

  public static async getCachedSettings(): Promise<EngineSettings | null> {
    return this.settingsCache;
  }

  public static async setCachedSettings(settings: EngineSettings): Promise<void> {
    this.settingsCache = settings;
  }

  public static getCachedCalibrationStatsSync<T = any>(): CacheEntry<T> | null {
    if (this.calibrationStatsCache) return this.calibrationStatsCache as CacheEntry<T>;
    const saved = readSessionSlot<CacheEntry<T>>(SESSION_SLOT_KEYS.calibration);
    if (saved?.data) {
      this.calibrationStatsCache = saved;
      return saved;
    }
    return null;
  }

  public static async getCachedCalibrationStats<T = any>(): Promise<CacheEntry<T> | null> {
    return this.getCachedCalibrationStatsSync<T>();
  }

  public static async setCachedCalibrationStats<T = any>(data: T, etag?: string): Promise<void> {
    const entry: CacheEntry<T> = { data, etag, timestamp: Date.now() };
    this.calibrationStatsCache = entry;
    scheduleSessionSlotWrite(SESSION_SLOT_KEYS.calibration, entry, 350_000);
  }

  public static async invalidateLeaguesCache(): Promise<void> {
    this.leaguesCache = null;
    this.leagueRankingsCache = null;
  }

  public static async invalidateFixturesCaches(): Promise<void> {
    this.queryCache.clear();
    this.liveFixturesCache.clear();
    this.genericCache.clear();
    this.fullUpcomingSnapshot = null;
    this.featuredTipsCache = null;
    this.featuredTipsEvalCache = null;
    this.valueEdgeEvalCache = null;
  }

  /** Mark one scope stale (usable, background-revalidated) instead of deleting it. */
  public static markStale(scope: CacheScope): void {
    const staleEntry = <T>(e: CacheEntry<T> | null | undefined): void => {
      if (e) e.stale = true;
    };
    const staleMap = <T>(m: Map<string, CacheEntry<T>>): void => {
      for (const e of m.values()) e.stale = true;
    };
    if (scope === 'fixtures' || scope === 'all') {
      staleMap(this.queryCache);
      staleEntry(this.fullUpcomingSnapshot);
    }
    if (scope === 'live' || scope === 'all') {
      staleMap(this.liveFixturesCache);
      staleEntry(this.liveScoresCache);
    }
    if (scope === 'featured' || scope === 'all') {
      staleEntry(this.featuredTipsCache);
      staleEntry(this.featuredTipsEvalCache);
      staleEntry(this.valueEdgeEvalCache);
    }
    if (scope === 'standings' || scope === 'all') {
      staleMap(this.standingsTableCache);
      staleEntry(this.standingsCatalogCache);
    }
    if (scope === 'history' || scope === 'all') staleMap(this.genericCache);
    if (scope === 'bets' || scope === 'all') staleEntry(this.betsCache);
    if (scope === 'leagues' || scope === 'all') {
      staleEntry(this.leaguesCache);
      staleEntry(this.leagueRankingsCache);
    }
    if (scope === 'rankings' || scope === 'all') staleEntry(this.leagueRankingsCache);
    if (scope === 'settings' || scope === 'all') {
      // Settings have no timestamped entry; nothing to mark — explicit
      // invalidation on save already replaces the cached value.
    }
  }

  /** Targeted clear for one scope. Full clear is reserved for logout,
   * database restore/replace and factory reset (clearDynamicData). */
  public static async clearScope(scope: CacheScope): Promise<void> {
    if (scope === 'all') return this.clearDynamicData();
    if (scope === 'fixtures') {
      this.queryCache.clear();
      this.liveFixturesCache.clear();
      this.fullUpcomingSnapshot = null;
      this.featuredTipsCache = null;
      this.featuredTipsEvalCache = null;
      this.valueEdgeEvalCache = null;
      clearMultiSlot(SESSION_SLOT_KEYS.fixtures);
      void deleteDexiePayloads(['fixtures:', 'featured']);
    } else if (scope === 'live') {
      this.liveFixturesCache.clear();
      this.liveScoresCache = null;
    } else if (scope === 'featured') {
      this.featuredTipsCache = null;
      this.featuredTipsEvalCache = null;
      this.valueEdgeEvalCache = null;
      void deleteDexiePayloads(['featured']);
    } else if (scope === 'standings') {
      this.standingsTableCache.clear();
      this.standingsCatalogCache = null;
      clearMultiSlot(SESSION_SLOT_KEYS.standingsTable);
      void deleteDexiePayloads(['standings:', 'standingsCatalog']);
    } else if (scope === 'history') {
      for (const k of Array.from(this.genericCache.keys())) {
        if (k.startsWith('history_v2_ALL_')) this.genericCache.delete(k);
      }
      clearMultiSlot(SESSION_SLOT_KEYS.history);
      void deleteDexiePayloads(['history:']);
    } else if (scope === 'bets') {
      this.clearCachedBets();
      void deleteDexiePayloads(['bets']);
    } else if (scope === 'leagues' || scope === 'rankings') {
      this.leaguesCache = null;
      this.leagueRankingsCache = null;
      void deleteDexiePayloads(['leagues', 'rankings']);
    } else if (scope === 'settings') {
      this.settingsCache = null;
    }
  }

  public static async clearDynamicData(): Promise<void> {
    this.queryCache.clear();
    this.liveFixturesCache.clear();
    this.genericCache.clear();
    this.standingsTableCache.clear();
    this.fullUpcomingSnapshot = null;
    this.featuredTipsCache = null;
    this.featuredTipsEvalCache = null;
    this.valueEdgeEvalCache = null;
    this.liveScoresCache = null;
    this.leaguesCache = null;
    this.leagueRankingsCache = null;
    this.standingsCatalogCache = null;
    this.betsCache = null;
    this.calibrationStatsCache = null;
    clearAllSessionSlots();
    // The Dexie cross-close copy goes too — otherwise a "clear" would
    // silently resurrect the data on the next reopen.
    void deleteDexiePayloads([]);
  }

  public static async clearAll(): Promise<void> {
    await this.clearDynamicData();
    this.importedEvaluationCache = null;
    this.settingsCache = null;
    await wipeAllBrowserIndexedDbs().catch(() => {});
  }
}
