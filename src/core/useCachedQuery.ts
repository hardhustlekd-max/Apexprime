/**
 * useCachedQuery — React hook over ClientCache + dataCache policy
 * (UI caching plan §2.1, Phase 2).
 *
 * - Fresh entry: paint it, make NO request.
 * - Stale entry: paint it immediately, revalidate once in the background.
 * - No entry / expired: fetch; spinner only while there is nothing to show
 *   (the caller checks `data === null && isLoading`).
 * - Deduped per key, aborted on key change / unmount.
 */
import { useEffect, useRef, useState } from 'react';
import { ClientCache, CacheEntry } from './clientCache.js';
import {
  statusOf,
  revalidateInBackground,
  recordCacheHit,
  recordCacheMiss,
  recordBackgroundRefresh,
  CacheStatus,
} from './dataCache.js';

export interface CachedQueryState<T> {
  data: T | null;
  status: CacheStatus;
  isLoading: boolean;
  isStale: boolean;
  updatedAt: number | null;
  refresh: () => void;
}

export function useCachedQuery<T>(
  key: string | null,
  policyKey: string,
  fetcher: () => Promise<T | null>,
  options?: { enabled?: boolean; getEntry?: () => CacheEntry<T> | null }
): CachedQueryState<T> {
  const enabled = options?.enabled !== false;
  const [data, setData] = useState<T | null>(null);
  const [status, setStatus] = useState<CacheStatus>('expired');
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const getEntryRef = useRef(options?.getEntry);
  getEntryRef.current = options?.getEntry;

  const refresh = () => {
    if (!key || !enabled) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setIsLoading(true);
    void fetcherRef.current()
      .then((fresh) => {
        if (controller.signal.aborted || fresh == null) return;
        setData(fresh);
        setStatus('fresh');
        setUpdatedAt(Date.now());
      })
      .catch(() => {})
      .finally(() => {
        if (abortRef.current === controller) {
          abortRef.current = null;
          setIsLoading(false);
        }
      });
  };

  useEffect(() => {
    if (!key || !enabled) return;
    abortRef.current?.abort();
    const entry = getEntryRef.current ? getEntryRef.current() : ClientCache.getEntrySync<T>(key);
    const result = statusOf(entry, policyKey);
    if (result.data != null) {
      setData(result.data);
      setStatus(result.status);
      setUpdatedAt(result.updatedAt);
    }
    if (result.status === 'fresh') {
      recordCacheHit(key);
      setIsLoading(false);
      return;
    }
    if (result.status === 'stale' && result.data != null) {
      recordCacheHit(key);
      recordBackgroundRefresh(key);
      revalidateInBackground(key, () => fetcherRef.current(), (fresh) => {
        if (fresh != null) {
          setData(fresh);
          setStatus('fresh');
          setUpdatedAt(Date.now());
        }
      });
      setIsLoading(false);
      return;
    }
    recordCacheMiss(key);
    setIsLoading(result.data == null);
    const controller = new AbortController();
    abortRef.current = controller;
    void fetcherRef.current()
      .then((fresh) => {
        if (controller.signal.aborted || fresh == null) return;
        setData(fresh);
        setStatus('fresh');
        setUpdatedAt(Date.now());
      })
      .catch(() => {})
      .finally(() => {
        if (abortRef.current === controller) {
          abortRef.current = null;
          setIsLoading(false);
        }
      });
    return () => {
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, policyKey, enabled]);

  return {
    data,
    status,
    isLoading,
    isStale: status === 'stale',
    updatedAt,
    refresh,
  };
}
