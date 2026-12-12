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

const DB_NAME = 'football_engine_client_cache';
const DB_VERSION = 3;
const STORE_NAME = 'cache_store';
const MAX_MEMORY_CACHE_ENTRIES = 6;

export interface CacheEntry<T> {
  data: T;
  etag?: string;
  timestamp: number;
}

// Bounded LRU in-memory cache (dropped automatically when tab hides/freezes to minimize Android RAM footprint)
const memoryCache = new Map<string, CacheEntry<any>>();
let dbPromise: Promise<IDBDatabase | null> | null = null;
let memoryLifecycleAttached = false;

function setBoundedMemoryEntry<T>(key: string, entry: CacheEntry<T>): void {
  if (typeof document !== 'undefined' && document.hidden) return;
  if (memoryCache.has(key)) {
    memoryCache.delete(key);
  }
  memoryCache.set(key, entry);
  while (memoryCache.size > MAX_MEMORY_CACHE_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey === undefined) break;
    memoryCache.delete(oldestKey);
  }
}

function attachMemoryLifecycleListeners(): void {
  if (memoryLifecycleAttached || typeof document === 'undefined') return;
  memoryLifecycleAttached = true;

  const trim = () => {
    memoryCache.clear();
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      trim();
    }
  });
  document.addEventListener('freeze', trim);
}

attachMemoryLifecycleListeners();

function openDatabase(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !window.indexedDB) {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const request = window.indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        } else if ((event.oldVersion || 0) < 3) {
          const tx = (event.target as IDBOpenDBRequest).transaction;
          const store = tx?.objectStore(STORE_NAME);
          if (store) {
            const cursorReq = store.openCursor();
            cursorReq.onsuccess = (ev) => {
              const cursor = (ev.target as IDBRequest<IDBCursorWithValue | null>).result;
              if (!cursor) return;
              if (String(cursor.key) !== 'engine_settings') {
                cursor.delete();
              }
              cursor.continue();
            };
          }
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });

  return dbPromise;
}

async function getFromStore<T>(key: string): Promise<CacheEntry<T> | null> {
  const mem = memoryCache.get(key);
  if (mem) {
    // Refresh LRU recency
    memoryCache.delete(key);
    memoryCache.set(key, mem);
    return mem as CacheEntry<T>;
  }

  const db = await openDatabase();
  if (!db) return null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(key);

      req.onsuccess = () => {
        const result = req.result as CacheEntry<T> | undefined;
        if (result && result.data !== undefined) {
          setBoundedMemoryEntry(key, result);
          resolve(result);
        } else {
          resolve(null);
        }
      };

      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function setToStore<T>(key: string, data: T, etag?: string): Promise<void> {
  const entry: CacheEntry<T> = {
    data,
    etag,
    timestamp: Date.now(),
  };

  setBoundedMemoryEntry(key, entry);

  const db = await openDatabase();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(entry, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function removeFromStore(key: string): Promise<void> {
  memoryCache.delete(key);
  const db = await openDatabase();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export class ClientCache {
  public static trimMemoryCache(): void {
    memoryCache.clear();
  }

  public static async getEntry<T>(key: string): Promise<CacheEntry<T> | null> {
    try {
      return await getFromStore<T>(key);
    } catch {
      return null;
    }
  }

  public static async setEntry<T>(key: string, data: T, etag?: string): Promise<void> {
    try {
      await setToStore<T>(key, data, etag);
    } catch {}
  }

  public static async removeEntry(key: string): Promise<void> {
    try {
      await removeFromStore(key);
    } catch {}
  }

  public static async getCachedQueryResponse(key: string): Promise<CacheEntry<FixturesQueryResponse> | null> {
    return this.getEntry<FixturesQueryResponse>(key);
  }

  public static async setCachedQueryResponse(key: string, data: FixturesQueryResponse, etag?: string): Promise<void> {
    await this.setEntry<FixturesQueryResponse>(key, data, etag);
  }

  public static async getCachedFullUpcomingSnapshot(): Promise<CacheEntry<FixturesQueryResponse> | null> {
    return this.getEntry<FixturesQueryResponse>('full_upcoming_snapshot_v1');
  }

  public static async setCachedFullUpcomingSnapshot(data: FixturesQueryResponse, etag?: string): Promise<void> {
    await this.setEntry<FixturesQueryResponse>('full_upcoming_snapshot_v1', data, etag);
  }

  public static async getCachedFeaturedTips(): Promise<CacheEntry<FeaturedTipsResponse> | null> {
    return this.getEntry<FeaturedTipsResponse>('featured_tips_v4');
  }

  public static async setCachedFeaturedTips(data: FeaturedTipsResponse, etag?: string): Promise<void> {
    await this.setEntry<FeaturedTipsResponse>('featured_tips_v4', data, etag);
  }

  public static async getCachedLiveFixtures(key: string): Promise<CacheEntry<LiveFixturesResponse> | null> {
    return this.getEntry<LiveFixturesResponse>(key);
  }

  public static async setCachedLiveFixtures(key: string, data: LiveFixturesResponse, etag?: string): Promise<void> {
    await this.setEntry<LiveFixturesResponse>(key, data, etag);
  }

  public static async getCachedLiveScores(): Promise<CacheEntry<LiveScore[]> | null> {
    return this.getEntry<LiveScore[]>('live_scores');
  }

  public static async setCachedLiveScores(data: LiveScore[], etag?: string): Promise<void> {
    await this.setEntry<LiveScore[]>('live_scores', data, etag);
  }

  public static async getCachedLeagues(): Promise<CacheEntry<LeagueOptionDTO[]> | null> {
    return this.getEntry<LeagueOptionDTO[]>('leagues_catalog');
  }

  public static async setCachedLeagues(data: LeagueOptionDTO[], etag?: string): Promise<void> {
    await this.setEntry<LeagueOptionDTO[]>('leagues_catalog', data, etag);
  }

  public static async getCachedLeaguePerformanceRankings(): Promise<CacheEntry<LeaguePerformanceRankingsResponse> | null> {
    return this.getEntry<LeaguePerformanceRankingsResponse>('league_performance_rankings_v1');
  }

  public static async setCachedLeaguePerformanceRankings(
    data: LeaguePerformanceRankingsResponse,
    etag?: string
  ): Promise<void> {
    await this.setEntry<LeaguePerformanceRankingsResponse>('league_performance_rankings_v1', data, etag);
  }

  public static async getCachedFeaturedTipsEvaluation(): Promise<CacheEntry<FeaturedTipsEvaluationResponse> | null> {
    return this.getEntry<FeaturedTipsEvaluationResponse>('eval_featured_tips_v1');
  }

  public static async setCachedFeaturedTipsEvaluation(
    data: FeaturedTipsEvaluationResponse,
    etag?: string
  ): Promise<void> {
    await this.setEntry<FeaturedTipsEvaluationResponse>('eval_featured_tips_v1', data, etag);
  }

  public static async getCachedValueEdgeEvaluation(): Promise<CacheEntry<ValueEdgeEvaluationResponse> | null> {
    return this.getEntry<ValueEdgeEvaluationResponse>('eval_value_edge_v1');
  }

  public static async setCachedValueEdgeEvaluation(
    data: ValueEdgeEvaluationResponse,
    etag?: string
  ): Promise<void> {
    await this.setEntry<ValueEdgeEvaluationResponse>('eval_value_edge_v1', data, etag);
  }

  public static async getCachedImportedEvaluation<T = any>(): Promise<CacheEntry<T> | null> {
    return this.getEntry<T>('eval_imported_v1');
  }

  public static async setCachedImportedEvaluation<T = any>(data: T): Promise<void> {
    await this.setEntry<T>('eval_imported_v1', data);
  }

  public static async clearCachedImportedEvaluation(): Promise<void> {
    await this.removeEntry('eval_imported_v1');
  }

  public static async getCachedSettings(): Promise<EngineSettings | null> {
    try {
      const entry = await getFromStore<EngineSettings>('engine_settings');
      return entry?.data || null;
    } catch {
      return null;
    }
  }

  public static async setCachedSettings(settings: EngineSettings): Promise<void> {
    try {
      await setToStore<EngineSettings>('engine_settings', settings);
    } catch {}
  }

  public static async getCachedCalibrationStats<T = any>(): Promise<CacheEntry<T> | null> {
    return this.getEntry<T>('calibration_stats_v1');
  }

  public static async setCachedCalibrationStats<T = any>(data: T, etag?: string): Promise<void> {
    await this.setEntry<T>('calibration_stats_v1', data, etag);
  }

  public static async invalidateLeaguesCache(): Promise<void> {
    await this.removeEntry('leagues_catalog');
    await this.removeEntry('league_performance_rankings_v1');
  }

  public static async invalidateFixturesCaches(): Promise<void> {
    await this.removeEntry('full_upcoming_snapshot_v1');
    await this.clearDynamicData();
  }

  public static async clearDynamicData(): Promise<void> {
    const keepKeys = new Set([
      'engine_settings',
      'leagues_catalog',
      'league_performance_rankings_v1',
      'full_upcoming_snapshot_v1',
      'eval_imported_v1',
    ]);
    for (const key of Array.from(memoryCache.keys())) {
      if (!keepKeys.has(key)) {
        memoryCache.delete(key);
      }
    }
    const db = await openDatabase();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const req = store.openCursor();
        req.onsuccess = (event) => {
          const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;
          if (!cursor) return;
          if (!keepKeys.has(String(cursor.key))) {
            cursor.delete();
          }
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  public static async clearAll(): Promise<void> {
    memoryCache.clear();
    const db = await openDatabase();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        store.clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}
