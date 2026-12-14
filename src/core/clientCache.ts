import {
  EngineSettings,
  FixturesQueryResponse,
  FeaturedTipsResponse,
  FeaturedTipsEvaluationResponse,
  LiveFixturesResponse,
  LeagueOptionDTO,
  LeaguePerformanceRankingsResponse,
  ValueEdgeEvaluationResponse,
} from './types.js';
import { LiveScore } from '../providers/types.js';

const KNOWN_APP_INDEXED_DBS = [
  'football_engine_sqlite_backup',
  'football_engine_cache',
  'keyval-store',
];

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
}

const MAX_QUERY_CACHE_ENTRIES = 24;
const MAX_LIVE_CACHE_ENTRIES = 12;
const MAX_GENERIC_CACHE_ENTRIES = 24;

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
 * Strictly RAM-only bounded LRU cache (no IndexedDB or localStorage writes)
 * enabling instant tab/filter switches and HTTP 304 ETag revalidation.
 */
export class ClientCache {
  private static queryCache = new Map<string, CacheEntry<FixturesQueryResponse>>();
  private static liveFixturesCache = new Map<string, CacheEntry<LiveFixturesResponse>>();
  private static genericCache = new Map<string, CacheEntry<any>>();

  private static fullUpcomingSnapshot: CacheEntry<FixturesQueryResponse> | null = null;
  private static featuredTipsCache: CacheEntry<FeaturedTipsResponse> | null = null;
  private static featuredTipsEvalCache: CacheEntry<FeaturedTipsEvaluationResponse> | null = null;
  private static valueEdgeEvalCache: CacheEntry<ValueEdgeEvaluationResponse> | null = null;
  private static liveScoresCache: CacheEntry<LiveScore[]> | null = null;
  private static leaguesCache: CacheEntry<LeagueOptionDTO[]> | null = null;
  private static leagueRankingsCache: CacheEntry<LeaguePerformanceRankingsResponse> | null = null;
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
    this.fullUpcomingSnapshot = null;
  }

  public static async getEntry<T>(key: string): Promise<CacheEntry<T> | null> {
    return lruGet(this.genericCache, key) as CacheEntry<T> | null;
  }

  public static async setEntry<T>(key: string, data: T, etag?: string): Promise<void> {
    lruSet(
      this.genericCache,
      key,
      { data, etag, timestamp: Date.now() },
      MAX_GENERIC_CACHE_ENTRIES
    );
  }

  public static async removeEntry(key: string): Promise<void> {
    this.genericCache.delete(key);
  }

  public static getCachedQueryResponseSync(key: string): CacheEntry<FixturesQueryResponse> | null {
    return lruGet(this.queryCache, key);
  }

  public static async getCachedQueryResponse(key: string): Promise<CacheEntry<FixturesQueryResponse> | null> {
    return lruGet(this.queryCache, key);
  }

  public static async setCachedQueryResponse(
    key: string,
    data: FixturesQueryResponse,
    etag?: string
  ): Promise<void> {
    lruSet(
      this.queryCache,
      key,
      { data, etag, timestamp: Date.now() },
      MAX_QUERY_CACHE_ENTRIES
    );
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
    return this.featuredTipsCache;
  }

  public static async getCachedFeaturedTips(): Promise<CacheEntry<FeaturedTipsResponse> | null> {
    return this.featuredTipsCache;
  }

  public static async setCachedFeaturedTips(data: FeaturedTipsResponse, etag?: string): Promise<void> {
    this.featuredTipsCache = { data, etag, timestamp: Date.now() };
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

  public static async getCachedLiveScores(): Promise<CacheEntry<LiveScore[]> | null> {
    return this.liveScoresCache;
  }

  public static async setCachedLiveScores(data: LiveScore[], etag?: string): Promise<void> {
    this.liveScoresCache = { data, etag, timestamp: Date.now() };
  }

  public static async getCachedLeagues(): Promise<CacheEntry<LeagueOptionDTO[]> | null> {
    return this.leaguesCache;
  }

  public static async setCachedLeagues(data: LeagueOptionDTO[], etag?: string): Promise<void> {
    this.leaguesCache = { data, etag, timestamp: Date.now() };
  }

  public static async getCachedLeaguePerformanceRankings(): Promise<CacheEntry<LeaguePerformanceRankingsResponse> | null> {
    return this.leagueRankingsCache;
  }

  public static async setCachedLeaguePerformanceRankings(
    data: LeaguePerformanceRankingsResponse,
    etag?: string
  ): Promise<void> {
    this.leagueRankingsCache = { data, etag, timestamp: Date.now() };
  }

  public static async getCachedFeaturedTipsEvaluation(): Promise<CacheEntry<FeaturedTipsEvaluationResponse> | null> {
    return this.featuredTipsEvalCache;
  }

  public static async setCachedFeaturedTipsEvaluation(
    data: FeaturedTipsEvaluationResponse,
    etag?: string
  ): Promise<void> {
    this.featuredTipsEvalCache = { data, etag, timestamp: Date.now() };
  }

  public static async getCachedValueEdgeEvaluation(): Promise<CacheEntry<ValueEdgeEvaluationResponse> | null> {
    return this.valueEdgeEvalCache;
  }

  public static async setCachedValueEdgeEvaluation(
    data: ValueEdgeEvaluationResponse,
    etag?: string
  ): Promise<void> {
    this.valueEdgeEvalCache = { data, etag, timestamp: Date.now() };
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

  public static async getCachedSettings(): Promise<EngineSettings | null> {
    return this.settingsCache;
  }

  public static async setCachedSettings(settings: EngineSettings): Promise<void> {
    this.settingsCache = settings;
  }

  public static async getCachedCalibrationStats<T = any>(): Promise<CacheEntry<T> | null> {
    return this.calibrationStatsCache as CacheEntry<T> | null;
  }

  public static async setCachedCalibrationStats<T = any>(data: T, etag?: string): Promise<void> {
    this.calibrationStatsCache = { data, etag, timestamp: Date.now() };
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

  public static async clearDynamicData(): Promise<void> {
    this.queryCache.clear();
    this.liveFixturesCache.clear();
    this.genericCache.clear();
    this.fullUpcomingSnapshot = null;
    this.featuredTipsCache = null;
    this.featuredTipsEvalCache = null;
    this.valueEdgeEvalCache = null;
    this.liveScoresCache = null;
    this.leaguesCache = null;
    this.leagueRankingsCache = null;
    this.calibrationStatsCache = null;
  }

  public static async clearAll(): Promise<void> {
    await this.clearDynamicData();
    this.importedEvaluationCache = null;
    this.settingsCache = null;
    await wipeAllBrowserIndexedDbs().catch(() => {});
  }
}
