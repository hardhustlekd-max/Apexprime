import { useEffect, useId, useRef } from 'react';

export type BackLayerPriority = {
  readonly PAGE: 10;
  readonly DRAWER_BASE: 20;
  readonly DRAWER_DETAIL: 30;
  readonly DRAWER_DETAIL_TOP: 35;
  readonly MODAL: 40;
};

export const BACK_LAYER_PRIORITY: BackLayerPriority = {
  PAGE: 10,
  DRAWER_BASE: 20,
  DRAWER_DETAIL: 30,
  DRAWER_DETAIL_TOP: 35,
  MODAL: 40,
};

export interface NavViewSnapshot {
  activeTab: 'FIXTURES' | 'ACCAS' | 'STANDINGS' | 'HISTORY' | 'BETS';
  activeScope: 'UPCOMING' | 'LIVE' | 'HISTORY';
}

export interface HistoryAdapter {
  getState: () => any;
  pushState: (state: any, title: string, url?: string) => void;
  back: () => void;
  go?: (delta: number) => void;
  addPopStateListener: (listener: (event: { state?: any }) => void) => () => void;
}

interface BackLayerEntry {
  id: string;
  priority: number;
  activatedAt: number;
  steps: number;
  remainingSteps: number;
  popResetTimer: ReturnType<typeof setTimeout> | null;
  onBack: () => void;
}

interface BackHistoryStatePayload {
  __apexBack: true;
  sid: string;
  depth: number;
}

const MAX_VIEW_HISTORY = 25;
const POP_CONSUME_GUARD_MS = 350;

function createBrowserHistoryAdapter(): HistoryAdapter | null {
  if (typeof window === 'undefined' || !window.history) {
    return null;
  }
  return {
    getState: () => {
      try {
        return window.history.state;
      } catch {
        return null;
      }
    },
    pushState: (state, title, url) => {
      try {
        if (url !== undefined) {
          window.history.pushState(state, title, url);
        } else {
          window.history.pushState(state, title);
        }
      } catch {
        // Ignore restricted history API calls in sandboxed environments
      }
    },
    back: () => {
      try {
        window.history.back();
      } catch {
        // Ignore restricted history API calls
      }
    },
    go: (delta: number) => {
      try {
        window.history.go(delta);
      } catch {
        // Ignore restricted history API calls
      }
    },
    addPopStateListener: (listener) => {
      const handler = (event: PopStateEvent) => {
        listener({ state: event?.state });
      };
      window.addEventListener('popstate', handler);
      return () => window.removeEventListener('popstate', handler);
    },
  };
}

function isSessionBackState(
  state: any,
  sessionId: string
): state is BackHistoryStatePayload {
  return Boolean(
    state &&
      typeof state === 'object' &&
      state.__apexBack === true &&
      state.sid === sessionId &&
      typeof state.depth === 'number' &&
      Number.isFinite(state.depth)
  );
}

export class BackNavigationCoordinator {
  private readonly sessionId: string;
  private adapter: HistoryAdapter | null;
  private removePopListener: (() => void) | null = null;

  private layers = new Map<string, BackLayerEntry>();
  private activationCounter = 0;
  private viewHistory: NavViewSnapshot[] = [];
  private restoreViewHandler: ((snapshot: NavViewSnapshot) => void) | null = null;

  private pushedDepth = 0;
  private pendingProgrammaticBacks = 0;
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(adapter?: HistoryAdapter | null, sessionId?: string) {
    this.sessionId =
      sessionId || `apex_${Math.random().toString(36).slice(2, 10)}`;
    this.adapter = adapter === undefined ? createBrowserHistoryAdapter() : adapter;
    if (this.adapter) {
      this.removePopListener = this.adapter.addPopStateListener(this.handlePopState);
    }
  }

  public destroy(): void {
    if (this.reconcileTimer !== null) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    for (const entry of this.layers.values()) {
      if (entry.popResetTimer !== null) {
        clearTimeout(entry.popResetTimer);
      }
    }
    this.layers.clear();
    this.viewHistory = [];
    this.restoreViewHandler = null;
    if (this.removePopListener) {
      this.removePopListener();
      this.removePopListener = null;
    }
    this.pushedDepth = 0;
    this.pendingProgrammaticBacks = 0;
  }

  public setRestoreViewHandler(
    handler: ((snapshot: NavViewSnapshot) => void) | null
  ): void {
    this.restoreViewHandler = handler;
  }

  public registerOrUpdateLayer(options: {
    id: string;
    priority: number;
    steps?: number;
    touch?: boolean;
    onBack: () => void;
  }): void {
    const normalizedSteps = Math.max(1, Math.floor(options.steps ?? 1));
    const existing = this.layers.get(options.id);
    if (existing) {
      if (existing.popResetTimer !== null) {
        clearTimeout(existing.popResetTimer);
        existing.popResetTimer = null;
      }
      existing.priority = options.priority;
      existing.onBack = options.onBack;
      existing.steps = normalizedSteps;
      existing.remainingSteps = normalizedSteps;
      if (options.touch) {
        existing.activatedAt = ++this.activationCounter;
      }
    } else {
      this.layers.set(options.id, {
        id: options.id,
        priority: options.priority,
        activatedAt: ++this.activationCounter,
        steps: normalizedSteps,
        remainingSteps: normalizedSteps,
        popResetTimer: null,
        onBack: options.onBack,
      });
    }
    this.scheduleReconcile();
  }

  public unregisterLayer(id: string): void {
    const existing = this.layers.get(id);
    if (!existing) return;
    if (existing.popResetTimer !== null) {
      clearTimeout(existing.popResetTimer);
    }
    this.layers.delete(id);
    this.scheduleReconcile();
  }

  public pushViewHistory(previous: NavViewSnapshot): void {
    const top = this.viewHistory[this.viewHistory.length - 1];
    if (
      top &&
      top.activeTab === previous.activeTab &&
      top.activeScope === previous.activeScope
    ) {
      return;
    }
    this.viewHistory.push({ ...previous });
    if (this.viewHistory.length > MAX_VIEW_HISTORY) {
      this.viewHistory.splice(0, this.viewHistory.length - MAX_VIEW_HISTORY);
    }
    this.scheduleReconcile();
  }

  public resetViewHistory(): void {
    this.viewHistory = [];
    this.scheduleReconcile();
  }

  public getDesiredDepth(): number {
    let layerSteps = 0;
    for (const entry of this.layers.values()) {
      layerSteps += Math.max(0, entry.remainingSteps);
    }
    return layerSteps + this.viewHistory.length;
  }

  public getSnapshotDebugState() {
    return {
      desiredDepth: this.getDesiredDepth(),
      pushedDepth: this.pushedDepth,
      pendingProgrammaticBacks: this.pendingProgrammaticBacks,
      layerCount: this.layers.size,
      viewHistoryLength: this.viewHistory.length,
    };
  }

  public flushReconcile(): void {
    if (this.reconcileTimer !== null) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    this.reconcileHistory();
  }

  private scheduleReconcile(): void {
    if (this.reconcileTimer !== null) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      this.reconcileHistory();
    }, 0);
  }

  private reconcileHistory(): void {
    if (!this.adapter) return;
    // Wait for any in-flight synthetic history.back() to settle via popstate before pushing/rewinding more
    if (this.pendingProgrammaticBacks > 0) return;

    const desired = this.getDesiredDepth();

    if (desired > this.pushedDepth) {
      while (this.pushedDepth < desired) {
        const nextDepth = this.pushedDepth + 1;
        this.pushedDepth = nextDepth;
        const payload: BackHistoryStatePayload = {
          __apexBack: true,
          sid: this.sessionId,
          depth: nextDepth,
        };
        this.adapter.pushState(payload, '');
      }
      return;
    }

    if (desired < this.pushedDepth) {
      const diff = this.pushedDepth - desired;
      this.pushedDepth = desired;
      if (diff > 1 && typeof this.adapter.go === 'function') {
        this.pendingProgrammaticBacks += 1;
        this.adapter.go(-diff);
      } else {
        for (let i = 0; i < diff; i += 1) {
          this.pendingProgrammaticBacks += 1;
          this.adapter.back();
        }
      }
    }
  }

  private pickTopLayer(): BackLayerEntry | null {
    let best: BackLayerEntry | null = null;
    for (const entry of this.layers.values()) {
      if (entry.remainingSteps <= 0) continue;
      if (
        !best ||
        entry.priority > best.priority ||
        (entry.priority === best.priority && entry.activatedAt > best.activatedAt)
      ) {
        best = entry;
      }
    }
    return best;
  }

  private handlePopState = (event: { state?: any }): void => {
    if (this.pendingProgrammaticBacks > 0) {
      this.pendingProgrammaticBacks -= 1;
      if (this.pendingProgrammaticBacks === 0) {
        this.scheduleReconcile();
      }
      return;
    }

    if (isSessionBackState(event?.state, this.sessionId)) {
      this.pushedDepth = Math.max(0, event.state.depth);
    } else {
      this.pushedDepth = Math.max(0, this.pushedDepth - 1);
    }

    const topLayer = this.pickTopLayer();
    if (topLayer) {
      topLayer.remainingSteps = Math.max(0, topLayer.remainingSteps - 1);
      if (topLayer.popResetTimer !== null) {
        clearTimeout(topLayer.popResetTimer);
      }
      // Guard: if the handler refuses to close (e.g. ConfirmModal busy deleting), restore its step cleanly
      const targetId = topLayer.id;
      topLayer.popResetTimer = setTimeout(() => {
        const stillMounted = this.layers.get(targetId);
        if (!stillMounted) return;
        stillMounted.popResetTimer = null;
        if (stillMounted.remainingSteps < stillMounted.steps) {
          stillMounted.remainingSteps = stillMounted.steps;
          this.scheduleReconcile();
        }
      }, POP_CONSUME_GUARD_MS);

      topLayer.onBack();
      return;
    }

    if (this.viewHistory.length > 0) {
      const previousView = this.viewHistory.pop()!;
      this.restoreViewHandler?.(previousView);
      return;
    }

    // Nothing left in app back stack — reset pushedDepth cleanly
    this.pushedDepth = 0;
  };
}

let sharedCoordinator: BackNavigationCoordinator | null = null;

export function getSharedBackNavigationCoordinator(): BackNavigationCoordinator {
  if (!sharedCoordinator) {
    sharedCoordinator = new BackNavigationCoordinator();
  }
  return sharedCoordinator;
}

/**
 * Registers a modal, drawer, or full-screen overlay with the mobile Back button coordinator
 * so hardware/gesture Back dismisses overlays top-to-bottom instead of exiting or reloading.
 */
export function useBackNavigationLayer(options: {
  isOpen: boolean;
  priority: number;
  steps?: number;
  isTopLayer?: boolean;
  onBack: () => void;
}): void {
  const layerId = useId();
  const onBackRef = useRef(options.onBack);
  onBackRef.current = options.onBack;
  const prevTopRef = useRef<boolean>(Boolean(options.isTopLayer));
  const wasOpenRef = useRef<boolean>(false);

  useEffect(() => {
    const coordinator = getSharedBackNavigationCoordinator();
    if (!options.isOpen) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        coordinator.unregisterLayer(layerId);
      }
      prevTopRef.current = Boolean(options.isTopLayer);
      return;
    }

    const becameTop = Boolean(options.isTopLayer) && !prevTopRef.current;
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    prevTopRef.current = Boolean(options.isTopLayer);

    coordinator.registerOrUpdateLayer({
      id: layerId,
      priority: options.priority,
      steps: options.steps ?? 1,
      touch: justOpened || becameTop,
      onBack: () => onBackRef.current(),
    });
  }, [layerId, options.isOpen, options.priority, options.steps, options.isTopLayer]);

  useEffect(() => {
    return () => {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        getSharedBackNavigationCoordinator().unregisterLayer(layerId);
      }
    };
  }, [layerId]);
}
