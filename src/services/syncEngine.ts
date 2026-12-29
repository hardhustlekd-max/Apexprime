import { useEffect, useState } from 'react';
import {
  hasIndexedDbSupport,
  localDb,
  SyncAction,
  SyncOutboxItem,
  SyncTableName,
} from '../core/localDb.js';
import { buildClientAuthHeaders } from '../lib/authClient.js';
import { EngineSettings, FavoriteLeagueEntry, LeagueStandingTable, SlipBet } from '../core/types.js';

export type SyncStatusState = 'synced' | 'syncing' | 'offline';

export interface SyncStatusSnapshot {
  status: SyncStatusState;
  pendingCount: number;
  lastSyncedAt: number | null;
}

const META_LAST_SYNC_TS = 'last_sync_timestamp';
const META_LAST_SYNC_WALL_TIME = 'last_synced_at';
const SYNC_PULL_DEBOUNCE_MS = 1200;
const SYNC_PUSH_DEBOUNCE_MS = 250;
const SYNC_REQUEST_TIMEOUT_MS = 20_000;
const MAX_OUTBOX_ATTEMPTS = 8;

type SyncListener = (snapshot: SyncStatusSnapshot) => void;

const listeners = new Set<SyncListener>();
let currentSnapshot: SyncStatusSnapshot = {
  status: typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'synced',
  pendingCount: 0,
  lastSyncedAt: null,
};

let initialized = false;
let serverReadyFlag = true;
let isSyncing = false;
let inFlightSync: Promise<void> | null = null;
let pendingFlushAfterCurrent = false;
let activeSyncController: AbortController | null = null;
let pullTimer: ReturnType<typeof setTimeout> | null = null;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let lastPullCompletedAt = 0;

let onlineHandler: (() => void) | null = null;
let offlineHandler: (() => void) | null = null;
let visibilityHandler: (() => void) | null = null;

function emitStatus(partial: Partial<SyncStatusSnapshot>): void {
  currentSnapshot = {
    ...currentSnapshot,
    ...partial,
  };
  for (const listener of listeners) {
    try {
      listener(currentSnapshot);
    } catch {}
  }
}

function notifyTablesUpdated(tables: SyncTableName[]): void {
  if (typeof window === 'undefined' || tables.length === 0) return;
  try {
    window.dispatchEvent(new CustomEvent('dexie-sync-updated', { detail: { tables } }));
  } catch {}
}

export function getSyncStatusSnapshot(): SyncStatusSnapshot {
  return currentSnapshot;
}

export function isSyncMutexLocked(): boolean {
  return isSyncing;
}

export function subscribeSyncStatus(listener: SyncListener): () => void {
  listeners.add(listener);
  listener(currentSnapshot);
  return () => {
    listeners.delete(listener);
  };
}

export function useSyncStatus(): SyncStatusSnapshot {
  const [snapshot, setSnapshot] = useState<SyncStatusSnapshot>(() => currentSnapshot);
  useEffect(() => subscribeSyncStatus(setSnapshot), []);
  return snapshot;
}

export function setSyncServerReady(ready: boolean): void {
  const wasReady = serverReadyFlag;
  serverReadyFlag = ready;
  if (ready && !wasReady && isBrowserOnline()) {
    void flushAndSync({ force: true });
  }
}

function isBrowserOnline(): boolean {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

async function refreshPendingCount(): Promise<number> {
  if (!hasIndexedDbSupport()) return 0;
  try {
    const count = await localDb.sync_outbox.count();
    emitStatus({ pendingCount: count });
    return count;
  } catch {
    return 0;
  }
}

async function getLastSyncTimestamp(): Promise<number> {
  if (!hasIndexedDbSupport()) return 0;
  try {
    const rec = await localDb.sync_meta.get(META_LAST_SYNC_TS);
    const num = Number(rec?.value ?? 0);
    return Number.isFinite(num) && num >= 0 ? num : 0;
  } catch {
    return 0;
  }
}

async function setLastSyncTimestamp(ts: number): Promise<void> {
  if (!hasIndexedDbSupport()) return;
  const now = Date.now();
  try {
    await localDb.sync_meta.bulkPut([
      { key: META_LAST_SYNC_TS, value: ts },
      { key: META_LAST_SYNC_WALL_TIME, value: now },
    ]);
    emitStatus({ lastSyncedAt: now });
  } catch {}
}

function getRecordId(table: SyncTableName, row: Record<string, any>): string {
  switch (table) {
    case 'app_settings':
      return String(row.key || '');
    case 'user_preferences':
      return String(row.userId || row.user_id || '');
    case 'league_standings':
      return String(row.leagueCode || row.league_code || '');
    case 'league_performance_rankings':
      return String(row.leagueKey || row.league_key || '');
    default:
      return String(row.id || '');
  }
}

function getDexieTable(table: SyncTableName) {
  switch (table) {
    case 'bets':
      return localDb.bets;
    case 'app_settings':
      return localDb.app_settings;
    case 'user_preferences':
      return localDb.user_preferences;
    case 'featured_tip_legs':
      return localDb.featured_tip_legs;
    case 'featured_accumulators':
      return localDb.featured_accumulators;
    case 'league_standings':
      return localDb.league_standings;
    case 'league_performance_rankings':
      return localDb.league_performance_rankings;
  }
}

async function getPendingOutboxKeys(): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (!hasIndexedDbSupport()) return map;
  try {
    const items = await localDb.sync_outbox.toArray();
    for (const item of items) {
      const key = `${item.table}::${item.recordId}`;
      const prev = map.get(key) ?? -1;
      if (item.timestamp >= prev) {
        map.set(key, item.timestamp);
      }
    }
  } catch {}
  return map;
}

async function applyAuthoritativeRows(
  table: SyncTableName,
  rows: Record<string, any>[],
  pendingKeys?: Map<string, number>
): Promise<boolean> {
  if (!hasIndexedDbSupport() || !Array.isArray(rows) || rows.length === 0) return false;

  const targetTable = getDexieTable(table) as any;
  const toPut: any[] = [];
  const toDelete: string[] = [];

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const recordId = getRecordId(table, row);
    if (!recordId) continue;

    // Never let a stale pull overwrite an uncommitted local outbox mutation
    if (pendingKeys) {
      const pendingTs = pendingKeys.get(`${table}::${recordId}`);
      const rowTs = Math.max(Number(row.updated_at || 0), Number(row.deleted_at || 0));
      if (pendingTs !== undefined && pendingTs > rowTs) {
        continue;
      }
    }

    if (row.deleted_at !== null && row.deleted_at !== undefined) {
      toDelete.push(recordId);
    } else {
      toPut.push(row);
    }
  }

  if (toPut.length > 0) {
    await targetTable.bulkPut(toPut);
  }
  if (toDelete.length > 0) {
    await targetTable.bulkDelete(toDelete);
  }
  return toPut.length > 0 || toDelete.length > 0;
}

function createTimedSyncSignal(externalSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const prevController = activeSyncController;
  if (prevController && prevController !== controller) {
    // Only one active network step at a time inside the mutex
  }
  activeSyncController = controller;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => controller.abort(), SYNC_REQUEST_TIMEOUT_MS);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      if (activeSyncController === controller) {
        activeSyncController = null;
      }
    },
  };
}

/**
 * Internal outbox push routine (always invoked inside inFlightSync mutex).
 */
async function runPushOutboxInternal(signal?: AbortSignal): Promise<boolean> {
  if (!hasIndexedDbSupport()) return true;
  if (!isBrowserOnline()) {
    emitStatus({ status: 'offline' });
    return false;
  }
  if (!serverReadyFlag || signal?.aborted) return false;

  const queued = await localDb.sync_outbox.orderBy('id').toArray();
  emitStatus({ pendingCount: queued.length });
  if (queued.length === 0) return true;

  emitStatus({ status: 'syncing' });
  const reqCtrl = createTimedSyncSignal(signal);
  try {
    const res = await fetch('/api/sync', {
      method: 'POST',
      headers: buildClientAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      signal: reqCtrl.signal,
      body: JSON.stringify({
        mutations: queued.map((item) => ({
          id: item.id,
          table: item.table,
          action: item.action,
          payload: item.payload,
          clientTimestamp: item.timestamp,
        })),
      }),
    });

    if (!res.ok) {
      if (res.status === 0 || res.status >= 500) {
        emitStatus({ status: 'offline' });
      } else {
        emitStatus({ status: isBrowserOnline() ? 'synced' : 'offline' });
      }
      return false;
    }

    const data = await res.json();
    if (!data?.success) {
      emitStatus({ status: isBrowserOnline() ? 'synced' : 'offline' });
      return false;
    }

    const ackedIds: number[] = [];
    const retryUpdates: SyncOutboxItem[] = [];
    const skippedReasons = new Map<string, string>();
    for (const sk of Array.isArray(data.skipped) ? data.skipped : []) {
      if (sk?.mutationId !== undefined) {
        skippedReasons.set(String(sk.mutationId), String(sk.reason || ''));
      }
    }

    for (const item of queued) {
      if (item.id === undefined) continue;
      const reason = skippedReasons.get(String(item.id));
      // Keep sqlite_disabled mutations queued up to MAX_OUTBOX_ATTEMPTS so they replay cleanly
      if (reason === 'sqlite_disabled' && (item.attempts || 0) < MAX_OUTBOX_ATTEMPTS) {
        retryUpdates.push({ ...item, attempts: (item.attempts || 0) + 1 });
        continue;
      }
      ackedIds.push(item.id);
    }

    if (ackedIds.length > 0) {
      await localDb.sync_outbox.bulkDelete(ackedIds);
    }
    if (retryUpdates.length > 0) {
      await localDb.sync_outbox.bulkPut(retryUpdates);
    }

    // Reconcile authoritative server records (handles LWW losers & timestamps)
    const remainingPending = await getPendingOutboxKeys();
    const serverRecords = data.records || {};
    const changedTables: SyncTableName[] = [];
    for (const table of Object.keys(serverRecords) as SyncTableName[]) {
      const rows = serverRecords[table];
      if (Array.isArray(rows) && rows.length > 0) {
        const applied = await applyAuthoritativeRows(table, rows, remainingPending);
        if (applied) changedTables.push(table);
      }
    }

    const remainingCount = await refreshPendingCount();
    emitStatus({
      status: isBrowserOnline() ? 'synced' : 'offline',
      pendingCount: remainingCount,
    });
    if (changedTables.length > 0) {
      notifyTablesUpdated(changedTables);
    }
    return true;
  } catch (err: any) {
    if (err?.name !== 'AbortError') {
      emitStatus({ status: isBrowserOnline() ? 'synced' : 'offline' });
    }
    return false;
  } finally {
    reqCtrl.cleanup();
  }
}

/**
 * Internal delta-pull routine (always invoked inside inFlightSync mutex).
 */
async function runPullSyncInternal(options?: { force?: boolean; signal?: AbortSignal }): Promise<boolean> {
  if (!hasIndexedDbSupport()) return false;
  if (!isBrowserOnline()) {
    emitStatus({ status: 'offline' });
    return false;
  }
  if (!serverReadyFlag || options?.signal?.aborted) return false;
  if (!options?.force && Date.now() - lastPullCompletedAt < 800) {
    return true;
  }

  emitStatus({ status: 'syncing' });
  const reqCtrl = createTimedSyncSignal(options?.signal);
  try {
    const since = await getLastSyncTimestamp();
    const res = await fetch(`/api/sync?since=${encodeURIComponent(String(since))}`, {
      method: 'GET',
      credentials: 'include',
      headers: buildClientAuthHeaders({ Accept: 'application/json' }),
      cache: 'no-store',
      signal: reqCtrl.signal,
    });

    if (!res.ok) {
      if (res.status >= 500) {
        emitStatus({ status: 'offline' });
      } else {
        emitStatus({ status: isBrowserOnline() ? 'synced' : 'offline' });
      }
      return false;
    }

    const data = await res.json();
    if (!data?.success || !data.changes) {
      emitStatus({ status: isBrowserOnline() ? 'synced' : 'offline' });
      return false;
    }

    const pendingKeys = await getPendingOutboxKeys();
    const tables = Object.keys(data.changes) as SyncTableName[];
    const changedTables: SyncTableName[] = [];

    await localDb.transaction(
      'rw',
      [
        localDb.bets,
        localDb.app_settings,
        localDb.user_preferences,
        localDb.featured_tip_legs,
        localDb.featured_accumulators,
        localDb.league_standings,
        localDb.league_performance_rankings,
      ],
      async () => {
        for (const table of tables) {
          const rows = data.changes[table];
          if (Array.isArray(rows) && rows.length > 0) {
            const changed = await applyAuthoritativeRows(table, rows, pendingKeys);
            if (changed) changedTables.push(table);
          }
        }
      }
    );

    if (typeof data.serverTimestamp === 'number' && Number.isFinite(data.serverTimestamp)) {
      await setLastSyncTimestamp(data.serverTimestamp);
    }
    lastPullCompletedAt = Date.now();
    await refreshPendingCount();
    emitStatus({ status: isBrowserOnline() ? 'synced' : 'offline' });
    if (changedTables.length > 0) {
      notifyTablesUpdated(changedTables);
    }
    return true;
  } catch (err: any) {
    if (err?.name !== 'AbortError') {
      emitStatus({ status: isBrowserOnline() ? 'synced' : 'offline' });
    }
    return false;
  } finally {
    reqCtrl.cleanup();
  }
}

export async function pushOutbox(signal?: AbortSignal): Promise<boolean> {
  if (!hasIndexedDbSupport()) return true;
  if (!isBrowserOnline()) {
    emitStatus({ status: 'offline' });
    return false;
  }
  if (!serverReadyFlag) return false;
  if (inFlightSync) {
    await inFlightSync;
    return true;
  }

  let ok = false;
  isSyncing = true;
  inFlightSync = (async () => {
    ok = await runPushOutboxInternal(signal);
  })().finally(() => {
    isSyncing = false;
    inFlightSync = null;
  });
  await inFlightSync;
  return ok;
}

/**
 * Pulls delta changes from GET /api/sync?since=<last_sync_timestamp>
 * inside the shared concurrency mutex so pull and push never overlap.
 */
export async function pullSync(options?: { force?: boolean; signal?: AbortSignal }): Promise<boolean> {
  if (!hasIndexedDbSupport()) return false;
  if (!isBrowserOnline()) {
    emitStatus({ status: 'offline' });
    return false;
  }
  if (!serverReadyFlag) return false;

  if (inFlightSync) {
    await inFlightSync;
    if (!options?.force) return true;
  }

  let ok = false;
  isSyncing = true;
  inFlightSync = (async () => {
    ok = await runPullSyncInternal(options);
  })().finally(() => {
    isSyncing = false;
    inFlightSync = null;
  });
  await inFlightSync;
  return ok;
}

/**
 * Atomically serializes outbox push followed by delta pull so local writes
 * always win against server deltas on reconnect.
 */
export async function flushAndSync(options?: { force?: boolean; signal?: AbortSignal }): Promise<void> {
  if (!hasIndexedDbSupport()) return;
  if (!isBrowserOnline()) {
    emitStatus({ status: 'offline' });
    return;
  }
  if (!serverReadyFlag) return;

  if (inFlightSync) {
    if (options?.force) {
      pendingFlushAfterCurrent = true;
    }
    return inFlightSync;
  }

  isSyncing = true;
  inFlightSync = (async () => {
    try {
      do {
        pendingFlushAfterCurrent = false;
        await runPushOutboxInternal(options?.signal);
        if (options?.signal?.aborted) break;
        await runPullSyncInternal(options);
      } while (pendingFlushAfterCurrent && isBrowserOnline() && serverReadyFlag && !options?.signal?.aborted);
    } finally {
      pendingFlushAfterCurrent = false;
      isSyncing = false;
      inFlightSync = null;
    }
  })();

  return inFlightSync;
}

export function schedulePullSync(delayMs = SYNC_PULL_DEBOUNCE_MS): void {
  if (!hasIndexedDbSupport()) return;
  if (pullTimer) clearTimeout(pullTimer);
  pullTimer = setTimeout(() => {
    pullTimer = null;
    void pullSync();
  }, delayMs);
}

function schedulePushFlush(delayMs = SYNC_PUSH_DEBOUNCE_MS): void {
  if (!hasIndexedDbSupport()) return;
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushTimer = null;
    void flushAndSync({ force: true });
  }, delayMs);
}

/**
 * Optimistically applies a mutation to IndexedDB immediately, appends it to
 * sync_outbox, and schedules background flushing when online.
 */
export async function queueMutation(
  table: SyncTableName,
  recordId: string,
  action: SyncAction,
  payload: Record<string, any>,
  clientTimestamp: number = Date.now()
): Promise<void> {
  if (!hasIndexedDbSupport()) return;

  const targetTable = getDexieTable(table) as any;
  const outboxEntry: SyncOutboxItem = {
    table,
    recordId,
    action,
    payload,
    timestamp: clientTimestamp,
    attempts: 0,
  };

  await localDb.transaction('rw', [targetTable, localDb.sync_outbox], async () => {
    if (action === 'delete') {
      await targetTable.delete(recordId);
    } else {
      await targetTable.put({
        ...payload,
        updated_at: clientTimestamp,
        deleted_at: null,
      });
    }
    await localDb.sync_outbox.add(outboxEntry);
  });

  await refreshPendingCount();

  if (isBrowserOnline() && serverReadyFlag) {
    schedulePushFlush();
  } else if (!isBrowserOnline()) {
    emitStatus({ status: 'offline' });
  }
}

/**
 * Convenience helpers for instant offline-first UI reads & optimistic writes.
 */
export async function getLocalBets(): Promise<SlipBet[]> {
  if (!hasIndexedDbSupport()) return [];
  try {
    const rows = await localDb.bets.toArray();
    return rows
      .filter((r) => r.deleted_at === null || r.deleted_at === undefined)
      .sort((a, b) => String(b.placedAt || '').localeCompare(String(a.placedAt || '')));
  } catch {
    return [];
  }
}

export async function cacheBetsSnapshot(bets: SlipBet[]): Promise<void> {
  if (!hasIndexedDbSupport() || !Array.isArray(bets)) return;
  try {
    const pendingKeys = await getPendingOutboxKeys();
    const now = Date.now();
    const rows = bets.map((b) => ({
      ...b,
      updated_at: (b as any).updated_at || now,
      deleted_at: null,
    }));
    await applyAuthoritativeRows('bets', rows, pendingKeys);
  } catch {}
}

export async function getLocalEngineSettings(): Promise<EngineSettings | null> {
  if (!hasIndexedDbSupport()) return null;
  try {
    const row = await localDb.app_settings.get('engine_settings');
    if (!row || (row.deleted_at !== null && row.deleted_at !== undefined)) return null;
    return row.value && typeof row.value === 'object' ? (row.value as EngineSettings) : null;
  } catch {
    return null;
  }
}

export async function cacheEngineSettingsSnapshot(settings: EngineSettings): Promise<void> {
  if (!hasIndexedDbSupport() || !settings) return;
  try {
    const pendingKeys = await getPendingOutboxKeys();
    await applyAuthoritativeRows(
      'app_settings',
      [
        {
          key: 'engine_settings',
          value: settings,
          updated_at: Date.now(),
          deleted_at: null,
        },
      ],
      pendingKeys
    );
  } catch {}
}

export async function getLocalUserPreferences(userId: string): Promise<{
  colorTheme?: string;
  favoriteLeagues?: FavoriteLeagueEntry[];
} | null> {
  if (!hasIndexedDbSupport() || !userId) return null;
  try {
    const row = await localDb.user_preferences.get(userId);
    if (!row || (row.deleted_at !== null && row.deleted_at !== undefined)) return null;
    return {
      colorTheme: row.colorTheme,
      favoriteLeagues: row.favoriteLeagues,
    };
  } catch {
    return null;
  }
}

export async function getLocalLeagueStandings(leagueCode: string): Promise<LeagueStandingTable | null> {
  if (!hasIndexedDbSupport() || !leagueCode) return null;
  try {
    const row = await localDb.league_standings.get(leagueCode);
    if (!row || (row.deleted_at !== null && row.deleted_at !== undefined)) return null;
    return row;
  } catch {
    return null;
  }
}

export function cleanupSyncEngine(): void {
  if (typeof window === 'undefined') return;
  if (pullTimer) {
    clearTimeout(pullTimer);
    pullTimer = null;
  }
  if (pushTimer) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
  activeSyncController?.abort();
  activeSyncController = null;
  if (onlineHandler) {
    window.removeEventListener('online', onlineHandler);
    onlineHandler = null;
  }
  if (offlineHandler) {
    window.removeEventListener('offline', offlineHandler);
    offlineHandler = null;
  }
  if (visibilityHandler) {
    document.removeEventListener('visibilitychange', visibilityHandler);
    visibilityHandler = null;
  }
  initialized = false;
}

/**
 * Registers browser online/offline and visibility listeners to keep Dexie
 * synchronized and auto-retry queued outbox mutations whenever connectivity returns.
 * Returns a cleanup callback for safe unmount teardown.
 */
export function initSyncEngine(): () => void {
  if (typeof window === 'undefined') return () => {};
  if (initialized) return cleanupSyncEngine;
  initialized = true;

  void (async () => {
    try {
      const [metaTime, count] = await Promise.all([
        hasIndexedDbSupport() ? localDb.sync_meta.get(META_LAST_SYNC_WALL_TIME) : null,
        refreshPendingCount(),
      ]);
      const wallTs = Number(metaTime?.value ?? 0);
      emitStatus({
        status: isBrowserOnline() ? 'synced' : 'offline',
        pendingCount: count,
        lastSyncedAt: Number.isFinite(wallTs) && wallTs > 0 ? wallTs : null,
      });
      if (isBrowserOnline() && serverReadyFlag) {
        await flushAndSync({ force: true });
      }
    } catch {}
  })();

  onlineHandler = () => {
    emitStatus({ status: 'syncing' });
    if (serverReadyFlag) {
      void flushAndSync({ force: true });
    }
  };
  offlineHandler = () => {
    activeSyncController?.abort();
    emitStatus({ status: 'offline' });
  };
  visibilityHandler = () => {
    if (document.visibilityState === 'visible' && isBrowserOnline() && serverReadyFlag) {
      void flushAndSync();
    }
  };

  window.addEventListener('online', onlineHandler);
  window.addEventListener('offline', offlineHandler);
  document.addEventListener('visibilitychange', visibilityHandler);

  return cleanupSyncEngine;
}
