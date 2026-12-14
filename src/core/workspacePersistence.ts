import { useState, useEffect, useRef, useCallback, RefObject } from 'react';
import type { BetSelection, Fixture } from './types.js';

export const WORKSPACE_LOCAL_KEY = 'apex_workspace_state_v1';
export const WORKSPACE_SESSION_KEY = 'apex_workspace_session_v1';

export type WorkspaceTab = 'FIXTURES' | 'ACCAS' | 'STANDINGS' | 'HISTORY' | 'BETS';
export type WorkspaceScope = 'UPCOMING' | 'LIVE' | 'HISTORY';
export type WorkspaceSortBy =
  | 'DEFAULT'
  | 'PROB_DESC'
  | 'PROB_ASC'
  | 'HOME_DESC'
  | 'DRAW_DESC'
  | 'AWAY_DESC';

export interface WorkspaceRootState {
  activeTab: WorkspaceTab;
  activeScope: WorkspaceScope;
  selectedLeague: string;
  dateFilter: string;
  marketChoiceFilter: string;
  searchQuery: string;
  viewMode: 'WIREFRAME' | 'CARDS';
  sortBy: WorkspaceSortBy;
  isSettingsOpen: boolean;
  isTerminalOpen: boolean;
  isLeagueModalOpen: boolean;
  isMobileDetailOpen: boolean;
  betSelections: BetSelection[];
  selectedDetailFixture: Fixture | null;
}

export interface PersistedWorkspaceSnapshot {
  version: number;
  updatedAt: number;
  root: Partial<WorkspaceRootState>;
  components: Record<string, unknown>;
  scroll: {
    windowY: number;
    containers: Record<string, number>;
  };
}

const SNAPSHOT_VERSION = 1;

function createEmptySnapshot(): PersistedWorkspaceSnapshot {
  return {
    version: SNAPSHOT_VERSION,
    updatedAt: Date.now(),
    root: {},
    components: {},
    scroll: {
      windowY: 0,
      containers: {},
    },
  };
}

function compactFixtureForStorage(fixture: Fixture | null): Fixture | null {
  if (!fixture) return null;
  try {
    // Store lightweight fixture summary only so visibility/pagehide serialization stays sub-millisecond
    const p = fixture.prediction;
    const compactPrediction: Fixture['prediction'] = p
      ? {
          homeXG: p.homeXG,
          awayXG: p.awayXG,
          homeWinProb: p.homeWinProb,
          drawProb: p.drawProb,
          awayWinProb: p.awayWinProb,
          over15Prob: p.over15Prob,
          over25Prob: p.over25Prob,
          over35Prob: p.over35Prob,
          bttsProb: p.bttsProb,
          topCorrectScores: [],
          homeAttackStrength: p.homeAttackStrength,
          homeDefenseStrength: p.homeDefenseStrength,
          awayAttackStrength: p.awayAttackStrength,
          awayDefenseStrength: p.awayDefenseStrength,
          homeFormMultiplier: p.homeFormMultiplier,
          awayFormMultiplier: p.awayFormMultiplier,
          probabilityMatrix: [],
          ...(p.mostLikelyOutcome ? { mostLikelyOutcome: p.mostLikelyOutcome } : {}),
        }
      : undefined;

    const mo = fixture.marketOdds;
    const compactMarketOdds: Fixture['marketOdds'] = mo
      ? {
          provider: mo.provider,
          fetchedAt: mo.fetchedAt,
          homeOdds: mo.homeOdds,
          drawOdds: mo.drawOdds,
          awayOdds: mo.awayOdds,
          over25Odds: mo.over25Odds,
          under25Odds: mo.under25Odds,
          bttsYesOdds: mo.bttsYesOdds,
          bttsNoOdds: mo.bttsNoOdds,
        }
      : undefined;

    return {
      id: fixture.id,
      providerId: fixture.providerId,
      league: fixture.league,
      leagueName: fixture.leagueName,
      leagueUrl: fixture.leagueUrl,
      matchDate: fixture.matchDate,
      kickOffTime: fixture.kickOffTime,
      timestamp: fixture.timestamp,
      homeTeam: fixture.homeTeam,
      awayTeam: fixture.awayTeam,
      homeBadge: fixture.homeBadge,
      awayBadge: fixture.awayBadge,
      status: fixture.status,
      minute: fixture.minute,
      score: fixture.score,
      mostLikelyOutcome: fixture.mostLikelyOutcome,
      ...(compactMarketOdds ? { marketOdds: compactMarketOdds } : {}),
      ...(compactPrediction ? { prediction: compactPrediction } : {}),
    };
  } catch {
    return null;
  }
}

function readSnapshotFromStorage(): PersistedWorkspaceSnapshot {
  if (typeof window === 'undefined') return createEmptySnapshot();

  const tryParse = (raw: string | null): PersistedWorkspaceSnapshot | null => {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.version === SNAPSHOT_VERSION) {
        return {
          version: SNAPSHOT_VERSION,
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
          root: parsed.root && typeof parsed.root === 'object' ? parsed.root : {},
          components:
            parsed.components && typeof parsed.components === 'object' ? parsed.components : {},
          scroll: {
            windowY:
              parsed.scroll && typeof parsed.scroll.windowY === 'number' ? parsed.scroll.windowY : 0,
            containers:
              parsed.scroll?.containers && typeof parsed.scroll.containers === 'object'
                ? parsed.scroll.containers
                : {},
          },
        };
      }
    } catch {
      // Ignore malformed JSON
    }
    return null;
  };

  let sessionSnap: PersistedWorkspaceSnapshot | null = null;
  let localSnap: PersistedWorkspaceSnapshot | null = null;

  try {
    sessionSnap = tryParse(window.sessionStorage.getItem(WORKSPACE_SESSION_KEY));
  } catch {}
  try {
    localSnap = tryParse(window.localStorage.getItem(WORKSPACE_LOCAL_KEY));
  } catch {}

  if (sessionSnap && localSnap) {
    return sessionSnap.updatedAt >= localSnap.updatedAt ? sessionSnap : localSnap;
  }
  return sessionSnap || localSnap || createEmptySnapshot();
}

let liveSnapshot: PersistedWorkspaceSnapshot = readSnapshotFromStorage();
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let idlePersistHandle: number | null = null;
let lastFlushedPayload = '';
let listenersAttached = false;
let isSnapshotDirty = false;

const scrollCaptureCallbacks = new Map<string, () => number>();
const hideListeners = new Set<() => void>();
const showListeners = new Set<() => void>();

export function releaseIframeFocus(): void {
  // Intentionally a no-op: calling element.blur() or mutating Selection inside
  // subframe blur/lifecycle listeners interferes with parent frame focus transfer.
}

export function wasPageDiscarded(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean((document as Document & { wasDiscarded?: boolean }).wasDiscarded);
}

export function hasSavedWorkspace(): boolean {
  return (
    Object.keys(liveSnapshot.root).length > 0 ||
    Object.keys(liveSnapshot.components).length > 0 ||
    liveSnapshot.scroll.windowY > 0
  );
}

function captureAllScrollPositions(): boolean {
  if (typeof window === 'undefined') return false;
  let changed = false;
  try {
    const nextWindowY = Math.max(0, Math.round(window.scrollY || 0));
    if (nextWindowY !== liveSnapshot.scroll.windowY) {
      liveSnapshot.scroll.windowY = nextWindowY;
      changed = true;
    }
  } catch {}
  for (const [key, getter] of scrollCaptureCallbacks.entries()) {
    try {
      const val = getter();
      if (Number.isFinite(val) && val >= 0) {
        const rounded = Math.round(val);
        if (liveSnapshot.scroll.containers[key] !== rounded) {
          liveSnapshot.scroll.containers[key] = rounded;
          changed = true;
        }
      }
    } catch {}
  }
  if (changed) {
    isSnapshotDirty = true;
  }
  return changed;
}

let persistenceSuppressed = false;

function cancelScheduledFlush(): void {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (idlePersistHandle !== null && typeof window !== 'undefined') {
    const cancelIdle = (
      window as Window & { cancelIdleCallback?: (handle: number) => void }
    ).cancelIdleCallback;
    if (typeof cancelIdle === 'function') {
      cancelIdle(idlePersistHandle);
    }
    idlePersistHandle = null;
  }
}

export function flushWorkspaceSnapshot(captureScroll = true): void {
  if (typeof window === 'undefined' || persistenceSuppressed) return;
  cancelScheduledFlush();
  if (captureScroll) {
    captureAllScrollPositions();
  }
  if (!isSnapshotDirty) {
    return;
  }
  isSnapshotDirty = false;

  const comparablePayload = JSON.stringify({
    root: liveSnapshot.root,
    components: liveSnapshot.components,
    scroll: liveSnapshot.scroll,
  });
  if (comparablePayload === lastFlushedPayload) {
    return;
  }
  lastFlushedPayload = comparablePayload;

  liveSnapshot.updatedAt = Date.now();
  const payload = JSON.stringify(liveSnapshot);
  try {
    window.sessionStorage.setItem(WORKSPACE_SESSION_KEY, payload);
  } catch {}
  try {
    window.localStorage.setItem(WORKSPACE_LOCAL_KEY, payload);
  } catch {
    // If quota is tight (e.g. due to fixture payload), retry without selectedDetailFixture
    try {
      const trimmed: PersistedWorkspaceSnapshot = {
        ...liveSnapshot,
        root: {
          ...liveSnapshot.root,
          selectedDetailFixture: null,
        },
      };
      const fallbackPayload = JSON.stringify(trimmed);
      window.localStorage.setItem(WORKSPACE_LOCAL_KEY, fallbackPayload);
      window.sessionStorage.setItem(WORKSPACE_SESSION_KEY, fallbackPayload);
    } catch {}
  }
}

function scheduleFlush(): void {
  if (typeof window === 'undefined' || persistenceSuppressed) return;
  cancelScheduledFlush();
  persistTimer = setTimeout(() => {
    persistTimer = null;
    const reqIdle = (
      window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      }
    ).requestIdleCallback;
    if (typeof reqIdle === 'function') {
      idlePersistHandle = reqIdle(
        () => {
          idlePersistHandle = null;
          flushWorkspaceSnapshot(false);
        },
        { timeout: 1200 }
      );
    } else {
      flushWorkspaceSnapshot(false);
    }
  }, 500);
}

export function initWorkspaceLifecycleListeners(): void {
  if (listenersAttached || typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }
  listenersAttached = true;

  const handleHideOrFreeze = () => {
    flushWorkspaceSnapshot(true);
    for (const cb of hideListeners) {
      try {
        cb();
      } catch {}
    }
  };

  const handleVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      handleHideOrFreeze();
    } else if (document.visibilityState === 'visible') {
      for (const cb of showListeners) {
        try {
          cb();
        } catch {}
      }
    }
  };

  // Recommended mobile-safe background persistence events (no beforeunload, no blur focus hijacking)
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('pagehide', handleHideOrFreeze, { capture: true });
  document.addEventListener('freeze', handleHideOrFreeze as EventListener);

  let scrollDebounce: ReturnType<typeof setTimeout> | null = null;
  window.addEventListener(
    'scroll',
    () => {
      if (scrollDebounce) clearTimeout(scrollDebounce);
      scrollDebounce = setTimeout(() => {
        scrollDebounce = null;
        try {
          const nextY = Math.max(0, Math.round(window.scrollY || 0));
          if (nextY !== liveSnapshot.scroll.windowY) {
            liveSnapshot.scroll.windowY = nextY;
            isSnapshotDirty = true;
            scheduleFlush();
          }
        } catch {}
      }, 320);
    },
    { passive: true }
  );
}

export function subscribePageLifecycle(handlers: {
  onHide?: () => void;
  onShow?: () => void;
}): () => void {
  initWorkspaceLifecycleListeners();
  if (handlers.onHide) hideListeners.add(handlers.onHide);
  if (handlers.onShow) showListeners.add(handlers.onShow);
  return () => {
    if (handlers.onHide) hideListeners.delete(handlers.onHide);
    if (handlers.onShow) showListeners.delete(handlers.onShow);
  };
}

export function getRootWorkspaceState<K extends keyof WorkspaceRootState>(
  key: K,
  fallback: WorkspaceRootState[K]
): WorkspaceRootState[K] {
  const val = liveSnapshot.root[key];
  return val !== undefined ? (val as WorkspaceRootState[K]) : fallback;
}

function arePlainValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i];
    if (!Object.prototype.hasOwnProperty.call(bObj, k) || !Object.is(aObj[k], bObj[k])) {
      return false;
    }
  }
  return true;
}

export function saveRootWorkspaceState(partial: Partial<WorkspaceRootState>): void {
  const nextPartial: Partial<WorkspaceRootState> = { ...partial };
  if ('selectedDetailFixture' in nextPartial) {
    nextPartial.selectedDetailFixture = compactFixtureForStorage(
      nextPartial.selectedDetailFixture ?? null
    );
  }

  let changed = false;
  const prevRoot = liveSnapshot.root;
  for (const key of Object.keys(nextPartial) as Array<keyof WorkspaceRootState>) {
    const prevVal = prevRoot[key];
    const nextVal = nextPartial[key];
    if (key === 'selectedDetailFixture') {
      const pFix = prevVal as Fixture | null | undefined;
      const nFix = nextVal as Fixture | null | undefined;
      if (
        (pFix?.id ?? null) !== (nFix?.id ?? null) ||
        (pFix?.status ?? null) !== (nFix?.status ?? null) ||
        (pFix?.minute ?? null) !== (nFix?.minute ?? null) ||
        (pFix?.score?.home ?? null) !== (nFix?.score?.home ?? null) ||
        (pFix?.score?.away ?? null) !== (nFix?.score?.away ?? null)
      ) {
        changed = true;
        break;
      }
    } else if (!arePlainValuesEqual(prevVal, nextVal)) {
      changed = true;
      break;
    }
  }

  if (!changed) return;

  liveSnapshot.root = {
    ...liveSnapshot.root,
    ...nextPartial,
  };
  isSnapshotDirty = true;
  scheduleFlush();
}

export function getComponentWorkspaceState<T>(key: string, fallback: T): T {
  const val = liveSnapshot.components[key];
  return val !== undefined ? (val as T) : fallback;
}

export function setComponentWorkspaceState<T>(key: string, value: T): void {
  if (arePlainValuesEqual(liveSnapshot.components[key], value)) {
    return;
  }
  liveSnapshot.components[key] = value;
  isSnapshotDirty = true;
  scheduleFlush();
}

export function getSavedWindowScrollY(): number {
  return liveSnapshot.scroll.windowY || 0;
}

export function getSavedContainerScroll(key: string): number {
  return liveSnapshot.scroll.containers[key] || 0;
}

export function clearWorkspacePersistence(suppressFutureFlushes = false): void {
  if (suppressFutureFlushes) {
    persistenceSuppressed = true;
  }
  liveSnapshot = createEmptySnapshot();
  isSnapshotDirty = false;
  lastFlushedPayload = '';
  cancelScheduledFlush();
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(WORKSPACE_LOCAL_KEY);
  } catch {}
  try {
    window.sessionStorage.removeItem(WORKSPACE_SESSION_KEY);
  } catch {}
}

/**
 * Drop-in persistent React state hook stored cleanly in the unified workspace snapshot.
 */
export function usePersistedState<T>(
  storageKey: string,
  defaultValue: T | (() => T)
): [T, React.Dispatch<React.SetStateAction<T>>] {
  const [state, setState] = useState<T>(() => {
    const fallback =
      typeof defaultValue === 'function' ? (defaultValue as () => T)() : defaultValue;
    return getComponentWorkspaceState<T>(storageKey, fallback);
  });

  const lastSyncedRef = useRef<T>(state);

  useEffect(() => {
    if (Object.is(lastSyncedRef.current, state)) {
      return;
    }
    lastSyncedRef.current = state;
    setComponentWorkspaceState(storageKey, state);
  }, [storageKey, state]);

  return [state, setState];
}

/**
 * Restores and continuously tracks scrollTop for scrollable drawers/modals/panels.
 */
export function useRestoredContainerScroll(
  containerKey: string,
  ref: RefObject<HTMLElement | null>,
  isActive: boolean = true
): void {
  const restoredForActiveRef = useRef<boolean>(false);

  useEffect(() => {
    if (!isActive) {
      restoredForActiveRef.current = false;
      return;
    }

    initWorkspaceLifecycleListeners();

    const getScroll = () => ref.current?.scrollTop ?? 0;
    scrollCaptureCallbacks.set(containerKey, getScroll);

    const el = ref.current;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const handleScroll = () => {
      if (!ref.current) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (ref.current) {
          const rounded = Math.round(ref.current.scrollTop);
          if (liveSnapshot.scroll.containers[containerKey] !== rounded) {
            liveSnapshot.scroll.containers[containerKey] = rounded;
            isSnapshotDirty = true;
            scheduleFlush();
          }
        }
      }, 240);
    };

    if (el) {
      el.addEventListener('scroll', handleScroll, { passive: true });
      if (!restoredForActiveRef.current) {
        restoredForActiveRef.current = true;
        const target = getSavedContainerScroll(containerKey);
        if (target > 0 && !document.hidden) {
          requestAnimationFrame(() => {
            if (ref.current && !document.hidden) {
              ref.current.scrollTop = target;
            }
          });
        }
      }
    }

    return () => {
      scrollCaptureCallbacks.delete(containerKey);
      if (debounceTimer) clearTimeout(debounceTimer);
      el?.removeEventListener('scroll', handleScroll);
    };
  }, [containerKey, ref, isActive]);
}

/**
 * Clears intervals completely when tab is hidden/frozen to minimize mobile CPU/RAM wakeups,
 * and re-arms + optionally catches up after a short yield when returning to foreground.
 */
export function useVisibilityPausedInterval(
  callback: () => void,
  delayMs: number,
  enabled: boolean = true,
  options?: { runOnVisible?: boolean }
): void {
  const savedCallback = useRef(callback);
  savedCallback.current = callback;
  const runOnVisible = options?.runOnVisible ?? false;

  useEffect(() => {
    if (!enabled || delayMs <= 0) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    let intervalId: ReturnType<typeof setInterval> | null = null;
    let resumeTimerId: ReturnType<typeof setTimeout> | null = null;

    const clearResumeTimer = () => {
      if (resumeTimerId !== null) {
        clearTimeout(resumeTimerId);
        resumeTimerId = null;
      }
    };

    const stopTimer = () => {
      clearResumeTimer();
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };

    const startTimer = () => {
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
      if (document.hidden) return;
      intervalId = setInterval(() => {
        if (!document.hidden) {
          savedCallback.current();
        }
      }, delayMs);
    };

    const handleVisibility = () => {
      if (document.hidden) {
        stopTimer();
      } else {
        clearResumeTimer();
        if (runOnVisible) {
          resumeTimerId = setTimeout(() => {
            resumeTimerId = null;
            if (!document.hidden) {
              savedCallback.current();
            }
          }, 220);
        }
        startTimer();
      }
    };

    const handleFreeze = () => {
      stopTimer();
    };

    if (!document.hidden) {
      startTimer();
    }

    document.addEventListener('visibilitychange', handleVisibility);
    document.addEventListener('freeze', handleFreeze);

    return () => {
      stopTimer();
      document.removeEventListener('visibilitychange', handleVisibility);
      document.removeEventListener('freeze', handleFreeze);
    };
  }, [delayMs, enabled, runOnVisible]);
}

/**
 * Responsive media-query hook used to prevent mounting hidden duplicate desktop/mobile subtrees in memory.
 */
export function useMediaQuery(query: string): boolean {
  const getMatch = useCallback(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia(query).matches;
  }, [query]);

  const [matches, setMatches] = useState<boolean>(getMatch);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(query);
    setMatches(mql.matches);
    const handler = (event: MediaQueryListEvent) => setMatches(event.matches);
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }, [query]);

  return matches;
}
