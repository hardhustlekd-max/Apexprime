/**
 * dataCache — the one policy layer between views and EngineService
 * (UI caching plan §2.1, Phase 2). No new dependency.
 *
 * Rule per key: fresh → return cached, NO network request at all.
 * stale → return cached immediately, revalidate once in the background
 * (deduped per key). expired / no entry → fetch.
 *
 * The layer never stores data itself: RAM/session storage stays in
 * ClientCache (bounded LRU + ≤3 session slots per type). This module only
 * decides, dedups, and measures.
 */
import { CacheEntry, CACHE_POLICIES, getCacheStatus, CacheStatus } from './clientCache.js';

export type { CacheStatus };

export interface CachedResult<T> {
  data: T | null;
  status: CacheStatus;
  ageMs: number;
  updatedAt: number | null;
}

export function statusOf<T>(entry: CacheEntry<T> | null | undefined, policyKey: string): CachedResult<T> {
  const status = getCacheStatus(entry, policyKey);
  return {
    data: entry?.data ?? null,
    status,
    ageMs: entry ? Date.now() - entry.timestamp : Number.POSITIVE_INFINITY,
    updatedAt: entry?.timestamp ?? null,
  };
}

export function policyFor(policyKey: string): { freshMs: number; staleMs: number } {
  return CACHE_POLICIES[policyKey] || CACHE_POLICIES.fixtures;
}

/** In-flight background revalidations, one per key. */
const inFlight = new Map<string, Promise<unknown>>();

export function revalidateInBackground<T>(
  key: string,
  fetcher: () => Promise<T>,
  onDone?: (data: T) => void
): void {
  if (inFlight.has(key)) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  const p = (async () => {
    try {
      const data = await fetcher();
      onDone?.(data);
      return data;
    } catch {
      return undefined;
    }
  })();
  inFlight.set(key, p);
  void p.finally(() => {
    if (inFlight.get(key) === p) inFlight.delete(key);
  });
}

export function isRevalidating(key: string): boolean {
  return inFlight.has(key);
}

/** Measurement (§6.4): requests / cache hits per key, logged on tab switch. */
const counters = new Map<string, { hits: number; misses: number; background: number }>();

export function recordCacheHit(key: string): void {
  const c = counters.get(key) || { hits: 0, misses: 0, background: 0 };
  c.hits += 1;
  counters.set(key, c);
}

export function recordCacheMiss(key: string): void {
  const c = counters.get(key) || { hits: 0, misses: 0, background: 0 };
  c.misses += 1;
  counters.set(key, c);
}

export function recordBackgroundRefresh(key: string): void {
  const c = counters.get(key) || { hits: 0, misses: 0, background: 0 };
  c.background += 1;
  counters.set(key, c);
}

export function logTabSwitch(from: string, to: string): void {
  let hits = 0;
  let misses = 0;
  let background = 0;
  for (const c of counters.values()) {
    hits += c.hits;
    misses += c.misses;
    background += c.background;
  }
  const total = hits + misses;
  const hitRate = total > 0 ? Math.round((hits / total) * 100) : 0;
  console.log(
    `[Perf] tab-switch ${from}→${to} cache hits=${hits} misses=${misses} background=${background} hitRate=${hitRate}%`
  );
}
