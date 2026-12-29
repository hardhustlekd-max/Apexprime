export type BootStage =
  | 'starting'
  | 'auth'
  | 'database'
  | 'warming'
  | 'ready'
  | 'degraded';

export interface BootReadinessSnapshot {
  bootId: string;
  startedAt: string;
  stage: BootStage;
  ready: boolean;
  authReady: boolean;
  sqliteReady: boolean;
  sqliteInitialized: boolean;
  sqliteDbExists: boolean;
  sqliteSizeBytes: number;
  volumeMounted: boolean;
  volumeReady: boolean;
  loadDataEnabled: boolean;
  bootError: string | null;
}

const state: BootReadinessSnapshot = {
  bootId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  startedAt: new Date().toISOString(),
  stage: 'starting',
  ready: false,
  authReady: false,
  sqliteReady: false,
  sqliteInitialized: false,
  sqliteDbExists: false,
  sqliteSizeBytes: 0,
  volumeMounted: false,
  volumeReady: false,
  loadDataEnabled: false,
  bootError: null,
};

export function getBootReadinessSnapshot(): BootReadinessSnapshot {
  return { ...state };
}

export function updateBootReadiness(
  patch: Partial<Omit<BootReadinessSnapshot, 'bootId' | 'startedAt'>>
): BootReadinessSnapshot {
  Object.assign(state, patch);
  return { ...state };
}
