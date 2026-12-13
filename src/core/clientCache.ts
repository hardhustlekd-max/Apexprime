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

/**
 * Disabled browser localdb data loading and saving per user request ("database or disk is full" fix).
 * All methods act as no-ops or return null/empty.
 */
export class ClientCache {
  public static trimMemoryCache(): void {}

  public static async getEntry<T>(_key: string): Promise<CacheEntry<T> | null> {
    return null;
  }

  public static async setEntry<T>(_key: string, _data: T, _etag?: string): Promise<void> {}

  public static async removeEntry(_key: string): Promise<void> {}

  public static async getCachedQueryResponse(_key: string): Promise<CacheEntry<FixturesQueryResponse> | null> {
    return null;
  }

  public static async setCachedQueryResponse(_key: string, _data: FixturesQueryResponse, _etag?: string): Promise<void> {}

  public static async getCachedFullUpcomingSnapshot(): Promise<CacheEntry<FixturesQueryResponse> | null> {
    return null;
  }

  public static async setCachedFullUpcomingSnapshot(_data: FixturesQueryResponse, _etag?: string): Promise<void> {}

  public static async getCachedFeaturedTips(): Promise<CacheEntry<FeaturedTipsResponse> | null> {
    return null;
  }

  public static async setCachedFeaturedTips(_data: FeaturedTipsResponse, _etag?: string): Promise<void> {}

  public static async getCachedLiveFixtures(_key: string): Promise<CacheEntry<LiveFixturesResponse> | null> {
    return null;
  }

  public static async setCachedLiveFixtures(_key: string, _data: LiveFixturesResponse, _etag?: string): Promise<void> {}

  public static async getCachedLiveScores(): Promise<CacheEntry<LiveScore[]> | null> {
    return null;
  }

  public static async setCachedLiveScores(_data: LiveScore[], _etag?: string): Promise<void> {}

  public static async getCachedLeagues(): Promise<CacheEntry<LeagueOptionDTO[]> | null> {
    return null;
  }

  public static async setCachedLeagues(_data: LeagueOptionDTO[], _etag?: string): Promise<void> {}

  public static async getCachedLeaguePerformanceRankings(): Promise<CacheEntry<LeaguePerformanceRankingsResponse> | null> {
    return null;
  }

  public static async setCachedLeaguePerformanceRankings(
    _data: LeaguePerformanceRankingsResponse,
    _etag?: string
  ): Promise<void> {}

  public static async getCachedFeaturedTipsEvaluation(): Promise<CacheEntry<FeaturedTipsEvaluationResponse> | null> {
    return null;
  }

  public static async setCachedFeaturedTipsEvaluation(
    _data: FeaturedTipsEvaluationResponse,
    _etag?: string
  ): Promise<void> {}

  public static async getCachedValueEdgeEvaluation(): Promise<CacheEntry<ValueEdgeEvaluationResponse> | null> {
    return null;
  }

  public static async setCachedValueEdgeEvaluation(
    _data: ValueEdgeEvaluationResponse,
    _etag?: string
  ): Promise<void> {}

  public static async getCachedImportedEvaluation<T = any>(): Promise<CacheEntry<T> | null> {
    return null;
  }

  public static async setCachedImportedEvaluation<T = any>(_data: T): Promise<void> {}

  public static async clearCachedImportedEvaluation(): Promise<void> {}

  public static async getCachedSettings(): Promise<EngineSettings | null> {
    return null;
  }

  public static async setCachedSettings(_settings: EngineSettings): Promise<void> {}

  public static async getCachedCalibrationStats<T = any>(): Promise<CacheEntry<T> | null> {
    return null;
  }

  public static async setCachedCalibrationStats<T = any>(_data: T, _etag?: string): Promise<void> {}

  public static async invalidateLeaguesCache(): Promise<void> {}

  public static async invalidateFixturesCaches(): Promise<void> {}

  public static async clearDynamicData(): Promise<void> {}

  public static async clearAll(): Promise<void> {
    await wipeAllBrowserIndexedDbs().catch(() => {});
  }
}
